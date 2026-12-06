/* Naive reference implementation of the spec, used only to cross-check the
 * grid-based engine. Deliberately O(observers * entities) per tick. */
'use strict';

function loadInput(input) {
  const mapSize = input.map_size;
  const p = input.params;
  const rIn2 = p.r_in * p.r_in;
  const rOut2 = p.r_out * p.r_out;
  const K = p.cap_k;
  const bonus = p.h_bonus;

  const ents = new Map();
  for (const e of input.initial_entities) {
    ents.set(e.id, {
      id: e.id, x: e.x, y: e.y, is_observer: !!e.is_observer,
      team_id: e.team_id, phase_mask: e.phase_mask,
      stealth: !!e.stealth, detect_stealth: !!e.detect_stealth,
      priority: e.priority, alive: true,
    });
  }
  let prev = new Map();
  const out = [];

  const T = input.ticks.length;
  for (let t = 0; t < T; t++) {
    for (const ev of input.ticks[t].events) {
      const id = ev.id;
      const e = ents.get(id);
      switch (ev.op) {
        case 'move': e.x = ev.x; e.y = ev.y; break;
        case 'set_phase': e.phase_mask = ev.phase_mask; break;
        case 'set_stealth': e.stealth = ev.stealth; break;
        case 'set_detect': e.detect_stealth = ev.detect_stealth; break;
        case 'set_team': e.team_id = ev.team_id; break;
        case 'set_priority': e.priority = ev.priority; break;
        case 'spawn':
          ents.set(id, {
            id, x: ev.x, y: ev.y, is_observer: !!ev.is_observer,
            team_id: ev.team_id, phase_mask: ev.phase_mask,
            stealth: !!ev.stealth, detect_stealth: !!ev.detect_stealth,
            priority: ev.priority, alive: true,
          });
          break;
        case 'despawn': e.alive = false; ents.delete(id); break;
        default: throw new Error('bad op ' + ev.op);
      }
    }

    const tickRec = { t, observers: {} };
    const obsNow = [...ents.values()].filter(e => e.alive && e.is_observer).sort((a, b) => a.id - b.id);
    for (const ob of obsNow) {
      const before = prev.get(ob.id) || new Set();
      const forced = new Set();
      const cand = [];
      for (const e of ents.values()) {
        if (!e.alive || e === ob) continue;
        if ((ob.phase_mask & e.phase_mask) === 0) continue;
        if (e.stealth && !ob.detect_stealth) continue;
        if (ob.team_id > 0 && e.team_id === ob.team_id) { forced.add(e.id); continue; }
        const dx = ob.x - e.x, dy = ob.y - e.y;
        const d2 = dx * dx + dy * dy;
        const was = before.has(e.id);
        const eff = e.priority + (was ? bonus : 0);
        if (was ? d2 <= rOut2 : d2 <= rIn2) cand.push({ id: e.id, eff, d2 });
      }
      cand.sort((a, b) => (b.eff - a.eff) || (a.d2 - b.d2) || (a.id - b.id));
      const cur = new Set(forced);
      for (let i = 0; i < Math.min(K, cand.length); i++) cur.add(cand[i].id);
      const leaves = [...before].filter(x => !cur.has(x)).sort((a, b) => a - b);
      const enters = [...cur].filter(x => !before.has(x)).sort((a, b) => a - b);
      tickRec.observers[ob.id] = { leave: leaves, enter: enters, visible: [...cur].sort((a, b) => a - b) };
      prev.set(ob.id, cur);
    }
    out.push(tickRec);
  }
  return out;
}

module.exports = { loadInput };
