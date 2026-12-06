/*
 * ui.js — Intra Mode Lab 页面控制器与全部画布 / 面板渲染。
 * 依赖：pgm.js / config.js / engine.js / samples.js / exporter.js（均为全局变量）。
 * 纯原生 DOM + Canvas，无第三方依赖。
 */
(function () {
  'use strict';
  const PGM = window.IntraPGM;
  const CFG = window.IntraConfig;
  const ENG = window.IntraEngine;
  const SAMPLES = window.IntraSamples;
  const EXP = window.IntraExporter;

  const $ = (id) => document.getElementById(id);

  const SLICE_PALETTE = [
    '#38e1ff', '#ffb454', '#b58cff', '#3ddc97', '#ff5d73', '#5b8cff',
    '#f472b6', '#a3e635', '#f97316', '#22d3ee', '#e879f9', '#facc15'
  ];
  function sliceColor(id) {
    const n = SLICE_PALETTE.length;
    return SLICE_PALETTE[((id % n) + n) % n];
  }
  function hexA(hex, a) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${a})`;
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const state = {
    image: null,
    imageName: '',
    configRaw: null,      // 可编辑原始配置
    initialConfigRaw: null,
    config: null,         // normalize 后
    report: null,
    prevReport: null,
    diffStats: null,
    selected: null,       // {bx,by}
    hover: null,
    candMode: null,
    view: 'rec',
    scale: 1,
    fitScale: 1,
    fitMode: true,
    dpr: 1,
    sliceFilter: 'all',   // 'all' | number
    sliceMode: 'view',    // 'view' | 'paint'
    paintSlice: 0,
    showDiff: true,
    overlays: { grid: true, mb: true, slice: true, mode: true, z: false, ref: true },
    blockSearch: '',
    blockSliceFilter: 'all',
    queued: false
  };

  // ---------- DOM ----------
  const banner = $('banner');
  const stage = $('stage');
  const wrap = $('canvasWrap');
  const baseCanvas = $('baseCanvas');
  const overCanvas = $('overCanvas');
  const bctx = baseCanvas.getContext('2d');
  const octx = overCanvas.getContext('2d');
  const off = document.createElement('canvas');
  const offCtx = off.getContext('2d');
  const inspectorBody = $('inspectorBody');
  const blockTbody = $('blockTbody');

  function showBanner(msg, kind) {
    if (!msg) { banner.hidden = true; banner.textContent = ''; return; }
    banner.textContent = msg;
    banner.className = 'banner' + (kind === 'info' ? ' info' : kind === 'ok' ? ' ok' : '');
    banner.hidden = false;
  }

  // ---------- 配置 / 运行 ----------
  function syncControlsFromConfig() {
    const c = state.configRaw;
    $('qpRange').value = String(c.qp);
    $('qpNum').value = String(c.qp);
    $('lambdaNum').value = String(c.lambda);
    updateQpNote();
  }

  function updateQpNote() {
    const qp = parseInt($('qpNum').value, 10);
    if (!Number.isInteger(qp) || qp < 0 || qp > 51) { $('qstepVal').textContent = '?'; $('qpNote').textContent = '（QP 需 0..51）'; return; }
    const qs = ENG.qstepForQP(qp);
    $('qstepVal').textContent = qp === 0 ? '1（严格无损）' : String(qs);
    $('qpNote').textContent = qp === 0 ? '' : ` · qp=${qp}`;
  }

  function normalizeCurrent() {
    if (!state.image) throw new Error('尚未载入图像');
    return CFG.normalizeConfig(state.configRaw, state.image.width, state.image.height);
  }

  function recompute() {
    if (!state.image) return;
    let cfg;
    try {
      cfg = normalizeCurrent();
    } catch (e) {
      showBanner(e.message || String(e));
      return;
    }
    state.config = cfg;
    let report;
    try {
      report = ENG.runEncode(state.image, cfg);
    } catch (e) {
      // 锁定前提等拒绝：保留上一次有效画面，明确指出坐标与模式
      showBanner('编码被拒绝：' + (e.message || String(e)));
      return;
    }
    const oldReport = state.report;
    if (state.showDiff) {
      state.diffStats = ENG.annotateDiff(oldReport, report);
    } else {
      for (const b of report.blocks) b.change = 0;
      state.diffStats = null;
    }
    state.prevReport = oldReport;
    state.report = report;
    showBanner('');
    renderAll();
  }

  function scheduleRecompute() {
    if (state.queued) return;
    state.queued = true;
    requestAnimationFrame(() => {
      state.queued = false;
      recompute();
    });
  }

  function loadImageObject(img, name) {
    state.image = { width: img.width, height: img.height, pixels: img.pixels };
    state.imageName = name || 'image.pgm';
    state.selected = null;
    state.hover = null;
    state.candMode = null;
    state.prevReport = null;
    state.diffStats = null;
    $('stageEmpty').style.display = 'none';
    $('imgInfo').innerHTML = `已载入 <b>${esc(name)}</b> · ${img.width}×${img.height} · ` +
      `${(img.width / 4) * (img.height / 4)} 个 4×4 块 · ${(img.width / 16) * (img.height / 16)} 个宏块`;
    for (const id of ['btnExportJson', 'btnExportPgm', 'btnExportDebug', 'btnExportConfig', 'qpRange', 'qpNum', 'lambdaNum']) {
      $(id).disabled = false;
    }
    fitScale();
    resizeCanvases();
  }

  function loadSample() {
    const bytes = PGM.decodeBase64(SAMPLES.SAMPLE_PGM_B64);
    const img = PGM.loadPGM(bytes);
    state.configRaw = JSON.parse(JSON.stringify(SAMPLES.SAMPLE_CONFIG));
    state.initialConfigRaw = JSON.parse(JSON.stringify(SAMPLES.SAMPLE_CONFIG));
    state.sliceFilter = 'all';
    state.blockSliceFilter = 'all';
    state.view = 'rec';
    document.querySelectorAll('#viewTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.view === 'rec'));
    loadImageObject(img, 'edges_64x64.pgm（官方样例）');
    syncControlsFromConfig();
    $('blockSliceFilter').value = 'all';
    renderSliceList();
    populateSliceFilterSelect();
    recompute();
  }

  async function handlePgmFile(file) {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const img = PGM.loadPGM(new Uint8Array(buf));
      // 新图像：沿用当前 QP/λ，Slice 地图重置为全 0（长度按新画幅）
      const qp = parseInt($('qpNum').value, 10);
      const lambda = parseInt($('lambdaNum').value, 10);
      const mbCount = (img.width / 16) * (img.height / 16);
      state.configRaw = {
        qp: Number.isInteger(qp) && qp >= 0 && qp <= 51 ? qp : 22,
        lambda: Number.isInteger(lambda) && lambda >= 0 ? lambda : 0,
        mb_slices: new Array(mbCount).fill(0),
        locked_modes: {}
      };
      state.initialConfigRaw = JSON.parse(JSON.stringify(state.configRaw));
      state.sliceFilter = 'all';
      state.blockSliceFilter = 'all';
      loadImageObject(img, file.name);
      syncControlsFromConfig();
      $('blockSliceFilter').value = 'all';
      renderSliceList();
      populateSliceFilterSelect();
      recompute();
      showBanner(`已载入 ${file.name}（${img.width}×${img.height}）`, 'ok');
    } catch (e) {
      showBanner('PGM 被拒绝：' + (e.message || String(e)));
    }
  }

  async function handleConfigFile(file) {
    if (!file) return;
    if (!state.image) { showBanner('请先载入 PGM 图像，再导入与画幅匹配的配置 JSON。'); return; }
    try {
      const text = await file.text();
      const obj = JSON.parse(text);
      const cfg = CFG.normalizeConfig(obj, state.image.width, state.image.height); // 校验
      state.configRaw = obj;
      state.initialConfigRaw = JSON.parse(JSON.stringify(obj));
      state.sliceFilter = 'all';
      state.blockSliceFilter = 'all';
      syncControlsFromConfig();
      $('blockSliceFilter').value = 'all';
      renderSliceList();
      populateSliceFilterSelect();
      recompute();
      showBanner(`配置 ${file.name} 已应用：QP=${cfg.qp} λ=${cfg.lambda}，${cfg.mbSlices.length} 个宏块，${cfg.locked.size} 个锁定块`, 'ok');
    } catch (e) {
      showBanner('配置被拒绝：' + (e.message || String(e)));
    }
  }

  // ---------- 画布尺寸 ----------
  function fitScale() {
    if (!state.image) return;
    const avail = stage.clientWidth - 6;
    state.fitScale = Math.max(0.25, Math.min(8, avail / state.image.width));
    state.scale = state.fitScale;
    state.fitMode = true;
    updateZoomLabel();
  }
  function updateZoomLabel() {
    $('zoomVal').textContent = Math.round(state.scale * 100) + '%';
  }
  function resizeCanvases() {
    if (!state.image) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    state.dpr = dpr;
    const W = state.image.width, H = state.image.height;
    const dispW = Math.max(1, Math.round(W * state.scale));
    const dispH = Math.max(1, Math.round(H * state.scale));
    wrap.style.width = dispW + 'px';
    wrap.style.height = dispH + 'px';
    for (const c of [baseCanvas, overCanvas]) {
      c.width = Math.round(dispW * dpr);
      c.height = Math.round(dispH * dpr);
    }
  }
  function zoomBy(factor) {
    if (!state.image) return;
    state.fitMode = false;
    state.scale = Math.max(0.25, Math.min(16, state.scale * factor));
    resizeCanvases();
    updateZoomLabel();
    renderStage();
  }

  // ---------- 基础图像渲染 ----------
  function buildBaseImageData() {
    const rep = state.report;
    const W = state.image.width, H = state.image.height;
    off.width = W; off.height = H;
    const imgData = offCtx.createImageData(W, H);
    const d = imgData.data;
    const view = state.view;
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
      let r = 0, g = 0, b = 0;
      if (view === 'orig') {
        const v = state.image.pixels[i]; r = g = b = v;
      } else if (view === 'rec' || view === 'cascade') {
        const v = rep.rec[i]; r = g = b = v;
      } else if (view === 'pred') {
        const v = rep.predFrame[i]; r = g = b = v;
      } else { // diff 有符号误差（小误差也用 gamma 拉显）
        const diff = state.image.pixels[i] - rep.rec[i];
        const t = Math.min(1, Math.abs(diff) / 48);
        const a = Math.pow(t, 0.55);
        if (diff > 0) { r = 24 + 231 * a; g = 28 + 70 * a; b = 40 + 75 * a; }
        else if (diff < 0) { r = 24 + 40 * a; g = 28 + 150 * a; b = 40 + 215 * a; }
        else { r = 20; g = 24; b = 34; }
      }
      d[p] = r; d[p + 1] = g; d[p + 2] = b; d[p + 3] = 255;
    }
    offCtx.putImageData(imgData, 0, 0);
  }

  function renderBase() {
    if (!state.image) return;
    buildBaseImageData();
    const W = state.image.width, H = state.image.height;
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
    bctx.imageSmoothingEnabled = false;
    bctx.setTransform(state.dpr * state.scale, 0, 0, state.dpr * state.scale, 0, 0);
    bctx.drawImage(off, 0, 0, W, H);
  }

  // ---------- 叠加层渲染 ----------
  function renderOverlay() {
    if (!state.image || !state.report) return;
    const W = state.image.width, H = state.image.height;
    const rep = state.report;
    const o = state.overlays;
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, overCanvas.width, overCanvas.height);
    octx.setTransform(state.dpr * state.scale, 0, 0, state.dpr * state.scale, 0, 0);
    octx.lineJoin = 'miter';

    // Slice 着色 + 筛选压暗
    if (o.slice) {
      const MBW = W >> 4, MBH = H >> 4;
      for (let mby = 0; mby < MBH; mby++) {
        for (let mbx = 0; mbx < MBW; mbx++) {
          const S = rep.mb_slices[mby * MBW + mbx];
          octx.fillStyle = hexA(sliceColor(S), 0.16);
          octx.fillRect(mbx * 16, mby * 16, 16, 16);
          if (state.sliceFilter !== 'all' && S !== state.sliceFilter) {
            octx.fillStyle = 'rgba(5,8,15,0.62)';
            octx.fillRect(mbx * 16, mby * 16, 16, 16);
          }
        }
      }
    } else if (state.sliceFilter !== 'all') {
      const MBW = W >> 4, MBH = H >> 4;
      for (let mby = 0; mby < MBH; mby++) for (let mbx = 0; mbx < MBW; mbx++) {
        const S = rep.mb_slices[mby * MBW + mbx];
        if (S !== state.sliceFilter) { octx.fillStyle = 'rgba(5,8,15,0.62)'; octx.fillRect(mbx * 16, mby * 16, 16, 16); }
      }
    }

    // 级联变化标记
    if (state.view === 'cascade' && state.showDiff && state.diffStats) {
      for (const b of rep.blocks) {
        const x = b.bx * 4, y = b.by * 4;
        if (b.change & 2) { octx.fillStyle = 'rgba(56,225,255,0.22)'; octx.fillRect(x, y, 4, 4); }
        if (b.change & 1) {
          octx.strokeStyle = 'rgba(255,180,84,0.95)'; octx.lineWidth = 0.7;
          octx.strokeRect(x + 0.35, y + 0.35, 3.3, 3.3);
        }
      }
    }

    // 4×4 网格（批量路径）
    if (o.grid) {
      octx.strokeStyle = 'rgba(255,255,255,0.16)'; octx.lineWidth = 0.32;
      octx.beginPath();
      for (let x = 0; x <= W; x += 4) { octx.moveTo(x + 0.001, 0); octx.lineTo(x + 0.001, H); }
      for (let y = 0; y <= H; y += 4) { octx.moveTo(0, y + 0.001); octx.lineTo(W, y + 0.001); }
      octx.stroke();
    }
    // MB 边界
    if (o.mb) {
      octx.strokeStyle = 'rgba(56,225,255,0.5)'; octx.lineWidth = 0.65;
      octx.beginPath();
      for (let x = 0; x <= W; x += 16) { octx.moveTo(x + 0.001, 0); octx.lineTo(x + 0.001, H); }
      for (let y = 0; y <= H; y += 16) { octx.moveTo(0, y + 0.001); octx.lineTo(W, y + 0.001); }
      octx.stroke();
    }

    const blockCss = 4 * state.scale; // 每个 4×4 块的 CSS 像素边长
    const drawModeLabels = o.mode && blockCss >= 9;
    const drawZLabels = o.z && blockCss >= 15;

    for (const b of rep.blocks) {
      const x = b.bx * 4, y = b.by * 4;
      // 锁定紫框
      if (b.locked) {
        octx.strokeStyle = 'rgba(181,140,255,0.95)'; octx.lineWidth = 0.8;
        octx.strokeRect(x + 0.4, y + 0.4, 3.2, 3.2);
      }
      // 模式号
      if (drawModeLabels) {
        const cx = x + 2, cy = y + 2.1;
        octx.font = `700 ${Math.max(2.6, 3.5)}px ui-monospace, Consolas, monospace`;
        octx.textAlign = 'center'; octx.textBaseline = 'middle';
        octx.lineWidth = 0.55; octx.strokeStyle = 'rgba(0,0,0,0.75)';
        octx.strokeText(String(b.mode), cx, cy);
        octx.fillStyle = b.locked ? '#d9c6ff' : 'rgba(238,243,255,0.95)';
        octx.fillText(String(b.mode), cx, cy);
      }
      // Z 序号
      if (drawZLabels) {
        octx.font = `600 ${Math.max(2, 2.3)}px ui-monospace, Consolas, monospace`;
        octx.textAlign = 'left'; octx.textBaseline = 'top';
        octx.fillStyle = 'rgba(255,200,87,0.95)';
        octx.fillText(String(b.z), x + 0.4, y + 0.25);
      }
    }

    // hover / 选中
    if (state.hover && (!state.selected || state.hover.bx !== state.selected.bx || state.hover.by !== state.selected.by)) {
      const h = state.hover;
      octx.strokeStyle = 'rgba(255,255,255,0.55)'; octx.lineWidth = 0.6;
      octx.strokeRect(h.bx * 4 + 0.3, h.by * 4 + 0.3, 3.4, 3.4);
    }
    if (state.selected) {
      const s = state.selected;
      const b = rep.blocksByBi[s.by * (W >> 2) + s.bx];
      const x = s.bx * 4, y = s.by * 4;
      octx.strokeStyle = '#38e1ff'; octx.lineWidth = 0.9;
      octx.shadowColor = 'rgba(56,225,255,0.8)'; octx.shadowBlur = 6;
      octx.strokeRect(x + 0.25, y + 0.25, 3.5, 3.5);
      octx.shadowBlur = 0;
      if (o.ref && b) drawRefHighlights(b);
    }
  }

  function drawChip(text, cx, cy, color) {
    octx.font = '700 3px ui-monospace, Consolas, monospace';
    const w = octx.measureText(text).width + 1.6;
    const h = 4;
    octx.fillStyle = color;
    octx.fillRect(cx - w / 2, cy - h / 2, w, h);
    octx.fillStyle = '#081018';
    octx.textAlign = 'center'; octx.textBaseline = 'middle';
    octx.fillText(text, cx, cy + 0.1);
  }

  function drawRefHighlights(b) {
    const W = state.image.width;
    const NW = W >> 2;
    const x0 = b.bx * 4, y0 = b.by * 4;
    const owners = [
      { k: 'L', bx: b.bx - 1, by: b.by, flag: b.avail_flags.L, px: (b.bx - 1) * 4 + 2, py: b.by * 4 + 2 },
      { k: 'T', bx: b.bx, by: b.by - 1, flag: b.avail_flags.T, px: b.bx * 4 + 2, py: (b.by - 1) * 4 + 2 },
      { k: 'TR', bx: b.bx + 1, by: b.by - 1, flag: b.avail_flags.TR, px: (b.bx + 1) * 4 + 2, py: (b.by - 1) * 4 + 2 },
      { k: 'TL', bx: b.bx - 1, by: b.by - 1, flag: b.avail_flags.TL, px: (b.bx - 1) * 4 + 2, py: (b.by - 1) * 4 + 2 }
    ];
    const NH = state.image.height >> 2;
    for (const r of owners) {
      const inFrame = r.bx >= 0 && r.by >= 0 && r.bx < NW && r.by < NH;
      const col = r.flag ? 'rgba(61,220,151,0.95)' : 'rgba(255,93,115,0.95)';
      if (inFrame) {
        octx.fillStyle = r.flag ? 'rgba(61,220,151,0.16)' : 'rgba(255,93,115,0.13)';
        octx.fillRect(r.bx * 4, r.by * 4, 4, 4);
        octx.strokeStyle = col; octx.lineWidth = 0.55;
        octx.setLineDash(r.flag ? [] : [1.1, 0.9]);
        octx.strokeRect(r.bx * 4 + 0.25, r.by * 4 + 0.25, 3.5, 3.5);
        octx.setLineDash([]);
        drawChip(r.k, r.px, r.py, col);
      } else {
        // 画幅外：在当前块对应边缘画红色虚线
        octx.strokeStyle = col; octx.lineWidth = 0.6; octx.setLineDash([1, 0.8]);
        octx.beginPath();
        if (r.k === 'L' || r.k === 'TL') { octx.moveTo(x0, y0); octx.lineTo(x0, y0 + 4); }
        if (r.k === 'T' || r.k === 'TR') { octx.moveTo(x0, y0); octx.lineTo(x0 + 4, y0); }
        if (r.k === 'TL') { octx.moveTo(x0, y0); }
        octx.stroke(); octx.setLineDash([]);
        drawChip(r.k, Math.max(1.6, Math.min(W - 1.6, r.px)), Math.max(1.6, r.py), col);
      }
    }
    // 13 个参考采样点
    if (state.scale >= 3) {
      const pts = [];
      if (b.avail_flags.L) for (let y = 0; y < 4; y++) pts.push([x0 - 0.5, y0 + y + 0.5, true]);
      if (b.avail_flags.T) for (let x = 0; x < 4; x++) pts.push([x0 + x + 0.5, y0 - 0.5, true]);
      if (b.avail_flags.TR) for (let x = 0; x < 4; x++) pts.push([x0 + 4 + x + 0.5, y0 - 0.5, true]);
      if (b.avail_flags.TL) pts.push([x0 - 0.5, y0 - 0.5, true]);
      octx.fillStyle = 'rgba(61,220,151,0.9)';
      for (const [px, py] of pts) { octx.beginPath(); octx.arc(px, py, 0.32, 0, Math.PI * 2); octx.fill(); }
    }
  }

  function renderStage() {
    renderBase();
    renderOverlay();
    renderLegend();
  }

  // ---------- 图例 ----------
  function renderLegend() {
    const lg = $('legend');
    const parts = [];
    if (state.view === 'diff') {
      lg.innerHTML = `<span class="lg">误差 <span style="font-family:var(--mono)">orig−rec</span></span>
        <span class="diff-bar"></span><span class="lg" style="color:#5b8cff">rec 偏亮 (−)</span>
        <span class="lg" style="color:#ff5d73">rec 偏暗 (+)</span>`;
      return;
    }
    if (state.view === 'cascade') {
      parts.push('<span class="lg"><span class="lg-sw" style="background:rgba(56,225,255,.35);border-color:#38e1ff"></span>重构像素变化</span>');
      parts.push('<span class="lg"><span class="lg-sw" style="background:transparent;border:2px solid #ffb454"></span>模式变化</span>');
      if (state.diffStats && state.showDiff) {
        const s = state.diffStats;
        parts.push(`<span class="lg" style="color:var(--amber)">级联：${s.modeChangedBlocks} 块改模式 · ${s.recChangedBlocks} 块重构变化 · ${s.changedPixels} 像素</span>`);
      } else {
        parts.push('<span class="lg">（调整 QP / 锁定 / Slice 后自动与上一次对比）</span>');
      }
      lg.innerHTML = parts.join('<span class="lg-sep"></span>');
      return;
    }
    // 常规视图：Slice 色板 + 叠加含义
    const ids = CFG.sliceIds(state.report ? state.report.mb_slices : (state.configRaw && state.configRaw.mb_slices) || []);
    for (const id of ids) {
      parts.push(`<span class="lg"><span class="lg-sw" style="background:${sliceColor(id)}"></span>Slice ${id}</span>`);
    }
    parts.push('<span class="lg-sep"></span>');
    parts.push('<span class="lg"><span class="lg-sw" style="background:transparent;border:2px solid #3ddc97"></span>参考可用</span>');
    parts.push('<span class="lg"><span class="lg-sw" style="background:transparent;border:2px dashed #ff5d73"></span>不可用/补位</span>');
    parts.push('<span class="lg"><span class="lg-sw" style="background:transparent;border:2px solid #b58cff"></span>锁定</span>');
    lg.innerHTML = parts.join('<span class="lg-sep"></span>');
  }

  // ---------- 顶栏统计 ----------
  function renderTopStats() {
    const r = state.report;
    if (!r) return;
    $('stSize').textContent = `${r.width}×${r.height}`;
    $('stQp').textContent = `${r.qp} / ${r.qstep}`;
    const ps = $('stPsnr');
    if (r.psnr === null) { ps.textContent = '∞ 无损'; ps.className = 'stat-v good'; }
    else {
      ps.textContent = r.psnr.toFixed(2) + ' dB';
      ps.className = 'stat-v ' + (r.psnr >= 35 ? 'good' : r.psnr >= 25 ? 'warn' : 'bad');
    }
    $('stSatd').textContent = r.total_satd.toLocaleString();
    $('stBits').textContent = r.total_mode_bits;
    const ms = $('stMs');
    ms.textContent = r.compute_ms.toFixed(1) + ' ms';
    ms.className = 'stat-v ' + (r.compute_ms <= 2000 ? 'accent' : 'bad');
  }

  // ---------- Slice 列表 / 下拉 ----------
  function renderSliceList() {
    const box = $('sliceList');
    if (!state.configRaw) { box.innerHTML = '<div class="hint">载入图像后显示 Slice。</div>'; return; }
    const slices = CFG.sliceIds(state.configRaw.mb_slices);
    const counts = new Map();
    for (const s of state.configRaw.mb_slices) counts.set(s, (counts.get(s) || 0) + 1);
    let html = '';
    if (state.sliceMode === 'view') {
      html += `<button class="slice-row ${state.sliceFilter === 'all' ? 'active' : ''}" data-slice-id="all" type="button">
        <span class="slice-chip" style="background:linear-gradient(135deg,#38e1ff,#b58cff)"></span>
        <span class="s-id">全部</span><span class="s-meta">${state.configRaw.mb_slices.length} MB</span></button>`;
    }
    for (const id of slices) {
      const active = state.sliceMode === 'view' ? state.sliceFilter === id : state.paintSlice === id;
      html += `<button class="slice-row ${active ? 'active' : ''}" data-slice-id="${id}" type="button">
        <span class="slice-chip" style="background:${sliceColor(id)}"></span>
        <span class="s-id">S${id}</span>
        <span class="s-meta">${counts.get(id)} MB · ${counts.get(id) * 16} 块</span>
        ${state.sliceMode === 'view' && state.sliceFilter === id ? '<span class="s-filter-tag">筛选中</span>' : ''}
      </button>`;
    }
    box.innerHTML = html;
    $('paintRow').hidden = state.sliceMode !== 'paint';
  }

  function populateSliceFilterSelect() {
    const sel = $('blockSliceFilter');
    if (!state.configRaw) return;
    const cur = state.blockSliceFilter;
    const ids = CFG.sliceIds(state.configRaw.mb_slices);
    sel.innerHTML = '<option value="">全部 Slice</option>' +
      ids.map((id) => `<option value="${id}">Slice ${id}</option>`).join('');
    sel.value = cur === 'all' ? '' : String(cur);
  }

  // ---------- 块表 ----------
  function renderBlockTable() {
    const r = state.report;
    if (!r) { blockTbody.innerHTML = ''; $('blockCount').textContent = ''; return; }
    const q = state.blockSearch.trim().toLowerCase();
    const sf = state.blockSliceFilter;
    const rows = [];
    for (const b of r.blocks) {
      if (sf !== 'all' && b.slice_id !== Number(sf)) continue;
      if (q) {
        const hay = `${b.bx},${b.by} ${b.bx},${b.by} ${b.mode} ${ENG.MODE_NAMES[b.mode]} ${ENG.MODE_CN[b.mode]} slice${b.slice_id} s${b.slice_id}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      rows.push(b);
    }
    const CAP = 400;
    const shown = rows.slice(0, CAP);
    blockTbody.innerHTML = shown.map((b) => {
      const sel = state.selected && state.selected.bx === b.bx && state.selected.by === b.by ? ' sel' : '';
      const chg = state.view === 'cascade' && state.showDiff && (b.change & 1) ? '<span class="pill chg">改</span>' : '';
      const lock = b.locked ? '<span class="pill lock">锁' + b.mode + '</span>' : '';
      return `<tr class="${sel.trim()}" data-k="${b.bx},${b.by}">
        <td class="num">${b.order_index}</td>
        <td>${b.bx},${b.by}</td>
        <td class="num">${b.z}</td>
        <td><span class="pill slice" style="background:${sliceColor(b.slice_id)}">${b.slice_id}</span></td>
        <td class="num">${b.mpm}</td>
        <td><span class="pill mode">${b.mode} ${esc(ENG.MODE_CN[b.mode])}</span></td>
        <td class="num">${b.satd}</td>
        <td class="num">${b.cost}</td>
        <td>${lock}${chg}</td>
      </tr>`;
    }).join('');
    $('blockCount').textContent = `（${rows.length}/${r.blocks.length}）`;
    $('tableFoot').textContent = rows.length > CAP
      ? `结果 ${rows.length} 行，仅渲染前 ${CAP} 行；请用筛选或直接点击画布定位。`
      : `按全局编码序（宏块光栅 → 宏块内 Z）排列；点击行或画布块查看详情。`;
  }

  // ---------- 检查器 ----------
  function matrixHTML(title, values, opts) {
    opts = opts || {};
    const signed = !!opts.signed;
    let maxAbs = 1;
    for (const v of values) maxAbs = Math.max(maxAbs, Math.abs(v | 0));
    let cells = '';
    for (const v0 of values) {
      const v = v0 | 0;
      let bg, color;
      let fs = '9.5px';
      if (signed) {
        const t = Math.min(1, Math.abs(v) / maxAbs);
        if (v > 0) bg = `rgba(255,93,115,${(0.12 + 0.72 * t).toFixed(3)})`;
        else if (v < 0) bg = `rgba(56,160,255,${(0.12 + 0.72 * t).toFixed(3)})`;
        else bg = '#1a2030';
        color = t > 0.5 ? '#ffffff' : '#cdd6ee';
      } else {
        const g = Math.max(0, Math.min(255, v));
        bg = `rgb(${g},${g},${g})`;
        color = g > 140 ? '#0a0d15' : '#e6ebf5';
      }
      if (Math.abs(v) >= 1000) fs = '7.5px';
      else if (Math.abs(v) >= 100) fs = '8.5px';
      cells += `<div class="mcell ${signed ? 'signed' : ''}" style="background:${bg};color:${color};font-size:${fs}" title="${title} [${v}]">${v}</div>`;
    }
    return `<div class="matrix-card"><div class="mc-title"><span>${esc(title)}</span></div><div class="mgrid">${cells}</div></div>`;
  }

  function renderInspector() {
    const r = state.report;
    if (!r || !state.selected) {
      inspectorBody.innerHTML = `<div class="empty-inspector">
        <p>点击画幅中任意 4×4 块（或下方块表行）查看：</p>
        <ul><li>13 个参考像素与 L/T/TR/TL 可用性、补位来源</li>
        <li>MPM 左右模式与 9 模式 SATD / 比特代价 / J</li>
        <li>原图 → 预测 → 残差 → 变换 Y → 量化 Q → 反变换 R̂ → 重构</li>
        <li>锁定单块模式并级联重算下游</li></ul></div>`;
      return;
    }
    const s = state.selected;
    const b = r.blocksByBi[s.by * (r.width >> 2) + s.bx];
    if (!b) { state.selected = null; renderInspector(); return; }

    const detailMode = state.candMode == null ? b.mode : state.candMode;
    const detail = ENG.replayCandidate(r, b, detailMode);
    const adopted = b.mode;

    // 参考值表
    const refRows = [
      ['L[0..3]', b.refs.L, !b.avail_flags.L],
      ['T[0..3]', b.refs.T, !b.avail_flags.T],
      ['TR[0..3]', b.refs.TR, !b.avail_flags.TR],
      ['TL', [b.refs.TL], !b.avail_flags.TL]
    ];
    const refTable = `<table class="ref-table"><tbody>${refRows.map(([name, arr, filled]) =>
      `<tr><th>${name}</th><td>${arr.map((v) => `<span class="rv" style="background:${v >= 128 ? 'rgba(255,255,255,.10)' : 'rgba(255,255,255,.04)'}">${v}</span>`).join('')}${filled ? '<span class="ref-tag">补位</span>' : ''}</td></tr>`
    ).join('')}</tbody></table>`;

    // MPM 左右模式
    const NW = r.width >> 2;
    const leftMode = b.avail_flags.L ? r.blocksByBi[b.by * NW + b.bx - 1].mode : 2;
    const topMode = b.avail_flags.T ? r.blocksByBi[(b.by - 1) * NW + b.bx].mode : 2;

    // 候选表
    const candRows = b.candidates.map((c) => {
      const isAdopt = c.mode === adopted;
      const isDetail = c.mode === detailMode;
      const cls = ['cand-row', isAdopt ? 'adopted' : '', b.locked && isAdopt ? 'locked-row' : '', !c.available ? 'dim' : ''].join(' ');
      const marks = [
        c.mode === b.mpm ? '<span class="mark mpm">MPM</span>' : '',
        isAdopt ? '<span class="mark pick">采用</span>' : '',
        b.locked && isAdopt ? '<span class="mark lock">锁定</span>' : ''
      ].join('');
      return `<tr class="${cls}" data-cand="${c.mode}" title="${esc(ENG.MODE_NAMES[c.mode])}">
        <td><span class="cand-name"><span class="cm-id">${c.mode}</span>${esc(ENG.MODE_CN[c.mode])}${marks}</span></td>
        <td>${c.available ? c.satd : '—'}</td>
        <td>${c.available ? c.bits : '—'}</td>
        <td>${c.available ? c.cost : '—'}</td>
      </tr>`;
    }).join('');

    // 锁定控件选项：不满足前提的模式禁用
    const lockOptions = ENG.MODE_NAMES.map((name, m) => {
      const ok = ENG.modeAvailable(m, b.avail_flags);
      const prereq = ENG.modePrereq(m);
      const title = ok ? name : `需要参考 ${prereq.join('/')}（当前不可用）`;
      return `<option value="${m}" ${ok ? '' : 'disabled'} ${m === b.mode ? 'selected' : ''}>${m} · ${ENG.MODE_CN[m]}${ok ? '' : '（缺 ' + prereq.join('+') + '）'}</option>`;
    }).join('');

    const changeLine = (state.view === 'cascade' && state.showDiff && b.change)
      ? `<div class="matrix-note" style="color:var(--amber)">相对上一次：${(b.change & 1) ? '模式已变化；' : ''}${(b.change & 2) ? '重构像素有变化（下游级联）' : '重构像素不变'}</div>`
      : '';

    // 详情矩阵（点击候选可切换；采用模式显示完整流水线）
    let matrices = '';
    if (detailMode === adopted) {
      const e = detail.enc;
      matrices = `<div class="matrix-strip">
        ${matrixHTML('Orig 原图', r.orig ? orig4(r, b) : [], {})}
        ${matrixHTML('Pred 预测', Array.from(detail.pred), {})}
        ${matrixHTML('R 残差', Array.from(e.R), { signed: true })}
        ${matrixHTML('Y = C·R·Cᵀ', Array.from(e.Y), { signed: true })}
        ${matrixHTML('Q 量化', Array.from(e.Q), { signed: true })}
        ${e.Z ? matrixHTML('Z = D·Yq·Dᵀ', Array.from(e.Z), { signed: true }) : ''}
        ${matrixHTML('R̂ 反量化重构残差', Array.from(e.Rhat), { signed: true })}
        ${matrixHTML('Rec 重构', Array.from(e.rec), {})}
      </div>
      <div class="matrix-note">qstep=${r.qstep}${r.qp === 0 ? '（QP0 严格无损，R̂=R）' : ''} · Rec = clamp(Pred + R̂, 0, 255)；本块实际采用模式 ${adopted}（${esc(ENG.MODE_CN[adopted])}）。</div>`;
    } else {
      matrices = `<div class="matrix-strip">
        ${matrixHTML(`Pred 模式${detailMode}（${esc(ENG.MODE_CN[detailMode])}）`, Array.from(detail.pred), {})}
        ${matrixHTML('R = Orig − Pred', Array.from(orig4Arr(r, b).map((v, i) => v - detail.pred[i])), { signed: true })}
      </div>
      <div class="matrix-note">该模式 SATD=${detail.satd}，J=${b.candidates[detailMode].cost}（MPM=${b.mpm}，比特 ${b.candidates[detailMode].bits}）。未被采用，不进入闭环重构；点击「采用」行可回到实际流水线。</div>`;
    }

    inspectorBody.innerHTML = `
      <div class="insp-head">
        <div class="insp-title">块 (${b.bx}, ${b.by})</div>
        <div class="insp-badges">
          <span class="badge">#${b.order_index}</span>
          <span class="badge">Z=${b.z}</span>
          <span class="badge">MB(${b.mby},${b.mbx})</span>
          <span class="badge" style="color:${sliceColor(b.slice_id)};border-color:${hexA(sliceColor(b.slice_id), .5)}">Slice ${b.slice_id}</span>
          ${b.locked ? '<span class="badge lock">🔒 已锁定模式 ' + b.mode + '</span>' : ''}
        </div>
      </div>

      <div class="insp-section">
        <h3>参考可用性（三条件：画幅内 · 同 Slice · 全局序更早）</h3>
        <div class="avail-grid">
          ${['L', 'T', 'TR', 'TL'].map((k) => `<div class="avail-cell ${b.avail_flags[k] ? 'yes' : 'no'}">
            <div class="a-k">${k}</div><div class="a-s">${b.avail_flags[k] ? '可用' : '不可用'}</div></div>`).join('')}
        </div>
        <div style="margin-top:8px">${refTable}</div>
      </div>

      <div class="insp-section">
        <h3>MPM 与率失真决策</h3>
        <div class="mpm-line">
          left_mode=${leftMode}（${b.avail_flags.L ? '左块已定' : '不可用→DC=2'}） ·
          top_mode=${topMode}（${b.avail_flags.T ? '上块已定' : '不可用→DC=2'}） ·
          <b>MPM=${b.mpm}</b> → 模式比特 ${b.mode === b.mpm ? 1 : 4}
        </div>
        <div style="margin-top:8px;max-height:268px;overflow:auto;border:1px solid var(--line-soft);border-radius:8px">
          <table class="cand-table">
            <thead><tr><th>模式</th><th>SATD</th><th>bit</th><th>J=SATD+λ·bit</th></tr></thead>
            <tbody>${candRows}</tbody>
          </table>
        </div>
        <div class="matrix-note">λ=${r.lambda}；同 J 取最小模式号。RDO 最优为模式 ${b.rdo_mode}（J=${b.rdo_cost}）${b.locked ? `，本块被锁定为 ${b.mode} 覆盖` : ''}。</div>
      </div>

      <div class="insp-section">
        <h3>单块模式锁定（级联更新下游）</h3>
        ${b.locked ? `<div class="lock-status">当前锁定：模式 ${b.lock_mode} · ${esc(ENG.MODE_CN[b.lock_mode])}（下游块的参考像素与 MPM 都会随重算更新）</div>` : ''}
        <div class="lock-box">
          <select class="sel" id="lockModeSelect">${lockOptions}</select>
          <button class="btn tiny primary" type="button" data-act="lock">锁定</button>
          ${b.locked ? '<button class="btn tiny ghost" type="button" data-act="unlock">解锁</button>' : ''}
        </div>
        <div class="btn-row">
          <button class="btn tiny" type="button" data-act="lock-rdo">锁定为 RDO 最优 (${b.rdo_mode})</button>
        </div>
      </div>

      <div class="insp-section">
        <h3>闭环变换重构流水线</h3>
        ${matrices}
        ${changeLine}
      </div>`;
  }

  function orig4Arr(r, b) {
    const out = new Array(16);
    const x0 = b.bx * 4, y0 = b.by * 4;
    for (let yy = 0; yy < 4; yy++) for (let xx = 0; xx < 4; xx++) {
      out[yy * 4 + xx] = r.orig[(y0 + yy) * r.width + (x0 + xx)];
    }
    return out;
  }
  function orig4(r, b) { return orig4Arr(r, b); }

  function renderAll() {
    renderTopStats();
    renderSliceList();
    populateSliceFilterSelect();
    renderBlockTable();
    renderInspector();
    renderStage();
  }

  // ---------- 选择 / 绘制交互 ----------
  function blockFromEvent(e) {
    const rect = overCanvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width * state.image.width;
    const y = (e.clientY - rect.top) / rect.height * state.image.height;
    const bx = Math.floor(x / 4), by = Math.floor(y / 4);
    if (bx < 0 || by < 0 || bx >= state.image.width / 4 || by >= state.image.height / 4) return null;
    return { bx, by };
  }

  function selectBlock(bx, by) {
    state.selected = { bx, by };
    state.candMode = null;
    renderInspector();
    renderBlockTable();
    renderOverlay();
  }

  function paintMBAt(bx, by) {
    const mbx = bx >> 2, mby = by >> 2;
    const MBW = state.image.width >> 4;
    const idx = mby * MBW + mbx;
    if (state.configRaw.mb_slices[idx] === state.paintSlice) return;
    state.configRaw.mb_slices[idx] = state.paintSlice;
    scheduleRecompute();
    renderSliceList();
    populateSliceFilterSelect();
  }

  // ---------- 导出 ----------
  function exportJSON(debug) {
    if (!state.report) return;
    const stamp = EXP.timestamp();
    const base = `intra-report_${state.report.width}x${state.report.height}_qp${state.report.qp}_${stamp}`;
    if (debug) {
      const text = JSON.stringify(EXP.buildDebugJSON(state.report, state.diffStats), null, 2);
      EXP.downloadText(base + '_debug.json', text, 'application/json');
      showBanner('已导出完整调试 JSON（含 9 模式候选、参考值与变更标记）', 'ok');
    } else {
      const text = EXP.reportToJSONText(state.report);
      EXP.downloadText(base + '.json', text, 'application/json');
      showBanner('已导出 spec §6 逐块 JSON', 'ok');
    }
  }
  function exportPGM() {
    if (!state.report) return;
    const stamp = EXP.timestamp();
    const bytes = EXP.reconstructedPGMBytes(state.report);
    EXP.downloadBytes(`intra-recon_${state.report.width}x${state.report.height}_qp${state.report.qp}_${stamp}.pgm`, bytes, 'image/x-portable-graymap');
    showBanner('已导出重构 8 位 P5 PGM', 'ok');
  }
  function exportConfig() {
    if (!state.configRaw) return;
    EXP.downloadText(`intra-config_${state.image.width}x${state.image.height}_${EXP.timestamp()}.json`,
      JSON.stringify(state.configRaw, null, 2), 'application/json');
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    $('btnLoadSample').addEventListener('click', () => { try { loadSample(); } catch (e) { showBanner('样例加载失败：' + e.message); } });
    $('btnPickPgm').addEventListener('click', () => $('pgmInput').click());
    $('pgmInput').addEventListener('change', (e) => handlePgmFile(e.target.files[0]));
    $('btnImportConfig').addEventListener('click', () => $('configInput').click());
    $('configInput').addEventListener('change', (e) => handleConfigFile(e.target.files[0]));
    $('btnExportConfig').addEventListener('click', exportConfig);
    $('btnExportJson').addEventListener('click', () => exportJSON(false));
    $('btnExportDebug').addEventListener('click', () => exportJSON(true));
    $('btnExportPgm').addEventListener('click', exportPGM);

    // 拖放
    const dz = $('dropzone');
    ['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
    dz.addEventListener('drop', (e) => { const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) handlePgmFile(f); });
    dz.addEventListener('click', (e) => { if (!e.target.closest('button')) $('pgmInput').click(); });
    stage.addEventListener('dragover', (e) => e.preventDefault());
    stage.addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) handlePgmFile(f); });

    // QP / lambda
    const qpRange = $('qpRange'), qpNum = $('qpNum'), lambdaNum = $('lambdaNum');
    function setQP(v) {
      let q = parseInt(v, 10);
      if (!Number.isInteger(q)) return;
      q = Math.max(0, Math.min(51, q));
      state.configRaw.qp = q;
      qpRange.value = String(q); qpNum.value = String(q);
      updateQpNote();
      scheduleRecompute();
    }
    qpRange.addEventListener('input', () => setQP(qpRange.value));
    qpNum.addEventListener('input', () => { if (qpNum.value !== '') setQP(qpNum.value); });
    qpNum.addEventListener('blur', () => { qpNum.value = String(state.configRaw.qp); updateQpNote(); });
    lambdaNum.addEventListener('input', () => {
      let v = parseInt(lambdaNum.value, 10);
      if (!Number.isInteger(v) || v < 0) return;
      state.configRaw.lambda = v;
      scheduleRecompute();
    });

    // 视图 tabs
    document.querySelectorAll('#viewTabs .tab').forEach((t) => {
      t.addEventListener('click', () => {
        state.view = t.dataset.view;
        document.querySelectorAll('#viewTabs .tab').forEach((x) => x.classList.toggle('active', x === t));
        renderStage();
        renderBlockTable();
      });
    });

    // 叠加开关
    const bindChk = (id, key, after) => $(id).addEventListener('change', (e) => {
      state.overlays[key] = e.target.checked;
      if (after) after(); else renderOverlay();
    });
    bindChk('chkGrid', 'grid');
    bindChk('chkMb', 'mb');
    bindChk('chkSlice', 'slice');
    bindChk('chkMode', 'mode');
    bindChk('chkZ', 'z');
    bindChk('chkRef', 'ref');
    $('chkCascade').addEventListener('change', (e) => {
      state.showDiff = e.target.checked;
      if (state.report) {
        if (state.showDiff && state.prevReport) state.diffStats = ENG.annotateDiff(state.prevReport, state.report);
        else if (!state.showDiff) { for (const b of state.report.blocks) b.change = 0; state.diffStats = null; }
        renderStage(); renderBlockTable(); renderInspector();
      }
    });

    // 缩放
    $('zoomIn').addEventListener('click', () => zoomBy(1.25));
    $('zoomOut').addEventListener('click', () => zoomBy(1 / 1.25));
    $('zoomFit').addEventListener('click', () => { fitScale(); resizeCanvases(); renderStage(); });
    stage.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12); }
    }, { passive: false });
    window.addEventListener('resize', () => { if (state.fitMode && state.image) { fitScale(); resizeCanvases(); renderStage(); } });
    if (typeof ResizeObserver !== 'undefined') {
      let raf = 0;
      new ResizeObserver(() => {
        if (!state.image || !state.fitMode) return;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => { fitScale(); resizeCanvases(); renderStage(); });
      }).observe(stage);
    }

    // Slice 模式分段
    document.querySelectorAll('#sliceModeSeg .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.sliceMode = btn.dataset.sliceMode;
        document.querySelectorAll('#sliceModeSeg .seg-btn').forEach((x) => x.classList.toggle('active', x === btn));
        renderSliceList();
        renderOverlay();
      });
    });
    $('sliceList').addEventListener('click', (e) => {
      const row = e.target.closest('.slice-row');
      if (!row) return;
      const id = row.dataset.sliceId;
      if (state.sliceMode === 'view') {
        state.sliceFilter = id === 'all' ? 'all' : Number(id);
        state.blockSliceFilter = state.sliceFilter === 'all' ? 'all' : state.sliceFilter;
        $('blockSliceFilter').value = state.blockSliceFilter === 'all' ? '' : String(state.blockSliceFilter);
        renderSliceList(); renderOverlay(); renderBlockTable();
      } else {
        state.paintSlice = Number(id);
        $('paintSliceId').value = String(state.paintSlice);
        renderSliceList();
      }
    });
    $('btnAddPaintSlice').addEventListener('click', () => {
      const v = parseInt($('paintSliceId').value, 10);
      if (!Number.isInteger(v) || v < 0) { showBanner('请输入非负整数 Slice ID'); return; }
      state.paintSlice = v;
      state.sliceMode = 'paint';
      document.querySelectorAll('#sliceModeSeg .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.sliceMode === 'paint'));
      renderSliceList();
    });
    $('paintSliceId').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnAddPaintSlice').click(); });
    $('btnResetSlices').addEventListener('click', () => {
      if (!state.initialConfigRaw) return;
      state.configRaw.mb_slices = JSON.parse(JSON.stringify(state.initialConfigRaw.mb_slices));
      scheduleRecompute();
      renderSliceList(); populateSliceFilterSelect();
      showBanner('Slice 地图已重置为载入时的配置', 'info');
    });

    // 块表筛选
    $('blockSliceFilter').addEventListener('change', (e) => {
      state.blockSliceFilter = e.target.value === '' ? 'all' : Number(e.target.value);
      state.sliceFilter = state.blockSliceFilter;
      renderSliceList(); renderBlockTable(); renderOverlay();
    });
    $('blockSearch').addEventListener('input', (e) => { state.blockSearch = e.target.value; renderBlockTable(); });
    blockTbody.addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-k]');
      if (!tr) return;
      const [bx, by] = tr.dataset.k.split(',').map(Number);
      selectBlock(bx, by);
    });

    // 画布指针
    overCanvas.addEventListener('pointermove', (e) => {
      const b = blockFromEvent(e);
      const key = b ? `${b.bx},${b.by}` : '';
      const hk = state.hover ? `${state.hover.bx},${state.hover.by}` : '';
      if (key === hk) return;
      state.hover = b;
      renderOverlay();
    });
    overCanvas.addEventListener('pointerleave', () => { state.hover = null; renderOverlay(); });
    overCanvas.addEventListener('click', (e) => {
      const b = blockFromEvent(e);
      if (!b) return;
      if (state.sliceMode === 'paint') { paintMBAt(b.bx, b.by); }
      else { selectBlock(b.bx, b.by); }
    });

    // 检查器事件委托
    inspectorBody.addEventListener('click', (e) => {
      const cand = e.target.closest('[data-cand]');
      if (cand) { state.candMode = Number(cand.dataset.cand); renderInspector(); return; }
      const actEl = e.target.closest('[data-act]');
      if (!actEl || !state.selected) return;
      const act = actEl.dataset.act;
      const { bx, by } = state.selected;
      if (act === 'lock') {
        const m = Number($('lockModeSelect').value);
        lockBlock(bx, by, m);
      } else if (act === 'unlock') {
        unlockBlock(bx, by);
      } else if (act === 'lock-rdo') {
        const b = state.report.blocksByBi[by * (state.report.width >> 2) + bx];
        lockBlock(bx, by, b.rdo_mode);
      }
    });
  }

  // ---------- 对外动作 / API ----------
  function lockBlock(bx, by, mode) {
    if (!state.configRaw) return;
    if (!state.configRaw.locked_modes || typeof state.configRaw.locked_modes !== 'object') state.configRaw.locked_modes = {};
    state.configRaw.locked_modes[`${bx},${by}`] = mode;
    state.candMode = null;
    recompute();
    // 锁定失败时 recompute 已弹 banner 且 report 未更新；成功则刷新检查器
    if (state.report && state.selected && state.selected.bx === bx && state.selected.by === by) renderInspector();
  }
  function unlockBlock(bx, by) {
    if (!state.configRaw.locked_modes) return;
    delete state.configRaw.locked_modes[`${bx},${by}`];
    state.candMode = null;
    recompute();
    renderInspector();
  }
  function setQP(q) {
    const qv = Math.max(0, Math.min(51, parseInt(q, 10) || 0));
    state.configRaw.qp = qv;
    $('qpNum').value = String(qv);
    $('qpRange').value = String(qv);
    updateQpNote();
    scheduleRecompute();
  }
  function setLambda(l) {
    const v = Math.max(0, parseInt(l, 10) || 0);
    state.configRaw.lambda = v;
    $('lambdaNum').value = String(v);
    scheduleRecompute();
  }
  function setSliceFilter(id) {
    state.sliceFilter = id;
    state.blockSliceFilter = id;
    $('blockSliceFilter').value = id === 'all' ? '' : String(id);
    renderSliceList(); renderBlockTable(); renderOverlay();
  }

  window.IntraLab = {
    engine: ENG, pgm: PGM, config: CFG, exporter: EXP, samples: SAMPLES,
    state,
    loadSample,
    loadPgmBytes: (bytes, name) => { const img = PGM.loadPGM(bytes); handlePgmFile(new File([bytes], name || 'upload.pgm', { type: 'image/x-portable-graymap' })); },
    loadConfigObject: (obj) => { state.configRaw = obj; state.initialConfigRaw = JSON.parse(JSON.stringify(obj)); syncControlsFromConfig(); renderSliceList(); populateSliceFilterSelect(); recompute(); },
    setQP, setLambda, setSliceFilter,
    selectBlock, lockBlock, unlockBlock,
    resetSlices: () => $('btnResetSlices').click(),
    setView: (v) => { state.view = v; document.querySelectorAll('#viewTabs .tab').forEach((x) => x.classList.toggle('active', x.dataset.view === v)); renderStage(); renderBlockTable(); },
    run: recompute,
    getReport: () => state.report,
    getJSONText: () => EXP.reportToJSONText(state.report),
    getPGMBytes: () => EXP.reconstructedPGMBytes(state.report),
    exportJSON: () => exportJSON(false),
    exportPGM
  };

  // ---------- 启动：自动载入官方样例 ----------
  bindEvents();
  try {
    loadSample();
    console.log('[IntraModeLab] 样例已载入，引擎与页面就绪。window.IntraLab 暴露调试 API。');
  } catch (e) {
    showBanner('初始化失败：' + (e && e.stack ? e.stack : e));
    console.error(e);
  }
})();
