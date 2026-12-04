// 暴力枚举：枚举实物牌的全部排列（每张实物等概率），按观测筛选后统计。
// 仅用于小牌堆（N<=8）与 core.js 的 BigInt DP 结果逐一对照。
import { test } from "node:test";
import assert from "node:assert/strict";
import { infer, reduceFrac } from "../js/core.js";

function bruteForce(model) {
  const cards = [];
  model.counts.forEach((d, t) => {
    for (let i = 0; i < d.count; i++) cards.push(t);
  });
  const T = model.counts.length;
  const N = cards.length;
  const S = model.rounds.reduce((a, r) => a + r.size, 0);

  const used = new Array(N).fill(false);
  const perm = [];
  let Z = 0n;
  let terminal = 0n; // 满足观测的完整排列数（下一张的条件空间分母）
  const slotHits = new Array(T).fill(0n);
  const nextHits = new Array(T).fill(0n);

  const checkRound = (ri, seq) => {
    const r = model.rounds[ri];
    const base = model.rounds.slice(0, ri).reduce((a, x) => a + x.size, 0);
    for (const o of r.slots || []) {
      if (seq[base + o.slot] !== model.counts.findIndex((c) => c.type === o.type)) return false;
    }
    for (const o of r.counts || []) {
      const set = new Set(o.types.map((ty) => model.counts.findIndex((c) => c.type === ty)));
      let k = 0;
      for (let j = 0; j < r.size; j++) if (set.has(seq[base + j])) k++;
      if (k !== o.count) return false;
    }
    return true;
  };

  const walk = (pos) => {
    if (pos === N) {
      for (let i = 0; i < model.rounds.length; i++) {
        if (!checkRound(i, perm)) return;
      }
      Z++;
      terminal++;
      const q = model.query;
      const qBase = model.rounds.slice(0, q.round).reduce((a, r) => a + r.size, 0);
      slotHits[perm[qBase + q.slot]]++;
      if (S < N) nextHits[perm[S]]++;
      return;
    }
    for (let i = 0; i < N; i++) {
      if (used[i]) continue;
      used[i] = true;
      perm[pos] = cards[i];
      walk(pos + 1);
      used[i] = false;
    }
  };
  walk(0);

  if (Z === 0n) return { Z, slot: null, next: null };
  return {
    Z,
    slot: slotHits.map((h) => reduceFrac(h, Z)),
    next: S < N ? nextHits.map((h) => reduceFrac(h, terminal)) : null,
  };
}

const sampleModel = {
  counts: [
    { type: "amber", count: 2 },
    { type: "blue", count: 2 },
    { type: "jade", count: 1 },
  ],
  rounds: [
    { size: 2, slots: [], counts: [{ types: ["amber", "jade"], count: 1 }] },
    { size: 1, slots: [{ slot: 0, type: "blue" }], counts: [] },
  ],
  query: { round: 0, slot: 1 },
};

test("样例 covered-hand.json：与全排列枚举一致", () => {
  const res = infer(sampleModel);
  assert.equal(res.ok, true);
  assert.equal(res.consistent, true);
  const bf = bruteForce(sampleModel);
  assert.ok(bf.Z > 0n);
  res.slotProbs.forEach((p, t) => assert.deepEqual(p, bf.slot[t]));
  res.nextProbs.forEach((p, t) => assert.deepEqual(p, bf.next[t]));
});

test("无观测时：任意查询槽与下一张都服从牌堆先验 c_t/N", () => {
  const model = {
    counts: [
      { type: "a", count: 3 },
      { type: "b", count: 2 },
      { type: "c", count: 1 },
    ],
    rounds: [
      { size: 2, slots: [], counts: [] },
      { size: 1, slots: [], counts: [] },
    ],
    query: { round: 0, slot: 1 },
  };
  const res = infer(model);
  const N = 6;
  model.counts.forEach((c, t) => {
    assert.deepEqual(res.slotProbs[t], reduceFrac(BigInt(c.count), BigInt(N)));
    assert.deepEqual(res.nextProbs[t], reduceFrac(BigInt(c.count), BigInt(N)));
  });
});

