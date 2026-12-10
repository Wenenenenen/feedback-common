const fs = require('node:fs');
const path = require('node:path');

const workbenchDir = __dirname;
const distDir = path.join(workbenchDir, 'dist');

if (process.argv[2] === 'build') {
  fs.mkdirSync(distDir, { recursive: true });
  fs.copyFileSync(path.join(workbenchDir, 'index.html'), path.join(distDir, 'index.html'));
  console.log('build: index.html -> dist/index.html');
  return;
}

// 两套合成票规：正文长度固定为 49196 字节（4096 段 × 12 字符 + 模块包装），
// 与验收预算所依据的基线实测一致；路径与导出方式保持不变，便于探测脚本 require 后随机端口启动。
function ruleBody(kind) {
  const isAdult = kind === 'adult';
  const rate = isAdult ? 18 : 14;
  const step = isAdult ? 17 : 13;
  const matrix = Array.from(
    { length: 4096 },
    (_, i) => String(i * step + 101).padStart(12, '0'),
  ).join('');
  return `export const rate=${rate};export const matrix="${matrix}";`;
}

const s = require('node:http').createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  const ruleMatch = pathname.match(/^\/(adult|group)\.js$/);
  if (ruleMatch) {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    return res.end(ruleBody(ruleMatch[1]));
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(fs.readFileSync(path.join(distDir, 'index.html')));
});

if (require.main === module) {
  s.listen(Number(process.env.PORT || 4173), '0.0.0.0');
}
module.exports = s;
