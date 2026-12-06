/*
 * 引擎测试：验收点场景 + 随机图区间算法 vs 逐边暴力 Dijkstra 对拍。
 * 运行：node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/engine.js');

/* ---------------- 工具 ---------------- */

function shuffle(arr, rand) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function mulberry32(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
// 把 roads 记录顺序打乱（id 不变），验证结果与记录次序无关
function withShuffledRoads(data, seed) {
  return { ...data, roads: shuffle(data.roads, mulberry32(seed)) };
}
function rowByClosureId(res, id) {
  return res.rows.find((r) => String(r.closureId) === String(id));
}

/* ---------------- 验收点 2：同费字典序 (2,90) vs (3,1) ---------------- */

function tieBreakGraph() {
  return {
    start: 'S', end: 'T',
    nodes: [
      { id: 'S', xy: [0, 0] }, { id: 'P', xy: [1, 1] },
      { id: 'Q', xy: [1, -1] }, { id: 'T', xy: [2, 0] },
    ],
    roads: [
      { id: 2, a: 'S', b: 'P', cost: 1 },
      { id: 90, a: 'P', b: 'T', cost: 1 },
      { id: 3, a: 'S', b: 'Q', cost: 1 },
      { id: 1, a: 'Q', b: 'T', cost: 1 },
    ],
  };
}

test('验收2: 同费路线 (2,90) 胜 (3,1)，且与路段记录次序无关', () => {
  const r1 = E.analyze(tieBreakGraph());
  assert.equal(r1.baseline.cost, 2);
  assert.deepEqual(r1.baseline.roadIds, [2, 90]);

  for (const seed of [1, 2, 3, 42, 99]) {
    const r2 = E.analyze(withShuffledRoads(tieBreakGraph(), seed));
    assert.deepEqual(r2.baseline.roadIds, [2, 90], `shuffle seed ${seed} 改变了基线`);
    assert.equal(r2.baseline.cost, 2);
    // 表行数 = 基线长度 2，且两种封闭的费用都可算（封闭首段后走另一条）
    assert.equal(r2.rows.length, 2);
  }
});

/* ---------------- 验收点 3：平行便宜路 + 断连 ---------------- */

function parallelGraph() {
  return {
    start: 'S', end: 'T',
    nodes: [
      { id: 'S', xy: [0, 0] }, { id: 'A', xy: [2, 0] }, { id: 'T', xy: [4, 0] },
    ],
    roads: [
      { id: 1, a: 'S', b: 'A', cost: 1 }, // 便宜基线
      { id: 2, a: 'S', b: 'A', cost: 3 }, // 贵平行
      { id: 3, a: 'A', b: 'T', cost: 1 }, // 唯一 A-T
    ],
  };
}

test('验收3: 封便宜平行路选贵平行费用4；封 A-T 不可达', () => {
  const data = parallelGraph();
  const res = E.analyze(data);
  assert.deepEqual(res.baseline.roadIds, [1, 3]);
  assert.equal(res.baseline.cost, 2);
  assert.equal(res.rows.length, 2);

  const rCheap = rowByClosureId(res, 1);
  assert.equal(rCheap.reachable, true);
  assert.equal(rCheap.cost, 4);
  assert.equal(rCheap.delta, 2);

  const detourCheap = E.computeDetour(E.normalizeGraph(data), res, rCheap.closureRid);
  assert.equal(detourCheap.reachable, true);
  assert.equal(detourCheap.cost, 4);
  assert.deepEqual(detourCheap.roadIds, [2, 3]);
  assert.equal(detourCheap.leave.nodeId, 'S');
  assert.equal(detourCheap.rejoin.nodeId, 'A');

  const rAT = rowByClosureId(res, 3);
  assert.equal(rAT.reachable, false);
  assert.equal(rAT.cost, null);
  const detourAT = E.computeDetour(E.normalizeGraph(data), res, rAT.closureRid);
  assert.equal(detourAT.reachable, false);
  assert.deepEqual(detourAT.roadIds, []);

  // 记录次序打乱结论不变
  const resShuf = E.analyze(withShuffledRoads(parallelGraph(), 7));
  assert.equal(rowByClosureId(resShuf, 1).cost, 4);
  assert.equal(rowByClosureId(resShuf, 3).reachable, false);
});

/* ---------------- 验收点 4：等费改道，编号决定离开/回接位置 ---------------- */

// 基线 S-A-B-C-T 每段费用 1；S-X-C：S-X=1, X-C=4；A-Y-C：A-Y=2, Y-C=2
function detourTieGraph(sxId, saId) {
  return {
    start: 'S', end: 'T',
    nodes: [
      { id: 'S', xy: [0, 0] }, { id: 'A', xy: [2, 0] }, { id: 'B', xy: [4, 0] },
      { id: 'C', xy: [6, 0] }, { id: 'T', xy: [8, 0] },
      { id: 'X', xy: [3, 2.5] }, { id: 'Y', xy: [4, -2.5] },
    ],
    roads: [
      { id: saId, a: 'S', b: 'A', cost: 1 },
      { id: 11, a: 'A', b: 'B', cost: 1 },
      { id: 12, a: 'B', b: 'C', cost: 1 }, // 被封闭的 B-C
      { id: 13, a: 'C', b: 'T', cost: 1 },
      { id: sxId, a: 'S', b: 'X', cost: 1 },
      { id: 14, a: 'X', b: 'C', cost: 4 },
      { id: 15, a: 'A', b: 'Y', cost: 2 },
      { id: 16, a: 'Y', b: 'C', cost: 2 },
    ],
  };
}

test('验收4a: S-X 编号更小时，封 B-C 选 S 出 C 回的路线', () => {
  const data = detourTieGraph(1, 10); // SX=1 < SA=10
  const model = E.normalizeGraph(data);
  const res = E.analyzeModel(model);
  assert.deepEqual(res.baseline.roadIds, [10, 11, 12, 13]);
  const row = rowByClosureId(res, 12);
  assert.equal(row.cost, 6); // 两条替代同为 6

  const d = E.computeDetour(model, res, row.closureRid);
  assert.equal(d.reachable, true);
  assert.equal(d.cost, 6);
  assert.deepEqual(d.roadIds, [1, 14, 13]);
  assert.equal(d.leave.nodeId, 'S');
  assert.equal(d.rejoin.nodeId, 'C');
  assert.equal(d.prefixCount, 0);
  assert.equal(d.suffixCount, 1);
  const middleIds = d.edges.filter((e) => e.part === 'middle').map((e) => e.id);
  assert.deepEqual(middleIds, [1, 14]);
});

test('验收4b: 反转编号（SA 更小）后，封 B-C 选 A 出 C 回的路线', () => {
  const data = detourTieGraph(10, 1); // 交换 SX 与 SA 的编号
  const model = E.normalizeGraph(data);
  const res = E.analyzeModel(model);
  // 基线仍是费用 4 的链，但首段编号变成 1
  assert.deepEqual(res.baseline.roadIds, [1, 11, 12, 13]);
  const row = rowByClosureId(res, 12);
  assert.equal(row.cost, 6);

  const d = E.computeDetour(model, res, row.closureRid);
  assert.equal(d.cost, 6);
  assert.deepEqual(d.roadIds, [1, 15, 16, 13]);
  assert.equal(d.leave.nodeId, 'A');
  assert.equal(d.rejoin.nodeId, 'C');
  assert.equal(d.prefixCount, 1);
  assert.equal(d.suffixCount, 1);
});

test('验收4c: 记录次序打乱不影响编号决胜', () => {
  const data = withShuffledRoads(detourTieGraph(1, 10), 123);
  const model = E.normalizeGraph(data);
  const res = E.analyzeModel(model);
  const row = rowByClosureId(res, 12);
  const d = E.computeDetour(model, res, row.closureRid);
  assert.deepEqual(d.roadIds, [1, 14, 13]);
  assert.equal(d.leave.nodeId, 'S');
});

/* ---------------- 样例文件本身 ---------------- */

test('样例 samples/trail-closure-detours.json 的结果符合手工核算', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'trail-closure-detours.json'), 'utf8'));
  const res = E.analyze(data);
  assert.equal(res.startId, '营地');
  assert.equal(res.endId, '灯台');
  assert.equal(res.baseline.cost, 4);
  assert.deepEqual(res.baseline.roadIds, [1, 2]);

  const r1 = rowByClosureId(res, 1);
  assert.equal(r1.cost, 5); // 5(营地-溪边 c3) + 2(c2)
  const d1 = E.computeDetour(E.normalizeGraph(data), res, r1.closureRid);
  assert.deepEqual(d1.roadIds, [5, 2]);
  assert.equal(d1.leave.nodeId, '营地');
  assert.equal(d1.rejoin.nodeId, '溪边');

  const r2 = rowByClosureId(res, 2);
  assert.equal(r2.cost, 6); // 3+4
  const d2 = E.computeDetour(E.normalizeGraph(data), res, r2.closureRid);
  assert.deepEqual(d2.roadIds, [3, 4]);
  assert.equal(d2.leave.nodeId, '营地');
  assert.equal(d2.rejoin.nodeId, '灯台');
});

