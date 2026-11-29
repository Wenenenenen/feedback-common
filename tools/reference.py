#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
morph-drive 参考实现（与 cases-extracted/约定.txt 逐条对应）。

仅使用标准库；以 `python3 -I tools/reference.py ...` 运行，
不从未受信任的数据目录加载任何代码。

用法:
  python3 -I tools/reference.py <config.json> <input.wav> <out_dir>
输出:
  <out_dir>/integral.wav / direct.wav        两种模式的饱和 PCM16
  <out_dir>/meta.json                        帧数、声道数等
  <out_dir>/<mode>_<ch>_v.i32                每声道 v（未饱和，小端 int32）
  <out_dir>/<mode>_<ch>_d.f64                每声道 d（未饱和，小端 float64）
  <out_dir>/<mode>_<ch>_z.f64                每声道积分/直算 z
"""
import json
import math
import os
import struct
import sys
import wave

EPS = 1e-7
PCM_MAX = 32767
PCM_MIN = -32768
MAX_FRAMES = 2_880_000
MAX_CURVES = 16
MAX_NODES = 128
MAX_EVENTS = 20_000
MAX_NODE_X = 524_288
MAX_NODE_Y = 65_536
GAIN_MAX = 1_048_576
GAIN_UNITY = 65_536


class SpecError(ValueError):
    """带定位信息的配置/文件错误。"""


# ---------------------------------------------------------------- 基本数值

def round_half_away(x):
    """最近整数，半值远离零；距半整数不超过 1e-7 亦当作半值。"""
    ax = abs(x)
    q = math.floor(ax)
    frac = ax - q
    rounded = q + 1 if frac >= 0.5 - EPS else q
    return rounded if x >= 0 else -rounded


def trunc_zero(x):
    """向零截断。"""
    return int(x)


def saturate_pcm16(v):
    if v > PCM_MAX:
        return PCM_MAX
    if v < PCM_MIN:
        return PCM_MIN
    return v


# ---------------------------------------------------------------- 曲线

class Curve:
    __slots__ = ("nodes", "xs")

    def __init__(self, nodes):
        self.nodes = nodes
        self.xs = [node[0] for node in nodes]

    def __getitem__(self, i):
        return self.nodes[i]

    def __len__(self):
        return len(self.nodes)


def curve_eval(curve, x):
    """曲线求值。curve 为 Curve；curve 为 None 表示 0 号恒等曲线。"""
    if curve is None:
        return float(x)
    xs = curve.xs
    if x < xs[0]:
        return float(curve[0][1])                      # 首 L 常值延伸
    if x >= xs[-1]:
        return float(curve[-1][2])                     # 末 R 常值延伸（含末节点）
    lo, hi = 0, len(xs) - 1
    while hi - lo > 1:
        mid = (lo + hi) >> 1
        if xs[mid] <= x:
            lo = mid
        else:
            hi = mid
    if x == xs[lo]:
        return float(curve[lo][2])                     # 节点本身取 R
    x0, x1 = xs[lo], xs[hi]
    t = (x - x0) / (x1 - x0)
    return curve[lo][2] + (curve[hi][1] - curve[lo][2]) * t


def _prepare_curve(c):
    return Curve(c)


def integrate_segment(x0, x1, c0, c1):
    """单帧积分 z，解析式分段二次精确积分。"""
    if x0 == x1:
        return 0.5 * (curve_eval(c0, x0) + curve_eval(c1, x0))
    denom = x1 - x0
    us = [0.0, 1.0]
    for c in (c0, c1):
        if c is None:
            continue
        for nx in c.xs:
            u = (nx - x0) / denom
            if 0.0 < u < 1.0:
                us.append(u)
    us.sort()
    total = 0.0
    for k in range(len(us) - 1):
        a, b = us[k], us[k + 1]
        if b <= a:
            continue
        width = b - a
        # 段内无断点：取三个内部点拟合二次被积函数，避开节点取值歧义
        u1 = a + width * 0.25
        u2 = a + width * 0.5
        u3 = a + width * 0.75
        g1 = _g(u1, x0, denom, c0, c1)
        g2 = _g(u2, x0, denom, c0, c1)
        g3 = _g(u3, x0, denom, c0, c1)
        # ∫_a^b q du = width/2 * (4/3(g1+g3) - 2/3 g2)
        total += 0.5 * width * ((4.0 / 3.0) * (g1 + g3) - (2.0 / 3.0) * g2)
    return total


def _g(u, x0, denom, c0, c1):
    x = x0 + denom * u
    return (1.0 - u) * curve_eval(c0, x) + u * curve_eval(c1, x)


# ---------------------------------------------------------------- 配置校验

def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def load_config(raw):
    if not isinstance(raw, dict):
        raise SpecError("根节点必须是对象")
    if "curves" not in raw or not isinstance(raw["curves"], list):
        raise SpecError("缺少 curves 数组")
    if not (1 <= len(raw["curves"]) <= MAX_CURVES):
        raise SpecError("curves 数量须在 1..16 之间，实际 %d" % len(raw["curves"]))
    curves = []
    for ci, c in enumerate(raw["curves"]):
        if not isinstance(c, list) or not (2 <= len(c) <= MAX_NODES):
            raise SpecError("curves[%d] 须为 2..128 个节点的数组" % ci)
        prev_x = None
        for ni, node in enumerate(c):
            where = "curves[%d][%d]" % (ci, ni)
            if not isinstance(node, list) or len(node) != 3:
                raise SpecError("%s 须为 [x,L,R] 三元素数组" % where)
            x, lft, rgt = node
            if not all(_is_int(v) for v in node):
                raise SpecError("%s 的 x/L/R 必须都是整数" % where)
            if abs(x) > MAX_NODE_X:
                raise SpecError("%s 的 x=%d 超出 ±%d" % (where, x, MAX_NODE_X))
            if abs(lft) > MAX_NODE_Y or abs(rgt) > MAX_NODE_Y:
                raise SpecError("%s 的端点值超出 ±%d" % (where, MAX_NODE_Y))
            if prev_x is not None and x <= prev_x:
                raise SpecError("%s 的 x=%d 非严格递增" % (where, x))
            prev_x = x
        curves.append(_prepare_curve(c))

    events_raw = raw.get("events", [])
    if not isinstance(events_raw, list):
        raise SpecError("events 必须是数组")
    if len(events_raw) > MAX_EVENTS:
        raise SpecError("events 最多 %d 条" % MAX_EVENTS)
    events = []
    for ei, ev in enumerate(events_raw):
        where = "events[%d]" % ei
        if not isinstance(ev, dict):
            raise SpecError("%s 必须是对象" % where)
        frame = ev.get("frame")
        if not _is_int(frame) or frame < 0 or frame >= MAX_FRAMES:
            raise SpecError("%s.frame 须为 [0,%d) 内的整数" % (where, MAX_FRAMES - 1))
        has_any = False
        curve_idx = None
        gain = None
        reset = False
        if "curve" in ev:
            has_any = True
            curve_idx = ev["curve"]
            if not _is_int(curve_idx) or not (0 <= curve_idx <= len(curves)):
                raise SpecError("%s.curve=%r 不存在（0 为恒等曲线）" % (where, curve_idx))
        if "gain" in ev:
            has_any = True
            gain = ev["gain"]
            if not _is_int(gain) or not (1 <= gain <= GAIN_MAX):
                raise SpecError("%s.gain 须为 1..%d 的整数" % (where, GAIN_MAX))
        if "reset" in ev:
            has_any = True
            if ev["reset"] is not True:
                raise SpecError("%s.reset 只允许 true" % where)
            reset = True
        if not has_any:
            raise SpecError("%s 至少含 curve/gain/reset 一项" % where)
        for k in ev:
            if k not in ("frame", "curve", "gain", "reset"):
                raise SpecError("%s 含未知字段 %r" % (where, k))
        events.append((frame, curve_idx, gain, reset))
    # 帧号升序；同帧保持文件顺序（稳定排序）
    events.sort(key=lambda e: e[0])
    return curves, events


def build_frame_tables(events, n_frames, n_curves):
    gain_tbl = [GAIN_UNITY] * n_frames
    curve_tbl = [0] * n_frames          # 0 = 恒等
    reset_tbl = bytearray(n_frames)
    cur_gain, cur_curve = GAIN_UNITY, 0
    i = 0
    for n in range(n_frames):
        while i < len(events) and events[i][0] == n:
            _, cidx, g, rst = events[i]
            if cidx is not None:
                cur_curve = cidx
            if g is not None:
                cur_gain = g
            if rst:
                reset_tbl[n] = 1
            i += 1
        gain_tbl[n] = cur_gain
        curve_tbl[n] = cur_curve
    return gain_tbl, curve_tbl, reset_tbl


# ---------------------------------------------------------------- WAV

def read_wav(path):
    with open(path, "rb") as f:
        data = f.read()
    if len(data) < 44 or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise SpecError("不是 RIFF/WAVE 文件（文件头偏移 0）")
    pos = 12
    fmt = None
    audio = None
    while pos + 8 <= len(data):
        cid = data[pos:pos + 4]
        size = struct.unpack_from("<I", data, pos + 4)[0]
        body = pos + 8
        if body + size > len(data):
            raise SpecError("块 %r 越界（偏移 %d）" % (cid, pos))
        if cid == b"fmt ":
            if size < 16:
                raise SpecError("fmt 块过小（偏移 %d）" % pos)
            fmt = struct.unpack_from("<HHIIHH", data, body)
        elif cid == b"data":
            audio = data[body:body + size]
        pos = body + size + (size & 1)
    if fmt is None:
        raise SpecError("缺少 fmt 块")
    if audio is None:
        raise SpecError("缺少 data 块")
    tag, channels, rate, _, _, bits = fmt
    if tag != 1:
        raise SpecError("仅支持 PCM(format=1)，实际 %d" % tag)
    if rate != 48000:
        raise SpecError("采样率须为 48000，实际 %d" % rate)
    if bits != 16:
        raise SpecError("位深须为 16，实际 %d" % bits)
    if channels not in (1, 2):
        raise SpecError("声道数须为 1 或 2，实际 %d" % channels)
    frame_bytes = channels * 2
    if len(audio) % frame_bytes != 0:
        raise SpecError("data 长度 %d 不是帧大小 %d 的整数倍" % (len(audio), frame_bytes))
    n_frames = len(audio) // frame_bytes
    if n_frames == 0:
        raise SpecError("data 块为空")
    if n_frames > MAX_FRAMES:
        raise SpecError("帧数 %d 超出上限 %d（60 秒）" % (n_frames, MAX_FRAMES))
    # 交错样本 → 每声道 list
    pcm = [[] for _ in range(channels)]
    for n in range(n_frames):
        base = n * frame_bytes
        for ch in range(channels):
            pcm[ch].append(struct.unpack_from("<h", audio, base + 2 * ch)[0])
    return rate, channels, n_frames, pcm


def write_wav(path, channels, rate, out_frames):
    """out_frames: 每声道 list[int16]，按帧交错写出。"""
    n = len(out_frames[0])
    with wave.open(path, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        frames = bytearray(n * channels * 2)
        for i in range(n):
            for ch in range(channels):
                struct.pack_into("<h", frames, (i * channels + ch) * 2, out_frames[ch][i])
        w.writeframes(bytes(frames))


# ---------------------------------------------------------------- 引擎

def process(pcm, curves, gain_tbl, curve_tbl, reset_tbl, mode):
    """mode: 'integral' | 'direct'。返回 outs, zs, vs, ds（每声道一个 list）。"""
    channels = len(pcm)
    n_frames = len(pcm[0])
    outs = [[] for _ in range(channels)]
    zs = [[] for _ in range(channels)]
    vs = [[] for _ in range(channels)]
    ds = [[] for _ in range(channels)]
    for ch in range(channels):
        prev_v = 0
        prev_d = 0.0
        prev_x = 0.0
        prev_curve = None
        src = pcm[ch]
        o_list, z_list, v_list, d_list = outs[ch], zs[ch], vs[ch], ds[ch]
        for n in range(n_frames):
            rst = reset_tbl[n]
            x = src[n] * gain_tbl[n] / GAIN_UNITY
            cur_curve = None if curve_tbl[n] == 0 else curves[curve_tbl[n] - 1]
            if rst:
                prev_v = 0
                prev_d = 0.0
                prev_x = x
                prev_curve = cur_curve
            if mode == "direct":
                z = curve_eval(cur_curve, x)
            else:
                if n == 0 or rst:
                    z = curve_eval(cur_curve, x)
                else:
                    z = integrate_segment(prev_x, x, prev_curve, cur_curve)
            v = round_half_away(256.0 * z)
            d = v - prev_v + trunc_zero(255.0 * prev_d / 256.0)
            out = saturate_pcm16(round_half_away(d / 256.0))
            o_list.append(out)
            z_list.append(z)
            v_list.append(v)
            d_list.append(float(d))
            prev_v = v
            prev_d = float(d)
            prev_x = x
            prev_curve = cur_curve
    return outs, zs, vs, ds


def main():
    if len(sys.argv) != 4:
        print(__doc__)
        return 2
    cfg_path, wav_path, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    with open(cfg_path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    curves, events = load_config(raw)
    rate, channels, n_frames, pcm = read_wav(wav_path)
    for fr, *_ in events:
        if fr >= n_frames:
            raise SpecError("events 中 frame=%d 超出总帧数 %d" % (fr, n_frames))
    gain_tbl, curve_tbl, reset_tbl = build_frame_tables(events, n_frames, len(curves))
    os.makedirs(out_dir, exist_ok=True)
    meta = {"rate": rate, "channels": channels, "frames": n_frames}
    for mode in ("integral", "direct"):
        outs, zs, vs, ds = process(pcm, curves, gain_tbl, curve_tbl, reset_tbl, mode)
        write_wav(os.path.join(out_dir, "%s.wav" % mode), channels, rate, outs)
        for ch in range(channels):
            with open(os.path.join(out_dir, "%s_%d_v.i32" % (mode, ch)), "wb") as f:
                f.write(struct.pack("<%di" % n_frames, *vs[ch]))
            with open(os.path.join(out_dir, "%s_%d_d.f64" % (mode, ch)), "wb") as f:
                f.write(struct.pack("<%dd" % n_frames, *ds[ch]))
            with open(os.path.join(out_dir, "%s_%d_z.f64" % (mode, ch)), "wb") as f:
                f.write(struct.pack("<%dd" % n_frames, *zs[ch]))
    with open(os.path.join(out_dir, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f)
    print(json.dumps(meta, ensure_ascii=False))


if __name__ == "__main__":
    main()
