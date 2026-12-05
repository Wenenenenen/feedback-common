/*
 * 独立暴力参考实现 + 随机对拍测试。
 * 参考实现逐拍推进，刻意与 engine.js 采用不同的数据结构与写法。
 * 运行: node tests/test-engine.js
 */
const assert = require('assert');
const Engine = require('../engine.js');

function bruteForceFull(raw) {
  const until = BigInt(raw.until);
  const threshold = BigInt(raw.threshold);
  const ids = raw.actors.map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = ids.length;
  const idx = new Map(ids.map((id, i) => [id, i]));
  const ev = raw.events.map((e, i) => Object.assign({ _i: i }, e));
  const sets = ev.filter((e) => e.op === 'set' && BigInt(e.at) >= 0n && BigInt(e.at) <= until);
  const taunts = ev
    .filter((e) => e.op === 'taunt' && BigInt(e.at) >= 0n && BigInt(e.at) <= until)
    .map((e) => ({ i: e._i, s: idx.get(BigInt(e.id)), at: BigInt(e.at), end: BigInt(e.end) }));

  const score = new Array(n).fill(0n);
  const rate = new Array(n).fill(0n);
  const enabled = new Array(n).fill(true);
  const out = [];
  let oldTarget = -1;
  const cutoff = until + 1n;

  for (let t = 0n; t <= until; t = t + 1n) {
    if (t > 0n) for (let i = 0; i < n; i++) score[i] += rate[i];
    let active = taunts.filter((ta) => ta.at <= t && t < ta.end && t < cutoff);
    for (const e of sets.filter((x) => BigInt(x.at) === t).sort((a, b) => a._i - b._i)) {
      const s = idx.get(BigInt(e.id));
      if (e.score !== undefined) score[s] = BigInt(e.score);
      if (e.rate !== undefined) rate[s] = BigInt(e.rate);
      if (e.enabled !== undefined) enabled[s] = e.enabled !== false;
    }
    active = active.filter((ta) => enabled[ta.s])
      .sort((a, b) => (b.at < a.at ? -1 : b.at > a.at ? 1 : b.i - a.i));

    let target = -1;
    if (active.length) {
      target = active[0].s;
    } else {
      let m = -1;
      for (let i = 0; i < n; i++) {
        if (!enabled[i]) continue;
        if (m === -1 || score[i] > score[m] ||
            (score[i] === score[m] && ids[i] < ids[m])) m = i;
      }
      if (oldTarget === -1 || !enabled[oldTarget]) target = m;
      else if (m === -1) target = -1;
      else if (m === oldTarget || score[m] - score[oldTarget] < threshold) target = oldTarget;
      else target = m;
    }
    out.push({
      beat: t,
      target,
      score: score.slice(),
      rate: rate.slice(),
      enabled: enabled.slice(),
    });
    oldTarget = target;
  }
  return { out, ids, taunts };
}

function engineRun(raw) {
  const model = Engine.parseInput(JSON.stringify(raw));
  const result = Engine.simulate(model);
  return { model, result };
}

function checkAgainstBrute(raw, label) {
  const ref = bruteForceFull(raw);
  const { model, result } = engineRun(raw);
  for (const row of ref.out) {
    const t = row.beat;
    const snap = Engine.snapshot(model, result, t);
    // 目标
    assert.strictEqual(
      snap.target, row.target,
      `${label}: beat ${t} target got ${snap.target} want ${row.target}`
    );
    // 每角色分数/斜率/可选
    for (let s = 0; s < ref.ids.length; s++) {
      const r = snap.rows[s];
      assert.strictEqual(r.score, row.score[s], `${label}: beat ${t} slot ${s} score`);
      assert.strictEqual(r.rate, row.rate[s], `${label}: beat ${t} slot ${s} rate`);
      assert.strictEqual(r.enabled, row.enabled[s], `${label}: beat ${t} slot ${s} enabled`);
    }
    // 嘲讽集合
    const wantActive = ref.taunts
      .filter((ta) => ta.at <= t && t < ta.end && t < BigInt(raw.until) + 1n)
      .map((ta) => ta.s)
      .sort((a, b) => a - b);
    const gotActive = snap.taunts.map((x) => x.slot).sort((a, b) => a - b);
    assert.deepStrictEqual(gotActive, wantActive, `${label}: beat ${t} taunts`);
  }
  // 区间拼接覆盖 [0, until]，半开连续
  let cursor = 0n;
  for (const seg of result.segments) {
    assert.strictEqual(seg.start, cursor, `${label}: segment start continuity`);
    cursor = seg.end;
  }
  assert.strictEqual(cursor, BigInt(raw.until) + 1n, `${label}: last segment end = until+1`);
}

