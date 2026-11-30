/*
 * 蓄水池 Splicer — 交互层
 * 负责：文件导入、片段编辑、撤销/重做、实时重算、蓄水池图表、
 *       试听、导出、往返校验。
 * 核心算法全部在 core.js（window.MP3RS）。
 */
(function () {
  'use strict';
  const M = window.MP3RS;

  /* ---------------- 状态 ---------------- */
  const state = {
    sources: new Map(),          // id -> parsed source
    clips: [],                   // { id, sourceId, startFrame, endFrame, gainStep }
    undo: [],
    redo: [],
    project: null,               // 最近一次成功构建
    projectError: null,
    audioUrl: null,
    sourceSeq: 0,
    clipSeq: 0,
    view: { start: 0, end: 1 },  // 图表可见帧域
    hoverIndex: -1,
    playing: false
  };

  /* ---------------- DOM ---------------- */
  const $ = (id) => document.getElementById(id);
  const el = {
    fileInput: $('fileInput'), dropzone: $('dropzone'), sourceList: $('sourceList'),
    sourceCount: $('sourceCount'), clipList: $('clipList'), clipHint: $('clipHint'),
    btnAddClip: $('btnAddClip'), btnUndo: $('btnUndo'), btnRedo: $('btnRedo'),
    btnExport: $('btnExport'), btnVerify: $('btnVerify'), btnPlay: $('btnPlay'),
    btnClearLog: $('btnClearLog'),
    statFrames: $('statFrames'), statBytes: $('statBytes'), statTime: $('statTime'), statClamp: $('statClamp'),
    canvas: $('reservoirChart'), chartWrap: $('chartWrap'), chartEmpty: $('chartEmpty'),
    tooltip: $('chartTooltip'), vizHint: $('vizHint'),
    toggleArcs: $('toggleArcs'), toggleMarkers: $('toggleMarkers'),
    logList: $('logList'), verifyList: $('verifyList'), hashLine: $('hashLine'),
    clampReport: $('clampReport'), statusText: $('statusText'), statusMeta: $('statusMeta'),
    audioEl: $('audioEl'), scrub: $('scrub'), scrubFill: $('scrubFill'), scrubHead: $('scrubHead'),
    timeLabel: $('timeLabel'), toastRoot: $('toastRoot')
  };

  /* ---------------- 工具 ---------------- */
  const fmtBytes = (n) => {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  };
  const fmtNum = (n) => n.toLocaleString('zh-CN');
  const fmtTime = (s) => {
    if (!isFinite(s)) s = 0;
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, '0')}`;
  };
  const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
  const deepClips = (clips) => clips.map((c) => ({ ...c }));
  const gainLabel = (g) => `${g >= 0 ? '+' : ''}${g}`;
  const dbLabel = (g) => `${g >= 0 ? '+' : ''}${(g * 1.5).toFixed(1)} dB`;

  function toast(title, body, kind) {
    const t = document.createElement('div');
    t.className = 'toast ' + (kind || '');
    const h = document.createElement('div');
    h.className = 'toast-title';
    h.textContent = title;
    t.appendChild(h);
    if (body) {
      const b = document.createElement('div');
      b.className = 'toast-body';
      b.textContent = body;
      t.appendChild(b);
    }
    el.toastRoot.appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity .25s, transform .25s';
      t.style.opacity = '0';
      t.style.transform = 'translateY(6px)';
      setTimeout(() => t.remove(), 260);
    }, 3600);
  }

  function log(kind, title, msg, meta) {
    const li = document.createElement('li');
    li.className = 'log-entry ' + kind;
    const t = document.createElement('div');
    t.className = 'log-title';
    t.textContent = title;
    li.appendChild(t);
    if (msg) {
      const m = document.createElement('div');
      m.className = 'log-msg';
      m.textContent = msg;
      li.appendChild(m);
    }
    if (meta) {
      const mm = document.createElement('div');
      mm.className = 'log-meta';
      mm.textContent = meta;
      li.appendChild(mm);
    }
    el.logList.prepend(li);
    while (el.logList.children.length > 60) el.logList.lastChild.remove();
  }

  /* ---------------- 撤销 / 重做 ---------------- */
  // historyBase 始终保存“最近一次已提交”的状态快照；每次编辑在其后提交它。
  // 素材对象不可变，快照只保存引用（可撤销素材的增删）。
  let historyBase = null;
  function snapshot() {
    return { clips: deepClips(state.clips), sources: [...state.sources.entries()] };
  }
  // 用于判等的轻量键（不含素材对象内容）
  const snapKey = (s) =>
    JSON.stringify({ clips: s.clips, ids: s.sources.map(([id]) => id) });
  function resetHistoryBase() { historyBase = snapshot(); }
  function pushUndo() {
    if (!historyBase) historyBase = { clips: [], sources: [] };
    const now = snapshot();
    if (snapKey(now) === snapKey(historyBase)) return; // 无实际变化
    state.undo.push(historyBase);
    if (state.undo.length > 100) state.undo.shift();
    state.redo.length = 0;
    historyBase = now;
    syncHistoryButtons();
  }
  function restore(snap) {
    state.clips = deepClips(snap.clips);
    state.clipSeq = state.clips.reduce((mx, c) => Math.max(mx, c.id), 0) + 1;
    state.sources = new Map(snap.sources);
    renderSources();
    renderClips();
    recompute();
  }
  function undo() {
    if (!state.undo.length) return;
    state.redo.push(historyBase || snapshot());
    const snap = state.undo.pop();
    restore(snap);
    historyBase = snapshot();
    syncHistoryButtons();
  }
  function redo() {
    if (!state.redo.length) return;
    state.undo.push(historyBase || snapshot());
    const snap = state.redo.pop();
    restore(snap);
    historyBase = snapshot();
    syncHistoryButtons();
  }
  function syncHistoryButtons() {
    el.btnUndo.disabled = state.undo.length === 0;
    el.btnRedo.disabled = state.redo.length === 0;
  }

  /* ---------------- 素材导入 ---------------- */
  async function addFiles(fileList) {
    const files = [...fileList];
    resetHistoryBase();
    for (const f of files) {
      try {
        const buf = new Uint8Array(await f.arrayBuffer());
        addSourceBytes(buf, f.name);
      } catch (e) {
        reportError(e, f.name);
      }
    }
    afterSourcesChanged();
  }

  function addSourceBytes(buf, name) {
    if (state.sources.size >= M.MAX_SOURCES) {
      throw new M.Mp3Error('TOO_MANY_SOURCES', 0, 0, `最多 ${M.MAX_SOURCES} 份素材`);
    }
    const parsed = M.parseMp3(buf, name);
    // 与已有素材一致性（采样率/声道数），偏移指向新文件首音频帧
    const firstOff = parsed.frames[0].offset;
    for (const [, s] of state.sources) {
      if (s.sampleRate !== parsed.sampleRate) {
        throw new M.Mp3Error('MIXED_SAMPLE_RATE', firstOff, 0,
          `“${name}” ${parsed.sampleRate}Hz 与“${s.name}” ${s.sampleRate}Hz 不同`);
      }
      if (s.channels !== parsed.channels) {
        throw new M.Mp3Error('MIXED_CHANNELS', firstOff, 0,
          `“${name}” ${parsed.channels} 声道与“${s.name}” ${s.channels} 声道不同`);
      }
    }
    const id = ++state.sourceSeq;
    parsed.id = id;
    state.sources.set(id, parsed);
    // 默认添加一个覆盖全文件的片段
    state.clips.push({
      id: ++state.clipSeq, sourceId: id,
      startFrame: 0, endFrame: parsed.frames.length, gainStep: 0
    });
    log('ok', '已导入 ' + name,
      `${parsed.frames.length} 帧 · ${(parsed.sampleRate / 1000).toFixed(1)}kHz · ${parsed.channels === 1 ? '单声道' : '双声道'}`,
      parsed.xing ? `源 Xing：${parsed.xing.frames} 帧` : '无 Xing 头');
    return parsed;
  }

  async function addSample(name) {
    try {
      const res = await fetch('samples/' + name);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      resetHistoryBase();
      addSourceBytes(buf, name);
      afterSourcesChanged();
    } catch (e) {
      if (e instanceof M.Mp3Error) reportError(e, name);
      else {
        toast('无法加载样例', '请在项目根目录运行本地服务器（见 README）后重试。', 'error');
        log('error', '样例加载失败', String(e.message || e));
      }
    }
  }

  function afterSourcesChanged() {
    pushUndo();
    renderSources();
    renderClips();
    recompute();
  }

  function removeSource(id) {
    if (!state.sources.has(id)) return;
    resetHistoryBase();
    state.sources.delete(id);
    state.clips = state.clips.filter((c) => c.sourceId !== id);
    pushUndo();
    renderSources();
    renderClips();
    recompute();
  }

  /* ---------------- 渲染素材 ---------------- */
  function renderSources() {
    el.sourceCount.textContent = `${state.sources.size} / ${M.MAX_SOURCES}`;
    el.sourceList.innerHTML = '';
    if (state.sources.size === 0) {
      const li = document.createElement('li');
      li.className = 'clip-empty';
      li.textContent = '尚未导入素材';
      el.sourceList.appendChild(li);
    }
    for (const [id, s] of state.sources) {
      const li = document.createElement('li');
      li.className = 'source-card';
      const name = document.createElement('div');
      name.className = 'src-name';
      name.textContent = s.name;
      name.title = s.name;
      const chip = document.createElement('span');
      chip.className = 'src-chip';
      chip.textContent = `${s.frames.length} 帧`;
      const meta = document.createElement('div');
      meta.className = 'src-meta';
      const crcCount = s.frames.filter((f) => f.header.protectionBit === 0).length;
      meta.textContent = `${(s.sampleRate / 1000).toFixed(1)}kHz · ${s.channels === 1 ? '单声道' : '双声道'} · ${crcCount ? `CRC ${crcCount}/${s.frames.length}` : '无 CRC'} · ${fmtBytes(s.bytes.length)}`;
      const rm = document.createElement('button');
      rm.className = 'src-remove';
      rm.title = '移除素材';
      rm.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
      rm.addEventListener('click', () => removeSource(id));
      li.append(name, chip, meta, rm);
      el.sourceList.appendChild(li);
    }
  }

  /* ---------------- 渲染片段 ---------------- */
  function renderClips() {
    el.clipList.innerHTML = '';
    el.btnAddClip.disabled = state.sources.size === 0;
    el.clipHint.style.display = state.clips.length ? 'none' : '';
    if (!state.clips.length) {
      const li = document.createElement('li');
      li.className = 'clip-empty';
      li.textContent = state.sources.size ? '点击“添加片段”开始拼接' : '先导入素材';
      el.clipList.appendChild(li);
      return;
    }
    state.clips.forEach((c, idx) => {
      const src = state.sources.get(c.sourceId);
      const li = document.createElement('li');
      li.className = 'clip-card';

      const top = document.createElement('div');
      top.className = 'clip-top';
      const num = document.createElement('span');
      num.className = 'clip-index';
      num.textContent = idx + 1;
      const sname = document.createElement('span');
      sname.className = 'clip-src';
      sname.textContent = src ? src.name : '(已删除素材)';
      sname.title = sname.textContent;
      const acts = document.createElement('div');
      acts.className = 'clip-actions';
      const up = mkIconBtn('上移', '<path d="m18 15-6-6-6 6"/>', idx > 0, () => moveClip(idx, -1));
      const down = mkIconBtn('下移', '<path d="m6 9 6 6 6-6"/>', idx < state.clips.length - 1, () => moveClip(idx, 1));
      const del = mkIconBtn('删除', '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>', true, () => deleteClip(idx));
      acts.append(up, down, del);
      top.append(num, sname, acts);

      const fields = document.createElement('div');
      fields.className = 'clip-fields';
      const maxFrame = src ? src.frames.length : 0;
      const startIn = mkNumField('起始帧', c.startFrame, maxFrame, (v) => {
        c.startFrame = clampInt(v, 0, c.endFrame - 1);
        commitClipEdit();
      });
      const endIn = mkNumField('结束帧', c.endFrame, maxFrame, (v) => {
        c.endFrame = clampInt(v, c.startFrame + 1, maxFrame || 1);
        commitClipEdit();
      });

      const gainWrap = document.createElement('div');
      gainWrap.className = 'gain-control';
      const range = document.createElement('input');
      range.type = 'range';
      range.min = '-20';
      range.max = '20';
      range.step = '1';
      range.value = String(c.gainStep);
      range.setAttribute('aria-label', '增益步进');
      const readout = document.createElement('span');
      readout.className = 'gain-readout' + (c.gainStep > 0 ? ' pos' : c.gainStep < 0 ? ' neg' : '');
      readout.textContent = `${gainLabel(c.gainStep)} · ${dbLabel(c.gainStep)}`;
      range.addEventListener('pointerdown', () => { resetHistoryBase(); });
      range.addEventListener('input', () => {
        c.gainStep = clampInt(range.value, -20, 20);
        readout.className = 'gain-readout' + (c.gainStep > 0 ? ' pos' : c.gainStep < 0 ? ' neg' : '');
        readout.textContent = `${gainLabel(c.gainStep)} · ${dbLabel(c.gainStep)}`;
        scheduleRecompute();
      });
      range.addEventListener('change', () => {
        pushUndo();
        recompute();
      });
      gainWrap.append(range, readout);

      const ticks = document.createElement('div');
      ticks.className = 'gain-ticks';
      ticks.innerHTML = '<span>−30 dB</span><span>0</span><span>+30 dB</span>';

      fields.append(startIn, endIn, gainWrap, ticks);
      li.append(top, fields);
      el.clipList.appendChild(li);
    });
  }

  function mkIconBtn(title, path, enabled, onClick) {
    const b = document.createElement('button');
    b.className = 'icon-btn';
    b.title = title;
    b.disabled = !enabled;
    b.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
    b.addEventListener('click', onClick);
    return b;
  }

  function mkNumField(label, value, max, onChange) {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    const l = document.createElement('label');
    l.textContent = label;
    l.title = `范围 0 – ${max}`;
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.min = '0';
    inp.max = String(max);
    inp.value = String(value);
    inp.addEventListener('focus', () => resetHistoryBase());
    inp.addEventListener('change', () => onChange(inp.value));
    wrap.append(l, inp);
    return wrap;
  }

  let clipEditScheduled = false;
  function commitClipEdit() {
    pushUndo();
    renderClips();
    recompute();
  }
  function moveClip(idx, dir) {
    const j = idx + dir;
    if (j < 0 || j >= state.clips.length) return;
    resetHistoryBase();
    const [c] = state.clips.splice(idx, 1);
    state.clips.splice(j, 0, c);
    pushUndo();
    renderClips();
    recompute();
  }
  function deleteClip(idx) {
    resetHistoryBase();
    state.clips.splice(idx, 1);
    pushUndo();
    renderClips();
    recompute();
  }
  function addClip() {
    const firstId = [...state.sources.keys()][0];
    if (firstId === undefined) return;
    const s = state.sources.get(firstId);
    resetHistoryBase();
    state.clips.push({ id: ++state.clipSeq, sourceId: firstId, startFrame: 0, endFrame: s.frames.length, gainStep: 0 });
    pushUndo();
    renderClips();
    recompute();
  }

  /* ---------------- 重算 ---------------- */
  let recomputeRAF = 0;
  function scheduleRecompute() {
    if (recomputeRAF) return;
    recomputeRAF = requestAnimationFrame(() => {
      recomputeRAF = 0;
      recompute();
    });
  }

  function recompute() {
    if (state.sources.size === 0 || state.clips.length === 0) {
      clearProject();
      return;
    }
    try {
      const project = M.buildProject({
        sources: state.sources,
        clips: state.clips,
        options: { keepTags: false }
      });
      state.project = project;
      state.projectError = null;
      applyProject(project);
      el.statusText.textContent = '已重排 · ' + (project.timing ? `${project.timing.planAndEncodeMs}ms` : '');
      el.statusText.style.color = '';
    } catch (e) {
      // 保留原工程与编辑列表，只报告错误
      state.projectError = e;
      reportError(e, null, true);
      el.statusText.textContent = `错误：${e.code}（已保留原状态）`;
      el.statusText.style.color = 'var(--critical)';
    }
  }

  function clearProject() {
    state.project = null;
    state.projectError = null;
    if (state.audioUrl) { URL.revokeObjectURL(state.audioUrl); state.audioUrl = null; }
    el.audioEl.removeAttribute('src');
    el.audioEl.load();
    el.statFrames.textContent = '0';
    el.statBytes.textContent = '0';
    el.statTime.textContent = '—';
    el.statClamp.textContent = '0';
    el.btnExport.disabled = true;
    el.btnVerify.disabled = true;
    el.btnPlay.disabled = true;
    el.chartEmpty.classList.remove('hidden');
    clearChart();
    resetVerify();
    el.clampReport.textContent = '无钳位';
    el.statusText.textContent = state.sources.size ? '等待片段' : '就绪';
    el.statusText.style.color = '';
  }

  function applyProject(p) {
    el.statFrames.textContent = fmtNum(p.frames.length);
    el.statBytes.textContent = fmtBytes(p.file.length);
    el.statTime.textContent = (p.timing ? p.timing.planAndEncodeMs : 0) + 'ms';
    el.statClamp.textContent = fmtNum(p.clampEvents.length);
    el.btnExport.disabled = false;
    el.btnVerify.disabled = false;
    el.btnPlay.disabled = false;
    el.chartEmpty.classList.add('hidden');
    // 音频
    if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
    const blob = new Blob([p.file], { type: 'audio/mpeg' });
    state.audioUrl = URL.createObjectURL(blob);
    el.audioEl.src = state.audioUrl;
    // 视图
    state.view = { start: 0, end: Math.max(1, p.frames.length) };
    // 钳位报告
    renderClampReport(p.clampEvents);
    // 图表
    drawChart();
  }

  function renderClampReport(events) {
    if (!events.length) { el.clampReport.textContent = '无钳位'; return; }
    const rows = events.slice(0, 60).map((e) =>
      `<tr><td>#${e.outputFrame}</td><td>gr${e.gr}</td><td>ch${e.ch}</td><td>${e.rawValue}→${e.clampedValue}</td></tr>`
    ).join('');
    el.clampReport.innerHTML =
      `<table><thead><tr><th>帧</th><th>粒度</th><th>声道</th><th>原始→钳位</th></tr></thead><tbody>${rows}</tbody></table>` +
      (events.length > 60 ? `<div style="margin-top:6px;color:var(--text-tertiary)">……共 ${events.length} 条</div>` : '');
  }

  function reportError(e, fileName, keepState) {
    const isMp3 = e && e.code;
    const title = isMp3 ? `${fileName ? fileName + ' · ' : ''}${e.code}` : '错误';
    const parts = [];
    if (isMp3) {
      parts.push(e.message || M.ERROR_CODES[e.code] || e.code);
      const meta = [];
      if (e.byteOffset != null) meta.push(`byteOffset=${e.byteOffset}`);
      if (e.frameIndex != null) meta.push(`frameIndex=${e.frameIndex}`);
      log('error', title, parts.join(''), meta.join(' · '));
      toast(title, (e.message || '') + (meta.length ? `（${meta.join(', ')}）` : ''), 'error');
    } else {
      log('error', title, String(e && e.message || e));
      toast(title, String(e && e.message || e), 'error');
    }
  }

  /* ---------------- 图表 ---------------- */
  const canvas = el.canvas;
  const ctx = canvas.getContext('2d');
  let chartW = 0, chartH = 0, dpr = 1;
  const PAD = { l: 46, r: 16, t: 16, b: 30 };

  function resizeCanvas() {
    const r = el.chartWrap.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    chartW = Math.max(10, r.width);
    chartH = Math.max(10, r.height);
    canvas.width = Math.round(chartW * dpr);
    canvas.height = Math.round(chartH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawChart();
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function niceTicks(min, max, count) {
    const span = max - min;
    if (span <= 0) return [min];
    const raw = span / count;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    let step;
    if (norm < 1.5) step = 1; else if (norm < 3) step = 2; else if (norm < 7) step = 5; else step = 10;
    step *= mag;
    const ticks = [];
    const start = Math.ceil(min / step) * step;
    for (let v = start; v <= max + 1e-9; v += step) ticks.push(+v.toFixed(6));
    return ticks;
  }

  function clearChart() {
    ctx.clearRect(0, 0, chartW, chartH);
  }

  function xOfFrame(i) {
    const n = Math.max(1, (state.view.end - state.view.start) - 1);
    return PAD.l + ((i - state.view.start) / n) * (chartW - PAD.l - PAD.r);
  }
  function frameOfX(x) {
    const n = (state.view.end - state.view.start) - 1;
    const t = (x - PAD.l) / (chartW - PAD.l - PAD.r);
    return Math.round(state.view.start + t * n);
  }
  function yOfU(u) {
    const plotH = chartH - PAD.t - PAD.b;
    return PAD.t + (1 - u / M.RESERVOIR_MAX) * plotH;
  }

  function drawChart() {
    const p = state.project;
    clearChart();
    if (!p) return;
    const c1 = cssVar('--series-1');
    const c2 = cssVar('--series-2');
    const c3 = cssVar('--series-3');
    const c4 = cssVar('--series-4');
    const lineC = cssVar('--line');
    const lineStrong = cssVar('--line-strong');
    const textC = cssVar('--text-secondary');
    const plotL = PAD.l, plotR = chartW - PAD.r, plotT = PAD.t, plotB = chartH - PAD.b;
    const plotW = plotR - plotL, plotH = plotB - plotT;
    const N = p.frames.length;

    // 网格 + y 轴刻度 (0,128,256,384,511)
    ctx.save();
    ctx.strokeStyle = lineC;
    ctx.fillStyle = textC;
    ctx.lineWidth = 1;
    ctx.font = '10px ' + cssVar('--font');
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const u of [0, 128, 256, 384, 511]) {
      const y = Math.round(yOfU(u)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(plotL, y);
      ctx.lineTo(plotR, y);
      ctx.stroke();
      ctx.fillText(String(u), plotL - 8, y);
    }
    // x 轴刻度
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xTicks = niceTicks(state.view.start, state.view.end - 1, 8);
    for (const v of xTicks) {
      if (v < state.view.start || v > state.view.end - 1) continue;
      const x = Math.round(xOfFrame(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, plotT);
      ctx.lineTo(x, plotB);
      ctx.globalAlpha = 0.6;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillText(fmtNum(Math.round(v)), x, plotB + 6);
    }
    // 轴标签（右对齐到绘图区末端，避免与末位刻度重叠）
    ctx.textAlign = 'right';
    ctx.fillStyle = textC;
    ctx.fillText('帧', plotR, plotB + 20);
    ctx.restore();

    // 弧：跨帧回退
    if (el.toggleArcs.checked && p.slotStarts) {
      drawArcs(p, c2, plotL, plotR, plotT, plotB);
    }

    // 蓄水池曲线
    const before = p.layout.reservoirBefore; // 每帧写入前 u
    ctx.save();
    ctx.strokeStyle = c1;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    const step = Math.max(1, Math.floor(N / (plotW * 2)));
    let started = false;
    for (let i = 0; i < N; i += step) {
      const x = xOfFrame(i);
      const y = yOfU(before[i]);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    // 末点
    if (N > 0) {
      const x = xOfFrame(N - 1), y = yOfU(before[N - 1]);
      ctx.lineTo(x, y);
    }
    ctx.stroke();
    // 曲线下方淡淡填充
    ctx.lineTo(xOfFrame(N - 1), plotB);
    ctx.lineTo(xOfFrame(0), plotB);
    ctx.closePath();
    ctx.fillStyle = hexA(c1, 0.1);
    ctx.fill();
    ctx.restore();

    // 标记：片段边界 / 钳位
    if (el.toggleMarkers.checked) {
      const bounds = clipBoundaries(p);
      ctx.save();
      ctx.strokeStyle = hexA(c3, 0.75);
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      for (const b of bounds) {
        if (b < state.view.start || b > state.view.end) continue;
        const x = Math.round(xOfFrame(b)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, plotT);
        ctx.lineTo(x, plotB);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      // 钳位点
      if (p.clampEvents.length) {
        ctx.fillStyle = c4;
        const seen = new Set();
        for (const e of p.clampEvents) {
          if (e.outputFrame < state.view.start || e.outputFrame > state.view.end) continue;
          if (seen.has(e.outputFrame)) continue;
          seen.add(e.outputFrame);
          const x = xOfFrame(e.outputFrame);
          const y = yOfU(before[e.outputFrame] || 0);
          ctx.beginPath();
          ctx.arc(x, y, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // hover 十字线
    if (state.hoverIndex >= 0 && state.hoverIndex < N) {
      const x = Math.round(xOfFrame(state.hoverIndex)) + 0.5;
      ctx.save();
      ctx.strokeStyle = lineStrong;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, plotT);
      ctx.lineTo(x, plotB);
      ctx.stroke();
      ctx.fillStyle = c1;
      ctx.beginPath();
      ctx.arc(x, yOfU(before[state.hoverIndex]), 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = cssVar('--surface-1');
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }
    // 坐标框
    ctx.strokeStyle = lineStrong;
    ctx.lineWidth = 1;
    ctx.strokeRect(plotL + 0.5, plotT + 0.5, plotW, plotH);
  }

  function drawArcs(p, color, plotL, plotR, plotT, plotB) {
    const { slotStarts, layout } = p;
    const before = layout.reservoirBefore;
    const N = p.frames.length;
    // 对每帧：载荷起始流位置 C = O_i - mdb_i，找包含它的槽位帧 j
    const arcs = [];
    let bi = 0;
    for (let i = 0; i < N; i++) {
      const mdb = layout.plan[i].mainDataBegin;
      if (!mdb) continue;
      const Oi = slotStarts[i];
      const C = Oi - mdb;
      // 找 j 使 slotStarts[j] <= C < slotStarts[j]+slotSize（二分）
      let lo = 0, hi = i;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (slotStarts[mid] <= C) lo = mid; else hi = mid - 1;
      }
      const j = lo;
      if (j !== i) arcs.push([j, i]);
    }
    if (!arcs.length) return;
    ctx.save();
    ctx.strokeStyle = hexA(color, 0.55);
    ctx.lineWidth = 1.1;
    // 弧太多时抽样，保证可读
    const maxDraw = Math.min(arcs.length, 160);
    const stride = Math.max(1, Math.floor(arcs.length / maxDraw));
    for (let k = 0; k < arcs.length; k += stride) {
      const [j, i] = arcs[k];
      if (i < state.view.start || j > state.view.end) continue;
      const x1 = xOfFrame(Math.max(j, state.view.start));
      const x2 = xOfFrame(Math.min(i, state.view.end));
      if (x2 - x1 < 1.5) continue;
      // 端点锚在两端蓄水池状态点上，向上拱起，与曲线相连
      const y1 = yOfU(before[j]);
      const y2 = yOfU(before[i]);
      const yTop = Math.min(y1, y2);
      const lift = Math.min(yTop - plotT - 4, 8 + Math.abs(x2 - x1) * 0.45);
      if (lift < 2) continue;
      const midx = (x1 + x2) / 2;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo(midx, yTop - lift, x2, y2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function clipBoundaries(p) {
    // 输出序列里 clipIndex 变化处
    const seq = p.outputSequence;
    if (!seq) return [];
    const out = [];
    let last = -1;
    for (let i = 0; i < seq.length; i++) {
      if (seq[i].clipIndex !== last) { out.push(i); last = seq[i].clipIndex; }
    }
    return out;
  }

  function hexA(hex, a) {
    let h = hex.replace('#', '');
    if (h.length === 3) h = h.split('').map((x) => x + x).join('');
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${a})`;
  }

  /* ---------------- 图表交互 ---------------- */
  let dragging = false, dragStartX = 0, dragViewStart = 0, dragViewEnd = 0, moved = false;

  canvas.addEventListener('pointermove', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    if (dragging) {
      const dx = x - dragStartX;
      const framesPerPx = (dragViewEnd - dragViewStart) / (chartW - PAD.l - PAD.r);
      let s = dragViewStart - dx * framesPerPx;
      let e = dragViewEnd - dx * framesPerPx;
      const span = dragViewEnd - dragViewStart;
      const N = state.project ? state.project.frames.length : 1;
      if (s < 0) { s = 0; e = span; }
      if (e > N) { e = N; s = Math.max(0, N - span); }
      state.view = { start: s, end: e };
      if (Math.abs(dx) > 3) moved = true;
      drawChart();
      return;
    }
    hoverAt(x, y);
  });

  canvas.addEventListener('pointerdown', (ev) => {
    const rect = canvas.getBoundingClientRect();
    dragging = true; moved = false;
    dragStartX = ev.clientX - rect.left;
    dragViewStart = state.view.start;
    dragViewEnd = state.view.end;
    canvas.setPointerCapture(ev.pointerId);
    canvas.style.cursor = 'grabbing';
  });
  canvas.addEventListener('pointerup', (ev) => {
    dragging = false;
    canvas.style.cursor = 'crosshair';
  });
  canvas.addEventListener('pointerleave', () => {
    hideTooltip();
    state.hoverIndex = -1;
    drawChart();
  });
  canvas.addEventListener('wheel', (ev) => {
    if (!state.project) return;
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const N = state.project.frames.length;
    const focus = frameOfX(x);
    const factor = ev.deltaY > 0 ? 1.18 : 1 / 1.18;
    const span = state.view.end - state.view.start;
    let newSpan = Math.max(4, Math.min(N, span * factor));
    const t = (focus - state.view.start) / span;
    let s = focus - t * newSpan;
    let e = s + newSpan;
    if (s < 0) { s = 0; e = newSpan; }
    if (e > N) { e = N; s = Math.max(0, N - newSpan); }
    state.view = { start: s, end: e };
    drawChart();
  }, { passive: false });
  canvas.addEventListener('dblclick', () => {
    if (!state.project) return;
    state.view = { start: 0, end: Math.max(1, state.project.frames.length) };
    drawChart();
  });

  function hoverAt(x, y) {
    const p = state.project;
    if (!p || x < PAD.l || x > chartW - PAD.r || y < PAD.t || y > chartH - PAD.b) {
      hideTooltip(); state.hoverIndex = -1; drawChart(); return;
    }
    let i = frameOfX(x);
    i = Math.max(0, Math.min(p.frames.length - 1, i));
    state.hoverIndex = i;
    drawChart();
    showTooltip(i, x, y);
  }

  function showTooltip(i, x, y) {
    const p = state.project;
    const plan = p.layout.plan[i];
    const bef = p.layout.reservoirBefore[i];
    const aft = p.layout.reservoirAfter[i];
    const seq = p.outputSequence;
    const seqItem = plan.preamble ? null : seq[outputSeqIndex(p, i)];
    const h = p.frames[i] ? M.parseHeader(p.frames[i].bytes, 0) : null;
    const t = el.tooltip;
    t.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'tt-title';
    title.textContent = `帧 #${i}${plan.preamble ? '（静音前导）' : ''}`;
    t.appendChild(title);
    const rows = [
      ['写入前 u', String(bef) + ' B'],
      ['写入后 u', String(aft) + ' B'],
      ['main_data_begin', String(plan.mainDataBegin)],
    ];
    if (h) rows.push(['码率', `${M.BITRATES[plan.bitrateIndex]} kbps`]);
    if (seqItem) {
      rows.push(['载荷 d', String(seqItem.frame.sideInfo.dataBytes) + ' B']);
      rows.push(['增益', gainLabel(seqItem.gainStep)]);
    }
    if (plan.paddingBytes) rows.push(['补零', String(plan.paddingBytes) + ' B']);
    for (const [k, v] of rows) {
      const r = document.createElement('div');
      r.className = 'tt-row';
      const kk = document.createElement('span'); kk.textContent = k;
      const vv = document.createElement('b'); vv.textContent = v;
      r.append(kk, vv);
      t.appendChild(r);
    }
    t.classList.add('show');
    const tw = t.offsetWidth, th = t.offsetHeight;
    let tx = x, ty = y - 12;
    if (tx - tw / 2 < 4) tx = tw / 2 + 4;
    if (tx + tw / 2 > chartW - 4) tx = chartW - tw / 2 - 4;
    if (ty - th < 4) ty = y + th + 20;
    t.style.left = tx + 'px';
    t.style.top = ty + 'px';
  }

  function outputSeqIndex(p, i) {
    // 前导帧个数
    return i - p.layout.preambleCount;
  }

  function hideTooltip() { el.tooltip.classList.remove('show'); }

  /* ---------------- 导出 ---------------- */
  function exportMp3() {
    const p = state.project;
    if (!p) return;
    const blob = new Blob([p.file], { type: 'audio/mpeg' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = `spliced-${ts}.mp3`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    log('ok', '已导出 MP3', `${fmtNum(p.frames.length)} 帧 · ${fmtBytes(p.file.length)}`, `payloadHash=0x${p.payloadHash.toString(16)}`);
    // 导出后自动做往返校验
    verify();
  }

  /* ---------------- 往返校验 ---------------- */
  function resetVerify() {
    el.verifyList.querySelectorAll('.verify-item').forEach((li) => {
      li.classList.remove('pass', 'fail', 'pending');
    });
    el.hashLine.textContent = '—';
  }
  function setVerify(k, status) {
    const li = el.verifyList.querySelector(`.verify-item[data-k="${k}"]`);
    if (!li) return;
    li.classList.remove('pass', 'fail', 'pending');
    if (status) li.classList.add(status);
  }
  function verify() {
    const p = state.project;
    if (!p) return;
    resetVerify();
    ['payload', 'gain', 'crc'].forEach((k) => setVerify(k, 'pending'));
    const expected = { payloadHash: p.payloadHash, gains: p.gains, frames: p.frames };
    const res = M.verifyRoundTrip(p.file, expected);
    if (res.error) {
      ['payload', 'gain', 'crc'].forEach((k) => setVerify(k, 'fail'));
      el.hashLine.textContent = `校验失败：${res.error.code} ${res.error.message}`;
      log('error', '往返校验失败', `${res.error.code}`, res.error.byteOffset != null ? `byteOffset=${res.error.byteOffset}` : '');
      return;
    }
    setVerify('payload', res.payloadMatch ? 'pass' : 'fail');
    setVerify('gain', res.gainMatch ? 'pass' : 'fail');
    setVerify('crc', res.crcOk ? 'pass' : 'fail');
    el.hashLine.textContent = `payloadHash 0x${res.payloadHash.toString(16).padStart(8, '0')} · ${res.frameCount} 帧`;
    if (res.ok) {
      log('ok', '往返校验通过', '载荷哈希 / 增益 / CRC-16 全部一致', `0x${res.payloadHash.toString(16)}`);
    } else {
      log('error', '往返校验不一致',
        `payload=${res.payloadMatch} gain=${res.gainMatch} crc=${res.crcOk}`);
    }
  }

  /* ---------------- 音频 ---------------- */
  el.btnPlay.addEventListener('click', () => {
    if (!state.audioEl.src) return;
    if (state.audioEl.paused) {
      state.audioEl.play().catch((e) => toast('无法播放', String(e.message || e), 'error'));
    } else {
      state.audioEl.pause();
    }
  });
  el.audioEl.addEventListener('play', () => {
    el.btnPlay.innerHTML = '<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
  });
  el.audioEl.addEventListener('pause', () => {
    el.btnPlay.innerHTML = '<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  });
  el.audioEl.addEventListener('timeupdate', updateScrub);
  el.audioEl.addEventListener('loadedmetadata', updateScrub);
  function updateScrub() {
    const a = el.audioEl;
    const dur = a.duration || 0;
    const cur = a.currentTime || 0;
    const pct = dur ? (cur / dur) * 100 : 0;
    el.scrubFill.style.width = pct + '%';
    el.scrubHead.style.left = pct + '%';
    el.timeLabel.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
  }
  el.scrub.addEventListener('click', (ev) => {
    const a = el.audioEl;
    if (!a.duration) return;
    const r = el.scrub.getBoundingClientRect();
    a.currentTime = ((ev.clientX - r.left) / r.width) * a.duration;
  });

  /* ---------------- 事件绑定 ---------------- */
  el.fileInput.addEventListener('change', (e) => {
    if (e.target.files.length) addFiles(e.target.files);
    e.target.value = '';
  });
  el.dropzone.addEventListener('click', (e) => {
    if (e.target.tagName !== 'LABEL') el.fileInput.click();
  });
  ['dragenter', 'dragover'].forEach((ev) =>
    el.dropzone.addEventListener(ev, (e) => { e.preventDefault(); el.dropzone.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) =>
    el.dropzone.addEventListener(ev, (e) => { e.preventDefault(); el.dropzone.classList.remove('dragover'); }));
  el.dropzone.addEventListener('drop', (e) => {
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });
  document.querySelectorAll('[data-sample]').forEach((b) =>
    b.addEventListener('click', () => addSample(b.dataset.sample)));

  el.btnAddClip.addEventListener('click', addClip);
  el.btnUndo.addEventListener('click', undo);
  el.btnRedo.addEventListener('click', redo);
  el.btnExport.addEventListener('click', exportMp3);
  el.btnVerify.addEventListener('click', verify);
  el.btnClearLog.addEventListener('click', () => { el.logList.innerHTML = ''; });

  el.toggleArcs.addEventListener('change', drawChart);
  el.toggleMarkers.addEventListener('change', drawChart);

  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    if (e.key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((e.key === 'z' && e.shiftKey) || e.key === 'y') { e.preventDefault(); redo(); }
  });

  window.addEventListener('resize', resizeCanvas);
  if (window.ResizeObserver) new ResizeObserver(resizeCanvas).observe(el.chartWrap);

  /* ---------------- 主题跟随 ---------------- */
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const apply = () => {
      document.documentElement.setAttribute('data-theme', mq.matches ? 'light' : 'dark');
      drawChart();
    };
    mq.addEventListener('change', apply);
    apply();
  }

  /* ---------------- 初始化 ---------------- */
  function init() {
    // 隐藏初始空状态下的图表
    el.chartEmpty.classList.remove('hidden');
    syncHistoryButtons();
    resizeCanvas();
    if (location.protocol === 'file:') {
      const li = document.createElement('li');
      li.className = 'log-entry warn';
      li.innerHTML = '<div class="log-title">检测到 file:// 打开</div><div class="log-msg">样例按钮通过 fetch 读取，需本地服务器（如 <code>python3 -m http.server</code>）。手动拖入文件不受影响。</div>';
      el.logList.appendChild(li);
    }
    log('info', '就绪', '拖入最多 4 份同采样率、同声道数的 MPEG-1 Layer III 文件，或点击样例。');
  }
  init();

  // 便于自动化测试/调试
  window.__splicer = { state, recompute, addSourceBytes, addFileBytes: (b, n) => { addSourceBytes(b, n); afterSourcesChanged(); }, verify, exportMp3 };
})();
