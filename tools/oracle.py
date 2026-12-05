#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
独立数值预言机：按 samples/shell-scatter.json 内嵌 spec 的字面约定，
用 Python 独立实现分层球壳大气的单次散射四点高斯积分。
不读取、不依赖 src/ 下任何 JS 代码，用于与网页核心对拍（验收限 1e-7）。

用法:
  python3 -I tools/oracle.py samples/shell-scatter.json
  python3 -I tools/oracle.py case.json --sun 0,0,-1 --out export.json --trace trace.json
"""
import argparse
import json
import math
import sys

DEFAULT_NODES = [
    -0.8611363115940526, -0.3399810435848563,
    0.3399810435848563, 0.8611363115940526,
]
DEFAULT_WEIGHTS = [
    0.3478548451374538, 0.6521451548625461,
    0.6521451548625461, 0.3478548451374538,
]
EPS = 1e-12
CUT_TOL = 1e-11


# ---------------------------------------------------------------- 向量
def dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def add(a, b):
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]


def sub(a, b):
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]


def mul(a, s):
    return [a[0] * s, a[1] * s, a[2] * s]


def norm(a):
    return math.sqrt(dot(a, a))


def unit(a):
    n = norm(a)
    if n == 0.0 or not math.isfinite(n):
        raise ValueError("zero/non-finite direction")
    return [x / n for x in a]


# ---------------------------------------------------------------- 几何
def sphere_roots(o, d, r):
    """o + t d 与半径 r 球的实根（升序；d 已单位化）。"""
    b = dot(o, d)
    c = dot(o, o) - r * r
    disc = b * b - c
    if disc < 0.0:
        return []
    sq = math.sqrt(disc)
    return [-b - sq, -b + sq]


def sun_block(p, s, rp):
    """P 沿单位 sun 的前向半线是否穿过行星正长度内部；相切不算。"""
    q = dot(p, s)
    c = dot(p, p) - rp * rp
    disc = q * q - c
    if disc <= 0.0:
        return False, None, None
    sq = math.sqrt(disc)
    u1, u2 = -q - sq, -q + sq
    lo, hi = max(0.0, u1), u2
    return (hi - lo > EPS), (lo, hi), (u1, u2)


def shell_of(r, radii):
    if r <= radii[0]:
        return -2
    if r >= radii[-1]:
        return -1
    for l in range(len(radii) - 1):
        if radii[l] < r <= radii[l + 1]:
            return l
    return -1


def dedupe(values, tol=CUT_TOL):
    out = []
    for x in sorted(values):
        if not out or x - out[-1] > tol:
            out.append(x)
    return out


def shell_lengths_along(o, d, t_start, t_end, radii, n_layers):
    """
    通用：射线 o+t d 在参数区间 [t_start, t_end] 内，按所有球界切段后，
    统计落在每个壳层内的长度。行星内部 / 壳外子段不计入任何层。
    """
    cuts = [t_start, t_end]
    for r in radii:
        for t in sphere_roots(o, d, r):
            if t_start < t < t_end + EPS:
                cuts.append(min(t, t_end))
    cuts = dedupe(cuts)
    lengths = [0.0] * n_layers
    for k in range(len(cuts) - 1):
        a, b = cuts[k], cuts[k + 1]
        if b <= a:
            continue
        mid = add(o, mul(d, 0.5 * (a + b)))
        li = shell_of(norm(mid), radii)
        if li >= 0:
            lengths[li] += b - a
    return lengths


# ---------------------------------------------------------------- 单像素
def analyze(cfg, ray, sun_vec):
    radii = cfg["radii"]
    layers = cfg["layers"]
    n_layers = len(layers)
    rp = radii[0]
    nodes = cfg.get("gaussNodes") if len(cfg.get("gaussNodes", [])) == 4 else DEFAULT_NODES
    weights = cfg.get("gaussWeights") if len(cfg.get("gaussWeights", [])) == 4 else DEFAULT_WEIGHTS

    o = ray[0]
    d = unit(ray[1])
    s = unit(sun_vec)

    trace = {"origin": o, "dir": d, "sun": s, "tEnd": None,
             "occludedByPlanet": False, "segments": [], "rgb": [0.0, 0.0, 0.0]}

    cam_roots = [[t for t in sphere_roots(o, d, r) if t >= 0.0] for r in radii]

    # 行星截断
    occluded = False
    t_end = None
    pr = cam_roots[0]
    if len(pr) == 2 and pr[1] - pr[0] > EPS and pr[1] > 0.0:
        t_enter = pr[0] if pr[0] > 0.0 else 0.0
        if pr[1] - t_enter > EPS and pr[1] > 0.0:
            occluded = True
            t_end = t_enter if t_enter > 0.0 else pr[1]
    trace["occludedByPlanet"] = occluded

    if not occluded:
        outer = cam_roots[-1]
        if not outer:
            return trace
        t_end = max(outer)
    trace["tEnd"] = t_end

    # 阴影圆柱界
    dp = sub(d, mul(s, dot(d, s)))
    op = sub(o, mul(s, dot(o, s)))
    a_cyl, b_cyl, c_cyl = dot(dp, dp), dot(op, dp), dot(op, op) - rp * rp
    shadow_cuts = []
    if a_cyl > 1e-18:
        disc = b_cyl * b_cyl - a_cyl * c_cyl
        if disc >= -1e-10:
            sq = math.sqrt(max(0.0, disc))
            for t in ((-b_cyl - sq) / a_cyl, (-b_cyl + sq) / a_cyl):
                if 0.0 < t < t_end:
                    shadow_cuts.append(t)

    cuts = [0.0, t_end]
    for roots in cam_roots:
        for t in roots:
            if 0.0 < t < t_end + EPS:
                cuts.append(min(t, t_end))
    cuts.extend(shadow_cuts)
    cuts = dedupe(cuts)
    cuts = [c for c in cuts if c <= t_end + EPS]
    if abs(cuts[-1] - t_end) > CUT_TOL:
        cuts.append(t_end)
    else:
        cuts[-1] = t_end

    # 区间分类 + 同层同状态合并
    raw = []
    for k in range(len(cuts) - 1):
        t0, t1 = cuts[k], cuts[k + 1]
        length = t1 - t0
        if length <= EPS:
            continue
        tm = 0.5 * (t0 + t1)
        pm = add(o, mul(d, tm))
        li = shell_of(norm(pm), radii)
        blocked, _, _ = sun_block(pm, s, rp)
        kind = "outside" if li < 0 else ("shadow" if blocked else "lit")
        raw.append({"t0": t0, "t1": t1, "length": length, "tm": tm,
                    "layer": li, "kind": kind, "rMid": norm(pm)})

    parts = []
    for iv in raw:
        if parts and parts[-1]["layer"] == iv["layer"] and parts[-1]["kind"] == iv["kind"]:
            p = parts[-1]
            p["t1"] = iv["t1"]
            p["length"] = p["t1"] - p["t0"]
            p["tm"] = 0.5 * (p["t0"] + p["t1"])
            p["rMid"] = norm(add(o, mul(d, p["tm"])))
        else:
            parts.append(dict(iv))

    def los_lengths_to(t_node):
        lengths = [0.0] * n_layers
        for it in parts:
            a = max(it["t0"], 0.0)
            b = min(it["t1"], t_node)
            if b > a and it["layer"] >= 0:
                lengths[it["layer"]] += b - a
        return lengths

    def los_tau_at(t_node):
        ls = los_lengths_to(t_node)
        return sum(layers[l][0] * ls[l] for l in range(n_layers))

    for iv in parts:
        seg = {
            "index": len(trace["segments"]),
            "t0": iv["t0"], "t1": iv["t1"], "length": iv["length"],
            "layer": iv["layer"], "radiusMid": iv["rMid"], "kind": iv["kind"],
            "rgb": [0.0, 0.0, 0.0],
            "tauLOSStart": los_tau_at(iv["t0"]),
            "tauLOSEnd": los_tau_at(iv["t1"]),
            "nodes": [],
        }
        if iv["layer"] >= 0:
            half = 0.5 * iv["length"]
            for gi in range(4):
                g, w = nodes[gi], weights[gi]
                wmap = w * half
                t_node = iv["tm"] + half * g
                p_node = add(o, mul(d, t_node))

                los_len = los_lengths_to(t_node)
                los_by = [layers[l][0] * los_len[l] for l in range(n_layers)]
                tau_los = sum(los_by)

                t_out = _sun_exit(p_node, s, radii)
                if t_out is None:
                    sun_len = [0.0] * n_layers
                else:
                    sun_len = shell_lengths_along(p_node, s, 0.0, t_out, radii, n_layers)
                sun_by = [layers[l][0] * sun_len[l] for l in range(n_layers)]
                tau_sun = sum(sun_by)

                blocked_node, chord, _ = sun_block(p_node, s, rp)
                atten = math.exp(-(tau_los + tau_sun))
                contrib = [0.0, 0.0, 0.0]
                if iv["kind"] == "lit":
                    src = layers[iv["layer"]]
                    for ch in range(3):
                        contrib[ch] = src[ch + 1] * atten * wmap
                        seg["rgb"][ch] += contrib[ch]
                        trace["rgb"][ch] += contrib[ch]

                seg["nodes"].append({
                    "gIndex": gi, "gaussNode": g, "weight": w, "weightMapped": wmap,
                    "t": t_node, "pos": p_node,
                    "layer": shell_of(norm(p_node), radii),
                    "tauLOS": tau_los, "tauSun": tau_sun,
                    "tauLOSByLayer": los_by, "tauSunByLayer": sun_by,
                    "losLengths": los_len, "sunLengths": sun_len,
                    "sunExit": t_out,
                    "planetChord": [chord[0], chord[1]] if chord else None,
                    "blocked": blocked_node,
                    "attenuation": atten, "contribution": contrib,
                })
        trace["segments"].append(seg)

    return trace


def _sun_exit(p, s, radii):
    """P 沿单位 s 到最外壳外的唯一正出口参数；P 不在壳内/无交时 None。"""
    rm = radii[-1]
    q = dot(p, s)
    disc = q * q - (dot(p, p) - rm * rm)
    if disc <= 0.0:
        return None
    return -q + math.sqrt(disc)


def render(cfg, sun_override=None):
    w, h = cfg["width"], cfg["height"]
    if not (1 <= w <= 160 and 1 <= h <= 96):
        raise ValueError(f"image size out of range: {w}x{h}")
    rays = cfg["rays"]
    if len(rays) != w * h:
        raise ValueError(f"rays {len(rays)} != width*height {w * h}")
    sun = sun_override if sun_override is not None else cfg["sun"]
    rgb, traces = [], []
    for ray in rays:
        tr = analyze(cfg, ray, sun)
        rgb.append([tr["rgb"][0], tr["rgb"][1], tr["rgb"][2]])
        traces.append(tr)
    return {"width": w, "height": h, "rgb": rgb}, traces


def parse_vec(text):
    return [float(x) for x in text.split(",")]


def main(argv=None):
    ap = argparse.ArgumentParser(description="shell-scatter 独立预言机")
    ap.add_argument("input")
    ap.add_argument("--sun", default=None, help="x,y,z（任意长度，内部归一化）")
    ap.add_argument("--out", default=None)
    ap.add_argument("--trace", default=None)
    args = ap.parse_args(argv)

    with open(args.input, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    sun = parse_vec(args.sun) if args.sun else None
    export, traces = render(cfg, sun)

    text = json.dumps(export, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    if args.trace:
        with open(args.trace, "w", encoding="utf-8") as f:
            json.dump({"export": export, "traces": traces}, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
