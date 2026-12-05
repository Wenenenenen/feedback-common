"""RF64/RIFF-WAVE chunk-level reader and RF64 writer.

Implements the subset agreed in the task guide:
  * one fmt chunk, one data chunk, format tag 1 (linear PCM),
    sample rate 48000/96000, 1..8 channels, 16 or 24 bit;
  * all integers little-endian;
  * RIFF outer 32-bit length == file size - 8;
    RF64 outer and data 32-bit lengths are both 0xFFFFFFFF;
  * RF64 ds64 payload: three u64 (riff size-8, data length, sample frames)
    followed by a u32 table count and (FourCC, u64) entries. The data
    length always comes from ds64; table entries are consumed one by one,
    in table order, only by *other* chunks carrying 0xFFFFFFFF;
  * every chunk has an 8-byte header, odd payloads are followed by one
    padding byte; unknown chunks are skipped;
  * cue  : only 24-byte PCM entries accepted, sampleOffset is a frame;
  * LIST/adtl labl entries associate by cue id; in-container text is UTF-8;
  * r64m: fixed 320-byte records; flags@0, u64 frame@4, embedded label@28
    (256 bytes), link id@284; flag bit0 valid, bit3 linked label,
    bit4 embedded label UTF-8 (otherwise Windows-1252); labels NUL-terminated;
  * when r64m exists only its valid entries are used;
  * marker frames must lie inside data; duplicates keep original order;
  * output is always RF64 containing only ds64, fmt, data, r64m, with
    flags=17 and embedded UTF-8 labels; labels longer than 255 bytes
    reject the export.

No container libraries are used: every byte is positioned by this module
through os.pread / direct writes.
"""

from __future__ import annotations

import json
import os
import struct
from dataclasses import dataclass, field
from typing import BinaryIO

# ---------------------------------------------------------------- constants

RIFF_ID = b"RIFF"
RF64_ID = b"RF64"
WAVE_ID = b"WAVE"
DS64_ID = b"ds64"
FMT_ID = b"fmt "
DATA_ID = b"data"
CUE_ID = b"cue "
LIST_ID = b"LIST"
ADTL_ID = b"adtl"
LABL_ID = b"labl"
R64M_ID = b"r64m"

SENTINEL32 = 0xFFFFFFFF
HEADER_SIZE = 8
R64M_RECORD = 320
R64M_LABEL_MAX = 255
COPY_BUFFER = 1 << 20  # 1 MiB streaming copy buffer

VALID_RATES = (48000, 96000)
VALID_BPS = (16, 24)
MAX_CHANNELS = 8


class RiffError(Exception):
    """Structural problem. ``offset`` is the file offset of the bad chunk
    (or 0 when the problem is in the outer container)."""

    def __init__(self, message: str, offset: int = 0):
        super().__init__(message)
        self.offset = offset


# ---------------------------------------------------------------- data types


@dataclass(frozen=True)
class FormatInfo:
    tag: int
    channels: int
    sample_rate: int
    bytes_per_second: int
    block_align: int
    bits_per_sample: int

    @property
    def frame_size(self) -> int:
        return self.block_align


@dataclass(frozen=True)
class ChunkInfo:
    fourcc: str
    offset: int          # file offset of the chunk header
    size: int            # resolved 64-bit payload length
    sentinel: bool       # length came from a ds64 table entry
    padding: int         # 0 or 1 trailing pad byte


@dataclass(frozen=True)
class Marker:
    """A clapper marker. ``order`` preserves original entry order so that
    duplicate frames stay stable; ``label`` is already decoded text."""

    frame: int
    label: str
    source: str          # "r64m" or "cue"
    order: int


@dataclass
class ScanResult:
    path: str
    file_size: int
    is_rf64: bool
    fmt: FormatInfo | None = None
    total_frames: int = 0
    data_offset: int = 0          # file offset of data payload
    data_size: int = 0
    chunks: list[ChunkInfo] = field(default_factory=list)
    markers: list[Marker] = field(default_factory=list)
    dropped_markers: int = 0
    ds64_table: dict[str, list[int]] = field(default_factory=dict)
    bad_chunk_offset: int | None = None
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.error is None


# ---------------------------------------------------------------- small I/O


