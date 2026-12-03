'use strict';
// Deterministic reconstruction engine. Every evaluation starts from the same
// all-positive-real initial spectrum, so changing iterations/anchors/pairs and
// re-running reproduces identical results for identical settings.

import { FFT } from './fft.js';
import { validateCase, frameStarts, CaseError } from './validate.js';
import { buildConstraintIndex, projectSpectrum } from './projection.js';
import {
  makeWindow, makeWindowSqSum, flattenMagnitudes,
  backSubstituteRange, normaliseOLA,
} from './transforms.js';

export { CaseError } from './validate.js';

export function reconstruct(caseData, iterations, options = {}) {
  const validation = validateCase(caseData);
  const n = caseData.n;
  const length = caseData.length;
  const starts = validation.starts;
  const T = starts.length;
  const B = (n >> 1) + 1;
  const iters = Number.isInteger(iterations) ? iterations : caseData.iterations;
  if (!Number.isInteger(iters) || iters < 1 || iters > 32) {
    throw new CaseError(`iterations ${iters} outside 1..32`);
  }

  const w = makeWindow(n);
  const wsqSum = makeWindowSqSum(starts, n, length, w);
  const { m0, m1 } = flattenMagnitudes(caseData);
  const ci = buildConstraintIndex(caseData);
  const fft = new FFT(n);

  // initial spectrum: all-positive real magnitudes, both channels
  const zRe0 = new Float64Array(m0);
  const zIm0 = new Float64Array(T * B);
  const zRe1 = new Float64Array(m1);
  const zIm1 = new Float64Array(T * B);

  let zRe = [zRe0, zRe1], zIm = [zIm0, zIm1];
  let pRe = [new Float64Array(T * B), new Float64Array(T * B)];
  let pIm = [new Float64Array(T * B), new Float64Array(T * B)];
  let reRe = [new Float64Array(T * B), new Float64Array(T * B)];
  let reIm = [new Float64Array(T * B), new Float64Array(T * B)];

  const residuals = new Array(iters);
  const history = options.keepHistory
    ? Array.from({ length: iters }, () => ({
      projectedRe: [new Float64Array(T * B), new Float64Array(T * B)],
      projectedIm: [new Float64Array(T * B), new Float64Array(T * B)],
      reanalysedRe: [new Float64Array(T * B), new Float64Array(T * B)],
      reanalysedIm: [new Float64Array(T * B), new Float64Array(T * B)],
    }))
    : null;

  // combined flat magnitude layout expected by projectSpectrum:
  // [channel0 block][channel1 block]
  const magFlat = new Float64Array(2 * T * B);
  magFlat.set(m0, 0);
  magFlat.set(m1, T * B);

  let y = null;
  for (let it = 0; it < iters; it++) {
    // combined projection over both channels in one pass per bin
    const pFlatRe = new Float64Array(2 * T * B);
    const pFlatIm = new Float64Array(2 * T * B);
    const zFlatRe = new Float64Array(2 * T * B);
    const zFlatIm = new Float64Array(2 * T * B);
    zFlatRe.set(zRe[0], 0);
    zFlatRe.set(zRe[1], T * B);
    zFlatIm.set(zIm[0], 0);
    zFlatIm.set(zIm[1], T * B);

    const guard = projectSpectrum(ci, magFlat, zFlatRe, zFlatIm, pFlatRe, pFlatIm);
    if (guard) {
      throw new CaseError('projection produced a non-finite or illegal value');
    }
    pRe[0].set(pFlatRe.subarray(0, T * B));
    pRe[1].set(pFlatRe.subarray(T * B));
    pIm[0].set(pFlatIm.subarray(0, T * B));
    pIm[1].set(pFlatIm.subarray(T * B));

    y = [new Float64Array(length), new Float64Array(length)];
    let residual = 0;
    for (let ch = 0; ch < 2; ch++) {
      residual += backSubstituteRange({
        fft, w, starts, n, length, t0: 0, t1: T,
        pRe: pRe[ch], pIm: pIm[ch],
        reRe: reRe[ch], reIm: reIm[ch],
        yAccum: y[ch], B,
      });
      normaliseOLA(y[ch], wsqSum, length);
    }
    residuals[it] = residual;

    if (history) {
      for (let ch = 0; ch < 2; ch++) {
        history[it].projectedRe[ch].set(pRe[ch]);
        history[it].projectedIm[ch].set(pIm[ch]);
        history[it].reanalysedRe[ch].set(reRe[ch]);
        history[it].reanalysedIm[ch].set(reIm[ch]);
      }
    }

    // next round starts from the re-analysed spectrum
    const tmpRe = zRe, tmpIm = zIm;
    zRe = reRe; zIm = reIm;
    reRe = tmpRe; reIm = tmpIm;
  }

  return {
    n, length, hop: n >> 2, frames: T, B,
    iterations: iters,
    starts,
    wsqSum,
    time: y,
    residuals,
    history,
    projectedRe: pRe,
    projectedIm: pIm,
  };
}
