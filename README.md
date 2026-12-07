# 随参考相位去嗡校音台 · Hum Coherent Subtractor

转录台电源嗡声会随负载/时间漂移，固定频点陷波会把同频段乐声一起削掉。本页面对
`hum-phase-cases.zip` 中的 **8 kHz 单声道 PCM16 录音 + 锁相段 + 逐帧参考相位**，
按包内 16 行 × 6 列定点基表，对每个锁相段**独立联合拟合直流与最多三组谐波**，
用参考相位逐帧重建漂移的嗡声并做相干扣除；页面提供原音/残差双波形、A/B 试听与
**同一份处理结果**的 PCM16 WAV 导出。全程不调用任何现成去嗡/陷波接口。

## 运行

```bash
./scripts/start.sh 8000        # 或 npm start -- 8000；默认端口 8000
# 打开 http://127.0.0.1:8000
```

`scripts/start.sh` 等价于在仓库根目录执行 `python3 -I -m http.server <port> --bind 127.0.0.1`。
页面在 http(s) 下会自动 fetch 并载入 `samples/hum-phase-cases.zip`
（评测脚本常用任意端口，如 `./scripts/start.sh 30911`）。

也可以直接用浏览器打开 `index.html`（`file://` 下不会自动 fetch 样例）：
用拖放区或“点击选择文件”载入 ZIP，或**多选** `transfer.wav` 与 `reference.json`。
ZIP 解包在浏览器内完成（原生 `DecompressionStream('deflate-raw')`，Node 测试走 `zlib` 兜底）。

## 自检

```bash
./scripts/selfcheck.sh         # node --check 三个 JS + node --test
# 或 npm test / npm run check
```

`tests/hum-core.test.cjs`（Node 内置 test runner，无第三方依赖）覆盖：

- 样例 ZIP 解析、JS 核心输出与独立 Python `Fraction` 参考黄金文件
  `tests/fixtures/sample-expected.wav` **逐样本一致、编码 WAV 整文件逐字节相同**；
- 四个刻意构造的半整数舍入点（帧 20/60/72/7959，半整数远离零）；
- 奇异段（标定仅单一相位 → 秩 1 < 5）标记 `singular` 且整段逐帧原样保留；
- 空标定回退整段、重叠/相邻区间并集只计一次且与合并区间结果等价；
- 多段独立拟合不同系数、段间未锁相间隙原样透传、段内扣净；
- fade 权重公式逐点（端点 0、fade 外 1、线性值）、`fade=0` 权重恒 1；
- 越界样本 PCM16 限幅、WAV 编解码往返、输入校验（采样率/60 s/phase 长度/段重叠/标定越界）；
- 60 秒（480000 帧）H=3 三段性能预算（本机 Node 约 0.8 s）。

浏览器端 Playwright 自检（可选，需全局 playwright 与缓存 chromium）：

```bash
python3 -I tools/gen_qa_cases.py          # 生成奇异段/多段 QA 包到 work/analysis/qa-cases
./scripts/start.sh 30911 &
QA_BASE=http://127.0.0.1:30911/ node tools/browser_qa.cjs
```

它验证自动载入、`body[data-case-ready="1"]` 钩子、段卡片/系数表、画布像素、
悬停逐帧读数、blob 试听、浏览器导出与黄金 WAV 逐字节一致、UI 重叠标定并集、
H=3 重处理、上传奇异段/多段 ZIP 的标记与透传、明暗主题与控制台错误。

黄金文件可用包内 ZIP 重新生成（md5 应保持不变）：

```bash
npm run golden   # python3 -I tools/ref_process.py --zip samples/hum-phase-cases.zip ...
```

## 页面使用

1. **载入**：自动载入内置样例，或拖入/选择自己的案例 ZIP（也可多选 WAV + JSON）。
   不符合 8 kHz / 单声道 / PCM16 / ≤60 s（480000 帧）会给出明确错误。
2. **拟合设置**：选择谐波组数 H=1..3，默认取包内 `reference.json.harmonics`（样例为 2）。
   切换后所有段立即重新独立拟合。
3. **段报告**：每段显示 `[start,end)`、fade、标定并集、标定帧数、设计秩/列数、
   半整数舍入点数、实际扣减 RMS，以及 `[DC, h1cos, h1sin, h2cos, h2sin, h3cos, h3sin]`
   系数（精确分数见 `title`）与折合 PCM 幅度。可增删标定区间（整数帧、左闭右开、
   必须在段内；重叠自动并集去重）或一键恢复包内标定，改动即重算。
   秩不足的段显示红色“方程无唯一解 · 整段原样保留”，波形带红色叠加。
4. **波形**：上为原音、下为残差，两图共用同一对称 PCM 码纵轴；叠加段背景
   （绿=唯一解/红=无解）、标定区间顶部蓝条、fade 边界琥珀虚线、段标签。
   鼠标移动有十字线与逐帧读数（帧号/时间/原码/残差/所在段与权重），点击波形把
   试听跳转到该帧；支持明暗主题（跟随系统或手动切换）与窄屏布局。
5. **试听与导出**：`试听原音` / `试听残差` 用同一 `<audio>` 切换两份由当前
   Int16 结果编码的 WAV blob；`导出处理后录音 WAV` 下载
   `<wav名>-dehum.wav`（44 字节头、PCM16、8 kHz、单声道），**与残差波形和
   残差试听是同一份数组**，不存在“试听一个版本、导出另一个版本”。

## 输入契约（与包内 `约定.txt` 一致）

`reference.json`：

