import "./styles.css";
import {
  BEACON_RULES, BOT_LIMITS, decodeDecision, DEFAULT_MAX_TANKS, DUEL_STALEMATE_MS, ELO_RULES, frameTime, MAP_RULES, MAX_CODE_LENGTH, MAX_TANK_NAME_LENGTH,
  MIN_ROUND_PARTICIPATION_MS, PHYSICS, RECENT_ROUND_LIMIT, RESPAWN_MS, ROUND_MS,
  type ArenaFrame, type ArenaMap, type AuthSession, type BotDiagnostics, type BotIssueKind, type EloScore, type KillEvent, type RecentScore, type Score,
  type ServerMessage, type SessionAccount, type StrategyComparison, type TankDetails,
} from "../shared/protocol.js";
import { installAdminPanel } from "./admin.js";
import { ArenaView } from "./arena-view.js";
import { example, guide } from "./bot-guide.js";

function byId<T extends HTMLElement = HTMLElement>(id: string) { return document.getElementById(id) as T; }
const canvas = byId<HTMLCanvasElement>("arena");
const view = new ArenaView(canvas);
const auth = byId<HTMLDialogElement>("auth");
const linkDialog = byId<HTMLDialogElement>("feishu-link-dialog");
const editor = byId<HTMLDialogElement>("editor");
const rules = byId<HTMLDialogElement>("rules");
const authButton = byId<HTMLButtonElement>("account-button");
const logout = byId<HTMLButtonElement>("logout");
const join = byId<HTMLButtonElement>("join");
const username = byId<HTMLInputElement>("username");
const password = byId<HTMLInputElement>("password");
const code = byId<HTMLTextAreaElement>("code");
const editorForm = byId<HTMLFormElement>("editor-form");
const editorClose = byId<HTMLButtonElement>("editor-close");
const wideEditor = window.matchMedia("(min-width: 1024px)");
const tankName = byId<HTMLInputElement>("tank-name");
const tankLabel = byId<HTMLSelectElement>("tank-label");
const saveCode = byId<HTMLButtonElement>("save-code");
const withdraw = byId<HTMLButtonElement>("withdraw");
const authSubmit = byId<HTMLButtonElement>("auth-submit");
const ranking = byId<HTMLTableSectionElement>("ranking");
const scoreboard = byId("scoreboard");
const rotationButton = byId<HTMLButtonElement>("ranking-rotation");
const killFeed = byId<HTMLOListElement>("kill-feed");
const historyPanel = byId("strategy-history");
const historyVersion = byId<HTMLSelectElement>("strategy-version");
const loadHistory = byId<HTMLButtonElement>("load-strategy-version");

let account: SessionAccount | null = null;
let feishuEnabled = false;
let feishuLink: AuthSession["feishuLink"] = null;
let mode: "login" | "register" = "login";
let ownTank: TankDetails["tank"] = null;
let ownScore: Score | null = null;
let scores: Score[] = [];
let recentScores: RecentScore[] = [];
let eloScores: EloScore[] = [];
const rankingModes = ["lifetime", "recent", "elo"] as const;
type RankingView = typeof rankingModes[number];
let rankingView: RankingView = "lifetime";
let rotationTimer: number | undefined;
let rotationPaused = false;
let rankingHovered = false;
let joinAfterLogin = false;
let guidePrompt = "";
let openingEditor = false;
let editorBaseline: { ownerId: number; code: string; tankName: string; label: string } | undefined;
let diagnostics: BotDiagnostics | null = null;
let readingDiagnostics = false;
let latestFrame: ArenaFrame | undefined;
let latestMapStage: number | undefined;
let resizeNotice: { label: string; until: number } | undefined;
let liveConnected = false;
let selectedTankId: number | undefined;
let inspectedTankId: number | undefined;
let strategyRequest = 0;
let readingStrategies = false;
let renderedKills = "";
let loadingVersion = false;
let historyRequest = 0;

const STRATEGY_REFRESH_MS = 5_000;
const STRATEGY_SAMPLE_MS = 3 * ROUND_MS;
const DIAGNOSTICS_REFRESH_MS = 3_000;
const RANKING_ROTATION_MS = 12_000;
const rankingNotes: Record<RankingView, { columns: number; empty: string; note: string }> = {
  lifetime: { columns: 5, empty: "还没有参赛坦克", note: "场均按已结算的参赛场次计算" },
  recent: { columns: 4, empty: "暂无完整结算的有效对局", note: `近 ${RECENT_ROUND_LIMIT} 场有效对局 · 100% 为同场均分` },
  elo: { columns: 4, empty: "等待首场有效交战结算", note: `试运行 · 初始 ${ELO_RULES.initialRating} 分 · 在场优先` },
};

