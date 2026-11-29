/* 正确性测试：暴力枚举对拍、分袋校验、锁/阈值、字典序同分规则 */
'use strict';
const assert = require('assert');
const RPG = require('./helper');
const { eliminationDecomposition } = require('./td_helper');

let passed = 0;
function ok(name) { passed++; console.log('  ✓ ' + name); }

// 暴力枚举全部 K^n 配色，返回 {cost, assignment(Map)} 或 null；同分按字典序最小
function bruteForce(model, locks, edgeMin) {
  const K = model.palette.length;
  const labels = model.labels;
  const n = labels.length;
  const assign = new Array(n).fill(0);
  labels.forEach((id, i) => { if (locks.has(id)) assign[i] = locks.get(id); });

  function d2(x, y) { return RPG.util.dist2(model.palette[x], model.palette[y]); }
  let best = null, bestCost = Infinity;

  function feasible() {
    for (const e of model.edgeList) {
      const ia = labels.indexOf(e.a), ib = labels.indexOf(e.b);
      const thr = edgeMin.has(e.a + ',' + e.b) ? edgeMin.get(e.a + ',' + e.b) : 0;
      if (d2(assign[ia], assign[ib]) < thr) return false;
    }
    return true;
  }
  function costOf() {
    let c = 0;
    labels.forEach((id, i) => { c += model.labelCost[i][assign[i]]; });
    return c;
  }
  function rec(i) {
    if (i === n) {
      if (!feasible()) return;
      const c = costOf();
      if (c < bestCost || (c === bestCost && best && lexLess(assign, best))) {
        bestCost = c; best = assign.slice();
      }
      return;
    }
    if (locks.has(labels[i])) { rec(i + 1); return; }
    for (let k = 0; k < K; k++) { assign[i] = k; rec(i + 1); }
    assign[i] = 0;
  }
  function lexLess(a, b) { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; }
  rec(0);
  if (best === null) return null;
  const m = new Map();
  labels.forEach((id, i) => m.set(id, best[i]));
  return { cost: bestCost, assignment: m };
}

async function runSolver(model, locks, edgeMin) {
  const v = RPG.bags.validateBags(model);
  assert(v.valid, '分袋应合法: ' + v.errors.join('; '));
  return RPG.solver.solve(model, v.tree, { locks, edgeMin }, { timeLimit: 12000 });
}

