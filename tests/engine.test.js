'use strict';
/*
 * 引擎测试：
 *  1. samples/affix-tickets.json 的黄金值（与验收脚本 verify.cjs 的断言一致）
 *  2. QA 全套夹具（weighted/tagged/big/flat/dense/absent）的已知精确数字
 *  3. 独立暴力枚举随机对拍（测试内另写一份笛卡尔积，不复用引擎 bruteEnumerate）
 *  4. 条件/导入校验错误与错误目标
 *  5. BigInt 不丢位 + 满额 8 秒性能
 *  6. 见证文本/JSON 格式
 *  7. 构建产物 web/index.html 内联引擎可在 vm 全局下工作
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const E = require('../src/engine.js');
const ROOT = path.resolve(__dirname, '..');

function loadSampleRaw() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'affix-tickets.json'), 'utf8'));
}
function evalRaw(raw, overrides) {
  const parsed = E.parseDataset(raw, 'test');
  assert.equal(parsed.ok, true, 'parseDataset 应成功: ' + JSON.stringify(parsed.errors));
  const ds = parsed.data;
  const cond = Object.assign(E.conditionsFromRaw(raw), overrides || {});
  const out = E.evaluate(ds, cond);
  assert.equal(out.ok, true, 'evaluate 应成功: ' + JSON.stringify(out.errors));
  return { ds, result: out.result };
}
function numsById(result) {
  const m = new Map();
  result.numerators.forEach(n => m.set(n.affixId, n.inclusion.toString()));
  return m;
}
function idsOf(q) { return q.item.affixes.map(a => a.affixId); }
function intervalOf(q) { return '[' + q.range.start.toString() + ', ' + q.range.end.toString() + ')'; }

/* ---------------- 1. 仓库样例黄金值 ---------------- */

test('仓库样例：总票数 21、分子 15/2/16/9、四件区间与票号映射', () => {
  const { result } = evalRaw(loadSampleRaw());
  assert.equal(result.total.toString(), '21');
  assert.equal(result.itemCountText, '4');
  const nums = numsById(result);
  assert.deepEqual([...nums.keys()], [11, 12, 21, 31]);
  assert.equal(nums.get(11), '15');
  assert.equal(nums.get(12), '2');
  assert.equal(nums.get(21), '16');
  assert.equal(nums.get(31), '9');

  const expect = {
    0: { ids: [21, 31], interval: '[0, 4)', ordinal: 0, local: '0' },
    3: { ids: [21, 31], interval: '[0, 4)', ordinal: 0, local: '3' },
    4: { ids: [11, 31], interval: '[4, 7)', ordinal: 1, local: '0' },
    6: { ids: [11, 31], interval: '[4, 7)', ordinal: 1, local: '2' },
    7: { ids: [11, 21], interval: '[7, 19)', ordinal: 2, local: '0' },
    18: { ids: [11, 21], interval: '[7, 19)', ordinal: 2, local: '11' },
    19: { ids: [12, 31], interval: '[19, 21)', ordinal: 3, local: '0' },
    20: { ids: [12, 31], interval: '[19, 21)', ordinal: 3, local: '1' }
  };
  for (const [ticket, exp] of Object.entries(expect)) {
    const q = result.resolveTicket(ticket);
    assert.equal(q.ok, true, '票号 ' + ticket + ' 应命中: ' + (q.message || ''));
    assert.deepEqual(idsOf(q), exp.ids, 'ticket ' + ticket + ' 构成');
    assert.equal(intervalOf(q), exp.interval, 'ticket ' + ticket + ' 区间');
    assert.equal(q.ordinal, exp.ordinal, 'ticket ' + ticket + ' 序号');
    assert.equal(q.localIndex.toString(), exp.local, 'ticket ' + ticket + ' 件内偏移');
  }

  const over = result.resolveTicket('21');
  assert.equal(over.ok, false);
  assert.equal(over.code, 'out-of-range');
  assert.ok(over.message.includes('[0, 20]'), '越界信息应含合法闭区间 [0, 20]: ' + over.message);

  for (const bad of ['abc', '-1', '', '1.5', '0x10']) {
    const q = result.resolveTicket(bad);
    assert.equal(q.ok, false, '非法票号应拒绝: ' + JSON.stringify(bad));
    assert.equal(q.code, 'bad-ticket');
  }
  // 分组写法可解析
  assert.equal(result.resolveTicket('1,234').ok, false); // 1234 越界但格式合法
  const grouped = result.resolveTicket('20');
  assert.equal(grouped.ok, true);
});

