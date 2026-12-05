'use strict';
/**
 * 引擎测试：
 *  1) 浏览器与 Node 共用的 runAcceptanceSelfCheck —— 题面五条验收点（AP1..AP5）
 *  2) 与 tools/reference_mix.py 生成的 oracle fixture 逐帧 / 逐样本比对
 *  3) 区间渲染 == 整段渲染裁切（中段起播等价性的性质测试）
 *  4) JS WAV 编码器与 Python wave 写出的 PCM16 WAV 逐字节一致
 *
 * 运行：node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const Mix = require('../js/mixer.js');

const ROOT = path.resolve(__dirname, '..');
const FIX = path.join(ROOT, 'tests', 'fixtures', 'real');
const ZIP = path.join(ROOT, 'samples', 'return-mix-cases.zip');

/** 从任务自带 zip 中读取条目（仅用于测试；浏览器端由 js/zip.js 完成）。 */
function readZipEntries(zipPath) {
  const buf = fs.readFileSync(zipPath);
  // 找 EOCD（签名 0x06054b50）
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'zip EOCD not found');
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = {};
  let p = cdOffset;
  while (buf.readUInt32LE(p) === 0x02014b50) {
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    // 本地头
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    entries[name] = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readS16(file) {
  const b = fs.readFileSync(file);
  const out = new Array(b.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(i * 2);
  return out;
}

function loadRealDesk() {
  const entries = readZipEntries(ZIP);
  const spec = JSON.parse(entries['case.json'].toString('utf8'));
  const files = {};
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith('.wav')) files[name] = data;
  }
  return { desk: Mix.loadPackage(spec, files), spec, entries };
}

test('AP1..AP5 验收点自检全部通过', () => {
  const report = Mix.runAcceptanceSelfCheck();
  for (const r of report.results) {
    assert.ok(r.ok, `自检失败：${r.name} :: ${JSON.stringify(r.detail)}`);
  }
  assert.ok(report.ok);
  console.log('\n[acceptance self-check]');
  for (const r of report.results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
});

test('真实样例：frameAudit 与 Python oracle 逐帧一致', () => {
  const { desk } = loadRealDesk();
  const audit = JSON.parse(fs.readFileSync(path.join(FIX, 'audit.json'), 'utf8'));
  assert.equal(audit.caseFrames, desk.frames);
  for (const pyFrame of audit.probeFrames) {
    const jsFrame = desk.frameAudit(pyFrame.frame);
    assert.deepStrictEqual(jsFrame, pyFrame, `frame ${pyFrame.frame} audit mismatch`);
  }
  console.log(`[oracle audit] ${audit.probeFrames.length} 个探针帧全部一致`);
});

test('真实样例：所有返送/区间 renderRange 与 Python s16 fixture 逐样本一致', () => {
  const { desk } = loadRealDesk();
  const files = fs.readdirSync(FIX).filter(f => f.endsWith('.s16'));
  assert.ok(files.length >= 3, 'fixture s16 files missing');
  let checked = 0;
  for (const f of files) {
    const stem = f.replace(/\.s16$/, '');
    let rid, a, b;
    const full = stem.match(/^(.+)\.full$/);
    const part = stem.match(/^(.+)_(\d+)_(\d+)$/);
    if (full) { rid = full[1]; a = 0; b = desk.frames; }
    else if (part) { rid = part[1]; a = Number(part[2]); b = Number(part[3]); }
    else throw new Error(`bad fixture name ${f}`);
    const want = readS16(path.join(FIX, f));
    const got = Array.from(desk.renderRange(rid, a, b));
    assert.equal(got.length, want.length, `${f}: length`);
    for (let i = 0; i < want.length; i++) {
      assert.equal(got[i], want[i], `${f}: sample[${i}] got ${got[i]} want ${want[i]}`);
    }
    checked++;
  }
  console.log(`[oracle render] ${checked} 个 s16 fixture 全部逐样本一致`);
});

test('真实样例：JS 编码 WAV 与 Python wave 输出逐字节一致', () => {
  const { desk } = loadRealDesk();
  const wavs = fs.readdirSync(FIX).filter(f => f.endsWith('.wav'));
  assert.ok(wavs.length > 0);
  for (const f of wavs) {
    const m = f.match(/^(.+?)_(\d+)_(\d+)\.wav$/);
    const rid = m[1], a = Number(m[2]), b = Number(m[3]);
    const jsBytes = Buffer.from(desk.renderWav(rid, a, b));
    const pyBytes = fs.readFileSync(path.join(FIX, f));
    assert.ok(jsBytes.equals(pyBytes), `${f}: WAV bytes differ (js ${jsBytes.length} vs py ${pyBytes.length})`);
    // 再用解析器回读
    const parsed = Mix.parseWavPcm16(jsBytes);
    assert.equal(parsed.sampleRate, 48000);
    assert.equal(parsed.samples.length, b - a);
  }
  console.log(`[oracle wav] ${wavs.length} 个 WAV 与 Python wave 逐字节一致`);
});

test('区间等价性质：任意子区间 == 整段渲染裁切', () => {
  const { desk } = loadRealDesk();
  const rids = desk.returns.map(r => r.id);
  const N = desk.frames;
  const cases = [
    [0, N], [0, 1], [1, 2], [11, 13], [23999, 24002], [24000, 27201],
    [56999, 57002], [N - 145, N], [12345, 67890], [60000, 60001]
  ];
  for (const rid of rids) {
    const full = Array.from(desk.renderAll(rid));
    for (const [a, b] of cases) {
      const part = Array.from(desk.renderRange(rid, a, b));
      const slice = full.slice(a, b);
      assert.deepEqual(part, slice, `${rid} [${a},${b}) not equal full slice`);
    }
    // 伪随机区间
    let seed = 1234567 + rids.indexOf(rid);
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let t = 0; t < 24; t++) {
      const a = Math.floor(rand() * N);
      const b = Math.min(N, a + 1 + Math.floor(rand() * 200000));
      const part = Array.from(desk.renderRange(rid, a, b));
      assert.deepEqual(part, full.slice(a, b), `${rid} random [${a},${b})`);
    }
  }
  console.log('[equivalence] 3 返送 × 10 定点 + 72 随机区间全部等于整段裁切');
});

test('非法输入给出明确错误', () => {
  const good = {
    frames: 4,
    sources: [{ id: 's', file: 's.wav', delay: 0 }],
    sends: [{ id: 'm', source: 's', gain: 256 }],
    returns: [{ id: 'r', omit: [] }],
    events: []
  };
  const desk = Mix.createDesk(good, { s: new Int16Array(4) });
  assert.throws(() => desk.renderRange('nope', 0, 4), /未知返送/);
  assert.throws(() => desk.renderRange('r', -1, 4), /越界/);
  assert.throws(() => desk.renderRange('r', 2, 5), /越界/);
  assert.throws(() => desk.frameAudit(99), /帧号越界/);
  const bad = JSON.parse(JSON.stringify(good));
  bad.sends[0].gain = 600;
  assert.throws(() => Mix.createDesk(bad, { s: new Int16Array(4) }), /gain/);
  const bad2 = JSON.parse(JSON.stringify(good));
  bad2.returns[0].omit = ['ghost'];
  assert.throws(() => Mix.createDesk(bad2, { s: new Int16Array(4) }), /omit/);
});
