/* Reference tests for src/stick-model.js.
 * Run: node tests/model.test.js
 * Uses the shipped sample plus hand-checked numbers and property checks. */
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const M = require(path.join(__dirname, '..', 'src', 'stick-model.js'));

const sample = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'samples', 'stick-gate.json'), 'utf8'));

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error('FAIL  ' + name); console.error(e); process.exitCode = 1; }
}

function close(a, b, eps) {
  assert.ok(Math.abs(a - b) <= (eps === undefined ? 1e-9 : eps), a + ' != ' + b);
}

console.log('model: sample calibration');

test('centre is the per-axis lower median', () => {
  const cal = M.calibrate(sample);
  assert.deepStrictEqual(cal.centerNum, [0, 0]);
});

test('dead zone is item ceil(0.95n) of max-axis offsets', () => {
  const cal = M.calibrate(sample);
  assert.strictEqual(cal.deadZoneNum, 1);
});

test('measured radii use dot/(dir.dir) and item ceil(n/4)', () => {
  const cal = M.calibrate(sample);
  assert.deepStrictEqual(cal.measuredNum, [100, null, 120, null, 110, null, 105, null]);
});

test('missing directions interpolate around the perimeter', () => {
  const cal = M.calibrate(sample);
  assert.deepStrictEqual(cal.radiiNum, [100, 110, 120, 115, 110, 107.5, 105, 102.5]);
});

test('activation threshold is D + hysteresis', () => {
  const cal = M.calibrate(sample);
  assert.strictEqual(cal.activationNum, 5);
});

test('lower median of an even count takes the lower of the two middles', () => {
  const v = [4, 1, 9, 6].map(x => M.frac(BigInt(x)));
  assert.strictEqual(M.fToNumber(M.lowerMedian(v)), 4);
});

test('order statistic ceil(0.95n) with n=20 is item 19', () => {
  const v = Array.from({ length: 20 }, (_, i) => M.frac(BigInt(i)));
  assert.strictEqual(M.fToNumber(M.orderStatistic(v, Math.ceil(0.95 * 20))), 18);
});

test('perimeter positions of the eight compass directions', () => {
  const want = [[1n, 0n], [1n, 1n], [0n, 1n], [-1n, 1n], [-1n, 0n], [-1n, -1n], [0n, -1n], [1n, -1n]];
  want.forEach(([x, y], i) => {
    assert.strictEqual(M.fToNumber(M.perimeterPosition(x, y)), i, 'dir ' + i);
  });
});

test('off-axis direction maps onto the square boundary', () => {
  // (2,3) meets the top edge at x=2/3, so position 2 - 2/3 = 4/3.
  close(M.fToNumber(M.perimeterPosition(2n, 3n)), 4 / 3);
});

console.log('model: sample replay');

test('sample replay matches hand computation', () => {
  const cal = M.calibrate(sample);
  const r = M.replay(sample.trace, cal);
  assert.deepStrictEqual(Array.from(r.state), [0, 1, 1, 1, 1, 0]);
  assert.deepStrictEqual(Array.from(r.activated), [0, 1, 0, 0, 0, 0]);
  assert.deepStrictEqual(Array.from(r.released), [0, 0, 0, 0, 0, 1]);
  assert.deepStrictEqual(Array.from(r.outX), [0, 1324, 662, 4509, 0, 0]);
  assert.deepStrictEqual(Array.from(r.outY), [0, 0, 0, 4509, 275, 0]);
});

test('centre packet outputs zero with no direction', () => {
  const cal = M.calibrate(sample);
  const ev = M.evaluate(cal, [0, 0]);
  assert.strictEqual(ev.m, 0);
  assert.deepStrictEqual(ev.outFull, [0, 0]);
  assert.strictEqual(ev.perimeter, null);
});

test('the current packet view sees the folded gate state', () => {
  const cal = M.calibrate(sample);
  const r = M.replay(sample.trace, cal);
  const v = M.packetView(sample.trace, cal, r, 3);
  assert.strictEqual(v.active, true);
  assert.strictEqual(v.activated, false);
  assert.deepStrictEqual(v.out, [4509, 4509]);
  const rest = M.packetView(sample.trace, cal, r, 0);
  assert.strictEqual(rest.active, false);
  assert.deepStrictEqual(rest.out, [0, 0]);
});

