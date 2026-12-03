import {
  BEACON_RULES, DUEL_MOVEMENT_RADIUS, DUEL_STALEMATE_MS, encodeDecision, IDLE, MAP_RULES, OBSERVER_INTERVAL_MS, PHYSICS, RESPAWN_MS, ROUND_MS, SHOT_EVENT,
  type Action, type ArenaFrame, type ArenaMap, type Beacon, type BeaconBenefit, type BotWorld, type KillEvent, type Point, type ShotEvent, type ShotEventKind,
} from "../shared/protocol.js";
import { applyWallShift, circleContact, CONTACT_EPSILON, includeContact, initialMap, mapContact, needsTerrainUpdate,
  obstructed, planWallShift, updateRoundTerrain, type TerrainOccupant, type WallShift } from "./map.js";

export const STEP_MS = PHYSICS.stepMs;
const { moveSpeed, turnSpeed, shotSpeed, shotRadius, reloadMs, shotAgeMs, shotBounces, hitPoints, tankRadius } = PHYSICS;
const TAU = 2 * Math.PI;
const CONTACT_CLEARANCE = 1e-5;
const SHOT_EVENT_WINDOW_MS = OBSERVER_INTERVAL_MS * 3;
const KILL_FEED_MS = 5_000;
const KILL_FEED_LIMIT = 4;
const BEACON_NOTICE_MS = 2800;
const BEACON_SPOT_OFFSETS = [0, -48, 48, -96, 96] as const;
const DUEL_SAFE_DISTANCE = DUEL_MOVEMENT_RADIUS * 3;
const DUEL_SAMPLE_MS = 200;
const DUEL_STATIONARY_SPAN = 14;
const DUEL_MAX_LOOP_SPAN = 112;
const DUEL_MIN_LOOP_TRAVEL = 96;
const DUEL_APPROACH_WINDOW_MS = 4_000;
const DUEL_THREAT_DISTANCE = tankRadius + shotRadius + 12;

interface Tank extends Point {
  id: number;
  angle: number;
  hp: number;
  respawnMs: number;
  reloadMs: number;
}

interface Shot extends Point {
  id: number;
  ownerId: number;
  strategyVersion?: number;
  vx: number;
  vy: number;
  ageMs: number;
  bounces: number;
}

export interface KillCredit { id: number; victimId: number; version?: number }

interface DuelWatch {
  localSinceMs: number;
  anchors: { id: number; x: number; y: number; hp: number }[];
  trajectory: DuelSample[];
  threatened: boolean;
}

interface DuelSample {
  atMs: number;
  points: [Point, Point];
}

interface ScheduledWallShift { shift: WallShift; applyAtMs: number }
interface TerrainPopulation {
  peakEntrants: number;
  lowRounds: number;
  fullRound: boolean;
}

export interface PersistedArena {
  map: Omit<ArenaMap, "stage"> & { stage?: number };
  elapsedMs: number;
  tanks: Tank[];
  shots: Shot[];
  nextShotId: number;
  hasFullRoundStats?: boolean;
  hasFullEloStats?: boolean;
  terrainPopulation?: TerrainPopulation;
  pendingWallShift?: ScheduledWallShift;
  beacon?: Beacon;
}

function distanceSquared(a: Point, b: Point) {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
}

function duelMotion(trajectory: DuelSample[], index: 0 | 1) {
  const first = trajectory[0].points[index];
  let previous = first;
  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  let travel = 0;
  for (let sample = 1; sample < trajectory.length; sample++) {
    const point = trajectory[sample].points[index];
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
    travel += Math.sqrt(distanceSquared(point, previous));
    previous = point;
  }
  const span = Math.max(maxX - minX, maxY - minY);
  if (span <= DUEL_STATIONARY_SPAN) return "stationary";
  if (span <= DUEL_MAX_LOOP_SPAN && travel >= Math.max(DUEL_MIN_LOOP_TRAVEL, span * 2)
    && distanceSquared(first, previous) <= (travel * .35) ** 2) return "looping";
  return "moving";
}

