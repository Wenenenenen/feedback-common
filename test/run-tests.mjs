#!/usr/bin/env node
/*
 * run-tests.mjs — dependency-free Node test suite for the dropout repair core.
 *
 *   node test/run-tests.mjs
 *
 * Covers:
 *  1. sample case vs independent Python/numpy dense oracle fixture (1e-4 spec)
 *  2. banded Cholesky vs an independent dense Gaussian reference on many
 *     randomized masks/models (nested / separated-within-order / boundary /
 *     tail / p=12 / zero-missing)
 *  3. objective identity vs direct residual recomputation
 *  4. JSON/WAV/ZIP validation with precise field paths
 *  5. CLI end-to-end + exported WAV known-sample identity
 *  6. full-scale budget: 60 s / 48 kHz stereo / p=12 / 100 000 missing <= 8 s
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const Wav = require(path.join(ROOT, "js", "wav.js"));
const Solver = require(path.join(ROOT, "js", "solver.js"));
const Zip = require(path.join(ROOT, "js", "zip.js"));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log("  ✓ " + name); }
  catch (e) { failed++; failures.push([name, e]); console.log("  ✗ " + name + "\n    " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join("\n    ") : e)); }
}
function approx(a, b, tol) { return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b)); }

/* ---------------- independent dense reference (literal spec) ---------------- */

function denseReference({ pcm, N, regions, a, w, lambda }) {
  const miss = new Uint8Array(N * 2);
  regions.forEach((ivs, c) => { for (const [s, e] of ivs) for (let f = s; f < e; f++) miss[2 * f + c] = 1; });

  const vidx = new Int32Array(N * 2).fill(-1);
  const vars = [];
  for (let f = 0; f < N; f++) for (let c = 0; c < 2; c++) {
    if (miss[2 * f + c]) { vidx[2 * f + c] = vars.length; vars.push([f, c]); }
  }
  const M = vars.length, p = a.length;
  const H = new Float64Array(M * M), b = new Float64Array(M);
  const xk = new Float64Array(N * 2);
  for (let i = 0; i < N * 2; i++) if (!miss[i]) xk[i] = pcm[i];

  const coeff = (n, f, cout, cin) => {
    if (f === n) return cout === cin ? 1 : 0;
    for (let k = 1; k <= p; k++) if (f === n - k) return -a[k - 1][cout][cin];
    return 0;
  };

  for (let n = 0; n < N + p; n++) {
    const rk = [n < N ? xk[2 * n] : 0, n < N ? xk[2 * n + 1] : 0];
    for (let k = 1; k <= p; k++) {
      const f = n - k;
      if (f >= 0 && f < N) for (let cout = 0; cout < 2; cout++)
        for (let cin = 0; cin < 2; cin++) rk[cout] -= a[k - 1][cout][cin] * xk[2 * f + cin];
    }
    const frames = new Set();
    if (n < N) frames.add(n);
    for (let k = 1; k <= p; k++) { const f = n - k; if (f >= 0 && f < N) frames.add(f); }
    for (let cout = 0; cout < 2; cout++) {
      const pos = [];
      for (const f of frames) for (let cin = 0; cin < 2; cin++) if (vidx[2 * f + cin] >= 0) pos.push([vidx[2 * f + cin], f, cin]);
      const L = pos.map(([, f, cin]) => coeff(n, f, cout, cin));
      const wc = w[cout];
      for (let i = 0; i < pos.length; i++) {
        b[pos[i][0]] += -wc * L[i] * rk[cout];
        for (let j = 0; j < pos.length; j++) H[pos[i][0] * M + pos[j][0]] += wc * L[i] * L[j];
      }
    }
  }
  for (let i = 0; i < M; i++) H[i * M + i] += lambda;

  // Gaussian elimination with partial pivoting.
  const A = H.slice(), x = new Float64Array(M);
  const aug = new Float64Array(M * (M + 1));
  for (let i = 0; i < M; i++) { for (let j = 0; j < M; j++) aug[i * (M + 1) + j] = A[i * M + j]; aug[i * (M + 1) + M] = b[i]; }
  for (let col = 0; col < M; col++) {
    let piv = col;
    for (let r = col + 1; r < M; r++) if (Math.abs(aug[r * (M + 1) + col]) > Math.abs(aug[piv * (M + 1) + col])) piv = r;
    if (piv !== col) { for (let j = col; j <= M; j++) { const t = aug[col * (M + 1) + j]; aug[col * (M + 1) + j] = aug[piv * (M + 1) + j]; aug[piv * (M + 1) + j] = t; } }
    const pv = aug[col * (M + 1) + col];
    if (Math.abs(pv) < 1e-14) throw new Error("dense singular at col " + col);
    for (let r = col + 1; r < M; r++) {
      const fac = aug[r * (M + 1) + col] / pv;
      if (fac === 0) continue;
      for (let j = col; j <= M; j++) aug[r * (M + 1) + j] -= fac * aug[col * (M + 1) + j];
    }
  }
  for (let i = M - 1; i >= 0; i--) {
    let s = aug[i * (M + 1) + M];
    for (let j = i + 1; j < M; j++) s -= aug[i * (M + 1) + j] * x[j];
    x[i] = s / aug[i * (M + 1) + i];
  }
  const byKey = new Map();
  vars.forEach(([f, c], i) => byKey.set(c + ":" + f, x[i]));
  return { u: x, byKey, M };
}

