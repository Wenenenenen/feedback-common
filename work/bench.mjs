import fs from 'node:fs';
import { decodeCase, runTrap, scanWorstGaps } from '../src/engine.js';
const files = fs.readdirSync('work/cases');
for (const f of files) {
  const raw = JSON.parse(fs.readFileSync('work/cases/'+f,'utf8'));
  const model = decodeCase(raw);
  const res = runTrap(model);
  const scan = scanWorstGaps(res);
  console.log(f.padEnd(14), 'trap', res.timings.total.toFixed(0), 'scan', scan.scanMs.toFixed(0),
    'R',res.numRegions,'trapPx',res.trappedPixelCount,'clamp',res.tacClampedPixels,'gaps',scan.gapPixelCount);
}
