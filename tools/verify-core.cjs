#!/usr/bin/env node
/* 核心算法验证：node tools/verify-core.cjs
 * 不依赖任何第三方包。用全枚举作为参照实现，差分核对求解器。 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const C = require('../legalizer-core.js');

let failures = 0;
function ok(cond, msg) {
  if (cond) { console.log('  ✓ ' + msg); }
  else { failures++; console.error('  ✗ FAIL: ' + msg); }
}
function eq(a, b, msg) { ok(a === b, msg + ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }

// 参照：逐像素原公式 + 全枚举 + 相同锁与 tie-break
function bruteSolve(group, lock) {
  const ys = group.ys, U0 = group.u0, V0 = group.v0;
  let best = null;
  for (let U = 0; U < 256; U++) {
    if (lock.u && U !== U0) continue;
    for (let V = 0; V < 256; V++) {
      if (lock.v && V !== V0) continue;
      if (!C.isLegalPair(ys, U, V)) continue;
      const d2 = (U - U0) ** 2 + (V - V0) ** 2;
      if (!best || d2 < best.d2 ||
          (d2 === best.d2 && (U < best.U || (U === best.U && V < best.V)))) {
        best = { U, V, d2 };
      }
    }
  }
  return best ? { status: 'ok', U: best.U, V: best.V } : { status: 'unsolvable' };
}

function makeGroup(ys, U0, V0) {
  return { cx: 0, cy: 0, index: 0, u0: U0, v0: V0, ys,
    pixels: ys.map((Y, i) => ({ x: i % 2, y: Math.floor(i / 2), Y })) };
}

// 确定性 PRNG
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

console.log('\n[1] 样例 samples/chroma-legal.json');
{
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'chroma-legal.json'), 'utf8'));
  const loaded = C.loadDocument(doc, 'sample');
  ok(loaded.ok, '样例通过校验: ' + (loaded.ok ? '' : loaded.errors.join('; ')));
  const m = loaded.model;
  eq(m.w, 7, 'w=7'); eq(m.h, 5, 'h=5');
  eq(m.cw, 4, 'cw=ceil(7/2)=4'); eq(m.ch, 3, 'ch=ceil(5/2)=3');
  eq(m.y.length, 35, 'y 长度 35'); eq(m.u0.length, 12, 'u 长度 12');
  const res = C.solveAll(m, new Map());
  eq(res.total, 12, '12 个色度组');
  eq(res.unsolved.length, 0, '样例无解组数=0');
  eq(res.changed, 0, '样例所有组原码即最优，改动组数=0');
  for (let i = 0; i < 12; i++) {
    eq(res.uOut[i], doc.u[i], `u[${i}] 保持原码 ${doc.u[i]}`);
    eq(res.vOut[i], doc.v[i], `v[${i}] 保持原码 ${doc.v[i]}`);
  }
  // 样例每组原码确实合法且距离 0
  for (const g of res.groups) {
    ok(C.isLegalPair(g.ys, g.u0, g.v0), `组(${g.cx},${g.cy}) 原码合法`);
  }
  const exported = JSON.parse(C.buildExportJSON(m, res, new Map()));
  eq(exported.y.length, 35, '导出 y 完整');
  eq(exported.locks.length, 0, '导出 locks 为空数组');
  ok(JSON.stringify(exported.y) === JSON.stringify(doc.y), '导出 y 与导入逐码一致（亮度码全保留）');
}

console.log('\n[2] 公式与预览换算（对照约定手算）');
{
  // a=12 (U=140), b=-8 (V=120), Y=30 -> R=480-192=288 G=480-72+96=504 B=480+336=816
  const rgb = C.rawRGB(30, 140, 120);
  eq(rgb[0], 288, 'R = 16Y+24b = 288');
  eq(rgb[1], 504, 'G = 16Y-6a-12b = 504');
  eq(rgb[2], 816, 'B = 16Y+28a = 816');
  // 预览 floor((clamp+8)/16): 288 -> floor(296/16)=18; 504 -> floor(512/16)=32; 816 -> floor(824/16)=51
  const p8 = C.previewRGB8(30, 140, 120);
  eq(p8[0], 18, 'preview R8 = 18'); eq(p8[1], 32, 'preview G8 = 32'); eq(p8[2], 51, 'preview B8 = 51');
  // 端点：Y=0,U=V=128 -> raw 0 -> 0；Y=255 -> 4080 -> floor(4088/16)=255
  eq(C.previewRGB8(0, 128, 128)[0], 0, '端点 0 -> 8bit 0');
  eq(C.previewRGB8(255, 128, 128)[0], 255, '端点 4080 -> 8bit 255');
  // 越界夹取：raw -100 -> clamp 0 -> floor(8/16)=0；raw 5000 -> clamp 4080 -> 255
  eq(C.toPreview8(-100), 0, '负 raw 夹到 0 再量化');
  eq(C.toPreview8(5000), 255, '超界 raw 夹到 4080 再量化');
  // 范围含两端
  ok(C.isLegalPair([255], 128, 128), '(Y=255,U=V=128) raw=4080 含上端合法');
  ok(C.isLegalPair([0], 128, 128), '(Y=0,U=V=128) raw=0 含下端合法');
}

console.log('\n[3] 随机差分：快速求解器 vs 65536 全枚举');
{
  const rnd = mulberry32(20261208);
  const edgeShapes = [1, 2, 3, 4]; // 奇数边组可能只有 1..3 个图内像素
  let checked = 0;
  const lockModes = [
    { u: false, v: false }, { u: true, v: false },
    { u: false, v: true }, { u: true, v: true }
  ];
  for (let t = 0; t < 1200; t++) {
    const npix = edgeShapes[Math.floor(rnd() * 4)];
    const ys = Array.from({ length: npix }, () => Math.floor(rnd() * 256));
    const U0 = Math.floor(rnd() * 256), V0 = Math.floor(rnd() * 256);
    const g = makeGroup(ys, U0, V0);
    for (const lock of lockModes) {
      const fast = C.solveGroup(g, lock);
      const ref = bruteSolve(g, lock);
      checked++;
      if (fast.status !== ref.status) {
        failures++;
        console.error(`  ✗ 状态不一致 t=${t} ys=${JSON.stringify(ys)} U0=${U0} V0=${V0} lock=${JSON.stringify(lock)} fast=${fast.status} ref=${ref.status}`);
        continue;
      }
      if (fast.status === 'ok') {
        if (fast.U !== ref.U || fast.V !== ref.V) {
          failures++;
          console.error(`  ✗ 码对不一致 t=${t} ys=${JSON.stringify(ys)} U0=${U0} V0=${V0} lock=${JSON.stringify(lock)} fast=(${fast.U},${fast.V},d2=${fast.d2}) ref=(${ref.U},${ref.V})`);
        } else {
          // 复核：结果合法且距离确为最小
          if (!C.isLegalPair(ys, fast.U, fast.V)) { failures++; console.error('  ✗ 快速结果不合法'); }
          const d2 = (fast.U - U0) ** 2 + (fast.V - V0) ** 2;
          if (d2 !== fast.d2) { failures++; console.error('  ✗ d2 记录错误'); }
        }
      }
    }
  }
  ok(failures === 0, `差分 ${checked} 个随机组×锁模式全部与全枚举一致（失败 ${failures}）`);
}

console.log('\n[4] 关键场景：亮暗紧邻 + 锁冲突 -> 无解坐标可定位');
{
  // 回归：锁 U 时条带约束解 b 的代数（曾误写 tLo-2a）。
  // 单像素 Y=186，原码 (U=24,V=114) 在 U 锁定下原 V 即合法最优。
  const reg = C.solveGroup(makeGroup([186], 24, 114), { u: true, v: false });
  eq(reg.status, 'ok', '回归用例锁 U 有解');
  eq(reg.U, 24, '回归用例 U 保持锁定 24');
  eq(reg.V, 114, '回归用例 V 应保持原码 114（最近且合法）');

  // 同一 2x2 组内 Y 横跨 0 与 255（亮暗紧挨）
  const g = makeGroup([0, 255, 0, 255], 255, 255);
  // 双轴自由：中性 (128,128) 必合法且最优？原码 (255,255) 距离，解应落到最近合法点
  const free = C.solveGroup(g, { u: false, v: false });
  eq(free.status, 'ok', '强对比组双轴自由有解');
  ok(C.isLegalPair(g.ys, free.U, free.V), '自由解合法');
  const refFree = bruteSolve(g, { u: false, v: false });
  eq(free.U, refFree.U, '自由解 U 与全枚举一致');
  eq(free.V, refFree.V, '自由解 V 与全枚举一致');
  console.log(`    强对比组原码(255,255) -> 解(${free.U},${free.V}) d2=${free.d2}`);

  // 锁 U=255（原码）：R 迫使 b=0（Y 0/255 同在），G 对 t=a+2b=127 奇数且要求 t=0 -> 无解
  const lockU = C.solveGroup(g, { u: true, v: false });
  eq(lockU.status, 'unsolvable', '亮暗跨幅 + 锁极端 U -> 无解');
  // 双锁原码本身越界 -> 无解且原因含坐标线索（reason 文本）
  const lockUV = C.solveGroup(g, { u: true, v: true });
  eq(lockUV.status, 'unsolvable', '双锁极端原码 -> 无解');
  ok(/U、V 均锁定/.test(lockUV.reason), '无解原因说明双锁冲突');

  // 端边奇数组：w=7,h=5 的 (3,2) 只有 1 个像素 Y=220
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'chroma-legal.json'), 'utf8'));
  const m = C.loadDocument(doc).model;
  const res = C.solveAll(m, new Map([['2,3', { u: true, v: true }]]));
  // key 是 "cy,cx"：(cx=3,cy=2) -> "2,3"；锁原码 (110,138) 合法 -> 有解
  const edgeGroup = res.groups.find(gr => gr.cx === 3 && gr.cy === 2);
  eq(edgeGroup.pixels.length, 1, '奇数边组 (3,2) 只计 1 个图内像素');
  eq(edgeGroup.solution.status, 'ok', '奇数边单像素组锁原码仍有解');
  eq(res.unsolved.length, 0, '该锁不产生无解');

  // 构造导入 locks 带冲突：把样例 (0,0) 锁 UV，同时篡改该组 y 制造跨幅？
  // 直接用模型层验证 unsolved 坐标上报
  const badDoc = JSON.parse(JSON.stringify(doc));
  badDoc.locks = [{ x: 0, y: 0, axes: 'UV' }];
  badDoc.y = [0, 255, 0, 255, ...badDoc.y.slice(4)]; // 组(0,0) 变成强对比；原 u=140,v=120 并非极端，检查是否合法
  const lm = C.loadDocument(badDoc);
  ok(lm.ok, '带 locks 的文档可校验通过');
  const r2 = C.solveAll(lm.model, lm.model.locks);
  // 原码 (140,120): a=12,b=-8；Y=255 像素 B=4080+336=4416 越界 -> 双锁无解
  eq(r2.unsolved.length, 1, '导入锁冲突产生 1 个无解组');
  eq(r2.unsolved[0].cx, 0, '无解坐标 cx=0');
  eq(r2.unsolved[0].cy, 0, '无解坐标 cy=0');
}

console.log('\n[5] 校验与尺寸上限');
{
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'chroma-legal.json'), 'utf8'));
  const tooWide = { ...base, w: 1281, h: 5, y: new Array(1281 * 5).fill(128), u: [], v: [] };
  // 长度不匹配也会报错，但先验证尺寸错误存在
  const rw = C.loadDocument(tooWide);
  ok(!rw.ok && rw.errors.some(e => /w 必须是 1\.\.1280/.test(e)), 'w=1281 被拒');
  const tooTall = { ...base, w: 7, h: 721 };
  const rh = C.loadDocument(tooTall);
  ok(!rh.ok && rh.errors.some(e => /h 必须是 1\.\.720/.test(e)), 'h=721 被拒');
  const maxOk = C.loadDocument({ w: 1280, h: 720, y: new Array(1280 * 720).fill(128),
    u: new Array(640 * 360).fill(128), v: new Array(640 * 360).fill(128), locks: [] });
  ok(maxOk.ok, '1280x720 上限可载入');
  const badPlane = C.loadDocument({ ...base, y: base.y.slice(0, -1) });
  ok(!badPlane.ok && badPlane.errors.some(e => /y 长度应为 35/.test(e)), 'y 长度错误报期望值');
  const badCode = C.loadDocument({ ...base, u: base.u.map((x, i) => i === 0 ? 256 : x) });
  ok(!badCode.ok && /u\[0\]=256/.test(badCode.errors[0] + ''), '八位码越界被定位');
  const badLock = C.loadDocument({ ...base, locks: [{ x: 99, y: 0, axes: 'U' }] });
  ok(!badLock.ok, '锁坐标超界被拒');
  const badAxes = C.loadDocument({ ...base, locks: [{ x: 0, y: 0, axes: 'W' }] });
  ok(!badAxes.ok, '非法 axes 被拒');
  const empty = C.loadDocument({});
  ok(!empty.ok && empty.errors.length >= 2 &&
     empty.errors.some(e => /^w /.test(e)) && empty.errors.some(e => /^h /.test(e)),
     '空对象给出 w/h 错误');
}

console.log('\n[6] 性能：1280x720 全图求解 + 渲染');
{
  const rnd = mulberry32(777);
  const w = 1280, h = 720, cw = 640, ch = 360;
  const y = new Array(w * h);
  for (let i = 0; i < y.length; i++) y[i] = Math.floor(rnd() * 256);
  const u = new Array(cw * ch), v = new Array(cw * ch);
  for (let i = 0; i < u.length; i++) { u[i] = Math.floor(rnd() * 256); v[i] = Math.floor(rnd() * 256); }
  const doc = { w, h, y, u, v, locks: [] };
  const m = C.loadDocument(doc).model;
  const t0 = Date.now();
  const res = C.solveAll(m, new Map());
  const tSolve = Date.now() - t0;
  ok(res.total === 230400, '最大尺寸组数 230400');
  ok(res.unsolved.length === 0, '无锁时双轴自由必有解（中性码兜底）');
  const t1 = Date.now();
  const rgba = C.renderRGBA(m, res.uOut, res.vOut);
  const tRender = Date.now() - t1;
  eq(rgba.length, w * h * 4, 'RGBA 缓冲长度正确');
  // 渲染结果全部是合法 8bit 预览值（0..255 由 Uint8ClampedArray 保证），且 alpha=255
  ok(rgba[3] === 255 && rgba[w * h * 4 - 1] === 255, 'alpha 全 255');
  console.log(`    求解 ${tSolve} ms，渲染 ${tRender} ms（${res.changed} 组调整）`);
  ok(tSolve < 4000, `最大图求解耗时 ${tSolve}ms < 4000ms`);
  ok(tRender < 2000, `最大图渲染耗时 ${tRender}ms < 2000ms`);

  // 加一半随机锁再测一次（锁可能造成无解，坐标必须齐全）
  const lockState = new Map();
  for (let cy = 0; cy < ch; cy += 3) for (let cx = 0; cx < cw; cx += 3) {
    const mode = rnd();
    if (mode < 0.33) lockState.set(cy + ',' + cx, { u: true, v: false });
    else if (mode < 0.66) lockState.set(cy + ',' + cx, { u: false, v: true });
    else lockState.set(cy + ',' + cx, { u: true, v: true });
  }
  const t2 = Date.now();
  const res2 = C.solveAll(m, lockState);
  const tLock = Date.now() - t2;
  let badUnsolved = 0;
  for (const us of res2.unsolved) {
    if (!(Number.isInteger(us.cx) && Number.isInteger(us.cy) && /锁定/.test(us.reason))) badUnsolved++;
  }
  ok(badUnsolved === 0, `全部 ${res2.unsolved.length} 个无解组都带整数坐标与原因（异常 ${badUnsolved}）`);
  console.log(`    带锁求解 ${tLock} ms，无解 ${res2.unsolved.length} 组，锁 U=${res2.lockedU} V=${res2.lockedV}`);
  ok(tLock < 4000, `带锁最大图求解 ${tLock}ms < 4000ms`);

  // 导出往返
  const json = C.buildExportJSON(m, res2, lockState);
  const back = JSON.parse(json);
  eq(back.w, 1280); eq(back.h, 720);
  eq(back.y.length, 921600, '导出 y 921600 码');
  eq(back.u.length, 230400, '导出 u 230400 码');
  // 导出 locks 与状态一致
  const reLocks = C.loadDocument(back).model.locks;
  eq(reLocks.size, lockState.size, '导出 locks 数量与当前锁状态一致');
}

console.log('\n[7] 导出格式与样例同构');
{
  const doc = C.buildDemoDocument();
  const loaded = C.loadDocument(doc, 'demo');
  ok(loaded.ok, '演示文档合法');
  const res = C.solveAll(loaded.model, new Map());
  ok(res.changed > 0, `演示文档存在被修正的组（${res.changed} 组）`);
  ok(res.unsolved.length === 0, '演示文档无锁时全部有解');
  const exported = JSON.parse(C.buildExportJSON(loaded.model, res, new Map()));
  ok(Array.isArray(exported['约定']) && exported['约定'].length === 4, '导出保留 "约定" 字段');
  ok(['w', 'h', 'y', 'u', 'v', 'locks'].every(k => k in exported), '导出含 w/h/y/u/v/locks');
  // 修后每组都合法
  for (const g of res.groups) {
    ok(C.isLegalPair(g.ys, res.uOut[g.index], res.vOut[g.index]),
      `演示组(${g.cx},${g.cy}) 修后合法 (${res.uOut[g.index]},${res.vOut[g.index]})`);
  }
  // 统计演示中原本越界的组数
  let origBad = 0;
  for (const g of res.groups) if (!C.isLegalPair(g.ys, g.u0, g.v0)) origBad++;
  console.log(`    演示文档：${res.total} 组，原码越界 ${origBad} 组，修正 ${res.changed} 组`);
  ok(origBad > 0, '演示文档确实包含越界组');
}

console.log('\n========================================');
if (failures === 0) { console.log('全部验证通过 ✅'); process.exit(0); }
console.error(`有 ${failures} 项失败 ❌`);
process.exit(1);
