'use strict';
const assert = require('assert');
const L = require('./lib');
const { AVC, buildSps, buildPps, buildSlice, buildAud, buildSeiRecovery, buildStream, buildModel } = L;

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log('  ok   ' + name);
  } catch (e) {
    results.push({ name, ok: false, error: e });
    console.log('  FAIL ' + name + ' :: ' + e.message);
  }
}


// ---------------------------------------------------------------------------
console.log('\n[EPB / bitstream]');

test('unescape removes 0x03 after 00 00', () => {
  const { B } = L;
  const esc = new Uint8Array([0x00, 0x00, 0x03, 0x01, 0x00, 0x00, 0x03, 0x00, 0x07]);
  const un = B.unescape(esc);
  assert.deepStrictEqual([...un], [0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x07]);
});

test('escape re-inserts EPB and round-trips', () => {
  const { B } = L;
  const rbsp = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x02, 0x00, 0x00, 0x03, 0x7f]);
  const esc = B.escape(rbsp);
  assert.deepStrictEqual([...B.unescape(esc)], [...rbsp]);
  assert(!hasUnescapedStartCode(esc));
});

function hasUnescapedStartCode(bytes) {
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] <= 2) return true;
  }
  return false;
}

test('exp-Golomb round-trips across magnitudes', () => {
  const { B } = L;
  const values = [0, 1, 2, 3, 4, 7, 8, 15, 16, 31, 32, 127, 255, 256, 1023, 4095];
  for (const v of values) {
    const w = new B.BitWriter();
    w.writeUE(v);
    w.byteAlignZero();
    const bytes = w.finish();
    const r = new B.BitReader(new Uint8Array([...bytes, 0, 0, 0, 0]));
    assert.strictEqual(r.readUE(), v, 'UE ' + v);
    const w2 = new B.BitWriter();
    w2.writeSE(v);
    w2.byteAlignZero();
    const r2 = new B.BitReader(new Uint8Array([...w2.finish(), 0, 0, 0, 0]));
    assert.strictEqual(r2.readSE(), v === 0 ? 0 : v, 'SE ' + v);
  }
});

test('readBits matches bit-by-bit reference', () => {
  const { B } = L;
  const bytes = new Uint8Array(64);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 73 + 19) & 0xff;
  const r = new B.BitReader(bytes);
  const ref = new B.BitReader(bytes);
  const widths = [1, 3, 5, 8, 13, 16, 20, 24, 31, 32, 7, 2];
  for (const w of widths) {
    let expected = 0;
    for (let i = 0; i < w; i++) expected = expected * 2 + ref.readBit();
    assert.strictEqual(r.readBits(w), expected, 'width ' + w);
  }
});

test('stopBitIndex finds last 1 bit', () => {
  const { B } = L;
  assert.strictEqual(B.stopBitIndex(new Uint8Array([0x80])), 0);
  assert.strictEqual(B.stopBitIndex(new Uint8Array([0x02])), 6);
  assert.strictEqual(B.stopBitIndex(new Uint8Array([0xff, 0x00])), 0);
  assert.strictEqual(B.stopBitIndex(new Uint8Array([0x00, 0x00])), -1);
});

// ---------------------------------------------------------------------------
console.log('\n[demux]');

test('Annex B NAL splitting handles 3- and 4-byte start codes', () => {
  const { B } = L;
  const parts = [];
  parts.push(new Uint8Array([0, 0, 1, 0x09, 0x10]));
  parts.push(new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0x00]));
  parts.push(new Uint8Array([0, 0, 0, 0, 0, 1, 0x68, 0xce]));
  const bytes = AVC.Exporter.concat(parts);
  const d = AVC.Demux.parseAnnexB(bytes, 'x');
  assert.strictEqual(d.nals.length, 3);
  assert.strictEqual(d.nals[0].type, 9);
  assert.strictEqual(d.nals[1].type, 7);
  assert.strictEqual(d.nals[2].type, 8);
  assert.strictEqual(d.nals[2].payloadStart, 18);
});

test('Annex B rejects input without start codes and reports offset', () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
  assert.throws(
    () => AVC.Demux.parseAnnexB(bytes, 'bad'),
    (e) => e.code === 'NO_START_CODE' && e.details.byteOffset === 0
  );
});

test('AVCC container parses avcC and length-prefixed NALs (1/2/4 byte)', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const slice = buildSlice({ idr: true, refIdc: 3, sliceType: 7 });
  for (const ls of [1, 2, 4]) {
    const bytes = L.avcc([sps], [pps], [slice], ls);
    const d = AVC.Demux.parseAVCC(bytes, 'x' + ls);
    assert.strictEqual(d.lengthSize, ls);
    assert.strictEqual(d.nals.length, 3, 'lengthSize ' + ls);
    assert.strictEqual(d.nals[0].type, 7);
    assert.strictEqual(d.nals[2].type, 5);
  }
});

