/* 构建：把 src/causal-core.js 原样内嵌进 index.html 占位符，发布的页面零依赖自包含 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const core = fs.readFileSync(path.join(root, 'src', 'causal-core.js'), 'utf8').trim();
const tpl = fs.readFileSync(path.join(root, 'src', 'page.template.html'), 'utf8');

if (!tpl.includes('/*__CAUSAL_CORE__*/')) {
  throw new Error('模板缺少 /*__CAUSAL_CORE__*/ 占位符');
}
const out = tpl.replace('/*__CAUSAL_CORE__*/', core);
fs.writeFileSync(path.join(root, 'index.html'), out);
console.log('index.html 生成，大小 ' + (out.length / 1024).toFixed(1) + ' KB');
