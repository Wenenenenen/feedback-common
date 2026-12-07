import fs from 'node:fs';
import crypto from 'node:crypto';
import { decodeCase, runTrap, scanWorstGaps } from '../src/engine.js';
for (const path of process.argv.slice(2)) {
  const raw = JSON.parse(fs.readFileSync(path,'utf8'));
  const model = decodeCase(raw);
  const res = runTrap(model);
  const scan = scanWorstGaps(res);
  const h = crypto.createHash('sha256');
  for (let c=0;c<res.inks.length;c++){ h.update(Buffer.from(res.outPlates[c])); h.update(Buffer.from(res.trapPlates[c])); }
  const g = crypto.createHash('sha256');
  const rows = scan.worstGaps.map(x=>[x.x,x.y,x.worst_total,JSON.stringify(x.offsets)]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  for (const r of rows) g.update(JSON.stringify(r));
  console.log(path,'out+delta',h.digest('hex'),'gaps',g.digest('hex'),'count',scan.gapPixelCount);
}
