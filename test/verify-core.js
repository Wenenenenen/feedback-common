/*
 * 核心算法验证（Node 运行：node test/verify-core.js）
 *  - 样例 samples/camera-boom.json 的锚点结果
 *  - 随机文档：区间推导 + 选择结果 与「逐档逐盒精确暴力」完全一致
 *  - 精确判定与朴素浮点 slab 实现在大量随机档位上一致（边界用例除外单独验）
 *  - 规则边界：半开窗、擦边、全禁阻塞、切镜无视上拍档、extend 上限、D=0
 *  - 最大规模性能：5000 帧 × 256 盒
 */
'use strict';
const fs = require('fs');
const path = require('path');
const Core = require('../js/boom-core.js');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; }
  else { fail++; console.error('  ✗ FAIL: ' + msg); }
}
function approx(a, b, eps) { return Math.abs(a - b) <= (eps || 1e-9); }

/* ---------- 1. 官方样例锚点 ---------- */
const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'camera-boom.json'), 'utf8'));
const plan = Core.plan(sample);
ok(plan.ok, '样例应校验通过: ' + plan.errors.join(';'));
const R = plan.records;
ok(R.length === 3, '样例 3 帧，实际 ' + R.length);
ok(R[0].cut === true && R[0].firstFrame === true, '帧0 首帧视为切镜');
ok(R[0].ceiling === 1024, '切镜 ceiling=1024');
ok(R[0].tier === 511 && R[0].blocked === false, '帧0 最大可用档=511（扩盒面 x=5 恰在 t=512 擦边），实际 ' + R[0].tier);
ok(approx(R[0].camera.x, 5110 / 1024), '帧0 机位 x=511*10/1024');
ok(R[0].blockerIds.length === 0, '帧0 实际档 511 不被挡');
const b0 = Core.inspectBox(plan.data, 0, plan.data.boxes[0], 512);
ok(b0.active === true && b0.hit === true, '帧0 盒#1 在 t=512 擦边命中（闭盒）');
const b511 = Core.inspectBox(plan.data, 0, plan.data.boxes[0], 511);
ok(b511.hit === false, '帧0 盒#1 在 t=511 不命中');
ok(R[1].cut === false, '帧1 非切镜');
ok(R[1].ceiling === 511 + 128, '帧1 ceiling=上拍511+extend128=639，实际 ' + R[1].ceiling);
ok(R[1].tier === 639, '帧1 窗已关闭无盒启用，取 ceiling=639，实际 ' + R[1].tier);
ok(R[1].activeBoxIds.length === 0, '半开窗 [0,1)：帧1 盒不启用');
ok(R[2].cut === true && R[2].tier === 1024, '帧2 cut=true 切镜，取全档最大 1024（不被帧1 的 639 拖住）');
ok(plan.stats.blockedFrames === 0 && plan.stats.cutFrames === 2, '统计：0 阻塞 / 2 切镜');
const csv = Core.recordsToCSV(plan);
ok(csv.startsWith('﻿frame,'), 'CSV 带 BOM 与表头');
ok(csv.split('\r\n').length === 4, 'CSV 3 条记录 + 表头');
const j = JSON.parse(Core.recordsToJSON(plan, 'sample'));
ok(j.records[0].tier === 511 && j.tierMax === 1024, 'JSON 导出可解析且含记录');

/* ---------- 2. 朴素浮点参考实现（独立写一遍 slab） ---------- */
function floatSegHits(O, P, L, H) {
  // 线段 O->P 与闭 AABB；slab，含容差
  const eps = 1e-9;
  let tmin = 0, tmax = 1;
  for (let i = 0; i < 3; i++) {
    const d = P[i] - O[i];
    if (Math.abs(d) < 1e-12) {
      if (O[i] < L[i] - eps || O[i] > H[i] + eps) return false;
    } else {
      let t1 = (L[i] - O[i]) / d, t2 = (H[i] - O[i]) / d;
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
      if (tmin > tmax + eps) return false;
    }
  }
  return tmax >= tmin - eps;
}
function floatPointIn(p, L, H) {
  const eps = 1e-9;
  return p.every((x, i) => x >= L[i] - eps && x <= H[i] + eps);
}

