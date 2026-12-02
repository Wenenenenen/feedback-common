'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../assets/engine.js');
const sample = require('../samples/checkpoint-traps.json');

function solveSample(raw) {
  const { model, issues } = E.normalize(raw);
  const errors = issues.filter((i) => i.level === 'error');
  assert.deepEqual(errors, [], 'sample should validate: ' + JSON.stringify(errors, null, 2));
  const sol = E.solve(model);
  return { model, sol, issues };
}

test('样例 query [0,1]：两分支都可保证，最坏 2 步，策略选操作 #1', () => {
  const { model, sol } = solveSample(sample);
  const q = E.queryReport(model, sol, 0, 1);
  assert.equal(q.verdict, 'win');
  assert.equal(q.steps, 2);
  assert.equal(q.actionId, 1);
  assert.equal(q.worstPath.length, 2);
  assert.equal(q.worstPath[q.worstPath.length - 1].toStateId, 3); // 最坏路线最终到营地
  // 策略闭包必须覆盖操作 #1 的两个启用结果：浮桥(结果0, 0券) 与 坡道(结果1, 耗1券)
  const branchKeys = q.strategyReach.branches.map((b) => `${b.actionId}:${b.resultIndex}->${b.toStateId}`);
  assert.ok(branchKeys.includes('1:0->1'), branchKeys.join(' | '));
  assert.ok(branchKeys.includes('1:1->2'), branchKeys.join(' | '));
  // 两个分支后的位置最坏都只需 1 步
  const b0 = q.strategyReach.branches.find((b) => b.actionId === 1 && b.resultIndex === 0);
  const b1 = q.strategyReach.branches.find((b) => b.actionId === 1 && b.resultIndex === 1);
  assert.equal(b0.childSteps, 1);
  assert.equal(b1.childSteps, 1);
});

test('样例 query [0,0]：昂贵结果券不足 => 操作 #1 无保证，见证为结果[1] 直接失败', () => {
  const { model, sol } = solveSample(sample);
  const q = E.queryReport(model, sol, 0, 0);
  assert.equal(q.verdict, 'lose');
  const ce = q.counterexamples;
  assert.equal(ce.length, 1); // 状态0只有操作1
  assert.equal(ce[0].actionId, 1);
  assert.ok(ce[0].witness);
  assert.equal(ce[0].witness.resultIndex, 1);
  assert.equal(ce[0].witness.kind, 'fail-tickets');
  const step = E.walkWitnessStep(model, sol, 0, 0, ce[0].actionIndex);
  assert.equal(step.status, 'failed');
});

test('目标位置零步胜利且不执行出边', () => {
  const { model, sol } = solveSample(sample);
  for (let t = 0; t <= 7; t++) {
    const q = E.queryReport(model, sol, 3, t);
    assert.equal(q.verdict, 'goal');
    assert.equal(q.steps, 0);
    assert.equal(q.actionId, null);
  }
});

