#!/usr/bin/env node
/* 单文件构建：把 engine.js 注入 Worker 脚本槽，app.js 注入页面脚本槽。 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
let html = fs.readFileSync(path.join(root, 'web/index.template.html'), 'utf8');
const engine = fs.readFileSync(path.join(root, 'engine.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');

html = html.replace('<script id="engine-source" type="text/engine">/*ENGINE*/</script>',
  '<script id="engine-source" type="text/engine">\n' + engine + '\n</script>');
html = html.replace('/* ============ 引擎将在构建时注入；此处为页面状态与交互 ============ */',
  app);

const out = path.join(root, 'index.html');
fs.writeFileSync(out, html);
console.log('built', out, (Buffer.byteLength(html) / 1024).toFixed(1) + ' KB');
