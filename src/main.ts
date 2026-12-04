import "./styles.css";
import {
  BEACON_RULES, BOT_LIMITS, decodeDecision, DEFAULT_MAX_TANKS, DUEL_STALEMATE_MS, ELO_RULES, frameTime, MAP_RULES, MAP_THEMES, MAX_CODE_LENGTH, MAX_TANK_NAME_LENGTH,
  MIN_ROUND_PARTICIPATION_MS, OBSERVER_INTERVAL_MS, OVERTIME_START_MS, PHYSICS, RECENT_ROUND_LIMIT, RESPAWN_MS, ROUND_MS, SPARRING_BOT_ID, SPARRING_BOT_NAME,
  WEAPON_NAMES, WEAPON_RULES,
  type ArenaFrame, type ArenaMap, type AuthSession, type BeaconBenefit, type BotDiagnostics, type BotIssueKind, type EloScore, type RecentScore,
  type Score, type ServerMessage, type SessionAccount, type StrategyComparison, type TankDetails,
} from "../shared/protocol.js";
import { installAdminPanel } from "./admin.js";
import { ArenaView } from "./arena-view.js";
import { BeaconPickups } from "./beacon-pickups.js";
import { example, guide } from "./bot-guide.js";
import { installCodeEditor, parseErrorLine } from "./code-editor.js";
import { SoundEngine } from "./sound.js";

function byId<T extends HTMLElement = HTMLElement>(id: string) { return document.getElementById(id) as T; }
const canvas = byId<HTMLCanvasElement>("arena");
const sound = new SoundEngine();
const view = new ArenaView(canvas, sound);
const arenaLayout = byId("arena-layout");
const matchPod = byId("match-pod");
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
const codeEditor = installCodeEditor(code, byId("code-gutter"), byId("code-highlight"));
const editorForm = byId<HTMLFormElement>("editor-form");
const editorClose = byId<HTMLButtonElement>("editor-close");
const editorWide = byId<HTMLButtonElement>("editor-wide");
const wideEditor = window.matchMedia("(min-width: 921px)");
const tankName = byId<HTMLInputElement>("tank-name");
const tankLabel = byId<HTMLSelectElement>("tank-label");
const saveCode = byId<HTMLButtonElement>("save-code");
const withdraw = byId<HTMLButtonElement>("withdraw");
const authSubmit = byId<HTMLButtonElement>("auth-submit");
const ranking = byId<HTMLTableSectionElement>("ranking");
const scoreboard = byId("scoreboard");
const rotationButton = byId<HTMLButtonElement>("ranking-rotation");
const eventLog = byId<HTMLOListElement>("event-log");
const commandDeck = byId("command-deck");
const deckSwitch = byId("deck-switch");
const soundToggle = byId<HTMLButtonElement>("sound-toggle");
const followCam = byId<HTMLButtonElement>("follow-cam");
const replayBar = byId("replay-bar");
const replayPlay = byId<HTMLButtonElement>("replay-play");
const replaySpeedBtn = byId<HTMLButtonElement>("replay-speed");
const replayScrub = byId<HTMLInputElement>("replay-scrub");
const historyPanel = byId("strategy-history");
const historyVersion = byId<HTMLSelectElement>("strategy-version");
const loadHistory = byId<HTMLButtonElement>("load-strategy-version");

// Light-dismiss fallback for <dialog closedby="any"> where closedBy is unsupported
if (!("closedBy" in HTMLDialogElement.prototype)) {
  const outside = (e: PointerEvent, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", e => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener("pointerup", e => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
  }
}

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
let validationErrorLine: number | undefined;
let latestFrame: ArenaFrame | undefined;
let liveMap: ArenaMap | undefined;
let liveFrame: ArenaFrame | undefined;
let latestMapStage: number | undefined;
let latestMapTheme: number | undefined;
let resizeNotice: { label: string; until: number } | undefined;
let liveConnected = false;
let selectedTankId: number | undefined;
let inspectedTankId: number | undefined;
let strategyRequest = 0;
let readingStrategies = false;
let loadingVersion = false;
let historyRequest = 0;

// Stage playback mode: live stream vs 18s instant kill replay
type StageMode = "live" | "replay";
let stageMode: StageMode = "live";
interface ReplayEntry { atMs: number; map: ArenaMap; frame: ArenaFrame }
const REPLAY_BUFFER_LIMIT = 185;
const replayBuffer: ReplayEntry[] = [];
const killMoments = new Map<number, number>();
let replayClip: ReplayEntry[] = [];
let replayIndex = 0;
let replayPlaying = true;
let replaySpeed: 0.5 | 1 = 0.5;
let replayTimer: number | undefined;
let currentStageMap: ArenaMap | undefined;
const supportsAccentColor = typeof CSS !== "undefined" && CSS.supports("accent-color", "auto");