code.maxLength = MAX_CODE_LENGTH;
tankName.maxLength = MAX_TANK_NAME_LENGTH;
byId("board-respawn").textContent = `${RESPAWN_MS / 1000} 秒复活`;
byId("board-bounces").textContent = `炮弹最多反弹 ${PHYSICS.shotBounces} 次`;
byId("rules-minutes").textContent = String(ROUND_MS / 60_000);
byId("rules-health").textContent = String(PHYSICS.hitPoints);
byId("rules-bounces").textContent = String(PHYSICS.shotBounces);
byId("rules-respawn").textContent = String(RESPAWN_MS / 1000);
byId("rules-stalemate").textContent = String(DUEL_STALEMATE_MS / 1000);
byId("rules-wall-warning").textContent = String(MAP_RULES.wallWarningMs / 1000);
byId("rules-shrink-rounds").textContent = String(MAP_RULES.shrinkAfterRounds);
byId("rules-stage-capacity").textContent = String(MAP_RULES.tanksPerStage);
byId("rules-min-participation").textContent = String(MIN_ROUND_PARTICIPATION_MS / 1000);
byId("rules-ranking-interval").textContent = String(RANKING_ROTATION_MS / 1000);
byId("rules-recent-limit").textContent = String(RECENT_ROUND_LIMIT);
byId("rules-elo-start").textContent = String(ELO_RULES.initialRating);
const beaconTimes = BEACON_RULES.spawnAtMs.map(ms => ms / 1000).join("、");
byId("rules-beacon").textContent = `试验玩法。至少 ${BEACON_RULES.minEntrants} 台坦克在场时，第 ${beaconTimes} 秒会尝试在全图随机刷新信标。刷新点会避开墙体、地图边缘和存活坦克，场上同时最多一枚。受伤时拾取恢复 ${BEACON_RULES.heal} 点血，满血时拾取清空装填冷却，拾取本身不计分。`;

function errorText(error: unknown) { return error instanceof Error ? error.message : "操作失败，请重试。"; }

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function request<T>(path: string, method = "GET", payload?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { method, credentials: "same-origin",
      ...(method === "GET" ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload ?? {}) }) });
  } catch { throw new Error("暂时无法连接竞技场，请重试。"); }
  const result = await response.json() as T & { error?: string };
  if (!response.ok) throw new RequestError(result.error ?? "操作失败，请重试。", response.status);
  return result;
}

function message(id: string, value: string) {
  const output = byId(id);
  output.textContent = value;
  if (id !== "notice") output.hidden = !value;
}

function average(score: Score | null | undefined) {
  return score?.rounds ? (score.finishedKills / score.rounds).toFixed(2) : "—";
}

