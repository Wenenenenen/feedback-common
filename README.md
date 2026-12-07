# 优先级话筒自动混音台

多话筒自动混音/校音网页：按 routing.json 的整数规则做双阈值判门、唯一发言席选择、
从上一帧实际增益续淡的 Q15 整数混音，并支持逐块核查、试听与 PCM16 WAV 导出。

## 解决的问题

旧工具在主持席刚切走又切回时，把还没淡完的增益当成了推满（32768）。
本实现切席时一律取**上一帧各路实际增益 g0** 作为新淡化起点：

```
g(k) = g0 + round((目标 − g0) · k / F)
```

席位未变时保留原淡化继续走、不重启，因此中途抢回席位会从当前真实电平平滑过渡，
不会出现跳变到满增益的爆音。

## 规则实现（与 routing.json「约定」逐条对应）

- 支持 8 路、48kHz、单声道、PCM16，等长录音，最长 60 秒。
- 块能量按**实有帧数**计算：`meanSquare = floor(Σ sample² / 块内帧数)`，末块不足一块按实际帧数。
- 高区 `meanSquare ≥ high²`；低区 `meanSquare < low²`；其余中区。条件不满足时连续计数归零。
- 连续两块高区开门，连续两块低区关门，门状态有保持（hysteresis）。
- 开路通道按 `priority` 降序 → 平方平均降序 → 通道号升序，选唯一发言席；空席全部目标为 0。
- Q15 满增益 32768；混音 `out = clamp(round(Σ sample·g / 32768))`，四舍五入、半值远离零。

核心实现见 `src/engine.js`，无 DOM 依赖，可在浏览器与 Node 中运行。

## 目录结构

```
src/engine.js             纯整数混音引擎 + WAV 解析/编码
src/app.js                页面逻辑（导入、参数、时间线、判门表、试听、导出）
src/index.template.html   页面结构与样式
tools/build.js            单文件 HTML 构建（内联引擎、应用与内置示例）
test/run_node.js          引擎单测（含切走又切回场景、舍入、末块、排序、中区）
test/cross_check.py       独立 Python 参考实现，与 Node 结果逐块逐样本交叉验证
test/smoke_dom.js         无头 DOM 冒烟
test/interact.js          Playwright 真实交互测试（试听、导出、过滤、改参）
extracted/mixer-routing/  解压后的样本（不可信数据，独立目录）
dist/index.html           构建产物，可直接在浏览器打开
```

## 构建与测试

```bash
node tools/build.js          # 生成 dist/index.html
node test/run_node.js        # 引擎断言
python3 -I test/cross_check.py   # 独立实现交叉验证（读 test/dump_node.*）
node test/smoke_dom.js       # 无头冒烟
node test/interact.js        # 浏览器交互（需 Playwright Chromium）
```

## 页面功能

- 拖入或点选 routing.json + 等长 WAV；首屏自动载入内置示例进入工作状态。
- 可改 block、fade 与每路 priority/high/low，改动自动重算，可一键恢复导入值。
- 时间线：混音输出波形与发言席分段、各路 RMS 柱（亮=开路）、high/low 阈值线、增益包络，点击选块。
- 块判门表：逐块列出分区、门状态、连续计数、目标、淡化状态与所选帧增益，支持分页与"只看席位变化"。
- 试听混音输出或任意一路原始录音（暂停/继续/停止），导出混音 PCM16 WAV 与当前配置 JSON。
