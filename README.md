# 三分频交付台（fixed-crossover-null）

三分频音效交付网页：把 48 kHz 单声道 PCM16 录音按 `filters.json` 里两条对称奇长整数低通
拆成 **低 / 中 / 高** 三条码流，页面上可选半开试听区间、逐帧查看三路码值与合计、
核查恒等关系，并导出三条单声道 **PCM32 WAV**。卷积全部手写（`src/core.js`），
不调用 WebAudio 分频、不使用任何现成分频器 / FIR 库。

题面案例包：`samples/crossover-cases.zip`（内含 `desk.wav`、`filters.json`、`约定.txt`）。
页面打开后会自动载入该示例（http 下走 `fetch`；`file://` 双击打开时自动回退到
`src/sample-b64.js` 的内嵌副本）。

## 运行

```bash
python3 -m http.server 8131     # 然后打开 http://127.0.0.1:8131/
# 或直接双击 index.html（file:// 亦可：示例走内嵌副本，计算自动回退主线程）
```

```bash
npm test            # 10 项核心/对拍测试 + 4 项 Playwright 浏览器端到端（无浏览器时 UI 测试自动跳过）
npm run test:core   # 只跑 Node 核心测试
npm run build      # 由 src/core.js + src/worker.entry.js 生成 src/worker-source.js，并刷新内嵌示例
npm run oracle     # 用独立 Python 整数参考实现重新生成 tools/expected 夹具与 oracle WAV
npm run bench      # 120 万帧 × 两条 257 抽头的性能冒烟
```

环境：Node ≥ 18（开发与对拍用 Node 22）、Python 3.12（仅 oracle / 夹具）、
可选 Playwright + Chromium（`tests/ui.test.mjs` 会自动从全局 node_modules 解析）。

## 严格实现的约定（与案例包内《约定.txt》一致）

- 输入：48 kHz、单声道、PCM16 WAV；最多 **1,200,000** 帧。
- `low` / `high`：低分频点 / 高分频点处的低通，对称奇长整数数组，长度 ≤ **257**；
  逐项除以 **32768** 得系数；整数和为 32768（直流增益 1），绝对值和 ≤ 262144。
- `D = max(dLow, dHigh)`，其中 `d = (长度 − 1) / 2` 为半长。
- 对半长 `d` 的数组，输出帧 `n` 的第 `k` 个抽头读取原轨坐标
  **`n − D + d − k`**；对齐干声读取坐标 **`n − D`**。
  即两条滤波器的中心抽头与干声对齐到同一点 `n−D`，较短的高边低通按较长滤波器的
  群延迟 `D` 补齐偏移。
- 边界：`zero` 域外读 0；`loop` 按**原轨长度 N** 取非负模 `((p % N) + N) % N`。
- 全轨输出与输入等帧（`n = 0 … N−1`）。

### 三路码值与舍入（剪辑点“多出一个码”的根因处理）

记两路卷积的整数分子为 `Lnum = Σ hLow[k]·x[coord]`、
`HlpNum = Σ hHigh[k]·x[coord]`（系数分母均为 32768）：

```
L = roundHalfAway( Lnum / 32768 )                 # 低路：低边低通，从未舍入值取整
H = roundHalfAway( (dry·32768 − HlpNum) / 32768 ) # 高路：对齐干声 − 高边低通，再取整
M = dry − L − H                                   # 中路：对齐干声 − 已取整的两路
```

- 舍入在**整数分子**上完成：余数 `r = |num| mod 32768`，`2r ≥ 32768` 即进位，
  等号 `r = 16384`（恰好半整数）时向**远离零**方向取整（如 `−1554.5 → −1555`）。
  不经过浮点 `Math.round`，因此不存在 tie 在二进制浮点上抖动导致的 ±1 码。
- 中频是残差，所以每帧恒有 **`L + M + H === dry`**（整数恒等）。合回三路与对齐干声
  逐码相等，剪辑点附近不会多出 / 丢失码值。示例录音中低路有 1350 帧、高路有 1280 帧
  恰好落在半整数上，全部按上述规则确定性取整。

### 选区与整轨逐码相同

区间用零基帧号、**左闭右开 `[a, b)`**。区间只决定试听、表格分页与导出的帧窗口；
所有码都来自对**整条原轨**的同一次计算（边界规则也按原轨长度），选区导出只是
整轨 `Int32Array` 的同一段切片。页面“独立重算当前选区并逐码比对”按钮与
`tests/core.test.mjs` 的 `verifySelection` 会用独立路径复核 `[0,1]`、`[0,3]`、
边界邻域、`[100,300]`、末尾区间等。

### 导出尺度

三条导出 WAV 均为单声道 48 kHz、**PCM32（32-bit 整数）**，码值直接写原录音的
整数码单位（不缩放、不限幅）；试听时按 `码值 / 32768` 送 WebAudio，
即“每一码对应原 PCM16 的一码幅度”，合计同尺度。文件名形如
`desk.zero.low.pcm32.wav`（整轨）或 `desk.zero.mid.sel-100-250.pcm32.wav`（选区）。

## 页面功能

