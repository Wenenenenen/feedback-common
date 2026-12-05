/*!
 * BoomTimeline —— 逐帧档位曲线（零依赖 Canvas）
 * 实际档实线 + 选择上限虚线 + 阻塞帧红点 + 切镜竖线；
 * 支持点击 / 拖动跳帧与悬停十字线 tooltip。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BoomTimeline = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var C = {
    accent: '#38bdf8',
    ceil: '#fbbf24',
    bad: '#f87171',
    cut: '#2dd4bf',
    fg: '#e7edf9',
    dim: '#9dabd0',
    faint: '#68769a',
    grid: 'rgba(126,152,205,0.13)',
    cursor: 'rgba(231,237,249,0.55)'
  };

  function BoomTimeline(canvas, opts) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts || {};
    this.records = [];
    this.frame = 0;
    this.hoverFrame = null;
    this._dragging = false;
    this.canvas.style.touchAction = 'none';
    this._bind();
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(this.render.bind(this));
      this._ro.observe(canvas);
    }
  }

  BoomTimeline.prototype.setData = function (records) {
    this.records = records || [];
    this.frame = Math.min(this.frame, Math.max(0, this.records.length - 1));
    this.render();
  };
  BoomTimeline.prototype.setFrame = function (f) {
    this.frame = f;
    this.render();
  };

  BoomTimeline.prototype._layout = function (W, H) {
    return { L: 48, R: 14, T: 12, B: 24, W: W, H: H };
  };
  BoomTimeline.prototype._x = function (f, lay) {
    var n = this.records.length;
    var pw = lay.W - lay.L - lay.R;
    if (n <= 1) return lay.L + pw / 2;
    return lay.L + (f / (n - 1)) * pw;
  };
  BoomTimeline.prototype._y = function (t, lay) {
    var ph = lay.H - lay.T - lay.B;
    return lay.T + ph * (1 - t / 1024);
  };
  BoomTimeline.prototype._frameFromEvent = function (e) {
    var r = this.canvas.getBoundingClientRect();
    var W = r.width, H = r.height;
    var lay = this._layout(W, H);
    var x = e.clientX - r.left;
    var pw = lay.W - lay.L - lay.R;
    var n = this.records.length;
    if (n <= 1) return 0;
    var f = Math.round(((x - lay.L) / pw) * (n - 1));
    return Math.max(0, Math.min(n - 1, f));
  };

  BoomTimeline.prototype._bind = function () {
    var cv = this.canvas;
    cv.addEventListener('pointerdown', function (e) {
      this._dragging = true;
      try { cv.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
      var f = this._frameFromEvent(e);
      this.hoverFrame = f;
      if (this.opts.onSeek) this.opts.onSeek(f, 'timeline');
      this.render();
    }.bind(this));
    cv.addEventListener('pointermove', function (e) {
      var f = this._frameFromEvent(e);
      var changed = f !== this.hoverFrame;
      this.hoverFrame = f;
      if (this._dragging && this.opts.onSeek) this.opts.onSeek(f, 'timeline-drag');
      if (changed || this._dragging) this.render();
    }.bind(this));
    var end = function () { this._dragging = false; }.bind(this);
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('pointerleave', function () {
      this.hoverFrame = null;
      this._dragging = false;
      this.render();
    }.bind(this));
  };

  BoomTimeline.prototype.render = function () {
    var cv = this.canvas, ctx = this.ctx;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var W = cv.clientWidth || 600, H = cv.clientHeight || 168;
    var pw = Math.round(W * dpr), ph = Math.round(H * dpr);
    if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    var lay = this._layout(W, H);
    var n = this.records.length;
    if (!n) {
      ctx.fillStyle = C.faint;
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('暂无记录', W / 2, H / 2);
      return;
    }

    // 横向档位网格 + y 标签
    ctx.save();
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    [0, 256, 512, 768, 1024].forEach(function (t) {
      var y = this._y(t, lay);
      ctx.strokeStyle = C.grid;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(lay.L, y); ctx.lineTo(W - lay.R, y); ctx.stroke();
      ctx.fillStyle = C.faint;
      ctx.fillText(String(t), lay.L - 7, y);
    }, this);

    // 纵向帧刻度（约 6 个）
    var tickCount = Math.min(6, n);
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (var i = 0; i < tickCount; i++) {
      var f = tickCount === 1 ? 0 : Math.round((i / (tickCount - 1)) * (n - 1));
      var x = this._x(f, lay);
      ctx.strokeStyle = C.grid;
      ctx.beginPath(); ctx.moveTo(x, lay.T); ctx.lineTo(x, H - lay.B); ctx.stroke();
      ctx.fillStyle = C.faint;
      ctx.fillText(String(f), x, H - lay.B + 6);
    }
    ctx.restore();

    // 切镜竖线（合并为一条路径）
    ctx.save();
    ctx.strokeStyle = 'rgba(45,212,191,0.20)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    this.records.forEach(function (r) {
      if (r.cut) { var x = this._x(r.frame, lay); ctx.moveTo(x, lay.T); ctx.lineTo(x, H - lay.B); }
    }, this);
    ctx.stroke();
    ctx.restore();

    // 选择上限虚线（阶梯感：逐帧连线即可）
    ctx.save();
    ctx.strokeStyle = hexA(C.ceil, 0.85);
    ctx.lineWidth = 1.6;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    this.records.forEach(function (r, i) {
      var x = this._x(r.frame, lay), y = this._y(r.ceiling, lay);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }, this);
    ctx.stroke();
    ctx.restore();

    // 实际档面积 + 线
    var grad = ctx.createLinearGradient(0, lay.T, 0, H - lay.B);
    grad.addColorStop(0, 'rgba(56,189,248,0.22)');
    grad.addColorStop(1, 'rgba(56,189,248,0.01)');
    ctx.beginPath();
    this.records.forEach(function (r, i) {
      var x = this._x(r.frame, lay), y = this._y(r.tier, lay);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }, this);
    var lastX = this._x(n - 1, lay), baseY = this._y(0, lay);
    ctx.lineTo(lastX, baseY);
    ctx.lineTo(this._x(0, lay), baseY);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.save();
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    this.records.forEach(function (r, i) {
      var x = this._x(r.frame, lay), y = this._y(r.tier, lay);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }, this);
    ctx.stroke();
    ctx.restore();

    // 阻塞帧红点
    ctx.save();
    this.records.forEach(function (r) {
      if (r.blocked) {
        var x = this._x(r.frame, lay), y = this._y(r.tier, lay);
        ctx.beginPath(); ctx.arc(x, y, 3.1, 0, Math.PI * 2);
        ctx.fillStyle = C.bad; ctx.fill();
        ctx.strokeStyle = 'rgba(10,14,23,0.9)'; ctx.lineWidth = 1.2; ctx.stroke();
      }
    }, this);
    ctx.restore();

    // 当前帧游标 + 端点
    var cx = this._x(this.frame, lay);
    var cur = this.records[this.frame];
    ctx.save();
    ctx.strokeStyle = C.cursor;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(cx, lay.T); ctx.lineTo(cx, H - lay.B); ctx.stroke();
    if (cur) {
      var cy = this._y(cur.tier, lay);
      ctx.beginPath(); ctx.arc(cx, cy, 4.2, 0, Math.PI * 2);
      ctx.fillStyle = '#f2f9ff'; ctx.fill();
      ctx.strokeStyle = cur.blocked ? C.bad : C.accent; ctx.lineWidth = 2.2; ctx.stroke();
    }
    ctx.restore();

    // 悬停十字线 + tooltip
    if (this.hoverFrame !== null && this.hoverFrame !== this.frame) {
      var hf = this.hoverFrame;
      var hr = this.records[hf];
      if (hr) {
        var hx = this._x(hf, lay);
        ctx.save();
        ctx.strokeStyle = 'rgba(231,237,249,0.35)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath(); ctx.moveTo(hx, lay.T); ctx.lineTo(hx, H - lay.B); ctx.stroke();
        ctx.restore();
        this._drawTooltip(ctx, W, H, lay, hx, hr);
      }
    }
  };

  BoomTimeline.prototype._drawTooltip = function (ctx, W, H, lay, x, r) {
    var lines = [
      '帧 ' + r.frame + (r.cut ? '  · 切镜' : ''),
      (r.blocked ? '阻塞 · 记零档' : '实际档 ' + r.tier + ' / 1024'),
      '上限 ' + r.ceiling + (r.prevTier === null ? '' : '（上拍 ' + r.prevTier + '）')
    ];
    ctx.save();
    ctx.font = '11px ui-monospace, Consolas, monospace';
    var w = 0;
    lines.forEach(function (s) { w = Math.max(w, ctx.measureText(s).width); });
    w += 18;
    var h = 16 * lines.length + 12;
    var tx = x + 12;
    if (tx + w > W - 6) tx = x - w - 12;
    var ty = lay.T + 4;
    if (ty + h > H - lay.B) ty = H - lay.B - h - 4;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(tx, ty, w, h, 8); else ctx.rect(tx, ty, w, h);
    ctx.fillStyle = 'rgba(10,15,27,0.94)';
    ctx.fill();
    ctx.strokeStyle = r.blocked ? 'rgba(248,113,113,0.6)' : 'rgba(56,189,248,0.5)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    lines.forEach(function (s, i) {
      ctx.fillStyle = i === 0 ? C.fg : (r.blocked && i === 1 ? C.bad : C.dim);
      ctx.fillText(s, tx + 9, ty + 13 + i * 16);
    });
    ctx.restore();
  };

  function hexA(hex, a) {
    var h = hex.replace('#', '');
    var n = parseInt(h, 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }

  return BoomTimeline;
});
