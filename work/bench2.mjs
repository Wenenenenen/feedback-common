import fs from 'node:fs';
import { decodeCase, runTrap, scanWorstGaps } from '../src/engine.js';
const raw = JSON.parse(fs.readFileSync('tests/fixtures/worst512.json','utf8'));
const t0=performance.now();
const model = decodeCase(raw);
const res = runTrap(model);
const scan = scanWorstGaps(res);
const t1=performance.now();
console.log('total', (t1-t0).toFixed(0), 'trap', res.timings, 'scan', scan.scanMs.toFixed(0), 'regions', res.numRegions, 'gapCount', scan.gapPixelCount);
