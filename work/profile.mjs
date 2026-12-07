import fs from 'node:fs';
import { decodeCase, runTrap } from '../src/engine.js';
const raw = JSON.parse(fs.readFileSync('work/cases/noise8.json','utf8'));
const model = decodeCase(raw);
const res = runTrap(model);
console.log(res.timings, 'decisions', res.decisions.length);
