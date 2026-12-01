// bench.js — 满额 1200x48 性能与方案检查
// 用法: node tools/bench.js [full.json] [out.kfr1]
const fs = require('fs');
const K = require('../kfr-engine.js');

const file = process.argv[2] || '/tmp/kfrtest/full.json';
const out = process.argv[3] || '/tmp/kfrtest/full.kfr1';
const raw = fs.readFileSync(file, 'utf8');

let t = performance.now();
const obj = JSON.parse(raw);
const ds = K.parsePoseInput(obj, file);
const parseMs = performance.now() - t;
console.log(`parse+validate+FK precompute: ${parseMs.toFixed(1)} ms  (${(raw.length / 1024 / 1024).toFixed(2)} MB)`);

function run(label, tol, locked) {
  // 多次取最好/平均？这里模拟用户改一次参数后的单次冷算
  const t0 = performance.now();
  const plan = K.solvePlan(ds, tol, locked);
  const ms = performance.now() - t0;
  fs.writeFileSync(out, plan.bytes);
  const dec = K.decodeKFR1(plan.bytes);
  console.log(`\n[${label}] tol=${tol} locked=${JSON.stringify(locked)}`);
  console.log(`  solve+encode: ${ms.toFixed(1)} ms (engine reported ${plan.solveMs.toFixed(1)})`);
  console.log(`  size=${plan.size} bytes  const=${plan.constSize} var=${plan.varCost}  segments=${plan.segments.length}  keyframes=${plan.keyframes.length}`);
  console.log(`  worst world err=${Math.max(...plan.frameMax)}  max bone=${Math.max(...plan.boneMax)}`);
  console.log(`  decode roundtrip ok=${dec.ok}${dec.ok ? '' : ' ' + JSON.stringify(dec.error)}`);
  console.log(`  first keys: ${plan.segments.slice(0, 6).map(s => `[${s.a},${s.b})m${s.mode}`).join(' ')} ... last: ${plan.segments.slice(-3).map(s => `[${s.a},${s.b})m${s.mode}`).join(' ')}`);
  return plan;
}

run('导入默认参数', obj.tolerance, obj.locked);
run('改大误差限值(全候选扫描)', 100000, obj.locked);
run('改误差为0+锁全部帧', 0, Array.from({ length: ds.N }, (_, i) => i));
run('改误差为1且无锁', 1, []);
run('反复改回默认', obj.tolerance, obj.locked);
