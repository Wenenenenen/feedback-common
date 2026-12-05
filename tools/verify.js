/*
 * Differential verification for app/engine.js against tools/reference.py
 * (independent arbitrary-precision oracle).
 *
 * Run:  node tools/verify.js
 * It (re)generates work/ref/sample-ref.json via the Python oracle, generates
 * edge-case + max-scale scenes under work/cases/, runs the oracle on each,
 * and compares every record / random word / brightness / export shape.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const Engine = require('../app/engine.js');

const ROOT = path.resolve(__dirname, '..');
const WORK = path.join(ROOT, 'work');
const CASES = path.join(WORK, 'cases');
const REF = path.join(WORK, 'ref');
fs.mkdirSync(CASES, { recursive: true });
fs.mkdirSync(REF, { recursive: true });

let failures = 0;
let checks = 0;
function assert(cond, msg) {
  checks++;
  if (!cond) {
    failures++;
    console.error('  ✗ FAIL:', msg);
  }
}
function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function runPythonRef(scenePath, outPath) {
  execFileSync('python3', ['-I', path.join(ROOT, 'tools', 'reference.py'), scenePath, outPath], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return JSON.parse(fs.readFileSync(outPath, 'utf8'));
}

/** Compare one scene: engine output vs Python oracle output. */
function compareScene(scene, label, opts = {}) {
  const scenePath = path.join(CASES, label + '.json');
  const refPath = path.join(CASES, label + '.ref.json');
  fs.writeFileSync(scenePath, JSON.stringify(scene));
  const ref = runPythonRef(scenePath, refPath);

  const t0 = process.hrtime.bigint();
  const res = Engine.computeScene(scene);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;

  assert(res.frames.length === scene.frames.length, label + ': frame count');
  let totalPx = 0;
  for (let f = 0; f < scene.frames.length; f++) {
    const rf = ref.frames[f];
    const ef = res.frames[f];
    const ex = Engine.exportFrame(scene, res, f); // build once per frame
    const N = scene.width * scene.height;
    totalPx += N;
    for (let i = 0; i < N; i++) {
      const rp = rf.pixels[i];
      // export-shaped comparison (this is what the page downloads)
      const ep = ex.pixels[i];
      assert(deepEqual(ep.temporal, rp.temporal),
        `${label} f${f} p${i} temporal mismatch: js=${JSON.stringify(ep.temporal)} py=${JSON.stringify(rp.temporal)}`);
      assert(deepEqual(ep.spatial, rp.spatial),
        `${label} f${f} p${i} spatial mismatch: js=${JSON.stringify(ep.spatial)} py=${JSON.stringify(rp.spatial)}`);
      assert(ep.brightness256 === rp.brightness256,
        `${label} f${f} p${i} bright mismatch js=${ep.brightness256} py=${rp.brightness256}`);
      // stored random words must match exactly (fixed slot consumption)
      for (let k = 0; k < 3; k++) {
        assert(ef.temporal.r[i * 3 + k] === rf.r1[i][k],
          `${label} f${f} p${i} r1[${k}] js=${ef.temporal.r[i*3+k]} py=${rf.r1[i][k]}`);
      }
      for (let k = 0; k < 4; k++) {
        assert(ef.spatial.r[i * 4 + k] === rf.r2[i][k],
          `${label} f${f} p${i} r2[${k}] js=${ef.spatial.r[i*4+k]} py=${rf.r2[i][k]}`);
      }
      // replay trace must reconstruct the stored records
      if (opts.checkReplay !== false && (i % 37 === 0 || opts.checkAllReplay)) {
        const tr = Engine.replayPixel(scene, res, f, i);
        assert(deepEqual(tr.temporalReplay, {
          light: ep.temporal.light, weight: ep.temporal.weight, count: ep.temporal.count, gain: ep.temporal.gain
        }), `${label} f${f} p${i} replay temporal diverged`);
        assert(deepEqual(tr.spatialReplay, {
          light: ep.spatial.light, weight: ep.spatial.weight, count: ep.spatial.count, gain: ep.spatial.gain
        }), `${label} f${f} p${i} replay spatial diverged`);
        assert(tr.rows.length === 7, `${label} f${f} p${i} trace has 7 rows`);
        // Every trace row must be internally consistent with its own slot:
        // deltas equal the candidate w/n, and the exact comparison sides use
        // the POST-add weight of THAT stage's state (catches state mix-ups).
        for (const row of tr.rows) {
          assert(row.weightAfter - row.weightBefore === row.w,
            `${label} f${f} p${i} ${row.stage}#${row.slot} weight delta ${row.weightBefore}->${row.weightAfter} vs w=${row.w}`);
          assert(row.countAfter - row.countBefore === row.n,
            `${label} f${f} p${i} ${row.stage}#${row.slot} count delta vs n=${row.n}`);
          assert(row.cmp !== null, `${label} f${f} p${i} row has comparison block`);
          if (row.cmp) {
            assert(BigInt(row.cmp.lhs) === BigInt(row.r) * BigInt(row.weightAfter),
              `${label} f${f} p${i} ${row.stage}#${row.slot} cmp lhs uses post weight`);
            assert(BigInt(row.cmp.rhs) === BigInt(row.w) * 4294967296n,
              `${label} f${f} p${i} ${row.stage}#${row.slot} cmp rhs = w*2^32`);
            assert(row.cmp.less === (BigInt(row.cmp.lhs) < BigInt(row.cmp.rhs)),
              `${label} f${f} p${i} ${row.stage}#${row.slot} cmp less flag exact`);
          }
        }
      }
    }
  }
  console.log(`  ✓ ${label}: ${scene.frames.length}f x ${scene.width}x${scene.height} = ${totalPx}px, engine ${ms.toFixed(1)}ms`);
  return { res, ms };
}

