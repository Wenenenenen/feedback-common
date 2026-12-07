#!/usr/bin/env python3
"""Generate a random motion-band package with cuts and nulls for testing.
Usage: python3 -I tests/gen.py <out.json> <w> <h> <frames> [seed]"""
import json
import random
import sys

out, w, h, F = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
seed = int(sys.argv[5]) if len(sys.argv) > 5 else 42
rng = random.Random(seed)

frames = []
phase = 0.0
for f in range(F):
    cut = f == 0 or rng.random() < 0.08
    if cut:
        phase = rng.uniform(0, 6.28)
        base = rng.randint(40, 200)
    px = []
    for y in range(h):
        for x in range(w):
            v = base + 30 * ((x * 7 + y * 13) % 5) / 4 + 8 * rng.random()
            v += 3 * (1 if (x + f) % 6 == 0 else 0)  # subtle motion signal
            if rng.random() < 0.03:
                px.append(None)  # 坏点
            else:
                px.append(max(0, min(255, int(v))))
    frames.append({"cut": cut, "pixels": px})

pkg = {"w": w, "h": h, "short": 1, "long": 4, "gain": 2, "cap": 32, "frames": frames}
with open(out, "w") as fh:
    json.dump(pkg, fh, separators=(",", ":"))
print(f"wrote {out}: {w}x{h}x{F} = {w*h*F} px", file=sys.stderr)
