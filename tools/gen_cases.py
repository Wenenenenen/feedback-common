#!/usr/bin/env python3
# -*- coding: utf-8">
"""
生成对拍用例（WAV + 配置）。脚本本身可信，输出到 tests-data/（与不可信样本隔离）。
以 python3 -I 运行。
"""
import json
import os
import random
import struct
import wave

OUT = os.path.join(os.path.dirname(__file__), "..", "tests-data")
RATE = 48000


def write_wav(path, channels, pcm):
    n = len(pcm[0])
    with wave.open(path, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(RATE)
        buf = bytearray(n * channels * 2)
        for i in range(n):
            for ch in range(channels):
                struct.pack_into("<h", buf, (i * channels + ch) * 2, pcm[ch][i])
        w.writeframes(bytes(buf))


def rand_curve(rng, nodes_min=2, nodes_max=10):
    k = rng.randint(nodes_min, nodes_max)
    xs = sorted(rng.sample(range(-524288, 524289), k))
    nodes = []
    for x in xs:
        l = rng.randint(-65536, 65536)
        # 一半概率制造 L/R 不同的跳变
        r = rng.randint(-65536, 65536) if rng.random() < 0.5 else l
        nodes.append([x, l, r])
    return nodes


def gen_case(name, seed, frames, channels, n_curves, n_events, extreme=False):
    rng = random.Random(seed)
    pcm = []
    for ch in range(channels):
        if extreme:
            # 满幅、直流、阶跃交替，制造折叠与饱和
            seq = []
            for i in range(frames):
                pick = i % 4
                seq.append([32767, -32768, 0, rng.randint(-32768, 32767)][pick])
            pcm.append(seq)
        else:
            # 混合正弦 + 噪声，含少量满幅点
            seq = []
            for i in range(frames):
                v = int(20000 * math_sin(2 * 3.141592653589793 * 440 * i / RATE)
                        + rng.randint(-4000, 4000))
                if rng.random() < 0.01:
                    v = rng.choice([-32768, 32767])
                seq.append(max(-32768, min(32767, v)))
            pcm.append(seq)
    curves = [rand_curve(rng) for _ in range(n_curves)]
    events = []
    for i in range(n_events):
        fr = rng.randint(0, frames - 1)
        ev = {"frame": fr}
        choice = rng.randint(0, 3)
        if choice in (0, 2):
            ev["curve"] = rng.randint(0, n_curves)   # 含 0 号恒等
        if choice in (1, 2):
            ev["gain"] = rng.randint(1, 1048576)
        if choice == 3 or rng.random() < 0.15:
            ev["reset"] = True
        events.append(ev)
    # 故意乱序；同帧制造多条，验证稳定排序与文件顺序
    rng.shuffle(events)
    cfg = {"curves": curves, "events": events}
    d = os.path.join(OUT, name)
    os.makedirs(d, exist_ok=True)
    write_wav(os.path.join(d, "in.wav"), channels, pcm)
    with open(os.path.join(d, "config.json"), "w", encoding="utf-8") as f:
        json.dump(cfg, f)
    print(name, "frames=%d ch=%d curves=%d events=%d" %
          (frames, channels, n_curves, n_events))


def math_sin(x):
    import math
    return math.sin(x)


def main():
    os.makedirs(OUT, exist_ok=True)
    gen_case("tiny-mono", 1, 48, 1, 2, 6)                       # 1ms 级短轨
    gen_case("tiny-stereo-reset", 2, 96, 2, 3, 10, extreme=True)
    gen_case("mid-mono", 3, 48000, 1, 8, 500)                   # 1 秒
    gen_case("mid-stereo", 4, 96000, 2, 16, 2000)               # 2 秒，满曲线数
    gen_case("extreme-stereo", 5, 120000, 2, 4, 300, extreme=True)
    gen_case("big-mono", 6, 2400000, 1, 16, 20000)              # 50 秒，满事件数
    gen_case("max-stereo", 7, 2880000, 2, 16, 20000, extreme=True)  # 60 秒满额


if __name__ == "__main__":
    main()
