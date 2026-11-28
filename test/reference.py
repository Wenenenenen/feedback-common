#!/usr/bin/env python3
"""轮廓变形接触校验的精确参考实现 v2（独立于 engine.js）。

对每对边：
  1. 构造 12 个整系数多项式；
  2. 用判别式精确分类根，有理根保留 Fraction，无理根用高精度 Decimal 定位；
  3. 每个候选时刻用 Fraction 精确谓词（含端点/共线/零长/相邻豁免）裁决；
  4. 取最早接触。
静态检查（零长边、孔严格在外环内、孔互不嵌套）在 t=0/1 精确执行。
"""
from fractions import Fraction
from decimal import Decimal, getcontext
import json
import sys

getcontext().prec = 50


def cross_poly(ma, mb, mc):
    ax, ay, avx, avy = ma
    bx, by, bvx, bvy = mb
    cx, cy, cvx, cvy = mc
    return (
        (bx - ax) * (cy - ay) - (by - ay) * (cx - ax),
        ((bvx - avx) * (cy - ay) + (bx - ax) * (cvy - avy)
         - (bvy - avy) * (cx - ax) - (by - ay) * (cvx - avx)),
        (bvx - avx) * (cvy - avy) - (bvy - avy) * (cvx - avx),
    )


def dot_poly(mp, ma, mb):
    px, py, pvx, pvy = mp
    ax, ay, avx, avy = ma
    bx, by, bvx, bvy = mb
    ux0, uy0, ux1, uy1 = px - ax, py - ay, pvx - avx, pvy - avy
    wx0, wy0, wx1, wy1 = px - bx, py - by, pvx - bvx, pvy - bvy
    return (
        ux0 * wx0 + uy0 * wy0,
        ux0 * wx1 + ux1 * wx0 + uy0 * wy1 + uy1 * wy0,
        ux1 * wx1 + uy1 * wy1,
    )


def all_roots(c):
    """返回 [0,1] 内全部根：Fraction（有理根）或 Decimal（无理根）。
    多项式 c = (c0, c1, c2)，线性 c0+c1*t=0 的根为 -c0/c1。"""
    c0, c1, c2 = c
    out = []
    if c2 == 0:
        if c1 != 0:
            t = Fraction(-c0, c1)
            if 0 <= t <= 1:
                out.append(t)
        return out
    disc = c1 * c1 - 4 * c2 * c0
    if disc < 0:
        return out
    if disc == 0:
        t = Fraction(-c1, 2 * c2)
        if 0 <= t <= 1:
            out.append(t)
        return out
    da, db, dk = Decimal(c2), Decimal(c1), Decimal(c0)
    sq = (db * db - Decimal(4) * da * dk).sqrt()
    for t in ((-db - sq) / (Decimal(2) * da), (-db + sq) / (Decimal(2) * da)):
        if Decimal('-1e-30') <= t <= Decimal(1) + Decimal('1e-30'):
            if t < 0:
                t = Decimal(0)
            if t > 1:
                t = Decimal(1)
            # 仅当该时刻使多项式严格为零（判别式为完全平方的有理根）才用 Fraction，
            # 否则保留 Decimal，交由“源式记零”的符号归类裁决
            tf = t.as_integer_ratio()
            fr = Fraction(*tf)
            if c0 + c1 * fr + c2 * fr * fr == 0:
                out.append(fr)
            else:
                out.append(t)
    return out


def eval_frac(c, t):
    return c[0] + c[1] * t + c[2] * t * t


def contact_fraction(polys, t, shared):
    vals = [eval_frac(c, t) for c in polys]
    return decide(vals, shared)


def decide(vals, shared):
    o1, o2, o3, o4, g1, g2, g3, g4 = vals[:8]
    z1x, z1y, z2x, z2y = vals[8:12]
    if z1x == 0 and z1y == 0:
        return True
    if z2x == 0 and z2y == 0:
        return True
    proper = ((o1 > 0 > o2 or o1 < 0 < o2) and (o3 > 0 > o4 or o3 < 0 < o4))
    boundary = ((o1 == 0 and g1 <= 0) or (o2 == 0 and g2 <= 0)
                or (o3 == 0 and g3 <= 0) or (o4 == 0 and g4 <= 0))
    if not proper and not boundary:
        return False
    if shared is None:
        return True
    if proper:
        return True
    if shared == 'BC':
        return (o3 == 0 and g3 <= 0) or (o2 == 0 and g2 <= 0)
    return (o1 == 0 and g1 <= 0) or (o4 == 0 and g4 <= 0)


def contact_decimal(polys, t, shared, source_indices):
    """无理根事件：源多项式在根处视为 0，其余多项式取根邻域内的恒定符号。
    source_indices: 在 t 处为零的全部多项式下标。用 t 两侧的微扰判断符号，
    若微扰后仍为 0（多个多项式共享该根），也归入 source。"""
    eps = Decimal('1e-25')
    vals = []
    source_set = set(source_indices)
    for i, c in enumerate(polys):
        if i in source_set:
            vals.append(Fraction(0))
            continue
        vp = Decimal(c[0]) + Decimal(c[1]) * (t + eps) + Decimal(c[2]) * (t + eps) ** 2
        vm = Decimal(c[0]) + Decimal(c[1]) * (t - eps) + Decimal(c[2]) * (t - eps) ** 2
        if abs(vp) < Decimal('1e-20') or abs(vm) < Decimal('1e-20') or (vp > 0) != (vm > 0):
            vals.append(Fraction(0))  # 该式也在此刻为零
        elif vp > 0:
            vals.append(Fraction(1))
        else:
            vals.append(Fraction(-1))
    return decide(vals, shared)


