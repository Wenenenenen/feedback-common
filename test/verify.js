#!/usr/bin/env node
'use strict';
/*
 * test/verify.js — 计算核心对拍与规则测试。
 *
 * 1) 样片锚点值（手算/独立预言机一致）；
 * 2) 60+ 个随机小模型：js/polarcore.js 的逐像素完整轨迹与
 *    tools/oracle.py（Python 独立实现）逐分量、逐强度比较，阈值 1e-10；
 * 3) 左闭右开边界、(z,id) 排序、光源框、多光源强度相加；
 * 4) 12 片 / 256×192 上限与校验；
 * 5) 256×192 演示片换序数值；
 * 6) index.html 内嵌 JSON 与 samples 文件深一致。
 *
 * 运行: node test/verify.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');

const C = require('../js/polarcore.js');
const ROOT = path.join(__dirname, '..');
const TMP = path.join(__dirname, 'tmp');
fs.mkdirSync(TMP, { recursive: true });

let passed = 0;
let failed = 0;
const maxDiffReport = [];

function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log('  ✓ ' + name);
  } else {
    failed++;
    console.log('  ✗ FAIL: ' + name + (extra ? '  -> ' + extra : ''));
  }
}

function approx(a, b, tol = 1e-10) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

function oracleAll(modelFile) {
  const r = spawnSync('python3', ['-I', path.join(ROOT, 'tools', 'oracle.py'), modelFile, '--all'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error('oracle 失败: ' + r.stderr + r.stdout);
  }
  return JSON.parse(r.stdout);
}

/* ---------------- 1. 样片锚点 ---------------- */

console.log('== 样片 samples/polarized-film.json 锚点 ==');
const sample = readJson(path.join(ROOT, 'samples', 'polarized-film.json'));
{
  const v = C.validate(sample);
  check('样片校验通过', v.ok, JSON.stringify(v.errors));
  const m = v.model;

  const t53 = C.tracePixel(m, 5, 3);
  check('(5,3) 命中顺序 [5,2]', JSON.stringify(t53.hitIds) === '[5,2]', JSON.stringify(t53.hitIds));
  const s1 = t53.beams[0].stages[1]; // 片5（QWP-ish: a=1,b=i,axis30）后
  check('片5后 ex=[0.75, 0.25]', approx(s1.ex[0], 0.75) && approx(s1.ex[1], 0.25), JSON.stringify(s1.ex));
  check('片5后 ey=[0.4330127019, -0.4330127019]',
    approx(s1.ey[0], 0.4330127018922193) && approx(s1.ey[1], -0.4330127018922193), JSON.stringify(s1.ey));
  check('片5后强度守恒 =1', approx(s1.I, 1, 1e-12), String(s1.I));
  const s2 = t53.beams[0].stages[2];
  check('片2后 ex=ey=0.5915063509-0.0915063509i',
    approx(s2.ex[0], 0.5915063509461097) && approx(s2.ex[1], -0.09150635094610966) &&
    approx(s2.ey[0], 0.5915063509461096) && approx(s2.ey[1], -0.09150635094610965),
    JSON.stringify(s2));
  check('(5,3) 最终 I=0.7165063509461097', approx(t53.finalIntensity, 0.7165063509461097, 1e-12), String(t53.finalIntensity));
  check('(5,3) 各阶段合计 [1,1,0.7165...]',
    approx(t53.combinedIntensity[0], 1) && approx(t53.combinedIntensity[1], 1) &&
    approx(t53.combinedIntensity[2], 0.7165063509461097, 1e-12),
    JSON.stringify(t53.combinedIntensity));

  const t00 = C.tracePixel(m, 0, 0);
  check('(0,0) 只命中片2', JSON.stringify(t00.hitIds) === '[2]', JSON.stringify(t00.hitIds));
  check('(0,0) 最终 I=0.5', approx(t00.finalIntensity, 0.5, 1e-12), String(t00.finalIntensity));

  // 左闭右开边界：片5 box=[2,1,9,7]
  check('边界 x=8（中心8.5<9）命中片5', C.tracePixel(m, 8, 3).hitIds.includes(5));
  check('边界 x=9（中心9.5>=9）不命中片5', !C.tracePixel(m, 9, 3).hitIds.includes(5));
  check('边界 y=6（中心6.5<7）命中片5', C.tracePixel(m, 5, 6).hitIds.includes(5));
  check('边界 y=7（中心7.5>=7）不命中片5', !C.tracePixel(m, 5, 7).hitIds.includes(5));
  check('左边界 x=2（中心2.5>=2）命中片5', C.tracePixel(m, 2, 3).hitIds.includes(5));
  check('上边界 y=1（中心1.5>=1）命中片5', C.tracePixel(m, 5, 1).hitIds.includes(5));

  const grid = C.computeFinalGrid(m);
  check('样片网格长度 12*8=96', grid.finalIntensity.length === 96);
  check('网格 (5,3) 与轨迹一致', approx(grid.finalIntensity[3 * 12 + 5], t53.finalIntensity, 1e-15));
}

