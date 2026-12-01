#!/usr/bin/env node
'use strict';
/*
 * 引擎回归测试（零依赖，node tests/engine.test.js [casesDir]）。
 * 直接读取 samples/cases 下的真实样例，并构造约定中的边界用例。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const BE = require('../src/engine.js');

const casesDir = process.argv[2] || path.join(__dirname, '..', 'samples', 'cases');
let pass = 0, fail = 0;
const failures = [];
function test(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; failures.push({ name, err: e }); console.log('  FAIL ' + name + '\n       ' + (e && e.message ? e.message : e)); }
}
function loadCase(name) {
  return JSON.parse(fs.readFileSync(path.join(casesDir, name + '.json'), 'utf8'));
}
function codes(report) { return report.findings.map((f) => f.code); }
function find(report, code, cmdId) {
  return report.findings.find((f) => f.code === code && (cmdId == null || f.commandId === cmdId));
}

console.log('engine tests — casesDir=' + casesDir);

/* ---------- 三个官方样例的黄金判定 ---------- */

test('valid_chained_frame：零风险，跨队列信号量 + 跨屏障链式传递均闭合', () => {
  const doc = loadCase('valid_chained_frame');
  const r = BE.analyze(doc);
  assert.equal(r.ok, true, '不应有问题：' + r.findings.map((f) => f.code + ':' + f.commandId).join(','));
  assert.equal(r.findings.length, 0);
  assert.equal(r.counts.commands, 6);
  assert.equal(r.counts.barriers, 3);
  assert.equal(r.counts.accesses, 4);
  assert.ok(r.counts.coveredChains >= 2, '应至少识别图像链与跨队列信号量链');
  assert.equal(r.semaphoreGraph.cycles.length, 0);
  const edge = r.semaphoreGraph.semEdges[0];
  assert.equal(edge.fromSubId, 'sub_compute');
  assert.equal(edge.toSubId, 'sub_gfx');
});

test('layout_and_raw_hazards：恰好 LAYOUT_MISMATCH(op3) + RAW_HAZARD(op0→op3)，WAR(buf) 被 op1 执行依赖覆盖', () => {
  const doc = loadCase('layout_and_raw_hazards');
  const r = BE.analyze(doc);
  assert.equal(r.ok, false);
  assert.equal(r.findings.length, 2, '实际：' + r.findings.map((f) => f.code).join(','));
  const lay = find(r, 'LAYOUT_MISMATCH', 'op3');
  assert.ok(lay, '应报告 op3 布局不匹配');
  assert.match(lay.message, /SHADER_READ_ONLY/);
  assert.match(lay.message, /COLOR_ATTACHMENT/);
  const raw = find(r, 'RAW_HAZARD');
  assert.ok(raw, '应报告 img_rt RAW');
  assert.equal(raw.endpoints[0].commandId, 'op0');
  assert.equal(raw.endpoints[1].commandId, 'op3');
  assert.equal(raw.resource, 'img_rt');
  assert.ok(!r.findings.some((f) => f.code === 'WAR_HAZARD'), 'op0 读 buf_u → op2 写 buf_u 仅需执行依赖，op1 阶段掩码已覆盖');
  // 原数据不被分析过程修改
  assert.equal(doc.submissions[0].commands.length, 4);
});

