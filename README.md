# 耳返混音台 · Mix-Minus Return Desk

直播导播用的**耳返校音网页**：嘉宾的一支话筒在总线里可能挂了两条发送，漏减一路就会在耳返里听到自己。本页按 `samples/return-mix-cases.zip` 内 `rules.txt` 的整数口径自行实现混音（不使用任何现成混音器 / Web Audio 混音节点），支持 60 秒（2,880,000 帧）与 2 万次增益改动规模。

纯静态、零依赖、零构建：浏览器直接打开 `index.html` 即可（内置案例以 base64 内嵌在 `js/case-data.js`，`file://` 下也有完整工作态）；也可以用任意静态服务器托管仓库根目录。

## 运行

```bash
# 方式一：直接双击 / 浏览器打开 index.html

# 方式二：本地静态服务（推荐，自动化校验也走这个）
python3 -m http.server 26510 --bind 127.0.0.1
# 打开 http://127.0.0.1:26510/index.html
```

页面默认载入随仓库的 `samples/return-mix-cases.zip` 同款案例（2 条 48 kHz 单声道 PCM16 源：`host` 延时 0、`guest` 延时 12；3 路发送；`program` / `host-ear` / `guest-ear` 三个返送；2 条增益改动）。

也可以导入其它同包格式案例：

- 「导入案例 ZIP」：选择 `return-mix-cases` 格式的 zip（支持 stored / deflate，浏览器内置 `DecompressionStream` 解压）；
- 「导入 JSON+WAV」：一次选择 `case.json` 与各 WAV（按文件名匹配）；
- 把 zip 或多个文件直接拖进窗口；
- 调用 `window.ReturnMixDesk.loadPackage(spec, files)` / `loadZipBytes(bytes)`。

## 需求与界面

| 需求 | 实现位置 |
| --- | --- |
| 选择耳返（≤8），每个耳返按源编号排除**全部同源发送** | 左列「① 选择耳返」标签页 + 路由/排除芯片；引擎 `createDesk` 的 `omitSet` |
| 查任意帧的源取样与增益 | 中列「⑥ 任意帧审计」：帧号输入框 / 滑杆 / 波形与增益图点击；源取样表（`n−delay`、轨外标记）、发送表（Q8 增益、倍率、取样帧、源样本、整数乘积）、返送汇总（Σ、÷256、舍入、限幅全过程） |
| 每路发送按源轨整数延时取样，轨外补零，延时可为负 | `sourceSampleAt` / `renderRange` 中 `idx = n − delay`，越界取 0 |
| 同帧同路只用文件末条改动；新渐变从旧增益当帧值接上；零长当帧生效 | `buildCurve`：同帧按文件顺序覆盖保留末条；分段链式 `g0` 取旧曲线在起帧的精确值；`L=0` 为阶跃段 |
| 渐变公式 `g + floor((target−g)·k/L)`（负向也向下取整） | `floorDivInt`（数学 floor），与 Python `//` 同口径 |
| 乘积求和只除一次 256，半格远离零取整，最后钳 ±32768 | `roundHalfAwayDiv256` + `clampI16`，每个返送每帧只做一次 |
| 试听 + 导出指定半开区间 WAV（48 kHz 单声道 PCM16） | Web Audio 播放 `renderRange` 的 Int16→Float32 缓冲；`encodeWavPcm16` 写 44 字节头；区间输入 / 波形拖选 |
| 从中段起播与整段渲染后裁出一样 | 渲染是全局帧曲线的纯区间求值：`renderRange(r,a,b) === renderAll(r).slice(a,b)`（测试含 10 定点 + 72 随机区间）；试听与导出走同一 `renderRange` |
| 60 秒 / 2 万改动 | 曲线分段 + 顺序游标 / 二分求值；AP5 规模用例（2.88M 源样本 + 20k 瞬切）编译+渲染 145 帧约 29 ms（Node） |
| 口径自检 | 右上角「口径自检」在浏览器内实跑题面 5 个验收点的 13 条断言并列出明细 |

