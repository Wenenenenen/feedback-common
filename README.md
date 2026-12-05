# 关卡教学必经点审计台 · Tutorial Route Audit

关卡教学的「必经点」检查网页：导入 `samples/tutorial-route.json` 中的出生点、
有向通道与教学规则，在**可单独开关通道**（同一对节点允许有多条独立通道）的前提下，
对每条教学规则自动判定：

- **不可达**：当前通道状态下，没有任何出生点能到达规则目标；
- **可绕过**：目标可达，但存在一条从某出生点到目标、且**不经过教学点**的路线；
- **必经**：其余情况——所有出生点→目标的路线都经过教学点。

点开「可绕过」规则，给出**不经过教学点的最短路线**（通道数最少；同长按
**通道编号序列字典序最小**取唯一证据），并可把整张规则表导出为 CSV / JSON。

纯静态、零依赖、所有计算在浏览器本地完成，数据不上传。核心支配判定为
**自行实现的迭代不动点支配分析（Cooper–Harvey–Kennedy 风格 + 支配树 Euler 序）**，
没有使用、也没有调用任何现成支配树库。

## 运行

任意静态服务器即可（推荐仓库根目录）：

```bash
python3 -m http.server 8123
# 浏览器打开 http://127.0.0.1:8123/
```

也可以直接双击 `index.html`（`file://`）：页面内置了与
`samples/tutorial-route.json` 同内容的示例兜底；通过「导入 JSON」按钮或
拖拽文件导入自己的数据不受影响。页面启动时会先尝试 `fetch('samples/tutorial-route.json')`，
经静态服务器打开时自动加载仓库样例。

## 数据格式

```json
{
  "guide": "说明文字（可选）",
  "nodes": [0, 1, 2, 3, 4, 5],
  "spawns": [0],
  "edges": [
    { "id": 1, "from": 0, "to": 1, "on": true },
    { "id": 5, "from": 4, "to": 3, "on": false }
  ],
  "checks": [
    { "need": 1, "target": 3 },
    { "need": 2, "target": 5 }
  ]
}
```

- `nodes`：节点编号数组，编号为非负整数且**各自唯一**。被边 / 出生点 / 规则
  引用但未在 `nodes` 声明的编号会被防御性补入，不会导致崩溃。
- `spawns`：出生点编号数组，可多个、自动去重。
- `edges`：有向通道数组：
  - `id`：通道编号，非负整数且**全局唯一**（它是字典序 tie-break 的比较对象，
    与数组下标无关）；
  - `from` / `to`：通道两端节点编号，方向为 `from → to`；
  - `on`：初始是否启用，缺省视为 `true`；
  - **同一对 `(from,to)` 可以出现任意多条 `id` 不同的独立通道**，开关互不影响。
- `checks`：教学规则数组，每条 `{ "need": 教学点, "target": 目标点 }`。
- 规模约定：`nodes.length + edges.length + checks.length ≤ 180000`。

导入时做 JSON 语法与字段级校验（重复编号、非整数、缺字段等），出错会在页面顶部
列出 JSON 路径与原因，并**保留上一份有效数据**。

## 判定语义（关键约定）

对规则 `(need, target)`，只统计当前 `on !== false` 的通道：

1. 若从任意出生点出发都无法到达 `target` → `不可达`。
2. 否则，若存在一条路线的节点序列**完全不含 `need`** → `可绕过`。
3. 否则 → `必经`。

**出生时所在点与本次到达的目标点也算「经过」**：路径节点序列的首尾都参与判定。
因此：

- `need === target` 时，任何到达目标的路线都命中教学点 → 必为`必经`；
- `need` 是某个出生点、但还有其他出生点时，从其他出生点出发的路线可能绕过它；
- 若把目标点本身也设为出生点（且它不等于教学点），则存在**零通道**路线
  （只含目标节点），这是最短绕路，通道编号序列为空 `[]`。

