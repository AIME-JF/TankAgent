import {
  BEACON_KINDS, BEACON_RULES, DUEL_MOVEMENT_RADIUS, DUEL_STALEMATE_MS, encodeDecision, IDLE, MAP_RULES, MAP_THEMES, OBSERVER_INTERVAL_MS, OVERTIME_START_MS, packBuffTimers, PHYSICS, RESPAWN_MS, ROUND_MS, SHOT_EVENT, SPARRING_BOT_ID,
  type Action, type ArenaFrame, type ArenaMap, type Beacon, type BeaconBenefit, type BeaconKind, type BeaconPreview, type BotCombatStats, type BotWorld, type KillEvent, type Point, type ShotEvent, type ShotEventKind, type Wall,
} from "../shared/protocol.js";
import { applyWallShift, circleContact, CONTACT_EPSILON, includeContact, initialMap, mapContact, needsTerrainUpdate,
  nudgePoint, obstructed, planWallShift, touches, updateRoundTerrain, wallDistance, type TerrainOccupant, type WallShift } from "./map.js";

export const STEP_MS = PHYSICS.stepMs;
const { moveSpeed, turnSpeed, shotSpeed, shotRadius, reloadMs, shotAgeMs, shotBounces, hitPoints, tankRadius } = PHYSICS;
const TAU = 2 * Math.PI;
const CONTACT_CLEARANCE = 1e-5;
const SHOT_EVENT_WINDOW_MS = OBSERVER_INTERVAL_MS * 3;
const KILL_FEED_MS = 5_000;
const KILL_FEED_LIMIT = 4;
const BEACON_NOTICE_MS = 2800;
const BEACON_SPAWN_ATTEMPTS = 24;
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
  overdriveMs?: number;
  ricochetMs?: number;
  shieldMs?: number;
  streak?: number;
}

interface Shot extends Point {
  id: number;
  ownerId: number;
  strategyVersion?: number;
  vx: number;
  vy: number;
  ageMs: number;
  bounces: number;
  maxBounces?: number;
}

