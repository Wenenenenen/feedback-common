#!/usr/bin/env python3
# reference.py — 独立暴力参考实现（不看 src/engine.js），用于随机差分测试。
# 运行：python3 tests/reference.py   生成 tests/fixtures/diff-cases.json 与 diff-expected.json
# 最近点用独立的“平面投影(重心判定) + 三条边段投影”候选法；选择语义与题面一致：
# 材质获准 → 世界有向叉积·查询法线 > 0 → 非退化 → d2 <= maxD2 → 同距小面号。
import json
import math
import os
import random
from fractions import Fraction

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, 'fixtures')
os.makedirs(FIX, exist_ok=True)


def ps(v):
    """数字或分数字符串 → float64（与 JS Number(a)/Number(b) 的正确舍入一致）。"""
    if isinstance(v, bool):
        return float(v)
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip()
    if '/' in s:
        return float(Fraction(s))
    return float(s)


def v3(a):
    return [ps(a[0]), ps(a[1]), ps(a[2])]


def sub(a, b): return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
def add(a, b): return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
def scl(a, s): return [a[0] * s, a[1] * s, a[2] * s]
def dot(a, b): return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
def cross(a, b):
    return [a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0]]
def d2(a, b):
    d = sub(a, b)
    return dot(d, d)


def affine(m, p):
    return [m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
            m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
            m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3]]


def parse_m(m):
    if not m:
        return [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]]
    return [[ps(x) for x in row] for row in m]


def closest_independent(p, a, b, c):
    """返回 (d2, q, w)；候选 = 平面内投影 + 三条边的线段最近点。"""
    ab, ac = sub(b, a), sub(c, a)
    n = cross(ab, ac)
    area2 = dot(n, n)
    cands = []
    if area2 > 0.0:
        t = dot(sub(p, a), n) / area2
        q = sub(p, scl(n, t))
        wb = dot(cross(sub(q, a), ac), n) / area2
        wc = dot(cross(ab, sub(q, a)), n) / area2
        wa = 1.0 - wb - wc
        if wa >= -1e-9 and wb >= -1e-9 and wc >= -1e-9:
            cands.append((d2(p, q), q, [wa, wb, wc]))
    edges = [(a, b, [1.0, 0.0, 0.0]), (b, c, [0.0, 1.0, 0.0]), (c, a, [0.0, 0.0, 1.0])]
    for x, y, _w in edges:
        e = sub(y, x)
        l2 = dot(e, e)
        if l2 == 0.0:
            cands.append((d2(p, x), x, [1.0, 0.0, 0.0] if x is a else ([0.0, 1.0, 0.0] if x is b else [0.0, 0.0, 1.0])))
            continue
        raw_t = dot(sub(p, x), e) / l2
        if raw_t <= 0.0:
            q, w = x, ([1.0, 0.0, 0.0] if x is a else ([0.0, 1.0, 0.0] if x is b else [0.0, 0.0, 1.0]))
        elif raw_t >= 1.0:
            q, w = y, ([0.0, 1.0, 0.0] if y is b else ([0.0, 0.0, 1.0] if y is c else [1.0, 0.0, 0.0]))
        else:
            tt = raw_t
            q = add(x, scl(e, tt))
            if x is a and y is b:
                w = [1 - tt, tt, 0.0]
            elif x is b and y is c:
                w = [0.0, 1 - tt, tt]
            else:
                w = [tt, 0.0, 1 - tt]
        cands.append((d2(p, q), q, w))
    cands.sort(key=lambda z: z[0])
    return cands[0]


