/* Generate a demo input that exercises all rules at the 2000/500/1000 scale. */
const fs = require('fs');
function rng(seed){let s=seed>>>0||1;return()=>{s^=s<<13;s>>>=0;s^=s>>17;s^=s<<5;s>>>=0;return s/4294967296;};}
const rand = rng(42);
const MAP = 2048;
const obsN = 8;                // a handful of watchable observers for the double-ring
const total = 2000;
const T = 1000;
const teams = [0, 0, 0, 0, 6, 7, 8];
const masks = [1, 2, 3, 5, 7];
const entities = [];
const used = new Set();
let id = 1;
const nextId = () => { while (used.has(id)) id++; used.add(id); return id++; };
// Crowd near the primary observer so Top-K competes for real. Primary observer
// is team 0 (no forced set) so the K cap and h_bonus story is visible; a few
// far-away team-6 members demonstrate forced visibility ignoring distance.
const OX = 900, OY = 900;
for (let i = 0; i < total; i++) {
  let x, y;
  if (i < obsN) {
    x = OX + Math.floor((rand() - 0.5) * 160);
    y = OY + Math.floor((rand() - 0.5) * 160);
  } else if (i < 400) {
    // dense crowd around the primary observer: K cap churns, hysteresis damps
    const r = 40 + rand() * 320;
    const a = rand() * Math.PI * 2;
    x = Math.round(OX + Math.cos(a) * r);
    y = Math.round(OY + Math.sin(a) * r);
  } else {
    x = Math.floor(rand() * MAP);
    y = Math.floor(rand() * MAP);
  }
  // Primary observer #1 is team 6 so forced visibility (ignores distance,
  // bypasses K) and K-capped normal candidates are both visible in one view.
  // Crowd near the observer is mostly team 0; a sparse set of far team-6
  // members proves the distance-free forced set.
  let team;
  if (i === 0) team = 6;
  else if (i < obsN) team = 0;
  else if (i < 400) team = (Math.floor(rand() * 10) === 0) ? 6 : 0;
  else team = [0, 0, 0, 7, 8][Math.floor(rand() * 5)];
  // ~10 far team-6 members well outside r_out to show forced visibility
  if (i >= 400 && i < 410) { team = 6; x = OX + 480 + Math.floor(rand() * 360); y = OY + Math.floor((rand() - 0.5) * 700); }
  entities.push({
    id: nextId(), x: Math.min(MAP, Math.max(0, x)), y: Math.min(MAP, Math.max(0, y)),
    is_observer: i < obsN,
    team_id: team,
    phase_mask: i < obsN ? 7 : masks[Math.floor(rand() * masks.length)],
    stealth: i < obsN ? false : rand() < 0.12,
    detect_stealth: i < obsN ? true : rand() < 0.2,
    priority: Math.floor(rand() * 100),
  });
}
const ticks = [];
let spawned = andDespawned = 0;
for (let t = 0; t < T; t++) {
  const ev = [];
  const m = 1 + Math.floor(rand() * 8);
  const alive = [];
  for (const e of entities) if (e.alive !== false) alive.push(e);
  for (let k = 0; k < m; k++) {
    if (!alive.length) break;
    const pick = alive[Math.floor(rand() * alive.length)];
    const roll = rand();
    if (roll < 0.58) {
      // drift around the ring: toggle between inside r_in and the hysteresis band
      ev.push({ op: 'move', id: pick.id,
        x: Math.max(0, Math.min(MAP, pick.x + Math.floor((rand() - 0.5) * 60))),
        y: Math.max(0, Math.min(MAP, pick.y + Math.floor((rand() - 0.5) * 60))) });
    } else if (roll < 0.68) {
      ev.push({ op: 'set_phase', id: pick.id, phase_mask: masks[Math.floor(rand() * masks.length)] });
    } else if (roll < 0.76) {
      ev.push({ op: 'set_stealth', id: pick.id, stealth: !pick.stealth });
    } else if (roll < 0.83) {
      ev.push({ op: 'set_detect', id: pick.id, detect_stealth: !pick.detect_stealth });
    } else if (roll < 0.90) {
      ev.push({ op: 'set_team', id: pick.id, team_id: teams[Math.floor(rand() * teams.length)] });
    } else if (roll < 0.94) {
      ev.push({ op: 'set_priority', id: pick.id, priority: Math.floor(rand() * 100) });
    } else if (roll < 0.975 && entities.length < 2000) {
      const e = {
        id: nextId(), x: Math.floor(rand() * MAP), y: Math.floor(rand() * MAP),
        is_observer: false, team_id: teams[Math.floor(rand() * teams.length)],
        phase_mask: masks[Math.floor(rand() * masks.length)],
        stealth: rand() < 0.12, detect_stealth: rand() < 0.2,
        priority: Math.floor(rand() * 100),
      };
      entities.push(e); alive.push(e); spawned++;
      ev.push({ op: 'spawn', ...e });
    } else {
      const v = alive.find(x => !x.is_observer && x.alive !== false);
      if (v) { v.alive = false; andDespawned++; ev.push({ op: 'despawn', id: v.id }); }
    }
  }
  ticks.push({ tick: t, events: ev });
}
const input = {
  map_size: MAP,
  params: { r_in: 90, r_out: 140, cap_k: 24, h_bonus: 8 },
  initial_entities: entities,
  ticks,
};
fs.writeFileSync(__dirname + '/../src/demo_crowd.json', JSON.stringify(input));
console.log('wrote demo_crowd.json', 'entities', entities.length, 'ticks', T, 'spawned', spawned, 'despawned', andDespawned);
