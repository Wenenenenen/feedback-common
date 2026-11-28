// 引擎测试：node tests/engine.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  loadSession, validateValue, transformValue, frac, fracToString,
} from '../src/engine.js';

const here = dirname(fileURLToPath(import.meta.url));
const MAX_SPAN_INPUT = 1 << 24;
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok -', name); }
  catch (e) { console.error('FAIL -', name); throw e; }
}

// ---------- 1. 样本金值（手工计算，见测试注释） ----------
test('样本回放金值', () => {
  const obj = JSON.parse(readFileSync(join(here, '..', 'samples', 'slope-moments.json')));
  const { session } = loadSession(obj);
  const rep = session.replay();
  assert.equal(rep.queries.length, 2);
  assert.equal(rep.errors.length, 0);

  // 特殊格 (3,1): mirror 后 mean=(-2,1) cov=(4,-1,2)；turn=1 旋转后 mean=(-1,-2) cov=(2,1,4)
  // 查询区 7 个有效权：默认格 5 个(w=1) + 特殊格重复 2 次(w=2)
  // SXX = 5*1 + 2*(2+(-1)^2) = 11；SXY = 2*(1+2) = 6；SYY = 5 + 2*(4+4) = 21
  const q0 = rep.queries[0];
  assert.equal(q0.weight, 7n);
  assert.equal(fracToString(q0.mean[0]), '-2/7');
  assert.equal(fracToString(q0.mean[1]), '-4/7');
  // cov = S/W - mu^2：11/7-4/49=73/49；6/7-8/49=34/49；3-16/49=131/49
  assert.equal(fracToString(q0.cov[0]), '73/49');
  assert.equal(fracToString(q0.cov[1]), '34/49');
  assert.equal(fracToString(q0.cov[2]), '131/49');

  // 编辑 (0,0) 为零权后：总权 6，特殊格之外只剩 4 个默认格
  // SXX=4+6=10, SXY=6, SYY=4+16=20
  const q1 = rep.queries[1];
  assert.equal(q1.weight, 6n);
  assert.equal(fracToString(q1.mean[0]), '-1/3');
  assert.equal(fracToString(q1.mean[1]), '-2/3');
  assert.equal(fracToString(q1.cov[0]), '14/9');
  assert.equal(fracToString(q1.cov[1]), '7/9');
  assert.equal(fracToString(q1.cov[2]), '26/9');
});

// ---------- 2. 八种 turn×mirror 变换 ----------
test('坐标变换 8 种组合', () => {
  const mk = (turn, mirror) => {
    const c = validateValue({ w: 1, mean: [2, 3], cov: [5, 2, 4], turn, mirror });
    assert.equal(c.ok, true);
    return transformValue({ w: c.w, mean: c.mean, cov: c.cov, turn, mirror });
  };
  // turn0 无镜像：mxx=5+4=9, mxy=2+6=8, myy=4+9=13
  let t = mk(0, false);
  assert.deepEqual([t.mx, t.my], [2n, 3n]);
  assert.deepEqual([t.mxx, t.mxy, t.myy], [9n, 8n, 13n]);
  // 仅镜像：mean(-2,3)，内部协方差 (5,-2,4)；mxx=9, mxy=-2-6=-8, myy=13
  t = mk(0, true);
  assert.deepEqual([t.mx, t.my], [-2n, 3n]);
  assert.deepEqual([t.mxx, t.mxy, t.myy], [9n, -8n, 13n]);
  // 旋转 90：mean(-3,2)，协方差 (4,-2,5)；mxx=4+9=13, mxy=-2-6=-8, myy=5+4=9
  t = mk(1, false);
  assert.deepEqual([t.mx, t.my], [-3n, 2n]);
  assert.deepEqual([t.mxx, t.mxy, t.myy], [13n, -8n, 9n]);
  // 镜像后旋转 90：mean(-3,-2)；协方差 (4,2,5)；mxy=2+6=8
  t = mk(1, true);
  assert.deepEqual([t.mx, t.my], [-3n, -2n]);
  assert.deepEqual([t.mxx, t.mxy, t.myy], [13n, 8n, 9n]);
  // 180：mean(-2,-3)，协方差不变 (5,2,4)；mxy=2+6=8
  t = mk(2, false);
  assert.deepEqual([t.mx, t.my], [-2n, -3n]);
  assert.deepEqual([t.mxx, t.mxy, t.myy], [9n, 8n, 13n]);
  // 270：mean(3,-2)，协方差 (4,-2,5)
  t = mk(3, false);
  assert.deepEqual([t.mx, t.my], [3n, -2n]);
  assert.deepEqual([t.mxx, t.mxy, t.myy], [13n, -8n, 9n]);
  // 镜像 + 180：mean(2,-3)，协方差 (5,-2,4)
  t = mk(2, true);
  assert.deepEqual([t.mx, t.my], [2n, -3n]);
  assert.deepEqual([t.mxx, t.mxy, t.myy], [9n, -8n, 13n]);
  // 镜像 + 270：mean(3,2)，协方差 (4,2,5)
  t = mk(3, true);
  assert.deepEqual([t.mx, t.my], [3n, 2n]);
  assert.deepEqual([t.mxx, t.mxy, t.myy], [13n, 8n, 9n]);
});

