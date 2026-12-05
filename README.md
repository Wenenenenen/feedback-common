# 守卫听声轨迹台

调试游戏守卫听声辨位的网页工具。按 `samples/guard-sound.json` 的结构导入关卡数据，
选一条声音记录（pulse），自己算出声音穿过定时门在各房间的最早到达时刻与剩余响度，
并支持回放传播路线、修改门的开放区间、导出每房结果。

## 文件

- `engine.js` — 纯逻辑传播引擎（ESM，浏览器与 Node 通用），无 DOM 依赖
- `index.html` — 单页工具，通过 `import` 引用 `engine.js`
- `tests/engine.test.js` — 引擎单测（手工边界用例 + 200 组随机对拍 + 800 房压力测试）
- `scripts/e2e.mjs` — Playwright 端到端冒烟（需要全局安装 playwright 与 chromium）
- `samples/guard-sound.json` — 样例数据

## 运行测试

```bash
node tests/engine.test.js          # 引擎测试
node scripts/extract-check.mjs     # 抽取 index.html 内联脚本做语法检查
node scripts/e2e.mjs               # 浏览器端到端（截图输出到 scripts/，已被 gitignore）
```

## 数据结构

```json
{
  "until": 16,
  "rooms": ["yard", "hall", "loft"],
  "doors": [{
    "id": 1, "from": "yard", "to": "hall",
    "ticks": 2, "loss": 1,
    "open": [[2, 12]]
  }],
  "pulses": [{ "id": 1, "room": "yard", "tick": 0, "power": 5 }]
}
```

- 支持规模：800 间房、4000 道单向门、时标到 10¹² 拍（仍在 `Number.MAX_SAFE_INTEGER` 内）
- `open` 为左闭右开区间 `[左, 右)`，可多段；计算前先合并为并集

## 传播规则

1. 声音可以在房间里无限等候开门。
2. 穿一扇耗时 `ticks` 的门，出发拍 `t` 必须让整段 `[t, t+ticks)` 被该门开放区间的并集
   完整覆盖；`ticks = 0` 视为瞬时穿越，出发拍本身要落在某个 `[l, r)` 内。
3. 每过一门扣 `loss` 响度：剩余响度为 0 仍可听见，扣成负值则不能通过该门。
   初始响度限定 0..31。
4. 每房记录最早到达拍；同拍到达时取剩余响度最大的标号，保留任一对应的门序列。
5. 到达拍恰为 `until` 计入，晚于 `until` 不计；发声房本身始终计入（即使其拍等于截止拍）。

## 算法

时变 FIFO 网络上的标号修正 Dijkstra（二叉堆）。边权是“到达时刻 → 最早可行出发时刻
→ 到达时刻”的函数，等候权保证 FIFO 性质，因此每房首次出堆即得到字典序最优标号
（到达拍最小，其次响度最大）。复杂度 `O((V + E) log V)`，800 房 / 4000 门实测约 10 ms。

随机对拍用独立的“逐拍枚举覆盖 + 松弛到不动点”实现交叉验证。

## 门控编辑

- 每个区间的起点 / 终点可直接改，可添加、删除区间，面板实时显示合并后的并集。
- 终点不晚于起点时拒绝修改：输入框回退旧值并提示，数据与上一次传播结果原样保留。
- 合法修改立即重算，画布、路线、导出同步刷新。

## 导出

每个房间一行：`room / reachable / tick / power / doors（门 id 序列）/ path（房间名序列）`，
页面提供完整 JSON 与 CSV 的一键复制（沙箱环境下文件下载链接无效，因此走剪贴板，
并带降级选中文本方案）。