多出生点在算法中等价于新增虚拟根 `R`，并向每个出生点连一条虚拟边：
「`need` 出现在每一条 `R → target` 路径上」就是支配关系。

## 绕路证据与同长 tie-break

点开可绕过规则时按需计算（不拖慢整表刷新）：

1. 删除教学点 `need`（即排除所有经过该点的边，并把等于 `need` 的出生点从
   起点集合中剔除——出生在教学点也算经过）；
2. 从 `target` 在**反图**上 BFS，得到 `rdist[v]`（`v → target` 的最少通道数）；
3. 全局最短长度 `k = min(rdist[s])`（跨所有合格出生点）；
4. 从所有能在 `k` 跳内到目标的首边中取 `id` 最小者作为序列第 1 项；
   之后每一步在满足 `rdist[head] === rdist[current] - 1` 的出边中，
   取 `id` 最小（邻接表已按 `id` 升序）的一条。

因为所有候选都是等长最短路，逐位取最小即得到**通道编号序列字典序最小**的路线。
例如两条等长绕路 `[3,11]` 与 `[4,5]`，首项 `3 < 4`，证据为 `[3,11]`。
详情面板展示节点—通道链、完整序列（可一键复制），并在导出中附带已查看过的证据。

## 页面功能

- **导入**：「导入 JSON」按钮选择文件、或将 `.json` 拖入窗口；支持任意规模。
- **通道面板**：每条通道一个独立开关（真实 checkbox 样式的 switch，
  `data-edge-id` 可定位）；支持按编号 / 节点筛选、按编号快速开/关、
  全部开启 / 全部关闭；12 万条通道使用**虚拟滚动**，DOM 只挂载可视窗口。
- **规则表**：状态筛选（全部 / 必经 / 可绕过 / 不可达）与编号搜索；
  状态徽章与计数 chip 实时更新；2 万条规则同样**虚拟滚动**，滚动到底可核对末行；
  点击行或「查看绕路 / 查看判定 / 查看原因」打开详情。
- **导出**：
  - 「导出规则表 CSV」：带 UTF-8 BOM，Excel 直接打开中文不乱码；列含
    规则序号、need、target、判定状态、说明、绕路通道数、通道编号序列、节点序列；
  - 「导出 JSON」：含数据集摘要、全部通道当前开关状态与每条规则的状态
    （及已计算的绕路证据）。导出状态与页面判定同源，保证一致。
- **性能**：满额 `40000 节点 + 120000 通道（环上相邻节点各 3 条平行通道）
  + 20000 规则 = 180000` 时，Node 下整表 `analyze` 约 **27–110 ms**；
  真实浏览器中点击切换捷径到 20000 行状态与计数全部更新约 **100 ms**
  （预算 8000 ms）。页面状态条显示最近一次重算耗时，超过 8 s 会标红。

## 代码结构

```
index.html          页面骨架与全部 DOM 钩子（#fileInput / #exportBtn / #ruleBody …）
css/styles.css      全部样式（响应式、虚拟列表、状态徽章、详情弹窗）
js/engine.js        纯逻辑 UMD 模块：解析校验、CHK 支配分析、全表判定、
                    最短字典序绕路、CSV/JSON 导出；浏览器挂 window.TutorialRouteEngine，
                    Node 下可 require
js/app.js           UI 装配：导入/拖拽、虚拟滚动、开关与筛选、详情、导出、
                    并在 window.TutorialRoute 上暴露可编程 API
tools/stress-gen.cjs  验收点 5 的 18 万条压测数据生成器（4 万节点环 + 3 平行边
                    + 默认关闭的 0→30000 捷径 #120000 + 2 万规则）
tools/bench.cjs     命令行性能基准
test/verify.cjs     Node 正确性套件（零依赖）：样例、六个验收场景、
                    2000 组随机图与独立暴力 oracle 对拍（状态 + 绕路序列）、满额性能
test/e2e.mjs        Playwright 浏览器端到端：真实点击/下载/导入、四个交互场景、
                    浏览器内 18 万条点击计时与虚拟滚动核对
```

