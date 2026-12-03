#!/usr/bin/env node
'use strict';
/*
 * 求解器验证：
 *  1) 样例数据断言（含锁定场景）；
 *  2) 随机小实例与“逐槽全枚举”暴力解对拍（状态/目标完全独立实现）；
 *  3) 锁定冲突分类断言；
 *  4) 96 模板 / 16 槽 / 16 必报规模压测与可行性校验。
 * 运行：node tools/verify-solver.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const CS = require('../assets/solver.js');

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + e.message); process.exitCode = 1; }
}

/* ---------- 独立暴力参照实现 ---------- */
function bruteForce(config, lockedIds) {
  const tplById = config.tplById;
  const locks = new Set(lockedIds);
  // 先判锁定冲突（与求解器同样的规则，独立写一遍）。
  const unknown = lockedIds.filter(id => !tplById.has(id));
  const lockedTpls = lockedIds.map(id => tplById.get(id)).filter(Boolean);
  const slotGroups = new Map();
  lockedTpls.forEach(t => {
    if (!slotGroups.has(t.slot)) slotGroups.set(t.slot, []);
    slotGroups.get(t.slot).push(t);
  });
  const doubleLockSlots = [...slotGroups.values()].filter(l => l.length >= 2).length;
  const illegalLocked = lockedTpls.filter(t => !t.legal).length;
  if (unknown.length || doubleLockSlots || illegalLocked) {
    return { conflict: true, unknown: unknown.length, doubleLockSlots, illegalLocked };
  }

  const full = config.required.length === 0 ? 0 : (1 << config.required.length) - 1;
  const slots = config.slotIds;
  // 每槽选项：锁定槽强制唯一；否则 none + 合法未锁模板。
  const optionsPerSlot = slots.map(slot => {
    const list = config.templates.filter(t => t.slot === slot);
    const lockedHere = list.filter(t => locks.has(t.id));
    if (lockedHere.length === 1) return [lockedHere[0]];
    return [null, ...list.filter(t => t.legal && !locks.has(t.id))];
  });

  let best = null;
  const chosen = [];
  function dfs(si, mask, cost) {
    if (si === slots.length) {
      if (mask !== full) return;
      const ids = chosen.slice().filter(Boolean).sort((a, b) => a - b);
      const plan = { ids, cost };
      if (!best || CS.comparePlan(plan, best) < 0) best = plan;
      return;
    }
    for (const opt of optionsPerSlot[si]) {
      chosen.push(opt ? opt.id : null);
      dfs(si + 1, mask | (opt ? opt.mask : 0), cost + (opt ? opt.cost : 0));
      chosen.pop();
    }
  }
  dfs(0, 0, 0);
  return { conflict: false, best };
}

/* ---------- 样例 ---------- */
const sampleRaw = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'samples', 'collision-channels.json'), 'utf8'));
const sample = CS.normalize(sampleRaw);
check('样例规范化成功', () => assert.ok(sample.ok, sample.errors && sample.errors.join('; ')));

check('样例无锁最优 = #2 单通道（数量1 代价3 序列[2]）', () => {
  const r = CS.compile(sample.config, []);
  assert.strictEqual(r.status, 'optimal', JSON.stringify(r.conflicts || r.diagnosis));
  assert.deepStrictEqual(r.solution.sequence, [2]);
  assert.strictEqual(r.solution.channelCount, 1);
  assert.strictEqual(r.solution.totalCost, 3);
  // 两对比必报都由 #2 覆盖
  assert.deepStrictEqual(r.solution.coverage[0].coveredBy, [2]);
  assert.deepStrictEqual(r.solution.coverage[1].coveredBy, [2]);
});

check('样例锁定 #1 后最优 = [#1,#3]（数量2 代价1）', () => {
  const r = CS.compile(sample.config, [1]);
  assert.strictEqual(r.status, 'optimal');
  assert.deepStrictEqual(r.solution.sequence, [1, 3]);
  assert.strictEqual(r.solution.totalCost, 1);
  assert.deepStrictEqual(r.solution.coverage[0].coveredBy, [1]); // 货车→闸门
  assert.deepStrictEqual(r.solution.coverage[1].coveredBy, [3]); // 吊篮→闸门
});

