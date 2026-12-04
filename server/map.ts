import { MAP_RULES, MAP_THEMES, PHYSICS, type ArenaMap, type Point, type Wall } from "../shared/protocol.js";

const WALL_MARGIN = 36;
const LAYOUT_VERSION = 4;
const THEME_COUNT = MAP_THEMES.length;
const {
  initialWidth, initialHeight, growWidth, growHeight, multiplayerExtraWidth, multiplayerExtraHeight,
  wallThickness, mainLaneWidth,
} = MAP_RULES;

const horizontal = (left: number, right: number, y: number): Wall => {
  const l = Math.round(Math.min(left, right));
  const r = Math.round(Math.max(left, right));
  return { x: l, y: Math.round(y) - wallThickness / 2, width: Math.max(24, r - l), height: wallThickness };
};
const vertical = (x: number, top: number, bottom: number): Wall => {
  const t = Math.round(Math.min(top, bottom));
  const b = Math.round(Math.max(top, bottom));
  return { x: Math.round(x) - wallThickness / 2, y: t, width: wallThickness, height: Math.max(24, b - t) };
};
const mirrorWall = (wall: Wall, width: number, height: number): Wall => ({
  x: width - wall.x - wall.width,
  y: height - wall.y - wall.height,
  width: wall.width,
  height: wall.height,
});

type Waypoint = [x: number, y: number];

function passages(...route: Waypoint[]): Wall[] {
  return route.slice(1).map(([x, y], index) => {
    const [fromX, fromY] = route[index];
    return {
      x: Math.min(x, fromX) - mainLaneWidth / 2,
      y: Math.min(y, fromY) - mainLaneWidth / 2,
      width: Math.abs(x - fromX) + mainLaneWidth,
      height: Math.abs(y - fromY) + mainLaneWidth,
    };
  });
}

function perimeterPassages(width: number, height: number) {
  const right = width - 64;
  const bottom = height - 55;
  return passages([64, 55], [right, 55], [right, bottom], [64, bottom], [64, 55]);
}

export interface WallShift { index: number; remove: Wall; add: Wall }
export interface TerrainOccupant extends Point { radius: number }

interface ThemeGeometry {
  width: number;
  height: number;
  lanes: Wall[];
  fixed: Wall[];
  slots: Wall[];
}

const geometryCache = new Map<string, ThemeGeometry>();

function legacyStageSize(stage: number) {
  return { width: initialWidth + (stage - 1) * growWidth, height: initialHeight + (stage - 1) * growHeight };
}

export function stageSize(stage: number) {
  const { width, height } = legacyStageSize(stage);
  return stage > 1 ? { width: width + multiplayerExtraWidth, height: height + multiplayerExtraHeight } : { width, height };
}

function matchesSize(map: ArenaMap, { width, height }: { width: number; height: number }) {
  return map.width === width && map.height === height;
}

function normalizeTheme(theme: number | undefined) {
  return (((theme ?? 0) % THEME_COUNT) + THEME_COUNT) % THEME_COUNT;
}

export function touches(wall: Wall, x: number, y: number, radius: number) {
  const dx = x - Math.max(wall.x, Math.min(x, wall.x + wall.width));
  const dy = y - Math.max(wall.y, Math.min(y, wall.y + wall.height));
  return dx * dx + dy * dy <= radius * radius;
}

export function wallDistance(map: ArenaMap, x: number, y: number) {
  let nearestSquared = Infinity;
  for (const wall of map.walls) {
    const dx = x - Math.max(wall.x, Math.min(x, wall.x + wall.width));
    const dy = y - Math.max(wall.y, Math.min(y, wall.y + wall.height));
    const squared = dx * dx + dy * dy;
    if (squared < nearestSquared) nearestSquared = squared;
  }
  return Math.sqrt(nearestSquared);
}

function nearWall(wall: Wall, occupants: readonly Point[]) {
  return occupants.some(({ x, y }) => touches(wall, x, y, WALL_MARGIN));
}

