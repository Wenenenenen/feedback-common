// 综合验证：样例不变量、导出一致性、随机模糊、性能满额、非法输入
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const E = require('../src/engine.js');
const F = require('./fuzzlib.js');

const SAMPLE_DIR = path.join(__dirname, '..', 'samples', 'cases');
let pass = 0, fail = 0;
const failures = [];
function check(name, fn) {
  try { fn(); pass++; }
  catch (e) { fail++; failures.push({ name, msg: e.message }); console.error('  ✗', name, '\n    ', e.message); }
}
function approx(a, b, tol) { return Math.abs(a - b) <= tol; }

/* ---------- 几何/不变量校验 ---------- */
function verifyResult(doc, res, label, opts = {}) {
  assert.ok(res.ok, label + ': compute failed: ' + JSON.stringify(res.errors || res.warnings));
  const TOL = opts.tol || 1e-5;
  // 1. 无 NaN / 幽灵边
  for (const n of res.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.h), label + ': NaN node');
  }
  for (const g of res.gedges) {
    const u = res.nodes[g.u], v = res.nodes[g.v];
    assert.ok(u && v, label + ': dangling edge');
    assert.ok(E.geometry.dist(u, v) > 1e-12, label + ': ghost zero edge E' + g.id);
  }
  // 2. 平面精度
  let maxPlaneErr = 0;
  for (const f of res.faces) {
    const e = res.model.edgeMap.get(f.eid);
    for (const p of f.polygon_3d) {
      let err;
      if (f.gable) err = Math.abs(e.nx * (p[0] - e.P.x) + e.ny * (p[1] - e.P.y));
      else err = Math.abs(p[2] - f.slope * (f.nx * (p[0] - f.px) + f.ny * (p[1] - f.py)));
      maxPlaneErr = Math.max(maxPlaneErr, err);
      assert.ok(err <= TOL, label + ': plane error ' + err + ' on face eid' + f.eid);
    }
  }
  // 3. 面积
  const fa = res.stats.footprint_area, pa = res.stats.projected_face_area;
  const areaErr = Math.abs(pa - fa) / Math.max(fa, 1e-9);
  assert.ok(areaErr <= 1e-5, label + ': area error ' + areaErr + ' footprint=' + fa + ' face=' + pa);
  // 4. 水密：每条图边被面环共享次数（内部骨架边=2，檐口边=1）
  const gByEP = new Map();
  for (const g of res.gedges) {
    const k = Math.min(g.u, g.v) + '_' + Math.max(g.u, g.v);
    if (!gByEP.has(k)) gByEP.set(k, []);
    gByEP.get(k).push(g);
  }
  const useCount = new Map();
  for (const f of res.faces) {
    for (let i = 0; i < f.nodes.length; i++) {
      const a = f.nodes[i], b = f.nodes[(i + 1) % f.nodes.length];
      const k = Math.min(a, b) + '_' + Math.max(a, b);
      const cands = gByEP.get(k) || [];
      assert.ok(cands.length > 0, label + ': face eid' + f.eid + ' cycle edge N' + a + '-N' + b + ' missing');
      const g = cands.find(x => x.pair && x.pair.includes(f.eid)) || cands[0];
      useCount.set(g.id, (useCount.get(g.id) || 0) + 1);
    }
  }
  for (const g of res.gedges) {
    const want = g.eave ? 1 : 2;
    assert.strictEqual(useCount.get(g.id) || 0, want, label + ': edge E' + g.id + ' (' + (g.eave ? 'eave' : g.pair.join(',')) + ') used ' + (useCount.get(g.id) || 0) + ' times, want ' + want);
  }
  assert.ok(res.stats.is_watertight, label + ': stats.is_watertight false ' + JSON.stringify(res.stats.watertight_bad).slice(0, 300));
  // 5. 每条骨架边端点满足两相邻平面（z=h）
  for (const g of res.gedges) {
    if (g.eave) continue;
    for (const nid of [g.u, g.v]) {
      const n = res.nodes[nid];
      for (const eid of g.pair) {
        const e = res.model.edgeMap.get(eid);
        if (e.gable) {
          assert.ok(Math.abs(e.nx * (n.x - e.P.x) + e.ny * (n.y - e.P.y)) <= TOL, label + ': gable line mismatch E' + g.id);
        } else {
          const z = e.slope * (e.nx * (n.x - e.P.x) + e.ny * (n.y - e.P.y));
          assert.ok(Math.abs(z - n.h) <= TOL + 1e-9 * Math.abs(n.h), label + ': edge endpoint plane mismatch E' + g.id + ' eid' + eid + ' z=' + z + ' h=' + n.h);
        }
      }
    }
  }
  // 6. 面投影两两内部不重叠
  const slopeFaces = res.faces.filter(f => !f.gable);
  for (let i = 0; i < slopeFaces.length; i++) {
    for (let j = i + 1; j < slopeFaces.length; j++) {
      assert.ok(!interiorOverlap(slopeFaces[i].polygon_3d.map(p => ({ x: p[0], y: p[1] })),
        slopeFaces[j].polygon_3d.map(p => ({ x: p[0], y: p[1] }))),
        label + ': face overlap eid' + slopeFaces[i].eid + ' vs eid' + slopeFaces[j].eid);
    }
  }
  // 7. 高度切面一致性：波前环顶点/边 与 三维网格切片线段集 双向覆盖（≤1e-5）
  const hmax = res.stats.max_height;
  let maxSliceErr = 0, checked = 0;
  const hs = [];
  for (let k = 1; k <= 24; k++) hs.push(hmax * k / 26);
  for (const h of hs) {
    const wf = E.sliceWavefront(res, h);
    const segs = E.sliceRoofSegments(res, h);
    assert.ok(wf.length >= 1, label + ': no wavefront ring at h=' + h);
    assert.ok(segs.length > 0, label + ': no mesh slice segments at h=' + h);
    let err = 0;
    // 波前环顶点 → 最近网格切片线段
    for (const r of wf) for (const p of r) {
      let bd = Infinity;
      for (const s of segs) bd = Math.min(bd, pointToSegDist(p, s[0], s[1]));
      err = Math.max(err, bd);
    }
    // 网格切片线段中点 → 最近波前环边
    for (const s of segs) {
      const m = { x: (s[0].x + s[1].x) / 2, y: (s[0].y + s[1].y) / 2 };
      let bd = Infinity;
      for (const r of wf) for (let i = 0; i < r.length; i++) bd = Math.min(bd, pointToSegDist(m, r[i], r[(i + 1) % r.length]));
      err = Math.max(err, bd);
    }
    maxSliceErr = Math.max(maxSliceErr, err);
    assert.ok(err <= 1e-5 + 1e-7 * Math.max(1, h), label + ': slice mismatch h=' + h.toFixed(4) + ' err=' + err);
    checked++;
  }
  // 事件高度切面不得产生 NaN / 异常
  for (const n of res.nodes) {
    if (n.h > 1e-9 && n.h < hmax - 1e-9) {
      const wf = E.sliceWavefront(res, n.h);
      for (const r of wf) for (const p of r) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), label + ': NaN slice at event h');
    }
  }
  // 8. OBJ 与网格逐顶点一致
  const obj = E.exportOBJ(res);
  const objV = obj.split('\n').filter(l => l.startsWith('v ')).map(l => l.split(/\s+/).slice(1).map(Number));
  let meshN = 0;
  for (const f of res.faces) meshN += f.meshVertices.length;
  assert.strictEqual(objV.length, meshN, label + ': OBJ vertex count ' + objV.length + ' vs mesh ' + meshN);
  let oi = 0;
  for (const f of res.faces) for (const p of f.meshVertices) {
    const v = objV[oi++];
    assert.ok(approx(v[0], p[0], 1e-8) && approx(v[1], p[1], 1e-8) && approx(v[2], p[2], 1e-8), label + ': OBJ vertex mismatch');
  }
  const faces = obj.split('\n').filter(l => l.startsWith('f '));
  assert.ok(faces.length > 0, label + ': OBJ has no faces');
  for (const fl of faces) {
    const ids = fl.split(/\s+/).slice(1).map(t => parseInt(t.split('/')[0], 10));
    for (const id of ids) assert.ok(id >= 1 && id <= objV.length, label + ': OBJ face index out of range');
  }
  // 9. 骨架 JSON schema
  const js = JSON.parse(E.exportSkeletonJSON(res));
  assert.ok(Array.isArray(js.nodes) && Array.isArray(js.skeleton_edges) && Array.isArray(js.faces));
  for (const n of js.nodes) assert.ok('id' in n && 'x' in n && 'y' in n && 'h' in n && 'event_type' in n && Array.isArray(n.edge_ids));
  for (const g of js.skeleton_edges) assert.ok('u' in g && 'v' in g && ['gable_rake', 'ridge', 'valley', 'hip'].includes(g.type), label + ': bad edge type ' + g.type);
  for (const f of js.faces) assert.ok(Array.isArray(f.polygon_3d) && 'source_ring' in f && 'source_edge' in f);
  return { maxPlaneErr, areaErr, maxSliceErr, checked };
}

