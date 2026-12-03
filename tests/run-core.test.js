'use strict';
/*
 * run-core.test.js — break-splice-ledger 核心验收测试。
 * 逐条对应任务验收点（AP1..AP7），并附带随机暴力对拍与满额性能预算。
 * 运行：node tests/run-core.test.js   或   node tests/run-all.js
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const BS = require(path.join(__dirname, '..', 'js', 'engine.js'));

const results = [];
function test(name, fn) {
  try { fn(); results.push({ name, ok: true }); console.log('  ok   ' + name); }
  catch (e) { results.push({ name, ok: false, error: e }); console.log('  FAIL ' + name + ' :: ' + e.message); }
}
function section(t) { console.log('\n[' + t + ']'); }
function codesOf(v, id) {
  const o = v.optionById.get('n:' + id);
  return o ? o.issues.map(function (i) { return i.code; }) : null;
}
function solve(plan, state) { return BS.solvePlan(plan, state || { required: {}, locks: [] }); }

/* ================================================================== */
section('小样 samples/break-splice-plan.json（AP1 数据基线）');
const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'break-splice-plan.json'), 'utf8'));

test('小样通过全部结构校验', () => {
  const v = BS.validatePlan(sample);
  assert.strictEqual(v.ok, true, v.errors.map(e => e.code).join(','));
  assert.strictEqual(v.breakCount, 2);
  assert.strictEqual(v.optionCount, 3);
});

test('小样最优解为 [11,20] 总分 37（opt10 活动0 与必播 opt20 冲突）', () => {
  const r = solve(sample);
  assert.strictEqual(r.status, 'optimal');
  assert.strictEqual(r.score, 37);
  assert.deepStrictEqual(r.sequence, [11, 20]);
});

test('小样排期段覆盖 [0,360000) 且首尾相接', () => {
  const v = BS.validatePlan(sample);
  const r = solve(sample);
  const cov = BS.computeCoverage(r.segments, v.programStart, v.programEnd);
  assert.deepStrictEqual({ start: cov.start, end: cov.end, contiguous: cov.contiguous },
    { start: 0, end: 360000, contiguous: true });
  assert.strictEqual(r.segments.length, 3);
});

test('小样点查映射：130000→素材1源40000；270000→素材2源0；360000→节目360000', () => {
  const v = BS.validatePlan(sample);
  const r = solve(sample);
  const m1 = BS.mapProgramTime(v, r, 130000);
  assert.ok(m1.ok && m1.kind === 'asset' && m1.assetId === 1 && m1.sourceTime === 40000, JSON.stringify(m1));
  const m2 = BS.mapProgramTime(v, r, 270000);
  assert.ok(m2.ok && m2.assetId === 2 && m2.sourceTime === 0, JSON.stringify(m2));
  const m3 = BS.mapProgramTime(v, r, 360000);
  assert.ok(m3.ok && m3.kind === 'program' && m3.sourceTime === 360000, JSON.stringify(m3));
});

test('交接单可序列化且含 coverage/segments/orchestration', () => {
  const h = BS.buildHandoff(sample, { required: {}, locks: [] }, solve(sample));
  const text = JSON.stringify(h); // 不抛异常
  assert.ok(text.length > 100);
  assert.strictEqual(h.format, 'break-splice-ledger/handoff');
  assert.strictEqual(h.coverage.contiguous, true);
  assert.strictEqual(h.orchestration.score, 37);
  assert.deepStrictEqual(h.orchestration.sequence, [11, 20]);
  assert.strictEqual(h.segments[0].kind, 'program');
});

/* ================================================================== */
section('AP2 区间含点 / 端点对齐 / 素材边界 / 等长');

