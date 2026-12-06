/* Naive reference simulator, deliberately written independently from engine.js:
 * - recomputes speed from scratch every time (no incremental sums)
 * - re-derives min AV by materializing each d/v quotient
 * - keeps the zero queue as a plain array with full filtering
 * Used only by tests to cross-check the optimized engine.
 */
'use strict';
const { Frac } = require('../engine.js');

function floorDiv(n, d) {
  let q = n / d;
  if (n % d !== 0n && n < 0n) q -= 1n;
  return q;
}

class RefSim {
  constructor(data) {
    this.track = BigInt(data.track_length === undefined ? 10000 : data.track_length);
    this.maxSteps = Math.min(5000, Number(data.max_steps === undefined ? 5000 : data.max_steps));
    this.T = new Frac(0n, 1n);
    this.c = new Map();
    for (const ch of data.characters.slice(0, 16)) {
      this.c.set(ch.id, {
        id: ch.id,
        base: BigInt(ch.base_speed),
        d: new Frac(BigInt(ch.initial_distance === undefined ? this.track : ch.initial_distance), 1n),
        buffs: [],
        def: ch.default_skill || { name: 'basic', effects: [] },
      });
      for (const b of (ch.initial_buffs || [])) this.addBuff(ch.id, b, false);
    }
    this.zero = [];
    this.fifo = [];
    this.script = data.script_actions || [];
    this.pending = (data.interrupts || []).filter((x) => x.after_step === 0);
    this.byStep = new Map();
    for (const it of (data.interrupts || [])) {
      if (it.after_step > 0) {
        if (!this.byStep.has(it.after_step)) this.byStep.set(it.after_step, []);
        this.byStep.get(it.after_step).push(it);
      }
    }
    this.n = 0;
    this.ordinary = 0;
    for (const ch of data.characters.slice(0, 16)) {
      if (this.c.get(ch.id).d.isZero() && !this.zero.includes(ch.id)) {
        this.zero.push(ch.id);
      }
    }
    this.zero.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  speed(id) {
    const ch = this.c.get(id);
    let pct = 0n, flat = 0n;
    for (const b of ch.buffs) {
      if (b.kind === 'speed_pct') pct += b.value;
      else if (b.kind === 'speed_flat') flat += b.value;
    }
    const v = floorDiv(ch.base * (10000n + pct), 10000n) + flat;
    return v < 1n ? 1n : v;
  }

  addBuff(id, b, fresh) {
    const ch = this.c.get(id);
    ch.buffs = ch.buffs.filter((x) => x.buff_id !== b.buff_id);
    ch.buffs.push({ buff_id: b.buff_id, kind: b.kind, value: BigInt(b.value), turns: Number(b.turns), fresh });
  }

  removeBuff(id, buffId) {
    const ch = this.c.get(id);
    ch.buffs = ch.buffs.filter((x) => x.buff_id !== buffId);
  }

  removeKind(id, kind) {
    const ch = this.c.get(id);
    ch.buffs = ch.buffs.filter((x) => x.kind !== kind);
  }

  hasFreeze(id) {
    return this.c.get(id).buffs.some((b) => b.kind === 'freeze');
  }

  gauge(by, id, type, bp) {
    const ch = this.c.get(id);
    const delta = new Frac(this.track * BigInt(bp), 10000n);
    if (type === 'advance') {
      let nd = ch.d.sub(delta);
      if (nd.isNeg()) nd = new Frac(0n, 1n);
      const wasZero = ch.d.isZero();
      ch.d = nd;
      if (!wasZero && nd.isZero() && !this.zero.includes(id)) this.zero.push(id);
    } else {
      ch.d = ch.d.add(delta);
      if (this.zero.includes(id) && ch.d.isNeg() === false && ch.d.n > 0n) {
        this.zero = this.zero.filter((x) => x !== id);
      }
    }
  }

  skill(sk, actor, normal, staged) {
    for (const e of sk.effects || []) {
      if (e.type === 'advance' || e.type === 'delay') {
        if (normal && e.target === actor) staged.push(e);
        else this.gauge(actor, e.target, e.type, e.bp);
      } else if (e.type === 'add_buff') {
        this.addBuff(e.target, e, normal && e.target === actor);
      } else if (e.type === 'remove_buff') {
        if (e.buff_id !== undefined) this.removeBuff(e.target, e.buff_id);
        if (e.kind !== undefined) this.removeKind(e.target, e.kind);
      } else if (e.type === 'trigger_followup') {
        this.fifo.push({ actor: e.actor, skill: e.skill });
      } else throw new Error('bad effect ' + e.type);
    }
  }

  tick(id) {
    const ch = this.c.get(id);
    const keep = [];
    for (const b of ch.buffs) {
      if (b.fresh) { keep.push(b); continue; }
      b.turns -= 1;
      if (b.turns > 0) keep.push(b);
    }
    ch.buffs = keep;
    for (const b of ch.buffs) b.fresh = false;
  }

  advance() {
    const ids = [...this.c.keys()];
    let best = null, bestId = null;
    for (const id of ids) {
      const ch = this.c.get(id);
      if (ch.d.n === 0n) continue;
      const av = ch.d.divInt(Number(this.speed(id)));
      if (best === null || av.cmp(best) < 0) { best = av; bestId = id; }
    }
    if (best === null) return new Frac(0n, 1n);
    this.T = this.T.add(best);
    const hits = [];
    for (const id of ids) {
      const ch = this.c.get(id);
      if (ch.d.n === 0n) continue;
      const v = this.speed(id);
      let nd = ch.d.sub(best.mulInt(Number(v)));
      if (nd.isNeg()) nd = new Frac(0n, 1n);
      ch.d = nd;
      if (nd.n === 0n) hits.push(id);
    }
    hits.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const id of hits) if (!this.zero.includes(id)) this.zero.push(id);
    return best;
  }