test('环陷阱：A->B 分支与 B->A 循环使起点无保证，反例可沿环行走并被检出', () => {
  const raw = {
    states: [{ id: 0, name: '入口' }, { id: 1, name: '塌桥端' }, { id: 2, name: '营地' }],
    actions: [
      { id: 10, state: 0, results: [[2, 0, true], [1, 0, true]] }, // 一条直达目标，一条进环
      { id: 11, state: 1, results: [[0, 0, true]] },                // 只能回到入口
    ],
    goals: [2], failure: [], query: [0, 0],
  };
  const { model, sol } = solveSample(raw);
  const q = E.queryReport(model, sol, 0, 0);
  assert.equal(q.verdict, 'lose');
  // 操作10 的见证应选进环结果[1]（stall），而不是直达目标的结果[0]
  const ce10 = q.counterexamples.find((c) => c.actionId === 10);
  assert.equal(ce10.witness.kind, 'stall');
  assert.equal(ce10.witness.resultIndex, 1);
  // 沿反例走：(0,0) --op10 r1--> (1,0) --op11 r0--> (0,0) 形成环
  let pos = { si: 0, t: 0 };
  const trail = [pos];
  let cycleHit = false;
  for (let i = 0; i < 10; i++) {
    const ai = model.actionById.get(i === 0 ? 10 : 11);
    const step = E.walkWitnessStep(model, sol, pos.si, pos.t, ai);
    assert.equal(step.status, 'moving');
    pos = { si: step.next.si, t: step.next.t };
    if (trail.some((p) => p.si === pos.si && p.t === pos.t)) { cycleHit = true; break; }
    trail.push(pos);
  }
  assert.ok(cycleHit, '必须能走到重复位置（环）');
  // 环上所有位置都判负，距离 INF
  assert.equal(sol.dist[0 * 8 + 0], E.INF);
  assert.equal(sol.dist[1 * 8 + 0], E.INF);
  assert.equal(sol.dist[2 * 8 + 0], 0);
});

test('failure 状态是终止失败，进入它的结果构成反例', () => {
  const raw = {
    states: [{ id: 0, name: '路口' }, { id: 1, name: '断崖' }, { id: 2, name: '营地' }],
    actions: [{ id: 1, state: 0, results: [[2, 0, true], [1, 0, true]] }],
    goals: [2], failure: [1], query: [0, 3],
  };
  const { model, sol } = solveSample(raw);
  const q = E.queryReport(model, sol, 0, 3);
  assert.equal(q.verdict, 'lose');
  assert.equal(q.counterexamples[0].witness.kind, 'fail-state');
  const step = E.walkWitnessStep(model, sol, 0, 3, 0);
  assert.equal(step.status, 'failed');
  assert.equal(step.terminal.stateId, 1);
});

test('failure 状态即使自己有出边能到目标，进入它仍判失败（回归 seed284 泄漏）', () => {
  const raw = {
    states: [{ id: 0, name: '路口' }, { id: 1, name: '断崖' }, { id: 2, name: '营地' }],
    actions: [
      { id: 1, state: 0, results: [[2, 0, true], [1, 0, true]] }, // 一支直达，一支进 failure
      { id: 9, state: 1, results: [[2, 0, true]] },                // failure 状态的出边绝不能执行
    ],
    goals: [2], failure: [1], query: [0, 0],
  };
  const { model, sol } = solveSample(raw);
  assert.equal(sol.dist[1 * 8 + 0], E.INF, 'failure 位置必须恒为 INF');
  const q0 = E.queryReport(model, sol, 0, 0);
  assert.equal(q0.verdict, 'lose');
  assert.equal(q0.counterexamples[0].witness.kind, 'fail-state');
  const q1 = E.queryReport(model, sol, 1, 0);
  assert.equal(q1.verdict, 'fail-terminal');
  assert.equal(q1.steps, null);
});

test('同最小步数按操作编号选择（与数组顺序无关）', () => {
  const raw = {
    states: [{ id: 0, name: '起点' }, { id: 9, name: '目标' }],
    actions: [
      { id: 5, state: 0, results: [[9, 0, true]] },
      { id: 2, state: 0, results: [[9, 0, true]] },
      { id: 9, state: 0, results: [[9, 0, true]] },
    ],
    goals: [9], failure: [], query: [0, 0],
  };
  const { model, sol } = solveSample(raw);
  const q = E.queryReport(model, sol, 0, 0);
  assert.equal(q.steps, 1);
  assert.equal(q.actionId, 2); // 编号最小
});