def _read_exact(fd: int, offset: int, size: int, what: str) -> bytes:
    """Read exactly ``size`` bytes at ``offset``; short reads are structural
    errors rather than truncated buffers."""
    data = os.pread(fd, size, offset)
    if len(data) != size:
        raise RiffError(f"截断的{what}（需要 {size} 字节，文件只剩 {len(data)}）", offset)
    return data


def _decode_label(raw: bytes, utf8: bool) -> str:
    raw = raw.split(b"\x00", 1)[0]
    codec = "utf-8" if utf8 else "cp1252"
    return raw.decode(codec)


# ---------------------------------------------------------------- fmt / ds64


def _parse_fmt(payload: bytes, offset: int) -> FormatInfo:
    if len(payload) != 16:
        raise RiffError(f"fmt 块长度必须为 16，实际 {len(payload)}", offset)
    tag, channels, rate, bps_avg, align, bps = struct.unpack("<HHIIHH", payload)
    if tag != 1:
        raise RiffError(f"仅支持格式1线性PCM，实际格式标记 {tag}", offset)
    if rate not in VALID_RATES:
        raise RiffError(f"采样率须为 48000 或 96000，实际 {rate}", offset)
    if not 1 <= channels <= MAX_CHANNELS:
        raise RiffError(f"声道数须在 1..8，实际 {channels}", offset)
    if bps not in VALID_BPS:
        raise RiffError(f"位深须为 16 或 24，实际 {bps}", offset)
    if align != channels * bps // 8:
        raise RiffError(
            f"块对齐 {align} 与声道/位深不一致（应为 {channels * bps // 8}）", offset
        )
    if bps_avg != rate * align:
        raise RiffError(f"平均字节率 {bps_avg} 与采样率/对齐不一致", offset)
    return FormatInfo(tag, channels, rate, bps_avg, align, bps)


def _parse_ds64(fd: int, chunk_offset: int, size32: int) -> tuple[
    int, int, int, dict[str, list[int]]
]:
    if size32 < 28:
        raise RiffError(f"ds64 载荷过短：{size32} 字节", chunk_offset)
    body = _read_exact(fd, chunk_offset + 8, size32, "ds64 载荷")
    riff_size, data_size, frames = struct.unpack_from("<QQQ", body, 0)
    (count,) = struct.unpack_from("<I", body, 24)
    used = 28 + count * 12
    if used > size32:
        raise RiffError(
            f"ds64 表项数 {count} 超出载荷（需 {used} 字节，仅有 {size32}）",
            chunk_offset,
        )
    if used != size32:
        raise RiffError(
            f"ds64 载荷有 {size32 - used} 个多余字节", chunk_offset
        )
    table: dict[str, list[int]] = {}
    pos = 28
    for _ in range(count):
        fourcc, length = struct.unpack_from("<4sQ", body, pos)
        table.setdefault(fourcc.decode("ascii", "replace"), []).append(length)
        pos += 12
    return riff_size, data_size, frames, table


# ---------------------------------------------------------------- markers


def _parse_cue(fd: int, chunk: ChunkInfo) -> list[tuple[int, int]]:
    """Return (cue id, frame) pairs in file order."""
    body = _read_exact(fd, chunk.offset + 8, chunk.size, "cue 载荷")
    if chunk.size < 4 or (chunk.size - 4) % 24 != 0:
        raise RiffError(
            f"cue 块长度 {chunk.size} 不符合 4 + 24×N 结构", chunk.offset
        )
    (count,) = struct.unpack_from("<I", body, 0)
    if 4 + count * 24 != chunk.size:
        raise RiffError(
            f"cue 声明 {count} 条与块长度 {chunk.size} 不符", chunk.offset
        )
    out: list[tuple[int, int]] = []
    pos = 4
    for _ in range(count):
        cue_id, sample_pos, riff_id, chunk_start, block_start, frame = (
            struct.unpack_from("<II4sIII", body, pos)
        )
        if riff_id != DATA_ID or chunk_start != 0 or block_start != 0:
            raise RiffError(
                f"cue 条目 {cue_id} 不是 data PCM 定位条目", chunk.offset
            )
        out.append((cue_id, frame))
        pos += 24
    return out


