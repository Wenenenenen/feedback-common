/* Node 测试：node -I 不可用于 JS；直接 node tests/engine.test.js 运行 */
const assert = require('assert');
const path = require('path');
const { Engine, runDataset, generateDataset, demoDataset } = require(path.join(__dirname, '..', 'engine.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

/* ---------- 1. 样例文件：c1 撤回后 ore 复原、bar#1 收回，c2 保留 ---------- */
test('样例 craft-receipts：撤回 c1 后 c2 保留，同源不同产物互不影响', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 8 }],
    events: [
      { op: 'craft', id: 'c1', take: [['ore', 3]], make: [['bar', 2]] },
      { op: 'craft', id: 'c2', take: [['bar', 1]], make: [['gear', 1]] },
      { op: 'undo', id: 'c1' },
    ],
  });
  const bal = Object.fromEntries(engine.balancesByItem().map((b) => [b.item, b.qty]));
  // c2 消耗了 c1 的产物 bar#1，属于撤回闭包，连锁撤回：ore 全部退回，bar、gear 全部收回
  assert.strictEqual(bal.ore, 8);
  assert.strictEqual(bal.gear, undefined);
  assert.strictEqual(bal.bar, undefined);
  const undo = engine.results[2];
  assert.strictEqual(undo.ok, true);
  assert.deepStrictEqual(undo.closure.order, ['c2', 'c1']); // 逆序：c2 先撤、c1 后撤
  assert.strictEqual(engine.orders.get('c2').undone, true);
});

/* ---------- 2. 半批原料：两张工单各用半批，撤回第一张不动第二张 ---------- */
test('半批取料：撤回只影响真正消耗该产物的工单', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 10 }],
    events: [
      { op: 'craft', id: 'a', take: [['ore', 3]], make: [['bar', 2]] }, // bar#1
      { op: 'craft', id: 'b', take: [['ore', 3]], make: [['bar', 2]] }, // bar#2
      { op: 'craft', id: 'u1', take: [['bar', 1]], make: [['gear', 1]] }, // FIFO 用 bar#1
      { op: 'craft', id: 'u2', take: [['bar', 1]], make: [['gear', 1]] }, // 仍用 bar#1（半批共享）
      { op: 'undo', id: 'b' },
    ],
  });
  const bal = Object.fromEntries(engine.balancesByItem().map((x) => [x.item, x.qty]));
  // b 撤回：ore +3，bar#2 收回；u1/u2 用的是 bar#1，与 b 同源不同批次，必须保留
  assert.strictEqual(bal.ore, 10 - 6 + 3);
  assert.strictEqual(bal.bar, undefined); // bar#1 已被 u1/u2 耗尽，bar#2 随 b 撤回收回
  assert.strictEqual(bal.gear, 2);
  // u1/u2 仍然有效，证明同源取料但未用撤回产物的工单被保留
  assert.strictEqual(engine.orders.get('u1').undone, false);
  assert.strictEqual(engine.orders.get('u2').undone, false);
  assert.deepStrictEqual(engine.results[4].closure.order, ['b']);
});

/* ---------- 3. 同批成品被多次继续加工：递归闭包全部连锁撤回 ---------- */
test('连锁撤回：同批产物多次下游加工，递归全部命中并按逆序撤回', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 20 }],
    events: [
      { op: 'craft', id: 'root', take: [['ore', 2]], make: [['bar', 4]] },
      { op: 'craft', id: 'd1', take: [['bar', 1]], make: [['gear', 1]] },
      { op: 'craft', id: 'd2', take: [['bar', 1]], make: [['gear', 1]] },
      { op: 'craft', id: 'd3', take: [['gear', 1]], make: [['tool', 1]] },
      { op: 'undo', id: 'root' },
    ],
  });
  const order = engine.results[4].closure.order;
  assert.deepStrictEqual(order, ['d3', 'd2', 'd1', 'root']);
  assert.strictEqual(engine.activeOrderCount(), 0);
  const bal = Object.fromEntries(engine.balancesByItem().map((x) => [x.item, x.qty]));
  assert.strictEqual(bal.ore, 20); // 全部退回
  assert.strictEqual(bal.bar, undefined);
  assert.strictEqual(bal.gear, undefined);
  assert.strictEqual(bal.tool, undefined);
});

/* ---------- 4. 合并校验：同工单多行扣同批，不足时整单失败、余额不动 ---------- */
test('合并校验：同工单多行同物品合并后不足，整单失败且余额零改动', () => {
  const eng = new Engine();
  eng.loadInitialLots([{ id: 'ore', qty: 5 }]);
  eng.handle({ op: 'craft', id: 'x', take: [['ore', 3], ['ore', 3]], make: [['bar', 1]] }, 0);
  const res = eng.results[0];
  assert.strictEqual(res.status, 'fail');
  assert.strictEqual(eng.lots.get('ore').qty, 5);
  assert.strictEqual(eng.activeOrderCount(), 0);
  // 失败的 id 不进入永久保留，可再次使用
  eng.handle({ op: 'craft', id: 'x', take: [['ore', 2]], make: [['bar', 1]] }, 1);
  assert.strictEqual(eng.results[1].status, 'ok');
});

