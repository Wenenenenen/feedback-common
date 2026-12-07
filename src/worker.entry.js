/*
 * Crossover Worker 入口（与 src/core.js 拼接为 src/worker-source.js）。
 * 协议：
 *   main -> worker { type:'run', id, input:{ samples, filters, boundary, sampleRate } }
 *   worker -> main { type:'progress', id, done, total }
 *   worker -> main { type:'done', id, track }（Int32Array 缓冲走 transfer）
 *   worker -> main { type:'error', id, message, errors }
 */
/* global CrossoverCore */
(function () {
  'use strict';
  self.onmessage = function (ev) {
    const msg = ev.data;
    if (!msg || msg.type !== 'run') return;
    const id = msg.id;
    try {
      const track = CrossoverCore.computeTrack(msg.input, function (done, total) {
        self.postMessage({ type: 'progress', id: id, done: done, total: total });
      });
      const transfers = [
        track.dry.buffer, track.low.buffer, track.mid.buffer, track.high.buffer,
        track.sum.buffer, track.lowTieFrames.buffer, track.highTieFrames.buffer,
      ];
      self.postMessage({ type: 'done', id: id, track: track }, transfers);
    } catch (err) {
      self.postMessage({
        type: 'error', id: id,
        message: err && err.message ? err.message : String(err),
        errors: err && err.errors ? err.errors : null,
      });
    }
  };
})();
