# 副本日志因果台

组队副本联机日志的 happens-before 因果检查网页。多端日志拼接后记录位置会乱序（响应可能排在请求前面），本工具不依赖记录位置，而是按每条事件显式声明的依赖与本端序号链重建因果次序。

## 数据模型

- 事件用编号对 `[actor, seq]` 表示；同一 `actor` 的 `seq` 从 1 开始、无缺口。
- 每条事件的直接前置 = 本端上一条 `(actor, seq-1)`（隐式全序链）+ `after` 中显式列出的**跨端**事件（最多 2 个，缺省为空）。
- 这些前置边构成一张 DAG；happens-before 就是 DAG 上的可达关系。自行实现，不使用任何现成向量时钟库。

## 功能

1. **导入与拒收**：按 `samples/raid-causal.json` 格式导入。events 与 queries 合计上限 12 万条。缺项、本端序号缺口、重号、`after` 引用本端、超 2 个前置、依赖成环都会**定位到具体事件并整份拒收**，下游分析不启用。
2. **批量因果比较**：对每个查询输出 `before`（A 先于 B）/ `after` / `same`（同一事件）/ `concurrent`（互不可达）/ `invalid`，并标注两事件是否在当前截面内。
3. **可改各端截取上限**：上限 0 表示该端一条不收。
4. **最大合法截面**：在每端上限内取一个截面对每端是 `seq` 前缀、且向下封闭（截面内事件的全部依赖也在截面内）、事件总数最多的端点组合。
5. **越界前置追溯**：点击某端第一条被截掉但仍在上限内的事件（或事件带上的黄色块），显示一条通往越界根前置的最短依赖链，区分本端链与显式跨端边。
6. **导出**：截面终点、上限、截面事件数与全部查询结果（含关系与截面归属）导出为 JSON，可复制或下载。

## 核心算法（`src/causal-core.js`）

| 问题 | 做法 | 复杂度 |
| --- | --- | --- |
| 成环检测与定位 | 入口/出口帧的迭代 DFS（避免 12 万链递归爆栈），命中回边时还原灰栈上的环 | O(V+E) |
| 拓扑序 | Kahn 入度算法 | O(V+E) |
| 可达性 / 先后判定 | 维护 H(v,b)=事件 v 可达的 b 端最大 seq；同端可达必为 seq 前缀，故 `u 先于 v ⇔ u.seq ≤ H(v,u.actor)`，单次查询 O(1)。V×端数 ≤ 600 万用稠密 `Int32Array`，否则用每节点稀疏 `Map` | 建表 O(V·k) 或 O(E)，查询 O(1) |
| 最大截面 | 从 t=cap 出发，工作列表反复把违约端用二分收缩到当前约束下的最大可行前缀；可行性对 seq 单调，不动点分量wise最大即总数最大 | O((V+收缩次数)·log V) |
| 越界依赖链 | 从被截事件沿父边 BFS，终止于第一个超出本端 cap 的祖先 | O(V+E) |

## 文件结构

```
src/causal-core.js       因果核心（UMD，Node 与浏览器共用，零依赖）
src/page.template.html   网页模板，含 /*__CAUSAL_CORE__*/ 占位符
build/build.js           把核心内嵌进模板，生成根目录 index.html
index.html               构建产物，单文件自包含网页
test/causal-core.test.js 核心算法单测（含 20 个随机小图暴力穷举对照、12 万压力测试）
test/e2e.playwright.js   浏览器端到端测试
test/perf.browser.js     浏览器内 10 万事件 + 2 万查询性能验证
samples/raid-causal.json 样例数据
```

## 构建与测试

```bash
node build/build.js          # 生成 index.html
node test/causal-core.test.js
node test/e2e.playwright.js  # 需本机 Playwright chromium
node test/perf.browser.js
```

## 参考规模（本机无头 Chromium）

10 万事件 + 2 万查询：导入到完整渲染约 2.4 秒，调整上限重算约 0.4 秒，查询翻页即时，导出 JSON 约 4.4 MB，无页面错误。事件带采用滚动窗口虚拟化，每端上万事件也只绘制可视区。
