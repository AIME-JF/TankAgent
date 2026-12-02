import { BOT_LIMITS, DECISION_INTERVAL_MS, MAP_RULES, MAX_CODE_LENGTH, MAX_DECISION_BATCH_MS, PHYSICS, RESPAWN_MS, ROUND_MS } from "../shared/protocol.js";

export const example = `function decide(state) {
  const { self, enemies, map } = state;
  if (!enemies.length) return { move: 0, turn: 0, fire: false };

  let target = enemies[0];
  let distance = Infinity;
  for (const enemy of enemies) {
    const d = Math.hypot(enemy.x - self.x, enemy.y - self.y);
    if (d < distance) { target = enemy; distance = d; }
  }

  const bearing = Math.atan2(target.y - self.y, target.x - self.x);
  const offset = Math.atan2(Math.sin(bearing - self.angle), Math.cos(bearing - self.angle));
  const turn = Math.abs(offset) < 0.19 ? 0 : Math.sign(offset);
  const aheadX = self.x + Math.cos(self.angle) * 20;
  const aheadY = self.y + Math.sin(self.angle) * 20;
  const blocked = aheadX < 14 || aheadY < 14 || aheadX > map.width - 14 || aheadY > map.height - 14
    || map.walls.some(w => {
      const dx = aheadX - Math.max(w.x, Math.min(aheadX, w.x + w.width));
      const dy = aheadY - Math.max(w.y, Math.min(aheadY, w.y + w.height));
      return dx * dx + dy * dy <= 14 * 14;
    });

  return {
    move: !blocked && distance > 70 && Math.abs(offset) < 0.5 ? 1 : 0,
    turn,
    fire: Math.abs(offset) < 0.19,
  };
}`;

