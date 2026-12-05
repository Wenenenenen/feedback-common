# 展厅光照候选复用 · 校验台

一个纯静态网页，用来校验「展厅光照候选复用」的两阶段加权选样实现：镜头挪动后防止旧表面串光、
像素扫描顺序固定、LCG 随机字按固定槽位消耗、精确整数比较（等号保留原样本）、零权候选仍计数、
遮挡只置零最终亮度而样本继续供下一帧使用。

- 零运行时依赖、零第三方库；**两阶段加权选样为手写**，没有使用任何现成的蓄水池采样库。
- 引擎使用 `BigInt` 做 `r × weight < w × 2³²` 的精确整数比较（乘积可能超过 `Number.MAX_SAFE_INTEGER`）。
- 内置 `samples/light-reuse-cases.zip` 中的样例（4×2 × 3 帧，seed=1729），打开页面即算即看；
  也可导入任意符合 `format.md` 的 `scene.json`（按钮选择或拖入页面）。
- 规模目标：各帧累计 ≤ 240 000 像素、固定 8 盏灯；本机（Node 22 / 无头 Chromium）240 000 像素、
  1 680 000 个随机槽的全帧重算约 **0.28–0.6 s**，远低于 8 秒预算。

## 启动

推荐用静态服务器（部分浏览器对 `file://` 的本地文件有限制；本项目用经典脚本、样例已内嵌，
直接双击 `index.html` 也能运行）：

```bash
# 方式一：Python 内置服务器
python3 -m http.server 8123
# 打开 http://127.0.0.1:8123/

# 方式二：npm 脚本（无需 npm install，package.json 无依赖）
npm run serve
```

页面左侧可：改种子（uint32，回车或点「应用种子并重新计算」，🎲 随机）、上一帧/下一帧、
滑块、直接跳帧、跳到末帧；切换亮度热力图 / 表面编号 / 阶段一灯号 / 阶段二灯号视图与归一化方式；
导出**当前帧**逐像素 JSON（或复制到剪贴板）；运行「抽检回放 200 像素」页内自检；
一键生成 24 万像素满额压测场景。

点击画布像素，右侧检查器展示该像素：

- 输入事实：`surface`、`prev` 映射与表面匹配结果、两个有序本地灯、8 灯整数分、`visible` 位图；
- **阶段一 temporal**（本地两槽 + `prev` 对应像素的上一帧第二阶段记录，3 槽/像素）的
  `light / weight / count / gain（归一权重）`；
- **阶段二 spatial**（以本像素整个阶段一记录为起点，按左→右→上→下读取四邻阶段一快照，
  4 槽/像素，越界槽也消耗随机字）的同样四个字段，以及 `brightness256` 与 `÷256` 显示亮度；
- 7 个槽的逐槽审计轨迹：消耗的随机字 `r`（十进制+十六进制）、`n/w`、累加前后的 `W/C`、
  精确比较两侧大整数与判定、是否换灯、来源与表面匹配说明；
- 用存储的随机字重放该像素并与存储记录比对的一致性徽标。

## 导出格式

点「导出当前帧逐像素 JSON」下载 `<数据集>-frame-<f>.json`，顶层与 `format.md` 一致：

```json
{
  "frame": 0,
  "width": 4,
  "height": 2,
  "pixels": [
    {
      "temporal": { "light": 1, "weight": 1792, "count": 2, "gain": 179 },
      "spatial":  { "light": 1, "weight": 7552, "count": 6, "gain": 251 },
      "brightness256": 10040
    }
  ]
}
```

未选中灯时 `light` 为 `null`；`pixels` 严格按输入行优先顺序。导出对象同时挂在
`window.__lastFrameExport`（每次切帧/重算后更新为当前帧）。

## 自动化接口

页面暴露 `window.LightReuseApp`（别名 `window.__lightReuse`），便于脚本/评测驱动：

```js
LightReuseApp.getState();                 // 数据集、种子、尺寸、帧数、累计像素、当前帧、选中、耗时
await LightReuseApp.setSeed(1321480993);  // 改种子并全帧重算
LightReuseApp.gotoFrame(2);               // 跳帧（结果已全部算出）
LightReuseApp.selectPixel(0);             // 选中像素并刷新检查器
LightReuseApp.getFrameExport(0);          // 取任意帧的导出对象（与下载文件同构）
LightReuseApp.loadSceneObject(sceneObj, 'my-scene.json'); // 直接载入场景对象
LightReuseApp.loadStressScene();          // 内置 4×300×200=240000 像素压测场景
LightReuseApp.downloadCurrentExport();   // 触发下载
await LightReuseApp.runSelfCheck();       // 200 像素回放一致性抽检
```

