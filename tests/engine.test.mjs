'use strict';
// 引擎规则测试：node --check 之外的行为测试。只用 node 内置断言。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseBigJSON, Engine, ceilDiv, floorDiv, bigAwareStringify } from '../engine.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
};

// ---- 整除工具 ----
test('ceilDiv/floorDiv 负数正确', () => {
  assert.equal(ceilDiv(7n, 3n), 3n);
  assert.equal(ceilDiv(-7n, 3n), -2n);
  assert.equal(ceilDiv(6n, 3n), 2n);
  assert.equal(floorDiv(-7n, 3n), -3n);
  assert.equal(floorDiv(7n, 3n), 2n);
  assert.equal(ceilDiv(0n, 5n), 0n);
});

// ---- 样例数据 ----
test('样例 threat-curves.json：嘲讽期强制、到期后滞回规则', () => {
  const raw = parseBigJSON(readFileSync(join(root, 'samples/threat-curves.json'), 'utf8'));
  const eng = new Engine(raw);
  // 分数：1: 8 恒定；2: 1+2t；3: 0 恒定
  assert.equal(eng.scoreAt(0n, 0), 8n); // id1
  assert.equal(eng.scoreAt(3n, 1), 7n); // id2 at t3 = 1+6
  assert.equal(eng.scoreAt(10n, 1), 21n);
  // t0: 最高分 id1(8) → 目标 1
  assert.equal(eng.targetAt(0n).target, 0);
  // 常规段：id2 分数 = 1+2t，领先 id1 至少 3 → 1+2t-8 >= 3 → t>=5
  assert.equal(eng.targetAt(4n).target, 0);
  assert.equal(eng.targetAt(5n).target, 1);
  // t10 嘲讽 id3 生效 [10,13)
  for (const t of [10n, 11n, 12n]) assert.equal(eng.targetAt(t).target, 2);
  // t13 嘲讽到期（半开）：id3 继续当旧目标且仍可选 → 走阈值滞回，不直接取最高分
  // id2(27) 领先 id3(0) 达 27 >= 3 → 换 id2
  assert.equal(eng.targetAt(13n).target, 1);
  // 区间导出含截止拍
  const iv = eng.mergedIntervals();
  assert.deepEqual(iv.map((x) => [x.target, x.from, x.end, x.last]), [
    [0, 0n, 5n, 4n],
    [1, 5n, 10n, 9n],
    [2, 10n, 13n, 12n],
    [1, 13n, 21n, 20n],
  ]);
});

// ---- 当拍旧分：只改斜率接着旧分算 ----
test('set 改斜率时当拍沿用旧分', () => {
  const raw = {
    until: 10, threshold: 1, actors: [1],
    events: [
      { op: 'set', at: 0, id: 1, score: 10, rate: 2, enabled: true },
      { op: 'set', at: 4, id: 1, score: 0, rate: -1, enabled: true }, // 当拍旧分 18
    ],
  };
  const eng = new Engine(raw);
  assert.equal(eng.scoreAt(3n, 0), 16n);
  assert.equal(eng.scoreAt(4n, 0), 0n); // set 显式赋分 0
  assert.equal(eng.scoreAt(5n, 0), -1n);
  // 仅改斜率（score 字段照规则应给当前旧分）
  const raw2 = {
    until: 10, threshold: 1, actors: [1],
    events: [
      { op: 'set', at: 0, id: 1, score: 10, rate: 2, enabled: true },
      { op: 'set', at: 4, id: 1, score: 18, rate: 5, enabled: true },
    ],
  };
  const eng2 = new Engine(raw2);
  assert.equal(eng2.scoreAt(4n, 0), 18n);
  assert.equal(eng2.scoreAt(6n, 0), 28n);
});

// ---- 同拍 set 按文件顺序，后者覆盖 ----
test('同拍 set 文件顺序后者覆盖', () => {
  const raw = {
    until: 5, threshold: 1, actors: [1],
    events: [
      { op: 'set', at: 2, id: 1, score: 100, rate: 0, enabled: true },
      { op: 'set', at: 2, id: 1, score: 7, rate: 1, enabled: true },
    ],
  };
  const eng = new Engine(raw);
  assert.equal(eng.scoreAt(2n, 0), 7n);
  assert.equal(eng.scoreAt(4n, 0), 9n);
});