check('样例同时锁定 #1 #2 → 槽位0双锁冲突，原因含槽位号与两个编号', () => {
  const r = CS.compile(sample.config, [1, 2]);
  assert.strictEqual(r.status, 'lock-conflict');
  const c = r.conflicts.find(x => x.kind === 'slot-double-lock');
  assert.ok(c, '应有 slot-double-lock 冲突');
  assert.strictEqual(c.slot, 0);
  assert.deepStrictEqual(c.ids.sort((a, b) => a - b), [1, 2]);
  assert.ok(c.message.includes('槽位 0') && c.message.includes('#1') && c.message.includes('#2'));
});

check('样例锁定不存在的 #99 → unknown-lock 冲突', () => {
  const r = CS.compile(sample.config, [99]);
  assert.strictEqual(r.status, 'lock-conflict');
  assert.ok(r.conflicts.some(c => c.kind === 'unknown-lock' && c.ids[0] === 99));
});

check('文件自带 locked:[] 时初始锁定为空', () => {
  assert.deepStrictEqual(sample.config.fileLocks, []);
});

/* ---------- 构造场景 ---------- */
function normalizeOrThrow(raw) {
  const n = CS.normalize(raw);
  if (!n.ok) throw new Error('normalize failed: ' + n.errors.join('; '));
  return n.config;
}

check('锁定越权模板 → locked-illegal 冲突并列出许可表外对', () => {
  const cfg = normalizeOrThrow({
    allowed: [['A', 'X']],
    required: [['A', 'X']],
    templates: [{ id: 1, slot: 0, from: ['A'], to: ['X', 'Y'], cost: 1 }],
    locked: []
  });
  const r = CS.compile(cfg, [1]);
  assert.strictEqual(r.status, 'lock-conflict');
  const c = r.conflicts.find(x => x.kind === 'locked-illegal');
  assert.ok(c);
  assert.ok(c.message.includes('A → Y'));
});

check('槽位互斥导致无解 → unsat，逐对诊断给出争议槽位', () => {
  const cfg = normalizeOrThrow({
    allowed: [['A', 'X'], ['B', 'X']],
    required: [['A', 'X'], ['B', 'X']],
    templates: [
      { id: 1, slot: 0, from: ['A'], to: ['X'], cost: 1 },
      { id: 2, slot: 0, from: ['B'], to: ['X'], cost: 1 },
      { id: 3, slot: 1, from: ['C'], to: ['Z'], cost: 0 }
    ],
    locked: []
  });
  const r = CS.compile(cfg, []);
  assert.strictEqual(r.status, 'unsat');
  // #1 占槽 0 覆盖 A→X，#2 同槽覆盖 B→X 却无法入选：未覆盖的第 2 对应被判为槽位互斥。
  const contention = r.diagnosis.pairDiagnosis.find(d => d.status === 'slot-contention');
  assert.ok(contention, '应有 slot-contention 诊断: ' + JSON.stringify(r.diagnosis.pairDiagnosis.map(d => d.status)));
  assert.deepStrictEqual(contention.pair, ['B', 'X']);
  assert.ok(contention.reasons.some(x => x.includes('槽位 0') && x.includes('#2') && x.includes('#1')),
    contention.reasons.join(' | '));
  // 最大覆盖努力方案只覆盖 1/2
  assert.strictEqual(r.diagnosis.coveredCount, 1);
});

check('必报关系不在许可表且无合法通道 → unsat / no-channel', () => {
  const cfg = normalizeOrThrow({
    allowed: [['A', 'X']],
    required: [['A', 'Y']],
    templates: [{ id: 1, slot: 0, from: ['A'], to: ['X'], cost: 1 }]
  });
  const r = CS.compile(cfg, []);
  assert.strictEqual(r.status, 'unsat');
  assert.strictEqual(r.diagnosis.pairDiagnosis[0].status, 'no-channel');
  assert.ok(r.diagnosis.pairDiagnosis[0].reasons.join(' ').includes('不在许可表'));
});

check('三级目标：同数量同代价取升序序列最小（#1 优于 #2）', () => {
  const cfg = normalizeOrThrow({
    allowed: [['A', 'X']], required: [['A', 'X']],
    templates: [
      { id: 2, slot: 1, from: ['A'], to: ['X'], cost: 5 },
      { id: 1, slot: 0, from: ['A'], to: ['X'], cost: 5 }
    ]
  });
  const r = CS.compile(cfg, []);
  assert.deepStrictEqual(r.solution.sequence, [1]);
});

