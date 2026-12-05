/*!
 * BoomView3D —— 零依赖 Canvas 2D 三维检视器
 * 自写轨道相机（环绕 / 缩放 / 视角预设）、透视投影、AABB 线框+面绘制、
 * 射线拾取挡盒、臂段 / 机位 / 接触段高亮。不使用任何现成 3D 或碰撞库。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BoomView3D = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var COLORS = {
    accent: '#38bdf8',
    accentLight: '#7dd3fc',
    ceil: '#fbbf24',
    good: '#34d399',
    bad: '#f87171',
    cut: '#2dd4bf',
    arm: '#fb923c',
    point: '#c084fc',
    fg: '#e7edf9',
    dim: '#9dabd0',
    faint: '#68769a',
    contact: '#ffe08a'
  };

  function hexToRgba(hex, a) {
    var h = hex.replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
  function scale(a, k) { return [a[0] * k, a[1] * k, a[2] * k]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  function norm(a) { var l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  function niceStep(range, targetCount) {
    if (range <= 0) return 1;
    var raw = range / targetCount;
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var n = raw / mag;
    var step = n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10;
    return step * mag;
  }

  // 盒角点：bit0=xmax bit1=ymax bit2=zmax
  function boxCorners(b) {
    var mn = b.min, mx = b.max, out = [];
    for (var i = 0; i < 8; i++) {
      out.push([
        (i & 1) ? mx[0] : mn[0],
        (i & 2) ? mx[1] : mn[1],
        (i & 4) ? mx[2] : mn[2]
      ]);
    }
    return out;
  }
  var FACES = [
    [0, 2, 6, 4], // x min
    [1, 5, 7, 3], // x max
    [0, 1, 5, 4], // y min
    [2, 3, 7, 6], // y max
    [0, 1, 3, 2], // z min
    [4, 6, 7, 5]  // z max
  ];
  var EDGES = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7]
  ];

  function BoomView3D(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.state = null;
    this.scene = null;
    this.cam = null;
    this.az = -0.62;
    this.el = 0.42;
    this.distMul = 1;
    this.hoverId = null;
    this._pointers = new Map();
    this._drag = null;
    this._pinchDist = 0;
    this.onPickBox = null;
    this.onHoverBox = null;
    this._bind();
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(function () { if (this.state) this.render(this.state); }.bind(this));
      this._ro.observe(canvas);
    }
  }

  BoomView3D.prototype.setScene = function (scene) {
    this.scene = scene; // {frames:[{look,ideal}], boxes:[normalized box], radius}
    var mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, Infinity].map(function () { return -Infinity; });
    var pts = [];
    (scene.frames || []).forEach(function (fr) { pts.push(fr.look, fr.ideal); });
    (scene.boxes || []).forEach(function (b) {
      var r = scene.radius || 0;
      var lo = [b.min[0] - r, b.min[1] - r, b.min[2] - r];
      var hi = [b.max[0] + r, b.max[1] + r, b.max[2] + r];
      pts.push(lo, hi);
      for (var i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], lo[i]); mx[i] = Math.max(mx[i], hi[i]); }
    });
    pts.forEach(function (p) {
      for (var i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], p[i]); mx[i] = Math.max(mx[i], p[i]); }
    });
    if (!isFinite(mn[0])) { mn = [-10, -10, -10]; mx = [10, 10, 10]; }
    this.bounds = {
      min: mn, max: mx,
      center: [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2],
      radius: 0
    };
    var c = this.bounds.center;
    pts.forEach(function (p) {
      this.bounds.radius = Math.max(this.bounds.radius, Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]));
    }.bind(this));
    if (this.bounds.radius < 1e-6) this.bounds.radius = 10;
    this.resetView();
  };

  BoomView3D.prototype.resetView = function () {
    this.az = -0.62; this.el = 0.42; this.distMul = 1;
  };
  BoomView3D.prototype.setPreset = function (name) {
    if (name === 'iso') { this.az = -0.62; this.el = 0.42; }
    else if (name === 'front') { this.az = 0; this.el = 0; }
    else if (name === 'side') { this.az = Math.PI / 2; this.el = 0; }
    else if (name === 'top') { this.az = 0; this.el = 1.54; }
  };

  BoomView3D.prototype._bind = function () {
    var cv = this.canvas;
    cv.addEventListener('pointerdown', this._onPointerDown.bind(this));
    cv.addEventListener('pointermove', this._onPointerMove.bind(this));
    cv.addEventListener('pointerup', this._onPointerUp.bind(this));
    cv.addEventListener('pointercancel', this._onPointerUp.bind(this));
    cv.addEventListener('pointerleave', function () { this.hoverId = null; }.bind(this));
    cv.addEventListener('wheel', this._onWheel.bind(this), { passive: false });
    cv.addEventListener('dblclick', function () {
      this.resetView();
      if (this.state) this.render(this.state);
      if (typeof this.onViewChange === 'function') this.onViewChange();
    }.bind(this));
  };

  BoomView3D.prototype._eventPos = function (e) {
    var r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  BoomView3D.prototype._onPointerDown = function (e) {
    var p = this._eventPos(e);
    try { this.canvas.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
    this._pointers.set(e.pointerId, p);
    if (this._pointers.size === 1) {
      this._drag = { x: p.x, y: p.y, lastX: p.x, lastY: p.y, moved: false, id: e.pointerId };
      this.canvas.classList.add('dragging');
    } else if (this._pointers.size === 2) {
      var ps = Array.from(this._pointers.values());
      this._pinchDist = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y);
      this._drag = null;
    }
  };

  BoomView3D.prototype._onPointerMove = function (e) {
    var p = this._eventPos(e);
    if (this._pointers.has(e.pointerId)) this._pointers.set(e.pointerId, p);

    if (this._pointers.size === 2) {
      var ps = Array.from(this._pointers.values());
      var d = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y);
      if (this._pinchDist > 0 && d > 0) {
        this.distMul = clamp(this.distMul * (this._pinchDist / d), 0.32, 4.5);
        if (this.state) this.render(this.state);
      }
      this._pinchDist = d;
      return;
    }

    if (this._drag && this._drag.id === e.pointerId) {
      var dx = p.x - this._drag.lastX;
      var dy = p.y - this._drag.lastY;
      this._drag.lastX = p.x; this._drag.lastY = p.y;
      if (Math.hypot(p.x - this._drag.x, p.y - this._drag.y) > 5) this._drag.moved = true;
      this.az -= dx * 0.0062;
      this.el = clamp(this.el + dy * 0.0062, -1.52, 1.52);
      if (this.state) this.render(this.state);
      if (typeof this.onViewChange === 'function') this.onViewChange();
      return;
    }

    // 悬停拾取
    var id = this.pick(p.x, p.y);
    if (id !== this.hoverId) {
      this.hoverId = id;
      this.canvas.classList.toggle('pickable', !!id);
      if (typeof this.onHoverBox === 'function') this.onHoverBox(id);
      if (this.state) this.render(this.state);
    }
  };

  BoomView3D.prototype._onPointerUp = function (e) {
    var p = this._eventPos(e);
    var wasDrag = this._drag;
    this._pointers.delete(e.pointerId);
    if (this._pointers.size < 2) this._pinchDist = 0;
    if (this._pointers.size === 0) {
      this.canvas.classList.remove('dragging');
      if (wasDrag && wasDrag.id === e.pointerId && !wasDrag.moved) {
        var id = this.pick(p.x, p.y);
        if (typeof this.onPickBox === 'function') this.onPickBox(id);
      }
      this._drag = null;
    }
  };

  BoomView3D.prototype._onWheel = function (e) {
    e.preventDefault();
    this.distMul = clamp(this.distMul * Math.exp(e.deltaY * 0.0011), 0.32, 4.5);
    if (this.state) this.render(this.state);
    if (typeof this.onViewChange === 'function') this.onViewChange();
  };

  /* ---------- 相机与投影 ---------- */
  BoomView3D.prototype._camera = function (W, H) {
    var b = this.bounds;
    var fov = 40 * Math.PI / 180; // 垂直视场角
    var focal = (H / 2) / Math.tan(fov / 2);
    // 窄屏（竖屏）时水平视场更窄，按宽高比取限制维度，保证包围球两轴都入画
    var aspect = W / Math.max(1, H);
    var effHalf = Math.atan(Math.tan(fov / 2) * Math.min(1, aspect));
    var dist = (b.radius / Math.sin(effHalf)) * 1.16 * this.distMul;
    var ce = Math.cos(this.el), se = Math.sin(this.el);
    var eye = [
      b.center[0] + dist * ce * Math.sin(this.az),
      b.center[1] + dist * se,
      b.center[2] + dist * ce * Math.cos(this.az)
    ];
    var f = norm(sub(b.center, eye));
    var upRef = Math.abs(f[1]) > 0.985 ? [0, 0, 1] : [0, 1, 0];
    var right = norm(cross(f, upRef));
    var up = cross(right, f);
    return { eye: eye, f: f, right: right, up: up, focal: focal, W: W, H: H };
  };

  BoomView3D.prototype._project = function (cam, p) {
    var r = sub(p, cam.eye);
    var z = dot(r, cam.f);
    var x = dot(r, cam.right);
    var y = dot(r, cam.up);
    return { x: cam.W / 2 + (cam.focal * x) / z, y: cam.H / 2 - (cam.focal * y) / z, z: z };
  };

  BoomView3D.prototype.pick = function (mx, my) {
    if (!this.cam || !this.scene) return null;
    var cam = this.cam;
    var cx = (mx - cam.W / 2) / cam.focal;
    var cy = (cam.H / 2 - my) / cam.focal;
    var dir = norm(add(add(scale(cam.right, cx), scale(cam.up, cy)), cam.f));
    var o = cam.eye;
    var best = null, bestT = Infinity;
    (this.scene.boxes || []).forEach(function (b, idx) {
      var L = b.min, H = b.max;
      var tmin = 0, tmax = Infinity;
      for (var i = 0; i < 3; i++) {
        if (Math.abs(dir[i]) < 1e-12) {
          if (o[i] < L[i] || o[i] > H[i]) return;
        } else {
          var t1 = (L[i] - o[i]) / dir[i];
          var t2 = (H[i] - o[i]) / dir[i];
          if (t1 > t2) { var tmp = t1; t1 = t2; t2 = tmp; }
          tmin = Math.max(tmin, t1);
          tmax = Math.min(tmax, t2);
          if (tmin > tmax) return;
        }
      }
      if (tmax >= Math.max(0, tmin) && tmin < bestT && tmax > 0) {
        bestT = Math.max(0, tmin); best = b.id;
      }
    });
    return best;
  };

  /* ---------- 绘制辅助 ---------- */
  BoomView3D.prototype._line3 = function (cam, a, b, style, width, dash) {
    var ctx = this.ctx;
    var pa = this._project(cam, a), pb = this._project(cam, b);
    ctx.save();
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.moveTo(pa.x, pa.y);
    ctx.lineTo(pb.x, pb.y);
    ctx.stroke();
    ctx.restore();
  };

  BoomView3D.prototype._haloText = function (text, x, y, color, font, align, halo) {
    var ctx = this.ctx;
    ctx.save();
    ctx.font = font || '11px ui-monospace, Consolas, monospace';
    ctx.textAlign = align || 'left';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3.2;
    ctx.strokeStyle = halo || 'rgba(6,10,19,0.85)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  };

  BoomView3D.prototype._chip = function (text, x, y, color, align) {
    var ctx = this.ctx;
    ctx.save();
    ctx.font = '700 11px ui-monospace, Consolas, monospace';
    var w = ctx.measureText(text).width + 12;
    var h = 18;
    var x0 = align === 'center' ? x - w / 2 : (align === 'right' ? x - w : x);
    var y0 = y - h / 2;
    x0 = clamp(x0, 4, this.canvas.clientWidth - w - 4);
    y0 = clamp(y0, 4, this.canvas.clientHeight - h - 4);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x0, y0, w, h, 6);
    else ctx.rect(x0, y0, w, h);
    ctx.fillStyle = 'rgba(8,13,24,0.82)';
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x0 + 6, y0 + h / 2 + 0.5);
    ctx.restore();
    return { x: x0, y: y0, w: w, h: h };
  };

  /* ---------- 主渲染 ---------- */
  BoomView3D.prototype.render = function (state) {
    this.state = state;
    var cv = this.canvas, ctx = this.ctx;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var W = cv.clientWidth || 600, H = cv.clientHeight || 420;
    var pw = Math.round(W * dpr), ph = Math.round(H * dpr);
    if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    var cam = this._camera(W, H);
    this.cam = cam;

    if (state.showGrid) this._drawGrid(cam);
    this._drawBoxes(cam, state);
    this._drawContacts(cam, state);
    this._drawArm(cam, state);
    this._drawBoxLabels(cam, state);
    this._drawGizmo(cam, W, H);
  };

  BoomView3D.prototype._drawGrid = function (cam) {
    var ctx = this.ctx, b = this.bounds;
    var y0 = b.min[1];
    var x0 = b.min[0], x1 = b.max[0], z0 = b.min[2], z1 = b.max[2];
    var step = niceStep(Math.max(x1 - x0, z1 - z0), 12);
    ctx.save();
    ctx.lineWidth = 1;
    // X 向线（沿 x，固定 z）
    for (var z = Math.ceil(z0 / step) * step; z <= z1 + 1e-9; z += step) {
      var major = Math.abs(Math.round(z / step) % 5) === 0;
      this._line3(cam, [x0, y0, z], [x1, y0, z], major ? COLORS_GRID_MAJOR : COLORS_GRID, 1);
    }
    // Z 向线（沿 z，固定 x）
    for (var x = Math.ceil(x0 / step) * step; x <= x1 + 1e-9; x += step) {
      var majorX = Math.abs(Math.round(x / step) % 5) === 0;
      this._line3(cam, [x, y0, z0], [x, y0, z1], majorX ? COLORS_GRID_MAJOR : COLORS_GRID, 1);
    }
    // 世界原点轴在网格上的投影线
    if (0 >= x0 && 0 <= x1) this._line3(cam, [0, y0, z0], [0, y0, z1], hexToRgba(COLORS.bad, 0.35), 1.4);
    if (0 >= z0 && 0 <= z1) this._line3(cam, [x0, y0, 0], [x1, y0, 0], hexToRgba(COLORS.accent, 0.35), 1.4);
    // 网格边框
    this._line3(cam, [x0, y0, z0], [x1, y0, z0], COLORS_GRID_MAJOR, 1.2);
    this._line3(cam, [x1, y0, z0], [x1, y0, z1], COLORS_GRID_MAJOR, 1.2);
    this._line3(cam, [x1, y0, z1], [x0, y0, z1], COLORS_GRID_MAJOR, 1.2);
    this._line3(cam, [x0, y0, z1], [x0, y0, z0], COLORS_GRID_MAJOR, 1.2);
    ctx.restore();
  };

  var COLORS_GRID = 'rgba(126,152,205,0.10)';
  var COLORS_GRID_MAJOR = 'rgba(126,152,205,0.20)';

  BoomView3D.prototype._drawBoxes = function (cam, state) {
    var ctx = this.ctx;
    var boxes = state.boxes || [];

    // ---- 面填充（按平均深度远→近排序） ----
    var faces = [];
    boxes.forEach(function (bv) {
      var corners = boxCorners({ min: bv.min, max: bv.max }).map(function (p) { return this._project(cam, p); }, this);
      var base = bv.kind === 'point' ? COLORS.point : COLORS.arm;
      var fill;
      if (!bv.active) fill = 'rgba(148,163,184,0.040)';
      else if (bv.hit) fill = hexToRgba(COLORS.bad, 0.17);
      else if (bv.selected) fill = hexToRgba(base, 0.15);
      else if (bv.hover) fill = hexToRgba(base, 0.13);
      else fill = hexToRgba(base, 0.075);
      FACES.forEach(function (f) {
        var pts = f.map(function (ci) { return corners[ci]; });
        var depth = pts.reduce(function (s, p) { return s + p.z; }, 0) / 4;
        faces.push({ pts: pts, depth: depth, fill: fill });
      });
    }, this);
    faces.sort(function (a, b) { return b.depth - a.depth; });
    faces.forEach(function (fc) {
      ctx.beginPath();
      ctx.moveTo(fc.pts[0].x, fc.pts[0].y);
      for (var i = 1; i < 4; i++) ctx.lineTo(fc.pts[i].x, fc.pts[i].y);
      ctx.closePath();
      ctx.fillStyle = fc.fill;
      ctx.fill();
    });

    // ---- 扩盒虚线轮廓 ----
    if (state.showExpanded) {
      boxes.forEach(function (bv) {
        var eb = { min: bv.emin, max: bv.emax };
        var base = bv.kind === 'point' ? COLORS.point : COLORS.arm;
        var col = bv.hit ? COLORS.bad : base;
        var alpha = bv.active ? 0.42 : 0.14;
        EDGES.forEach(function (e) {
          var cs = boxCorners(eb);
          this._line3(cam, cs[e[0]], cs[e[1]], hexToRgba(col, alpha), 1, [5, 4]);
        }, this);
      }, this);
    }

    // ---- 原盒实线边（按突出程度排序绘制） ----
    var order = boxes.map(function (bv, i) { return i; });
    var self = this;
    var priority = function (bv) {
      if (bv.hit) return 4;
      if (bv.selected) return 3;
      if (bv.hover || self.hoverId === bv.id) return 2;
      if (bv.active) return 1;
      return 0;
    };
    order.sort(function (i, j) { return priority(boxes[i]) - priority(boxes[j]); });
    order.forEach(function (i) {
      var bv = boxes[i];
      var cs = boxCorners({ min: bv.min, max: bv.max }).map(function (p) { return this._project(cam, p); }, this);
      var col, width, glow = false;
      if (bv.hit) { col = COLORS.bad; width = 2.3; glow = true; }
      else if (bv.selected) { col = COLORS.fg; width = 2.2; }
      else if (bv.hover || this.hoverId === bv.id) { col = '#ffffff'; width = 2; }
      else if (bv.active) { col = bv.kind === 'point' ? COLORS.point : COLORS.arm; width = 1.5; }
      else { col = 'rgba(148,163,184,0.32)'; width = 1; }
      ctx.save();
      if (glow) { ctx.shadowColor = hexToRgba(COLORS.bad, 0.8); ctx.shadowBlur = 10; }
      ctx.strokeStyle = col;
      ctx.lineWidth = width;
      ctx.lineJoin = 'round';
      EDGES.forEach(function (e) {
        ctx.beginPath();
        ctx.moveTo(cs[e[0]].x, cs[e[0]].y);
        ctx.lineTo(cs[e[1]].x, cs[e[1]].y);
        ctx.stroke();
      });
      ctx.restore();
    }, this);
  };

  BoomView3D.prototype._drawContacts = function (cam, state) {
    var ctx = this.ctx;
    (state.boxes || []).forEach(function (bv) {
      var c = bv.contact;
      if (!c) return;
      if (c.type === 'arm' && c.a && c.b) {
        var pa = this._project(cam, c.a), pb = this._project(cam, c.b);
        ctx.save();
        ctx.lineCap = 'round';
        ctx.strokeStyle = 'rgba(255,224,138,0.30)';
        ctx.lineWidth = 8;
        ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke();
        ctx.shadowColor = 'rgba(255,224,138,0.9)'; ctx.shadowBlur = 10;
        ctx.strokeStyle = COLORS.contact;
        ctx.lineWidth = 2.6;
        ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke();
        [pa, pb].forEach(function (p) {
          ctx.beginPath(); ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2);
          ctx.fillStyle = COLORS.contact; ctx.fill();
        });
        ctx.restore();
      } else if (c.type === 'point' && c.point) {
        var p = this._project(cam, c.point);
        ctx.save();
        ctx.beginPath(); ctx.arc(p.x, p.y, 10, 0, Math.PI * 2);
        ctx.strokeStyle = COLORS.contact; ctx.lineWidth = 2.2;
        ctx.shadowColor = 'rgba(255,224,138,0.9)'; ctx.shadowBlur = 12;
        ctx.stroke();
        ctx.beginPath(); ctx.arc(p.x, p.y, 3.4, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.contact; ctx.fill();
        ctx.restore();
      }
    }, this);
  };

  BoomView3D.prototype._drawArm = function (cam, state) {
    var ctx = this.ctx;
    var O = state.O, I = state.I, P = state.P;
    var pO = this._project(cam, O), pI = this._project(cam, I), pP = this._project(cam, P);

    // 理想行程 O→I（虚线）
    this._line3(cam, O, I, 'rgba(157,171,208,0.38)', 1.2, [5, 5]);

    // 档位刻度线（数字标签在机位芯片之后统一绘制，避免被相机线框压住）
    if (state.showTicks) {
      var sx = pI.x - pO.x, sy = pI.y - pO.y;
      var len = Math.hypot(sx, sy);
      if (len > 8) {
        var nx = -sy / len, ny = sx / len;          // 屏幕法向之一
        ctx.save();
        ctx.strokeStyle = 'rgba(157,171,208,0.55)';
        ctx.lineWidth = 1;
        for (var k = 0; k <= 8; k++) {
          var tk = k * 128;
          var q = [O[0] + (I[0] - O[0]) * tk / 1024, O[1] + (I[1] - O[1]) * tk / 1024, O[2] + (I[2] - O[2]) * tk / 1024];
          var pq = this._project(cam, q);
          ctx.beginPath();
          ctx.moveTo(pq.x - nx * 5, pq.y - ny * 5);
          ctx.lineTo(pq.x + nx * 5, pq.y + ny * 5);
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // 伸缩臂 O→P（碰撞时转红）
    var armCol = state.armHit ? COLORS.bad : COLORS.accent;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = hexToRgba(armCol, 0.16);
    ctx.lineWidth = 10;
    ctx.beginPath(); ctx.moveTo(pO.x, pO.y); ctx.lineTo(pP.x, pP.y); ctx.stroke();
    ctx.shadowColor = hexToRgba(armCol, 0.85);
    ctx.shadowBlur = 13;
    ctx.strokeStyle = armCol;
    ctx.lineWidth = 3.4;
    ctx.beginPath(); ctx.moveTo(pO.x, pO.y); ctx.lineTo(pP.x, pP.y); ctx.stroke();
    ctx.restore();

    // 原点 marker
    ctx.save();
    ctx.beginPath(); ctx.arc(pO.x, pO.y, 7.5, 0, Math.PI * 2);
    ctx.strokeStyle = COLORS.good; ctx.lineWidth = 2; ctx.stroke();
    ctx.beginPath(); ctx.arc(pO.x, pO.y, 3.6, 0, Math.PI * 2);
    ctx.fillStyle = COLORS.good; ctx.fill();
    ctx.strokeStyle = 'rgba(4,24,16,0.9)'; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.restore();
    this._haloText('原点 look', pO.x + 11, pO.y + 15, COLORS.good, '700 11px var(--sans), "Microsoft YaHei", sans-serif');

    // 理想机位 marker（菱形）
    ctx.save();
    ctx.translate(pI.x, pI.y); ctx.rotate(Math.PI / 4);
    ctx.fillStyle = 'rgba(157,171,208,0.16)';
    ctx.strokeStyle = COLORS.dim; ctx.lineWidth = 1.8;
    ctx.beginPath(); ctx.rect(-5.5, -5.5, 11, 11); ctx.fill(); ctx.stroke();
    ctx.restore();
    this._haloText('理想 ideal', pI.x + 11, pI.y - 12, COLORS.dim, '600 11px var(--sans), "Microsoft YaHei", sans-serif');

    // 相机体积盒（半宽 radius）+ 朝向原点的视锥
    var r = state.radius || 0;
    if (r > 0) {
      var c8 = [];
      for (var ci = 0; ci < 8; ci++) {
        c8.push([
          P[0] + ((ci & 1) ? r : -r),
          P[1] + ((ci & 2) ? r : -r),
          P[2] + ((ci & 4) ? r : -r)
        ]);
      }
      var ps8 = c8.map(function (p) { return this._project(cam, p); }, this);
      ctx.save();
      ctx.strokeStyle = hexToRgba(COLORS.accentLight, 0.95);
      ctx.lineWidth = 1.5;
      EDGES.forEach(function (e) {
        ctx.beginPath(); ctx.moveTo(ps8[e[0]].x, ps8[e[0]].y); ctx.lineTo(ps8[e[1]].x, ps8[e[1]].y); ctx.stroke();
      });
      ctx.restore();
    }
    var toO = sub(O, P);
    var dO = Math.hypot(toO[0], toO[1], toO[2]);
    if (dO > 1e-6) {
      var dir = scale(toO, 1 / dO);
      var len = Math.min(dO * 0.22, this.bounds.radius * 0.16 + 1);
      var half = len * 0.42;
      var ref = Math.abs(dir[1]) > 0.98 ? [0, 0, 1] : [0, 1, 0];
      var u = norm(cross(dir, ref));
      var v = cross(dir, u);
      var Q = add(P, scale(dir, len));
      var bc = [
        add(add(Q, scale(u, half)), scale(v, half)),
        add(add(Q, scale(u, -half)), scale(v, half)),
        add(add(Q, scale(u, -half)), scale(v, -half)),
        add(add(Q, scale(u, half)), scale(v, -half))
      ];
      var pbc = bc.map(function (p) { return this._project(cam, p); }, this);
      ctx.save();
      ctx.strokeStyle = hexToRgba(COLORS.accentLight, 0.5);
      ctx.lineWidth = 1;
      for (var bi = 0; bi < 4; bi++) {
        ctx.beginPath(); ctx.moveTo(pP.x, pP.y); ctx.lineTo(pbc[bi].x, pbc[bi].y); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(pbc[bi].x, pbc[bi].y);
        ctx.lineTo(pbc[(bi + 1) % 4].x, pbc[(bi + 1) % 4].y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 机位中心
    ctx.save();
    ctx.beginPath(); ctx.arc(pP.x, pP.y, 4.2, 0, Math.PI * 2);
    ctx.fillStyle = '#f2f9ff'; ctx.fill();
    ctx.strokeStyle = armCol; ctx.lineWidth = 2.2; ctx.stroke();
    ctx.restore();

    // 机位档位标签
    var tagColor = state.armHit || state.pointHit ? COLORS.bad : COLORS.accent;
    this._chip(state.tierLabel || ('档 ' + state.tier), pP.x, pP.y - 22, tagColor, 'center');

    // 刻度数字最后绘制（带描边），并避开当前机位附近
    this._drawTickLabels(cam, O, I, pP);
  };

  BoomView3D.prototype._drawTickLabels = function (cam, O, I, pP) {
    if (!this.state || !this.state.showTicks) return;
    var ctx = this.ctx;
    var pO = this._project(cam, O), pI = this._project(cam, I);
    var sx = pI.x - pO.x, sy = pI.y - pO.y;
    var len = Math.hypot(sx, sy);
    if (len < 8) return;
    var nx = -sy / len, ny = sx / len;
    var upN = ny < 0 ? [nx, ny] : [-nx, -ny]; // 屏幕朝上法向
    var downN = [-upN[0], -upN[1]];
    ctx.save();
    ctx.font = '600 10px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(6,10,19,0.92)';
    for (var k = 0; k <= 8; k++) {
      var tk = k * 128;
      if (k === 8) continue; // 1024 端点由「理想 ideal」标注
      if (k !== 0 && k % 2 !== 0) continue; // 数字每 256 档一个（0 除外）
      var q = [
        O[0] + (I[0] - O[0]) * tk / 1024,
        O[1] + (I[1] - O[1]) * tk / 1024,
        O[2] + (I[2] - O[2]) * tk / 1024
      ];
      var pq = this._project(cam, q);
      if (Math.hypot(pq.x - pP.x, pq.y - pP.y) < 30) continue; // 与当前机位芯片/体积盒重叠
      var n = k === 0 ? upN : downN; // 0 在上侧（原点文字在下），其余在下侧
      var lx = pq.x + n[0] * 14, ly = pq.y + n[1] * 14;
      ctx.strokeText(String(tk), lx, ly);
      ctx.fillStyle = 'rgba(196,208,238,0.95)';
      ctx.fillText(String(tk), lx, ly);
    }
    ctx.restore();
  };

  BoomView3D.prototype._drawBoxLabels = function (cam, state) {
    var self = this;
    (state.boxes || []).forEach(function (bv) {
      var hovered = bv.hover || self.hoverId === bv.id;
      if (!bv.active && !bv.selected && !hovered) return;
      var cs = boxCorners({ min: bv.min, max: bv.max }).map(function (p) { return this._project(cam, p); }, this);
      var top = cs[7]; // (max,max,max)
      var col = bv.hit ? COLORS.bad : (bv.kind === 'point' ? COLORS.point : COLORS.arm);
      var text = '#' + bv.id + (bv.hit ? ' ×' : '');
      this._chip(text, top.x + 7, top.y - 8, col, 'left');
    }, this);
  };

  BoomView3D.prototype._drawGizmo = function (cam, W, H) {
    var ctx = this.ctx;
    var gx = 52, gy = H - 50;
    var axes = [
      { v: [1, 0, 0], c: '#ff7a7a', t: 'X' },
      { v: [0, 1, 0], c: '#4ade80', t: 'Y' },
      { v: [0, 0, 1], c: '#60a5fa', t: 'Z' }
    ];
    ctx.save();
    ctx.beginPath(); ctx.arc(gx, gy, 3, 0, Math.PI * 2); ctx.fillStyle = COLORS.faint; ctx.fill();
    axes.forEach(function (a) {
      var sx = dot(a.v, cam.right);
      var sy = -dot(a.v, cam.up);
      var L = 26;
      ctx.strokeStyle = a.c; ctx.lineWidth = 2; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(gx, gy); ctx.lineTo(gx + sx * L, gy + sy * L); ctx.stroke();
      ctx.font = '700 10px ui-monospace, Consolas, monospace';
      ctx.fillStyle = a.c; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(a.t, gx + sx * (L + 10), gy + sy * (L + 10));
    });
    ctx.restore();
  };

  return BoomView3D;
});
