#!/usr/bin/env python3
# reference.py — bvh-core.js 的独立 Python 参照实现（用于交叉验证，不参与页面运行）。
# 用法: python3 -I reference.py <case.json> <budget> <out.json>
import json
import math
import sys

EPS_SPAN = 1e-9
EPS_SPLIT_TIE = 1e-12
EPS_SA = 1e-12
EPS_GAIN = 1e-12
EPS_GAIN_TIE = 1e-9
EPS_T_ENTER = 1e-12
EPS_MT = 1e-9
EPS_T_HIT = 1e-12
NUM_BINS = 16
INF = float('inf')


def sa_of(bmin, bmax):
    dx = bmax[0] - bmin[0]
    dy = bmax[1] - bmin[1]
    dz = bmax[2] - bmin[2]
    return 2 * (dx * dy + dy * dz + dz * dx)


def prepare_frame(frame):
    prims = frame['primitives']
    n = len(prims)
    bmin, bmax, cent, tris, id2idx = [], [], [], [], {}
    for i, p in enumerate(prims):
        id2idx[p['id']] = i
        vs = [p['v0'], p['v1'], p['v2']]
        mn = [min(v[a] for v in vs) for a in range(3)]
        mx = [max(v[a] for v in vs) for a in range(3)]
        bmin.append(mn)
        bmax.append(mx)
        cent.append([0.5 * (mn[a] + mx[a]) for a in range(3)])
        tris.append((p['v0'], p['v1'], p['v2']))
    return {'n': n, 'bmin': bmin, 'bmax': bmax, 'cent': cent, 'tris': tris, 'id2idx': id2idx}


class Node:
    __slots__ = ('bmin', 'bmax', 'sa', 'left', 'right', 'prims', 'count', 'weight', 'id', 'sub_raw')


def make_leaf(node, prim_ids):
    node.prims = sorted(prim_ids)
    node.count = len(node.prims)
    return node


def build_subtree(prim_ids, F, sah):
    N = len(prim_ids)
    bmin = [INF] * 3
    bmax = [-INF] * 3
    cmin = [INF] * 3
    cmax = [-INF] * 3
    for pid in prim_ids:
        i = F['id2idx'][pid]
        for a in range(3):
            bmin[a] = min(bmin[a], F['bmin'][i][a])
            bmax[a] = max(bmax[a], F['bmax'][i][a])
            cmin[a] = min(cmin[a], F['cent'][i][a])
            cmax[a] = max(cmax[a], F['cent'][i][a])
    node = Node()
    node.bmin, node.bmax = bmin, bmax
    node.sa = sa_of(bmin, bmax)
    node.left = node.right = None
    node.prims = None
    node.count = 0
    node.weight = N
    node.id = -1
    node.sub_raw = 0.0
    if N <= sah['max_leaf']:
        return make_leaf(node, prim_ids)

    any_axis = False
    best_cost, best_axis, best_s = INF, -1, -1
    sa_b = node.sa
    for axis in range(3):
        span = cmax[axis] - cmin[axis]
        if span <= EPS_SPAN:
            continue
        any_axis = True
        cnt = [0] * NUM_BINS
        bb_min = [[INF] * 3 for _ in range(NUM_BINS)]
        bb_max = [[-INF] * 3 for _ in range(NUM_BINS)]
        for pid in prim_ids:
            i = F['id2idx'][pid]
            b = math.floor(NUM_BINS * (F['cent'][i][axis] - cmin[axis]) / span)
            b = min(NUM_BINS - 1, max(0, b))
            cnt[b] += 1
            for a in range(3):
                bb_min[b][a] = min(bb_min[b][a], F['bmin'][i][a])
                bb_max[b][a] = max(bb_max[b][a], F['bmax'][i][a])
        pre_cnt = [0] * (NUM_BINS + 1)
        pre_min = [None]
        pre_max = [None]
        for b in range(NUM_BINS):
            pre_cnt[b + 1] = pre_cnt[b] + cnt[b]
            mn = list(pre_min[b]) if b > 0 else [INF] * 3
            mx = list(pre_max[b]) if b > 0 else [-INF] * 3
            for a in range(3):
                mn[a] = min(mn[a], bb_min[b][a])
                mx[a] = max(mx[a], bb_max[b][a])
            pre_min.append(mn)
            pre_max.append(mx)
        suf_cnt = [0] * (NUM_BINS + 1)
        suf_min = [None] * (NUM_BINS + 1)
        suf_max = [None] * (NUM_BINS + 1)
        suf_min[NUM_BINS] = [INF] * 3
        suf_max[NUM_BINS] = [-INF] * 3
        for b in range(NUM_BINS - 1, -1, -1):
            suf_cnt[b] = suf_cnt[b + 1] + cnt[b]
            mn = list(suf_min[b + 1])
            mx = list(suf_max[b + 1])
            for a in range(3):
                mn[a] = min(mn[a], bb_min[b][a])
                mx[a] = max(mx[a], bb_max[b][a])
            suf_min[b] = mn
            suf_max[b] = mx
        if sa_b <= EPS_SA:
            continue
        for s in range(1, NUM_BINS):
            nl, nr = pre_cnt[s], suf_cnt[s]
            if nl == 0 or nr == 0:
                continue
            sa_l = sa_of(pre_min[s], pre_max[s])
            sa_r = sa_of(suf_min[s], suf_max[s])
            cost = sah['c_trav'] + (sa_l * nl + sa_r * nr) / sa_b * sah['c_isect']
            if cost < best_cost - EPS_SPLIT_TIE:
                best_cost, best_axis, best_s = cost, axis, s

    if best_axis >= 0 and best_cost < sah['c_isect'] * N:
        span = cmax[best_axis] - cmin[best_axis]
        left_ids, right_ids = [], []
        for pid in prim_ids:
            i = F['id2idx'][pid]
            b = math.floor(NUM_BINS * (F['cent'][i][best_axis] - cmin[best_axis]) / span)
            b = min(NUM_BINS - 1, max(0, b))
            (left_ids if b < best_s else right_ids).append(pid)
        node.left = build_subtree(left_ids, F, sah)
        node.right = build_subtree(right_ids, F, sah)
        return node
    if not any_axis:
        srt = sorted(prim_ids)
        mid = N // 2
        node.left = build_subtree(srt[:mid], F, sah)
        node.right = build_subtree(srt[mid:], F, sah)
        return node
    return make_leaf(node, prim_ids)


