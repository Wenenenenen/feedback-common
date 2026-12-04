#!/usr/bin/env node
'use strict';
/* 生成一份满额（默认 18 词典 × 50000 页）同结构 JSON 到指定路径，
 * 便于用真实文件走 fetch/导入链路做浏览器压测。
 * 用法：node tools/gen-full-data.cjs [输出路径] [页数] [词典数]
 */
const fs = require('node:fs');
const path = require('node:path');
const P = require(path.join(__dirname, '..', 'src', 'planner.js'));

const out = process.argv[2] || path.join(__dirname, '..', 'samples', 'archive-dictionaries.full.json');
const np = Number(process.argv[3] || 50000);
const nd = Number(process.argv[4] || 18);

const data = P.generateStressDataset({ pages: np, dictionaries: nd, seed: 20261205 });
fs.writeFileSync(out, JSON.stringify(data), 'utf8');
const sizeMB = (fs.statSync(out).size / 1024 / 1024).toFixed(2);
console.log(`已写入 ${out}：${nd} 词典 / ${np} 页 / ${sizeMB} MB`);
