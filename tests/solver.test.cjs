"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const F = require("../js/solver.js");

const sample = JSON.parse(fs.readFileSync(
  path.join(__dirname, "..", "samples", "chart-fingering.json"), "utf8"));

test("样例谱: 最优解 a(0,0) b(2,4) c(0,0) d(3,5), max=0 total=0", () => {
  const r = F.solveChart(sample, {}, { timeLimitMs: 5000 });
  assert.equal(r.status, "solved");
  assert.deepEqual(r.assignments, [
    { id: "a", finger: 0, key: 0 },
    { id: "b", finger: 2, key: 4 },
    { id: "c", finger: 0, key: 0 },
    { id: "d", finger: 3, key: 5 },
  ]);
  assert.deepEqual(r.metrics, { maxMove: 0, totalMove: 0 });
  assert.equal(r.verify.ok, true, JSON.stringify(r.verify.errors));
});

test("时间线: 释放/按下/移动分逐拍正确", () => {
  const r = F.solveChart(sample, {});
  const tl = r.verify.timeline;
  assert.deepEqual(tl.map(t => t.beat), [0, 1, 4, 7]);
  assert.equal(tl[0].presses[0].move, 0);          // a: 指0 初始在键0
  assert.equal(tl[1].presses[0].move, 0);          // b: 指2 初始在键4，同键 0 移动
  const beat4 = tl[2];
  assert.equal(beat4.releases[0].id, "a");         // 先释放 a
  assert.deepEqual(beat4.presses.map(p => p.id), ["c", "d"]);
  const cPress = beat4.presses.find(p => p.id === "c");
  const dPress = beat4.presses.find(p => p.id === "d");
  assert.equal(cPress.move, 0);                     // 指0 在键0 重按
  assert.equal(dPress.move, 0);                     // 指3 初始键5 -> 键5
  const beat7 = tl[3];
  assert.equal(beat7.releases[0].id, "d");
  assert.equal(beat7.presses.length, 0);
});

test("手序约束: 同手两指必须指号小者键小", () => {
  // 同拍两音，指 0、1 可用键只有 {2,1}，要求 0->1, 1->2 才合法；0->2,1->1 被禁
  const chart = {
    initialKeys: [0, 1, 4, 5],
    notes: [
      { id: "x", at: 0, tail: null, allowed: [[0, 1], [0, 2], [1, 1], [1, 2]] },
      { id: "y", at: 0, tail: null, allowed: [[0, 1], [0, 2], [1, 1], [1, 2]] }
    ]
  };
  const r = F.solveChart(chart, {});
  assert.equal(r.status, "solved");
  const got = Object.fromEntries(r.assignments.map(a => [a.id, a]));
  assert.equal(got.x.finger < got.y.finger ? true :
    got.x.finger === got.y.finger ? false : true, true);
  // 两指不同且指小者键小
  const byF = {};
  for (const a of r.assignments) byF[a.finger] = a.key;
  assert.ok(Object.keys(byF).length === 2);
  const fs = Object.keys(byF).map(Number).sort((a, b) => a - b);
  assert.ok(byF[fs[0]] < byF[fs[1]]);
  assert.equal(r.verify.ok, true);
});

test("手序无解: 同拍要求两指占同键型冲突 (只允许相同键)", () => {
  const chart = {
    initialKeys: [0, 1, 4, 5],
    notes: [
      { id: "x", at: 0, tail: null, allowed: [[0, 3], [1, 3]] },
      { id: "y", at: 0, tail: null, allowed: [[0, 3], [1, 3]] }
    ]
  };
  const r = F.solveChart(chart, {});
  assert.equal(r.status, "infeasible");
  assert.equal(r.beat, 0);
  assert.deepEqual(r.noteIds, ["x", "y"]);
});

test("长音占指占键: 长音期间指与键不可再用，释放后可用", () => {
  const chart = {
    initialKeys: [0, 1, 4, 5],
    notes: [
      { id: "L", at: 0, tail: 4, allowed: [[0, 2]] },
      // 拍2 指0 被占、键2 被占；只能走别的指/键
      { id: "m", at: 2, tail: null, allowed: [[0, 2], [1, 2], [1, 3]] },
      // 拍4 释放 L 后可重新用指0/键2
      { id: "n", at: 4, tail: null, allowed: [[0, 2]] }
    ]
  };
  const r = F.solveChart(chart, {});
  assert.equal(r.status, "solved");
  const a = Object.fromEntries(r.assignments.map(x => [x.id, x]));
  assert.deepEqual([a.L.finger, a.L.key], [0, 2]);
  assert.equal(a.m.finger === 1, true); // 指0 被占
  assert.notEqual(a.m.key, 2);          // 键2 被占
  assert.deepEqual([a.n.finger, a.n.key], [0, 2]);
  assert.equal(r.verify.ok, true);
});