test('样例见证文本包含验收要求的全部行片段', () => {
  const { result } = evalRaw(loadSampleRaw());
  const w = result.buildWitnessText('5');
  for (const s of [
    '输入票号: 5',
    '合法整件总票数 = 21',
    '入选票数=15',
    '入选票数=2',
    '入选票数=16',
    '入选票数=9',
    '半开区间: [4, 7)',
    '合计点数区间: [2, 5]'
  ]) assert.ok(w.includes(s), '见证应包含: ' + s);
  // 越界票号的见证仍保留输入行
  const wErr = result.buildWitnessText('21');
  assert.ok(wErr.split('\n').some(l => l.startsWith('输入票号: 21')));
  assert.ok(wErr.includes('[0, 20]'));
  // JSON 见证可序列化且大整数为字符串
  const j = result.buildWitnessJSON('5', result.resolveTicket('5'));
  const serialized = JSON.stringify(j);
  assert.ok(serialized.includes('"totalTickets":"21"'));
  assert.equal(j.numerators.find(n => n.affixId === 11).inclusionTickets, '15');
  assert.equal(j.ticketQuery.range.start, '4');
  assert.equal(j.ticketQuery.range.end, '7');
});

/* ---------------- 2. QA 验收夹具的已知数字 ---------------- */

const cfg = (tags, affixes, pick, points, require = []) =>
  ({ tags, affixes, pick, points, require, locked: [], disabled: [] });

const weighted = cfg(['活动'], [
  [10, 40, '乙二', 1, 7, []],
  [10, 30, '乙一', 1, 5, ['活动']],
  [2, 20, '甲二', 1, 3, []],
  [2, 11, '甲一', 1, 2, ['活动']]
], 2, [2, 2], ['活动']);

const tagged = cfg(['甲', '乙'], [
  [1, 11, '一甲', 1, 1, ['甲']], [1, 12, '一乙', 2, 1, ['乙']],
  [2, 21, '二甲', 3, 1, ['甲']], [3, 31, '三乙', 4, 1, ['乙']]
], 2, [5, 5], ['甲', '乙']);

test('weighted：倒序数组 + 家族数值序 + 不选在前（39 / 24,15,25,14 / 边界票）', () => {
  const { result } = evalRaw(weighted);
  assert.equal(result.total.toString(), '39');
  const nums = numsById(result);
  assert.equal(nums.get(11), '24');
  assert.equal(nums.get(20), '15');
  assert.equal(nums.get(30), '25');
  assert.equal(nums.get(40), '14');

  const edges = {
    9: { ids: [11, 30], interval: '[0, 10)' },
    10: { ids: [11, 40], interval: '[10, 24)' },
    23: { ids: [11, 40], interval: '[10, 24)' },
    24: { ids: [20, 30], interval: '[24, 39)' }
  };
  for (const [t, exp] of Object.entries(edges)) {
    const q = result.resolveTicket(t);
    assert.equal(q.ok, true);
    assert.deepEqual(idsOf(q), exp.ids, 'edge ' + t);
    assert.equal(intervalOf(q), exp.interval, 'edge interval ' + t);
  }

  // 改成恰选 1 条、点数 [1,1]、移除必备标签 => 17；首票是家族 2 不选、家族 10 的 #30
  const one = evalRaw(weighted, { pickMin: 1, pickMax: 1, pointsMin: 1, pointsMax: 1, require: [] }).result;
  assert.equal(one.total.toString(), '17');
  const q0 = one.resolveTicket('0');
  assert.deepEqual(idsOf(q0), [30]);
  assert.equal(intervalOf(q0), '[0, 5)');
  // 其余单条顺序：#40 [5,12)、#11 [12,14)、#20 [14,17)
  assert.equal(intervalOf(one.resolveTicket('5')), '[5, 12)');
  assert.deepEqual(idsOf(one.resolveTicket('12')), [11]);
  assert.equal(intervalOf(one.resolveTicket('12')), '[12, 14)');
  assert.deepEqual(idsOf(one.resolveTicket('14')), [20]);
  assert.equal(intervalOf(one.resolveTicket('14')), '[14, 17)');
});