def _parse_adtl_labels(fd: int, chunk: ChunkInfo) -> dict[int, str]:
    """Parse LIST/adtl; only labl sub-chunks are meaningful, and text inside
    the container is UTF-8 per the agreed subset."""
    body = _read_exact(fd, chunk.offset + 8, chunk.size, "LIST 载荷")
    if chunk.size < 4 or body[:4] != ADTL_ID:
        raise RiffError("仅支持 LIST/adtl", chunk.offset)
    labels: dict[int, str] = {}
    pos = 4
    end = chunk.size
    while pos < end:
        if end - pos < 8:
            raise RiffError("adtl 子块头部不完整", chunk.offset)
        sub_id, sub_size = struct.unpack_from("<4sI", body, pos)
        sub_payload = pos + 8
        sub_end = sub_payload + sub_size
        if sub_end > end:
            raise RiffError("adtl 子块超出 LIST 边界", chunk.offset)
        if sub_id == LABL_ID:
            if sub_size < 4:
                raise RiffError("labl 载荷短于 4 字节", chunk.offset)
            (cue_id,) = struct.unpack_from("<I", body, sub_payload)
            text = body[sub_payload + 4:sub_end].split(b"\x00", 1)[0]
            labels[cue_id] = text.decode("utf-8")
        # any other adtl sub-type is ignored; odd padding still applies
        pos = sub_end + (sub_size & 1)
    if pos != end:
        raise RiffError("adtl 子块未对齐到 LIST 边界", chunk.offset)
    return labels


def _parse_r64m(
    fd: int, chunk: ChunkInfo, linked: dict[int, str]
) -> list[Marker]:
    if chunk.size % R64M_RECORD != 0:
        raise RiffError(
            f"r64m 长度 {chunk.size} 不是 320 的整数倍", chunk.offset
        )
    markers: list[Marker] = []
    count = chunk.size // R64M_RECORD
    base = chunk.offset + 8
    for i in range(count):
        rec = _read_exact(fd, base + i * R64M_RECORD, R64M_RECORD, "r64m 条目")
        (flags,) = struct.unpack_from("<I", rec, 0)
        if not (flags & 0x1):
            continue  # bit0: entry disabled
        (frame,) = struct.unpack_from("<Q", rec, 4)
        if flags & 0x8:  # bit3: label comes from a cue/labl link id
            (link_id,) = struct.unpack_from("<I", rec, 284)
            label = linked.get(link_id, "")
        else:
            label = _decode_label(rec[28:284], utf8=bool(flags & 0x10))
        markers.append(Marker(frame=frame, label=label, source="r64m", order=i))
    return markers


# ---------------------------------------------------------------- scanning


