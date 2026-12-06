#!/usr/bin/env python3
"""
oracle.py — intra-mode-lab 的 Python 参考实现（仅标准库）。
严格按 samples/intra-mode-cases.zip/spec.md §2–§6 编写，用于与 js/engine.js
做独立交叉验证（两者由同一份 spec 分别实现，互相校对公式与边界）。

CLI:
  python3 -I tests/oracle.py <case_dir>
      读取 <case_dir>/input.pgm 与 <case_dir>/config.json，
      写出 <case_dir>/expected.json 与 <case_dir>/expected.pgm。
作为模块: from oracle import encode_image, load_pgm, qstep_for_qp ...
"""
import json
import math
import os
import sys

MODE_NAMES = [
    "Vertical", "Horizontal", "DC", "Diagonal Down-Left",
    "Diagonal Down-Right", "Vertical-Right", "Horizontal-Down",
    "Vertical-Left", "Horizontal-Up",
]
MODE_CN = ["垂直", "水平", "DC", "对角左下", "对角右下", "垂直右", "水平下", "垂直左", "水平上"]

ZX = [0, 1, 0, 1, 2, 3, 2, 3, 0, 1, 0, 1, 2, 3, 2, 3]
ZY = [0, 0, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 2, 2, 3, 3]
# 局部坐标 (sx,sy)（索引 sy*4+sx）-> Z 序号（ZX/ZY 的逆表）
ZIDX = [0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15]

H = [
    1, 1, 1, 1,
    1, 1, -1, -1,
    1, -1, -1, 1,
    1, -1, 1, -1,
]
C = [
    1, 1, 1, 1,
    2, 1, -1, -2,
    1, -1, -1, 1,
    1, -2, 2, -1,
]
D = [
    5, 4, 5, 2,
    5, 2, -5, -4,
    5, -2, -5, 4,
    5, -4, 5, -2,
]


class OracleError(Exception):
    def __init__(self, message, details=None):
        super().__init__(message)
        self.details = details or {}


def qstep_for_qp(qp):
    if qp == 0:
        return 1
    return max(1, math.floor(2.0 ** ((qp - 4) / 6.0) * 4 + 0.5))


def parse_pgm(data):
    """解析 P5，返回 (w, h, maxval, pixels_bytes)。仅做头部解析。"""
    pos = 0
    n = len(data)

    def read_token():
        nonlocal pos
        while pos < n:
            c = data[pos]
            if c == 0x23:  # '#'
                while pos < n and data[pos] not in (0x0A, 0x0D):
                    pos += 1
                continue
            if c in (0x20, 0x09, 0x0A, 0x0D, 0x0B, 0x0C):
                pos += 1
                continue
            break
        start = pos
        while pos < n and data[pos] not in (0x20, 0x09, 0x0A, 0x0D, 0x0B, 0x0C):
            pos += 1
        if start == pos:
            raise OracleError("PGM 头部不完整")
        return data[start:pos].decode("ascii")

    magic = read_token()
    if magic != "P5":
        raise OracleError(f"仅支持 P5，收到 {magic!r}")
    w = int(read_token())
    h = int(read_token())
    maxval = int(read_token())
    header_len = pos + 1  # maxval 后单个分隔字节
    if maxval != 255:
        raise OracleError(f"仅支持 maxval=255，收到 {maxval}")
    pixels = data[header_len:header_len + w * h]
    if len(pixels) < w * h:
        raise OracleError("PGM 像素数据不足")
    return w, h, maxval, pixels


def build_pgm(w, h, pixels):
    header = f"P5\n{w} {h}\n255\n".encode("ascii")
    return header + bytes(pixels[:w * h])


def build_grid(w, h, mb_slices):
    nw, nh = w // 4, h // 4
    mbw, mbh = w // 16, h // 16
    slice_of_block = [0] * (nw * nh)
    seq_of_block = [0] * (nw * nh)
    for by in range(nh):
        for bx in range(nw):
            mbx, mby = bx >> 2, by >> 2
            slice_of_block[by * nw + bx] = mb_slices[mby * mbw + mbx]
    # 全局次序严格按编码循环：宏块光栅序 × 宏块内 Z 序
    for mby in range(mbh):
        for mbx in range(mbw):
            mbi = mby * mbw + mbx
            for z in range(16):
                bx = mbx * 4 + ZX[z]
                by = mby * 4 + ZY[z]
                seq_of_block[by * nw + bx] = mbi * 16 + z
    return nw, nh, mbw, mbh, slice_of_block, seq_of_block


