# Matroska 无损裁切与索引核对约定 (mkv-lace-cases)

## 1. 支持范围与 EBML/Matroska 子集
- 文件上限：128 MiB、8 条轨道、200,000 帧（含 lacing 展开后的帧）。
- Element ID：1 到 4 字节 VINT，保留前导标记位，必须使用最短编码；0x00 或超出 4 字节视为非法 ID。
- Element Size：1 到 8 字节 VINT，剥离前导标记位；所有数据位全为 1 表示未知长度（仅允许用于 `Segment`、`Cluster` 等 Master 元素）。
- 核心元素 ID：
  - `EBML (0x1A45DFA3)`, `Segment (0x18538067)`, `Void (0xEC)`
  - `SeekHead (0x114D9B74)`, `Seek (0x4DBB)`, `SeekID (0x53AB)`, `SeekPosition (0x53AC)`
  - `Info (0x1549A966)`, `TimestampScale (0x2AD7B1, 默认 1000000 ns)`, `Duration (0x4489)`
  - `Tracks (0x1654AE6B)`, `TrackEntry (0xAE)`, `TrackNumber (0xD7)`, `TrackUID (0x73C5)`, `TrackType (0x83: 1=video, 2=audio)`, `CodecID (0x86)`, `DefaultDuration (0x23E383)`, `CodecDelay (0x56AA, 默认 0)`, `SeekPreRoll (0x56BB, 默认 0)`
  - `Cluster (0x1F43B675)`, `Timestamp (0xE7)`, `SimpleBlock (0xA3)`, `BlockGroup (0xA0)`, `Block (0xA1)`, `BlockDuration (0x9B)`, `ReferenceBlock (0xFB, 有符号整数)`, `DiscardPadding (0x75A2, 有符号整数 ns)`
  - `Cues (0x1C53BB6B)`, `CuePoint (0xBB)`, `CueTime (0xB3)`, `CueTrackPositions (0xB7)`, `CueTrack (0xF7)`, `CueClusterPosition (0xF1)`, `CueRelativePosition (0xF0)`

## 2. Block 头部与四种 Lacing 规则
- `SimpleBlock`/`Block` 头部：`TrackNumber (VINT)` + `RelativeTimestamp (int16 大端，可为负)` + `Flags (1 字节)`。
- `SimpleBlock` 关键帧标志为 `Flags & 0x80`；`BlockGroup` 无任何 `ReferenceBlock` 子元素时视为关键帧。
- Lacing 类型取 `(Flags >> 1) & 0x03`：
  - `0` 无 lacing：剩余全部字节为单帧载荷。
  - `1` Xiph：首字节 `N-1`（帧数 `N >= 1`），前 `N-1` 帧各用连续 `0xFF` 累加至首个 `< 0xFF` 字节表示长度，末帧取剩余字节（必须 `>= 0`）。
  - `2` Fixed：首字节 `N-1`，剩余字节数必须能被 `N` 整除，否则报 `INVALID_FIXED_LACE`。
  - `3` EBML：首字节 `N-1`，第 0 帧长度为无符号 VINT，第 `i` 帧（`1 <= i <= N-2`）长度差为有符号 VINT `delta = raw - (2^(7*w - 1) - 1)`，第 `i` 帧长度 `len[i] = len[i-1] + delta`（必须 `>= 0`），末帧取剩余字节（必须 `>= 0`）。
- 帧显示时间戳：`pts_ns(k) = (Cluster.Timestamp + RelativeTimestamp) * TimestampScale + k * DefaultDuration`。

## 3. 无损裁切、预卷回溯、引用闭包与音频重打包
- 给定勾选轨道集合、半开输出纳秒区间 `[t0, t1)`（`0 <= t0 < t1`）：
  1. 对每条勾选轨道，找 `pts_ns <= t0 - SeekPreRoll` 的最近关键帧（若不存在则取该轨最早关键帧），保留 `pts_ns` 落在 `[keyframe_pts, t1)` 的所有帧。
  2. 若保留集合中包含带 `ReferenceBlock` 的 `BlockGroup`，每个 `ReferenceBlock` 指向同轨时间戳 `block_pts + ref * TimestampScale` 的帧；必须递归并入所有被引用帧构成引用闭包（引用目标不存在则报错 `DANGLING_REFERENCE`）。
  3. 基准平移：记所有保留帧最小时间戳刻为 `base_tick = min(pts_tick)`，输出时间戳统一减去 `base_tick`（保证非负）；保留各轨 `CodecDelay` 元数据。若某音频轨最末保留帧满足 `pts_ns + DefaultDuration > t1`，该帧须以 `BlockGroup` 写出并设置 `DiscardPadding = original_discard + (pts_ns + DefaultDuration - t1)`（上限为 `DefaultDuration`）。
  4. 音频重打包（可选）：对音频轨可指定模式 `none/xiph/fixed/ebml` 与每块上限 `L`（`1..8` 帧），仅合并相邻、无 `ReferenceBlock`/`DiscardPadding` 且时间戳间隔等于 `DefaultDuration` 的帧（`fixed` 模式仅合并等长帧，不等长时截断当前块），绝不修改任何帧的原始载荷字节。
  5. 分簇规则：输出块按时间排序分簇，若某块相对当前簇的 `rel_ts` 超出 `[-32768, 32767]`（或跨度超 `5000` 刻），必须开启新 `Cluster`。

## 4. Segment 相对 SeekHead 与 Cues 偏移及导出核对
- `SeekPosition` 与 `CueClusterPosition` 均相对于 `Segment` 载荷首字节（不含 `Segment` 元素 ID 与长度字段）。
- `CueRelativePosition` 相对于所属 `Cluster` 载荷首字节（不含 `Cluster` 元素 ID 与长度字段）。
- 输出 `SeekHead` 须索引 `Info`、`Tracks`、`Cues`；`Cues` 须为每个输出关键帧块生成 `CuePoint`。写出前须迭代收敛变长 VINT 字节偏移，确保所有指针零字节偏差。

## 5. 错误报告
- 截断 VINT/元素、非法或非最短 VINT ID、lacing 长度溢出或 Fixed 不能整除、悬空 `ReferenceBlock`、错位或越界 `SeekHead`/`Cues`、超限输入，须逐项返回 `{ code, byteOffset, elementId, message }`，并保持导入前的有效文件与编辑状态不变。
