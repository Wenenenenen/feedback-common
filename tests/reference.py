#!/usr/bin/env python3
"""独立参考实现：嵌套房间裁区求值（朴素逐格递归）。

与 src/engine.js 的实现路径刻意不同：
  - 栅格化：逐格、逐记录递归求值，不做区域矩形裁剪；
  - 校验：独立的 DFS 找环、O(n^2) 重叠检查。
仅用于模糊测试对照。运行：python3 -I tests/reference.py（由 fuzz 调用）。
"""
import json
import re
import sys

COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")

# 正向线性系数表（与题目语义一致，独立写出）
def linear(mirror, q):
    # 基础 R（逆时针 90）: (x,y)->(-y,x)
    def R(x, y):
        return -y, x
    def transform(lx, ly):
        x, y = lx, ly
        if mirror:
            x = -x
        for _ in range(q % 4):
            x, y = R(x, y)
        return x, y
    # 用单位基向量求线性系数：g = M*l + t，M 由 M*(1,0)、M*(0,1) 给出
    a, c = transform(1, 0)
    b, d = transform(0, 1)
    return a, b, c, d


def fwd_point(rec, lx, ly):
    a, b, c, d = linear(rec["mirrorX"], rec["quarterTurns"])
    tx, ty = rec["origin"]
    return a * lx + b * ly + tx, c * lx + d * ly + ty


def inv_point(rec, gx, gy):
    a, b, c, d = linear(rec["mirrorX"], rec["quarterTurns"])
    tx, ty = rec["origin"]
    px, py = gx - tx, gy - ty
    # 带符号正交阵的逆 = 转置
    return a * px + c * py, b * px + d * py


def map_box(rec, box):
    x0, y0, x1, y1 = box
    pts = [(x0, y0), (x1 - 1, y0), (x0, y1 - 1), (x1 - 1, y1 - 1)]
    xs, ys = [], []
    for p in pts:
        gx, gy = fwd_point(rec, *p)
        xs.append(gx)
        ys.append(gy)
    return [min(xs), min(ys), max(xs) + 1, max(ys) + 1]


def in_box(box, x, y):
    return box[0] <= x < box[2] and box[1] <= y < box[3]


def intersect(a, b):
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[2], b[2]), min(a[3], b[3])
    return [x0, y0, x1, y1] if x1 > x0 and y1 > y0 else None


