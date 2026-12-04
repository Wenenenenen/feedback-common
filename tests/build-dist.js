// build-dist.js — 把 index.html 与 src/*.js 打成单文件 dist/surface-transfer-proof.html
// 单文件可直接 file:// 打开（内置样例），便于分发与自动化截图。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const htmlPath = path.join(ROOT, 'index.html');
const outDir = path.join(ROOT, 'dist');
const outPath = path.join(outDir, 'surface-transfer-proof.html');

let html = fs.readFileSync(htmlPath, 'utf8');
const scripts = ['src/engine.js', 'src/sample-data.js', 'src/view3d.js', 'src/app.js'];
for (const rel of scripts) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/<\/script>/g, '<\\/script>');
  const tag = '<script src="' + rel + '"></script>';
  if (!html.includes(tag)) throw new Error('index.html 中找不到标签：' + tag);
  html = html.replace(tag, '<script>\n/* ==== ' + rel + ' ==== */\n' + code + '\n</script>');
}
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outPath, html);
console.log('已生成', path.relative(ROOT, outPath), (fs.statSync(outPath).size / 1024).toFixed(1) + ' KB');
