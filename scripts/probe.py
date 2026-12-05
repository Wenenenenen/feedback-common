#!/usr/bin/env python3
"""Read-only probe: walk RIFF/RF64 chunks per guide rules, dump structure."""
import struct
import sys


def walk(path):
    with open(path, "rb") as f:
        buf = f.read()
    print(f"== {path}  size={len(buf)}")
    riff, outer, wave = struct.unpack_from("<4sI4s", buf, 0)
    print(f"outer: {riff!r} outer32=0x{outer:08x} form={wave!r}")
    pos = 12
    is_rf64 = riff == b"RF64"
    ds64 = {}
    sentinels = {}
    if is_rf64:
        cid, csize = struct.unpack_from("<4sQ", buf, pos) if False else struct.unpack_from("<4sI", buf, pos)
        assert cid == b"ds64", cid
        p = pos + 8
        riff_size, data_size, frames = struct.unpack_from("<QQQ", buf, p)
        n = struct.unpack_from("<I", buf, p + 24)[0]
        print(f"ds64 @0x{pos:x} size={csize} riff64={riff_size} data64={data_size} frames={frames} entries={n}")
        q = p + 28
        for i in range(n):
            fourcc, plen = struct.unpack_from("<4sQ", buf, q)
            sentinels.setdefault(fourcc, []).append(plen)
            print(f"  table[{i}] {fourcc!r} payload={plen}")
            q += 12
        ds64 = {"riff": riff_size, "data": data_size, "frames": frames}
        pos += 8 + csize + (csize & 1)

    while pos + 8 <= len(buf):
        cid, csize32 = struct.unpack_from("<4sI", buf, pos)
        if is_rf64 and csize32 == 0xFFFFFFFF:
            if cid == b"data":
                csize = ds64["data"]
                via = "ds64.data"
            elif sentinels.get(cid):
                csize = sentinels[cid].pop(0)
                via = f"ds64 table-> {csize}"
            else:
                print(f"  !! sentinel {cid!r} has no ds64 table entry")
                break
        else:
            csize = csize32
            via = "32bit"
        print(f"chunk @0x{pos:x} {cid!r} size32=0x{csize32:08x} len={csize} ({via})")
        payload = pos + 8
        end = payload + csize
        if cid == b"fmt ":
            fmt = struct.unpack_from("<HHIIHH", buf, payload)
            print(f"  fmt: tag={fmt[0]} ch={fmt[1]} rate={fmt[2]} avg={fmt[3]} align={fmt[4]} bps={fmt[5]}")
        elif cid == b"data":
            print(f"  data payload 0x{payload:x}..0x{end:x} ({end-payload} bytes)")
        elif cid == b"cue ":
            ncue = struct.unpack_from("<I", buf, payload)[0]
            print(f"  cue entries={ncue}")
            for i in range(ncue):
                e = payload + 4 + i * 24
                cid_e, position, riff_id, cstart, bstart, off = struct.unpack_from("<II4sIII", buf, e)
                print(f"    cue[{i}] id={cid_e} pos={position} riff={riff_id!r} cstart={cstart} bstart={bstart} sampleOffset(frame)={off}")
        elif cid == b"LIST":
            ltype = buf[payload:payload + 4]
            print(f"  LIST type={ltype!r}")
            lp = payload + 4
            lend = end
            while lp + 8 <= lend:
                sub, subsz = struct.unpack_from("<4sI", buf, lp)
                subpay = lp + 8
                print(f"    sub @0x{lp:x} {sub!r} size={subsz} raw={buf[subpay:subpay+subsz]!r}")
                lp = subpay + subsz + (subsz & 1)
        elif cid == b"r64m":
            nent = csize // 320
            print(f"  r64m entries={nent} (remainder={csize % 320})")
            for i in range(nent):
                e = payload + i * 320
                flags, frame = struct.unpack_from("<IQ", buf, e)
                link = struct.unpack_from("<I", buf, e + 284)[0]
                label_raw = buf[e + 28:e + 28 + 256].split(b"\x00", 1)[0]
                enc = "utf-8" if (flags & 0x10) else "cp1252"
                try:
                    label = label_raw.decode(enc)
                except Exception as exc:
                    label = f"<decode error {exc}>"
                print(f"    r64m[{i}] flags=0x{flags:x} frame={frame} link={link} enc={enc} label={label!r} raw={label_raw!r}")
        else:
            print(f"  raw head={buf[payload:payload+16]!r}")
        if end > len(buf):
            print(f"  !! chunk overruns file by {end - len(buf)}")
            break
        pos = end + (csize & 1)
    print(f"final pos=0x{pos:x} file=0x{len(buf):x} leftover={len(buf)-pos}")
    print()


if __name__ == "__main__":
    for p in sys.argv[1:]:
        walk(p)
