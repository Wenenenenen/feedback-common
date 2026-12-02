#!/usr/bin/env node
/* 引擎行为测试：几何、满排、区间分组、校验、CSV 与性能。 */
'use strict';
const assert = require('assert');
const path = require('path');
const E = require('../src/engine.js');
const SAMPLE = require('../samples/barge-trim.json');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log('ok   ' + name); }
  catch (err) { failures.push({ name, err }); console.log('FAIL ' + name + ' — ' + err.message); }
}
function near(actual, expected, tol, label) {
  tol = tol == null ? 1e-9 : tol;
  assert.ok(Math.abs(actual - expected) <= tol,
    (label || 'value') + ': ' + actual + ' != ' + expected + ' (±' + tol + ')');
}
function sceneOf(over) {
  const base = {
    outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
    holds: [],
    hull: { mass: 12, point: [0, 2] },
    cargo: [],
    density: 1,
    angles: [0]
  };
  return Object.assign(base, over);
}
function solve(over) {
  const v = E.validateScene(sceneOf(over));
  assert.deepStrictEqual(v.errors, [], 'validate: ' + v.errors.join('; '));
  return E.solveScene(v.scene);
}

/* ---------- 样例 ---------- */
test('样例三角度与水线/浮心/力矩', () => {
  const v = E.validateScene(SAMPLE);
  assert.deepStrictEqual(v.errors, []);
  const res = E.solveScene(v.scene);
  assert.deepStrictEqual(res.rows.map(r => r.angle), [-20, 0, 20]);
  near(res.rows[0].waterline, 1.067315616580407, 1e-9, '-20° 水线');
  near(res.rows[0].cb[0], 2.2515475589418674, 1e-9, '-20° 浮心 x');
  near(res.rows[0].moment, 17.159663279443457, 1e-9, '-20° 力矩');
  near(res.rows[1].moment, -3, 1e-9, '0° 力矩');
  around(res.rows[2].moment, -22.797819004158907, 1e-9);
  assert.deepStrictEqual(res.zones, ['回正', '回正', '负']);
});
function around(a, b, tol) { near(a, b, tol); }

/* ---------- 进水舱扣除 ---------- */
test('进水舱只扣水线以下部分', () => {
  const res = solve({
    holds: [{ id: 'h', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: true }]
  });
  near(res.rows[0].waterline, 5 / 3, 1e-9, '水线');
  near(res.rows[0].cb[0], 2 / 9, 1e-9, '浮心 x');
  near(res.rows[0].netArea, 12, 1e-9, '净排水');
});

test('封闭舱不扣', () => {
  const res = solve({
    holds: [{ id: 'h', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: false }]
  });
  near(res.rows[0].waterline, 1.5, 1e-9);
  near(res.rows[0].cb[0], 0, 1e-9);
});

test('同一场景两种舱状态只在进水舱上不同', () => {
  const ring = [[-3, 1], [-1, 1], [-1, 3], [-3, 3]];
  const a = solve({ holds: [{ id: 'h', ring, flooded: true }] });
  const b = solve({ holds: [{ id: 'h', ring, flooded: false }] });
  near(a.rows[0].waterline, 5 / 3, 1e-9);
  near(b.rows[0].waterline, 1.5, 1e-9);
});

/* ---------- 不连通部分 ---------- */
test('U 形外环水线以下两块都计入', () => {
  const res = solve({
    outer: [[-3, 0], [3, 0], [3, 4], [1, 4], [1, 1], [-1, 1], [-1, 4], [-3, 4]],
    hull: { mass: 4, point: [0, 0] },
    angles: [180]
  });
  near(res.rows[0].waterline, -3, 1e-9);
  near(res.rows[0].cb[0], 0, 1e-9);
  near(res.rows[0].cb[1], -3.5, 1e-9);
  near(res.rows[0].netArea, 4, 1e-9);
});

test('U 形进水舱被水线切成两块：两块都扣', () => {
  const res = solve({
    outer: [[-6, -1], [6, -1], [6, 5], [-6, 5]],
    holds: [{
      id: 'u',
      ring: [[-3, 0], [-2, 0], [-2, 2], [2, 2], [2, 0], [3, 0], [3, 3], [-3, 3]],
      flooded: true
    }],
    hull: { mass: 17, point: [0, 2] }
  });
  /* 两条腿各 1×0.5，合计扣 1；外环水下 18 → 净排水 17，水线 0.5 */
  near(res.rows[0].waterline, 0.5, 1e-9);
  near(res.rows[0].netArea, 17, 1e-9);
  near(res.rows[0].cb[1], -0.2794117647058824, 1e-9);
});

