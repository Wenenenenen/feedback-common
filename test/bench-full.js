#!/usr/bin/env node
/*
 * test/bench-full.js — 满额日志性能与一致性基准
 *
 * 生成 4096 轴 / 60000 指令 / 12000 预设查询的确定性日志：
 *   node test/bench-full.js                 仅基准 + 抽样对拍
 *   node test/bench-full.js <输出.json>     同时把满额日志写到该路径（可在网页导入）
 *   FULL_LOG_OUT=/path.json node test/bench-full.js
 *
 * 验收线：全部预设查询 < 8000ms。
 */
'use strict';

const fs = require('fs');
const GE = require('../js/gear-engine.js');

const outPath = process.argv[2] || process.env.FULL_LOG_OUT || null;
const BUDGET_MS = 8000;

console.log('生成满额日志（4096 轴 / 60000 指令 / 12000 查询，seed=46793）...');
const gen0 = process.hrtime.bigint();
const doc = GE.createStressLog({ shaftCount: 4096, eventCount: 60000, queryCount: 12000, seed: 46793 });
const genMs = Number(process.hrtime.bigint() - gen0) / 1e6;
console.log('  生成耗时 ' + genMs.toFixed(1) + 'ms，JSON 体积 ' +
  (Buffer.byteLength(JSON.stringify(doc), 'utf8') / 1048576).toFixed(2) + ' MiB');

if (outPath) {
  fs.writeFileSync(outPath, JSON.stringify(doc));
  console.log('  已写入 ' + outPath + ' (' + (fs.statSync(outPath).size / 1048576).toFixed(2) + ' MiB)');
}

const prep0 = process.hrtime.bigint();
const p = GE.prepareDocument(doc);
const prepMs = Number(process.hrtime.bigint() - prep0) / 1e6;
console.log('预处理 ' + prepMs.toFixed(1) + 'ms（内部节点 ' + p.shaftIds.length + '，查询 ' + p.queryCount + '）');

function runOnce(label) {
  const t0 = process.hrtime.bigint();
  const b = GE.runPresetQueries(p);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('  ' + label + ': 批量演算 ' + ms.toFixed(1) + 'ms（引擎计时 ' + b.elapsedMs.toFixed(1) + 'ms）');
  return { b, ms };
}

const r1 = runOnce('第 1 次');
const r2 = runOnce('第 2 次');
const best = Math.min(r1.ms, r2.ms);
const worst = Math.max(r1.ms, r2.ms);
console.log('  最佳 ' + best.toFixed(1) + 'ms / 最差 ' + worst.toFixed(1) + 'ms / 预算 ' + BUDGET_MS + 'ms');

// 单时刻快照成本（网页拖动到任意指令）
const snapTimes = [];
for (const k of [0, 10000, 30000, 60000]) {
  const t0 = process.hrtime.bigint();
  const a = GE.analyzePrefix(p, k);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  snapTimes.push(ms);
  console.log('  analyzePrefix(k=' + k + ') ' + ms.toFixed(1) + 'ms（组 ' + a.groups.length +
    '，活动边 ' + a.activeEdges.length + '，活动马达 ' + a.activeMotorCount + '）');
}