/* ---------- 固定用例：样本 ---------- */
function testSample() {
  const fs = require('fs');
  const path = require('path');
  const raw = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'samples', 'threat-curves.json'), 'utf8')
  );
  checkAgainstBrute(raw, 'sample');
  const { model, result } = engineRun(raw);
  // 手算核对：第5拍漂移切换（1+2·5=11，差3达阈值）、嘲讽强制、到期后的目标语义
  const b = result.segments.map((s) => [s.start, s.target]);
  assert.deepStrictEqual(b.map((x) => [x[0].toString(), x[1]]),
    [['0', 0], ['5', 1], ['10', 2], ['13', 1]], 'sample boundaries');
  // 第4拍差1保持角色1；第5拍差3切角色2；10拍嘲讽强制角色3
  let snap = Engine.snapshot(model, result, 4n);
  assert.strictEqual(snap.target, 0);
  snap = Engine.snapshot(model, result, 5n);
  assert.strictEqual(snap.target, 1);
  snap = Engine.snapshot(model, result, 10n);
  assert.strictEqual(snap.target, 2); // 嘲讽在10拍已生效，强制角色3(slot2)
  snap = Engine.snapshot(model, result, 12n);
  assert.strictEqual(snap.target, 2);
  snap = Engine.snapshot(model, result, 13n);
  assert.strictEqual(snap.target, 1); // 到期后角色3当旧目标，但角色2(27)远超 → 立即切
  snap = Engine.snapshot(model, result, 20n);
  assert.strictEqual(snap.target, 1);
  // 导出
  const expJson = JSON.parse(Engine.buildExport(model, result, true));
  assert.strictEqual(expJson.until, 20);
  assert.strictEqual(expJson.intervals[0].start, 0);
  assert.strictEqual(expJson.intervals[0].end, 5);
  assert.strictEqual(expJson.intervals[0].endBeat, 4);
  const last = expJson.intervals[expJson.intervals.length - 1];
  assert.strictEqual(last.end, 21);
  assert.strictEqual(last.endBeat, 20);
  console.log('ok sample + export');
}

/* ---------- 随机对拍 ---------- */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomCase(rand, trial) {
  const n = 1 + Math.floor(rand() * 5);
  const ids = Array.from({ length: n }, (_, i) => i + 1);
  const until = BigInt(5 + Math.floor(rand() * 40));
  const threshold = BigInt(1 + Math.floor(rand() * 5));
  const events = [];
  // 初始化
  for (const id of ids) {
    events.push({
      op: 'set', at: 0, id,
      score: Math.floor(rand() * 10),
      rate: Math.floor(rand() * 5) - 1,
      enabled: true,
    });
  }
  const count = Math.floor(rand() * 20);
  for (let k = 0; k < count; k++) {
    const at = Math.floor(rand() * Number(until + 1n));
    const id = 1 + Math.floor(rand() * n);
    if (rand() < 0.75) {
      const e = { op: 'set', at, id };
      if (rand() < 0.7) e.score = Math.floor(rand() * 15) - 3;
      if (rand() < 0.7) e.rate = Math.floor(rand() * 6) - 2;
      if (rand() < 0.35) e.enabled = rand() < 0.5;
      events.push(e);
    } else {
      const end = at + 1 + Math.floor(rand() * 6);
      events.push({ op: 'taunt', at, end, id });
    }
  }
  // 同拍多事件（文件顺序）
  if (rand() < 0.5) {
    const at = Math.floor(rand() * Number(until + 1n));
    const id = 1 + Math.floor(rand() * n);
    events.push({ op: 'set', at, id, score: 5, rate: 1 });
    events.push({ op: 'set', at, id, rate: 4 }); // 同拍只改斜率，当拍旧分5
  }
  return { until: Number(until), threshold: Number(threshold), actors: ids, events };
}

function testRandom() {
  const rand = rng(20261206);
  for (let i = 0; i < 400; i++) {
    const raw = randomCase(rand, i);
    checkAgainstBrute(raw, `random#${i}`);
  }
  console.log('ok 400 random differential cases');
}

