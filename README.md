# 封路改道校验台（trail-closure-detours）

开放世界活动「沿主路线逐段封闭」的封路校验网页。导入路网 JSON 后：

- 自选起点 / 终点；
- 求**基线路线**：先比总费用，同费按「从起点起的路段编号序列」字典序；
- 对基线上的**每一条实体路段**单独封闭（每行只封这一条，平行路段互不影响），自建算法求封闭后的最短费用，输出整张费用表；
- 点击任意一行，按**同一套费用 / 字典序规则**求改道线路，在地图上画出改道路径，并标出**离开基线**与**回接基线**的位置；断连显示「不可达」。

纯原生 HTML / CSS / JavaScript + Canvas / SVG，**无构建、无外部依赖、无 CDN**，双击 `index.html` 即可离线打开（`file://` 已验证无控制台错误）。

## 快速开始

```bash
# 方式一：直接用浏览器打开 index.html（或把 samples/trail-closure-detours.json 拖进页面）

# 方式二：起个静态服务（推荐用于自动化）
python3 -m http.server 8123
# 打开 http://127.0.0.1:8123/index.html
```

页面启动时会自动载入与 `samples/trail-closure-detours.json` 内容一致的内置样例（`src/sample-data.js`）；点「导入路网 JSON」选择任意符合下方格式的文件即可替换。导入失败会弹出错误并**保留当前结果**。

### 测试与基准

```bash
npm test                 # 引擎单元测试（node:test）：5 个验收场景 + 3000 张随机图对拍
npm run fuzz             # 20000 张更强随机图，快速费用表 vs 逐边暴力 Dijkstra 对拍
npm run bench            # 验收点 5 的满额图（30000 点 / 120000 路）性能基准
npm run test:page        # Playwright 端到端（需全局 playwright + chromium，见 tools/verify-page.cjs）
```

本机实测（WSL2，Node v22）：满额图归一化 + 基线 + 整张 29999 行费用表约 **0.33 s**（预算 8 s）；浏览器内引擎约 **0.10 s**，点击单行的改道重算约 30–45 ms。

## 输入格式

```json
{
  "start": "营地",
  "end": "灯台",
  "nodes": [ { "id": "营地", "xy": [0, 0] } ],
  "roads": [ { "id": 1, "a": "营地", "b": "溪边", "cost": 2 } ]
}
```

- `nodes[].id`：路点唯一标识（字符串或数字均可）；`xy: [x, y]` 为绘图坐标（笛卡尔 y 向上，页面渲染时翻转）；缺少 `xy` 时引擎会做确定性自动布局，不影响计算。
- `roads[].id`：**唯一**实体路段编号（验收用整数编号；数字编号按数值比较，数字字符串也按数值，其余按字符串码元）。
- `roads[].a / .b`：双向路段端点，必须存在于 `nodes`；允许两点间多条平行路段。
- `roads[].cost`：**正整数**。
- 上限：`nodes ≤ 30000`、`roads ≤ 120000`；超限或非法费用 / 端点会给出中文错误。
- 结果与 `roads` 记录次序无关（基线按编号决胜，父节点挂接按编号确定性选择，测试含乱序对拍）。

## 算法实现（`src/engine.js`，未使用任何现成替代路径库）

1. **Dijkstra**：二叉堆 + 懒删除，正整数费用；支持跳过指定的一条实体路段。
2. **字典序基线**：先各跑一次从起点、从终点的 Dijkstra 得到 `ds / dt`；满足 `ds[u] + w + dt[v] === D` 的边位于某条最短 S–T 路上。在这个严格递增（费用）的紧边 DAG 上，从起点每步选**编号最小**的可用紧边即得到字典序最小序列（序列首项决定字典序，局部贪心正确）。
3. **整张单封费用表**（不对每条基线边各跑 Dijkstra）：
   - 用 `ds / dt` 各构造一棵**强制包含基线**的最短路树；对每个顶点求其沿树走向根时遇到的第一个基线顶点位置 `attS[x] / attT[x]`。
   - 对每条**非基线**实体路段 `f=(u,v)` 的每个方向，候选绕行值 `C = ds[u] + w + dt[v]`，它构造出的走线只使用基线前缀 `1..L` 与后缀 `R+1..k`，因此覆盖的封闭边区间为 `[L+1, R]`（`L=attS[u], R=attT[v]`，仅当 `L<R`）。
   - 把所有区间用扫描线 + 小根堆做区间取 min，得到每个基线位置 `i` 的单封最短费用；空值即不可达。
   - 该快速表已通过 **23000+ 张随机多图与逐边暴力 Dijkstra 的逐行对拍**（`tests/engine.test.js`、`tools/fuzz.js`）。
4. **点选行的改道**：在删除该实体路段的图上独立跑双向 Dijkstra + 同一字典序贪心，得到精确改道路径；再按实体路段内部编号与基线做连续前缀 / 后缀对齐：
   - 共用前缀末端 = **离开基线**点（`leave`）；共用后缀起点 = **回接基线**点（`rejoin`）；
   - 改道边标注 `prefix / middle / suffix`，详情列出每段编号、端点、费用与角色。