// ---------- 3. 周期重复与 multiplicity ----------
test('越界周期矩形按重复格计权', () => {
  const obj = {
    width: 2, height: 2,
    default: { w: 1, mean: [0, 0], cov: [1, 0, 1], turn: 0, mirror: false },
    cells: [{ at: [0, 0], value: { w: 3, mean: [1, 0], cov: [0, 0, 0], turn: 0, mirror: false } }],
    events: [],
  };
  const { session } = loadSession(obj);
  // [0,0,4,4)：每格各重复 4 次。特殊格总权 3*4=12，其余三格各 4 -> W=24
  const r = session.query([0, 0, 4, 4]);
  assert.equal(r.ok, true);
  assert.equal(r.moments.W, 24n);
  // SX = 12*1 = 12 -> mean x = 1/2
  assert.equal(fracToString(r.mean[0]), '1/2');
  // 负起点 + 非整周期：[-1,-1,3,3) dx=4 同上
  const r2 = session.query([-1, -1, 3, 3]);
  assert.equal(r2.moments.W, 24n);
  assert.equal(fracToString(r2.mean[0]), '1/2');
  // 残余窗口只取一格：[-1,0,0,1) -> 周期映射格 (1,0)，默认格 w=1
  const r3 = session.query([-1, 0, 0, 1]);
  assert.equal(r3.moments.W, 1n);
  // 空矩形
  const r4 = session.query([1, 1, 1, 1]);
  assert.equal(r4.samples, false);
});

// ---------- 4. 不同均值间的散布必须计入协方差 ----------
test('均值散布计入协方差（零内部方差）', () => {
  const obj = {
    width: 3, height: 1,
    default: { w: 0, mean: [0, 0], cov: [0, 0, 0], turn: 0, mirror: false },
    cells: [
      { at: [0, 0], value: { w: 1, mean: [-2, 0], cov: [0, 0, 0], turn: 0, mirror: false } },
      { at: [2, 0], value: { w: 1, mean: [2, 0], cov: [0, 0, 0], turn: 0, mirror: false } },
    ],
    events: [],
  };
  const { session } = loadSession(obj);
  const r = session.query([0, 0, 3, 1]);
  assert.equal(r.moments.W, 2n);
  assert.equal(fracToString(r.mean[0]), '0');
  // 方差 = E[x²]-E[x]² = 4-0 = 4
  assert.equal(fracToString(r.cov[0]), '4');
  assert.equal(fracToString(r.cov[2]), '0');
});

// ---------- 5. 非法协方差拒绝且状态不变 ----------
test('非法协方差报格号且失败编辑不改后续查询', () => {
  const obj = {
    width: 2, height: 2,
    default: { w: 1, mean: [0, 0], cov: [1, 0, 1], turn: 0, mirror: false },
    cells: [],
    events: [
      { type: 'edit', at: [0, 0], value: { w: 1, mean: [0, 0], cov: [1, 2, 1], turn: 0, mirror: false } },
      { type: 'query', rect: [0, 0, 2, 2] },
    ],
  };
  const { session } = loadSession(obj);
  const rep = session.replay();
  assert.equal(rep.stats.failedEdits, 1);
  assert.match(rep.errors[0].errors[0], /半正定/);
  // 后续查询仍为初始默认状态：W=4
  assert.equal(rep.queries[0].moments.W, 4n);

  // 载入阶段的非法格：报错带 index 与格号，该格回退默认
  const bad = JSON.parse(JSON.stringify(obj));
  bad.cells = [{ at: [1, 1], value: { w: 1, mean: [0, 0], cov: [-1, 0, 0], turn: 0, mirror: false } }];
  const loaded = loadSession(bad);
  assert.equal(loaded.loadErrors.length, 1);
  assert.deepEqual(loaded.loadErrors[0].cell, [1, 1]);
  const rr = loaded.session.query([1, 1, 2, 2]);
  assert.equal(rr.moments.W, 1n); // 回退默认 w=1
});

// ---------- 6. 零权矩形显示无样本 ----------
test('零权矩形无样本', () => {
  const obj = {
    width: 2, height: 1,
    default: { w: 0, mean: [0, 0], cov: [0, 0, 0], turn: 0, mirror: false },
    cells: [], events: [],
  };
  const { session } = loadSession(obj);
  const r = session.query([0, 0, 2, 1]);
  assert.equal(r.samples, false);
  assert.equal(r.ok, true);
});

