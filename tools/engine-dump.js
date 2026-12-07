'use strict';
/*
 * Render one fixture with src/engine.js and dump:
 *   <out>/eng.pcm        raw PCM16 LE samples
 *   <out>/eng.wav        PCM16 WAV
 *   <out>/eng.trace.json canonical timeline + probe-frame states
 * With --handcheck, run hand-derived assertions (sample) / perf (stress).
 *
 * Usage: node tools/engine-dump.js <input.json> <out_dir> [--handcheck]
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Engine = require('../src/engine.js');

const inputPath = process.argv[2];
const outDir = process.argv[3];
const handcheck = process.argv.includes('--handcheck');
if (!inputPath || !outDir) {
  console.error('usage: node tools/engine-dump.js <input.json> <out_dir> [--handcheck]');
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const DEFAULT_PROBES = [
  0, 1, 1199, 1200, 1201, 1207, 1208, 1219, 1220, 1221, 1439, 1440,
  18000, 18008, 18012, 23999, 24000, 24001, 35999, 36000, 36001, 47999,
];
const STATUS_CODE = { pending: 0, closed: 1, opened: 2, voided: 3 };

function canonicalProbe(s) {
  return {
    frame: s.frame,
    timeSec: s.timeSec,
    heldCountAfter: s.heldCountAfter,
    heldKeysAfter: s.heldKeysAfter,
    heldCountBefore: s.heldCountBefore,
    events: s.events.map((e) => ({
      order: e.order, key: e.key, kind: e.kind, applied: e.applied, reason: e.reason,
    })),
    endings: s.endings.map((e) => ({
      id: e.id, key: e.key, wheel: e.wheel, gain: e.gain, kind: e.kind,
    })),
    closed: s.closedContacts.map((c) => ({
      id: c.id, key: c.key, wheel: c.wheel, gain: c.gain,
      closeFrame: c.closeFrame, due: c.due,
      tableIndex: c.tableIndex, tableValue: c.tableValue, contribution: c.contribution,
    })),
    pending: s.pendingReservations.map((p) => ({
      id: p.id, key: p.key, wheel: p.wheel, gain: p.gain,
      due: p.due, framesLeft: p.framesLeft,
    })),
    wheels: s.wheels.map((w) => ({
      index: w.index, rawPhase: w.rawPhase, tableIndex: w.tableIndex,
      tableValue: w.tableValue, gainSum: w.gainSum, contribution: w.contribution,
    })),
    strike: {
      startedHere: s.strike.startedHere,
      activeStart: s.strike.activeStart,
      offset: s.strike.offset,
      pulseValue: s.strike.pulseValue,
    },
    mix: {
      wheelMix: s.mix.wheelMix,
      pulseAdd: s.mix.pulseAdd,
      raw: s.mix.raw,
      pcm: s.mix.pcm,
      clipped: s.mix.clipped,
    },
  };
}

const data = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
const t0 = process.hrtime.bigint();
const model = Engine.render(data);
const renderMs = Number(process.hrtime.bigint() - t0) / 1e6;

fs.writeFileSync(path.join(outDir, 'eng.pcm'),
  Buffer.from(model.pcm.buffer, model.pcm.byteOffset, model.pcm.byteLength));
fs.writeFileSync(path.join(outDir, 'eng.wav'), Buffer.from(Engine.encodeWAV(model.pcm)));

const probes = Array.isArray(data._probes) ? data._probes : DEFAULT_PROBES;
const probeStates = {};
for (const f of probes) probeStates[String(f)] = canonicalProbe(Engine.frameState(model, f));

let clipped = 0;
for (let i = 0; i < model.N; i += 1) if (model.raw[i] !== model.pcm[i]) clipped += 1;

const trace = {
  N: model.N,
  capped: model.capped,
  sampleRate: model.sampleRate,
  stats: {
    events: model.events.length,
    outOfRangeEvents: model.outOfRangeEvents,
    strikes: model.strikes.length,
    instances: model.instances.length,
    clippedSamples: clipped,
  },
  events: model.events
    .map((ev, i) => {
      let oc = model.outcomes[i];
      if (!oc) {
        oc = ev.frame >= model.N
          ? { applied: false, reason: 'out-of-range' }
          : { applied: false, reason: 'unprocessed' };
      }
      return [ev.frame, ev.key, ev.kind, oc.applied, oc.reason, ev.order];
    })
    .sort((a, b) => a[0] - b[0] || a[5] - b[5])
    .map((t) => t.slice(0, 5)),
  strikes: model.strikes.map((s) => s.frame),
  instances: model.instances.map((i) => [
    i.key, i.wheel, i.gain, i.pressFrame, i.due,
    STATUS_CODE[i.status], i.closeFrame, i.endFrame, i.pressId,
  ]),
  probes: probeStates,
};
fs.writeFileSync(path.join(outDir, 'eng.trace.json'), JSON.stringify(trace));

console.log(`engine-dump: ${path.basename(inputPath)} N=${model.N} events=${trace.stats.events} ` +
  `instances=${trace.stats.instances} strikes=${trace.stats.strikes} clipped=${clipped} ` +
  `render=${renderMs.toFixed(1)}ms checksum=${Engine.pcmChecksum(model.pcm)}`);

if (handcheck) {
  if (model.events.length === 4 && model.N === 48000) {
    // ---- Hand-derived assertions for samples/wheel-contacts.json ----
    const st = (f) => Engine.frameState(model, f);
    assert.strictEqual(model.strikes.length, 1);
    assert.strictEqual(model.strikes[0].frame, 1200);
    assert.strictEqual(model.instances.length, 3);
    assert.strictEqual(st(0).mix.pcm, 0);
    assert.strictEqual(st(1199).mix.pcm, 0);

    const s1200 = st(1200);
    // f=1200 wheel0: phase=(2+1200*512)%65536=24578 -> idx 6 -> table[6]=1061;
    // A 的 delay0 触点 gain2 贡献 2122；pulse[0]=1500 -> 3622。
    assert.strictEqual(s1200.wheels[0].tableIndex, 6);
    assert.strictEqual(s1200.wheels[0].tableValue, 1061);
    assert.strictEqual(s1200.mix.wheelMix, 2122);
    assert.strictEqual(s1200.mix.pcm, 3622, 'f=1200 = 1061*2 + pulse[0] 1500');
    assert.ok(s1200.strike.startedHere);
    assert.strictEqual(s1200.closedContacts.length, 1);
    assert.strictEqual(s1200.pendingReservations.length, 1);
    assert.strictEqual(s1200.pendingReservations[0].framesLeft, 20);

    // f=1208: wheel0 phase rem 28674 -> idx7 -> table[7]=574 *2 = 1148;
    // pulse[8]=1450 -> 2598。
    assert.strictEqual(st(1208).wheels[0].tableIndex, 7);
    assert.strictEqual(st(1208).mix.pcm, 2598, 'f=1208 hand-derived');

    // f=1220: A wheel1 delay-20 contact closes at table[1]=574
    const s1220 = st(1220);
    assert.strictEqual(s1220.closedContacts.length, 2);
    assert.strictEqual(s1220.wheels[1].gainSum, 1);
    assert.strictEqual(s1220.wheels[1].contribution, 574);
    assert.strictEqual(s1220.mix.wheelMix, 574);
    assert.strictEqual(s1220.mix.pulseAdd, data.pulse[20]);
    assert.strictEqual(s1220.mix.pcm, 574 + data.pulse[20]);

    // f=18000: -1061*2 + 1500*1 = -622
    assert.strictEqual(st(18000).mix.pcm, -622, 'f=18000 hand-derived');
    assert.ok(!st(18000).strike.startedHere);
    // B 的按下事件就在本帧：帧后 A、B 都按住；但 B 的触点延迟 8 帧，本帧无贡献。
    assert.deepStrictEqual(st(17999).heldKeysAfter, ['A']);
    assert.deepStrictEqual(st(18000).heldKeysAfter, ['A', 'B']);
    assert.strictEqual(st(18000).closedContacts.length, 2); // 仅 A 的两个触点

    // f=24000 A release opens both A contacts (2 endings); B remains held.
    assert.strictEqual(st(24000).mix.pcm, 0);
    assert.strictEqual(st(24000).endings.length, 2);
    assert.deepStrictEqual(st(24000).heldKeysAfter, ['B']);
    assert.strictEqual(st(36000).mix.pcm, 0);
    assert.strictEqual(st(47999).mix.pcm, 0);
    assert.strictEqual(clipped, 0);

    const wav = Engine.encodeWAV(model.pcm);
    assert.strictEqual(wav.length, 44 + 48000 * 2);
    assert.strictEqual(Buffer.from(wav.subarray(0, 4)).toString('ascii'), 'RIFF');
    assert.strictEqual(Buffer.from(wav.subarray(8, 12)).toString('ascii'), 'WAVE');
    assert.strictEqual(wav[22], 1);
    assert.strictEqual(new DataView(wav.buffer, wav.byteOffset).getUint32(24, true), 48000);
    console.log('handcheck(sample): all assertions passed');
  } else if (model.events.length === 160000) {
    assert.strictEqual(model.N, 1440000);
    const q0 = process.hrtime.bigint();
    const s = Engine.frameState(model, 1234567);
    const ms = Number(process.hrtime.bigint() - q0) / 1e6;
    assert.ok(ms < 50, `frameState too slow: ${ms.toFixed(1)}ms`);
    assert.ok(renderMs < 5000, `render too slow: ${renderMs.toFixed(1)}ms`);
    assert.ok(s.frame === 1234567);
    console.log(`handcheck(stress): render ${renderMs.toFixed(1)}ms, frameState ${ms.toFixed(2)}ms`);
  }
}
