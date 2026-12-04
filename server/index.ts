import express, { type NextFunction, type Request, type Response } from "express";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  DECISION_INTERVAL_MS, DEFAULT_MAX_TANKS, MAX_CODE_LENGTH, MAX_DECISION_BATCH_MS, MAX_TANK_NAME_LENGTH,
  frameTime, OBSERVER_INTERVAL_MS, SPARRING_BOT_ID, TANK_LABELS, type ServerMessage, type TankLabel,
} from "../shared/protocol.js";
import { Arena, STEP_MS, type PersistedArena } from "./arena.js";
import { installAuth } from "./auth.js";
import { Bots } from "./bots.js";
import { Store, type StrategyTime } from "./db.js";
import { SPARRING_BOT_PROGRAM } from "./sparring-bot.js";

function setting(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} 必须在 ${min}–${max} 之间。`);
  return value;
}

const port = setting("PORT", 3180, 1, 65535);
const host = process.env.HOST ?? "127.0.0.1";
const publicUrl = new URL(process.env.PUBLIC_ORIGIN || `http://127.0.0.1:${port}`);
const origin = publicUrl.origin;
const socketOrigin = origin.replace(/^http/, "ws");
const maxTanks = setting("ARENA_MAX_TANKS", DEFAULT_MAX_TANKS, 2, 48);
const maxSpectators = setting("ARENA_MAX_SPECTATORS", 30, 1, 150);
const store = new Store(process.env.DATA_DIR || "data", process.env.FEISHU_OWNER_ID?.trim());
const bots = new Bots();
const programs = new Map(store.listPrograms().map(program => [program.id, program]));
const strategyVersion = (id: number) => programs.get(id)?.version;
const strategyTime = new Map<number, StrategyTime>();
let arena = new Arena(store.arenaState());
for (const tank of arena.save().tanks) if (!programs.has(tank.id)) arena.leave(tank.id);
for (const id of programs.keys()) arena.join(id);

function cleanArenaSnapshot(): PersistedArena {
  const snap = arena.save();
  const fromSparringBot = (entity: { ownerId: number }) => entity.ownerId === SPARRING_BOT_ID;
  if (!snap.tanks.some(t => t.id === SPARRING_BOT_ID) && !snap.shots.some(fromSparringBot)
    && !snap.lasers?.some(fromSparringBot) && !snap.mines?.some(fromSparringBot)) return snap;
  const shots = snap.shots.filter(shot => !fromSparringBot(shot));
  const activeScatterGroups = new Set(shots.map(shot => shot.scatterId));
  return {
    ...snap,
    tanks: snap.tanks.filter(t => t.id !== SPARRING_BOT_ID),
    shots,
    lasers: snap.lasers?.filter(laser => !fromSparringBot(laser)),
    mines: snap.mines?.filter(mine => !fromSparringBot(mine)),
    scatterHits: snap.scatterHits?.filter(([id]) => activeScatterGroups.has(id)),
  };
}

function syncSparringBot() {
  if (programs.size === 1) {
    if (!arena.has(SPARRING_BOT_ID)) arena.join(SPARRING_BOT_ID);
  } else if (arena.has(SPARRING_BOT_ID)) {
    arena.leave(SPARRING_BOT_ID);
    bots.clearDiagnostics(SPARRING_BOT_ID);
  }
}
syncSparringBot();

function saveProgress<T>(round: number, change: () => T) {
  const result = store.transaction(() => {
    if (strategyTime.size) store.recordStrategyTime(round, strategyTime.values());
    const result = change();
    store.saveArena(cleanArenaSnapshot());
    return result;
  });
  strategyTime.clear();
  return result;
}

