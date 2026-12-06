/* 求解器对拍测试：node tests/solver.test.js（纯 Node，无依赖） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Solver = require('../js/solver.js');

/* ---------- 暴力参考实现 ---------- */

function bruteForce(model, locks) {
  const labelIdx = model.faces.map((f, i) => (f.labelable ? i : -1)).filter((i) => i >= 0);
  const n = labelIdx.length;
  const lockMap = new Map(locks);

  // 预计算每个面参与的接缝，DFS 增量计分
  const adj = Array.from({ length: n }, () => []);
  const posOf = new Map(labelIdx.map((fi, k) => [fi, k]));
  for (const e of model.seamEdges) {
    const p = posOf.get(e.fi);
    const q = posOf.get(e.fj);
    if (p === undefined || q === undefined) continue;
    adj[p].push({ q, loIsFi: true, e });
    adj[q].push({ q: p, loIsFi: false, e });
  }

  const cur = new Int8Array(n).fill(-1);
  let bestTotal = Infinity;
  let preferred = null;

  function pairCost(entry, aNew) {
    const nb = cur[entry.q];
    if (nb < 0) return 0;
    const e = entry.e;
    // entry.loIsFi 表示当前面(k)是接缝里的小面号位；据此还原 (小面号机位, 大面号机位)
    const la = entry.loIsFi ? aNew : nb;
    const lb = entry.loIsFi ? nb : aNew;
    if (la === lb) return 0;
    return la === 0 && lb === 1 ? e.ab : e.ba;
  }

  function allowed(k) {
    const f = model.faces[labelIdx[k]];
    const lk = lockMap.get(f.id);
    const out = [];
    if (f.cost[0] !== null && (lk === undefined || lk === 'A')) out.push(0);
    if (f.cost[1] !== null && (lk === undefined || lk === 'B')) out.push(1);
    return out;
  }

  // 第一遍：求最优值；遇并列最优只保留 A 更靠前的解（天然按 DFS 先 A 后 B）
  function dfsBest(k, costSoFar) {
    if (k === n) {
      if (costSoFar < bestTotal) {
        bestTotal = costSoFar;
        preferred = cur.slice();
      }
      return;
    }
    if (costSoFar > bestTotal) return; // 代价非负，剪枝
    const f = model.faces[labelIdx[k]];
    for (const a of allowed(k)) {
      cur[k] = a;
      const add = (a === 0 ? f.cost[0] : f.cost[1]) +
        adj[k].reduce((s, en) => s + pairCost(en, a), 0);
      dfsBest(k + 1, costSoFar + add);
    }
    cur[k] = -1;
  }
  dfsBest(0, 0);
  if (preferred === null) return null;

  // 第二遍：在最优解集合上统计每面出现过哪些机位
  const seenA = new Uint8Array(n);
  const seenB = new Uint8Array(n);
  function dfsSwitch(k, costSoFar) {
    if (costSoFar > bestTotal) return;
    if (k === n) {
      if (costSoFar === bestTotal) {
        for (let i = 0; i < n; i++) (cur[i] === 0 ? seenA : seenB)[i] = 1;
      }
      return;
    }
    const f = model.faces[labelIdx[k]];
    for (const a of allowed(k)) {
      cur[k] = a;
      const add = (a === 0 ? f.cost[0] : f.cost[1]) +
        adj[k].reduce((s, en) => s + pairCost(en, a), 0);
      dfsSwitch(k + 1, costSoFar + add);
    }
    cur[k] = -1;
  }
  dfsSwitch(0, 0);

  const switchable = new Set();
  const prefFull = new Int8Array(model.faces.length).fill(-1);
  labelIdx.forEach((fi, k) => {
    prefFull[fi] = preferred[k];
    if (seenA[k] && seenB[k]) switchable.add(fi);
  });

  return { total: bestTotal, preferred: prefFull, switchable };
}

/* ---------- 随机模型生成 ---------- */

let rngState = 123456789;
function rng() {
  rngState = (rngState * 1103515245 + 12345) & 0x7fffffff;
  return rngState / 0x7fffffff;
}
function ri(n) { return Math.floor(rng() * n); }

