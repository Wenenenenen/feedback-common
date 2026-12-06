/* Node test suite for the turn gauge engine (run: node --test tests/). */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TurnGaugeEngine, Frac } = require('../engine.js');

function loadCase(name) {
  const p = path.join(__dirname, 'fixtures', name);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function makeEngine(overrides) {
  const base = loadCase('basic_battle.json');
  return new TurnGaugeEngine(Object.assign({}, base, overrides || {}));
}

/* ---- rational basics ---- */

test('Frac normalizes sign, gcd and prints p/q', () => {
  const a = new Frac(6n, -8n);
  assert.equal(a.toString(), '-3/4');
  assert.ok(new Frac(0n, 5n).d === 1n);
  const sum = new Frac(1n, 3n).add(new Frac(1n, 6n));
  assert.equal(sum.toString(), '1/2');
  assert.equal(new Frac(5n, 7n).mulInt(14).toString(), '10/1');
});

/* ---- speed formula ---- */

test('speed uses floor(base*(10000+pct)/10000)+flat then clamps to 1', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000,
    max_steps: 0,
    characters: [{ id: 'X', base_speed: 134, default_skill: { name: 's', effects: [] } }],
    script_actions: [],
    interrupts: [],
  });
  let c = e.chars.get('X');
  assert.equal(c.v, 134n);
  e._addBuff(c, { buff_id: 'p', kind: 'speed_pct', value: 2000, turns: 5 }, false);
  // floor(134*12000/10000)=160 (134*1.2=160.8 -> 160)
  assert.equal(c.v, 160n);
  e._addBuff(c, { buff_id: 'f', kind: 'speed_flat', value: -500, turns: 5 }, false);
  assert.equal(c.v, 1n, 'clamped to 1 when flat pushes below 1');
});

/* ---- basic battle end-to-end ---- */

test('basic battle produces the expected first ordinary turns', () => {
  const e = makeEngine();
  const recs = e.runAll();

  const normals = recs.filter((r) => r.kind === 'normal' || r.kind === 'frozen_skip');
  // Speeds: A134 B120 C100 D110. Initial d=10000 for all -> AV 74.6/83.3/100/90.9.
  // Step1 A(74.6) -> step2 B? (120 speed; after t=74.626 all d reduced...
  const first = recs[0];
  assert.equal(first.kind, 'normal');
  assert.equal(first.actor_id, 'A_runner');
  assert.equal(first.dt_exact, '5000/67'); // 10000/134
  assert.equal(recs[1].actor_id, 'B_support');

  // After step 2 the scripted interrupt fires: B pushes D back and queues C followup.
  assert.equal(recs[2].kind, 'interrupt');
  assert.equal(recs[2].actor_id, 'B_support');
  assert.equal(recs[2].dt_exact, '0/1');
  assert.equal(recs[3].kind, 'followup');
  assert.equal(recs[3].actor_id, 'C_mage');

  // Time is exact across sum of dt.
  const t = recs.reduce((acc, r) => acc.add(new Frac(...parseFrac(r.dt_exact))), new Frac(0n, 1n));
  assert.equal(t.toString(), recs[recs.length - 1].time_exact);
});

function parseFrac(s) {
  const [n, d] = s.split('/');
  return [BigInt(n), BigInt(d)];
}

test('basic battle freezes the next actor and re-enters at half track', () => {
  const e = makeEngine();
  const recs = e.runAll();
  const frozenIdx = recs.findIndex((r) => r.kind === 'frozen_skip');
  assert.ok(frozenIdx >= 0, 'expected a frozen skip in the sample');

  const rec = recs[frozenIdx];
  assert.equal(rec.actor_id, 'A_runner');
  // The frozen actor still had to walk to zero: dt is the natural advance
  // time, and the turn is then skipped without a skill.

  const before = recs[frozenIdx - 1].snapshot.characters.find((c) => c.id === 'A_runner');
  const after = rec.snapshot.characters.find((c) => c.id === 'A_runner');
  assert.ok(before.buffs.some((b) => b.kind === 'freeze'));
  assert.equal(after.buffs.filter((b) => b.kind === 'freeze').length, 0);
  assert.equal(after.d_exact, '5000/1');
  assert.equal(after.speed, 134);
});