其它可视化：整段波形（按像素列 min/max 聚合、区间框选、播放头）、24 路发送的 Q8 增益曲线（含改动菱形点与 ±256 原量参考线）、改动清单（标注「末条生效 / 同帧末条覆盖」与接续起点 `g₀`）、本帧各耳返输出条。

## 自动化接口（供校验脚本 / 二次开发）

页面加载后暴露 `window.ReturnMixDesk`（别名 `window.MixDesk`）；引擎本身是 UMD，Node 中可 `require('./js/mixer.js')`，浏览器中为 `window.ReturnMix`。

```js
const Mix = require('./js/mixer.js');           // Node；浏览器用 window.ReturnMix
const desk = Mix.loadPackage(caseJson, { 'host.wav': bytes, 'guest.wav': bytes });
desk.frames;                                    // 96000
desk.gainAt('host-aux', 24001);                 // 63（64 + floor(-32/3200)）
desk.frameAudit(24000);                         // 源/发送/各返送完整审计对象
desk.renderRange('host-ear', 0, 96000);         // Int16Array，已舍入+限幅
desk.renderWav('program', 23990, 24010);        // ArrayBuffer：48k mono PCM16 WAV
Mix.runAcceptanceSelfCheck();                   // AP1..AP5 合成用例，{ok, results}
```

页面侧 API：`ReturnMixDesk.selectReturn(id)`、`setFrame(n)`、`setRange(a,b)`、`audit(n)`、`renderRange(rid,a,b)`、`renderWavBytes(rid,a,b)`、`exportWav()`、`playFromFrame(n)`、`playRange()`、`stop()`、`loadPackage(spec, files)`、`loadZipBytes(bytes)`、`runSelfCheck()`；最近一次试听缓冲与导出字节分别在 `lastPreview` / `lastExport`。

关键 DOM 钩子：`#returnTabs .return-tab[data-return]`、`#frameInput` / `#frameSlider`、`#sourceAuditBody` / `#sendAuditBody` / `#returnAudit` / `#returnStrip`、`#rangeStart` / `#rangeEnd`、`#btnPlay` / `#btnStop` / `#btnAuditionRange` / `#btnExportWav` / `#btnSelfCheck` / `#selfCheckStatus` / `#errorBanner` / `#statusBar`、`#zipInput` / `#filesInput`、`#waveCanvas` / `#gainCanvas`。

## 验证

```bash
npm test                 # node --test tests/engine.test.cjs：6 组测试全绿
bash tools/browser-check.sh   # 起静态服务 + Playwright 11 步 E2E（需本机 Playwright/Chromium）
```

`tests/engine.test.cjs` 覆盖：

1. **题面五条验收点**（与校验口径同源的合成用例，`Mix.runAcceptanceSelfCheck` 亦被页面「口径自检」按钮共用）：
   - AP1：两轨相同 5 帧 `[4,8,12,16,20]`、原音量发送、延时 +2/−2、渲染 7 帧 → `[12,16,24,8,12,16,20]`；
   - AP2：同帧两条第 5 帧改动只留末条 4 帧渐变到 −64，从第 2 帧 8 帧渐变到 −256 的旧值 64 接续 → 帧 5..9 增益 `64,32,0,-32,-64`；另验证 `floor(-1/3)=-1`；
   - AP3：host 恒 20000 双发送 + guest 恒 10000 → 节目总线钳为 32767、host-ear 为 10000；同一源三个 128 发送对码值 ±1 → ∓2 / ±2（−1.5、+1.5 半格远离零）；
   - AP4：区间 `[6,10)` 与整段裁切均为 `[32,0,-32,-64]`；排除同源的 mute 耳返全 0；
   - AP5：60 秒恒定 256 源 + 20000 条帧 `144i` 的零长瞬切（偶 +256 / 奇 −256），末 145 帧首帧 256、其余 144 帧 −256，WAV 头为 48 kHz/单声道/PCM16。
