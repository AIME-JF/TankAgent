import {
  BEACON_RULES, BOT_LIMITS, DECISION_INTERVAL_MS, DUEL_MOVEMENT_RADIUS, DUEL_STALEMATE_MS, ELO_RULES, MAP_RULES, MAP_THEMES, MAX_CODE_LENGTH,
  MAX_DECISION_BATCH_MS, MIN_ROUND_PARTICIPATION_MS, PHYSICS, RECENT_ROUND_LIMIT, RESPAWN_MS, ROUND_MS, WEAPON_RULES,
} from "../shared/protocol.js";

const ESCAPE_AFTER_MS = 2000;
const SOURCE_REPOSITORY = "https://github.com/AIME-JF/TankAgent";
const SOURCE_FILES = [
  ["策略输入输出与规则常量", "shared/protocol.ts"],
  ["坦克、炮弹、复活和防僵局", "server/arena.ts"],
  ["地图生成、墙体与碰撞检测", "server/map.ts"],
  ["策略校验与 QuickJS 执行限制", "server/bot-worker.ts"],
  ["比赛推进、调用频率与计分提交", "server/index.ts"],
  ["有效场次、榜单与删场重算", "server/db.ts"],
  ["多人 Elo 计算", "server/elo.ts"],
] as const;

interface GuideSection {
  title: string;
  lines: string[];
  links?: { label: string; url: string }[];
}

export const example = `const RADIUS = ${PHYSICS.tankRadius};
const WATCH_RADIUS = ${DUEL_MOVEMENT_RADIUS};
const WATCH_CALLS = ${Math.ceil(ESCAPE_AFTER_MS / DECISION_INTERVAL_MS)};
let anchor, last, detour;
let stillCalls = 0;
let side = 1;

function angleDifference(to, from) {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

function clearance({ self, enemies, map }, heading, limit) {
  const dx = Math.cos(heading);
  const dy = Math.sin(heading);
  let safe = 0;
  for (let probe = Math.min(8, limit); probe > safe; probe = Math.min(probe + 8, limit)) {
    const x = self.x + dx * probe;
    const y = self.y + dy * probe;
    if (x < RADIUS || x > map.width - RADIUS || y < RADIUS || y > map.height - RADIUS) break;
    if (map.walls.some(w => {
      const wx = x - Math.max(w.x, Math.min(x, w.x + w.width));
      const wy = y - Math.max(w.y, Math.min(y, w.y + w.height));
      return wx * wx + wy * wy <= RADIUS * RADIUS;
    })) break;
    if (enemies.some(t => (t.x - x) ** 2 + (t.y - y) ** 2 < (RADIUS * 2) ** 2)) break;
    safe = probe;
  }
  return safe;
}

function planDetour(state, target, bearing) {
  const { self } = state;
  let best, bestScore = -Infinity;
  for (const delta of [side * 0.9, -side * 0.9, side * 1.55, -side * 1.55, side * 2.3, -side * 2.3, Math.PI]) {
    const heading = bearing + delta;
    const room = clearance(state, heading, 48);
    if (room < 16) continue;
    const x = self.x + Math.cos(heading) * room;
    const y = self.y + Math.sin(heading) * room;
    const advantage = Math.hypot(target.x - self.x, target.y - self.y) - Math.hypot(target.x - x, target.y - y);
    const score = room + advantage * 0.25 - Math.abs(angleDifference(heading, self.angle)) * 4;
    if (score > bestScore) {
      bestScore = score;
      best = { x, y, heading, calls: 16 };
    }
  }
  side = -side;
  return best || { x: self.x, y: self.y, heading: self.angle + side * Math.PI / 2, calls: 10, rotateOnly: true };
}

function decide(state) {
  const { self, enemies, map } = state;
  if (!last || last.revision !== map.revision || self.hp > last.hp || Math.hypot(self.x - last.x, self.y - last.y) > 48) {
    anchor = self;
    stillCalls = 0;
    detour = undefined;
  }
  last = { x: self.x, y: self.y, hp: self.hp, revision: map.revision };
  if (!enemies.length) {
    anchor = self;
    stillCalls = 0;
    detour = undefined;
    return { move: 0, turn: 0, fire: false };
  }
  if (Math.hypot(self.x - anchor.x, self.y - anchor.y) > WATCH_RADIUS) {
    anchor = self;
    stillCalls = 0;
  } else stillCalls++;

  let target = enemies[0];
  let distance = Infinity;
  for (const enemy of enemies) {
    const d = Math.hypot(enemy.x - self.x, enemy.y - self.y);
    if (d < distance) { target = enemy; distance = d; }
  }

  const bearing = Math.atan2(target.y - self.y, target.x - self.x);
  const aim = angleDifference(bearing, self.angle);
  const canAdvance = Math.abs(aim) < 0.5 && distance > 70;
  const forward = Math.abs(aim) < 0.5 ? clearance(state, self.angle, 12) >= 8 : false;
  if (detour && (detour.calls <= 0 || (!detour.rotateOnly && Math.hypot(detour.x - self.x, detour.y - self.y) < 10))) {
    detour = undefined;
  }
  if (!detour && (stillCalls >= WATCH_CALLS || (canAdvance && !forward))) {
    detour = planDetour(state, target, bearing);
    stillCalls = 0;
    anchor = self;
  }
  if (detour) {
    detour.calls--;
    const heading = detour.rotateOnly ? detour.heading : Math.atan2(detour.y - self.y, detour.x - self.x);
    const offset = angleDifference(heading, self.angle);
    return {
      move: !detour.rotateOnly && Math.abs(offset) < 0.55 && clearance(state, self.angle, 12) >= 8 ? 1 : 0,
      turn: Math.abs(offset) < 0.21 ? 0 : Math.sign(offset),
      fire: Math.abs(aim) < 0.17,
    };
  }
  return {
    move: forward && canAdvance ? 1 : 0,
    turn: Math.abs(aim) < 0.21 ? 0 : Math.sign(aim),
    fire: Math.abs(aim) < 0.21,
  };
}`;

