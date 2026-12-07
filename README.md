# 触点校音台 · Tonewheel Contact Reel

电风琴触点时序的**帧级校音 / 巡检网页**。按 `samples/wheel-contacts.json` 的约定导入最多
160,000 次按松事件，在浏览器内自行逐帧合成 48 kHz 单声道音频（不使用任何现成风琴引擎），
输出最长 30 秒（1,440,000 帧）的 PCM16 WAV；可检视任意一帧的触点、预约与打击状态，
截听区间与完整 WAV 导出的同段样本**逐样本一致**。

## 运行

纯静态站点，无构建、无依赖（字体走 Google Fonts，离线时自动回退系统字体）：

```bash
# 在仓库根目录启动任意静态服务器，例如：
python3 -m http.server 8141 --bind 127.0.0.1
# 浏览器打开 http://127.0.0.1:8141/
```

页面打开后会自动 fetch `samples/wheel-contacts.json` 载入内置样例；
若以 `file://` 直接打开导致 fetch 被拦，会回退到 `src/sample-data.js` 中的同份内置副本。
也可以用右上角「导入 JSON」或直接把 JSON 拖进窗口载入自己的数据。

## 数据格式

顶层字段（完整示例见 [`samples/wheel-contacts.json`](samples/wheel-contacts.json) 内的 `约定`）：

| 字段 | 含义 |
| --- | --- |
| `frames` | 输出帧数；48 kHz 下 1 帧 = 1 个采样，上限 1,440,000（30 s），超出截断 |
| `wheels[]` | 音轮：`table`（16 项波形表）、`phase`、`step`。轮值公式 `table[((phase + 帧号·step) mod 65536) // 4096]`，轮号从 0 起；相位从第 0 帧连续累积，任何按键/空键都不重置 |
| `keys` | 键名 → 触点数组，每个触点 `[轮号, 延迟帧, 整数增益]`；按下时为每份触点安排一个独立预约，到期闭合 |
| `pulse[]` | 打击包络（整数），新打击从 `pulse[0]` 开始逐帧叠加 |
| `events[]` | `[帧, 键名, 类型]`，类型 `1`=按下、`0`=松键；**同帧严格按数组文件顺序处理** |

## 仿真规则（与数据内 `约定` 逐条对应）

1. 每帧顺序：先按文件顺序处理该帧全部 `events`，再执行本帧到期的触点。
2. 按下仅在该键原为松开时生效；重复按住不产生新预约。松键立即断开该次按压所有**已闭合**触点，
   并作废该次按压所有**未到期**预约（包括与松键同帧到期的触点——事件阶段先于到期阶段）。
3. 同键松后再按（哪怕在同一帧内、按文件顺序先松后按）产生全新的触点安排，与旧预约无关。
4. 混音 = Σ 所有闭合触点的 `轮值(当前帧) × 增益`；打击叠加当前 `pulse[偏移]`。
5. 打击启动条件：**帧首没有任何按住键，且处理完本帧事件后有按住键**（每帧至多一次；
   同帧多个键只启动一次）。新打击在旧 pulse 未播完时替换它并从首项重新开始。
6. 最终混合值逐样本钳制到 PCM16 `[-32768, 32767]`。

## 界面与操作

- **音轮卷轴**：整段 min/max 波形、按键着色的按下/松键标记、黄铜虚线打击标记、
  截听区间阴影、当前帧红线与帧号；默认「拖动检视帧」，切到「拖动框选区间」或按住 Shift
  拖动可框选截听区间；点击/拖动即跳转。
- **帧控制**：帧号输入/滑块、±1 帧（Shift ±100）、上/下一事件、上/下一打击；
  键盘 `←/→`、`Home/End`、空格播放/停止截听（输入框聚焦时不拦截）。
- **帧级波形**：当前帧前后各 384 采样的逐采样曲线（PCM 青、pulse 黄铜）与触点开闭标记。
- **三列巡检**：本帧事件（含每个事件的处理结果徽标）、帧后按住键、本帧断开/作废清单；
  闭合触点表、待触发预约表（含剩余帧）；打击状态卡 + pulse 包络游标、混音/PCM 数值砖、
  每个音轮在当前帧的相位/表索引/表值/增益和/贡献。