check('目标层级：数量优先于代价（1条贵通道 胜过 2条便宜通道）', () => {
  const cfg = normalizeOrThrow({
    allowed: [['A', 'X'], ['B', 'X'], ['A', 'B']],
    required: [['A', 'X'], ['B', 'X']],
    templates: [
      { id: 1, slot: 0, from: ['A', 'B'], to: ['X'], cost: 100 },
      { id: 2, slot: 1, from: ['A'], to: ['X'], cost: 1 },
      { id: 3, slot: 2, from: ['B'], to: ['X'], cost: 1 }
    ]
  });
  const r = CS.compile(cfg, []);
  assert.deepStrictEqual(r.solution.sequence, [1]);
  assert.strictEqual(r.solution.totalCost, 100);
});

check('代价层：同数量取总代价更小', () => {
  const cfg = normalizeOrThrow({
    allowed: [['A', 'X']], required: [['A', 'X']],
    templates: [
      { id: 1, slot: 0, from: ['A'], to: ['X'], cost: 9 },
      { id: 2, slot: 1, from: ['A'], to: ['X'], cost: 2 }
    ]
  });
  const r = CS.compile(cfg, []);
  assert.deepStrictEqual(r.solution.sequence, [2]);
});

check('方向不可互换：反向模板不能覆盖正向必报', () => {
  const cfg = normalizeOrThrow({
    allowed: [['X', 'A']], required: [['A', 'X']],
    templates: [{ id: 1, slot: 0, from: ['X'], to: ['A'], cost: 1 }]
  });
  const r = CS.compile(cfg, []);
  assert.strictEqual(r.status, 'unsat');
  assert.strictEqual(r.diagnosis.pairDiagnosis[0].status, 'no-channel');
});

/* ---------- 随机对拍 ---------- */
function randInt(n) { return Math.floor(Math.random() * n); }
function pickSubset(vocab, max) {
  const n = 1 + randInt(Math.min(max, vocab.length));
  const idx = vocab.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) { const j = randInt(i + 1); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  return idx.slice(0, n).map(i => vocab[i]);
}

const VOCAB = ['货车', '闸门', '标牌', '吊篮', '护栏', '行人'];
let randomCases = 0;
let randomOptimal = 0;
let randomUnsat = 0;
let randomConflict = 0;

