'use strict';
/* 引擎单元 / 边界 / 性能测试：node tests/engine.test.js */
const path = require('path');
const fs = require('fs');
const E = require(path.join(__dirname, '..', 'js', 'engine.js'));

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? JSON.stringify(extra).slice(0, 800) : ''); }
}
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b }); }
function clsRows(r) {
  const { H, W } = r.size;
  const map = ['w', 'b', 'e'];
  const rows = [];
  for (let y = 0; y < H; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += map[r.cls[y * W + x]];
    rows.push(s);
  }
  return rows;
}
function count(type, r) { return r.stats.classCounts[type]; }

// ---------------------------------------------------------------- 1. 样本
console.log('== 1. 样例导入：非方形、锁格、精确最小解 ==');
const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'orthogonal-density.json'), 'utf8'));
{
  const r = E.analyse(sample);
  ok(r.feasible, '样例可行');
  eq(r.size, { H: 3, W: 4 }, '行数=row_sums 长度 3，列数=column_sums 长度 4（坐标 [x,y] 不交换）');
  eq(r.first.toString().split('\n'), ['0110', '1000', '0101'], 'P4 字典序最小解');
  ok(E.verifySolution(sample, r.first.cells).ok, 'P4 满足所有行列和与锁格');
  // 锁黑 [1,0] → x=1,y=0；锁白 [0,2] → x=0,y=2; [3,0] → x=3,y=0
  ok(r.first.cells[0 * 4 + 1] === 1, '锁黑格 (x=1,y=0) 在解中为黑');
  ok(r.first.cells[2 * 4 + 0] === 0 && r.first.cells[0 * 4 + 3] === 0, '锁白格在解中为白');
  // 穷举得到 4 个可行解（见 tests/reference.py 输出）
}
{
  const r = E.analyse(sample);
  eq(r.stats.blackCount, 5, 'P4 黑格数 = 行和合计 5');
  eq(count('either', r), 9, '两者皆可 9 格');
  eq(count('black', r), 1, '必黑 1 格');
  eq(count('white', r), 2, '必白 2 格');
}

// ------------------------------------------- 2. 六边交替环 + 孤立配对
console.log('== 2. 4×4、行列和均 1：六边交替环 + 孤立配对，穷举验证 ==');
const cycInput = (() => {
  const allowed = new Set(['0,0', '0,1', '1,1', '1,2', '2,2', '2,0', '3,3']);
  const white = [];
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    if (!allowed.has(x + ',' + y)) white.push([x, y]);
  }
  return { row_sums: [1, 1, 1, 1], column_sums: [1, 1, 1, 1], locked_black: [], locked_white: white };
})();
{
  const r = E.analyse(cycInput);
  ok(r.feasible, '可行');
  eq(r.first.toString().split('\n'), ['0010', '1000', '0100', '0001'], 'P4 最小解');
  const rows = clsRows(r);
  // 环：(0,0),(0,1),(1,1),(1,2),(2,2),(2,0) 六格在环上可翻转；
  // 孤立配对 (3,3) 必黑；其余禁格必白。
  eq(rows, ['ewew', 'eeww', 'weew', 'wwwb'], '六环格皆可、孤立配对 (3,3) 必黑、禁格必白');
  eq(rows[0][0], 'e', '(x=0,y=0) 在环上 → 两者皆可');
  eq(rows[0][1], 'w', '(x=1,y=0) 是禁格 → 必白');
  eq(rows[0][2], 'e', '(x=2,y=0) 在环上 → 两者皆可');
  eq(rows[0][3], 'w', '(x=3,y=0) 是禁格 → 必白');
  eq(rows[3][3], 'b', '孤立配对 (x=3,y=3) 必黑');
  eq(count('either', r), 6, '恰 6 格两者皆可');
  eq(count('black', r), 1, '恰 1 格必黑');
  eq(count('white', r), 9, '其余 9 格禁格必白');
}

