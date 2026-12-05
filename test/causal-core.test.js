/* 因果核心测试：node test/causal-core.test.js */
const assert = require('assert');
const C = require('../src/causal-core.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + e.message); process.exitCode = 1; }
}

const SAMPLE = {
  events: [
    { actor: 2, seq: 1, after: [] },
    { actor: 1, seq: 2, after: [[2, 1]] },
    { actor: 1, seq: 1, after: [] },
    { actor: 2, seq: 2, after: [] }
  ],
  caps: { 1: 2, 2: 1 },
  queries: [[[1, 1], [2, 1]], [[2, 1], [1, 2]]]
};

console.log('样例数据（乱序输入）');
test('样例通过校验且无环', () => {
  const r = C.analyze(SAMPLE);
  assert.strictEqual(r.ok, true);
});

test('截面：cap {1:2, 2:1} 下端点 {1:2, 2:1}，共收 3 条（[1,2] 的前置 [2,1] 在界内）', () => {
  const r = C.analyze(SAMPLE);
  assert.strictEqual(r.cut.endpoints.get(1), 2);
  assert.strictEqual(r.cut.endpoints.get(2), 1);
  assert.strictEqual(r.cut.includedCount, 3);
});

test('比较：[1,1] 与 [2,1] 互不可达（concurrent）', () => {
  const r = C.analyze(SAMPLE);
  assert.strictEqual(r.queryResults[0].result, 'concurrent');
});

test('比较：[2,1] 先于 [1,2]（before）', () => {
  const r = C.analyze(SAMPLE);
  assert.strictEqual(r.queryResults[1].result, 'before');
});

test('同一事件比较为 same', () => {
  const r = C.analyze({ events: SAMPLE.events, caps: SAMPLE.caps, queries: [[[1, 1], [1, 1]]] });
  assert.strictEqual(r.queryResults[0].result, 'same');
});

test('本端链：[1,1] 先于 [1,2]（隐式 seq 链）', () => {
  const r = C.analyze({ events: SAMPLE.events, caps: SAMPLE.caps, queries: [[[1, 1], [1, 2]]] });
  assert.strictEqual(r.queryResults[0].result, 'before');
});

console.log('截面收缩与依赖封闭');
test('cap 把前置截掉时，依赖端必须收缩（工作列表）', () => {
  // 端1: [1,1],[1,2 after[2,3]],[1,3]；端2: [2,1],[2,2],[2,3]
  const data = {
    events: [
      { actor: 1, seq: 1 }, { actor: 1, seq: 2, after: [[2, 3]] }, { actor: 1, seq: 3 },
      { actor: 2, seq: 1 }, { actor: 2, seq: 2 }, { actor: 2, seq: 3 }
    ],
    caps: { 1: 3, 2: 1 }
  };
  const r = C.analyze(data);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cut.endpoints.get(2), 1);
  assert.strictEqual(r.cut.endpoints.get(1), 1); // [1,2] 需要 [2,3]，被截；[1,1] 独立保留
  assert.strictEqual(r.cut.includedCount, 2);
});

test('cap=0 的端一条不收，引用它的端同样收缩', () => {
  const data = {
    events: [
      { actor: 1, seq: 1, after: [[2, 1]] },
      { actor: 2, seq: 1 }
    ],
    caps: { 1: 1, 2: 0 }
  };
  const r = C.analyze(data);
  assert.strictEqual(r.cut.endpoints.get(2), 0);
  assert.strictEqual(r.cut.endpoints.get(1), 0);
});

test('依赖链：第一条被截的上限内事件追溯到越界前置', () => {
  // cap {1:3, 2:1}，[1,2] 是端1第一条被截且仍在 cap 内的事件；越界前置 [2,3]（cap2=1）
  const data = {
    events: [
      { actor: 1, seq: 1 }, { actor: 1, seq: 2, after: [[2, 3]] }, { actor: 1, seq: 3 },
      { actor: 2, seq: 1 }, { actor: 2, seq: 2 }, { actor: 2, seq: 3 }
    ],
    caps: { 1: 3, 2: 1 }
  };
  const r = C.analyze(data);
  const chain = C.findDependencyChain(r.model, r.caps, 1, 2, r.cut.endpoints);
  assert.deepStrictEqual(chain.start, [1, 2]);
  assert.deepStrictEqual(chain.terminal, [2, 3]);
  assert.strictEqual(chain.hops.length, 1);
  assert.strictEqual(chain.hops[0].kind, 'cross');
});

