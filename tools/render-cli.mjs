#!/usr/bin/env node
// tools/render-cli.mjs —— 命令行直接渲染一个 shell-scatter JSON 并导出线性 RGB。
// 用法: node tools/render-cli.mjs <input.json> [output.json] [--sun x,y,z]
// 例:   node tools/render-cli.mjs samples/shell-scatter.json /tmp/out.json
//       node tools/render-cli.mjs case.json --sun 0,0,-1
import fs from 'node:fs';
import { computeRGB, buildExportJSON } from '../src/core.js';

const args = process.argv.slice(2);
const sunIdx = args.indexOf('--sun');
let sun = null;
if (sunIdx >= 0) {
  sun = args[sunIdx + 1].split(',').map(Number);
  if (sun.length !== 3 || !sun.every(Number.isFinite) || Math.hypot(...sun) === 0) {
    console.error('无效 --sun，需要非零 x,y,z');
    process.exit(2);
  }
  args.splice(sunIdx, 2);
}
const input = args[0];
const output = args[1];
if (!input) {
  console.error('用法: node tools/render-cli.mjs <input.json> [output.json] [--sun x,y,z]');
  process.exit(2);
}
const cfg = JSON.parse(fs.readFileSync(input, 'utf8'));
const result = computeRGB(cfg, sun);
const text = buildExportJSON(result);
if (output) {
  fs.writeFileSync(output, text + '\n', 'utf8');
  console.error(`已写出 ${output}（${result.width}×${result.height}，${result.rgb.length} 像素）`);
} else {
  process.stdout.write(text + '\n');
}
