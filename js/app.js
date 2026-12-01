/* UI controller: file import, params, undo/redo, spectrogram+LSF overlay, audio. */
var VC = globalThis.VC || (globalThis.VC = {});

(function (NS) {
  "use strict";

  const D = NS;
  const ORDERS = [8, 10, 12, 16];

  class App {
    constructor() {
      this.order = 12;
      this.session = null;
      this.trackSamples = { A: null, B: null };
      this.trackNames = { A: "", B: "" };
      this.lsf1Bytes = null;
      this.mode = "wav";
      this.params = { warpA: 1, warpB: 1, morph: 0, useSecondaryExcitation: false };
      this.history = [];
      this.future = [];
      this.fullPcm = null;
      this.audioCtx = null;
      this.rangeStart = 0;
      this.rangeEnd = 0;
      this._renderTimer = null;
      this.el = {};
    }

    $(id) { return document.getElementById(id); }

    init() {
      this.cacheEls();
      this.bindEvents();
      this.setStatus("就绪：导入 1–2 条 16 kHz/16bit/单声道 WAV（最长 60 秒）");
      this.updateUndoButtons();
    }

    cacheEls() {
      const ids = ["fileA", "fileB", "clearB", "order", "warpA", "warpB", "morph", "secondary",
        "warpAVal", "warpBVal", "morphVal", "undo", "redo", "render", "playFull", "playRange",
        "stop", "exportWav", "exportLsf1", "importLsf1", "lsf1File", "rangeStart", "rangeEnd",
        "status", "trackInfo", "canvas", "metrics", "rangeInfo"];
      for (const id of ids) this.el[id] = this.$(id);
    }

    bindEvents() {
      this.el.fileA.addEventListener("change", (e) => this.onWav(e, "A"));
      this.el.fileB.addEventListener("change", (e) => this.onWav(e, "B"));
      this.el.clearB.addEventListener("click", () => this.clearTrackB());
      this.el.order.addEventListener("change", () => {
        this.order = parseInt(this.el.order.value, 10);
        this.rebuildSession(true);
      });
      const paramChange = () => {
        const next = {
          warpA: parseFloat(this.el.warpA.value),
          warpB: parseFloat(this.el.warpB.value),
          morph: parseFloat(this.el.morph.value),
          useSecondaryExcitation: this.el.secondary.checked,
        };
        this.pushHistory();
        this.params = next;
        this.syncParamLabels();
        this.scheduleRender();
      };
      this.el.warpA.addEventListener("input", () => { this.el.warpAVal.textContent = parseFloat(this.el.warpA.value).toFixed(2); });
      this.el.warpB.addEventListener("input", () => { this.el.warpBVal.textContent = parseFloat(this.el.warpB.value).toFixed(2); });
      this.el.morph.addEventListener("input", () => { this.el.morphVal.textContent = parseFloat(this.el.morph.value).toFixed(2); });
      this.el.warpA.addEventListener("change", paramChange);
      this.el.warpB.addEventListener("change", paramChange);
      this.el.morph.addEventListener("change", paramChange);
      this.el.secondary.addEventListener("change", paramChange);

      this.el.undo.addEventListener("click", () => this.undo());
      this.el.redo.addEventListener("click", () => this.redo());
      this.el.render.addEventListener("click", () => this.renderNow());
      this.el.playFull.addEventListener("click", () => this.play(false));
      this.el.playRange.addEventListener("click", () => this.play(true));
      this.el.stop.addEventListener("click", () => this.stopAudio());
      this.el.exportWav.addEventListener("click", () => this.exportWav());
      this.el.exportLsf1.addEventListener("click", () => this.exportLsf1());
      this.el.importLsf1.addEventListener("click", () => this.el.lsf1File.click());
      this.el.lsf1File.addEventListener("change", (e) => this.onLsf1Import(e));
      this.el.rangeStart.addEventListener("change", () => this.onRangeChange());
      this.el.rangeEnd.addEventListener("change", () => this.onRangeChange());

      window.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) { e.preventDefault(); this.undo(); }
        else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))) { e.preventDefault(); this.redo(); }
      });
    }

    syncParamLabels() {
      this.el.warpAVal.textContent = this.params.warpA.toFixed(2);
      this.el.warpBVal.textContent = this.params.warpB.toFixed(2);
      this.el.morphVal.textContent = this.params.morph.toFixed(2);
      this.el.warpA.value = this.params.warpA;
      this.el.warpB.value = this.params.warpB;
      this.el.morph.value = this.params.morph;
      this.el.secondary.checked = this.params.useSecondaryExcitation;
    }

    pushHistory() {
      this.history.push(JSON.stringify(this.params));
      if (this.history.length > 50) this.history.shift();
      this.future = [];
      this.updateUndoButtons();
    }

    undo() {
      if (!this.history.length) return;
      this.future.push(JSON.stringify(this.params));
      this.params = JSON.parse(this.history.pop());
      this.syncParamLabels();
      this.updateUndoButtons();
      this.scheduleRender();
    }

    redo() {
      if (!this.future.length) return;
      this.history.push(JSON.stringify(this.params));
      this.params = JSON.parse(this.future.pop());
      this.syncParamLabels();
      this.updateUndoButtons();
      this.scheduleRender();
    }

    updateUndoButtons() {
      this.el.undo.disabled = this.history.length === 0;
      this.el.undo.textContent = "撤销 (" + this.history.length + ")";
      this.el.redo.disabled = this.future.length === 0;
      this.el.redo.textContent = "重做 (" + this.future.length + ")";
    }

    setStatus(msg, isError = false) {
      this.el.status.textContent = msg;
      this.el.status.className = "status" + (isError ? " error" : " ok");
    }

    async onWav(event, track) {
      const file = event.target.files[0];
      if (!file) return;
      try {
        const buf = await file.arrayBuffer();
        const parsed = D.parseWav(buf);
        this.trackSamples[track] = parsed.samples;
        this.trackNames[track] = file.name;
        this.mode = "wav";
        this.lsf1Bytes = null;
        this.setStatus("已载入 " + file.name + "（" + parsed.length + " 样本 / " + (parsed.length / 16000).toFixed(2) + " 秒）");
        this.rebuildSession(true);
      } catch (err) {
        this.setStatus("导入失败：" + err.message, true);
        event.target.value = "";
      }
    }

    clearTrackB() {
      this.trackSamples.B = null;
      this.trackNames.B = "";
      this.el.fileB.value = "";
      if (this.mode === "wav") this.rebuildSession(true);
      this.setStatus("已移除副轨 B");
    }

    rebuildSession(resetHistory) {
      if (this.mode !== "wav" || !this.trackSamples.A) { this.session = null; this.fullPcm = null; return; }
      const sess = new D.VocoderSession(this.order);
      sess.setTrackA(this.trackSamples.A);
      if (this.trackSamples.B) sess.setTrackB(this.trackSamples.B);
      sess.setParams(Object.assign({}, this.params));
      this.session = sess;
      this.fullPcm = null;
      if (resetHistory) { this.history = []; this.future = []; this.updateUndoButtons(); }
      this.updateTrackInfo();
      this.scheduleRender();
    }

    updateTrackInfo() {
      const F = this.session ? this.session.frameCount : 0;
      const sec = (F * D.HOP / D.FS).toFixed(2);
      const lines = [];
      lines.push("阶数 p=" + this.order + "，帧数 " + F + "（约 " + sec + " 秒）");
      lines.push("主轨 A：" + (this.trackNames.A || "—"));
      if (this.mode === "wav") lines.push("副轨 B：" + (this.trackNames.B || "未载入（单轨模式）"));
      if (this.trackSamples.B) {
        const fa = D.frameCount(this.trackSamples.A.length), fb = D.frameCount(this.trackSamples.B.length);
        lines.push("双轨对齐至较短轨：" + Math.min(fa, fb) + " 帧");
      }
      this.el.trackInfo.innerHTML = lines.map((l) => "<div>" + l + "</div>").join("");
      this.el.rangeStart.max = this.el.rangeEnd.max = F;
      this.el.rangeEnd.value = F;
      this.el.rangeStart.value = 0;
      this.rangeStart = 0; this.rangeEnd = F;
      this.el.rangeInfo.textContent = "区间 [0, " + F + ") 帧";
    }

    scheduleRender() {
      if (!this.session) return;
      this.session.setParams(Object.assign({}, this.params));
      this.fullPcm = null;
      clearTimeout(this._renderTimer);
      this.setStatus("参数已更新，正在渲染…");
      this._renderTimer = setTimeout(() => this.renderNow(), 120);
    }

    renderNow() {
      if (!this.session) { this.setStatus("请先导入一条 WAV 或 LSF1 流", true); return null; }
      try {
        const t0 = performance.now();
        this.fullPcm = this.session.renderFull();
        const ms = (performance.now() - t0).toFixed(0);
        this.setStatus("渲染完成：" + this.fullPcm.length + " 个 PCM16 样本，耗时 " + ms + " ms");
        this.updateMetrics();
        this.drawSpectrogram();
        return this.fullPcm;
      } catch (err) {
        this.setStatus("渲染失败：" + err.message, true);
        return null;
      }
    }

    updateMetrics() {
      // verify every subframe reflection coefficient and gather worst |k|
      const p = this.order, F = this.session.frameCount;
      let worst = 0, checked = 0;
      const tgt = this.session._targetLsf;
      for (let t = 0; t < F; t++) {
        const prev = t === 0 ? tgt[0] : tgt[t - 1];
        const cur = tgt[t];
        for (let s = 1; s <= 4; s++) {
          const al = s / 4;
          const w = new Float64Array(p);
          for (let k = 0; k < p; k++) w[k] = (1 - al) * prev[k] + al * cur[k];
          const a = D.lsfToLpc(w, p);
          const ks = D.schurCohn(a, p);
          for (let m = 1; m <= p; m++) { worst = Math.max(worst, Math.abs(ks[m])); checked++; }
        }
      }
      let peak = 0, nonZero = 0, nan = 0;
      for (const v of this.fullPcm) { if (!Number.isFinite(v)) nan++; peak = Math.max(peak, Math.abs(v)); if (v !== 0) nonZero++; }
      this.el.metrics.innerHTML = [
        "子帧核对 " + checked + " 个，最大 |kₘ|=" + worst.toFixed(5) + (worst < 1 ? "（全部 <1，稳定）" : "（不稳定！）"),
        "输出峰值 " + peak + " / 32767，非零样本 " + nonZero + (nan ? "，NaN " + nan : "，无 NaN"),
      ].map((l) => "<div>" + l + "</div>").join("");
    }

    onRangeChange() {
      if (!this.session) return;
      const F = this.session.frameCount;
      let s = parseInt(this.el.rangeStart.value, 10) || 0;
      let e = parseInt(this.el.rangeEnd.value, 10) || 0;
      s = Math.max(0, Math.min(s, F));
      e = Math.max(s, Math.min(e, F));
      this.rangeStart = s; this.rangeEnd = e;
      this.el.rangeStart.value = s; this.el.rangeEnd.value = e;
      this.el.rangeInfo.textContent = "区间 [" + s + ", " + e + ") 帧 = [" + (s * D.HOP) + ", " + (e * D.HOP) + ") 样本";
    }

    ensureCtx() {
      if (!this.audioCtx) this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.audioCtx.state === "suspended") this.audioCtx.resume();
      return this.audioCtx;
    }

    play(rangeOnly) {
      const full = this.fullPcm || this.renderNow();
      if (!full) return;
      this.stopAudio();
      const ctx = this.ensureCtx();
      let pcm;
      if (rangeOnly) {
        this.onRangeChange();
        pcm = this.session.renderRange(this.rangeStart, this.rangeEnd);
      } else pcm = full;
      const buf = ctx.createBuffer(1, pcm.length, D.FS);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
      const node = ctx.createBufferSource();
      node.buffer = buf;
      node.connect(ctx.destination);
      node.start();
      this._source = node;
      this.setStatus("试听中：" + (rangeOnly ? "区间 [" + this.rangeStart + "," + this.rangeEnd + ")" : "整轨") + "（" + pcm.length + " 样本）");
      node.onended = () => { if (this._source === node) { this._source = null; this.setStatus("试听结束"); } };
    }

    stopAudio() {
      if (this._source) { try { this._source.stop(); } catch (e) { /* already stopped */ } this._source = null; }
    }

    download(bytes, name) {
      const blob = new Blob([bytes], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    exportWav() {
      const full = this.fullPcm || this.renderNow();
      if (!full) return;
      this.onRangeChange();
      const part = this.session.renderRange(this.rangeStart, this.rangeEnd);
      const bytes = D.encodeWavPcm16(part);
      this.download(bytes, "lsf_render_" + this.rangeStart + "_" + this.rangeEnd + ".wav");
      this.setStatus("已导出区间 WAV（" + part.length + " 样本，与整轨切片逐样本一致）");
    }

    buildLsf1Frames() {
      const p = this.order;
      const sess = this.session;
      sess.renderFull();
      const F = sess.frameCount;
      const imported = sess.mode === "lsf1" ? sess.lsf1.frames : null;
      const frames = [];
      for (let t = 0; t < F; t++) {
        let voiced, lag, gain;
        if (imported) {
          // preserve the original excitation metadata on re-export
          voiced = imported[t].voiced;
          lag = imported[t].lag;
          gain = imported[t].gain;
        } else {
          const tr = sess.trackA;
          voiced = !!tr.voiced[t];
          lag = tr.lags[t];
          gain = tr.gains[t];
        }
        frames.push({ voiced, lag, gain, lsf: sess._targetLsf[t] });
      }
      return { frames, p };
    }

    exportLsf1() {
      if (!this.session) { this.setStatus("无可导出的会话", true); return; }
      try {
        const { frames, p } = this.buildLsf1Frames();
        let flags = 0;
        if (this.params.useSecondaryExcitation) flags |= D.LSF1_FLAG_SECONDARY_EXCITATION;
        if (this.trackSamples.B) flags |= D.LSF1_FLAG_MORPH;
        const bytes = D.encodeLsf1(frames, p, flags);
        this.lsf1Bytes = bytes;
        this.download(bytes, "vocoder_p" + p + "_f" + frames.length + ".lsf1");
        this.setStatus("已导出 LSF1 流：" + bytes.length + " 字节，" + frames.length + " 帧（含 CRC-32）");
      } catch (err) {
        this.setStatus("LSF1 导出失败：" + err.message, true);
      }
    }

    async onLsf1Import(event) {
      const file = event.target.files[0];
      if (!file) return;
      try {
        const buf = new Uint8Array(await file.arrayBuffer());
        // Atomic: decode fully before touching current state.
        const decoded = D.decodeLsf1(buf);
        const prevSession = this.session;
        const prevMode = this.mode;
        try {
          this.order = decoded.order;
          this.el.order.value = String(decoded.order);
          const sess = new D.VocoderSession(decoded.order);
          sess.loadLsf1(decoded);
          this.session = sess;
          this.mode = "lsf1";
          this.trackSamples = { A: null, B: null };
          this.el.fileA.value = ""; this.el.fileB.value = "";
          this.fullPcm = null;
          this.history = []; this.future = []; this.updateUndoButtons();
          this.updateTrackInfo();
          this.lsf1Bytes = buf;
          this.setStatus("LSF1 导入成功：v" + decoded.version + " p=" + decoded.order + " " + decoded.frames.length + " 帧，CRC 全部有效");
          this.scheduleRender();
        } catch (e) {
          this.session = prevSession; this.mode = prevMode;
          throw e;
        }
      } catch (err) {
        this.setStatus("LSF1 导入被拒绝（状态已保留）：" + err.message, true);
      } finally {
        event.target.value = "";
      }
    }

    /* ---------- Spectrogram with LSF trajectory overlay (hand-rolled FFT) ---------- */
    drawSpectrogram() {
      const canvas = this.el.canvas;
      const ctx = canvas.getContext("2d");
      const W = canvas.width, H = canvas.height;
      ctx.clearRect(0, 0, W, H);
      if (!this.session) {
        ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--empty");
        ctx.font = "14px sans-serif";
        ctx.fillText("导入音频后显示声谱图与 LSF 轨迹", 20, H / 2);
        return;
      }
      const sess = this.session;
      const F = sess.frameCount;
      const NFFT = 512;
      const bins = NFFT >> 1;
      // source signal for spectrogram: pre-emphasis of track A, or excitation for lsf1
      let source;
      if (sess.mode === "lsf1") source = sess._excitation;
      else source = sess.trackA.pre;
      const image = ctx.createImageData(W, H);
      const img = image.data;
      const nCol = W;
      const colFrame = F / nCol;
      // log-magnitude heat values per column (downsample frames by averaging columns)
      const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
      for (let col = 0; col < nCol; col++) {
        const t = Math.min(F - 1, Math.floor(col * colFrame));
        const start = t * D.HOP;
        for (let n = 0; n < NFFT; n++) { re[n] = start + n < source.length ? source[start + n] * D.HAMMING[n % D.FRAME] : 0; im[n] = 0; }
        D.fft(re, im);
        // map bins 0..~4kHz to rows; draw bottom-up
        const maxBin = Math.min(bins, Math.floor(4000 / (D.FS / NFFT)));
        for (let row = 0; row < H; row++) {
          const bin = Math.max(1, Math.floor((1 - row / H) * maxBin));
          const mag = Math.sqrt(re[bin] * re[bin] + im[bin] * im[bin]);
          const db = 20 * Math.log10(mag + 1e-8);
          const norm = Math.max(0, Math.min(1, (db + 70) / 70));
          const [r, g, b] = this.heat(norm);
          const idx = ((H - 1 - row) * W + col) * 4;
          img[idx] = r; img[idx + 1] = g; img[idx + 2] = b; img[idx + 3] = 255;
        }
      }
      ctx.putImageData(image, 0, 0);

      // LSF trajectory overlay (target LSF after warp/morph/clamp)
      const tgt = sess._targetLsf;
      const p = this.order;
      const nyq = D.FS / 2;
      const colors = ["#ff5d73", "#57c7ff"];
      for (let k = 0; k < p; k++) {
        ctx.beginPath();
        ctx.strokeStyle = colors[k & 1];
        ctx.lineWidth = 1.1;
        for (let col = 0; col < W; col++) {
          const t = Math.min(F - 1, Math.floor((col / W) * F));
          const freq = (tgt[t][k] / Math.PI) * nyq;
          const y = H - (freq / 4000) * H;
          if (col === 0) ctx.moveTo(col, y); else ctx.lineTo(col, y);
        }
        ctx.stroke();
      }
      // frequency axis labels
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--axis");
      ctx.font = "10px ui-monospace, monospace";
      for (const f of [0, 1000, 2000, 3000, 4000]) {
        const y = H - (f / 4000) * H;
        ctx.fillText(f + "Hz", 2, Math.max(10, y - 2));
      }
    }

    heat(v) {
      // dark blue -> cyan -> green -> yellow
      const r = Math.round(255 * Math.max(0, Math.min(1, 1.5 - Math.abs(v - 0.8) * 3)));
      const g = Math.round(255 * Math.max(0, Math.min(1, 1.2 - Math.abs(v - 0.5) * 2.2)));
      const b = Math.round(255 * Math.max(0, Math.min(1, 1.3 - v * 1.6)));
      return [r, g, b];
    }
  }

  NS.App = App;
})(VC);

if (typeof module !== "undefined" && module.exports) module.exports = VC;