- **案例包**：一键载入内置示例 ZIP；导入任意同结构 ZIP（自带中央目录解析 +
  `DecompressionStream('deflate-raw')` 解压）；也可分别选择 WAV 与 `filters.json`；
  校验失败给出精确错误并保留上一次有效结果。
- **边界切换**：零填充 / 整轨循环分段控件，两种模式结果各自缓存，切换即时。
- **对齐与滤波器**：N、D、dLow/dHigh、群延迟毫秒、抽头系数与求和 / 绝对值和，
  以及案例内《约定.txt》原文。
- **试听区间**：Canvas 合计波形（按像素列 min/max 桶，120 万帧也只扫一遍），
  拖拽框选 / 单击查帧；起、止帧数字输入与时间读数；全轨 / 开头 256 / 末尾 256 预设；
  WebAudio 按所选声道与区间播放、可循环、带播放头。
- **码值表**：区间内分页（每页 200 行）列出帧号、帧级秒时间、L/M/H/Σ 与
  `Σ−干声`；精确半整数帧带黄点；单击行送入单帧追溯；支持跳帧与“下一舍入半整数”。
- **单帧追溯**：该帧两路每个抽头的 `k / 系数 / 原轨坐标 / 样本 / 乘积`，
  整数分子、未舍入值、余数、tie 判定与取整结果，以及中频残差和合计核对。
- **一致性核查**：整轨恒等扫描、tie 统计、边界 / D 信息、选区逐帧核查、
  可选的独立重算比对。
- **导出**：整轨 / 当前选区范围；低 / 中 / 高三个独立按钮或一键三条；
  导出日志记录文件名、帧数与字节数。
- 浅色 / 深色主题（跟随系统并可手动切换、记忆），响应式布局，无外部网络依赖。

计算在 Web Worker（`src/worker-source.js`，由 core 拼接生成）中进行并回报进度；
Worker 不可用时（如 `file://` 限制）自动回退主线程分块前的同步核心。
满规模基准（Node 22，N=1,200,000、两条 257 抽头）：零填充约 1.4 s、循环约 2.7 s。

## 代码结构

```
index.html               页面结构（经典脚本，file:// 可开）
src/core.js              数值核心（UMD：浏览器全局 CrossoverCore / Node module.exports）
                         校验、精确舍入、按约定索引卷积、inspectFrame、identityCheck、
                         verifySelection、PCM 尺度文件名等
src/wav.js               PCM16 解析与 PCM32 编码 / 回读（无依赖）
src/zip.js               ZIP 中央目录读取 + deflate-raw 解压（并发泵，规避背压死锁）
src/app.js               界面状态、Worker RPC 与主线程兜底、Canvas、表格、追溯、播放、导出
src/styles.css           设计系统（浅 / 深色、响应式）
src/worker.entry.js      Worker 消息入口（与 core 拼接为 worker-source.js）
src/worker-source.js     【生成】Worker  bundle
src/sample-b64.js        【生成】内置示例 zip 的 base64 内嵌副本
tools/build.mjs          生成 worker-source.js 与 sample-b64.js
tools/oracle.py          独立 Python 整数参考实现 + 夹具 / oracle WAV 生成
tools/run-core.mjs       用 src 模块跑案例并导出 WAV（与 oracle 对拍用）
tools/bench.mjs          满规模性能冒烟
tools/ui-debug.mjs       浏览器调试脚本（控制台 / 状态 / 截图）
tests/core.test.mjs      Node 测试：舍入、手算边界案例、tie、校验、
                         与 Python 夹具逐码对拍、WAV 逐字节一致、选区等价、ZIP/内嵌副本
tests/ui.test.mjs        Playwright 端到端：自动载入、DOM 码值、追溯、边界切换、
                         选区与导出对拍、ZIP 导入、试听、无页面错误
tools/expected/          Python oracle 夹具 case-expected.json 与 wav/*.pcm32.wav（测试依赖）
samples/crossover-cases.zip  题面案例包（唯一输入素材）
```

## 独立验证

- `tools/oracle.py` 用纯 Python 整数运算按《约定》另写一遍卷积与半整数远离零舍入，
  生成 `tools/expected/case-expected.json`（两边界全帧 L/M/H/dry 与 tie 帧号）
  和 6 个 PCM32 WAV。
- `tests/core.test.mjs` 经页面同款 `src/zip.js + src/wav.js + src/core.js` 读真实
  ZIP 跑完整管线，与夹具**逐码**一致；JS 编码的 PCM32 WAV 与 Python oracle 产物
  **逐字节相同**（含 WAV 头）。
- `tests/ui.test.mjs` 用真实 Chromium 驱动页面：从 DOM 读数核对已知码
  （如 zero 帧 9 低路 `−1555`、loop 帧 0 合计 `−2691`），截选 `[100,250)` 后
  下载的选区 PCM32 与 oracle 切片逐码一致，一键导出的整轨三条与 oracle 全帧一致。
- 手算小案例（1 抽头低通 + 3 抽头高通、N=4）覆盖 zero/loop 边界坐标与模运算；
  构造的 `±0.5` tie 案例验证远离零方向。