function directObjective(pcm, N, regions, a, w, lambda, valuesByKey) {
  // Build full repaired signal.
  const x = new Float64Array(N * 2);
  for (let i = 0; i < N * 2; i++) x[i] = pcm[i];
  for (const [key, v] of valuesByKey) { const [c, f] = key.split(":").map(Number); x[2 * f + c] = v; }
  const p = a.length; let Jd = 0, reg = 0;
  for (let n = 0; n < N + p; n++) {
    const r = [n < N ? x[2 * n] : 0, n < N ? x[2 * n + 1] : 0];
    for (let k = 1; k <= p; k++) {
      const f = n - k;
      if (f >= 0 && f < N) for (let cout = 0; cout < 2; cout++)
        for (let cin = 0; cin < 2; cin++) r[cout] -= a[k - 1][cout][cin] * x[2 * f + cin];
    }
    Jd += w[0] * r[0] * r[0] + w[1] * r[1] * r[1];
  }
  for (const [key, v] of valuesByKey) reg += lambda * v * v;
  return { data: Jd, total: Jd + reg, reg };
}

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ============================ 1. sample oracle ============================ */

await test("sample case: JS solver matches Python/numpy oracle within 1e-4", () => {
  const wav = Wav.decodeWav(fs.readFileSync(path.join(ROOT, "samples", "dropout.wav")));
  const fit = JSON.parse(fs.readFileSync(path.join(ROOT, "samples", "fit.json"), "utf8"));
  const expected = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "fixtures", "expected-sample.json"), "utf8"));
  const regions = Solver.holesToRegions(fit.holes);
  const res = Solver.solveCase({ pcm: wav.pcm, frames: wav.frames, regions, a: fit.a, w: fit.w, lambda: fit.lambda });
  assert.equal(res.M, expected.M);
  const refMap = new Map(expected.variables.map(v => [v.ch + ":" + v.frame, v.unquantized]));
  let maxErr = 0;
  for (const m of res.missing) {
    const ref = refMap.get(m.ch + ":" + m.frame);
    assert.notEqual(ref, undefined, "unexpected variable " + m.ch + "," + m.frame);
    maxErr = Math.max(maxErr, Math.abs(ref - m.value));
  }
  assert.ok(maxErr < 1e-4, "max error " + maxErr + " exceeds 1e-4");
  assert.ok(maxErr < 1e-7, "internal parity regression: maxErr=" + maxErr);
  assert.ok(res.stats.maxNormalResidual < 1e-8);
  console.log("    maxErr vs oracle =", maxErr.toExponential(3), " solveMs =", res.stats.totalMs.toFixed(1));
});

/* ==================== 2. randomized dense cross-checks ==================== */

