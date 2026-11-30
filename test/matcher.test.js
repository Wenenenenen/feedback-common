/* matcher.js 的 Node 自测：node test/matcher.test.js */
'use strict';
const path = require('path');
const fs = require('fs');
const M = require(path.join(__dirname, '..', 'matcher.js'));

let failed = 0;
function eq(actual, expected, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { console.log('PASS ' + label); }
  else { failed++; console.log('FAIL ' + label + '\n  期望 ' + e + '\n  实际 ' + a); }
}
function ok(cond, label) {
  if (cond) { console.log('PASS ' + label); }
  else { failed++; console.log('FAIL ' + label); }
}

/* ---- 校验 ---- */
eq(M.validateRawSymbol([[[0, 0], [1, 1]]]), null, '合法符号通过校验');
ok(M.validateRawSymbol([]) !== null, '空符号被拒绝');
ok(M.validateRawSymbol(new Array(11).fill([[0, 0]])) !== null, '11 笔被拒绝');
ok(M.validateRawSymbol([new Array(129).fill([0, 0])]) !== null, '129 点被拒绝');
ok(M.validateRawSymbol([[[0, 0], [1000001, 0]]]) !== null, '坐标超界被拒绝');
ok(M.validateRawSymbol([[[0, 0], [1.5, 0]]]) !== null, '非整数坐标被拒绝');

/* ---- 归一化 ---- */
let norm = M.normalizeSymbol([[[0, 0], [0, 0], [5, 0]]]);
eq(norm.strokes, [[[0, 0], [256, 0]]], '去连续重复点并缩放');
ok(M.normalizeSymbol([[[3, 3], [3, 3]]]).error !== undefined, '宽高均为 0 被拒绝');
norm = M.normalizeSymbol([[[0, 0], [1, 0], [512, 0]]]);
eq(norm.strokes, [[[0, 0], [1, 0], [256, 0]]], '半数向远离零取整（0.5→1）');
norm = M.normalizeSymbol([[[-5, -5], [5, 5]]]);
eq(norm.strokes, [[[0, 0], [256, 256]]], '减最小坐标（含负坐标）');

/* ---- 模板变换：先镜像再旋转，变换后重新减最小坐标 ---- */
const line = M.normalizeSymbol([[[0, 0], [10, 0]]]); // [[0,0],[256,0]]
eq(M.transformSymbol(line, true, 0).strokes, [[[256, 0], [0, 0]]], '镜像后重新减最小坐标');
eq(M.transformSymbol(line, false, 90).strokes, [[[0, 0], [0, 256]]], '旋转 90°');
eq(M.transformSymbol(line, true, 90).strokes, [[[0, 256], [0, 0]]], '先镜像再旋转 90°');
eq(M.transformSymbol(line, false, 270).strokes, [[[0, 256], [0, 0]]], '旋转 270° 后重新减最小坐标');

/* ---- 逐笔单调对齐 ---- */
eq(M.pairCost([[0, 0]], [[0, 0]], 7), 0, '单点对单点');
eq(M.pairCost([[0, 0]], [[0, 0], [10, 0], [20, 0]], 7), 44, '连续 2 次同类停步允许');
eq(M.pairCost([[0, 0]], [[0, 0], [10, 0], [20, 0], [30, 0]], 7), Infinity, '连续 3 次同类停步超限，无法对齐');
eq(M.pairCost([[0, 0], [100, 0]], [[0, 0], [30, 0], [60, 0], [100, 0]], 7), 84, '斜步清零后可再停步');
const pw = M.pairCostWithPath([[0, 0], [100, 0]], [[0, 0], [30, 0], [60, 0], [100, 0]], 7);
eq(pw.cost, 84, '带回溯的对齐同分');
eq(pw.path.map(c => [c.i, c.j]), [[0, 0], [0, 1], [1, 2], [1, 3]], '路径两端配上且单调');
eq(pw.path.reduce((s, c) => s + c.d + c.pen, 0), 84, '路径点距与停步罚之和等于分数');

/* ---- 组内一一配对 ---- */
eq(M.bestAssignment([[5, 1], [1, 5]]), { cost: 2, perm: [1, 0] }, '组内换序取最小');

