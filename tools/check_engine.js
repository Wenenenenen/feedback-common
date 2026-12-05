#!/usr/bin/env node
/* Cross-check the browser engine against the independent Python oracle and
 * run focused contract unit tests. Run: node tools/check_engine.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const DC = require('../engine.js');

const root = path.join(__dirname, '..');
const caseData = JSON.parse(fs.readFileSync(path.join(root, 'samples', 'diffuse-coating-cases.json'), 'utf8'));
const expectedExport = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample-export.json'), 'utf8'));

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error(' FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
}

console.log('== validation of shipped sample ==');
const v = DC.validateCase(caseData);
console.log('  ok=' + v.ok + ' errors=' + JSON.stringify(v.errors) + ' warnings=' + JSON.stringify(v.warnings));
assert.ok(v.ok, 'sample must validate');

console.log('== cross-check export vs tools/verify.py oracle ==');
const inv = DC.solveInverse(caseData);
const proofs = inv.bands.map(b => DC.proofForStack(caseData, caseData.preview, b));
const exp = DC.buildExport(caseData, inv, proofs);
console.log(JSON.stringify(exp, null, 2));
test('JS export deep-equals Python sample-export.json', () => assert.deepStrictEqual(exp, expectedExport));

test('sample segments are the designed ones', () => {
  assert.deepStrictEqual(inv.bands[0].ranges, [[123, 128]]);
  assert.deepStrictEqual(inv.bands[1].ranges, [[90, 99]]);
  assert.strictEqual(inv.bands[0].firstConflict, null);
  assert.strictEqual(inv.bands[1].firstConflict, null);
  assert.deepStrictEqual([proofs[0].min, proofs[0].max], [106, 106]);
  assert.deepStrictEqual([proofs[1].min, proofs[1].max], [89, 89]);
});

test('exact half-open tie: long-wave preview s=0 gives 255F=84.5 -> code 85', () => {
  // 169/510 reflectance => 255F = 169/2 = 84.5 exactly; [c-0.5,c+0.5) bins it to 85.
  const f = DC.stackReflectanceExact(caseData, caseData.preview, 1, 0);
  assert.strictEqual(DC.rNum(DC.rMul(DC.rat(255, 1), f)), 84.5);
  assert.strictEqual(DC.proofCodeAt(caseData, caseData.preview, 1, 0), 85);
});

test('T=0 layer returns the incident-facing face (flip swaps it)', () => {
  const c = {
    bands: ['b0'],
    layers: { opaque: [[10, 20, 0]] },
    readings: []
  };
  assert.strictEqual(DC.rNum(DC.stackReflectanceExact(c, [['opaque', false]], 0, 255)), 10 / 255);
  assert.strictEqual(DC.rNum(DC.stackReflectanceExact(c, [['opaque', true]], 0, 0)), 20 / 255);
});

test('null stack is the black reference (F=0); [] is bare substrate', () => {
  const c = { bands: ['b0'], layers: {}, readings: [] };
  assert.strictEqual(DC.rNum(DC.stackReflectanceExact(c, null, 0, 200)), 0);
  assert.strictEqual(DC.rNum(DC.stackReflectanceExact(c, [], 0, 200)), 200 / 255);
});

test('flipping a T>0 layer swaps Rf/Rb in the update', () => {
  const c = { bands: ['b0'], layers: { L: [[100, 50, 80]] }, readings: [] };
  const unflipped = DC.stackReflectanceExact(c, [['L', false]], 0, 128);
  const flipped = DC.stackReflectanceExact(c, [['L', true]], 0, 128);
  // unflipped: Rf=100/255 Rb=50/255 T=80/255 ; flipped exchanges
  assert.notDeepStrictEqual(unflipped, flipped);
  const B = 128 / 255, Rf = 50 / 255, Rb = 100 / 255, T = 80 / 255;
  const expected = Rf + (T * T * B) / (1 - Rb * B);
  assert.ok(Math.abs(DC.rNum(flipped) - expected) < 1e-15);
});

test('compressSegments keeps separated runs', () => {
  assert.deepStrictEqual(DC.compressSegments([1, 2, 3, 7, 8, 20]), [[1, 3], [7, 8], [20, 20]]);
  assert.deepStrictEqual(DC.compressSegments([]), []);
});

test('firstConflict is the 1-based reading that first empties a band', () => {
  const c = JSON.parse(JSON.stringify(caseData));
  c.readings.push({ a: [['乳白', false]], b: [['琥珀', false]], q: [999, 999] }); // impossible bins
  const res = DC.solveInverse(c);
  assert.strictEqual(res.bands[0].firstConflict, 2);
  assert.strictEqual(res.bands[1].firstConflict, 2);
  assert.deepStrictEqual(res.bands[0].ranges, []);
  const p = DC.proofForStack(c, c.preview, res.bands[0]);
  assert.strictEqual(p.min, null);
  assert.strictEqual(p.max, null);
  const exp2 = DC.buildExport(c, res, res.bands.map(b => DC.proofForStack(c, c.preview, b)));
  assert.strictEqual(exp2.bands[0].firstConflict, 2);
  assert.strictEqual(exp2.bands[0].min, null);
  assert.strictEqual(exp2.bands[0].max, null);
});

test('null-q readings do not constrain and do not count as conflicts', () => {
  const c = JSON.parse(JSON.stringify(caseData));
  c.readings = [
    { a: [['乳白', false]], b: [['琥珀', false]], q: [null, null] },
    c.readings[0]
  ];
  const res = DC.solveInverse(c);
  // first reading is all-null: everything survives; second is the real one
  assert.deepStrictEqual(res.bands[0].ranges, [[123, 128]]);
  assert.strictEqual(res.bands[0].firstConflict, null);
});

test('validation catches bad codes and missing layers', () => {
  const bad = {
    bands: ['x'],
    layers: { L: [[300, 10, 10]] },
    readings: [{ a: [['Ghost', false]], b: null, q: [7] }],
    preview: []
  };
  const r = DC.validateCase(bad);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some(e => /0\.\.255/.test(e)));
  assert.ok(r.errors.some(e => /不存在的层名/.test(e)));
});

test('segment CSV contains a row per segment with proof bounds', () => {
  const csv = DC.buildSegmentCSV(inv, proofs);
  const lines = csv.trim().split('\r\n');
  assert.strictEqual(lines.length, 3); // header + 1 seg per band
  assert.ok(lines[1].startsWith('短波,'));
  assert.ok(lines[2].startsWith('长波,'));
  assert.ok(lines[1].includes('123,128,6,106,106'));
  assert.ok(lines[2].includes('90,99,10,89,89'));
});

console.log('\n' + passed + ' tests passed' + (process.exitCode ? ' (with failures)' : ''));
