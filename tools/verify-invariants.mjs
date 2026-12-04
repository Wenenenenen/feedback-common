/**
 * 不变量校验：对任意输入 JSON 运行追踪并检查几何/拓扑一致性。
 * 用法：node tools/verify-invariants.mjs <json路径>
 * 退出码非 0 表示发现违例。
 */
import { readFileSync } from 'node:fs';
import { trace, buildMesh } from '../src/tracer.js';

const path = process.argv[2] || '/tmp/hatch-full.json';
const doc = JSON.parse(readFileSync(path, 'utf8'));
const mesh = buildMesh(doc);
const r = trace(doc);

const failures = [];
const check = (cond, msg) => { if (!cond) failures.push(msg); };

check(r.ok, `trace.ok=false: ${r.stop?.message}`);
check(r.segments.length > 0, '没有任何片段');

// 1. 相邻片段端点严格相同
for (let i = 1; i < r.segments.length; i++) {
  const a = r.segments[i - 1].to;
  const b = r.segments[i].from;
  const gap = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  check(gap < 1e-9, `片段 ${i - 1}->${i} 端点间隙 ${gap}`);
}

// 2. 末段终点 == stop.point
const last = r.segments[r.segments.length - 1];
if (last) {
  const err = Math.max(...last.to.map((v, k) => Math.abs(v - r.stop.point[k])));
  check(err < 1e-9, `末段终点与 stop.point 偏差 ${err}`);
}

// 3. 段长为正且总和 == traveled
for (const s of r.segments) check(s.length > 0, `片段 ${s.order} 长度非正`);
const sumLen = r.segments.reduce((a, s) => a + s.length, 0);
check(Math.abs(sumLen - r.stats.traveled) < 1e-7 * Math.max(1, r.stats.traveled),
  `长度守恒失败: 段和 ${sumLen} vs traveled ${r.stats.traveled}`);

// 4. cross 段出口边恰有两个面；终止段的停因与 stop 一致
for (const s of r.segments) {
  if (s.endReason === 'cross') {
    const key = `${s.edgeOut[0]}|${s.edgeOut[1]}`;
    const e = mesh.edgeMap.get(key) || mesh.edgeMap.get(`${s.edgeOut[1]}|${s.edgeOut[0]}`);
    check(!!e && e.occurrences.length === 2, `片段 ${s.order} cross 边 ${key} 邻接数=${e?.occurrences.length}`);
  }
}
check(last && last.endReason === r.stop.reason,
  `末段 endReason=${last?.endReason} 与 stop.reason=${r.stop.reason} 不一致`);

// 5. 停因几何与拓扑吻合
if (r.stop.edge) {
  const key = `${r.stop.edge[0]}|${r.stop.edge[1]}`;
  const e = mesh.edgeMap.get(key) || mesh.edgeMap.get(`${r.stop.edge[1]}|${r.stop.edge[0]}`);
  check(!!e, `stop 边 ${key} 不在网格中`);
  if (r.stop.reason === 'open_edge') check(e.occurrences.length === 1, 'open_edge 但邻接面数 != 1');
  if (r.stop.reason === 'nonmanifold_edge') check(e.occurrences.length > 2, 'nonmanifold 但邻接面数 <= 2');
  if (r.stop.reason === 'blocked_edge') check(mesh.blocked.has(key), 'blocked_edge 但边不在禁行集合');
}
if (r.stop.reason === 'vertex') check(r.stop.vertexId != null, 'vertex 停因缺少 vertexId');

// 6. 每个片段端点确实落在所属面的平面/三角形内（重心非负容差）
for (const s of r.segments) {
  const w = s.toBarycentric ?? s.toBary;
  if (w) check(w.every((x) => x >= -1e-7), `片段 ${s.order} 终点重心越界: ${w}`);
}

console.log(`文件 ${path}`);
console.log(`面数 ${mesh.faceCount}，片段 ${r.segments.length}，跨棱 ${r.stats.crossings}，停因 ${r.stop.reason}`);
console.log(`行程 ${r.stats.traveled.toFixed(6)}，重复面 ${r.stats.revisits.length}`);
if (failures.length) {
  console.error('INVARIANT FAILURES:');
  for (const f of failures) console.error(' -', f);
  process.exit(1);
}
console.log('全部不变量通过 ✓');
