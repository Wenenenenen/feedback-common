import fs from 'node:fs';
import { decodeCase, runTrap } from '../src/engine.js';
const raw = JSON.parse(fs.readFileSync('work/cases/thinline.json','utf8'));
const model = decodeCase(raw);
const res = runTrap(model);
const W=res.width;
// print row 10 columns 44..56 as [labels, out plates]
const y=10;
for (let x=44;x<=56;x++){
  const i=y*W+x;
  console.log(x,'lab',res.labels[i],'orig',res.origPlates.map(p=>p[i]).join(','),'trap',res.trapPlates.map(p=>p[i]).join(','),'out',res.outPlates.map(p=>p[i]).join(','));
}
console.log('decisions', res.decisions.map(d=>d.kind+':'+d.expansions.map(e=>`${e.src}->${e.dst} r${e.r}`).join(' ')));