// ---------- Deterministic pseudo-random for case generation ----------
function makeRng(seed) {
  let s = seed >>> 0;
  return function () {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function ri(rnd, n) { return Math.floor(rnd() * n); }

function genScene({ W, H, frames, seed, edge = false, rngSeed = 1 }) {
  const rnd = makeRng(rngSeed);
  const N = W * H;
  const surfacePalette = edge ? [0, 7, 9, 65535] : [7, 9, 3, 11];
  const frameArr = [];
  for (let f = 0; f < frames; f++) {
    const fp = [];
    for (let i = 0; i < N; i++) {
      const x = i % W;
      let surface;
      if (edge) surface = surfacePalette[ri(rnd, surfacePalette.length)];
      else surface = (x < W / 2 ? surfacePalette[0] : surfacePalette[1]);
      if (rnd() < 0.15) surface = surfacePalette[ri(rnd, surfacePalette.length)];
      let prev = -1;
      if (f > 0) {
        const r = rnd();
        if (r < 0.1) prev = -1;
        else if (r < 0.5) prev = i;                 // same index (camera move)
        else prev = ri(rnd, N);                     // arbitrary mapping
      }
      const local = [ri(rnd, 8), ri(rnd, 8)];
      const score = [];
      for (let k = 0; k < 8; k++) {
        if (edge && rnd() < 0.2) score.push(0);
        else score.push(ri(rnd, 256));
      }
      let visible;
      if (edge) visible = [0, 1, 255, 1 << ri(rnd, 8), ri(rnd, 256)][ri(rnd, 5)];
      else visible = rnd() < 0.85 ? 255 : ri(rnd, 256);
      fp.push({ surface, prev, local, score, visible });
    }
    frameArr.push(fp);
  }
  return { width: W, height: H, seed: seed >>> 0, frames: frameArr };
}

// ---------- 1. Provided sample ----------
console.log('[1] provided sample vs Python oracle');
// app/sample-scene.js is generated from samples/light-reuse-cases.zip and is
// itself a CommonJS module, so the suite needs no extracted working copy.
const extractedScene = require('../app/sample-scene.js');
compareScene(extractedScene, 'sample', { checkAllReplay: true });

// ---------- 2. Edge / randomized batteries ----------
console.log('[2] edge and randomized scenes');
const edgeCases = [
  genScene({ W: 1, H: 1, frames: 1, seed: 0, edge: true, rngSeed: 11 }),
  genScene({ W: 1, H: 1, frames: 4, seed: 0xffffffff, edge: true, rngSeed: 22 }),
  genScene({ W: 2, H: 2, frames: 3, seed: 1, edge: true, rngSeed: 33 }),
  genScene({ W: 5, H: 3, frames: 5, seed: 1729, edge: true, rngSeed: 44 }),
  genScene({ W: 7, H: 4, frames: 2, seed: 42, edge: false, rngSeed: 55 }),
  genScene({ W: 13, H: 11, frames: 3, seed: 2 ** 31, edge: true, rngSeed: 66 }),
  genScene({ W: 32, H: 16, frames: 6, seed: 987654321, edge: true, rngSeed: 77 })
];
edgeCases.forEach((s, idx) => compareScene(s, `edge-${idx}`, { checkAllReplay: idx < 2 }));

// ---------- 3. Exact equality / zero-weight unit checks ----------
console.log('[3] exact integer comparison edge cases');
{
  // Crafted equality: r * W == w * 2^32 -> strict < must be false -> keep light.
  const U32 = 4294967296;
  const st = { light: -1, weight: U32, count: 1 };
  const r = 1, w = 1;
  const out = Engine.applySlot(st, 3, 1, w, r);
  assert(out.won === false && st.light === -1 && st.weight === U32 + 1,
    'equality r*W = w*2^32 must keep original sample (strict <)');
  // Just-above equality must not win either.
  const st2 = { light: -1, weight: U32 + 1, count: 1 };
  const out2 = Engine.applySlot(st2, 3, 1, 1, 1);
  // r*W = 2^32+1 ; w*2^32 = 2^32 -> false
  assert(out2.won === false, 'r*W slightly above RHS must not win');
  const st3 = { light: -1, weight: 1, count: 1 };
  const out3 = Engine.applySlot(st3, 3, 1, 1, 1);
  // r*W = 1 < 2^32 -> win
  assert(out3.won === true && st3.light === 3, 'r*W far below RHS must select candidate');
  // w = 0 never changes light but still adds count (+0 weight)
  const st4 = { light: 2, weight: 100, count: 5 };
  const out4 = Engine.applySlot(st4, 7, 8, 0, 12345);
  assert(st4.light === 2 && st4.count === 13 && st4.weight === 100 && out4.won === false,
    'zero-weight candidate keeps light yet still adds n to count');
  // LCG first step from seed 1729 matches the hand-verified word.
  assert(Engine.lcgStep(1729) === 3891867948, 'LCG first word from seed 1729');
}

// ---------- 4. Max-scale performance: cumulative 240,000 pixels ----------
console.log('[4] max-scale performance (cumulative 240000 px, 8 lights)');
{
  // 4 frames x 60000 px (300 x 200) = 240000 cumulative.
  const big = genScene({ W: 300, H: 200, frames: 4, seed: 20261206, edge: false, rngSeed: 99 });
  const t0 = process.hrtime.bigint();
  const bigRes = Engine.computeScene(big);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const slots = Engine.totalSlots(big);
  console.log(`  max scene: 240000 px, ${slots} slots, engine compute ${ms.toFixed(0)} ms`);
  assert(ms < 8000, `full recompute ${ms.toFixed(0)}ms must be < 8000ms`);
  // Last frame must be fully queryable and exportable.
  const lastExport = Engine.exportFrame(big, bigRes, 3);
  assert(lastExport.pixels.length === 60000, 'last frame export has 60000 pixels');
  const json = JSON.stringify(lastExport);
  assert(json.length > 1_000_000, 'last frame export serializes');
  // Spot-compare the big scene against the oracle too (correctness at scale).
  compareScene(big, 'maxscale');
  // A second timed run after warmup.
  const t1 = process.hrtime.bigint();
  Engine.computeScene(big);
  const ms2 = Number(process.hrtime.bigint() - t1) / 1e6;
  console.log(`  warm recompute: ${ms2.toFixed(0)} ms`);
  assert(ms2 < 8000, `warm recompute ${ms2.toFixed(0)}ms < 8000ms`);
}

// ---------- 5. Seed sensitivity / determinism ----------
console.log('[5] determinism and seed changes');
{
  const s = genScene({ W: 4, H: 2, frames: 3, seed: 123, edge: true, rngSeed: 7 });
  const a = Engine.computeScene(s);
  const b = Engine.computeScene(s);
  assert(deepEqual(Engine.exportFrame(s, a, 2), Engine.exportFrame(s, b, 2)), 'same seed -> identical result');
  const s2 = { ...s, seed: 124 };
  const c = Engine.computeScene(s2);
  let diff = false;
  for (let i = 0; i < 8; i++) {
    if (a.frames[2].spatial.light[i] !== c.frames[2].spatial.light[i] ||
        a.frames[2].spatial.weight[i] !== c.frames[2].spatial.weight[i]) diff = true;
  }
  assert(diff, 'changing seed changes results');
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' FAILURES'} (${checks} assertions)`);
process.exit(failures === 0 ? 0 : 1);