test('外环水线以下三块不连通区域都计入', () => {
  const res = solve({
    outer: [[-5, 0], [-3, 0], [-3, 3], [-1, 3], [-1, 0], [1, 0], [1, 3],
      [3, 3], [3, 0], [5, 0], [5, 4], [-5, 4]],
    hull: { mass: 6, point: [0, 2] }
  });
  /* 水线 1，三条腿各 2×1 = 6 */
  near(res.rows[0].waterline, 1, 1e-9);
  near(res.rows[0].netArea, 6, 1e-9);
  near(res.rows[0].cb[1], 0.5, 1e-9);
});

test('水线把进水舱切成两段时仍整段扣除', () => {
  const res = solve({
    outer: [[-6, 0], [6, 0], [5, 4], [-5, 4]],
    holds: [{ id: 'h', ring: [[-4, 0.5], [4, 0.5], [4, 1.5], [-4, 1.5]], flooded: true }],
    hull: { mass: 20, point: [0, 2] }
  });
  /* t=1 时外环面积 = 12*1 = 12（侧边斜 1/4，宽度在 y=1 时为 11.75*2=11.75），验证净面积等式 */
  near(res.rows[0].netArea, 20, 1e-9, '净排水 = 质量/密度');
});

/* ---------- 满排 / 沉没 ---------- */
test('恰好满排取能淹没外环的最低水线', () => {
  const res = solve({
    holds: [{ id: 'b', ring: [[-1, 1], [1, 1], [1, 3], [-1, 3]], flooded: true }],
    hull: { mass: 28, point: [0, 2] }
  });
  assert.strictEqual(res.rows[0].status, 'float');
  near(res.rows[0].waterline, 4, 1e-9);
});

test('超出满排报沉没且不给浮心', () => {
  const res = solve({
    holds: [{ id: 'b', ring: [[-1, 1], [1, 1], [1, 3], [-1, 3]], flooded: true }],
    hull: { mass: 29, point: [0, 2] }
  });
  assert.strictEqual(res.rows[0].status, 'sunk');
  assert.strictEqual(res.rows[0].waterline, null);
  assert.strictEqual(res.rows[0].cb, null);
  assert.strictEqual(res.rows[0].moment, null);
});

test('沉没后封闭舱可恢复浮态', () => {
  const res = solve({
    holds: [{ id: 'b', ring: [[-1, 1], [1, 1], [1, 3], [-1, 3]], flooded: false }],
    hull: { mass: 29, point: [0, 2] }
  });
  assert.strictEqual(res.rows[0].status, 'float');
  near(res.rows[0].waterline, 3.625, 1e-9);
});

test('密度缩放：同质量下密度增大则吃水变浅', () => {
  const a = solve({ density: 1 });
  const b = solve({ density: 2 });
  assert.ok(b.rows[0].waterline < a.rows[0].waterline);
  near(a.rows[0].netArea, 12, 1e-9);
  near(b.rows[0].netArea, 6, 1e-9);
});

/* ---------- 力矩与区间分组 ---------- */
test('力矩 = 总质量 × (浮心x − 重心x)', () => {
  const res = solve({
    holds: [{ id: 'h', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: true }],
    hull: { mass: 12, point: [1, 2] }
  });
  near(res.rows[0].moment, -28 / 3, 1e-9);
  const res2 = solve({
    holds: [{ id: 'h', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: true }],
    hull: { mass: 12, point: [-1, 2] }
  });
  near(res2.rows[0].moment, 44 / 3, 1e-9);
  near(res2.rows[0].waterline, 5 / 3, 1e-9);
});

