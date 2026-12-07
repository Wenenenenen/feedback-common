// 命令行入口：与页面同一份 core，输出逐分 CSV 与摘要，便于对账。
// 用法：node tests/cli.mjs <trials.json> [--csv]
import fs from 'fs';
import { validateRecords, analyze } from '../src/core.mjs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('用法：node tests/cli.mjs <trials.json> [--csv]');
  process.exit(2);
}
let raw;
try {
  raw = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  console.error('JSON 解析失败：' + e.message);
  process.exit(1);
}
const v = validateRecords(raw);
if (v.errors.length) {
  for (const e of v.errors) console.error((e.batchId ? '[' + e.batchId + '] ' : '') + e.message);
  console.error('拒绝计算。');
  process.exit(1);
}
const r = analyze(v.batches);
if (!r.ok) {
  console.error('拒绝计算：' + r.error);
  process.exit(1);
}
if (args.includes('--csv')) {
  process.stdout.write(r.csv);
} else {
  console.log('批次 ' + r.batches.length + ' · 槽位 ' + r.batches.reduce((s, b) => s + b.n, 0) + ' · 计入作答 ' + r.E);
  console.log('实得分 ' + r.observed + ' / ' + r.E);
  for (const b of r.batches) console.log('  ' + b.id + ': 非 fixed ' + b.freeSlots + '，A 名额 ' + b.kFree + '，分母 ' + b.denomText);
  console.log('总分母 ' + r.denominator.toString());
  console.log('P(命中 ≥ 实得分) = ' + r.geFraction + ' ≈ ' + r.geProb.toFixed(6));
  console.log('逐分：');
  for (const row of r.rows.slice(0, 30)) console.log('  ' + row.score + ' ' + row.fraction);
  if (r.rows.length > 30) console.log('  …共 ' + r.rows.length + ' 个分数（--csv 输出全部）');
}
