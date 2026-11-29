/* 求解器测试：node test/run-tests.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const solver = require('../js/solver.js');

let passed = 0;
function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok - ' + name);
  } catch (e) {
    console.error('  FAIL - ' + name);
    console.error(e);
    process.exitCode = 1;
  }
}

const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'blueprint-equivalence.json'), 'utf8'));

function pairsToObj(pairs) {
  const o = {};
  pairs.forEach(p => { o[p.left] = p.right; });
  return o;
}

console.log('基本等价与规范最小');
ok('样例：等价且映射唯一', () => {
  const r = solver.solveEquivalence({ types: sample.types, left: sample.left, right: sample.right });
  assert.strictEqual(r.status, 'equivalent', r.reason || r.message);
  assert.deepStrictEqual(pairsToObj(r.deviceMap), { 1: 8, 2: 7, 3: 30 });
  const pm = {};
  r.portMap.forEach(p => { pm[p.leftDevice + '.' + p.leftPort] = p.rightPort; });
  assert.strictEqual(pm['3.in0'], 'in1');
  assert.strictEqual(pm['3.in1'], 'in0');
  assert.strictEqual(pm['3.out'], 'out');
});

ok('样例：导出的对应表能通过重查', () => {
  const r = solver.solveEquivalence({ types: sample.types, left: sample.left, right: sample.right });
  const v = solver.verifyMapping({ types: sample.types, left: sample.left, right: sample.right, deviceMap: r.deviceMap, portMap: r.portMap });
  assert.strictEqual(v.ok, true, v.message);
});

ok('频道不同 -> 无解', () => {
  const right2 = JSON.parse(JSON.stringify(sample.right));
  right2.edges[0][4] = 'green';
  const r = solver.solveEquivalence({ types: sample.types, left: sample.left, right: right2 });
  assert.strictEqual(r.status, 'none');
});

ok('坐标/编号/线的文件顺序不参与判定', () => {
  const right2 = JSON.parse(JSON.stringify(sample.right));
  right2.devices.forEach(d => { d.xy = [Math.random(), Math.random()]; });
  right2.edges.reverse();
  right2.devices.reverse();
  const r = solver.solveEquivalence({ types: sample.types, left: sample.left, right: right2 });
  assert.strictEqual(r.status, 'equivalent', r.reason);
});

console.log('规则细节');
const T = {
  src: [{ name: 'out', dir: 'out' }],
  hub: [
    { name: 'a', dir: 'in', group: 'g' },
    { name: 'b', dir: 'in', group: 'g' },
    { name: 'fix', dir: 'in' },
    { name: 'out', dir: 'out' }
  ]
};

ok('固定孔不能对组孔/异名孔', () => {
  const left = {
    devices: [{ id: 1, type: 'src' }, { id: 2, type: 'hub' }],
    edges: [[1, 'out', 2, 'fix', 'c']]
  };
  const right = {
    devices: [{ id: 1, type: 'src' }, { id: 2, type: 'hub' }],
    edges: [[1, 'out', 2, 'a', 'c']] // a 是组孔，fix 是固定孔 -> 不等价
  };
  const r = solver.solveEquivalence({ types: T, left, right });
  assert.strictEqual(r.status, 'none');
});

ok('组内可换：两根线进同组两孔可互换', () => {
  const left = {
    devices: [{ id: 1, type: 'src', external: 'X' }, { id: 2, type: 'src', external: 'Y' }, { id: 3, type: 'hub' }],
    edges: [[1, 'out', 3, 'a', 'c'], [2, 'out', 3, 'b', 'c']]
  };
  const right = {
    devices: [{ id: 1, type: 'src', external: 'X' }, { id: 2, type: 'src', external: 'Y' }, { id: 3, type: 'hub' }],
    edges: [[1, 'out', 3, 'b', 'c'], [2, 'out', 3, 'a', 'c']]
  };
  const r = solver.solveEquivalence({ types: T, left, right });
  assert.strictEqual(r.status, 'equivalent', r.reason);
});

ok('回接线挪到固定孔后不再是同一模块', () => {
  // 左：hub.out 回到自己的组孔 a；右：hub.out 回到固定孔 fix
  const left = { devices: [{ id: 1, type: 'hub' }], edges: [[1, 'out', 1, 'a', 'c']] };
  const right = { devices: [{ id: 1, type: 'hub' }], edges: [[1, 'out', 1, 'fix', 'c']] };
  const r = solver.solveEquivalence({ types: T, left, right });
  assert.strictEqual(r.status, 'none');
});

ok('自环+平行边重数必须一致', () => {
  const left = { devices: [{ id: 1, type: 'hub' }], edges: [[1, 'out', 1, 'a', 'c'], [1, 'out', 1, 'a', 'c']] };
  const right1 = { devices: [{ id: 1, type: 'hub' }], edges: [[1, 'out', 1, 'b', 'c'], [1, 'out', 1, 'b', 'c']] };
  assert.strictEqual(solver.solveEquivalence({ types: T, left, right: right1 }).status, 'equivalent');
  const right2 = { devices: [{ id: 1, type: 'hub' }], edges: [[1, 'out', 1, 'b', 'c']] };
  assert.strictEqual(solver.solveEquivalence({ types: T, left, right: right2 }).status, 'none');
});

ok('未命名只配未命名，命名须同名', () => {
  const left = { devices: [{ id: 1, type: 'src', external: 'A' }], edges: [] };
  const right = { devices: [{ id: 1, type: 'src' }], edges: [] };
  assert.strictEqual(solver.solveEquivalence({ types: T, left, right }).status, 'none');
  const right2 = { devices: [{ id: 1, type: 'src', external: 'B' }], edges: [] };
  assert.strictEqual(solver.solveEquivalence({ types: T, left, right: right2 }).status, 'none');
});

ok('多解取规范最小（乙方编号序列）', () => {
  // 两台完全一样的孤立 src，甲方 1,2；乙方 9,5 -> 1->5, 2->9
  const left = { devices: [{ id: 1, type: 'src' }, { id: 2, type: 'src' }], edges: [] };
  const right = { devices: [{ id: 9, type: 'src' }, { id: 5, type: 'src' }], edges: [] };
  const r = solver.solveEquivalence({ types: T, left, right });
  assert.deepStrictEqual(pairsToObj(r.deviceMap), { 1: 5, 2: 9 });
});

ok('多解取规范最小（端口名码点序）', () => {
  // 单 hub 自环占一个组孔，另一组孔空闲：a->a, b->b 为最小
  const left = { devices: [{ id: 1, type: 'hub' }], edges: [[1, 'out', 1, 'a', 'c']] };
  const right = { devices: [{ id: 1, type: 'hub' }], edges: [[1, 'out', 1, 'b', 'c']] };
  const r = solver.solveEquivalence({ types: T, left, right });
  assert.strictEqual(r.status, 'equivalent');
  const pm = {};
  r.portMap.forEach(p => { pm[p.leftPort] = p.rightPort; });
  assert.strictEqual(pm.a, 'b'); // 自环在 a，只能对 b
  assert.strictEqual(pm.b, 'a');
});

ok('锁定强制非平凡解，可取消', () => {
  const left = { devices: [{ id: 1, type: 'src' }, { id: 2, type: 'src' }], edges: [] };
  const right = { devices: [{ id: 5, type: 'src' }, { id: 9, type: 'src' }], edges: [] };
  const r1 = solver.solveEquivalence({ types: T, left, right, locks: [{ left: 1, right: 9 }] });
  assert.deepStrictEqual(pairsToObj(r1.deviceMap), { 1: 9, 2: 5 });
  const r2 = solver.solveEquivalence({ types: T, left, right, locks: [] });
  assert.deepStrictEqual(pairsToObj(r2.deviceMap), { 1: 5, 2: 9 });
});

ok('锁定导致无解时要明确', () => {
  const left = { devices: [{ id: 1, type: 'src', external: 'A' }, { id: 2, type: 'src' }], edges: [] };
  const right = { devices: [{ id: 1, type: 'src', external: 'A' }, { id: 2, type: 'src' }], edges: [] };
  // 锁定本身违反外接名规则 -> 报错
  const r1 = solver.solveEquivalence({ types: T, left, right, locks: [{ left: 1, right: 2 }] });
  assert.strictEqual(r1.status, 'error');
  // 锁定合法但排除全部解 -> 明确无解
  const L2 = { devices: [{ id: 1, type: 'src' }, { id: 2, type: 'src' }, { id: 3, type: 'hub' }], edges: [[1, 'out', 3, 'fix', 'c']] };
  const R2 = { devices: [{ id: 10, type: 'src' }, { id: 20, type: 'src' }, { id: 30, type: 'hub' }], edges: [[10, 'out', 30, 'fix', 'c']] };
  const r2 = solver.solveEquivalence({ types: T, left: L2, right: R2, locks: [{ left: 2, right: 10 }] });
  assert.strictEqual(r2.status, 'none');
  assert.ok(/锁定/.test(r2.reason), r2.reason);
});

console.log('输入校验');
ok('超限拒绝', () => {
  const devs = [];
  for (let i = 1; i <= 81; i++) devs.push({ id: i, type: 'src' });
  const r = solver.solveEquivalence({ types: T, left: { devices: devs, edges: [] }, right: { devices: devs, edges: [] } });
  assert.strictEqual(r.status, 'error');
});

ok('方向非法的线被拒绝', () => {
  const left = { devices: [{ id: 1, type: 'hub' }, { id: 2, type: 'src' }], edges: [[1, 'fix', 2, 'out', 'c']] };
  const right = { devices: [{ id: 1, type: 'hub' }, { id: 2, type: 'src' }], edges: [] };
  const r = solver.solveEquivalence({ types: T, left, right });
  assert.strictEqual(r.status, 'error');
});

console.log('性能：80 台重复模块');
function genModules(n, seed) {
  // n 个相同 hub 模块：环 + 平行边 + 自环，共 4n 条有向线
  // 每个模块：out -> 下一模块 in 组孔 a/b（两频道各一），out -> 下一模块 fix，out -> 自环 a
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const mk = ids => {
    const edges = [];
    for (let i = 0; i < n; i++) {
      const cur = ids[i], nxt = ids[(i + 1) % n];
      edges.push([cur, 'out', nxt, i % 2 ? 'a' : 'b', 'red']);
      edges.push([cur, 'out', nxt, i % 2 ? 'b' : 'a', 'blue']);
      edges.push([cur, 'out', nxt, 'fix', 'red']);
      edges.push([cur, 'out', cur, i % 3 ? 'a' : 'b', 'self']);
    }
    return { devices: ids.map(id => ({ id, type: 'hub', xy: [rnd() * 10, rnd() * 10] })), edges };
  };
  const leftIds = [], rightIds = [];
  for (let i = 1; i <= n; i++) { leftIds.push(i); rightIds.push(i); }
  // 右图编号随机置换 + 线顺序打乱 + 组孔 a/b 随机互换
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [rightIds[i], rightIds[j]] = [rightIds[j], rightIds[i]];
  }
  const left = mk(leftIds);
  const right = mk(rightIds);
  for (let i = right.edges.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [right.edges[i], right.edges[j]] = [right.edges[j], right.edges[i]];
  }
  right.edges = right.edges.map(e => {
    const swapA = rnd() < 0.5, swapB = rnd() < 0.5;
    const conv = (p, sw) => (sw && (p === 'a' || p === 'b')) ? (p === 'a' ? 'b' : 'a') : p;
    // 注意：同一台设备的源/目端口互换必须一致才等价；这里只换目标端口且按目标设备一致地换
    return e;
  });
  // 按目标设备一致地置换组孔（保持等价）
  const portSwap = {};
  rightIds.forEach(id => { portSwap[id] = rnd() < 0.5; });
  right.edges = right.edges.map(e => {
    const t = e[2];
    let tp = e[3];
    if (portSwap[t] && (tp === 'a' || tp === 'b')) tp = tp === 'a' ? 'b' : 'a';
    let sp = e[1];
    const s = e[0];
    if (portSwap[s] && (sp === 'a' || sp === 'b')) sp = sp === 'a' ? 'b' : 'a';
    return [s, sp, t, tp, e[4]];
  });
  return { left, right };
}

ok('80 台重复模块（320 线）8 秒内完成', () => {
  const { left, right } = genModules(80, 42);
  assert.strictEqual(left.edges.length, 320);
  const t0 = Date.now();
  const r = solver.solveEquivalence({ types: T, left, right });
  const ms = Date.now() - t0;
  assert.strictEqual(r.status, 'equivalent', r.reason || r.message);
  assert.ok(ms < 8000, '耗时 ' + ms + 'ms 超过 8s');
  console.log('    求解耗时 ' + ms + 'ms, 步数 ' + r.stats.steps);
  const v = solver.verifyMapping({ types: T, left, right, deviceMap: r.deviceMap, portMap: r.portMap });
  assert.strictEqual(v.ok, true, v.message);
});

ok('80 台重复模块：改一根线即无解且快速判定', () => {
  const { left, right } = genModules(80, 7);
  right.edges[5][4] = 'tampered-channel';
  const t0 = Date.now();
  const r = solver.solveEquivalence({ types: T, left, right });
  const ms = Date.now() - t0;
  assert.strictEqual(r.status, 'none');
  assert.ok(ms < 8000, '耗时 ' + ms + 'ms 超过 8s');
  console.log('    判定耗时 ' + ms + 'ms');
});

ok('40 组全同孤立模块（巨大自同构）', () => {
  const devsL = [], devsR = [];
  for (let i = 1; i <= 80; i++) {
    devsL.push({ id: i, type: 'src' });
    devsR.push({ id: 81 - i, type: 'src' });
  }
  const t0 = Date.now();
  const r = solver.solveEquivalence({ types: T, left: { devices: devsL, edges: [] }, right: { devices: devsR, edges: [] } });
  const ms = Date.now() - t0;
  assert.strictEqual(r.status, 'equivalent');
  assert.strictEqual(r.deviceMap[0].right, 1); // 规范最小
  assert.ok(ms < 8000);
  console.log('    求解耗时 ' + ms + 'ms');
});

console.log(passed + ' 项通过' + (process.exitCode ? '（有失败）' : ''));