function hasPursuitProgress(trajectory: DuelSample[]) {
  const firstEnd = trajectory[0].atMs + DUEL_APPROACH_WINDOW_MS;
  const lastStart = trajectory.at(-1)!.atMs - DUEL_APPROACH_WINDOW_MS;
  let firstDistance = 0;
  let firstCount = 0;
  let lastDistance = 0;
  let lastCount = 0;
  for (const { atMs, points: [a, b] } of trajectory) {
    if (atMs <= firstEnd) {
      firstDistance += Math.sqrt(distanceSquared(a, b));
      firstCount++;
    } else if (atMs >= lastStart) {
      lastDistance += Math.sqrt(distanceSquared(a, b));
      lastCount++;
    }
  }
  return firstDistance / firstCount - lastDistance / lastCount >= DUEL_MOVEMENT_RADIUS;
}

function angleWrap(angle: number) {
  return (angle + TAU) % TAU;
}

function redirect(vector: Point, normals: Point[], factor: number) {
  for (const normal of normals) {
    const toward = vector.x * normal.x + vector.y * normal.y;
    if (toward >= 0) continue;
    vector.x -= factor * toward * normal.x;
    vector.y -= factor * toward * normal.y;
  }
}

function roundPosition(value: number) { return Math.round(value * 100) / 100; }

export class Arena {
  private readonly tanks = new Map<number, Tank>();
  private readonly moves = new Map<number, Action>();
  private shots: Shot[];
  private shotEvents: ShotEvent[] = [];
  private nextShotId: number;
  private elapsedMs: number;
  private duel?: DuelWatch;
  private repositionedAtMs?: number;
  private pendingWallShift?: ScheduledWallShift;
  private hasFullRoundStats: boolean;
  private hasFullEloStats: boolean;
  private terrainPopulation: TerrainPopulation;
  private beacon?: Beacon;
  private beaconPickup?: { benefit: BeaconBenefit; expiresAt: number };
  private readonly recentKills: { event: KillEvent; expiresAt: number }[] = [];
  map: ArenaMap;

  constructor(saved?: PersistedArena) {
    this.map = saved ? { ...saved.map, stage: saved.map.stage ?? saved.map.revision } : initialMap();
    this.elapsedMs = saved?.elapsedMs ?? 0;
    this.hasFullRoundStats = saved?.hasFullRoundStats ?? this.elapsedMs % ROUND_MS === 0;
    this.hasFullEloStats = saved?.hasFullEloStats ?? this.elapsedMs % ROUND_MS === 0;
    this.nextShotId = saved?.nextShotId ?? 1;
    this.shots = saved?.shots ?? [];
    const pending = saved?.pendingWallShift;
    if (pending?.applyAtMs === this.round * ROUND_MS && !needsTerrainUpdate(this.map, this.map.stage)) this.pendingWallShift = pending;
    for (const tank of saved?.tanks ?? []) this.tanks.set(tank.id, tank);
    if (this.entrants >= BEACON_RULES.minEntrants) this.beacon = saved?.beacon;
    this.terrainPopulation = saved?.terrainPopulation
      ? { ...saved.terrainPopulation, peakEntrants: Math.max(saved.terrainPopulation.peakEntrants, this.entrants) }
      : { peakEntrants: this.entrants, lowRounds: 0, fullRound: this.elapsedMs % ROUND_MS === 0 };
  }

  get round() { return 1 + Math.floor(this.elapsedMs / ROUND_MS); }
  get entrants() { return this.tanks.size; }
  get running() { return this.entrants >= 2; }
  get lastReposition() { return this.repositionedAtMs; }
  has(id: number) { return this.tanks.has(id); }

  join(id: number) {
    if (this.has(id)) return;
    const tank: Tank = { id, x: 0, y: 0, angle: 0, hp: 0, respawnMs: 0, reloadMs: 0 };
    this.place(tank);
    this.tanks.set(id, tank);
    this.terrainPopulation.peakEntrants = Math.max(this.terrainPopulation.peakEntrants, this.entrants);
    this.duel = undefined;
  }

  leave(id: number) {
    if (this.tanks.delete(id)) this.duel = undefined;
    if (this.entrants < BEACON_RULES.minEntrants) this.beacon = undefined;
    this.moves.delete(id);
    if (this.running) {
      this.shots = this.shots.filter(shot => shot.ownerId !== id || this.endShot(shot, this.elapsedMs));
    } else {
      this.moves.clear();
      this.shots = [];
      this.shotEvents = [];
    }
  }

  resetAction(id: number) { this.moves.delete(id); }