def vertex_motion(ring, idx):
    n = len(ring['start'])
    j = (idx + ring.get('offset', 0)) % n
    sx, sy = ring['start'][idx]
    ex, ey = ring['end'][j]
    return (sx, sy, ex - sx, ey - sy)


def pair_polys(rings, e1, e2):
    r1, r2 = rings[e1[0]], rings[e2[0]]
    ma = vertex_motion(r1, e1[1])
    mb = vertex_motion(r1, (e1[1] + 1) % len(r1['start']))
    mc = vertex_motion(r2, e2[1])
    md = vertex_motion(r2, (e2[1] + 1) % len(r2['start']))
    polys = [
        cross_poly(ma, mb, mc), cross_poly(ma, mb, md),
        cross_poly(mc, md, ma), cross_poly(mc, md, mb),
        dot_poly(mc, ma, mb), dot_poly(md, ma, mb),
        dot_poly(ma, mc, md), dot_poly(mb, mc, md),
        (ma[0] - mb[0], ma[2] - mb[2], 0),
        (ma[1] - mb[1], ma[3] - mb[3], 0),
        (mc[0] - md[0], mc[2] - md[2], 0),
        (mc[1] - md[1], mc[3] - md[3], 0),
    ]
    shared = None
    if e1[0] == e2[0]:
        n = len(r1['start'])
        d = (e2[1] - e1[1]) % n
        if d == 1:
            shared = 'BC'
        elif d == n - 1:
            shared = 'AD'
    return polys, shared


def first_contact(rings, e1, e2):
    polys, shared = pair_polys(rings, e1, e2)
    # 统一事件流：(时刻 float, 类型, Fraction 时刻或源式列表)，按时间排序
    events = []
    rational_events = {Fraction(0), Fraction(1)}
    irrational = []  # (Decimal, [source indices])
    for idx, c in enumerate(polys):
        for t in all_roots(c):
            if isinstance(t, Fraction):
                rational_events.add(t)
            else:
                placed = False
                for k, (tt, srcs) in enumerate(irrational):
                    if abs(tt - t) < Decimal('1e-25'):
                        srcs.append(idx)
                        placed = True
                        break
                if not placed:
                    irrational.append((t, [idx]))
    for t in rational_events:
        events.append((float(t), 'r', t))
    for t, srcs in irrational:
        events.append((float(t), 'd', (t, srcs)))
    events.sort(key=lambda z: z[0])
    seen = set()
    for tf, kind, payload in events:
        if kind == 'r':
            key = ('r', payload)
            if key in seen:
                continue
            seen.add(key)
            if contact_fraction(polys, payload, shared):
                return tf
        else:
            t, srcs = payload
            key = ('d', str(t))
            if key in seen:
                continue
            seen.add(key)
            if contact_decimal(polys, t, shared, srcs):
                return tf
    return None


def point_in_ring(ring, t, p):
    inside = False
    n = len(ring['start'])
    pts = []
    for i in range(n):
        m = vertex_motion(ring, i)
        pts.append((m[0] + m[2] * t, m[1] + m[3] * t))
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        cr = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
        if cr == 0 and (p[0] - a[0]) * (p[0] - b[0]) <= 0 and (p[1] - a[1]) * (p[1] - b[1]) <= 0:
            return 0
        if (a[1] > p[1]) != (b[1] > p[1]):
            ix = a[0] + (b[0] - a[0]) * Fraction(p[1] - a[1], b[1] - a[1])
            if ix > p[0]:
                inside = not inside
    return 1 if inside else -1


def check(data):
    rings = data['rings']
    edges = [(ri, i) for ri, r in enumerate(rings) for i in range(len(r['start']))]
    for t in (Fraction(0), Fraction(1)):
        for ri, r in enumerate(rings):
            for i in range(len(r['start'])):
                m1 = vertex_motion(r, i)
                m2 = vertex_motion(r, (i + 1) % len(r['start']))
                a = (m1[0] + m1[2] * t, m1[1] + m1[3] * t)
                b = (m2[0] + m2[2] * t, m2[1] + m2[3] * t)
                if a == b:
                    return float(t)
        outer = next(x for x in rings if x['role'] == 'outer')
        holes = [x for x in rings if x['role'] == 'hole']
        for h in holes:
            m = vertex_motion(h, 0)
            p = (m[0] + m[2] * t, m[1] + m[3] * t)
            if point_in_ring(outer, t, p) <= 0:
                return float(t)
        for i in range(len(holes)):
            for j in range(i + 1, len(holes)):
                m = vertex_motion(holes[j], 0)
                p = (m[0] + m[2] * t, m[1] + m[3] * t)
                if point_in_ring(holes[i], t, p) > 0:
                    return float(t)
    best = None
    for x in range(len(edges)):
        for y in range(x + 1, len(edges)):
            t = first_contact(rings, edges[x], edges[y])
            if t is not None and (best is None or t < best):
                best = t
    return best


if __name__ == '__main__':
    data = json.load(open(sys.argv[1]))
    result = check(data)
    print('null' if result is None else result)
