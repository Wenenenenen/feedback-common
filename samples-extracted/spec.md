# aniso-voxel-cases 格式与各向异性体素圆锥追踪约定

## 1. 输入格式（JSON）
- `grid_size`: 体素网格边长 `N`，须为 `8, 16, 32, 64` 之一（世界空间 `[0, N]^3`）。
- `voxels`: 非空体素数组，`{"x": int, "y": int, "z": int, "r": float, "g": float, "b": float, "a": float}`，坐标 `[0, N-1]^3`，`(r,g,b)` 为已预乘 `a` 的线性辐射色，`a in [0, 1]`；未列出者为 `(0,0,0,0)`。
- `trace_params`: `normal_bias`（默认 `1.0`）, `start_dist`（默认 `1.0`）, `step_factor`（默认 `0.5`）, `alpha_threshold`（默认 `0.95`）, `max_dist`（默认 `N * 1.5`）。
- `surface`: `width`（最大 128）, `height`（最大 96）, `pixels`（行优先数组，`null` 为背景，或 `{"pos": [x,y,z], "normal": [nx,ny,nz]}`）。

## 2. 6 方向各向异性体素 Mipmap 逐级合成
- `maxMip = log2(N)`。第 `0` 层为各向同性基础体素；第 `L >= 1` 层分为 `+X, -X, +Y, -Y, +Z, -Z` 六套，每套边长 `S_L = N / 2^L`。
- 预乘源覆盖：`over(f, b) = (f.r + (1 - f.a)*b.r, f.g + (1 - f.a)*b.g, f.b + (1 - f.a)*b.b, f.a + (1 - f.a)*b.a)`。
- 合成第 `L >= 1` 层某方向时，`src` 在 `L == 1` 取第 0 层基础网格，在 `L >= 2` 取同一方向的 `L-1` 层网格；对目标格 `(x, y, z)`：
  - `+X`: `0.25 * sum_{dy,dz in {0,1}} over(src(2x, 2y+dy, 2z+dz), src(2x+1, 2y+dy, 2z+dz))`
  - `-X`: `0.25 * sum_{dy,dz in {0,1}} over(src(2x+1, 2y+dy, 2z+dz), src(2x, 2y+dy, 2z+dz))`
  - `+Y`: `0.25 * sum_{dx,dz in {0,1}} over(src(2x+dx, 2y, 2z+dz), src(2x+dx, 2y+1, 2z+dz))`
  - `-Y`: `0.25 * sum_{dx,dz in {0,1}} over(src(2x+dx, 2y+1, 2z+dz), src(2x+dx, 2y, 2z+dz))`
  - `+Z`: `0.25 * sum_{dx,dy in {0,1}} over(src(2x+dx, 2y+dy, 2z), src(2x+dx, 2y+dy, 2z+1))`
  - `-Z`: `0.25 * sum_{dx,dy in {0,1}} over(src(2x+dx, 2y+dy, 2z+1), src(2x+dx, 2y+dy, 2z))`
- 网页对照模式“各向同性 Mipmap”：每层直接对 8 个子体素求算术平均。

## 3. 各向异性三线性与跨层采样
- 整数层 `L`（边长 `S_L`）单体积采样世界点 `p`：连续格心坐标 `u = p / (2^L) - 0.5`，`i0 = floor(u)`，`f = u - i0`，在 `i0` 与 `i0 + 1` 的 8 格点做三线性插值；**任何越出 `[0, S_L - 1]^3` 的格点一律取 `(0,0,0,0)`，不得钳位边界颜色**。
- 单位方向 `d = (dx, dy, dz)`、浮点层 `mip`：钳位 `m = clamp(mip, 0, maxMip)`，`L0 = floor(m)`，`L1 = min(maxMip, L0 + 1)`，`fm = m - L0`。
  - 整数层 `L == 0` 直接采样第 0 层；`L >= 1` 选 `(dx >= 0 ? +X : -X)`、`(dy >= 0 ? +Y : -Y)`、`(dz >= 0 ? +Z : -Z)` 并以 `(dx^2, dy^2, dz^2)` 加权求和。
  - 层间线性插值返回 `(1 - fm) * sample(L0) + fm * sample(L1)`。

## 4. 5 圆锥漫反射追踪
- 对非空表面点 `(pos, n)`（归一化 `n`），构造确定性正交基：`ref = (|ny| < 0.999) ? (0,1,0) : (1,0,0)`，`t = normalize(cross(ref, n))`，`b = cross(n, t)`。
- 5 根 60° 顶角圆锥（`tan_half = 1 / sqrt(3)`）：
  - 锥 0：`d = n`, `w = 0.28`；
  - 锥 1~4：`0.5*n ± (sqrt(3)/2)*t` 与 `0.5*n ± (sqrt(3)/2)*b`，权重各 `0.18`。
- 单锥步进：起点 `o = pos + n * normal_bias`，初始 `dist = start_dist`，累积 `rgb = (0,0,0), a = 0`。当 `a < alpha_threshold`、`dist <= max_dist` 且 `p = o + d * dist` 在 `[0, N]^3` 内循环：
  1. `D = max(1.0, 2.0 * dist * tan_half)`，`mip = log2(D)`；
  2. `s = sample_aniso(p, d, mip)`；
  3. `rgb += (1 - a) * s.rgb`，`a += (1 - a) * s.a`；
  4. `dist += max(1.0, D * step_factor)`。
- 像素间接光 = `sum_{k=0..4} w_k * rgb_k`。

## 5. 导出 JSON
包含 `grid_size`, `mode`（`"anisotropic"|"isotropic"`）, `pixels_rgb` 及选定检查像素的 `inspected_pixel`（5 根圆锥每步 `dist, pos, mip, sample_rgba, accum_rgba`）。
