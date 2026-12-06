#!/usr/bin/env python3
"""
gen_fixtures.py — 生成 Node 交叉验证所需的夹具与 Python 预言机期望输出。

输出：
  tests/fixtures/cases/<name>/{input.pgm,config.json,expected.json,expected.pgm,expected_full.json}
  tests/fixtures/invalid/<name>/{input.pgm,config.json,expect.json}

运行：python3 -I tests/gen_fixtures.py
（只读写本仓库 tests/fixtures 与 samples/ 下的官方样例，不执行任何外部归档代码。）
"""
import json
import os
import random
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import oracle  # noqa: E402

CASES = os.path.join(HERE, "fixtures", "cases")
INVALID = os.path.join(HERE, "fixtures", "invalid")
SAMPLE_PGM = os.path.join(ROOT, "samples", "edges_64x64.pgm")
SAMPLE_CFG = os.path.join(ROOT, "samples", "slices_basic.json")


def write_pgm(path, w, h, pixels):
    with open(path, "wb") as f:
        f.write(oracle.build_pgm(w, h, pixels))


def write_json(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")


def reset_dir(d):
    if os.path.exists(d):
        shutil.rmtree(d)
    os.makedirs(d, exist_ok=True)


def gen_structured(w, h, seed):
    """确定性结构化灰度图：梯度 + 方块 + 斜边缘 + 少量噪声，覆盖 9 种模式。"""
    rng = random.Random(seed)
    px = bytearray(w * h)
    # 预生成若干矩形块
    rects = [(rng.randrange(0, w), rng.randrange(0, h), rng.randrange(4, 24),
              rng.randrange(4, 24), rng.randrange(30, 230)) for _ in range(max(8, w // 16))]
    for y in range(h):
        for x in range(w):
            v = 128 + int(60 * ((x / max(1, w - 1)) - 0.5) * 2) \
                + int(50 * ((y / max(1, h - 1)) - 0.5) * 2)
            # 斜边缘
            if (x + 2 * y + seed) % 97 < 3:
                v += 70
            if (3 * x - y + seed) % 131 < 2:
                v -= 80
            for (rx, ry, rw, rh, rv) in rects:
                if rx <= x < rx + rw and ry <= y < ry + rh:
                    v = rv
                    break
            v += rng.randint(-6, 6)
            px[y * w + x] = max(0, min(255, v))
    return bytes(px)


def make_case(name, w, h, pixels, cfg, locks_auto=None):
    d = os.path.join(CASES, name)
    os.makedirs(d, exist_ok=True)
    write_pgm(os.path.join(d, "input.pgm"), w, h, pixels)
    cfg = dict(cfg)
    cfg.setdefault("locked_modes", {})
    if locks_auto:
        # 用预言机可用性挑选确实满足前提的锁定模式，验证锁定级联
        grid = oracle.build_grid(w, h, cfg["mb_slices"])
        for (bx, by), want in locks_auto:
            a = oracle.avail_flags_at(grid, bx, by)
            choice = want
            if not oracle.mode_available(choice, a):
                choice = 4 if oracle.mode_available(4, a) else (3 if oracle.mode_available(3, a) else 2)
            cfg["locked_modes"][f"{bx},{by}"] = choice
    write_json(os.path.join(d, "config.json"), cfg)
    rep = oracle.run_case_dir(d)
    psnr_txt = "inf" if rep["psnr"] is None else f"{rep['psnr']:.3f}"
    print(f"case {name}: {w}x{h} qp={cfg['qp']} psnr={psnr_txt} "
          f"modes={sorted(set(b['mode'] for b in rep['blocks']))} locks={cfg['locked_modes']}")
    return d


def make_invalid(name, w, h, pixels, cfg, expect):
    d = os.path.join(INVALID, name)
    os.makedirs(d, exist_ok=True)
    write_pgm(os.path.join(d, "input.pgm"), w, h, pixels)
    write_json(os.path.join(d, "config.json"), cfg)
    write_json(os.path.join(d, "expect.json"), expect)
    print(f"invalid {name}: expect {expect.get('code')}")


def main():
    reset_dir(CASES)
    reset_dir(INVALID)

    # 1) 官方样例原样
    d = os.path.join(CASES, "sample64")
    os.makedirs(d, exist_ok=True)
    shutil.copy(SAMPLE_PGM, os.path.join(d, "input.pgm"))
    with open(SAMPLE_CFG, encoding="utf-8") as f:
        cfg0 = json.load(f)
    write_json(os.path.join(d, "config.json"), cfg0)
    oracle.run_case_dir(d)
    print("case sample64: official sample, qp=22 lambda=12")

    # 2) 16x16 无损 qp0 / lambda0
    px16 = gen_structured(16, 16, 11)
    make_case("tiny16_qp0", 16, 16, px16, {"qp": 0, "lambda": 0, "mb_slices": [0]})

    # 3) 32x32 四宏块、Slice 非连续、qp12、含锁定
    px32 = gen_structured(32, 32, 23)
    make_case("case32_slices", 32, 32, px32,
              {"qp": 12, "lambda": 5, "mb_slices": [0, 1, 2, 0]},
              locks_auto=[((2, 1), 4), ((6, 2), 0), ((0, 0), 2)])

    # 4) 64x64 多 Slice 交错 + 多锁定
    px64 = gen_structured(64, 64, 47)
    slices64 = [
        0, 0, 1, 1,
        0, 1, 1, 2,
        2, 2, 1, 1,
        2, 0, 0, 2,
    ]
    make_case("case64_multi", 64, 64, px64,
              {"qp": 27, "lambda": 17, "mb_slices": slices64},
              locks_auto=[((5, 5), 5), ((10, 3), 7), ((12, 12), 8), ((1, 10), 3)])

    # 5) 128x128 八乘八宏块、切片边界丰富
    px128 = gen_structured(128, 128, 83)
    mbw = mbh = 8
    sl128 = []
    for mby in range(mbh):
        for mbx in range(mbw):
            sl128.append((mby // 2 + mbx // 2) % 3)  # 三片交错象限
    make_case("case128_cross", 128, 128, px128,
              {"qp": 33, "lambda": 8, "mb_slices": sl128},
              locks_auto=[((20, 7), 6), ((30, 30), 4), ((3, 25), 1)])

    # 6) 512x512 满额性能/正确性（宏块网格 32x32；四个 256x256 象限 Slice）
    px512 = gen_structured(512, 512, 123)
    sl512 = []
    for mby in range(32):
        for mbx in range(32):
            sl512.append((mby // 16 + mbx // 16) % 4)
    make_case("case512_perf", 512, 512, px512,
              {"qp": 24, "lambda": 10, "mb_slices": sl512})

    # ---- 非法用例 ----
    px16 = gen_structured(16, 16, 5)
    make_invalid("lock_topleft_mode0", 16, 16, px16,
                 {"qp": 22, "lambda": 12, "mb_slices": [0], "locked_modes": {"0,0": 0}},
                 {"kind": "lock", "code": "LOCKED_MODE_UNAVAILABLE", "bx": 0, "by": 0, "mode": 0})

    px32 = gen_structured(32, 32, 6)
    make_invalid("lock_cross_slice_top", 32, 32, px32,
                 {"qp": 22, "lambda": 12, "mb_slices": [0, 0, 1, 1],
                  "locked_modes": {"0,4": 0}},
                 {"kind": "lock", "code": "LOCKED_MODE_UNAVAILABLE", "bx": 0, "by": 4, "mode": 0})

    make_invalid("bad_qp", 16, 16, px16,
                 {"qp": 52, "lambda": 12, "mb_slices": [0]},
                 {"kind": "config", "code": "ConfigError"})
    make_invalid("bad_lambda", 16, 16, px16,
                 {"qp": 22, "lambda": -1, "mb_slices": [0]},
                 {"kind": "config", "code": "ConfigError"})
    make_invalid("bad_slices_len", 32, 32, px32,
                 {"qp": 22, "lambda": 12, "mb_slices": [0, 1, 2]},
                 {"kind": "config", "code": "ConfigError"})
    make_invalid("bad_lock_key_range", 16, 16, px16,
                 {"qp": 22, "lambda": 12, "mb_slices": [0], "locked_modes": {"99,0": 2}},
                 {"kind": "config", "code": "ConfigError"})
    make_invalid("bad_lock_mode", 16, 16, px16,
                 {"qp": 22, "lambda": 12, "mb_slices": [0], "locked_modes": {"0,0": 9}},
                 {"kind": "config", "code": "ConfigError"})

    # PGM 维度非法：40x40（不是 16 倍数）
    os.makedirs(os.path.join(INVALID, "bad_dim_pgm"), exist_ok=True)
    write_pgm(os.path.join(INVALID, "bad_dim_pgm", "input.pgm"), 40, 40, gen_structured(40, 40, 9))
    write_json(os.path.join(INVALID, "bad_dim_pgm", "config.json"), {"qp": 22, "lambda": 12, "mb_slices": [0, 0, 0, 0, 0, 0]})
    write_json(os.path.join(INVALID, "bad_dim_pgm", "expect.json"),
               {"kind": "pgm", "code": "DIM_NOT_MULTIPLE_OF_16"})

    # 单边超限：528x16（528 是 16 倍数但 >512）
    os.makedirs(os.path.join(INVALID, "too_large_pgm"), exist_ok=True)
    write_pgm(os.path.join(INVALID, "too_large_pgm", "input.pgm"), 528, 16, gen_structured(528, 16, 10))
    write_json(os.path.join(INVALID, "too_large_pgm", "config.json"),
               {"qp": 22, "lambda": 12, "mb_slices": [0] * (33 * 1)})
    write_json(os.path.join(INVALID, "too_large_pgm", "expect.json"),
               {"kind": "pgm", "code": "DIM_TOO_LARGE"})

    # P2 ASCII
    os.makedirs(os.path.join(INVALID, "p2_pgm"), exist_ok=True)
    with open(os.path.join(INVALID, "p2_pgm", "input.pgm"), "wb") as f:
        f.write(b"P2\n16 16\n255\n" + b" ".join(str((i * 7) % 256).encode() for i in range(256)))
    write_json(os.path.join(INVALID, "p2_pgm", "config.json"), {"qp": 22, "lambda": 12, "mb_slices": [0]})
    write_json(os.path.join(INVALID, "p2_pgm", "expect.json"), {"kind": "pgm", "code": "PGM_NOT_P5"})

    print("\nfixtures ready under", HERE + "/fixtures")

    # qstep 全 QP 对照表（供 JS 引擎逐 QP 比对浮点公式）
    qtable = {str(qp): oracle.qstep_for_qp(qp) for qp in range(52)}
    write_json(os.path.join(HERE, "fixtures", "qstep_table.json"), qtable)
    print("qstep table:", qtable)


if __name__ == "__main__":
    main()