function ap2Plan(kind) {
  const main = [0, 10, 20, 30, 40];
  let assets;
  let opt2;
  if (kind === 'first') {
    return {
      main,
      assets: [{ id: 1, cuts: [0, 10] }],
      breaks: [{ id: 20, cue: 20, required: false, options: [
        { id: 10, start: 10, end: 20, score: 5, clips: [[1, 0, 10, 0]] },
        { id: 12, start: 20, end: 30, score: 5, clips: [[1, 0, 10, 0]] }
      ] }]
    };
  }
  if (kind === 'len11') {
    assets = [{ id: 1, cuts: [0, 11] }];
    opt2 = { id: 20, start: 20, end: 30, score: 5, clips: [[1, 0, 11, 0]] };
  } else if (kind === 'badcut') {
    assets = [{ id: 1, cuts: [0, 5] }];
    opt2 = { id: 20, start: 20, end: 30, score: 5, clips: [[1, 0, 10, 0]] }; // 长10等长，但出点10不在cuts
  } else {
    assets = [{ id: 1, cuts: [0, 10] }];
    opt2 = { id: 20, start: 20, end: 30, score: 5, clips: [[1, 0, 10, 0]] };
  }
  return { main, assets, breaks: [{ id: 20, cue: 20, required: false, options: [opt2] }] };
}

test('AP2a [10,20) 对 cue=20 判为不含插播点（左闭右开）', () => {
  const v = BS.validatePlan(ap2Plan('first'));
  assert.ok(codesOf(v, 10).includes('CUE_NOT_CONTAINED'), codesOf(v, 10));
  assert.ok(v.optionById.get('n:10').issues[0].text.includes('不含'));
  // 同夹具的 [20,30) 含 cue=20（左端包含）且合法
  assert.strictEqual(v.optionById.get('n:12').valid, true);
});

test('AP2b 素材合成总长 11 ≠ 区间 10 → LENGTH_MISMATCH 不合法', () => {
  const v = BS.validatePlan(ap2Plan('len11'));
  assert.ok(codesOf(v, 20).includes('LENGTH_MISMATCH'), codesOf(v, 20));
  assert.strictEqual(v.optionById.get('n:20').valid, false);
});

test('AP2c 合成等长 10 但素材端有一点不在 cuts → CLIP_BOUNDARY_NOT_CUT', () => {
  const v = BS.validatePlan(ap2Plan('badcut'));
  const c = codesOf(v, 20);
  assert.ok(c.includes('CLIP_BOUNDARY_NOT_CUT'), c);
  assert.ok(!c.includes('LENGTH_MISMATCH'), c);
});

test('AP2d 完全合规候选通过', () => {
  const v = BS.validatePlan(ap2Plan('ok'));
  assert.strictEqual(v.optionById.get('n:20').valid, true, codesOf(v, 20));
});

/* ================================================================== */
section('AP3 区间重叠 / 活动全局唯一 / 选项内重复活动');

function ap3Plan() {
  return {
    main: [0, 10, 20, 25, 30, 40],
    assets: [{ id: 1, cuts: [0, 5, 10, 15, 20] }],
    breaks: [
      { id: 25, cue: 25, required: true, options: [
        { id: 250, start: 20, end: 30, score: 10, clips: [[1, 0, 10, 0]] }
      ] },
      { id: 15, cue: 15, required: true, options: [
        { id: 150, start: 10, end: 20, score: 10, clips: [[1, 0, 10, 0]] },
        { id: 151, start: 10, end: 25, score: 10, clips: [[1, 0, 15, 1]] },
        { id: 152, start: 10, end: 20, score: 10, clips: [[1, 0, 5, 2], [1, 5, 10, 2]] },
        { id: 153, start: 10, end: 20, score: 10, clips: [[1, 0, 10, 3]] }
      ] }
    ]
  };
}

test('AP3 选项内两段重复活动2 → 候选本身不合法', () => {
  const v = BS.validatePlan(ap3Plan());
  assert.ok(codesOf(v, 152).includes('CAMPAIGN_DUPLICATE_IN_OPTION'), codesOf(v, 152));
});

test('AP3 点15 的四个候选中仅活动3 的 #153 可与必播点25（活动0,[20,30)）共存', () => {
  const v = BS.validatePlan(ap3Plan());
  [150, 151, 153, 250].forEach(function (id) {
    assert.strictEqual(v.optionById.get('n:' + id).valid, true, id + ':' + codesOf(v, id));
  });
  const r = BS.solveValidated(v, { required: {}, locks: [] });
  assert.strictEqual(r.status, 'optimal');
  assert.deepStrictEqual(r.sequence, [153, 250]);
  assert.strictEqual(r.score, 20);
});

/* ================================================================== */
section('AP4 同分字典序 / 锁定 / 锁定冲突全片诊断');

