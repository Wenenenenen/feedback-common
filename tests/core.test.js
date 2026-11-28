'use strict';
/*
 * 核心引擎测试：node --test tests/
 * 覆盖：样例最优解、字典序决胜、必留/必切、格式错误分类、端点错配、
 *          无解 vs 格式错误、单片面、随机差分、满额规模耗时。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('../js/net-core.js');

const SAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'hinged-panel-net.json'), 'utf8'));

function parse(raw) {
  const p = H.parseModel(raw);
  assert.equal(p.ok, true, p.ok ? '' : p.error.message);
  return p.model;
}

function combo(arr, k, start = 0, cur = [], out = []) {
  if (cur.length === k) { out.push(cur.slice()); return out; }
  for (let i = start; i < arr.length; i++) { cur.push(arr[i]); combo(arr, k, i + 1, cur, out); cur.pop(); }
  return out;
}

// 独立暴力：枚举所有 n−1 条候选边的子集，做完全相同的几何规则，取最优
function bruteForce(model) {
  const n = model.faceIds.length;
  let best = null;
  for (const idxs of combo(model.hinges.map((_, i) => i), n - 1)) {
    const ids = idxs.map((i) => model.hinges[i].id);
    const laid = H.layoutTree(model, ids);
    if (!laid.ok) continue;
    const kept = new Set(ids);
    // 必留/必切
    let ok = true;
    for (const h of model.hinges) {
      if (h.mode === 'keep' && !kept.has(h.id)) { ok = false; break; }
      if (h.mode === 'cut' && kept.has(h.id)) { ok = false; break; }
    }
    if (!ok) continue;
    const cutCost = model.hinges.filter((h) => !kept.has(h.id)).reduce((s, h) => s + h.cost, 0);
    const rankOf = (id) => model.hingeById[id].rank;
    const sorted = ids.slice().sort((x, y) => rankOf(x) - rankOf(y)); // 编号升序
    if (!best || cutCost < best.cutCost
      || (cutCost === best.cutCost && H.cmpRankLists(sorted.map(rankOf), best.ids.map(rankOf)) < 0)) {
      best = { ids: sorted, cutCost };
    }
  }
  return best;
}

test('样例：最优保留 AC AD AE AF BC，切割费 1', () => {
  const model = parse(SAMPLE);
  const s = H.solve(model);
  assert.equal(s.status, 'ok');
  assert.deepEqual(s.kept, ['AC', 'AD', 'AE', 'AF', 'BC']);
  assert.equal(s.cutCost, 1);
  assert.deepEqual(s.cut, ['BD']);
  // 根 A 放在 (0,0)，角点 = 根约定
  assert.deepEqual(s.layout.cells.get('A'), [0, 0]);
  assert.deepEqual(H.placedCorners(s.layout.placements.get('A')), [[0, 0], [1, 0], [1, 1], [0, 1]]);
  // 所有格子互不相同
  const keys = new Set([...s.layout.cells.values()].map((c) => c.join(',')));
  assert.equal(keys.size, model.faceIds.length);
});

test('同价取升序保留边编号序列字典序最小', () => {
  // 2×2 共面四片，四条内部边等费用：任意保留三条都可行且切费相同。
  // 字典序最小的是保留 H00,H01,H02（丢掉 H03）。
  const faces = {
    A: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
    B: [[1, 0, 0], [2, 0, 0], [2, 1, 0], [1, 1, 0]],
    C: [[0, 1, 0], [1, 1, 0], [1, 2, 0], [0, 2, 0]],
    D: [[1, 1, 0], [2, 1, 0], [2, 2, 0], [1, 2, 0]],
  };
  const hinges = [
    ['H00', 'A', 1, 'B', 3, 0, 'free'],
    ['H01', 'A', 2, 'C', 0, 0, 'free'],
    ['H02', 'B', 2, 'D', 0, 0, 'free'],
    ['H03', 'C', 1, 'D', 3, 0, 'free'],
  ];
  const p = H.parseModel({ root: 'A', faces, hinges });
  assert.equal(p.ok, true, p.ok ? '' : p.error.message);
  const s = H.solve(p.model);
  assert.equal(s.status, 'ok');
  assert.deepEqual(s.kept, ['H00', 'H01', 'H02']);
  assert.equal(s.cutCost, 0);
  const br = bruteForce(p.model);
  assert.deepEqual(s.kept, br.ids);
});

test('必留边生效，必切边排除', () => {
  const model = parse(SAMPLE);
  const m2 = Object.assign({}, model, {
    hinges: model.hinges.map((h) => Object.assign({}, h, {
      mode: h.id === 'BD' ? 'keep' : h.id === 'AC' ? 'cut' : 'free',
    })),
  });
  const s = H.solve(m2);
  // 必留 BD 与必切 AC 同时满足？BD 在树里、AC 被切，且还要覆盖所有片
  assert.equal(s.status, 'ok');
  assert.ok(s.kept.includes('BD'));
  assert.ok(!s.kept.includes('AC'));
});

test('必留边成环 → no-solution（而非格式错误）', () => {
  const model = parse(SAMPLE);
  const m2 = Object.assign({}, model, {
    hinges: model.hinges.map((h) => Object.assign({}, h, {
      mode: ['AC', 'BC', 'AE'].includes(h.id) ? 'keep' : 'free',
    })),
  });
  // AC + BC + AE 不成环；再改 AD 也必留，仍不成环。这里直接构造一个环：
  // A—C(A 边3)、B—C(B 边0)、A—E(A 边1)。三者不共片同边（A 的边 3 与边 1），无环。
  const s0 = H.solve(m2);
  assert.equal(s0.status, 'ok');
  // 人为把同一条边两端都算必留制造环：用 A—D 与 A—C 不构成环。
  // 直接用几何上真实的三条边围成环不可能（方片图是二分/无三角），
  // 所以改为：必留边数 ≥ 片数
  const m3 = Object.assign({}, model, {
    hinges: model.hinges.map((h) => Object.assign({}, h, { mode: 'keep' })),
  });
  const s = H.solve(m3);
  assert.equal(s.status, 'no-solution');
  assert.notEqual(s.message, undefined);
});

test('单片面：0 条保留边，切割费 0', () => {
  const raw = {
    root: 'A',
    faces: { A: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]] },
    hinges: [],
  };
  const s = H.solve(parse(raw));
  assert.equal(s.status, 'ok');
  assert.deepEqual(s.kept, []);
  assert.equal(s.cutCost, 0);
});

test('端点未逆向相接 → 格式错误并指出边号', () => {
  const raw = JSON.parse(JSON.stringify(SAMPLE));
  // AC 原本 A3 ↔ C0；把 C 的边索引改成 2（不是反向端接）
  const row = raw.hinges.find((r) => r[0] === 'AC');
  row[4] = 2;
  const p = H.parseModel(raw);
  assert.equal(p.ok, false);
  assert.equal(p.error.kind, 'format');
  assert.equal(p.error.code, 'EDGE_MISMATCH');
  assert.equal(p.error.hingeId, 'AC');
  assert.match(p.error.message, /AC/);
});

test('同片同边被两条候选占用 → 格式错误', () => {
  const raw = JSON.parse(JSON.stringify(SAMPLE));
  // A 的边 3 与 C 的边 0 已被 AC 占用；再加一条同样端接的候选
  raw.hinges.push(['ZZ', 'A', 3, 'C', 0, 0, 'free']);
  const p = H.parseModel(raw);
  assert.equal(p.ok, false);
  assert.equal(p.error.code, 'EDGE_ALREADY_USED');
  assert.equal(p.error.face, 'A');
});

test('超上限 / 坏字段均报格式错误', () => {
  const tooMany = JSON.parse(JSON.stringify(SAMPLE));
  tooMany.hinges.push(['BAD', 'A', 3, 'X', 0, 0, 'free']);
  assert.equal(H.parseModel(tooMany).error.kind, 'format');

  const badCost = JSON.parse(JSON.stringify(SAMPLE));
  badCost.hinges[0][5] = 1.5;
  assert.equal(H.parseModel(badCost).error.code, 'BAD_COST');

  const badMode = JSON.parse(JSON.stringify(SAMPLE));
  badMode.hinges[0][6] = 'glue';
  assert.equal(H.parseModel(badMode).error.code, 'BAD_MODE');

  const badFace = JSON.parse(JSON.stringify(SAMPLE));
  badFace.faces.A[1] = [0, 2, 0];
  assert.equal(H.parseModel(badFace).error.code, 'BAD_FACE_GEOMETRY');
});

test('合法但无解与格式错误分开报告', () => {
  // 两片共边但只有一条候选，且候选不足... 构造：3 片链条但中间片与两端各有一条边，
  // 保留两条即可，合法。改为：两片没有任何候选 → 无法成树（no-solution）。
  const raw = {
    root: 'A',
    faces: {
      A: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
      B: [[5, 5, 0], [6, 5, 0], [6, 6, 0], [5, 6, 0]],
    },
    hinges: [],
  };
  const p = H.parseModel(raw);
  assert.equal(p.ok, true);
  const s = H.solve(p.model);
  assert.equal(s.status, 'no-solution');
  assert.equal(s.detail.type, 'no-unfoldable-tree');

  const bad = H.parseModel({ root: 'A', faces: {}, hinges: [] });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.kind, 'format');
});

test('随机差分：与独立暴力枚举一致（60 个 4 片模型）', () => {
  // 用 4 个共面单位方片组成的有环图，随机费用与模式
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let checked = 0;
  for (let trial = 0; trial < 60; trial++) {
    const cells = [[0, 0], [1, 0], [0, 1], [1, 1]];
    const ids = ['A', 'B', 'C', 'D'];
    const faces = {};
    const edgeOwner = new Map();
    cells.forEach(([x, y], i) => {
      faces[ids[i]] = [[x, y, 0], [x + 1, y, 0], [x + 1, y + 1, 0], [x, y + 1, 0]];
    });
    // 邻接：右、上的共边
    const cand = [];
    for (let i = 0; i < 4; i++) {
      for (let j = i + 1; j < 4; j++) {
        const [ax, ay] = cells[i], [bx, by] = cells[j];
        let ea = -1, eb = -1;
        if (ay === by && bx === ax + 1) { ea = 1; eb = 3; }
        else if (ay === by && ax === bx + 1) { ea = 3; eb = 1; }
        else if (ax === bx && by === ay + 1) { ea = 2; eb = 0; }
        else if (ax === bx && ay === by + 1) { ea = 0; eb = 2; }
        if (ea >= 0) cand.push([ids[i], ea, ids[j], eb]);
      }
    }
    const hinges = cand.map(([a, ea, b, eb], i) => {
      const mode = rnd() < 0.15 ? 'keep' : rnd() < 0.15 ? 'cut' : 'free';
      return [`H${String(i).padStart(2, '0')}`, a, ea, b, eb, Math.floor(rnd() * 4), mode];
    });
    if (hinges.length < 3) continue;
    const raw = { root: 'A', faces, hinges };
    const p = H.parseModel(raw);
    if (!p.ok) continue;
    const mine = H.solve(p.model);
    const br = bruteForce(p.model);
    if (br === null) {
      assert.equal(mine.status, 'no-solution', `trial ${trial} 暴力无解但求解器给了 ${mine.status}`);
    } else {
      assert.equal(mine.status, 'ok', `trial ${trial} 暴力有解但求解器 ${mine.status}`);
      assert.deepEqual(mine.kept, br.ids, `trial ${trial} 保留边不一致`);
      assert.equal(mine.cutCost, br.cutCost, `trial ${trial} 切割费不一致`);
    }
    checked++;
  }
  assert.ok(checked > 30);
});

test('满额 18 片 / 26 候选：12 秒内返回', () => {
  const R = 3, C = 6;
  const faces = {};
  const id = (r, c) => 'F' + String(r * C + c).padStart(2, '0');
  for (let r = 0; r < R; r++) {
    for (let c = 0; c < C; c++) faces[id(r, c)] = [[c, r, 0], [c + 1, r, 0], [c + 1, r + 1, 0], [c, r + 1, 0]];
  }
  const cand = [];
  for (let r = 0; r < R; r++) {
    for (let c = 0; c < C; c++) {
      if (c + 1 < C) cand.push([id(r, c), 1, id(r, c + 1), 3]);
      if (r + 1 < R) cand.push([id(r, c), 2, id(r + 1, c), 0]);
    }
  }
  const hinges = cand.slice(0, 26).map((v, i) => [`H${String(i).padStart(2, '0')}`, ...v, 1, 'free']);
  const p = H.parseModel({ root: 'F00', faces, hinges });
  assert.equal(p.ok, true, p.ok ? '' : p.error.message);
  const t = Date.now();
  const s = H.solve(p.model, { budgetMs: 11500 });
  const ms = Date.now() - t;
  assert.equal(s.status, 'ok');
  assert.ok(ms < 12000, `耗时 ${ms}ms`);
  assert.ok(s.search.nodes > 0);
});

test('枚举上界：剩余自由边不足时提前剪枝，叶子数不超过 C(26,17)', () => {
  // 满额、全自由：叶子数必须 ≤ C(26,17)=3124550，且 nodes 有界
  const R = 3, C = 6;
  const faces = {};
  const id = (r, c) => 'F' + String(r * C + c).padStart(2, '0');
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) faces[id(r, c)] = [[c, r, 0], [c + 1, r, 0], [c + 1, r + 1, 0], [c, r + 1, 0]];
  const cand = [];
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    if (c + 1 < C) cand.push([id(r, c), 1, id(r, c + 1), 3]);
    if (r + 1 < R) cand.push([id(r, c), 2, id(r + 1, c), 0]);
  }
  // 全等费用 = 费用剪枝失效，必须穷尽
  const hinges = cand.slice(0, 26).map((v, i) => [`H${String(i).padStart(2, '0')}`, ...v, 0, 'free']);
  const p = H.parseModel({ root: id(0, 0), faces, hinges });
  assert.equal(p.ok, true, p.ok ? '' : p.error.message);
  const s = H.solve(p.model, { budgetMs: 11500 });
  assert.equal(s.status, 'ok');
  const C26_17 = 3124550;
  assert.ok(s.search.leaves <= C26_17, `叶子 ${s.search.leaves} 超过 C(26,17)`);
  assert.ok(s.search.validLeaves > 0);
  // 所有 18 片互不重叠
  const keys = [...s.layout.cells.values()].map((c) => c.join(','));
  assert.equal(new Set(keys).size, 18);
});

test('度数受限的稠密图（455940 棵生成树）也能在预算内求完', () => {
  // 若几何上可构造，这是 18/26 且生成树极多的构型；用抽象模型测搜索本身。
  const g = [[6, 9], [10, 11], [0, 3], [3, 4], [1, 5], [5, 6], [0, 2], [2, 8], [7, 15], [8, 10], [3, 11], [7, 14], [12, 13], [8, 9], [2, 15], [1, 16], [1, 17], [15, 16], [14, 17], [13, 16], [4, 12], [10, 12], [11, 14], [9, 17], [0, 5], [4, 6]];
  const faceIds = Array.from({ length: 18 }, (_, i) => 'F' + String(i).padStart(2, '0'));
  const hinges = g.map((e, i) => ({
    id: 'H' + String(i).padStart(2, '0'), a: faceIds[e[0]], ea: i % 4,
    b: faceIds[e[1]], eb: (i + 1) % 4, cost: 0, mode: 'free', inputIndex: i,
  }));
  hinges.sort((x, y) => H.asciiCompare(x.id, y.id));
  hinges.forEach((h, i) => { h.rank = i + 1; });
  const hb = Object.create(null); for (const h of hinges) hb[h.id] = h;
  const model = { root: faceIds[0], faceIds, faces: null, faceInfo: null, hinges, hingeById: hb, totalCost: 0, warnings: [] };
  const t = Date.now();
  const s = H.solve(model, { budgetMs: 11500 });
  const ms = Date.now() - t;
  assert.notEqual(s.status, 'timeout');
  assert.ok(s.search.leaves <= 3124550);
  assert.ok(ms < 12000, `耗时 ${ms}ms`);
});
