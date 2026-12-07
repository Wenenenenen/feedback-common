import fs from 'node:fs';
import { decodeCase, runTrap, scanWorstGaps } from '../src/engine.js';
const raw = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const model = decodeCase(raw);
const res = runTrap(model);
const scan = scanWorstGaps(res);
const out = {
  width: res.width, height: res.height, regions: res.numRegions,
  labels: Array.from(res.labels),
  out: res.outPlates.map(p=>Array.from(p)),
  delta: res.trapPlates.map(p=>Array.from(p)),
  gaps: scan.worstGaps.map(g=>({x:g.x,y:g.y,worst_total:g.worst_total,offsets:g.offsets})),
  trapped: res.trappedPixelCount, tacClamped: res.tacClampedPixels,
};
fs.writeFileSync(process.argv[3], JSON.stringify(out));
