import { MAP_RULES, PHYSICS, type ArenaMap, type Point, type Wall } from "../shared/protocol.js";

const WALL_MARGIN = 36;
const WALL_CLEARANCE = PHYSICS.tankRadius * 2 + 4;
const WALL_SHIFT_GRID = 24;
const WALL_SHIFT_ATTEMPTS = 64;
const WALL_SHIFT_CONNECTIVITY_CHECKS = 4;

export interface WallShift { index: number; remove: Wall; add: Wall }

export function initialMap(): ArenaMap {
  return {
    width: MAP_RULES.initialWidth, height: MAP_RULES.initialHeight, stage: 1, revision: 1,
    walls: [
      { x: 148, y: 0, width: 12, height: 153 },
      { x: 148, y: 147, width: 194, height: 12 },
      { x: 0, y: 312, width: 157, height: 12 },
      { x: 146, y: 315, width: 12, height: 98 },
      { x: 255, y: 261, width: 12, height: 235 },
      { x: 262, y: 260, width: 148, height: 12 },
      { x: 400, y: 260, width: 12, height: 92 },
      { x: 474, y: 0, width: 12, height: 109 },
      { x: 474, y: 186, width: 183, height: 12 },
      { x: 647, y: 186, width: 12, height: 142 },
      { x: 527, y: 386, width: 241, height: 12 },
      { x: 757, y: 387, width: 12, height: 109 },
      { x: 757, y: 78, width: 12, height: 162 },
      { x: 763, y: 78, width: 197, height: 12 },
      { x: 862, y: 187, width: 12, height: 136 },
    ],
  };
}

export function resizeMapToStage(map: ArenaMap): ArenaMap {
  const width = Math.max(map.width, MAP_RULES.initialWidth + (map.stage - 1) * MAP_RULES.growWidth);
  const height = Math.max(map.height, MAP_RULES.initialHeight + (map.stage - 1) * MAP_RULES.growHeight);
  return width === map.width && height === map.height ? map : { ...map, width, height, revision: map.revision + 1 };
}

function touches(wall: Wall, x: number, y: number, radius: number) {
  const dx = x - Math.max(wall.x, Math.min(x, wall.x + wall.width));
  const dy = y - Math.max(wall.y, Math.min(y, wall.y + wall.height));
  return dx * dx + dy * dy <= radius * radius;
}

function interior(wall: Wall, width: number, height: number) {
  return wall.x >= WALL_MARGIN && wall.y >= WALL_MARGIN && wall.x + wall.width <= width - WALL_MARGIN
    && wall.y + wall.height <= height - WALL_MARGIN;
}

function occupied(wall: Wall, occupants: readonly Point[]) {
  return occupants.some(({ x, y }) => touches(wall, x, y, WALL_MARGIN));
}

function separated(a: Wall, b: Wall, gap: number) {
  return a.x + a.width + gap <= b.x || b.x + b.width + gap <= a.x
    || a.y + a.height + gap <= b.y || b.y + b.height + gap <= a.y;
}

function sameWall(a: Wall, b: Wall) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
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

export function expandMap(current: ArenaMap, occupants: Point[]): ArenaMap {
  const { width, height, revision } = current;
  const map = { width: width + MAP_RULES.growWidth, height: height + MAP_RULES.growHeight,
    stage: current.stage + 1, revision: revision + 1, walls: [...current.walls] };
  const newWalls = [
    { x: width + 82, y: 116, width: 12, height: 112 },
    { x: width + 102, y: height - 80, width: 90, height: 12 },
    { x: width / 2 - 100, y: height + 42, width: 170, height: 12 },
  ];
  for (const wall of newWalls) {
    map.walls.push(wall);
    if (!connected(map)) map.walls.pop();
  }

  for (let offset = 0; offset < current.walls.length; offset++) {
    const index = (offset + revision * 5) % current.walls.length;
    const previous = current.walls[index];
    if (!interior(previous, width, height)) continue;
    const next = {
      x: previous.x + (previous.width - previous.height) / 2,
      y: previous.y + (previous.height - previous.width) / 2,
      width: previous.height, height: previous.width,
    };
    if (!interior(next, width, height) || occupied(previous, occupants) || occupied(next, occupants)) continue;
    map.walls[index] = next;
    if (connected(map)) break;
    map.walls[index] = previous;
  }
  return map;
}

function candidateMap(map: ArenaMap, shift: WallShift, occupants: readonly Point[]) {
  const { index, remove, add } = shift;
  const previous = map.walls[index];
  if (!previous || !sameWall(previous, remove) || !interior(remove, map.width, map.height)
    || !interior(add, map.width, map.height) || !separated(remove, add, WALL_CLEARANCE)
    || occupied(remove, occupants) || occupied(add, occupants)) return;
  if (map.walls.some((wall, at) => at !== index && !separated(wall, add, WALL_CLEARANCE))) return;

  const walls = [...map.walls];
  walls[index] = add;
  return { ...map, walls, revision: map.revision + 1 };
}

export function applyWallShift(map: ArenaMap, shift: WallShift, occupants: readonly Point[]) {
  const candidate = candidateMap(map, shift, occupants);
  return candidate && connected(candidate) ? candidate : undefined;
}

export function planWallShift(map: ArenaMap, occupants: readonly Point[]): WallShift | undefined {
  const choices = map.walls.flatMap((wall, index) => interior(wall, map.width, map.height) && !occupied(wall, occupants)
    ? [{ remove: wall, index }] : []);
  if (!choices.length) return;

  let connectivityChecks = 0;
  for (let attempt = 0; attempt < WALL_SHIFT_ATTEMPTS && connectivityChecks < WALL_SHIFT_CONNECTIVITY_CHECKS; attempt++) {
    const { remove, index } = choices[Math.floor(Math.random() * choices.length)];
    const [width, height] = Math.random() < .5 ? [remove.width, remove.height] : [remove.height, remove.width];
    const columns = Math.floor((map.width - width - WALL_MARGIN * 2) / WALL_SHIFT_GRID) + 1;
    const rows = Math.floor((map.height - height - WALL_MARGIN * 2) / WALL_SHIFT_GRID) + 1;
    if (columns <= 0 || rows <= 0) continue;
    const add = { x: WALL_MARGIN + Math.floor(Math.random() * columns) * WALL_SHIFT_GRID,
      y: WALL_MARGIN + Math.floor(Math.random() * rows) * WALL_SHIFT_GRID, width, height };
    const shift = { index, remove, add };
    const candidate = candidateMap(map, shift, occupants);
    if (!candidate) continue;
    connectivityChecks++;
    if (connected(candidate)) return shift;
  }
}
