/* Node 测试（与 core 算法结构独立的参考实现做差分对拍） */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../js/core.js');

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('  ✓ ' + name);
}

/* ---------- 参考实现：独立 BFS 建图 + Bellman-Ford 最长路（循环 V 轮） ---------- */

function refBuild(model, disabled) {
  const M = model.materials.length;
  const key = (v) => v.join('|');
  const invs = [model.start.slice()];
  const map = new Map([[key(model.start), 0]]);
  const edges = [];
  for (let h = 0; h < invs.length; h++) {
    const s = invs[h];
    for (const r of model.recipes) {
      if (disabled.has(r.id)) continue;
      if (r.need.some((n, i) => s[i] < n)) continue;
      if (r.take.some((t, i) => s[i] < t)) continue;
      const t = s.map((x, i) => x - r.take[i] + r.give[i]);
      if (t.some((x, i) => x < 0 || x > model.caps[i])) continue;
      const k = key(t);
      let v = map.get(k);
      if (v === undefined) { v = invs.length; map.set(k, v); invs.push(t); }
      edges.push([h, v, r.coins, r.id]);
    }
  }
  return { invs, edges };
}

function refAnalyze(model, disabled) {
  const { invs, edges } = refBuild(model, disabled);
  const V = invs.length;
  // 双缓冲 Bellman-Ford 最长路，只按币差松弛；独立于被测核心的实现
  let prev = new Array(V).fill(null);
  prev[0] = 0;
  let par = new Array(V).fill(-1);
  let parR = new Array(V).fill(-1);
  let infinite = false;
  for (let round = 0; round < V; round++) {
    const cur = prev.slice();
    const cpar = par.slice();
    const cparR = parR.slice();
    let changed = false;
    for (const [u, v, c, rid] of edges) {
      if (prev[u] === null) continue;
      const cand = prev[u] + c;
      if (cur[v] !== null && cand <= cur[v]) continue;
      cur[v] = cand; cpar[v] = u; cparR[v] = rid; changed = true;
      if (round === V - 1) infinite = true;
    }
    prev = cur; par = cpar; parR = cparR;
    if (!changed && round < V - 1) break;
  }
  if (infinite) return { kind: 'infinite', states: V, edges: edges.length };

  // 有限：在最优币差子图上 BFS 分层求最少步数，同层按配方编号字典序最小
  const adj = new Array(V).fill(null).map(() => []);
  for (const [u, v, c, rid] of edges) {
    if (prev[u] !== null && prev[u] + c === prev[v]) adj[u].push([v, rid]);
  }
  const reached = new Uint8Array(V);
  reached[0] = 1;
  const layer = [[0]];
  const pNode = new Array(V).fill(-1);
  const pRecipe = new Array(V).fill(-1);
  const seqOf = (v) => {
    const out = [];
    while (pNode[v] !== -1) { out.push(pRecipe[v]); v = pNode[v]; }
    return out.reverse();
  };
  for (let s = 0; layer[s] && layer[s].length; s++) {
    const nxt = [];
    for (const u of layer[s]) {
      for (const [v, rid] of adj[u]) {
        if (reached[v]) {
          if (pNode[v] !== -1) {
            const a = seqOf(u).concat(rid);
            const b = seqOf(v);
            let less = false;
            for (let k = 0; k < a.length; k++) {
              if (a[k] !== b[k]) { less = a[k] < b[k]; break; }
            }
            if (less) { pNode[v] = u; pRecipe[v] = rid; }
          }
          continue;
        }
        reached[v] = 1; pNode[v] = u; pRecipe[v] = rid; nxt.push(v);
      }
    }
    layer[s + 1] = nxt;
  }

  let best = 0;
  for (let v = 1; v < V; v++) {
    if (prev[v] === null) continue;
    if (prev[v] > prev[best]) { best = v; continue; }
    if (prev[v] < prev[best]) continue;
    const sa = seqOf(v).length, sb = seqOf(best).length;
    if (sa < sb) { best = v; continue; }
    if (sa === sb) {
      const a = seqOf(v), b = seqOf(best);
      for (let k = 0; k < a.length; k++) {
        if (a[k] !== b[k]) { if (a[k] < b[k]) best = v; break; }
      }
    }
  }
  return { kind: 'finite', states: V, edges: edges.length, coins: prev[best], steps: seqOf(best).length, seq: seqOf(best) };
}