export interface KillCredit { id: number; victimId: number; version?: number; bonusKills?: number }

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
  beaconPreview?: BeaconPreview;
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
  private beaconPreview?: BeaconPreview;
  private beaconPickup?: { benefit: BeaconBenefit; pickerId: number; expiresAt: number };
  private readonly recentKills: { event: KillEvent; expiresAt: number }[] = [];
  private readonly roundCombat = new Map<number, BotCombatStats>();
  map: ArenaMap;

  constructor(saved?: PersistedArena) {
    this.map = saved ? { ...saved.map, stage: saved.map.stage ?? saved.map.revision } : initialMap();
    this.elapsedMs = saved?.elapsedMs ?? 0;
    this.hasFullRoundStats = saved?.hasFullRoundStats ?? this.elapsedMs % ROUND_MS === 0;
    this.hasFullEloStats = saved?.hasFullEloStats ?? this.elapsedMs % ROUND_MS === 0;
    this.nextShotId = saved?.nextShotId ?? 1;
    this.shots = saved?.shots ?? [];
    const pending = saved?.pendingWallShift;
    if (pending && pending.applyAtMs > this.elapsedMs && pending.applyAtMs <= this.round * ROUND_MS
      && !needsTerrainUpdate(this.map, this.map.stage)) {
      this.pendingWallShift = pending;
    }
    for (const tank of saved?.tanks ?? []) this.tanks.set(tank.id, tank);
    if (this.entrants >= BEACON_RULES.minEntrants) {
      this.beacon = saved?.beacon;
      this.beaconPreview = saved?.beaconPreview;
    }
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
    this.roundCombat.delete(id);
    if (this.entrants < BEACON_RULES.minEntrants) {
      this.beacon = undefined;
      this.beaconPreview = undefined;
    }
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
  resetCombat(id: number) { this.roundCombat.delete(id); }

  combatStats(id: number): BotCombatStats {
    const stats = this.roundCombat.get(id);
    return stats ? { ...stats } : { shotsFired: 0, shotsHit: 0, kills: 0, bounceKills: 0, beacons: 0 };
  }

  private ensureCombat(id: number): BotCombatStats {
    let stats = this.roundCombat.get(id);
    if (!stats) {
      stats = { shotsFired: 0, shotsHit: 0, kills: 0, bounceKills: 0, beacons: 0 };
      this.roundCombat.set(id, stats);
    }
    return stats;
  }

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
      hasFullEloStats: this.hasFullEloStats, terrainPopulation: this.terrainPopulation,
      beacon: this.beacon, beaconPreview: this.beaconPreview };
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
        const cooling = tank.hp > 0 && tank.reloadMs > 0;
        const flags = tank.hp > 0
          ? (((tank.overdriveMs ?? 0) > 0 ? 1 : 0) | (((tank.ricochetMs ?? 0) > 0 ? 2 : 0)) | ((tank.streak ?? 0) << 2))
          : 0;
        const timers = tank.hp > 0
          ? packBuffTimers(tank.overdriveMs, tank.ricochetMs, tank.hp > hitPoints ? (tank.shieldMs ?? BEACON_RULES.shieldMs) : 0)
          : 0;
        if (action || cooling || flags || timers) {
          frame.push(encodeDecision(action ?? IDLE, cooling));
          if (cooling || flags || timers) frame.push(cooling ? Math.round(tank.reloadMs) : 0);
          if (flags || timers) frame.push(flags);
          if (timers) frame.push(timers);
        }
        return frame;
      }),
      shots: this.shots.map(s => (s.maxBounces ?? shotBounces) > shotBounces
        ? [s.id, Math.round(s.x), Math.round(s.y), s.ownerId, 1]
        : [s.id, Math.round(s.x), Math.round(s.y), s.ownerId]),
      wallChange: this.wallChange(),
      ...(shotEvents.length ? { shotEvents } : {}),
      ...(kills.length ? { kills } : {}),
      ...(this.beacon ? { beacon: this.beacon } : {}),
      ...(this.beaconPreview ? { beaconPreview: this.beaconPreview } : {}),
      ...(this.beaconPickup && this.beaconPickup.expiresAt > now
        ? { beaconPickup: this.beaconPickup.benefit, beaconPickerId: this.beaconPickup.pickerId } : {}),
      ...(this.repositionedAtMs === undefined ? {} : { repositionedAtMs: this.repositionedAtMs }),
    };
  }

  botWorld(): BotWorld {
    return {
      map: this.map,
      tanks: [...this.tanks.values()].filter(tank => tank.hp > 0)
        .map(({ id, x, y, angle, hp, reloadMs, streak, overdriveMs, ricochetMs, shieldMs }) => ({
          id, x, y, angle, hp, reloadMs,
          ...(streak ? { streak } : {}),
          ...(overdriveMs ? { overdriveMs } : {}),
          ...(ricochetMs ? { ricochetMs } : {}),
          ...(hp > hitPoints && shieldMs ? { shieldMs } : {}),
        })),
      shots: this.shots.map(s => ({ x: s.x, y: s.y, angle: Math.atan2(s.vy, s.vx), ownerId: s.ownerId,
        id: s.id, bouncesLeft: (s.maxBounces ?? shotBounces) - s.bounces })),
      beacon: this.beacon ?? null,
      ...(this.beaconPreview ? { beaconPreview: this.beaconPreview } : {}),
      wallChange: this.wallChange(),
    };
  }

  step(strategyVersion?: (id: number) => number | undefined) {
    const before = this.elapsedMs;
    const playingRound = this.round;
    const victims: number[] = [];
    const credited: KillCredit[] = [];
    let repositioned = false;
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
      this.advanceBeacon(before, live);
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
      this.beacon = undefined;
      this.beaconPreview = undefined;
      this.roundCombat.clear();
      for (const tank of this.tanks.values()) {
        tank.streak = 0;
        tank.overdriveMs = 0;
        tank.ricochetMs = 0;
        tank.shieldMs = 0;
        if (tank.hp > hitPoints) tank.hp = hitPoints;
      }
    }
    const terrainChange = this.advanceTerrain(before, closed);
    const mapChanged = terrainChange === "map";
    return { playingRound, participants, closed, hasFullRoundStats, hasFullEloStats, mapChanged,
      wallWarningChanged: terrainChange === "warning", victims, credited, repositioned };
  }

  private advanceBeacon(before: number, tanks: Tank[]) {
    if (this.entrants < BEACON_RULES.minEntrants) {
      this.beacon = undefined;
      this.beaconPreview = undefined;
      return;
    }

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
      if (closest) {
        const kind = beacon.kind ?? "shield";
        let benefit: BeaconBenefit;
        if (kind === "overdrive") {
          closest.reloadMs = 0;
          closest.overdriveMs = BEACON_RULES.overdriveMs;
          benefit = "overdrive";
        } else if (kind === "ricochet") {
          closest.reloadMs = 0;
          closest.ricochetMs = BEACON_RULES.ricochetMs;
          benefit = "ricochet";
        } else if (closest.hp < hitPoints) {
          closest.hp = Math.min(hitPoints, closest.hp + BEACON_RULES.heal);
          benefit = "heal";
        } else {
          closest.hp = BEACON_RULES.maxShieldHp;
          closest.shieldMs = BEACON_RULES.shieldMs;
          closest.reloadMs = 0;
          benefit = "shield";
        }
        this.ensureCombat(closest.id).beacons++;
        this.beacon = undefined;
        this.beaconPickup = { benefit, pickerId: closest.id, expiresAt: performance.now() + BEACON_NOTICE_MS };
      } else {
        const left = Math.max(0, (beacon.remainingMs ?? BEACON_RULES.lifetimeMs) - STEP_MS);
        if (left <= 0) this.beacon = undefined;
        else beacon.remainingMs = left;
      }
    }

    if (this.beaconPreview) {
      const nextLeft = Math.max(0, this.beaconPreview.remainingMs - STEP_MS);
      if (nextLeft <= 0) {
        const p = this.beaconPreview;
        this.beaconPreview = undefined;
        const clearance = p.radius + tankRadius + 4;
        const spot = !obstructed(this.map, p.x, p.y, clearance) ? p : this.findBeaconSpot(tanks, p.kind);
        if (spot) {
          this.beacon = { x: spot.x, y: spot.y, radius: spot.radius, kind: p.kind, remainingMs: BEACON_RULES.lifetimeMs };
        }
      } else {
        this.beaconPreview.remainingMs = nextLeft;
      }
      return;
    }

    const roundElapsed = before % ROUND_MS;
    const previewSlot = BEACON_RULES.spawnAtMs.findIndex(time => {
      const warnAt = time - BEACON_RULES.previewMs;
      return roundElapsed < warnAt && roundElapsed + STEP_MS >= warnAt;
    });
    if (previewSlot < 0) return;
    const kind = BEACON_KINDS[(this.round + previewSlot) % BEACON_KINDS.length];
    const spot = this.findBeaconSpot(tanks, kind);
    if (spot) {
      this.beaconPreview = {
        x: Math.round(spot.x),
        y: Math.round(spot.y),
        radius: spot.radius,
        kind,
        remainingMs: BEACON_RULES.previewMs,
      };
    }
  }

  private findBeaconSpot(tanks: readonly Tank[], kind: BeaconKind): Beacon | undefined {
    const { width, height } = this.map;
    const { radius } = BEACON_RULES;
    const clearance = radius + tankRadius + 8;
    const clearanceSquared = clearance ** 2;
    const live = tanks.filter(tank => tank.hp > 0);
    const center = { x: width / 2, y: height / 2 };
    let best: Beacon | undefined;
    let bestScore = -Infinity;

    for (let attempt = 0; attempt < BEACON_SPAWN_ATTEMPTS; attempt++) {
      const point = {
        x: clearance + Math.random() * (width - 2 * clearance),
        y: clearance + Math.random() * (height - 2 * clearance),
      };
      if (obstructed(this.map, point.x, point.y, clearance)
        || live.some(tank => distanceSquared(tank, point) <= clearanceSquared)) continue;
      let score = -Math.hypot(point.x - center.x, point.y - center.y) * 0.35 + Math.random() * 40;
      if (live.length === 2) {
        const d0 = Math.sqrt(distanceSquared(live[0], point));
        const d1 = Math.sqrt(distanceSquared(live[1], point));
        score -= Math.abs(d0 - d1) * 0.9;
      }
      if (score > bestScore) {
        bestScore = score;
        best = { ...point, radius, kind };
      }
    }
    return best;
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
      const nextTheme = ((this.map.theme ?? 0) + 1) % MAP_THEMES.length;
      const next = updateRoundTerrain(this.map, stage, this.tankOccupants(), nextTheme);
      if (next && this.installRoundTerrain(next)) {
        if (next.stage !== previousStage) this.terrainPopulation.lowRounds = 0;
        return "map";
      }
      return pending ? "warning" : undefined;
    }

    const required = this.requiredStage();
    if (needsTerrainUpdate(this.map, this.map.stage) || (before === 0 && required > this.map.stage)) {
      const targetStage = before === 0 ? Math.max(this.map.stage, required) : this.map.stage;
      this.pendingWallShift = undefined;
      const upgraded = updateRoundTerrain(this.map, targetStage, this.tankOccupants(), this.map.theme ?? 0);
      if (upgraded && this.installRoundTerrain(upgraded)) return "map";
    }

    if (this.elapsedMs <= before) return;

    if (pending && this.elapsedMs >= pending.applyAtMs) {
      this.pendingWallShift = undefined;
      const nextMap = applyWallShift(this.map, pending.shift);
      if (nextMap && this.installWallShift(nextMap, pending.shift.add)) return "map";
      return "warning";
    }

    if (this.pendingWallShift) return;
    const roundStart = (this.round - 1) * ROUND_MS;
    const roundBefore = before - roundStart;
    const roundNow = this.elapsedMs - roundStart;
    const shiftOffset = MAP_RULES.wallShiftAtMs.find(at => {
      const warnAt = at - MAP_RULES.wallWarningMs;
      return roundBefore < warnAt && roundNow >= warnAt;
    });
    if (shiftOffset === undefined) return;

    const liveTanks = [...this.tanks.values()].filter(tank => tank.hp > 0);
    const shift = planWallShift(this.map, liveTanks);
    if (!shift) return;
    this.pendingWallShift = { shift, applyAtMs: roundStart + shiftOffset };
    return "warning";
  }

  private tankOccupants(): TerrainOccupant[] {
    return [...this.tanks.values()].filter(tank => tank.hp > 0)
      .map(({ x, y }) => ({ x, y, radius: tankRadius + 2 }));
  }

  private requiredStage() {
    return Math.max(1, Math.ceil(this.entrants / MAP_RULES.tanksPerStage));
  }

  private nextStage() {
    const stage = this.map.stage;
    const required = this.requiredStage();
    if (required > stage) return required;
    if (this.fitsSmallerStage() && this.terrainPopulation.lowRounds + 1 >= MAP_RULES.shrinkAfterRounds) return stage - 1;
    return stage;
  }

  private fitsSmallerStage() {
    const { fullRound, peakEntrants } = this.terrainPopulation;
    return fullRound && this.map.stage > 1 && peakEntrants <= (this.map.stage - 1) * MAP_RULES.tanksPerStage;
  }

  private installWallShift(map: ArenaMap, addedWall: Wall) {
    const displaced: Tank[] = [];
    const occupied: Tank[] = [];
    for (const tank of this.tanks.values()) {
      if (!tank.hp) continue;
      if (obstructed(map, tank.x, tank.y, tankRadius)) displaced.push(tank);
      else occupied.push(tank);
    }
    const remainingShots = this.shots.filter(shot => !touches(addedWall, shot.x, shot.y, shotRadius));
    const placements: { tank: Tank; point: Point; nudged: boolean }[] = [];
    for (const tank of displaced) {
      const nudged = nudgePoint(map, tank, tankRadius + 1, occupied, tankRadius * 2 + 2);
      const point = nudged ?? this.findSpawn(tank.id, occupied, tankRadius * 2 + 4, remainingShots, map);
      if (!point) return false;
      occupied.push({ ...tank, ...point });
      placements.push({ tank, point, nudged: !!nudged });
    }
    this.shots = this.shots.filter(shot => !touches(addedWall, shot.x, shot.y, shotRadius) || this.endShot(shot, this.elapsedMs));
    this.map = map;
    for (const { tank, point, nudged } of placements) {
      if (nudged) {
        tank.x = point.x;
        tank.y = point.y;
        this.moves.delete(tank.id);
      } else {
        this.positionTank(tank, point, map);
      }
    }
    return true;
  }

  private installRoundTerrain(map: ArenaMap) {
    const displaced: Tank[] = [];
    const occupied: Tank[] = [];
    for (const tank of this.tanks.values()) {
      if (obstructed(map, tank.x, tank.y, tankRadius)) displaced.push(tank);
      else if (tank.hp > 0) occupied.push(tank);
    }
    const shots = this.shots.filter(shot => !obstructed(map, shot.x, shot.y, shotRadius));
    const placements: { tank: Tank; point: Point; nudged: boolean }[] = [];
    for (const tank of displaced) {
      const nudged = tank.hp > 0 ? nudgePoint(map, tank, tankRadius + 1, occupied, tankRadius * 2 + 2) : undefined;
      const point = nudged ?? this.findSpawn(tank.id, occupied, tankRadius * 2 + 4, shots, map);
      if (!point) return false;
      if (tank.hp > 0) occupied.push({ ...tank, ...point });
      placements.push({ tank, point, nudged: !!nudged });
    }
    this.map = map;
    this.shots = shots;
    this.shotEvents = [];
    this.moves.clear();
    this.duel = undefined;
    for (const { tank, point, nudged } of placements) {
      if (nudged) {
        tank.x = point.x;
        tank.y = point.y;
      } else {
        this.positionTank(tank, point, map);
      }
    }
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
    tank.overdriveMs = 0;
    tank.ricochetMs = 0;
    tank.shieldMs = 0;
    tank.streak = 0;
  }

  private findSpawn(
    id: number,
    occupied: readonly (Point & { angle?: number })[],
    minimumDistance: number,
    shots: readonly Shot[],
    map = this.map,
  ) {
    const pendingAdd = map === this.map ? this.pendingWallShift?.shift.add : undefined;
    const step = Math.max(34, Math.round(Math.max(map.width, map.height) / 34));
    const jitterX = (id * 11 + Math.floor(Math.random() * step)) % step;
    const jitterY = (id * 7 + Math.floor(Math.random() * step)) % step;

    const search = (wallPad: number, minTankDist: number, minShotDist: number) => {
      const minTankSq = minTankDist ** 2;
      const minShotSq = minShotDist ** 2;
      let best: Point | undefined;
      let bestScore = -Infinity;
      for (let y = 28 + (jitterY % 24); y <= map.height - 28; y += step) {
        for (let x = 28 + (jitterX % 24); x <= map.width - 28; x += step) {
          if (obstructed(map, x, y, tankRadius + wallPad)) continue;
          if (pendingAdd && touches(pendingAdd, x, y, tankRadius + 8)) continue;
          const point = { x, y };
          let nearestSq = Infinity;
          let blocked = false;
          for (const other of occupied) {
            const d2 = distanceSquared(point, other);
            if (d2 < minTankSq) { blocked = true; break; }
            if (d2 < nearestSq) nearestSq = d2;
          }
          if (blocked) continue;
          for (const shot of shots) {
            if (distanceSquared(point, shot) < minShotSq) { blocked = true; break; }
          }
          if (blocked) continue;

          const nearestDist = Number.isFinite(nearestSq) ? Math.sqrt(nearestSq) : 440;
          let score = Math.min(nearestDist, 440) - 16_000 / Math.max(36, nearestDist);

          for (const other of occupied) {
            const dx = x - other.x;
            const dy = y - other.y;
            const d2 = dx * dx + dy * dy;
            if (d2 > 540 ** 2 || d2 < 1) continue;
            if (!mapContact(map, other, { x: dx, y: dy }, shotRadius)) {
              const dist = Math.sqrt(d2);
              score -= 145 * (1 - dist / 540);
              if (other.angle !== undefined) {
                const aim = (dx * Math.cos(other.angle) + dy * Math.sin(other.angle)) / dist;
                if (aim > 0.65) score -= 110 * aim;
              }
            }
          }

          for (const shot of shots) {
            const rx = x - shot.x;
            const ry = y - shot.y;
            const speedSq = shot.vx * shot.vx + shot.vy * shot.vy;
            if (speedSq <= 1 || rx * rx + ry * ry > 280 ** 2) continue;
            const along = Math.max(0, Math.min(0.65, (rx * shot.vx + ry * shot.vy) / speedSq));
            const px = rx - shot.vx * along;
            const py = ry - shot.vy * along;
            if (px * px + py * py < 44 ** 2) score -= 240;
          }

          const coverDist = wallDistance(map, x, y);
          if (coverDist >= tankRadius + 8 && coverDist <= 78) score += 32;
          if (x < 56 || x > map.width - 56 || y < 56 || y > map.height - 56) score -= 24;
          score += Math.random() * 48;

          if (score > bestScore) {
            bestScore = score;
            best = point;
          }
        }
      }
      return best;
    };

    return search(5, minimumDistance, minimumDistance * 0.85)
      ?? search(2, Math.max(tankRadius * 2 + 2, minimumDistance * 0.7), tankRadius + shotRadius + 6);
  }

  private positionTank(tank: Tank, point: Point, map = this.map) {
    tank.x = point.x;
    tank.y = point.y;
    const toCenter = Math.atan2(map.height / 2 - point.y, map.width / 2 - point.x);
    let bestAngle = toCenter;
    let bestScore = -Infinity;
    for (const offset of [0, 0.45, -0.45, 0.95, -0.95, 1.57, -1.57, Math.PI]) {
      const candidate = toCenter + offset;
      const hit = mapContact(map, point, { x: Math.cos(candidate) * 96, y: Math.sin(candidate) * 96 }, tankRadius);
      const clearance = (hit ? hit.at : 1) * 96;
      const score = Math.min(clearance, 72) - Math.abs(offset) * 14;
      if (score > bestScore) {
        bestScore = score;
        bestAngle = candidate;
      }
    }
    tank.angle = angleWrap(bestAngle);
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
    if (tank.overdriveMs) tank.overdriveMs = Math.max(0, tank.overdriveMs - STEP_MS);
    if (tank.ricochetMs) tank.ricochetMs = Math.max(0, tank.ricochetMs - STEP_MS);
    if (tank.shieldMs) {
      tank.shieldMs = Math.max(0, tank.shieldMs - STEP_MS);
      if (tank.shieldMs === 0 && tank.hp > hitPoints) tank.hp = hitPoints;
    } else if (tank.hp > hitPoints) {
      tank.shieldMs = BEACON_RULES.shieldMs;
    }
    const inOvertime = (this.elapsedMs % ROUND_MS) >= OVERTIME_START_MS;
    tank.angle = angleWrap(tank.angle + action.turn * turnSpeed * STEP_MS / 1000);
    tank.reloadMs = Math.max(0, tank.reloadMs - STEP_MS * (inOvertime ? 1.25 : 1));
    const speedBoost = (tank.overdriveMs ?? 0) > 0 ? 1.22 : 1;
    const distance = action.move * moveSpeed * speedBoost * STEP_MS / 1000;
    const dx = Math.cos(tank.angle);
    const dy = Math.sin(tank.angle);
    if (distance) this.moveBody(tank, others, { x: dx * distance, y: dy * distance });
    if (!action.fire || tank.reloadMs > 0) return;
    tank.reloadMs = (tank.overdriveMs ?? 0) > 0 ? Math.round(reloadMs * 0.5) : reloadMs;
    const muzzle = { x: dx * PHYSICS.muzzleOffset, y: dy * PHYSICS.muzzleOffset };
    if (!mapContact(this.map, tank, muzzle, shotRadius)) {
      const hyper = (tank.ricochetMs ?? 0) > 0;
      const launchSpeed = hyper ? BEACON_RULES.ricochetSpeed : shotSpeed;
      const shot: Shot = {
        id: this.nextShotId++, ownerId: tank.id, strategyVersion, x: tank.x + muzzle.x, y: tank.y + muzzle.y,
        vx: dx * launchSpeed, vy: dy * launchSpeed, ageMs: 0, bounces: 0,
        ...(hyper ? { maxBounces: BEACON_RULES.ricochetBounces } : {}),
      };
      this.shots.push(shot);
      this.ensureCombat(tank.id).shotsFired++;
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
        if (firstTank.id !== shot.ownerId && this.tanks.has(shot.ownerId)) {
          this.ensureCombat(shot.ownerId).shotsHit++;
        }
        const remainingHp = --firstTank.hp;
        if (remainingHp <= hitPoints) firstTank.shieldMs = 0;
        if (remainingHp === 0) {
          const endedStreak = firstTank.streak ?? 0;
          firstTank.streak = 0;
          firstTank.overdriveMs = 0;
          firstTank.ricochetMs = 0;
          firstTank.shieldMs = 0;
          let attackerStreak = 0;
          const sparringActive = this.tanks.has(SPARRING_BOT_ID);
          if (!sparringActive && firstTank.id !== SPARRING_BOT_ID) victims.push(firstTank.id);
          const bountyBonus = firstTank.id !== shot.ownerId && endedStreak >= BEACON_RULES.bountyStreak
            ? BEACON_RULES.bountyBonusKills : 0;
          if (firstTank.id !== shot.ownerId) {
            if (!sparringActive && shot.ownerId !== SPARRING_BOT_ID && firstTank.id !== SPARRING_BOT_ID) {
              credited.push({
                id: shot.ownerId,
                victimId: firstTank.id,
                version: shot.strategyVersion,
                ...(bountyBonus ? { bonusKills: bountyBonus } : {}),
              });
            }
            const attacker = this.tanks.get(shot.ownerId);
            if (attacker) {
              attackerStreak = (attacker.streak ?? 0) + 1;
              attacker.streak = attackerStreak;
              const ownerStats = this.ensureCombat(shot.ownerId);
              ownerStats.kills += 1 + (!sparringActive ? bountyBonus : 0);
              if (shot.bounces > 0) ownerStats.bounceKills++;
            }
          }
          const killTuple: KillEvent = bountyBonus > 0
            ? [shot.id, shot.ownerId, firstTank.id, shot.bounces > 0, attackerStreak, endedStreak, bountyBonus]
            : attackerStreak >= 3 || endedStreak >= 3
              ? [shot.id, shot.ownerId, firstTank.id, shot.bounces > 0, attackerStreak, endedStreak]
              : [shot.id, shot.ownerId, firstTank.id, shot.bounces > 0];
          this.recentKills.unshift({ event: killTuple, expiresAt: performance.now() + KILL_FEED_MS });
          if (this.recentKills.length > KILL_FEED_LIMIT) this.recentKills.length = KILL_FEED_LIMIT;
          firstTank.respawnMs = RESPAWN_MS;
          this.moves.delete(firstTank.id);
        }
        return this.endShot(shot, time);
      }
      if (!wall) break;
      if (++shot.bounces > (shot.maxBounces ?? shotBounces)) return this.endShot(shot, time);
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
