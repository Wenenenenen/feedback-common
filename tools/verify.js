/* Cross-check engine vs naive reference on generated and provided inputs,
 * then report performance at the 2000/500/1000 scale. */
'use strict';

const core = require('../src/engine.js');
const brute = require('./brute.js');

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

function genCase(seed, n, obsN, T, mapSize) {
  const rand = rng(seed);
  const entities = [];
  const used = new Set();
  let id = 1;
  const teams = [0, 0, 0, 1, 2, 3];
  const masks = [1, 2, 3, 4, 7];
  const nextId = () => { while (used.has(id)) id++; used.add(id); return id++; };
  for (let i = 0; i < n; i++) {
    const isObs = i < obsN;
    entities.push({
      id: nextId(),
      x: Math.floor(rand() * (mapSize + 1)),
      y: Math.floor(rand() * (mapSize + 1)),
      is_observer: isObs,
      team_id: teams[Math.floor(rand() * teams.length)],
      phase_mask: masks[Math.floor(rand() * masks.length)],
      stealth: rand() < 0.15,
      detect_stealth: rand() < 0.3,
      priority: Math.floor(rand() * 100),
    });
  }
  const ticks = [];
  for (let t = 0; t < T; t++) {
    const events = [];
    const m = Math.floor(rand() * 12);
    for (let k = 0; k < m; k++) {
      const aliveIds = entities.filter(e => e.alive !== false).map(e => e.id);
      const pick = aliveIds[Math.floor(rand() * aliveIds.length)];
      const roll = rand();
      if (roll < 0.6) {
        events.push({ op: 'move', id: pick, x: Math.floor(rand() * (mapSize + 1)), y: Math.floor(rand() * (mapSize + 1)) });
      } else if (roll < 0.7) {
        events.push({ op: 'set_phase', id: pick, phase_mask: masks[Math.floor(rand() * masks.length)] });
      } else if (roll < 0.78) {
        events.push({ op: 'set_stealth', id: pick, stealth: rand() < 0.5 });
      } else if (roll < 0.85) {
        events.push({ op: 'set_detect', id: pick, detect_stealth: rand() < 0.5 });
      } else if (roll < 0.92) {
        events.push({ op: 'set_team', id: pick, team_id: teams[Math.floor(rand() * teams.length)] });
      } else if (roll < 0.97) {
        events.push({ op: 'set_priority', id: pick, priority: Math.floor(rand() * 100) });
      } else {
        // spawn or despawn without reusing ids
        if (rand() < 0.5) {
          events.push({
            op: 'spawn', id: nextId(),
            x: Math.floor(rand() * (mapSize + 1)), y: Math.floor(rand() * (mapSize + 1)),
            is_observer: false, team_id: teams[Math.floor(rand() * teams.length)],
            phase_mask: masks[Math.floor(rand() * masks.length)],
            stealth: rand() < 0.15, detect_stealth: false, priority: Math.floor(rand() * 100),
          });
        } else {
          const victims = entities.filter(e => e.alive !== false && !e.is_observer);
          if (victims.length) {
            const v = victims[Math.floor(rand() * victims.length)];
            v.alive = false;
            events.push({ op: 'despawn', id: v.id });
          }
        }
      }
    }
    ticks.push({ tick: t, events });
  }
  return {
    map_size: mapSize,
    params: { r_in: 40 + Math.floor(rand() * 60), r_out: 130 + Math.floor(rand() * 80), cap_k: Math.floor(rand() * 6), h_bonus: Math.floor(rand() * 30) },
    initial_entities: entities,
    ticks,
  };
}

function compareMatch(input) {
  const res = core.run(input, { verify: true, audit: true, snapshots: Array.from({length: input.ticks.length}, (_,i)=>i) });
  const ref = brute.loadInput(input);
  const issues = [];
  let obsSeen = 0;
  for (let t = 0; t < ref.length; t++) {
    const r = ref[t];
    for (const oidStr of Object.keys(r.observers)) {
      const oid = +oidStr;
      obsSeen++;
      const rr = r.observers[oidStr];
      // find in engine log
      const rec = res.observers.find(o => o.id === oid);
      const log = res._internal.logs.get(oid);
      const L = log && log.L[t] ? log.L[t] : [];
      const E = log && log.E[t] ? log.E[t] : [];
      if (L.join(',') !== rr.leave.join(',')) issues.push(`t${t} obs${oid} leave ${L} vs ${rr.leave}`);
      if (E.join(',') !== rr.enter.join(',')) issues.push(`t${t} obs${oid} enter ${E} vs ${rr.enter}`);
      if (log && log.snap[t] && E.length === 0 && L.length === 0) {
        // visible set from replay of engine stream
      }
    }
  }
  // also compare snapshots against brute visible at requested ticks. A
  // missing snapshot is itself a failure - that's how the clean-observer
  // skip bug hid before.
  const snapTicks = Array.from({ length: input.ticks.length }, (_, i) => i);
  for (const t of snapTicks) {
    for (const oidStr of Object.keys(ref[t].observers)) {
      const oid = +oidStr;
      const snap = res.snapshotAt(oid, t);
      const rr = ref[t].observers[oidStr];
      if (snap == null) { issues.push(`snap t${t} obs${oid} MISSING`); continue; }
      if (snap.join(',') !== rr.visible.join(',')) issues.push(`snap t${t} obs${oid} ${snap} vs ${rr.visible}`);
    }
  }
  return { issues, obsSeen };
}

const cases = [];
for (let s = 1; s <= 12; s++) {
  cases.push(genCase(s, 60 + s * 7, 8, 30, 512));
}
// include the provided demo
cases.push(require('../src/sample.json'));

let failed = 0;
for (let i = 0; i < cases.length; i++) {
  try {
    const r = compareMatch(cases[i]);
    if (r.issues.length) {
      failed++;
      console.log(`case ${i}: FAIL (${r.issues.length}) e.g. ${r.issues.slice(0, 3).join(' | ')}`);
    } else {
      console.log(`case ${i}: pass (${r.obsSeen} observer-ticks)`);
    }
    if (r.issues.length) {
      // regenerate with streams to trace
    }
  } catch (e) {
    failed++;
    console.log(`case ${i}: ERROR ${e.message}`);
  }
}

// Performance case
const perf = genCase(99, 2000, 500, 1000, 4096);
let t0 = Date.now();
const res = core.run(perf, { verify: true, audit: true, snapshots: [0, 999] });
const dt = Date.now() - t0;
console.log(`\nperf: 2000 entities, 500 observers, 1000 ticks -> ${dt} ms, events=${res.summary.total_events}, verify=${res.summary.verify_event_stream}`);
console.log(`cases failed: ${failed}/${cases.length}`);
process.exit(failed ? 1 : 0);
