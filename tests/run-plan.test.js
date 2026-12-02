'use strict';
const assert = require('assert');
const L = require('./lib');
const {
  AVC, buildSps, buildPps, buildSlice, buildAud, buildSeiRecovery,
  buildStream, buildModel, buildModelAvcc,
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

/** A small Open-GOP style stream: IDR + B/P picture pattern with RASL leading pics. */
function openGopStream(opts) {
  const o = Object.assign({ idrPicId: 0, spsId: 0, ppsId: 0, marker: 0 }, opts);
  const sps = buildSps({ id: o.spsId });
  const pps = buildPps({ id: o.ppsId, spsId: o.spsId });
  const nals = [
    buildAud(),
    buildSeiRecovery({ recoveryFrameCnt: 0 }),
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 0, idrPicId: o.idrPicId, dataBytes: 6 + o.marker }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 8, dataBytes: 5 + o.marker }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 4, dataBytes: 4 + o.marker }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 12, dataBytes: 4 + o.marker }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 16, dataBytes: 5 + o.marker }),
  ];
  return { sps, pps, nals, bytes: buildStream({ sps: [sps], pps: [pps], nals }) };
}

function nonIdrEntryStream() {
  // Starts with a P frame (no IDR before it) and a RASL B before it in display order.
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 0, pocLsb: 8 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 0, pocLsb: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 12 }),
  ];
  return { bytes: buildStream({ sps: [sps], pps: [pps], nals }) };
}

console.log('\n[plan / validation]');

test('entry must be IDR or recovery-point I AU', () => {
  const s = nonIdrEntryStream();
  const st = buildModel(s.bytes, 'noentry');
  const r = AVC.Exporter.plan([st], [{ streamIndex: 0, startAu: 0, endAu: 2 }], { autoPrune: true });
  assert.strictEqual(r.ok, false);
  assert(r.errors.some((e) => e.code === 'ENTRY_INVALID'), 'expected ENTRY_INVALID');
});

test('non-reference IDs reject entry, IDR entry accepted', () => {
  const g = openGopStream();
  const st = buildModel(g.bytes, 'g');
  const bad = AVC.Exporter.plan([st], [{ streamIndex: 0, startAu: 1, endAu: 4 }], { autoPrune: false });
  assert.strictEqual(bad.ok, false);
  assert(bad.errors.some((e) => e.code === 'ENTRY_INVALID'));
  const good = AVC.Exporter.plan([st], [{ streamIndex: 0, startAu: 0, endAu: 4 }], { autoPrune: false });
  assert.strictEqual(good.ok, true, JSON.stringify(good.errors));
});

test('RASL leading B before entry POC is pruned when enabled, rejected otherwise', () => {
  // Entry at a recovery-point I picture whose POC is above a B picture placed
  // after it in decode order but before it in display order.
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildAud(),
    buildSlice({ refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 16, dataBytes: 6 }),
    buildSlice({ refIdc: 3, sliceType: 7, frameNum: 1, pocLsb: 2, dataBytes: 6 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 6, dataBytes: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 2, pocLsb: 20, dataBytes: 5 }),
  ];
  // Make the first AU a Recovery Point I (no IDR) so it is a legal entry.
  const bytes = buildStream({ sps: [sps], pps: [pps], nals });
  // Insert a recovery point SEI by rebuilding with SEI in front.
  const withSei = buildStream({
    sps: [sps],
    pps: [pps],
    nals: [buildAud(), buildSeiRecovery(), ...nals],
  });
  void bytes;
  const st = buildModel(withSei, 'rasl');
  assert.strictEqual(st.aus[0].isIdr, false);
  assert.strictEqual(st.aus[0].hasRecoveryPoint, true);
  const entryPoc = st.aus[0].poc;
  const raslAu = st.aus.find((a) => !a.anyRef && a.poc < entryPoc);
  assert(raslAu, 'fixture should contain a RASL picture');

  const rejected = AVC.Exporter.plan([st], [{ streamIndex: 0, startAu: 0, endAu: st.aus.length - 1 }], { autoPrune: false });
  assert.strictEqual(rejected.ok, false);
  assert(rejected.conflicts.some((c) => c.code === 'RASL_LEADING'));

  const accepted = AVC.Exporter.plan([st], [{ streamIndex: 0, startAu: 0, endAu: st.aus.length - 1 }], { autoPrune: true });
  assert.strictEqual(accepted.ok, true, JSON.stringify(accepted.errors));
  assert(accepted.pruned.some((p) => p.source_au === raslAu.index));
});

test('dangling trailing B pictures are pruned or rejected', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildAud(),
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 0, dataBytes: 6 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 8, dataBytes: 5 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 12, dataBytes: 4 }),
    buildSlice({ refIdc: 0, sliceType: 6, frameNum: 2, pocLsb: 16, dataBytes: 4 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'dang');
  const rejected = AVC.Exporter.plan([st], [{ streamIndex: 0, startAu: 0, endAu: 3 }], { autoPrune: false });
  assert.strictEqual(rejected.ok, false);
  assert(rejected.conflicts.every((c) => c.code === 'DANGLING_B'));
  assert.strictEqual(rejected.conflicts.length, 2);
  const accepted = AVC.Exporter.plan([st], [{ streamIndex: 0, startAu: 0, endAu: 3 }], { autoPrune: true });
  assert.strictEqual(accepted.ok, true);
  assert.strictEqual(accepted.pruned.length, 2);
  assert.strictEqual(accepted.pruned[0].reason, 'dangling_b');
});

test('reference chain break is rejected with AU and frame_num', () => {
  const sps = buildSps({ id: 0 });
  const pps = buildPps({ id: 0 });
  const nals = [
    buildSlice({ idr: true, refIdc: 3, sliceType: 7, frameNum: 0, pocLsb: 0 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 1, pocLsb: 4 }),
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 3, pocLsb: 8 }), // gap: 3, expected 2
    buildSlice({ refIdc: 2, sliceType: 5, frameNum: 4, pocLsb: 12 }),
  ];
  const st = buildModel(buildStream({ sps: [sps], pps: [pps], nals }), 'gap');
  const r = AVC.Exporter.plan([st], [{ streamIndex: 0, startAu: 0, endAu: 3 }], { autoPrune: true });
  assert.strictEqual(r.ok, false);
  const err = r.errors.find((e) => e.code === 'REF_CHAIN_BREAK');
  assert(err, 'expected REF_CHAIN_BREAK');
  assert.strictEqual(err.au, 2);
  assert.strictEqual(err.frame_num, 3);
  assert.strictEqual(err.expectedFrameNum, 2);
});

module.exports = { openGopStream };