## 页面与交互（`src/app.js` + `index.html` + `src/styles.css`）

- 顶部：导入 JSON（文件选择 / 拖放）、载入内置样例、起终点下拉、主题切换（明暗跟随系统并可手动切换）。
- 指标卡：基线总费用、基线段数、费用表行数、不可达行数、引擎耗时。
- 地图：Canvas 绘制全部路段与路点（按 DPR 缩放、支持滚轮缩放 / 拖拽平移 / 按钮与适配）；SVG 高亮层绘制基线（蓝）、被封路段（红虚线 + ✕）、改道中段（橙实线 + 白色描边）、改道沿用基线的共享段（橙色虚线）、离开（蓝圆）/ 回接（橙菱形）标记与文字；平行路段按车道曲线错开；悬停路段显示编号 / 端点 / 费用，点击蓝色基线边可定位对应表格行。
- 费用表：小表（≤200 行）全量渲染；满额 29999 行时虚拟滚动（完整数据始终在 `TrailApp.getResult().rows`），支持按编号搜索与「全部 / 可绕行 / 不可达 / 当前选中」筛选；点击行出详情。大图选中远端行会自动缩放到该封路段与改道中段的局部范围。
- 响应式：桌面双栏、手机单栏堆叠；含 `prefers-reduced-motion` 与键盘可达的焦点样式；颜色使用 dataviz 参考调色板并通过 CVD / 对比度校验，状态信息均有图标 + 文字（不仅靠颜色）。

## 自动化接口

页面暴露 `window.TrailApp`：

```js
TrailApp.loadData(jsonObject)          // 载入并计算，返回 analysis（失败抛 EngineError）
TrailApp.loadJSONText(text)            // 载入 JSON 文本
TrailApp.loadSample()                  // 载入内置样例
TrailApp.setEndpoints(startId, endId)  // 更换起终点并重算
TrailApp.selectRowById(roadId)         // 按路段原始编号选中一行，返回改道对象
TrailApp.selectRowByRid(internalRid)   // 按内部下标选中
TrailApp.getResult()                   // { baseline:{cost,roadIds,rids,segments,...}, rows:[{pos,closureId,cost,reachable,delta,...}], meta }
TrailApp.getDetour()                   // 当前选中行的改道 {reachable,cost,roadIds,edges,leave,rejoin}
TrailApp.setTheme('light'|'dark')
window.TrailEngine                     // 纯引擎（normalizeGraph/analyze/computeDetour/dijkstra/...），Node 下 require('./src/engine.js')
```

`tools/verify-page.cjs` 即按上述接口 + DOM 点击驱动全部验收场景并截图到 `shots/`。

## 验收点对照

| 验收点 | 落实与验证 |
|---|---|
| 导入样例、换起终点、看路线与单封表、点行看具体路段与改道位置 | `tools/verify-page.cjs` 前 5 项（文件导入、下拉换终点 / 起点、点击 `tr[data-id]`、详情与地图标记断言、截图 `shots/01–03`） |
| 同费字典序 `(2,90)` 胜 `(3,1)`；交换记录次序不变 | `tests/engine.test.js`「验收2」，5 种乱序种子；页面测试含真实文件导入 |
| S–A 平行费用 1/3 + A–T 费用 1：封便宜路得 4；封 A–T 不可达 | 「验收3」单测 + 页面场景（截图 `shots/04`） |
| S-A-B-C-T 链 + S-X-C(1,4) + A-Y-C(2,2)：封 B-C 两条同费 6，编号决胜决定 S 出 C 回 / A 出 C 回，反转编号互换 | 「验收4a/4b/4c」+ 页面场景（截图 `shots/05、06`） |
| 3 万点链、每段费用 1 基线 + 费用 2 平行 + 费用 3 补足 12 万路：29999 行各为 30000、8 秒内 | `tools/bench.js`（Node，约 0.33 s）与页面满额检查（引擎约 0.10 s、虚拟表、选中中段 k>30 局部放大，截图 `shots/07`） |

## 文件结构

```
index.html              页面结构（单页，引用 src 下经典脚本，file:// 可用）
src/engine.js           核心算法（UMD：Node module.exports + window.TrailEngine）
src/app.js              页面控制器（状态、导入、表格虚拟滚动、Canvas/SVG 地图、API）
src/styles.css          样式与明暗主题
src/sample-data.js      内置样例（由 samples/trail-closure-detours.json 生成，内容一致）
samples/trail-closure-detours.json  题目样例
tests/engine.test.js   引擎测试（验收场景 + 随机对拍）
tests/page.test.js      Playwright 页面测试入口（包装 tools/verify-page.cjs）
tools/verify-page.cjs   浏览器 E2E + 截图
tools/bench.js          满额性能基准与断言
tools/fuzz.js           随机对拍
tools/stress-graph.js   验收点 5 满额图构造（bench / page 共用）
shots/                  验证截图（gitignore）
```