test('撤空操作（结果全停用）不可选；若状态只有它则无保证且证书不含它', () => {
  const raw = {
    states: [{ id: 0, name: '起点' }, { id: 1, name: '目标' }],
    actions: [
      { id: 1, state: 0, results: [[1, 0, false], [1, 1, false]] },
      { id: 2, state: 0, results: [[1, 0, true]] },
    ],
    goals: [1], failure: [], query: [0, 0],
  };
  const { model, sol } = solveSample(raw);
  assert.equal(model.counts.emptyActions, 1);
  const q = E.queryReport(model, sol, 0, 0);
  assert.equal(q.verdict, 'win');
  assert.equal(q.actionId, 2); // 撤空的 #1 不参与
  // 把唯一有效操作也停用
  raw.actions[1].results[0][2] = false;
  const m2 = E.normalize(raw).model;
  const s2 = E.solve(m2);
  const q2 = E.queryReport(m2, s2, 0, 0);
  assert.equal(q2.verdict, 'lose');
  assert.deepEqual(q2.counterexamples, []); // 没有可选操作
});

test('坏引用被精确定位且 normalize 返回 model=null', () => {
  const raw = {
    states: [{ id: 0, name: 'A' }],
    actions: [{ id: 7, state: 0, results: [[99, 0, true]] }],
    goals: [0], failure: [], query: [0, 0],
  };
  const { model, issues } = E.normalize(raw);
  assert.equal(model, null);
  const err = issues.find((i) => i.code === E.CODE.RESULT_BAD_TARGET);
  assert.ok(err);
  assert.equal(err.loc.actionId, 7);
  assert.equal(err.loc.resultIndex, 0);
  assert.equal(err.loc.ref, 99);
  assert.match(err.message, /99/);
});

test('goals 与 failure 交集报错', () => {
  const raw = {
    states: [{ id: 0, name: 'A' }],
    actions: [], goals: [0], failure: [0], query: [0, 0],
  };
  const { issues } = E.normalize(raw);
  assert.ok(issues.some((i) => i.code === E.CODE.GOAL_FAILURE_OVERLAP));
});

test('JSON 语法错误给出行列；路径定位器能找到 results 目标引用区间', () => {
  const text = '{"states":[{"id":0}],"actions":[{"id":1,"state":0,"results":[[42,0,true]]}],"goals":[0]}';
  const parsed = E.parseJsonText(text + '}', ); // 多一个 } 制造语法错误
  assert.ok(parsed.error);
  assert.ok(parsed.error.line >= 1);
  const loc = E.locateJsonPath(text, 'actions[0].results[0][0]');
  assert.ok(loc);
  assert.equal(text.slice(loc.start, loc.end), '42');
});

// ---- 朴素参考求解器：同步分层不动点，用于随机对拍 ----
function bruteSolve(model) {
  const T = model.ticketLevels;
  const N = model.states.length;
  const P = N * T;
  const INF = E.INF;
  let d = new Array(P).fill(INF);
  for (const gsi of model.goalSet) for (let t = 0; t < T; t++) d[gsi * T + t] = 0;
  for (let iter = 0; iter <= P + 5; iter++) {
    const nd = d.slice();
    for (let si = 0; si < N; si++) {
      if (model.goalSet.has(si) || model.failureSet.has(si)) continue; // 目标/终止失败都不执行出边
      for (let t = 0; t < T; t++) {
        let best = INF;
        // 直接从 model.actions 找源状态为 si 的操作
        for (const a of model.actions) {
          if (a.stateSi !== si) continue;
          const enabled = a.results.filter((r) => r.enabled);
          if (enabled.length === 0) continue; // 撤空操作不可选
          let h = -1, ok = true;
          for (const r of enabled) {
            if (r.cost > t || r.toSi < 0 || model.failureSet.has(r.toSi)) { ok = false; break; }
            const cd = d[r.toSi * T + (t - r.cost)];
            if (cd === INF) { ok = false; break; }
            if (cd > h) h = cd;
          }
          if (ok) best = Math.min(best, h + 1);
        }
        if (best < nd[si * T + t]) nd[si * T + t] = best;
      }
    }
    let changed = false;
    for (let p = 0; p < P; p++) if (nd[p] !== d[p]) { changed = true; break; }
    d = nd;
    if (!changed) break;
  }
  return d;
}

