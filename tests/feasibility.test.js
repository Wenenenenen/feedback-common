/* 对拍：逐个玩家子集，用暴力匹配与递归前置校验，核对位集加速后的完成集合与价值表。 */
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

function canStaff(slots, mask) {
  const m = slots.length;
  const used = new Array(32).fill(false);
  function dfs(j) {
    if (j === m) return true;
    const cand = slots[j];
    for (let k = 0; k < cand.length; k++) {
      const p = cand[k];
      if ((mask & (1 << p)) && !used[p]) {
        used[p] = true;
        if (dfs(j + 1)) return true;
        used[p] = false;
      }
    }
    return false;
  }
  return dfs(0);
}

function bruteCompletion(game) {
  const { goals, n } = game;
  const m = goals.length;
  const memo = goals.map(() => new Map());
  function done(gi, mask) {
    const cache = memo[gi];
    if (cache.has(mask)) return cache.get(mask);
    const g = goals[gi];
    let ok = g.requires.every((r) => done(r, mask));
    if (ok) ok = canStaff(g.slots, mask);
    cache.set(mask, ok);
    return ok;
  }
  const comp = [];
  for (let gi = 0; gi < m; gi++) comp.push(new Uint8Array(1 << n));
  for (let gi = 0; gi < m; gi++) {
    for (let mask = 0; mask < 1 << n; mask++) {
      if (done(gi, mask)) comp[gi][mask] = 1;
    }
  }
  return comp;
}

function randomGame(seed) {
  const r = rng(seed);
  const n = 3 + Math.floor(r() * 5); // 3..7
  const players = Array.from({ length: n }, (_, i) => 'P' + i);
  const goalCount = 1 + Math.floor(r() * 6);
  const goals = [];
  for (let g = 0; g < goalCount; g++) {
    const reqs = [];
    for (let p = 0; p < g; p++) if (r() < 0.4) reqs.push('G' + p);
    const slotCount = Math.floor(r() * 5); // 0..4
    const slots = [];
    for (let s = 0; s < slotCount; s++) {
      const cand = players.filter(() => r() < 0.5);
      slots.push(cand);
    }
    goals.push({ id: 'G' + g, requires: reqs, slots, score: Math.floor(r() * 15) - 7 });
  }
  return { players, goals };
}

let cases = 0;
for (let seed = 101; seed <= 160; seed++) {
  const raw = randomGame(seed);
  const game = E.parseGame(raw);
  const topo = E.topoOrder(game);
  assert.ok(topo.order, 'seed ' + seed + ' 不应成环');

  // 单目标槽位可行性
  for (const goal of game.goals) {
    const bits = E.buildSlotFeas(game, goal);
    for (let mask = 0; mask < 1 << game.n; mask++) {
      const want = canStaff(goal.slots, mask);
      assert.strictEqual(!!E.bitSet(bits, mask), want, 'seed ' + seed + ' 槽位可行性与暴力不一致');
    }
  }

  // 完整前置闭包
  const { comp } = E.buildCompletion(game, topo.order);
  const brute = bruteCompletion(game);
  for (let gi = 0; gi < game.goals.length; gi++) {
    for (let mask = 0; mask < 1 << game.n; mask++) {
      assert.strictEqual(!!E.bitSet(comp[gi], mask), !!brute[gi][mask],
        'seed ' + seed + ' 目标 ' + gi + ' 子集 ' + mask + ' 完成状态不一致');
    }
  }

  // 价值表：完成目标分数各计一次
  const v = E.valueTable(game, comp);
  for (let mask = 0; mask < 1 << game.n; mask++) {
    let want = 0;
    for (let gi = 0; gi < game.goals.length; gi++) {
      if (brute[gi][mask]) want += game.goals[gi].score;
    }
    assert.strictEqual(v[mask], want, 'seed ' + seed + ' 价值表不一致');
  }
  cases++;
}
console.log('槽位/前置/价值表对拍通过：' + cases + ' 局');