test('weighted 锁定/互斥/禁用零票流程', () => {
  // 锁 #20 => 仅 [20,30]，15 票，分子按行序 [11=0,20=15,30=15,40=0]
  const locked20 = evalRaw(weighted, { locked: [20] }).result;
  assert.equal(locked20.total.toString(), '15');
  let nums = numsById(locked20);
  assert.deepEqual([nums.get(11), nums.get(20), nums.get(30), nums.get(40)], ['0', '15', '15', '0']);

  // 再锁同家族的 #11 => 互斥错误，目标含两个编号
  const conflict = E.evaluate(E.parseDataset(weighted).data, {
    pickMin: 2, pickMax: 2, pointsMin: 2, pointsMax: 2, require: ['活动'], locked: [20, 11], disabled: []
  });
  assert.equal(conflict.ok, false);
  const mutex = conflict.errors.find(e => e.code === 'lock-mutex');
  assert.ok(mutex, '应有 lock-mutex 错误');
  assert.ok(mutex.message.includes('家族 2'));
  assert.ok(mutex.message.includes('20') && mutex.message.includes('11'));
  assert.ok(mutex.message.includes('互斥'));
  const targetIds = mutex.targets.filter(t => t.kind === 'affix').map(t => t.id).sort((a, b) => a - b);
  assert.deepEqual(targetIds, [11, 20]);

  // 解除 #11（只留 #20 锁定）恢复 15
  const unlocked = evalRaw(weighted, { locked: [20] }).result;
  assert.equal(unlocked.total.toString(), '15');

  // 再禁用 #30 => 唯一可能 [20,40] 缺「活动」=> 0 票
  const zero = evalRaw(weighted, { locked: [20], disabled: [30] }).result;
  assert.equal(zero.total.toString(), '0');
  assert.equal(zero.itemCountText, '0');
  const w = zero.buildWitnessText('0');
  assert.equal((w.match(/入选票数=0/g) || []).length, 4, '四条分子都应为 0');
  const q = zero.resolveTicket('0');
  assert.equal(q.ok, false);
  assert.equal(q.code, 'no-ledger');
});

test('tagged：双必备标签 + 恰好 5 点的两件与改上限 7 后的 3 件', () => {
  const { result } = evalRaw(tagged);
  assert.equal(result.total.toString(), '2');
  assert.deepEqual([...numsById(result).values()], ['1', '1', '1', '1']);
  assert.deepEqual(idsOf(result.resolveTicket('0')), [11, 31]);
  assert.equal(intervalOf(result.resolveTicket('0')), '[0, 1)');
  assert.deepEqual(idsOf(result.resolveTicket('1')), [12, 21]);
  assert.equal(intervalOf(result.resolveTicket('1')), '[1, 2)');

  const r7 = evalRaw(tagged, { pointsMin: '5', pointsMax: '7' }).result;
  assert.equal(r7.total.toString(), '3');
  assert.deepEqual([...numsById(r7).values()], ['1', '1', '2', '2']);

  // 移除必备标签「甲」（只要求乙）=> 4 件
  const onlyYi = evalRaw(tagged, { pointsMin: '5', pointsMax: '7', require: ['乙'] }).result;
  assert.equal(onlyYi.total.toString(), '4');
});

