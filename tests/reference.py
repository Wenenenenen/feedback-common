#!/usr/bin/env python3
"""独立参考实现（穷举 / Hopcroft-Karp + 自写全解分类），用于与 JS 引擎交叉比对。

- 小规模（格子数 ≤ 16 且无锁）直接穷举全部 0/1 矩阵，给出：
    可行解数、字典序最小解、每格在全部可行解中的取值集合。
- 任意规模用手写的 Hopcroft-Karp 求一个解，再用逐格强制/禁止的两次最大匹配
  判定每格是否为“两者皆可”（沿 P4 顺序强制该格取反值，若仍可行则两者皆可）。
  这在 20×20 以内的随机用例上足够快，作为第二种独立判定路径。

用法：python3 -I reference.py case.json  → 打印 JSON 结果
"""
import json
import sys
from collections import deque
from itertools import product


def load(path):
    with open(path, encoding='utf-8') as f:
        d = json.load(f)
    H = len(d['row_sums'])
    W = len(d['column_sums'])
    black = {y * W + x for x, y in d.get('locked_black', [])}
    white = {y * W + x for x, y in d.get('locked_white', [])}
    return H, W, list(d['row_sums']), list(d['column_sums']), black, white


# ---------- Edmonds-Karp 最大流，自写（与 JS 的 Dinic 算法路径不同） ----------
def edmonds_karp(n, edges, s, t):
    """edges: [(u,v,cap)]；返回 (flow, 残量邻接表) 。"""
    graph = [[] for _ in range(n)]
    for u, v, c in edges:
        graph[u].append([v, c, len(graph[v])])
        graph[v].append([u, 0, len(graph[u]) - 1])
    flow = 0
    while True:
        parent = [None] * n
        parent[s] = (-1, -1)
        q = deque([s])
        while q and parent[t] is None:
            u = q.popleft()
            for ei, e in enumerate(graph[u]):
                if e[1] > 0 and parent[e[0]] is None:
                    parent[e[0]] = (u, ei)
                    q.append(e[0])
        if parent[t] is None:
            return flow, graph
        # 找瓶颈
        aug = 10 ** 9
        v = t
        while v != s:
            u, ei = parent[v]
            aug = min(aug, graph[u][ei][1])
            v = u
        v = t
        while v != s:
            u, ei = parent[v]
            e = graph[u][ei]
            e[1] -= aug
            graph[e[0]][e[2]][1] += aug
            v = u
        flow += aug


def solve_flow(H, W, rs, cs, black, white):
    """返回 (可行, 解数组)。剩余需求作为行/列的源汇容量，每格一条容量 1 的边。"""
    remR = [0] * H
    remC = [0] * W
    for id_ in black:
        y, x = divmod(id_, W)
        remR[y] += 1
        remC[x] += 1
    remR = [rs[y] - remR[y] for y in range(H)]
    remC = [cs[x] - remC[x] for x in range(W)]
    if any(v < 0 for v in remR) or any(v < 0 for v in remC):
        return False, None
    if sum(remR) != sum(remC):
        return False, None
    for y in range(H):
        if remR[y] > sum(1 for x in range(W) if (y * W + x) not in black and (y * W + x) not in white):
            return False, None
    for x in range(W):
        if remC[x] > sum(1 for y in range(H) if (y * W + x) not in black and (y * W + x) not in white):
            return False, None
    S = 0
    R0 = 1
    C0 = 1 + H
    T = 1 + H + W
    edges = []
    total = 0
    for y in range(H):
        edges.append((S, R0 + y, remR[y]))
        total += remR[y]
    for x in range(W):
        edges.append((C0 + x, T, remC[x]))
    cell_edge_index = {}
    for y in range(H):
        for x in range(W):
            id_ = y * W + x
            if id_ not in black and id_ not in white:
                cell_edge_index[id_] = len(edges)
                edges.append((R0 + y, C0 + x, 1))
    flow, graph = edmonds_karp(T + 1, edges, S, T)
    if flow != total:
        return False, None
    A = [0] * (H * W)
    for id_ in black:
        A[id_] = 1
    for id_, ei in cell_edge_index.items():
        # 正向边残量 0 表示承载了 1 单位流
        u = 1 + id_ // W
        # 找到该边在 graph[u] 中的槽位
        for e in graph[u]:
            if e[0] == C0 + (id_ % W) and e[1] == 0:
                A[id_] = 1
                break
    return True, A


