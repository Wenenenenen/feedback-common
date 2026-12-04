/**
 * UnfoldView：穿面展开坐标系（U2）的 2D 预览。
 * 每个片段携带其所在面被展平到同一条展开链中的三角形 uv；
 * 整条刻纹在该视图中是一条直线，可直接核对“跨棱后沿原直线继续”。
 * 支持拖动平移、滚轮缩放、点击片段联动表格。
 */

const REASON_COLORS = {
  length: '#2f9e44',
  vertex: '#7048e8',
  open_edge: '#f08c00',
  nonmanifold_edge: '#c2255c',
  blocked_edge: '#e03131',
  error: '#868e96',
};

function hashHue(n) {
  return (n * 137.508) % 360;
}

export class UnfoldView {
  constructor(canvas, hooks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.hooks = hooks;
    this.result = null;
    this.selectedOrder = -1;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.view = { cx: 0, cy: 0, scale: 60 }; // U2 单位 -> CSS px
    this._drag = null;
    this._raf = 0;

    this._bindEvents();
    this._ro = new ResizeObserver(() => this.resize());
    if (canvas.parentElement) this._ro.observe(canvas.parentElement);
    this.resize();
  }

  setResult(result) {
    this.result = result;
    this.fit();
  }

  setSelectedOrder(order) {
    this.selectedOrder = order;
    this.requestRender();
  }

  resetView() {
    this.fit();
  }

  resize() {
    const parent = this.canvas.parentElement;
    const w = parent ? parent.clientWidth : window.innerWidth;
    const h = parent ? parent.clientHeight : window.innerHeight;
    if (!w || !h) return;
    this.cssW = w;
    this.cssH = h;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.requestRender();
  }

  /** 依据所有展开三角形与射线范围自适应。 */
  fit() {
    if (!this.result || this.result.segments.length === 0) {
      this.view = { cx: 0, cy: 0, scale: 60 };
      this.requestRender();
      return;
    }
    let minU = Infinity; let maxU = -Infinity;
    let minV = Infinity; let maxV = -Infinity;
    const eat = (q) => {
      minU = Math.min(minU, q[0]); maxU = Math.max(maxU, q[0]);
      minV = Math.min(minV, q[1]); maxV = Math.max(maxV, q[1]);
    };
    for (const s of this.result.segments) {
      for (const q of s.view.uv) eat(q);
      eat(s.view.from2); eat(s.view.to2);
    }
    const pad = 0.12;
    const du = Math.max(maxU - minU, 1e-6);
    const dv = Math.max(maxV - minV, 1e-6);
    this.view.cx = (minU + maxU) / 2;
    this.view.cy = (minV + maxV) / 2;
    const sx = (this.cssW * (1 - pad * 2)) / du;
    const sy = (this.cssH * (1 - pad * 2)) / dv;
    this.view.scale = Math.min(sx, sy);
    this.requestRender();
  }

  toScreen(q) {
    return [
      this.cssW / 2 + (q[0] - this.view.cx) * this.view.scale,
      this.cssH / 2 - (q[1] - this.view.cy) * this.view.scale,
    ];
  }

  toWorld(sx, sy) {
    return [
      this.view.cx + (sx - this.cssW / 2) / this.view.scale,
      this.view.cy - (sy - this.cssH / 2) / this.view.scale,
    ];
  }