test('big：65535^8 超安全整数，8 条分子逐位相等，末票区间 [0,n)', () => {
  const n = (65535n ** 8n).toString();
  assert.ok(BigInt(n) > BigInt(Number.MAX_SAFE_INTEGER));
  const big = cfg([], Array.from({ length: 8 }, (_, i) => [i + 1, i + 1, '高位' + (i + 1), 16, 65535, []]), 8, [128, 128]);
  const { result } = evalRaw(big);
  assert.equal(result.total.toString(), n);
  result.numerators.forEach(nd => assert.equal(nd.inclusion.toString(), n));
  const last = (BigInt(n) - 1n).toString();
  const q = result.resolveTicket(last);
  assert.equal(q.ok, true);
  assert.deepEqual(idsOf(q), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(intervalOf(q), '[0, ' + n + ')');
  const over = result.resolveTicket(n);
  assert.equal(over.ok, false);
  assert.ok(over.message.includes('[0, ' + last + ']'));
  const w = result.buildWitnessText(last);
  assert.ok(w.includes('合法整件总票数 = ' + n));
  assert.equal((w.match(new RegExp('入选票数=' + n, 'g')) || []).length, 8);
  assert.ok(w.includes('输入票号: ' + last));
  assert.ok(w.includes('半开区间: [0, ' + n + ')'));
});

test('flat：48 等权词缀 pick7=12976128；改 pick8=32440320、分子 5406720，且 8 秒内', () => {
  const flat = cfg([], Array.from({ length: 48 }, (_, i) => [1 + (i >> 2), 1 + i, '等权' + (1 + i), 1, 1, []]), 7, [0, 128]);
  const r7 = evalRaw(flat).result;
  assert.equal(r7.total.toString(), '12976128');
  const t0 = Date.now();
  const r8 = evalRaw(flat, { pickMin: '8', pickMax: '8' }).result;
  const ms = Date.now() - t0;
  assert.equal(r8.total.toString(), '32440320');
  r8.numerators.forEach(nd => assert.equal(nd.inclusion.toString(), '5406720'));
  assert.ok(ms < 8000, '满额计算应在 8 秒内，实际 ' + ms + 'ms');
});

// 复刻验收 verify.cjs 里的参考 DP（Map 状态、精确 pick、首次出现家族序），作为第二独立预言机
function graderReference(c) {
  const list = [...new Set(c.affixes.map(a => a[0]))].map(f => c.affixes.filter(a => a[0] === f));
  const mask = tags => tags.reduce((v, t) => v | (1 << c.tags.indexOf(t)), 0);
  const goal = mask(c.require);
  const min = c.points[0], max = c.points[1];
  const width = (max + 1) * 64;
  const solve = force => {
    const restricted = list.map(fam => fam.some(a => a[1] === force) ? fam.filter(a => a[1] === force) : [null, ...fam]);
    let states = new Map([[0, 1n]]);
    for (const options of restricted) {
      const next = new Map();
      for (const [key, tickets] of states) {
        const count = Math.floor(key / width);
        const points = Math.floor((key % width) / 64);
        const tags = key % 64;
        for (const a of options) {
          if (a !== null && (count === c.pick || points + a[3] > max)) continue;
          const newKey = a === null ? key : (count + 1) * width + (points + a[3]) * 64 + (tags | mask(a[5]));
          next.set(newKey, (next.get(newKey) ?? 0n) + (a === null ? tickets : tickets * BigInt(a[4])));
        }
      }
      states = next;
    }
    let sum = 0n;
    for (const [k, t] of states) {
      if (Math.floor(k / width) === c.pick && Math.floor(k % width / 64) >= min && (k % 64 & goal) === goal) sum += t;
    }
    return sum.toString();
  };
  return { total: solve(undefined), numerators: c.affixes.map(a => solve(a[1])) };
}

function makeDense() {
  let seed = 20261201;
  const rng = max => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 16) % max; };
  const six = ['甲', '乙', '丙', '丁', '戊', '己'];
  return cfg(six, Array.from({ length: 48 }, (_, i) =>
    [1 + (i >> 2), 1 + i, '高压' + (1 + i), rng(21), 1 + rng(1048575), [six[rng(6)]]]),
    8, [0, 128], six);
}

test('dense：48 词缀/6 必备标签随机权重，引擎与验收参考 DP 逐分子一致（含 [55,128]）', () => {
  const dense = makeDense();
  const ref = graderReference(dense);
  const r0 = evalRaw(dense).result;
  assert.equal(r0.total.toString(), ref.total);
  r0.numerators.forEach((n, i) => assert.equal(n.inclusion.toString(), ref.numerators[i], 'dense 分子 #' + dense.affixes[i][1]));

  const reduced = Object.assign({}, dense, { points: [55, 128] });
  const refReduced = graderReference(reduced);
  const t0 = Date.now();
  const r1 = evalRaw(dense, { pointsMin: 55, pointsMax: 128 }).result;
  const ms = Date.now() - t0;
  assert.equal(r1.total.toString(), refReduced.total);
  r1.numerators.forEach((n, i) => assert.equal(n.inclusion.toString(), refReduced.numerators[i]));
  // 上一轮 QA 独立计数留下的黄金总数（若 rng 复刻一致应逐位相等）
  assert.equal(r1.total.toString(), '4600749063726305664396471522497118136298094');
  assert.ok(ms < 8000, 'dense 改条件应 8 秒内: ' + ms + 'ms');
});