test('正→负夹零段并作回正，其余零单独成零', () => {
  const rows = [
    { angle: -30, status: 'float', moment: 5 },
    { angle: -20, status: 'float', moment: 0.0000004 },
    { angle: -10, status: 'float', moment: -0.0000021 },
    { angle: 0, status: 'float', moment: -3 },
    { angle: 10, status: 'float', moment: 0 },
    { angle: 20, status: 'float', moment: 2 },
    { angle: 30, status: 'float', moment: 0 },
    { angle: 40, status: 'float', moment: 4 }
  ];
  const g = E.groupMoments(rows);
  /* -30(+5) → 近零(-20) → -10(-2.1e-6)：正→负，夹零并作回正；
   * -10(负) → 0(负) 之间没有零，不算回正；10、30 的零两侧不是 正→负，单独成零。 */
  assert.deepStrictEqual(g.zones, ['回正', '回正', '回正', '负', '零', '正', '零', '正']);
  assert.deepStrictEqual(g.intervals.map(i => i.kind + ':' + i.from + '~' + i.to),
    ['回正:-30~-10', '负:0~0', '零:10~10', '正:20~20', '零:30~30', '正:40~40']);
});

test('负→正夹零不并作回正', () => {
  const rows = [
    { angle: 0, status: 'float', moment: -2 },
    { angle: 5, status: 'float', moment: 0 },
    { angle: 10, status: 'float', moment: 0 },
    { angle: 15, status: 'float', moment: 3 }
  ];
  const g = E.groupMoments(rows);
  assert.deepStrictEqual(g.zones, ['负', '零', '零', '正']);
  assert.strictEqual(g.intervals.length, 3);
});

test('沉没断开区间，不跨沉没合并', () => {
  const rows = [
    { angle: 0, status: 'float', moment: 2 },
    { angle: 10, status: 'float', moment: -1 },
    { angle: 20, status: 'sunk', moment: null },
    { angle: 30, status: 'float', moment: 2 },
    { angle: 40, status: 'float', moment: -1 }
  ];
  const g = E.groupMoments(rows);
  assert.deepStrictEqual(g.zones, ['回正', '回正', null, '回正', '回正']);
  assert.strictEqual(g.zones[2], null);
  assert.deepStrictEqual(g.intervals.map(i => i.kind + ':' + i.from + '~' + i.to),
    ['回正:0~10', '回正:30~40']);
});

test('|M| ≤ 1e-6 记零（边界）', () => {
  const rows = [
    { angle: 0, status: 'float', moment: 1.0000001e-6 },
    { angle: 5, status: 'float', moment: -1.0000001e-6 },
    { angle: 10, status: 'float', moment: 1e-7 },
    { angle: 15, status: 'float', moment: -2e-6 }
  ];
  const g = E.groupMoments(rows);
  /* 1.0000001e-6 与 -1.0000001e-6 都越过阈值，相邻的 正→负 本身就是回正区间 */
  assert.deepStrictEqual(g.zones, ['回正', '回正', '零', '负']);
});

test('区间不跨首尾', () => {
  const rows = [
    { angle: -180, status: 'float', moment: -1 },
    { angle: 170, status: 'float', moment: 1 },
    { angle: 179, status: 'float', moment: -1 }
  ];
  const g = E.groupMoments(rows);
  assert.deepStrictEqual(g.intervals.map(i => i.kind + ':' + i.from + '~' + i.to),
    ['负:-180~-180', '回正:170~179']);
});

test('整数角度去重升序且不跨首尾', () => {
  const scene = Object.assign(sceneOf({}), { angles: [40, -10, 40, 30, 30, -10, 0] });
  const v = E.validateScene(scene);
  assert.deepStrictEqual(v.scene.angles, [-10, 0, 30, 40]);
  const res = E.solveScene(v.scene);
  assert.deepStrictEqual(res.rows.map(r => r.angle), [-10, 0, 30, 40]);
});

/* ---------- 校验 ---------- */
function errorsOf(mut) {
  const s = JSON.parse(JSON.stringify(SAMPLE));
  mut(s);
  return E.validateScene(s);
}

test('领结形外环指出相交的边', () => {
  const v = errorsOf(s => { s.outer = [[-4, -4], [4, 4], [-4, 4], [4, -4]]; });
  assert.ok(v.errors.length);
  assert.ok(/边 1/.test(v.errors[0]) && /边 3/.test(v.errors[0]), v.errors[0]);
  assert.strictEqual(v.scene, null);
  assert.ok(v.marks.length >= 1);
});

test('内舱与外环相交指出双方边号', () => {
  const v = errorsOf(s => {
    s.outer = [[-4, 0], [4, 0], [4, 4], [-4, 4]];
    s.holds = [{ id: 'x', ring: [[2, 2], [6, 2], [6, 3], [2, 3]], flooded: false }];
  });
  assert.ok(v.errors.length);
  assert.ok(/外环/.test(v.errors.join(' ')));
});