export function guide(maxTanks: number): GuideSection[] {
  const p = PHYSICS;
  const m = MAP_RULES;
  const { scatter, laser, mine } = WEAPON_RULES;
  return [
    {
      title: "生成要求",
      lines: [
        "为 TankAgent 的二维俯视自由混战生成一份坦克策略。优先争取有效击杀，兼顾生存、近场表现和 Elo 净战绩。只输出可直接粘贴的 JavaScript 源码，提供同步函数 function decide(state)。允许在同一份源码中定义辅助函数和有限的局部记忆。",
        "无敌人、无炮弹、无信标时也要返回合法动作。设计时涵盖直射避障、反弹来弹、贴墙脱困、复活和换地图，避免依赖固定地图或敌人数。",
      ],
    },
    {
      title: "源码参考",
      lines: [
        "如果你能打开链接，请先核对 main 分支的实现，确保字段、物理参数、碰撞和执行限制与源码一致。当前参赛上限以本提示给出的线上配置为准。",
        "如果你无法读取仓库，就使用下方列出的接口与规则。遇到缺失字段时，从可见状态推算，或为策略设计兼容的回退行为。",
      ],
      links: [
        { label: "TankAgent GitHub 仓库", url: SOURCE_REPOSITORY },
        ...SOURCE_FILES.map(([label, path]) => ({ label, url: `${SOURCE_REPOSITORY}/blob/main/${path}` })),
      ],
    },
    {
      title: "参赛与比赛节奏",
      lines: [
        `无需登录即可观战。登录后每人可提交一台坦克，当前赛场上限为 ${maxTanks} 台。坦克由策略控制，关闭网页或退出登录后仍会参赛。主动退场会保留算法与战绩，重新提交可入场。`,
        `每场累计 ${ROUND_MS / 1000} 秒有效对战时间。至少两台已入场坦克时推进计时，复活中的坦克也算在场。少于两台时暂停，人数恢复后续计。下一场编号递增，血量、复活倒计时和装填状态延续。`,
        `坦克初始有 ${p.hitPoints} 点生命，普通炮弹单次命中扣 1 点，击毁后 ${RESPAWN_MS / 1000} 秒复活并回满血。复活计时在比赛暂停时也会继续。重生点会优先避开敌方直射视线、炮口瞄准锥与飞行弹道，倾向贴近掩体掩护并朝向通畅方向。`,
        `双车对战时，赛场用连续 ${DUEL_STALEMATE_MS / 1000} 秒的轨迹判断僵局。如果双方都困在小范围，或一台几乎不动、另一台在附近反复绕行，赛场会重排位置并清空在途炮弹。持续接近、受伤或在无遮挡的情况下有炮弹擦近对手会延后重排。血量与计时保留，重排不计击杀。`,
      ],
    },
    {
      title: "计分与策略版本",
      lines: [
        `最后一发击毁其他坦克的炮弹为发射者记 1 次击杀；连续击毁 ${BEACON_RULES.bountyStreak} 台以上触发悬赏标识，终结悬赏目标额外奖励 +${BEACON_RULES.bountyBonusKills} 次击杀。反弹自毁只计阵亡。单人在线时系统会自动生成不计入榜单的训练陪练 AI，第 2 名真人入场时自动撤出。单场累计在场满 ${MIN_ROUND_PARTICIPATION_MS / 1000} 秒的已结算对局才算有效，计时暂停期间不累计在场时间。`,
        "累计榜记录历场和本场击杀。短场击杀仍计入总击杀，场均只使用有效场次及这些场次的击杀。",
        `近期榜统计每人最近 ${RECENT_ROUND_LIMIT} 场有完整记录的有效对局。K/D = 总击杀 ÷ max(1, 总阵亡)。单场归一占比 = 你的击杀 ÷ 全体有效参赛者击杀 × 有效参赛人数，100% 为均分基准。至少两名有效参赛者且合计有击杀时才计算单场占比，再对可计算的场次等权平均。`,
        `Elo 为独立试运行榜，初始 ${ELO_RULES.initialRating} 分，下限 ${ELO_RULES.minimumRating} 分。在完整记录的场次中，至少要有一次双方都满足参赛门槛的击杀才结算。净战绩 = 达标坦克间的击杀 − ${ELO_RULES.deathPenaltyPercent / 100} × 阵亡，阵亡包含被达标坦克击毁和反弹自毁。单独自毁无法触发结算。`,
        `Elo 根据当场净战绩两两比较：净战绩相同时实际得分为 0.5，否则按平滑分差公式 1 ÷ (1 + exp(−净战绩差 ÷ 1.1)) 计算实际得分，期望分使用 ${ELO_RULES.scale} 分尺度。每名对手贡献 (${ELO_RULES.k} ÷ 对手数) × (实际得分 − 期望分)。删场后按剩余场次顺序重算，重置赛局时回到初始分。`,
        "策略版本按实际运行时间和归属于该版本的击杀比较，显示每 2 分钟击杀。历史策略可载入编辑器，保存与当前不同的源码会作为新版本上场，旧版本数据继续归在旧版本。",
      ],
    },
    {
      title: "状态与动作",
      lines: [
        "state = { self, enemies, bullets, map, beacon, beaconPreview?, beacons?, beaconPreviews?, wallChange?, laserWarnings?, mines? }。self 为 { id, x, y, angle, hp, reloadMs, streak?, weapon?, weaponAmmo?, beaconPickupCooldownMs?, overdriveMs?, ricochetMs?, shieldMs? }。enemies 可能为空，每个对手为 { id, x, y, angle, hp, streak? }。",
        "reloadMs 和 beaconPickupCooldownMs 分别是装填和多人局信标拾取冷却的剩余毫秒数。weapon 取 'scatter'、'laser' 或 'mine'，weaponAmmo 是剩余使用次数。旧输入如有 weapon 且未给 weaponAmmo，可按剩余 1 次处理。装填为 0 时可以尝试开火，持有武器时优先消耗 1 次。冷却结束后可以拾取增益，武器信标还要求武器槽为空。",
        "bullets 包含所有在飞行的炮弹，包括自己的炮弹。每颗为 { x, y, angle, ownerId, id, bouncesLeft, weapon? }，散弹子弹额外带有 weapon: 'scatter'。id 在该炮弹的整个飞行过程中保持不变，ownerId 是发射者的坦克 ID。angle 是当前速度方向，反弹后会更新。bouncesLeft 是剩余可反弹次数，0 表示下次触墙时炮弹消失。",
        "map 为 { width, height, stage, revision, walls, theme?, layoutVersion? }。stage 是地图档位，theme 是地图主题编号，revision 是当前地形版本，layoutVersion 是地形生成规则版本。墙体为 { x, y, width, height } 的轴对齐矩形，x、y 是左上角。世界原点位于地图左上角，x 向右、y 向下。角度使用弧度，0 朝右，π/2 朝下，正角度顺时针。",
        "换墙预告期间，wallChange 为 { remove, add, remainingMs }。remove 和 add 是将撤下、将出现的墙位，remainingMs 是预告剩余的有效对战毫秒数。实际碰撞使用 map.walls。",
        "beacon 是离当前坦克最近的在场信标，格式为 { x, y, radius, kind?, remainingMs?, lifetimeMs? }，无信标时为 null。kind 取 'weapon'、'shield'、'overdrive' 或 'ricochet'，remainingMs 和 lifetimeMs 分别是消散前剩余时间和总寿命，单位为毫秒。beaconPreview 是最近的落点预告，格式为 { x, y, radius, kind, remainingMs }，remainingMs 表示距刷新还有多久。",
        "beacons 和 beaconPreviews 是可选数组，包含全部在场信标和落点预告，元素格式与单对象字段相同。可用 beacons ?? (beacon ? [beacon] : []) 兼容旧快照，预告数组也可同样回退。存活坦克进入信标半径加坦克半径的范围，且拾取冷却已结束时可以拾取。同一步有多台合格坦克触及时，离信标中心最近的优先。",
        "laserWarnings 为可选数组，每项为 { id, ownerId, x, y, endX, endY, remainingMs, path? }。remainingMs 是距发射的剩余毫秒数。path 依次含起点、零到两个反射点和终点，请逐段判断危险。endX 和 endY 始终为首段终点。mines 为可选数组，每项为 { id, ownerId, x, y, triggerRadius, blastRadius, armedInMs, remainingMs }。armedInMs 为 0 表示地雷已武装，remainingMs 是距本场结束的剩余有效对战毫秒数，地雷可提前引爆或被清除。可用 laserWarnings ?? [] 和 mines ?? [] 兼容旧快照。",
        "旧策略可以继续使用原有字段参赛。overdriveMs、ricochetMs 和 shieldMs 分别是狂暴超载、高能折射和能量护盾的剩余毫秒数。",
        "比赛计时、排行榜、私有诊断和历史策略仅供页面查看，state 只提供上述战场数据。策略可以依据当前状态做决策。",
        "始终返回 { move, turn, fire }。move 只取 -1（后退）、0（停）、1（前进）；turn 只取 -1（逆时针转）、0（不转）、1（顺时针转）；fire 必须是布尔值。可以在同一动作中移动、转向和请求开火。",
      ],
    },
    {
      title: "物理与地图",
      lines: [
        `服务器每 ${p.stepMs} 毫秒推进物理，按转向、移动、尝试开火的顺序执行。坦克半径 ${p.tankRadius}，前进和后退速度均为 ${p.moveSpeed} 坐标单位/秒，转速 ${p.turnSpeed} 弧度/秒。车身与炮口共用一个方向。坦克沿完整方向移到接触点，再用该步剩余的位移沿接触面滑动，不能穿过墙、边界或其他坦克。`,
        `通常装填需要 ${p.reloadMs} 毫秒，出生后首炮冷却 ${p.spawnReloadMs} 毫秒。持续返回 fire: true 会在冷却完成后尝试开火。普通炮弹从车体中心沿朝向偏移 ${p.muzzleOffset} 个单位生成，炮口被阻挡时也会消耗本次冷却。`,
        `炮弹速度 ${p.shotSpeed} 单位/秒、半径 ${p.shotRadius}，寿命约 ${p.shotAgeMs / 1000} 秒。碰墙或边界最多反弹 ${p.shotBounces} 次，下一次碰撞时消失。撞竖面反转 x 方向，撞横面反转 y 方向，擦到墙角按接触法线反射。炮弹命中首个触及的坦克后消失；自己的炮弹至少反弹一次后也能打中自己。`,
        `初始地图 ${m.initialWidth} × ${m.initialHeight}，每 ${m.tanksPerStage} 台为一档。第二档为 ${m.initialWidth + m.growWidth + m.multiplayerExtraWidth} × ${m.initialHeight + m.growHeight + m.multiplayerExtraHeight}，之后每档增加 ${m.growWidth} × ${m.growHeight}。墙体厚 ${m.wallThickness} 单位。${MAP_THEMES.length} 套中心点对称主题地图（${MAP_THEMES.join("、")}）按场次轮换，随档位向全图四周均衡扩展掩体，外围绕行路线与掩体间主通道净宽至少 ${m.mainLaneWidth} 单位。`,
        `结算或首场开局在场人数超过当前档容量时，直接扩至匹配人数的档位；连续 ${m.shrinkAfterRounds} 个完整场次的最高在场人数都能容纳在下一小档时，下一场缩一档。场内任何时候超过下一小档容量，就从后续完整场次重新累计。地图切换或换墙时，重叠坦克优先沿最短安全方向平滑推离，安全位置上的炮弹继续飞行。`,
        `每场第 ${m.wallShiftAtMs.map(ms => ms / 1000).join("、")} 秒触发动态掩体换位，提前 ${m.wallWarningMs / 1000} 秒通过 wallChange 预告旧墙与新墙位置并准时生效。根据 revision 检测实际地形更新，丢弃旧路径和墙体缓存。`,
        "每场最后 20 秒进入决胜时刻，全场装填提速 25%。",
      ],
    },
    {
      title: "武器与增益信标",
      lines: [
        `投放模式按每场开局在场人数确定。${BEACON_RULES.minEntrants}–${BEACON_RULES.multiMinEntrants - 1} 台时，在第 ${BEACON_RULES.spawnAtMs.map(ms => ms / 1000).join("、")} 秒各刷一枚，武器和增益交替，每枚持续 ${BEACON_RULES.lifetimeMs / 1000} 秒。双车局优先在双方等距的中场刷新。`,
        `开局至少 ${BEACON_RULES.multiMinEntrants} 台时，第 ${BEACON_RULES.multiSpawnAtMs.map(ms => ms / 1000).join("、")} 秒各开始一波。每波一枚武器、一枚随机增益，落在地图两侧，第二枚晚 ${BEACON_RULES.multiStaggerMs / 1000} 秒刷新。每枚持续 ${BEACON_RULES.multiLifetimeMs / 1000} 秒。信标半径为 ${BEACON_RULES.radius}，各自提前 ${BEACON_RULES.previewMs / 1000} 秒预告。`,
        `武器与增益在双点模式下共用 ${BEACON_RULES.multiPickupCooldownMs / 1000} 秒拾取冷却。拾取武器时随机获得散弹、激光或地雷。每车可持一种武器，装填就绪后开火消耗 1 次。持有武器期间仍可拾取增益。阵亡会丢失剩余次数，新一场清除持有和在场的武器。`,
        `护盾整备（shield）为受伤坦克恢复 1 点，满血时加第 ${BEACON_RULES.maxShieldHp} 点血持续 ${BEACON_RULES.shieldMs / 1000} 秒并清空装填。狂暴超载（overdrive）清空装填，在 ${BEACON_RULES.overdriveMs / 1000} 秒内装填耗时减半、移速提高 22%。高能折射（ricochet）清空装填，在 ${BEACON_RULES.ricochetMs / 1000} 秒内使普通弹速提到 ${BEACON_RULES.ricochetSpeed}，最多反弹 ${BEACON_RULES.ricochetBounces} 次。`,
        `散弹（scatter）可用 ${scatter.ammo} 发，每发沿炮口方向及左右各 ${scatter.spread} 弧度发射三颗子弹，速度 ${p.shotSpeed} 单位/秒，各飞行最多 ${scatter.lifetimeMs} 毫秒、最多反弹 ${scatter.maxBounces} 次。每发齐射对同一目标最多造成 1 点伤害，反弹后可能打中自己。炮口被挡也会消耗 1 发。`,
        `激光（laser）可用 ${laser.ammo} 发，固定起始位置和朝向，蓄力 ${laser.warningMs} 毫秒后沿预警路径发射。各段共用 ${laser.range} 单位射程，最多反弹 ${laser.maxBounces} 次。光束穿过坦克，路径上的敌车各受 ${laser.damage} 点伤害，同一辆车跨段相交时仍只结算一次。敌车无法挡住后车的激光伤害。换墙可截短已预警的光路。蓄力期间可移动，阵亡会取消发射。`,
        `地雷（mine）可布放 ${mine.ammo} 次，每车同时只能放一枚，新雷替换旧雷。地雷放在车脚下，${mine.armMs / 1000} 秒后武装，最久保留到本场结束，布雷者阵亡后仍有效。退场或新墙盖住雷点时清除。无遮挡敌车进入 ${mine.triggerRadius} 单位触发爆炸。${mine.blastRadius} 单位内未被墙挡住的敌车各受 1 点伤害。`,
      ],
    },
    {
      title: "运行限制与策略建议",
      lines: [
        `策略在 QuickJS 沙箱中运行，约每 ${DECISION_INTERVAL_MS} 毫秒被调用一次，仅为仍存活的坦克执行。源码上限 ${MAX_CODE_LENGTH.toLocaleString("zh-CN")} 个字符，内存预算 ${BOT_LIMITS.memoryBytes / 1048576} MiB，栈上限 ${BOT_LIMITS.stackBytes / 1024} KiB。常规单次决策预算约 ${BOT_LIMITS.decisionMs} 毫秒，加载预算约 ${BOT_LIMITS.loadMs} 毫秒，提交校验样例允许约 ${BOT_LIMITS.validationMs} 毫秒。`,
        `超时、抛错或返回无效动作时，该坦克会待机。一次决策批次耗时超过 ${MAX_DECISION_BATCH_MS} 毫秒时整批动作会被丢弃。只使用标准同步 JavaScript，不使用 import、异步函数、网络、文件、DOM、外部依赖或模型 API。`,
        "可以用少量局部变量记录前一帧来估算对手速度，但策略进程重启、重新加载算法或离场都可能丢失记忆。地图和敌人数组长度会变化，避免硬编码敌人数或地图尺寸。限制循环和搜索规模，空敌人或空炮弹数组也必须返回合法动作。",
        "优先躲避近距离来弹、敌方激光预警折线和已武装的地雷，再寻找安全射线。用 Math.atan2(Math.sin(delta), Math.cos(delta)) 归一化角差。按 self.weapon 和 self.weaponAmmo 选择开火时机。抢信标时比较路线安全、寿命和冷却，抢武器再检查武器槽。预测炮弹反弹时使用当前墙体、方向和碰撞半径。",
        `用位置范围判断是否停滞。连续约 ${ESCAPE_AFTER_MS / 1000} 秒只在 ${DUEL_MOVEMENT_RADIUS} 单位的小范围内往返时，挑一条通畅的侧向路线，保持同一目标点直到抵达或超时。观察到重生、赛场重排或地图更新时，清掉旧路径和位置缓存。`,
      ],
    },
    { title: "带脱困的可运行示例", lines: [example] },
  ];
}
