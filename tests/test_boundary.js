/* 边界情况：单袋树、零邻接孤立标签、全锁、同色允许、规模上限校验、畸形树 */
'use strict';
const assert = require('assert');
const RPG = require('./helper');
let passed = 0;
function ok(name) { passed++; console.log('  ✓ ' + name); }

(async function main() {
  // 1. 单袋 + 空 tree_edges
  {
    const model = RPG.model.parse({
      pages: [[[1, 2]]], palette: [[0, 0, 0], [9, 9, 9]],
      bags: [[1, 2]], tree_edges: []
    }).model;
    const v = RPG.bags.validateBags(model);
    assert(v.valid, v.errors.join(';'));
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    assert.strictEqual(res.status, 'ok');
    assert.strictEqual(res.assignment.size, 2);
    ok('单袋树（tree_edges 为空）正常求解');
  }

  // 2. 零邻接：两个互不接触的标签，阈值 0 下允许同色，同分取全 0
  {
    const model = RPG.model.parse({
      pages: [[[1, 0], [0, 2]]], palette: [[5, 5, 5], [8, 8, 8]],
      bags: [[1], [2]], tree_edges: [[0, 1]]
    }).model;
    assert.strictEqual(model.edgeList.length, 0);
    const v = RPG.bags.validateBags(model);
    assert(v.valid, v.errors.join(';'));
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    assert.deepStrictEqual(model.labels.map(id => res.assignment.get(id)), [0, 0]);
    ok('零邻接标签允许同色，同分取色号 0');
  }

  // 3. 全部标签锁定：唯一可行赋值，直接生效
  {
    const model = RPG.model.parse({
      pages: [[[1, 2]]], palette: [[0, 0, 0], [7, 7, 7], [13, 13, 13]],
      locks: { 1: 2, 2: 0 },
      bags: [[1, 2]], tree_edges: []
    }).model;
    const v = RPG.bags.validateBags(model);
    const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
    assert.strictEqual(res.status, 'ok');
    assert.strictEqual(res.assignment.get(1), 2);
    assert.strictEqual(res.assignment.get(2), 0);
    ok('全锁场景按锁定颜色返回');
  }

  // 4. 阈值 0 时相邻标签同色合法；阈值 >0 时同色被拒
  {
    const base = {
      pages: [[[1, 2]]],
      palette: [[0, 0, 0], [10, 10, 10]],
      bags: [[1, 2]], tree_edges: []
    };
    const m0 = RPG.model.parse(base).model;
    const r0 = await RPG.solver.solve(m0, RPG.bags.validateBags(m0).tree, {}, { timeLimit: 12000 });
    assert.strictEqual(r0.status, 'ok');
    // 两标签目标都默认 palette[0] -> 都想取色号 0，阈值 0 允许
    assert.strictEqual(r0.assignment.get(1), 0);
    assert.strictEqual(r0.assignment.get(2), 0);

    const em = new Map([['1,2', 1]]);
    const r1 = await RPG.solver.solve(m0, RPG.bags.validateBags(m0).tree, { edgeMin: em }, { timeLimit: 12000 });
    assert.strictEqual(r1.status, 'ok');
    assert.notStrictEqual(r1.assignment.get(1), r1.assignment.get(2), '阈值 1 下必须异色');
    ok('阈值 0 允许同色、正阈值强制异色');
  }

  // 5. 规模上限校验
  {
    const bigPages = [];
    for (let p = 0; p < 9; p++) bigPages.push([[1]]);
    const r = RPG.model.parse({ pages: bigPages, palette: [[0, 0, 0]], bags: [[1]], tree_edges: [] });
    assert(r.errors.some(e => /页数最多/.test(e)), '页数超限');

    const bigBag = { pages: [[[1]]], palette: [[0, 0, 0]], bags: [new Array(8).fill(0).map((_, i) => i + 1)], tree_edges: [] };
    // 袋引用了不存在的标签也会报错，这里只验证袋容量
    const r2 = RPG.model.parse(bigBag);
    assert(r2.errors.some(e => /每袋最多 7/.test(e)), '袋容量超限');

    const r3 = RPG.model.parse({
      pages: [[[1]]], palette: new Array(7).fill([0, 0, 0]),
      bags: [[1]], tree_edges: []
    });
    assert(r3.errors.some(e => /颜色最多 6/.test(e)), '颜色数超限');
    ok('页数/袋容量/颜色数上限均被拦截');
  }

  // 6. 畸形 tree_edges：重复边、越界、自环、条数不符
  {
    const base = { pages: [[[1, 2], [3, 0]]], palette: [[0, 0, 0], [1, 1, 1]] };
    const cases = [
      { bags: [[1, 2], [2, 3]], tree_edges: [[0, 1], [1, 0]] },
      { bags: [[1, 2], [2, 3]], tree_edges: [[0, 5]] },
      { bags: [[1, 2], [2, 3]], tree_edges: [[0, 0]] },
      { bags: [[1, 2], [2, 3]], tree_edges: [] }
    ];
    for (const c of cases) {
      const parsed = RPG.model.parse(Object.assign({}, base, { bags: c.bags, tree_edges: c.tree_edges }));
      if (parsed.errors) {
        // 越界/自环在解析阶段拦截
        assert(parsed.errors.join('|').search(/越界|自环/) >= 0, '解析期应报具体原因: ' + parsed.errors.join('|'));
        continue;
      }
      const v = RPG.bags.validateBags(parsed.model);
      assert(!v.valid, '畸形树应无效: ' + JSON.stringify(c.tree_edges));
      assert(v.errors.join('|').search(/重复|越界|自环|不连通|tree_edges/) >= 0,
        '应给出具体原因: ' + JSON.stringify(c.tree_edges) + ' -> ' + v.errors.join('|'));
    }
    ok('重复边/越界/自环/边数不符均被识别');
  }

  // 7. 同标签跨页像素累计与目标缺省
  {
    const m = RPG.model.parse({
      pages: [[[1, 1]], [[1, 0]]], palette: [[0, 0, 0], [3, 3, 3]],
      bags: [[1]], tree_edges: []
    }).model;
    assert.strictEqual(m.pixelCount.get(1), 3);
    assert.deepStrictEqual(m.targets.get(1), [0, 0, 0], '缺省目标应为 palette[0]');
    ok('跨页像素累计、目标色缺省回退 palette[0]');
  }

  console.log('\n边界测试全部 ' + passed + ' 组通过');
})().catch(e => { console.error('边界测试失败:', e); process.exit(1); });
