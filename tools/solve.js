#!/usr/bin/env node
'use strict';
/*
 * 命令行求解器 / 校验器（与网页共用 assets/engine.js）。
 *
 * 用法：
 *   node tools/solve.js samples/checkpoint-traps.json
 *   node tools/solve.js data.json --query 0,1
 *   node tools/solve.js data.json --export report.json [--all-ce]
 *   node tools/solve.js data.json --csv-strategy strategy.csv
 *   node tools/solve.js data.json --csv-steps steps.csv
 *
 * 退出码：0 = 数据合法且查询可判定（无论 win/lose）；2 = 数据校验失败（坏引用等）；
 * 3 = 查询起点无保证（便于 CI 审计软锁）；1 = 其他错误。
 */
const fs = require('fs');
const path = require('path');
const E = require(path.join(__dirname, '..', 'assets', 'engine.js'));

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { args.flags[key] = next; i++; }
      else args.flags[key] = true;
    } else args._.push(a);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = args._[0];
  if (!file) {
    console.error('用法: node tools/solve.js <data.json> [--query stateId,tickets] [--export out.json] [--all-ce] [--csv-strategy f] [--csv-steps f]');
    process.exit(1);
  }
  const text = fs.readFileSync(file, 'utf8');
  const parsed = E.parseJsonText(text);
  if (parsed.error) {
    console.error(`JSON 语法错误（第 ${parsed.error.line} 行第 ${parsed.error.col} 列）：${parsed.error.message}`);
    process.exit(2);
  }
  const { model, issues } = E.normalize(parsed.raw);
  const errors = issues.filter((i) => i.level === 'error');
  const warnings = issues.filter((i) => i.level === 'warning');
  for (const w of warnings) console.warn(`[警告] ${w.message}${w.loc && w.loc.path ? ` (${w.loc.path})` : ''}`);
  if (!model) {
    console.error(`\n校验失败，共 ${errors.length} 个错误（已定位）：`);
    for (const e of errors) {
      console.error(`  - [${e.code}] ${e.message}`);
      if (e.loc && e.loc.path) console.error(`      定位: ${e.loc.path}${e.loc.actionId !== undefined ? ` / 操作#${e.loc.actionId}` : ''}${e.loc.resultIndex !== undefined ? ` / 结果[${e.loc.resultIndex}]` : ''}`);
    }
    process.exit(2);
  }

  const sol = E.solve(model);
  console.log(`数据: ${file}`);
  console.log(`规模: ${model.counts.states} 状态 / ${model.counts.actions} 操作 / ${model.counts.results} 结果（启用 ${model.counts.enabledResults}，撤空操作 ${model.counts.emptyActions}）`);
  console.log(`目标: ${model.goalIds.join(', ')}${model.failureIds.length ? ` | 失败状态: ${model.failureIds.join(', ')}` : ''}`);
  console.log(`求解: ${sol.stats.elapsedMs} ms；位置 ${sol.stats.positions}，可保证 ${sol.stats.winningPositions}，无保证/终止 ${sol.stats.losingPositions}`);

  let qState = model.query ? model.query.stateId : model.states[0].id;
  let qTickets = model.query ? model.query.tickets : 0;
  if (args.flags.query) {
    const [s, t] = String(args.flags.query).split(',').map(Number);
    if (!Number.isInteger(s) || !model.stateById.has(s) || !Number.isInteger(t) || t < 0 || t > 7) {
      console.error(`--query 必须是数据中存在的状态编号与 0..7 券数，收到 "${args.flags.query}"`);
      process.exit(1);
    }
    qState = s; qTickets = t;
  }
  const q = E.queryReport(model, sol, qState, qTickets);
  console.log(`\n查询: 状态 #${q.stateId}「${q.stateName}」 @ ${q.tickets} 券 => ${q.verdict.toUpperCase()}`);
  if (q.verdict === 'win') {
    console.log(`  最少保证步数: ${q.steps}；策略首步: 操作 #${q.actionId}`);
    console.log('  最坏路线:');
    for (const s of q.worstPath || []) {
      console.log(`    ${s.step}. 操作#${s.actionId} 结果[${s.resultIndex}] -> #${s.toStateId} ${s.toStateName}（券 ${s.fromTickets}->${s.toTickets}）`);
    }
  } else if (q.verdict === 'lose') {
    console.log(`  无保证；${(q.counterexamples || []).length} 个可选操作各有反例：`);
    for (const c of q.counterexamples || []) {
      const w = c.witness;
      console.log(`    操作 #${c.actionId}: 见证结果[${w ? w.resultIndex : '?'}] (${w ? w.kind : '无'}) — ${w ? w.outcome.message : ''}`);
    }
  } else if (q.verdict === 'fail-terminal') {
    console.log('  该状态是 failure 终止失败状态。');
  } else {
    console.log('  目标位置，0 步胜利。');
  }

  if (args.flags['csv-strategy']) fs.writeFileSync(args.flags['csv-strategy'], E.strategyCsv(model, sol));
  if (args.flags['csv-steps']) fs.writeFileSync(args.flags['csv-steps'], E.stepsMatrixCsv(model, sol));
  if (args.flags.export) {
    const report = E.buildReport(model, sol, qState, qTickets, { includeAllCounterexamples: !!args.flags['all-ce'] });
    fs.writeFileSync(args.flags.export, JSON.stringify(report, null, 2));
    console.log(`\n已导出报告: ${args.flags.export}`);
  }
  process.exit(q.verdict === 'lose' ? 3 : 0);
}

main();
