# 接力占区判分台（relay-hold-zones）

接力赛占区判分网页：导入最多 **32 个轴对齐半开矩形区** 与 **6 万段选手轨迹**，
自己完成精确的入区/出区时刻求交与计分状态机；可拖动到任意时刻，查看各区队伍、
连续占区进度、截至该时刻的分数，以及每个得分区间/每段轨迹得分的精确起止。

## 运行

- 直接用浏览器打开 `index.html` 即可（`file://` 下自动使用与
  `samples/relay-hold-zones.json` 相同的内置样例副本；脚本均为本地文件，无外部依赖）。
- 或在本目录起静态服务后访问：

  ```bash
  python3 -m http.server 8000
  # 打开 http://127.0.0.1:8000/index.html
  ```

  HTTP 下页面会自动 `fetch('samples/relay-hold-zones.json')` 载入仓库样例。
- 也可以点「📂 导入 JSON」选择文件、把 JSON 拖进页面，或展开「粘贴 / 编辑场景 JSON」
  后应用。顶栏内置了出题验收点对应的 6 个手算场景与 32 区/6 万段满额演示。

## 判分语义（实现与题面逐条对应）

- `zones[].bounds = [左 x0, 下 y0, 右 x1, 上 y1]`，半开矩形 `[x0,x1) × [y0,y1)`：
  左/下边属于区内，右/上边是排除边；贴着右/上边的轨迹整段不算在区。
- 每段轨迹在整数 `start/end` 之间匀速线性插值；**入区/出区时刻由线性求交得到精确
  有理数（BigInt 分数）**，不做整数拍取整（例：x 从 −1 到 2、t∈[0,4]、横向区 [0,1)
  时，入区 `4/3`、出区 `8/3`）。
- 两段可在同一时刻跳位：各段独立求交，**绝不插值补段**；段外选手缺席。
- 仅持续单个时刻的孤立接触（切线、角点退化交集）忽略，不产生事件、不影响计时。
- **状态按事件右侧区间解读**：事件时刻 `t` 之后的区间 `[t, next)` 采用事件后状态；
  每条在场拼写统一表示为半开 `[a,b)`，同刻的离开/加入整组处理。
- 每个区独立维护队伍级连续独占计时：
  - 区内只有唯一一支队伍在场时，为该队累计连续占区时长；
  - 同队不同选手在同刻交接（位置相接或跳位到区内另一处）在**队伍层面接续**，
    不按选手/轨迹段重置 —— 这正是本任务修复的「边线交接清掉同队连续时间」问题；
  - 换队、空区、多队争夺都把所有队伍的连续计时**从零计**；争夺结束后即使原队恢复
    独占，也不能沿用争夺前的累计。
- 连续独占时长达到本区 `hold` 门槛后，按 `rate`（分/单位时间）对门槛之后的时长
  **连续给分**；得分区间到状态变化为止。恰好在区间末端达到门槛时没有正得分。
- 重叠区各自独立计时、独立给分，跨区分数直接累加。

验收点手算结果均有自动化断言，例如：

- 精确穿越：入区 `4/3`、出区 `8/3`；`hold=1, rate=3` 时得分区间 `[7/3,8/3)`，得 `1` 分。
- 争夺清零：A 两人 `[0,2)`、`[2,8)` 接续，B 仅 `[4,5)` 加入，`hold=3` 时 A 只在
  `[3,4)` 得 `1` 分；`[5,8)` 重新累计到门槛但无正得分。
- 重叠独立：两区 `hold/rate = 2/5` 与 `1/3`，A 停留 2 拍后离开，贡献分别为 `0` 与 `3`。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.html` | 网页结构与样式（亮/暗主题、响应式、无外部资源） |
| `app.js` | 页面交互、Canvas 地图、时间拖条/精确输入、区卡片、记分板、分页明细表、导入导出 |
| `scoring.js` | 判分核心（UMD，浏览器与 Node 通用，零依赖，BigInt 精确分数） |
| `relay-hold-zones.js` | 任务名入口别名，`module.exports = require('./scoring.js')` |
| `test/run-tests.js` | 12 组测试：全部验收点、交接回归、120 组独立切片预言机对拍、60k×32 满额性能 |
| `samples/relay-hold-zones.json` | 仓库样例（1 区 2 段） |

运行逻辑测试：

```bash
node test/run-tests.js
```

## 核心 API（`scoring.js`，Node 中 `require('./scoring.js')`，浏览器中为 `window.RelayHoldZones`）

```js
const S = require('./scoring.js');
const result = S.computeScenario(scenario);   // 完整结果（Rat 为 {n:BigInt,d:BigInt}）
const q = S.queryAt(result, '7/3');            // 任意时刻：各区状态/连续进度/截至分数
S.serializeResult(result);                    // JSON 安全导出（分数转 "7/3" 文本与小数）
S.ratFrac(result.zones[0].pieces[0].points);   // -> "1"
```

`result.zones[i]` 关键字段：`spells`（精确在场拼写 `{a,b,team,runner,seg}`）、
`states`（事件右侧状态区间 `{t0,t1,kind,uniqueTeam,teams}`）、`streakRuns`
（连续独占段）、`pieces`（原子得分片）、`scoreIntervals`（跨同队交接合并的连续得分区间）、
`totals`（本区各队最终分）；`result.segmentRows` 是归属到每段轨迹的得分起止；
`result.markers` 是全局事件/比分标记时刻（供跳转）。

## 页面自动化钩子

- 关键 DOM id：`importBtn`（触发文件选择）、`fileInput`、`caseSel`（内置场景）、
  `timeRange`（拖条）、`timeInput`（精确时刻，支持 `4/3` 分数或小数，回车/失焦生效）、
  `timeBig` / `timeExact`（当前精确时刻）、`playBtn`、`prevMarker`/`nextMarker`、
  `scoreBoard`、`zoneList`（卡片带 `data-zone-index` / `data-zone-id` / `data-kind`）、
  `runBody`（得分区间表，行带 `data-start` 分数）、`segBody`（每段得分表）、
  `runZoneFilter/runTeamFilter/runSearch` 与分页按钮、`exportResult`、`statusBar`、`msgBar`。
- 全局对象 `window.__relayApp`：`loadData(json, name)`、`setTime(t)`/`seekTo(t)`
  （t 可为数字、`"7/3"` 分数串或 Rat）、`getSnapshot()`（JSON 安全的当前时刻快照）、
  `getResult()`、`exportJSON()`、`scenarios`（内置场景构造器）。
- 载入完成后 `window.__relayApp.ready === true` 且 `document.body[data-loaded="1"]`。
