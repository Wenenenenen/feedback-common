// src/pixel-canvas.js —— 像素网格画布：把线性 RGB 经“仅显示用”映射着色，
// 支持悬停读数与点击选择；画布按图像宽高比适配容器，点击坐标按行优先映射。
import { linearToDisplay } from './core.js';

export class PixelCanvas {
  constructor(canvas, { onSelect, onHover } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelect = onSelect || (() => {});
    this.onHover = onHover || (() => {});
    this.result = null;
    this.display = { mode: 'reinhard', exposure: 1, grid: true, labels: true, autoGain: true };
    this.selected = 0;
    this.hover = -1;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.cssW = 300;
    this.cssH = 200;

    this._ro = new ResizeObserver(() => this.fit());
    this._ro.observe(canvas.parentElement || canvas);
    canvas.addEventListener('pointermove', (e) => this.handleMove(e));
    canvas.addEventListener('pointerleave', () => {
      this.hover = -1;
      this.redraw();
      this.onHover(-1);
    });
    canvas.addEventListener('click', (e) => {
      const i = this.eventIndex(e);
      if (i >= 0) this.onSelect(i);
    });
    this.fit();
  }

  setResult(result) {
    this.result = result;
    this.fit();
    this.redraw();
  }

  setDisplay(patch) {
    this.display = { ...this.display, ...patch };
    this.redraw();
  }

  setSelected(i) {
    this.selected = i;
    this.redraw();
  }

  /** 按容器内容宽度与视口高度上限，保持 W:H 计算 CSS 尺寸。 */
  fit() {
    const parent = this.canvas.parentElement;
    let availW = 600;
    if (parent) {
      const cs = getComputedStyle(parent);
      const padX = parseFloat(cs.paddingLeft || '0') + parseFloat(cs.paddingRight || '0');
      availW = Math.max(120, parent.clientWidth - padX);
    }
    const maxH = Math.max(180, Math.round(window.innerHeight * 0.62));
    const W = this.result?.width || 3;
    const H = this.result?.height || 2;
    let w = availW;
    let h = (w * H) / W;
    if (h > maxH) {
      h = maxH;
      w = (h * W) / H;
    }
    this.cssW = Math.round(w);
    this.cssH = Math.round(h);
    this.canvas.style.width = `${this.cssW}px`;
    this.canvas.style.height = `${this.cssH}px`;
    this.canvas.width = Math.round(this.cssW * this.dpr);
    this.canvas.height = Math.round(this.cssH * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.redraw();
  }

  eventIndex(e) {
    if (!this.result) return -1;
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const cw = rect.width / this.result.width;
    const ch = rect.height / this.result.height;
    const col = Math.floor(x / cw);
    const row = Math.floor(y / ch);
    if (col < 0 || col >= this.result.width || row < 0 || row >= this.result.height) return -1;
    return row * this.result.width + col;
  }

  handleMove(e) {
    const i = this.eventIndex(e);
    if (i !== this.hover) {
      this.hover = i;
      this.redraw();
      this.onHover(i);
    }
  }

  /** 当前预览增益（自动增益只影响屏幕，导出始终是原始线性值）。 */
  effectiveGain() {
    const { autoGain, mode } = this.display;
    const rgb = this.result?.rgb || [];
    if (!autoGain || rgb.length === 0) return 1;
    let m = 0;
    for (const px of rgb) for (const c of px) if (Number.isFinite(c)) m = Math.max(m, c);
    if (m <= 1e-12) return 1;
    // 把最亮像素抬到映射曲线的高亮段，夜侧暗弱亮边也能看清。
    const target = mode === 'linear' ? 0.92 : 4.0;
    return Math.max(0.5, Math.min(64, target / m));
  }

  redraw() {
    const ctx = this.ctx;
    const W = this.result?.width || 1;
    const H = this.result?.height || 1;
    const rgb = this.result?.rgb || [];
    const Wc = this.cssW;
    const Hc = this.cssH;
    ctx.clearRect(0, 0, Wc, Hc);
    ctx.fillStyle = '#04060c';
    ctx.fillRect(0, 0, Wc, Hc);

    const cw = Wc / W;
    const ch = Hc / H;
    const { mode, exposure, grid, labels } = this.display;
    const gain = this.effectiveGain() * exposure;

    for (let row = 0; row < H; row++) {
      for (let col = 0; col < W; col++) {
        const px = rgb[row * W + col] || [0, 0, 0];
        const r = Math.round(255 * Math.min(1, Math.max(0, linearToDisplay(px[0], mode, gain))));
        const g = Math.round(255 * Math.min(1, Math.max(0, linearToDisplay(px[1], mode, gain))));
        const b = Math.round(255 * Math.min(1, Math.max(0, linearToDisplay(px[2], mode, gain))));
        const x = col * cw;
        const y = row * ch;
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(x - 0.5, y - 0.5, cw + 1, ch + 1);
        if (labels && cw >= 44 && ch >= 26) {
          ctx.fillStyle = 'rgba(255,255,255,0.66)';
          ctx.font = '11px ui-monospace, Menlo, Consolas, monospace';
          ctx.textBaseline = 'top';
          ctx.fillText(`${col},${row}`, x + 6, y + 5);
        }
      }
    }

    if (grid && cw >= 5 && ch >= 5) {
      ctx.strokeStyle = 'rgba(226,232,240,0.10)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let c = 0; c <= W; c++) {
        const x = Math.round(c * cw) + 0.5;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, Hc);
      }
      for (let r = 0; r <= H; r++) {
        const y = Math.round(r * ch) + 0.5;
        ctx.moveTo(0, y);
        ctx.lineTo(Wc, y);
      }
      ctx.stroke();
    }

    if (this.hover >= 0 && this.hover !== this.selected && this.hover < W * H) {
      const col = this.hover % W;
      const row = Math.floor(this.hover / W);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(col * cw + 1, row * ch + 1, cw - 2, ch - 2);
    }
    if (this.selected >= 0 && this.selected < W * H) {
      const col = this.selected % W;
      const row = Math.floor(this.selected / W);
      ctx.strokeStyle = '#39e6ff';
      ctx.lineWidth = 2.5;
      ctx.shadowColor = 'rgba(57,230,255,0.85)';
      ctx.shadowBlur = 10;
      ctx.strokeRect(col * cw + 1.5, row * ch + 1.5, cw - 3, ch - 3);
      ctx.shadowBlur = 0;
    }
  }
}
