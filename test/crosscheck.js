#!/usr/bin/env node
/* 引擎 vs 独立 Python 参考实现：随机与构造场景，逐项核对水线 / 浮心 / 力矩。 */
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../src/engine.js');

const ROOT = path.join(__dirname, '..');
const TOL = 1e-6;

/* 可复现的伪随机 */
let seed = 20261203;
function rnd() {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}
function range(a, b) { return a + (b - a) * rnd(); }

function convexRing(n, rmin, rmax) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const r = range(rmin, rmax);
    pts.push([+(Math.cos(a) * r).toFixed(3), +(Math.sin(a) * r).toFixed(3)]);
  }
  return pts;
}

function insidePoly(pt, ring) {
  return E.pointInRing(pt[0], pt[1], ring, 1e-9) === 1;
}

/* 生成直到通过校验为止，避免拿“内舱碰在一起”的无效输入做数值比对 */
function validScene(makeOuter) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const scene = build(makeOuter());
    if (!E.validateScene(scene).errors.length) return scene;
  }
  throw new Error('生成有效场景失败');
}

function sceneConvex() {
  return validScene(() => convexRing(Math.floor(range(5, 26)), 3.2, 6));
}

function sceneBox() {
  return validScene(() => {
    const w = range(2.5, 7), h = range(2, 7);
    return [[-w, -h / 2], [w, -h / 2], [w, h / 2], [-w, h / 2]];
  });
}

function sceneUShape() {
  return validScene(() => {
    const w = range(2.2, 3.6), h = range(2.4, 5), t = w * range(0.3, 0.75);
    return [
      [-w, 0], [w, 0], [w, h], [w - t, h], [w - t, t], [-w + t, t], [-w + t, h], [-w, h]
    ];
  });
}

function sceneStar() {
  return validScene(() => {
    const n = Math.floor(range(8, 30));
    const pts = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const r = i % 2 === 0 ? range(3.4, 6) : range(1.4, 3.0);
      pts.push([+(Math.cos(a) * r).toFixed(3), +(Math.sin(a) * r).toFixed(3)]);
    }
    return pts;
  });
}

function build(outer) {
  /* 内舱：在外环包围盒里的若干小矩形，测试得能塞进 */
  const holds = [];
  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  outer.forEach(p => {
    xmin = Math.min(xmin, p[0]); xmax = Math.max(xmax, p[0]);
    ymin = Math.min(ymin, p[1]); ymax = Math.max(ymax, p[1]);
  });
  const tries = Math.floor(range(0, 4));
  for (let k = 0; k < tries; k++) {
    const cx = range(xmin * 0.35, xmax * 0.35);
    const cy = range(ymin * 0.35, ymax * 0.35);
    const hw = range((xmax - xmin) * 0.08, (xmax - xmin) * 0.2);
    const hh = range((ymax - ymin) * 0.08, (ymax - ymin) * 0.2);
    const ring = [
      [cx - hw, cy - hh], [cx + hw, cy - hh], [cx + hw, cy + hh], [cx - hw, cy + hh]
    ].map(p => [+p[0].toFixed(3), +p[1].toFixed(3)]);
    if (!ring.every(p => E.pointInRing(p[0], p[1], outer, 1e-9) === 1)) continue;
    /* 与已有舱不接触 */
    let clash = false;
    for (const h of holds) {
      for (const a of ring) for (const b of h.ring) {
        if (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9) clash = true;
      }
      if (E.pointInRing(ring[0][0], ring[0][1], h.ring, 1e-9) !== 0) clash = true;
      if (E.pointInRing(h.ring[0][0], h.ring[0][1], ring, 1e-9) !== 0) clash = true;
    }
    if (clash) continue;
    holds.push({ id: 'H' + k, ring, flooded: rnd() < 0.5 });
  }
  const mass = range(0.5, 14);
  const cargo = [];
  const nc = Math.floor(range(0, 5));
  for (let i = 0; i < nc; i++) {
    cargo.push({
      id: 'C' + i, mass: +range(0.2, 4).toFixed(3),
      point: [+range(-2, 2).toFixed(3), +range(-1, 2).toFixed(3)]
    });
  }
  return {
    outer, holds,
    hull: { mass: +mass.toFixed(3), point: [+range(-1.5, 1.5).toFixed(3), +range(-1, 1).toFixed(3)] },
    cargo,
    density: +range(0.3, 3).toFixed(3),
    angles: [-180, -137, -90, -45, -17, 0, 13, 47, 90, 128, 180, 211]
  };
}

