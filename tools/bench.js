/*
 * 满额性能基准（严格按验收点 5 的构造）：
 *  3 万点一条链（29999 段），每段有费用 1 的基线边 + 费用 2 的平行替代，
 *  其余平行边用费用 3 补到 120000 条。
 *  期望：基线 29999 段、费用 29999；每行单封结果均为 30000；基线+整张表 < 8000ms。
 *
 * 用法：node tools/bench.js
 */
const fs = require('node:fs');
const path = require('node:path');
const E = require('../src/engine.js');
const { buildStressGraph } = require('./stress-graph.js');

const NODES = 30000;
const TARGET_ROADS = 120000;

function main() {
  const data = buildStressGraph();
  if (data.nodes.length !== 30000 || data.roads.length !== 120000) {
    throw new Error('基准图规模构造错误');
  }

  // 模拟真实导入：先 JSON 序列化/解析一遍
  const json = JSON.stringify(data);
  const parsed = JSON.parse(json);
  console.log(`graph: nodes=${parsed.nodes.length} roads=${parsed.roads.length} json=${(Buffer.byteLength(json) / 1048576).toFixed(2)}MB`);

  const t0 = process.hrtime.bigint();
  const model = E.normalizeGraph(parsed);
  const t1 = process.hrtime.bigint();
  const res = E.analyzeModel(model);
  const t2 = process.hrtime.bigint();
  const normMs = Number(t1 - t0) / 1e6;
  const analyzeMs = Number(t2 - t1) / 1e6;
  const totalMs = normMs + analyzeMs;

  const baseLen = res.baseline.rids.length;
  const baseCost = res.baseline.cost;
  const bad = res.rows.filter((r) => !r.reachable || r.cost !== 30000);

  // 抽几行做点击改道（首行、中间行、末行），验证交互路径也正确
  const samples = [res.rows[0], res.rows[Math.floor(res.rows.length / 2)], res.rows[res.rows.length - 1]];
  const detourTimes = [];
  for (const row of samples) {
    const d0 = process.hrtime.bigint();
    const d = E.computeDetour(model, res, row.closureRid);
    detourTimes.push(Number(process.hrtime.bigint() - d0) / 1e6);
    if (!d.reachable || d.cost !== 30000 || d.rids.includes(row.closureRid)) {
      throw new Error(`抽点改道错误: closure=${row.closureId} ` + JSON.stringify({ reachable: d.reachable, cost: d.cost }));
    }
  }

  console.log(JSON.stringify({
    baselineSegments: baseLen,
    baselineCost: baseCost,
    tableRows: res.rows.length,
    rowsNot30000OrUnreachable: bad.length,
    unreachableCount: res.unreachableCount,
    candidates: res.candidateCount,
    normalizeMs: normMs.toFixed(1),
    analyzeMs: analyzeMs.toFixed(1),
    totalMs: totalMs.toFixed(1),
    detourMsSample: detourTimes.map((x) => x.toFixed(1)),
    budgetMs: 8000,
    pass8s: totalMs < 8000,
  }, null, 2));

  // 落一份基准图，供浏览器页面验证复用
  const out = path.join(__dirname, '..', 'tools', 'stress-graph.json');
  fs.writeFileSync(out, json);
  console.log('wrote', out);

  if (baseLen !== 29999) throw new Error(`基线长度应为 29999，实际 ${baseLen}`);
  if (baseCost !== 29999) throw new Error(`基线费用应为 29999，实际 ${baseCost}`);
  if (res.rows.length !== 29999) throw new Error(`费用表应有 29999 行，实际 ${res.rows.length}`);
  if (bad.length !== 0) throw new Error(`有 ${bad.length} 行结果不是 30000 或不可达`);
  if (totalMs >= 8000) throw new Error(`计算耗时 ${totalMs.toFixed(0)}ms 超过 8000ms 预算`);
  console.log('BENCH PASS');
}

main();
