# Meshlet 分簇与法线锥背面剔除核对约定 (meshlet-cluster-cases)

## 1. 输入格式与上限
- 索引网格 JSON：`vertices`（`[x,y,z]` 浮点坐标）、`indices`（3 的倍数，最多 `40,000` 个三角形，CCW 为正面）、`maxVerts in [16, 64]`、`maxPrims in [16, 126]`、`coneWeight in [0, 1]`。
- 实例 `instances`：行主序 4×4 仿射矩阵 `matrix`（末行 `[0,0,0,1]`，左上 3×3 行列式不得为 0；允许非均匀缩放与负行列式镜像）。
- 相机 `cameras`：支持 `perspective`（`pos, target, up, fovYDeg, aspect, near, far`）与 `orthographic`（`orthoHeight` 替代 `fovYDeg`）。
- 退化零面积三角形（`||(v1-v0) × (v2-v0)|| <= 1e-12`）须记录到退化清单并跳过分簇，不得产生 NaN 法线；越界顶点索引或奇异实例矩阵须报错并保留原状态。

## 2. 确定性邻接前沿分簇规则
- 预先为所有非退化三角形建立“顶点 -> 关联三角形”邻接表。
- 反复开新簇直至所有非退化三角形入簇：
  1. **选种子**：取当前未访问三角形中“关联未访问邻居数最少”者，平局取最小三角形编号。
  2. **前沿扩张**：维护与当前簇已有顶点相邻的未访问候选三角形；过滤掉会使簇内唯一顶点数超过 `maxVerts` 的候选；若簇面数未达 `maxPrims` 且存在合法候选，按得分 `score = shared_verts_in_cluster / 3.0 - coneWeight * (1.0 - dot(n_tri, avg_norm))`（`avg_norm` 为当前簇面法线之和的单位向量，零向量时法线项取 0）选最高分者加入，平局取最小三角形编号；前沿耗尽即封簇。
- 每簇导出全局顶点表 `globalVertices`（升序或首次加入顺序的局部映射）与 `uint8` 局部三角形索引 `localIndices`；所有非退化三角形必须且仅属于一个簇。

## 3. 精确最小包围球、最小法线球冠与精确透视锥顶
- **最小包围球 `(c, R)`**：对簇内全部唯一顶点求精确最小包围球（1~4 点支撑球 / Welzl 算法），误差 `<= 1e-5`。
- **最小法线球冠 `(axis, half_angle)`**：对簇内全部单位面法线 `{n_k}` 在单位球面 $S^2$ 上求精确最小半角包围球冠（检查单点、两点大圆中点、三点外接球冠中心），使得 `max_k arccos(dot(n_k, axis))` 全局最小。若最小半角 `>= pi/2 - 1e-6`，标记 `cullable = false`（`half_angle = pi`）。
- **精确透视锥顶**：对可剔除簇，沿 `-axis` 取 `t* = max_k (dot(n_k, c - v_{k,0}) / dot(n_k, axis))`，锥顶 `A = c - t* * axis`；对任意满足 `dot(normalize(E - A), -axis) >= sin(half_angle)` 的相机位置 `E`，必有全部三角形 `dot(n_k, E - v_{k,0}) <= 0`。

## 4. 保守 snorm8 四字节量化与零误剔核对
- 轴向量量化：`qx = clamp(round(axis.x * 127), -127, 127)`（`qy, qz` 同理）；若 `(qx,qy,qz) == (0,0,0)` 或原簇不可剔除，置 `q_cutoff = 127`（不可剔除标记）。
- 解码单位轴：`a_dec = normalize(qx, qy, qz)`；重新计算所有面法线到 `a_dec` 的真实最大夹角 `theta_cons = max_k arccos(clamp(dot(n_k, a_dec), -1, 1))`（严格覆盖量化轴向误差）；若 `theta_cons >= pi/2 - 1e-6`，置 `q_cutoff = 127`，否则 `q_cutoff = min(127, ceil(sin(theta_cons) * 127 + 1e-6))`。同时以 `a_dec` 对应重算保守锥顶 `A_cons`。
- 实例与相机核对：将相机变换至模型局部空间（或按 `(M^{-1})^T` 变换法线并在 `det(M_{3x3}) < 0` 时翻转正面绕序与锥轴）：
  - 透视相机使用保守锥顶 `A_cons` 与 `q_cutoff / 127.0` 判定背面剔除；正交相机直接用局部观察方向与 `a_dec` 夹角判定。
  - 同时以世界空间包围球对视锥 6 平面做保守视锥剔除。
  - 对照该实例下簇内逐三角形真实正面性（绕序计入 `det < 0` 翻转）及精确视锥相交结果，**误剔计数（实际可见却被簇剔除的三角形数）必须严格为 0**。

## 5. MSHL 二进制格式（小端）
- 文件头（24 字节）：Magic `b"MSHL"` (4B) + `version=1` (u16) + `maxVerts` (u16) + `maxPrims` (u16) + `flags` (u16) + `meshletCount` (u32) + `totalVertRefs` (u32) + `totalLocalIdx` (u32)。
- 随后为 `meshletCount` 条定长记录（每条 48 字节）：`vertOffset(u32), vertCount(u16), primCount(u16), primOffset(u32), sphere[4](f32), apex[3](f32), coneSnorm8[4](i8)`。
- 随后为 `totalVertRefs` 个 `u32` 全局顶点索引、`totalLocalIdx` 个 `u8` 局部三角形索引，以及尾部 4 字节覆盖全文的 CRC-32。
