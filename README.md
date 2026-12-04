# 贴色校样台 · 新旧模型表面属性转移

新旧模型之间的贴色校样网页：旧展品降面后，把源模型的逐角线性颜色按世界坐标最近面
转移到新模型的查询点；薄片正反面挨得很近时，用**有向朝向 + 材质许可 + 退化过滤 +
等距/边界规则**避免串色。纯前端、零运行时依赖、无外部 CDN、不使用任何现成投射/
最近点库——仿射变换、BVH、点-三角形最近点、重心插值全部由 `src/engine.js` 自行实现。

## 运行

```bash
node tests/serve.js          # 打开 http://localhost:8131/
# 或直接用浏览器打开 index.html（file:// 下可拖入 JSON；页面已内置与 samples 同份的样例）
npm run build:dist           # 生成 dist/surface-transfer-proof.html 单文件（可双击打开）
```

页面打开即自动载入内置样例（与 `samples/surface-transfer.json` 内容一致，
由 `src/sample-data.js` 承载；通过 http 服务时点「载入 samples 样例」会优先 fetch 仓库文件）。
也可以点击/拖入任意符合下述格式的 JSON（上限：合计 40,000 源三角面、10,000 查询点；
引擎本身不硬性拒绝超出规模的输入）。

## 输入格式（同 `samples/surface-transfer.json` 的 `format` 说明）

```json
{
  "sources": [
    {
      "vertices": [[x, y, z], "..."],          // 局部三维坐标，数字或分数字符串（"1/2"）
      "triangles": [
        { "id": 4, "v": [0, 1, 2],              // 全局唯一面号；零基顶点索引，角顺序即 rgb 顺序
          "material": 1,
          "rgb": [[1,0,0],[0,1,0],[0,0,1]] }    // 逐角线性 RGB（不做 sRGB 解码）
      ],
      "transform": [[1,0,0,0],[0,1,0,0],[0,0,1,0]] // 局部→世界 三行四列行主序仿射
    }
  ],
  "queries": [
    { "id": 1, "p": ["1/2","1/2",1], "n": [0,0,1],  // p/n 均在世界坐标
      "materials": [1], "maxD2": 4 }                 // 许可材质；平方距离上限，数字或分数字符串
  ]
}
```

## 转移规则（与任务验收点逐条对应）

对每个查询点 `Q`，遍历各源实例：先用该实例的 3×4 仿射把局部顶点变到世界坐标
（`W = M·[x,y,z,1]`），再对每张面按顺序过滤与求解：

1. **材质获准**：`triangle.material ∈ query.materials`（按材质分别建 BVH，树级过滤）。
2. **朝向为正**：取变换后三边叉积 `N = (B−A)×(C−A)`（即变换后的有向叉积，镜像仿射
   会自然反转绕序），要求 `N·n_Q > 0`，**严格正**；点积为 0（法线正交）或为负都排除。
3. **退化跳过**：世界叉积长度平方为 0，或 `|N|²/(|AB|²|AC|²) < 1e-14`（数值噪声下的
   共线/重合面）标记为退化，不进入搜索；页面统计「退化跳过」数。
4. **最近点**：Ericson 分支法求 `Q` 到三角形（面内/边/顶点）的最近点 `q` 与对应重心权
   `w=(w₀,w₁,w₂)`，权重严格对应 `v=[v0,v1,v2]` 的角顺序；最近特征记入 `feature`
   （`interior` / `edge-AB` / `edge-AC` / `edge-BC` / `vertex-A/B/C`）。
5. **上限闭区间**：`d2 = |Q−q|² ≤ maxD2` 即接收；`d2` 恰好等于上限（含
   `maxD2="1/2"`、`"499999/1000000"` 这类分数）按浮点噪声带 `1e-10·max(1,|maxD2|)`
   做等价判定，构造性等号（整数/有理坐标）在 double 下精确成立。
6. **同距取小面号**：多个面距离在同距带 `1e-9·max(1,d2)` 内视为同距，取**全局唯一
   `id` 数值更小**者；与输入顺序无关（有顺序打乱测试）。
7. **逐角色插值**：胜出面颜色 `C = w₀·rgb[0] + w₁·rgb[1] + w₂·rgb[2]`（R/G/B 三角色
   同权线性插值，不做 gamma）。未命中（无合格面或全部超上限）记录保留，
   `hit:false`、`faceId/color/barycentric` 为 `null`，页面显示无色。

数值全程 IEEE-754 double；分数字符串按正确舍入转 double。与独立 Python 暴力参考
（`tests/reference.py`，独立的平面投影+边段候选最近点实现）在 9 个随机/闸门场景
551 个查询上对拍，最大数值误差 **3.4e-13**，远优于 1e-6 的验收要求。

## 导出契约

页面「导出 JSON」下载 `surface-transfer-result.json`：

```json
{
  "format": "surface-attribute-transfer/result",
  "version": 1,
  "sourceName": "samples/surface-transfer.json",
  "numericTolerance": 1e-6,
  "stats": { "sources":1, "triangles":2, "nonDegenerate":2, "degenerate":0,
             "queries":2, "materials":2, "hits":2, "misses":0, "elapsedMs": 4.3 },
  "results": [
    {
      "queryId": 1, "hit": true,
      "faceId": 4,                 // 命中的全局唯一面号
      "triIndex": 0, "sourceIndex": 0, "material": 1,
      "d2": 1.0, "distance": 1.0,
      "point": [0.5, 0.5, 0.0],    // 世界坐标最近点（连线终点）
      "barycentric": [0.5, 0.25, 0.25],
      "cornerVertices": [0, 1, 2],
      "feature": "interior",
      "color": [0.5, 0.25, 0.25],  // 逐角色线性 RGB
      "maxD2": 4, "reason": null,
      "checks": { "materialTrees": 1, "orientationPass": 1, "closestTests": 1, "bvhNodes": 1 }
    },
    { "queryId": 9, "hit": false, "faceId": null, "color": null, "barycentric": null,
      "reason": "no-eligible-face-within-maxD2" }
  ]
}
```

