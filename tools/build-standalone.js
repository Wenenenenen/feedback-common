#!/usr/bin/env node
'use strict';
/*
 * 把多文件站点打包成单个自包含 HTML（dist/collision-channel-compiler.html）：
 * 内联 assets/styles.css、assets/solver.js、assets/app.js。
 * 用途：发布为 Artifact 或直接双击 file:// 打开（样例 fetch 失败时
 * 页面内的内置样例副本会兜底）。
 * 运行：node tools/build-standalone.js
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

let html = read('index.html');
const css = read('assets/styles.css');
const solver = read('assets/solver.js');
const app = read('assets/app.js');

function replaceOnce(haystack, needle, replacement, label) {
  const idx = haystack.indexOf(needle);
  if (idx < 0) throw new Error('未找到待替换标记：' + label);
  if (haystack.indexOf(needle, idx + needle.length) >= 0) {
    throw new Error('标记出现多次，拒绝替换：' + label);
  }
  return haystack.replace(needle, replacement);
}

html = replaceOnce(
  html,
  '<link rel="stylesheet" href="assets/styles.css">',
  '<style>\n' + css + '\n</style>',
  'styles.css link'
);
html = replaceOnce(
  html,
  '<script src="assets/solver.js"></script>',
  '<script>\n' + solver + '\n</script>',
  'solver.js script'
);
html = replaceOnce(
  html,
  '<script src="assets/app.js"></script>',
  '<script>\n' + app + '\n</script>',
  'app.js script'
);

const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, 'collision-channel-compiler.html');
fs.writeFileSync(out, html, 'utf8');
const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
console.log('已生成 ' + path.relative(root, out) + ' (' + kb + ' KiB)');