def solve(data):
    # 展开世界面
    faces = []
    for si, src in enumerate(data['sources']):
        m = parse_m(src.get('transform'))
        wv = [affine(m, v3(v)) for v in src['vertices']]
        for t in src['triangles']:
            i0, i1, i2 = t['v']
            a, b, c = wv[i0], wv[i1], wv[i2]
            n = cross(sub(b, a), sub(c, a))
            area2 = dot(n, n)
            rgb = [[ps(x) for x in row] for row in t['rgb']]
            faces.append(dict(id=t['id'], mat=t['material'], n=n, area2=area2,
                              a=a, b=b, c=c, rgb=rgb))
    out = []
    for q in data['queries']:
        p = v3(q['p'])
        nq = v3(q.get('n', [0, 0, 1]))
        mats = set(q['materials'])
        limit = ps(q['maxD2']) if q.get('maxD2') is not None else float('inf')
        best = None  # (d2, id, q, w, color)
        for f in faces:
            if f['area2'] <= 0.0:
                continue
            if f['mat'] not in mats:
                continue
            if not (dot(f['n'], nq) > 0.0):
                continue
            dd, qp, w = closest_independent(p, f['a'], f['b'], f['c'])
            if dd > limit:
                continue
            fid = f['id']
            if best is None:
                color = [sum(w[k] * f['rgb'][k][ch] for k in range(3)) for ch in range(3)]
                best = (dd, fid, qp, w, color)
            else:
                bd, bid = best[0], best[1]
                # 浮点噪声带内视为同距（共享顶点等结构平局），取小面号
                tie_eps = 1e-12 * max(1.0, abs(dd), abs(bd))
                if dd < bd - tie_eps or (abs(dd - bd) <= tie_eps and fid < bid):
                    color = [sum(w[k] * f['rgb'][k][ch] for k in range(3)) for ch in range(3)]
                    best = (dd, fid, qp, w, color)
        if best is None:
            out.append(dict(queryId=q['id'], hit=False, faceId=None, d2=None,
                            point=None, barycentric=None, color=None))
        else:
            dd, fid, qp, w, color = best
            out.append(dict(queryId=q['id'], hit=True, faceId=fid, d2=dd,
                            point=qp, barycentric=w, color=color))
    return out


# ---------------- 夹具生成 ----------------

def frac(rng, lo=-6, hi=6, den=8):
    """以一定概率返回分数字符串，否则返回普通 float/int。"""
    if rng.random() < 0.35:
        num = rng.randint(lo * den, hi * den)
        d = rng.choice([2, 3, 4, 6, 8, 12, 16])
        return f'{num}/{d}'
    return round(rng.uniform(lo, hi), 3)


def random_affine(rng):
    # 随机线性部分：缩放 + 小旋转/剪切 + 平移；偶尔 x 镜像（负行列式）
    s = [rng.uniform(0.4, 3.0) for _ in range(3)]
    if rng.random() < 0.25:
        s[0] = -s[0]
    ang = rng.uniform(-0.6, 0.6)
    c, sn = math.cos(ang), math.sin(ang)
    # 先绕 z 旋转再轴缩放，再加一点剪切
    l = [[s[0] * c, -s[1] * sn + rng.uniform(-0.2, 0.2), rng.uniform(-0.2, 0.2)],
         [s[0] * sn, s[1] * c + rng.uniform(-0.2, 0.2), rng.uniform(-0.2, 0.2)],
         [rng.uniform(-0.2, 0.2), rng.uniform(-0.2, 0.2), s[2]]]
    tx, ty, tz = [rng.uniform(-6, 6) for _ in range(3)]
    return [l[0] + [tx], l[1] + [ty], l[2] + [tz]]


