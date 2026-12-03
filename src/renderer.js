// Canvas 渲染：上=逐帧音素代价热图（含路径/锁/选区），中=波形，下=歌词段。
// 三区共享同一时间轴与选区，帧 -> 像素的映射集中在此处。
import { FRAME_SECONDS } from './audio.js';

export const ROW_H = 26;
export const WAVE_H = 96;

export class TimelineView {
  constructor(canvas, opts) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts; // { getState, onSelectFrame, onSelectPhone, onToggleLock, onSeek }
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.viewStart = 0;
    this.viewFrames = 0;
    this.hoverFrame = -1;
    this._bind();
  }

  resize(width, phones) {
    const h = ROW_H * (phones + 1) + WAVE_H + 30;
    this.width = width;
    this.labelW = 72;
    this.canvas.width = Math.floor(width * this.dpr);
    this.canvas.height = Math.floor(h * this.dpr);
    this.canvas.style.width = width + 'px';
    this.canvas.style.height = h + 'px';
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.phones = phones;
  }

  setViewport(start, frames) {
    this.viewStart = Math.max(0, Math.floor(start));
    this.viewFrames = Math.max(1, Math.ceil(frames));
  }

  frameToX(frame) {
    return this.labelW + ((frame - this.viewStart) / this.viewFrames) * (this.width - this.labelW);
  }
  xToFrame(x) {
    const f = this.viewStart + ((x - this.labelW) / (this.width - this.labelW)) * this.viewFrames;
    return Math.floor(f);
  }

  _bind() {
    const c = this.canvas;
    c.addEventListener('mousemove', (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const f = this.xToFrame(x);
      this.hoverFrame = f;
      this._hover = { x, y, frame: f };
      this.draw();
    });
    c.addEventListener('mouseleave', () => {
      this.hoverFrame = -1;
      this._hover = null;
      this.draw();
    });
    c.addEventListener('click', (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const f = this.xToFrame(x);
      const st = this.opts.getState();
      // 歌词行区域点击 -> 选音素（按 x 对应帧落在哪个音素实际区间）
      const lyricTop = ROW_H * (this.phones + 1) + WAVE_H;
      if (y >= lyricTop) {
        const k = this.phoneAtFrame(f);
        if (k >= 0 && this.opts.onSelectPhone) this.opts.onSelectPhone(k);
        return;
      }
      // 热图区域：带修饰键点击 -> 加/解锁区间端点
      if (y < ROW_H * (this.phones + 1)) {
        const k = Math.floor(y / ROW_H);
        if (k < this.phones && f >= 0 && f < st.T) {
          if (e.shiftKey || e.metaKey || e.ctrlKey) {
            if (this.opts.onToggleLock) this.opts.onToggleLock(k, f);
            return;
          }
        }
      }
      if (f >= 0 && f < st.T && this.opts.onSelectFrame) this.opts.onSelectFrame(f);
    });
    c.addEventListener('dblclick', (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const f = this.xToFrame(x);
      if (f >= 0 && this.opts.onSeek) this.opts.onSeek(f * FRAME_SECONDS);
    });
  }

  // 返回某帧当前所属音素下标（依据已对齐的实际半开区间）
  phoneAtFrame(frame) {
    const st = this.opts.getState();
    if (!st.result || !st.result.feasible) return -1;
    const iv = st.result.intervals;
    // 区间按音素顺序且时间单调，二分找包含 frame 的区间
    let lo = 0;
    let hi = iv.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [s, e] = iv[mid];
      if (frame < s) hi = mid - 1;
      else if (frame >= e) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  draw() {
    const st = this.opts.getState();
    const ctx = this.ctx;
    const { width } = this;
    ctx.clearRect(0, 0, width, this.canvas.height / this.dpr);
    if (!st.model) {
      ctx.fillStyle = '#888';
      ctx.font = '14px system-ui';
      ctx.fillText('载入 score.json 开始', 16, 30);
      return;
    }
    this._drawHeatmap(st);
    this._drawWave(st);
    this._drawLyrics(st);
    this._drawOverlay(st);
  }

  _costColor(v) {
    if (v < 0) return '#2b2f38'; // 缺键：深灰，不可走
    // 0 -> 冷绿，越大越暖红；对数压缩
    const t = Math.min(1, Math.log1p(v) / Math.log1p(1000000));
    const hue = 140 - t * 140; // 140 绿 -> 0 红
    return `hsl(${hue}, 70%, ${58 - t * 18}%)`;
  }

  _drawHeatmap(st) {
    const ctx = this.ctx;
    const { model, result } = st;
    const top0 = 0;
    const x0 = this.labelW;
    const plotW = this.width - this.labelW;
    const f0 = this.viewStart;
    const f1 = Math.min(st.T, f0 + this.viewFrames);

    for (let k = 0; k < model.P; k++) {
      const y = top0 + k * ROW_H;
      // 标签
      ctx.fillStyle = '#1f2430';
      ctx.fillRect(0, y, this.labelW, ROW_H - 1);
      ctx.fillStyle = '#cfd6e4';
      ctx.font = '12px ui-monospace, monospace';
      ctx.fillText(`${k}:${model.phones[k]}`, 6, y + 17);

      // 代价条带：按可见帧绘制，缩放小时合并取均值
      const labIdx = model.phoneLab[k];
      const pxPerFrame = plotW / this.viewFrames;
      if (pxPerFrame >= 1) {
        for (let f = f0; f < f1; f++) {
          const v = st.costAt(f, labIdx);
          ctx.fillStyle = this._costColor(v);
          const x = this.frameToX(f);
          ctx.fillRect(x, y, Math.max(1, pxPerFrame + 0.5), ROW_H - 1);
        }
      } else {
        // 每像素聚合多帧
        const firstX = Math.floor(this.frameToX(f0));
        const lastX = Math.ceil(this.frameToX(f1));
        for (let x = firstX; x <= lastX; x++) {
          const a = Math.max(f0, this.xToFrame(x));
          const b = Math.min(f1, this.xToFrame(x + 1) + 1);
          let sum = 0;
          let n = 0;
          let missing = false;
          for (let f = a; f < b; f++) {
            const v = st.costAt(f, labIdx);
            if (v < 0) missing = true;
            else { sum += v; n++; }
          }
          ctx.fillStyle = n === 0 ? '#2b2f38' : this._costColor(missing ? sum / n * 1.4 : sum / n);
          ctx.fillRect(x, y, 1.5, ROW_H - 1);
        }
      }

      // 锁区间
      const locks = st.locks[k];
      if (locks) {
        for (const [lo, hi] of locks) {
          const xa = this.frameToX(lo);
          const xb = this.frameToX(hi + 1);
          ctx.fillStyle = 'rgba(255, 193, 7, 0.28)';
          ctx.fillRect(xa, y, Math.max(2, xb - xa), ROW_H - 1);
          ctx.strokeStyle = '#ffc107';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(xa + 0.5, y + 0.5, Math.max(2, xb - xa) - 1, ROW_H - 2);
        }
      }

      // 实际路径（该音素占据的帧段）
      if (result && result.feasible) {
        const [s, e] = result.intervals[k];
        if (e > f0 && s < f1) {
          const xa = this.frameToX(Math.max(s, f0));
          const xb = this.frameToX(Math.min(e, f1));
          ctx.strokeStyle = '#22d3ee';
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.moveTo(xa, y + ROW_H - 4);
          ctx.lineTo(xb, y + ROW_H - 4);
          ctx.stroke();
          // 起帧范围（最早~最晚）
          ctx.strokeStyle = 'rgba(34,211,238,0.5)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(this.frameToX(result.earliest[k]), y + ROW_H - 7);
          ctx.lineTo(this.frameToX(result.latest[k] + 1), y + ROW_H - 7);
          ctx.stroke();
        }
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.strokeRect(x0, y, plotW, ROW_H);
    }
  }

  _drawWave(st) {
    const ctx = this.ctx;
    const y0 = ROW_H * (this.phones + 1);
    ctx.fillStyle = '#11151d';
    ctx.fillRect(0, y0, this.width, WAVE_H);
    ctx.fillStyle = '#9aa4b2';
    ctx.font = '11px system-ui';
    ctx.fillText('波形', 6, y0 + 14);
    if (!st.envelope) return;
    const x0 = this.labelW;
    const plotW = this.width - this.labelW;
    const { mins, maxs } = st.envelope;
    const mid = y0 + WAVE_H / 2;
    // 包络按整个音频时长建 plotW 列；当前视口映射到对应列区间。
    const totalFrames = st.audioFrames || st.T;
    const colStart = (this.viewStart / totalFrames) * plotW;
    const colSpan = (this.viewFrames / totalFrames) * plotW;
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x < plotW; x++) {
      const idx = Math.max(0, Math.min(mins.length - 1, Math.floor(colStart + (x / plotW) * colSpan)));
      const yHi = mid - maxs[idx] * (WAVE_H / 2 - 4);
      const yLo = mid - mins[idx] * (WAVE_H / 2 - 4);
      ctx.moveTo(x0 + x, yHi);
      ctx.lineTo(x0 + x, yLo);
    }
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.beginPath();
    ctx.moveTo(x0, mid);
    ctx.lineTo(this.width, mid);
    ctx.stroke();
  }

  _drawLyrics(st) {
    const ctx = this.ctx;
    const y0 = ROW_H * (this.phones + 1) + WAVE_H;
    const h = 30;
    ctx.fillStyle = '#1a1f2b';
    ctx.fillRect(0, y0, this.width, h);
    if (!st.result || !st.result.feasible) return;
    const f0 = this.viewStart;
    const f1 = f0 + this.viewFrames;
    ctx.font = '12px system-ui';
    for (let k = 0; k < this.phones; k++) {
      const [s, e] = st.result.intervals[k];
      if (e <= f0 || s >= f1) continue;
      const xa = this.frameToX(Math.max(s, f0));
      const xb = this.frameToX(Math.min(e, f1));
      const sel = st.selectedPhone === k;
      ctx.fillStyle = sel ? '#2563eb' : '#2b3346';
      ctx.fillRect(xa, y0 + 3, Math.max(2, xb - xa - 1), h - 6);
      ctx.fillStyle = '#e6ebf5';
      ctx.fillText(st.model.phones[k], xa + 3, y0 + 20);
    }
  }

  _drawOverlay(st) {
    const ctx = this.ctx;
    // 选区帧竖线
    if (st.selectedFrame >= 0) {
      const x = this.frameToX(st.selectedFrame);
      ctx.strokeStyle = '#f472b6';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, this.canvas.height / this.dpr);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // 播放头
    if (st.playFrame >= 0) {
      const x = this.frameToX(st.playFrame);
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, this.canvas.height / this.dpr);
      ctx.stroke();
    }
    // 悬停信息
    if (this._hover && st.model) {
      const { x, y, frame } = this._hover;
      if (frame >= 0 && frame < st.T) {
        const k = Math.min(this.phones - 1, Math.floor(y / ROW_H));
        const v = st.costAt(frame, st.model.phoneLab[k]);
        const txt = `帧 ${frame} (${(frame * FRAME_SECONDS).toFixed(2)}s) 音素${k} ${st.model.phones[k]} 代价=${v < 0 ? '缺键·不可走' : v}`;
        ctx.font = '12px ui-monospace, monospace';
        const w = ctx.measureText(txt).width + 12;
        let tx = x + 12;
        if (tx + w > this.width) tx = x - w - 6;
        ctx.fillStyle = 'rgba(15,18,25,0.92)';
        ctx.fillRect(tx, y + 12, w, 20);
        ctx.fillStyle = '#e6ebf5';
        ctx.fillText(txt, tx + 6, y + 26);
      }
    }
  }
}