/* ---------- 回放校验：任何结论都按初始库存逐步复算 ---------- */

function replay(model, seq) {
  let inv = model.start.slice();
  let coins = 0;
  for (const id of seq) {
    const r = model.recipes.find((x) => x.id === id);
    for (let i = 0; i < inv.length; i++) {
      assert.ok(inv[i] >= r.need[i], '回放：催化门槛不满足');
      assert.ok(inv[i] >= r.take[i], '回放：材料不足');
      inv[i] = inv[i] - r.take[i] + r.give[i];
      assert.ok(inv[i] >= 0 && inv[i] <= model.caps[i], '回放：超仓');
    }
    coins += r.coins;
  }
  return { inv, coins };
}

/* ---------- 随机模型 ---------- */

function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randModel(rng) {
  const M = 1 + Math.floor(rng() * 4);
  const caps = Array.from({ length: M }, () => 1 + Math.floor(rng() * 4));
  const start = caps.map((c) => Math.floor(rng() * (c + 1)));
  const names = Array.from({ length: M }, (_, i) => '材' + (i + 1));
  const n = 1 + Math.floor(rng() * 8);
  const recipes = [];
  for (let id = 1; id <= n; id++) {
    const vec = () => Array.from({ length: M }, () => Math.floor(rng() * 3));
    recipes.push({
      id,
      need: vec(),
      take: vec(),
      give: vec(),
      coins: Math.floor(rng() * 5) - 2,
    });
  }
  return { materials: names, caps, start, recipes };
}

/* =================================================================== */

console.log('一、固定用例');

check('样例文件可解析，结论为有限方案', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'workshop-cycles.json'), 'utf8'));
  const { model } = C.validateModel(raw);
  const res = C.analyze(model, new Set());
  assert.equal(res.kind, 'finite');
  assert.equal(res.coins, 3);
  assert.equal(res.steps, 3);
  assert.deepEqual(res.recipes, [1, 2, 2]); // r1: [1,0]->[0,2] -1；r2 连做两次各 +2
  replay(model, res.recipes);
});

check('正币自循环报无限并给出进场+循环', () => {
  const data = {
    materials: ['A'], caps: [2], start: [1],
    recipes: [
      { id: 1, need: [0], take: [1], give: [1], coins: 2 }, // 同库存循环 +2
      { id: 2, need: [0], take: [1], give: [0], coins: 5 },
    ],
  };
  const { model } = C.validateModel(data);
  const res = C.analyze(model, new Set());
  assert.equal(res.kind, 'infinite');
  assert.deepEqual(res.cycle.recipes, [1]);
  assert.equal(res.cycle.coinSum, 2);
  assert.deepEqual(res.cycle.startInv, res.cycle.endInv);
  replay(model, res.entry.recipes);
});

check('需要进场的正币循环（循环节点非初始库存）', () => {
  const data = {
    materials: ['A'], caps: [3], start: [0],
    recipes: [
      { id: 1, need: [0], take: [0], give: [1], coins: -1 }, // 0->1
      { id: 2, need: [1], take: [1], give: [2], coins: 3 },  // 1->2
      { id: 3, need: [2], take: [1], give: [0], coins: -1 }, // 2->1，循环 2,3 净 +2
    ],
  };
  const { model } = C.validateModel(data);
  const res = C.analyze(model, new Set());
  assert.equal(res.kind, 'infinite');
  assert.deepEqual(res.entry.recipes, [1]);
  assert.deepEqual(res.cycle.recipes, [2, 3]);
  assert.equal(res.cycle.coinSum, 2);
  assert.deepEqual(res.cycle.startInv, res.cycle.endInv);
});

