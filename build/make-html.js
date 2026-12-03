// build/make-html.js — 把 src/engine.js 内联进 src/app.html，产出 dist/index.html
// 用法：node build/make-html.js
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const engine = fs.readFileSync(path.join(root, 'src', 'engine.js'), 'utf8');
let html = fs.readFileSync(path.join(root, 'src', 'app.html'), 'utf8');

if (!html.includes('/*__ENGINE__*/')) {
  console.error('app.html 缺少 /*__ENGINE__*/ 注入标记');
  process.exit(1);
}
html = html.replace('/*__ENGINE__*/', () => engine);

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist', 'index.html'), html);
console.log('dist/index.html 生成完成，大小', (html.length / 1024).toFixed(1), 'KB');
