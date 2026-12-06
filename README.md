# Intra Mode Lab — 4×4 帧内预测与重构排错网页

多 Slice 画幅按「宏块光栅序 → 宏块内 Z(Morton) 序」闭环编码时，部分子块的右上邻块
在 Z 序中尚未编码，跨 Slice 也不能借用邻像素；参考可用性或 MPM 一旦算错，重构误差会
沿 Z 序整片漂移。本项目是一个纯静态、零第三方运行时依赖的排错工作台：**自行实现**
9 种 4×4 帧内预测、MPM、SATD + 模式比特率失真决策、正交整数变换 / 量化 / 精确逆变换
闭环重构，并把每一块的参考可用性、补位值、9 模式代价与变换流水线全部可视化、可导出。

> 不使用任何现成视频编解码库；全部编码逻辑为 `js/engine.js` 中约 500 行原生整数运算。
> 引擎另由 `tests/oracle.py`（独立 Python 参考实现）逐字段、逐字节交叉验证。

## 打开方式

- 直接用浏览器打开 `index.html` 即可（官方样例已内嵌为 `js/samples.js`，`file://` 下也能一键载入）；
- 或在本目录启动静态服务：

```bash
python3 -m http.server 8000   # 然后访问 http://localhost:8000
```

无构建步骤、无后端、无 npm 依赖（`package.json` 仅提供测试脚本）。

## 功能对照任务要求

| 要求 | 实现 |
|---|---|
| 8 位灰度 P5 PGM，宽高为 16 倍数，单边 ≤ 512 | `js/pgm.js` 解析 P5 头部（支持注释/空白）、校验 maxval=255、尺寸约束，非法输入给出中文原因并拒绝 |
| 配置 `qp 0..51`、`lambda` 非负整数、`mb_slices` 长度 `(W/16)(H/16)`、可选 `locked_modes`（键 `"bx,by"`，值 0..8） | `js/config.js` 全量校验，错误逐条列出；锁定模式不满足可用性前提时引擎拒绝并指出块坐标与模式号 |
| Z 序闭环、预测只用已重构像素 | `js/engine.js` 严格按 spec §2 顺序遍历；预测 / MPM 只读 `rec` 重构帧与 `modeOfBlock`，原图仅用于残差与 PSNR |
| 未编码右上邻块 / 跨 Slice 不可用 + 约定补位 | 三条件可用性（画幅内 / 同 Slice / 全局序严格更早）由次序表直接判定，spec 点名的 Z=3,7,11,13,15 的 TR 不可用自然推出；补位顺序与公式逐字实现 |
| 9 种预测 | 模式 0–8 全部按 spec §4 整数公式实现（含 VR/HD/HU 的 z 分支与边角特例） |
| MPM = min(左模式, 上模式)，不可用侧按 DC=2；`bits = 1 if mode==MPM else 4` | 引擎逐块计算并在检查器展示左右来源 |
| SATD + λ·bits，同 J 取小号 | 升序遍历、严格 `<` 选优；候选表展示全部 9 模式 SATD/bits/J 与 MPM/采用/锁定标记 |
| 正交整数变换量化重构 | 给定 `C` / `D`（`D·C=20I`）与 `H`：`Y=C·R·Cᵀ`；`Q=sign(Y)·floor((|Y|+floor(qstep/2))/qstep)`；`Yq=Q·qstep`；`Z=D·Yq·Dᵀ`；`R̂=sign(Z)·floor((|Z|+200)/400)`；`Rec=clamp(Pred+R̂,0,255)`；QP0 严格无损 `R̂=R` |
| 满额整帧重算 ≤ 2 s | 512×512（16384 块）Node/V8 约 **164 ms**，Chromium 约 **138 ms**（见测试输出），页面顶栏显示实测耗时 |
| 切 Slice | 左侧 Slice 地图：按 ID 筛选画幅（画布压暗非选中 Slice、块表联动）；「绘制分配」模式下点击宏块即可改派 Slice，立即级联重算；可重置地图 |
| 改 QP / λ | 滑块 + 数字框联动，实时显示 qstep；每次改动整帧闭环重算 |
| 锁定单块模式并级联更新下游 | 检查器下拉选择模式（不满足前提的模式自动禁用并注明缺少的参考）或一键锁定 RDO 最优；锁定块紫框标记，下游参考像素 / MPM / 决策全部随重算更新；可解锁 |
| 级联变化可视 | 与上一次结果逐块对比：模式变化（琥珀框）、重构像素变化（青色填充），「级联变化」视图与图例给出块数 / 像素数 |
| 导出 JSON | spec §6 结构：`width,height,qp,lambda,psnr,total_satd,total_mode_bits,blocks`，blocks 按全局编码序含 `bx,by,slice_id,avail_flags{ L,T,TR,TL },mpm,mode,satd,cost`；另提供完整调试 JSON（配置、qstep、耗时、每块 9 候选、补位参考、变更标记） |
| 导出重构 PGM | 与输入同尺寸的 8 位 P5 二进制，字节由重构缓冲直接写出 |
| 排错可视化 | 原图 / 重构 / 预测 / 有符号误差（orig−rec 发散色阶）/ 级联变化 五个视图；画布叠加 4×4 网格、MB 边界、Slice 着色、模式号、Z 序号、选中块的 L/T/TR/TL 邻块可用性高亮（绿=可用、红虚线=不可用补位）与参考采样点；检查器含参考值表、MPM 来源、9 模式代价表、Orig→Pred→R→Y→Q→Z→R̂→Rec 的 4×4 数值矩阵 |