def make_random_case(seed):
    rng = random.Random(seed)
    sources = []
    next_id = 1
    n_sources = rng.randint(1, 3)
    for _ in range(n_sources):
        nv = rng.randint(3, 7)
        verts = [[frac(rng) for _ in range(3)] for _ in range(nv)]
        nt = rng.randint(20, 70)
        tris = []
        for _ in range(nt):
            idx = [rng.randrange(nv) for _ in range(3)]
            if len(set(idx)) < 3:
                idx = [0, 1, 2] if nv >= 3 else [0, 0, 0]
            mat = rng.choice([1, 2, 3])
            rgb = [[round(rng.random(), 4), round(rng.random(), 4), round(rng.random(), 4)] for _ in range(3)]
            tris.append(dict(id=next_id, v=idx, material=mat, rgb=rgb))
            next_id += 1
        sources.append(dict(vertices=verts, triangles=tris, transform=random_affine(rng)))
    queries = []
    nq = rng.randint(40, 120)
    for qi in range(nq):
        p = [frac(rng, -9, 9), frac(rng, -9, 9), frac(rng, -4, 4)]
        # 随机法线：多数接近 +z 以产生有效朝向，少数任意方向
        if rng.random() < 0.7:
            n = [round(rng.uniform(-0.4, 0.4), 3), round(rng.uniform(-0.4, 0.4), 3), 1]
        else:
            n = [round(rng.uniform(-1, 1), 3) for _ in range(3)]
        mats = rng.choice([[1], [2], [3], [1, 2], [1, 3], [1, 2, 3]])
        maxd2 = rng.choice([rng.uniform(5, 60), rng.uniform(60, 300), 10 ** 9])
        queries.append(dict(id=1000 + qi, p=p, n=n, materials=mats, maxD2=round(maxd2, 6)))
    return dict(name=f'random-{seed}', sources=sources, queries=queries)


def make_gate_case():
    # 手工闸门组合：镜像面 / 材质不符 / 退化 / 正交法线查询
    src = [
        dict(vertices=[[0, 0, 0], [1, 0, 0], [0, 1, 0]],
             triangles=[dict(id=1, v=[0, 1, 2], material=1, rgb=[[1, 0, 0], [0, 1, 0], [0, 0, 1]])],
             transform=[[-1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]),
        dict(vertices=[[-2, -2, 0], [2, -2, 0], [-2, 2, 0]],
             triangles=[dict(id=2, v=[0, 1, 2], material=2, rgb=[[1, 0, 0], [0, 1, 0], [0, 0, 1]])],
             transform=[[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]),
        dict(vertices=[[0, 0, 0], [1, 0, 0], [1, 0, 0]],
             triangles=[dict(id=3, v=[0, 1, 2], material=1, rgb=[[1, 0, 0], [0, 1, 0], [0, 0, 1]])],
             transform=[[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]),
        dict(vertices=[[-10, -10, -1], [10, -10, -1], [-10, 10, -1]],
             triangles=[dict(id=4, v=[0, 1, 2], material=1, rgb=[[1, 0, 0], [0, 1, 0], [0, 0, 1]])],
             transform=[[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]),
    ]
    qs = [
        dict(id=1, p=['-1/4', '1/4', 1], n=[0, 0, 1], materials=[1], maxD2=4),
        dict(id=2, p=['-1/4', '1/4', 1], n=[1, 0, 0], materials=[1], maxD2=4),
        dict(id=3, p=[0.5, 0.5, 5], n=[0, 0, 1], materials=[1], maxD2=1),  # 太远
    ]
    return dict(name='gates', sources=src, queries=qs)


def main():
    cases = [make_gate_case()] + [make_random_case(seed) for seed in range(1, 9)]
    expected = [dict(name=c['name'], expected=solve(c)) for c in cases]
    with open(os.path.join(FIX, 'diff-cases.json'), 'w', encoding='utf-8') as f:
        json.dump(cases, f, ensure_ascii=False)
    with open(os.path.join(FIX, 'diff-expected.json'), 'w', encoding='utf-8') as f:
        json.dump(expected, f, ensure_ascii=False, indent=1)
    total_q = sum(len(c['queries']) for c in cases)
    hits = sum(1 for e in expected for r in e['expected'] if r['hit'])
    print(f'reference oracle: {len(cases)} cases, {total_q} queries, {hits} hits -> {FIX}')


if __name__ == '__main__':
    main()