/* ---------------- 2. 排序规则 ---------------- */

console.log('== 命中排序 (z, id) ==');
{
  const base = (films) => ({
    canvas: [4, 4],
    sources: [{ id: 1, box: [0, 0, 4, 4], ex: [1, 0], ey: [0, 0] }],
    films,
  });
  const mk = (id, z) => ({ id, z, box: [0, 0, 4, 4], axis: 0, a: [1, 0], b: [0, 0] });
  const t1 = C.tracePixel(base([mk(3, 1), mk(1, 1), mk(2, 1)]), 0, 0);
  check('同 z 按 id 递增 -> [1,2,3]', JSON.stringify(t1.hitIds) === '[1,2,3]', JSON.stringify(t1.hitIds));
  const t2 = C.tracePixel(base([mk(1, 2), mk(2, 1), mk(3, 0)]), 0, 0);
  check('z 优先于 id -> [3(z0),2(z1),1(z2)]', JSON.stringify(t2.hitIds) === '[3,2,1]', JSON.stringify(t2.hitIds));
}

/* ---------------- 3. 光源框与多光源相加 ---------------- */

console.log('== 光源框 / 多光源强度相加 ==');
{
  const m = C.validate({
    canvas: [4, 4],
    sources: [
      { id: 1, box: [0, 0, 2, 4], ex: [1, 0], ey: [0, 0] },   // 左半 x 偏振 I=1
      { id: 2, box: [2, 0, 4, 4], ex: [0, 0], ey: [1, 0] },   // 右半 y 偏振 I=1
      { id: 3, box: [0, 0, 4, 4], ex: [0.6, 0.8], ey: [0, 0] }, // 全画布 I=1
    ],
    films: [{ id: 1, z: 1, box: [0, 0, 4, 4], axis: 45, a: [1, 0], b: [0, 0] }],
  }).model;
  const tLeft = C.tracePixel(m, 0, 0);   // 光源1、3
  check('左像素激活光源 [1,3]', JSON.stringify(tLeft.beams.map((b) => b.sourceId)) === '[1,3]');
  // 光源1 过 45 偏振片 -> 0.5；光源3 输入 (0.6+0.8i) 模方=1，过 45 片后 I=|p|^2 其中 p=(ex+ey)/√2
  const src3after = tLeft.beams.find((b) => b.sourceId === 3).stages[1].I;
  check('光源3（复振幅模=1）过45°片后 I=0.5', approx(src3after, 0.5, 1e-12), String(src3after));
  check('左像素最终 = 0.5+0.5 = 1', approx(tLeft.finalIntensity, 1, 1e-12), String(tLeft.finalIntensity));
  const tRight = C.tracePixel(m, 3, 0);  // 光源2、3
  check('右像素激活光源 [2,3]', JSON.stringify(tRight.beams.map((b) => b.sourceId)) === '[2,3]');
  check('右像素最终 = 1（y 偏振过45片 0.5 + 光源3 0.5）', approx(tRight.finalIntensity, 1, 1e-12), String(tRight.finalIntensity));
  const tCorner = C.tracePixel(m, 1, 1); // 仍在光源1框 [0,2) x -> x=1 中心1.5
  check('x=1 属光源1框（中心1.5<2）', tCorner.beams.some((b) => b.sourceId === 1));
  const tEdge = C.tracePixel(m, 2, 1);  // x=2 中心2.5 不在光源1 [0,2)
  check('x=2 不属光源1框', !tEdge.beams.some((b) => b.sourceId === 1));
}