function ap4Plan() {
  function mk(id, start, end, camp, score) {
    return { id, start, end, score, clips: [[1, 0, end - start, camp]] };
  }
  return {
    main: [0, 10, 20, 30],
    assets: [{ id: 1, cuts: [0, 10, 20, 30] }],
    breaks: [
      { id: 'W1', cue: 5, required: true, options: [mk(8, 0, 10, 2, 50), mk(3, 0, 10, 1, 50)] },
      { id: 'W2', cue: 15, required: false, options: [mk(200, 10, 20, 0, 0)] },
      { id: 'W3', cue: 25, required: false, options: [mk(300, 20, 30, 2, 0)] }
    ]
  };
}

test('AP4 同分 #8/#3 → 字典序最小序列 [3]（零分窗按前缀规则不入选）', () => {
  const plan = ap4Plan();
  const r = solve(plan);
  assert.strictEqual(r.status, 'optimal');
  assert.deepStrictEqual(r.sequence, [3]);
  assert.strictEqual(r.score, 50);
});

test('AP4 锁定 #8 → 仅选 #8', () => {
  const r = solve(ap4Plan(), { required: {}, locks: [8] });
  assert.strictEqual(r.status, 'optimal');
  assert.deepStrictEqual(r.sequence, [8]);
});

test('AP4 再锁定抢同一活动的第三窗 #300 → 全片冲突（非候选不合法）', () => {
  const v = BS.validatePlan(ap4Plan());
  const r = BS.solveValidated(v, { required: {}, locks: [8, 300] });
  assert.strictEqual(r.status, 'infeasible');
  assert.strictEqual(r.diagnosis.classification, 'global-conflict');
  assert.ok(r.diagnosis.items.some(function (i) { return i.kind === 'campaign-clash' && i.campaigns.includes(2); }));
});

/* ================================================================== */
section('AP5 全片重叠冲突 vs 素材切点改坏 → 候选不合法');

function ap5Plan(mutateOut) {
  const plan = {
    main: [0, 10, 19, 20, 30, 40],
    assets: [{ id: 1, cuts: [0, 10, 20, 21] }],
    breaks: [
      { id: 'A', cue: 15, required: true, options: [
        { id: 101, start: 10, end: 20, score: 1, clips: [[1, 0, 10, 0]] }
      ] },
      { id: 'B', cue: 25, required: true, options: [
        { id: 102, start: 19, end: 30, score: 1, clips: [[1, 10, mutateOut == null ? 21 : mutateOut, 0]] }
      ] }
    ]
  };
  return plan;
}

test('AP5a 两个必播唯一有效选项区间重叠 1 tick → 全片冲突并取证重叠长度', () => {
  const v = BS.validatePlan(ap5Plan());
  assert.strictEqual(v.ok, true, v.errors.map(e => e.code).join(','));
  const r = BS.solveValidated(v, { required: {}, locks: [] });
  assert.strictEqual(r.status, 'infeasible');
  assert.strictEqual(r.diagnosis.classification, 'global-conflict');
  assert.ok(r.diagnosis.items.some(function (i) { return i.kind === 'interval-overlap' && i.overlapLength === 1; }));
});

test('AP5b 把素材源出点改成不存在的切点 999 → #102 单独列为不合法，诊断转为候选不合法', () => {
  const plan = ap5Plan(999);
  const v = BS.validatePlan(plan);
  const o102 = v.optionById.get('n:102');
  assert.ok(o102.issues.some(function (i) { return i.code === 'CLIP_BOUNDARY_NOT_CUT'; }), codesOf(v, 102));
  const r = BS.solveValidated(v, { required: {}, locks: [] });
  assert.strictEqual(r.status, 'infeasible');
  assert.strictEqual(r.diagnosis.classification, 'candidate-invalid');
  assert.ok(r.diagnosis.items.some(function (i) { return (i.optionIds || []).includes(102) || (i.message || '').includes('#102'); }));
});

/* ================================================================== */
section('AP6 点查映射与整节目导出覆盖');

function ap6Plan() {
  return {
    main: [0, 10, 30, 40],
    assets: [{ id: 1, cuts: [50, 55] }, { id: 2, cuts: [130, 145] }],
    breaks: [{ id: 20, cue: 20, required: true, options: [
      { id: 60, start: 10, end: 30, score: 100, clips: [[1, 50, 55, 0], [2, 130, 145, 1]] }
    ] }]
  };
}

