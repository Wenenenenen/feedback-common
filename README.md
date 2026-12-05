# 分层大气散射校片台 · spherical-haze-paths

一个零运行时依赖的网页校片工具：按 `samples/shell-scatter.json` 导入**球形分层、太阳方向与像素射线**，
自行求解视线与光程（不使用任何现成大气渲染器），用约定的**四点 Gauss 积分**累加单次散射，
按壳界与行星阴影切段，并可点选像素查看每一段、每个高斯采样点的**两程光学厚度**，导出**线性 RGB**。

面向“调展项夜侧镜头”的归因问题：画面里的亮边到底来自大气壳层本身的散射，
还是有一段阳光被行星挡住却被算进了积分——阴影段在本工具中**结构可见、贡献恒为 0**，
且其长度仍计入后续节点的视线消光。

## 运行

无需 `npm install`（页面只用浏览器原生 ES Module / Canvas）。在仓库根目录起一个静态服务：

```bash
npm run serve          # 等价于 python3 -I -m http.server 8123 --bind 127.0.0.1
# 或：python3 -m http.server 8123
```

浏览器打开 <http://127.0.0.1:8123/index.html>，页面会自动 fetch 并载入 `samples/shell-scatter.json`；
若通过 `file://` 直接打开导致 fetch/模块受限，会自动使用 `src/sample-data.js` 中的同款内置样例。

也可以直接用命令行把任意配置渲染成导出 JSON：

```bash
node tools/render-cli.mjs samples/shell-scatter.json out.json
node tools/render-cli.mjs case.json --sun 0,0,-1
python3 -I tools/oracle.py samples/shell-scatter.json --out /tmp/export.json --trace /tmp/trace.json
```

## 功能

- **导入**：右上角“导入 JSON”或把 JSON 拖进页面；校验尺寸（宽 ≤ 160、高 ≤ 96）、
  `radii` 严格递增（首项行星半径 + 至多 8 个壳外半径）、`layers` 项数与四项非负、
  `rays` 数量等于 `width*height`、太阳/射线方向非零。
- **太阳方向**：方位角/仰角滑块、X/Y/Z 数值输入（非单位向量在计算前归一化）、
  七个常用预设（+Z 顶光、−Z 夜侧、±X、±Y、晨昏 45°）。修改后选中像素的分段明细即时刷新，整图防抖分块重算并显示进度。
- **像素预览**：线性 RGB 经仅显示用的 Reinhard / ACES / sRGB / 线性映射与可选自动增益着色；
  网格、坐标标签、悬停读数、点击选择（也支持方向键）。预览映射绝不进入导出。
- **亮边归因卡**：当前像素的线性 RGB、按 R/G/B 通道与亮段构成的堆叠条、按壳汇总贡献，
  以及截断/阴影的文字结论（阴影段 t 区间、为何不计散射）。
- **分段与节点检视**：右侧分段卡列出每段的 `kind`（亮段/阴影段/真空段）、t 区间与 Δt、
  所属壳层半径范围、消光 σ、层源 RGB、段贡献与段末累计视线 τ；选中亮段后给出 4 张高斯节点卡，
  分别列出 **τ视**（相机起点→节点，逐壳长度×σ）与 **τ日**（节点沿 sun→最外壳外，逐壳长度×σ）
  的总量、分层分解、长度与 σ、透射因子 `exp(−τ视−τ日)` 与节点 RGB 贡献。
- **沿射线展开图**：段带（壳配色 / 阴影红色斜线 / 真空虚线）+ 4 个高斯点 + τ视、τ日 曲线，
  可点击段带或曲线点与右侧明细表双向联动。
- **三维光路示意**：手写正交投影的球壳/行星/阴影圆柱/全部射线/选中段与采样点，可拖拽旋转、滚轮缩放。
- **导出**：“导出线性 RGB”下载 `{width, height, rgb}`（`rgb` 为逐行行优先的 W·H 个 `[r,g,b]`
  全精度线性三元组，未色调映射、未钳制）；“复制导出 JSON”写入剪贴板。

## 计算约定（与样例内嵌 spec 逐条对应）

1. 球心为世界原点；`radii[0]` 是黑色实心行星半径，其后为各壳外半径；
   `layers[l]=[σ_l, R_l, G_l, B_l]` 在壳 `(radii[l], radii[l+1]]` 内恒定。
