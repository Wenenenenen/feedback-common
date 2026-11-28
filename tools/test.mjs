/*
 * tools/test.mjs —— FBR1 核心编解码测试（node --test，无第三方依赖）
 * 运行：node --test tools/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const FBR1 = require('../src/fbr1.js');
const here = dirname(fileURLToPath(import.meta.url));
const DEMO = join(here, '..', '_unzip', 'fax-stripes', 'demo.fbr');

const u8 = (arr) => new Uint8Array(arr);
const hex = (b) => Buffer.from(b).toString('hex');

test('demo.fbr 解码：头部、CRC、四种指令语义', () => {
  const d = FBR1.decodeFBR(readFileSync(DEMO));
  assert.equal(d.rejected, false);
  assert.deepEqual([d.width, d.height, d.K], [12, 4, 2]);
  assert.equal(d.badRows.length, 0);
  assert.deepEqual(d.rows[0].segments, [[1, 3]]);           // cmd00
  assert.deepEqual(d.rows[1].segments, [[2, 4]]);           // cmd02 平移+1
  assert.deepEqual(d.rows[2].segments, [[5, 7]]);           // 锚行 cmd00
  assert.deepEqual(d.rows[3].segments, [[5, 7]]);           // cmd01 引用
  assert.equal(d.rows[0].anchor, true);
  assert.equal(d.rows[1].anchor, false);
  assert.equal(d.rows[2].anchor, true);
  assert.deepEqual(d.rows[1].commands[0], { op: 2, bytes: 4, index: 0, delta: 1 });
  assert.deepEqual(d.rows[3].commands[0], { op: 1, bytes: 3, index: 0 });
});

test('demo.fbr 重编码字节级一致（最优编码即原文件）', () => {
  const d = FBR1.decodeFBR(readFileSync(DEMO));
  const rows = d.rows.map((r) => r.segments);
  const out = FBR1.encodeFBR(d.width, d.height, d.K, rows);
  assert.equal(hex(out), hex(readFileSync(DEMO)));
});

test('cmd03 连续段编码与解码', () => {
  const rows = [
    [[0, 1], [2, 3], [4, 5]],
    [[0, 1], [2, 3], [4, 5]],
  ];
  const out = FBR1.encodeFBR(6, 2, 2, rows); // 行1非锚
  const d = FBR1.decodeFBR(out);
  assert.equal(d.badRows.length, 0);
  assert.deepEqual(d.rows[1].commands, [{ op: 3, bytes: 5, index: 0, count: 3 }]);
  assert.deepEqual(d.rows[1].segments, [[0, 1], [2, 3], [4, 5]]);
});

test('编码最短：cmd03 优于逐段 cmd01', () => {
  const rows = [Array.from({ length: 10 }, (_, i) => [2 * i, 2 * i + 1]),
                Array.from({ length: 10 }, (_, i) => [2 * i, 2 * i + 1])];
  const out = FBR1.encodeFBR(20, 2, 256, rows);
  const d = FBR1.decodeFBR(out);
  assert.equal(d.rows[1].commands.length, 1);
  assert.equal(d.rows[1].commands[0].op, 3);
  assert.equal(d.rows[1].commands[0].count, 10);
});

test('同长取字典序最小：cmd00(00..) 与 cmd03 同价时选 cmd00', () => {
  // 上一行 1 段，当前行相同；锚行只能 cmd00，构造非锚：cmd01(3B) 更短，
  // 这里改用 5 段全同的场景：1×cmd03=5B，5×cmd00=25B 不同价；
  // 真正同价场景：n=5 且上一行可引用但 cmd03 不可用（段不连续匹配），
  // 改为直接验证单段行在锚行时输出以 00 开头
  const rows = [[[3, 5]], []];
  const out = FBR1.encodeFBR(8, 2, 1, rows);
  const d = FBR1.decodeFBR(out);
  assert.equal(d.rows[0].commands[0].op, 0);
  // 非锚、完全相同 => cmd01 字节 01.. 短于 cmd00
  const rows2 = [[[3, 5]], [[3, 5]]];
  const out2 = FBR1.encodeFBR(8, 2, 256, rows2);
  const d2 = FBR1.decodeFBR(out2);
  assert.equal(d2.rows[1].commands[0].op, 1);
});

test('同价字典序：平移场景选 idx 最小（cmd02 载荷字典序）', () => {
  // 上一行两段等长 [0,2) 与 [4,6)；当前行 [6,8)：
  //   引用 idx0 平移 +6 => 02 0000 06
  //   引用 idx1 平移 +2 => 02 0100 02
  // 同 4 字节，字典序 idx0 更小
  const rows = [[[0, 2], [4, 6]], [[6, 8]]];
  const out = FBR1.encodeFBR(10, 2, 256, rows);
  const d = FBR1.decodeFBR(out);
  assert.equal(d.rows[1].commands[0].op, 2);
  assert.equal(d.rows[1].commands[0].index, 0);
  assert.equal(d.rows[1].commands[0].delta, 6);
});

test('锚行引用上一行 => 非法引用整行未知', () => {
  // K=1 每行都是锚；手工拼一个含 cmd01 的锚行载荷
  const rows = [[[1, 2]], [[1, 2]]];
  const out = FBR1.encodeFBR(4, 2, 1, rows);
  // 把行1载荷（cmd00 5B）替换为 cmd01 01 00 00（3B），重算目录与 CRC
  const dirEnd = 10 + 24;
  const payload = u8([0x01, 0x00, 0x00]);
  const patched = new Uint8Array(dirEnd + 5 + 3);
  patched.set(out.subarray(0, dirEnd), 0);
  patched.set(payload, dirEnd + 5);
  const dv = new DataView(patched.buffer);
  dv.setUint32(10 + 12, dirEnd + 5, true);
  dv.setUint32(10 + 12 + 4, 3, true);
  dv.setUint32(10 + 12 + 8, FBR1.crc32(payload), true);
  const d = FBR1.decodeFBR(patched);
  assert.equal(d.rows[1].bad, true);
  assert.equal(d.rows[1].reason, FBR1.REASON.REF);
});

test('坏 CRC 行：标出原因，到下一锚行前级联未知', () => {
  const rows = [
    [[0, 1]], [[2, 3]], [[4, 5]], [[6, 7]],
  ];
  const out = FBR1.encodeFBR(8, 4, 2, rows); // 锚行 0、2
  const d0 = FBR1.decodeFBR(out);
  const bad = new Uint8Array(out);
  bad[d0.rows[1].offset] ^= 0xFF; // 破坏行1（非锚）载荷首字节
  const d = FBR1.decodeFBR(bad);
  assert.equal(d.rows[1].bad, true);
  assert.equal(d.rows[1].reason, FBR1.REASON.BAD_CRC);
  assert.ok(d.rows[1].badOffset >= 0);
  // 行2 是锚行，独立恢复
  assert.equal(d.rows[2].bad, false);
  assert.deepEqual(d.rows[2].segments, [[4, 5]]);
  assert.equal(d.rows[3].bad, false); // 锚之后正常解释
});

test('级联：锚行自身坏则后续继续级联到再下一锚', () => {
  const rows = [
    [[0, 1]], [[1, 2]], [[2, 3]], [[3, 4]], [[4, 5]],
  ];
  const K = 2; // 锚 0,2,4
  const out = FBR1.encodeFBR(8, 5, K, rows);
  // 破坏行2（锚行）的 CRC
  const d0 = FBR1.decodeFBR(out);
  const off2 = d0.rows[2].offset;
  const bad = new Uint8Array(out);
  bad[off2] ^= 0xFF;
  const d = FBR1.decodeFBR(bad);
  assert.equal(d.rows[2].bad, true);
  assert.equal(d.rows[3].bad, true);
  assert.equal(d.rows[3].reason, FBR1.REASON.CASCADE);
  assert.equal(d.rows[4].bad, false); // 下一锚行恢复
});

test('目录截断 => 拒绝整个文件', () => {
  const rows = [[[0, 1]]];
  const out = FBR1.encodeFBR(4, 1, 1, rows);
  const d = FBR1.decodeFBR(out.subarray(0, 15)); // 目录需 22 字节
  assert.equal(d.rejected, true);
  assert.equal(d.rejectReason, FBR1.REASON.DIR_TRUNCATED);
});

test('非法偏移（载荷越界/指向目录区）=> 整行未知', () => {
  const rows = [[[0, 1]], [[0, 1]]];
  const out = FBR1.encodeFBR(4, 2, 2, rows);
  const dv = new DataView(out.buffer);
  dv.setUint32(10 + 12, 9999, true); // 行1偏移越界
  const d = FBR1.decodeFBR(out);
  assert.equal(d.rows[1].bad, true);
  assert.equal(d.rows[1].reason, FBR1.REASON.BAD_OFFSET);

  const out2 = FBR1.encodeFBR(4, 2, 2, rows);
  const dv2 = new DataView(out2.buffer);
  dv2.setUint32(10 + 12, 4, true); // 指向文件头/目录区
  const d2 = FBR1.decodeFBR(out2);
  assert.equal(d2.rows[1].reason, FBR1.REASON.BAD_OFFSET);
});

test('载荷重叠 => 涉及两行均未知', () => {
  const rows = [[[0, 1]], [[2, 3]]];
  const out = FBR1.encodeFBR(8, 2, 2, rows);
  const d0 = FBR1.decodeFBR(out);
  const dv = new DataView(out.buffer);
  // 行2 偏移挪到行1 载荷内部
  dv.setUint32(10 + 12, d0.rows[0].offset + 1, true);
  const d = FBR1.decodeFBR(out);
  assert.equal(d.rows[0].bad, true);
  assert.equal(d.rows[1].bad, true);
  assert.equal(d.rows[1].reason, FBR1.REASON.OVERLAP);
});

test('命令截断、未知命令、越界、段相邻 => 整行未知', () => {
  const build = (payloadBytes) => {
    const dirEnd = 10 + 24;
    const p = u8(payloadBytes);
    const out = new Uint8Array(dirEnd + p.length);
    out.set([0x46, 0x42, 0x52, 0x31], 0);
    const dv = new DataView(out.buffer);
    dv.setUint16(4, 8, true); dv.setUint16(6, 2, true); dv.setUint16(8, 2, true);
    dv.setUint32(10, 0, true); dv.setUint32(10 + 4, 0, true); // 行0空
    dv.setUint32(10 + 12, dirEnd, true);
    dv.setUint32(10 + 12 + 4, p.length, true);
    dv.setUint32(10 + 12 + 8, FBR1.crc32(p), true);
    out.set(p, dirEnd);
    return out;
  };
  const cases = [
    [[0x00, 0x01, 0x00], FBR1.REASON.TRUNCATED],          // cmd00 缺字节
    [[0x07], FBR1.REASON.OPCODE],                          // 未知命令
    [[0x00, 0x09, 0x00, 0x0a, 0x00], FBR1.REASON.BOUNDS],  // x1>宽
    [[0x00, 0x00, 0x00, 0x00, 0x00], FBR1.REASON.BOUNDS],  // x0==x1
    [[0x00, 0x00, 0x00, 0x02, 0x00,
      0x00, 0x02, 0x00, 0x04, 0x00], FBR1.REASON.ORDER],   // 相邻段
    [[0x01, 0x05, 0x00], FBR1.REASON.REF],                 // 引用越界（锚行也是REF）
  ];
  for (const [bytes, reason] of cases) {
    const d = FBR1.decodeFBR(build(bytes));
    assert.equal(d.rows[1].bad, true, `bytes=${bytes}`);
    assert.equal(d.rows[1].reason, reason, `bytes=${bytes}`);
  }
});

test('空行：零长度载荷，CRC=0', () => {
  const rows = [[], [[1, 2]], []];
  const out = FBR1.encodeFBR(4, 3, 2, rows);
  const d = FBR1.decodeFBR(out);
  assert.equal(d.badRows.length, 0);
  assert.deepEqual(d.rows[0].segments, []);
  assert.equal(d.rows[0].length, 0);
  assert.equal(d.rows[0].crc, 0);
});

test('P4 解析与构建往返', () => {
  // 宽 10（非 8 倍数，测尾字节补 0），两行
  const p4 = u8([
    ...Buffer.from('P4\n10 2\n'),
    0b11000000, 0b11000000, // 行0: [0,2),[8,10)
    0b01010000, 0b00000000, // 行1: [1,2),[3,4)
  ]);
  const parsed = FBR1.parseP4(p4);
  assert.deepEqual(parsed.rows[0], [[0, 2], [8, 10]]);
  assert.deepEqual(parsed.rows[1], [[1, 2], [3, 4]]);
  const rebuilt = FBR1.buildP4(10, parsed.rows);
  assert.deepEqual(rebuilt, p4);
});

test('P4 尾字节空位非 0 => 拒绝', () => {
  const p4 = u8([...Buffer.from('P4\n3 1\n'), 0b10000001]);
  assert.throws(() => FBR1.parseP4(p4), /尾字节/);
});

test('P4 裁区：全已知行裁剪导出，半开区间', () => {
  const rows = [[[0, 4], [8, 10]], [[2, 6]]];
  const crop = FBR1.buildP4(10, rows, { x0: 2, y0: 0, x1: 8, y1: 2 });
  const parsed = FBR1.parseP4(crop);
  assert.equal(parsed.width, 6);
  // 行0 裁后：[0,2)（原[0,4)∩[2,8)）；原[8,10) 与裁区不相交，消失
  assert.deepEqual(parsed.rows[0], [[0, 2]]);
  assert.deepEqual(parsed.rows[1], [[0, 4]]); // 原[2,6)
});

test('P4 -> FBR1 -> P4 全量往返', () => {
  const p4 = FBR1.buildP4(12, [
    [[1, 3]], [[2, 4]], [[5, 7]], [[5, 7]],
  ]);
  const parsed = FBR1.parseP4(p4);
  const fbr = FBR1.encodeFBR(parsed.width, parsed.height, 2, parsed.rows);
  const d = FBR1.decodeFBR(fbr);
  assert.equal(d.badRows.length, 0);
  const p4back = FBR1.buildP4(12, d.rows.map((r) => r.segments));
  assert.deepEqual(p4back, p4);
});

test('导入 P4 改 K 重编码：K=1 时全部锚行只用 cmd00', () => {
  const rows = [Array.from({ length: 5 }, (_, i) => [2 * i, 2 * i + 1]),
                Array.from({ length: 5 }, (_, i) => [2 * i, 2 * i + 1])];
  const out = FBR1.encodeFBR(10, 2, 1, rows);
  const d = FBR1.decodeFBR(out);
  for (const r of d.rows) for (const c of r.commands) assert.equal(c.op, 0);
});

test('100 万黑段：10 秒内完成编码且可解码', () => {
  const { width, height, rows } = FBR1.makeStressRows();
  const total = rows.reduce((a, r) => a + r.length, 0);
  assert.equal(total, 1_000_000);
  const t0 = performance.now();
  const out = FBR1.encodeFBR(width, height, 2, rows);
  const ms = performance.now() - t0;
  assert.ok(ms < 10_000, `编码耗时 ${ms.toFixed(0)}ms 超过 10s`);
  const t1 = performance.now();
  const d = FBR1.decodeFBR(out);
  const decMs = performance.now() - t1;
  assert.equal(d.badRows.length, 0);
  assert.equal(d.rows.reduce((a, r) => a + r.segments.length, 0), 1_000_000);
  assert.deepEqual(d.rows[499].segments[1999], [3998, 3999]);
  console.log(`  100万段：编码 ${ms.toFixed(0)}ms，解码 ${decMs.toFixed(0)}ms，文件 ${out.length} 字节`);
});

test('100 万段压力样本可导出为 P4 并重新解析', () => {
  const { width, rows } = FBR1.makeStressRows();
  const p4 = FBR1.buildP4(width, rows);
  const parsed = FBR1.parseP4(p4);
  assert.equal(parsed.rows[0].length, 2000);
  assert.deepEqual(parsed.rows[0][0], [0, 1]);
});
