/* 分区背光校片台 —— 应用层：导入 / 约束编辑 / 求解调度 / 预览与图表 / 导出 */
(function () {
  'use strict';
  const BS = window.BacklightSolver;
  if (!BS) { document.body.innerHTML = '<p style="padding:24px">solver.js 加载失败。</p>'; return; }

  const $ = (id) => document.getElementById(id);
  const fmt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString('zh-CN') : '—');
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  /* ---------------- 主题 ---------------- */
  const root = document.documentElement;
  function effectiveTheme() {
    const t = root.getAttribute('data-theme');
    if (t === 'light' || t === 'dark') return t;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('bs-theme'); } catch (e) { /* 存储不可用 */ }
    if (saved === 'light' || saved === 'dark') root.setAttribute('data-theme', saved);
    $('btn-theme').addEventListener('click', () => {
      const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try { localStorage.setItem('bs-theme', next); } catch (e) { /* ignore */ }
      redrawAllCharts();
    });
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (!root.getAttribute('data-theme')) redrawAllCharts();
    });
  }
  function chartColors() {
    const cs = getComputedStyle(root);
    const v = (n, d) => (cs.getPropertyValue(n) || d).trim();
    const dark = effectiveTheme() === 'dark';
    return {
      dark,
      zones: dark ? ['#338ced', '#e76624', '#00a888', '#d28e05']
                  : ['#257de0', '#f47230', '#00a888', '#e09a00'],
      grid: v('--chart-grid', '#e6eaf1'),
      axis: v('--chart-axis', '#c3cad8'),
      text: v('--chart-text', '#66707f'),
      accent: v('--accent', '#4f46e5'),
      cap: v('--cap', '#c2780a'),
      crit: v('--crit', '#c62f31'),
      surface: v('--surface', '#ffffff'),
      cursor: v('--chart-cursor', 'rgba(79,70,229,.55)'),
    };
  }
  const zoneColor = (z) => chartColors().zones[z];

  /* ---------------- 全局状态 ---------------- */
  const state = {
    model: null,
    sourceName: '',
    solution: null,      // { res, sim, weightedMax }
    stale: false,
    solving: false,
    reach: null,
    conflictFrame: null,
    frame: 0,
    pixel: 0,
    hoverPixel: -1,
    errMetric: 'abs',
    weightedMax: 1,
    playing: false,
    playTimer: null,
  };

  /* ---------------- 轻提示 / 横幅 ---------------- */
  let toastTimer = null;
  function showToast(msg, ms) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms || 2600);
  }
  function showNotice(text, isError, ms) {
    const b = $('notice-banner');
    $('notice-text').textContent = text;
    b.style.background = isError ? 'var(--crit-soft)' : '';
    b.style.borderColor = isError ? 'color-mix(in srgb, var(--crit) 38%, transparent)' : '';
    b.style.color = isError ? 'var(--crit-text)' : '';
    b.hidden = false;
    clearTimeout(b._timer);
    if (ms) b._timer = setTimeout(() => { b.hidden = true; }, ms);
  }
  $('notice-close').addEventListener('click', () => { $('notice-banner').hidden = true; });

  function showConflict(f) {
    state.conflictFrame = f;
    const m = state.model;
    const fr = m.frames[f];
    $('conflict-title').textContent = `首个不可达帧：第 ${f + 1} 帧（帧索引 ${f}）`;
    const locks = Object.keys(fr.locks).length ? JSON.stringify(fr.locks) : '无锁';
    const rc = state.reach ? state.reach.reachCounts : [];
    $('conflict-detail').textContent =
      `该帧 power=${fr.power}，锁档 ${locks}，在“首帧从 (0,0,0,0) 起、相邻帧每区至多差 1 档”的约束下无法从第 0 帧到达。` +
      `可达状态数传播：第 ${f} 帧为 ${rc[f] ?? '—'} 个${f > 0 ? `（第 ${f - 1} 帧 ${rc[f - 1] ?? '—'} 个）` : ''}。` +
      `请提高 power、解除或移动冲突锁档后重新求解。`;
    $('conflict-banner').hidden = false;
  }
  function hideConflict() { $('conflict-banner').hidden = true; }
  $('btn-conflict-goto').addEventListener('click', () => {
    if (state.conflictFrame == null) return;
    seekFrame(state.conflictFrame);
    const details = $('table-details');
    details.open = true;
    const row = $('frame-tbody').querySelector(`tr[data-f="${state.conflictFrame}"]`);
    if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });

  /* ---------------- 数据集载入 ---------------- */
  async function loadRepoSample() {
    // file:// 下浏览器禁止 fetch 本地 JSON，直接使用 index.html 内联的同一份样片
    if (location.protocol === 'file:') {
      const embedded = $('builtin-sample');
      if (embedded && embedded.textContent.trim()) {
        return loadRawText(embedded.textContent, '内置样片（与 samples/backlight-slew.json 相同）');
      }
    }
    try {
      const resp = await fetch('samples/backlight-slew.json', { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const text = await resp.text();
      return loadRawText(text, 'samples/backlight-slew.json');
    } catch (e) {
      const el = $('builtin-sample');
      if (el && el.textContent.trim()) {
        return loadRawText(el.textContent, '内置样片（与 samples/backlight-slew.json 相同）');
      }
      showNotice('无法载入样片：' + e.message, true, 6000);
      return false;
    }
  }

  async function loadRawText(text, name) {
    let raw;
    try { raw = JSON.parse(text); }
    catch (e) { showNotice('JSON 解析失败：' + e.message, true, 7000); return false; }
    const norm = BS.normalizeRaw(raw);
    if (norm.errors.length) {
      showNotice('导入被拒绝，数据不符合格式：\n' +
        norm.errors.slice(0, 8).map((e, i) => `${i + 1}. ${e}`).join('\n') +
        (norm.errors.length > 8 ? `\n…共 ${norm.errors.length} 条` : ''), true, 9000);
      return false;
    }
    const m = norm.model;
    state.model = m;
    state.sourceName = name;
    state.solution = null;
    state.stale = false;
    state.solving = false;
    state.reach = null;
    state.conflictFrame = null;
    state.frame = 0;
    state.pixel = 0;
    state.hoverPixel = -1;
    state.errMetric = 'abs';
    stopPlay();
    $('error-metric-seg').querySelectorAll('.seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.metric === 'abs'));
    hideConflict();
    renderDatasetChips();
    buildFrameTable();
    syncFrameEditor();
    syncTransport();
    renderInspector();
    renderPixelViews();
    renderResultCard();
    updateExportState();
    state.reach = BS.reachability(m);
    updateFeasBadge();
    redrawAllCharts();
    if (norm.warnings.length) showNotice('已导入，但有提示：\n' + norm.warnings.slice(0, 4).join('\n'), false, 7000);
    await runSolve();
    return true;
  }

  function renderDatasetChips() {
    const m = state.model;
    const el = $('dataset-chips');
    if (!m) { el.innerHTML = ''; return; }
    el.innerHTML =
      `<span class="chip"><span class="chip-k">源文件</span><b title="${escapeHtml(state.sourceName)}">${escapeHtml(state.sourceName)}</b></span>` +
      `<span class="chip"><span class="chip-k">分辨率</span><b>${m.width}×${m.height}</b></span>` +
      `<span class="chip"><span class="chip-k">像素</span><b>${fmt(m.n)}</b></span>` +
      `<span class="chip"><span class="chip-k">帧</span><b>${m.frames.length}</b></span>` +
      `<span class="chip"><span class="chip-k">权重组</span><b>${m.profiles.length}/8</b></span>` +
      `<span class="chip"><span class="chip-k">累计像素帧</span><b>${fmt(m.n * m.frames.length)}</b></span>`;
  }

  /* ---------------- 约束编辑 ---------------- */
  function setPower(f, rawVal, sourceEl) {
    const v = Number(rawVal);
    if (!Number.isInteger(v) || v < 0 || v > 20) {
      showToast('power 必须是 0–20 的整数');
      if (sourceEl) sourceEl.value = state.model.frames[f].power;
      syncFrameEditor();
      return;
    }
    state.model.frames[f].power = v;
    onConstraintsChanged();
  }
  function setLock(f, z, val) {
    const fr = state.model.frames[f];
    if (val === '') delete fr.locks[z];
    else fr.locks[z] = Number(val);
    onConstraintsChanged();
  }
  function onConstraintsChanged() {
    state.solution = null;
    state.stale = true;
    state.weightedMax = 1;
    syncFrameEditor();
    renderInspector();
    renderPixelViews();
    renderResultCard();
    updateExportState();
    updateFrameTableCells();
    updateFeasBadge();
    redrawAllCharts();
    scheduleReachability();
  }

  let reachTimer = null;
  function scheduleReachability() {
    clearTimeout(reachTimer);
    reachTimer = setTimeout(() => {
      if (!state.model) return;
      state.reach = BS.reachability(state.model);
      if (!state.reach.feasible) {
        showConflict(state.reach.firstFrame);
        seekFrame(state.reach.firstFrame);
      } else {
        state.conflictFrame = null;
        hideConflict();
      }
      updateFeasBadge();
      renderResultCard();
      redrawAllCharts();
    }, 160);
  }

  $('btn-solve').addEventListener('click', () => runSolve());

  /* ---------------- 求解 ---------------- */
  async function runSolve() {
    if (!state.model || state.solving) return;
    state.solving = true;
    updateSolveButton();
    updateFeasBadge();
    renderResultCard();
    const track = $('progress-track');
    const bar = $('progress-bar');
    track.hidden = false;
    bar.style.width = '2%';
    const t0 = performance.now();
    let res;
    try {
      res = await BS.solve(state.model, {
        yieldEvery: 24,
        onProgress: (p) => { bar.style.width = (4 + p * 96).toFixed(1) + '%'; },
      });
    } catch (err) {
      console.error(err);
      showNotice('求解器异常：' + (err && err.message ? err.message : err), true, 8000);
      track.hidden = true;
      state.solving = false;
      updateSolveButton();
      updateExportState();
      updateFeasBadge();
      return;
    }
    const wallMs = performance.now() - t0;
    state.solving = false;
    updateSolveButton();
    updateExportState();

    if (!res.ok) {
      state.solution = null;
      state.stale = false;
      state.reach = BS.reachability(state.model);
      showConflict(res.firstFrame);
      seekFrame(res.firstFrame);
      renderInspector(); renderPixelViews(); renderResultCard();
      updateFrameTableCells(); updateFeasBadge(); redrawAllCharts();
      bar.style.width = '100%';
      setTimeout(() => { track.hidden = true; }, 600);
      showToast(`第 ${res.firstFrame + 1} 帧不可达，未生成解`);
      return;
    }

    const sim = BS.simulate(state.model, res.levels);
    let wmax = 0;
    for (let i = 0; i < sim.pixelWeighted.length; i++) if (sim.pixelWeighted[i] > wmax) wmax = sim.pixelWeighted[i];
    state.solution = { res, sim, weightedMax: wmax || 1 };
    state.weightedMax = wmax || 1;
    state.stale = false;
    state.conflictFrame = null;
    hideConflict();
    bar.style.width = '100%';
    setTimeout(() => { track.hidden = true; }, 500);

    syncFrameEditor();
    renderInspector();
    renderPixelViews();
    renderResultCard();
    updateExportState();
    updateFrameTableCells();
    updateFeasBadge();
    redrawAllCharts();
    showToast(`全局最优已求出：C=${fmt(res.totalWeightedError)}，S=${fmt(res.totalLevelSum)}，${res.solveMs.toFixed(0)} ms（墙钟 ${wallMs.toFixed(0)} ms）`);
  }

  function updateSolveButton() {
    const b = $('btn-solve');
    b.disabled = !state.model || state.solving;
    $('solve-label').textContent = state.solving ? '求解中…' : '求解全片最优';
    b.classList.toggle('is-busy', state.solving);
  }
  function updateExportState() {
    const ready = !!state.solution && !state.solving;
    $('btn-dl-levels').disabled = !ready;
    $('btn-dl-errors').disabled = !ready;
  }
  function updateFeasBadge() {
    const b = $('feas-badge');
    if (!state.model) { b.className = 'badge badge-muted'; b.textContent = '等待数据'; return; }
    if (state.solving) { b.className = 'badge badge-info is-pulsing'; b.textContent = '正在精确求解…'; return; }
    if (state.conflictFrame != null) {
      b.className = 'badge badge-crit';
      b.textContent = `第 ${state.conflictFrame + 1} 帧不可达`;
    } else if (state.solution) {
      b.className = 'badge badge-ok';
      b.textContent = `全局最优 · ${state.model.frames.length} 帧`;
    } else if (state.stale) {
      b.className = 'badge badge-warn';
      b.textContent = '约束已修改 · 待重新求解';
    } else {
      b.className = 'badge badge-warn';
      b.textContent = '约束可行 · 待求解';
    }
  }
  function renderResultCard() {
    const badge = $('opt-badge');
    const sol = state.solution;
    if (state.solving) { badge.className = 'badge badge-info is-pulsing'; badge.textContent = '求解中'; }
    else if (state.conflictFrame != null) { badge.className = 'badge badge-crit'; badge.textContent = '不可达'; }
    else if (sol) { badge.className = 'badge badge-ok'; badge.textContent = '全局最优'; }
    else if (state.stale) { badge.className = 'badge badge-warn'; badge.textContent = '结果已作废'; }
    else { badge.className = 'badge badge-muted'; badge.textContent = '未求解'; }

    if (sol) {
      $('stat-c').textContent = fmt(sol.res.totalWeightedError);
      $('stat-s').textContent = fmt(sol.res.totalLevelSum);
      $('stat-ms').textContent = sol.res.solveMs < 1000
        ? sol.res.solveMs.toFixed(0) + ' ms' : (sol.res.solveMs / 1000).toFixed(2) + ' s';
      $('stat-lex').textContent = '字典序最小';
      $('stat-lex').classList.add('small');
    } else {
      $('stat-c').textContent = '—';
      $('stat-s').textContent = '—';
      $('stat-ms').textContent = '—';
      $('stat-lex').textContent = '—';
      $('stat-lex').classList.remove('small');
    }
  }

  /* ---------------- 帧运输 ---------------- */
  function seekFrame(f) {
    const F = state.model ? state.model.frames.length : 0;
    if (!F) return;
    state.frame = clamp(f, 0, F - 1);
    syncTransport();
    syncFrameEditor();
    renderPixelViews();
    renderInspector();
    updateTableCurrent();
    redrawAllCharts();
  }
  function syncTransport() {
    const F = state.model ? state.model.frames.length : 0;
    const sl = $('frame-slider');
    sl.max = Math.max(0, F - 1);
    sl.value = state.frame;
    $('frame-readout').textContent = `第 ${state.frame + 1} / ${F} 帧`;
    $('preview-frame-label').textContent = `第 ${state.frame + 1} / ${F} 帧`;
    const play = $('btn-play');
    play.setAttribute('aria-label', state.playing ? '暂停' : '播放');
    play.querySelector('.ico-play').hidden = state.playing;
    play.querySelector('.ico-pause').hidden = !state.playing;
  }
  function stopPlay() {
    state.playing = false;
    if (state.playTimer) { clearInterval(state.playTimer); state.playTimer = null; }
    syncTransport();
  }
  function togglePlay() {
    if (!state.model) return;
    if (state.playing) { stopPlay(); return; }
    if (state.frame >= state.model.frames.length - 1) seekFrame(0);
    state.playing = true;
    syncTransport();
    const interval = Number($('play-speed').value) || 120;
    state.playTimer = setInterval(() => {
      if (state.frame >= state.model.frames.length - 1) { stopPlay(); return; }
      seekFrame(state.frame + 1);
    }, interval);
  }

  /* ---------------- 像素预览画布 ---------------- */
  const HEAT_STOPS = [
    [0.00, [20, 24, 31]], [0.25, [74, 31, 36]], [0.50, [140, 47, 51]],
    [0.72, [201, 63, 63]], [0.88, [240, 118, 74]], [1.00, [255, 179, 71]],
  ];
  function heatColor(t) {
    t = clamp(t, 0, 1);
    for (let i = 1; i < HEAT_STOPS.length; i++) {
      if (t <= HEAT_STOPS[i][0]) {
        const [t0, c0] = HEAT_STOPS[i - 1];
        const [t1, c1] = HEAT_STOPS[i];
        const k = (t - t0) / (t1 - t0 || 1);
        return [
          Math.round(c0[0] + (c1[0] - c0[0]) * k),
          Math.round(c0[1] + (c1[1] - c0[1]) * k),
          Math.round(c0[2] + (c1[2] - c0[2]) * k),
        ];
      }
    }
    return HEAT_STOPS[HEAT_STOPS.length - 1][1];
  }
  const offscreen = document.createElement('canvas');
  const offCtx = offscreen.getContext('2d');

  function paintPixelCanvas(canvas, kind) {
    const m = state.model;
    if (!m) return;
    const W = m.width, H = m.height, n = m.n, f = state.frame;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = canvas.clientWidth || 200;
    const bw = Math.max(1, Math.round(cssW * dpr));
    const bh = Math.max(1, Math.round(bw * H / W));
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    const ctx = canvas.getContext('2d');

    offscreen.width = W; offscreen.height = H;
    const img = offCtx.createImageData(W, H);
    const data = img.data;
    const sol = state.solution;
    const base = f * n;
    for (let p = 0; p < n; p++) {
      let r, g, b;
      if (kind === 'target') {
        const v = Math.round(m.frames[f].y[p] / 80 * 255);
        r = g = b = v;
      } else if (kind === 'sim') {
        const c = sol ? sol.sim.codes[base + p] : 18;
        const v = sol ? Math.round(c / 80 * 255) : 22;
        r = g = b = v;
      } else {
        if (!sol) { r = 20; g = 24; b = 31; }
        else if (state.errMetric === 'abs') {
          const t = sol.sim.pixelAbs[base + p] / 80;
          [r, g, b] = heatColor(t);
        } else {
          const t = sol.sim.pixelWeighted[base + p] / (state.weightedMax || 1);
          [r, g, b] = heatColor(t);
        }
      }
      const i = p * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
    offCtx.putImageData(img, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, bw, bh);
    ctx.drawImage(offscreen, 0, 0, bw, bh);

    const cw = bw / W, ch = bh / H;
    if (cw >= 9) {
      ctx.strokeStyle = 'rgba(255,255,255,0.10)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 1; x < W; x++) { ctx.moveTo(Math.round(x * cw) + .5, 0); ctx.lineTo(Math.round(x * cw) + .5, bh); }
      for (let y = 1; y < H; y++) { ctx.moveTo(0, Math.round(y * ch) + .5); ctx.lineTo(bw, Math.round(y * ch) + .5); }
      ctx.stroke();
    }
    const markCell = (p, color, lw) => {
      const px = p % W, py = (p - px) / W;
      ctx.lineWidth = lw;
      ctx.strokeStyle = color;
      ctx.strokeRect(px * cw + lw / 2, py * ch + lw / 2, cw - lw, ch - lw);
    };
    if (state.hoverPixel >= 0 && state.hoverPixel < n && state.hoverPixel !== state.pixel) {
      markCell(state.hoverPixel, 'rgba(255,255,255,0.45)', Math.max(1.5, dpr));
    }
    if (state.pixel >= 0 && state.pixel < n) {
      const lw = Math.max(2, 2 * dpr);
      markCell(state.pixel, 'rgba(0,0,0,0.85)', lw + 2 * dpr);
      markCell(state.pixel, '#ffffff', lw);
    }
  }
  function renderPixelViews() {
    if (!state.model) return;
    paintPixelCanvas($('cv-target'), 'target');
    paintPixelCanvas($('cv-sim'), 'sim');
    paintPixelCanvas($('cv-error'), 'error');
    $('sim-msg').hidden = !!state.solution;
    $('err-msg').hidden = !!state.solution;
    const note = $('error-scale-note');
    const hi = $('err-leg-hi');
    if (state.errMetric === 'abs') {
      note.textContent = '|c−y| · 0–80';
      hi.textContent = '80';
    } else {
      note.textContent = 'w·|c−y| · 归一化热力';
      hi.textContent = fmt(state.weightedMax);
    }
  }
  function pixelFromEvent(canvas, e) {
    const m = state.model;
    if (!m) return -1;
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    if (x < 0 || y < 0 || x >= 1 || y >= 1) return -1;
    return Math.floor(y * m.height) * m.width + Math.floor(x * m.width);
  }
  ['cv-target', 'cv-sim', 'cv-error'].forEach((id) => {
    const cv = $(id);
    cv.addEventListener('pointermove', (e) => {
      const p = pixelFromEvent(cv, e);
      if (p !== state.hoverPixel) { state.hoverPixel = p; renderPixelViews(); }
    });
    cv.addEventListener('pointerleave', () => { state.hoverPixel = -1; renderPixelViews(); });
    cv.addEventListener('click', (e) => {
      const p = pixelFromEvent(cv, e);
      if (p < 0) return;
      state.pixel = p;
      renderPixelViews();
      renderInspector();
      if (window.matchMedia('(max-width: 1180px)').matches) {
        document.querySelector('.inspector-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  });

  /* ---------------- 像素检查器 ---------------- */
  function renderInspector() {
    const body = $('inspector-body');
    const m = state.model;
    if (!m) { body.innerHTML = '<p class="hint">尚未导入数据。</p>'; return; }
    const f = state.frame, p = state.pixel;
    $('pixel-label').textContent = `p${p} · (${p % m.width}, ${Math.floor(p / m.width)})`;
    const sol = state.solution;
    if (!sol) { body.innerHTML = '<p class="hint">求解完成后，这里显示该像素四个区的档位贡献、B、黑位下限与实际码。</p>'; return; }
    const d = BS.pixelDetail(m, f, p, sol.res.levels);
    const C = chartColors();
    const rows = d.terms.map((t, z) => {
      const pct = d.B > 0 ? (t / d.B) * 100 : 0;
      return `<div class="contrib-row">
        <span class="c-name"><span class="zone-dot" style="background:${C.zones[z]}"></span>区${z}·L${d.levels[z]}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${pct.toFixed(1)}%;background:${C.zones[z]}"></span></span>
        <span class="contrib-val">${d.profile[z]}×${d.levels[z]}=${t}</span>
      </div>`;
    }).join('');
    const diffCls = d.absDiff === 0 ? 'is-zero' : 'is-diff';
    const signed = d.signedDiff > 0 ? `（+${d.signedDiff}）` : d.signedDiff < 0 ? `（${d.signedDiff}）` : '';
    body.innerHTML =
      `<div class="pi-title"><span>权重组 <b>g=${d.group}</b>，系数 [${d.profile.join(', ')}]</span>` +
      `<span>误差权重 <b>w=${d.weight}</b></span></div>` +
      rows +
      `<div class="pi-metrics">
        <div class="metric"><span class="k">背光量 B = Σ q·L</span><span class="v">${d.B}</span></div>
        <div class="metric"><span class="k">黑位下限 ⌈B/8⌉</span><span class="v">${d.floor}</span></div>
        <div class="metric"><span class="k">目标码 y</span><span class="v">${d.target}</span></div>
        <div class="metric"><span class="k">实际显示码 c</span><span class="v">${d.code}</span></div>
        <div class="metric"><span class="k">码差 |c−y|${signed}</span><span class="v ${diffCls}">${d.absDiff}</span></div>
        <div class="metric"><span class="k">加权误差 w·|d|</span><span class="v">${fmt(d.weightedError)}</span></div>
      </div>
      <div class="pi-formula">c = clamp(y=${d.target}, lo=${d.floor}, B=${d.B}) = ${d.code}</div>`;
  }

  /* ---------------- 图表框架 ---------------- */
  const tipEl = $('chart-tooltip');
  function positionTip(e) {
    const w = tipEl.offsetWidth || 200, h = tipEl.offsetHeight || 80;
    let x = e.clientX + 14, y = e.clientY + 14;
    if (x + w > window.innerWidth - 8) x = e.clientX - w - 14;
    if (y + h > window.innerHeight - 8) y = e.clientY - h - 14;
    tipEl.style.left = Math.max(8, x) + 'px';
    tipEl.style.top = Math.max(8, y) + 'px';
  }
  function createChart(canvas, drawFn, tipHtml) {
    const cv = { canvas, layout: null, hover: -1 };
    function redraw() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return;
      const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
      if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h); // 每次重绘先清屏，避免旧状态文字/标记残留
      cv.layout = drawFn(ctx, w, h, cv);
    }
    canvas.addEventListener('pointermove', (e) => {
      if (!cv.layout) return;
      cv.hover = hitFrame(e, cv.layout);
      redraw();
      if (cv.hover >= 0 && tipHtml) {
        tipEl.innerHTML = tipHtml(cv.hover);
        tipEl.hidden = false;
        positionTip(e);
      } else { tipEl.hidden = true; }
    });
    canvas.addEventListener('pointerleave', () => { cv.hover = -1; tipEl.hidden = true; redraw(); });
    canvas.addEventListener('click', (e) => {
      const f = hitFrame(e, cv.layout);
      if (f >= 0) seekFrame(f);
    });
    new ResizeObserver(() => requestAnimationFrame(redraw)).observe(canvas);
    return { redraw, cv };
  }
  function hitFrame(e, layout) {
    if (!layout || !layout.canvas) return -1;
    const rect = layout.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x < layout.l - 4 || x > layout.l + layout.pw + 4) return -1;
    const F = layout.F;
    if (F <= 1) return 0;
    const t = clamp((x - layout.l) / layout.pw, 0, 1);
    return Math.round(t * (F - 1));
  }

  const FONT_MONO = '10px "ui-monospace", "SF Mono", Consolas, "Roboto Mono", monospace';
  const FONT_SANS = 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

  function drawAxes(ctx, w, h, opts) {
    const C = chartColors();
    const m = { l: 42, r: 14, t: 12, b: 22 };
    m.pw = w - m.l - m.r;
    m.ph = h - m.t - m.b;
    m.F = opts.F;
    m.canvas = opts.canvas;
    const X = (f) => (m.F <= 1 ? m.l + m.pw / 2 : m.l + (f / (m.F - 1)) * m.pw);
    const Y = (v) => m.t + m.ph * (1 - v / opts.yMax);
    ctx.font = FONT_MONO;
    ctx.textBaseline = 'middle';
    for (const tick of opts.ticks) {
      const y = Y(tick);
      ctx.strokeStyle = C.grid;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(m.l, Math.round(y) + .5); ctx.lineTo(m.l + m.pw, Math.round(y) + .5); ctx.stroke();
      ctx.fillStyle = C.text;
      ctx.textAlign = 'right';
      ctx.fillText(String(tick), m.l - 7, y);
    }
    ctx.strokeStyle = C.axis;
    ctx.beginPath(); ctx.moveTo(m.l, m.t + m.ph + .5); ctx.lineTo(m.l + m.pw, m.t + m.ph + .5); ctx.stroke();
    // x 轴帧标签
    const nLabels = Math.min(8, m.F);
    ctx.textAlign = 'center';
    ctx.fillStyle = C.text;
    const seen = new Set();
    for (let i = 0; i < nLabels; i++) {
      const f = nLabels === 1 ? 0 : Math.round((i * (m.F - 1)) / (nLabels - 1));
      if (seen.has(f)) continue;
      seen.add(f);
      ctx.fillText(String(f + 1), X(f), h - 8);
    }
    return { ...m, X, Y, C };
  }
  function drawFrameMarkers(ctx, L, layout, cv, C) {
    const { X, Y, F } = layout;
    // 冲突帧
    if (state.conflictFrame != null && state.conflictFrame < F) {
      const x = X(state.conflictFrame);
      ctx.save();
      ctx.strokeStyle = C.crit; ctx.lineWidth = 1.4; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(x, layout.t); ctx.lineTo(x, layout.t + layout.ph); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = C.crit; ctx.font = `700 10px ${FONT_SANS}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText('不可达', x, 1);
    }
    // 悬停线
    if (cv.hover >= 0 && cv.hover !== state.frame) {
      const x = X(cv.hover);
      ctx.strokeStyle = C.axis; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(x, layout.t); ctx.lineTo(x, layout.t + layout.ph); ctx.stroke();
      ctx.setLineDash([]);
    }
    // 当前帧游标
    const xc = X(state.frame);
    ctx.strokeStyle = C.cursor; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(xc, layout.t); ctx.lineTo(xc, layout.t + layout.ph); ctx.stroke();
  }
  function drawPlaceholder(ctx, layout, msg) {
    const C = layout.C;
    ctx.fillStyle = C.text;
    ctx.font = `12px ${FONT_SANS}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(msg, layout.l + layout.pw / 2, layout.t + layout.ph / 2);
  }

  /* ---- 图 1：四区档位轨迹 ---- */
  const chartLevels = createChart($('cv-levels'), function drawLevels(ctx, w, h, cv) {
    const m = state.model;
    if (!m) return { F: 0, l: 0, pw: 0, canvas: $('cv-levels') };
    const layout = drawAxes(ctx, w, h, { F: m.frames.length, yMax: 5, ticks: [0, 1, 2, 3, 4, 5], canvas: $('cv-levels') });
    const C = layout.C, F = m.frames.length;
    drawFrameMarkers(ctx, null, layout, cv, C);
    const sol = state.solution;
    if (sol) {
      const L = sol.res.levels;
      for (let z = 0; z < 4; z++) {
        ctx.strokeStyle = C.zones[z];
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        ctx.beginPath();
        for (let f = 0; f < F; f++) {
          const x = layout.X(f), y = layout.Y(L[f * 4 + z]);
          if (f === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
        if (F <= 80) {
          ctx.fillStyle = C.zones[z];
          for (let f = 0; f < F; f++) {
            ctx.beginPath(); ctx.arc(layout.X(f), layout.Y(L[f * 4 + z]), 2.6, 0, Math.PI * 2); ctx.fill();
          }
        }
      }
      // 锁档空心环
      for (let f = 0; f < F; f++) {
        const locks = m.frames[f].locks;
        for (const key of Object.keys(locks)) {
          const z = Number(key);
          const v = locks[key];
          ctx.beginPath(); ctx.arc(layout.X(f), layout.Y(v), 5, 0, Math.PI * 2);
          ctx.strokeStyle = C.zones[z]; ctx.lineWidth = 1.8; ctx.stroke();
        }
      }
      // 当前帧点
      for (let z = 0; z < 4; z++) {
        const x = layout.X(state.frame), y = layout.Y(L[state.frame * 4 + z]);
        ctx.beginPath(); ctx.arc(x, y, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = C.zones[z]; ctx.fill();
        ctx.lineWidth = 1.6; ctx.strokeStyle = C.surface; ctx.stroke();
      }
    } else {
      drawPlaceholder(ctx, layout, state.conflictFrame != null ? '当前约束无解：见上方不可达帧提示' : '修改约束后请重新求解');
      // 仍画出锁档位置（约束可见）
      for (let f = 0; f < F; f++) {
        const locks = m.frames[f].locks;
        for (const key of Object.keys(locks)) {
          const z = Number(key);
          ctx.beginPath(); ctx.arc(layout.X(f), layout.Y(locks[key]), 4.5, 0, Math.PI * 2);
          ctx.strokeStyle = C.zones[z]; ctx.lineWidth = 1.6; ctx.stroke();
        }
      }
    }
    return layout;
  }, function levelsTip(f) {
    const m = state.model, C = chartColors(), sol = state.solution;
    let rows = '';
    for (let z = 0; z < 4; z++) {
      const lv = sol ? sol.res.levels[f * 4 + z] : '—';
      const lk = m.frames[f].locks[z];
      rows += `<div class="tip-row"><span class="tip-dot" style="background:${C.zones[z]}"></span>区${z}：<b>${lv}</b>${lk !== undefined ? `<span class="tip-muted">锁${lk}</span>` : ''}</div>`;
    }
    const sum = sol ? sol.res.frameLevelSum[f] : '—';
    return `<div class="tip-title">第 ${f + 1} / ${m.frames.length} 帧</div>${rows}
      <div class="tip-row tip-muted">ΣL=${sum} · power=${m.frames[f].power}</div>`;
  });

  /* ---- 图 2：档位和 vs power ---- */
  const chartSum = createChart($('cv-sum'), function drawSum(ctx, w, h, cv) {
    const m = state.model;
    if (!m) return { F: 0, l: 0, pw: 0, canvas: $('cv-sum') };
    const layout = drawAxes(ctx, w, h, { F: m.frames.length, yMax: 20, ticks: [0, 5, 10, 15, 20], canvas: $('cv-sum') });
    const C = layout.C, F = m.frames.length;
    drawFrameMarkers(ctx, null, layout, cv, C);
    const slot = layout.pw / F;
    const barW = Math.max(1, Math.min(14, slot * 0.62));
    const sol = state.solution;
    if (sol) {
      for (let f = 0; f < F; f++) {
        const v = sol.res.frameLevelSum[f];
        const x = layout.X(f);
        const y = layout.Y(v);
        ctx.fillStyle = f === state.frame ? C.accent : C.accent;
        ctx.globalAlpha = f === state.frame ? 1 : 0.72;
        const rx = x - barW / 2;
        ctx.fillRect(rx, y, barW, layout.Y(0) - y);
      }
      ctx.globalAlpha = 1;
    }
    // power 限额虚线（约束始终绘制）
    ctx.save();
    ctx.strokeStyle = C.cap; ctx.lineWidth = 1.7; ctx.setLineDash([5, 3]);
    ctx.beginPath();
    for (let f = 0; f < F; f++) {
      const x = layout.X(f), y = layout.Y(m.frames[f].power);
      if (f === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
    if (F <= 80) {
      ctx.fillStyle = C.cap;
      for (let f = 0; f < F; f++) {
        ctx.beginPath(); ctx.arc(layout.X(f), layout.Y(m.frames[f].power), 2.2, 0, Math.PI * 2); ctx.fill();
      }
    }
    if (!sol) drawPlaceholder(ctx, layout, '求解后显示档位和');
    return layout;
  }, function sumTip(f) {
    const m = state.model, sol = state.solution;
    const s = sol ? sol.res.frameLevelSum[f] : '—';
    const over = sol && sol.res.frameLevelSum[f] > m.frames[f].power;
    return `<div class="tip-title">第 ${f + 1} / ${m.frames.length} 帧</div>
      <div class="tip-row">档位和 ΣL：<b>${s}</b></div>
      <div class="tip-row tip-muted">限额 power：${m.frames[f].power}${over ? ' · 超限!' : ''}</div>`;
  });

  /* ---- 图 3：逐帧加权误差 ---- */
  function niceCeil(v) {
    if (v <= 0) return 1;
    if (v <= 10) return Math.ceil(v);
    const pow = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / pow;
    const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return step * pow;
  }
  const chartErr = createChart($('cv-error-chart'), function drawErr(ctx, w, h, cv) {
    const m = state.model;
    if (!m) return { F: 0, l: 0, pw: 0, canvas: $('cv-error-chart') };
    const sol = state.solution;
    let yMax = 1, mx = 0;
    if (sol) { for (const v of sol.sim.frameWeighted) if (v > mx) mx = v; yMax = niceCeil(mx); }
    const ticks = yMax <= 10 ? [0, yMax / 2, yMax] : [0, yMax / 4, yMax / 2, 3 * yMax / 4, yMax];
    const layout = drawAxes(ctx, w, h, { F: m.frames.length, yMax, ticks: ticks.map((t) => Math.round(t * 10) / 10), canvas: $('cv-error-chart') });
    const C = layout.C, F = m.frames.length;
    drawFrameMarkers(ctx, null, layout, cv, C);
    if (sol) {
      const slot = layout.pw / F;
      const barW = Math.max(1, Math.min(14, slot * 0.62));
      for (let f = 0; f < F; f++) {
        const v = sol.sim.frameWeighted[f];
        const x = layout.X(f), y = layout.Y(v);
        ctx.fillStyle = C.accent;
        ctx.globalAlpha = f === state.frame ? 1 : 0.7;
        ctx.fillRect(x - barW / 2, y, barW, layout.Y(0) - y);
      }
      ctx.globalAlpha = 1;
      if (mx === 0) {
        ctx.fillStyle = C.text;
        ctx.font = `12px ${FONT_SANS}`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('全片各帧加权误差均为 0', layout.l + layout.pw / 2, layout.t + layout.ph / 2);
      }
    } else {
      drawPlaceholder(ctx, layout, '求解后显示逐帧误差');
    }
    return layout;
  }, function errTip(f) {
    const m = state.model, sol = state.solution;
    if (!sol) return `<div class="tip-title">第 ${f + 1} 帧</div><div class="tip-row tip-muted">尚未求解</div>`;
    return `<div class="tip-title">第 ${f + 1} / ${m.frames.length} 帧</div>
      <div class="tip-row">加权误差：<b>${fmt(sol.sim.frameWeighted[f])}</b></div>
      <div class="tip-row tip-muted">码差总和 ${fmt(sol.sim.frameAbs[f])} · 最大单点 ${sol.sim.frameMaxAbs[f]}</div>`;
  });

  function redrawAllCharts() {
    chartLevels.redraw();
    chartSum.redraw();
    chartErr.redraw();
  }

  /* ---------------- 逐帧表格 ---------------- */
  function lockOptionsHtml(v) {
    let s = '<option value="">自动（不锁）</option>';
    for (let i = 0; i <= 5; i++) {
      s += `<option value="${i}"${Number(v) === i ? ' selected' : ''}>锁 ${i}</option>`;
    }
    return s;
  }
  function buildFrameTable() {
    const tb = $('frame-tbody');
    const F = state.model.frames.length;
    tb.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (let f = 0; f < F; f++) {
      const fr = state.model.frames[f];
      const tr = document.createElement('tr');
      tr.dataset.f = String(f);
      tr.innerHTML =
        `<td class="f-idx">${f + 1}</td>` +
        `<td><input type="number" min="0" max="20" step="1" class="t-power" value="${fr.power}" aria-label="第${f + 1}帧 power"></td>` +
        [0, 1, 2, 3].map((z) =>
          `<td><select class="t-lock" data-z="${z}" aria-label="第${f + 1}帧 区${z}锁档">${lockOptionsHtml(fr.locks[z])}</select></td>`
        ).join('') +
        `<td class="lv-cell cell-muted">—</td>` +
        `<td class="err-cell cell-muted">—</td>`;
      tr.addEventListener('click', (e) => {
        if (e.target.closest('input,select,button')) return;
        seekFrame(f);
      });
      frag.appendChild(tr);
    }
    tb.appendChild(frag);
    $('table-count').textContent = `共 ${F} 帧 · 点击行跳转`;
  }
  $('frame-tbody').addEventListener('change', (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    const f = Number(tr.dataset.f);
    if (e.target.classList.contains('t-power')) setPower(f, e.target.value, e.target);
    else if (e.target.classList.contains('t-lock')) setLock(f, Number(e.target.dataset.z), e.target.value);
  });
  function updateFrameTableCells() {
    const sol = state.solution;
    const rows = $('frame-tbody').querySelectorAll('tr');
    rows.forEach((tr) => {
      const f = Number(tr.dataset.f);
      const lvTd = tr.children[6];
      const errTd = tr.children[7];
      if (sol) {
        const lv = [0, 1, 2, 3].map((z) => sol.res.levels[f * 4 + z]).join(' ');
        lvTd.textContent = lv;
        lvTd.classList.remove('cell-muted');
        errTd.textContent = fmt(sol.sim.frameWeighted[f]);
        errTd.classList.remove('cell-muted');
      } else {
        lvTd.textContent = '—';
        errTd.textContent = '—';
        lvTd.classList.add('cell-muted');
        errTd.classList.add('cell-muted');
      }
    });
    updateTableCurrent();
  }
  function updateTableCurrent() {
    $('frame-tbody').querySelectorAll('tr').forEach((tr) => {
      tr.classList.toggle('current', Number(tr.dataset.f) === state.frame);
    });
  }

  /* ---------------- 当前帧约束编辑器 + 图例 ---------------- */
  function buildLockGridAndLegend() {
    const grid = $('lock-grid');
    const legend = $('zone-legend');
    for (let z = 0; z < 4; z++) {
      const item = document.createElement('div');
      item.className = 'lock-item';
      item.innerHTML =
        `<span class="zone-dot" style="background:var(--z${z})"></span>` +
        `<span class="zone-name">区 ${z}</span>` +
        `<select id="lock-z${z}" aria-label="区${z}锁档">${lockOptionsHtml(undefined)}</select>`;
      grid.appendChild(item);
      $(`lock-z${z}`).addEventListener('change', (e) => setLock(state.frame, z, e.target.value));

      const dot = document.createElement('span');
      dot.className = 'lg-dot';
      dot.style.background = `var(--z${z})`;
      const lab = document.createElement('span');
      lab.innerHTML = `区${z}`;
      legend.appendChild(dot);
      legend.appendChild(lab);
    }
  }
  function syncFrameEditor() {
    const m = state.model;
    if (!m) return;
    const f = state.frame, fr = m.frames[f];
    $('constraint-frame-label').textContent = `第 ${f + 1} / ${m.frames.length} 帧`;
    const pi = $('input-power');
    if (document.activeElement !== pi) pi.value = fr.power;
    for (let z = 0; z < 4; z++) {
      const sel = $(`lock-z${z}`);
      if (document.activeElement !== sel) sel.value = fr.locks[z] === undefined ? '' : String(fr.locks[z]);
    }
    const sl = $('solved-levels');
    const sol = state.solution;
    if (sol) {
      sl.innerHTML = `<span class="sl-label">求解档位</span>` +
        [0, 1, 2, 3].map((z) =>
          `<span class="lv-chip"><span class="zone-dot" style="background:${zoneColor(z)}"></span>${sol.res.levels[f * 4 + z]}</span>`
        ).join('') +
        `<span class="sl-label" style="margin-left:auto">Σ=${sol.res.frameLevelSum[f]} / ${fr.power}</span>`;
    } else {
      sl.innerHTML = '<span class="solved-empty">当前约束下尚无有效解 —— 修改后点击「求解全片最优」</span>';
    }
  }
  $('input-power').addEventListener('change', (e) => setPower(state.frame, e.target.value, e.target));

  /* ---------------- 导出 ---------------- */
  function downloadJSON(filename, obj) {
    const text = JSON.stringify(obj, null, 2);
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast(`已下载 ${filename}`);
  }
  function sourceBlock(m) {
    return {
      width: m.width, height: m.height, pixelCount: m.n,
      frameCount: m.frames.length, profileCount: m.profiles.length,
      profiles: m.profiles.map((q) => q.slice()),
      profile_map: Array.from(m.profileMap),
      weights: Array.from(m.weights),
    };
  }
  function constraintsBlock(m) {
    return {
      power: m.frames.map((f) => f.power),
      locks: m.frames.map((f) => {
        const o = {};
        for (const k of Object.keys(f.locks)) o[String(k)] = f.locks[k];
        return o;
      }),
    };
  }
  function buildLevelsExport() {
    const m = state.model, sol = state.solution;
    return {
      schema: 'backlight-levels/v1',
      tool: '分区背光校片台',
      exportedAt: new Date().toISOString(),
      source: sourceBlock(m),
      rules: {
        zoneCount: 4, levelRange: [0, 5], startLevels: [0, 0, 0, 0],
        slewPerZonePerFrame: 1,
        backlight: 'B = sum_z profile[group(p)][z] * level[f][z]',
        blackFloor: 'ceil(B/8)',
        displayCode: 'clamp(y, ceil(B/8), B)',
        objectiveOrder: ['weightedAbsCodeError', 'levelSum', 'lexicographicFrameZone'],
      },
      objective: {
        weightedAbsCodeError: sol.res.totalWeightedError,
        levelSum: sol.res.totalLevelSum,
        solveMs: Math.round(sol.res.solveMs),
        optimal: true,
      },
      constraints: constraintsBlock(m),
      levels: m.frames.map((_, f) => [0, 1, 2, 3].map((z) => sol.res.levels[f * 4 + z])),
      frames: m.frames.map((fr, f) => ({
        frame: f,
        levels: [0, 1, 2, 3].map((z) => sol.res.levels[f * 4 + z]),
        levelSum: sol.res.frameLevelSum[f],
        power: fr.power,
        locks: constraintsBlock(m).locks[f],
        frameWeightedError: sol.sim.frameWeighted[f],
      })),
    };
  }
  function buildErrorsExport() {
    const m = state.model, sol = state.solution, sim = sol.sim;
    return {
      schema: 'backlight-frame-errors/v1',
      tool: '分区背光校片台',
      exportedAt: new Date().toISOString(),
      source: sourceBlock(m),
      objective: {
        totalWeightedAbsCodeError: sol.res.totalWeightedError,
        totalAbsCodeError: sim.frameAbs.reduce((a, b) => a + b, 0),
      },
      frames: m.frames.map((fr, f) => {
        const base = f * m.n;
        return {
          frame: f,
          power: fr.power,
          locks: constraintsBlock(m).locks[f],
          weightedError: sim.frameWeighted[f],
          absCodeError: sim.frameAbs[f],
          maxAbsDiff: sim.frameMaxAbs[f],
          pixelErrors: Array.from(sim.pixelAbs.subarray(base, base + m.n)),
          weightedPixelErrors: Array.from(sim.pixelWeighted.subarray(base, base + m.n)),
        };
      }),
    };
  }
  $('btn-dl-levels').addEventListener('click', () => {
    if (!state.solution) { showToast('请先求解，再下载档位'); return; }
    downloadJSON('backlight-levels.json', buildLevelsExport());
  });
  $('btn-dl-errors').addEventListener('click', () => {
    if (!state.solution) { showToast('请先求解，再下载逐帧误差'); return; }
    downloadJSON('backlight-frame-errors.json', buildErrorsExport());
  });

  /* ---------------- 导入控件 / 拖放 ---------------- */
  $('btn-import').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) await readFile(file);
    e.target.value = '';
  });
  $('btn-load-sample').addEventListener('click', () => loadRepoSample());
  async function readFile(file) {
    if (!/\.json$/i.test(file.name) && file.type !== 'application/json') {
      showNotice('请选择 .json 格式的灰阶序列文件。', true, 5000);
      return;
    }
    try {
      const text = await file.text();
      await loadRawText(text, file.name);
    } catch (err) {
      showNotice('读取文件失败：' + err.message, true, 6000);
    }
  }
  const overlay = $('drop-overlay');
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); dragDepth++; overlay.hidden = false; } });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', (e) => {
    if (hasFiles(e)) { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) overlay.hidden = true; }
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0; overlay.hidden = true;
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) await readFile(file);
  });

  /* ---------------- 运输控件 / 键盘 / 误差分段 ---------------- */
  $('btn-first').addEventListener('click', () => seekFrame(0));
  $('btn-last').addEventListener('click', () => seekFrame(state.model ? state.model.frames.length - 1 : 0));
  $('btn-prev').addEventListener('click', () => seekFrame(state.frame - 1));
  $('btn-next').addEventListener('click', () => seekFrame(state.frame + 1));
  $('btn-play').addEventListener('click', togglePlay);
  $('frame-slider').addEventListener('input', (e) => { stopPlay(); seekFrame(Number(e.target.value)); });
  $('play-speed').addEventListener('change', () => { if (state.playing) { stopPlay(); togglePlay(); } });
  $('error-metric-seg').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    state.errMetric = b.dataset.metric;
    $('error-metric-seg').querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    renderPixelViews();
  });
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || e.target.isContentEditable) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); seekFrame(state.frame - (e.shiftKey ? 10 : 1)); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seekFrame(state.frame + (e.shiftKey ? 10 : 1)); }
    else if (e.key === ' ' || e.code === 'Space') {
      if (tag === 'button') return; // 让按钮自己处理空格
      e.preventDefault(); togglePlay();
    }
  });

  /* ---------------- 启动 ---------------- */
  function init() {
    initTheme();
    buildLockGridAndLegend();
    updateSolveButton();
    updateExportState();
    updateFeasBadge();
    // 像素画布随容器尺寸重绘；图表各自带 ResizeObserver
    let rq = null;
    const schedulePixelRedraw = () => { cancelAnimationFrame(rq); rq = requestAnimationFrame(renderPixelViews); };
    window.addEventListener('resize', schedulePixelRedraw);
    ['cv-target', 'cv-sim', 'cv-error'].forEach((id) => new ResizeObserver(schedulePixelRedraw).observe($(id)));
    loadRepoSample();
  }
  init();

  // 供自动化验证使用的调试句柄
  window.__BS_APP__ = { state, runSolve, loadRawText, BS };
})();