const SAMPLE_A = [[[1.45, 0.1], [0.1, 1.45]], [[-0.55, 0], [0, -0.55]]];

const randomCases = [
  { name: "nested + separated holes, p=2", N: 300, p: 2, seed: 11,
    regions: [[[40, 60], [120, 125]], [[55, 70], [200, 210]]], a: SAMPLE_A, w: [1, 1], lambda: 0.01 },
  { name: "gaps 3 frames apart share residuals, p=4", N: 200, p: 4, seed: 22,
    regions: [[[50, 53], [55, 58], [90, 95]], [[51, 56], [150, 152]]],
    a: (() => { const r = mulberry32(7); return Array.from({ length: 4 }, () => [[+(r() * 6 - 3).toFixed(3), +(r() * 2 - 1).toFixed(3)], [+(r() * 2 - 1).toFixed(3), +(r() * 6 - 3).toFixed(3)]]); })(),
    w: [3, 7], lambda: 0.5 },
  { name: "boundary head + tail holes, p=3", N: 120, p: 3, seed: 33,
    regions: [[[0, 10], [60, 64]], [[114, 120]]],
    a: [[[1.2, 0.4], [-0.2, 1.1]], [[-0.7, 0.1], [0.0, -0.6]], [[0.2, 0.0], [0.1, 0.2]]],
    w: [8, 2], lambda: 0.001 },
  { name: "p=12 short file with holes at both edges", N: 40, p: 12, seed: 44,
    regions: [[[0, 6], [34, 40]], [[2, 8], [30, 33]]],
    a: (() => { const r = mulberry32(99); return Array.from({ length: 12 }, () => [[+(r() * 8 - 4).toFixed(2), +(r() * 2 - 1).toFixed(2)], [+(r() * 2 - 1).toFixed(2), +(r() * 8 - 4).toFixed(2)]]); })(),
    w: [1, 8], lambda: 4 },
  { name: "single long contiguous double-channel hole", N: 500, p: 6, seed: 55,
    regions: [[[200, 320]], [[205, 315]]],
    a: [[[1.5, 0.2], [0.2, 1.5]], [[-0.6, 0], [0, -0.6]], [[0.1, 0.05], [0.05, 0.1]], [[0, 0], [0, 0]], [[0.05, 0], [0, 0.05]], [[-0.1, 0], [0, -0.1]]],
    w: [2, 2], lambda: 0.001 },
  { name: "many tiny holes, mixed channels", N: 400, p: 3, seed: 66,
    regions: [[[10, 12], [30, 31], [80, 84], [150, 151], [220, 226], [300, 302]], [[11, 13], [31, 33], [82, 85], [150, 153], [224, 227], [301, 304], [380, 390]]],
    a: SAMPLE_A.concat([[[0.3, -0.1], [-0.1, 0.3]]]).slice(0, 3),
    w: [4, 5], lambda: 0.05 }
];