test('AP6 t=14/15/30 分别映射 54 / 130 / 节目原刻30', () => {
  const plan = ap6Plan();
  const v = BS.validatePlan(plan);
  assert.strictEqual(v.ok, true, v.errors.map(e => e.code).join(','));
  const r = solve(plan);
  assert.strictEqual(r.status, 'optimal');
  const m14 = BS.mapProgramTime(v, r, 14);
  const m15 = BS.mapProgramTime(v, r, 15);
  const m30 = BS.mapProgramTime(v, r, 30);
  assert.ok(m14.ok && m14.kind === 'asset' && m14.sourceTime === 54 && m14.assetId === 1, JSON.stringify(m14));
  assert.ok(m15.ok && m15.kind === 'asset' && m15.sourceTime === 130 && m15.assetId === 2, JSON.stringify(m15));
  assert.ok(m30.ok && m30.kind === 'program' && m30.sourceTime === 30, JSON.stringify(m30));
});

test('AP6 导出段覆盖 [0,40) 且四段首尾相接', () => {
  const plan = ap6Plan();
  const v = BS.validatePlan(plan);
  const r = solve(plan);
  const h = BS.buildHandoff(plan, { required: {}, locks: [] }, r, v);
  assert.strictEqual(h.coverage.start, 0);
  assert.strictEqual(h.coverage.end, 40);
  assert.strictEqual(h.coverage.contiguous, true);
  assert.strictEqual(h.segments.length, 4);
  for (let i = 1; i < h.segments.length; i++) {
    assert.strictEqual(h.segments[i].start, h.segments[i - 1].end, '段' + i + ' 未相接');
  }
  assert.deepStrictEqual(h.segments.map(function (s) { return [s.start, s.end, s.kind]; }),
    [[0, 10, 'program'], [10, 15, 'asset'], [15, 30, 'asset'], [30, 40, 'program']]);
});

/* ================================================================== */
section('AP7 满额性能：120 窗 × 5 候选，8 秒内得 [540..595] / 67374');

function ap7Plan() {
  const N = 120;
  const cutSet = new Set([0]);
  for (let i = 0; i < N; i++) { cutSet.add(4 * i); cutSet.add(4 * i + 4); }
  const main = Array.from(cutSet).sort(function (a, b) { return a - b; });
  const breaks = [];
  for (let i = 0; i < N; i++) {
    const options = [];
    for (let o = 0; o < 5; o++) {
      const id = 5 * i + o;
      const c = (i + o) % 12;
      const score = 1000 * c + (i + 1);
      options.push({ id: id, start: 4 * i, end: 4 * i + 4, score: score, clips: [[1, 4 * i, 4 * i + 4, c]] });
    }
    breaks.push({ id: i, cue: 4 * i + 2, required: i === 108 || i === 119, options: options });
  }
  return { main: main, assets: [{ id: 1, cuts: main }], breaks: breaks };
}

test('AP7 600 选项全部合法', () => {
  const v = BS.validatePlan(ap7Plan());
  assert.strictEqual(v.optionCount, 600);
  assert.strictEqual(v.ok, true, v.errors.slice(0, 5).map(e => e.code).join(','));
});

test('AP7 8 秒内选出最后 12 窗 o=0：序列 [540,545,...,595]，总分 67374', () => {
  const plan = ap7Plan();
  const v = BS.validatePlan(plan);
  const t0 = Date.now();
  const r = BS.solveValidated(v, { required: {}, locks: [] });
  const wall = Date.now() - t0;
  const expected = [];
  for (let i = 108; i <= 119; i++) expected.push(5 * i);
  assert.strictEqual(r.status, 'optimal');
  assert.strictEqual(r.score, 67374, 'score');
  assert.deepStrictEqual(r.sequence, expected, 'sequence');
  assert.ok(wall < BS.LIMITS.SOLVE_TIME_BUDGET_MS, 'wall ' + wall + 'ms 超过 8000ms');
  console.log('    AP7 耗时 wall=' + wall + 'ms engine=' + r.solveMs.toFixed(1) + 'ms states=' + r.states);
});

/* ================================================================== */
section('补充：字典序 / 多活动选项 / 状态 API');

