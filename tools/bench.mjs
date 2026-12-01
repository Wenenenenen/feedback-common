#!/usr/bin/env node
/*
 * 规模与修补基准：
 *   node tools/bench.mjs
 * 生成 4000 命令 / 256 资源 / 10000 访存的确定性满额用例，
 * 多次测量 analyze 耗时（门槛 1500ms），并验证样例修补与 JSON 往返零风险。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import BE from '../src/engine.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MS_LIMIT = 1500;

function median(xs) { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }

console.log('=== 满额规模基准（4000 命令 / 256 资源 / 10000 访存）===');
const stress = BE.generateStress({ seed: 20261202 });
const nCmd = stress.submissions.reduce((n, s) => n + s.commands.length, 0);
const nAcc = stress.submissions.reduce((n, s) => n + s.commands.filter((c) => c.accesses).reduce((m, c) => m + c.accesses.length, 0), 0);
console.log('生成规格: commands=' + nCmd + ' resources=' + stress.resources.length + ' accesses=' + nAcc +
  ' submissions=' + stress.submissions.length);

const times = [];
let report;
for (let i = 0; i < 5; i++) {
  const t = performance.now();
  report = BE.analyze(stress);
  times.push(performance.now() - t);
}
console.log('analyze 耗时(ms): ' + times.map((x) => x.toFixed(1)).join(' / ') +
  '  median=' + median(times).toFixed(1) + '  best=' + Math.min(...times).toFixed(1));
console.log('结果: findings=' + report.findings.length + ' links=' + report.links.length +
  ' byCode=' + JSON.stringify(report.byCode));
if (Math.min(...times) >= MS_LIMIT) {
  console.error('FAIL: 满额分析最快耗时 ' + Math.min(...times).toFixed(1) + 'ms >= ' + MS_LIMIT + 'ms');
  process.exit(1);
}
console.log('PASS: 满额分析 < ' + MS_LIMIT + 'ms');

console.log('\n=== 三个官方样例 ===');
for (const name of ['valid_chained_frame', 'layout_and_raw_hazards', 'out_of_order_timeline']) {
  const doc = JSON.parse(await readFile(path.join(root, 'samples', 'cases', name + '.json'), 'utf8'));
  const r = BE.analyze(doc);
  console.log(name.padEnd(26) + ' ok=' + String(r.ok).padEnd(5) + ' findings=' + r.findings.length +
    ' ' + r.durationMs + 'ms codes=' + JSON.stringify(r.byCode));
}

console.log('\n=== 修补 + 导出/导入往返（layout_and_raw_hazards）===');
const hazardDoc = JSON.parse(await readFile(path.join(root, 'samples', 'cases', 'layout_and_raw_hazards.json'), 'utf8'));
const rep = BE.repair(hazardDoc);
const reparsed = BE.parseJSON(BE.toJSON(rep.doc));
const rr = BE.analyze(reparsed.doc);
console.log('插入屏障=' + rep.count + ' intraClean=' + rep.intraClean + ' 往返后 ok=' + rr.ok + ' findings=' + rr.findings.length);
if (rep.count !== 1 || !rep.intraClean || !rr.ok) {
  console.error('FAIL: 修补/往返校验未达预期');
  process.exit(1);
}
console.log('PASS: 最少插入 1 条，修补后导出 JSON 再导入零风险');

console.log('\n=== 死锁演示 ===');
const dl = BE.analyze(BE.makeDeadlockDoc());
console.log('环=' + JSON.stringify(dl.semaphoreGraph.cycles.map((c) => c.ids)));
if (dl.semaphoreGraph.cycles.length !== 1) { console.error('FAIL: 死锁环检出异常'); process.exit(1); }
console.log('PASS: 三环死锁完整检出');
console.log('\n全部基准通过。');