function separated(a: Wall, b: Wall, gap: number) {
  return a.x + a.width + gap <= b.x || b.x + b.width + gap <= a.x
    || a.y + a.height + gap <= b.y || b.y + b.height + gap <= a.y;
}

function sameWall(a: Wall, b: Wall) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function keepsLanes(wall: Wall, lanes: readonly Wall[]) {
  return lanes.every(lane => separated(wall, lane, 0));
}

function clearSlot(slot: Wall, walls: readonly Wall[], lanes: readonly Wall[], width: number, height: number) {
  return slot.x >= 98 && slot.x + slot.width <= width - 98
    && slot.y >= 90 && slot.y + slot.height <= height - 90
    && keepsLanes(slot, lanes)
    && walls.every(wall => separated(wall, slot, mainLaneWidth));
}

function tryAddPair(walls: Wall[], moduleWalls: readonly Wall[], width: number, height: number, lanes: readonly Wall[], gap = mainLaneWidth + 2) {
  const mirrored = moduleWalls.map(wall => mirrorWall(wall, width, height));
  const combined = [...moduleWalls, ...mirrored];
  for (const wall of combined) {
    if (wall.x < 98 || wall.x + wall.width > width - 98 || wall.y < 90 || wall.y + wall.height > height - 90) return false;
    if (!keepsLanes(wall, lanes)) return false;
  }
  for (const first of moduleWalls) {
    for (const second of mirrored) {
      if (!separated(first, second, gap)) return false;
    }
  }
  for (const wall of combined) {
    if (!walls.every(existing => separated(wall, existing, gap))) return false;
  }
  walls.push(...combined);
  return true;
}

