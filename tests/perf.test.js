// perf.test.js — 规模预算：4 万源面 + 1 万查询（题面上限），网格与随机散布两种场景
// 运行：node tests/perf.test.js
const assert = require('assert');
const E = require('../src/engine.js');
const { makeGrid } = require('./stress-fixture.js');

let failed = false;
function check(name, ms, budgetMs, extra) {
  const ok = ms < budgetMs;
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + '：' + ms.toFixed(0) + ' ms（预算 ' + budgetMs + ' ms）' + (extra ? ' ' + extra : ''));
  if (!ok) { failed = true; process.exitCode = 1; }
}

// 1) 验收点 6 的 200×200 规则网格（紧空间、强剪枝）
const grid = makeGrid();
let t0 = performance.now();
const gridOut = E.runTransfer(grid);
const gridMs = performance.now() - t0;
assert.strictEqual(gridOut.stats.hits, 10000);
check('40k 网格面 + 10k 正上方查询（含建 BVH）', gridMs, 5000, 'hits=' + gridOut.stats.hits);

// 2) 最坏形态：4 万随机散布大三角形 + 1 万随机查询、上限极大（几乎不剪枝）
function mulberry32(seed) {
  return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rng = mulberry32(7);
const verts = [];
const tris = [];
for (let i = 0; i < 40000; i++) {
  const b = verts.length;
  const x = (rng() - 0.5) * 400, y = (rng() - 0.5) * 400, z = (rng() - 0.5) * 400;
  const s = 1 + rng() * 6;
  verts.push([x, y, z], [x + s, y + (rng() - 0.5) * s, z + (rng() - 0.5) * s], [x + (rng() - 0.5) * s, y + s, z + (rng() - 0.5) * s]);
  tris.push({ id: i + 1, v: [b, b + 1, b + 2], material: 1 + (i % 3), rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] });
}
const queries = [];
for (let i = 0; i < 10000; i++) {
  queries.push({ id: i + 1, p: [(rng() - 0.5) * 400, (rng() - 0.5) * 400, (rng() - 0.5) * 400], n: [0, 0, 1], materials: [1, 2, 3], maxD2: 1e12 });
}
const randomData = { sources: [{ vertices: verts, triangles: tris, transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] }], queries };
t0 = performance.now();
const randOut = E.runTransfer(randomData);
const randMs = performance.now() - t0;
assert.strictEqual(randOut.results.length, 10000);
assert.ok(randOut.results.every((r) => Number.isFinite(r.d2) || !r.hit));
check('40k 随机面 + 10k 随机查询（大上限）', randMs, 8000, 'hits=' + randOut.stats.hits + ' misses=' + randOut.stats.misses);

// 3) 纯求解吞吐（场景已构建后）
const scene = E.buildScene(grid);
t0 = performance.now();
for (const q of scene.queries) E.solveQuery(scene, q);
const solveMs = performance.now() - t0;
check('10k 查询纯求解（BVH 已建）', solveMs, 2000);

if (!failed) console.log('\n性能预算全部满足');
if (process.exitCode) process.exit(1);
