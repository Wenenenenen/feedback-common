# 区块灯光回放 · Voxel Lantern Stream

方块游戏区块灯光的逐条回放校验网页。导入 `samples/block-light.json`（同格式数据均可），
在浏览器里自己计算 64 个 `16³` 区块、最多 20000 条操作的六邻 RGB 灯光传播，
逐条回放装卸与改格，给出每一步「本步前后都加载、且光值有变化」的区块清单，
支持切片查看、格探针、逐步跳转、2 万步性能自检，以及当前区块裸 RGB 字节导出。

纯静态实现：原生 HTML/CSS/JavaScript + Canvas，**无构建、无依赖、无网络请求**。

## 运行

任选一种：

```bash
# 方式一：任意静态服务器（推荐，样例 fetch 与下载行为最接近评测环境）
python3 -m http.server 8000
# 打开 http://127.0.0.1:8000/

# 方式二：直接双击 / 浏览器打开 index.html（经典脚本，内置与 samples 一致的样例兜底）
```

页面打开后会自动载入 `samples/block-light.json`（通过 HTTP 时 fetch 仓库文件；
`file://` 下 fetch 失败则使用 `index.html` 内联的同内容样例）。
也可以点「📂 导入」选择任意同格式 JSON，或把 JSON 拖进页面；
「⚡ 64区块×2万步压测」一键载入内置的 4×4×4 空区块 + 20000 步灯开关数据并计时。

## 自测

```bash
node tools/selftest.js     # 285 项断言：六条验收数值 + 120 个随机模型与暴力预言机对拍 + 2万步性能
node test/e2e.js           # Playwright/Chromium 端到端（自动起静态服务器；无本地 playwright 时复用本机 feedback-verify 的安装）
node tools/gen-bench.js    # 重新生成 samples/benchmark-20k.json 并立即回放校验
node tools/gen-cases.js    # 重新生成 samples/cases/ 下验收点 2/3/4 的标准场景
```

当前环境实测（Node 22 / 无头 Chromium）：20000 步核心回放约 **0.6–0.7 s**
（阈值 8 s，余量 >10×），浏览器 UI 一键压测约 0.57 s。

## 数据格式

```json
{
  "chunks": [
    {
      "at": [0, 0, 0],                 // 区块坐标（区块单位，整数；每区块 16³ 格）
      "cells": [
        { "at": [15, 3, 3],            // 格局部坐标 [x,y,z]，各 0..15
          "emit": [7, 2, 0],           // 自身发光 RGB，每通道 0..15（默认 [0,0,0]）
          "atten": [2, 1, 1],          // 进入本格时扣减的“目标格衰减”，每通道 1..15（默认 1）
          "solid": false }            // 实心格：不发光、不作为传播目标/路径（默认 false）
      ]
    },
    { "at": [1, 0, 0], "cells": [] }
  ],
  "events": [
    { "op": "unload", "chunk": [0, 0, 0] },
    { "op": "load",   "chunk": [0, 0, 0] },
    { "op": "set",    "chunk": [0, 0, 0], "at": [15, 3, 3], "emit": [4, 0, 0] },
    { "op": "set",    "chunk": [0, 0, 0], "at": [15, 3, 3], "solid": true },
    { "op": "remove", "chunk": [0, 0, 0], "at": [14, 3, 3] }
  ]
}
```

约定与容错：

- 初始帧（第 0 步）：`chunks` 中声明的全部区块视为已加载，并完成首次传播。
- `op` 兼容：`load/loadchunk/show/enter`、`unload/unloadchunk/hide/leave/dispose`、
  `set/setcell/cell/edit/update/modify/put/write/change/block`、`remove/delete/clear/erase`；
  也接受 `type/action/kind` 字段。坐标字段兼容 `chunk/chunkAt/region` 与
  `at/pos/xyz/coords`，改格坐标也支持顶层 `x,y,z`；数值字段兼容
  `emit/emission/light/rgb/color/glow/value`、`atten/attenuation/decay/att/loss/damping`、
  `solid/opaque/filled/block`；三元组也接受单数字（三通道同值）。
