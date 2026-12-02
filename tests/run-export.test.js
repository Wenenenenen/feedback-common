'use strict';
const assert = require('assert');
const L = require('./lib');
const {
  AVC, buildSps, buildPps, buildSlice, buildAud, buildStream, buildModel,
} = L;

function test(name, fn) {
  try {
    fn();
    console.log('  ok   ' + name);
  } catch (e) {
    console.log('  FAIL ' + name + ' :: ' + e.message);
    if (e.stack) console.log(e.stack.split('\n').slice(1, 4).join('\n'));
    process.exitCode = 1;
  }
}

/** Two streams that both use ids 0/0 but differ in SPS/PPS semantics. */
function twoConflictingStreams() {
  // Stream A: 4:2:0 / log2 frame 0 / poc lsb 6 bits, id 0.
  const spsA = buildSps({ id: 0, log2MaxPocLsbMinus4: 2, maxRefFrames: 2 });
  const ppsA = buildPps({ id: 0, spsId: 0 });
  const nalsA = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 0, dataBytes: 6 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2, dataBytes: 8 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 4, dataBytes: 10 }),
  ];
  // Stream B: different SPS semantics (different level) and PPS semantics (different deblock flag).
  const spsB = buildSps({ id: 0, level: 41, log2MaxPocLsbMinus4: 2, maxRefFrames: 4 });
  const ppsB = buildPps({ id: 0, spsId: 0, deblock: 0, constrainedIntra: 1 });
  const nalsB = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 0, dataBytes: 12 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2, dataBytes: 14 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 4, dataBytes: 16 }),
  ];
  // PPS in stream B has deblocking_filter_control_present_flag = 0, so slice headers
  // must not carry the deblocking fields; regenerate slices for B accordingly.
  const nalsB2 = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 0, dataBytes: 12, noDeblockFields: true }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2, dataBytes: 14, noDeblockFields: true }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 4, dataBytes: 16, noDeblockFields: true }),
  ];
  void nalsB;
  return {
    streamA: buildStream({ sps: [spsA], pps: [ppsA], nals: nalsA }),
    streamB: buildStream({ sps: [spsB], pps: [ppsB], nals: nalsB2 }),
    spsA, spsB, ppsA, ppsB,
  };
}

console.log('\n[conflict resolution & export]');

test('colliding SPS/PPS ids are remapped and slices updated', () => {
  const { streamA, streamB } = twoConflictingStreams();
  const stA = buildModel(streamA, 'A');
  const stB = buildModel(streamB, 'B');
  const r = AVC.Exporter.exportStream(
    [stA, stB],
    [{ streamIndex: 0, startAu: 0, endAu: 2 }, { streamIndex: 1, startAu: 0, endAu: 2 }],
    { format: 'annexb', autoPrune: false }
  );
  assert.strictEqual(r.ok, true, JSON.stringify(r.plan && r.plan.errors));
  assert.deepStrictEqual(r.audit.sps_remap.map((x) => [x.old_id, x.new_id]), [[0, 0], [0, 1]]);
  assert.deepStrictEqual(r.audit.pps_remap.map((x) => [x.old_id, x.new_id, x.new_sps_id]), [[0, 0, 0], [0, 1, 1]]);
  const out = AVC.Exporter.concat(r.chunks);
  const v = AVC.Verify.check(out, 'annexb', r.audit);
  assert.strictEqual(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
  const outStream = v.stream;
  const secondIdr = outStream.aus.filter((a) => a.isIdr)[1];
  assert.strictEqual(secondIdr.firstSliceHeader.pic_parameter_set_id, 1);
  assert.strictEqual(secondIdr.firstSliceHeader.pps.seq_parameter_set_id, 1);
});

test('identical SPS/PPS from different streams reuse one id', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const mk = (n) => buildStream({
    sps: [sps],
    pps: [pps],
    nals: [
      buildSlice({ idr: true, refIdc: 3, sliceType: 7, dataBytes: n }),
      buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2, dataBytes: n }),
    ],
  });
  const stA = buildModel(mk(6), 'A');
  const stB = buildModel(mk(9), 'B');
  const r = AVC.Exporter.exportStream([stA, stB], [
    { streamIndex: 0, startAu: 0, endAu: 1 },
    { streamIndex: 1, startAu: 0, endAu: 1 },
  ], { format: 'annexb', autoPrune: false });
  assert.strictEqual(r.ok, true);
  // Both streams are listed in the audit (each maps onto the shared id).
  assert.strictEqual(r.audit.sps_remap.length, 2);
  assert.deepStrictEqual(r.audit.sps_remap.map((x) => [x.old_id, x.new_id]), [[0, 0], [0, 0]]);
  assert.strictEqual(r.audit.pps_remap.length, 2);
  assert.deepStrictEqual(r.audit.pps_remap.map((x) => [x.old_id, x.new_id, x.new_sps_id]), [[0, 0, 0], [0, 0, 0]]);
  const out = AVC.Exporter.concat(r.chunks);
  const v = AVC.Verify.check(out, 'annexb', r.audit);
  assert.strictEqual(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
});