check('催化门槛 need 不消耗', () => {
  const data = {
    materials: ['A'], caps: [2], start: [1],
    recipes: [{ id: 7, need: [1], take: [0], give: [0], coins: 4 }],
  };
  const { model } = C.validateModel(data);
  const res = C.analyze(model, new Set());
  assert.equal(res.kind, 'infinite'); // 库存不动且每轮 +4
  assert.deepEqual(res.cycle.startInv, [1]);
});

check('门槛不足时不可执行（不可达漏洞不混入）', () => {
  const data = {
    materials: ['A'], caps: [2], start: [0],
    recipes: [{ id: 3, need: [1], take: [0], give: [1], coins: 9 }],
  };
  const { model } = C.validateModel(data);
  const res = C.analyze(model, new Set());
  assert.equal(res.kind, 'finite');
  assert.equal(res.coins, 0);
  assert.equal(res.steps, 0);
  assert.equal(res.stats.states, 1);
});

check('产出超仓不生成转移', () => {
  const data = {
    materials: ['A'], caps: [1], start: [1],
    recipes: [
      { id: 1, need: [0], take: [0], give: [1], coins: 1 }, // 在 [1] 执行超仓；在 [0] 可执行
      { id: 2, need: [0], take: [1], give: [0], coins: 1 }, // [1]->[0]，之后无法回 [1]
    ],
  };
  const { model } = C.validateModel(data);
  // 从初始库存 [1]：r1 超仓被挡，r2 到 [0]；[0] 处 r1 回到 [1] 会形成 +2 循环，
  // 故这里把 r1 在 [0] 的回路也通过禁用验证，单独确认超仓拦截本身：
  const t1 = C.tryRecipe(model, [1], 1);
  assert.equal(t1.ok, false);
  assert.equal(t1.reason, 'capacity');
  // 禁用 r1 后只剩 r2 一条单向边，最优有限方案 = r2 一次 +1
  const res = C.analyze(model, new Set([1]));
  assert.equal(res.kind, 'finite');
  assert.deepEqual(res.recipes, [2]);
  assert.equal(res.coins, 1);
});

check('负币差不挡执行，只计分', () => {
  const data = {
    materials: ['A'], caps: [1], start: [1],
    recipes: [{ id: 1, need: [0], take: [1], give: [0], coins: -5 }],
  };
  const { model } = C.validateModel(data);
  const t = C.tryRecipe(model, [1], 1);
  assert.equal(t.ok, true);
  assert.equal(t.coins, -5);
  const res = C.analyze(model, new Set());
  assert.equal(res.coins, 0); // 空方案优于 -5
});

check('禁用配方后图中不再出现该转移', () => {
  const data = {
    materials: ['A'], caps: [2], start: [0],
    recipes: [
      { id: 1, need: [0], take: [0], give: [1], coins: 9 }, // 被禁用
      { id: 2, need: [0], take: [0], give: [1], coins: 1 }, // 保留：0->1
    ],
  };
  const { model } = C.validateModel(data);
  const res = C.analyze(model, new Set([1]));
  assert.equal(res.kind, 'finite');
  assert.ok(!res.recipes.includes(1));
  assert.deepEqual(res.recipes, [2, 2]);
  assert.equal(res.coins, 2);
});

check('同分先比步数（步数少者胜）', () => {
  // 两条都到库存 [1,1]、都净 +5 的路径：r1+r2 两步 vs r3 一步；所有边单向，无环
  const data = {
    materials: ['A', 'B'], caps: [1, 1], start: [0, 0],
    recipes: [
      { id: 1, need: [0, 0], take: [0, 0], give: [1, 0], coins: 2 },  // ->[1,0] +2
      { id: 2, need: [1, 0], take: [1, 0], give: [1, 1], coins: 3 },  // ->[1,1] +3，累计 +5（两步）
      { id: 3, need: [0, 0], take: [0, 0], give: [1, 1], coins: 5 },  // ->[1,1] +5（一步）
    ],
  };
  const { model } = C.validateModel(data);
  const res = C.analyze(model, new Set());
  assert.equal(res.kind, 'finite');
  assert.equal(res.coins, 5);
  assert.deepEqual(res.recipes, [3]);
  assert.equal(res.steps, 1);
});