function pointSetMaxErr(a, b) {
  let e = 0;
  for (const p of a) {
    let bd = Infinity;
    for (const q of b) bd = Math.min(bd, Math.hypot(p.x - q.x, p.y - q.y));
    e = Math.max(e, bd);
  }
  return e;
}
function centroid(pts) {
  let x = 0, y = 0;
  for (const p of pts) { x += p.x; y += p.y; }
  return { x: x / pts.length, y: y / pts.length };
}
function ringMatchErr(a, b) {
  // 以质心最近对齐：尝试 b 的循环移位与正反序，比较对应点
  const n = a.length;
  if (b.length !== n) return Infinity;
  let best = Infinity;
  for (const rev of [false, true]) {
    for (let sh = 0; sh < n; sh++) {
      let e = 0;
      for (let i = 0; i < n; i++) {
        const j = rev ? (n - 1 - ((i + sh) % n)) : ((i + sh) % n);
        e = Math.max(e, Math.hypot(a[i].x - b[j].x, a[i].y - b[j].y));
      }
      best = Math.min(best, e);
    }
  }
  return best;
}
// 两环折线的双向 Hausdorff（点到对方边段距离），容忍剖分细分点与顺序差异
function pointToSegDist(p, a, b) {
  const abx = b.x - a.x, aby = b.y - a.y;
  const L2 = abx * abx + aby * aby || 1;
  let t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / L2;
  t = Math.max(0, Math.min(1, t));
  const qx = a.x + abx * t, qy = a.y + aby * t;
  return Math.hypot(p.x - qx, p.y - qy);
}
function ringHausdorff(a, b) {
  let e = 0;
  for (const p of a) {
    let bd = Infinity;
    for (let i = 0; i < b.length; i++) bd = Math.min(bd, pointToSegDist(p, b[i], b[(i + 1) % b.length]));
    e = Math.max(e, bd);
  }
  for (const p of b) {
    let bd = Infinity;
    for (let i = 0; i < a.length; i++) bd = Math.min(bd, pointToSegDist(p, a[i], a[(i + 1) % a.length]));
    e = Math.max(e, bd);
  }
  return e;
}
// 两多边形是否有内部重叠（共享边/点不算）
function interiorOverlap(A, B) {
  for (let i = 0; i < A.length; i++) {
    const a = A[i], b = A[(i + 1) % A.length];
    for (let j = 0; j < B.length; j++) {
      const c = B[j], d = B[(j + 1) % B.length];
      // 严格穿越（非共线、交点在两线段内部）
      const r = { x: b.x - a.x, y: b.y - a.y }, s = { x: d.x - c.x, y: d.y - c.y };
      const rxs = r.x * s.y - r.y * s.x;
      if (Math.abs(rxs) > 1e-12) {
        const qp = { x: c.x - a.x, y: c.y - a.y };
        const t = (qp.x * s.y - qp.y * s.x) / rxs;
        const u = (qp.x * r.y - qp.y * r.x) / rxs;
        if (t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9) return true;
      }
    }
  }
  for (const p of A) { const pir = E.geometry.pointInRing(p, B); if (pir.inside && !pir.onBoundary) return true; }
  for (const p of B) { const pir = E.geometry.pointInRing(p, A); if (pir.inside && !pir.onBoundary) return true; }
  return false;
}