test("无解定位: 锁导致后面接不上，报最早起音拍", () => {
  // 锁 a 用指0键0 长音到拍3；拍1 又有一音只允许指0键0 -> 拍1 无解
  const chart = {
    initialKeys: [0, 1, 4, 5],
    notes: [
      { id: "a", at: 0, tail: 3, allowed: [[0, 0]] },
      { id: "b", at: 1, tail: null, allowed: [[0, 0]] },
      { id: "c", at: 5, tail: null, allowed: [[0, 0]] }
    ]
  };
  const r = F.solveChart(chart, {});
  assert.equal(r.status, "infeasible");
  assert.equal(r.beat, 1);
  assert.deepEqual(r.noteIds, ["b"]);
});

test("超时与无解分开: 预算耗尽返回 timeout，且与 infeasible 严格区分", () => {
  // 高分支谱（每拍 4 起音、全指键对开放，状态空间大），给极小节点预算
  const notes = [];
  let id = 0;
  for (let b = 0; b < 200; b++) {
    for (let j = 0; j < 4; j++) notes.push({ id: "n" + (id++), at: b, tail: null });
  }
  const chart = { initialKeys: [0, 1, 4, 5], notes };
  const r = F.solveChart(chart, {}, { nodeLimit: 500, timeLimitMs: 100000 });
  assert.equal(r.status, "timeout");
  assert.ok(r.nodes >= 500);
  // 同样的谱给足预算必须可解（证明超时不等于无解）
  const r2 = F.solveChart(chart, {}, { nodeLimit: 1e12, timeLimitMs: 30000 });
  assert.equal(r2.status, "solved");
  assert.equal(r2.verify.ok, true);
});

test("超时也可用时间预算触发，并回报处理到的拍", () => {
  const notes = [];
  let id = 0;
  for (let b = 0; b < 500; b++) {
    for (let j = 0; j < 4; j++) notes.push({ id: "n" + (id++), at: b, tail: null });
  }
  const chart = { initialKeys: [0, 1, 4, 5], notes };
  const r = F.solveChart(chart, {}, { nodeLimit: 1e12, timeLimitMs: 1 });
  // 1ms 可能恰好跑完也可能超时；若超时则字段必须自洽，且不是 infeasible
  if (r.status === "timeout") {
    assert.ok(Number.isInteger(r.beat));
    assert.notEqual(r.status, "infeasible");
  } else {
    assert.equal(r.status, "solved");
  }
});

test("锁定必须出自 allowed，否则校验失败", () => {
  const r = F.solveChart(sample, { a: [3, 5] });
  assert.equal(r.status, "invalid");
  assert.ok(r.errors.some(e => e.includes("a")));
});

test("字典序第三级: 同 max/total 时按输入顺序取 (指,键) 最小", () => {
  // 两个音符互不相干，各自可 (0,0) 或 (1,1)；初始 [0,1,...] => 两条路 total 都为 0
  // 最优应让第一个音符取 (0,0)
  const chart = {
    initialKeys: [0, 1, 4, 5],
    notes: [
      { id: "p", at: 0, tail: null, allowed: [[0, 0], [1, 1]] },
      { id: "q", at: 2, tail: null, allowed: [[0, 0], [1, 1]] }
    ]
  };
  const r = F.solveChart(chart, {});
  assert.equal(r.status, "solved");
  assert.deepEqual(r.assignments[0], { id: "p", finger: 0, key: 0 });
});

test("目标1优先: 为降低最大单次移动，宁可增加总移动", () => {
  // 指1 初始键1；拍0 可选键1(移动0)或键0(移动1)。
  // 拍2 只允许键5：若拍0 选键1，则拍2 移动4；选键0 则移动5 —— 应选键1（max 更小）
  const chart = {
    initialKeys: [0, 1, 4, 5],
    notes: [
      { id: "p", at: 0, tail: null, allowed: [[1, 1], [1, 0]] },
      { id: "q", at: 2, tail: null, allowed: [[1, 5]] }
    ]
  };
  const r = F.solveChart(chart, {});
  assert.equal(r.status, "solved");
  const a = Object.fromEntries(r.assignments.map(x => [x.id, x]));
  assert.deepEqual([a.p.finger, a.p.key], [1, 1]);
  assert.equal(r.metrics.maxMove, 4);
});

test("目标2: max 相同时取总移动最小", () => {
  // 指0 初始键0；拍0 可选键0或键2；拍3 必须回键0
  // 选键0: total 0,max0；选键2: total 4,max2 => 选键0
  const chart = {
    initialKeys: [0, 1, 4, 5],
    notes: [
      { id: "p", at: 0, tail: null, allowed: [[0, 0], [0, 2]] },
      { id: "q", at: 3, tail: null, allowed: [[0, 0]] }
    ]
  };
  const r = F.solveChart(chart, {});
  assert.equal(r.status, "solved");
  assert.deepEqual(r.metrics, { maxMove: 0, totalMove: 0 });
});

test("校验: tail 必须严格晚于 at / 非法指键 / 重复 id", () => {
  const bad1 = { initialKeys: [0, 1, 4, 5], notes: [{ id: "a", at: 1, tail: 1 }] };
  assert.equal(F.solveChart(bad1, {}).status, "invalid");
  const bad2 = { initialKeys: [0, 1, 4, 5], notes: [{ id: "a", at: 0, tail: null, allowed: [[9, 0]] }] };
  assert.equal(F.solveChart(bad2, {}).status, "invalid");
  const bad3 = {
    initialKeys: [0, 1, 4, 5],
    notes: [{ id: "a", at: 0, tail: null }, { id: "a", at: 1, tail: null }]
  };
  assert.equal(F.solveChart(bad3, {}).status, "invalid");
});

