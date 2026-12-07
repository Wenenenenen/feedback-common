#!/usr/bin/env python3
"""独立参考实现：按 samples/loop-adpcm.json 的约定解码，输出校验信息(JSON)。"""
import json, hashlib, struct, sys

def main():
    spec = json.load(open('samples/loop-adpcm.json'))
    ls, le = spec['loop']
    wraps = spec['wraps']
    mode = sys.argv[1] if len(sys.argv) > 1 else 'restore'

    steps, delta = spec['steps'], spec['index_delta']

    # 展开源帧：每字节低半字节先读，只消费 n 个有效码
    codes, block_of, header_at = [], {}, {}
    f = 0
    for bi, b in enumerate(spec['blocks']):
        header_at[f] = (b['p'], b['i'])
        nib = []
        for k in range(0, len(b['hex']) - 1, 2):
            byte = int(b['hex'][k:k+2], 16)
            nib.append(byte & 15)
            nib.append((byte >> 4) & 15)
        for d in nib[:b['n']]:
            codes.append(d); block_of[f] = bi; f += 1
    total = f

    order = ([(x, 0) for x in range(0, le)]
             + [(x, w + 1) for w in range(wraps) for x in range(ls, le)]
             + [(x, -1) for x in range(le, total)])

    p = i = 0
    first = None
    pcm = []
    trace = {}  # 输出帧 -> [源帧, 码字, 解码前p, 解码前i, 事件]
    for o, (fr, ps) in enumerate(order):
        if o >= 48000 * 60:
            break
        ev = 0
        if ps > 0 and fr == ls:
            ev |= 2
            if mode == 'restore':
                p, i = first; ev |= 4
        elif fr in header_at:
            p, i = header_at[fr]; ev |= 1
        if ps == 0 and fr == ls:
            first = (p, i)
        d = codes[fr]
        m = d & 7
        pre = (p, i)
        diff = (2 * m + 1) * steps[i] // 8
        p = p - diff if d & 8 else p + diff
        p = max(-32768, min(32767, p))
        i = max(0, min(len(steps) - 1, i + delta[m]))
        pcm.append(p)
        trace[o] = [fr, d, pre[0], pre[1], ev]

    checkpoints = [0, 1, 11999, 12000, 12001, 23998, 23999, 24000,
                   35998, 35999, 36000, 36001, 59999, 60000, 60001,
                   83999, 84000, 84001, len(pcm) - 1]
    out = {
        'mode': mode,
        'frames': len(pcm),
        'firstState': list(first),
        'sha256': hashlib.sha256(struct.pack('<%dh' % len(pcm), *pcm)).hexdigest(),
        'checkpoints': {str(c): trace[c] + [pcm[c]] for c in checkpoints if 0 <= c < len(pcm)},
    }
    json.dump(out, sys.stdout, ensure_ascii=False)

main()
