// 复现指定 fuzz 种子的问题并打印图结构
const E = require('../src/engine.js');
const { makeFuzzDoc, makeMaxDoc } = require('./fuzzlib.js');

const target = process.argv[2] === 'max' ? makeMaxDoc() : makeFuzzDoc(parseInt(process.argv[2] || '2', 10));
const errs = E.validateDoc(target);
if (errs.length) { console.log('GEN DOC INVALID:', errs.slice(0, 5)); process.exit(0); }
const res = E.compute(target);
if (!res.ok) { console.log('COMPUTE FAILED', res.errors); process.exit(1); }
console.log('nodes', res.nodes.length, 'gedges', res.gedges.length, 'warnings', res.warnings);
// 幽灵边
for (const g of res.gedges) {
  const u = res.nodes[g.u], v = res.nodes[g.v];
  const d = E.geometry.dist(u, v);
  if (d < 1e-9) {
    console.log('GHOST E' + g.id, 'u=N' + g.u, JSON.stringify({ x: u.x, y: u.y, h: u.h, t: u.event_type, eids: u.edge_ids }),
      'v=N' + g.v, JSON.stringify({ x: v.x, y: v.y, h: v.h, t: v.event_type, eids: v.edge_ids }),
      'd=' + d, 'pair', g.pair, 'eave', !!g.eave);
  }
}
// 同 pair 多条边
const byPair = new Map();
for (const g of res.gedges.filter(x => !x.eave)) {
  const k = g.pair.slice().sort((a, b) => a - b).join(',');
  if (!byPair.has(k)) byPair.set(k, []);
  byPair.get(k).push(g);
}
for (const [k, gs] of byPair) if (gs.length > 1) {
  console.log('DUP PAIR', k, gs.map(g => `E${g.id}(N${g.u}-N${g.v},${g.type})`).join(' '));
}
// 面环度数异常
for (const f of res.faces) {
  const ids = new Set(f.nodes);
  // 检查 face cycle 中相邻节点间是否真有图边
  for (let i = 0; i < f.nodes.length; i++) {
    const a = f.nodes[i], b = f.nodes[(i + 1) % f.nodes.length];
    const has = res.gedges.some(g => (g.u === a && g.v === b) || (g.u === b && g.v === a));
    if (!has) console.log('FACE', f.eid, 'cycle edge N' + a + '->N' + b + ' missing in graph');
  }
}
// 打印事件节点序列
for (const n of res.nodes.filter(n => n.event_type !== 'eave')) {
  console.log('EV N' + n.id, n.x.toFixed(4), n.y.toFixed(4), 'h=' + n.h.toFixed(5), n.event_type, '[' + n.edge_ids + ']');
}
