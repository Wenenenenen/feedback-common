'use strict';
/*
 * Compare engine dump vs Python reference outputs in <dir>:
 *   eng.pcm == ref.pcm (sample-by-sample), eng.wav == ref.wav (bytes),
 *   eng.trace.json deep-equals ref.trace.json (bounded diff report).
 * Usage: node tools/compare.js <out_dir>
 */
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node tools/compare.js <out_dir>');
  process.exit(2);
}
let failures = 0;

function compareBytes(engFile, refFile, label) {
  const a = fs.readFileSync(path.join(dir, engFile));
  const b = fs.readFileSync(path.join(dir, refFile));
  if (a.length !== b.length) {
    console.error(`BYTE FAIL ${label}: length ${a.length} vs ${b.length}`);
    failures += 1;
    return;
  }
  const n = a.length;
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) {
      const sample = Math.floor(i / 2);
      console.error(`BYTE FAIL ${label}: first byte difference at offset ${i} ` +
        `(sample ${sample}: eng=${a.readInt16LE(Math.max(0, i - (i % 2)))} ` +
        `ref=${b.readInt16LE(Math.max(0, i - (i % 2)))})`);
      failures += 1;
      return;
    }
  }
  console.log(`BYTE MATCH ${label}: ${n} bytes`);
}

compareBytes('eng.pcm', 'ref.pcm', 'PCM16');
compareBytes('eng.wav', 'ref.wav', 'WAV');

const engTrace = JSON.parse(fs.readFileSync(path.join(dir, 'eng.trace.json'), 'utf8'));
const refTrace = JSON.parse(fs.readFileSync(path.join(dir, 'ref.trace.json'), 'utf8'));

const diffs = [];
const MAX_DIFFS = 25;
function walk(a, b, p) {
  if (diffs.length >= MAX_DIFFS) return;
  const ta = Array.isArray(a) ? 'array' : a === null ? 'null' : typeof a;
  const tb = Array.isArray(b) ? 'array' : b === null ? 'null' : typeof b;
  if (ta !== tb) {
    diffs.push(`${p}: type ${ta} vs ${tb} (${JSON.stringify(a)} vs ${JSON.stringify(b)})`);
    return;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) {
      diffs.push(`${p}: array length ${a.length} vs ${b.length}`);
      if (diffs.length >= MAX_DIFFS) return;
    }
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
      walk(a[i], b[i], `${p}[${i}]`);
      if (diffs.length >= MAX_DIFFS) return;
    }
    return;
  }
  if (ta === 'object') {
    for (const k of Object.keys(a)) {
      if (!(k in b)) {
        diffs.push(`${p}.${k}: missing in reference`);
      } else {
        walk(a[k], b[k], `${p}.${k}`);
      }
      if (diffs.length >= MAX_DIFFS) return;
    }
    for (const k of Object.keys(b)) {
      if (!(k in a)) diffs.push(`${p}.${k}: extra in reference`);
    }
    return;
  }
  if (!Object.is(a, b)) {
    diffs.push(`${p}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  }
}

walk(engTrace, refTrace, '$');
if (diffs.length) {
  failures += 1;
  console.error(`TRACE FAIL ${path.basename(dir)}: ${diffs.length}+ difference(s):`);
  for (const d of diffs) console.error('  ' + d);
} else {
  console.log(`TRACE MATCH ${path.basename(dir)}: N=${engTrace.N} ` +
    `events=${engTrace.stats.events} instances=${engTrace.stats.instances} ` +
    `strikes=${engTrace.stats.strikes} probes=${Object.keys(engTrace.probes).length}`);
}

if (failures) process.exit(1);
