export const ROUND_MS = 120_000;
export const MIN_ROUND_PARTICIPATION_MS = 60_000;
export const RECENT_ROUND_LIMIT = 10;
export const ELO_RULES = { initialRating: 1200, minimumRating: 800, k: 24, scale: 400, deathPenaltyPercent: 35 } as const;
export const RESPAWN_MS = 3_000;
export const OBSERVER_INTERVAL_MS = 100;
export const MAX_CODE_LENGTH = 24_000;
export const MAX_TANK_NAME_LENGTH = 24;
export const DECISION_INTERVAL_MS = 100;
export const MAX_DECISION_BATCH_MS = 300;
export const DEFAULT_MAX_TANKS = 24;
export const DUEL_STALEMATE_MS = 20_000;
export const DUEL_MOVEMENT_RADIUS = 24;
export const PHYSICS = {
  stepMs: 25, tankRadius: 14, moveSpeed: 115, turnSpeed: 3.8, hitPoints: 2,
  shotSpeed: 340, shotRadius: 3, muzzleOffset: 19, reloadMs: 550,
  spawnReloadMs: 250, shotAgeMs: 2_200, shotBounces: 2,
} as const;
export const MAP_THEMES = ["十字回廊", "双环折角", "错列矩阵", "四象堡垒"] as const;
export const MAP_RULES = {
  initialWidth: 1080, initialHeight: 560, tanksPerStage: 5, growWidth: 192, growHeight: 96,
  multiplayerExtraWidth: 120, multiplayerExtraHeight: 64,
  shrinkAfterRounds: 3, wallWarningMs: 3_000, wallShiftAtMs: [40_000, 80_000], wallThickness: 8, mainLaneWidth: 64,
} as const;
export const OVERTIME_START_MS = 100_000;
export const SPARRING_BOT_ID = 0;
export const SPARRING_BOT_NAME = "训练陪练 AI";
export const SPARRING_BOT_COLOR = "#0d9488";
export const WEAPON_KINDS = ["scatter", "laser", "mine"] as const;
export type WeaponKind = typeof WEAPON_KINDS[number];
export const WEAPON_NAMES: Record<WeaponKind, string> = { scatter: "散弹", laser: "激光", mine: "地雷" };
export const WEAPON_RULES = {
  scatter: { spread: 0.16, lifetimeMs: 625, ammo: 3, maxBounces: 1 },
  laser: { warningMs: 600, range: 1_040, traceMs: 250, ammo: 1, maxBounces: 2, damage: 2 },
  mine: { armMs: 1_000, triggerRadius: 42, blastRadius: 68, traceMs: 400, ammo: 3 },
} as const;
export const BOOST_BEACON_KINDS = ["shield", "overdrive", "ricochet"] as const;
export type BeaconKind = "weapon" | typeof BOOST_BEACON_KINDS[number];
export const BEACON_RULES = {
  minEntrants: 2,
  spawnAtMs: [25_000, 55_000, 85_000, 102_000],
  previewMs: 3_000,
  lifetimeMs: 15_000,
  multiMinEntrants: 6,
  multiSpawnAtMs: [20_000, 42_000, 63_000, 84_000, 103_000],
  multiStaggerMs: 3_000,
  multiLifetimeMs: 12_000,
  multiPickupCooldownMs: 8_000,
  radius: 20,
  heal: 1,
  maxShieldHp: 3,
  shieldMs: 12_000,
  overdriveMs: 6_500,
  ricochetMs: 8_000,
  ricochetBounces: 4,
  ricochetSpeed: 435,
  bountyStreak: 3,
  bountyBonusKills: 1,
} as const;
export const BOT_LIMITS = { memoryBytes: 2 * 1024 * 1024, stackBytes: 128 * 1024, loadMs: 45, decisionMs: 3, validationMs: 20 } as const;