test('依赖链：多级本端回退也能追溯到越界根', () => {
  // [1,3 after[2,2]]；cap2=1 使 t2=1，t1 收缩到 2；[1,3] 是首条被截的 cap 内事件
  // 路径 [1,3] ->(cross) [2,2] ->(local) [2,1]? 但 [2,1] 在截面内不是越界；
  // 越界根是 [2,2]（seq2 > cap1），BFS 在 [2,2] 即终止。
  const data = {
    events: [
      { actor: 1, seq: 1 }, { actor: 1, seq: 2 }, { actor: 1, seq: 3, after: [[2, 2]] },
      { actor: 2, seq: 1 }, { actor: 2, seq: 2 }
    ],
    caps: { 1: 3, 2: 1 }
  };
  const r = C.analyze(data);
  assert.strictEqual(r.cut.endpoints.get(1), 2);
  const chain = C.findDependencyChain(r.model, r.caps, 1, 3, r.cut.endpoints);
  assert.deepStrictEqual(chain.terminal, [2, 2]);
  assert.strictEqual(chain.hops[0].kind, 'cross');
});

test('调大 cap 后 recompute 扩大截面', () => {
  const r = C.analyze(SAMPLE);
  const r2 = r.recompute({ 1: 2, 2: 2 });
  assert.strictEqual(r2.cut.includedCount, 4);
});

console.log('拒收：缺项 / 缺口 / 重号 / 自引用 / 成环');
test('显式前置缺项被定位拒收', () => {
  const r = C.analyze({ events: [{ actor: 1, seq: 1, after: [[3, 1]] }], caps: {} });
  assert.strictEqual(r.ok, false);
  assert.ok(r.fatal.some(f => f.msg.includes('[3,1]')));
});

test('本端序号缺口被定位', () => {
  const r = C.analyze({ events: [{ actor: 1, seq: 1 }, { actor: 1, seq: 3 }], caps: {} });
  assert.strictEqual(r.ok, false);
  assert.ok(r.fatal.some(f => f.msg.includes('缺口')));
});

