#!/usr/bin/env node
'use strict';
/* 满额性能基准：18 词典 × 50000 页，测量从求解到方案自洽校验的耗时。
 * 用法：node tools/bench-full.cjs [pages] [dicts]
 */
const path = require('node:path');
const P = require(path.join(__dirname, '..', 'src', 'planner.js'));

const np = Number(process.argv[2] || 50000);
const nd = Number(process.argv[3] || 18);

const data = P.generateStressDataset({ pages: np, dictionaries: nd, seed: 20261205 });
const norm = P.normalizeProblem(data);
if (!norm.ok) { console.error('规范化失败:', norm.errors); process.exit(1); }

function bench(label, opts) {
  // 预热一次（JIT/缓存），再正式计时 3 次取最小
  P.solve(norm.problem, opts);
  let best = Infinity, last;
  for (let i = 0; i < 3; i++) {
    const t0 = process.hrtime.bigint();
    const res = P.solve(norm.problem, opts);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    best = Math.min(best, ms);
    last = res;
  }
  const plan = last.plan;
  const sumPages = plan.pages.reduce((s, p) => s + p.bytes, 0);
  const consistent = sumPages + plan.totals.dictionaryHeaderBytes === plan.totals.totalBytes;
  console.log(
    `${label}: best=${best.toFixed(1)}ms (预算 ${P.BUDGET_MS}ms) ` +
    `选中=${plan.selectedDictionaryCount}/${nd} 总字节=${plan.totals.totalBytes} ` +
    `自洽=${consistent} 一致性=${last.consistencyOk}`
  );
  if (best >= P.BUDGET_MS || !consistent || !last.consistencyOk) process.exitCode = 1;
}

console.log(`数据规模: ${nd} 词典 × ${np} 页（确定性种子 20261205）`);
bench('cap=18 全量枚举', { cap: 18 });
bench('cap=6  紧上限', { cap: 6 });
bench('锁定 3 本 + cap=6', { cap: 6, locked: [1, 2, 3] });
