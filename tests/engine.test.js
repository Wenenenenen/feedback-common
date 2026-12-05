// 引擎测试：node tests/engine.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  validateData, validateInterval, mergeIntervals, earliestDeparture,
  propagate, rebuildPath, buildExport,
} from '../engine.js';

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}

// ---------- 样例数据 ----------
const sample = JSON.parse(readFileSync(new URL('../samples/guard-sound.json', import.meta.url)));

test('样例：yard→hall→loft 两次穿门', () => {
  const r = propagate(sample, sample.pulses[0]);
  const idx = Object.fromEntries(sample.rooms.map((n, i) => [n, i]));
  assert.deepEqual(
    [r.labels[idx.yard].tick, r.labels[idx.yard].power], [0, 5]);
  assert.deepEqual(
    [r.labels[idx.hall].tick, r.labels[idx.hall].power], [4, 4]);
  assert.deepEqual(
    [r.labels[idx.loft].tick, r.labels[idx.loft].power], [9, 2]);
  const path = rebuildPath(r.labels, idx.loft);
  assert.deepEqual(path.doors, [1, 2]);
  const exp = buildExport(sample, r).find((x) => x.room === 'loft');
  assert.deepEqual(exp.path, ['yard', 'hall', 'loft']);
});

// ---------- 区间工具 ----------
test('合并：相邻左闭右开区间可并为一段', () => {
  assert.deepEqual(mergeIntervals([[2, 4], [4, 7]]), [[2, 7]]);
  assert.deepEqual(mergeIntervals([[2, 4], [6, 9]]), [[2, 4], [6, 9]]);
  assert.deepEqual(mergeIntervals([[5, 5], [1, 3], [2, 4]]), [[1, 4]]);
});

test('最早出发：整段须被并集覆盖，含等候', () => {
  const m = mergeIntervals([[2, 4], [6, 9]]);
  assert.equal(earliestDeparture(m, 0, 2), 2);   // 第一段刚好容纳
  assert.equal(earliestDeparture(m, 0, 3), 6);   // 第一段不够，等第二段
  assert.equal(earliestDeparture(m, 7, 3), null); // 7+3>9
  assert.equal(earliestDeparture(m, 9, 1), null); // 右端点开区间
});

test('零耗时门：出发拍须落在左闭右开区间内', () => {
  const m = mergeIntervals([[5, 8]]);
  assert.equal(earliestDeparture(m, 5, 0), 5);
  assert.equal(earliestDeparture(m, 7, 0), 7);
  assert.equal(earliestDeparture(m, 8, 0), null); // 8 不在 [5,8)
  assert.equal(earliestDeparture(m, 10, 0), null);
});

test('校验：终点不晚于起点的区间被拒绝', () => {
  assert.equal(validateInterval([3, 2]), '终点 2 不晚于起点 3，拒绝修改');
  assert.equal(validateInterval([2, 2]), null); // 空区间合法（合并时丢弃）
  assert.equal(validateInterval([1, 9]), null);
});

// ---------- 传播规则 ----------
function mk(rooms, doors, pulses, until = 100) {
  return { until, rooms, doors, pulses };
}
const D = (id, from, to, ticks, loss, open) => ({ id, from, to, ticks, loss, open });

test('声音可在房间等候开门', () => {
  const d = mk(['a', 'b'], [D(1, 'a', 'b', 2, 1, [[5, 8]])], [{ id: 1, room: 'a', tick: 0, power: 5 }]);
  const r = propagate(d, d.pulses[0]);
  assert.equal(r.labels[1].tick, 7); // dep5 + 2
  assert.equal(r.labels[1].power, 4);
});

test('响度为零仍可通过，为负不能通过', () => {
  const d = mk(['a', 'b', 'c'], [
    D(1, 'a', 'b', 1, 5, [[0, 100]]),
    D(2, 'b', 'c', 1, 1, [[0, 100]]),
  ], [{ id: 1, room: 'a', tick: 0, power: 5 }]);
  const r = propagate(d, d.pulses[0]);
  assert.equal(r.labels[1].power, 0);           // 扣到 0，可听见
  assert.equal(r.labels[2], null);              // 再扣为负，不能通过
});