- 上限：不同区块 ≤ 64、操作 ≤ 20000、局部坐标 0..15、灯值 0..15、衰减 1..15；
  非法 JSON / 越界 / 缺坐标会给出中文错误且不破坏当前已加载的有效数据。
- 标准场景文件：`samples/block-light.json`（验收 1）、
  `samples/cases/acceptance-2-attenuation.json`（验收 2）、
  `samples/cases/acceptance-3-unload-solid.json`（验收 3）、
  `samples/cases/acceptance-4-weak-lamp.json`（验收 4）、
  `samples/benchmark-20k.json`（验收 5，1.09 MB）。

## 灯光传播语义（自己计算，无第三方）

对每个通道独立求解不动点（等价于带目标衰减的最大价值路径，用最大堆 Dijkstra 精确求解，
与同步迭代暴力预言机在 120 个随机模型、约 120 万格上逐格一致）：

```
L[c,ch] = max( E[c,ch],
               max_{n ∈ 六邻(±x,±y,±z)} max(0, L[n,ch] − A[c,ch]) )
```

- `E` 为本格自身发光（0..15）；`A[c,ch]` 是**目标格 c** 对应通道的衰减（1..15，默认 1），
  即光从邻格传入本格时扣本格衰减，最低为 0。
- 六邻包含跨区块接缝：如区块 `[0,0,0]` 局部 `[15,y,z]` 的 +x 邻是区块 `[1,0,0]`
  局部 `[0,y,z]`；邻接表在载入时按区块坐标一次性建好。
- 实心格 `solid=true`：其 `emit` 即使保留也被忽略，且光不能进入/穿过它。
- **卸载即时断开传播**：该区块移出当前传播图（邻接表保留、`loaded=false`），
  仍加载的邻区立即按剩余设置重算（例如接缝传入光当场归零）。
- **重载保留卸载前的格子设置**：`emit/atten/solid` 保存在区块状态上，卸载不清除；
  重载后按原设置重新求解，跨缝传播恢复。
- 每步回放后用双缓冲逐格对比前后光场，变化清单只收录
  **本步之前与之后都处于加载状态**且任一通道光值不同的区块；
  清单条目含 `{i, kind, label, chunks:[{key, at, cells, indices}]}`，
  `indices` 为变化格的线性索引（`x + 16y + 256z`）。

## 导出裸 RGB

「导出当前区块 RGB」生成 `16×16×16×3 = 12288` 字节：

- 通道交错 `R,G,B,R,G,B,...`；
- 坐标顺序 **x 最快、y 次之、z 最慢**，字节偏移 `3·(x + 16·y + 256·z)`；
  例：局部 `[15,3,3]` → `3·(15 + 16·3 + 256·3) = 2493`。
- 默认写字面灯值字节（0..15，与页面探针的「当前光值」一致）；
  勾选「量化到 0–255」后写 `v×17`（0..15 线性映射）。
- 下载文件名 `block-light_<cx>_<cy>_<cz>.rgb`；同时 `window.__LAST_EXPORT__`
  保存 `{key, scale8, length, bytes:Uint8Array}` 供自动化断言。

## 自动化接口（评测 / 二次脚本）

页面加载后：

```js
window.VL                    // 引擎实例（js/core.js 的 createEngine()）
window.VLCore                // 核心模块：createEngine / benchmarkData / benchmarkRun / ...
window.__VL_APP__            // 页面辅助：sync() / loadText(text,name) / runBenchmarkUI() / doExport() ...
```

常用调用（均可在 Playwright `page.evaluate` 或控制台使用）：

```js
VL.loadJSON(text);                       // 载入 JSON 文本（也可 VL.loadData(obj)）
VL.summary();                            // {chunks, loaded, events, pos, entries, lastRunMs}
VL.pos; VL.events; VL.entries;           // 当前步数 / 归一化操作 / 逐步清单
VL.step();                               // 应用下一条操作，返回该步清单条目
VL.goto(k);                              // 重建并跳到第 k 步（0=初始帧，确定性）
VL.runAll();                             // 一次性回放全部，返回 {ms, steps, entries}
VL.getCell([1,0,0], [0,3,3]);
// → {chunk, at, world, solid, emit:[r,g,b], atten:[r,g,b], light:[r,g,b], byte:[r*17,...]}
VL.exportRGB([0,0,0]);                   // Uint8Array(12288)，默认裸灯值
VL.exportRGB([0,0,0], {scale8:true});    // 8 位量化字节
VLCore.benchmarkData();                  // 64 区块 + 20000 步开关的标准数据
VLCore.benchmarkRun();                   // 独立引擎跑压测并返回 {ms, ledgerCount, allBlack, onlyLampChunk, ...}
```

