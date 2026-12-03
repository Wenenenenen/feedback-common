/*!
 * waveview.js — canvas waveform comparison + region marking interaction.
 * UMD global DropoutWaveView (browser only; uses Canvas/DOM).
 *
 * Renders two channel lanes:
 *   - original PCM peak envelope (slate) for the whole file,
 *   - repaired unquantized envelope (amber) only inside union mask bands,
 *   - per-channel half-open mask bands (ch0 cyan / ch1 violet),
 *   - ruler, gutter labels, drag preview, hover crosshair + playhead overlay.
 * Interaction: wheel zoom around cursor, shift/drag pan, mark/erase drags,
 * click a band to select, overview strip navigation.
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.DropoutWaveView = factory();
})(typeof self !== "undefined" ? self : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  var SR = 48000;
  var CH_COLORS = ["#22d3ee", "#a78bfa"];
  var CH_SOFT = ["rgba(34,211,238,", "rgba(167,139,250,"];
  var ORIG_COLOR = "rgba(148,163,184,0.85)";
  var REP_COLOR = "#fbbf24";
  var NICE_STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000,
    2000, 2500, 5000, 10000, 24000, 48000, 96000, 144000, 288000];

  function fmtTime(frame) {
    var sec = frame / SR;
    if (sec < 60) return sec.toFixed(sec < 10 ? 3 : 2) + "s";
    var m = Math.floor(sec / 60), s = sec - m * 60;
    return m + ":" + (s < 10 ? "0" : "") + s.toFixed(2);
  }

  function WaveView(mainCanvas, overlayCanvas, overviewCanvas, cb) {
    this.canvas = mainCanvas;
    this.overlay = overlayCanvas || null;
    this.overview = overviewCanvas || null;
    this.cb = cb || {};
    this.ctx = mainCanvas.getContext("2d");
    this.octx = this.overlay ? this.overlay.getContext("2d") : null;
    this.gctx = this.overview ? this.overview.getContext("2d") : null;

    this.data = null;       // {pcm, repairedFull, N, regions, selected, tool, waveMode}
    this.view = { start: 0, end: 1 };
    this.hover = null;       // {frame, x, y, ch}
    this.playFrame = null;
    this.drag = null;       // {kind:'mark'|'erase'|'pan'|'overview', ...}
    this._raf = 0;
    this._ovRaf = 0;
    this.layout = null;
    this.maxAbs = 32768;

    this._bind();
    this._resize();
    if (typeof ResizeObserver !== "undefined") {
      var self = this;
      this._ro = new ResizeObserver(function () { self._resize(); self.requestRender(); self.requestOverlay(); self.renderOverview(); });
      this._ro.observe(mainCanvas.parentElement || mainCanvas);
    }
  }

  WaveView.prototype.setData = function (d) {
    this.updateData(d);
    if (d && d.N) this.view = { start: 0, end: d.N };
    this.requestRender();
    this.renderOverview();
  };

  /** Replace data/envelopes but keep the current zoom/pan view. */
  WaveView.prototype.updateData = function (d) {
    this.data = d;
    if (d && d.N) {
      var mx = 1;
      var pcm = d.pcm;
      for (var i = 0; i < pcm.length; i++) { var a = Math.abs(pcm[i]); if (a > mx) mx = a; }
      if (d.repairedFull) {
        var rf = d.repairedFull;
        for (var j = 0; j < rf.length; j++) { var b = Math.abs(rf[j]); if (b > mx) mx = b; }
      }
      this.maxAbs = mx;
    }
    this.requestRender();
    this.renderOverview();
  };

  WaveView.prototype.setView = function (v) { this.view = v; this.requestRender(); };
  WaveView.prototype.setPlayhead = function (f) { this.playFrame = f; this.requestOverlay(); };
  WaveView.prototype.setHover = function (h) { this.hover = h; this.requestOverlay(); };

  WaveView.prototype._resize = function () {
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    // Measure the wrapper (CSS controls its layout); canvases fill it via
    // width/height:100% + inset:0. Never set inline CSS size here, otherwise it
    // fights the absolutely-positioned fill and can stick at the first measure.
    var wrap = this.canvas.parentElement;
    var w = wrap ? wrap.clientWidth : (this.canvas.clientWidth || 800);
    var h = wrap ? wrap.clientHeight : (this.canvas.clientHeight || 380);
    w = Math.max(320, Math.round(w));
    h = Math.max(220, Math.round(h));
    this.W = w; this.H = h; this.dpr = dpr;
    [this.canvas, this.overlay].forEach(function (cv) {
      if (!cv) return;
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    });
    if (this.overview) {
      var ow = this.overview.clientWidth || (this.overview.parentElement && this.overview.parentElement.clientWidth) || w;
      var oh = this.overview.clientHeight || 44;
      this.OW = Math.max(200, Math.round(ow)); this.OH = Math.max(24, Math.round(oh));
      this.overview.width = Math.round(this.OW * dpr); this.overview.height = Math.round(this.OH * dpr);
    }
  };

  WaveView.prototype.requestRender = function () {
    var self = this;
    if (this._raf) return;
    this._raf = requestAnimationFrame(function () { self._raf = 0; self.render(); });
  };
  WaveView.prototype.requestOverlay = function () {
    var self = this;
    if (this._ovRaf) return;
    this._ovRaf = requestAnimationFrame(function () { self._ovRaf = 0; self.renderOverlay(); });
  };

  WaveView.prototype._metrics = function () {
    var W = this.W, H = this.H;
    var x0 = 62, x1 = W - 12, rulerH = 24, top = rulerH + 8;
    var laneGap = 16;
    var laneH = (H - top - 12 - laneGap) / 2;
    if (laneH < 40) laneH = 40;
    var lanes = [0, 1].map(function (c) {
      var y = top + c * (laneH + laneGap);
      return { top: y, h: laneH, mid: y + laneH / 2 };
    });
    this.layout = { x0: x0, x1: x1, plotW: x1 - x0, rulerH: rulerH, top: top, lanes: lanes };
    return this.layout;
  };

  WaveView.prototype.xToFrame = function (x) {
    var L = this.layout || this._metrics();
    var t = (x - L.x0) / L.plotW * (this.view.end - this.view.start) + this.view.start;
    var N = this.data ? this.data.N : 1;
    return Math.max(0, Math.min(N, t));
  };
  WaveView.prototype.frameToX = function (f) {
    var L = this.layout || this._metrics();
    return L.x0 + (f - this.view.start) / (this.view.end - this.view.start) * L.plotW;
  };
  WaveView.prototype.laneAtY = function (y) {
    var L = this.layout || this._metrics();
    for (var c = 0; c < 2; c++) {
      if (y >= L.lanes[c].top && y <= L.lanes[c].top + L.lanes[c].h) return c;
    }
    return -1;
  };

  WaveView.prototype._hitRegion = function (x, y) {
    if (!this.data) return null;
    var c = this.laneAtY(y);
    if (c < 0) return null;
    var f = this.xToFrame(x);
    var ivs = this.data.regions[c] || [];
    for (var i = 0; i < ivs.length; i++) {
      if (f >= ivs[i][0] && f < ivs[i][1]) return { ch: c, index: i };
    }
    return null;
  };

  /* ------------------------------ main render ------------------------------ */

  WaveView.prototype.render = function () {
    var ctx = this.ctx, W = this.W, H = this.H, dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    var L = this._metrics();

    if (!this.data) {
      ctx.fillStyle = "#64748b";
      ctx.font = "14px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("载入案例后在此显示双声道波形、坏区与修复目标", W / 2, H / 2);
      this.renderOverlay();
      return;
    }
    var d = this.data, N = d.N;

    this._drawRuler(ctx, L, N);

    for (var c = 0; c < 2; c++) {
      var lane = L.lanes[c];
      // lane background
      ctx.fillStyle = c === 0 ? "rgba(34,211,238,0.035)" : "rgba(167,139,250,0.04)";
      ctx.fillRect(L.x0, lane.top, L.plotW, lane.h);
      // center baseline
      ctx.strokeStyle = "rgba(148,163,184,0.25)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(L.x0, lane.mid + 0.5); ctx.lineTo(L.x1, lane.mid + 0.5); ctx.stroke();

      this._drawMaskBands(ctx, L, c);
      this._drawEnvelope(ctx, L, c, "original");
      if (d.waveMode === "repaired") this._drawEnvelope(ctx, L, c, "repairedAll");
      else if (d.waveMode === "overlay" && d.repairedFull) this._drawEnvelope(ctx, L, c, "repairedMask");

      // gutter label
      ctx.textAlign = "left";
      ctx.font = "600 12px system-ui, sans-serif";
      ctx.fillStyle = CH_COLORS[c];
      ctx.fillText(c === 0 ? "左耳 L" : "右耳 R", 8, lane.mid - 2);
      ctx.font = "10px ui-monospace, monospace";
      ctx.fillStyle = "rgba(148,163,184,0.8)";
      ctx.fillText("ch" + c, 8, lane.mid + 12);
    }

    this._drawDragPreview(ctx, L);
    this.renderOverlay();
  };

  WaveView.prototype._drawRuler = function (ctx, L, N) {
    var span = this.view.end - this.view.start;
    var framesPerPx = span / L.plotW;
    var target = framesPerPx * 86;
    var step = NICE_STEPS[NICE_STEPS.length - 1];
    for (var i = 0; i < NICE_STEPS.length; i++) { if (NICE_STEPS[i] >= target) { step = NICE_STEPS[i]; break; } }
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    var first = Math.ceil(this.view.start / step) * step;
    for (var f = first; f <= this.view.end && f <= N; f += step) {
      var x = this.frameToX(f);
      if (x < L.x0 - 2 || x > L.x1 + 2) continue;
      ctx.strokeStyle = "rgba(148,163,184,0.35)";
      ctx.beginPath(); ctx.moveTo(x + 0.5, L.rulerH - 6); ctx.lineTo(x + 0.5, L.rulerH); ctx.stroke();
      ctx.fillStyle = "#94a3b8";
      ctx.fillText(fmtTime(f), x, 12);
    }
    ctx.strokeStyle = "rgba(148,163,184,0.2)";
    ctx.beginPath(); ctx.moveTo(L.x0, L.rulerH + 0.5); ctx.lineTo(L.x1, L.rulerH + 0.5); ctx.stroke();
  };

  WaveView.prototype._drawMaskBands = function (ctx, L, c) {
    var d = this.data, lane = L.lanes[c];
    var ivs = d.regions[c] || [];
    var sel = d.selected;
    for (var i = 0; i < ivs.length; i++) {
      var s = ivs[i][0], e = ivs[i][1];
      var xs = this.frameToX(s), xe = this.frameToX(e);
      var xA = Math.max(L.x0, xs), xB = Math.min(L.x1, xe);
      if (xB <= xA) continue;
      var isSel = sel && sel.ch === c && sel.index === i;
      ctx.fillStyle = CH_SOFT[c] + (isSel ? "0.28)" : "0.12)");
      ctx.fillRect(xA, lane.top, xB - xA, lane.h);
      ctx.strokeStyle = CH_SOFT[c] + (isSel ? "0.95)" : "0.55)");
      ctx.lineWidth = isSel ? 1.6 : 1;
      ctx.setLineDash(isSel ? [] : [4, 3]);
      ctx.strokeRect(xA + 0.5, lane.top + 0.5, xB - xA - 1, lane.h - 1);
      ctx.setLineDash([]);
      if (xB - xA > 52) {
        var label = (c === 0 ? "L" : "R") + " [" + s + "," + e + ")";
        ctx.font = "600 10px ui-monospace, monospace";
        var tw = ctx.measureText(label).width;
        var lx = Math.min(xA + 5, L.x1 - tw - 10);
        ctx.fillStyle = "rgba(15,23,42,0.72)";
        ctx.fillRect(lx - 3, lane.top + 4, tw + 6, 15);
        ctx.fillStyle = CH_COLORS[c];
        ctx.textAlign = "left";
        ctx.fillText(label, lx, lane.top + 15);
      }
    }
  };

  /**
   * Peak envelope per CSS pixel column. mode:
   *  'original'      -> slate peaks from pcm everywhere
   *  'repairedAll'   -> amber peaks from repairedFull everywhere
   *  'repairedMask'  -> amber peaks only in columns intersecting mask intervals
   */
  WaveView.prototype._drawEnvelope = function (ctx, L, c, mode) {
    var d = this.data, N = d.N, pcm = d.pcm;
    var lane = L.lanes[c];
    var amp = (lane.h / 2 - 5) / this.maxAbs;
    var Wcols = Math.ceil(L.plotW);
    var span = this.view.end - this.view.start;
    var ivs = mode === "repairedMask" ? (d.regions[c] || []) : null;
    var useRep = mode !== "original";
    var src = useRep && d.repairedFull ? d.repairedFull : pcm;

    ctx.lineWidth = 1;
    ctx.strokeStyle = mode === "original" ? ORIG_COLOR : REP_COLOR;
    ctx.beginPath();
    var drew = false;
    for (var x = 0; x < Wcols; x++) {
      var f0 = Math.floor(this.view.start + (x / Wcols) * span);
      var f1 = Math.max(f0 + 1, Math.floor(this.view.start + ((x + 1) / Wcols) * span));
      if (f0 < 0) f0 = 0;
      if (f1 > N) f1 = N;
      if (f0 >= N) break;
      if (f1 <= f0) continue;
      if (ivs) {
        // column intersects any mask interval?
        var cx0 = f0, cx1 = f1;
        var hit = false;
        for (var ii = 0; ii < ivs.length; ii++) {
          if (ivs[ii][1] > cx0 && ivs[ii][0] < cx1) { hit = true; break; }
        }
        if (!hit) continue;
      }
      var vmin = Infinity, vmax = -Infinity;
      for (var f = f0; f < f1; f++) {
        var v = src[2 * f + c];
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
      if (!isFinite(vmin)) continue;
      var yHi = lane.mid - vmax * amp; // top of positive peak
      var yLo = lane.mid - vmin * amp; // bottom of negative peak
      var px = L.x0 + x + 0.5;
      ctx.moveTo(px, yHi);
      ctx.lineTo(px, Math.max(yHi + 0.6, yLo));
      drew = true;
    }
    if (drew) ctx.stroke();
  };

  WaveView.prototype._drawDragPreview = function (ctx, L) {
    var dr = this.drag;
    if (!dr || dr.kind !== "mark" && dr.kind !== "erase") return;
    var lane = L.lanes[dr.ch];
    var xs = this.frameToX(dr.s), xe = this.frameToX(dr.e);
    var xA = Math.max(L.x0, Math.min(xs, xe));
    var xB = Math.min(L.x1, Math.max(xs, xe));
    if (xB <= xA) return;
    var mark = dr.kind === "mark";
    ctx.fillStyle = mark ? "rgba(52,211,153,0.22)" : "rgba(251,113,133,0.22)";
    ctx.fillRect(xA, lane.top, xB - xA, lane.h);
    ctx.strokeStyle = mark ? "#34d399" : "#fb7185";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(xA + 0.5, lane.top + 0.5, xB - xA - 1, lane.h - 1);
    ctx.setLineDash([]);
    var label = (mark ? "标记" : "擦除") + " [" + dr.s + "," + dr.e + ")";
    ctx.font = "600 11px ui-monospace, monospace";
    ctx.fillStyle = mark ? "#34d399" : "#fb7185";
    ctx.textAlign = "left";
    ctx.fillText(label, xA + 6, lane.top + 18);
  };

  /* ------------------------------ overlay ------------------------------ */

  WaveView.prototype.renderOverlay = function () {
    if (!this.octx) return;
    var ctx = this.octx, W = this.W, H = this.H, dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    var L = this.layout || this._metrics();

    if (this.hover) {
      var hx = this.frameToX(this.hover.frame);
      ctx.strokeStyle = "rgba(226,232,240,0.55)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(hx + 0.5, L.rulerH); ctx.lineTo(hx + 0.5, H - 4); ctx.stroke();
    }
    if (this.playFrame != null && this.data) {
      var px = this.frameToX(this.playFrame);
      if (px >= L.x0 - 1 && px <= L.x1 + 1) {
        ctx.strokeStyle = "#f8fafc";
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(px + 0.5, L.rulerH - 2); ctx.lineTo(px + 0.5, H - 2); ctx.stroke();
        ctx.fillStyle = "#f8fafc";
        ctx.beginPath();
        ctx.moveTo(px - 5, L.rulerH - 2); ctx.lineTo(px + 5, L.rulerH - 2); ctx.lineTo(px, L.rulerH + 5);
        ctx.closePath(); ctx.fill();
      }
    }
  };

  /* ------------------------------ overview ------------------------------ */

  WaveView.prototype.renderOverview = function () {
    if (!this.gctx || !this.data) return;
    var ctx = this.gctx, W = this.OW, H = this.OH, dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    var d = this.data, N = d.N;
    var pad = 4, top = pad, bot = H - pad, mid = (top + bot) / 2, amp = (bot - top) / 2 - 2;
    ctx.fillStyle = "rgba(15,23,42,0.6)";
    ctx.fillRect(0, 0, W, H);

    // mask bands
    for (var c = 0; c < 2; c++) {
      var ivs = d.regions[c] || [];
      ctx.fillStyle = CH_SOFT[c] + "0.5)";
      for (var i = 0; i < ivs.length; i++) {
        var xA = ivs[i][0] / N * W, xB = ivs[i][1] / N * W;
        ctx.fillRect(xA, top, Math.max(1, xB - xA), bot - top);
      }
    }
    // peaks per column (both channels)
    var cols = Math.floor(W);
    ctx.lineWidth = 1;
    for (var c2 = 0; c2 < 2; c2++) {
      ctx.strokeStyle = CH_SOFT[c2] + "0.9)";
      ctx.beginPath();
      for (var x = 0; x < cols; x++) {
        var f0 = Math.floor(x / cols * N), f1 = Math.max(f0 + 1, Math.floor((x + 1) / cols * N));
        var vmin = 0, vmax = 0;
        for (var f = f0; f < f1; f++) {
          var v = d.pcm[2 * f + c2] / 32768;
          if (v < vmin) vmin = v; if (v > vmax) vmax = v;
        }
        var yHi = mid - vmax * amp, yLo = mid - vmin * amp;
        ctx.moveTo(x + 0.5, yHi); ctx.lineTo(x + 0.5, Math.max(yHi + 0.5, yLo));
      }
      ctx.stroke();
    }
    // viewport
    var vx0 = this.view.start / N * W, vx1 = this.view.end / N * W;
    ctx.fillStyle = "rgba(251,191,36,0.12)";
    ctx.fillRect(vx0, 0, Math.max(2, vx1 - vx0), H);
    ctx.strokeStyle = "rgba(251,191,36,0.9)";
    ctx.lineWidth = 1.2;
    ctx.strokeRect(vx0 + 0.5, 0.5, Math.max(2, vx1 - vx0) - 1, H - 1);
  };

  /* ------------------------------ interaction ------------------------------ */

  WaveView.prototype._pos = function (e) {
    var r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  WaveView.prototype._bind = function () {
    var self = this;
    var cv = this.canvas;

    cv.addEventListener("wheel", function (e) {
      if (!self.data) return;
      e.preventDefault();
      var p = self._pos(e);
      var L = self._metrics();
      var cursorFrame = self.xToFrame(p.x);
      var span = self.view.end - self.view.start;
      var factor = Math.exp((e.deltaY || 0) * 0.0016);
      if (e.shiftKey || e.deltaX !== 0 && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        var pan = (e.shiftKey ? e.deltaY : e.deltaX) * (span / L.plotW) * 0.8;
        self._panBy(pan);
        return;
      }
      var minSpan = Math.max(8, Math.min(200, self.data.N / 4));
      var newSpan = Math.max(minSpan, Math.min(self.data.N, span * factor));
      var ratio = (cursorFrame - self.view.start) / span;
      var newStart = cursorFrame - ratio * newSpan;
      var newEnd = newStart + newSpan;
      if (newStart < 0) { newEnd -= newStart; newStart = 0; }
      if (newEnd > self.data.N) { newStart -= (newEnd - self.data.N); newEnd = self.data.N; if (newStart < 0) newStart = 0; }
      self.view = { start: newStart, end: newEnd };
      self.requestRender();
      if (self.cb.onViewChange) self.cb.onViewChange(self.view);
    }, { passive: false });

    cv.addEventListener("pointerdown", function (e) {
      if (!self.data) return;
      cv.setPointerCapture(e.pointerId);
      var p = self._pos(e);
      var ch = self.laneAtY(p.y);
      var frame = self.xToFrame(p.x);
      var tool = self.data.tool || "select";
      if (tool === "mark" || tool === "erase") {
        if (ch < 0) return;
        self.drag = { kind: tool, ch: ch, x0: p.x, y0: p.y, t0: frame, t1: frame, s: Math.floor(frame), e: Math.floor(frame) + 1, moved: false };
        cv.style.cursor = tool === "mark" ? "crosshair" : "crosshair";
        self.requestRender();
        return;
      }
      // select tool: region hit -> select; otherwise pan
      var hit = self._hitRegion(p.x, p.y);
      if (hit) {
        if (self.cb.onSelectRegion) self.cb.onSelectRegion(hit);
        self.drag = { kind: "select-hit", ch: hit.ch, index: hit.index, x0: p.x };
      } else if (ch >= 0 || p.y < (self.layout ? self.layout.rulerH : 24)) {
        self.drag = { kind: "pan", x0: p.x, viewStart: self.view.start, viewEnd: self.view.end };
        cv.style.cursor = "grabbing";
      }
    });

    cv.addEventListener("pointermove", function (e) {
      if (!self.data) return;
      var p = self._pos(e);
      var frame = self.xToFrame(p.x);
      self.setHover({ frame: frame, x: p.x, y: p.y, ch: self.laneAtY(p.y) });
      if (self.cb.onHover) self.cb.onHover({ frame: frame, x: p.x, y: p.y, ch: self.laneAtY(p.y), clientX: e.clientX, clientY: e.clientY });

      var dr = self.drag;
      if (!dr) {
        var hit = self._hitRegion(p.x, p.y);
        cv.style.cursor = (self.data.tool === "mark" || self.data.tool === "erase") ? "crosshair" : (hit ? "pointer" : "default");
        return;
      }
      if (dr.kind === "mark" || dr.kind === "erase") {
        var t = self.xToFrame(p.x);
        if (Math.abs(p.x - dr.x0) > 3) dr.moved = true;
        dr.t1 = t;
        var a = Math.floor(Math.min(dr.t0, t));
        var b = Math.ceil(Math.max(dr.t0, t));
        a = Math.max(0, a); b = Math.min(self.data.N, b);
        if (b <= a) b = Math.min(self.data.N, a + 1);
        dr.s = a; dr.e = b;
        self.requestRender();
      } else if (dr.kind === "pan") {
        var L = self._metrics();
        var df = -(p.x - dr.x0) / L.plotW * (dr.viewEnd - dr.viewStart);
        var ns = dr.viewStart + df, ne = dr.viewEnd + df;
        if (ns < 0) { ne -= ns; ns = 0; }
        if (ne > self.data.N) { ns -= (ne - self.data.N); ne = self.data.N; if (ns < 0) ns = 0; }
        self.view = { start: ns, end: ne };
        self.requestRender();
        if (self.cb.onViewChange) self.cb.onViewChange(self.view);
      }
    });

    function endDrag(e) {
      var dr = self.drag;
      self.drag = null;
      cv.style.cursor = (self.data && (self.data.tool === "mark" || self.data.tool === "erase")) ? "crosshair" : "default";
      if (!dr) return;
      if (dr.kind === "mark" || dr.kind === "erase") {
        if (!dr.moved) {
          // click -> single frame half-open interval
          var f = Math.max(0, Math.min(self.data.N - 1, Math.floor(dr.t0)));
          dr.s = f; dr.e = f + 1;
        }
        if (self.cb.onCommitRegion) self.cb.onCommitRegion({ kind: dr.kind, ch: dr.ch, s: dr.s, e: dr.e, moved: dr.moved });
        self.requestRender();
      } else if (dr.kind === "select-hit") {
        // click on band already fired selection on pointerdown; nothing else
      }
    }
    cv.addEventListener("pointerup", endDrag);
    cv.addEventListener("pointercancel", function () { self.drag = null; self.requestRender(); });
    cv.addEventListener("pointerleave", function () {
      self.setHover(null);
      if (self.cb.onHover) self.cb.onHover(null);
    });
    cv.addEventListener("dblclick", function (e) {
      if (!self.data) return;
      var p = self._pos(e);
      var hit = self._hitRegion(p.x, p.y);
      if (hit && self.cb.onPlayRegion) self.cb.onPlayRegion(hit);
    });

    // Overview navigation
    if (this.overview) {
      var ov = this.overview;
      var ovDrag = null;
      function ovPos(ev) { var r = ov.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; }
      ov.addEventListener("pointerdown", function (e) {
        if (!self.data) return;
        ov.setPointerCapture(e.pointerId);
        var p = ovPos(e);
        ovDrag = { x0: p.x };
        self._overviewCenter(p.x);
      });
      ov.addEventListener("pointermove", function (e) {
        if (!ovDrag) return;
        self._overviewCenter(ovPos(e).x);
      });
      ov.addEventListener("pointerup", function () { ovDrag = null; });
    }
  };

  WaveView.prototype._overviewCenter = function (x) {
    if (!this.data) return;
    var f = x / this.OW * this.data.N;
    var span = this.view.end - this.view.start;
    var s = f - span / 2, e = s + span;
    if (s < 0) { e -= s; s = 0; }
    if (e > this.data.N) { s -= (e - this.data.N); e = this.data.N; if (s < 0) s = 0; }
    this.view = { start: s, end: e };
    this.requestRender();
    this.renderOverview();
    if (this.cb.onViewChange) this.cb.onViewChange(this.view);
  };

  WaveView.prototype.panBy = function (frames) {
    var span = this.view.end - this.view.start;
    var s = this.view.start + frames, e = this.view.end + frames;
    if (s < 0) { e -= s; s = 0; }
    if (e > this.data.N) { s -= (e - this.data.N); e = this.data.N; if (s < 0) s = 0; }
    this.view = { start: s, end: e };
    this.requestRender();
    if (this.cb.onViewChange) this.cb.onViewChange(this.view);
  };

  WaveView.prototype.zoomBy = function (factor, centerFrame) {
    if (!this.data) return;
    var span = this.view.end - this.view.start;
    var cf = centerFrame != null ? centerFrame : (this.view.start + span / 2);
    var newSpan = Math.max(8, Math.min(this.data.N, span * factor));
    var ratio = (cf - this.view.start) / span;
    var s = cf - ratio * newSpan, e = s + newSpan;
    if (s < 0) { e -= s; s = 0; }
    if (e > this.data.N) { s -= (e - this.data.N); e = this.data.N; if (s < 0) s = 0; }
    this.view = { start: s, end: e };
    this.requestRender();
    if (this.cb.onViewChange) this.cb.onViewChange(this.view);
  };

  WaveView.prototype.fit = function () {
    if (!this.data) return;
    this.view = { start: 0, end: this.data.N };
    this.requestRender();
    this.renderOverview();
    if (this.cb.onViewChange) this.cb.onViewChange(this.view);
  };

  return { WaveView: WaveView, CH_COLORS: CH_COLORS, fmtTime: fmtTime };
});
