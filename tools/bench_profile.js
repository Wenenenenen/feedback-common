// bench_profile.js — 模拟 App：导入后建一次画像，改 tol/锁帧时瞬时求解
const fs = require('fs');
const K = require('../kfr-engine.js');

const file = process.argv[2] || '/tmp/kfrtest/full.json';
const out = process.argv[3] || '/tmp/kfrtest/full-profile.kfr1';
const obj = JSON.parse(fs.readFileSync(file, 'utf8'));

let t = performance.now();
const ds = K.parsePoseInput(obj, file);
console.log(`parse: ${(performance.now() - t).toFixed(1)} ms`);

t = performance.now();
const prof = K.buildProfile(ds, f => { if (Math.abs(f - 1) < 1e-9) process.stdout.write(''); });
const profMs = performance.now() - t;
console.log(`buildProfile (1200x48, both modes full scan): ${profMs.toFixed(1)} ms`);
console.log(`profile fm slots: ${prof.slots} (${(prof.slots*4*2/1024/1024).toFixed(2)} MiB int32 x2)`);

function reSolve(label, tol, locked) {
  const t0 = performance.now();
  const plan = K.solveWithProfile(ds, prof, tol, locked);
  const ms = performance.now() - t0;
  fs.writeFileSync(out, plan.bytes);
  const back = K.decodeKFR1(plan.bytes);
  console.log(`[${label}] resolve ${ms.toFixed(2)} ms -> ${plan.size} B, ${plan.segments.length} segs, worstErr=${Math.max(...plan.frameMax)}, decode=${back.ok}`);
  return plan;
}

reSolve('默认 tol=2 locked=3', obj.tolerance, obj.locked);
reSolve('改大容差 100000', 100000, obj.locked);
reSolve('tol=0 锁全部 1200 帧', 0, Array.from({ length: ds.N }, (_, i) => i));
reSolve('tol=1 无锁', 1, []);
reSolve('改回默认', obj.tolerance, obj.locked);

// 快速舍入与教材版逐值对拍（覆盖热路径所有取值形状）
let mism = 0;
for (let den = 1; den <= 36; den++) {
  for (let num = -2000000; num <= 2000000; num += 7) {
    if (K.roundHalfAway(num, den) !== K.roundCoordFast(num, den)) { mism++; if (mism < 5) console.log('round mismatch', num, den); }
  }
}
// 关键边界值
for (const den of [2, 3, 4, 7, 8, 36]) for (const num of [-106000000, -1, 0, 1, den/2|0, den, 106000000]) {
  if (K.roundHalfAway(num, den) !== K.roundCoordFast(num, den)) { mism++; console.log('edge mismatch', num, den, K.roundHalfAway(num,den), K.roundCoordFast(num,den)); }
}
console.log(`rounding equivalence mismatches: ${mism}`);
