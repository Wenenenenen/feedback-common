/* 独立校验：用全排列暴力枚举对照引擎的 Shapley 结果。 */
'use strict';
const assert = require('assert');
const E = require('../src/engine.js');

function rng(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/* 暴力：对所有 k! 个加入顺序求边际差的精确平均 */
function bruteShapley(vFn, k) {
  const sum = new Array(k).fill(0n);
  const used = new Array(k).fill(false);
  const order = [];
  function rec() {
    if (order.length === k) {
      let mask = 0;
      let prev = vFn(0);
      for (const p of order) {
        mask |= 1 << p;
        const next = vFn(mask);
        sum[p] += BigInt(next - prev);
        prev = next;
      }
      return;
    }
    for (let i = 0; i < k; i++) {
      if (used[i]) continue;
      used[i] = true;
      order.push(i);
      rec();
      order.pop();
      used[i] = false;
    }
  }
  rec();
  const den = E.FACT[k];
  return sum.map((x) => E.fraction(x, den));
}

function randomGame(seed) {
  const r = rng(seed);
  const n = 4 + Math.floor(r() * 4); // 4..7
  const players = Array.from({ length: n }, (_, i) => 'P' + i);
  const goalCount = 2 + Math.floor(r() * 5);
  const goals = [];
  for (let g = 0; g < goalCount; g++) {
    const reqs = [];
    for (let p = 0; p < g; p++) if (r() < 0.35) reqs.push('G' + p);
    const slotCount = Math.floor(r() * 5); // 0..4
    const slots = [];
    for (let s = 0; s < slotCount; s++) {
      const cand = players.filter(() => r() < 0.55);
      slots.push(cand);
    }
    goals.push({ id: 'G' + g, requires: reqs, slots, score: Math.floor(r() * 13) - 6 });
  }
  return { players, goals };
}

let checked = 0;
for (let seed = 1; seed <= 60; seed++) {
  const data = randomGame(seed);
  const r = rng(seed * 7919 + 3);
  const game = E.parseGame(data);
  const topo = E.topoOrder(game);
  assert.ok(topo.order, 'seed ' + seed + ' 不应成环');
  const { comp } = E.buildCompletion(game, topo.order);
  const v = E.valueTable(game, comp);

  const all = Array.from({ length: game.n }, (_, i) => i);

  // 1) 总值 Shapley 对照暴力
  const got = E.shapleyForSubset(v, all);
  const brute = bruteShapley((mask) => v[mask], game.n);
  got.forEach((f, i) => {
    assert.deepStrictEqual([f.num, f.den], [brute[i].num, brute[i].den],
      'seed ' + seed + ' 玩家 ' + i + ' Shapley 不一致');
  });
  // 效率性：所有玩家合计 = v(全员) - v(空集)（空集可能有零槽目标）
  const sumNum = got.reduce((a, f) => a + f.num * (E.FACT[game.n] / f.den), 0n);
  assert.strictEqual(sumNum, BigInt(v[(1 << game.n) - 1] - v[0]) * E.FACT[game.n], 'seed ' + seed + ' 合计不等于总值');

  // 2) 单目标 Shapley 对照暴力
  for (let gi = 0; gi < game.goals.length; gi++) {
    const sg = E.shapleyForGoal(comp[gi], game.goals[gi].score, all);
    const sb = bruteShapley((mask) => (E.bitSet(comp[gi], mask) ? game.goals[gi].score : 0), game.n);
    sg.forEach((f, i) => assert.deepStrictEqual([f.num, f.den], [sb[i].num, sb[i].den],
      'seed ' + seed + ' 目标 ' + gi + ' 玩家 ' + i + ' 单目标 Shapley 不一致'));
  }

  // 3) 子集 Shapley 对照暴力（随机子集）
  const k = 2 + Math.floor(r() * (game.n - 1));
  const selected = all.slice().sort(() => r() - 0.5).slice(0, k);
  const sub = E.shapleyForSubset(v, selected);
  const subMask = selected.reduce((m, p) => m | (1 << p), 0);
  // 把选择集映射到 0..k-1
  const local = new Map(selected.map((p, i) => [p, i]));
  const vLocal = (mask) => {
    let full = 0;
    for (let i = 0; i < k; i++) if ((mask >>> i) & 1) full |= 1 << selected[i];
    return v[full];
  };
  const sb2 = bruteShapley(vLocal, k);
  sub.forEach((f, i) => assert.deepStrictEqual([f.num, f.den], [sb2[i].num, sb2[i].den],
    'seed ' + seed + ' 子集玩家 ' + i + ' Shapley 不一致'));

  checked++;
}
console.log('随机对拍通过：' + checked + ' 局');

/* 样例手算核对 */
{
  const data = {
    players: ['青', '白', '金', '蓝'],
    goals: [
      { id: '闸门', requires: [], slots: [['青', '白'], ['金']], score: 8 },
      { id: '升台', requires: ['闸门'], slots: [['金', '蓝']], score: 5 },
    ],
  };
  const game = E.parseGame(data);
  const topo = E.topoOrder(game);
  const { comp } = E.buildCompletion(game, topo.order);
  const v = E.valueTable(game, comp);
  const got = E.shapleyForSubset(v, [0, 1, 2, 3]).map(E.fracStr);
  assert.deepStrictEqual(got, ['13/6', '13/6', '26/3', '0']);
  const single = E.shapleyForGoal(comp[0], 8, [0, 1, 2, 3]).map(E.fracStr);
  assert.deepStrictEqual(single, ['4/3', '4/3', '16/3', '0']);
  assert.strictEqual(v[15], 13);
}
console.log('样例核对通过');

/* 环检测：返回真实环 */
{
  const data = {
    players: ['甲', '乙'],
    goals: [
      { id: 'A', requires: ['C'], slots: [['甲']], score: 1 },
      { id: 'B', requires: ['A'], slots: [['乙']], score: 1 },
      { id: 'C', requires: ['B'], slots: [['甲', '乙']], score: 1 },
    ],
  };
  const game = E.parseGame(data);
  const topo = E.topoOrder(game);
  assert.ok(topo.cycle, '应检测到环');
  const cyc = topo.cycle;
  assert.strictEqual(cyc[0], cyc[cyc.length - 1], '环应首尾相同');
  const idx = new Map(game.goals.map((g, i) => [g.id, i]));
  for (let i = 0; i + 1 < cyc.length; i++) {
    const from = idx.get(cyc[i]);
    const to = idx.get(cyc[i + 1]);
    assert.ok(game.goals[from].requires.includes(to), '环边不存在: ' + cyc[i] + ' -> ' + cyc[i + 1]);
  }
  assert.ok(cyc.length >= 3);
}
console.log('环检测通过');

/* 槽位冲突：Hall 违例 */
{
  const data = {
    players: ['甲', '乙', '丙'],
    goals: [{ id: 'G', requires: [], slots: [['甲', '乙'], ['甲'], ['乙']], score: 2 }],
  };
  const game = E.parseGame(data);
  const c = E.slotConflict(game.goals[0], 0b011); // 甲、乙：三个槽要三个人
  assert.strictEqual(c.kind, 'hall');
  assert.strictEqual(c.deficit, 1);
  // 无法容纳三个槽的玩家池只有甲、乙
  assert.deepStrictEqual(c.players.map((p) => game.players[p]).sort(), ['乙', '甲']);
  const empty = E.slotConflict(game.goals[0], 0);
  assert.strictEqual(empty.kind, 'empty');
  assert.deepStrictEqual(empty.slots, [0, 1, 2]);
}
console.log('槽位诊断通过');

/* 解析校验 */
{
  assert.throws(() => E.parseGame({ players: ['a', 'a'], goals: [] }), /重名/);
  assert.throws(() => E.parseGame({ players: ['a'], goals: [{ id: 'G', requires: [], slots: [['b']], score: 1 }] }), /未列出/);
  assert.throws(() => E.parseGame({ players: ['a'], goals: [{ id: 'G', requires: [], slots: [['a']], score: 1.5 }] }), /整数/);
  assert.throws(() => E.parseGame({ players: ['a'], goals: [{ id: 'G', requires: ['H'], slots: [], score: 1 }] }), /不存在/);
}
console.log('解析校验通过');
console.log('全部测试通过');