// ------------------------------------------- 3. 容量反证（行集 / 列集）
console.log('== 3. 4×4、行列和均 1：前 3 行只能进前 2 列 ==');
const witnessInput = (() => {
  const white = [];
  for (let y = 0; y < 3; y++) for (let x = 2; x < 4; x++) white.push([x, y]);
  return { row_sums: [1, 1, 1, 1], column_sums: [1, 1, 1, 1], locked_black: [], locked_white: white };
})();
{
  const r = E.analyse(witnessInput);
  ok(!r.feasible, '无解');
  eq(r.phase, 'residual', '不是直接超限（各行列单独都不超限）');
  eq(r.violations, [], '无直接超限项');
  const w = r.witness;
  eq(w.rowSet, [0, 1, 2], '行集 = 前 3 行');
  eq(w.colSet, [0, 1], '列集 = 前 2 列');
  eq([w.demand, w.colCapacity, w.otherAvailable], [3, 2, 0], '核对式三项：3、2、0');
  ok(w.formula === '3 > 2 + 0', '核对式文本 3 > 2 + 0', w.formula);
  ok(w.demand > w.colCapacity + w.otherAvailable, '核对式成立');
  ok(w.slack === 1, '割的松紧度（总需求−割容量）为 1');
  // 独立复核：行集内每行、列集内每列单独都不超限
  const W = 4, H = 4;
  const black = new Set(), whiteSet = new Set();
  for (const [x, y] of witnessInput.locked_white) whiteSet.add(y * W + x);
  let eachRowOk = true, eachColOk = true;
  for (const y of w.rowSet) {
    let free = 0;
    for (let x = 0; x < W; x++) if (!black.has(y * W + x) && !whiteSet.has(y * W + x)) free++;
    if (w.rowFull.find(e => e.index === y).remaining > free) eachRowOk = false;
  }
  for (const x of w.colSet) {
    let free = 0;
    for (let y = 0; y < H; y++) if (!black.has(y * W + x) && !whiteSet.has(y * W + x)) free++;
    if (w.colFull.find(e => e.index === x).remaining > free) eachColOk = false;
  }
  ok(eachRowOk && eachColOk, '行集、列集内逐行逐列均不超限');
  eq(w.otherCells, [], '行集在列集外没有可用格');
}

// ------------------------------------ 3b. 非方形图的行列方向与逐步操作
console.log('== 3b. 非方形：锁格坐标 [x,y] 不交换行列 ==');
{
  // 2 行 5 列：row_sums 长度 2、column_sums 长度 5
  const n = E.normalize({
    row_sums: [0, 0], column_sums: [0, 0, 0, 0, 0],
    locked_black: [[4, 0]], locked_white: [],
  });
  ok(n.H === 2 && n.W === 5, 'H = row_sums 长度 2、W = column_sums 长度 5');
  ok(n.black.has(0 * 5 + 4), '锁黑 [4,0] 映射到 id = 0*5+4 = 第 0 行第 4 列');
  let err = null;
  try {
    E.normalize({ row_sums: [0, 0], column_sums: [0, 0, 0, 0, 0], locked_black: [[0, 4]], locked_white: [] });
  } catch (e) { err = e; }
  ok(err && /超出/.test(err.message), '把 [4,0] 当 [行,列] 读成 [0,4] 会被判越界（y=4 ≥ H=2）');
}
{
  // 第 0 行塞入超过行和的锁黑 → 指出「行 0」，不是列
  const input = {
    row_sums: [1, 2, 1], column_sums: [1, 1, 1, 1],
    locked_black: [[0, 0], [1, 0]], locked_white: [],
  };
  const r = E.analyse(input);
  ok(r.phase === 'direct', '非方形：两个锁黑超过行和 1 → 直接超限');
  const v = r.violations.filter(x => x.scope === 'row');
  ok(v.length === 1 && v[0].index === 0 && v[0].locked === 2 && v[0].demand === 1,
    '违反项指向第 0 行（锁黑 2 > 行和 1），没有误判为列');
  ok(r.violations.every(x => x.scope !== 'column'), '同列的列和仍为 1、并不超限');
  // 解锁一个后恢复可行
  const r2 = E.analyse({ ...input, locked_black: [[0, 0]] });
  ok(r2.feasible, '解锁一个锁黑后恢复可行');
  // 改同列计数：把第 1 列列和改成 0，则锁黑 [0,0] 在行 0 的约束外又让第 0 列超限
  const r3 = E.analyse({
    row_sums: [1, 2, 1], column_sums: [0, 1, 1, 1],
    locked_black: [[0, 0]], locked_white: [],
  });
  ok(r3.phase === 'direct' && r3.violations.some(v2 => v2.scope === 'column' && v2.index === 0),
    '改第 0 列列和为 0 后，指出第 0 列锁黑超过列和');
}
{
  // 逐步操作核对：先可行 → 加锁变无解 → 解锁并改列和又变可行
  const base = { row_sums: [1, 1, 1], column_sums: [1, 1, 1], locked_black: [], locked_white: [] };
  ok(E.analyse(base).feasible, '起点可行');
  const added = { ...base, locked_black: [[0, 0], [1, 0]] };
  const ra = E.analyse(added);
  ok(!ra.feasible && ra.violations.some(v => v.scope === 'row' && v.index === 0 && v.locked === 2),
    '同一行加两个锁黑 → 行 0 锁黑 2 > 行和 1');
  const fixed = { ...base, locked_black: [[0, 0]], column_sums: [1, 1, 1] };
  ok(E.analyse(fixed).feasible, '解锁一个锁黑后重新可行');
}