  nextScript(actor, idx) {
    for (const a of this.script) {
      if (a.turn_index === idx && a.actor_id === actor) return a.skill;
    }
    return this.c.get(actor).def;
  }

  step() {
    if (this.n >= this.maxSteps) return null;
    let kind, actor, dt = new Frac(0n, 1n), skillName = null;
    if (this.pending.length) {
      const it = this.pending.shift();
      kind = 'interrupt'; actor = it.actor_id; skillName = it.skill.name || 'interrupt';
      this.skill(it.skill, actor, false, []);
    } else if (this.fifo.length) {
      const fu = this.fifo.shift();
      kind = 'followup'; actor = fu.actor; skillName = fu.skill.name || 'followup';
      this.skill(fu.skill, actor, false, []);
    } else {
      kind = 'normal';
      if (this.zero.length === 0) dt = this.advance();
      actor = this.zero.shift();
      this.ordinary += 1;
      if (this.hasFreeze(actor)) {
        kind = 'frozen_skip';
        this.removeKind(actor, 'freeze');
        this.c.get(actor).d = new Frac(this.track, 2n);
        this.tick(actor);
      } else {
        const sk = this.nextScript(actor, this.ordinary);
        skillName = sk.name || 'default';
        const staged = [];
        this.skill(sk, actor, true, staged);
        this.tick(actor);
        this.c.get(actor).d = new Frac(this.track, 1n);
        for (const s of staged) this.gauge(actor, actor, s.type, s.bp);
      }
    }
    this.n += 1;
    const attached = this.byStep.get(this.n);
    if (attached) { for (const it of attached) this.pending.push(it); this.byStep.delete(this.n); }
    const snapshot = {
      characters: [...this.c.keys()].map((id) => {
        const ch = this.c.get(id);
        const v = this.speed(id);
        const buffs = ch.buffs.map((b) => ({ buff_id: b.buff_id, kind: b.kind, value: Number(b.value), turns: b.turns }));
        buffs.sort((a, b) => (a.buff_id < b.buff_id ? -1 : a.buff_id > b.buff_id ? 1 : 0));
        return { id, d_exact: ch.d.toString(), speed: Number(v), av_exact: ch.d.divInt(Number(v)).toString(), buffs };
      }),
      zero_queue: this.zero.slice(),
      followup_queue: this.fifo.map((f) => f.actor),
    };
    return { step: this.n, kind, actor_id: actor, skill_name: skillName, time_exact: this.T.toString(), dt_exact: dt.toString(), snapshot };
  }
}

module.exports = { RefSim };
