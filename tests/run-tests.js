/* Node test harness for rng-core.js */
const assert = require('assert');
const Core = require('../src/rng-core.js');

const M64 = (1n << 64n) - 1n;
const step = x => { x ^= (x << 13n) & M64; x ^= x >> 7n; x ^= (x << 17n) & M64; return x & M64; };
const toWords = b => [Number(b & 0xffffffffn) >>> 0, Number(b >> 32n) >>> 0];
const toBig = ([lo, hi]) => (BigInt(hi) << 32n) | BigInt(lo);
const eng = Core.engine();

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
function recordFor(seed, draw, maskBig) {
  const dLo = Number(draw & 0xffffffffn) >>> 0, dHi = Number(draw >> 32n) >>> 0;
  const st = eng.advance(...toWords(seed), dLo, dHi);
  const val = toBig(st) & maskBig;
  return {
    valid: true, index: 0,
    dLo, dHi,
    maskLo: Number(maskBig & 0xffffffffn) >>> 0, maskHi: Number(maskBig >> 32n) >>> 0,
    valLo: Number(val & 0xffffffffn) >>> 0, valHi: Number(val >> 32n) >>> 0,
    maskText: Core.hex16(Number(maskBig & 0xffffffffn) >>> 0, Number(maskBig >> 32n) >>> 0),
    valueText: Core.hex16(Number(val & 0xffffffffn) >>> 0, Number(val >> 32n) >>> 0),
    drawText: draw.toString()
  };
}

console.log('xorshift engine');
test('one step matches bigint', () => {
  let x = 0xdeadbeefcafef00dn;
  const w = Core.stepW(...toWords(x));
  assert.strictEqual(toBig(w), step(x));
});
test('advance matches naive for d<=4096', () => {
  const x = 0x0123456789abcdefn;
  let y = x;
  for (let d = 0; d <= 4096; d += 97) {
    assert.strictEqual(toBig(eng.advance(...toWords(x), d, 0)), y, 'd=' + d);
    for (let k = 0; k < 97; k++) y = step(y);
  }
});
test('advance composes: advance(a+b) == advance(b) after advance(a)', () => {
  const x = 0xfeedfacecafebeefn;
  const a = 123456789012n, b = 987654321098n;
  const wa = toWords(a), wb = toWords(b);
  const mid = eng.advance(...toWords(x), ...wa);
  const both = eng.advance(...toWords(x), ...toWords(a + b));
  assert.strictEqual(toBig(eng.advance(...mid, ...wb)), toBig(both));
});
test('row functional matches state bit at huge draw', () => {
  const x = 0x0f1e2d3c4b5a6978n;
  const d = 1000000000000000000n;
  const dw = toWords(d);
  const st = eng.advance(...toWords(x), ...dw);
  for (let b = 0; b < 64; b++) {
    const r = eng.row(...dw, b);
    assert.strictEqual(Core.parity2((r[0] & toWords(x)[0]) >>> 0, (r[1] & toWords(x)[1]) >>> 0),
      Number((toBig(st) >> BigInt(b)) & 1n), 'bit ' + b);
  }
});
test('row functional is linear and dual to a single-bit state', () => {
  const d = toWords(777n);
  const a = 0xaaaa5555aaaa5555n, b = 0x0f0ff0f00f0ff0f0n;
  for (let bit = 0; bit < 64; bit++) {
    const ra = eng.row(...d, bit);
    const sa = toBig(eng.advance(...toWords(a), ...d));
    const sb = toBig(eng.advance(...toWords(b), ...d));
    const sab = toBig(eng.advance(...toWords(a ^ b), ...d));
    const pa = Core.parity2((ra[0] & toWords(a)[0]) >>> 0, (ra[1] & toWords(a)[1]) >>> 0);
    const pb = Core.parity2((ra[0] & toWords(b)[0]) >>> 0, (ra[1] & toWords(b)[1]) >>> 0);
    const pab = Core.parity2((ra[0] & toWords(a ^ b)[0]) >>> 0, (ra[1] & toWords(a ^ b)[1]) >>> 0);
    assert.strictEqual(pa, Number((sa >> BigInt(bit)) & 1n));
    assert.strictEqual(pb, Number((sb >> BigInt(bit)) & 1n));
    assert.strictEqual(pab, Number((sab >> BigInt(bit)) & 1n));
    assert.strictEqual(pab, pa ^ pb);
  }
});

