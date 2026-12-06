#!/usr/bin/env python3
# compare.py — 比对 JS 与 Python 两份导出结果，浮点允许 1e-9 相对误差，其余须完全一致。
# 用法: python3 -I compare.py <js_out.json> <py_out.json>
import json
import math
import sys


def close(a, b, tag, errs):
    if a is None and b is None:
        return
    if (a is None) != (b is None):
        errs.append(f'{tag}: None mismatch {a} vs {b}')
        return
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if math.isinf(a) or math.isinf(b):
            if not (math.isinf(a) and math.isinf(b) and (a > 0) == (b > 0)):
                errs.append(f'{tag}: inf mismatch {a} vs {b}')
            return
        if abs(a - b) > 1e-9 * max(1.0, abs(a), abs(b)):
            errs.append(f'{tag}: {a} vs {b}')
        return
    if a != b:
        errs.append(f'{tag}: {a} vs {b}')


def main():
    with open(sys.argv[1]) as fp:
        js = json.load(fp)
    with open(sys.argv[2]) as fp:
        py = json.load(fp)
    errs = []
    close(js['budget'], py['budget'], 'budget', errs)
    fj, fp_ = js['frames'], py['frames']
    if len(fj) != len(fp_):
        errs.append(f'frame count {len(fj)} vs {len(fp_)}')
    for i, (a, b) in enumerate(zip(fj, fp_)):
        tag = f'frame[{i}]'
        for k in ['frame_index', 'budget', 'selected_nodes', 'used_budget']:
            close(a[k], b[k], f'{tag}.{k}', errs)
        for k in ['refit_sah', 'rebuilt_sah']:
            close(a[k], b[k], f'{tag}.{k}', errs)
        ra, rb = a['ray_stats'], b['ray_stats']
        if len(ra) != len(rb):
            errs.append(f'{tag}.ray_stats len {len(ra)} vs {len(rb)}')
            continue
        for j, (xa, xb) in enumerate(zip(ra, rb)):
            rtag = f'{tag}.ray[{j}]'
            close(xa['ray_id'], xb['ray_id'], f'{rtag}.ray_id', errs)
            for side in ['refit', 'rebuilt']:
                for k in ['hit_prim_id', 'hit_t', 'visited_nodes', 'tri_tests']:
                    close(xa[side][k], xb[side][k], f'{rtag}.{side}.{k}', errs)
    if errs:
        print(f'FAIL: {len(errs)} mismatch(es)')
        for e in errs[:40]:
            print(' ', e)
        sys.exit(1)
    print('OK: outputs match')


if __name__ == '__main__':
    main()
