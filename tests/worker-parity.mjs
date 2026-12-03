'use strict';
// Real worker-thread parity + timing for the channel-sharded scheduler.
// Verifies the message-passing path matches the inline engine and measures
// the 2400-frame / n=1024 / 16-iteration budget.

import { readFileSync } from 'node:fs';
import { reconstruct } from '../src/engine.js';
import { reconstructParallel } from '../src/parallel-engine.js';
import { createNodeWorker } from '../src/node-worker-adapter.mjs';

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ' ' + detail}`);
  if (!cond) failures++;
};

async function main() {
  const small = JSON.parse(readFileSync(
    '/tmp/pc-cases-extract/tones.json', 'utf8'));
  const inline = reconstruct(small, 8);
  const t0 = performance.now();
  const par = await reconstructParallel(small, 8, {
    workerFactory: createNodeWorker,
    workerCount: 2,
  });
  const t1 = performance.now();
  let maxTime = 0, maxRes = 0, nf = 0;
  for (let i = 0; i < small.length; i++) {
    maxTime = Math.max(maxTime,
      Math.abs(par.time[0][i] - inline.time[0][i]),
      Math.abs(par.time[1][i] - inline.time[1][i]));
    if (!Number.isFinite(par.time[0][i]) || !Number.isFinite(par.time[1][i])) nf++;
  }
  for (let i = 0; i < 8; i++) {
    maxRes = Math.max(maxRes,
      Math.abs(par.residuals[i] - inline.residuals[i]));
  }
  check('real workers time within 2e-6', maxTime <= 2e-6, `maxTime=${maxTime}`);
  check('real workers residuals within 1e-9', maxRes < 1e-9, `maxRes=${maxRes}`);
  check('real workers finite', nf === 0);
  check('real workers reported 2 channels', par.workerUsed === 2);
  console.log(`small case wall time: ${(t1 - t0).toFixed(1)} ms`);

  const zero = JSON.parse(readFileSync('/tmp/pc-cases/c2_zero_mags.json', 'utf8'));
  const zInline = reconstruct(zero, 5);
  const zPar = await reconstructParallel(zero, 5, {
    workerFactory: createNodeWorker, workerCount: 2,
  });
  let zErr = 0;
  for (let i = 0; i < zero.length; i++) {
    zErr = Math.max(zErr,
      Math.abs(zPar.time[0][i] - zInline.time[0][i]),
      Math.abs(zPar.time[1][i] - zInline.time[1][i]));
  }
  check('zero-mag worker path within 2e-6', zErr <= 2e-6, `err=${zErr}`);

  const big = JSON.parse(readFileSync('/tmp/pc-cases/big.json', 'utf8'));
  const tb0 = performance.now();
  const bigPar = await reconstructParallel(big, 16, {
    workerFactory: createNodeWorker,
    workerCount: 2,
  });
  const tb1 = performance.now();
  const bigInline = reconstruct(big, 16);
  let bigErr = 0, bigNf = 0;
  for (let i = 0; i < big.length; i++) {
    bigErr = Math.max(bigErr,
      Math.abs(bigPar.time[0][i] - bigInline.time[0][i]),
      Math.abs(bigPar.time[1][i] - bigInline.time[1][i]));
    if (!Number.isFinite(bigPar.time[0][i]) ||
      !Number.isFinite(bigPar.time[1][i])) bigNf++;
  }
  let bigRes = 0;
  for (let i = 0; i < 16; i++) {
    bigRes = Math.max(bigRes,
      Math.abs(bigPar.residuals[i] - bigInline.residuals[i]));
  }
  console.log(`2400 frames / n=1024 / 16 iters with 2 workers: ${(tb1 - tb0).toFixed(0)} ms (budget 12000 ms)`);
  check('big worker time within 2e-6', bigErr <= 2e-6, `err=${bigErr}`);
  check('big worker residual within 1e-9', bigRes < 1e-9, `err=${bigRes}`);
  check('big worker finite', bigNf === 0);
  check('big case within 12s budget', tb1 - tb0 <= 12000, `took ${tb1 - tb0} ms`);

  console.log(failures === 0 ? '\nALL WORKER TESTS PASSED' : `\n${failures} FAILURE(S)`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
