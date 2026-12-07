#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Independent reference oracle for the fixed-crossover-null task.

Implements the convention from cases/约定.txt directly with exact integer
arithmetic (no numpy, no crossover library):

  * input: 48 kHz mono PCM16 WAV + filters.json {"low": [...], "high": [...]}
  * coefficient = tap / 32768; integer tap sums are 32768
  * D = max(half-length(low), half-length(high))
  * for half-length d, output frame n tap k reads source[n - D + d - k]
  * aligned dry reads source[n - D]
  * boundary 'loop': nonnegative modulo N; 'zero': out-of-domain reads 0
  * low code  = round_half_away(low_convolution / 32768)
  * high code = round_half_away((dry*32768 - high_convolution) / 32768)
  * mid code  = dry - low_code - high_code

Usage:
  python3 -I tools/oracle.py <case-dir-or-zip> <out.json> [--wav-dir DIR]
"""
import argparse
import io
import json
import struct
import sys
import wave
import zipfile


DEN = 32768
MAX_FRAMES = 1_200_000
MAX_TAPS = 257


def round_half_away(num: int, den: int = DEN) -> int:
    """Round num/den to nearest integer; exact halves go away from zero."""
    if num >= 0:
        q, r = divmod(num, den)
        return q + (1 if 2 * r >= den else 0)
    q, r = divmod(-num, den)
    return -(q + (1 if 2 * r >= den else 0))


def read_pcm16_wav(path: str):
    with wave.open(path, "rb") as w:
        ch, sw, rate, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(n)
    if sw != 2:
        raise ValueError(f"PCM16 required, got sampwidth={sw}")
    samples = list(struct.unpack("<%dh" % (len(raw) // 2), raw))
    return {"channels": ch, "sampwidth": sw, "sample_rate": rate,
            "frames": n, "samples": samples}


def load_case(path: str):
    """Accept a directory with desk.wav + filters.json or a .zip package."""
    if path.lower().endswith(".zip"):
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
            wav_name = next((n for n in names if n.lower().endswith(".wav")), None)
            json_name = next((n for n in names if n.lower().endswith("filters.json")),
                             None) or next((n for n in names if n.lower().endswith(".json")), None)
            if not wav_name or not json_name:
                raise ValueError(f"zip missing wav/json: {names}")
            wav_bytes = z.read(wav_name)
            filters = json.loads(z.read(json_name).decode("utf-8"))
        wf = wave.open(io.BytesIO(wav_bytes), "rb")
        ch, sw, rate, n = wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.getnframes()
        raw = wf.readframes(n)
        wf.close()
        if sw != 2:
            raise ValueError(f"PCM16 required, got sampwidth={sw}")
        samples = list(struct.unpack("<%dh" % (len(raw) // 2), raw))
        return {"sample_rate": rate, "channels": ch, "samples": samples,
                "filters": filters, "wav_name": wav_name}
    import os
    wav_path = None
    for fn in os.listdir(path):
        if fn.lower().endswith(".wav"):
            wav_path = os.path.join(path, fn)
            break
    if not wav_path:
        raise ValueError(f"no wav in {path}")
    info = read_pcm16_wav(wav_path)
    with open(os.path.join(path, "filters.json"), "r", encoding="utf-8") as f:
        filters = json.load(f)
    info["filters"] = filters
    info["wav_name"] = os.path.basename(wav_path)
    return info


def validate(case):
    errs = []
    if case["channels"] != 1:
        errs.append(f"channels must be 1, got {case['channels']}")
    if case["sample_rate"] != 48000:
        errs.append(f"sample_rate must be 48000, got {case['sample_rate']}")
    n = len(case["samples"])
    if n > MAX_FRAMES:
        errs.append(f"frames {n} > {MAX_FRAMES}")
    for name in ("low", "high"):
        h = case["filters"].get(name)
        if not isinstance(h, list) or not h:
            errs.append(f"filters.{name} missing/empty")
            continue
        L = len(h)
        if L % 2 == 0:
            errs.append(f"filters.{name} length {L} is even (must be odd)")
        if L > MAX_TAPS:
            errs.append(f"filters.{name} length {L} > {MAX_TAPS}")
        if not all(isinstance(v, int) and not isinstance(v, bool) for v in h):
            errs.append(f"filters.{name} contains non-integer taps")
        if any(h[k] != h[L - 1 - k] for k in range(L)):
            errs.append(f"filters.{name} is not symmetric")
        s = sum(h)
        if s != DEN:
            errs.append(f"filters.{name} integer sum {s} != {DEN}")
        if sum(abs(v) for v in h) > 262144:
            errs.append(f"filters.{name} abs-sum {sum(abs(v) for v in h)} > 262144")
    return errs


def compute(samples, low, high, boundary):
    n = len(samples)
    d_l = (len(low) - 1) // 2
    d_h = (len(high) - 1) // 2
    D = max(d_l, d_h)

    def at(p):
        if boundary == "zero":
            return samples[p] if 0 <= p < n else 0
        if boundary == "loop":
            return samples[p % n]
        raise ValueError(boundary)

    dry = [0] * n
    low_c = [0] * n
    mid_c = [0] * n
    high_c = [0] * n
    low_num = [0] * n
    high_num = [0] * n
    low_tie = []
    high_tie = []
    for frame in range(n):
        t = frame - D
        d = at(t)
        ln = 0
        for k, coef in enumerate(low):
            ln += coef * at(frame - D + d_l - k)
        hn = 0
        for k, coef in enumerate(high):
            hn += coef * at(frame - D + d_h - k)
        lc = round_half_away(ln)
        hnum = d * DEN - hn
        hc = round_half_away(hnum)
        mc = d - lc - hc
        dry[frame] = d
        low_c[frame] = lc
        high_c[frame] = hc
        mid_c[frame] = mc
        low_num[frame] = ln
        high_num[frame] = hn
        if ln % DEN == DEN // 2 or (-ln) % DEN == DEN // 2:
            # exact half-integer iff remainder of |num| over DEN is DEN/2
            if abs(ln) % DEN == DEN // 2:
                low_tie.append(frame)
        if abs(hnum) % DEN == DEN // 2:
            high_tie.append(frame)
    return {
        "N": n, "D": D, "dLow": d_l, "dHigh": d_h, "boundary": boundary,
        "dry": dry, "low": low_c, "mid": mid_c, "high": high_c,
        "lowNumerator": low_num, "highLpNumerator": high_num,
        "lowTieFrames": low_tie, "highTieFrames": high_tie,
    }


def write_pcm32_wav(path, codes, rate=48000):
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(4)
        w.setframerate(rate)
        w.writeframes(struct.pack("<%di" % len(codes), *codes))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("case")
    ap.add_argument("out_json")
    ap.add_argument("--wav-dir", default=None)
    ap.add_argument("--boundary", choices=["zero", "loop", "both"], default="both")
    args = ap.parse_args()

    case = load_case(args.case)
    errs = validate(case)
    if errs:
        print("VALIDATION ERRORS:", file=sys.stderr)
        for e in errs:
            print(" -", e, file=sys.stderr)
        sys.exit(2)

    modes = ["zero", "loop"] if args.boundary == "both" else [args.boundary]
    result = {
        "source": case["wav_name"],
        "sampleRate": case["sample_rate"],
        "filters": case["filters"],
        "boundaries": {},
    }
    if args.wav_dir:
        import os
        os.makedirs(args.wav_dir, exist_ok=True)
    for mode in modes:
        r = compute(case["samples"], case["filters"]["low"], case["filters"]["high"], mode)
        # sanity: reconstruction identity
        bad = [i for i in range(r["N"]) if r["low"][i] + r["mid"][i] + r["high"][i] != r["dry"][i]]
        assert not bad, f"identity broken at {bad[:5]}"
        # 瘦夹具：只保留逐码数组与 tie 帧号（分子可由卷积重算）
        result["boundaries"][mode] = {
            "N": r["N"], "D": r["D"], "dLow": r["dLow"], "dHigh": r["dHigh"],
            "dry": r["dry"], "low": r["low"], "mid": r["mid"], "high": r["high"],
            "lowTieFrames": r["lowTieFrames"], "highTieFrames": r["highTieFrames"],
        }
        if args.wav_dir:
            base = case["wav_name"].rsplit(".", 1)[0]
            for ch in ("low", "mid", "high"):
                write_pcm32_wav(f"{args.wav_dir}/{base}.{mode}.{ch}.pcm32.wav", r[ch])
        print(f"[{mode}] N={r['N']} D={r['D']} "
              f"low range=[{min(r['low'])},{max(r['low'])}] "
              f"mid range=[{min(r['mid'])},{max(r['mid'])}] "
              f"high range=[{min(r['high'])},{max(r['high'])}] "
              f"dry range=[{min(r['dry'])},{max(r['dry'])}] "
              f"ties low={len(r['lowTieFrames'])} high={len(r['highTieFrames'])}")
        print(f"  first frames n=0..7 dry={r['dry'][:8]}")
        print(f"  low={r['low'][:8]}")
        print(f"  mid={r['mid'][:8]}")
        print(f"  high={r['high'][:8]}")
        print(f"  low tie frames (first 10): {r['lowTieFrames'][:10]}")
        print(f"  high tie frames (first 10): {r['highTieFrames'][:10]}")
    with open(args.out_json, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False)
    print("wrote", args.out_json)


if __name__ == "__main__":
    main()
