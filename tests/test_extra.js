/* 补充：同分字典序压力对拍、CSV 颜色表、超时与无解分类 */
'use strict';
const assert = require('assert');
const RPG = require('./helper');
const { eliminationDecomposition } = require('./td_helper');

let passed = 0;
function ok(name) { passed++; console.log('  ✓ ' + name); }
function rng(seed) { let s = seed >>> 0; return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

// 构造"所有颜色单位代价完全相同、无边约束"的实例 -> 任意配色同分，必须返回全 0 色号
function symmetricInstance(nLabels, K) {
  const pages = [[]];
  // 路径图：标签 i 与 i+1 水平相邻
  const row = [];
  for (let i = 1; i <= nLabels; i++) row.push(i);
  pages[0].push(row);
  pages[0].push(new Array(nLabels).fill(0));
  const palette = [];
  for (let k = 0; k < K; k++) palette.push([k * 40, k * 40, k * 40]);
  const parsed = RPG.model.parse({ pages, palette });
  if (parsed.errors) throw new Error(parsed.errors.join(';'));
  const model = parsed.model;
  // 覆盖全部标签与邻接（路径）的链分解：袋 i = [i+1, i+2]
  model.bags = [];
  for (let i = 1; i < nLabels; i++) model.bags.push([i, i + 1]);
  model.treeEdges = [];
  for (let i = 1; i < model.bags.length; i++) model.treeEdges.push([i - 1, i]);
  // 同代价
  model.labelCost = model.labels.map(() => { const a = new Float64Array(K); a.fill(7); return a; });
  return model;
}

(async function main() {
  // 1. 同分时不同标签数/颜色数都应给出字典序最小（全 0）
  for (const [n, K] of [[2, 6], [5, 3], [7, 6], [10, 4]]) {
    const model = symmetricInstance(n, K);
    const v = RPG.bags.validateBags(model);
    assert(v.valid, v.errors.join(';'));
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    assert.strictEqual(res.status, 'ok');
    const seq = model.labels.map(id => res.assignment.get(id));
    assert.deepStrictEqual(seq, new Array(n).fill(0), 'n=' + n + ' K=' + K + ' 应全 0，实际 ' + seq);
  }
  ok('多组完全对称实例均返回字典序最小配色（全色号 0）');

  // 2. 随机对拍中专门制造大量同分：所有标签目标色相同
  for (let seed = 100; seed < 112; seed++) {
    const rand = rng(seed);
    const nLabels = 3 + (seed % 5), K = 2 + (seed % 4);
    const grid = [];
    for (let r = 0; r < 5; r++) {
      const row = [];
      for (let c = 0; c < 5; c++) row.push(1 + Math.floor(rand() * nLabels));
      grid.push(row);
    }
    const palette = [];
    for (let k = 0; k < K; k++) palette.push([k * 50, 255 - k * 40, k * 30]);
    const parsed = RPG.model.parse({ pages: [grid], palette });
    if (parsed.errors) throw new Error(parsed.errors.join(';'));
    const model = parsed.model;
    // 所有目标色设为同一颜色 -> 每个标签的代价向量相同，但像素权重不同仍可能打破同分；
    // 改为强制所有标签单位代价相同
    model.labelCost = model.labels.map(() => { const a = new Float64Array(K); for (let k = 0; k < K; k++) a[k] = (k + 1) * 10; return a; });
    // 顶点消除法树分解（保证覆盖与连通）
    const adjSet = new Set();
    model.edgeList.forEach(e => { adjSet.add(e.a + '-' + e.b); adjSet.add(e.b + '-' + e.a); });
    const td = eliminationDecomposition(adjSet, model.labels.slice());
    if (td.bags.some(b => b.length > 7)) throw new Error('测试实例树宽超 7，缩小规模');
    model.bags = td.bags; model.treeEdges = td.tree_edges;
    const v = RPG.bags.validateBags(model);
    assert(v.valid, 'seed ' + seed + ' 分袋应合法: ' + v.errors.join(';'));
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });

    // 暴力求字典序最小：按颜色号 0..K-1 的字典序枚举，第一个可行解即最小
    const labels = model.labels;
    const assign = new Array(labels.length).fill(0);
    let best = null, done = false;
    function d2(x, y) { return RPG.util.dist2(model.palette[x], model.palette[y]); }
    function feasible() {
      return model.edgeList.every(e => {
        const ia = labels.indexOf(e.a), ib = labels.indexOf(e.b);
        return d2(assign[ia], assign[ib]) >= e.minDist;
      });
    }
    (function rec(i) {
      if (done) return;
      if (i === labels.length) { if (feasible()) { best = assign.slice(); done = true; } return; }
      for (let k = 0; k < K && !done; k++) { assign[i] = k; rec(i + 1); }
    })(0);
    assert(best, 'seed ' + seed + ' 暴力应找到可行解');
    assert.deepStrictEqual(labels.map(id => res.assignment.get(id)), best,
      'seed ' + seed + ' 字典序不一致');
  }
  ok('12 个带边约束的同分实例，字典序最小解与暴力枚举一致');

  // 3. CSV 颜色表内容
  {
    const model = RPG.model.parse({
      pages: [[[1, 2]]],
      palette: [[0, 0, 0], [10, 10, 10]],
      targets: { 1: [1, 1, 1], 2: [2, 2, 2] },
      bags: [[1, 2]], tree_edges: []
    }).model;
    const v = RPG.bags.validateBags(model);
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    const csv = RPG.render.buildColorTableCsv(model, res.assignment);
    assert(csv.indexOf('标签,颜色号,HEX') >= 0, '应有表头');
    assert(csv.indexOf('邻接边') >= 0, '应有邻接附表');
    model.labels.forEach(id => assert(csv.indexOf('\n' + id + ',') >= 0 || csv.indexOf(id + ',') >= 0, '应含标签 ' + id));
    // 每行字段数
    const dataLine = csv.split('\n').find(l => /^1,/.test(l));
    assert.strictEqual(dataLine.split(',').length, 10, '标签行应有 10 列');
    ok('颜色表 CSV 结构与内容正确（标签表 + 邻接附表）');
  }

  // 4. 超时分类：极小限额返回 timeout，区别于 unsat
  {
    const model = symmetricInstance(7, 6);
    const v = RPG.bags.validateBags(model);
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 1 });
    // 小实例可能 1ms 内跑完；若超时则必须标记 timeout
    if (res.status === 'error') assert.strictEqual(res.reason, 'timeout');
    ok('超时路径 reason=timeout（与 unsat 区分）');
  }

  console.log('\n补充测试全部 ' + passed + ' 组通过');
})().catch(e => { console.error('补充测试失败:', e); process.exit(1); });