/* ---------------- 4. 上限与校验 ---------------- */

console.log('== 规模上限 / 校验 ==');
{
  const film = (id) => ({ id, z: id, box: [0, 0, 1, 1], axis: 0, a: [1, 0], b: [0, 0] });
  const mkModel = (w, h, nFilms) => ({
    canvas: [w, h],
    sources: [{ id: 1, box: [0, 0, w, h], ex: [1, 0], ey: [0, 0] }],
    films: Array.from({ length: nFilms }, (_, i) => film(i + 1)),
  });
  check('256×192 + 12 片合法', C.validate(mkModel(256, 192, 12)).ok);
  check('13 片报错', !C.validate(mkModel(256, 192, 13)).ok);
  check('宽 257 报错', !C.validate(mkModel(257, 192, 12)).ok);
  check('高 193 报错', !C.validate(mkModel(256, 193, 12)).ok);
  const badBox = C.validate({
    canvas: [4, 4], sources: [{ id: 1, box: [0, 0, 4, 4], ex: [1, 0], ey: [0, 0] }],
    films: [{ id: 1, z: 1, box: [3, 0, 1, 4], axis: 0, a: [1, 0], b: [0, 0] }],
  });
  check('x0>=x1 的框报错', !badBox.ok && badBox.errors.some((e) => /x0 < x1/.test(e.message)));
  check('缺 sources 报错', !C.validate({ canvas: [2, 2], films: [] }).ok);
  check('复系数缺虚部报错', !C.validate({
    canvas: [2, 2], sources: [{ id: 1, box: [0, 0, 2, 2], ex: [1, 0], ey: [0, 0] }],
    films: [{ id: 1, z: 1, box: [0, 0, 2, 2], axis: 0, a: [1], b: [0, 0] }],
  }).ok);
}

/* ---------------- 5. 随机模型对拍 Python 预言机 ---------------- */

console.log('== 随机模型 JS vs Python oracle 全轨迹对拍（60 例）==');

function randComplex(scale) {
  // 含零、纯虚、正负值；模数量级覆盖 0..1.6
  return [Math.round((Math.random() * 2 - 1) * scale * 1000) / 1000,
          Math.round((Math.random() * 2 - 1) * scale * 1000) / 1000];
}

function randBox(W, H, forceFull) {
  if (forceFull) return [0, 0, W, H];
  const x0 = Math.floor(Math.random() * (W + 1));
  const y0 = Math.floor(Math.random() * (H + 1));
  const x1 = Math.min(W + 1, x0 + 1 + Math.floor(Math.random() * Math.max(1, W)));
  const y1 = Math.min(H + 1, y0 + 1 + Math.floor(Math.random() * Math.max(1, H)));
  return [x0, y0, Math.max(x0 + 1, x1), Math.max(y0 + 1, y1)];
}