  _bindEvents() {
    const c = this.canvas;
    c.style.cursor = 'grab';
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this._drag = { id: e.pointerId, x: e.clientX, y: e.clientY, downX: e.clientX, downY: e.clientY, moved: false };
    });
    c.addEventListener('pointermove', (e) => {
      if (!this._drag || this._drag.id !== e.pointerId) return;
      const dx = e.clientX - this._drag.x;
      const dy = e.clientY - this._drag.y;
      this._drag.x = e.clientX;
      this._drag.y = e.clientY;
      if (!this._drag.moved && Math.hypot(e.clientX - this._drag.downX, e.clientY - this._drag.downY) > 5) {
        this._drag.moved = true;
        c.style.cursor = 'grabbing';
      }
      if (this._drag.moved) {
        this.view.cx -= dx / this.view.scale;
        this.view.cy += dy / this.view.scale;
        this.requestRender();
      }
    });
    const up = (e) => {
      if (this._drag && this._drag.id === e.pointerId) {
        const wasMoved = this._drag.moved;
        this._drag = null;
        c.style.cursor = 'grab';
        if (!wasMoved && e.type === 'pointerup') {
          const rect = c.getBoundingClientRect();
          this._handleClick(e.clientX - rect.left, e.clientY - rect.top);
        }
      }
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const before = this.toWorld(mx, my);
      const factor = Math.exp(-e.deltaY * 0.0012);
      this.view.scale = Math.max(this.view.scale * 0.05, Math.min(this.view.scale * factor, this.view.scale * 200));
      const after = this.toWorld(mx, my);
      this.view.cx += before[0] - after[0];
      this.view.cy += before[1] - after[1];
      this.requestRender();
    }, { passive: false });
    c.addEventListener('dblclick', () => this.fit());
  }

  _handleClick(x, y) {
    if (!this.result) return;
    let best = null;
    for (const s of this.result.segments) {
      const [ax, ay] = this.toScreen(s.view.from2);
      const [bx, by] = this.toScreen(s.view.to2);
      const d = pointSegDist(x, y, ax, ay, bx, by);
      if (d < 12 && (!best || d < best.d)) best = { order: s.order, d };
    }
    if (best) this.hooks.onPickSegment?.(best.order);
  }

  requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); });
  }

  render() {
    const ctx = this.ctx;
    const w = this.cssW || this.canvas.clientWidth;
    const h = this.cssH || this.canvas.clientHeight;
    if (!w || !h) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, w, h);

    this._drawGrid(ctx, w, h);

    if (!this.result || this.result.segments.length === 0) {
      ctx.fillStyle = '#8a8578';
      ctx.font = '15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('追踪后在此显示穿面展开直线', w / 2, h / 2);
      return;
    }

    const segs = this.result.segments;
    const many = segs.length > 80;

    // 展开三角形（按片段顺序绘制，同面重复出现时叠色）
    for (const s of segs) {
      const pts = s.view.uv.map((q) => this.toScreen(q));
      const hue = hashHue(s.face);
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      ctx.lineTo(pts[1][0], pts[1][1]);
      ctx.lineTo(pts[2][0], pts[2][1]);
      ctx.closePath();
      ctx.fillStyle = `hsla(${hue}, 38%, 88%, 0.55)`;
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = 'rgba(60,56,48,0.55)';
      ctx.stroke();

      // 面号标签
      const c = centroid(pts);
      const showLabel = !many || this.view.scale > 40;
      if (showLabel) {
        ctx.font = 'bold 11px ui-monospace, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(50,46,38,0.75)';
        ctx.fillText(`f${s.face}`, c[0], c[1]);
      }
    }

    // 射线片段（U2 中本应共线连续）
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (many) {
      const path = () => {
        ctx.beginPath();
        const [x0, y0] = this.toScreen(segs[0].view.from2);
        ctx.moveTo(x0, y0);
        for (const s of segs) {
          const [x, y] = this.toScreen(s.view.to2);
          ctx.lineTo(x, y);
        }
      };
      path(); ctx.lineWidth = 6; ctx.strokeStyle = 'rgba(255,255,255,0.92)'; ctx.stroke();
      path(); ctx.lineWidth = 2.6; ctx.strokeStyle = '#e8442e'; ctx.stroke();
      if (this.selectedOrder >= 0) {
        const s = segs[this.selectedOrder];
        if (s) {
          const [ax, ay] = this.toScreen(s.view.from2);
          const [bx, by] = this.toScreen(s.view.to2);
          ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
          ctx.lineWidth = 5; ctx.strokeStyle = '#b02a18'; ctx.stroke();
        }
      }
    } else {
      for (const s of segs) {
        const [ax, ay] = this.toScreen(s.view.from2);
        const [bx, by] = this.toScreen(s.view.to2);
        const selected = s.order === this.selectedOrder;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.lineWidth = selected ? 9 : 7;
        ctx.strokeStyle = 'rgba(255,255,255,0.92)';
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.lineWidth = selected ? 4.5 : 3.2;
        ctx.strokeStyle = selected ? '#b02a18' : '#e8442e';
        ctx.stroke();

        if (!many) {
          const mx = (ax + bx) / 2;
          const my = (ay + by) / 2;
          ctx.beginPath();
          ctx.arc(mx, my, selected ? 10 : 8.5, 0, Math.PI * 2);
          ctx.fillStyle = selected ? '#b02a18' : '#2b2d42';
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = '#fff';
          ctx.stroke();
          ctx.fillStyle = '#fff';
          ctx.font = `bold ${selected ? 11 : 10}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(s.order + 1), mx, my + 0.5);
        }
      }
    }

    // 起点
    const [sx, sy] = this.toScreen(segs[0].view.from2);
    ctx.beginPath();
    ctx.arc(sx, sy, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#2f9e44';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 9px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('起', sx, sy + 0.5);

    // 终点
    const last = segs[segs.length - 1];
    const [ex, ey] = this.toScreen(last.view.to2);
    const color = REASON_COLORS[this.result.stop?.reason] || '#495057';
    ctx.beginPath();
    ctx.arc(ex, ey, 8, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();

    // 说明文字
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = 'rgba(60,56,48,0.7)';
    ctx.fillText('展开坐标系 U2：射线为一条直线，相邻三角形绕共边展平', 14, h - 14);
  }

  _drawGrid(ctx, w, h) {
    // 选择“好看”的网格步长
    const targetPx = 64;
    const raw = targetPx / this.view.scale;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / pow;
    const step = (norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10) * pow;
    if (!(step > 0)) return;
    const halfU = (w / 2) / this.view.scale;
    const halfV = (h / 2) / this.view.scale;
    const uMin = this.view.cx - halfU;
    const uMax = this.view.cx + halfU;
    const vMin = this.view.cy - halfV;
    const vMax = this.view.cy + halfV;
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(90,84,72,0.10)';
    ctx.fillStyle = 'rgba(90,84,72,0.45)';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (let u = Math.ceil(uMin / step) * step; u <= uMax; u += step) {
      const [x] = this.toScreen([u, 0]);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      if (Math.abs(u) > step * 0.5) ctx.fillText(formatNum(u), x + 3, 4);
    }
    for (let v = Math.ceil(vMin / step) * step; v <= vMax; v += step) {
      const [, y] = this.toScreen([0, v]);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      if (Math.abs(v) > step * 0.5) ctx.fillText(formatNum(v), 4, y + 3);
    }
    // 原点轴
    const [ox, oy] = this.toScreen([0, 0]);
    ctx.strokeStyle = 'rgba(90,84,72,0.28)';
    ctx.beginPath(); ctx.moveTo(ox, 0); ctx.lineTo(ox, h); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, oy); ctx.lineTo(w, oy); ctx.stroke();
  }
}

function centroid(pts) {
  return [(pts[0][0] + pts[1][0] + pts[2][0]) / 3, (pts[0][1] + pts[1][1] + pts[2][1]) / 3];
}
function pointSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function formatNum(n) {
  if (Math.abs(n) >= 1000 || (Math.abs(n) < 0.001 && n !== 0)) return n.toExponential(1);
  return String(Math.round(n * 1e6) / 1e6);
}
