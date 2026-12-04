import type { ArenaMap, Point } from "../shared/protocol.js";
import { CONTACT_EPSILON, mapContact, obstructed, redirect } from "./map.js";

function pointAlong(start: Point, delta: Point, fraction: number): Point {
  return { x: start.x + delta.x * fraction, y: start.y + delta.y * fraction };
}

function difference(from: Point, to: Point): Point {
  return { x: to.x - from.x, y: to.y - from.y };
}

function reflectedEnd(map: ArenaMap, start: Point, delta: Point): Point {
  const length = Math.hypot(delta.x, delta.y);
  if (length <= CONTACT_EPSILON) return start;
  // The mirror point itself touches the wall. Probe just beyond it to reject
  // tangent exit paths or an adjoining wall, then sweep from the exact point.
  const probe = pointAlong(start, delta, Math.min(1, CONTACT_EPSILON / length));
  if (obstructed(map, probe.x, probe.y, 0)) return start;
  const contact = mapContact(map, start, delta, 0);
  return pointAlong(start, delta, contact?.at ?? 1);
}

export function planLaserPath(map: ArenaMap, start: Point, direction: Point, range: number): Point[] {
  const length = Math.hypot(direction.x, direction.y);
  if (!(length > CONTACT_EPSILON && Number.isFinite(length))
      || !(range > CONTACT_EPSILON && Number.isFinite(range)) || obstructed(map, start.x, start.y, 0)) {
    return [start, start];
  }

  const scale = range / length;
  const delta = { x: direction.x * scale, y: direction.y * scale };
  const contact = mapContact(map, start, delta, 0);
  const bend = pointAlong(start, delta, contact?.at ?? 1);
  if (!contact || contact.at * range <= CONTACT_EPSILON || (1 - contact.at) * range <= CONTACT_EPSILON) {
    return [start, bend];
  }

  const remaining = { x: delta.x * (1 - contact.at), y: delta.y * (1 - contact.at) };
  redirect(remaining, contact.normals, 2);
  const end = reflectedEnd(map, bend, remaining);
  return Math.hypot(end.x - bend.x, end.y - bend.y) > CONTACT_EPSILON ? [start, bend, end] : [start, bend];
}

export function clipLaserPath(map: ArenaMap, locked: readonly Point[]): Point[] {
  const [start = { x: 0, y: 0 }, bend = start, end] = locked;
  if (obstructed(map, start.x, start.y, 0)) return [start, start];

  const incoming = difference(start, bend);
  const incomingLength = Math.hypot(incoming.x, incoming.y);
  if (incomingLength <= CONTACT_EPSILON) return [start, bend];

  // A computed bend can round just outside a wall's bounding box. Sweep a
  // fraction farther to verify that contact, while keeping the locked limit.
  const scale = 1 + CONTACT_EPSILON / incomingLength;
  const contact = mapContact(map, start, { x: incoming.x * scale, y: incoming.y * scale }, 0);
  const fraction = contact ? contact.at * scale : 1;
  const offset = (fraction - 1) * incomingLength;
  if (offset < -CONTACT_EPSILON) return [start, pointAlong(start, incoming, fraction)];
  if (!contact || !end || offset > CONTACT_EPSILON) return [start, bend];

  const outgoing = difference(bend, end);
  const outgoingLength = Math.hypot(outgoing.x, outgoing.y);
  if (outgoingLength <= CONTACT_EPSILON) return [start, bend];

  // The stored direction must still be produced by the same mirror geometry.
  // A new surface may truncate the warning but cannot add a changed reflection.
  redirect(incoming, contact.normals, 2);
  const dx = incoming.x / incomingLength - outgoing.x / outgoingLength;
  const dy = incoming.y / incomingLength - outgoing.y / outgoingLength;
  if (Math.hypot(dx, dy) > CONTACT_EPSILON) return [start, bend];

  const clipped = reflectedEnd(map, bend, outgoing);
  return Math.hypot(clipped.x - bend.x, clipped.y - bend.y) > CONTACT_EPSILON
    ? [start, bend, clipped] : [start, bend];
}
