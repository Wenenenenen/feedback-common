#!/usr/bin/env python3
"""Canonical exact-arithmetic reference for the coherent-phase hum subtractor.

Pure standard library. Implements 约定.txt literally with exact rational
(Fraction) arithmetic so the half-away-from-zero tie rule is unambiguous:

  * design row for frame n: [1] + basis[phase[n]][0 : 2*harmonics]
    (the basis table is the integer x256 fixed-point cos/sin table; we use the
    raw integer columns exactly as given)
  * equal-weight least squares over the union of the segment's calibration
    intervals (empty calibration -> the whole segment); intervals are integer
    half-open and overlap is merged (counted once)
  * unique solution iff the normal-equation matrix is nonsingular; otherwise
    the segment is reported singular and its samples stay untouched
  * subtraction uses harmonic columns only (the DC coefficient is fitted but
    never subtracted): pre[n] = y[n] - w[n] * harmonicSum[n]
  * fade weight: fade == 0 -> 1; else
        w = min(1, (n-start)/fade, (end-1-n)/fade)
  * exactly one rounding at the end: round half away from zero, then clamp to
    [-32768, 32767]
  * frames outside every (ok) segment pass through unchanged

Used to generate tests/fixtures/sample-expected.wav and to cross-check the
JavaScript core sample by sample.
"""
import argparse
import array
import json
import os
import wave
from fractions import Fraction


SR = 8000
MAX_SECONDS = 60
INT16_MIN = -32768
INT16_MAX = 32767


def read_wav_pcm16(path):
    with wave.open(path, "rb") as w:
        assert w.getcomptype() == "NONE", "compressed WAV"
        assert w.getsampwidth() == 2, "only PCM16"
        assert w.getnchannels() == 1, "only mono"
        sr = w.getframerate()
        n = w.getnframes()
        raw = w.readframes(n)
    samples = array.array("h")
    samples.frombytes(raw)
    if __import__("sys").byteorder != "little":
        samples.byteswap()
    return sr, list(samples)


def write_wav_pcm16(path, samples, sr=SR):
    a = array.array("h", [int(v) for v in samples])
    if __import__("sys").byteorder != "little":
        a.byteswap()
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(a.tobytes())


def merge_intervals(intervals):
    iv = sorted((int(a), int(b)) for a, b in (intervals or []) if int(b) > int(a))
    out = []
    for a, b in iv:
        if not out or a > out[-1][1]:
            out.append([a, b])
        elif b > out[-1][1]:
            out[-1][1] = b
    return [(a, b) for a, b in out]


def round_half_away_frac(fr):
    """Round a Fraction to int, ties away from zero."""
    if fr >= 0:
        return (2 * fr.numerator + fr.denominator) // (2 * fr.denominator)
    a = -fr
    q = (2 * a.numerator + a.denominator) // (2 * a.denominator)
    return -q


def solve_ls_exact(rows, ys, p):
    """Least-squares beta for integer design rows (list of list[int]) and int y.

    Returns (beta: list[Fraction] | None, rank_info). Solves the normal
    equations X^T X beta = X^T y with exact Fraction Gaussian elimination.
    """
    m = len(rows)
    A = [[Fraction(0) for _ in range(p)] for _ in range(p)]
    b = [Fraction(0) for _ in range(p)]
    for r in range(m):
        xr = rows[r]
        yr = ys[r]
        for i in range(p):
            xi = xr[i]
            b[i] += xi * yr
            Ai = A[i]
            for j in range(p):
                Ai[j] += xi * xr[j]
    M = [A[i] + [b[i]] for i in range(p)]
    rank = 0
    for col in range(p):
        piv = next((r for r in range(col, p) if M[r][col] != 0), None)
        if piv is None:
            return None, f"singular at column {col} (rank {rank}<{p})"
        M[col], M[piv] = M[piv], M[col]
        pv = M[col][col]
        for j in range(col, p + 1):
            M[col][j] /= pv
        for r in range(p):
            if r != col and M[r][col] != 0:
                f = M[r][col]
                row_r = M[r]
                row_c = M[col]
                for j in range(col, p + 1):
                    row_r[j] -= f * row_c[j]
        rank += 1
    return [M[i][p] for i in range(p)], f"rank={p}"


