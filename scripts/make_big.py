#!/usr/bin/env python3
"""Build an ~8 GiB sparse RF64 fixture: huge data, one marker AFTER the
data so a header-only read misses it. Sparse holes cost no real disk;
the chunk walker must still seek the full 64-bit address space.
"""
import os
import struct
import sys

GI = 2 ** 30
OUT = sys.argv[1]
LIMIT = 8 * GI

RATE, CHANNELS, BPS = 48000, 2, 24
FRAME = CHANNELS * BPS // 8            # 6
# fixed bytes outside the data payload
# outer 12 + ds64(8+28) + fmt(8+16) + data header 8 = 80 up to payload
PAYLOAD_OFF = 80
TAIL = 8 + 320                         # r64m header + one 320-byte record
data_size = ((LIMIT - PAYLOAD_OFF - TAIL) // FRAME) * FRAME
frames = data_size // FRAME
total = PAYLOAD_OFF + data_size + TAIL

fd = os.open(OUT, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
try:
    os.write(fd, b"RF64" + struct.pack("<I", 0xFFFFFFFF) + b"WAVE")
    os.write(fd, b"ds64" + struct.pack("<I", 28)
             + struct.pack("<QQQI", total - 8, data_size, frames, 0))
    os.write(fd, b"fmt " + struct.pack("<I", 16)
             + struct.pack("<HHIIHH", 1, CHANNELS, RATE,
                           RATE * FRAME, FRAME, BPS))
    assert os.lseek(fd, 0, os.SEEK_CUR) == PAYLOAD_OFF - 8
    os.write(fd, b"data" + struct.pack("<I", 0xFFFFFFFF))
    assert os.lseek(fd, 0, os.SEEK_CUR) == PAYLOAD_OFF
    # sparse: grow to end-of-data without writing the payload
    os.ftruncate(fd, PAYLOAD_OFF + data_size)
    os.lseek(fd, PAYLOAD_OFF + data_size, os.SEEK_SET)
    rec = bytearray(320)
    struct.pack_into("<IQ", rec, 0, 17, frames - 100)  # flags=17, near end
    rec[28:28 + len("尾场记".encode())] = "尾场记".encode()
    os.write(fd, b"r64m" + struct.pack("<I", 320) + bytes(rec))
    actual = os.lseek(fd, 0, os.SEEK_CUR)
    assert actual == total, (actual, total)
finally:
    os.close(fd)
print(f"created {OUT}: logical {actual} bytes ({actual / GI:.3f} GiB), "
      f"frames {frames}, real disk {os.stat(OUT).st_blocks * 512} bytes")
