#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成交叉验证用例（含边界与随机对抗数据），供 run_js_cases.js 与 kfr_ref.verify 使用。"""
import json
import os
import random
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/kfrtest/cases"
os.makedirs(OUT, exist_ok=True)

rng = random.Random(20261202)


def make_case(cid, N, B, tol, locked, style):
    parents = [-1] + [rng.randrange(0, b) for b in range(1, B)]
    frames = []
    # 每根骨一条随机游走，幅度按风格调整
    for t in range(N):
        fr = []
        for b in range(B):
            if style == "walk":
                # 平滑随机游走，值可能较大
                if t == 0:
                    x = rng.randint(-2000, 2000)
                    y = rng.randint(-2000, 2000)
                else:
                    px, py, _ = frames[t - 1][b]
                    x = max(-1_000_000, min(1_000_000, px + rng.randint(-300, 300)))
                    y = max(-1_000_000, min(1_000_000, py + rng.randint(-300, 300)))
                r = rng.choice([0, 0, 0, 1, 2, 3])
            elif style == "steps":
                # 阶梯/保持型：很多重复，利于压缩
                base_x = (b * 17 + (t // max(1, N // 6)) * (b + 3)) % 200 - 100
                base_y = (b * 31 + (t // max(1, N // 8)) * (b + 7)) % 200 - 100
                x = base_x + rng.randint(-2, 2)
                y = base_y + rng.randint(-2, 2)
                r = (t // max(1, N // 4) + b) % 4
            elif style == "extreme":
                # 大值 + 大跳变，考验 LEB 范围与舍入（严格夹在 ±1_000_000 内）
                x = max(-1_000_000, min(1_000_000, rng.choice([-1_000_000, -999_999, 0, 999_999, 1_000_000]) + rng.randint(-3, 3)))
                y = max(-1_000_000, min(1_000_000, rng.choice([-1_000_000, 0, 1_000_000]) + rng.randint(-3, 3)))
                r = rng.randrange(4)
            else:  # fine：小样例风格（线性 + 台阶）
                x = t * (b + 1) + rng.randint(-1, 1)
                y = (t // 2) * (b + 1) + rng.randint(-1, 1)
                r = (t + b) % 4
            fr.append([int(x), int(y), int(r)])
        frames.append(fr)
    obj = {"说明": f"crosscheck {cid}", "parents": parents, "frames": frames,
           "tolerance": tol, "locked": locked}
    with open(os.path.join(OUT, f"case_{cid:03d}.json"), "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    return obj


cases = []
cid = 0
# 边界用例
for N, B in [(1, 1), (1, 5), (2, 1), (2, 48), (3, 48), (37, 3), (38, 3), (72, 48)]:
    for tol, locked in [(0, []), (1, []), (2, [0, N - 1]), (5, list(range(N)))]:
        cid += 1
        style = rng.choice(["walk", "steps", "fine", "extreme"])
        make_case(cid, N, B, tol, locked, style)
        cases.append(cid)
# 随机中小用例
for _ in range(40):
    cid += 1
    N = rng.randint(2, 90)
    B = rng.randint(1, 12)
    tol = rng.choice([0, 1, 2, 3, 5, 10, 50, 500])
    lock_mode = rng.randrange(4)
    if lock_mode == 0:
        locked = []
    elif lock_mode == 1:
        locked = sorted(rng.sample(range(N), rng.randint(1, min(4, N))))
    elif lock_mode == 2:
        locked = [rng.randrange(N)]
    else:
        locked = list(range(N)) if N <= 20 else sorted(rng.sample(range(N), rng.randint(1, 12)))
    make_case(cid, N, B, tol, locked, rng.choice(["walk", "steps", "fine", "extreme"]))
    cases.append(cid)

with open(os.path.join(OUT, "cases.txt"), "w") as f:
    f.write("\n".join(f"{c:03d}" for c in cases))
print(f"generated {len(cases)} cases in {OUT}")
