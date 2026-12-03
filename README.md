# Break Splice Ledger · 节目插播窗口编排核对

节目插播窗口的编排核对网页：导入 `samples/break-splice-plan.json`（节目切点 `main`、素材切点 `assets[].cuts`、插播点 `breaks` 与候选选项），在**全部结构规则**校验的基础上，自动求满足「必播 / 锁定」硬约束的**最高总分**方案；同分按播出顺序的选项编号序列取**字典序最小**者；无解时区分**候选本身不合法**与**全片冲突**。时间轴可点查节目与素材源时标，并导出覆盖整段节目的 JSON 交接单。

纯静态、零依赖、零构建：直接双击 `index.html`（`file://` 可用，内置与小样一致的数据），或在本目录执行 `python3 -m http.server` 后访问 `http://127.0.0.1:8000/`（HTTP 下会优先 fetch 仓库里的 `samples/break-splice-plan.json`）。

## 规模与性能

- 上限：**120 个插播点、600 个选项、12 个活动（编号 0–11）**，每选项最多 3 段；时间为 90kHz 整数 tick，范围 0–10¹²；`score` 0–1,000,000。
- 满额验收夹具（120 不重叠窗 × 5 候选、窗 108/119 必播）在本机单进程求解约 **1.4–2.8 s**（含 600 行台账与 SVG 渲染的整页 `loadPlanObject` 也在预算内），远低于 **8 s** 预算；测试以 `wall < 8000ms` 断言。

## 规则实现（与 `guide` 逐条对应）

1. **区间半开含点**：选项 `[start,end)` 满足 `start < end` 且 `start ≤ break.cue < end`；`[10,20)` 对 cue=20 判为不含。
2. **两端对齐节目切点**：`start`、`end` 都必须在 `main` 切点集合中。
3. **素材段落在可切边界**：每个 clip `[素材编号, 源入点, 源出点, 活动编号]` 的源入/源出必须属于该素材 `cuts`；段内半开、源入 < 源出。
4. **合成等长**：`Σ(源出−源入) === end−start`（广告替换等长节目）。
5. **全片区间不重叠**：中选选项两两半开不相交，端点相接（`[a,b)` 与 `[b,c)`）允许。
6. **活动唯一**：活动编号 0–11；同一选项内重复即候选不合法；跨选项的活动位掩码（12 bit）必须两两不交——一个多段选项会同时占用其全部活动。
7. **插播点至多一个选项**；数据里的 `required` 与页面勾选的「必播」、每个选项的「锁定」共同构成硬约束（同一插播点至多锁一个选项）。
8. **目标**：硬约束全部满足下总分最大；同分取按播出先后（= 中选区间按起点排序）列出的选项编号序列的字典序最小者，逐元素按编号数值比较，前缀较短者小。
9. **无解诊断二分**：
   - `candidate-invalid`：必播/锁定点没有任何合法候选（结构校验已把具体选项与原因列入红色清单）；
   - `global-conflict`：候选均合法，但区间 / 活动 / 锁定组合下无解，并给出强制项（锁定项 + 必播唯一候选）之间的**区间重叠对（含重叠长度）**或**活动共用对（含活动号）**取证。

## 求解算法（`js/engine.js`）

- 校验与规范化：一次遍历产出带错误码（`CUE_NOT_CONTAINED`、`ENDPOINT_NOT_MAIN_CUT`、`CLIP_BOUNDARY_NOT_CUT`、`LENGTH_MISMATCH`、`CAMPAIGN_DUPLICATE_IN_OPTION` 等）的 `Validation`，永不因畸形输入抛异常。
- 求解利用两个结构事实：活动掩码只有 2¹² 种 → 任意可行解至多 12 个中选选项；同一插播点的选项都包含同一 cue，天然区间互斥。
- 硬约束（必播未锁点 + 锁定点，总数 >12 直接判定无解）按 cue 序做带「活动掩码 + 区间屏障」剪枝的枚举；每个硬分配的叶子上，对其余**可选插播点**的合法选项跑**按起点排序 + `lowerBound` 跳转下一兼容位置的记忆化区间调度 DP**，状态仅 `(选项序号, 12 位活动掩码)`，键用 `k*4096+mask` 数值编码，DP 值携带 `(总分, 字典序最小序列)`。
- 各硬分配叶子的完整序列（硬选择 + DP 选择）统一按区间起点排序后，按 `(总分 desc, 序列 lex asc)` 取全局最优。
- 正确性由 `tests/run-core.test.js` 中 **600 组随机计划与暴力枚举对拍**（外加开发期 4000 组）保证：分数与字典序序列完全一致。

## 时间轴点查与导出

- 时间轴 SVG 含：主切点网格与刻度、cue 三角标记、**中选排期段**（节目原片中性色 / 广告按活动 12 色着色，多段选项逐片段上色）、**全部候选条**的贪心泳道装箱（合法按活动色低透明、中选高亮描边、锁定金色虚线、不合法红色虚线）、点查标记线。
- 点查映射 `mapProgramTime` 严格半开：`t ∈ [seg.start,seg.end)`；广告段按 clips 次序累计偏移，`源时标 = 片段源入 + (t − 节目段起点)`；片段边界（如 t=15）归下一段；广告右端点（如 t=30）归节目原片。验收例 `[0,40)` 插 `[10,30)`、片段 `[50,55)`+`[130,145)`：t=14/15/30 → **54 / 130 / 30**。
- 点击轨面或在「节目刻」输入 tick 均可点查；面板给出映射类型、源时标（tick 与 90kHz 时间码）、素材/片段/活动与算式。
- 导出 `break-splice-handoff.json`：`format: "break-splice-ledger/handoff"`，含节目切点、素材、原始 breaks、当前必播/锁定状态、最优 `score/sequence/selected/solveMs`、诊断、校验错误、以及覆盖 `[main首点, main末点]` 的 `segments`（每段 `start/end` 为节目窗，`sourceKind/sourceStart/sourceEnd/assetId/optionId/clipIndex/campaign` 为溯源）与 `coverage`（连续性自检）。页面「下载交接单」直接保存，「预览 JSON」可复制。