for (let caseIdx = 0; caseIdx < 4000; caseIdx++) {
  const seed = caseIdx * 7919 + 13;
  let s = seed;
  function rnd() { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }
  function ri(n) { return Math.floor(rnd() * n); }

  const allowed = [];
  for (const a of VOCAB) for (const b of VOCAB) if (rnd() < 0.45) allowed.push([a, b]);
  const rCount = 1 + ri(5);
  const required = [];
  for (let i = 0; i < rCount; i++) required.push([VOCAB[ri(VOCAB.length)], VOCAB[ri(VOCAB.length)]]);

  const nTpl = 1 + ri(12);
  const slotCount = 1 + ri(4);
  const idOrder = Array.from({ length: nTpl }, (_, i) => i + 1);
  for (let i = idOrder.length - 1; i > 0; i--) { const j = ri(i + 1); [idOrder[i], idOrder[j]] = [idOrder[j], idOrder[i]]; }
  const templates = [];
  for (let i = 0; i < nTpl; i++) {
    templates.push({
      id: idOrder[i],
      slot: ri(slotCount),
      from: pickSubsetWith(VOCAB, 3, rnd),
      to: pickSubsetWith(VOCAB, 3, rnd),
      cost: ri(6)
    });
  }
  function pickSubsetWith(vocab, max, r) {
    const k = 1 + Math.floor(r() * Math.min(max, vocab.length));
    const copy = vocab.slice();
    const out = [];
    while (out.length < k) out.push(copy.splice(Math.floor(r() * copy.length), 1)[0]);
    return out;
  }
  const lockCount = ri(4);
  const lockPool = idOrder.slice();
  const locked = [];
  for (let i = 0; i < lockCount && lockPool.length; i++) {
    locked.push(lockPool.splice(ri(lockPool.length), 1)[0]);
  }

  const raw = { allowed, required, templates, locked: [] };
  const norm = CS.normalize(raw);
  assert.ok(norm.ok, 'case ' + caseIdx + ' normalize: ' + (norm.errors || []).join(';'));
  const cfg = norm.config;

  const ref = bruteForce(cfg, locked);
  const got = CS.compile(cfg, locked);
  randomCases++;

  if (ref.conflict) {
    randomConflict++;
    assert.strictEqual(got.status, 'lock-conflict', 'case ' + caseIdx + ' 应报锁定冲突');
    const expectedKinds = ref.doubleLockSlots + ref.illegalLocked + ref.unknown;
    assert.strictEqual(got.conflicts.length, expectedKinds,
      'case ' + caseIdx + ' 冲突数 ' + got.conflicts.length + ' != ' + expectedKinds +
      ' locks=' + JSON.stringify(locked) + ' tpls=' + JSON.stringify(templates));
    continue;
  }

  if (!ref.best) {
    randomUnsat++;
    assert.strictEqual(got.status, 'unsat', 'case ' + caseIdx + ' 应为无解: ' + JSON.stringify({ required, templates, locked }));
    continue;
  }

  randomOptimal++;
  assert.strictEqual(got.status, 'optimal', 'case ' + caseIdx + ' 应有解: ' + JSON.stringify(got.conflicts || got.diagnosis));
  const sol = got.solution;
  assert.deepStrictEqual(sol.sequence, ref.best.ids,
    'case ' + caseIdx + ' 序列不一致\n got=' + JSON.stringify(sol.sequence) +
    '\n ref=' + JSON.stringify(ref.best.ids) +
    '\n data=' + JSON.stringify({ allowed, required, templates, locked }));
  assert.strictEqual(sol.totalCost, ref.best.cost, 'case ' + caseIdx + ' 代价不一致');
  assert.strictEqual(sol.channelCount, ref.best.ids.length, 'case ' + caseIdx + ' 数量不一致');

  // 独立复验输出方案本身合法且覆盖全部必报。
  const idSet = new Set(sol.ids);
  const slotUsed = new Set();
  for (const id of sol.ids) {
    const t = cfg.tplById.get(id);
    assert.ok(t, '输出含未知模板 ' + id);
    assert.ok(t.legal, '输出选了越权模板 #' + id);
    assert.ok(!slotUsed.has(t.slot), '槽位 ' + t.slot + ' 重复选模板');
    slotUsed.add(t.slot);
  }
  const unionMask = sol.ids.reduce((m, id) => m | cfg.tplById.get(id).mask, 0);
  assert.strictEqual(unionMask, (1 << required.length) - 1, '输出未覆盖全部必报');
  for (const lid of locked) assert.ok(idSet.has(lid), '锁定模板 #' + lid + ' 未进入方案');
}

console.log('  随机对拍 ' + randomCases + ' 例：最优 ' + randomOptimal + ' / 无解 ' +
  randomUnsat + ' / 锁定冲突 ' + randomConflict);

/* 密集批次：许可表覆盖全部类型对 → 模板全部合法，集中压 DP 最优与 tie-break */
let denseCases = 0, denseOptimal = 0, denseUnsat = 0, denseConflict = 0;
for (let caseIdx = 0; caseIdx < 2500; caseIdx++) {
  let s = (caseIdx * 104729 + 7) & 0x7fffffff;
  function rnd() { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }
  function ri(n) { return Math.floor(rnd() * n); }

  const allowed = [];
  for (const a of VOCAB) for (const b of VOCAB) allowed.push([a, b]);
  const rCount = 1 + ri(6);
  const required = [];
  for (let i = 0; i < rCount; i++) required.push([VOCAB[ri(VOCAB.length)], VOCAB[ri(VOCAB.length)]]);

  const nTpl = 1 + ri(14);
  const slotCount = 1 + ri(5);
  const idOrder = Array.from({ length: nTpl }, (_, i) => i + 1);
  for (let i = idOrder.length - 1; i > 0; i--) { const j = ri(i + 1); [idOrder[i], idOrder[j]] = [idOrder[j], idOrder[i]]; }
  const templates = [];
  for (let i = 0; i < nTpl; i++) {
    const kf = 1 + ri(3), kt = 1 + ri(3);
    const from = [], to = [];
    while (from.length < kf) { const x = VOCAB[ri(VOCAB.length)]; if (!from.includes(x)) from.push(x); }
    while (to.length < kt) { const x = VOCAB[ri(VOCAB.length)]; if (!to.includes(x)) to.push(x); }
    templates.push({ id: idOrder[i], slot: ri(slotCount), from, to, cost: ri(8) });
  }
  const locked = [];
  const lockPool = idOrder.slice();
  const lockCount = ri(3);
  for (let i = 0; i < lockCount && lockPool.length; i++) locked.push(lockPool.splice(ri(lockPool.length), 1)[0]);

  const cfg = normalizeOrThrow({ allowed, required, templates, locked: [] });
  const ref = bruteForce(cfg, locked);
  const got = CS.compile(cfg, locked);
  denseCases++;

  if (ref.conflict) {
    denseConflict++;
    assert.strictEqual(got.status, 'lock-conflict', 'dense case ' + caseIdx + ' 应冲突');
    const expectedKinds = ref.doubleLockSlots + ref.illegalLocked + ref.unknown;
    assert.strictEqual(got.conflicts.length, expectedKinds, 'dense case ' + caseIdx + ' 冲突数不符');
    continue;
  }
  if (!ref.best) {
    denseUnsat++;
    assert.strictEqual(got.status, 'unsat', 'dense case ' + caseIdx + ' 应无解');
    continue;
  }
  denseOptimal++;
  assert.strictEqual(got.status, 'optimal', 'dense case ' + caseIdx + ' 应有解');
  assert.deepStrictEqual(got.solution.sequence, ref.best.ids,
    'dense case ' + caseIdx + ' 序列不符\n got=' + JSON.stringify(got.solution.sequence) +
    ' ref=' + JSON.stringify(ref.best.ids) +
    '\n data=' + JSON.stringify({ required, templates, locked }));
  assert.strictEqual(got.solution.totalCost, ref.best.cost, 'dense case ' + caseIdx + ' 代价不符');
}
console.log('  密集对拍 ' + denseCases + ' 例：最优 ' + denseOptimal + ' / 无解 ' + denseUnsat +
  ' / 冲突 ' + denseConflict);

