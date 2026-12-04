// acceptance.test.js — 逐条编码 qa_task #371 的 6 个验收点（node tests/acceptance.test.js）
// 所有数值断言使用 1e-6 量级容差；边界/平局按题面精确构造。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const E = require('../src/engine.js');
const { makeGrid, expectedCellForQuery } = require('./stress-fixture.js');

let passed = 0;
const failures = [];
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failures.push({ name, e }); console.error('  ✗ ' + name + '\n    ' + e.message); process.exitCode = 1; }
}
function approx(a, b, tol, msg) {
  assert.ok(Math.abs(a - b) <= tol, (msg || '数值不符') + `：got ${a} expect ${b} diff ${Math.abs(a - b)}`);
}
function maxArrDiff(a, b) { return Math.max(...a.map((x, i) => Math.abs(x - b[i]))); }

const RED = [1, 0, 0], GREEN = [0, 1, 0], BLUE = [0, 0, 1];
function unitTriSource(opts) {
  // 局部单位三角形 (0,0,0)/(1,0,0)/(0,1,0)，角色 红/绿/蓝
  return {
    vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
    triangles: [{ id: opts.id, v: [0, 1, 2], material: opts.material || 1, rgb: opts.rgb || [RED, GREEN, BLUE] }],
    transform: opts.transform || [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
  };
}

// ---------- 验收点 1：仓库样例端到端 + 导出一致 + 未命中保留无颜色 ----------
ok('AP1 仓库样例：q1→面4 重心(1/2,1/4,1/4) 色(1/2,1/4,1/4)；q2→面7', () => {
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'surface-transfer.json'), 'utf8'));
  const out = E.runTransfer(sample);
  assert.strictEqual(out.results.length, 2);
  const [r1, r2] = out.results;
  assert.strictEqual(r1.hit, true); assert.strictEqual(r1.faceId, 4);
  assert.ok(maxArrDiff(r1.barycentric, [0.5, 0.25, 0.25]) < 1e-12);
  assert.ok(maxArrDiff(r1.color, [0.5, 0.25, 0.25]) < 1e-12);
  assert.ok(maxArrDiff(r1.point, [0.5, 0.5, 0]) < 1e-12);
  assert.strictEqual(r2.faceId, 7);
  assert.ok(maxArrDiff(r2.barycentric, [0.25, 0.5, 0.25]) < 1e-12);
  assert.ok(maxArrDiff(r2.color, [0.5, 0.75, 0.25]) < 1e-12);
  // 导出 JSON 可序列化且回读一致
  const json = E.resultsToJSON(out);
  const back = JSON.parse(json);
  assert.strictEqual(back.results[1].faceId, 7);
  // CSV 表头与两行数据
  const csv = E.resultsToCSVFull(E.buildScene(sample), out.results);
  const lines = csv.trim().split('\n');
  assert.strictEqual(lines.length, 3);
  assert.ok(lines[1].startsWith('1,1,4,'));
  assert.ok(lines[2].startsWith('2,1,7,'));
});

ok('AP1 未命中记录保留且 color/barycentric/faceId 为空', () => {
  const data = {
    sources: [unitTriSource({ id: 1 })],
    queries: [{ id: 9, p: [0.5, 0.5, 10], n: [0, 0, 1], materials: [1], maxD2: 1 }],
  };
  const out = E.runTransfer(data);
  const r = out.results[0];
  assert.strictEqual(r.hit, false);
  assert.strictEqual(r.faceId, null);
  assert.strictEqual(r.color, null);
  assert.strictEqual(r.barycentric, null);
  assert.ok(r.reason);
});

