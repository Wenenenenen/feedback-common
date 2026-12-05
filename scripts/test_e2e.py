#!/usr/bin/env python3
"""End-to-end checks against the sample corpus plus hand-built edge files.
Run from repo root with: python3 -I scripts/test_e2e.py
"""
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, "app")
SAMPLES = os.path.join(ROOT, "samples", "extracted")
WORKER = [sys.executable, "-I", os.path.join(APP, "workers.py")]

failures = []


def check(cond, msg):
    if cond:
        print(f"  ok  {msg}")
    else:
        failures.append(msg)
        print(f" FAIL {msg}")


def run(*args):
    p = subprocess.run(WORKER + list(args), capture_output=True, text=True)
    try:
        out = json.loads(p.stdout.strip().splitlines()[-1])
    except Exception:
        out = {"ok": False, "error": f"bad worker output: {p.stdout!r} {p.stderr!r}"}
    return p.returncode, out


def export(src, segments, tmp, tag):
    scan_p = os.path.join(tmp, f"{tag}-scan.json")
    plan_p = os.path.join(tmp, f"{tag}-plan.json")
    out_p = os.path.join(tmp, f"{tag}.rf64")
    man_p = out_p + ".manifest.json"
    with open(scan_p, "w") as f:
        json.dump({"path": src}, f)
    with open(plan_p, "w") as f:
        json.dump({"segments": segments}, f)
    rc, out = run("export", scan_p, plan_p, out_p, man_p)
    return rc, out, out_p, man_p


def test_samples(tmp):
    print("== sample scans ==")
    for name in ("takes.rf64", "takes.wav"):
        rc, out = run("scan", os.path.join(SAMPLES, name))
        check(rc == 0 and out["ok"], f"{name} scans clean")
        check(out["total_frames"] == 19200, f"{name} 19200 frames")
    rc, rf = run("scan", os.path.join(SAMPLES, "takes.rf64"))
    rc, wv = run("scan", os.path.join(SAMPLES, "takes.wav"))
    check([(m["frame"], m["label"]) for m in rf["markers"]] ==
          [(3600, "场记甲"), (12000, "场记乙")], "r64m markers decoded")
    check([(m["frame"], m["label"]) for m in wv["markers"]] ==
          [(4500, "take A")], "cue+labl markers decoded")
    junk = next(c for c in rf["chunks"] if c["fourcc"] == "JUNK")
    check(junk["size"] == 3 and junk["padding"] == 1,
          "odd JUNK chunk: 3 payload + 1 pad, no table entry consumed")
    data = next(c for c in rf["chunks"] if c["fourcc"] == "data")
    check(data["size"] == 38400 and data["sentinel"] is False,
          "RF64 data length sourced from ds64, not table")

    print("== export: full length, single segment ==")
    rc, out, out_p, man_p = export(
        os.path.join(SAMPLES, "takes.rf64"), [[0, 19200]], tmp, "full")
    check(rc == 0 and out["ok"], "full export succeeds")
    rc, rescan = run("scan", out_p)
    check(rc == 0 and rescan["ok"], "export re-scans as valid RF64")
    check(rescan["is_rf64"] and rescan["total_frames"] == 19200,
          "exported frame count preserved")
    check([c["fourcc"] for c in rescan["chunks"]] ==
          ["ds64", "fmt ", "data", "r64m"],
          "output contains only ds64/fmt/data/r64m")
    check([(m["frame"], m["label"]) for m in rescan["markers"]] ==
          [(3600, "场记甲"), (12000, "场记乙")],
          "markers carried over with labels")

    print("== export: half-open boundary ownership ==")
    # [0,3600) excludes the marker at 3600; [3600,12000) includes both edges
    rc, out, out_p, man_p = export(
        os.path.join(SAMPLES, "takes.rf64"),
        [[0, 3600], [3600, 12000]], tmp, "bounds")
    rc, rescan = run("scan", out_p)
    # marker 3600 belongs to the second segment [3600,12000):
    # output offset = 3600 + (3600-3600) = 3600;
    # marker 12000 excluded because the second segment is half-open
    check([m["frame"] for m in rescan["markers"]] == [3600],
          "frame 3600 -> output 3600; frame 12000 dropped at segment end")
    check(rescan["markers"][0]["label"] == "场记甲", "label follows marker")

    print("== export: reordered + duplicated intervals, marker follows ==")
    rc, out, out_p, man_p = export(
        os.path.join(SAMPLES, "takes.rf64"),
        [[10000, 15000], [0, 5000], [10000, 15000]], tmp, "reorder")
    rc, rescan = run("scan", out_p)
    check(rescan["total_frames"] == 15000, "5000+5000+5000 frames")
    # seg0 [10000,15000): marker 12000 -> out 2000 (first matching owns)
    # seg1 [0,5000): marker 3600 -> out 5000+3600=8600
    # seg2 duplicates seg0: marker already owned by first match -> dropped
    frames = [(m["frame"], m["label"]) for m in rescan["markers"]]
    check(frames == [(2000, "场记乙"), (8600, "场记甲")],
          f"reordered/duplicated marker map = {frames}")
    with open(man_p, encoding="utf-8") as f:
        manifest = json.load(f)
    check(manifest["dropped_markers"] == 0
          or len(manifest["segments"]) == 3, "manifest lists 3 segments")
    check([s["output_start_frame"] for s in manifest["segments"]] ==
          [0, 5000, 10000], "manifest carries new offsets")

    print("== byte-identical PCM copies ==")
    src_data = open(os.path.join(SAMPLES, "takes.rf64"), "rb").read()[92:92 + 38400]
    rc, res = run("scan", out_p)
    out_data = open(out_p, "rb").read()[
        res["data_offset"]:res["data_offset"] + res["data_size"]]
    expect = (src_data[10000 * 2:15000 * 2]
              + src_data[0:5000 * 2]
              + src_data[10000 * 2:15000 * 2])
    check(out_data == expect, "PCM copied byte-for-byte in playlist order")

    print("== validation rejects ==")
    rc, out, _, _ = export(
        os.path.join(SAMPLES, "takes.rf64"), [[0, 19201]], tmp, "bad1")
    check(rc != 0 and not out["ok"], "out-of-range interval rejected")
    rc, out, _, _ = export(
        os.path.join(SAMPLES, "takes.rf64"), [[5, 4]], tmp, "bad2")
    check(rc != 0, "inverted interval rejected")


