// Performance benchmark: full-size 2048x2048 build budget 10s, frame budget 500ms.
// Run: node tools/bench.js [size] [levels]
import { buildLifecycle, computeFrame, parsePGM } from '../src/engine.js';
import { readFileSync } from 'node:fs';

function rndGray(n, distinct, seed = 1) {
  let a = seed >>> 0;
  const rng = () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const palette = [];
  while (palette.length < distinct) {
    const v = 1 + Math.floor(rng() * 60000);
    if (!palette.includes(v)) palette.push(v);
  }
  palette.sort((x, y) => x - y);
  const gray = new Uint16Array(n);
  for (let i = 0; i < n; i++) gray[i] = palette[Math.floor(rng() * distinct)];
  return gray;
}

function mb(bytes) { return (bytes / 1048576).toFixed(1) + ' MB'; }

function footprint(model) {
  let total = 0;
  const seen = new Set();
  const add = (arr) => { if (arr && arr.buffer && !seen.has(arr.buffer)) { seen.add(arr.buffer); total += arr.buffer.byteLength; } };
  add(model.gray); add(model.valid);
  for (const cp of model.checkpoints) {
    add(cp.parent); add(cp.size); add(cp.external); add(cp.rootPore);
  }
  for (const cells of model.levelCells) total += cells.length * 4 + 4;
  total += model.pores.length * 120;
  return mb(total);
}

async function main() {
  const size = Number(process.argv[2] ?? 2048);
  const distinct = Number(process.argv[3] ?? 256);
  const n = size * size;
  const valid = new Uint8Array(n).fill(1);
  const gray = rndGray(n, distinct);

  global.gc?.();
  const t0 = performance.now();
  const model = buildLifecycle(gray, size, size, valid, { checkpointEvery: 128 });
  const buildMs = performance.now() - t0;

  const aliveAtEnd = model.pores.slice(1).filter((p) => p.deathLevel === null && p.absorbedBy === null).length;
  console.log(`build ${size}x${size}, ${distinct} levels, ${model.pores.length - 1} pores (${aliveAtEnd} alive at end)`);
  console.log(`  build time: ${buildMs.toFixed(0)} ms  (budget 10000 ms) ${buildMs < 10000 ? 'PASS' : 'FAIL'}`);
  console.log(`  checkpoints: ${model.checkpoints.length}, approx footprint: ${footprint(model)}`);

  // frame timings: first level, middle, last, and a worst-case jump
  const probes = [0, model.levels.length >> 1, model.levels.length - 1];
  for (const li of probes) {
    const t = performance.now();
    const frame = computeFrame(model, li);
    const ms = performance.now() - t;
    console.log(`  frame li=${li} (gray ${model.levels[li]}): ${ms.toFixed(1)} ms  (budget 500 ms) ${ms < 500 ? 'PASS' : 'FAIL'}`);
    void frame;
  }
  // repeated slider-style updates
  const t = performance.now();
  for (let k = 0; k < 5; k++) computeFrame(model, (model.levels.length * (k + 1)) / 6 | 0);
  console.log(`  5 sequential frames avg: ${((performance.now() - t) / 5).toFixed(1)} ms`);

  // sample file smoke test if provided as 4th arg
  const sample = process.argv[4];
  if (sample) {
    const parsed = parsePGM(readFileSync(sample).buffer.slice(0));
    const v = new Uint8Array(parsed.gray.length).fill(1);
    const t2 = performance.now();
    const m2 = buildLifecycle(parsed.gray, parsed.width, parsed.height, v);
    console.log(`sample ${sample}: ${parsed.width}x${parsed.height}, build ${(performance.now() - t2).toFixed(1)} ms, ${m2.pores.length - 1} pores`);
  }
}

main();
