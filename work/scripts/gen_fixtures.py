#!/usr/bin/env python3
"""生成 tools/fixtures/geometry-cases.json：Python Fraction 独立预言机的
随机案例 + 期望导出，供 js/geometry.js 在 Node 下对拍。"""
import json, random, sys
from fractions import Fraction as F
sys.path.insert(0, '/home/wendy/jianzhi/feedback-tasks/anamorphic-safe-insert/work/scripts')
from oracle import q, rect, rot_cw_map, intersect, even_ceil, even_floor  # noqa

OUT = '/home/wendy/jianzhi/feedback-tasks/anamorphic-safe-insert/tools/fixtures/geometry-cases.json'
ROOT = '/home/wendy/jianzhi/feedback-tasks/anamorphic-safe-insert'
rng = random.Random(20261208)

def frac_str(x: F) -> str:
    return str(x.numerator) if x.denominator == 1 else f"{x.numerator}/{x.denominator}"

def snap(src):
    l, t, r, b = src
    l2, t2, r2, b2 = even_ceil(l), even_ceil(t), even_floor(r), even_floor(b)
    if l2 >= r2 or t2 >= b2:
        return None
    return [int(l2), int(t2), int(r2), int(b2)]

def evaluate(cfg):
    clean = rect(cfg['clean']); sar = q(cfg['sar']); theta = int(cfg['rotation'])
    Mw, Mh = (F(x) for x in cfg['monitor'])
    Lc, Tc, Rc, Bc = clean
    Wc, Hc = Rc - Lc, Bc - Tc
    Wa, Ha = Wc * sar, Hc
    _, invrot, Wp, Hp = rot_cw_map(theta, Wa, Ha)
    k = min(Mw / Wp, Mh / Hp) if cfg['fit'] == 'contain' else max(Mw / Wp, Mh / Hp)
    sw, sh = Wp * k, Hp * k
    ox, oy = (Mw - sw) / 2, (Mh - sh) / 2
    Fc = (ox, oy, ox + sw, oy + sh)
    D = intersect(Fc, (F(0), F(0), Mw, Mh))
    expected, details = {}, {}
    for m in cfg['marks']:
        B = rect(m['box'])
        I = intersect(B, D) if D else None
        if I is None:
            expected[str(m['id'])] = None
            details[str(m['id'])] = {'reason': 'no-intersection'}
            continue
        p0 = (I[0] - ox) / k; q0 = (I[1] - oy) / k
        p1 = (I[2] - ox) / k; q1 = (I[3] - oy) / k
        a0, b0 = invrot(p0, q0); a1, b1 = invrot(p1, q1)
        al, ar = min(a0, a1), max(a0, a1)
        bt, bb = min(b0, b1), max(b0, b1)
        src = (Lc + al / sar, Tc + bt, Lc + ar / sar, Tc + bb)
        ex = snap(src)
        expected[str(m['id'])] = ex
        details[str(m['id'])] = {'reason': 'ok' if ex else 'even-collapse',
                                 'sourceRaw': [frac_str(x) for x in src]}
    pipe = {'k': frac_str(k), 'ox': frac_str(ox), 'oy': frac_str(oy),
            'Wp': frac_str(Wp), 'Hp': frac_str(Hp), 'Wa': frac_str(Wa), 'Ha': frac_str(Ha)}
    return expected, details, pipe

def fc(lo, hi, dens=(1, 2, 3, 4)):
    """值落在 [lo,hi]、粒度 1/d 的精确分数。"""
    d = rng.choice(dens)
    a = rng.randint(int(round(lo * d)), int(round(hi * d)))
    return F(a, d)

cases = []

sample = json.load(open(f'{ROOT}/samples/clean-window/delivery.json'))
exp, det, pipe = evaluate(sample)
cases.append({'name': 'official-sample-contain', 'config': sample, 'expected': exp, 'details': det, 'pipe': pipe})

cov = dict(sample); cov['fit'] = 'cover'
exp, det, pipe = evaluate(cov)
cases.append({'name': 'official-sample-cover', 'config': cov, 'expected': exp, 'details': det, 'pipe': pipe})

for i in range(240):
    Wm = rng.choice([64, 80, 96, 128, 160, 192, 256])
    Hm = rng.choice([48, 64, 80, 96, 128, 160])
    L = fc(0, Wm - 20)
    T = fc(0, Hm - 14)
    R = fc(float(L) + 10, Wm)
    B = fc(float(T) + 8, Hm)
    if R <= L + 6 or B <= T + 6:
        continue
    sar = rng.choice(['1', '2', '4/3', '3/2', '1/2', '5/4', '3/4', '8/5'])
    theta = rng.choice([0, 90, 180, 270])
    Mw = rng.choice([96, 128, 160, 192, 256])
    Mh = rng.choice([72, 96, 112, 128, 160])
    fit = rng.choice(['contain', 'cover'])
    marks = []
    for mid in range(1, rng.randint(1, 8) + 1):
        x0 = rng.randint(-30, Mw - 4)
        y0 = rng.randint(-20, Mh - 4)
        w = rng.choice([1, 2, 3, 4, 8, 12, 20, 40])
        h = rng.choice([1, 2, 3, 4, 8, 12, 20, 32])
        l = F(rng.randint(int(x0 * 2), int((x0 + min(2, w - 1)) * 2)), 2)
        t = F(rng.randint(int(y0 * 2), int((y0 + min(2, h - 1)) * 2)), 2)
        box = [frac_str(l), frac_str(t), frac_str(l + w), frac_str(t + h)]
        marks.append({'id': mid, 'box': box})
    cfg = {'clean': [frac_str(L), frac_str(T), frac_str(R), frac_str(B)],
           'sar': sar, 'rotation': theta, 'monitor': [Mw, Mh],
           'fit': fit, 'marks': marks}
    exp, det, pipe = evaluate(cfg)
    cases.append({'name': f'random-{i:03d}-{theta}-{fit}', 'config': cfg,
                  'expected': exp, 'details': det, 'pipe': pipe})

