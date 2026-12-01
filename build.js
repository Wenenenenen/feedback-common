#!/usr/bin/env node
'use strict';
/*
 * 构建单文件页面 index.html：把 styles.css、engine.js（去掉 Node UMD 分支）、
 * samples.js、app.js 内联进 src/page.template.html 的占位符。
 * 产物无外部依赖，file:// 双击即可离线运行。
 */
const fs = require('fs');
const path = require('path');

const root = __dirname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let html = read('src/page.template.html');
const css = read('src/styles.css');
let engine = read('src/engine.js');
const samples = read('src/samples.js');
const app = read('src/app.js');

// 把引擎的 UMD 头部替换为浏览器专用挂载（与参考任务同一约定）
const umdHead = `(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BarrierEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {`;
const browserHead = `(function (root, factory) { root.BarrierEngine = factory(); })(typeof globalThis !== 'undefined' ? globalThis : this, function () {`;
if (engine.indexOf(umdHead) < 0) {
  // 容错：用正则匹配空白差异
  engine = engine.replace(
    /\(function \(root, factory\) \{\s*if \(typeof module === 'object' && module\.exports\) module\.exports = factory\(\);\s*else root\.BarrierEngine = factory\(\);\s*\}\)\(typeof globalThis !== 'undefined' \? globalThis : this, function \(\) \{/,
    browserHead
  );
} else {
  engine = engine.replace(umdHead, browserHead);
}
if (engine.indexOf('root.BarrierEngine = factory();') < 0) {
  throw new Error('engine UMD wrapper replacement failed; update build.js');
}

function inject(placeholder, content, label) {
  if (html.indexOf(placeholder) < 0) throw new Error('placeholder ' + placeholder + ' missing in template');
  html = html.replace(placeholder, () => content);
  console.log('  inlined ' + label + ' (' + (Buffer.byteLength(content) / 1024).toFixed(1) + ' KiB)');
}

inject('/*__STYLES__*/', css, 'styles.css');
inject('/*__ENGINE__*/', engine, 'engine.js');
inject('/*__SAMPLES__*/', samples, 'samples.js');
inject('/*__APP__*/', app, 'app.js');

fs.writeFileSync(path.join(root, 'index.html'), html);
const kb = (Buffer.byteLength(html) / 1024).toFixed(1);
console.log('wrote index.html (' + kb + ' KiB)');
