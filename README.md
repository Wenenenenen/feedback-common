# 折面刻纹方向线追踪器 · unfolded-hatch-tracer

在三角折面表面上，从**指定起始面内点、切向参考点与长度**出发追踪一条刻纹方向线。
折面的纹路跨过棱后会因二面角而“跑偏”，本工具把沿途邻面**绕共边依次展平到同一
展开坐标系**，让整条刻纹在展开平面中始终是同一条直线，再把每一段映回三维表面，
按**穿面顺序**导出片段与停因。绕模型一圈回到原面时不会提前断在旧接缝上——
追踪允许同一张面被再次经过。

- 纯原生 HTML + ES Module + Canvas 2D，**零依赖、无需构建**
- 支持导入最多 **20,000 个三角面**（100×100 起伏网格端到端追踪约 30 ms，浏览器渲染约 80 ms/帧）
- 数字参数支持分数字符串（如 `"1/3"`、`"3/2"`）
- 端点数值误差远小于 **1e-6**（双精度 + 尺度相关容差，黄金样例误差为 0）

## 运行

```bash
# 在仓库根目录启动静态服务（ES Module 不建议用 file:// 直接打开）
python3 -m http.server 8123
# 浏览器访问 http://127.0.0.1:8123/index.html
```

页面打开后会自动 `fetch samples/unfolded-hatch.json` 并完成示例追踪；
若以 `file://` 打开或 fetch 失败，会使用 `src/sample.js` 中内置的同款示例兜底。

也可以直接 `npm test` 运行纯逻辑回归（Node ≥ 20），或运行浏览器 E2E：

```bash
node tests/test-core.mjs                 # 18 项核心回归
NODE_PATH=$(npm root -g) node tests/e2e-browser.cjs   # 需先启动 8123 静态服务
node tools/gen-benchmark.mjs /tmp/hatch-full.json    # 生成 2 万面基准
node tools/bench.mjs /tmp/hatch-full.json
node tools/verify-invariants.mjs /tmp/hatch-full.json
```

## 输入格式

见 `samples/unfolded-hatch.json`（`format` 字段里也写了完整约定）：

```json
{
  "vertices": [[0, 0, 0], [3, 0, 0], [0, 3, 0]],
  "faces": [[0, 1, 2]],
  "blocked": [[0, 1]],
  "trace": {
    "face": 0,
    "at": ["1/3", "1/3", "1/3"],
    "toward": ["2/3", "1/3", 0],
    "length": "3/2"
  }
}
```

- `vertices`：三维坐标（也接受 `[x, y]`，z 补 0）；坐标分量可以是数字或分数字符串。
- `faces`：零基顶点索引的三角形，假定非退化（重复顶点 / 零面积会报错）。
- `blocked`：手设禁行边，每条为两个**无向**顶点索引 `[a, b]`；UI 中可随时增删。
- `trace.face`：起始面索引。
- `trace.at`：严格面内点的重心坐标，三项和为 1，故三个分量都必须为正。
- `trace.toward`：方向参考点的重心坐标，三项和为 1；允许落在三角形外（分量可为负），
  即“同面内或延伸平面上”的参考点。方向为世界坐标中 `normalize(P_toward - P_at)`。
- `trace.length`：世界长度（展平是等距变换，展开坐标系中的行进距离即表面长度）。

页面左侧面板可直接编辑以上参数（分数可填），或在「设起点 / 设方向」工具下
**点击 3D 模型**用射线-三角形求交回填重心坐标；「切换禁行边」工具下点击棱边即可
加禁 / 解除，禁行边以红色虚线显示。

## 追踪规则

1. **初始展开帧**：把起始面作保长仿射映射到二维 U2（局部顶点 0 → 原点、
   顶点 1 → `(边长, 0)`、顶点 2 → `y>0` 一侧），起点与方向都在 U2 中表示；
   U2 中的单位方向 `d` 在整条穿面链中保持不变。
2. **面内求最近出口**：从当前段起点沿 `d` 对当前三角形三条边做射线-线段求交
   （参数 `t,u`），取最小的前向交点；进入新面时排除入口共边自身（`t=0`）。
3. **长度判定优先**：若剩余长度在出口容差带内用尽，终点取长度到达点；
   若长度与出口重合（浮点误差带 `1e-9·scale` 内），**仍记 `length`**
   （“长度正好用完优先记长度到达”），终点吸附到交点。
4. **跨普通共边**：出口边恰有两个邻接面时，把邻面绕共边刚性展平到同一 U2——
   共边两端沿用当前 U2 坐标，邻面第三顶点按到共边两端的真实距离定位到
   **当前面第三顶点的对侧**；射线沿原直线继续，剩余长度按本面实际行进长度扣减。
5. **终止分类**（在出口交点处）：
   - 交点距三角形顶点 ≤ 容差（或射线同时命中两条边于同一顶点）→ `vertex`，
     **同点兼碰顶点与边时一律记顶点**（即使该边被禁行）；
   - 出口边在当前禁行集合中 → `blocked_edge`；
   - 出口边只有 1 个邻接面 → `open_edge`（开放边界）；
   - 出口边有 ≥ 3 个邻接面 → `nonmanifold_edge`（非流形）；
   - 否则为普通共边，跨面继续。
