# masking-bit-auditor — 音频心理声学掩蔽与子带比特分配核对台

一个纯前端、零运行时依赖、无外部 CDN 的核对网页：对 48 kHz / 单声道 / 16-bit PCM WAV（最长 60 s）
自行实现心理声学掩蔽模型与 32 子带迭代比特分配，把任务中最容易算偏的四处——
**音调峰的三线功率合并与 consumed 标记、0.5 Bark 邻近源删减顺序、扩展函数功率域合成 LTg/SMR、
0 档首次升档的头开销与逐轮最小 MNR 选择**——全部做成可看、可点、可开关、可导出的审计视图。

算法约定逐节对应 `samples/spec.md`（与 `samples/masking-bit-cases.zip` 内文档一致），
内置 `samples/params.json` 同款参数，并已用独立 Python 参考实现逐帧对拍（375 帧全部一致，
dB 数值最大偏差 ~1e-13）。

## 运行

无需构建、无需安装依赖：

```bash
# 方式一：直接用浏览器打开 index.html（内置样例已 base64 内嵌，file:// 下也会自动分析）
xdg-open index.html

# 方式二：本地静态服务器（推荐，便于加载 samples/ 下的散文件）
python3 -m http.server 8123
# 浏览器访问 http://127.0.0.1:8123/
```

页面打开后自动载入内置样例 `tone_noise_sample.wav`（2 s，1 kHz + 3.5 kHz 双音 + LCG 噪声）。
也可以：

- 点击「选择 WAV…」或把 WAV 拖入导入区（严格校验格式，拒绝时给出中文原因）；
- 点击「替换 params.json」加载同结构规格配置，或「恢复内置参数」；
- 拖动预算滑块 / 输入数值 / 点快捷预算（256 / 512 / 1024 / 2048 / 满档 3392）；
- 在「本帧掩蔽源清单」里逐个开关源（含已被听阈/邻近淘汰的候选），全部结果即时重算；
- 用帧滑块、←/→、或点击/拖动整轨总览条切换帧；
- 「导出核对 JSON」下载 spec §7 结构；「导出审计明细」额外包含每帧 P/LTg、候选去向与全部升档轮次；
- 明/暗主题切换（跟随系统，可手动覆盖）。

## 输入校验

仅接受 **48000 Hz、单声道、16-bit 小端 PCM、时长 ≤ 60 s** 的 WAV（含 WAVE_FORMAT_EXTENSIBLE
中 SubFormat=PCM 的情况）。非 RIFF/WAVE、缺 fmt/data、其他格式标记、多声道、其他位宽/采样率、
超长或空 data 都会在红色横幅与状态行中说明具体原因，且不破坏已有结果。

## 实现要点（与 spec 的对应）