test("导入配法复核: 正确配法通过，违规配法报错", () => {
  const good = [
    { id: "a", finger: 0, key: 0 },
    { id: "b", finger: 2, key: 4 },
    { id: "c", finger: 0, key: 0 },
    { id: "d", finger: 3, key: 5 }
  ];
  const ok = F.checkImported(sample, {}, good);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.metrics, { maxMove: 0, totalMove: 0 });

  const bad = good.map(a => ({ ...a }));
  bad[0] = { id: "a", finger: 2, key: 2 }; // a 的 allowed 只有 [0,0],[1,1]
  const fail = F.checkImported(sample, {}, bad);
  assert.equal(fail.ok, false);
  assert.ok(fail.errors.length > 0);
});

test("压力: 6000 音符保证可解谱（点音全 allowed），复核一致", () => {
  const notes = [];
  let seed = 1234567;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 6000; i++) {
    // 点音 + 全指键对允许：每拍至多一个起音，任何情况下都有空闲指/键，必然可解
    notes.push({ id: "n" + i, at: i, tail: null });
  }
  const chart = { initialKeys: [0, 1, 4, 5], notes };
  const r = F.solveChart(chart, {}, { timeLimitMs: 30000, nodeLimit: 5e8 });
  assert.equal(r.status, "solved", "状态=" + r.status + " 拍=" + r.beat);
  assert.equal(r.assignments.length, 6000);
  assert.equal(r.verify.ok, true, JSON.stringify(r.verify.errors.slice(0, 5)));
  assert.deepEqual(r.verify.metrics, r.metrics);
});

test("压力: 6000 音符长音密度受控（同拍长音最多 3 条），保证可解", () => {
  const notes = [];
  let seed = 424242;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  // 每拍一个起音；长音尾拍只落在 2 拍后，错开安排使任意时刻活跃长音 <= 3
  for (let i = 0; i < 6000; i++) {
    const at = i * 2;
    const isLong = i % 4 !== 3; // 每 4 个有 1 个点音，长音跨度 4 拍 => 同时活跃最多 2 条
    notes.push({ id: "n" + i, at, tail: isLong ? at + 4 : null });
  }
  const chart = { initialKeys: [0, 1, 4, 5], notes };
  const r = F.solveChart(chart, {}, { timeLimitMs: 30000, nodeLimit: 5e8 });
  assert.equal(r.status, "solved", "状态=" + r.status + " 拍=" + r.beat);
  assert.equal(r.assignments.length, 6000);
  assert.equal(r.verify.ok, true, JSON.stringify(r.verify.errors.slice(0, 5)));
});

test("压力: 6000 音符含受限候选的随机谱，返回状态与定位均自洽", () => {
  const notes = [];
  let seed = 998877;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 6000; i++) {
    const at = i;
    const isLong = rnd() < 0.3;
    const tail = isLong ? at + 1 + Math.floor(rnd() * 3) : null;
    const n = { id: "n" + i, at, tail };
    if (rnd() < 0.4) {
      const f = Math.floor(rnd() * F.NF), k = Math.floor(rnd() * F.NK);
      n.allowed = [[f, k]];
    }
    notes.push(n);
  }
  const chart = { initialKeys: [0, 1, 4, 5], notes };
  const r = F.solveChart(chart, {}, { timeLimitMs: 30000, nodeLimit: 5e8 });
  assert.ok(["solved", "infeasible", "timeout"].includes(r.status));
  if (r.status === "solved") {
    assert.equal(r.verify.ok, true, JSON.stringify(r.verify.errors.slice(0, 5)));
  } else if (r.status === "infeasible") {
    assert.ok(Number.isInteger(r.beat));
    assert.ok(r.noteIds.length > 0);
  }
});

test("压力: 6000 音符长音密集 + 锁，确认分支受控", () => {
  const notes = [];
  let seed = 7654321;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 6000; i++) {
    const at = i * 2;
    const tail = at + 3;
    const f = Math.floor(rnd() * F.NF);
    const ks = [Math.floor(rnd() * F.NK), Math.floor(rnd() * F.NK)];
    const allowed = [...new Set(ks)].map(k => [f, k]);
    notes.push({ id: "n" + i, at, tail, allowed });
  }
  const chart = { initialKeys: [0, 1, 4, 5], notes };
  const locks = { n0: chart.notes[0].allowed[0], n1: chart.notes[1].allowed[0] };
  const r = F.solveChart(chart, locks, { timeLimitMs: 30000, nodeLimit: 5e8 });
  assert.ok(["solved", "infeasible", "timeout"].includes(r.status));
  if (r.status === "solved") {
    assert.equal(r.verify.ok, true);
    assert.equal(r.assignments[0].finger, locks.n0[0]);
    assert.equal(r.assignments[0].key, locks.n0[1]);
  }
});
