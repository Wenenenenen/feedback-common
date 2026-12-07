#!/usr/bin/env python3
"""Reference implementation for opacity micro-triangle classification trees.

The reference is deliberately independent of the JavaScript page.  All geometry
is done with exact rational arithmetic (fractions.Fraction), so decisions on
texel boundaries never depend on floating point drift.

Conventions (see README):
  * alpha is stored row-major: alpha[j][i], 8-bit, both dimensions <= 256.
  * A cell (i, j) is the half-open texel square [i, i+1) x [j, j+1).
  * The triangle is closed.  A cell is visited exactly when some point of the
    closed triangle belongs to that half-open square; equivalently the set of
    visited cells is {(floor(x), floor(y)) : (x, y) in the closed triangle}.
    Vertices and edges therefore contribute their own cells, while a boundary
    at x = i + 1 or y = j + 1 belongs to the next cell, not this one.
  * Texture indices wrap independently on both axes, including for negative
    cell indices (non-negative remainder).
  * alpha >= threshold means opaque.

CLI:
    python3 -I src/py/opacity_tree.py export <input.json> [--out out.json]
    python3 -I src/py/opacity_tree.py cells <input.json> <face-id> [--depth N]
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from fractions import Fraction

MAX_FACES = 1024
MAX_TEXELS = 256
MAX_DEPTH = 4
MAX_UV = 4096 * 256  # |uv256| per axis


class InputError(ValueError):
    pass


def _require_int(value, what, lo=None, hi=None):
    if isinstance(value, bool) or not isinstance(value, int):
        raise InputError(f"{what} 必须是整数")
    if lo is not None and value < lo:
        raise InputError(f"{what} 不能小于 {lo}")
    if hi is not None and value > hi:
        raise InputError(f"{what} 不能大于 {hi}")
    return value


def validate(doc):
    """Validate an imported document and return a normalised copy."""
    if not isinstance(doc, dict):
        raise InputError("顶层必须是 JSON 对象")

    alpha = doc.get("alpha")
    if not isinstance(alpha, list) or not alpha:
        raise InputError("alpha 必须是非空二维数组")
    if len(alpha) > MAX_TEXELS:
        raise InputError(f"alpha 行数不能超过 {MAX_TEXELS}")
    width = None
    rows = []
    for j, row in enumerate(alpha):
        if not isinstance(row, list) or not row:
            raise InputError(f"alpha 第 {j} 行必须是非空数组")
        if width is None:
            width = len(row)
        if len(row) != width:
            raise InputError("alpha 各行长度必须一致")
        if len(row) > MAX_TEXELS:
            raise InputError(f"alpha 列数不能超过 {MAX_TEXELS}")
        clean = []
        for i, v in enumerate(row):
            clean.append(_require_int(v, f"alpha[{j}][{i}]", 0, 255))
        rows.append(clean)
    height = len(rows)
    width = len(rows[0])

    threshold = _require_int(doc.get("threshold"), "threshold", 0, 255)
    depth = _require_int(doc.get("depth"), "depth", 0, MAX_DEPTH)

    triangles = doc.get("triangles")
    if not isinstance(triangles, list) or not triangles:
        raise InputError("triangles 必须是非空数组")
    if len(triangles) > MAX_FACES:
        raise InputError(f"triangles 不能超过 {MAX_FACES} 个")

    faces = []
    seen_ids = set()
    for index, tri in enumerate(triangles):
        where = f"triangles[{index}]"
        if not isinstance(tri, dict):
            raise InputError(f"{where} 必须是对象")
        ident = _require_int(tri.get("id"), f"{where}.id", 0)
        if ident in seen_ids:
            raise InputError(f"三角形 id {ident} 重复")
        seen_ids.add(ident)
        uv = tri.get("uv256")
        if not isinstance(uv, list) or len(uv) != 3:
            raise InputError(f"{where}.uv256 必须正好有 3 个顶点")
        verts = []
        for k, p in enumerate(uv):
            if not isinstance(p, list) or len(p) != 2:
                raise InputError(f"{where}.uv256[{k}] 必须是两个整数的数组")
            x = _require_int(p[0], f"{where}.uv256[{k}][0]", -MAX_UV, MAX_UV)
            y = _require_int(p[1], f"{where}.uv256[{k}][1]", -MAX_UV, MAX_UV)
            verts.append((Fraction(x, 256), Fraction(y, 256)))
        a, b, c = verts
        area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if area2 == 0:
            raise InputError(f"{where} 三角形退化（面积为零）")
        span_x = max(v[0] for v in verts) - min(v[0] for v in verts)
        span_y = max(v[1] for v in verts) - min(v[1] for v in verts)
        if span_x > width or span_y > height:
            raise InputError(
                f"{where} 每轴跨度必须不超过该轴一个纹理周期 "
                f"(跨度 {float(span_x):.6g} x {float(span_y):.6g}，"
                f"周期 {width} x {height})"
            )
        faces.append({"id": ident, "verts": verts})

    return {
        "alpha": rows,
        "width": width,
        "height": height,
        "threshold": threshold,
        "depth": depth,
        "faces": faces,
    }


def wrap_index(value, size):
    return value % size


def texel_opaque(alpha, width, height, i, j, threshold):
    return alpha[wrap_index(j, height)][wrap_index(i, width)] >= threshold


def triangle_cells(a, b, c):
    """Exact set of half-open cells visited by the closed triangle.

    Returns a list of (i, j) in column-major order (i ascending, then j).
    """
    verts = [a, b, c]
    x_min = min(v[0] for v in verts)
    x_max = max(v[0] for v in verts)
    col_first = math.floor(x_min)
    col_last = math.floor(x_max)
    cells = []

    edges = ((a, b), (b, c), (c, a))
    for i in range(col_first, col_last + 1):
        lo = Fraction(i)
        hi = Fraction(i + 1)
        # (y, x) for every boundary point of the closed triangle inside the
        # closed strip [i, i+1].  x == hi is kept so it can bound the rows, but
        # it never by itself makes the half-open column visited.
        candidates = []
        for x, y in verts:
            if lo <= x <= hi:
                candidates.append((y, x))
        for (x1, y1), (x2, y2) in edges:
            dx = x2 - x1
            if dx == 0:
                # Vertical edge: its endpoints are triangle vertices and were
                # added above.  No interior point can be an extremum.
                continue
            for m in (lo, hi):
                if min(x1, x2) <= m <= max(x1, x2):
                    y = y1 + (y2 - y1) * (m - x1) / dx
                    candidates.append((y, m))
        # The half-open column [i, i+1) must actually contain a point of the
        # triangle, not merely touch it along x = i + 1.
        if not any(x < hi for _, x in candidates):
            continue

        y_min = min(y for y, _ in candidates)
        y_max = max(y for y, _ in candidates)
        row_first = math.floor(y_min)
        if y_max.denominator == 1:
            # Only a point strictly left of x = i+1 (i.e. inside the half-open
            # column) counts as occupying the top row.
            top = int(y_max)
            attained = any(y == y_max and x < hi for y, x in candidates)
            row_last = top if attained else top - 1
        else:
            row_last = math.floor(y_max)

        for j in range(row_first, row_last + 1):
            cells.append((i, j))
    return cells


def classify_cells(cells, model):
    """Return 'T', 'O' or 'M' plus transparent/opaque counts."""
    transparent = 0
    opaque = 0
    for i, j in cells:
        if texel_opaque(model["alpha"], model["width"], model["height"],
                        i, j, model["threshold"]):
            opaque += 1
        else:
            transparent += 1
    if opaque == 0:
        kind = "T"
    elif transparent == 0:
        kind = "O"
    else:
        kind = "M"
    return kind, transparent, opaque


def midpoint(p, q):
    return ((p[0] + q[0]) / 2, (p[1] + q[1]) / 2)


def build_tree(model, a, b, c, depth):
    """Build a classification tree; leaves are 'T'/'O', mixed limit is 'U'.

    The returned node carries geometry for the UI but exports only the
    conventional tree value.
    """
    cells = triangle_cells(a, b, c)
    kind, _, _ = classify_cells(cells, model)

    node = {
        "depth": depth,
        "verts": (a, b, c),
        "cells": cells,
        "kind": kind,
        "children": None,
    }
    if kind in ("T", "O"):
        return node
    if depth >= model["depth"]:
        node["kind"] = "U"
        return node

    ab = midpoint(a, b)
    bc = midpoint(b, c)
    ca = midpoint(c, a)
    node["children"] = [
        build_tree(model, a, ab, ca, depth + 1),
        build_tree(model, ab, b, bc, depth + 1),
        build_tree(model, ca, bc, c, depth + 1),
        build_tree(model, ab, bc, ca, depth + 1),
    ]
    return node


def tree_value(node):
    if node["kind"] in ("T", "O", "U"):
        return node["kind"]
    return [tree_value(child) for child in node["children"]]


def export_document(model):
    faces = []
    for face in model["faces"]:
        a, b, c = face["verts"]
        root = build_tree(model, a, b, c, 0)
        faces.append({"id": face["id"], "tree": tree_value(root)})
    return {
        "threshold": model["threshold"],
        "depth": model["depth"],
        "faces": faces,
    }


def _cell_rows(model, a, b, c):
    rows = []
    for i, j in triangle_cells(a, b, c):
        wi = wrap_index(i, model["width"])
        wj = wrap_index(j, model["height"])
        alpha = model["alpha"][wj][wi]
        rows.append({
            "i": i,
            "j": j,
            "wi": wi,
            "wj": wj,
            "alpha": alpha,
            "opaque": alpha >= model["threshold"],
        })
    return rows


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    p_export = sub.add_parser("export", help="导出全部面的分类树")
    p_export.add_argument("input")
    p_export.add_argument("--out")
    p_cells = sub.add_parser("cells", help="打印某个面原先访问的半开纹素格")
    p_cells.add_argument("input")
    p_cells.add_argument("face_id", type=int)

    args = parser.parse_args(argv)
    try:
        with open(args.input, "r", encoding="utf-8") as handle:
            doc = json.load(handle)
        model = validate(doc)
    except (OSError, json.JSONDecodeError, InputError) as exc:
        print(f"输入错误: {exc}", file=sys.stderr)
        return 2

    if args.command == "export":
        result = export_document(model)
        text = json.dumps(result, ensure_ascii=False, indent=2)
        if args.out:
            with open(args.out, "w", encoding="utf-8") as handle:
                handle.write(text + "\n")
        else:
            print(text)
        return 0

    face = next((f for f in model["faces"] if f["id"] == args.face_id), None)
    if face is None:
        print(f"找不到 id 为 {args.face_id} 的面", file=sys.stderr)
        return 2
    a, b, c = face["verts"]
    print(json.dumps(_cell_rows(model, a, b, c), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
