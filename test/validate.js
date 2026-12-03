#!/usr/bin/env node
/*
 * test/validate.js — gear-engine 正确性测试（零依赖，node test/validate.js）
 * 覆盖：样例端到端、松离合清除陈旧锁死、环路乘积≠1、平行边、
 *       双马达一致/冲突、反转有符号转速、马达摘除、精确约分、
 *       跨组查询、线段树批量结果与逐前缀重放对拍。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const GE = require('../js/gear-engine.js');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failures.push({ name, e });
    console.error('  ✗ ' + name);
    console.error('    ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e));
  }
}

function loadSample() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'gear-clutches.json'), 'utf8'));
}
function prep(doc) { return GE.prepareDocument(doc); }
function batchQ(b, i) { return b.queries[i].result; }
function prefixAnswer(p, k, fromId, toId) {
  const a = GE.analyzePrefix(p, k);
  const ans = a.dsu.pairAnswer(p.nodeOf.get(fromId), p.nodeOf.get(toId));
  return { analysis: a, view: GE.formatAnswer(ans, p, fromId, toId), raw: ans };
}

console.log('\n[1] 内置样例与 samples/gear-clutches.json 一致');
test('SAMPLE_DOC 与样例文件深度相等', () => {
  assert.deepStrictEqual(GE.SAMPLE_DOC, loadSample());
});

console.log('\n[2] 官方样例逐步语义');
test('批量预设查询：三条 query 的同组/比值/精确转速', () => {
  const p = prep(loadSample());
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queryCount, 3);

  const q0 = batchQ(b, 0); // 事件2: 0 -> 1，join10(-2/3) + 马达0=3
  assert.strictEqual(q0.sameGroup, true);
  assert.strictEqual(q0.locked, false);
  assert.strictEqual(q0.motorized, true);
  assert.strictEqual(q0.ratioText, '-2/3');
  assert.strictEqual(q0.speedFromText, '3');      // 轴0 = 3
  assert.strictEqual(q0.speedToText, '-2');       // 轴1 = 3 * (-2/3)

  const q1 = batchQ(b, 1); // 事件4: 1 -> 2，join11(3/2)
  assert.strictEqual(q1.sameGroup, true);
  assert.strictEqual(q1.locked, false);
  assert.strictEqual(q1.ratioText, '3/2');
  assert.strictEqual(q1.speedFromText, '-2');     // 轴1 = -2
  assert.strictEqual(q1.speedToText, '-3');       // 轴2 = -2 * 3/2

  const q2 = batchQ(b, 2); // 事件7: open10 + 马达摘除后，0 与 2 不同组
  assert.strictEqual(q2.sameGroup, false);
  assert.strictEqual(q2.locked, false);
});

test('快照前缀 k=2 / k=4 / k=7 与批量叶子一致', () => {
  const p = prep(loadSample());
  const r2 = prefixAnswer(p, 2, 0, 1).view;
  assert.strictEqual(r2.ratioText, '-2/3');
  assert.strictEqual(r2.speedToText, '-2');
  const r4 = prefixAnswer(p, 4, 1, 2).view;
  assert.strictEqual(r4.ratioText, '3/2');
  assert.strictEqual(r4.speedToText, '-3');
  const r7 = prefixAnswer(p, 7, 0, 2).view;
  assert.strictEqual(r7.sameGroup, false);
  // k=6（open 已执行但 null 马达事件尚未执行）：轴0 无马达但与 2 仍不连通
  const r6 = prefixAnswer(p, 6, 0, 2).view;
  assert.strictEqual(r6.sameGroup, false);
});

console.log('\n[3] 松离合解除陈旧锁死（用户核心痛点）');
test('矛盾三角环在闭合边存在时卡死，open 该边后立即恢复', () => {
  const doc = {
    shafts: [0, 1, 2],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [1, 1] },
      { op: 'join', id: 2, from: 1, to: 2, ratio: [1, 1] },
      { op: 'join', id: 3, from: 2, to: 0, ratio: [2, 1] }, // 环乘积 2 ≠ 1
      { op: 'query', from: 0, to: 2 },                      // index 3 -> k=3 全边在
      { op: 'open', id: 3 },                                // index 4
      { op: 'query', from: 0, to: 2 }                       // index 5 -> k=5
    ]
  };
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queries[0].result.sameGroup, true);
  assert.strictEqual(b.queries[0].result.locked, true);
  assert.strictEqual(b.queries[1].result.locked, false);
  assert.strictEqual(b.queries[1].result.ratioText, '1');

  const lockedSnap = GE.analyzePrefix(p, 4); // k=4：open(下标4) 未生效
  assert.strictEqual(lockedSnap.groups.length, 1);
  assert.strictEqual(lockedSnap.groups[0].locked, true);
  assert.strictEqual(lockedSnap.cycleConflicts.length, 1);
  const lp = lockedSnap.cycleConflicts[0].loopProduct;
  assert.deepStrictEqual([lp[0], lp[1]], [2n, 1n]);

  const openSnap = GE.analyzePrefix(p, 5);
  assert.strictEqual(openSnap.groups[0].locked, false);
  assert.strictEqual(openSnap.cycleConflicts.length, 0);
});

test('松开非矛盾边不影响矛盾环；松开正确边才解锁（区间语义）', () => {
  const doc = {
    shafts: [0, 1, 2, 3],
    events: [
      { op: 'join', id: 'a', from: 0, to: 1, ratio: [1, 1] },
      { op: 'join', id: 'b', from: 1, to: 2, ratio: [1, 1] },
      { op: 'join', id: 'c', from: 2, to: 0, ratio: [3, 1] }, // 矛盾环
      { op: 'join', id: 'd', from: 2, to: 3, ratio: [1, 1] }, // 外挂枝
      { op: 'open', id: 'd' },                                 // 松开外挂枝
      { op: 'query', from: 0, to: 2 },                         // 仍卡死
      { op: 'open', id: 'c' },                                // 断开矛盾环
      { op: 'query', from: 0, to: 2 }                         // 恢复
    ]
  };
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queries[0].result.locked, true);
  assert.strictEqual(b.queries[1].result.locked, false);
  // 松开 d 后轴3 成孤立组；0/1/2 仍同组
  const snap = GE.analyzePrefix(p, 6);
  assert.strictEqual(snap.rootOf[p.nodeOf.get(0)], snap.rootOf[p.nodeOf.get(2)]);
  assert.notStrictEqual(snap.rootOf[p.nodeOf.get(2)], snap.rootOf[p.nodeOf.get(3)]);
});

console.log('\n[4] 平行边 / 自环 / 反转');
test('平行边倍率一致可共存；不一致则整组卡死；移除冲突边恢复', () => {
  const doc = {
    shafts: [0, 1],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [2, 1] },
      { op: 'join', id: 2, from: 0, to: 1, ratio: [2, 1] },
      { op: 'query', from: 0, to: 1 },
      { op: 'join', id: 3, from: 0, to: 1, ratio: [3, 1] },
      { op: 'query', from: 0, to: 1 },
      { op: 'open', id: 3 },
      { op: 'query', from: 0, to: 1 }
    ]
  };
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queries[0].result.locked, false);
  assert.strictEqual(b.queries[0].result.ratioText, '2');
  assert.strictEqual(b.queries[1].result.locked, true);
  assert.strictEqual(b.queries[2].result.locked, false);
  assert.strictEqual(b.queries[2].result.ratioText, '2');
});

test('自环倍率 1 合法；自环倍率非 1 构成矛盾环', () => {
  const ok = prep({ shafts: [0], events: [{ op: 'join', id: 1, from: 0, to: 0, ratio: [1, 1] }, { op: 'query', from: 0, to: 0 }] });
  assert.strictEqual(GE.runPresetQueries(ok).queries[0].result.locked, false);
  const bad = prep({ shafts: [0], events: [{ op: 'join', id: 1, from: 0, to: 0, ratio: [-1, 1] }, { op: 'query', from: 0, to: 0 }] });
  // ratio -1 自环要求 ω = -ω => 矛盾（环积 -1 ≠ 1）
  assert.strictEqual(GE.runPresetQueries(bad).queries[0].result.locked, true);
});

test('负倍率允许反转，精确传递负号', () => {
  const doc = {
    shafts: [0, 1, 2],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [-2, 3] },
      { op: 'join', id: 2, from: 1, to: 2, ratio: [-1, 1] },
      { op: 'motor', shaft: 0, speed: [9, 1] },
      { op: 'query', from: 0, to: 2 }
    ]
  };
  const p = prep(doc);
  const v = prefixAnswer(p, 4, 0, 2).view;
  // ω1 = 9 * (-2/3) = -6；ω2 = (-1)*(-6) = 6
  assert.strictEqual(v.ratioText, '2/3');   // ω2/ω0 = (-2/3)*(-1) = 2/3
  assert.strictEqual(v.speedFromText, '9');
  assert.strictEqual(v.speedToText, '6');
});

console.log('\n[5] 马达：一致 / 冲突 / 有符号 / 摘除');
test('两台马达换算一致 → 组显示约分精确转速', () => {
  const doc = {
    shafts: [0, 1],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [2, 1] },
      { op: 'motor', shaft: 0, speed: [3, 1] },
      { op: 'motor', shaft: 1, speed: [6, 1] },
      { op: 'query', from: 0, to: 1 }
    ]
  };
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  const r = b.queries[0].result;
  assert.strictEqual(r.locked, false);
  assert.strictEqual(r.motorized, true);
  assert.strictEqual(r.speedFromText, '3');
  assert.strictEqual(r.speedToText, '6');
});

test('两台马达换算不一致 → 整组卡死（第二台马达算错的回归）', () => {
  const doc = {
    shafts: [0, 1],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [2, 1] },
      { op: 'motor', shaft: 0, speed: [3, 1] },
      { op: 'motor', shaft: 1, speed: [5, 1] }, // 按 2:1 应为 6
      { op: 'query', from: 0, to: 1 }
    ]
  };
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queries[0].result.locked, true);
  const snap = GE.analyzePrefix(p, 4);
  assert.strictEqual(snap.motorConflicts.length, 1);
  const c = snap.motorConflicts[0];
  assert.strictEqual(c.shaftId, 1);
  assert.deepStrictEqual([c.implied[0], c.implied[1]], [5n, 2n]); // 轴1 系数 1，根轴=轴0 换算 5/2
  assert.deepStrictEqual([c.existing[0], c.existing[1]], [3n, 1n]);
});

test('有符号分数马达 + 分数传动比 → 精确约分转速', () => {
  const doc = {
    shafts: [0, 1],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [-2, 1] },
      { op: 'motor', shaft: 0, speed: [-5, 2] }, // -2.5
      { op: 'query', from: 0, to: 1 }
    ]
  };
  const p = prep(doc);
  const v = GE.runPresetQueries(p).queries[0].result;
  assert.strictEqual(v.speedFromText, '-5/2');
  assert.strictEqual(v.speedToText, '5'); // (-5/2)*(-2) = 5
});

test('motor speed:null 摘除后回到“仅相对传动比”，且旧马达区间不再生效', () => {
  const doc = {
    shafts: [0, 1],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [2, 1] },
      { op: 'motor', shaft: 0, speed: [3, 1] },
      { op: 'query', from: 0, to: 1 },          // index2 有马达
      { op: 'motor', shaft: 0, speed: null },   // index3 摘除
      { op: 'query', from: 0, to: 1 }           // index4 无马达
    ]
  };
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queries[0].result.motorized, true);
  assert.strictEqual(b.queries[0].result.speedToText, '6');
  assert.strictEqual(b.queries[1].result.motorized, false);
  assert.strictEqual(b.queries[1].result.speedFromText, null);
  assert.strictEqual(b.queries[1].result.ratioText, '2');
  // 摘除指令之前的快照仍能看到马达（时间区间不被未来事件污染）
  assert.strictEqual(prefixAnswer(p, 3, 0, 1).view.motorized, true);
  assert.strictEqual(prefixAnswer(p, 4, 0, 1).view.motorized, false);
});

test('同轴马达被新值覆盖：旧值区间在新 motor 事件处截断', () => {
  const doc = {
    shafts: [0],
    events: [
      { op: 'motor', shaft: 0, speed: [1, 1] },
      { op: 'query', from: 0, to: 0 },          // k=1 -> 1
      { op: 'motor', shaft: 0, speed: [7, 3] },
      { op: 'query', from: 0, to: 0 }           // k=3 -> 7/3
    ]
  };
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queries[0].result.speedFromText, '1');
  assert.strictEqual(b.queries[1].result.speedFromText, '7/3');
});

console.log('\n[6] 分组与跨组查询');
test('不同连通组 sameGroup=false，各组状态独立', () => {
  const doc = {
    shafts: [0, 1, 2, 3],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [1, 1] },
      { op: 'motor', shaft: 2, speed: [4, 1] },
      { op: 'query', from: 0, to: 2 },
      { op: 'query', from: 2, to: 3 },
      { op: 'query', from: 0, to: 1 }
    ]
  };
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queries[0].result.sameGroup, false);
  assert.strictEqual(b.queries[1].result.sameGroup, false);
  const r2 = b.queries[2].result;
  assert.strictEqual(r2.sameGroup, true);
  assert.strictEqual(r2.motorized, false); // {0,1} 无马达
  const snap = GE.analyzePrefix(p, 5);
  assert.strictEqual(snap.groups.length, 3); // {0,1} {2} {3}
  const g2 = snap.groups.find(g => g.rootId === 2);
  assert.strictEqual(g2.motorCount, 1);
  assert.strictEqual(g2.members[0].speed[0], 4n);
});

console.log('\n[7] 精确约分');
test('长链分数乘积与马达转速全部约分', () => {
  const doc = {
    shafts: [0, 1, 2],
    events: [
      { op: 'join', id: 1, from: 0, to: 1, ratio: [2, 3] },
      { op: 'join', id: 2, from: 1, to: 2, ratio: [5, 7] },
      { op: 'motor', shaft: 0, speed: [7, 2] },
      { op: 'query', from: 0, to: 2 }
    ]
  };
  const p = prep(doc);
  const snap = GE.analyzePrefix(p, 4);
  const v = prefixAnswer(p, 4, 0, 2).view;
  assert.strictEqual(v.ratioText, '10/21');
  const m1 = snap.groups[0].members.find(m => m.id === 1);
  const m2 = snap.groups[0].members.find(m => m.id === 2);
  assert.strictEqual(GE.rtext(m1.speed), '7/3');
  assert.strictEqual(GE.rtext(m2.speed), '5/3');
  assert.strictEqual(v.speedToText, '5/3');
});

console.log('\n[8] 输入校验');
test('非法输入抛出 GearInputError', () => {
  assert.throws(() => GE.prepareDocument(null), /顶层/);
  assert.throws(() => GE.prepareDocument({ shafts: [] }), /events/);
  assert.throws(() => GE.prepareDocument({ shafts: [0], events: [{ op: 'join', id: 1, from: 0, to: 0, ratio: [1, 0] }] }), /分母/);
  assert.throws(() => GE.prepareDocument({ shafts: [0], events: [{ op: 'join', id: 1, from: 0, to: 0, ratio: [0, 1] }] }), /非零/);
  assert.throws(() => GE.prepareDocument({ shafts: [0], events: [{ op: 'query', from: 0 }] }), /空轴号/);
});

console.log('\n[9] 线段树批量 vs 逐前缀重放 随机日志对拍');
test('2000 指令 / 200 查询的随机混合日志，全部查询结论一致', () => {
  const doc = GE.createStressLog({ shaftCount: 64, eventCount: 2000, queryCount: 200, seed: 20261204 });
  const p = prep(doc);
  const b = GE.runPresetQueries(p);
  assert.strictEqual(b.queryCount, 200);
  let lockedCount = 0, motorCount = 0;
  b.queries.forEach((q) => {
    const snap = GE.analyzePrefix(p, q.eventIndex);
    const ans = snap.dsu.pairAnswer(p.nodeOf.get(q.from), p.nodeOf.get(q.to));
    const expect = GE.formatAnswer(ans, p, q.from, q.to);
    assert.strictEqual(q.result.sameGroup, expect.sameGroup, 'sameGroup mismatch @event ' + q.eventIndex);
    assert.strictEqual(q.result.locked, expect.locked, 'locked mismatch @event ' + q.eventIndex);
    if (q.result.sameGroup && !q.result.locked) {
      assert.strictEqual(q.result.ratioText, expect.ratioText, 'ratio mismatch @event ' + q.eventIndex);
      assert.strictEqual(q.result.motorized, expect.motorized, 'motorized mismatch @event ' + q.eventIndex);
      assert.strictEqual(q.result.speedFromText, expect.speedFromText, 'speedFrom mismatch @event ' + q.eventIndex);
      assert.strictEqual(q.result.speedToText, expect.speedToText, 'speedTo mismatch @event ' + q.eventIndex);
    }
    if (q.result.locked) lockedCount++;
    if (q.result.motorized) motorCount++;
  });
  assert.ok(lockedCount > 0, '随机日志应包含卡死查询以覆盖冲突路径');
  assert.ok(motorCount > 0, '随机日志应包含马达组查询');
  console.log('    （对拍 200 条：卡死 ' + lockedCount + '，马达组 ' + motorCount + '）');
});

console.log('\n[10] 满额规模功能冒烟（正确性 + 8 秒预算）');
test('4096 轴 / 60000 指令 / 12000 查询批量在 8000ms 内完成且结论可复现', () => {
  const doc = GE.createStressLog({ shaftCount: 4096, eventCount: 60000, queryCount: 12000, seed: 46793 });
  const p = prep(doc);
  const t0 = Date.now();
  const b1 = GE.runPresetQueries(p);
  const t1 = Date.now();
  const b2 = GE.runPresetQueries(p);
  const t2 = Date.now();
  assert.strictEqual(b1.queryCount, 12000);
  assert.ok(b1.elapsedMs < 8000, '批量耗时 ' + b1.elapsedMs.toFixed(0) + 'ms 超过 8000ms');
  assert.ok((t1 - t0) < 8000 && (t2 - t1) < 8000);
  // 两次运行结论一致（取若干条比较）
  for (let i = 0; i < b1.queries.length; i += 97) {
    assert.deepStrictEqual(b1.queries[i].result, b2.queries[i].result);
  }
  console.log('    （批量引擎计时 ' + b1.elapsedMs.toFixed(1) + 'ms / ' + b2.elapsedMs.toFixed(1) + 'ms；墙钟 ' + (t1 - t0) + 'ms）');
});

console.log('\n========================================');
if (failures.length) {
  console.error('测试失败: ' + failures.length + ' / ' + (passed + failures.length));
  process.exit(1);
}
console.log('全部通过: ' + passed + ' 项');
