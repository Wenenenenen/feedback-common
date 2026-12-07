import struct, sys, math

def read_pcm16(path):
    with open(path, 'rb') as f:
        buf = f.read()
    assert buf[0:4] == b'RIFF' and buf[8:12] == b'WAVE'
    pos = 12
    fmt = None
    data = None
    while pos + 8 <= len(buf):
        cid = buf[pos:pos+4]
        csize = struct.unpack_from('<I', buf, pos+4)[0]
        body = buf[pos+8:pos+8+csize]
        if cid == b'fmt ':
            fmt = struct.unpack_from('<HHIIHH', body, 0)
        elif cid == b'data':
            data = body
        pos += 8 + csize + (csize & 1)
    tag, ch, sr, br, ba, bps = fmt
    n = len(data) // 2
    samples = struct.unpack('<%dh' % n, data[:n*2])
    return tag, ch, sr, bps, samples

for name in ('mic0.wav', 'mic1.wav'):
    tag, ch, sr, bps, s = read_pcm16('/home/wendy/jianzhi/feedback-tasks/priority-mic-fader/extracted/mixer-routing/' + name)
    n = len(s)
    peak = max(abs(x) for x in s)
    overall_ms = sum(x*x for x in s)//n
    print(name, 'tag', tag, 'ch', ch, 'sr', sr, 'bps', bps, 'frames', n, 'sec', n/sr, 'peak', peak, 'global_ms', overall_ms, 'rms~', math.sqrt(overall_ms))
    B = 480
    print(' block | frames | meanSquare | rms | zone(high900 low500)')
    for b in range((n+B-1)//B):
        seg = s[b*B:min((b+1)*B, n)]
        ms = sum(x*x for x in seg)//len(seg)
        zone = 'HIGH' if ms >= 900*900 else ('LOW' if ms < 500*500 else 'MID')
        if b < 12 or zone != 'LOW' or b % 20 == 0:
            print(f' {b:5d} | {len(seg):6d} | {ms:10d} | {math.sqrt(ms):8.1f} | {zone}')