def assign_ids(root):
    nxt = [0]
    st = [root]
    while st:
        n = st.pop()
        n.id = nxt[0]
        nxt[0] += 1
        if n.right:
            st.append(n.right)
        if n.left:
            st.append(n.left)


def compute_metrics(root, sah):
    def rec(n):
        if n.prims is not None:
            n.weight = n.count
            n.sub_raw = n.sa * n.count * sah['c_isect']
        else:
            rec(n.left)
            rec(n.right)
            n.weight = n.left.weight + n.right.weight
            n.sub_raw = n.sa * sah['c_trav'] + n.left.sub_raw + n.right.sub_raw
    rec(root)


def tree_sah(root):
    sa_root = sa_of(root.bmin, root.bmax)
    if sa_root == 0:
        return 0.0 if root.sub_raw == 0 else INF
    return root.sub_raw / sa_root


def refit(root, F):
    def rec(n):
        if n.prims is not None:
            bmin = [INF] * 3
            bmax = [-INF] * 3
            for pid in n.prims:
                i = F['id2idx'][pid]
                for a in range(3):
                    bmin[a] = min(bmin[a], F['bmin'][i][a])
                    bmax[a] = max(bmax[a], F['bmax'][i][a])
            n.bmin, n.bmax = bmin, bmax
        else:
            rec(n.left)
            rec(n.right)
            for a in range(3):
                n.bmin[a] = min(n.left.bmin[a], n.right.bmin[a])
                n.bmax[a] = max(n.left.bmax[a], n.right.bmax[a])
        n.sa = sa_of(n.bmin, n.bmax)
    rec(root)


def collect_ids(n):
    out = []
    st = [n]
    while st:
        x = st.pop()
        if x.prims is not None:
            out.extend(x.prims)
        else:
            st.append(x.left)
            st.append(x.right)
    return out


def collect_candidates(root, F, sah, B):
    cands = []

    def walk(n):
        if n.prims is not None:
            return
        if n.weight <= B:
            ids = collect_ids(n)
            new_root = build_subtree(ids, F, sah)
            compute_metrics(new_root, sah)
            gain = n.sub_raw - new_root.sub_raw
            if gain > EPS_GAIN:
                cands.append({'node': n, 'gain': gain, 'new_root': new_root})
        walk(n.left)
        walk(n.right)
    walk(root)
    return cands