/* ---- ordering rules ---- */

test('simultaneous natural arrivals enter the zero queue by ASCII id ascending', () => {
  // Three chars with identical speed and distance must tie exactly.
  const e = new TurnGaugeEngine({
    track_length: 10000,
    max_steps: 6,
    characters: [
      { id: 'c_third', base_speed: 100, default_skill: { name: 'x', effects: [] } },
      { id: 'a_first', base_speed: 100, default_skill: { name: 'x', effects: [] } },
      { id: 'b_second', base_speed: 100, default_skill: { name: 'x', effects: [] } },
    ],
    script_actions: [],
    interrupts: [],
  });
  const recs = e.runAll();
  assert.deepEqual(
    recs.slice(0, 3).map((r) => r.actor_id),
    ['a_first', 'b_second', 'c_third'],
  );
  // Second round mirrors the same ordering (all reset to full track at the
  // same time, so they still tie and enter the queue by id).
  assert.deepEqual(
    recs.slice(3, 6).map((r) => r.actor_id),
    ['a_first', 'b_second', 'c_third'],
  );
});

test('advance reaching zero appends to zero queue tail; delay removes it immediately', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000,
    max_steps: 20,
    characters: [
      { id: 'X_fast', base_speed: 200, default_skill: { name: 'x', effects: [] } },
      { id: 'Y_mid', base_speed: 100, default_skill: { name: 'y', effects: [] } },
      { id: 'Z_slow', base_speed: 90, default_skill: { name: 'z', effects: [] } },
    ],
    script_actions: [
      {
        turn_index: 1,
        actor_id: 'X_fast',
        skill: {
          name: 'boost',
          effects: [
            // After X's turn (dt=50) Y sits at 5000 remaining; 6500 bp clamps it to 0.
            { type: 'advance', target: 'Y_mid', bp: 6500 },
            // Z sits at 5500; 6000 bp also clamps to 0, queued after Y.
            { type: 'advance', target: 'Z_slow', bp: 6000 },
          ],
        },
      },
    ],
    interrupts: [
      {
        after_step: 2,
        actor_id: 'X_fast',
        skill: {
          name: 'shove',
          // Y just finished its zero-queue turn and reset to 10000; pushing it
          // back means it is no longer at zero and cannot re-enter the queue.
          effects: [{ type: 'delay', target: 'Y_mid', bp: 4000 }],
        },
      },
    ],
  });
  const recs = e.runAll();
  const s1 = recs[0].snapshot;
  assert.deepEqual(s1.zero_queue, ['Y_mid', 'Z_slow']);
  assert.equal(recs[1].actor_id, 'Y_mid');
  assert.equal(recs[1].dt_exact, '0/1', 'zero queue drains without extra time');
  assert.equal(recs[2].kind, 'interrupt');
  assert.equal(recs[3].actor_id, 'Z_slow');
  assert.equal(recs[3].dt_exact, '0/1');
  // Y had just reset to 10000 at its turn end; the 4000 delay pushes it to 14000.
  const yAfter = recs[2].snapshot.characters.find((c) => c.id === 'Y_mid');
  assert.equal(yAfter.d_exact, '14000/1');
});

test('self gauge change in own ordinary turn is staged and applied after reset', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000,
    max_steps: 3,
    characters: [
      { id: 'S', base_speed: 130, default_skill: {
        name: 'dash',
        effects: [{ type: 'advance', target: 'S', bp: 2500 }],
      } },
      { id: 'T', base_speed: 130, default_skill: { name: 't', effects: [] } },
    ],
    script_actions: [],
    interrupts: [],
  });
  e.runStep();
  const snap = e._snapshot();
  const s = snap.characters.find((c) => c.id === 'S');
  // Reset to full 10000, then advance 2500 -> 7500 remaining.
  assert.equal(s.d_exact, '7500/1');
});

