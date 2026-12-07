import fs from 'node:fs';
import { normalizeDoc, solve } from './solver.mjs';
import { refSolve } from './reference.mjs';

// deterministic RNG
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

function makeDoc(rng, opts = {}) {
  const W = 2 + Math.floor(rng() * 14), H = 2 + Math.floor(rng() * 14);
  const nf = 1 + Math.floor(rng() * 6);
  const shots = ['A', 'B', 'C'].slice(0, 1 + Math.floor(rng() * 3));
  const frames = [];
  for (let i = 0; i < nf; i++) {
    const shot = shots[Math.floor(rng() * shots.length)];
    const offset = [Math.floor(rng() * 5) - 2, Math.floor(rng() * 5) - 2];
    const base = Math.floor(rng() * 200);
    const gray = [], bad = [];
    const badRate = rng() * 0.35;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (rng() < badRate) { gray.push(Math.floor(rng() * 256)); bad.push([x, y]); }
      else gray.push(Math.max(0, Math.min(255, base + x * 3 + y * 5 + Math.floor(rng() * 7) - 3 + (shot.charCodeAt(0) - 65) * 40)));
    }
    frames.push({ shot, offset, gray, bad });
  }
  const ringLimit = Math.floor(rng() * 12);
  const blockTolerance = Math.floor(rng() * 8);
  return { width: W, height: H, frames, ringLimit, blockTolerance };
}

let fails = 0, runs = 0;
for (let s = 0; s < 4000; s++) {
  const rng = mulberry32(s + 12345);
  const raw = makeDoc(rng);
  const { doc, errors } = normalizeDoc(raw);
  if (!doc) { console.log('normalize failed', s, errors); fails++; continue; }
  const ti = Math.floor(rng() * doc.frames.length);
  const rl = Math.floor(rng() * 12), bt = Math.floor(rng() * 8);
  const got = solve(doc, ti, rl, bt);
  const ref = refSolve(doc, ti, rl, bt);
  runs++;
  for (let i = 0; i < got.corrected.length; i++) {
    if (got.corrected[i] !== ref.out[i]) { console.log('MISMATCH pixel', s, i, got.corrected[i], ref.out[i]); fails++; break; }
  }
  if (got.results.length !== ref.res.length) { console.log('MISMATCH blockcount', s, got.results.length, ref.res.length); fails++; continue; }
  for (let bi = 0; bi < got.results.length; bi++) {
    if (got.results[bi].selected !== ref.res[bi].sel) {
      console.log('MISMATCH selection', s, 'block', bi, 'got', got.results[bi].selected, 'ref', ref.res[bi].sel, 'ringLen', ref.res[bi].ring.length);
      fails++;
    }
  }
}
console.log(`${runs} runs, ${fails} failures`);
process.exit(fails ? 1 : 0);
