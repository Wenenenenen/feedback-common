#!/usr/bin/env python3
# gen_cases.py — 生成随机测试场景（移动三角形簇 + 随机射线），用于交叉验证与性能压测。
# 用法: python3 -I gen_cases.py <seed> <n_prims> <n_frames> <n_rays> <out.json>
import json
import random
import sys


def main():
    seed, n, nf, nr, out = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
    rng = random.Random(seed)
    n_clusters = max(2, n // 16)
    centers = [[rng.uniform(-20, 20) for _ in range(3)] for _ in range(n_clusters)]
    velocities = [[rng.uniform(-2, 2) for _ in range(3)] for _ in range(n_clusters)]

    base = []
    for i in range(n):
        c = centers[i % n_clusters]
        size = rng.uniform(0.2, 1.5)
        p = [c[a] + rng.uniform(-1, 1) for a in range(3)]
        tri = []
        for _ in range(3):
            tri.append([p[a] + rng.uniform(-size, size) for a in range(3)])
        base.append({'id': i, 'v0': tri[0], 'v1': tri[1], 'v2': tri[2], 'c': i % n_clusters})

    frames = []
    for f in range(nf):
        prims = []
        for p in base:
            v = velocities[p['c']]
            off = [v[a] * f for a in range(3)]
            prims.append({
                'id': p['id'],
                'v0': [p['v0'][a] + off[a] for a in range(3)],
                'v1': [p['v1'][a] + off[a] for a in range(3)],
                'v2': [p['v2'][a] + off[a] for a in range(3)],
            })
        frames.append({'primitives': prims})

    rays = []
    for i in range(nr):
        o = [rng.uniform(-30, 30) for _ in range(3)]
        d = [rng.uniform(-1, 1) for _ in range(3)]
        if rng.random() < 0.3:
            d[rng.randrange(3)] = 0.0  # 偶发零分量，覆盖 slab 分支
        rays.append({'id': i, 'origin': o, 'dir': d,
                     'tmin': 0.001, 'tmax': rng.uniform(50, 200)})

    case = {
        'sah': {'c_trav': 1.0, 'c_isect': 1.5, 'max_leaf': 4, 'num_bins': 16},
        'budget': 64,
        'frames': frames,
        'rays': rays,
    }
    with open(out, 'w') as fp:
        json.dump(case, fp)
    print('wrote', out)


if __name__ == '__main__':
    main()