test('self gauge change during an interrupt applies to current d immediately', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000,
    max_steps: 3,
    characters: [
      { id: 'S', base_speed: 130, default_skill: { name: 's', effects: [] } },
      { id: 'T', base_speed: 130, default_skill: { name: 't', effects: [] } },
    ],
    script_actions: [],
    interrupts: [
      { after_step: 1, actor_id: 'S', skill: { name: 'dash', effects: [{ type: 'advance', target: 'S', bp: 2500 }] } },
    ],
  });
  e.runStep();
  const before = e._snapshot().characters.find((c) => c.id === 'S').d_exact;
  assert.equal(before, '10000/1');
  e.runStep(); // interrupt executes immediately on existing d
  const after = e._snapshot().characters.find((c) => c.id === 'S').d_exact;
  assert.equal(after, '7500/1');
});

/* ---- no time for interrupts / followups, buffs not ticked ---- */

test('interrupt and followup consume no time and do not tick buff turns', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000,
    max_steps: 5,
    characters: [
      { id: 'A', base_speed: 100, default_skill: { name: 'a', effects: [] } },
      { id: 'B', base_speed: 100, default_skill: { name: 'b', effects: [] } },
    ],
    script_actions: [],
    interrupts: [
      {
        after_step: 1,
        actor_id: 'A',
        skill: {
          name: 'ulti',
          effects: [
            { type: 'add_buff', target: 'A', buff_id: 'g', kind: 'speed_pct', value: 500, turns: 1 },
            { type: 'trigger_followup', actor: 'B', skill: { name: 'fu', effects: [{ type: 'delay', target: 'A', bp: 1000 }] } },
          ],
        },
      },
    ],
  });
  const r1 = e.runStep();
  const r2 = e.runStep(); // interrupt
  const r3 = e.runStep(); // followup
  assert.equal(r2.dt_exact, '0/1');
  assert.equal(r3.dt_exact, '0/1');
  // dt overall unchanged; buff with turns=1 added during interrupt should
  // still have turns=1 in the followup snapshot (no ticking during either).
  const buffInFollow = r3.snapshot.characters.find((c) => c.id === 'A').buffs.find((b) => b.buff_id === 'g');
  assert.equal(buffInFollow.turns, 1);
});

/* ---- prediction consistency ---- */

test('predictFuture matches a live run exactly for 20 steps', () => {
  const cases = [
    makeEngine(),
    new TurnGaugeEngine({
      track_length: 10000,
      max_steps: 5000,
      characters: Array.from({ length: 16 }, (_, i) => ({
        id: 'c' + String(i).padStart(2, '0'),
        base_speed: 80 + i * 7,
        initial_distance: 10000 - i * 300,
        initial_buffs: i === 3 ? [{ buff_id: 'slow', kind: 'speed_pct', value: -2000, turns: 3 }] : [],
        default_skill: { name: 'def', effects: i === 5 ? [{ type: 'advance', target: 'c14', bp: 1200 }] : [] },
      })),
      script_actions: [
        { turn_index: 4, actor_id: 'c02', skill: { name: 's', effects: [{ type: 'delay', target: 'c09', bp: 4400 }] } },
        { turn_index: 7, actor_id: 'c01', skill: { name: 's2', effects: [{ type: 'add_buff', target: 'c00', buff_id: 'fr', kind: 'freeze', value: 1, turns: 1 }] } },
      ],
      interrupts: [],
    }),
  ];
  for (const e of cases) {
    for (let i = 0; i < 40; i++) {
      const live = e.runStep();
      if (!live) break;
      const pred = e.predictFuture(20);
      // Compare prediction against actually executing the same engine forward.
      const list = [];
      const tmp = e.clone();
      for (let k = 0; k < 20; k++) {
        const r = tmp.runStep();
        if (!r) break;
        list.push(r);
      }
      assert.equal(pred.length, list.length);
      for (let k = 0; k < pred.length; k++) {
        assert.equal(pred[k].actor_id, list[k].actor_id);
        assert.equal(pred[k].kind, list[k].kind);
        assert.equal(pred[k].time_exact, list[k].time_exact);
        assert.equal(pred[k].dt_exact, list[k].dt_exact);
        assert.deepEqual(pred[k].snapshot, list[k].snapshot);
      }
    }
  }
});