- **台账**：按键事件 / 触点安排 / 打击记录三个虚拟滚动表（16 万行流畅），可按键筛选，
  点行跳转对应帧。
- **截听与导出**：区间「截听」用 WebAudio 播放由同一 `Int16Array` PCM 转成的
  Float32 缓冲（无任何效果节点），可循环；「导出完整 WAV」下载 44 字节头 + PCM16 mono 48 kHz。
  页面徽标与 `TonewheelReel.verifyAuditionSegment()` 可核对缓冲与 PCM 逐样本往返一致。

## 自动化接口

页面暴露 `window.TonewheelReel`（核心引擎另挂 `window.TonewheelEngine`，同一文件也可被
Node `require`）：

```js
await TonewheelReel.ready;                 // 内置样例载入完成
TonewheelReel.loadObject(json, 'x.json');  // 载入数据对象，返回 {N,events,...}
TonewheelReel.loadJSONText(text, name);
TonewheelReel.getFrame(1200);              // 任意帧的完整巡检状态（纯数据）
TonewheelReel.getPCM();                     // Int16Array(N)，WAV/截听的唯一数据源
TonewheelReel.getSegmentPCM(1200, 2400);
TonewheelReel.getWAVBytes();               // Uint8Array WAV
TonewheelReel.segmentChecksum(1200, 2400);  // FNV-1a，便于跨实现比对
TonewheelReel.verifyAuditionSegment(1200, 2400); // {count,mismatches,...}
TonewheelReel.playRange(1200, 2400); TonewheelReel.stopAudition();
```

## 目录与验证

```
index.html            页面结构（稳定 id，供自动化选择）
src/styles.css        设计 token / 响应式 / 深浅色主题
src/engine.js         纯确定性帧引擎 + WAV 编码 + 帧状态查询（浏览器/Node 共用）
src/app.js            UI、画布、虚拟台账、WebAudio 截听、导入导出、window.TonewheelReel
src/sample-data.js    由 samples/wheel-contacts.json 生成的 file:// 兜底副本
tools/reference.py    独立 Python 参考实现（按约定逐帧直译，产出 ref.pcm/ref.wav/ref.trace.json）
tools/make_fixtures.py  生成边界竞态夹具 edge.json 与 16 万事件/30s stress.json
tools/engine-dump.js  Node 引擎落盘 eng.pcm/eng.wav/eng.trace.json + 手算断言
tools/compare.js      PCM/WAV 逐字节 + trace 深度比对（有界差异报告）
tools/verify.js       编排上述流水线
tools/browser-check.cjs  Playwright + Chromium 真机端到端校验（29 项）
```

```bash
# 核心交叉验证（生成夹具 -> Node 引擎 vs 独立 Python 参考）：
node tools/verify.js
# 真机浏览器校验（会自选空闲端口并自启静态服务器；也可 TW_PORT=8141 外接服务器）：
node tools/browser-check.cjs
```

最近一次验证结果：

- 内置样例、边界竞态夹具（同帧松按、松键与到期同帧、重复按住、空松、打击替换、
  未定义键、越界事件）、**160,000 事件 / 1,440,000 帧**压力夹具：
  Node 引擎与 Python 参考的 **PCM 与 WAV 逐字节一致**，22/40/44 个探针帧状态深度一致；
  样例手算断言（如 `#1200 = 1061×2 + 1500 = 3622`、`#1208 = 574×2 + 1450 = 2598`、
  `#18000 = -1061×2 + 1500 = -622`）全部通过。
- 浏览器 29/29：自动载入、帧面板/DOM、截听 AudioBuffer 与 PCM 段零不符、
  导出 WAV 下载字节与引擎 WAV 相同且段校验和与截听一致、edge/stress 文件导入、
  16 万行虚拟台账、移动端 390px 无横向溢出、无控制台/页面错误；桌面深浅色与手机截图人工目检通过。
- 性能（本机）：30 s / 16 万事件整段渲染约 0.5 s，任意帧状态查询约 0.1 ms。