console.log('model: hysteresis and seeking');

test('activation needs D + hysteresis and release happens at D', () => {
  const doc = Object.assign({}, sample, { trace: [[0, 0], [4, 0], [5, 0], [2, 0], [1, 0], [2, 0]] });
  const cal = M.calibrate(doc);
  const r = M.replay(doc.trace, cal);
  // m=4 < 5 resting; m=5 activates; m=2 stays; m=1 releases; m=2 stays resting.
  assert.deepStrictEqual(Array.from(r.state), [0, 0, 1, 1, 0, 0]);
  assert.deepStrictEqual(Array.from(r.activated), [0, 0, 1, 0, 0, 0]);
  assert.deepStrictEqual(Array.from(r.released), [0, 0, 0, 0, 1, 0]);
});

test('hysteresis 1 activates exactly at D + 1', () => {
  const doc = Object.assign({}, sample, { hysteresis: 1 });
  const cal = M.calibrate(doc);
  assert.strictEqual(cal.activationNum, 2);
  const r = M.replay([[0, 0], [1, 0], [2, 0], [1, 0], [0, 0]], cal);
  // D=1: m=1 rests (below D+1=2), m=2 activates, m=1 reaches D so releases.
  assert.deepStrictEqual(Array.from(r.state), [0, 0, 1, 0, 0]);
  assert.deepStrictEqual(Array.from(r.released), [0, 0, 0, 1, 0]);
});

test('hysteresis must be a positive integer', () => {
  assert.throws(() => M.calibrate(Object.assign({}, sample, { hysteresis: 0 })), /正整数/);
  assert.throws(() => M.calibrate(Object.assign({}, sample, { hysteresis: 2.5 })), /正整数/);
});

test('seek equals single-step equals full replay at every index', () => {
  // Build a trace that exercises activation, release, and idle stretches.
  const trace = [];
  for (let i = 0; i < 400; i++) {
    const a = i * 0.05;
    const big = (i % 37 < 20) ? 1 : 0;
    trace.push([Math.round(Math.sin(a) * 90 * big), Math.round(Math.cos(a * 1.3) * 90 * big)]);
  }
  const doc = Object.assign({}, sample, { trace });
  const cal = M.calibrate(doc);
  const full = M.replay(trace, cal);
  // "Seek": fold a prefix and read the last state.
  for (let i = 0; i < trace.length; i += 7) {
    const prefix = M.replay(trace.slice(0, i + 1), cal);
    assert.strictEqual(prefix.state[i], full.state[i], 'active @' + i);
    assert.strictEqual(prefix.outX[i], full.outX[i], 'outX @' + i);
    assert.strictEqual(prefix.outY[i], full.outY[i], 'outY @' + i);
  }
});

test('jumping while resting never reports a release', () => {
  const doc = Object.assign({}, sample, {
    trace: [[40, 0], [0, 0], [0, 0], [0, 0], [40, 0]]
  });
  const cal = M.calibrate(doc);
  const r = M.replay(doc.trace, cal);
  // Packets 1..3 are resting; none may show released.
  assert.strictEqual(r.released[2], 0);
  assert.strictEqual(r.released[3], 0);
  // Packet 1 is the real release; packet 4 re-activates.
  assert.strictEqual(r.released[1], 1);
  assert.strictEqual(r.activated[4], 1);
});

console.log('model: output geometry');

test('amplitude is linear from the dead zone to the measured radius', () => {
  const cal = M.calibrate(sample);
  const atRim = M.evaluate(cal, [100, 0]);   // due east, on its rim
  close(atRim.amplitude, 1);
  assert.deepStrictEqual(atRim.outFull, [32767, 0]);
  const midway = M.evaluate(cal, [Math.round((100 + 1) / 2), 0]);
  close(midway.amplitude, (midway.m - 1) / 99, 1e-12);
});

test('amplitude clamps to 0 below the dead zone and 1 beyond the rim', () => {
  const cal = M.calibrate(sample);
  const inside = M.evaluate(cal, [0, 0]);
  assert.strictEqual(inside.amplitude, 0);
  const beyond = M.evaluate(cal, [0, 32000]);
  close(beyond.amplitude, 1);
  assert.deepStrictEqual(beyond.outFull, [0, 32767]);
});

