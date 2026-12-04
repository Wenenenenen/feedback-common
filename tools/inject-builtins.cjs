#!/usr/bin/env node
/* 把 samples 下的 JSON 原样注入 index.html 的 <script type="application/json"> 占位符。
 * 仅在维护页面时运行：node tools/inject-builtins.cjs
 * 注入后的 index.html 可直接 file:// 打开（fetch 不可用时回退到内嵌副本）。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const htmlPath = path.join(ROOT, 'index.html');
let html = fs.readFileSync(htmlPath, 'utf8');

function inject(markerId, file) {
  const json = fs.readFileSync(path.join(ROOT, file), 'utf8').trim();
  // JSON 中不允许出现 </script>；做一次防御性转义
  const safe = json.replace(/<\/script>/gi, '<\\/script>');
  const re = new RegExp(`(<script type="application/json" id="${markerId}">)[\\s\\S]*?(</script>)`);
  if (!re.test(html)) throw new Error(`找不到 ${markerId} 脚本块`);
  html = html.replace(re, (_, open, close) => open + safe + close);
  console.log(`注入 ${file} -> #${markerId} (${json.length} 字符)`);
}

inject('builtin-sample', 'samples/polarized-film.json');
inject('builtin-demo', 'samples/demo-256x192.json');
fs.writeFileSync(htmlPath, html);
console.log('index.html 已更新');