def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def validate(case):
    """返回 (errors_code_set, cycle_edges, normalized_rooms)。"""
    codes = set()
    rooms = {r["id"]: r for r in case["rooms"]}
    if case["root"] not in rooms:
        codes.add("missing-root")
    if len(case["rooms"]) > 512:
        codes.add("limit")
    if sum(len(r["records"]) for r in case["rooms"]) > 60000:
        codes.add("limit")
    norm = {}
    for rid, room in rooms.items():
        b = room["bounds"]
        if not (len(b) == 4 and all(is_int(v) for v in b) and b[2] > b[0] and b[3] > b[1]):
            codes.add("schema")
            continue
        recs = []
        for i, rr in enumerate(room["records"]):
            op = rr.get("op")
            if op in ("paint", "erase"):
                w = rr.get("w", 1)
                h = rr.get("h", 1)
                if not (is_int(rr.get("x")) and is_int(rr.get("y")) and
                        is_int(w) and is_int(h) and w > 0 and h > 0):
                    codes.add("schema")
                    continue
                box = [rr["x"], rr["y"], rr["x"] + w, rr["y"] + h]
                if op == "paint" and not (isinstance(rr.get("color"), str) and COLOR_RE.match(rr["color"])):
                    codes.add("schema")
                    continue  # 与 JS 引擎一致：非法记录整条丢弃
                if not (box[0] >= b[0] and box[1] >= b[1] and box[2] <= b[2] and box[3] <= b[3]):
                    codes.add("out-of-bounds")
                recs.append({**rr, "box": box})
            elif op == "ref":
                origin = rr.get("origin")
                q = rr.get("quarterTurns", 0)
                if (not isinstance(rr.get("room"), str) or not (isinstance(origin, list) and len(origin) == 2
                        and all(is_int(v) for v in origin)) or not is_int(q)):
                    codes.add("schema")
                    continue
                if rr["room"] not in rooms:
                    codes.add("missing-ref")
                    recs.append({**rr, "box": None, "ok": False})
                    continue
                rec = {**rr, "quarterTurns": q % 4, "mirrorX": bool(rr.get("mirrorX", False)), "ok": True}
                rec["box"] = map_box(rec, rooms[rr["room"]]["bounds"])
                if not (rec["box"][0] >= b[0] and rec["box"][1] >= b[1] and
                        rec["box"][2] <= b[2] and rec["box"][3] <= b[3]):
                    codes.add("out-of-bounds")
                recs.append(rec)
            else:
                codes.add("schema")
                continue
        norm[rid] = {"bounds": b, "records": recs}

    # 重叠：ref × ref，朴素 O(n^2)
    for rid, room in norm.items():
        refs = [r for r in room["records"] if r["op"] == "ref" and r["box"]]
        for i in range(len(refs)):
            for j in range(i + 1, len(refs)):
                if intersect(refs[i]["box"], refs[j]["box"]):
                    codes.add("overlap")

    # 找环：Kosaraju 强连通分量（与 JS 侧 Tarjan 独立的另一套算法）
    # 环内引用 = 两端同属一个“有环节点集合”的边（自环也算）
    succ = {rid: [rr["room"] for rr in room["records"]
                  if rr["op"] == "ref" and rr.get("ok")] for rid, room in norm.items()}
    visited = set()
    order = []

    def dfs1(u):
        stack = [(u, 0)]
        visited.add(u)
        while stack:
            node, i = stack[-1]
            if i < len(succ[node]):
                w = succ[node][i]
                stack[-1] = (node, i + 1)
                if w not in visited:
                    visited.add(w)
                    stack.append((w, 0))
            else:
                order.append(node)
                stack.pop()

    for rid in norm:
        if rid not in visited:
            dfs1(rid)
    pred = {rid: [] for rid in norm}
    for u, vs in succ.items():
        for w in vs:
            pred[w].append(u)
    comp = {}
    cid = 0
    for start in reversed(order):
        if start in comp:
            continue
        stack = [start]
        comp[start] = cid
        while stack:
            u = stack.pop()
            for w in pred[u]:
                if w not in comp:
                    comp[w] = cid
                    stack.append(w)
        cid += 1
    comp_size = {}
    for c in comp.values():
        comp_size[c] = comp_size.get(c, 0) + 1
    # 含环节点：属于多节点 SCC，或自身存在自环边
    cyclic_nodes = {rid for rid, c in comp.items() if comp_size[c] > 1}
    for rid, room in norm.items():
        if any(rr["op"] == "ref" and rr.get("ok") and rr["room"] == rid for rr in room["records"]):
            cyclic_nodes.add(rid)

    # 与 JS 引擎（Tarjan + 含环节点集合）同口径：
    # 两端都是含环节点的边一律标记（含自环、SCC 内边、含环节点之间的跨 SCC 边）
    cycle_edges = set()
    for rid, room in norm.items():
        for i, rr in enumerate(room["records"]):
            if rr["op"] != "ref" or not rr.get("ok"):
                continue
            tid = rr["room"]
            if rid in cyclic_nodes and tid in cyclic_nodes:
                cycle_edges.add((rid, i))
    if cycle_edges:
        codes.add("cycle")
    return codes, frozenset(cycle_edges), norm


def render(case, win):
    codes, cycle_edges, norm = validate(case)
    x0, y0, x1, y1 = win
    W, H = x1 - x0, y1 - y0
    out = [[None] * W for _ in range(H)]
    if case["root"] not in norm:
        return codes, out

    def eval_cell(rid, lx, ly, depth, on_path):
        if depth > 10000:
            return None
        room = norm[rid]
        state = None  # None=blank；("c",color)；("e",)
        for i, rr in enumerate(room["records"]):
            if not rr["box"] or not in_box(rr["box"], lx, ly):
                continue
            if rr["op"] == "paint":
                state = ("c", rr["color"])
            elif rr["op"] == "erase":
                state = ("e",)
            else:
                if not rr.get("ok") or (rid, i) in cycle_edges:
                    continue
                cx, cy = inv_point(rr, lx, ly)
                child = norm[rr["room"]]
                if not in_box(child["bounds"], cx, cy):
                    continue
                sub = eval_cell(rr["room"], cx, cy, depth + 1, on_path)
                if sub is not None:
                    state = sub
        return state

    for gy in range(y0, y1):
        for gx in range(x0, x1):
            st = eval_cell(case["root"], gx, gy, 0, set())
            out[gy - y0][gx - x0] = st
    return codes, out


def main():
    req = json.load(sys.stdin)
    if req["cmd"] == "render":
        codes, grid_out = render(req["case"], req["win"])
        flat = []
        for row in grid_out:
            for st in row:
                if st is None:
                    flat.append([0])
                elif st[0] == "e":
                    flat.append([2])
                else:
                    flat.append([1, st[1]])
        json.dump({"codes": sorted(codes), "grid": flat}, sys.stdout)
    elif req["cmd"] == "validate":
        codes, cycle_edges, _ = validate(req["case"])
        json.dump({"codes": sorted(codes),
                   "cycle_edges": sorted([list(e) for e in cycle_edges])}, sys.stdout)


if __name__ == "__main__":
    main()
