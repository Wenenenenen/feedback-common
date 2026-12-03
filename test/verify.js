/* 求解器验证：
 *  1) 样片求解 + simulate 总额一致性 + 与 Python 暴力预言机对拍
 *  2) 大量随机小模型：JS DP vs Python 全枚举（最优三元组 + 首个不可达帧）
 *  3) 手工冲突用例
 *  4) 900 帧 / 8 组 / 累计 ~180 万像素帧 性能压测（阈值 12s）
 * 运行: node test/verify.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const BS = require('../js/solver.js');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(__dirname, 'tmp');
fs.mkdirSync(TMP, { recursive: true });

let failures = 0;
let checks = 0;
function ok(cond, msg) {
  checks++;
  if (!cond) { failures++; console.error('  ✗ FAIL:', msg); }
  else console.log('  ✓', msg);
}
function approx(a, b, eps = 1e-6) { return Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b)); }

function runOracle(raw, tag) {
  const file = path.join(TMP, `case-${tag}.json`);
  fs.writeFileSync(file, JSON.stringify(raw));
  const r = spawnSync('python3', ['-I', path.join(ROOT, 'tools', 'oracle_bruteforce.py'), file], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error('oracle failed for ' + tag + ': ' + r.stderr);
  }
  return JSON.parse(r.stdout.trim());
}

function seeded(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomProfile(rnd) {
  const cuts = [0, 0, 0];
  for (let i = 0; i < 3; i++) cuts[i] = Math.floor(rnd() * 17); // 0..16
  cuts.sort((a, b) => a - b);
  return [cuts[0], cuts[1] - cuts[0], cuts[2] - cuts[1], 16 - cuts[2]];
}

function randomModel(seed, opts = {}) {
  const rnd = seeded(seed);
  const W = opts.W ?? 1 + Math.floor(rnd() * 4);
  const H = opts.H ?? 1 + Math.floor(rnd() * 3);
  const n = W * H;
  const G = opts.G ?? 1 + Math.floor(rnd() * 3);
  const profiles = Array.from({ length: G }, () => randomProfile(rnd));
  const pmap = Array.from({ length: n }, () => Math.floor(rnd() * G));
  const weights = Array.from({ length: n }, () => Math.floor(rnd() * 256));
  const F = opts.F ?? 1 + Math.floor(rnd() * 3); // 1..3
  const frames = [];
  for (let f = 0; f < F; f++) {
    const tight = rnd() < 0.35;
    const power = tight ? Math.floor(rnd() * 7) : Math.floor(rnd() * 21); // 0..6 或 0..20
    const locks = {};
    const nLock = rnd() < 0.5 ? Math.floor(rnd() * 3) : 0;
    const zones = [0, 1, 2, 3].sort(() => rnd() - 0.5).slice(0, nLock);
    for (const z of zones) locks[z] = Math.floor(rnd() * 6);
    const y = Array.from({ length: n }, () => Math.floor(rnd() * 81));
    frames.push({ y, power, locks });
  }
  return { width: W, height: H, profiles, profile_map: pmap, weights, frames };
}

async function compareCase(raw, tag) {
  const { model, errors } = BS.normalizeRaw(raw);
  if (errors.length) throw new Error(`normalize errors for ${tag}: ${errors.join('; ')}`);
  const res = await BS.solve(model, { yieldEvery: 100000 });
  const ora = runOracle(raw, tag);
  if (!res.ok) {
    ok(ora.ok === false, `[${tag}] 双方都判定不可行`);
    ok(ora.ok === false && ora.firstFrame === res.firstFrame,
      `[${tag}] 首个不可达帧一致: js=${res.firstFrame} py=${ora.firstFrame}`);
    const reach = BS.reachability(model);
    ok(!reach.feasible && reach.firstFrame === res.firstFrame, `[${tag}] bitset 可达性与 DP 一致`);
    return;
  }
  ok(ora.ok === true, `[${tag}] 预言机判定可行`);
  ok((res.firstFrame ?? null) === (ora.firstFrame ?? null), `[${tag}] firstFrame 一致`);
  ok(approx(res.totalWeightedError, ora.totalWeightedError),
    `[${tag}] 最优加权误差一致 js=${res.totalWeightedError} py=${ora.totalWeightedError}`);
  ok(res.totalLevelSum === ora.totalLevelSum,
    `[${tag}] 最优档位和一致 js=${res.totalLevelSum} py=${ora.totalLevelSum}`);
  const jsLex = Array.from(res.levels);
  const pyLex = ora.levels.flat();
  ok(JSON.stringify(jsLex) === JSON.stringify(pyLex),
    `[${tag}] 字典序最优档位序列一致\n    js=${JSON.stringify(jsLex)}\n    py=${JSON.stringify(pyLex)}`);
  // simulate 复核
  const sim = BS.simulate(model, res.levels);
  let sumW = 0;
  for (let f = 0; f < model.frames.length; f++) sumW += sim.frameWeighted[f];
  ok(approx(sumW, res.totalWeightedError), `[${tag}] simulate 总额与 DP 一致`);
  // 约束满足
  const F = model.frames.length;
  let constraintOk = true;
  for (let f = 0; f < F; f++) {
    const lv = [0, 1, 2, 3].map((z) => res.levels[f * 4 + z]);
    if (lv.some((v) => v < 0 || v > 5)) constraintOk = false;
    if (lv.reduce((a, b) => a + b, 0) > model.frames[f].power) constraintOk = false;
    for (const k of Object.keys(model.frames[f].locks)) {
      if (lv[+k] !== model.frames[f].locks[k]) constraintOk = false;
    }
    if (f > 0) for (let z = 0; z < 4; z++) {
      if (Math.abs(lv[z] - res.levels[(f - 1) * 4 + z]) > 1) constraintOk = false;
    }
  }
  ok(constraintOk, `[${tag}] 解满足全部硬约束（范围/slew/power/锁档/首帧从0）`);
}

async function main() {
  console.log('== 1. 样片 samples/backlight-slew.json ==');
  const sampleRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'backlight-slew.json'), 'utf8'));
  {
    const { model, errors, warnings } = BS.normalizeRaw(sampleRaw);
    ok(errors.length === 0, `样片规范化无错误${errors.length ? ': ' + errors.join(';') : ''}`);
    if (warnings.length) console.log('  warnings:', warnings);
    const res = await BS.solve(model, { yieldEvery: 100000 });
    ok(res.ok, '样片求解可行');
    console.log('  样片最优 levels =', JSON.stringify(Array.from(res.levels)));
    console.log('  C =', res.totalWeightedError, ' S =', res.totalLevelSum, ' solveMs =', res.solveMs.toFixed(1));
    const sim = BS.simulate(model, res.levels);
    console.log('  逐帧加权误差 =', Array.from(sim.frameWeighted).map((x) => x.toFixed(0)).join(', '));
    console.log('  逐帧码差和   =', Array.from(sim.frameAbs).join(', '));
    const ora = runOracle(sampleRaw, 'sample');
    ok(ora.ok, 'Python 预言机对样片可行');
    ok(approx(res.totalWeightedError, ora.totalWeightedError),
      `样片 C 对拍一致 (js=${res.totalWeightedError}, py=${ora.totalWeightedError})`);
    ok(res.totalLevelSum === ora.totalLevelSum, '样片 S 对拍一致');
    ok(JSON.stringify(Array.from(res.levels)) === JSON.stringify(ora.levels.flat()),
      '样片 lex 序列对拍一致: ' + JSON.stringify(ora.levels));
    // 像素明细抽查：p0=(0,0) profile0=[16,0,0,0]
    const d0 = BS.pixelDetail(model, 0, 0, res.levels);
    console.log('  p0 f0 detail:', JSON.stringify({ B: d0.B, lo: d0.floor, y: d0.target, c: d0.code, d: d0.absDiff }));
  }

  console.log('\n== 2. 手工冲突用例 ==');
  {
    // 首帧锁区0=5：从 0 起步 slew<=1，首帧不可达 -> firstFrame=0
    const c1 = JSON.parse(JSON.stringify(sampleRaw));
    c1.frames[0].locks = { 0: 5 };
    await compareCase(c1, 'conflict-first-lock5');

    // f0 锁 z0=0；f1 锁 z0=2：slew 跨帧差 2 -> 首个不可达帧 = 1
    const c2 = JSON.parse(JSON.stringify(sampleRaw));
    c2.frames[0].locks = { 0: 0 };
    c2.frames[1].locks = { 0: 2 };
    await compareCase(c2, 'conflict-slew-chain');

    // 同帧锁档和超过 power：f0 power=2 且锁 z0=1,z1=1,z2=1（和至少3）-> f0 不可达
    const c3 = JSON.parse(JSON.stringify(sampleRaw));
    c3.frames[0].power = 2;
    c3.frames[0].locks = { 0: 1, 1: 1, 2: 1 };
    await compareCase(c3, 'conflict-power-locks');

    // 限额本身过低但无锁：power=0 全部帧 -> 仍可行（全 0），误差照算
    const c4 = JSON.parse(JSON.stringify(sampleRaw));
    c4.frames.forEach((fr) => { fr.power = 0; fr.locks = {}; });
    const { model } = BS.normalizeRaw(c4);
    const res = await BS.solve(model, { yieldEvery: 100000 });
    ok(res.ok, 'power=0 全零档可行');
    ok(Array.from(res.levels).every((v) => v === 0), 'power=0 解为全零');
  }

  console.log('\n== 3. 随机模型对拍（60 例） ==');
  for (let i = 0; i < 60; i++) {
    const raw = randomModel(1000 + i);
    await compareCase(raw, 'r' + i);
  }

  console.log('\n== 4. 900 帧性能压测 ==');
  {
    const F = 900, G = 8, W = 3, H = 2, n = W * H;
    const rnd = seeded(424242);
    const profiles = [
      [16, 0, 0, 0], [8, 8, 0, 0], [0, 16, 0, 0], [0, 0, 8, 8],
      [4, 4, 4, 4], [2, 6, 4, 4], [0, 0, 16, 0], [1, 2, 5, 8],
    ];
    const pmap = Array.from({ length: n }, (_, p) => p % G);
    const weights = [1, 2, 1, 1, 1, 1];
    const frames = [];
    for (let f = 0; f < F; f++) {
      const y = Array.from({ length: n }, () => Math.floor(rnd() * 81));
      frames.push({ y, power: 4 + Math.floor(rnd() * 17), locks: {} });
    }
    const raw = { width: W, height: H, profiles, profile_map: pmap, weights, frames };
    const { model, errors } = BS.normalizeRaw(raw);
    ok(errors.length === 0, '压测模型规范化无错误');
    const t0 = process.hrtime.bigint();
    const res = await BS.solve(model, { yieldEvery: 16 });
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    ok(res.ok, '900 帧压测求解成功');
    console.log(`  900帧/G8/n6 求解墙钟: ${dt.toFixed(1)} ms (solver 自报 ${res.solveMs.toFixed(1)} ms)`);
    ok(dt < 12000, `900 帧求解 < 12s（实测 ${dt.toFixed(0)}ms）`);
    const sim = BS.simulate(model, res.levels);
    let sumW = 0; for (const v of sim.frameWeighted) sumW += v;
    ok(approx(sumW, res.totalWeightedError), '压测 simulate 总额一致');
    console.log('  压测最优 C =', res.totalWeightedError.toFixed(0), ' S =', res.totalLevelSum);

    // 数据量路径：80x25=2000 像素 × 900 帧 = 180 万像素帧
    const F2 = 900, W2 = 80, H2 = 25, n2 = W2 * H2;
    const pmap2 = Array.from({ length: n2 }, () => Math.floor(rnd() * G));
    const w2 = Array.from({ length: n2 }, () => 1 + Math.floor(rnd() * 255));
    const frames2 = [];
    for (let f = 0; f < F2; f++) {
      const y = new Array(n2);
      for (let p = 0; p < n2; p++) y[p] = Math.floor(rnd() * 81);
      frames2.push({ y, power: 6 + Math.floor(rnd() * 15), locks: {} });
    }
    const raw2 = { width: W2, height: H2, profiles, profile_map: pmap2, weights: w2, frames: frames2 };
    const m2 = BS.normalizeRaw(raw2).model;
    const t2 = process.hrtime.bigint();
    const r2 = await BS.solve(m2, { yieldEvery: 16 });
    const dt2 = Number(process.hrtime.bigint() - t2) / 1e6;
    ok(r2.ok && dt2 < 12000, `180 万像素帧数据路径 < 12s（实测 ${dt2.toFixed(0)}ms）`);
    console.log(`  180万像素帧 求解墙钟: ${dt2.toFixed(1)} ms`);
  }

  console.log(`\n== 结果: ${checks - failures}/${checks} 通过 ==`);
  if (failures > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(2); });