/* ---------- 样例 ---------- */
const samples = ['l_shape_asymmetric.json', 'courtyard_mansion.json', 'symmetric_cross.json'];
for (const f of samples) {
  const doc = JSON.parse(fs.readFileSync(path.join(SAMPLE_DIR, f), 'utf8'));
  check('sample ' + f, () => {
    const t0 = Date.now();
    const res = E.compute(doc);
    const dt = Date.now() - t0;
    const r = verifyResult(doc, res, f);
    console.log(`  ${f}: ${dt}ms planeErr=${r.maxPlaneErr.toExponential(1)} areaErr=${r.areaErr.toExponential(1)} sliceErr=${r.maxSliceErr.toExponential(1)} slices=${r.checked} nodes=${res.nodes.length}`);
    assert.ok(dt < 2000, f + ' compute too slow ' + dt + 'ms');
  });
}

/* ---------- 手工构造的经典退化案例 ---------- */
function polyDoc(name, verts, edgeOpts, holes = []) {
  return { name, outer: { vertices: verts, edges: edgeOpts }, holes };
}
const S = (slope, gable = false) => ({ slope, gable });
// 单位正方形等坡 → 中心四路聚类 degree4
check('square uniform 4-way cluster', () => {
  const doc = polyDoc('sq', [[0, 0], [10, 0], [10, 10], [0, 10]], [S(1), S(1), S(1), S(1)]);
  const res = E.compute(doc);
  verifyResult(doc, res, 'square');
  const c = res.nodes.find(n => Math.abs(n.x - 5) < 1e-6 && Math.abs(n.y - 5) < 1e-6);
  assert.ok(c, 'center cluster missing');
  const deg = res.gedges.filter(g => !g.eave && (g.u === c.id || g.v === c.id)).length;
  assert.ok(deg >= 4, 'center degree ' + deg + ' < 4');
});
// 20x16 矩形等坡 → 两 h=8 节点 + 水平脊
check('rectangle 20x16 ridge', () => {
  const doc = polyDoc('rect', [[0, 0], [20, 0], [20, 16], [0, 16]], [S(1), S(1), S(1), S(1)]);
  const res = E.compute(doc);
  verifyResult(doc, res, 'rect');
  const ridge = res.gedges.find(g => g.type === 'ridge');
  assert.ok(ridge, 'no ridge');
  const u = res.nodes[ridge.u], v = res.nodes[ridge.v];
  assert.ok(Math.abs(u.h - 8) < 1e-6 && Math.abs(v.h - 8) < 1e-6, 'ridge h');
  assert.ok(Math.abs((u.y + v.y) / 2 - 8) < 1e-6);
});
// 均匀 L（无山墙）→ h=3 中心四路 K=(3,3)
check('uniform L 4-way at (3,3)', () => {
  const v = [[0, 0], [16, 0], [16, 6], [6, 6], [6, 14], [0, 14]];
  const doc = polyDoc('Luni', v, [S(1), S(1), S(1), S(1), S(1), S(1)]);
  const res = E.compute(doc);
  verifyResult(doc, res, 'Luni');
  const k = res.nodes.find(n => Math.abs(n.x - 3) < 1e-6 && Math.abs(n.y - 3) < 1e-6 && Math.abs(n.h - 3) < 1e-6);
  assert.ok(k, 'K(3,3) missing');
  const deg = res.gedges.filter(g => !g.eave && (g.u === k.id || g.v === k.id)).length;
  assert.ok(deg >= 4, 'K degree ' + deg);
});
// 双非相邻山墙合法
check('two separated gables valid', () => {
  const doc = polyDoc('g2', [[0, 0], [12, 0], [12, 8], [0, 8]], [S(1), S(1, true), S(1), S(1, true)]);
  const res = E.compute(doc);
  verifyResult(doc, res, 'g2');
  assert.ok(res.faces.filter(f => f.gable).length === 2);
});
// 加权矩形 + 一个山墙
check('weighted rect with gable', () => {
  const doc = polyDoc('wg', [[0, 0], [20, 0], [20, 10], [0, 10]], [S(0.7), S(2.5, true), S(1.3), S(0.4)]);
  const res = E.compute(doc);
  verifyResult(doc, res, 'wg');
});

