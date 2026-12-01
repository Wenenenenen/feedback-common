/* Vocoder pipeline: analysis, deterministic synthesis, snapshots, range export. */
var VC = globalThis.VC || (globalThis.VC = {});

(function (NS) {
  "use strict";

  const D = NS;

  /** Full per-track analysis over a PCM buffer (samples normalized to [-1,1)). */
  function analyzeTrack(samples, p) {
    const F = D.frameCount(samples.length);
    const pre = new Float64Array(Math.max(samples.length, F * D.HOP));
    pre[0] = samples.length > 0 ? samples[0] : 0;
    for (let n = 1; n < pre.length; n++) {
      pre[n] = (n < samples.length ? samples[n] : 0) - D.PREEMPH * (n - 1 < samples.length ? samples[n - 1] : 0);
    }

    const lsf = new Array(F);
    const gains = new Float64Array(F);
    const voiced = new Uint8Array(F);
    const lags = new Uint16Array(F);
    const residual = new Float64Array(F * D.HOP);
    const neutral = D.neutralLsf(p);

    for (let t = 0; t < F; t++) {
      const win = D.getFrame(pre, t, true);
      const Rraw = D.autocorrelation(win, p);
      const pitch = D.estimatePitch(D.getFrame(pre, t, false));
      voiced[t] = pitch.voiced ? 1 : 0;
      lags[t] = pitch.lag;

      if (Rraw[0] < D.SILENCE_R0) {
        lsf[t] = Float64Array.from(neutral);
        gains[t] = 0;
        // residual stays zero for silence
        continue;
      }
      const R = D.regularizedR(Rraw, p);
      const { a, E } = D.levinsonDurbin(R, p);
      gains[t] = Math.sqrt(Math.max(E, 0));
      let w = D.lpcToLsf(a, p);
      if (w === null) w = Float64Array.from(neutral); // defensive: never observed in tests
      lsf[t] = w;

      // Residual from analysis filter on the (unwindowed) pre-emphasis signal.
      const mem = new Float64Array(p);
      const start = t * D.HOP;
      for (let n = 0; n < D.HOP; n++) {
        const x = start + n < pre.length ? pre[start + n] : 0;
        let e = x;
        for (let k = 1; k <= p; k++) e -= a[k] * mem[k - 1];
        for (let k = p - 1; k >= 1; k--) mem[k] = mem[k - 1];
        mem[0] = e;
        residual[start + n] = e;
      }
    }
    return { p, frames: F, lsf, gains, voiced, lags, residual, pre };
  }

  /** Deterministic excitation for an imported LSF1 stream (no residual stored). */
  function buildSyntheticExcitation(frames, p) {
    const F = frames.length;
    const exc = new Float64Array(F * D.HOP);
    for (let t = 0; t < F; t++) {
      const fr = frames[t];
      const start = t * D.HOP;
      if (fr.voiced && fr.lag >= 20) {
        for (let n = 0; n < D.HOP; n++) {
          if (n % fr.lag === 0) exc[start + n] = fr.gain;
        }
      } else {
        // xorshift32 PRNG, seeded per hop => identical output on any range export
        let seed = (0x9E3779B9 ^ Math.imul(t + 1, 0x85EBCA6B)) >>> 0;
        for (let n = 0; n < D.HOP; n++) {
          seed ^= seed << 13; seed >>>= 0;
          seed ^= seed >>> 17;
          seed ^= seed << 5; seed >>>= 0;
          const u = seed / 4294967296;
          exc[start + n] = fr.gain * (2 * u - 1);
        }
      }
    }
    return exc;
  }

  /**
   * Continuous direct-form-I all-pole + de-emphasis renderer.
   * State can snap to any hop boundary so a range render matches a full render
   * sample-for-sample.
   */
  class Renderer {
    constructor(p) {
      this.p = p;
      this.filt = new Float64Array(p); // y_p[n-1..n-p]
      this.deem = 0;                  // y[n-1]
      this.prevLsf = null;           // LSF of the previous hop (for subframe interp)
    }

    snapshot() {
      return {
        filt: Float64Array.from(this.filt),
        deem: this.deem,
        prevLsf: this.prevLsf ? Float64Array.from(this.prevLsf) : null,
      };
    }

    restore(snap) {
      this.filt = Float64Array.from(snap.filt);
      this.deem = snap.deem;
      this.prevLsf = snap.prevLsf ? Float64Array.from(snap.prevLsf) : null;
    }

    /**
     * @param targetLsf array(F) of clamped/warped/mixed LSF per hop
     * @param excitation full-length Float64Array
     * @param startHop first hop to render
     * @param endHop exclusive
     * @param snapshots optional array(F+1) filled with boundary snapshots
     */
    render(targetLsf, excitation, startHop, endHop, snapshots = null) {
      const p = this.p;
      const out = new Int16Array((endHop - startHop) * D.HOP);
      if (snapshots && startHop === 0) snapshots[0] = this.snapshot();
      let wi = 0;
      // Interpolation uses the previous hop's LSF; a restored snapshot carries it.
      let prev = this.prevLsf || targetLsf[startHop];
      for (let t = startHop; t < endHop; t++) {
        const cur = targetLsf[t];
        for (let s = 1; s <= D.SUBFRAMES; s++) {
          const alpha = s / D.SUBFRAMES;
          const w = new Float64Array(p);
          for (let k = 0; k < p; k++) w[k] = (1 - alpha) * prev[k] + alpha * cur[k];
          const a = D.lsfToLpc(w, p);
          if (!D.isStable(a, p)) {
            // Numerical guard: clamp harder and rebuild; guarantees |k_m| < 1.
            const wc = D.clampLsf(w, p, D.LSF_MIN_GAP * 2);
            const ac = D.lsfToLpc(wc, p);
            for (let k = 0; k <= p; k++) a[k] = ac[k];
          }
          const base = t * D.HOP + (s - 1) * D.SUB;
          for (let n = 0; n < D.SUB; n++) {
            const e = excitation[base + n] || 0;
            let yp = e;
            for (let k = 1; k <= p; k++) yp -= a[k] * this.filt[k - 1];
            if (!Number.isFinite(yp)) yp = 0;
            for (let k = p - 1; k >= 1; k--) this.filt[k] = this.filt[k - 1];
            this.filt[0] = yp;
            let y = yp + D.PREEMPH * this.deem;
            if (!Number.isFinite(y)) y = 0;
            this.deem = y;
            out[wi++] = D.toPcm16Sample(y);
          }
        }
        prev = cur;
        this.prevLsf = cur;
        if (snapshots) snapshots[t + 1] = this.snapshot();
      }
      return out;
    }
  }

  /**
   * Build per-hop target LSF from one or two analyzed tracks with warp/morph/clamp.
   * Aligns to the shorter track when morphing (per convention).
   */
  function buildTargetLsf(trackA, trackB, p, warpA, warpB, morph) {
    const F = trackB ? Math.min(trackA.frames, trackB.frames) : trackA.frames;
    const out = new Array(F);
    for (let t = 0; t < F; t++) {
      let w;
      const wa = D.clampLsf(D.warpLsf(trackA.lsf[t], p, warpA), p);
      if (trackB) {
        const wb = D.clampLsf(D.warpLsf(trackB.lsf[t], p, warpB), p);
        w = D.clampLsf(D.mixLsf(wa, wb, p, morph), p);
      } else {
        w = wa;
      }
      out[t] = w;
    }
    return out;
  }

  /**
   * High-level session object used by the UI and tests.
   * modes: "wav" (analyzed tracks + residual) or "lsf1" (imported frames).
   */
  class VocoderSession {
    constructor(p) {
      this.p = p;
      this.trackA = null;
      this.trackB = null;
      this.lsf1 = null;
      this.mode = "wav";
      this.params = { warpA: 1, warpB: 1, morph: 0, useSecondaryExcitation: false };
      this._snapshots = null;
      this._fullPcm = null;
      this._targetLsf = null;
      this._excitation = null;
    }

    setTrackA(samples) { this.trackA = analyzeTrack(samples, this.p); this.mode = "wav"; this._invalidate(); }
    setTrackB(samples) { this.trackB = analyzeTrack(samples, this.p); this._invalidate(); }
    clearTrackB() { this.trackB = null; this._invalidate(); }

    loadLsf1(decoded) {
      if (decoded.order !== this.p) throw new Error("LSF1 阶数与当前会话阶数不一致");
      this.lsf1 = decoded;
      this.mode = "lsf1";
      this.trackA = null; this.trackB = null;
      this._invalidate();
    }

    setParams(next) { Object.assign(this.params, next); this._invalidate(); }

    _invalidate() {
      this._snapshots = null;
      this._fullPcm = null;
      this._targetLsf = null;
      this._excitation = null;
    }

    get frameCount() {
      if (this.mode === "lsf1") return this.lsf1.frames.length;
      const b = this.trackB;
      return b ? Math.min(this.trackA.frames, b.frames) : this.trackA.frames;
    }

    _prepare() {
      const p = this.p;
      if (this.mode === "lsf1") {
        const fr = this.lsf1.frames;
        this._targetLsf = fr.map((f) => D.clampLsf(f.lsf, p));
        this._excitation = buildSyntheticExcitation(fr, p);
      } else {
        const { warpA, warpB, morph, useSecondaryExcitation } = this.params;
        this._targetLsf = buildTargetLsf(this.trackA, this.trackB, p, warpA, warpB, morph);
        const src = useSecondaryExcitation && this.trackB ? this.trackB : this.trackA;
        const F = this._targetLsf.length;
        this._excitation = src.residual.subarray(0, F * D.HOP);
      }
      this._snapshots = new Array(this.frameCount + 1);
    }

    /** Full-track deterministic render; cached until params change. */
    renderFull() {
      if (this._fullPcm) return this._fullPcm;
      this._prepare();
      const r = new Renderer(this.p);
      this._fullPcm = r.render(this._targetLsf, this._excitation, 0, this.frameCount, this._snapshots);
      return this._fullPcm;
    }

    /**
     * Render [startFrame, endFrame). Restores the hop-boundary snapshot so the
     * PCM16 output equals the full render's slice sample-for-sample.
     */
    renderRange(startFrame, endFrame) {
      this.renderFull();
      const F = this.frameCount;
      startFrame = Math.max(0, Math.min(startFrame, F));
      endFrame = Math.max(startFrame, Math.min(endFrame, F));
      const r = new Renderer(this.p);
      r.restore(this._snapshots[startFrame]);
      return r.render(this._targetLsf, this._excitation, startFrame, endFrame, null);
    }
  }

  NS.analyzeTrack = analyzeTrack;
  NS.buildSyntheticExcitation = buildSyntheticExcitation;
  NS.Renderer = Renderer;
  NS.buildTargetLsf = buildTargetLsf;
  NS.VocoderSession = VocoderSession;
})(VC);

if (typeof module !== "undefined" && module.exports) module.exports = VC;