// ------------------------------------------- 4. 直接超限
console.log('== 4. 直接超限：锁黑超过行和 / 需求超过可用格 ==');
{
  const r = E.analyse({
    row_sums: [1, 2], column_sums: [1, 1, 1],
    locked_black: [[0, 0], [1, 0]], locked_white: [],
  });
  ok(!r.feasible && r.phase === 'direct', '锁黑 2 格 > 行和 1 → 直接超限');
  const v = r.violations.find(v => v.scope === 'row' && v.index === 0);
  ok(!!v && v.kind === 'lock-exceeds-demand' && v.locked === 2 && v.demand === 1, '指出第 0 行锁黑 2 > 行和 1');
}
{
  const r = E.analyse({
    row_sums: [3], column_sums: [1, 1],
    locked_white: [[0, 0]], locked_black: [],
  });
  ok(r.phase === 'direct', '需求超可用格 → 直接超限');
  const v = r.violations.find(v => v.scope === 'row' && v.index === 0);
  ok(!!v && v.kind === 'demand-exceeds-capacity' && v.capacity === 1, '第 0 行可用 1 格 < 需求 3');
  const c = r.violations.find(v => v.scope === 'column' && v.index === 0);
  ok(!!c && c.kind === 'demand-exceeds-capacity' && c.capacity === 0, '第 0 列锁白后可用 0 格 < 列和 1');
}
{
  const r = E.analyse({ row_sums: [1, 1], column_sums: [3], locked_black: [], locked_white: [] });
  ok(!r.feasible && r.phase === 'direct', '列和超过行数 → 直接超限');
  ok(r.violations.some(v => v.scope === 'column' && v.index === 0), '指出第 0 列');
}
{
  const r = E.analyse({ row_sums: [2, 1], column_sums: [1, 1], locked_black: [], locked_white: [] });
  ok(!r.feasible && r.violations.some(v => v.scope === 'total'), '总行和 ≠ 总列和 → 直接超限');
}

// ------------------------------------------- 5. 锁格冲突 / 坐标校验
console.log('== 5. 输入校验 ==');
{
  let err = null;
  try { E.normalize({ row_sums: [1], column_sums: [1], locked_black: [[0, 0]], locked_white: [[0, 0]] }); }
  catch (e) { err = e; }
  ok(err && /同时被锁/.test(err.message), '同格同时锁黑锁白被拒绝');
}
{
  let err = null;
  try { E.normalize({ row_sums: [1, 1], column_sums: [1], locked_black: [[1, 0]], locked_white: [] }); }
  catch (e) { err = e; }
  ok(err && /超出/.test(err.message), '坐标 x=1 在 1 列网格上越界（x 是列）');
  let err2 = null;
  try { E.normalize({ row_sums: [1], column_sums: [1, 1], locked_black: [[0, 1]], locked_white: [] }); }
  catch (e) { err2 = e; }
  ok(err2 && /超出/.test(err2.message), '坐标 y=1 在 1 行网格上越界（y 是行）');
}
{
  let err = null;
  try {
    E.normalize({
      row_sums: new Array(161).fill(0), column_sums: [0],
      locked_black: [], locked_white: [],
    });
  } catch (e) { err = e; }
  ok(err && /160/.test(err.message), '超过 160×160 被拒绝');
}
{
  let err = null;
  try { E.normalize({ row_sums: [1.5], column_sums: [1] }); } catch (e) { err = e; }
  ok(err && /整数/.test(err.message), '非整数行和被拒绝');
}

