# 独立 Python 参考实现（与 src/engine.js 逐像素比对用；仅标准库）
# 用法： python3 -I tools/ref_engine.py <case.json> [--dump out.json]
# 规范与 samples/ink-trap-cases.zip 内 spec.md 一致。
import json, base64, sys, math

DEFAULT_PARAMS = dict(
    trap_width=2, paper_threshold=15, color_diff_threshold=25, step_ratio=1.25,
    centerline_threshold=0.1, trap_tint=1.0, tac_limit=765, misreg_radius=2, gap_threshold=15,
)
EPS = 1e-12


def decode_plate(p, n):
    if isinstance(p, dict):
        raw = base64.b64decode(p["data"])
        return list(raw[:n]) + [0] * max(0, n - len(raw))
    return list(p)


def run(raw):
    W, H = raw["width"], raw["height"]
    inks = raw["inks"]
    C = len(inks)
    P = dict(DEFAULT_PARAMS); P.update(raw.get("params") or {})
    Wt = P["trap_width"]; paper = P["paper_threshold"]; cdt = P["color_diff_threshold"]
    step = P["step_ratio"]; cl = P["centerline_threshold"]; tint = P["trap_tint"]
    tac = P["tac_limit"]; Rm = P["misreg_radius"]; gapT = P["gap_threshold"]
    plates = [decode_plate(p, W * H) for p in raw["plates"]]
    n = W * H

    # 颜色元组 -> colorId
    cid = {}; colorId = [0] * n; tuples = []; first = []
    for i in range(n):
        t = tuple(pl[i] for pl in plates)
        if t not in cid:
            cid[t] = len(tuples); tuples.append(t); first.append(i)
        colorId[i] = cid[t]

    # 4 邻接连通区（同 colorId）
    labels = [-1] * n; regionColor = []; area = [0]
    for s in range(n):
        if labels[s] != -1:
            continue
        rid = len(regionColor); regionColor.append(colorId[s]); area.append(0)
        labels[s] = rid; stack = [s]
        while stack:
            p = stack.pop(); area[rid] += 1
            x = p % W
            if x > 0:
                q = p - 1
                if labels[q] == -1 and colorId[q] == colorId[s]: labels[q] = rid; stack.append(q)
            if x + 1 < W:
                q = p + 1
                if labels[q] == -1 and colorId[q] == colorId[s]: labels[q] = rid; stack.append(q)
            if p >= W:
                q = p - W
                if labels[q] == -1 and colorId[q] == colorId[s]: labels[q] = rid; stack.append(q)
            if p + W < n:
                q = p + W
                if labels[q] == -1 and colorId[q] == colorId[s]: labels[q] = rid; stack.append(q)
    R = len(regionColor)
    area.pop(0)

    rsum = [0] * R; rnd = [0.0] * R; rop = [0] * R
    for r in range(R):
        px = first[regionColor[r]]
        s = 0; nd = 0.0; op = 0
        for c in range(C):
            v = plates[c][px]; s += v; nd += v / 255.0 * inks[c]["nd"]
            if inks[c]["opaque"] and v >= cdt: op = 1
        rsum[r] = s; rnd[r] = nd; rop[r] = op
    ispaper = [s < paper for s in rsum]

    # 邻接对
    pairs = set()
    for y in range(H):
        for x in range(W):
            i = y * W + x
            if x + 1 < W:
                a, b = labels[i], labels[i + 1]
                if a != b: pairs.add((min(a, b), max(a, b)))
            if y + 1 < H:
                a, b = labels[i], labels[i + W]
                if a != b: pairs.add((min(a, b), max(a, b)))

    exp = {}; decs = []
    for (a, b) in sorted(pairs):
        if ispaper[a] or ispaper[b]: continue
        pa = first[regionColor[a]]; pb = first[regionColor[b]]
        diff = max(abs(plates[c][pa] - plates[c][pb]) for c in range(C))
        if diff < cdt: continue
        if rop[a] != rop[b]:
            src, dst = (b, a) if rop[a] else (a, b)
            exps = [(src, dst, Wt)]; kind = "opaque"
        else:
            ndA, ndB = rnd[a], rnd[b]
            if abs(ndA - ndB) <= cl + EPS:
                if ndA > ndB + EPS: hi, lo = a, b
                elif ndB > ndA + EPS: hi, lo = b, a
                else: hi, lo = max(a, b), min(a, b)
                rc = math.ceil(Wt / 2); rf = math.floor(Wt / 2)
                exps = []
                if rc >= 1: exps.append((lo, hi, rc))
                if rf >= 1: exps.append((hi, lo, rf))
                kind = "centerline"
            else:
                Lr = a if ndA < ndB else b
                Hr = b if ndA < ndB else a
                if rnd[Hr] / max(rnd[Lr], 0.001) >= step:
                    exps = [(Lr, Hr, Wt)]; kind = "step"
                else:
                    continue
        exp[(a, b)] = exps; decs.append((a, b, kind, exps))

    cand = {ci: [max(0, min(255, int(t[c] * tint + 0.5))) for c in range(C)] for ci, t in enumerate(tuples)}
    trap = [[0] * n for _ in range(C)]
    for y in range(H):
        for x in range(W):
            i = y * W + x; a = labels[i]
            nbrs = []
            if x + 1 < W: nbrs.append(i + 1)
            if y + 1 < H: nbrs.append(i + W)
            for q in nbrs:
                b = labels[q]
                if a == b: continue
                key = (min(a, b), max(a, b))
                if key not in exp: continue
                for (src, dst, r) in exp[key]:
                    sp = i if a == src else (q if b == src else None)
                    if sp is None: continue
                    sx, sy = sp % W, sp // W
                    for dy in range(-r, r + 1):
                        for dx in range(-r, r + 1):
                            if dx * dx + dy * dy > r * r: continue
                            xx, yy = sx + dx, sy + dy
                            if not (0 <= xx < W and 0 <= yy < H): continue
                            qq = yy * W + xx
                            if labels[qq] != dst: continue
                            cvec = cand[regionColor[src]]
                            for c in range(C):
                                if cvec[c] > trap[c][qq]: trap[c][qq] = cvec[c]

    # TAC 保底 + 分离原墨/增量
    out = [[0] * n for _ in range(C)]; delta = [[0] * n for _ in range(C)]
    for i in range(n):
        so = sum(plates[c][i] for c in range(C))
        ds = [max(0, trap[c][i] - plates[c][i]) for c in range(C)]
        sd = sum(ds)
        if sd == 0:
            for c in range(C): out[c][i] = plates[c][i]
            continue
        if so >= tac:
            for c in range(C): out[c][i] = plates[c][i]
            continue
        if so + sd <= tac:
            for c in range(C): out[c][i] = plates[c][i] + ds[c]; delta[c][i] = ds[c]
            continue
        budget = tac - so; scale = budget / sd
        tr = [int(math.floor(ds[c] * scale)) for c in range(C)]
        rem = budget - sum(tr)
        fr = sorted(((ds[c] * scale - tr[c], c) for c in range(C) if ds[c] > 0), key=lambda t: (-t[0], t[1]))
        for k in range(rem): tr[fr[k % len(fr)][1]] += 1
        for c in range(C): out[c][i] = plates[c][i] + tr[c]; delta[c][i] = tr[c]

    # 安全内区独立偏移最坏漏白
    origsum = [sum(plates[c][i] for c in range(C)) for i in range(n)]
    gaps = []; heat = [65535] * n
    if Rm == 0:
        for y in range(H):
            for x in range(W):
                i = y * W + x
                if origsum[i] < paper: continue
                total = sum(out[c][i] for c in range(C))
                heat[i] = total
                if total < gapT: gaps.append((x, y, total, tuple([(0, 0)] * C)))
    else:
        for y in range(Rm, H - Rm):
            for x in range(Rm, W - Rm):
                i = y * W + x
                if origsum[i] < paper: continue
                total = 0; offs = []
                for c in range(C):
                    best = None; bo = (0, 0)
                    for dx in range(-Rm, Rm + 1):
                        for dy in range(-Rm, Rm + 1):
                            v = out[c][(y - dy) * W + (x - dx)]
                            if best is None or v < best or (v == best and (dx < bo[0] or (dx == bo[0] and dy < bo[1]))) or v == best and bo == (0,0) and best is None:
                                best = v; bo = (dx, dy)
                    total += best; offs.append(bo)
                heat[i] = total
                if total < gapT: gaps.append((x, y, total, tuple(offs)))
    return dict(W=W, H=H, C=C, labels=labels, R=R, out=out, delta=delta, gaps=gaps, heat=heat)


def main():
    path = sys.argv[1]
    raw = json.load(open(path))
    r = run(raw)
    print("regions", r["R"], "gaps", len(r["gaps"]))
    if "--dump" in sys.argv:
        k = sys.argv.index("--dump")
        json.dump(dict(width=r["W"], height=r["H"], regions=r["R"], labels=r["labels"],
                       out=r["out"], delta=r["delta"],
                       gaps=[dict(x=g[0], y=g[1], worst_total=g[2], offsets=[list(o) for o in g[3]]) for g in r["gaps"]],
                       heat=r["heat"]), open(sys.argv[k + 1], "w"))


if __name__ == "__main__":
    main()