def scan(path: str, max_file_size: int = 8 * 2 ** 30) -> ScanResult:
    """Walk every chunk of a RIFF/RF64 WAVE file using 64-bit lengths.

    Streaming pread only: the data payload and large unknown chunks are
    never loaded into memory.
    """
    file_size = os.path.getsize(path)
    res = ScanResult(path=path, file_size=file_size, is_rf64=False)
    if file_size > max_file_size:
        raise RiffError(
            f"文件 {file_size} 字节超过 {max_file_size} 字节上限", 0
        )
    fd = os.open(path, os.O_RDONLY)
    try:
        if file_size < 12:
            raise RiffError("文件短于 12 字节，无 RIFF 外层", 0)
        outer = _read_exact(fd, 0, 12, "RIFF 外层")
        outer_id, outer_size, form = struct.unpack("<4sI4s", outer)
        if form != WAVE_ID:
            raise RiffError(f"表单类型 {form!r} 不是 WAVE", 0)
        if outer_id == RF64_ID:
            res.is_rf64 = True
        elif outer_id != RIFF_ID:
            raise RiffError(f"外层标识 {outer_id!r} 既非 RIFF 也非 RF64", 0)

        ds64_data_size = 0
        ds64_frames = 0
        table: dict[str, list[int]] = {}

        pos = 12
        if res.is_rf64:
            if file_size < pos + 8:
                raise RiffError("RF64 缺少 ds64 块", pos)
            cid, size32 = struct.unpack(
                "<4sI", _read_exact(fd, pos, 8, "ds64 头部")
            )
            if cid != DS64_ID:
                raise RiffError("RF64 紧跟 WAVE 的必须是 ds64 块", pos)
            riff64, ds64_data_size, ds64_frames, table = _parse_ds64(
                fd, pos, size32
            )
            res.ds64_table = {k: list(v) for k, v in table.items()}
            if riff64 != file_size - 8:
                raise RiffError(
                    f"ds64 RIFF 尺寸 {riff64} 与实际 {file_size - 8} 不符",
                    pos,
                )
            if outer_size != SENTINEL32:
                raise RiffError("RF64 外层 32 位长度必须为 0xFFFFFFFF", 0)
            # ds64 itself never carries a sentinel length
            res.chunks.append(
                ChunkInfo("ds64", pos, size32, False, size32 & 1)
            )
            pos += 8 + size32 + (size32 & 1)
        else:
            if outer_size != file_size - 8:
                raise RiffError(
                    f"RIFF 外层长度 {outer_size} 与实际 {file_size - 8} 不符",
                    0,
                )

        fmt_seen = False
        data_seen = False
        r64m_seen = False
        cue_pairs: list[tuple[int, int]] = []
        labl_map: dict[int, str] = {}
        r64m_raw: list[Marker] = []

        while pos < file_size:
            if file_size - pos < HEADER_SIZE:
                raise RiffError("块头部不完整", pos)
            cid_bytes, size32 = struct.unpack(
                "<4sI", _read_exact(fd, pos, HEADER_SIZE, "块头部")
            )
            cid = cid_bytes.decode("ascii", "replace")
            sentinel = False
            if size32 == SENTINEL32:
                if not res.is_rf64:
                    raise RiffError(
                        f"RIFF 文件的 {cid} 块出现 0xFFFFFFFF 长度", pos
                    )
                if cid_bytes == DATA_ID:
                    size64 = ds64_data_size
                else:
                    queue = table.get(cid)
                    if not queue:
                        raise RiffError(
                            f"哨兵块 {cid} 在 ds64 表中没有对应表项", pos
                        )
                    size64 = queue.pop(0)  # same-FourCC FIFO consumption
                    sentinel = True
            else:
                size64 = size32

            payload_off = pos + HEADER_SIZE
            payload_end = payload_off + size64
            if payload_end > file_size:
                raise RiffError(
                    f"{cid} 块载荷越过文件尾（结束于 {payload_end}，"
                    f"文件大小 {file_size}）",
                    pos,
                )
            padding = size64 & 1
            if payload_end + padding > file_size:
                raise RiffError(f"{cid} 块的奇数填充字节缺失", pos)

            chunk = ChunkInfo(cid, pos, size64, sentinel, padding)
            res.chunks.append(chunk)

            if cid_bytes == FMT_ID:
                if fmt_seen:
                    raise RiffError("出现第二个 fmt 块", pos)
                res.fmt = _parse_fmt(
                    _read_exact(fd, payload_off, size64, "fmt 载荷"), pos
                )
                fmt_seen = True
            elif cid_bytes == DATA_ID:
                if data_seen:
                    raise RiffError("出现第二个 data 块", pos)
                if res.is_rf64 and size32 != SENTINEL32:
                    raise RiffError("RF64 的 data 32 位长度必须为 0xFFFFFFFF", pos)
                if res.is_rf64 and size64 != ds64_data_size:
                    raise RiffError("data 长度与 ds64 记录不一致", pos)
                res.data_offset = payload_off
                res.data_size = size64
                data_seen = True
            elif cid_bytes == CUE_ID:
                cue_pairs = _parse_cue(fd, chunk)
            elif cid_bytes == LIST_ID:
                labl_map.update(_parse_adtl_labels(fd, chunk))
            elif cid_bytes == R64M_ID:
                r64m_seen = True
                r64m_raw = _parse_r64m(fd, chunk, labl_map)
            # unknown chunks: validated boundaries only, then skipped

            pos = payload_end + padding

        if pos != file_size:
            raise RiffError(f"遍历结束位置 {pos} 不等于文件大小 {file_size}", pos)
        if res.is_rf64:
            leftover = {k: v for k, v in table.items() if v}
            if leftover:
                raise RiffError(
                    f"ds64 表项未被全部消费，剩余 {leftover}，表与实际块不一致", 12
                )
        if not fmt_seen:
            raise RiffError("缺少 fmt 块", 0)
        if not data_seen:
            raise RiffError("缺少 data 块", 0)

        frame_size = res.fmt.frame_size
        if res.data_size % frame_size != 0:
            raise RiffError(
                f"data 长度 {res.data_size} 不是帧大小 {frame_size} 的整数倍",
                res.data_offset - 8,
            )
        data_frames = res.data_size // frame_size
        if res.is_rf64:
            if ds64_frames != data_frames:
                raise RiffError(
                    f"ds64 帧数 {ds64_frames} 与 data 推算 {data_frames} 不符",
                    0,
                )
        res.total_frames = data_frames

        # marker assembly: r64m wins outright when present
        if r64m_seen:
            candidates = r64m_raw
        else:
            candidates = [
                Marker(frame=frame, label=labl_map.get(cue_id, ""),
                       source="cue", order=i)
                for i, (cue_id, frame) in enumerate(cue_pairs)
            ]
        kept: list[Marker] = []
        dropped = 0
        for m in candidates:
            if 0 <= m.frame < data_frames:
                kept.append(m)
            else:
                dropped += 1
        kept.sort(key=lambda m: (m.frame, m.order))
        res.markers = kept
        res.dropped_markers = dropped
        return res

    except RiffError as exc:
        # Everything parsed before the bad chunk stays available.
        res.bad_chunk_offset = exc.offset
        res.error = str(exc)
        return res
    finally:
        os.close(fd)


