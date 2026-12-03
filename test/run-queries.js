#!/usr/bin/env node
/*
 * test/run-queries.js — 命令行跑一份日志里的全部预设查询并输出 JSON + 计时
 *
 *   node test/run-queries.js samples/gear-clutches.json
 *   node test/run-queries.js /path/to/full-log.json --quiet
 *
 * 退出码：0 = 全部查询算完且在 8000ms 预算内；1 = 超预算 / 输入错误。
 * 输出 JSON 形状：{ file, elapsedMs, budgetMs, withinBudget, queryCount, queries:[...] }
 */
'use strict';

const fs = require('fs');
const GE = require('../js/gear-engine.js');

const args = process.argv.slice(2);
const quiet = args.includes('--quiet');
const file = args.find(a => !a.startsWith('--'));
if (!file) {
  console.error('用法: node test/run-queries.js <gear-clutches.json> [--quiet]');
  process.exit(2);
}

const BUDGET_MS = 8000;
let raw;
try {
  raw = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  console.error('读取 / 解析失败: ' + e.message);
  process.exit(2);
}

let prepared;
try {
  prepared = GE.prepareDocument(raw);
} catch (e) {
  console.error('输入校验失败: ' + e.message);
  process.exit(2);
}

const batch = GE.runPresetQueries(prepared);
const payload = {
  file: file,
  elapsedMs: Math.round(batch.elapsedMs * 100) / 100,
  budgetMs: BUDGET_MS,
  withinBudget: batch.elapsedMs <= BUDGET_MS,
  shaftCount: batch.shaftCount,
  eventCount: batch.eventCount,
  queryCount: batch.queryCount,
  queries: batch.queries.map(q => ({
    eventIndex: q.eventIndex,
    eventNumber: q.eventNumber,
    from: q.from,
    to: q.to,
    verdict: q.result.locked ? 'locked' : (q.result.sameGroup ? 'same' : 'different'),
    ...q.result
  }))
};

if (quiet) {
  process.stdout.write(JSON.stringify({
    file: file, elapsedMs: payload.elapsedMs, withinBudget: payload.withinBudget,
    queryCount: payload.queryCount,
    locked: payload.queries.filter(q => q.verdict === 'locked').length,
    same: payload.queries.filter(q => q.verdict === 'same').length,
    different: payload.queries.filter(q => q.verdict === 'different').length
  }, null, 2) + '\n');
} else {
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
}
process.exit(payload.withinBudget ? 0 : 1);