## 目录

```
index.html          页面骨架（三栏：输入/参数/Slice/导出 · 画布+块表 · 块检查器）
css/style.css       深色主题、响应式布局、矩阵/表格/图例样式
js/pgm.js           P5 PGM 解析、校验、序列化、base64
js/config.js        配置校验与 qstep 公式
js/engine.js        核心：次序/可用性/补位/9 预测/SATD/RDO/整数变换量化/闭环重构/差异对比
js/samples.js       官方样例内嵌（tools/build-samples.js 生成）
js/exporter.js      spec JSON / 调试 JSON / PGM 导出与下载
js/ui.js            状态、Canvas 渲染、交互、检查器、块表、Slice 绘制、window.IntraLab API
tools/build-samples.js  从 samples/ 重建 js/samples.js
tests/oracle.py     独立 Python 参考实现（标准库）+ 用例期望生成
tests/gen_fixtures.py  生成 6 个正例（含官方样例、QP0、32/64/128/512 多 Slice 锁定）与 10 个非法用例
tests/run-all.js   Node 交叉验证 / 公式手算 / 语义断言 / 性能预算（38 项）
tests/ui-smoke.js   Playwright 端到端冒烟（26 项，含真实文件输入、下载、锁定级联与浏览器 512² 字节比对）
tests/ui-shot.js   状态截图脚本（输出 /tmp/intra-shots）
samples/            官方 intra-mode-cases.zip 及解包出的 edges_64x64.pgm / slices_basic.json
```

## 测试与核对

```bash
# 核心交叉验证（夹具缺失时会自动调用 python3 -I tests/gen_fixtures.py）
node tests/run-all.js

# 浏览器端到端（需本机全局 playwright 与 ~/.cache/ms-playwright 浏览器）
NODE_PATH=$(npm root -g) node tests/ui-smoke.js
```

`node tests/run-all.js` 当前 **38 项全部通过**，包括：

- 6 个夹具的导出 JSON 与 Python `oracle.py` 的 `expected.json` 逐字段一致（PSNR 浮点容差），
  重构 `expected.pgm` **逐字节一致**；≤128 夹具还逐块比对 9 模式候选 SATD/比特/代价与补位参考值；
- qstep 表 QP 0..51 与 Python 公式完全一致；
- 10 个非法用例（非 P5、非 16 倍数、超 512、QP/λ/切片长度/锁定键/模式非法、锁定前提不满足）的拒绝码与坐标；
- 测试内**第三套独立可用性模型**对官方样例全部 256 块逐块比对 flags；
- spec 点名的 Z=3/7/11/13/15 TR 不可用、跨 Slice 边界、MPM 左右取值、RDO 同价取小号、锁定级联；
- 9 种预测 50+ 个手工公式抽查格 + 首块 SATD 手算（块 (0,0)：SATD=704、J=716，与引擎一致）；
- 512×512 重算 ≤ 2000 ms 预算（实测约 164 ms）。

`tests/ui-smoke.js` 当前 **26 项全部通过**：`file://` 启动无 JS 错误、自动载入样例、
真实 `setInputFiles` 走 PGM/配置文件输入、QP0 全帧无损（4096/4096 像素相等）、检查器 9 候选与流水线、锁定/解锁与非法锁定拒绝提示、
Slice 筛选与画布绘制改派、JSON/PGM 真实下载内容校验、误差视图、浏览器内 512² 约 138–293 ms
（随机器负载波动）且重构 PGM 与 Python 期望字节一致。

官方样例（`samples/edges_64x64.pgm` + `slices_basic.json`，QP22/λ12）基线结果：
PSNR ≈ **47.35 dB**，`total_satd=29961`，`total_mode_bits=421`，256 块。

## 编程接口（便于自动化排错 / 评测）

页面加载后暴露 `window.IntraLab`：

```js
IntraLab.loadSample()                 // 载入内嵌官方样例
IntraLab.loadPgmBytes(uint8, name)   // 载入 P5 字节
IntraLab.loadConfigObject({qp,lambda,mb_slices,locked_modes})
IntraLab.setQP(26); IntraLab.setLambda(10); IntraLab.setSliceFilter(2)
IntraLab.selectBlock(bx, by)
IntraLab.lockBlock(bx, by, mode); IntraLab.unlockBlock(bx, by)
IntraLab.setView('orig'|'rec'|'pred'|'diff'|'cascade')
IntraLab.run()                        // 立即重算
IntraLab.getReport()                  // 完整报告（含 blocks/candidates/refs/rec）
IntraLab.getJSONText()                // spec §6 JSON 文本
IntraLab.getPGMBytes()                // 重构 PGM 字节
IntraLab.exportJSON(); IntraLab.exportPGM()
```

底层模块同时可在 Node 中 `require('./js/engine.js')` 等使用（UMD 包装，无 DOM 依赖）。

## 实现备注

- 全局次序用「直接按 ZX/ZY 顺序为每块编号」构建，与运行循环共用同一张 spec 顺序表，
  避免逆表转置错误；`tests/run-all.js` 另用独立 Map 模型复核全部可用性。
- 所有变换使用整数矩阵乘 + Int32 中间值；SATD 用给定 H 的两次 4×4 矩阵乘，
  与蝶形 Hadamard 数学等价但更易与 spec 逐项对照。
- 画布按 `devicePixelRatio` 分配 backing store 并以自然坐标变换绘制，
  网格/文字在放大时保持清晰；16384 块的叠加层采用批量路径绘制，交互保持流畅。
