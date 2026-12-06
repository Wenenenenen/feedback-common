/*!
 * pose-corrective-field / src/view3d.js
 *
 * 零依赖 Canvas 2D 三维网格视口：自研透视投影、画家算法排序、双面 Lambert 着色、
 * 位移热力、基础网格虚线叠影、标定位移箭头、坐标轴 gizmo、轨道/平移/缩放/触屏捏合、
 * 顶点单击拾取。不使用任何 3D 库或散点插值器。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PoseView3D = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FOV = (42 * Math.PI) / 180;
  const TAN_HALF_FOV = Math.tan(FOV / 2);

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /** 位移热力色带：深蓝 → 青 → 黄 → 红。 */
  function heatColor(t) {
    t = clamp(t, 0, 1);
    const stops = [
      [37, 64, 116],   // 深蓝
      [56, 189, 248],  // 青
      [250, 204, 21],  // 黄
      [239, 68, 68],   // 红
    ];
    const x = t * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(x));
    const f = x - i;
    const a = stops[i], b = stops[i + 1];
    return [
      Math.round(a[0] + (b[0] - a[0]) * f),
      Math.round(a[1] + (b[1] - a[1]) * f),
      Math.round(a[2] + (b[2] - a[2]) * f),
    ];
  }

  class PoseView3D {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.onPickVertex = (options && options.onPickVertex) || null;

      this.W = 1; this.H = 1; this.dpr = 1;
      this.base = null;          // Float64Array(V*3) 基础坐标
      this.positions = null;     // Float64Array(V*3) 当前坐标
      this.faces = null;         // number[][]
      this.dispMag = null;       // Float64Array(V)
      this.heatMax = 1;

      // 相机（Z 轴朝上）
      this.target = [1, 1, 0];
      this.center = [1, 1, 0];
      this.boundR = 1;
      this.fitDist = 6;
      this.az = 0.55;
      this.el = 0.60;
      this.zoom = 1;

      this.showEdges = true;
      this.showGhost = true;
      this.showHeat = false;
      this.showGrid = true;
      this.autoRotate = false;
      this.arrows = [];          // [{from:[x,y,z], to:[x,y,z], label}]
      this.selectedVertex = -1;

      this._dirty = true;
      this._pointers = new Map();
      this._drag = null;         // {mode:'rotate'|'pan', x, y}
      this._pinch = null;

      this._bindEvents();
      this._resize();
      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(() => this._resize());
        this._ro.observe(canvas.parentElement || canvas);
      }
      this._raf = () => {
        if (this.autoRotate) { this.az += 0.0042; this._dirty = true; }
        if (this._dirty) { this.render(); this._dirty = false; }
        requestAnimationFrame(this._raf);
      };
      requestAnimationFrame(this._raf);
    }

    /* ---------------- 数据 ---------------- */

    setBase(vertices, faces) {
      this.base = new Float64Array(vertices.length * 3);
      let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let v = 0; v < vertices.length; v++) {
        for (let c = 0; c < 3; c++) {
          const x = vertices[v][c];
          this.base[v * 3 + c] = x;
          if (x < mn[c]) mn[c] = x;
          if (x > mx[c]) mx[c] = x;
        }
      }
      this.faces = faces;
      this.center = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2];
      let r2 = 0;
      for (let i = 0; i < this.base.length; i += 3) {
        const dx = this.base[i] - this.center[0];
        const dy = this.base[i + 1] - this.center[1];
        const dz = this.base[i + 2] - this.center[2];
        r2 = Math.max(r2, dx * dx + dy * dy + dz * dz);
      }
      this.boundR = Math.max(Math.sqrt(r2), 1e-6);
      this.target = this.center.slice();
      this._updateFit();
      this.zoom = 1;
      this.setPositions(this.base);
      this._dirty = true;
    }

    setPositions(pos) {
      this.positions = pos instanceof Float64Array ? pos : new Float64Array(pos);
      const V = this.positions.length / 3;
      this.dispMag = new Float64Array(V);
      let hm = 0;
      if (this.base) {
        for (let v = 0; v < V; v++) {
          const dx = this.positions[v * 3] - this.base[v * 3];
          const dy = this.positions[v * 3 + 1] - this.base[v * 3 + 1];
          const dz = this.positions[v * 3 + 2] - this.base[v * 3 + 2];
          const m = Math.sqrt(dx * dx + dy * dy + dz * dz);
          this.dispMag[v] = m;
          if (m > hm) hm = m;
        }
      }
      this.heatMax = Math.max(hm, 1e-9);
      this._dirty = true;
    }

    setArrows(arrows) { this.arrows = arrows || []; this._dirty = true; }
    setSelectedVertex(v) { this.selectedVertex = v | 0; this._dirty = true; }
    setEdges(b) { this.showEdges = b; this._dirty = true; }
    setGhost(b) { this.showGhost = b; this._dirty = true; }
    setHeat(b) { this.showHeat = b; this._dirty = true; }
    setAutoRotate(b) { this.autoRotate = b; this._dirty = true; }

    resetCamera() {
      this.az = 0.55; this.el = 0.60; this.zoom = 1;
      this.target = this.center.slice();
      this._updateFit();
      this._dirty = true;
    }

    _updateFit() {
      const aspect = Math.max(0.2, this.W / this.H);
      // 同时满足竖直/水平视场下包围球入镜
      this.fitDist = (this.boundR / TAN_HALF_FOV) / Math.min(1, aspect) * 1.12;
    }

    _resize() {
      const rect = this.canvas.getBoundingClientRect();
      const w = Math.max(1, rect.width), h = Math.max(1, rect.height);
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.round(w * this.dpr);
      this.canvas.height = Math.round(h * this.dpr);
      this.W = w; this.H = h;
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this._updateFit();
      this._dirty = true;
    }

    /* ---------------- 相机与投影 ---------------- */

    _camera() {
      const ce = Math.cos(this.el), se = Math.sin(this.el);
      const sa = Math.sin(this.az), ca = Math.cos(this.az);
      const dist = this.fitDist * this.zoom;
      const eye = [
        this.target[0] + dist * ce * sa,
        this.target[1] + dist * ce * ca,
        this.target[2] + dist * se,
      ];
      // 前向 f：相机 → 目标（单位向量，偏移长度恰为 dist）
      const f = [-ce * sa, -ce * ca, -se];
      // Z 轴朝上
      const upW = [0, 0, 1];
      // right = normalize(cross(f, upW))
      let r = [
        f[1] * upW[2] - f[2] * upW[1],
        f[2] * upW[0] - f[0] * upW[2],
        f[0] * upW[1] - f[1] * upW[0],
      ];
      const rl = Math.hypot(r[0], r[1], r[2]) || 1;
      r = [r[0] / rl, r[1] / rl, r[2] / rl];
      // u = cross(right, f)
      const u = [
        r[1] * f[2] - r[2] * f[1],
        r[2] * f[0] - r[0] * f[2],
        r[0] * f[1] - r[1] * f[0],
      ];
      const focal = this.H / (2 * TAN_HALF_FOV);
      return { eye, f, r, u, focal, dist };
    }

    _project(p, cam) {
      const rx = p[0] - cam.eye[0], ry = p[1] - cam.eye[1], rz = p[2] - cam.eye[2];
      const zc = rx * cam.f[0] + ry * cam.f[1] + rz * cam.f[2];
      const xc = rx * cam.r[0] + ry * cam.r[1] + rz * cam.r[2];
      const yc = rx * cam.u[0] + ry * cam.u[1] + rz * cam.u[2];
      const k = cam.focal / Math.max(zc, 1e-6);
      return { x: this.W / 2 + xc * k, y: this.H / 2 - yc * k, z: zc };
    }

    pickVertex(cssX, cssY) {
      if (!this.positions) return -1;
      const cam = this._camera();
      let best = -1, bestD = 11 * 11;
      const V = this.positions.length / 3;
      for (let v = 0; v < V; v++) {
        const p = [this.positions[v * 3], this.positions[v * 3 + 1], this.positions[v * 3 + 2]];
        const s = this._project(p, cam);
        if (s.z <= 0) continue;
        const dx = s.x - cssX, dy = s.y - cssY;
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = v; }
      }
      return best;
    }

    /* ---------------- 交互 ---------------- */

    _bindEvents() {
      const c = this.canvas;
      c.style.touchAction = 'none';

      c.addEventListener('contextmenu', (e) => e.preventDefault());

      c.addEventListener('pointerdown', (e) => {
        c.setPointerCapture(e.pointerId);
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this._pointers.size === 1) {
          const pan = e.button === 2 || e.shiftKey;
          this._drag = { mode: pan ? 'pan' : 'rotate', x: e.clientX, y: e.clientY, moved: 0, button: e.button };
        } else if (this._pointers.size === 2) {
          const pts = Array.from(this._pointers.values());
          this._pinch = {
            dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
            zoom: this.zoom,
            midX: (pts[0].x + pts[1].x) / 2, midY: (pts[0].y + pts[1].y) / 2,
          };
          this._drag = null;
        }
      });

      c.addEventListener('pointermove', (e) => {
        if (!this._pointers.has(e.pointerId)) return;
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this._pointers.size === 2 && this._pinch) {
          const pts = Array.from(this._pointers.values());
          const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          if (this._pinch.dist > 4) {
            this.zoom = clamp(this._pinch.zoom * (this._pinch.dist / d), 0.15, 12);
          }
          this._dirty = true;
          return;
        }
        if (!this._drag) return;
        const dx = e.clientX - this._drag.x;
        const dy = e.clientY - this._drag.y;
        this._drag.moved += Math.abs(dx) + Math.abs(dy);
        this._drag.x = e.clientX; this._drag.y = e.clientY;

        if (this._drag.mode === 'rotate') {
          this.az += dx * 0.008;
          this.el = clamp(this.el + dy * 0.008, -1.45, 1.45);
        } else {
          const cam = this._camera();
          const wpp = cam.dist / cam.focal; // 目标深度处每像素对应的世界长度
          this.target[0] += (-cam.r[0] * dx + cam.u[0] * dy) * wpp;
          this.target[1] += (-cam.r[1] * dx + cam.u[1] * dy) * wpp;
          this.target[2] += (-cam.r[2] * dx + cam.u[2] * dy) * wpp;
        }
        this._dirty = true;
      });

      const endPointer = (e) => {
        const wasDrag = this._drag;
        this._pointers.delete(e.pointerId);
        if (this._pointers.size < 2) this._pinch = null;
        if (this._pointers.size === 0) {
          // 单击（几乎未拖动）→ 拾取顶点
          if (wasDrag && wasDrag.moved < 6 && wasDrag.button === 0 && this.onPickVertex) {
            const rect = c.getBoundingClientRect();
            const v = this.pickVertex(e.clientX - rect.left, e.clientY - rect.top);
            this.onPickVertex(v);
          }
          this._drag = null;
        }
      };
      c.addEventListener('pointerup', endPointer);
      c.addEventListener('pointercancel', endPointer);

      c.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.zoom = clamp(this.zoom * Math.exp(e.deltaY * 0.0011), 0.15, 12);
        this._dirty = true;
      }, { passive: false });

      c.addEventListener('dblclick', () => this.resetCamera());
    }

    /* ---------------- 渲染 ---------------- */

    _drawBackground(ctx) {
      const g = ctx.createLinearGradient(0, 0, 0, this.H);
      g.addColorStop(0, '#141b2e');
      g.addColorStop(1, '#0a0e1a');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, this.W, this.H);
    }

    _niceStep(raw) {
      const p = Math.pow(10, Math.floor(Math.log10(raw)));
      const n = raw / p;
      const s = n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10;
      return s * p;
    }

    _drawGrid(ctx, cam) {
      if (!this.showGrid || !this.base) return;
      let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity, mnz = Infinity;
      for (let i = 0; i < this.base.length; i += 3) {
        mnx = Math.min(mnx, this.base[i]); mxx = Math.max(mxx, this.base[i]);
        mny = Math.min(mny, this.base[i + 1]); mxy = Math.max(mxy, this.base[i + 1]);
        mnz = Math.min(mnz, this.base[i + 2]);
      }
      const pad = this.boundR * 0.25;
      const x0 = mnx - pad, x1 = mxx + pad, y0 = mny - pad, y1 = mxy + pad;
      const z = mnz - this.boundR * 0.06;
      const step = this._niceStep(Math.max(x1 - x0, y1 - y0) / 10);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(140,170,230,0.10)';
      ctx.beginPath();
      for (let x = Math.ceil(x0 / step) * step; x <= x1; x += step) {
        const a = this._project([x, y0, z], cam), b = this._project([x, y1, z], cam);
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      }
      for (let y = Math.ceil(y0 / step) * step; y <= y1; y += step) {
        const a = this._project([x0, y, z], cam), b = this._project([x1, y, z], cam);
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();
    }

    _drawGhost(ctx, cam) {
      if (!this.showGhost || !this.base || !this.faces) return;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(125,180,255,0.55)';
      ctx.beginPath();
      for (const f of this.faces) {
        const a = this._project([this.base[f[0] * 3], this.base[f[0] * 3 + 1], this.base[f[0] * 3 + 2]], cam);
        const b = this._project([this.base[f[1] * 3], this.base[f[1] * 3 + 1], this.base[f[1] * 3 + 2]], cam);
        const c = this._project([this.base[f[2] * 3], this.base[f[2] * 3 + 1], this.base[f[2] * 3 + 2]], cam);
        ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.closePath();
      }
      ctx.stroke();
      ctx.restore();
    }

    _drawArrows(ctx, cam) {
      if (!this.arrows.length) return;
      for (const ar of this.arrows) {
        const a = this._project(ar.from, cam);
        const b = this._project(ar.to, cam);
        if (a.z <= 0 || b.z <= 0) continue;
        const color = ar.color || '#ffb020';
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        const hs = 9;
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x - hs * Math.cos(ang - 0.42), b.y - hs * Math.sin(ang - 0.42));
        ctx.lineTo(b.x - hs * Math.cos(ang + 0.42), b.y - hs * Math.sin(ang + 0.42));
        ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.arc(a.x, a.y, 3, 0, Math.PI * 2); ctx.fill();
        if (ar.label) {
          ctx.font = '600 11px ui-monospace, Menlo, Consolas, monospace';
          const txt = ar.label;
          const w = ctx.measureText(txt).width + 10;
          const lx = b.x + 8, ly = b.y - 12;
          ctx.fillStyle = 'rgba(10,15,28,0.78)';
          ctx.beginPath();
          ctx.roundRect ? ctx.roundRect(lx - 4, ly - 11, w, 18, 5) : ctx.rect(lx - 4, ly - 11, w, 18);
          ctx.fill();
          ctx.fillStyle = color;
          ctx.fillText(txt, lx + 1, ly + 2);
        }
      }
    }

    _drawGizmo(ctx, cam) {
      const ox = 54, oy = this.H - 54, L = 24;
      const axes = [
        { v: [1, 0, 0], c: '#ff6b6b', t: 'X' },
        { v: [0, 1, 0], c: '#51cf66', t: 'Y' },
        { v: [0, 0, 1], c: '#4dabf7', t: 'Z' },
      ];
      ctx.lineWidth = 2;
      ctx.font = '700 11px ui-monospace, Menlo, monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const ax of axes) {
        const sx = ax.v[0] * cam.r[0] + ax.v[1] * cam.r[1] + ax.v[2] * cam.r[2];
        const sy = -(ax.v[0] * cam.u[0] + ax.v[1] * cam.u[1] + ax.v[2] * cam.u[2]);
        const ex = ox + sx * L, ey = oy + sy * L;
        ctx.strokeStyle = ax.c;
        ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(ex, ey); ctx.stroke();
        ctx.fillStyle = ax.c;
        ctx.fillText(ax.t, ox + sx * (L + 11), oy + sy * (L + 11));
      }
      ctx.fillStyle = 'rgba(226,232,240,0.8)';
      ctx.beginPath(); ctx.arc(ox, oy, 2.5, 0, Math.PI * 2); ctx.fill();
      ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    }

    render() {
      const ctx = this.ctx;
      this._drawBackground(ctx);
      if (!this.positions || !this.faces) return;
      const cam = this._camera();
      this._drawGrid(ctx, cam);

      const P = this.positions;
      const light = (() => { const l = [0.45, -0.55, 0.72]; const n = Math.hypot(...l); return l.map((x) => x / n); })();
      const clay = [216, 198, 180];

      // 收集面并投影
      const items = [];
      for (let fi = 0; fi < this.faces.length; fi++) {
        const f = this.faces[fi];
        const i0 = f[0] * 3, i1 = f[1] * 3, i2 = f[2] * 3;
        const p0 = [P[i0], P[i0 + 1], P[i0 + 2]];
        const p1 = [P[i1], P[i1 + 1], P[i1 + 2]];
        const p2 = [P[i2], P[i2 + 1], P[i2 + 2]];
        const a = this._project(p0, cam), b = this._project(p1, cam), c = this._project(p2, cam);
        if (a.z <= 0 || b.z <= 0 || c.z <= 0) continue;
        // 世界法线
        const e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        const e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        let n = [
          e1[1] * e2[2] - e1[2] * e2[1],
          e1[2] * e2[0] - e1[0] * e2[2],
          e1[0] * e2[1] - e1[1] * e2[0],
        ];
        const nl = Math.hypot(n[0], n[1], n[2]);
        if (nl > 1e-12) n = n.map((x) => x / nl);
        const ndl = n[0] * light[0] + n[1] * light[1] + n[2] * light[2];
        const lum = 0.40 + 0.60 * Math.abs(ndl); // 双面照明，开放面片两面都可读
        let rgb;
        if (this.showHeat) {
          const vm = (this.dispMag[f[0]] + this.dispMag[f[1]] + this.dispMag[f[2]]) / 3;
          rgb = heatColor(vm / this.heatMax);
        } else {
          rgb = [clay[0] * lum, clay[1] * lum, clay[2] * lum];
        }
        items.push({ a, b, c, depth: (a.z + b.z + c.z) / 3, rgb, fi });
      }
      // 画家算法：远（深度大）先画
      items.sort((u, v) => v.depth - u.depth);

      for (const it of items) {
        ctx.beginPath();
        ctx.moveTo(it.a.x, it.a.y);
        ctx.lineTo(it.b.x, it.b.y);
        ctx.lineTo(it.c.x, it.c.y);
        ctx.closePath();
        ctx.fillStyle = `rgb(${it.rgb[0] | 0},${it.rgb[1] | 0},${it.rgb[2] | 0})`;
        ctx.fill();
        if (this.showEdges) {
          ctx.lineWidth = 1;
          ctx.strokeStyle = this.showHeat ? 'rgba(8,12,24,0.5)' : 'rgba(24,32,52,0.55)';
          ctx.stroke();
        }
      }

      this._drawGhost(ctx, cam);

      // 顶点小点（仅在非热力模式下弱化绘制全部顶点；热力模式突出被移动顶点）
      ctx.fillStyle = this.showHeat ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.55)';
      const V = P.length / 3;
      for (let v = 0; v < V; v++) {
        if (this.showHeat && this.dispMag[v] < this.heatMax * 1e-6) continue;
        const s = this._project([P[v * 3], P[v * 3 + 1], P[v * 3 + 2]], cam);
        if (s.z <= 0) continue;
        ctx.beginPath();
        ctx.arc(s.x, s.y, this.showHeat ? 2.2 : 1.5, 0, Math.PI * 2);
        ctx.fill();
      }

      // 选中顶点环
      if (this.selectedVertex >= 0 && this.selectedVertex < V) {
        const s = this._project([P[this.selectedVertex * 3], P[this.selectedVertex * 3 + 1], P[this.selectedVertex * 3 + 2]], cam);
        if (s.z > 0) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(s.x, s.y, 8, 0, Math.PI * 2); ctx.stroke();
          ctx.strokeStyle = 'rgba(53,86,224,0.9)';
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.arc(s.x, s.y, 11, 0, Math.PI * 2); ctx.stroke();
        }
      }

      this._drawArrows(ctx, cam);
      this._drawGizmo(ctx, cam);
    }
  }

  return { PoseView3D, heatColor };
});