function clockTime(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function text(id: string, value: string) {
  const node = byId(id);
  if (node.textContent !== value) node.textContent = value;
}

function paintDecision() {
  const tank = latestFrame?.tanks.find(tank => tank[0] === inspectedTankId);
  const decision = tank?.[6];
  let status = "";
  if (inspectedTankId === undefined) status = "点地图上的坦克或战绩榜里的玩家查看。";
  else if (!liveConnected || !latestFrame) status = "等待实时观战连接。";
  else if (!tank) status = "这台坦克目前不在场。";
  else if (!tank[4]) status = `复活倒计时 ${(tank[5] / 1000).toFixed(1)} 秒`;
  else if (!latestFrame.running) status = "等待对手入场，策略暂未运行。";
  else if (decision === undefined) status = "正在等待有效决策。";

  byId("decision-actions").hidden = !!status;
  if (!status && decision !== undefined) {
    const action = decodeDecision(decision);
    text("decision-move", ["倒车", "停止", "前进"][action.move + 1]);
    text("decision-turn", ["左转", "保持方向", "右转"][action.turn + 1]);
    text("decision-fire", action.fire ? "尝试开火" : "未请求");
    status = action.cooling ? "炮管冷却中" : "";
  }
  message("decision-status", status);
}

function paintStrategyComparison(comparison: StrategyComparison) {
  const versions = comparison.previous ? [comparison.current, comparison.previous] : [comparison.current];
  const tbody = byId<HTMLTableSectionElement>("strategy-rows");
  tbody.replaceChildren();
  for (const [index, version] of versions.entries()) {
    const row = tbody.insertRow();
    row.insertCell().textContent = `${index ? "上一版" : "当前版"} v${version.version}`;
    row.insertCell().textContent = String(version.kills);
    row.insertCell().textContent = clockTime(version.playedMs);
    row.insertCell().textContent = version.playedMs ? (version.kills * ROUND_MS / version.playedMs).toFixed(2) : "—";
  }
  byId("strategy-table").hidden = false;
  const smallSamples = versions.filter(version => version.playedMs < STRATEGY_SAMPLE_MS);
  message("strategy-stats-note", smallSamples.length
    ? `${smallSamples.map(version => `v${version.version}`).join("、")}实战不足 6 分钟，样本较少。` : "");
}

async function refreshStrategies(force = false) {
  const id = inspectedTankId;
  if (id === undefined || document.hidden || (readingStrategies && !force)) return;
  const current = ++strategyRequest;
  readingStrategies = true;
  try {
    const result = await request<StrategyComparison>(`/api/arena/tanks/${id}/strategies`);
    if (current === strategyRequest) paintStrategyComparison(result);
  } catch (error) {
    if (current !== strategyRequest) return;
    byId("strategy-table").hidden = true;
    message("strategy-stats-note", errorText(error));
  } finally {
    if (current === strategyRequest) readingStrategies = false;
  }
}

function syncTankInspection() {
  const own = account && (ownTank || scores.some(score => score.id === account?.id)) ? account.id : undefined;
  const id = selectedTankId ?? own;
  byId("inspect-own").hidden = own === undefined || id === own;
  const score = scores.find(score => score.id === id) ?? recentScores.find(score => score.id === id) ??
    eloScores.find(score => score.id === id) ?? (id === own ? ownScore : null);
  const name = id === undefined ? "" : score?.username ?? (id === own ? account?.username : undefined) ?? `坦克 #${id}`;
  message("inspected-name", score?.tankName ? `${name}（${score.tankName}）` : name);
  for (const button of ranking.querySelectorAll<HTMLButtonElement>("button[data-tank-id]")) {
    const selected = Number(button.dataset.tankId) === selectedTankId;
    button.setAttribute("aria-pressed", String(selected));
    button.closest("tr")?.classList.toggle("is-inspected", selected);
  }
  view.setInspection(selectedTankId);
  if (inspectedTankId === id) return;
  inspectedTankId = id;
  paintDecision();
  strategyRequest++;
  readingStrategies = false;
  byId("strategy-comparison").hidden = id === undefined;
  byId("strategy-table").hidden = true;
  message("strategy-stats-note", id === undefined ? "" : "正在读取策略表现…");
  void refreshStrategies();
}

function inspectTank(id?: number) {
  selectedTankId = selectedTankId === id ? undefined : id;
  syncTankInspection();
}

function paintDiagnostics() {
  const labels: Record<BotIssueKind, string> = {
    timeout: "单次决策超时", exception: "策略抛出异常",
    "invalid-action": "返回的动作格式无效", "load-error": "策略加载失败",
  };
  const active = !!(account && ownTank?.active);
  const issue = diagnostics?.lastIssue;
  const summary = diagnostics?.sampleCount
    ? `近 ${diagnostics.sampleCount} 次平均 ${diagnostics.averageMs.toFixed(2)} ms · 峰值 ${diagnostics.maxMs.toFixed(2)} ms · 预算 ${BOT_LIMITS.decisionMs} ms · 本场超时 ${diagnostics.roundTimeouts} 次`
    : "等待当前策略的决策样本。";
  for (const id of ["editor-diagnostics", "personal-diagnostics"]) {
    byId(id).hidden = !active;
    text(`${id}-summary`, active ? summary : "");
    const issueNode = byId(`${id}-issue`);
    issueNode.hidden = !active || !issue;
    text(`${id}-issue`, active && issue ? `最近异常 · ${labels[issue.kind]}${issue.message ? ` · ${issue.message}` : ""}` : "");
  }
}

async function refreshDiagnostics() {
  const user = account;
  const tank = ownTank;
  if (!user || !tank?.active || document.hidden || readingDiagnostics) return;
  readingDiagnostics = true;
  try {
    const result = await request<{ diagnostics: BotDiagnostics | null }>("/api/tank/diagnostics");
    if (account !== user || ownTank !== tank) return;
    diagnostics = result.diagnostics;
    paintDiagnostics();
  } catch (error) {
    if (error instanceof RequestError && error.status === 401) void checkCurrentSession();
  } finally { readingDiagnostics = false; }
}

function paintAccount() {
  authButton.hidden = !!account;
  logout.hidden = !account;
  byId("admin-button").hidden = !account || account.role === "player";
  if (!account || account.role === "player") byId<HTMLDialogElement>("admin").close();
  view.setPersonal(account?.id);
  const publicScore = scores.find(score => account?.id === score.id);
  const score = publicScore ?? ownScore;
  byId("personal-stats").hidden = !account;
  byId("my-kills").textContent = String(score?.totalKills ?? 0);
  byId("my-rounds").textContent = String(score?.rounds ?? 0);
  byId("my-average").textContent = average(score);
  const isActive = publicScore?.active ?? ownTank?.active;
  byId("personal-description").textContent = account
    ? `${account.username} · ${isActive ? "参赛中，退出登录也会继续参赛" : "尚未上场"}`
    : "提交 JavaScript 策略，离线后也能继续参赛。";
  join.textContent = ownTank ? "管理坦克" : "创建坦克";
  paintDiagnostics();
  syncTankInspection();
}

function setScores(items: Score[]) {
  scores = items;
  view.setScores(items);
  if (rankingView === "lifetime") paintRanking();
  paintAccount();
  paintKills(latestFrame?.kills);
}

function setRecentScores(items: RecentScore[]) {
  recentScores = items;
  if (rankingView !== "recent") return;
  paintRanking();
  syncTankInspection();
}

function setEloScores(items: EloScore[]) {
  eloScores = items;
  if (rankingView !== "elo") return;
  paintRanking();
  syncTankInspection();
}

function showRanking(current: RankingView) {
  rankingView = current;
  for (const mode of rankingModes) {
    byId(`${mode}-ranking`).setAttribute("aria-pressed", String(mode === current));
    byId(`${mode}-columns`).hidden = mode !== current;
  }
  text("score-foot", rankingNotes[current].note);
  paintRanking();
  syncTankInspection();
}

function canRotateRanking() {
  const focused = document.activeElement;
  return !rotationPaused && !rankingHovered && !document.hidden &&
    !(focused?.matches(":focus-visible") && scoreboard.contains(focused));
}

function syncRankingRotation(restart = false) {
  const enabled = canRotateRanking();
  if (!enabled || restart) {
    window.clearTimeout(rotationTimer);
    rotationTimer = undefined;
  }
  if (!enabled || rotationTimer !== undefined) return;
  rotationTimer = window.setTimeout(() => {
    rotationTimer = undefined;
    if (canRotateRanking()) {
      const next = (rankingModes.indexOf(rankingView) + 1) % rankingModes.length;
      showRanking(rankingModes[next]);
    }
    syncRankingRotation();
  }, RANKING_ROTATION_MS);
}

function paintRanking() {
  const items = { lifetime: scores, recent: recentScores, elo: eloScores }[rankingView];
  const focused = document.activeElement;
  const focusedTank = focused instanceof HTMLButtonElement && ranking.contains(focused) ? focused.dataset.tankId : undefined;
  ranking.replaceChildren();
  if (!items.length) {
    const cell = ranking.insertRow().insertCell();
    cell.colSpan = rankingNotes[rankingView].columns;
    cell.className = "no-scores";
    cell.textContent = rankingNotes[rankingView].empty;
  }
  for (const [index, item] of items.entries()) {
    const row = ranking.insertRow();
    row.dataset.userId = String(item.id);
    row.style.setProperty("--tank-color", item.color);
    row.classList.toggle("your-score", item.id === account?.id);
    const identity = row.insertCell();
    const name = document.createElement("button");
    name.className = "score-name";
    name.type = "button";
    name.dataset.tankId = String(item.id);
    name.setAttribute("aria-label", `查看 ${item.username} 的坦克决策`);
    row.addEventListener("click", () => inspectTank(item.id));
    const place = document.createElement("span");
    place.className = "score-place";
    place.textContent = String(index + 1).padStart(2, "0");
    const swatch = document.createElement("span");
    swatch.className = "tank-color";
    swatch.classList.toggle("offline", !item.active);
    swatch.title = item.active ? "在场" : "已退场";
    const usernameLabel = document.createElement("span");
    usernameLabel.className = "score-username";
    usernameLabel.textContent = item.username;
    usernameLabel.title = item.username;
    name.append(place, swatch, usernameLabel);
    identity.append(name);
    if (name.dataset.tankId === focusedTank) name.focus({ preventScroll: true });
    const values = "rating" in item ? [Math.round(item.rating), item.rounds, item.active ? "在场" : "休战"]
      : "kd" in item ? [item.kd.toFixed(2), item.killShare === null ? "—" : `${Math.round(item.killShare * 100)}%`, item.rounds]
      : [item.totalKills, item.roundKills, item.rounds, average(item)];
    for (const amount of values) {
      row.insertCell().textContent = String(amount);
    }
  }
}

function paintKills(kills: KillEvent[] = []) {
  const name = (id: number) => {
    const score = scores.find(row => row.id === id);
    return score && score.label !== "hidden" ? score.username : `坦克 #${id}`;
  };
  const rows = kills.map(([shot, attacker, victim, bounced]) => ({
    shot, attacker: name(attacker), victim: attacker === victim ? "" : name(victim), bounced,
  }));
  const signature = JSON.stringify(rows);
  if (renderedKills === signature) return;
  renderedKills = signature;
  killFeed.hidden = !rows.length;
  killFeed.replaceChildren(...rows.map(({ attacker, victim, bounced }) => {
    const row = document.createElement("li");
    const marker = document.createElement("span");
    marker.className = bounced ? "kill-feed-marker bounced" : "kill-feed-marker";
    marker.textContent = victim ? (bounced ? "反弹击杀 →" : "→") : (bounced ? "反弹自毁" : "自毁");
    const from = document.createElement("span");
    from.className = "kill-feed-name";
    from.textContent = attacker;
    row.append(from, marker);
    if (victim) {
      const target = document.createElement("span");
      target.className = "kill-feed-name";
      target.textContent = victim;
      row.append(target);
    }
    return row;
  }));
}

function setMap(map: ArenaMap) {
  const stage = map.stage ?? map.revision;
  if (latestMapStage !== undefined && latestMapStage !== stage) {
    resizeNotice = { label: stage < latestMapStage ? "地图已缩容" : "地图已扩容", until: performance.now() + 5000 };
  }
  latestMapStage = stage;
  byId("map-version").textContent = `地图 ${String(stage).padStart(2, "0")}`;
  view.setMap(map);
}

function setFrame(frame: ArenaFrame) {
  latestFrame = frame;
  byId("clock").textContent = clockTime(frame.elapsedMs);
  byId("round").textContent = `第 ${frame.round} 场`;
  const state = byId("match-state");
  state.textContent = frame.running ? "计时中" : frame.elapsedMs ? "已暂停" : frame.entrants ? "等待对手" : "等待入场";
  state.classList.toggle("running", frame.running);
  const progress = byId<HTMLProgressElement>("progress");
  progress.max = ROUND_MS;
  progress.value = frame.elapsedMs;
  byId("tank-count").textContent = `${frame.entrants} 辆在场`;
  const waiting = byId("empty");
  waiting.hidden = frame.running;
  waiting.textContent = frame.entrants === 1 ? "还需 1 辆坦克入场" : "两辆坦克在场后开始计时";
  const repositionNotice = frame.running && frame.repositionedAtMs !== undefined
    && frameTime(frame) - frame.repositionedAtMs < 5000;
  const notice = byId("duel-notice");
  notice.hidden = !repositionNotice;
  const text = repositionNotice ? "双方已重新布阵" : "";
  if (notice.textContent !== text) notice.textContent = text;
  const terrain = byId("terrain-notice");
  const terrainText = frame.wallChange
    ? frame.running ? `下一轮换墙 · ${Math.ceil(frame.wallChange.remainingMs / 1000)} 秒` : "换墙预告已暂停"
    : resizeNotice && performance.now() < resizeNotice.until ? resizeNotice.label : "";
  terrain.hidden = !terrainText;
  if (terrain.textContent !== terrainText) terrain.textContent = terrainText;
  const beacon = byId("beacon-notice");
  const beaconText = frame.beacon ? "信标可拾取"
    : frame.beaconPickup === "heal" ? `信标已拾取 · 恢复 ${BEACON_RULES.heal} 点血`
    : frame.beaconPickup === "reload" ? "信标已拾取 · 装填就绪" : "";
  beacon.hidden = !beaconText;
  if (beacon.textContent !== beaconText) beacon.textContent = beaconText;
  view.setFrame(frame);
  paintKills(frame.kills);
  paintDecision();
}

function connection(label: string, online: boolean) {
  liveConnected = online;
  const status = byId("connection");
  status.textContent = label;
  status.classList.toggle("online", online);
  if (!online) paintKills();
  paintDecision();
}

function connect() {
  const url = new URL("/live", window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const stream = new WebSocket(url);
  stream.onopen = () => {
    view.resetMotion();
    connection("实时观战", true);
    void checkCurrentSession();
  };
  stream.onmessage = event => {
    const state = JSON.parse(event.data as string) as ServerMessage;
    if (state.type === "map") setMap(state.map);
    if (state.type === "frame") setFrame(state);
    if (state.type === "scores") setScores(state.scores);
    if (state.type === "recent-scores") setRecentScores(state.scores);
    if (state.type === "elo-scores") setEloScores(state.scores);
    if (state.type === "player-deleted") void checkCurrentSession();
    if (state.type === "arena-reset") {
      latestMapStage = undefined;
      resizeNotice = undefined;
      view.resetMotion();
      refreshAdminRounds();
      void refreshStrategies(true);
      if (account) void loadTank().catch(() => {});
    }
  };
  stream.onclose = event => {
    connection(event.code === 1013 ? "观战席已满" : "正在重连", false);
    window.setTimeout(connect, event.code === 1013 ? 8_000 : 2_500);
  };
}

function chooseMode(next: typeof mode) {
  mode = next;
  byId("auth-title").textContent = mode === "login" ? "登录 TankAgent" : "注册账号";
  password.value = "";
  password.autocomplete = mode === "register" ? "new-password" : "current-password";
  byId("sign-in-tab").setAttribute("aria-pressed", String(mode === "login"));
  byId("sign-up-tab").setAttribute("aria-pressed", String(mode === "register"));
  authSubmit.textContent = mode === "login" ? "登录" : "注册并登录";
  message("auth-error", "");
}

function openAuth() {
  if (feishuLink) { openFeishuLink(); return; }
  chooseMode("login");
  const feishu = byId<HTMLAnchorElement>("feishu");
  feishu.classList.toggle("unavailable", !feishuEnabled);
  feishu.setAttribute("aria-disabled", String(!feishuEnabled));
  byId("feishu-note").textContent = feishuEnabled ? "仅限本组织飞书账号，授权后使用飞书姓名。" : "飞书登录等待部署配置。";
  if (!auth.open) auth.showModal();
  username.focus();
}

const linkUsername = byId<HTMLInputElement>("feishu-link-username");
const linkPassword = byId<HTMLInputElement>("feishu-link-password");
const linkSubmit = byId<HTMLButtonElement>("feishu-link-submit");
const linkCreate = byId<HTMLButtonElement>("feishu-link-create");

function openFeishuLink() {
  if (!feishuLink || linkDialog.open) return;
  auth.close();
  linkUsername.value = feishuLink.username;
  linkPassword.value = "";
  byId("feishu-link-retry").hidden = true;
  message("feishu-link-error", "");
  linkDialog.showModal();
  linkPassword.focus();
}

async function loadTank() {
  const user = account;
  const result = user ? await request<TankDetails>("/api/tank") : null;
  if (account !== user) return;
  updateOwnTank(result);
  for (const row of ranking.rows) row.classList.toggle("your-score", row.dataset.userId === String(account?.id));
}

function updateOwnTank(result: TankDetails | null) {
  if (!result?.tank?.active || result.tank.code !== ownTank?.code) diagnostics = null;
  ownTank = result?.tank ?? null;
  ownScore = result?.score ?? null;
  paintAccount();
  void refreshDiagnostics();
}

async function checkCurrentSession() {
  const previous = account;
  if (!previous) return;
  try {
    const state = await request<AuthSession>("/api/auth/session");
    if (account !== previous || state.account?.id === previous.id) return;
    account = state.account;
    feishuLink = state.feishuLink;
    editor.close();
    editorBaseline = undefined;
    diagnostics = null;
    paintDiagnostics();
    await loadTank();
    if (!account) message("notice", "登录已结束，你仍可继续观战。");
  } catch { /* A lost connection alone does not invalidate the session. */ }
}

function prepareEditor() {
  byId("editor-title").textContent = ownTank ? "管理我的坦克" : "创建我的坦克";
  withdraw.hidden = !ownTank?.active;
  saveCode.textContent = ownTank?.active ? "保存坦克" : "提交算法并入场";
}

function editorValues() { return { code: code.value, tankName: tankName.value, label: tankLabel.value }; }

function updateCodeCount() {
  text("code-count", `${code.value.length.toLocaleString("zh-CN")} / ${MAX_CODE_LENGTH.toLocaleString("zh-CN")}`);
}

function syncHistoryButtons() {
  loadHistory.disabled = !historyVersion.value || loadingVersion || saveCode.disabled;
}

async function refreshHistory() {
  const user = account;
  const turn = ++historyRequest;
  historyPanel.hidden = !user || !ownTank;
  historyVersion.disabled = true;
  historyVersion.replaceChildren(new Option("正在读取版本…", ""));
  syncHistoryButtons();
  if (historyPanel.hidden) return;
  try {
    const { versions } = await request<{ versions: number[] }>("/api/tank/versions");
    if (account !== user || turn !== historyRequest) return;
    historyVersion.replaceChildren(new Option(versions.length ? "选择已存档版本" : "暂无可恢复版本", ""),
      ...versions.map(version => new Option(`v${version}`, String(version))));
    historyVersion.disabled = !versions.length;
  } catch {
    if (account === user && turn === historyRequest) historyVersion.replaceChildren(new Option("暂时无法读取版本", ""));
  } finally { if (turn === historyRequest) syncHistoryButtons(); }
}

async function loadPreviousStrategy() {
  const user = account;
  const tank = ownTank;
  const version = historyVersion.value;
  const draft = code.value;
  if (!user || !version || loadingVersion || saveCode.disabled) return;
  if (draft !== editorBaseline?.code && !window.confirm("载入旧版将替换未保存的代码，继续载入？")) return;
  loadingVersion = true;
  syncHistoryButtons();
  message("editor-error", "");
  message("editor-status", "");
  try {
    const result = await request<{ code: string }>(`/api/tank/versions/${version}`);
    if (account !== user || ownTank !== tank || !editor.open || code.value !== draft || saveCode.disabled) return;
    code.value = result.code;
    updateCodeCount();
    code.focus({ preventScroll: true });
    message("editor-status", tank?.code === result.code ? `已载入 v${version}，代码与当前策略一致。`
      : `已载入 v${version}。保存后将作为新版本上场。`);
  } catch (error) {
    if (account === user && editor.open) message("editor-error", errorText(error));
  } finally {
    loadingVersion = false;
    syncHistoryButtons();
  }
}

function showEditor() {
  if (wideEditor.matches) editor.show();
  else editor.showModal();
  editorClose.textContent = wideEditor.matches ? "收起" : "关闭";
  join.setAttribute("aria-expanded", "true");
}

async function openEditor() {
  if (!account) { joinAfterLogin = true; openAuth(); return; }
  if (editor.open) { code.focus({ preventScroll: true }); return; }
  if (openingEditor) return;
  openingEditor = true;
  try {
    await loadTank();
    if (!account) return;
    prepareEditor();
    const draft = editorValues();
    if (editorBaseline?.ownerId !== account.id ||
        (draft.code === editorBaseline.code && draft.tankName === editorBaseline.tankName && draft.label === editorBaseline.label)) {
      tankName.value = ownTank?.tankName ?? "";
      tankLabel.value = ownTank?.label ?? "full";
      code.value = ownTank?.code ?? example;
      editorBaseline = { ownerId: account.id, ...editorValues() };
    }
    updateCodeCount();
    message("editor-error", "");
    message("editor-status", "");
    message("guide-status", "");
    showEditor();
    void refreshHistory();
    code.focus({ preventScroll: true });
  } catch (error) { message("notice", errorText(error)); }
  finally { openingEditor = false; }
}

wideEditor.addEventListener("change", () => {
  if (!editor.open) return;
  const focused = document.activeElement;
  editor.close();
  showEditor();
  if (focused instanceof HTMLElement && editor.contains(focused)) focused.focus({ preventScroll: true });
});
editor.addEventListener("close", () => {
  if (editor.open) return;
  join.setAttribute("aria-expanded", "false");
  if (account) join.focus({ preventScroll: true });
});
join.setAttribute("aria-expanded", "false");
window.setInterval(() => void refreshDiagnostics(), DIAGNOSTICS_REFRESH_MS);
document.addEventListener("visibilitychange", () => void refreshDiagnostics());

authButton.addEventListener("click", () => { joinAfterLogin = false; openAuth(); });
for (const mode of rankingModes) {
  byId(`${mode}-ranking`).addEventListener("click", () => {
    showRanking(mode);
    syncRankingRotation(true);
  });
}
rotationButton.addEventListener("click", () => {
  rotationPaused = !rotationPaused;
  rotationButton.textContent = rotationPaused ? "继续轮换" : "暂停轮换";
  syncRankingRotation(true);
});
scoreboard.addEventListener("pointerenter", event => {
  if (event.pointerType !== "mouse") return;
  rankingHovered = true;
  syncRankingRotation();
});
scoreboard.addEventListener("pointerleave", event => {
  if (event.pointerType !== "mouse") return;
  rankingHovered = false;
  syncRankingRotation();
});
for (const event of ["focusin", "focusout"]) {
  scoreboard.addEventListener(event, () => queueMicrotask(() => syncRankingRotation()));
}
document.addEventListener("visibilitychange", () => syncRankingRotation());
canvas.addEventListener("click", event => inspectTank(view.pickTank(event.clientX, event.clientY)));
byId("inspect-own").addEventListener("click", () => inspectTank(account?.id));
historyVersion.addEventListener("change", syncHistoryButtons);
loadHistory.addEventListener("click", () => void loadPreviousStrategy());
window.setInterval(() => void refreshStrategies(), STRATEGY_REFRESH_MS);
join.addEventListener("click", openEditor);
byId("sign-in-tab").addEventListener("click", () => chooseMode("login"));
byId("sign-up-tab").addEventListener("click", () => chooseMode("register"));
byId("feishu").addEventListener("click", event => { if (!feishuEnabled) event.preventDefault(); });
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-close]")) {
  button.addEventListener("click", () => byId<HTMLDialogElement>(button.dataset.close!).close());
}