function themeGeometry(stage: number, rawTheme?: number, { width, height } = stageSize(stage)): ThemeGeometry {
  const theme = normalizeTheme(rawTheme);
  const key = `${stage}:${theme}:${width}x${height}`;
  const cached = geometryCache.get(key);
  if (cached) return cached;

  const cx = Math.round(width / 2);
  const cy = Math.round(height / 2);
  const rx = width / 2 - 104;
  const ry = height / 2 - 96;
  const ux = (t: number) => Math.round(cx + t * rx);
  const uy = (t: number) => Math.round(cy + t * ry);
  const scale = 1 + Math.min(stage - 1, 5) * 0.07;
  const len = (base: number) => Math.round(base * scale);
  const lanes = perimeterPassages(width, height);
  const fixed: Wall[] = [];

  if (theme === 0) {
    // 十字回廊: 4 quadrant L-bastions framing N/S & E/W central corridors
    const x1 = ux(-0.24), y1 = uy(-0.74);
    tryAddPair(fixed, [horizontal(x1 - len(142), x1 + 4, y1), vertical(x1, y1 - 4, Math.min(cy - 40, y1 + len(96)))], width, height, lanes);
    const x2 = ux(0.46), y2 = uy(-0.66);
    tryAddPair(fixed, [horizontal(x2 - 4, x2 + len(132), y2), vertical(x2, y2 - 4, Math.min(cy - 38, y2 + len(92)))], width, height, lanes);
    const x3 = ux(-0.84), y3 = uy(-0.18);
    tryAddPair(fixed, [vertical(x3, y3 - len(56), y3 + len(58))], width, height, lanes);
    const x4 = ux(0.08), y4 = uy(-0.82);
    tryAddPair(fixed, [horizontal(x4 - len(56), x4 + len(56), y4)], width, height, lanes);
  } else if (theme === 1) {
    // 双环折角: inner & outer bank-shot corners with pocket-free diagonal lanes
    const x1 = ux(-0.42), y1 = uy(-0.74);
    tryAddPair(fixed, [horizontal(x1 - 4, x1 + len(132), y1), vertical(x1, y1 - 4, Math.min(cy - 40, y1 + len(94)))], width, height, lanes);
    const x2 = ux(-0.82), y2 = uy(0.74);
    tryAddPair(fixed, [horizontal(x2 - 4, x2 + len(124), y2), vertical(x2 + len(124) - 4, Math.max(cy + 40, y2 - len(92)), y2 + 4)], width, height, lanes);
    const x3 = ux(-0.76), y3 = uy(-0.26);
    tryAddPair(fixed, [vertical(x3, y3 - len(52), y3 + len(56))], width, height, lanes);
    const x4 = ux(0.16), y4 = uy(-0.42);
    tryAddPair(fixed, [horizontal(x4 - len(52), x4 + len(56), y4)], width, height, lanes);
  } else if (theme === 2) {
    // 错列矩阵: 3-lane weave T-pillars and staggered screens
    const x1 = ux(-0.42), y1 = uy(-0.06);
    tryAddPair(fixed, [vertical(x1, y1 - len(52), y1 + len(54)), horizontal(x1 - len(46), x1 + len(46), y1)], width, height, lanes);
    const x2 = ux(0.08), y2 = uy(-0.82);
    tryAddPair(fixed, [horizontal(x2 - len(72), x2 + len(72), y2)], width, height, lanes);
    const x3 = ux(-0.72), y3 = uy(-0.84);
    tryAddPair(fixed, [horizontal(x3 - len(52), x3 + len(58), y3)], width, height, lanes);
    const x4 = ux(-0.84), y4 = uy(0.82);
    tryAddPair(fixed, [vertical(x4, Math.max(cy + 42, y4 - len(68)), y4 + 4), horizontal(x4 - 4, x4 + len(82), y4)], width, height, lanes);
  } else {
    // 四象堡垒: 4 symmetric corner citadels around an open central coliseum
    const x1 = ux(-0.54), y1 = uy(-0.52);
    tryAddPair(fixed, [horizontal(x1 - len(128), x1 + 4, y1), vertical(x1, Math.max(94, y1 - len(84)), y1 + 4)], width, height, lanes);
    const x2 = ux(0.54), y2 = uy(-0.52);
    tryAddPair(fixed, [horizontal(x2 - 4, x2 + len(128), y2), vertical(x2, Math.max(94, y2 - len(84)), y2 + 4)], width, height, lanes);
    const x3 = ux(-0.84), y3 = cy;
    tryAddPair(fixed, [horizontal(x3 - len(36), x3 + len(58), y3)], width, height, lanes);
    const x4 = ux(-0.08), y4 = uy(-0.78);
    tryAddPair(fixed, [horizontal(x4 - len(62), x4 + len(62), y4)], width, height, lanes);
  }

  const slotLen = Math.round(64 * Math.min(1.3, scale));
  const halfSlot = Math.round(slotLen / 2);
  const rawSlotPool: Wall[] = theme % 2 === 0
    ? [horizontal(cx - halfSlot, cx + halfSlot, cy), vertical(cx, cy - halfSlot, cy + halfSlot)]
    : [vertical(cx, cy - halfSlot, cy + halfSlot), horizontal(cx - halfSlot, cx + halfSlot, cy)];

  const symAnchors: readonly [number, number, "h" | "v"][] = [
    [-0.22, 0.0, "v"], [0.0, -0.44, "h"], [-0.52, 0.08, "v"], [-0.58, 0.62, "h"],
    [0.58, -0.68, "h"], [-0.28, -0.82, "h"], [0.30, -0.82, "h"], [-0.84, 0.42, "h"],
    [-0.84, -0.48, "h"], [-0.66, -0.22, "v"], [-0.36, 0.48, "v"], [-0.14, 0.36, "h"],
    [-0.74, 0.82, "h"], [0.74, -0.82, "h"], [-0.86, 0.0, "v"], [0.0, -0.86, "h"],
  ];
  for (let index = 0; index < symAnchors.length; index++) {
    const [tx, ty, dir] = symAnchors[(index + theme * 3) % symAnchors.length];
    const sx = ux(tx), sy = uy(ty);
    const wall = dir === "h" ? horizontal(sx - halfSlot, sx + halfSlot, sy) : vertical(sx, sy - halfSlot, sy + halfSlot);
    rawSlotPool.push(wall, mirrorWall(wall, width, height));
  }
  for (let gy = 104 + (theme % 2) * 14; gy <= cy; gy += 28) {
    for (let gx = 118 + (theme >> 1) * 18; gx <= width - 118; gx += 44) {
      const hWall = horizontal(gx - halfSlot, gx + halfSlot, gy);
      const vWall = vertical(gx, gy - halfSlot, gy + halfSlot);
      if ((gx + gy + theme) % 2 === 0) rawSlotPool.push(hWall, mirrorWall(hWall, width, height), vWall, mirrorWall(vWall, width, height));
      else rawSlotPool.push(vWall, mirrorWall(vWall, width, height), hWall, mirrorWall(hWall, width, height));
    }
  }

  const collectSlots = (wallList: readonly Wall[]) => {
    const picked: Wall[] = [];
    for (const slot of rawSlotPool) {
      if (!clearSlot(slot, wallList, lanes, width, height)) continue;
      if (picked.some(existing => sameWall(existing, slot))) continue;
      const isCenter = Math.abs(slot.x + slot.width / 2 - cx) <= 4 && Math.abs(slot.y + slot.height / 2 - cy) <= 4;
      const conflicts = picked.filter(existing => !separated(existing, slot, mainLaneWidth));
      const onlyCenterFlip = isCenter && conflicts.length === 1
        && Math.abs(conflicts[0].x + conflicts[0].width / 2 - cx) <= 4
        && Math.abs(conflicts[0].y + conflicts[0].height / 2 - cy) <= 4;
      if (conflicts.length && !onlyCenterFlip) continue;
      picked.push(slot);
      if (picked.length >= 10) break;
    }
    return picked;
  };

  let slots = collectSlots(fixed);

  // Populate intermediate & outer cover rings progressively (+1 symmetric pair per stage) so large maps stay balanced without bloating QuickJS raycasts
  if (stage >= 2) {
    const extraModules: readonly Wall[][] = [
      [horizontal(ux(-0.66) - len(46), ux(-0.66) + len(46), uy(-0.42))],
      [horizontal(ux(0.66) - len(46), ux(0.66) + len(46), uy(-0.42))],
      [vertical(ux(-0.20), uy(-0.18) - len(42), uy(-0.18) + len(42))],
      [vertical(ux(0.62), cy - len(44), cy + len(44))],
      [horizontal(cx - len(54), cx + len(54), uy(-0.88))],
      [vertical(ux(-0.88), uy(0.38) - len(44), uy(0.38) + len(44))],
      [horizontal(ux(-0.48) - len(46), ux(-0.48) + len(46), uy(-0.86))],
      [horizontal(ux(0.48) - len(46), ux(0.48) + len(46), uy(-0.86))],
      [vertical(ux(-0.68), uy(-0.78), uy(-0.78) + len(74)), horizontal(ux(-0.68) - 4, ux(-0.68) + len(74), uy(-0.78))],
      [vertical(ux(0.68), uy(-0.78), uy(-0.78) + len(74)), horizontal(ux(0.68) - len(74), ux(0.68) + 4, uy(-0.78))],
    ];
    const maxExtraPairs = Math.min(stage - 1, 3) + Math.floor(Math.max(0, stage - 4) / 2);
    const minRequiredSlots = stage >= 5 ? 7 : 6;
    let addedPairs = 0;
    for (let index = 0; index < extraModules.length && addedPairs < maxExtraPairs; index++) {
      const mod = extraModules[(index + theme * 3) % extraModules.length];
      const snapshot = fixed.length;
      if (tryAddPair(fixed, mod, width, height, lanes, mainLaneWidth + 6)) {
        const remaining = collectSlots(fixed);
        if (remaining.length < minRequiredSlots) fixed.length = snapshot;
        else {
          slots = remaining;
          addedPairs++;
        }
      }
    }
  }

  const result: ThemeGeometry = { width, height, lanes, fixed, slots };
  if (geometryCache.size >= 64) geometryCache.clear();
  geometryCache.set(key, result);
  return result;
}

