'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const P = require('../src/planner.js');
const embeddedSample = require('../src/sample-data.js');

const SAMPLE_PATH = path.join(__dirname, '..', 'samples', 'archive-dictionaries.json');
const sampleRaw = JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8'));

function solveSample(opts) {
  const norm = P.normalizeProblem(sampleRaw);
  assert.equal(norm.ok, true, norm.errors.join('; '));
  return P.solve(norm.problem, opts || {});
}

/* ---------------- 样例标准答案（手工核算） ---------------- */

test('内嵌样例副本与 samples/archive-dictionaries.json 深相等', () => {
  assert.deepEqual(embeddedSample, sampleRaw);
});

test('样例默认 limit=2：全局最优为词典 {2,3}，总字节 37', () => {
  const res = solveSample();
  assert.equal(res.ok, true);
  assert.equal(res.consistencyOk, true);
  const plan = res.plan;
  assert.equal(plan.totals.totalBytes, 37);
  assert.deepEqual(plan.selectedIds, [2, 3]);
  assert.equal(plan.totals.pageBytes, 28);   // 13 + 10 + 5
  assert.equal(plan.totals.dictionaryHeaderBytes, 9); // 3 + 6
  assert.equal(plan.selectedDictionaryCount, 2);
  assert.equal(plan.engine.subsetCount, 8); // n=3

  const byId = new Map(plan.pages.map((pg) => [pg.id, pg]));
  assert.deepEqual(
    [byId.get(1).store, byId.get(1).dictionaryId, byId.get(1).bytes],
    ['dictionary', 2, 13]
  ); // P1: D1=12 vs D2=13；但 D1 未入选（cap=2 下全局放弃 D1）
  assert.deepEqual(
    [byId.get(2).store, byId.get(2).dictionaryId, byId.get(2).bytes],
    ['dictionary', 2, 10]
  );
  assert.deepEqual(
    [byId.get(3).store, byId.get(3).dictionaryId, byId.get(3).bytes],
    ['dictionary', 3, 5]
  );
});

test('样例 cap=0 时只能全存原始字节：48', () => {
  const res = solveSample({ cap: 0 });
  assert.equal(res.plan.totals.totalBytes, 48);
  assert.deepEqual(res.plan.selectedIds, []);
  assert.ok(res.plan.pages.every((p) => p.store === 'raw' && p.bytes === p.raw));
});

test('样例 cap=1 时最优为单本词典 #2：38', () => {
  const res = solveSample({ cap: 1 });
  assert.equal(res.plan.totals.totalBytes, 38);
  assert.deepEqual(res.plan.selectedIds, [2]);
});

test('样例 cap=3（放宽上限）最优仍是 {2,3}=37，cap 只是上界', () => {
  const res = solveSample({ cap: 3 });
  assert.equal(res.plan.totals.totalBytes, 37);
  assert.deepEqual(res.plan.selectedIds, [2, 3]);
});

test('样例锁定 #1 且 cap=2：最优 {1,3}=39', () => {
  const res = solveSample({ cap: 2, locked: [1] });
  assert.equal(res.plan.totals.totalBytes, 39);
  assert.deepEqual(res.plan.selectedIds, [1, 3]);
  const byId = new Map(res.plan.pages.map((pg) => [pg.id, pg]));
  assert.equal(byId.get(2).dictionaryId, 3); // D2 未选，P2 用 D3=11
  assert.equal(byId.get(2).bytes, 11);
  assert.equal(res.plan.selectedDictionaries.find((d) => d.id === 1).locked, true);
});

test('样例锁定 #1 且 cap=1：只能 {1}=45', () => {
  const res = solveSample({ cap: 1, locked: [1] });
  assert.equal(res.plan.totals.totalBytes, 45);
  assert.deepEqual(res.plan.selectedIds, [1]);
});

test('锁定 3 本但 cap=2：无解并给出原因', () => {
  const res = solveSample({ cap: 2, locked: [1, 2, 3] });
  assert.equal(res.ok, false);
  assert.equal(res.infeasible, true);
  assert.ok(res.reasons.some((r) => r.includes('锁定 3 本') && r.includes('上限为 2')));
});