let caseIdx = 0;
let worstDiff = 0;
const CASES = 60;
for (let ci = 0; ci < CASES; ci++) {
  const W = 1 + Math.floor(Math.random() * 7);   // 1..7
  const H = 1 + Math.floor(Math.random() * 6);   // 1..6
  const nSrc = 1 + Math.floor(Math.random() * 2);
  const nFilms = Math.floor(Math.random() * 7);  // 0..6
  const sources = [];
  for (let s = 0; s < nSrc; s++) {
    sources.push({
      id: 10 + s,
      box: randBox(W, H, Math.random() < 0.5),
      ex: randComplex(1.2),
      ey: randComplex(1.2),
    });
  }
  const films = [];
  for (let f = 0; f < nFilms; f++) {
    films.push({
      id: 1 + f + (Math.random() < 0.3 ? 100 : 0), // 偶尔大 id，验证 id 排序
      z: Math.floor(Math.random() * 4) - 1,         // 允许负深度
      box: randBox(W, H, Math.random() < 0.4),
      axis: Math.round(Math.random() * 720 - 360) / 2, // 含负角/超 360
      a: randComplex(1.5),
      b: randComplex(1.5),
    });
  }
  const model = { format: C.DEFAULT_FORMAT, canvas: [W, H], sources, films };

  const v = C.validate(model);
  if (!v.ok) { check(`随机例#${ci} 校验应通过`, false, JSON.stringify(v.errors)); continue; }

  const file = path.join(TMP, `case-r${caseIdx++}.json`);
  fs.writeFileSync(file, JSON.stringify(model));
  let ora;
  try {
    ora = oracleAll(file);
  } catch (e) {
    check(`随机例#${ci} oracle 运行`, false, e.message);
    continue;
  }
  const jsAll = C.computeAllTraces(v.model);
  assert.equal(ora.traces.length, jsAll.traces.length, '轨迹数一致');

  let caseMax = 0;
  const cmpNum = (a, b, where) => {
    const d = Math.abs(a - b);
    if (d > caseMax) caseMax = d;
    if (d > worstDiff) worstDiff = d;
    if (!approx(a, b, 1e-10)) {
      check(`随机例#${ci} ${where} 一致`, false, `js=${a} py=${b} d=${d}`);
      return false;
    }
    return true;
  };

  let ok = true;
  for (let p = 0; p < ora.traces.length; p++) {
    const ot = ora.traces[p];
    const jt = jsAll.traces[p];
    if (JSON.stringify(ot.hitIds) !== JSON.stringify(jt.hitIds)) {
      ok = false;
      check(`随机例#${ci} 像素(${ot.x},${ot.y}) hitIds`, false, `py=${JSON.stringify(ot.hitIds)} js=${JSON.stringify(jt.hitIds)}`);
      break;
    }
    if (ot.beams.length !== jt.beams.length) { ok = false; break; }
    for (let b = 0; b < ot.beams.length; b++) {
      const ob = ot.beams[b];
      const jb = jt.beams[b];
      if (ob.sourceId !== jb.sourceId) { ok = false; break; }
      for (let k = 0; k < ob.stages.length; k++) {
        const os = ob.stages[k];
        const js = jb.stages[k];
        ok = cmpNum(os.ex[0], js.ex[0], `p${p} b${b} k${k} exRe`) && ok;
        ok = cmpNum(os.ex[1], js.ex[1], `p${p} b${b} k${k} exIm`) && ok;
        ok = cmpNum(os.ey[0], js.ey[0], `p${p} b${b} k${k} eyRe`) && ok;
        ok = cmpNum(os.ey[1], js.ey[1], `p${p} b${b} k${k} eyIm`) && ok;
        ok = cmpNum(os.I, js.I, `p${p} b${b} k${k} I`) && ok;
      }
      ok = cmpNum(ob.finalIntensity, jb.finalIntensity, `p${p} b${b} final`) && ok;
    }
    for (let k = 0; k < ot.combinedIntensity.length; k++) {
      ok = cmpNum(ot.combinedIntensity[k], jt.combinedIntensity[k], `p${p} combined k${k}`) && ok;
    }
    ok = cmpNum(ot.finalIntensity, jt.finalIntensity, `p${p} finalTotal`) && ok;
    if (!ok) break;
  }
  if (ok) check(`随机例#${ci} (${W}×${H}, ${nSrc}源, ${nFilms}片) 全轨迹对拍`, true, `maxDiff=${caseMax.toExponential(2)}`);
  maxDiffReport.push(caseMax);
}
console.log(`  （所有随机例最大数值差 worstDiff=${worstDiff.toExponential(3)}，阈值 1e-10；任务要求 1e-6）`);
check('随机对拍最大误差 < 1e-10', worstDiff < 1e-10, `worst=${worstDiff}`);

