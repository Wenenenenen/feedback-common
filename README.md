# 偏振透看片 · 复振幅校样台（polarized-film-reel）

展柜里换了波片顺序后，原本很暗的图案变亮——只核对每片的透过率无法解释，
因为每束光的**两个屏幕轴复分量必须一起按片传播**，片与片的 Jones 矩阵不交换，
而最终亮度只在末端按强度投影相加。

本项目是一个**纯静态、零依赖、数据不出本机**的校样网页：导入
`samples/polarized-film.json` 风格的数据（最多 **12 片**轴向光学片、画布最大
**256×192**），严格按包内 `format` 给出的复振幅式逐片传播，可实时修改每片
**轴角 axis** 与**深度 z**、点击像素查看每束光的复分量与每片后的总强度，
并用独立 Python 预言机对拍保证数值精度（JS 与 Python 双实现最大差 ~1e-14，
远小于要求的绝对误差 1e-6）。

## 运行

无需构建、无需安装依赖（浏览器直接打开即可）：

```bash
# 推荐：静态服务器（页面会 fetch samples/ 下的 JSON）
python3 -I -m http.server 8231
# 打开 http://127.0.0.1:8231/index.html

# 也可以直接双击 index.html（file:// 下自动回退到 index.html 内联的同一份样片）
```

或 `npm start`（等价于上面的 8231 端口服务；端口被占用时换一个即可）。

## 使用流程

1. 打开页面即自动载入 `samples/polarized-film.json`（HTTP 下读仓库文件；
   `file://` 下用 `index.html` 中 `#builtin-sample` 内嵌的同一份 JSON，
   二者经测试断言深一致）。
2. 画面按最终强度灰阶渲染（标尺可选「自动 ÷ 最大强度」或固定上限，可反相）；
   彩色框是各片的左闭右开整数框，标签为全局传播层序 `层#k`、`#id · z · axis°`。
3. 在「光学片列表」中用滑块/数值框改 **axis（度）**、用数字框/±按钮改 **z**；
   所有画面、框标签层序、像素轨迹立即重算（rAF 合并）。
4. 点击画面任意像素（或聚焦画布后用方向键，Shift 加速 10 px）：
   - 顶部给出该像素最终总强度；
   - 传播链显示该像素实际命中的片，顺序为 **(z 升序, id 升序)**；
   - 每个光源（每束光）一张轨迹表：初始及每片后的 `ex 实/虚`、`ey 实/虚`、
     `I=|ex|²+|ey|²`；展开「主轴/横轴中间量」可看 `p/q` 与 `a·p/b·q`；
   - 「各阶段总强度」表把不同光源在同一阶段的强度相加。
5. 「导入 JSON」或把 `.json` 拖进窗口导入新模型；校验失败会列出全部问题并保留
   当前数据。「256×192 顺序演示」载入 12 片演示场景，其中心重叠对（QWP 30° +
   HWP 5°，45° 检偏）初始顺序下 `I≈0.339`（暗），点「⇄ 互换波片顺序」交换两片
   深度后 `I≈0.832`（亮）——正是「换序使暗图案变亮」的可复现实验。
6. 「导出配置」下载当前模型（含修改后的 axis/z，schema 不变）；
   「导出强度网格」下载行优先的全画布最终强度数组；「复制选中像素 JSON」
   复制该像素的完整逐束轨迹。

## 计算规则（与样片 format 一致）

- 坐标：框 `[x0,y0,x1,y1]` 为左上原点、**左闭右开**整数坐标；像素 `(x,y)`
  取中心 `(x+0.5, y+0.5)` 做命中测试（等价于整数索引 `x0≤x<x1`、`y0≤y<y1`）。
- 命中片排序：先按 `z` 升序，`z` 相同按 `id` 升序（同 z 同 id 时保持文件顺序）；
  未命中（光束采样点离开片框）的片直接跳过。
- 每片对同一束光的两个屏幕轴分量 `(ex, ey)` 一起作用：

  ```
  c = cos(axis·π/180),  s = sin(axis·π/180)
  p = c·ex + s·ey        # 平行主轴分量（主轴方向 (c, s)）
  q = −s·ex + c·ey       # 垂直主轴的横轴分量（方向 (−s, c)）
  p′ = a·p,  q′ = b·q    # a、b 为 [实部, 虚部] 复振幅透射系数
  ex′ = c·p′ − s·q′      # 转回屏幕轴
  ey′ = s·p′ + c·q′
  I   = |ex|² + |ey|²
  ```

  复数乘法按实部/虚部展开（`(u+iv)(r+is) = (ur−vs) + i(us+vr)`），
  角度用度转弧度的 `Math.cos/sin`（Python 侧同为 libm 双精度）。