test("模糊随机模型：与全排列枚举一致（含锁槽/集合/多批）", () => {
  const rand = mulberry32(20261205);
  const typePool = ["a", "b", "c", "d"];
  for (let trial = 0; trial < 40; trial++) {
    const T = 2 + Math.floor(rand() * 3);
    const counts = [];
    for (let t = 0; t < T; t++) counts.push({ type: typePool[t], count: 1 + Math.floor(rand() * 2) });
    if (counts.reduce((a, c) => a + c.count, 0) > 8) { trial--; continue; }
    const r1 = { size: 1 + Math.floor(rand() * 2), slots: [], counts: [] };
    const r2 = { size: 1 + Math.floor(rand() * 2), slots: [], counts: [] };
    if (r1.size + r2.size > counts.reduce((a, c) => a + c.count, 0)) { trial--; continue; }
    if (rand() < 0.6) {
      r1.slots.push({ slot: 0, type: typePool[Math.floor(rand() * T)] });
    }
    if (rand() < 0.5) {
      const k = 1 + Math.floor(rand() * T);
      const set = shuffle(typePool.slice(0, T), rand).slice(0, k);
      r2.counts.push({ types: set, count: Math.floor(rand() * (r2.size + 1)) });
    }
    const model = {
      counts,
      rounds: [r1, r2],
      query: { round: Math.floor(rand() * 2), slot: 0 },
    };
    const res = infer(model);
    assert.equal(res.ok, true);
    const bf = bruteForce(model);
    if (bf.Z === 0n) {
      assert.equal(res.consistent, false);
    } else {
      assert.equal(res.consistent, true);
      res.slotProbs.forEach((p, t) => assert.deepEqual(p, bf.slot[t]));
      if (bf.next) res.nextProbs.forEach((p, t) => assert.deepEqual(p, bf.next[t]));
      else assert.equal(res.nextProbs, null);
    }
  }
});

test("观测矛盾：返回无解且不带概率", () => {
  const model = {
    counts: [
      { type: "a", count: 1 },
      { type: "b", count: 2 },
    ],
    rounds: [{ size: 2, slots: [], counts: [{ types: ["a"], count: 2 }] }],
    query: { round: 0, slot: 0 },
  };
  const res = infer(model);
  assert.equal(res.consistent, false);
  assert.equal(res.slotProbs, undefined);
});

test("库存耗尽：无下一张，但槽位概率仍可算", () => {
  const model = {
    counts: [
      { type: "a", count: 2 },
      { type: "b", count: 1 },
    ],
    rounds: [
      { size: 2, slots: [], counts: [] },
      { size: 1, slots: [], counts: [] },
    ],
    query: { round: 0, slot: 0 },
  };
  const res = infer(model);
  assert.equal(res.consistent, true);
  assert.equal(res.S, 3);
  assert.equal(res.N, 3);
  assert.equal(res.nextProbs, null);
  assert.ok(res.slotProbs.every((p) => p.den > 0n));
});

test("抽牌总数超过牌堆：校验报错", () => {
  const model = {
    counts: [
      { type: "a", count: 1 },
      { type: "b", count: 1 },
    ],
    rounds: [
      { size: 2, slots: [], counts: [] },
      { size: 1, slots: [], counts: [] },
    ],
    query: { round: 0, slot: 0 },
  };
  const res = infer(model);
  assert.equal(res.ok, false);
  assert.ok(res.errors.length > 0);
});

test("删掉全部观测：保留批次张数，退回先验", () => {
  const model = {
    counts: [
      { type: "a", count: 2 },
      { type: "b", count: 2 },
    ],
    rounds: [
      { size: 2, slots: [], counts: [] },
      { size: 1, slots: [], counts: [] },
    ],
    query: { round: 1, slot: 0 },
  };
  const res = infer(model);
  assert.deepEqual(res.slotProbs[0], reduceFrac(1n, 2n));
  assert.deepEqual(res.slotProbs[1], reduceFrac(1n, 2n));
});

function mulberry32(seed) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rand) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
