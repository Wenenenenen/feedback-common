# MP3 比特蓄水池无损拼接与增益微调约定 (mp3-reservoir-cases)

## 1. 支持格式与上限
- 仅支持 MPEG-1 Audio Layer III（`version=3`, `layer=1`），采样率 `44100 / 48000 / 32000 Hz`，声道模式 `mono(3)`、`stereo(0)`、`joint_stereo(1)`、`dual_channel(2)`；可跳过并保留首部 ID3v2 与尾部 ID3v1 标签。
- 单次工程最多导入 4 份同采样率且同声道数（单声道为 1，其余模式均为 2）的 MP3 文件；输出上限 `12,000` 帧。
- 码率表（索引 `1..14`，单位 kbps）：`[32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]`；索引 `0` 与 `15` 非法，采样率索引 `3` 非法。
- 帧字节长：`frame_len = floor(144000 * bitrate_kbps / sample_rate) + padding_bit`。
- 检测并剥离输入中的 Xing/Info VBR 头帧（其 `main_data` 全为元数据而非音频帧，不计入音频帧序号）。

## 2. CRC-16 与边信息位布局
- 当 `protection_bit == 0` 时帧头后紧跟 2 字节大端 CRC-16：多项式 `0x8005`、初值 `0xFFFF`、MSB 优先，覆盖帧头第 2~3 字节（16 比特）加完整边信息（单声道 17 字节 = 136 比特；双声道 32 字节 = 256 比特）。
- 边信息字段（MSB 优先）：
  - `main_data_begin`：9 比特无符号整数（范围 `0..511` 字节）。
  - `private_bits`：单声道 5 比特，双声道 3 比特。
  - `scfsi`：单声道 4 比特，双声道 8 比特。
  - 随后依次为 `gr in {0,1}`, `ch in {0..nch-1}` 共 `2 * nch` 个 59 比特块，每块内偏移：
    - `[0..11]`：`part2_3_length`（12 比特）
    - `[12..20]`：`big_values`（9 比特）
    - `[21..28]`：`global_gain`（8 比特无符号，步进约 1.5 dB）
    - `[29..58]`：其余 30 比特（原样保留）。
- 每帧音频载荷字节数：`d_i = ceil(sum(part2_3_length) / 8)`。从前面各帧槽位拼接形成的滚动蓄水池尾部回退 `main_data_begin` 字节起截取 `d_i` 字节（须满足 `main_data_begin <= available_reservoir` 且 `d_i <= main_data_begin + slot_size_i`，否则报 `RESERVOIR_UNDERFLOW` 或 `MAIN_DATA_OVERFLOW`）。

## 3. 片段编辑与 global_gain 步进改写
- 编辑列表由若干 `{ sourceId, startFrame, endFrame, gainStep }` 组成，表示左闭右开 `[startFrame, endFrame)` 音频帧切片，`gainStep` 为 `[-20, 20]` 整数。
- 对输出中该段的每个粒度每声道，新值 `g_new = clamp(g_old + gainStep, 0, 255)`，直接位级写入边信息；若发生钳位须记录 `(outputFrame, gr, ch, rawValue, clampedValue)`。受保护帧须重算 CRC-16；`main_data` 原始比特一字不改。

## 4. 全局最小总字节数蓄水池重排（动态规划）
- 输出音频帧统一 `padding_bit = 0`，保留每帧原有的 `protection_bit`（CRC 开关），因此第 `i` 帧选码率索引 `b_i in {1..14}` 时的槽位容量为 `S_i(b_i) = floor(144000 * br[b_i] / sr) - (4 + crc_bytes_i + side_bytes)`。
- 状态定义：第 `i` 帧写入前的可用蓄水池字节数 `u_i in [0, 511]`，初始 `u_0 = 0`。
- 第 `i` 帧选 `b_i` 合法当且仅当 `u_i + S_i(b_i) >= d_i`；此时置该帧 `main_data_begin = u_i`，下一帧状态转移为 `u_{i+1} = min(511, u_i + S_i(b_i) - d_i)`；若 `u_i + S_i(b_i) - d_i > 511`，在当前帧 `main_data` 后补 `(u_i + S_i(b_i) - d_i) - 511` 字节 `0x00` 填充再供后续帧回溯。
- 首帧超限规则：若首帧 `d_0 > S_0(14)` 且 `d_0 <= S_0(14) + 511`，须在首帧前自动插入 1 帧静音前导帧（`d = 0`, `part2_3_length = 0`, `main_data_begin = 0`，无 CRC），并将其纳入同一最小总字节数 DP 求解；若任意帧 `d_i > S_i(14) + 511`，报 `PAYLOAD_EXCEEDS_MAX_RESERVOIR`。
- 优化目标：全局最小化输出全部音频帧（含必要静音前导帧）的总字节数；若总字节数相同，按最早出现差异的帧选择较小码率索引 `b_i` 破平。
- 输出首帧须写入合法 `Xing`（VBR）或 `Info`（全帧同码率）头帧，包含正确的总音频帧数、总音频字节数和 100 项 TOC 偏移表。

## 5. 错误报告
- 坏同步/垃圾间隙、非法码率或采样率码、CRC-16 不匹配、蓄水池越界、混采样率或混声道数拼接，均须返回 `{ code, byteOffset, frameIndex, message }` 且保留当前已加载工程与编辑列表。
