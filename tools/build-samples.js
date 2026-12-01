#!/usr/bin/env node
'use strict';
/*
 * 把 samples/cases/*.json 打包成 src/samples.js（浏览器内联样例，file:// 下也可用）。
 * 用法：node tools/build-samples.js
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const casesDir = path.join(root, 'samples', 'cases');
const files = fs.readdirSync(casesDir).filter((f) => f.endsWith('.json')).sort();
const out = {};
for (const f of files) {
  const key = f.replace(/\.json$/, '');
  out[key] = JSON.parse(fs.readFileSync(path.join(casesDir, f), 'utf8'));
}
const banner = '/* 由 tools/build-samples.js 从 samples/cases 生成，请勿手改 */\n';
const body = 'globalThis.BarrierSamples = ' + JSON.stringify(out, null, 2) + ';\n';
fs.writeFileSync(path.join(root, 'src', 'samples.js'), banner + body);
console.log('wrote src/samples.js with ' + files.length + ' cases: ' + files.join(', '));