console.log('parsing');
test('valid sample parses', () => {
  const out = Core.parseInput(JSON.stringify({ observations: [
    { draw: '1', mask: '00000000000000ff', value: '0000000000000041' },
    { draw: '0', mask: '000000000000000f', value: '0000000000000001' }
  ], queries: ['0', '1'] }));
  assert.strictEqual(out.stats.valid, 2);
  assert.strictEqual(out.queries.length, 2);
  assert.strictEqual(out.queries[0].text, '0');
});
test('bad fields are located, others survive', () => {
  const out = Core.parseInput(JSON.stringify({ observations: [
    { draw: '5', mask: '00000000000000ff', value: '0000000000000041' },
    { draw: 7, mask: '00000000000000ff', value: '0000000000000041' },
    { draw: '5', mask: 'ff', value: '0000000000000041' },
    { draw: '5', mask: '00000000000000ff', value: 'zz00000000000041' },
    { draw: '1000000000000000001', mask: '00000000000000ff', value: '0000000000000041' },
    { draw: '6', mask: '00000000000000ff', value: '0000000000000041' }
  ], queries: ['3', 'x', '1000000000000000001'] }));
  assert.strictEqual(out.stats.valid, 2);
  assert.strictEqual(out.records[1].errors[0].field, 'draw');
  assert.strictEqual(out.records[2].errors[0].field, 'mask');
  assert.strictEqual(out.records[3].errors[0].field, 'value');
  assert.strictEqual(out.records[4].errors[0].field, 'draw');
  assert.strictEqual(out.queries[1].valid, false);
  assert.strictEqual(out.queries[2].valid, false);
});
test('out of mask bits warn but parse', () => {
  const out = Core.parseInput(JSON.stringify({ observations: [
    { draw: '1', mask: '0000000000000001', value: '0000000000000003' }
  ], queries: [] }));
  assert.strictEqual(out.stats.valid, 1);
  assert.ok(out.records[0].warnings.length > 0);
});