/* ---------- 边界用例 ---------- */
function testEdgeCases() {
  // 1. 全不可选 → 留空
  let raw = {
    until: 5, threshold: 2, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 9, rate: 0, enabled: false },
      { op: 'set', at: 0, id: 2, score: 8, rate: 0, enabled: false },
    ],
  };
  checkAgainstBrute(raw, 'all-disabled');
  let { model, result } = engineRun(raw);
  assert.strictEqual(result.segments.length, 1);
  assert.strictEqual(result.segments[0].target, -1);
  assert.strictEqual(Engine.snapshot(model, result, 5n).target, -1);

  // 2. 同分取小编号
  raw = {
    until: 3, threshold: 1, actors: [2, 1],
    events: [
      { op: 'set', at: 0, id: 2, score: 5, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 1, score: 5, rate: 0, enabled: true },
    ],
  };
  checkAgainstBrute(raw, 'tie-min-id');
  ({ model, result } = engineRun(raw));
  assert.strictEqual(Engine.snapshot(model, result, 0n).target, 0); // 编号1在前(slot0)

  // 3. 半开嘲讽：end 拍即失效
  raw = {
    until: 6, threshold: 1, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 10, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 0, rate: 0, enabled: true },
      { op: 'taunt', at: 2, end: 4, id: 2 },
    ],
  };
  checkAgainstBrute(raw, 'half-open-taunt');
  ({ model, result } = engineRun(raw));
  assert.strictEqual(Engine.snapshot(model, result, 2n).target, 1); // 角色2(slot1)被强制
  assert.strictEqual(Engine.snapshot(model, result, 3n).target, 1);
  // 到期后角色2当旧目标，但角色1(10)领先差值9 >= 阈值1 → 立即切回角色1
  assert.strictEqual(Engine.snapshot(model, result, 4n).target, 0);
  assert.strictEqual(Engine.snapshot(model, result, 5n).target, 0);

  // 4. 嘲讽目标不可选 → 不生效
  raw = {
    until: 5, threshold: 1, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 7, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 3, rate: 0, enabled: false },
      { op: 'taunt', at: 1, end: 3, id: 2 },
    ],
  };
  checkAgainstBrute(raw, 'taunt-disabled-target');

  // 5. 同拍两条嘲讽同起拍 → 文件靠后；不同起拍 → 最近起拍
  raw = {
    until: 8, threshold: 1, actors: [1, 2, 3],
    events: [
      { op: 'set', at: 0, id: 1, score: 9, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 1, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 3, score: 1, rate: 0, enabled: true },
      { op: 'taunt', at: 1, end: 7, id: 2 },
      { op: 'taunt', at: 3, end: 6, id: 3 }, // 更近起拍，覆盖
      { op: 'taunt', at: 3, end: 5, id: 1 }, // 同起拍，文件靠后，覆盖
    ],
  };
  checkAgainstBrute(raw, 'taunt-priority');
  ({ model, result } = engineRun(raw));
  assert.strictEqual(Engine.snapshot(model, result, 1n).target, 1); // 角色2
  assert.strictEqual(Engine.snapshot(model, result, 3n).target, 0); // 角色1（文件靠后）
  assert.strictEqual(Engine.snapshot(model, result, 5n).target, 2); // 角色3
  assert.strictEqual(Engine.snapshot(model, result, 6n).target, 1); // 回到角色2

  // 6. 同拍 set 文件顺序：后一条只改斜率，当拍沿用前一条分数
  raw = {
    until: 4, threshold: 1, actors: [1],
    events: [
      { op: 'set', at: 0, id: 1, score: 10, rate: 0, enabled: true },
      { op: 'set', at: 2, id: 1, score: 5, rate: 1 },
      { op: 'set', at: 2, id: 1, rate: 3 },
    ],
  };
  checkAgainstBrute(raw, 'same-beat-sets');
  ({ model, result } = engineRun(raw));
  assert.strictEqual(Engine.stateAt(result, 0, 2n).score, 5n);
  assert.strictEqual(Engine.stateAt(result, 0, 3n).score, 8n);
  assert.strictEqual(Engine.stateAt(result, 0, 4n).score, 11n);

  // 7. 差值刚好等于阈值 → 切换；差 threshold-1 → 不切
  raw = {
    until: 6, threshold: 3, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 8, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 1, rate: 2, enabled: true },
    ],
  };
  checkAgainstBrute(raw, 'threshold-boundary');
  ({ model, result } = engineRun(raw));
  // 角色2分数 1+2t：beat4=9 差1 < 3 保持；beat5=11 差3 == 阈值 → 切换
  assert.strictEqual(Engine.snapshot(model, result, 4n).target, 0);
  assert.strictEqual(Engine.snapshot(model, result, 5n).target, 1);

  // 8. 负斜率与负分
  raw = {
    until: 8, threshold: 2, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 5, rate: -1, enabled: true },
      { op: 'set', at: 0, id: 2, score: 0, rate: 1, enabled: true },
    ],
  };
  checkAgainstBrute(raw, 'negative-rate');

  // 9. 中途禁用旧目标 → 直接取最高分，不受阈值限制
  raw = {
    until: 5, threshold: 9, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 10, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 1, rate: 0, enabled: true },
      { op: 'set', at: 3, id: 1, enabled: false },
    ],
  };
  checkAgainstBrute(raw, 'old-disabled');
  ({ model, result } = engineRun(raw));
  assert.strictEqual(Engine.snapshot(model, result, 2n).target, 0);
  assert.strictEqual(Engine.snapshot(model, result, 3n).target, 1);

  // 10. 重新可选后，旧目标仍是留空 → 取最高分
  raw = {
    until: 6, threshold: 9, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 10, rate: 0, enabled: false },
      { op: 'set', at: 0, id: 2, score: 3, rate: 0, enabled: true },
      { op: 'set', at: 4, id: 1, enabled: true },
    ],
  };
  checkAgainstBrute(raw, 'reenable');

  console.log('ok edge cases');
}