test('layout_and_raw_hazards：修补恰好插入 1 条合并屏障，修补后零风险，JSON 往返零风险', () => {
  const doc = loadCase('layout_and_raw_hazards');
  const before = JSON.stringify(doc);
  const rep = BE.repair(doc);
  assert.equal(rep.count, 1, '一个目标命令组 -> 一条屏障');
  assert.equal(rep.intraClean, true);
  assert.equal(rep.residual.length, 0);
  assert.equal(JSON.stringify(doc), before, 'repair 不得修改输入文档');
  const inserted = rep.insertions[0];
  assert.equal(inserted.targetCommandId, 'op3');
  const rb = BE.analyze(rep.doc);
  assert.equal(rb.ok, true, '修补后仍有问题：' + rb.findings.map((f) => f.code + ':' + f.commandId).join(','));
  // 导出再导入
  const parsed = BE.parseJSON(BE.toJSON(rep.doc));
  assert.equal(parsed.error, null);
  const rr = BE.analyze(parsed.doc);
  assert.equal(rr.ok, true, '导出→导入后必须零风险');
  // 插入屏障确实带布局转换与双侧掩码
  const b = rep.doc.submissions[0].commands.find((c) => c.id === inserted.id);
  assert.equal(b.type, 'barrier');
  assert.ok(b.imageBarriers.length === 1);
  assert.equal(b.imageBarriers[0].oldLayout, 'COLOR_ATTACHMENT');
  assert.equal(b.imageBarriers[0].newLayout, 'SHADER_READ_ONLY');
  assert.ok(b.memoryBarriers[0].srcAccessMask.indexOf('COLOR_ATTACHMENT_WRITE') >= 0);
  assert.ok(b.memoryBarriers[0].dstAccessMask.indexOf('SHADER_READ') >= 0);
});

test('out_of_order_timeline：等待在列表中先于发信，按值匹配仍成立且零风险', () => {
  const doc = loadCase('out_of_order_timeline');
  const r = BE.analyze(doc);
  assert.equal(r.ok, true, r.findings.map((f) => f.message).join('\n'));
  assert.equal(r.findings.length, 0);
  assert.equal(r.semaphoreGraph.semEdges.length, 1);
  const e = r.semaphoreGraph.semEdges[0];
  assert.equal(e.waitValue, 2);
  assert.equal(e.signalValue, 2);
  assert.equal(e.fromSubId, 'sub_xfer_signal_later');
  assert.equal(e.toSubId, 'sub_gfx_wait_first');
});

/* ---------- 输入校验类 ---------- */

function baseDoc(over) {
  return Object.assign({
    name: 't', heaps: [],
    resources: [
      { id: 'img1', type: 'image', mipLevels: 2, arrayLayers: 2, initialLayouts: [['GENERAL', 'GENERAL'], ['GENERAL', 'GENERAL']] },
      { id: 'buf1', type: 'buffer', byteSize: 1024 }
    ],
    semaphores: [],
    submissions: []
  }, over || {});
}
function cmd(id, extra) { return Object.assign({ id: id, type: 'draw', accesses: [] }, extra || {}); }
function acc(a) { return a; }

test('非法阶段-访存组合报命令号与原因并保留数据', () => {
  const doc = baseDoc({ submissions: [{ id: 's1', queue: 'graphics', waits: [], signals: [], commands: [
    cmd('bad1', { accesses: [acc({ resource: 'buf1', offset: 0, size: 64, stage: 'VERTEX_SHADER', access: 'TRANSFER_WRITE' })] })
  ] }] });
  const r = BE.analyze(doc);
  const f = find(r, 'INVALID_STAGE_ACCESS', 'bad1');
  assert.ok(f);
  assert.match(f.message, /bad1/);
  assert.equal(doc.submissions[0].commands[0].accesses[0].access, 'TRANSFER_WRITE', '原数据保留');
});

test('贴图子资源越界与缓冲区间越界分别报错', () => {
  const doc = baseDoc({ submissions: [{ id: 's1', queue: 'graphics', commands: [
    cmd('oob_img', { accesses: [{ resource: 'img1', mip: 5, layer: 0, stage: 'FRAGMENT_SHADER', access: 'SHADER_READ' }] }),
    cmd('oob_buf', { type: 'copy', accesses: [{ resource: 'buf1', offset: 900, size: 200, stage: 'TRANSFER', access: 'TRANSFER_WRITE' }] })
  ] }] });
  const r = BE.analyze(doc);
  assert.ok(find(r, 'SUBRESOURCE_OUT_OF_BOUNDS', 'oob_img'));
  assert.ok(find(r, 'BUFFER_RANGE_OUT_OF_BOUNDS', 'oob_buf'));
});