// 在 nx*ny 网格上生成三角形带，面数约 2*(nx-1)*(ny-1)
function makeGridCase(nx, ny, opts = {}) {
  const vertices = [];
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) vertices.push([x, y, (x + y) % 2]);
  const faces = [];
  let id = 100;
  const pickCost = () => {
    const r = rng();
    if (opts.blankRate && r < opts.blankRate) return [null, null];
    if (r < 0.15) return [ri(20), null];
    if (r < 0.30) return [null, ri(20)];
    return [ri(30), ri(30)];
  };
  for (let y = 0; y < ny - 1; y++) {
    for (let x = 0; x < nx - 1; x++) {
      const v00 = y * nx + x;
      const v10 = y * nx + x + 1;
      const v01 = (y + 1) * nx + x;
      const v11 = (y + 1) * nx + x + 1;
      faces.push({ id: id++, v: [v00, v10, v11], cost: pickCost() });
      faces.push({ id: id++, v: [v00, v11, v01], cost: pickCost() });
    }
  }
  const seams = [];
  const V = vertices.length;
  const used = new Set();
  for (const f of faces) {
    for (let k = 0; k < 3; k++) {
      const a = f.v[k];
      const b = f.v[(k + 1) % 3];
      const u = Math.min(a, b);
      const v = Math.max(a, b);
      const key = u * V + v;
      if (used.has(key)) continue;
      used.add(key);
      if (rng() < 0.7) seams.push([u, v, ri(8), ri(8)]);
    }
  }
  const locks = [];
  if (opts.lockCount) {
    const shuffled = faces.slice().sort(() => rng() - 0.5);
    for (const f of shuffled.slice(0, opts.lockCount)) {
      const cam = rng() < 0.5 ? 'A' : 'B';
      if (cam === 'A' && f.cost[0] !== null) locks.push([f.id, 'A']);
      else if (cam === 'B' && f.cost[1] !== null) locks.push([f.id, 'B']);
    }
  }
  return { vertices, faces, seams, locks };
}

function runPair(label, data, locksOverride) {
  const v = Solver.validateCase(data);
  assert.ok(v.ok, `${label}: 校验失败 ${v.errors.join('; ')}`);
  const model = Solver.buildModel(data);
  const locks = locksOverride || new Map((data.locks || []).map(([id, c]) => [id, c]));
  const res = Solver.solve(model, locks);
  assert.ok(res.ok, `${label}: 求解器报冲突 ${JSON.stringify(res.conflicts)}`);
  const ref = bruteForce(model, locks);
  assert.ok(ref, `${label}: 暴力侧无可行解`);
  assert.equal(res.totals.total, ref.total, `${label}: 总代价不符`);
  for (let i = 0; i < model.faces.length; i++) {
    assert.equal(res.assignment[i], ref.preferred[i],
      `${label}: 面 ${model.faces[i].id} 机位不符（应取字典序最偏 A）`);
    assert.equal(res.canSwitch[i] === 1, ref.switchable.has(i),
      `${label}: 面 ${model.faces[i].id} canSwitch 不符`);
  }
  // 导出结构
  const exp = Solver.buildExport(model, res);
  assert.equal(exp.totalCost, ref.total);
  assert.equal(exp.faces.length, model.faces.length);
  const ids = exp.faces.map((r) => r.id);
  assert.deepEqual(ids, ids.slice().sort((a, b) => a - b));
  for (const row of exp.faces) {
    assert.ok(row.camera === null || row.camera === 'A' || row.camera === 'B');
    if (row.camera === null) assert.equal(row.canSwitch, false);
  }
  return { model, res, ref };
}

/* ---------- 测试 ---------- */

test('样例文件 camera-seam-cases.json', () => {
  const raw = fs.readFileSync(path.join(__dirname, '..', 'samples', 'camera-seam-cases.json'), 'utf8');
  const data = JSON.parse(raw);
  const { res } = runPair('sample', data);
  assert.equal(res.totals.unary + res.totals.seam, 1);
});

test('随机小网格 ×160 对拍（含留空面、缺省零代价接缝、锁定）', () => {
  for (let t = 0; t < 160; t++) {
    rngState = 1000 + t * 97;
    // 2x2..3x3 网格：面数 2..8，暴力 2^n 可控
    const dims = [[2, 2], [2, 3], [3, 2], [3, 3]][ri(4)];
    const data = makeGridCase(dims[0], dims[1], { blankRate: 0.12, lockCount: ri(3) });
    runPair(`rand-${t}`, data);
  }
});

test('中等网格（18 面）×30 对拍', () => {
  for (let t = 0; t < 30; t++) {
    rngState = 9000 + t * 53;
    const data = makeGridCase(4, 4, { blankRate: 0.1, lockCount: ri(4) }); // 18 面
    runPair(`mid-${t}`, data);
  }
});

test('非对称接缝方向：ab/ba 按小面号到大面号解释', () => {
  // 两面共边，小面号 5、大面号 9；ab=7, ba=1
  const data = {
    vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
    faces: [
      { id: 9, v: [0, 1, 2], cost: [0, 0] },
      { id: 5, v: [0, 2, 3], cost: [0, 0] },
    ],
    seams: [[0, 2, 7, 1]],
    locks: [],
  };
  const { model, res } = runPair('asym', data);
  // 同机位为 0；ab=7 应被避开，ba=1 次之，最优是同机位 0 —— 同分取 A,A
  assert.deepEqual([...res.assignment], [0, 0]);
  assert.equal(res.totals.seam, 0);

  // 强制异机：小面号 5=A、大面号 9=B → ab=7
  const rAB = Solver.solve(model, new Map([[5, 'A'], [9, 'B']]));
  assert.equal(rAB.totals.seam, 7);
  // 小面号 5=B、大面号 9=A → ba=1
  const rBA = Solver.solve(model, new Map([[5, 'B'], [9, 'A']]));
  assert.equal(rBA.totals.seam, 1);
});