// ---------- 7. 分数约分与符号 ----------
test('分数约分、分母恒正', () => {
  assert.equal(fracToString(frac(4n, -6n)), '-2/3');
  assert.equal(fracToString(frac(-4n, 6n)), '-2/3');
  assert.equal(fracToString(frac(0n, 99n)), '0');
  assert.equal(fracToString(frac(8n, 2n)), '4');
});

// ---------- 8. 大跨度与参数范围 ----------
test('跨度上限与越界编辑', () => {
  const obj = {
    width: 4, height: 4,
    default: { w: 1, mean: [0, 0], cov: [1, 0, 1], turn: 0, mirror: false },
    cells: [], events: [],
  };
  const { session } = loadSession(obj);
  const big = session.query([0, 0, MAX_SPAN_INPUT, MAX_SPAN_INPUT]);
  assert.equal(big.ok, true);
  // (2^24/4)^2 * 16 格 * w1
  const q = (1 << 24) / 4;
  assert.equal(big.moments.W, BigInt(q * q * 16));
  const too = session.query([0, 0, (1 << 24) + 1, 1]);
  assert.equal(too.ok, false);
  const ed = session.edit(4, 0, obj.default);
  assert.equal(ed.ok, false);
  const range = validateValue({ w: 256, mean: [0, 0], cov: [1, 0, 1], turn: 0, mirror: false });
  assert.equal(range.ok, false);
  const meanRange = validateValue({ w: 1, mean: [2 ** 20 + 1, 0], cov: [1, 0, 1], turn: 0, mirror: false });
  assert.equal(meanRange.ok, false);
});

// ---------- 9. 随机交叉校验：Fenwick 对拍朴素遍历 ----------
test('随机编辑/查询对拍朴素实现', () => {
  const W = 37, H = 23;
  const obj = {
    width: W, height: H,
    default: { w: 0, mean: [0, 0], cov: [0, 0, 0], turn: 0, mirror: false },
    cells: [], events: [],
  };
  const { session } = loadSession(obj);
  const grid = Array.from({ length: H }, () => Array.from({ length: W }, () => null));
  const rand = mulberry(12345);
  const randVal = () => {
    const w = Math.floor(rand() * 6);
    const x = Math.floor(rand() * 21) - 10;
    const y = Math.floor(rand() * 21) - 10;
    const b = Math.floor(rand() * 9) - 4;
    const a = b * b + Math.floor(rand() * 5);
    const d = Math.floor(rand() * 5);
    // 保证半正定：重新构造 a*d>=b2
    const aa = Math.abs(b) + Math.floor(rand() * 4);
    const dd = Math.abs(b) + Math.floor(rand() * 4);
    return { w, mean: [x, y], cov: [aa, b, dd], turn: Math.floor(rand() * 4), mirror: rand() < 0.5 };
  };
  for (let i = 0; i < 200; i++) {
    const x = Math.floor(rand() * W), y = Math.floor(rand() * H);
    const v = randVal();
    const r = session.edit(x, y, v);
    assert.equal(r.ok, true);
    grid[y][x] = v;
  }
  const naive = (rect) => {
    const [x0, y0, x1, y1] = rect;
    let Wt = 0n, SX = 0n, SY = 0n, SXX = 0n, SXY = 0n, SYY = 0n;
    for (let gx = x0; gx < x1; gx++) {
      for (let gy = y0; gy < y1; gy++) {
        const lx = ((gx % W) + W) % W, ly = ((gy % H) + H) % H;
        const raw = grid[ly][lx] || obj.default;
        const chk = validateValue(raw);
        const tv = transformValue(chk);
        Wt += tv.w;
        SX += tv.w * tv.mx; SY += tv.w * tv.my;
        SXX += tv.w * tv.mxx;
        SXY += tv.w * tv.mxy;
        SYY += tv.w * tv.myy;
      }
    }
    return { Wt, SX, SY, SXX, SXY, SYY };
  };
  for (let i = 0; i < 300; i++) {
    const x0 = Math.floor(rand() * 60) - 30;
    const y0 = Math.floor(rand() * 40) - 20;
    const x1 = x0 + Math.floor(rand() * 120);
    const y1 = y0 + Math.floor(rand() * 80);
    const r = session.query([x0, y0, x1, y1]);
    const n = naive([x0, y0, x1, y1]);
    assert.equal(r.ok, true);
    if (n.Wt === 0n) { assert.equal(r.samples, false); continue; }
    assert.equal(r.samples, true);
    assert.deepEqual(r.moments, { W: n.Wt, SX: n.SX, SY: n.SY, SXX: n.SXX, SXY: n.SXY, SYY: n.SYY });
  }
});

function mulberry(seed) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

console.log(`\n${passed} 项测试全部通过`);
