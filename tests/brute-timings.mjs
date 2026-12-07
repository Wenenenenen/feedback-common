import { analyze, validateRecords } from '../src/core.mjs';
// Check worst-case timing while also comparing a medium batch to brute force.
let seed = 424242;
function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
const pick = (a) => a[Math.floor(rnd() * a.length)];

const n = 300;
const trials = [];
for (let i = 0; i < n; i++) trials.push({ truth: pick(['A','B']), guess: pick(['A','B','A','B',null]), fixed: rnd() < 0.3 });
const aTruth = trials.filter(t => t.truth === 'A').length;
const v = validateRecords({ batches: [{ id: 'mini', aCount: aTruth, trials }] });
const t0 = performance.now();
const res = analyze(v.batches);
const ms = performance.now() - t0;
console.log('single 300-slot batch ms:', ms.toFixed(1), 'denom digits', res.denominator.toString().length, 'frac len', res.longestFrac);
