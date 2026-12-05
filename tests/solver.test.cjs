#!/usr/bin/env node
/*
 * parade-slot-stagger 求解器零依赖测试。
 * 运行：node tests/solver.test.cjs   （或 npm test）
 *
 * 正确性核心：用一份【独立编写】的暴力枚举预言机（直接逐窗几何判定，
 * 不使用 solver 的冲突表 / 搜索代码）在数千组随机小例上比对：
 *   - 是否有解；
 *   - 最优总代价；
 *   - 同费字典序最小延迟序列（按队 id 升序）。
 * 另含 samples/parade-slots.json 黄金值、半开区间相接、停用窗、
 * 用户禁用、平局字典序、12 队 × 8 候选压力与导出冒烟。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const S = require('../js/solver.js');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.error('  ✗ ' + name);
    console.error('    ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
assert.strictEqual = function (a, b, msg) {
  if (a !== b) {
    throw new Error((msg || 'strictEqual failed') + '\n  expected: ' + JSON.stringify(b) + '\n  actual:   ' + JSON.stringify(a));
  }
};
assert.deepEqual = deepEqual;
function deepEqual(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error((msg || 'deepEqual failed') + '\n  expected: ' + JSON.stringify(b) + '\n  actual:   ' + JSON.stringify(a));
  }
}

// 确定性随机
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randInt(rnd, lo, hi) { return lo + Math.floor(rnd() * (hi - lo + 1)); }
function shuffle(rnd, arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// --------------------------------------------------------------- 黄金样例

const samplePath = path.join(__dirname, '..', 'samples', 'parade-slots.json');
const sampleRaw = JSON.parse(fs.readFileSync(samplePath, 'utf8'));

test('样例 normalize 通过且保持 3 队 / 3 通道相关数据', () => {
  const norm = S.normalize(sampleRaw);
  assert(norm.ok, 'normalize errors: ' + JSON.stringify(norm.errors));
  deepEqual(norm.config.teams.map(t => t.id), [1, 2, 3]);
  deepEqual(norm.config.teams.map(t => t.offsets), [[0, 2, 3], [0, 2], [0, 1]]);
  deepEqual(norm.config.zoneNames, ['gate', 'ramp']);
});

test('样例黄金解：代价 3，延迟序列 [2,0,1]（id 升序）', () => {
  const norm = S.normalize(sampleRaw);
  const res = S.solve(norm.config, {});
  assert(res.feasible, '应存在可行解: ' + JSON.stringify(res.diagnostics));
  assert.strictEqual(res.cost, 3, 'cost 应为 3，实际 ' + res.cost);
  deepEqual(res.sequence.map(s => s.offset), [2, 0, 1]);
  deepEqual(res.sequence.map(s => s.cost), [2, 0, 1]); // 1*2, 2*0, 1*1
  assert(res.check.valid, '独立校验必须通过: ' + JSON.stringify(res.check.violations));
});

test('样例手工核算：T3 的 d=0 撞 ramp 停用 [1,2) 被排除，d=1 邻接可行', () => {
  const norm = S.normalize(sampleRaw);
  const insp = S.inspectCandidates(norm.config);
  const t3 = insp[2];
  const d0 = t3.find(c => c.offset === 0);
  const d1 = t3.find(c => c.offset === 1);
  assert(d0.closedOk === false && d0.closedHits.length === 1, 'd=0 应撞停用窗');
  assert(d1.closedOk === true, 'd=1 与停用窗 [1,2) 首尾相接应合法');
});

test('禁用样例队1的延迟 2 后：最优变为代价 4、序列 [3,0,1]', () => {
  const norm = S.normalize(sampleRaw);
  const res = S.solve(norm.config, { disabledKeys: ['1#2'] });
  assert(res.feasible, JSON.stringify(res.diagnostics));
  assert.strictEqual(res.cost, 4, 'cost 应为 4，实际 ' + res.cost);
  deepEqual(res.sequence.map(s => s.offset), [3, 0, 1]);
  assert(res.check.valid);
});

test('禁用样例队3唯一可行延迟 1 后：无解（empty-domain）', () => {
  const norm = S.normalize(sampleRaw);
  const res = S.solve(norm.config, { disabledKeys: ['3#1'] });
  assert(res.feasible === false, '应无解');
  assert.strictEqual(res.reason, 'empty-domain');
  assert(res.diagnostics[0].teamId === 3);
});

// --------------------------------------------------------------- 边界与平局

test('半开区间首尾相接不冲突：[0,1) 与 [1,2) 可选 d=0 同代价 0', () => {
  const raw = {
    teams: [
      { id: 1, weight: 1, offsets: [0, 1], windows: [{ zone: 'gate', from: 0, to: 1 }] },
      { id: 2, weight: 1, offsets: [0, 1], windows: [{ zone: 'gate', from: 1, to: 2 }] }
    ],
    closed: []
  };
  const res = S.solve(S.normalize(raw).config, {});
  assert(res.feasible, JSON.stringify(res.diagnostics));
  assert.strictEqual(res.cost, 0);
  deepEqual(res.sequence.map(s => s.offset), [0, 0]);
});

test('同费平局取 id 序字典序最小：等长同窗两队 => [0,1] 优于 [1,0]', () => {
  const raw = {
    teams: [
      { id: 1, weight: 1, offsets: [0, 1], windows: [{ zone: 'gate', from: 0, to: 1 }] },
      { id: 2, weight: 1, offsets: [0, 1], windows: [{ zone: 'gate', from: 0, to: 1 }] }
    ],
    closed: []
  };
  const res = S.solve(S.normalize(raw).config, {});
  assert(res.feasible);
  assert.strictEqual(res.cost, 1, '两个可行组合代价都为 1');
  deepEqual(res.sequence.map(s => s.offset), [0, 1], '字典序应选 [0,1]');
});

test('权重打破平局：高权重队保持小延迟，廉价队让路', () => {
  const raw = {
    teams: [
      { id: 1, weight: 1, offsets: [0, 1], windows: [{ zone: 'gate', from: 0, to: 2 }] },
      { id: 2, weight: 100, offsets: [0, 1], windows: [{ zone: 'gate', from: 0, to: 1 }] }
    ],
    closed: []
  };
  const res = S.solve(S.normalize(raw).config, {});
  assert(res.feasible);
  // 可行：(0,1) 冲突（T1[0,2)∩T2[1,2)）；(1,0) 邻接可行，代价 1
  deepEqual(res.sequence.map(s => s.offset), [1, 0]);
  assert.strictEqual(res.cost, 1);
});

test('同队同通道重叠窗合并只算一队：不与他队误判', () => {
  const raw = {
    teams: [
      { id: 1, weight: 1, offsets: [0], windows: [
        { zone: 'gate', from: 0, to: 3 },
        { zone: 'gate', from: 1, to: 4 } // 与上窗重叠，合并为 [0,4)
      ] },
      { id: 2, weight: 1, offsets: [0], windows: [{ zone: 'gate', from: 4, to: 5 }] } // [4,5) 与 [0,4) 相接
    ],
    closed: []
  };
  const norm = S.normalize(raw);
  assert(norm.ok);
  const res = S.solve(norm.config, {});
  assert(res.feasible, '相接应合法: ' + JSON.stringify(res.check.violations));
  const row = res.plan.rows.find(r => r.zone === 'gate');
  const b1 = row.bars.find(b => b.id === 1);
  deepEqual(b1.segments, [[0, 4]], '同队重叠窗应合并为 [0,4)');
});

test('全部候选撞停用窗 => empty-domain 无解', () => {
  const raw = {
    teams: [{ id: 1, weight: 2, offsets: [0, 1], windows: [{ zone: 'gate', from: 0, to: 2 }] }],
    closed: [{ zone: 'gate', from: 0, to: 3 }] // 覆盖 d=0 的[0,2) 与 d=1 的[1,3)
  };
  const res = S.solve(S.normalize(raw).config, {});
  assert(res.feasible === false && res.reason === 'empty-domain');
});

test('容量校验：13 队 / 9 候选报错', () => {
  const tooManyTeams = { teams: Array.from({ length: 13 }, (_, i) => ({
    id: i + 1, weight: 1, offsets: [0], windows: [{ zone: 'z', from: 0, to: 1 }]
  })), closed: [] };
  assert(S.normalize(tooManyTeams).ok === false);
  const tooManyOff = { teams: [{ id: 1, weight: 1, offsets: Array.from({ length: 9 }, (_, i) => i), windows: [] }], closed: [] };
  assert(S.normalize(tooManyOff).ok === false);
});

test('乱序输入按 id 排序求解，序列顺序与 id 一致', () => {
  const raw = {
    teams: [
      { id: 30, weight: 1, offsets: [0], windows: [{ zone: 'a', from: 0, to: 1 }] },
      { id: 10, weight: 1, offsets: [0], windows: [{ zone: 'b', from: 0, to: 1 }] },
      { id: 20, weight: 1, offsets: [0], windows: [{ zone: 'c', from: 0, to: 1 }] }
    ],
    closed: []
  };
  const norm = S.normalize(raw);
  deepEqual(norm.config.teams.map(t => t.id), [10, 20, 30]);
  const res = S.solve(norm.config, {});
  deepEqual(res.sequence.map(s => s.id), [10, 20, 30]);
});

// --------------------------------------------------------------- 独立暴力预言机对拍

function oracle(raw, disabledKeys) {
  const disabled = new Set(disabledKeys);
  const teams = raw.teams.slice().sort((a, b) => a.id - b.id);

  function closedHit(t, d) {
    for (const w of t.windows) {
      for (const c of raw.closed || []) {
        if (c.zone !== w.zone) continue;
        const a0 = w.from + d, a1 = w.to + d;
        if (a0 < c.to && c.from < a1) return true;
      }
    }
    return false;
  }
  function pairConflict(t, d, u, e) {
    for (const w of t.windows) {
      for (const v of u.windows) {
        if (w.zone !== v.zone) continue;
        const a0 = w.from + d, a1 = w.to + d;
        const b0 = v.from + e, b1 = v.to + e;
        if (a0 < b1 && b0 < a1) return true;
      }
    }
    return false;
  }

  const domains = teams.map(t => t.offsets.filter(d =>
    !disabled.has(t.id + '#' + d) && !closedHit(t, d)));
  if (domains.some(d => d.length === 0)) return { feasible: false };

  let best = null;
  const choice = new Array(teams.length).fill(0);

  (function rec(i) {
    if (i === teams.length) {
      let cost = 0;
      const seq = [];
      for (let k = 0; k < teams.length; k++) { cost += teams[k].weight * choice[k]; seq.push(choice[k]); }
      if (!best || cost < best.cost || (cost === best.cost && seqLexLess(seq, best.seq))) {
        best = { cost, seq: seq.slice() };
      }
      return;
    }
    for (const d of domains[i]) {
      let ok = true;
      for (let j = 0; j < i; j++) {
        if (pairConflict(teams[i], d, teams[j], choice[j])) { ok = false; break; }
      }
      if (ok) { choice[i] = d; rec(i + 1); }
    }
  })(0);

  return best ? { feasible: true, cost: best.cost, seq: best.seq } : { feasible: false };
}
function seqLexLess(a, b) {
  for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) return a[i] < b[i]; }
  return false;
}

test('随机小例 ×2000：求解器与独立暴力预言机的最优值/字典序完全一致', () => {
  const rnd = mulberry32(20261206);
  const ZONES = ['gate', 'ramp', 'hall', 'plaza'];
  const POOL = [0, 1, 2, 3, 4];
  for (let iter = 0; iter < 2000; iter++) {
    const n = randInt(rnd, 1, 5);
    const zoneCount = randInt(rnd, 1, 3);
    const zones = shuffle(rnd, ZONES).slice(0, zoneCount);
    const teams = [];
    for (let i = 0; i < n; i++) {
      const k = randInt(rnd, 1, 4);
      const offsets = shuffle(rnd, POOL).slice(0, k).sort((a, b) => a - b);
      const wcount = randInt(rnd, 1, 2);
      const windows = [];
      for (let w = 0; w < wcount; w++) {
        const from = randInt(rnd, 0, 5);
        const len = randInt(rnd, 1, 3);
        windows.push({ zone: zones[randInt(rnd, 0, zones.length - 1)], from, to: from + len });
      }
      teams.push({ id: i + 1, weight: randInt(rnd, 1, 3), offsets, windows });
    }
    // 打乱队序，考验 normalize 的 id 排序
    const raw = { guide: 'fuzz', teams: shuffle(rnd, teams), closed: [] };
    const closedCount = randInt(rnd, 0, 2);
    for (let c = 0; c < closedCount; c++) {
      const from = randInt(rnd, 0, 6);
      raw.closed.push({ zone: zones[randInt(rnd, 0, zones.length - 1)], from, to: from + randInt(rnd, 1, 2) });
    }
    // 随机禁用候选
    const disabledKeys = [];
    teams.forEach(t => t.offsets.forEach(d => {
      if (rnd() < 0.22) disabledKeys.push(t.id + '#' + d);
    }));

    const norm = S.normalize(raw);
    assert(norm.ok, 'fuzz#' + iter + ' normalize failed: ' + JSON.stringify(norm.errors) + ' raw=' + JSON.stringify(raw));
    const res = S.solve(norm.config, { disabledKeys });
    const ora = oracle(raw, disabledKeys);

    if (ora.feasible !== res.feasible) {
      throw new Error('fuzz#' + iter + ' feasible mismatch: solver=' + res.feasible + ' oracle=' + ora.feasible +
        '\nraw=' + JSON.stringify(raw) + '\ndisabled=' + JSON.stringify(disabledKeys) +
        '\nsolverReason=' + res.reason);
    }
    if (res.feasible) {
      assert.strictEqual(res.cost, ora.cost,
        'fuzz#' + iter + ' cost mismatch solver=' + res.cost + ' oracle=' + ora.cost +
        '\nraw=' + JSON.stringify(raw) + '\ndisabled=' + JSON.stringify(disabledKeys));
      deepEqual(res.sequence.map(s => s.offset), ora.seq,
        'fuzz#' + iter + ' lex seq mismatch\nraw=' + JSON.stringify(raw) + '\ndisabled=' + JSON.stringify(disabledKeys));
      assert(res.check.valid, 'fuzz#' + iter + ' solver result failed independent check: ' + JSON.stringify(res.check.violations));
      // 解中每个延迟必须在启用域内
      res.sequence.forEach((s, ti) => {
        const key = S.teamCandidateKey(s.id, s.offset);
        assert(disabledKeys.indexOf(key) === -1, 'fuzz#' + iter + ' 选了被禁用候选 ' + key);
      });
    }
  }
});

// --------------------------------------------------------------- 规模与性能

test('规模压力：12 队 × 8 候选全共用单一通道且等窗 => 正确判无解且快速', () => {
  const teams = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, weight: ((i * 7) % 9) + 1,
    offsets: [0, 1, 2, 3, 4, 5, 6, 7],
    windows: [{ zone: 'gate', from: 0, to: 1 }]
  }));
  const raw = { teams, closed: [] };
  const res = S.solve(S.normalize(raw).config, {});
  assert(res.feasible === false, '12 队抢 8 个互斥延迟应无解');
  assert(res.reason === 'no-assignment');
  assert(res.stats.ms < 2000, '搜索耗时 ' + res.stats.ms + 'ms 超预算');
  console.log('    [stress-unsat] nodes=' + res.stats.nodes + ' ms=' + res.stats.ms.toFixed(2));
});

test('规模对拍：12 队 × 8 候选、4 通道各 3 队 => 与按通道独立暴力的最优/字典序一致', () => {
  const rnd = mulberry32(2026120601);
  const ZONES = ['gate', 'ramp', 'hall', 'plaza'];
  const teams = [];
  for (let i = 0; i < 12; i++) {
    const zone = ZONES[i % ZONES.length];
    const from = randInt(rnd, 0, 4);
    const len = randInt(rnd, 1, 3);
    teams.push({
      id: i + 1,
      weight: randInt(rnd, 1, 9),
      offsets: [0, 1, 2, 3, 4, 5, 6, 7],
      windows: [{ zone, from, to: from + len }]
    });
  }
  const closed = [];
  ZONES.forEach((z, zi) => {
    if (rnd() < 0.6) {
      const from = randInt(rnd, 0, 5);
      closed.push({ zone: z, from, to: from + randInt(rnd, 1, 2) });
    }
  });
  const raw = { teams: shuffle(rnd, teams), closed };
  const norm = S.normalize(raw);
  assert(norm.ok, JSON.stringify(norm.errors));
  const res = S.solve(norm.config, {});
  assert(res.feasible, '规模例应有解: ' + res.reason);
  assert(res.check.valid, JSON.stringify(res.check.violations).slice(0, 400));
  assert(res.stats.ms < 2000, '搜索耗时 ' + res.stats.ms + 'ms 超预算');

  // 独立预言机：通道互不共享 => 按 zone 分组，每组 3 队枚举 8^3=512 种，
  // 组内按 (代价, 组内 id 序字典序) 取最优；全局最优序列由各组最优拼出。
  function ov(a, b) { return a[0] < b[1] && b[0] < a[1]; }
  const expected = new Map(); // teamId -> offset
  let expectedCost = 0;
  ZONES.forEach(z => {
    const group = teams.filter(t => t.windows[0].zone === z).sort((a, b) => a.id - b.id);
    const closedZ = closed.filter(c => c.zone === z);
    const domains = group.map(t => t.offsets.filter(d =>
      !t.windows.some(w => closedZ.some(c => ov([w.from + d, w.to + d], [c.from, c.to])))));
    if (domains.some(d => d.length === 0)) return; // 该通道无解则全局应无解（本例不会）
    let best = null;
    const pick = [];
    (function rec(i) {
      if (i === group.length) {
        let cost = 0; const seq = [];
        for (let k = 0; k < group.length; k++) { cost += group[k].weight * pick[k]; seq.push(pick[k]); }
        if (!best || cost < best.cost || (cost === best.cost && seqLexLess(seq, best.seq))) best = { cost, seq: seq.slice() };
        return;
      }
      for (const d of domains[i]) {
        let ok = true;
        for (let j = 0; j < i; j++) {
          const ti = group[i], tj = group[j];
          for (const w of ti.windows) for (const v of tj.windows) {
            if (w.zone === v.zone && ov([w.from + d, w.to + d], [v.from + pick[j], v.to + pick[j]])) { ok = false; }
          }
        }
        if (ok) { pick[i] = d; rec(i + 1); }
      }
    })(0);
    assert(best, '通道 ' + z + ' 暴力枚举应找到解');
    expectedCost += best.cost;
    group.forEach((t, k) => expected.set(t.id, best.seq[k]));
  });
  assert.strictEqual(res.cost, expectedCost, '规模对拍代价不一致');
  deepEqual(res.sequence.map(s => s.offset), teams.slice().sort((a, b) => a.id - b.id).map(t => expected.get(t.id)),
    '规模对拍字典序序列不一致');
  console.log('    [scale-12x8] cost=' + res.cost + ' nodes=' + res.stats.nodes +
    ' prunes=' + res.stats.prunes + ' ms=' + res.stats.ms.toFixed(2));
});

test('规模压力：seed=777 密集多窗随机例被正确判无解且快速（独立 MRV 已核实）', () => {
  const rnd = mulberry32(777);
  const teams = Array.from({ length: 12 }, (_, i) => {
    const from = randInt(rnd, 0, 3);
    const len = randInt(rnd, 1, 4);
    const windows = [{ zone: 'gate', from, to: from + len }];
    if (i % 3 === 0) windows.push({ zone: 'ramp', from: randInt(rnd, 0, 3), to: randInt(rnd, 4, 7) });
    return { id: i + 1, weight: randInt(rnd, 1, 9), offsets: [0, 1, 2, 3, 4, 5, 6, 7], windows };
  });
  const raw = { teams, closed: [{ zone: 'ramp', from: 2, to: 3 }] };
  const res = S.solve(S.normalize(raw).config, {});
  assert(res.feasible === false, '该过约束例应判无解');
  assert(res.reason === 'no-assignment');
  assert(res.stats.ms < 2000, '搜索耗时 ' + res.stats.ms + 'ms 超预算');
  console.log('    [stress-dense-unsat] nodes=' + res.stats.nodes + ' ms=' + res.stats.ms.toFixed(2));
});

test('规模压力：12 队通道互不相交 => 全部 d=0，瞬时最优', () => {
  const teams = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, weight: (i % 5) + 1, offsets: [0, 1, 2, 3, 4, 5, 6, 7],
    windows: [{ zone: 'zone-' + i, from: 0, to: 2 }]
  }));
  const res = S.solve(S.normalize({ teams, closed: [] }).config, {});
  assert(res.feasible);
  assert.strictEqual(res.cost, 0);
  deepEqual(res.sequence.map(s => s.offset), new Array(12).fill(0));
  assert(res.stats.ms < 500);
});

// --------------------------------------------------------------- 导出冒烟

test('导出 JSON 与 Markdown 报告包含黄金解且结构完整', () => {
  const norm = S.normalize(sampleRaw);
  const res = S.solve(norm.config, {});
  const payload = S.exportSolutionJson(norm.config, res, { disabledKeys: [] });
  assert.strictEqual(payload.status, 'optimal-solution');
  assert.strictEqual(payload.objective.totalCost, 3);
  deepEqual(payload.solution.delaySequenceByTeamId, [2, 0, 1]);
  assert(Array.isArray(payload.solution.channelOccupancy) && payload.solution.channelOccupancy.length === 2);
  const md = S.buildMarkdownReport(norm.config, res, {});
  assert(md.indexOf('最小总代价 = 3') !== -1, '报告应含代价 3');
  assert(md.indexOf('[2, 0, 1]') !== -1, '报告应含序列');
  const badNorm = S.normalize({
    teams: [{ id: 1, weight: 1, offsets: [0], windows: [{ zone: 'g', from: 0, to: 1 }] }],
    closed: [{ zone: 'g', from: 0, to: 1 }]
  });
  const badRes = S.solve(badNorm.config, {});
  const badJson = S.exportSolutionJson(badNorm.config, badRes, {});
  assert.strictEqual(badJson.status, 'infeasible');
  const badMd = S.buildMarkdownReport(badNorm.config, badRes, {});
  assert(badMd.indexOf('无解') !== -1);
});

// --------------------------------------------------------------- 汇总

console.log('\n========================================');
console.log('通过 ' + passed + ' / ' + (passed + failed) + ' 项');
if (failed > 0) {
  console.error('失败 ' + failed + ' 项：');
  failures.forEach(f => console.error(' - ' + f.name));
  process.exit(1);
}
console.log('全部测试通过 ✅');
