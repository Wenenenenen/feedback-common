'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const L = require('./lib');
const { AVC, buildModel } = L;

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

const SAMPLE_DIR = process.env.AVC_SAMPLES || path.join(__dirname, '..', 'samples');
const ZIP = path.join(SAMPLE_DIR, 'avc-slice-cases.zip');
const WORK = fs.mkdtempSync('/tmp/avc-splice-test-');
let haveSamples = false;
let files = [];

if (fs.existsSync(ZIP)) {
  execSync('unzip -o -q ' + JSON.stringify(ZIP) + ' -d ' + JSON.stringify(WORK));
  files = fs.readdirSync(WORK).filter((f) => /\.(h264|264|avcc)$/i.test(f));
  haveSamples = files.length > 0;
}

function readSample(name) {
  const p = path.join(WORK, name);
  return new Uint8Array(fs.readFileSync(p));
}

console.log('\n[samples] (' + (haveSamples ? files.length + ' files' : 'archive missing') + ')');

if (haveSamples) {
  test('all sample streams parse and Group into AUs', () => {
    if (!files.length) throw new Error('no sample files');
    for (const f of files) {
      const bytes = readSample(f);
      const fmt = AVC.Demux.detectFormat(f, bytes);
      const d = fmt === 'avcc' ? AVC.Demux.parseAVCC(bytes, f) : AVC.Demux.parseAnnexB(bytes, f);
      const st = fmt === 'avcc' ? L.buildModelAvcc(bytes, f) : buildModel(bytes, f);
      assert(d.nals.length > 0, f + ' NALs');
      assert(st.aus.length > 0, f + ' AUs');
      // Every VCL AU has a POC and a valid slice header.
      for (const au of st.aus) {
        if (!au.isVcl) continue;
        assert(au.poc !== null, f + ' AU ' + au.index + ' POC');
        assert(au.firstSliceHeader, f + ' AU ' + au.index + ' header');
      }
    }
  });

  test('sample multi-slice CABAC clip has 4 slices per AU', () => {
    const st = buildModel(readSample('clip_cabac_multislice.h264'), 'cabac');
    assert.strictEqual(st.aus[0].sliceCount, 4);
    assert.strictEqual(st.aus[0].firstSliceHeader.entropy_coding_mode_flag, 1);
  });

  test('sample CAVLC baseline clip is 2 slices per AU with POC 0..14', () => {
    const st = buildModel(readSample('clip_cavlc_baseline.h264'), 'baseline');
    assert.strictEqual(st.aus.length, 17);
    assert.deepStrictEqual(st.aus.slice(0, 8).map((a) => a.poc), [0, 2, 4, 6, 8, 10, 12, 14]);
  });

  test('AVCC sample matches its Annex B sibling in AU structure', () => {
    const avccBytes = readSample('clip_cavlc_avcc.avcc');
    const annexBytes = readSample('clip_cavlc_baseline.h264');
    const stA = L.buildModelAvcc(avccBytes, 'avcc-sample');
    const stB = buildModel(annexBytes, 'annex-sample');
    assert.strictEqual(stA.aus.length, stB.aus.length);
    for (let i = 0; i < stA.aus.length; i++) {
      assert.strictEqual(stA.aus[i].poc, stB.aus[i].poc, 'AU ' + i + ' POC');
      assert.strictEqual(stA.aus[i].frame_num, stB.aus[i].frame_num, 'AU ' + i + ' frame_num');
      assert.strictEqual(stA.aus[i].sliceCount, stB.aus[i].sliceCount, 'AU ' + i + ' slices');
    }
  });

  test('all_idr sample has three IDR AUs', () => {
    const st = buildModel(readSample('clip_all_idr.h264'), 'idrs');
    assert.strictEqual(st.aus.length, 3);
    assert(st.aus.every((a) => a.isIdr));
    assert.deepStrictEqual(st.aus.map((a) => a.idr_pic_id), [0, 1, 0]);
  });

  test('concatenating two all-IDR clips rewrites the colliding IDR ids', () => {
    const bytes = readSample('clip_all_idr.h264');
    const st = buildModel(bytes, 'idrs');
    const r = AVC.Exporter.exportStream([st, st], [
      { streamIndex: 0, startAu: 0, endAu: 2 },
      { streamIndex: 1, startAu: 0, endAu: 2 },
    ], { format: 'annexb', autoPrune: false });
    assert.strictEqual(r.ok, true, JSON.stringify(r.plan && r.plan.errors));
    const out = AVC.Exporter.concat(r.chunks);
    const v = AVC.Verify.check(out, 'annexb', r.audit);
    assert.strictEqual(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
    assert.strictEqual(v.stream.aus.length, 6);
    const ids = v.stream.aus.map((a) => a.idr_pic_id);
    for (let i = 1; i < ids.length; i++) assert.notStrictEqual(ids[i], ids[i - 1], 'adjacent ids at ' + i);
  });

  test('full sample splice exports and re-imports with zero conflicts', () => {
    const streams = files.map((f) => {
      const bytes = readSample(f);
      const fmt = AVC.Demux.detectFormat(f, bytes);
      return fmt === 'avcc' ? L.buildModelAvcc(bytes, f) : buildModel(bytes, f);
    });
    const clips = [];
    streams.forEach((st, si) => {
      const lastVcl = st.aus.filter((a) => a.isVcl).length - 1;
      const start = st.aus.findIndex((a) => a.isVcl);
      if (start >= 0 && lastVcl >= 0) clips.push({ streamIndex: si, startAu: start, endAu: lastVcl });
    });
    const r = AVC.Exporter.exportStream(streams, clips, { format: 'annexb', autoPrune: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r.plan && (r.plan.errors || r.plan.conflicts)));
    const out = AVC.Exporter.concat(r.chunks);
    const v = AVC.Verify.check(out, 'annexb', r.audit);
    assert.strictEqual(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
    assert(v.stream.aus.length === r.audit.output_aus.length);
  });

  test('AVCC full splice export re-imports with zero conflicts', () => {
    const streams = files.map((f) => {
      const bytes = readSample(f);
      const fmt = AVC.Demux.detectFormat(f, bytes);
      return fmt === 'avcc' ? L.buildModelAvcc(bytes, f) : buildModel(bytes, f);
    });
    const clips = streams.map((st) => {
      const vcl = st.aus.filter((a) => a.isVcl);
      return { streamIndex: streams.indexOf(st), startAu: st.aus.indexOf(vcl[0]), endAu: st.aus.indexOf(vcl[vcl.length - 1]) };
    });
    const r = AVC.Exporter.exportStream(streams, clips, { format: 'avcc', autoPrune: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r.plan && (r.plan.errors || r.plan.conflicts)));
    const out = AVC.Exporter.concat(r.chunks);
    const v = AVC.Verify.check(out, 'avcc', r.audit);
    assert.strictEqual(v.ok, true, JSON.stringify(v.checks.filter((c) => !c.ok)));
  });
} else {
  console.log('  (skipped: samples/avc-slice-cases.zip not found)');
}

console.log('\n[limits & full-scale performance]');

if (haveSamples) {
  test('200k NAL / 36 MB parse+export completes within 5 s', () => {
    const base = readSample('clip_cabac_multislice.h264');
    const parts = [];
    let nals = 0;
    while (nals < 190000 && parts.length * base.length < 60 * 1024 * 1024) {
      parts.push(base);
      nals += 125;
    }
    const big = new Uint8Array(Buffer.concat(parts));
    const t0 = Date.now();
    const st = buildModel(big, 'big');
    const tParse = Date.now() - t0;
    assert(nals >= 150000, 'fixture should be large: ' + nals);
    const t1 = Date.now();
    const r = AVC.Exporter.exportStream([st], [{ streamIndex: 0, startAu: 0, endAu: st.aus.length - 1 }], { format: 'annexb', autoPrune: true });
    const tExport = Date.now() - t1;
    console.log('        NAL=' + st.nals.length + ' AU=' + st.aus.length + ' parse=' + tParse + 'ms export=' + tExport + 'ms');
    assert.strictEqual(r.ok, true);
    assert(Date.now() - t0 < 5000, 'total parse+export must stay under 5 s');
  });

  test('1-byte and 2-byte AVCC length prefixes parse and export', () => {
    const sps = L.buildSps({ id: 0 });
    const pps = L.buildPps({ id: 0 });
    const sl = L.buildSlice({ idr: true, refIdc: 3, sliceType: 7 });
    for (const ls of [1, 2]) {
      const bytes = L.avcc([sps], [pps], [sl], ls);
      const st = L.buildModelAvcc(bytes, 'ls' + ls);
      const r = AVC.Exporter.exportStream([st], [{ streamIndex: 0, startAu: 0, endAu: 0 }], { format: 'avcc' });
      assert.strictEqual(r.ok, true);
      const out = AVC.Exporter.concat(r.chunks);
      const v = AVC.Verify.check(out, 'avcc', r.audit);
      assert.strictEqual(v.ok, true);
    }
  });
}

try {
  fs.rmSync(WORK, { recursive: true, force: true });
} catch (e) {
  /* ignore */
}
