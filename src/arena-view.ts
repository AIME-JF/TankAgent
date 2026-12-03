import { frameTime, MAP_RULES, OBSERVER_INTERVAL_MS, PHYSICS, SHOT_EVENT,
  type ArenaFrame, type ArenaMap, type Beacon, type Point, type Score, type TankFrame, type WallChangeNotice } from "../shared/protocol.js";

function mix(a: number, b: number, t: number) { return a + (b - a) * t; }

type ShotPoint = [timeMs: number, x: number, y: number];
interface ShotTrack { ownerId: number; points: ShotPoint[]; ends: boolean }

function shotTracks(previous: ArenaFrame, current: ArenaFrame) {
  const from = frameTime(previous);
  const to = frameTime(current);
  const tracks = new Map<number, ShotTrack>();
  function add(id: number, ownerId: number, time: number, x: number, y: number, ends = false) {
    let track = tracks.get(id);
    if (!track) {
      track = { ownerId, points: [], ends: false };
      tracks.set(id, track);
    }
    if (track.points.at(-1)?.[0] === time) track.points.pop();
    track.points.push([time, x, y]);
    track.ends = ends;
  }
  for (const [id, x, y, ownerId] of previous.shots) add(id, ownerId, from, x, y);
  for (const [id, time, x, y, kind, ownerId] of current.shotEvents ?? []) {
    if (time >= from && time <= to) add(id, ownerId, time, x, y, kind === SHOT_EVENT.end);
  }
  const active = new Set<number>();
  for (const [id, x, y, ownerId] of current.shots) {
    active.add(id);
    const last = tracks.get(id)?.points.at(-1);
    if (last?.[0] !== to) add(id, ownerId, to, x, y);
  }
  for (const [id, track] of tracks) {
    if (track.ends || active.has(id)) continue;
    const [, x, y] = track.points.at(-1)!;
    add(id, track.ownerId, to, x, y, true);
  }
  return tracks;
}

function shotPosition({ points, ends }: ShotTrack, time: number): (Point & { tail?: Point }) | undefined {
  const first = points[0];
  const last = points[points.length - 1];
  if (time < first[0] || (ends && time >= last[0])) return;
  for (let index = 1; index < points.length; index++) {
    const [to, x, y] = points[index];
    if (time > to) continue;
    const [from, oldX, oldY] = points[index - 1];
    const t = (time - from) / (to - from);
    return { x: mix(oldX, x, t), y: mix(oldY, y, t), tail: { x: oldX, y: oldY } };
  }
  return { x: last[1], y: last[2] };
}

function arenaColors(canvas: HTMLCanvasElement) {
  const style = getComputedStyle(canvas);
  const color = (name: string) => style.getPropertyValue(`--arena-${name}`).trim();
  return {
    outside: color("outside"), paper: color("paper"), grid: color("grid"), major: color("major"),
    border: color("border"), wall: color("wall"), ink: color("ink"), armor: color("armor"), shot: color("shot"),
    beacon: color("beacon"), warningRemove: color("warning-remove"), warningFill: color("warning-fill"),
    warningAdd: color("warning-add"), tankTint: Number.parseFloat(style.getPropertyValue("--tank-tint")) / 100,
  };
}

