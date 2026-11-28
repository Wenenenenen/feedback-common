# -*- coding: utf-8 -*-
"""参考实现验证：解析特例 + 独立蒙特卡洛积分交叉核对。"""
import json
import math
import sys
import numpy as np

sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/hemisphere-visibility-proof/ref")
import hemisphere_ref as hr  # noqa: E402

T = lambda a: (float(a[0]), float(a[1]), float(a[2]))


def fib_sphere(n, rng):
    """全空间 fibonacci 方向 + 随机抖动。"""
    dirs = np.empty((n, 3))
    golden = math.pi * (3 - math.sqrt(5))
    off = rng.random(n)
    idx = np.arange(n)
    z = 1 - 2 * (idx + 0.5 + (off - 0.5)) / n
    r = np.sqrt(np.maximum(0, 1 - z * z))
    phi = golden * idx
    dirs[:, 0] = np.cos(phi) * r
    dirs[:, 1] = np.sin(phi) * r
    dirs[:, 2] = z
    return dirs


def mc_visible(p, normal, triangles, n=60000, seed=0):
    """独立实现：全空间 fibonacci 采样，前半球中未被任何片命中的方向。"""
    rng = np.random.default_rng(seed)
    dirs = fib_sphere(n, rng)
    nrm = hr.normalize(T(normal))
    front = dirs[dirs @ np.array(nrm) > 0]
    acc = np.zeros(3)
    m = 0
    for d in front:
        if hr.ray_hit(triangles, T(p), T(d)) is None:
            acc += d
            m += 1
    omega = 4 * math.pi * m / n
    vec = (4 * math.pi / n) * acc
    return omega, vec, m


def check(name, cond, detail=""):
    print(f"[{'PASS' if cond else 'FAIL'}] {name} {detail}")
    return cond


def close(a, b, tol):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


