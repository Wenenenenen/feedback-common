#!/usr/bin/env python3
"""Generate edge-case datasets and Python oracle outputs for cross-validation.
Run isolated: python3 -I validation/gen_cases.py
"""
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from reference import reconstruct, pcm16, CaseError, validate, frame_starts

OUT = "/tmp/pc-cases"
os.makedirs(OUT, exist_ok=True)


def mag_field(n, length, seed, zeros=()):
    """Deterministic smooth magnitude field, two channels, half bins."""
    half = n // 2
    starts = frame_starts(length, n)
    T = len(starts)
    state = seed
    def rnd():
        nonlocal state
        state = (state * 1103515245 + 12345) & 0x7fffffff
        return state / 0x7fffffff
    mags = []
    for t in range(T):
        frame = []
        for ch in range(2):
            row = []
            for k in range(half + 1):
                v = (0.4 + 0.6 * rnd()) * (1.0 + 2.0 * math.sin(math.pi * k / half))
                row.append(v)
            frame.append(row)
        mags.append(frame)
    for (t, ch, k) in zeros:
        mags[t][ch][k] = 0.0
    return mags


def write_case(name, case, iters):
    path = os.path.join(OUT, name + ".json")
    with open(path, "w") as f:
        json.dump(case, f)
    try:
        res = reconstruct(case, iters)
    except CaseError as e:
        with open(os.path.join(OUT, name + ".oracle.json"), "w") as f:
            json.dump({"error": str(e)}, f)
        print(f"{name}: EXPECTED ERROR -> {e}")
        return
    oracle = {
        "residuals": res["residuals"],
        "timeL": res["time"][0],
        "timeR": res["time"][1],
        "pcmL": pcm16(res["time"][0]),
        "pcmR": pcm16(res["time"][1]),
        "starts": res["starts"],
        "frames": res["frames"],
    }
    with open(os.path.join(OUT, name + ".oracle.json"), "w") as f:
        json.dump(oracle, f)
    print(f"{name}: ok, T={res['frames']}, final residual={res['residuals'][-1]:.6g}")


# case 1: n=256, anchors on both channels incl. all four q values
n, length = 256, 1000
mags = mag_field(n, length, 11)
anchors = [[2, 0, 5, 0], [2, 1, 5, 1], [7, 0, 30, 2], [7, 1, 30, 3],
           [0, 0, 1, 1], [12, 1, 64, 2]]
pairs = [[4, 20, 1], [9, 33, 3]]
write_case("c1_anchors_pairs",
           {"length": length, "n": n, "iterations": 6,
            "magnitudes": mags, "anchors": anchors, "pairs": pairs}, 6)

# case 2: zero magnitudes carrying anchors and a pair (coefficient stays 0, no NaN)
n, length = 256, 800
zeros = [(3, 0, 10), (3, 1, 10), (5, 0, 0), (8, 1, n // 2), (1, 0, 7)]
mags = mag_field(n, length, 23, zeros)
anchors = [[3, 0, 10, 1], [3, 1, 10, 2], [5, 0, 0, 0],
           [8, 1, n // 2, 2], [1, 0, 7, 3]]
pairs = [[3, 10, 1]]
write_case("c2_zero_mags",
           {"length": length, "n": n, "iterations": 5,
            "magnitudes": mags, "anchors": anchors, "pairs": pairs}, 5)

# case 3: DC/Nyquist real-only anchors and pairs
n, length = 512, 2000
mags = mag_field(n, length, 37)
anchors = [[0, 0, 0, 0], [0, 1, 0, 2], [4, 0, n // 2, 2], [4, 1, n // 2, 0]]
pairs = [[6, 0, 2], [6, n // 2, 0]]
write_case("c3_dc_nyquist",
           {"length": length, "n": n, "iterations": 4,
            "magnitudes": mags, "anchors": anchors, "pairs": pairs}, 4)

# case 4: single-side anchor + pair (left anchor decides right, and vice versa)
n, length = 256, 900
mags = mag_field(n, length, 49)
anchors = [[2, 0, 12, 1], [5, 1, 40, 3]]
pairs = [[2, 12, 2], [5, 40, 1], [8, 77, 0]]
write_case("c4_sided_anchors",
           {"length": length, "n": n, "iterations": 7,
            "magnitudes": mags, "anchors": anchors, "pairs": pairs}, 7)

# case 5: illegal duplicate anchor
n, length = 256, 600
mags = mag_field(n, length, 61)
bad = dict({"length": length, "n": n, "iterations": 3, "magnitudes": mags,
            "anchors": [[1, 0, 5, 0], [1, 0, 5, 2]], "pairs": []})
write_case("c5_dup_anchor", bad, 3)

# case 6: illegal duplicate pair
bad = dict({"length": length, "n": n, "iterations": 3, "magnitudes": mags,
            "anchors": [], "pairs": [[1, 5, 0], [1, 5, 1]]})
write_case("c6_dup_pair", bad, 3)

# case 7: double anchor vs pair conflict
bad = dict({"length": length, "n": n, "iterations": 3, "magnitudes": mags,
            "anchors": [[2, 0, 9, 0], [2, 1, 9, 1]], "pairs": [[2, 9, 2]]})
write_case("c7_anchor_pair_conflict", bad, 3)

# case 8: imaginary phase at DC anchor
bad = dict({"length": length, "n": n, "iterations": 3, "magnitudes": mags,
            "anchors": [[0, 0, 0, 1]], "pairs": []})
write_case("c8_dc_imag_anchor", bad, 3)

# case 9: n=1024, 1 iteration (minimum), no constraints
n, length = 1024, 4096
mags = mag_field(n, length, 73)
write_case("c9_n1024_iter1",
           {"length": length, "n": n, "iterations": 1,
            "magnitudes": mags, "anchors": [], "pairs": []}, 1)

# case 10: 32 iterations (maximum)
n, length = 256, 700
mags = mag_field(n, length, 89)
write_case("c10_iter32",
           {"length": length, "n": n, "iterations": 32,
            "magnitudes": mags, "anchors": [], "pairs": [[3, 8, 1]]}, 32)

# case 11: pair with double agreeing anchors (qR-qL mod 4 == q)
n, length = 512, 1500
mags = mag_field(n, length, 101)
anchors = [[4, 0, 22, 1], [4, 1, 22, 0]]  # (0-1) mod 4 = 3
pairs = [[4, 22, 3]]
write_case("c11_agreeing_double",
           {"length": length, "n": n, "iterations": 5,
            "magnitudes": mags, "anchors": anchors, "pairs": pairs}, 5)

# case 12: all-zero magnitude frame region, must stay finite and fixed length
n, length = 256, 640
zeros = [(t, ch, k) for t in (0, 9) for ch in range(2) for k in range(n // 2 + 1)]
mags = mag_field(n, length, 127, zeros)
write_case("c12_zero_frames",
           {"length": length, "n": n, "iterations": 4,
            "magnitudes": mags, "anchors": [], "pairs": []}, 4)

print("cases written to", OUT)