function randomRaw(seed) {
  let s = seed >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const ri = (n) => Math.floor(rnd() * n);
  const N = 1 + ri(6);
  const states = Array.from({ length: N }, (_, i) => ({ id: i, name: `S${i}` }));
  const G = 1 + ri(2);
  const goals = Array.from({ length: G }, () => ri(N));
  const F = rnd() < 0.5 ? 1 : 0;
  const failure = [];
  for (let i = 0; i < F; i++) { const f = ri(N); if (!goals.includes(f) && !failure.includes(f)) failure.push(f); }
  const A = 1 + ri(12);
  const actions = [];
  for (let ai = 0; ai < A; ai++) {
    const nres = ri(4); // 0..3
    const results = [];
    for (let j = 0; j < nres; j++) {
      results.push([ri(N), ri(4), rnd() < 0.85]);
    }
    actions.push({ id: 100 + ai, state: ri(N), results });
  }
  return { states, actions, goals: [...new Set(goals)], failure, query: [ri(N), ri(8)] };
}

test('随机小图对拍：引擎距离 == 朴素分层不动点；负位置每个可选操作都有坏见证', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const raw = randomRaw(seed);
    const { model, issues } = E.normalize(raw);
    const errs = issues.filter((i) => i.level === 'error');
    assert.deepEqual(errs, [], `seed ${seed} 应合法: ${JSON.stringify(errs)}`);
    const sol = E.solve(model);
    const ref = bruteSolve(model);
    for (let p = 0; p < model.states.length * 8; p++) {
      assert.equal(sol.dist[p], ref[p], `seed ${seed} p=${p} engine=${sol.dist[p]} ref=${ref[p]}`);
    }
    // 策略自检：有限位置策略操作 cand == dist；无保证位置每个可选操作都有坏见证
    for (let si = 0; si < model.states.length; si++) {
      for (let t = 0; t < 8; t++) {
        const p = si * 8 + t;
        if (model.goalSet.has(si) || model.failureSet.has(si)) continue;
        if (sol.dist[p] !== E.INF) {
          const ai = sol.policy[p];
          assert.ok(ai >= 0, `seed ${seed} win p=${p} 必须有策略`);
          const q = E.queryReport(model, sol, model.states[si].id, t);
          assert.equal(q.steps, sol.dist[p]);
        } else {
          for (const cai of sol.actionsByState[si]) {
            const act = model.actions[cai];
            if (!act.results.some((r) => r.enabled)) continue;
            const w = E.witnessForOp(model, sol, si, t, cai);
            assert.ok(w, `seed ${seed} p=${p} op=${act.id} 必须有反例结果`);
            assert.ok(['fail-tickets', 'fail-state', 'stall'].includes(w.outcome.kind),
              `seed ${seed} witness kind=${w.outcome.kind}`);
          }
        }
      }
    }
    // 统计诊断里不应有策略不一致
    assert.equal(sol.stats.policyMismatch, 0, `seed ${seed} policy mismatch`);
  }
});

test('导出 CSV/报告结构可用', () => {
  const { model, sol } = solveSample(sample);
  const csv1 = E.strategyCsv(model, sol);
  assert.match(csv1, /state_id,state_name,tickets,verdict,steps,policy_action_id/);
  assert.match(csv1, /^0,河边,1,win,2,1/m);
  const csv2 = E.stepsMatrixCsv(model, sol);
  assert.match(csv2, /state_id,state_name,tickets_0/);
  const report = E.buildReport(model, sol, 0, 1, { includeAllCounterexamples: true });
  assert.equal(report.format, 'checkpoint-trap-audit/report-v1');
  assert.equal(report.query.verdict, 'win');
  assert.ok(Array.isArray(report.strategy));
  assert.ok(Array.isArray(report.counterexamplesAll));
});