## 测试

```bash
node test/verify.cjs     # 64 项断言：正确性对拍 + 验收场景 + 满额性能
node tools/bench.cjs     # 18 万条基准（含开/关捷径循环）
node test/e2e.mjs        # 需本机有 Playwright 与 Chromium（脚本会自动解析全局安装）
npm test                 # 等价于 node test/verify.cjs
```

`test/verify.cjs` 内置**独立暴力 oracle**（不共享引擎代码）：对每张随机小图，
用「全出生点 BFS」与「删除教学点后的 BFS」独立得出状态，并用 DFS 枚举全部
最短绕路求字典序最小序列；已对拍 2000 组随机图、约 5900 条规则状态与
2151 条绕路序列，全部一致。

## 自动化 API

页面加载后 `window.TutorialRoute` 即引擎对象并附加页面方法：

```js
await window.TutorialRoute.loadJSON(jsonObjectOrText, 'name'); // 导入并整表重算
window.TutorialRoute.toggleEdge(120000, true);                  // 单独开关通道
window.TutorialRoute.getState();
// -> { counts:{unreachable,bypass,mandatory}, lastUpdateMs, rows:[{index,need,target,status,statusLabel,route}] }
window.TutorialRoute.getBypassRoute(0);
// -> { found, length, nodeIds:[...], edgeIds:[...] }
window.TutorialRoute.openDetail(0); window.TutorialRoute.closeDetail();
window.TutorialRoute.exportCSV(); window.TutorialRoute.exportJSON(); // 触发下载并返回内容
```

Node / 校验脚本可直接 `require('./js/engine.js')` 使用同一套纯函数。

常用 DOM 钩子：`#fileInput`（文件输入）、`#importBtn`、`#exportBtn`（CSV）、
`#exportJsonBtn`、`#edgeList .edge-checkbox[data-edge-id="<id>"]`、
`#edgeJumpId` + `#edgeJumpToggle`（按编号开关）、`#ruleBody tr.rule-row[data-rule-index]`、
状态计数 `#statTotal / #statMandatory / #statBypass / #statUnreachable`、
`#updateMs`、详情 `#detailOverlay / #routeSequence`。

## 验收点对照

1. **平行通道逐条开关**：`test/verify.cjs [2]` —— 0→3 两条平行边 + 0→1→3
   教学路；关第一条仍可绕过（改走另一编号），再关第二条变必经，开任一条恢复。
2. **多出生点 / 隔绝区 / 加边**：`[3]` 与 `test/e2e.mjs E2E-5/6` —— 出生点 0、4，
   1↔2 互通、2→3，隔绝节点对作为目标判不可达；新增 4→2 后规则变可绕过，
   证据 `[7,4]`。
3. **首尾计入 + 零边路线**：`[4]` 与 `e2e E2E-6` —— need 为出生点 / 目标点均必经；
   目标点 2 同时设为出生点后，need=0 规则的证据为仅含节点 2、序列 `[]` 的零边路线。
4. **字典序 tie-break + 导出一致**：`[5]` 与 `e2e E2E-3/E2E-5` ——
   候选 `[3,11]` 与 `[4,5]`，证据必须为 `[3,11]`；CSV/JSON 导出状态与页面一致。
5. **18 万满额 8 秒**：`[7]`、`tools/bench.cjs`、`e2e E2E-7` ——
   40000 节点环、相邻节点 3 条通道（120000 边）、默认关闭的捷径 #120000
   （0→30000）、20000 条 need=1..20000/target=30000 规则；打开捷径后
   20000 条全部可绕过、关闭后全部恢复必经，浏览器点击→更新约 0.1 s。
6. **样例与无库检查**：`[1]` 与 `e2e E2E-1/2/4` —— 导入样例、开关 5 号通道
   联动规则 1（`[4,5]`），目标 5 始终不可达；`package.json` 零依赖，
   支配判定全部位于 `js/engine.js` 自研实现中。