test('截止拍：恰在 until 到达算，晚于不算', () => {
  const d = mk(['a', 'b', 'c'], [
    D(1, 'a', 'b', 3, 0, [[0, 10]]),
    D(2, 'a', 'c', 4, 0, [[0, 10]]),
  ], [{ id: 1, room: 'a', tick: 0, power: 10 }], 3);
  const r = propagate(d, d.pulses[0]);
  assert.equal(r.labels[1].tick, 3);  // 3 == until，算
  assert.equal(r.labels[2], null);    // 4 > until
});

test('同拍到达取响度最大者', () => {
  const d = mk(['a', 'b'], [
    D(1, 'a', 'b', 2, 3, [[0, 10]]),
    D(2, 'a', 'b', 2, 1, [[0, 10]]),
  ], [{ id: 1, room: 'a', tick: 0, power: 10 }]);
  const r = propagate(d, d.pulses[0]);
  assert.equal(r.labels[1].power, 9);
  assert.equal(r.labels[1].door, 2);
});

test('更早到达优先于响度（即使更轻）', () => {
  const d = mk(['a', 'b', 'c'], [
    D(1, 'a', 'b', 1, 0, [[0, 100]]),
    D(2, 'b', 'c', 1, 0, [[0, 100]]),
    D(3, 'a', 'c', 5, 0, [[0, 100]]),
  ], [{ id: 1, room: 'a', tick: 0, power: 10 }]);
  // a→b→c: tick2 power10；直连: tick5 power10。取早的
  const r = propagate(d, d.pulses[0]);
  assert.equal(r.labels[2].tick, 2);
  assert.deepEqual(rebuildPath(r.labels, 2).doors, [1, 2]);
});

test('分段开放：穿门时段跨越关闭段则须等下一段', () => {
  const d = mk(['a', 'b'], [D(1, 'a', 'b', 3, 0, [[2, 4], [6, 9]])],
    [{ id: 1, room: 'a', tick: 0, power: 5 }]);
  const r = propagate(d, d.pulses[0]);
  assert.equal(r.labels[1].tick, 9); // dep6 + 3，第一段只有 2 拍不够
});

test('发声房本身在截止拍之后仍计入（无门可走）', () => {
  const d = mk(['a', 'b'], [D(1, 'a', 'b', 1, 0, [[0, 5]])],
    [{ id: 1, room: 'a', tick: 10, power: 3 }], 10);
  const r = propagate(d, d.pulses[0]);
  assert.deepEqual([r.labels[0].tick, r.labels[0].power], [10, 3]);
  assert.equal(r.labels[1], null);
});

test('修改开放区间后重算；非法区间拒绝并保留旧结果', () => {
  const d = mk(['a', 'b'], [D(1, 'a', 'b', 2, 0, [[2, 6]])],
    [{ id: 1, room: 'a', tick: 0, power: 5 }]);
  const before = propagate(d, d.pulses[0]);
  assert.equal(before.labels[1].tick, 4);

  const err = validateInterval([6, 2]);
  assert.ok(err);
  // 拒绝修改：数据与旧结果不动
  const again = propagate(d, d.pulses[0]);
  assert.equal(again.labels[1].tick, before.labels[1].tick);

  // 合法修改：推迟开放，结果随之改变
  d.doors[0].open = [[8, 12]];
  const after = propagate(d, d.pulses[0]);
  assert.equal(after.labels[1].tick, 10);
});

test('1e12 量级时标安全', () => {
  const T = 1e12;
  const d = mk(['a', 'b'], [D(1, 'a', 'b', T / 2, 0, [[0, T]])],
    [{ id: 1, room: 'a', tick: T / 4, power: 7 }], T);
  const r = propagate(d, d.pulses[0]);
  assert.equal(r.labels[1].tick, T / 4 + T / 2);
  assert.equal(r.labels[1].power, 7);
});

test('校验器：坏数据全部报错', () => {
  const bad = {
    until: -1,
    rooms: ['a', 'a'],
    doors: [{ id: 1, from: 'a', to: 'x', ticks: -1, loss: 0, open: [[3, 2]] }],
    pulses: [{ id: 1, room: 'a', tick: 0, power: 32 }],
  };
  const { errors } = validateData(bad);
  for (const key of ['until', '重复', '不存在', 'ticks', '终点', 'power']) {
    assert.ok(errors.some((e) => e.includes(key)), `缺少错误: ${key}`);
  }
});