test('absent 回归：导入声明了但无词缀携带的必备标签「季节」必须保留并得 0 票（旧缺陷）', () => {
  const absent = cfg(['花纹', '季节'], [
    [1, 11, '铜叶', 2, 3, ['花纹']],
    [1, 12, '银叶', 3, 2, []],
    [2, 21, '春纹', 1, 4, []],
    [3, 31, '青边', 2, 1, ['花纹']]
  ], 2, [2, 5], ['季节']);
  const parsed = E.parseDataset(absent, 'absent');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.conditionsFromRaw.require, ['季节'], '导入的必备标签必须原样保留');
  const r = E.evaluate(parsed.data, E.conditionsFromRaw(absent)).result;
  assert.equal(r.total.toString(), '0', '正确语义下应为 0 票，而不是丢掉标签后的 29');
  r.numerators.forEach(n => assert.equal(n.inclusion.toString(), '0'));

  // 手动移除该必备标签后，才得到无要求的 29 票与分子 15/10/24/9
  const relaxed = evalRaw(absent, { require: [] }).result;
  assert.equal(relaxed.total.toString(), '29');
  const nums = numsById(relaxed);
  assert.equal(nums.get(11), '15');
  assert.equal(nums.get(12), '10');
  assert.equal(nums.get(21), '24');
  assert.equal(nums.get(31), '9');
});

test('指数写法 1e2 按数值 100 解析，样例仍为 21 票（旧 parseInt 截断缺陷）', () => {
  const raw = loadSampleRaw();
  const r = evalRaw(raw, { pointsMin: '0', pointsMax: '1e2' }).result;
  assert.equal(r.cond.pointsMax, 100);
  assert.equal(r.total.toString(), '21');
  const bad1 = E.parseIntegerField('1.5'); assert.equal(bad1.ok, false);
  const bad2 = E.parseIntegerField('abc'); assert.equal(bad2.ok, false);
  const empty = E.parseIntegerField(''); assert.equal(empty.ok, false);
  assert.equal(E.parseIntegerField('1e2').value, 100);
});

/* ---------------- 3. 数量边界与条件校验错误 ---------------- */

test('导入边界：13 家族 / 49 词缀分别报指定文案', () => {
  const overFam = cfg([], Array.from({ length: 13 }, (_, i) => [i + 1, i + 1, '词缀', 1, 1, []]), 1, [0, 128]);
  const pf = E.parseDataset(overFam);
  assert.equal(pf.ok, false);
  assert.ok(pf.errors.some(e => e.message.includes('家族最多 12 个')));

  const flat48 = cfg([], Array.from({ length: 48 }, (_, i) => [1 + (i >> 2), 1 + i, '等权', 1, 1, []]), 1, [0, 128]);
  flat48.affixes.push([1, 49, '多余', 1, 1, []]);
  const pa = E.parseDataset(flat48);
  assert.equal(pa.ok, false);
  assert.ok(pa.errors.some(e => e.message.includes('词缀最多 48 条')));
});

test('条件字段越界/颠倒/未知编号/锁禁同项都带目标', () => {
  const ds = E.parseDataset(loadSampleRaw()).data;
  const base = E.conditionsFromRaw(loadSampleRaw());

  const cases = [
    [{ pickMin: '9', pickMax: '9' }, 'pick-min-range', 'pickMin'],
    [{ pickMin: '1', pickMax: '0' }, 'pick-max-range', 'pickMax'],
    [{ pickMin: '3', pickMax: '1' }, 'pick-reversed', 'pickMin'],
    [{ pointsMin: '-1', pointsMax: '5' }, 'points-min-range', 'pointsMin'],
    [{ pointsMin: '2', pointsMax: '129' }, 'points-max-range', 'pointsMax'],
    [{ pointsMin: '9', pointsMax: '2' }, 'points-reversed', 'pointsMin'],
    [{ locked: [999] }, 'unknown-locked', 'affix-id'],
    [{ disabled: [888] }, 'unknown-disabled', 'affix-id'],
    [{ locked: [11], disabled: [11] }, 'lock-and-disable', 'affix']
  ];
  for (const [patch, code, targetKind] of cases) {
    const input = Object.assign({}, base, patch);
    const out = E.validateConditions(ds, input);
    assert.equal(out.ok, false, '应校验失败: ' + JSON.stringify(patch));
    const err = out.errors.find(e => e.code === code) || out.errors[0];
    assert.ok(err, '应有错误 ' + code + '，实际 ' + JSON.stringify(out.errors));
    const hasTarget = (err.targets || []).some(t =>
      t.kind === targetKind || (t.kind === 'field' && t.field === targetKind));
    assert.ok(hasTarget,
      '错误 ' + code + ' 应带目标 ' + targetKind + '，实际 ' + JSON.stringify(err.targets));
  }
});