function activeSlotTargetCount(stage: number) {
  return stage >= 5 ? 3 : 2;
}

function selectInitialSlots(geometry: ThemeGeometry, stage: number, occupants: readonly TerrainOccupant[]) {
  const target = activeSlotTargetCount(stage);
  const { width, height, fixed, slots } = geometry;
  const clearOfOccupants = slots.filter(wall => !occupants.some(({ x, y, radius }) => touches(wall, x, y, radius)));
  const ordered = [...clearOfOccupants, ...slots.filter(wall => !clearOfOccupants.includes(wall))];
  const chosen: Wall[] = [];
  for (const slot of ordered) {
    if (!chosen.every(existing => separated(existing, slot, mainLaneWidth))) continue;
    const candidate: ArenaMap = { width, height, stage, revision: 1, walls: [...fixed, ...chosen, slot] };
    if (!connected(candidate)) continue;
    chosen.push(slot);
    if (chosen.length >= target) break;
  }
  return chosen;
}

export function initialMap(theme = 0): ArenaMap {
  const normalized = normalizeTheme(theme);
  const geometry = themeGeometry(1, normalized);
  const slots = selectInitialSlots(geometry, 1, []);
  return {
    width: geometry.width,
    height: geometry.height,
    stage: 1,
    revision: 1,
    theme: normalized,
    layoutVersion: LAYOUT_VERSION,
    walls: [...geometry.fixed, ...slots],
  };
}

