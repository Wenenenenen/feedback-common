# 耳返校准台 · Mix-Minus Return Desk

直播导播耳返校音网页：加载案件包（`case.json` + 48kHz 单声道 PCM16 WAV + 路由/改动），
**按包内 `rules.txt` 的整数语义自研混音**（不使用任何现成混音器 / WebAudio 混音节点），
核查“嘉宾一支话筒在总线里挂了多条发送、漏减一路就会在耳返里听到自己”的 Mix-Minus 路由问题。

支持 60 秒（2,880,000 帧）、8 源轨 / 24 发送 / 8 返送、20,000 条增益改动；
可选择耳返、查询任意帧的源取样与各路增益、试听、导出指定半开区间的 48kHz 单声道 PCM16 WAV。

## 打开方式

- **直接双击 `index.html` 即可**（内置 `cases/case1` 已以 base64 内嵌到 `js/default-case-data.js`，
  无需服务器、无网络依赖；`file://` 下已用 Playwright 验证可加载、可查询、可导出）。
- 或起一个本地静态服务：

  ```sh
  npm run serve            # 默认 http://127.0.0.1:8765/
  # 等价：node tools/serve.js 8765
  ```

- 加载其它案件：点「📂 加载案件文件夹」选择解压后的案件目录（含 `case.json` 与 WAV），
  或点「📦 加载 ZIP 包」直接选择 `return-mix-cases.zip`（浏览器内用原生
  `DecompressionStream('deflate-raw')` 解包，无第三方库）；也支持把文件夹 / ZIP 拖入页面。

## 混音语义（与案件包 rules.txt 逐字一致）

1. `frames` 为输出总帧数（48 kHz，最长 60 s）。编号为唯一字符串。
2. 源轨在输出帧 **n** 取源帧 **n − delay**；`delay` 为整数帧、可为负；源轨范围外补 **0**。
3. `gain` / `target` 为有符号 **Q8 整数**，范围 −512..512，**256 = 原音量**。
4. 长度 **L > 0** 的改动：起帧 s 取旧增益 g；第 s+k 帧取
   `g + floor((target − g)·k / L)`；s+L 帧达到 target，此后保持。
   注意负数按数学 `floor`（例如 256→0、L=10 的第 1 帧是 230 而不是 231）。
5. 长度 **L = 0**：从 s 帧直接取 target（当帧生效）。
6. **同帧同发送**的多条改动先按文件位置选**末条**，再生效；
   构建新改动起点时，先把旧渐变在该帧的值补齐作为新渐变的 g（链式接上，重叠渐变连续）。
7. 每个耳返按 `omit` 中的**源编号**排除**全部同源发送**——同一支源轨挂的多条发送会一起剔除。
8. 剩余发送做整数累加 `acc = Σ(源取样 Int16 × Q8 增益)`；**只除以一次 256**，
   半格**远离零**取整（`±128/256` 入到 ∓/± 外侧），最后钳到 −32768..32767。
9. 试听与导出均为 48 kHz 单声道 PCM16；导出区间左闭右开 `[start,end)`，任意非空子区间。
10. 渲染是帧纯函数：任意区间直接渲染的结果与整段渲染后切片**逐位一致**，
    因此“从中段起播”（整段渲染后用 AudioBuffer 偏移播放）与“导出中段区间”都等于整段裁剪。

## 页面功能

- **案件装载**：内置 case1 一键载入；文件夹 / ZIP / 拖放三种方式加载任意合规案件；
  顶部 chips 显示采样率、帧数、时长、路由规模与改动去重数；错误有横幅 + toast。
- **耳返选择**：卡片式选项卡，显示每个返送的 `omit` 源、被排除/纳入的发送数
  （如 `guest-ear` 排除源 `guest` → 该嘉宾耳返只保留 host 的两路发送）。
- **传输试听**：播放/暂停/停止、逐帧 ±1（Shift + 方向键 ±0.1s）、时间轴滑块、跳帧输入；
  播放头由 AudioContext 时钟驱动并在波形/增益图上实时移动；试听缓冲就是该耳返的整段 PCM16 渲染，
  从中段起播使用 `AudioBufferSourceNode.start(0, offset)`，与整段裁剪结构同源。
- **时间线图**：
  - 「返送波形」：整段渲染的 min/max 峰值包络 + 零轴，琥珀色标出导出区间；
  - 「发送增益曲线 (Q8)」：每路发送一条曲线，有效改动起点画菱形（零长为方块），
    被当前耳返排除的同源发送置灰；图例实时显示各发送在当前帧的 Q8 增益；
  - 点击/拖动图表定位任意帧，hover 显示帧号/时间/该帧输出。
