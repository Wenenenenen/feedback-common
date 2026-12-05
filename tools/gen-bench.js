/* 生成 samples/benchmark-20k.json：64 个 16³ 空区块 + 20000 步灯开关。
 * 运行: node tools/gen-bench.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const VLCore = require(path.join(__dirname, '..', 'js', 'core.js'));

const data = VLCore.benchmarkData();
const out = path.join(__dirname, '..', 'samples', 'benchmark-20k.json');
fs.writeFileSync(out, JSON.stringify(data));
const stat = fs.statSync(out);
console.log('written', out, (stat.size / 1024 / 1024).toFixed(2), 'MB;',
  'chunks =', data.chunks.length, 'events =', data.events.length);

// 顺手用核心校验生成文件可被载入且末帧全黑
const eng = VLCore.createEngine();
eng.loadJSON(fs.readFileSync(out, 'utf8'));
const r = eng.runAll();
let black = true;
for (const key of eng.chunkKeys()) {
  const ch = eng.getChunk(key);
  for (let b = 0; b < VLCore.RGB_BYTES; b++) if (ch.light[b]) { black = false; break; }
  if (!black) break;
}
console.log('replay ms =', r.ms.toFixed(1), '| ledger =', eng.entries.length, '| final all black =', black);
if (r.ms >= 8000 || !black || eng.entries.length !== 20000) process.exit(1);
