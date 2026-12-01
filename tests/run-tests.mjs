/* Node 测试：node -I tests/run-tests.mjs [额外场景json...] */
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../src/solver.js');

let pass = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + e.message); process.exitCode = 1; }
}

/* ---------- 样例文件 ---------- */
const sample = JSON.parse(readFileSync(new URL('../samples/sprite-depths.json', import.meta.url)));
const scene = S.loadScene(sample);

test('样例：总片数最小 = 3（门架切 1 刀 2 片，货箱 1 片）', () => {
  const r = S.solve(scene);
  assert.equal(r.status, 'ok');
  assert.equal(r.totalSlices, 3);
  assert.deepEqual(r.schemes, [1, 0]);
  assert.equal(S.validateSolution(scene, r).ok, true);
});

test('样例：绘制顺序按 (精灵, 片序) 最小的就绪片优先', () => {
  const r = S.solve(scene);
  const labels = r.order.map(id => r.graph.nodes[id].sprite + ':' + r.graph.nodes[id].slice);
  // 约束（先画->后画）：门架右片(0:1)->货箱(1:0)->门架左片(0:0)
  //   x=1,2 门架在前 -> 货箱先画；x=3 货箱在前 -> 门架右片先画
  // 首步仅 0:1 就绪；之后 1:0；最后 0:0
  assert.deepEqual(labels, ['0:1', '1:0', '0:0']);
  // 渲染结果逐像素与深度前排一致
  assert.equal(S.validateSolution(scene, r).ok, true);
});

test('样例：禁用门架的 1 号拆法后无解，环带见证像素', () => {
  const r = S.solve(scene, [{ 1: true }, {}]);
  assert.equal(r.status, 'unsat');
  assert.ok(r.cycle && r.cycle.edges.length >= 2);
  r.cycle.edges.forEach(e => assert.ok(e.x >= 0 && e.y >= 0, '每条环边都有见证像素'));
});

test('样例：整片视图的冲突像素为 2 个（中间像素同深度同序，天然正确）', () => {
  const marks = S.naiveConflicts(scene);
  // x=0 门架在前却被后画；x=1 同深度编号序与绘制序一致；x=2 货箱在前顺序正确
  assert.equal(marks.reduce((a, b) => a + b, 0), 2);
});

test('像素证据：三覆盖者产生全部 C(3,2)=3 对约束（含被遮挡的传递对）', () => {
  // 三精灵同像素：深度 3/2/1，排序一致无环（可解），但两两约束必须全部记录
  const three = S.loadScene({
    width: 2, height: 1,
    sprites: [1, 2, 3].map((id, i) => ({
      id, x: 0, y: 0, width: 1, height: 1,
      color: [i * 50, i * 50, i * 50],
      depth: [3 - i], cuts: [[]]
    }))
  });
  const r = S.solve(three);
  assert.equal(r.status, 'ok');
  const ev = S.pixelEvidence(three, [0, 0, 0], 0, 0);
  assert.equal(ev.covering.length, 3);
  assert.equal(ev.pairs.length, 3); // 即使其中一对被第三者挡住
});

/* ---------- 无解环：三角环 ---------- */
test('三角环无解：0 号整片图含环，且不产生伪方案', () => {
  // 三个对角放置的精灵，三个重叠像素形成环 1先于2、2先于3、3先于1：
  //  (1,0) 精灵1 前于 2；(1,1) 精灵2 前于 3；(0,1) 精灵3 前于 1
  const tri = S.loadScene({
    width: 3, height: 3,
    sprites: [
      { id: 1, x: 0, y: 0, width: 2, height: 2, color: [200, 50, 50],
        depth: [9, 1, 9, 9], cuts: [[]] },
      { id: 2, x: 1, y: 0, width: 2, height: 2, color: [50, 200, 50],
        depth: [9, 1, 9, 9], cuts: [[]] },
      { id: 3, x: 0, y: 1, width: 2, height: 2, color: [50, 50, 200],
        depth: [1, 9, 9, 1], cuts: [[]] }
    ]
  });
  const r = S.solve(tri);
  assert.equal(r.status, 'unsat');
  assert.ok(r.cycle);
  // 环中每个节点恰好出现一次（闭合边单独表示）
  assert.equal(new Set(r.cycle.nodes).size, r.cycle.nodes.length);
  // 三条环边都带见证像素，且像素上的前后关系与边方向一致
  r.cycle.edges.forEach(e => {
    assert.ok(e.x >= 0 && e.y >= 0);
    const ev = S.pixelEvidence(tri, [0, 0, 0], e.x, e.y);
    const backNode = r.graph.nodes[e.u], frontNode = r.graph.nodes[e.v];
    const backCover = ev.covering.find(c => c.sprite === backNode.sprite);
    const frontCover = ev.covering.find(c => c.sprite === frontNode.sprite);
    assert.ok(backCover && frontCover);
    assert.ok(backCover.depth >= frontCover.depth);
  });
});