const app = express();
app.disable("x-powered-by");
if (publicUrl.protocol === "https:") app.set("trust proxy", 1);
app.use((_req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'self'; connect-src 'self' ${socketOrigin}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`,
  });
  next();
});
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (["POST", "PUT", "DELETE"].includes(req.method)) {
    if ((req.headers.origin && req.headers.origin !== origin) || req.headers["sec-fetch-site"] === "cross-site") {
      res.status(403).json({ error: "请从竞技场页面提交操作。" }); return;
    }
    if (!req.is("application/json")) { res.status(415).json({ error: "请求需要使用 JSON。" }); return; }
  }
  next();
});
const parseStrategy = express.json({ limit: "160kb" });
const parseApi = express.json({ limit: "58kb" });
app.use("/api", (req, res, next) => {
  const parse = req.method === "PUT" && /^\/tank\/?$/i.test(req.path) ? parseStrategy : parseApi;
  parse(req, res, next);
});
const account = installAuth(app, store, origin, sendScores);
const editing = new Set<number>();
const healthySince = Date.now();
const server = createServer(app);
const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 });
const responsive = new WeakSet<WebSocket>();

function sendData(data: string, target?: WebSocket) {
  for (const client of target ? [target] : sockets.clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    if (client.bufferedAmount > 128 * 1024) client.terminate();
    else client.send(data);
  }
}

function broadcast(message: ServerMessage, target?: WebSocket) {
  if (target || sockets.clients.size) sendData(JSON.stringify(message), target);
}

function sendScores(includeSettled = true) {
  if (!sockets.clients.size) return;
  broadcast({ type: "scores", scores: store.leaderboard() });
  if (includeSettled) {
    broadcast({ type: "recent-scores", scores: store.recentLeaderboard() });
    broadcast({ type: "elo-scores", scores: store.eloLeaderboard() });
  }
}

app.get("/api/health", (_req, res) => res.json({ ok: true, uptimeSeconds: Math.floor((Date.now() - healthySince) / 1000) }));
app.get("/api/arena", (_req, res) => res.json({ map: arena.map, frame: arena.frame(), scores: store.leaderboard(),
  recentScores: store.recentLeaderboard(), eloScores: store.eloLeaderboard(), maxTanks }));
app.get("/api/arena/tanks/:id/strategies", (req, res) => {
  const id = positiveInteger(req.params.id);
  const comparison = id === undefined ? null : store.strategyComparison(id);
  if (!comparison) { res.status(404).json({ error: "暂无这个坦克的策略数据。" }); return; }
  res.json(comparison);
});
app.get("/api/tank", (req, res) => {
  const user = account(req);
  if (!user) { res.status(401).json({ error: "请先登录。" }); return; }
  res.json({ tank: store.tankProfile(user.id), score: store.personalScore(user.id) });
});
app.get("/api/tank/diagnostics", (req, res) => {
  const user = account(req);
  if (!user) { res.status(401).json({ error: "请先登录。" }); return; }
  const program = programs.get(user.id);
  const base = bots.diagnostics(program, arena.round);
  const combat = arena.has(user.id) ? arena.combatStats(user.id) : undefined;
  const diagnostics = base ? { ...base, ...(combat && { combat }) }
    : program && combat ? {
      version: program.version, sampleCount: 0, averageMs: 0, maxMs: 0, roundTimeouts: 0, lastIssue: null, combat,
    } : null;
  res.json({ diagnostics });
});
app.get("/api/tank/versions", (req, res) => {
  const user = account(req);
  if (!user) { res.status(401).json({ error: "请先登录。" }); return; }
  res.json({ versions: store.previousStrategyVersions(user.id) });
});
app.get("/api/tank/versions/:version", (req, res) => {
  const user = account(req);
  if (!user) { res.status(401).json({ error: "请先登录。" }); return; }
  const version = positiveInteger(req.params.version);
  const code = version === undefined ? undefined : store.previousStrategyCode(user.id, version);
  if (code === undefined) { res.status(404).json({ error: "这个策略版本暂无可恢复的源码。" }); return; }
  res.json({ code });
});
app.put("/api/tank", async (req, res) => {
  const user = account(req);
  if (!user) { res.status(401).json({ error: "请先登录。" }); return; }
  const submitted: unknown = req.body?.code;
  if (typeof submitted !== "string" || !submitted.trim() || submitted.length > MAX_CODE_LENGTH) {
    res.status(400).json({ error: `算法应为 1–${MAX_CODE_LENGTH} 个字符的 JavaScript。` }); return;
  }
  const id = user.id;
  const previousTank = store.tankProfile(id);
  const rawName: unknown = req.body?.tankName;
  const rawLabel: unknown = req.body?.label;
  const tankName = rawName === undefined ? previousTank?.tankName ?? "" : typeof rawName === "string" ? rawName.trim() : null;
  const label = rawLabel === undefined ? previousTank?.label ?? "full" : rawLabel;
  if (tankName === null || tankName.length > MAX_TANK_NAME_LENGTH || /[\p{Cc}\p{Cf}]/u.test(tankName)) {
    res.status(400).json({ error: `坦克名可留空，最长 ${MAX_TANK_NAME_LENGTH} 个字符，不能包含控制字符。` }); return;
  }
  if (typeof label !== "string" || !(TANK_LABELS as readonly string[]).includes(label)) {
    res.status(400).json({ error: "请选择有效的战场标签显示方式。" }); return;
  }
  if (editing.has(id)) { res.status(409).json({ error: "上一份算法正在提交。" }); return; }
  if (!programs.has(id) && programs.size >= maxTanks) { res.status(409).json({ error: "赛场的参赛名额已满。" }); return; }
  const code = submitted.trim();
  editing.add(id);
  try {
    const validationError = await bots.validate(code);
    if (validationError) { res.status(422).json({ error: validationError }); return; }
    if (account(req)?.id !== id) { res.status(401).json({ error: "登录已过期，请重新登录。" }); return; }
    if (!programs.has(id) && programs.size >= maxTanks) { res.status(409).json({ error: "赛场的参赛名额已满。" }); return; }
    const before = structuredClone(cleanArenaSnapshot());
    try {
      programs.set(id, { id, code, version: 1 });
      const version = saveProgress(arena.round, () => {
        const version = store.saveTank(id, { code, tankName, label: label as TankLabel });
        arena.join(id);
        arena.resetAction(id);
        if (previousTank?.code !== code) arena.resetCombat(id);
        programs.set(id, { id, code, version });
        syncSparringBot();
        return version;
      });
      programs.set(id, { id, code, version });
    } catch (error) {
      if (!previousTank?.active) programs.delete(id);
      arena = new Arena(before);
      syncSparringBot();
      throw error;
    }
    sendScores();
    sendFrame();
    res.json({ tank: store.tankProfile(id), score: store.personalScore(id) });
  } finally { editing.delete(id); }
});

function removeFromArena(id: number, change: () => boolean) {
  const before = structuredClone(cleanArenaSnapshot());
  try {
    const changed = saveProgress(arena.round, () => {
      if (!change()) return false;
      arena.leave(id);
      return true;
    });
    if (!changed) return false;
  } catch (error) { arena = new Arena(before); syncSparringBot(); throw error; }
  programs.delete(id);
  syncSparringBot();
  bots.clearDiagnostics(id);
  sendScores();
  sendFrame();
  return true;
}

app.delete("/api/tank", (req, res) => {
  const user = account(req);
  if (!user) { res.status(401).json({ error: "请先登录。" }); return; }
  const id = user.id;
  if (editing.has(id)) { res.status(409).json({ error: "算法正在提交，请稍后退场。" }); return; }
  if (store.tankProfile(id)?.active) removeFromArena(id, () => store.detachTank(id, false));
  res.json({ tank: store.tankProfile(id), score: store.personalScore(id) });
});

function positiveInteger(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

app.use("/api/admin", (req, res, next) => {
  const user = account(req);
  if (!user) { res.status(401).json({ error: "请先登录。" }); return; }
  if (user.role === "player") { res.status(403).json({ error: "需要管理员权限。" }); return; }
  res.locals.role = user.role;
  next();
});

const ADMIN_PAGE_SIZE = 25;
app.get("/api/admin/players", (req, res) => {
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  const players = store.adminPlayers(search, positiveInteger(req.query.after) ?? 0, ADMIN_PAGE_SIZE + 1);
  const hasMore = players.length > ADMIN_PAGE_SIZE;
  if (hasMore) players.pop();
  res.json({ players, next: hasMore ? players.at(-1)?.id : null });
});

app.put("/api/admin/players/:id/role", (req, res) => {
  if (res.locals.role !== "owner") { res.status(403).json({ error: "仅站点所有者可以分配管理员权限。" }); return; }
  const id = positiveInteger(req.params.id);
  if (!id || typeof req.body?.admin !== "boolean") { res.status(400).json({ error: "账号或权限参数无效。" }); return; }
  if (!store.setAdmin(id, req.body.admin)) { res.status(404).json({ error: "该账号不存在，或属于站点所有者。" }); return; }
  res.json({ ok: true });
});

app.delete("/api/admin/players/:id", (req, res) => {
  if (res.locals.role !== "owner") { res.status(403).json({ error: "仅站点所有者可以删除玩家。" }); return; }
  const id = positiveInteger(req.params.id);
  if (!id || !removeFromArena(id, () => store.deletePlayer(id))) {
    res.status(404).json({ error: "该玩家不存在，或是受保护的站点所有者。" }); return;
  }
  broadcast({ type: "player-deleted" });
  res.json({ ok: true });
});

app.delete("/api/admin/tanks/:id", (req, res) => {
  const id = positiveInteger(req.params.id);
  if (!id || !store.tankProfile(id)) { res.status(404).json({ error: "这台坦克已不存在。" }); return; }
  if (editing.has(id)) { res.status(409).json({ error: "算法正在提交，请稍后删除。" }); return; }
  removeFromArena(id, () => store.detachTank(id, true));
  res.json({ ok: true });
});

app.get("/api/admin/rounds", (req, res) => {
  const rounds = store.roundHistory(Math.min(positiveInteger(req.query.before) ?? arena.round, arena.round), ADMIN_PAGE_SIZE + 1);
  const hasMore = rounds.length > ADMIN_PAGE_SIZE;
  if (hasMore) rounds.pop();
  res.json({ rounds, next: hasMore ? rounds.at(-1)?.round : null });
});

app.delete("/api/admin/rounds/:round", (req, res) => {
  const round = positiveInteger(req.params.round);
  if (!round || round >= arena.round || !store.clearRound(round)) {
    res.status(404).json({ error: "这场比赛没有可清除的已结算战绩。" }); return;
  }
  sendScores();
  res.json({ ok: true });
});

app.post("/api/admin/arena/reset", (req, res) => {
  if (res.locals.role !== "owner") { res.status(403).json({ error: "仅站点所有者可以重置赛局。" }); return; }
  if (req.body?.confirm !== true) { res.status(400).json({ error: "请确认重置整个赛局。" }); return; }
  if (editing.size) { res.status(409).json({ error: "有坦克策略正在提交，请稍后重置赛局。" }); return; }

  const next = new Arena();
  for (const id of programs.keys()) next.join(id);
  store.resetRounds(next.save());
  bots.clearDiagnostics();
  arena = next;
  syncSparringBot();
  strategyTime.clear();
  bots.close();
  marked.clear();
  lastPulse = lastCommit = performance.now();
  remainder = 0;
  dirty = false;
  lastFrame = "";
  lastFrameTime = undefined;
  broadcast({ type: "arena-reset" });
  broadcast({ type: "map", map: arena.map });
  sendScores();
  sendFrame();
  res.json({ ok: true });
});

app.use("/api", (_req, res) => { res.status(404).json({ error: "接口不存在。" }); });
app.use(express.static(fileURLToPath(new URL("../web/", import.meta.url)), { etag: true }));
app.use((error: { status?: number; message?: string }, _req: Request, res: Response, _next: NextFunction) => {
  const status = error.status === 413 ? 413 : error.status === 400 ? 400 : 500;
  if (status === 500) console.error(`Request failed: ${error.message ?? "unknown error"}`);
  res.status(status).json({ error: status === 413 ? "请求内容超过大小限制。" : status === 400 ? "请求格式不正确。" : "服务暂时不可用。" });
});

server.on("upgrade", (request, socket, head) => {
  if (request.url !== "/live" || (request.headers.origin && request.headers.origin !== origin)) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
  }
  sockets.handleUpgrade(request, socket, head, ws => {
    if (sockets.clients.size > maxSpectators) { ws.close(1013, "spectator capacity"); return; }
    ws.on("error", () => ws.terminate());
    ws.on("pong", () => responsive.add(ws));
    ws.on("message", () => ws.close(1008, "read only"));
    responsive.add(ws);
    broadcast({ type: "map", map: arena.map }, ws);
    broadcast({ type: "scores", scores: store.leaderboard() }, ws);
    broadcast({ type: "recent-scores", scores: store.recentLeaderboard() }, ws);
    broadcast({ type: "elo-scores", scores: store.eloLeaderboard() }, ws);
    broadcast(arena.frame(), ws);
  });
});

const marked = new Set<number>();
const SAVE_INTERVAL_MS = 1_000;
let lastPulse = performance.now();
let remainder = 0;
let lastCommit = lastPulse;
let dirty = false;
const simulation = setInterval(() => {
  const now = performance.now();
  remainder += Math.min(now - lastPulse, 250);
  lastPulse = now;
  while (remainder >= STEP_MS) {
    remainder -= STEP_MS;
    const sparringMode = arena.has(SPARRING_BOT_ID);
    const change = arena.step(strategyVersion);
    if (!sparringMode) {
      for (const id of change.participants) {
        const active = strategyTime.get(id);
        if (active) active.playedMs += STEP_MS;
        else {
          const version = strategyVersion(id);
          if (version !== undefined) strategyTime.set(id, { id, version, playedMs: STEP_MS });
        }
      }
    }
    const joined = sparringMode ? [] : change.participants.filter(id => !marked.has(id));
    dirty ||= arena.running || arena.save().tanks.some(tank => !tank.hp && tank.id !== SPARRING_BOT_ID);
    if (joined.length || change.victims.length || change.closed || change.repositioned ||
        change.mapChanged || change.wallWarningChanged) {
      if (!sparringMode) {
        saveProgress(change.playingRound, () => {
          store.settle(change, joined);
        });
        for (const id of joined) marked.add(id);
      }
      if (change.closed) marked.clear();
      if (!sparringMode && (change.closed || change.credited.length)) sendScores(change.closed);
      if (change.mapChanged) broadcast({ type: "map", map: arena.map });
      if (change.mapChanged || change.wallWarningChanged) sendFrame();
      dirty = false;
      lastCommit = now;
    }
  }
  if (dirty && now - lastCommit >= SAVE_INTERVAL_MS) {
    saveProgress(arena.round, () => {});
    lastCommit = now;
    dirty = false;
  }
}, STEP_MS);

let takingDecisions = false;
const decisionLoop = setInterval(async () => {
  if (!arena.running || takingDecisions) return;
  takingDecisions = true;
  const startedAt = performance.now();
  const decisionArena = arena;
  const round = decisionArena.round;
  const map = decisionArena.map;
  const lastReposition = decisionArena.lastReposition;
  const batch = decisionArena.has(SPARRING_BOT_ID)
    ? [...programs.values(), SPARRING_BOT_PROGRAM]
    : [...programs.values()];
  try {
    const { actions, readings } = await bots.decide(decisionArena.botWorld(), batch);
    if (arena !== decisionArena || map !== arena.map || lastReposition !== arena.lastReposition) return;
    const onTime = performance.now() - startedAt <= MAX_DECISION_BATCH_MS;
    for (const bot of batch) {
      if (bot.id === SPARRING_BOT_ID) {
        if (!arena.has(SPARRING_BOT_ID)) actions.delete(SPARRING_BOT_ID);
        continue;
      }
      if (programs.get(bot.id) !== bot) { actions.delete(bot.id); continue; }
      const reading = readings.get(bot.id);
      if (reading && round === arena.round) bots.record(bot, round, reading);
    }
    arena.setActions(onTime ? actions : new Map());
  } catch { arena.setActions(new Map()); }
  finally { takingDecisions = false; }
}, DECISION_INTERVAL_MS);

let lastFrame = "";
let lastFrameTime: number | undefined;
function sendFrame() {
  if (!sockets.clients.size) { lastFrame = ""; lastFrameTime = undefined; return; }
  const frame = arena.frame(lastFrameTime);
  const { shotEvents, ...snapshot } = frame;
  const signature = JSON.stringify(snapshot);
  if (signature !== lastFrame) {
    lastFrame = signature;
    lastFrameTime = frameTime(frame);
    sendData(shotEvents ? JSON.stringify(frame) : signature);
  }
}
const liveFeed = setInterval(sendFrame, OBSERVER_INTERVAL_MS);

const heartbeat = setInterval(() => {
  for (const client of sockets.clients) {
    if (!responsive.has(client)) { client.terminate(); continue; }
    responsive.delete(client);
    client.ping();
  }
}, 20_000);

server.listen(port, host, () => console.log(`Tank Arena listening on ${host}:${port}`));

function stop() {
  clearInterval(simulation);
  clearInterval(decisionLoop);
  clearInterval(liveFeed);
  clearInterval(heartbeat);
  for (const client of sockets.clients) client.terminate();
  bots.close();
  server.close(() => { saveProgress(arena.round, () => {}); store.close(); });
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
