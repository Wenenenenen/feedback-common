#!/usr/bin/env python3
"""独立暴力预言机：对小模型枚举全部可行档位序列，直接按包内规则计算，
按 (累计加权绝对码差, 累计档位和, 逐帧逐区字典序) 求全局最优。
仅用于与 js/solver.js 的 DP 结果对拍。用法: python3 -I oracle_bruteforce.py model.json
"""
import json
import sys


def code_for(y, B):
    lo = (B + 7) // 8  # ceil(B/8)
    if y < lo:
        return lo
    if y > B:
        return B
    return y


def allowed_states(frame, profiles):
    locks = {int(k): int(v) for k, v in (frame.get("locks") or {}).items()}
    power = int(frame["power"])
    out = []
    for s in range(6 ** 4):
        lv = [(s // 6 ** (3 - z)) % 6 for z in range(4)]
        if sum(lv) > power:
            continue
        if any(z in locks and lv[z] != locks[z] for z in range(4)):
            continue
        out.append(tuple(lv))
    return out


def reachability_first(raw):
    frames = raw["frames"]
    R = {(0, 0, 0, 0)}  # 帧 -1 的起点
    for f, fr in enumerate(frames):
        nxt = set()
        for cur in allowed_states(fr, raw["profiles"]):
            for prev in R:
                if all(abs(cur[z] - prev[z]) <= 1 for z in range(4)):
                    nxt.add(cur)
                    break
        if not nxt:
            return f
        R = nxt
    return None


def brute(raw):
    w, h = int(raw["width"]), int(raw["height"])
    n = w * h
    profiles = raw["profiles"]
    pmap = raw["profile_map"]
    weights = raw["weights"]
    frames = raw["frames"]

    first_bad = reachability_first(raw)
    if first_bad is not None:
        return {"ok": False, "firstFrame": first_bad}

    best = None  # (C, S, lex_flat, levels)
    path = []
    levels_path = []
    cost_cache = {}

    def frame_cost(f, lv):
        key = (f, lv)
        cached = cost_cache.get(key)
        if cached is not None:
            return cached
        fr = frames[f]
        y = fr["y"]
        ccost = 0
        for p in range(n):
            q = profiles[pmap[p]]
            B = sum(q[z] * lv[z] for z in range(4))
            c = code_for(int(y[p]), B)
            ccost += int(weights[p]) * abs(c - int(y[p]))
        cost_cache[key] = ccost
        return ccost

    def dfs(f, prev, C, S):
        nonlocal best
        if f == len(frames):
            lex = tuple(x for lv in levels_path for x in lv)
            key = (C, S, lex)
            if best is None or key < best[0]:
                best = (key, [list(lv) for lv in levels_path])
            return
        for lv in allowed_states(frames[f], profiles):
            if all(abs(lv[z] - prev[z]) <= 1 for z in range(4)):
                addC = frame_cost(f, lv)
                addS = sum(lv)
                levels_path.append(lv)
                dfs(f + 1, lv, C + addC, S + addS)
                levels_path.pop()

    dfs(0, (0, 0, 0, 0), 0, 0)
    (C, S, lex), levels = best
    return {
        "ok": True,
        "firstFrame": None,
        "totalWeightedError": C,
        "totalLevelSum": S,
        "lex": list(lex),
        "levels": levels,
    }


def main():
    if len(sys.argv) != 2:
        print("usage: oracle_bruteforce.py model.json", file=sys.stderr)
        sys.exit(2)
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        raw = json.load(fh)
    result = brute(raw)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