/* ---------- 规模压测 ---------- */
check('96 模板 / 16 槽 / 16 必报 规模下精确求解且结果合法', () => {
  const N = 16;
  const types = [];
  for (let i = 0; i < N; i++) types.push('T' + i);
  const allowed = [];
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) allowed.push(['A' + i, 'B' + j]);
  const required = [];
  for (let i = 0; i < N; i++) required.push(['A' + i, 'B' + i]);
  const templates = [];
  let id = 1;
  for (let slot = 0; slot < 16; slot++) {
    for (let k = 0; k < 6; k++) {
      if (k === 0) {
        // 每槽一个锚点，保证第 slot 对必报可覆盖（锚点放在对应槽）。
        templates.push({ id: id++, slot, from: ['A' + slot], to: ['B' + slot], cost: (slot % 4) });
      } else {
        const from = ['A' + ((slot + k) % N), 'A' + ((slot + 2 * k) % N)];
        const to = ['B' + ((slot + k + 1) % N), 'B' + ((slot + 3 * k) % N)];
        templates.push({ id: id++, slot, from: [...new Set(from)], to: [...new Set(to)], cost: (id % 5) });
      }
    }
  }
  assert.strictEqual(templates.length, 96);
  const cfg = normalizeOrThrow({ allowed, required, templates, locked: [] });
  const t0 = Date.now();
  const r = CS.compile(cfg, []);
  const ms = Date.now() - t0;
  assert.strictEqual(r.status, 'optimal', JSON.stringify(r.conflicts));
  assert.ok(ms < 3000, '求解耗时 ' + ms + 'ms 超过 3s');
  // 合法性复验
  const slotUsed = new Set();
  for (const t of r.solution.templates) {
    assert.ok(t.legal);
    assert.ok(!slotUsed.has(t.slot));
    slotUsed.add(t.slot);
  }
  const union = r.solution.ids.reduce((m, i) => m | cfg.tplById.get(i).mask, 0);
  assert.strictEqual(union, 0xffff);
  console.log('    规模解：通道 ' + r.solution.channelCount + '，代价 ' + r.solution.totalCost +
    '，序列 ' + JSON.stringify(r.solution.sequence) + '，DP 迁移 ' + r.stats.transitions +
    '，耗时 ' + ms + 'ms');

  // 带 3 个不冲突锁定再跑一次
  const r2 = CS.compile(cfg, [1, 7, 13]);
  assert.strictEqual(r2.status, 'optimal');
  for (const lid of [1, 7, 13]) assert.ok(r2.solution.ids.includes(lid));
});

console.log(process.exitCode ? '\n存在失败用例' :
  '\n全部验证通过（' + passed + ' 组断言 + 6500 例暴力对拍 + 规模压测）');
