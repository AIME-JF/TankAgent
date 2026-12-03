export const ROUND_MS = 120_000;
export const MIN_ROUND_PARTICIPATION_MS = 60_000;
export const RECENT_ROUND_LIMIT = 10;
export const ELO_RULES = { initialRating: 1200, minimumRating: 800, k: 24, scale: 400, deathPenaltyPercent: 35 } as const;
export const RESPAWN_MS = 3_000;
export const OBSERVER_INTERVAL_MS = 200;
export const MAX_CODE_LENGTH = 12_000;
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
export const MAP_RULES = {
  initialWidth: 1080, initialHeight: 560, tanksPerStage: 5, growWidth: 192, growHeight: 96,
  shrinkAfterRounds: 3, wallWarningMs: 3_000, wallThickness: 8, mainLaneWidth: 64,
} as const;
export const BEACON_RULES = { minEntrants: 3, spawnAtMs: [35_000, 75_000], radius: 20, heal: 1 } as const;
export const BOT_LIMITS = { memoryBytes: 2 * 1024 * 1024, stackBytes: 128 * 1024, loadMs: 45, decisionMs: 3, validationMs: 20 } as const;

export interface Point { x: number; y: number }
export interface Beacon extends Point { radius: number }
export type BeaconBenefit = "heal" | "reload";
export interface Wall extends Point { width: number; height: number }
export interface ArenaMap { width: number; height: number; stage: number; revision: number; walls: Wall[]; layoutVersion?: number }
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

export interface BotTank extends Point { id: number; angle: number; hp: number }
export interface BotSelf extends BotTank { reloadMs: number }
export interface BotShot extends Point { angle: number; ownerId: number; id: number; bouncesLeft: number }
export interface BotWorld { map: ArenaMap; tanks: BotSelf[]; shots: BotShot[]; beacon: Beacon | null; wallChange?: WallChangeNotice }
export interface BotState {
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
export interface BotIssue { kind: BotIssueKind; message?: string }
export interface BotDiagnostics {
  version: number;
  sampleCount: number;
  averageMs: number;
  maxMs: number;
  roundTimeouts: number;
  lastIssue: BotIssue | null;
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

export type TankFrame = [id: number, x: number, y: number, angle: number, hp: number, respawnMs: number, decision?: number];
export type ShotFrame = [id: number, x: number, y: number, ownerId: number];
export const SHOT_EVENT = { launch: 0, bounce: 1, end: 2 } as const;
export type ShotEventKind = typeof SHOT_EVENT[keyof typeof SHOT_EVENT];
export type ShotEvent = [id: number, timeMs: number, x: number, y: number, kind: ShotEventKind, ownerId: number];
export type KillEvent = [shotId: number, attackerId: number, victimId: number, viaBounce: boolean];
export interface ArenaFrame {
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
  repositionedAtMs?: number;
  wallChange?: WallChangeNotice;
}

export function frameTime(frame: ArenaFrame) { return (frame.round - 1) * ROUND_MS + frame.elapsedMs; }

export type ServerMessage = ArenaFrame | { type: "map"; map: ArenaMap }
  | { type: "scores"; scores: Score[] } | { type: "recent-scores"; scores: RecentScore[] }
  | { type: "elo-scores"; scores: EloScore[] }
  | { type: "player-deleted" } | { type: "arena-reset" };
