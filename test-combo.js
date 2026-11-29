/* Node 测试：node test-combo.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const E = require('./combo-engine.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok - ' + name);
  } catch (e) {
    failed++;
    console.error('FAIL - ' + name);
    console.error('  ' + (e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n  ') : e));
  }
}

const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'samples', 'combo-cancel.json'), 'utf8'));

// ---------- 朴素穷举（作为独立的正确性参照） ----------
function naiveBest(cfg, maxBeat) {
  const keys = cfg.keys;
  const A = keys.length + 1;
  let best = null;
  // 从初态检查第 0 拍
  const model = E.compile(cfg); // 仅用于 step/simulate，不参与搜索
  if (E.goalMet(model, E.initialState(model))) return { beat: 0, presses: 0, seq: [] };
  const total = Math.pow(A, maxBeat);
  for (let n = 0; n < total; n++) {
    const digits = [];
    let x = n;
    for (let i = 0; i < maxBeat; i++) { digits.push(x % A); x = Math.floor(x / A); digits.length = digits.length; }
    // 上一个循环因为 digits.push 顺序问题重写：
    digits.length = 0;
    x = n;
    for (let i = 0; i < maxBeat; i++) { digits.push(x % A); x = Math.floor(x / A); }
    // digits[0] 对应第 1 拍，digits[beat-1] 对应第 beat 拍
    const inputs = digits.map((d) => (d === 0 ? null : keys[d - 1]));
    const b = E.firstGoalBeat(model, inputs, maxBeat);
    if (b < 0) continue;
    // 只比较前 b 拍；更长的尾随无键不改变首次达标拍，转成前 b 拍序列比较
    const seq = digits.slice(0, b);
    const presses = seq.reduce((a, d) => a + (d === 0 ? 0 : 1), 0);
    const cand = { beat: b, presses, seq };
    if (!best || better(cand, best)) best = cand;
  }
  return best;
}
function better(a, b) {
  if (a.beat !== b.beat) return a.beat < b.beat;
  if (a.presses !== b.presses) return a.presses < b.presses;
  for (let i = 0; i < Math.min(a.seq.length, b.seq.length); i++) {
    if (a.seq[i] !== b.seq[i]) return a.seq[i] < b.seq[i];
  }
  return a.seq.length < b.seq.length;
}

// 可复现的伪随机
function rng(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function randInt(r, lo, hi) { return lo + Math.floor(r() * (hi - lo + 1)); }

function randomScenario(r) {
  const keyVals = [1, 2, 3].slice(0, randInt(r, 1, 3));
  const nMoves = randInt(r, 2, 5);
  const ids = [];
  for (let i = 0; i < nMoves; i++) ids.push(i);
  const moves = ids.map((id) => {
    const length = randInt(r, 1, 4);
    const hitFrame = r() < 0.6 ? randInt(r, 0, length - 1) : null;
    const freeze = r() < 0.4 ? randInt(r, 0, 2) : 0;
    const windows = [];
    const nw = randInt(r, 0, 3);
    for (let j = 0; j < nw; j++) {
      const from = randInt(r, 0, length - 1);
      const to = randInt(r, from, length - 1);
      windows.push({
        key: keyVals[randInt(r, 0, keyVals.length - 1)],
        from, to,
        hitOnly: r() < 0.3,
        target: ids[randInt(r, 0, ids.length - 1)],
      });
    }
    return { id, length, hitFrame, freeze, windows };
  });
  // idle 选一个长度 1、无窗口的招式或直接新建
  const idle = 0;
  return {
    keys: keyVals,
    bufferLife: randInt(r, 1, 4),
    idle,
    start: ids[randInt(r, 0, ids.length - 1)],
    moves,
    inputs: [],
    goal: { move: ids[randInt(r, 0, ids.length - 1)], minHits: randInt(r, 1, 3) },
  };
}

// ================= 测试 =================

test('样本：校验通过', () => {
  const v = E.validate(sample);
  assert.ok(v.ok, JSON.stringify(v.errors));
});

test('样本：初态第 0 拍不达标，命中在第 3、6 拍', () => {
  const model = E.compile(sample);
  assert.strictEqual(E.goalMet(model, E.initialState(model)), false);
  const trace = E.simulate(model, sample.inputs);
  const hitBeats = trace.filter((t) => t.info && t.info.hit).map((t) => t.beat);
  assert.deepStrictEqual(hitBeats, [3, 6]);
});

test('样本：冻结持续 2 拍，第 4、5 拍冻结', () => {
  const model = E.compile(sample);
  const trace = E.simulate(model, sample.inputs);
  const frozen = trace.filter((t) => t.info && t.info.frozen).map((t) => t.beat);
  assert.deepStrictEqual(frozen, [4, 5]);
});

test('样本：首次达标第 6 拍，末态为招式 2、累计命中 2', () => {
  const model = E.compile(sample);
  assert.strictEqual(E.firstGoalBeat(model, sample.inputs), 6);
  const last = E.simulate(model, sample.inputs).pop();
  assert.strictEqual(last.state.move, 2);
  assert.strictEqual(last.state.hits, 2);
});

test('样本：搜索 = 第 6 拍 / 2 次按键 / 键序 [1,null,2,null,null,null]', () => {
  const model = E.compile(sample);
  const res = E.search(model);
  assert.strictEqual(res.found, true);
  assert.strictEqual(res.beat, 6);
  assert.strictEqual(res.presses, 2);
  assert.deepStrictEqual(res.inputs, [1, null, 2, null, null, null]);
});

test('导出：无解与有解都能导出并可重放', () => {
  const model = E.compile(sample);
  const res = E.search(model);
  const exp = E.buildExport(sample, res);
  assert.strictEqual(exp.schema, 'combo-cancel-atlas/1');
  assert.strictEqual(exp.found, true);
  assert.strictEqual(exp.inputs.length, E.LIMITS.maxBeats);
  const replay = E.compile(exp.scenario);
  assert.strictEqual(E.firstGoalBeat(replay, exp.inputs), 6);

  const noSol = E.search(model, 2); // 2 拍内不可能达标
  const exp2 = E.buildExport(sample, noSol, 2);
  assert.strictEqual(exp2.found, false);
  assert.ok(/没有输入/.test(exp2.reason));
});

test('无解：minHits 永远达不到时返回 found=false', () => {
  const cfg = JSON.parse(JSON.stringify(sample));
  cfg.goal = { move: 2, minHits: 99 };
  const model = E.compile(cfg);
  const res = E.search(model);
  assert.strictEqual(res.found, false);
});

test('校验：拒绝越界与非法字段', () => {
  const bad = [
    (c) => { c.keys = [1, 1]; },
    (c) => { c.bufferLife = 0; },
    (c) => { c.moves[1].length = 65; },
    (c) => { c.moves[1].windows[0].from = -1; },
    (c) => { c.moves[1].windows[0].to = 99; },
    (c) => { c.moves[1].windows[0].hitOnly = 'x'; },
    (c) => { c.moves[1].windows[0].target = 999; },
    (c) => { c.goal.minHits = 0; },
    (c) => { c.inputs = [1, 9]; },
    (c) => { c.inputs = new Array(241).fill(null); },
  ];
  for (const f of bad) {
    const c = JSON.parse(JSON.stringify(sample));
    f(c);
    assert.strictEqual(E.validate(c).ok, false, 'should reject: ' + f.toString());
  }
});

test('缓存寿命：年龄达到 bufferLife 即失效', () => {
  // 缓存 1 在每拍都保留到寿命末端
  const cfg = {
    keys: [1], bufferLife: 3, idle: 0, start: 0,
    moves: [
      { id: 0, length: 1, hitFrame: null, freeze: 0, windows: [] },
    ],
    inputs: [1, null, null, null],
    goal: { move: 0, minHits: 1 },
  };
  const model = E.compile(cfg);
  const tr = E.simulate(model, cfg.inputs, 4);
  // 第1拍设置 age0；第2拍 age1；第3拍 age2；第4拍 age3 -> 失效
  assert.strictEqual(tr[1].state.bufAge, 0);
  assert.strictEqual(tr[2].state.bufAge, 1);
  assert.strictEqual(tr[3].state.bufAge, 2);
  assert.strictEqual(tr[4].state.bufAge, 0);
  assert.strictEqual(tr[4].state.bufKey, null);
  assert.strictEqual(tr[4].info.keyExpired, true);
});

test('冻结拍也计缓存年龄', () => {
  const cfg = {
    keys: [1], bufferLife: 2, idle: 0, start: 0,
    moves: [
      { id: 0, length: 3, hitFrame: 0, freeze: 2, windows: [] },
    ],
    inputs: [1, null, null],
    goal: { move: 0, minHits: 1 },
  };
  const model = E.compile(cfg);
  const tr = E.simulate(model, cfg.inputs, 3);
  // 第1拍：读键 1(age0)，结算 frame0 命中并启动冻结2
  // 第2拍：冻结，无键 -> age1
  // 第3拍：冻结，无键 -> age2 达到寿命 -> 失效
  assert.strictEqual(tr[2].info.frozen, true);
  assert.strictEqual(tr[2].state.bufAge, 1);
  assert.strictEqual(tr[3].info.frozen, true);
  assert.strictEqual(tr[3].info.keyExpired, true);
});

test('命中限定窗：未命中时不开，命中后同拍可开', () => {
  const cfg = {
    keys: [1, 2], bufferLife: 5, idle: 0, start: 1,
    moves: [
      { id: 0, length: 1, hitFrame: null, freeze: 0, windows: [] },
      {
        id: 1, length: 2, hitFrame: 1, freeze: 0,
        windows: [
          { key: 2, from: 0, to: 1, hitOnly: true, target: 2 },
          { key: 2, from: 0, to: 1, hitOnly: false, target: 3 },
        ],
      },
      { id: 2, length: 1, hitFrame: null, freeze: 0, windows: [] },
      { id: 3, length: 1, hitFrame: null, freeze: 0, windows: [] },
    ],
    inputs: [2, null],
    goal: { move: 2, minHits: 1 },
  };
  const model = E.compile(cfg);
  // 第1拍：读键2，frame0 未命中 -> hitOnly 窗不开；命中窗不同键不匹配（同键）
  //   => 同键首个符合项：hitOnly 窗不满足 hitOk，普通窗满足 -> 应取普通窗 target 3
  const tr = E.simulate(model, cfg.inputs, 2);
  assert.strictEqual(tr[1].info.cancelled, true);
  assert.strictEqual(tr[1].info.cancelTo, 3);

  // 换成移键序列，使得到 frame1 命中后 hitOnly 窗优先
  const cfg2 = JSON.parse(JSON.stringify(cfg));
  cfg2.start = 1;
  // 第1拍无键，第2拍键2：到 frame1，命中 happen 后同拍 hitOnly 窗先符合
  cfg2.inputs = [null, 2];
  const model2 = E.compile(cfg2);
  const tr2 = E.simulate(model2, cfg2.inputs, 2);
  assert.strictEqual(tr2[2].info.hit, true);
  assert.strictEqual(tr2[2].info.cancelled, true);
  assert.strictEqual(tr2[2].info.cancelTo, 2); // 表中首个符合项 = hitOnly 窗
});

test('命中限定的取消：换招清命中标志、累计命中保留', () => {
  const model = E.compile(sample);
  const tr = E.simulate(model, sample.inputs);
  // 第3拍：命中并取消到 2；换招后 hasHit=false，累计 hits=1
  assert.strictEqual(tr[3].state.hits, 1);
  assert.strictEqual(tr[3].state.hasHit, false);
});

test('命中触发的冻结即便当拍换招也从下一拍开始', () => {
  const cfg = {
    keys: [1], bufferLife: 5, idle: 0, start: 1,
    moves: [
      { id: 0, length: 1, hitFrame: null, freeze: 0, windows: [] },
      {
        id: 1, length: 2, hitFrame: 0, freeze: 2,
        windows: [{ key: 1, from: 0, to: 0, hitOnly: false, target: 2 }],
      },
      { id: 2, length: 3, hitFrame: 1, freeze: 0, windows: [] },
    ],
    inputs: [1, null, null, null],
    goal: { move: 2, minHits: 1 },
  };
  const model = E.compile(cfg);
  const tr = E.simulate(model, cfg.inputs, 4);
  // 第1拍：frame0 命中 + 取消到 2，冻结在本拍启动
  assert.strictEqual(tr[1].info.hit, true);
  assert.strictEqual(tr[1].info.cancelled, true);
  assert.strictEqual(tr[1].state.move, 2);
  assert.strictEqual(tr[1].state.freeze, 2);
  // 第2、3拍因冻结而停住新招 frame0
  assert.strictEqual(tr[2].info.frozen, true);
  assert.strictEqual(tr[3].info.frozen, true);
  assert.strictEqual(tr[3].state.frame, 0);
  // 第4拍解冻，新招 frame0 结算
  assert.strictEqual(tr[4].info.frozen, false);
});

test('未取消原因：无缓存 / 过期 / 窗不匹配', () => {
  const cfg = {
    keys: [1, 2], bufferLife: 2, idle: 0, start: 1,
    moves: [
      { id: 0, length: 1, hitFrame: null, freeze: 0, windows: [] },
      {
        id: 1, length: 3, hitFrame: null, freeze: 0,
        windows: [{ key: 1, from: 0, to: 0, hitOnly: false, target: 2 }],
      },
      { id: 2, length: 1, hitFrame: null, freeze: 0, windows: [] },
    ],
    inputs: [2, null, null],
    goal: { move: 2, minHits: 1 },
  };
  const model = E.compile(cfg);
  const tr = E.simulate(model, cfg.inputs, 3);
  // 第1拍 键2，窗口是键1 -> 不匹配 (window-miss)
  assert.strictEqual(tr[1].info.reason, 'window-miss');
  // 第2拍 无键 age1，仍在 frame1 窗口范围外 -> window-miss
  assert.strictEqual(tr[2].info.reason, 'window-miss');
  // 第3拍 age2 过期 -> expired
  assert.strictEqual(tr[3].info.keyExpired, true);
  assert.strictEqual(tr[3].info.reason, 'expired');
});

test('未取消原因：招式本身无取消窗时标 no-window', () => {
  const model = E.compile(sample);
  const tr = E.simulate(model, sample.inputs);
  // 第6拍招式 2 无窗口，即便本拍命中也应标 no-window（不误报为无缓存）
  assert.strictEqual(tr[6].info.hit, true);
  assert.strictEqual(tr[6].info.reason, 'no-window');
  // 第2拍招式 1 有窗口但无缓存可查 -> no-buffer
  assert.strictEqual(tr[2].info.reason, 'no-buffer');
});

test('搜索与朴素穷举随机差分一致（200 例，≤7 拍）', () => {
  const r = rng(1234567);
  for (let i = 0; i < 200; i++) {
    const cfg = randomScenario(r);
    const v = E.validate(cfg);
    if (!v.ok) continue; // 跳过非法随机场景
    const model = E.compile(cfg);
    const a = E.search(model, 7);
    const b = naiveBest(cfg, 7);
    if (!b) {
      assert.strictEqual(a.found, false, 'case ' + i + ' 穷举无解但搜索有解：' + JSON.stringify(a));
      continue;
    }
    assert.strictEqual(a.found, true, 'case ' + i + ' 穷举有解但搜索无解：' + JSON.stringify(cfg));
    assert.strictEqual(a.beat, b.beat, 'case ' + i + ' beat ' + a.beat + ' vs ' + b.beat + ' :: ' + JSON.stringify(cfg));
    assert.strictEqual(a.presses, b.presses, 'case ' + i + ' presses');
    assert.deepStrictEqual(a.digits, b.seq, 'case ' + i + ' seq :: ' + JSON.stringify(cfg));
  }
});

test('搜索：按键次数优先于键序', () => {
  // 两次按键即可达标时，即使存在三次按键但键序更小的路径，也应选两次的
  const cfg = JSON.parse(JSON.stringify(sample));
  const model = E.compile(cfg);
  const res = E.search(model);
  assert.strictEqual(res.presses, 2);
});

test('导出无解：可导出并包含范围', () => {
  const model = E.compile(sample);
  const noSol = E.search(model, 3);
  const exp = E.buildExport(sample, noSol, 3);
  assert.strictEqual(exp.found, false);
  assert.strictEqual(exp.search.maxBeat, 3);
  assert.deepStrictEqual(exp.goal, sample.goal);
});

test('性能：240 拍搜索在合理时间内完成', () => {
  const t0 = Date.now();
  const model = E.compile(sample);
  const res = E.search(model, 240);
  const dt = Date.now() - t0;
  assert.strictEqual(res.found, true);
  assert.ok(dt < 3000, '耗时 ' + dt + 'ms');
  console.log('    （240 拍搜索用时 ' + dt + 'ms，状态 ' + res.statesExplored + '）');
});

console.log('\n' + passed + ' 通过，' + failed + ' 失败');
if (failed) process.exitCode = 1;
