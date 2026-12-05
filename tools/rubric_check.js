/*
 * Rubric check: encode the exact acceptance scenarios from the task's QA
 * generation log (feedback-pipeline qa-gen log, task light-reservoir-reuse)
 * and assert every stated expected value against app/engine.js.
 *
 * Each hand-built scene is also run through tools/reference.py (independent
 * arbitrary-precision oracle) and the full export is compared.
 *
 * Run: node tools/rubric_check.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const Engine = require('../app/engine.js');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'work', 'rubric');
fs.mkdirSync(OUT, { recursive: true });

let failures = 0;
let passed = 0;
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    passed++;
    console.log('  ✓', msg, '=>', JSON.stringify(actual));
  } else {
    failures++;
    console.error('  ✗', msg, '\n      expected', JSON.stringify(expected), '\n      actual  ', JSON.stringify(actual));
  }
}
function truthy(cond, msg) {
  if (cond) { passed++; console.log('  ✓', msg); }
  else { failures++; console.error('  ✗', msg); }
}

function runOracleAndCompare(scene, label) {
  const sp = path.join(OUT, label + '.json');
  const rp = path.join(OUT, label + '.ref.json');
  fs.writeFileSync(sp, JSON.stringify(scene));
  execFileSync('python3', ['-I', path.join(ROOT, 'tools', 'reference.py'), sp, rp], { stdio: 'ignore' });
  const ref = JSON.parse(fs.readFileSync(rp, 'utf8'));
  const res = Engine.computeScene(scene);
  scene.frames.forEach((_, f) => {
    const got = Engine.exportFrame(scene, res, f).pixels;
    eq(got, ref.frames[f].pixels, `[${label}] frame${f} export == Python oracle`);
  });
  return res;
}

function px(o) {
  return Object.assign({ surface: 7, prev: -1, local: [0, 0], score: [1, 0, 0, 0, 0, 0, 0, 0], visible: 255 }, o);
}

console.log('R2: 3x1 two frames — same-surface counts/caps and weights');
{
  const scene = {
    width: 3, height: 1, seed: 1729,
    frames: [
      [px({ surface: 7, prev: -1, local: [0, 0], score: [1, 1, 1, 1, 1, 1, 1, 1] }),
       px({ surface: 7, prev: -1, local: [0, 0], score: [1, 1, 1, 1, 1, 1, 1, 1] }),
       px({ surface: 7, prev: -1, local: [0, 0], score: [1, 1, 1, 1, 1, 1, 1, 1] })],
      [px({ surface: 7, prev: 1, local: [0, 0], score: [1, 1, 1, 1, 1, 1, 1, 1] }),
       px({ surface: 8, prev: 2, local: [0, 0], score: [1, 1, 1, 1, 1, 1, 1, 1] }),
       px({ surface: 7, prev: 0, local: [0, 0], score: [1, 1, 1, 1, 1, 1, 1, 1] })]
    ]
  };
  const res = runOracleAndCompare(scene, 'r2-surface-cap');
  const f0 = res.frames[0], f1 = res.frames[1];
  eq([0, 1, 2].map(i => f0.temporal.count[i]), [2, 2, 2], 'f0 temporal counts all 2');
  eq([0, 1, 2].map(i => f0.spatial.count[i]), [4, 6, 4], 'f0 spatial counts [4,6,4]');
  for (const stage of ['temporal', 'spatial']) {
    eq([0, 1, 2].map(i => f1[stage].count[i]), [8, 2, 6], `f1 ${stage} counts [8,2,6]`);
    eq([0, 1, 2].map(i => f1[stage].weight[i]), [2048, 512, 1536], `f1 ${stage} weights [2048,512,1536]`);
    eq([0, 1, 2].map(i => f1[stage].light[i]), [0, 0, 0], `f1 ${stage} all light 0`);
  }
}

console.log('R3: 3x1 three frames — cap, normalized gain 128 then 102, brightness 5712');
{
  const sA = [1, 0, 0, 0, 0, 0, 0, 0];
  const scene = {
    width: 3, height: 1, seed: 1729,
    frames: [
      [px({ surface: 7, prev: -1, local: [0, 1], score: sA }),
       px({ surface: 7, prev: -1, local: [0, 1], score: sA }),
       px({ surface: 7, prev: -1, local: [0, 1], score: sA })],
      [px({ surface: 7, prev: 0, local: [0, 1], score: sA }),
       px({ surface: 7, prev: 1, local: [0, 1], score: sA }),
       px({ surface: 7, prev: 2, local: [0, 1], score: sA })],
      [px({ surface: 8, prev: 0, local: [1, 1], score: [7, 0, 0, 0, 0, 0, 0, 0], visible: 1 }),
       px({ surface: 7, prev: 1, local: [1, 1], score: [7, 0, 0, 0, 0, 0, 0, 0], visible: 1 }),
       px({ surface: 9, prev: 2, local: [1, 1], score: [7, 0, 0, 0, 0, 0, 0, 0], visible: 1 })]
    ]
  };
  const res = runOracleAndCompare(scene, 'r3-gain-chain');
  const f1mid = res.frames[1].spatial;
  eq({ light: f1mid.light[1], count: f1mid.count[1], weight: f1mid.weight[1], gain: f1mid.gain[1] },
    { light: 0, count: 20, weight: 2560, gain: 128 }, 'f1 middle spatial final record (light0,C20,W2560,gain128)');
  const f2midT = res.frames[2].temporal, f2midS = res.frames[2].spatial;
  eq({ light: f2midT.light[1], count: f2midT.count[1], weight: f2midT.weight[1], gain: f2midT.gain[1] },
    { light: 0, count: 10, weight: 7168, gain: 102 }, 'f2 middle temporal (light0,C10,W7168,gain102)');
  eq({ light: f2midS.light[1], count: f2midS.count[1], weight: f2midS.weight[1], gain: f2midS.gain[1] },
    { light: 0, count: 10, weight: 7168, gain: 102 }, 'f2 middle spatial (light0,C10,W7168,gain102)');
  eq(res.frames[2].bright[1], 5712, 'f2 middle brightness256 = 8*102*7 = 5712');
}

console.log('R4: 1x1 two frames — zero-score local lights still count; reuse adds 2');
{
  const scene = {
    width: 1, height: 1, seed: 7,
    frames: [
      [px({ surface: 7, prev: -1, local: [1, 1], score: [0, 4, 0, 0, 0, 0, 0, 0], visible: 255 })],
      [px({ surface: 7, prev: 0, local: [2, 2], score: [0, 0, 5, 0, 0, 0, 0, 0], visible: 4 })]
    ]
  };
  const res = runOracleAndCompare(scene, 'r4-zero-count');
  const t = res.frames[1].temporal, s = res.frames[1].spatial;
  eq({ light: t.light[0], count: t.count[0], weight: t.weight[0], gain: t.gain[0] },
    { light: 2, count: 4, weight: 2560, gain: 128 }, 'f1 temporal selects light2, C4 W2560 gain128');
  eq({ light: s.light[0], count: s.count[0], weight: s.weight[0], gain: s.gain[0] },
    { light: 2, count: 4, weight: 2560, gain: 128 }, 'f1 spatial same');
  eq(res.frames[1].bright[0], 5120, 'f1 brightness256 = 8*128*5 = 5120');
}

console.log('R5: 2x1 single frame — equality word at seed 1321480993; seed+1 flips');
function r5Scene(seed) {
  return {
    width: 2, height: 1, seed,
    frames: [[
      px({ surface: 7, prev: -1, local: [0, 1], score: [0, 0, 0, 0, 0, 0, 0, 0], visible: 0 }),
      px({ surface: 8, prev: -1, local: [1, 2], score: [0, 3, 3, 0, 0, 0, 0, 0], visible: 4 })
    ]]
  };
}
{
  const scene993 = r5Scene(1321480993);
  const res993 = runOracleAndCompare(scene993, 'r5-equality-993');
  const rWords = res993.frames[0].temporal.r;
  eq(rWords[4], 2147483648, 'global 5th random word (p1 slot1) is exactly 2^31');
  const t = res993.frames[0].temporal, s = res993.frames[0].spatial;
  eq({ light: t.light[1], count: t.count[1], weight: t.weight[1] },
    { light: 1, count: 2, weight: 1536 }, 'seed993 right pixel temporal keeps light1 at equality');
  eq({ light: s.light[1], count: s.count[1], weight: s.weight[1] },
    { light: 1, count: 2, weight: 1536 }, 'seed993 right pixel spatial keeps light1');
  eq(res993.frames[0].bright[1], 0, 'seed993 light1 not visible (only bit2) -> brightness 0');

  const scene994 = r5Scene(1321480994);
  const res994 = runOracleAndCompare(scene994, 'r5-seed-994');
  const t2 = res994.frames[0].temporal, s2 = res994.frames[0].spatial;
  eq({ light: t2.light[1], count: t2.count[1], weight: t2.weight[1] },
    { light: 2, count: 2, weight: 1536 }, 'seed994 right pixel temporal selects light2');
  eq({ light: s2.light[1], count: s2.count[1], weight: s2.weight[1] },
    { light: 2, count: 2, weight: 1536 }, 'seed994 right pixel spatial selects light2');
  eq(res994.frames[0].bright[1], 6144, 'seed994 brightness256 = 8*256*3 = 6144');
}

console.log('R6: 1x1 two frames — occlusion zeroes brightness but sample reused next frame');
{
  const scene = {
    width: 1, height: 1, seed: 2026,
    frames: [
      [px({ surface: 7, prev: -1, local: [1, 1], score: [0, 4, 0, 0, 0, 0, 0, 0], visible: 0 })],
      [px({ surface: 7, prev: 0, local: [2, 2], score: [0, 6, 0, 0, 0, 0, 0, 0], visible: 2 })]
    ]
  };
  const res = runOracleAndCompare(scene, 'r6-occlusion-reuse');
  const f0s = res.frames[0].spatial;
  eq({ light: f0s.light[0], gain: f0s.gain[0] }, { light: 1, gain: 256 }, 'f0 selects occluded light1 with gain256');
  eq(res.frames[0].bright[0], 0, 'f0 occluded -> brightness256 0 (record kept)');
  const t1 = res.frames[1].temporal, s1 = res.frames[1].spatial;
  eq({ light: t1.light[0], count: t1.count[0], weight: t1.weight[0], gain: t1.gain[0] },
    { light: 1, count: 4, weight: 3072, gain: 128 }, 'f1 temporal borrows f0 light1: C4 W3072 gain128');
  eq({ light: s1.light[0], count: s1.count[0], weight: s1.weight[0], gain: s1.gain[0] },
    { light: 1, count: 4, weight: 3072, gain: 128 }, 'f1 spatial same');
  eq(res.frames[1].bright[0], 6144, 'f1 visible light1 p6 -> 8*128*6 = 6144');
}

console.log('R7: frame jump/export stability and envelope');
{
  const sample = require('../app/sample-scene.js');
  const res = Engine.computeScene(sample);
  const e0a = JSON.stringify(Engine.exportFrame(sample, res, 0));
  const e2a = JSON.stringify(Engine.exportFrame(sample, res, 2));
  // Simulate navigating 0 -> 2 -> 0 -> 2 (pure exports must be identical).
  JSON.parse(e0a); JSON.parse(e2a);
  const e2b = JSON.stringify(Engine.exportFrame(sample, res, 2));
  const e0b = JSON.stringify(Engine.exportFrame(sample, res, 0));
  eq(e2b, e2a, 'repeated export of last frame identical after jump back/forth');
  eq(e0b, e0a, 'repeated export of first frame identical');
  const ex0 = Engine.exportFrame(sample, res, 0);
  eq([ex0.frame, ex0.width, ex0.height, ex0.pixels.length], [0, 4, 2, 8], 'first-frame export envelope frame=0');
  const ex2 = Engine.exportFrame(sample, res, 2);
  eq(ex2.frame, 2, 'last-frame export envelope frame=2');
  // Pixel order is input order and records carry the four spec fields.
  const p0 = ex0.pixels[0];
  truthy(p0.temporal && ['light', 'weight', 'count', 'gain'].every(k => k in p0.temporal),
    'each temporal record has light/weight/count/gain');
  truthy(p0.spatial && ['light', 'weight', 'count', 'gain'].every(k => k in p0.spatial),
    'each spatial record has light/weight/count/gain');
  truthy(Number.isInteger(p0.brightness256), 'brightness256 is an integer');
}

console.log('R8: full-scale 240000 cumulative pixel recompute budget (<8s in Node)');
{
  const W = 300, H = 200, N = W * H;
  let s = 424242 >>> 0;
  const rnd = () => { s = (Math.imul(1664525, s) + 1013904223) >>> 0; return s / 4294967296; };
  const ri = n => Math.floor(rnd() * n);
  const frames = [];
  for (let f = 0; f < 4; f++) {
    const fp = [];
    for (let i = 0; i < N; i++) {
      fp.push({
        surface: (i % W) < W / 2 ? 7 : 9,
        prev: f === 0 ? -1 : (rnd() < 0.1 ? -1 : i),
        local: [ri(8), ri(8)],
        score: Array.from({ length: 8 }, () => ri(256)),
        visible: 255
      });
    }
    frames.push(fp);
  }
  const big = { width: W, height: H, seed: 999, frames };
  const t0 = process.hrtime.bigint();
  const res = Engine.computeScene(big);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  truthy(ms < 8000, `240k-pixel engine compute ${ms.toFixed(0)}ms < 8000ms`);
  eq(Engine.exportFrame(big, res, 3).pixels.length, 60000, 'last frame exportable with 60000 pixels');
}

console.log('R9: exact per-slot trace audit for shipped sample f0 p0 (hand-computed)');
{
  const sample = require('../app/sample-scene.js');
  const res = Engine.computeScene(sample);
  const tr = Engine.replayPixel(sample, res, 0, 0);
  const expect = [
    // stage, slot, r, n, w, Wbefore, Wafter, Cbefore, Cafter, lightAfter, less
    ['temporal', 0, 3891867948, 1, 512, 0, 512, 0, 1, 0, true],
    ['temporal', 1, 452590235, 1, 1280, 512, 1792, 1, 2, 1, true],
    ['temporal', 2, 2921164606, 0, 0, 1792, 1792, 2, 2, 1, false],
    ['spatial', 0, 4265234340, 0, 0, 1792, 1792, 2, 2, 1, false],   // left OOB
    ['spatial', 1, 673470131, 2, 3200, 1792, 4992, 2, 4, 1, true], // right neighbour
    ['spatial', 2, 944614518, 0, 0, 4992, 4992, 4, 4, 1, false],   // up OOB
    ['spatial', 3, 3801987421, 2, 2560, 4992, 7552, 4, 6, 1, false] // down neighbour (loses)
  ];
  eq(tr.rows.length, 7, 'trace has 7 rows');
  expect.forEach((e, idx) => {
    const row = tr.rows[idx];
    const [stage, slot, r, n, w, wb, wa, cb, ca, light, less] = e;
    eq([row.stage, row.slot, row.r, row.n, row.w, row.weightBefore, row.weightAfter,
        row.countBefore, row.countAfter, row.lightAfter, row.cmp.less],
      [stage, slot, r, n, w, wb, wa, cb, ca, light, less],
      `row#${idx} ${stage}#${slot} exact transition`);
    eq(row.cmp.lhs, (BigInt(r) * BigInt(wa)).toString(), `row#${idx} cmp lhs exact`);
    eq(row.cmp.rhs, (BigInt(w) * 4294967296n).toString(), `row#${idx} cmp rhs exact`);
  });
}

console.log(`\n${failures === 0 ? 'RUBRIC ALL PASSED' : failures + ' RUBRIC FAILURES'} (${passed} assertions)`);
process.exit(failures === 0 ? 0 : 1);