// ------------------------------------------- 6. 导出
console.log('== 6. 导出状态 JSON ==');
{
  const r = E.analyse(sample);
  const ex = E.exportState(r, sample);
  eq(ex.format, 'orthogonal-density-state', '格式标记');
  eq(ex.size, { rows: 3, columns: 4 }, '尺寸');
  eq(ex.solution_p4, ['0110', '1000', '0101'], '解逐行');
  eq(ex.solution_p4_flat, '011010000101', '解展平');
  eq(ex.class_rows, ['ebew', 'eeee', 'weee'], '逐格分类行');
  eq(ex.lock_rows, ['0102', '0000', '2000'], '锁格行：0 未锁 / 1 锁黑 / 2 锁白');
  eq(ex.locked_black, [[1, 0]], '锁黑坐标原样导出 [x,y]');
  eq(ex.locked_white, [[3, 0], [0, 2]], '锁白坐标按行优先导出');
  ok(ex.checksum.length === 8, '校验和存在');
  // 同版：checksum 由当前解内容决定
  const r2 = E.analyse(JSON.parse(JSON.stringify(sample)));
  eq(E.exportState(r2, sample).checksum, ex.checksum, '同输入两次分析导出同校验和');
}
{
  const r = E.analyse(witnessInput);
  let threw = false;
  try { E.exportState(r, witnessInput); } catch (e) { threw = true; }
  ok(threw && !r.feasible && r.first === null, '无解时导出被拒绝且无首解');
}
{
  // 输入与结果不同版时，导出必须拒绝（防止旧解冒充当前解）
  const r = E.analyse(sample);
  const variants = [
    ['改行和', { ...sample, row_sums: [1, 1, 2] }],
    ['删锁黑', { ...sample, locked_black: [] }],
    ['加锁白', { ...sample, locked_white: [[1, 1], [0, 2], [3, 0]] }],
    ['换列和', { ...sample, column_sums: [1, 2, 2, 0] }],
  ];
  for (const [name, bad] of variants) {
    let threw = false;
    try { E.exportState(r, bad); } catch (e) { threw = true; }
    ok(threw, `与结果不同版的输入（${name}）拒绝导出`);
  }
}
{
  const badInput = { row_sums: [1, 1], column_sums: [3], locked_black: [], locked_white: [] };
  const r = E.analyse(badInput);
  let threw = false;
  try { E.exportState(r, badInput); } catch (e) { threw = true; }
  ok(threw, '直接超限时导出被拒绝');
}

// ------------------------------------------- 7. 边界：1×1、单行单列
console.log('== 7. 退化尺寸 ==');
{
  const r1 = E.analyse({ row_sums: [0], column_sums: [0], locked_black: [], locked_white: [] });
  ok(r1.feasible && r1.first.cells[0] === 0 && count('white', r1) === 1, '1×1 全 0：唯一解，必白');
  const r2 = E.analyse({ row_sums: [1], column_sums: [1], locked_black: [], locked_white: [] });
  ok(r2.feasible && r2.first.cells[0] === 1 && count('black', r2) === 1, '1×1 全 1：必黑');
  const r3 = E.analyse({ row_sums: [1, 0], column_sums: [1], locked_black: [], locked_white: [] });
  ok(r3.feasible && clsRows(r3).join('|') === 'b|w', '2×1 只有第一行黑');
}
{
  // H=3 行、W=3 列、行列和均 1：每行每列恰一黑，任意置换都可，
  // 于是每格既可能黑也可能白 → 全部两者皆可。
  const r = E.analyse({ row_sums: [1, 1, 1], column_sums: [1, 1, 1], locked_black: [], locked_white: [] });
  ok(r.feasible, '3×3 置换可行');
  eq(clsRows(r).join('|'), 'eee|eee|eee', '3×3：全部两者皆可');
  eq(r.stats.blackCount, 3, '首解黑格数为 3');
  // 0 排在 1 之前 → 每行的 1 尽量靠右：001 / 010 / 100
  eq(r.first.toString().split('\n'), ['001', '010', '100'], 'P4：每行唯一的 1 尽量靠右');
}