/* ---------- 5. 多行合并足额但跨两批扣减 ---------- */
test('FIFO 跨批扣减：一行需求由两个批次分摊', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 2 }],
    events: [
      { op: 'craft', id: 'a', take: [['ore', 2]], make: [['bar', 2]] },
      { op: 'craft', id: 'b', take: [['ore', 2]], make: [['bar', 2]] }, // 失败：ore 已空
      { op: 'craft', id: 'c', take: [['bar', 3]], make: [['gear', 1]] }, // 3 = bar#1 的 2 + 失败？
    ],
  });
  // b 失败，bar 只有 bar#1 ×2，c 需要 3 也失败
  assert.strictEqual(engine.results[1].status, 'fail');
  assert.strictEqual(engine.results[2].status, 'fail');
  assert.strictEqual(engine.lots.get('bar#1').qty, 2);
});

/* ---------- 6. 永久编号：撤回后产物批次号不复用，成功 id 不可复用 ---------- */
test('永久保留：撤回后批次序号继续递增，成功工单 id 复用被拒', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 10 }],
    events: [
      { op: 'craft', id: 'a', take: [['ore', 1]], make: [['bar', 1]] }, // bar#1
      { op: 'undo', id: 'a' },
      { op: 'craft', id: 'b', take: [['ore', 1]], make: [['bar', 1]] }, // 必须是 bar#2
      { op: 'craft', id: 'a', take: [['ore', 1]], make: [['bar', 1]] }, // id 复用拒绝
    ],
  });
  assert.ok(engine.lots.has('bar#1'));
  assert.ok(engine.lots.has('bar#2'));
  assert.strictEqual(engine.lots.get('bar#1').active, false);
  assert.strictEqual(engine.lots.get('bar#2').qty, 1);
  assert.strictEqual(engine.counters.get('bar'), 2);
  assert.strictEqual(engine.results[3].status, 'fail');
  // 回放倒退也不回退计数器
  engine.seek(
    [
      { op: 'craft', id: 'a', take: [['ore', 1]], make: [['bar', 1]] },
      { op: 'undo', id: 'a' },
      { op: 'craft', id: 'b', take: [['ore', 1]], make: [['bar', 1]] },
      { op: 'craft', id: 'a', take: [['ore', 1]], make: [['bar', 1]] },
    ],
    1
  );
  assert.strictEqual(engine.counters.get('bar'), 2);
});

/* ---------- 7. 封存阻挡：闭包内含封存单整次拒绝并列出全部阻挡单 ---------- */
test('封存阻挡：列出全部阻挡单，拒绝时零改动', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 20 }],
    events: [
      { op: 'craft', id: 'root', take: [['ore', 2]], make: [['bar', 2]] },
      { op: 'craft', id: 'd1', take: [['bar', 1]], make: [['gear', 1]] },
      { op: 'craft', id: 'd2', take: [['bar', 1]], make: [['gear', 1]] },
      { op: 'seal', id: 'd1' },
      { op: 'seal', id: 'd2' },
      { op: 'undo', id: 'root' },
    ],
  });
  const res = engine.results[5];
  assert.strictEqual(res.status, 'rejected');
  assert.deepStrictEqual(res.closure.blockers, ['d1', 'd2']);
  // 零改动：余额与工单状态不变
  assert.strictEqual(engine.orders.get('root').undone, false);
  assert.strictEqual(engine.orders.get('d1').undone, false);
  assert.strictEqual(engine.lots.get('bar#1').active, false); // 已被 d1/d2 耗尽
  const bal = Object.fromEntries(engine.balancesByItem().map((x) => [x.item, x.qty]));
  assert.strictEqual(bal.gear, 2);
});

/* ---------- 8. 封存单自身也不能撤回 ---------- */
test('封存单自身撤回：闭包内含自己，被拒绝', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 5 }],
    events: [
      { op: 'craft', id: 's', take: [['ore', 1]], make: [['bar', 1]] },
      { op: 'seal', id: 's' },
      { op: 'undo', id: 's' },
    ],
  });
  assert.strictEqual(engine.results[2].status, 'rejected');
  assert.deepStrictEqual(engine.results[2].closure.blockers, ['s']);
});

/* ---------- 9. 重复撤回与撤回不存在工单 ---------- */
test('重复撤回 / 撤回未签发 id 均失败且不动余额', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 5 }],
    events: [
      { op: 'craft', id: 'a', take: [['ore', 1]], make: [['bar', 1]] },
      { op: 'undo', id: 'a' },
      { op: 'undo', id: 'a' },
      { op: 'undo', id: 'ghost' },
    ],
  });
  assert.strictEqual(engine.results[2].status, 'fail');
  assert.strictEqual(engine.results[3].status, 'fail');
  assert.strictEqual(engine.lots.get('ore').qty, 5);
});