const rulesSeenKey = "tankagent.rules.seen";
byId("rules-button").addEventListener("click", () => { if (!rules.open) rules.showModal(); });
rules.addEventListener("close", () => {
  try { localStorage.setItem(rulesSeenKey, "1"); } catch { /* A blocked store only affects repeat visits. */ }
});

function showRulesOnFirstVisit() {
  if (new URLSearchParams(location.search).has("login") || document.querySelector("dialog[open]")) return;
  try { if (localStorage.getItem(rulesSeenKey)) return; } catch { /* The current visit can still show the guide. */ }
  rules.showModal();
}

async function finishSignIn(next: SessionAccount, dialog: HTMLDialogElement) {
  account = next;
  feishuLink = null;
  password.value = "";
  linkPassword.value = "";
  dialog.close();
  await loadTank();
  if (joinAfterLogin) void openEditor();
  joinAfterLogin = false;
}

byId<HTMLFormElement>("auth-form").addEventListener("submit", async event => {
  event.preventDefault();
  message("auth-error", "");
  authSubmit.disabled = true;
  try {
    const result = await request<{ account: SessionAccount }>(`/api/auth/${mode}`, "POST", { username: username.value, password: password.value });
    await finishSignIn(result.account, auth);
  } catch (error) { message(auth.open ? "auth-error" : "notice", errorText(error)); }
  finally { authSubmit.disabled = false; }
});