test('锁定 #2 但 cap=0：无解，原因含名额不足', () => {
  const res = solveSample({ cap: 0, locked: [2] });
  assert.equal(res.ok, false);
  assert.ok(res.reasons.join('\n').includes('至少需要 1 个名额'));
});

test('同一词典同时锁定与禁用：矛盾无解', () => {
  const res = solveSample({ cap: 3, locked: [2], disabled: [2] });
  assert.equal(res.ok, false);
  assert.ok(res.reasons.some((r) => r.includes('同时被「锁定」和「禁用」')));
});

test('禁用 #2 后 cap=2：最优 {1,3}=39', () => {
  const res = solveSample({ cap: 2, disabled: [2] });
  assert.equal(res.plan.totals.totalBytes, 39);
  assert.deepEqual(res.plan.selectedIds, [1, 3]);
  // 禁用词典的压测值不得出现在归属里
  assert.ok(res.plan.pages.every((p) => p.dictionaryId !== 2));
});

test('禁用 #3 后：最优 {2}=38', () => {
  const res = solveSample({ cap: 2, disabled: [3] });
  assert.equal(res.plan.totals.totalBytes, 38);
  assert.deepEqual(res.plan.selectedIds, [2]);
});

test('锁定但无页使用的词典：头字节照计且在 lockedUnused 中标记', () => {
  // 锁定 #1：P1 会用 #1（12<20），不算 unused。构造一个锁无用词典的场景：
  // 锁定 #3 且 cap=1 => {3}=42；P2/P3 都用 #3，仍被使用。
  // 改为：禁用所有能让页受益的组合不现实；直接用合成数据验证 lockedUnused。
  const raw = {
    limit: 2,
    dictionaries: [
      { id: 1, header: 100 }, // 贵且无优势 -> 锁定后无人使用
      { id: 2, header: 1 }
    ],
    pages: [
      { id: 1, raw: 100, sizes: { 2: 10 } } // 只测了 #2
    ]
  };
  const norm = P.normalizeProblem(raw);
  const res = P.solve(norm.problem, { cap: 2, locked: [1] });
  assert.equal(res.ok, true);
  // 必选 {1}，可加 {2}：{1,2} 总成本 = 100+1+10 = 111；{1} = 100+100(raw) = 200
  assert.equal(res.plan.totals.totalBytes, 111);
  assert.deepEqual(res.plan.selectedIds, [1, 2]);
  assert.deepEqual(res.plan.lockedUnusedDictionaryIds, [1]);
  const d1 = res.plan.selectedDictionaries.find((d) => d.id === 1);
  assert.equal(d1.usedPages, 0);
  assert.equal(d1.locked, true);
});

/* ---------------- 页内决胜规则 ---------------- */

test('页内同价：原始字节优先于词典', () => {
  const page = { id: 1, key: '1', raw: 10, sizes: new Map([['1', 10], ['2', 10]]) };
  const selected = [
    { id: 1, key: '1' }, { id: 2, key: '2' }
  ];
  const a = P.assignPage(page, selected);
  assert.equal(a.mode, 'raw');
  assert.equal(a.dictId, null);
  assert.equal(a.cost, 10);
  assert.ok(a.candidates.find((c) => c.store === 'raw').chosen);
});

test('词典之间同价：取编号更小者（与到达顺序无关，顺序按升序传入）', () => {
  const page = { id: 1, key: '1', raw: 100, sizes: new Map([['5', 7], ['2', 7], ['9', 7]]) };
  const selected = [
    { id: 2, key: '2' }, { id: 5, key: '5' }, { id: 9, key: '9' }
  ];
  const a = P.assignPage(page, selected);
  assert.equal(a.mode, 'dict');
  assert.equal(a.dictId, 2);
  assert.equal(a.cost, 7);
});

test('已选但该页未测的词典不可用，回退原始', () => {
  const page = { id: 1, key: '1', raw: 40, sizes: new Map([['2', 30]]) };
  const a = P.assignPage(page, [{ id: 1, key: '1' }, { id: 2, key: '2' }]);
  assert.equal(a.dictId, 2);
  const a2 = P.assignPage(page, [{ id: 1, key: '1' }]);
  assert.equal(a2.mode, 'raw');
});

/* ---------------- 全局平手决胜 ---------------- */

