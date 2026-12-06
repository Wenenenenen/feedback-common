#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
return-mix 案件的独立参考渲染器（与 js/return-engine.js 互不共享代码，
仅共同实现 samples 包内 rules.txt 的整数语义）。

用法：
    python3 -I tools/ref_render.py <case_dir> <out_dir> [probe_frame ...]

输出（<out_dir>）：
    gain-<sendId>.s16le   每路发送在全部输出帧的 Q8 增益曲线（int16 LE）
    mix-<returnId>.s16le  每个返送最终 PCM16（int16 LE，已舍入+限幅）
    trace.json            指定探针帧的完整逐路数据（供 Node 测试比对 inspectFrame）

有 numpy 时使用 int64 精确向量化（60s/24 路也很快）；否则退化为纯标准库游标渲染。
本脚本只读取 <case_dir> 下的 case.json 与 WAV；以 -I 运行，不把案件目录加入 sys.path。
"""
import sys
import os
import json
import wave
import struct
import array

SR = 48000
Q = 256
GMIN, GMAX = -512, 512
PCM_MIN, PCM_MAX = -32768, 32767

try:
    import numpy as np
    HAVE_NP = True
except Exception:
    HAVE_NP = False


def die(msg):
    print("ref_render: " + msg, file=sys.stderr)
    sys.exit(2)


def load_wav_s16(path):
    with wave.open(path, "rb") as w:
        if w.getframerate() != SR:
            die("采样率必须 48000: %s = %d" % (path, w.getframerate()))
        if w.getnchannels() != 1:
            die("必须单声道: %s" % path)
        if w.getsampwidth() != 2:
            die("必须 PCM16: %s" % path)
        n = w.getnframes()
        raw = w.readframes(n)
    a = array.array("h")
    a.frombytes(raw)
    if sys.byteorder != "little":
        a.byteswap()
    if len(a) != n:
        die("WAV 样本数异常: %s" % path)
    return a


def round_half_away(acc):
    """半格远离零：round(acc / 256)。"""
    if acc >= 0:
        return (acc + Q // 2) // Q
    return -((-acc + Q // 2) // Q)


def gain_at(segs, initial, n):
    """segs 按 s 升序，段 {s,g,t,L}；二分找最后一个 s<=n 的段。"""
    lo, hi = 0, len(segs)
    while lo < hi:
        mid = (lo + hi) // 2
        if segs[mid]["s"] <= n:
            lo = mid + 1
        else:
            hi = mid
    if lo == 0:
        return initial
    seg = segs[lo - 1]
    if seg["L"] == 0:
        return seg["t"]
    k = n - seg["s"]
    if k >= seg["L"]:
        return seg["t"]
    return seg["g"] + ((seg["t"] - seg["g"]) * k // seg["L"])


def build_send_segments(send, events_for_send):
    """同帧末条胜（按文件顺序扫描覆盖），再按起帧排序并链式接上旧渐变在 s 的值。"""
    last_by_frame = {}
    for idx, e in enumerate(events_for_send):  # 文件顺序
        last_by_frame[e["frame"]] = e
    timeline = sorted(last_by_frame.values(), key=lambda e: (e["frame"], e.get("_fileIndex", 0)))
    segs = []
    for e in timeline:
        g0 = gain_at(segs, send["gain"], e["frame"])
        segs.append({"s": e["frame"], "g": g0, "t": e["target"], "L": e["length"]})
    return segs


def source_sample(src, n):
    idx = n - src["delay"]
    a = src["samples"]
    if idx < 0 or idx >= len(a):
        return idx, 0, False
    return idx, a[idx], True


def write_s16le(path, values):
    if HAVE_NP and isinstance(values, np.ndarray):
        values.astype("<i2", copy=False).tofile(path)
    else:
        a = array.array("h", (int(v) for v in values))
        if sys.byteorder != "little":
            a.byteswap()
        with open(path, "wb") as f:
            a.tofile(f)


def render_numpy(spec, sources, sends, returns, segs_by_send, out_dir):
    frames = spec["frames"]
    np_sources = {}
    for sid, src in sources.items():
        np_sources[sid] = np.asarray(src["samples"], dtype=np.int64)

    # 每路发送的 Q8 增益曲线
    gain_curves = {}
    for sd in sends:
        segs = segs_by_send[sd["id"]]
        g = np.full(frames, sd["gain"], dtype=np.int64)
        for seg in segs:
            s, g0, t, L = seg["s"], seg["g"], seg["t"], seg["L"]
            if s >= frames:
                continue
            if L == 0:
                g[s:] = t
                continue
            n1 = min(s + L, frames)  # 涂抹 [s, n1)，k=0..L-1（若 n1=s+L 则不含端点，端点由 hold 赋值）
            ks = np.arange(n1 - s, dtype=np.int64)
            g[s:n1] = g0 + ((t - g0) * ks) // L  # int64 整除即向下取整（含负数）
            if s + L < frames:
                g[s + L:] = t
        gain_curves[sd["id"]] = g
        write_s16le(os.path.join(out_dir, "gain-%s.s16le" % sd["id"]), g)

    # 每个源轨的整数延时取样流（轨外补零）
    delayed = {}
    for sid, src in sources.items():
        d = src["delay"]
        x = np_sources[sid]
        ys = np.zeros(frames, dtype=np.int64)
        m = len(x)
        i0 = max(0, -d)
        i1 = min(m, frames - d)
        if i1 > i0:
            ys[d + i0:d + i1] = x[i0:i1]
        delayed[sid] = ys

    for r in returns:
        omit = set(r.get("omit", []))
        acc = np.zeros(frames, dtype=np.int64)
        for sd in sends:
            if sd["source"] in omit:
                continue
            acc += delayed[sd["source"]] * gain_curves[sd["id"]]
        rounded = np.empty(frames, dtype=np.int64)
        pos = acc >= 0
        rounded[pos] = (acc[pos] + Q // 2) // Q
        neg = ~pos
        rounded[neg] = -((-acc[neg] + Q // 2) // Q)
        clipped = np.clip(rounded, PCM_MIN, PCM_MAX).astype("<i2")
        clipped.tofile(os.path.join(out_dir, "mix-%s.s16le" % r["id"]))


def render_pure(spec, sources, sends, returns, segs_by_send, out_dir):
    frames = spec["frames"]
    for sd in sends:
        segs = segs_by_send[sd["id"]]
        gcurve = []
        for n in range(frames):
            gcurve.append(gain_at(segs, sd["gain"], n))
        write_s16le(os.path.join(out_dir, "gain-%s.s16le" % sd["id"]), gcurve)

    for r in returns:
        omit = set(r.get("omit", []))
        chans = []
        for sd in sends:
            if sd["source"] in omit:
                continue
            src = sources[sd["source"]]
            chans.append({
                "samples": src["samples"], "len": len(src["samples"]),
                "delay": src["delay"], "segs": segs_by_send[sd["id"]], "init": sd["gain"],
                "cursor": -1,
            })
        out = array.array("h", [0]) * frames
        for n in range(frames):
            acc = 0
            for ch in chans:
                segs = ch["segs"]
                ci = ch["cursor"]
                while ci + 1 < len(segs) and segs[ci + 1]["s"] <= n:
                    ci += 1
                ch["cursor"] = ci
                if ci < 0:
                    g = ch["init"]
                else:
                    seg = segs[ci]
                    if seg["L"] == 0:
                        g = seg["t"]
                    else:
                        k = n - seg["s"]
                        g = seg["t"] if k >= seg["L"] else seg["g"] + ((seg["t"] - seg["g"]) * k // seg["L"])
                idx = n - ch["delay"]
                smp = ch["samples"][idx] if 0 <= idx < ch["len"] else 0
                acc += smp * g
            v = round_half_away(acc)
            if v < PCM_MIN:
                v = PCM_MIN
            elif v > PCM_MAX:
                v = PCM_MAX
            out[n] = v
        if sys.byteorder != "little":
            out.byteswap()
        with open(os.path.join(out_dir, "mix-%s.s16le" % r["id"]), "wb") as f:
            out.tofile(f)


def build_trace(spec, sources, sends, returns, segs_by_send, probe_frames):
    probes = []
    for n in probe_frames:
        if n < 0 or n >= spec["frames"]:
            continue
        ret_trace = {}
        for r in returns:
            omit = set(r.get("omit", []))
            send_rows = []
            acc = 0
            for sd in sends:
                segs = segs_by_send[sd["id"]]
                g = gain_at(segs, sd["gain"], n)
                idx, smp, in_range = source_sample(sources[sd["source"]], n)
                included = sd["source"] not in omit
                prod = smp * g
                if included:
                    acc += prod
                send_rows.append({
                    "id": sd["id"], "source": sd["source"], "gain": g,
                    "source_frame": idx, "sample": smp, "in_range": in_range,
                    "product": prod, "included": included,
                })
            rounded = round_half_away(acc)
            clipped = max(PCM_MIN, min(PCM_MAX, rounded))
            ret_trace[r["id"]] = {"acc": acc, "rounded": rounded, "clipped": clipped, "sends": send_rows}
        probes.append({"frame": n, "returns": ret_trace})
    return {"frames": spec["frames"], "sample_rate": SR, "numpy": HAVE_NP, "probes": probes}


def default_probe_frames(spec, segs_by_send):
    f = spec["frames"]
    frames = {0, 1, min(11, f - 1), min(12, f - 1), min(13, f - 1), f - 1, f // 2}
    for segs in segs_by_send.values():
        for seg in segs:
            for d in (0, 1, 2, seg["L"] // 2 if seg["L"] else 0, seg["L"]):
                n = seg["s"] + d
                if 0 <= n < f:
                    frames.add(n)
                    if n + 1 < f:
                        frames.add(n + 1)
                    if n - 1 >= 0:
                        frames.add(n - 1)
    return sorted(frames)


def main():
    if len(sys.argv) < 3:
        die("用法: ref_render.py <case_dir> <out_dir> [probe_frame ...]")
    case_dir = os.path.abspath(sys.argv[1])
    out_dir = os.path.abspath(sys.argv[2])
    case_path = os.path.join(case_dir, "case.json")
    if not os.path.isfile(case_path):
        die("找不到 %s" % case_path)
    with open(case_path, "r", encoding="utf-8") as f:
        spec = json.load(f)
    os.makedirs(out_dir, exist_ok=True)

    sources = {}
    for s in spec["sources"]:
        wav_path = os.path.join(case_dir, s["file"])
        sources[s["id"]] = {"id": s["id"], "delay": int(s["delay"]), "samples": load_wav_s16(wav_path)}

    sends = spec["sends"]
    returns = spec["returns"]
    events = spec.get("events", [])
    events_by_send = {}
    for i, e in enumerate(events):
        e2 = dict(e)
        e2["_fileIndex"] = i
        events_by_send.setdefault(e["send"], []).append(e2)

    segs_by_send = {}
    for sd in sends:
        segs_by_send[sd["id"]] = build_send_segments(sd, events_by_send.get(sd["id"], []))

    print("ref_render: numpy=%s frames=%d sources=%d sends=%d returns=%d events=%d"
          % (HAVE_NP, spec["frames"], len(sources), len(sends), len(returns), len(events)),
          file=sys.stderr)

    if HAVE_NP:
        render_numpy(spec, sources, sends, returns, segs_by_send, out_dir)
    else:
        render_pure(spec, sources, sends, returns, segs_by_send, out_dir)

    if len(sys.argv) > 3:
        probes = [int(x) for x in sys.argv[3:]]
    else:
        probes = default_probe_frames(spec, segs_by_send)
    trace = build_trace(spec, sources, sends, returns, segs_by_send, probes)
    with open(os.path.join(out_dir, "trace.json"), "w", encoding="utf-8") as f:
        json.dump(trace, f, ensure_ascii=False, indent=1)
    with open(os.path.join(out_dir, "meta.json"), "w", encoding="utf-8") as f:
        json.dump({"numpy": HAVE_NP, "frames": spec["frames"],
                   "returns": [r["id"] for r in returns],
                   "sends": [s["id"] for s in sends]}, f)
    print("ref_render: 输出到 %s（探针 %d 帧）" % (out_dir, len(probes)), file=sys.stderr)


if __name__ == "__main__":
    main()