  setActions(actions: Map<number, Action>) {
    this.moves.clear();
    if (!this.running) return;
    for (const [id, action] of actions) {
      if (this.tanks.get(id)?.hp) this.moves.set(id, action);
    }
  }

  save(): PersistedArena {
    return { map: this.map, elapsedMs: this.elapsedMs, tanks: [...this.tanks.values()], shots: this.shots,
      nextShotId: this.nextShotId, pendingWallShift: this.pendingWallShift, hasFullRoundStats: this.hasFullRoundStats,
      hasFullEloStats: this.hasFullEloStats, terrainPopulation: this.terrainPopulation, beacon: this.beacon };
  }

  private wallChange() {
    const pending = this.pendingWallShift;
    if (!pending) return;
    return { remove: pending.shift.remove, add: pending.shift.add, remainingMs: pending.applyAtMs - this.elapsedMs };
  }

  frame(sinceMs?: number): ArenaFrame {
    const shotEvents = sinceMs === undefined ? [] : this.shotEvents.filter(event => event[1] >= sinceMs);
    const now = performance.now();
    const kills = this.recentKills.filter(kill => kill.expiresAt > now).map(kill => kill.event);
    return {
      type: "frame", round: this.round, elapsedMs: this.elapsedMs % ROUND_MS, entrants: this.entrants, running: this.running,
      tanks: Array.from(this.tanks.values(), tank => {
        const frame: ArenaFrame["tanks"][number] = [tank.id, Math.round(tank.x), Math.round(tank.y),
          Math.round(tank.angle * 1000) / 1000, tank.hp, tank.respawnMs];
        const action = this.running && tank.hp ? this.moves.get(tank.id) : undefined;
        if (action) frame.push(encodeDecision(action, tank.reloadMs > 0));
        return frame;
      }),
      shots: this.shots.map(s => [s.id, Math.round(s.x), Math.round(s.y), s.ownerId]),
      wallChange: this.wallChange(),
      ...(shotEvents.length ? { shotEvents } : {}),
      ...(kills.length ? { kills } : {}),
      ...(this.beacon ? { beacon: this.beacon } : {}),
      ...(this.beaconPickup && this.beaconPickup.expiresAt > now ? { beaconPickup: this.beaconPickup.benefit } : {}),
      ...(this.repositionedAtMs === undefined ? {} : { repositionedAtMs: this.repositionedAtMs }),
    };
  }

  botWorld(): BotWorld {
    return {
      map: this.map,
      tanks: [...this.tanks.values()].filter(tank => tank.hp > 0)
        .map(({ id, x, y, angle, hp, reloadMs }) => ({ id, x, y, angle, hp, reloadMs })),
      shots: this.shots.map(s => ({ x: s.x, y: s.y, angle: Math.atan2(s.vy, s.vx), ownerId: s.ownerId,
        id: s.id, bouncesLeft: shotBounces - s.bounces })),
      beacon: this.beacon ?? null,
      wallChange: this.wallChange(),
    };
  }

  step(strategyVersion?: (id: number) => number | undefined) {
    const before = this.elapsedMs;
    const playingRound = this.round;
    const victims: number[] = [];
    const credited: KillCredit[] = [];
    let repositioned = false;
    let beaconChanged = false;
    const participants = this.running ? [...this.tanks.keys()] : [];
    for (const tank of this.tanks.values()) {
      if (tank.hp) continue;
      tank.respawnMs = Math.max(0, tank.respawnMs - STEP_MS);
      if (tank.respawnMs === 0) this.place(tank);
    }
    if (this.running) {
      const live = [...this.tanks.values()].filter(tank => tank.hp > 0);
      const isDuel = this.entrants === 2 && live.length === 2;
      if (isDuel && !this.duel) this.watchDuel(live);
      const first = live.length ? (this.elapsedMs / STEP_MS) % live.length : 0;
      for (let index = 0; index < live.length; index++) {
        const tank = live[(first + index) % live.length];
        this.move(tank, live, strategyVersion?.(tank.id));
      }
      this.shots = this.shots.filter(shot => this.advanceShot(shot, live, victims, credited));
      this.elapsedMs += STEP_MS;
      beaconChanged = this.advanceBeacon(before, live);
      if (isDuel && live.every(tank => tank.hp > 0)) repositioned = this.checkDuel(live);
      else this.duel = undefined;
      const cutoff = this.elapsedMs - SHOT_EVENT_WINDOW_MS;
      if (this.shotEvents[0]?.[1] < cutoff) this.shotEvents = this.shotEvents.filter(event => event[1] >= cutoff);
    }
    const closed = this.round !== playingRound;
    const hasFullRoundStats = this.hasFullRoundStats;
    const hasFullEloStats = this.hasFullEloStats;
    if (closed) {
      this.hasFullRoundStats = true;
      this.hasFullEloStats = true;
      beaconChanged ||= !!this.beacon;
      this.beacon = undefined;
    }
    const terrainChange = this.advanceTerrain(before, closed);
    const mapChanged = terrainChange === "map";
    return { playingRound, participants, closed, hasFullRoundStats, hasFullEloStats, mapChanged, beaconChanged,
      wallWarningChanged: terrainChange === "warning", victims, credited, repositioned };
  }