for (const tc of randomCases) {
  await test("dense parity: " + tc.name, () => {
    const rng = mulberry32(tc.seed * 1000 + 1);
    const pcm = new Int16Array(tc.N * 2);
    for (let t = 0; t < tc.N; t++) {
      pcm[2 * t] = Math.round(6000 * Math.sin(t * 0.07 + rng() * 0.02));
      pcm[2 * t + 1] = Math.round(6000 * Math.sin(t * 0.07 + 0.42 + rng() * 0.02));
    }
    const dense = denseReference({ pcm, N: tc.N, regions: tc.regions, a: tc.a, w: tc.w, lambda: tc.lambda });
    const res = Solver.solveCase({ pcm, frames: tc.N, regions: tc.regions, a: tc.a, w: tc.w, lambda: tc.lambda });
    assert.equal(res.M, dense.M);
    let maxErr = 0;
    for (const m of res.missing) {
      const dv = dense.byKey.get(m.ch + ":" + m.frame);
      maxErr = Math.max(maxErr, Math.abs(dv - m.value));
    }
    assert.ok(maxErr < 1e-7, "banded vs dense maxErr=" + maxErr);
    assert.ok(res.stats.maxNormalResidual < 1e-8, "normal residual " + res.stats.maxNormalResidual);

    // Objective identity vs direct recomputation on the repaired signal.
    const keyVals = res.missing.map(m => [m.ch + ":" + m.frame, m.value]);
    const obj = directObjective(pcm, tc.N, tc.regions, tc.a, tc.w, tc.lambda, keyVals);
    assert.ok(approx(obj.total, res.stats.total, 1e-9),
      "objective mismatch direct=" + obj.total + " solver=" + res.stats.total);
    assert.ok(approx(obj.data, res.stats.dataTerm, 1e-8));
    // Known samples must be untouched in repairedFull.
    const missSet = new Set(res.missing.map(m => m.ch + ":" + m.frame));
    for (let f = 0; f < tc.N; f++) for (let c = 0; c < 2; c++) {
      if (!missSet.has(c + ":" + f)) assert.equal(res.repairedFull[2 * f + c], pcm[2 * f + c]);
    }
    console.log("    M=" + res.M + " maxErr=" + maxErr.toExponential(2) +
      " NR=" + res.stats.maxNormalResidual.toExponential(1) + " ms=" + res.stats.totalMs.toFixed(1));
  });
}

await test("zero missing mask returns identity repair", () => {
  const wav = Wav.decodeWav(fs.readFileSync(path.join(ROOT, "samples", "dropout.wav")));
  const res = Solver.solveCase({ pcm: wav.pcm, frames: wav.frames, regions: [[], []], a: SAMPLE_A, w: [1, 1], lambda: 0.01 });
  assert.equal(res.M, 0);
  assert.equal(res.missing.length, 0);
  assert.ok(res.repairedFull.every((v, i) => v === wav.pcm[i]));
});

/* ============================ 3. interval helpers ============================ */

await test("union / subtract / half-open semantics", () => {
  assert.deepEqual(Solver.unionIntervals([[5, 10], [0, 3], [3, 5], [12, 14]]), [[0, 10], [12, 14]]);
  assert.deepEqual(Solver.subtractInterval([[0, 100]], 20, 40), [[0, 20], [40, 100]]);
  assert.deepEqual(Solver.subtractInterval([[0, 50], [60, 100]], 10, 90), [[0, 10], [90, 100]]);
  assert.deepEqual(Solver.subtractInterval([[0, 10]], 0, 10), []);
  // quantize half away from zero
  assert.equal(Solver.quantizeHalfAway(2.5), 3);
  assert.equal(Solver.quantizeHalfAway(-2.5), -3);
  assert.equal(Solver.quantizeHalfAway(2.4999), 2);
  assert.equal(Solver.quantizeHalfAway(40000), 32767);
  assert.equal(Solver.quantizeHalfAway(-40000), -32768);
});

/* ============================ 4. validation / file errors ============================ */

function expectValidation(fn, pathFragment) {
  try { fn(); assert.fail("expected ValidationError" + (pathFragment ? " at " + pathFragment : "")); }
  catch (e) {
    assert.equal(e.name, "ValidationError");
    const all = e.errors.map(x => x.path).join(",");
    if (pathFragment) assert.ok(all.includes(pathFragment), "paths=" + all + " do not include " + pathFragment + " | " + e.message);
    return e;
  }
}

await test("fit.json field errors carry precise paths", () => {
  expectValidation(() => Solver.parseCaseJson(JSON.stringify({ holes: [[0, 10, 20]], a: [[[9, 0], [0, 1]]], w: [1, 1], lambda: 0.01 })), "a[0][0][0]");
  expectValidation(() => Solver.parseCaseJson(JSON.stringify({ holes: [[0, 10, 20]], a: [SAMPLE_A[0]], w: [0, 1], lambda: 0.01 })), "w[0]");
  expectValidation(() => Solver.parseCaseJson(JSON.stringify({ holes: [[0, 10, 20]], a: [SAMPLE_A[0]], w: [1, 1], lambda: 0 })), "lambda");
  expectValidation(() => Solver.parseCaseJson(JSON.stringify({ holes: [[2, 10, 20]], a: [SAMPLE_A[0]], w: [1, 1], lambda: 0.01 })), "holes[0][0]");
  expectValidation(() => Solver.parseCaseJson(JSON.stringify({ holes: [[0, 20, 10]], a: [SAMPLE_A[0]], w: [1, 1], lambda: 0.01 })), "holes[0][2]");
  expectValidation(() => Solver.parseCaseJson("{not json"), "$");
  // p > 12
  const bigA = Array.from({ length: 13 }, () => [[1, 0], [0, 1]]);
  expectValidation(() => Solver.parseCaseJson(JSON.stringify({ holes: [], a: bigA, w: [1, 1], lambda: 1 })), "a");
});