/* ---------- 非法输入 ---------- */
function expectInvalid(label, doc, ringHint) {
  check(label, () => {
    const errs = E.validateDoc(doc);
    assert.ok(errs.length > 0, label + ': should be invalid');
    if (ringHint !== undefined) assert.ok(errs.some(e => e.ring === ringHint), label + ': no error on ring ' + ringHint + ' got ' + JSON.stringify(errs));
    const res = E.compute(doc);
    assert.ok(!res.ok, label + ': compute should reject');
  });
}
expectInvalid('adjacent gables rejected with ring+edge',
  polyDoc('bad', [[0, 0], [10, 0], [10, 10], [0, 10]], [S(1, true), S(1, true), S(1), S(1)]), 0);
expectInvalid('self intersection rejected',
  polyDoc('bowtie', [[0, 0], [10, 10], [10, 0], [0, 10]], [S(1), S(1), S(1), S(1)]), 0);
expectInvalid('slope out of range',
  polyDoc('slope', [[0, 0], [10, 0], [10, 10], [0, 10]], [S(0.05), S(1), S(1), S(1)]), 0);
expectInvalid('slope too high',
  polyDoc('slope2', [[0, 0], [10, 0], [10, 10], [0, 10]], [S(1), S(11), S(1), S(1)]), 0);
