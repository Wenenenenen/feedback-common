#!/usr/bin/env node
/*
 * 命令行校验入口：node tools/analyze-cli.mjs <case.json> [--repair out.json]
 * 退出码：0=零问题；2=发现问题/输入错误；1=用法或读取错误。
 */
import { readFile, writeFile } from 'node:fs/promises';
import BE from '../src/engine.js';

const args = process.argv.slice(2);
const file = args[0];
if (!file || file.startsWith('--')) {
  console.error('用法: node tools/analyze-cli.mjs <case.json> [--repair <repaired.json>]');
  process.exit(1);
}
let text;
try {
  text = await readFile(file, 'utf8');
} catch (e) {
  console.error('读取失败: ' + e.message);
  process.exit(1);
}
const parsed = BE.parseJSON(text);
if (parsed.error) {
  console.error(parsed.error);
  process.exit(1);
}
const doc = parsed.doc;
const report = BE.analyze(doc);
const summary = {
  file,
  name: report.name,
  ok: report.ok,
  durationMs: report.durationMs,
  counts: report.counts,
  byCode: report.byCode,
  deadlockCycles: report.semaphoreGraph.cycles.map((c) => c.ids),
  findings: report.findings.map((f) => ({
    code: f.code, kind: f.kind, commandId: f.commandId, queue: f.queue,
    fixableInQueue: f.fixableInQueue, message: f.message
  }))
};
console.log(JSON.stringify(summary, null, 2));

const ri = args.indexOf('--repair');
if (ri >= 0) {
  const out = args[ri + 1];
  if (!out) { console.error('--repair 需要输出路径'); process.exit(1); }
  const result = BE.repair(doc);
  await writeFile(out, BE.toJSON(result.doc), 'utf8');
  console.error('[repair] 插入屏障 ' + result.count + ' 条；intraClean=' + result.intraClean +
    '；队内残留 ' + result.residual.length + '；不可队内处理 ' + result.unfixable.length + ' -> ' + out);
  const re = BE.analyze(result.doc);
  console.error('[repair] 修补后分析 ok=' + re.ok + ' findings=' + re.findings.length +
    ' durationMs=' + re.durationMs);
}
process.exit(report.ok ? 0 : 2);