/* ---------------- 校验与边界 ---------------- */

test('超限与非法费用被拒绝', () => {
  assert.throws(() => E.normalizeGraph({ nodes: [], roads: [] }), /nodes/);
  const bigNodes = Array.from({ length: 30001 }, (_, i) => ({ id: i, xy: [i, 0] }));
  assert.throws(() => E.analyze({ nodes: bigNodes, roads: [] }), /超过上限 30000/);
  const bigRoads = Array.from({ length: 120001 }, (_, i) => ({ id: i + 1, a: 0, b: 1, cost: 1 }));
  assert.throws(() => E.analyze({
    nodes: [{ id: 0, xy: [0, 0] }, { id: 1, xy: [1, 0] }], roads: bigRoads,
  }), /超过上限 120000/);
  assert.throws(() => E.analyze({
    nodes: [{ id: 'S', xy: [0, 0] }, { id: 'T', xy: [1, 0] }],
    roads: [{ id: 1, a: 'S', b: 'T', cost: 0 }],
  }), /正整数/);
  assert.throws(() => E.analyze({
    nodes: [{ id: 'S', xy: [0, 0] }],
    roads: [{ id: 1, a: 'S', b: 'X', cost: 1 }],
  }), /不在 nodes/);
});

test('起终点相同：空基线、空表、不报错', () => {
  const data = parallelGraph();
  const res = E.analyzeModel(E.normalizeGraph(data), { startId: 'S', endId: 'S' });
  assert.equal(res.sameEndpoint, true);
  assert.equal(res.baseline.cost, 0);
  assert.equal(res.rows.length, 0);
});

