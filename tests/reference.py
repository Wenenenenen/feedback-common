#!/usr/bin/env python3
"""Naive reference implementation of the motion-band rules, straight from 约定.
Exact rational arithmetic via DEN=2520 scaling (lcm of 1..9 3×3 counts); the only
rounding is the final half-up, done in integer math.
Usage: python3 -I tests/reference.py <pkg.json> <short> <long> <gain> <cap>
Prints the result frames as JSON on stdout."""
import json
import sys

DEN = 2520


def main():
    path, short, longr, gain, cap = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
    with open(path) as fh:
        pkg = json.load(fh)
    w, h, frames = pkg["w"], pkg["h"], pkg["frames"]
    n = w * h

    shot_start = []
    s = 0
    for f, fr in enumerate(frames):
        if fr.get("cut"):
            s = f
        shot_start.append(s)
    shot_end = [0] * len(frames)
    e = len(frames) - 1
    for f in range(len(frames) - 1, -1, -1):
        shot_end[f] = e
        if frames[f].get("cut"):
            e = f - 1

    # per-frame diffK = (orig - bg) * DEN, exact integer
    diffs = []
    for f, fr in enumerate(frames):
        px = fr["pixels"]
        d = [None] * n
        for y in range(h):
            for x in range(w):
                i = y * w + x
                if px[i] is None:
                    continue
                vals = []
                for yy in range(max(0, y - 1), min(h - 1, y + 1) + 1):
                    for xx in range(max(0, x - 1), min(w - 1, x + 1) + 1):
                        v = px[yy * w + xx]
                        if v is not None:
                            vals.append(v)
                d[i] = px[i] * DEN - sum(vals) * (DEN // len(vals))
        diffs.append(d)

    out_frames = []
    for f, fr in enumerate(frames):
        px = fr["pixels"]
        out = [None] * n
        for i in range(n):
            if px[i] is None:
                continue
            lo = f
            while lo - 1 >= shot_start[f] and frames[lo - 1]["pixels"][i] is not None:
                lo -= 1
            hi = f
            while hi + 1 <= shot_end[f] and frames[hi + 1]["pixels"][i] is not None:
                hi += 1

            def win(r):
                a, b = max(f - r, lo), min(f + r, hi)
                return sum(diffs[g][i] for g in range(a, b + 1)), b - a + 1

            s_sum, s_cnt = win(short)
            l_sum, l_cnt = win(longr)
            num = gain * (s_sum * l_cnt - l_sum * s_cnt)
            den = DEN * s_cnt * l_cnt
            cap_num = cap * den
            num = max(-cap_num, min(cap_num, num))
            vn = px[i] * den + num
            vn = max(0, min(255 * den, vn))
            out[i] = (2 * vn + den) // (2 * den)  # 半值向上
        out_frames.append({"cut": bool(fr.get("cut")), "pixels": out})

    json.dump({"w": w, "h": h, "short": short, "long": longr, "gain": gain, "cap": cap,
               "frames": out_frames}, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