/* ---------- 3. 随机文档对拍 ---------- */
function randInt(a, b) { return a + Math.floor(Math.random() * (b - a + 1)); }
function randVec(scale) { return [randInt(-scale, scale), randInt(-scale, scale), randInt(-scale, scale)]; }

function bruteFrame(data, f, prevTier) {
  const fr = data.frames[f];
  const cut = f === 0 || fr.cut === true;
  const ceiling = cut ? 1024 : Math.min(1024, prevTier + data.extend);
  const forbidden = new Array(1025).fill(false);
  const perBoxHit = [];
  const floatMismatch = [];
  for (const b of data.boxes) {
    const active = Core.isActiveAt(b, f);
    const eb = Core.expandBox(b, data.radius);
    const hits = new Array(1025).fill(false);
    for (let t = 0; t <= 1024; t++) {
      if (!active) { hits[t] = false; continue; }
      if (b.kind === 'arm') {
        const P = Core.cameraAtTier(fr, t);
        hits[t] = Core.armSegmentContact(fr, t, eb) !== null;
        const fHit = floatSegHits(fr.look, P, eb.min, eb.max);
        if (hits[t] !== fHit) floatMismatch.push({ box: b.id, kind: 'arm', t, exact: hits[t], float: fHit });
      } else {
        hits[t] = Core.pointTierHits(fr, t, eb);
        const P = Core.cameraAtTier(fr, t);
        const fHit = floatPointIn(P, eb.min, eb.max);
        if (hits[t] !== fHit) floatMismatch.push({ box: b.id, kind: 'point', t, exact: hits[t], float: fHit });
      }
      if (hits[t]) forbidden[t] = true;
    }
    perBoxHit.push(hits);
  }
  let chosen = -1;
  for (let t = ceiling; t >= 0; t--) if (!forbidden[t]) { chosen = t; break; }
  return { ceiling, chosen: chosen < 0 ? 0 : chosen, blocked: chosen < 0, forbidden, perBoxHit, floatMismatch };
}

let rngSeed = 20261206;
function seeded() { rngSeed = (rngSeed * 1103515245 + 12345) & 0x7fffffff; return rngSeed / 0x7fffffff; }
function srandInt(a, b) { return a + Math.floor(seeded() * (b - a + 1)); }

