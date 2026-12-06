#!/usr/bin/env python3
"""Dump pixel content details for visual/logic cross-checks. Stdlib only."""
import struct
import sys
import zlib
import math
sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/exr-scanline-lab/tools")
from inspect_exr import half_bits_to_float, classify_half  # noqa: E402


def decode_file(path):
    buf = open(path, "rb").read()
    def cstr(b, p):
        e = b.index(b"\x00", p)
        return b[p:e].decode("ascii"), e + 1
    p = 8
    attrs = {}
    while True:
        name, p = cstr(buf, p)
        if not name:
            break
        t, p = cstr(buf, p)
        (sz,) = struct.unpack_from("<I", buf, p); p += 4
        attrs[name] = (t, buf[p:p + sz]); p += sz
    cp = attrs["channels"][1]; q = 0; chans = []
    while cp[q]:
        cn, q = cstr(cp, q)
        pt, pl, xs, ys = struct.unpack_from("<iB3xii", cp, q)
        q += 16
        chans.append((cn, pt, xs, ys))
    comp = attrs["compression"][1][0]
    lpc = {0: 1, 1: 1, 2: 1, 3: 16}[comp]
    xmin, ymin, xmax, ymax = struct.unpack_from("<iiii", attrs["dataWindow"][1])
    W, H = xmax - xmin + 1, ymax - ymin + 1
    nch = (H + lpc - 1) // lpc
    offs = struct.unpack_from(f"<{nch}Q", buf, p); p += 8 * nch
    bps = {0: 4, 1: 2, 2: 4}
    grids = {cn: [None] * (W * H) for cn, *_ in chans}
    for c, off in enumerate(offs):
        ey = ymin + c * lpc
        nl = min(lpc, ymax - ey + 1)
        raw_size = 0
        for li in range(nl):
            y = ey + li
            for cn, pt, xs, ys in chans:
                if y % ys:
                    continue
                raw_size += sum(1 for x in range(xmin, xmax + 1) if x % xs == 0) * bps[pt]
        cy, packed = struct.unpack_from("<ii", buf, off)
        pl = buf[off + 8:off + 8 + packed]
        if packed == raw_size:
            raw = pl
        else:
            if comp in (2, 3):
                tmp = bytearray(zlib.decompress(pl))
            else:
                tmp = bytearray(); k = 0
                while k < len(pl):
                    n = struct.unpack_from("<b", pl, k)[0]; k += 1
                    if n < 0:
                        tmp += pl[k:k - n]; k += -n
                    else:
                        tmp += pl[k:k + 1] * (n + 1); k += 1
            for i in range(1, len(tmp)):
                tmp[i] = (tmp[i - 1] + tmp[i] - 128) & 0xFF
            hf = (len(tmp) + 1) // 2
            raw = bytearray(len(tmp)); k = 0
            while 2 * k < len(tmp):
                raw[2 * k] = tmp[k]
                if 2 * k + 1 < len(tmp):
                    raw[2 * k + 1] = tmp[hf + k]
                k += 1
        rp = 0
        for li in range(nl):
            y = ey + li
            for cn, pt, xs, ys in chans:
                if y % ys:
                    continue
                for x in range(xmin, xmax + 1):
                    if x % xs:
                        continue
                    idx = (y - ymin) * W + (x - xmin)
                    if pt == 1:
                        (hb,) = struct.unpack_from("<H", raw, rp); rp += 2
                        grids[cn][idx] = (hb, half_bits_to_float(hb))
                    elif pt == 2:
                        (fv,) = struct.unpack_from("<f", raw, rp); rp += 4
                        grids[cn][idx] = (None, fv)
                    else:
                        (uv,) = struct.unpack_from("<I", raw, rp); rp += 4
                        grids[cn][idx] = (None, uv)
        assert rp == raw_size
    return dict(chans=chans, W=W, H=H, xmin=xmin, ymin=ymin, xmax=xmax, ymax=ymax,
                comp=comp, grids=grids)


for path in sys.argv[1:]:
    d = decode_file(path)
    print(f"== {path}")
    W = d["W"]
    for cn, pt, xs, ys in d["chans"]:
        g = d["grids"][cn]
        vals = [v for v in g if v is not None]
        nums = [v[1] for v in vals if isinstance(v[1], float) and math.isfinite(v[1])]
        print(f" channel {cn} type={pt} xs={xs} ys={ys} samples={len(vals)} "
              f"min={min(nums):.6g} max={max(nums):.6g}")
    # show a 7x7 neighborhood around anomalies in the RLE demo
    if "half_rle" in path:
        for cn, pt, xs, ys in d["chans"]:
            g = d["grids"][cn]
            for (x, y) in ((5, 5), (12, 8)):
                idx = (y - d["ymin"]) * W + (x - d["xmin"])
                hb, fv = g[idx]
                print(f" {cn}@({x},{y}) bits=0x{hb:04x} value={fv}")
        print(" R channel grid rows 3..7, cols 3..7:")
        g = d["grids"]["R"]
        for y in range(3, 8):
            row = []
            for x in range(3, 8):
                hb, fv = g[(y - d["ymin"]) * W + (x - d["xmin"])]
                row.append(f"{fv:8.4g}" if math.isfinite(fv) else f"{'NaN' if math.isnan(fv) else 'Inf':>8}")
            print("  ", " ".join(row))
        print(" G channel grid rows 10..14, cols 10..14:")
        g = d["grids"]["G"]
        for y in range(10, 15):
            row = []
            for x in range(10, 15):
                hb, fv = g[(y - d["ymin"]) * W + (x - d["xmin"])]
                row.append(f"{fv:8.4g}" if math.isfinite(fv) else f"{'NaN' if math.isnan(fv) else 'Inf':>8}")
            print("  ", " ".join(row))
        # subnormal location
        for cn, pt, xs, ys in d["chans"]:
            g = d["grids"][cn]
            for i, v in enumerate(g):
                if v and v[0] is not None and classify_half(v[0]) == "subnormal":
                    y = i // W + d["ymin"]; x = i % W + d["xmin"]
                    print(f" subnormal: {cn}@({x},{y}) bits=0x{v[0]:04x} value={v[1]:.3e}")
    if "layers_overscan" in path:
        # check mask.M sampling pattern positions
        g = d["grids"]["mask.M"]
        filled = [(i % W + d["xmin"], i // W + d["ymin"]) for i, v in enumerate(g) if v is not None]
        print(" mask.M filled count:", len(filled), "first positions:", filled[:6])
        # depth range
        nums = [v[1] for v in d["grids"]["depth.Z"] if math.isfinite(v[1])]
        print(" depth.Z finite min/max:", min(nums), max(nums))
        # root layer value ranges
        for cn in ("R", "G", "B", "A"):
            nums = [v[1] for v in d["grids"][cn] if math.isfinite(v[1])]
            print(f" {cn}: min={min(nums):.5g} max={max(nums):.5g}")
    print()
