#!/usr/bin/env python3
"""随机生成轮廓变形用例，供 JS 引擎与 Python 参考实现交叉对比。

生成策略：外环静止大方框；1-3 个孔在内部随机运动（线性插值随机终点），
这样能自然产生孔-孔、孔-外环的各类接触（含相切）。
另生成一部分同环自交用例。用 -I 运行，仅处理可信的本目录脚本。
"""
import json
import random
import subprocess
import sys
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def rect(cx, cy, w, h):
    return [[cx - w // 2, cy - h // 2], [cx - w // 2, cy + h // 2],
            [cx + w // 2, cy + h // 2], [cx + w // 2, cy - h // 2]]


def gen_case(rng):
    outer_start = [[-100, -100], [-100, 100], [100, 100], [100, -100]]
    # 外环自身也可能运动（制造与孔的相对运动）
    if rng.random() < 0.3:
        dx = rng.randint(-20, 20)
        outer_end = [[x + dx, y] for x, y in outer_start]
    else:
        outer_end = outer_start
    rings = [{'id': 'outer', 'role': 'outer',
              'start': outer_start, 'end': outer_end, 'offset': 0}]
    nh = rng.randint(1, 3)
    used = []
    for k in range(nh):
        w = rng.randint(6, 20)
        h = rng.randint(6, 20)
        cx = rng.randint(-60, 60)
        cy = rng.randint(-60, 60)
        start = rect(cx, cy, w, h)
        ex = rng.randint(-70, 70)
        ey = rng.randint(-70, 70)
        end = rect(ex, ey, w, h)
        rings.append({'id': f'h{k}', 'role': 'hole',
                      'start': start, 'end': end,
                      'offset': rng.choice([0, 0, 0, 1, 2])})
        used.append((cx, cy))
    return {'rings': rings}


def gen_self_intersect(rng):
    # 外环顶点随机排列制造自交；保证总边数不大
    pts = [[rng.randint(-50, 50), rng.randint(-50, 50)] for _ in range(5)]
    return {'rings': [{'id': 'outer', 'role': 'outer',
                       'start': pts, 'end': pts, 'offset': 0}]}


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 200
    seed = int(sys.argv[2]) if len(sys.argv) > 2 else 12345
    rng = random.Random(seed)
    mism = 0
    cases_dir = '/tmp/contour-fuzz'
    os.makedirs(cases_dir, exist_ok=True)
    for i in range(n):
        data = gen_self_intersect(rng) if i % 7 == 0 else gen_case(rng)
        fp = os.path.join(cases_dir, f'case_{i}.json')
        with open(fp, 'w') as f:
            json.dump(data, f)
        py = subprocess.run([sys.executable, '-I', os.path.join(HERE, 'reference.py'), fp],
                            capture_output=True, text=True)
        js = subprocess.run(['node', '-e',
                             f'const E=require("{ROOT}/engine.js");'
                             f'const d=require("{fp}");'
                             'const r=E.check(d);'
                             'console.log(r.ok?"null":r.time)'],
                            capture_output=True, text=True)
        if py.returncode != 0 or js.returncode != 0:
            print(f'case {i}: crash py={py.returncode} js={js.returncode}')
            print(py.stderr[-500:], js.stderr[-500:])
            mism += 1
            continue
        pv = py.stdout.strip()
        jv = js.stdout.strip()
        pval = None if pv in ('null', 'None') else float(pv)
        jval = None if jv in ('null', 'None') else float(jv)
        if pval is None and jval is None:
            continue
        if pval is None or jval is None or abs(pval - jval) > 1e-7:
            mism += 1
            print(f'case {i}: MISMATCH python={pval} js={jval} file={fp}')
            if mism <= 3:
                print(json.dumps(data)[:600])
    print(f'\n{n} cases, {mism} mismatches')
    sys.exit(1 if mism else 0)


if __name__ == '__main__':
    main()
