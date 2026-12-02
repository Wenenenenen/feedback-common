// 快速冒烟：跑 samples 并打印结构与不变量
const fs = require('fs');
const path = require('path');
const E = require('../src/engine.js');

const dir = path.join(__dirname, '..', 'samples', 'cases');
const files = ['l_shape_asymmetric.json', 'courtyard_mansion.json', 'symmetric_cross.json'];

for (const f of files) {
  const doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const t0 = Date.now();
  const res = E.compute(doc);
  const dt = Date.now() - t0;
  console.log('='.repeat(80));
  console.log(f, 'compute', dt, 'ms', res.ok ? '' : 'FAILED');
  if (!res.ok) { console.log(JSON.stringify(res.errors, null, 2)); continue; }
  console.log('stats:', JSON.stringify(res.stats, null, 1));
  console.log('warnings:', res.warnings);
  console.log('nodes:');
  for (const n of res.nodes) {
    console.log(`  N${n.id} (${n.x.toFixed(4)}, ${n.y.toFixed(4)}) h=${n.h.toFixed(4)} ${n.event_type} eids=[${n.edge_ids.join(',')}]`);
  }
  console.log('skeleton edges:');
  for (const g of res.gedges.filter(g => !g.eave)) {
    const u = res.nodes[g.u], v = res.nodes[g.v];
    console.log(`  E${g.id} N${g.u}->N${g.v} (${u.x.toFixed(3)},${u.y.toFixed(3)},${u.h.toFixed(3)})-(${v.x.toFixed(3)},${v.y.toFixed(3)},${v.h.toFixed(3)}) type=${g.type} pair=[${g.pair.join(',')}]`);
  }
  console.log('faces:');
  for (const fc of res.faces) {
    const area2 = Math.abs(E.geometry.signedArea(fc.polygon_3d.map(p => ({ x: p[0], y: p[1] }))));
    console.log(`  eid${fc.eid} r${fc.source_ring}e${fc.source_edge} ${fc.gable ? 'GABLE' : 's=' + fc.slope} area2d=${area2.toFixed(4)} poly=${JSON.stringify(fc.polygon_3d.map(p => p.map(q => +q.toFixed(3))))}`);
  }
  // 切面一致性
  const hmax = res.stats.max_height;
  let maxSliceErr = 0;
  for (let k = 1; k < 40; k++) {
    const h = hmax * k / 41;
    const wf = E.sliceWavefront(res, h);
    const ms = E.sliceRoofMesh(res, h);
    if (wf.length !== ms.length) {
      console.log(`  slice h=${h.toFixed(3)} ring count mismatch wf=${wf.length} mesh=${ms.length}`);
      continue;
    }
    for (let i = 0; i < wf.length; i++) {
      const a = wf[i], b = ms[i];
      // 比较点集（顺序可能不同）：用质心对齐后按最近匹配粗查
      const ca = centroid(a), cb = centroid(b);
      let err = 0;
      for (const p of a) {
        let bd = Infinity;
        for (const q of b) bd = Math.min(bd, Math.hypot(p.x - q.x, p.y - q.y));
        err = Math.max(err, bd);
      }
      maxSliceErr = Math.max(maxSliceErr, err);
    }
  }
  console.log('max slice point-set err vs mesh:', maxSliceErr.toExponential(3));
}

function centroid(pts) {
  let x = 0, y = 0;
  for (const p of pts) { x += p.x; y += p.y; }
  return { x: x / pts.length, y: y / pts.length };
}
