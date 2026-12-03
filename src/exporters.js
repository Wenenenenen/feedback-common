'use strict';
// File exporters. PCM16 WAV for audition, full-precision IEEE-float 64 WAV
// for the unquantised samples, and a residual/settings JSON document.

import { pcm16Sample } from './transforms.js';

function riffChunk(id, body) {
  const out = new Uint8Array(8 + body.length);
  out.set(id, 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function wavHeader(byteLength, fmt) {
  const bytesPerSample = fmt.bitsPerSample / 8;
  const blockAlign = fmt.channels * bytesPerSample;
  const byteRate = fmt.sampleRate * blockAlign;
  const h = new ArrayBuffer(16);
  const dv = new DataView(h);
  dv.setUint16(0, fmt.formatTag, true);
  dv.setUint16(2, fmt.channels, true);
  dv.setUint32(4, fmt.sampleRate, true);
  dv.setUint32(8, byteRate, true);
  dv.setUint16(12, blockAlign, true);
  dv.setUint16(14, fmt.bitsPerSample, true);
  return new Uint8Array(h);
}

// Stereo interleaved PCM16 WAV (format tag 1), clamp + half-away-from-zero.
export function encodeWavPcm16(timeL, timeR, sampleRate) {
  const frames = timeL.length;
  const data = new Uint8Array(frames * 2 * 2);
  const dv = new DataView(data.buffer);
  let o = 0;
  for (let i = 0; i < frames; i++) {
    dv.setInt16(o, pcm16Sample(timeL[i]), true); o += 2;
    dv.setInt16(o, pcm16Sample(timeR[i]), true); o += 2;
  }
  const fmt = wavHeader(data.length, {
    formatTag: 1, channels: 2, sampleRate, bitsPerSample: 16,
  });
  const riffBody = concatBytes([
    new TextEncoder().encode('WAVE'),
    riffChunk(new TextEncoder().encode('fmt '), fmt),
    riffChunk(new TextEncoder().encode('data'), data),
  ]);
  const file = new Uint8Array(4 + 8 + riffBody.length);
  const dvAll = new DataView(file.buffer);
  file.set(new TextEncoder().encode('RIFF'), 0);
  dvAll.setUint32(4, file.length - 8, true);
  file.set(riffBody, 8);
  return file;
}

// Stereo interleaved IEEE-float 64 WAV (format tag 3), preserving the full
// Float64 reconstruction values without quantisation.
export function encodeWavFloat64(timeL, timeR, sampleRate) {
  const frames = timeL.length;
  const data = new Uint8Array(frames * 2 * 8);
  const dv = new DataView(data.buffer);
  let o = 0;
  for (let i = 0; i < frames; i++) {
    dv.setFloat64(o, timeL[i], true); o += 8;
    dv.setFloat64(o, timeR[i], true); o += 8;
  }
  const fmt = wavHeader(data.length, {
    formatTag: 3, channels: 2, sampleRate, bitsPerSample: 64,
  });
  const riffBody = concatBytes([
    new TextEncoder().encode('WAVE'),
    riffChunk(new TextEncoder().encode('fmt '), fmt),
    riffChunk(new TextEncoder().encode('data'), data),
  ]);
  const file = new Uint8Array(4 + 8 + riffBody.length);
  const dvAll = new DataView(file.buffer);
  file.set(new TextEncoder().encode('RIFF'), 0);
  dvAll.setUint32(4, file.length - 8, true);
  file.set(riffBody, 8);
  return file;
}

export function buildResidualJson(result, settings, conflicts) {
  return {
    schema: 'phase-consistency-reel/residual-v1',
    sampleRate: 48000,
    n: result.n,
    hop: result.hop,
    length: result.length,
    frames: result.frames,
    settings: {
      iterations: settings.iterations,
      anchors: settings.anchors,
      pairs: settings.pairs,
    },
    residuals: result.residuals,
    finalResidual: result.residuals[result.residuals.length - 1],
    conflicts: conflicts || [],
    generatedAt: new Date().toISOString(),
  };
}

export function downloadBytes(bytes, filename, mime) {
  const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