test('adjacent IDRs with equal idr_pic_id are rewritten', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  // Distinct IDR AUs need a differing boundary field: use frame_num (AU rule 7.4.1.2.4).
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, idrPicId: 0, dataBytes: 6 }),
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 1, idrPicId: 0, dataBytes: 7 }),
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 2, idrPicId: 0, dataBytes: 8 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'idrs');
  const r = AVC.Exporter.exportStream([st], [{ streamIndex: 0, startAu: 0, endAu: 2 }], { format: 'annexb', autoPrune: false });
  assert.strictEqual(r.ok, true);
  // Only the second IDR collides with the (rewritten) previous output id; the
  // third already differs from the new previous id, so it needs no rewrite.
  assert.strictEqual(r.audit.rewritten_idrs.length, 1);
  assert.deepStrictEqual(r.audit.rewritten_idrs.map((x) => [x.old_idr_pic_id, x.new_idr_pic_id]), [[0, 1]]);
  const out = AVC.Exporter.concat(r.chunks);
  const v = AVC.Verify.check(out, 'annexb', r.audit);
  assert.strictEqual(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
  assert.deepStrictEqual(v.stream.aus.map((a) => a.idr_pic_id), [0, 1, 0]);
});

test('adjacent IDRs separated by a non-IDR are not rewritten', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, idrPicId: 0 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2 }),
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 0, idrPicId: 0 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'sep');
  const r = AVC.Exporter.exportStream([st], [{ streamIndex: 0, startAu: 0, endAu: 2 }], { format: 'annexb', autoPrune: false });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.audit.rewritten_idrs.length, 0);
});

test('CABAC rewrite keeps slice_data bytes and realigns with 1s', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0, entropy: 1 });
  const pps2 = buildPps({ id: 1, spsId: 0, entropy: 1 });
  // Force a pps id change 0 -> 1 so the header width changes (1 -> 3 bits).
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, ppsId: 0, entropy: 1, dataBytes: 20 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2, ppsId: 0, entropy: 1, dataBytes: 24 }),
  ];
  const bytes = buildStream({ sps: [sps], pps: [pps, pps2], nals });
  const st = buildModel(bytes, 'cab');
  const nal = st.aus[0].vclNals[0];
  const oldHeaderEnd = nal.sliceHeader.headerEndBit;
  const oldDataStart = Math.ceil(oldHeaderEnd / 8);
  const out = AVC.Exporter.rewriteSliceNal(nal, 1, null);
  assert.strictEqual(out.changed, true);
  const newRbsp = AVC.Bitstream.unescape(out.ebsp);
  const delta = AVC.Exporter.ueBits(1) - AVC.Exporter.ueBits(0);
  const newHeaderEnd = oldHeaderEnd + delta;
  const pad = (8 - (newHeaderEnd % 8)) % 8;
  // Alignment bits must be 1 until the byte boundary.
  for (let i = newHeaderEnd; i < newHeaderEnd + pad; i++) {
    assert.strictEqual((newRbsp[i >>> 3] >>> (7 - (i & 7))) & 1, 1, 'alignment bit');
  }
  const newDataStart = (newHeaderEnd + pad) / 8;
  const oldData = nal.rbsp.subarray(oldDataStart);
  const newData = newRbsp.subarray(newDataStart);
  assert.strictEqual(oldData.length, newData.length);
  for (let i = 0; i < oldData.length; i++) assert.strictEqual(newData[i], oldData[i], 'slice_data byte ' + i);
});

test('CAVLC rewrite shifts slice_data bit-exactly', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0, entropy: 0 });
  const pps2 = buildPps({ id: 3, spsId: 0, entropy: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, ppsId: 0, dataBytes: 11 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2, ppsId: 0, dataBytes: 13 }),
  ];
  const bytes = buildStream({ sps: [sps], pps: [pps, pps2], nals });
  const st = buildModel(bytes, 'cav');
  const nal = st.aus[0].vclNals[0];
  const oldHeaderEnd = nal.sliceHeader.headerEndBit;
  const out = AVC.Exporter.rewriteSliceNal(nal, 3, null);
  const newRbsp = AVC.Bitstream.unescape(out.ebsp);
  const delta = AVC.Exporter.ueBits(3) - AVC.Exporter.ueBits(0);
  const newHeaderEnd = oldHeaderEnd + delta;
  const oldBits = bitString(nal.rbsp);
  const newBits = bitString(newRbsp);
  assert.strictEqual(newBits.slice(newHeaderEnd, newHeaderEnd + (oldBits.length - oldHeaderEnd)),
    oldBits.slice(oldHeaderEnd));
  // Stop bit moved by exactly delta.
  const oldStop = oldBits.lastIndexOf('1');
  const newStop = newBits.lastIndexOf('1');
  assert.strictEqual(newStop, oldStop + delta);
});