def main():
    ok = True

    # --- 1. 八分球解析特例 ---
    octant = hr.orient_ccw([(1.0, 0, 0), (0, 1.0, 0), (0, 0, 1.0)])
    a = hr.spherical_area(octant)
    iv = hr.vector_integral(octant)
    ok &= check("八分球立体角=π/2", abs(a - math.pi / 2) < 1e-12, f"got {a}")
    ok &= check(
        "八分球向量积分=(π/4)e_xyz",
        close(iv, (math.pi / 4,) * 3, 1e-12), f"got {iv}",
    )

    # --- 2. 北极球冠解析特例（多段多边形近似）---
    alpha = 0.6
    e1, e2, ez = hr.frame_from_z((0, 0, 1.0))

    def make_cap(k):
        c = [
            hr.vadd(hr.vscale(ez, math.cos(alpha)),
                    hr.vscale(hr.vadd(hr.vscale(e1, math.cos(2 * math.pi * i / k)),
                                      hr.vscale(e2, math.sin(2 * math.pi * i / k))),
                              math.sin(alpha)))
            for i in range(k)
        ]
        return hr.orient_ccw(c)

    cap = make_cap(256)
    a = hr.spherical_area(cap)
    iv = hr.vector_integral(cap)
    expect_a = 2 * math.pi * (1 - math.cos(alpha))
    expect_vz = math.pi * math.sin(alpha) ** 2
    ok &= check("球冠立体角=2π(1-cosα)", abs(a - expect_a) < 2e-4,
                f"got {a} expect {expect_a}")
    ok &= check(
        "球冠向量积分=π sin²α e_z",
        abs(iv[2] - expect_vz) < 2e-4 and abs(iv[0]) < 1e-10 and abs(iv[1]) < 1e-10,
        f"got {iv}",
    )
    cap_hi = make_cap(2048)
    ok &= check(
        "球冠随细分收敛",
        abs(hr.spherical_area(cap_hi) - expect_a) < 5e-6,
        f"hi-res err={abs(hr.spherical_area(cap_hi) - expect_a):.2e}",
    )

    # --- 3. 示例场景 ---
    with open(
        "/home/wendy/jianzhi/feedback-tasks/hemisphere-visibility-proof/samples/hemisphere-visibility.json"
    ) as f:
        data = json.load(f)
    tris = data["triangles"]
    for pr in data["probes"]:
        ratio, integ, bent, omega, _ = hr.compute_probe(pr["p"], pr["normal"], tris)
        om_mc, vec_mc, _ = mc_visible(pr["p"], pr["normal"], tris, seed=7)
        ok &= check(f"样例测点{pr['id']} 立体角 vs MC", abs(omega - om_mc) < 0.05,
                    f"analytic={omega:.5f} mc={om_mc:.5f}")
        ok &= check(f"样例测点{pr['id']} 向量积分 vs MC",
                    hr.vnorm(hr.vsub(integ, T(vec_mc))) < 0.08,
                    f"analytic={integ} mc={T(vec_mc)}")
        if pr["id"] == "down":
            ok &= check("down 无遮挡比例=1", abs(ratio - 1) < 1e-12)
            ok &= check("down 弯曲法线=-z", close(bent, (0, 0, -1), 1e-12),
                        f"got {bent}")

    # --- 4. 重叠双片：并集不得重复计数 ---
    tris2 = [
        {"id": 1, "v": [[-1, -1, 3], [1, -1, 3], [0, 1, 3]]},
        {"id": 2, "v": [[-1, -1, 3.0001], [1, -1, 3.0001], [0, 1, 3.0001]]},
    ]
    ratio, integ, bent, omega, _ = hr.compute_probe((0, 0, 0), (0, 0, 1), tris2)
    _, _, _, omega1, _ = hr.compute_probe((0, 0, 0), (0, 0, 1), tris2[:1])
    ok &= check("重叠双片并集≈单片", abs(omega - omega1) < 1e-9,
                f"union={omega:.8f} single={omega1:.8f}")
    om_mc, vec_mc, _ = mc_visible((0, 0, 0), (0, 0, 1), tris2, seed=11)
    ok &= check("重叠双片 立体角 vs MC", abs(omega - om_mc) < 0.05)
    ok &= check("重叠双片 向量积分 vs MC",
                hr.vnorm(hr.vsub(integ, T(vec_mc))) < 0.08)

    # --- 5. 共面掠过不计 ---
    tris3 = [{"id": 1, "v": [[1, -1, 0], [1, 1, 0], [2, 0, 0]]}]
    ok &= check("共面片 project 返回 None",
                hr.project_triangle((0, 0, 0), tris3[0]["v"]) is None)
    tris3b = [{"id": 1, "v": [[0, 1, 1], [0, -1, 1], [0, 0, 2]]}]
    ok &= check("y-z 平面共面片返回 None",
                hr.project_triangle((0, 0, 0), tris3b[0]["v"]) is None)
    hit2 = hr.ray_hit(tris3b, (0, 0, 0), (1, 0, 0))
    ok &= check("平行掠过不命中", hit2 is None, f"got {hit2}")

    # --- 6. 同距取编号最小 ---
    tris5 = [
        {"id": 3, "v": [[-1, -1, 4], [1, -1, 4], [0, 1, 4]]},
        {"id": 1, "v": [[-1, -1, 4], [1, -1, 4], [0, 1, 4]]},
    ]
    h = hr.ray_hit(tris5, (0, 0, 0), (0, 0, 1))
    ok &= check("同距取最小 id", h is not None and h["triangle_id"] == 1,
                f"got {h}")

    # --- 7. 随机场景 vs MC ---
    rng = np.random.default_rng(42)

    def rand_tri(rng):
        c = rng.normal(size=3) * 3
        return [list(map(float, c + rng.normal(size=3) * 1.5)) for _ in range(3)]

    max_om_err = 0.0
    max_vec_err = 0.0
    for case in range(12):
        nt = int(rng.integers(1, 14))
        tris_r = [{"id": i + 1, "v": rand_tri(rng)} for i in range(nt)]
        p = T(rng.normal(size=3) * 0.5)
        nrm = hr.normalize(T(rng.normal(size=3)))
        ratio, integ, bent, omega, _ = hr.compute_probe(p, nrm, tris_r)
        om_mc, vec_mc, m = mc_visible(p, nrm, tris_r, n=60000, seed=100 + case)
        e_om = abs(omega - om_mc)
        e_vec = hr.vnorm(hr.vsub(integ, T(vec_mc)))
        max_om_err = max(max_om_err, e_om)
        max_vec_err = max(max_vec_err, e_vec)
        cond = e_om < 0.05 and e_vec < 0.08 and -1e-9 <= ratio <= 1 + 1e-9
        ok &= check(f"随机场景{case} (n={nt})", cond,
                    f"Ω err={e_om:.4f} vec err={e_vec:.4f} 可见采样={m}")
    print(f"随机场景最大 Ω 误差={max_om_err:.5f}, 最大向量误差={max_vec_err:.5f}")

    # --- 8. 无方向阈值 ---
    ok &= check("长度<1e-8 判无方向", hr.vnorm((1e-10, 0, 0)) < 1e-8)

    print("\n" + ("全部通过" if ok else "存在失败项"))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
