# 坡度矩范围校验台

粗糙表面高光的范围校验工具。把重复纹理接缝处各格的坡度分布（权重、二维坡度均值、协方差、局部朝向）变换到公共坐标后，按周期矩形精确合成总权重、均值与协方差，并以 1σ 椭圆展示高光分布，避免直接平均粗糙度导致斜纹高光被算窄。

## 数据约定

样本格式见 `samples/slope-moments.json`。

- 网格至多 1024×1024，每格 `{ w, mean:[x,y], cov:[xx,xy,yy], turn, mirror }`
- `w`：0–255 整数权重；`mean` 各分量绝对值 ≤ 2²⁰；`cov` 各分量绝对值 ≤ 2⁴⁰，必须半正定
- 坐标变换顺序：先按 `mirror` 反转 x（`(x,y)→(-x,y)`，协方差交叉项变号），再按 `turn` 重复 `(x,y)→(-y,x)` 零至三次
- 矩形 `[x0,y0,x1,y1)` 为整数半开区间，以网格宽高为周期，可越界、可重复跨周期，每轴跨度 ≤ 2²⁴；每次绕到的格都按重复次数计权

## 核心方法

- Fenwick 树存储的是**原始二阶矩** `mxx = cov_xx + μx²` 等（按权重加权），而非中心协方差
- 查询时先合成原始矩，再用 `cov_xx = SXX/W − μx²` 还原中心协方差，因此不同均值格之间的散布自动计入
- 周期矩形在每轴拆为「整周期数 + 至多两段残余区间」，用二维 Fenwick 树做 O(log²W·log²H) 矩形求和，重复次数（multiplicity）作为缩放系数，天然支持 2²⁴ 跨度而不逐格遍历
- 全程 BigInt 运算，导出的每个分量都是约分后的精确分数（分母恒正）；零权矩形返回「无样本」
- 失败的编辑（含非半正定协方差）被整体拒绝并报告格号，不改变状态，不影响后续查询

## 目录结构

```
src/engine.js   纯逻辑引擎（校验、变换、Fenwick、查询、回放、精确分数），无 DOM 依赖
src/app.js      页面交互（网格画布、单格编辑、框选、椭圆、回放、导出）
index.html      开发版页面（通过 ES module 引用 src/）
tools/build.mjs 内联引擎与脚本，生成单文件 dist/slope-moment.html
tests/          引擎单测、性能基准、headless 浏览器冒烟测试
samples/        示例数据
```

## 使用

开发版直接用静态服务器打开 `index.html`（ES module 需经 http 提供）：

```bash
node --input-type=module -e "import {createServer} from 'node:http';import {readFileSync} from 'node:fs';const m={'.html':'text/html','.js':'text/javascript','.json':'application/json'};createServer((q,s)=>{try{const p=q.url==='/'?'/index.html':q.url.split('?')[0];s.setHeader('content-type',m[p.slice(p.lastIndexOf('.'))]||'application/octet-stream');s.end(readFileSync('.'+p));}catch{s.statusCode=404;s.end();}}).listen(8000,()=>console.log('http://localhost:8000'))"
```

生成可离线分发的单文件：

```bash
node tools/build.mjs     # 输出 dist/slope-moment.html
```

## 测试

```bash
node tests/engine.test.js     # 9 项引擎单测（含金值、对拍朴素实现）
node tests/bench.js           # 最大网格 10 万事件回放性能基准
node tests/browser.smoke.mjs  # 16 项 headless 浏览器交互冒烟（需本机 Playwright）
```

## 性能

Node 与 headless Chromium 实测：1024×1024 网格、10 万次编辑/查询的满额回放在约 4–8 秒内完成，满足载入后 15 秒内生成全部结果的预算。