test('接缝只在恰有两面共边且两面可贴时计入', () => {
  // 4 个面共享中心顶点的扇形，其中一条共边有一面留空
  const data = {
    vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0.5, 0.5, 0]],
    faces: [
      { id: 1, v: [4, 0, 1], cost: [5, 5] },
      { id: 2, v: [4, 1, 2], cost: [null, null] }, // 留空
      { id: 3, v: [4, 2, 3], cost: [5, 5] },
      { id: 4, v: [4, 3, 0], cost: [5, 5] },
    ],
    seams: [[4, 1, 9, 9], [4, 2, 9, 9]], // 第一条邻留空面，应忽略
    locks: [],
  };
  const model = Solver.buildModel(data);
  // 邻留空面的接缝 (4,1)/(4,2) 全部剔除；剩下面之间没有共边
  assert.equal(model.seamEdges.filter((e) => e.ab > 0 || e.ba > 0).length, 0);
  const res = Solver.solve(model, new Map());
  assert.equal(res.totals.seam, 0);
});

test('锁到不可见机位：报冲突面且不出解', () => {
  const data = {
    vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0]],
    faces: [{ id: 1, v: [0, 1, 2], cost: [null, 3] }],
    seams: [],
    locks: [],
  };
  const model = Solver.buildModel(data);
  const res = Solver.solve(model, new Map([[1, 'A']]));
  assert.equal(res.ok, false);
  assert.deepEqual(res.conflicts.map((c) => c.id), [1]);
  assert.match(res.conflicts[0].reason, /A 不可见/);
});

test('双路不可见面留空且 canSwitch=false', () => {
  const data = {
    vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
    faces: [
      { id: 1, v: [0, 1, 2], cost: [1, 9] },
      { id: 2, v: [0, 2, 3], cost: [null, null] },
    ],
    seams: [],
    locks: [],
  };
  const model = Solver.buildModel(data);
  const res = Solver.solve(model, new Map());
  assert.equal(res.assignment[1], -1);
  assert.equal(res.canSwitch[1], 0);
  const exp = Solver.buildExport(model, res);
  const blank = exp.faces.find((r) => r.id === 2);
  assert.equal(blank.camera, null);
  assert.equal(blank.canSwitch, false);
});

test('全零代价：全部可贴面均可换且取 A', () => {
  const data = makeGridCase(3, 3, {});
  rngState = 42;
  for (const f of data.faces) f.cost = [0, 0];
  data.seams = [];
  const { res, model } = runPair('allzero', data);
  for (let i = 0; i < model.faces.length; i++) {
    if (model.faces[i].labelable) {
      assert.equal(res.assignment[i], 0);
      assert.equal(res.canSwitch[i], 1);
    }
  }
});

test('面号与下标逆序：接缝 ab/ba 方向仍按面号解释', () => {
  for (let t = 0; t < 60; t++) {
    rngState = 4000 + t * 71;
    const dims = [[2, 2], [2, 3], [3, 2], [3, 3]][ri(4)];
    const data = makeGridCase(dims[0], dims[1], { blankRate: 0.1, lockCount: ri(2) });
    // 打乱面号：重新分配一组与下标无关的 id
    const perm = data.faces.map((_, k) => k).sort(() => rng() - 0.5);
    const newId = new Array(data.faces.length);
    perm.forEach((oldIdx, newRank) => { newId[oldIdx] = 1000 + newRank * 7; });
    data.faces.forEach((f, k) => { f.id = newId[k]; });
    data.locks = (data.locks || []).map(([, cam]) => {
      // 锁的面号同步到新 id（挑个可锁面）
      const cand = data.faces.find((f) => (cam === 'A' ? f.cost[0] !== null : f.cost[1] !== null));
      return cand ? [cand.id, cam] : null;
    }).filter(Boolean);
    runPair(`rev-${t}`, data);
  }
});

test('非法输入被校验拦截', () => {
  assert.equal(Solver.validateCase({ vertices: [], faces: [] }).ok, true);
  assert.equal(Solver.validateCase({
    vertices: [[0, 0]],
    faces: [{ id: 1, v: [0, 0, 1], cost: [1, 2] }],
  }).ok, false);
  assert.equal(Solver.validateCase({
    vertices: [[0, 0], [1, 0], [1, 1]],
    faces: [{ id: 1, v: [0, 1, 2], cost: [-1, 2] }],
  }).ok, false);
  assert.equal(Solver.validateCase({
    vertices: [[0, 0], [1, 0], [1, 1]],
    faces: [{ id: 1, v: [0, 1, 2], cost: [1, 2] }],
    seams: [[0, 1, -5, 0]],
  }).ok, false);
});
