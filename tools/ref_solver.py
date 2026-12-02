#!/usr/bin/env python3
"""独立参考实现：水平扫描线 + 分带高斯积分。

与页面引擎（格林公式线积分）走完全不同的路径：把全部顶点高度切成水平带，
每条扫描线按 x 排序取交点求区间长度与外环/进水舱的差值，带内被积函数是
低次多项式，三点高斯–勒让德即可精确积分。用于交叉校验水线、浮心与力矩。

用法：python3 -I tools/ref_solver.py scene.json [--json]
"""
import json
import math
import sys


def rot(p, deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return (c * p[0] - s * p[1], s * p[0] + c * p[1])


def crossings(ring, y):
    xs = []
    n = len(ring)
    for i in range(n):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % n]
        if (y1 > y) != (y2 > y):
            xs.append(x1 + (y - y1) * (x2 - x1) / (y2 - y1))
    xs.sort()
    return xs


def band(rings, y):
    """净区域在高度 y 处的 (宽度, ∫x dx)。rings[0] 是外环，其余为进水舱。"""
    def intervals(ring):
        xs = crossings(ring, y)
        return [(xs[i], xs[i + 1]) for i in range(0, len(xs) - 1, 2)]

    w = 0.0
    m = 0.0
    for a, b in intervals(rings[0]):
        w += b - a
        m += (b * b - a * a) / 2
    for r in rings[1:]:
        for a, b in intervals(r):
            w -= b - a
            m -= (b * b - a * a) / 2
    return w, m


def below(rings, t, want_moments=True):
    """y ≤ t 的净区域：(面积, ∫x dA, ∫y dA)。"""
    ys = sorted({p[1] for ring in rings for p in ring} | {t})
    xs_gl = (-math.sqrt(0.6), 0.0, math.sqrt(0.6))
    ws_gl = (5.0 / 9.0, 8.0 / 9.0, 5.0 / 9.0)
    A = Mx = My = 0.0
    for a, b in zip(ys, ys[1:]):
        lo, hi = a, min(b, t)
        if hi <= lo:
            continue
        if not want_moments:
            w, _ = band(rings, (lo + hi) / 2)
            A += w * (hi - lo)
            continue
        mid, half = (lo + hi) / 2, (hi - lo) / 2
        sa = smx = smy = 0.0
        for u, wt in zip(xs_gl, ws_gl):
            y = mid + half * u
            w, m = band(rings, y)
            sa += wt * w
            smx += wt * m
            smy += wt * w * y
        A += half * sa
        Mx += half * smx
        My += half * smy
    return A, Mx, My


def solve(scene):
    outer = [tuple(p) for p in scene["outer"]]
    holds = [(h.get("id", ""), [tuple(q) for q in h["ring"]], bool(h.get("flooded")))
             for h in scene.get("holds", [])]
    hull = scene.get("hull") or {}
    hull_m = float(hull.get("mass", 0))
    hull_p = tuple(hull.get("point", [0, 0]))
    cargo = [(c.get("id", ""), float(c["mass"]), tuple(c["point"]))
             for c in scene.get("cargo", [])]
    density = float(scene.get("density", 1))
    total = hull_m + sum(c[1] for c in cargo)
    angles = sorted({int(round(a)) for a in scene.get("angles", [])})

    rows = []
    for deg in angles:
        O = [rot(p, deg) for p in outer]
        F = [[rot(p, deg) for p in h[1]] for h in holds if h[2]]
        rings = [O] + F
        ymax = max(p[1] for p in O)
        ymin = min(p[1] for p in O)
        full = below(rings, ymax + 1, want_moments=False)[0]
        req = total / density
        if req > full + 1e-12 * max(1.0, full):
            rows.append(dict(angle=deg, status="sunk", waterline=None, area=None,
                             cb=None, cg=None, moment=None, full=full))
            continue
        if req >= full - 1e-12 * max(1.0, full):
            # 刚好满排：二分找刚好淹没整个外环的最低水线
            lo, hi = ymin - 1, ymax + 1
            for _ in range(200):
                mid = (lo + hi) / 2
                if below(rings, mid, want_moments=False)[0] < full - 1e-12 * max(1.0, full):
                    lo = mid
                else:
                    hi = mid
            t = (lo + hi) / 2
            if t > ymax - 1e-9:
                t = ymax
        else:
            lo, hi = ymin - 1, ymax + 1
            for _ in range(200):
                mid = (lo + hi) / 2
                if below(rings, mid, want_moments=False)[0] < req:
                    lo = mid
                else:
                    hi = mid
            t = (lo + hi) / 2
        A, Mx, My = below(rings, t)
        cb = (Mx / A, My / A) if A > 0 else None
        mass = 0.0
        gx = gy = 0.0
        if hull_m > 0:
            p = rot(hull_p, deg)
            mass += hull_m
            gx += hull_m * p[0]
            gy += hull_m * p[1]
        for _, m, p0 in cargo:
            p = rot(p0, deg)
            mass += m
            gx += m * p[0]
            gy += m * p[1]
        cg = (gx / mass, gy / mass)
        rows.append(dict(angle=deg, status="float", waterline=t, area=A,
                         cb=cb, cg=cg, moment=mass * (cb[0] - cg[0]), full=full))
    return rows


def main():
    with open(sys.argv[1], encoding="utf-8") as f:
        scene = json.load(f)
    rows = solve(scene)
    if "--json" in sys.argv:
        print(json.dumps(rows, ensure_ascii=False))
        return
    for r in rows:
        if r["status"] == "sunk":
            print(f"{r['angle']:5d}  沉没")
        else:
            print(f"{r['angle']:5d} t={r['waterline']:.9f} A={r['area']:.9f} "
                  f"B=({r['cb'][0]:.9f},{r['cb'][1]:.9f}) M={r['moment']:.9f}")


if __name__ == "__main__":
    main()