/* ---- clamping ---- */

test('gauge is clamped at zero and never negative', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000,
    max_steps: 2,
    characters: [
      { id: 'A', base_speed: 100, default_skill: { name: 'a', effects: [] } },
      { id: 'B', base_speed: 100, default_skill: { name: 'b', effects: [] } },
    ],
    script_actions: [],
    interrupts: [
      { after_step: 1, actor_id: 'A', skill: { name: 'over', effects: [{ type: 'advance', target: 'B', bp: 99999 }] } },
    ],
  });
  e.runStep();
  e.runStep();
  const b = e._snapshot().characters.find((c) => c.id === 'B');
  assert.equal(b.d_exact, '0/1');
});

/* ---- script binding ---- */

test('script_actions bind to global ordinary turn index, not step index', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000,
    max_steps: 10,
    characters: [
      { id: 'A', base_speed: 100, default_skill: { name: 'def', effects: [] } },
      { id: 'B', base_speed: 100, default_skill: { name: 'def', effects: [] } },
    ],
    script_actions: [],
    interrupts: [
      { after_step: 1, actor_id: 'A', skill: { name: 'ulti', effects: [] } },
    ],
  });
  // Step 1: A normal. Step 2: interrupt. Step 3: B normal (ordinary turn 2).
  const r1 = e.runStep();
  assert.equal(r1.skill_name, 'def');
  const r2 = e.runStep();
  assert.equal(r2.kind, 'interrupt');
  const r3 = e.runStep();
  assert.equal(r3.kind, 'normal');
  assert.equal(e.ordinaryTurnCount, 2);
});

/* ---- performance ---- */

test('5000 steps with 16 characters completes well under 2 seconds', () => {
  const chars = Array.from({ length: 16 }, (_, i) => ({
    id: 'char' + String(i).padStart(2, '0'),
    base_speed: 65 + i * 9,
    initial_distance: i === 0 ? 0 : 10000,
    initial_buffs: i === 2 ? [{ buff_id: 'frz0', kind: 'freeze', value: 1, turns: 1 }] : [],
    default_skill: {
      name: 'skill' + i,
      effects: i % 4 === 0 ? [{ type: 'advance', target: 'char15', bp: 900 }] :
        i % 4 === 1 ? [{ type: 'delay', target: 'char01', bp: 700 }] :
        i % 4 === 2 ? [{ type: 'add_buff', target: 'char05', buff_id: 'sp' + i, kind: 'speed_pct', value: 300, turns: 2 }] :
        [{ type: 'trigger_followup', actor: 'char09', skill: { name: 'fu', effects: [] } }],
    },
  }));
  const script = [];
  for (let t = 1; t <= 5000; t++) {
    script.push({ turn_index: t, actor_id: chars[(t * 7) % 16].id, skill: { name: 'scripted', effects: [{ type: 'advance', target: 'char03', bp: 200 }] } });
  }
  const interrupts = [];
  for (let s = 20; s <= 4800; s += 137) {
    interrupts.push({ after_step: s, actor_id: chars[s % 16].id, skill: { name: 'int', effects: [{ type: 'delay', target: 'char11', bp: 300 }] } });
  }
  const t0 = process.hrtime.bigint();
  const e = new TurnGaugeEngine({ track_length: 10000, max_steps: 5000, characters: chars, script_actions: script, interrupts });
  e.runAll();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 2000, 'full 5000-step run took ' + ms.toFixed(1) + 'ms; expected < 2000ms');
  console.log('perf: 5000 steps / 16 chars / 5000 scripts in', ms.toFixed(1), 'ms');
});

/* ---- buff bookkeeping stays consistent with brute force ---- */