test('平手先取词典少的：等总字节时单本胜两本', () => {
  // {1} 与 {1,2} 总成本相同：D2 头 0 且不改变任何页成本
  const raw = {
    limit: 3,
    dictionaries: [
      { id: 1, header: 0 },
      { id: 2, header: 0 }
    ],
    pages: [
      { id: 1, raw: 10, sizes: { 1: 5 } }
      // P1 只用 D1；D2 未被任何页测试
    ]
  };
  const norm = P.normalizeProblem(raw);
  const res = P.solve(norm.problem, {});
  assert.equal(res.plan.totals.totalBytes, 5); // 页 5 + 头 0
  assert.deepEqual(res.plan.selectedIds, [1]); // 词典数 1 胜过 2
});

test('同词典数同总价：升序编号逐项字典序取小', () => {
  // 两个候选 {1,4} 与 {2,3} 同价同基数，应取 {1,4}（首项 1<2）
  // 构造：让 {1,4} 与 {2,3} 的页成本+头成本相等且为全局最优
  const raw = {
    limit: 4,
    dictionaries: [
      { id: 1, header: 0 }, { id: 2, header: 0 },
      { id: 3, header: 0 }, { id: 4, header: 0 }
    ],
    pages: [
      // P1 在 D1/D2 上同价 10；P2 在 D3/D4 上同价 10
      { id: 1, raw: 100, sizes: { 1: 10, 2: 10 } },
      { id: 2, raw: 100, sizes: { 3: 10, 4: 10 } }
    ]
  };
  const norm = P.normalizeProblem(raw);
  const res = P.solve(norm.problem, {});
  assert.equal(res.plan.totals.totalBytes, 20);
  // 最小基数是 2（每页至少需要一本）；字典序最小的二元组是 {1,3}？
  // 注意：{1,3} 也能覆盖两页且同为 20，且 [1,3] < [1,4] < [2,3]。
  assert.deepEqual(res.plan.selectedIds, [1, 3]);
});

test('字典序决胜精确夹具：{1,4} 与 {2,3}/{3,4} 同价，按升序编号逐项取 [1,4]', () => {
  // 独立核算的全部子集成本见本测试末尾注释；关键：
  //   {2,3} 掩码 0110=6、{3,4} 掩码 1100=12、{1,4} 掩码 1001=9，三者同为 85 且基数 2；
  //   掩码数值序会先遇到 {2,3}，而规则要求编号升序字典序 => [1,4] < [2,3] < [3,4]。
  const raw = {
    limit: 4,
    dictionaries: [
      { id: 1, header: 0 }, { id: 2, header: 5 },
      { id: 3, header: 4 }, { id: 4, header: 3 }
    ],
    pages: [
      { id: 1, raw: 100, sizes: { 1: 30, 2: 48, 3: 27, 4: 46 } },
      { id: 2, raw: 100, sizes: { 1: 36, 2: 89, 3: 18, 4: 19 } },
      { id: 3, raw: 100, sizes: { 1: 57, 2: 31, 3: 91, 4: 33 } }
    ]
  };
  const norm = P.normalizeProblem(raw);
  const res = P.solve(norm.problem, {});
  assert.equal(res.plan.totals.totalBytes, 85);
  assert.deepEqual(res.plan.selectedIds, [1, 4]);
});

test('lexMaskLess 比较器本身符合「升序编号逐项」语义', () => {
  assert.equal(P.lexMaskLess(0b1001, 0b0110, 4), true);  // {1,4} < {2,3}
  assert.equal(P.lexMaskLess(0b0110, 0b1001, 4), false);
  assert.equal(P.lexMaskLess(0b1001, 0b1100, 4), true);  // {1,4} < {3,4}
  assert.equal(P.lexMaskLess(0b0101, 0b1010, 4), true);  // {1,3} < {2,4}
  assert.equal(P.lexMaskLess(0b1001, 0b1001, 4), false); // 相等
});

/* ---------------- 与暴力枚举的随机差分 ---------------- */

function randInt(rnd, lo, hi) { return lo + Math.floor(rnd() * (hi - lo + 1)); }

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 测试自带的独立暴力参考：不调用 planner 的任何枚举/比较逻辑，
 * 直接按题意逐页 min，并显式按 (总价, 词典数, 升序编号数组字典序) 决胜。
 * 控制条件通过规范化后的 problem 与 opts 重新解析掩码。
 */
