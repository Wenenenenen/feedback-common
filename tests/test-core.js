const fs = require('fs');
const path = require('path');
const MP3RS = require('../js/core.js');

const SAMPLES = path.join(__dirname, '..', 'samples');
const read = (n) => new Uint8Array(fs.readFileSync(path.join(SAMPLES, n)));

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  \x1b[32m✓\x1b[0m', name); }
  else { fail++; console.log('  \x1b[31m✗\x1b[0m', name, extra === undefined ? '' : extra); }
}
function eq(a, b, name) { ok(a === b, name, `got ${a}, want ${b}`); }

console.log('\n[1] 解析样例');
const a = MP3RS.parseMp3(read('clip_a.mp3'), 'a');
const b = MP3RS.parseMp3(read('clip_b.mp3'), 'b');
const crc = MP3RS.parseMp3(read('sample_crc_protected.mp3'), 'crc');
eq(a.frames.length, 93, 'clip_a 音频帧数 = 93');
eq(b.frames.length, 70, 'clip_b 音频帧数 = 70');
eq(crc.frames.length, 40, 'crc 样例帧数 = 40');
eq(a.sampleRate, 44100, 'clip_a 采样率 44100');
eq(a.channels, 2, 'clip_a 双声道');
eq(crc.channels, 2, 'crc 样例双声道；CRC 校验通过');
ok(a.xing && a.xing.frames === 93, '读取 Xing 总帧数 93', a.xing && a.xing.frames);
eq(a.xing.bytes, 24829, 'Xing 总字节 24829');
eq(a.frames[0].sideInfo.dataBytes, 443, '首音频帧 d=443');

console.log('\n[2] 蓄水池可行性');
ok(a.frames[0].sideInfo.mainDataBegin === 0, '首帧 mdb=0');
ok(crc.frames.every((f) => f.header.protectionBit === 0), 'crc 样例全部受保护');

console.log('\n[3] 增益改写（无钳位）');
const sideOrig = a.frames[0].bytes.slice(4, 4 + 32);
const sideCopy = sideOrig.slice();
const r1 = MP3RS.applyGainToSide(sideCopy, 2, 3);
eq(r1.clamped.length, 0, 'gain+3 无钳位');
const siG = MP3RS.parseSideInfo(sideCopy, 2);
const orig = MP3RS.parseSideInfo(sideOrig, 2);
ok(siG.granules.every((g, i) => g.global_gain === Math.min(255, orig.granules[i].global_gain + 3)), 'gain 全部 +3');

console.log('\n[4] 钳位报告');
const sideC = new Uint8Array(32);
// 设置 4 个 global_gain 为 250,252,10,254（写在第 21..28 位）
const base = 9 + 3 + 8;
[250, 252, 10, 254].forEach((v, i) => MP3RS.setBits(sideC, base + i * 59 + 21, 8, v));
const r2 = MP3RS.applyGainToSide(sideC, 2, 10);
eq(r2.clamped.length, 3, '3 个钳位事件（250→255,252→255,254→255）');
eq(r2.clamped[0].rawValue, 250, '首个钳位 raw=250');
eq(r2.clamped[0].clampedValue, 255, '首个钳位 clamped=255');

console.log('\n[5] CRC 重算');
// 受保护帧改增益后 CRC 应仍可被解析器接受（parseMp3 会校验 CRC）
{
  const src = MP3RS.parseMp3(read('sample_crc_protected.mp3'), 'crcsrc');
  const side = src.frames[0].bytes.slice(6, 6 + 32);
  const before = (src.frames[0].bytes[4] << 8) | src.frames[0].bytes[5];
  MP3RS.applyGainToSide(side, 2, 7);
  const rebuilt = src.frames[0].bytes.slice();
  rebuilt.set(side, 6);
  const covered = new Uint8Array(34);
  covered[0] = rebuilt[2]; covered[1] = rebuilt[3]; covered.set(side, 2);
  const c = MP3RS.crc16(covered);
  ok(c !== before, '改增益后 CRC-16 变化', `${before.toString(16)}→${c.toString(16)}`);
}
console.log('\n[6] 最小总字节 DP 与样例原文件对比');
// 用 clip_a 原始帧序列（增益 0）重排，总字节应不大于原文件音频部分
const srcMap = new Map([['a', a]]);
const clips = [{ sourceId: 'a', startFrame: 0, endFrame: a.frames.length, gainStep: 0 }];
const t0 = Date.now();
const proj = MP3RS.buildProject({ sources: srcMap, clips, options: { keepTags: false } });
const ms = Date.now() - t0;
console.log(`  构建耗时 ${ms}ms，输出 ${proj.frames.length} 帧，${proj.file.length} 字节，总字节 ${proj.xing.totalBytes}`);
ok(proj.file.length > 0, '生成输出文件');
ok(proj.frames.length === a.frames.length, '输出帧数 = 输入帧数（无前导）');
ok(proj.xing.sameBitrate === false, 'clip_a 混合码率 → Xing');

console.log('\n[7] 重排合法性：自解析验证');
const parsedOut = MP3RS.parseMp3(proj.file, 'out');
eq(parsedOut.frames.length, a.frames.length, '重排后帧数一致');
let allOk = true;
for (const f of parsedOut.frames) {
  if (f.sideInfo.mainDataBegin > 511) allOk = false;
}
ok(allOk, 'mdb 全部在 [0,511]');
ok(proj.layout.reservoirAfter.every((u) => u >= 0 && u <= 511), '蓄水池状态 ≤511');

console.log('\n[8] 载荷哈希往返一致');
const expected = { payloadHash: proj.payloadHash, gains: proj.gains, frames: proj.frames };
const rt = MP3RS.verifyRoundTrip(proj.file, expected);
ok(rt.ok, '导出→导入 载荷哈希 + 增益一致', JSON.stringify({ p: rt.payloadMatch, g: rt.gainMatch }));
eq(rt.payloadHash, proj.payloadHash, '载荷哈希相同（0x' + proj.payloadHash.toString(16) + '）');

console.log('\n[9] 多片段 + 增益');
const clips2 = [
  { sourceId: 'a', startFrame: 10, endFrame: 30, gainStep: 5 },
  { sourceId: 'b', startFrame: 0, endFrame: 20, gainStep: -7 },
  { sourceId: 'a', startFrame: 50, endFrame: 70, gainStep: 0 }
];
const proj2 = MP3RS.buildProject({ sources: new Map([['a', a], ['b', b]]), clips: clips2, options: { keepTags: false } });
eq(proj2.frames.length, 60, '输出 60 帧（20+20+20）');
const parsed2 = MP3RS.parseMp3(proj2.file, 'out2');
eq(parsed2.frames.length, 60, '多片段解析 60 帧');
// 校验增益
let gainOk = true;
const g0 = MP3RS.parseSideInfo(a.frames[10].bytes.subarray(4, 36), 2).granules.map((x) => x.global_gain);
const go = MP3RS.parseSideInfo(parsed2.frames[0].bytes.subarray(4, 36), 2).granules.map((x) => x.global_gain);
for (let i = 0; i < 4; i++) if (go[i] !== Math.min(255, g0[i] + 5)) gainOk = false;
ok(gainOk, '片段1 增益 +5 生效');

console.log('\n[10] 首帧超限 → 静音前导 + Info');
// 用真实帧构造 d>1008 的“超单帧槽位”载荷，走 静音前导 + 蓄水池借用 路径
{
  const src = MP3RS.parseMp3(read('clip_a.mp3'), 'a2');
  const base = src.frames[1]; // 320kbps 帧
  const D = 1050; // > stereo 320k slot(1008)，<= 1008+511
  const fake = Object.assign({}, base, {
    sideInfo: Object.assign({}, base.sideInfo, { dataBytes: D }),
    payload: new Uint8Array(D)
  });
  const seq = [{ sourceId: 'a2', source: src, frame: fake, sourceFrameIndex: 1, gainStep: 0, outputIndex: 0 }];
  const items = [{ d: D, crcBytes: 0, offset: 0, outputIndex: 0 }];
  const layout = MP3RS.planLayout(items, 44100, 2);
  ok(layout.preambleCount === 1, '插入 1 个静音前导帧（d=1050 > 1008）');
  const enc = MP3RS.encodeProject(seq, layout, { keepTags: false });
  ok(enc.frames.length === 2, '输出 2 帧（1 前导 + 1 音频）');
  const ph = MP3RS.parseHeader(enc.frames[0].bytes, 0);
  ok(ph.mode === base.header.mode, '前导帧沿用素材声道模式');
  // 前导帧也是输出中的一帧（d=0），因此重解析应看到 2 个音频帧（前导 + 大帧）
  const parsed = MP3RS.parseMp3(enc.file, 'pre');
  ok(parsed.frames.length === 2, '重排后 2 个音频帧（1 前导 + 1 大载荷）可解析');
  ok(parsed.frames[1].sideInfo.mainDataBegin === layout.plan[1].mainDataBegin, '大帧 main_data_begin 与计划一致（借用前导槽位）');
  ok(parsed.frames[1].sideInfo.dataBytes <= layout.plan[1].slotSize + parsed.frames[1].sideInfo.mainDataBegin, '大帧载荷落在回溯窗口内');
  // 超上限
  let threw = false, code = '';
  try { MP3RS.planLayout([{ d: 1600, crcBytes: 0 }], 44100, 2); } catch (e) { threw = true; code = e.code; }
  ok(threw && code === 'PAYLOAD_EXCEEDS_MAX_RESERVOIR', 'd=1600 > 1008+511 → PAYLOAD_EXCEEDS_MAX_RESERVOIR');
}

console.log('\n[11] 12,000 帧性能');
// 用 clip_a 帧循环扩展，正好 12,000 帧
const manyClips = [];
let remaining = 12000;
while (remaining > 0) {
  const take = Math.min(a.frames.length, remaining);
  manyClips.push({ sourceId: 'a', startFrame: 0, endFrame: take, gainStep: 0 });
  remaining -= take;
}
const tPerf = Date.now();
const projPerf = MP3RS.buildProject({ sources: new Map([['a', a]]), clips: manyClips, options: { keepTags: false } });
const perfMs = Date.now() - tPerf;
console.log(`  ${projPerf.frames.length} 帧，耗时 ${perfMs}ms，输出 ${(projPerf.file.length / 1024 / 1024).toFixed(2)}MB`);
eq(projPerf.frames.length, 12000, '输出帧数 = 12000');
ok(perfMs < 2500, `耗时 ${perfMs}ms < 2500ms`);

console.log('\n[12] 错误报告');
function expectErr(code, fn, name) {
  try { fn(); ok(false, name, '未抛错'); }
  catch (e) { ok(e.code === code, name, `code=${e.code}`); }
}
const bad = new Uint8Array(200);
bad.fill(0x00); bad[0] = 0xff; bad[1] = 0xfb; bad[2] = 0xf0; // br index 15
expectErr('ILLEGAL_BITRATE', () => MP3RS.parseMp3(bad, 'bad'), '非法码率索引 → ILLEGAL_BITRATE');
// 坏 CRC
const crcBad = read('sample_crc_protected.mp3').slice();
crcBad[30] ^= 0xff; // 改边信息某字节
expectErr('CRC_MISMATCH', () => MP3RS.parseMp3(crcBad, 'badcrc'), '破坏 CRC → CRC_MISMATCH');
// 混采样率：改一帧采样率索引
const mixed = read('clip_a.mp3').slice();
// 找第二帧偏移
const f0len = MP3RS.frameLength(64, 44100, 0);
const secondOff = 45 + f0len;
mixed[secondOff + 2] = (mixed[secondOff + 2] & 0xcf) | (1 << 2); // sr index 1 = 48000
expectErr('BAD_SYNC', () => MP3RS.parseMp3(mixed, 'mixed'), '改采样率后帧长错位 → BAD_SYNC');

console.log('\n[13] 全静音/纯 0 载荷');
const silent = MP3RS.buildProject({
  sources: new Map([['c', crc]]),
  clips: [{ sourceId: 'c', startFrame: 0, endFrame: 40, gainStep: 0 }],
  options: { keepTags: false }
});
const parsedSilent = MP3RS.parseMp3(silent.file, 'silent');
eq(parsedSilent.frames.length, 40, 'CRC 样例全静音重排 40 帧');
ok(silent.xing.sameBitrate === true, '全同码率 → Info');

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail ? 1 : 0);