function bitString(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(2).padStart(8, '0');
  return s;
}

test('AVCC export writes a valid config record and parses back', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildAud(),
    buildSlice({ idr: true, refIdc: 3, sliceType: 7 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'av');
  const r = AVC.Exporter.exportStream([st], [{ streamIndex: 0, startAu: 0, endAu: 1 }], { format: 'avcc', autoPrune: false });
  assert.strictEqual(r.ok, true);
  const out = AVC.Exporter.concat(r.chunks);
  assert.deepStrictEqual([...out.slice(0, 4)], [0x41, 0x56, 0x43, 0x43]);
  const d = AVC.Demux.parseAVCC(out, 'out');
  assert.strictEqual(d.lengthSize, 4);
  assert.strictEqual(d.cfg.lengthSize, 4);
  const v = AVC.Verify.check(out, 'avcc', r.audit);
  assert.strictEqual(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
  // Parameter sets live only in avcC, not in the body.
  const bodyTypes = d.nals.filter((n) => !n.fromConfig).map((n) => n.type);
  assert(!bodyTypes.includes(7) && !bodyTypes.includes(8), 'body should not repeat SPS/PPS');
});

test('audit JSON matches the convention schema', () => {
  const { streamA, streamB } = twoConflictingStreams();
  const stA = buildModel(streamA, 'A');
  const stB = buildModel(streamB, 'B');
  const r = AVC.Exporter.exportStream([stA, stB], [
    { streamIndex: 0, startAu: 0, endAu: 2 },
    { streamIndex: 1, startAu: 0, endAu: 2 },
  ], { format: 'avcc', autoPrune: true });
  assert.strictEqual(r.ok, true);
  const a = r.audit;
  assert.strictEqual(a.format, 'avcc');
  assert(Array.isArray(a.sps_remap) && a.sps_remap.length);
  assert('stream' in a.sps_remap[0] && 'old_id' in a.sps_remap[0] && 'new_id' in a.sps_remap[0]);
  assert('new_sps_id' in a.pps_remap[0]);
  assert(Array.isArray(a.rewritten_idrs));
  assert(Array.isArray(a.pruned_aus));
  const au = a.output_aus[0];
  for (const k of ['index', 'is_idr', 'slice_count', 'pps_id', 'frame_num', 'idr_pic_id', 'poc']) {
    assert(k in au, 'missing audit field ' + k);
  }
});

test('pruned AUs are recorded with clip index, source AU and reason', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildAud(),
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 0 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 8 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 12 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'pr');
  assert.strictEqual(st.aus.length, 3, 'fixture AU count: ' + st.aus.map((a) => a.index + ':' + a.poc).join(','));
  const r = AVC.Exporter.exportStream([st], [{ streamIndex: 0, startAu: 0, endAu: 2 }], { format: 'annexb', autoPrune: true });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.audit.pruned_aus.length, 1);
  const p = r.audit.pruned_aus[0];
  assert.strictEqual(p.clip_index, 0);
  assert.strictEqual(p.source_au, 2);
  assert.strictEqual(p.reason, 'dangling_b');
});

test('missing parameter set is rejected with stream/NAL/offset details', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const slice = buildSlice({ idr: true, refIdc: 3, sliceType: 7 });
  // Build a stream with SPS but no PPS.
  const bytes = buildStream({ sps: [sps], pps: [], nals: [slice] });
  assert.throws(
    () => buildModel(bytes, 'nopps'),
    (e) => e.code === 'MISSING_PPS' && e.details && e.details.stream === 'nopps' &&
      typeof e.details.nalIndex === 'number' && typeof e.details.byteOffset === 'number'
  );
});

test('truncated slice header is rejected with a byte offset', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const slice = buildSlice({ idr: true, refIdc: 3, sliceType: 7, dataBytes: 0 });
  const full = L.annexB([sps, pps, slice]);
  // Chop the last two bytes of the slice NAL.
  const cut = full.slice(0, full.length - 2);
  assert.throws(
    () => buildModel(cut, 'cut'),
    (e) => e.details && e.details.byteOffset !== undefined && e.details.stream === 'cut'
  );
});

module.exports = { twoConflictingStreams };