test('AVCC rejects bad magic and short files', () => {
  assert.throws(() => AVC.Demux.parseAVCC(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 'b'), (e) => e.code === 'AVCC_MAGIC');
  assert.throws(() => AVC.Demux.parseAVCC(new Uint8Array([0x41, 0x56]), 'b'), (e) => e.code === 'AVCC_SHORT');
});

test('AVCC rejects a NAL length overrunning the file', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const slice = buildSlice({ idr: true, refIdc: 3, sliceType: 7 });
  const good = L.avcc([sps], [pps], [slice], 4);
  const cfgLen = (good[4] << 24) | (good[5] << 16) | (good[6] << 8) | good[7];
  const bad = good.slice(0, 8 + cfgLen + 4);
  bad[8 + cfgLen] = 0x00;
  bad[8 + cfgLen + 1] = 0x7f;
  bad[8 + cfgLen + 2] = 0xff;
  bad[8 + cfgLen + 3] = 0xff;
  assert.throws(() => AVC.Demux.parseAVCC(bad, 'b'), (e) => e.code === 'AVCC_NAL_OVERRUN');
});

// ---------------------------------------------------------------------------
console.log('\n[slicing / AU model]');

test('multi-slice AU grouping', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const s1 = buildSlice({ idr: true, refIdc: 3, sliceType: 7, firstMb: 0 });
  const s2 = buildSlice({ idr: true, refIdc: 3, sliceType: 7, firstMb: 1 });
  const s3 = buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2, firstMb: 0 });
  const s4 = buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2, firstMb: 1 });
  const bytes = buildStream({ sps: [sps], pps: [pps], nals: [s1, s2, s3, s4] });
  const st = buildModel(bytes, 'ms');
  assert.strictEqual(st.aus.length, 2);
  assert.strictEqual(st.aus[0].sliceCount, 2);
  assert.strictEqual(st.aus[1].sliceCount, 2);
});

test('AU boundary splits on differing idr_pic_id / poc_lsb / ref_idc', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, idrPicId: 0 }),
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, idrPicId: 1 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 4 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 8 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 8 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 12 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'b');
  assert.strictEqual(st.aus.length, 6);
});

test('AUD starts a new AU after VCL', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7 }),
    buildAud(),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 2 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'a');
  assert.strictEqual(st.aus.length, 2);
  assert.strictEqual(st.aus[1].hasAud, true);
  assert.strictEqual(st.aus[1].sliceCount, 1);
});

test('POC type 0 wraps at MaxPicOrderCntLsb', () => {
  const sps = buildSps({ id: 0, pocType: 0, log2MaxPocLsbMinus4: 0 }); // maxLsb 16
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, pocLsb: 0, pocLsbBits: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 8, pocLsbBits: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 14, pocLsbBits: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 3, pocLsb: 2, pocLsbBits: 4 }), // wrapped
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'p');
  assert.deepStrictEqual(st.aus.map((a) => a.poc), [0, 8, 14, 18]);
});

test('POC type 0 uses only reference pictures for the wrap reference', () => {
  const sps = buildSps({ id: 0, pocType: 0, log2MaxPocLsbMinus4: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, pocLsb: 0, pocLsbBits: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 4, pocLsbBits: 4 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 14, pocLsbBits: 4 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 2, pocLsbBits: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 6, pocLsbBits: 4 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'p2');
  // prevPocLsb stays at the last *reference* picture (4), so lsb 14 and 2 are
  // both inside the same half range around 4: 14 -> -2? No: 14 - 4 = 10 > 8, so
  // it wraps down, and 2 stays in the same epoch (distance 2).
  assert.deepStrictEqual(st.aus.map((a) => a.poc), [0, 4, -2, 2, 6]);
});

test('POC type 2 handles frame_num wrap', () => {
  const sps = buildSps({ id: 0, pocType: 2, log2MaxFrameNumMinus4: 0 }); // maxFrameNum 16
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocType: 2 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 15, pocLsb: 0, pocType: 2 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 0, pocLsb: 0, pocType: 2 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'p3');
  const pocs = st.aus.map((a) => a.poc);
  assert.strictEqual(pocs[0], 0);
  assert.strictEqual(pocs[1], 30);
  assert.strictEqual(pocs[2], 32);
});

test('display order is POC-sorted', () => {
  const sps = buildSps({ id: 0, pocType: 0, log2MaxPocLsbMinus4: 2 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, pocLsb: 0 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 6 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 2 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 8 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'd');
  const display = st.aus.filter((a) => a.isVcl).slice().sort((a, b) => a.displayOrder - b.displayOrder).map((a) => a.poc);
  assert.deepStrictEqual(display, [0, 2, 4, 6, 8]);
});

module.exports = { results };