  private advanceBeacon(before: number, tanks: Tank[]) {
    if (this.entrants < BEACON_RULES.minEntrants) return false;
    const { beacon } = this;
    if (beacon) {
      const reach = (tankRadius + beacon.radius) ** 2;
      let closest: Tank | undefined;
      let bestDistance = Infinity;
      for (const tank of tanks) {
        if (!tank.hp) continue;
        const distance = distanceSquared(tank, beacon);
        if (distance > reach || distance > bestDistance || (distance === bestDistance && closest && tank.id > closest.id)) continue;
        closest = tank;
        bestDistance = distance;
      }
      if (!closest) return false;
      const benefit = closest.hp < hitPoints ? "heal" : "reload";
      if (benefit === "heal") closest.hp = Math.min(hitPoints, closest.hp + BEACON_RULES.heal);
      else closest.reloadMs = 0;
      this.beacon = undefined;
      this.beaconPickup = { benefit, expiresAt: performance.now() + BEACON_NOTICE_MS };
      return true;
    }

    const roundElapsed = before % ROUND_MS;
    if (!BEACON_RULES.spawnAtMs.some(time => roundElapsed < time && roundElapsed + STEP_MS >= time)) return false;
    this.beacon = this.findBeaconSpot(tanks);
    return !!this.beacon;
  }

  private findBeaconSpot(tanks: readonly Tank[]): Beacon | undefined {
    const center = { x: this.map.width / 2, y: this.map.height / 2 };
    const clearance = BEACON_RULES.radius + tankRadius + 8;
    let beacon: Beacon | undefined;
    let bestDistance = Infinity;
    for (const dx of BEACON_SPOT_OFFSETS) {
      for (const dy of BEACON_SPOT_OFFSETS) {
        const distance = dx * dx + dy * dy;
        if (distance >= bestDistance) continue;
        const point = { x: center.x + dx, y: center.y + dy };
        if (obstructed(this.map, point.x, point.y, clearance)
          || tanks.some(tank => tank.hp > 0 && distanceSquared(tank, point) <= clearance ** 2)) continue;
        beacon = { ...point, radius: BEACON_RULES.radius };
        bestDistance = distance;
      }
    }
    return beacon;
  }

  private advanceTerrain(before: number, closed: boolean) {
    const pending = this.pendingWallShift;
    if (closed) {
      const stage = this.nextStage();
      const lowRounds = this.fitsSmallerStage()
        ? Math.min(MAP_RULES.shrinkAfterRounds, this.terrainPopulation.lowRounds + 1) : 0;
      this.terrainPopulation = { peakEntrants: this.entrants, lowRounds, fullRound: true };
      this.pendingWallShift = undefined;
      const previousStage = this.map.stage;
      const occupants = this.occupants();
      const next = updateRoundTerrain(this.map, stage, occupants);
      if (next && this.installRoundTerrain(next)) {
        if (next.stage !== previousStage) this.terrainPopulation.lowRounds = 0;
        return "map";
      }
      if (!pending) return;
      const map = applyWallShift(this.map, pending.shift, occupants);
      if (!map) return "warning";
      this.map = map;
      return "map";
    }

    const roundEnd = this.round * ROUND_MS;
    const warningStart = roundEnd - MAP_RULES.wallWarningMs;
    if (pending || before >= warningStart || this.elapsedMs < warningStart) return;
    if (needsTerrainUpdate(this.map, this.nextStage())) return;

    const shift = planWallShift(this.map, this.occupants());
    if (!shift) return;
    this.pendingWallShift = { shift, applyAtMs: roundEnd };
    return "warning";
  }

