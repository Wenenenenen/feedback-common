#!/usr/bin/env node
/* Behavioural tests for the scheduler. Run: node tests/engine.test.js */
'use strict';
const assert = require('assert');
const E = require('../src/engine.js');

const SR = 48000;
let passed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log('  ok  ' + name); }
  catch (e) { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
}

function build(score, requests) {
  const v = E.validateScore(score);
  assert.deepStrictEqual(v.errors, [], 'score errors: ' + v.errors.join('; '));
  const eng = E.makeEngine(v.score, SR);
  const st = eng.run(E.normalizeRequests(requests || []).requests);
  return { eng, st };
}

// One beat of a segment measured in frames, exact ceil from the anchor.
function beatFrame(anchorFrame, entryBeat, bpmNum, bpmDen, beat) {
  const rel = beat - entryBeat;
  if (rel <= 0) return anchorFrame;
  return anchorFrame + Number((BigInt(rel) * BigInt(60 * SR * bpmDen) + BigInt(bpmNum) - 1n) / BigInt(bpmNum));
}

console.log('frame math');

test('exact beat frames at 137 bpm (no accumulated rounding)', () => {
  const score = { initial: 'A', segments: [{ id: 'A', bpm: [137, 1], beatsPerBar: 3 }], edges: [] };
  const { eng } = build(score);
  const block = eng.state.blocks[0];
  for (let k = 0; k <= 40; k++) {
    assert.strictEqual(eng.frameOfBeat(block, k), beatFrame(0, 0, 137, 1, k), 'beat ' + k);
  }
  // 60*48000/137 = 21021.897..., so beat 3 lands on 63066 (not 3*21022 = 63066 either,
  // but beat 20 must be ceil(20*21021.897) = 420438, not 20*21022 = 420440)
  assert.strictEqual(eng.frameOfBeat(block, 20), 420438);
});

test('fractional bpm 137/2 keeps exactness', () => {
  const score = { initial: 'A', segments: [{ id: 'A', bpm: [137, 2], beatsPerBar: 3 }], edges: [] };
  const { eng } = build(score);
  const block = eng.state.blocks[0];
  for (let k = 0; k <= 30; k++) {
    assert.strictEqual(eng.frameOfBeat(block, k), beatFrame(0, 0, 137, 2, k));
  }
});

test('bar grid counts bars from beat 0 in the segment beat coordinate', () => {
  const score = {
    initial: 'A', segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 3 }],
    edges: [{ from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }],
  };
  const { eng, st } = build(score, [{ frame: 100, priority: 1, to: 'B' }]);
  // beat 1 < 100 frames (a beat is 24000), so first bar boundary is beat 4
  assert.strictEqual(st.dispositions[0].triggerBeat, 4);
  assert.strictEqual(st.dispositions[0].start, 96000);
});