def build_rf64(tmp, name, table_entries, extra_chunks=b"", data_frames=1000,
               outer_delta=0, bad_tail=b""):
    """Build an RF64 with controllable ds64 sentinel table and chunks."""
    path = os.path.join(tmp, name)
    frame_size = 2
    data = bytes(range(256)) * (data_frames * frame_size // 256 + 1)
    data = data[:data_frames * frame_size]
    ds64_payload = struct.pack("<QQQI", 0, len(data), data_frames,
                               len(table_entries))
    for cc, ln in table_entries:
        ds64_payload += cc + struct.pack("<Q", ln)
    body = b"WAVE"
    body += b"ds64" + struct.pack("<I", len(ds64_payload)) + ds64_payload
    body += b"fmt " + struct.pack("<I", 16) + struct.pack(
        "<HHIIHH", 1, 1, 48000, 96000, 2, 16)
    body += extra_chunks
    body += b"data" + struct.pack("<I", 0xFFFFFFFF) + data
    riff = b"RF64" + struct.pack("<I", 0xFFFFFFFF)
    total = len(riff) + len(body) + len(bad_tail) + outer_delta
    # patch ds64 riff size. In the full file the payload starts at
    # offset 24 (12 outer incl. WAVE + 8 ds64 header); body begins with
    # WAVE, so the offset inside body is 24 - 12 = 12.
    ds64_riff_off = 12
    body = (body[:ds64_riff_off]
            + struct.pack("<Q", total - 8)
            + body[ds64_riff_off + 8:])
    with open(path, "wb") as f:
        f.write(riff + body + bad_tail)
    return path


def test_sentinels(tmp):
    print("== ds64 sentinel table consumption ==")
    # two same-FourCC sentinel chunks plus a normal one and an odd pad trap
    payload_a = b"AAAA" * 10
    payload_b = b"BB" * 3
    chunks = (
        b"JUNK" + struct.pack("<I", 3) + b"odd" + b"\x00"
        + b"JUNX" + struct.pack("<I", 0xFFFFFFFF) + payload_a
        + (b"\x00" if len(payload_a) & 1 else b"")
        + b"JUNX" + struct.pack("<I", 0xFFFFFFFF) + payload_b
        + (b"\x00" if len(payload_b) & 1 else b"")
        + b"JUNX" + struct.pack("<I", 6) + b"normal"
    )
    p = build_rf64(tmp, "sent.rf64",
                   [(b"JUNX", len(payload_a)), (b"JUNX", len(payload_b))],
                   extra_chunks=chunks)
    rc, out = run("scan", p)
    check(out["ok"], "two same-FourCC sentinels consumed in table order")
    junx = [c for c in out["chunks"] if c["fourcc"] == "JUNX"]
    check([c["size"] for c in junx] == [40, 6, 6]
          and [c["sentinel"] for c in junx] == [True, True, False],
          "normal 32-bit JUNX does not consume a table entry")

    print("== sentinel without table entry ==")
    bad = (b"JUNK" + struct.pack("<I", 3) + b"odd" + b"\x00"
           b"JUNX" + struct.pack("<I", 0xFFFFFFFF) + b"x" * 8)
    p = build_rf64(tmp, "orphan.rf64", [], extra_chunks=bad)
    rc, out = run("scan", p)
    check(not out["ok"] and out["bad_chunk_offset"] is not None,
          f"orphan sentinel reported at file offset {out.get('bad_chunk_offset')}")

    print("== table entry never consumed ==")
    # table promises two JUNX lengths but only one sentinel chunk exists
    only = (b"JUNX" + struct.pack("<I", 0xFFFFFFFF) + payload_a)
    p = build_rf64(tmp, "leftover.rf64",
                   [(b"JUNX", len(payload_a)), (b"JUNX", 7)],
                   extra_chunks=only)
    rc, out = run("scan", p)
    check(not out["ok"] and "未被全部消费" in out["error"],
          "unconsumed ds64 table entry rejected")

    print("== chunk overruns file ==")
    p = build_rf64(tmp, "overrun.rf64", [], bad_tail=b"XY")
    rc, out = run("scan", p)
    check(not out["ok"], "trailing garbage rejected")

    print("== outer length mismatch (RIFF) ==")
    wav = os.path.join(SAMPLES, "takes.wav")
    badp = os.path.join(tmp, "badouter.wav")
    raw = bytearray(open(wav, "rb").read())
    struct.pack_into("<I", raw, 4, struct.unpack_from("<I", raw, 4)[0] + 100)
    open(badp, "wb").write(bytes(raw))
    rc, out = run("scan", badp)
    check(not out["ok"] and out["bad_chunk_offset"] == 0,
          "RIFF outer length mismatch located at offset 0")


def test_markers_edge(tmp):
    print("== r64m wins over cue; invalid flags and out-of-range ==")
    data_frames = 1000
    frame_size = 2
    data = os.urandom(data_frames * frame_size)
    recs = bytearray()
    # disabled entry
    recs += struct.pack("<IQ", 0, 100) + b"\x00" * (320 - 12)
    # valid, linked label via cue id 7
    rec = bytearray(320)
    struct.pack_into("<IQ", rec, 0, 1 | 8, 200)
    struct.pack_into("<I", rec, 284, 7)
    recs += rec
    # valid embedded cp1252 label
    rec = bytearray(320)
    struct.pack_into("<IQ", rec, 0, 1, 300)
    rec[28:33] = b"caf\xe9\x00"
    recs += rec
    # out-of-range valid entry
    rec = bytearray(320)
    struct.pack_into("<IQ", rec, 0, 17, data_frames)
    rec[28:32] = b"far\x00"
    recs += rec
    cue_payload = struct.pack("<I", 1) + struct.pack(
        "<II4sIII", 7, 200, b"data", 0, 0, 200)
    list_payload = (b"adtl" + b"labl" + struct.pack("<I", 9)
                    + struct.pack("<I", 7) + b"hello\x00")
    body = (b"WAVE"
            + b"fmt " + struct.pack("<I", 16)
            + struct.pack("<HHIIHH", 1, 1, 48000, 96000, 2, 16)
            + b"cue " + struct.pack("<I", len(cue_payload)) + cue_payload
            + b"LIST" + struct.pack("<I", len(list_payload)) + list_payload
            + b"data" + struct.pack("<I", len(data)) + data
            + b"r64m" + struct.pack("<I", len(recs)) + bytes(recs))
    riff_size = len(body)  # outer 32-bit field = file size - 8
    raw = (b"RIFF" + struct.pack("<I", riff_size) + body)
    p = os.path.join(tmp, "markers.wav")
    open(p, "wb").write(raw)
    rc, out = run("scan", p)
    check(out["ok"], "mixed-marker file scans")
    labels = {m["frame"]: m["label"] for m in out["markers"]}
    check(labels.get(200) == "hello", "r64m bit3 link resolves cue/labl id")
    check(labels.get(300) == "café", "Windows-1252 embedded label decoded")
    check(out["dropped_markers"] == 1 and 100 not in labels
          and data_frames not in labels,
          "disabled entry ignored; out-of-range frame dropped")
    check(all(m["source"] == "r64m" for m in out["markers"]),
          "r64m presence suppresses cue entries")


def main():
    tmp = tempfile.mkdtemp(prefix="rf64test-")
    try:
        test_samples(tmp)
        test_sentinels(tmp)
        test_markers_edge(tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print()
    if failures:
        print(f"{len(failures)} FAILURE(S):")
        for m in failures:
            print(" -", m)
        return 1
    print("all checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