2. 与独立 Python 参考实现 `tools/reference_mix.py` 的 oracle fixture 逐帧（13 个探针帧 `frameAudit` 深比较）、逐样本（24 个 s16）、逐字节（21 个 Python `wave` 写出的 WAV）一致。
3. 区间等价性质：3 个返送 × 10 个定点区间 + 72 个随机区间，`renderRange` 全部等于整段渲染切片。
4. 非法输入（未知返送/帧、区间越界、gain 超范围、omit 引用不存在源）给出明确错误。

`tests/browser-smoke.cjs` 用 Playwright + 本机 Chromium 验证真实页面：无 `pageerror`、DOM 探针单元格值、浏览器内引擎与 oracle 一致、耳返切换、UI 下载 WAV 与 Python 产物逐字节相同、AudioContext 缓冲钩子抓到的试听样本等于区间渲染、自检按钮全绿、ZIP(deflate)/多文件导入 AP1/AP2 全流程（含播放器缓冲即 `[32,0,-32,-64]`）、390 px 宽度无横向溢出、`file://` 直开可用。

重新生成派生制品（解包 zip → oracle fixtures → 内嵌案例数据 → 合成用例）：

```bash
bash tools/regen.sh
```

## 目录结构

```
index.html               单页骨架（中文控制台，语义化 + ARIA）
css/style.css            深色导播台主题，响应式（≤1180px 单栏，≤640px 手机）
js/mixer.js              纯整数混音引擎（UMD：浏览器 window.ReturnMix / Node require）
js/case-data.js          内置案例（case.json + 两个 WAV 的 base64，由工具生成）
js/zip.js                无依赖 ZIP 读取（stored + deflate-raw/DecompressionStream）
js/app.js                状态、Canvas 波形/增益图、Web Audio 试听、导入导出、自检、对外 API
tools/reference_mix.py   独立 Python 参考实现 / oracle 与 fixture 生成
tools/build_case_data.py 生成 js/case-data.js
tools/make_synth_cases.py 生成 AP1/AP2 浏览器合成案例
tools/regen.sh           从 samples zip 再生全部派生制品
tools/browser-check.sh   起服务并运行浏览器 E2E
tests/engine.test.cjs    Node 引擎测试（AP1–AP5 + oracle 比对 + 等价性）
tests/browser-smoke.cjs  Playwright 端到端冒烟
tests/fixtures/real/     Python oracle 产出的 audit.json / *.s16 / *.wav
samples/return-mix-cases.zip  任务提供的原始样本包（权威输入）
```

## 口径备注（实现中特别对齐的边界）

- 渐变取整是**数学 floor**：负分子如 `(-32)*1/3200` 在第 1 帧得到 −1 增量（增益 64→63），与 JS `Math.floor` / Python `//` 一致；不能用向零截断。
- 同帧同发送的多条事件先按文件位置折叠为末条，再按帧排序链式生效；被覆盖的早期事件不参与曲线（AP2 中第 5 帧的「瞬切到 400」因此被同帧 4 帧渐变覆盖）。
- 后一条渐变的起点 `g0` 是前一条曲线在**该帧**的精确公式值（可能落在旧渐变中途），保证交接帧连续。
- 混音端全程整数：增益 Q8 与 PCM16 样本相乘后累加，除以 256 与舍入只在每个返送每帧的最后发生一次；舍入为半格远离零（`±0.5 → ±1`），之后才钳位。因此 AP3 的三个 128 发送对样本 1 的 `Σ=384 → 1.5 → 2`，而不是逐路 `0.5→1` 后相加。
- 导出 WAV 与试听缓冲都来自同一个 `renderRange`；播放从中段起播时渲染的就是 `[播放帧, 结束帧)` 的区间，天然等于整段渲染后裁切。