- **帧探针**：输入任意帧 n，表格列出每条源轨的 `n−delay` 源帧、Int16 取样、轨内/补零状态；
  每路发送的当前 Q8 增益、倍率、乘积、渐变阶段（k/L、g→target、保持/零长）、
  以及在当前耳返中是「纳入累加」还是「同源排除」；摘要条给出 `Σ乘积 → 半格舍入 → 钳幅 PCM16 → dBFS`。
  另有有效改动下拉与「‹ 事件 / 事件 ›」按钮在 2 万条改动中跳转。
- **导出 WAV**：起止帧输入 + 整段 / 前 1 秒 / 当前帧起 1 秒 / 当前帧 ±0.5s 快捷区间，
  显示帧数与时长、文件名预览、分块渲染进度，下载 44 字节头的 PCM16 WAV。
- **区间一致性自检**：页面内对当前耳返比较整段渲染与若干子区间（含导出区间）逐位结果。
- 明暗双主题（记忆选择）、响应式到 390px 窄屏、键盘快捷键（空格播放/暂停、←/→ 逐帧）。
- 自动化/评测钩子：`window.ReturnDesk` 暴露 `model / loadPack / selectReturn / seek / inspect / render / exportBuffer / parity`。

## 文件结构

```
index.html                 页面结构
css/style.css              控制台风格样式（明暗主题、响应式）
js/return-engine.js        自研整数混音引擎（UMD，浏览器 <script> 与 Node require 通用，零依赖）
js/default-case-data.js    由 cases/case1 生成的内置案件（case.json + WAV 的 base64，自动生成）
js/app.js                  页面逻辑：装载/UI/Canvas/WebAudio/导出/拖放/ZIP
cases/case1/               案件包：case.json、rules.txt、host.wav、guest.wav（源自 samples/return-mix-cases.zip）
tools/ref_render.py        独立 Python 参考渲染器（与 JS 引擎不共享代码；有 numpy 时 int64 向量化）
tools/make_stress_case.py 生成 60s / 8 源 / 24 发送 / 8 返送 / 20000 事件压力案件
tools/build_default_case.js 重新生成 js/default-case-data.js
tools/serve.js             无依赖静态服务器（也导出 createServer 供 e2e）
tools/e2e_playwright.js    真实 Chromium 端到端自检（37 项，含导出 WAV 与 Python 参考切片逐字节比对）
test/run-tests.js          引擎测试（64 项快速语义 + case1 全帧/全曲线与 Python 参考比对；--stress 加 7 项规模比对）
work/                      （gitignore）解压沙箱、生成的压力案件与参考输出，可由脚本重建
samples/return-mix-cases.zip  任务原始压缩包
```

## 测试与验证

```sh
node test/run-tests.js            # 64 项：手工预算语义 + case1 与 Python 参考逐帧比对
node test/run-tests.js --stress   # 再加 60s/20k 压力案件：24 条增益曲线(6912 万样本) + 8 返送全量逐位比对
node tools/e2e_playwright.js      # Playwright 浏览器 E2E（需全局 playwright 与 ~/.cache/ms-playwright Chromium）
node tools/build_default_case.js # 改动 cases/case1 后重建内置数据
```

已在本机验证（2026-12-07）：

- `node test/run-tests.js`：**64/64 通过**；case1 的 3 返送 × 96,000 帧 PCM、3 路增益曲线、
  15 个探针帧 × 3 返送的完整逐路数据与 `tools/ref_render.py` 参考**零差异**，导出 WAV 载荷与参考 raw 逐字节相同。
- `node test/run-tests.js --stress`：**71/71 通过**。压力案件含 20,000 事件（去重后 19,754 时间线段、
  240 组同帧相邻重复、6 条文件末尾迟到同帧覆盖、重叠渐变链式接上、负延时、短轨补零、±512 Q8 边界与限幅、
  全排除空混音）；JS 与 numpy 参考在全部 24 条增益曲线和 8 个返送上**逐位一致**；
  最重返送（24 路全纳入，288 万帧）Node 渲染约 1.2–1.7 s，编译约 0.1 s。
- `node tools/e2e_playwright.js`：**37/37 通过**，覆盖 DOM 探针数值、omit 排除方向、
  事件跳转、下载 WAV 与 Python 参考 `[1000,5000)` 切片逐字节一致、页面一致性自检、
  WebAudio 整段缓冲与播放头前进、浏览器内直接加载原始 ZIP、明暗主题、390px 无横向溢出、无控制台错误。
- `file://` 直接打开验证：模型就绪、探针数值正确、无控制台错误。

## 性能设计

- 渲染热循环全部为整数运算（`Int16Array` 源样本 + Q8 整数增益 + 整数 floor 除法），
  每路发送维护随帧推进的段游标，时间线查询为二分 + 游标推进；任意帧探针 O(发送数)。
- 60s 整段渲染按 5 秒分块并 `setTimeout(0)` 让出主线程，带进度回调；整段 PCM 缓存复用给波形、试听与自检。
- 不引入任何音频/混音第三方库；ZIP 解压只用浏览器原生 `DecompressionStream`。
