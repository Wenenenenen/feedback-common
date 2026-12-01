#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
kfr_ref.py — KFR1 的独立 Python 参考实现（规范解码 / 约束校验 / 最优分段 DP）。

用途：
  1) 交叉验证浏览器端 kfr-engine.js 的编码与最优解（tools/crosscheck 脚本调用）；
  2) 命令行校验某个 .kfr1 压包是否满足原始 JSON 的误差/锁帧约束，
     并独立计算字节最优解与破平序列，逐段比对。

用法：
  python3 -I tools/kfr_ref.py verify samples/pose-key-budget.json /tmp/sample.kfr1
  python3 -I tools/kfr_ref.py optimize samples/pose-key-budget.json --tol 1 --locked 3
"""
import json
import struct
import sys
import argparse

MAX_FRAMES = 1200
MAX_BONES = 48
MAX_SEG_LEN = 36
MAX_TRANS = 1_000_000
MAX_DELTA = 2 * MAX_TRANS
MAGIC = b"KFR1"


class KFRDecodeError(Exception):
    def __init__(self, offset, message):
        super().__init__(f"offset={offset} byte#{offset + 1}: {message}")
        self.offset = offset
        self.message = message


# ---------------------------------------------------------------------------
# 整数 / LEB128
# ---------------------------------------------------------------------------

def round_half_away(num, den):
    """round(num/den)，恰好半数远离零；全整数运算。"""
    aq = -num if num < 0 else num
    q, r = divmod(aq, den)
    if r * 2 >= den:
        q += 1
    return -q if num < 0 else q


def zz_enc(v):
    return 2 * v if v >= 0 else -2 * v - 1


def zz_dec(u):
    return u // 2 if (u & 1) == 0 else -((u + 1) // 2)


def uleb_len(v):
    n = 1
    while v > 0x7F:
        v >>= 7
        n += 1
    return n


def uleb_encode(v):
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            b |= 0x80
        out.append(b)
        if not v:
            return bytes(out)


def read_uleb(buf, pos):
    """返回 (value, next_pos, start)；非规范/截断抛 KFRDecodeError。"""
    start = pos
    value = 0
    shift = 0
    for _ in range(6):
        if pos >= len(buf):
            raise KFRDecodeError(start, "ULEB128 截断：读到文件尾仍未遇到终止字节")
        b = buf[pos]
        pos += 1
        value += (b & 0x7F) << shift
        if not (b & 0x80):
            if pos - start > 1 and (b & 0x7F) == 0:
                raise KFRDecodeError(start, "非规范 ULEB128：存在多余的零高位组")
            if value > 0xFFFFFFFF:
                raise KFRDecodeError(start, "ULEB128 数值超出 32 位范围")
            return value, pos, start
        shift += 7
    raise KFRDecodeError(start, "ULEB128 过长：超过 6 字节")


def rot_apply(k, x, y):
    k &= 3
    if k == 0:
        return x, y
    if k == 1:
        return -y, x
    if k == 2:
        return -x, -y
    return y, -x


# ---------------------------------------------------------------------------
# 输入
# ---------------------------------------------------------------------------

def load_pose(path):
    with open(path, "r", encoding="utf-8") as f:
        return parse_pose(json.load(f), path)


def parse_pose(obj, name="pose.json"):
    parents = obj["parents"]
    frames = obj["frames"]
    B = len(parents)
    N = len(frames)
    if not (1 <= B <= MAX_BONES):
        raise ValueError(f"骨数 {B} 超出 1..{MAX_BONES}")
    if not (1 <= N <= MAX_FRAMES):
        raise ValueError(f"帧数 {N} 超出 1..{MAX_FRAMES}")
    for b, pa in enumerate(parents):
        if not isinstance(pa, int) or pa < -1 or pa >= b:
            raise ValueError(f"parents[{b}]={pa} 非法")
    loc = [[[0, 0, 0] for _ in range(B)] for _ in range(N)]
    for t, fr in enumerate(frames):
        if len(fr) != B:
            raise ValueError(f"第 {t} 帧骨数 {len(fr)} != {B}")
        for b, tri in enumerate(fr):
            x, y, r = tri[0], tri[1], tri[2]
            if not all(isinstance(v, int) for v in (x, y, r)):
                raise ValueError(f"帧 {t} 骨 {b} 含非整数")
            if abs(x) > MAX_TRANS or abs(y) > MAX_TRANS:
                raise ValueError(f"帧 {t} 骨 {b} 平移超范围")
            if not (0 <= r <= 255):
                raise ValueError(f"帧 {t} 骨 {b} 转数 {r} 超出 u8")
            loc[t][b] = [x, y, r]
    tol = int(obj.get("tolerance", 0))
    locked = sorted(set(int(f) for f in obj.get("locked", [])))
    for f in locked:
        if not (0 <= f < N):
            raise ValueError(f"锁帧 {f} 越界")
    ds = {"N": N, "B": B, "parents": list(parents), "loc": loc,
          "tol_default": tol, "locked_default": locked, "name": name}
    precompute_world(ds)
    return ds


def precompute_world(ds):
    N, B = ds["N"], ds["B"]
    parents, loc = ds["parents"], ds["loc"]
    ds["appR"] = [[0] * B for _ in range(N)]
    ds["W"] = [[(0, 0)] * B for _ in range(N)]
    for t in range(N):
        cum = [0] * B
        wx = [0] * B
        wy = [0] * B
        for b in range(B):
            r = loc[t][b][2] & 3
            pa = parents[b]
            if pa == -1:
                ds["appR"][t][b] = 0
                cum[b] = r
                wx[b], wy[b] = loc[t][b][0], loc[t][b][1]
            else:
                k = cum[pa] & 3
                ds["appR"][t][b] = k
                cum[b] = (cum[pa] + r) & 3
                rx, ry = rot_apply(k, loc[t][b][0], loc[t][b][1])
                wx[b] = wx[pa] + rx
                wy[b] = wy[pa] + ry
            ds["W"][t][b] = (wx[b], wy[b])


# ---------------------------------------------------------------------------
# 误差
# ---------------------------------------------------------------------------

def compute_errors(ds, dec):
    """dec: dec[t][b] = (x,y) 解码局部平移。返回 frame_max, bone_max, bone_max_frame, wer。"""
    N, B = ds["N"], ds["B"]
    parents = ds["parents"]
    frame_max = [0] * N
    bone_max = [0] * B
    bone_max_frame = [0] * B
    wer = [[(0, 0)] * B for _ in range(N)]
    for t in range(N):
        wx = [0] * B
        wy = [0] * B
        for b in range(B):
            dx, dy = dec[t][b]
            pa = parents[b]
            k = ds["appR"][t][b]
            rx, ry = rot_apply(k, dx, dy)
            if pa == -1:
                wx[b], wy[b] = dx, dy
            else:
                wx[b] = wx[pa] + rx
                wy[b] = wy[pa] + ry
            ox, oy = ds["W"][t][b]
            ex, ey = wx[b] - ox, wy[b] - oy
            wer[t][b] = (ex, ey)
            m = max(abs(ex), abs(ey))
            if m > frame_max[t]:
                frame_max[t] = m
            if m > bone_max[b]:
                bone_max[b] = m
                bone_max_frame[b] = t
    return frame_max, bone_max, bone_max_frame, wer


def segment_feasible(ds, a, b, mode, tol, lock):
    N, B = ds["N"], ds["B"]
    parents, loc, appR = ds["parents"], ds["loc"], ds["appR"]
    L = b - a
    ex = [0] * B
    ey = [0] * B
    for j in range(L):
        t = a + j
        for bn in range(B):
            sx, sy = loc[a][bn][0], loc[a][bn][1]
            ox, oy = loc[t][bn][0], loc[t][bn][1]
            if mode == 0:
                dx_loc, dy_loc = sx, sy
            else:
                dxe = loc[b][bn][0] - sx
                dye = loc[b][bn][1] - sy
                dx_loc = round_half_away(sx * L + dxe * j, L)
                dy_loc = round_half_away(sy * L + dye * j, L)
            ddx, ddy = dx_loc - ox, dy_loc - oy
            rx, ry = rot_apply(appR[t][bn], ddx, ddy)
            pa = parents[bn]
            if pa == -1:
                ex[bn], ey[bn] = rx, ry
            else:
                ex[bn] = ex[pa] + rx
                ey[bn] = ey[pa] + ry
            if abs(ex[bn]) > tol or abs(ey[bn]) > tol:
                return False
            if lock[t] and (ex[bn] != 0 or ey[bn] != 0):
                return False
    return True


def segment_cost(ds, a, b):
    B = ds["B"]
    loc = ds["loc"]
    c = 2
    for bn in range(B):
        dx = loc[b][bn][0] - loc[a][bn][0]
        dy = loc[b][bn][1] - loc[a][bn][1]
        c += uleb_len(zz_enc(dx)) + uleb_len(zz_enc(dy))
    return c


def constant_size(ds):
    B, N = ds["B"], ds["N"]
    c = 7 + B + N * B
    for b in range(B):
        c += uleb_len(zz_enc(ds["loc"][0][b][0])) + uleb_len(zz_enc(ds["loc"][0][b][1]))
    return c


# ---------------------------------------------------------------------------
# 独立最优 DP（与 JS 同一规范，独立编写）
# ---------------------------------------------------------------------------

def optimize(ds, tol, locked):
    N, B = ds["N"], ds["B"]
    lock = [0] * N
    for f in locked:
        lock[f] = 1
    cost = {}
    mask = {}
    for a in range(N - 1):
        Lmax = min(MAX_SEG_LEN, N - 1 - a)
        for L in range(1, Lmax + 1):
            b = a + L
            idx = (a, L)
            cost[idx] = segment_cost(ds, a, b)
            m = 0
            if segment_feasible(ds, a, b, 0, tol, lock):
                m |= 1
            if segment_feasible(ds, a, b, 1, tol, lock):
                m |= 2
            mask[idx] = m
    INF = 10 ** 9
    fwd = [INF] * N
    fwd[0] = 0
    for b in range(1, N):
        best = INF
        for a in range(max(0, b - MAX_SEG_LEN), b):
            L = b - a
            if mask.get((a, L), 0):
                best = min(best, fwd[a] + cost[(a, L)])
        fwd[b] = best
    opt_var = fwd[N - 1]
    suff = [INF] * N
    suff[N - 1] = 0
    for b in range(N - 2, -1, -1):
        best = INF
        for L in range(1, min(MAX_SEG_LEN, N - 1 - b) + 1):
            if mask[(b, L)]:
                best = min(best, cost[(b, L)] + suff[b + L])
        suff[b] = best
    segs = []
    a = 0
    spent = 0
    while a < N - 1:
        chosen = None
        for L in range(1, min(MAX_SEG_LEN, N - 1 - a) + 1):
            b = a + L
            m = mask[(a, L)]
            if not m:
                continue
            c = cost[(a, L)]
            for mode in (0, 1):
                if m & (1 << mode) and spent + c + suff[b] == opt_var:
                    chosen = (a, b, L, mode, c)
                    break
            if chosen:
                break
        if chosen is None:
            raise RuntimeError("DP 重建失败")
        segs.append(chosen)
        spent += chosen[4]
        a = chosen[1]
    total = constant_size(ds) + sum(s[4] for s in segs)
    return {"size": total, "var_cost": opt_var,
            "segments": [{"a": a, "b": b, "L": L, "mode": m, "cost": c}
                         for (a, b, L, m, c) in segs]}


# ---------------------------------------------------------------------------
# KFR1 解码 / 编码
# ---------------------------------------------------------------------------

def decode_kfr(data):
    if isinstance(data, str):
        data = open(data, "rb").read()
    buf = bytes(data)
    n = len(buf)
    if n < 4:
        raise KFRDecodeError(0, f"文件只有 {n} 字节，不足魔数")
    if buf[:4] != MAGIC:
        raise KFRDecodeError(0, f"魔数错误：期望 KFR1，实际 {buf[:4].hex(' ')}")
    if n < 7:
        raise KFRDecodeError(4, "文件截断：缺帧数/骨数")
    N = struct.unpack_from("<H", buf, 4)[0]
    B = buf[6]
    if N < 1:
        raise KFRDecodeError(4, f"帧数非法 {N}")
    if N > MAX_FRAMES:
        raise KFRDecodeError(4, f"帧数 {N} 超上限 {MAX_FRAMES}")
    if not (1 <= B <= MAX_BONES):
        raise KFRDecodeError(6, f"骨数非法 {B}")
    p = 7
    parents = []
    for b in range(B):
        if p >= n:
            raise KFRDecodeError(p, f"截断：父编号[{b}]")
        raw = buf[p]
        pa = raw - 256 if raw >= 0x80 else raw
        if pa < -1 or pa >= b:
            raise KFRDecodeError(p, f"父编号[{b}]={pa} 非法")
        parents.append(pa)
        p += 1
    rot_count = N * B
    if p + rot_count > n:
        raise KFRDecodeError(p, f"旋转区截断：需 {rot_count}，剩 {n - p}")
    rot = buf[p:p + rot_count]
    p += rot_count
    first_x = [0] * B
    first_y = [0] * B
    for b in range(B):
        vx, p, st = read_uleb(buf, p)
        x = zz_dec(vx)
        if abs(x) > MAX_TRANS:
            raise KFRDecodeError(st, f"首帧骨{b}横移 {x} 超范围")
        first_x[b] = x
        vy, p, st = read_uleb(buf, p)
        y = zz_dec(vy)
        if abs(y) > MAX_TRANS:
            raise KFRDecodeError(st, f"首帧骨{b}纵移 {y} 超范围")
        first_y[b] = y
    dec = [[(0, 0)] * B for _ in range(N)]
    cur_x = first_x[:]
    cur_y = first_y[:]
    segs = []
    f = 0
    while f < N - 1:
        si = len(segs)
        if p >= n:
            raise KFRDecodeError(p, f"第 {si + 1} 段缺模式字节")
        mode_off = p
        mode = buf[p]
        p += 1
        if mode not in (0, 1):
            raise KFRDecodeError(mode_off, f"第 {si + 1} 段模式非法 {mode}")
        L, p, st = read_uleb(buf, p)
        if L < 1:
            raise KFRDecodeError(st, f"段长非法 {L}")
        if L > MAX_SEG_LEN:
            raise KFRDecodeError(st, f"段长 {L} 超 36 上限")
        if f + L > N - 1:
            raise KFRDecodeError(st, f"段长越界：{f}+{L}>{N - 1}")
        dX = [0] * B
        dY = [0] * B
        for b in range(B):
            ux, p, stx = read_uleb(buf, p)
            dx = zz_dec(ux)
            if abs(dx) > MAX_DELTA:
                raise KFRDecodeError(stx, f"段{si + 1}骨{b}横差 {dx} 超范围")
            dX[b] = dx
            uy, p, sty = read_uleb(buf, p)
            dy = zz_dec(uy)
            if abs(dy) > MAX_DELTA:
                raise KFRDecodeError(sty, f"段{si + 1}骨{b}纵差 {dy} 超范围")
            dY[b] = dy
        for j in range(L):
            t = f + j
            for b in range(B):
                if mode == 0:
                    vx, vy = cur_x[b], cur_y[b]
                else:
                    vx = round_half_away(cur_x[b] * L + dX[b] * j, L)
                    vy = round_half_away(cur_y[b] * L + dY[b] * j, L)
                dec[t][b] = (vx, vy)
        for b in range(B):
            cur_x[b] += dX[b]
            cur_y[b] += dY[b]
        segs.append({"a": f, "b": f + L, "L": L, "mode": mode, "dX": dX, "dY": dY})
        f += L
    for b in range(B):
        dec[N - 1][b] = (cur_x[b], cur_y[b])
    if p != n:
        raise KFRDecodeError(p, f"尾部存在 {n - p} 个多余字节（偏移 {p}）")
    return {"N": N, "B": B, "parents": parents, "rot": rot,
            "first_x": first_x, "first_y": first_y, "segments": segs,
            "dec": dec, "consumed": p}


def encode_kfr(ds, plan):
    N, B = ds["N"], ds["B"]
    out = bytearray()
    out += MAGIC
    out += struct.pack("<H", N)
    out.append(B)
    for pa in ds["parents"]:
        out += struct.pack("<b", pa)
    for t in range(N):
        for b in range(B):
            out.append(ds["loc"][t][b][2] & 0xFF)
    for b in range(B):
        out += uleb_encode(zz_enc(ds["loc"][0][b][0]))
        out += uleb_encode(zz_enc(ds["loc"][0][b][1]))
    for s in plan["segments"]:
        out.append(s["mode"])
        out += uleb_encode(s["L"])
        a, b = s["a"], s["b"]
        for bn in range(B):
            dx = ds["loc"][b][bn][0] - ds["loc"][a][bn][0]
            dy = ds["loc"][b][bn][1] - ds["loc"][a][bn][1]
            out += uleb_encode(zz_enc(dx))
            out += uleb_encode(zz_enc(dy))
    return bytes(out)


def decoded_to_ds(pkg, name="reopened.kfr1"):
    N, B = pkg["N"], pkg["B"]
    loc = [[[0, 0, 0] for _ in range(B)] for _ in range(N)]
    for t in range(N):
        for b in range(B):
            x, y = pkg["dec"][t][b]
            r = pkg["rot"][t * B + b]
            loc[t][b] = [x, y, r]
    ds = {"N": N, "B": B, "parents": pkg["parents"][:], "loc": loc,
          "tol_default": 0, "locked_default": [], "name": name}
    precompute_world(ds)
    return ds


# ---------------------------------------------------------------------------
# 校验
# ---------------------------------------------------------------------------

def verify_file(pose_path, kfr_path, tol_override=None, locked_override=None, check_opt=True):
    ds = load_pose(pose_path)
    tol = ds["tol_default"] if tol_override is None else tol_override
    locked = ds["locked_default"] if locked_override is None else locked_override
    data = open(kfr_path, "rb").read()
    result = {"kfr": kfr_path, "bytes": len(data), "errors": [], "warnings": []}
    try:
        pkg = decode_kfr(data)
    except KFRDecodeError as e:
        result["errors"].append(f"解码失败 {e}")
        return result
    result["N"] = pkg["N"]
    result["B"] = pkg["B"]
    if (pkg["N"], pkg["B"], pkg["parents"]) != (ds["N"], ds["B"], ds["parents"]):
        result["errors"].append("包的 N/B/parents 与原始 JSON 不一致")
    # 旋转逐字节一致
    rot_orig = bytes(ds["loc"][t][b][2] & 0xFF for t in range(ds["N"]) for b in range(ds["B"]))
    if pkg["rot"] != rot_orig:
        result["errors"].append("旋转区与原始姿势不一致（旋转必须原样保留）")
    # 首帧一致
    for b in range(ds["B"]):
        if pkg["first_x"][b] != ds["loc"][0][b][0] or pkg["first_y"][b] != ds["loc"][0][b][1]:
            result["errors"].append(f"首帧骨 {b} 位移与原始不一致")
    # 约束
    fm, bm, bmf, wer = compute_errors(ds, pkg["dec"])
    result["frame_max"] = fm
    result["bone_max"] = bm
    worst = max(fm) if fm else 0
    result["worst_world_err"] = worst
    if worst > tol:
        bad = [(t, fm[t]) for t in range(ds["N"]) if fm[t] > tol][:10]
        result["errors"].append(f"误差超限：tol={tol}，最大世界误差 {worst}，超限帧 {bad}")
    for f in locked:
        for b in range(ds["B"]):
            ex, ey = wer[f][b]
            if ex != 0 or ey != 0:
                result["errors"].append(f"锁帧 {f} 骨 {b} 世界点未完全一致：({ex},{ey})")
                break
    # 段长上限
    for s in pkg["segments"]:
        if s["L"] > MAX_SEG_LEN:
            result["errors"].append(f"段 {s['a']}..{s['b']} 长度 {s['L']} 超 36")
    result["segment_keys"] = [(s["b"], s["mode"]) for s in pkg["segments"]]
    result["segment_sizes"] = [s["L"] for s in pkg["segments"]]
    if check_opt:
        opt = optimize(ds, tol, locked)
        result["opt_size"] = opt["size"]
        result["opt_keys"] = [(s["b"], s["mode"]) for s in opt["segments"]]
        if len(data) != opt["size"]:
            result["errors"].append(
                f"非最优：包 {len(data)} 字节 != 参考最优 {opt['size']}；"
                f"包序列 {result['segment_keys']} vs 最优 {result['opt_keys']}")
        elif result["segment_keys"] != result["opt_keys"]:
            result["errors"].append(
                f"同大小但破平序列不符：包 {result['segment_keys']} vs 参考 {result['opt_keys']}")
    result["ok"] = not result["errors"]
    return result


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    v = sub.add_parser("verify")
    v.add_argument("pose")
    v.add_argument("kfr")
    v.add_argument("--tol", type=int, default=None)
    v.add_argument("--locked", type=str, default=None, help="逗号分隔帧号")
    v.add_argument("--no-opt", action="store_true")
    o = sub.add_parser("optimize")
    o.add_argument("pose")
    o.add_argument("--tol", type=int, default=None)
    o.add_argument("--locked", type=str, default=None)
    args = ap.parse_args()

    def parse_locked(s):
        if s is None:
            return None
        return [int(x) for x in s.split(",") if x.strip() != ""]

    if args.cmd == "verify":
        locked = parse_locked(args.locked)
        res = verify_file(args.pose, args.kfr, args.tol, locked, check_opt=not args.no_opt)
        print(json.dumps({k: v for k, v in res.items() if k not in ("frame_max", "bone_max")},
                         ensure_ascii=False, indent=2))
        print("RESULT:", "PASS" if res["ok"] else "FAIL")
        sys.exit(0 if res["ok"] else 1)
    else:
        ds = load_pose(args.pose)
        tol = ds["tol_default"] if args.tol is None else args.tol
        locked = ds["locked_default"] if args.locked is None else parse_locked(args.locked)
        plan = optimize(ds, tol, locked)
        print(json.dumps(plan, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