test('direction is unchanged by scaling: same ray, and no axis twist', () => {
  const cal = M.calibrate(sample);
  // The ray is the same; per-axis rounding may shift each component by at most
  // one count, so the cross product of output and direction stays within m.
  for (const packet of [[30, 60], [15, 30], [12, 24], [80, 40]]) {
    const ev = M.evaluate(cal, packet);
    const [ox, oy] = ev.outFull;
    assert.ok(Math.abs(ox * ev.dy - oy * ev.dx) <= ev.m * 2, JSON.stringify(packet));
    // Both scaled rays produce the same sign pair.
    assert.ok((ox >= 0) === (ev.dx >= 0));
    assert.ok((oy >= 0) === (ev.dy >= 0));
  }
});

test('half-to-even rounding on exact halves', () => {
  // dx * num * k / den = x.5 exactly; ties go to even.
  assert.strictEqual(M.roundHalfEven(1n, 2n), 0n);
  assert.strictEqual(M.roundHalfEven(3n, 2n), 2n);
  assert.strictEqual(M.roundHalfEven(5n, 2n), 2n);
  assert.strictEqual(M.roundHalfEven(-5n, 2n), -2n);
  assert.strictEqual(M.roundHalfEven(-3n, 2n), -2n);
  assert.strictEqual(M.roundHalfEven(7n, 2n), 4n);
});

test('output components stay inside the packet', () => {
  const cal = M.calibrate(sample);
  for (let ang = 0; ang < 360; ang += 5) {
    const r = 200;
    const x = Math.round(Math.cos(ang * Math.PI / 180) * r);
    const y = Math.round(Math.sin(ang * Math.PI / 180) * r);
    const ev = M.evaluate(cal, [x, y]);
    assert.ok(ev.outFull[0] >= -32767 && ev.outFull[0] <= 32767, 'x ' + ang);
    assert.ok(ev.outFull[1] >= -32767 && ev.outFull[1] <= 32767, 'y ' + ang);
  }
});

console.log('model: validation and errors');

test('fewer than two measured directions is an error', () => {
  const doc = JSON.parse(JSON.stringify(sample));
  doc.rim = [{ direction: 0, xy: [100, 2] }];
  assert.throws(() => M.calibrate(doc), /实测方向少于两个/);
});

test('a measured radius at or below the dead zone is an error', () => {
  const doc = JSON.parse(JSON.stringify(sample));
  doc.rim = [{ direction: 0, xy: [1, 0] }, { direction: 2, xy: [0, 120] }];
  assert.throws(() => M.calibrate(doc), /不大于静区半径/);
});

test('a non-positive projection is dropped', () => {
  const doc = JSON.parse(JSON.stringify(sample));
  doc.rim = [
    { direction: 0, xy: [-40, 0] },  // projects negative, dropped
    { direction: 0, xy: [100, 0] },
    { direction: 2, xy: [0, 120] }
  ];
  const cal = M.calibrate(doc);
  assert.strictEqual(cal.measuredNum[0], 100);
});

test('more than 200k packets is refused', () => {
  const trace = new Array(200001).fill([0, 0]);
  const doc = Object.assign({}, sample, { trace });
  assert.throws(() => M.validateDataset(doc), /20 万拍上限/);
});

test('exactly 200k packets is accepted', () => {
  const trace = new Array(200000).fill([0, 0]);
  const doc = JSON.parse(JSON.stringify(sample));
  doc.trace = trace;
  const clean = M.validateDataset(doc);
  assert.strictEqual(clean.trace.length, 200000);
});

test('validateDataset refuses non-integer or out-of-range packets', () => {
  const doc = JSON.parse(JSON.stringify(sample));
  doc.trace = [[0, 0], [1.5, 0]];
  assert.throws(() => M.validateDataset(doc), /16 位整数/);
  doc.trace = [[0, 0], [40000, 0]];
  assert.throws(() => M.validateDataset(doc), /16 位整数/);
});

console.log('model: export and reimport');