export function needsTerrainUpdate(map: ArenaMap, stage: number, theme = map.theme ?? 0) {
  return map.layoutVersion !== LAYOUT_VERSION
    || map.stage !== stage
    || normalizeTheme(map.theme) !== normalizeTheme(theme)
    || !matchesSize(map, stageSize(stage));
}

export function needsImmediateTerrainUpdate(map: ArenaMap) {
  // Keep a saved round on its existing board until the next round begins.
  return map.layoutVersion !== LAYOUT_VERSION
    || (!matchesSize(map, stageSize(map.stage)) && !matchesSize(map, legacyStageSize(map.stage)));
}

export function obstructed(map: ArenaMap, x: number, y: number, radius: number) {
  return x < radius || x > map.width - radius || y < radius || y > map.height - radius
    || map.walls.some(wall => touches(wall, x, y, radius));
}

const NUDGE_ANGLES = [
  0, Math.PI / 2, Math.PI, -Math.PI / 2,
  Math.PI / 4, 3 * Math.PI / 4, -3 * Math.PI / 4, -Math.PI / 4,
  Math.PI / 8, 3 * Math.PI / 8, 5 * Math.PI / 8, 7 * Math.PI / 8,
  -7 * Math.PI / 8, -5 * Math.PI / 8, -3 * Math.PI / 8, -Math.PI / 8,
];

export function nudgePoint(map: ArenaMap, point: Point, radius: number, avoid: readonly Point[] = [], avoidRadius = 0): Point | undefined {
  const clear = (x: number, y: number) =>
    !obstructed(map, x, y, radius)
    && avoid.every(other => (other.x - x) ** 2 + (other.y - y) ** 2 >= avoidRadius ** 2);
  if (clear(point.x, point.y)) return point;
  for (let distance = 4; distance <= 76; distance += 4) {
    for (const angle of NUDGE_ANGLES) {
      const x = Math.round((point.x + Math.cos(angle) * distance) * 100) / 100;
      const y = Math.round((point.y + Math.sin(angle) * distance) * 100) / 100;
      if (clear(x, y)) return { x, y };
    }
  }
  return undefined;
}

export const CONTACT_EPSILON = 1e-7;

export interface Contact {
  at: number;
  normals: Point[];
}

export function redirect(vector: Point, normals: Point[], factor: number) {
  for (const normal of normals) {
    const toward = vector.x * normal.x + vector.y * normal.y;
    if (toward >= 0) continue;
    vector.x -= factor * toward * normal.x;
    vector.y -= factor * toward * normal.y;
  }
}