await test("solve rejects out-of-range regions and over-capacity masks", () => {
  const wav = Wav.decodeWav(fs.readFileSync(path.join(ROOT, "samples", "dropout.wav")));
  expectValidation(() => Solver.solveCase({ pcm: wav.pcm, frames: wav.frames, regions: [[[100, 999999]], []], a: SAMPLE_A, w: [1, 1], lambda: 0.01 }), "regions[0][0]");
  // 100001 missing codes
  const big = new Int16Array(100002 * 2);
  expectValidation(() => Solver.solveCase({ pcm: big, frames: 100002, regions: [[[0, 100001]], []], a: [SAMPLE_A[0]], w: [1, 1], lambda: 1 }), "mask");
});

await test("WAV decoder reports fmt field paths and round-trips", () => {
  const orig = fs.readFileSync(path.join(ROOT, "samples", "dropout.wav"));
  const wav = Wav.decodeWav(new Uint8Array(orig));
  assert.equal(wav.sampleRate, 48000); assert.equal(wav.channels, 2);
  assert.equal(wav.bitsPerSample, 16); assert.equal(wav.frames, 24000);
  assert.equal(wav.pcm.length, 48000);
  assert.equal(wav.pcm[1], Math.round(8000 * Math.sin(0.42))); // generator's ch1 frame 0

  const badCh = Buffer.from(orig); badCh.writeUInt16LE(1, 22);
  assert.throws(() => Wav.decodeWav(new Uint8Array(badCh)), /fmt\.channels/);
  const badSr = Buffer.from(orig); badSr.writeUInt32LE(44100, 24);
  assert.throws(() => Wav.decodeWav(new Uint8Array(badSr)), /fmt\.sampleRate/);
  const badBits = Buffer.from(orig); badBits.writeUInt16LE(24, 34);
  assert.throws(() => Wav.decodeWav(new Uint8Array(badBits)), /fmt\.bitsPerSample/);
  assert.throws(() => Wav.decodeWav(new Uint8Array([1, 2, 3])), /RIFF|WAV|过短/);

  const enc = Wav.encodeWav(wav.pcm, 48000, 2);
  const rt = Wav.decodeWav(enc);
  assert.deepEqual(Array.from(rt.pcm), Array.from(wav.pcm));
});

await test("ZIP reader opens the shipped case package", async () => {
  const zipBytes = fs.readFileSync(path.join(ROOT, "samples", "dropout-repair-cases.zip"));
  const zip = await Zip.unzip(new Uint8Array(zipBytes));
  const names = zip.entries.map(e => e.name).sort();
  assert.ok(names.includes("dropout.wav") && names.includes("fit.json") && names.includes("guide.txt"), names.join(","));
  const wavEntry = Zip.findEntry(zip, ".wav");
  const wav = Wav.decodeWav(wavEntry.bytes);
  assert.equal(wav.frames, 24000);
  const fit = JSON.parse(new TextDecoder().decode(zip.map.get("fit.json")));
  assert.equal(fit.holes.length, 2);
});

/* ============================ 5. CLI e2e ============================ */

