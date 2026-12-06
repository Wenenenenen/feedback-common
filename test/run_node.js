// run_node.js — 用 bvh-core.js 跑完整帧序列并导出 JSON，供与 Python 参照比对。
// 用法: node run_node.js <case.json> <budget> <out.json>
'use strict';
const fs = require('fs');
const path = require('path');
const BVHCore = require(path.join(__dirname, '..', 'js', 'bvh-core.js'));

const [casePath, budget, outPath] = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(casePath, 'utf8'));
const t0 = process.hrtime.bigint();
const { results } = BVHCore.runSequence(data, Number(budget));
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
const out = BVHCore.exportResults(data, Number(budget), results);
fs.writeFileSync(outPath, JSON.stringify(out));
const maxFrameMs = Math.max(...results.map(r => r.update_ms));
console.log(`wrote ${outPath}  total=${ms.toFixed(1)}ms  max_frame_update=${maxFrameMs.toFixed(1)}ms`);