test('bar grid after mid-bar entry picks the next multiple of beatsPerBar', () => {
  const score = {
    initial: 'A', segments: [{ id: 'A', bpm: [137, 1], beatsPerBar: 3 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [{ from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }, { from: 'B', to: 'A', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }],
  };
  const { st } = build(score, [
    { frame: 30000, priority: 1, to: 'B' },
    { frame: 500000, priority: 1, to: 'A' },
  ]);
  const a = st.blocks[1];
  assert.ok(a, 'B entered');
  assert.strictEqual(a.entryBeat, 0);
  // A ran from 0, first bar boundary = beat 3
  const beat3 = beatFrame(0, 0, 137, 1, 3);
  assert.strictEqual(a.start, beat3);
  // B starts at beat 0 on its own clock, so its bars are beats 0,4,8...
  const bBeat = (500000 - a.start) * 120 / (60 * SR);
  const nextBar = Math.ceil((bBeat + 1e-9) / 4) * 4;
  if (nextBar * 60 * SR / 120 > 500000 - a.start) {
    assert.strictEqual(st.blocks[2].triggerBeat, nextBar);
  }
});

test('fade length rounds up to frames from source beats', () => {
  const score = {
    initial: 'A', segments: [{ id: 'A', bpm: [137, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [{ from: 'A', to: 'B', grid: 'beat', entryBeat: 0, fadeBeats: [1, 2] }],
  };
  const { eng } = build(score);
  // half a beat at 137 bpm = 60*48000/(2*137) = 10510.948... -> 10511
  assert.strictEqual(eng.fadeFrames({ fadeNum: 1, fadeDen: 2, from: 'A' }), 10511);
});

console.log('requests');

test('sample scenario: exact frames and dispositions', () => {
  const sample = require('../samples/score-switches.json');
  const { eng, st } = build(sample, sample.requests);
  assert.deepStrictEqual(st.dispositions.map((d) => d.decision), ['accepted', 'accepted']);
  assert.strictEqual(st.blocks[1].start, 24000);
  assert.strictEqual(st.blocks[1].entryBeat, 1);
  assert.strictEqual(st.blocks[1].fadeEnd, 36000);
  assert.strictEqual(st.blocks[2].start, 66044);
  assert.strictEqual(st.blocks[2].triggerBeat, 3);
  assert.strictEqual(st.blocks[2].fadeEnd, 87066);
  // beat clock at seek points
  assert.ok(Math.abs(eng.beatAt(st.blocks[0], 20000) - 0.8333333) < 1e-6);
  assert.strictEqual(eng.beatAt(st.blocks[1], 24000), 1);
});

test('same frame: highest priority, ties to the last arrival', () => {
  const score = {
    initial: 'A',
    segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [{ from: 'A', to: 'B', grid: 'beat', entryBeat: 0, fadeBeats: [1, 1] }],
  };
  const { st } = build(score, [
    { frame: 0, priority: 1, to: 'B' },
    { frame: 0, priority: 3, to: 'B' },
    { frame: 0, priority: 1, to: 'B' },
  ]);
  assert.deepStrictEqual(st.dispositions.map((d) => d.decision), ['skipped', 'accepted', 'skipped']);
  const { st: tie } = build(score, [
    { frame: 0, priority: 2, to: 'B' },
    { frame: 0, priority: 2, to: 'B' },
  ]);
  assert.deepStrictEqual(tie.dispositions.map((d) => d.decision), ['skipped', 'accepted']);
  assert.ok(tie.dispositions[0].reason.includes('更晚'));
});

test('valid request replaces pending, keeps only the newest', () => {
  const score = {
    initial: 'A',
    segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }, { id: 'C', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [
      { from: 'A', to: 'B', grid: 'beat', entryBeat: 0, fadeBeats: [1, 1] },
      { from: 'A', to: 'C', grid: 'bar', entryBeat: 2, fadeBeats: [1, 1] },
    ],
  };
  const { st } = build(score, [
    { frame: 100, priority: 1, to: 'B' },
    { frame: 200, priority: 1, to: 'C' },
  ]);
  assert.strictEqual(st.dispositions[0].decision, 'accepted');
  assert.strictEqual(st.dispositions[1].decision, 'accepted');
  assert.strictEqual(st.transitions.length, 1, 'only the newest stays pending');
  assert.strictEqual(st.blocks[1].segId, 'C');
  assert.strictEqual(st.blocks[1].entryBeat, 2);
});

test('a request pointing at the current segment cancels the pending switch', () => {
  const score = {
    initial: 'A',
    segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [{ from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }],
  };
  const { st } = build(score, [
    { frame: 100, priority: 1, to: 'B' },
    { frame: 500, priority: 1, to: 'A' },
  ]);
  assert.strictEqual(st.dispositions[1].decision, 'cancelled');
  assert.strictEqual(st.transitions.length, 0);
  assert.strictEqual(st.blocks.length, 1);
});

test('no edge rejects and leaves the pending switch alone', () => {
  const score = {
    initial: 'A',
    segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }, { id: 'Z', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [{ from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }],
  };
  const { st } = build(score, [
    { frame: 100, priority: 1, to: 'B' },
    { frame: 200, priority: 9, to: 'Z' },
  ]);
  assert.strictEqual(st.dispositions[1].decision, 'rejected');
  assert.ok(st.dispositions[1].reason.includes('无'));
  assert.strictEqual(st.transitions.length, 1);
  assert.strictEqual(st.transitions[0].segId, 'B');
});

console.log('fade lifecycle');

test('fade start switches the logical segment immediately', () => {
  const score = {
    initial: 'A',
    segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [{ from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }],
  };
  // Ask at frame 1 so the bar grid lands on beat 4 (frame 96000).
  const { eng } = build(score, [{ frame: 1, priority: 1, to: 'B' }]);
  const atStart = eng.describeAt(96000);
  assert.strictEqual(atStart.logical, 'B');
  assert.strictEqual(atStart.fade.progress, 0);
  const before = eng.describeAt(95999);
  assert.strictEqual(before.logical, 'A');
  assert.strictEqual(before.fade, null);
});

test('linear crossfade of the two beat clocks by progress', () => {
  const score = {
    initial: 'A',
    segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [90, 1], beatsPerBar: 4 }],
    edges: [{ from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }],
  };
  const { eng } = build(score, [{ frame: 1, priority: 1, to: 'B' }]);
  const mid = eng.describeAt(96000 + 12000); // half through a 24000-frame fade
  const p = mid.fade.progress;
  assert.ok(Math.abs(p - 0.5) < 1e-9);
  const gains = mid.mix.map((m) => [m.segId, m.gain]);
  assert.deepStrictEqual(gains, [['A', 0.5], ['B', 0.5]]);
  const expected = 0.5 * eng.beatAt(eng.state.blocks[0], 108000) + 0.5 * eng.beatAt(eng.state.blocks[1], 108000);
  assert.ok(Math.abs(mid.mixedBeat - expected) < 1e-9);
  // at the end frame the mix is fully the new segment
  const end = eng.describeAt(120000);
  assert.strictEqual(end.fade, null);
  assert.deepStrictEqual(end.mix.map((m) => [m.segId, m.gain]), [['B', 1]]);
});

test('no new fade opens before the current one ends; its end frame may', () => {
  const score = {
    initial: 'A',
    segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }, { id: 'C', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [
      { from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] },
      { from: 'B', to: 'C', grid: 'beat', entryBeat: 0, fadeBeats: [1, 1] },
    ],
  };
  // A request at frame 0 sits on a bar line, so A→B opens at 0 and ends at
  // 24000; the later request is free to schedule its own fade.
  const { st } = build(score, [
    { frame: 0, priority: 1, to: 'B' },
    { frame: 100000, priority: 1, to: 'C' },
  ]);
  assert.strictEqual(st.dispositions[1].decision, 'accepted');
  const second = st.blocks[2];
  assert.ok(second, 'second fade opened');
  assert.ok(second.start >= st.blocks[1].fadeEnd, 'second fade starts at or after first end');
  // B's beat clock: beat at 100000 is 4.1667, next integer beat 5 = 120000
  assert.strictEqual(second.start, 120000);
  // A fade requested during an open fade is pushed to the first grid point
  // after the fade end: request at 24000 (B fade ends at 24000) -> beat 1.
  const mid = build(score, [
    { frame: 0, priority: 1, to: 'B' },
    { frame: 24000, priority: 1, to: 'C' },
  ]);
  assert.strictEqual(mid.st.dispositions[1].decision, 'accepted');
  assert.ok(mid.st.blocks[2].start >= 24000);
  // the fade end frame itself may open the new transition
  const atEnd = build(score, [
    { frame: 0, priority: 1, to: 'B' },
    { frame: 23999, priority: 1, to: 'C' },
  ]);
  assert.ok(atEnd.st.blocks[2].start >= 24000);
});

test('a request during a fade pointing at the new logical segment cancels', () => {
  const score = {
    initial: 'A',
    segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }, { id: 'B', bpm: [120, 1], beatsPerBar: 4 }],
    edges: [{ from: 'A', to: 'B', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }, { from: 'B', to: 'A', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] }],
  };
  const { st } = build(score, [
    { frame: 0, priority: 1, to: 'B' },
    { frame: 100000, priority: 1, to: 'B' },
  ]);
  assert.strictEqual(st.dispositions[1].decision, 'cancelled');
  assert.strictEqual(st.blocks.length, 2);
});