export interface Point { x: number; y: number }
export interface Beacon extends Point { radius: number; kind?: BeaconKind; remainingMs?: number; lifetimeMs?: number }
export interface BeaconPreview extends Point { radius: number; kind: BeaconKind; remainingMs: number }
export type BeaconBenefit = "heal" | "shield" | "overdrive" | "ricochet" | "reload" | WeaponKind;
export interface BeaconPickupEvent { id: number; benefit: BeaconBenefit; pickerId: number }
interface BeaconObservations {
  beaconPreview?: BeaconPreview;
  beacons?: Beacon[];
  beaconPreviews?: BeaconPreview[];
}
export interface LaserWarning extends Point {
  id: number;
  ownerId: number;
  endX: number;
  endY: number;
  remainingMs: number;
  path?: Point[];
}
export interface LaserTrace extends LaserWarning { impacts?: Point[] }
export interface MineHazard extends Point {
  id: number;
  ownerId: number;
  triggerRadius: number;
  blastRadius: number;
  armedInMs: number;
  remainingMs: number;
}
export interface MineBlast extends Point { id: number; ownerId: number; radius: number; remainingMs: number }
interface WeaponHazards {
  laserWarnings?: LaserWarning[];
  mines?: MineHazard[];
}
export interface Wall extends Point { width: number; height: number }
export interface ArenaMap {
  width: number;
  height: number;
  stage: number;
  revision: number;
  walls: Wall[];
  theme?: number;
  layoutVersion?: number;
}
export interface WallChangeNotice { remove: Wall; add: Wall; remainingMs: number }

export type Direction = -1 | 0 | 1;
export interface Action { move: Direction; turn: Direction; fire: boolean }
export const IDLE: Readonly<Action> = { move: 0, turn: 0, fire: false };

const ACTION_COUNT = 18;

export function encodeDecision(action: Action, cooling: boolean) {
  return (action.move + 1) * 6 + (action.turn + 1) * 2 + Number(action.fire) + (cooling ? ACTION_COUNT : 0);
}

export function decodeDecision(decision: number): Action & { cooling: boolean } {
  const action = decision % ACTION_COUNT;
  return { move: (Math.floor(action / 6) - 1) as Direction, turn: (Math.floor((action % 6) / 2) - 1) as Direction,
    fire: action % 2 === 1, cooling: decision >= ACTION_COUNT };
}

export interface BotTank extends Point { id: number; angle: number; hp: number; streak?: number }
export interface BotSelf extends BotTank {
  reloadMs: number;
  overdriveMs?: number;
  ricochetMs?: number;
  shieldMs?: number;
  beaconPickupCooldownMs?: number;
  weapon?: WeaponKind;
  weaponAmmo?: number;
}
export interface BotShot extends Point { angle: number; ownerId: number; id: number; bouncesLeft: number; weapon?: "scatter" }
export interface BotWorld extends BeaconObservations, WeaponHazards {
  map: ArenaMap;
  tanks: BotSelf[];
  shots: BotShot[];
  beacon: Beacon | null;
  wallChange?: WallChangeNotice;
}
export interface BotState extends BeaconObservations, WeaponHazards {
  self: BotSelf;
  enemies: BotTank[];
  bullets: BotShot[];
  map: ArenaMap;
  beacon: Beacon | null;
  wallChange?: WallChangeNotice;
}

