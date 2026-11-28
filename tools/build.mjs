// 把 src/engine.js 与 src/app.js 内联进 index.html，生成可离线打开的单文件 dist/slope-moment.html
// 用法：node tools/build.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let engine = readFileSync(join(root, 'src', 'engine.js'), 'utf8');
let app = readFileSync(join(root, 'src', 'app.js'), 'utf8');
let html = readFileSync(join(root, 'index.html'), 'utf8');

// 模块语法降级为普通脚本
engine = engine.replace(/^export\s+/gm, '');
app = app.replace(/^import\s*\{[\s\S]*?\}\s*from\s*['"]\.\/engine\.js['"];?/m, '');

const inline = `<script>\n/* ===== src/engine.js（内联） ===== */\n${engine}\n</script>\n<script>\n/* ===== src/app.js（内联） ===== */\n${app}\n</script>`;
html = html.replace(
  /<script type="module" src="\.[^"]*engine\.js"><\/script>\s*<script type="module" src="\.[^"]*app\.js"><\/script>/,
  inline,
);

mkdirSync(join(root, 'dist'), { recursive: true });
const out = join(root, 'dist', 'slope-moment.html');
writeFileSync(out, html);
const kb = (Buffer.byteLength(html) / 1024).toFixed(1);
console.log(`已生成 ${out}（${kb} KiB）`);
