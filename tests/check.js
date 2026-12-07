#!/usr/bin/env node
/* Cross-check motion-band.js against tests/reference.py output, and benchmark.
 * Usage:
 *   node tests/check.js <pkg.json> <short> <long> <gain> <cap> <ref.json>   — compare
 *   node tests/check.js --bench <pkg.json> <short> <long> <gain> <cap>      — time only
 */
'use strict';
const fs = require('fs');
const path = require('path');
const MB = require(path.join(__dirname, '..', 'motion-band.js'));

const args = process.argv.slice(2);
let pkgPath, params, refPath = null, bench = false, rest;
if (args[0] === '--bench') {
  bench = true;
  pkgPath = args[1];
  rest = args.slice(2);
  params = { short: +rest[0], long: +rest[1], gain: +rest[2], cap: +rest[3] };
} else {
  pkgPath = args[0];
  rest = args.slice(1);
  params = { short: +rest[0], long: +rest[1], gain: +rest[2], cap: +rest[3] };
  refPath = rest[4];
}

const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const ctx = MB.load(pkg);
const t0 = Date.now();
const { out, ms } = MB.compute(ctx, params);
console.error(`compute: ${ms.toFixed(1)} ms (F=${ctx.F}, N=${ctx.N}, total=${ctx.total})`);

// spot-check inspect() consistency with out[]
let badInspect = 0;
for (let k = 0; k < 200; k++) {
  const f = (Math.random() * ctx.F) | 0;
  const p = (Math.random() * ctx.N) | 0;
  const info = MB.inspect(ctx, params, f, p);
  if (info.missing) continue;
  if (info.out !== out[f * ctx.N + p]) {
    badInspect++;
    console.error(`inspect mismatch f=${f} p=${p}: inspect=${info.out} out=${out[f * ctx.N + p]}`);
  }
}
if (badInspect) { console.error(`${badInspect} inspect mismatches`); process.exit(1); }

if (!bench) {
  const ref = JSON.parse(fs.readFileSync(refPath, 'utf8'));
  let bad = 0, checked = 0;
  for (let f = 0; f < ctx.F; f++) {
    for (let i = 0; i < ctx.N; i++) {
      const idx = f * ctx.N + i;
      const rv = ref.frames[f].pixels[i];
      const gv = ctx.valid[idx] ? out[idx] : null;
      checked++;
      if (rv !== gv) {
        if (bad < 10) console.error(`mismatch f=${f} i=${i}: ref=${rv} got=${gv}`);
        bad++;
      }
    }
  }
  if (bad) { console.error(`FAIL: ${bad}/${checked} mismatches`); process.exit(1); }
  console.error(`OK: ${checked} pixels match reference`);
}
