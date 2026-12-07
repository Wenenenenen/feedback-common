import { analyze, validateRecords, binomRow, bitLength } from '../src/core.mjs';

let seed = 987654321;
function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
const pick = (a) => a[Math.floor(rnd() * a.length)];
function mk(n, aCount) {
  const trials = [];
  for (let i = 0; i < n; i++) trials.push({ truth: i < aCount ? 'A' : 'B', guess: pick(['A','B',null]), fixed: false });
  // truth ordering doesn't matter mathematically; shuffle
  for (let i = trials.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [trials[i], trials[j]] = [trials[j], trials[i]]; }
  return { id: 's', aCount, trials };
}
const cases = {
  oneBig: [{ id: 'one', aCount: 600, trials: mk(1200, 600).trials.map(t => ({...t, id: undefined})) }],
  manyBatches: Array.from({length: 1200}, (_, i) => ({ id: 'b' + i, aCount: 0, trials: [{ truth: 'B', guess: pick(['A','B',null]), fixed: false }] })),
  skewed: [ { id: 'a', aCount: 3, trials: mk(600, 3).trials.map(t=>({...t})) }, { id: 'b', aCount: 9, trials: mk(600, 9).trials.map(t=>({...t})) } ],
  oneHugeBatch: [{ id: 'x', aCount: 0, trials: mk(1200, 0).trials.map(t => ({ truth: 'B', guess: 'A', fixed: false })) }],
};
for (const [name, raw] of Object.entries(cases)) {
  // fix possible dup truth ordering issues: recompute count of A actual
  raw.forEach(b => { b.aCount = b.trials.filter(t => t.truth === 'A').length; if (name === 'skewed') {} });
  const t0 = performance.now();
  const v = validateRecords({ batches: raw });
  const r = analyze(v.batches);
  const ms = performance.now() - t0;
  const stats = binomRow(1200)[600];
  console.log(name, 'errs=', v.errors.length, 'ok=', r.ok, 'E=', r.E, 'denomDigits=', r.denominator.toString().length, 'ge=', r.geFraction, 'maxFracLen=', r.longestFrac, 'ms=', ms.toFixed(1));
  if (name === 'oneBig') console.log('  C(1200,600) bits', bitLength(stats), 'approx', stats.toString().slice(0, 20) + '...');
}
