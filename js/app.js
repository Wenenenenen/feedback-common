/*
 * Voxel Lantern Stream —— 页面交互层
 * 依赖 js/core.js（window.VLCore）。对外暴露：
 *   window.VL          —— 引擎实例（loadJSON/step/goto/runAll/getCell/exportRGB ...）
 *   window.VLCore      —— 核心工厂与 benchmarkData/benchmarkRun
 *   window.__VL_APP__  —— 页面级辅助（sync/loadText/runBenchmarkUI/doExport ...）
 */
'use strict';
(function () {
  const Core = window.VLCore;
  const engine = Core.createEngine();
  window.VL = engine;

  const $ = (id) => document.getElementById(id);
  const els = {
    fileInput: $('file-input'), btnImport: $('btn-import'), btnSample: $('btn-sample'),
    btnBench: $('btn-bench'), btnExport: $('btn-export'),
    datasetName: $('dataset-name'), datasetStats: $('dataset-stats'), perfBadge: $('perf-badge'),
    sliceAxis: $('slice-axis'), sliceLayer: $('slice-layer'), sliceLayerVal: $('slice-layer-val'),
    gain: $('display-gain'), gainVal: $('display-gain-val'), onlySelected: $('slice-only-selected'),
    canvasWrap: $('canvas-wrap'), canvas: $('slice-canvas'), canvasEmpty: $('canvas-empty'),
    inspector: $('inspector'), inspectorMode: $('inspector-mode'),
    exportChunk: $('export-chunk'), exportScale8: $('export-scale8'), exportInfo: $('export-info'),
    btnExport2: $('btn-export-2'),
    btnFirst: $('btn-first'), btnPrev: $('btn-prev'), btnPlay: $('btn-play'), btnNext: $('btn-next'),
    btnLast: $('btn-last'), btnRunAll: $('btn-run-all'), playSpeed: $('play-speed'),
    scrub: $('scrub'), stepReadout: $('step-readout'), eventDesc: $('event-desc'),
    stepChanges: $('step-changes'),
    ledgerCount: $('ledger-count'), ledgerTiming: $('ledger-timing'),
    ledgerFilter: $('ledger-filter'), ledgerOnlyChanged: $('ledger-only-changed'),
    ledgerScroll: $('ledger-scroll'), ledgerInner: $('ledger-inner'), ledgerRows: $('ledger-rows'),
    chunkList: $('chunk-list'), chunkCount: $('chunk-count'),
    benchCard: $('bench-card'), benchReport: $('bench-report'), benchVerdict: $('bench-verdict'),
    toast: $('toast'),
  };

  const ROW_H = 34;
  const app = {
    sourceName: '',
    selectedChunk: null,
    pin: null,            // {key, at:[x,y,z]}
    hover: null,
    geom: null,
    playing: false,
    playTimer: null,
    filtered: [],         // [{e}]
    ledgerDataLen: -1,
    chunkEls: new Map(),
    rafQueued: false,
    toastTimer: null,
  };
  window.__VL_APP__ = app;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function toast(msg, kind) {
    els.toast.textContent = msg;
    els.toast.className = 'toast' + (kind ? ' ' + kind : '');
    els.toast.hidden = false;
    clearTimeout(app.toastTimer);
    app.toastTimer = setTimeout(() => { els.toast.hidden = true; }, kind === 'error' ? 7000 : 3600);
  }
  app.toast = toast;

  // ---------------- 数据载入 ----------------
  function loadText(text, name) {
    engine.loadJSON(text);
    app.sourceName = name || '导入数据';
    const keys = engine.chunkKeys();
    app.selectedChunk = keys.includes('0,0,0') ? '0,0,0' : (keys[0] || null);
    if (els.exportChunk.value !== app.selectedChunk) els.exportChunk.value = app.selectedChunk || '';
    app.pin = chooseDefaultPin();
    app.hover = null;
    app.filtered = [];
    app.ledgerDataLen = -1;
    els.ledgerFilter.value = '';
    els.ledgerOnlyChanged.checked = false;
    els.benchCard.hidden = true;
    renderChunkList();
    populateExportSelect();
    refreshLedgerData();
    els.ledgerScroll.scrollTop = 0;
    syncAll();
    scheduleDraw();
  }
  app.loadText = loadText;

  function chooseDefaultPin() {
    let best = null, bestSum = -1;
    for (const key of engine.chunkKeys()) {
      const ch = engine.getChunk(key);
      if (!ch.loaded) continue;
      for (const i of ch.active) {
        const b = i * 3;
        const sum = ch.light[b] + ch.light[b + 1] + ch.light[b + 2];
        if (sum > bestSum) { bestSum = sum; best = { key, at: [i & 15, (i >> 4) & 15, i >> 8] }; }
      }
    }
    if (best) return best;
    const key = app.selectedChunk || engine.chunkKeys()[0];
    return key ? { key, at: [8, 8, 8] } : null;
  }

  async function loadSampleFromFile() {
    try {
      const resp = await fetch('samples/block-light.json', { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const text = await resp.text();
      loadText(text, 'samples/block-light.json');
      toast('已载入 samples/block-light.json');
    } catch (e) {
      const embedded = $('builtin-sample').textContent;
      loadText(embedded, '内置样例（与 samples/block-light.json 一致）');
      toast('通过内置样例载入（直接打开 file:// 时的兜底）');
    }
  }
  app.loadSample = loadSampleFromFile;

  async function handleFile(file) {
    if (!file) return;
    try {
      const text = await file.text();
      loadText(text, file.name);
      toast('已导入 ' + file.name + '（' + engine.summary().chunks + ' 区块 / ' + engine.events.length + ' 操作）', 'ok');
    } catch (e) {
      toast('导入失败：' + e.message, 'error');
    }
  }

  // ---------------- 导出 ----------------
  function doExport() {
    const key = els.exportChunk.value || app.selectedChunk;
    if (!key) { toast('没有可导出的区块', 'error'); return; }
    try {
      const scale8 = els.exportScale8.checked;
      const bytes = engine.exportRGB(key, { scale8 });
      window.__LAST_EXPORT__ = { key, scale8, length: bytes.length, bytes };
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'block-light_' + key.replace(/,/g, '_') + (scale8 ? '_8bit' : '_raw0-15') + '.rgb';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      const c = engine.getCell(key, [15, 3, 3]);
      els.exportInfo.innerHTML =
        '已导出区块 <b class="mono">' + esc(key) + '</b>：<b class="mono">' + bytes.length +
        '</b> 字节（' + (scale8 ? '8 位量化 ×17' : '裸灯值 0–15，每通道 1 字节') + '）。' +
        '抽查局部 [15,3,3] 偏移 2493 → RGB(' + c.light.join(',') + ')' +
        (scale8 ? ' / 字节(' + c.byte.join(',') + ')' : '') + '。';
      toast('已导出 ' + a.download + '（12288 字节）', 'ok');
    } catch (e) {
      toast('导出失败：' + e.message, 'error');
    }
  }
  app.doExport = doExport;

  function populateExportSelect() {
    const cur = els.exportChunk.value || app.selectedChunk;
    els.exportChunk.innerHTML = engine.chunkKeys().map((k) => {
      const ch = engine.getChunk(k);
      return '<option value="' + esc(k) + '">' + esc(k) + (ch.loaded ? '' : '（已卸载）') + '</option>';
    }).join('');
    if (engine.chunkKeys().includes(cur)) els.exportChunk.value = cur;
    else app.selectedChunk = els.exportChunk.value || null;
  }

  // ---------------- 区块列表 ----------------
  function renderChunkList() {
    app.chunkEls.clear();
    const keys = engine.chunkKeys().slice().sort((a, b) => {
      const pa = a.split(',').map(Number), pb = b.split(',').map(Number);
      return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
    });
    els.chunkList.innerHTML = '';
    for (const key of keys) {
      const ch = engine.getChunk(key);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chunk-tile' + (ch.loaded ? '' : ' unloaded') + (key === app.selectedChunk ? ' selected' : '');
      btn.dataset.key = key;
      btn.title = '区块 [' + key + '] · ' + (ch.loaded ? '已加载' : '已卸载') + ' · ' + ch.emitList.length + ' 个发光定义格';
      btn.innerHTML = '<span class="ct-key">[' + esc(key) + ']</span>' +
        '<span class="ct-meta"><i class="dot ' + (ch.loaded ? '' : 'off') + '"></i>' +
        ch.emitList.length + ' 发光格</span>';
      btn.addEventListener('click', () => selectChunk(key));
      btn.addEventListener('dblclick', () => { els.onlySelected.checked = true; scheduleDraw(); });
      els.chunkList.appendChild(btn);
      app.chunkEls.set(key, btn);
    }
  }

  function selectChunk(key) {
    app.selectedChunk = key;
    if (els.exportChunk.value !== key) els.exportChunk.value = key;
    for (const [k, el] of app.chunkEls) el.classList.toggle('selected', k === key);
    scheduleDraw();
    renderInspector();
  }
  app.selectChunk = selectChunk;

  function updateChunkTiles() {
    for (const [key, el] of app.chunkEls) {
      const ch = engine.getChunk(key);
      if (!ch) continue;
      el.classList.toggle('unloaded', !ch.loaded);
      el.classList.toggle('selected', key === app.selectedChunk);
      const dot = el.querySelector('.dot');
      if (dot) dot.className = 'dot ' + (ch.loaded ? '' : 'off');
    }
    let loaded = 0;
    for (const k of engine.chunkKeys()) if (engine.getChunk(k).loaded) loaded++;
    els.chunkCount.textContent = loaded + '/' + engine.chunks.size + ' 加载';
  }

  // ---------------- 切片绘制 ----------------
  function planeAxes(axis) {
    if (axis === 0) return { u: 1, v: 2 }; // 固定 x，平面 y-z
    if (axis === 1) return { u: 0, v: 2 }; // 固定 y，平面 x-z（样例接缝默认）
    return { u: 0, v: 1 };                 // 固定 z，平面 x-y
  }

  function drawSlice() {
    const cv = els.canvas;
    const wrap = els.canvasWrap;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const axis = +els.sliceAxis.value;
    const layer = +els.sliceLayer.value;
    const gain = parseFloat(els.gain.value);
    const { u, v } = planeAxes(axis);
    const onlySel = els.onlySelected.checked;

    let chunks = engine.chunkKeys().map((k) => engine.getChunk(k)).filter((c) => c.loaded);
    if (onlySel) chunks = chunks.filter((c) => c.key === app.selectedChunk);
    els.canvasEmpty.hidden = chunks.length > 0;
    if (!chunks.length) { cv.style.display = 'none'; app.geom = null; return; }
    cv.style.display = 'block';

    // 瓦片在平面两轴上的坐标栅格（支持不连续坐标）
    const uCoords = Array.from(new Set(chunks.map((c) => c.at[u]))).sort((a, b) => a - b);
    const vCoords = Array.from(new Set(chunks.map((c) => c.at[v]))).sort((a, b) => a - b);
    const uPos = new Map(uCoords.map((c, i) => [c, i]));
    const vPos = new Map(vCoords.map((c, i) => [c, i]));
    const nu = uCoords.length, nv = vCoords.length;

    const PAD_L = 30, PAD_T = 24, PAD_R = 14, PAD_B = 14;
    const GAP_X = 10, ROW_EXTRA = 20; // 行与行之间留出瓦片标签高度
    const availW = Math.max(240, wrap.clientWidth - 16);
    const availH = 600;
    let s = Math.floor(Math.min(
      (availW - PAD_L - PAD_R - GAP_X * (nu - 1)) / (16 * nu),
      (availH - PAD_T - PAD_B - ROW_EXTRA * (nv - 1)) / (16 * nv)
    ));
    s = Math.max(3, Math.min(s, 24));
    const tileW = 16 * s, tileH = 16 * s;
    const cssW = PAD_L + nu * tileW + GAP_X * (nu - 1) + PAD_R;
    const cssH = PAD_T + nv * tileH + ROW_EXTRA * (nv - 1) + PAD_B;

    cv.style.width = cssW + 'px';
    cv.style.height = cssH + 'px';
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = '#0a0d15';
    ctx.fillRect(0, 0, cssW, cssH);

    const tiles = [];
    ctx.font = '11px ui-monospace, Menlo, Consolas, monospace';
    ctx.textBaseline = 'alphabetic';
    for (const ch of chunks) {
      const col = uPos.get(ch.at[u]);
      const row = vPos.get(ch.at[v]);
      const ox = PAD_L + col * (tileW + GAP_X);
      const oy = PAD_T + row * (tileH + ROW_EXTRA);
      tiles.push({ ch, ox, oy, col, row });

      // 瓦片标签（位于本行瓦片上方的留白带内）
      ctx.fillStyle = ch.key === app.selectedChunk ? '#9cc0ff' : '#7e8db0';
      ctx.fillText('[' + ch.key + ']', ox, oy - 6);

      for (let rv = 0; rv < 16; rv++) {
        for (let ru = 0; ru < 16; ru++) {
          const lc = [0, 0, 0];
          lc[axis] = layer; lc[u] = ru; lc[v] = rv;
          const i = Core.cellIndex(lc[0], lc[1], lc[2]);
          const px = ox + ru * s, py = oy + rv * s;
          if (ch.solid[i]) {
            ctx.fillStyle = '#20232b';
            ctx.fillRect(px, py, s, s);
            if (s >= 7) {
              ctx.fillStyle = 'rgba(255,255,255,0.05)';
              ctx.fillRect(px + 1, py + 1, Math.max(1, s / 3), Math.max(1, s / 3));
            }
            continue;
          }
          const b = i * 3;
          const r = Math.min(255, Math.round(ch.light[b] * 17 * gain));
          const g = Math.min(255, Math.round(ch.light[b + 1] * 17 * gain));
          const bl = Math.min(255, Math.round(ch.light[b + 2] * 17 * gain));
          if (r || g || bl) {
            ctx.fillStyle = 'rgb(' + r + ',' + g + ',' + bl + ')';
            ctx.fillRect(px, py, s, s);
          }
        }
      }
      // 网格线（格子足够大时）
      if (s >= 9) {
        ctx.strokeStyle = 'rgba(255,255,255,0.07)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let k = 0; k <= 16; k++) {
          ctx.moveTo(ox + k * s + 0.5, oy); ctx.lineTo(ox + k * s + 0.5, oy + 16 * s);
          ctx.moveTo(ox, oy + k * s + 0.5); ctx.lineTo(ox + 16 * s, oy + k * s + 0.5);
        }
        ctx.stroke();
      }
      // 区块边框
      const selected = ch.key === app.selectedChunk;
      ctx.strokeStyle = selected ? 'rgba(122,162,255,0.95)' : 'rgba(140,170,255,0.4)';
      ctx.lineWidth = selected ? 2 : 1.4;
      ctx.strokeRect(ox - 0.5, oy - 0.5, 16 * s + 1, 16 * s + 1);
    }

    // 悬停 / 锁定高亮
    const hl = app.hover || app.pin;
    if (hl) {
      const t = tiles.find((t) => t.ch.key === hl.key);
      if (t) {
        const lc = hl.at;
        const ru = lc[u], rv = lc[v], la = lc[axis];
        if (la === layer && ru >= 0 && ru < 16 && rv >= 0 && rv < 16) {
          const px = t.ox + ru * s, py = t.oy + rv * s;
          ctx.strokeStyle = app.pin && (!app.hover || app.pin.key === app.hover.key) ? '#ffd166' : '#ffffff';
          ctx.lineWidth = 2;
          ctx.strokeRect(px + 1, py + 1, Math.max(2, s - 2), Math.max(2, s - 2));
        }
      }
    }

    app.geom = { tiles, s, axis, layer, u, v, cssW, cssH };
  }

  function cellFromEvent(ev) {
    const g = app.geom;
    if (!g) return null;
    const rect = els.canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
    for (const t of g.tiles) {
      const ru = Math.floor((mx - t.ox) / g.s);
      const rv = Math.floor((my - t.oy) / g.s);
      if (ru >= 0 && ru < 16 && rv >= 0 && rv < 16) {
        const lc = [0, 0, 0];
        lc[g.axis] = g.layer; lc[g.u] = ru; lc[g.v] = rv;
        return { key: t.ch.key, at: lc };
      }
    }
    return null;
  }

  function scheduleDraw() {
    if (app.rafQueued) return;
    app.rafQueued = true;
    requestAnimationFrame(() => { app.rafQueued = false; drawSlice(); renderInspector(); });
  }

  // ---------------- 探针 ----------------
  function renderInspector() {
    const cell = app.hover || app.pin;
    els.inspectorMode.textContent = app.hover ? '悬停预览' : (app.pin ? '已锁定' : '—');
    if (!cell) {
      els.inspector.innerHTML = '<div class="ins-empty">点击切片中的任意格子，查看它的坐标、发光、衰减与当前 RGB 光值。</div>';
      return;
    }
    const info = engine.getCell(cell.key, cell.at);
    if (!info) { els.inspector.innerHTML = '<div class="ins-empty">该格所在区块当前不可用。</div>'; return; }
    const sw = 'rgb(' + info.byte.join(',') + ')';
    const maxIn = Math.max(...info.light);
    els.inspector.innerHTML =
      '<div class="insp-grid">' +
      '<span class="k">区块 / 局部</span><span class="v">[' + esc(info.chunk) + '] · (' + info.at.join(',') + ')</span>' +
      '<span class="k">世界坐标</span><span class="v">(' + info.world.join(',') + ')</span>' +
      '<span class="k">当前光值 RGB</span><span class="v"><i class="insp-swatch" style="background:' + sw + '"></i>(' + info.light.join(',') + ') <span style="color:var(--text-faint)">/ 8bit (' + info.byte.join(',') + ')</span></span>' +
      '<span class="k">自身发光 emit</span><span class="v">(' + info.emit.join(',') + ')</span>' +
      '<span class="k">目标衰减 atten</span><span class="v">(' + info.atten.join(',') + ')</span>' +
      '<span class="k">实心格</span><span class="v">' + (info.solid ? '是（不发光、不传光）' : '否') + '</span>' +
      '</div>' +
      '<div class="insp-formula">L = max(emit, maxₙ max(0, Lₙ − atten<sub>本格</sub>))　|　当前通道最大值 ' + maxIn + ' / 15</div>';
  }

  // ---------------- 回放控制 ----------------
  function updateTransport() {
    const n = engine.events.length, p = engine.pos;
    els.scrub.max = n;
    if (!app.scrubDragging) els.scrub.value = p;
    els.stepReadout.textContent = '第 ' + p + ' / ' + n + ' 步';
    els.btnFirst.disabled = p === 0;
    els.btnPrev.disabled = p === 0;
    els.btnNext.disabled = p >= n;
    els.btnLast.disabled = p >= n;
    els.btnPlay.textContent = app.playing ? '⏸ 暂停' : (p >= n && n > 0 ? '▶ 重新播放' : '▶ 播放');
    const entry = p > 0 ? engine.entries[p - 1] : null;
    if (p === 0) {
      els.eventDesc.textContent = app.sourceName
        ? '初始帧：已按 chunks 定义加载全部 ' + engine.chunks.size + ' 个区块并完成首次六邻传播。'
        : '尚未加载数据';
    } else if (entry) {
      els.eventDesc.textContent = '#' + entry.i + ' ' + entry.label;
    }
    renderChangeBanner(entry);
  }

  function renderChangeBanner(entry) {
    if (!entry) {
      els.stepChanges.innerHTML = '<span class="hint">本步变化区块将列在这里（口径：前后都加载且光值变化）</span>';
      return;
    }
    if (!entry.chunks.length) {
      els.stepChanges.innerHTML = '<div class="change-row"><span class="change-title">本步（#' + entry.i + '）变化区块：</span>' +
        '<span class="change-empty">无 —— 前后都加载的区块光值均未变化</span></div>';
      return;
    }
    const chips = entry.chunks.map((c) =>
      '<span class="chunk-chip">[' + esc(c.key) + '] · ' + c.cells + ' 格变化</span>').join('');
    els.stepChanges.innerHTML = '<div class="change-row"><span class="change-title">本步（#' + entry.i + '）变化区块：</span>' + chips + '</div>';
  }

  function tick() {
    if (!app.playing) return;
    if (engine.pos >= engine.events.length) { pausePlay(); return; }
    engine.step();
    syncAll();
    const sps = +els.playSpeed.value;
    app.playTimer = setTimeout(tick, Math.max(4, Math.round(1000 / sps)));
  }
  function play() {
    if (!engine.events.length) { toast('请先导入数据', 'error'); return; }
    if (engine.pos >= engine.events.length) engine.goto(0);
    app.playing = true;
    els.btnPlay.textContent = '⏸ 暂停';
    clearTimeout(app.playTimer);
    app.playTimer = setTimeout(tick, 0);
  }
  function pausePlay() {
    app.playing = false;
    clearTimeout(app.playTimer);
    els.btnPlay.textContent = '▶ 播放';
  }
  function seekTo(k) {
    pausePlay();
    engine.goto(k);
    syncAll();
  }
  app.seekTo = seekTo;

  function runAllUI() {
    if (!engine.events.length) { toast('请先导入数据', 'error'); return; }
    pausePlay();
    const r = engine.runAll();
    refreshLedgerData(true);
    syncAll();
    els.ledgerScroll.scrollTop = els.ledgerScroll.scrollHeight;
    const ok = r.ms < 8000;
    els.ledgerTiming.textContent = '全量回放 ' + r.ms.toFixed(0) + ' ms（阈值 8000）';
    els.ledgerTiming.style.color = ok ? 'var(--ok)' : 'var(--bad)';
    els.perfBadge.hidden = false;
    els.perfBadge.className = 'chip chip-' + (ok ? 'ok' : 'bad');
    els.perfBadge.textContent = '2万步回放 ' + r.ms.toFixed(0) + 'ms / 8000ms ' + (ok ? '✓' : '✗');
    toast('全部回放完成：' + r.steps + ' 步，清单 ' + engine.entries.length + ' 条，耗时 ' + r.ms.toFixed(0) + ' ms', ok ? 'ok' : 'error');
    return r;
  }
  app.runAllUI = runAllUI;

  function runBenchmarkUI() {
    pausePlay();
    const data = Core.benchmarkData();
    engine.loadData(data);
    app.sourceName = '内置压测数据（4×4×4 空区块 + 20000 步开关）';
    app.selectedChunk = '0,0,0';
    app.pin = { key: '0,0,0', at: [8, 8, 8] };
    els.exportChunk.value = '0,0,0';
    els.ledgerFilter.value = '';
    els.ledgerOnlyChanged.checked = false;
    renderChunkList(); populateExportSelect();
    const r = engine.runAll();
    refreshLedgerData(true);

    let allBlack = true;
    for (const key of engine.chunkKeys()) {
      const ch = engine.getChunk(key);
      for (let b = 0; b < Core.RGB_BYTES; b++) if (ch.light[b]) { allBlack = false; break; }
      if (!allBlack) break;
    }
    let onlyLamp = true;
    for (const e of engine.entries) {
      if (e.chunks.length !== 1 || e.chunks[0].key !== '0,0,0') { onlyLamp = false; break; }
    }
    const lamp = engine.getCell([0, 0, 0], [8, 8, 8]);
    const pass = r.ms < 8000 && engine.entries.length === 20000 && allBlack && onlyLamp && lamp.light[0] === 0;
    const report = { ms: r.ms, steps: r.steps, ledger: engine.entries.length, allBlack, onlyLamp, lampLight: lamp.light, pass };
    window.__VL_BENCH_REPORT__ = report;

    els.benchCard.hidden = false;
    els.benchVerdict.className = 'badge ' + (pass ? 'pass' : 'fail');
    els.benchVerdict.textContent = pass ? '通过 ✓' : '未通过 ✗';
    els.benchReport.innerHTML =
      benchLine('回放核心耗时', r.ms.toFixed(1) + ' ms（要求 < 8000）', r.ms < 8000) +
      benchLine('操作 / 清单条数', r.steps + ' / ' + engine.entries.length, engine.entries.length === 20000) +
      benchLine('每步仅列灯区块 [0,0,0]', onlyLamp ? '是' : '否', onlyLamp) +
      benchLine('偶数步末帧全黑', allBlack ? '是' : '否', allBlack) +
      benchLine('末帧灯格 [8,8,8]', 'RGB(' + lamp.light.join(',') + ')', lamp.light[0] === 0);
    els.ledgerTiming.textContent = '压测回放 ' + r.ms.toFixed(0) + ' ms';
    els.ledgerTiming.style.color = r.ms < 8000 ? 'var(--ok)' : 'var(--bad)';
    els.perfBadge.hidden = false;
    els.perfBadge.className = 'chip chip-' + (r.ms < 8000 ? 'ok' : 'bad');
    els.perfBadge.textContent = '压测 ' + r.ms.toFixed(0) + 'ms / 8000ms ' + (r.ms < 8000 ? '✓' : '✗');
    syncAll();
    els.ledgerScroll.scrollTop = 0;
    toast(pass ? '压测通过：20000 步 ' + r.ms.toFixed(0) + 'ms，清单完整、末帧全黑' : '压测未通过，见报告', pass ? 'ok' : 'error');
  }
  app.runBenchmarkUI = runBenchmarkUI;

  function benchLine(k, v, ok) {
    return '<div class="bench-line"><span>' + esc(k) + '</span><span class="b-v" style="color:' + (ok ? 'var(--ok)' : 'var(--bad)') + '">' + esc(v) + '</span></div>';
  }

  // ---------------- 清单虚拟列表 ----------------
  function refreshLedgerData(force) {
    const q = els.ledgerFilter.value.trim();
    const onlyChanged = els.ledgerOnlyChanged.checked;
    const all = engine.entries.filter(Boolean);
    app.filtered = [];
    for (const e of all) {
      if (onlyChanged && e.chunks.length === 0) continue;
      if (q) {
        const hay = e.chunks.map((c) => c.key).join(',') + ' ' + e.label;
        if (!hay.includes(q)) continue;
      }
      app.filtered.push({ e });
    }
    app.ledgerDataLen = engine.entries.length;
    els.ledgerCount.textContent = engine.entries.length + ' 条' + (app.filtered.length !== engine.entries.length ? '（筛选 ' + app.filtered.length + '）' : '');
    els.ledgerInner.style.height = Math.max(ROW_H, app.filtered.length * ROW_H) + 'px';
    renderLedgerWindow();
  }

  function opClass(kind) { return 'op-' + kind; }
  function opText(kind) { return { load: '加载', unload: '卸载', set: '改格', remove: '删除' }[kind] || kind; }

  function renderLedgerWindow() {
    const scroll = els.ledgerScroll;
    const top = scroll.scrollTop;
    const viewH = scroll.clientHeight || 320;
    const start = Math.max(0, Math.floor(top / ROW_H) - 4);
    const end = Math.min(app.filtered.length, Math.ceil((top + viewH) / ROW_H) + 4);
    const curStep = engine.pos;
    let html = '';
    for (let i = start; i < end; i++) {
      const e = app.filtered[i].e;
      const chunksHtml = e.chunks.length
        ? e.chunks.map((c) => '[' + esc(c.key) + ']').join(' ')
        : '（无变化）';
      const cells = e.chunks.reduce((n, c) => n + c.cells, 0);
      html += '<button type="button" class="ledger-row' + (e.chunks.length === 0 ? ' no-change' : '') +
        (e.i === curStep ? ' current' : '') + '" data-step="' + e.i + '" style="top:' + (i * ROW_H) + 'px">' +
        '<span class="r-i">#' + e.i + '</span>' +
        '<span class="r-op ' + opClass(e.kind) + '">' + opText(e.kind) + '</span>' +
        '<span class="r-chunks">' + chunksHtml + '</span>' +
        '<span class="r-cells">' + (e.chunks.length ? cells + ' 格' : '—') + '</span>' +
        '</button>';
    }
    els.ledgerRows.innerHTML = html;
  }

  // ---------------- 总同步 ----------------
  function syncStatus() {
    const s = engine.summary();
    els.datasetName.textContent = app.sourceName || '未加载数据';
    els.datasetStats.textContent = s.chunks + ' 区块（' + s.loaded + ' 加载）· ' + s.events + ' 操作 · 清单 ' + s.entries + ' 条';
    els.scrub.max = s.events;
    if (!app.scrubDragging) els.scrub.value = s.pos; // 拖动中不回写，避免和用户抢滑块
    updateChunkTiles();
  }
  function syncAll() {
    syncStatus();
    updateTransport();
    if (engine.entries.length !== app.ledgerDataLen) refreshLedgerData();
    else renderLedgerWindow();
    scheduleDraw();
  }
  app.sync = syncAll;

  // ---------------- 事件绑定 ----------------
  function bind() {
    els.btnImport.addEventListener('click', () => els.fileInput.click());
    els.fileInput.addEventListener('change', (ev) => { handleFile(ev.target.files[0]); });
    els.btnSample.addEventListener('click', loadSampleFromFile);
    els.btnBench.addEventListener('click', runBenchmarkUI);
    els.btnRunAll.addEventListener('click', runAllUI);
    els.btnExport.addEventListener('click', doExport);
    els.btnExport2.addEventListener('click', doExport);

    els.sliceAxis.addEventListener('change', scheduleDraw);
    els.sliceLayer.addEventListener('input', () => { els.sliceLayerVal.textContent = els.sliceLayer.value; scheduleDraw(); });
    els.gain.addEventListener('input', () => { els.gainVal.textContent = (+els.gain.value).toFixed(1) + '×'; scheduleDraw(); });
    els.onlySelected.addEventListener('change', scheduleDraw);
    els.exportChunk.addEventListener('change', () => selectChunk(els.exportChunk.value));
    els.exportScale8.addEventListener('change', () => {
      if (engine.chunkKeys().length) {
        const c = engine.getCell(els.exportChunk.value || app.selectedChunk, [15, 3, 3]);
        els.exportInfo.innerHTML = '导出选项已切换为 <b>' + (els.exportScale8.checked ? '8 位量化（灯值×17）' : '裸灯值 0–15') +
          '</b>；点击「下载 .rgb」生成 12288 字节文件。';
      }
    });

    els.btnFirst.addEventListener('click', () => seekTo(0));
    els.btnPrev.addEventListener('click', () => { pausePlay(); engine.step(); syncAll(); });
    els.btnNext.addEventListener('click', () => { pausePlay(); engine.step(); syncAll(); });
    els.btnLast.addEventListener('click', () => seekTo(engine.events.length));
    els.btnPlay.addEventListener('click', () => { app.playing ? pausePlay() : play(); });
    // 进度条：拖动中只更新读数，防抖/释放时才重建跳转（2 万步时避免连续重放）
    let scrubTimer = null;
    els.scrub.addEventListener('pointerdown', () => { app.scrubDragging = true; pausePlay(); });
    els.scrub.addEventListener('input', () => {
      app.scrubDragging = true;
      els.stepReadout.textContent = '第 ' + els.scrub.value + ' / ' + engine.events.length + ' 步';
      clearTimeout(scrubTimer);
      scrubTimer = setTimeout(() => { app.scrubDragging = false; seekTo(+els.scrub.value); }, 120);
    });
    els.scrub.addEventListener('change', () => {
      clearTimeout(scrubTimer);
      app.scrubDragging = false;
      seekTo(+els.scrub.value);
    });
    els.playSpeed.addEventListener('change', () => { if (app.playing) { clearTimeout(app.playTimer); app.playTimer = setTimeout(tick, 0); } });

    els.ledgerScroll.addEventListener('scroll', renderLedgerWindow, { passive: true });
    els.ledgerFilter.addEventListener('input', () => refreshLedgerData());
    els.ledgerOnlyChanged.addEventListener('change', () => refreshLedgerData());
    els.ledgerRows.addEventListener('click', (ev) => {
      const row = ev.target.closest('.ledger-row');
      if (row) seekTo(+row.dataset.step);
    });

    els.canvas.addEventListener('pointermove', (ev) => {
      const cell = cellFromEvent(ev);
      app.hover = cell;
      scheduleDraw();
    });
    els.canvas.addEventListener('pointerleave', () => { app.hover = null; scheduleDraw(); renderInspector(); });
    els.canvas.addEventListener('click', (ev) => {
      const cell = cellFromEvent(ev);
      if (cell) { app.pin = cell; renderInspector(); scheduleDraw(); }
    });

    // 拖放导入
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('dragleave', (e) => { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); });
    window.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0;
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });

    // 键盘快捷键
    window.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
      if (e.code === 'Space' && !typing && tag !== 'BUTTON') { e.preventDefault(); app.playing ? pausePlay() : play(); }
      if (!typing && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        if (e.key === 'ArrowLeft') { pausePlay(); engine.goto(engine.pos - 1); syncAll(); }
        else { pausePlay(); engine.step(); syncAll(); }
      }
    });

    window.addEventListener('resize', scheduleDraw);

    // 轮询：让通过 window.VL 直接驱动引擎的外部测试也能看到 DOM 同步（≤300ms）
    setInterval(() => {
      const s = engine.summary();
      if (s.entries !== app.ledgerDataLen) { refreshLedgerData(); syncStatus(); updateTransport(); scheduleDraw(); }
      else if (s.pos !== +els.scrub.value) { syncAll(); }
    }, 300);
  }

  // ---------------- 启动 ----------------
  bind();
  renderChunkList();
  loadSampleFromFile();
})();
