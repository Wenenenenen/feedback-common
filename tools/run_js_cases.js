// run_js_cases.js — 用浏览器端同一引擎跑交叉用例，写出 .kfr1 与 actual.json
// 用法: node tools/run_js_cases.js <casesDir>
const fs = require('fs');
const path = require('path');
const K = require('../kfr-engine.js');

const dir = process.argv[2] || '/tmp/kfrtest/cases';
const ids = fs.readFileSync(path.join(dir, 'cases.txt'), 'utf8').trim().split('\n');
const summary = [];
for (const id of ids) {
  const file = path.join(dir, `case_${id}.json`);
  const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ds = K.parsePoseInput(obj, file);
  const plan = K.solvePlan(ds, obj.tolerance, obj.locked || []);
  fs.writeFileSync(path.join(dir, `case_${id}.kfr1`), plan.bytes);
  // 再用引擎自己的严格解码器回环一次
  const back = K.decodeKFR1(plan.bytes);
  if (!back.ok) throw new Error(`case ${id}: self decode failed ${JSON.stringify(back.error)}`);
  summary.push({
    id, N: plan.N, B: plan.B, tol: plan.tolerance, locked: plan.locked,
    size: plan.size,
    keys: plan.segments.map(s => [s.b, s.mode]),
    lens: plan.segments.map(s => s.L),
    solveMs: Number(plan.solveMs.toFixed(3)),
    selfDecodeOk: true,
  });
}
fs.writeFileSync(path.join(dir, 'actual.json'), JSON.stringify(summary, null, 2));
const totalMs = summary.reduce((s, c) => s + c.solveMs, 0);
console.log(`JS solved ${summary.length} cases, engine time total ${totalMs.toFixed(1)} ms, max ${Math.max(...summary.map(c => c.solveMs)).toFixed(2)} ms`);
