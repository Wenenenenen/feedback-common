// 俯视点格 Canvas 渲染器：分层着色、矩形描边、跨矩形连边、剔除原因标记。
// 只负责绘制与坐标换算，编辑逻辑由外部 store 驱动。

import {
  STAND_ALIVE, STAND_HEADROOM, STAND_EROSION,
  F_G, F_C, F_STATUS, F_CELL,
} from '../engine/bake.js';

// 语义色令牌（与 CSS :root 同步；画布不读 CSS 变量以保证离屏渲染一致）
export const LAYER_COLORS = [
  '#3b82f6', // 蓝
  '#10b981', // 绿
  '#f59e0b', // 琥珀
  '#8b5cf6', // 紫
  '#ec4899', // 粉
  '#14b8a6', // 青
  '#f97316', // 橙
  '#84cc16', // 黄绿
];

const REMOVED_TINT = {
  [STAND_HEADROOM]: 'rgba(239, 68, 68, 0.55)',  // 红：净高不足
  [STAND_EROSION]: 'rgba(168, 85, 247, 0.45)',  // 紫：半径档
};

export class GridRenderer {
  constructor(canvas, result, cssSize) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.result = result;
    // CSS 像素尺寸（backing store 可能按 devicePixelRatio 放大并由 transform 归一）
    this.viewW = cssSize?.width || canvas.clientWidth || canvas.width;
    this.viewH = cssSize?.height || canvas.clientHeight || canvas.height;
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.options = {
      showRemoved: true,
      showRects: true,
      showCrossing: true,
      showDistances: false,
      activeLayer: 'all', // 'all' 或地面高度 g
      hover: -1,
      selected: -1,
    };
    this.cellCache = this.buildCellCache();
    this.bgColor = readBgColor();
    this.fit();
  }

  setResult(result) {
    this.result = result;
    this.cellCache = this.buildCellCache();
    this.draw();
  }

  /** 主题切换后刷新依赖 CSS 令牌的缓存色。 */
  refreshTheme() {
    this.bgColor = readBgColor();
    this.draw();
  }

  /** 预计算每格的显示摘要，避免每帧扫描全部站位。 */
  buildCellCache() {
    const r = this.result;
    const cells = new Array(r.width * r.height);
    for (let cell = 0; cell < r.width * r.height; cell++) {
      cells[cell] = { alive: [], removed: [] };
    }
    for (let s = 0; s < r.standCount; s++) {
      const o = s * 4;
      const cell = r.stands[o + F_CELL];
      const rec = {
        stand: s,
        g: r.stands[o + F_G],
        c: r.stands[o + F_C],
        status: r.stands[o + F_STATUS],
        dist: r.dist[s],
      };
      if (rec.status === STAND_ALIVE) cells[cell].alive.push(rec);
      else cells[cell].removed.push(rec);
    }
    for (const c of cells) {
      c.alive.sort((a, b) => a.g - b.g);
      c.removed.sort((a, b) => a.g - b.g);
    }
    return cells;
  }

  fit() {
    const { result } = this;
    const size = Math.min(
      (this.viewW - 32) / result.width,
      (this.viewH - 32) / result.height,
    );
    this.zoom = Math.max(size, 0.5);
    this.panX = (this.viewW - result.width * this.zoom) / 2;
    this.panY = (this.viewH - result.height * this.zoom) / 2;
    this.draw();
  }

  screenToCell(px, py) {
    const x = Math.floor((px - this.panX) / this.zoom);
    const y = Math.floor((py - this.panY) / this.zoom);
    if (x < 0 || y < 0 || x >= this.result.width || y >= this.result.height) return -1;
    return y * this.result.width + x;
  }

  cellOrigin(cell) {
    const x = cell % this.result.width;
    const y = (cell / this.result.width) | 0;
    return { x: this.panX + x * this.zoom, y: this.panY + y * this.zoom };
  }

  layerColor(g) {
    // 地面高度稳定映射到色板
    const grounds = this.groundLevels();
    const idx = grounds.indexOf(g);
    return LAYER_COLORS[(idx < 0 ? 0 : idx) % LAYER_COLORS.length];
  }

  groundLevels() {
    if (!this._grounds) {
      const set = new Set();
      for (let s = 0; s < this.result.standCount; s++) {
        if (this.result.stands[s * 4 + F_STATUS] === STAND_ALIVE) {
          set.add(this.result.stands[s * 4 + F_G]);
        }
      }
      this._grounds = [...set].sort((a, b) => a - b);
    }
    return this._grounds;
  }

  draw() {
    const { ctx, result, zoom } = this;
    this._grounds = null;
    ctx.clearRect(0, 0, this.viewW, this.viewH);
    ctx.fillStyle = this.bgColor;
    ctx.fillRect(0, 0, this.viewW, this.viewH);

    // 视图裁剪
    const x0 = Math.max(0, Math.floor((0 - this.panX) / zoom));
    const y0 = Math.max(0, Math.floor((0 - this.panY) / zoom));
    const x1 = Math.min(result.width - 1, Math.floor((this.viewW - this.panX) / zoom));
    const y1 = Math.min(result.height - 1, Math.floor((this.viewH - this.panY) / zoom));

    // 按颜色收集矩形，把 fill 调用压缩到每颜色一次（无 Path2D 的环境退回逐格填充）
    const usePath = typeof Path2D !== 'undefined';
    const buckets = new Map();
    const flatFills = [];
    const rectBucket = (color, rx, ry, rw, rh) => {
      if (usePath) {
        let p = buckets.get(color);
        if (!p) { p = new Path2D(); buckets.set(color, p); }
        p.rect(rx, ry, rw, rh);
      } else {
        flatFills.push([color, rx, ry, rw, rh]);
      }
    };
    const pad = Math.max(1, zoom * 0.06);
    const cellW = zoom - pad * 2;
    const distanceTexts = [];

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        this.collectCell(y * result.width + x, rectBucket, pad, cellW, distanceTexts);
      }
    }
    if (usePath) {
      for (const [color, path] of buckets) {
        ctx.fillStyle = color;
        ctx.fill(path);
      }
    } else {
      for (const [color, rx, ry, rw, rh] of flatFills) {
        ctx.fillStyle = color;
        ctx.fillRect(rx, ry, rw, rh);
      }
    }

    if (this.options.showDistances && zoom >= 14) {
      ctx.fillStyle = '#0b0f1a';
      ctx.font = `${Math.min(11, zoom * 0.32)}px ui-monospace, monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const t of distanceTexts) ctx.fillText(t.text, t.x, t.y);
    }

    if (this.options.showRects) this.drawRectangles();
    if (this.options.showCrossing) this.drawCrossing();
    this.drawHoverSelection();
  }

  collectCell(cell, rectBucket, pad, cellW, distanceTexts) {
    const { zoom } = this;
    const { x, y } = this.cellOrigin(cell);
    const info = this.cellCache[cell];

    // 底色
    rectBucket('rgba(255,255,255,0.03)', x + pad, y + pad, cellW, cellW);

    const aliveVisible = this.options.activeLayer === 'all'
      ? info.alive
      : info.alive.filter((r) => r.g === this.options.activeLayer);

    if (aliveVisible.length) {
      const bandH = cellW / aliveVisible.length;
      aliveVisible.forEach((rec, i) => {
        rectBucket(this.layerColor(rec.g), x + pad, y + pad + i * bandH, cellW, bandH - 0.5);
      });
      if (this.options.showDistances && zoom >= 14) {
        const top = aliveVisible[aliveVisible.length - 1];
        distanceTexts.push({
          text: top.dist === -1 ? '∞' : String(top.dist),
          x: x + zoom / 2,
          y: y + zoom / 2,
        });
      }
    }

    if (this.options.showRemoved && info.removed.length && zoom >= 6) {
      const removed = info.removed[info.removed.length - 1];
      rectBucket(REMOVED_TINT[removed.status] || 'rgba(255,255,255,0.3)',
        x + pad, y + pad, cellW, cellW);
    }

    if (!info.alive.length && !info.removed.length) {
      rectBucket('rgba(255,255,255,0.08)',
        x + zoom * 0.35, y + zoom * 0.35, zoom * 0.3, zoom * 0.3);
    }
  }

  drawRectangles() {
    const { ctx, zoom, result } = this;
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = Math.max(1, Math.min(2.5, zoom * 0.08));
    for (const rect of result.rects) {
      for (const span of rect.rows) {
        const ox = this.panX + span.x0 * zoom;
        const oy = this.panY + span.y * zoom;
        const w = (span.x1 - span.x0 + 1) * zoom;
        ctx.strokeRect(ox + 0.5, oy + 0.5, w - 1, zoom - 1);
      }
    }
    ctx.restore();
  }

  drawCrossing() {
    const { ctx, zoom, result } = this;
    ctx.save();
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = Math.max(1.5, zoom * 0.12);
    ctx.globalAlpha = 0.95;
    for (const e of result.crossing) {
      const a = this.cellOrigin(e.a.cell);
      const b = this.cellOrigin(e.b.cell);
      ctx.beginPath();
      ctx.moveTo(a.x + zoom / 2, a.y + zoom / 2);
      ctx.lineTo(b.x + zoom / 2, b.y + zoom / 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  drawHoverSelection() {
    const { ctx, zoom } = this;
    const drawMark = (cell, color, width) => {
      if (cell < 0) return;
      const { x, y } = this.cellOrigin(cell);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.strokeRect(x + 1, y + 1, zoom - 2, zoom - 2);
      ctx.restore();
    };
    drawMark(this.options.hover, 'rgba(255,255,255,0.7)', 1.5);
    drawMark(this.options.selected, '#f8fafc', 2.5);
  }
}

function readBgColor() {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--grid-bg').trim();
    return v || '#0b0f1a';
  } catch {
    return '#0b0f1a';
  }
}