expectInvalid('hole outside outer',
  polyDoc('hout', [[0, 0], [20, 0], [20, 20], [0, 20]], [S(1), S(1), S(1), S(1)],
    [{ vertices: [[30, 30], [30, 40], [40, 40], [40, 30]], edges: [S(1), S(1), S(1), S(1)] }]), 1);
expectInvalid('hole crossing outer',
  polyDoc('hcross', [[0, 0], [20, 0], [20, 20], [0, 20]], [S(1), S(1), S(1), S(1)],
    [{ vertices: [[-5, 5], [5, 5], [5, 15], [-5, 15]], edges: [S(1), S(1), S(1), S(1)] }]), 1);
expectInvalid('duplicate vertex',
  polyDoc('dup', [[0, 0], [10, 0], [10, 0], [10, 10], [0, 10]], [S(1), S(1), S(1), S(1), S(1)]), 0);
check('17 holes rejected', () => {
  const holes = [];
  for (let i = 0; i < 17; i++) {
    const x = (i % 5) * 3 + 2, y = Math.floor(i / 5) * 4 + 2;
    holes.push({ vertices: [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]], edges: [S(1), S(1), S(1), S(1)] });
  }
  const doc = polyDoc('many', [[0, 0], [30, 0], [30, 30], [0, 30]], [S(1), S(1), S(1), S(1)], holes);
  const errs = E.validateDoc(doc);
  assert.ok(errs.some(e => e.code === 'too-many-holes'));
});
check('257 vertices rejected', () => {
  const verts = [];
  const n = 257;
  for (let i = 0; i < n; i++) { const a = i / n * Math.PI * 2; verts.push([100 + 60 * Math.cos(a), 100 + 60 * Math.sin(a)]); }
  const doc = polyDoc('big', verts, verts.map(() => S(1)));
  const errs = E.validateDoc(doc);
  assert.ok(errs.some(e => e.code === 'too-many-vertices'));
});
check('wrong orientation rejected', () => {
  const doc = polyDoc('cw', [[0, 0], [0, 10], [10, 10], [10, 0]], [S(1), S(1), S(1), S(1)]);
  const errs = E.validateDoc(doc);
  assert.ok(errs.some(e => e.code === 'orientation'));
});

