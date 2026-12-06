/*!
 * charts.js — 纯 Canvas 图表（无第三方库）。
 * 暴露 window.MBACharts：colors() / SpectrumView / SubbandView / TimelineView。
 * 所有颜色在每次渲染时从 CSS 自定义属性读取，明暗主题切换后重绘即可。
 */
'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MBACharts = factory();
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {

  function colors() {
    const cs = getComputedStyle(document.documentElement);
    const get = (name) => cs.getPropertyValue(name).trim();
    return {
      page: get('--page'), surface1: get('--surface-1'), surface2: get('--surface-2'), surface3: get('--surface-3'),
      textPrimary: get('--text-primary'), textSecondary: get('--text-secondary'), textTertiary: get('--text-tertiary'),
      grid: get('--grid'), axis: get('--axis'), border: get('--border'),
      cP: get('--c-p'), cLTg: get('--c-ltg'), cLTq: get('--c-ltq'),
      cTonal: get('--c-tonal'), cNonTonal: get('--c-nontonal'), cAlloc: get('--c-alloc'),
      cGood: get('--c-good'), cCritical: get('--c-critical'), cMuted: get('--c-muted-marker'),
      isDark: document.documentElement.getAttribute('data-theme') === 'dark',
    };
  }

  function hexA(hex, a) {
    let h = (hex || '#000000').replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${a})`;
  }

  /** DPR 感知的画布尺寸适配，返回 {ctx,w,h}（CSS 像素）。 */
  function fit(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(80, Math.round(rect.width));
    const h = Math.max(60, Math.round(rect.height));
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function niceLine(ctx, x1, y1, x2, y2) {
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  }

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function haloText(ctx, text, x, y, color, font, align) {
    ctx.font = font; ctx.textAlign = align || 'left'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 3; ctx.strokeStyle = colors().surface1; ctx.lineJoin = 'round';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color; ctx.fillText(text, x, y);
  }

  /** 按档位序号 0..7 的蓝色阶（明/暗各自单调）。 */
  function bitsRamp(c) {
    return c.isDark
      ? ['#2b3344', '#1757ac', '#0f4a96', '#1b64be', '#2370cd', '#257de0', '#338ced', '#519ced']
      : ['#d8dee9', '#9dc8f7', '#84b9f3', '#6aabf1', '#519ced', '#338ced', '#257de0', '#1b64be'];
  }

  /* ============================================================ 频谱图 */

  class SpectrumView {
    constructor(canvas, tooltip, opts) {
      this.canvas = canvas; this.tip = tooltip; this.opts = opts || {};
      this.model = null; this.hoverK = null; this.geom = null;
      this._onMove = (e) => this.handleMove(e);
      this._onLeave = () => { this.hoverK = null; this.tip.hidden = true; if (this.model) this.render(this.model); };
      this._onClick = (e) => this.handleClick(e);
      canvas.addEventListener('mousemove', this._onMove);
      canvas.addEventListener('mouseleave', this._onLeave);
      canvas.addEventListener('click', this._onClick);
      if (typeof ResizeObserver !== 'undefined') {
        this.ro = new ResizeObserver(() => { if (this.model) this.render(this.model); });
        this.ro.observe(canvas);
      }
    }

    eventPos(e) {
      const r = this.canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    render(model) {
      this.model = model;
      const c = colors();
      const { ctx, w, h } = fit(this.canvas);
      const f = model.frame, params = model.params;
      const P = f.P, LTg = f.LTg, ltq = params.ltq, bark = params.bark;
      const sr = model.sampleRate || 48000, nfft = params.fft_size || 512;
      const xscale = model.xscale || 'bark';
      const show = model.show || {};
      const padL = 52, padR = 16, padT = 14, padB = 34;
      const plotW = w - padL - padR, plotH = h - padT - padB;
      const yMin = -20, yMax = 95;
      const yFor = (db) => padT + (yMax - Math.max(yMin, Math.min(yMax, db))) / (yMax - yMin) * plotH;

      const barkMax = 25;
      const hzMax = sr / 2; // 24000
      const xForK = (k) => {
        if (xscale === 'hz') return padL + (k * sr / nfft) / hzMax * plotW;
        return padL + bark[k] / barkMax * plotW;
      };
      const kFromX = (px) => {
        const frac = (px - padL) / plotW;
        if (xscale === 'hz') return Math.round(frac * hzMax * nfft / sr);
        // bark 反查：线性扫描最近 k（bark 表单调）
        const bTarget = frac * barkMax;
        let best = 1, bd = Infinity;
        for (let k = 1; k <= 255; k++) { const d = Math.abs(bark[k] - bTarget); if (d < bd) { bd = d; best = k; } }
        return best;
      };

      this.geom = { padL, padR, padT, padB, plotW, plotH, w, h, xForK, yFor, markers: [] };

      // 背景
      ctx.fillStyle = c.surface1; ctx.fillRect(0, 0, w, h);

      // 横向网格 + y 刻度（dB）
      ctx.font = '10.5px ' + getFont();
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      for (let db = -20; db <= 90; db += 10) {
        const y = yFor(db);
        ctx.strokeStyle = db === 0 ? c.axis : c.grid;
        ctx.lineWidth = db === 0 ? 1.1 : 1;
        niceLine(ctx, padL, y, w - padR, y);
        ctx.fillStyle = c.textTertiary;
        ctx.fillText(String(db), padL - 8, y);
      }
      ctx.save();
      ctx.translate(14, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = c.textTertiary; ctx.font = '10.5px ' + getFont();
      ctx.textAlign = 'center'; ctx.fillText('dB（谱值 / 阈值）', 0, 0);
      ctx.restore();

      // 纵向 x 刻度
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      if (xscale === 'bark') {
        for (let b = 0; b <= 24; b += 2) {
          const x = padL + (b / barkMax) * plotW; // 刻度按 Bark 数值精确落位
          ctx.strokeStyle = c.grid; ctx.lineWidth = 1;
          niceLine(ctx, x, padT, x, padT + plotH);
          ctx.fillStyle = c.textTertiary; ctx.font = '10.5px ' + getFont();
          ctx.fillText(String(b), x, padT + plotH + 8);
        }
        ctx.fillStyle = c.textSecondary; ctx.font = '600 11px ' + getFont();
        ctx.fillText('Bark', padL + plotW / 2, h - 12);
        // 临界带边界 + 带号
        const bands = params.critical_bands;
        ctx.font = '9px ' + getFont();
        for (let bi = 0; bi < bands.length; bi++) {
          const lo = bands[bi][0], hi = bands[bi][1];
          const xb = xForK(lo);
          ctx.strokeStyle = hexA(c.axis, 0.5); ctx.lineWidth = 1;
          niceLine(ctx, xb, padT, xb, padT + plotH);
          const xc = xForK(Math.floor((lo + hi) / 2));
          ctx.fillStyle = hexA(c.textTertiary, 0.75);
          ctx.textBaseline = 'top';
          ctx.fillText(String(bi + 1), xc, padT + 3);
        }
      } else {
        for (let hz = 0; hz <= 24000; hz += 2000) {
          const x = padL + hz / hzMax * plotW;
          ctx.strokeStyle = c.grid; ctx.lineWidth = 1;
          niceLine(ctx, x, padT, x, padT + plotH);
          ctx.fillStyle = c.textTertiary; ctx.font = '10.5px ' + getFont();
          const label = hz === 0 ? '0' : (hz / 1000) + 'k';
          ctx.fillText(label, x, padT + plotH + 8);
        }
        ctx.fillStyle = c.textSecondary; ctx.font = '600 11px ' + getFont();
        ctx.fillText('频率 (Hz)', padL + plotW / 2, h - 12);
      }

      ctx.save();
      ctx.beginPath(); ctx.rect(padL, padT - 2, plotW, plotH + 4); ctx.clip();

      // 音调峰消耗三线区间（所有检测到的音调峰，含后续被淘汰者）
      for (const tc of f.rawCandidates) {
        if (tc.type !== 'tonal') continue;
        const x0 = xForK(tc.index - 1), x1 = xForK(tc.index + 1);
        ctx.fillStyle = hexA(c.cTonal, 0.06);
        ctx.fillRect(Math.min(x0, x1), padT, Math.abs(x1 - x0) || 2, plotH);
        for (const k of tc.consumedLines || [tc.index - 1, tc.index, tc.index + 1]) {
          const x = xForK(k), y = yFor(P[k]);
          ctx.beginPath(); ctx.arc(x, y, 2.8, 0, Math.PI * 2);
          ctx.fillStyle = c.cTonal; ctx.fill();
          ctx.lineWidth = 1.4; ctx.strokeStyle = c.surface1; ctx.stroke();
        }
      }

      // LTQ 听阈（灰虚线）
      if (show.LTQ !== false) {
        ctx.setLineDash([5, 4]); ctx.strokeStyle = c.cLTq; ctx.lineWidth = 1.4;
        ctx.beginPath();
        for (let k = 1; k <= 255; k++) { const x = xForK(k), y = yFor(ltq[k]); k === 1 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
        ctx.stroke(); ctx.setLineDash([]);
      }

      // P 功率谱 + 浅色填充
      if (show.P !== false) {
        const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
        grad.addColorStop(0, hexA(c.cP, 0.22));
        grad.addColorStop(1, hexA(c.cP, 0.01));
        ctx.beginPath();
        ctx.moveTo(xForK(1), yFor(P[1]));
        for (let k = 2; k <= 255; k++) ctx.lineTo(xForK(k), yFor(P[k]));
        ctx.lineTo(xForK(255), padT + plotH); ctx.lineTo(xForK(1), padT + plotH);
        ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
        ctx.beginPath();
        for (let k = 1; k <= 255; k++) { const x = xForK(k), y = yFor(P[k]); k === 1 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
        ctx.strokeStyle = c.cP; ctx.lineWidth = 1.7; ctx.lineJoin = 'round'; ctx.stroke();
      }

      // LTg 全局阈值
      if (show.LTg !== false) {
        ctx.beginPath();
        for (let k = 1; k <= 255; k++) { const x = xForK(k), y = yFor(LTg[k]); k === 1 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
        ctx.strokeStyle = c.cLTg; ctx.lineWidth = 2.1; ctx.lineJoin = 'round'; ctx.stroke();
      }

      // 源标记（先画形状，收集标签，再做贪心避让，避免密集区文字叠压）
      const labelReq = [];
      const drawMarker = (src, removed) => {
        const x = xForK(src.index), y = yFor(src.spl);
        const color = src.type === 'tonal' ? c.cTonal : c.cNonTonal;
        this.geom.markers.push({ x, y, id: src.id, type: src.type, index: src.index, spl: src.spl, removed, r: src.type === 'tonal' ? 9 : 5.5 });
        if (removed) {
          ctx.beginPath();
          if (src.type === 'tonal') { trianglePath(ctx, x, y, 5); } else { ctx.arc(x, y, 4.2, 0, Math.PI * 2); }
          ctx.strokeStyle = c.cMuted; ctx.lineWidth = 1.6; ctx.stroke();
          return;
        }
        if (src.type === 'tonal') {
          trianglePath(ctx, x, y, 9); ctx.fillStyle = color; ctx.fill();
          ctx.lineWidth = 2; ctx.strokeStyle = c.surface1; ctx.stroke();
        } else {
          ctx.beginPath(); ctx.arc(x, y, 5.2, 0, Math.PI * 2);
          ctx.fillStyle = color; ctx.fill();
          ctx.lineWidth = 2; ctx.strokeStyle = c.surface1; ctx.stroke();
        }
        if (model.highlightSource === src.id) {
          ctx.beginPath(); ctx.arc(x, y, 11, 0, Math.PI * 2);
          ctx.strokeStyle = c.textPrimary; ctx.lineWidth = 1.6; ctx.stroke();
        }
        // 直接标签请求：音调优先，其次按 spl 降序（重要源先占位）
        labelReq.push({
          text: (src.type === 'tonal' ? 'T' : 'N') + src.index,
          x, y: src.type === 'tonal' ? y - 13 : y - 11,
          priority: src.type === 'tonal' ? 0 : 1, spl: src.spl,
        });
      };

      for (const src of f.candidates) {
        if (src.status === 'active') drawMarker(src, false);
        else if (show.removed) drawMarker(src, true);
      }

      // 标签贪心避让（盒模型相交则跳过该标签；数值仍可在 tooltip/表格查看）
      labelReq.sort((a, b) => (a.priority - b.priority) || (b.spl - a.spl));
      ctx.font = '700 10.5px ' + getFont();
      const placed = [];
      for (const L of labelReq) {
        const tw = ctx.measureText(L.text).width;
        const box = { x0: L.x - tw / 2 - 3, x1: L.x + tw / 2 + 3, y0: L.y - 7, y1: L.y + 7 };
        if (box.x0 < padL || box.x1 > w - padR) continue;
        const clash = placed.some((p) => !(box.x1 < p.x0 || box.x0 > p.x1 || box.y1 < p.y0 || box.y0 > p.y1));
        if (clash) continue;
        placed.push(box);
        haloText(ctx, L.text, L.x, L.y, c.textPrimary, '700 10.5px ' + getFont(), 'center');
      }

      // 十字线
      if (this.hoverK != null) {
        const k = this.hoverK, x = xForK(k);
        ctx.setLineDash([4, 4]); ctx.strokeStyle = hexA(c.textSecondary, .8); ctx.lineWidth = 1;
        niceLine(ctx, x, padT, x, padT + plotH); ctx.setLineDash([]);
        for (const [val, col] of [[P[k], c.cP], [LTg[k], c.cLTg]]) {
          ctx.beginPath(); ctx.arc(x, yFor(val), 3.6, 0, Math.PI * 2);
          ctx.fillStyle = col; ctx.fill(); ctx.lineWidth = 1.6; ctx.strokeStyle = c.surface1; ctx.stroke();
        }
      }
      ctx.restore();

      // 边框
      ctx.strokeStyle = c.border; ctx.lineWidth = 1;
      ctx.strokeRect(padL, padT, plotW, plotH);
    }

    handleMove(e) {
      if (!this.model || !this.geom) return;
      const pos = this.eventPos(e);
      const g = this.geom;
      if (pos.x < g.padL || pos.x > g.w - g.padR || pos.y < g.padT || pos.y > g.padT + g.plotH) {
        this.hoverK = null; this.tip.hidden = true; this.render(this.model); return;
      }
      const k = inverseK(this.model, pos.x, g);
      this.hoverK = k;
      this.render(this.model);
      this.showTip(e, k);
    }

    showTip(e, k) {
      const m = this.model, f = m.frame, p = m.params, c = colors();
      const pos = this.eventPos(e);
      const sr = m.sampleRate || 48000, nfft = p.fft_size || 512;
      const fHz = k * sr / nfft;
      const fmtHz = fHz >= 1000 ? (fHz / 1000).toFixed(2) + ' kHz' : fHz.toFixed(1) + ' Hz';
      let html = `<div class="tt-title">谱线 k=${k} · ${fmtHz}</div>
        <table>
          <tr><td>Bark</td><td class="v">${p.bark[k].toFixed(3)}</td></tr>
          <tr><td>功率 P</td><td class="v">${f.P[k].toFixed(2)} dB</td></tr>
          <tr><td>全局 LTg</td><td class="v">${f.LTg[k].toFixed(2)} dB</td></tr>
          <tr><td>听阈 LTQ</td><td class="v">${p.ltq[k].toFixed(2)} dB</td></tr>
        </table>`;
      // 邻近标记源
      let near = null, nd = 13;
      for (const mk of this.geom.markers) {
        const d = Math.hypot(mk.x - pos.x, mk.y - pos.y);
        if (d < nd) { nd = d; near = mk; }
      }
      if (near) {
        const cand = f.candidates.find((q) => q.id === near.id);
        const typeLabel = near.type === 'tonal' ? '音调源' : '非音调源';
        let statusTxt = '活跃，参与 LTg 合成';
        if (cand) {
          if (cand.status === 'below_ltq') statusTxt = `低于听阈剔除（spl ${cand.spl.toFixed(1)} < LTQ ${p.ltq[cand.index].toFixed(1)}）`;
          else if (cand.status === 'disabled') statusTxt = '手动禁用';
          else if (cand.status === 'eliminated') statusTxt = `0.5 Bark 邻近淘汰 ← ${cand.eliminatedBy}`;
        }
        html += `<div class="tt-src"><strong>${typeLabel} ${near.type === 'tonal' ? 'T' : 'N'}@${near.index}</strong><br>
          spl=${near.spl.toFixed(2)} dB<br><span style="color:${c.textSecondary}">${statusTxt}</span></div>`;
      }
      this.tip.innerHTML = html;
      this.tip.hidden = false;
      const wrap = this.tip.parentElement.getBoundingClientRect();
      const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
      let left = pos.x + 16, top = pos.y + 16;
      if (left + tw > wrap.width - 8) left = pos.x - tw - 12;
      if (top + th > wrap.height - 8) top = pos.y - th - 12;
      this.tip.style.left = Math.max(4, left) + 'px';
      this.tip.style.top = Math.max(4, top) + 'px';
    }

    handleClick(e) {
      if (!this.geom) return;
      const pos = this.eventPos(e);
      let hit = null, nd = 14;
      for (const mk of this.geom.markers) {
        const d = Math.hypot(mk.x - pos.x, mk.y - pos.y);
        if (d < nd) { nd = d; hit = mk; }
      }
      if (hit && this.opts.onMarkerClick) this.opts.onMarkerClick(hit.id);
    }
  }

  function inverseK(model, px, g) {
    const frac = (px - g.padL) / g.plotW;
    const p = model.params, sr = model.sampleRate || 48000, nfft = p.fft_size || 512;
    if (model.xscale === 'hz') return Math.max(1, Math.min(255, Math.round(frac * (sr / 2) * nfft / sr)));
    const bTarget = Math.max(0, Math.min(25, frac * 25));
    let best = 1, bd = Infinity;
    for (let k = 1; k <= 255; k++) { const d = Math.abs(p.bark[k] - bTarget); if (d < bd) { bd = d; best = k; } }
    return best;
  }

  function trianglePath(ctx, x, y, r) {
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.lineTo(x + r * 0.92, y + r * 0.72);
    ctx.lineTo(x - r * 0.92, y + r * 0.72);
    ctx.closePath();
  }

  function getFont() {
    return 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
  }

  /* ============================================================ 子带图（SMR + bits） */

  class SubbandView {
    constructor(smrCanvas, smrTip, bitsCanvas, bitsTip, opts) {
      this.smrCanvas = smrCanvas; this.smrTip = smrTip;
      this.bitsCanvas = bitsCanvas; this.bitsTip = bitsTip;
      this.opts = opts || {}; this.model = null; this.hoverSb = -1;
      this.smrGeom = null; this.bitsGeom = null;
      smrCanvas.addEventListener('mousemove', (e) => this.move(e, 'smr'));
      smrCanvas.addEventListener('mouseleave', () => { this.hoverSb = -1; this.smrTip.hidden = true; if (this.model) this.render(this.model); });
      smrCanvas.addEventListener('click', (e) => this.click(e, 'smr'));
      bitsCanvas.addEventListener('mousemove', (e) => this.move(e, 'bits'));
      bitsCanvas.addEventListener('mouseleave', () => { this.hoverSb = -1; this.bitsTip.hidden = true; if (this.model) this.render(this.model); });
      bitsCanvas.addEventListener('click', (e) => this.click(e, 'bits'));
      const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { if (this.model) this.render(this.model); }) : null;
      if (ro) { ro.observe(smrCanvas); ro.observe(bitsCanvas); }
    }

    eventPos(canvas, e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

    render(model) {
      this.model = model;
      this.renderSmr(model);
      this.renderBits(model);
    }

    sbLayout(w, padL, padR, n = 32) {
      const slot = (w - padL - padR) / n;
      return { slot, xc: (sb) => padL + (sb + 0.5) * slot, barW: Math.max(4, Math.min(20, slot * 0.62)) };
    }

    renderSmr(model) {
      const c = colors();
      const { ctx, w, h } = fit(this.smrCanvas);
      const f = model.frame, params = model.params;
      const ranges = model.ranges || params.subbands || defaultRanges();
      const padL = 46, padR = 14, padT = 14, padB = 26;
      const plotW = w - padL - padR, plotH = h - padT - padB;
      const yMin = -70, yMax = 55;
      const yFor = (db) => padT + (yMax - Math.max(yMin, Math.min(yMax, db))) / (yMax - yMin) * plotH;
      const L = this.sbLayout(w, padL, padR);
      this.smrGeom = { padL, padR, padT, padB, plotW, plotH, w, h, ...L, yFor };

      ctx.fillStyle = c.surface1; ctx.fillRect(0, 0, w, h);
      ctx.font = '10.5px ' + getFont(); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      for (let db = -60; db <= 50; db += 20) {
        const y = yFor(db);
        ctx.strokeStyle = db === 0 ? c.axis : c.grid; ctx.lineWidth = db === 0 ? 1.2 : 1;
        niceLine(ctx, padL, y, w - padR, y);
        ctx.fillStyle = c.textTertiary; ctx.fillText(String(db), padL - 7, y);
      }
      ctx.save(); ctx.translate(13, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = c.textTertiary; ctx.font = '10.5px ' + getFont(); ctx.textAlign = 'center';
      ctx.fillText('dB（SMR / 档位 SNR）', 0, 0); ctx.restore();

      // 悬停/选中列底纹
      const activeSb = this.hoverSb >= 0 ? this.hoverSb : (model.highlightSb != null ? model.highlightSb : -1);
      if (activeSb >= 0) {
        const x0 = padL + activeSb * L.slot;
        ctx.fillStyle = hexA(c.cP, 0.08);
        ctx.fillRect(x0, padT, L.slot, plotH);
      }

      const table = model.table;
      // SMR 柱
      for (let sb = 0; sb < 32; sb++) {
        const xc = L.xc(sb), bw = L.barW;
        const y0 = yFor(0), yv = yFor(f.smr[sb]);
        ctx.fillStyle = hexA(c.cP, f.smr[sb] < 0 ? 0.55 : 0.88);
        const top = Math.min(y0, yv), bh = Math.max(1.5, Math.abs(yv - y0));
        roundRect(ctx, xc - bw / 2, top, bw, bh, 3); ctx.fill();
      }
      // MNR 连线 + 档位 SNR 点线
      ctx.beginPath();
      for (let sb = 0; sb < 32; sb++) {
        const xc = L.xc(sb), ys = yFor(f.smr[sb]), ya = yFor(table[f.allocLevel[sb]].snr_db);
        const mnr = f.mnr[sb];
        ctx.strokeStyle = mnr >= 0 ? hexA(c.cGood, .75) : hexA(c.cCritical, .85);
        ctx.lineWidth = 2;
        niceLine(ctx, xc, ys, xc, ya);
      }
      ctx.beginPath();
      for (let sb = 0; sb < 32; sb++) {
        const xc = L.xc(sb), y = yFor(table[f.allocLevel[sb]].snr_db);
        sb === 0 ? ctx.moveTo(xc, y) : ctx.lineTo(xc, y);
      }
      ctx.strokeStyle = c.cAlloc; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();
      for (let sb = 0; sb < 32; sb++) {
        const xc = L.xc(sb), y = yFor(table[f.allocLevel[sb]].snr_db);
        ctx.beginPath(); ctx.arc(xc, y, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = c.cAlloc; ctx.fill();
        ctx.lineWidth = 1.6; ctx.strokeStyle = c.surface1; ctx.stroke();
      }

      // x 子带号
      ctx.font = '9.5px ' + getFont(); ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      for (let sb = 0; sb < 32; sb++) {
        ctx.fillStyle = activeSb === sb ? c.textPrimary : c.textTertiary;
        ctx.fillText(String(sb), L.xc(sb), padT + plotH + 7);
      }
      ctx.strokeStyle = c.border; ctx.strokeRect(padL, padT, plotW, plotH);
    }

    renderBits(model) {
      const c = colors();
      const { ctx, w, h } = fit(this.bitsCanvas);
      const f = model.frame, table = model.table;
      const padL = 46, padR = 14, padT = 12, padB = 22;
      const plotW = w - padL - padR, plotH = h - padT - padB;
      const yFor = (b) => padT + (8 - b) / 8 * plotH;
      const L = this.sbLayout(w, padL, padR);
      this.bitsGeom = { padL, padR, padT, padB, plotW, plotH, w, h, ...L, yFor };
      const ramp = bitsRamp(c);

      ctx.fillStyle = c.surface1; ctx.fillRect(0, 0, w, h);
      ctx.font = '10.5px ' + getFont(); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      for (let b = 0; b <= 8; b += 2) {
        const y = yFor(b);
        ctx.strokeStyle = c.grid; ctx.lineWidth = 1; niceLine(ctx, padL, y, w - padR, y);
        ctx.fillStyle = c.textTertiary; ctx.fillText(String(b), padL - 7, y);
      }
      const activeSb = this.hoverSb >= 0 ? this.hoverSb : (model.highlightSb != null ? model.highlightSb : -1);
      if (activeSb >= 0) { ctx.fillStyle = hexA(c.cP, 0.08); ctx.fillRect(padL + activeSb * L.slot, padT, L.slot, plotH); }

      for (let sb = 0; sb < 32; sb++) {
        const lvl = f.allocLevel[sb], bits = table[lvl].bits_per_sample;
        const xc = L.xc(sb), bw = L.barW + 2;
        const y = yFor(bits);
        if (bits > 0) {
          roundRect(ctx, xc - bw / 2, y, bw, padT + plotH - y, 3);
          ctx.fillStyle = ramp[lvl] || c.cP; ctx.fill();
          ctx.fillStyle = c.textSecondary; ctx.font = '9px ' + getFont(); ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
          ctx.fillText(String(bits), xc, y - 2);
        } else {
          ctx.fillStyle = c.textTertiary; ctx.font = '9px ' + getFont(); ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
          ctx.fillText('0', xc, yFor(0) - 2);
        }
      }
      ctx.font = '10.5px ' + getFont(); ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillStyle = c.textTertiary;
      ctx.fillText('子带 sb（0–31）', padL + plotW / 2, h - 15);
      ctx.strokeStyle = c.border; ctx.strokeRect(padL, padT, plotW, plotH);
    }

    sbFromEvent(canvas, e, geom) {
      const pos = this.eventPos(canvas, e);
      if (pos.x < geom.padL || pos.x > geom.w - geom.padR) return -1;
      const sb = Math.floor((pos.x - geom.padL) / geom.slot);
      return Math.max(0, Math.min(31, sb));
    }

    move(e, which) {
      if (!this.model) return;
      const canvas = which === 'smr' ? this.smrCanvas : this.bitsCanvas;
      const tip = which === 'smr' ? this.smrTip : this.bitsTip;
      const geom = which === 'smr' ? this.smrGeom : this.bitsGeom;
      const sb = this.sbFromEvent(canvas, e, geom);
      if (sb < 0) { this.hoverSb = -1; tip.hidden = true; this.render(this.model); return; }
      this.hoverSb = sb;
      this.render(this.model);
      this.showTip(e, sb, tip, canvas);
    }

    showTip(e, sb, tip, canvas) {
      const m = this.model, f = m.frame, p = m.params, table = m.table;
      const ranges = m.ranges || defaultRanges();
      const [lo, hi] = ranges[sb];
      const lvl = f.allocLevel[sb], t = table[lvl];
      const mnr = f.mnr[sb];
      const spf = p.samples_per_subband_frame, header = p.header_bits;
      const nextCost = lvl < table.length - 1
        ? (table[lvl + 1].bits_per_sample - t.bits_per_sample) * spf + (t.bits_per_sample === 0 ? header : 0)
        : null;
      const fHzLo = lo * 48000 / 512, fHzHi = hi * 48000 / 512;
      const fmt = (hz) => hz >= 1000 ? (hz / 1000).toFixed(2) + 'k' : hz.toFixed(0);
      const cls = mnr >= 0 ? 'mnr-good' : 'mnr-bad';
      tip.innerHTML = `<div class="tt-title">子带 sb=${sb}（k ${lo}–${hi}，${fmt(fHzLo)}–${fmt(fHzHi)} Hz）</div>
        <table>
          <tr><td>SMR</td><td class="v">${f.smr[sb].toFixed(2)} dB</td></tr>
          <tr><td>分配档位</td><td class="v">idx ${lvl} · ${t.bits_per_sample} bit · SNR ${t.snr_db} dB</td></tr>
          <tr><td>MNR</td><td class="v ${cls}">${mnr.toFixed(2)} dB ${mnr >= 0 ? '✓ 覆盖' : '⚠ 不足'}</td></tr>
          <tr><td>下一档 cost</td><td class="v">${nextCost == null ? '已达最高档' : nextCost + ' bit'}</td></tr>
        </table>`;
      tip.hidden = false;
      const r = canvas.getBoundingClientRect();
      const pos = { x: e.clientX - r.left, y: e.clientY - r.top };
      const wrap = tip.parentElement.getBoundingClientRect();
      const tw = tip.offsetWidth, th = tip.offsetHeight;
      let left = pos.x + 16, top = pos.y + 14;
      if (left + tw > wrap.width - 8) left = pos.x - tw - 12;
      if (top + th > wrap.height - 8) top = pos.y - th - 12;
      tip.style.left = Math.max(4, left) + 'px';
      tip.style.top = Math.max(4, top) + 'px';
    }

    click(e, which) {
      const canvas = which === 'smr' ? this.smrCanvas : this.bitsCanvas;
      const geom = which === 'smr' ? this.smrGeom : this.bitsGeom;
      const sb = this.sbFromEvent(canvas, e, geom);
      if (sb >= 0 && this.opts.onSbClick) this.opts.onSbClick(sb);
    }
  }

  function defaultRanges() {
    const r = [];
    for (let sb = 0; sb < 31; sb++) r.push([sb * 8 + 1, sb * 8 + 8]);
    r.push([249, 255]);
    return r;
  }

  /* ============================================================ 整轨时间轴 */

  class TimelineView {
    constructor(canvas, opts) {
      this.canvas = canvas; this.opts = opts || {}; this.model = null; this.dragging = false;
      canvas.addEventListener('pointerdown', (e) => { this.dragging = true; canvas.setPointerCapture(e.pointerId); this.seek(e); });
      canvas.addEventListener('pointermove', (e) => { if (this.dragging) this.seek(e); });
      canvas.addEventListener('pointerup', () => { this.dragging = false; });
      canvas.addEventListener('pointercancel', () => { this.dragging = false; });
      if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { if (this.model) this.render(this.model); }).observe(canvas);
    }
    seek(e) {
      if (!this.model) return;
      const r = this.canvas.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      const fi = Math.min(this.model.track.frameCount - 1, Math.floor(frac * this.model.track.frameCount));
      if (this.opts.onSeek) this.opts.onSeek(fi);
    }
    render(model) {
      this.model = model;
      const c = colors();
      const { ctx, w, h } = fit(this.canvas);
      const track = model.track, fc = track.frameCount;
      ctx.fillStyle = c.surface2; ctx.fillRect(0, 0, w, h);
      const budget = track.budget || 1;
      const bw = Math.max(1, w / fc);
      for (let i = 0; i < fc; i++) {
        const used = track.frames[i].bitsUsed;
        const bh = Math.max(1, (used / budget) * (h - 14));
        const x = i * bw;
        ctx.fillStyle = i === model.selected ? c.cLTg : hexA(c.cP, .72);
        ctx.fillRect(x, h - 6 - bh, Math.max(1, bw - (fc > 400 ? 0.4 : 1)), bh);
      }
      // 预算线（满高参考）
      ctx.strokeStyle = hexA(c.textTertiary, .5); ctx.setLineDash([3, 4]); ctx.lineWidth = 1;
      niceLine(ctx, 0, h - 6 - (h - 14), w, h - 6 - (h - 14));
      ctx.setLineDash([]);
      // 播放头
      const px = (model.selected + 0.5) / fc * w;
      ctx.strokeStyle = c.cLTg; ctx.lineWidth = 2;
      niceLine(ctx, px, 2, px, h - 2);
      ctx.beginPath(); ctx.moveTo(px - 5, 2); ctx.lineTo(px + 5, 2); ctx.lineTo(px, 8); ctx.closePath();
      ctx.fillStyle = c.cLTg; ctx.fill();
      ctx.strokeStyle = c.border; ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
    }
  }

  return { colors, hexA, bitsRamp, SpectrumView, SubbandView, TimelineView, defaultRanges };
});
