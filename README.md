# 蓄水池 Splicer

MP3 比特蓄水池（bit reservoir）无损拼接与 1.5 dB 增益步进微调的纯前端工具。
自己读写 MPEG-1 Audio Layer III 的帧头、CRC-16、边信息与 `main_data` 蓄水池，
不依赖 ffmpeg、lame 或任何现成 MP3 库。

![界面](https://img.shields.io/badge/MPEG--1_III-44100%2F48000%2F32000-338ced)

## 运行

```bash
cd mp3-reservoir-splicer
python3 -m http.server 8123
# 打开 http://localhost:8123/index.html
```

> 样例按钮通过 `fetch` 读取 `samples/`，因此需要本地服务器；
> 直接双击打开（`file://`）时仍可手动拖入文件。

## 能做什么

- **最多 4 份**同采样率、同声道数的 MPEG-1 Layer III 素材；输出上限 **12,000 帧**。
- 用 `[startFrame, endFrame)` 片段按顺序拼接，每段可设 **[-20, 20]** 的 `global_gain` 步进（每步 ≈ 1.5 dB）。
- 位级改写边信息：写入新 `global_gain`、钳位到 `[0, 255]` 并报告每次钳位；`main_data` 一比特不改。
- 受保护帧（`protection_bit == 0`）按 CRC-16（多项式 `0x8005`，初值 `0xFFFF`，MSB 优先，
  覆盖帧头第 2~3 字节 + 完整边信息）**重算保护**。
- **全局最小总字节数**蓄水池重排：动态规划在 `u ∈ [0,511]` 状态上求最优码率组合，
  允许借前帧蓄水池装下超过单帧槽位的载荷；同总字节时按最早帧的较小码率索引破平。
- 首帧载荷超过单帧 320 kbps 槽位时，自动补 **1 帧最少静音前导帧**并纳入同一 DP；
  超过 `320k 槽位 + 511` 则报 `PAYLOAD_EXCEEDS_MAX_RESERVOIR`。
- 输出首帧写入合法 `Xing`（VBR）/`Info`（全帧同码率）头，含总帧数、总字节数与 100 项 TOC。
- 撤销 / 重做、蓄水池曲线 + 跨帧回退弧线可视化、试听、导出。
- **导出 → 导入往返校验**：载荷哈希、逐帧增益、CRC-16 全一致。

## 错误报告

所有解析 / 拼接错误返回 `{ code, byteOffset, frameIndex, message }`，并**保留当前工程与编辑列表**：

| code | 含义 |
|---|---|
| `BAD_SYNC` | 坏同步 / 垃圾间隙 |
| `ILLEGAL_BITRATE` / `ILLEGAL_SAMPLE_RATE` | 非法码率 / 采样率索引 |
| `UNSUPPORTED_VERSION` / `UNSUPPORTED_LAYER` | 非 MPEG-1 / 非 Layer III |
| `TRUNCATED_FRAME` | 帧被截断 |
| `CRC_MISMATCH` | CRC-16 不匹配 |
| `RESERVOIR_UNDERFLOW` / `MAIN_DATA_OVERFLOW` | 蓄水池越界 |
| `PAYLOAD_EXCEEDS_MAX_RESERVOIR` | 载荷超过最大蓄水池 |
| `MIXED_SAMPLE_RATE` / `MIXED_CHANNELS` | 混采样率 / 混声道数 |
| `TOO_MANY_SOURCES` / `OUTPUT_FRAME_LIMIT` | 素材或输出帧超限 |
| `INVALID_RANGE` / `INVALID_GAIN_STEP` | 片段区间 / 增益步进非法 |

## 结构

```
index.html          界面骨架
css/app.css         样式（自带明暗主题）
js/core.js          核心引擎：解析 / 位级改写 / CRC / DP 重排 / Xing
js/app.js           交互层：导入、编辑、撤销、图表、试听、校验
samples/            样例（clip_a / clip_b / sample_crc_protected）
tests/test-core.js  解析、增益、DP、往返、性能（含 12,000 帧 ≤ 2.5s）
tests/test-dp.js    DP 总字节对拍暴力枚举
```

## 测试

```bash
node tests/test-core.js   # 35 项
node tests/test-dp.js     # 5 项，DP 最优性对拍
```

## 蓄水池模型（简述）

设第 `i` 帧槽位 `S_i(b) = floor(144000·br[b]/sr) − (4 + crcBytes_i + sideBytes)`，
载荷 `d_i = ceil(Σ part2_3_length / 8)`。状态 `u_i` 为写入前可用蓄水池字节：

- 合法条件 `u_i + S_i(b) ≥ d_i`；
- 转移 `u_{i+1} = min(511, u_i + S_i(b) − d_i)`；溢出部分补 `0x00` 供后续回溯；
- 每帧写 `main_data_begin = u_i`，代价 `frameLength(b)`，目标最小化总字节。

编码时把各帧载荷（及补零）拼成连续 `main_data` 流，第 `i` 帧的载荷起点
`C_i = O_i − main_data_begin_i`（`O_i` 为该帧槽位在流中的起点），
与解码器的回溯窗口完全一致，因此解码音频与源逐字节相同。