// ------------------------------------------- 8. 与穷举对照更长链
console.log('== 8. 链式 8×8 排列（长交替环） ==');
{
  // 每行每列和均为 1，允许格构成 8 循环
  const white = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    if (!(x === y || x === (y + 1) % 8)) white.push([x, y]);
  }
  const input = { row_sums: new Array(8).fill(1), column_sums: new Array(8).fill(1), locked_black: [], locked_white: white };
  const r = E.analyse(input);
  ok(r.feasible, '可行');
  eq(r.first.toString().split('\n'), [
    '01000000', '00100000', '00010000', '00001000',
    '00000100', '00000010', '00000001', '10000000',
  ], '8 环的 P4 最小解（每行左移一位）');
  eq(count('either', r), 16, '环上 16 格皆可');
  eq(count('white', r), 48, '禁格必白');
  ok(count('black', r) === 0, '无孤立配对时没有必黑格');
}

// ------------------------------------------- 9. 满尺寸稠密性能
console.log('== 9. 160×160 稠密（每行列和 80） ==');
{
  const H = 160, W = 160;
  const input = {
    row_sums: new Array(H).fill(80), column_sums: new Array(W).fill(80),
    locked_black: [], locked_white: [],
  };
  const t0 = Date.now();
  const r = E.analyse(input);
  const ms = Date.now() - t0;
  ok(r.feasible, '可行');
  ok(ms < 12000, `整图分类 + 首解 ${ms}ms < 12000ms`, ms);
  console.log('     timings:', JSON.stringify(r.timings));
  eq(count('either', r), 160 * 160, '全部 25600 格两者皆可');
  eq(r.stats.blackCount, 12800, '首解黑格数 = 需求总数');
  const A = r.first.cells;
  let rowOk = true;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const want = y < 80 ? (x >= 80 ? 1 : 0) : (x < 80 ? 1 : 0);
      if (A[y * W + x] !== want) { rowOk = false; break; }
    }
    if (!rowOk) break;
  }
  ok(rowOk, 'P4：前 80 行仅右半黑、后 80 行仅左半黑');
  ok(E.verifySolution(input, A).ok, '首解满足行列投影');
}

// ------------------------------------------- 10. 分类基于全部可行解（与任一解无关）
console.log('== 10. 分类与初始解无关 ==');
{
  // 同一问题，分别锁住某个“两者皆可”格为黑/白后再分析，
  // 剩余格的“必白/必黑”判定在缩小后的可行解集合上只可能更确定，不能更宽。
  const r0 = E.analyse(cycInput);
  const freeCell = (() => {
    for (let id = 0; id < 16; id++) if (r0.cls[id] === 2) return id;
    return -1;
  })();
  ok(freeCell >= 0, '存在两者皆可格');
  const x = freeCell % 4, y = (freeCell - x) / 4;
  for (const lock of ['black', 'white']) {
    const input = JSON.parse(JSON.stringify(cycInput));
    input['locked_' + lock].push([x, y]);
    const r = E.analyse(input);
    ok(r.feasible, `把两者皆可格 (${x},${y}) 锁${lock === 'black' ? '黑' : '白'} 后仍可行`);
    let consistent = true;
    for (let id = 0; id < 16; id++) {
      if (r0.cls[id] !== 2 && r.cls[id] !== r0.cls[id]) consistent = false;
    }
    ok(consistent, '固定格在子可行解集合中仍固定');
    eq(r.cls[freeCell], lock === 'black' ? 1 : 0, '被锁格分类与锁一致');
  }
}

console.log(`\n${pass + fail} checks: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
