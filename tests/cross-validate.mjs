'use strict';
// Cross-validation against the Python oracle (validation/reference.py).
// Run: node tests/cross-validate.mjs /tmp/ref-out.json /tmp/pc-cases-extract/tones.json

import { readFileSync } from 'node:fs';
import { FFT } from '../src/fft.js';
import { reconstruct } from '../src/engine.js';
import { frameStarts } from '../src/validate.js';
import { makeWindow, pcm16Sample } from '../src/transforms.js';

const [, , refPath, casePath] = process.argv;
const ref = JSON.parse(readFileSync(refPath, 'utf8'));
const caseData = JSON.parse(readFileSync(casePath, 'utf8'));

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name} ${detail ?? ''}`);
  }
}

// ---- framing / window
const starts = frameStarts(caseData.length, caseData.n);
check('frame starts match', JSON.stringify(starts) === JSON.stringify(ref.starts),
  `${JSON.stringify(starts)} vs ${JSON.stringify(ref.starts)}`);

const w = makeWindow(caseData.n);
let wErr = 0;
for (let i = 0; i < caseData.n; i++) {
  const expect = Math.sqrt((1 - Math.cos((2 * Math.PI * i) / caseData.n)) / 2);
  wErr = Math.max(wErr, Math.abs(w[i] - expect));
}
check('window formula', wErr < 1e-15, `err=${wErr}`);

// ---- FFT correctness against a brute-force DFT
function dftBrute(re, im, inverse) {
  const n = re.length;
  const outRe = new Float64Array(n), outIm = new Float64Array(n);
  const sign = inverse ? 1 : -1;
  for (let k = 0; k < n; k++) {
    let sr = 0, si = 0;
    for (let j = 0; j < n; j++) {
      const ang = sign * 2 * Math.PI * k * j / n;
      const c = Math.cos(ang), s = Math.sin(ang);
      sr += re[j] * c - im[j] * s;
      si += re[j] * s + im[j] * c;
    }
    if (inverse) { sr /= n; si /= n; }
    outRe[k] = sr; outIm[k] = si;
  }
  return [outRe, outIm];
}
{
  const n = 256;
  const fft = new FFT(n);
  const re = new Float64Array(n), im = new Float64Array(n);
  let seed = 1234567;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < n; i++) { re[i] = rand() * 2 - 1; im[i] = rand() * 2 - 1; }
  const [br, bi] = dftBrute(re, im, false);
  fft.run(re, im, false);
  let err = 0;
  for (let k = 0; k < n; k++) err = Math.max(err, Math.hypot(re[k] - br[k], im[k] - bi[k]));
  check('FFT matches brute DFT', err < 1e-10, `err=${err}`);
}

// ---- full reconstruction
const t0 = performance.now();
const result = reconstruct(caseData, 8);
const elapsed = performance.now() - t0;
console.log(`reconstruction took ${elapsed.toFixed(1)} ms`);

let resErr = 0;
for (let i = 0; i < 8; i++) {
  resErr = Math.max(resErr, Math.abs(result.residuals[i] - ref.residuals[i]));
}
check('per-iteration residuals match oracle', resErr < 1e-8, `maxErr=${resErr}`);
check('residuals monotonically non-increasing',
  result.residuals.every((v, i) => i === 0 || v <= result.residuals[i - 1] * (1 + 1e-12)));

let tErr = 0, argMax = null;
for (let i = 0; i < ref.length; i++) {
  const eL = Math.abs(result.time[0][i] - ref.timeL[i]);
  const eR = Math.abs(result.time[1][i] - ref.timeR[i]);
  if (eL > tErr) { tErr = eL; argMax = ['L', i]; }
  if (eR > tErr) { tErr = eR; argMax = ['R', i]; }
}
check('unquantised time samples match oracle (abs <= 2e-6)', tErr <= 2e-6,
  `maxErr=${tErr} at ${JSON.stringify(argMax)}`);
check('strict float64 agreement (<1e-12)', tErr < 1e-12, `maxErr=${tErr}`);
check('output length fixed', result.time[0].length === caseData.length &&
  result.time[1].length === caseData.length);

let pcmErr = 0;
for (let i = 0; i < ref.length; i++) {
  const l = pcm16Sample(result.time[0][i]);
  const r = pcm16Sample(result.time[1][i]);
  if (l !== ref.pcmL[i]) pcmErr++;
  if (r !== ref.pcmR[i]) pcmErr++;
}
check('PCM16 quantisation identical', pcmErr === 0, `${pcmErr} mismatches`);

// ---- NaN/finite sanity
let nonFinite = 0;
for (const ch of result.time) for (const v of ch) if (!Number.isFinite(v)) nonFinite++;
check('all time samples finite', nonFinite === 0);

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
