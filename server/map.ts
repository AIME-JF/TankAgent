import { MAP_RULES, PHYSICS, type ArenaMap, type Point, type Wall } from "../shared/protocol.js";

const WALL_MARGIN = 36;
const LAYOUT_VERSION = 3;
const { initialWidth, initialHeight, growWidth, growHeight, wallThickness, mainLaneWidth } = MAP_RULES;

const horizontal = (left: number, right: number, y: number): Wall =>
  ({ x: left, y: y - wallThickness / 2, width: right - left, height: wallThickness });
const vertical = (x: number, top: number, bottom: number): Wall =>
  ({ x: x - wallThickness / 2, y: top, width: wallThickness, height: bottom - top });

const BASE_WALLS = [
  horizontal(151, 352, 139), vertical(252, 135, 270), horizontal(248, 397, 266),
  vertical(724, 110, 239), horizontal(565, 728, 235), vertical(569, 231, 356), horizontal(565, 658, 352),
  horizontal(821, 944, 216), vertical(825, 212, 394), horizontal(742, 829, 390),
  vertical(159, 311, 460), horizontal(155, 368, 456), vertical(364, 380, 460),
];
const BASE_SLOTS = [
  horizontal(105, 177, 230), horizontal(231, 295, 360),
  horizontal(810, 894, 121), horizontal(895, 969, 437), vertical(641, 108, 161),
];

type Waypoint = [x: number, y: number];

function passages(...route: Waypoint[]): Wall[] {
  return route.slice(1).map(([x, y], index) => {
    const [fromX, fromY] = route[index];
    return { x: Math.min(x, fromX) - mainLaneWidth / 2, y: Math.min(y, fromY) - mainLaneWidth / 2,
      width: Math.abs(x - fromX) + mainLaneWidth, height: Math.abs(y - fromY) + mainLaneWidth };
  });
}

function mainPassages(width: number, height: number) {
  const right = width - 64;
  const bottom = height - 55;
  return [
    ...passages([64, 55], [right, 55], [right, bottom], [64, bottom], [64, 55]),
    ...passages([459, 55], [459, 188], [482, 188], [482, 390], [448, 390], [448, bottom]),
  ];
}

export interface WallShift { index: number; remove: Wall; add: Wall }
export interface TerrainOccupant extends Point { radius: number }

function stageSize(stage: number) {
  return { width: initialWidth + (stage - 1) * growWidth, height: initialHeight + (stage - 1) * growHeight };
}

function coverSlots(stage: number) {
  const slots = [...BASE_SLOTS];
  for (let previous = 1; previous < stage; previous++) {
    const y = previous % 2 ? 382 : 495;
    slots.push(vertical(stageSize(previous).width + 59, y, y + 76));
  }
  return slots;
}

function fixedWalls(stage: number) {
  const walls = [...BASE_WALLS];
  for (let previous = 1; previous < stage; previous++) {
    const { width, height } = stageSize(previous);
    const x = width + 55;
    const y = previous % 2 ? 165 : 278;
    const southWallStart = previous % 2 ? 230 : 614;
    walls.push(vertical(x, y, y + 105), horizontal(x - 42, x + 4, y + 101),
      horizontal(southWallStart, southWallStart + 112, height - 24));
  }
  return walls;
}

export function initialMap(): ArenaMap {
  return { ...stageSize(1), stage: 1, revision: 1, layoutVersion: LAYOUT_VERSION, walls: [...fixedWalls(1), BASE_SLOTS[0]] };
}

export function needsTerrainUpdate(map: ArenaMap, stage: number) {
  const { width, height } = stageSize(stage);
  return map.layoutVersion !== LAYOUT_VERSION || map.stage !== stage || map.width !== width || map.height !== height;
}

function touches(wall: Wall, x: number, y: number, radius: number) {
  const dx = x - Math.max(wall.x, Math.min(x, wall.x + wall.width));
  const dy = y - Math.max(wall.y, Math.min(y, wall.y + wall.height));
  return dx * dx + dy * dy <= radius * radius;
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

function keepsMainLanes(wall: Wall, lanes: readonly Wall[]) {
  return lanes.every(lane => separated(wall, lane, 0));
}

function clearSlot(slot: Wall, walls: readonly Wall[], lanes: readonly Wall[]) {
  return keepsMainLanes(slot, lanes) && walls.every(wall => separated(wall, slot, mainLaneWidth));
}

export function obstructed(map: ArenaMap, x: number, y: number, radius: number) {
  return x < radius || x > map.width - radius || y < radius || y > map.height - radius
    || map.walls.some(wall => touches(wall, x, y, radius));
}

export const CONTACT_EPSILON = 1e-7;

export interface Contact {
  at: number;
  normals: Point[];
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

function connected(map: ArenaMap) {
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

export function updateRoundTerrain(map: ArenaMap, stage: number, occupants: readonly TerrainOccupant[]) {
  if (!needsTerrainUpdate(map, stage)) return;
  const { width, height } = stageSize(stage);
  const lanes = mainPassages(width, height);
  const fixed = fixedWalls(stage);
  const slots = coverSlots(stage).filter(slot => clearSlot(slot, fixed, lanes));
  const activeSlot = map.layoutVersion === LAYOUT_VERSION
    ? slots.find(slot => map.walls.some(wall => sameWall(slot, wall))) : undefined;
  if (fixed.some(wall => !keepsMainLanes(wall, lanes))) return;
  const ordered = activeSlot ? [activeSlot, ...slots.filter(slot => slot !== activeSlot)] : slots;
  const available = ordered.filter(wall => !occupants.some(({ x, y, radius }) => touches(wall, x, y, radius)));
  for (const slot of new Set([...available, ...ordered])) {
    const candidate = { width, height, stage, revision: map.revision + 1, layoutVersion: LAYOUT_VERSION, walls: [...fixed, slot] };
    if (connected(candidate)) return candidate;
  }
}

export function applyWallShift(map: ArenaMap, shift: WallShift, occupants: readonly Point[]) {
  if (needsTerrainUpdate(map, map.stage)) return;
  const { index, remove, add } = shift;
  const previous = map.walls[index];
  if (!previous || !sameWall(previous, remove) || sameWall(remove, add)
    || nearWall(remove, occupants) || nearWall(add, occupants)) return;
  const slots = coverSlots(map.stage);
  if (![remove, add].every(wall => slots.some(slot => sameWall(slot, wall)))) return;
  if (!clearSlot(add, map.walls.filter((_, at) => at !== index), mainPassages(map.width, map.height))) return;

  const walls = [...map.walls];
  walls[index] = add;
  const candidate = { ...map, walls, revision: map.revision + 1 };
  return connected(candidate) ? candidate : undefined;
}

export function planWallShift(map: ArenaMap, occupants: readonly Point[]): WallShift | undefined {
  if (needsTerrainUpdate(map, map.stage)) return;
  const slots = coverSlots(map.stage);
  const index = map.walls.findIndex(wall => slots.some(slot => sameWall(slot, wall)));
  if (index < 0) return;
  const remove = map.walls[index];
  if (nearWall(remove, occupants)) return;
  const active = slots.findIndex(slot => sameWall(slot, remove));
  for (let offset = 1; offset < slots.length; offset++) {
    const add = slots[(active + offset) % slots.length];
    const shift = { index, remove, add };
    if (applyWallShift(map, shift, occupants)) return shift;
  }
}
