# 加权直骨架（Weighted Straight Skeleton）与三维坡屋顶网格约定

## 1. 输入 JSON 格式与合法性校验
```json
{
  "name": "string",
  "outer": {
    "vertices": [[x0, y0], [x1, y1], ...],
    "edges": [{"slope": 1.0, "gable": false}, ...]
  },
  "holes": [
    { "vertices": [...], "edges": [...] }
  ]
}
```
- `outer` 为简单逆时针（CCW）多边形，`holes` 为 0 到 16 个严格位于 `outer` 内部且互不相交、互不接触的顺时针（CW）庭院孔洞；所有环总顶点数不超过 256。
- `edges[i]` 对应从 `vertices[i]` 到 `vertices[(i + 1) % n]` 的有向边：
  - `gable == false`：`slope` 为有限正数，取值 `[0.1, 10.0]`（高度抬升与水平内缩比 `rise / run`）；
  - `gable == true`：垂直山墙面（水平内缩速度为 `0`），`slope` 字段忽略。
- 合法性限制：无连续重复顶点、无自交或孔洞越界/相交、任意两条相邻边不得同时设置 `gable: true`、每个环至少有一条 `gable: false` 边。违反时须拒绝并指明环索引、边/顶点索引与原因。

## 2. 加权波前演化与屋面平面方程
- 沿有向边 `e = (P_i -> P_{i+1})`（长度 `L > 0`），指向底面内部的单位法向量为 `n_e = (-(y_{i+1} - y_i)/L, (x_{i+1} - x_i)/L)`（对 CCW 外环与 CW 孔洞均指向屋顶内部）。
- 在高度 `h >= 0` 时：
  - 坡面边（`gable == false`）的波前直线向内推进 `h / slope`，直线方程 `n_e · (x, y) = n_e · P_i + h / slope`；对应三维屋面平面为 `z = slope * (n_e · ((x, y) - P_i))`。
  - 山墙边（`gable == true`）保持固定 `n_e · (x, y) = n_e · P_i`，形成垂直平面，顶部由两侧坡面交线封口。
- **两类基本事件与并发退化聚类**：
  1. **边事件（Edge Event）**：某条活动波前边两端点轨迹在 `h > h_now` 相交使边长归零。
  2. **分裂/并孔事件（Split Event）**：某凹波前顶点（内角 `> 180°`）的加权角平分线射线在 `h > h_now` 撞击到某条非相邻活动边的**当前实时有效区间**（非原始静态边），将单环分裂为两环，或将孔洞环并入外环。
  3. **多路并发退化事件**：当多个边事件、分裂事件或凹顶点对撞事件发生在同一时间与空间点（容差 `1e-9`）时，须聚类为一个多度骨架节点（`degree >= 4`），正确重建环序且不得产生零长度幽灵边、`NaN` 射线或翻转面。

## 3. 三维水密屋顶网格与几何不变量
- **平面精度**：每个坡面屋顶多边形的所有顶点 `(x, y, z)` 须满足 `|z - slope * (n_e · ((x, y) - P_i))| <= 1e-5`；垂直山墙面所有顶点满足 `|n_e · ((x, y) - P_i)| <= 1e-5`。
- **二维精确剖分**：全部坡面屋顶多边形在 XY 平面的投影内部互不重叠，且面积总和满足 `|sum(area_2d) - area_2d(footprint)| <= 1e-5 * area_2d(footprint)`。
- **水密流形**：每条内部骨架边（非底面檐口边）恰好由两个相邻屋顶面以相反半边方向共享，无裂缝、无 T 形接点、无重复面；外法线统一朝上/朝外。
- **高度切面一致性**：对任意 `h ∈ (0, h_max)`，将三维坡面网格与水平面 `z = h` 求交所得的闭合二维环，须与加权波前在时刻 `h` 的活动多边形环完全一致（坐标误差 `<= 1e-5`）。

## 4. 骨架边分类与导出格式
- 内部骨架边分类（`type`）：
  - `gable_rake`：任一侧为垂直山墙面；
  - `ridge`：两侧均为坡面且为水平脊线（`|z1 - z0| <= 1e-6 * length_xy`）；
  - `valley`：两侧坡面沿该边呈凹谷折角（朝上二面角 `> 180°`）；
  - `hip`：两侧坡面沿该边呈凸脊折角（朝上二面角 `< 180°`）。
- 导出：
  - Wavefront `.obj`：含 `v`、`vt`（沿檐口方向展开）、`vn`、`f`，与三维视图网格逐顶点一致；
  - 骨架 JSON：含 `nodes`（`id, x, y, h, event_type, edge_ids`）、`skeleton_edges`（`u, v, type, left_edge, right_edge`）、`faces`（`source_ring, source_edge, gable, slope, polygon_3d`）、`stats`（`footprint_area, projected_face_area, max_height, is_watertight`）。