async function completeFeishu(decision: "link" | "create") {
  if (linkSubmit.disabled || linkCreate.disabled) return;
  linkSubmit.disabled = linkCreate.disabled = true;
  message("feishu-link-error", "");
  byId("feishu-link-retry").hidden = true;
  try {
    const payload = decision === "link" ? { decision, password: linkPassword.value } : { decision };
    const result = await request<{ account: SessionAccount }>("/api/auth/feishu/complete", "POST", payload);
    await finishSignIn(result.account, linkDialog);
  } catch (error) {
    message(linkDialog.open ? "feishu-link-error" : "notice", errorText(error));
    if (error instanceof RequestError && error.status === 409) {
      feishuLink = null;
      byId("feishu-link-retry").hidden = false;
    }
    linkPassword.value = "";
  } finally { linkSubmit.disabled = linkCreate.disabled = false; }
}

byId<HTMLFormElement>("feishu-link-form").addEventListener("submit", event => {
  event.preventDefault();
  void completeFeishu("link");
});
linkCreate.addEventListener("click", () => { void completeFeishu("create"); });

logout.addEventListener("click", async () => {
  logout.disabled = true;
  try {
    await request("/api/auth/logout", "POST");
    const tankContinues = ownTank?.active;
    account = null;
    feishuLink = null;
    editor.close();
    editorBaseline = undefined;
    await loadTank();
    message("notice", tankContinues ? "已退出登录，你的坦克仍在赛场。" : "已退出登录，仍可继续观战。");
  } catch (error) { message("notice", errorText(error)); }
  finally { logout.disabled = false; }
});

