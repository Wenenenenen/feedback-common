// view3d.js — 纯 Canvas 二维后端的三维校样查看器（零依赖）
// 轨道旋转 / 滚轮缩放 / 右键平移；绘制源三角面（逐角线性色的面均色，sRGB 显示）、
// 查询点、查询→胜出面最近点的连线、命中端点的插值色、选中面高亮；支持点选查询点/源面。
(function () {
  'use strict';

  // 线性 RGB → sRGB 显示编码（仅用于画布/色块显示；导出值仍是线性 RGB）
  function linToSrgb(c) {
    if (c <= 0) return 0;
    if (c >= 1) return 1;
    return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  }
  function faceDisplayColor(t, alpha) {
    let r = 0, g = 0, b = 0;
    for (let k = 0; k < 3; k++) { r += t.col[k][0]; g += t.col[k][1]; b += t.col[k][2]; }
    r = linToSrgb(r / 3) * 255; g = linToSrgb(g / 3) * 255; b = linToSrgb(b / 3) * 255;
    return 'rgba(' + (r | 0) + ',' + (g | 0) + ',' + (b | 0) + ',' + alpha + ')';
  }
  function colorCss(c, alpha) {
    const r = Math.round(linToSrgb(c[0]) * 255);
    const g = Math.round(linToSrgb(c[1]) * 255);
    const b = Math.round(linToSrgb(c[2]) * 255);
    return alpha === undefined ? 'rgb(' + r + ',' + g + ',' + b + ')' : 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }
  // 把 CSS 颜色（#rgb / #rrggbb / rgb() / rgba()）转成带 alpha 的 rgba 字符串
  function rgbaOf(css, alpha) {
    const s = String(css).trim();
    let m = /^#([0-9a-f]{3})$/i.exec(s);
    if (m) {
      const h = m[1];
      return 'rgba(' + parseInt(h[0] + h[0], 16) + ',' + parseInt(h[1] + h[1], 16) + ',' + parseInt(h[2] + h[2], 16) + ',' + alpha + ')';
    }
    m = /^#([0-9a-f]{6})$/i.exec(s);
    if (m) {
      const h = m[1];
      return 'rgba(' + parseInt(h.slice(0, 2), 16) + ',' + parseInt(h.slice(2, 4), 16) + ',' + parseInt(h.slice(4, 6), 16) + ',' + alpha + ')';
    }
    m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+)\s*)?\)$/.exec(s);
    if (m) return 'rgba(' + m[1] + ',' + m[2] + ',' + m[3] + ',' + alpha + ')';
    return s; // 无法解析时原样返回
  }

  class ProofView {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.scene = null;
      this.results = [];
      this.resultByQuery = new Map();
      this.triById = new Map();
      this.selectedIds = new Set();
      this.activeId = null;
      this.options = { faces: true, edges: null, links: true, endpoints: true, queries: true, labels: true, bounds: true, axes: true };
      this.yaw = -0.7;
      this.pitch = 0.48;
      this.zoom = 1;
      this.panX = 0; this.panY = 0;
      this.target = [0, 0, 0];
      this.sceneRadius = 1;
      this.baseUnit = 10;
      this.camDist = 4;
      this._qScreen = [];
      this._raf = 0;
      this._tween = null;
      this._drag = null;
      this.onPickQuery = null;
      this.onPickFace = null;
      this._bind();
      this._observeResize();
      this.resize();
    }

    setScene(scene, results) {
      this.scene = scene;
      this.results = results || [];
      this.resultByQuery = new Map(this.results.map((r) => [r.queryId, r]));
      this.triById = new Map(scene.triangles.map((t) => [t.id, t]));
      const b = scene.bounds;
      this.target = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
      let R = 0;
      for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) {
        R = Math.max(R, Math.hypot(x - this.target[0], y - this.target[1], z - this.target[2]));
      }
      this.sceneRadius = Math.max(R, 1e-6);
      this.camDist = this.sceneRadius * 4;
      this.resetCamera(false);
      this.requestDraw();
    }

    resetCamera(redraw) {
      this.yaw = -0.7; this.pitch = 0.48; this.zoom = 1; this.panX = 0; this.panY = 0;
      if (this.scene) {
        const b = this.scene.bounds;
        this.target = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
      }
      this._computeUnit();
      this._cancelTween();
      if (redraw !== false) this.requestDraw();
    }

    setOptions(patch) {
      Object.assign(this.options, patch);
      this.requestDraw();
    }

    setSelection(ids, activeId) {
      this.selectedIds = new Set(ids || []);
      if (activeId !== undefined) this.activeId = activeId;
      this.requestDraw();
    }

    // 平滑聚焦到某个查询与其命中点/胜出面
    focusQuery(queryId) {
      const r = this.resultByQuery.get(queryId);
      if (!r || !this.scene) return;
      const q = this.scene.queries.find((qq) => qq.id === queryId);
      const pq = q ? q.p : (r.point || [0, 0, 0]);
      let center = [
        (pq[0] + (r.point ? r.point[0] : pq[0])) / 2,
        (pq[1] + (r.point ? r.point[1] : pq[1])) / 2,
        (pq[2] + (r.point ? r.point[2] : pq[2])) / 2,
      ];
      let radius = Math.hypot(pq[0] - center[0], pq[1] - center[1], pq[2] - center[2]) + 0.5;
      if (r.hit && r.faceId !== null) {
        const t = this.triById.get(r.faceId);
        if (t) {
          const fc = [(t.A[0] + t.B[0] + t.C[0]) / 3, (t.A[1] + t.B[1] + t.C[1]) / 3, (t.A[2] + t.B[2] + t.C[2]) / 3];
          center = [(center[0] + fc[0]) / 2, (center[1] + fc[1]) / 2, (center[2] + fc[2]) / 2];
          for (const v of [t.A, t.B, t.C, pq, r.point]) {
            if (!v) continue;
            radius = Math.max(radius, Math.hypot(v[0] - center[0], v[1] - center[1], v[2] - center[2]));
          }
          radius *= 1.7;
        }
      }
      radius = Math.max(radius, 0.25);
      const targetZoom = Math.max(0.15, Math.min(40, 0.9 * this.sceneRadius / radius));
      this._startTween({ target: center, zoom: targetZoom }, 360);
    }

    _startTween(end, ms) {
      this._cancelTween();
      const start = { target: this.target.slice(), zoom: this.zoom };
      const t0 = performance.now();
      const step = (now) => {
        const k = Math.min(1, (now - t0) / ms);
        const e = 1 - Math.pow(1 - k, 3);
        this.target = [
          start.target[0] + (end.target[0] - start.target[0]) * e,
          start.target[1] + (end.target[1] - start.target[1]) * e,
          start.target[2] + (end.target[2] - start.target[2]) * e,
        ];
        this.zoom = start.zoom + (end.zoom - start.zoom) * e;
        this._computeUnit();
        this.draw();
        if (k < 1) this._tween = requestAnimationFrame(step);
        else this._tween = null;
      };
      this._tween = requestAnimationFrame(step);
    }
    _cancelTween() { if (this._tween) { cancelAnimationFrame(this._tween); this._tween = 0; } }

    _observeResize() {
      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(() => this.resize());
        this._ro.observe(this.canvas);
      }
      window.addEventListener('resize', () => this.resize());
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      this.w = Math.max(64, rect.width);
      this.h = Math.max(64, rect.height);
      this.canvas.width = Math.round(this.w * this.dpr);
      this.canvas.height = Math.round(this.h * this.dpr);
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this._computeUnit();
      this.requestDraw();
    }

    _computeUnit() {
      // 场景半径占短边约 42%（baseUnit 为 zoom=1 时每世界单位像素数）
      this.baseUnit = (Math.min(this.w, this.h) * 0.42) / this.sceneRadius;
      this.unit = this.baseUnit * this.zoom;
      this.cx = this.w / 2 + this.panX;
      this.cy = this.h / 2 + this.panY;
    }

    // 世界相对 target → 相机旋转坐标（与参考查看器同一旋转约定）
    _rotate(x, y, z) {
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
      const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
      const x1 = x * cy - z * sy;
      const z1 = x * sy + z * cy;
      const y2 = y * cp - z1 * sp;
      const z2 = y * sp + z1 * cp;
      return [x1, y2, z2];
    }

    project(p) {
      const r = this._rotate(p[0] - this.target[0], p[1] - this.target[1], p[2] - this.target[2]);
      const f = this.camDist / (this.camDist - r[2]);
      return { x: this.cx + r[0] * this.unit * f, y: this.cy - r[1] * this.unit * f, z: r[2], f };
    }

    requestDraw() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = 0; this.draw(); });
    }

    _palette() {
      const cs = getComputedStyle(document.documentElement);
      const get = (name, fb) => (cs.getPropertyValue(name) || fb).trim();
      return {
        accent: get('--accent', '#4f46e5'),
        accentSoft: get('--accent-soft', 'rgba(79,70,229,.14)'),
        danger: get('--danger', '#dc2626'),
        muted: get('--muted', '#64748b'),
        fg: get('--fg', '#0f172a'),
        line: get('--line', '#d8dee5'),
        grid: get('--grid', 'rgba(90,105,120,.22)'),
        panel: get('--panel', '#ffffff'),
      };
    }

    draw() {
      if (!this.ctx) return;
      const ctx = this.ctx;
      ctx.clearRect(0, 0, this.w, this.h);
      if (!this.scene) { this._drawEmpty(); return; }
      this._computeUnit();
      const pal = this._palette();
      this._pal = pal;
      if (this.options.bounds) this._drawBounds(pal);
      if (this.options.faces) this._drawFaces(pal);
      if (this.options.links) this._drawLinks(pal);
      if (this.options.endpoints) this._drawEndpoints(pal);
      if (this.options.queries) this._drawQueries(pal);
      this._drawActiveFace(pal);
      if (this.options.axes) this._drawGizmo(pal);
    }

    _drawEmpty() {
      const ctx = this.ctx;
      ctx.fillStyle = this._palette().muted;
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('导入 surface-transfer.json 后在此查看源面与连线', this.w / 2, this.h / 2);
    }

    _drawBounds(pal) {
      const b = this.scene.bounds;
      const c = [
        [b.min[0], b.min[1], b.min[2]], [b.max[0], b.min[1], b.min[2]],
        [b.max[0], b.max[1], b.min[2]], [b.min[0], b.max[1], b.min[2]],
        [b.min[0], b.min[1], b.max[2]], [b.max[0], b.min[1], b.max[2]],
        [b.max[0], b.max[1], b.max[2]], [b.min[0], b.max[1], b.max[2]],
      ].map((p) => this.project(p));
      const edges = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
      const ctx = this.ctx;
      ctx.save();
      ctx.strokeStyle = pal.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const [a, k] of edges) { ctx.moveTo(c[a].x, c[a].y); ctx.lineTo(c[k].x, c[k].y); }
      ctx.stroke();
      ctx.restore();
    }

    _drawFaces(pal) {
      const ctx = this.ctx;
      const tris = this.scene.triangles;
      const edgeOn = this.options.edges === true || (this.options.edges === null && tris.length <= 1200);
      const list = [];
      for (let i = 0; i < tris.length; i++) {
        const t = tris[i];
        if (t.degenerate) continue;
        const p0 = this.project(t.A), p1 = this.project(t.B), p2 = this.project(t.C);
        list.push({ t, p0, p1, p2, z: (p0.z + p1.z + p2.z) / 3 });
      }
      // 远（相机 z 小）先画
      list.sort((a, b) => a.z - b.z);
      for (const it of list) {
        const { t, p0, p1, p2 } = it;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
        ctx.closePath();
        ctx.fillStyle = faceDisplayColor(t, edgeOn ? 0.92 : 0.9);
        ctx.fill();
        if (edgeOn) {
          ctx.strokeStyle = 'rgba(15,23,42,0.22)';
          ctx.lineWidth = 0.6;
          ctx.stroke();
        }
      }
      this._faceDrawList = list; // 供点选复用（含屏幕坐标与深度）
    }

    _resultForQueryId(id) { return this.resultByQuery.get(id); }

    _drawLinks(pal) {
      const ctx = this.ctx;
      ctx.save();
      ctx.lineCap = 'round';
      for (const r of this.results) {
        if (!r.hit || !r.point) continue;
        const q = this.scene.queries[r.index];
        if (!q) continue;
        const a = this.project(q.p);
        const b = this.project(r.point);
        const active = r.queryId === this.activeId;
        const selected = this.selectedIds.has(r.queryId);
        if (active) {
          ctx.strokeStyle = pal.accent;
          ctx.lineWidth = 2.6;
          ctx.globalAlpha = 0.95;
        } else if (selected) {
          ctx.strokeStyle = pal.accent;
          ctx.lineWidth = 1.8;
          ctx.globalAlpha = 0.75;
        } else {
          ctx.strokeStyle = pal.accent;
          ctx.lineWidth = 1;
          ctx.globalAlpha = 0.32;
        }
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        if (active) this._drawArrow(a, b, pal.accent);
      }
      ctx.restore();
    }

    _drawArrow(a, b, color) {
      const ctx = this.ctx;
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      ctx.save();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - 10 * Math.cos(ang - 0.42), b.y - 10 * Math.sin(ang - 0.42));
      ctx.lineTo(b.x - 10 * Math.cos(ang + 0.42), b.y - 10 * Math.sin(ang + 0.42));
      ctx.closePath(); ctx.fill();
      ctx.restore();
    }

    _drawEndpoints(pal) {
      const ctx = this.ctx;
      for (const r of this.results) {
        if (!r.hit || !r.point || !r.color) continue;
        const p = this.project(r.point);
        const active = r.queryId === this.activeId;
        const rad = active ? 5 : 2.6;
        ctx.beginPath(); ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
        ctx.fillStyle = colorCss(r.color, 1);
        ctx.fill();
        ctx.lineWidth = active ? 2 : 1;
        ctx.strokeStyle = active ? pal.accent : 'rgba(255,255,255,0.9)';
        ctx.stroke();
        if (active) {
          ctx.beginPath(); ctx.arc(p.x, p.y, 8.5, 0, Math.PI * 2);
          ctx.strokeStyle = pal.accent; ctx.lineWidth = 1.4; ctx.stroke();
        }
      }
    }

    _drawQueries(pal) {
      const ctx = this.ctx;
      this._qScreen = [];
      const many = this.scene.queries.length > 160;
      for (const q of this.scene.queries) {
        const r = this.resultByQuery.get(q.id);
        const p = this.project(q.p);
        this._qScreen.push({ x: p.x, y: p.y, z: p.z, id: q.id, index: q.index, hit: !!(r && r.hit) });
        const active = q.id === this.activeId;
        const selected = this.selectedIds.has(q.id);
        const rad = active ? 6 : (selected ? 5 : 3.4);
        if (r && r.hit) {
          ctx.beginPath(); ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
          ctx.fillStyle = pal.accent; ctx.fill();
          ctx.lineWidth = 1.6; ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.stroke();
        } else {
          ctx.beginPath(); ctx.arc(p.x, p.y, rad + 0.5, 0, Math.PI * 2);
          ctx.strokeStyle = pal.danger; ctx.lineWidth = active ? 2.4 : 1.6; ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(p.x - 2.6, p.y - 2.6); ctx.lineTo(p.x + 2.6, p.y + 2.6);
          ctx.moveTo(p.x + 2.6, p.y - 2.6); ctx.lineTo(p.x - 2.6, p.y + 2.6);
          ctx.strokeStyle = pal.danger; ctx.lineWidth = 1.4; ctx.stroke();
        }
        if (this.options.labels && (!many || active || selected)) {
          ctx.font = (active ? '700 11px ' : '600 10px ') + 'ui-monospace, Menlo, Consolas, monospace';
          ctx.textAlign = 'center';
          ctx.fillStyle = pal.fg;
          ctx.fillText(String(q.id), p.x, p.y - rad - 6);
        }
      }
    }

    _drawActiveFace(pal) {
      if (this.activeId === null || this.activeId === undefined) return;
      const r = this.resultByQuery.get(this.activeId);
      if (!r || !r.hit || r.faceId === null) return;
      const t = this.triById.get(r.faceId);
      if (!t) return;
      const ctx = this.ctx;
      const p0 = this.project(t.A), p1 = this.project(t.B), p2 = this.project(t.C);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.closePath();
      ctx.fillStyle = rgbaOf(pal.accent, 0.22); // 半透明高亮，保留源面自身颜色
      ctx.fill();
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 2.6;
      ctx.lineJoin = 'round';
      ctx.stroke();
      // 三角角点（按角顺序着原色）
      const corners = [t.A, t.B, t.C];
      for (let k = 0; k < 3; k++) {
        const p = this.project(corners[k]);
        ctx.beginPath(); ctx.rect(p.x - 3.2, p.y - 3.2, 6.4, 6.4);
        ctx.fillStyle = colorCss(t.col[k], 1); ctx.fill();
        ctx.lineWidth = 1.4; ctx.strokeStyle = '#ffffff'; ctx.stroke();
      }
      // 面号标签
      const cen = this.project([(t.A[0] + t.B[0] + t.C[0]) / 3, (t.A[1] + t.B[1] + t.C[1]) / 3, (t.A[2] + t.B[2] + t.C[2]) / 3]);
      ctx.font = '700 12px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'center';
      const label = '#' + t.id;
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(15,23,42,0.78)';
      ctx.fillRect(cen.x - tw / 2 - 5, cen.y - 20, tw + 10, 16);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label, cen.x, cen.y - 8);
      ctx.restore();
    }

    // 屏幕左下方向 gizmo：仅用相机旋转作用于世界轴
    _drawGizmo(pal) {
      const ctx = this.ctx;
      const ox = 54, oy = this.h - 46, L = 24;
      const axes = [
        { v: [1, 0, 0], c: '#ef4444', n: 'X' },
        { v: [0, 1, 0], c: '#22c55e', n: 'Y' },
        { v: [0, 0, 1], c: '#3b82f6', n: 'Z' },
      ];
      ctx.save();
      ctx.lineWidth = 2;
      ctx.font = '700 10px ui-monospace, monospace';
      ctx.textAlign = 'center';
      for (const a of axes) {
        const r = this._rotate(a.v[0], a.v[1], a.v[2]);
        const dx = r[0] * L, dy = -r[1] * L;
        ctx.strokeStyle = a.c;
        ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(ox + dx, oy + dy); ctx.stroke();
        ctx.fillStyle = a.c;
        ctx.fillText(a.n, ox + dx * 1.25, oy + dy * 1.25 + 3);
      }
      ctx.restore();
    }

    // ---------------- 交互 ----------------
    _bind() {
      const c = this.canvas;
      c.addEventListener('contextmenu', (e) => e.preventDefault());
      c.addEventListener('pointerdown', (e) => {
        this._cancelTween();
        this._drag = { x: e.clientX, y: e.clientY, yaw: this.yaw, pitch: this.pitch, panX: this.panX, panY: this.panY, moved: false, button: e.button };
        c.setPointerCapture(e.pointerId);
      });
      c.addEventListener('pointermove', (e) => {
        if (this._drag) {
          const dx = e.clientX - this._drag.x, dy = e.clientY - this._drag.y;
          if (Math.abs(dx) + Math.abs(dy) > 3) this._drag.moved = true;
          if (this._drag.button === 2 || e.shiftKey) {
            this.panX = this._drag.panX + dx;
            this.panY = this._drag.panY + dy;
          } else {
            this.yaw = this._drag.yaw - dx * 0.01;
            this.pitch = Math.max(-1.45, Math.min(1.45, this._drag.pitch + dy * 0.01));
          }
          this.requestDraw();
        } else {
          this._hover(e);
        }
      });
      const end = (e) => {
        if (this._drag && !this._drag.moved && this._drag.button === 0) this._clickPick(e);
        this._drag = null;
      };
      c.addEventListener('pointerup', end);
      c.addEventListener('pointercancel', () => { this._drag = null; });
      c.addEventListener('wheel', (e) => {
        e.preventDefault();
        this._cancelTween();
        const factor = e.deltaY > 0 ? 1.09 : 0.92;
        this.zoom = Math.max(0.12, Math.min(60, this.zoom * factor));
        this._computeUnit();
        this.requestDraw();
      }, { passive: false });
    }

    _eventPos(e) {
      const rect = this.canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    _hover(e) {
      const { x, y } = this._eventPos(e);
      let over = false;
      for (const q of this._qScreen) {
        if (Math.hypot(q.x - x, q.y - y) <= 10) { over = true; break; }
      }
      this.canvas.style.cursor = over ? 'pointer' : 'grab';
    }

    _clickPick(e) {
      const { x, y } = this._eventPos(e);
      // 先点查询点标记
      let bestQ = null, bd = 11;
      for (const q of this._qScreen) {
        const d = Math.hypot(q.x - x, q.y - y);
        if (d < bd) { bd = d; bestQ = q; }
      }
      if (bestQ) { if (this.onPickQuery) this.onPickQuery(bestQ.id); return; }
      // 再点源面（取最靠前、包含点击点者）
      const hit = this._pickFace(x, y);
      if (hit !== null && this.onPickFace) this.onPickFace(hit);
    }

    _pickFace(px, py) {
      if (!this.scene) return null;
      let best = null;
      for (const t of this.scene.triangles) {
        if (t.degenerate) continue;
        const p0 = this.project(t.A), p1 = this.project(t.B), p2 = this.project(t.C);
        if (this._pointInTri(px, py, p0, p1, p2)) {
          const z = (p0.z + p1.z + p2.z) / 3;
          if (best === null || z > best.z) best = { id: t.id, z };
        }
      }
      return best ? best.id : null;
    }

    _pointInTri(px, py, a, b, c) {
      const d1 = this._sign(px, py, a, b);
      const d2 = this._sign(px, py, b, c);
      const d3 = this._sign(px, py, c, a);
      const neg = d1 < 0 || d2 < 0 || d3 < 0;
      const pos = d1 > 0 || d2 > 0 || d3 > 0;
      return !(neg && pos);
    }
    _sign(px, py, a, b) {
      return (px - b.x) * (a.y - b.y) - (b.x - a.x) * (py - b.y);
    }
  }

  window.ProofView = ProofView;
})();
