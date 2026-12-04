/* 核心算法测试：node test/tide-core.test.js */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../js/tide-core.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.stack || e}`); process.exitCode = 1; }
}

// ---------- 1. 仓库样例：精确 E 矩阵与三条关键裁决路线 ----------
const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'tide-map.json'), 'utf8'));
const parsed = Core.parseMap(sampleRaw, 'samples/tide-map.json');
assert.ok(parsed.ok, (parsed.errors || []).join('; '));
const map = parsed.map;
const E = Core.computeInflow(map);

function E2(r, c) { return E[Core.rcId(r, c, map.width)]; }

test('样例 3×3 进水标高矩阵', () => {
  assert.deepEqual(
    [[0, 1, 3], [1, 1, 4], [2, 2, 5]].map((row, r) => row.map((v, c) => E2(r, c))),
    [[0, 1, 3], [1, 1, 4], [2, 2, 5]]
  );
});

test('样例 level=2 淹情：E<=2 的六格', () => {
  const flood = Core.computeFlood(map, E);
  const floodedCoords = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
    if (flood.flooded[Core.rcId(r, c, 3)]) floodedCoords.push([r, c]);
  assert.deepEqual(floodedCoords, [[0, 0], [0, 1], [1, 0], [1, 1], [2, 0], [2, 1]]);
  assert.equal(flood.floodedCount, 6);
  // 水深 = 水位 - 格底
  assert.equal(flood.depth[Core.rcId(2, 1, 3)], 0); // 2-2，临界等号也算淹
  assert.equal(flood.depth[Core.rcId(0, 0, 3)], 2);
});

test('路线 (0,1)：绕内部低路，3 步，不爬 crest=4 的堤', () => {
  const rt = Core.computeRoute(map, E, 0, 1);
  assert.equal(rt.reachable, true);
  assert.equal(rt.requiredLevel, 1);
  assert.equal(rt.steps, 3);
  assert.deepEqual(rt.cells.map((c) => [c.row, c.col]),
    [[0, 0], [1, 0], [1, 1], [0, 1]]);
  assert.equal(rt.segments.some((s) => s.crest === 4), false);
});

test('路线 (2,1)：两条 3 步等水位路线，从目标起首格 (1,1) < (2,0)', () => {
  const rt = Core.computeRoute(map, E, 2, 1);
  assert.equal(rt.requiredLevel, 2);
  assert.equal(rt.steps, 3);
  assert.deepEqual(rt.cells.map((c) => [c.row, c.col]),
    [[0, 0], [1, 0], [1, 1], [2, 1]]);
  // 裁决顺序（目标 -> 海口）
  assert.deepEqual(rt.fromTarget.map((p) => [p.row, p.col]), [[2, 1], [1, 1], [1, 0], [0, 0]]);
});

test('路线 (1,2)：水位/步数相同下首步 (0,2) 行号更小，选穿堤顶 4 的顶路', () => {
  const rt = Core.computeRoute(map, E, 1, 2);
  assert.equal(rt.requiredLevel, 4);
  assert.equal(rt.steps, 3);
  assert.deepEqual(rt.cells.map((c) => [c.row, c.col]),
    [[0, 0], [0, 1], [0, 2], [1, 2]]);
  const crossed = rt.crossedBarriers || rt.segments.filter((s) => s.crest !== null);
  assert.ok(crossed.some((s) => s.crest === 4 &&
    JSON.stringify(s.from) === JSON.stringify({ row: 0, col: 0 }) &&
    JSON.stringify(s.to) === JSON.stringify({ row: 0, col: 1 })));
});

test('海口格 (0,0) 路线为自身 0 步，进水标高=格底 0', () => {
  const rt = Core.computeRoute(map, E, 0, 0);
  assert.equal(rt.steps, 0);
  assert.equal(rt.requiredLevel, 0);
  assert.deepEqual(rt.cells.map((c) => [c.row, c.col]), [[0, 0]]);
});

test('改堤顶后重算：把唯一堤 crest 降到 1，E 矩阵不变（存在更优绕路）但 (0,1) 出现 1 步路线裁决', () => {
  map.edgeCrest.set(map.barriers[0].key, 1);
  map.barriers[0].crest = 1;
  const E2m = Core.computeInflow(map);
  const rt = Core.computeRoute(map, E2m, 0, 1);
  // 直接穿堤：需求 max(0,1,1)=1，1 步，优于 3 步绕路
  assert.equal(rt.steps, 1);
  assert.deepEqual(rt.cells.map((c) => [c.row, c.col]), [[0, 0], [0, 1]]);
  // 还原
  map.edgeCrest.set(map.barriers[0].key, 4);
  map.barriers[0].crest = 4;
});

// ---------- 2. 随机小图：与暴力枚举所有简单路径做差分 ----------
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 独立暴力参考：枚举每个海口到 T 的所有简单路径，按规格裁决取最优 */
function bruteBest(map, T) {
  const W = map.width, H = map.height, N = map.n;
  const best = { key: null, path: null };
  const consider = (pathIds) => {
    let need = map.heights[pathIds[0]];
    for (let i = 0; i < pathIds.length; i++) {
      need = Math.max(need, map.heights[pathIds[i]]);
      if (i > 0) {
        const u = pathIds[i - 1], v = pathIds[i];
        const crest = map.edgeCrest.get(Core.edgeKey(u, v, N));
        if (crest !== undefined) need = Math.max(need, crest);
      }
    }
    const steps = pathIds.length - 1;
    const seqFromT = pathIds.slice().reverse(); // id 行主序 => (row,col) 字典序
    const key = [need, steps, seqFromT];
    if (!best.key) { best.key = key; best.path = pathIds.slice(); return; }
    const bk = best.key;
    let better = false;
    if (key[0] !== bk[0]) better = key[0] < bk[0];
    else if (key[1] !== bk[1]) better = key[1] < bk[1];
    else {
      for (let i = 0; i < key[2].length; i++) {
        if (key[2][i] !== bk[2][i]) { better = key[2][i] < bk[2][i]; break; }
      }
    }
    if (better) { best.key = key; best.path = pathIds.slice(); }
  };

  for (const s of map.inletIds) {
    const visited = new Array(N).fill(false);
    const path = [s];
    visited[s] = true;
    const dfs = (u) => {
      if (u === T) { consider(path); return; }
      const nb = [];
      Core.neighborsOf(map, u, nb);
      // 固定顺序枚举，结果与顺序无关（全量枚举）
      for (const v of nb) {
        if (visited[v]) continue;
        visited[v] = true; path.push(v);
        dfs(v);
        path.pop(); visited[v] = false;
      }
    };
    dfs(s);
  }
  return best;
}

test('随机 200 张小图（1..3 格）：E 与裁决路线和暴力枚举完全一致', () => {
  const rnd = mulberry32(20261205);
  for (let caseNo = 0; caseNo < 200; caseNo++) {
    const H = 1 + Math.floor(rnd() * 3); // 1..3
    const W = 1 + Math.floor(rnd() * 3);
    const height = [];
    for (let r = 0; r < H; r++) {
      const row = [];
      for (let c = 0; c < W; c++) row.push(Math.floor(rnd() * 7) - 1); // -1..5
      height.push(row);
    }
    const inlets = [];
    const inletCount = 1 + Math.floor(rnd() * Math.min(3, H * W));
    const used = new Set();
    while (inlets.length < inletCount) {
      const id = Math.floor(rnd() * H * W);
      if (used.has(id)) continue;
      used.add(id);
      inlets.push([Math.floor(id / W), id % W]);
    }
    const barriers = [];
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      if (c + 1 < W && rnd() < 0.35)
        barriers.push({ a: [r, c], b: [r, c + 1], crest: Math.floor(rnd() * 8) - 1 });
      if (r + 1 < H && rnd() < 0.35)
        barriers.push({ a: [r, c], b: [r + 1, c], crest: Math.floor(rnd() * 8) - 1 });
    }
    const raw = { height, inlets, barriers, level: Math.floor(rnd() * 8) - 1 };
    const p = Core.parseMap(raw, 'random');
    assert.ok(p.ok, `case ${caseNo} parse: ${(p.errors || []).join('; ')}`);
    const m = p.map;
    const e = Core.computeInflow(m);

    // 每个格都与暴力结果比对 E（暴力最优 need）与路线
    for (let T = 0; T < H * W; T++) {
      const brute = bruteBest(m, T);
      assert.ok(brute.path, `case ${caseNo} T=${T} 应有可达路径`);
      assert.equal(e[T], brute.key[0], `case ${caseNo} T=${T} E mismatch`);
      const rc = Core.idRC(T, W);
      const rt = Core.computeRoute(m, e, rc.r, rc.c);
      assert.ok(rt.reachable);
      assert.deepEqual(rt.ids, brute.path,
        `case ${caseNo} T=(${rc.r},${rc.c}) route mismatch\n core=${JSON.stringify(rt.ids)}\n brute=${JSON.stringify(brute.path)}`);
      assert.equal(rt.steps, brute.key[1]);
      assert.equal(rt.requiredLevel, brute.key[0]);
    }
  }
});

// ---------- 3. 输入校验 ----------
test('校验：非矩形 / 小数标高 / 越界海口 / 非邻接堤边 / 超 512 被拒', () => {
  assert.equal(Core.parseMap({ height: [[1, 2], [3]], inlets: [[0, 0]] }).ok, false);
  assert.equal(Core.parseMap({ height: [[1.5, 2]], inlets: [[0, 0]] }).ok, false);
  assert.equal(Core.parseMap({ height: [[1, 2]], inlets: [[0, 2]] }).ok, false);
  assert.equal(Core.parseMap({
    height: [[0, 0], [0, 0]], inlets: [[0, 0]],
    barriers: [{ a: [0, 0], b: [1, 1], crest: 3 }],
  }).ok, false);
  const big = Array.from({ length: 513 }, () => new Array(513).fill(0));
  assert.equal(Core.parseMap({ height: big, inlets: [[0, 0]] }).ok, false);
  assert.ok(Core.parseMap({
    height: Array.from({ length: 512 }, () => new Array(512).fill(1)),
    inlets: [[0, 0]],
  }).ok);
});

// ---------- 4. 512×512 性能与完整性 ----------
test('512×512：计算与选路在合理时间内完成且路线需求==E', () => {
  const W = 512, H = 512;
  const height = [];
  for (let r = 0; r < H; r++) {
    const row = [];
    for (let c = 0; c < W; c++) row.push((r * 7 + c * 13 + ((r * c) % 5)) % 12);
    height.push(row);
  }
  const barriers = [];
  // 一条纵向堤线（留一个缺口在 r=256）
  for (let r = 0; r < H; r++) {
    if (r !== 256) barriers.push({ a: [r, 255], b: [r, 256], crest: 6 + (r % 3) });
  }
  // 额外随机堤段（确定性）
  const rnd = mulberry32(7);
  for (let i = 0; i < 3000; i++) {
    const r = Math.floor(rnd() * H), c = Math.floor(rnd() * (W - 1));
    if (r === 256 && c === 255) continue;
    barriers.push({ a: [r, c], b: [r, c + 1], crest: 2 + Math.floor(rnd() * 8) });
  }
  const p = Core.parseMap({ height, inlets: [[0, 0], [511, 511]], barriers, level: 4 }, 'stress');
  assert.ok(p.ok, (p.errors || []).slice(0, 5).join('; '));
  const m = p.map;
  const t0 = Date.now();
  const e = Core.computeInflow(m);
  const tE = Date.now() - t0;
  let finite = 0;
  for (let i = 0; i < m.n; i++) if (Number.isFinite(e[i])) finite++;
  assert.equal(finite, m.n);
  const t1 = Date.now();
  const rt = Core.computeRoute(m, e, 300, 400);
  const tR = Date.now() - t1;
  assert.ok(rt.reachable);
  assert.equal(rt.requiredLevel, e[Core.rcId(300, 400, W)]);
  // 路线每段权值不超过 E[T]，且路径连通
  for (const s of rt.segments) assert.ok(s.weight <= rt.threshold);
  console.log(`    [perf] computeInflow ${tE}ms, computeRoute ${tR}ms, route steps=${rt.steps}, barriers=${m.barriers.length}`);
  assert.ok(tE < 3000, `inflow too slow: ${tE}ms`);
  assert.ok(tR < 1000, `route too slow: ${tR}ms`);
});

console.log(`\n${passed} 组测试通过`);
