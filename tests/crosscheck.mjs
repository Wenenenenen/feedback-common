import { analyze, validateRecords } from '../src/core.mjs';

let seed = 123456789;
function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
const pick = (a) => a[Math.floor(rnd() * a.length)];

function bruteBatch(b, scored) {
  const fixedIdx = [], freeIdx = [];
  b.trials.forEach((t, i) => (t.fixed ? fixedIdx : freeIdx).push(i));
  const atruth = new Map();
  fixedIdx.forEach((i) => atruth.set(i, b.trials[i].truth));
  const kFree = b.aCount - fixedIdx.filter((i) => b.trials[i].truth === 'A').length;
  const maxHits = scored.reduce((s, on, i) => {
    if (!on || b.trials[i].guess === null) return s;
    return s + (b.trials[i].guess === 'A' ? 1 : 0) + (b.trials[i].guess === 'B' ? 1 : 0);
  }, 0);
  const counts = new Array(b.trials.length + 1).fill(0n);
  function rec(pos, aUsed) {
    if (pos === freeIdx.length) {
      if (aUsed !== kFree) return;
      let hits = 0;
      b.trials.forEach((t, i) => {
        if (!scored[i] || t.guess === null) return;
        const truth = t.fixed ? t.truth : atruth.get(i);
        if (t.guess === truth) hits++;
      });
      counts[hits] += 1n;
      return;
    }
    const i = freeIdx[pos];
    const remain = freeIdx.length - pos - 1;
    for (const v of ['A', 'B']) {
      const used = aUsed + (v === 'A' ? 1 : 0);
      if (used > kFree || kFree - used > remain) continue;
      atruth.set(i, v);
      rec(pos + 1, used);
    }
  }
  rec(0, 0);
  return { counts, maxHits };
}

function bruteTotal(bs, masks) {
  let dist = [1n];
  for (let bi = 0; bi < bs.length; bi++) {
    const { counts } = bruteBatch(bs[bi], masks[bi]);
    const next = new Array(dist.length + counts.length - 1).fill(0n);
    for (let i = 0; i < dist.length; i++) for (let j = 0; j < counts.length; j++) next[i + j] += dist[i] * counts[j];
    dist = next;
  }
  return dist;
}

let cases = 0, fails = 0;
for (let c = 0; c < 500; c++) {
  const nb = 1 + Math.floor(rnd() * 3);
  const batches = [];
  const masksRaw = [];
  for (let bi = 0; bi < nb; bi++) {
    const n = 1 + Math.floor(rnd() * 8);
    const trials = [];
    for (let i = 0; i < n; i++) {
      trials.push({
        truth: pick(['A', 'B']),
        guess: pick(['A', 'B', 'A', 'B', null]),
        fixed: rnd() < 0.25,
      });
    }
    // choose aCount consistent with A count among all slots
    const aTruthCount = trials.filter((t) => t.truth === 'A').length;
    batches.push({ id: 'b' + bi, aCount: aTruthCount, trials: pick([true, false]) ? trials : trials });
    masksRaw.push(trials.map(() => rnd() < 0.85));
  }
  const rec = { batches };
  const v = validateRecords(rec);
  if (v.errors.length) { console.log('unexpected validation errors', v.errors); fails++; continue; }
  const res = analyze(v.batches, masksRaw);
  if (!res.ok) { console.log('not ok'); fails++; continue; }
  const brute = bruteTotal(v.batches, masksRaw);
  // per-score
  let bad = false;
  let bruteTotalSum = brute.reduce((s, x) => s + x, 0n);
  if (bruteTotalSum !== res.denominator) { bad = true; console.log('denom mismatch', bruteTotalSum, res.denominator); }
  for (let s = 0; s <= res.E; s++) {
    const exp = s < brute.length ? brute[s] : 0n;
    const got = res.rows.find((r) => r.score === s).count;
    if (exp !== got) { bad = true; console.log('score mismatch', c, s, exp, got); break; }
  }
  // observed & ge
  let obs = 0;
  let observed = 0;
  v.batches.forEach((b, bi) => b.trials.forEach((t, i) => { if (masksRaw[bi][i] && t.guess !== null && t.guess === t.truth) observed++; }));
  if (observed !== res.observed) { bad = true; console.log('observed mismatch'); }
  let ge = 0n; for (let s = observed; s < brute.length; s++) ge += brute[s];
  if (ge !== res.geCount) { bad = true; console.log('ge mismatch', ge, res.geCount); }
  // cross-check sum of rows == denom
  const rowSum = res.rows.reduce((s, r) => s + r.count, 0n);
  if (rowSum !== res.denominator) { bad = true; console.log('row sum mismatch'); }
  if (bad) fails++; else cases++;
}
console.log(`exact cross-check: ${cases} cases passed, ${fails} failed`);

// Validation: mismatch of truth count vs preset
const bad1 = { batches: [{ id: 'x', aCount: 2, trials: [{ truth: 'B', guess: 'B', fixed: false }, { truth: 'B', guess: null, fixed: false }, { truth: 'A', guess: 'A', fixed: false }] }] };
const vb = validateRecords(bad1);
console.log('mismatch detected:', JSON.stringify(vb.errors));

// scoring masks: unchecked slots still occupy allocation slots
const rec2 = { batches: [{ id: 'q', aCount: 1, trials: [{ truth: 'A', guess: 'A', fixed: true }, { truth: 'B', guess: 'A', fixed: false }, { truth: 'B', guess: null, fixed: false }] }] };
const v2 = validateRecords(rec2);
const r2a = analyze(v2.batches, [[true, true, false]]);
const r2b = analyze(v2.batches, [[true, false, true]]);
console.log('scored-only-cancel:', r2a.denominator.toString(), r2b.denominator.toString(), '(should both be C(2,0)=1)');
console.log('csv sample:\n' + r2a.csv);

// sample case
import fs from 'fs';
const sample = JSON.parse(fs.readFileSync('/tmp/abx_samples/trials.json', 'utf8'));
const v3 = validateRecords(sample);
console.log('sample errors:', v3.errors.length);
const r3 = analyze(v3.batches);
console.log('sample observed', r3.observed, 'E', r3.E, 'denom', r3.denominator.toString(), 'ge', r3.geFraction);
console.log(r3.csv);
console.log(r3.batches.map(b=>({id:b.id,n:b.n,aCount:b.aCount,fixed:b.fixedCount,fixedA:b.fixedA,free:b.freeSlots,kFree:b.kFree,active:b.active,maxHits:b.maxHits,denomText:b.denomText})).join('\n'));