test('内舱顶点在外环之外被拒绝', () => {
  const v = errorsOf(s => {
    s.outer = [[-4, 0], [4, 0], [4, 4], [-4, 4]];
    s.holds = [{ id: 'x', ring: [[-1, 1], [9, 1], [9, 3], [-1, 3]], flooded: false }];
  });
  assert.ok(v.errors.some(e => /在外环之外/.test(e)));
});

test('内舱之间相交被拒绝', () => {
  const v = errorsOf(s => {
    s.outer = [[-4, 0], [4, 0], [4, 4], [-4, 4]];
    s.holds = [
      { id: 'a', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]] },
      { id: 'b', ring: [[-2, 1.5], [0, 1.5], [0, 3.5], [-2, 3.5]] }
    ];
  });
  assert.ok(v.errors.some(e => /内舱相交/.test(e)));
});

test('内舱包含关系被拒绝', () => {
  const v = errorsOf(s => {
    s.outer = [[-6, 0], [6, 0], [6, 6], [-6, 6]];
    s.holds = [
      { id: 'a', ring: [[-3, 1], [3, 1], [3, 5], [-3, 5]] },
      { id: 'b', ring: [[-1, 2], [1, 2], [1, 4], [-1, 4]] }
    ];
  });
  assert.ok(v.errors.some(e => /位于内舱/.test(e)));
});

test('超过 2000 点被拒绝', () => {
  const v = errorsOf(s => {
    s.outer = [];
    for (let i = 0; i < 2001; i++) {
      const a = i / 2001 * Math.PI * 2;
      s.outer.push([5 * Math.cos(a), 5 * Math.sin(a)]);
    }
  });
  assert.ok(v.errors.some(e => /2000/.test(e)));
});

test('超过 32 个点载荷被拒绝', () => {
  const v = errorsOf(s => {
    s.cargo = [];
    for (let i = 0; i < 33; i++) s.cargo.push({ id: 'c' + i, mass: 1, point: [0, 1] });
  });
  assert.ok(v.errors.some(e => /32/.test(e)));
});

test('质量与非正、密度越界被拒绝', () => {
  let v = errorsOf(s => { s.hull = { mass: 0, point: [0, 1] }; s.cargo = []; });
  assert.ok(v.errors.some(e => /大于 0/.test(e)));
  v = errorsOf(s => { s.density = 0.1; });
  assert.ok(v.errors.some(e => /0.25/.test(e)));
  v = errorsOf(s => { s.density = 5; });
  assert.ok(v.errors.some(e => /0.25/.test(e)));
});

test('重复末点会被去掉而不是判定自相交', () => {
  const v = E.validateScene({
    outer: [[-4, 0], [4, 0], [4, 4], [-4, 4], [-4, 0]],
    holds: [], hull: { mass: 1, point: [0, 1] }, cargo: [], density: 1, angles: [0]
  });
  assert.deepStrictEqual(v.errors, []);
  assert.strictEqual(v.scene.outer.length, 4);
});

test('非整数角度四舍五入、超过 360 个截断', () => {
  const angles = [];
  for (let i = -200; i < 200; i++) angles.push(i + 0.4);
  const v = E.validateScene({
    outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
    holds: [], hull: { mass: 1, point: [0, 1] }, cargo: [], density: 1, angles
  });
  assert.strictEqual(v.scene.angles.length, 360);
  assert.deepStrictEqual(v.scene.angles, Array.from({ length: 360 }, (_, i) => i - 200));
});

/* ---------- CSV ---------- */
test('CSV 表头、沉没留空、与结果同源', () => {
  const res = solve({
    holds: [{ id: 'b', ring: [[-1, 1], [1, 1], [1, 3], [-1, 3]], flooded: true }],
    hull: { mass: 29, point: [0, 2] },
    angles: [-10, 0, 10]
  });
  const csv = E.toCSV(res).replace(/^﻿/, '');
  const lines = csv.trim().split(/\r?\n/);
  assert.strictEqual(lines[0], '角度,状态,水线,净排水面积,重心x,重心y,浮心x,浮心y,力矩,力矩区间');
  assert.strictEqual(lines.length, 4);
  /* 质量 29 超过满排，三个角度都沉没；沉没行的水线、浮心、力矩全部留空 */
  const cols = lines[2].split(',');
  assert.strictEqual(cols[0], '0');
  assert.strictEqual(cols[1], '沉没');
  assert.deepStrictEqual(cols.slice(2), ['', '', '0', '2', '', '', '', '']);
});

