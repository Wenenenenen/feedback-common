/*
 * 高强度随机对拍：快速区间费用表 vs 逐基线边暴力 Dijkstra。
 * 用法：node tools/fuzz.js [种子数量，默认 20000]
 */
const E = require('../src/engine.js');

function mulberry32(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomGraph(seed) {
  const rand = mulberry32(seed);
  const n = 2 + Math.floor(rand() * 14); // 2..15
  const ids = Array.from({ length: n }, (_, i) => (rand() < 0.5 ? `n${i}` : i));
  const nodes = ids.map((id, i) => ({ id, xy: [i * 10, Math.round(rand() * 50)] }));
  const m = 1 + Math.floor(rand() * 60); // 1..60
  const roads = [];
  let nextId = 1;
  for (let i = 0; i < m; i++) {
    let a = Math.floor(rand() * n);
    let b = Math.floor(rand() * n);
    if (a === b) b = (b + 1 + Math.floor(rand() * (n - 1))) % n;
    // 少量平行边：同一对端点重复
    if (rand() < 0.25 && roads.length > 0) {
      const prev = roads[Math.floor(rand() * roads.length)];
      const ai = ids.indexOf(prev.a);
      const bi = ids.indexOf(prev.b);
      a = ai; b = bi;
    }
    roads.push({ id: nextId++, a: ids[a], b: ids[b], cost: 1 + Math.floor(rand() * 8) });
  }
  return { start: ids[Math.floor(rand() * n)], end: ids[Math.floor(rand() * n)], nodes, roads };
}

const N = Number(process.argv[2] || 20000);
let connected = 0;
let rows = 0;
const t0 = Date.now();
for (let seed = 1; seed <= N; seed++) {
  const data = randomGraph(seed * 7919 + 13);
  let res;
  let model;
  try {
    model = E.normalizeGraph(data);
    res = E.analyzeModel(model);
  } catch (err) {
    console.error('normalize/analyze threw on seed', seed, err);
    process.exit(1);
  }
  if (!res.reachable) continue;
  connected++;
  for (const row of res.rows) {
    rows++;
    const brute = E.dijkstra(model, res.sIdx, row.closureRid);
    const expect = Number.isFinite(brute.dist[res.tIdx]) ? brute.dist[res.tIdx] : null;
    if (row.cost !== expect) {
      console.error('MISMATCH seed', seed, 'closureId', row.closureId, 'fast', row.cost, 'brute', expect);
      console.error(JSON.stringify(data));
      process.exit(1);
    }
  }
}
console.log(`fuzz OK: ${N} graphs, ${connected} connected, ${rows} rows matched brute force in ${Date.now() - t0}ms`);
