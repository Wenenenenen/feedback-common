#!/usr/bin/env python3
"""随机小规模用例交叉验证：JS 引擎（node） vs 独立 Python 参考（穷举）。

对每个用例检查：
  1. 可行性一致；
  2. 可行时字典序最小解与穷举最小解逐位一致；
  3. 可行时逐格分类与“全体可行解取值集合”一致；
  4. 不可行且无直接超限时，容量见证（行集/列集）可独立复核：
        Σ行需求 > Σ列容量 + 行集在列集外可用格数
     且行集内每一行单独不超限、列集内每一列单独不超限。

用法：python3 -I tests/fuzz.py [个数] [种子]
"""
import json
import os
import random
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def gen(rng):
    size_mode = rng.random()
    if size_mode < 0.35:
        H = rng.randint(5, 9)
        W = rng.randint(5, 9)
    else:
        H = rng.randint(1, 4)
        W = rng.randint(1, 4)
    mode = rng.random()
    if H > 4 or mode < 0.6:
        # 由随机矩阵导出实际可达的行列和，再按矩阵或随机加锁
        M = [[1 if rng.random() < 0.5 else 0 for _ in range(W)] for _ in range(H)]
        rs = [sum(row) for row in M]
        cs = [sum(M[y][x] for y in range(H)) for x in range(W)]
        black, white = [], []
        for y in range(H):
            for x in range(W):
                p = rng.random()
                if p < 0.12 and M[y][x] == 1:
                    black.append([x, y])
                elif p < 0.24 and M[y][x] == 0:
                    white.append([x, y])
        if rng.random() < 0.25:
            # 故意改坏一列/一行的和，制造非直接超限的不可行
            if rng.random() < 0.5 and W > 0:
                cs[rng.randrange(W)] = rng.randint(0, H)
            elif H > 0:
                rs[rng.randrange(H)] = rng.randint(0, W)
        return {'row_sums': rs, 'column_sums': cs,
                'locked_black': black, 'locked_white': white}
    # 完全随机的行列和与锁格
    rs = [rng.randint(0, W) for _ in range(H)]
    cs = [rng.randint(0, H) for _ in range(W)]
    black, white = [], []
    for y in range(H):
        for x in range(W):
            p = rng.random()
            if p < 0.10:
                black.append([x, y])
            elif p < 0.22:
                white.append([x, y])
    return {'row_sums': rs, 'column_sums': cs,
            'locked_black': black, 'locked_white': white}


