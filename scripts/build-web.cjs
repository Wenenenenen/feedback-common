'use strict';
/*
 * 构建自包含单页：把 styles.css / src/engine.js / src/app.js / samples 样例
 * 全部内联进 src/page.template.html，输出：
 *   - web/index.html   （QA 常以 web/ 为静态根）
 *   - index.html       （仓库根入口，同样自包含，以仓库根为根时直接可用）
 * 零运行时依赖；产物可经 http 托管，也可 file:// 直接打开（内置样例自动载入）。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

const template = read('src/page.template.html');
const styles = read('styles.css');
const engine = read('src/engine.js');
const app = read('src/app.js');
const sample = read('samples/familiar-lineage.json');

// 防御：样例/脚本中若出现 </script> 提前闭合标签，转义之。
const safeSample = sample.replace(/<\/script/gi, '<\\/script>');
const safeEngine = engine.replace(/<\/script/gi, '<\\/script>');
const safeApp = app.replace(/<\/script/gi, '<\\/script>');

function inject(html, token, content) {
  if (!html.includes(token)) throw new Error('模板缺少占位符 ' + token);
  return html.split(token).join(content);
}

let out = template;
out = inject(out, '__STYLES__', '\n' + styles + '\n');
out = inject(out, '__SAMPLE__', '\n' + safeSample.trim() + '\n');
out = inject(out, '__ENGINE__', '\n' + safeEngine + '\n');
out = inject(out, '__APP__', '\n' + safeApp + '\n');

for (const tok of ['__STYLES__', '__SAMPLE__', '__ENGINE__', '__APP__']) {
  if (out.includes(tok)) throw new Error('占位符未替换干净：' + tok);
}
if (!out.includes('FamiliarLineage') || !out.includes('renderAll') && !out.includes('loadRaw')) {
  throw new Error('构建产物缺少引擎/应用标识');
}
if (!out.includes('幻兽谱系花纹核对台')) throw new Error('构建产物缺少页面标题');

fs.mkdirSync(path.join(ROOT, 'web'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'web', 'index.html'), out, 'utf8');
fs.writeFileSync(path.join(ROOT, 'index.html'), out, 'utf8');

const kb = (Buffer.byteLength(out, 'utf8') / 1024).toFixed(1);
console.log('build ok: index.html + web/index.html (' + kb + ' KiB)');