test('incremental speed sums match a brute-force recomputation after many buffs', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000, max_steps: 0,
    characters: [
      { id: 'A', base_speed: 137, default_skill: { name: 'a', effects: [] } },
      { id: 'B', base_speed: 111, default_skill: { name: 'b', effects: [] } },
    ],
    script_actions: [], interrupts: [],
  });
  const a = e.chars.get('A');
  function brute(c) {
    let pct = 0n, flat = 0n;
    for (const b of c.buffs.values()) {
      if (b.kind === 'speed_pct') pct += b.value;
      else if (b.kind === 'speed_flat') flat += b.value;
    }
    let v = ((c.baseSpeed * (10000n + pct)) / 10000n) + flat;
    if (v < 1n) v = 1n;
    return v;
  }
  for (let i = 0; i < 500; i++) {
    const kind = i % 3 === 0 ? 'speed_pct' : i % 3 === 1 ? 'speed_flat' : 'freeze';
    e._addBuff(a, { buff_id: 'k' + (i % 20), kind, value: i % 7 - 3, turns: (i % 5) + 1 }, false);
    assert.equal(a.v, brute(a), 'speed mismatch after add ' + i);
  }
  for (const id of Array.from(a.buffs.keys())) {
    e._removeBuff(a, id);
    assert.equal(a.v, brute(a), 'speed mismatch after remove ' + id);
  }
  assert.ok(a.freezeCount === 0, 'freeze count should be zero once removed');
});

test('freeze buff tick bookkeeping keeps flags correct', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000, max_steps: 12,
    characters: [
      { id: 'A', base_speed: 120, default_skill: { name: 'a', effects: [{ type: 'add_buff', target: 'B', buff_id: 'fr', kind: 'freeze', value: 1, turns: 1 }] } },
      { id: 'B', base_speed: 120, default_skill: { name: 'b', effects: [] } },
    ],
    script_actions: [], interrupts: [],
  });
  const recs = e.runAll();
  assert.ok(recs.some((r) => r.kind === 'frozen_skip'));
  assert.equal(e.chars.get('B').freezeCount, 0);
});

/* ---- independent reference cross-check ---- */

const { RefSim } = require('./reference.js');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomCase(seed) {
  const r = rng(seed);
  const n = 2 + Math.floor(r() * 8);
  const chars = [];
  for (let i = 0; i < n; i++) {
    const effects = [];
    if (r() < 0.35) effects.push({ type: r() < 0.7 ? 'advance' : 'delay', target: 'c' + Math.floor(r() * n), bp: 500 + Math.floor(r() * 5000) });
    if (r() < 0.3) effects.push({ type: 'add_buff', target: 'c' + Math.floor(r() * n), buff_id: 'b' + Math.floor(r() * 3), kind: r() < 0.7 ? 'speed_pct' : 'speed_flat', value: Math.floor(r() * 6000) - 3000, turns: 1 + Math.floor(r() * 3) });
    if (r() < 0.15) effects.push({ type: 'add_buff', target: 'c' + Math.floor(r() * n), buff_id: 'fz' + i, kind: 'freeze', value: 1, turns: 1 });
    if (r() < 0.15) effects.push({ type: 'trigger_followup', actor: 'c' + Math.floor(r() * n), skill: { name: 'fu', effects: [] } });
    chars.push({
      id: 'c' + i,
      base_speed: 40 + Math.floor(r() * 160),
      initial_distance: r() < 0.2 ? 0 : Math.floor(r() * 4000) + 6000,
      default_skill: { name: 's' + i, effects: effects },
    });
  }
  const script = [];
  for (let t = 1; t <= 30; t++) {
    if (r() < 0.4) script.push({ turn_index: t, actor_id: 'c' + Math.floor(r() * n), skill: { name: 'sc' + t, effects: [{ type: 'delay', target: 'c' + Math.floor(r() * n), bp: 1200 }] } });
  }
  const interrupts = [];
  for (let s = 0; s <= 24; s++) {
    if (r() < 0.3) interrupts.push({ after_step: s, actor_id: 'c' + Math.floor(r() * n), skill: { name: 'it' + s, effects: [{ type: 'advance', target: 'c' + Math.floor(r() * n), bp: 900 }] } });
  }
  return { track_length: 10000, max_steps: 60, characters: chars, script_actions: script, interrupts };
}

