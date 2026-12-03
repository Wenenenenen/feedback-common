'use strict';
/* Runs every run-*.test.js suite in a fresh process so module state cannot leak. */
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const dir = __dirname;
const suites = fs.readdirSync(dir).filter((f) => /^run-.*\.test\.js$/.test(f)).sort();
let failed = 0;
for (const s of suites) {
  console.log('\n=== ' + s + ' ===');
  try {
    const out = execFileSync(process.execPath, [path.join(dir, s)], { encoding: 'utf8' });
    process.stdout.write(out);
    if (/\sFAIL\s/.test(out) || /^FAILED:/m.test(out)) failed++;
  } catch (e) {
    process.stdout.write(e.stdout || '');
    process.stderr.write(e.stderr || '');
    failed++;
  }
}
console.log('\n' + (failed ? failed + ' suite(s) had failures' : 'all suites passed'));
process.exitCode = failed ? 1 : 0;
