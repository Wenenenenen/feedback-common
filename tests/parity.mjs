'use strict';
// Channel-sharded scheduler must be bit-identical to the inline engine and
// (via the engine) to the Python oracle, for every case and worker count hint.

import { readFileSync } from 'node:fs';
import { reconstruct } from '../src/engine.js';
import { reconstructSharded } from '../src/parallel-engine.js';

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ' ' + detail}`);
  if (!cond) failures++;
};

const cases = [
  ['/tmp/pc-cases-extract/tones.json', 8],
  ['/tmp/pc-cases/c1_anchors_pairs.json', 6],
  ['/tmp/pc-cases/c2_zero_mags.json', 5],
  ['/tmp/pc-cases/c3_dc_nyquist.json', 4],
  ['/tmp/pc-cases/c4_sided_anchors.json', 7],
  ['/tmp/pc-cases/c9_n1024_iter1.json', 1],
  ['/tmp/pc-cases/c10_iter32.json', 32],
  ['/tmp/pc-cases/c11_agreeing_double.json', 5],
  ['/tmp/pc-cases/c12_zero_frames.json', 4],
];

for (const [path, iters] of cases) {
  const caseData = JSON.parse(readFileSync(path, 'utf8'));
  const inline = reconstruct(caseData, iters);
  for (const hint of [1, 2, 4]) {
    const sharded = reconstructSharded(caseData, iters, hint);
    let maxTime = 0, maxRes = 0, nf = 0;
    for (let i = 0; i < caseData.length; i++) {
      maxTime = Math.max(maxTime,
        Math.abs(sharded.time[0][i] - inline.time[0][i]),
        Math.abs(sharded.time[1][i] - inline.time[1][i]));
      if (!Number.isFinite(sharded.time[0][i]) ||
        !Number.isFinite(sharded.time[1][i])) nf++;
    }
    for (let i = 0; i < iters; i++) {
      maxRes = Math.max(maxRes,
        Math.abs(sharded.residuals[i] - inline.residuals[i]));
    }
    const name = `${path.split('/').pop()} hint=${hint}`;
    check(`${name} bit-identical time`, maxTime === 0, `maxTime=${maxTime}`);
    check(`${name} bit-identical residuals`, maxRes === 0, `maxRes=${maxRes}`);
    check(`${name} fixed length`,
      sharded.time[0].length === caseData.length &&
      sharded.time[1].length === caseData.length);
    check(`${name} finite`, nf === 0);
    check(`${name} 2 channels used`, sharded.workerUsed === 2);
  }
}

// tiny cases still run through both ears
for (const n of [256, 512]) {
  const length = n;
  const half = n >> 1;
  const h = n >> 2;
  const starts = [];
  for (let t = 0; ; t++) {
    const s = t * h + h - n;
    if (s >= length) break;
    starts.push(s);
  }
  const mags = starts.map(() => [
    Array.from({ length: half + 1 }, (_, k) => 1 + 0.01 * k),
    Array.from({ length: half + 1 }, (_, k) => 1 + 0.02 * k),
  ]);
  const caseData = { length, n, iterations: 3, magnitudes: mags, anchors: [], pairs: [] };
  const inline = reconstruct(caseData, 3);
  const sharded = reconstructSharded(caseData, 3, 2);
  let maxTime = 0;
  for (let i = 0; i < length; i++) {
    maxTime = Math.max(maxTime,
      Math.abs(sharded.time[0][i] - inline.time[0][i]),
      Math.abs(sharded.time[1][i] - inline.time[1][i]));
  }
  check(`tiny n=${n} bit-identical`, maxTime === 0, `maxTime=${maxTime}`);
}

console.log(failures === 0 ? '\nALL PARITY TESTS PASSED' : `\n${failures} FAILURE(S)`);
process.exit(failures ? 1 : 0);