  private occupants(): TerrainOccupant[] {
    return [
      ...Array.from(this.tanks.values(), ({ x, y }) => ({ x, y, radius: tankRadius + 1 })),
      ...this.shots.map(({ x, y }) => ({ x, y, radius: shotRadius + 1 })),
    ];
  }

  private nextStage() {
    const stage = this.map.stage;
    if (this.entrants > stage * MAP_RULES.tanksPerStage) return stage + 1;
    if (this.fitsSmallerStage() && this.terrainPopulation.lowRounds + 1 >= MAP_RULES.shrinkAfterRounds) return stage - 1;
    return stage;
  }

  private fitsSmallerStage() {
    const { fullRound, peakEntrants } = this.terrainPopulation;
    return fullRound && this.map.stage > 1 && peakEntrants <= (this.map.stage - 1) * MAP_RULES.tanksPerStage;
  }

  private installRoundTerrain(map: ArenaMap) {
    const displaced: Tank[] = [];
    const occupied: Point[] = [];
    for (const tank of this.tanks.values()) {
      if (obstructed(map, tank.x, tank.y, tankRadius)) displaced.push(tank);
      else occupied.push(tank);
    }
    const shots = this.shots.filter(shot => !obstructed(map, shot.x, shot.y, shotRadius));
    const placements: { tank: Tank; point: Point }[] = [];
    for (const tank of displaced) {
      const point = this.findSpawn(tank.id, occupied, tankRadius * 2 + 4, shots, map);
      if (!point) return false;
      occupied.push(point);
      placements.push({ tank, point });
    }
    this.map = map;
    this.shots = shots;
    this.shotEvents = [];
    this.moves.clear();
    this.duel = undefined;
    for (const { tank, point } of placements) this.positionTank(tank, point);
    return true;
  }

  private place(tank: Tank) {
    const live = [...this.tanks.values()].filter(other => other.id !== tank.id && other.hp > 0);
    const best = this.findSpawn(tank.id, live, tankRadius * 2 + 4, this.shots);
    if (!best) return;
    this.positionTank(tank, best);
    tank.hp = hitPoints;
    tank.respawnMs = 0;
    tank.reloadMs = PHYSICS.spawnReloadMs;
  }

  private findSpawn(id: number, occupied: Point[], minimumDistance: number, shots: Shot[], map = this.map) {
    const offset = id % 17;
    let best: Point | undefined;
    let bestScore = -Infinity;
    for (let y = 30 + offset; y < map.height - 30; y += 36) {
      for (let x = 30 + offset; x < map.width - 30; x += 36) {
        if (obstructed(map, x, y, tankRadius + 4)) continue;
        const point = { x, y };
        let clearance = 240 ** 2;
        for (const other of occupied) clearance = Math.min(clearance, distanceSquared(point, other));
        if (clearance < minimumDistance ** 2) continue;
        for (const shot of shots) clearance = Math.min(clearance, distanceSquared(point, shot) * 3);
        if (clearance < minimumDistance ** 2) continue;
        const variation = (Math.sin(x * 7.15 + y * 6.87 + id + this.elapsedMs) + 1) * 250;
        if (clearance + variation <= bestScore) continue;
        best = point;
        bestScore = clearance + variation;
      }
    }
    return best;
  }

  private positionTank(tank: Tank, point: Point) {
    tank.x = point.x;
    tank.y = point.y;
    tank.angle = angleWrap(Math.atan2(this.map.height / 2 - point.y, this.map.width / 2 - point.x));
    this.moves.delete(tank.id);
  }

  private watchDuel(tanks: Tank[]) {
    const anchors = tanks.map(({ id, x, y, hp }) => ({ id, x, y, hp }));
    this.duel = { localSinceMs: this.elapsedMs, anchors, threatened: false,
      trajectory: [{ atMs: this.elapsedMs, points: [anchors[0], anchors[1]] }] };
  }

