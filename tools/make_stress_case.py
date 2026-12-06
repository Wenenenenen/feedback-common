#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成 60 秒上限规模的压力案件，用于引擎与参考实现的逐位一致性 + 性能验证：
  frames=2,880,000（48kHz 60s）；8 条源轨（含负延时、短轨补零、近满幅信号）；
  24 路发送（每源 3 路，增益覆盖 Q8 边界与负值）；8 个返送（含空 omit 全集、
  多源排除、全部排除的空混音）；恰好 20,000 条事件
  （含同帧重复末条胜、零长、重叠渐变链式接上、文件末尾迟到的同帧覆盖）。

用法: python3 -I tools/make_stress_case.py [out_dir] [seed]
仅写 out_dir 下的 case.json 与 WAV；不读取任何不可信目录。
"""
import sys
import os
import json
import wave
import array
import math
import random

SR = 48000
FRAMES = 48000 * 60
N_SOURCES = 8
N_SENDS = 24
N_RETURNS = 8
N_EVENTS = 20000


def write_wav(path, samples):
    a = array.array("h", (int(max(-32768, min(32767, v))) for v in samples))
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(a.tobytes())


def gen_source(rng, idx, length):
    """确定性合成信号：若干正弦 + 包络 + 少量 LCG 噪声，幅值覆盖到近满幅。"""
    freqs = [196.0 + idx * 37.0, 392.0 + idx * 11.0, 97.5 + idx * 5.0]
    amps = [11000, 5200, 3000]
    phase = rng.random() * math.tau
    noise_state = (0x1234567 + idx * 7919) & 0xFFFFFFFF
    out = []
    for n in range(length):
        env = 1.0
        # 每 8 秒一个淡入淡出包络，制造幅度变化但不削顶
        t = n / SR
        env = 0.82 + 0.18 * math.sin(math.tau * t / 8.0 + phase)
        v = 0.0
        for f, amp in zip(freqs, amps):
            v += amp * math.sin(math.tau * f * t + phase + n * 0.0)
        noise_state = (noise_state * 1664525 + 1013904223) & 0xFFFFFFFF
        noise = ((noise_state >> 8) / 16777216.0 - 0.5) * 1400
        v = (v + noise) * env
        # 个别源加入周期性强瞬态，帮助暴露延时/对齐错误
        if idx in (0, 7) and (n % 48000) < 240:
            v += 18000 * (1.0 - (n % 48000) / 240.0)
        out.append(v)
    return out


def main():
    out_dir = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join("work", "stress"))
    seed = int(sys.argv[2]) if len(sys.argv) > 2 else 20261207
    os.makedirs(out_dir, exist_ok=True)
    rng = random.Random(seed)

    # ---- 源轨：延时有正有负，两条短轨用于轨外补零 ----
    delays = [0, 12345, -2500, 48000, 0, -50000, 7, -13]
    lengths = [FRAMES, FRAMES, FRAMES, FRAMES, 120000, 200000, FRAMES, FRAMES]
    sources = []
    for i in range(N_SOURCES):
        sid = "s%d" % i
        path = os.path.join(out_dir, "%s.wav" % sid)
        write_wav(path, gen_source(rng, i, lengths[i]))
        sources.append({"id": sid, "file": "%s.wav" % sid, "delay": delays[i]})
        print("source %s delay=%d frames=%d -> %s" % (sid, delays[i], lengths[i], os.path.basename(path)),
              file=sys.stderr)

    # ---- 发送：每源 3 路，初始 Q8 增益遍历边界 ----
    init_gains = [256, 128, 64, -256, 512, -512, 100, 200]
    sends = []
    send_of = {}
    for j in range(N_SENDS):
        src_i = j % N_SOURCES
        group = j // N_SOURCES  # 0..2
        sid = "send-s%d-%d" % (src_i, group)
        g = init_gains[(j + group) % len(init_gains)]
        sends.append({"id": sid, "source": "s%d" % src_i, "gain": g})
        send_of[sid] = {"frame_cursor": rng.randint(0, 2000), "last_frame": None}

    # ---- 返送：各种 omit 组合，r7 排除全部源 => 全零 ----
    omit_plan = [
        [],
        ["s0"],
        ["s1", "s2"],
        ["s3"],
        ["s4", "s5"],
        ["s6", "s7", "s0"],
        ["s7"],
        ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"],
    ]
    returns = [{"id": "ret%d" % i, "omit": omit_plan[i]} for i in range(N_RETURNS)]

    # ---- 事件：总数严格 20000 ----
    # 6 条文件末尾的迟到同帧覆盖；240 组“同帧相邻重复”（每组多 1 条末条胜）；
    # 其余 19754 条为主事件，每路发送取跨 60s 的严格递增随机帧，
    # 渐变长度常大于帧间距 => 大量重叠，考验“旧渐变在当帧的值接上”。
    N_LATE = 6
    N_DUP_PAIRS = 240
    N_PRIMARY = N_EVENTS - N_LATE - N_DUP_PAIRS  # 19754
    base_per_send = N_PRIMARY // N_SENDS          # 823
    counts = [base_per_send] * N_SENDS
    for i in range(N_PRIMARY - base_per_send * N_SENDS):  # 余数分给前几路
        counts[i] += 1

    target_choices = [-512, -511, -256, -128, -64, -32, -1, 0, 1, 32, 64, 128, 192, 256, 300, 511, 512]

    def rand_target():
        if rng.random() < 0.55:
            return rng.choice(target_choices)
        return rng.randint(-512, 512)

    events = []
    primary_keys = []  # (send, frame) 供迟到覆盖选用
    dup_slots = set()
    # 预先挑选哪些主事件带同帧重复（均匀散布到各发送）
    all_primary_positions = []
    pos = 0
    for ci, k in enumerate(counts):
        all_primary_positions.extend(range(pos, pos + k))
        pos += k
    dup_slots = set(rng.sample(all_primary_positions, N_DUP_PAIRS))

    primary_index = 0
    for si, sd in enumerate(sends):
        k = counts[si]
        # 严格递增、散布全片的起帧
        frames = sorted(rng.sample(range(FRAMES), k))
        if si in (0, 7):
            frames[0] = 0  # 两路包含帧 0 起变
        for fr in frames:
            ev = {"frame": fr, "send": sd["id"], "target": rand_target(),
                  "length": 0 if rng.random() < 0.12 else rng.randint(1, 60000)}
            events.append(ev)
            primary_keys.append((sd["id"], fr))
            if primary_index in dup_slots:
                # 同帧第二条，文件位置更靠后 => 去重后末条胜；长度/目标都可能不同
                events.append({"frame": fr, "send": sd["id"], "target": rand_target(),
                               "length": 0 if rng.random() < 0.5 else rng.randint(1, 20000)})
            primary_index += 1

    # 文件末尾追加 6 条迟到覆盖：键复用既有 (send,frame)，但文件位置最晚
    rng.shuffle(primary_keys)
    late = []
    seen = set()
    for sid, frame in primary_keys:
        key = (sid, frame)
        if key in seen:
            continue
        seen.add(key)
        late.append({"frame": frame, "send": sid, "target": rand_target(),
                     "length": rng.choice([0, 1, rng.randint(1, 30000)])})
        if len(late) == N_LATE:
            break
    events.extend(late)
    assert len(events) == N_EVENTS, (len(events), N_EVENTS)

    case = {
        "frames": FRAMES,
        "sources": sources,
        "sends": sends,
        "returns": returns,
        "events": events,
    }
    with open(os.path.join(out_dir, "case.json"), "w", encoding="utf-8") as f:
        json.dump(case, f, ensure_ascii=False)
    print("stress case -> %s : events=%d (late overrides=%d)" % (out_dir, len(events), len(late)), file=sys.stderr)


if __name__ == "__main__":
    main()