def select_optimal(root, cands, B):
    if not cands or B <= 0:
        return []
    cand_map = {id(c['node']): c for c in cands}

    def list_of(cell):
        if cell['list'] is not None:
            return cell['list']
        k = cell['kind']
        if k == 'take':
            l = [cell['node'].id]
        elif k == 'zero':
            l = []
        elif k == 'pass':
            l = list_of(cell['src'])
        else:
            a, b = list_of(cell['l']), list_of(cell['r'])
            l = sorted(a + b)
        cell['list'] = l
        return l

    def better(a, b):
        if a['gain'] > b['gain'] + EPS_GAIN_TIE:
            return True
        if b['gain'] > a['gain'] + EPS_GAIN_TIE:
            return False
        if a['weight'] != b['weight']:
            return a['weight'] < b['weight']
        la, lb = list_of(a), list_of(b)
        return la < lb

    def dp(n):
        L = dp(n.left) if n.left else None
        R = dp(n.right) if n.right else None
        cand = cand_map.get(id(n))
        is_cand = cand is not None
        if not is_cand and L is None and R is None:
            return None
        cap = min(B, n.weight)
        cap_l = len(L['cells']) - 1 if L else -1
        cap_r = len(R['cells']) - 1 if R else -1
        cells = []
        for b in range(cap + 1):
            if L is None and R is None:
                best = {'gain': 0.0, 'weight': 0, 'kind': 'zero', 'list': None}
            elif R is None:
                src = L['cells'][min(b, cap_l)]
                best = {'gain': src['gain'], 'weight': src['weight'], 'kind': 'pass', 'src': src, 'list': None}
            elif L is None:
                src = R['cells'][min(b, cap_r)]
                best = {'gain': src['gain'], 'weight': src['weight'], 'kind': 'pass', 'src': src, 'list': None}
            else:
                best = None
                lo = max(0, b - cap_r)
                hi = min(b, cap_l)
                for b1 in range(lo, hi + 1):
                    lc, rc = L['cells'][b1], R['cells'][b - b1]
                    c = {'gain': lc['gain'] + rc['gain'], 'weight': lc['weight'] + rc['weight'],
                         'kind': 'comb', 'l': lc, 'r': rc, 'list': None}
                    if best is None or better(c, best):
                        best = c
            if is_cand and n.weight <= b:
                tk = {'gain': cand['gain'], 'weight': n.weight, 'kind': 'take', 'node': n, 'list': None}
                if better(tk, best):
                    best = tk
            cells.append(best)
        return {'cells': cells}

    table = dp(root)
    if table is None:
        return []
    best_cell = table['cells'][-1]
    out = []

    def rec(cell):
        k = cell['kind']
        if k == 'take':
            out.append(cand_map[id(cell['node'])])
        elif k == 'pass':
            rec(cell['src'])
        elif k == 'comb':
            rec(cell['l'])
            rec(cell['r'])
    rec(best_cell)
    return out


def apply_rebuilds(root, selected, sah):
    if not selected:
        return root
    rep = {id(s['node']): s['new_root'] for s in selected}

    def rec(n):
        r = rep.get(id(n))
        if r is not None:
            return r
        if n.prims is None:
            n.left = rec(n.left)
            n.right = rec(n.right)
        return n
    new_root = rec(root)
    assign_ids(new_root)
    compute_metrics(new_root, sah)
    return new_root


def slab_enter(bmin, bmax, o, d, tmin, tmax):
    t_enter, t_exit = -INF, INF
    for a in range(3):
        da = d[a]
        if da == 0:
            if o[a] < bmin[a] or o[a] > bmax[a]:
                return None
        else:
            t1 = (bmin[a] - o[a]) / da
            t2 = (bmax[a] - o[a]) / da
            if t1 > t2:
                t1, t2 = t2, t1
            t_enter = max(t_enter, t1)
            t_exit = min(t_exit, t2)
    if t_enter > t_exit or t_exit < tmin or t_enter > tmax:
        return None
    return t_enter


def tri_hit(v0, v1, v2, o, d, tmin, best_t):
    e1 = [v1[a] - v0[a] for a in range(3)]
    e2 = [v2[a] - v0[a] for a in range(3)]
    p = [d[1] * e2[2] - d[2] * e2[1],
         d[2] * e2[0] - d[0] * e2[2],
         d[0] * e2[1] - d[1] * e2[0]]
    det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2]
    if -EPS_MT < det < EPS_MT:
        return None
    inv = 1.0 / det
    tv = [o[a] - v0[a] for a in range(3)]
    u = (tv[0] * p[0] + tv[1] * p[1] + tv[2] * p[2]) * inv
    if u < 0 or u > 1:
        return None
    q = [tv[1] * e1[2] - tv[2] * e1[1],
         tv[2] * e1[0] - tv[0] * e1[2],
         tv[0] * e1[1] - tv[1] * e1[0]]
    v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) * inv
    if v < 0 or u + v > 1:
        return None
    t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) * inv
    if t < tmin or t > best_t:
        return None
    return t