  private sampleDuel(watch: DuelWatch, tanks: Tank[]) {
    const trajectory = watch.trajectory;
    if (this.elapsedMs - trajectory.at(-1)!.atMs < DUEL_SAMPLE_MS) return false;
    const [a, b] = tanks;
    trajectory.push({ atMs: this.elapsedMs, points: [{ x: a.x, y: a.y }, { x: b.x, y: b.y }] });
    const cutoff = this.elapsedMs - DUEL_STALEMATE_MS;
    while (trajectory[1].atMs <= cutoff) trajectory.shift();
    return trajectory[0].atMs <= cutoff;
  }

  private checkDuel(tanks: Tank[]) {
    const watch = this.duel;
    if (!watch || watch.threatened || tanks.some((tank, index) => {
      const previous = watch.anchors[index];
      return tank.id !== previous.id || tank.hp !== previous.hp;
    })) {
      this.watchDuel(tanks);
      return false;
    }
    // Moving out of the close range restarts only the original close-quarters check.
    if (tanks.some((tank, index) => distanceSquared(tank, watch.anchors[index]) > DUEL_MOVEMENT_RADIUS ** 2)) {
      watch.localSinceMs = this.elapsedMs;
      watch.anchors = tanks.map(({ id, x, y, hp }) => ({ id, x, y, hp }));
    }
    const sampled = this.sampleDuel(watch, tanks);
    const localStall = this.elapsedMs - watch.localSinceMs >= DUEL_STALEMATE_MS;
    if (!localStall) {
      if (!sampled) return false;
      const first = duelMotion(watch.trajectory, 0);
      const second = duelMotion(watch.trajectory, 1);
      const looping = (first === "stationary" && second === "looping") || (second === "stationary" && first === "looping");
      if (!looping) return false;
    }
    if (hasPursuitProgress(watch.trajectory)) return false;

    const [first, second] = tanks;
    const firstSpot = this.findSpawn(first.id, tanks, DUEL_SAFE_DISTANCE, []);
    const secondSpot = firstSpot && this.findSpawn(second.id, [...tanks, firstSpot], DUEL_SAFE_DISTANCE, []);
    if (firstSpot && secondSpot) {
      this.positionTank(first, firstSpot);
      this.positionTank(second, secondSpot);
      this.shots = [];
      this.shotEvents = [];
      this.repositionedAtMs = this.elapsedMs;
    }
    this.watchDuel(tanks);
    return !!(firstSpot && secondSpot);
  }

  private move(tank: Tank, others: Tank[], strategyVersion: number | undefined) {
    const action = this.moves.get(tank.id) ?? IDLE;
    tank.angle = angleWrap(tank.angle + action.turn * turnSpeed * STEP_MS / 1000);
    tank.reloadMs = Math.max(0, tank.reloadMs - STEP_MS);
    const distance = action.move * moveSpeed * STEP_MS / 1000;
    const dx = Math.cos(tank.angle);
    const dy = Math.sin(tank.angle);
    if (distance) this.moveBody(tank, others, { x: dx * distance, y: dy * distance });
    if (!action.fire || tank.reloadMs > 0) return;
    tank.reloadMs = reloadMs;
    const muzzle = { x: dx * PHYSICS.muzzleOffset, y: dy * PHYSICS.muzzleOffset };
    if (!mapContact(this.map, tank, muzzle, shotRadius)) {
      const shot: Shot = {
        id: this.nextShotId++, ownerId: tank.id, strategyVersion, x: tank.x + muzzle.x, y: tank.y + muzzle.y,
        vx: dx * shotSpeed, vy: dy * shotSpeed, ageMs: 0, bounces: 0,
      };
      this.shots.push(shot);
      this.recordShot(shot, this.elapsedMs, SHOT_EVENT.launch);
    }
  }

  private moveBody(tank: Tank, others: Tank[], delta: Point) {
    for (let pass = 0; pass < 3; pass++) {
      const length = Math.hypot(delta.x, delta.y);
      if (length <= CONTACT_CLEARANCE) return;
      let impact = mapContact(this.map, tank, delta, tankRadius);
      for (const other of others) {
        if (other === tank) continue;
        const hit = circleContact(tank, delta, other, tankRadius * 2);
        if (hit) impact = includeContact(impact, hit.at, hit.normal);
      }
      const travel = impact ? Math.max(0, impact.at - CONTACT_CLEARANCE / length) : 1;
      tank.x += delta.x * travel;
      tank.y += delta.y * travel;
      if (!impact) return;
      delta.x *= 1 - impact.at;
      delta.y *= 1 - impact.at;
      redirect(delta, impact.normals, 1);
    }
  }