「导出 CSV」下载 `surface-transfer-results.csv`，列：
`queryId,hit,faceId,triIndex,sourceIndex,material,w_corner0..2,r,g,b,d2,distance,
hitX,hitY,hitZ,queryX,queryY,queryZ,maxD2,feature,reason`；未命中数值字段为空。

自动化校验可直接用页面暴露的全局对象（见 `src/app.js` 末尾）：

- `window.SurfaceTransfer.runTransfer(input)` —— 纯核心同步返回上述载荷（Node 中 `require('./src/engine.js')` 同 API）。
- `window.SurfaceProof.loadJSON(objOrText, name)` —— 经页面管线导入并刷新三维/表格/导出状态，返回载荷。
- `window.SurfaceProof.getResult(queryId)` / `setSelection(ids, activeId)` / `selectQuery(id)` / `exportJSON()` / `exportCSV()` / `state`。
- 文件输入固定为 `#fileInput`，状态条 `#status`，导出按钮 `#exportJsonBtn` / `#exportCsvBtn`，三维画布 `#view3d`（Canvas 2D）。

## 三维校样视图

`src/view3d.js` 是零依赖 Canvas 2D 轨道查看器：源面按逐角线性色的面均色做 sRGB
显示编码填充（导出值仍是线性 RGB，详情表同时给出原始线性值与色样）；绘制查询点
（命中靛蓝、未命中红色空心×）、查询→最近点连线（选中加粗带箭头）、命中端点的
插值色圆点；选中胜出面高亮描边并画出三个角色角点与 `#面号` 标签。支持拖拽旋转、
滚轮缩放、右键/Shift 平移、点击查询点或源面联动明细表、选中后平滑聚焦；
大场景（>1200 面）默认关闭逐面描边以保证拖拽帧率，线框可手动开。
视图开关：源面/线框(自动·开·关)/连线/命中色点/查询点/编号/包围盒/坐标轴 gizmo。

## 代码结构

| 文件 | 职责 |
| --- | --- |
| `index.html` | 页面结构、明暗主题样式、全部控件 id |
| `src/engine.js` | 分数解析、仿射、向量/最近点、退化与朝向闸门、按材质 BVH、求解、重心插值、JSON/CSV 序列化（浏览器/Node 通用 UMD） |
| `src/sample-data.js` | 内置样例（由样例文件生成，测试校验与 `samples/` 一致） |
| `src/view3d.js` | Canvas 2D 三维查看器与点选/聚焦 |
| `src/app.js` | 导入、分块进度、结果表/分页/筛选、详情、导出、`window.SurfaceProof` 契约 |
| `tests/engine.test.js` | 单元 + BVH 与暴力枚举 12 随机场景（含紧上限）一致性 + 导出/错误 |
| `tests/acceptance.test.js` | 逐条编码任务的 6 个验收点（含 AP2 闸门组合、AP3 64/17、AP4 1/2 与 499999/1e6、AP5 顶点绿与正交法线、AP6 40k+10k） |
| `tests/reference.py` | 独立 Python 暴力 oracle，生成随机/闸门差分夹具 |
| `tests/crosscheck.test.js` | 与 Python oracle 对拍（551 查询，最大误差 3.4e-13） |
| `tests/perf.test.js` | 40k 面 + 10k 查询规模预算（网格 ~0.34s、随机大上限 ~0.71s、纯求解 ~33ms） |
| `tests/browser.smoke.js` | Playwright 端到端：导入/计算/画布/下载/点选/dist file:// |
| `tests/serve.js` | 零依赖静态服务器（端口 8131） |
| `tests/build-dist.js` | 打包单文件 `dist/surface-transfer-proof.html` |

## 测试

```bash
npm test                 # 引擎单元 + 6 验收点 + 性能（纯 Node，约 2 秒）
npm run test:crosscheck  # Python 独立 oracle 差分对拍（需 python3）
npm run test:browser     # Playwright 冒烟（使用本机全局 playwright 与 ms-playwright chromium）
npm run serve            # 本地预览
npm run build:dist       # 单文件构建
```

最近一次本机结果：`npm test` 全部通过（7 + 12 + 3 项）；差分对拍 9 场景 551 查询
最大误差 3.4e-13；浏览器冒烟 8 个阶段全部通过且无控制台错误（截图在 `tests/browser-*.png`）。

## 验收点自查索引

1. 样例导入、逐点面/连线与导出一致、未命中保留无颜色 → `acceptance.test.js` AP1、`browser.smoke` 步骤 1/4/6。
2. 镜像绕序反向 + 材质不准近面 + 退化面 + z=−1 获准正面 d²=4 胜出（等限）→ AP2（Node 与浏览器各一份夹具）。
3. x×4 仿射：`(4,1,0)` → `(64/17,1/17,0)`、权 `(0,16/17,1/17)`，并对照局部误查 → AP3。
4. `(1,1,0)`、maxD2=1/2 → 斜边中点权 `(0,1/2,1/2)`；尾部同形小 id 改选；上限 `499999/1000000` → 无色 → AP4a/b/c。
5. 红/绿/蓝角：边中点色 `(0,1/2,1/2)`；`(2,−1,0)`、上限 2 → 第二顶点纯绿；法线正交 → 无色 → AP5a/b。
6. 200×200 间距 4、4 万同编号规则小面、前 50 行 1 万正上方查询：首/中/末格号正确、全量同格、导出覆盖 10000 条 → AP6 + `perf.test.js`。
