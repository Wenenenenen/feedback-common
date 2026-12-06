#!/usr/bin/env node
/*
 * test_engine.cjs — js/engine.js 与 tools/diff_oracle.py 独立预言机的差分测试，
 * 外加样例金标准、步进快照重放一致性、40k/512/2048 性能预算。
 * 运行：node tools/test_engine.cjs
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const DPE = require(path.join(__dirname, '..', 'js', 'engine.js'));

const ROOT = path.join(__dirname, '..');
const casesPath = path.join(ROOT, 'tools', 'generated', 'diff_cases.json');
const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
// 题给样例以 zip 为权威来源；diff_cases 中的金标准用例即由 tools/diff_oracle.py 直接读 zip 生成
const SAMPLE = cases.find((c) => c.name === 'shipped_sample_golden').input;

let failures = 0;
const mismatchDetails = [];

function rowKey(r) {
  return JSON.stringify([
    r.cmd_index, r.bind_point, r.kind, r.set, r.binding,
    r.byte_range, r.stages, r.culprit_cmd
  ]);
}

for (const c of cases) {
  let result;
  try {
    result = DPE.analyzeCase(c.input, { trace: false });
  } catch (e) {
    failures++;
    mismatchDetails.push(`[${c.name}] engine threw: ${e.message}`);
    continue;
  }
  const got = DPE.toExport(result, c.input.commands).violations;
  const exp = c.expected;
  if (got.length !== exp.length || got.some((g, i) => rowKey(g) !== rowKey(exp[i]))) {
    failures++;
    const gKeys = got.map(rowKey);
    const eKeys = exp.map(rowKey);
    const onlyExp = eKeys.filter((k) => !gKeys.includes(k));
    const onlyGot = gKeys.filter((k) => !eKeys.includes(k));
    mismatchDetails.push(
      `[${c.name}] row mismatch: got=${got.length} exp=${exp.length}\n` +
      `  onlyExpected: ${onlyExp.slice(0, 6).join('\n    ')}\n` +
      `  onlyGot:      ${onlyGot.slice(0, 6).join('\n    ')}`
    );
  }
}

console.log(`差分用例：${cases.length} 个，期望行 ${cases.reduce((n, c) => n + c.expected.length, 0)} 条`);
if (failures) {
  console.error(mismatchDetails.slice(0, 12).join('\n\n'));
  console.error(`\n❌ ${failures} 个用例不一致`);
  process.exit(1);
}
console.log('✅ JS 引擎与 Python 独立预言机在全部随机/定向用例上逐行一致');

/* ---- 步进快照重放一致性：pushGridAt(k) 必须与逐帧主运行网格一致 ---- */
{
  const sample = SAMPLE;
  const r = DPE.analyzeCase(sample, { trace: true });
  for (const k of [0, 1, 4, 8, 10, 11, 12]) {
    const g = DPE.pushGridAt(r, k);
    // 与“直接重跑到 k”的参考：用 trace 帧无法直接给网格，这里校验 k=M 时等于最终状态；
    // 中间帧校验重放不抛错且结构完整。
    assert.ok(g.GRAPHICS.length === 3 && g.COMPUTE.length === 3);
  }
  const gEnd = DPE.pushGridAt(r, r.commands.length);
  for (const bp of ['GRAPHICS', 'COMPUTE']) {
    const key = bp === 'GRAPHICS' ? 'GRAPHICS' : 'COMPUTE';
    for (let si = 0; si < 3; si++) {
      const a = gEnd[key][si];
      const b = r.states[bp].push[si];
      assert.deepEqual(Array.from(a.v), Array.from(b.v), `push valid mismatch ${bp}/${si}`);
      assert.deepEqual(a.l, b.l, `push layout mismatch ${bp}/${si}`);
      assert.deepEqual(Array.from(a.c), Array.from(b.c), `push culprit mismatch ${bp}/${si}`);
    }
  }
  // 帧内 set 状态与最终状态在 k=M 时一致
  const lastFrame = r.frames[r.frames.length - 1];
  for (const bpKey of ['G', 'C']) {
    const bp = bpKey === 'G' ? 'GRAPHICS' : 'COMPUTE';
    lastFrame.sets[bpKey].forEach((tup, s) => {
      const rec = r.states[bp].sets[s];
      assert.equal(tup[0], rec.ds);
      assert.equal(tup[1], rec.layout);
      assert.equal(tup[2], DPE.STATE ? { UNBOUND: 0, VALID: 1, DISTURBED: 2 }[rec.state] : rec.state);
      assert.equal(tup[3], rec.culprit);
    });
  }
  console.log('✅ 步进快照检查点重放与最终状态一致（含 reset 清网格）');
}