// Live Battle Event Log state
const seenKills = new Set<string>();
const liveBeaconPickups = new BeaconPickups();
const beaconBenefitText: Record<BeaconBenefit, string> = {
  heal: "恢复 1 点装甲",
  shield: `${BEACON_RULES.shieldMs / 1000} 秒能量护盾`,
  overdrive: "狂暴超载",
  ricochet: "高能折射弹",
  reload: "装填就绪",
  ...WEAPON_NAMES,
};
let loggedRound = 0;
let loggedOvertimeRound = 0;
let loggedRepositionMs: number | undefined;

const STRATEGY_REFRESH_MS = 5_000;
const STRATEGY_SAMPLE_MS = 3 * ROUND_MS;
const DIAGNOSTICS_REFRESH_MS = 2_500;
const RANKING_ROTATION_MS = 12_000;
const rankingNotes: Record<RankingView, { columns: number; empty: string; note: string }> = {
  lifetime: { columns: 5, empty: "还没有参赛坦克", note: "场均按已结算的参赛场次计算" },
  recent: { columns: 4, empty: "暂无完整结算的有效对局", note: `近 ${RECENT_ROUND_LIMIT} 场有效对局 · 100% 为同场均分` },
  elo: { columns: 4, empty: "等待首场有效交战结算", note: `试运行 · 初始 ${ELO_RULES.initialRating} 分 · 在场优先` },
};

code.maxLength = MAX_CODE_LENGTH;
tankName.maxLength = MAX_TANK_NAME_LENGTH;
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
const multiBeaconTimes = BEACON_RULES.multiSpawnAtMs.map(ms => ms / 1000).join("、");
byId("rules-beacon").textContent = `按本轮开局或恢复运行时的参赛人数决定刷新方式。${BEACON_RULES.minEntrants} 到 ${BEACON_RULES.multiMinEntrants - 1} 台时，第 ${beaconTimes} 秒各刷新 1 枚信标，武器和增益交替投放，每枚保留 ${BEACON_RULES.lifetimeMs / 1000} 秒。`
  + `达到 ${BEACON_RULES.multiMinEntrants} 台时，第 ${multiBeaconTimes} 秒各开启一波。每波在地图左右两侧各投放 1 枚，分别是武器和随机增益，后落地的一枚晚 ${BEACON_RULES.multiStaggerMs / 1000} 秒。每枚保留 ${BEACON_RULES.multiLifetimeMs / 1000} 秒，两类信标共用每台坦克的 ${BEACON_RULES.multiPickupCooldownMs / 1000} 秒拾取冷却。`
  + `每枚信标提前 ${BEACON_RULES.previewMs / 1000} 秒预告落点。拾取武器信标会随机装配一种武器，开火时优先使用，耗尽后恢复普通炮弹。增益信标随机提供护盾整备、狂暴超载或高能折射。`
  + `散弹可用 ${WEAPON_RULES.scatter.ammo} 次，每次发射 3 颗近距弹丸，各最多反弹 ${WEAPON_RULES.scatter.maxBounces} 次，每轮齐射对同一目标最多造成 1 点伤害。`
  + `激光可用 ${WEAPON_RULES.laser.ammo} 次，按开火时的方向预警 ${WEAPON_RULES.laser.warningMs / 1000} 秒后发射，直射与反弹合计最多 ${WEAPON_RULES.laser.range} 单位，最多反弹 ${WEAPON_RULES.laser.maxBounces} 次。光束穿过坦克，沿途每辆敌车各受 ${WEAPON_RULES.laser.damage} 点伤害，同一束对每车只结算一次。`
  + `地雷可用 ${WEAPON_RULES.mine.ammo} 次，布设后 ${WEAPON_RULES.mine.armMs / 1000} 秒武装，最久保留到本场结束。每台车同时最多保留 1 枚，新雷会替换旧雷。布雷者阵亡后旧雷仍有效，退场或新墙盖住雷点时会清除。墙体遮挡引爆与爆炸伤害。`;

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
  if (id === "notice") byId("board-foot").hidden = !value;
  else output.hidden = !value;
}

function setEditorError(value: string) {
  message("editor-error", value);
  validationErrorLine = parseErrorLine(value);
  syncErrorHighlight();
}