test('全图断连：基线不可达，表为空', () => {
  const res = E.analyze({
    start: 'S', end: 'T',
    nodes: [{ id: 'S', xy: [0, 0] }, { id: 'A', xy: [1, 0] }, { id: 'T', xy: [2, 0] }],
    roads: [{ id: 1, a: 'S', b: 'A', cost: 1 }],
  });
  assert.equal(res.reachable, false);
  assert.equal(res.baseline, null);
  assert.equal(res.rows.length, 0);
});

/* ---------------- 随机对拍：区间表 == 逐边封闭暴力 Dijkstra ---------------- */

function randomGraph(seed) {
  const rand = mulberry32(seed);
  const n = 2 + Math.floor(rand() * 9); // 2..10 节点
  const nodeIds = Array.from({ length: n }, (_, i) => `n${i}`);
  const nodes = nodeIds.map((id, i) => ({
    id,
    xy: [Math.round(rand() * 100) / 10, Math.round(rand() * 100) / 10],
  }));
  const m = 1 + Math.floor(rand() * 26); // 1..26 条路
  const roads = [];
  for (let i = 0; i < m; i++) {
    let a = Math.floor(rand() * n);
    let b = Math.floor(rand() * n);
    if (a === b) b = (b + 1 + Math.floor(rand() * (n - 1))) % n; // 避免自环
    roads.push({ id: i + 1, a: nodeIds[a], b: nodeIds[b], cost: 1 + Math.floor(rand() * 5) });
  }
  const s = nodeIds[Math.floor(rand() * n)];
  const t = nodeIds[Math.floor(rand() * n)];
  return { start: s, end: t, nodes, roads };
}

