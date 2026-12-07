import fs from 'node:fs';
import { normalizeDoc, solve } from './solver.mjs';
const raw = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { doc, errors } = normalizeDoc(raw);
if (errors.length) { console.log('ERRORS', errors); process.exit(1); }
const ti = process.argv[3] ? +process.argv[3] : 2;
const rl = process.argv[4] ? +process.argv[4] : doc.ringLimit;
const bt = process.argv[5] ? +process.argv[5] : doc.blockTolerance;
console.log('config ring', rl, 'block', bt);
const r = solve(doc, ti, rl, bt);
console.log('shotRun', r.shotRun, 'candIdx', r.candidateIdx);
for (const b of r.results) {
  console.log('block pts', b.pts.length, b.bbox, 'ring', b.ring.length, 'ranked', b.ranked.length, 'selected', b.selected);
  for (const c of b.candidates) {
    console.log(`  cand ${c.index} d=${c.distance} cov=${c.coverageOk} ring=${c.ringSum}(${c.ringMean.toFixed(2)}) pass=${c.ringPass} elig=${c.eligible} supports=[${c.supporters}] rank=${c.rank} sel=${c.selected} reason=${c.reason}`);
  }
}
console.log(r.stats);
const W = doc.width, H = doc.height;
console.log('--- corrected ---');
for (let y = 0; y < H; y++) console.log([...r.corrected].slice(y*W,(y+1)*W).map(v=>String(v).padStart(3)).join(' '));
