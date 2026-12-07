#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成跨案例浏览器核查用的对抗案例包与期望码（写到 /tmp/xover-cases）。
案例均满足《约定》的滤波器不变量；期望由 tools/oracle.py 的独立整数实现计算。"""
import json
import math
import os
import struct
import sys
import wave
import io
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from oracle import compute  # noqa: E402

OUT = "/tmp/xover-cases"
os.makedirs(OUT, exist_ok=True)

H257 = [64] * 128 + [16384] + [64] * 128
H_NEG5 = [-2048, 10240, 16384, 10240, -2048]
H9 = [1024, 2048, 4096, 8192, 2048, 8192, 4096, 2048, 1024]
H3 = [8192, 16384, 8192]
H1 = [32768]

assert len(H257) == 257 and sum(H257) == 32768
assert sum(H_NEG5) == 32768 and sum(abs(v) for v in H_NEG5) <= 262144
assert sum(H9) == 32768 and H9 == H9[::-1]
assert sum(H3) == 32768 and sum(H1) == 32768


def signal(kind, n):
    out = []
    seed = 1234567
    for i in range(n):
        if kind == "prand":
            seed = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
            rnd = (seed % 65536) - 32768
            v = 0.6 * rnd + 5000 * math.sin(math.tau * (180 + (i % 7) * 37) * i / 48000)
        elif kind == "tone":
            v = 12000 * math.sin(math.tau * 440 * i / 48000) + 9000 * math.sin(math.tau * 8800 * i / 48000)
        elif kind == "spike":
            v = 30000 if i == n // 2 else (0 if i % 3 else 1200)
        else:
            v = 0
        out.append(max(-32768, min(32767, round(v))))
    return out


CASES = [
    ("tiny-loop", "spike", 7, {"low": H1, "high": H3}),
    ("neg-taps-257", "prand", 4096, {"low": H_NEG5, "high": H257}),
    ("tie-rich-h9", "tone", 3000, {"low": H9, "high": H9}),
    ("spike-edge", "spike", 256, {"low": H257, "high": H_NEG5}),
]

summary = []
for name, kind, n, filt in CASES:
    x = signal(kind, n)
    wav_buf = io.BytesIO()
    with wave.open(wav_buf, "wb") as w:
        w.setparams((1, 2, 48000, 0, "NONE", "not compressed"))
        w.writeframes(struct.pack("<%dh" % n, *x))
    zpath = os.path.join(OUT, name + ".zip")
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("desk.wav", wav_buf.getvalue())
        z.writestr("filters.json", json.dumps(filt))
        z.writestr("约定.txt", "跨案例核查生成包，语义同题面约定。\n")
    expected = {"N": n, "filters": filt, "boundaries": {}}
    for mode in ("zero", "loop"):
        r = compute(x, filt["low"], filt["high"], mode)
        bad = [i for i in range(n) if r["low"][i] + r["mid"][i] + r["high"][i] != r["dry"][i]]
        assert not bad, (name, mode, bad[:5])
        expected["boundaries"][mode] = {
            "D": r["D"], "dry": r["dry"], "low": r["low"], "mid": r["mid"], "high": r["high"],
        }
    with open(os.path.join(OUT, name + ".expected.json"), "w", encoding="utf-8") as f:
        json.dump(expected, f)
    summary.append((name, n, filt["low"] and len(filt["low"]), len(filt["high"]), zpath))
    print("generated", name, "N=", n, "taps", len(filt["low"]), len(filt["high"]), "->", zpath)

with open(os.path.join(OUT, "index.json"), "w", encoding="utf-8") as f:
    json.dump([{"name": n, "n": nn, "lowTaps": ll, "highTaps": hh} for n, nn, ll, hh, _ in summary], f)
print("done", OUT)