def avail_flags_at(grid, bx, by):
    nw, nh, _, _, slice_of_block, seq_of_block = grid
    bi = by * nw + bx
    s = slice_of_block[bi]
    cur = seq_of_block[bi]

    def at(nbx, nby):
        if nbx < 0 or nby < 0 or nbx >= nw or nby >= nh:
            return False
        ni = nby * nw + nbx
        return slice_of_block[ni] == s and seq_of_block[ni] < cur

    L = at(bx - 1, by)
    T = at(bx, by - 1)
    TR = at(bx + 1, by - 1)
    TL = at(bx - 1, by - 1)
    return {"L": L, "T": T, "TR": TR, "TL": TL}


def mode_available(mode, a):
    if mode == 0 or mode == 3 or mode == 7:
        return a["T"]
    if mode == 1 or mode == 8:
        return a["L"]
    if mode == 2:
        return True
    if mode in (4, 5, 6):
        return a["T"] and a["L"] and a["TL"]
    return False


def collect_refs(rec, w, grid, bx, by, a):
    x0, y0 = bx * 4, by * 4
    L = [0] * 4
    T = [0] * 4
    TR = [0] * 4
    TL = 128
    if a["L"]:
        for y in range(4):
            L[y] = rec[(y0 + y) * w + (x0 - 1)]
    if a["T"]:
        for x in range(4):
            T[x] = rec[(y0 - 1) * w + (x0 + x)]
    if a["TR"]:
        for x in range(4):
            TR[x] = rec[(y0 - 1) * w + (x0 + 4 + x)]
    if a["TL"]:
        TL = rec[(y0 - 1) * w + (x0 - 1)]

    if a["T"] and not a["TR"]:
        TR = [T[3]] * 4
    if not a["T"]:
        v = L[0] if a["L"] else 128
        T = [v] * 4
        TR = [v] * 4
    if not a["L"]:
        v = T[0] if a["T"] else 128
        L = [v] * 4
    if not a["TL"]:
        TL = T[0] if a["T"] else (L[0] if a["L"] else 128)
    return L, T, TR, TL


def predict(mode, L, T, TR, TL, avail):
    U = [T[0], T[1], T[2], T[3], TR[0], TR[1], TR[2], TR[3]]
    W9 = [L[3], L[2], L[1], L[0], TL, T[0], T[1], T[2], T[3]]
    out = [0] * 16
    for y in range(4):
        for x in range(4):
            i = y * 4 + x
            if mode == 0:
                v = T[x]
            elif mode == 1:
                v = L[y]
            elif mode == 2:
                if avail["T"] and avail["L"]:
                    v = (sum(T) + sum(L) + 4) >> 3
                elif avail["T"]:
                    v = (sum(T) + 2) >> 2
                elif avail["L"]:
                    v = (sum(L) + 2) >> 2
                else:
                    v = 128
            elif mode == 3:
                if x == 3 and y == 3:
                    v = (TR[2] + 3 * TR[3] + 2) >> 2
                else:
                    s = x + y
                    v = (U[s] + 2 * U[s + 1] + U[s + 2] + 2) >> 2
            elif mode == 4:
                k = 4 + x - y
                v = (W9[k - 1] + 2 * W9[k] + W9[k + 1] + 2) >> 2
            elif mode == 5:
                z = 2 * x - y
                if z in (0, 2, 4, 6):
                    i4 = 4 + (z >> 1)
                    v = (W9[i4 - 1] + W9[i4] + 1) >> 1
                elif z in (1, 3, 5):
                    i4 = 4 + (z >> 1)
                    v = (W9[i4 - 1] + 2 * W9[i4] + W9[i4 + 1] + 2) >> 2
                elif z == -1:
                    v = (L[0] + 2 * TL + T[0] + 2) >> 2
                elif z == -2:
                    v = (L[1] + 2 * L[0] + TL + 2) >> 2
                else:
                    v = (L[2] + 2 * L[1] + L[0] + 2) >> 2
            elif mode == 6:
                z = 2 * y - x
                if z in (0, 2, 4, 6):
                    i4 = 4 - (z >> 1)
                    v = (W9[i4] + W9[i4 - 1] + 1) >> 1
                elif z in (1, 3, 5):
                    i4 = 4 - (z >> 1)
                    v = (W9[i4 + 1] + 2 * W9[i4] + W9[i4 - 1] + 2) >> 2
                elif z == -1:
                    v = (L[0] + 2 * TL + T[0] + 2) >> 2
                elif z == -2:
                    v = (TL + 2 * T[0] + T[1] + 2) >> 2
                else:
                    v = (T[0] + 2 * T[1] + T[2] + 2) >> 2
            elif mode == 7:
                if y in (0, 2):
                    i0 = x + (y >> 1)
                    v = (U[i0] + U[i0 + 1] + 1) >> 1
                else:
                    i0 = x + (y >> 1)
                    v = (U[i0] + 2 * U[i0 + 1] + U[i0 + 2] + 2) >> 2
            elif mode == 8:
                z = x + 2 * y
                if z in (0, 2, 4):
                    i0 = z >> 1
                    v = (L[i0] + L[i0 + 1] + 1) >> 1
                elif z in (1, 3):
                    i0 = z >> 1
                    v = (L[i0] + 2 * L[i0 + 1] + L[i0 + 2] + 2) >> 2
                elif z == 5:
                    v = (L[2] + 3 * L[3] + 2) >> 2
                else:
                    v = L[3]
            else:
                raise OracleError(f"未知模式 {mode}")
            out[i] = v
    return out