export function circleContact(start: Point, delta: Point, center: Point, radius: number, hitOnTouch = false) {
  const x = start.x - center.x;
  const y = start.y - center.y;
  const speedSquared = delta.x ** 2 + delta.y ** 2;
  const approach = x * delta.x + y * delta.y;
  if (approach >= 0) return;
  const discriminant = approach ** 2 - speedSquared * (x ** 2 + y ** 2 - radius ** 2);
  if (discriminant < 0) return;
  const time = Math.max(0, (-approach - Math.sqrt(discriminant)) / speedSquared);
  if (time > 1 + CONTACT_EPSILON) return;
  const at = Math.min(time, 1);
  const normalX = x + at * delta.x;
  const normalY = y + at * delta.y;
  const length = Math.hypot(normalX, normalY);
  if (!length || (!hitOnTouch && normalX * delta.x + normalY * delta.y >= -CONTACT_EPSILON)) return;
  return { at, normal: { x: normalX / length, y: normalY / length } };
}

export function includeContact(current: Contact | undefined, at: number, normal: Point): Contact | undefined {
  if (at < -CONTACT_EPSILON || at > 1 + CONTACT_EPSILON) return current;
  at = Math.max(0, Math.min(1, at));
  if (!current || at < current.at - CONTACT_EPSILON) return { at, normals: [normal] };
  if (Math.abs(at - current.at) <= CONTACT_EPSILON
      && !current.normals.some(other => other.x * normal.x + other.y * normal.y > 1 - CONTACT_EPSILON)) {
    current.normals.push(normal);
  }
  return current;
}

export function mapContact(map: ArenaMap, start: Point, delta: Point, radius: number) {
  let first: Contact | undefined;
  const add = (at: number, x: number, y: number) => { first = includeContact(first, at, { x, y }); };
  if (delta.x < 0) add((radius - start.x) / delta.x, 1, 0);
  if (delta.x > 0) add((map.width - radius - start.x) / delta.x, -1, 0);
  if (delta.y < 0) add((radius - start.y) / delta.y, 0, 1);
  if (delta.y > 0) add((map.height - radius - start.y) / delta.y, 0, -1);

  const endX = start.x + delta.x;
  const endY = start.y + delta.y;
  for (const { x: left, y: top, width, height } of map.walls) {
    const right = left + width;
    const bottom = top + height;
    if (Math.max(start.x, endX) < left - radius || Math.min(start.x, endX) > right + radius
      || Math.max(start.y, endY) < top - radius || Math.min(start.y, endY) > bottom + radius) continue;

    if (delta.x) {
      const normal = delta.x > 0 ? -1 : 1;
      const edge = normal < 0 ? left : right;
      const at = (edge + normal * radius - start.x) / delta.x;
      const y = start.y + delta.y * at;
      if (y >= top && y <= bottom) add(at, normal, 0);
    }
    if (delta.y) {
      const normal = delta.y > 0 ? -1 : 1;
      const edge = normal < 0 ? top : bottom;
      const at = (edge + normal * radius - start.y) / delta.y;
      const x = start.x + delta.x * at;
      if (x >= left && x <= right) add(at, 0, normal);
    }
    // A moving circle meets the exposed quarter-circle at a rectangle's corner.
    for (const [x, sideX] of [[left, -1], [right, 1]]) {
      for (const [y, sideY] of [[top, -1], [bottom, 1]]) {
        const contact = circleContact(start, delta, { x, y }, radius);
        if (contact && contact.normal.x * sideX >= 0 && contact.normal.y * sideY >= 0) {
          first = includeContact(first, contact.at, contact.normal);
        }
      }
    }
  }
  return first;
}

