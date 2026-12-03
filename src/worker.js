'use strict';
// Reconstruction worker: owns ONE channel (ear) and runs the full per-frame
// cycle exactly as the single-threaded engine's backSubstituteRange:
//   conjugate completion -> inverse DFT -> weighted OLA -> immediate
//   re-window + forward DFT (re-analysis) -> partial residual
// The two ears are independent, so channel-level sharding is bit-identical to
// the inline engine (verified: time err 0, residuals exact).
// Message {channel: 0|left, 1|right} selects which ear this worker serves.

import { FFT } from './fft.js';
import {
  makeWindow, halfToFull, inverseFrame, analyseFrame, normaliseOLA,
} from './transforms.js';

const state = {};

function init(msg) {
  const { n, length, B, starts, channel } = msg;
  state.n = n;
  state.length = length;
  state.B = B;
  state.starts = starts;
  state.T = starts.length;
  state.channel = channel;
  state.fft = new FFT(n);
  state.w = makeWindow(n);
  state.accum = new Float64Array(length);
  state.fullRe = new Float64Array(n);
  state.fullIm = new Float64Array(n);
  state.frame = new Float64Array(n);
  state.reRe = new Float64Array(state.T * B);
  state.reIm = new Float64Array(state.T * B);
}

function iteration(msg) {
  const { iter, pRe, pIm, wsqSum } = msg;
  const { fft, w, starts, n, length, B, T, accum, fullRe, fullIm,
    frame, reRe, reIm } = state;
  accum.fill(0);
  let residual = 0;
  for (let t = 0; t < T; t++) {
    const off = t * B;
    const start = starts[t];
    // inverse DFT of the conjugate-completed projected frame
    halfToFull(pRe, pIm, off, fullRe, fullIm, n);
    inverseFrame(fft, fullRe, fullIm, n, frame);
    for (let i = 0; i < n; i++) {
      const idx = start + i;
      if (idx >= 0 && idx < length) accum[idx] += w[i] * frame[i];
    }
    // immediate re-analysis on the accumulator at this point in the sweep
    analyseFrame(fft, w, accum, start, n, length, fullRe, fullIm,
      reRe, reIm, off);
    for (let k = 0; k < B; k++) {
      const dr = reRe[off + k] - pRe[off + k];
      const di = reIm[off + k] - pIm[off + k];
      residual += dr * dr + di * di;
    }
  }
  // reanalysis above used the un-normalised accumulator (matches the engine);
  // normalise a copy for the emitted time signal
  const yNorm = new Float64Array(accum);
  normaliseOLA(yNorm, wsqSum, length);
  return {
    type: 'iter',
    iter,
    channel: state.channel,
    residual,
    reRe, reIm,
    y: yNorm,
  };
}

export function handleWorkerMessage(msg, postReply) {
  if (msg.type === 'init') {
    init(msg);
    postReply({ type: 'ready', channel: msg.channel });
  } else if (msg.type === 'iter') {
    // Structured-clone (no transfer list): the reply views share buffers and
    // must remain valid on the worker for the next iteration.
    postReply(iteration(msg));
  } else if (msg.type === 'ping') {
    postReply({ type: 'pong' });
  }
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function'
  && typeof self.window === 'undefined') {
  self.onmessage = (ev) => {
    handleWorkerMessage(ev.data, (reply, transfer) => {
      self.postMessage(reply, transfer || []);
    });
  };
}
