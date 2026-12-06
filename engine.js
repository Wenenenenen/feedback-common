/*
 * Turn gauge engine — exact rational arithmetic (BigInt p/q), no floats.
 *
 * Implements the conventions in samples/turn-gauge-cases.zip::spec.md.
 * Works as a browser global (`TurnGauge`) and as a CommonJS module.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TurnGauge = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------------
  // Exact rational number p/q (q > 0, gcd(|p|, q) = 1).
  // ---------------------------------------------------------------------
  function gcdBig(a, b) {
    if (a < 0n) a = -a;
    while (b !== 0n) {
      const t = a % b;
      a = b;
      b = t;
    }
    return a;
  }

  class Frac {
    constructor(n, d) {
      if (d === undefined) d = 1n;
      if (d === 0n) throw new Error('rational denominator must be non-zero');
      if (d < 0n) {
        n = -n;
        d = -d;
      }
      if (n === 0n) {
        this.n = 0n;
        this.d = 1n;
        return;
      }
      const g = gcdBig(n < 0n ? -n : n, d);
      this.n = n / g;
      this.d = d / g;
    }

    add(o) {
      if (this.d === 1n && o.d === 1n) return new Frac(this.n + o.n, 1n);
      return new Frac(this.n * o.d + o.n * this.d, this.d * o.d);
    }
    sub(o) {
      if (this.d === 1n && o.d === 1n) return new Frac(this.n - o.n, 1n);
      return new Frac(this.n * o.d - o.n * this.d, this.d * o.d);
    }
    /** (this - other * k) with a single reduction pass. */
    subMulInt(other, k) {
      const kb = BigInt(k);
      if (other.d === 1n && this.d === 1n) return new Frac(this.n - other.n * kb, 1n);
      return new Frac(this.n * other.d - other.n * kb * this.d, this.d * other.d);
    }
    /** this * k as a rational, reduced. */
    mulInt(k) {
      const kb = BigInt(k);
      if (this.d === 1n) return new Frac(this.n * kb, 1n);
      const g = gcdBig(this.d, kb < 0n ? -kb : kb);
      return new Frac(this.n * (kb / g), this.d / g);
    }
    divInt(k) {
      const kb = BigInt(k);
      if (kb === 0n) throw new Error('division by zero');
      return new Frac(this.n, this.d * kb);
    }
    neg() {
      return new Frac(-this.n, this.d);
    }
    cmp(o) {
      const v = this.n * o.d - o.n * this.d;
      return v < 0n ? -1 : v > 0n ? 1 : 0;
    }
    eq(o) {
      return this.n === o.n && this.d === o.d;
    }
    isZero() {
      return this.n === 0n;
    }
    isPos() {
      return this.n > 0n;
    }
    isNeg() {
      return this.n < 0n;
    }
    toString() {
      return this.d === 1n ? String(this.n) + '/1' : String(this.n) + '/' + String(this.d);
    }
    toDisplay() {
      return this.d === 1n ? String(this.n) : String(this.n) + '/' + String(this.d);
    }
    /** Exact rational converted to a rounded decimal string (display only). */
    toDecimal(places) {
      places = places === undefined ? 6 : places;
      const neg = this.n < 0n;
      const abs = neg ? -this.n : this.n;
      const scale = 10n ** BigInt(places);
      let scaled = (abs * scale) / this.d;
      const rem = (abs * scale) % this.d;
      if (rem * 2n >= this.d) scaled += 1n;
      let s = String(scaled);
      if (places > 0) {
        while (s.length <= places) s = '0' + s;
        s = s.slice(0, s.length - places) + '.' + s.slice(s.length - places);
        s = s.replace(/\.?0+$/, '');
      }
      if (s === '' || s === '-0') s = '0';
      return (neg ? '-' : '') + s;
    }
  }

  const ZERO = new Frac(0n, 1n);

  function floorDiv(n, d) {
    // d > 0, floor division for signed BigInt
    const q = n / d;
    const r = n % d;
    if (r !== 0n && n < 0n) return q - 1n;
    return q;
  }

  function asciiCompare(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  const SKILL_EFFECT_TYPES = new Set([
    'advance', 'delay', 'add_buff', 'remove_buff', 'trigger_followup',
  ]);

  class TurnGaugeEngine {
    constructor(data, options) {
      options = options || {};
      if (!data || typeof data !== 'object') throw new Error('case data must be an object');
      this.data = data;
      this.trackLength = BigInt(data.track_length === undefined ? 10000 : data.track_length);
      if (this.trackLength <= 0n) throw new Error('track_length must be a positive integer');

      const rawMax = data.max_steps === undefined ? 5000 : data.max_steps;
      this.maxStepsRequested = rawMax;
      this.maxSteps = Math.max(0, Math.min(5000, Number(rawMax)));

      this.T = ZERO;
      this.stepsExecuted = 0;
      this.ordinaryTurnCount = 0;
      this.zeroQueue = [];
      this.zeroSet = new Set();
      this.followupQueue = [];
      this.chars = new Map();
      this.charOrder = [];
      this.scriptIndex = new Map();
      this.scriptActions = [];
      this.interruptMap = new Map();
      this.interruptBuffer = [];
      this.notes = [];
      this.warnings = [];
      this._events = [];

      const charsIn = data.characters || [];
      if (charsIn.length > 16) { this.notes.push('characters truncated to 16 (spec limit)'); this.warnings.push('角色超过 16 名，仅加载前 16 名。'); }
      for (const ch of charsIn.slice(0, 16)) {
        if (!ch || typeof ch.id !== 'string' || ch.id === '') {
          throw new Error('each character needs a non-empty string id');
        }
        if (this.chars.has(ch.id)) throw new Error('duplicate character id: ' + ch.id);
        const baseSpeed = BigInt(ch.base_speed);
        if (baseSpeed <= 0n) throw new Error('base_speed must be positive for ' + ch.id);
        const distRaw = ch.initial_distance === undefined ? this.trackLength : BigInt(ch.initial_distance);
        if (distRaw < 0n) throw new Error('initial_distance must be >= 0 for ' + ch.id);
        const c = {
          id: ch.id,
          baseSpeed: baseSpeed,
          d: new Frac(distRaw, 1n),
          v: 1n,
          buffs: new Map(),
          pctSum: 0n,
          flatSum: 0n,
          freezeCount: 0,
          defaultSkill: ch.default_skill || { name: 'basic', effects: [] },
        };
        this.chars.set(ch.id, c);
        this.charOrder.push(ch.id);
        for (const b of (ch.initial_buffs || [])) {
          this._addBuff(c, b, false);
        }
        this._recomputeSpeed(c);
      }

      const initialZeros = [];
      for (const id of this.charOrder) {
        if (this.chars.get(id).d.isZero()) initialZeros.push(id);
      }
      initialZeros.sort(asciiCompare);
      for (const id of initialZeros) this._enqueueZero(id);

      const scripts = data.script_actions || [];
      if (scripts.length > 5000) { this.notes.push('script_actions truncated to 5000 (spec limit)'); this.warnings.push('指令超过 5000 条，仅加载前 5000 条。'); }
      for (const a of scripts.slice(0, 5000)) {
        if (!a || !Number.isInteger(a.turn_index) || typeof a.actor_id !== 'string' || !a.skill) {
          throw new Error('invalid script_action entry');
        }
        this.scriptActions.push({ turn_index: a.turn_index, actor_id: a.actor_id, skill: a.skill });
        const key = a.turn_index + '\u0000' + a.actor_id;
        // First declaration for a (turn, actor) pair wins.
        if (!this.scriptIndex.has(key)) this.scriptIndex.set(key, a.skill);
      }

      const interrupts = data.interrupts || [];
      let interruptOrder = 0;
      for (const it of interrupts) {
        if (!it || !Number.isInteger(it.after_step) || it.after_step < 0 ||
            typeof it.actor_id !== 'string' || !it.skill) {
          throw new Error('invalid interrupt entry');
        }
        if (!this.chars.has(it.actor_id)) throw new Error('interrupt actor unknown: ' + it.actor_id);
        const entry = { after_step: it.after_step, actor_id: it.actor_id, skill: it.skill, _order: interruptOrder++ };
        if (it.after_step === 0) {
          this.interruptBuffer.push(entry);
        } else {
          if (!this.interruptMap.has(it.after_step)) this.interruptMap.set(it.after_step, []);
          this.interruptMap.get(it.after_step).push(entry);
        }
      }

      this._validateSkills();
    }

    _validateSkills() {
      const stack = [];
      const check = (skill, where) => {
        if (!skill || !Array.isArray(skill.effects)) throw new Error('skill effects missing at ' + where);
        for (const eff of skill.effects) {
          if (!eff || !SKILL_EFFECT_TYPES.has(eff.type)) throw new Error('unknown effect type at ' + where);
          if (eff.type === 'advance' || eff.type === 'delay') {
            if (!this.chars.has(eff.target)) throw new Error('unknown target ' + eff.target + ' at ' + where);
            if (!Number.isInteger(eff.bp) || eff.bp <= 0) throw new Error('bp must be a positive integer at ' + where);
          } else if (eff.type === 'add_buff') {
            if (!this.chars.has(eff.target)) throw new Error('unknown target ' + eff.target + ' at ' + where);
            if (typeof eff.buff_id !== 'string' || eff.buff_id === '') throw new Error('buff_id required at ' + where);
            if (!['speed_pct', 'speed_flat', 'freeze'].includes(eff.kind)) throw new Error('unknown buff kind at ' + where);
            if (!Number.isInteger(eff.value)) throw new Error('buff value must be integer at ' + where);
            if (!Number.isInteger(eff.turns) || eff.turns <= 0) throw new Error('buff turns must be positive integer at ' + where);
          } else if (eff.type === 'remove_buff') {
            if (!this.chars.has(eff.target)) throw new Error('unknown target ' + eff.target + ' at ' + where);
            if (typeof eff.buff_id !== 'string' && typeof eff.kind !== 'string') throw new Error('remove_buff needs buff_id or kind');
          } else if (eff.type === 'trigger_followup') {
            if (!this.chars.has(eff.actor)) throw new Error('unknown followup actor ' + eff.actor);
            stack.push({ skill: eff.skill, where: where + '/followup' });
          }
        }
      };
      for (const c of this.chars.values()) check(c.defaultSkill, 'default_skill[' + c.id + ']');
      for (const a of this.scriptActions) check(a.skill, 'script_action[' + a.turn_index + ',' + a.actor_id + ']');
      for (const it of this.interruptBuffer) check(it.skill, 'interrupt[' + it.after_step + ']');
      for (const list of this.interruptMap.values()) for (const it of list) check(it.skill, 'interrupt[' + it.after_step + ']');
      while (stack.length) {
        const cur = stack.pop();
        check(cur.skill, cur.where);
      }
    }

    _recomputeSpeed(c) {
      const scaled = c.baseSpeed * (10000n + c.pctSum);
      const floored = floorDiv(scaled, 10000n);
      let v = floored + c.flatSum;
      if (v < 1n) v = 1n;
      c.v = v;
    }

    _addBuff(c, b, fresh) {
      if (!b || typeof b.buff_id !== 'string' || b.buff_id === '') throw new Error('buff_id required');
      if (!['speed_pct', 'speed_flat', 'freeze'].includes(b.kind)) throw new Error('unknown buff kind ' + b.kind);
      if (!Number.isInteger(b.value)) throw new Error('buff value must be integer');
      const turns = Number(b.turns);
      if (!Number.isInteger(turns) || turns <= 0) throw new Error('buff turns must be positive integer');
      const entry = { id: b.buff_id, kind: b.kind, value: BigInt(b.value), turns: turns, fresh: !!fresh };
      const prev = c.buffs.get(b.buff_id);
      if (prev) this._unapplyBuff(c, prev);
      c.buffs.set(b.buff_id, entry);
      this._applyBuffSums(c, entry);
    }

    _applyBuffSums(c, b) {
      if (b.kind === 'speed_pct') { c.pctSum += b.value; this._recomputeSpeed(c); }
      else if (b.kind === 'speed_flat') { c.flatSum += b.value; this._recomputeSpeed(c); }
      else if (b.kind === 'freeze') { c.freezeCount += 1; }
    }

    _unapplyBuff(c, b) {
      if (b.kind === 'speed_pct') { c.pctSum -= b.value; this._recomputeSpeed(c); }
      else if (b.kind === 'speed_flat') { c.flatSum -= b.value; this._recomputeSpeed(c); }
      else if (b.kind === 'freeze') { c.freezeCount -= 1; }
    }

    _removeBuff(c, buffId) {
      const prev = c.buffs.get(buffId);
      if (!prev) return;
      c.buffs.delete(buffId);
      this._unapplyBuff(c, prev);
    }

    _removeBuffKind(c, kind) {
      const removed = [];
      for (const [id, b] of c.buffs) {
        if (b.kind === kind) { c.buffs.delete(id); removed.push(b); }
      }
      if (removed.length === 0) return;
      for (const b of removed) this._unapplyBuff(c, b);
    }

    _enqueueZero(id) {
      if (this.zeroSet.has(id)) return;
      this.zeroSet.add(id);
      this.zeroQueue.push(id);
      this._events.push({ event: 'zero_enqueue', target: id, zero_queue: this.zeroQueue.slice() });
    }

    _removeZero(id) {
      if (!this.zeroSet.has(id)) return;
      this.zeroSet.delete(id);
      const i = this.zeroQueue.indexOf(id);
      if (i >= 0) this.zeroQueue.splice(i, 1);
      this._events.push({ event: 'zero_dequeue', target: id, reason: 'delayed_off_zero', zero_queue: this.zeroQueue.slice() });
    }

    _applyGauge(actorForTurn, targetId, type, bp, opts) {
      opts = opts || {};
      const c = this.chars.get(targetId);
      if (!c) throw new Error('unknown character ' + targetId);
      const before = c.d;
      const delta = new Frac(this.trackLength * BigInt(bp), 10000n);
      if (type === 'advance') {
        const wasZero = c.d.isZero();
        let nd = c.d.sub(delta);
        if (nd.isNeg()) nd = ZERO;
        c.d = nd;
        this._events.push({ event: 'advance', by: actorForTurn, target: targetId, bp: bp, from_exact: before.toString(), to_exact: nd.toString(), clamped: nd.isZero() && nd.cmp(before.sub(delta)) !== 0, staged: !!opts.staged });
        if (!wasZero && nd.isZero()) this._enqueueZero(targetId);
      } else {
        c.d = c.d.add(delta);
        this._events.push({ event: 'delay', by: actorForTurn, target: targetId, bp: bp, from_exact: before.toString(), to_exact: c.d.toString(), staged: !!opts.staged });
        if (this.zeroSet.has(targetId) && c.d.isPos()) this._removeZero(targetId);
      }
    }

    _executeSkill(skill, actorId, normalTurn, staged) {
      if (!skill) return;
      const effects = skill.effects || [];
      for (const eff of effects) {
        switch (eff.type) {
          case 'advance':
          case 'delay': {
            if (normalTurn && eff.target === actorId) {
              // Self gauge changes in one's own ordinary turn are staged until
              // after d is reset to the full track.
              staged.push({ type: eff.type, bp: eff.bp });
            } else {
              this._applyGauge(actorId, eff.target, eff.type, eff.bp);
            }
            break;
          }
          case 'add_buff': {
            const target = this.chars.get(eff.target);
            if (!target) throw new Error('unknown character ' + eff.target);
            const fresh = normalTurn && eff.target === actorId;
            this._addBuff(target, eff, fresh);
            this._events.push({ event: 'buff_add', by: actorId, target: eff.target, buff_id: eff.buff_id, kind: eff.kind, value: eff.value, turns: eff.turns, fresh: fresh });
            break;
          }
          case 'remove_buff': {
            const target = this.chars.get(eff.target);
            if (!target) throw new Error('unknown character ' + eff.target);
            if (typeof eff.buff_id === 'string') this._removeBuff(target, eff.buff_id);
            if (typeof eff.kind === 'string') this._removeBuffKind(target, eff.kind);
            this._events.push({ event: 'buff_remove', by: actorId, target: eff.target, buff_id: eff.buff_id || null, kind: eff.kind || null });
            break;
          }
          case 'trigger_followup': {
            if (!this.chars.has(eff.actor)) throw new Error('unknown character ' + eff.actor);
            this.followupQueue.push({ actor_id: eff.actor, skill: eff.skill });
            this._events.push({ event: 'followup_queued', by: actorId, actor: eff.actor, skill: eff.skill.name || 'followup' });
            break;
          }
          default:
            throw new Error('unknown effect type ' + eff.type);
        }
      }
    }

    /** End-of-ordinary-turn buff bookkeeping for the acting character. */
    _tickBuffs(c) {
      let speedChanged = false;
      const expired = [];
      for (const [id, b] of c.buffs) {
        if (b.fresh) continue;
        b.turns -= 1;
        if (b.turns <= 0) {
          b.turns = 0;
          c.buffs.delete(id);
          expired.push({ buff_id: id, kind: b.kind });
          if (b.kind === 'speed_pct' || b.kind === 'speed_flat' || b.kind === 'freeze') {
            this._unapplyBuff(c, b);
          }
        }
      }
      for (const b of c.buffs.values()) b.fresh = false;
      return expired;
    }

    /** Advance all characters by the minimum AV; returns dt. */
    _advanceTime() {
      let bestD = null, bestV = null;
      for (const id of this.charOrder) {
        const c = this.chars.get(id);
        if (c.d.isZero()) {
          // Defensive: a zero-distance character not queued should be queued,
          // not silently ignored.
          this._enqueueZero(id);
          continue;
        }
        if (bestD === null) {
          bestD = c.d;
          bestV = c.v;
        } else {
          // Compare d_i/v_i against d_best/v_best exactly by cross-multiplying.
          const cmp = c.d.n * bestD.d * bestV - bestD.n * c.d.d * c.v;
          if (cmp < 0n) { bestD = c.d; bestV = c.v; }
        }
      }
      const dt = bestD === null ? ZERO : bestD.divInt(bestV);
      if (!dt.isZero()) {
        this.T = this.T.add(dt);
        const newlyZero = [];
        for (const id of this.charOrder) {
          const c = this.chars.get(id);
          if (c.d.isZero()) continue;
          const nd = c.d.subMulInt(dt, c.v);
          c.d = nd.isNeg() ? ZERO : nd;
          if (c.d.isZero()) newlyZero.push(id);
        }
        newlyZero.sort(asciiCompare);
        for (const id of newlyZero) this._enqueueZero(id);
      }
      return dt;
    }

    _nextScriptSkill(actorId, ordinaryIndex) {
      const skill = this.scriptIndex.get(ordinaryIndex + '\u0000' + actorId);
      return skill || this.chars.get(actorId).defaultSkill;
    }

    _hasFreeze(c) {
      return c.freezeCount > 0;
    }

    _snapshot() {
      const chars = [];
      for (const id of this.charOrder) {
        const c = this.chars.get(id);
        const av = c.d.divInt(c.v);
        const buffs = [];
        for (const b of c.buffs.values()) {
          buffs.push({
            buff_id: b.id,
            kind: b.kind,
            value: Number(b.value),
            turns: b.turns,
          });
        }
        buffs.sort((x, y) => asciiCompare(x.buff_id, y.buff_id));
        chars.push({
          id: id,
          d_exact: c.d.toString(),
          speed: Number(c.v),
          av_exact: av.toString(),
          buffs: buffs,
        });
      }
      return {
        characters: chars,
        zero_queue: this.zeroQueue.slice(),
        followup_queue: this.followupQueue.map((f) => f.actor_id),
      };
    }

    /** Public read-only state snapshot (same shape as a step's snapshot). */
    snapshot() {
      return this._snapshot();
    }

    /**
     * Execute exactly one scheduled step (interrupt, followup, or ordinary turn).
     * Returns a record or null once max_steps is reached.
     */
    runStep(opts) {
      opts = opts || {};
      if (this.stepsExecuted >= this.maxSteps) return null;

      this._events = [];
      let kind, actorId, dt = ZERO, skillName = null;
      const pending = this.interruptBuffer;

      if (pending.length > 0) {
        const it = pending.shift();
        kind = 'interrupt';
        actorId = it.actor_id;
        skillName = it.skill.name || 'interrupt';
        this._events.push({ event: 'interrupt_fired', actor: actorId, skill: skillName, after_step: this.stepsExecuted });
        this._executeSkill(it.skill, actorId, false, []);
      } else if (this.followupQueue.length > 0) {
        const fu = this.followupQueue.shift();
        kind = 'followup';
        actorId = fu.actor_id;
        skillName = fu.skill.name || 'followup';
        this._events.push({ event: 'followup_fired', actor: actorId, skill: skillName });
        this._executeSkill(fu.skill, actorId, false, []);
      } else {
        kind = 'normal';
        actorId = null;

        if (this.zeroQueue.length === 0) {
          dt = this._advanceTime();
          this._events.push({ event: 'time_advance', dt_exact: dt.toString(), zero_queue: this.zeroQueue.slice() });
        }

        actorId = this.zeroQueue.shift();
        this.zeroSet.delete(actorId);
        const c = this.chars.get(actorId);
        this.ordinaryTurnCount += 1;

        if (this._hasFreeze(c)) {
          kind = 'frozen_skip';
          skillName = null;
          this._removeBuffKind(c, 'freeze');
          c.d = new Frac(this.trackLength, 2n);
          this._events.push({ event: 'frozen_release', actor: actorId, reentry_d_exact: c.d.toString() });
          this._tickBuffs(c);
          this._events.push({ event: 'buff_tick', actor: actorId, expired: [] });
        } else {
          const skill = this._nextScriptSkill(actorId, this.ordinaryTurnCount);
          skillName = skill && skill.name ? skill.name : 'default';
          const staged = [];
          this._executeSkill(skill, actorId, true, staged);

          const expired = this._tickBuffs(c);
          if (expired.length) this._events.push({ event: 'buff_tick', actor: actorId, expired: expired });
          c.d = new Frac(this.trackLength, 1n);
          this._events.push({ event: 'turn_reset', actor: actorId, d_exact: c.d.toString() });
          for (const s of staged) this._applyGauge(actorId, actorId, s.type, s.bp, { staged: true });
        }
      }

      this.stepsExecuted += 1;
      const stepNo = this.stepsExecuted;

      // Queue up interrupts attached to this just-finished step.
      const attached = this.interruptMap.get(stepNo);
      if (attached && attached.length) {
        for (const it of attached) this.interruptBuffer.push(it);
        this.interruptMap.delete(stepNo);
      }

      const record = {
        step: stepNo,
        kind: kind,
        actor_id: actorId,
        skill_name: skillName,
        ordinary_turn: kind === 'normal' || kind === 'frozen_skip' ? this.ordinaryTurnCount : null,
        time_exact: this.T.toString(),
        dt_exact: dt.toString(),
        events: this._events.slice(),
        snapshot: opts.withSnapshot === false ? null : this._snapshot(),
      };
      this.lastRecord = record;
      return record;
    }

    /** Run up to n steps; stops at max_steps. Returns records. */
    runSteps(n, opts) {
      const out = [];
      for (let i = 0; i < n; i++) {
        const rec = this.runStep(opts);
        if (!rec) break;
        out.push(rec);
      }
      return out;
    }

    /** Run every remaining step. */
    runAll(opts) {
      return this.runSteps(this.maxSteps, opts);
    }

    /**
     * Schedule a manual interrupt. afterStep must be >= stepsExecuted; when it
     * equals stepsExecuted the interrupt runs immediately before the next step.
     */
    scheduleInterrupt(afterStep, actorId, skill) {
      afterStep = Number(afterStep);
      if (!Number.isInteger(afterStep) || afterStep < this.stepsExecuted) {
        throw new Error('after_step must be an integer >= current step (' + this.stepsExecuted + ')');
      }
      if (!this.chars.has(actorId)) throw new Error('unknown interrupt actor ' + actorId);
      if (!skill || !Array.isArray(skill.effects)) throw new Error('skill must contain an effects array');
      const entry = { after_step: afterStep, actor_id: actorId, skill: skill, _order: 1e9 + afterStep };
      if (afterStep === this.stepsExecuted) {
        this.interruptBuffer.push(entry);
      } else {
        if (!this.interruptMap.has(afterStep)) this.interruptMap.set(afterStep, []);
        this.interruptMap.get(afterStep).push(entry);
      }
      return entry;
    }

    get currentStep() {
      return this.stepsExecuted;
    }

    get isFinished() {
      return this.stepsExecuted >= this.maxSteps;
    }

    /** Upcoming interrupt schedule (read-only view for the UI). */
    scheduledInterrupts() {
      const out = [];
      for (const it of this.interruptBuffer) {
        out.push({ after_step: this.stepsExecuted, actor_id: it.actor_id, skill: it.skill, pending: true });
      }
      for (const [step, list] of this.interruptMap) {
        for (const it of list) out.push({ after_step: step, actor_id: it.actor_id, skill: it.skill, pending: false });
      }
      out.sort((a, b) => a.after_step - b.after_step);
      return out;
    }

    clone() {
      const e = Object.create(TurnGaugeEngine.prototype);
      e.data = this.data;
      e.trackLength = this.trackLength;
      e.maxStepsRequested = this.maxStepsRequested;
      e.maxSteps = this.maxSteps;
      e.T = this.T;
      e.stepsExecuted = this.stepsExecuted;
      e.ordinaryTurnCount = this.ordinaryTurnCount;
      e.zeroQueue = this.zeroQueue.slice();
      e.zeroSet = new Set(this.zeroSet);
      e.followupQueue = this.followupQueue.map((f) => ({ actor_id: f.actor_id, skill: f.skill }));
      e.scriptIndex = this.scriptIndex;
      e.scriptActions = this.scriptActions;
      e.notes = this.notes.slice();
      e.warnings = this.warnings.slice();
      e.lastRecord = null;
      e.chars = new Map();
      e.charOrder = this.charOrder.slice();
      for (const [id, c] of this.chars) {
        const buffs = new Map();
        for (const [bid, b] of c.buffs) buffs.set(bid, { id: b.id, kind: b.kind, value: b.value, turns: b.turns, fresh: b.fresh });
        e.chars.set(id, {
          id: c.id,
          baseSpeed: c.baseSpeed,
          d: c.d, // Frac instances are immutable
          v: c.v,
          buffs: buffs,
          pctSum: c.pctSum,
          flatSum: c.flatSum,
          freezeCount: c.freezeCount,
          defaultSkill: c.defaultSkill,
        });
      }
      e.interruptMap = new Map();
      for (const [step, list] of this.interruptMap) {
        e.interruptMap.set(step, list.map((it) => ({ after_step: it.after_step, actor_id: it.actor_id, skill: it.skill, _order: it._order })));
      }
      e.interruptBuffer = this.interruptBuffer.map((it) => ({ after_step: it.after_step, actor_id: it.actor_id, skill: it.skill, _order: it._order }));
      e._events = [];
      return e;
    }

    /** Prediction from the current state (no new manual interrupts). */
    predictFuture(n) {
      n = n === undefined ? 20 : n;
      const clone = this.clone();
      const out = [];
      for (let i = 0; i < n; i++) {
        const rec = clone.runStep({ withSnapshot: true });
        if (!rec) break;
        out.push(rec);
      }
      return out;
    }
  }

  return { TurnGaugeEngine, Frac, gcdBig };
});