await test("solve-cli writes matching JSON and repaired WAV", () => {
  const tmp = path.join(ROOT, "test", ".tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const outJson = path.join(tmp, "cli-result.json");
  const outWav = path.join(tmp, "cli-repaired.wav");
  execFileSync(process.execPath, [path.join(ROOT, "js", "solve-cli.js"),
    path.join(ROOT, "samples", "dropout.wav"), path.join(ROOT, "samples", "fit.json"), outJson, outWav], { cwd: ROOT, stdio: "pipe" });
  const payload = JSON.parse(fs.readFileSync(outJson, "utf8"));
  const expected = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "fixtures", "expected-sample.json"), "utf8"));
  const refMap = new Map(expected.variables.map(v => [v.ch + ":" + v.frame, v.unquantized]));
  let maxErr = 0;
  for (const m of payload.missing) maxErr = Math.max(maxErr, Math.abs(refMap.get(m.ch + ":" + m.frame) - m.target));
  assert.ok(maxErr < 1e-7, "cli maxErr=" + maxErr);
  const orig = Wav.decodeWav(fs.readFileSync(path.join(ROOT, "samples", "dropout.wav")));
  const rep = Wav.decodeWav(fs.readFileSync(outWav));
  const miss = new Set(payload.missing.map(m => m.channel + ":" + m.frame));
  let changedKnown = 0;
  for (let f = 0; f < rep.frames; f++) for (let c = 0; c < 2; c++)
    if (!miss.has(c + ":" + f) && rep.pcm[2 * f + c] !== orig.pcm[2 * f + c]) changedKnown++;
  assert.equal(changedKnown, 0);
  console.log("    cli maxErr=" + maxErr.toExponential(2));
});

/* ============================ 6. full-scale budget ============================ */

await test("full scale 60s/48k/stereo p=12 M=100000 solves under 8 s", () => {
  const N = 48000 * 60;
  const pcm = new Int16Array(N * 2);
  for (let t = 0; t < N; t++) {
    pcm[2 * t] = Math.round(8000 * Math.sin(t * 0.057));
    pcm[2 * t + 1] = Math.round(8000 * Math.sin(t * 0.057 + 0.42));
  }
  // Exactly 100 000 union scalar codes: nested double holes + separated + tail.
  const regions = [
    [[100000, 120000], [1000000, 1015000], [2000000, 2010000], [2500000, 2515000]],   // ch0: 60 000
    [[100500, 115500], [1000100, 1010100], [2000000, 2005000], [2870000, 2880000]]    // ch1: 40 000
  ];
  const A12 = Array.from({ length: 12 }, (_, k) => [
    [+(1.4 - 0.09 * k).toFixed(3), +(0.1 * (k % 2 ? 1 : -1)).toFixed(3)],
    [+(0.1 * (k % 2 ? -1 : 1)).toFixed(3), +(1.4 - 0.09 * k).toFixed(3)]
  ]);
  const res = Solver.solveCase({ pcm, frames: N, regions, a: A12, w: [8, 8], lambda: 0.001 });
  assert.equal(res.M, 100000);
  assert.ok(res.stats.maxNormalResidual < 1e-4, "NR residual " + res.stats.maxNormalResidual);
  assert.ok(res.stats.totalMs < 8000, "solve took " + res.stats.totalMs + "ms > 8000");
  // Solution must be finite and bounded-ish (model + regularization).
  let bad = 0, maxV = 0;
  for (const m of res.missing) { if (!Number.isFinite(m.value)) bad++; maxV = Math.max(maxV, Math.abs(m.value)); }
  assert.equal(bad, 0);
  console.log("    FULLSCALE ms=" + res.stats.totalMs.toFixed(0) +
    " (asm " + res.stats.assembleMs.toFixed(0) + ", fac " + res.stats.factorMs.toFixed(0) +
    ") NR=" + res.stats.maxNormalResidual.toExponential(1) + " max|u|=" + maxV.toFixed(0));
}, );

/* ============================ summary ============================ */

console.log("\n" + "=".repeat(64));
console.log(`tests: ${passed} passed, ${failed} failed`);
if (failed) { console.log("FAILURES:\n" + failures.map(([n, e]) => "- " + n + ": " + e.message).join("\n")); process.exit(1); }
console.log("ALL TESTS PASSED");
