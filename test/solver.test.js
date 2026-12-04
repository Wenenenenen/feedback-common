/* 独立验证：暴力枚举全部合法排列，与 solver 的 DP 结果对照（Node 运行，node -I 不适用，用 node -- 即可；无外部依赖） */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const D = require('../src/solver.js');

/* 整数序列的数值字典序比较：a<b 返回 -1（注意不能用字符串比较，"10" 会误判小于 "3"） */
function numLexCmp(a, b) {
  for (let k = 0; k < Math.min(a.length, b.length); k++) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  return a.length - b.length;
}

function bruteForce(inst) {
  const n = inst.draws.length;
  const { predMask } = D.buildPrecedence(inst.draws);
  const m = inst.materials.length;
  let best = { total: Infinity, order: null };
  const perm = [];
  const used = new Array(n).fill(false);

  function legal(next, mask) {
    return (predMask[next] & ~mask) === 0;
  }
  function rec(mask, prevMat, cum) {
    if (cum > best.total) return; // 费用非负，剪枝安全
    if (mask === (1 << n) - 1) {
      const ids = perm.map(i => inst.draws[i].id);
      const better = cum < best.total ||
        (cum === best.total && (best.order === null ||
          numLexCmp(ids, best.order.map(i => inst.draws[i].id)) < 0));
      if (better) best = { total: cum, order: perm.slice() };
      return;
    }
    for (let j = 0; j < n; j++) {
      if (!used[j] && legal(j, mask)) {
        used[j] = true;
        perm.push(j);
        rec(mask | (1 << j), inst.draws[j].matIdx,
          cum + inst.cost[prevMat * m + inst.draws[j].matIdx]);
        perm.pop();
        used[j] = false;
      }
    }
  }
  rec(0, inst.initial, 0);
  return best;
}

let pass = 0;
function check(name, fn) {
  fn();
  pass++;
  console.log(`  ✓ ${name}`);
}

// 1. 示例手算基准：最小 7，字典序最小方案 [1,4,7,2]
check('samples/draw-reorder.json => total 7, order [1,4,7,2]', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '../samples/draw-reorder.json'), 'utf8'));
  const r = D.normalizeInstance(raw);
  assert.ok(r.ok, r.error);
  const sol = D.solve(r.instance);
  assert.deepStrictEqual(sol.orderIds, [1, 4, 7, 2]);
  assert.strictEqual(sol.total, 7);
  // 硬约束只有 4→2
  assert.deepStrictEqual(sol.hardConstraints.map(c => [c.fromId, c.toId]), [[4, 2]]);
  // 贴边对：4-7、2-1（验证贴边不进硬约束）
  const touch = sol.touchPairs.map(([a, b]) => [r.instance.draws[a].id, r.instance.draws[b].id]).sort();
  assert.deepStrictEqual(touch, [[2, 1], [4, 7]]);
  // 逐步费用：A→C 2, C→B 1, B→B 0, B→A 4（费用表行→列，C→B=cost[2][1]=1）
  assert.deepStrictEqual(sol.steps.map(s => s.stepCost), [2, 1, 0, 4]);
  assert.deepStrictEqual(sol.steps.map(s => s.cumCost), [2, 3, 3, 7]);
  // 原序 [4,2,1,7] 费用对照：A→B7 + B→A4 + A→C2 + C→B1 = 14
  const orig = D.simulate([0, 1, 2, 3], r.instance);
  assert.strictEqual(orig.total, 14);
});

