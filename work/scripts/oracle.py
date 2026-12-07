#!/usr/bin/env python3
"""Independent exact-rational oracle for anamorphic-safe-insert geometry.
Reads the untrusted sample delivery.json; prints the full pipeline and expected export."""
import json
from fractions import Fraction as F

SAMPLE = '/home/wendy/jianzhi/feedback-tasks/anamorphic-safe-insert/work/untrusted-samples/delivery.json'

def q(v):
    if isinstance(v, (int, float)):
        return F(v)
    s = str(v)
    if '/' in s:
        a, b = s.split('/')
        return F(int(a), int(b))
    return F(s)  # 整数或十进制小数均可精确解析

def rect(r):  # [l,t,r,b] -> (l,t,r,b) Fractions
    return tuple(q(x) for x in r)

def intersect(a, b):
    l = max(a[0], b[0]); t = max(a[1], b[1])
    r = min(a[2], b[2]); bb = min(a[3], b[3])
    if l >= r or t >= bb:
        return None
    return (l, t, r, bb)

def rot_cw_map(theta, Wpre, Hpre):
    """Return forward map (a,b)->(p,q) for CW theta on pre-rect [0,Wpre]x[0,Hpre],
    normalized bbox top-left to 0. Also return inverse map (p,q)->(a,b)."""
    if theta == 0:
        f = lambda a, b: (a, b)
        inv = lambda p, q: (p, q)
        Wp, Hp = Wpre, Hpre
    elif theta == 90:
        f = lambda a, b: (Hpre - b, a)
        inv = lambda p, q: (q, Hpre - p)
        Wp, Hp = Hpre, Wpre
    elif theta == 180:
        f = lambda a, b: (Wpre - a, Hpre - b)
        inv = lambda p, q: (Wpre - p, Hpre - q)
        Wp, Hp = Wpre, Hpre
    elif theta == 270:
        f = lambda a, b: (b, Wpre - a)
        inv = lambda p, q: (Wpre - q, p)
        Wp, Hp = Hpre, Wpre
    else:
        raise ValueError(theta)
    return f, inv, Wp, Hp

def even_ceil(x):  # smallest even integer >= x
    return 2 * ((x.numerator + 2 * x.denominator - 1) // (2 * x.denominator))

def even_floor(x):  # largest even integer <= x
    return 2 * (x.numerator // (2 * x.denominator))

def snap_even_inward(src):
    l, t, r, b = src
    l2 = even_ceil(l); t2 = even_ceil(t)
    r2 = even_floor(r); b2 = even_floor(b)
    if l2 >= r2 or t2 >= b2:
        return None, (l2, t2, r2, b2)
    return (l2, t2, r2, b2), (l2, t2, r2, b2)

def run(cfg, fit=None, verbose=True):
    clean = rect(cfg['clean'])          # source master coords
    sar = q(cfg['sar'])
    theta = int(cfg['rotation'])
    Mw, Mh = (F(x) for x in cfg['monitor'])
    fit = fit or cfg['fit']
    Lc, Tc, Rc, Bc = clean
    Wc, Hc = Rc - Lc, Bc - Tc
    Wa, Ha = Wc * sar, Hc               # A-space (SAR applied on local source x)
    fwd, invrot, Wp, Hp = rot_cw_map(theta, Wa, Ha)
    kc = min(Mw / Wp, Mh / Hp)
    kk = kc if fit == 'contain' else max(Mw / Wp, Mh / Hp)
    k = kk
    sw, sh = Wp * k, Hp * k
    ox, oy = (Mw - sw) / 2, (Mh - sh) / 2
    # fitted clean rect in monitor space
    Fc = (ox, oy, ox + sw, oy + sh)
    M = (F(0), F(0), Mw, Mh)
    displayed = intersect(Fc, M)
    if verbose:
        print(f"clean src      = {clean}  Wc={Wc} Hc={Hc}")
        print(f"sar={sar}  A-space Wa={Wa} ({float(Wa):.6f}) Ha={Ha}")
        print(f"rot {theta} -> P-space Wp={Wp} ({float(Wp):.6f}) Hp={Hp} ({float(Hp):.6f})")
        print(f"fit={fit} k={k} = {k.numerator}/{k.denominator} ({float(k):.6f})")
        print(f"scaled {sw} ({float(sw):.4f}) x {sh} ({float(sh):.4f})")
        print(f"offset ox={ox} ({float(ox):.4f}) oy={oy} ({float(oy):.4f})")
        print(f"fitted clean Fc={Fc}")
        print(f"displayed D={displayed}")
    results = {}
    for m in cfg['marks']:
        mid = m['id']; B = rect(m['box'])
        I = intersect(B, displayed) if displayed else None
        if verbose:
            print(f"\nmark {mid} B(monitor)={B}")
        if I is None:
            results[mid] = None
            if verbose: print("  intersection empty -> null")
            continue
        # inverse fit: monitor -> P
        p0 = (I[0] - ox) / k; q0 = (I[1] - oy) / k
        p1 = (I[2] - ox) / k; q1 = (I[3] - oy) / k
        # inverse rotation: P -> A
        a0, b0 = invrot(p0, q0)
        a1, b1 = invrot(p1, q1)
        # rect corners may swap under inverse? our inverse maps edges consistently;
        # normalize just in case
        al, ar = min(a0, a1), max(a0, a1)
        bt, bb = min(b0, b1), max(b0, b1)
        # inverse SAR + clean origin: A(local) -> source master
        Xl = Lc + al / sar
        Xr = Lc + ar / sar
        Yt = Tc + bt
        Yb = Tc + bb
        src = (Xl, Yt, Xr, Yb)
        snapped, raw_snap = snap_even_inward(src)
        results[mid] = snapped
        if verbose:
            print(f"  I(monitor)={I}")
            print(f"  P rect=({p0},{q0})..({p1},{q1})")
            print(f"  A rect=({al},{bt})..({ar},{bb})")
            print(f"  src fractional = ({Xl} [{float(Xl):.4f}], {Yt}, {Xr} [{float(Xr):.4f}], {Yb})")
            print(f"  even inward snap candidates = {raw_snap}")
            print(f"  EXPORT id={mid}: {snapped}")
    return results

if __name__ == '__main__':
    cfg = json.load(open(SAMPLE))
    for mode in ('contain', 'cover'):
        print(f"================ fit={mode} ================")
        res = run(cfg, mode)
        print("\nEXPORT", mode, json.dumps({str(k): (None if v is None else [str(x) for x in v]) for k, v in res.items()}, ensure_ascii=False, indent=2))