// 构造随机小实例
function rng(seed) { let s = seed >>> 0; return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

function makeGrid(rand, size, nLabels) {
  const g = [];
  for (let r = 0; r < size; r++) {
    const row = [];
    for (let c = 0; c < size; c++) {
      if (rand() < 0.15) row.push(0);
      else row.push(1 + Math.floor(rand() * nLabels));
    }
    g.push(row);
  }
  return g;
}

// 顶点消除法树分解（共享实现）
function buildTreeDecomposition(adjSet, labels) {
  return eliminationDecomposition(adjSet, labels);
}

function makeInstance(seed, opts) {
  opts = opts || {};
  const rand = rng(seed);
  const nLabels = opts.nLabels || 5;
  const pages = [makeGrid(rand, opts.gridSize || 6, nLabels)];
  if (opts.twoPages) pages.push(makeGrid(rand, opts.gridSize || 6, nLabels));
  const K = opts.K || 4;
  const palette = [];
  for (let k = 0; k < K; k++) palette.push([Math.floor(rand() * 256), Math.floor(rand() * 256), Math.floor(rand() * 256)]);
  const parsed = RPG.model.parse({ pages, palette });
  if (parsed.errors) throw new Error('parse 失败: ' + parsed.errors.join('; '));
  const model = parsed.model;
  // 为实际出现的标签补目标色
  model.labels.forEach(id => {
    model.targets.set(id, [Math.floor(rand() * 256), Math.floor(rand() * 256), Math.floor(rand() * 256)]);
  });
  model.labelCost = model.labels.map(id => {
    const w = model.pixelCount.get(id) || 0;
    const t = model.targets.get(id);
    const arr = new Float64Array(K);
    for (let k = 0; k < K; k++) arr[k] = w * RPG.util.dist2(model.palette[k], t);
    return arr;
  });
  // 邻接集合
  const adjSet = new Set();
  model.edgeList.forEach(e => { adjSet.add(e.a + '-' + e.b); adjSet.add(e.b + '-' + e.a); });
  const td = buildTreeDecomposition(adjSet, model.labels.slice());
  model.bags = td.bags; model.treeEdges = td.tree_edges;
  return model;
}

(async function main() {
  // ---- 1. 样例 ----
  {
    const raw = JSON.parse(require('fs').readFileSync(__dirname + '/../samples/region-palette.json', 'utf8'));
    const parsed = RPG.model.parse(raw);
    assert(!parsed.errors, parsed.errors && parsed.errors.join('; '));
    const model = parsed.model;
    const v = RPG.bags.validateBags(model);
    assert(v.valid, v.errors.join('; '));
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    assert.strictEqual(res.status, 'ok');
    const bf = bruteForce(model, model.locks, model.edgeMin);
    assert.strictEqual(res.cost, bf.cost, '样例代价应与暴力解一致');
    model.labels.forEach(id => assert.strictEqual(res.assignment.get(id), bf.assignment.get(id), '样例标签' + id));
    ok('样例与暴力枚举一致（代价+配色）');
  }

  // ---- 2. 随机小实例对拍（含锁、阈值）----
  for (let seed = 1; seed <= 30; seed++) {
    const model = makeInstance(seed * 31 + 7, { nLabels: 4 + (seed % 4), K: 3 + (seed % 3), twoPages: seed % 2 === 0 });
    const v = RPG.bags.validateBags(model);
    assert(v.valid, '随机分袋应合法: ' + v.errors.join('; '));
    // 随机锁与阈值
    const locks = new Map();
    if (seed % 3 === 0) locks.set(model.labels[0], seed % model.palette.length);
    const edgeMin = new Map(model.edgeMin);
    model.edgeList.forEach((e, i) => {
      if ((seed + i) % 4 === 0) edgeMin.set(e.a + ',' + e.b, 5000 + (seed * 137) % 60000);
    });
    const res = await RPG.solver.solve(model, v.tree, { locks, edgeMin }, { timeLimit: 12000 });
    const bf = bruteForce(model, locks, edgeMin);
    if (bf === null) {
      assert.strictEqual(res.reason, 'unsat', 'seed ' + seed + ' 应为无解');
    } else {
      assert.strictEqual(res.status, 'ok', 'seed ' + seed + ' 应成功');
      assert.strictEqual(res.cost, bf.cost, 'seed ' + seed + ' 代价不一致');
      model.labels.forEach(id => assert.strictEqual(res.assignment.get(id), bf.assignment.get(id),
        'seed ' + seed + ' 标签 ' + id + ' 配色不一致（字典序同分）'));
    }
  }
  ok('30 个随机实例（含锁/阈值/无解）与暴力枚举完全一致');

  // ---- 3. 同代价字典序规则：目标色对称、无边约束时应选全 0 色号 ----
  {
    // 邻接仅 (1,2) 与 (2,3)，恰好被两个袋覆盖
    const pages = [[[1, 2], [0, 3]]];
    const palette = [[10, 10, 10], [20, 20, 20], [30, 30, 30]];
    const targets = { 1: [0, 0, 0], 2: [0, 0, 0], 3: [0, 0, 0] };
    const parsed = RPG.model.parse({
      pages, palette, targets,
      bags: [[1, 2], [2, 3]], tree_edges: [[0, 1]]
    });
    const model = parsed.model;
    // 让三标签单位代价完全相同
    model.labelCost = model.labels.map(() => { const a = new Float64Array(3); a.set([5, 5, 5]); return a; });
    const v = RPG.bags.validateBags(model);
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    assert.strictEqual(res.status, 'ok');
    assert.deepStrictEqual(model.labels.map(id => res.assignment.get(id)), [0, 0, 0], '同分应字典序最小');
    ok('同分按标签编号取颜色号字典序最小');
  }

  // ---- 4. 分袋无效的各种情形 ----
  {
    const base = {
      pages: [[[1, 2], [3, 0]]],
      palette: [[0, 0, 0], [1, 1, 1]],
      bags: [[1, 2], [2, 3]], tree_edges: [[0, 1]]
    };
    // 4a 标签未覆盖
    let m = RPG.model.parse(JSON.parse(JSON.stringify(base))).model;
    m.bags = [[1, 2]]; m.treeEdges = [];
    let v = RPG.bags.validateBags(m);
    assert(!v.valid && v.errors.some(e => e.indexOf('标签 3') >= 0));
    // 4b 邻接边未覆盖
    m = RPG.model.parse(JSON.parse(JSON.stringify(base))).model;
    m.bags = [[1], [2], [3]]; m.treeEdges = [[0, 1], [1, 2]];
    v = RPG.bags.validateBags(m);
    assert(!v.valid && v.errors.some(e => e.indexOf('邻接边') >= 0), v.errors.join('|'));
    // 4c 连通性破坏
    m = RPG.model.parse(JSON.parse(JSON.stringify(base))).model;
    m.treeEdges = [];
    v = RPG.bags.validateBags(m);
    assert(!v.valid && v.errors.some(e => e.indexOf('不连通') >= 0));
    // 4d 同标签袋不连通
    m = RPG.model.parse(JSON.parse(JSON.stringify(base))).model;
    m.bags = [[1, 2], [3, 2], [1, 3]]; m.treeEdges = [[0, 1], [1, 2]];
    v = RPG.bags.validateBags(m);
    assert(!v.valid && v.errors.some(e => e.indexOf('不连通') >= 0), v.errors.join('|'));
    ok('分袋无效四类情形均被识别（标签/邻接覆盖、树连通、同标签子树连通）');
  }

  // ---- 5. 锁冲突导致无解 ----
  {
    const raw = {
      pages: [[[1, 2]]],
      palette: [[0, 0, 0], [10, 10, 10]],
      locks: { 1: 0, 2: 0 },
      edge_min: { '1,2': 100 },
      bags: [[1, 2]], tree_edges: []
    };
    const model = RPG.model.parse(raw).model;
    const v = RPG.bags.validateBags(model);
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    assert.strictEqual(res.status, 'error');
    assert.strictEqual(res.reason, 'unsat');
    ok('约束无解返回 unsat 且与分袋无效区分');
  }

  // ---- 6. 越页同号标签合并：两页共标签 ----
  {
    const raw = {
      pages: [[[1, 2]], [[2, 3]]],
      palette: [[0, 0, 0], [5, 5, 5], [9, 9, 9]],
      targets: { 1: [1, 1, 1], 2: [1, 1, 1], 3: [1, 1, 1] },
      bags: [[1, 2], [2, 3]], tree_edges: [[0, 1]]
    };
    const model = RPG.model.parse(raw).model;
    assert.strictEqual(model.pixelCount.get(2), 2, '标签 2 跨两页像素应累计');
    const v = RPG.bags.validateBags(model);
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    assert.strictEqual(res.status, 'ok');
    assert.strictEqual(res.assignment.size, 3);
    ok('跨页同号标签合并计数且单袋树处理多页');
  }

  console.log('\n全部 ' + passed + ' 组测试通过');
})().catch(e => { console.error('测试失败:', e); process.exit(1); });