| spec | 实现位置 | 要点 |
| --- | --- | --- |
| §2 谱 | `assets/engine.js` `computeSpectrum` / `fftRadix2` | 周期 Hann `0.5(1−cos(2πn/512))`；自写基-2 迭代 FFT（无归一化，与 DFT 定义一致）；帧 `m` 起点 `m*256`，`m*256 < N` 即成帧，末帧 512 点补零；`P[k]=max(−200, 96+10log10(\|X\|²/512²+1e-30))` |
| §3 源提取 | `extractSources` | k=3..249 升序；分段邻域 `J(k)` 严格按 3–62 / 63–126 / 127–249 三档；局部峰条件 `P[k]>P[k−1] && P[k]≥P[k+1]` 且全部偏移余量 ≥7 dB；三线在**线性功率域**合并为 `P_tm`；`consumed` 置位后逐临界带收集余线 `U`，功率和得 `P_nm`，几何中心 `floor(exp(mean ln k)+0.5)` 并钳制到带内 |
| §4 删减 | `pruneSources` / `decideWinner` | 先剔除手动禁用与 `spl < ltq[index]`；按 `(index 升序, tonal 优先)` 排序；每轮取**最靠前**的 `bark[b]−bark[a] < 0.5` 相邻对，按 spl（`|Δ|≤1e-12` 取小 index、再同 index 取 tonal）保留，立即删除弱者并重新扫描——已删源不参与后续淘汰 |
| §5 阈值/SMR | `computeLTg` / `computeSourceCurves` / `computeSMR` | `dz=bark[i]−bark[j]` 窗口 `[−3, 8)`；tonal/non_tonal 各自 `av`；`vf` 四段边界精确（−1/0/1 归段按 spec 闭区间）；`T=spl+av+vf`；LTg 在功率域与 LTQ 叠加；32 子带范围按 spec 公式（`[8sb+1,8sb+8]`，sb31=`[249,255]`，若 params 含 `subbands` 则优先）；`SMR=max P − min LTg` |
| §6 分配 | `allocate` | `idx[sb]=0`、`rem=budget`；每轮只在「未到顶且下一档 `cost≤rem`」中选当前 `MNR=table[idx].snr−SMR` 最小者（`|Δ|≤1e-12` 取小 sb）；`cost=(bits_b−bits_a)·12 + (header_bits 若 bits_a==0)`；无任何可负担子带即停（不因全局最小 MNR 负担不起而提前结束）；轮次明细含 `bit_part/header_part/mnr_before/rem_before` |
| §7 导出 | `buildExport` | 顶层 `sample_rate, frame_count, frame_bit_budget, frames`；每帧 `frame_index, maskers[{index,spl,type}], smr[32], alloc_level[32], bits_used, bits_remaining, min_mnr`，无多余字段 |

性能：60 s / 48 kHz 单声道（11250 帧，10 音+噪声段的压力信号，每帧最多 39 个候选）在本机
Node/Chromium 下整轨分析约 **2.0–2.2 s**（要求 ≤ 3 s）；2 s 样例浏览器内约 50–90 ms。
预算滑块批量重分配 11250 帧在 1024 bit 下约 0.1–0.2 s、4096 bit（全满档）约 0.4 s；
轮次明细改为选中帧惰性生成，避免万帧级 trace 对象开销。

## 页面视图

- **整轨时间轴**：每帧 `bits_used` 柱状总览 + 选中帧播放头，点击/拖动跳转。
- **五张统计瓦片**：帧号/时间、活跃源数（音调/非音调）、用量/预算/余量、最终最小 MNR（≥0 绿色
  表示档位 SNR 盖住 SMR，<0 红色提示漏噪风险）、升档轮次与首次头开销次数。
- **频谱图（Canvas，Bark/Hz 切换）**：P 谱线与淡填充、LTg 橙线、LTQ 灰虚线；音调峰的
  consumed 三线区间淡紫带 + 三个消耗点 + 紫三角 `T@k` 与合并 spl 标记；非音调源青圆 `N@k`；
  临界带边界与带号；可选显示已剔除候选（空心灰标记）；十字线 tooltip 给出 k/频率/Bark/P/LTg/LTQ
  与邻近源的状态依据；点击标记定位源表行；行悬停反高亮标记。
- **掩蔽源表**：每个候选的启用开关、类型徽章、k、频率、Bark、spl、LTQ 与最终状态
  （活跃 / 手动禁用 / 低于听阈 / 0.5 Bark 邻近淘汰及淘汰者）。
- **子带图**：上栏 32 个 SMR 柱 + 分配档 SNR 紫点线，柱点连线按最终 MNR 正负着绿/红；
  下栏各子带分配比特（按档位序号蓝色阶）；hover tooltip 含档位、MNR、下一档 cost；点击联动明细表。
- **子带分配表**：32 行 SMR/档位/bits/SNR/MNR/该带已花/下档 cost，悬停高亮图列、点击筛选轮次。
- **逐轮升档表**：完整轮次（可筛选「仅首次升档含头开销」「仅选中子带」），cost 拆解为
  `Δbits×12 + header`，附合计 sticky 行。
- **公式速查卡**：spec 五节公式原文，便于人工核对。
- 图表配色使用 dataviz 参考调色板并通过明/暗两套 `validate_palette` 校验；形状 + 直接标签 +
  表格构成颜色之外的冗余编码。

## 自动化接口

页面加载后暴露：