/* ---- 样例包 ---- */
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'gesture-runes.json'), 'utf8'));
const templates = M.prepareTemplates(pkg.templates);
eq(templates.length, 2, '样例模板数');
eq(templates[0].norm.strokes, [[[0, 0], [128, 0], [256, 0]], [[128, 0], [128, 171]]], '模板 2 归一化');
const attemptNorm = M.normalizeSymbol(pkg.attempt);
eq(attemptNorm.strokes, [[[0, 0], [64, 0], [139, 0], [256, 0]], [[128, 0], [128, 171]]], '试画归一化');

const budget = M.computeBudget(templates, attemptNorm);
eq(budget.total, 84, '样例预算（笔数不符的模板不计）');

const out = M.matchAttempt(attemptNorm, templates, pkg.hold_cost);
eq(out.cellsUsed, 84, '计格与预算同口径');
eq(out.results[0].id, 2, '按分数排序后模板 2 居首');
eq(out.results[0].score, 82, '模板 2 总分');
ok(out.results[0].score <= pkg.threshold, '模板 2 通过阈值');
eq(out.results[0].witness.rotation, 0, '见证记录旋转');
eq(out.results[0].witness.mirror, false, '见证记录镜像');
eq(out.results[0].witness.groups[0].pairs.map(p => [p.tStroke, p.aStroke]),
  [[0, 0], [1, 1]], '见证记录笔序');
eq(out.results[1].status, 'incompatible', '模板 5 笔数不符');

/* ---- 可倒画 ---- */
const revTpl = M.prepareTemplates([{
  id: 1, name: '反', rotations: [0], mirror: false,
  groups: [[{ reverse: true, points: [[0, 0], [10, 0]] }]]
}]);
const revAttempt = M.normalizeSymbol([[[10, 0], [0, 0]]]);
const revOut = M.matchAttempt(revAttempt, revTpl, 7);
eq(revOut.results[0].score, 0, '倒画取正反较优');
eq(revOut.results[0].witness.groups[0].pairs[0].reversed, true, '见证记录倒画');

/* ---- 同组换序 ---- */
const swapTpl = M.prepareTemplates([{
  id: 1, name: '换', rotations: [0], mirror: false,
  groups: [[
    { reverse: false, points: [[0, 0], [10, 0]] },
    { reverse: false, points: [[0, 0], [0, 10]] }
  ]]
}]);
const swapAttempt = M.normalizeSymbol([[[0, 0], [0, 10]], [[0, 0], [10, 0]]]);
const swapOut = M.matchAttempt(swapAttempt, swapTpl, 7);
eq(swapOut.results[0].score, 0, '同组笔换序后零分');
eq(swapOut.results[0].witness.groups[0].pairs.map(p => [p.tStroke, p.aStroke]),
  [[0, 1], [1, 0]], '换序笔序正确');

/* ---- 满额性能：预算内 8 秒 ---- */
function lcg(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) & 0x7fffffff); }
const rnd = lcg(42);
function randStroke() {
  let x = 5000, y = 5000;
  const pts = [];
  for (let i = 0; i < 128; i++) {
    x += (rnd() % 200) - 100; y += (rnd() % 200) - 100;
    pts.push([x, y]);
  }
  return pts;
}
const bigAttempt = M.normalizeSymbol(Array.from({ length: 10 }, randStroke));
const bigTemplates = M.prepareTemplates(Array.from({ length: 12 }, (_, i) => ({
  id: i + 1, name: 'T' + i, rotations: [0], mirror: false,
  groups: [Array.from({ length: 10 }, () => ({ reverse: false, points: randStroke() }))]
})));
const bigBudget = M.computeBudget(bigTemplates, bigAttempt);
eq(bigBudget.total, 12 * 100 * 128 * 128, '满额测试预算计法（19660800 格）');
ok(bigBudget.total <= M.LIMITS.cellBudget, '满额测试在预算内');
const t0 = process.hrtime.bigint();
M.matchAttempt(bigAttempt, bigTemplates, 7);
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
console.log('满额比较耗时 ' + ms.toFixed(1) + ' ms（要求 < ' + M.LIMITS.timeBudgetMs + ' ms）');
ok(ms < M.LIMITS.timeBudgetMs, '满额比较 8 秒内完成');

console.log(failed === 0 ? '\n全部通过' : '\n有 ' + failed + ' 项失败');
process.exit(failed === 0 ? 0 : 1);