// ---------- 验收点 2：x 镜像绕序反向跳过 + 材质不准 + 退化 + z=-1 覆盖面胜出 d2=4 ----------
ok('AP2 镜像面因有向叉积反向被跳过，近但材质不准/退化面排除，z=-1 获准正面以 d2=4 胜出（含上限相等）', () => {
  const mirror = unitTriSource({
    id: 10, material: 1,
    transform: [[-1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]], // x 镜像：世界叉积 -z
  });
  // 更近（z=0，d2=1）的正向大面，但材质 2 不在许可列表
  const disallowed = {
    vertices: [[-2, -2, 0], [2, -2, 0], [-2, 2, 0]],
    triangles: [{ id: 11, v: [0, 1, 2], material: 2, rgb: [RED, GREEN, BLUE] }],
    transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
  };
  // 退化面：B 与 C 重合
  const degenerate = {
    vertices: [[0, 0, 0], [1, 0, 0], [1, 0, 0]],
    triangles: [{ id: 12, v: [0, 1, 2], material: 1, rgb: [RED, GREEN, BLUE] }],
    transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
  };
  // z=-1 的获准正向覆盖面（最后加入），查询 xy=(-1/4,1/4) 落在其斜边 x+y=0 上
  const cover = {
    vertices: [[-10, -10, -1], [10, -10, -1], [-10, 10, -1]],
    triangles: [{ id: 13, v: [0, 1, 2], material: 1, rgb: [RED, GREEN, BLUE] }],
    transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
  };
  const data = {
    sources: [mirror, disallowed, degenerate, cover],
    queries: [{ id: 100, p: ['-1/4', '1/4', 1], n: [0, 0, 1], materials: [1], maxD2: 4 }],
  };
  const scene = E.buildScene(data);
  assert.strictEqual(scene.stats.degenerate, 1);
  const r = E.solveQuery(scene, scene.queries[0]);
  assert.strictEqual(r.hit, true, '应命中 z=-1 覆盖面，reason=' + r.reason);
  assert.strictEqual(r.faceId, 13, '胜出面应为最后一张覆盖面 #13，实际 #' + r.faceId);
  approx(r.d2, 4, 1e-12, '平方距离应恰为 4');
  assert.ok(Math.abs(r.d2 - 4) <= 1e-12);
  approx(r.point[0], -0.25, 1e-12);
  approx(r.point[1], 0.25, 1e-12);
  approx(r.point[2], -1, 1e-12);
  assert.ok(maxArrDiff(r.barycentric, [0, 0.4875, 0.5125]) < 1e-12);
  // 诊断：镜像面通过材质树但被朝向闸门拦下；至少 1 个朝向通过者即胜出面
  assert.ok(r.checks.orientationPass >= 1);
});