/* ---------- 可解：竖切解除循环 ---------- */
test('竖切可解场景：选择更少片数的拆法，且按编号取拆法号最小', () => {
  // 精灵1 与 2 在 x=0/1 两个像素处前后关系相反
  const sc = S.loadScene({
    width: 2, height: 1,
    sprites: [
      { id: 1, x: 0, y: 0, width: 2, height: 1, color: [200, 50, 50],
        depth: [1, 2], cuts: [[], [1], [1]] }, // 拆法1、2 等价
      { id: 2, x: 0, y: 0, width: 2, height: 1, color: [50, 50, 200],
        depth: [2, 1], cuts: [[]] }
    ]
  });
  const r = S.solve(sc);
  assert.equal(r.status, 'ok');
  assert.equal(r.schemes[0], 1); // 总片数相同，取编号最小的拆法
  assert.equal(r.totalSlices, 3);
  assert.equal(S.validateSolution(sc, r).ok, true);
});

test('同深度平局：编号小的在前，整片可直接排序', () => {
  const sc = S.loadScene({
    width: 1, height: 1,
    sprites: [
      { id: 1, x: 0, y: 0, width: 1, height: 1, color: [1, 2, 3], depth: [5], cuts: [[]] },
      { id: 2, x: 0, y: 0, width: 1, height: 1, color: [4, 5, 6], depth: [5], cuts: [[]] }
    ]
  });
  const r = S.solve(sc);
  assert.equal(r.status, 'ok');
  assert.equal(r.graph.adj[r.graph.base[1]].length, 1); // 2 -> 1
  const ev = S.pixelEvidence(sc, [0, 0], 0, 0);
  assert.equal(ev.covering[0].sprite, 0);
  assert.equal(ev.pairs[0].equalDepth, true);
});

/* ---------- 输入校验 ---------- */
test('输入校验：越界 / 透明 / 0 号拆法非空 / 切点非法 都被拒绝', () => {
  const bad = (obj, msg) => assert.throws(() => S.loadScene(obj), new RegExp(msg));
  bad({ width: 999, height: 1, sprites: [] }, 'width');
  bad({ width: 2, height: 2, sprites: [{
    id: 1, x: 1, y: 1, width: 2, height: 2, depth: [0, 0, 0, 0], cuts: [[]] }] }, '超出画布');
  bad({ width: 2, height: 1, sprites: [{
    id: 1, x: 0, y: 0, width: 2, height: 1, depth: [0, 0], cuts: [[1]] }] }, '0 号拆法');
  bad({ width: 2, height: 1, sprites: [{
    id: 1, x: 0, y: 0, width: 2, height: 1, depth: [0, 0], cuts: [[], [0]] }] }, '切点');
  bad({ width: 2, height: 1, sprites: [{
    id: 1, x: 0, y: 0, width: 2, height: 1, depth: [0, 0], cuts: [[], [2]] }] }, '切点');
});

test('透明深度 0 不产生约束', () => {
  const sc = S.loadScene({
    width: 1, height: 1,
    sprites: [
      { id: 1, x: 0, y: 0, width: 1, height: 1, color: [1, 1, 1], depth: [0], cuts: [[]] },
      { id: 2, x: 0, y: 0, width: 1, height: 1, color: [2, 2, 2], depth: [1], cuts: [[]] }
    ]
  });
  const r = S.solve(sc);
  assert.equal(r.status, 'ok');
  assert.equal(r.graph.adj[0].length + r.graph.adj[1].length, 0);
});

/* ---------- 额外场景（压测等） ---------- */
const expectMap = {
  'stress-solvable.json': 'ok',
  'stress-hard.json': 'unsat',
  'stress-unsat.json': 'unsat',
  'stress-budget.json': 'ok'
};
for (const path of process.argv.slice(2)) {
  test('外部场景 ' + path.split('/').pop() + ' 状态/校验/耗时符合预期', () => {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    const sc = S.loadScene(data);
    const name = path.split('/').pop();
    const t0 = Date.now();
    const r = S.solve(sc);
    const ms = Date.now() - t0;
    console.log('    求解耗时 ' + r.metrics.ms.toFixed(1) + 'ms（外部计时 ' + ms + 'ms），' +
      (r.status === 'ok' ? '片数 ' + r.totalSlices : 'unsat，环长 ' +
        (r.cycle ? r.cycle.nodes.length : 0)) + '，访问 ' + r.metrics.nodesVisited);
    assert.equal(r.status, expectMap[name] || 'ok');
    if (r.status === 'ok') {
      const v = S.validateSolution(sc, r);
      assert.ok(v.ok, v.errors.join('; '));
      assert.ok(ms < 8000, '必须在 8 秒内出图，实际 ' + ms + 'ms');
      if (name === 'stress-solvable.json' || name === 'stress-budget.json') {
        assert.ok(r.totalSlices > sc.sprites.length,
          name + ' 应当逼出切割，实际片数 ' + r.totalSlices);
      }
    } else {
      assert.ok(r.cycle && r.cycle.edges.length >= 2, '无解必须给出带证据的环');
    }
  });
}

console.log('\n' + pass + ' 个测试通过');
