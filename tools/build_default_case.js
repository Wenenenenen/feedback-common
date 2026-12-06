/*
 * 从 cases/case1（samples/return-mix-cases.zip 解压后的案件包）生成
 * js/default-case-data.js：把 case.json 与 WAV 以 base64 内嵌，
 * 使 index.html 无需服务器、无需 fetch 即可直接打开并加载内置案件。
 *
 * 用法：node tools/build_default_case.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const caseDir = path.join(root, 'cases', 'case1');
const outFile = path.join(root, 'js', 'default-case-data.js');

const json = JSON.parse(fs.readFileSync(path.join(caseDir, 'case.json'), 'utf8'));
const filesB64 = {};
for (const src of json.sources) {
  const p = path.join(caseDir, src.file);
  filesB64[src.file] = fs.readFileSync(p).toString('base64');
}

const banner =
  '/* 自动生成：内置案件 cases/case1（源自 samples/return-mix-cases.zip）。\n' +
  ' * 请勿手工编辑；修改案件后运行 `node tools/build_default_case.js` 重新生成。\n' +
  ' * 浏览器挂到 window.DEFAULT_CASE_PACK；Node 下 module.exports 同对象。\n' +
  ' */\n';

const body =
  '(function (root, factory) {\n' +
  '  const api = factory();\n' +
  "  if (typeof module !== 'undefined' && module.exports) module.exports = api;\n" +
  '  root.DEFAULT_CASE_PACK = api;\n' +
  "})(typeof self !== 'undefined' ? self : globalThis, function () {\n" +
  "  'use strict';\n" +
  '  return ' + JSON.stringify({ id: 'case1', sourceLabel: '内置 case1', json, filesB64 }, null, 2) + ';\n' +
  '});\n';

fs.writeFileSync(outFile, banner + body, 'utf8');
console.log('wrote', path.relative(root, outFile),
  '(' + (fs.statSync(outFile).size / 1024).toFixed(1) + ' KiB,',
  Object.keys(filesB64).length, 'wavs)');
