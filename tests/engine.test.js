#!/usr/bin/env node
'use strict';
/*
 * engine.test.js — 纯 Node 单元测试（node --test tests/engine.test.js）。
 * 覆盖：WAV 校验拒绝路径、帧计数/补零、首次头开销、删减 tie-break 链、
 * 分配 tie 与预算约束、导出结构。整轨数值对拍见 crosscheck.js。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const MBA = require('../assets/engine.js');
const PARAMS = require('../assets/default-params.js');

const ROOT = path.join(__dirname, '..');

/* ------------------------------------------------------------ WAV 构造 */
function makeWav({ rate = 48000, channels = 1, bits = 16, seconds = 0.2, samples } = {}) {
  const n = samples != null ? samples : Math.floor(rate * seconds);
  const dataBytes = n * channels * (bits / 8);
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * channels * (bits / 8), 28);
  buf.writeUInt16LE(channels * (bits / 8), 32);
  buf.writeUInt16LE(bits, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  if (bits === 16) {
    for (let i = 0; i < n * channels; i++) buf.writeInt16LE(0, 44 + i * 2);
  }
  return buf;
}

test('decodeWav 接受内置样例的完整格式', () => {
  const wav = fs.readFileSync(path.join(ROOT, 'samples', 'tone_noise_sample.wav'));
  const d = MBA.decodeWav(wav);
  assert.equal(d.sampleRate, 48000);
  assert.equal(d.sampleCount, 96000);
  assert.ok(Math.abs(d.durationSec - 2) < 1e-9);
  assert.equal(d.samples.length, 96000);
  // 归一化分母是 32768
  assert.ok(d.samples.some((v) => Math.abs(v) > 0.01));
});

test('decodeWav 拒绝非 WAV 数据', () => {
  assert.throws(() => MBA.decodeWav(Buffer.from('not a wav file at all'.padEnd(64, 'x'))), /RIFF\/WAVE/);
});

test('decodeWav 拒绝非 48kHz', () => {
  const wav = makeWav({ rate: 44100, seconds: 0.1 });
  assert.throws(() => MBA.decodeWav(wav), /48000/);
});

test('decodeWav 拒绝立体声', () => {
  const wav = makeWav({ channels: 2, seconds: 0.1 });
  assert.throws(() => MBA.decodeWav(wav), /单声道/);
});

test('decodeWav 拒绝 8 位', () => {
  const wav = makeWav({ bits: 8, seconds: 0.1 });
  assert.throws(() => MBA.decodeWav(wav), /16 位/);
});

test('decodeWav 拒绝超过 60 秒', () => {
  const wav = makeWav({ seconds: 60.5 });
  assert.throws(() => MBA.decodeWav(wav), /60 秒/);
});

test('decodeWav 恰好 60 秒通过', () => {
  const wav = makeWav({ seconds: 60 });
  const d = MBA.decodeWav(wav);
  assert.equal(d.sampleCount, 48000 * 60);
});

/* ------------------------------------------------------------ 帧计数 */
test('成帧数量符合 m*hop<N（含末帧补零）', () => {
  const zeros = (n) => new Float64Array(n);
  assert.equal(MBA.analyzeTrack(zeros(96000), PARAMS).frameCount, 375);
  assert.equal(MBA.analyzeTrack(zeros(256), PARAMS).frameCount, 1);
  assert.equal(MBA.analyzeTrack(zeros(257), PARAMS).frameCount, 2);
  assert.equal(MBA.analyzeTrack(zeros(2880000), PARAMS).frameCount, 11250);
});

/* ------------------------------------------------------------ 开销 */
test('upgradeCost：0 档首升含 header，后续只算比特增量', () => {
  const table = PARAMS.alloc_table;
  const h = PARAMS.header_bits, spf = PARAMS.samples_per_subband_frame;
  // 0(0bit) -> 1(2bit): 2*12 + 10 = 34
  assert.equal(MBA.upgradeCost(table, 0, 1, h, spf), 34);
  // 1(2bit) -> 2(3bit): 1*12 + 无 header = 12
  assert.equal(MBA.upgradeCost(table, 1, 2, h, spf), 12);
  // 6(7bit) -> 7(8bit): 12
  assert.equal(MBA.upgradeCost(table, 6, 7, h, spf), 12);
});

/* ------------------------------------------------------------ 删减 tie-break */
const fakeParams = {
  bark: new Array(256).fill(0).map((_, i) => i * 0.1),
  ltq: new Array(256).fill(-100),
  critical_bands: PARAMS.critical_bands,
  alloc_table: PARAMS.alloc_table,
  header_bits: 10, samples_per_subband_frame: 12, fft_size: 512, hop_size: 256,
  default_frame_bit_budget: 1024,
};
const src = (id, index, spl, type = 'non_tonal') => ({ id, index, spl, type });

test('邻近淘汰保留 spl 更大者并记录淘汰依据', () => {
  const { active, all } = MBA.pruneSources([src('a', 10, 70), src('b', 11, 60)], fakeParams);
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'a');
  const b = all.find((c) => c.id === 'b');
  assert.equal(b.status, 'eliminated');
  assert.equal(b.eliminatedBy, 'a');
});

test('spl 差 ≤1e-12 时保留小索引', () => {
  const { active } = MBA.pruneSources([src('a', 11, 70.0), src('b', 10, 70.0000000000001)], fakeParams);
  assert.equal(active[0].index, 10);
});

