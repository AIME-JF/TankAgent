import {
  BEACON_RULES, frameTime, MAP_RULES, OBSERVER_INTERVAL_MS, PHYSICS, SHOT_EVENT, SPARRING_BOT_COLOR, SPARRING_BOT_ID, SPARRING_BOT_NAME, unpackBuffTimers,
  WEAPON_NAMES, WEAPON_RULES, type ArenaFrame, type ArenaMap, type Beacon, type BeaconPreview, type LaserTrace, type LaserWarning,
  type MineBlast, type MineHazard, type Point, type Score, type TankFrame, type WallChangeNotice, type WeaponKind,
} from "../shared/protocol.js";
import { BeaconPickups } from "./beacon-pickups.js";
import type { SoundEngine } from "./sound.js";

function mix(a: number, b: number, t: number) { return a + (b - a) * t; }
function clamp01(value: number) { return Math.max(0, Math.min(1, value)); }

function laserPath(laser: LaserWarning) {
  return laser.path && laser.path.length > 1 ? laser.path : undefined;
}

function laserTraceImpacts(trace: LaserTrace): readonly Point[] {
  return trace.impacts ?? [laserPath(trace)?.at(-1) ?? { x: trace.endX, y: trace.endY }];
}

type ShotPoint = [timeMs: number, x: number, y: number];
interface PersistentShot {
  ownerId: number;
  powered: boolean;
  points: ShotPoint[];
  vx: number;
  vy: number;
  endedAt?: number;
}

interface TankSnapshot {
  time: number;
  tanks: Map<number, TankFrame>;
}

interface RenderedTank {
  id: number;
  x: number;
  y: number;
  angle: number;
  hp: number;
  respawnMs: number;
  reloadMs: number;
  statusFlags: number;
  overdriveRatio: number;
  ricochetRatio: number;
  shieldRatio: number;
}

interface PendingLabel {
  id: number;
  x: number;
  y: number;
  barTopY: number;
  text: string;
  bountyText: string;
  alive: boolean;
  priority: number;
  color: string;
}

interface BounceSpark { x: number; y: number; ownerId: number; bornAt: number }
interface MuzzleFlash { x: number; y: number; angle: number; ownerId: number; bornAt: number }
interface ExplosionShard { vx: number; vy: number; size: number; angle: number; spin: number }
interface ExplosionEffect { x: number; y: number; color: string; bornAt: number; shards: ExplosionShard[] }
interface TreadSegment { x1: number; y1: number; x2: number; y2: number; angle: number; bornAt: number }
interface DamagePopup { x: number; y: number; text: string; color: string; bornAt: number }
interface SmokePuff { x: number; y: number; vx: number; vy: number; radius: number; bornAt: number }
interface MineRanges extends Point { paths: Map<number, Path2D> }

