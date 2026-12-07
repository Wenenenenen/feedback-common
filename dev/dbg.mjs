import fs from 'node:fs';
import { normalizeDoc, solve } from './solver.mjs';
const raw = JSON.parse(fs.readFileSync('samples/scratch-quorum-demo.json','utf8'));
const { doc } = normalizeDoc(raw);
const r = solve(doc, 2, 4, 2);
const W = doc.width;
for (const b of r.results) {
  console.log('block pts', b.pts, 'bbox', b.bbox, 'ring', b.ring.length, 'sel', b.selected);
  if (b.pts.some(([x,y])=>x>=22)) {
    for (const c of b.candidates) console.log('  F'+c.index, c.eligible, c.blockValues, 'ring', c.ringSum, c.ringCount);
    console.log('  target ring vals', b.ringVals);
    console.log('  ring pts', b.ring);
  }
}
