import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ELO_RULES, MIN_ROUND_PARTICIPATION_MS, RECENT_ROUND_LIMIT, type AdminPlayer, type EloScore, type RecentScore, type RoundResult,
  type Score, type SessionAccount, type StrategyComparison, type StrategyStats, type TankProfile } from "../shared/protocol.js";
import type { Arena, PersistedArena } from "./arena.js";
import { rateRound, type EloEntrant } from "./elo.js";

export interface User extends SessionAccount { passwordHash: string | null; hasFeishu: number }
export interface Program { id: number; code: string; version: number }
export interface StrategyTime { id: number; version: number; playedMs: number }

const colors = ["#b53733", "#237b52", "#295ca6", "#9b5b15", "#754697", "#007d80", "#ae3961", "#555777"];
const tankIdentityColumns = `
  u.id, u.username, u.color, t.active, CASE WHEN t.label = 'full' AND t.tank_name <> '' THEN t.tank_name END AS tankName,
`;
const scoreColumns = `
  ${tankIdentityColumns} t.label, t.total_kills AS totalKills, t.round_kills AS roundKills, t.finished_kills AS finishedKills, t.rounds
`;
const countedRound = `(played_ms IS NULL OR played_ms >= ${MIN_ROUND_PARTICIPATION_MS})`;
const recentRound = `deaths IS NOT NULL AND played_ms >= ${MIN_ROUND_PARTICIPATION_MS}`;
type ScoreRow = Omit<Score, "active"> & { active: number };
function toScore(row: ScoreRow): Score { return { ...row, active: !!row.active }; }

export class Store {
  private readonly db: DatabaseSync;

