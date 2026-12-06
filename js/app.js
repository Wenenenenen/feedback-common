/*
 * 耳返校准台 —— 页面逻辑
 * 混音/查询/渲染全部走 js/return-engine.js 的整数引擎；本文件只负责
 * 案件装载、UI 状态、Canvas 时间线、WebAudio 试听与 WAV 下载。
 */
(function () {
  'use strict';

  const E = window.ReturnDeskEngine;
  if (!E) {
    document.body.innerHTML = '<p style="padding:40px">引擎 js/return-engine.js 未加载。</p>';
    return;
  }
  const SR = E.SAMPLE_RATE;
  const $ = (id) => document.getElementById(id);

  const SEND_COLORS = ['#4cc2ff', '#3ddc97', '#f5b544', '#c792ea', '#ff7ab2', '#ff9e64',
    '#7ee787', '#79c0ff', '#f26d6d', '#e8c468', '#56d4dd', '#b088f9'];
  function sendColor(i) {
    if (i < SEND_COLORS.length) return SEND_COLORS[i];
    return 'hsl(' + ((i * 47 + 190) % 360) + ' 80% 66%)';
  }

  const state = {
    model: null,
    pack: null,
    label: '',
    returnId: null,
    frame: 0,
    chartMode: 'wave',
    theme: (function () { try { return localStorage.getItem('rd-theme') || 'dark'; } catch (e) { return 'dark'; } })(),
    exportStart: 0,
    exportEnd: 0,
    fullCache: new Map(),   // returnId -> Int16Array 整段 PCM
    peaks: new Map(),       // returnId -> { buckets, min: Float32Array, max: Float32Array }
    audioBuffers: new Map(),
    eventOptions: [],
    eventFrames: [],
    hoverFrame: null,
    audio: { ctx: null, source: null, playing: false, raf: 0, token: 0, startCtx: 0, offset: 0 },
    chart: { canvas: null, ctx: null, static: null, sctx: null, w: 0, h: 0, dpr: 1, geom: null },
    inspectorTick: 0,
    ready: false,
  };

  /* ---------------- 小工具 ---------------- */

  function clampFrame(f) {
    if (!state.model) return 0;
    f = Math.round(Number(f));
    if (!Number.isFinite(f)) f = 0;
    return Math.max(0, Math.min(state.model.frames - 1, f));
  }

  function fmtTime(frames) {
    const sec = frames / SR;
    if (sec < 60) return sec.toFixed(3) + ' s';
    const m = Math.floor(sec / 60);
    const s = (sec - m * 60).toFixed(2);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function fmtAxisTime(sec) {
    if (sec < 60) return sec.toFixed(1) + 's';
    const m = Math.floor(sec / 60);
    const s = Math.round(sec - m * 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  function toast(msg, kind) {
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = msg;
    $('toastStack').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; }, 3200);
    setTimeout(() => el.remove(), 3600);
  }

  function showBanner(msg, kind) {
    const b = $('loadBanner');
    b.hidden = false;
    b.className = 'banner ' + (kind || 'ok');
    b.textContent = msg;
  }

  function setAudioStatus(text, kind) {
    const el = $('audioStatus');
    el.textContent = text;
    el.className = 'audio-status' + (kind ? ' ' + kind : '');
  }

  function downloadBytes(buf, name) {
    const blob = new Blob([buf], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  /* ---------------- 主题 ---------------- */

  function applyTheme() {
    document.documentElement.dataset.theme = state.theme;
    $('themeBtn').textContent = state.theme === 'dark' ? '☀️ 浅色' : '🌙 暗色';
    if (state.model) { buildChartStatic(); paintChart(); }
  }
  $('themeBtn').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('rd-theme', state.theme); } catch (e) { /* ignore */ }
    applyTheme();
  });

  /* ---------------- 案件装载 ---------------- */

  async function loadPack(pack, label) {
    let model;
    try {
      model = E.compileCase(pack);
    } catch (err) {
      console.error('[loadPack] compile failed', err);
      showBanner('案件加载失败：' + err.message, 'err');
      toast('案件加载失败：' + err.message, 'err');
      return false;
    }
    stopPlayback();
    state.model = model;
    state.pack = pack;
    state.label = label || '未命名案件';
    state.returnId = model.returns[0].id;
    state.frame = 0;
    state.exportStart = 0;
    state.exportEnd = model.frames;
    state.fullCache.clear();
    state.peaks.clear();
    state.audioBuffers.clear();
    state.hoverFrame = null;
    state.ready = true;

    renderCaseMeta();
    renderReturnTabs();
    buildEventSelect();
    setControlsEnabled(true);
    syncExportInputs();
    syncFrameUI();
    renderInspector();
    renderLegend();
    updateRangeInfo();
    await ensureFullRender(state.returnId);
    buildChartStatic();
    paintChart();
    showBanner('已加载案件「' + state.label + '」：' + model.frames + ' 帧（' +
      (model.frames / SR).toFixed(3) + ' s），' + model.sources.length + ' 源轨 / ' +
      model.sends.length + ' 发送 / ' + model.returns.length + ' 耳返 / ' +
      model.eventCount + ' 条改动（同帧去重后 ' + model.dedupedEventCount + ' 个生效键）。', 'ok');
    toast('案件「' + state.label + '」加载完成');
    return true;
  }

  function renderCaseMeta() {
    const m = state.model;
    const chips = [
      ['案件 ' + state.label, 'live'],
      ['48000 Hz'],
      [m.frames + ' 帧'],
      [(m.frames / SR).toFixed(2) + ' s'],
      [m.sources.length + ' 源 / ' + m.sends.length + ' 发送 / ' + m.returns.length + ' 返送'],
      [m.eventCount + ' 改动 → ' + m.dedupedEventCount + ' 生效键'],
    ];
    $('caseChips').innerHTML = chips.map(([t, cls]) =>
      '<span class="chip' + (cls ? ' ' + cls : '') + '">' + escapeHtml(t) + '</span>').join('');
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function setControlsEnabled(on) {
    ['playToggle', 'stopBtn', 'stepBackBtn', 'stepFwdBtn', 'frameSlider', 'frameInput',
      'frameGoBtn', 'probeFrame', 'probeGoBtn', 'eventSelect', 'eventPrevBtn', 'eventNextBtn',
      'exportStart', 'exportEnd', 'rangeFullBtn', 'rangeFirstSecBtn', 'rangeCurrentSecBtn',
      'rangeAtFrameBtn', 'exportBtn', 'parityBtn'].forEach((id) => { $(id).disabled = !on; });
    $('frameSlider').max = state.model ? state.model.frames - 1 : 0;
    $('exportEnd').max = state.model ? state.model.frames : 0;
  }

  /* ---------------- 耳返选项卡 ---------------- */

  function renderReturnTabs() {
    const box = $('returnTabs');
    box.innerHTML = '';
    for (const r of state.model.returns) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'return-tab' + (r.id === state.returnId ? ' active' : '');
      btn.dataset.return = r.id;
      const omitHtml = r.omit.length
        ? r.omit.map((o) => '<span class="omit-chip">排除源 ' + escapeHtml(o) + '</span>').join('')
        : '<span class="omit-chip none">无排除 · 完整总线</span>';
      btn.innerHTML =
        '<span class="rt-id"><span class="rt-dot"></span>' + escapeHtml(r.id) + '</span>' +
        '<span class="rt-meta">' + omitHtml + '</span>' +
        '<span class="rt-count">纳入发送 ' + r.includedSends.length + ' / ' + state.model.sends.length +
        '（排除全部同源发送）</span>';
      btn.addEventListener('click', () => selectReturn(r.id));
      box.appendChild(btn);
    }
  }

  async function selectReturn(rid) {
    if (!state.model || rid === state.returnId) return;
    pausePlayback();
    state.returnId = rid;
    document.querySelectorAll('.return-tab').forEach((b) =>
      b.classList.toggle('active', b.dataset.return === rid));
    renderInspector();
    renderLegend();
    await ensureFullRender(rid);
    buildChartStatic();
    paintChart();
  }

  /* ---------------- 帧状态 / 探针表 ---------------- */

  function syncFrameUI() {
    const f = state.frame;
    const max = state.model ? state.model.frames - 1 : 0;
    $('frameSlider').value = f;
    $('frameSlider').style.setProperty('--fill', (max > 0 ? (f / max) * 100 : 0) + '%');
    $('frameInput').value = f;
    $('probeFrame').value = f;
    $('frameReadout').textContent = '帧 ' + f.toLocaleString('en-US') + ' / ' + (state.model ? state.model.frames.toLocaleString('en-US') : 0);
    $('timeReadout').textContent = fmtTime(f);
    $('probeReturnId').textContent = state.returnId || '—';
    $('exportName').textContent = state.model
      ? previewFileName() : '';
  }

  function seek(f, opts) {
    if (!state.model) return;
    const restart = !opts || opts.restartAudio !== false;
    state.frame = clampFrame(f);
    syncFrameUI();
    renderInspector();
    renderLegendGains();
    paintChart();
    if (restart && state.audio.playing) startPlayback(state.frame);
  }

  function renderInspector() {
    if (!state.model) return;
    const insp = E.inspectFrame(state.model, state.returnId, state.frame);
    // 源轨表
    $('sourceTableBody').innerHTML = insp.sources.map((s) => {
      const status = s.inRange
        ? '<span class="pill in">轨内取样</span>'
        : '<span class="pill zero">轨外补 0</span>';
      return '<tr>' +
        '<td class="mono"><b>' + escapeHtml(s.id) + '</b></td>' +
        '<td class="mono dim">' + escapeHtml(s.file) + '</td>' +
        '<td class="mono">' + (s.delay > 0 ? '+' : '') + s.delay + '</td>' +
        '<td class="mono">' + s.index.toLocaleString('en-US') + '</td>' +
        '<td class="mono ' + (s.value === 0 ? 'sample-zero' : '') + '">' + s.value + '</td>' +
        '<td>' + status + '</td></tr>';
    }).join('');

    // 发送表
    $('sendTableBody').innerHTML = insp.sends.map((s, i) => {
      const color = sendColor(i);
      const gCls = s.gain < 0 ? 'gain-neg' : 'gain-pos';
      const ramp = s.ramp
        ? (s.ramp.phase === 'zero' ? '零长·当帧目标'
          : s.ramp.phase === 'hold' ? '已达目标·保持'
          : '渐变 k=' + s.ramp.k + '/' + s.ramp.length + '（g=' + s.ramp.g + '→' + s.ramp.target + '）')
        : '初值';
      return '<tr class="' + (s.included ? '' : 'row-excluded') + '">' +
        '<td class="mono"><span class="legend-dot" style="background:' + color + ';display:inline-block;margin-right:6px"></span><b>' +
          escapeHtml(s.id) + '</b></td>' +
        '<td class="mono">' + escapeHtml(s.source) + '</td>' +
        '<td class="mono">' + s.sampleIndex.toLocaleString('en-US') + '</td>' +
        '<td class="mono ' + (s.sample === 0 ? 'sample-zero' : '') + '">' + s.sample + '</td>' +
        '<td class="mono gain-cell ' + gCls + '">' + s.gain + '</td>' +
        '<td class="mono dim">' + (s.gain / E.Q).toFixed(4) + '×</td>' +
        '<td class="mono">' + s.product.toLocaleString('en-US') + '</td>' +
        '<td class="ramp-tag">' + escapeHtml(ramp) + '</td>' +
        '<td>' + (s.included ? '<span class="pill in">纳入累加</span>' : '<span class="pill out">同源排除</span>') + '</td>' +
        '</tr>';
    }).join('');

    $('sumAcc').textContent = insp.acc.toLocaleString('en-US');
    $('sumRounded').textContent = insp.rounded.toLocaleString('en-US');
    $('sumClipped').textContent = insp.clipped.toLocaleString('en-US');
    $('sumDbfs').textContent = insp.clipped === 0
      ? '-∞ dBFS'
      : (20 * Math.log10(Math.abs(insp.clipped) / 32768)).toFixed(2) + ' dBFS';
    return insp;
  }

  function renderLegend() {
    const box = $('chartLegend');
    if (!state.model || state.chartMode !== 'gain') {
      if (state.chartMode === 'wave') {
        box.innerHTML = '<span class="legend-item"><span class="legend-dot" style="background:var(--accent)"></span>' +
          '当前耳返 <b class="legend-gain">' + escapeHtml(state.returnId || '') + '</b> 整段 PCM16 峰值包络</span>';
      }
      return;
    }
    const ret = state.model.returnById.get(state.returnId);
    box.innerHTML = state.model.sends.map((sd, i) => {
      const included = !ret.omitSet.has(sd.source);
      return '<span class="legend-item' + (included ? '' : ' excluded') + '" data-send="' + escapeHtml(sd.id) + '">' +
        '<span class="legend-dot" style="background:' + sendColor(i) + '"></span>' +
        escapeHtml(sd.id) + ' <span class="dim">(' + escapeHtml(sd.source) + ')</span> ' +
        '<span class="legend-gain" data-gain="' + escapeHtml(sd.id) + '">—</span></span>';
    }).join('');
    renderLegendGains();
  }

  function renderLegendGains() {
    if (!state.model || state.chartMode !== 'gain') return;
    const insp = E.inspectFrame(state.model, state.returnId, state.frame);
    for (const s of insp.sends) {
      const el = document.querySelector('.legend-gain[data-gain="' + cssEscape(s.id) + '"]');
      if (el) el.textContent = s.gain + ' Q8';
    }
  }
  function cssEscape(s) { return String(s).replace(/"/g, '\\"'); }

  /* ---------------- 事件跳转 ---------------- */

  function buildEventSelect() {
    const sel = $('eventSelect');
    const opts = [];
    for (const sd of state.model.sends) {
      for (const seg of sd.automation) {
        opts.push({
          frame: seg.s,
          label: seg.s.toLocaleString('en-US') + '  ' + sd.id + ' → ' + seg.t +
            (seg.L === 0 ? '（零长）' : ' / L=' + seg.L),
        });
      }
    }
    opts.sort((a, b) => a.frame - b.frame || a.label.localeCompare(b.label));
    state.eventOptions = opts;
    state.eventFrames = [...new Set(opts.map((o) => o.frame))].sort((a, b) => a - b);
    sel.innerHTML = '<option value="">有效改动 ' + opts.length + ' 条（选择跳转）</option>' +
      opts.map((o, i) => '<option value="' + i + '">' + escapeHtml(o.label) + '</option>').join('');
  }

  function jumpEvent(dir) {
    const frames = state.eventFrames;
    if (!frames.length) return;
    let target;
    if (dir > 0) target = frames.find((f) => f > state.frame);
    else target = [...frames].reverse().find((f) => f < state.frame);
    if (target === undefined) target = dir > 0 ? frames[frames.length - 1] : frames[0];
    seek(target);
    $('eventSelect').value = '';
  }
  $('eventPrevBtn').addEventListener('click', () => jumpEvent(-1));
  $('eventNextBtn').addEventListener('click', () => jumpEvent(1));
  $('eventSelect').addEventListener('change', (e) => {
    const i = Number(e.target.value);
    if (Number.isInteger(i) && state.eventOptions[i]) seek(state.eventOptions[i].frame);
    e.target.value = '';
  });

  /* ---------------- 传输 / 试听 ---------------- */

  function ensureAudioCtx() {
    if (!state.audio.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('浏览器不支持 WebAudio');
      state.audio.ctx = new AC();
    }
    return state.audio.ctx;
  }

  async function ensureFullRender(rid) {
    if (state.fullCache.has(rid)) return state.fullCache.get(rid);
    setAudioStatus('渲染整段 ' + rid + ' … 0%', 'busy');
    const samples = await E.renderReturnChunked(state.model, rid, 0, state.model.frames, {
      chunkFrames: 240000,
      onProgress: (p) => setAudioStatus('渲染整段 ' + rid + ' … ' + Math.round(p * 100) + '%', 'busy'),
    });
    state.fullCache.set(rid, samples);
    computePeaks(rid, samples);
    setAudioStatus('整段就绪 · ' + rid + '（' + samples.length.toLocaleString('en-US') + ' 样本）', 'ready');
    return samples;
  }

  function getAudioBuffer(rid, samples, ctx) {
    let buf = state.audioBuffers.get(rid);
    if (buf) return buf;
    buf = ctx.createBuffer(1, samples.length, SR);
    const data = buf.getChannelData(0);
    for (let i = 0; i < samples.length; i++) data[i] = samples[i] / 32768;
    state.audioBuffers.set(rid, buf);
    return buf;
  }

  function currentPlayFrame() {
    const a = state.audio;
    if (!a.ctx || !a.playing) return state.frame;
    return Math.floor((a.offset + (a.ctx.currentTime - a.startCtx)) * SR);
  }

  function setPlayingUI(playing) {
    $('playToggle').classList.toggle('playing', playing);
    $('playIcon').textContent = playing ? '❚❚' : '▶';
    $('playLabel').textContent = playing ? '暂停' : '试听';
  }

  function tick() {
    const a = state.audio;
    if (!a.playing) return;
    const f = clampFrame(currentPlayFrame());
    state.frame = f;
    syncFrameUI();
    paintChart();
    const now = performance.now();
    if (now - state.inspectorTick > 60) {
      state.inspectorTick = now;
      renderInspector();
      renderLegendGains();
    }
    a.raf = requestAnimationFrame(tick);
  }

  async function startPlayback(fromFrame) {
    if (!state.model) return;
    try {
      const rid = state.returnId;
      const samples = await ensureFullRender(rid);
      const ctx = ensureAudioCtx();
      if (ctx.state === 'suspended') await ctx.resume();
      const buffer = getAudioBuffer(rid, samples, ctx);
      const a = state.audio;
      const token = ++a.token;
      if (a.source) { a.source.onended = null; try { a.source.stop(); } catch (e) { /* already stopped */ } }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      const off = Math.max(0, Math.min(fromFrame, samples.length - 1)) / SR;
      src.onended = () => {
        if (a.token !== token) return;
        a.playing = false;
        cancelAnimationFrame(a.raf);
        setPlayingUI(false);
        state.frame = state.model.frames - 1;
        syncFrameUI(); renderInspector(); renderLegendGains(); paintChart();
        setAudioStatus('播放结束 · ' + rid, 'ready');
      };
      src.start(0, off);
      a.source = src;
      a.playing = true;
      a.startCtx = ctx.currentTime;
      a.offset = off;
      setPlayingUI(true);
      cancelAnimationFrame(a.raf);
      a.raf = requestAnimationFrame(tick);
      setAudioStatus('试听中 · ' + rid + '（从中段偏移 ' + Math.round(off * SR).toLocaleString('en-US') + ' 帧起播）', 'ready');
    } catch (err) {
      console.error('[playback]', err);
      toast('试听启动失败：' + err.message, 'err');
      setPlayingUI(false);
    }
  }

  function pausePlayback() {
    const a = state.audio;
    if (!a.playing) return;
    const f = clampFrame(currentPlayFrame());
    a.token++;
    a.playing = false;
    cancelAnimationFrame(a.raf);
    if (a.source) { a.source.onended = null; try { a.source.stop(); } catch (e) { /* ignore */ } }
    setPlayingUI(false);
    state.frame = f;
    syncFrameUI();
    renderInspector();
    renderLegendGains();
    paintChart();
  }

  function stopPlayback() {
    const a = state.audio;
    a.token++;
    a.playing = false;
    cancelAnimationFrame(a.raf);
    if (a.source) { a.source.onended = null; try { a.source.stop(); } catch (e) { /* ignore */ } }
    setPlayingUI(false);
  }

  $('playToggle').addEventListener('click', () => {
    if (state.audio.playing) pausePlayback();
    else startPlayback(state.frame);
  });
  $('stopBtn').addEventListener('click', () => { stopPlayback(); seek(0, { restartAudio: false }); });
  $('stepBackBtn').addEventListener('click', () => seek(state.frame - 1));
  $('stepFwdBtn').addEventListener('click', () => seek(state.frame + 1));

  $('frameSlider').addEventListener('input', (e) => seek(Number(e.target.value), { restartAudio: false }));
  $('frameSlider').addEventListener('change', () => { if (state.audio.playing) startPlayback(state.frame); });
  function frameInputGo() {
    const v = parseInt($('frameInput').value, 10);
    if (Number.isInteger(v)) seek(v);
    else { $('frameInput').value = state.frame; }
  }
  $('frameGoBtn').addEventListener('click', frameInputGo);
  $('frameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') frameInputGo(); });
  $('probeGoBtn').addEventListener('click', () => {
    const v = parseInt($('probeFrame').value, 10);
    if (Number.isInteger(v)) seek(v);
    else $('probeFrame').value = state.frame;
  });
  $('probeFrame').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('probeGoBtn').click(); });

  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, select, button, a, [contenteditable="true"]')) return;
    if (e.code === 'Space') { e.preventDefault(); $('playToggle').click(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(state.frame - (e.shiftKey ? SR / 10 : 1)); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seek(state.frame + (e.shiftKey ? SR / 10 : 1)); }
  });

  /* ---------------- 导出区间 ---------------- */

  function syncExportInputs() {
    $('exportStart').value = state.exportStart;
    $('exportEnd').value = state.exportEnd;
    updateRangeInfo();
  }

  function readExportInputs() {
    const a = parseInt($('exportStart').value, 10);
    const b = parseInt($('exportEnd').value, 10);
    state.exportStart = Number.isInteger(a) ? a : 0;
    state.exportEnd = Number.isInteger(b) ? b : (state.model ? state.model.frames : 0);
    updateRangeInfo();
    syncFrameUI();
    paintChart();
  }
  $('exportStart').addEventListener('input', readExportInputs);
  $('exportEnd').addEventListener('input', readExportInputs);

  function previewFileName() {
    const rid = state.returnId || 'return';
    return rid + '_[' + state.exportStart + '-' + state.exportEnd + ']_48k-mono-pcm16.wav';
  }

  function updateRangeInfo() {
    const a = state.exportStart, b = state.exportEnd;
    const valid = state.model && Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b <= state.model.frames && a < b;
    const n = Math.max(0, b - a);
    $('rangeInfo').textContent = valid
      ? '区间 ' + a.toLocaleString('en-US') + ' … ' + b.toLocaleString('en-US') + '（半开）＝ ' +
        n.toLocaleString('en-US') + ' 帧 ≈ ' + (n / SR).toFixed(4) + ' s'
      : '区间非法：需要 0 ≤ start < end ≤ ' + (state.model ? state.model.frames : '?');
    $('exportName').textContent = state.model ? previewFileName() : '';
  }

  function setRange(a, b) {
    if (!state.model) return;
    state.exportStart = Math.max(0, Math.min(state.model.frames, a));
    state.exportEnd = Math.max(0, Math.min(state.model.frames, b));
    if (state.exportStart >= state.exportEnd) state.exportStart = state.exportEnd - 1;
    syncExportInputs();
    paintChart();
  }
  $('rangeFullBtn').addEventListener('click', () => setRange(0, state.model.frames));
  $('rangeFirstSecBtn').addEventListener('click', () => setRange(0, Math.min(SR, state.model.frames)));
  $('rangeCurrentSecBtn').addEventListener('click', () => setRange(state.frame, Math.min(state.model.frames, state.frame + SR)));
  $('rangeAtFrameBtn').addEventListener('click', () => setRange(state.frame - SR / 2, state.frame + SR / 2));

  $('exportBtn').addEventListener('click', async () => {
    if (!state.model) return;
    const a = state.exportStart, b = state.exportEnd;
    if (!(a >= 0 && b <= state.model.frames && a < b)) {
      toast('导出区间非法：需要 0 ≤ start < end ≤ frames', 'err');
      return;
    }
    const btn = $('exportBtn');
    btn.disabled = true;
    $('exportProgress').hidden = false;
    $('exportProgressBar').style.width = '0%';
    try {
      const samples = await E.renderReturnChunked(state.model, state.returnId, a, b, {
        chunkFrames: 48000,
        onProgress: (p) => { $('exportProgressBar').style.width = (p * 100).toFixed(1) + '%'; },
      });
      const buf = E.encodeWavPcm16(samples, SR);
      const name = previewFileName();
      downloadBytes(buf, name);
      toast('已导出 ' + name + '（' + (b - a).toLocaleString('en-US') + ' 帧）', 'ok');
    } catch (err) {
      console.error('[export]', err);
      toast('导出失败：' + err.message, 'err');
    } finally {
      $('exportProgress').hidden = true;
      btn.disabled = false;
    }
  });

  $('parityBtn').addEventListener('click', () => runParity(false));

  async function runParity(silent) {
    if (!state.model) return;
    const rid = state.returnId;
    const f = state.model.frames;
    const mid = Math.floor(f / 2);
    const intervals = [
      [0, Math.min(f, 48000)],
      [Math.max(0, mid - 100), Math.min(f, mid + 1000)],
      [state.exportStart, state.exportEnd],
    ].filter(([a, b]) => a >= 0 && b <= f && a < b);
    const box = $('parityResult');
    box.innerHTML = '<div class="parity-line">正在渲染整段与各子区间并逐位比较……</div>';
    try {
      const full = await ensureFullRender(rid);
      const lines = [];
      let allOk = true;
      for (const [a, b] of intervals) {
        const part = E.renderReturn(state.model, rid, a, b);
        let ok = part.length === b - a;
        let first = -1;
        if (ok) for (let i = 0; i < part.length; i++) if (part[i] !== full[a + i]) { ok = false; first = i; break; }
        allOk = allOk && ok;
        lines.push('<div class="parity-line ' + (ok ? 'ok' : 'bad') + '">[' +
          a.toLocaleString('en-US') + ', ' + b.toLocaleString('en-US') + ') ' +
          (ok ? '✓ 与整段裁剪逐位一致' : '✗ 不一致，首个差异 @' + first) + '</div>');
      }
      lines.unshift('<div class="parity-line parity-summary ' + (allOk ? 'ok' : 'bad') + '">' +
        (allOk ? '✅ 全部区间等价：中段起播 / 区间导出 = 整段渲染后裁出' : '❌ 存在区间不一致') + '</div>');
      box.innerHTML = lines.join('');
      if (!silent) toast(allOk ? '区间一致性自检通过' : '自检发现不一致', allOk ? 'ok' : 'err');
      return allOk;
    } catch (err) {
      box.innerHTML = '<div class="parity-line bad">自检失败：' + escapeHtml(err.message) + '</div>';
      return false;
    }
  }

  /* ---------------- Canvas 时间线 ---------------- */

  function chartPalette() {
    const dark = state.theme === 'dark';
    return {
      bg: dark ? '#1a2233' : '#f4f7fc',
      grid: dark ? 'rgba(255,255,255,0.07)' : 'rgba(24,44,84,0.09)',
      axis: dark ? '#7483a3' : '#7c8aa6',
      zero: dark ? 'rgba(232,238,251,0.4)' : 'rgba(24,34,54,0.4)',
      wave: dark ? '#4cc2ff' : '#1f6feb',
      waveSoft: dark ? 'rgba(76,194,255,0.28)' : 'rgba(31,111,235,0.22)',
      play: '#f5b544',
      interval: 'rgba(245,181,68,0.16)',
      intervalEdge: '#f5b544',
      hover: dark ? 'rgba(232,238,251,0.5)' : 'rgba(24,34,54,0.45)',
    };
  }

  function computePeaks(rid, samples) {
    const canvas = $('chartCanvas');
    const plotW = Math.max(200, Math.floor((canvas.clientWidth || 900) - 72));
    const buckets = Math.max(240, Math.min(2400, plotW));
    const min = new Float32Array(buckets);
    const max = new Float32Array(buckets);
    for (let i = 0; i < buckets; i++) { min[i] = 0; max[i] = 0; }
    for (let i = 0; i < samples.length; i++) {
      const b = Math.min(buckets - 1, Math.floor((i / samples.length) * buckets));
      const v = samples[i];
      if (v < min[b]) min[b] = v;
      if (v > max[b]) max[b] = v;
    }
    state.peaks.set(rid, { buckets, min, max });
  }

  function setupCanvas() {
    const canvas = $('chartCanvas');
    const ctx = canvas.getContext('2d');
    const staticCanvas = document.createElement('canvas');
    const sctx = staticCanvas.getContext('2d');
    state.chart.canvas = canvas;
    state.chart.ctx = ctx;
    state.chart.static = staticCanvas;
    state.chart.sctx = sctx;

    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = canvas.clientWidth || 900;
      const h = canvas.clientHeight || 280;
      state.chart.dpr = dpr;
      state.chart.w = w;
      state.chart.h = h;
      for (const c of [canvas, staticCanvas]) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
      buildChartStatic();
      paintChart();
    };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => resize()).observe(canvas);
    window.addEventListener('resize', resize);
    resize();
  }

  function geom() {
    const { w, h } = state.chart;
    const L = 58, R = 14, T = 16, B = 28;
    const plotW = Math.max(10, w - L - R);
    const plotH = Math.max(10, h - T - B);
    const frames = state.model ? state.model.frames : 1;
    return {
      L, R, T, B, plotW, plotH, frames,
      // 帧 n 的左边界位置（帧区间 [n,n+1) 映射到 [x(n), x(n+1))）
      x: (f) => L + (f / frames) * plotW,
      // 帧 n 的中心
      xc: (f) => L + ((f + 0.5) / frames) * plotW,
      yGain: (g) => T + (1 - (g + 512) / 1024) * plotH,
      yWave: (v) => T + plotH / 2 - (v / 32768) * (plotH / 2 - 4),
      frameAtX: (px) => {
        const t = (px - L) / plotW;
        return Math.max(0, Math.min(frames - 1, Math.floor(t * frames)));
      },
    };
  }

  function drawAxes(c, g, pal, yTicks, yLabel) {
    c.strokeStyle = pal.grid;
    c.lineWidth = 1;
    c.font = '10.5px ui-monospace, Menlo, Consolas, monospace';
    c.fillStyle = pal.axis;
    c.textAlign = 'right';
    c.textBaseline = 'middle';
    for (const t of yTicks) {
      const y = yLabel(t);
      c.beginPath(); c.moveTo(g.L, y); c.lineTo(g.L + g.plotW, y); c.stroke();
      c.fillText(String(t), g.L - 7, y);
    }
    // 零线加重
    const y0 = yLabel(0);
    c.strokeStyle = pal.zero;
    c.beginPath(); c.moveTo(g.L, y0); c.lineTo(g.L + g.plotW, y0); c.stroke();
    // x 时间刻度（帧边界）
    c.textAlign = 'center';
    c.textBaseline = 'top';
    for (let i = 0; i <= 4; i++) {
      const f = Math.round(g.frames * i / 4);
      const x = g.x(Math.min(f, g.frames));
      c.strokeStyle = pal.grid;
      c.beginPath(); c.moveTo(x, g.T); c.lineTo(x, g.T + g.plotH); c.stroke();
      c.fillStyle = pal.axis;
      c.fillText(fmtAxisTime(f / SR), x, g.T + g.plotH + 8);
    }
    c.save();
    c.translate(13, g.T + g.plotH / 2);
    c.rotate(-Math.PI / 2);
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = pal.axis;
    c.fillText(state.chartMode === 'gain' ? 'Q8 增益（256 = 原音量）' : 'PCM16 样本', 0, 0);
    c.restore();
  }

  function buildChartStatic() {
    const ch = state.chart;
    if (!ch.ctx) return;
    const c = ch.sctx;
    const pal = chartPalette();
    const g = geom();
    c.setTransform(ch.dpr, 0, 0, ch.dpr, 0, 0);
    c.clearRect(0, 0, ch.w, ch.h);
    c.fillStyle = pal.bg;
    c.fillRect(0, 0, ch.w, ch.h);

    if (!state.model) {
      c.fillStyle = pal.axis;
      c.font = '13px var(--font-sans), sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText('加载案件后在此显示时间线', ch.w / 2, ch.h / 2);
      return;
    }

    if (state.chartMode === 'wave') {
      drawAxes(c, g, pal, [32767, 0, -32768], g.yWave);
      const peaks = state.peaks.get(state.returnId);
      const samples = state.fullCache.get(state.returnId);
      if (peaks) {
        c.strokeStyle = pal.waveSoft;
        c.fillStyle = pal.waveSoft;
        c.lineWidth = 1;
        const bw = g.plotW / peaks.buckets;
        for (let b = 0; b < peaks.buckets; b++) {
          const x = g.L + b * bw;
          const y1 = g.yWave(peaks.max[b]);
          const y2 = g.yWave(peaks.min[b]);
          c.fillRect(x, y1, Math.max(1, bw + 0.6), Math.max(1, y2 - y1));
        }
        // 中线波形描边（取每桶中点近似）
        if (samples && samples.length <= 4000) {
          c.strokeStyle = pal.wave;
          c.beginPath();
          for (let i = 0; i < samples.length; i++) {
            const x = g.x(i);
            const y = g.yWave(samples[i]);
            if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
          }
          c.stroke();
        }
      } else {
        c.fillStyle = pal.axis;
        c.font = '12px sans-serif';
        c.textAlign = 'center';
        c.fillText('正在渲染波形……', ch.w / 2, ch.h / 2);
      }
    } else {
      drawAxes(c, g, pal, [512, 256, 0, -256, -512], g.yGain);
      const ret = state.model.returnById.get(state.returnId);
      // 每路发送按像素列采样增益
      state.model.sends.forEach((sd, i) => {
        const included = !ret.omitSet.has(sd.source);
        const color = sendColor(i);
        c.strokeStyle = color;
        c.globalAlpha = included ? 0.95 : 0.16;
        c.lineWidth = included ? 1.7 : 1.1;
        c.beginPath();
        const cols = Math.ceil(g.plotW);
        for (let col = 0; col <= cols; col++) {
          const frac = col / cols;
          const f = Math.min(state.model.frames - 1, Math.floor(frac * state.model.frames));
          const px = g.x(Math.min(f + 0.5, state.model.frames));
          const gain = E.sendGainAt(state.model, sd.id, f);
          const y = g.yGain(gain);
          if (col === 0) c.moveTo(px, y); else c.lineTo(px, y);
        }
        c.stroke();
        c.globalAlpha = 1;
        // 有效改动标记（时间线段起点，画在帧中心）
        for (const seg of sd.automation) {
          if (seg.s >= state.model.frames) continue;
          const x = g.xc(seg.s);
          const y = g.yGain(seg.g);
          c.fillStyle = color;
          c.globalAlpha = included ? 0.9 : 0.2;
          c.beginPath();
          const r = seg.L === 0 ? 4 : 2.6;
          c.moveTo(x, y - r); c.lineTo(x + r, y); c.lineTo(x, y + r); c.lineTo(x - r, y);
          c.closePath(); c.fill();
        }
        c.globalAlpha = 1;
      });
    }
  }

  function paintChart() {
    const ch = state.chart;
    if (!ch.ctx || !ch.static) return;
    const c = ch.ctx;
    const pal = chartPalette();
    const g = geom();
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, ch.canvas.width, ch.canvas.height);
    c.drawImage(ch.static, 0, 0, ch.canvas.width, ch.canvas.height);
    c.setTransform(ch.dpr, 0, 0, ch.dpr, 0, 0);

    // 导出区间 shade（[start,end) 帧边界精确映射）
    if (state.model && state.exportEnd > state.exportStart) {
      const x1 = g.x(state.exportStart);
      const x2 = g.x(state.exportEnd);
      c.fillStyle = pal.interval;
      c.fillRect(x1, g.T, Math.max(1, x2 - x1), g.plotH);
      c.strokeStyle = pal.intervalEdge;
      c.lineWidth = 1;
      c.strokeRect(x1 + 0.5, g.T + 0.5, Math.max(1, x2 - x1 - 1), g.plotH - 1);
    }
    // hover 线
    if (state.hoverFrame != null) {
      const x = g.xc(state.hoverFrame);
      c.strokeStyle = pal.hover;
      c.lineWidth = 1;
      c.setLineDash([3, 4]);
      c.beginPath(); c.moveTo(x, g.T); c.lineTo(x, g.T + g.plotH); c.stroke();
      c.setLineDash([]);
    }
    // 播放/探针头（帧中心）
    if (state.model) {
      const x = g.xc(state.frame);
      c.strokeStyle = pal.play;
      c.lineWidth = 1.6;
      c.beginPath(); c.moveTo(x, g.T - 4); c.lineTo(x, g.T + g.plotH); c.stroke();
      c.fillStyle = pal.play;
      c.beginPath();
      c.moveTo(x - 5, g.T - 4); c.lineTo(x + 5, g.T - 4); c.lineTo(x, g.T + 3);
      c.closePath(); c.fill();
      // 帧号标签
      const label = String(state.frame);
      c.font = '10.5px ui-monospace, Menlo, Consolas, monospace';
      const tw = c.measureText(label).width + 10;
      let lx = x - tw / 2;
      lx = Math.max(g.L, Math.min(g.L + g.plotW - tw, lx));
      c.fillStyle = pal.play;
      c.fillRect(lx, g.T + g.plotH + 6, tw, 15);
      c.fillStyle = '#1a1305';
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(label, lx + tw / 2, g.T + g.plotH + 14);
    }
  }

  /* 图表指针交互 */
  (function wireChartPointer() {
    const canvas = $('chartCanvas');
    let dragging = false;
    const frameFromEvent = (e) => {
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      return geom().frameAtX(px);
    };
    canvas.addEventListener('pointerdown', (e) => {
      if (!state.model) return;
      dragging = true;
      canvas.setPointerCapture(e.pointerId);
      const f = frameFromEvent(e);
      state.hoverFrame = f;
      seek(f);
      hideTipSoon();
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!state.model) return;
      const f = frameFromEvent(e);
      state.hoverFrame = f;
      if (dragging) seek(f, { restartAudio: false });
      showChartTip(e, f);
      paintChart();
    });
    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (state.audio.playing) startPlayback(state.frame);
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', () => {
      state.hoverFrame = null;
      $('chartTip').hidden = true;
      paintChart();
    });
  })();

  let tipHideTimer = null;
  function hideTipSoon() {
    $('chartTip').hidden = true;
    clearTimeout(tipHideTimer);
  }
  function showChartTip(e, f) {
    const tip = $('chartTip');
    const rect = $('chartCanvas').getBoundingClientRect();
    let html = '帧 ' + f.toLocaleString('en-US') + ' · ' + fmtTime(f);
    if (state.chartMode === 'wave') {
      const s = state.fullCache.get(state.returnId);
      if (s && f < s.length) html += '<br/>输出样本 ' + s[f];
    } else if (state.model) {
      const insp = E.inspectFrame(state.model, state.returnId, f);
      const inc = insp.sends.filter((x) => x.included);
      html += '<br/>纳入 ' + inc.length + ' 路，输出 ' + insp.clipped;
    }
    tip.innerHTML = html;
    tip.hidden = false;
    const x = e.clientX - rect.left + 14;
    const y = e.clientY - rect.top + 12;
    tip.style.left = Math.min(x, rect.width - tip.offsetWidth - 8) + 'px';
    tip.style.top = Math.min(y, rect.height - tip.offsetHeight - 8) + 'px';
  }

  /* 图表模式切换 */
  document.querySelectorAll('.chart-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.chart-tab').forEach((b) => b.classList.toggle('active', b === btn));
      state.chartMode = btn.dataset.chart;
      $('chartNote').textContent = state.chartMode === 'wave'
        ? '点击或拖动图表可定位到任意帧；波形为当前耳返整段渲染的 PCM16（琥珀色区间为导出区间）。'
        : '每路发送的 Q8 增益随帧变化；菱形为有效改动起点，置灰行属于被当前耳返排除的同源发送。';
      renderLegend();
      buildChartStatic();
      paintChart();
    });
  });

  /* ---------------- 文件 / ZIP / 拖放加载 ---------------- */

  async function loadFileList(fileList, label) {
    const files = [...fileList];
    const jsonFile = files.find((f) => /(^|\/)case\.json$/i.test(f.name || '')) ||
      files.find((f) => /case\.json$/i.test(f.name || ''));
    if (!jsonFile) throw new Error('所选文件中没有 case.json');
    const json = JSON.parse(await jsonFile.text());
    const binFiles = {};
    for (const f of files) {
      if (/\.wav$/i.test(f.name)) binFiles[f.name] = new Uint8Array(await f.arrayBuffer());
    }
    if (!Object.keys(binFiles).length) throw new Error('没有找到与 case.json 同包的 .wav 文件');
    await loadPack({ json, files: binFiles }, label || ('文件夹：' + (jsonFile.webkitRelativePath || jsonFile.name)));
  }

  $('folderBtn').addEventListener('click', () => $('folderInput').click());
  $('folderInput').addEventListener('change', async (e) => {
    try {
      const first = e.target.files[0];
      const dirName = first && first.webkitRelativePath ? first.webkitRelativePath.split('/')[0] : '案件文件夹';
      await loadFileList(e.target.files, '文件夹：' + dirName);
    } catch (err) {
      console.error(err);
      showBanner('文件夹加载失败：' + err.message, 'err');
      toast(err.message, 'err');
    } finally { e.target.value = ''; }
  });

  $('zipBtn').addEventListener('click', () => $('zipInput').click());
  $('zipInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const pack = await E.loadZipPackage(await file.arrayBuffer());
      await loadPack(pack, file.name);
    } catch (err) {
      console.error('[zip]', err);
      showBanner('ZIP 加载失败：' + err.message, 'err');
      toast('ZIP 加载失败：' + err.message, 'err');
    } finally { e.target.value = ''; }
  });

  $('defaultBtn').addEventListener('click', loadDefaultPack);

  function loadDefaultPack() {
    const dp = window.DEFAULT_CASE_PACK;
    if (!dp || !dp.json) { showBanner('内置案件数据缺失，请运行 node tools/build_default_case.js', 'err'); return; }
    const files = {};
    for (const [name, b64] of Object.entries(dp.filesB64 || {})) files[name] = E.base64ToBytes(b64);
    loadPack({ json: dp.json, files }, dp.sourceLabel || '内置 case1');
  }

  /* 拖放：支持 ZIP、散文件、文件夹（递归 entry 遍历） */
  const dropZone = $('dropZone');
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; dropZone.classList.add('dragover'); });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropZone.classList.remove('dragover'); });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropZone.classList.remove('dragover');
    try {
      const items = e.dataTransfer && e.dataTransfer.items;
      let files = [];
      if (items && items.length && items[0].webkitGetAsEntry) {
        const entries = [];
        for (const it of items) { const en = it.webkitGetAsEntry && it.webkitGetAsEntry(); if (en) entries.push(en); }
        async function walk(entry) {
          if (entry.isFile) {
            await new Promise((res) => entry.file((f) => { files.push(f); res(); }, () => res()));
          } else if (entry.isDirectory) {
            await new Promise((res) => {
              const reader = entry.createReader();
              const readBatch = () => reader.readEntries(async (batch) => {
                if (!batch.length) return res();
                for (const en of batch) await walk(en);
                readBatch();
              }, () => res());
              readBatch();
            });
          }
        }
        for (const en of entries) await walk(en);
      } else if (e.dataTransfer && e.dataTransfer.files) {
        files = [...e.dataTransfer.files];
      }
      if (!files.length) { toast('拖入的内容为空', 'err'); return; }
      const zip = files.find((f) => /\.zip$/i.test(f.name));
      if (zip && files.length === 1) {
        const pack = await E.loadZipPackage(await zip.arrayBuffer());
        await loadPack(pack, zip.name);
      } else if (files.some((f) => /case\.json$/i.test(f.name))) {
        await loadFileList(files, '拖入案件');
      } else if (zip) {
        const pack = await E.loadZipPackage(await zip.arrayBuffer());
        await loadPack(pack, zip.name);
      } else {
        toast('请拖入案件文件夹、含 case.json 的文件组或 .zip 包', 'err');
      }
    } catch (err) {
      console.error('[drop]', err);
      showBanner('拖放加载失败：' + err.message, 'err');
      toast(err.message, 'err');
    }
  });

  /* ---------------- 调试 / 自动化 API ---------------- */

  window.ReturnDesk = {
    engine: E,
    get model() { return state.model; },
    get state() { return state; },
    loadPack,
    loadDefaultPack,
    selectReturn,
    seek: (f) => seek(f, { restartAudio: false }),
    inspect: (f, rid) => E.inspectFrame(state.model, rid || state.returnId, f === undefined ? state.frame : f),
    render: (rid, a, b) => E.renderReturn(state.model, rid || state.returnId, a, b),
    async exportBuffer(rid, a, b) {
      const s = await E.renderReturnChunked(state.model, rid || state.returnId, a, b);
      return E.encodeWavPcm16(s, SR);
    },
    parity: (rid) => runParity(true),
  };

  /* ---------------- 启动 ---------------- */

  applyTheme();
  setupCanvas();
  if (window.DEFAULT_CASE_PACK && window.DEFAULT_CASE_PACK.json) {
    loadDefaultPack();
  } else {
    fetch('cases/case1/case.json')
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(async (json) => {
        const files = {};
        for (const s of json.sources) {
          const ab = await fetch('cases/case1/' + encodeURIComponent(s.file)).then((r) => {
            if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + s.file);
            return r.arrayBuffer();
          });
          files[s.file] = new Uint8Array(ab);
        }
        await loadPack({ json, files }, 'cases/case1（HTTP）');
      })
      .catch((err) => {
        console.warn('内置案件自动加载失败：', err);
        showBanner('未能自动加载内置案件（' + err.message + '）。请点击「加载案件文件夹」或「加载 ZIP 包」。', 'err');
      });
  }
})();