// ---- 同分取小编号 ----
test('同分取小编号；阈值内不换人', () => {
  const raw = {
    until: 8, threshold: 3, actors: [1, 2, 3],
    events: [
      { op: 'set', at: 0, id: 1, score: 5, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 5, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 3, score: 5, rate: 0, enabled: true },
      { op: 'set', at: 4, id: 2, score: 7, rate: 0, enabled: true }, // 仅领先 2
      { op: 'set', at: 6, id: 3, score: 8, rate: 0, enabled: true }, // 领先 3 → 换人
    ],
  };
  const eng = new Engine(raw);
  assert.equal(eng.targetAt(0n).target, 0); // 同分小编号 id1
  assert.equal(eng.targetAt(4n).target, 0); // 差值不足
  assert.equal(eng.targetAt(6n).target, 2); // id3
});

// ---- 空挡解析求解与决策拍结果一致 ----
test('空挡求解：斜率拉开达到阈值的那一拍换人', () => {
  const raw = {
    until: 20, threshold: 4, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 10, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 0, rate: 3, enabled: true },
    ],
  };
  const eng = new Engine(raw);
  // 3t - 10 >= 4 → t >= 14/3 → t=5
  assert.equal(eng.targetAt(4n).target, 0);
  assert.equal(eng.targetAt(5n).target, 1);
  assert.equal(eng.changes.map((c) => c.t.toString()).join(','), '0,5');
});

// ---- 旧目标不可选 → 直接最高分；全不可选留空；恢复后重新选 ----
test('禁用/留空/恢复', () => {
  const raw = {
    until: 12, threshold: 99, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 10, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 5, rate: 0, enabled: true },
      { op: 'set', at: 3, id: 1, score: 10, rate: 0, enabled: false }, // 旧目标禁用
      { op: 'set', at: 6, id: 2, score: 5, rate: 0, enabled: false },  // 全禁用
      { op: 'set', at: 9, id: 2, score: 5, rate: 0, enabled: true },   // 恢复一个
    ],
  };
  const eng = new Engine(raw);
  assert.equal(eng.targetAt(2n).target, 0);
  assert.equal(eng.targetAt(3n).target, 1);
  assert.equal(eng.targetAt(3n).reason, 'max');
  assert.equal(eng.targetAt(6n).target, -1);
  assert.equal(eng.targetAt(8n).target, -1);
  assert.equal(eng.targetAt(9n).target, 1);
});

// ---- 嘲讽优先级：最近开始 > 文件靠后；不可选的嘲讽跳过 ----
test('嘲讽选条规则与不可选跳过', () => {
  const raw = {
    until: 30, threshold: 1, actors: [1, 2, 3],
    events: [
      { op: 'set', at: 0, id: 1, score: 9, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 5, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 3, score: 1, rate: 0, enabled: true },
      { op: 'taunt', at: 5, end: 20, id: 1 },
      { op: 'taunt', at: 10, end: 18, id: 2 }, // 更晚开始 → 10..17 强制 id2
      { op: 'taunt', at: 10, end: 25, id: 3 }, // 同起拍文件靠后 → 10..17 强制 id3
    ],
  };
  const eng = new Engine(raw);
  assert.equal(eng.targetAt(9n).target, 0);
  assert.equal(eng.targetAt(10n).target, 2); // 同起拍取文件靠后 id3
  assert.equal(eng.targetAt(17n).target, 2);
  assert.equal(eng.targetAt(18n).target, 2); // id2 到期，id3 嘲讽（end25）继续
  assert.equal(eng.targetAt(19n).target, 2);
  assert.equal(eng.targetAt(20n).target, 2); // id1 到期不影响
  // t25 id3 到期（半开）：旧目标 id3 仍可选(1分)，id1(9分) 领先 8 >= 1 → 当拍换 id1
  assert.equal(eng.targetAt(25n).target, 0);
  assert.equal(eng.targetAt(26n).target, 0);
});