for (let iter = 0; iter < 60; iter++) {
  const nf = srandInt(1, 24);
  const nb = srandInt(1, 12);
  const radius = srandInt(0, 3);
  const extend = [0, 1, 16, 64, 128, 512, 1024][srandInt(0, 6)];
  const frames = [];
  for (let f = 0; f < nf; f++) {
    // 让原点与理想机位常落在小范围内，保证盒与臂有交集概率
    const look = [srandInt(-8, 8), srandInt(-4, 4), srandInt(-4, 4)];
    const ideal = [look[0] + srandInt(2, 16), look[1] + srandInt(-6, 6), look[2] + srandInt(-6, 6)];
    frames.push({ look, ideal, cut: f === 0 ? true : seeded() < 0.25 });
  }
  const boxes = [];
  for (let i = 0; i < nb; i++) {
    const c = [srandInt(-6, 14), srandInt(-5, 5), srandInt(-5, 5)];
    const h = [srandInt(0, 3), srandInt(0, 2), srandInt(0, 2)];
    const from = srandInt(-1, nf);
    const to = from + srandInt(0, nf + 2);
    boxes.push({
      id: i + 1,
      min: [c[0] - h[0], c[1] - h[1], c[2] - h[2]],
      max: [c[0] + h[0], c[1] + h[1], c[2] + h[2]],
      from, to,
      kind: seeded() < 0.5 ? 'arm' : 'point'
    });
  }
  const raw = { radius, extend, frames, boxes };
  const res = Core.plan(raw);
  ok(res.ok, '随机#' + iter + ' 校验通过');
  let prev = null;
  for (let f = 0; f < nf; f++) {
    const rec = res.records[f];
    const brute = bruteFrame(res.data, f, prev === null ? 0 : prev);
    ok(brute.floatMismatch.length === 0,
      '随机#' + iter + ' f' + f + ' 精确判定与朴素浮点 slab 全档一致，分歧: ' + JSON.stringify(brute.floatMismatch.slice(0, 3)));
    // 切镜/首帧 ceiling 一致
    const expectCeil = (f === 0 || frames[f].cut) ? 1024 : Math.min(1024, prev + extend);
    ok(rec.ceiling === expectCeil, '随机#' + iter + ' f' + f + ' ceiling ' + rec.ceiling + '==' + expectCeil);
    ok(rec.tier === brute.chosen && rec.blocked === brute.blocked,
      '随机#' + iter + ' f' + f + ' 档位一致: plan=' + rec.tier + '(blocked=' + rec.blocked + ') brute=' + brute.chosen + '(blocked=' + brute.blocked + ')');
    // 逐盒区间与暴力命中集合一致（仅比较当前帧启用的盒；未启用盒暴力恒 false）
    res.data.boxes.forEach((b, bi) => {
      const active = Core.isActiveAt(b, f);
      const range = active ? Core.boxTierRange(res.data.frames[f], b, radius) : null;
      const hits = brute.perBoxHit[bi];
      for (let t = 0; t <= 1024; t++) {
        const inRange = range && t >= range.lo && t <= range.hi;
        if (!!inRange !== !!hits[t]) {
          ok(false, '随机#' + iter + ' f' + f + ' box#' + b.id + ' kind=' + b.kind + ' t=' + t +
            ' active=' + active + ' range=' + JSON.stringify(range) + ' bruteHit=' + hits[t]);
          break;
        }
      }
    });
    prev = rec.tier;
  }
}

