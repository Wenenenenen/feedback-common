/*
 * bench.cjs — 满额 180000 条数据的命令行性能基准
 * 运行：node tools/bench.cjs
 *
 * 模拟验收点 5 的完整切换循环（捷径关 -> 开 -> 关），
 * 分别报告规范化、整表 analyze、单条绕路重建的耗时。
 */
'use strict';
const path = require('path');
const E = require(path.join(__dirname, '..', 'js', 'engine.js'));
const { buildStressData } = require(path.join(__dirname, 'stress-gen.cjs'));

function ms(big) { return Number(big) / 1e6; }

const data = buildStressData();
console.log('规模：', JSON.stringify(data.meta));

let t = process.hrtime.bigint();
const parsed = E.parseModel(data);
console.log('规范化 parseModel：' + ms(process.hrtime.bigint() - t).toFixed(1) + ' ms，错误 ' + parsed.errors.length);
const model = parsed.model;
const shortcutId = data.meta.shortcutId;
const shortcut = model.edgeById.get(shortcutId);

function round(label) {
  t = process.hrtime.bigint();
  const a = E.analyze(model);
  const analyzeMs = ms(process.hrtime.bigint() - t);
  t = process.hrtime.bigint();
  const route = E.findBypassRoute(model, a.rows[0]);
  const routeMs = ms(process.hrtime.bigint() - t);
  console.log(
    label.padEnd(14),
    'analyze ' + analyzeMs.toFixed(1).padStart(7) + ' ms',
    '| 引擎自计 ' + a.engineMs.toFixed(1).padStart(7) + ' ms',
    '| 不动点 ' + a.dominators.passes + ' 轮',
    '| 计数', JSON.stringify(a.counts),
    '| 首条绕路', JSON.stringify(route.edgeIds),
    '| 单条选路 ' + routeMs.toFixed(2) + ' ms'
  );
  return analyzeMs;
}

round('初始(捷径关)');
shortcut.on = true;
const openTimes = [];
for (let i = 0; i < 5; i++) openTimes.push(round('打开捷径#' + i));
shortcut.on = false;
const closeTimes = [];
for (let i = 0; i < 3; i++) closeTimes.push(round('关闭捷径#' + i));

const best = Math.min.apply(null, openTimes.concat(closeTimes));
console.log('\n最快整表重算 ' + best.toFixed(1) + ' ms；8000 ms 预算：' + (best < 8000 ? '通过 ✅' : '超出 ❌'));
process.exit(best < 8000 ? 0 : 1);