export function connected(map: ArenaMap) {
  const spacing = 24;
  const columns = Math.floor((map.width - 40) / spacing) + 1;
  const rows = Math.floor((map.height - 40) / spacing) + 1;
  const open = new Set<number>();
  const point = (index: number) => ({ x: 20 + (index % columns) * spacing, y: 20 + Math.floor(index / columns) * spacing });
  for (let index = 0; index < columns * rows; index++) {
    const { x, y } = point(index);
    if (!obstructed(map, x, y, PHYSICS.tankRadius + 2)) open.add(index);
  }
  const start = open.values().next().value;
  if (start === undefined) return false;
  const pending = [start];
  open.delete(start);
  for (let i = 0; i < pending.length; i++) {
    const current = pending[i];
    const { x, y } = point(current);
    const neighbors = [current - columns, current + columns];
    if (current % columns) neighbors.push(current - 1);
    if (current % columns < columns - 1) neighbors.push(current + 1);
    for (const next of neighbors) {
      if (!open.has(next)) continue;
      const target = point(next);
      if (obstructed(map, (x + target.x) / 2, (y + target.y) / 2, PHYSICS.tankRadius + 2)) continue;
      open.delete(next);
      pending.push(next);
    }
  }
  return open.size === 0;
}

export function updateRoundTerrain(
  map: ArenaMap,
  stage: number,
  occupants: readonly TerrainOccupant[],
  theme = map.layoutVersion === LAYOUT_VERSION ? normalizeTheme((map.theme ?? 0) + 1) : 0,
) {
  const targetTheme = normalizeTheme(theme);
  if (!needsTerrainUpdate(map, stage, targetTheme)) return;
  const geometry = themeGeometry(stage, targetTheme);
  if (geometry.fixed.some(wall => !keepsLanes(wall, geometry.lanes))) return;
  const slots = selectInitialSlots(geometry, stage, occupants);
  const candidate: ArenaMap = {
    width: geometry.width,
    height: geometry.height,
    stage,
    revision: map.revision + 1,
    theme: targetTheme,
    layoutVersion: LAYOUT_VERSION,
    walls: [...geometry.fixed, ...slots],
  };
  return connected(candidate) ? candidate : undefined;
}

export function applyWallShift(map: ArenaMap, shift: WallShift) {
  if (needsImmediateTerrainUpdate(map)) return;
  const { index, remove, add } = shift;
  const previous = map.walls[index];
  if (!previous || !sameWall(previous, remove) || sameWall(remove, add)) return;
  const geometry = themeGeometry(map.stage, map.theme, map);
  if (![remove, add].every(wall => geometry.slots.some(slot => sameWall(slot, wall)))) return;
  const others = map.walls.filter((_, at) => at !== index);
  if (!clearSlot(add, others, geometry.lanes, map.width, map.height)) return;

  const walls = [...map.walls];
  walls[index] = add;
  const candidate: ArenaMap = { ...map, walls, revision: map.revision + 1 };
  return connected(candidate) ? candidate : undefined;
}

export function planWallShift(map: ArenaMap, tankOccupants: readonly Point[]): WallShift | undefined {
  if (needsImmediateTerrainUpdate(map)) return;
  const { slots } = themeGeometry(map.stage, map.theme, map);
  const movableIndices: number[] = [];
  for (let index = 0; index < map.walls.length; index++) {
    if (slots.some(slot => sameWall(slot, map.walls[index]))) movableIndices.push(index);
  }
  if (!movableIndices.length) return;

  let fallbackClearAdd: WallShift | undefined;
  let fallbackAny: WallShift | undefined;
  const startOffset = map.revision % movableIndices.length;

  for (let order = 0; order < movableIndices.length; order++) {
    const index = movableIndices[(startOffset + order) % movableIndices.length];
    const remove = map.walls[index];
    const removeClear = !nearWall(remove, tankOccupants);
    const activeAt = slots.findIndex(slot => sameWall(slot, remove));
    if (activeAt < 0) continue;
    for (let step = 1; step < slots.length; step++) {
      const add = slots[(activeAt + step + map.revision) % slots.length];
      if (sameWall(remove, add)) continue;
      const shift: WallShift = { index, remove, add };
      if (!applyWallShift(map, shift)) continue;
      const addClear = !nearWall(add, tankOccupants);
      if (removeClear && addClear) return shift;
      if (addClear) fallbackClearAdd ??= shift;
      fallbackAny ??= shift;
    }
  }
  return fallbackClearAdd ?? fallbackAny;
}