function arenaColors(canvas: HTMLCanvasElement) {
  const style = getComputedStyle(canvas);
  const color = (name: string, fallback = "") => style.getPropertyValue(`--arena-${name}`).trim() || fallback;
  return {
    outside: color("outside"), paper: color("paper"), grid: color("grid"), major: color("major"),
    border: color("border"), wall: color("wall"), wallTop: color("wall-top", "#ffffff55"),
    wallShadow: color("wall-shadow", "#0f172a24"), wallHatch: color("wall-hatch", "#ffffff26"),
    coord: color("coord", "#64748b99"), tread: color("tread", "#64748b22"),
    ink: color("ink"), armor: color("armor"), shot: color("shot"),
    beacon: color("beacon", "#0d9488"),
    overdrive: color("overdrive", "#d97706"),
    ricochet: color("ricochet", "#7c3aed"),
    shield: color("shield", "#0891b2"),
    weapon: color("weapon", "#1d4ed8"),
    laser: color("laser", "#be185d"),
    mine: color("mine", "#b45309"),
    hit: color("hit", "#dc2626"),
    smoke: color("smoke", "#64748b55"),
    crown: color("crown", "#b45309"),
    sparring: color("sparring", SPARRING_BOT_COLOR),
    warningRemove: color("warning-remove"), warningFill: color("warning-fill"),
    warningAdd: color("warning-add"), tankTint: Number.parseFloat(style.getPropertyValue("--tank-tint")) / 100 || 0,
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

function armorPiece(
  ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number,
  radius: number, fill: string, outline = false,
) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (outline) ctx.stroke();
}

function raycastSight(map: ArenaMap, x: number, y: number, ux: number, uy: number, limit: number, radius: number, walls = map.walls) {
  let best = limit;
  let nx = 0;
  let ny = 0;
  if (ux < -1e-6) {
    const at = (radius - x) / ux;
    if (at >= 0 && at < best) { best = at; nx = 1; ny = 0; }
  } else if (ux > 1e-6) {
    const at = (map.width - radius - x) / ux;
    if (at >= 0 && at < best) { best = at; nx = -1; ny = 0; }
  }
  if (uy < -1e-6) {
    const at = (radius - y) / uy;
    if (at >= 0 && at < best) { best = at; nx = 0; ny = 1; }
  } else if (uy > 1e-6) {
    const at = (map.height - radius - y) / uy;
    if (at >= 0 && at < best) { best = at; nx = 0; ny = -1; }
  }
  for (const wall of walls) {
    const l = wall.x - radius, r = wall.x + wall.width + radius;
    const t = wall.y - radius, b = wall.y + wall.height + radius;
    if (ux > 1e-6) {
      const at = (l - x) / ux;
      const py = y + uy * at;
      if (at >= 0 && at < best && py >= t && py <= b) { best = at; nx = -1; ny = 0; }
    } else if (ux < -1e-6) {
      const at = (r - x) / ux;
      const py = y + uy * at;
      if (at >= 0 && at < best && py >= t && py <= b) { best = at; nx = 1; ny = 0; }
    }
    if (uy > 1e-6) {
      const at = (t - y) / uy;
      const px = x + ux * at;
      if (at >= 0 && at < best && px >= l && px <= r) { best = at; nx = 0; ny = -1; }
    } else if (uy < -1e-6) {
      const at = (b - y) / uy;
      const px = x + ux * at;
      if (at >= 0 && at < best && px >= l && px <= r) { best = at; nx = 0; ny = 1; }
    }
  }
  return { distance: Math.max(0, best), nx, ny };
}

const RANGE_ANGLES = Array.from({ length: 48 }, (_, index) => -Math.PI + index * Math.PI / 24);

function mineRangePath(map: ArenaMap, x: number, y: number, radius: number) {
  const visible = new Path2D();
  const walls = map.walls.filter(wall => wall.x <= x + radius && wall.x + wall.width >= x - radius
    && wall.y <= y + radius && wall.y + wall.height >= y - radius);
  if (!walls.length && x - radius >= 0 && x + radius <= map.width && y - radius >= 0 && y + radius <= map.height) {
    visible.arc(x, y, radius, 0, Math.PI * 2);
    return visible;
  }

  const angles = [...RANGE_ANGLES];
  for (const wall of walls) {
    for (const cx of [wall.x, wall.x + wall.width]) {
      for (const cy of [wall.y, wall.y + wall.height]) {
        const angle = Math.atan2(cy - y, cx - x);
        // Sample both sides of each corner so the contour stays tight to the wall.
        angles.push(angle - 0.0001, angle + 0.0001);
      }
    }
  }
  angles.sort((a, b) => a - b);
  for (const [index, angle] of angles.entries()) {
    const ux = Math.cos(angle), uy = Math.sin(angle);
    const { distance } = raycastSight(map, x, y, ux, uy, radius, 0, walls);
    const px = x + ux * distance, py = y + uy * distance;
    if (index === 0) visible.moveTo(px, py);
    else visible.lineTo(px, py);
  }
  visible.closePath();
  return visible;
}

const SPARK_DURATION_MS = 230;
const FLASH_DURATION_MS = 120;
const HIT_FLASH_MS = 135;
const RECOIL_DURATION_MS = 145;
const EXPLOSION_DURATION_MS = 460;
const SPAWN_PULSE_MS = 420;
const TREAD_DURATION_MS = 720;
const POPUP_DURATION_MS = 720;
const SMOKE_DURATION_MS = 640;
const SHOT_TAIL_HOLD_MS = 44;

export class ArenaView {
  private readonly ctx: CanvasRenderingContext2D;
  private colors: ReturnType<typeof arenaColors>;
  private map?: ArenaMap;
  private frame?: ArenaFrame;
  private frameMapRevision?: number;
  private byId = new Map<number, Score>();
  private tankColors = new Map<number, string>();
  private receivedAt = 0;
  private renderTimeMs = 0;
  private lastPaintAt = 0;
  private playbackRate = 1;
  private snapNextFrame = false;
  private pending = false;
  private personalId?: number;
  private readonly reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private inspectedId?: number;
  private followMode = false;
  private camX = 0;
  private camY = 0;
  private camZoom = 1;
  private camReady = false;
  private sound?: SoundEngine;
  private hitTargets: { id: number; x: number; y: number; radius: number }[] = [];

  private tankSnapshots: TankSnapshot[] = [];
  private shotHistory = new Map<number, PersistentShot>();
  private readonly weaponCarriers = new Map<number, { kind: WeaponKind; ammo: number }>();
  private readonly mineRanges = new Map<number, MineRanges>();

  private terrainLayer?: HTMLCanvasElement;
  private terrainKey = "";
  private seenEvents = new Set<string>();
  private readonly beaconPickups = new BeaconPickups();
  private sparks: BounceSpark[] = [];
  private flashes: MuzzleFlash[] = [];
  private explosions: ExplosionEffect[] = [];
  private treads: TreadSegment[] = [];
  private popups: DamagePopup[] = [];
  private smokes: SmokePuff[] = [];
  private hitAt = new Map<number, number>();
  private launchAt = new Map<number, number>();
  private spawnAt = new Map<number, number>();
  private smokeAt = new Map<number, number>();
  private treadPhase = new Map<number, number>();
  private lastSamplePos = new Map<number, Point>();

  constructor(private readonly canvas: HTMLCanvasElement, sound?: SoundEngine) {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("此浏览器无法绘制竞技场。");
    this.ctx = context;
    this.sound = sound;
    this.colors = arenaColors(canvas);
    this.refreshTankColors();
    new ResizeObserver(() => this.schedule()).observe(canvas);
    new MutationObserver(() => {
      this.colors = arenaColors(this.canvas);
      this.terrainKey = "";
      this.refreshTankColors();
      this.schedule();
    }).observe(document.documentElement, { attributeFilter: ["data-theme"] });
  }

  setMap(map: ArenaMap) {
    const prev = this.map;
    if (prev && (prev.width !== map.width || prev.height !== map.height
      || prev.layoutVersion !== map.layoutVersion || prev.theme !== map.theme)) {
      this.resetPlaybackTracking();
      this.treads.length = 0;
      this.lastSamplePos.clear();
      this.camReady = false;
    }
    const changed = !prev || prev.revision !== map.revision || prev.width !== map.width
      || prev.height !== map.height || prev.theme !== map.theme || prev.layoutVersion !== map.layoutVersion;
    this.map = map;
    if (changed) {
      this.terrainKey = "";
      this.mineRanges.clear();
    }
    if (changed || prev !== map) this.schedule();
  }

  setScores(scores: Score[]) {
    this.byId = new Map(scores.map(score => [score.id, score]));
    this.refreshTankColors();
    this.schedule();
  }

  setPersonal(id?: number) { this.personalId = id; this.schedule(); }
  setInspection(id?: number) { this.inspectedId = id; this.schedule(); }
  setPlaybackRate(rate: number) { this.playbackRate = Math.max(0, rate); this.schedule(); }
  setFollowMode(enabled: boolean) {
    if (this.followMode === enabled) return;
    this.followMode = enabled;
    this.terrainKey = "";
    this.schedule();
  }
  get isFollowMode() { return this.followMode; }

  private refreshTankColors() {
    this.tankColors = new Map([...this.byId].map(([id, score]) => [id, tintTankColor(score.color, this.colors.tankTint)]));
    this.tankColors.set(SPARRING_BOT_ID, tintTankColor(this.colors.sparring, this.colors.tankTint));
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
    this.resetPlaybackTracking();
    this.beaconPickups.reset();
    this.mineRanges.clear();
    this.popups.length = 0;
  }

  private resetPlaybackTracking() {
    this.snapNextFrame = true;
    this.tankSnapshots.length = 0;
    this.shotHistory.clear();
    this.seenEvents.clear();
    this.lastPaintAt = 0;
  }

  setFrame(frame: ArenaFrame) {
    const now = performance.now();
    const previous = this.frame;
    const curTime = frameTime(frame);
    const prevTime = previous ? frameTime(previous) : curTime;
    const elapsed = curTime - prevTime;
    const arrival = now - this.receivedAt;

    if (!this.snapNextFrame && previous && previous.repositionedAtMs === frame.repositionedAtMs
      && previous.running && frame.running && elapsed > 0 && elapsed <= OBSERVER_INTERVAL_MS * 6
      && arrival <= OBSERVER_INTERVAL_MS * 8) {
      this.ingestShotHistory(previous, frame);
      this.ingestBattleEvents(previous, frame, now);
    } else {
      this.resetPlaybackTracking();
      this.seedShotsFromFrame(frame);
      this.renderTimeMs = curTime;
    }

    this.ingestBeaconPickups(frame, now);
    this.weaponCarriers.clear();
    if (frame.weaponCarriers) {
      for (const [id, kind, ammo] of frame.weaponCarriers) {
        this.weaponCarriers.set(id, { kind, ammo: ammo ?? 1 });
      }
    }
    this.snapNextFrame = false;
    this.tankSnapshots.push({
      time: curTime,
      tanks: new Map(frame.tanks.map(tank => [tank[0], tank])),
    });
    while (this.tankSnapshots.length > 6) this.tankSnapshots.shift();

    this.frame = frame;
    this.frameMapRevision = this.map?.revision;
    this.receivedAt = now;
    this.schedule();
  }

  private ingestBeaconPickups(frame: ArenaFrame, now: number) {
    const pickups = this.beaconPickups.update(frame);
    if (!pickups) return;
    this.sound?.playBeacon();
    if (this.reducedMotion.matches) return;

    const { colors } = this;
    const labels = {
      heal: ["+1 装甲", colors.beacon],
      shield: ["+护盾", colors.shield],
      overdrive: ["超载", colors.overdrive],
      ricochet: ["高能折射", colors.ricochet],
      reload: ["装填就绪", colors.beacon],
      scatter: [WEAPON_NAMES.scatter, colors.weapon],
      laser: [WEAPON_NAMES.laser, colors.laser],
      mine: [WEAPON_NAMES.mine, colors.mine],
    };
    for (const { benefit, pickerId } of pickups) {
      const picker = frame.tanks.find(tank => tank[0] === pickerId);
      if (!picker) continue;
      const [text, color] = labels[benefit];
      this.popups.push({ x: picker[1], y: picker[2] - 22, text, color, bornAt: now });
    }
  }

  private seedShotsFromFrame(frame: ArenaFrame) {
    const at = frameTime(frame);
    for (const [id, x, y, ownerId, powered] of frame.shots) {
      this.shotHistory.set(id, {
        ownerId,
        powered: !!powered,
        points: [[at, x, y]],
        vx: 0,
        vy: 0,
      });
    }
  }

  private ingestShotHistory(previous: ArenaFrame, current: ArenaFrame) {
    const from = frameTime(previous);
    const to = frameTime(current);

    const pushPoint = (id: number, ownerId: number, time: number, x: number, y: number, powered = false, ended = false) => {
      let track = this.shotHistory.get(id);
      if (!track) {
        track = { ownerId, powered, points: [], vx: 0, vy: 0 };
        this.shotHistory.set(id, track);
      } else if (powered) {
        track.powered = true;
      }
      const last = track.points.at(-1);
      if (last) {
        if (Math.abs(last[0] - time) < 0.05) {
          last[1] = x;
          last[2] = y;
        } else if (time > last[0]) {
          const dtSec = (time - last[0]) / 1000;
          if (dtSec > 0.002) {
            track.vx = (x - last[1]) / dtSec;
            track.vy = (y - last[2]) / dtSec;
          }
          track.points.push([time, x, y]);
        }
      } else {
        track.points.push([time, x, y]);
      }
      if (ended) track.endedAt = time;
    };

    for (const [id, x, y, ownerId, powered] of previous.shots) {
      if (!this.shotHistory.has(id)) pushPoint(id, ownerId, from, x, y, !!powered, false);
    }

    const events = [...(current.shotEvents ?? [])]
      .filter(ev => ev[1] >= from - 0.5 && ev[1] <= to + 0.5)
      .sort((a, b) => a[1] - b[1]);
    for (const [id, time, x, y, kind, ownerId] of events) {
      pushPoint(id, ownerId, time, x, y, false, kind === SHOT_EVENT.end);
    }

    const active = new Set<number>();
    for (const [id, x, y, ownerId, powered] of current.shots) {
      active.add(id);
      const track = this.shotHistory.get(id);
      if (track?.endedAt !== undefined) continue;
      pushPoint(id, ownerId, to, x, y, !!powered, false);
    }

    for (const [id, track] of this.shotHistory) {
      if (track.endedAt === undefined && !active.has(id)) {
        track.endedAt = to;
      }
      const keepAfter = this.renderTimeMs - 220;
      while (track.points.length > 2 && track.points[1][0] < keepAfter) {
        track.points.shift();
      }
      if (track.endedAt !== undefined && this.renderTimeMs > track.endedAt + SHOT_TAIL_HOLD_MS + 20) {
        this.shotHistory.delete(id);
      }
    }
  }

  private ingestBattleEvents(previous: ArenaFrame, current: ArenaFrame, now: number) {
    const from = frameTime(previous);
    const to = frameTime(current);
    const reduced = this.reducedMotion.matches;

    if (this.seenEvents.size > 400) this.seenEvents.clear();
    const endImpacts: Point[] = [];
    for (const [id, time, x, y, kind, ownerId] of current.shotEvents ?? []) {
      if (time < from || time > to) continue;
      const key = `${id}:${time}:${kind}`;
      if (this.seenEvents.has(key)) continue;
      this.seenEvents.add(key);
      if (kind === SHOT_EVENT.bounce) {
        if (!reduced) this.sparks.push({ x, y, ownerId, bornAt: now });
        const track = this.shotHistory.get(id);
        this.sound?.playBounce(!!track?.powered);
      } else if (kind === SHOT_EVENT.launch) {
        this.launchAt.set(ownerId, now);
        if (!reduced) {
          const shooter = current.tanks.find(t => t[0] === ownerId);
          this.flashes.push({ x, y, angle: shooter ? shooter[3] : 0, ownerId, bornAt: now });
        }
        this.sound?.playFire();
      } else if (kind === SHOT_EVENT.end) {
        endImpacts.push({ x, y });
      }
    }

    for (const laser of current.laserTraces ?? []) {
      if (previous.laserTraces?.some(trace => trace.id === laser.id)) continue;
      endImpacts.push(...laserTraceImpacts(laser));
      this.sound?.playFire();
    }
    for (const blast of current.mineBlasts ?? []) {
      if (previous.mineBlasts?.some(event => event.id === blast.id)) continue;
      this.sound?.playExplosion();
    }

    const oldMap = new Map(previous.tanks.map(t => [t[0], t]));
    for (const tank of current.tanks) {
      const [id, x, y, angle, hp] = tank;
      const old = oldMap.get(id);
      if (old) {
        const oldHp = old[4];
        if (oldHp > 0 && hp < oldHp) {
          const wasShielded = oldHp > PHYSICS.hitPoints;
          const oldTimers = unpackBuffTimers(old[9]);
          const nearImpact = endImpacts.some(pt => Math.hypot(pt.x - x, pt.y - y) <= 44)
            || current.mineBlasts?.some(blast => Math.hypot(blast.x - x, blast.y - y) <= blast.radius);
          const naturalShieldFade = wasShielded && hp === PHYSICS.hitPoints && oldTimers.shield <= 0.08 && !nearImpact;
          if (!naturalShieldFade) {
            if (hp > 0) {
              this.hitAt.set(id, now);
              this.sound?.playHit(wasShielded);
              if (!reduced) {
                this.popups.push({
                  x,
                  y: y - 18,
                  text: wasShielded ? "-盾" : "-1",
                  color: wasShielded ? this.colors.shield : this.colors.hit,
                  bornAt: now,
                });
              }
            } else {
              if (!reduced) {
                this.popups.push({ x: old[1], y: old[2] - 18, text: "-1", color: this.colors.hit, bornAt: now });
                this.spawnExplosion(old[1], old[2], this.tankColors.get(id) ?? this.colors.shot, now);
              }
              this.sound?.playExplosion();
            }
          }
        } else if (oldHp === 0 && hp > 0) {
          this.spawnAt.set(id, now);
        }
        if (!reduced && oldHp > 0 && hp > 0) {
          const moved = Math.hypot(x - old[1], y - old[2]);
          if (moved > 1.2 && moved < 48) {
            const forward = Math.cos(angle) * (x - old[1]) + Math.sin(angle) * (y - old[2]);
            this.treadPhase.set(id, (this.treadPhase.get(id) ?? 0) + Math.sign(forward || 1) * moved);
            const prevPt = this.lastSamplePos.get(id);
            if (!prevPt || Math.hypot(x - prevPt.x, y - prevPt.y) >= 8) {
              this.treads.push({ x1: old[1], y1: old[2], x2: x, y2: y, angle, bornAt: now });
              if (this.treads.length > 160) this.treads.shift();
              this.lastSamplePos.set(id, { x, y });
            }
          }
        }
      } else if (hp > 0) {
        this.spawnAt.set(id, now);
      }
    }
  }

  private spawnExplosion(x: number, y: number, color: string, bornAt: number) {
    const shards: ExplosionShard[] = [];
    for (let i = 0; i < 7; i++) {
      const theta = (i / 7) * Math.PI * 2 + (i % 2) * 0.28;
      const speed = 42 + (i % 3) * 22;
      shards.push({
        vx: Math.cos(theta) * speed,
        vy: Math.sin(theta) * speed,
        size: 3.2 + (i % 2) * 1.6,
        angle: theta,
        spin: (i % 2 ? 1 : -1) * 5.2,
      });
    }
    this.explosions.push({ x, y, color, bornAt, shards });
  }

  private schedule() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(now => { this.pending = false; this.paint(now); });
  }

  private advanceRenderClock(now: number) {
    const frame = this.frame;
    if (!frame) return 16.67;
    const latestTime = frameTime(frame);
    const dt = this.lastPaintAt ? Math.min(64, Math.max(0, now - this.lastPaintAt)) : 16.67;
    this.lastPaintAt = now;

    if (!frame.running || this.playbackRate === 0) {
      this.renderTimeMs = latestTime;
      return dt;
    }

    const bufferMs = this.playbackRate < 0.9 ? 55 : this.playbackRate > 1.5 ? 110 : 85;
    const target = latestTime - bufferMs;
    const lag = target - this.renderTimeMs;
    if (Math.abs(lag) > 360 || this.tankSnapshots.length < 2) {
      this.renderTimeMs = Math.max(this.tankSnapshots[0]?.time ?? latestTime, target);
    } else {
      const rate = Math.max(0.88, Math.min(1.14, 1 + lag / 420));
      this.renderTimeMs += dt * this.playbackRate * rate;
      const minTime = this.tankSnapshots[0]?.time ?? (latestTime - 250);
      const maxTime = latestTime + 42;
      this.renderTimeMs = Math.max(minTime, Math.min(maxTime, this.renderTimeMs));
    }
    return dt;
  }

  private interpolateTanks(frame: ArenaFrame, map: ArenaMap, sinceFrame: number): RenderedTank[] {
    const snaps = this.tankSnapshots;
    const renderTime = this.renderTimeMs;
    let snapA = snaps[0];
    let snapB = snaps[snaps.length - 1];
    for (let i = 1; i < snaps.length; i++) {
      if (snaps[i].time >= renderTime) {
        snapA = snaps[i - 1];
        snapB = snaps[i];
        break;
      }
      snapA = snaps[i - 1];
      snapB = snaps[i];
    }

    const span = snapB && snapA ? snapB.time - snapA.time : 0;
    const rawT = span > 0 ? (renderTime - snapA.time) / span : 1;
    const t = Math.max(0, Math.min(1.38, rawT));

    return frame.tanks.map(cur => {
      const [id, curX, curY, curAngle, curHp, curRespawn, , curReload = 0, curFlags = 0, curPacked = 0] = cur;
      const a = snapA?.tanks.get(id);
      const b = snapB?.tanks.get(id) ?? cur;
      const [, bx, by, bAngle, bHp, bRespawn, , bReload = curReload, bFlags = curFlags, bPacked = curPacked] = b;

      if (a && a[4] > 0 && bHp > 0 && Math.hypot(bx - a[1], by - a[2]) <= 72) {
        const dAngle = Math.atan2(Math.sin(bAngle - a[3]), Math.cos(bAngle - a[3]));
        const x = Math.max(PHYSICS.tankRadius, Math.min(map.width - PHYSICS.tankRadius, mix(a[1], bx, t)));
        const y = Math.max(PHYSICS.tankRadius, Math.min(map.height - PHYSICS.tankRadius, mix(a[2], by, t)));
        const angle = a[3] + dAngle * t;
        const ta = unpackBuffTimers(a[9]);
        const tb = unpackBuffTimers(bPacked);
        const clampedT = clamp01(t);
        const extraDecay = Math.max(0, renderTime - (snapB?.time ?? renderTime));
        const overdriveRatio = (bFlags & 1) ? clamp01(mix(ta.overdrive, tb.overdrive, clampedT) - extraDecay / BEACON_RULES.overdriveMs) : 0;
        const ricochetRatio = (bFlags & 2) ? clamp01(mix(ta.ricochet, tb.ricochet, clampedT) - extraDecay / BEACON_RULES.ricochetMs) : 0;
        const shieldRatio = bHp > PHYSICS.hitPoints ? clamp01(mix(ta.shield || 1, tb.shield || 1, clampedT) - extraDecay / BEACON_RULES.shieldMs) : 0;
        const reloadNow = bReload > 0 ? Math.max(0, bReload - Math.max(0, renderTime - (snapB?.time ?? renderTime))) : 0;
        return {
          id, x, y, angle, hp: bHp, respawnMs: bRespawn, reloadMs: reloadNow,
          statusFlags: bFlags, overdriveRatio, ricochetRatio, shieldRatio,
        };
      }

      const timers = unpackBuffTimers(curPacked);
      const liveDelta = frame.running ? sinceFrame * this.playbackRate : 0;
      return {
        id,
        x: curX,
        y: curY,
        angle: curAngle,
        hp: curHp,
        respawnMs: Math.max(0, curRespawn - liveDelta),
        reloadMs: curHp > 0 && curReload > 0 ? Math.max(0, curReload - liveDelta) : 0,
        statusFlags: curFlags,
        overdriveRatio: (curFlags & 1) ? clamp01((timers.overdrive || 1) - liveDelta / BEACON_RULES.overdriveMs) : 0,
        ricochetRatio: (curFlags & 2) ? clamp01((timers.ricochet || 1) - liveDelta / BEACON_RULES.ricochetMs) : 0,
        shieldRatio: curHp > PHYSICS.hitPoints ? clamp01((timers.shield || 1) - liveDelta / BEACON_RULES.shieldMs) : 0,
      };
    });
  }

  private sampleShotPolyline(track: PersistentShot, time: number, map: ArenaMap): Point[] | undefined {
    const pts = track.points;
    if (!pts.length) return undefined;
    const first = pts[0];
    if (time < first[0]) return undefined;
    const last = pts[pts.length - 1];
    const baseTrail = track.powered ? 34 : 25;

    let headX = last[1];
    let headY = last[2];
    let segIdx = pts.length - 1;
    let trailBudget = baseTrail;

    if (track.endedAt !== undefined && time >= track.endedAt) {
      const over = time - track.endedAt;
      if (over >= SHOT_TAIL_HOLD_MS) return undefined;
      trailBudget = baseTrail * (1 - over / SHOT_TAIL_HOLD_MS);
    } else if (time <= last[0]) {
      for (let i = 1; i < pts.length; i++) {
        const [t1, x1, y1] = pts[i];
        if (time <= t1) {
          const [t0, x0, y0] = pts[i - 1];
          const u = t1 > t0 ? (time - t0) / (t1 - t0) : 1;
          headX = mix(x0, x1, u);
          headY = mix(y0, y1, u);
          segIdx = i - 1;
          break;
        }
      }
    } else {
      const extraSec = Math.min(0.042, (time - last[0]) / 1000);
      headX = Math.max(3, Math.min(map.width - 3, last[1] + track.vx * extraSec));
      headY = Math.max(3, Math.min(map.height - 3, last[2] + track.vy * extraSec));
    }

    const chain: Point[] = [{ x: headX, y: headY }];
    let rem = trailBudget;
    let cx = headX;
    let cy = headY;
    for (let k = segIdx; k >= 0 && rem > 0.2; k--) {
      const px = pts[k][1];
      const py = pts[k][2];
      const len = Math.hypot(px - cx, py - cy);
      if (len < 0.15) continue;
      if (len <= rem) {
        chain.push({ x: px, y: py });
        rem -= len;
        cx = px;
        cy = py;
      } else {
        const f = rem / len;
        chain.push({ x: cx + (px - cx) * f, y: cy + (py - cy) * f });
        rem = 0;
      }
    }
    return chain;
  }

  private ensureTerrainLayer(map: ArenaMap, rasterScale: number, ratio: number) {
    const pad = 20;
    const pixelScale = Math.min(3.2, rasterScale * ratio);
    const w = Math.max(1, Math.ceil((map.width + pad * 2) * pixelScale));
    const h = Math.max(1, Math.ceil((map.height + pad * 2) * pixelScale));
    const key = `${map.revision}:${map.width}x${map.height}:${w}x${h}:${this.colors.paper}:${this.colors.wall}`;
    if (this.terrainLayer && this.terrainKey === key) return { layer: this.terrainLayer, pad };

    const layer = this.terrainLayer ?? (this.terrainLayer = document.createElement("canvas"));
    layer.width = w;
    layer.height = h;
    const ctx = layer.getContext("2d")!;
    const { colors } = this;
    const scale = rasterScale;

    ctx.setTransform(pixelScale, 0, 0, pixelScale, pad * pixelScale, pad * pixelScale);
    ctx.clearRect(-pad, -pad, map.width + pad * 2, map.height + pad * 2);

    ctx.save();
    ctx.shadowColor = colors.wallShadow;
    ctx.shadowBlur = 12 / scale;
    ctx.shadowOffsetY = 3 / scale;
    ctx.fillStyle = colors.paper;
    ctx.fillRect(0, 0, map.width, map.height);
    ctx.restore();

    ctx.lineWidth = 1 / scale;
    drawGrid(ctx, map, 24, colors.grid);
    drawGrid(ctx, map, 96, colors.major);

    ctx.strokeStyle = colors.border;
    ctx.globalAlpha = 0.42;
    ctx.beginPath();
    const tick = 3.5 / scale;
    for (let x = 192; x < map.width; x += 192) {
      for (let y = 192; y < map.height; y += 192) {
        ctx.moveTo(x - tick, y); ctx.lineTo(x + tick, y);
        ctx.moveTo(x, y - tick); ctx.lineTo(x, y + tick);
      }
    }
    ctx.stroke();
    ctx.globalAlpha = 1;

    if (scale > 0.34) {
      ctx.fillStyle = colors.coord;
      ctx.font = `600 ${Math.max(9, 8.5 / scale)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
      ctx.textBaseline = "bottom";
      ctx.textAlign = "left";
      for (let idx = 0, x = 8; x < map.width - 48; x += 192, idx++) {
        ctx.fillText(String.fromCharCode(65 + (idx % 26)), x + 3 / scale, -4 / scale);
      }
      ctx.textBaseline = "top";
      ctx.textAlign = "right";
      for (let idx = 1, y = 8; y < map.height - 36; y += 192, idx++) {
        ctx.fillText(String(idx).padStart(2, "0"), -5 / scale, y + 2 / scale);
      }
    }

    ctx.fillStyle = colors.wallShadow;
    const shX = 2 / scale, shY = 2.6 / scale;
    for (const wall of map.walls) {
      ctx.fillRect(wall.x + shX, wall.y + shY, wall.width, wall.height);
    }

    ctx.fillStyle = colors.wall;
    for (const wall of map.walls) {
      ctx.fillRect(wall.x, wall.y, wall.width, wall.height);
    }

    ctx.save();
    ctx.beginPath();
    for (const wall of map.walls) ctx.rect(wall.x, wall.y, wall.width, wall.height);
    ctx.clip();
    ctx.strokeStyle = colors.wallHatch;
    ctx.lineWidth = 1 / scale;
    ctx.beginPath();
    const diagSpan = map.width + map.height;
    for (let d = -map.height; d < diagSpan; d += 9) {
      ctx.moveTo(d, 0);
      ctx.lineTo(d + map.height, map.height);
    }
    ctx.stroke();
    ctx.restore();

    const bevel = 1 / scale;
    ctx.lineWidth = bevel;
    for (const wall of map.walls) {
      ctx.strokeStyle = colors.wallTop;
      ctx.beginPath();
      ctx.moveTo(wall.x + bevel * 0.5, wall.y + wall.height - bevel * 0.5);
      ctx.lineTo(wall.x + bevel * 0.5, wall.y + bevel * 0.5);
      ctx.lineTo(wall.x + wall.width - bevel * 0.5, wall.y + bevel * 0.5);
      ctx.stroke();
    }

    ctx.strokeStyle = colors.border;
    ctx.lineWidth = 1.6 / scale;
    ctx.strokeRect(0, 0, map.width, map.height);

    const out = 5 / scale;
    const arm = 12 / scale;
    ctx.lineWidth = 2 / scale;
    ctx.beginPath();
    for (const [cx, sx] of [[0, 1], [map.width, -1]]) {
      for (const [cy, sy] of [[0, 1], [map.height, -1]]) {
        const bx = cx - sx * out, by = cy - sy * out;
        ctx.moveTo(bx + sx * arm, by);
        ctx.lineTo(bx, by);
        ctx.lineTo(bx, by + sy * arm);
      }
    }
    ctx.stroke();

    this.terrainKey = key;
    return { layer, pad };
  }

  private updateCamera(map: ArenaMap, width: number, height: number, margin: number, baseScale: number, tanks: RenderedTank[], dt: number) {
    const targetZoom = this.followMode ? 1.46 : 1;
    let targetX = map.width / 2;
    let targetY = map.height / 2;

    if (this.followMode && tanks.length) {
      const liveTanks = tanks.filter(t => t.hp > 0);
      let focus = tanks.find(t => t.id === this.inspectedId && t.hp > 0)
        ?? tanks.find(t => t.id === this.personalId && t.hp > 0);
      if (!focus && liveTanks.length) {
        focus = liveTanks.reduce((best, cur) => ((cur.statusFlags >> 2) > (best.statusFlags >> 2) ? cur : best), liveTanks[0]);
      }
      focus ??= tanks.find(t => t.id === this.inspectedId) ?? tanks[0];
      if (focus) {
        targetX = focus.x;
        targetY = focus.y;
      }
    }

    const halfW = Math.min(map.width / 2, (width - margin * 2) / (2 * baseScale * targetZoom));
    const halfH = Math.min(map.height / 2, (height - margin * 2) / (2 * baseScale * targetZoom));
    targetX = Math.max(halfW, Math.min(map.width - halfW, targetX));
    targetY = Math.max(halfH, Math.min(map.height - halfH, targetY));

    const blend = !this.camReady || this.reducedMotion.matches ? 1 : 1 - Math.exp(-dt / 145);
    this.camX = mix(this.camX, targetX, blend);
    this.camY = mix(this.camY, targetY, blend);
    this.camZoom = mix(this.camZoom, targetZoom, blend);
    this.camReady = true;

    return Math.abs(this.camZoom - targetZoom) > 0.004
      || Math.hypot(this.camX - targetX, this.camY - targetY) > 0.6;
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
      this.terrainKey = "";
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = colors.outside;
    ctx.fillRect(0, 0, width, height);
    if (!map) return;

    const margin = width < 550 ? 8 : 14;
    const baseScale = Math.min((width - margin * 2) / map.width, (height - margin * 2) / map.height);
    if (baseScale <= 0) return;

    const dt = this.advanceRenderClock(now);
    const frame = this.frame;
    const sinceFrame = Math.max(0, now - this.receivedAt);
    const renderedTanks = frame ? this.interpolateTanks(frame, map, sinceFrame) : [];
    const cameraMoving = this.updateCamera(map, width, height, margin, baseScale, renderedTanks, dt);

    const scale = baseScale * this.camZoom;
    const left = width / 2 - this.camX * scale;
    const top = height / 2 - this.camY * scale;

    const rasterScale = baseScale * (this.followMode ? 1.46 : 1);
    const { layer, pad } = this.ensureTerrainLayer(map, rasterScale, ratio);
    ctx.drawImage(
      layer,
      left - pad * scale,
      top - pad * scale,
      (map.width + pad * 2) * scale,
      (map.height + pad * 2) * scale,
    );

    ctx.save();
    ctx.translate(left, top);
    ctx.scale(scale, scale);

    this.drawTreads(scale, now);

    const sameRevision = this.frameMapRevision === map.revision;
    const warning = sameRevision ? frame?.wallChange : undefined;
    const animateLive = !!frame?.running && !this.reducedMotion.matches && this.playbackRate > 0;
    const liveAdvance = animateLive ? Math.min(sinceFrame * this.playbackRate, OBSERVER_INTERVAL_MS * 1.6) : 0;

    if (warning) {
      this.drawWallWarning(warning, scale, Math.min(liveAdvance, warning.remainingMs));
    }
    let beaconActive = false;
    let weaponActive = false;
    if (frame && sameRevision) {
      const { beacons, beacon, beaconPreviews, beaconPreview } = frame;
      if (beaconPreviews) {
        for (const preview of beaconPreviews) this.drawBeaconPreview(preview, scale, now, liveAdvance);
      } else if (beaconPreview) {
        this.drawBeaconPreview(beaconPreview, scale, now, liveAdvance);
      }
      if (beacons) {
        for (const active of beacons) this.drawBeacon(active, scale, now, liveAdvance);
      } else if (beacon) {
        this.drawBeacon(beacon, scale, now, liveAdvance);
      }
      beaconActive = animateLive && Boolean((beacons?.length ?? beacon) || (beaconPreviews?.length ?? beaconPreview));
      if (frame.laserWarnings || frame.laserTraces || frame.mines || frame.mineBlasts) {
        weaponActive = this.drawWeapons(frame, map, scale, now, liveAdvance, animateLive);
      }
    }

    if (this.inspectedId !== undefined) {
      const targetTank = renderedTanks.find(t => t.id === this.inspectedId && t.hp > 0);
      if (targetTank) {
        this.drawSightline(map, targetTank.id, targetTank.x, targetTank.y, targetTank.angle, scale);
      }
    }

    let hasActiveShots = false;
    if (this.shotHistory.size) {
      for (const track of this.shotHistory.values()) {
        const chain = this.sampleShotPolyline(track, this.renderTimeMs, map);
        if (chain) {
          hasActiveShots = true;
          this.drawShotPolyline(track.ownerId, chain, scale, track.powered);
        }
      }
    } else {
      for (const [, x, y, ownerId, powered] of frame?.shots ?? []) {
        hasActiveShots = true;
        this.drawShotPolyline(ownerId, [{ x, y }], scale, !!powered);
      }
    }

    const activeEffects = this.drawEffects(scale, now);

    let hasActiveTankAnim = false;
    const pendingLabels: PendingLabel[] = [];
    for (const tank of renderedTanks) {
      const { id, x, y, angle, hp, respawnMs, reloadMs, statusFlags } = tank;
      if (hp === 1 && animateLive && now - (this.smokeAt.get(id) ?? 0) > 135) {
        this.smokeAt.set(id, now);
        const jitter = ((id * 37 + Math.floor(now / 130)) % 9 - 4) * 1.4;
        this.smokes.push({
          x: x - Math.cos(angle) * 8 + jitter * 0.5,
          y: y - Math.sin(angle) * 8,
          vx: jitter * 2.5,
          vy: -16 - (id % 3) * 3,
          radius: 3.4,
          bornAt: now,
        });
      }
      if (hp === 0 || hp === 1 || reloadMs > 0 || (statusFlags & 3) !== 0 || hp > PHYSICS.hitPoints
        || (this.launchAt.get(id) ?? -1e9) > now - RECOIL_DURATION_MS
        || (this.hitAt.get(id) ?? -1e9) > now - HIT_FLASH_MS
        || (this.spawnAt.get(id) ?? -1e9) > now - SPAWN_PULSE_MS) {
        hasActiveTankAnim = true;
      }
      this.hitTargets.push({ id, x: left + x * scale, y: top + y * scale, radius: Math.max(14, 23 * scale) });
      const label = this.drawTank(tank, scale, now);
      if (label) pendingLabels.push(label);
    }

    this.drawLabelsCollisionFree(pendingLabels, scale, map);
    const activePopups = this.drawPopups(scale, now);
    ctx.restore();

    const latestWorld = frame ? frameTime(frame) : 0;
    const catchingUp = !!frame?.running && this.playbackRate > 0 && this.renderTimeMs < latestWorld;
    if (catchingUp || hasActiveShots || cameraMoving || activeEffects || activePopups || hasActiveTankAnim || beaconActive || weaponActive) {
      this.schedule();
    }
  }

  private drawTreads(scale: number, now: number) {
    if (!this.treads.length) return;
    this.treads = this.treads.filter(seg => now - seg.bornAt < TREAD_DURATION_MS);
    if (!this.treads.length) return;
    const { ctx, colors } = this;
    ctx.save();
    ctx.strokeStyle = colors.tread;
    ctx.lineWidth = Math.max(2.2, 1.8 / scale);
    ctx.lineCap = "round";
    for (const seg of this.treads) {
      const life = 1 - (now - seg.bornAt) / TREAD_DURATION_MS;
      ctx.globalAlpha = life * 0.85;
      const nx = -Math.sin(seg.angle) * 9.5;
      const ny = Math.cos(seg.angle) * 9.5;
      ctx.beginPath();
      ctx.moveTo(seg.x1 + nx, seg.y1 + ny);
      ctx.lineTo(seg.x2 + nx, seg.y2 + ny);
      ctx.moveTo(seg.x1 - nx, seg.y1 - ny);
      ctx.lineTo(seg.x2 - nx, seg.y2 - ny);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawSightline(map: ArenaMap, id: number, x: number, y: number, angle: number, scale: number) {
    const { ctx, colors } = this;
    const color = this.tankColors.get(id) ?? colors.shot;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const startX = x + ux * PHYSICS.muzzleOffset;
    const startY = y + uy * PHYSICS.muzzleOffset;
    if (startX <= 3 || startX >= map.width - 3 || startY <= 3 || startY >= map.height - 3) return;

    const hit1 = raycastSight(map, startX, startY, ux, uy, 680, PHYSICS.shotRadius);
    const hitX = startX + ux * hit1.distance;
    const hitY = startY + uy * hit1.distance;

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4 / scale;
    ctx.setLineDash([5 / scale, 4 / scale]);
    ctx.globalAlpha = 0.46;
    ctx.beginPath();
    ctx.moveTo(startX, startY);
    ctx.lineTo(hitX, hitY);
    ctx.stroke();

    if ((hit1.nx || hit1.ny) && hit1.distance > 4) {
      const dot = ux * hit1.nx + uy * hit1.ny;
      const rux = ux - 2 * dot * hit1.nx;
      const ruy = uy - 2 * dot * hit1.ny;
      const hit2 = raycastSight(map, hitX + hit1.nx * 0.5, hitY + hit1.ny * 0.5, rux, ruy, 260, PHYSICS.shotRadius);
      ctx.globalAlpha = 0.24;
      ctx.beginPath();
      ctx.moveTo(hitX, hitY);
      ctx.lineTo(hitX + rux * hit2.distance, hitY + ruy * hit2.distance);
      ctx.stroke();

      ctx.setLineDash([]);
      ctx.globalAlpha = 0.65;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(hitX, hitY, 2.6 / scale, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawEffects(scale: number, now: number) {
    const { ctx, colors } = this;
    this.sparks = this.sparks.filter(s => now - s.bornAt < SPARK_DURATION_MS);
    this.flashes = this.flashes.filter(f => now - f.bornAt < FLASH_DURATION_MS);
    this.explosions = this.explosions.filter(e => now - e.bornAt < EXPLOSION_DURATION_MS);
    this.smokes = this.smokes.filter(p => now - p.bornAt < SMOKE_DURATION_MS);

    if (!this.sparks.length && !this.flashes.length && !this.explosions.length && !this.smokes.length) return false;

    ctx.save();
    for (const puff of this.smokes) {
      const age = (now - puff.bornAt) / 1000;
      const t = clamp01((now - puff.bornAt) / SMOKE_DURATION_MS);
      ctx.fillStyle = colors.smoke;
      ctx.globalAlpha = (1 - t) * 0.72;
      ctx.beginPath();
      ctx.arc(puff.x + puff.vx * age, puff.y + puff.vy * age, puff.radius + t * 5.2, 0, Math.PI * 2);
      ctx.fill();
    }

    for (const flash of this.flashes) {
      const t = clamp01((now - flash.bornAt) / FLASH_DURATION_MS);
      const color = this.tankColors.get(flash.ownerId) ?? colors.shot;
      ctx.save();
      ctx.translate(flash.x, flash.y);
      ctx.rotate(flash.angle);
      ctx.globalAlpha = (1 - t) * 0.85;
      ctx.fillStyle = color;
      const len = (10 + t * 7) / Math.max(0.75, scale);
      const wid = (4.2 * (1 - t * 0.5)) / Math.max(0.75, scale);
      ctx.beginPath();
      ctx.moveTo(len, 0);
      ctx.lineTo(-2, -wid);
      ctx.lineTo(1, 0);
      ctx.lineTo(-2, wid);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    for (const spark of this.sparks) {
      const t = clamp01((now - spark.bornAt) / SPARK_DURATION_MS);
      const color = this.tankColors.get(spark.ownerId) ?? colors.shot;
      const radius = 3 + t * 13;
      ctx.save();
      ctx.translate(spark.x, spark.y);
      ctx.rotate(Math.PI / 4);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6 / scale;
      ctx.globalAlpha = (1 - t) * 0.9;
      ctx.strokeRect(-radius / 2, -radius / 2, radius, radius);
      const rayIn = 2 + t * 5;
      const rayOut = 5 + t * 12;
      ctx.beginPath();
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        ctx.moveTo(dx * rayIn, dy * rayIn);
        ctx.lineTo(dx * rayOut, dy * rayOut);
      }
      ctx.stroke();
      ctx.restore();
    }

    for (const exp of this.explosions) {
      const age = (now - exp.bornAt) / 1000;
      const t = clamp01((now - exp.bornAt) / EXPLOSION_DURATION_MS);
      const ease = 1 - (1 - t) ** 3;
      ctx.save();
      ctx.translate(exp.x, exp.y);
      ctx.strokeStyle = exp.color;
      ctx.lineWidth = (2.6 * (1 - t * 0.6)) / scale;
      ctx.globalAlpha = (1 - t) * 0.85;
      ctx.beginPath();
      ctx.arc(0, 0, 10 + ease * 28, 0, Math.PI * 2);
      ctx.stroke();

      ctx.lineWidth = 1.3 / scale;
      ctx.globalAlpha = (1 - t) * 0.45;
      ctx.beginPath();
      ctx.arc(0, 0, 5 + ease * 16, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = exp.color;
      ctx.globalAlpha = (1 - t) * 0.88;
      const drag = 1 - t * 0.35;
      for (const shard of exp.shards) {
        ctx.save();
        ctx.translate(shard.vx * age * drag, shard.vy * age * drag);
        ctx.rotate(shard.angle + shard.spin * age);
        ctx.fillRect(-shard.size / 2, -shard.size / 2, shard.size, shard.size * 0.68);
        ctx.restore();
      }
      ctx.restore();
    }
    ctx.restore();
    return true;
  }

  private drawPopups(scale: number, now: number) {
    this.popups = this.popups.filter(p => now - p.bornAt < POPUP_DURATION_MS);
    if (!this.popups.length) return false;
    const { ctx, colors } = this;
    ctx.save();
    ctx.font = `800 ${Math.max(11, 10 / scale)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.lineWidth = 3 / scale;
    for (const p of this.popups) {
      const t = clamp01((now - p.bornAt) / POPUP_DURATION_MS);
      const ease = 1 - (1 - t) ** 2;
      const py = p.y - ease * 15;
      ctx.globalAlpha = t < 0.7 ? 0.96 : 0.96 * (1 - (t - 0.7) / 0.3);
      ctx.strokeStyle = colors.paper;
      ctx.strokeText(p.text, p.x, py);
      ctx.fillStyle = p.color;
      ctx.fillText(p.text, p.x, py);
    }
    ctx.restore();
    return true;
  }

  private drawWeapons(frame: ArenaFrame, map: ArenaMap, scale: number, now: number, advance: number, animate: boolean) {
    let active = false;
    for (const mine of frame.mines ?? []) {
      if (mine.remainingMs <= advance) continue;
      this.drawMine(mine, map, scale, now, advance, animate);
      active ||= mine.armedInMs > advance;
    }
    for (const blast of frame.mineBlasts ?? []) {
      if (blast.remainingMs <= advance) continue;
      this.drawMineBlast(blast, map, scale, advance);
      active = true;
    }
    for (const warning of frame.laserWarnings ?? []) {
      if (warning.remainingMs <= advance) continue;
      this.drawLaser(warning, scale, advance, true);
      active = true;
    }
    for (const trace of frame.laserTraces ?? []) {
      if (trace.remainingMs <= advance) continue;
      this.drawLaser(trace, scale, advance, false, laserTraceImpacts(trace));
      active = true;
    }
    return animate && active;
  }

  private drawLaser(laser: LaserWarning, scale: number, advance: number, warning: boolean, impacts?: readonly Point[]) {
    const { ctx, colors } = this;
    const path = laserPath(laser);
    const origin = path?.[0] ?? laser;
    const time = warning ? WEAPON_RULES.laser.warningMs : WEAPON_RULES.laser.traceMs;
    const left = clamp01((laser.remainingMs - advance) / time);
    ctx.save();
    ctx.strokeStyle = colors.laser;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalAlpha = warning ? 0.95 - 0.32 * left : 0.26 + left * 0.68;
    ctx.lineWidth = (warning ? 2 : 4) / scale;
    if (warning) ctx.setLineDash([6 / scale, 4 / scale]);
    ctx.beginPath();
    ctx.moveTo(origin.x, origin.y);
    if (path) {
      for (let index = 1; index < path.length; index++) ctx.lineTo(path[index].x, path[index].y);
    } else {
      ctx.lineTo(laser.endX, laser.endY);
    }
    ctx.stroke();
    if (warning) {
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(origin.x, origin.y, 5 / scale, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - left));
      if (path) {
        const bendRadius = 3 / scale;
        for (let index = 1; index < path.length - 1; index++) {
          const bend = path[index];
          ctx.moveTo(bend.x + bendRadius, bend.y);
          ctx.arc(bend.x, bend.y, bendRadius, 0, Math.PI * 2);
        }
      }
      ctx.stroke();
    } else {
      ctx.strokeStyle = "#fff5fb";
      ctx.lineWidth = 1.4 / scale;
      ctx.stroke();
      if (impacts?.length) {
        const impactRadius = (2 + 2 * left) / scale;
        ctx.globalAlpha = left * 0.85;
        ctx.fillStyle = colors.laser;
        ctx.beginPath();
        for (const impact of impacts) {
          ctx.moveTo(impact.x + impactRadius, impact.y);
          ctx.arc(impact.x, impact.y, impactRadius, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    }
    ctx.restore();
  }

  private mineRange(map: ArenaMap, id: number, x: number, y: number, radius: number) {
    let ranges = this.mineRanges.get(id);
    if (!ranges || ranges.x !== x || ranges.y !== y) {
      if (this.mineRanges.size >= 64) this.mineRanges.clear();
      ranges = { x, y, paths: new Map() };
      this.mineRanges.set(id, ranges);
    }
    let path = ranges.paths.get(radius);
    if (!path) {
      path = mineRangePath(map, x, y, radius);
      ranges.paths.set(radius, path);
    }
    return path;
  }

  private drawMine({ id, x, y, triggerRadius, blastRadius, armedInMs }: MineHazard, map: ArenaMap, scale: number,
    now: number, advance: number, animate: boolean) {
    const { ctx, colors } = this;
    const armed = armedInMs <= advance;
    const pulse = !armed && animate ? 0.68 + 0.24 * Math.sin(now / 100) : 1;
    const trigger = this.mineRange(map, id, x, y, triggerRadius);
    const danger = this.mineRange(map, id, x, y, blastRadius);
    ctx.save();
    ctx.strokeStyle = colors.mine;
    ctx.lineWidth = 1.15 / scale;
    ctx.globalAlpha = armed ? 0.56 : 0.35 * pulse;
    ctx.setLineDash([5 / scale, 4 / scale]);
    ctx.stroke(danger);
    ctx.setLineDash([]);
    ctx.globalAlpha = armed ? 0.82 : 0.5 * pulse;
    ctx.stroke(trigger);
    ctx.globalAlpha = pulse;
    ctx.lineWidth = 1.6 / scale;
    const icon = 5 / scale;
    ctx.beginPath();
    ctx.moveTo(x, y - icon);
    ctx.lineTo(x + icon, y);
    ctx.lineTo(x, y + icon);
    ctx.lineTo(x - icon, y);
    ctx.closePath();
    ctx.fillStyle = armed ? colors.mine : colors.paper;
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  private drawMineBlast({ id, x, y, radius, remainingMs }: MineBlast, map: ArenaMap, scale: number, advance: number) {
    const { ctx, colors } = this;
    const left = clamp01((remainingMs - advance) / WEAPON_RULES.mine.traceMs);
    const area = this.mineRange(map, id, x, y, radius);
    ctx.save();
    ctx.fillStyle = colors.mine;
    ctx.globalAlpha = (left ** 2) * 0.34;
    ctx.fill(area);
    ctx.strokeStyle = colors.mine;
    ctx.lineWidth = (1.4 + 1.4 * left) / scale;
    ctx.globalAlpha = left * 0.92;
    ctx.stroke(area);
    ctx.restore();
  }

  private beaconStyle(kind: Beacon["kind"] = "shield") {
    const { colors } = this;
    if (kind === "weapon") return { color: colors.weapon, tag: "武器" };
    if (kind === "overdrive") return { color: colors.overdrive, tag: "超载" };
    if (kind === "ricochet") return { color: colors.ricochet, tag: "折射" };
    return { color: colors.beacon, tag: "护盾" };
  }

  private drawBeaconPreview({ x, y, radius, kind, remainingMs }: BeaconPreview, scale: number, now: number, liveAdvance: number) {
    const { ctx, colors } = this;
    const { color, tag } = this.beaconStyle(kind);
    const leftMs = Math.max(0, remainingMs - liveAdvance);
    const ratio = clamp01(leftMs / BEACON_RULES.previewMs);
    const pulse = this.reducedMotion.matches ? 0.8 : 0.58 + 0.32 * Math.sin(now / 120);

    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;

    // Shrinking outer lock-in ring
    ctx.globalAlpha = 0.55 * pulse;
    ctx.lineWidth = 1.5 / scale;
    ctx.beginPath();
    ctx.arc(x, y, radius + ratio * 15, 0, Math.PI * 2);
    ctx.stroke();

    // Dashed landing pad
    ctx.globalAlpha = 0.75;
    ctx.setLineDash([4 / scale, 3.5 / scale]);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Clockwise lock-in countdown arc
    ctx.lineWidth = 2.2 / scale;
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.arc(x, y, radius + 3.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - ratio));
    ctx.stroke();

    // Crosshair reticle ticks
    const rIn = radius * 0.42;
    const rOut = radius * 0.82;
    ctx.lineWidth = 1.4 / scale;
    ctx.beginPath();
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      ctx.moveTo(x + dx * rIn, y + dy * rIn);
      ctx.lineTo(x + dx * rOut, y + dy * rOut);
    }
    ctx.stroke();

    if (scale > 0.34) {
      const label = `空投 ${(leftMs / 1000).toFixed(1)}s · ${tag}`;
      ctx.font = `700 ${Math.max(9.5, 8.5 / scale)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.lineWidth = 2.8 / scale;
      ctx.strokeStyle = colors.paper;
      ctx.globalAlpha = 0.95;
      ctx.strokeText(label, x, y + radius + 5 / scale);
      ctx.fillText(label, x, y + radius + 5 / scale);
    }
    ctx.restore();
  }

  private drawBeacon({ x, y, radius, kind = "shield", remainingMs, lifetimeMs = BEACON_RULES.lifetimeMs }: Beacon, scale: number,
    now: number, liveAdvance: number) {
    const { ctx, colors } = this;
    const { color: beaconColor, tag } = this.beaconStyle(kind);
    const leftMs = remainingMs !== undefined ? Math.max(0, remainingMs - liveAdvance) : lifetimeMs;
    const lifeRatio = clamp01(leftMs / lifetimeMs);
    const urgent = leftMs <= 3_000 && !this.reducedMotion.matches;
    const urgentPulse = urgent ? 0.55 + 0.45 * Math.abs(Math.sin(now / 95)) : 1;
    const motion = this.reducedMotion.matches ? 0 : (now % 1500) / 1500;
    const rot = this.reducedMotion.matches ? 0 : (now / 2200) % (Math.PI * 2);

    ctx.save();
    const grad = ctx.createRadialGradient(x, y, 2, x, y, radius * 1.55);
    grad.addColorStop(0, `${beaconColor}38`);
    grad.addColorStop(1, "transparent");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, radius * 1.55, 0, Math.PI * 2);
    ctx.fill();

    // Inner core border
    ctx.strokeStyle = beaconColor;
    ctx.lineWidth = 1.6 / scale;
    ctx.globalAlpha = 0.88 * urgentPulse;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.stroke();

    // Dynamic shrinking outer despawn countdown ring (like respawn ring)
    const ringRadius = radius + Math.max(4, 3.6 / scale);
    ctx.lineWidth = 2 / scale;
    ctx.globalAlpha = 0.2;
    ctx.beginPath();
    ctx.arc(x, y, ringRadius, 0, Math.PI * 2);
    ctx.stroke();

    if (lifeRatio > 0.005) {
      ctx.lineWidth = (urgent ? 2.8 : 2.3) / scale;
      ctx.globalAlpha = 0.96 * urgentPulse;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(x, y, ringRadius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * lifeRatio);
      ctx.stroke();
      ctx.lineCap = "butt";
    }

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(kind === "overdrive" ? -rot * 1.4 : rot);
    ctx.setLineDash([4 / scale, 4 / scale]);
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.3 / scale;
    ctx.beginPath();
    ctx.arc(0, 0, radius * 0.68, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(x, y, ringRadius + motion * 9, 0, Math.PI * 2);
    ctx.globalAlpha = (0.45 - motion * 0.42) * urgentPulse;
    ctx.lineWidth = 1.2 / scale;
    ctx.stroke();

    ctx.globalAlpha = urgentPulse;
    ctx.lineWidth = 2.1 / scale;
    ctx.fillStyle = beaconColor;
    const icon = Math.max(radius * 0.34, 4.5 / scale);
    ctx.beginPath();
    if (kind === "overdrive") {
      ctx.moveTo(x + icon * 0.25, y - icon * 1.05);
      ctx.lineTo(x - icon * 0.65, y + icon * 0.1);
      ctx.lineTo(x + icon * 0.05, y + icon * 0.1);
      ctx.lineTo(x - icon * 0.25, y + icon * 1.05);
      ctx.lineTo(x + icon * 0.65, y - icon * 0.1);
      ctx.lineTo(x - icon * 0.05, y - icon * 0.1);
      ctx.closePath();
      ctx.fill();
    } else if (kind === "weapon") {
      ctx.rect(x - icon, y - icon * 0.72, icon * 2, icon * 1.44);
      ctx.moveTo(x - icon, y - icon * 0.1);
      ctx.lineTo(x + icon, y - icon * 0.1);
      ctx.stroke();
    } else if (kind === "ricochet") {
      ctx.moveTo(x, y - icon);
      ctx.lineTo(x + icon, y);
      ctx.lineTo(x, y + icon);
      ctx.lineTo(x - icon, y);
      ctx.closePath();
      ctx.stroke();
    } else {
      ctx.moveTo(x - icon, y);
      ctx.lineTo(x + icon, y);
      ctx.moveTo(x, y - icon);
      ctx.lineTo(x, y + icon);
      ctx.stroke();
    }

    if (scale > 0.35) {
      const badge = leftMs < 6_000 ? `${tag} · ${(leftMs / 1000).toFixed(1)}s` : tag;
      ctx.font = `700 ${Math.max(9.5, 8.5 / scale)}px Inter, "PingFang SC", system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.lineWidth = 2.8 / scale;
      ctx.strokeStyle = colors.paper;
      ctx.globalAlpha = 0.96;
      ctx.strokeText(badge, x, y + ringRadius + 3 / scale);
      ctx.fillText(badge, x, y + ringRadius + 3 / scale);
    }
    ctx.restore();
  }

  private drawShotPolyline(ownerId: number, chain: Point[], scale: number, powered = false) {
    const { ctx, colors } = this;
    const baseColor = this.tankColors.get(ownerId) ?? colors.shot;
    const color = powered ? colors.ricochet : baseColor;
    const head = chain[0];

    if (chain.length >= 2) {
      let totalLen = 0;
      const segLens: number[] = [];
      for (let i = 1; i < chain.length; i++) {
        const d = Math.hypot(chain[i].x - chain[i - 1].x, chain[i].y - chain[i - 1].y);
        segLens.push(d);
        totalLen += d;
      }

      if (totalLen > 0.5) {
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.strokeStyle = color;

        // Soft outer afterglow along full polyline
        ctx.globalAlpha = powered ? 0.26 : 0.18;
        ctx.lineWidth = (powered ? 6.4 : 5) / scale;
        ctx.beginPath();
        ctx.moveTo(head.x, head.y);
        for (let i = 1; i < chain.length; i++) ctx.lineTo(chain[i].x, chain[i].y);
        ctx.stroke();

        // Tapered multi-segment flame core (bends cleanly around bounce corners)
        let walked = 0;
        for (let i = 0; i < segLens.length; i++) {
          const p0 = chain[i];
          const p1 = chain[i + 1];
          const len = segLens[i];
          const subSteps = Math.max(1, Math.ceil(len / 6));
          for (let s = 0; s < subSteps; s++) {
            const u0 = s / subSteps;
            const u1 = (s + 1) / subSteps;
            const distMid = walked + len * ((u0 + u1) * 0.5);
            const fade = Math.max(0.06, 1 - distMid / totalLen);
            ctx.globalAlpha = fade * (powered ? 0.92 : 0.84);
            ctx.lineWidth = ((powered ? 3.8 : 3.0) * (0.35 + 0.65 * fade)) / scale;
            ctx.beginPath();
            ctx.moveTo(mix(p0.x, p1.x, u0), mix(p0.y, p1.y, u0));
            ctx.lineTo(mix(p0.x, p1.x, u1), mix(p0.y, p1.y, u1));
            ctx.stroke();
          }
          walked += len;
        }
        ctx.restore();
      }
    }

    const r = Math.max(powered ? 3.8 : 3.3, (powered ? 2.6 : 2.2) / scale);
    ctx.beginPath();
    ctx.fillStyle = color;
    ctx.arc(head.x, head.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.fillStyle = "#ffffffdd";
    ctx.arc(head.x, head.y, r * 0.46, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawWallWarning({ remove, add, remainingMs }: WallChangeNotice, scale: number, elapsed: number) {
    const { ctx, colors } = this;
    const leftMs = Math.max(0, remainingMs - elapsed);
    const seconds = (MAP_RULES.wallWarningMs - leftMs) / 1000;
    const pulse = this.reducedMotion.matches ? .88 : .62 + .32 * Math.cos(seconds * Math.PI * 2);

    ctx.save();
    ctx.lineWidth = 2.6 / scale;
    ctx.globalAlpha = pulse;
    ctx.strokeStyle = colors.warningRemove;
    ctx.fillStyle = colors.warningFill;
    ctx.fillRect(remove.x, remove.y, remove.width, remove.height);
    ctx.strokeRect(remove.x, remove.y, remove.width, remove.height);

    ctx.strokeStyle = colors.warningAdd;
    ctx.fillStyle = colors.warningAdd;
    ctx.globalAlpha = pulse * .3;
    ctx.fillRect(add.x, add.y, add.width, add.height);
    ctx.globalAlpha = pulse;
    ctx.setLineDash([5 / scale, 3 / scale]);
    ctx.strokeRect(add.x, add.y, add.width, add.height);
    ctx.setLineDash([]);

    if (scale > 0.32) {
      const badge = `${(leftMs / 1000).toFixed(1)}s`;
      ctx.font = `700 ${Math.max(10, 9.5 / scale)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      const cx = add.x + add.width / 2;
      const cy = add.y - 4 / scale;
      ctx.lineWidth = 3 / scale;
      ctx.strokeStyle = colors.paper;
      ctx.globalAlpha = 0.94;
      ctx.strokeText(badge, cx, cy);
      ctx.fillStyle = colors.warningAdd;
      ctx.fillText(badge, cx, cy);
    }
    ctx.restore();
  }

  private drawBuffArc(radius: number, ratio: number, color: string, scale: number) {
    const { ctx } = this;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.9 / scale;
    ctx.globalAlpha = 0.22;
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.stroke();

    if (ratio > 0.008) {
      ctx.globalAlpha = 0.94;
      ctx.lineWidth = 2.2 / scale;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(0, 0, radius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ratio);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawTank(tank: RenderedTank, scale: number, now: number): PendingLabel | undefined {
    const { id, x, y, angle, hp, respawnMs, reloadMs, statusFlags, overdriveRatio, ricochetRatio, shieldRatio } = tank;
    const { ctx, colors } = this;
    const entry = this.byId.get(id);
    const color = this.tankColors.get(id) ?? colors.shot;
    const hasOverdrive = (statusFlags & 1) !== 0 && overdriveRatio > 0;
    const hasRicochet = (statusFlags & 2) !== 0 && ricochetRatio > 0;
    const streak = statusFlags >> 2;
    const hasShield = hp > PHYSICS.hitPoints;

    ctx.save();
    ctx.translate(x, y);
    const barWidth = Math.max(26, 18 / scale);
    const barHeight = Math.max(3.6, 2.5 / scale);
    const barY = -24 - barHeight;

    const spawnedAge = now - (this.spawnAt.get(id) ?? -1e9);
    if (hp > 0 && spawnedAge >= 0 && spawnedAge < SPAWN_PULSE_MS && !this.reducedMotion.matches) {
      const t = spawnedAge / SPAWN_PULSE_MS;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.globalAlpha = (1 - t) * 0.7;
      ctx.lineWidth = 1.8 / scale;
      ctx.beginPath();
      ctx.arc(0, 0, 15 + (1 - t) * 14, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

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
      if (hasShield) {
        ctx.save();
        ctx.fillStyle = `${colors.shield}1e`;
        ctx.beginPath();
        ctx.arc(0, 0, 17.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        this.drawBuffArc(17.8, shieldRatio || 1, colors.shield, scale);
      }
      if (hasOverdrive) {
        this.drawBuffArc(20.2, overdriveRatio, colors.overdrive, scale);
      }
      if (hasRicochet) {
        this.drawBuffArc(hasOverdrive ? 22.6 : 20.2, ricochetRatio, colors.ricochet, scale);
        ctx.save();
        ctx.strokeStyle = colors.ricochet;
        ctx.lineWidth = 1.6 / scale;
        ctx.globalAlpha = 0.82;
        ctx.beginPath();
        ctx.arc(Math.cos(angle) * 17, Math.sin(angle) * 17, 4.1, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      if (id === this.personalId) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6 / Math.max(0.7, scale);
        ctx.beginPath();
        ctx.arc(0, 0, hasOverdrive && hasRicochet ? 25 : 22.2, 0, Math.PI * 2);
        ctx.stroke();
      }

      const recoilAge = now - (this.launchAt.get(id) ?? -1e9);
      const recoil = recoilAge >= 0 && recoilAge < RECOIL_DURATION_MS && !this.reducedMotion.matches
        ? ((1 - recoilAge / RECOIL_DURATION_MS) ** 2) * 5.2 : 0;
      const hitAge = now - (this.hitAt.get(id) ?? -1e9);
      const hitFlash = hitAge >= 0 && hitAge < HIT_FLASH_MS;

      this.drawArmor(angle, color, recoil, this.treadPhase.get(id) ?? 0, hitFlash);
      const carrier = this.weaponCarriers.get(id);
      if (carrier) this.drawWeaponBadge(carrier.kind, carrier.ammo, scale);

      if (hitFlash && !this.reducedMotion.matches) {
        const t = hitAge / HIT_FLASH_MS;
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2.2 / scale;
        ctx.globalAlpha = 1 - t;
        ctx.beginPath();
        ctx.arc(0, 0, 16 + t * 8, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // Segmented HP bar + low-HP critical pulse
      const lowHp = hp === 1;
      const lowPulse = lowHp && !this.reducedMotion.matches ? 0.72 + 0.28 * Math.abs(Math.sin(now / 160)) : 1;
      ctx.lineWidth = 1 / scale;
      ctx.strokeStyle = hasShield ? colors.shield : colors.paper;
      armorPiece(ctx, -barWidth / 2, barY, barWidth, barHeight, barHeight / 2, colors.border, true);
      const remaining = barWidth * Math.min(hp / PHYSICS.hitPoints, 1);
      if (remaining > 0) {
        ctx.globalAlpha = lowPulse;
        const fill = hasShield ? colors.shield : lowHp ? colors.hit : color;
        armorPiece(ctx, -barWidth / 2, barY, remaining, barHeight, Math.min(remaining, barHeight) / 2, fill);
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = colors.paper;
      ctx.fillRect(-0.6 / scale, barY, 1.2 / scale, barHeight);

      if (reloadMs > 0) {
        const maxReload = hasOverdrive ? PHYSICS.reloadMs * 0.5 : PHYSICS.reloadMs;
        const reloadRatio = clamp01(1 - reloadMs / maxReload);
        const ry = barY + barHeight + Math.max(1.5, 1.2 / scale);
        const rh = Math.max(1.8, 1.4 / scale);
        ctx.fillStyle = `${colors.border}88`;
        ctx.fillRect(-barWidth / 2, ry, barWidth, rh);
        ctx.fillStyle = hasOverdrive ? colors.overdrive : color;
        ctx.globalAlpha = 0.88;
        ctx.fillRect(-barWidth / 2, ry, barWidth * reloadRatio, rh);
        ctx.globalAlpha = 1;
      }
    } else {
      const ratioLeft = clamp01(1 - respawnMs / 3000);
      ctx.strokeStyle = `${color}55`;
      ctx.lineWidth = 1.8;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(0, 0, 13, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(0, 0, 13, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ratioLeft);
      ctx.stroke();
    }
    ctx.restore();

    const username = id === SPARRING_BOT_ID ? SPARRING_BOT_NAME : (entry?.username ?? `#${id}`);
    const baseName = id !== SPARRING_BOT_ID && entry?.label === "hidden"
      ? ""
      : entry?.tankName ? `${username}（${entry.tankName}）` : username;
    const bountyText = hp > 0 && streak >= BEACON_RULES.bountyStreak ? `${streak}连杀 · ` : "";
    const text = hp > 0
      ? baseName
      : [baseName, `${(respawnMs / 1000).toFixed(1)}s`].filter(Boolean).join(" · ");

    if (!text && !bountyText) return undefined;
    const priority = (id === this.personalId ? 8 : 0) + (id === this.inspectedId ? 4 : 0) + (hp > 0 ? 2 : 0);
    return {
      id,
      x,
      y,
      barTopY: y + (hp > 0 ? barY - Math.max(3, 2 / scale) : -18),
      text,
      bountyText,
      alive: hp > 0,
      priority,
      color,
    };
  }

  private drawWeaponBadge(weapon: WeaponKind, ammo: number, scale: number) {
    const { ctx, colors } = this;
    const color = weapon === "scatter" ? colors.weapon : colors[weapon];
    const width = 37 / scale;
    const height = 12 / scale;
    const top = 13;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1 / scale;
    armorPiece(ctx, -width / 2, top, width, height, 3 / scale, colors.paper, true);
    ctx.fillStyle = color;
    ctx.font = `750 ${9 / scale}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`${WEAPON_NAMES[weapon]} ×${ammo}`, 0, top + height / 2);
    ctx.restore();
  }

  private drawLabelsCollisionFree(labels: PendingLabel[], scale: number, map: ArenaMap) {
    if (!labels.length) return;
    const { ctx, colors } = this;
    labels.sort((a, b) => b.priority - a.priority || a.y - b.y || a.id - b.id);

    const placed: { l: number; r: number; t: number; b: number }[] = [];
    const edge = 3 / scale;
    const maxWidth = map.width - edge * 2;

    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";

    for (const item of labels) {
      const fontPx = (item.alive ? Math.max(12.2, 10.6 / scale) : Math.max(10.8, 9.4 / scale));
      ctx.font = `700 ${fontPx}px Inter, "PingFang SC", system-ui, sans-serif`;
      const fullText = `${item.bountyText}${item.text}`;
      const textWidth = Math.min(ctx.measureText(fullText).width, maxWidth);
      const halfW = textWidth / 2;
      const drawX = Math.max(edge + halfW, Math.min(item.x, map.width - edge - halfW));

      const padX = 3 / scale;
      const boxH = fontPx + 2 / scale;
      let drawY = item.barTopY;

      for (let attempt = 0; attempt < 5; attempt++) {
        const l = drawX - halfW - padX;
        const r = drawX + halfW + padX;
        const t = drawY - boxH;
        const b = drawY + 2 / scale;
        const hit = placed.find(box => !(r < box.l || l > box.r || b < box.t || t > box.b));
        if (!hit) break;
        const upY = hit.t - 2.5 / scale;
        if (upY - boxH >= 4 / scale) {
          drawY = upY;
        } else {
          drawY = Math.min(map.height - 4 / scale, item.y + 30 + attempt * (boxH + 2 / scale));
        }
      }

      placed.push({ l: drawX - halfW - padX, r: drawX + halfW + padX, t: drawY - boxH, b: drawY + 2 / scale });

      ctx.globalAlpha = item.alive ? 1 : 0.68;
      ctx.lineWidth = (item.alive ? 3.2 : 2.6) / scale;
      ctx.strokeStyle = colors.paper;
      ctx.strokeText(fullText, drawX, drawY, maxWidth);

      if (item.bountyText) {
        const bWidth = ctx.measureText(item.bountyText).width;
        const restWidth = ctx.measureText(item.text).width;
        const total = bWidth + restWidth;
        const startX = drawX - total / 2;
        ctx.textAlign = "left";
        ctx.fillStyle = colors.crown;
        ctx.fillText(item.bountyText, startX, drawY);
        ctx.fillStyle = colors.ink;
        ctx.fillText(item.text, startX + bWidth, drawY);
        ctx.textAlign = "center";
      } else {
        ctx.fillStyle = item.alive ? (item.id === SPARRING_BOT_ID ? colors.sparring : colors.ink) : item.color;
        ctx.fillText(fullText, drawX, drawY, maxWidth);
      }
    }
    ctx.restore();
  }

  private drawArmor(angle: number, color: string, recoil: number, treadDist: number, hitFlash: boolean) {
    const { ctx, colors } = this;
    ctx.save();
    ctx.rotate(angle + Math.PI / 2);
    ctx.scale(.6, .6);

    ctx.fillStyle = colors.wallShadow;
    ctx.beginPath();
    ctx.roundRect(-20, -15, 42, 39, 5);
    ctx.fill();

    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 2;
    const bodyFill = hitFlash ? "#ffffff" : colors.armor;
    const turretFill = hitFlash ? "#ffffff" : color;

    const offset = ((treadDist * 1.4) % 7 + 7) % 7;
    for (const x of [-21, 12]) {
      armorPiece(ctx, x, -16, 9, 37, 3, bodyFill, true);
      ctx.fillStyle = colors.wall;
      for (let ty = -13 + offset; ty <= 17; ty += 7) {
        ctx.fillRect(x + 2, ty, 5, 2.2);
      }
    }
    armorPiece(ctx, -12, -18, 24, 40, 4, bodyFill, true);
    armorPiece(ctx, -3, -30 + recoil, 6, 20, 1.7, bodyFill, true);
    armorPiece(ctx, -4.2, -31.5 + recoil, 8.4, 3.8, 1.2, turretFill, true);
    armorPiece(ctx, -8.5, -12.5, 17, 17, 3.5, turretFill, true);
    ctx.fillStyle = hitFlash ? color : "#ffffff55";
    ctx.fillRect(-3.5, -9.5, 7, 3);
    ctx.restore();
  }
}