// 抽样对拍：批量线段树结果 vs 逐前缀重放。
// 卡死组的树内标称比值随求值顺序（生成树选择）可能不同，语义上只要求
// sameGroup / locked 一致；一致组必须比值与精确转速完全相同。
console.log('抽样对拍批量结果与 analyzePrefix ...');
const b = r2.b;
let mismatches = 0;
let checked = 0;
let consistentChecked = 0;
let lockedChecked = 0;
const step = Math.max(1, Math.floor(b.queries.length / 200));
for (let i = 0; i < b.queries.length; i += step) {
  const q = b.queries[i];
  const snap = GE.analyzePrefix(p, q.eventIndex);
  const ans = snap.dsu.pairAnswer(p.nodeOf.get(q.from), p.nodeOf.get(q.to));
  const expect = GE.formatAnswer(ans, p, q.from, q.to);
  checked++;
  const hardFields = ['sameGroup', 'locked'];
  for (const f of hardFields) {
    if (JSON.stringify(q.result[f]) !== JSON.stringify(expect[f])) {
      mismatches++;
      console.error('  硬结论不一致 @event ' + q.eventIndex + ' pair ' + q.from + '->' + q.to +
        ' field ' + f + ': batch=' + JSON.stringify(q.result[f]) + ' replay=' + JSON.stringify(expect[f]));
    }
  }
  if (!expect.locked && expect.sameGroup) {
    consistentChecked++;
    const valueFields = ['ratioText', 'motorized', 'speedFromText', 'speedToText'];
    for (const f of valueFields) {
      if (JSON.stringify(q.result[f]) !== JSON.stringify(expect[f])) {
        mismatches++;
        console.error('  一致组数值不一致 @event ' + q.eventIndex + ' pair ' + q.from + '->' + q.to +
          ' field ' + f + ': batch=' + JSON.stringify(q.result[f]) + ' replay=' + JSON.stringify(expect[f]));
      }
    }
  } else if (expect.locked) {
    lockedChecked++;
  }
}
console.log('  对拍 ' + checked + ' 条（一致组 ' + consistentChecked + '，卡死组 ' + lockedChecked +
  '，跨组 ' + (checked - consistentChecked - lockedChecked) + '），不一致 ' + mismatches);

// ---- 结构化写实满额日志（128 条一致传动链 + 故障窗口） ----
console.log('\n生成结构化写实满额日志（style=structured）...');
const sdoc = GE.createStressLog({ shaftCount: 4096, eventCount: 60000, queryCount: 12000, seed: 46794, style: 'structured' });
const sp = GE.prepareDocument(sdoc);
const sb0 = process.hrtime.bigint();
const sb = GE.runPresetQueries(sp);
const sMs = Number(process.hrtime.bigint() - sb0) / 1e6;
const sVerdicts = { same: 0, locked: 0, different: 0 };
sb.queries.forEach(q => {
  if (q.result.locked) sVerdicts.locked++;
  else if (q.result.sameGroup) sVerdicts.same++;
  else sVerdicts.different++;
});
console.log('  结构化批量 ' + sMs.toFixed(1) + 'ms；结论分布 ' + JSON.stringify(sVerdicts));
let sMismatch = 0, sChecked = 0, sConsistent = 0;
const sStep = Math.max(1, Math.floor(sb.queries.length / 100));
for (let i = 0; i < sb.queries.length; i += sStep) {
  const q = sb.queries[i];
  const snap = GE.analyzePrefix(sp, q.eventIndex);
  const ans = snap.dsu.pairAnswer(sp.nodeOf.get(q.from), sp.nodeOf.get(q.to));
  const expect = GE.formatAnswer(ans, sp, q.from, q.to);
  sChecked++;
  if (q.result.locked !== expect.locked || q.result.sameGroup !== expect.sameGroup) {
    sMismatch++;
    console.error('  结构化硬结论不一致 @event ' + q.eventIndex);
  }
  if (expect.sameGroup && !expect.locked) {
    sConsistent++;
    if (q.result.ratioText !== expect.ratioText || q.result.speedToText !== expect.speedToText) {
      sMismatch++;
      console.error('  结构化数值不一致 @event ' + q.eventIndex);
    }
  }
}
console.log('  结构化对拍 ' + sChecked + ' 条（一致 ' + sConsistent + '），不一致 ' + sMismatch);

const totalWorst = prepMs + worst;
const ok = worst < BUDGET_MS && mismatches === 0 && sMs < BUDGET_MS && sMismatch === 0 && sVerdicts.same > 1000;
console.log('');
console.log(ok
  ? 'PASS: 对抗日志 ' + worst.toFixed(0) + 'ms、结构化日志 ' + sMs.toFixed(0) + 'ms 均 < 8000ms，对拍一致且写实日志含大量健康组查询。'
  : 'FAIL: 预算或一致性未达标（adversarial worst=' + worst.toFixed(0) + 'ms mismatches=' + mismatches +
    '；structured ' + sMs.toFixed(0) + 'ms mismatches=' + sMismatch + ' same=' + sVerdicts.same + '）');
process.exit(ok ? 0 : 1);
