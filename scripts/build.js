#!/usr/bin/env node
/* 构建：把 src/solver.js 内联进 web/template.html 的 /*__SOLVER__* / 占位，产出单文件 index.html */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const solver = fs.readFileSync(path.join(root, 'src/solver.js'), 'utf8').trim();
const template = fs.readFileSync(path.join(root, 'web/template.html'), 'utf8');

if (!template.includes('/*__SOLVER__*/')) {
  throw new Error('模板中缺少 /*__SOLVER__*/ 占位符');
}
const out = template.replace('/*__SOLVER__*/', () => solver);
const target = path.join(root, 'index.html');
fs.writeFileSync(target, out);
console.log(`已生成 ${path.relative(root, target)}（${(out.length / 1024).toFixed(1)} KB）`);
