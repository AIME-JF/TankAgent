import { WEAPON_RULES, type ArenaMap, type Point } from "../shared/protocol.js";
import { CONTACT_EPSILON, mapContact, obstructed, redirect, type Contact } from "./map.js";

function pointAlong(start: Point, delta: Point, fraction: number): Point {
  return { x: start.x + delta.x * fraction, y: start.y + delta.y * fraction };
}

function difference(from: Point, to: Point): Point {
  return { x: to.x - from.x, y: to.y - from.y };
}

function leavesMirror(map: ArenaMap, start: Point, delta: Point, length: number) {
  // The mirror point itself touches the wall. Probe just beyond it to reject
  // tangent exit paths or an adjoining wall, then sweep from the exact point.
  const probe = pointAlong(start, delta, CONTACT_EPSILON / length);
  return !obstructed(map, probe.x, probe.y, 0);
}

export function planLaserPath(map: ArenaMap, start: Point, direction: Point, range: number, maxBounces: number): Point[] {
  const length = Math.hypot(direction.x, direction.y);
  if (!(length > CONTACT_EPSILON && Number.isFinite(length))
      || !(range > CONTACT_EPSILON && Number.isFinite(range)) || obstructed(map, start.x, start.y, 0)) {
    return [start, start];
  }

  const limit = Math.min(WEAPON_RULES.laser.maxBounces, Math.max(0, Math.floor(maxBounces) || 0));
  const scale = range / length;
  const delta = { x: direction.x * scale, y: direction.y * scale };
  const path = [start];
  for (let bounce = 0; bounce <= limit; bounce++) {
    const origin = path[path.length - 1];
    const reach = Math.hypot(delta.x, delta.y);
    if (reach <= CONTACT_EPSILON || (bounce > 0 && !leavesMirror(map, origin, delta, reach))) break;

    const contact = mapContact(map, origin, delta, 0);
    const fraction = contact?.at ?? 1;
    if (fraction * reach <= CONTACT_EPSILON) break;
    path.push(pointAlong(origin, delta, fraction));
    if (!contact || bounce === limit) break;

    delta.x *= 1 - fraction;
    delta.y *= 1 - fraction;
    redirect(delta, contact.normals, 2);
  }
  return path.length > 1 ? path : [start, start];
}

function matchesReflection(incoming: Point, incomingLength: number, contact: Contact, outgoing: Point) {
  const outgoingLength = Math.hypot(outgoing.x, outgoing.y);
  if (outgoingLength <= CONTACT_EPSILON) return false;

  redirect(incoming, contact.normals, 2);
  const dx = incoming.x / incomingLength - outgoing.x / outgoingLength;
  const dy = incoming.y / incomingLength - outgoing.y / outgoingLength;
  return Math.hypot(dx, dy) <= CONTACT_EPSILON;
}

export function clipLaserPath(map: ArenaMap, locked: readonly Point[]): Point[] {
  const start = locked[0] ?? { x: 0, y: 0 };
  if (obstructed(map, start.x, start.y, 0)) return [start, start];

  const path = [start];
  const limit = Math.min(locked.length, WEAPON_RULES.laser.maxBounces + 2);
  for (let index = 1; index < limit; index++) {
    const origin = locked[index - 1];
    const end = locked[index];
    const delta = difference(origin, end);
    const reach = Math.hypot(delta.x, delta.y);
    if (reach <= CONTACT_EPSILON || (index > 1 && !leavesMirror(map, origin, delta, reach))) break;

    // A computed bend can round outside a wall's bounding box. Sweep just
    // past it to verify the mirror, while keeping the locked endpoint.
    const scale = 1 + CONTACT_EPSILON / reach;
    const contact = mapContact(map, origin, { x: delta.x * scale, y: delta.y * scale }, 0);
    const fraction = contact ? contact.at * scale : 1;
    const offset = (fraction - 1) * reach;
    if (offset < -CONTACT_EPSILON) {
      if (fraction * reach > CONTACT_EPSILON) path.push(pointAlong(origin, delta, fraction));
      break;
    }
    path.push(end);

    if (index + 1 >= limit || !contact || offset > CONTACT_EPSILON
        || !matchesReflection(delta, reach, contact, difference(end, locked[index + 1]))) break;
  }
  return path.length > 1 ? path : [start, start];
}