console.log('playback and ticks');

test('ticks carry gains from the crossfade and stay beat-exact', () => {
  const sample = require('../samples/score-switches.json');
  const { eng } = build(sample, sample.requests);
  const ticks = eng.ticksBetween(0, 48000);
  // 山径's first tick at 24000 has gain 0 at the instant the fade opens, so it
  // is dropped; beat 2 at 45022 is fully audible.
  assert.deepStrictEqual(ticks.map((t) => [t.frame, t.segId, t.beat]), [
    [0, '营地', 0], [24000, '营地', 1], [45022, '山径', 2],
  ]);
  assert.strictEqual(ticks[0].accent, true);
  assert.strictEqual(ticks[1].accent, false);
  const inFade = eng.ticksBetween(30000, 36001);
  // 营地 beat 2 at 48000 is outside; nothing inside 30000..36001
  assert.strictEqual(inFade.length, 0);
  const after = eng.ticksBetween(42000, 46000);
  assert.deepStrictEqual(after.map((t) => [t.frame, t.segId, t.beat, t.accent]), [[45022, '山径', 2, false]]);
});

test('seek results do not depend on history', () => {
  const sample = require('../samples/score-switches.json');
  const a = build(sample, sample.requests);
  const b = build(sample, sample.requests);
  for (const f of [0, 12000, 24000, 30000, 36000, 50000, 66044, 80000, 87066, 200000]) {
    assert.deepStrictEqual(a.eng.describeAt(f), b.eng.describeAt(f), 'frame ' + f);
  }
});

