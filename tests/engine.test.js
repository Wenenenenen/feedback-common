// engine.test.js — 引擎单元测试：标量解析、仿射、最近点特征、BVH 与暴力一致、导出格式
// 运行：node tests/engine.test.js
const assert = require('assert');
const E = require('../src/engine.js');

let passed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + e.message); process.exitCode = 1; }
}
function approx(a, b, tol) { assert.ok(Math.abs(a - b) <= (tol || 1e-12), `${a} != ${b}`); }

// ---------- 标量 ----------
ok('parseScalar：整数/小数/分数字符串/非法值', () => {
  assert.strictEqual(E.parseScalar(2), 2);
  assert.strictEqual(E.parseScalar('1/2'), 0.5);
  approx(E.parseScalar('1/3'), 1 / 3);
  approx(E.parseScalar('64/17'), 64 / 17);
  assert.strictEqual(E.parseScalar('  -7 / 2 '), -3.5);
  assert.ok(Number.isNaN(E.parseScalar('n/a')));
  assert.ok(Number.isNaN(E.parseScalar(undefined)));
});

// ---------- 仿射 ----------
ok('applyAffine：平移 / x 四倍缩放 / x 镜像', () => {
  approx(E.applyAffine([[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3]], [1, 2, 3])[0], 2);
  const s4 = E.parseTransform([[4, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]);
  assert.deepStrictEqual(E.applyAffine(s4, [1, 0, 0]), [4, 0, 0]);
  const mir = E.parseTransform([[-1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]);
  assert.deepStrictEqual(E.applyAffine(mir, [1, 0, 0]), [-1, 0, 0]);
  // 缺省 transform 补单位矩阵
  assert.deepStrictEqual(E.parseTransform(null)[0], [1, 0, 0, 0]);
});

// ---------- 最近点特征 ----------
ok('closestPointOnTriangle：面内 / 斜边中点 / 顶点', () => {
  const A = [0, 0, 0], B = [1, 0, 0], C = [0, 1, 0];
  const inT = E.closestPointOnTriangle([0.25, 0.25, 5], A, B, C);
  approx(inT.d2, 25); approx(inT.q[2], 0);
  assert.ok(Math.abs(inT.w.reduce((a, b) => a + b, 0) - 1) < 1e-14);

  const mid = E.closestPointOnTriangle([1, 1, 0], A, B, C);
  assert.strictEqual(mid.feature, 'edge-BC');
  approx(mid.q[0], 0.5); approx(mid.q[1], 0.5);
  assert.ok(Math.max(...mid.w.map((x, i) => Math.abs(x - [0, 0.5, 0.5][i]))) < 1e-14);

  const vB = E.closestPointOnTriangle([2, -1, 0], A, B, C);
  assert.strictEqual(vB.feature, 'vertex-B');
  assert.deepStrictEqual(vB.w, [0, 1, 0]);
  approx(vB.d2, 2);
});

ok('pointAabbDist2：盒内为 0、盒外正确分量', () => {
  const mn = [0, 0, 0], mx = [1, 1, 1];
  assert.strictEqual(E.pointAabbDist2([0.5, 0.5, 0.5], mn, mx), 0);
  approx(E.pointAabbDist2([2, 0.5, 0.5], mn, mx), 1);
  approx(E.pointAabbDist2([2, 2, 2], mn, mx), 3);
});

// ---------- BVH 与暴力一致（含紧上限剪枝） ----------
function mulberry32(seed) {
  return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function bruteForce(data) {
  const scene = E.buildScene(data);
  const faces = scene.triangles.filter((t) => !t.degenerate);
  return scene.queries.map((q) => {
    let best = null;
    for (const t of faces) {
      if (q.materials && !q.materials.includes(t.materialKey)) continue;
      const facing = E.dot3(t.n, q.n);
      if (!(facing > 0)) continue;
      const cp = E.closestPointOnTriangle(q.p, t.A, t.B, t.C);
      if (cp.d2 > q.maxD2 + E.GATE_REL * Math.max(1, Math.abs(q.maxD2))) continue;
      const idNum = typeof t.id === 'number' ? t.id : Number(t.id);
      if (!best || cp.d2 < best.d2 - E.TIE_REL * Math.max(1, cp.d2, best.d2) ||
        (Math.abs(cp.d2 - best.d2) <= E.TIE_REL * Math.max(1, cp.d2, best.d2) && idNum < best.id)) {
        best = { d2: cp.d2, id: idNum, t, w: cp.w };
      }
    }
    return best ? { faceId: best.t.id, d2: best.d2, w: best.w } : { faceId: null };
  });
}

ok('BVH 分支限界与暴力枚举在 12 个随机场景（含紧 maxD2）完全一致', () => {
  const rng = mulberry32(20261205);
  for (let caseIdx = 0; caseIdx < 12; caseIdx++) {
    const verts = [];
    const tris = [];
    const nV = 40;
    for (let i = 0; i < nV; i++) verts.push([(rng() - 0.5) * 30, (rng() - 0.5) * 30, (rng() - 0.5) * 30]);
    for (let i = 0; i < 260; i++) {
      const a = Math.floor(rng() * nV), b = Math.floor(rng() * nV), c = Math.floor(rng() * nV);
      tris.push({ id: i + 1, v: [a, b, c], material: 1 + Math.floor(rng() * 2), rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] });
    }
    const queries = [];
    for (let i = 0; i < 60; i++) {
      queries.push({
        id: i + 1,
        p: [(rng() - 0.5) * 30, (rng() - 0.5) * 30, (rng() - 0.5) * 30],
        n: [0, 0, 1],
        materials: rng() < 0.5 ? [1] : [1, 2],
        maxD2: rng() < 0.5 ? 1 + rng() * 9 : 1e9, // 一半紧上限，强制剪枝
      });
    }
    const data = { sources: [{ vertices: verts, triangles: tris, transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] }], queries };
    const bv = E.runTransfer(data).results;
    const bf = bruteForce(data);
    for (let i = 0; i < queries.length; i++) {
      assert.strictEqual(bv[i].faceId, bf[i].faceId,
        `case${caseIdx} q${queries[i].id} BVH=#${bv[i].faceId} 暴力=#${bf[i].faceId} d2=${bv[i].d2}`);
      if (bv[i].hit) {
        approx(bv[i].d2, bf[i].d2, 1e-9);
        for (let k = 0; k < 3; k++) approx(bv[i].barycentric[k], bf[i].w[k], 1e-9);
      }
    }
  }
});

// ---------- 导出 ----------
ok('resultsToCSVFull 列齐全且未命中行为空字段', () => {
  const data = {
    sources: [{
      vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
      triangles: [{ id: 1, v: [0, 1, 2], material: 1, rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }],
      transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
    }],
    queries: [
      { id: 'qA', p: [0.5, 0.5, 0], n: [0, 0, 1], materials: [1], maxD2: 1 },
      { id: 'qB', p: [0.5, 0.5, 9], n: [0, 0, 1], materials: [1], maxD2: 1 },
    ],
  };
  const scene = E.buildScene(data);
  const payload = E.runTransfer(data);
  const csv = E.resultsToCSVFull(scene, payload.results);
  const lines = csv.trim().split('\n');
  assert.strictEqual(lines.length, 3);
  assert.ok(lines[0].includes('w_corner0') && lines[0].includes('queryX') && lines[0].includes('reason'));
  const hit = lines[1].split(',');
  assert.strictEqual(hit[0], 'qA'); assert.strictEqual(hit[1], '1'); assert.strictEqual(hit[2], '1');
  const miss = lines[2].split(',');
  assert.strictEqual(miss[1], '0'); assert.strictEqual(miss[2], ''); assert.strictEqual(miss[9], ''); // r 列为空
  const json = JSON.parse(E.resultsToJSON(payload));
  assert.strictEqual(json.format, E.RESULT_FORMAT);
  assert.strictEqual(json.results[1].color, null);
});

// ---------- 错误输入 ----------
ok('非法 JSON / 缺字段抛出带 code 的错误', () => {
  assert.throws(() => E.parseInput('{bad'), /JSON/);
  assert.throws(() => E.buildScene({}), /sources/);
  assert.throws(() => E.buildScene({ sources: [{ triangles: [] }], queries: [] }), /vertices/);
  assert.throws(() => E.buildScene({
    sources: [{ vertices: [[0, 0, 0]], triangles: [{ id: 1, v: [0, 1, 2], material: 1, rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }] }],
    queries: [],
  }), /越界/);
});

console.log('\n' + passed + ' 项引擎单元测试通过');
if (process.exitCode) process.exit(1);