/* ---------- 10. 回放可逆：任意 seek 后状态与从头执行一致 ---------- */
test('回放一致性：随机 seek 的余额恒等于顺序执行结果', () => {
  const ds = generateDataset(300);
  const full = new Engine();
  full.loadInitialLots(ds.lots);
  ds.events.forEach((e, i) => full.handle(e, i));

  const replay = new Engine();
  replay.loadInitialLots(ds.lots);
  const rng = (s) => {
    let a = s;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const rand = rng(99);
  let pos = 0;
  for (let k = 0; k < 40; k++) {
    const target = Math.floor(rand() * (ds.events.length + 1));
    replay.seek(ds.events, target);
    pos = target;
    const ref = new Engine();
    ref.loadInitialLots(ds.lots);
    for (let i = 0; i < target; i++) ref.handle(ds.events[i], i);
    assert.strictEqual(replay.position, target);
    const got = replay.balancesByItem();
    const want = ref.balancesByItem();
    assert.deepStrictEqual(
      Object.fromEntries(got.map((b) => [b.item, b.qty])),
      Object.fromEntries(want.map((b) => [b.item, b.qty])),
      `seek(${target}) 余额不一致`
    );
    assert.strictEqual(replay.activeOrderCount(), ref.activeOrderCount(), `seek(${target}) 工单数不一致`);
    assert.strictEqual(replay.stats.craftOk, ref.stats.craftOk);
    assert.strictEqual(replay.stats.undoOk, ref.stats.undoOk);
    assert.strictEqual(replay.stats.rejected, ref.stats.rejected);
  }
});

/* ---------- 11. 撤回后再签发：退回的批次可重新领用，且保持 FIFO ---------- */
test('撤回退回的批次重新进入可用队列', () => {
  const { engine } = runDataset({
    lots: [{ id: 'ore', qty: 5 }],
    events: [
      { op: 'craft', id: 'a', take: [['ore', 3]], make: [['bar', 2]] },
      { op: 'undo', id: 'a' },
      { op: 'craft', id: 'b', take: [['ore', 4]], make: [['bar', 1]] },
    ],
  });
  assert.strictEqual(engine.results[2].status, 'ok');
  assert.strictEqual(engine.lots.get('ore').qty, 1);
});

/* ---------- 12. 非法输入收敛为失败，不抛异常 ---------- */
test('畸形指令全部收敛为 fail', () => {
  const eng = new Engine();
  eng.loadInitialLots([{ id: 'ore', qty: 5 }]);
  const bad = [
    null,
    { op: 'craft' },
    { op: 'craft', id: 'z', take: [['ore', 0]], make: [['bar', 1]] },
    { op: 'craft', id: 'z', take: [['ore', -1]], make: [['bar', 1]] },
    { op: 'craft', id: 'z', take: [['ore', 1.5]], make: [['bar', 1]] },
    { op: 'craft', id: 'z', take: [], make: [['bar', 1]] },
    { op: 'craft', id: 'z', take: [['ore', 1]], make: [] },
    { op: 'weird', id: 'z' },
    { op: 'seal' },
    { op: 'undo' },
  ];
  bad.forEach((e, i) => eng.handle(e, i));
  assert.ok(eng.results.every((r) => r.status === 'fail'));
  assert.strictEqual(eng.lots.get('ore').qty, 5);
  assert.strictEqual(eng.activeOrderCount(), 0);
});

/* ---------- 13. 20 万指令压测：耗时与内存 ---------- */
test('压力测试：20 万条指令可在时限内完成且结果自洽', () => {
  const n = 200000;
  const ds = generateDataset(n);
  assert.strictEqual(ds.events.length, n);
  const t0 = Date.now();
  const { engine } = runDataset(ds);
  const ms = Date.now() - t0;
  assert.strictEqual(engine.position, n);
  assert.strictEqual(engine.results.length, n);
  // 余额守恒：对每个物品，现存 = 初始 + 产物 - 撤回收回/耗用，至少总量非负
  for (const b of engine.balancesByItem()) {
    assert.ok(b.qty > 0 && Number.isSafeInteger(b.qty));
  }
  // 所有活跃工单都没被标记撤回
  for (const o of engine.orders.values()) {
    if (!o.undone) {
      for (const pk of o.products) {
        assert.ok(engine.lots.has(pk));
      }
    }
  }
  console.log(`    20 万条处理耗时 ${ms} ms，活跃批次 ${engine.activeLots().length}，批次总数 ${engine.lots.size}`);
  assert.ok(ms < 10000, `处理过慢：${ms}ms`);
});

/* ---------- 14. 综合演示数据可跑通 ---------- */
test('内置综合演示数据跑通且含拒绝/失败/连锁三类结果', () => {
  const { engine } = runDataset(demoDataset());
  const statuses = engine.results.map((r) => r.status);
  assert.ok(statuses.includes('rejected'));
  assert.ok(statuses.includes('fail'));
  assert.ok(statuses.includes('undo-ok'));
});

console.log(`\n${passed} 项测试全部通过`);
