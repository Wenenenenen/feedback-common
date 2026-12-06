# 行动条演算台（Turn Gauge Bench）

回合制战斗“行动条”的精确推演与预测校验网页。按 `samples/turn-gauge-cases.zip`
里的 `spec.md` 与 `basic_battle.json` 约定实现：整个引擎用 **BigInt 有理数 p/q**
运算，不做任何浮点近似，也不依赖现成战斗框架。可以在页面上单步回放、手动插队 /
插入追加攻击、把未来 20 步预测与继续实跑逐步核对，并导出战报 JSON。

## 打开

```bash
python3 -m http.server 8000
```

访问 `http://localhost:8000/`。页面无构建步骤、无运行时依赖，双击 `index.html`
同样可用（字体走 Google Fonts，离线时回退到系统字体）。所有文件都在仓库内，
无需联网也能推演。

测试：

```bash
node --test
```

## 数据格式

顶层字段：

| 字段 | 说明 |
| --- | --- |
| `track_length` | 固定正整数，样例为 `10000` |
| `characters` | 最多 16 名；`id` 唯一，同刻按 ASCII 升序决胜 |
| `script_actions` | 最多 5000 条，绑定 `turn_index`（全局第几次**普通回合**）与 `actor_id` |
| `interrupts` | 即时插队 `{"after_step", "actor_id", "skill"}`；`0` 在首次推进前 |
| `max_steps` | 步数上限，最多 5000（与样例值取小） |

角色可选 `initial_distance`（默认 `track_length`；`0` 者初始入零点队）与
`initial_buffs`。技能是 `{"name", "effects": [...]}`，效果类型：

- `advance` / `delay`：`{target, bp}`，`bp > 0`，距离变化为 `track_length * bp / 10000`
- `add_buff`：`{target, buff_id, kind: speed_pct|speed_flat|freeze, value, turns}`，同 id 覆盖刷新
- `remove_buff`：`{target, buff_id}` 或 `{target, kind}`
- `trigger_followup`：`{actor, skill}`，压入 FIFO 队尾

## 结算口径（与 spec 对齐）

- **精确有理数**：`T`、`d_i`、`AV_i = d_i / v_i` 全程以约分后的 `p/q` 存储；比较用
  交叉相乘，不经过浮点，因此同刻到达不会因误差排反。
- **速度**：`v = max(1, floor(base * (10000 + Σpct) / 10000) + Σflat)`；`Σpct` /
  `Σflat` 增量维护，加删状态后仍与全量重算逐位一致（有测试覆盖）。
- **变速**：只更新 `v`，绝不缩放已有 `d`。中途变速后重新按新速度排下轮。
- **拉条 / 推条**：`advance` 钳制到 `0`；从 `> 0` 变为 `0` 时立即追加到零点队尾，
  已在队内不移位。`delay` 把在零点队里的角色推离时立即踢出。
- **同刻到达**：全部按 `id` 的 ASCII 升序进入零点队。零点队的角色依次以 `dt = 0`
  执行，不额外推进时间。
- **调度优先级**：手动插队 → 追加攻击 → 普通回合。前两者零耗时、不推进路程、
  不检冻结、不扣状态回合；对任意人（含自身）的拉/推条立即作用于当前 `d`。
- **自身普通回合内的自拉/自推**：暂存，回合重置 `d = track_length` 后立即结算。
- **冻结**：被弹出时清除全部冻结、跳过技能、记 `frozen_skip`、按半程 `d = 5000/1`
  重入，再做回合末扣减。
- **回合末**：先扣减 `fresh_turn == false` 的状态，移除到期者并重算速度；随后重置
  `d = track_length` 并结算暂存的自拉/自推；本回合新加的状态标 `fresh_turn`
  不扣减。

## 界面

- 顶栏状态：步数、世界时间、全局普通回合、下一到达 AV、零点队列、追加攻击队列。
- 跑道面板：每名角色的已走进度、剩余 `d` 的精确 `p/q`、当前速度与状态标记。
- 未来 20 步预测：每走一步就与实跑对照并打勾；「核对未来 20 步」从当前状态再跑
  一遍独立预测并与续跑结果逐步比较（顺位、类型、`dt`、`T`、快照全部比对）。
- 实跑记录：逐步点击查看事件明细（入队、推进时间、拉/推条、状态增删与到期、
  冻结解除、重置等）。
- 回放控制：首步 / 上一步 / 单步 / 拖动手柄 / 全量推演；全量推演显示耗时。
- 手动干预：可随时插入“第 N 步后”的手动插队，或按 FIFO 插入追加攻击，并查看
  待触发队列。插入会立即反映到预测。
- 战报导出：`schema`、`config`、`manual_interrupts`、`verification`、
  每步 `step, kind, actor_id, time_exact, dt_exact, events, snapshot`（快照按需重演补齐，不常驻内存）；
  含快照的单次导出上限 1200 步（精确分母越到后期越大，避免页面卡死）；
  `snapshot` 含每名角色的 `d_exact, speed, av_exact, buffs`。可只导部分行数，可用
  「复制战报」导出（页面内复制，不触发浏览器下载）。
- 输入样例：可直接粘贴任意符合格式的 JSON 载入；「填入压力样例」生成 16 角色 /
  5000 指令 / 37 插队的压力用例。

## 性能

16 名角色、5000 条指令、5000 步上限，完整推演在 Node 上约 0.6 秒；页面里
“全量推演（含逐步预测核对）”约 0.8 秒，均在 2 秒内。`tests/engine.test.js` 末尾有
一条 < 2 s 的回归测试。

## 目录

- `index.html` / `style.css` / `app.js` — 页面与界面逻辑
- `engine.js` — 精确有理数引擎（浏览器全局 `TurnGauge` 与 CommonJS 双用）
- `sample-case.js` — 原 `basic_battle.json` 的内置副本
- `tests/engine.test.js` — 引擎测试（`node --test`）
- `tests/fixtures/basic_battle.json` — 与页内样例等价的完整 JSON
- `tests/fixtures/original_basic_battle.json` — zip 内原文件（逐字节，用于比对）
- `NOTES.md` — 样例文件问题与实现口径的细节

## 关于原样例

`turn-gauge-cases.zip` 里的 `basic_battle.json` 是合法 JSON（1821 字节，仅缺末尾换行），
引擎直接支持该格式。`tests/fixtures/original_basic_battle.json` 是原文件的逐字节副本，
`tests/fixtures/basic_battle.json` 与页内 `sample-case.js` 是同一内容（补了末尾换行），
三者的 JSON 内容完全一致（测试里有一项会比对）。
