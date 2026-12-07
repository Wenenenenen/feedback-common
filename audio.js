// 试听引擎：WebAudio 实时合成。
// 关键：调律/等律模式下，同一音编号跨槽共用一个 OscillatorNode（在该编号
// 首个槽的起点 start，在其最后一个槽的终点 stop），频率恒定、正弦起点相位 0，
// 因此跨槽长音相位连续，不会在和弦边界重新起振或变调。
// naive 模式按槽重建声部，用来听“逐槽最纯”的跳变错误。

import { freqFor } from './tuning-core.js';

export class AuditionPlayer {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.comp = null;
    this.timer = null;
    this.raf = null;
    this.allOscs = new Set();
    this.active = new Map(); // 音编号 -> OscillatorNode（跨槽延续）
    this.playing = false;
    this.mode = 'tuned';
    this.volume = 0.8;
    this.solution = null;
    this.naiveSeq = null;
    this.nextSlot = 0;
    this.baseCtxTime = 0;   // AudioContext 时间轴上 fromSlot 起点对应的时刻
    this.offsetMs = 0;      // fromSlot 的起始毫秒（全曲时间）
    this.totalMs = 0;
    this.fromSlot = 0;
    this.onTick = null;
    this.onEnd = null;
    this.onState = null;
    this._ended = false;
  }

  get sampleRate() { return this.ctx ? this.ctx.sampleRate : null; }

  async play(solution, mode, opts = {}) {
    this.stop();
    const { fromSlot = 0, naiveSequence = null, onTick = null, onEnd = null, onState = null } = opts;
    this.solution = solution;
    this.mode = mode;
    this.naiveSeq = naiveSequence;
    this.onTick = onTick;
    this.onEnd = onEnd;
    this.onState = onState;
    this.fromSlot = Math.max(0, Math.min(fromSlot, solution.N - 1));
    this.offsetMs = solution.slots[this.fromSlot].startMs;
    this.totalMs = solution.totalMs || solution.slots[solution.slots.length - 1].endMs;
    this._ended = false;

    const AC = window.AudioContext || window.webkitAudioContext;
    let ctx;
    try {
      ctx = new AC({ sampleRate: 48000 }); // 优先 48kHz（约定）
    } catch (_) {
      ctx = new AC();
    }
    this.ctx = ctx;
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch (_) { /* 点击手势下通常已运行 */ }
    }

    this.comp = ctx.createDynamicsCompressor();
    this.comp.threshold.value = -16;
    this.comp.knee.value = 18;
    this.comp.ratio.value = 10;
    this.comp.attack.value = 0.003;
    this.comp.release.value = 0.25;
    this.master = ctx.createGain();
    this.master.gain.value = this.volume * 0.28; // 每音等幅 1，总混音先压低再经压缩
    this.master.connect(this.comp);
    this.comp.connect(ctx.destination);

    this.baseCtxTime = ctx.currentTime + 0.12;
    this.nextSlot = this.fromSlot;
    this.playing = true;
    this._emitState();

    // 前瞻调度：每 25ms 检查，把未来 0.25s 内的槽排上精确音频时间。
    this.timer = setInterval(() => this._scheduleAhead(), 25);
    this._scheduleAhead();
    this._tickFrame();
  }

  setVolume(v) {
    this.volume = v;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(v * 0.28, this.ctx.currentTime, 0.02);
    }
  }

  _slotCtxTime(i) {
    return this.baseCtxTime + (this.solution.slots[i].startMs - this.offsetMs) / 1000;
  }
  _slotEndCtxTime(i) {
    return this.baseCtxTime + (this.solution.slots[i].endMs - this.offsetMs) / 1000;
  }

  _makeOsc(key, offsetCents, tStart) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = freqFor(key, offsetCents); // 起点相位 0（sine 振荡器初始相位为 0）
    osc.connect(this.master);
    osc.start(tStart);
    // 停止时刻由调用方按声部 run 的终点调度（跨槽延续声部只在其最后一槽停止）。
    this.allOscs.add(osc);
    osc.onended = () => { this.allOscs.delete(osc); };
    return osc;
  }

  _scheduleAhead() {
    if (!this.playing || !this.ctx) return;
    const LOOKAHEAD = 0.25;
    while (this.nextSlot < this.solution.N) {
      const i = this.nextSlot;
      const tStart = this._slotCtxTime(i);
      if (tStart > this.ctx.currentTime + LOOKAHEAD) break;
      this._scheduleSlot(i, tStart, this._slotEndCtxTime(i));
      this.nextSlot++;
    }
  }

  _scheduleSlot(i, tStart, tEnd) {
    const slot = this.solution.slots[i];
    if (this.mode === 'naive') {
      // 错误示范：每个音在本槽独立起振，延续音也不共享振荡器。
      const c = this.naiveSeq ? this.naiveSeq[i] : slot.globalOffset;
      for (const n of slot.notes) {
        const osc = this._makeOsc(n.key, c + n.rel, tStart);
        try { osc.stop(tEnd + 0.002); } catch (_) { /* noop */ }
      }
      return;
    }
    // tuned / et：按音编号共享跨槽振荡器。
    const nextIds = i + 1 < this.solution.N ? new Set(this.solution.slots[i + 1].notes.map((n) => n.id)) : null;
    for (const n of slot.notes) {
      if (this.active.has(n.id)) continue; // 延续音：原振荡器继续，相位/频率不变
      const offset = this.mode === 'et' ? 0 : n.actual;
      const osc = this._makeOsc(n.key, offset, tStart);
      this.active.set(n.id, osc);
    }
    // 本槽结束后不再出现的编号，在其 run 终点（本槽末）精确停止。
    for (const [id, osc] of [...this.active]) {
      if (!nextIds || !nextIds.has(id)) {
        try { osc.stop(tEnd + 0.002); } catch (_) { /* 已停止 */ }
        this.active.delete(id);
      }
    }
  }

  _tickFrame() {
    if (!this.playing || !this.ctx) return;
    const now = this.ctx.currentTime;
    const elapsedMs = this.offsetMs + Math.max(0, (now - this.baseCtxTime) * 1000);
    const clamped = Math.min(elapsedMs, this.totalMs);
    let slotIndex = this.fromSlot;
    const sl = this.solution.slots;
    for (let i = this.fromSlot; i < this.solution.N; i++) {
      if (sl[i].startMs <= clamped + 0.5) slotIndex = i;
      else break;
    }
    const span = this.totalMs - this.offsetMs;
    const progress = span > 0 ? Math.min(1, Math.max(0, (clamped - this.offsetMs) / span)) : 1;
    if (this.onTick) this.onTick({ timeMs: clamped, progress, slotIndex, sampleRate: this.ctx.sampleRate });

    const endAt = this.baseCtxTime + (this.totalMs - this.offsetMs) / 1000 + 0.05;
    if (now >= endAt) {
      this._finish();
      return;
    }
    this.raf = requestAnimationFrame(() => this._tickFrame());
  }

  _finish() {
    if (this._ended) return;
    this._ended = true;
    const cb = this.onEnd;
    this._teardownContext();
    this.playing = false;
    this._emitState();
    if (cb) cb();
  }

  stop() {
    if (!this.ctx && !this.playing) return;
    this._teardownContext();
    this.playing = false;
    this._ended = true;
    this._emitState();
  }

  _teardownContext() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = null; }
    for (const osc of this.allOscs) {
      try { osc.onended = null; osc.stop(); } catch (_) { /* 未启动或已停 */ }
      try { osc.disconnect(); } catch (_) { /* noop */ }
    }
    this.allOscs.clear();
    this.active.clear();
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      try { ctx.close().catch(() => {}); } catch (_) { /* noop */ }
    }
    this.master = null;
    this.comp = null;
  }

  _emitState() {
    if (this.onState) this.onState({ playing: this.playing, mode: this.mode, sampleRate: this.sampleRate });
  }
}
