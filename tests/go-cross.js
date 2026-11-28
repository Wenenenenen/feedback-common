'use strict';
/* JS 引擎与 Go 实现的随机交叉校验：node tests/go-cross.js [个数] [种子]
 * 需要先 go build -o /tmp/odsolver tools/solver.go（脚本会尝试自行构建）。 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const E = require(path.join(__dirname, '..', 'js', 'engine.js'));

const ROOT = path.join(__dirname, '..');
const BIN = '/tmp/odsolver';
if (!fs.existsSync(BIN)) {
  execFileSync('go', ['build', '-o', BIN, path.join(ROOT, 'tools', 'solver.go')], { stdio: 'inherit' });
}

let seed = Number(process.argv[3] || 20261129);
function rnd() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
function randInt(a, b) { return a + Math.floor(rnd() * (b - a + 1)); }

function gen() {
  const H = randInt(1, 12), W = randInt(1, 12);
  const p = [0.15, 0.5, 0.85][randInt(0, 2)];
  const M = [];
  for (let y = 0; y < H; y++) {
    const row = [];
    for (let x = 0; x < W; x++) row.push(rnd() < p ? 1 : 0);
    M.push(row);
  }
  const rs = M.map(r => r.reduce((a, b) => a + b, 0));
  const cs = [];
  for (let x = 0; x < W; x++) {
    let s = 0;
    for (let y = 0; y < H; y++) s += M[y][x];
    cs.push(s);
  }
  const black = [], white = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (rnd() < 0.06) (M[y][x] ? black : white).push([x, y]);
    }
  }
  if (rnd() < 0.2) {
    if (rnd() < 0.5 && W) cs[randInt(0, W - 1)] = randInt(0, H);
    else if (H) rs[randInt(0, H - 1)] = randInt(0, W);
  }
  return { row_sums: rs, column_sums: cs, locked_black: black, locked_white: white };
}

const n = Number(process.argv[2] || 300);
let bad = 0;
const tmp = '/tmp/ortho-go-cross.json';
const counts = { solved: 0, direct: 0, residual: 0 };
for (let i = 0; i < n; i++) {
  const input = gen();
  fs.writeFileSync(tmp, JSON.stringify(input));
  let go;
  try {
    go = JSON.parse(execFileSync(BIN, [tmp], { encoding: 'utf8' }));
  } catch (e) {
    console.log('case', i, 'go failed', e.message.slice(0, 200));
    bad++; continue;
  }
  const js = E.analyse(input);
  counts[js.feasible ? 'solved' : js.phase]++;
  if (js.feasible !== go.feasible) {
    console.log('case', i, 'feasibility mismatch', JSON.stringify(input).slice(0, 200));
    bad++; continue;
  }
  if (js.feasible) {
    const lex = Array.from(js.first.cells).join('');
    const cls = Array.from(js.cls).map(v => 'wbe'[v]).join('');
    if (lex !== go.lexmin) { console.log('case', i, 'lex mismatch', lex.slice(0, 60), go.lexmin.slice(0, 60)); bad++; }
    if (cls !== go.classes) { console.log('case', i, 'class mismatch'); bad++; }
  } else if (js.phase === 'residual') {
    const w = js.witness;
    if (w.formula !== go.witness.formula) { console.log('case', i, 'witness formula', w.formula, go.witness.formula); bad++; }
    if (JSON.stringify(w.rowSet) !== JSON.stringify(go.witness.row_set)) { console.log('case', i, 'rowSet differs'); bad++; }
    if (JSON.stringify(w.colSet) !== JSON.stringify(go.witness.col_set)) { console.log('case', i, 'colSet differs'); bad++; }
  }
}
console.log(`\n${n} cases against Go, ${bad} mismatches`);
console.log('phase counts:', counts);
process.exit(bad ? 1 : 0);