function runRef(scene) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'barge-ref-'));
  const file = path.join(dir, 'scene.json');
  fs.writeFileSync(file, JSON.stringify(scene), 'utf8');
  const out = execFileSync('python3', ['-I', path.join(ROOT, 'tools', 'ref_solver.py'), file, '--json'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  fs.rmSync(dir, { recursive: true, force: true });
  return JSON.parse(out);
}

function compare(scene, label, failures) {
  const v = E.validateScene(scene);
  if (v.errors.length) { failures.push(label + ': validate 失败 ' + v.errors.join('; ')); return; }
  const mine = E.solveScene(v.scene);
  const ref = runRef(scene);
  let worst = { waterline: 0, cb: 0, moment: 0 };
  for (let i = 0; i < mine.rows.length; i++) {
    const a = mine.rows[i], b = ref[i];
    if (a.status !== b.status) {
      /* 恰好满排时一侧可能判沉没：允许 req 与 full 相差 1e-9 内的一致判定 */
      failures.push(label + ' ' + a.angle + '°: 状态 ' + a.status + ' vs ' + b.status);
      continue;
    }
    if (a.status === 'sunk') continue;
    const dw = Math.abs(a.waterline - b.waterline);
    const db = Math.max(Math.abs(a.cb[0] - b.cb[0]), Math.abs(a.cb[1] - b.cb[1]));
    const dm = Math.abs(a.moment - b.moment);
    worst.waterline = Math.max(worst.waterline, dw);
    worst.cb = Math.max(worst.cb, db);
    worst.moment = Math.max(worst.moment, dm);
    if (dw > TOL) failures.push(label + ' ' + a.angle + '° 水线差 ' + dw.toExponential(2));
    if (db > TOL) failures.push(label + ' ' + a.angle + '° 浮心差 ' + db.toExponential(2));
    if (dm > TOL) failures.push(label + ' ' + a.angle + '° 力矩差 ' + dm.toExponential(2));
  }
  return worst;
}

const generators = [sceneBox, sceneConvex, sceneUShape, sceneStar];
const labels = ['box', 'convex', 'U', 'star'];
const failures = [];
let worstAll = { waterline: 0, cb: 0, moment: 0 };
let count = 0;

for (let g = 0; g < generators.length; g++) {
  for (let k = 0; k < 24; k++) {
    const scene = generators[g]();
    const w = compare(scene, labels[g] + '#' + k, failures);
    if (w) {
      worstAll.waterline = Math.max(worstAll.waterline, w.waterline);
      worstAll.cb = Math.max(worstAll.cb, w.cb);
      worstAll.moment = Math.max(worstAll.moment, w.moment);
    }
    count++;
  }
}

/* 构造用例：三个不连通部分、多个进水舱、恰好满排、沉没 */
const specials = [
  {
    name: 'U-shape 180° 两块',
    scene: {
      outer: [[-3, 0], [3, 0], [3, 4], [1, 4], [1, 1], [-1, 1], [-1, 4], [-3, 4]],
      holds: [], hull: { mass: 4, point: [0, 0] }, cargo: [], density: 1, angles: [180]
    }
  },
  {
    name: '双进水舱',
    scene: {
      outer: [[-6, 0], [6, 0], [5, 4], [-5, 4]],
      holds: [
        { id: 'a', ring: [[-4, 0.5], [-2, 0.5], [-2, 2.5], [-4, 2.5]], flooded: true },
        { id: 'b', ring: [[2, 1], [4, 1], [4, 3], [2, 3]], flooded: true },
        { id: 'c', ring: [[0, 2.5], [1, 2.5], [1, 3.5], [0, 3.5]], flooded: false }
      ],
      hull: { mass: 10, point: [0.4, 1.2] },
      cargo: [{ id: 'x', mass: 2, point: [-0.5, 2.6] }],
      density: 1.25, angles: [-170, -90, -30, 0, 25, 80, 130, 179]
    }
  },
  {
    name: 'U 形进水舱被切成两块',
    scene: {
      outer: [[-6, -1], [6, -1], [6, 5], [-6, 5]],
      holds: [{ id: 'u', ring: [[-3, 0], [-2, 0], [-2, 2], [2, 2], [2, 0], [3, 0], [3, 3], [-3, 3]], flooded: true }],
      hull: { mass: 17, point: [0, 2] }, cargo: [], density: 1,
      angles: [-120, -60, 0, 40, 100]
    }
  },
  {
    name: '三块不连通外环',
    scene: {
      outer: [[-5, 0], [-3, 0], [-3, 3], [-1, 3], [-1, 0], [1, 0], [1, 3], [3, 3], [3, 0], [5, 0], [5, 4], [-5, 4]],
      holds: [], hull: { mass: 6, point: [0, 2] }, cargo: [], density: 1,
      angles: [-45, 0, 60, 150, 200]
    }
  },
  {
    name: '恰好满排',
    scene: {
      outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
      holds: [{ id: 'b', ring: [[-1, 1], [1, 1], [1, 3], [-1, 3]], flooded: true }],
      hull: { mass: 28, point: [0, 2] }, cargo: [], density: 1, angles: [0, 45, 90, 135, 180, 225, 270, 315]
    }
  },
  {
    name: '沉没',
    scene: {
      outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
      holds: [{ id: 'b', ring: [[-1, 1], [1, 1], [1, 3], [-1, 3]], flooded: true }],
      hull: { mass: 29, point: [0, 2] }, cargo: [], density: 1, angles: [0, 90, 180, 270]
    }
  }
];
for (const sp of specials) {
  const w = compare(sp.scene, sp.name, failures);
  if (w) {
    worstAll.waterline = Math.max(worstAll.waterline, w.waterline);
    worstAll.cb = Math.max(worstAll.cb, w.cb);
    worstAll.moment = Math.max(worstAll.moment, w.moment);
  }
  count++;
}

console.log('场景 ' + count + ' 个；最大差：水线 ' + worstAll.waterline.toExponential(3) +
  '，浮心 ' + worstAll.cb.toExponential(3) + '，力矩 ' + worstAll.moment.toExponential(3));
if (failures.length) {
  console.log('FAIL ' + failures.length + ' 项');
  failures.slice(0, 20).forEach(f => console.log('  ' + f));
  process.exit(1);
}
console.log('PASS 全部在 ' + TOL + ' 以内');