test('重号被定位并指出首次位置', () => {
  const r = C.analyze({
    events: [{ actor: 1, seq: 1 }, { actor: 1, seq: 1 }], caps: {}
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.fatal.some(f => f.msg.includes('重号')));
});

test('after 引用本端被拒收', () => {
  const r = C.analyze({
    events: [{ actor: 1, seq: 1 }, { actor: 1, seq: 2, after: [[1, 1]] }], caps: {}
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.fatal.some(f => f.msg.includes('只能列其他端')));
});

test('成环被定位并给出环上事件（直接互引）', () => {
  // 真环：[1,2 after[2,2]] 且 [2,2 after[1,2]]
  const r = C.analyze({
    events: [
      { actor: 1, seq: 1 }, { actor: 1, seq: 2, after: [[2, 2]] },
      { actor: 2, seq: 1 }, { actor: 2, seq: 2, after: [[1, 2]] }
    ],
    caps: {}
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.fatal[0].msg.includes('环'));
  assert.ok(r.fatal[0].msg.includes('[1,2]'));
  assert.ok(r.fatal[0].msg.includes('[2,2]'));
});

test('成环经本端链也能抓到（无递归爆栈）', () => {
  // [2,1 after[1,3]]，[1,3] 本端链回到 [1,1]；[1,1 after[2,1]] 构成环
  const r = C.analyze({
    events: [
      { actor: 1, seq: 1, after: [[2, 1]] },
      { actor: 1, seq: 2 }, { actor: 1, seq: 3 },
      { actor: 2, seq: 1, after: [[1, 3]] }
    ],
    caps: {}
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.fatal[0].msg.includes('环'));
});

test('12 万长链（单端）不爆栈且无环', () => {
  const events = [];
  for (let s = 1; s <= 120000; s++) events.push({ actor: 1, seq: s, after: [] });
  const r = C.analyze({ events, caps: { 1: 120000 }, queries: [] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cut.includedCount, 120000);
});

test('after 超过 2 个前置被拒收', () => {
  const r = C.analyze({
    events: [
      { actor: 1, seq: 1 }, { actor: 2, seq: 1 }, { actor: 3, seq: 1 },
      { actor: 1, seq: 2, after: [[2, 1], [3, 1], [1, 1]] }
    ],
    caps: {}
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.fatal.some(f => f.msg.includes('最多列 2 个')));
});

test('坏查询逐条标 invalid，不影响整体导入', () => {
  const r = C.analyze({
    events: SAMPLE.events, caps: SAMPLE.caps,
    queries: [[[1, 1], [2, 1]], '坏数据', [[9, 9], [1, 1]]]
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.queryResults[1].result, 'invalid');
  assert.strictEqual(r.queryResults[2].result, 'invalid');
});

test('查询引用不存在的事件标 invalid', () => {
  const r = C.analyze({ events: SAMPLE.events, caps: SAMPLE.caps, queries: [[[5, 1], [1, 1]]] });
  assert.strictEqual(r.queryResults[0].result, 'invalid');
});

console.log('稀疏 H 表路径');
test('端数 × 事件数越过稠密阈值时走稀疏存储，结果与朴素 DFS 一致', () => {
  // DENSE_LIMIT=6,000,000：100 端 × 每端 700 条 = 70,000 节点，V*k=7,000,000 > 阈值
  const k = 100, per = 700;
  const events = [];
  for (let a = 1; a <= k; a++) {
    for (let s = 1; s <= per; s++) {
      const ev = { actor: a, seq: s, after: [] };
      if (s > 1 && a > 1 && s % 97 === 0) ev.after = [[a - 1, Math.min(s, per)]];
      events.push(ev);
    }
  }
  const val = C.validateInput({ events, caps: {}, queries: [] });
  assert.strictEqual(val.fatal.length, 0);
  const model = C.buildModel(val.parsed);
  assert.strictEqual(model.cycle, null);
  const reach = C.buildReachability(model);
  assert.strictEqual(reach.dense, false);

  // 与朴素 DFS 对照 100 个随机查询
  const qs = [];
  let seed = 42;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 100; i++) {
    qs.push([
      [1 + Math.floor(rnd() * k), 1 + Math.floor(rnd() * per)],
      [1 + Math.floor(rnd() * k), 1 + Math.floor(rnd() * per)]
    ]);
  }
  const naive = (u, v) => {
    const target = model.idToNode.get(C.idOf(u[0], u[1])).index;
    const stk = [model.idToNode.get(C.idOf(v[0], v[1])).index];
    const seen = new Set(stk);
    while (stk.length) {
      const x = stk.pop();
      if (x === target) return true;
      for (const p of model.parents[x]) if (!seen.has(p)) { seen.add(p); stk.push(p); }
    }
    return false;
  };
  for (const q of qs) {
    const u = model.idToNode.get(C.idOf(q[0][0], q[0][1]));
    const v = model.idToNode.get(C.idOf(q[1][0], q[1][1]));
    const gotAB = reach.reaches(u, v), gotBA = reach.reaches(v, u);
    assert.strictEqual(gotAB, naive(q[0], q[1]), '稀疏 reaches A->B 错误 ' + JSON.stringify(q));
    assert.strictEqual(gotBA, naive(q[1], q[0]), '稀疏 reaches B->A 错误 ' + JSON.stringify(q));
  }
});

console.log('最优性：随机小图暴力穷举对照');
test('20 个随机小图上，工作列表解 = 穷举的最大可行截面', () => {
  for (let seed = 0; seed < 20; seed++) {
    let s = seed * 97 + 13;
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const k = 2 + Math.floor(rnd() * 3);
    const per = 2 + Math.floor(rnd() * 4);
    const events = [];
    for (let a = 1; a <= k; a++) {
      for (let seq = 1; seq <= per; seq++) {
        const ev = { actor: a, seq, after: [] };
        if (seq > 1 && rnd() < 0.5) {
          const b = 1 + Math.floor(rnd() * (k - 1));
          const other = b >= a ? b + 1 : b;
          if (other <= k) ev.after = [[other, 1 + Math.floor(rnd() * per)]];
        }
        events.push(ev);
      }
    }
    const val = C.validateInput({ events, caps: {}, queries: [] });
    if (val.fatal.length) continue; // 随机出缺项/环就跳过
    const model = C.buildModel(val.parsed);
    if (model.cycle) continue;
    const req = C.buildCutRequirements(model);
    const caps = {};
    for (let a = 1; a <= k; a++) caps[a] = 1 + Math.floor(rnd() * per);
    const got = C.computeCut(model, caps, req);

    // 穷举所有端点向量
    let bestTotal = -1;
    const ranges = model.actors.map(a => {
      const max = Math.min(caps[a], got.maxSeq.get(a));
      const arr = [];
      for (let x = 0; x <= max; x++) arr.push(x);
      return arr;
    });
    const vec = ranges.map(() => 0);
    const idx = model.actors.map((a, i) => i);
    function feasible(vec) {
      for (const n of model.nodes) {
        const ai = model.actorIdx.get(n.actor);
        if (n.seq > vec[ai]) continue;
        for (const [b, r] of n.after) {
          if (r > vec[model.actorIdx.get(b)]) return false;
        }
      }
      return true;
    }
    (function enumVec(d) {
      if (d === k) {
        if (feasible(vec)) {
          const total = vec.reduce((x, y) => x + y, 0);
          if (total > bestTotal) bestTotal = total;
        }
        return;
      }
      for (const v of ranges[d]) { vec[d] = v; enumVec(d + 1); }
    })(0);
    assert.strictEqual(got.includedCount, bestTotal,
      'seed ' + seed + '：工作列表 ' + got.includedCount + ' ≠ 穷举最优 ' + bestTotal);
    // 工作列表解自身必须可行
    for (const a of idx) assert.ok(feasibleAtVec(model, got.endpoints, a));
  }
  function feasibleAtVec(model, endpoints, _a) {
    for (const n of model.nodes) {
      if (n.seq > endpoints.get(n.actor)) continue;
      for (const [b, r] of n.after) {
        if (r > endpoints.get(b)) return false;
      }
    }
    return true;
  }
});

console.log('12 万条规模性能');
test('12 万事件 + 3 万查询在合理时间内完成且结果正确', () => {
  const k = 8;
  const perActor = 15000; // 12 万事件
  const events = [];
  for (let a = 1; a <= k; a++) {
    for (let s = 1; s <= perActor; s++) {
      const ev = { actor: a, seq: s };
      if (s > 1 && a > 1 && Math.random() < 0.35) {
        const b = 1 + Math.floor(Math.random() * (a - 1));
        const r = 1 + Math.floor(Math.random() * s);
        ev.after = [[b, r]];
      } else {
        ev.after = [];
      }
      events.push(ev);
    }
  }
  // 打乱输入顺序，模拟多端日志拼接乱序
  for (let i = events.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [events[i], events[j]] = [events[j], events[i]];
  }
  const caps = {};
  for (let a = 1; a <= k; a++) caps[a] = 5000 + Math.floor(Math.random() * 9000);
  const queries = [];
  for (let i = 0; i < 30000; i++) {
    const a1 = 1 + Math.floor(Math.random() * k), s1 = 1 + Math.floor(Math.random() * perActor);
    const a2 = 1 + Math.floor(Math.random() * k), s2 = 1 + Math.floor(Math.random() * perActor);
    queries.push([[a1, s1], [a2, s2]]);
  }
  const data = { events, caps, queries };

  const t0 = Date.now();
  const r = C.analyze(data);
  const t1 = Date.now();
  assert.strictEqual(r.ok, true, '大规模数据应通过校验');
  console.log('    analyze 耗时 ' + (t1 - t0) + 'ms，稠密 H=' + r.reach.dense +
    '，截面事件 ' + r.cut.includedCount + '/' + events.length);

  // 截面向下封闭：截面内任何事件的父节点必须也在截面内
  const ep = r.cut.endpoints;
  const inCut = (n) => n.seq <= ep.get(n.actor);
  let checked = 0;
  for (const n of r.model.nodes) {
    if (!inCut(n)) continue;
    for (const pi of r.model.parents[n.index]) {
      assert.ok(inCut(r.model.nodes[pi]), '截面不封闭：' + n.actor + ',' + n.seq);
    }
    checked++;
  }
  assert.ok(checked > 0);

  // 最优性（不动点角度）：端点处每个端再 +1（若还有事件且未触 cap）必破坏可行性
  const feasibleAt = (a, s) => {
    for (const n of r.model.nodes) {
      if (n.actor !== a || n.seq > s) continue;
      for (const [b, rr] of n.after) {
        if (rr > ep.get(b)) return false;
      }
    }
    return true;
  };
  for (const a of r.model.actors) {
    if (ep.get(a) < r.cut.maxSeq.get(a) && ep.get(a) < caps[a]) {
      assert.strictEqual(feasibleAt(a, ep.get(a) + 1), false,
        '端 ' + a + ' 端点 ' + ep.get(a) + ' 还能继续扩大，非最大');
    }
  }

  // 抽样 200 条查询，用朴素 DFS 对照 H 表结果
  function naiveReaches(u, v) {
    const target = r.model.idToNode.get(C.idOf(u[0], u[1])).index;
    const start = r.model.idToNode.get(C.idOf(v[0], v[1])).index;
    const seen = new Set([start]);
    const stk = [start];
    while (stk.length) {
      const x = stk.pop();
      if (x === target) return true;
      for (const p of r.model.parents[x]) {
        if (!seen.has(p)) { seen.add(p); stk.push(p); }
      }
    }
    return false;
  }
  for (let i = 0; i < 200; i++) {
    const q = queries[i];
    let expect;
    if (q[0][0] === q[1][0] && q[0][1] === q[1][1]) expect = 'same';
    else if (naiveReaches(q[0], q[1])) expect = 'before';
    else if (naiveReaches(q[1], q[0])) expect = 'after';
    else expect = 'concurrent';
    assert.strictEqual(r.queryResults[i].result, expect,
      '查询 ' + JSON.stringify(q) + ' 期望 ' + expect);
  }

  // recompute 性能
  const caps2 = Object.assign({}, caps);
  caps2[1] = caps[1] - 2000;
  const t2 = Date.now();
  const rr = r.recompute(caps2);
  const t3 = Date.now();
  assert.ok(rr.cut.includedCount <= r.cut.includedCount);
  console.log('    recompute 耗时 ' + (t3 - t2) + 'ms');

  // 依赖链性能：找一条被截的 cap 内事件
  let chainCase = null;
  for (const a of r.model.actors) {
    const t = ep.get(a), cap = caps[a];
    if (t < cap && t < r.cut.maxSeq.get(a)) { chainCase = [a, t + 1]; break; }
  }
  if (chainCase) {
    const t4 = Date.now();
    const chain = C.findDependencyChain(r.model, caps, chainCase[0], chainCase[1], ep);
    const t5 = Date.now();
    assert.ok(chain && chain.terminal[1] > caps[chain.terminal[0]]);
    console.log('    依赖链 ' + chain.hops.length + ' 跳，耗时 ' + (t5 - t4) + 'ms，' +
      '终点 [' + chain.terminal + ']');
  }
});

console.log('\n' + (process.exitCode ? '存在失败用例' : '全部 ' + passed + ' 项通过'));
