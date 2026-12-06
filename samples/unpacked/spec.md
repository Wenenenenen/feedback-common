# exr-scanline-cases 格式与 OpenEXR 扫描行子集约定

## 1. 支持的 OpenEXR 2.0 单部分扫描行子集
- 魔数：`0x76 0x2f 0x31 0x01`；版本字段 32 位小端整数，低 8 位须为 `2`，高 24 位不支持 tiled(bit 9)、deep(bit 11)、multipart(bit 12)，遇不支持标志须指出原因并拒收。
- 文件头属性：循环读 `name(\0)`, `type(\0)`, `size(uint32)`, `payload[size]`，遇空字节 `\0` 结束。
- 必需属性：
  - `channels` (`chlist`)：重复读 `name(\0)`, `pixel_type(int32: 0=UINT, 1=HALF, 2=FLOAT)`, `pLinear(uint8)`, `reserved(3B)`, `xSampling(int32: 1或2)`, `ySampling(int32: 1或2)`，遇空字节结束。通道须按 `name` 严格 ASCII 字节升序排列，最多 16 通道。
  - `compression` (1 字节)：`0=NONE`(1行/块)、`1=RLE`(1行/块)、`2=ZIPS`(1行/块)、`3=ZIP`(16行/块)。
  - `dataWindow`, `displayWindow` (`box2i`)：4 个 `int32` `(xMin, yMin, xMax, yMax)` 闭区间，宽高 `xMax-xMin+1`、`yMax-yMin+1`（最大 1024×1024，支持负坐标与越界/裁切）。
  - `lineOrder` (1 字节)：支持 `0=INCREASING_Y`。

## 2. 偏移表、扫描行块与压缩链路
- 偏移表紧跟文件头：`num_chunks = ceil(dataHeight / lines_per_chunk)` 个 `uint64` 小端文件偏移。
- 每块：`chunk_y(int32)`, `packed_size(int32)`, `payload[packed_size]`。第 `c` 块期望 `expected_y = yMin + c * lines_per_chunk`，行数 `min(lines_per_chunk, yMax - expected_y + 1)`。
- 块内未压缩原始字节排布：按行 `y` 升序，行内按 `channels` 的 ASCII 顺序连续存放各通道；通道仅在 `y` 被 `ySampling` 整除（负 `y` 同样按余数为 0）时出现，行内采样为闭区间 `[xMin, xMax]` 内被 `xSampling` 整除的像素，每采样 2 字节（`HALF`）或 4 字节（`UINT`/`FLOAT`）小端序，由此唯一确定 `raw_size`。
- **压缩块未缩减回退**：在 `RLE`/`ZIPS`/`ZIP` 下，若 `packed_size == raw_size`，载荷即为未压缩原始字节，直接解包（不解压、不做 Predictor 与反交错）；若 `packed_size < raw_size`：
  - `ZIPS`/`ZIP`：标准 zlib 解压至 `raw_size` 字节，再执行 Predictor 解码与反交错。
  - `RLE`：有符号字节游程解码（读 `int8 n`：`n < 0` 原样拷后续 `-n` 字节，`n >= 0` 重复后续 1 字节 `n + 1` 次）至 `raw_size` 字节，再执行 Predictor 解码与反交错。
- **OpenEXR Predictor 与奇偶半区交织**：
  - 编码：偶索引 `raw[0,2,...]` 放前半 `tmp[0..(N+1)//2 - 1]`，奇索引放后半；再 `i = N-1` 降序至 `1` 算 `tmp[i] = (tmp[i] - tmp[i-1] + 128) & 0xFF`。
  - 解码：`i = 1..N-1` 升序算 `tmp[i] = (tmp[i-1] + tmp[i] - 128) & 0xFF`，再还原 `raw[2k] = tmp[k]`、`raw[2k+1] = tmp[(N+1)//2 + k]`。

## 3. IEEE 754 `HALF` 手写位级编解码与审计
- `sign = (h >> 15) & 1`, `exp = (h >> 10) & 0x1F`, `mant = h & 0x3FF`：
  - `exp == 0 && mant == 0`: `±0.0`；
  - `exp == 0 && mant != 0`: 次正规数 `(-1)^sign * (mant/1024) * 2^(-14)`（计入 `subnormal_count`）；
  - `1 <= exp <= 30`: 正规数 `(-1)^sign * (1 + mant/1024) * 2^(exp-15)`；
  - `exp == 31 && mant == 0`: `±Inf`（记录坐标 `(x,y)`）；
  - `exp == 31 && mant != 0`: `NaN`（记录坐标 `(x,y)`）。
- 重编码时未修改的 `HALF` 采样保持原始位模式无损；修改值转 `HALF` 采用 IEEE 754 就近舍入到偶数。

## 4. 坏块隔离容错与修复重编码
- 任一块偏移越界、`chunk_y != expected_y`、`packed_size` 越界、解压失败或解压长度 `!= raw_size`，仅标记该块损坏（记录块号、行范围 `[y0, y1]` 及原因），其余完好块照常解码可浏览。
- 修复选定通道 `NaN`/`±Inf`：基于未修复原快照，用同通道 4 邻有效有限像素均值替换（4 邻全非有限时置 `0.0`），支持按 `NONE`/`RLE`/`ZIP` 导出合规 `.exr`（重编码压缩不缩减时须回退存原始字节）与审计 JSON。
