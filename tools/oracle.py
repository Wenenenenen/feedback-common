#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""polarized-film-reel 的独立预言机（Python 参考实现）。

严格按照 samples/polarized-film.json 中 format 字段给出的复振幅式：

  c = cos(axis), s = sin(axis)          # axis 为角度
  主轴分量   p = c*ex + s*ey            # 主轴方向 (c, s)
  横轴分量   q = -s*ex + c*ey           # 横轴方向 (-s, c)
  p' = a*p, q' = b*q                    # a/b 为复振幅透射系数 [re, im]
  ex' = c*p' - s*q'                     # 转回屏幕轴
  ey' = s*p' + c*q'
  I = |ex|^2 + |ey|^2

片框 [x0,y0,x1,y1] 为左上原点、左闭右开整数坐标；像素 (x,y) 取中心 (x+0.5,y+0.5)。
命中片按 (z 升序, id 升序) 排列；光源框同理决定该光源在该像素是否存在。
不同光源只把最终强度相加（本实现同时给出各阶段的分束强度与合计强度供核对）。

用法：
  python3 -I tools/oracle.py samples/polarized-film.json --pixel 5,3
  python3 -I tools/oracle.py model.json --grid
  python3 -I tools/oracle.py model.json --all
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from typing import Any


def _complex(pair: Any) -> complex:
    return complex(float(pair[0]), float(pair[1]))


def box_contains(box: list[float], x: int, y: int) -> bool:
    """像素索引 (x, y) 的中心 (x+0.5, y+0.5) 是否落在左闭右开框内。"""
    x0, y0, x1, y1 = box
    cx, cy = x + 0.5, y + 0.5
    return x0 <= cx < x1 and y0 <= cy < y1


def ordered_films(model: dict[str, Any], x: int, y: int) -> list[dict[str, Any]]:
    hits = [f for f in model["films"] if box_contains(f["box"], x, y)]
    hits.sort(key=lambda f: (f["z"], f["id"]))
    return hits


def apply_film(ex: complex, ey: complex, film: dict[str, Any]) -> tuple[complex, complex]:
    """两个屏幕轴复分量一起通过一片轴向光学片。"""
    theta = math.radians(float(film["axis"]))
    c, s = math.cos(theta), math.sin(theta)
    a = _complex(film["a"])
    b = _complex(film["b"])

    p = c * ex + s * ey          # 平行主轴分量
    q = -s * ex + c * ey         # 垂直（横）轴分量
    p1 = a * p
    q1 = b * q
    return c * p1 - s * q1, s * p1 + c * q1


def intensity(ex: complex, ey: complex) -> float:
    return abs(ex) ** 2 + abs(ey) ** 2


def _stage(film_id: int | None, ex: complex, ey: complex) -> dict[str, Any]:
    return {
        "filmId": film_id,
        "ex": [ex.real, ex.imag],
        "ey": [ey.real, ey.imag],
        "I": intensity(ex, ey),
    }


def trace_pixel(model: dict[str, Any], x: int, y: int) -> dict[str, Any]:
    """单个像素上每束光（每个光源）的完整逐片轨迹。"""
    hits = ordered_films(model, x, y)
    beams: list[dict[str, Any]] = []
    final_total = 0.0

    for src in model.get("sources", []):
        if not box_contains(src["box"], x, y):
            continue  # 该光源的框不覆盖此像素：此束光不存在
        ex = _complex(src["ex"])
        ey = _complex(src["ey"])
        stages = [_stage(None, ex, ey)]  # 第 0 阶段：光源初始分量
        for film in hits:
            ex, ey = apply_film(ex, ey, film)
            stages.append(_stage(film["id"], ex, ey))
        beam_final = intensity(ex, ey)
        final_total += beam_final  # 不同光源只加最终强度
        beams.append(
            {
                "sourceId": src["id"],
                "stages": stages,
                "finalIntensity": beam_final,
            }
        )

    combined = [
        sum(beam["stages"][k]["I"] for beam in beams)
        for k in range(len(hits) + 1)
    ]
    return {
        "x": x,
        "y": y,
        "hitIds": [f["id"] for f in hits],
        "hitOrder": [{"id": f["id"], "z": f["z"], "axis": f["axis"]} for f in hits],
        "beams": beams,
        "combinedIntensity": combined,
        "finalIntensity": final_total,
        "active": len(beams) > 0,
    }


def grid(model: dict[str, Any]) -> dict[str, Any]:
    w, h = model["canvas"]
    final = [
        trace_pixel(model, x, y)["finalIntensity"]
        for y in range(h)
        for x in range(w)
    ]
    return {"width": w, "height": h, "finalIntensity": final}


def all_traces(model: dict[str, Any]) -> dict[str, Any]:
    w, h = model["canvas"]
    traces = [trace_pixel(model, x, y) for y in range(h) for x in range(w)]
    return {"width": w, "height": h, "traces": traces}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="polarized-film-reel 独立预言机")
    ap.add_argument("model", help="模型 JSON 路径")
    ap.add_argument("--pixel", help="只输出某像素轨迹，形如 x,y")
    ap.add_argument("--grid", action="store_true", help="输出全画布最终强度数组（行优先）")
    ap.add_argument("--all", action="store_true", help="输出全部像素完整轨迹")
    args = ap.parse_args(argv)

    with open(args.model, "r", encoding="utf-8") as fh:
        model = json.load(fh)

    if args.pixel:
        xs, ys = args.pixel.split(",")
        print(json.dumps(trace_pixel(model, int(xs), int(ys)), ensure_ascii=False, indent=2))
    elif args.grid:
        print(json.dumps(grid(model), ensure_ascii=False))
    elif args.all:
        print(json.dumps(all_traces(model), ensure_ascii=False))
    else:
        # 默认：样片两个代表性像素 + 全网格摘要
        w, h = model["canvas"]
        g = grid(model)["finalIntensity"]
        print(json.dumps(
            {
                "canvas": model["canvas"],
                "samplePixels": {
                    "center-inside": trace_pixel(model, min(5, w - 1), min(3, h - 1)),
                    "outside-waveplate": trace_pixel(model, 0, 0),
                },
                "gridMin": min(g),
                "gridMax": max(g),
                "grid": g,
            },
            ensure_ascii=False,
            indent=2,
        ))
    return 0


if __name__ == "__main__":
    sys.exit(main())
