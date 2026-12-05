// src/path-panel.js —— 选中像素的“沿射线展开图”（Canvas 2D，无依赖）。
// 上：按壳界/阴影界切开的段带（亮段按壳配色、阴影段红色斜线）与 4 个高斯节点；
// 中/下：各采样点的视线光学厚度 τ视（累计，单调不减，阴影段长度也计入）
//        与太阳程光学厚度 τ日（沿 sun 到壳外，被行星挡的节点红点）。
// 点击段带选段；点击节点/曲线上的点选采样点；与右侧明细表双向联动。
import { shellColor, withAlpha, fmt } from './format.js';

const H = 272;
const ML = 58;
const MR = 18;
const BAND = { y0: 30, y1: 94, nodeY: 82 };
const LOS = { y0: 108, y1: 154 };
const SUN = { y0: 172, y1: 218 };

export class PathPanel {
  constructor(canvas, { onSelectSeg, onSelectNode } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelectSeg = onSelectSeg || (() => {});
    this.onSelectNode = onSelectNode || (() => {});
    this.trace = null;
    this.layers = null;
    this.sel = { seg: null, node: null };
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.cssW = 600;
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(canvas);
    canvas.addEventListener('click', (e) => this.handleClick(e));
    canvas.addEventListener('pointermove', (e) => this.handleMove(e));
    this.resize();
  }

  setLayers(layers) {
    this.layers = layers;
    this.redraw();
  }

  setTrace(trace) {
    this.trace = trace;
    this.redraw();
  }