test('随机图对拍：快速费用表与逐边暴力一致（3000 张）', { timeout: 120000 }, () => {
  let checkedRows = 0;
  let connected = 0;
  for (let seed = 1; seed <= 3000; seed++) {
    const data = randomGraph(seed);
    const model = E.normalizeGraph(data);
    const res = E.analyzeModel(model);
    if (!res.reachable) continue;
    connected++;

    // 基线本身必须等于全图字典序最短路（再独立跑一次参考实现路径选择）
    const full = E.dijkstra(model, res.sIdx, -1);
    const fullT = E.dijkstra(model, res.tIdx, -1);
    const refBase = E.lexShortest(model, res.sIdx, res.tIdx, -1, full.dist, fullT.dist);
    assert.deepEqual(res.baseline.rids, refBase.rids, `seed ${seed} 基线不一致`);

    for (const row of res.rows) {
      checkedRows++;
      const brute = E.dijkstra(model, res.sIdx, row.closureRid);
      const bruteCost = Number.isFinite(brute.dist[res.tIdx]) ? brute.dist[res.tIdx] : null;
      assert.equal(row.cost, bruteCost,
        `seed ${seed} 行 closure=${row.closureId}: 快速=${row.cost} 暴力=${bruteCost}`);

      // 点击改道的费用也必须等于该表行，且路径确实不使用被封路段
      const d = E.computeDetour(model, res, row.closureRid);
      if (bruteCost === null) {
        assert.equal(d.reachable, false, `seed ${seed} 应不可达`);
      } else {
        assert.equal(d.reachable, true);
        assert.equal(d.cost, bruteCost, `seed ${seed} 改道费用不符`);
        assert.ok(!d.rids.includes(row.closureRid), `seed ${seed} 改道仍使用封闭路段`);
        // 离开/回接节点必须在基线上
        assert.ok(res.baseline.verts.includes(d.leave.nodeIdx));
        assert.ok(res.baseline.verts.includes(d.rejoin.nodeIdx));
      }
    }
  }
  assert.ok(connected > 2000, `连通随机图过少：${connected}`);
  console.log(`  随机对拍：${connected} 张连通图，${checkedRows} 个基线行全部一致`);
});

test('随机图（记录次序打乱）结果不变', { timeout: 60000 }, () => {
  for (let seed = 10001; seed <= 10500; seed++) {
    const data = randomGraph(seed);
    const a = E.analyze(data);
    const b = E.analyze(withShuffledRoads(data, seed + 99999));
    if (!a.reachable) continue;
    assert.deepEqual(a.baseline.roadIds, b.baseline.roadIds, `seed ${seed} 基线编号序列随记录次序变化`);
    const costById = (res) => new Map(res.rows.map((r) => [String(r.closureId), r.cost]));
    const ca = costById(a);
    const cb = costById(b);
    assert.deepEqual([...ca.keys()].sort(), [...cb.keys()].sort(), `seed ${seed} 行集合变化`);
    for (const [id, cost] of ca) assert.equal(cb.get(id), cost, `seed ${seed} 封路 id=${id} 费用随记录次序变化`);
  }
});