## 交互

- 导入：顶栏「导入 JSON」（文件选择）、「{} 粘贴 / 编辑 JSON」（模态文本框，可在当前计划上改坏数据再应用，解析错误保留当前计划）、整窗拖放；「↺ 载入小样」重置为内置小样。
- 台账：每个插播点有「必播」开关；每个选项有「🔓 锁定 / 🔒 已锁定」按钮（同点单选互斥）；不合法选项红底列出逐条原因且禁止锁定；中选/锁定/不合法有标签；「仅看问题 / 中选 / 锁定」筛选；校验清单与时间轴候选条可「定位」到台账行。
- 主题：深/浅色手动切换并记忆，默认跟随系统；响应式到 390px（时间轴在卡片内横向滚动，页面无横向溢出）。

## 目录

```
index.html            单页结构（顶栏 / 状态条 / 时间轴 / 台账 / 诊断 / 校验 / 交接单）
css/style.css         设计令牌、深/浅主题、响应式、时间轴与台账样式
js/sample-data.js     与 samples/break-splice-plan.json 一致的内置小样（file:// 兜底）
js/engine.js          校验、DP 求解、无解诊断、排期段、时标映射、交接单（UMD：浏览器全局 BreakSplice / Node module.exports）
js/app.js             页面控制器：渲染、事件、导入导出、SVG 时间轴与点查（window.BreakSpliceApp 供自动化）
samples/break-splice-plan.json  任务小样（90kHz 刻度，2 插播点 / 3 选项）
tests/run-core.test.js  25 项验收测试：AP1–AP7 全场景 + 600 组暴力对拍 + AP7 性能
tests/run-all.js      顺序跑全部 run-*.test.js（子进程隔离）
tests/ui-smoke.js     Playwright 真实浏览器冒烟（文件/粘贴/拖放导入、点击点查、锁定冲突、下载、响应式、主题）
```

## 测试

```bash
node tests/run-all.js        # 核心验收 + 随机对拍 + 性能（无需依赖）
node tests/ui-smoke.js       # 浏览器冒烟（使用全局已装的 Playwright 与本机 Chromium）
```

Node 侧也可直接调用引擎：

```js
const BS = require('./js/engine.js');
const plan = JSON.parse(require('fs').readFileSync('samples/break-splice-plan.json', 'utf8'));
const v = BS.validatePlan(plan);                 // v.ok / v.errors / v.breaks ...
const r = BS.solvePlan(plan, { required: {}, locks: [] });
// r.status === 'optimal'; r.score === 37; r.sequence === [11, 20]
const m = BS.mapProgramTime(v, r, 130000);        // { kind:'asset', sourceTime:40000, assetId:1 ... }
const h = BS.buildHandoff(plan, { required: {}, locks: [] }, r, v);
```

浏览器自动化可使用 `window.BreakSpliceApp.loadPlanObject(obj, name)`、`inspectTick(t)`、`setRequired(id, on)`、`toggleLock(optionId)`、`downloadHandoff()` 与 `getResult()/getHandoff()/getApp().geo`。

## 验收点对照

| 验收点 | 覆盖位置 |
| --- | --- |
| AP1 导入小样、切换必播/锁定、时间轴更新、点查源时标、下载交接单 | `tests/run-core.test.js` 小样组；`tests/ui-smoke.js` AP1/AP6 |
| AP2 不含 cue 的 `[10,20)`；总长 11 不等长；等长但端点不在素材切点 → 均不合法 | `run-core` AP2 组；ui-smoke AP2 |
| AP3 点25 活动0 `[20,30)`；点15 四候选（活动0 重叠活动 / `[10,25)` 区间重叠 / 选项内重复活动2 非法 / 活动3 唯一共存） | `run-core` AP3；ui-smoke 文件导入 AP3 |
| AP4 三窗同分 #8/#3 → 仅 #3；锁 #8 → 仅 #8；再锁抢活动的第三窗 → 全片冲突 | `run-core` AP4；ui-smoke AP4 真实点击 |
| AP5 两必播唯一选项重叠 1 单位 → 全片冲突；源出点改不存在切点 → 该选项单列不合法 | `run-core` AP5；ui-smoke 粘贴路径 AP5a/AP5b |
| AP6 `[0,40)` 插 `[10,30)` + 素材 `[50,55)`/`[130,145)`；14/15/30 → 54/130/30；导出覆盖且相接 | `run-core` AP6；ui-smoke 输入+真实 SVG 点击+下载解析 |
| AP7 120 窗 ×5、id=5i+o、活动 `(i+o)%12`、分 `1000·活动+i+1`、108/119 必播 → 8 s 内 `[540..595]`、67374 | `run-core` AP7（断言 <8000 ms）；ui-smoke UI 端到端计时 |
