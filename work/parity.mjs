import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { decodeCase, runTrap, scanWorstGaps } from '../src/engine.js';
const files = fs.readdirSync('tests/fixtures').filter(f=>f.endsWith('.json') && f!=='worst512.json');
let bad = 0;
for (const f of files) {
  const p = 'tests/fixtures/'+f;
  execFileSync('python3', ['-I','tools/ref_engine.py',p,'--dump','work/ref.json']);
  const py = JSON.parse(fs.readFileSync('work/ref.json','utf8'));
  const raw = JSON.parse(fs.readFileSync(p,'utf8'));
  const m = decodeCase(raw); const r = runTrap(m); const s = scanWorstGaps(r);
  const jsOut = Array.from({length:r.inks.length},(_,c)=>Array.from(r.outPlates[c]));
  const jsDel = Array.from({length:r.inks.length},(_,c)=>Array.from(r.trapPlates[c]));
  const ok = JSON.stringify(jsOut)===JSON.stringify(py.out)
    && JSON.stringify(jsDel)===JSON.stringify(py.delta)
    && JSON.stringify(s.gapPixelCount)===String(py.gaps.length);
  console.log(f, ok ? 'OK' : 'MISMATCH', 'regions', r.numRegions, py.regions, 'gaps', s.gapPixelCount, py.gaps.length);
  if (!ok) bad++;
}
if (bad) process.exit(1);