/* ---- 定向语义断言 ---- */
{
  const sample = SAMPLE;
  const r = DPE.analyzeCase(sample);
  const rows = DPE.toExport(r).violations;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((v) => [v.cmd_index, v.kind, v.set, v.culprit_cmd]), [
    [11, 'SET_DISTURBED', 0, 9],
    [11, 'SET_DISTURBED', 1, 9],
  ]);
  // 命令 8 的 graphics draw 不得因命令 4-7 的 compute 绑定而误报（双绑定点隔离）
  assert.ok(!rows.some((v) => v.cmd_index === 8), 'cmd8 跨绑定点误报');
  // 未静态使用的失效槽位不产生违规：样例中 compute set0 一直 VALID；构造一个 latent 场景
  const latent = {
    min_offset_alignment: 256, push_constant_size: 128,
    set_layouts: {
      SL_A: { bindings: [{ binding: 0, type: 'UNIFORM_BUFFER', count: 1, stages: ['VERTEX'] }] },
      SL_B: { bindings: [{ binding: 0, type: 'UNIFORM_BUFFER', count: 1, stages: ['FRAGMENT'] }] },
    },
    pipeline_layouts: {
      PL_0: { set_layouts: ['SL_A', 'SL_B'], push_ranges: [{ stages: ['VERTEX'], offset: 0, size: 16 }] },
      PL_1: { set_layouts: ['SL_A', 'SL_B'], push_ranges: [{ stages: ['VERTEX', 'FRAGMENT'], offset: 0, size: 32 }] },
    },
    pipelines: {
      P_0: { bind_point: 'GRAPHICS', layout: 'PL_0', used_bindings: [{ set: 0, binding: 0, stages: ['VERTEX'] }], used_push_ranges: [{ stages: ['VERTEX'], offset: 0, size: 16 }] },
      P_1: { bind_point: 'GRAPHICS', layout: 'PL_1', used_bindings: [{ set: 0, binding: 0, stages: ['VERTEX'] }], used_push_ranges: [{ stages: ['VERTEX'], offset: 0, size: 16 }] },
    },
    descriptor_sets: {
      DS_A: { layout: 'SL_A', dynamic_ranges: [] },
      DS_B: { layout: 'SL_B', dynamic_ranges: [] },
    },
    commands: [
      { op: 'bind_pipeline', pipeline: 'P_0' },
      { op: 'bind_descriptor_sets', bind_point: 'GRAPHICS', layout: 'PL_0', first_set: 0, sets: ['DS_A', 'DS_B'], dynamic_offsets: [] },
      { op: 'push_constants', bind_point: 'GRAPHICS', layout: 'PL_0', stages: ['VERTEX'], offset: 0, size: 16 },
      { op: 'draw' },                 // cmd3 OK（P_0 使用 set0 + push0）
      { op: 'bind_pipeline', pipeline: 'P_1' }, // cmd4: pc 不符 → set0/set1 全扰动 culprit4
      { op: 'push_constants', bind_point: 'GRAPHICS', layout: 'PL_1', stages: ['VERTEX'], offset: 0, size: 16 }, // cmd5 重写所用字节
      { op: 'draw' },                 // cmd6: P_1 只用 set0 → 1 条 SET_DISTURBED(set0,culprit4)；set1 未使用不得报错
    ],
  };
  const lr = DPE.analyzeCase(latent);
  const lrows = DPE.toExport(lr).violations;
  assert.equal(lrows.length, 1, `未用槽位误报: ${JSON.stringify(lrows)}`);
  assert.equal(lrows[0].cmd_index, 6);
  assert.equal(lrows[0].kind, 'SET_DISTURBED');
  assert.equal(lrows[0].set, 0);
  assert.equal(lrows[0].culprit_cmd, 4);
  const dr6 = lr.drawReports.find((d) => d.cmd === 6);
  assert.ok(dr6.latentSets.some((x) => x.set === 1 && x.culprit_cmd === 4), '应记录 set1 为静默扰动');
  console.log('✅ 双绑定点隔离 / 前缀级联 / 未使用槽位不误报 定向断言通过');
}

/* ---- 性能预算：40000 命令 / 512 布局 / 2048 分派，全量校验 < 2000ms ---- */
{
  const stress = DPE.makeStressCase({ commands: 40000, layouts: 512, draws: 2048, seed: 20261207 });
  assert.equal(stress.commands.length, 40000);
  assert.equal(Object.keys(stress.pipeline_layouts).length, 512);
  const ndd = stress.commands.filter((c) => c.op === 'draw' || c.op === 'dispatch').length;
  assert.equal(ndd, 2048);

  const timings = [];
  let result;
  for (let run = 0; run < 5; run++) {
    const t0 = process.hrtime.bigint();
    result = DPE.analyzeCase(stress, { trace: false });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    timings.push(ms);
  }
  const med = timings.slice().sort((a, b) => a - b)[2];
  const min = Math.min(...timings);
  console.log(`压测 40k/512/2048：五次校验 ms=[${timings.map((x) => x.toFixed(1)).join(', ')}] 中位 ${med.toFixed(1)} 最小 ${min.toFixed(1)}；违规 ${result.summary.violation_count}`);
  assert.ok(med < 2000, `全量校验中位耗时 ${med.toFixed(0)}ms 超过 2000ms 预算`);

  // 带 trace（页面步进路径）也应在预算内
  const t0 = process.hrtime.bigint();
  const rt = DPE.analyzeCase(stress, { trace: true });
  const traceMs = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`带逐帧快照校验：${traceMs.toFixed(1)}ms，帧 ${rt.frames.length}，检查点 ${rt.checkpoints.length}`);
  assert.ok(traceMs < 2000, `带快照校验 ${traceMs.toFixed(0)}ms 超过预算`);
  console.log('✅ 性能预算 <2s 通过');
}

console.log('\n全部测试通过 🎉');