def process_case(case_dir, harmonics_override=None):
    sr, orig = read_wav_pcm16(os.path.join(case_dir, "transfer.wav"))
    with open(os.path.join(case_dir, "reference.json"), "r", encoding="utf-8") as f:
        ref = json.load(f)
    basis = ref["basis"]
    phase = ref["phase"]
    h_pkg = int(ref.get("harmonics", 3))
    h = int(harmonics_override) if harmonics_override is not None else h_pkg
    assert 1 <= h <= 3
    n = len(orig)
    assert len(phase) == n, "phase length must match samples"
    assert sr == SR, f"sample rate {sr} != 8000"
    assert n <= SR * MAX_SECONDS, "recording longer than 60s"

    out = orig[:]
    reports = []
    for si, seg in enumerate(ref["segments"]):
        s, e = int(seg["start"]), int(seg["end"])
        fade = int(seg["fade"])
        assert 0 <= s < e <= n, f"segment {si} bad range"
        assert fade >= 0
        cal = merge_intervals(seg.get("calibration")) or [(s, e)]
        for a, b in cal:
            assert s <= a < b <= e, f"calibration [{a},{b}) outside segment [{s},{e})"
        cal_frames = [k for a, b in cal for k in range(a, b)]
        p = 1 + 2 * h
        rows = [[1] + [int(basis[int(phase[k])][j]) for j in range(2 * h)] for k in cal_frames]
        ys = [orig[k] for k in cal_frames]
        beta, info = solve_ls_exact(rows, ys, p)
        rep = {
            "index": si, "start": s, "end": e, "fade": fade, "h": h,
            "calibration": [[a, b] for a, b in cal],
            "cal_frames": len(cal_frames), "cols": p,
            "status": "ok" if beta is not None else "singular",
            "info": info,
        }
        if beta is None:
            reports.append(rep)
            continue
        beta_float = [float(v) for v in beta]
        beta_exact = [f"{v.numerator}/{v.denominator}" for v in beta]
        rep["beta_float"] = beta_float
        rep["beta_exact"] = beta_exact
        ties = 0
        for k in range(s, e):
            brow = basis[int(phase[k])]
            hsum = Fraction(0)
            for j in range(2 * h):
                hsum += beta[1 + j] * Fraction(int(brow[j]))
            if fade == 0:
                w = Fraction(1)
            else:
                w = min(Fraction(1), Fraction(k - s, fade), Fraction(e - 1 - k, fade))
            pre = Fraction(orig[k]) - w * hsum
            q = round_half_away_frac(pre)
            if (pre * 2).denominator == 1 and (pre * 2).numerator % 2 != 0:
                ties += 1
            if q > INT16_MAX:
                q = INT16_MAX
            elif q < INT16_MIN:
                q = INT16_MIN
            out[k] = q
        rep["exact_half_tie_frames"] = ties
        reports.append(rep)
    return {
        "sr": sr, "n": n, "h_pkg": h_pkg, "h_used": h,
        "out": out, "segments": reports,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("case_dir", nargs="?", help="解压后的案例目录（含 transfer.wav 与 reference.json）")
    ap.add_argument("--zip", help="直接读取任务 ZIP（内含 transfer.wav / reference.json）")
    ap.add_argument("--out", default=None)
    ap.add_argument("--json", default=None, help="write diagnostics JSON here")
    ap.add_argument("--h", type=int, default=None)
    args = ap.parse_args()

    tmpdir = None
    case_dir = args.case_dir
    if args.zip:
        import tempfile
        import zipfile
        tmpdir = tempfile.mkdtemp(prefix="hum-case-")
        with zipfile.ZipFile(args.zip) as z:
            z.extractall(tmpdir)
        case_dir = tmpdir
    if not case_dir:
        ap.error("需要提供 case_dir 或 --zip")

    res = process_case(case_dir, args.h)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        write_wav_pcm16(args.out, res["out"], res["sr"])
    diag = {k: v for k, v in res.items() if k != "out"}
    diag["out_min"] = min(res["out"])
    diag["out_max"] = max(res["out"])
    diag["out_first_40"] = res["out"][:40]
    if args.json:
        os.makedirs(os.path.dirname(os.path.abspath(args.json)), exist_ok=True)
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(diag, f, ensure_ascii=False, indent=1)
    print(json.dumps(diag, ensure_ascii=False, indent=1))
    if args.out:
        print("wrote", args.out, len(res["out"]), "samples")


if __name__ == "__main__":
    main()