function syncErrorHighlight() {
  const runtimeLine = diagnostics?.lastIssue?.line ?? parseErrorLine(diagnostics?.lastIssue?.message);
  codeEditor.setErrorLine(validationErrorLine ?? runtimeLine);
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

function tankDisplayName(id: number) {
  if (id === SPARRING_BOT_ID) return SPARRING_BOT_NAME;
  const score = scores.find(row => row.id === id);
  return score && score.label !== "hidden" ? score.username : (id === account?.id ? account.username : `坦克 #${id}`);
}

function appendBattleEvent(
  timeMs: number,
  content: string,
  kind: "ev-kill" | "ev-bounce" | "ev-beacon" | "ev-terrain",
  replayShotId?: number,
) {
  const placeholder = eventLog.querySelector(".event-empty");
  if (placeholder) placeholder.remove();
  const item = document.createElement("li");
  item.className = replayShotId !== undefined ? `${kind} is-replayable` : kind;
  const stamp = document.createElement("span");
  stamp.className = "event-time";
  stamp.textContent = clockTime(timeMs);
  const body = document.createElement("span");
  body.className = "event-body";
  body.textContent = content;
  body.title = replayShotId !== undefined ? `${content}（点击慢镜回放）` : content;
  item.append(stamp, body);
  if (replayShotId !== undefined) {
    item.dataset.shotId = String(replayShotId);
    const pill = document.createElement("span");
    pill.className = "event-replay-pill icon-start";
    pill.textContent = "回放";
    item.append(pill);
    item.addEventListener("click", () => startKillReplay(replayShotId));
  }
  eventLog.prepend(item);
  while (eventLog.children.length > 24) eventLog.lastElementChild?.remove();
}

function ingestLiveFeedEvents(frame: ArenaFrame) {
  if (loggedRound !== frame.round) {
    const themeName = latestMapTheme !== undefined ? MAP_THEMES[((latestMapTheme % MAP_THEMES.length) + MAP_THEMES.length) % MAP_THEMES.length] : "对称竞技场";
    appendBattleEvent(frame.elapsedMs, `第 ${frame.round} 场开启 · ${themeName}`, "ev-terrain");
    loggedRound = frame.round;
  }
  if (frame.running && frame.elapsedMs >= OVERTIME_START_MS && loggedOvertimeRound !== frame.round) {
    loggedOvertimeRound = frame.round;
    appendBattleEvent(frame.elapsedMs, "进入最后 20 秒决胜时刻 · 装填 +25%", "ev-bounce");
  }
  const pickups = liveBeaconPickups.update(frame);
  if (pickups) {
    for (const { benefit, pickerId } of pickups) {
      const picker = pickerId !== undefined ? tankDisplayName(pickerId) : "战车";
      appendBattleEvent(frame.elapsedMs, `${picker} 夺取信标 · ${beaconBenefitText[benefit]}`, "ev-beacon");
    }
  }
  if (frame.repositionedAtMs !== undefined && loggedRepositionMs !== frame.repositionedAtMs) {
    loggedRepositionMs = frame.repositionedAtMs;
    appendBattleEvent(frame.elapsedMs, "僵局保护 · 双方重新布阵", "ev-terrain");
  }
  for (const [shotId, attacker, victim, bounced, streak = 0, endedStreak = 0, bounty = 0, weapon] of [...(frame.kills ?? [])].reverse()) {
    const key = `${shotId}:${victim}`;
    if (seenKills.has(key)) continue;
    seenKills.add(key);
    if (seenKills.size > 300) {
      const oldest = seenKills.values().next().value;
      if (oldest !== undefined) seenKills.delete(oldest);
    }
    const aName = tankDisplayName(attacker);
    const weaponMethod = weapon ? `${WEAPON_NAMES[weapon]}${bounced ? "反弹" : ""}` : "";
    if (attacker === victim) {
      appendBattleEvent(frame.elapsedMs, `${aName} ${weaponMethod || "反弹"}自毁`, "ev-terrain", shotId);
    } else {
      const vName = tankDisplayName(victim);
      const via = weaponMethod ? `${weaponMethod}击毁` : bounced ? "折射击毁" : "击毁";
      const extra = bounty > 0
        ? ` · 终结悬赏 +${bounty}`
        : streak >= 3 ? ` · ${streak} 连杀` : endedStreak >= 3 ? ` · 终结 ${endedStreak} 连杀` : "";
      appendBattleEvent(frame.elapsedMs, `${aName} ${via} → ${vName}${extra}`, bounced ? "ev-bounce" : "ev-kill", shotId);
    }
  }
}

function paintDecision() {
  const tank = latestFrame?.tanks.find(tank => tank[0] === inspectedTankId);
  const decision = tank?.[6];
  const flags = tank?.[8] ?? 0;
  const buffsNode = byId("inspected-buffs");
  buffsNode.replaceChildren();

  if (tank && tank[4] > 0) {
    const chips: [string, string][] = [];
    if (tank[4] > PHYSICS.hitPoints) chips.push(["护盾", "buff-chip buff-shield"]);
    if (flags & 1) chips.push(["超载", "buff-chip buff-overdrive"]);
    if (flags & 2) chips.push(["折射", "buff-chip buff-ricochet"]);
    const carrier = latestFrame?.weaponCarriers?.find(([id]) => id === tank[0]);
    if (carrier) {
      const [, weapon, ammo] = carrier;
      chips.push([`${WEAPON_NAMES[weapon]} ×${ammo ?? 1}`, `buff-chip buff-weapon buff-${weapon}`]);
    }
    const streak = flags >> 2;
    if (streak >= 2) chips.push([`${streak}连杀`, "buff-chip buff-streak"]);
    for (const [label, cls] of chips) {
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = label;
      buffsNode.append(span);
    }
    buffsNode.hidden = !chips.length;
  } else {
    buffsNode.hidden = true;
  }

  let status = "";
  if (inspectedTankId === undefined) status = "等待参赛坦克入场…";
  else if (!liveConnected || !latestFrame) status = "等待实时观战连接…";
  else if (!tank) status = "这台坦克目前不在场。";
  else if (!tank[4]) status = `复活倒计时 ${(tank[5] / 1000).toFixed(1)} 秒`;
  else if (!latestFrame.running) status = "等待对手入场，策略暂未运行。";
  else if (decision === undefined) status = "正在等待有效决策…";

  byId("decision-actions").hidden = !!status;
  if (!status && decision !== undefined) {
    const action = decodeDecision(decision);
    text("decision-move", ["倒车", "驻停", "前进"][action.move + 1]);
    text("decision-turn", ["左转", "直行", "右转"][action.turn + 1]);
    text("decision-fire", action.fire ? (action.cooling ? "装填待射" : "开火") : (action.cooling ? "装填冷却" : "待命"));
    byId("tile-move").classList.toggle("is-active", action.move !== 0);
    byId("tile-turn").classList.toggle("is-active", action.turn !== 0);
    byId("tile-fire").classList.toggle("is-firing", action.fire && !action.cooling);
    byId("tile-fire").classList.toggle("is-active", action.fire && action.cooling);
  }
  message("decision-status", status);
}

function paintStrategyComparison(comparison: StrategyComparison) {
  const versions = comparison.previous ? [comparison.current, comparison.previous] : [comparison.current];
  const tbody = byId<HTMLTableSectionElement>("strategy-rows");
  tbody.replaceChildren();
  const rate = (v: StrategyComparison["current"]) => v.playedMs ? (v.kills * ROUND_MS / v.playedMs) : null;
  const curRate = rate(comparison.current);
  const prevRate = comparison.previous ? rate(comparison.previous) : null;

  for (const [index, version] of versions.entries()) {
    const row = tbody.insertRow();
    row.insertCell().textContent = `${index ? "上一版" : "当前版"} v${version.version}`;
    row.insertCell().textContent = String(version.kills);
    row.insertCell().textContent = clockTime(version.playedMs);
    const rateCell = row.insertCell();
    const r = rate(version);
    rateCell.textContent = r !== null ? r.toFixed(2) : "—";
    if (index === 0 && curRate !== null && prevRate !== null && Math.abs(curRate - prevRate) >= 0.05) {
      const badge = document.createElement("span");
      const diff = curRate - prevRate;
      badge.className = diff >= 0 ? "delta-up" : "delta-down";
      badge.textContent = `${diff >= 0 ? "▲" : "▼"}${Math.abs(diff).toFixed(1)}`;
      rateCell.append(badge);
    }
  }
  byId("strategy-table").hidden = false;
  const smallSamples = versions.filter(version => version.playedMs < STRATEGY_SAMPLE_MS);
  message("strategy-stats-note", smallSamples.length
    ? `${smallSamples.map(version => `v${version.version}`).join("、")}实战不足 6 分钟，样本较少。` : "");
}

async function refreshStrategies(force = false) {
  const id = inspectedTankId;
  if (id === undefined || id === SPARRING_BOT_ID || document.hidden || (readingStrategies && !force)) return;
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

function selectMobileDeck(target: "personal" | "inspector" | "feed") {
  commandDeck.dataset.mobileDeck = target;
  for (const btn of deckSwitch.querySelectorAll<HTMLButtonElement>("button[data-deck]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.deck === target));
  }
}

function syncTankInspection() {
  const own = account && (ownTank || scores.some(score => score.id === account?.id)) ? account.id : undefined;
  const leader = scores.find(s => s.active)?.id ?? scores[0]?.id;
  const id = selectedTankId ?? own ?? leader;
  byId("inspect-own").hidden = own === undefined || id === own;

  const modeTag = byId("inspect-mode-tag");
  modeTag.textContent = selectedTankId !== undefined ? "锁定" : own !== undefined && id === own ? "我的" : "自动";
  modeTag.classList.toggle("is-live", selectedTankId !== undefined);

  const score = scores.find(score => score.id === id) ?? recentScores.find(score => score.id === id) ??
    eloScores.find(score => score.id === id) ?? (id === own ? ownScore : null);
  const name = id === undefined ? "" : id === SPARRING_BOT_ID ? SPARRING_BOT_NAME
    : score?.username ?? (id === own ? account?.username : undefined) ?? `坦克 #${id}`;
  message("inspected-name", score?.tankName ? `${name}（${score.tankName}）` : name);
  for (const button of ranking.querySelectorAll<HTMLButtonElement>("button[data-tank-id]")) {
    const selected = Number(button.dataset.tankId) === selectedTankId;
    button.setAttribute("aria-pressed", String(selected));
    button.closest("tr")?.classList.toggle("is-inspected", selected);
  }
  view.setInspection(selectedTankId);
  if (inspectedTankId === id) {
    paintDecision();
    return;
  }
  inspectedTankId = id;
  paintDecision();
  strategyRequest++;
  readingStrategies = false;
  byId("strategy-comparison").hidden = id === undefined || id === SPARRING_BOT_ID;
  byId("strategy-table").hidden = true;
  message("strategy-stats-note", id === undefined || id === SPARRING_BOT_ID ? "" : "正在读取策略表现…");
  void refreshStrategies();
}

function inspectTank(id?: number) {
  selectedTankId = selectedTankId === id ? undefined : id;
  syncTankInspection();
  if (selectedTankId !== undefined && window.innerWidth <= 760) {
    selectMobileDeck("inspector");
  }
}

function paintDiagnostics() {
  const labels: Record<BotIssueKind, string> = {
    timeout: "单次决策超时", exception: "策略抛出异常",
    "invalid-action": "返回的动作格式无效", "load-error": "策略加载失败",
  };
  const active = !!(account && ownTank?.active);
  const issue = diagnostics?.lastIssue;
  const summary = diagnostics?.sampleCount
    ? `平均 ${diagnostics.averageMs.toFixed(2)} ms · 峰值 ${diagnostics.maxMs.toFixed(2)} / ${BOT_LIMITS.decisionMs} ms · 超时 ${diagnostics.roundTimeouts}`
    : "等待当前策略的决策样本…";

  const combat = diagnostics?.combat;
  const hitRate = combat && combat.shotsFired > 0 ? `${Math.round((combat.shotsHit / combat.shotsFired) * 100)}%` : "—";
  const combatText = combat
    ? `本场开火 ${combat.shotsFired} · 命中 ${combat.shotsHit}（${hitRate}）· 折射击杀 ${combat.bounceKills} · 夺标 ${combat.beacons}`
    : "";

  const meter = byId("diag-meter-fill");
  const pct = diagnostics?.sampleCount ? Math.min(100, Math.round((diagnostics.maxMs / BOT_LIMITS.decisionMs) * 100)) : 0;
  meter.style.setProperty("--budget-pct", `${pct}%`);
  meter.classList.toggle("is-warn", pct >= 62 && pct < 88);
  meter.classList.toggle("is-hot", pct >= 88);

  for (const id of ["editor-diagnostics", "personal-diagnostics"]) {
    byId(id).hidden = !active;
    text(`${id}-summary`, active ? summary : "");
    const issueNode = byId(`${id}-issue`);
    issueNode.hidden = !active || !issue;
    text(`${id}-issue`, active && issue ? `异常定位 · ${labels[issue.kind]}${issue.message ? ` · ${issue.message}` : ""}` : "");
  }
  for (const id of ["editor-combat-summary", "personal-combat-summary"]) {
    const node = byId(id);
    node.hidden = !active || !combatText;
    text(id, active ? combatText : "");
  }
  syncErrorHighlight();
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
  const pBadge = byId("personal-badge");
  pBadge.textContent = !account ? "未登录" : isActive ? "作战中" : "休战";
  pBadge.classList.toggle("is-live", !!(account && isActive));
  const desc = byId("personal-description");
  desc.hidden = !!account;
  desc.textContent = "提交 JS 策略后全天候自动参战。";
  join.textContent = ownTank ? "编辑策略" : "创建坦克";
  paintDiagnostics();
  syncTankInspection();
}

function setScores(items: Score[]) {
  scores = items;
  view.setScores(items);
  if (rankingView === "lifetime") paintRanking();
  paintAccount();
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
    return;
  }

  // Compute relative dominance bar width across rows
  const metricOf = (item: typeof items[number]) =>
    "rating" in item ? Math.max(1, item.rating - ELO_RULES.minimumRating)
    : "kd" in item ? Math.max(0.05, item.killShare ?? item.kd)
    : Math.max(1, item.totalKills);
  const peakMetric = Math.max(...items.map(metricOf), 1);

  for (const [index, item] of items.entries()) {
    const row = ranking.insertRow();
    row.dataset.userId = String(item.id);
    row.style.setProperty("--tank-color", item.color);
    row.style.setProperty("--bar-pct", `${Math.round((metricOf(item) / peakMetric) * 100)}%`);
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

function updateBoardHeader(frame?: ArenaFrame) {
  const map = currentStageMap;
  const stage = map ? (map.stage ?? map.revision) : 1;
  const themeName = map?.theme !== undefined
    ? MAP_THEMES[((map.theme % MAP_THEMES.length) + MAP_THEMES.length) % MAP_THEMES.length]
    : "实时赛场";
  const suffix = stageMode === "replay" ? " · 击杀回放" : "";
  text("board-title", `${themeName}${suffix}`);

  if (!frame) return;
  const isSparring = stageMode === "live" && frame.tanks.some(t => t[0] === SPARRING_BOT_ID);
  const stagePrefix = stage > 1 ? `${stage} 档 · ` : "";
  text("arena-meta", isSparring ? "单人陪练 · 不计榜" : `${stagePrefix}${frame.entrants} 辆在场`);
}

function applyStageMap(map: ArenaMap, isLiveSource = false) {
  const stage = map.stage ?? map.revision;
  if (isLiveSource) {
    if (latestMapStage !== undefined && latestMapStage !== stage) {
      resizeNotice = { label: stage < latestMapStage ? "地图已缩容" : "地图已扩容", until: performance.now() + 4500 };
    }
    latestMapStage = stage;
    latestMapTheme = map.theme;
  }
  currentStageMap = map;
  updateBoardHeader(latestFrame);
  view.setMap(map);
}

function setMap(map: ArenaMap) {
  liveMap = map;
  if (stageMode === "live") applyStageMap(map, true);
}

function applyStageFrame(frame: ArenaFrame) {
  latestFrame = frame;
  const inOvertime = frame.running && frame.elapsedMs >= OVERTIME_START_MS;
  matchPod.classList.toggle("is-overtime", inOvertime);

  byId("clock").textContent = clockTime(frame.elapsedMs);
  byId("round").textContent = `第 ${frame.round} 场`;
  const isSparring = stageMode === "live" && frame.tanks.some(t => t[0] === SPARRING_BOT_ID);

  const state = byId("match-state");
  state.textContent = stageMode === "replay" ? "回放中"
    : inOvertime ? "决胜时刻"
    : isSparring && frame.running ? "陪练中"
    : frame.running ? "交战中"
    : frame.elapsedMs ? "已暂停" : frame.entrants ? "等待对手" : "等待入场";
  state.classList.toggle("running", frame.running);

  const progress = byId<HTMLProgressElement>("progress");
  progress.max = ROUND_MS;
  progress.value = frame.elapsedMs;
  updateBoardHeader(frame);

  const waiting = byId("empty");
  waiting.hidden = frame.running || stageMode !== "live";
  waiting.textContent = frame.entrants === 1 ? "还需 1 辆坦克入场即可开赛" : "两辆坦克在场后开始计时";

  const repositionNotice = frame.running && frame.repositionedAtMs !== undefined
    && frameTime(frame) - frame.repositionedAtMs < 4500;
  const stageNotice = byId("stage-notice");
  const hudText = repositionNotice ? "双方已重新布阵"
    : (stageMode === "live" && resizeNotice && performance.now() < resizeNotice.until ? resizeNotice.label : "");
  stageNotice.hidden = !hudText;
  if (hudText && stageNotice.textContent !== hudText) stageNotice.textContent = hudText;

  view.setFrame(frame);
  paintDecision();
}

function setFrame(frame: ArenaFrame) {
  const now = performance.now();
  liveFrame = frame;
  if (liveMap) {
    replayBuffer.push({ atMs: now, map: liveMap, frame });
    if (replayBuffer.length > REPLAY_BUFFER_LIMIT) replayBuffer.shift();
  }
  for (const [shotId] of frame.kills ?? []) {
    if (!killMoments.has(shotId)) {
      killMoments.set(shotId, now);
      if (killMoments.size > 60) {
        const first = killMoments.keys().next().value;
        if (first !== undefined) killMoments.delete(first);
      }
    }
  }
  ingestLiveFeedEvents(frame);
  if (stageMode === "live") applyStageFrame(frame);
}

function syncRangeProgress(input: HTMLInputElement) {
  if (supportsAccentColor) return;
  const max = Number(input.max) || 100;
  const val = Number(input.value) || 0;
  input.style.setProperty("--progress", `${Math.round((val / Math.max(1, max)) * 100)}%`);
}

function updateReplayHud() {
  const total = Math.max(1, replayClip.length - 1);
  replayScrub.max = String(total);
  replayScrub.value = String(replayIndex);
  syncRangeProgress(replayScrub);
  const firstAt = replayClip[0]?.atMs ?? 0;
  const curAt = replayClip[replayIndex]?.atMs ?? firstAt;
  const endAt = replayClip[total]?.atMs ?? firstAt;
  text("replay-time", `${((curAt - firstAt) / 1000).toFixed(1)}s / ${((endAt - firstAt) / 1000).toFixed(1)}s`);
  replayPlay.textContent = replayPlaying ? "暂停" : (replayIndex >= total ? "重播" : "播放");
  replaySpeedBtn.setAttribute("aria-pressed", String(replaySpeed === 0.5));
  replaySpeedBtn.textContent = replaySpeed === 0.5 ? "0.5x" : "1x";
}

function scheduleReplayTick() {
  window.clearTimeout(replayTimer);
  if (stageMode !== "replay" || !replayPlaying) return;
  const delay = Math.round(OBSERVER_INTERVAL_MS / replaySpeed);
  replayTimer = window.setTimeout(() => {
    if (stageMode !== "replay" || !replayPlaying) return;
    if (replayIndex + 1 < replayClip.length) {
      replayIndex++;
      const step = replayClip[replayIndex];
      applyStageMap(step.map, false);
      applyStageFrame(step.frame);
      updateReplayHud();
      scheduleReplayTick();
    } else {
      replayPlaying = false;
      view.setPlaybackRate(0);
      updateReplayHud();
    }
  }, delay);
}

function startKillReplay(shotId: number) {
  let moment = killMoments.get(shotId);
  if (moment === undefined) {
    const hit = replayBuffer.find(entry => entry.frame.kills?.some(k => k[0] === shotId));
    moment = hit?.atMs;
  }
  if (moment === undefined) {
    message("notice", "该击杀已超出最近 18 秒回放缓存。");
    return;
  }
  const clip = replayBuffer.filter(entry => entry.atMs >= moment! - 4_200 && entry.atMs <= moment! + 1_800);
  if (clip.length < 3) {
    message("notice", "回放片段尚在缓冲中，请稍候再试。");
    return;
  }
  stageMode = "replay";
  replayClip = clip;
  replayIndex = 0;
  replayPlaying = true;
  replaySpeed = 0.5;
  replayBar.hidden = false;
  view.setPlaybackRate(replaySpeed);
  view.resetMotion();
  applyStageMap(clip[0].map, false);
  applyStageFrame(clip[0].frame);
  updateReplayHud();
  scheduleReplayTick();
}

function exitReplay() {
  if (stageMode !== "replay") return;
  window.clearTimeout(replayTimer);
  replayBar.hidden = true;
  stageMode = "live";
  view.setPlaybackRate(1);
  view.resetMotion();
  if (liveMap) applyStageMap(liveMap, false);
  if (liveFrame) applyStageFrame(liveFrame);
}

function connection(label: string, online: boolean) {
  liveConnected = online;
  const status = byId("connection");
  status.textContent = label;
  status.classList.toggle("online", online);
  paintDecision();
}

function connect() {
  const url = new URL("/live", window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const stream = new WebSocket(url);
  stream.onopen = () => {
    liveBeaconPickups.reset();
    if (stageMode === "live") view.resetMotion();
    connection("在线", true);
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
      if (stageMode === "replay") exitReplay();
      latestMapStage = undefined;
      latestMapTheme = undefined;
      resizeNotice = undefined;
      loggedRound = 0;
      seenKills.clear();
      liveBeaconPickups.reset();
      replayBuffer.length = 0;
      killMoments.clear();
      eventLog.replaceChildren();
      appendBattleEvent(0, "赛局已重置 · 从第 1 场重新开赛", "ev-terrain");
      view.resetMotion();
      refreshAdminRounds();
      void refreshStrategies(true);
      if (account) void loadTank().catch(() => {});
    }
  };
  stream.onclose = event => {
    connection(event.code === 1013 ? "观战席已满" : "重连中…", false);
    window.setTimeout(connect, event.code === 1013 ? 8_000 : 2_000);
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
  byId("editor-title").textContent = ownTank ? "战车工坊" : "创建战车";
  withdraw.hidden = !ownTank?.active;
  saveCode.textContent = ownTank?.active ? "保存更新" : "提交并入场";
}

function editorValues() { return { code: code.value, tankName: tankName.value, label: tankLabel.value }; }

function updateCodeCount() {
  text("code-count", `${code.value.length.toLocaleString("zh-CN")} / ${MAX_CODE_LENGTH.toLocaleString("zh-CN")}`);
  codeEditor.refresh();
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
  setEditorError("");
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
    if (account === user && editor.open) setEditorError(errorText(error));
  } finally {
    loadingVersion = false;
    syncHistoryButtons();
  }
}

function showEditor() {
  if (wideEditor.matches) editor.show();
  else editor.showModal();
  editorClose.textContent = wideEditor.matches ? "看榜单" : "关闭";
  join.setAttribute("aria-expanded", "true");
  codeEditor.refresh();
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
    setEditorError("");
    message("editor-status", "");
    message("guide-status", "");
    showEditor();
    void refreshHistory();
    code.focus({ preventScroll: true });
  } catch (error) { message("notice", errorText(error)); }
  finally { openingEditor = false; }
}

function syncSoundToggle() {
  soundToggle.setAttribute("aria-checked", String(sound.isEnabled));
}
syncSoundToggle();
const unlockAudioOnce = () => {
  sound.unlock();
  for (const evt of ["pointerup", "click", "keydown"]) window.removeEventListener(evt, unlockAudioOnce);
};
for (const evt of ["pointerup", "click", "keydown"]) {
  window.addEventListener(evt, unlockAudioOnce, { passive: true });
}
soundToggle.addEventListener("click", () => {
  sound.setEnabled(!sound.isEnabled);
  syncSoundToggle();
});

followCam.addEventListener("click", () => {
  const next = !view.isFollowMode;
  view.setFollowMode(next);
  followCam.setAttribute("aria-pressed", String(next));
  followCam.textContent = next ? "全景" : "追踪";
});

for (const btn of deckSwitch.querySelectorAll<HTMLButtonElement>("button[data-deck]")) {
  btn.addEventListener("click", () => {
    const deck = btn.dataset.deck as "personal" | "inspector" | "feed";
    selectMobileDeck(deck);
  });
}

replayPlay.addEventListener("click", () => {
  if (stageMode !== "replay") return;
  if (!replayPlaying && replayIndex >= replayClip.length - 1) {
    replayIndex = 0;
    view.resetMotion();
  }
  replayPlaying = !replayPlaying;
  view.setPlaybackRate(replayPlaying ? replaySpeed : 0);
  updateReplayHud();
  if (replayPlaying) scheduleReplayTick();
});
replaySpeedBtn.addEventListener("click", () => {
  if (stageMode !== "replay") return;
  replaySpeed = replaySpeed === 0.5 ? 1 : 0.5;
  if (replayPlaying) view.setPlaybackRate(replaySpeed);
  updateReplayHud();
  if (replayPlaying) scheduleReplayTick();
});
replayScrub.addEventListener("input", () => {
  if (stageMode !== "replay") return;
  replayPlaying = false;
  window.clearTimeout(replayTimer);
  replayIndex = Math.max(0, Math.min(replayClip.length - 1, Number(replayScrub.value)));
  view.setPlaybackRate(0);
  view.resetMotion();
  const entry = replayClip[replayIndex];
  if (entry) {
    applyStageMap(entry.map, false);
    applyStageFrame(entry.frame);
  }
  updateReplayHud();
});
byId("replay-exit").addEventListener("click", exitReplay);

editorWide.addEventListener("click", () => {
  const wide = arenaLayout.classList.toggle("is-wide-editor");
  editorWide.setAttribute("aria-pressed", String(wide));
  editorWide.textContent = wide ? "标准" : "宽屏";
});

byId("editor-error").addEventListener("click", () => {
  if (validationErrorLine) codeEditor.jumpToLine(validationErrorLine);
});
byId("editor-diagnostics-issue").addEventListener("click", () => {
  const line = diagnostics?.lastIssue?.line ?? parseErrorLine(diagnostics?.lastIssue?.message);
  if (line) codeEditor.jumpToLine(line);
});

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

byId("fill-example").addEventListener("click", () => { code.value = example; setEditorError(""); updateCodeCount(); code.focus(); });
code.addEventListener("input", () => {
  if (validationErrorLine) setEditorError("");
  updateCodeCount();
});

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
  setEditorError("");
  message("editor-status", "");
  try {
    const result = await request<TankDetails>("/api/tank", method, method === "PUT" ? draft : undefined);
    if (account !== user) return;
    if (method === "PUT") editorBaseline = { ownerId: user.id, ...draft };
    updateOwnTank(result);
    if (inspectedTankId === account?.id) void refreshStrategies(true);
    prepareEditor();
    if (editor.open) void refreshHistory();
    const status = method === "PUT" ? "策略已热更新，坦克正在作战。" : "坦克已退场，历史战绩已保存。";
    message(editor.open ? "editor-status" : "notice", status);
  } catch (error) {
    if (account === user) {
      if (editor.open) setEditorError(errorText(error));
      else message("notice", errorText(error));
    }
  } finally { saveCode.disabled = false; withdraw.disabled = false; syncHistoryButtons(); }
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
  try {
    const initial = await request<{ map: ArenaMap; frame: ArenaFrame; scores: Score[]; recentScores: RecentScore[];
      eloScores: EloScore[]; maxTanks: number }>("/api/arena");
    setScores(initial.scores);
    setRecentScores(initial.recentScores ?? []);
    setEloScores(initial.eloScores ?? []);
    setMap(initial.map);
    setFrame(initial.frame);
    if (Number.isInteger(initial.maxTanks) && initial.maxTanks !== DEFAULT_MAX_TANKS) paintGuide(initial.maxTanks);
  } catch { connection("连接中…", false); }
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