byId("fill-example").addEventListener("click", () => { code.value = example; updateCodeCount(); code.focus(); });
code.addEventListener("input", updateCodeCount);

function replaceCodeRange(value: string, start: number, end: number, selectionMode: SelectionMode) {
  if (code.value.length + value.length - (end - start) > MAX_CODE_LENGTH) return false;
  code.setRangeText(value, start, end, selectionMode);
  updateCodeCount();
  return true;
}

code.addEventListener("keydown", event => {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === "Escape") { event.preventDefault(); editorClose.focus(); return; }
  if (event.key !== "Tab" && event.key !== "Enter") return;
  event.preventDefault();
  const { value, selectionStart: start, selectionEnd: end } = code;
  const lineStart = value.slice(0, start).lastIndexOf("\n") + 1;
  if (event.key === "Enter") {
    const indent = value.slice(lineStart, start).match(/^[ \t]*/)?.[0] ?? "";
    replaceCodeRange(`\n${indent}`, start, end, "end");
    return;
  }
  if (!event.shiftKey && start === end) { replaceCodeRange("  ", start, end, "end"); return; }
  const lastLine = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const nextLine = value.indexOf("\n", lastLine);
  const rangeEnd = nextLine < 0 ? value.length : nextLine;
  const original = value.slice(lineStart, rangeEnd);
  const replacement = original.split("\n").map(line => event.shiftKey ? line.replace(/^(?: {1,2}|\t)/, "") : `  ${line}`).join("\n");
  if (!replaceCodeRange(replacement, lineStart, rangeEnd, "select")) return;
  if (start === end) {
    const caret = Math.max(lineStart, start + replacement.length - original.length);
    code.setSelectionRange(caret, caret);
  }
});
editor.addEventListener("keydown", event => {
  if (event.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey ||
      (event.key.toLowerCase() !== "s" && event.key !== "Enter")) return;
  event.preventDefault();
  if (!saveCode.disabled) editorForm.requestSubmit(saveCode);
});