/* ---------- 4. 精确擦边边界用例 ---------- */
// 4a. arm：扩盒面恰好落在 t=512 对应参数 s=0.5（样例同款）
{
  const raw = {
    radius: 1, extend: 128,
    frames: [{ look: [0, 0, 0], ideal: [10, 0, 0], cut: true }],
    boxes: [{ id: 1, min: [6, -1, -1], max: [7, 1, 1], from: 0, to: 10, kind: 'arm' }]
  };
  const res = Core.plan(raw);
  ok(res.records[0].tier === 511, '擦边 arm：t=512 禁（闭），最大可用 511');
  const r = Core.boxTierRange(res.data.frames[0], res.data.boxes[0], 1);
  ok(r.lo === 512 && r.hi === 1024, 'arm 禁档后缀起点 512，实际 ' + JSON.stringify(r));
}
// 4b. point：候选点恰好落在扩盒面上（t 使 P_x = 扩盒 min）
{
  // 扩盒 x min = 0-? 取 radius=0，盒 min x=5 max x=9；P_x = 10*t/1024；t=512 -> 5 恰在面
  const raw = {
    radius: 0, extend: 9999,
    frames: [{ look: [0, 0, 0], ideal: [10, 0, 0], cut: true }],
    boxes: [{ id: 1, min: [5, -1, -1], max: [9, 1, 1], from: 0, to: 10, kind: 'point' }]
  };
  const res = Core.plan(raw);
  // 点禁区间 t ∈ [ceil(1024*0.5)=512, floor(1024*0.9)=921]
  const r = Core.boxTierRange(res.data.frames[0], res.data.boxes[0], 0);
  ok(r.lo === 512 && r.hi === 921, 'point 闭区间擦边 [512,921]，实际 ' + JSON.stringify(r));
  // 切镜全档最大可用：1024（P_x=10 在盒外）
  ok(res.records[0].tier === 1024, 'point 盒只挡中段，切镜仍可取 1024');
  const at512 = Core.inspectBox(res.data, 0, res.data.boxes[0], 512);
  ok(at512.hit === true, 'point t=512 擦边命中');
  const at511 = Core.inspectBox(res.data, 0, res.data.boxes[0], 511);
  ok(at511.hit === false, 'point t=511 在盒外');
}
// 4c. 所有档全禁（arm 盒包住原点且延伸覆盖整条臂）-> 记 0 + blocked
{
  const raw = {
    radius: 0, extend: 10,
    frames: [{ look: [0, 0, 0], ideal: [10, 0, 0], cut: false }],
    boxes: [{ id: 1, min: [-5, -5, -5], max: [20, 5, 5], from: 0, to: 10, kind: 'arm' }]
  };
  // 首帧非切镜？frames[0] 恒切镜 -> ceiling 1024；盒覆盖整条臂 -> 全禁
  const res = Core.plan(raw);
  ok(res.records[0].blocked === true && res.records[0].tier === 0, '全禁：blocked=true 且 tier=0');
  // 第二帧非切镜，上拍实际档记 0，ceiling=0+10=10，仍全禁
  raw.frames.push({ look: [0, 0, 0], ideal: [10, 0, 0], cut: false });
  const res2 = Core.plan(raw);
  ok(res2.records[1].ceiling === 10 && res2.records[1].blocked === true && res2.records[1].tier === 0,
    '阻塞帧记零档，下帧上限 = 0+extend=10 且仍阻塞');
}
// 4d. 半开窗边界：from 当帧启用，to 当帧不启用
{
  const raw = {
    radius: 0, extend: 0,
    frames: [
      { look: [0, 0, 0], ideal: [10, 0, 0], cut: true },
      { look: [0, 0, 0], ideal: [10, 0, 0], cut: false },
      { look: [0, 0, 0], ideal: [10, 0, 0], cut: false }
    ],
    boxes: [{ id: 1, min: [-1, -1, -1], max: [1, 1, 1], from: 1, to: 2, kind: 'arm' }]
  };
  const res = Core.plan(raw);
  ok(res.records[0].activeBoxIds.length === 0, '窗 [1,2)：帧0 不启用（帧0 切镜取 1024）');
  ok(res.records[1].activeBoxIds.length === 1 && res.records[1].tier === 0 && res.records[1].blocked === true,
    '窗 [1,2)：帧1 启用且盒包住原点 -> 整段全禁，记零档阻塞（ceiling 受上拍 1024+extend0 仍为 1024）');
  ok(res.records[2].activeBoxIds.length === 0, '窗 [1,2)：帧2(to) 不启用');
}
// 4e. look == ideal（D=0）：原点在扩盒内则 arm/point 全档命中；否则全不命中
{
  const rawIn = {
    radius: 1, extend: 100,
    frames: [{ look: [5, 5, 5], ideal: [5, 5, 5], cut: true }],
    boxes: [{ id: 1, min: [5, 5, 5], max: [5, 5, 5], from: 0, to: 1, kind: 'arm' }]
  };
  const resIn = Core.plan(rawIn);
  ok(resIn.records[0].blocked === true, 'D=0 且原点在闭盒（含扩盒）内：全禁');
  const rawOut = {
    radius: 0, extend: 100,
    frames: [{ look: [0, 0, 0], ideal: [0, 0, 0], cut: true }],
    boxes: [{ id: 1, min: [5, 5, 5], max: [6, 6, 6], from: 0, to: 1, kind: 'point' }]
  };
  const resOut = Core.plan(rawOut);
  ok(resOut.records[0].tier === 1024 && !resOut.records[0].blocked, 'D=0 且原点在盒外：1024 可用');
}
// 4f. extend=0 的非切镜帧：只能取档 0（若档0 可用则记 0 不阻塞）
{
  const raw = {
    radius: 0, extend: 0,
    frames: [
      { look: [0, 0, 0], ideal: [10, 0, 0], cut: true },
      { look: [0, 0, 0], ideal: [10, 0, 0], cut: false }
    ],
    boxes: []
  };
  const res = Core.plan(raw);
  ok(res.records[0].tier === 1024, '帧0 切镜 1024');
  ok(res.records[1].ceiling === 1024 && res.records[1].tier === 1024,
    'extend=0 但上拍 1024：ceiling=min(1024,1024+0)=1024');
}
// 4g. 校验：超上限 / 坏 kind / 坏坐标
{
  const tooManyFrames = { radius: 1, extend: 1, frames: Array.from({ length: 5001 }, () => ({ look: [0, 0, 0], ideal: [1, 0, 0] })), boxes: [] };
  ok(Core.plan(tooManyFrames).ok === false, '5001 帧被拒');
  const tooManyBoxes = { radius: 1, extend: 1, frames: [{ look: [0, 0, 0], ideal: [1, 0, 0] }], boxes: Array.from({ length: 257 }, (_, i) => ({ id: i, min: [0, 0, 0], max: [1, 1, 1], from: 0, to: 1, kind: 'arm' })) };
  ok(Core.plan(tooManyBoxes).ok === false, '257 盒被拒');
  const badKind = Core.plan({ radius: 1, extend: 1, frames: [{ look: [0, 0, 0], ideal: [1, 0, 0] }], boxes: [{ id: 1, min: [0, 0, 0], max: [1, 1, 1], from: 0, to: 1, kind: 'wall' }] });
  ok(badKind.ok === false && /kind/.test(badKind.errors.join()), '坏 kind 被拒');
  const badCoord = Core.plan({ radius: 1, extend: 1, frames: [{ look: [0, 0, 'x'], ideal: [1, 0, 0] }], boxes: [] });
  ok(badCoord.ok === false, '非整数坐标被拒');
}