export function guide(maxTanks: number) {
  const p = PHYSICS;
  const m = MAP_RULES;
  return [
    {
      title: "生成要求",
      lines: [
        "为 TankAgent 的二维俯视自由混战写一份坦克策略，目标是提高击杀数和已结算场次的场均击杀。只输出一段可直接粘贴的 JavaScript，包含同步函数 function decide(state)。允许定义辅助函数。",
      ],
    },
    {
      title: "参赛与计分",
      lines: [
        `无需登录即可观战。登录后每人可提交一台坦克，当前赛场上限为 ${maxTanks} 台。坦克由策略控制，关闭网页或退出登录后仍会参赛。主动退场会保留算法与战绩，重新提交可入场。`,
        `每场累计 ${ROUND_MS / 1000} 秒有效对战时间。至少两台已入场坦克时推进计时，复活中的坦克也算在场。少于两台时暂停，人数恢复后续计；下一场编号递增，场次切换也会保留坦克位置、血量和场内炮弹。`,
        `坦克初始有 ${p.hitPoints} 点生命，每次中弹扣 1 点，击毁后 ${RESPAWN_MS / 1000} 秒复活并回满血。复活计时在比赛暂停时也会继续。重生点会尽量远离其他活坦克和弹道，初始朝向地图中心。`,
        "最后一发击毁其他坦克的炮弹为发射者记 1 次击杀。反弹自毁不计分。总击杀包含本场，场均击杀 = 已结算场次击杀数 ÷ 参与的已结算场数。中途入场也可计入该场。",
      ],
    },
    {
      title: "状态与动作",
      lines: [
        "state = { self, enemies, bullets, map }。self 是自己的活坦克，enemies 是其他活坦克组成的数组，可能为空。坦克对象为 { id, x, y, angle, hp }，不提供对手速度、冷却、上一条指令或复活倒计时。",
        "bullets 是所有在飞行的炮弹数组，包括自己的炮弹。对象为 { x, y, angle, ownerId }，ownerId 与对应坦克 id 相同。坐标是瞬时值，angle 是当前速度方向，反弹后会更新。不提供炮弹 ID、已反弹次数或剩余寿命。",
        "map 为 { width, height, revision, walls }。墙体为 { x, y, width, height } 的轴对齐矩形，x、y 是左上角。世界原点位于地图左上角，x 向右、y 向下。角度使用弧度，0 朝右，π/2 朝下，正角度顺时针。",
        "始终返回 { move, turn, fire }。move 只取 -1（后退）、0（停）、1（前进）；turn 只取 -1（逆时针转）、0（不转）、1（顺时针转）；fire 必须是布尔值。可以在同一动作中移动、转向和请求开火。",
      ],
    },
    {
      title: "物理与地图",
      lines: [
        `服务器每 ${p.stepMs} 毫秒推进物理，按转向、移动、尝试开火的顺序执行。坦克半径 ${p.tankRadius}，前进和后退速度均为 ${p.moveSpeed} 坐标单位/秒，转速 ${p.turnSpeed} 弧度/秒。车身与炮口共用一个方向。坦克沿完整方向移到接触点，再用该步剩余的位移沿接触面滑动，不能穿过墙、边界或其他坦克。`,
        `两次开火尝试至少间隔 ${p.reloadMs} 毫秒，出生后首炮冷却 ${p.spawnReloadMs} 毫秒。持续返回 fire: true 会在冷却完成后尝试开火。炮弹从车体中心沿朝向偏移 ${p.muzzleOffset} 个单位生成；炮口被阻挡时也会消耗本次冷却。`,
        `炮弹速度 ${p.shotSpeed} 单位/秒、半径 ${p.shotRadius}，寿命约 ${p.shotAgeMs / 1000} 秒。碰墙或边界最多反弹 ${p.shotBounces} 次，下一次碰撞时消失。撞竖面反转 x 方向，撞横面反转 y 方向，擦到墙角按接触法线反射。炮弹命中首个触及的坦克后消失；自己的炮弹至少反弹一次后也能打中自己。`,
        `初始地图 ${m.initialWidth} × ${m.initialHeight}。每 ${m.tanksPerStage} 台为一档，超过当前地图承载档位时，结算后最多扩一档，尺寸增加 ${m.growWidth} × ${m.growHeight}，并可能旋转旧区域内的一面墙。地图不会随着人数减少而缩回。根据 revision 检测地图更新，丢弃旧路径和墙体缓存。`,
      ],
    },
    {
      title: "运行限制与策略建议",
      lines: [
        `策略在 QuickJS 沙箱中运行，约每 ${DECISION_INTERVAL_MS} 毫秒被调用一次，仅为仍存活的坦克执行。源码上限 ${MAX_CODE_LENGTH.toLocaleString("zh-CN")} 个字符，内存预算 ${BOT_LIMITS.memoryBytes / 1048576} MiB，栈上限 ${BOT_LIMITS.stackBytes / 1024} KiB。常规单次决策预算约 ${BOT_LIMITS.decisionMs} 毫秒，加载预算约 ${BOT_LIMITS.loadMs} 毫秒，提交校验样例允许约 ${BOT_LIMITS.validationMs} 毫秒。`,
        `超时、抛错或返回无效动作时，该坦克会待机。一次决策批次耗时超过 ${MAX_DECISION_BATCH_MS} 毫秒时整批动作会被丢弃。只使用标准同步 JavaScript，不使用 import、异步函数、网络、文件、DOM、外部依赖或模型 API。`,
        "可以用少量局部变量记录前一帧来估算对手速度，但策略进程重启、重新加载算法或离场都可能丢失记忆。地图和敌人数组长度会变化，避免硬编码敌人数或地图尺寸。限制循环和搜索规模，空敌人或空炮弹数组也必须返回合法动作。",
        "设计时先处理近距离来弹与墙角脱困，再挑选目标、判断射线遮挡、瞄准并开火。比较两个角度时使用 Math.atan2(Math.sin(delta), Math.cos(delta)) 归一化，避免跨越 0 弧度时整圈转向。需要估算反弹时用当前墙体和炮弹方向，并留出碰撞半径。",
      ],
    },
    { title: "可运行的最小示例", lines: [example] },
  ];
}