```json
{
  "basis": [[256,0,256,0,256,0], "... 共 16 行，每行 6 列整数 ..."],
  "phase": [0, 1, 2, "... 与录音等长，取值 0..15 ..."],
  "harmonics": 2,
  "segments": [
    { "start": 0, "end": 8000, "fade": 80,
      "calibration": [[100, 1300]] }
  ]
}
```

- `basis`：16 个相位索引行；列按谐波 1..3 的余弦、正弦交替排列，
  数值为 `round(256·cos/sin)` 的定点表。取前 `2×harmonics` 列，
  另加一列全 1 直流列，构成设计矩阵 `X = [1, basis[phase[n]][0..2H-1]]`。
- `phase[n]`：第 n 帧的参考相位行索引（锁相输出的量化相位），录音与 phase 等长。
- `segments`：锁相段，整帧左闭右开、互不重叠；`fade` 为非负整数；
  `calibration` 为可选的标定区间数组，每个区间整帧左闭右开且位于所属段内。
  标定缺省/为空时以整段为标定区间。

## 算法与精确性

对每个段 `[s,e)` **独立**执行：

1. 取标定区间并集（排序合并，重叠/相邻只计一次；空则 `[s,e)`）中的全部原始码，
   构造整数设计矩阵，等权最小二乘 `min ‖y − Xβ‖²`。
2. 用 BigInt 累加正规方程 `XᵀX β = Xᵀy`，再以精确分数高斯-若尔当消元求解；
   任一主元列缺失即秩不足（`rank < 1+2H`），该段标记 `singular`，输出保持原码。
3. 拟合系数写成公共分母 `D` 下的整数 `β_j = c_j/D`。对段内每帧：
   - 谐波和 `H_n = Σ_{j=0}^{2H-1} β_{1+j}·basis[phase[n]][j] = HN/D`
     （**直流 β₀ 只参与拟合，不进入扣除**）；
   - 权重 `w_n = 1`（`fade=0`），否则
     `w_n = min(1, (n−s)/fade, (e−1−n)/fade)`；
   - 扣除前值合并为单个精确有理数
     `pre_n = y_n − w_n·H_n = (y_n·wd·D − wn·HN)/(wd·D)`。
4. **只在最后一次**舍入：半整数远离零
   （`round_half_away(±x.5) = ±(⌊|x|+½⌋)`，样例中帧 20 的 963.5→964 等 4 个点），
   然后钳制到 PCM16 `[-32768, 32767]`，写入输出 Int16。
5. 不属于任何段、或属于无解段的帧保持原始码。

因为拟合、权重、扣除全程是精确有理数，浏览器与 Node 核心同一份 `js/hum-core.js`，
输出与 Python `Fraction` 参考在样例上逐码一致、WAV 逐字节相同；不存在浮点
 tie 翻转或中间量化。页面不使用 `WebAudio` 去嗡、`NotchNode` 或任何第三方音频
处理库；`WebAudio`/`<audio>` 仅用于播放，WAV 由自带编码器生成。

## 代码结构

```
index.html            页面结构（载入/设置/段报告/双波形/试听导出/约定）
styles.css            设计令牌与明暗双主题、响应式布局
js/hum-core.js        核心算法 UMD：WAV 编解码、区间合并、BigInt 有理 LS、
                      processCase()、signalStats()（浏览器 window.HumCore / Node require）
js/zipio.js           零依赖 ZIP 读取（stored/deflate；DecompressionStream + zlib 兜底）
js/app.js             DOM 交互、段卡片编辑、Canvas 波形视图、悬停/跳转、试听、导出、
                      window.__hum 评测钩子、样例自动载入
tests/hum-core.test.cjs  Node 测试（含黄金 WAV 逐字节比对与合成边界用例）
tests/fixtures/       sample-expected.wav（Python Fraction 黄金）、reference-sample.json
tools/ref_process.py  独立 Python 精确参考实现（--zip/目录，产出黄金与诊断）
tools/gen_qa_cases.py 生成浏览器 QA 边界包
tools/browser_qa.cjs  Playwright 浏览器自检
scripts/start.sh      静态服务器
scripts/selfcheck.sh   语法 + 测试一键自检
samples/hum-phase-cases.zip  任务提供的样例包（未改动）
```

### Node API

```js
const Hum = require('./js/hum-core.js');
const Zip = require('./js/zipio.js');
const packed = await Zip.loadCaseFromZipBuffer(zipBytes); // { wavBytes, ref, ... }
const wav = Hum.decodeWav(packed.wavBytes);               // { sampleRate, samples: Int16Array }
const res = Hum.processCase({ samples: wav.samples, sampleRate: 8000, ref: packed.ref, harmonics: 2 });
// res.output: Int16Array（最终 PCM16 结果）；res.segments: 每段状态/系数/报告
fs.writeFileSync('out.wav', Buffer.from(Hum.encodeWav16(res.output, 8000)));
```

浏览器调试钩子：`window.__hum.getState()`（可序列化状态快照）、
`getOutput()` / `getOriginal()`（Int16Array）、`loadZipBuffer(buf, name)`、
`setHarmonics(h)`、`reprocess()`、`core`、`zip`。
页面在案例首次成功处理后设置 `document.body.dataset.caseReady = "1"`。

## 备注

- 样例包的真实嗡声由直流 500 + h1 余弦（β=2，512 码峰值）+ h2 正弦（β=1，
  256 码峰值）构成，标定区间 `[100,1300)` 覆盖全部 16 个相位索引且无乐声，
  因此精确恢复整数系数；处理后段内残差即“直流 + 乐声”，直流按约定保留。
- `work/` 为本地解压/分析/QA 产物目录（已 gitignore），评测与复现只依赖
  仓库内 `samples/`、`tests/fixtures/` 与 `tools/`。
