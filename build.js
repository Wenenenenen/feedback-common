#!/usr/bin/env node
/* 把引擎、样例与界面内联成一个单文件 HTML：build/barge-trim-surveyor.html */
'use strict';
const fs = require('fs');
const path = require('path');

const root = __dirname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const engine = read('src/engine.js');
const app = read('src/app.js');
const page = read('src/page.html');
const sample = read('samples/barge-trim.json');
const sampleData = JSON.parse(sample);

function inlineScript(code) {
  // 防止内容里出现 </script> 提前终止
  return code.replace(/<\/script/gi, '<\\/script');
}

if (!page.includes('/*@@ENGINE@@*/') || !page.includes('/*@@SAMPLE@@*/') || !page.includes('/*@@APP@@*/')) {
  console.error('src/page.html 缺少内联占位符');
  process.exit(1);
}

let out = page
  .replace('/*@@ENGINE@@*/', () => inlineScript(engine))
  .replace('/*@@SAMPLE@@*/', () => inlineScript(
    'window.BARGE_SAMPLE = ' + JSON.stringify(sampleData) + ';'))
  .replace('/*@@APP@@*/', () => inlineScript(app));

fs.mkdirSync(path.join(root, 'build'), { recursive: true });
fs.writeFileSync(path.join(root, 'build', 'barge-trim-surveyor.html'), out, 'utf8');
fs.writeFileSync(path.join(root, 'index.html'), out, 'utf8');

/* 供 Artifact 发布的正文版本：去掉外层文档骨架，title 与 style 留在文件顶部 */
const artifact = out
  .replace(/^<!doctype html>\s*/i, '')
  .replace(/<html[^>]*>\s*/i, '')
  .replace(/<head>\s*/i, '')
  .replace(/<\/head>\s*/i, '')
  .replace(/<body>\s*/i, '')
  .replace(/<\/body>\s*/i, '')
  .replace(/<\/html>\s*$/i, '');
fs.writeFileSync(path.join(root, 'build', 'artifact.html'), artifact, 'utf8');

const bytes = Buffer.byteLength(out);
console.log('built index.html / build/barge-trim-surveyor.html / build/artifact.html  ' +
  (bytes / 1024).toFixed(1) + ' KB');
