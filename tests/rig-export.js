'use strict';
/* 导出同一性核对：导出 JSON 的 P4 / 分类与页面、以及独立重算一致。
 * node tests/rig-export.js [样本路径] */
const path = require('path');
const fs = require('fs');
const E = require(path.join(__dirname, '..', 'js', 'engine.js'));
const file = process.argv[2] || path.join(__dirname, '..', 'samples', 'orthogonal-density.json');
const input = JSON.parse(fs.readFileSync(file, 'utf8'));
const r = E.analyse(input);
if (!r.feasible) {
  console.log(JSON.stringify({ feasible: false, phase: r.phase }));
  process.exit(0);
}
const ex = E.exportState(r, input);
// 不依赖引擎的独立重算：由导出 JSON 自证行列投影与锁格
const H = ex.size.rows, W = ex.size.columns;
const rows = ex.solution_p4.map(s => s.split('').map(Number));
const problems = [];
for (let y = 0; y < H; y++) {
  const s = rows[y].reduce((a, b) => a + b, 0);
  if (s !== ex.row_sums[y]) problems.push(`row ${y}: ${s} != ${ex.row_sums[y]}`);
}
for (let x = 0; x < W; x++) {
  let s = 0;
  for (let y = 0; y < H; y++) s += rows[y][x];
  if (s !== ex.column_sums[x]) problems.push(`col ${x}: ${s} != ${ex.column_sums[x]}`);
}
for (const [x, y] of ex.locked_black) if (rows[y][x] !== 1) problems.push(`locked black [${x},${y}] is white`);
for (const [x, y] of ex.locked_white) if (rows[y][x] !== 0) problems.push(`locked white [${x},${y}] is black`);
if (ex.solution_p4_flat !== ex.solution_p4.join('')) problems.push('flat mismatch');
// 逐格分类：必黑格在 P4 中必须为黑，必白格必须为白
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const c = ex.class_rows[y][x];
    if (c === 'b' && rows[y][x] !== 1) problems.push(`class black [${x},${y}] but P4 white`);
    if (c === 'w' && rows[y][x] !== 0) problems.push(`class white [${x},${y}] but P4 black`);
    if (ex.lock_rows[y][x] === '1' && rows[y][x] !== 1) problems.push(`lock_rows black [${x},${y}] mismatch`);
    if (ex.lock_rows[y][x] === '2' && rows[y][x] !== 0) problems.push(`lock_rows white [${x},${y}] mismatch`);
  }
}
if (problems.length) {
  console.log(JSON.stringify({ ok: false, problems }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({
  ok: true, checksum: ex.checksum, size: ex.size, classes: ex.classes,
  firstRow: ex.solution_p4[0], flips: ex.stats.flips,
}, null, 2));