/* ---------------- 6. 256×192 演示与换序 ---------------- */

console.log('== samples/demo-256x192.json 演示场景 ==');
{
  const demo = readJson(path.join(ROOT, 'samples', 'demo-256x192.json'));
  const v = C.validate(demo);
  check('演示片校验通过（12 片 / 256×192）', v.ok, JSON.stringify(v.errors));
  check('演示恰好 12 片', demo.films.length === 12);
  const t0 = C.tracePixel(v.model, 128, 96);
  check('中心对初始命中 [1,20,21,2]', JSON.stringify(t0.hitIds) === '[1,20,21,2]', JSON.stringify(t0.hitIds));
  check('中心初始 I≈0.339303（暗）', approx(t0.finalIntensity, 0.339303, 1e-5), String(t0.finalIntensity));

  // 用 oracle 对演示文件本身做一次全网格对拍
  const demoFile = path.join(TMP, 'demo.json');
  fs.writeFileSync(demoFile, JSON.stringify(demo));
  const ora = oracleAll(demoFile);
  const jsAll = C.computeAllTraces(v.model);
  let dmax = 0;
  for (let p = 0; p < ora.traces.length; p++) {
    dmax = Math.max(dmax, Math.abs(ora.traces[p].finalIntensity - jsAll.traces[p].finalIntensity));
  }
  check('演示 49152 像素 JS/Python 最终强度一致（<1e-12）', dmax < 1e-12, `dmax=${dmax}`);

  // 换序：交换 swap-a / swap-b 的 z
  const swapped = JSON.parse(JSON.stringify(demo));
  const a = swapped.films.find((f) => f.role === 'swap-a');
  const b = swapped.films.find((f) => f.role === 'swap-b');
  const z = a.z; a.z = b.z; b.z = z;
  const t1 = C.tracePixel(C.validate(swapped).model, 128, 96);
  check('换序后中心命中 [1,21,20,2]', JSON.stringify(t1.hitIds) === '[1,21,20,2]', JSON.stringify(t1.hitIds));
  check('换序后中心 I≈0.831707（亮）', approx(t1.finalIntensity, 0.831707, 1e-5), String(t1.finalIntensity));

  const swFile = path.join(TMP, 'demo-swapped.json');
  fs.writeFileSync(swFile, JSON.stringify(swapped));
  const oraSw = oracleAll(swFile);
  const oraCenter = oraSw.traces[96 * 256 + 128]; // y=96 行，x=128
  check('换序中心与 Python oracle 一致 (<1e-10)', approx(oraCenter.finalIntensity, t1.finalIntensity, 1e-10),
    `py=${oraCenter.finalIntensity} js=${t1.finalIntensity}`);
}

/* ---------------- 7. index.html 内嵌样片一致性 ---------------- */

console.log('== index.html 内嵌 JSON ==');
{
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const [id, file] of [['builtin-sample', 'samples/polarized-film.json'], ['builtin-demo', 'samples/demo-256x192.json']]) {
    const m = html.match(new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`));
    check(`#${id} 存在`, !!m);
    if (m) {
      const embedded = JSON.parse(m[1]);
      const disk = readJson(path.join(ROOT, file));
      check(`#${id} 与 ${file} 深一致`, JSON.stringify(embedded) === JSON.stringify(disk));
    }
  }
  check('页面引用 js/polarcore.js 与 js/app.js',
    /src="js\/polarcore\.js"/.test(html) && /src="js\/app\.js"/.test(html));
}

/* ---------------- 汇总 ---------------- */

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  process.exitCode = 1;
} else {
  console.log('全部通过 ✅ （数值阈值 1e-10，任务要求绝对误差 ≤ 1e-6）');
}