check('同币同步比配方编号序列字典序', () => {
  // r1 与 r9 完全等价；每步都可二选一，最优币差下字典序最小序列应全程选 r1
  const data = {
    materials: ['A'], caps: [2], start: [0],
    recipes: [
      { id: 1, need: [0], take: [0], give: [1], coins: 2 }, // 0->1->2
      { id: 9, need: [0], take: [0], give: [1], coins: 2 }, // 与 r1 等价
    ],
  };
  const { model } = C.validateModel(data);
  const res = C.analyze(model, new Set());
  assert.equal(res.coins, 4);
  assert.deepEqual(res.recipes, [1, 1]);
});

check('状态上限抛 STATE_LIMIT 且不产出结论', () => {
  const data = {
    materials: ['A'], caps: [C.LIMITS.MAX_STATES + 5], start: [0],
    recipes: [{ id: 1, need: [0], take: [0], give: [1], coins: 0 }],
  };
  const { model } = C.validateModel(data);
  assert.throws(() => C.analyze(model, new Set()), (e) => e.code === 'STATE_LIMIT');
});

check('转移上限抛 TRANSITION_LIMIT', () => {
  // 3 材料 cap 21 => 22^3 = 10648 种状态（不触 12000 状态上限）；
  // 24 条纯产出/纯消耗配方在大多数库存可执行，转移数越过 72000 上限
  const cap = 21;
  const recipes = [];
  for (let id = 1; id <= 24; id++) {
    const k = (id - 1) % 3;
    const give = [0, 0, 0];
    const take = [0, 0, 0];
    if (id <= 12) give[k] = 1;
    else take[k] = 1;
    recipes.push({ id, need: [0, 0, 0], take, give, coins: 0 });
  }
  const data = { materials: ['A', 'B', 'C'], caps: [cap, cap, cap], start: [10, 10, 10], recipes };
  const { model } = C.validateModel(data);
  try {
    C.analyze(model, new Set());
    assert.fail('应当触发上限');
  } catch (e) {
    assert.equal(e.code, 'TRANSITION_LIMIT');
  }
});

check('非法输入被拒绝（材料超 6、配方超 24、初始超仓、负值）', () => {
  const base = {
    materials: ['A'], caps: [1], start: [0],
    recipes: [{ id: 1, need: [0], take: [0], give: [0], coins: 0 }],
  };
  assert.throws(() => C.validateModel({ ...base, materials: Array(7).fill('x').map((_, i) => 'm' + i),
    caps: Array(7).fill(1), start: Array(7).fill(0) }), /1 到 6/);
  assert.throws(() => C.validateModel({ ...base, recipes: Array.from({ length: 25 }, (_, i) => ({
    id: i + 1, need: [0], take: [0], give: [0], coins: 0 })) }), /24/);
  assert.throws(() => C.validateModel({ ...base, start: [2] }), /初始库存/);
  assert.throws(() => C.validateModel({ ...base, recipes: [{ id: 1, need: [-1], take: [0], give: [0], coins: 0 }] }), /非负整数/);
});

console.log('\n二、随机差分对拍（独立 Bellman-Ford）');

