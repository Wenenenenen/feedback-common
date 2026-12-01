# 多层步道烘焙器

游戏多层可走区（walkmesh）的网页烘焙工具。架空步道与桥下通道投影到同一网格柱，
通过**每柱多个整数半开高度区间**表达分层实心结构，自己实现烘焙，不依赖任何现成导航网格包。

## 规则定义

### 数据模型

- 网格最大 `256 × 256`，所有柱的实心高度段累计不超过 `130000`。
- 每根柱是若干**整数半开区间** `[lo, hi)`；`lo`、`hi` 为非负整数，`lo < hi`。
- 导入时逐柱排序，**重叠与相接（前一段 `hi` === 下一段 `lo`）的段自动合并**，间隙保留。
- 全局 `ceiling` 是所有柱的顶界，段顶端不得超过它。

### 站位（stand）

每个合并后实心段的顶面是一个候选站位：

- 地面高度 `g = 段顶 hi`
- 净空顶 `c = 下一段段底`，柱顶则为全局 `ceiling`
- 仅当 **净高 `c - g >= agent.height`** 时站位有效；否则标记 `净高不足` 并剔除。

### 连边（四邻，多层对多层）

对四邻柱的每一对有效站位 `(g1,c1)`、`(g2,c2)`，同时满足才连边：

1. 地面高差 `|g1 - g2| <= agent.climb`（步高）
2. 共同净空 `min(c1,c2) - max(g1,g2) >= agent.height`

**不会只选最近一层**：同柱多个站位各自独立参与连边，因此架空层与地面层可以分别成网，
桥墩柱（合并为单段）只占掉该格的桥下空间，不会把两层一起堵死。

### 距离与半径档

- **任一方向都没有邻边的有效站位**记距离 `0`，作为多源 BFS 的源。
- 沿全部连边做多源 BFS，得到每个站位到最近零边站位的最短步数。
- 没有任何零边源的连通分量无法到达，距离记 `Infinity`（内部 `-1`），且不被半径档剔除。
- 半径档 `agent.radius`：可达站位中 `dist < radius` 的剔除，原因记 `半径档内`。

### 矩形分段

幸存站位按 `(地面 g, 净空顶 c)` 做四邻 flood-fill 分组：

- 横向：同组相邻格直接成段。
- 纵向：**仅当两行的列区间相同且各列相连**才并入同一矩形，否则保留为独立矩形组。
- 每个矩形导出包围盒、是否实心（无洞）、逐行 `[x0,x1]` 列段与单元格列表。

### 跨矩形连边

两端站位均幸存、但所属矩形不同的单位连边，导出两端格坐标、地面高与矩形 id。

## 目录结构

```
src/
  engine/
    segments.js   区间校验、排序合并、二分查询
    bake.js       站位生成、四邻连边、多源 BFS、半径档、矩形分组、跨边
    store.js      编辑状态与撤销/重做（快照栈，上限 100）
    export.js     烘焙结果与场景的 JSON 导出
  ui/
    renderer.js   Canvas 俯视点格渲染（Path2D 按颜色批处理、视图裁剪）
    app.js        DOM 绑定、画布交互、柱编辑、导入导出
    styles.css    令牌化双主题样式
samples/
  walkmesh-columns.json     规范小样本（3×2）
  walkmesh-full-256.json    满额双层压力场景（生成器产物）
scripts/
  generate-full-scene.mjs   压力场景生成器
  benchmark.mjs             4 秒预算基准
  serve.mjs                 零依赖静态服务器
test/
  engine.test.mjs           引擎规则单测（15 项）
  ui.smoke.test.mjs         store/导出/渲染器冒烟测试（5 项）
```

## 运行

```bash
# 安装无需依赖；启动本地服务器（ES 模块与 fetch 需要 http）
npm run serve          # 或 node scripts/serve.mjs
# 打开 http://localhost:5173/

# 测试
npm test

# 满额场景性能基准
npm run bench

# 重新生成 256×256 压力场景
npm run gen:full
```

## 导入格式

```json
{
  "width": 3,
  "height": 2,
  "ceiling": 12,
  "agent": { "height": 3, "climb": 1, "radius": 0 },
  "columns": [
    [[0, 1], [5, 6]],
    [[0, 2]]
  ]
}
```

`columns` 行优先，长度必须等于 `width * height`；`agent.radius` 不超过网格最大边长。

## 导出格式（`layered-walkmesh-bake/1`）

- `rectangles[]`：`id`、`ground`、`ceiling`、`bounds`、`solid`、`rowSpans`（逐行列段）；
  单元格集合由 `rowSpans` 与网格宽度无损派生，不内联以控制大场景体积。
- `crossingEdges[]`：`rectA`、`rectB` 与两端 `{cell,x,y,ground}`
- `removedStands[]`：被删站位的格、高度、原因码与原因文案、距离
- `unreachableStands[]`：幸存但距离为 `Infinity` 的站位，按矩形紧凑分组
  （`rectId`、`ground`、`count`、整数 `cells` 格索引；坐标由 `grid.width` 还原）
- `stats`：段数、站位数、连边数、矩形数、跨边数、烘焙耗时与原因计数

命令行也可直接烘焙：

```bash
node scripts/bake-cli.mjs samples/walkmesh-columns.json out.json
```

## 性能

满额场景 `256×256`、约 13 万实心段（`samples/walkmesh-full-256.json`，Node v22）：

| 指标 | 中位数 | 最差 |
| --- | --- | --- |
| 纯烘焙 | ≈ 70 ms | < 110 ms |
| 单帧 Canvas 绘制（Path2D 批处理） | ≈ 9–20 ms | — |

远低于 4 秒出图预算。引擎热路径使用扁平 `Int32Array` 存储站位与距离，
邻接表与边本体动态增长，渲染按颜色合并为个位数 `fill()` 批处理并做视口裁剪。

## 编辑能力

- 单击格选中柱：查看每层站位的地面、净空、距离与删去原因。
- 在检查栏增删改实心段（半开整数区间），保存时自动合并、非法操作拒绝并入栈失败。
- 滑杆调整身高、步高、半径档，任一变化即重新烘焙。
- 撤销/重做（按钮或 `Ctrl+Z` / `Ctrl+Shift+Z`），柱编辑与参数调整都在历史内。
- 俯视点格支持图层筛选、剔除原因显示、矩形描边、跨边叠加、距离标注、滚轮缩放与平移。
