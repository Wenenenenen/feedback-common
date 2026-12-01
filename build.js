/* build.js — inline src/rng-core.js into dist/index.html (a single file).
 * Usage: node build.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = __dirname;
const htmlPath = path.join(root, 'index.html');
const corePath = path.join(root, 'src', 'rng-core.js');
const outDir = path.join(root, 'dist');

let html = fs.readFileSync(htmlPath, 'utf8');
const core = fs.readFileSync(corePath, 'utf8');

const marker = '<script src="rng-core.js"></script>';
if (html.indexOf(marker) < 0) {
  console.error('marker not found in index.html');
  process.exit(1);
}
const inlined = '<script>\n/* ---- inlined src/rng-core.js ---- */\n' + core + '\n</script>';
html = html.replace(marker, () => inlined);

fs.mkdirSync(outDir, { recursive: true });

// Artifact variant: content only (the Artifact skeleton supplies the document).
fs.writeFileSync(path.join(outDir, 'artifact.html'), html);

// Standalone variant: add the full document around the content for local use.
let standalone = html;
if (standalone.indexOf('<!doctype html>') !== 0) {
  standalone = '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n' +
    '</head>\n<body>\n' + standalone + '\n</body>\n</html>\n';
}
fs.writeFileSync(path.join(outDir, 'index.html'), standalone);
console.log('wrote dist/artifact.html (' + (html.length / 1024).toFixed(1) + ' KB) and dist/index.html');