function paintGuide(maxTanks: number) {
  const sections = guide(maxTanks);
  guidePrompt = sections.map(({ title, lines, links = [] }) =>
    [title, ...lines, ...links.map(({ label, url }) => `${label} ${url}`)].join("\n")).join("\n\n");
  const content = byId("guide-content");
  content.replaceChildren();
  for (const { title, lines, links } of sections) {
    const section = document.createElement("section");
    const heading = document.createElement("h3");
    heading.textContent = title;
    section.append(heading);
    for (const line of lines) {
      const paragraph = document.createElement(line === example ? "pre" : "p");
      paragraph.textContent = line;
      section.append(paragraph);
    }
    if (links?.length) {
      const list = document.createElement("ul");
      list.className = "guide-source-links";
      for (const { label, url } of links) {
        const item = document.createElement("li");
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = label;
        item.append(link);
        list.append(item);
      }
      section.append(list);
    }
    content.append(section);
  }
}

byId("copy-guide").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(guidePrompt);
    message("guide-status", "完整提示词已复制。");
  } catch {
    message("guide-status", "无法访问剪贴板，可选中下方内容手动复制。");
  }
});

async function editTank(method: "PUT" | "DELETE") {
  const user = account;
  if (!user || saveCode.disabled) return;
  const draft = editorValues();
  saveCode.disabled = true;
  withdraw.disabled = true;
  syncHistoryButtons();
  message("editor-error", "");
  message("editor-status", "");
  try {
    const result = await request<TankDetails>("/api/tank", method, method === "PUT" ? draft : undefined);
    if (account !== user) return;
    if (method === "PUT") editorBaseline = { ownerId: user.id, ...draft };
    updateOwnTank(result);
    if (inspectedTankId === account?.id) void refreshStrategies(true);
    prepareEditor();
    if (editor.open) void refreshHistory();
    const status = method === "PUT" ? "策略已保存，坦克正在参赛。" : "坦克已退场，历史战绩已保存。";
    message(editor.open ? "editor-status" : "notice", status);
  } catch (error) { if (account === user) message(editor.open ? "editor-error" : "notice", errorText(error)); }
  finally { saveCode.disabled = false; withdraw.disabled = false; syncHistoryButtons(); }
}