function tintTankColor(color: string, tint: number) {
  if (!tint || !/^#[0-9a-f]{6}$/i.test(color)) return color;
  const channels = [1, 3, 5].map(start => {
    const channel = Number.parseInt(color.slice(start, start + 2), 16);
    return Math.round(mix(channel, 255, tint)).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

function drawGrid(ctx: CanvasRenderingContext2D, map: ArenaMap, step: number, color: string) {
  ctx.strokeStyle = color;
  ctx.beginPath();
  for (let x = step; x < map.width; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, map.height); }
  for (let y = step; y < map.height; y += step) { ctx.moveTo(0, y); ctx.lineTo(map.width, y); }
  ctx.stroke();
}

function armorPiece(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number,
  radius: number, fill: string, outline = false) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (outline) ctx.stroke();
}

export class ArenaView {
  private readonly ctx: CanvasRenderingContext2D;
  private colors: ReturnType<typeof arenaColors>;
  private map?: ArenaMap;
  private frame?: ArenaFrame;
  private frameMapRevision?: number;
  private oldTanks = new Map<number, TankFrame>();
  private shotPaths?: Map<number, ShotTrack>;
  private byId = new Map<number, Score>();
  private tankColors = new Map<number, string>();
  private receivedAt = 0;
  private previousTime = 0;
  private playbackMs = 0;
  private snapNextFrame = false;
  private pending = false;
  private personalId?: number;
  private readonly reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private inspectedId?: number;
  private hitTargets: { id: number; x: number; y: number; radius: number }[] = [];

  constructor(private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("此浏览器无法绘制竞技场。");
    this.ctx = context;
    this.colors = arenaColors(canvas);
    new ResizeObserver(() => this.schedule()).observe(canvas);
    new MutationObserver(() => {
      this.colors = arenaColors(this.canvas);
      this.refreshTankColors();
      this.schedule();
    }).observe(document.documentElement, { attributeFilter: ["data-theme"] });
  }

  setMap(map: ArenaMap) {
    if (this.map && (this.map.width !== map.width || this.map.height !== map.height
      || this.map.layoutVersion !== map.layoutVersion)) this.resetMotion();
    this.map = map;
    this.schedule();
  }
  setScores(scores: Score[]) {
    this.byId = new Map(scores.map(score => [score.id, score]));
    this.refreshTankColors();
    this.schedule();
  }
  setPersonal(id?: number) { this.personalId = id; this.schedule(); }
  setInspection(id?: number) { this.inspectedId = id; this.schedule(); }

  private refreshTankColors() {
    this.tankColors = new Map([...this.byId].map(([id, score]) => [id, tintTankColor(score.color, this.colors.tankTint)]));
  }

  pickTank(clientX: number, clientY: number) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (clientX - rect.left) * this.canvas.clientWidth / rect.width;
    const y = (clientY - rect.top) * this.canvas.clientHeight / rect.height;
    let closest: number | undefined;
    let nearest = Infinity;
    for (const target of this.hitTargets) {
      const distance = Math.hypot(x - target.x, y - target.y);
      if (distance <= target.radius && distance < nearest) {
        closest = target.id;
        nearest = distance;
      }
    }
    return closest;
  }

  resetMotion() {
    this.snapNextFrame = true;
    this.oldTanks.clear();
    this.shotPaths = undefined;
    this.playbackMs = 0;
  }

  setFrame(frame: ArenaFrame) {
    const now = performance.now();
    const previous = this.frame;
    const elapsed = previous ? frameTime(frame) - frameTime(previous) : 0;
    const arrival = now - this.receivedAt;
    if (!this.snapNextFrame && previous && previous.repositionedAtMs === frame.repositionedAtMs
      && previous.running && frame.running && elapsed > 0 && elapsed <= OBSERVER_INTERVAL_MS * 2
      && arrival <= OBSERVER_INTERVAL_MS * 3) {
      this.previousTime = frameTime(previous);
      this.playbackMs = Math.max(OBSERVER_INTERVAL_MS * .75, Math.min(OBSERVER_INTERVAL_MS, arrival));
      this.oldTanks = new Map(previous.tanks.map(tank => [tank[0], tank]));
      this.shotPaths = shotTracks(previous, frame);
    } else {
      this.resetMotion();
    }
    this.snapNextFrame = false;
    this.frame = frame;
    this.frameMapRevision = this.map?.revision;
    this.receivedAt = now;
    this.schedule();
  }

  private schedule() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(now => { this.pending = false; this.paint(now); });
  }

  private paint(now: number) {
    const { canvas, ctx, map, colors } = this;
    this.hitTargets.length = 0;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const pixelsWide = Math.round(width * ratio);
    const pixelsHigh = Math.round(height * ratio);
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = colors.outside;
    ctx.fillRect(0, 0, width, height);
    if (!map) return;
    const margin = width < 550 ? 13 : 24;
    const scale = Math.min((width - margin * 2) / map.width, (height - margin * 2) / map.height);
    if (scale <= 0) return;
    const left = (width - map.width * scale) / 2;
    const top = (height - map.height * scale) / 2;
    ctx.save();
    ctx.translate(left, top);
    ctx.scale(scale, scale);

    ctx.fillStyle = colors.paper;
    ctx.fillRect(0, 0, map.width, map.height);
    ctx.lineWidth = 1 / scale;
    drawGrid(ctx, map, 24, colors.grid);
    drawGrid(ctx, map, 96, colors.major);
    ctx.fillStyle = colors.wall;
    for (const wall of map.walls) ctx.fillRect(wall.x, wall.y, wall.width, wall.height);
    ctx.strokeStyle = colors.border;
    ctx.lineWidth = 1.5 / scale;
    ctx.strokeRect(0, 0, map.width, map.height);

    const frame = this.frame;
    const warning = this.frameMapRevision === map.revision ? frame?.wallChange : undefined;
    const sinceFrame = Math.max(0, now - this.receivedAt);
    const animateWarning = !!warning && !!frame?.running && !this.reducedMotion.matches;
    if (warning) {
      const elapsed = animateWarning ? Math.min(sinceFrame, OBSERVER_INTERVAL_MS, warning.remainingMs) : 0;
      this.drawWallWarning(warning, scale, elapsed);
    }
    if (frame?.beacon && this.frameMapRevision === map.revision) this.drawBeacon(frame.beacon, scale, now);
    const progress = this.playbackMs ? Math.max(0, Math.min(1, (now - this.receivedAt) / this.playbackMs)) : 1;
    if (frame && this.shotPaths) {
      const time = mix(this.previousTime, frameTime(frame), progress);
      for (const track of this.shotPaths.values()) {
        const position = shotPosition(track, time);
        if (position) this.drawShot(track.ownerId, position, scale, position.tail);
      }
    } else {
      for (const [, x, y, ownerId] of frame?.shots ?? []) this.drawShot(ownerId, { x, y }, scale);
    }
    for (const [id, x, y, angle, hp, respawnMs] of frame?.tanks ?? []) {
      const old = this.oldTanks.get(id);
      const smooth = old && old[4] > 0 && hp > 0 && Math.hypot(x - old[1], y - old[2]) <= 70;
      const delta = smooth ? Math.atan2(Math.sin(angle - old[3]), Math.cos(angle - old[3])) : 0;
      const positionX = smooth ? mix(old[1], x, progress) : x;
      const positionY = smooth ? mix(old[2], y, progress) : y;
      this.hitTargets.push({ id, x: left + positionX * scale, y: top + positionY * scale, radius: Math.max(12, 23 * scale) });
      this.drawTank(id, positionX, positionY, smooth ? old[3] + delta * progress : angle, hp, respawnMs, scale, map.width);
    }
    ctx.restore();
    if ((frame && progress < 1) || (animateWarning && sinceFrame < Math.min(warning.remainingMs, OBSERVER_INTERVAL_MS))) this.schedule();
  }

  private drawBeacon({ x, y, radius }: Beacon, scale: number, now: number) {
    const { ctx, colors } = this;
    const motion = this.reducedMotion.matches ? 0 : (now % 1400) / 1400;
    ctx.save();
    ctx.fillStyle = colors.beacon;
    ctx.strokeStyle = colors.beacon;
    ctx.lineWidth = 1.5 / scale;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.globalAlpha = .15;
    ctx.fill();
    ctx.globalAlpha = .94;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x, y, radius + Math.max(3, 2 / scale) + motion * 10, 0, Math.PI * 2);
    ctx.globalAlpha = .6 - motion * .5;
    ctx.stroke();

    const cross = Math.max(radius * .35, 4 / scale);
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2 / scale;
    ctx.beginPath();
    ctx.moveTo(x - cross, y);
    ctx.lineTo(x + cross, y);
    ctx.moveTo(x, y - cross);
    ctx.lineTo(x, y + cross);
    ctx.stroke();
    ctx.restore();
  }

  private drawShot(ownerId: number, { x, y }: Point, scale: number, tail?: Point) {
    const { ctx, colors } = this;
    const color = this.tankColors.get(ownerId) ?? colors.shot;
    const distance = tail ? Math.hypot((x - tail.x) * scale, (y - tail.y) * scale) : 0;
    if (tail && distance > 1) {
      const span = Math.min(1, 12 / distance);
      const tailX = mix(x, tail.x, span);
      const tailY = mix(y, tail.y, span);
      const gradient = ctx.createLinearGradient(tailX, tailY, x, y);
      gradient.addColorStop(0, "transparent");
      gradient.addColorStop(1, color);
      ctx.strokeStyle = gradient;
      ctx.lineWidth = 2.5 / scale;
      ctx.beginPath();
      ctx.moveTo(tailX, tailY);
      ctx.lineTo(x, y);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.fillStyle = color;
    ctx.arc(x, y, Math.max(3.2, 2 / scale), 0, Math.PI * 2);
    ctx.fill();
  }

  private drawWallWarning({ remove, add, remainingMs }: WallChangeNotice, scale: number, elapsed: number) {
    const { ctx, colors } = this;
    const seconds = (MAP_RULES.wallWarningMs - remainingMs + elapsed) / 1000;
    const pulse = this.reducedMotion.matches ? .9 : .6 + .35 * Math.cos(seconds * Math.PI * 2);

    ctx.save();
    ctx.lineWidth = 3 / scale;
    ctx.globalAlpha = pulse;
    ctx.strokeStyle = colors.warningRemove;
    ctx.fillStyle = colors.warningFill;
    ctx.fillRect(remove.x, remove.y, remove.width, remove.height);
    ctx.strokeRect(remove.x, remove.y, remove.width, remove.height);

    ctx.strokeStyle = colors.warningAdd;
    ctx.fillStyle = colors.warningAdd;
    ctx.globalAlpha = pulse * .35;
    ctx.fillRect(add.x, add.y, add.width, add.height);
    ctx.globalAlpha = pulse;
    ctx.setLineDash([5 / scale, 3 / scale]);
    ctx.strokeRect(add.x, add.y, add.width, add.height);
    ctx.restore();
  }

  private drawTank(id: number, x: number, y: number, angle: number, hp: number, respawnMs: number, scale: number, mapWidth: number) {
    const { ctx, colors } = this;
    const entry = this.byId.get(id);
    const color = this.tankColors.get(id) ?? colors.shot;
    ctx.save();
    ctx.translate(x, y);
    const barWidth = Math.max(25, 17 / scale);
    const barHeight = Math.max(3.4, 2.4 / scale);
    const barY = -23 - barHeight;
    if (id === this.inspectedId) {
      const radius = Math.max(24, 19 / scale);
      const arm = Math.max(8, 7 / scale);
      ctx.beginPath();
      for (const dx of [-1, 1]) {
        for (const dy of [-1, 1]) {
          ctx.moveTo(dx * radius, dy * (radius - arm));
          ctx.lineTo(dx * radius, dy * radius);
          ctx.lineTo(dx * (radius - arm), dy * radius);
        }
      }
      ctx.strokeStyle = colors.paper;
      ctx.lineWidth = 4.5 / scale;
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2 / scale;
      ctx.stroke();
    }
    if (hp > 0) {
      if (id === this.personalId) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(0, 0, 20, 0, Math.PI * 2);
        ctx.stroke();
      }
      this.drawArmor(angle, color);
      ctx.lineWidth = 1 / scale;
      ctx.strokeStyle = colors.paper;
      armorPiece(ctx, -barWidth / 2, barY, barWidth, barHeight, barHeight / 2, colors.border, true);
      const remaining = barWidth * Math.min(hp / PHYSICS.hitPoints, 1);
      armorPiece(ctx, -barWidth / 2, barY, remaining, barHeight, Math.min(remaining, barHeight) / 2, color);
    } else {
      ctx.strokeStyle = `${color}88`;
      ctx.lineWidth = 2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(0, 0, 13, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.font = `700 ${Math.max(13, 11 / scale)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.lineWidth = 3 / scale;
    ctx.strokeStyle = colors.paper;
    ctx.fillStyle = hp ? colors.ink : color;
    const username = entry?.username ?? `#${id}`;
    const name = entry?.label === "hidden" ? "" : entry?.tankName ? `${username}（${entry.tankName}）` : username;
    const label = hp ? name : [name, `${(respawnMs / 1000).toFixed(1)}s`].filter(Boolean).join(" · ");
    if (label) {
      const labelY = hp > 0 ? barY - Math.max(3, 2 / scale) : -21;
      const edge = 3 / scale;
      const maxWidth = mapWidth - edge * 2;
      const halfWidth = Math.min(ctx.measureText(label).width, maxWidth) / 2;
      const labelX = Math.max(edge + halfWidth, Math.min(x, mapWidth - edge - halfWidth)) - x;
      ctx.strokeText(label, labelX, labelY, maxWidth);
      ctx.fillText(label, labelX, labelY, maxWidth);
    }
    ctx.restore();
  }

  private drawArmor(angle: number, color: string) {
    const { ctx, colors } = this;
    ctx.save();
    // The sprite faces up in local coordinates. Angle zero in the arena faces right.
    ctx.rotate(angle + Math.PI / 2);
    ctx.scale(.6, .6);
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 2;

    for (const x of [-21, 12]) {
      armorPiece(ctx, x, -16, 9, 37, 3, colors.armor, true);
      armorPiece(ctx, x + 3.5, -9, 2, 22, 1, colors.wall);
    }
    armorPiece(ctx, -12, -18, 24, 40, 4, colors.armor, true);
    armorPiece(ctx, -3, -30, 6, 20, 1.7, colors.armor, true);
    armorPiece(ctx, -8, -12, 16, 16, 3, color);
    ctx.restore();
  }
}