edge_cases = [
    ('outside-monitor', {'clean': ['0', '0', '96', '64'], 'sar': '1', 'rotation': 0,
     'monitor': [128, 112], 'fit': 'contain',
     'marks': [{'id': 1, 'box': ['-40', '-40', '-10', '-10']},
               {'id': 2, 'box': ['10', '10', '30', '30']}]}),
    ('tiny-collapse', {'clean': ['0', '0', '16', '16'], 'sar': '1', 'rotation': 0,
     'monitor': [16, 16], 'fit': 'contain',
     'marks': [{'id': 1, 'box': ['7.2', '7.2', '8.1', '8.1']},
               {'id': 2, 'box': ['0', '0', '16', '16']}]}),
    ('rot270-full', {'clean': ['0', '0', '100', '60'], 'sar': '1', 'rotation': 270,
     'monitor': [60, 100], 'fit': 'contain',
     'marks': [{'id': 1, 'box': ['2', '2', '58', '98']}]}),
    ('rot180-frac', {'clean': ['1/2', '1/2', '95/2', '63/2'], 'sar': '4/3', 'rotation': 180,
     'monitor': [200, 100], 'fit': 'cover',
     'marks': [{'id': 7, 'box': ['10', '10', '40', '30']},
               {'id': 8, 'box': ['150', '80', '190', '99']}]}),
]
for name, cfg in edge_cases:
    exp, det, pipe = evaluate(cfg)
    cases.append({'name': name, 'config': cfg, 'expected': exp, 'details': det, 'pipe': pipe})

# 4) 自适应案例：先算 D，再把角标随机放在 D 内部（保证交区非空）
def analyze_pipe(cfg):
    clean = rect(cfg['clean']); sar = q(cfg['sar']); theta = int(cfg['rotation'])
    Mw, Mh = (F(x) for x in cfg['monitor'])
    Lc, Tc, Rc, Bc = clean
    Wc, Hc = Rc - Lc, Bc - Tc
    Wa, Ha = Wc * sar, Hc
    _, invrot, Wp, Hp = rot_cw_map(theta, Wa, Ha)
    k = min(Mw / Wp, Mh / Hp) if cfg['fit'] == 'contain' else max(Mw / Wp, Mh / Hp)
    sw, sh = Wp * k, Hp * k
    ox, oy = (Mw - sw) / 2, (Mh - sh) / 2
    Fc = (ox, oy, ox + sw, oy + sh)
    D = intersect(Fc, (F(0), F(0), Mw, Mh))
    return D, k, ox, oy, invrot, Lc, Tc, sar

for i in range(80):
    Wm = rng.choice([64, 96, 128, 192])
    Hm = rng.choice([48, 64, 96, 128])
    L = F(rng.randint(0, 4), 2); T = F(rng.randint(0, 4), 2)
    R = F(Wm - rng.randint(0, 4), 2); B = F(Hm - rng.randint(0, 4), 2)
    sar = rng.choice(['1', '4/3', '3/2', '2'])
    theta = rng.choice([0, 90, 180, 270])
    Mw, Mh = rng.choice([128, 160, 192]), rng.choice([96, 112, 128])
    fit = rng.choice(['contain', 'cover'])
    cfg = {'clean': [frac_str(L), frac_str(T), frac_str(R), frac_str(B)],
           'sar': sar, 'rotation': theta, 'monitor': [Mw, Mh], 'fit': fit, 'marks': []}
    D, k, ox, oy, invrot, Lc, Tc, sarv = analyze_pipe(cfg)
    if D is None:
        continue
    dl, dt, dr, db = D
    dw, dh = dr - dl, db - dt
    marks = []
    for mid in range(1, rng.randint(1, 6) + 1):
        w = F(rng.choice([2, 4, 6, 8, 12, 20]))
        h = F(rng.choice([2, 4, 6, 8, 12, 20]))
        if w >= dw or h >= dh:
            continue
        l = dl + F(rng.randint(0, int(float(dw - w) * 2)), 2)
        t = dt + F(rng.randint(0, int(float(dh - h) * 2)), 2)
        marks.append({'id': mid, 'box': [frac_str(l), frac_str(t), frac_str(l + w), frac_str(t + h)]})
    if not marks:
        continue
    cfg['marks'] = marks
    exp, det, pipe = evaluate(cfg)
    cases.append({'name': f'inside-{i:03d}-{theta}-{fit}', 'config': cfg,
                  'expected': exp, 'details': det, 'pipe': pipe})

with open(OUT, 'w', encoding='utf-8') as f:
    json.dump({'seed': 20261208, 'count': len(cases), 'cases': cases}, f, ensure_ascii=False, indent=1)
nulls = sum(1 for c in cases for v in c['expected'].values() if v is None)
valid = sum(1 for c in cases for v in c['expected'].values() if v is not None)
print(f'wrote {OUT}: {len(cases)} cases, {valid} valid / {nulls} null marks')
