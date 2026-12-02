import express, { type NextFunction, type Request, type Response } from "express";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  DECISION_INTERVAL_MS, DEFAULT_MAX_TANKS, MAX_CODE_LENGTH, MAX_DECISION_BATCH_MS, MAX_TANK_NAME_LENGTH,
  frameTime, OBSERVER_INTERVAL_MS, TANK_LABELS, type ServerMessage, type TankLabel,
} from "../shared/protocol.js";
import { Arena, STEP_MS } from "./arena.js";
import { installAuth } from "./auth.js";
import { Bots } from "./bots.js";
import { Store } from "./db.js";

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
let arena = new Arena(store.arenaState());
for (const tank of arena.save().tanks) if (!programs.has(tank.id)) arena.leave(tank.id);
for (const id of programs.keys()) arena.join(id);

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
app.use("/api", express.json({ limit: "58kb" }));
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

function sendScores() { broadcast({ type: "scores", scores: store.leaderboard() }); }

app.get("/api/health", (_req, res) => res.json({ ok: true, uptimeSeconds: Math.floor((Date.now() - healthySince) / 1000) }));
app.get("/api/arena", (_req, res) => res.json({ map: arena.map, frame: arena.frame(), scores: store.leaderboard(), maxTanks }));
app.get("/api/tank", (req, res) => {
  const user = account(req);
  if (!user) { res.status(401).json({ error: "请先登录。" }); return; }
  res.json({ tank: store.tankProfile(user.id), score: store.personalScore(user.id) });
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
  if (!arena.has(id) && arena.entrants >= maxTanks) { res.status(409).json({ error: "赛场的参赛名额已满。" }); return; }
  const code = submitted.trim();
  editing.add(id);
  try {
    const validationError = await bots.validate(code);
    if (validationError) { res.status(422).json({ error: validationError }); return; }
    if (account(req)?.id !== id) { res.status(401).json({ error: "登录已过期，请重新登录。" }); return; }
    if (!arena.has(id) && arena.entrants >= maxTanks) { res.status(409).json({ error: "赛场的参赛名额已满。" }); return; }
    const before = structuredClone(arena.save());
    try {
      store.transaction(() => {
        store.saveTank(id, { code, tankName, label: label as TankLabel });
        arena.join(id);
        arena.resetAction(id);
        store.saveArena(arena.save());
      });
    } catch (error) { arena = new Arena(before); throw error; }
    programs.set(id, { id, code });
    sendScores();
    res.json({ tank: store.tankProfile(id), score: store.personalScore(id) });
  } finally { editing.delete(id); }
});
function removeFromArena(id: number, change: () => boolean) {
  const before = structuredClone(arena.save());
  try {
    const changed = store.transaction(() => {
      if (!change()) return false;
      if (arena.has(id)) {
        arena.leave(id);
        store.saveArena(arena.save());
      }
      return true;
    });
    if (!changed) return false;
  } catch (error) { arena = new Arena(before); throw error; }
  programs.delete(id);
  sendScores();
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
    const change = arena.step();
    const joined = change.participants.filter(id => !marked.has(id));
    dirty ||= arena.running || arena.save().tanks.some(tank => !tank.hp);
    if (joined.length || change.victims.length || change.closed || change.repositioned) {
      store.transaction(() => {
        store.settle(change.playingRound, joined, change.credited, change.closed);
        store.saveArena(arena.save());
      });
      for (const id of joined) marked.add(id);
      if (change.closed) marked.clear();
      if (change.closed || change.credited.length) sendScores();
      if (change.mapChanged) broadcast({ type: "map", map: arena.map });
      dirty = false;
      lastCommit = now;
    }
  }
  if (dirty && now - lastCommit >= SAVE_INTERVAL_MS) {
    store.saveArena(arena.save());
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
  const lastReposition = decisionArena.lastReposition;
  const batch = [...programs.values()];
  try {
    const actions = await bots.decide(decisionArena.botWorld(), batch);
    if (arena !== decisionArena || lastReposition !== arena.lastReposition) return;
    for (const bot of batch) if (programs.get(bot.id) !== bot) actions.delete(bot.id);
    arena.setActions(performance.now() - startedAt <= MAX_DECISION_BATCH_MS ? actions : new Map());
  } catch { arena.setActions(new Map()); }
  finally { takingDecisions = false; }
}, DECISION_INTERVAL_MS);

let lastFrame = "";
let lastFrameTime: number | undefined;
const liveFeed = setInterval(() => {
  if (!sockets.clients.size) { lastFrame = ""; lastFrameTime = undefined; return; }
  const frame = arena.frame(lastFrameTime);
  const { shotEvents, ...snapshot } = frame;
  const signature = JSON.stringify(snapshot);
  if (signature !== lastFrame) {
    lastFrame = signature;
    lastFrameTime = frameTime(frame);
    sendData(shotEvents ? JSON.stringify(frame) : signature);
  }
}, OBSERVER_INTERVAL_MS);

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
  server.close(() => { store.saveArena(arena.save()); store.close(); });
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