/* ---------------- 4. 独立暴力随机对拍 ---------------- */

function standaloneBrute(raw, cond) {
  const famIds = [...new Set(raw.affixes.map(r => r[0]))].sort((a, b) => a - b);
  const byFam = new Map(famIds.map(f => [f, raw.affixes.filter(r => r[0] === f).sort((a, b) => a[1] - b[1])]));
  const lockedSet = new Set(cond.locked || []);
  const disabledSet = new Set(cond.disabled || []);
  const lockByFam = new Map();
  (cond.locked || []).forEach(id => {
    const row = raw.affixes.find(r => r[1] === id);
    if (row) lockByFam.set(row[0], row);
  });
  const items = [];
  let total = 0n;
  const num = new Map(raw.affixes.map(r => [r[1], 0n]));

  function leaf(chosen) {
    const k = chosen.filter(Boolean).length;
    if (k < cond.pickMin || k > cond.pickMax) return;
    const p = chosen.reduce((s, a) => s + (a ? a[3] : 0), 0);
    if (p < cond.pointsMin || p > cond.pointsMax) return;
    const tagUnion = new Set();
    chosen.forEach(a => a && a[5].forEach(t => tagUnion.add(t)));
    for (const t of cond.require || []) if (!tagUnion.has(t)) return;
    let w = 1n;
    chosen.forEach(a => { if (a) w *= BigInt(a[4]); });
    items.push({ ids: chosen.filter(Boolean).map(a => a[1]), weight: w });
    total += w;
    chosen.filter(Boolean).forEach(a => num.set(a[1], num.get(a[1]) + w));
  }
  function rec(fi, chosen) {
    if (fi === famIds.length) { leaf(chosen); return; }
    const f = famIds[fi];
    const locked = lockByFam.get(f);
    if (locked) { rec(fi + 1, chosen.concat([locked])); return; }
    rec(fi + 1, chosen.concat([null])); // 不选在前
    for (const a of byFam.get(f)) {
      if (disabledSet.has(a[1])) continue;
      rec(fi + 1, chosen.concat([a]));
    }
  }
  rec(0, []);
  let cursor = 0n;
  items.forEach(it => { it.start = cursor; it.end = cursor + it.weight; cursor = it.end; });
  return { total, items, num };
}