console.log('solving');
const SEED = 0x0123456789abcdefn;
test('full-width observations pin the seed', () => {
  const recs = [];
  for (let i = 0; i < 3; i++) { const r = recordFor(SEED, BigInt(i * 333 + 1), M64); r.index = i; recs.push(r); }
  const res = Core.solve(recs);
  assert.strictEqual(res.rank, 64);
  assert.strictEqual(res.contradiction, null);
  assert.strictEqual(toBig(res.P), SEED);
});
test('independently generated constraints all hold', () => {
  const recs = [];
  for (let i = 0; i < 300; i++) { const r = recordFor(SEED, BigInt(i * 7919 + 11), 0xffffn); r.index = i; recs.push(r); }
  const res = Core.solve(recs);
  assert.strictEqual(res.contradiction, null);
  assert.ok(res.rank > 12);
  for (const r of recs) {
    const v = toBig(eng.advance(res.P[0], res.P[1], r.dLo, r.dHi));
    assert.strictEqual(v & ((BigInt(r.maskHi) << 32n) | BigInt(r.maskLo)), (BigInt(r.valHi) << 32n) | BigInt(r.valLo));
  }
});
test('contradiction points at the right record and bit', () => {
  const recs = [];
  for (let i = 0; i < 5; i++) { const r = recordFor(SEED, BigInt(i), M64); r.index = i; recs.push(r); }
  const bad = recordFor(SEED ^ 1n, 6n, M64); bad.index = 5;
  recs.push(bad);
  for (let i = 0; i < 4; i++) { const r = recordFor(SEED, BigInt(7 + i), M64); r.index = 6 + i; recs.push(r); }
  const res = Core.solve(recs);
  assert.ok(res.contradiction, 'expected contradiction');
  assert.strictEqual(res.contradiction.index, 5);
  assert.strictEqual(res.processed, 6);
});
test('contradiction inside a partly-new record is atomic', () => {
  // One record whose low 8 bits match and high 8 bits do not: the record
  // adds constraints then conflicts; solving must stop there.
  const recs = [];
  for (let i = 0; i < 3; i++) { const r = recordFor(SEED, BigInt(i), M64 & ~0xffn); r.index = i; recs.push(r); }
  const st = eng.advance(...toWords(SEED), 3, 0);
  const good = toBig(st) & 0xffffn;
  const badVal = (good & 0xffn) | ((good ^ 0x100n) & 0xff00n);
  recs.push({
    valid: true, index: 3, dLo: 3, dHi: 0,
    maskLo: 0xffff, maskHi: 0,
    valLo: Number(badVal & 0xffffn) >>> 0, valHi: 0,
    maskText: '000000000000ffff', valueText: Core.hex16(0, 0), drawText: '3'
  });
  const res = Core.solve(recs);
  assert.ok(res.contradiction);
  assert.strictEqual(res.contradiction.index, 3);
});
test('reordered records give the same rank', () => {
  const recs = [];
  for (let i = 0; i < 60; i++) { const r = recordFor(SEED, BigInt(i * 13), 0xffffffn); r.index = i; recs.push(r); }
  const a = Core.solve(recs);
  const shuffled = recs.slice().reverse();
  const b = Core.solve(shuffled);
  assert.strictEqual(a.rank, b.rank);
  assert.strictEqual(a.freeDims, b.freeDims);
});
test('duplicate records add nothing', () => {
  const r = recordFor(SEED, 42n, 0xffffn);
  const recs = [r, Object.assign({}, r), Object.assign({}, r)];
  const res = Core.solve(recs);
  assert.strictEqual(res.countNew, 1);
  assert.strictEqual(res.countDup, 2);
});

console.log('queries and witnesses');
test('unknown bit yields two states that both satisfy observations', () => {
  const recs = [];
  for (let i = 0; i < 4; i++) { const r = recordFor(SEED, BigInt(i), 0xffffn); r.index = i; recs.push(r); }
  const res = Core.solve(recs);
  Core.attachRecords(res, recs);
  assert.ok(res.freeDims > 0);
  const info = Core.inspect(res, 99, 0);
  let bit = -1;
  for (let b = 0; b < 64; b++) if (!info.determined[b]) { bit = b; break; }
  assert.ok(bit >= 0, 'expected an unknown bit');
  const w = Core.witness(res, info, bit);
  assert.ok(w);
  assert.ok(w.verify.ok);
  const s1 = Core.stateAt(w.first.lo, w.first.hi, 99, 0);
  const s2 = Core.stateAt(w.second.lo, w.second.hi, 99, 0);
  assert.notStrictEqual(toBig([s1[0], s1[1]]), toBig([s2[0], s2[1]]), 'states equal?!');
  assert.strictEqual(((s1[0] >>> bit) & 1) !== ((s2[0] >>> bit) & 1) || bit >= 32, true);
  // exact bit check
  const b1 = bit < 32 ? (s1[0] >>> bit) & 1 : (s1[1] >>> (bit - 32)) & 1;
  const b2 = bit < 32 ? (s2[0] >>> bit) & 1 : (s2[1] >>> (bit - 32)) & 1;
  assert.notStrictEqual(b1, b2);
});
test('determined bits have no witness', () => {
  const recs = [];
  for (let i = 0; i < 8; i++) { const r = recordFor(SEED, BigInt(i), M64); r.index = i; recs.push(r); }
  const res = Core.solve(recs);
  Core.attachRecords(res, recs);
  const info = Core.inspect(res, 12345, 0);
  assert.strictEqual(info.known, 64);
  assert.strictEqual(Core.witness(res, info, 5), null);
});
test('sample-solved states reproduce every observation', () => {
  const input = JSON.stringify({ observations: [
    { draw: '1', mask: '00000000000000ff', value: '0000000000000041' },
    { draw: '0', mask: '000000000000000f', value: '0000000000000001' }
  ], queries: ['0', '1'] });
  const parsed = Core.parseInput(input);
  const res = Core.solve(parsed.records);
  Core.attachRecords(res, parsed.records);
  assert.strictEqual(res.contradiction, null);
  assert.strictEqual(res.rank, 12);
  const v = Core.verifyStates(res, [res.P]);
  assert.strictEqual(v.ok, true);
  const info0 = Core.inspect(res, 0, 0);
  assert.strictEqual(info0.known, 9);
});

