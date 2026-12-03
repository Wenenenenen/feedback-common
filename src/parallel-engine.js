'use strict';
// Parallel reconstruction scheduler with channel-level sharding.
//  - projection: main thread, joint anchor + inter-ear pair pass over BOTH ears
//  - each of 2 workers owns one channel and runs the identical per-frame
//    back-substitution + immediate re-analysis sweep as the inline engine
// Because the ears are independent, this split is bit-identical to the
// single-threaded engine. Deterministic: every evaluation restarts from the
// same all-positive-real spectrum, so identical settings reproduce identical
// Float64 output. Falls back to in-process execution without workerFactory.

import { FFT } from './fft.js';
import { validateCase } from './validate.js';
import { buildConstraintIndex, projectSpectrum } from './projection.js';
import {
  makeWindow, makeWindowSqSum, flattenMagnitudes,
  normaliseOLA, backSubstituteRange,
} from './transforms.js';
import { reconstruct as reconstructInline } from './engine.js';

export { CaseError } from './validate.js';

function projectOnce(ci, magFlat, block, zRe0, zIm0, zRe1, zIm1,
  pRe0, pIm0, pRe1, pIm1) {
  const zFlatRe = new Float64Array(2 * block);
  const zFlatIm = new Float64Array(2 * block);
  zFlatRe.set(zRe0, 0); zFlatRe.set(zRe1, block);
  zFlatIm.set(zIm0, 0); zFlatIm.set(zIm1, block);
  const pFlatRe = new Float64Array(2 * block);
  const pFlatIm = new Float64Array(2 * block);
  const guard = projectSpectrum(ci, magFlat, zFlatRe, zFlatIm, pFlatRe, pFlatIm);
  if (guard) {
    const e = new Error('projection produced a non-finite or illegal value');
    e.name = 'CaseError';
    throw e;
  }
  pRe0.set(pFlatRe.subarray(0, block));
  pRe1.set(pFlatRe.subarray(block));
  pIm0.set(pFlatIm.subarray(0, block));
  pIm1.set(pFlatIm.subarray(block));
}

function makeContext(caseData) {
  const validation = validateCase(caseData);
  const n = caseData.n;
  const length = caseData.length;
  const starts = validation.starts;
  const T = starts.length;
  const B = (n >> 1) + 1;
  const w = makeWindow(n);
  const wsqSum = makeWindowSqSum(starts, n, length, w);
  const { m0, m1 } = flattenMagnitudes(caseData);
  const ci = buildConstraintIndex(caseData);
  const block = T * B;
  const magFlat = new Float64Array(2 * block);
  magFlat.set(m0, 0); magFlat.set(m1, block);
  return { n, length, starts, T, B, w, wsqSum, m0, m1, ci, block, magFlat };
}

// One full channel sweep using the exact engine primitive.
function channelSweep(fft, ctx, pRe, pIm) {
  const { w, starts, n, length, T, B } = ctx;
  const yAccum = new Float64Array(length);
  const reRe = new Float64Array(T * B);
  const reIm = new Float64Array(T * B);
  const residual = backSubstituteRange({
    fft, w, starts, n, length, t0: 0, t1: T,
    pRe, pIm, reRe, reIm, yAccum, B,
  });
  const y = new Float64Array(yAccum);
  normaliseOLA(y, ctx.wsqSum, length);
  return { y, yAccum, reRe, reIm, residual };
}

// In-process channel-sharded reconstruction (Node tests / no-worker fallback).
// Two FFT contexts stand in for the two workers; numerics match the engine.
export function reconstructSharded(caseData, iterations, workerCount = 2, opts = {}) {
  const ctx = makeContext(caseData);
  const { length, T, block, m0, m1, ci, magFlat } = ctx;
  const iters = iterations;
  const fftL = new FFT(ctx.n);
  const fftR = new FFT(ctx.n);

  let zRe0 = new Float64Array(m0), zIm0 = new Float64Array(block);
  let zRe1 = new Float64Array(m1), zIm1 = new Float64Array(block);
  const pRe0 = new Float64Array(block), pIm0 = new Float64Array(block);
  const pRe1 = new Float64Array(block), pIm1 = new Float64Array(block);
  const residuals = new Array(iters);
  const history = opts.keepHistory
    ? Array.from({ length: iters }, () => ({
      projectedRe: [new Float64Array(block), new Float64Array(block)],
      projectedIm: [new Float64Array(block), new Float64Array(block)],
      reanalysedRe: [new Float64Array(block), new Float64Array(block)],
      reanalysedIm: [new Float64Array(block), new Float64Array(block)],
    }))
    : null;
  let finalY = [new Float64Array(length), new Float64Array(length)];

  for (let it = 0; it < iters; it++) {
    projectOnce(ci, magFlat, block, zRe0, zIm0, zRe1, zIm1,
      pRe0, pIm0, pRe1, pIm1);
    if (history) {
      history[it].projectedRe[0].set(pRe0);
      history[it].projectedRe[1].set(pRe1);
      history[it].projectedIm[0].set(pIm0);
      history[it].projectedIm[1].set(pIm1);
    }
    const sL = channelSweep(fftL, ctx, pRe0, pIm0);
    const sR = channelSweep(fftR, ctx, pRe1, pIm1);
    residuals[it] = sL.residual + sR.residual;
    if (history) {
      history[it].reanalysedRe[0].set(sL.reRe);
      history[it].reanalysedIm[0].set(sL.reIm);
      history[it].reanalysedRe[1].set(sR.reRe);
      history[it].reanalysedIm[1].set(sR.reIm);
    }
    finalY = [sL.y, sR.y];
    zRe0 = sL.reRe; zIm0 = sL.reIm; zRe1 = sR.reRe; zIm1 = sR.reIm;
    if (opts.onProgress) opts.onProgress(it + 1, iters);
  }
  return {
    n: ctx.n, length, hop: ctx.n >> 2, frames: T, B: ctx.B,
    iterations: iters, starts: ctx.starts, wsqSum: ctx.wsqSum,
    time: finalY, residuals, history,
    projectedRe: [pRe0, pRe1], projectedIm: [pIm0, pIm1],
    workerUsed: 2,
  };
}

