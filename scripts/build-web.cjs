#!/usr/bin/env node
'use strict';
// 把 src/page.template.html 中的占位符替换为同一份源码，
// 生成自包含的 web/index.html（CSS / 引擎 / 内置样例 / 页面脚本全部内联），
// 使其既能被静态服务器以 web/ 为根托管，也能直接 file:// 打开。
// 浏览器与 Node 测试共用 src/engine.js，构建只做原样内联，不改写逻辑。
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

let html = read('src/page.template.html');
const replacements = {
  '/*__CSS__*/': read('styles.css'),
  '/*__ENGINE__*/': read('src/engine.js'),
  '/*__SAMPLE__*/': read('src/sample.generated.js'),
  '/*__APP__*/': read('src/app.js')
};
for (const [token, content] of Object.entries(replacements)) {
  if (html.indexOf(token) === -1) throw new Error('template token missing: ' + token);
  html = html.split(token).join(content);
}

// 内联脚本中不允许出现字面量 </script>（源码均为 DOM API，这里仅做防御性检查）
const scriptBlocks = html.match(/<script>[\s\S]*?<\/script>/g) || [];
for (const block of scriptBlocks) {
  if (block.toLowerCase().indexOf('</script') !== block.toLowerCase().lastIndexOf('</script>')) {
    throw new Error('inline script contains nested </script>');
  }
}

fs.mkdirSync(path.join(root, 'web'), { recursive: true });
const out = path.join(root, 'web', 'index.html');
fs.writeFileSync(out, html, 'utf8');
console.log('built', path.relative(root, out), (Buffer.byteLength(html) / 1024).toFixed(1) + ' KiB');
