#!/usr/bin/env python3
"""Reference EXR scanline-subset inspector (stdlib only). Run: python3 -I inspect_exr.py <file.exr>"""
import struct
import sys
import zlib
import math


def read_cstr(buf, pos):
    end = buf.index(b"\x00", pos)
    return buf[pos:end].decode("ascii"), end + 1


def half_bits_to_float(h):
    sign = (h >> 15) & 1
    exp = (h >> 10) & 0x1F
    mant = h & 0x3FF
    if exp == 0:
        if mant == 0:
            return -0.0 if sign else 0.0
        return (-1.0 if sign else 1.0) * (mant / 1024.0) * 2.0 ** -14
    if exp <= 30:
        return (-1.0 if sign else 1.0) * (1.0 + mant / 1024.0) * 2.0 ** (exp - 15)
    if mant == 0:
        return -math.inf if sign else math.inf
    return math.nan


def classify_half(h):
    exp = (h >> 10) & 0x1F
    mant = h & 0x3FF
    if exp == 0 and mant != 0:
        return "subnormal"
    if exp == 31:
        return "inf" if mant == 0 else "nan"
    return "finite"


def parse(path):
    buf = open(path, "rb").read()
    print(f"== {path}  ({len(buf)} bytes)")
    magic, version = struct.unpack_from("<II", buf, 0)
    assert magic == 0x01312F76, hex(magic)
    print(f"magic=0x{magic:08x} version_field=0x{version:08x} low={version & 0xFF} flags=0x{version >> 8:06x}")
    for bit, name in ((9, "tiled"), (11, "deep"), (12, "multipart")):
        if version & (1 << bit):
            print(f"  UNSUPPORTED flag: {name} (bit {bit})")
    pos = 8
    attrs = {}
    while True:
        name, pos = read_cstr(buf, pos)
        if name == "":
            break
        atype, pos = read_cstr(buf, pos)
        (size,) = struct.unpack_from("<I", buf, pos)
        pos += 4
        payload = buf[pos:pos + size]
        pos += size
        attrs[name] = (atype, payload)
        print(f"attr {name!r} type={atype} size={size}")

    # channels
    ch_payload = attrs["channels"][1]
    p = 0
    channels = []
    while p < len(ch_payload) and ch_payload[p] != 0:
        cname, p = read_cstr(ch_payload, p)
        ptype, plinear, xs, ys = struct.unpack_from("<iB3xi i".replace(" ", ""), ch_payload, p)
        p += 4 + 1 + 3 + 4 + 4
        channels.append(dict(name=cname, type=ptype, plinear=plinear, xs=xs, ys=ys))
    print("channels (header order):")
    for c in channels:
        tname = {0: "UINT", 1: "HALF", 2: "FLOAT"}[c["type"]]
        print(f"  {c['name']!r} {tname} pLinear={c['plinear']} xSampling={c['xs']} ySampling={c['ys']}")
    names = [c["name"] for c in channels]
    print("  ASCII-sorted already?", names == sorted(names))

    comp = attrs["compression"][1][0]
    lpc = {0: 1, 1: 1, 2: 1, 3: 16}[comp]
    cname = {0: "NONE", 1: "RLE", 2: "ZIPS", 3: "ZIP"}[comp]
    xmin, ymin, xmax, ymax = struct.unpack_from("<iiii", attrs["dataWindow"][1])
    dxmin, dymin, dxmax, dymax = struct.unpack_from("<iiii", attrs["displayWindow"][1])
    print(f"compression={cname} lines_per_chunk={lpc}")
    print(f"dataWindow=({xmin},{ymin})-({xmax},{ymax}) W={xmax-xmin+1} H={ymax-ymin+1}")
    print(f"displayWindow=({dxmin},{dymin})-({dxmax},{dymax}) W={dxmax-dxmin+1} H={dymax-dymin+1}")
    print(f"lineOrder={attrs['lineOrder'][1][0]}")

    width = xmax - xmin + 1
    height = ymax - ymin + 1
    num_chunks = (height + lpc - 1) // lpc

    # raw_size per chunk
    bytes_per_sample = {0: 4, 1: 2, 2: 4}
    chunk_raw_sizes = []
    for c in range(num_chunks):
        ey = ymin + c * lpc
        nlines = min(lpc, ymax - ey + 1)
        raw = 0
        for li in range(nlines):
            y = ey + li
            for ch in channels:
                if y % ch["ys"] != 0:
                    continue
                nx = sum(1 for x in range(xmin, xmax + 1) if x % ch["xs"] == 0)
                raw += nx * bytes_per_sample[ch["type"]]
        chunk_raw_sizes.append(raw)

    print(f"num_chunks={num_chunks} header_end={pos}")
    offsets = struct.unpack_from(f"<{num_chunks}Q", buf, pos)
    pos += 8 * num_chunks
    print("offset table:", offsets)

    subnormal = 0
    nan_coords = []
    inf_coords = []
    total_half = 0

    for c, off in enumerate(offsets):
        ey = ymin + c * lpc
        nlines = min(lpc, ymax - ey + 1)
        y0, y1 = ey, ey + nlines - 1
        raw_size = chunk_raw_sizes[c]
        reason = None
        if off + 8 > len(buf):
            reason = "offset out of bounds"
        else:
            cy, packed = struct.unpack_from("<ii", buf, off)
            if cy != ey:
                reason = f"chunk_y {cy} != expected {ey}"
            elif off + 8 + packed > len(buf) or packed < 0:
                reason = "packed_size out of bounds"
        if reason:
            print(f"chunk {c} rows[{y0},{y1}] CORRUPT: {reason}")
            continue
        cy, packed = struct.unpack_from("<ii", buf, off)
        payload = buf[off + 8: off + 8 + packed]
        if packed == raw_size:
            raw = payload
            mode = "raw-fallback"
        elif packed < raw_size:
            if comp in (2, 3):
                try:
                    tmp = bytearray(zlib.decompress(payload))
                except zlib.error as e:
                    print(f"chunk {c} rows[{y0},{y1}] CORRUPT: zlib {e}")
                    continue
            else:
                tmp = bytearray()
                q = 0
                while q < len(payload):
                    n = struct.unpack_from("<b", payload, q)[0]
                    q += 1
                    if n < 0:
                        tmp += payload[q:q + (-n)]
                        q += -n
                    else:
                        tmp += payload[q:q + 1] * (n + 1)
                        q += 1
            if len(tmp) != raw_size:
                print(f"chunk {c} rows[{y0},{y1}] CORRUPT: decoded {len(tmp)} != raw_size {raw_size}")
                continue
            for i in range(1, len(tmp)):
                tmp[i] = (tmp[i - 1] + tmp[i] - 128) & 0xFF
            half = (len(tmp) + 1) // 2
            raw = bytearray(len(tmp))
            k = 0
            while 2 * k < len(tmp):
                raw[2 * k] = tmp[k]
                if 2 * k + 1 < len(tmp):
                    raw[2 * k + 1] = tmp[half + k]
                k += 1
            mode = cname
        else:
            print(f"chunk {c} rows[{y0},{y1}] CORRUPT: packed {packed} > raw_size {raw_size}")
            continue
        print(f"chunk {c} rows[{y0},{y1}] packed={packed} raw={raw_size} mode={mode}")

        # unpack and audit
        rp = 0
        for li in range(nlines):
            y = ey + li
            for ch in channels:
                if y % ch["ys"] != 0:
                    continue
                xsamps = [x for x in range(xmin, xmax + 1) if x % ch["xs"] == 0]
                for x in xsamps:
                    if ch["type"] == 1:
                        (h,) = struct.unpack_from("<H", raw, rp)
                        rp += 2
                        total_half += 1
                        kind = classify_half(h)
                        if kind == "subnormal":
                            subnormal += 1
                        elif kind == "nan":
                            nan_coords.append((ch["name"], x, y, h))
                        elif kind == "inf":
                            inf_coords.append((ch["name"], x, y, h))
                    else:
                        rp += bytes_per_sample[ch["type"]]
        assert rp == raw_size, (rp, raw_size)

    print(f"AUDIT half_samples={total_half} subnormal={subnormal}")
    print(f"  NaN coords ({len(nan_coords)}): {nan_coords[:20]}")
    print(f"  Inf coords ({len(inf_coords)}): {inf_coords[:20]}")

    # layer grouping
    layers = {}
    for c in channels:
        layer = c["name"].split(".")[0] if "." in c["name"] else "(root)"
        layers.setdefault(layer, []).append(c["name"])
    print("layers:", layers)
    print()


if __name__ == "__main__":
    for a in sys.argv[1:]:
        parse(a)