/* ---------- 大整数 / 大时标 ---------- */
function testLargeScale() {
  const T = 1000000000000n; // 10^12
  const raw = {
    until: Number(T),
    threshold: 7,
    actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 100, rate: 0, enabled: true },
      { op: 'set', at: 0, id: 2, score: 0, rate: 3, enabled: true },
      { op: 'set', at: 500000000000, id: 1, rate: 5 },
      { op: 'taunt', at: 900000000000, end: 950000000000, id: 1 },
    ],
  };
  const model = Engine.parseInput(JSON.stringify(raw));
  const result = Engine.simulate(model);
  // 区间数应很少（事件驱动），不可能逐拍
  assert.ok(result.segments.length < 30, `segments=${result.segments.length}`);
  // 抽查 t=0：角色1 100 vs 0
  let snap = Engine.snapshot(model, result, 0n);
  assert.strictEqual(snap.rows[0].score, 100n);
  // t=10^12：角色1 = 100 + 5*(T-5e11)；角色2 = 3T
  const t = T;
  const s1 = 100n + 5n * (t - 500000000000n);
  const s2 = 3n * t;
  snap = Engine.snapshot(model, result, t);
  assert.strictEqual(snap.rows[0].score, s1);
  assert.strictEqual(snap.rows[1].score, s2);
  // 嘲讽区间
  snap = Engine.snapshot(model, result, 920000000000n);
  assert.strictEqual(snap.target, 0);
  assert.strictEqual(snap.taunts.length, 1);
  snap = Engine.snapshot(model, result, 950000000000n);
  assert.strictEqual(snap.taunts.length, 0);
  // 末段截止
  const last = result.segments[result.segments.length - 1];
  assert.strictEqual(last.end, T + 1n);
  // 导出 JSON 不丢精度（Number 可精确表达 <= 9e15）
  const exported = JSON.parse(Engine.buildExport(model, result, false));
  assert.strictEqual(exported.until, 1e12);
  assert.strictEqual(exported.intervals[exported.intervals.length - 1].end, 1e12 + 1);
  console.log('ok large scale 10^12 beats');
}

/* ---------- 性能 ---------- */
function testPerf() {
  const N = 64;
  const events = [];
  for (let i = 1; i <= N; i++) {
    events.push({ op: 'set', at: 0, id: i, score: Math.floor(Math.random() * 100), rate: i % 7 - 3, enabled: true });
  }
  // 20 万事件，时标散布到 10^12
  const T = 1e12;
  for (let k = 0; k < 200000 - N; k++) {
    const at = Math.floor(Math.random() * T);
    const id = 1 + Math.floor(Math.random() * N);
    if (Math.random() < 0.85) {
      events.push({
        op: 'set', at, id,
        score: Math.floor(Math.random() * 1000) - 500,
        rate: Math.floor(Math.random() * 11) - 5,
        enabled: Math.random() < 0.92,
      });
    } else {
      events.push({ op: 'taunt', at, end: at + 1 + Math.floor(Math.random() * 1000), id });
    }
  }
  const raw = { until: T, threshold: 3, actors: Array.from({ length: N }, (_, i) => i + 1), events };
  const text = JSON.stringify(raw);
  let t0 = Date.now();
  const model = Engine.parseInput(text);
  const t1 = Date.now();
  const result = Engine.simulate(model);
  const t2 = Date.now();
  // 查询性能
  for (let k = 0; k < 1000; k++) Engine.snapshot(model, result, BigInt(Math.floor(Math.random() * T)));
  const t3 = Date.now();
  const expText = Engine.buildExport(model, result, false);
  const t4 = Date.now();
  console.log(`perf: parse ${t1 - t0}ms, simulate ${t2 - t1}ms, 1000 snapshots ${t3 - t2}ms, export ${t4 - t3}ms`);
  console.log(`perf: segments=${result.segments.length}, exportBytes=${expText.length}`);
  assert.ok(t2 - t1 < 5000, 'simulate should be fast (event-driven)');
  assert.ok(t3 - t2 < 4000, 'snapshots fast (single snapshot < 4ms)');
  // 覆盖连续性
  let cursor = 0n;
  for (const seg of result.segments) {
    assert.strictEqual(seg.start, cursor);
    cursor = seg.end;
  }
  assert.strictEqual(cursor, BigInt(T) + 1n);
}

testSample();
testRandom();
testEdgeCases();
testLargeScale();
testPerf();
console.log('\n全部测试通过');
