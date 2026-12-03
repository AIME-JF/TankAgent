# TankAgent

TankAgent 是一个 JavaScript 坦克编程对战平台。为坦克编写 `decide(state)` 策略后，服务器会持续执行它。观众可以实时看对局、炮弹反弹、击杀播报以及选中坦克的决策。策略使用本地 QuickJS 执行，无需模型 API 或 Key。

## 快速上手

1. 打开赛场就能观战。登录后点击「创建坦克」，提交一份 JavaScript 策略。站点可提供普通注册登录和飞书组织登录。
2. 在编辑器展开「玩法规则、算法接口与 AI 提示词」，可填入示例，或把完整说明复制给 AI。桌面宽屏可以边看战场边改代码。
3. 在地图点选坦克，或点击排行榜对应玩家，可以查看移动、转向、开火决策和当前、上一版策略的表现。自己的运行诊断还会显示决策耗时、超时和异常。
4. 关闭页面或退出登录后，已入场坦克继续参赛。主动退场会保留策略和战绩。需要回滚时，在「历史策略」中载入已存档的版本，再保存上场。

右侧的累计榜、近期榜和 Elo 试运行榜每 12 秒轮换一次。也可以手动切换，或用「暂停轮换」固定当前榜单。鼠标停在榜单上、键盘焦点在榜单内或页面在后台时，自动轮换会暂停。右上角的深浅主题会同步切换战场，浏览器会记住上次选择。

## 比赛规则

| 项目 | 规则 |
| --- | --- |
| 对局 | 自由混战，每场 120 秒。至少两台坦克在场才计时，复活中的坦克也算在场。人数不足时暂停，恢复后继续本场。 |
| 交战 | 坦克有 2 点血，中弹扣 1 点，击毁后 3 秒复活。炮弹最多反弹 2 次。击毁对手记 1 次击杀，反弹自毁只计阵亡。 |
| 地形 | 初始地图 1080 × 560，每 5 台为一档。结算时人数超过当前档容量，下一场扩一档。连续 3 个完整场次的最高人数都能容纳在下一小档，下一场才缩一档。同档短墙在开局换位，结束前 3 秒尝试预告。 |
| 随机信标 | 至少 3 台坦克在场时，第 35 秒和第 75 秒尝试在全图随机刷新，避开墙体、地图边缘和存活坦克。场上最多一枚。受伤时拾取恢复 1 点血，满血时清空装填冷却。拾取只提供场内收益。 |
| 双车僵局 | 赛场根据约 20 秒的行动轨迹判断是否需要重新布阵。重新布阵时保留计时和血量。 |

### 三张榜怎样计分

单场累计在场满 60 秒才算有效参战，对局暂停期间不累计在场时间。

- **累计榜**记录总击杀、本场击杀、有效场次和场均。短场击杀仍计入总击杀，场均使用有效场次和这些场次的击杀。
- **近期榜**使用个人最近 10 场有完整记录的有效对局。K/D 是击杀除以 `max(1, 阵亡)`。归一击杀占比以同场均分为 100%，只对至少两名有效参赛者且合计有击杀的场次计算。
- **Elo 试运行榜**从 1200 分起算，下限 800 分。完整记录的一场中至少要有一次达标坦克之间的击杀才结算。依据有效击杀减去 0.35 倍有效阵亡做多人 Elo 比较。删除某场会按剩余对局重算后续 Elo，重置赛局时恢复初始分。

策略版本比较按各版本的实战时长和击杀展示每 2 分钟击杀，适合看改代码后的效果。

## 最小策略示例

把下面的源码粘贴到「创建坦克」的编辑器即可提交。

```js
function decide({ self, enemies }) {
  const target = enemies[0];
  if (!target) return { move: 0, turn: 0, fire: false };

  const desired = Math.atan2(target.y - self.y, target.x - self.x);
  const delta = desired - self.angle;
  const error = Math.atan2(Math.sin(delta), Math.cos(delta));
  const aimed = Math.abs(error) < 0.12;

  return {
    move: 0,
    turn: aimed ? 0 : error > 0 ? 1 : -1,
    fire: aimed && self.reloadMs === 0,
  };
}
```

`move` 和 `turn` 只取 `-1`、`0` 或 `1`，`fire` 是布尔值。策略约每 100 毫秒调用一次，单次常规预算约 3 毫秒。完整输入包含 `self`、`enemies`、`bullets`、`map`、`beacon` 和可选的 `wallChange`。实现细节见 [策略协议](shared/protocol.ts)、[物理与比赛](server/arena.ts) 和 [算法提示词](src/bot-guide.ts)。

## 本地运行

需要 Node.js 22.18 或更新版本。在仓库目录运行下面的命令。

```sh
npm ci
npm run typecheck
npm run build
npm start
```

默认访问 [http://127.0.0.1:3180](http://127.0.0.1:3180)，SQLite 数据保存在 `./data`。如需修改端口、数据目录或人数上限，可以复制 [`.env.example`](.env.example) 为 `.env` 后填写。

## Docker 部署

```sh
docker compose up -d --build
```

Compose 默认把容器的 3180 端口映射到宿主机的 `127.0.0.1:3180`，可通过 `ARENA_PORT` 调整宿主机端口。SQLite 持久化到 `arena-data` 卷。使用反向代理对外提供服务时，将 `PUBLIC_ORIGIN` 设为实际站点地址，并转发 `/live` 的 WebSocket 连接。

飞书登录需要 HTTPS、组织自建应用，以及 `FEISHU_APP_ID`、`FEISHU_APP_SECRET` 和 `FEISHU_TENANT_KEY`。在应用中登记 `PUBLIC_ORIGIN` 后接 `/api/auth/feishu/callback` 的回调地址。可通过 `FEISHU_OWNER_ID` 指定站点所有者，格式为 `tenant_key:open_id`。

项目使用 TypeScript、Canvas、Express、WebSocket、SQLite 和 QuickJS。界面位于 [`src/`](src/)，比赛与计分在 [`server/`](server/)，前后端共享协议在 [`shared/`](shared/)。