6. 每一步产生一个**穿面片段**（所属面、3D 起终点、两端重心、段长、入/出边、
   段末原因）；相邻片段复用同一个交点坐标，导出中端点严格相等。
   追踪不按面去重，**同一面可在不同次序重复出现**（锥形扇环回归用例
   `f0→f1→f2→f3→f4→f0` 验证了绕环重回原面）。
7. 安全上限 50 万穿面步，超限返回 `error` 停因而非死循环。

## 界面与导出

- **3D 预览**：Canvas2D 轨道相机（拖动旋转、滚轮缩放、双击复位、双指缩放），
  双面 Lambert 着色、画家算法排序；刻纹片段紧跟宿主面绘制，顺序徽标标注
  穿面序号；绿色为起点，终点按停因着色并附文字标签；红色虚线为禁行边。
- **展开视图**：把本次穿面链的每个面按算法所用 U2 帧画出，刻纹是一条**直线**，
  可直接核对跨棱续线；支持平移 / 缩放 / 点击片段联动表格。
- **片段表**：按穿面顺序列出 `# / 面 / 段长 / 出口边 / 段末原因`，点击行或
  画布片段可双向高亮。
- **导出结果 JSON**（`unfolded-hatch-trace/1`）：

```json
{
  "format": "unfolded-hatch-trace/1",
  "start": { "face": 0, "atBarycentric": ["1/3","1/3","1/3"], "at": [1,1,0],
             "toward": [1,0,0], "direction": [0,-1,0], "length": 1.5 },
  "blockedEdges": [],
  "segments": [
    { "order": 0, "face": 0,
      "from": [1,1,0], "to": [1,0,0],
      "fromBarycentric": [0.333,0.333,0.333], "toBarycentric": [0.667,0.333,0],
      "length": 1.0, "edgeIn": null, "edgeOut": [0,1], "endReason": "cross" },
    { "order": 1, "face": 1,
      "from": [1,0,0], "to": [1,0,0.5], "length": 0.5,
      "edgeIn": [0,1], "edgeOut": [1,3], "endReason": "length" }
  ],
  "stop": { "reason": "length", "reasonChinese": "长度到达",
            "point": [1,0,0.5], "face": 1, "vertexId": null,
            "edge": [1,3], "traveledLength": 1.5, "requestedLength": 1.5,
            "exactAtExit": false },
  "stats": { "segmentCount": 2, "crossingCount": 1, "traveledLength": 1.5,
             "revisitFaces": [] }
}
```

停因枚举：`length | vertex | open_edge | nonmanifold_edge | blocked_edge | error`。
- **导出 CSV**：每个片段一行（含 3D 端点、长度、入/出边、段末原因），
  末行附带终止停因与终点坐标，带 UTF-8 BOM 便于 Excel 打开。
- **复制结果**：把同一份 JSON 写入剪贴板。
- 也可通过控制台 / 自动化调用稳定 API：

```js
window.__HATCH__.trace(doc)                 // 引擎原始结果（含 view 辅助数据）
window.__HATCH__.serializeResult(result)    // 导出对象
window.__HATCH_APP__.getState()             // { result(导出对象), blocked, mode, view, ... }
window.__HATCH_APP__.loadDocument(doc, name)
window.__HATCH_APP__.setParams({ face, at, toward, length })
window.__HATCH_APP__.toggleBlocked([0, 1])
```

## 目录

```
index.html              页面结构（顶栏 / 参数面板 / 舞台 / 图例）
styles.css              工作台样式（含响应式）
src/tracer.js           纯逻辑引擎：分数解析、网格拓扑、展平追踪、停因、导出序列化
src/view3d.js           Canvas2D 3D 预览、轨道相机、射线拾取、边/片段命中
src/view-unfold.js      U2 展开直线视图、平移缩放、片段联动
src/app.js              状态编排、表单、导入、禁行边、表格、下载、window API
src/sample.js           内置示例（与 samples/unfolded-hatch.json 一致的兜底）
samples/unfolded-hatch.json   任务样例（3 面 / 5 顶点 / 黄金追踪）
tests/test-core.mjs     18 项 Node 回归（黄金值、五类停因、优先级、重访、不变量扫描）
tests/e2e-browser.cjs   Playwright 浏览器 E2E（21 项：加载、拾取、禁行点击、下载、2 万面性能）
tools/gen-benchmark.mjs 生成 20k 面起伏网格
tools/bench.mjs         计时基准
tools/verify-invariants.mjs 连续性 / 长度守恒 / 拓扑 / 停因一致性校验
```

## 精度说明

全部几何计算使用 IEEE-754 double；拓扑判定采用尺度相关容差
`eps = 1e-9 · max(1, 坐标量级, 长度)`，仅用于顶点吸附与等值带，
不参与坐标输出。黄金样例（分数参数）导出终点与手算值
`[1, 0, 0.5]` 的误差为 0（约 1e-16 量级），满足百万分之一（1e-6）要求。
