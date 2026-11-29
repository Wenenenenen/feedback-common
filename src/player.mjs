// Web Audio 试听：阶梯保持弯音、等律音高
// 频率 = 440 * 2^((key-69 + 2*(code-8192)/8192) / 12)
// 跳转后在响音与弯音状态必须与从头播放到该刻一致：seek 直接按当前刻度重建所有在响音。

const CENTER = 8192;
const TICKS_PER_BEAT = 480;
const BEATS_PER_MIN = 120;
const SECONDS_PER_TICK = 60 / BEATS_PER_MIN / TICKS_PER_BEAT;

function codeAt(nt, tick) {
  // 不晚于 tick 的最后一码（阶梯保持）
  let code = nt.bend[0][1];
  for (const [t, c] of nt.bend) {
    if (t <= tick) code = c;
    else break;
  }
  return code;
}

function freqOf(key, code) {
  const semis = (key - 69) + 2 * (code - CENTER) / CENTER;
  return 440 * Math.pow(2, semis / 12);
}

export class BendPlayer {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.notes = [];
    this.assignments = [];
    this.kept = []; // { nt, ch0 }
    this.events = []; // 排序后的播放事件
    this.tick = 0;
    this.playing = false;
    this.startCtxTime = 0;
    this.startTick = 0;
    this.timer = null;
    this.voices = new Map(); // noteId -> { osc, gain }
    this.onTick = null;
    this._boundTick = () => this._paintTick();
  }

  setScore(notes, assignments) {
    this.stop();
    this.notes = notes;
    this.assignments = assignments;
    this.kept = notes.map((nt, id) => ({ nt, id, ch0: assignments[id] - 1 }))
      .filter((x) => x.ch0 >= 0);
    // 事件：起音、弯音点、释音
    const evs = [];
    for (const { nt, id, ch0 } of this.kept) {
      nt.bend.forEach(([t, code], k) => {
        evs.push({ tick: t, kind: 'bend', id, code, ch0 });
      });
      evs.push({ tick: nt.end, kind: 'off', id, ch0 });
    }
    evs.sort((a, b) => a.tick - b.tick);
    this.events = evs;
    this.maxTick = notes.reduce((m, nt) => Math.max(m, nt.end), 0);
    this.tick = 0;
  }

  async _ensureCtx() {
    if (!this.ctx) {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.5;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  async play() {
    if (!this.kept.length) return;
    await this._ensureCtx();
    if (this.playing) return;
    if (this.tick >= this.maxTick) this.tick = 0;
    this.playing = true;
    this.startCtxTime = this.ctx.currentTime + 0.05;
    this.startTick = this.tick;
    this._scheduleLoop();
    this._paintTick();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    clearTimeout(this.timer);
    // 停掉未来事件，但保留当前在响音（暂停即静音挂起）
    this._killAllVoices();
  }

  stop() {
    this.playing = false;
    if (this.timer) clearTimeout(this.timer);
    this._killAllVoices();
    this.tick = 0;
    if (this.onTick) this.onTick(0, this.activeInfo(0));
  }

  // 跳转到任意刻度：杀掉所有声音，按该刻状态重建在响音
  seek(tick) {
    this.tick = Math.max(0, Math.min(tick, this.maxTick));
    this._killAllVoices();
    if (this.playing) {
      // 播放中跳转：重新锚定调度
      this.startCtxTime = this.ctx.currentTime + 0.05;
      this.startTick = this.tick;
    } else {
      // 暂停态试听：只重建当前在响音（短音），让用户听到该刻状态
      this._voiceAtTick(this.tick);
    }
    this._paintTick();
  }

  _killAllVoices() {
    for (const [, v] of this.voices) {
      try {
        v.gain.gain.cancelScheduledValues(this.ctx.currentTime);
        v.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.01);
        v.osc.stop(this.ctx.currentTime + 0.08);
      } catch { /* 已停止 */ }
    }
    this.voices.clear();
  }

  // 在指定刻度重建所有在响音（用于暂停态 seek 试听）
  _voiceAtTick(tick) {
    if (!this.ctx) return;
    for (const { nt, id, ch0 } of this.kept) {
      if (nt.start <= tick && tick < nt.end) {
        const code = codeAt(nt, tick);
        this._startVoice(id, nt, code, this.ctx.currentTime, ch0);
      }
    }
  }

  _startVoice(id, nt, code, when, ch0) {
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.value = freqOf(nt.key, code);
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(0.18, when + 0.02);
    osc.connect(gain);
    gain.connect(this.master);
    osc.start(when);
    this.voices.set(id, { osc, gain, nt, ch0 });
  }

  _scheduleLoop() {
    if (!this.playing) return;
    const now = this.ctx.currentTime;
    const horizon = now + 0.2;
    // 当前调度到的刻度
    const scheduleTick = (ctxTime) =>
      this.startTick + (ctxTime - this.startCtxTime) / SECONDS_PER_TICK;

    let cursorTick = scheduleTick(now);
    const untilTick = scheduleTick(horizon);

    // 起音事件不在 this.events 里（只有 bend/off），单独扫 kept
    for (const { nt, id, ch0 } of this.kept) {
      if (nt.start >= cursorTick - 0.01 && nt.start < untilTick) {
        const when = this.startCtxTime + (nt.start - this.startTick) * SECONDS_PER_TICK;
        this._startVoice(id, nt, nt.bend[0][1], when, ch0);
      }
    }
    for (const ev of this.events) {
      if (ev.tick < cursorTick - 0.01 || ev.tick >= untilTick) continue;
      const when = this.startCtxTime + (ev.tick - this.startTick) * SECONDS_PER_TICK;
      if (ev.kind === 'bend') {
        const v = this.voices.get(ev.id);
        if (v) {
          const f = freqOf(v.nt.key, ev.code);
          v.osc.frequency.setValueAtTime(f, when);
        }
      } else if (ev.kind === 'off') {
        const v = this.voices.get(ev.id);
        if (v) {
          v.gain.gain.cancelScheduledValues(when);
          v.gain.gain.setTargetAtTime(0, when, 0.015);
          v.osc.stop(when + 0.1);
          this.voices.delete(ev.id);
        }
      }
    }

    // 播放头刻度
    this.tick = Math.max(this.startTick, cursorTick);
    this._paintTick();

    if (this.tick >= this.maxTick) {
      this.playing = false;
      this._killAllVoices();
      this.tick = this.maxTick;
      this._paintTick();
      return;
    }
    this.timer = setTimeout(() => this._scheduleLoop(), 50);
  }

  _paintTick() {
    if (this.onTick) this.onTick(Math.floor(this.tick), this.activeInfo(Math.floor(this.tick)));
  }

  // 某刻度的在响音与各通道弯音码——与从头播放到该刻的状态一致
  activeInfo(tick) {
    const active = [];
    const bendByCh = [CENTER, CENTER, CENTER];
    for (const { nt, id, ch0 } of this.kept) {
      if (nt.start <= tick && tick < nt.end) {
        const code = codeAt(nt, tick);
        active.push({ id, ch: ch0 + 1, key: nt.key, code, start: nt.start, end: nt.end });
        bendByCh[ch0] = code;
      }
    }
    return { active, bendByCh };
  }
}

export const _test = { codeAt, freqOf, SECONDS_PER_TICK };