引擎本身也是 CommonJS 模块：`const Engine = require('./app/engine.js')`，
提供 `computeScene(scene)`、`exportFrame(scene, res, f)`、`replayPixel(scene, res, f, i)`。

## 算法与约定对照（实现要点）

严格按 `samples/light-reuse-cases.zip` 内 `format.md`：

1. **随机状态连续**：初值 `seed >>> 0`；每个槽先
   `r = (1664525*r + 1013904223) mod 2³²`（`Math.imul` + `>>> 0` 保证 32 位精确），
   再用新 `r` 比较。每帧先按输入顺序跑完所有像素的阶段一（每像素 3 槽），
   再跑阶段二（每像素 4 槽）；缺失、越界、跳过、零权槽**都消耗一个字**；各帧共用状态。
2. **加权选样（手写蓄水池更新）**：候选 `(light, n, w)` 先 `weight += w; count += n`，
   再仅当精确整数比较 `r × weight(加权后) < w × 2³²` 成立时把 `light` 换成候选灯；
   严格 `<`，**等号保留原样本**；`w = 0` 不换灯，但 `n` 照常计入 `count`。
3. **gain（题面称「归一权重」）**：阶段结束选中灯时
   `gain = min(4096, floor(weight / (count × p)))`，`p` 为当前像素对该灯的整数分；无选中为 0。
4. **同表面借样 + 来源封顶**：阶段一第 3 槽借上一帧 `prev` 像素的**第二阶段**记录；
   阶段二 4 槽借本帧**第一阶段完整快照**的左/右/上/下记录。无来源、表面号不同、来源灯 `null`
   时贡献为 0；否则 `n = min(8, 来源 count)`，`w = n × 来源 gain × 当前像素对来源灯的分数`
   （`w` 可为 0，仍加 `n`）。
5. **亮度与遮挡**：`brightness256 = 8 × gain × p`，仅当阶段二选中灯在当前像素 `visible`
   位图中对应位为 1；否则为 0。遮挡不改阶段二记录，该记录仍被下一帧阶段一借用。

## 目录

```
index.html              页面结构（三栏：控制 / 画布 / 像素检查器）
app/engine.js           纯逻辑引擎（浏览器全局 + Node CJS 双用，TypedArray 紧凑存储）
app/ui.js               渲染、交互、检查器轨迹、导出、自动化 API
app/styles.css          深色校验台样式（含 ≤1240px / ≤820px 响应式）
app/sample-scene.js     由 samples/light-reuse-cases.zip 自动生成的内嵌样例
tools/reference.py      独立 Python 任意精度参考实现（预言机，仅用标准库）
tools/build_sample.py   从 zip 重新生成 app/sample-scene.js
tools/verify.js         JS 引擎 ↔ Python 预言机 245 万+ 断言差分（含边界用例与满额性能）
tools/rubric_check.js   任务验收用例（7 组精确场景 + 题面期望值，47 条断言）
tools/browser_check.js  Playwright 真实浏览器 E2E（点击/导出下载/上传/改种子/压测/移动端）
samples/light-reuse-cases.zip  题面样例与整数运算约定（原始素材）
work/                   验证产物与解压副本（git 忽略，可重新生成）
```

## 验证结果

- `node tools/verify.js`：内置样例、7 组随机/边界场景（零分、零可见、表面不一致、seed 边界、
  1×1、32×16×6 等）与 240 000 像素满额场景，逐像素比较两份阶段记录、`brightness256`
  与全部 1 680 000 个随机字；并校验等号严格性、零权计数、种子确定性。
- `node tools/rubric_check.js`：完整复现验收要点中的精确构造（3×1 两帧表面封顶
  `[8,2,6] / [2048,512,1536]`；三帧 gain 链 `C20 W2560 G128` → 中间像素
  `C10 W7168 G102 B5712`；零权计数 `C4 W2560 G128 B5120`；种子 `1321480993` 第 5 随机字
  恰为 `2147483648` 的等号场景与 `1321480994` 翻转；遮挡置零后次帧复用 `C4 W3072 G128 B6144`；
  跳帧导出稳定），全部通过且与 Python 预言机一致。
- `node tools/browser_check.js`（需全局 Playwright 与缓存 Chromium；脚本会自动回退到
  `~/.cache/ms-playwright` 下的 Chromium）：真实页面中导出 JSON 与预言机逐像素一致、
  鼠标点击命中 (0,0) 并显示 7 槽轨迹、下载文件正确、文件上传场景可用、改种子结果同步、
  浏览器内 24 万像素重算约 0.28–0.37 s、页内自检通过、390px 移动端无横向溢出、零页面错误。

> 重新生成内嵌样例：`python3 -I tools/build_sample.py`。
> 运行 Python 参考实现：`python3 -I tools/reference.py <scene.json> <out.json>`。