test('重复/降序发信拒收并报提交号；不影响文档保留', () => {
  const doc = baseDoc({ semaphores: [{ id: 'sem1', initialValue: 0 }], submissions: [
    { id: 'sig_a', queue: 'transfer', signals: [{ sem: 'sem1', value: 3, stage: 'TRANSFER' }], commands: [] },
    { id: 'sig_b', queue: 'transfer', signals: [{ sem: 'sem1', value: 3, stage: 'TRANSFER' }], commands: [] },
    { id: 'sig_c', queue: 'transfer', signals: [{ sem: 'sem1', value: 2, stage: 'TRANSFER' }], commands: [] }
  ] });
  const r = BE.analyze(doc);
  assert.ok(find(r, 'SIGNAL_DUPLICATE', 'sig_b'));
  assert.ok(find(r, 'SIGNAL_DESCENDING', 'sig_c'));
  assert.equal(doc.semaphores[0].id, 'sem1');
});

test('等待无满足发信报 SEMAPHORE_UNSATISFIED', () => {
  const doc = BE.makeViolationsDoc();
  const r = BE.analyze(doc);
  assert.ok(find(r, 'SEMAPHORE_UNSATISFIED', 'sub_wait_missing'));
});

test('三环死锁输出完整环路提交编号且不可队内修补', () => {
  const doc = BE.makeDeadlockDoc();
  const r = BE.analyze(doc);
  const f = r.findings.find((x) => x.code === 'SEMAPHORE_DEADLOCK');
  assert.ok(f);
  assert.deepEqual(f.cycle, ['sub_A_gfx', 'sub_B_compute', 'sub_C_transfer']);
  assert.equal(f.fixableInQueue, false);
  const rep = BE.repair(doc);
  assert.equal(rep.count, 0);
  assert.ok(rep.unfixable.some((x) => x.code === 'SEMAPHORE_DEADLOCK'));
});

test('UNDEFINED 切出后未写先读报 UNINITIALIZED_READ；写后读正常', () => {
  const doc = baseDoc({ resources: [
    { id: 'imgU', type: 'image', mipLevels: 1, arrayLayers: 1, initialLayouts: [['UNDEFINED']] }
  ], submissions: [{ id: 's1', queue: 'graphics', commands: [
    cmd('read_first', { accesses: [{ resource: 'imgU', mip: 0, layer: 0, stage: 'FRAGMENT_SHADER', access: 'SHADER_READ', layout: 'GENERAL' }] })
  ] }] });
  assert.ok(find(BE.analyze(doc), 'UNINITIALIZED_READ', 'read_first'));
  const doc2 = baseDoc({ resources: [
    { id: 'imgU', type: 'image', mipLevels: 1, arrayLayers: 1, initialLayouts: [['UNDEFINED']] }
  ], submissions: [{ id: 's1', queue: 'graphics', commands: [
    cmd('write_first', { accesses: [{ resource: 'imgU', mip: 0, layer: 0, stage: 'COLOR_ATTACHMENT_OUTPUT', access: 'COLOR_ATTACHMENT_WRITE', layout: 'COLOR_ATTACHMENT' }] }),
    cmd('read_after', { accesses: [{ resource: 'imgU', mip: 0, layer: 0, stage: 'FRAGMENT_SHADER', access: 'SHADER_READ', layout: 'COLOR_ATTACHMENT' }] })
  ] }] });
  const r2 = BE.analyze(doc2);
  assert.ok(!r2.findings.some((f) => f.code === 'UNINITIALIZED_READ'));
});

/* ---------- 链式覆盖语义 ---------- */

