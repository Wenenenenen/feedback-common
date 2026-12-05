// src/geometry-view.js —— 手写正交投影的三维光路示意图（Canvas 2D，零依赖）。
// 拖拽旋转、滚轮缩放；绘制行星/壳界、太阳方向、行星阴影圆柱、
// 全部像素射线（暗色）与选中像素的分段/高斯点（按光照状态着色）。
import { sphereRoots } from './core.js';
import { shellColor, withAlpha } from './format.js';

function norm3(v) {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
}

/** 背景射线的绘制终点：行星正向弦入口（截断）→ 最外壳远交点 → 固定长度。 */
function rayEndT(o, d, radii) {
  const rp = radii[0];
  const pr = sphereRoots(o, d, rp).filter((t) => t >= 0).sort((a, b) => a - b);
  if (pr.length === 2 && pr[1] - pr[0] > 1e-12 && pr[0] > 0) return pr[0];
  const or = sphereRoots(o, d, radii[radii.length - 1]).filter((t) => t >= 0);
  if (or.length) return Math.max(...or);
  return 14;
}

/** 以 axis 为 z 轴的正交基 [axis, u, v]。 */
function basisAround(axis) {
  const s = norm3(axis);
  const ref = Math.abs(s[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let u = [
    s[1] * ref[2] - s[2] * ref[1],
    s[2] * ref[0] - s[0] * ref[2],
    s[0] * ref[1] - s[1] * ref[0],
  ];
  const un = Math.hypot(...u) || 1;
  u = u.map((x) => x / un);
  const v = [
    s[1] * u[2] - s[2] * u[1],
    s[2] * u[0] - s[0] * u[2],
    s[0] * u[1] - s[1] * u[0],
  ];
  return [s, u, v];
}

export class GeometryView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.yaw = -0.75;
    this.pitch = 0.42;
    this.zoom = 1;
    this.toggles = { rays: true, cylinder: true, shells: true, axes: true };
    this.cfg = null;
    this.trace = null;
    this.selected = 0;
    this.selNode = null;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.cssW = 320;
    this.cssH = 300;
    this._dragging = false;
    this._last = null;

    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(canvas);
    canvas.addEventListener('pointerdown', (e) => {
      this._dragging = true;
      this._last = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this._dragging) return;
      const dx = e.clientX - this._last.x;
      const dy = e.clientY - this._last.y;
      this._last = { x: e.clientX, y: e.clientY };
      this.yaw += dx * 0.009;
      this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch + dy * 0.009));
      this.redraw();
    });
    const end = () => { this._dragging = false; canvas.style.cursor = 'grab'; };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom = Math.max(0.45, Math.min(3.2, this.zoom * (e.deltaY < 0 ? 1.1 : 0.9)));
      this.redraw();
    }, { passive: false });
    canvas.style.cursor = 'grab';
    this.resize();
  }

  setData({ cfg, trace, selected, selNode }) {
    this.cfg = cfg;
    this.trace = trace || null;
    this.selected = selected ?? 0;
    this.selNode = selNode ?? null;
    this.redraw();
  }

  setToggles(t) {
    this.toggles = { ...this.toggles, ...t };
    this.redraw();
  }

  resetView() {
    this.yaw = -0.75;
    this.pitch = 0.42;
    this.zoom = 1;
    this.redraw();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.cssW = Math.max(240, rect.width || this.canvas.parentElement?.clientWidth || 360);
    this.cssH = Math.max(220, rect.height || 300);
    this.canvas.width = Math.round(this.cssW * this.dpr);
    this.canvas.height = Math.round(this.cssH * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.redraw();
  }

  project(p) {
    const cx0 = this.cssW / 2;
    const cy0 = this.cssH / 2 + 8;
    const rm = this.cfg ? this.cfg.radii.at(-1) : 3;
    const viewR = Math.max(rm * 1.5, 5.2) * 1.25;
    const scale = (Math.min(this.cssW, this.cssH) / (2 * viewR)) * this.zoom;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const x1 = p[0] * cy + p[2] * sy;
    const z1 = -p[0] * sy + p[2] * cy;
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const y2 = p[1] * cp - z1 * sp;
    return { x: cx0 + x1 * scale, y: cy0 - y2 * scale, scale };
  }

  redraw() {
    const ctx = this.ctx;
    const Wc = this.cssW;
    const Hc = this.cssH;
    ctx.clearRect(0, 0, Wc, Hc);
    const bg = ctx.createRadialGradient(Wc / 2, Hc / 2, 10, Wc / 2, Hc / 2, Math.max(Wc, Hc) / 1.1);
    bg.addColorStop(0, '#0d1424');
    bg.addColorStop(1, '#05080f');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, Wc, Hc);
    if (!this.cfg) return;

    const { radii, rays } = this.cfg;
    const rp = radii[0];
    const rm = radii.at(-1);
    const s = norm3(this.trace ? this.trace.sun : this.cfg.sun);
    const c0 = this.project([0, 0, 0]);

    // ---- 全部背景射线 ----
    if (this.toggles.rays) {
      ctx.beginPath();
      for (let i = 0; i < rays.length; i++) {
        if (i === this.selected && this.trace) continue;
        const [o, dRaw] = rays[i];
        const d = norm3(dRaw);
        const tE = rayEndT(o, d, radii);
        const a = this.project(o);
        const b = this.project([o[0] + d[0] * tE, o[1] + d[1] * tE, o[2] + d[2] * tE]);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.moveTo(a.x - 1.6, a.y);
        ctx.lineTo(a.x + 1.6, a.y);
        ctx.moveTo(a.x, a.y - 1.6);
        ctx.lineTo(a.x, a.y + 1.6);
      }
      ctx.strokeStyle = 'rgba(126,156,210,0.28)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // ---- 行星阴影圆柱（沿 −s 方向延伸的本影柱）----
    if (this.toggles.cylinder) {
      const [axis, u, v] = basisAround(s);
      const L = rm * 1.6;
      const ring = (q, n = 42) => {
        const pts = [];
        for (let i = 0; i <= n; i++) {
          const th = (i / n) * Math.PI * 2;
          pts.push(this.project([
            axis[0] * q + rp * (Math.cos(th) * u[0] + Math.sin(th) * v[0]),
            axis[1] * q + rp * (Math.cos(th) * u[1] + Math.sin(th) * v[1]),
            axis[2] * q + rp * (Math.cos(th) * u[2] + Math.sin(th) * v[2]),
          ]));
        }
        return pts;
      };
      const near = ring(-rp * 0.1);
      const far = ring(-L);
      ctx.strokeStyle = 'rgba(255,92,92,0.32)';
      ctx.lineWidth = 1;
      for (const ringPts of [near, far]) {
        ctx.beginPath();
        ringPts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(255,92,92,0.15)';
      for (let i = 0; i < 12; i++) {
        const th = (i / 12) * Math.PI * 2;
        const mk = (q) => this.project([
          axis[0] * q + rp * (Math.cos(th) * u[0] + Math.sin(th) * v[0]),
          axis[1] * q + rp * (Math.cos(th) * u[1] + Math.sin(th) * v[1]),
          axis[2] * q + rp * (Math.cos(th) * u[2] + Math.sin(th) * v[2]),
        ]);
        const a = mk(-rp * 0.1);
        const b = mk(-L);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.fillStyle = 'rgba(255,138,138,0.75)';
      ctx.font = '10px ui-monospace, monospace';
      ctx.textBaseline = 'middle';
      const lab = this.project([axis[0] * (-L * 0.55) + rp * u[0] * 1.05,
        axis[1] * (-L * 0.55) + rp * u[1] * 1.05, axis[2] * (-L * 0.55) + rp * u[2] * 1.05]);
      ctx.fillText('行星阴影柱', lab.x, lab.y);
      ctx.textAlign = 'left';
    }

    // ---- 选中像素的分段光路 ----
    if (this.trace) {
      const ray = rays[this.selected];
      const o = ray[0];
      const d = this.trace.dir;
      for (const seg of this.trace.segments) {
        if (seg.t1 <= 0) continue;
        const p0 = [o[0] + d[0] * seg.t0, o[1] + d[1] * seg.t0, o[2] + d[2] * seg.t0];
        const p1 = [o[0] + d[0] * seg.t1, o[1] + d[1] * seg.t1, o[2] + d[2] * seg.t1];
        const a = this.project(p0);
        const b = this.project(p1);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        if (seg.kind === 'shadow') {
          ctx.strokeStyle = 'rgba(255,92,92,0.95)';
          ctx.lineWidth = 3.2;
          ctx.setLineDash([7, 4]);
        } else if (seg.kind === 'lit') {
          ctx.strokeStyle = shellColor(seg.layer);
          ctx.globalAlpha = 0.95;
          ctx.lineWidth = 3;
        } else {
          ctx.strokeStyle = 'rgba(160,176,200,0.55)';
          ctx.lineWidth = 1.4;
          ctx.setLineDash([3, 4]);
        }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        for (const n of seg.nodes) {
          const np = this.project(n.pos);
          const isSel = this.selNode && this.selNode.seg === seg.index && this.selNode.gi === n.gIndex;
          ctx.beginPath();
          ctx.arc(np.x, np.y, isSel ? 5.5 : 3.1, 0, Math.PI * 2);
          ctx.fillStyle = seg.kind === 'shadow' ? '#ff8a8a' : '#a5f3fc';
          ctx.fill();
          ctx.lineWidth = 1.2;
          ctx.strokeStyle = '#05080f';
          ctx.stroke();
          if (isSel) {
            ctx.beginPath();
            ctx.arc(np.x, np.y, 8.5, 0, Math.PI * 2);
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.6;
            ctx.stroke();
          }
        }
      }
    }

    // ---- 球壳（正交投影下球为等半径圆）----
    if (this.toggles.shells) {
      for (let j = radii.length - 1; j >= 0; j--) {
        const R = radii[j] * c0.scale;
        if (j === 0) {
          const g = ctx.createRadialGradient(c0.x - R * 0.35, c0.y - R * 0.35, R * 0.1, c0.x, c0.y, R);
          g.addColorStop(0, '#141d36');
          g.addColorStop(1, '#03050b');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(c0.x, c0.y, R, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = 'rgba(110,134,185,0.85)';
          ctx.lineWidth = 1.4;
          ctx.stroke();
        } else {
          const col = shellColor(j - 1);
          ctx.strokeStyle = withAlpha(col, j === radii.length - 1 ? 0.55 : 0.34);
          ctx.lineWidth = j === radii.length - 1 ? 1.4 : 1;
          ctx.beginPath();
          ctx.arc(c0.x, c0.y, R, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }

    // ---- 太阳方向箭头 ----
    {
      const base = this.project([s[0] * (rm + 0.7), s[1] * (rm + 0.7), s[2] * (rm + 0.7)]);
      const tip = this.project([s[0] * (rm + 2.1), s[1] * (rm + 2.1), s[2] * (rm + 2.1)]);
      ctx.strokeStyle = '#ffd166';
      ctx.fillStyle = '#ffd166';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(base.x, base.y);
      ctx.lineTo(tip.x, tip.y);
      ctx.stroke();
      const ang = Math.atan2(tip.y - base.y, tip.x - base.x);
      ctx.beginPath();
      ctx.moveTo(tip.x, tip.y);
      ctx.lineTo(tip.x - 9 * Math.cos(ang - 0.42), tip.y - 9 * Math.sin(ang - 0.42));
      ctx.lineTo(tip.x - 9 * Math.cos(ang + 0.42), tip.y - 9 * Math.sin(ang + 0.42));
      ctx.closePath();
      ctx.fill();
      ctx.font = '12px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText('太阳 s', tip.x + 10 * Math.cos(ang), tip.y + 10 * Math.sin(ang));
    }

    // ---- 坐标轴 ----
    if (this.toggles.axes) {
      const ax = 42;
      const ay = Hc - 30;
      const L = 18;
      for (const a of [
        { v: [1, 0, 0], c: '#ff7676', t: 'X' },
        { v: [0, 1, 0], c: '#7dffa8', t: 'Y' },
        { v: [0, 0, 1], c: '#7db8ff', t: 'Z' },
      ]) {
        const p = this.project(a.v);
        const dx = p.x - c0.x;
        const dy = p.y - c0.y;
        const n = Math.hypot(dx, dy) || 1;
        const ex = ax + (dx / n) * L;
        const ey = ay + (dy / n) * L;
        ctx.strokeStyle = a.c;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        ctx.fillStyle = a.c;
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(a.t, ex + (dx / n) * 9, ey + (dy / n) * 9);
      }
      ctx.textAlign = 'left';
    }

    ctx.fillStyle = 'rgba(160,176,200,0.72)';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillText('拖拽旋转 · 滚轮缩放', 10, 10);
  }
}