function independentBrute(input, opts) {
  const norm = P.normalizeProblem(input);
  if (!norm.ok) return { normalizeError: norm.errors };
  const problem = norm.problem;
  const ctx = P.resolveControls(problem, opts); // 仅复用控制解析（原因/掩码），枚举与比价独立
  if (ctx.reasons.length) return { infeasible: true, reasons: ctx.reasons };

  const ds = problem.dictionaries;
  const ps = problem.pages;
  const n = ds.length;
  let best = null;

  const lexIdsLess = (a, b) => {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const c = P.compareId(a[i], b[i]);
      if (c !== 0) return c < 0;
    }
    return a.length < b.length;
  };

  for (let mask = 0; mask < (1 << n); mask++) {
    if ((mask & ctx.lockedMask) !== ctx.lockedMask) continue;
    if (mask & ctx.disabledMask) continue;
    const cnt = mask.toString(2).replaceAll('0', '').length;
    if (cnt > ctx.cap) continue;

    const selected = [];
    let total = 0;
    for (let i = 0; i < n; i++) {
      if (mask & (1 << i)) { selected.push(ds[i]); total += ds[i].header; }
    }
    for (const p of ps) {
      let pageCost = p.raw;
      for (const d of selected) {
        const v = p.sizes.get(d.key);
        if (v !== undefined && v < pageCost) pageCost = v;
      }
      total += pageCost;
    }
    const ids = selected.map((d) => d.id);
    const cand = { total, count: cnt, ids };
    if (!best || total < best.total ||
      (total === best.total && (cnt < best.count || (cnt === best.count && lexIdsLess(ids, best.ids))))) {
      best = cand;
    }
  }
  return { feasible: true, best };
}

test('240 个随机小模型：快速求解与全量暴力枚举在总价/入选集上完全一致', () => {
  const rnd = mulberry32(20261205);
  for (let tc = 0; tc < 240; tc++) {
    const nd = randInt(rnd, 0, 8);
    const np = randInt(rnd, 0, 22);
    const dictionaries = [];
    // 故意乱序给出 id，验证内部按编号排序
    const ids = [];
    for (let i = 1; i <= nd; i++) ids.push(i);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    for (const id of ids) dictionaries.push({ id, header: randInt(rnd, 0, 30) });

    const pages = [];
    for (let p = 1; p <= np; p++) {
      const raw = randInt(rnd, 1, 60);
      const sizes = {};
      for (const d of dictionaries) {
        if (rnd() < 0.7) sizes[String(d.id)] = randInt(rnd, 1, raw + randInt(rnd, 0, 20));
      }
      pages.push({ id: p, raw, sizes });
    }
    const input = { limit: randInt(rnd, 0, nd + 1), dictionaries, pages };
    const norm = P.normalizeProblem(input);
    assert.equal(norm.ok, true, `case ${tc} normalize: ${norm.errors.join(';')}`);

    // 随机控制条件
    const opts = {};
    if (rnd() < 0.5) opts.cap = randInt(rnd, 0, nd + 1);
    const allIds = dictionaries.map((d) => d.id);
    if (rnd() < 0.5 && allIds.length) {
      opts.locked = [allIds[Math.floor(rnd() * allIds.length)]];
      if (rnd() < 0.3 && allIds.length > 1) opts.locked.push(allIds[Math.floor(rnd() * allIds.length)]);
    }
    if (rnd() < 0.4 && allIds.length) {
      opts.disabled = [allIds[Math.floor(rnd() * allIds.length)]];
    }

    const fast = P.solve(norm.problem, opts);
    const oracle = independentBrute(input, opts);

    if (oracle.infeasible) {
      assert.equal(fast.ok, false, `case ${tc}: 应无解`);
      assert.deepEqual(fast.reasons.sort(), oracle.reasons.sort());
      continue;
    }
    assert.equal(oracle.feasible, true, `case ${tc} oracle 异常`);
    assert.equal(fast.ok, true, `case ${tc} fast solve: ${fast.reasons && fast.reasons.join(';')}`);
    assert.equal(fast.plan.totals.totalBytes, oracle.best.total,
      `case ${tc} total mismatch fast=${fast.plan.totals.totalBytes} brute=${oracle.best.total} opts=${JSON.stringify(opts)} input=${JSON.stringify(input)}`);
    assert.deepEqual(fast.plan.selectedIds, oracle.best.ids,
      `case ${tc} selected mismatch fast=${JSON.stringify(fast.plan.selectedIds)} brute=${JSON.stringify(oracle.best.ids)} opts=${JSON.stringify(opts)}`);
    assert.equal(fast.consistencyOk, true, `case ${tc} 公式总价与逐页重算不一致`);

    // 导出的每页字节合计 + 头 = 总价
    const sumPages = fast.plan.pages.reduce((s, p) => s + p.bytes, 0);
    assert.equal(sumPages + fast.plan.totals.dictionaryHeaderBytes, fast.plan.totals.totalBytes);
  }
});

