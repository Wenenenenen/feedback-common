'use strict';
const assert = require('assert');
const S = require('../solver.js');
const fs = require('fs');
const path = require('path');

const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-layout.json'), 'utf8'));

// 1. 校验通过
let v = S.validateLayout(sample);
assert.deepStrictEqual(v.errors, [], 'sample should validate: ' + v.errors.join('; '));

// 2. 求解：字典序最小主备序列应为 [主, 主]
let r = S.solve(v.rows, v.packets, v.rowById);
assert.strictEqual(r.ok, true, 'sample should solve');
assert.deepStrictEqual(r.selections.map(s => s.plan), [0, 0]);
assert.deepStrictEqual(r.selections[0].copies, [['one', 1], ['two', 1]]);
assert.deepStrictEqual(r.selections[1].copies, [['two', 8]]);

// 3. 编码：clock 副本字序列
const clock = v.packets[0];
assert.deepStrictEqual(S.encodePacket(clock), [261, 514, 537, 296, 440]);
// 逐字奇校验：低9位奇数个1，位9为位8反值
for (const w of S.encodePacket(clock)) {
  const low9 = w & 0x1ff;
  const ones = low9.toString(2).split('').filter(c => c === '1').length;
  assert.strictEqual((w >> 9) & 1, ((low9 >> 8) & 1) ^ 1, 'bit9 = ~bit8');
}
// 包尾校验：全部字低9位之和为512倍数
const words = S.encodePacket(clock);
const sum = words.reduce((a, w) => a + (w & 0x1ff), 0);
assert.strictEqual(sum % 512, 0, 'trailer checksum');

// 4. 逐行字数组
const exp = S.buildExport(v.rows, v.packets, r.selections);
assert.strictEqual(exp.rows.one.length, 24);
assert.strictEqual(exp.rows.two.length, 24);
assert.deepStrictEqual(exp.rows.one.slice(1, 6), [261, 514, 537, 296, 440]);
assert.strictEqual(exp.rows.one[0], 0);
assert.strictEqual(exp.rows.one[8], 0, 'reserved stays 0');
assert.deepStrictEqual(exp.rows.two.slice(1, 6), [261, 514, 537, 296, 440]);
const labelWords = S.encodePacket(v.packets[1]);
assert.deepStrictEqual(exp.rows.two.slice(8, 14), labelWords);
assert.deepStrictEqual(exp.selections.map(s => s.id), ['clock', 'label']);
assert.deepStrictEqual(exp.selections[0].copies, [{ row: 'one', start: 1 }, { row: 'two', start: 1 }]);

// 5. 冲突回退：label 主位与 clock 冲突时应选备位
const conflict = JSON.parse(JSON.stringify(sample));
conflict.packets[1].plans = [[['two', 4]], [['one', 18]]];
v = S.validateLayout(conflict);
r = S.solve(v.rows, v.packets, v.rowById);
assert.strictEqual(r.ok, true);
assert.deepStrictEqual(r.selections.map(s => s.plan), [0, 1], 'label falls back to 备');

// 6. 无解：单行放不下两个包的全部主备方案
const nosol = {
  rows: [{ id: 'r', field: 1, words: 10, reserved: [] }],
  packets: [
    { id: 'a', tag: 1, payload: [1, 2], copies: 1, plans: [[['r', 0]], [['r', 5]]] }, // 长5
    { id: 'b', tag: 2, payload: [1, 2, 3], copies: 1, plans: [[['r', 0]], [['r', 4]]] }  // 长6
  ]
};
v = S.validateLayout(nosol);
assert.deepStrictEqual(v.errors, []);
r = S.solve(v.rows, v.packets, v.rowById);
assert.strictEqual(r.ok, false);
assert.strictEqual(r.failPacketId, 'b');

// 7. 锁定：lock=1 强制备位
const locked = JSON.parse(JSON.stringify(sample));
locked.packets[0].lock = 1;
v = S.validateLayout(locked);
r = S.solve(v.rows, v.packets, v.rowById);
assert.strictEqual(r.ok, true);
assert.deepStrictEqual(r.selections.map(s => s.plan), [1, 0]);

// 8. 锁定导致无解
const badlock = JSON.parse(JSON.stringify(sample));
badlock.packets[0].lock = 0;
badlock.packets[1].lock = 1;
badlock.packets[1].plans = [[['two', 8]], [['one', 2]]]; // 备位与 clock 主位冲突
v = S.validateLayout(badlock);
r = S.solve(v.rows, v.packets, v.rowById);
assert.strictEqual(r.ok, false);

// 9. 候选预检：越界 / 踩保留区 / 双副本同场
const badplans = JSON.parse(JSON.stringify(sample));
badplans.packets[0].plans = [
  [['one', 20], ['two', 1]],   // one 行 20+5=25 > 24 越界
  [['one', 6], ['two', 14]]    // one 6..11 踩保留区 [8,12)
];
badplans.packets[1].plans = [[['two', 8]], [['one', 18]]];
v = S.validateLayout(badplans);
assert.strictEqual(S.planValid(v.packets[0], v.packets[0].plans[0], v.rowById), false, 'out of bounds');
assert.strictEqual(S.planValid(v.packets[0], v.packets[0].plans[1], v.rowById), false, 'hits reserved');
const sameField = { id: 'x', tag: 1, payload: [1], copies: 2, length: 4,
  plans: [[['one', 0], ['two', 0]]] };
assert.strictEqual(S.planValid(sameField, sameField.plans[0], v.rowById), true, 'different fields ok');
const sameFieldBad = { id: 'x', tag: 1, payload: [1], copies: 2, length: 4,
  plans: [[['one', 0], ['one', 10]]] };
assert.strictEqual(S.planValid(sameFieldBad, sameFieldBad.plans[0], v.rowById), false, 'same field rejected');

// 10. 输入校验错误
v = S.validateLayout({ rows: [{ id: 'a', field: 3, words: 10, reserved: [] }], packets: [] });
assert.ok(v.errors.length > 0, 'bad field rejected');
v = S.validateLayout({ rows: [{ id: 'a', field: 1, words: 10, reserved: [[5, 5]] }], packets: [] });
assert.ok(v.errors.length > 0, 'empty reserved interval rejected');
v = S.validateLayout({
  rows: [{ id: 'a', field: 1, words: 10, reserved: [] }],
  packets: [{ id: 'p', tag: 1, payload: [], copies: 2, plans: [[['a', 0]], [['a', 0]]] }]
});
assert.ok(v.errors.some(e => e.includes('全部 2 个副本')), 'plan missing copies rejected');

console.log('全部测试通过');