验收点 1 的脚本化示例：

```js
VL.loadJSON(await (await fetch('samples/block-light.json')).text());
VL.getCell([1,0,0],[0,3,3]).light;       // [6,1,0]
VL.step();                               // unload
VL.getCell([1,0,0],[0,3,3]).light;       // [0,0,0]
VL.step();                               // load
VL.getCell([1,0,0],[0,3,3]).light;       // [6,1,0]
const bytes = VL.exportRGB([0,0,0]);     // bytes[2493..2495] = [7,2,0]
```

验收点 5 的计时口径（从开始回放至清单可查）：

```js
VL.loadData(VLCore.benchmarkData());
const t0 = performance.now();
const r = VL.runAll();                   // r.ms 为核心回放耗时
// r.entries.length === 20000；每条 e.chunks 仅含 '0,0,0'；末帧全黑
```

DOM 关键钩子：`#file-input`（setInputFiles 导入）、`#btn-sample`、`#btn-bench`、
`#btn-run-all`、`#btn-export` / `#btn-export-2`、`#btn-next/#btn-prev/#btn-first/#btn-last`、
`#scrub`、`#slice-axis/#slice-layer/#display-gain/#slice-only-selected`、
`#slice-canvas`（点击/悬停出探针）、`#inspector`、`#step-readout`、`#step-changes`、
`#ledger-count`、`#ledger-timing`、`#ledger-scroll/#ledger-rows .ledger-row`（虚拟列表）、
`#chunk-list .chunk-tile`、`#export-chunk`、`#bench-card #bench-verdict`、`#perf-badge`、`#toast`。

## 验收点对照

| # | 要求 | 实现与验证 |
|---|------|-----------|
| 1 | 样例接缝 (6,1,0)、卸载归零、重载恢复、三次导出一致 | 自动载入样例；`tools/selftest.js` 断言三时刻导出；`test/e2e.js` 真实下载两份 .rgb 逐字节核对 |
| 2 | 目标衰减 (2,1,1)：x=15→(6,5,2)、x=16→(5,6,3) | 堆求解 + 暴力预言机全格对拍；`samples/cases/acceptance-2-attenuation.json`；E2E 页面 API 复核 |
| 3 | 卸载断链（3→0）、重载保留设置（→3）、改实心后→0 | 双缓冲重算 + 持久设置；`acceptance-3` 场景与 selftest 断言 |
| 4 | 弱红灯场景清单只列右区；删除被压制弱灯后清单空、导出不变 | 交集口径 diff + 稀疏 active 并集；selftest 字节级比对导出 |
| 5 | 64 空区块、[8,8,8] 交替 ≤4 灯、20000 步清单 <8s、每步只列本区块、偶数末帧全黑 | `VLCore.benchmarkData/Run`；Node ~0.7s、浏览器 ~0.6s；UI 压测按钮出报告；`samples/benchmark-20k.json` 可直接导入 |
| 6 | 单区块导出 12288 字节、偏移公式与 RGB 顺序 | `VL.exportRGB`；E2E 下载文件断言长度与偏移 2493/2448 字节 |

## 目录

```
index.html            页面结构
css/style.css         深色回放台样式（响应式）
js/core.js            纯逻辑核心（UMD：浏览器 VLCore / Node require）
js/app.js             Canvas 切片、回放控制、虚拟清单、导入导出、DOM 同步
samples/block-light.json        任务样例（原样保留）
samples/benchmark-20k.json      2 万步压测数据（生成）
samples/cases/*.json            验收点 2/3/4 标准场景（生成）
tools/selftest.js      语义/数值/对拍/性能自检
tools/gen-bench.js     生成压测样例
tools/gen-cases.js     生成验收场景
test/e2e.js            Playwright 端到端
```
