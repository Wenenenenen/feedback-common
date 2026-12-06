#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
reference_oracle.py — masking-bit-auditor 的独立参考实现（仅用 Python 标准库）。

严格按 samples/masking-bit-cases.zip 内 spec.md 的约定逐节实现，
用于与 assets/engine.js 的浏览器/Node 引擎做数值对拍：

    python3 -I tests/reference_oracle.py <wav> <params.json> <out.json>

输出 JSON 同时包含：
  export : spec 第 7 节规定的导出结构
  debug  : 每帧 P / LTg / 候选源及其删减去向 / 分配轮次（供细粒度对拍）

注意：本脚本只读取命令行给出的素材路径；以 `python3 -I` 运行，
避免从素材解压目录导入任何模块。
"""

import json
import math
import struct
import sys
import wave


# ---------------------------------------------------------------- WAV 读取

class WavError(ValueError):
    pass


def read_wav(path):
    """读取 48kHz / 单声道 / 16-bit PCM WAV，返回 (sample_rate, samples[list[float]])。"""
    try:
        wf = wave.open(path, "rb")
    except wave.Error as exc:
        raise WavError("无法解析 WAV：%s" % exc) from exc
    with wf:
        channels = wf.getnchannels()
        width = wf.getsampwidth()
        rate = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)

    if channels != 1:
        raise WavError("仅支持单声道 WAV，当前声道数 = %d" % channels)
    if width != 2:
        raise WavError("仅支持 16 位 PCM WAV，当前位宽 = %d" % (width * 8))
    if rate != 48000:
        raise WavError("仅支持 48000 Hz 采样率，当前 = %d Hz" % rate)
    if nframes / rate > 60.0 + 1e-9:
        raise WavError("音频最长 60 秒，当前 %.2f 秒" % (nframes / rate))
    if len(raw) < 2:
        raise WavError("WAV 不含音频样本")

    count = len(raw) // 2
    samples = [struct.unpack_from("<h", raw, 2 * i)[0] / 32768.0 for i in range(count)]
    return rate, samples


# ---------------------------------------------------------------- FFT（基 2 迭代）

def fft_radix2(re, im):
    n = len(re)
    if n & (n - 1):
        raise ValueError("FFT 长度必须是 2 的幂")
    # 位逆序
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            re[i], re[j] = re[j], re[i]
            im[i], im[j] = im[j], im[i]
    length = 2
    while length <= n:
        half = length >> 1
        ang = -2.0 * math.pi / length
        wr = math.cos(ang)
        wi = math.sin(ang)
        for start in range(0, n, length):
            cr, ci = 1.0, 0.0
            for k in range(start, start + half):
                tr = re[k + half] * cr - im[k + half] * ci
                ti = re[k + half] * ci + im[k + half] * cr
                re[k + half] = re[k] - tr
                im[k + half] = im[k] - ti
                re[k] += tr
                im[k] += ti
                ncr = cr * wr - ci * wi
                nci = cr * wi + ci * wr
                cr, ci = ncr, nci
        length <<= 1


# ---------------------------------------------------------------- 核心模型

def subband_ranges(params):
    if "subbands" in params and params["subbands"]:
        return [tuple(r) for r in params["subbands"]]
    ranges = []
    for sb in range(31):
        ranges.append((sb * 8 + 1, sb * 8 + 8))
    ranges.append((249, 255))
    return ranges


def upgrade_cost(table, a, b, header_bits, spf):
    return (table[b]["bits_per_sample"] - table[a]["bits_per_sample"]) * spf + (
        header_bits if table[a]["bits_per_sample"] == 0 else 0
    )


def extract_spectrum(frame, params, window):
    nfft = params["fft_size"]
    re = [0.0] * nfft
    im = [0.0] * nfft
    for n in range(nfft):
        re[n] = frame[n] * window[n]
    fft_radix2(re, im)
    p = [0.0] * 256
    n2 = float(nfft * nfft)
    for k in range(1, 256):
        mag2 = re[k] * re[k] + im[k] * im[k]
        p[k] = max(-200.0, 96.0 + 10.0 * math.log10(mag2 / n2 + 1e-30))
    return p


def tonal_offsets(k):
    if 3 <= k <= 62:
        return (-2, 2)
    if 63 <= k <= 126:
        return (-3, -2, 2, 3)
    if 127 <= k <= 249:
        return (-6, -5, -4, -3, -2, 2, 3, 4, 5, 6)
    return ()


def extract_sources(p, params):
    """返回 (candidates, consumed)；candidate 为 dict（含提取阶段信息）。"""
    consumed = [False] * 256
    candidates = []

    # --- 音调峰 ---
    for k in range(3, 250):  # 3..249
        js = tonal_offsets(k)
        is_peak = p[k] > p[k - 1] and p[k] >= p[k + 1]
        if is_peak and all(p[k] - p[k + j] >= 7.0 for j in js):
            ptm = 10.0 * math.log10(
                10.0 ** (p[k - 1] / 10.0) + 10.0 ** (p[k] / 10.0) + 10.0 ** (p[k + 1] / 10.0)
            )
            consumed[k - 1] = consumed[k] = consumed[k + 1] = True
            candidates.append(
                {
                    "id": "tonal@%d" % k,
                    "index": k,
                    "spl": ptm,
                    "type": "tonal",
                    "stage": "extracted",
                    "consumed_lines": [k - 1, k, k + 1],
                }
            )

    # --- 非音调源（逐临界带）---
    for bi, (lo, hi) in enumerate(params["critical_bands"]):
        u = [k for k in range(lo, hi + 1) if not consumed[k]]
        if not u:
            continue
        pnm = 10.0 * math.log10(sum(10.0 ** (p[k] / 10.0) for k in u))
        mean_ln = sum(math.log(k) for k in u) / len(u)
        kbar = int(math.floor(math.exp(mean_ln) + 0.5))
        kbar = max(lo, min(hi, kbar))
        candidates.append(
            {
                "id": "nontonal@%d" % kbar,
                "index": kbar,
                "spl": pnm,
                "type": "non_tonal",
                "stage": "extracted",
                "band": bi,
                "lines": u,
            }
        )
    return candidates, consumed


def winner(a, b):
    """邻近淘汰的保留判定，返回应保留的源。"""
    if abs(a["spl"] - b["spl"]) <= 1e-12:
        if a["index"] != b["index"]:
            return a if a["index"] < b["index"] else b
        # 索引仍相同：tonal 优先
        return a if a["type"] == "tonal" else b
    return a if a["spl"] > b["spl"] else b


def prune_sources(candidates, params, disabled_ids):
    """听阈过滤 + 手动禁用 + 0.5 Bark 邻近淘汰。返回 (active, audit_all)。

    audit_all 按输入候选顺序给出每个源的最终状态：
    active / disabled / below_ltq / eliminated（含 eliminated_by）。
    """
    bark = params["bark"]
    ltq = params["ltq"]
    audit_all = []

    alive = []
    for c in candidates:
        c2 = dict(c)
        if c["id"] in disabled_ids:
            c2["status"] = "disabled"
            audit_all.append(c2)
            continue
        if c["spl"] < ltq[c["index"]]:
            c2["status"] = "below_ltq"
            audit_all.append(c2)
            continue
        c2["status"] = "active"
        alive.append(c2)
        audit_all.append(c2)

    # 排序：index 升序，同 index tonal 优先
    alive.sort(key=lambda c: (c["index"], 0 if c["type"] == "tonal" else 1))

    while True:
        conflict = None
        for i in range(len(alive) - 1):
            a, b = alive[i], alive[i + 1]
            if bark[b["index"]] - bark[a["index"]] < 0.5:
                conflict = (i, a, b)
                break
        if conflict is None:
            break
        i, a, b = conflict
        keep = winner(a, b)
        lose = b if keep is a else a
        # lose 与 audit_all 中早先追加的是同一个 dict 引用，原地更新即可
        lose["status"] = "eliminated"
        lose["eliminated_by"] = keep["id"]
        lose["eliminated_by_spl"] = keep["spl"]
        alive.pop(i if lose is a else i + 1)

    return alive, audit_all


def spreading_curves(p, active, params):
    bark = params["bark"]
    ltq = params["ltq"]
    ltg = [0.0] * 256
    source_curves = []
    for j in active:
        jb = bark[j["index"]]
        splj = j["spl"]
        if j["type"] == "tonal":
            av = -1.525 - 0.275 * jb - 4.5
        else:
            av = -1.525 - 0.175 * jb - 0.5
        tcurve = [None] * 256
        for i in range(1, 256):
            dz = bark[i] - jb
            if -3.0 <= dz < 8.0:
                if dz < -1.0:
                    vf = 17.0 * (dz + 1.0) - (0.4 * splj + 6.0)
                elif dz < 0.0:
                    vf = (0.4 * splj + 6.0) * dz
                elif dz < 1.0:
                    vf = -17.0 * dz
                else:
                    vf = -(dz - 1.0) * (17.0 - 0.15 * splj) - 17.0
                t = splj + av + vf
                tcurve[i] = t
        source_curves.append({"id": j["id"], "T": tcurve})

    for i in range(1, 256):
        acc = 10.0 ** (ltq[i] / 10.0)
        for sc in source_curves:
            t = sc["T"][i]
            if t is not None:
                acc += 10.0 ** (t / 10.0)
        ltg[i] = 10.0 * math.log10(acc)
    return ltg, source_curves


def compute_smr(p, ltg, ranges):
    smr = []
    for lo, hi in ranges:
        smr.append(max(p[k] for k in range(lo, hi + 1)) - min(ltg[k] for k in range(lo, hi + 1)))
    return smr


def allocate(smr, params, budget):
    table = sorted(params["alloc_table"], key=lambda t: t["bits_per_sample"])
    lmax = len(table) - 1
    spf = params["samples_per_subband_frame"]
    header = params["header_bits"]
    idx = [0] * 32
    rem = float(budget)
    used = 0
    trace = []

    while True:
        candidates = []
        for sb in range(32):
            if idx[sb] < lmax:
                cost = upgrade_cost(table, idx[sb], idx[sb] + 1, header, spf)
                if cost <= rem:
                    mnr = table[idx[sb]]["snr_db"] - smr[sb]
                    candidates.append({"sb": sb, "cost": cost, "mnr": mnr})
        if not candidates:
            break
        best = candidates[0]
        for c in candidates[1:]:
            if c["mnr"] < best["mnr"] - 1e-12:
                best = c
            elif abs(c["mnr"] - best["mnr"]) <= 1e-12 and c["sb"] < best["sb"]:
                best = c
        sb = best["sb"]
        a = idx[sb]
        cost = upgrade_cost(table, a, a + 1, header, spf)
        trace.append(
            {
                "round": len(trace) + 1,
                "sb": sb,
                "from_level": a,
                "to_level": a + 1,
                "from_bits": table[a]["bits_per_sample"],
                "to_bits": table[a + 1]["bits_per_sample"],
                "cost": cost,
                "mnr_before": table[a]["snr_db"] - smr[sb],
                "rem_before": rem,
            }
        )
        idx[sb] = a + 1
        rem -= cost
        used += cost

    final_mnr = [table[idx[sb]]["snr_db"] - smr[sb] for sb in range(32)]
    return {
        "alloc_level": idx,
        "bits_used": used,
        "bits_remaining": rem,
        "min_mnr": min(final_mnr),
        "mnr": final_mnr,
        "trace": trace,
    }


def analyze_track(samples, params, budget=None, disabled_by_frame=None, with_curves=True):
    n = len(samples)
    hop = params["hop_size"]
    nfft = params["fft_size"]
    if budget is None:
        budget = params["default_frame_bit_budget"]
    disabled_by_frame = disabled_by_frame or {}
    frame_count = (n + hop - 1) // hop  # ceil(N/hop)，等价于 m*hop < N 的帧数
    window = [0.5 * (1.0 - math.cos(2.0 * math.pi * n_ / nfft)) for n_ in range(nfft)]
    ranges = subband_ranges(params)

    frames_export = []
    frames_debug = []
    for m in range(frame_count):
        start = m * hop
        frame = [0.0] * nfft
        for q in range(nfft):
            pos = start + q
            if pos < n:
                frame[q] = samples[pos]
        p = extract_spectrum(frame, params, window)
        candidates, consumed = extract_sources(p, params)
        disabled = set(disabled_by_frame.get(m, []))
        active, audit_all = prune_sources(candidates, params, disabled)
        ltg, curves = spreading_curves(p, active, params) if with_curves else (
            spreading_curves(p, active, params)[0], []
        )
        smr = compute_smr(p, ltg, ranges)
        alloc = allocate(smr, params, budget)

        frames_export.append(
            {
                "frame_index": m,
                "maskers": [
                    {"index": c["index"], "spl": c["spl"], "type": c["type"]} for c in active
                ],
                "smr": smr,
                "alloc_level": alloc["alloc_level"],
                "bits_used": alloc["bits_used"],
                "bits_remaining": alloc["bits_remaining"],
                "min_mnr": alloc["min_mnr"],
            }
        )
        frames_debug.append(
            {
                "frame_index": m,
                "start_sample": start,
                "P": p,
                "LTg": ltg,
                "smr": smr,
                "mnr": alloc["mnr"],
                "alloc": alloc,
                "candidates": audit_all,
                "active_ids": [c["id"] for c in active],
                **({"curves": curves} if with_curves else {}),
                "consumed": consumed,
            }
        )

    export = {
        "sample_rate": params.get("sample_rate", 48000),
        "frame_count": frame_count,
        "frame_bit_budget": budget,
        "frames": frames_export,
    }
    return export, {"frames": frames_debug, "subbands": ranges}


def main(argv):
    if len(argv) not in (4, 5):
        print("usage: reference_oracle.py <wav> <params.json> <out.json> [compact]", file=sys.stderr)
        return 2
    wav_path, params_path, out_path = argv[1], argv[2], argv[3]
    compact = len(argv) == 5 and argv[4] == "compact"
    with open(params_path, "r", encoding="utf-8") as f:
        params = json.load(f)
    rate, samples = read_wav(wav_path)
    params["sample_rate"] = rate
    export, debug = analyze_track(samples, params, with_curves=not compact)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({"export": export, "debug": debug}, f, ensure_ascii=False, indent=1)
    print(
        "oracle ok: %d frames, %.2fs audio, budget=%s, compact=%s -> %s"
        % (export["frame_count"], len(samples) / rate, export["frame_bit_budget"], compact, out_path)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