test('lexCompare 前缀较短者小、逐元素数值比较', () => {
  assert.strictEqual(BS.lexCompare([3], [3, 200]), -1);
  assert.strictEqual(BS.lexCompare([8], [3]), 1);
  assert.strictEqual(BS.lexCompare([540, 545], [540, 544]), 1);
  assert.strictEqual(BS.lexCompare([1, 2], [1, 2]), 0);
});

test('一个选项含两个不同活动时同时占用两个活动位', () => {
  const plan = {
    main: [0, 10, 20, 30],
    assets: [{ id: 1, cuts: [0, 5, 10] }],
    breaks: [
      { id: 1, cue: 5, required: true, options: [
        { id: 1, start: 0, end: 10, score: 10, clips: [[1, 0, 5, 0], [1, 5, 10, 1]] }
      ] },
      { id: 2, cue: 25, required: true, options: [
        { id: 2, start: 20, end: 30, score: 10, clips: [[1, 0, 10, 1]] } // 活动1 与选项1 共享
      ] }
    ]
  };
  const r = solve(plan);
  assert.strictEqual(r.status, 'infeasible');
  assert.strictEqual(r.diagnosis.classification, 'global-conflict');
  assert.ok(r.diagnosis.items.some(i => i.kind === 'campaign-clash' && JSON.stringify(i.campaigns) === '[1]'));
});

test('超过 12 个必播点直接判全片冲突（活动容量）', () => {
  const plan = { main: [0, 10], assets: [{ id: 1, cuts: [0, 10] }], breaks: [] };
  for (let i = 0; i < 120; i++) {
    plan.breaks.push({ id: i + 1, cue: 5, required: true, options: [
      { id: 9000 + i, start: 0, end: 10, score: 1, clips: [[1, 0, 10, i % 12]] }
    ] });
  }
  const r = solve(plan);
  assert.strictEqual(r.status, 'infeasible');
  assert.strictEqual(r.diagnosis.classification, 'global-conflict');
});

test('required 状态可按原始 break id 覆盖数据标记', () => {
  const plan = ap4Plan(); // W2/W3 数据中非必播
  const r = BS.solvePlan(plan, { required: { W2: true, W3: true }, locks: [] });
  // W1 必播(二选一) + W2/W3 必播；无锁定时最优仍为 [3] 吗？W3 活动2 与 #3(活动1) 不冲突，
  // W2 活动0；三个窗口互不重叠 → 总分 50（零分窗不增加分数），字典序序列含全部必播点。
  assert.strictEqual(r.status, 'optimal');
  assert.deepStrictEqual(r.sequence, [3, 200, 300], JSON.stringify(r.sequence));
});

/* ================================================================== */
section('随机暴力对拍（混合 valid 计划 + 随机必播/锁定）');

function mulberry(seed) { return function () { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }; }
function differentialCase(rnd) {
  const G = 30 + Math.floor(rnd() * 40);
  const main = Array.from({ length: G + 1 }, (_, t) => t);
  const assets = [{ id: 1, cuts: main }, { id: 2, cuts: main }];
  const B = 1 + Math.floor(rnd() * 6);
  const breaks = [];
  let oid = 1;
  for (let b = 0; b < B; b++) {
    const cue = 1 + Math.floor(rnd() * (G - 1));
    const nOpt = 1 + Math.floor(rnd() * 4);
    const options = [];
    for (let o = 0; o < nOpt; o++) {
      const s = Math.floor(rnd() * cue);
      const e = cue + 1 + Math.floor(rnd() * (G - cue));
      const L = e - s;
      const nClips = 1 + Math.floor(rnd() * Math.min(3, L));
      const durs = []; let rem = L;
      for (let c = 0; c < nClips - 1; c++) { const d = 1 + Math.floor(rnd() * Math.max(1, rem - (nClips - c - 1))); durs.push(d); rem -= d; }
      durs.push(rem);
      const camps = new Set(); const clips = [];
      for (let c = 0; c < nClips; c++) {
        const d = durs[c]; const assetId = rnd() < 0.5 ? 1 : 2;
        const aIn = Math.floor(rnd() * (G - d + 1));
        let camp; do { camp = Math.floor(rnd() * 12); } while (camps.has(camp));
        camps.add(camp);
        clips.push([assetId, aIn, aIn + d, camp]);
      }
      options.push({ id: oid++, start: s, end: e, score: Math.floor(rnd() * 60), clips });
    }
    breaks.push({ id: b + 1, cue, required: rnd() < 0.3, options });
  }
  // 唯一 option id
  const seen = new Set();
  breaks.forEach(br => br.options.forEach(o => { while (seen.has(o.id)) o.id = 5000 + (oid++); seen.add(o.id); }));
  const required = {};
  breaks.forEach(br => { if (rnd() < 0.4) required[br.id] = rnd() < 0.5; });
  const locks = [];
  const allOpts = breaks.flatMap(b => b.options);
  const lockedBreaks = new Set();
  for (let i = 0; i < Math.floor(rnd() * 3); i++) {
    const o = allOpts[Math.floor(rnd() * allOpts.length)];
    const br = breaks.find(b => b.options.includes(o));
    if (lockedBreaks.has(br.id)) continue;
    lockedBreaks.add(br.id); locks.push(o.id);
  }
  return { plan: { main, assets, breaks }, state: { required, locks } };
}

