'use strict';
/* 满额 1024 边性能测试：AABB 高度重叠的最坏场景 + 无接触需跑完全部边对的场景。 */
const path = require('path');
const E = require(path.join(__dirname, '..', 'engine.js'));

function ring(id, role, n, cx, cy, rad, drift, rotate) {
  const start = [], end = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    start.push([Math.round(cx + rad * Math.cos(a)), Math.round(cy + rad * Math.sin(a))]);
    end.push([
      Math.round(cx + drift + rad * Math.cos(a + (rotate || 0))),
      Math.round(cy + rad * Math.sin(a + (rotate || 0))),
    ]);
  }
  return { id, role, start, end, offset: 0 };
}

function worstOverlap() {
  const rings = [ring('outer', 'outer', 64, 0, 0, 900000, 0, 0)];
  let used = 64, k = 0;
  while (used < 1024) {
    const n = 32;
    const ang = (k / 30) * Math.PI * 2;
    const cx = Math.round(400000 * Math.cos(ang)), cy = Math.round(400000 * Math.sin(ang));
    rings.push(ring('h' + k, 'hole', n, cx, cy, 30000, (k % 2 ? 1 : -1) * 200000, 0.3));
    used += n; k++;
  }
  return { rings };
}

function noContact() {
  const rings = [ring('outer', 'outer', 64, 0, 0, 900000, 0, 0)];
  let used = 64, k = 0;
  for (let gx = 0; gx < 7 && used < 1024; gx++) {
    for (let gy = 0; gy < 7 && used < 1024; gy++) {
      const n = 24;
      const cx = -600000 + gx * 180000, cy = -600000 + gy * 180000;
      rings.push(ring('h' + k, 'hole', n, cx, cy, 40000, (k % 2 ? 1 : -1) * 5000, 0));
      used += n; k++;
    }
  }
  return { rings };
}

for (const [name, data] of [['worst-overlap', worstOverlap()], ['no-contact', noContact()]]) {
  const edges = data.rings.reduce((s, r) => s + r.start.length, 0);
  const t0 = process.hrtime.bigint();
  const r = E.check(data);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`${name.padEnd(14)} edges=${edges} ${ms.toFixed(1).padStart(8)}ms  ok=${r.ok} time=${r.time} failures=${r.failures.length}`);
  if (ms > 12000) { console.error('EXCEEDED 12s BUDGET'); process.exit(1); }
}
console.log('within 12s budget: PASS');