function chainDoc(b2Src, b2Dst, b2Mem) {
  return baseDoc({ resources: [
    { id: 'imgT', type: 'image', mipLevels: 1, arrayLayers: 1, initialLayouts: [['COLOR_ATTACHMENT']] }
  ], submissions: [{ id: 's1', queue: 'graphics', commands: [
    cmd('w1', { accesses: [{ resource: 'imgT', mip: 0, layer: 0, stage: 'COLOR_ATTACHMENT_OUTPUT', access: 'COLOR_ATTACHMENT_WRITE', layout: 'COLOR_ATTACHMENT' }] }),
    { id: 'b1', type: 'barrier', srcStageMask: ['COLOR_ATTACHMENT_OUTPUT'], dstStageMask: ['EARLY_FRAGMENT_TESTS'],
      memoryBarriers: [], bufferBarriers: [],
      imageBarriers: [{ resource: 'imgT', baseMip: 0, mipCount: 1, baseLayer: 0, layerCount: 1,
        oldLayout: 'COLOR_ATTACHMENT', newLayout: 'SHADER_READ_ONLY', srcAccessMask: ['COLOR_ATTACHMENT_WRITE'], dstAccessMask: [] }] },
    { id: 'b2', type: 'barrier', srcStageMask: b2Src, dstStageMask: b2Dst,
      memoryBarriers: [b2Mem || { srcAccessMask: [], dstAccessMask: ['SHADER_READ'] }], imageBarriers: [], bufferBarriers: [] },
    cmd('r1', { accesses: [{ resource: 'imgT', mip: 0, layer: 0, stage: 'FRAGMENT_SHADER', access: 'SHADER_READ', layout: 'SHADER_READ_ONLY' }] })
  ] }] });
}
test('单跳/链式屏障：B1 完成可用、B2 经偏序衔接完成可见 -> RAW 闭合', () => {
  const r = BE.analyze(chainDoc(['EARLY_FRAGMENT_TESTS'], ['FRAGMENT_SHADER']));
  assert.equal(r.ok, true, r.findings.map((f) => f.message).join('\n'));
});
test('链衔接断裂（B1.dst=EARLY 与 B2.src=FRAGMENT 不可衔接）-> RAW_HAZARD', () => {
  const r = BE.analyze(chainDoc(['FRAGMENT_SHADER'], ['FRAGMENT_SHADER']));
  assert.ok(find(r, 'RAW_HAZARD', 'r1'));
});
test('WAR 仅凭阶段执行依赖即可（无 accessMask）', () => {
  const doc = baseDoc({ submissions: [{ id: 's1', queue: 'graphics', commands: [
    cmd('rd', { accesses: [{ resource: 'buf1', offset: 0, size: 1024, stage: 'VERTEX_SHADER', access: 'SHADER_READ' }] }),
    { id: 'bw', type: 'barrier', srcStageMask: ['VERTEX_SHADER'], dstStageMask: ['TRANSFER'],
      memoryBarriers: [], imageBarriers: [], bufferBarriers: [] },
    cmd('wr', { type: 'copy', accesses: [{ resource: 'buf1', offset: 0, size: 1024, stage: 'TRANSFER', access: 'TRANSFER_WRITE' }] })
  ] }] });
  const r = BE.analyze(doc);
  assert.ok(!r.findings.some((f) => f.code === 'WAR_HAZARD'), r.findings.map((f) => f.code).join(','));
  assert.equal(r.ok, true, r.findings.map((f) => f.message).join('\n'));
});

/* ---------- 别名 ---------- */
test('同堆物理区间相交的未同步跨资源访问报 ALIAS_OVERLAP', () => {
  const doc = baseDoc({ heaps: [{ id: 'h0', sizeBytes: 65536 }], resources: [
    { id: 'bufA', type: 'buffer', byteSize: 4096, heapId: 'h0', heapOffset: 0 },
    { id: 'bufB', type: 'buffer', byteSize: 4096, heapId: 'h0', heapOffset: 2048 }
  ], submissions: [{ id: 's1', queue: 'transfer', commands: [
    cmd('wA', { type: 'copy', accesses: [{ resource: 'bufA', offset: 0, size: 4096, stage: 'TRANSFER', access: 'TRANSFER_WRITE' }] }),
    cmd('rB', { type: 'copy', accesses: [{ resource: 'bufB', offset: 0, size: 4096, stage: 'TRANSFER', access: 'TRANSFER_READ' }] })
  ] }] });
  const r = BE.analyze(doc);
  const f = r.findings.find((x) => x.code === 'ALIAS_OVERLAP');
  assert.ok(f, '应报别名重叠：' + codes(r).join(','));
  assert.equal(f.fixableInQueue, true);
});