console.log('performance');
test('30k sparse records solve well under 8s', () => {
  const recs = [];
  const N = 30000;
  let s = 0x9e3779b97f4a7c15n;
  for (let i = 0; i < N; i++) {
    // spread draws up to 1e18, 16-bit masks
    s = step(s);
    const draw = (s % 1000000000000000000n);
    const mask = 0xffffn << BigInt((i * 7) % 48);
    const r = recordFor(SEED, draw, mask);
    r.index = i; recs.push(r);
  }
  const t0 = Date.now();
  const res = Core.solve(recs);
  const ms = Date.now() - t0;
  console.log('       ' + N + ' records: ' + ms + 'ms, rank ' + res.rank + ', contradiction ' + (res.contradiction ? 'at #' + res.contradiction.index : 'none'));
  assert.strictEqual(res.contradiction, null);
  assert.ok(ms < 8000, 'took ' + ms + 'ms');
});
test('30k records mostly constraining for a while', () => {
  // Keep masks small so rank fills slowly, then many records test the
  // rank-64 fast path.
  const recs = [];
  for (let i = 0; i < 30000; i++) {
    const draw = BigInt(i) * 123456789n;
    const mask = (1n << 8n) - 1n;
    const r = recordFor(SEED, draw, mask);
    r.index = i; recs.push(r);
  }
  const t0 = Date.now();
  const res = Core.solve(recs);
  const ms = Date.now() - t0;
  console.log('       ' + ms + 'ms, rank ' + res.rank + ', dup ' + res.countDup);
  assert.strictEqual(res.contradiction, null);
  assert.ok(ms < 8000);
});

test('verifyStates enforces the mask on both sides', () => {
  const recs = [];
  for (let i = 0; i < 3; i++) { const r = recordFor(SEED, BigInt(i), M64 & ~0xffn); r.index = i; recs.push(r); }
  // Out-of-mask bits set in value must be ignored on both sides.
  const low = toBig(eng.advance(...toWords(SEED), 3, 0)) & 0xffn;
  recs.push({
    valid: true, index: 3, dLo: 3, dHi: 0,
    maskLo: 0xff, maskHi: 0, valLo: Number(low | 0x100n) >>> 0, valHi: 0,
    maskText: '00000000000000ff', valueText: Core.hex16(0, 0), drawText: '3'
  });
  const res = Core.solve(recs);
  Core.attachRecords(res, recs);
  assert.strictEqual(res.contradiction, null);
  assert.strictEqual(Core.verifyStates(res, [res.P]).ok, true);
});
test('contradictory record is excluded from witness verification', () => {
  const seed = 0x2222333344445555n;
  const recs = [];
  for (let i = 0; i < 2; i++) { const r = recordFor(seed, BigInt(i), M64); r.index = i; recs.push(r); }
  const bad = recordFor(seed, 2n, M64); bad.index = 2; bad.valLo = (bad.valLo ^ 1) >>> 0;
  recs.push(bad);
  const res = Core.solve(recs);
  Core.attachRecords(res, recs);
  assert.ok(res.contradiction);
  assert.strictEqual(res.contradiction.index, 2);
  assert.strictEqual(Core.verifyStates(res, [res.P]).ok, true);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
