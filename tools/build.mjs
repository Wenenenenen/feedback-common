#!/usr/bin/env node
// 生成浏览器用的两个产物：
//   src/worker-source.js —— core.js + worker.entry.js 拼接（经典 Worker 可直接加载）
//   src/sample-b64.js    —— 内置 samples/crossover-cases.zip 的 base64（file:// 下
//                            fetch 本地 zip 被拦时，“载入示例”仍可用）
// 用法：node tools/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const core = fs.readFileSync(path.join(root, 'src/core.js'), 'utf8');
const entry = fs.readFileSync(path.join(root, 'src/worker.entry.js'), 'utf8');
const workerBanner = `/* 自动生成：由 tools/build.mjs 拼接 src/core.js 与 src/worker.entry.js，请勿手改。 */\n`;
fs.writeFileSync(path.join(root, 'src/worker-source.js'), workerBanner + '\n' + core + '\n' + entry + '\n');
console.log('wrote src/worker-source.js', (workerBanner + core + entry).length, 'chars');

const zip = fs.readFileSync(path.join(root, 'samples/crossover-cases.zip'));
const b64 = zip.toString('base64');
const sampleJs = `/* 自动生成：samples/crossover-cases.zip 的 base64 内嵌副本，供 file:// 直接打开页面时载入示例。 */\n(function (root, factory) {\n  const api = factory();\n  if (typeof module === 'object' && module.exports) module.exports = api;\n  else root.CrossoverSampleB64 = api;\n})(typeof globalThis !== 'undefined' ? globalThis : this, function () {\n  'use strict';\n  return { zipBase64: ${JSON.stringify(b64)} };\n});\n`;
fs.writeFileSync(path.join(root, 'src/sample-b64.js'), sampleJs);
console.log('wrote src/sample-b64.js', b64.length, 'base64 chars');