/* ---------- 5. 最大规模性能 ---------- */
{
  const nf = 5000, nb = 256;
  const frames = [];
  for (let f = 0; f < nf; f++) {
    const x = (f % 200) - 100;
    frames.push({ look: [x, 0, 0], ideal: [x + 1000, 50, -30], cut: f % 500 === 0 });
  }
  const boxes = [];
  for (let i = 0; i < nb; i++) {
    const c = [(i * 37) % 1200 - 100, (i * 13) % 120 - 60, (i * 29) % 120 - 60];
    boxes.push({
      id: i + 1,
      min: [c[0] - 2, c[1] - 2, c[2] - 2],
      max: [c[0] + 2, c[1] + 2, c[2] + 2],
      from: i % 7, to: nf - (i % 11), // 大部分窗很宽
      kind: i % 2 ? 'arm' : 'point'
    });
  }
  const raw = { radius: 2, extend: 128, frames, boxes };
  const t0 = Date.now();
  const res = Core.plan(raw);
  const ms = Date.now() - t0;
  ok(res.ok, '最大规模规划成功');
  ok(res.records.length === 5000, '5000 条记录');
  console.log('  · 最大规模 5000 帧 × 256 盒同步规划耗时 ' + ms + ' ms（阻塞帧 ' + res.stats.blockedFrames + '）');
  ok(ms < 8000, '最大规模同步规划 < 8s（实际 ' + ms + 'ms）');
  const csvBig = Core.recordsToCSV(res);
  ok(csvBig.split('\r\n').length === 5001, '大 CSV 行数正确（表头 + 5000），实际 ' + csvBig.split('\r\n').length);
}

console.log('\n========================================');
console.log('核心验证：' + pass + ' 通过，' + fail + ' 失败');
console.log('========================================');
process.exit(fail ? 1 : 0);
