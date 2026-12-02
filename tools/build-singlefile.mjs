// 把 index.html + src/styles.css + src/app.js（含全部 core 与内嵌样例）打包成
// 单个自包含 dist/truetype-raster-checker.html，可直接 file:// 打开或作为 Artifact 发布。
// 用法：node tools/build-singlefile.mjs（需要 esbuild：npm i -D esbuild 或 npx esbuild）
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const result = await build({
  entryPoints: [join(root, 'src', 'app.js')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  write: false,
  legalComments: 'none',
});
const js = result.outputFiles[0].text;
let html = readFileSync(join(root, 'index.html'), 'utf8');
const css = readFileSync(join(root, 'src', 'styles.css'), 'utf8');
html = html.replace(
  '<link rel="stylesheet" href="./src/styles.css">',
  `<style>\n${css}\n</style>`
);
html = html.replace(
  '<script type="module" src="./src/app.js"></script>',
  `<script type="module">\n${js}\n</script>`
);
mkdirSync(join(root, 'dist'), { recursive: true });
const out = join(root, 'dist', 'truetype-raster-checker.html');
writeFileSync(out, html);
console.log(`built ${out} (${(html.length / 1024).toFixed(1)} KiB, js ${(js.length / 1024).toFixed(1)} KiB)`);