  setSelection(sel) {
    this.sel = sel || { seg: null, node: null };
    this.redraw();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.cssW = Math.max(280, rect.width || this.canvas.parentElement?.clientWidth || 640);
    this.canvas.style.height = `${H}px`;
    this.canvas.width = Math.round(this.cssW * this.dpr);
    this.canvas.height = Math.round(H * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.redraw();
  }

  layout() {
    const x0 = ML;
    const x1 = this.cssW - MR;
    const tEnd = this.trace?.tEnd ?? 1;
    return {
      x0, x1, tEnd,
      xOf: (t) => x0 + (t / tEnd) * (x1 - x0),
      tOf: (x) => ((x - x0) / (x1 - x0)) * tEnd,
    };
  }

  allNodes() {
    const pts = [];
    for (const s of this.trace?.segments || []) {
      for (const n of s.nodes) {
        pts.push({ seg: s.index, gi: n.gIndex, t: n.t, los: n.tauLOS, sun: n.tauSun, blocked: n.blocked });
      }
    }
    return pts;
  }

  _eventXY(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  handleClick(e) {
    if (!this.trace || this.trace.tEnd == null) return;
    const { x, y } = this._eventXY(e);
    const L = this.layout();
    const pts = this.allNodes();

    // 1) 优先命中采样点（段带点或两条曲线上的点）
    let best = null;
    let bd = 12;
    for (const p of pts) {
      const px = L.xOf(p.t);
      if (y >= LOS.y0 - 8 && y <= SUN.y1 + 8) {
        const vals = y >= SUN.y0 ? pts.map((q) => q.sun) : pts.map((q) => q.los);
        const box = y >= SUN.y0 ? SUN : LOS;
        const py = this.yOf(p[y >= SUN.y0 ? 'sun' : 'los'], box, vals);
        const d = Math.hypot(px - x, py - y);
        if (d < bd) { bd = d; best = p; }
      } else if (y >= BAND.y0 - 8 && y <= BAND.y1 + 8) {
        const d = Math.abs(px - x);
        if (d < 9 && d < bd) { bd = d; best = p; }
      }
    }
    if (best) {
      this.onSelectNode(best.seg, best.gi);
      return;
    }
    // 2) 命中段带 → 选段
    if (y >= BAND.y0 && y <= BAND.y1) {
      const t = L.tOf(x);
      const seg = (this.trace.segments || []).find((s) => t >= s.t0 - 1e-9 && t <= s.t1 + 1e-9);
      if (seg) this.onSelectSeg(seg.index);
    }
  }

  handleMove(e) {
    if (!this.trace) { this.canvas.style.cursor = 'default'; return; }
    const { y } = this._eventXY(e);
    const hit = (y >= BAND.y0 - 4 && y <= BAND.y1 + 4) ||
                (y >= LOS.y0 - 4 && y <= SUN.y1 + 4);
    this.canvas.style.cursor = hit ? 'pointer' : 'default';
  }

  yOf(v, box, vals) {
    const max = Math.max(1e-6, ...vals) * 1.12;
    return box.y1 - Math.min(1, Math.max(0, v / max)) * (box.y1 - box.y0);
  }

  hatch(x, y, w, h, color) {
    const ctx = this.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    for (let d = -h; d < w + h; d += 7) {
      ctx.beginPath();
      ctx.moveTo(x + d, y + h);
      ctx.lineTo(x + d + h, y);
      ctx.stroke();
    }
    ctx.restore();
  }

  redraw() {
    const ctx = this.ctx;
    const Wc = this.cssW || 600;
    ctx.clearRect(0, 0, Wc, H);
    ctx.fillStyle = '#070c17';
    ctx.fillRect(0, 0, Wc, H);

    if (!this.trace || this.trace.tEnd == null) {
      ctx.fillStyle = '#8b98ad';
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('该射线不与最外壳相交：整条视线无大气，像素为线性黑', Wc / 2, H / 2);
      ctx.textAlign = 'left';
      return;
    }

    const L = this.layout();
    const segs = this.trace.segments || [];
    const pts = this.allNodes();

    // 行标题
    ctx.fillStyle = '#93a1b8';
    ctx.font = '11px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    ctx.fillText('切段 / t', ML - 8, (BAND.y0 + BAND.y1) / 2);
    ctx.fillText('τ 视线', ML - 8, (LOS.y0 + LOS.y1) / 2);
    ctx.fillText('τ 日照', ML - 8, (SUN.y0 + SUN.y1) / 2);
    ctx.textAlign = 'left';

    // 基线
    ctx.strokeStyle = 'rgba(148,163,184,0.18)';
    ctx.lineWidth = 1;
    for (const box of [LOS, SUN]) {
      ctx.beginPath();
      ctx.moveTo(L.x0, box.y1 + 0.5);
      ctx.lineTo(L.x1, box.y1 + 0.5);
      ctx.stroke();
    }

    // 选中节点引导线
    if (this.sel.node != null && this.sel.seg != null) {
      const sp = pts.find((p) => p.seg === this.sel.seg && p.gi === this.sel.node);
      if (sp) {
        const gx = L.xOf(sp.t);
        ctx.strokeStyle = 'rgba(57,230,255,0.4)';
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(gx, BAND.y0 - 4);
        ctx.lineTo(gx, SUN.y1);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    this.drawBand(ctx, L, segs);
    this.drawChart(ctx, L, pts, 'los', LOS, '#ffd166', 'τ视（起点→节点，含阴影段）');
    this.drawChart(ctx, L, pts, 'sun', SUN, '#7ce3a0', 'τ日（节点→沿 sun 到壳外）');
    this.drawAxis(ctx, L);
  }

  drawBand(ctx, L, segs) {
    for (const s of segs) {
      const x0 = L.xOf(s.t0);
      const x1 = L.xOf(s.t1);
      const w = Math.max(1, x1 - x0);
      const y = BAND.y0;
      const h = BAND.y1 - BAND.y0;
      const selected = this.sel.seg === s.index;

      if (s.kind === 'outside') {
        ctx.fillStyle = 'rgba(148,163,184,0.10)';
        ctx.fillRect(x0, y, w, h);
        ctx.strokeStyle = 'rgba(148,163,184,0.42)';
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x0 + 0.5, y + 0.5, w - 1, h - 1);
        ctx.setLineDash([]);
      } else if (s.kind === 'shadow') {
        ctx.fillStyle = 'rgba(255,82,82,0.15)';
        ctx.fillRect(x0, y, w, h);
        this.hatch(x0, y, w, h, 'rgba(255,110,110,0.55)');
        ctx.strokeStyle = '#ff5c5c';
        ctx.lineWidth = selected ? 2.4 : 1.2;
        ctx.strokeRect(x0 + 0.5, y + 0.5, w - 1, h - 1);
      } else {
        const col = shellColor(s.layer);
        ctx.fillStyle = withAlpha(col, 0.16);
        ctx.fillRect(x0, y, w, h);
        ctx.strokeStyle = col;
        ctx.lineWidth = selected ? 2.4 : 1.2;
        ctx.strokeRect(x0 + 0.5, y + 0.5, w - 1, h - 1);
      }

      if (selected) {
        ctx.strokeStyle = '#eaf6ff';
        ctx.lineWidth = 1;
        ctx.strokeRect(x0 - 1.5, y - 1.5, w + 3, h + 3);
      }

      // 段标签
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.9)';
      ctx.shadowBlur = 3;
      if (w >= 54) {
        ctx.fillStyle = s.kind === 'shadow' ? '#ffb4b4' : s.kind === 'lit' ? '#e8f1ff' : '#aab6c8';
        ctx.font = '10px ui-monospace, Menlo, monospace';
        ctx.textBaseline = 'top';
        const label = s.kind === 'shadow' ? `#${s.index} 阴影`
          : s.kind === 'lit' ? `#${s.index} 亮 L${s.layer}` : `#${s.index} 真空`;
        ctx.fillText(label, x0 + 5, y + 4);
        if (w >= 120 && s.layer >= 0 && this.layers) {
          ctx.fillStyle = 'rgba(226,232,240,0.82)';
          ctx.fillText(`Δt=${fmt(s.length, 3)} σ=${fmt(this.layers[s.layer][0], 2)}`, x0 + 5, y + 18);
        }
      } else if (w >= 15) {
        ctx.fillStyle = 'rgba(234,246,255,0.95)';
        ctx.font = '10px ui-monospace, monospace';
        ctx.textBaseline = 'top';
        ctx.textAlign = 'center';
        ctx.fillText(`#${s.index}`, x0 + w / 2, y + 5);
        ctx.textAlign = 'left';
      }
      ctx.restore();

      // 四个高斯节点（阴影段也画，红色）
      for (const n of s.nodes) {
        const nx = L.xOf(n.t);
        const ny = BAND.nodeY;
        const isSel = this.sel.seg === s.index && this.sel.node === n.gIndex;
        ctx.beginPath();
        ctx.arc(nx, ny, isSel ? 5 : 3.2, 0, Math.PI * 2);
        ctx.fillStyle = s.kind === 'shadow' ? '#ff8a8a' : '#a5f3fc';
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = '#070c17';
        ctx.stroke();
        if (isSel) {
          ctx.beginPath();
          ctx.arc(nx, ny, 8, 0, Math.PI * 2);
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.6;
          ctx.stroke();
        }
      }
    }
  }

  drawChart(ctx, L, pts, key, box, color, name) {
    if (!pts.length) return;
    const vals = pts.map((p) => p[key]);
    const yOf = (v) => this.yOf(v, box, vals);
    const ordered = [...pts].sort((a, b) => a.t - b.t);

    // 面积填充
    ctx.beginPath();
    ctx.moveTo(L.xOf(ordered[0].t), box.y1);
    for (const p of ordered) ctx.lineTo(L.xOf(p.t), yOf(p[key]));
    ctx.lineTo(L.xOf(ordered.at(-1).t), box.y1);
    ctx.closePath();
    ctx.fillStyle = withAlpha(color, 0.08);
    ctx.fill();

    // 折线
    ctx.beginPath();
    ordered.forEach((p, i) => {
      const x = L.xOf(p.t);
      const y = yOf(p[key]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // 节点
    for (const p of ordered) {
      const x = L.xOf(p.t);
      const y = yOf(p[key]);
      const isSel = this.sel.seg === p.seg && this.sel.node === p.gi;
      ctx.beginPath();
      ctx.arc(x, y, isSel ? 4.8 : 2.7, 0, Math.PI * 2);
      ctx.fillStyle = p.blocked && key === 'sun' ? '#ff8a8a' : color;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#070c17';
      ctx.stroke();
      if (isSel) {
        ctx.fillStyle = '#eaf6ff';
        ctx.font = '10px ui-monospace, monospace';
        ctx.textBaseline = 'bottom';
        ctx.textAlign = 'center';
        ctx.fillText(fmt(p[key], 4), x, y - 7);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
      }
    }

    ctx.fillStyle = color;
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillText(`${name} · max ${fmt(Math.max(...vals), 3)}`, L.x0 + 4, box.y0 + 2);
  }

  drawAxis(ctx, L) {
    ctx.fillStyle = '#8b98ad';
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'center';
    for (const f of [0, 0.25, 0.5, 0.75, 1]) {
      const t = f * L.tEnd;
      const x = L.xOf(t);
      ctx.strokeStyle = 'rgba(148,163,184,0.3)';
      ctx.beginPath();
      ctx.moveTo(x, SUN.y1 + 2);
      ctx.lineTo(x, SUN.y1 + 6);
      ctx.stroke();
      ctx.fillText(fmt(t, 2), x, SUN.y1 + 9);
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = '#6b7891';
    ctx.fillText('t（方向归一化后的射线参数，t 即沿射线距离）', L.x0, H - 16);
  }
}