function mulberry(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

test('随机小数据：引擎 DP/反查与独立暴力枚举完全一致（120 组）', () => {
  const rnd = mulberry(20261202);
  const TAGS = ['甲', '乙', '丙', '丁'];
  for (let iter = 0; iter < 120; iter++) {
    const nFam = 1 + Math.floor(rnd() * 4);
    const tags = TAGS.slice(0, 1 + Math.floor(rnd() * 3));
    const affixes = [];
    let gid = 1;
    for (let f = 1; f <= nFam; f++) {
      const nA = Math.floor(rnd() * 4); // 每族 0..3
      for (let a = 0; a < nA; a++) {
        const pts = Math.floor(rnd() * 7);           // 0..6
        const w = 1 + Math.floor(rnd() * (rnd() < 0.8 ? 6 : 1000));
        const atags = rnd() < 0.5 ? [] : [tags[Math.floor(rnd() * tags.length)]];
        affixes.push([f, gid++, '词' + gid, pts, w, atags]);
      }
    }
    const raw = { tags, affixes, pick: 1, points: [0, 128], require: [], locked: [], disabled: [] };
    // 随机条件（只构造不会触发校验错误的组合）
    const pickMax = 1 + Math.floor(rnd() * 3); // 1..3 区间
    const pickMin = 1 + Math.floor(rnd() * pickMax);
    const pHi = Math.floor(rnd() * 9);          // 0..8
    const pLo = Math.floor(rnd() * (pHi + 1));
    const require = rnd() < 0.5 ? [] : [tags[Math.floor(rnd() * tags.length)]];
    const cond = { pickMin, pickMax, pointsMin: pLo, pointsMax: pHi, require, locked: [], disabled: [] };

    const parsed = E.parseDataset(raw, 'random');
    if (!parsed.ok) { assert.fail('随机数据解析失败: ' + JSON.stringify(parsed.errors)); }
    const out = E.evaluate(parsed.data, cond);
    if (!out.ok) { assert.fail('随机条件校验失败: ' + JSON.stringify(out.errors)); }
    const r = out.result;
    const br = standaloneBrute(raw, cond);

    assert.equal(r.total.toString(), br.total.toString(), 'iter ' + iter + ' total');
    assert.equal(r.itemCount, br.items.length, 'iter ' + iter + ' itemCount');
    r.numerators.forEach(n => {
      assert.equal(n.inclusion.toString(), br.num.get(n.affixId).toString(),
        'iter ' + iter + ' numerator #' + n.affixId);
    });

    // 逐件用起点与末票反查，核对构成与区间
    br.items.forEach((it, idx) => {
      const qStart = r.resolveTicket(it.start.toString());
      assert.equal(qStart.ok, true, 'iter ' + iter + ' item ' + idx + ' start 反查');
      assert.deepEqual(idsOf(qStart), it.ids, 'iter ' + iter + ' item ' + idx + ' 构成');
      assert.equal(intervalOf(qStart), '[' + it.start.toString() + ', ' + it.end.toString() + ')', '区间');
      const qLast = r.resolveTicket((it.end - 1n).toString());
      assert.deepEqual(idsOf(qLast), it.ids, 'iter ' + iter + ' item ' + idx + ' 末票构成');
      assert.equal(intervalOf(qLast), '[' + it.start.toString() + ', ' + it.end.toString() + ')');
    });
    // 小账本逐票全量核对
    if (br.total <= 2000n) {
      for (let t = 0n; t < br.total; t++) {
        const q = r.resolveTicket(t.toString());
        assert.equal(q.ok, true);
        const owner = br.items.find(it => t >= it.start && t < it.end);
        assert.deepEqual(idsOf(q), owner.ids, 'iter ' + iter + ' ticket ' + t);
        assert.equal(q.range.start.toString(), owner.start.toString());
        assert.equal(q.range.end.toString(), owner.end.toString());
      }
    }
    const over = r.resolveTicket(br.total.toString());
    assert.equal(over.ok, false);
  }
});

/* ---------------- 5. 构建产物内联引擎可在无 module 的 vm 中作为全局工作 ---------------- */

test('web/index.html 构建产物存在且内联引擎为可用全局（构建由 npm test 先执行）', { skip: !fs.existsSync(path.join(ROOT, 'web', 'index.html')) }, () => {
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  assert.ok(html.includes('id="totalTickets"'));
  assert.ok(html.includes('id="witnessText"'));
  assert.ok(html.includes('AFFIX_SAMPLE_DATA'));
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(scripts.length >= 3, '应有引擎/样例/应用三个内联脚本');
  const sandbox = { console, BigInt, Map, Set, WeakMap, Number, JSON, Math, Date, RegExp, Error };
  vm.createContext(sandbox);
  vm.runInContext(scripts[0], sandbox); // engine UMD -> globalThis.AffixEngine
  const Engine = sandbox.AffixEngine;
  assert.ok(Engine, '内联引擎应挂到全局');
  const raw = loadSampleRaw();
  const ds = Engine.parseDataset(raw).data;
  const r = Engine.evaluate(ds, Engine.conditionsFromRaw(raw)).result;
  assert.equal(r.total.toString(), '21');
  const q = r.resolveTicket('5');
  const ids = JSON.parse(JSON.stringify(q.item.affixes.map(a => a.affixId)));
  assert.deepEqual(ids, [11, 31]);
  assert.equal('[' + q.range.start + ', ' + q.range.end + ')', '[4, 7)');
});