let diffCount = 0;
for (let seed = 1; seed <= 300; seed++) {
  const rng = mulberry32(seed * 7919 + 13);
  const raw = randModel(rng);
  const { model, warnings } = C.validateModel(raw);
  const disabled = new Set();
  if (rng() < 0.4) for (const r of model.recipes) if (rng() < 0.3) disabled.add(r.id);

  const got = C.analyze(model, disabled);
  const ref = refAnalyze(model, disabled);
  assert.equal(got.kind, ref.kind, 'seed=' + seed + ' 无限判定不一致');
  assert.equal(got.stats.states, ref.states, 'seed=' + seed + ' 状态数不一致');
  assert.equal(got.stats.transitions, ref.edges, 'seed=' + seed + ' 转移数不一致');

  if (got.kind === 'finite') {
    assert.equal(got.coins, ref.coins, 'seed=' + seed + ' 最大币差不一致');
    assert.equal(got.steps, ref.steps, 'seed=' + seed + ' 步数不一致');
    assert.deepEqual(got.recipes, ref.seq, 'seed=' + seed + ' 字典序序列不一致');
    const rp = replay(model, got.recipes);
    assert.equal(rp.coins, got.coins, 'seed=' + seed + ' 回放币差不符');
    assert.deepEqual(rp.inv, got.endInv);
  } else {
    // 无限结论必须可复算：进场到达同一点，循环回到该点且净币差为正
    const entry = replay(model, got.entry.recipes);
    assert.deepEqual(entry.inv, got.cycle.startInv, 'seed=' + seed + ' 进场终点不符');
    const cyc = replay({ ...model, start: got.cycle.startInv }, got.cycle.recipes);
    assert.deepEqual(cyc.inv, got.cycle.startInv, 'seed=' + seed + ' 循环未回到同库存');
    assert.ok(cyc.coins > 0, 'seed=' + seed + ' 循环净币差非正');
  }
  diffCount++;
}
console.log('  ✓ ' + diffCount + ' 个随机实例全部与参考实现一致（含回放校验）');

console.log('\n三、压测：满额三材料独立增减的零净循环场景');

{
  // 三材料各 cap=21：22^3 = 10648 种库存（< 12000）
  // 每材料一对增减配方，全部零净循环；每点最多 6 条边，转移 ≈ 63888（< 72000）
  const recipes = [];
  let id = 1;
  for (let k = 0; k < 3; k++) {
    const unit = (j) => (j === k ? 1 : 0);
    recipes.push({ id: id++, need: [0, 0, 0], take: [0, 0, 0].map((_, j) => unit(j)),
      give: [0, 0, 0], coins: 1 });  // 减一 +1
    recipes.push({ id: id++, need: [0, 0, 0], take: [0, 0, 0],
      give: [0, 0, 0].map((_, j) => unit(j)), coins: -1 }); // 加一 -1
  }
  const data = {
    materials: ['铜锭', '丝线', '灵木'], caps: [21, 21, 21], start: [10, 10, 10], recipes,
  };
  const { model } = C.validateModel(data);
  const t0 = Date.now();
  const res = C.analyze(model, new Set());
  const ms = Date.now() - t0;
  assert.equal(res.kind, 'finite', '零净循环不应报无限');
  assert.equal(res.stats.states, 10648);
  assert.ok(res.stats.transitions < C.LIMITS.MAX_TRANSITIONS);
  assert.equal(res.coins, 30); // 把三种材料全减空：各 +10，共 +30
  const rp = replay(model, res.recipes);
  assert.deepEqual(rp.inv, [0, 0, 0]);
  assert.equal(rp.coins, 30);
  console.log('  ✓ 状态 ' + res.stats.states + ' / 转移 ' + res.stats.transitions +
    ' / 用时 ' + ms + ' ms（预算 8000 ms），最优 ' + res.coins + ' 币、' + res.steps + ' 步');
  assert.ok(ms < 8000, '超出 8 秒预算');

  // 同图改为正币循环，应快速报无限
  const pos = JSON.parse(JSON.stringify(data));
  pos.recipes[0].coins = 2; // 减铜 +2、加铜 -1 => 循环净 +1
  const posModel = C.validateModel(pos).model;
  const t1 = Date.now();
  const r2 = C.analyze(posModel, new Set());
  const ms2 = Date.now() - t1;
  assert.equal(r2.kind, 'infinite');
  const cyc = replay({ ...posModel, start: r2.cycle.startInv }, r2.cycle.recipes);
  assert.deepEqual(cyc.inv, r2.cycle.startInv);
  assert.ok(cyc.coins > 0);
  console.log('  ✓ 同图正币变体 ' + ms2 + ' ms 报无限，循环 ' + JSON.stringify(r2.cycle.recipes) +
    ' 净 +' + cyc.coins);
}

console.log('\n全部通过：' + passed + ' 个固定用例 + ' + diffCount + ' 个差分实例 + 压测。');
