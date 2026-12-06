/*
 * tools/build-samples.js — 把 samples/ 下的官方样例内嵌为 js/samples.js，
 * 使页面通过 file:// 直接打开时也能「载入样例」（无需 HTTP fetch）。
 * 用法：node tools/build-samples.js
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const pgmPath = path.join(root, 'samples', 'edges_64x64.pgm');
const cfgPath = path.join(root, 'samples', 'slices_basic.json');
const outPath = path.join(root, 'js', 'samples.js');

const pgmB64 = fs.readFileSync(pgmPath).toString('base64');
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));

const banner = `/*
 * samples.js — 由 tools/build-samples.js 从 samples/ 官方样例生成，请勿手改。
 * 提供「载入样例」按钮所需的 P5 PGM（base64）与切片配置；浏览器与 Node 均可用。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.IntraSamples = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const SAMPLE_PGM_B64 = ${JSON.stringify(pgmB64)};
  const SAMPLE_CONFIG = ${JSON.stringify(cfg, null, 2)};
  return { SAMPLE_PGM_B64, SAMPLE_CONFIG };
});
`;

fs.writeFileSync(outPath, banner, 'utf8');
console.log('wrote', outPath, banner.length, 'bytes; pgm b64', pgmB64.length, 'chars');