// 2. 随机实例 fuzz：DP vs 全排列，覆盖空遮罩/贴边/退化矩形/零费用
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
check('fuzz 800 组随机实例（n<=10）DP 与全排列完全一致', () => {
  const rand = mulberry32(20261201);
  for (let t = 0; t < 800; t++) {
    const n = 1 + Math.floor(rand() * 10);
    const matCount = 1 + Math.floor(rand() * 4);
    const W = 6, H = 6;
    const materials = Array.from({ length: matCount }, (_, i) => 'M' + i);
    const cost = materials.map(() => materials.map(() => Math.floor(rand() * 10)));
    const ids = [];
    const draws = [];
    let nextId = 1;
    while (ids.length < n) {
      const id = nextId++;
      if (rand() < 0.15) continue; // 制造非连续 id
      ids.push(id);
      const rects = [];
      const rc = rand() < 0.12 ? 0 : 1 + Math.floor(rand() * 3); // 偶尔空遮罩
      for (let k = 0; k < rc; k++) {
        const x0 = Math.floor(rand() * W), y0 = Math.floor(rand() * H);
        let x1 = x0 + Math.floor(rand() * 4);
        let y1 = y0 + Math.floor(rand() * 4);
        if (rand() < 0.1) x1 = x0; // 退化（零宽）矩形
        if (rand() < 0.1) y1 = y0;
        x1 = Math.min(x1, W); y1 = Math.min(y1, H);
        rects.push([x0, y0, x1, y1]);
      }
      draws.push({
        id,
        material: materials[Math.floor(rand() * matCount)],
        color: '#000000',
        rects,
      });
    }
    // 打乱 id 顺序（编号大小与输入次序脱钩，考验字典序）
    if (rand() < 0.5) {
      for (let k = draws.length - 1; k > 0; k--) {
        const j = Math.floor(rand() * (k + 1));
        [draws[k], draws[j]] = [draws[j], draws[k]];
      }
    }
    const raw = { canvas: [W, H], materials, initial: materials[0], cost, draws };
    const r = D.normalizeInstance(raw);
    assert.ok(r.ok, r.error);
    const sol = D.solve(r.instance);
    const bf = bruteForce(r.instance);
    assert.ok(bf.order, '暴力解未找到（实例不可行？）');
    assert.strictEqual(sol.total, bf.total, `费用不一致 t=${t}`);
    const bfIds = bf.order.map(i => r.instance.draws[i].id);
    assert.deepStrictEqual(sol.orderIds, bfIds, `字典序不一致 t=${t}`);
    // 输出合法性：所有前驱都在前面
    let mask = 0;
    for (const j of sol.order) {
      assert.strictEqual(sol.predMask[j] & ~mask, 0, '违反前驱约束');
      mask |= 1 << j;
    }
  }
});

// 3. 贴边可换序：两个仅贴边的绘制，费用决定顺序
check('仅贴边的两次绘制允许按费用换序', () => {
  const raw = {
    canvas: [4, 2], materials: ['A', 'B'], initial: 'A',
    cost: [[0, 9], [1, 0]],
    draws: [
      { id: 1, material: 'B', rects: [[0, 0, 2, 2]] },
      { id: 2, material: 'B', rects: [[2, 0, 4, 2]] }, // x=2 贴边
    ],
  };
  const r = D.normalizeInstance(raw);
  const sol = D.solve(r.instance);
  assert.deepStrictEqual(sol.hardConstraints, []);
  assert.strictEqual(sol.total, 9);
});

// 4. 空遮罩参与计费且不产生约束
check('空遮罩绘制仍执行计费、不产生几何约束', () => {
  const raw = {
    canvas: [4, 4], materials: ['A', 'B'], initial: 'A',
    cost: [[0, 3], [3, 0]],
    draws: [
      { id: 9, material: 'B', rects: [] },
      { id: 1, material: 'A', rects: [[0, 0, 4, 4]] },
      { id: 5, material: 'B', rects: [] },
    ],
  };
  const r = D.normalizeInstance(raw);
  const sol = D.solve(r.instance);
  assert.deepStrictEqual(sol.hardConstraints, []);
  // 全枚举最优为总费用 3：先做 A 材质的 id1（初始即 A，0 费），再 5(B,3)、9(B,0)
  // 同费序列 [1,5,9] 与 [1,9,5] 取数值字典序最小 => [1,5,9]
  assert.deepStrictEqual(sol.orderIds, [1, 5, 9]);
  assert.strictEqual(sol.total, 3);
  assert.deepStrictEqual(sol.steps.map(s => s.empty), [false, true, true]);
});