console.log('scale');

test('100k sparse requests to frame 1e9 schedule in well under 8 s', () => {
  const names = Array.from({ length: 32 }, (_, i) => 'S' + i);
  const segments = names.map((id, i) => ({ id, bpm: [97 + i * 3, 1 + (i % 3)], beatsPerBar: 3 + (i % 4) }));
  const edges = [];
  for (let i = 0; i < 32; i++) {
    edges.push({ from: names[i], to: names[(i + 1) % 32], grid: i % 2 ? 'beat' : 'bar', entryBeat: i % 3, fadeBeats: [1 + (i % 3), 1 + (i % 2)] });
    edges.push({ from: names[(i + 1) % 32], to: names[i], grid: i % 2 ? 'bar' : 'beat', entryBeat: i % 2, fadeBeats: [2, 3] });
  }
  let seed = 99;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const reqs = [];
  for (let i = 0; i < 100000; i++) {
    const f = Math.floor((i / 100000) * 1e9) + Math.floor(rnd() * 3000);
    reqs.push({ frame: f, priority: Math.floor(rnd() * 5), to: names[Math.floor(rnd() * 32)] });
  }
  const t0 = Date.now();
  const { st } = build({ initial: 'S0', segments, edges, requests: reqs }, reqs);
  const ms = Date.now() - t0;
  assert.strictEqual(st.dispositions.length, 100000);
  assert.ok(st.dispositions.every((d) => ['accepted', 'rejected', 'cancelled', 'skipped'].includes(d.decision)));
  assert.ok(st.blocks.every((b, i) => i === 0 || b.start >= st.blocks[i - 1].start), 'blocks ordered');
  assert.ok(ms < 8000, 'took ' + ms + ' ms');
  console.log('      (scheduled in ' + ms + ' ms, ' + st.transitions.length + ' transitions)');
});

test('validation rejects oversize input and bad shapes', () => {
  const many = Array.from({ length: 33 }, (_, i) => ({ id: 'S' + i, bpm: [120, 1], beatsPerBar: 4 }));
  assert.ok(E.validateScore({ initial: 'S0', segments: many, edges: [] }).errors.length);
  const ok = E.validateScore({ initial: 'A', segments: [{ id: 'A', bpm: [120, 1], beatsPerBar: 4 }], edges: [] });
  assert.deepStrictEqual(ok.errors, []);
  const big = E.normalizeRequests(Array.from({ length: 100001 }, () => ({ frame: 0, priority: 0, to: 'A' })));
  assert.ok(big.errors.length);
  const neg = E.normalizeRequests([{ frame: -1, priority: 0, to: 'A' }]);
  assert.ok(neg.errors.length);
});

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some failed' : ''));
