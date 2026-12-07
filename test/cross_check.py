#!/usr/bin/env python3 -I
"""独立 Python 参考实现：按 routing.json 约定从头实现，与 Node 引擎逐值比对。"""
import json
import math
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SAMPLE_DIR = ROOT / 'extracted' / 'mixer-routing'
GAIN_MAX = 32768


def div_round(a: int, b: int) -> int:
    """有符号整数除法，四舍五入、半值远离零（b>0）。"""
    q = abs(a) // b
    r = abs(a) - q * b
    if r != 0 and 2 * r >= b:
        q += 1
    return q if a >= 0 else -q


def read_pcm16(path: Path):
    buf = path.read_bytes()
    assert buf[0:4] == b'RIFF' and buf[8:12] == b'WAVE'
    pos = 12
    data = None
    sr = None
    while pos + 8 <= len(buf):
        cid = buf[pos:pos + 4]
        size = struct.unpack_from('<I', buf, pos + 4)[0]
        body = pos + 8
        if cid == b'fmt ':
            tag, ch, sr, _br, _ba, bps = struct.unpack_from('<HHIIHH', buf, body)
            assert tag == 1 and ch == 1 and bps == 16
        elif cid == b'data':
            n = size // 2
            data = struct.unpack_from('<%dh' % n, buf, body)
        pos = body + size + (size & 1)
    return sr, list(data)


def main():
    routing = json.loads((SAMPLE_DIR / 'routing.json').read_text(encoding='utf-8'))
    block = routing['block']
    fade = routing['fade']
    tracks = []
    for t in routing['tracks']:
        sr, samples = read_pcm16(SAMPLE_DIR / t['file'])
        assert sr == 48000
        tracks.append({'samples': samples, 'priority': t['priority'],
                       'high': t['high'], 'low': t['low']})
    nch = len(tracks)
    frames = len(tracks[0]['samples'])
    assert all(len(t['samples']) == frames for t in tracks)
    nb = math.ceil(frames / block)

    high_run = [0] * nch
    low_run = [0] * nch
    opened = [False] * nch
    f_from = [0] * nch
    f_to = [0] * nch
    f_elapsed = [0] * nch
    prev_target = [0] * nch

    def gain_of(frm, to, k):
        if frm == to or k >= fade:
            return to
        return frm + div_round((to - frm) * k, fade)

    block_dump = []
    output = [0] * frames

    for b in range(nb):
        start = b * block
        length = min(block, frames - start)
        rec_channels = []
        open_list = []
        for c in range(nch):
            smp = tracks[c]['samples']
            sum_sq = 0
            for i in range(length):
                x = smp[start + i]
                sum_sq += x * x
            ms = sum_sq // length
            h2 = tracks[c]['high'] ** 2
            l2 = tracks[c]['low'] ** 2
            if ms >= h2:
                zone = 'H'
                high_run[c] += 1
                low_run[c] = 0
            elif ms < l2:
                zone = 'L'
                low_run[c] += 1
                high_run[c] = 0
            else:
                zone = 'M'
                high_run[c] = 0
                low_run[c] = 0
            if not opened[c] and high_run[c] >= 2:
                opened[c] = True
            elif opened[c] and low_run[c] >= 2:
                opened[c] = False
            rec_channels.append({'meanSquare': ms, 'zone': zone,
                                 'highRun': high_run[c], 'lowRun': low_run[c],
                                 'open': opened[c]})
            if opened[c]:
                open_list.append(c)

        ranking = sorted(open_list, key=lambda c: (-tracks[c]['priority'],
                                                   -rec_channels[c]['meanSquare'], c))
        seat = ranking[0] if ranking else -1

        ch_meta = []
        for c in range(nch):
            target = GAIN_MAX if c == seat else 0
            if target != prev_target[c]:
                g0 = gain_of(f_from[c], f_to[c], f_elapsed[c])
                f_from[c] = g0
                f_to[c] = target
                f_elapsed[c] = 0
            first_gain = gain_of(f_from[c], f_to[c], min(fade, f_elapsed[c] + 1))
            last_gain = gain_of(f_from[c], f_to[c], min(fade, f_elapsed[c] + length))
            ch_meta.append({'target': target, 'firstGain': first_gain, 'lastGain': last_gain,
                            'snapshot': {'from': f_from[c], 'to': f_to[c], 'elapsed': f_elapsed[c]}})
            prev_target[c] = target

        for fj in range(length):
            fidx = start + fj
            acc = 0
            for c in range(nch):
                k = min(fade, f_elapsed[c] + fj + 1)
                g = gain_of(f_from[c], f_to[c], k)
                acc += tracks[c]['samples'][fidx] * g
            v = div_round(acc, GAIN_MAX)
            output[fidx] = max(-32768, min(32767, v))

        for c in range(nch):
            f_elapsed[c] = min(fade, f_elapsed[c] + length)

        block_dump.append({'index': b, 'start': start, 'len': length, 'seat': seat,
                           'openList': open_list, 'ranking': ranking,
                           'channels': [{**rec_channels[c], **ch_meta[c]} for c in range(nch)]})

    # ---- 与 Node dump 逐值比对 ----
    node = json.loads((ROOT / 'test' / 'dump_node.json').read_text(encoding='utf-8'))
    errs = 0

    def check(cond, msg):
        nonlocal errs
        if not cond:
            errs += 1
            print('MISMATCH:', msg)

    check(node['frames'] == frames, 'frames')
    check(len(node['blocks']) == nb, 'block count')
    for bn, bp in zip(node['blocks'], block_dump):
        pfx = f"b{bp['index']}"
        check(bn['seat'] == bp['seat'], f'{pfx} seat {bn["seat"]}!={bp["seat"]}')
        check(bn['len'] == bp['len'] and bn['start'] == bp['start'], f'{pfx} span')
        check(bn['openList'] == bp['openList'], f'{pfx} openList')
        check(bn['ranking'] == bp['ranking'], f'{pfx} ranking')
        for c in range(nch):
            a, z = bn['channels'][c], bp['channels'][c]
            for k in ('meanSquare', 'zone', 'highRun', 'lowRun', 'open', 'target',
                      'firstGain', 'lastGain'):
                check(a[k] == z[k], f'{pfx} c{c} {k}: {a[k]}!={z[k]}')
            for k in ('from', 'to', 'elapsed'):
                check(a['snapshot'][k] == z['snapshot'][k], f'{pfx} c{c} snap.{k}')

    raw = (ROOT / 'test' / 'dump_node_output.raw').read_bytes()
    node_out = list(struct.unpack('<%dh' % frames, raw))
    diffs = [(i, node_out[i], output[i]) for i in range(frames) if node_out[i] != output[i]]
    check(not diffs, f'output sample diffs: {len(diffs)} (first: {diffs[:3]})')

    # 抽验半值远离零：构造已知值
    check(div_round(-5, 2) == -3 and div_round(5, 2) == 3, 'half away from zero')
    check(div_round(-4, 2) == -2 and div_round(4, 2) == 2, 'exact halves')

    if errs == 0:
        print(f'Python reference matches Node engine on all {nb} blocks and {frames} samples.')
    else:
        print(f'{errs} mismatch(es).')
        sys.exit(1)


if __name__ == '__main__':
    main()