def transform_triple(m, k):
    km = [[0] * 4 for _ in range(4)]
    for i in range(4):
        for j in range(4):
            km[i][j] = sum(k[i * 4 + kk] * m[kk * 4 + j] for kk in range(4))
    out = [0] * 16
    for i in range(4):
        for j in range(4):
            out[i * 4 + j] = sum(km[i][kk] * k[j * 4 + kk] for kk in range(4))
    return out


def satd_from_pred(orig4, pred):
    r = [orig4[i] - pred[i] for i in range(16)]
    t = transform_triple(r, H)
    return (sum(abs(v) for v in t) + 1) >> 1


def encode_block(orig4, pred, qp, qstep):
    r = [orig4[i] - pred[i] for i in range(16)]
    y = transform_triple(r, C)
    q = [0] * 16
    yq = [0] * 16
    rhat = [0] * 16
    if qp == 0:
        q = y[:]
        yq = y[:]
        rhat = r[:]
    else:
        half = qstep // 2
        for i in range(16):
            yi = y[i]
            a = abs(yi)
            qi = 0 if yi == 0 else (1 if yi > 0 else -1) * ((a + half) // qstep)
            q[i] = qi
            yq[i] = qi * qstep
        z = transform_triple(yq, D)
        for i in range(16):
            zi = z[i]
            a = abs(zi)
            rhat[i] = 0 if zi == 0 else (1 if zi > 0 else -1) * ((a + 200) // 400)
    rec = [max(0, min(255, pred[i] + rhat[i])) for i in range(16)]
    return {"R": r, "Y": y, "Q": q, "Yq": yq, "Rhat": rhat, "rec": rec}


def encode_image(pixels, w, h, cfg):
    qp = int(cfg["qp"])
    lam = int(cfg["lambda"])
    mb_slices = list(cfg["mb_slices"])
    locked = {tuple(map(int, k.split(","))): int(v) for k, v in (cfg.get("locked_modes") or {}).items()}
    qstep = qstep_for_qp(qp)

    grid = build_grid(w, h, mb_slices)
    nw, nh, mbw, mbh, slice_of_block, seq_of_block = grid

    # 锁定前置校验
    for (bx, by), mode in locked.items():
        a = avail_flags_at(grid, bx, by)
        if not mode_available(mode, a):
            missing = [m for m in (["T"] if mode in (0, 3, 7) else ["L"] if mode in (1, 8)
                                   else ["T", "L", "TL"] if mode in (4, 5, 6) else []) if not a[m]]
            raise OracleError(
                f"锁定模式 {mode} 在块 ({bx},{by}) 不可用：缺少 {missing}",
                {"code": "LOCKED_MODE_UNAVAILABLE", "bx": bx, "by": by, "mode": mode, "missing": missing, "avail": a},
            )

    rec = bytearray(w * h)
    pred_frame = bytearray(w * h)
    mode_of_block = [-1] * (nw * nh)
    blocks = []
    total_satd = 0
    total_bits = 0
    order_index = 0

    for mby in range(mbh):
        for mbx in range(mbw):
            s = mb_slices[mby * mbw + mbx]
            for z in range(16):
                sx, sy = ZX[z], ZY[z]
                bx, by = mbx * 4 + sx, mby * 4 + sy
                bi = by * nw + bx
                x0, y0 = bx * 4, by * 4
                a = avail_flags_at(grid, bx, by)
                L, T, TR, TL = collect_refs(rec, w, grid, bx, by, a)

                left_mode = mode_of_block[by * nw + (bx - 1)] if a["L"] else 2
                top_mode = mode_of_block[(by - 1) * nw + bx] if a["T"] else 2
                mpm = min(left_mode, top_mode)

                orig4 = [pixels[(y0 + yy) * w + (x0 + xx)] for yy in range(4) for xx in range(4)]

                candidates = []
                rdo_mode = -1
                rdo_cost = None
                for m in range(9):
                    if not mode_available(m, a):
                        candidates.append({"mode": m, "available": False, "satd": None, "bits": None, "cost": None})
                        continue
                    pred = predict(m, L, T, TR, TL, a)
                    satd = satd_from_pred(orig4, pred)
                    bits = 1 if m == mpm else 4
                    cost = satd + lam * bits
                    candidates.append({"mode": m, "available": True, "satd": satd, "bits": bits, "cost": cost})
                    if rdo_cost is None or cost < rdo_cost:
                        rdo_cost = cost
                        rdo_mode = m

                is_locked = (bx, by) in locked
                mode = locked[(bx, by)] if is_locked else rdo_mode
                pred = predict(mode, L, T, TR, TL, a)
                enc = encode_block(orig4, pred, qp, qstep)

                for yy in range(4):
                    for xx in range(4):
                        i = yy * 4 + xx
                        rec[(y0 + yy) * w + (x0 + xx)] = enc["rec"][i]
                        pred_frame[(y0 + yy) * w + (x0 + xx)] = max(0, min(255, pred[i]))

                mode_of_block[bi] = mode
                chosen = candidates[mode]
                mode_bits = 1 if mode == mpm else 4
                total_satd += chosen["satd"]
                total_bits += mode_bits

                blocks.append({
                    "order_index": order_index,
                    "bx": bx, "by": by, "z": z,
                    "mbx": mbx, "mby": mby,
                    "slice_id": s,
                    "avail_flags": a,
                    "mpm": mpm,
                    "mode": mode,
                    "mode_bits": mode_bits,
                    "satd": chosen["satd"],
                    "cost": chosen["cost"],
                    "rdo_mode": rdo_mode,
                    "locked": is_locked,
                    "candidates": candidates,
                    "refs": {"L": L, "T": T, "TR": TR, "TL": TL},
                })
                order_index += 1

    se = sum((pixels[i] - rec[i]) ** 2 for i in range(w * h))
    psnr = None if se == 0 else 10.0 * math.log10((255.0 ** 2 * w * h) / se)

    report = {
        "width": w, "height": h, "qp": qp, "lambda": lam, "qstep": qstep,
        "psnr": psnr, "total_satd": total_satd, "total_mode_bits": total_bits,
        "mb_slices": mb_slices,
        "locked_modes": {f"{bx},{by}": m for (bx, by), m in locked.items()},
        "blocks": blocks,
        "rec": bytes(rec),
        "pred_frame": bytes(pred_frame),
    }
    return report


def spec_export(report):
    return {
        "width": report["width"],
        "height": report["height"],
        "qp": report["qp"],
        "lambda": report["lambda"],
        "psnr": report["psnr"],
        "total_satd": report["total_satd"],
        "total_mode_bits": report["total_mode_bits"],
        "blocks": [
            {
                "bx": b["bx"], "by": b["by"], "slice_id": b["slice_id"],
                "avail_flags": b["avail_flags"],
                "mpm": b["mpm"], "mode": b["mode"],
                "satd": b["satd"], "cost": b["cost"],
            }
            for b in report["blocks"]
        ],
    }


def run_case_dir(case_dir):
    with open(os.path.join(case_dir, "input.pgm"), "rb") as f:
        data = f.read()
    w, h, maxval, pixels = parse_pgm(data)
    with open(os.path.join(case_dir, "config.json"), "r", encoding="utf-8") as f:
        cfg = json.load(f)
    report = encode_image(pixels, w, h, cfg)
    exp = spec_export(report)
    with open(os.path.join(case_dir, "expected.json"), "w", encoding="utf-8") as f:
        json.dump(exp, f, ensure_ascii=False, indent=2)
        f.write("\n")
    with open(os.path.join(case_dir, "expected.pgm"), "wb") as f:
        f.write(build_pgm(w, h, report["rec"]))
    # 完整内部结果（小/中样例供深度比对）
    full = {k: v for k, v in report.items() if k not in ("rec", "pred_frame")}
    with open(os.path.join(case_dir, "expected_full.json"), "w", encoding="utf-8") as f:
        json.dump(full, f, ensure_ascii=False, indent=2)
    return report


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: oracle.py <case_dir>", file=sys.stderr)
        sys.exit(2)
    r = run_case_dir(sys.argv[1])
    print(f"oracle OK: {r['width']}x{r['height']} qp={r['qp']} "
          f"psnr={r['psnr']} satd={r['total_satd']} bits={r['total_mode_bits']} blocks={len(r['blocks'])}")
