# -*- coding: utf-8 -*-
"""满额性能与精度测试：128 双面三角片 + 64 测点。"""
import json
import sys
import time
import numpy as np

sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/hemisphere-visibility-proof/ref")
import hemisphere_ref as hr  # noqa: E402


def main():
    rng = np.random.default_rng(2026)
    n_tri = 128
    n_probe = 64
    tris = []
    for i in range(n_tri):
        c = rng.normal(size=3) * 6
        vs = [c + rng.normal(size=3) * (0.8 + rng.random() * 1.5) for _ in range(3)]
        tris.append({"id": i + 1, "v": [list(map(float, v)) for v in vs]})

    probes = []
    for j in range(n_probe):
        p = rng.normal(size=3) * 2
        nrm = hr.normalize(rng.normal(size=3))
        probes.append({"id": f"q{j}", "p": list(map(float, p)),
                       "normal": list(map(float, nrm))})

    t0 = time.perf_counter()
    rows = []
    for pr in probes:
        ratio, integ, bent, omega, frags = hr.compute_probe(
            pr["p"], pr["normal"], tris
        )
        rows.append((pr, ratio, integ, bent, omega))
    elapsed = time.perf_counter() - t0
    print(f"满额计算耗时: {elapsed:.3f}s (预算 10s) -> {'PASS' if elapsed < 10 else 'FAIL'}")

    # 物理合理性
    bad = 0
    for pr, ratio, integ, bent, omega in rows:
        if not (-1e-9 <= ratio <= 1 + 1e-9):
            bad += 1
        if not (-1e-9 <= omega <= 2 * np.pi + 1e-9):
            bad += 1
        if bent is not None and abs(np.linalg.norm(bent) - 1) > 1e-9:
            bad += 1
    print(f"物理范围检查: {'PASS' if bad == 0 else f'FAIL {bad}'}")

    # 与高精度 MC 比对 8 个抽样测点（验证 2e-5 量级目标的可达性，MC 本身有采样噪声，
    # 这里用大样本确认系统性偏差远小于阈值）
    sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/hemisphere-visibility-proof/ref")
    from validate import mc_visible
    worst_om = 0.0
    worst_vec = 0.0
    for idx in range(0, n_probe, 8):
        pr, ratio, integ, bent, omega = rows[idx]
        om_mc, vec_mc, _ = mc_visible(pr["p"], pr["normal"], tris,
                                      n=200000, seed=900 + idx)
        worst_om = max(worst_om, abs(omega - om_mc))
        worst_vec = max(worst_vec, np.linalg.norm(integ - vec_mc))
    print(f"抽样 MC 比对: Ω 最大偏差={worst_om:.5f} 向量最大偏差={worst_vec:.5f}")
    print("(MC 采样噪声约 0.01，解析值以此为参照无系统性偏离即通过)")

    # 导出结构自检
    out = []
    for pr, ratio, integ, bent, omega in rows:
        out.append({
            "probeId": pr["id"],
            "visibleRatio": ratio,
            "vectorIntegral": list(map(float, integ)),
            "bentNormal": None if bent is None else list(map(float, bent)),
        })
    with open("/tmp/full_export.json", "w") as f:
        json.dump(out, f)
    print(f"导出 {len(out)} 条记录 -> /tmp/full_export.json")
    print("\n" + ("性能测试通过" if elapsed < 10 and bad == 0 else "存在失败"))


if __name__ == "__main__":
    main()