// Browser path with two real workers (one per channel).
export async function reconstructParallel(caseData, iterations, opts = {}) {
  const workerFactory = opts.workerFactory || null;
  if (!workerFactory) {
    return reconstructSharded(caseData, iterations, 2, opts);
  }
  const ctx = makeContext(caseData);
  const { n, length, starts, T, B, wsqSum, m0, m1, ci, block, magFlat } = ctx;
  const iters = Number.isInteger(iterations) ? iterations : caseData.iterations;
  if (!Number.isInteger(iters) || iters < 1 || iters > 32) {
    const e = new Error(`iterations ${iters} outside 1..32`);
    e.name = 'CaseError';
    throw e;
  }

  const workers = [];
  await Promise.all([0, 1].map((channel) => new Promise((resolve, reject) => {
    const worker = workerFactory();
    workers[channel] = worker;
    const timer = setTimeout(() => reject(new Error('worker init timeout')), 10000);
    worker.onMessage = (msg) => {
      if (msg.type === 'ready') { clearTimeout(timer); resolve(); }
    };
    worker.onerror = (err) => { clearTimeout(timer); reject(err); };
    worker.post({ type: 'init', n, length, B, starts, channel });
  })));

  let zRe0 = new Float64Array(m0), zIm0 = new Float64Array(block);
  let zRe1 = new Float64Array(m1), zIm1 = new Float64Array(block);
  const pRe0 = new Float64Array(block), pIm0 = new Float64Array(block);
  const pRe1 = new Float64Array(block), pIm1 = new Float64Array(block);
  const residuals = new Array(iters);
  const history = opts.keepHistory
    ? Array.from({ length: iters }, () => ({
      projectedRe: [new Float64Array(block), new Float64Array(block)],
      projectedIm: [new Float64Array(block), new Float64Array(block)],
      reanalysedRe: [new Float64Array(block), new Float64Array(block)],
      reanalysedIm: [new Float64Array(block), new Float64Array(block)],
    }))
    : null;
  let finalY = [new Float64Array(length), new Float64Array(length)];

  const runChannel = (channel, iter, pRe, pIm) => new Promise((resolve, reject) => {
    const worker = workers[channel];
    worker.onMessage = (msg) => {
      if (msg.type === 'iter' && msg.iter === iter &&
        msg.channel === channel) resolve(msg);
    };
    worker.onerror = reject;
    worker.post({
      type: 'iter', iter, channel, pRe, pIm, wsqSum,
    });
  });

  try {
    for (let it = 0; it < iters; it++) {
      projectOnce(ci, magFlat, block, zRe0, zIm0, zRe1, zIm1,
        pRe0, pIm0, pRe1, pIm1);
      if (history) {
        history[it].projectedRe[0].set(pRe0);
        history[it].projectedRe[1].set(pRe1);
        history[it].projectedIm[0].set(pIm0);
        history[it].projectedIm[1].set(pIm1);
      }
      const [msgL, msgR] = await Promise.all([
        runChannel(0, it, pRe0, pIm0),
        runChannel(1, it, pRe1, pIm1),
      ]);
      residuals[it] = msgL.residual + msgR.residual;
      if (history) {
        history[it].reanalysedRe[0].set(msgL.reRe);
        history[it].reanalysedIm[0].set(msgL.reIm);
        history[it].reanalysedRe[1].set(msgR.reRe);
        history[it].reanalysedIm[1].set(msgR.reIm);
      }
      finalY = [msgL.y, msgR.y];
      zRe0 = msgL.reRe; zIm0 = msgL.reIm;
      zRe1 = msgR.reRe; zIm1 = msgR.reIm;
      if (opts.onProgress) opts.onProgress(it + 1, iters);
    }
  } finally {
    for (const worker of workers) {
      if (worker && typeof worker.terminate === 'function') worker.terminate();
    }
  }

  return {
    n, length, hop: n >> 2, frames: T, B, iterations: iters,
    starts, wsqSum, time: finalY, residuals, history,
    projectedRe: [pRe0, pRe1], projectedIm: [pIm0, pIm1],
    workerUsed: 2,
  };
}

export { reconstructInline };