/* ---------- 修补最少性 / 往返 ---------- */
test('两个独立 RAW 触发点 -> 恰好插入 2 条屏障（每目标命令一条合并屏障）', () => {
  const doc = baseDoc({ resources: [
    { id: 'bufA', type: 'buffer', byteSize: 2048 }, { id: 'bufB', type: 'buffer', byteSize: 2048 }
  ], submissions: [{ id: 's1', queue: 'graphics', commands: [
    cmd('wA', { accesses: [{ resource: 'bufA', offset: 0, size: 1024, stage: 'VERTEX_SHADER', access: 'SHADER_WRITE' }] }),
    cmd('rA', { accesses: [{ resource: 'bufA', offset: 0, size: 1024, stage: 'VERTEX_SHADER', access: 'SHADER_READ' }] }),
    cmd('wB', { type: 'copy', accesses: [{ resource: 'bufB', offset: 0, size: 1024, stage: 'TRANSFER', access: 'TRANSFER_WRITE' }] }),
    cmd('rB', { type: 'copy', accesses: [{ resource: 'bufB', offset: 0, size: 1024, stage: 'TRANSFER', access: 'TRANSFER_READ' }] })
  ] }] });
  const rep = BE.repair(doc);
  assert.equal(rep.count, 2, '实际插入 ' + rep.count);
  assert.equal(rep.intraClean, true, rep.residual.map((f) => f.code).join(','));
  const r = BE.analyze(rep.doc);
  assert.ok(!r.findings.some((f) => BE.CONST.REPAIR_CODES.indexOf(f.code) >= 0),
    r.findings.map((f) => f.code + ':' + f.commandId).join(','));
});

test('违规大全修补后队内风险清零，剩余均为不可队内修补项', () => {
  const doc = BE.makeViolationsDoc();
  const rep = BE.repair(doc);
  assert.equal(rep.intraClean, true, rep.residual.map((f) => f.code + ':' + f.commandId).join(','));
  const r = BE.analyze(rep.doc);
  assert.ok(!r.findings.some((f) => f.fixableInQueue && BE.CONST.REPAIR_CODES.indexOf(f.code) >= 0));
  assert.ok(r.findings.some((f) => f.code === 'SEMAPHORE_UNSATISFIED'));
  assert.ok(r.findings.some((f) => f.code === 'SIGNAL_DESCENDING'));
});

test('parseJSON 对坏文本返回错误而不抛异常', () => {
  assert.equal(BE.parseJSON('{not json').doc, null);
  assert.ok(BE.parseJSON('{not json').error);
  assert.equal(BE.parseJSON('[]').error, 'JSON 顶层必须是对象（case 文档）');
  assert.equal(BE.parseJSON(JSON.stringify({ a: 1 })).doc.a, 1);
});

/* ---------- 规模与性能 ---------- */
test('满额生成器规格：4000 命令 / 256 资源 / 10000 访存', () => {
  const d = BE.generateStress({ seed: 42 });
  const nCmd = d.submissions.reduce((n, s) => n + s.commands.length, 0);
  const nAcc = d.submissions.reduce((n, s) => n + s.commands.filter((c) => c.accesses).reduce((m, c) => m + c.accesses.length, 0), 0);
  assert.equal(nCmd, 4000);
  assert.equal(d.resources.length, 256);
  assert.equal(nAcc, 10000);
});

test('4000 命令满额分析最快一次 < 1500ms', () => {
  const d = BE.generateStress({ seed: 7 });
  const times = [];
  let r;
  for (let i = 0; i < 3; i++) {
    const t = process.hrtime.bigint();
    r = BE.analyze(d);
    times.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  const best = Math.min.apply(null, times);
  console.log('       stress analyze ms: ' + times.map((x) => x.toFixed(0)).join(', ') + ' (best ' + best.toFixed(0) + ')');
  assert.ok(best < 1500, '满额分析耗时 ' + best.toFixed(0) + 'ms 超过 1500ms 门槛');
  assert.ok(r.findings.length > 0);
});

/* ---------- 汇总 ---------- */
console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) {
  console.log('失败项：');
  failures.forEach((f) => console.log(' - ' + f.name + ': ' + f.err.message));
  process.exit(1);
}
