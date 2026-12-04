/**
 * 性能基准：对给定 JSON 运行多次追踪并计时。
 * 用法：node tools/bench.mjs [json路径] [次数]
 */
import { readFileSync } from 'node:fs';
import { trace, serializeResult } from '../src/tracer.js';

const path = process.argv[2] || '/tmp/hatch-full.json';
const runs = Number(process.argv[3] || 5);
const doc = JSON.parse(readFileSync(path, 'utf8'));

// 预热 + 正确性摘要
const r0 = trace(doc);
const exportJson = JSON.stringify(serializeResult(r0));
console.log(`模型: ${doc.vertices.length} 顶点 / ${doc.faces.length} 面`);
console.log(`结果: ${r0.segments.length} 片段 / ${r0.stats.crossings} 跨棱 / 停因 ${r0.stop.reason}`);
console.log(`导出 JSON 体积: ${(exportJson.length / 1024).toFixed(1)} KiB`);

const times = [];
for (let i = 0; i < runs; i++) {
  const t0 = performance.now();
  const r = trace(doc);
  const t1 = performance.now();
  serializeResult(r);
  times.push(t1 - t0);
}
times.sort((a, b) => a - b);
const sum = times.reduce((a, b) => a + b, 0);
console.log(`追踪+导出 ${runs} 次: min=${times[0].toFixed(2)}ms median=${times[Math.floor(runs / 2)].toFixed(2)}ms mean=${(sum / runs).toFixed(2)}ms max=${times[runs - 1].toFixed(2)}ms`);
