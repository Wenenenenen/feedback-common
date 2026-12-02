# TrueType (SFNT .ttf) 解析、复合字形展开与精确解析光栅化约定

## 1. 支持的 SFNT 二进制表与校验
- 支持 TrueType 轮廓字体（scaler 为 `0x00010000` 或 `true`），解析 `head`、`maxp`、`hhea`、`hmtx`、`cmap`、`loca`、`glyf`、`kern`、`GPOS`。
- 表校验和：每张表按 4 字节零填充后的大端 uint32 求和（校验 `head` 时先将偏移 8..11 字节的 `checkSumAdjustment` 置 0）；整文件校验满足 `(checkSumAdjustment + sum_u32(file)) & 0xFFFFFFFF == 0xB1B0AFBA`。
- `cmap`：优先采用平台 3 编码 10（或平台 0 编码 4）的 **Format 12**（支持 UCS-4 辅助平面码位），并支持 **Format 4**（含非零 `idRangeOffset` 的自相对查表：`*(idRangeOffset/2 + (c - startCode) + &idRangeOffset[i])`）；未映射码位回退到字形 0（`.notdef`）。
- `loca` 与 `glyf`：同时支持 `indexToLocFormat == 0`（uint16 偏移乘 2）与 `1`（uint32 偏移）；`loca[g] == loca[g+1]` 视为空轮廓字形（如空格）。
- 简单字形：按 TrueType 标志位（含 `REPEAT_FLAG`）解压增量坐标；连续两个离曲线点之间隐式插入中点 `(P_i + P_{i+1}) / 2`，整条轮廓全部为离曲线点时首尾闭合自动在每对相邻控制点间插入隐式在曲线中点。

## 2. 递归复合字形展开规则（深度至 8 层）
- 支持 `ARG_1_AND_2_ARE_WORDS`、`ARGS_ARE_XY_VALUES`、`WE_HAVE_A_SCALE`、`WE_HAVE_AN_X_AND_Y_SCALE`、`WE_HAVE_A_TWO_BY_TWO`（F2Dot14 定点 `raw / 16384.0`）、`MORE_COMPONENTS`、`USE_MY_METRICS`、`SCALED_COMPONENT_OFFSET`、`UNSCALED_COMPONENT_OFFSET`。
- 位移约定：若 `ARGS_ARE_XY_VALUES == 1`，设 2x2 矩阵为 `M`（无矩阵时为单位阵），当 `SCALED_COMPONENT_OFFSET` 置位时先对 `(dx, dy)` 应用 `M` 再平移；否则直接加 `(dx, dy)`（默认未置位时按不缩放位移处理）。
- 点对齐约定（`ARGS_ARE_XY_VALUES == 0`）：维护当前复合字形已组装的前序组件轮廓展开点列表 `parentPts`（0 起始顺序累加），对当前子组件先应用其 2x2 矩阵 `M` 得到 `childPts`，求平移 `(dx, dy) = parentPts[arg1] - childPts[arg2]` 并平移子组件全部点。
- 负行列式镜像组件：若某组件复合后的 2x2 矩阵 `det(M) < 0`，翻转该组件每条轮廓的点序列方向，使内外环绕向与其他正手性组件一致。
- 度量继承：组件带 `USE_MY_METRICS` 时，外层字形的 `advanceWidth` 与 `lsb` 继承该组件。循环引用（如 `A -> B -> A`）或超过 8 层嵌套判定为非法字体。

## 3. 水平度量与字距排版（`hmtx` / `kern` / `GPOS`）
- `hmtx`：`gid < numberOfHMetrics` 读取 `(advanceWidth, lsb)`；`gid >= numberOfHMetrics` 复用第 `numberOfHMetrics - 1` 项的 `advanceWidth` 并读取自身 `lsb`。
- `kern` Format 0：按无符号 32 位键 `(left << 16) | right` 查表得有符号 `xAdvance` 调整量（font units）。
- `GPOS` PairPos（Lookup Type 2，关联 `kern` 特性）：按 Lookup 顺序及 Subtable 顺序查找首个命中项，支持 Format 1（PairSet 精确字形对）与 Format 2（`Coverage` Format 1/2 + `ClassDef` Format 1/2 类别矩阵），读取 `ValueFormat1 & 0x0004` 对应的 `xAdvance` 增量。
- 排版模式支持切换「GPOS 优先」「仅 kern」「禁用字距」，保留每个字形的浮点像素原点 `(x_f, y_f)` 与字形单位换算 `scale = pxSize / unitsPerEm`，默认不做整数像素吸附。

## 4. 精确解析覆盖光栅化、3x LCD 子像素与线性光合成
- 像素坐标系：`y` 向下，像素 `(i, j)` 对应半开矩形 `[i, i+1) × [j, j+1)`。
- **灰度模式**：按非零绕数规则计算每个像素方格内被轮廓覆盖的精确几何面积占比 `c(i, j) ∈ [0, 1]`（要求解析或高精度积分误差 `<= 1/512`）。
- **3x RGB / BGR LCD 子像素模式**：将每个像素水平均分为 3 个宽 `1/3` 的子列，分别计算 `3W` 个子列的精确解析覆盖率 `s[0..3W-1]`，再用 5 抽头对称滤波器 `[1/9, 2/9, 3/9, 2/9, 1/9]` 水平卷积（边界外补 0），按 RGB（或 BGR 反转）取 `(3i, 3i+1, 3i+2)` 作为 R/G/B 通道覆盖率。
- **线性光 Gamma 合成**：前景色与背景色先经标准 IEC 61966-2-1 sRGB 转线性光（`c <= 0.04045 ? c/12.92 : ((c+0.055)/1.055)^2.4`），逐通道执行 `out_lin = fg_lin * cov + bg_lin * (1 - cov)`，再转回 sRGB 四舍五入为 8 位整数 `0..255`。

## 5. 二进制 `.ttf` 导出与 JSON 报告
- 编辑复合组件位移/2x2 矩阵或字距对后导出的 `.ttf` 必须保持 4 字节表对齐、有效单表校验和与正确的 `head.checkSumAdjustment`。
- JSON 报告字段：`font_info`（`unitsPerEm`, `numGlyphs`, `checksum_valid`）、`layout`（每字符 `codepoint`, `gid`, `x_px`, `y_px`, `advance_px`, `kern_fu`）、`raster`（`width`, `height`, `mode`, `coverage_sha256`）。
