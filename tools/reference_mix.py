#!/usr/bin/env python3
"""Independent reference renderer for mix-minus-return-desk.

Implements samples/return-mix-cases/rules.txt literally:
  * source track at output frame n reads source frame n - delay (zero outside)
  * Q8 signed gains; ramp g + floor((target-g)*k/L); length 0 = immediate step
  * same (send, frame) events collapse to the LAST entry in file order
  * a later ramp starts from the previous curve's resolved value at its frame
  * per return: exclude every send whose source id is in omit
  * integer product sum, single /256, round half away from zero, clamp int16

This script is the oracle used by tests/engine.test.cjs. It reads a case
directory (case.json + wavs) passed as --case-dir and writes raw s16 fixtures
plus audit.json under --out. Run with `python3 -I`.
"""
from __future__ import annotations

import argparse
import json
import struct
import wave
from pathlib import Path

Q = 256
INT16_MIN = -32768
INT16_MAX = 32767


def round_half_away_div256(acc: int) -> int:
    """Round integer acc/256 to nearest, halves away from zero."""
    half = Q // 2
    if acc >= 0:
        return (acc + half) // Q
    return -((-acc + half) // Q)


def clamp_i16(v: int) -> int:
    return max(INT16_MIN, min(INT16_MAX, v))


def read_wav_pcm16(path: Path) -> tuple[int, list[int]]:
    with wave.open(str(path), "rb") as w:
        if w.getnchannels() != 1 or w.getsampwidth() != 2 or w.getframerate() != 48000:
            raise ValueError(f"{path}: expected 48kHz mono PCM16, got "
                             f"ch={w.getnchannels()} width={w.getsampwidth()} rate={w.getframerate()}")
        raw = w.readframes(w.getnframes())
    return w.getframerate(), list(struct.unpack("<%dh" % (len(raw) // 2), raw))


def build_curve(initial_gain: int, events: list[dict]) -> list[tuple]:
    """Return segments [(s, L, g0, target), ...] in increasing start frame.

    Same (send, frame): keep the last event in file order. Segments chain:
    each new segment's g0 is the previous curve's exact value at its start.
    """
    last_by_frame: dict[int, dict] = {}
    for ev in events:  # file order; overwrite => last wins
        last_by_frame[ev["frame"]] = ev
    kept = [last_by_frame[f] for f in sorted(last_by_frame)]

    segments: list[tuple] = []
    for ev in kept:
        s = int(ev["frame"])
        target = int(ev["target"])
        length = int(ev["length"])
        if segments:
            ps, pL, pg0, pt = segments[-1]
            k = s - ps
            if pL == 0:
                g0 = pt
            elif k >= pL:
                g0 = pt
            else:
                # previous ramp value at k (floor division, negative-safe)
                g0 = pg0 + (pt - pg0) * k // pL
        else:
            g0 = initial_gain
        segments.append((s, length, g0, target))
    return segments


def gain_at(segments: list[tuple], initial_gain: int, n: int) -> int:
    if not segments or n < segments[0][0]:
        return initial_gain
    # rightmost segment with start <= n
    lo, hi = 0, len(segments)
    while lo < hi:
        mid = (lo + hi) // 2
        if segments[mid][0] <= n:
            lo = mid + 1
        else:
            hi = mid
    s, length, g0, target = segments[lo - 1]
    if length == 0:
        return target
    k = n - s
    if k >= length:
        return target
    return g0 + (target - g0) * k // length


def source_sample(sources: dict, source_id: str, delay: int, n: int) -> tuple[int, int, bool]:
    samples = sources[source_id]["samples"]
    idx = n - delay
    if 0 <= idx < len(samples):
        return samples[idx], idx, False
    return 0, idx, True


def render_return(case: dict, sources: dict, curves: dict, return_id: str,
                  start: int = 0, end: int | None = None) -> list[int]:
    ret = next(r for r in case["returns"] if r["id"] == return_id)
    omit = set(ret.get("omit", []))
    frames = int(case["frames"])
    if end is None:
        end = frames
    out: list[int] = []
    for n in range(start, end):
        acc = 0
        for send in case["sends"]:
            if send["source"] in omit:
                continue
            g = gain_at(curves[send["id"]], int(send["gain"]), n)
            _, delay, _ = sources[send["source"]]["meta"]
            x, _, _ = source_sample(sources, send["source"], delay, n)
            acc += g * x
        out.append(clamp_i16(round_half_away_div256(acc)))
    return out


def frame_audit(case: dict, sources: dict, curves: dict, n: int) -> dict:
    src_rows = []
    for src in case["sources"]:
        x, idx, oob = source_sample(sources, src["id"], int(src["delay"]), n)
        src_rows.append({"id": src["id"], "delay": int(src["delay"]),
                         "sourceIndex": idx, "sample": x, "outOfRange": oob})
    send_rows = []
    for send in case["sends"]:
        g = gain_at(curves[send["id"]], int(send["gain"]), n)
        _, delay, _ = sources[send["source"]]["meta"]
        x, idx, oob = source_sample(sources, send["source"], delay, n)
        send_rows.append({"id": send["id"], "source": send["source"],
                          "gain": g, "sourceIndex": idx, "sample": x,
                          "outOfRange": oob, "product": g * x})
    ret_rows = []
    for ret in case["returns"]:
        omit = set(ret.get("omit", []))
        included, excluded = [], []
        acc = 0
        for row in send_rows:
            if row["source"] in omit:
                excluded.append(row["id"])
            else:
                included.append(row["id"])
                acc += row["product"]
        rounded = round_half_away_div256(acc)
        final = clamp_i16(rounded)
        ret_rows.append({"id": ret["id"], "omit": sorted(omit),
                         "includedSends": included, "excludedSends": excluded,
                         "acc": acc, "rounded": rounded, "output": final,
                         "clipped": final != rounded})
    return {"frame": n, "sources": src_rows, "sends": send_rows, "returns": ret_rows}


def write_s16(path: Path, values: list[int]) -> None:
    path.write_bytes(struct.pack("<%dh" % len(values), *values))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--case-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--probe-frames", default="0,11,12,13,23999,24000,24001,24050,27200,56999,57000,57001,95999")
    ap.add_argument("--intervals", default="0:96000,0:12,23990:24010,27190:27210,56990:57010,95990:96000,1000:95000")
    args = ap.parse_args()

    case_dir = Path(args.case_dir)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    case = json.loads((case_dir / "case.json").read_text(encoding="utf-8"))

    sources: dict = {}
    for src in case["sources"]:
        rate, samples = read_wav_pcm16(case_dir / src["file"])
        sources[src["id"]] = {"samples": samples, "meta": (src["file"], int(src["delay"]), rate)}

    events_by_send: dict[str, list[dict]] = {s["id"]: [] for s in case["sends"]}
    for ev in case.get("events", []):
        events_by_send[ev["send"]].append(ev)
    curves = {sid: build_curve(next(s["gain"] for s in case["sends"] if s["id"] == sid),
                               evs) for sid, evs in events_by_send.items()}

    audit = {"caseFrames": int(case["frames"]), "probeFrames": [], "curves": {}}
    for sid, segs in curves.items():
        audit["curves"][sid] = [{"s": s, "length": L, "g0": g0, "target": t} for (s, L, g0, t) in segs]

    probe_frames = [int(x) for x in args.probe_frames.split(",") if x != ""]
    for n in probe_frames:
        audit["probeFrames"].append(frame_audit(case, sources, curves, n))
    (out / "audit.json").write_text(json.dumps(audit, ensure_ascii=False, indent=2), encoding="utf-8")

    intervals = []
    for spec in args.intervals.split(","):
        a, b = spec.split(":")
        intervals.append((int(a), int(b)))

    for ret in case["returns"]:
        rid = ret["id"]
        full = render_return(case, sources, curves, rid, 0, int(case["frames"]))
        write_s16(out / f"{rid}.full.s16", full)
        for a, b in intervals:
            part = render_return(case, sources, curves, rid, a, b)
            write_s16(out / f"{rid}_{a}_{b}.s16", part)
            # also a real PCM16 WAV for byte-level cross checks
            with wave.open(str(out / f"{rid}_{a}_{b}.wav"), "wb") as w:
                w.setparams((1, 2, 48000, 0, "NONE", "not compressed"))
                w.writeframes(struct.pack("<%dh" % len(part), *part))
    print(f"oracle fixtures written to {out}: returns={[r['id'] for r in case['returns']]} "
          f"probeFrames={probe_frames} intervals={intervals}")
    # quick console summary of the key frames
    for n in (24000, 24001, 27200, 57000):
        a = frame_audit(case, sources, curves, n)
        print("frame", n, "gains", [(row["id"], row["gain"]) for row in a["sends"]],
              "outputs", [(r["id"], r["output"]) for r in a["returns"]])


if __name__ == "__main__":
    main()