2. `sun` 与每条射线方向在光程计算前归一化；视线 `P(t)=O+t·d` 从 `t=0` 出发，视点在行星外。
   射线与球的交点由 `t²+2(O·d)t+(|O|²−R²)=0` 求根；**只有前方穿过正长度行星内部才截断**，
   判别式为 0 的掠切（零弦长）不挡光；射线允许从大气壳内起步（`t=0` 即壳内）。
3. 切段边界 = 全部球界前向根 + 太阳同轴、半径 `radii[0]` 的行星阴影圆柱
   `|P−(P·s)s|=Rp` 与射线的交点；各区间按中点判定壳层与光照状态，
   相邻“同层且同状态”的碎段合并为一个积分段。
4. 每个**正长度亮段**独立做四点 Gauss-Legendre 积分（节点/权重取输入 `gaussNodes/gaussWeights`，
   缺省用约定值），映射权重 `w′ᵢ = wᵢ·Δt/2`，节点参数 `tᵢ = t_mid + (Δt/2)·ξᵢ`。
5. 节点贡献（逐通道）：
   `C_c = Σ_i S_{l,c} · exp(−τ视(t_i) − τ日(P_i)) · w′ᵢ`，
   其中 `τ视` 为 `t∈[0,t_i]` 落在各壳内的长度乘对应 σ 之和（**阴影段长度照常累计**），
   `τ日` 为 `P_i` 沿 `s` 到最外壳出口之间各壳长度乘 σ 之和（行星内部子段不属于任何壳）。
   阴影段不产生散射贡献，但其 4 个节点的两程光厚与遮挡标志仍完整记录。
6. 导出 JSON 三键 `width,height,rgb`；数值验收绝对误差 `1e-7`。

## 目录

```
index.html               页面结构
styles.css               深色仪器风样式（三栏响应式）
src/core.js              纯计算核心：校验/求根/切段/四点积分/导出/显示映射（浏览器+Node 共用）
src/app.js               状态、分块异步调度、交互接线、导入导出、window.__hazeApp 验收钩子
src/pixel-canvas.js      线性 RGB 像素画布（映射/增益/网格/点选）
src/path-panel.js        沿射线段带 + 双程 τ 曲线（点选联动）
src/geometry-view.js     手写正交投影三维光路示意
src/format.js            数值格式与壳层配色
src/sample-data.js       与 samples/shell-scatter.json 同款的内置兜底数据
tools/oracle.py          独立 Python 预言机（不共享 JS 代码，可输出 export/trace）
tools/crosscheck.mjs     JS 核心 vs Python 预言机的随机配置全字段对拍
tools/render-cli.mjs     命令行渲染导出
tests/test-core.mjs      66 项零依赖回归（黄金样例 + 五组刁钻锚点 + 校验 + 160×96 性能）
tests/e2e-browser.mjs   Playwright 真实浏览器全链路验收（自动起服务、下载、导入、满规模、截图）
samples/shell-scatter.json  任务样例（3×2，两壳，含约定高斯节点/权重）
```

## 验证

```bash
npm test                 # node tests/test-core.mjs：66 checks
npm run crosscheck       # 30 组随机配置 / 25k+ 字段对拍，JS 与独立 Python 预言机 0 失败
npm run oracle -- samples/shell-scatter.json
npm run e2e              # 需本机有 Playwright 与 Chromium（脚本会自动探测 ~/.cache/ms-playwright）
```

已在 Node 22 + Python 3.12 + 无头 Chromium 下实测：样例导出与独立预言机最大差 < 1e-16
（验收限 1e-7）；`tests/e2e-browser.mjs` 24 项浏览器操作链全部通过（含真实下载文件核对、
160×96 导入 15360 像素与空射线全零，页面计算约 1.1 s）。

## 自动化钩子

页面暴露 `window.__hazeApp`（仅供验收脚本/调试）：
`exportJSON`（当前导出文本）、`result`（最近整图）、`trace`（选中像素明细）、
`state`、`whenIdle()`、`setSun([x,y,z])`、`selectPixel(i)`、`loadConfig(cfg,label)`、`loadSample()`。