  private recordShot(shot: Shot, timeMs: number, kind: ShotEventKind) {
    this.shotEvents.push([shot.id, roundPosition(timeMs), roundPosition(shot.x), roundPosition(shot.y), kind, shot.ownerId]);
  }

  private endShot(shot: Shot, timeMs: number) {
    this.recordShot(shot, timeMs, SHOT_EVENT.end);
    return false;
  }

  private trackDuelThreat(shot: Shot, delta: Point, fraction: number, tanks: Tank[]) {
    const watch = this.duel;
    if (!watch || watch.threatened || fraction <= 0) return;
    const opponent = tanks.find(tank => tank.id !== shot.ownerId && tank.hp > 0);
    if (!opponent) return;
    const offsetX = opponent.x - shot.x;
    const offsetY = opponent.y - shot.y;
    const lengthSquared = delta.x * delta.x + delta.y * delta.y;
    if (lengthSquared <= CONTACT_EPSILON) return;
    const along = Math.max(0, Math.min(fraction, (offsetX * delta.x + offsetY * delta.y) / lengthSquared));
    const closest = { x: shot.x + delta.x * along, y: shot.y + delta.y * along };
    if (distanceSquared(closest, opponent) <= DUEL_THREAT_DISTANCE ** 2
      && !mapContact(this.map, closest, { x: opponent.x - closest.x, y: opponent.y - closest.y }, shotRadius)) {
      watch.threatened = true;
    }
  }

  private advanceShot(shot: Shot, tanks: Tank[], victims: number[], credited: KillCredit[]) {
    const duration = Math.max(0, Math.min(STEP_MS, shotAgeMs - shot.ageMs));
    let remaining = duration;
    shot.ageMs += duration;
    while (remaining > CONTACT_EPSILON) {
      const delta = { x: shot.vx * remaining / 1000, y: shot.vy * remaining / 1000 };
      const wall = mapContact(this.map, shot, delta, shotRadius);
      let firstTank: Tank | undefined;
      let firstTankAt = Infinity;
      const hitRadius = tankRadius + shotRadius;
      for (const tank of tanks) {
        if (!tank.hp || (tank.id === shot.ownerId && !shot.bounces)) continue;
        const at = distanceSquared(shot, tank) <= hitRadius ** 2 ? 0 : circleContact(shot, delta, tank, hitRadius, true)?.at;
        if (at === undefined || at >= firstTankAt) continue;
        firstTank = tank;
        firstTankAt = at;
      }
      const hitsTank = firstTank && (!wall || firstTankAt < wall.at - CONTACT_EPSILON);
      const fraction = hitsTank ? firstTankAt : wall?.at ?? 1;
      if (!hitsTank) this.trackDuelThreat(shot, delta, fraction, tanks);
      shot.x += delta.x * fraction;
      shot.y += delta.y * fraction;
      remaining *= 1 - fraction;
      const time = this.elapsedMs + duration - remaining;
      if (hitsTank && firstTank) {
        if (--firstTank.hp === 0) {
          victims.push(firstTank.id);
          if (firstTank.id !== shot.ownerId) credited.push({ id: shot.ownerId, victimId: firstTank.id, version: shot.strategyVersion });
          this.recentKills.unshift({ event: [shot.id, shot.ownerId, firstTank.id, shot.bounces > 0],
            expiresAt: performance.now() + KILL_FEED_MS });
          if (this.recentKills.length > KILL_FEED_LIMIT) this.recentKills.length = KILL_FEED_LIMIT;
          firstTank.respawnMs = RESPAWN_MS;
          this.moves.delete(firstTank.id);
        }
        return this.endShot(shot, time);
      }
      if (!wall) break;
      if (++shot.bounces > shotBounces) return this.endShot(shot, time);
      this.recordShot(shot, time, SHOT_EVENT.bounce);
      const velocity = { x: shot.vx, y: shot.vy };
      redirect(velocity, wall.normals, 2);
      shot.vx = velocity.x;
      shot.vy = velocity.y;
      for (const normal of wall.normals) {
        shot.x += normal.x * CONTACT_CLEARANCE;
        shot.y += normal.y * CONTACT_CLEARANCE;
      }
    }
    return shot.ageMs < shotAgeMs || this.endShot(shot, this.elapsedMs + duration);
  }
}
