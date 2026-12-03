'use strict';
// STFT / ISTFT primitives shared by the main thread and workers.
// Half spectra are flat Float64Arrays laid out per channel block:
//   half arrays length T*B, index (t,k) = t*B+k, one array per channel per part.
// Full-frame FFT buffers length n.

import { FFT } from './fft.js';

export function makeWindow(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = Math.sqrt((1 - Math.cos((2 * Math.PI * i) / n)) / 2);
  }
  return w;
}

// Per-sample sum of squared windows over all frames, zero outside handling included.
export function makeWindowSqSum(starts, n, length, w) {
  const out = new Float64Array(length);
  for (const s of starts) {
    for (let i = 0; i < n; i++) {
      const idx = s + i;
      if (idx >= 0 && idx < length) out[idx] += w[i] * w[i];
    }
  }
  return out;
}

// Flatten magnitudes [T][2][B] -> two arrays per channel (one block each).
export function flattenMagnitudes(caseData) {
  const T = caseData.magnitudes.length;
  const B = (caseData.n >> 1) + 1;
  const m0 = new Float64Array(T * B);
  const m1 = new Float64Array(T * B);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < B; k++) {
      m0[t * B + k] = caseData.magnitudes[t][0][k];
      m1[t * B + k] = caseData.magnitudes[t][1][k];
    }
  }
  return { m0, m1, T, B };
}

// Copy half spectrum into a full n-length buffer with conjugate completion.
// DC (k=0) and Nyquist (k=n/2) pass through; negatives X[n-k] = conj(X[k]).
export function halfToFull(halfRe, halfIm, halfOff, fullRe, fullIm, n) {
  const half = n >> 1;
  for (let k = 0; k <= half; k++) {
    fullRe[k] = halfRe[halfOff + k];
    fullIm[k] = halfIm[halfOff + k];
  }
  for (let k = 1; k < half; k++) {
    fullRe[n - k] = halfRe[halfOff + k];
    fullIm[n - k] = -halfIm[halfOff + k];
  }
}

// Inverse DFT one frame -> real time-domain frame (imag part must be ~0).
export function inverseFrame(fft, fullRe, fullIm, n, dst) {
  fft.run(fullRe, fullIm, true);
  for (let i = 0; i < n; i++) dst[i] = fullRe[i];
}

// Windowed forward DFT of one frame's time samples (zero-padded outside [0,length)).
export function analyseFrame(fft, w, y, start, n, length, fullRe, fullIm,
  halfRe, halfIm, halfOff) {
  for (let i = 0; i < n; i++) {
    const idx = start + i;
    if (idx >= 0 && idx < length) {
      fullRe[i] = w[i] * y[idx];
    } else {
      fullRe[i] = 0;
    }
    fullIm[i] = 0;
  }
  fft.run(fullRe, fullIm, false);
  const half = n >> 1;
  for (let k = 0; k <= half; k++) {
    halfRe[halfOff + k] = fullRe[k];
    halfIm[halfOff + k] = fullIm[k];
  }
}

// One frame range of the time-domain back-substitution + re-analysis for one channel.
// Adds weighted OLA into yAccum, writes reanalysed half spectrum, returns partial
// residual sum |reanalysed - projected|^2 for this range/channel.
export function backSubstituteRange(opts) {
  const {
    fft, w, starts, n, length, t0, t1,
    pRe, pIm, // projected half spectrum (full T*B block for this channel)
    reRe, reIm, // output reanalysed half spectrum (same layout)
    yAccum, // length-L accumulator for this channel
    B,
  } = opts;
  const fullRe = new Float64Array(n);
  const fullIm = new Float64Array(n);
  const frame = new Float64Array(n);
  let residual = 0;
  for (let t = t0; t < t1; t++) {
    const off = t * B;
    const start = starts[t];
    halfToFull(pRe, pIm, off, fullRe, fullIm, n);
    inverseFrame(fft, fullRe, fullIm, n, frame);
    for (let i = 0; i < n; i++) {
      const idx = start + i;
      if (idx >= 0 && idx < length) yAccum[idx] += w[i] * frame[i];
    }
    analyseFrame(fft, w, yAccum, start, n, length, fullRe, fullIm,
      reRe, reIm, off);
    for (let k = 0; k < B; k++) {
      const dr = reRe[off + k] - pRe[off + k];
      const di = reIm[off + k] - pIm[off + k];
      residual += dr * dr + di * di;
    }
  }
  return residual;
}

// Final fixed-length normalisation: y /= per-sample squared-window sum.
export function normaliseOLA(yAccum, wsqSum, length) {
  for (let i = 0; i < length; i++) {
    if (wsqSum[i] <= 0) {
      // framing guarantees coverage; keep deterministic zero rather than NaN
      yAccum[i] = 0;
    } else {
      yAccum[i] /= wsqSum[i];
    }
  }
}

// PCM16: *32768, half away from zero, clamp.
export function pcm16Sample(v) {
  const x = v * 32768;
  let r;
  if (x >= 0) r = Math.floor(x + 0.5);
  else r = -Math.floor(-x + 0.5);
  if (r > 32767) r = 32767;
  if (r < -32768) r = -32768;
  return r;
}