export interface Account { id: number; username: string; color: string }
export type Role = "player" | "admin" | "owner";
export interface SessionAccount extends Account { role: Role }
export interface AuthSession {
  account: SessionAccount | null;
  feishuEnabled: boolean;
  feishuLink: { username: string } | null;
}
export const TANK_LABELS = ["full", "username", "hidden"] as const;
export type TankLabel = typeof TANK_LABELS[number];
export interface TankProfile {
  code: string;
  active: boolean;
  tankName: string;
  label: TankLabel;
}
export interface TankDetails { tank: TankProfile | null; score: Score | null }
export type BotIssueKind = "timeout" | "exception" | "invalid-action" | "load-error";
export interface BotIssue { kind: BotIssueKind; message?: string; line?: number }
export interface BotCombatStats {
  shotsFired: number;
  shotsHit: number;
  kills: number;
  bounceKills: number;
  beacons: number;
}
export interface BotDiagnostics {
  version: number;
  sampleCount: number;
  averageMs: number;
  maxMs: number;
  roundTimeouts: number;
  lastIssue: BotIssue | null;
  combat?: BotCombatStats;
}
export interface AdminPlayer extends SessionAccount {
  login: "feishu" | "password" | "linked";
  tankName: string | null;
  active: boolean;
}
export interface RoundResult { round: number; participants: number; kills: number }
export interface StrategyStats { version: number; playedMs: number; kills: number }
export interface StrategyComparison { current: StrategyStats; previous: StrategyStats | null }
interface ScoreIdentity extends Account {
  active: boolean;
  tankName: string | null;
  rounds: number;
}
export interface Score extends ScoreIdentity {
  label: TankLabel;
  totalKills: number;
  roundKills: number;
  finishedKills: number;
}
export interface RecentScore extends ScoreIdentity {
  kd: number;
  killShare: number | null;
}
export interface EloScore extends ScoreIdentity {
  rating: number;
}

export function packBuffTimers(overdriveMs = 0, ricochetMs = 0, shieldMs = 0) {
  const o = overdriveMs > 0 ? Math.max(1, Math.min(255, Math.round((overdriveMs / BEACON_RULES.overdriveMs) * 255))) : 0;
  const r = ricochetMs > 0 ? Math.max(1, Math.min(255, Math.round((ricochetMs / BEACON_RULES.ricochetMs) * 255))) : 0;
  const s = shieldMs > 0 ? Math.max(1, Math.min(255, Math.round((shieldMs / BEACON_RULES.shieldMs) * 255))) : 0;
  return o | (r << 8) | (s << 16);
}

export function unpackBuffTimers(packed = 0) {
  return {
    overdrive: (packed & 0xff) / 255,
    ricochet: ((packed >> 8) & 0xff) / 255,
    shield: ((packed >> 16) & 0xff) / 255,
  };
}

export type TankFrame = [
  id: number,
  x: number,
  y: number,
  angle: number,
  hp: number,
  respawnMs: number,
  decision?: number,
  reloadMs?: number,
  statusFlags?: number,
  buffTimers?: number,
];
export type ShotFrame = [id: number, x: number, y: number, ownerId: number, powered?: number];
export const SHOT_EVENT = { launch: 0, bounce: 1, end: 2 } as const;
export type ShotEventKind = typeof SHOT_EVENT[keyof typeof SHOT_EVENT];
export type ShotEvent = [id: number, timeMs: number, x: number, y: number, kind: ShotEventKind, ownerId: number];
export type KillEvent = [
  shotId: number,
  attackerId: number,
  victimId: number,
  viaBounce: boolean,
  streak?: number,
  endedStreak?: number,
  bountyBonus?: number,
  weapon?: WeaponKind,
];
export interface ArenaFrame extends BeaconObservations, WeaponHazards {
  type: "frame";
  round: number;
  elapsedMs: number;
  running: boolean;
  entrants: number;
  tanks: TankFrame[];
  shots: ShotFrame[];
  shotEvents?: ShotEvent[];
  kills?: KillEvent[];
  beacon?: Beacon;
  beaconPickup?: BeaconBenefit;
  beaconPickerId?: number;
  beaconPickups?: BeaconPickupEvent[];
  weaponCarriers?: [id: number, weapon: WeaponKind, ammo?: number][];
  laserTraces?: LaserTrace[];
  mineBlasts?: MineBlast[];
  repositionedAtMs?: number;
  wallChange?: WallChangeNotice;
}

export function frameTime(frame: ArenaFrame) { return (frame.round - 1) * ROUND_MS + frame.elapsedMs; }

export type ServerMessage = ArenaFrame | { type: "map"; map: ArenaMap }
  | { type: "scores"; scores: Score[] } | { type: "recent-scores"; scores: RecentScore[] }
  | { type: "elo-scores"; scores: EloScore[] }
  | { type: "player-deleted" } | { type: "arena-reset" };