def run_js(case):
    code = (
        "const E=require(process.argv[1]);"
        "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{"
        "const r=E.analyse(JSON.parse(s));"
        "const o={feasible:r.feasible,phase:r.phase};"
        "if(r.feasible){o.lex=Array.from(r.first.cells).join('');"
        "o.cls=Array.from(r.cls).join('');o.first=r.first.cells;}"
        "else if(r.phase==='residual'){const w=r.witness;"
        "o.witness={rowSet:w.rowSet,colSet:w.colSet,demand:w.demand,colCapacity:w.colCapacity,"
        "otherAvailable:w.otherAvailable,lhs:w.lhs,rhs:w.rhs};}"
        "else{o.violations=r.violations.map(v=>({scope:v.scope,index:v.index,kind:v.kind}));}"
        "console.log(JSON.stringify(o));});"
    )
    p = subprocess.run(['node', '-e', code, os.path.join(ROOT, 'js', 'engine.js')],
                       input=json.dumps(case), capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(p.stderr[-2000:])
    return json.loads(p.stdout)


def run_py(case_path):
    p = subprocess.run([sys.executable, '-I', os.path.join(HERE, 'reference.py'), case_path],
                       capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(p.stderr[-2000:])
    return json.loads(p.stdout)


def check_witness(case, w):
    H = len(case['row_sums'])
    W = len(case['column_sums'])
    black = {y * W + x for x, y in case['locked_black']}
    white = {y * W + x for x, y in case['locked_white']}
    rs, cs = case['row_sums'], case['column_sums']
    R = w['rowSet']
    C = set(w['colSet'])
    remR = [0] * H
    remC = [0] * W
    for id_ in black:
        y, x = divmod(id_, W)
        remR[y] += 1
        remC[x] += 1
    remR = [rs[y] - remR[y] for y in range(H)]
    remC = [cs[x] - remC[x] for x in range(W)]
    # 每一行单独：需求不超过该行在列集内剩余容量 + 列集外可用格数
    for y in R:
        cap_in = sum(remC[x] for x in C)
        own = remR[y]
        out_avail = sum(1 for x in range(W) if x not in C and (y * W + x) not in black and (y * W + x) not in white)
        # 单行可进入列集外的格数
        if own > cap_in + out_avail:
            # 这其实是整体核对的重复，不算“单行超限”，跳过
            pass
        # 单行自身容量：该行未锁格数
        free_row = sum(1 for x in range(W) if (y * W + x) not in black and (y * W + x) not in white)
        assert own <= free_row, ('row over capacity', y, own, free_row)
    for x in C:
        free_col = sum(1 for y in range(H) if (y * W + x) not in black and (y * W + x) not in white)
        assert remC[x] <= free_col, ('col over capacity', x, remC[x], free_col)
    # 核对式必须成立，且按给定集合重算一致
    demand = sum(remR[y] for y in R)
    colcap = sum(remC[x] for x in C)
    other = sum(1 for y in R for x in range(W) if x not in C
                and (y * W + x) not in black and (y * W + x) not in white)
    assert demand == w['demand'], ('demand', demand, w['demand'])
    assert colcap == w['colCapacity'], ('colcap', colcap, w['colCapacity'])
    assert other == w['otherAvailable'], ('other', other, w['otherAvailable'])
    assert demand > colcap + other, ('formula not violated', demand, colcap, other)
    # 可解性对照：即使只看 R 行 / C 列的需求交叉，也不应存在直接的逐行/逐列超限
    for y in R:
        if remR[y] > W - sum(1 for x in range(W) if (y * W + x) in black or (y * W + x) in white):
            raise AssertionError('direct row violation would have been reported')


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 400
    seed = int(sys.argv[2]) if len(sys.argv) > 2 else 20261129
    rng = random.Random(seed)
    tmp = '/tmp/ortho-fuzz'
    os.makedirs(tmp, exist_ok=True)
    bad = 0
    counts = {'feasible': 0, 'direct': 0, 'residual': 0}
    for i in range(n):
        case = gen(rng)
        path = os.path.join(tmp, 'case_%d.json' % i)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(case, f)
        js = run_js(case)
        py = run_py(path)
        counts[js['phase']] = counts.get(js['phase'], 0) + 1
        def fail(msg):
            nonlocal bad
            bad += 1
            print('case %d MISMATCH %s' % (i, msg))
            print('  case =', json.dumps(case))
            print('  js   =', json.dumps(js)[:400])
            print('  py   =', json.dumps(py)[:400])
        if js['feasible'] != py['feasible']:
            fail('feasibility')
            continue
        if js['feasible']:
            if 'brute_count' in py:
                if py['brute_count'] == 0:
                    fail('brute says infeasible')
                    continue
                if js['lex'] != py['lexmin']:
                    fail('lexmin js=%s py=%s' % (js['lex'], py['lexmin']))
                if js['cls'] != py['cls']:
                    fail('cls js=%s py=%s' % (js['cls'], py['cls']))
            else:
                if js['lex'] != py['lexmin']:
                    fail('lexmin(force) js=%s py=%s' % (js['lex'], py['lexmin']))
                if js['cls'] != py['cls']:
                    fail('cls(force) js=%s py=%s' % (js['cls'], py['cls']))
            # 独立复核解的可行性
            H, W = py['H'], py['W']
            A = [int(ch) for ch in js['lex']]
            for y in range(H):
                assert sum(A[y * W:(y + 1) * W]) == case['row_sums'][y], 'row sum'
            for x in range(W):
                assert sum(A[y * W + x] for y in range(H)) == case['column_sums'][x], 'col sum'
            for x, y in case['locked_black']:
                assert A[y * W + x] == 1, 'locked black violated'
            for x, y in case['locked_white']:
                assert A[y * W + x] == 0, 'locked white violated'
        else:
            if js['phase'] == 'residual':
                try:
                    check_witness(case, js['witness'])
                except AssertionError as e:
                    fail('witness: %s' % (e,))
            else:
                if not js['violations']:
                    fail('direct phase without violations')
    print('\n%d cases, %d mismatches' % (n, bad))
    print('phase counts:', counts)
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