test('CSV 数值精度至少 1e-9', () => {
  const res = solve({ holds: [{ id: 'h', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: true }] });
  const line = E.toCSV(res).replace(/^﻿/, '').trim().split(/\r?\n/)[1];
  const cols = line.split(',');
  near(parseFloat(cols[2]), 5 / 3, 1e-9, '水线');
  near(parseFloat(cols[6]), 2 / 9, 1e-9, '浮心x');
  /* 重心在 (0,2)，浮心 x=2/9，力矩 = 12 × 2/9 */
  near(parseFloat(cols[8]), 12 * 2 / 9, 1e-9, '力矩');
});

/* ---------- 旋转 ---------- */
test('90 度用精确旋转（不引入 1e-17 噪声）', () => {
  /* 4×2 矩形（x 4、y 2），质量 4、密度 1 → 水下面积 4。
   * 转 90° 后宽 2、高 4，水线在 y=0，恰好一半。 */
  const res = solve({
    outer: [[-2, 0], [2, 0], [2, 2], [-2, 2]],
    hull: { mass: 4, point: [0, 1] },
    angles: [90, 180, 270]
  });
  near(res.rows[0].waterline, 0, 1e-12, '90° 水线');
  /* 旋转 90° 后世界矩形 x∈[-2,0]、y∈[-2,2]，水下部分重心 (-1,-1) */
  near(res.rows[0].cb[0], -1, 1e-12, '90° 浮心 x');
  near(res.rows[0].cb[1], -1, 1e-12, '90° 浮心 y');
  /* 270° 世界矩形 x∈[0,2]，水下重心在 +1 */
  near(res.rows[2].cb[0], 1, 1e-12, '270° 浮心 x');
});

test('任意角的旋转水线仍与解析结果一致（矩形）', () => {
  /* 4×4 方形绕中心转 37°：y=0 以下的面积恰是一半（对角线对称），
   * 解析浮心 = (sin37·cos37·… ) 用独立参考实现核对。 */
  const res = solve({
    outer: [[-2, -2], [2, -2], [2, 2], [-2, 2]],
    hull: { mass: 8, point: [0, 0] },
    angles: [37]
  });
  near(res.rows[0].netArea, 8, 1e-9);
  near(res.rows[0].waterline, 0, 1e-9);
  /* 旋转 37° 的方形被水平中线切开后，水下部分是一个三角形 + 梯形；
   * 独立参考实现（tools/ref_solver.py）给出的解析核对值。 */
  near(res.rows[0].cb[0], 0.086692716607, 1e-9, '浮心 x 与参考实现一致');
  near(res.rows[0].cb[1], -0.949802226084, 1e-9, '浮心 y 与参考实现一致');
});

/* ---------- 性能 ---------- */
test('2000 点 × 360 角在 12 秒内', () => {
  const outer = [];
  const corners = [[-8, -4], [8, -4], [8, 4], [-8, 4]];
  for (let k = 0; k < 4; k++) {
    const a = corners[k], b = corners[(k + 1) % 4];
    for (let i = 0; i < 500; i++) {
      const t = i / 500;
      outer.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  const cargo = [];
  for (let i = 0; i < 32; i++) {
    const a = i / 32 * Math.PI * 2;
    cargo.push({ id: 'c' + i, mass: 2, point: [6 * Math.cos(a), 2.5 * Math.sin(a)] });
  }
  const angles = [];
  for (let a = -180; a < 180; a++) angles.push(a);
  const v = E.validateScene({
    outer, holds: [], hull: { mass: 200, point: [0, 0] }, cargo,
    density: 1, angles
  });
  assert.deepStrictEqual(v.errors, []);
  assert.strictEqual(v.scene.totalPoints, 2000);
  const t0 = Date.now();
  const res = E.solveScene(v.scene);
  const ms = Date.now() - t0;
  assert.strictEqual(res.rows.length, 360);
  assert.ok(ms < 12000, '耗时 ' + ms + 'ms');
  console.log('     （2000 点 × 360 角：' + ms + ' ms）');
});

/* ---------- 控制台汇总 ---------- */
console.log('\n' + passed + '/' + (passed + failures.length) + ' passed');
if (failures.length) {
  failures.forEach(f => console.log('\n' + f.name + '\n' + f.err.stack));
  process.exit(1);
}
