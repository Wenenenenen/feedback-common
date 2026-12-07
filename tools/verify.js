'use strict';
/*
 * End-to-end cross-check orchestrator:
 *   1. generate edge + 160k/30s fixtures (tools/make_fixtures.py)
 *   2. for each case: Node engine dump -> Python independent reference -> compare
 * Each stage runs as its own process so the 22 MB traces don't stack in one heap.
 *
 * Usage: node tools/verify.js
 */
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = process.env.TW_OUT || '/tmp/tw-check';

function run(label, cmd, args) {
  console.log(`\n$ ${cmd} ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}  [${label}]`);
  execFileSync(cmd, args, { cwd: REPO, stdio: 'inherit' });
}

function main() {
  run('fixtures', 'python3', ['-I', path.join(REPO, 'tools', 'make_fixtures.py'), OUT]);

  const cases = [
    { label: 'sample', input: path.join(REPO, 'samples', 'wheel-contacts.json'), out: path.join(OUT, 'sample'), hand: true },
    { label: 'edge-rules', input: path.join(OUT, 'edge.json'), out: path.join(OUT, 'edge'), hand: false },
    { label: 'stress-160k-30s', input: path.join(OUT, 'stress.json'), out: path.join(OUT, 'stress'), hand: true },
  ];

  let failed = 0;
  for (const c of cases) {
    console.log(`\n================ CASE ${c.label} ================`);
    try {
      run(`${c.label}:engine`, 'node', [path.join(REPO, 'tools', 'engine-dump.js'), c.input, c.out, ...(c.hand ? ['--handcheck'] : [])]);
      run(`${c.label}:reference`, 'python3', ['-I', path.join(REPO, 'tools', 'reference.py'), c.input, c.out]);
      run(`${c.label}:compare`, 'node', [path.join(REPO, 'tools', 'compare.js'), c.out]);
      console.log(`CASE PASS: ${c.label}`);
    } catch (err) {
      failed += 1;
      console.error(`CASE FAIL: ${c.label} (${err.status === undefined ? err.message : 'exit ' + err.status})`);
    }
  }

  console.log(`\n${failed ? `${failed} case(s) FAILED` : 'ALL CASES PASSED'}`);
  process.exit(failed ? 1 : 0);
}

main();