# ---------------------------------------------------------------- export


def _build_r64m(markers: list[Marker]) -> bytes:
    out = bytearray()
    for m in markers:
        rec = bytearray(R64M_RECORD)
        struct.pack_into("<I", rec, 0, 17)  # bit0 valid | bit4 UTF-8
        struct.pack_into("<Q", rec, 4, m.frame)
        label_bytes = m.label.encode("utf-8")
        if len(label_bytes) > R64M_LABEL_MAX:
            raise ValueError(f"标签超过 255 字节：{m.label[:20]}…")
        rec[28:28 + len(label_bytes)] = label_bytes
        # link id @284 stays zero: output always uses embedded labels
        out += rec
    return bytes(out)


def remap_markers(
    markers: list[Marker], segments: list[tuple[int, int]]
) -> tuple[list[Marker], int]:
    """Map source markers onto the concatenated half-open segments.

    A marker at frame f belongs to segment [a, b) iff a <= f < b. With
    duplicated segments the *first* matching segment in playlist order
    owns it; identical frames keep original entry order. Returns remapped
    markers (sorted by output frame then original order) and dropped count.
    """
    out: list[Marker] = []
    dropped = 0
    cursor = 0
    boundaries: list[tuple[int, int, int]] = []  # a, b, output start
    for a, b in segments:
        boundaries.append((a, b, cursor))
        cursor += b - a
    for m in markers:
        owner = None
        for a, b, out_start in boundaries:
            if a <= m.frame < b:
                owner = (out_start + (m.frame - a),)
                break
        if owner is None:
            dropped += 1
            continue
        out.append(
            Marker(frame=owner[0], label=m.label, source=m.source,
                   order=m.order)
        )
    out.sort(key=lambda m: (m.frame, m.order))
    return out, dropped