```js
window.MBAEngine            // 纯引擎 UMD（浏览器全局；Node 中 require('./assets/engine.js')）
window.MBAApp.getExportJSON()   // 当前预算/开关下的 §7 导出对象
window.MBAApp.getAuditJSON()    // 审计明细
window.MBAApp.loadWavBuffer(u8OrArrayBuffer, name)
window.MBAApp.setBudget(n)
window.MBAApp.selectFrame(i)
window.MBAApp.setSourceEnabled(frameIndex, sourceId, enabled)
window.MBAApp.isReady()        // 内置样例首析完成后为 true；并派发 'mba-ready' 事件
```

关键 DOM 钩子（供 Playwright 等）：`#wav-file-input`、`#params-file-input`、`#budget-range`、
`#budget-number`、`#frame-range`、`#masker-tbody input[data-id="tonal@11"]`、
`#alloc-tbody`、`#trace-tbody`、`#export-json-btn`、`#export-audit-btn`、`#status-text`
（成功时以「完成」开头）、`#error-banner`、四个 canvas。

## 目录

```
index.html               页面结构（根目录，file:// 与静态服务器均可）
assets/
  styles.css             明/暗主题与全部样式
  engine.js              纯算法引擎：WAV 校验/FFT/谱/源提取/删减/扩展阈值/SMR/分配/导出
  charts.js              纯 Canvas 图表（频谱、SMR+比特、时间轴；DPR/ResizeObserver/tooltip）
  app.js                 状态、导入、重算、表格联动、导出、主题、window.MBAApp
  default-params.js      由 samples/params.json 生成的内置默认参数（UMD）
  sample-wav.js          由 samples/tone_noise_sample.wav 生成的 base64 内嵌样例
samples/
  masking-bit-cases.zip 任务原始素材包（spec.md + params.json + tone_noise_sample.wav）
  spec.md / params.json / tone_noise_sample.wav  解压后的同名散文件（便于直接读取）
tests/
  reference_oracle.py    独立纯标准库 Python 参考实现（严格按 spec，含 compact/禁用/预算驱动）
  crosscheck.js          Node 引擎 vs Python oracle 全帧对拍（含开关、预算场景）
  engine.test.js         node:test 单元测试（校验拒绝、tie-break、头开销、分配、导出结构）
  ui.smoke.js            Playwright 端到端冒烟（自动起静态服务器、截图、下载校验）
  e2e-out/               测试产物（gitignore）
```

## 测试

```bash
npm run test:unit        # 19 项 Node 单元测试
npm run test:crosscheck  # 自动以 python3 -I 运行 oracle 并逐帧对拍（需 python3，仅标准库）
npm run test:ui          # Playwright 冒烟（使用全局 playwright 与 ~/.cache/ms-playwright 浏览器）
npm test                 # 单元 + 对拍
```

最近一次本机验证：

- `node --test tests/engine.test.js`：19/19 通过；
- `node tests/crosscheck.js`：375 帧 masker 序列、P/LTg/SMR/trace、禁用 `tonal@11` 场景、
  budget=512 全帧分配全部与 Python oracle 一致（dB 最大偏差 ~1e-13）；
- `node tests/ui.smoke.js`：全部检查通过（自动样例、4 个 canvas 绘制、浏览器内导出数值与基准一致、
  预算/开关/帧联动、下载 JSON、WAV 重传、非法文件拒绝、深色主题、无控制台错误），
  截图存于 `tests/e2e-out/01..05*.png`。

## 边界与约定说明

- 谱值单位沿用 spec 的 dB 标定（含 `96` 偏移与 `1e-30` 底噪项、`−200` 下限），与 SPL 听阈表
  同域运算；页面数值展示保留 1–2 位小数，导出 JSON 为完整双精度。
- `min_mnr` 取该帧 32 个子带在**最终档位**下的 `SNR − SMR` 的最小值（最紧余量）。
- 手动开关状态按帧保存；导出的 `maskers` 反映当前开关与删减结果；未触碰的帧保持默认全启用。
- 所有计算仅在本机浏览器/Node 内完成，不上传任何音频或参数。