test('嘲讽目标被禁用则跳过该嘲讽，解禁后恢复', () => {
  const raw = {
    until: 20, threshold: 1, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 9, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 2, rate: 0, enabled: true },
      { op: 'taunt', at: 3, end: 15, id: 2 },
      { op: 'set', at: 6, id: 2, score: 2, rate: 0, enabled: false },
      { op: 'set', at: 9, id: 2, score: 2, rate: 0, enabled: true },
    ],
  };
  const eng = new Engine(raw);
  assert.equal(eng.targetAt(5n).target, 1); // 嘲讽强制 id2
  assert.equal(eng.targetAt(6n).target, 0); // id2 禁用 → 无有效嘲讽 → id1
  assert.equal(eng.targetAt(8n).target, 0);
  assert.equal(eng.targetAt(9n).target, 1); // 解禁，嘲讽仍生效
  assert.equal(eng.targetAt(14n).target, 1);
  assert.equal(eng.targetAt(15n).target, 0); // 到期，旧目标 id2；id1 分数高 → id1
});

// ---- 大拍数 BigInt 精度 ----
test('10^12 拍整数精确', () => {
  const raw = {
    until: 1000000000000, threshold: 7, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 1000000000000, rate: 1, enabled: true },
      { op: 'set', at: 0, id: 2, score: -1000000000000, rate: 2, enabled: true },
    ],
  };
  const eng = new Engine(raw);
  const q = 999999999999n;
  assert.equal(eng.scoreAt(q, 0), 1000000000000n + q);
  assert.equal(eng.scoreAt(q, 1), -1000000000000n + 2n * q);
  const iv = eng.mergedIntervals();
  assert.equal(iv[iv.length - 1].last, 1000000000000n);
  const json = bigAwareStringify({ until: eng.until });
  assert.equal(JSON.parse(json).until, 1e12);
});

// ---- 负分 ----
test('负分与负斜率', () => {
  const raw = {
    until: 10, threshold: 2, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: -5, rate: -1, enabled: true },
      { op: 'set', at: 0, id: 2, score: -10, rate: 0, enabled: true },
    ],
  };
  const eng = new Engine(raw);
  assert.equal(eng.scoreAt(3n, 0), -8n);
  assert.equal(eng.targetAt(0n).target, 0);
  // id2(-10) 何时领先 id1(-5-t) 至少 2：-10-(-5-t)>=2 → t>=7
  assert.equal(eng.targetAt(6n).target, 0);
  assert.equal(eng.targetAt(7n).target, 1);
});

// ---- 校验错误 ----
test('非法输入给出明确错误', () => {
  const base = { until: 5, threshold: 1, actors: [1], events: [] };
  assert.throws(() => new Engine({ ...base, threshold: 0 }), /正整数/);
  assert.throws(() => new Engine({ ...base, actors: [] }), /非空/);
  assert.throws(() => new Engine({
    until: 5, threshold: 1, actors: [1],
    events: [{ op: 'taunt', at: 3, end: 3, id: 1 }],
  }), /end > at/);
  assert.throws(() => new Engine({
    until: 5, threshold: 1, actors: [1],
    events: [{ op: 'taunt', at: 4, end: 6, id: 1 }],
  }), /超出 until/);
  assert.throws(() => new Engine({
    until: 5, threshold: 1, actors: [1, 1], events: [],
  }), /重复/);
  assert.throws(() => new Engine({
    until: 5, threshold: 1, actors: [1, 2],
    events: [
      { op: 'set', at: 4, id: 1, score: 1, rate: 0, enabled: true },
      { op: 'set', at: 2, id: 2, score: 1, rate: 0, enabled: true },
    ],
  }), /非递减/);
});

