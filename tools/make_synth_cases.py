#!/usr/bin/env python3
"""生成浏览器 E2E 用的合成案例（对应题面验收点 AP1 / AP2+AP4）。

输出到 --out 目录：
  ap1-delay.zip          AP1：两轨 5 帧 [4,8,12,16,20]，延时 +2/-2，渲染 7 帧
  ap1-files/             同上的散文件目录（case.json + a.wav + b.wav），测多文件导入
  ap2-ramp.zip           AP2/AP4：恒 256 源，同帧末条 + 渐变接续，区间 [6,10) = 32,0,-32,-64
运行：python3 -I tools/make_synth_cases.py --out work/browser-cases
"""
from __future__ import annotations

import argparse
import array
import json
import sys
import wave
import zipfile
from pathlib import Path

RATE = 48000
FRAMES_60S = RATE * 60


def write_wav(path: Path, samples: list[int]) -> None:
    with wave.open(str(path), "wb") as w:
        w.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        # 大样本用 array 打包，避免 struct.pack(*samples) 的海量参数
        arr = array.array("h", samples)
        if sys.byteorder != "little":
            arr.byteswap()
        w.writeframes(arr.tobytes())


def ap1_case() -> dict:
    return {
        "frames": 7,
        "sources": [
            {"id": "a", "file": "a.wav", "delay": 2},
            {"id": "b", "file": "b.wav", "delay": -2},
        ],
        "sends": [
            {"id": "sa", "source": "a", "gain": 256},
            {"id": "sb", "source": "b", "gain": 256},
        ],
        "returns": [{"id": "r", "omit": []}],
        "events": [],
    }


def ap2_case() -> dict:
    return {
        "frames": 10,
        "sources": [{"id": "v", "file": "v.wav", "delay": 0}],
        "sends": [{"id": "m", "source": "v", "gain": 256}],
        "returns": [
            {"id": "r", "omit": []},
            {"id": "mute", "omit": ["v"]},
        ],
        "events": [
            {"frame": 5, "send": "m", "target": 400, "length": 0},
            {"frame": 2, "send": "m", "target": -256, "length": 8},
            {"frame": 5, "send": "m", "target": -64, "length": 4},
        ],
    }


def ap5_case() -> dict:
    """60 秒恒定码值 256 源 + 20000 条零长瞬切（帧 = 144*i，偶 +256 / 奇 -256）。"""
    events = [
        {"frame": 144 * i, "send": "big",
         "target": 256 if i % 2 == 0 else -256, "length": 0}
        for i in range(20000)
    ]
    return {
        "frames": FRAMES_60S,
        "sources": [{"id": "s", "file": "s.wav", "delay": 0}],
        "sends": [{"id": "big", "source": "s", "gain": 256}],
        "returns": [{"id": "r", "omit": []}],
        "events": events,
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    vals = [4, 8, 12, 16, 20]
    ap1_dir = out / "ap1-files"
    ap1_dir.mkdir(exist_ok=True)
    (ap1_dir / "case.json").write_text(json.dumps(ap1_case(), ensure_ascii=False, indent=2), encoding="utf-8")
    write_wav(ap1_dir / "a.wav", vals)
    write_wav(ap1_dir / "b.wav", vals)
    with zipfile.ZipFile(out / "ap1-delay.zip", "w", zipfile.ZIP_DEFLATED) as z:
        z.write(ap1_dir / "case.json", "case.json")
        z.write(ap1_dir / "a.wav", "a.wav")
        z.write(ap1_dir / "b.wav", "b.wav")

    ap2_dir = out / "ap2-files"
    ap2_dir.mkdir(exist_ok=True)
    (ap2_dir / "case.json").write_text(json.dumps(ap2_case(), ensure_ascii=False, indent=2), encoding="utf-8")
    write_wav(ap2_dir / "v.wav", [256] * 10)
    with zipfile.ZipFile(out / "ap2-ramp.zip", "w", zipfile.ZIP_DEFLATED) as z:
        z.write(ap2_dir / "case.json", "case.json")
        z.write(ap2_dir / "v.wav", "v.wav")

    ap5_dir = out / "ap5-files"
    ap5_dir.mkdir(exist_ok=True)
    (ap5_dir / "case.json").write_text(json.dumps(ap5_case(), ensure_ascii=False), encoding="utf-8")
    write_wav(ap5_dir / "s.wav", [256] * FRAMES_60S)
    with zipfile.ZipFile(out / "ap5-perf.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        z.write(ap5_dir / "case.json", "case.json")
        z.write(ap5_dir / "s.wav", "s.wav")

    print("synthetic cases written to", out)


if __name__ == "__main__":
    main()