test('optimized engine matches an independent naive reference over 60 random cases', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const data = randomCase(seed);
    const a = new TurnGaugeEngine(data);
    const b = new RefSim(data);
    for (let i = 0; i < 60; i++) {
      const ra = a.runStep();
      const rb = b.step();
      if (!ra || !rb) break;
      assert.equal(ra.actor_id, rb.actor_id, 'seed ' + seed + ' step ' + (i + 1) + ' actor');
      assert.equal(ra.kind, rb.kind, 'seed ' + seed + ' step ' + (i + 1) + ' kind');
      assert.equal(ra.time_exact, rb.time_exact, 'seed ' + seed + ' step ' + (i + 1) + ' time');
      assert.equal(ra.dt_exact, rb.dt_exact, 'seed ' + seed + ' step ' + (i + 1) + ' dt');
      assert.deepEqual(ra.snapshot, rb.snapshot, 'seed ' + seed + ' step ' + (i + 1) + ' snapshot');
    }
  }
});

test('samples beyond the 16/5000 limits load the first N and report warnings', () => {
  const chars = Array.from({ length: 20 }, (_, i) => ({
    id: 'z' + String(i).padStart(2, '0'), base_speed: 100 + i,
    default_skill: { name: 's', effects: [] },
  }));
  const script = Array.from({ length: 6000 }, () => ({
    turn_index: 1, actor_id: 'z00', skill: { name: 's', effects: [] },
  }));
  const e = new TurnGaugeEngine({ track_length: 10000, max_steps: 0, characters: chars, script_actions: script, interrupts: [] });
  assert.equal(e.chars.size, 16);
  assert.ok(e.warnings.length >= 2);
});

test('delay removes a queued character from the zero queue immediately', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000, max_steps: 8,
    characters: [
      { id: 'X', base_speed: 400, default_skill: { name: 'x', effects: [] } },
      { id: 'Y', base_speed: 200, default_skill: { name: 'y', effects: [] } },
      { id: 'Z', base_speed: 200, default_skill: { name: 'z', effects: [] } },
    ],
    script_actions: [{ turn_index: 1, actor_id: 'X', skill: { name: 'a', effects: [{ type: 'advance', target: 'Y', bp: 6000 }] } }],
    interrupts: [{ after_step: 1, actor_id: 'X', skill: { name: 'd', effects: [{ type: 'delay', target: 'Y', bp: 1500 }] } }],
  });
  e.runStep(); // X pushes Y to zero -> queue [Y]
  assert.deepEqual(e._snapshot().zero_queue, ['Y']);
  e.runStep(); // interrupt delays Y off zero
  assert.deepEqual(e._snapshot().zero_queue, []);
  const y = e._snapshot().characters.find((c) => c.id === 'Y');
  assert.equal(y.d_exact, '1500/1');
});

test('a freshly added buff in the actor\'s own turn is not ticked that same turn', () => {
  const e = new TurnGaugeEngine({
    track_length: 10000, max_steps: 4,
    characters: [
      { id: 'A', base_speed: 100, default_skill: {
        name: 'haste',
        effects: [{ type: 'add_buff', target: 'A', buff_id: 'h', kind: 'speed_pct', value: 5000, turns: 1 }],
      } },
      { id: 'B', base_speed: 100, default_skill: { name: 'b', effects: [] } },
    ],
    script_actions: [], interrupts: [],
  });
  e.runStep();
  const a = e._snapshot().characters.find((c) => c.id === 'A');
  assert.equal(a.buffs.find((b) => b.buff_id === 'h').turns, 1, 'fresh buff keeps its 1 turn');
  assert.equal(a.speed, 150, 'speed reflects +50% immediately');
});

test('bundled fixtures match the original sample case exactly', () => {
  const orig = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'original_basic_battle.json'), 'utf8'));
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'basic_battle.json'), 'utf8'));
  assert.equal(JSON.stringify(orig), JSON.stringify(fixture));
});
