import { SPARRING_BOT_ID } from "../shared/protocol.js";
import type { Program } from "./db.js";

// Nimble tactical sparring bot (~0.2ms/tick in QuickJS) with bullet dodging,
// beacon contesting, lead aiming, and wall-aware strafe movement.
export const SPARRING_BOT_CODE = `
const R = 14, SHOT_SPEED = 340, HIT_R = 19;
let prev = new Map(), orbit = 1, tick = 0, stuck = 0, anchor = null;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));

function blocked(map, x, y, pad) {
  const rad = R + pad;
  if (x < rad || x > map.width - rad || y < rad || y > map.height - rad) return true;
  for (const w of map.walls) {
    const dx = x - Math.max(w.x, Math.min(x, w.x + w.width));
    const dy = y - Math.max(w.y, Math.min(y, w.y + w.height));
    if (dx * dx + dy * dy < rad * rad) return true;
  }
  return false;
}

function clearLine(map, ax, ay, bx, by, rad) {
  const dx = bx - ax, dy = by - ay, dist = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(dist / 12));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const px = ax + dx * t, py = ay + dy * t;
    for (const w of map.walls) {
      const wx = px - Math.max(w.x, Math.min(px, w.x + w.width));
      const wy = py - Math.max(w.y, Math.min(py, w.y + w.height));
      if (wx * wx + wy * wy <= rad * rad) return false;
    }
  }
  return true;
}

function decide(state) {
  tick++;
  const { self, enemies, bullets, map, beacon, beaconPreview } = state;
  if (!anchor || Math.hypot(self.x - anchor.x, self.y - anchor.y) > 22) {
    anchor = { x: self.x, y: self.y };
    stuck = 0;
  } else if (++stuck > 14) {
    orbit = -orbit;
    stuck = 0;
    anchor = { x: self.x, y: self.y };
  }
  if (tick % 45 === 0) orbit = -orbit;
  if (!enemies.length) return { move: 0, turn: 0, fire: false };

  let target = enemies[0], bestDist = Infinity;
  for (const e of enemies) {
    const old = prev.get(e.id);
    const vx = old && tick - old.t === 1 ? (e.x - old.x) * 10 : 0;
    const vy = old && tick - old.t === 1 ? (e.y - old.y) * 10 : 0;
    prev.set(e.id, { x: e.x, y: e.y, vx, vy, t: tick });
    const d = Math.hypot(e.x - self.x, e.y - self.y) - (e.hp === 1 ? 45 : 0);
    if (d < bestDist) { bestDist = d; target = e; }
  }

  // 1. Urgent bullet evasion
  for (const b of bullets) {
    if (b.ownerId === self.id && b.bouncesLeft >= 2) continue;
    const rx = self.x - b.x, ry = self.y - b.y;
    const ux = Math.cos(b.angle), uy = Math.sin(b.angle);
    const along = rx * ux + ry * uy;
    if (along <= 0 || along > 210) continue;
    const perp = rx * (-uy) + ry * ux;
    if (Math.abs(perp) < HIT_R + 7) {
      const dodgeAngle = b.angle + (perp >= 0 ? -Math.PI / 2 : Math.PI / 2);
      const diff = wrap(dodgeAngle - self.angle);
      const revDiff = wrap(dodgeAngle - (self.angle + Math.PI));
      const useRev = Math.abs(revDiff) < Math.abs(diff);
      const err = useRev ? revDiff : diff;
      return { move: useRev ? -1 : 1, turn: Math.abs(err) < 0.14 ? 0 : Math.sign(err), fire: false };
    }
  }

  // 2. Lead aiming
  const tr = prev.get(target.id) || { vx: 0, vy: 0 };
  const rawDist = Math.hypot(target.x - self.x, target.y - self.y);
  const flight = Math.min(0.65, Math.max(0.04, (rawDist - 19) / SHOT_SPEED));
  const aimX = Math.max(20, Math.min(map.width - 20, target.x + tr.vx * flight * 0.72));
  const aimY = Math.max(20, Math.min(map.height - 20, target.y + tr.vy * flight * 0.72));
  const aimAngle = Math.atan2(aimY - self.y, aimX - self.x);
  const aimErr = wrap(aimAngle - self.angle);
  const hasLos = clearLine(map, self.x, self.y, aimX, aimY, 4);
  const canFire = hasLos && Math.abs(aimErr) < 0.15 && self.reloadMs <= 35;

  // 3. Goal selection: active beacon / drop preview / tactical orbit
  const prize = beacon || (beaconPreview && beaconPreview.remainingMs < 1800 ? beaconPreview : null);
  let goalAngle = aimAngle + orbit * (rawDist < 175 ? 1.95 : rawDist > 290 ? 0.65 : 1.32);
  if (prize && Math.hypot(prize.x - self.x, prize.y - self.y) < 340) {
    goalAngle = Math.atan2(prize.y - self.y, prize.x - self.x);
  }
  for (const offset of [0, 0.55 * orbit, -0.55 * orbit, 1.15 * orbit, -1.15 * orbit, Math.PI]) {
    const cand = goalAngle + offset;
    if (!blocked(map, self.x + Math.cos(cand) * 26, self.y + Math.sin(cand) * 26, 2)) {
      goalAngle = cand;
      break;
    }
  }

  if (hasLos && self.reloadMs < 130) {
    return {
      move: blocked(map, self.x + Math.cos(self.angle) * 18, self.y + Math.sin(self.angle) * 18, 2) ? -1 : (rawDist > 150 ? 1 : -1),
      turn: Math.abs(aimErr) < 0.08 ? 0 : Math.sign(aimErr),
      fire: canFire,
    };
  }
  const navErr = wrap(goalAngle - self.angle);
  return {
    move: Math.abs(navErr) < 0.85 ? 1 : 0,
    turn: Math.abs(navErr) < 0.12 ? 0 : Math.sign(navErr),
    fire: canFire,
  };
}
`;

export const SPARRING_BOT_PROGRAM: Program = {
  id: SPARRING_BOT_ID,
  code: SPARRING_BOT_CODE,
  version: 1,
};