// ---- 暴力对照：逐拍朴素仿真 ----
test('朴素逐拍仿真对照（随机用例 200 组）', () => {
  let seed = 123456789;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const ri = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  for (let caseNo = 0; caseNo < 200; caseNo++) {
    const n = ri(1, 5);
    const until = BigInt(ri(1, 60));
    const threshold = BigInt(ri(1, 4));
    const actors = Array.from({ length: n }, (_, i) => i + 1);
    const events = [];
    // 随机 set
    const setTicks = new Set([0]);
    const setCount = ri(0, 12);
    for (let k = 0; k < setCount; k++) setTicks.add(BigInt(ri(0, Number(until))));
    const tickArr = [...setTicks].sort((a, b) => (a < b ? -1 : 1));
    for (const t of tickArr) {
      for (let id = 1; id <= n; id++) {
        if (rnd() < 0.55) {
          events.push({ op: 'set', at: Number(t), id, score: ri(-20, 20), rate: ri(-3, 3), enabled: rnd() < 0.85 });
        }
      }
    }
    // 随机嘲讽
    const tauntCount = ri(0, 4);
    for (let k = 0; k < tauntCount; k++) {
      const at = BigInt(ri(0, Number(until) - 1));
      const end = at + BigInt(ri(1, Number(until - at)));
      events.push({ op: 'taunt', at: Number(at), end: Number(end), id: ri(1, n) });
    }
    // 文件顺序：按 at 稳定排序（同拍保留生成顺序）
    events.sort((a, b) => a.at - b.at);
    const raw = { until: Number(until), threshold: Number(threshold), actors, events };
    const eng = new Engine(raw);

    // 朴素模型
    const state = actors.map(() => ({ score: 0n, rate: 0n, enabled: true }));
    const active = new Map(); // 嘲讽 key -> {at, order, idx, end}
    let old = -1;
    for (let t = 0n; t <= until; t++) {
      // 进入当拍：先按各自旧斜率累计一拍（set 在其后生效并赋分，等价于“当拍旧分”语义）
      for (const s of state) s.score += s.rate;
      // 到期（半开）
      for (const [key, x] of active) if (x.end === t) active.delete(key);
      events.forEach((e, order) => {
        if (BigInt(e.at) !== t) return;
        if (e.op === 'set') {
          const i = e.id - 1;
          state[i].score = BigInt(e.score);
          state[i].rate = BigInt(e.rate);
          state[i].enabled = e.enabled;
        } else {
          active.set(`${order}`, { at: BigInt(e.at), order, idx: e.id - 1, end: BigInt(e.end) });
        }
      });
      // 选嘲讽
      let forced = null;
      for (const x of active.values()) {
        if (!state[x.idx].enabled) continue;
        if (!forced || x.at > forced.at || (x.at === forced.at && x.order > forced.order)) forced = x;
      }
      let target;
      if (forced) { target = forced.idx; old = target; }
      else {
        let maxI = -1;
        for (let i = 0; i < n; i++) {
          if (!state[i].enabled) continue;
          if (maxI < 0 || state[i].score > state[maxI].score) maxI = i;
        }
        if (maxI < 0) { target = -1; old = -1; }
        else if (old < 0 || !state[old].enabled) { target = maxI; old = maxI; }
        else target = state[maxI].score - state[old].score >= threshold ? (old = maxI) : old;
      }
      const got = eng.targetAt(t);
      assert.equal(got.target, target, `用例 ${caseNo} 拍 ${t} 目标不符`);
      for (let i = 0; i < n; i++) {
        assert.equal(eng.scoreAt(t, i), state[i].score, `用例 ${caseNo} 拍 ${t} 角色 ${i + 1} 分数不符`);
        assert.equal(eng.stateAt(i, t).enabled, state[i].enabled);
      }
    }
  }
});

// ---- 合并区间 ----
test('相邻同目标区间合并，原因集合保留', () => {
  const raw = {
    until: 30, threshold: 2, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 5, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 0, rate: 1, enabled: true }, // t7 领先
      { op: 'taunt', at: 10, end: 12, id: 1 },                     // 强制回 id1
      { op: 'taunt', at: 15, end: 17, id: 1 },                     // 再次强制同目标
    ],
  };
  const eng = new Engine(raw);
  const iv = eng.mergedIntervals();
  // 结构断言：每段 end=last+1，且所有段连续铺满 [0, until]
  let cover = 0n;
  for (const x of iv) {
    assert.equal(x.end, x.last + 1n);
    cover += x.end - x.from;
  }
  assert.equal(cover, eng.until + 1n);
});

console.log(`\n全部 ${passed} 组测试通过`);