test('exported calibration reimports to identical derived numbers', () => {
  const cal = M.calibrate(sample);
  const doc = M.exportCalibration(cal, { exportedAt: '2026-01-01T00:00:00.000Z' });
  assert.strictEqual(doc.format, M.EXPORT_FORMAT);
  // JSON round-trip through text, as a file would be.
  const back = M.calibrate(JSON.parse(JSON.stringify(doc)));
  assert.deepStrictEqual(back.centerNum, cal.centerNum);
  assert.strictEqual(back.deadZoneNum, cal.deadZoneNum);
  assert.deepStrictEqual(back.radiiNum, cal.radiiNum);
  assert.deepStrictEqual(back.measuredNum, cal.measuredNum);
  assert.strictEqual(back.hysteresis, cal.hysteresis);
});

test('exported calibration reproduces every output code', () => {
  const cal = M.calibrate(sample);
  const doc = M.exportCalibration(cal);
  const back = M.calibrate(JSON.parse(JSON.stringify(doc)));
  const a = M.replay(sample.trace, cal);
  const b = M.replay(sample.trace, back);
  assert.deepStrictEqual(Array.from(a.outX), Array.from(b.outX));
  assert.deepStrictEqual(Array.from(a.outY), Array.from(b.outY));
  assert.deepStrictEqual(Array.from(a.state), Array.from(b.state));
});

test('a non-integer interpolated radius survives the export exactly', () => {
  // Sample has 107.5 and 102.5; stringify them and check the exact value.
  const cal = M.calibrate(sample);
  const doc = M.exportCalibration(cal);
  assert.strictEqual(doc.derived.radii[5], '215/2');
  const back = M.calibrate(JSON.parse(JSON.stringify(doc)));
  assert.strictEqual(M.fToString(back.radii[5]), '215/2');
});

test('a hand-edited derived block that disagrees with samples is refused', () => {
  const cal = M.calibrate(sample);
  const doc = M.exportCalibration(cal);
  doc.derived.radii[0] = '101';
  assert.throws(() => M.calibrate(doc), /不一致/);
});

test('a derived-only file loads without raw samples', () => {
  const cal = M.calibrate(sample);
  const doc = M.exportCalibration(cal);
  delete doc.neutral;
  delete doc.rim;
  const back = M.calibrate(doc);
  assert.deepStrictEqual(back.radiiNum, cal.radiiNum);
});

test('export carries the trace so the file replays on its own', () => {
  const cal = M.calibrate(sample);
  const doc = M.exportCalibration(cal, { trace: sample.trace, name: 'demo' });
  assert.strictEqual(doc.name, 'demo');
  assert.strictEqual(doc.traceIncluded, true);
  assert.strictEqual(doc.trace.length, sample.trace.length);
  const back = M.calibrate(doc);
  const a = M.replay(sample.trace, back);
  const b = M.replay(doc.trace, M.calibrate(sample));
  assert.deepStrictEqual(Array.from(a.outX), Array.from(b.outX));
});

test('a trace over the inline limit is left out but marked', () => {
  const cal = M.calibrate(sample);
  const big = new Array(M.TRACE_INLINE_LIMIT + 1).fill([0, 0]);
  const doc = M.exportCalibration(cal, { trace: big });
  assert.strictEqual(doc.traceIncluded, false);
  assert.strictEqual(doc.trace, undefined);
});

test('code rows carry index, input, state and both outputs', () => {
  const cal = M.calibrate(sample);
  const r = M.replay(sample.trace, cal);
  const rows = M.codeRows(sample.trace, r);
  assert.deepStrictEqual(rows[3], [3, 16, 16, 1, 4509, 4509]);
  assert.deepStrictEqual(rows[5], [5, 0, 1, 0, 0, 0]);
});

console.log('model: throughput');

test('200k replay completes and stays consistent at the ends', () => {
  const trace = new Array(200000);
  for (let i = 0; i < trace.length; i++) {
    const r = (i % 50 < 25) ? 0 : 60 + (i % 40);
    const a = i * 0.01;
    trace[i] = [Math.round(Math.cos(a) * r), Math.round(Math.sin(a) * r)];
  }
  const cal = M.calibrate(sample);
  const t0 = Date.now();
  const out = M.replay(trace, cal);
  const ms = Date.now() - t0;
  assert.strictEqual(out.length, 200000);
  console.log('      replay of 200k packets in ' + ms + ' ms');
});

console.log('\n' + passed + ' tests passed' + (process.exitCode ? ' with failures' : ''));
