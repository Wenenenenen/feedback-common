// 把 engine.js 内嵌进页面模板，生成 index.html
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const engine = fs.readFileSync(path.join(root, 'engine.js'), 'utf8');
const tpl = fs.readFileSync(path.join(root, 'build', 'template.html'), 'utf8');
const out = tpl.replace('/*__ENGINE__*/', engine);
fs.writeFileSync(path.join(root, 'index.html'), out);
console.log('index.html bytes:', out.length);
