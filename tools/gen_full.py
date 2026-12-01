#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成满额性能/校验数据：1200 帧 × 48 骨，带层级旋转与累积误差场景。"""
import json
import math
import random
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/kfrtest/full.json"
N, B = 1200, 48
rng = random.Random(424242)

# 骨架：0 根；0..15 为脊柱链；其余为四肢/道具分支，父编号均小于子编号
parents = [-1]
for b in range(1, B):
    if b <= 15:
        parents.append(b - 1)            # 脊柱链
    elif b <= 30:
        parents.append(rng.choice([2, 4, 6, 8, 10, 12, 14]))  # 上肢分支
    elif b <= 45:
        parents.append(rng.choice([3, 5, 7, 9, 11, 13, 15]))  # 下肢分支
    else:
        parents.append(rng.choice([28, 29, 30, 44, 45]))      # 末端道具/手指

# 每骨一条平滑运动曲线：低频正弦 + 随机游走 + 台阶
phase = [rng.uniform(0, 6.28) for _ in range(B)]
freq = [rng.uniform(0.004, 0.02) for _ in range(B)]
amp_x = [rng.randint(200, 9000) for _ in range(B)]
amp_y = [rng.randint(200, 9000) for _ in range(B)]
walk_x = [0] * B
walk_y = [0] * B

# 旋转：部分骨周期性四分之一转，其余缓慢变化
period = [rng.choice([24, 40, 60, 90, 120, 240]) for _ in range(B)]
frames = []
for t in range(N):
    fr = []
    for b in range(B):
        walk_x[b] = max(-20000, min(20000, walk_x[b] + rng.randint(-120, 120)))
        walk_y[b] = max(-20000, min(20000, walk_y[b] + rng.randint(-120, 120)))
        x = int(amp_x[b] * math.sin(t * freq[b] + phase[b]) + walk_x[b]
                + 3000 * math.sin(t * 0.0011 + b))
        y = int(amp_y[b] * math.cos(t * freq[b] * 0.8 + phase[b] * 1.3) + walk_y[b]
                + 2500 * math.cos(t * 0.0009 + b * 2))
        x = max(-1_000_000, min(1_000_000, x))
        y = max(-1_000_000, min(1_000_000, y))
        r = (t // period[b] + b) % 4
        fr.append([x, y, int(r) & 3])
    frames.append(fr)

obj = {
    "说明": "full-size benchmark 1200x48",
    "parents": parents,
    "frames": frames,
    "tolerance": 2,
    "locked": [120, 600, 1199],
}
with open(OUT, "w", encoding="utf-8") as f:
    json.dump(obj, f, ensure_ascii=False)
import os
print(f"wrote {OUT} ({os.path.getsize(OUT)} bytes), N={N} B={B}")
