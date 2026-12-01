#!/usr/bin/env node
/* 把 index.html + src/*.css + src/*.js 内联成单文件，供发布使用。 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (m, href) => {
  if (/^https?:/.test(href)) return m; // 外链字体保留
  const css = fs.readFileSync(path.join(root, href), 'utf8');
  return '<style>\n' + css + '\n</style>';
});

html = html.replace(/<script src="([^"]+)"><\/script>/g, (m, src) => {
  if (/^https?:/.test(src)) return m;
  const js = fs.readFileSync(path.join(root, src), 'utf8');
  return '<script>\n' + js + '\n</script>';
});

const out = path.join(root, 'dist', 'raid-credit.html');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log('wrote ' + out + '  (' + (Buffer.byteLength(html) / 1024).toFixed(1) + ' KB)');
