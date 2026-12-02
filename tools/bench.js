'use strict';
/*
 * 满额性能基准：生成约定上限规模（30000 状态 / 80000 操作 / 240000 结果），
 * 测量 导入解析 + 校验规范化 + 求解 + 导出 的耗时与内存，
 * 并模拟“满额改动”（随机开关结果、改目标）后的重复求解延迟。
 *
 * 用法：node tools/bench.js [--case random|allwin] [--rounds N]
 */
const E = require('../assets/engine.js');

const LIMITS = { states: 30000, actions: 80000, results: 240000 };

function makeRaw(kind) {
  const N = LIMITS.states, A = LIMITS.actions, R = LIMITS.results;
  const states = Array.from({ length: N }, (_, i) => ({ id: i, name: `状态${i}` }));
  const goalId = N - 1;
  const failureIds = kind === 'random' ? [1, 2, 3] : [];
  const actions = [];
  let made = 0;
  // 每个操作 1..4 个结果，凑满 R
  for (let ai = 0; ai < A; ai++) {
    const nres = Math.min(2 + (ai % 3), R - made); // 每操作 2..4 个，均值 3 => 80k 操作正好 240k 结果
    const results = [];
    const src = ai % N; // 操作均匀分布到状态（每状态约 2.67 个操作）
    for (let j = 0; j < nres; j++) {
      if (kind === 'allwin') {
        results.push([goalId, 0, true]);
      } else {
        const to = (ai * 7919 + j * 104729 + (ai * j) % N) % N; // 确定性伪随机目标
        const cost = (ai + j * 3) % 8; // 0..7
        const enabled = ((ai * 31 + j * 17) % 100) >= 8; // 92% 启用
        results.push([to, cost, enabled]);
      }
      made++;
    }
    actions.push({ id: 1000 + ai, state: src, results });
    if (made >= R) break;
  }
  return {
    说明: 'benchmark generated',
    states,
    actions,
    goals: [goalId],
    failure: failureIds,
    query: [0, 7],
    _actualResults: made,
  };
}

function timeit(label, fn) {
  const t0 = process.hrtime.bigint();
  const out = fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  ${label.padEnd(28)} ${ms.toFixed(1).padStart(9)} ms`);
  return { out, ms };
}

function main() {
  const args = process.argv.slice(2);
  const kind = args.includes('--allwin') ? 'allwin' : 'random';
  const roundsIdx = args.indexOf('--rounds');
  const rounds = roundsIdx >= 0 ? parseInt(args[roundsIdx + 1], 10) : 12;

  console.log(`\n=== checkpoint-trap 满额基准 (case=${kind}) ===`);
  const raw0 = makeRaw(kind);
  console.log(`规模: states=${raw0.states.length} actions=${raw0.actions.length} results=${raw0._actualResults}`);

  const text = JSON.stringify(raw0);
  console.log(`JSON 体积: ${(Buffer.byteLength(text) / 1024 / 1024).toFixed(1)} MB`);
  const parsed = timeit('JSON.parse(导入文本)', () => JSON.parse(text)).out;

  const { model, issues } = timeit('normalize 校验+规范化', () => E.normalize(parsed)).out;
  const errs = issues.filter((i) => i.level === 'error');
  const warns = issues.filter((i) => i.level === 'warning');
  console.log(`  issues: ${errs.length} errors, ${warns.length} warnings`);
  if (!model) { console.error('规范化失败', errs.slice(0, 5)); process.exit(1); }
  console.log(`  启用结果=${model.counts.enabledResults} 撤空操作=${model.counts.emptyActions}`);

  const { out: sol, ms: solveMs } = timeit('solve 首次求解', () => E.solve(model));
  console.log('  stats:', JSON.stringify(sol.stats));

  const q = E.queryReport(model, sol, 0, 7);
  console.log(`  查询 [状态0, 券7] => verdict=${q.verdict} steps=${q.steps} action=#${q.actionId}`);

  timeit('buildReport(含全量反例)', () => E.buildReport(model, sol, 0, 7, { includeAllCounterexamples: true }));
  const csvStr = timeit('strategyCsv', () => E.strategyCsv(model, sol)).out;
  console.log(`  strategy CSV: ${(Buffer.byteLength(csvStr) / 1024 / 1024).toFixed(2)} MB`);
  timeit('stepsMatrixCsv', () => E.stepsMatrixCsv(model, sol));

  // 模拟满额改动：随机翻转结果启用标志 + 改目标，每次重新规范化+求解
  console.log(`\n--- ${rounds} 轮满额改动后重算（翻转 200 个结果 + 切换目标）---`);
  const lat = [];
  const targetChoices = [model.states.length - 1, 12345, 777, 29999];
  for (let r = 0; r < rounds; r++) {
    const raw = JSON.parse(text); // 深拷贝
    for (let k = 0; k < 200; k++) {
      const ai = (r * 997 + k * 131) % raw.actions.length;
      const a = raw.actions[ai];
      if (a.results.length) {
        const ri = (r * 7 + k * 3) % a.results.length;
        a.results[ri][2] = !a.results[ri][2];
      }
    }
    raw.goals = [targetChoices[r % targetChoices.length]];
    const t0 = process.hrtime.bigint();
    const norm = E.normalize(raw);
    if (!norm.model) { console.error('改动后规范化失败', norm.issues.filter(i => i.level === 'error').slice(0, 3)); process.exit(1); }
    const s2 = E.solve(norm.model);
    const q2 = E.queryReport(norm.model, s2, 0, r % 8);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    lat.push(ms);
    console.log(`  round ${String(r + 1).padStart(2)}: ${ms.toFixed(1).padStart(8)} ms  verdict=${q2.verdict.padEnd(12)} steps=${q2.steps}`);
  }
  lat.sort((a, b) => a - b);
  const avg = lat.reduce((x, y) => x + y, 0) / lat.length;
  console.log(`\n重算延迟: min=${lat[0].toFixed(1)}ms median=${lat[Math.floor(lat.length / 2)].toFixed(1)}ms max=${lat[lat.length - 1].toFixed(1)}ms avg=${avg.toFixed(1)}ms`);
  console.log(`10 秒预算: ${lat[lat.length - 1] < 10000 ? 'PASS ✅' : 'FAIL ❌'}`);
  const mem = process.memoryUsage();
  console.log(`内存: rss=${(mem.rss / 1024 / 1024).toFixed(0)}MB heapUsed=${(mem.heapUsed / 1024 / 1024).toFixed(0)}MB`);
}

main();