// ---------- 随机对拍：独立的逐点覆盖 + 松弛到不动点 ----------
function bruteForce(data, pulse) {
  const idx = new Map(data.rooms.map((n, i) => [n, i]));
  const best = new Array(data.rooms.length).fill(null);
  best[idx.get(pulse.room)] = { tick: pulse.tick, power: pulse.power };
  const covers = (door, t, ticks) => {
    if (ticks === 0) return door.open.some(([l, r]) => l <= t && t < r);
    for (let x = t; x < t + ticks; x++) {
      const ok = door.open.some(([l, r]) => l <= x && x < r);
      if (!ok) return false;
    }
    return true;
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const door of data.doors) {
      const u = idx.get(door.from), v = idx.get(door.to);
      const cur = best[u];
      if (!cur) continue;
      if (cur.power - door.loss < 0) continue;
      let dep = null;
      for (let t = cur.tick; t + door.ticks <= data.until; t++) {
        if (covers(door, t, door.ticks)) { dep = t; break; }
      }
      if (dep === null) continue;
      const arr = dep + door.ticks, np = cur.power - door.loss;
      const old = best[v];
      if (!old || arr < old.tick || (arr === old.tick && np > old.power)) {
        best[v] = { tick: arr, power: np };
        changed = true;
      }
    }
  }
  return best;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

test('随机小图 200 组与暴力实现对拍', () => {
  const rand = rng(42);
  for (let g = 0; g < 200; g++) {
    const n = 2 + Math.floor(rand() * 5);
    const rooms = Array.from({ length: n }, (_, i) => `r${i}`);
    const doors = [];
    const m = 1 + Math.floor(rand() * 8);
    for (let k = 0; k < m; k++) {
      const from = rooms[Math.floor(rand() * n)];
      const to = rooms[Math.floor(rand() * n)];
      const ticks = Math.floor(rand() * 4);
      const loss = Math.floor(rand() * 4);
      const ivCount = 1 + Math.floor(rand() * 3);
      const open = [];
      for (let q = 0; q < ivCount; q++) {
        const l = Math.floor(rand() * 10);
        const r = l + Math.floor(rand() * 5);
        open.push([l, r]);
      }
      doors.push({ id: k + 1, from, to, ticks, loss, open });
    }
    const until = 6 + Math.floor(rand() * 8);
    const pulse = { id: 1, room: rooms[0], tick: Math.floor(rand() * 3), power: Math.floor(rand() * 8) };
    const data = { until, rooms, doors, pulses: [pulse] };
    const fast = propagate(data, pulse).labels.map((l) => l && { tick: l.tick, power: l.power });
    const brute = bruteForce(data, pulse);
    assert.deepEqual(fast, brute, `图 ${g} 不一致`);
  }
});

// ---------- 规模性能：800 房 / 4000 门 / 1e12 ----------
test('压力：800 房 4000 门 时标 1e12', () => {
  const rand = rng(7);
  const n = 800;
  const rooms = Array.from({ length: n }, (_, i) => `room${i}`);
  const doors = [];
  for (let k = 0; k < 4000; k++) {
    const u = Math.floor(rand() * n), v = Math.floor(rand() * n);
    const base = Math.floor(rand() * 1e12);
    const len = BigInt(Math.floor(rand() * 1e9));
    const open = [[base, Number(BigInt(base) + len)]];
    doors.push({
      id: k + 1, from: rooms[u], to: rooms[v],
      ticks: Math.floor(rand() * 1e6), loss: Math.floor(rand() * 5), open,
    });
  }
  const data = {
    until: 1e12, rooms, doors,
    pulses: [{ id: 1, room: rooms[0], tick: 0, power: 31 }],
  };
  const t0 = performance.now();
  const r = propagate(data, data.pulses[0]);
  const ms = performance.now() - t0;
  const reached = r.labels.filter(Boolean).length;
  console.log(`    到达 ${reached}/${n} 房，耗时 ${ms.toFixed(1)} ms`);
  assert.ok(ms < 2000, `传播过慢: ${ms}ms`);
  // 结果合法性：所有到达拍不晚于 until，响度非负
  for (const l of r.labels) {
    if (l) { assert.ok(l.tick <= 1e12); assert.ok(l.power >= 0 && l.power <= 31); }
  }
});

console.log(`\n${process.exitCode ? '存在失败' : `全部 ${passed} 项通过`}`);