def export_rf64(
    scan_res: ScanResult,
    segments: list[tuple[int, int]],
    out_path: str,
    manifest_path: str | None = None,
    progress=None,
) -> dict:
    """Concatenate up to 64 half-open frame intervals into a new RF64 file.

    PCM bytes are copied verbatim with a 1 MiB buffer. A ``.part`` file is
    written while work is in progress and renamed on success, so a failed
    export always leaves the completed bytes behind and never a half-named
    target. ``progress`` is an optional callable(bytes_copied, total_bytes).
    """
    if scan_res.error:
        raise RiffError("源文件结构有错误，拒绝导出", scan_res.bad_chunk_offset or 0)
    fmt = scan_res.fmt
    if fmt is None:
        raise RiffError("缺少 fmt 信息", 0)
    if not 1 <= len(segments) <= 64:
        raise ValueError("拼接区间数量须在 1..64")
    total_frames = scan_res.total_frames
    norm: list[tuple[int, int]] = []
    for idx, (a, b) in enumerate(segments):
        if not (0 <= a < b <= total_frames):
            raise ValueError(
                f"区间 {idx} [{a}, {b}) 越界，合法范围 [0, {total_frames})"
            )
        norm.append((a, b))

    # Label length is validated before any byte is written.
    out_markers, dropped = remap_markers(scan_res.markers, norm)
    r64m_body = _build_r64m(out_markers)

    frame_size = fmt.frame_size
    out_frames = sum(b - a for a, b in norm)
    data_size = out_frames * frame_size
    r64m_pad = len(r64m_body) & 1
    # ds64 payload is exactly 28 bytes: no table entries are ever needed
    # because every output chunk length fits the 32-bit header fields
    # except data, whose length lives in ds64.
    riff_size = 12 + (8 + 28) + (8 + 16) + (8 + data_size) + (
        8 + len(r64m_body) + r64m_pad
    ) - 8
    part_path = out_path + ".part"
    copied = 0

    src_fd = os.open(scan_res.path, os.O_RDONLY)
    try:
        dst_fd = os.open(
            part_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644
        )
        try:
            # ---- header: RIFF placeholder, ds64, fmt, data placeholder
            os.write(dst_fd, struct.pack("<4sI4s", RF64_ID, SENTINEL32, WAVE_ID))
            os.write(dst_fd, DS64_ID + struct.pack("<I", 28))
            os.write(
                dst_fd,
                struct.pack(
                    "<QQQI", riff_size, data_size, out_frames, 0
                ),
            )
            fmt_payload = _read_exact(
                src_fd,
                next(c.offset + 8 for c in scan_res.chunks if c.fourcc == "fmt "),
                16,
                "fmt 载荷",
            )
            os.write(dst_fd, FMT_ID + struct.pack("<I", 16) + fmt_payload)
            os.write(dst_fd, DATA_ID + struct.pack("<I", SENTINEL32))

            # ---- data: verbatim PCM copies, interval by interval
            for a, b in norm:
                src_off = scan_res.data_offset + a * frame_size
                remaining = (b - a) * frame_size
                while remaining:
                    chunk = min(COPY_BUFFER, remaining)
                    buf = os.pread(src_fd, chunk, src_off)
                    if len(buf) != chunk:
                        raise RiffError(
                            f"源 data 读取不完整（{src_off}）",
                            scan_res.data_offset - 8,
                        )
                    os.write(dst_fd, buf)
                    src_off += chunk
                    remaining -= chunk
                    copied += chunk
                    if progress is not None:
                        progress(copied, data_size)

            # ---- markers
            os.write(dst_fd, R64M_ID + struct.pack("<I", len(r64m_body)))
            os.write(dst_fd, r64m_body)
            if r64m_pad:
                os.write(dst_fd, b"\x00")
            os.fsync(dst_fd)
        finally:
            os.close(dst_fd)
    finally:
        os.close(src_fd)

    final_size = os.path.getsize(part_path)
    if final_size != riff_size + 8:
        raise RiffError(
            f"输出大小 {final_size} 与预期 {riff_size + 8} 不符，已保留 {part_path}",
            0,
        )
    os.rename(part_path, out_path)

    manifest = {
        "source": {
            "path": scan_res.path,
            "file_size": scan_res.file_size,
            "rf64": scan_res.is_rf64,
            "frames": scan_res.total_frames,
            "data_offset": scan_res.data_offset,
        },
        "output": {
            "path": out_path,
            "file_size": final_size,
            "frames": out_frames,
            "data_size": data_size,
            "riff_size_field": riff_size,
            "data_size_field": data_size,
            "frame_count_field": out_frames,
        },
        "segments": [
            {"index": i, "source_start_frame": a, "source_end_frame": b,
             "output_start_frame": sum(
                 x[1] - x[0] for x in norm[:i]
             )}
            for i, (a, b) in enumerate(norm)
        ],
        "markers": [
            {"frame": m.frame, "label": m.label, "source": m.source}
            for m in out_markers
        ],
        "dropped_markers": dropped,
    }
    if manifest_path is not None:
        with open(manifest_path, "w", encoding="utf-8") as fh:
            json.dump(manifest, fh, ensure_ascii=False, indent=2)
    return manifest


# ---------------------------------------------------------------- preview


def virtual_wav_header(scan_res: ScanResult) -> bytes:
    """Build a classic RIFF/WAVE header wrapping the existing data payload.

    Used by the browser preview endpoint: the bytes are served from the
    original file via Range requests, so nothing is duplicated on disk.
    Only invoked for files at or below the 8 GiB input cap.
    """
    fmt = scan_res.fmt
    data_size = scan_res.data_size
    riff_size = 4 + (8 + 16) + (8 + data_size)
    return (
        struct.pack("<4sI4s", RIFF_ID, riff_size, WAVE_ID)
        + FMT_ID
        + struct.pack(
            "<IHHIIHH",
            16,
            fmt.tag,
            fmt.channels,
            fmt.sample_rate,
            fmt.bytes_per_second,
            fmt.block_align,
            fmt.bits_per_sample,
        )
        + DATA_ID
        + struct.pack("<I", data_size)
    )