def trace_ray(root, ray, F):
    o, d, tmin = ray['origin'], ray['dir'], ray['tmin']
    best_t, best_id = ray['tmax'], -1
    visited = 0
    tri_tests = 0
    t0 = slab_enter(root.bmin, root.bmax, o, d, tmin, best_t)
    if t0 is None:
        return {'hit_prim_id': -1, 'hit_t': None, 'visited_nodes': 0, 'tri_tests': 0}
    st = [(root, t0)]
    while st:
        n, te = st.pop()
        if te > best_t:
            continue
        visited += 1
        if n.prims is not None:
            for pid in n.prims:
                tri = F['tris'][F['id2idx'][pid]]
                tri_tests += 1
                t = tri_hit(tri[0], tri[1], tri[2], o, d, tmin, best_t)
                if t is not None:
                    if best_id == -1 or t < best_t - EPS_T_HIT or pid < best_id:
                        best_t, best_id = t, pid
        else:
            tl = slab_enter(n.left.bmin, n.left.bmax, o, d, tmin, best_t)
            tr = slab_enter(n.right.bmin, n.right.bmax, o, d, tmin, best_t)
            if tl is not None and tr is not None:
                if tl < tr - EPS_T_ENTER:
                    st.append((n.right, tr))
                    st.append((n.left, tl))
                elif tr < tl - EPS_T_ENTER:
                    st.append((n.left, tl))
                    st.append((n.right, tr))
                else:
                    st.append((n.right, tr))
                    st.append((n.left, tl))
            elif tl is not None:
                st.append((n.left, tl))
            elif tr is not None:
                st.append((n.right, tr))
    return {'hit_prim_id': best_id, 'hit_t': None if best_id == -1 else best_t,
            'visited_nodes': visited, 'tri_tests': tri_tests}


def run_sequence(data, budget):
    sah = data['sah']
    B = max(0, min(512, int(budget)))
    frames = [prepare_frame(f) for f in data['frames']]
    all_ids = [p['id'] for p in data['frames'][0]['primitives']]

    tree = build_subtree(all_ids, frames[0], sah)
    assign_ids(tree)
    compute_metrics(tree, sah)

    results = []
    sah0 = tree_sah(tree)
    rays0 = [trace_ray(tree, r, frames[0]) for r in data['rays']]
    results.append({
        'frame_index': 0, 'budget': B,
        'refit_sah': sah0, 'rebuilt_sah': sah0,
        'selected_nodes': [], 'used_budget': 0,
        'ray_stats': [{'ray_id': r['id'], 'refit': rays0[i], 'rebuilt': rays0[i]}
                      for i, r in enumerate(data['rays'])],
    })

    for f in range(1, len(frames)):
        F = frames[f]
        refit(tree, F)
        compute_metrics(tree, sah)
        refit_sah = tree_sah(tree)
        refit_rays = [trace_ray(tree, r, F) for r in data['rays']]

        cands = collect_candidates(tree, F, sah, B)
        selected = select_optimal(tree, cands, B)
        used = sum(s['node'].weight for s in selected)
        sel_ids = sorted(s['node'].id for s in selected)

        tree = apply_rebuilds(tree, selected, sah)
        rebuilt_sah = tree_sah(tree)
        rebuilt_rays = [trace_ray(tree, r, F) for r in data['rays']]

        results.append({
            'frame_index': f, 'budget': B,
            'refit_sah': refit_sah, 'rebuilt_sah': rebuilt_sah,
            'selected_nodes': sel_ids, 'used_budget': used,
            'ray_stats': [{'ray_id': r['id'], 'refit': refit_rays[i], 'rebuilt': rebuilt_rays[i]}
                          for i, r in enumerate(data['rays'])],
        })
    return results


def main():
    case_path, budget, out_path = sys.argv[1], int(sys.argv[2]), sys.argv[3]
    with open(case_path) as fp:
        data = json.load(fp)
    results = run_sequence(data, budget)
    out = {
        'budget': max(0, min(512, int(budget))),
        'frames': results,
    }
    with open(out_path, 'w') as fp:
        json.dump(out, fp)
    print('wrote', out_path)


if __name__ == '__main__':
    main()
