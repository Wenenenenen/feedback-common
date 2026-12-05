"""Subprocess entry points for scan / waveform / export.

The web server runs as one small process and spawns a fresh worker per
job. A worker exits when its single job finishes, so the service's
resident footprint never accumulates file data; each job touches the
disk through streaming pread/pwrite with a 1 MiB buffer.

Usage:
    python -I workers.py scan   <path>
    python -I workers.py peaks  <path> <buckets>
    python -I workers.py export <scan.json> <plan.json> <out.rf64> <manifest.json>

All machine output is one JSON document on stdout; progress lines during
export are written to stderr as JSON with a "progress" key.
"""

from __future__ import annotations

import json
import os
import struct
import sys
import warnings

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import rf64  # noqa: E402

# audioop is C-level and handles 16-bit (width 2) and 24-bit (width 3)
# PCM. It is deprecated in 3.13 but present in the 3.12 runtime we target;
# a pure-Python fallback covers its absence.
try:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        import audioop  # type: ignore
    HAVE_AUDIOOP = True
except ImportError:  # pragma: no cover
    HAVE_AUDIOOP = False

PEAK_BUFFER = 1 << 20
# Per-bucket examined window. Total bytes read is bounded at
# buckets * PEAK_WINDOW regardless of file size, so an 8 GiB recording
# costs the same waveform work as a 40 MB one.
PEAK_WINDOW = 32 * 2 ** 10


def _scan_to_dict(res: rf64.ScanResult) -> dict:
    return {
        "ok": res.ok,
        "error": res.error,
        "bad_chunk_offset": res.bad_chunk_offset,
        "path": res.path,
        "file_size": res.file_size,
        "is_rf64": res.is_rf64,
        "fmt": None
        if res.fmt is None
        else {
            "tag": res.fmt.tag,
            "channels": res.fmt.channels,
            "sample_rate": res.fmt.sample_rate,
            "bytes_per_second": res.fmt.bytes_per_second,
            "block_align": res.fmt.block_align,
            "bits_per_sample": res.fmt.bits_per_sample,
        },
        "total_frames": res.total_frames,
        "data_offset": res.data_offset,
        "data_size": res.data_size,
        "chunks": [
            {
                "fourcc": c.fourcc,
                "offset": c.offset,
                "size": c.size,
                "sentinel": c.sentinel,
                "padding": c.padding,
            }
            for c in res.chunks
        ],
        "ds64_table": {k: list(v) for k, v in res.ds64_table.items()},
        "markers": [
            {"frame": m.frame, "label": m.label, "source": m.source,
             "order": m.order}
            for m in res.markers
        ],
        "dropped_markers": res.dropped_markers,
    }


def cmd_scan(path: str) -> int:
    res = rf64.scan(path)
    print(json.dumps(_scan_to_dict(res), ensure_ascii=False))
    return 0 if res.ok else 2


def _peak_py(buf: bytes, bps: int) -> int:
    """Fallback maximum absolute sample, frame-aligned buffer."""
    if bps == 16:
        peak = 0
        for i in range(len(buf) // 2):
            v = struct.unpack_from("<h", buf, i * 2)[0]
            v = -v if v < 0 else v
            if v > peak:
                peak = v
        return peak
    peak = 0
    for i in range(len(buf) // 3):
        b0, b1, b2 = buf[i * 3], buf[i * 3 + 1], buf[i * 3 + 2]
        v = b0 | (b1 << 8) | (b2 << 16)
        if v & 0x800000:
            v -= 1 << 24
        v = -v if v < 0 else v
        if v > peak:
            peak = v
    return peak


def _peak(buf: bytes, width: int) -> int:
    if not buf:
        return 0
    if HAVE_AUDIOOP:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            return audioop.max(buf, width)  # type: ignore[name-defined]
    return _peak_py(buf, 16 if width == 2 else 24)


def cmd_peaks(path: str, buckets: int) -> int:
    """Down-sample the data payload into ``buckets`` peak magnitudes.

    For each bucket only a fixed, frame-aligned window near the bucket
    centre is read, so total bytes read and runtime are O(buckets) rather
    than O(file size). Memory stays O(1) beyond the returned list.
    """
    res = rf64.scan(path)
    if not res.ok:
        print(json.dumps({"ok": False, "error": res.error,
                          "bad_chunk_offset": res.bad_chunk_offset},
                         ensure_ascii=False))
        return 2
    buckets = max(1, min(buckets, 20000))
    frame_size = res.fmt.frame_size
    width = res.fmt.bits_per_sample // 8
    data_off = res.data_offset
    data_size = res.data_size
    max_mag = 1 << (res.fmt.bits_per_sample - 1)
    bucket_span = data_size / buckets
    window = (PEAK_WINDOW // frame_size) * frame_size or frame_size
    fd = os.open(path, os.O_RDONLY)
    peaks: list[int] = []
    try:
        for i in range(buckets):
            centre = int((i + 0.5) * bucket_span)
            start = max(0, centre - window // 2)
            # align the window down to a frame boundary
            start = (start // frame_size) * frame_size
            length = min(window, data_size - start)
            length = (length // frame_size) * frame_size
            if length <= 0:
                peaks.append(0)
                continue
            buf = os.pread(fd, length, data_off + start)
            peaks.append(_peak(buf, width))
    finally:
        os.close(fd)
    print(json.dumps({
        "ok": True,
        "buckets": len(peaks),
        "max_magnitude": max_mag,
        "peaks": peaks,
        "total_frames": res.total_frames,
    }, ensure_ascii=False))
    return 0


def cmd_export(scan_json: str, plan_json: str, out_path: str,
               manifest_path: str) -> int:
    with open(scan_json, "r", encoding="utf-8") as fh:
        scan_dict = json.load(fh)
    with open(plan_json, "r", encoding="utf-8") as fh:
        plan = json.load(fh)

    # Reconstruct a ScanResult; the source file itself is re-validated by
    # export_rf64 through a fresh scan so a stale cache cannot export junk.
    live = rf64.scan(scan_dict["path"])
    if not live.ok:
        print(json.dumps({"ok": False, "error": live.error,
                          "bad_chunk_offset": live.bad_chunk_offset},
                         ensure_ascii=False))
        return 2

    segments = [(int(s[0]), int(s[1])) for s in plan["segments"]]

    def progress(copied: int, total: int) -> None:
        sys.stderr.write(json.dumps(
            {"progress": copied / total if total else 1.0,
             "copied": copied, "total": total}) + "\n")
        sys.stderr.flush()

    try:
        manifest = rf64.export_rf64(
            live, segments, out_path, manifest_path, progress=progress
        )
    except (rf64.RiffError, ValueError) as exc:
        offset = getattr(exc, "offset", 0)
        print(json.dumps({"ok": False, "error": str(exc),
                          "bad_chunk_offset": offset,
                          "partial": os.path.exists(out_path + ".part")},
                         ensure_ascii=False))
        return 2
    print(json.dumps({"ok": True, "manifest": manifest}, ensure_ascii=False))
    return 0


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 64
    cmd = argv[1]
    if cmd == "scan":
        return cmd_scan(argv[2])
    if cmd == "peaks":
        return cmd_peaks(argv[2], int(argv[3]))
    if cmd == "export":
        return cmd_export(argv[2], argv[3], argv[4], argv[5])
    print(f"unknown command {cmd}", file=sys.stderr)
    return 64


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