/* ---------------- 输入校验 ---------------- */

test('超过 18 本词典或 5 万页：规范化报错', () => {
  const tooManyDicts = {
    dictionaries: Array.from({ length: 19 }, (_, i) => ({ id: i + 1, header: 1 })),
    pages: []
  };
  assert.equal(P.normalizeProblem(tooManyDicts).ok, false);

  const tooManyPages = {
    dictionaries: [{ id: 1, header: 1 }],
    pages: Array.from({ length: 50001 }, (_, i) => ({ id: i + 1, raw: 10 }))
  };
  const r = P.normalizeProblem(tooManyPages);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('50000')));
});

test('非法字段给出可读错误而不是抛异常', () => {
  assert.equal(P.normalizeProblem(null).ok, false);
  assert.equal(P.normalizeProblem({}).ok, false);
  const bad = P.normalizeProblem({
    dictionaries: [{ id: 1, header: -3 }, { id: 2 }],
    pages: [{ id: 1, raw: '二十', sizes: { 9: 'x' } }]
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length >= 3);
});

test('sizes 引用未知词典只告警不阻断', () => {
  const r = P.normalizeProblem({
    dictionaries: [{ id: 1, header: 1 }],
    pages: [{ id: 1, raw: 10, sizes: { 99: 3 } }]
  });
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => w.includes('不存在的词典 #99')));
  const res = P.solve(r.problem, {});
  assert.equal(res.plan.totals.totalBytes, 10); // 未知值忽略 => 全原始
});

/* ---------------- 满额性能（8 秒预算） ---------------- */

test('满额 18 词典 × 50000 页：求解远低于 8000ms 且结果自洽', { timeout: 30000 }, () => {
  const data = P.generateStressDataset({ seed: 42 });
  assert.equal(data.dictionaries.length, 18);
  assert.equal(data.pages.length, 50000);

  const norm = P.normalizeProblem(data);
  assert.equal(norm.ok, true, norm.errors.join('; '));

  const t0 = process.hrtime.bigint();
  const res = P.solve(norm.problem, { cap: 18 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;

  assert.equal(res.ok, true);
  assert.equal(res.plan.pages.length, 50000);
  assert.equal(res.consistencyOk, true);
  const sumPages = res.plan.pages.reduce((s, p) => s + p.bytes, 0);
  assert.equal(sumPages + res.plan.totals.dictionaryHeaderBytes, res.plan.totals.totalBytes);
  assert.ok(ms < P.BUDGET_MS, `满额求解耗时 ${ms.toFixed(1)}ms 超过 8000ms 预算`);
  console.log(`  [perf] 满额求解 cap=18 耗时 ${ms.toFixed(1)} ms；选中 ${res.plan.selectedDictionaryCount}/18 本；总字节 ${res.plan.totals.totalBytes}`);

  // cap=6 再跑一次（约束更紧、决胜分支相同）
  const t1 = process.hrtime.bigint();
  const res6 = P.solve(norm.problem, { cap: 6 });
  const ms6 = Number(process.hrtime.bigint() - t1) / 1e6;
  assert.equal(res6.ok, true);
  assert.ok(res6.plan.selectedDictionaryCount <= 6);
  assert.ok(ms6 < P.BUDGET_MS);
  console.log(`  [perf] 满额求解 cap=6 耗时 ${ms6.toFixed(1)} ms；选中 ${res6.plan.selectedDictionaryCount} 本`);
});
