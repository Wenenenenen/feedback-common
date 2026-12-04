/*!
 * app.js — 涨潮预演页面：Canvas 渲染 / 交互 / 控件 / 导入导出
 * 依赖 js/tide-core.js 提供的 window.TideCore（纯逻辑）。
 */
(function () {
  'use strict';
  const Core = window.TideCore;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const monoFont = (px, weight) => `${weight || 600} ${px}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

  /* ---------------- 色带（顺序色：明度单调的单色系） ---------------- */
  const RAMPS = {
    // 格底高程：暖土色系，浅(低) -> 深(高)
    earth: [[0.0, [243, 236, 217]], [0.25, [227, 211, 172]], [0.5, [196, 168, 119]], [0.75, [150, 120, 74]], [1.0, [94, 74, 44]]],
    // 进水标高：蓝色系，浅(低 E) -> 深(高 E)
    inflow: [[0.0, [242, 248, 253]], [0.2, [211, 232, 245]], [0.45, [156, 201, 228]], [0.7, [79, 147, 196]], [0.85, [31, 99, 153]], [1.0, [10, 53, 88]]],
    // 水深：浅水浅蓝 -> 深水深蓝
    water: [[0.0, [217, 240, 251]], [0.35, [165, 220, 242]], [0.7, [95, 179, 221]], [1.0, [10, 61, 107]]],
  };
  function rampColor(stops, t) {
    t = clamp(t, 0, 1);
    for (let i = 0; i < stops.length - 1; i++) {
      const [t0, c0] = stops[i], [t1, c1] = stops[i + 1];
      if (t <= t1 || i === stops.length - 2) {
        const k = t1 === t0 ? 0 : (t - t0) / (t1 - t0);
        return [
          Math.round(c0[0] + (c1[0] - c0[0]) * k),
          Math.round(c0[1] + (c1[1] - c0[1]) * k),
          Math.round(c0[2] + (c1[2] - c0[2]) * k),
        ];
      }
    }
    return stops[stops.length - 1][1].slice();
  }
  function rampCss(stops) {
    return 'linear-gradient(to right,' + stops.map(([t, c]) => `rgb(${c[0]},${c[1]},${c[2]}) ${Math.round(t * 100)}%`).join(',') + ')';
  }

  /* ---------------- 状态 ---------------- */
  const state = {
    map: null,
    inflow: null,
    flood: null,
    route: null,
    selected: null,            // {r,c}
    selectedBarrierKey: null,
    metric: 'flood',           // flood | inflow | height
    layers: { barriers: true, route: true, labels: true },
    view: { scale: 1, fit: 1, ox: 0, oy: 0 },
    cssW: 0, cssH: 0, dpr: 1,
    hover: null,              // {cell:{r,c}|null, barrierKey:number|null}
    rasterDirty: true,
    rafQueued: false,
    toastTimer: null,
    drag: null,
    barrierFilter: '',
  };

  /* ---------------- DOM ---------------- */
  const canvas = $('#map-canvas');
  const wrap = $('#map-wrap');
  const ctx = canvas.getContext('2d');
  const raster = document.createElement('canvas');
  const rasterCtx = raster.getContext('2d');
  const tooltip = $('#tooltip');
  const toastEl = $('#toast');
  const loadingEl = $('#map-loading');

  /* ---------------- 全局自动化 / 测试 API（尽早暴露） ---------------- */
  const api = {
    ready: false,
    version: 1,
    loadData(raw, name) { return loadData(raw, name || 'imported.json'); },
    async loadSample() {
      const res = await fetch('samples/tide-map.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return loadData(await res.json(), 'samples/tide-map.json');
    },
    setLevel(v) { applyLevel(v, 'api'); return state.map ? state.map.level : null; },
    setBarrierCrest(keyOrIndex, crest) { return applyBarrierCrest(keyOrIndex, crest); },
    selectCell(r, c, opts) { selectCell(r, c, opts || {}); },
    selectBarrier(key) { selectBarrier(Number(key)); },
    getState() {
      const m = state.map;
      return {
        ready: api.ready,
        source: m ? m.sourceName : null,
        width: m ? m.width : null, height: m ? m.height : null,
        level: m ? m.level : null,
        metric: state.metric,
        selected: state.selected ? { ...state.selected } : null,
        selectedBarrierKey: state.selectedBarrierKey,
        inflow: state.inflow ? Array.from(state.inflow) : null,
        floodedCount: state.flood ? state.flood.floodedCount : null,
        maxDepth: state.flood ? state.flood.maxDepth : null,
        route: state.route ? {
          reachable: state.route.reachable,
          steps: state.route.steps,
          requiredLevel: state.route.requiredLevel,
          origin: state.route.origin,
          cells: state.route.cells.map((c) => [c.row, c.col]),
          fromTarget: state.route.fromTarget,
        } : null,
        barrierCount: m ? m.barriers.length : 0,
        inletCount: m ? m.inletIds.length : 0,
        barriers: m ? m.barriers.map((b) => ({ key: b.key, r1: b.r1, c1: b.c1, r2: b.r2, c2: b.c2, crest: b.crest })) : null,
      };
    },
    cellClientCenter(r, c) {
      const p = cellCenterPx(r, c);
      const rect = canvas.getBoundingClientRect();
      return { x: rect.left + p.x, y: rect.top + p.y };
    },
    barrierClientMidpoint(key) {
      const b = state.map.barrierByKey.get(Number(key));
      if (!b) return null;
      const g = barrierGeom(b);
      const rect = canvas.getBoundingClientRect();
      return { x: rect.left + (g.x1 + g.x2) / 2, y: rect.top + (g.y1 + g.y2) / 2 };
    },
    exportInflowJSON() { exportInflow(); },
    exportRouteJSON() { exportRoute(); },
    exportPNG() { exportPNG(); },
    renderNow() { render(); },
  };
  window.TideApp = api;

  /* ---------------- 画布尺寸 / 视图变换 ---------------- */
  function resizeCanvas() {
    const rect = wrap.getBoundingClientRect();
    state.cssW = Math.max(1, rect.width);
    state.cssH = Math.max(1, rect.height);
    state.dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(state.cssW * state.dpr);
    canvas.height = Math.round(state.cssH * state.dpr);
    canvas.style.width = state.cssW + 'px';
    canvas.style.height = state.cssH + 'px';
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  }

  function fitView() {
    const m = state.map;
    if (!m) return;
    const pad = 26;
    const s = Math.min((state.cssW - pad * 2) / m.width, (state.cssH - pad * 2) / m.height);
    state.view.fit = s;
    state.view.scale = s;
    state.view.ox = (state.cssW - m.width * s) / 2;
    state.view.oy = (state.cssH - m.height * s) / 2;
  }

  function clampPan() {
    const m = state.map, v = state.view;
    if (!m) return;
    const mw = m.width * v.scale, mh = m.height * v.scale;
    const margin = 24;
    if (mw <= state.cssW) v.ox = (state.cssW - mw) / 2;
    else v.ox = clamp(v.ox, state.cssW - mw - margin, margin);
    if (mh <= state.cssH) v.oy = (state.cssH - mh) / 2;
    else v.oy = clamp(v.oy, state.cssH - mh - margin, margin);
  }

  function zoomAt(mx, my, factor) {
    const v = state.view;
    const old = v.scale;
    const ns = clamp(old * factor, v.fit, 64);
    if (ns === old) return;
    const k = ns / old;
    v.ox = mx - (mx - v.ox) * k;
    v.oy = my - (my - v.oy) * k;
    v.scale = ns;
    clampPan();
    requestRender();
  }

  function centerOn(r, c) {
    const v = state.view;
    v.ox = state.cssW / 2 - (c + 0.5) * v.scale;
    v.oy = state.cssH / 2 - (r + 0.5) * v.scale;
    clampPan();
    requestRender();
  }

  function cellCenterPx(r, c) {
    const v = state.view;
    return { x: v.ox + (c + 0.5) * v.scale, y: v.oy + (r + 0.5) * v.scale };
  }
  function screenToCell(mx, my) {
    const m = state.map, v = state.view;
    const c = Math.floor((mx - v.ox) / v.scale);
    const r = Math.floor((my - v.oy) / v.scale);
    if (r < 0 || r >= m.height || c < 0 || c >= m.width) return null;
    return { r, c };
  }

  /* ---------------- 堤坝几何 / 命中 ---------------- */
  function barrierGeom(b) {
    const s = state.view.scale;
    if (b.r1 === b.r2) {
      // 同 row：两格左右相邻，堤线是竖直公共边
      const r = b.r1, borderC = Math.max(b.c1, b.c2);
      const x = state.view.ox + borderC * s;
      return { x1: x, y1: state.view.oy + r * s, x2: x, y2: state.view.oy + (r + 1) * s };
    }
    // 同 col：上下相邻，堤线是水平公共边
    const c = b.c1, borderR = Math.max(b.r1, b.r2);
    const y = state.view.oy + borderR * s;
    return { x1: state.view.ox + c * s, y1: y, x2: state.view.ox + (c + 1) * s, y2: y };
  }
  function distToSeg(px, py, g) {
    const dx = g.x2 - g.x1, dy = g.y2 - g.y1;
    const len2 = dx * dx + dy * dy || 1;
    let t = ((px - g.x1) * dx + (py - g.y1) * dy) / len2;
    t = clamp(t, 0, 1);
    const qx = g.x1 + t * dx, qy = g.y1 + t * dy;
    return Math.hypot(px - qx, py - qy);
  }
  /** 在指针附近（按命中半径扩展的邻域）找最近的堤线 */
  function pickAt(mx, my) {
    const m = state.map;
    const cell = screenToCell(mx, my);
    let bestBarrier = null, bestDist = Infinity;
    const hit = clamp(state.view.scale * 0.7, 6, 14);
    const center = cell || { r: Math.floor((my - state.view.oy) / state.view.scale), c: Math.floor((mx - state.view.ox) / state.view.scale) };
    const rad = Math.ceil(hit / state.view.scale) + 1;
    const nb = [];
    for (let r = center.r - rad; r <= center.r + rad; r++) {
      for (let c = center.c - rad; c <= center.c + rad; c++) {
        if (r < 0 || r >= m.height || c < 0 || c >= m.width) continue;
        const id = Core.rcId(r, c, m.width);
        Core.neighborsOf(m, id, nb);
        for (let i = 0; i < nb.length; i++) {
          const v = nb[i];
          const key = Core.edgeKey(id, v, m.n);
          const b = m.barrierByKey.get(key);
          if (!b) continue;
          const d = distToSeg(mx, my, barrierGeom(b));
          if (d <= hit && d < bestDist) { bestDist = d; bestBarrier = b; }
        }
      }
    }
    return { cell, barrier: bestBarrier };
  }

  /* ---------------- 数据装载与重算 ---------------- */
  function loadData(raw, name) {
    const p = Core.parseMap(raw, name);
    if (!p.ok) {
      showToast('导入失败：' + p.errors.slice(0, 3).join('；'), 'error', 8000);
      return { ok: false, errors: p.errors };
    }
    state.map = p.map;
    state.selectedBarrierKey = null;
    state.hover = null;
    state.barrierFilter = '';
    state.origCrests = new Map(p.map.barriers.map((b) => [b.key, b.crest]));
    const m = state.map;
    recomputeAll();
    state.selected = m.inletIds.length
      ? (() => { const rc = Core.idRC(m.inletIds[0], m.width); return { r: rc.r, c: rc.c }; })()
      : null;
    state.route = state.selected ? Core.computeRoute(m, state.inflow, state.selected.r, state.selected.c) : null;
    state.rasterDirty = true;

    resizeCanvas();
    fitView();
    syncLevelControls();
    $('#source-label').textContent = `${m.sourceName} · ${m.width}×${m.height} · ${m.barriers.length} 条挡水边 · ${m.inletIds.length} 个海口`;
    $('#barrier-filter').value = '';
    renderBarrierList();
    updateAllPanels();
    updateLegend();
    loadingEl.hidden = true;
    tooltip.hidden = true;
    requestRender();
    return { ok: true, map: m };
  }

  function recomputeAll() {
    const m = state.map;
    state.inflow = Core.computeInflow(m);
    state.flood = Core.computeFlood(m, state.inflow);
    state.route = state.selected ? Core.computeRoute(m, state.inflow, state.selected.r, state.selected.c) : null;
    state.rasterDirty = true;
  }

  function applyLevel(v, source) {
    const m = state.map;
    if (!m) return null;
    const n = Number(v);
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      if (source === 'num') syncLevelControls();
      return m.level;
    }
    m.level = n;
    // 扩展滑块范围以容纳手动输入的水位
    const range = $('#level-range');
    if (n < Number(range.min)) { range.min = String(n); $('#level-min').textContent = String(n); }
    if (n > Number(range.max)) { range.max = String(n); $('#level-max').textContent = String(n); }
    range.value = String(n);
    $('#level-num').value = String(n);
    state.flood = Core.computeFlood(m, state.inflow);
    state.route = state.selected ? Core.computeRoute(m, state.inflow, state.selected.r, state.selected.c) : null;
    state.rasterDirty = true;
    updateStats();
    updateCellPanel();
    updateLegend();
    requestRender();
    return n;
  }

  function applyBarrierCrest(keyOrIndex, crest) {
    const m = state.map;
    if (!m) return false;
    const n = Number(crest);
    if (!Number.isInteger(n)) { showToast('挡水标高必须是整数', 'warn'); return false; }
    let b = null;
    if (typeof keyOrIndex === 'number' && m.barrierByKey.has(keyOrIndex)) b = m.barrierByKey.get(keyOrIndex);
    else if (typeof keyOrIndex === 'number' && keyOrIndex >= 0 && keyOrIndex < m.barriers.length) b = m.barriers[keyOrIndex];
    else {
      const k = Number(keyOrIndex);
      if (m.barrierByKey.has(k)) b = m.barrierByKey.get(k);
    }
    if (!b) return false;
    b.crest = n;
    m.edgeCrest.set(b.key, n);
    recomputeAll();
    syncCrestInputs(b.key, n);
    updateBarrierEditorState();
    updateStats();
    updateCellPanel();
    updateLegend();
    requestRender();
    return true;
  }

  function selectCell(r, c, opts) {
    const m = state.map;
    if (!m || r < 0 || r >= m.height || c < 0 || c >= m.width) return;
    state.selected = { r, c };
    state.selectedBarrierKey = null;
    state.route = Core.computeRoute(m, state.inflow, r, c);
    updateCellPanel();
    updateBarrierPanel();
    renderBarrierListKeepFilter();
    requestRender();
    if (opts && opts.center) centerOn(r, c);
  }

  function selectBarrier(key) {
    const m = state.map;
    const b = m && m.barrierByKey.get(Number(key));
    if (!b) return;
    state.selectedBarrierKey = b.key;
    updateBarrierPanel();
    renderBarrierListKeepFilter();
    requestRender();
  }

  /* ---------------- 光栅底图 ---------------- */
  function buildRaster() {
    const m = state.map;
    if (raster.width !== m.width || raster.height !== m.height) {
      raster.width = m.width; raster.height = m.height;
    }
    const img = rasterCtx.createImageData(m.width, m.height);
    const data = img.data;
    const hSpan = Math.max(1, m.maxH - m.minH);
    const eLo = state.flood.minInflow !== null ? state.flood.minInflow : m.minH;
    const eHi = state.flood.maxInflow !== null ? state.flood.maxInflow : m.maxH;
    const eSpan = Math.max(1, eHi - eLo);
    const depthMax = Math.max(1, state.flood.maxDepth);
    const metric = state.metric;
    for (let id = 0; id < m.n; id++) {
      let c;
      if (metric === 'height') {
        c = rampColor(RAMPS.earth, (m.heights[id] - m.minH) / hSpan);
      } else if (metric === 'inflow') {
        const e = state.inflow[id];
        c = Number.isFinite(e) ? rampColor(RAMPS.inflow, (e - eLo) / eSpan) : [201, 207, 214];
      } else if (state.flood.flooded[id]) {
        c = rampColor(RAMPS.water, state.flood.depth[id] / depthMax);
      } else {
        c = rampColor(RAMPS.earth, (m.heights[id] - m.minH) / hSpan);
      }
      const p = id * 4;
      data[p] = c[0]; data[p + 1] = c[1]; data[p + 2] = c[2]; data[p + 3] = 255;
    }
    rasterCtx.putImageData(img, 0, 0);
    state.rasterDirty = false;
  }

  /* ---------------- 主渲染 ---------------- */
  function requestRender() {
    if (state.rafQueued) return;
    state.rafQueued = true;
    requestAnimationFrame(() => { state.rafQueued = false; render(); });
  }

  function render() {
    const m = state.map;
    if (!m) return;
    if (state.rasterDirty) buildRaster();
    const { cssW, cssH, view: v } = state;
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = '#e7ecf1';
    ctx.fillRect(0, 0, cssW, cssH);

    // 格底光栅（最近邻放大，保持格子锐利）
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(raster, v.ox, v.oy, m.width * v.scale, m.height * v.scale);

    drawGrid();
    if (state.layers.barriers) drawBarriers();
    drawInlets();
    drawHoverCell();
    drawSelectedCell();
    if (state.layers.route && state.route && state.route.reachable) drawRoute();

    $('#zoom-label').textContent = Math.round((v.scale / v.fit) * 100) + '%';
  }

  function visibleRange() {
    const m = state.map, v = state.view;
    return {
      c0: clamp(Math.floor(-v.ox / v.scale), 0, m.width - 1),
      c1: clamp(Math.ceil((state.cssW - v.ox) / v.scale), 0, m.width - 1),
      r0: clamp(Math.floor(-v.oy / v.scale), 0, m.height - 1),
      r1: clamp(Math.ceil((state.cssH - v.oy) / v.scale), 0, m.height - 1),
    };
  }

  function drawGrid() {
    const s = state.view.scale;
    if (s < 8) return;
    const m = state.map, v = state.view, g = visibleRange();
    ctx.strokeStyle = 'rgba(16,35,51,0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = g.c0; c <= g.c1 + 1; c++) {
      const x = Math.round(v.ox + c * s) + 0.5;
      ctx.moveTo(x, v.oy + g.r0 * s);
      ctx.lineTo(x, v.oy + (g.r1 + 1) * s);
    }
    for (let r = g.r0; r <= g.r1 + 1; r++) {
      const y = Math.round(v.oy + r * s) + 0.5;
      ctx.moveTo(v.ox + g.c0 * s, y);
      ctx.lineTo(v.ox + (g.c1 + 1) * s, y);
    }
    ctx.stroke();
  }

  function segStroke(g, color, width) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(g.x1, g.y1);
    ctx.lineTo(g.x2, g.y2);
    ctx.stroke();
  }

  function drawBarriers() {
    const m = state.map, s = state.view.scale;
    const lw = Math.max(2.5, Math.min(9, s * 0.32));
    const margin = 30;
    for (const b of m.barriers) {
      const g = barrierGeom(b);
      if (Math.max(g.x1, g.x2) < -margin || Math.min(g.x1, g.x2) > state.cssW + margin ||
          Math.max(g.y1, g.y2) < -margin || Math.min(g.y1, g.y2) > state.cssH + margin) continue;
      const active = b.key === state.selectedBarrierKey ||
        (state.hover && state.hover.barrierKey === b.key);
      if (active) {
        segStroke(g, 'rgba(34,211,238,0.95)', lw + 5);
        segStroke(g, '#0284c7', lw * 0.85);
      } else {
        segStroke(g, 'rgba(56,37,17,0.92)', lw);
        segStroke(g, '#cf9448', lw * 0.55);
      }
      if (state.layers.labels && (s >= 15 || active)) {
        const fs = active ? Math.max(11, Math.min(14, s * 0.42 + 2)) : Math.max(10, Math.min(13, s * 0.42));
        const text = active ? `堤顶 ${b.crest}` : String(b.crest);
        const mx = (g.x1 + g.x2) / 2, my = (g.y1 + g.y2) / 2;
        ctx.font = monoFont(fs, 700);
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.lineWidth = 3.5; ctx.strokeStyle = 'rgba(255,255,255,0.92)';
        ctx.strokeText(text, mx, my);
        ctx.fillStyle = active ? '#075985' : '#7c2d12';
        ctx.fillText(text, mx, my);
      }
    }
  }

  function drawInlets() {
    const m = state.map, s = state.view.scale;
    for (const id of m.inletIds) {
      const rc = Core.idRC(id, m.width);
      const p = cellCenterPx(rc.r, rc.c);
      const rad = clamp(s * 0.46, 4, 13);
      ctx.beginPath(); ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
      ctx.fillStyle = '#0369a1'; ctx.fill();
      ctx.lineWidth = 2.5; ctx.strokeStyle = '#ffffff'; ctx.stroke();
      if (state.layers.labels && s >= 11) {
        ctx.font = `700 ${clamp(s * 0.5, 9, 13)}px ${getComputedStyle(document.body).fontFamily}`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = '#ffffff';
        ctx.fillText('海', p.x, p.y + 0.5);
      } else {
        ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(1.6, rad * 0.32), 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,0.9)'; ctx.fill();
      }
    }
  }

  function drawHoverCell() {
    if (!state.hover || !state.hover.cell || state.hover.barrierKey !== null) return;
    const { r, c } = state.hover.cell;
    const s = state.view.scale, v = state.view;
    ctx.fillStyle = 'rgba(255,255,255,0.26)';
    ctx.fillRect(v.ox + c * s + 1, v.oy + r * s + 1, s - 2, s - 2);
    ctx.strokeStyle = 'rgba(16,35,51,0.55)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(v.ox + c * s + 1.5, v.oy + r * s + 1.5, s - 3, s - 3);
  }

  function drawSelectedCell() {
    const sel = state.selected;
    if (!sel) return;
    const s = state.view.scale, v = state.view;
    const x = v.ox + sel.c * s, y = v.oy + sel.r * s;
    ctx.lineJoin = 'round';
    ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.strokeRect(x + 2.5, y + 2.5, Math.max(2, s - 5), Math.max(2, s - 5));
    ctx.lineWidth = 2.5; ctx.strokeStyle = '#e11d48';
    ctx.strokeRect(x + 2.5, y + 2.5, Math.max(2, s - 5), Math.max(2, s - 5));
  }

  function drawRoute() {
    const rt = state.route, s = state.view.scale;
    const pts = rt.cells.map((cell) => cellCenterPx(cell.row, cell.col));
    if (pts.length < 2) return;
    const rw = clamp(s * 0.30, 3, 8);
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    };
    trace(); ctx.strokeStyle = 'rgba(255,255,255,0.92)'; ctx.lineWidth = rw + 5; ctx.stroke();
    trace(); ctx.strokeStyle = '#e11d48'; ctx.lineWidth = rw; ctx.stroke();

    // 方向箭头（放大到足够看清时）
    if (s >= 7) {
      const asize = clamp(s * 0.34, 5, 10);
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        ctx.save();
        ctx.translate(mx, my); ctx.rotate(ang);
        ctx.beginPath();
        ctx.moveTo(asize, 0); ctx.lineTo(-asize * 0.8, asize * 0.72); ctx.lineTo(-asize * 0.8, -asize * 0.72);
        ctx.closePath();
        ctx.fillStyle = '#e11d48'; ctx.fill();
        ctx.lineWidth = 1.4; ctx.strokeStyle = '#ffffff'; ctx.stroke();
        ctx.restore();
      }
    }
    // 步数徽章（高缩放时）
    if (state.layers.labels && s >= 15) {
      const rad = clamp(s * 0.30, 8, 12);
      rt.cells.forEach((cell, i) => {
        const p = pts[i];
        ctx.beginPath(); ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
        ctx.fillStyle = cell.isTarget ? '#be123c' : '#e11d48'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
        ctx.font = monoFont(rad * 1.15, 700);
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = '#fff';
        ctx.fillText(String(i + 1), p.x, p.y + 0.5);
      });
    }
  }

  /* ---------------- Tooltip ---------------- */
  function showTooltip(html, mx, my) {
    tooltip.innerHTML = html;
    tooltip.hidden = false;
    const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
    let x = mx + 15, y = my + 15;
    if (x + tw > state.cssW - 8) x = mx - tw - 12;
    if (y + th > state.cssH - 8) y = my - th - 12;
    tooltip.style.left = clamp(x, 8, Math.max(8, state.cssW - tw - 8)) + 'px';
    tooltip.style.top = clamp(y, 8, Math.max(8, state.cssH - th - 8)) + 'px';
  }
  function hideTooltip() { tooltip.hidden = true; }

  function tooltipHTML(pick) {
    const m = state.map;
    if (pick.barrier) {
      const b = pick.barrier;
      return `<div class="tt-title">挡水边 <span class="tt-tag dike">堤顶 ${b.crest}</span></div>
        <div class="tt-row"><span>端点</span><b>[${b.r1},${b.c1}] – [${b.r2},${b.c2}]</b></div>
        <div class="tt-row"><span>操作</span><b>点击编辑标高</b></div>`;
    }
    const { r, c } = pick.cell;
    const id = Core.rcId(r, c, m.width);
    const h = m.heights[id], e = state.inflow[id];
    const fl = state.flood.flooded[id];
    const isSea = m.inletSet.has(id);
    return `<div class="tt-title">格 (${r}, ${c})
        ${isSea ? '<span class="tt-tag flood">海口</span>' : ''}
        <span class="tt-tag ${fl ? 'flood' : 'dry'}">${fl ? '已淹' : '未淹'}</span></div>
      <div class="tt-row"><span>格底标高</span><b>${h}</b></div>
      <div class="tt-row"><span>进水标高</span><b>${Number.isFinite(e) ? e : '—'}</b></div>
      <div class="tt-row"><span>当前水位</span><b>${m.level}</b></div>
      <div class="tt-row"><span>水深</span><b>${fl ? m.level - h : '—'}</b></div>
      <div class="tt-row"><span>操作</span><b>点击查看路线</b></div>`;
  }

  /* ---------------- 面板渲染 ---------------- */
  function updateAllPanels() {
    syncLevelControls();
    updateStats();
    updateCellPanel();
    updateBarrierPanel();
    updateLegend();
  }

  function syncLevelControls() {
    const m = state.map;
    if (!m) return;
    const range = $('#level-range'), num = $('#level-num');
    const [lo, hi] = m.levelBounds;
    range.min = String(lo); range.max = String(hi); range.step = '1';
    $('#level-min').textContent = String(lo);
    $('#level-max').textContent = String(hi);
    range.value = String(m.level);
    if (document.activeElement !== num) num.value = String(m.level);
  }

  function updateStats() {
    const m = state.map, f = state.flood;
    if (!m || !f) return;
    const pct = ((f.floodedCount / m.n) * 100).toFixed(1);
    $('#stats-grid').innerHTML = `
      <div class="stat"><span class="k">网格规模</span><span class="v">${m.width}×${m.height} <small>(${m.n.toLocaleString()} 格)</small></span></div>
      <div class="stat"><span class="k">海口 / 挡水边</span><span class="v">${m.inletIds.length} <small>/ ${m.barriers.length} 条</small></span></div>
      <div class="stat stat-water"><span class="k">当前已淹</span><span class="v">${f.floodedCount.toLocaleString()} <small>格 · ${pct}%</small></span></div>
      <div class="stat stat-water"><span class="k">最大水深</span><span class="v">${f.maxDepth} <small>标高单位</small></span></div>`;
  }

  function updateCellPanel() {
    const host = $('#cell-content');
    const pill = $('#cell-status-pill');
    const sel = state.selected;
    if (!sel || !state.route || !state.route.reachable) {
      pill.textContent = ''; pill.className = 'pill';
      host.innerHTML = `<div class="empty-hint">
        <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/></svg>
        <p>点击地图中的任意格子</p>
        <p class="muted">查看它从任一海口进入的最低水位路线与逐格裁决过程</p></div>`;
      $('#btn-export-route').disabled = true;
      return;
    }
    $('#btn-export-route').disabled = false;
    const m = state.map, rt = state.route;
    const id = Core.rcId(sel.r, sel.c, m.width);
    const h = m.heights[id];
    const flooded = rt.requiredLevel <= m.level;
    const depth = m.level - h;
    pill.textContent = flooded ? '● 已淹（L ≥ E）' : '○ 未淹';
    pill.className = 'pill ' + (flooded ? 'pill-flood' : 'pill-dry');

    const rows = rt.cells.map((cell, i) => {
      const seg = i > 0 ? rt.segments[i - 1] : null;
      const badges = [];
      if (cell.isInlet) badges.push('<span class="badge sea">海口</span>');
      if (cell.isTarget) badges.push('<span class="badge target">所选</span>');
      if (seg && seg.crest !== null) badges.push(`<span class="badge dike">堤顶 ${seg.crest}</span>`);
      return `<button type="button" class="route-row ${cell.isTarget ? 'is-target' : ''} ${cell.isInlet ? 'is-inlet' : ''}"
          data-route-r="${cell.row}" data-route-c="${cell.col}" title="点击在地图上定位该格">
        <span class="route-idx">${i + 1}</span>
        <span class="route-coord">(${cell.row}, ${cell.col})</span>
        <span class="route-h">底 ${cell.height}</span>
        <span style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end">${badges.join('')}</span>
      </button>`;
    }).join('');

    host.innerHTML = `
      <div class="metric-grid">
        <div class="metric"><span class="k">所选坐标（行,列）</span><span class="v" data-metric="coord">(${sel.r}, ${sel.c})</span></div>
        <div class="metric"><span class="k">格底标高</span><span class="v">${h}</span></div>
        <div class="metric"><span class="k">进水标高 E</span><span class="v accent" data-metric="inflow">${rt.requiredLevel}</span></div>
        <div class="metric"><span class="k">当前水位 L</span><span class="v">${m.level}</span></div>
        <div class="metric"><span class="k">水深 = L − 格底</span><span class="v water" data-metric="depth">${flooded ? depth : '—'}</span></div>
        <div class="metric"><span class="k">路线步数</span><span class="v" data-route-steps="${rt.steps}">${rt.steps} <small style="font-size:11px;color:var(--muted)">边</small></span></div>
      </div>
      <div class="route-meta">
        <span class="meta-chip">起源海口 <b>[${rt.origin.row}, ${rt.origin.col}]</b></span>
        <span class="meta-chip">沿途最高格底 <b>${rt.maxBottom}</b></span>
        <span class="meta-chip">沿途最高堤顶 <b>${rt.maxCrest === null ? '无' : rt.maxCrest}</b></span>
      </div>
      <div class="tie-note">裁决顺序：<code>所需水位 ↑</code> → <code>步数 ↑</code> → 从所选格起逐格比较 <code>(行,列)</code> 字典序 ↑（小者胜，坐标 0 基）</div>
      <div class="route-list" aria-label="进水路线逐格列表">${rows}</div>
      <div class="route-actions">
        <button class="btn btn-primary" id="btn-route-export-one" type="button">导出此路线 JSON</button>
      </div>`;
  }

  function updateBarrierPanel() {
    const panel = $('#barrier-panel');
    const key = state.selectedBarrierKey;
    const b = key === null ? null : state.map.barrierByKey.get(key);
    if (!b) { panel.hidden = true; $('#barrier-content').innerHTML = ''; return; }
    panel.hidden = false;
    $('#barrier-key-label').textContent = `边 [${b.r1},${b.c1}]–[${b.r2},${b.c2}]`;
    const orig = state.origCrests ? state.origCrests.get(b.key) : b.crest;
    $('#barrier-content').innerHTML = `
      <div class="dike-form">
        <div class="dike-endpoints">挡水边端点：a=[${b.r1}, ${b.c1}]　b=[${b.r2}, ${b.c2}]</div>
        <div class="dike-field">
          <label for="crest-input">挡水标高（堤顶 crest，整数）</label>
          <input type="number" id="crest-input" class="num-input" step="1" value="${b.crest}" data-crest-key="${b.key}" />
        </div>
        <p class="dike-hint">修改后全图进水标高、淹情与路线立即重算；也可以直接在地图上点击任意堤线选择。</p>
        <button class="btn dike-reset" id="crest-reset" type="button" ${b.crest === orig ? 'disabled' : ''}>恢复原始堤顶（${orig}）</button>
      </div>`;
  }

  function syncCrestInputs(key, crest) {
    const editor = $('#crest-input');
    if (editor && String(editor.dataset.crestKey) === String(key) && document.activeElement !== editor) editor.value = String(crest);
    $$(`input[data-list-key="${key}"]`).forEach((inp) => { if (document.activeElement !== inp) inp.value = String(crest); });
  }

  /** 堤顶编辑过程中只刷新“恢复”按钮状态，不重建正在输入的 DOM（避免失焦） */
  function updateBarrierEditorState() {
    const key = state.selectedBarrierKey;
    const reset = $('#crest-reset');
    if (!reset || key === null) return;
    const b = state.map.barrierByKey.get(key);
    const orig = state.origCrests ? state.origCrests.get(key) : b.crest;
    reset.disabled = b.crest === orig;
    reset.textContent = `恢复原始堤顶（${orig}）`;
  }

  function renderBarrierList() {
    state.barrierFilter = $('#barrier-filter').value || '';
    renderBarrierListKeepFilter();
  }
  function renderBarrierListKeepFilter() {
    const host = $('#barrier-list');
    const m = state.map;
    if (!m) return;
    $('#barrier-count').textContent = `${m.barriers.length} 条`;
    const q = (state.barrierFilter || '').replace(/\s+/g, '');
    let items = m.barriers;
    if (q) {
      items = m.barriers.filter((b) =>
        `[${b.r1},${b.c1}][${b.r2},${b.c2}]${b.crest}`.replace(/\s+/g, '').includes(q));
    }
    const CAP = 500;
    const shown = items.slice(0, CAP);
    host.innerHTML = shown.map((b) => `
      <div class="barrier-row ${b.key === state.selectedBarrierKey ? 'is-selected' : ''}" data-key="${b.key}">
        <span class="barrier-coord" data-select-barrier="${b.key}" title="定位并选中这条挡水边">[${b.r1},${b.c1}] ↔ [${b.r2},${b.c2}]</span>
        <input type="number" class="num-input" step="1" value="${b.crest}" data-list-key="${b.key}" aria-label="挡水堤顶标高 [${b.r1},${b.c1}]–[${b.r2},${b.c2}]" />
      </div>`).join('') +
      (items.length > CAP ? `<div class="list-cap">筛选结果 ${items.length} 条，仅显示前 ${CAP} 条；请输入更精确的行列号</div>`
        : q && items.length === 0 ? '<div class="list-cap">没有匹配的挡水边</div>' : '');
  }

  function updateLegend() {
    const host = $('#legend');
    if (!state.map) return;
    if (state.metric === 'inflow') {
      const f = state.flood;
      host.innerHTML = `
        <div class="legend-title">进水标高 E（任一海口可达的最低所需水位）</div>
        <div class="legend-bar" style="background:${rampCss(RAMPS.inflow)}"></div>
        <div class="legend-scale"><span>${f.minInflow}</span><span>标高 ↑ 高</span><span>${f.maxInflow}</span></div>`;
    } else if (state.metric === 'height') {
      const m = state.map;
      host.innerHTML = `
        <div class="legend-title">格底整数标高 height[row][col]</div>
        <div class="legend-bar" style="background:${rampCss(RAMPS.earth)}"></div>
        <div class="legend-scale"><span>${m.minH}</span><span>低 → 高</span><span>${m.maxH}</span></div>`;
    } else {
      const f = state.flood;
      host.innerHTML = `
        <div class="legend-title">淹没水深（仅已淹格，水深 = 水位 − 格底）</div>
        <div class="legend-bar" style="background:${rampCss(RAMPS.water)}"></div>
        <div class="legend-scale"><span>0</span><span>水深</span><span>${f.maxDepth}</span></div>
        <div class="legend-title">未淹格按格底高程着色</div>
        <div class="legend-bar" style="background:${rampCss(RAMPS.earth)}"></div>
        <div class="legend-scale"><span>${state.map.minH}</span><span>格底 低→高</span><span>${state.map.maxH}</span></div>`;
    }
  }

  /* ---------------- Toast / Modal ---------------- */
  function showToast(msg, type, ms) {
    toastEl.textContent = msg;
    toastEl.className = 'toast' + (type === 'warn' ? ' toast-warn' : type === 'error' ? ' toast-error' : '');
    toastEl.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { toastEl.hidden = true; }, ms || 4200);
  }
  function openHelp() { $('#help-modal').hidden = false; }
  function closeHelp() { $('#help-modal').hidden = true; }

  /* ---------------- 导出 ---------------- */
  function downloadBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  function exportInflow() {
    if (!state.map) return;
    const obj = Core.buildInflowExport(state.map, state.inflow, state.flood);
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    downloadBlob(`tide-inflow-map-${state.map.width}x${state.map.height}-L${state.map.level}.json`, blob);
    showToast('已导出整张进水标高图 JSON（含 inflow 矩阵 / 淹情 / 水深）');
  }
  function exportRoute() {
    if (!state.selected || !state.route || !state.route.reachable) { showToast('请先点击一个格子选择路线', 'warn'); return; }
    const obj = Core.buildRouteExport(state.map, state.route);
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const { r, c } = state.selected;
    downloadBlob(`tide-route-r${r}-c${c}.json`, blob);
    showToast(`已导出格 (${r}, ${c}) 的裁决路线（${state.route.steps} 步）`);
  }
  function exportPNG() {
    if (!state.map) return;
    render();
    canvas.toBlob((blob) => {
      if (!blob) { showToast('PNG 导出失败', 'error'); return; }
      downloadBlob(`tide-map-${state.map.width}x${state.map.height}-L${state.map.level}.png`, blob);
      showToast('已导出当前地图视图 PNG');
    }, 'image/png');
  }

  async function readImportFile(file) {
    try {
      const text = await file.text();
      const raw = JSON.parse(text);
      const r = loadData(raw, file.name);
      if (r.ok) showToast(`已导入 ${file.name}（${state.map.width}×${state.map.height}）`);
    } catch (err) {
      showToast('文件读取/解析失败：' + err.message, 'error', 7000);
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindUI() {
    // 顶栏
    $('#btn-import').addEventListener('click', () => $('#file-input').click());
    $('#file-input').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) readImportFile(f);
      e.target.value = '';
    });
    $('#btn-sample').addEventListener('click', async () => {
      try { await api.loadSample(); showToast('已重新载入 samples/tide-map.json'); }
      catch (err) { showToast('读取样例失败：' + err.message + '；可改用“导入 JSON”', 'error', 6000); }
    });
    $('#btn-export-inflow').addEventListener('click', exportInflow);
    $('#btn-export-route').addEventListener('click', exportRoute);
    $('#btn-export-png').addEventListener('click', exportPNG);
    $('#btn-help').addEventListener('click', openHelp);
    $('#btn-help-close').addEventListener('click', closeHelp);
    $('#help-modal').addEventListener('click', (e) => { if (e.target === $('#help-modal')) closeHelp(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeHelp(); });

    // 着色切换
    $$('.seg-btn').forEach((btn) => btn.addEventListener('click', () => {
      state.metric = btn.dataset.metric;
      $$('.seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      state.rasterDirty = true;
      updateLegend();
      requestRender();
    }));
    // 图层
    $('#layer-barriers').addEventListener('change', (e) => { state.layers.barriers = e.target.checked; requestRender(); });
    $('#layer-route').addEventListener('change', (e) => { state.layers.route = e.target.checked; requestRender(); });
    $('#layer-labels').addEventListener('change', (e) => { state.layers.labels = e.target.checked; requestRender(); });
    // 缩放
    $('#btn-zoom-in').addEventListener('click', () => zoomAt(state.cssW / 2, state.cssH / 2, 1.3));
    $('#btn-zoom-out').addEventListener('click', () => zoomAt(state.cssW / 2, state.cssH / 2, 1 / 1.3));
    $('#btn-fit').addEventListener('click', () => { fitView(); requestRender(); });

    // 水位控件
    const range = $('#level-range'), num = $('#level-num');
    range.addEventListener('input', () => applyLevel(range.value, 'range'));
    num.addEventListener('input', () => { if (num.value !== '') applyLevel(num.value, 'num'); });
    num.addEventListener('change', () => { if (num.value === '') syncLevelControls(); });

    // 选中格面板事件委托（路线行点击 / 导出按钮）
    $('#cell-content').addEventListener('click', (e) => {
      const row = e.target.closest('.route-row');
      if (row) { selectCell(Number(row.dataset.routeR), Number(row.dataset.routeC), { center: true }); return; }
      if (e.target.closest('#btn-route-export-one')) exportRoute();
    });
    // 堤坝编辑面板事件委托
    $('#barrier-content').addEventListener('input', (e) => {
      const inp = e.target.closest('#crest-input');
      if (inp) applyBarrierCrest(Number(inp.dataset.crestKey), inp.value);
    });
    $('#barrier-content').addEventListener('click', (e) => {
      if (e.target.closest('#crest-reset')) {
        const key = Number($('#crest-input').dataset.crestKey);
        const orig = state.origCrests.get(key);
        applyBarrierCrest(key, orig);
      }
    });
    // 堤坝列表：筛选 / 行内编辑 / 定位
    $('#barrier-filter').addEventListener('input', (e) => { state.barrierFilter = e.target.value; renderBarrierListKeepFilter(); });
    $('#barrier-list').addEventListener('input', (e) => {
      const inp = e.target.closest('input[data-list-key]');
      if (inp) applyBarrierCrest(Number(inp.dataset.listKey), inp.value);
    });
    $('#barrier-list').addEventListener('click', (e) => {
      const coord = e.target.closest('[data-select-barrier]');
      if (!coord) return;
      const key = Number(coord.dataset.selectBarrier);
      const b = state.map.barrierByKey.get(key);
      selectBarrier(key);
      if (b) centerOn((b.r1 + b.r2) / 2, (b.c1 + b.c2) / 2);
    });

    // 画布指针交互
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerleave', () => { hideTooltip(); state.hover = null; requestRender(); });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const p = eventPos(e);
      const factor = Math.exp(-e.deltaY * 0.0016);
      zoomAt(p.x, p.y, factor);
    }, { passive: false });
    canvas.addEventListener('keydown', (e) => {
      const v = state.view;
      if (e.key === '+' || e.key === '=') { zoomAt(state.cssW / 2, state.cssH / 2, 1.25); e.preventDefault(); }
      else if (e.key === '-') { zoomAt(state.cssW / 2, state.cssH / 2, 1 / 1.25); e.preventDefault(); }
      else if (e.key === '0') { fitView(); requestRender(); e.preventDefault(); }
      else if (e.key.startsWith('Arrow')) {
        const d = 42;
        if (e.key === 'ArrowLeft') v.ox += d; if (e.key === 'ArrowRight') v.ox -= d;
        if (e.key === 'ArrowUp') v.oy += d; if (e.key === 'ArrowDown') v.oy -= d;
        clampPan(); requestRender(); e.preventDefault();
      }
    });

    // 拖拽导入
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
      e.preventDefault(); dragDepth++; $('#drop-overlay').hidden = false;
    });
    window.addEventListener('dragover', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault(); });
    window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) $('#drop-overlay').hidden = true; });
    window.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0; $('#drop-overlay').hidden = true;
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) readImportFile(f);
    });

    // 尺寸变化
    const ro = new ResizeObserver(() => { resizeCanvas(); requestRender(); });
    ro.observe(wrap);
    window.addEventListener('resize', () => { resizeCanvas(); requestRender(); });
  }

  function eventPos(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function onPointerDown(e) {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    const p = eventPos(e);
    state.drag = { id: e.pointerId, x: p.x, y: p.y, ox: state.view.ox, oy: state.view.oy, moved: false };
  }

  function onPointerMove(e) {
    const p = eventPos(e);
    const d = state.drag;
    if (d && (e.buttons & 1 || e.pointerType === 'touch')) {
      const dx = p.x - d.x, dy = p.y - d.y;
      if (!d.moved && Math.hypot(dx, dy) > 5) d.moved = true;
      if (d.moved) {
        state.view.ox = d.ox + dx;
        state.view.oy = d.oy + dy;
        clampPan();
        hideTooltip();
        requestRender();
        return;
      }
    }
    // 悬停命中
    if (!state.map) return;
    const pick = pickAt(p.x, p.y);
    state.hover = { cell: pick.cell, barrierKey: pick.barrier ? pick.barrier.key : null };
    canvas.style.cursor = pick.barrier ? 'pointer' : (pick.cell ? 'crosshair' : 'default');
    if (pick.barrier || pick.cell) showTooltip(tooltipHTML(pick), p.x, p.y);
    else hideTooltip();
    requestRender();
  }

  function onPointerUp(e) {
    const d = state.drag;
    state.drag = null;
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* noop */ }
    if (!d || d.moved) return; // 拖拽平移不触发点击
    const p = eventPos(e);
    const pick = pickAt(p.x, p.y);
    if (pick.barrier) { selectBarrier(pick.barrier.key); }
    else if (pick.cell) { selectCell(pick.cell.r, pick.cell.c); }
  }

  /* ---------------- 启动 ---------------- */
  async function boot() {
    bindUI();
    resizeCanvas();
    // 记录原始堤顶，供“恢复”使用
    const tryLoad = async () => {
      try {
        const res = await fetch('samples/tide-map.json', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const raw = await res.json();
        const r = loadData(raw, 'samples/tide-map.json');
        if (!r.ok) throw new Error((r.errors || []).join('; '));
        return true;
      } catch (err) {
        if (window.TIDE_SAMPLE_FALLBACK) {
          const r = loadData(window.TIDE_SAMPLE_FALLBACK, 'samples/tide-map.json（内置副本）');
          if (r.ok) {
            showToast('当前以 file:// 或无服务器方式打开，浏览器阻止读取 samples 文件，已载入内置样例副本；用“导入 JSON”可选择真实文件。', 'warn', 8000);
            return true;
          }
        }
        loadingEl.textContent = '样例加载失败，请点击“导入 JSON”选择 samples/tide-map.json';
        showToast('样例自动加载失败：' + err.message, 'error', 8000);
        return false;
      }
    };
    const ok = await tryLoad();
    if (ok && state.map) {
      state.origCrests = new Map(state.map.barriers.map((b) => [b.key, b.crest]));
      // 若首次 loadData 后 origCrests 尚未建立，恢复按钮用当前值也无妨
      api.ready = true;
    }
  }

  boot();
})();