editorForm.addEventListener("submit", event => { event.preventDefault(); void editTank("PUT"); });
withdraw.addEventListener("click", () => { void editTank("DELETE"); });

const fullscreen = byId<HTMLButtonElement>("fullscreen");
fullscreen.hidden = !document.fullscreenEnabled;
fullscreen.addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch { message("notice", "当前浏览器无法进入全屏。"); }
});
document.addEventListener("fullscreenchange", () => { fullscreen.textContent = document.fullscreenElement ? "退出全屏" : "全屏"; });

const refreshAdminRounds = installAdminPanel({ byId, request, message, errorText, currentAccount: () => account, updateTank: loadTank });

async function initialize() {
  paintGuide(DEFAULT_MAX_TANKS);
  showRulesOnFirstVisit();
  // Use the same feed for anonymous spectators and signed-in participants.
  try {
    const initial = await request<{ map: ArenaMap; frame: ArenaFrame; scores: Score[]; recentScores: RecentScore[];
      eloScores: EloScore[]; maxTanks: number }>("/api/arena");
    setMap(initial.map); setFrame(initial.frame); setScores(initial.scores);
    setRecentScores(initial.recentScores ?? []);
    setEloScores(initial.eloScores ?? []);
    if (Number.isInteger(initial.maxTanks) && initial.maxTanks !== DEFAULT_MAX_TANKS) paintGuide(initial.maxTanks);
  } catch { connection("正在连接", false); }
  syncRankingRotation();
  connect();
  try {
    const state = await request<AuthSession>("/api/auth/session");
    account = state.account;
    feishuEnabled = state.feishuEnabled;
    feishuLink = state.feishuLink;
    await loadTank();
    const query = new URLSearchParams(location.search).get("login");
    if (feishuLink) openFeishuLink();
    else if (query) {
      openAuth();
      const error = query === "tenant" ? "请使用指定组织的飞书账号。"
        : query === "profile" ? "未能从飞书获取你的姓名，请检查飞书资料或联系管理员。" : "飞书登录未完成，请重试。";
      message("auth-error", error);
    }
    if (query) history.replaceState(null, "", "/");
  } catch (error) { message("notice", errorText(error)); }
}

void initialize();
