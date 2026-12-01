// 命令行烘焙：node scripts/bake-cli.mjs <输入场景.json> [输出.json]
// 不依赖浏览器，直接产出 exportBake 的完整 JSON。
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { parseScene, bakeScene } from '../src/engine/bake.js';
import { exportBake } from '../src/engine/export.js';

const [, , inPath, outPath] = process.argv;
if (!inPath) {
  console.error('用法: node scripts/bake-cli.mjs <输入场景.json> [输出.json]');
  process.exit(1);
}
const here = dirname(fileURLToPath(import.meta.url));
const input = JSON.parse(readFileSync(resolve(inPath), 'utf8'));
const t0 = performance.now();
const result = bakeScene(parseScene(input));
const elapsed = performance.now() - t0;
const payload = exportBake(result);

if (outPath) {
  writeFileSync(resolve(outPath), JSON.stringify(payload, null, 2));
  console.log(`已写出 ${outPath}`);
} else {
  process.stdout.write(JSON.stringify(payload, null, 2));
}
console.error(`烘焙 ${elapsed.toFixed(2)} ms · 矩形 ${payload.rectangles.length} · 跨边 ${payload.crossingEdges.length}`);