/* ---------- 良态随机模糊（严格不变量，80 例） ---------- */
const FUZZ_N = 80;
let fuzzPass = 0, fuzzSkip = 0;
for (let seed = 1; seed <= FUZZ_N; seed++) {
  check('clean fuzz seed ' + seed, () => {
    const doc = F.makeCleanFuzz(seed);
    const errs = E.validateDoc(doc);
    if (errs.length) { fuzzSkip++; return; }
    const t0 = Date.now();
    const res = E.compute(doc);
    const dt = Date.now() - t0;
    const r = verifyResult(doc, res, 'fuzz' + seed);
    assert.ok(dt < 2000, 'fuzz compute slow ' + dt);
    fuzzPass++;
    if (seed % 20 === 0) console.log(`  clean fuzz ${seed}: ${dt}ms nodes=${res.nodes.length} sliceErr=${r.maxSliceErr.toExponential(1)}`);
  });
}

/* ---------- 极端参数压力（全斜率带 + 山墙 + 多洞）：不得抛错/NaN/幽灵 ---------- */
for (let seed = 1; seed <= 20; seed++) {
  check('wild stress seed ' + seed, () => {
    const doc = F.makeFuzzDoc(seed + 500);
    if (E.validateDoc(doc).length) return;
    const res = E.compute(doc);
    assert.ok(res.ok, 'wild compute failed');
    for (const n of res.nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.h), 'NaN node');
    for (const g of res.gedges) {
      const u = res.nodes[g.u], v = res.nodes[g.v];
      assert.ok(u && v && E.geometry.dist(u, v) >= 1e-10, 'ghost edge E' + g.id);
    }
  });
}

/* ---------- 满额性能：256 顶点 + 16 孔（工程权重带） ---------- */
check('max quota 256 verts / 16 holes < 2s', () => {
  const doc = F.makeMaxDoc();
  const total = doc.outer.vertices.length + doc.holes.reduce((s, h) => s + h.vertices.length, 0);
  assert.strictEqual(total, 256);
  assert.strictEqual(doc.holes.length, 16);
  const errs = E.validateDoc(doc);
  assert.ok(errs.length === 0, 'max doc invalid: ' + JSON.stringify(errs.slice(0, 3)));
  const t0 = Date.now();
  const res = E.compute(doc);
  const dt = Date.now() - t0;
  const r = verifyResult(doc, res, 'maxquota', { tol: 2e-5 });
  console.log(`  maxquota: ${dt}ms nodes=${res.nodes.length} skelEdges=${res.gedges.filter(g => !g.eave).length} sliceErr=${r.maxSliceErr.toExponential(1)} warnings=${res.warnings.length}`);
  assert.ok(dt < 2000, 'max quota compute ' + dt + 'ms >= 2000');
});
// 满额 + 全斜率极端带的性能/健壮性（不要求严格剖分不变量）
check('max quota wild weights completes < 5s no NaN', () => {
  const rnd = F.mulberry32(999);
  const doc = F.makeMaxDoc();
  doc.outer.edges = F.randomEdges(rnd, doc.outer.vertices.length, 0.05);
  doc.holes.forEach(h => { h.edges = F.randomEdges(rnd, 4, 0.05); });
  const t0 = Date.now();
  const res = E.compute(doc);
  const dt = Date.now() - t0;
  assert.ok(res.ok);
  for (const n of res.nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.h));
  console.log(`  maxquota-wild: ${dt}ms nodes=${res.nodes.length}`);
  assert.ok(dt < 5000, 'wild max too slow ' + dt);
});

/* ---------- 确定性 ---------- */
check('deterministic output', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(SAMPLE_DIR, 'courtyard_mansion.json'), 'utf8'));
  const a = E.exportSkeletonJSON(E.compute(doc));
  const b = E.exportSkeletonJSON(E.compute(doc));
  assert.strictEqual(a, b);
});

console.log('\n' + '='.repeat(60));
console.log(`PASS ${pass}  FAIL ${fail}`);
if (fail) { console.log('Failures:', failures.map(f => f.name).join('\n  ')); process.exit(1); }
console.log('ALL CHECKS PASSED');
