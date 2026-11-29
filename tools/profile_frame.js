import { buildLifecycle, computeFrame } from '../src/engine.js';

let a = 1;
const rng = () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const size = 2048, n = size * size, distinct = 4096;
const palette = Array.from({ length: distinct }, (_, i) => 1 + ((i * 60007) % 60000)).sort((x, y) => x - y);
const gray = new Uint16Array(n);
for (let i = 0; i < n; i++) gray[i] = palette[(rng() * distinct) | 0];
const valid = new Uint8Array(n).fill(1);

const t0 = performance.now();
const model = buildLifecycle(gray, size, size, valid);
console.log('build', (performance.now() - t0).toFixed(0), 'ms; checkpoints', model.checkpoints.length, 'levels', model.levels.length);

// warm
computeFrame(model, 100);
for (const li of [0, 1000, 2048, 3000, 4095]) {
  const t = performance.now();
  const f = computeFrame(model, li);
  console.log(`li=${li} total=${(performance.now() - t).toFixed(0)}ms`);
}