test('同索引且 spl 相同：tonal 优先', () => {
  const { active } = MBA.pruneSources(
    [src('n', 10, 70, 'non_tonal'), src('t', 10, 70, 'tonal')], fakeParams);
  assert.equal(active[0].type, 'tonal');
  assert.equal(active[0].id, 't');
});

test('听阈过滤严格小于；手动禁用同步剔除', () => {
  const p = Object.assign({}, fakeParams, { ltq: new Array(256).fill(0) });
  const { active, all } = MBA.pruneSources(
    [src('weak', 10, -0.01), src('ok', 11, 1), src('off', 12, 99)], p, ['off']);
  assert.deepEqual(active.map((c) => c.id), ['ok']);
  assert.equal(all.find((c) => c.id === 'weak').status, 'below_ltq');
  assert.equal(all.find((c) => c.id === 'off').status, 'disabled');
});

test('删除较弱中间源后，外层 ≥0.5 Bark 的源不再被连带淘汰（重启扫描语义）', () => {
  // bark: idx10=0.00, idx11=0.45（与 10 冲突）, idx12=0.90（与 11 差 .45 冲突，与 10 差 .90 不冲突）
  const p = Object.assign({}, fakeParams, { bark: new Array(256).fill(0.05) });
  p.bark[10] = 0.0; p.bark[11] = 0.45; p.bark[12] = 0.9;
  const { active } = MBA.pruneSources(
    [src('A-strong', 10, 90), src('B-weak', 11, 10), src('C-mid', 12, 80)], p);
  const ids = active.map((c) => c.id).sort();
  assert.deepEqual(ids, ['A-strong', 'C-mid']);
});

/* ------------------------------------------------------------ 分配 */
const tinyTableParams = {
  header_bits: 10, samples_per_subband_frame: 12,
  alloc_table: [
    { bits_per_sample: 0, snr_db: 0 },
    { bits_per_sample: 2, snr_db: 7 },
    { bits_per_sample: 4, snr_db: 25 },
    { bits_per_sample: 8, snr_db: 49 },
  ],
};

test('预算 34：tie 取最小 sb，仅 sb0 完成首次升档（含头开销）', () => {
  const smr = new Array(32).fill(0);
  const r = MBA.allocate(smr, tinyTableParams, 34);
  assert.deepEqual(r.allocLevel[0], 1);
  assert.deepEqual(r.allocLevel.slice(1), new Array(31).fill(0));
  assert.equal(r.bitsUsed, 34);
  assert.equal(r.bitsRemaining, 0);
  assert.equal(r.trace.length, 1);
  assert.equal(r.trace[0].cost, 34);
  assert.equal(r.trace[0].header_part, 10);
});

test('预算 0：不升档，min_mnr = -SMR', () => {
  const smr = new Array(32).fill(5);
  const r = MBA.allocate(smr, tinyTableParams, 0);
  assert.ok(r.allocLevel.every((l) => l === 0));
  assert.equal(r.bitsUsed, 0);
  assert.equal(r.minMnr, -5);
});

test('充足预算下全部子带升到最高档且总用量 = 32×106', () => {
  const smr = new Array(32).fill(-30); // 高 MNR，升档顺序仍按规则
  const r = MBA.allocate(smr, tinyTableParams, 100000);
  assert.ok(r.allocLevel.every((l) => l === 3));
  // 每带：0→1 34；1→2 (4-2)*12=24；2→3 (8-4)*12=48 => 106
  assert.equal(r.bitsUsed, 32 * 106);
  assert.equal(r.bitsRemaining, 100000 - 3392);
  assert.equal(r.trace.length, 32 * 3);
});

test('MNR 最小者优先升档（sb0 SMR 最高 → 首轮 sb0）', () => {
  const smr = new Array(32).fill(0);
  smr[0] = 40; smr[1] = 10;
  const r = MBA.allocate(smr, tinyTableParams, 60);
  assert.equal(r.trace[0].sb, 0);
  assert.equal(r.trace[0].mnr_before, -40);
  // sb0 首升 34 后 rem=26；sb0 下一档 24 可负担且其当前 MNR=7-40=-33 仍最小 → 再升
  assert.equal(r.trace[1].sb, 0);
  assert.equal(r.trace[1].cost, 24);
  assert.equal(r.bitsUsed, 58);
  assert.equal(r.bitsRemaining, 2);
});

test('导出对象严格包含 spec §7 字段', () => {
  const wav = fs.readFileSync(path.join(ROOT, 'samples', 'tone_noise_sample.wav'));
  const d = MBA.decodeWav(wav);
  const track = MBA.analyzeTrack(d.samples, PARAMS, { sampleRate: 48000, budget: 1024 });
  const ex = MBA.buildExport(track);
  assert.deepEqual(Object.keys(ex), ['sample_rate', 'frame_count', 'frame_bit_budget', 'frames']);
  assert.equal(ex.frame_count, 375);
  for (const fr of ex.frames) {
    assert.deepEqual(Object.keys(fr), ['frame_index', 'maskers', 'smr', 'alloc_level', 'bits_used', 'bits_remaining', 'min_mnr']);
    assert.equal(fr.smr.length, 32);
    assert.equal(fr.alloc_level.length, 32);
    for (const m of fr.maskers) assert.deepEqual(Object.keys(m), ['index', 'spl', 'type']);
  }
});
