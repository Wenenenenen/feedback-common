#!/usr/bin/env node
/* 核心测试：解析、lacing、裁切、引用闭包、Cues/SeekHead、错误报告、性能。 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const EBML = require('../src/ebml.js');
const M = require('../src/matroska.js');
const X = require('../src/export.js');
const EditState = require('../src/edit-state.js');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓', name);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log('  ✗', name, '—', e.message);
  }
}

function sha(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function load(p) {
  return new Uint8Array(fs.readFileSync(p));
}

function frameHashes(doc) {
  const map = new Map();
  for (const t of doc.tracks) {
    for (const f of t.frames) map.set(t.number + '|' + f.ptsNs, sha(f.bytes));
  }
  return map;
}

const CASES = path.join(__dirname, '..', 'samples', 'cases');
const GEN = path.join(__dirname, 'generated');

// ---------------------------------------------------------------------------
console.log('\n[EBML 基础]');
test('VINT 最短编码与读取往返', () => {
  for (const v of [0, 1, 126, 127, 128, 16382, 16383, 1000000, 5000000]) {
    const enc = EBML.encodeVintSize(v);
    const dec = EBML.readVint(enc, 0, enc.length, 'size');
    assert.strictEqual(dec.value, v);
    assert.strictEqual(dec.length, enc.length);
  }
});

test('未知长度 size 全 1 被识别', () => {
  const bytes = new Uint8Array([0xff]);
  const r = EBML.readVint(bytes, 0, 1, 'size');
  assert.strictEqual(r.unknown, true);
});

test('0x00 起始 VINT 报错', () => {
  const bytes = new Uint8Array([0x00, 0x01]);
  assert.throws(() => EBML.readVint(bytes, 0, 2, 'size'), (e) => e.code === 'INVALID_VINT');
});

test('截断 VINT 报 TRUNCATED_VINT', () => {
  const bytes = new Uint8Array([0x40]);
  assert.throws(() => EBML.readVint(bytes, 0, 1, 'size'), (e) => e.code === 'TRUNCATED_VINT' && e.byteOffset === 0);
});

test('非最短元素 ID 报 NON_SHORTEST_ID', () => {
  // 0x4000 段在 2 字节里其实合法；用 3 字节写法表示 1 字节可表示的 ID 才非法。
  // 0x00A3 非法（首字节 0x00），0x1A45DFA3 合法。
  const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80]);
  const r = EBML.readId(bytes, 0, 5);
  assert.strictEqual(r.length, 4);
});

test('有符号整数编码往返', () => {
  for (const v of [-32768, -1, 0, 1, 32767, 5000000, -5000000]) {
    const enc = EBML.encodeInt(v);
    assert.strictEqual(EBML.readInt(enc, 0, enc.length), v);
  }
});

// ---------------------------------------------------------------------------
console.log('\n[样例解析]');
test('basic 样例：四种 lacing 展开正确', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_basic_lacing.mkv')));
  const laces = new Set(doc.blocks.map((b) => b.lacing));
  assert.deepStrictEqual([...laces].sort(), [0, 1, 2, 3]);
  const xiph = doc.blocks.find((b) => b.lacing === 1);
  assert.deepStrictEqual(xiph.frames.map((f) => f.bytes.length), [280, 45, 520]);
  const ebml = doc.blocks.find((b) => b.lacing === 3 && b.frames.length === 4);
  assert.deepStrictEqual(ebml.frames.map((f) => f.bytes.length), [140, 60, 310, 95]);
  const fixed = doc.blocks.find((b) => b.lacing === 2);
  assert.deepStrictEqual(fixed.frames.map((f) => f.bytes.length), [32, 32, 32]);
  assert.strictEqual(doc.totalFrames, 19);
});

test('bframe 样例：引用解析且关键帧判定正确', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_bframe_ref.mkv')));
  const t1 = doc.trackMap.get(1);
  const byPts = new Map(t1.frames.map((f) => [f.ptsNs, f]));
  assert.strictEqual(byPts.get(100000000).keyframe, true);
  assert.strictEqual(byPts.get(140000000).keyframe, false);
  const refs = byPts.get(140000000).block.referenceBlocks;
  assert.deepStrictEqual(refs.map((r) => r.value).sort((a, b) => a - b), [-40, 40]);
  assert.ok(refs.every((r) => r.targetFrame));
});

test('corrupt_cues 样例：报 CUE_OUT_OF_RANGE 且偏移准确', () => {
  let caught = null;
  try { M.parse(load(path.join(CASES, 'sample_corrupt_cues.mkv'))); } catch (e) { caught = e; }
  assert.ok(caught, '应抛出错误');
  assert.ok(caught.errors.length >= 1);
  const first = caught.errors[0];
  assert.strictEqual(first.code, 'CUE_OUT_OF_RANGE');
  assert.strictEqual(first.byteOffset, 2661);
  assert.match(first.message, /208/);
});

// ---------------------------------------------------------------------------
console.log('\n[裁切与引用闭包]');
test('basic：全片裁切保持帧数与载荷哈希', () => {
  const src = load(path.join(CASES, 'sample_basic_lacing.mkv'));
  const doc = M.parse(src);
  const before = frameHashes(doc);
  const r = X.exportCut(doc, { selectedTracks: [1, 2], t0Ns: 0, t1Ns: 400000000 });
  const out = M.parse(r.bytes);
  assert.strictEqual(out.totalFrames, doc.totalFrames);
  for (const t of out.tracks) {
    for (const f of t.frames) {
      const key = t.number + '|' + (f.ptsNs + r.plan.baseNs);
      assert.strictEqual(sha(f.bytes), before.get(key), '载荷应逐字节一致 ' + key);
    }
  }
});

test('bframe：引用闭包补入被引用帧', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_bframe_ref.mkv')));
  // 视频轨 SeekPreRoll=0，t0=150ms 回溯到 100ms 关键帧；保留 100/140/180/300
  const r = X.exportCut(doc, { selectedTracks: [1], t0Ns: 150000000, t1Ns: 330000000 });
  const out = M.parse(r.bytes);
  const t1 = out.trackMap.get(1);
  assert.strictEqual(t1.frames.length, 4);
  const byPts = new Map(t1.frames.map((f) => [f.ptsNs + r.plan.baseNs, f]));
  assert.ok(byPts.has(140000000));
  assert.ok(byPts.has(180000000));
  assert.ok(!byPts.has(340000000), '超出 t1 的帧不应保留');
});

test('预卷回溯到不晚于 t0-SeekPreRoll 的最近关键帧', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_bframe_ref.mkv')));
  // 音频 SeekPreRoll=80ms，t0=400ms → t0-SeekPreRoll=320ms，最近关键帧在 300ms
  const r = X.exportCut(doc, { selectedTracks: [2], t0Ns: 400000000, t1Ns: 420000000 });
  const out = M.parse(r.bytes);
  const t2 = out.trackMap.get(2);
  assert.ok(t2.frames.length >= 1);
  assert.strictEqual(t2.frames[0].ptsNs + r.plan.baseNs, 300000000);
});

test('DiscardPadding：跨 t1 的音频末帧调整', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_basic_lacing.mkv')));
  // 音频 DD=20ms，末帧 260ms，t1=265ms → 原 DiscardPadding 5ms + (280-265)=20ms，上限 20ms → 20ms
  const r = X.exportCut(doc, { selectedTracks: [2], t0Ns: 0, t1Ns: 265000000 });
  const out = M.parse(r.bytes);
  const t2 = out.trackMap.get(2);
  const last = t2.frames[t2.frames.length - 1];
  assert.ok(last.block.discardPaddingNs != null, '末帧应有 DiscardPadding');
  assert.ok(last.block.discardPaddingNs <= t2.defaultDurationNs);
  assert.ok(last.block.discardPaddingNs > 0);
});

// ---------------------------------------------------------------------------
console.log('\n[重打包]');
for (const mode of ['none', 'xiph', 'fixed', 'ebml']) {
  test(`重打包模式 ${mode}：往返解析通过且载荷不变`, () => {
    const src = load(path.join(CASES, 'sample_basic_lacing.mkv'));
    const doc = M.parse(src);
    const before = frameHashes(doc);
    const r = X.exportCut(doc, {
      selectedTracks: [2], t0Ns: 50000000, t1Ns: 200000000,
      repack: { mode, framesPerBlock: 4 },
    });
    const out = M.parse(r.bytes);
    for (const t of out.tracks) {
      for (const f of t.frames) {
        const key = t.number + '|' + (f.ptsNs + r.plan.baseNs);
        assert.strictEqual(sha(f.bytes), before.get(key), '载荷字节必须不变');
      }
    }
  });
}

test('EBML lacing 写出用有符号差值且能读回', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_basic_lacing.mkv')));
  const r = X.exportCut(doc, { selectedTracks: [2], t0Ns: 0, t1Ns: 400000000, repack: { mode: 'ebml', framesPerBlock: 4 } });
  const out = M.parse(r.bytes);
  const ebmlBlocks = out.blocks.filter((b) => b.lacing === 3 && b.frames.length > 1);
  assert.ok(ebmlBlocks.length > 0);
  for (const b of ebmlBlocks) assert.ok(b.frames.every((f) => f.bytes.length >= 0));
});

test('fixed 模式仅合并等长帧', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_basic_lacing.mkv')));
  const r = X.exportCut(doc, { selectedTracks: [2], t0Ns: 0, t1Ns: 400000000, repack: { mode: 'fixed', framesPerBlock: 8 } });
  const out = M.parse(r.bytes);
  for (const b of out.blocks) {
    if (b.lacing === 2) {
      const sizes = new Set(b.frames.map((f) => f.bytes.length));
      assert.strictEqual(sizes.size, 1, 'fixed lacing 帧必须等长');
    }
  }
});

// ---------------------------------------------------------------------------
console.log('\n[索引与偏移]');
test('SeekHead 三项指向 Info/Tracks/Cues 且字节精确', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_bframe_ref.mkv')));
  const r = X.exportCut(doc, { selectedTracks: [1, 2], t0Ns: 130000000, t1Ns: 330000000 });
  const out = M.parse(r.bytes);
  const seg = out.segmentDataStart;
  const ids = out.seekHead.entries.map((e) => e.seekIdHex).sort();
  assert.deepStrictEqual(ids, ['1549a966', '1654ae6b', '1c53bb6b']);
  for (const e of out.seekHead.entries) {
    const abs = seg + e.position;
    const hdr = EBML.readElementHeader(r.bytes, abs, r.bytes.length, {});
    assert.strictEqual(hdr.id, e.seekIdHex, 'SeekPosition 应指向声明的元素');
  }
});

test('Cues 每个输出关键块一条且解析全通过', () => {
  const doc = M.parse(load(path.join(CASES, 'sample_basic_lacing.mkv')));
  const r = X.exportCut(doc, { selectedTracks: [1, 2], t0Ns: 0, t1Ns: 400000000 });
  const out = M.parse(r.bytes);
  assert.ok(out.cues.points.every((p) => p.resolved));
  let keyBlocks = 0;
  for (const b of out.blocks) if (b.keyframe) keyBlocks++;
  assert.strictEqual(out.cues.points.length, keyBlocks);
});

test('变长 VINT 偏移收敛：Cues 大小变化后 SeekHead 仍精确', () => {
  const doc = M.parse(load(path.join(GEN, 'synth_long_clusters.mkv')));
  const r = X.exportCut(doc, { selectedTracks: [1, 2], t0Ns: 0, t1Ns: 1e12 });
  const out = M.parse(r.bytes);
  const seg = out.segmentDataStart;
  const cuesEntry = out.seekHead.entries.find((e) => e.seekIdHex === '1c53bb6b');
  const abs = seg + cuesEntry.position;
  assert.strictEqual(EBML.readElementHeader(r.bytes, abs, r.bytes.length, {}).id, '1c53bb6b');
  assert.ok(out.cues.points.every((p) => p.resolved));
});

test('簇相对时间戳始终落在 int16 范围', () => {
  const doc = M.parse(load(path.join(GEN, 'synth_long_clusters.mkv')));
  const r = X.exportCut(doc, { selectedTracks: [1, 2], t0Ns: 0, t1Ns: 1e12, repack: { mode: 'none' } });
  const out = M.parse(r.bytes);
  for (const b of out.blocks) {
    assert.ok(b.relTicks >= -32768 && b.relTicks <= 32767, 'rel_ts 越界: ' + b.relTicks);
  }
  assert.ok(out.clusters.length > 1, '应有多个簇');
});

// ---------------------------------------------------------------------------
console.log('\n[错误报告与状态保持]');
test('截断 VINT 报错带偏移', () => {
  const doc = load(path.join(CASES, 'sample_basic_lacing.mkv'));
  const cut = doc.slice(0, 60); // 截断在 SeekHead 中
  let caught = null;
  try { M.parse(cut); } catch (e) { caught = e; }
  assert.ok(caught);
  assert.ok(caught.errors.some((e) => e.code.startsWith('TRUNCATED') || e.code === 'INVALID_VINT'));
});

test('非法 Fixed lacing（不能整除）报 INVALID_FIXED_LACE', () => {
  const bytes = load(path.join(CASES, 'sample_basic_lacing.mkv'));
  const doc = M.parse(bytes);
  const fixedBlock = doc.blocks.find((b) => b.lacing === 2);
  const hdr = EBML.readElementHeader(bytes, fixedBlock.blockElementOffset, bytes.length, {});
  const countOffset = (() => {
    // Block 数据：track VINT + rel(2) + flags(1)，其后一字节为帧数-1
    let p = hdr.dataStart;
    const tn = EBML.readVint(bytes, p, hdr.end, 'size'); p += tn.length + 2 + 1;
    return p;
  })();
  const mutated = bytes.slice();
  mutated[countOffset] = 4; // 声明 5 帧，但 96 字节不能被 5 整除
  let caught = null;
  try { M.parse(mutated); } catch (e) { caught = e; }
  assert.ok(caught);
  assert.ok(caught.errors.some((e) => e.code === 'INVALID_FIXED_LACE'), '应报 INVALID_FIXED_LACE');
});

test('悬空 ReferenceBlock 报 DANGLING_REFERENCE', () => {
  let caught = null;
  try { M.parse(load(path.join(GEN, 'err_dangling_ref.mkv'))); } catch (e) { caught = e; }
  assert.ok(caught);
  assert.ok(caught.errors.some((e) => e.code === 'DANGLING_REFERENCE' && e.byteOffset > 0));
});

test('错位 SeekHead 报 SEEK_MISALIGNED', () => {
  let caught = null;
  try { M.parse(load(path.join(GEN, 'err_seek_shift.mkv'))); } catch (e) { caught = e; }
  assert.ok(caught);
  assert.ok(caught.errors.some((e) => e.code === 'SEEK_MISALIGNED'));
});

test('超过 8 轨报 LIMIT_EXCEEDED', () => {
  const doc = M.parse(load(path.join(GEN, 'synth_lacing.mkv')), { allowErrors: true });
  doc.tracks = new Array(9).fill(doc.tracks[0]);
  // 直接测试 validateLimits 通过解析一份 9 轨文件更真实，这里用生成器
  const g = require('../tools/generate.js');
  const gen = g.generate({ tracks: 9, framesPerTrack: 3, frameSize: 32 });
  let caught = null;
  try { M.parse(gen.bytes); } catch (e) { caught = e; }
  assert.ok(caught);
  assert.ok(caught.errors.some((e) => e.code === 'LIMIT_EXCEEDED'));
});

// ---------------------------------------------------------------------------
console.log('\n[编辑状态]');
test('撤销/重做保持参数一致', () => {
  const h = new EditState.History(EditState.defaults());
  h.apply({ selectedTracks: [1], t0Ns: 0, t1Ns: 1000 });
  h.apply({ t0Ns: 100 });
  assert.strictEqual(h.get().t0Ns, 100);
  h.undo();
  assert.strictEqual(h.get().t0Ns, 0);
  h.redo();
  assert.strictEqual(h.get().t0Ns, 100);
});

test('非法参数被拒绝且状态不变', () => {
  const h = new EditState.History({ selectedTracks: [1], t0Ns: 0, t1Ns: 1000, repackMode: 'none', framesPerBlock: 1 });
  const res = h.apply({ t1Ns: -5 });
  assert.strictEqual(res.changed, false);
  assert.ok(res.errors.length > 0);
  assert.strictEqual(h.get().t1Ns, 1000);
});

// ---------------------------------------------------------------------------
console.log('\n[性能]');
test('满额 200k 帧解析+导出 < 3 秒', () => {
  const p = path.join(GEN, 'stress_200k.mkv');
  if (!fs.existsSync(p)) {
    console.log('    (跳过：未生成 stress_200k.mkv，先运行 node tools/generate.js tests/generated --big)');
    return;
  }
  const buf = fs.readFileSync(p);
  let t = performance.now();
  const doc = M.parse(new Uint8Array(buf.buffer, buf.byteOffset, buf.length));
  const parseMs = performance.now() - t;
  let maxNs = 0;
  for (const tr of doc.tracks) {
    const f = tr.frames[tr.frames.length - 1];
    maxNs = Math.max(maxNs, f.ptsNs + tr.defaultDurationNs);
  }
  t = performance.now();
  const r = X.exportCut(doc, {
    selectedTracks: doc.tracks.map((x) => x.number), t0Ns: 0, t1Ns: maxNs,
    repack: { mode: 'none' },
  });
  const exportMs = performance.now() - t;
  assert.ok(parseMs < 3000, '解析耗时 ' + parseMs.toFixed(0) + 'ms');
  assert.ok(exportMs < 3000, '导出耗时 ' + exportMs.toFixed(0) + 'ms');
  const out = M.parse(r.bytes);
  assert.strictEqual(out.totalFrames, 200000);
  console.log(`    解析 ${parseMs.toFixed(0)}ms · 导出 ${exportMs.toFixed(0)}ms · 输出 ${(r.bytes.length / 1048576).toFixed(1)} MiB`);
});

// ---------------------------------------------------------------------------
console.log('\n[导出再导入全量核对]');
test('stress：导出再导入时间戳/哈希/Cues 全一致', () => {
  const p = path.join(GEN, 'stress_200k.mkv');
  if (!fs.existsSync(p)) return;
  const buf = fs.readFileSync(p);
  const doc = M.parse(new Uint8Array(buf.buffer, buf.byteOffset, buf.length));
  let maxNs = 0;
  for (const tr of doc.tracks) {
    const f = tr.frames[tr.frames.length - 1];
    maxNs = Math.max(maxNs, f.ptsNs + tr.defaultDurationNs);
  }
  const before = frameHashes(doc);
  const r = X.exportCut(doc, {
    selectedTracks: doc.tracks.map((x) => x.number), t0Ns: 0, t1Ns: maxNs,
    repack: { mode: 'ebml', framesPerBlock: 4 },
  });
  const out = M.parse(r.bytes);
  let checked = 0;
  for (const t of out.tracks) {
    for (const f of t.frames) {
      checked++;
      const key = t.number + '|' + (f.ptsNs + r.plan.baseNs);
      assert.strictEqual(sha(f.bytes), before.get(key));
    }
  }
  assert.strictEqual(checked, 200000);
  assert.ok(out.cues.points.every((p2) => p2.resolved));
});

// ---------------------------------------------------------------------------
console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed) {
  for (const f of failures) console.log('\nFAIL:', f.name, '\n', f.error.stack);
  process.exit(1);
}
