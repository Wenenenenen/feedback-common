# -*- coding: utf-8 -*-
"""生成 JS/Python 对等测试与端到端测试所需的夹具（写到 /tmp）。

用法（隔离模式，显式给出 numpy 与参考实现路径）：
  PYTHONPATH=<site-packages>:ref python3 -s ref/make_fixtures.py
"""
import json
import os
import random
import sys

sys.path.insert(0, os.path.dirname(__file__))
import hemisphere_ref as hr  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    random.seed(123)
    cases = []
    for ci, (nt, nq) in enumerate([(1, 2), (5, 3), (32, 8), (128, 64)]):
        tris = []
        for i in range(nt):
            c = [random.gauss(0, 8) for _ in range(3)]
            vs = [[c[k] + random.gauss(0, 1.0) for k in range(3)] for _ in range(3)]
            tris.append({"id": i + 1, "v": vs})
        probes = []
        for j in range(nq):
            p = [random.gauss(0, 1.5) for _ in range(3)]
            nrm = hr.normalize([random.gauss(0, 1) for _ in range(3)])
            probes.append({"id": f"c{ci}q{j}", "p": p, "normal": list(nrm)})
        expected = []
        for pr in probes:
            ratio, integ, bent, om, _ = hr.compute_probe(pr["p"], pr["normal"], tris)
            expected.append({
                "probeId": pr["id"], "ratio": ratio, "integ": list(integ),
                "bent": None if bent is None else list(bent), "omega": om,
            })
        cases.append({"triangles": tris, "probes": probes, "expected": expected})

    with open(os.path.join(ROOT, "samples", "hemisphere-visibility.json")) as f:
        sample = json.load(f)
    ray_cases = []
    for d in ([0, 0, 1], [1, 0, 0.3]):
        for pr in sample["probes"]:
            h = hr.ray_hit(sample["triangles"], pr["p"], d)
            ray_cases.append({
                "triangles": sample["triangles"], "p": pr["p"], "d": d,
                "expect": h,
            })
    with open("/tmp/cross_cases.json", "w") as f:
        json.dump({"cases": cases, "sample": sample, "rays": ray_cases}, f)

    # 满额夹具 + 期望值
    random.seed(2026)
    tris, probes = [], []
    for i in range(128):
        c = [random.gauss(0, 8) for _ in range(3)]
        tris.append({"id": i + 1, "v": [[c[k] + random.gauss(0, 1.1) for k in range(3)]
                                        for _ in range(3)]})
    expected = []
    for j in range(64):
        p = [random.gauss(0, 1.5) for _ in range(3)]
        nrm = list(hr.normalize([random.gauss(0, 1) for _ in range(3)]))
        probes.append({"id": f"q{j}", "p": p, "normal": nrm})
    for pr in probes:
        ratio, integ, bent, om, _ = hr.compute_probe(pr["p"], pr["normal"], tris)
        expected.append({"id": pr["id"], "ratio": ratio, "integ": list(integ),
                         "bent": None if bent is None else list(bent), "omega": om})
    with open("/tmp/full_scene.json", "w") as f:
        json.dump({"triangles": tris, "probes": probes, "expected": expected}, f)

    # 无方向夹具：极大片把可见积分向量压到 1e-8 以下
    m = 1e9
    covered_tris = [
        {"id": 1, "v": [[-m, -m, 1], [m, -m, 1], [m, m, 1]]},
        {"id": 2, "v": [[-m, -m, 1], [m, m, 1], [-m, m, 1]]},
    ]
    with open("/tmp/covered.json", "w") as f:
        json.dump({"triangles": covered_tris,
                   "probes": [{"id": "near", "p": [0, 0, 0], "normal": [0, 0, 1]}]}, f)
    print("夹具已写入 /tmp/cross_cases.json /tmp/full_scene.json /tmp/covered.json")


if __name__ == "__main__":
    main()