def brute_force(H, W, rs, cs, black, white, limit=1 << 22):
    N = H * W
    free = [i for i in range(N) if i not in black and i not in white]
    if len(free) > 22:
        return None
    sols = []
    for bits in product((0, 1), repeat=len(free)):
        A = [0] * N
        for id_ in black:
            A[id_] = 1
        for pos, id_ in enumerate(free):
            A[id_] = bits[pos]
        ok = True
        for y in range(H):
            if sum(A[y * W:(y + 1) * W]) != rs[y]:
                ok = False
                break
        if not ok:
            continue
        for x in range(W):
            if sum(A[y * W + x] for y in range(H)) != cs[x]:
                ok = False
                break
        if ok:
            sols.append(tuple(A))
    return sols


def lex_key(A):
    return tuple(A)


def p4_force_check(H, W, rs, cs, black, white, cur):
    """逐格判定：把某格强制取反，若仍可行则该格两者皆可。"""
    cls = [0] * (H * W)
    for id_ in range(H * W):
        if id_ in black:
            cls[id_] = 1
        elif id_ in white:
            cls[id_] = 0
        else:
            flip_black = cur[id_] == 0
            extra_black = set(black)
            extra_white = set(white)
            if flip_black:
                extra_black.add(id_)
            else:
                extra_white.add(id_)
            feasible, _ = solve_flow(H, W, rs, cs, extra_black, extra_white)
            cls[id_] = 2 if feasible else cur[id_]
    return cls


def p4_minimum(H, W, rs, cs, black, white):
    """逐格按 P4 顺序贪心：能取 0 就取 0（强制该格为白后仍可行），否则取 1。"""
    forced_black = set(black)
    forced_white = set(white)
    A = None
    for id_ in range(H * W):
        if id_ in black or id_ in white:
            continue
        test_white = set(forced_white)
        test_white.add(id_)
        feasible, sol = solve_flow(H, W, rs, cs, forced_black, test_white)
        if feasible:
            forced_white = test_white
            A = sol
        else:
            forced_black.add(id_)
            feasible, sol = solve_flow(H, W, rs, cs, forced_black, forced_white)
            if not feasible:
                return None
            A = sol
    if A is None:
        feasible, A = solve_flow(H, W, rs, cs, black, white)
        return A if feasible else None
    return A


def main():
    H, W, rs, cs, black, white = load(sys.argv[1])
    N = H * W
    out = {'H': H, 'W': W}
    sols = brute_force(H, W, rs, cs, black, white)
    if sols is not None:
        out['brute_count'] = len(sols)
        if sols:
            best = min(sols)
            out['lexmin'] = ''.join(map(str, best))
            cls = []
            for i in range(N):
                vals = {s[i] for s in sols}
                cls.append(1 if vals == {1} else (0 if vals == {0} else 2))
            out['cls'] = ''.join(map(str, cls))
    feasible, A = solve_flow(H, W, rs, cs, black, white)
    out['feasible'] = feasible
    if feasible:
        if 'lexmin' not in out:
            A2 = p4_minimum(H, W, rs, cs, black, white)
            if A2 is None:
                out['lexmin'] = None
            else:
                out['lexmin'] = ''.join(map(str, A2))
                out['cls'] = ''.join(map(str, p4_force_check(H, W, rs, cs, black, white, A2)))
    print(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    main()