  constructor(directory: string, private readonly ownerIdentity = "") {
    mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(join(directory, "arena.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY, username TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL, password_hash TEXT, feishu_id TEXT UNIQUE, is_admin INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS user_sequence (
        id INTEGER PRIMARY KEY CHECK (id = 1), last_id INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO user_sequence (id, last_id) SELECT 1, coalesce(max(id), 0) FROM users;
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
      CREATE TABLE IF NOT EXISTS tanks (
        user_id INTEGER PRIMARY KEY REFERENCES users(id), code TEXT NOT NULL, active INTEGER NOT NULL,
        total_kills INTEGER NOT NULL DEFAULT 0, round_kills INTEGER NOT NULL DEFAULT 0,
        finished_kills INTEGER NOT NULL DEFAULT 0, rounds INTEGER NOT NULL DEFAULT 0, round_deaths INTEGER NOT NULL DEFAULT 0,
        joined_round INTEGER NOT NULL DEFAULT 0,
        tank_name TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT 'full',
        removed INTEGER NOT NULL DEFAULT 0, strategy_version INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS arena_state (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS round_results (
        round INTEGER NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), kills INTEGER NOT NULL,
        played_ms INTEGER, deaths INTEGER, kill_share REAL,
        PRIMARY KEY (round, user_id)
      );
      CREATE INDEX IF NOT EXISTS round_results_user ON round_results(user_id);
      CREATE TABLE IF NOT EXISTS elo_encounters (
        round INTEGER NOT NULL,
        attacker_id INTEGER NOT NULL REFERENCES tanks(user_id) ON DELETE CASCADE,
        victim_id INTEGER NOT NULL REFERENCES tanks(user_id) ON DELETE CASCADE,
        kills INTEGER NOT NULL,
        PRIMARY KEY (round, attacker_id, victim_id)
      );
      CREATE INDEX IF NOT EXISTS elo_encounters_attacker ON elo_encounters(attacker_id);
      CREATE INDEX IF NOT EXISTS elo_encounters_victim ON elo_encounters(victim_id);
      CREATE TABLE IF NOT EXISTS elo_round_ratings (
        round INTEGER NOT NULL,
        user_id INTEGER NOT NULL REFERENCES tanks(user_id) ON DELETE CASCADE,
        rating REAL NOT NULL, rounds INTEGER NOT NULL,
        PRIMARY KEY (round, user_id)
      );
      CREATE INDEX IF NOT EXISTS elo_round_ratings_user ON elo_round_ratings(user_id, round DESC);
      CREATE TABLE IF NOT EXISTS strategy_rounds (
        user_id INTEGER NOT NULL REFERENCES tanks(user_id) ON DELETE CASCADE,
        version INTEGER NOT NULL, round INTEGER NOT NULL,
        played_ms INTEGER NOT NULL DEFAULT 0, kills INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, version, round)
      );
      CREATE INDEX IF NOT EXISTS strategy_rounds_round ON strategy_rounds(round);
      CREATE TABLE IF NOT EXISTS strategy_sources (
        user_id INTEGER NOT NULL REFERENCES tanks(user_id) ON DELETE CASCADE,
        version INTEGER NOT NULL, code TEXT NOT NULL,
        PRIMARY KEY (user_id, version)
      );
    `);
    this.transaction(() => {
      const users = new Set(this.db.prepare("PRAGMA table_info(users)").all().map(row => row.name));
      if (!users.has("is_admin")) this.db.exec("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0");
      const tanks = new Set(this.db.prepare("PRAGMA table_info(tanks)").all().map(row => row.name));
      if (!tanks.has("tank_name")) this.db.exec("ALTER TABLE tanks ADD COLUMN tank_name TEXT NOT NULL DEFAULT ''");
      if (!tanks.has("label")) this.db.exec("ALTER TABLE tanks ADD COLUMN label TEXT NOT NULL DEFAULT 'full'");
      if (!tanks.has("removed")) this.db.exec("ALTER TABLE tanks ADD COLUMN removed INTEGER NOT NULL DEFAULT 0");
      if (!tanks.has("strategy_version")) this.db.exec("ALTER TABLE tanks ADD COLUMN strategy_version INTEGER NOT NULL DEFAULT 1");
      if (!tanks.has("round_deaths")) this.db.exec("ALTER TABLE tanks ADD COLUMN round_deaths INTEGER NOT NULL DEFAULT 0");
      const rounds = new Set(this.db.prepare("PRAGMA table_info(round_results)").all().map(row => row.name));
      if (!rounds.has("played_ms")) this.db.exec("ALTER TABLE round_results ADD COLUMN played_ms INTEGER");
      if (!rounds.has("deaths")) this.db.exec("ALTER TABLE round_results ADD COLUMN deaths INTEGER");
      if (!rounds.has("kill_share")) this.db.exec("ALTER TABLE round_results ADD COLUMN kill_share REAL");
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS round_results_recent ON round_results(user_id, round DESC) WHERE ${recentRound};
        INSERT OR IGNORE INTO strategy_sources (user_id, version, code)
        SELECT user_id, strategy_version, code FROM tanks WHERE removed = 0 AND code <> ''
      `);
    });
  }

  private get accountColumns() {
    return `u.id, u.username, u.color,
      CASE WHEN u.feishu_id = ? THEN 'owner' WHEN u.is_admin = 1 THEN 'admin' ELSE 'player' END AS role`;
  }

  userByName(nameKey: string) {
    return this.db.prepare(`
      SELECT ${this.accountColumns}, u.password_hash AS passwordHash, u.feishu_id IS NOT NULL AS hasFeishu
      FROM users u WHERE u.name_key = ?
    `).get(this.ownerIdentity, nameKey) as User | undefined;
  }

  private accountById(id: number) {
    return this.db.prepare(`SELECT ${this.accountColumns} FROM users u WHERE u.id = ?`)
      .get(this.ownerIdentity, id) as SessionAccount | undefined;
  }

  hasFeishu(identity: string) {
    return !!this.db.prepare("SELECT 1 FROM users WHERE feishu_id = ?").get(identity);
  }

  signInFeishu(identity: string, displayName: string): SessionAccount {
    return this.transaction(() => {
      const nameKey = `feishu:${identity}`;
      const existing = this.db.prepare("SELECT id FROM users WHERE feishu_id = ?").get(identity) as { id: number } | undefined;
      if (!existing) return this.createUser(displayName, nameKey, null, identity);
      this.db.prepare(`
        UPDATE users SET username = ?, name_key = CASE WHEN password_hash IS NULL THEN ? ELSE name_key END
        WHERE id = ? AND (username <> ? OR (password_hash IS NULL AND name_key <> ?))
      `)
        .run(displayName, nameKey, existing.id, displayName, nameKey);
      return this.accountById(existing.id)!;
    });
  }

  linkFeishu(id: number, nameKey: string, passwordHash: string, identity: string, displayName: string) {
    return this.transaction(() => {
      const result = this.db.prepare(`
        UPDATE users SET feishu_id = ?, username = ?
        WHERE id = ? AND name_key = ? AND password_hash = ? AND feishu_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM users WHERE feishu_id = ?)
      `).run(identity, displayName, id, nameKey, passwordHash, identity);
      return result.changes ? this.accountById(id) : undefined;
    });
  }

  createUser(username: string, nameKey: string, passwordHash: string | null, feishuId: string | null): SessionAccount {
    const { id } = this.db.prepare(`
      UPDATE user_sequence SET last_id = max(last_id, (SELECT coalesce(max(id), 0) FROM users)) + 1
      WHERE id = 1 RETURNING last_id AS id
    `).get() as { id: number };
    const color = colors[(id - 1) % colors.length];
    this.db.prepare("INSERT INTO users (id, username, name_key, color, password_hash, feishu_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, username, nameKey, color, passwordHash, feishuId);
    return { id, username, color, role: feishuId === this.ownerIdentity ? "owner" : "player" };
  }

  addSession(tokenHash: string, id: number, expiresAt: number) {
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
    this.db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(tokenHash, id, expiresAt);
  }

  removeSession(tokenHash: string) {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }

  sessionUser(tokenHash: string) {
    return this.db.prepare(`
      SELECT ${this.accountColumns} FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).get(this.ownerIdentity, tokenHash, Date.now()) as SessionAccount | undefined;
  }

  listPrograms() {
    return this.db.prepare("SELECT user_id AS id, code, strategy_version AS version FROM tanks WHERE active = 1").all() as unknown as Program[];
  }

  tankProfile(id: number): TankProfile | null {
    const row = this.db.prepare("SELECT code, active, tank_name AS tankName, label FROM tanks WHERE user_id = ? AND removed = 0")
      .get(id) as (Omit<TankProfile, "active"> & { active: number }) | undefined;
    return row ? { ...row, active: !!row.active } : null;
  }

  leaderboard() {
    const rows = this.db.prepare(`
      WITH leaders AS (
        SELECT user_id FROM tanks WHERE removed = 0 OR rounds > 0 OR round_kills > 0
        ORDER BY total_kills DESC, round_kills DESC, active DESC, user_id LIMIT 100
      )
      SELECT ${scoreColumns}
      FROM tanks t JOIN users u ON u.id = t.user_id
      WHERE t.active = 1 OR t.user_id IN (SELECT user_id FROM leaders)
      ORDER BY t.total_kills DESC, t.round_kills DESC, t.active DESC, u.id
    `).all() as unknown as ScoreRow[];
    return rows.map(toScore);
  }

  recentLeaderboard(): RecentScore[] {
    const rows = this.db.prepare(`
      SELECT ${tankIdentityColumns} COUNT(*) AS rounds, 1.0 * SUM(r.kills) / MAX(1, SUM(r.deaths)) AS kd,
        AVG(r.kill_share) AS killShare
      FROM tanks t JOIN users u ON u.id = t.user_id
      JOIN round_results r ON r.user_id = t.user_id AND r.round IN (
        SELECT round FROM round_results WHERE user_id = t.user_id AND ${recentRound}
        ORDER BY round DESC LIMIT ${RECENT_ROUND_LIMIT}
      )
      GROUP BY t.user_id ORDER BY killShare DESC NULLS LAST, kd DESC, rounds DESC, u.id LIMIT 100
    `).all() as unknown as (Omit<RecentScore, "active"> & { active: number })[];
    return rows.map(row => ({ ...row, active: !!row.active }));
  }

  eloLeaderboard(): EloScore[] {
    const rows = this.db.prepare(`
      SELECT ${tankIdentityColumns} e.rating, e.rounds
      FROM tanks t JOIN users u ON u.id = t.user_id
      JOIN elo_round_ratings e ON e.user_id = t.user_id AND e.round = (
        SELECT round FROM elo_round_ratings WHERE user_id = t.user_id ORDER BY round DESC LIMIT 1
      )
      ORDER BY t.active DESC, e.rating DESC, e.rounds DESC, u.id LIMIT 100
    `).all() as unknown as (Omit<EloScore, "active"> & { active: number })[];
    return rows.map(row => ({ ...row, active: !!row.active }));
  }

  personalScore(id: number) {
    const row = this.db.prepare(`
      SELECT ${scoreColumns}
      FROM tanks t JOIN users u ON u.id = t.user_id WHERE t.user_id = ?
    `).get(id) as ScoreRow | undefined;
    return row ? toScore(row) : null;
  }

  strategyComparison(id: number): StrategyComparison | null {
    const tank = this.db.prepare("SELECT strategy_version AS version FROM tanks WHERE user_id = ? AND removed = 0")
      .get(id) as { version: number } | undefined;
    if (!tank) return null;
    const rows = this.db.prepare(`
      SELECT version, sum(played_ms) AS playedMs, sum(kills) AS kills
      FROM strategy_rounds WHERE user_id = ? AND version BETWEEN ? AND ? GROUP BY version
    `).all(id, tank.version - 1, tank.version) as unknown as StrategyStats[];
    const stats = (version: number) => rows.find(row => row.version === version) ?? { version, playedMs: 0, kills: 0 };
    return { current: stats(tank.version), previous: tank.version > 1 ? stats(tank.version - 1) : null };
  }

  previousStrategyVersions(id: number) {
    const rows = this.db.prepare(`
      SELECT s.version FROM strategy_sources s JOIN tanks t ON t.user_id = s.user_id
      WHERE t.user_id = ? AND t.removed = 0 AND s.version < t.strategy_version ORDER BY s.version DESC
    `).all(id) as { version: number }[];
    return rows.map(row => row.version);
  }

  previousStrategyCode(id: number, version: number) {
    const row = this.db.prepare(`
      SELECT s.code FROM strategy_sources s JOIN tanks t ON t.user_id = s.user_id
      WHERE t.user_id = ? AND t.removed = 0 AND s.version = ? AND s.version < t.strategy_version
    `).get(id, version) as { code: string } | undefined;
    return row?.code;
  }

  arenaState() {
    const row = this.db.prepare("SELECT snapshot FROM arena_state WHERE id = 1").get() as { snapshot: string } | undefined;
    return row ? JSON.parse(row.snapshot) as PersistedArena : undefined;
  }

  saveArena(snapshot: PersistedArena) {
    this.db.prepare("INSERT INTO arena_state (id, snapshot) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot")
      .run(JSON.stringify(snapshot));
  }

  saveTank(id: number, tank: Omit<TankProfile, "active">) {
    const saved = this.db.prepare(`
      INSERT INTO tanks (user_id, code, active, tank_name, label) VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET code = excluded.code, active = 1, removed = 0,
        tank_name = excluded.tank_name, label = excluded.label,
        strategy_version = tanks.strategy_version + (tanks.code <> excluded.code)
      RETURNING strategy_version AS version
    `).get(id, tank.code, tank.tankName, tank.label) as { version: number };
    this.db.prepare("INSERT OR IGNORE INTO strategy_sources (user_id, version, code) VALUES (?, ?, ?)").run(id, saved.version, tank.code);
    return saved.version;
  }

  detachTank(id: number, remove: boolean) {
    const statement = remove ? "UPDATE tanks SET active = 0, removed = 1, code = '', tank_name = '', label = 'full' WHERE user_id = ?"
      : "UPDATE tanks SET active = 0 WHERE user_id = ?";
    const changed = this.db.prepare(statement).run(id).changes > 0;
    if (changed && remove) this.db.prepare("DELETE FROM strategy_sources WHERE user_id = ?").run(id);
    return changed;
  }

  deletePlayer(id: number) {
    if (!this.db.prepare("SELECT 1 FROM users WHERE id = ? AND feishu_id IS NOT ?").get(id, this.ownerIdentity)) return false;
    const earliest = this.db.prepare("SELECT MIN(round) AS round FROM elo_round_ratings WHERE user_id = ?")
      .get(id) as { round: number | null };
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    this.db.prepare("DELETE FROM round_results WHERE user_id = ?").run(id);
    this.db.prepare("DELETE FROM tanks WHERE user_id = ?").run(id);
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
    if (earliest.round !== null) this.replayEloFrom(earliest.round);
    return true;
  }

  adminPlayers(search: string, after: number, amount: number) {
    const rows = this.db.prepare(`
      SELECT ${this.accountColumns}, CASE
        WHEN u.feishu_id IS NULL THEN 'password' WHEN u.password_hash IS NULL THEN 'feishu' ELSE 'linked' END AS login,
        t.tank_name AS tankName, coalesce(t.active, 0) AS active
      FROM users u LEFT JOIN tanks t ON t.user_id = u.id AND t.removed = 0
      WHERE u.id > ? AND instr(lower(u.username), lower(?)) > 0 ORDER BY u.id LIMIT ?
    `).all(this.ownerIdentity, after, search, amount) as unknown as (Omit<AdminPlayer, "active"> & { active: number })[];
    return rows.map(row => ({ ...row, active: !!row.active }));
  }

  setAdmin(id: number, admin: boolean) {
    return this.db.prepare("UPDATE users SET is_admin = ? WHERE id = ? AND feishu_id IS NOT ?")
      .run(admin ? 1 : 0, id, this.ownerIdentity).changes > 0;
  }

  roundHistory(before: number, amount: number) {
    return this.db.prepare(`
      SELECT round, sum(${countedRound}) AS participants, sum(kills) AS kills
      FROM round_results WHERE round < ? GROUP BY round ORDER BY round DESC LIMIT ?
    `).all(before, amount) as unknown as RoundResult[];
  }

  clearRound(round: number) {
    return this.transaction(() => {
      this.db.prepare(`
        UPDATE tanks AS t SET
          total_kills = total_kills - r.kills,
          finished_kills = finished_kills - CASE WHEN ${countedRound} THEN r.kills ELSE 0 END,
          rounds = rounds - ${countedRound}
        FROM round_results r WHERE r.round = ? AND r.user_id = t.user_id
      `).run(round);
      this.db.prepare("DELETE FROM strategy_rounds WHERE round = ?").run(round);
      const removed = this.db.prepare("DELETE FROM round_results WHERE round = ?").run(round).changes > 0;
      if (this.db.prepare("DELETE FROM elo_encounters WHERE round = ?").run(round).changes) this.replayEloFrom(round);
      return removed;
    });
  }

  resetRounds(snapshot: PersistedArena) {
    this.transaction(() => {
      this.db.exec(`
        DELETE FROM round_results;
        DELETE FROM elo_encounters;
        DELETE FROM elo_round_ratings;
        DELETE FROM strategy_rounds;
        UPDATE tanks SET total_kills = 0, round_kills = 0, round_deaths = 0, finished_kills = 0, rounds = 0, joined_round = 0;
      `);
      this.saveArena(snapshot);
    });
  }

  private strategyActivityStatement() {
    return this.db.prepare(`
      INSERT INTO strategy_rounds (user_id, version, round, played_ms, kills) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, version, round) DO UPDATE SET
        played_ms = played_ms + excluded.played_ms, kills = kills + excluded.kills
    `);
  }

  recordStrategyTime(round: number, activity: Iterable<StrategyTime>) {
    const record = this.strategyActivityStatement();
    for (const { id, version, playedMs } of activity) record.run(id, version, round, playedMs, 0);
  }

  private applyEloRound(round: number) {
    const rows = this.db.prepare(`
      SELECT p.user_id AS id, COALESCE(e.rating, ${ELO_RULES.initialRating}) AS rating, COALESCE(e.rounds, 0) AS rounds
      FROM round_results p LEFT JOIN elo_round_ratings e ON e.user_id = p.user_id AND e.round = (
        SELECT round FROM elo_round_ratings WHERE user_id = p.user_id AND round < p.round ORDER BY round DESC LIMIT 1
      )
      WHERE p.round = ? AND p.played_ms >= ${MIN_ROUND_PARTICIPATION_MS} ORDER BY p.user_id
    `).all(round) as Omit<EloEntrant, "kills" | "deaths">[];
    if (rows.length < 2) return false;
    const entrants = new Map(rows.map(row => [row.id, { ...row, kills: 0, deaths: 0 }]));
    const encounters = this.db.prepare("SELECT attacker_id AS attackerId, victim_id AS victimId, kills FROM elo_encounters WHERE round = ?")
      .all(round) as { attackerId: number; victimId: number; kills: number }[];
    let effectiveCombat = false;
    for (const { attackerId, victimId, kills } of encounters) {
      const attacker = entrants.get(attackerId);
      const victim = entrants.get(victimId);
      if (!attacker || !victim) continue;
      victim.deaths += kills;
      if (attackerId !== victimId) {
        attacker.kills += kills;
        effectiveCombat = true;
      }
    }
    if (!effectiveCombat) return false;

    const write = this.db.prepare("INSERT INTO elo_round_ratings (round, user_id, rating, rounds) VALUES (?, ?, ?, ?)");
    for (const { id, rating, rounds } of rateRound([...entrants.values()])) write.run(round, id, rating, rounds);
    return true;
  }

  private replayEloFrom(round: number) {
    this.db.prepare("DELETE FROM elo_round_ratings WHERE round >= ?").run(round);
    const rounds = this.db.prepare(`
      SELECT DISTINCT k.round FROM elo_encounters k
      JOIN round_results r ON r.round = k.round AND r.user_id = k.attacker_id
      WHERE k.round >= ? AND k.attacker_id <> k.victim_id ORDER BY k.round
    `).all(round) as { round: number }[];
    for (const result of rounds) this.applyEloRound(result.round);
  }

  settle({ playingRound: round, credited, victims, closed, hasFullRoundStats, hasFullEloStats }:
    Pick<ReturnType<Arena["step"]>, "playingRound" | "credited" | "victims" | "closed" | "hasFullRoundStats" | "hasFullEloStats">, joined: number[]) {
    const mark = this.db.prepare("UPDATE tanks SET joined_round = ? WHERE user_id = ? AND joined_round <> ?");
    const award = this.db.prepare("UPDATE tanks SET total_kills = total_kills + ?, round_kills = round_kills + ? WHERE user_id = ?");
    for (const id of joined) mark.run(round, id, round);
    const record = this.strategyActivityStatement();
    for (const { id, version, bonusKills = 0 } of credited) {
      const amount = 1 + bonusKills;
      award.run(amount, amount, id);
      if (version !== undefined) record.run(id, version, round, 0, amount);
    }
    if (victims.length) {
      const recordDeath = this.db.prepare("UPDATE tanks SET round_deaths = round_deaths + 1 WHERE user_id = ?");
      for (const id of victims) recordDeath.run(id);
      if (hasFullEloStats) {
        const recordEncounter = this.db.prepare(`
          INSERT INTO elo_encounters (round, attacker_id, victim_id, kills) VALUES (?, ?, ?, 1)
          ON CONFLICT(round, attacker_id, victim_id) DO UPDATE SET kills = kills + 1
        `);
        const creditedVictims = new Set<number>();
        for (const { id, victimId } of credited) {
          recordEncounter.run(round, id, victimId);
          creditedVictims.add(victimId);
        }
        for (const id of victims) if (!creditedVictims.has(id)) recordEncounter.run(round, id, id);
      }
    }
    if (!closed) return;
    this.db.prepare(`
      WITH activity AS (
        SELECT user_id, SUM(played_ms) AS played_ms FROM strategy_rounds WHERE round = ? GROUP BY user_id
      ), participants AS (
        SELECT t.user_id, t.round_kills AS kills, t.round_deaths AS deaths, COALESCE(a.played_ms, 0) AS played_ms
        FROM tanks t LEFT JOIN activity a ON a.user_id = t.user_id WHERE t.joined_round = ?
      ), totals AS (
        SELECT COUNT(*) AS entrants, SUM(kills) AS kills
        FROM participants WHERE played_ms >= ${MIN_ROUND_PARTICIPATION_MS}
      )
      INSERT INTO round_results (round, user_id, kills, played_ms, deaths, kill_share)
      SELECT ?, p.user_id, p.kills, p.played_ms, CASE WHEN ? THEN p.deaths END,
        CASE WHEN ? AND p.played_ms >= ${MIN_ROUND_PARTICIPATION_MS} AND totals.entrants >= 2 AND totals.kills > 0
          THEN 1.0 * p.kills * totals.entrants / totals.kills END
      FROM participants p CROSS JOIN totals
    `).run(round, round, round, Number(hasFullRoundStats), Number(hasFullRoundStats));
    this.db.prepare(`
      UPDATE tanks AS t SET rounds = rounds + ${countedRound},
        finished_kills = finished_kills + CASE WHEN ${countedRound} THEN r.kills ELSE 0 END,
        round_kills = 0, round_deaths = 0
      FROM round_results r WHERE r.round = ? AND r.user_id = t.user_id
    `).run(round);
    if (hasFullEloStats) this.db.prepare(`
      WITH eligible AS (
        SELECT user_id FROM round_results WHERE round = ? AND played_ms >= ${MIN_ROUND_PARTICIPATION_MS}
      )
      DELETE FROM elo_encounters WHERE round = ? AND (attacker_id NOT IN eligible OR victim_id NOT IN eligible)
    `).run(round, round);
    if (!hasFullEloStats || !this.applyEloRound(round)) {
      this.db.prepare("DELETE FROM elo_encounters WHERE round = ?").run(round);
    }
  }

  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may have rolled back already. Preserve the original error.
      }
      throw error;
    }
  }

  close() { this.db.close(); }
}