function oracle(plan, state) {
  const bs = plan.breaks;
  const effReq = bs.map(br => Object.prototype.hasOwnProperty.call(state.required, br.id) ? !!state.required[br.id] : !!br.required);
  const lockByBreak = new Map();
  state.locks.forEach(lid => bs.forEach(br => { const o = br.options.find(x => x.id === lid); if (o) lockByBreak.set(br.id, o); }));
  const order = bs.map((br, i) => ({ br, i })).sort((a, b) => a.br.cue - b.br.cue || BS.cmpOptionId(a.br.id, b.br.id));
  let best = null;
  function rec(oi, mask, lastEnd, picks, score) {
    if (oi === order.length) {
      for (let k = 0; k < order.length; k++) {
        const origI = order[k].i;
        if ((effReq[origI] || lockByBreak.has(bs[origI].id)) && !picks.some(p => p.__bi === origI)) return;
      }
      const seq = picks.slice().sort((a, b) => a.start - b.start || BS.cmpOptionId(a.id, b.id)).map(o => o.id);
      if (!best || score > best.score || (score === best.score && BS.lexCompare(seq, best.seq) < 0)) best = { score, seq };
      return;
    }
    const { br, i: origI } = order[oi];
    const locked = lockByBreak.get(br.id);
    const choices = locked ? [locked] : br.options;
    const canSkip = !(effReq[origI] || locked);
    if (canSkip) rec(oi + 1, mask, lastEnd, picks, score);
    choices.forEach(o => {
      let cm = 0; o.clips.forEach(cl => { cm |= 1 << cl[3]; });
      if (cm & mask) return;
      if (lastEnd !== null && o.start < lastEnd) return;
      rec(oi + 1, mask | cm, o.end, picks.concat([Object.assign({ __bi: origI }, o)]), score + o.score);
    });
  }
  rec(0, 0, null, [], 0);
  return best; // null = 无解
}

test('600 组随机计划与暴力枚举的 (分数, 字典序序列) 完全一致', () => {
  const rnd = mulberry(20261204);
  for (let t = 0; t < 600; t++) {
    const { plan, state } = differentialCase(rnd);
    const v = BS.validatePlan(plan);
    assert.strictEqual(v.ok, true, '随机生成计划应合法: ' + v.errors.slice(0, 3).map(e => e.code).join(','));
    const r = BS.solveValidated(v, state);
    const o = oracle(plan, state);
    if (!o) {
      assert.strictEqual(r.status, 'infeasible', 'case ' + t + ' oracle 无解但引擎 ' + r.status);
    } else {
      assert.strictEqual(r.status, 'optimal', 'case ' + t + ' 引擎应最优: ' + (r.diagnosis && r.diagnosis.classification));
      assert.strictEqual(r.score, o.score, 'case ' + t + ' score');
      assert.strictEqual(BS.lexCompare(r.sequence, o.seq), 0, 'case ' + t + ' seq engine=' + JSON.stringify(r.sequence) + ' oracle=' + JSON.stringify(o.seq) + ' state=' + JSON.stringify(state));
    }
  }
});

/* ---------------- 汇总 ---------------- */
const failed = results.filter(r => !r.ok);
console.log('\n========================================');
console.log((results.length - failed.length) + '/' + results.length + ' tests passed');
if (failed.length) {
  console.log('FAILED: ' + failed.map(f => f.name).join('; '));
  process.exitCode = 1;
}