- 光源框同样按像素中心判定；不覆盖该像素的光源不产生光束。
- **不同光源彼此不相干：只把各束光的最终强度相加**作为像素亮度；
  绝不跨光源相加复分量。核查面板另给出各阶段的分束强度合计仅供对照。
- 典型片：理想线偏振片 `a=[1,0], b=[0,0]`；半波片 `a=[1,0], b=[−1,0]`；
  1/4 波片 `a=[1,0], b=[0,±1]`。

样片 `samples/polarized-film.json`（12×8，光源 x 线偏 `ex=1`）的锚点：

- 像素 `(5,3)` 命中片 #5（z=1, axis=30°, QWP 型 `b=i`）→ #2（z=2, axis=45°,
  理想偏振片）：片 #5 后 `ex=0.75+0.25i`、`ey=0.4330127019−0.4330127019i`、
  `I=1`（无耗损）；片 #2 后 `ex=ey=0.5915063509−0.0915063509i`，
  **最终 `I=0.7165063509461097`**。
- 像素 `(0,0)` 只命中 #2：`ex=ey=0.5`，**`I=0.5`**。
- 若把 #2 的 z 改成 0（偏振片排到波片前），`(5,3)` 顺序变为 #2→#5，
  最终 `I=0.5`（偏振投影后无损波片不再改变总强度）——换序影响的是
  「波片先把线偏变成椭圆/旋转态，检偏片再投影」这一整条相干链路。

## 自动化核查接口

页面暴露（控制台 / Playwright 可直接用）：

```js
window.PolarCore.tracePixel(model, x, y)      // 单像素完整轨迹（结构同 oracle）
window.PolarCore.computeFinalGrid(model)     // { width, height, finalIntensity:[...] }
window.PolarCore.validate(raw)               // { ok, errors, warnings, model }
window.__POLARIZED_FILM__.getState()         // 当前 model / grid / selected / scale ...
window.__POLARIZED_FILM__.tracePixel(x, y)
window.__POLARIZED_FILM__.setFilmAxis(id, deg)
window.__POLARIZED_FILM__.setFilmZ(id, z)
window.__POLARIZED_FILM__.selectPixel(x, y)
window.__POLARIZED_FILM__.getSelectedTrace()
window.__PF_APP__                            // 同一 API 的别名
```

Node 侧 `require('js/polarcore.js')` 得到同一个 UMD 核心（无 DOM 依赖）。

## 测试

```bash
node test/verify.js
#   样片锚点 + 边界/排序/光源框/多光源/上限规则 + 60 个随机小模型
#   与 tools/oracle.py 全轨迹逐分量对拍（阈值 1e-10，实测最大差 ~9e-15）
#   + 256×192 演示 49152 像素对拍与换序 + 内嵌 JSON 一致性：108 项全过

NODE_PATH=$(npm root -g) node test/e2e.js
#   Playwright + Chromium 全流程：自动载入、点像素、画布灰阶契约、
#   UI 改 axis/z 后与 Python oracle 对拍、两份导出、演示换序、
#   文件导入/非法导入、主题、390px 无横向溢出、控制台零错误：全部通过

python3 -I tools/oracle.py samples/polarized-film.json --pixel 5,3
python3 -I tools/oracle.py samples/demo-256x192.json --grid
```

`tools/oracle.py` 是独立 Python 参考实现（`--pixel x,y | --grid | --all`），
不依赖前端代码；`tools/inject-builtins.cjs` 在样片改动后把 JSON 重新注入
`index.html` 的内嵌脚本块。

## 目录

```
index.html                  页面结构（含两份内嵌样片 <script type="application/json">）
css/app.css                 主题 token（明/暗 + 跟随系统）、响应式、表格/片卡样式
js/polarcore.js             无 DOM 计算核心：校验、命中排序、复振幅传播、网格/轨迹（UMD）
js/app.js                   状态、Canvas 灰阶渲染、SVG 片框/标签、核查面板、导入导出、API
samples/polarized-film.json 任务样片（12×8，2 片）
samples/demo-256x192.json    256×192 / 12 片顺序演示（含 swap-a/swap-b 顺序敏感对）
tools/oracle.py             独立 Python 预言机
tools/inject-builtins.cjs   把 samples JSON 注入 index.html
test/verify.js              Node 对拍与规则测试（108 项）
test/e2e.js                 Playwright 端到端测试（自动起静态服务）
package.json                脚本：start / test:verify / test:e2e / inject / oracle
```

## 规模与性能

- 导入上限：`canvas ≤ 256×192`（49 152 像素）、`films ≤ 12`；超限/格式错误
  会在校验横幅中逐条列出。
- 满规模最坏情况（12 片全部满框、2 光源）`computeFinalGrid` 约 56–82 ms
  （本机 Node/V8），滑块编辑经 rAF 合并后流畅；点击像素的完整轨迹为
  O(光源 × 命中片) 标量复运算，瞬时完成。
