#!/usr/bin/env node
'use strict';
/*
 * crosscheck.js — 用 tests/reference_oracle.py（独立纯标准库参考实现）的输出
 * 对拍 assets/engine.js 的完整结果。运行：node tests/crosscheck.js
 *
 * 会自动以 python3 -I 运行 oracle（compact 模式），随后逐帧比较：
 * 顶层字段、maskers、smr、alloc_level、bits_*、min_mnr、P、LTg、分配轮次。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const MBA = require('../assets/engine.js');

const ROOT = path.join(__dirname, '..');
const WAV = path.join(ROOT, 'samples', 'tone_noise_sample.wav');
const PARAMS = path.join(ROOT, 'samples', 'params.json');
const OUT_DIR = path.join(ROOT, 'tests', 'e2e-out');
fs.mkdirSync(OUT_DIR, { recursive: true });
const ORACLE_JSON = path.join(OUT_DIR, 'oracle-compact.json');

const TOL_DB = 2e-6;      // dB 类数值容差（两套 FFT 浮点顺序差异 ~1e-10）
const TOL_GENERIC = 1e-7;

let failures = 0;
function fail(msg) { failures++; console.error('  ✗ ' + msg); }
function pass(msg) { console.log('  ✓ ' + msg); }
function approx(a, b, tol) { return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol; }

function cmpNum(label, a, b, tol, ctx) {
  if (!approx(a, b, tol)) {
    fail(`${label} ${ctx || ''}: js=${a} py=${b} diff=${a - b}`);
  }
}
function cmpArr(label, ja, pa, tol, ctx) {
  if (!Array.isArray(ja) || !Array.isArray(pa) || ja.length !== pa.length) {
    fail(`${label} 长度不一致 ${ctx || ''}: js=${ja && ja.length} py=${pa && pa.length}`);
    return;
  }
  let worst = 0, worstAt = -1;
  for (let i = 0; i < ja.length; i++) {
    const d = Math.abs(ja[i] - pa[i]);
    if (d > worst) { worst = d; worstAt = i; }
    if (d > tol) fail(`${label}[${i}] ${ctx || ''}: js=${ja[i]} py=${pa[i]} diff=${ja[i] - pa[i]}`);
  }
  if (worst <= tol) console.log(`  ✓ ${label} (${ja.length} 项, 最大偏差 ${worst.toExponential(2)} @${worstAt})`);
}

function main() {
  console.log('1) 运行 Python 参考 oracle（compact）…');
  const py = process.env.PYTHON || 'python3';
  execFileSync(py, ['-I', path.join(ROOT, 'tests', 'reference_oracle.py'), WAV, PARAMS, ORACLE_JSON, 'compact'], {
    stdio: 'inherit',
  });
  const oracle = JSON.parse(fs.readFileSync(ORACLE_JSON, 'utf8'));
  const params = JSON.parse(fs.readFileSync(PARAMS, 'utf8'));

  console.log('2) Node 引擎解码 + 整轨分析…');
  const wavBuf = fs.readFileSync(WAV);
  const decoded = MBA.decodeWav(wavBuf);
  if (decoded.sampleRate !== 48000 || decoded.sampleCount !== 96000) {
    fail(`解码结果异常: rate=${decoded.sampleRate} count=${decoded.sampleCount}`);
  } else pass(`WAV 解码 ${decoded.sampleRate}Hz / ${decoded.sampleCount} samples / ${decoded.durationSec}s`);

  const tStart = process.hrtime.bigint();
  const track = MBA.analyzeTrack(decoded.samples, params, { sampleRate: 48000, budget: params.default_frame_bit_budget });
  const ms = Number(process.hrtime.bigint() - tStart) / 1e6;
  console.log(`   JS 整轨分析耗时 ${ms.toFixed(1)} ms（引擎自报 ${track.analyzeMs.toFixed(1)} ms），帧数 ${track.frameCount}`);
  if (ms > 3000) fail(`整轨分析 ${ms.toFixed(0)}ms 超过 3s 预算`); else pass('整轨分析 < 3s');

  const exp = MBA.buildExport(track);
  const oExp = oracle.export;
  const oFrames = oracle.debug.frames;

  console.log('3) 顶层字段…');
  if (exp.sample_rate !== oExp.sample_rate) fail(`sample_rate js=${exp.sample_rate} py=${oExp.sample_rate}`);
  else pass(`sample_rate=${exp.sample_rate}`);
  if (exp.frame_count !== oExp.frame_count) fail(`frame_count js=${exp.frame_count} py=${oExp.frame_count}`);
  else pass(`frame_count=${exp.frame_count}`);
  if (exp.frame_bit_budget !== oExp.frame_bit_budget) fail(`budget js=${exp.frame_bit_budget} py=${oExp.frame_bit_budget}`);
  else pass(`frame_bit_budget=${exp.frame_bit_budget}`);
  if (exp.frames.length !== oExp.frames.length) { fail('帧数不一致'); return finish(); }

  console.log('4) 逐帧导出结构对拍…');
  let maskerMismatch = 0;
  for (let m = 0; m < exp.frames.length; m++) {
    const jf = exp.frames[m], pf = oExp.frames[m], dbg = oFrames[m];
    const ctx = `frame ${m}`;
    if (jf.frame_index !== pf.frame_index) fail(`${ctx} frame_index`);
    if (jf.alloc_level.length !== 32 || pf.alloc_level.length !== 32) fail(`${ctx} alloc_level 长度`);
    else for (let sb = 0; sb < 32; sb++) {
      if (jf.alloc_level[sb] !== pf.alloc_level[sb]) {
        fail(`${ctx} alloc_level[sb=${sb}] js=${jf.alloc_level[sb]} py=${pf.alloc_level[sb]}`);
        break;
      }
    }
    if (jf.bits_used !== pf.bits_used) fail(`${ctx} bits_used js=${jf.bits_used} py=${pf.bits_used}`);
    if (jf.bits_remaining !== pf.bits_remaining) fail(`${ctx} bits_remaining js=${jf.bits_remaining} py=${pf.bits_remaining}`);
    cmpArr(`${ctx} smr`, jf.smr, pf.smr, TOL_DB, ctx);
    cmpNum(`${ctx} min_mnr`, jf.min_mnr, pf.min_mnr, TOL_DB, ctx);

    // maskers：顺序与字段必须一致，数值容差
    if (jf.maskers.length !== pf.maskers.length) {
      maskerMismatch++;
      fail(`${ctx} masker 数量 js=${jf.maskers.length} py=${pf.maskers.length}`);
      continue;
    }
    for (let q = 0; q < jf.maskers.length; q++) {
      const jm = jf.maskers[q], pm = pf.maskers[q];
      if (jm.index !== pm.index || jm.type !== pm.type) {
        maskerMismatch++;
        fail(`${ctx} masker[${q}] 标识不一致 js=${jm.index}/${jm.type} py=${pm.index}/${pm.type}`);
      }
      if (!approx(jm.spl, pm.spl, TOL_DB)) {
        maskerMismatch++;
        fail(`${ctx} masker[${q}] ${jm.type}@${jm.index} spl js=${jm.spl.toFixed(6)} py=${pm.spl.toFixed(6)}`);
      }
    }
    // 内部 P / LTg 细粒度对拍（抽查全部帧但只在失败时打印）
    const jP = Array.from(track.frames[m].P);
    const jL = Array.from(track.frames[m].LTg);
    for (let k = 1; k <= 255; k++) {
      if (!approx(jP[k], dbg.P[k], TOL_DB)) { fail(`${ctx} P[${k}] js=${jP[k]} py=${dbg.P[k]}`); break; }
    }
    for (let k = 1; k <= 255; k++) {
      if (!approx(jL[k], dbg.LTg[k], TOL_DB)) { fail(`${ctx} LTg[${k}] js=${jL[k]} py=${dbg.LTg[k]}`); break; }
    }
    // 分配轮次对拍
    const jt = track.frames[m].trace, pt = dbg.alloc.trace;
    if (jt.length !== pt.length) {
      fail(`${ctx} trace 轮数 js=${jt.length} py=${pt.length}`);
    } else {
      for (let r = 0; r < jt.length; r++) {
        const a = jt[r], b = pt[r];
        if (a.sb !== b.sb || a.from_level !== b.from_level || a.to_level !== b.to_level || a.cost !== b.cost) {
          fail(`${ctx} trace[r${r}] js=${JSON.stringify({ sb: a.sb, f: a.from_level, t: a.to_level, c: a.cost })} py=${JSON.stringify({ sb: b.sb, f: b.from_level, t: b.to_level, c: b.cost })}`);
          break;
        }
        if (!approx(a.mnr_before, b.mnr_before, TOL_DB)) { fail(`${ctx} trace[r${r}] mnr`); break; }
      }
    }
  }
  if (maskerMismatch === 0) pass('全部 375 帧 masker 序列（index/type/顺序/spl）一致');
  pass(`逐帧 P/LTg/SMR/trace 对拍完成（容差 ${TOL_DB} dB）`);

  console.log('5) 开关源重算路径对拍（禁用 frame 0 的 tonal@11）…');
  const track2 = MBA.analyzeTrack(decoded.samples, params, { sampleRate: 48000, budget: 1024 });
  MBA.setSourceEnabled(track2, 0, 'tonal@11', false);
  // 用 Python 参考实现算同一禁用场景（写一个小驱动调用 oracle 模块）
  const driver = path.join(OUT_DIR, 'oracle_disabled_runner.py');
  fs.writeFileSync(driver, `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'tests'))})
import reference_oracle as ro
params = json.load(open(${JSON.stringify(PARAMS)}, encoding='utf-8'))
rate, samples = ro.read_wav(${JSON.stringify(WAV)})
params['sample_rate'] = rate
export, debug = ro.analyze_track(samples, params, budget=1024,
                                 disabled_by_frame={0: ['tonal@11']}, with_curves=False)
json.dump({'export': export, 'debug': debug}, open(${JSON.stringify(ORACLE_JSON.replace('oracle-compact', 'oracle-disabled'))}, 'w', encoding='utf-8'), ensure_ascii=False)
print('disabled oracle ok')
`);
  execFileSync(py, ['-I', driver], { stdio: 'inherit' });
  const od = JSON.parse(fs.readFileSync(ORACLE_JSON.replace('oracle-compact', 'oracle-disabled'), 'utf8'));
  const jf0 = MBA.buildExport(track2).frames[0];
  const pf0 = od.export.frames[0];
  if (jf0.maskers.length !== pf0.maskers.length) fail(`禁用后 masker 数 js=${jf0.maskers.length} py=${pf0.maskers.length}`);
  else {
    let ok = true;
    for (let q = 0; q < jf0.maskers.length; q++) {
      const a = jf0.maskers[q], b = pf0.maskers[q];
      if (a.index !== b.index || a.type !== b.type || !approx(a.spl, b.spl, TOL_DB)) { ok = false; fail(`禁用帧 masker[${q}] js=${JSON.stringify(a)} py=${JSON.stringify(b)}`); }
    }
    if (ok) pass(`禁用 tonal@11 后 frame0 的 ${jf0.maskers.length} 个 masker 与 oracle 一致`);
    if (JSON.stringify(jf0.alloc_level) !== JSON.stringify(pf0.alloc_level)) {
      fail(`禁用后 alloc_level js=${jf0.alloc_level} py=${pf0.alloc_level}`);
    } else pass(`禁用后 alloc_level 一致: ${jf0.alloc_level.join(',')}`);
  }

  console.log('6) 预算重分配对拍（budget=512）…');
  MBA.reallocateAll(track2, 512);
  // oracle 同预算全量
  const driver512 = path.join(OUT_DIR, 'oracle_b512_runner.py');
  fs.writeFileSync(driver512, `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'tests'))})
import reference_oracle as ro
params = json.load(open(${JSON.stringify(PARAMS)}, encoding='utf-8'))
rate, samples = ro.read_wav(${JSON.stringify(WAV)})
params['sample_rate'] = rate
export, debug = ro.analyze_track(samples, params, budget=512, with_curves=False)
json.dump(export, open(${JSON.stringify(ORACLE_JSON.replace('oracle-compact', 'oracle-b512'))}, 'w', encoding='utf-8'), ensure_ascii=False)
print('b512 oracle ok')
`);
  execFileSync(py, ['-I', driver512], { stdio: 'inherit' });
  const ob512 = JSON.parse(fs.readFileSync(ORACLE_JSON.replace('oracle-compact', 'oracle-b512'), 'utf8'));
  const track3 = MBA.analyzeTrack(decoded.samples, params, { sampleRate: 48000, budget: 1024 });
  MBA.reallocateAll(track3, 512);
  const ex3 = MBA.buildExport(track3);
  let budgetMismatch = 0;
  for (let m = 0; m < ex3.frames.length; m++) {
    const a = ex3.frames[m], b = ob512.frames[m];
    if (JSON.stringify(a.alloc_level) !== JSON.stringify(b.alloc_level) || a.bits_used !== b.bits_used || a.bits_remaining !== b.bits_remaining) {
      budgetMismatch++;
      if (budgetMismatch <= 3) fail(`budget512 frame ${m}: js levels=${a.alloc_level} used=${a.bits_used} rem=${a.bits_remaining} | py levels=${b.alloc_level} used=${b.bits_used} rem=${b.bits_remaining}`);
    }
  }
  if (budgetMismatch === 0) pass(`budget=512 全部 ${ex3.frames.length} 帧分配/用量/余量一致`);
  else fail(`budget=512 有 ${budgetMismatch} 帧不一致`);

  finish();

  function finish() {
    if (failures > 0) { console.error(`\n对拍失败：${failures} 处不一致`); process.exit(1); }
    console.log('\n✅ crosscheck 全部通过：JS 引擎与 Python 参考实现数值一致');
  }
}
main();