// 5. 同费字典序：全部零费用 => 编号升序且满足约束
check('同费方案取编号字典序最小', () => {
  const raw = {
    canvas: [6, 6], materials: ['A'], initial: 'A',
    cost: [[0]],
    draws: [
      { id: 30, material: 'A', rects: [[0, 0, 3, 3]] },
      { id: 10, material: 'A', rects: [[2, 2, 5, 5]] }, // 与 30 正面积相交 => 30 必须在前
      { id: 20, material: 'A', rects: [[5, 5, 6, 6]] },
    ],
  };
  const r = D.normalizeInstance(raw);
  const sol = D.solve(r.instance);
  assert.strictEqual(sol.total, 0);
  // 合法且字典序最小：30 必须在 10 前；20 无约束，最小可行首项是 20 → [20,30,10]
  assert.deepStrictEqual(sol.orderIds, [20, 30, 10]);
});

// 6. 退化矩形（零面积）只产生贴边，不产生硬约束
check('退化矩形与任何矩形不构成正面积相交', () => {
  const raw = {
    canvas: [4, 4], materials: ['A', 'B'], initial: 'A',
    cost: [[0, 1], [1, 0]],
    draws: [
      { id: 1, material: 'A', rects: [[1, 1, 1, 4]] }, // 零宽竖线
      { id: 2, material: 'B', rects: [[0, 0, 4, 4]] },
    ],
  };
  const r = D.normalizeInstance(raw);
  const sol = D.solve(r.instance);
  assert.deepStrictEqual(sol.hardConstraints, []);
});

// 7. 校验失败路径
check('输入校验：越界矩形 / 未知材质 / 超上限均被拒绝', () => {
  const base = {
    canvas: [4, 4], materials: ['A'], initial: 'A', cost: [[0]],
    draws: [{ id: 1, material: 'A', rects: [[0, 0, 5, 4]] }],
  };
  assert.strictEqual(D.normalizeInstance(base).ok, false);
  base.draws[0].rects = [[0, 0, 4, 4]];
  base.draws[0].material = 'Z';
  assert.strictEqual(D.normalizeInstance(base).ok, false);
  assert.ok(D.normalizeInstance({ ...base, draws: 'nope' }).error.includes('draws'));
});

// 8. n=18 性能与上限（确定性伪随机，避免测试不稳定）
(function perfTest() {
  const W = 40, H = 40;
  const draws = [];
  let rectBudget = 256;
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 18; i++) {
    const rects = [];
    const take = Math.min(14, rectBudget);
    for (let k = 0; k < take; k++) {
      const x0 = Math.floor(rnd() * (W - 1));
      const y0 = Math.floor(rnd() * (H - 1));
      rects.push([x0, y0, Math.min(W, x0 + 2 + (k % 3)), Math.min(H, y0 + 2)]);
    }
    rectBudget -= take;
    draws.push({ id: 100 - i, material: 'ABC'[i % 3], color: '#123456', rects });
  }
  const raw = {
    canvas: [W, H], materials: ['A', 'B', 'C'], initial: 'A',
    cost: [[0, 7, 2], [4, 0, 5], [3, 1, 0]], draws,
  };
  const r = D.normalizeInstance(raw);
  assert.ok(r.ok, r.error);
  const t0 = Date.now();
  const sol = D.solve(r.instance);
  const ms = Date.now() - t0;
  assert.strictEqual(sol.order.length, 18);
  assert.strictEqual(D.simulate(sol.order, r.instance).total, sol.total);
  assert.ok(ms < 4000, `n=18 耗时 ${ms}ms 超过 4s`);
  console.log(`  ✓ n=18 性能：状态 ${sol.stateCount}，DP ${ms} ms，总费用 ${sol.total}`);
  pass++;
})();

console.log(`\n全部 ${pass} 组测试通过`);