// ---------- 验收点 3：x 方向 4 倍缩放，世界最近点 (64/17,1/17,0)，权 (0,16/17,1/17) ----------
ok('AP3 仿射 x×4：查询(4,1,0) 最近点与重心权按世界坐标正确', () => {
  const data = {
    sources: [unitTriSource({
      id: 20,
      transform: [[4, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
    })],
    queries: [{ id: 21, p: [4, 1, 0], n: [0, 0, 1], materials: [1], maxD2: 100 }],
  };
  const r = E.runTransfer(data).results[0];
  assert.strictEqual(r.faceId, 20);
  approx(r.point[0], 64 / 17, 1e-12, 'qx');
  approx(r.point[1], 1 / 17, 1e-12, 'qy');
  approx(r.point[2], 0, 1e-12);
  assert.ok(maxArrDiff(r.barycentric, [0, 16 / 17, 1 / 17]) < 1e-12);
  approx(r.d2, 16 / 17, 1e-12);
  // 对照：错误地在局部坐标查同一查询会落到顶点 B=(1,0)、d2=10
  const local = E.runTransfer({
    sources: [unitTriSource({ id: 20 })],
    queries: [{ id: 21, p: [4, 1, 0], n: [0, 0, 1], materials: [1], maxD2: 100 }],
  }).results[0];
  assert.strictEqual(local.feature, 'vertex-B');
  assert.ok(maxArrDiff(local.barycentric, [0, 1, 0]) < 1e-15);
  approx(local.d2, 10, 1e-12);
});

// ---------- 验收点 4：斜边中点 + 上限 1/2 接收；同形小 id 尾插改选；上限 499999/1e6 无色 ----------
ok('AP4a 查询(1,1,0) maxD2="1/2"：命中斜边中点，权 (0,1/2,1/2)，d2=1/2 等限接收', () => {
  const data = {
    sources: [unitTriSource({ id: 30 })],
    queries: [{ id: 31, p: [1, 1, 0], n: [0, 0, 1], materials: [1], maxD2: '1/2' }],
  };
  const r = E.runTransfer(data).results[0];
  assert.strictEqual(r.hit, true);
  assert.strictEqual(r.faceId, 30);
  assert.strictEqual(r.feature, 'edge-BC');
  assert.ok(maxArrDiff(r.point, [0.5, 0.5, 0]) < 1e-12);
  assert.ok(maxArrDiff(r.barycentric, [0, 0.5, 0.5]) < 1e-12);
  approx(r.d2, 0.5, 1e-15);
  assert.ok(maxArrDiff(r.color, [0, 0.5, 0.5]) < 1e-12);
});

ok('AP4b 同形异色、编号更小的面放在输入尾部：同距改选小面号 #3（与输入顺序无关）', () => {
  const tail = unitTriSource({ id: 3, rgb: [[1, 0, 1], [0, 1, 1], [1, 1, 0]] }); // 与 #30 同几何
  const q = { id: 32, p: [1, 1, 0], n: [0, 0, 1], materials: [1], maxD2: '1/2' };
  const build = (sources) => E.runTransfer({ sources, queries: [q] }).results[0];
  const rTailLast = build([unitTriSource({ id: 30 }), tail]);
  assert.strictEqual(rTailLast.faceId, 3, '尾部小 id 应凭同距规则胜出');
  assert.ok(maxArrDiff(rTailLast.barycentric, [0, 0.5, 0.5]) < 1e-12);
  assert.ok(maxArrDiff(rTailLast.color, [0.5, 1, 0.5]) < 1e-12, '应按 #3 的角色插值');
  // 反序（小 id 在前）结果不变
  const rTailFirst = build([tail, unitTriSource({ id: 30 })]);
  assert.strictEqual(rTailFirst.faceId, 3);
});

ok('AP4c 上限改为 499999/1000000（<1/2）：d2=1/2 超界 → 无色', () => {
  const data = {
    sources: [unitTriSource({ id: 30 })],
    queries: [{ id: 33, p: [1, 1, 0], n: [0, 0, 1], materials: [1], maxD2: '499999/1000000' }],
  };
  const r = E.runTransfer(data).results[0];
  assert.strictEqual(r.hit, false);
  assert.strictEqual(r.faceId, null);
  assert.strictEqual(r.color, null);
  assert.ok(E.parseScalar('499999/1000000') < 0.5);
});

// ---------- 验收点 5：顶点单色插值 + 上限相等；法线正交 → 无色 ----------
ok('AP5a 查询(2,-1,0) maxD2=2：命中第二顶点 B，只输出绿色 [0,1,0]，d2=2 等限接收', () => {
  const data = {
    sources: [unitTriSource({ id: 40 })],
    queries: [{ id: 41, p: [2, -1, 0], n: [0, 0, 1], materials: [1], maxD2: 2 }],
  };
  const r = E.runTransfer(data).results[0];
  assert.strictEqual(r.hit, true);
  assert.strictEqual(r.faceId, 40);
  assert.strictEqual(r.feature, 'vertex-B');
  assert.ok(maxArrDiff(r.barycentric, [0, 1, 0]) < 1e-15);
  assert.ok(maxArrDiff(r.color, GREEN) < 1e-15);
  approx(r.d2, 2, 1e-15);
});

ok('AP5b 查询法线与面法线正交（dot=0，不满足严格正）：转为无色', () => {
  const data = {
    sources: [unitTriSource({ id: 40 })],
    queries: [{ id: 42, p: [2, -1, 0], n: [1, 0, 0], materials: [1], maxD2: 2 }],
  };
  const r = E.runTransfer(data).results[0];
  assert.strictEqual(r.hit, false);
  assert.strictEqual(r.color, null);
  assert.strictEqual(r.faceId, null);
  // 法线反向（dot<0）同样排除
  const data2 = { sources: [unitTriSource({ id: 40 })], queries: [{ id: 43, p: [0.5, 0.5, 1], n: [0, 0, -1], materials: [1], maxD2: 4 }] };
  assert.strictEqual(E.runTransfer(data2).results[0].hit, false);
});

// ---------- 验收点 6：200×200 网格 4 万面 + 前 50 行 1 万查询 ----------
ok('AP6 40k 网格 / 10k 正上方查询：首中末格号正确且全部命中正下方同格', () => {
  const grid = makeGrid();
  assert.strictEqual(grid.sources[0].triangles.length, 40000);
  assert.strictEqual(grid.queries.length, 10000);
  const out = E.runTransfer(grid);
  assert.strictEqual(out.results.length, 10000);
  assert.strictEqual(out.stats.degenerate, 0);
  assert.strictEqual(out.stats.hits, 10000);
  assert.strictEqual(out.stats.misses, 0);
  // 首 / 中 / 末抽查
  const spot = [0, 5000, 9999];
  for (const qi of spot) {
    const q = grid.queries[qi];
    const exp = expectedCellForQuery(q);
    const r = out.results[qi];
    assert.strictEqual(r.hit, true, 'query#' + q.id + ' 未命中');
    assert.strictEqual(r.faceId, exp.faceId, `首中末抽查 index=${qi}：期望格面 #${exp.faceId}，实际 #${r.faceId}`);
    assert.ok(Math.abs(r.d2 - 4) < 1e-9, '格 ' + exp.row + ',' + exp.col + ' d2=' + r.d2);
  }
  // 全量核对：每个查询都命中同编号格面，且最近点 xy 与查询一致（正下方）
  let maxWErr = 0;
  for (let i = 0; i < out.results.length; i++) {
    const q = grid.queries[i];
    const exp = expectedCellForQuery(q);
    const r = out.results[i];
    if (r.faceId !== exp.faceId) throw new Error('全量核对失败 i=' + i + ' qid=' + q.id + ' face=' + r.faceId + ' expect=' + exp.faceId);
    if (Math.abs(r.point[0] - q.p[0]) > 1e-9 || Math.abs(r.point[1] - q.p[1]) > 1e-9) {
      throw new Error('最近点不在正下方 i=' + i);
    }
    maxWErr = Math.max(maxWErr, Math.abs(r.barycentric.reduce((a, b) => a + b, 0) - 1));
  }
  assert.ok(maxWErr < 1e-12);
  // 导出覆盖全部查询
  const payload = JSON.parse(E.resultsToJSON(out));
  assert.strictEqual(payload.results.length, 10000);
  const csv = E.resultsToCSVFull(E.buildScene(grid), out.results);
  assert.strictEqual(csv.trim().split('\n').length, 10001);
  console.log('    （40k 面 + 10k 查询核心耗时 ' + out.stats.elapsedMs + ' ms）');
});

// ---------- 附加：分数解析与输入顺序无关性 ----------
ok('附加 parseScalar 支持分数字符串/小数/空白/负数', () => {
  assert.strictEqual(E.parseScalar('1/2'), 0.5);
  assert.strictEqual(E.parseScalar(' 3 / 4 '), 0.75);
  assert.ok(Math.abs(E.parseScalar('-1/4') + 0.25) < 1e-15);
  assert.strictEqual(E.parseScalar('0.25'), 0.25);
  assert.ok(Number.isNaN(E.parseScalar('abc')));
});

ok('附加 打乱 sources/triangles 顺序后结果（面号/权/色）不变', () => {
  const data = {
    sources: [
      unitTriSource({ id: 30 }),
      unitTriSource({ id: 3, rgb: [[1, 0, 1], [0, 1, 1], [1, 1, 0]] }),
    ],
    queries: [
      { id: 1, p: [1, 1, 0], n: [0, 0, 1], materials: [1], maxD2: '1/2' },
      { id: 2, p: [0.5, 0.5, 1], n: [0, 0, 1], materials: [1], maxD2: 4 },
    ],
  };
  const a = E.runTransfer(data);
  const shuffled = JSON.parse(JSON.stringify(data));
  shuffled.sources.reverse();
  // 源内三角顺序也打乱
  for (const s of shuffled.sources) s.triangles.reverse();
  const b = E.runTransfer(shuffled);
  for (let i = 0; i < a.results.length; i++) {
    assert.strictEqual(a.results[i].faceId, b.results[i].faceId);
    assert.ok(maxArrDiff(a.results[i].barycentric || [0, 0, 0], b.results[i].barycentric || [0, 0, 0]) < 1e-12);
    assert.ok(maxArrDiff(a.results[i].color || [0, 0, 0], b.results[i].color || [0, 0, 0]) < 1e-12);
  }
});

console.log('\n' + passed + ' 项验收测试通过' + (failures.length ? '，' + failures.length + ' 项失败' : ''));
if (failures.length) process.exit(1);
