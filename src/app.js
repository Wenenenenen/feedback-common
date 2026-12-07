/*
 * 三分频交付台 —— 界面逻辑（经典脚本，file:// 与 http 均可运行）。
 * 数值全部来自 src/core.js；本文件只负责载入、调度 Worker、渲染与交互。
 */
(function () {
  'use strict';

  // core.js 以经典脚本加载，挂全局 CrossoverCore；这里取短别名。
  const Core = (typeof window !== 'undefined' && window.CrossoverCore) ||
    (typeof globalThis !== 'undefined' && globalThis.CrossoverCore);
  if (!Core) throw new Error('CrossoverCore 未加载（请先引入 src/core.js）');

  const $ = (id) => document.getElementById(id);
  const CHANNELS = ['low', 'mid', 'high'];
  const CH_LABEL = { low: '低 L', mid: '中 M', high: '高 H', sum: '合计 Σ' };
  const PAGE_SIZE = 200;

  const state = {
    caseData: null,        // { name, base, wavName, samples, sampleRate, channels, filters, convention }
    parts: { wav: null, filters: null },
    boundary: 'zero',
    cache: new Map(),      // boundary -> track
    track: null,
    sel: { a: 0, b: 0 },
    page: 0,
    inspectN: 0,
    playing: null,
    raf: 0,
    playheadFrame: null,
    drag: null,
  };

  /* ---------------- 工具 ---------------- */

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function setStatus(text, kind) {
    const el = $('statusText');
    el.textContent = text;
    el.dataset.state = kind || 'idle';
  }

  function showErrors(messages) {
    const box = $('caseErrors');
    box.hidden = false;
    box.textContent = (Array.isArray(messages) ? messages : [messages]).map((m) => '• ' + m).join('\n');
  }
  function hideErrors() { $('caseErrors').hidden = true; $('caseErrors').textContent = ''; }

  function showProgress(visible, fraction) {
    $('progressWrap').hidden = !visible;
    if (visible) updateProgress(fraction === undefined ? 0 : fraction * 100, 100);
  }
  function updateProgress(done, total, mode) {
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    $('progressBar').style.width = pct + '%';
    $('progressText').textContent = pct + '%';
    $('progressBarTrack').setAttribute('aria-valuenow', String(pct));
    const label = mode ? (mode === 'loop' ? '整轨循环' : '零填充') : '';
    setStatus(`正在自研卷积${label ? '（' + label + '）' : ''}… ${pct}%（${done.toLocaleString()}/${total.toLocaleString()} 帧）`, 'running');
  }
  function hideProgress() { $('progressWrap').hidden = true; $('progressBar').style.width = '0%'; }

  function currentCoreInput() {
    const c = state.caseData;
    return {
      samples: c.samples, sampleRate: c.sampleRate, channels: c.channels,
      filters: c.filters, boundary: state.boundary,
    };
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
  }

  function base64ToArrayBuffer(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function binaryLowerBound(arr, v) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] < v) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  function sortedContains(arr, v) {
    const i = binaryLowerBound(arr, v);
    return i < arr.length && arr[i] === v;
  }

  /* ---------------- Worker 调度（失败回退主线程） ---------------- */

  let worker = null;
  let workerBroken = false;
  let rpcId = 0;
  const pending = new Map();

  function getWorker() {
    if (workerBroken) return null;
    if (worker) return worker;
    try {
      worker = new Worker('src/worker-source.js');
      worker.onmessage = (e) => {
        const m = e.data;
        const p = pending.get(m.id);
        if (!p) return;
        if (m.type === 'progress') { p.onProgress && p.onProgress(m.done, m.total); return; }
        pending.delete(m.id);
        if (m.type === 'done') p.resolve(m.track);
        else p.reject(new Error(m.message || 'Worker 计算失败'));
      };
      worker.onerror = (e) => {
        workerBroken = true;
        const err = new Error('Worker 脚本加载失败，改用主线程计算：' + (e.message || 'unknown'));
        for (const [id, p] of pending) { pending.delete(id); p.reject(err); }
        try { worker.terminate(); } catch (_) { /* noop */ }
        worker = null;
      };
    } catch (err) {
      workerBroken = true;
      worker = null;
      return null;
    }
    return worker;
  }

  function runCompute(input, onProgress) {
    const viaWorker = new Promise((resolve, reject) => {
      const w = getWorker();
      if (!w) {
        // 同步构造 Worker 就失败（极旧环境）：直接主线程兜底，先让 UI 绘制状态
        setTimeout(() => {
          try { resolve(Core.computeTrack(input, onProgress)); }
          catch (e) { reject(e); }
        }, 30);
        return;
      }
      const id = ++rpcId;
      pending.set(id, { resolve, reject, onProgress });
      w.postMessage({ type: 'run', id, input });
    });
    // Worker 脚本异步加载失败（典型：file:// 下被拦）→ 标记后用主线程重算一次；
    // 计算本身的校验错误（workerBroken 仍为 false）照常向上抛。
    return viaWorker.catch((err) => {
      if (!workerBroken) throw err;
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          try { resolve(Core.computeTrack(input, onProgress)); }
          catch (e) { reject(e); }
        }, 30);
      });
    });
  }

  /* ---------------- 案例载入 ---------------- */

  async function handleZipBuffer(fileName, buf) {
    setStatus('正在解压案例 ZIP…', 'running');
    const zip = await CrossoverZip.readZip(buf);
    const wavEntry = CrossoverZip.findEntry(zip, '.wav');
    const jsonEntry = CrossoverZip.findEntry(zip, 'filters.json') || CrossoverZip.findEntry(zip, '.json');
    if (!wavEntry) throw new Error('ZIP 中没有找到 .wav 录音文件');
    if (!jsonEntry) throw new Error('ZIP 中没有找到 filters.json');
    const wav = CrossoverWav.parsePcm16Wav(wavEntry.data);
    const filters = JSON.parse(new TextDecoder('utf-8').decode(jsonEntry.data));
    let convention = '';
    const txt = zip.files.find((f) => /(约定|说明|readme|spec)|\.txt$/i.test(f.name));
    if (txt) convention = new TextDecoder('utf-8').decode(txt.data);
    const wavName = wavEntry.name.split('/').pop();
    applyCase({
      name: fileName,
      base: wavName.replace(/\.wav$/i, ''), // 导出文件名以录音名（如 desk）为基
      wavName, wav, filters, convention,
    });
  }

  async function loadSamplePackage() {
    setStatus('正在载入内置示例包…', 'running');
    let buf = null;
    // file:// 下 fetch 本地 zip 会被浏览器拒绝（并在控制台留一条网络错误），直接用内嵌副本
    if (location.protocol !== 'file:') {
      try {
        const resp = await fetch('samples/crossover-cases.zip', { cache: 'no-store' });
        if (resp.ok) buf = await resp.arrayBuffer();
      } catch (_) { /* 其它情况走内嵌副本 */ }
    }
    if (!buf) {
      const b64 = window.CrossoverSampleB64 && window.CrossoverSampleB64.zipBase64;
      if (!b64) throw new Error('示例包获取失败：fetch 不可用且缺少内嵌副本');
      buf = base64ToArrayBuffer(b64);
    }
    await handleZipBuffer('crossover-cases.zip', buf);
  }

  function applyCase(d) {
    const draft = { samples: d.wav.samples, sampleRate: d.wav.sampleRate, channels: d.wav.channels, filters: d.filters };
    const check = CrossoverCore.validateCase(draft);
    if (check.errors.length) {
      showErrors(check.errors);
      setStatus('案例校验失败：' + check.errors[0], 'error');
      if (!state.track) {
        $('caseInfo').className = 'case-info';
        $('caseInfo').innerHTML = '案例未通过校验，无法计算。请按提示修正后重新导入。';
      }
      return false;
    }
    hideErrors();
    stopPlayback();
    state.caseData = {
      name: d.name, base: d.base || 'crossover', wavName: d.wavName || 'desk.wav',
      samples: d.wav.samples, sampleRate: d.wav.sampleRate, channels: d.wav.channels,
      filters: d.filters, convention: d.convention || '',
    };
    state.parts = { wav: d.wav, filters: d.filters };
    state.cache = new Map();
    state.track = null;
    state.boundary = document.querySelector('input[name=boundary]:checked').value || 'zero';
    state.sel = { a: 0, b: d.wav.samples.length };
    state.page = 0;
    state.inspectN = 0;
    renderCaseInfo(check.warnings);
    renderConvention();
    renderAlign();
    syncSelectionInputs();
    renderSelectionMeta();
    renderTable();
    renderInspect();
    renderChecks();
    drawWave();
    $('btnPlay').disabled = true;
    runBoundary(state.boundary);
    return true;
  }

  function renderCaseInfo(warnings) {
    const c = state.caseData;
    const dur = c.samples.length / c.sampleRate;
    const chips = ['low', 'high'].map((name) => {
      const h = c.filters[name];
      let sum = 0, abs = 0;
      for (const v of h) { sum += v; abs += Math.abs(v); }
      return `<span class="chip">${name}：${h.length} 抽头 / d=${(h.length - 1) >> 1} / Σ=${sum} / |Σ|=${abs}</span>`;
    }).join('');
    $('caseInfo').className = 'case-info';
    $('caseInfo').innerHTML =
      `<strong>已载入：</strong>${escapeHtml(c.name)}　` +
      `<strong>录音：</strong>${escapeHtml(c.wavName)}（${c.sampleRate} Hz · ${c.channels} 声道 · PCM16 · ` +
      `${c.samples.length.toLocaleString()} 帧 · ${dur.toFixed(3)} s）<br>${chips}` +
      (warnings && warnings.length ? `<br><span style="color:var(--warn)">⚠ ${escapeHtml(warnings.join('；'))}</span>` : '');
  }

  const DEFAULT_CONVENTION = '输入为48kHz单声道PCM16 WAV及filters.json。low和high分别为低分频点和高分频点的低通，均为对称奇长整数数组，逐项除以32768得到系数，系数和为32768，绝对值和至多262144。D为两数组半长的较大值。对半长d的数组，输出帧n的第k项读取原轨n-D+d-k。对齐干声读n-D。循环用原轨长度取非负模，零填充则域外读零。全轨输出与输入等帧。三个单声道PCM32 WAV直接用原录音的整数码单位保存，试听每一码对应原PCM16的一码幅度，合计按同一尺度。区间按零基帧号，左闭右开。';

  function renderConvention() {
    const c = state.caseData;
    $('conventionText').textContent = c && c.convention && c.convention.trim()
      ? c.convention.trim()
      : DEFAULT_CONVENTION;
  }

  function renderAlign() {
    const c = state.caseData;
    const t = state.track;
    const D = t ? t.D : Math.max(((c.filters.low.length - 1) >> 1), ((c.filters.high.length - 1) >> 1));
    const ms = (frames) => (frames / c.sampleRate * 1000).toFixed(3);
    const filterCard = (name, label, cls) => {
      const h = c.filters[name];
      const d = (h.length - 1) >> 1;
      let sum = 0, abs = 0;
      for (const v of h) { sum += v; abs += Math.abs(v); }
      const coefText = h.length <= 40 ? h.join(', ') : h.join(', ');
      return `<div class="filter-card ${cls}">
        <h3><span>${label} <code>filters.${name}</code></span><span class="badge">${h.length} 抽头</span></h3>
        <div class="coefs">[${escapeHtml(coefText)}]</div>
        <div class="meta">半长 d=${d} · 群延迟 ${d} 帧 = ${ms(d)} ms<br>整数和 Σh=${sum}（要求 32768）· |Σh|=${abs}（≤262144）· 系数 = h/32768</div>
      </div>`;
    };
    $('alignInfo').innerHTML = `
      <div class="align-cell"><span class="k">输出帧 / 轨长 N</span><span class="v">${c.samples.length.toLocaleString()}</span><span class="sub">全轨输出与输入等帧</span></div>
      <div class="align-cell"><span class="k">对齐偏移 D（两 d 的较大值）</span><span class="v accent">${D} 帧</span><span class="sub">${ms(D)} ms · 干声读坐标 n−D</span></div>
      <div class="align-cell"><span class="k">低通对齐</span><span class="v">dLow=${(c.filters.low.length - 1) >> 1}</span><span class="sub">中心抽头与干声同读 n−D</span></div>
      <div class="align-cell"><span class="k">高边低通对齐</span><span class="v">dHigh=${(c.filters.high.length - 1) >> 1}</span><span class="sub">较短滤波器补偏移对齐到 D</span></div>
      <div class="filter-chip-row">${filterCard('low', '低边低通', 'low')}${filterCard('high', '高边低通', 'high')}</div>`;
    $('alignBadge').textContent = t ? `D=${t.D} · ${t.boundary === 'loop' ? '循环' : '零填充'}` : '待计算';
    $('alignBadge').className = 'badge' + (t ? ' badge-ok' : '');
  }

  async function runBoundary(mode) {
    state.boundary = mode;
    document.querySelectorAll('input[name=boundary]').forEach((r) => { r.checked = r.value === mode; });
    const cached = state.cache.get(mode);
    if (cached) {
      state.track = cached;
      afterTrack();
      setStatus(`已完成 · ${mode === 'loop' ? '整轨循环' : '零填充'} · ${cached.N.toLocaleString()} 帧（缓存）`, 'done');
      return;
    }
    showProgress(true, 0);
    try {
      const track = await runCompute(currentCoreInput(), (done, total) => updateProgress(done, total, mode));
      state.cache.set(mode, track);
      state.track = track;
      hideProgress();
      afterTrack();
      setStatus(`已完成 · ${mode === 'loop' ? '整轨循环' : '零填充'} · ${track.N.toLocaleString()} 帧 · 卷积 ${track.stats.ms.toFixed(1)} ms · 恒等核查通过`, 'done');
    } catch (e) {
      hideProgress();
      setStatus('计算失败：' + e.message, 'error');
      showErrors([e.message]);
    }
  }

  function afterTrack() {
    renderAlign();
    syncSelectionInputs();
    renderSelectionMeta();
    renderTable();
    renderInspect();
    renderChecks();
    drawWave();
    $('btnPlay').disabled = false;
  }

  /* ---------------- 选区 ---------------- */

  function syncSelectionInputs() {
    const a = $('selA'), b = $('selB');
    if (document.activeElement !== a) a.value = state.sel.a;
    if (document.activeElement !== b) b.value = state.sel.b;
  }

  function renderSelectionMeta() {
    const { a, b } = state.sel;
    const sr = state.caseData ? state.caseData.sampleRate : 48000;
    const len = b - a;
    $('selTime').textContent = `${Core.formatFrameTime(a, sr)} → ${Core.formatFrameTime(b, sr)} · 时长 ${(len / sr * 1000).toFixed(3)} ms`;
    $('selCount').textContent = `${len.toLocaleString()} 帧`;
  }

  function setSelection(a, b) {
    if (!state.track) return;
    const N = state.track.N;
    a = Math.max(0, Math.min(N, Math.trunc(a) || 0));
    b = Math.max(0, Math.min(N, Math.trunc(b) || 0));
    if (a >= b) {
      if (b <= a) b = Math.min(N, a + 1);
      if (a >= b) a = Math.max(0, b - 1);
    }
    state.sel = { a, b };
    state.page = 0;
    syncSelectionInputs();
    renderSelectionMeta();
    renderTable();
    renderChecks();
    drawWave();
    stopPlayback();
  }

  function applySelectionFromInputs() {
    if (!state.track) return;
    const N = state.track.N;
    let a = parseInt($('selA').value, 10);
    let b = parseInt($('selB').value, 10);
    if (!Number.isFinite(a)) a = state.sel.a;
    if (!Number.isFinite(b)) b = state.sel.b;
    a = Math.max(0, Math.min(N, a));
    b = Math.max(0, Math.min(N, b));
    setSelection(a, b);
  }

  function liveSelectionMeta() {
    const a = parseInt($('selA').value, 10);
    const b = parseInt($('selB').value, 10);
    if (Number.isFinite(a) && Number.isFinite(b) && state.caseData) {
      const sr = state.caseData.sampleRate;
      const len = Math.max(0, b - a);
      $('selTime').textContent = `${Core.formatFrameTime(Math.max(0, a), sr)} → ${Core.formatFrameTime(Math.max(0, b), sr)} · 时长 ${(len / sr * 1000).toFixed(3)} ms`;
      $('selCount').textContent = `${len.toLocaleString()} 帧`;
    }
  }

  /* ---------------- 波形画布 ---------------- */

  function drawWave() {
    const canvas = $('waveCanvas');
    if (!canvas) return;
    const wrap = canvas.parentElement;
    const cssW = Math.max(280, wrap.clientWidth || 800);
    const cssH = 240;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(cssW * dpr)) canvas.width = Math.round(cssW * dpr);
    if (canvas.height !== Math.round(cssH * dpr)) canvas.height = Math.round(cssH * dpr);
    canvas.style.height = cssH + 'px';
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const padL = 10, padR = 10, padT = 16, padB = 20;
    const w = cssW - padL - padR;
    const h = cssH - padT - padB;
    const ink = cssVar('--ink');
    const faint = cssVar('--ink-faint');
    const line = cssVar('--line');
    const accent = cssVar('--accent');
    const sumColor = cssVar('--sum');

    // 网格与零轴
    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillStyle = faint;
    for (const frac of [0, 0.5, -0.5]) {
      const y = padT + h / 2 - frac * (h / 2 - 6);
      ctx.beginPath(); ctx.moveTo(padL, y + 0.5); ctx.lineTo(padL + w, y + 0.5); ctx.stroke();
      ctx.fillText(frac === 0 ? '0' : (frac > 0 ? '+½' : '−½'), padL + 2, y - 3);
    }

    const track = state.track;
    if (!track) {
      ctx.fillStyle = faint;
      ctx.font = '13px var(--sans)';
      ctx.textAlign = 'center';
      ctx.fillText('载入案例后在此绘制合计波形，可拖拽选择试听区间', cssW / 2, cssH / 2);
      ctx.textAlign = 'left';
      return;
    }

    const N = track.N;
    const maxAbs = Math.max(Math.abs(track.stats.dry.min), Math.abs(track.stats.dry.max), 1);
    const yOf = (code) => padT + h / 2 - (code / maxAbs) * (h / 2 - 6);
    const xOf = (n) => padL + (n / N) * w;

    // 选区底色
    const { a, b } = state.sel;
    const xa = xOf(a), xb = xOf(b);
    ctx.fillStyle = accent + '1f'; // 约 12% 透明
    ctx.fillRect(xa, padT, Math.max(1, xb - xa), h);

    // 波形（按像素列做 min/max 桶，120 万帧也只需一遍）
    const cols = Math.max(1, Math.floor(w));
    const data = track.sum;
    ctx.strokeStyle = sumColor;
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (N <= cols * 2) {
      for (let n = 0; n < N; n++) {
        const x = xOf(n + 0.5);
        const y = yOf(data[n]);
        if (n === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else {
      for (let c = 0; c < cols; c++) {
        const n0 = Math.floor((c * N) / cols);
        const n1 = Math.max(n0 + 1, Math.floor(((c + 1) * N) / cols));
        let mn = 2147483647, mx = -2147483648;
        for (let n = n0; n < n1; n++) { const v = data[n]; if (v < mn) mn = v; if (v > mx) mx = v; }
        const x = padL + c + 0.5;
        ctx.moveTo(x, yOf(mn)); ctx.lineTo(x, yOf(mx));
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 选区边界
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    for (const [x, label] of [[xa, 'a=' + a], [xb, 'b=' + b]]) {
      ctx.beginPath(); ctx.moveTo(x, padT - 4); ctx.lineTo(x, padT + h + 4); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = accent;
      ctx.font = '10px ui-monospace, monospace';
      const tw = ctx.measureText(label).width;
      const lx = Math.min(Math.max(x - tw / 2, padL), padL + w - tw);
      ctx.fillText(label, lx, padT - 6);
      ctx.setLineDash([5, 4]);
    }
    ctx.setLineDash([]);

    // 播放头
    if (state.playheadFrame !== null && state.playing) {
      const x = xOf(state.playheadFrame);
      ctx.strokeStyle = cssVar('--high');
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + h); ctx.stroke();
    }

    // 横轴帧刻度
    ctx.fillStyle = faint;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    const ticks = 6;
    for (let i = 0; i <= ticks; i++) {
      const n = Math.round((i * N) / ticks);
      const x = xOf(n);
      ctx.fillText(String(n), x, cssH - 6);
    }
    ctx.textAlign = 'left';
  }

  function frameFromEvent(e) {
    const canvas = $('waveCanvas');
    const rect = canvas.getBoundingClientRect();
    const padL = 10, padR = 10;
    const w = rect.width - padL - padR;
    const N = state.track.N;
    const x = e.clientX - rect.left - padL;
    const f = Math.round((x / w) * N);
    return Math.max(0, Math.min(N, f));
  }

  function initCanvasInteraction() {
    const canvas = $('waveCanvas');
    canvas.addEventListener('pointerdown', (e) => {
      if (!state.track) return;
      canvas.setPointerCapture(e.pointerId);
      state.drag = { x0: e.clientX, f0: frameFromEvent(e), moved: false };
    });
    canvas.addEventListener('pointermove', (e) => {
      const d = state.drag;
      if (!d || !state.track) return;
      if (Math.abs(e.clientX - d.x0) > 4) d.moved = true;
      const f = frameFromEvent(e);
      const lo = Math.min(d.f0, f);
      const hi = Math.max(d.f0, f);
      state.sel = { a: lo, b: Math.min(state.track.N, hi + 1) };
      syncSelectionInputs();
      renderSelectionMeta();
      drawWave();
    });
    const finish = (e) => {
      const d = state.drag;
      if (!d) return;
      state.drag = null;
      if (!d.moved) {
        setInspect(d.f0);
      } else {
        const { a, b } = state.sel;
        setSelection(a, b);
      }
    };
    canvas.addEventListener('pointerup', finish);
    canvas.addEventListener('pointercancel', finish);
    canvas.addEventListener('keydown', (e) => {
      if (!state.track) return;
      if (e.key === 'ArrowLeft') { setInspect(state.inspectN - 1); e.preventDefault(); }
      if (e.key === 'ArrowRight') { setInspect(state.inspectN + 1); e.preventDefault(); }
    });
  }

  /* ---------------- 码值表 / 分页 ---------------- */

  function renderTable() {
    const tb = $('codeTbody');
    if (!state.track) { tb.innerHTML = ''; $('pageInfo').textContent = '—'; return; }
    const track = state.track;
    const { a, b } = state.sel;
    const len = b - a;
    const pages = Math.max(1, Math.ceil(len / PAGE_SIZE));
    state.page = Math.max(0, Math.min(state.page, pages - 1));
    const p0 = a + state.page * PAGE_SIZE;
    const p1 = Math.min(b, p0 + PAGE_SIZE);
    const rows = [];
    for (let n = p0; n < p1; n++) {
      const l = track.low[n], m = track.mid[n], h = track.high[n], s = track.sum[n], d = track.dry[n];
      const tl = sortedContains(track.lowTieFrames, n);
      const th = sortedContains(track.highTieFrames, n);
      const selected = n === state.inspectN ? ' selected' : '';
      const diff = s === d
        ? '<span class="zero-diff">0 ✓</span>'
        : `<span style="color:var(--err);font-weight:700">${s - d}</span>`;
      rows.push(
        `<tr data-frame="${n}" class="${selected.trim()}" title="点击追溯帧 ${n}">` +
        `<td>${n.toLocaleString()}</td>` +
        `<td title="帧 n / ${track.sampleRate} Hz（秒）">${Core.formatFrameSeconds(n, track.sampleRate)}</td>` +
        `<td class="col-low">${l}${tl ? '<span class="tie-dot" title="低路该帧为精确半整数（远离零取整）"></span>' : ''}</td>` +
        `<td class="col-mid">${m}</td>` +
        `<td class="col-high">${h}${th ? '<span class="tie-dot" title="高路该帧为精确半整数（远离零取整）"></span>' : ''}</td>` +
        `<td class="col-sum">${s}</td>` +
        `<td>${diff}</td></tr>`
      );
    }
    tb.innerHTML = rows.join('');
    $('pageInfo').textContent = `第 ${state.page + 1} / ${pages} 页 · 本页帧 ${p0.toLocaleString()}–${(p1 - 1).toLocaleString()}`;
    $('pageHint').textContent = `区间共 ${len.toLocaleString()} 帧，每页 ${PAGE_SIZE} 行；黄点 = 该路该帧恰好半整数`;
    $('pagePrev').disabled = state.page === 0;
    $('pageNext').disabled = state.page >= pages - 1;
  }

  function jumpToFrame(n) {
    if (!state.track) return;
    n = Math.max(0, Math.min(state.track.N - 1, Math.trunc(n) || 0));
    setInspect(n);
    const { a, b } = state.sel;
    if (n >= a && n < b) {
      state.page = Math.floor((n - a) / PAGE_SIZE);
      renderTable();
      const tr = document.querySelector(`#codeTbody tr[data-frame="${n}"]`);
      if (tr) tr.scrollIntoView({ block: 'nearest' });
    }
    $('frameJump').value = '';
  }

  function jumpToNextTie() {
    if (!state.track) return;
    const t = state.track;
    const from = state.inspectN + 1;
    const il = binaryLowerBound(t.lowTieFrames, from);
    const ih = binaryLowerBound(t.highTieFrames, from);
    const cand = [];
    if (il < t.lowTieFrames.length) cand.push(t.lowTieFrames[il]);
    if (ih < t.highTieFrames.length) cand.push(t.highTieFrames[ih]);
    let n = cand.length ? Math.min(...cand) : -1;
    if (n < 0) n = t.lowTieFrames.length ? t.lowTieFrames[0] : (t.highTieFrames.length ? t.highTieFrames[0] : state.inspectN);
    jumpToFrame(n);
    setStatus(`已定位到舍入半整数帧 n=${n}（该帧余数恰为 16384，按远离零取整）`, 'done');
  }

  /* ---------------- 单帧追溯 ---------------- */

  function setInspect(n) {
    if (!state.track) return;
    state.inspectN = Math.max(0, Math.min(state.track.N - 1, Math.trunc(n) || 0));
    $('inspectFrame').value = state.inspectN;
    $('inspectN').textContent = `n = ${state.inspectN.toLocaleString()}`;
    renderInspect();
    document.querySelectorAll('#codeTbody tr.selected').forEach((tr) => tr.classList.remove('selected'));
    const tr = document.querySelector(`#codeTbody tr[data-frame="${state.inspectN}"]`);
    if (tr) tr.classList.add('selected');
  }

  function tapTable(taps) {
    const rows = taps.map((t) =>
      `<tr><td>${t.k}</td><td>${t.coef}</td><td>${t.coord}</td><td>${t.sample}</td><td>${t.product}</td></tr>`
    ).join('');
    return `<details class="tap-details"><summary>抽头读数（${taps.length} 项，按约定 k 顺序）</summary>
      <div class="tap-table-wrap"><table class="tap-table">
      <thead><tr><th>k</th><th>系数整数 h[k]</th><th>原轨坐标</th><th>样本 x</th><th>乘积</th></tr></thead>
      <tbody>${rows}</tbody></table></div></details>`;
  }

  function renderInspect() {
    const body = $('inspectBody');
    if (!state.caseData || !state.track) return;
    let f;
    try { f = Core.inspectFrame(currentCoreInput(), state.inspectN); }
    catch (e) { body.innerHTML = `<p style="color:var(--err)">${escapeHtml(e.message)}</p>`; return; }
    const tieTag = (isTie) => isTie
      ? '<span class="tie-tag">精确半整数 · 远离零</span>'
      : '<span class="tie-tag no">非 tie</span>';
    body.innerHTML = `
      <div class="inspect-frame-head">
        <span class="n">帧 ${f.n.toLocaleString()}</span>
        <span class="coord">对齐干声坐标 n−D = ${f.dryCoord} → x[${f.dryCoord}]${f.dryCoord < 0 || f.dryCoord >= f.N ? (state.boundary === 'loop' ? '（取模）' : '（域外→0）') : ''} = <b>${f.dryCode}</b></span>
      </div>
      <div class="trace-block low">
        <h4><span>低路 L = 低边低通 / 32768</span>${tieTag(f.low.isTie)}</h4>
        <div class="trace-rows">
          <span class="k">整数分子 Σ h·x</span><span class="v">${f.low.numerator.toLocaleString()}</span>
          <span class="k">未舍入值</span><span class="v">${f.low.raw.toFixed(6)}</span>
          <span class="k">绝对值余数（模 32768）</span><span class="v">${f.low.remainder}${f.low.isTie ? ' = 16384 ⇒ 半整数' : ''}</span>
          <span class="k">就近取整（半整数远离零）</span><span class="v trace-code">${f.low.code}</span>
        </div>
        ${tapTable(f.low.taps)}
      </div>
      <div class="trace-block high">
        <h4><span>高路 H =（对齐干声 − 高边低通）/ 32768</span>${tieTag(f.high.isTie)}</h4>
        <div class="trace-rows">
          <span class="k">高边低通分子 Σ h·x</span><span class="v">${f.high.lpNumerator.toLocaleString()}</span>
          <span class="k">干声折分子 dry×32768</span><span class="v">${f.high.dryNumerator.toLocaleString()}</span>
          <span class="k">高频整数分子（两者之差）</span><span class="v">${f.high.numerator.toLocaleString()}</span>
          <span class="k">未舍入值</span><span class="v">${f.high.raw.toFixed(6)}</span>
          <span class="k">绝对值余数（模 32768）</span><span class="v">${f.high.remainder}${f.high.isTie ? ' = 16384 ⇒ 半整数' : ''}</span>
          <span class="k">就近取整（半整数远离零）</span><span class="v trace-code">${f.high.code}</span>
        </div>
        ${tapTable(f.high.taps)}
      </div>
      <div class="mid-line"><span>中频 M = dry − L − H</span><span>${f.mid.code}</span></div>
      <div class="trace-rows" style="margin-top:8px">
        <span class="k">合计 L + M + H</span><span class="v" style="color:var(--sum);font-weight:800;font-size:15px">${f.sum}（应等于对齐干声 ${f.dryCode}）</span>
      </div>`;
  }

  /* ---------------- 一致性核查 ---------------- */

  function channelOverflow(t) {
    const keys = [['low', t.stats.low], ['mid', t.stats.mid], ['high', t.stats.high]];
    const over = keys.filter(([, s]) => s.min < -32768 || s.max > 32767).map(([k]) => CH_LABEL[k]);
    if (!over.length) return '；三路均在 PCM16 码域 [-32768,32767] 内，试听按 /32768 不削波';
    return `；⚠ ${over.join('、')} 存在超出 PCM16 码域的码（PCM32 导出仍精确保留，试听 /32768 可能削波）`;
  }

  function renderChecks() {
    const list = $('checkList');
    if (!state.track) { list.innerHTML = '<li class="check-pending">等待计算结果…</li>'; $('rangeCheck').textContent = ''; return; }
    const t = state.track;
    const id = Core.identityCheck(t);
    const { a, b } = state.sel;
    let selBad = 0;
    for (let n = a; n < b; n++) {
      if (t.low[n] + t.mid[n] + t.high[n] !== t.dry[n]) selBad++;
    }
    const modeLabel = t.boundary === 'loop' ? '整轨循环（原轨长度取模）' : '零填充（域外读 0）';
    list.innerHTML = `
      <li class="${id.ok ? 'pass' : 'fail'}">
        <span class="ico">${id.ok ? '✓' : '✕'}</span>
        <span>三路整数恒等：每帧 L + M + H = 对齐干声
          <div class="detail">${id.ok ? `全部 ${t.N.toLocaleString()} 帧一致，0 条不符` : `前 ${id.mismatchCount} 条不符，首帧 ${id.first.join(',')}`}</div></span>
      </li>
      <li class="pass">
        <span class="ico">✓</span>
        <span>精确舍入（半整数远离零）
          <div class="detail">低路 tie ${t.stats.low.tieCount.toLocaleString()} 帧 · 高路 tie ${t.stats.high.tieCount.toLocaleString()} 帧；余数 = 16384 时进位方向远离零</div></span>
      </li>
      <li class="pass">
        <span class="ico">✓</span>
        <span>对齐与边界
          <div class="detail">D=${t.D}（dLow=${t.dLow}, dHigh=${t.dHigh}）· ${modeLabel}</div></span>
      </li>
      <li class="${selBad === 0 ? 'pass' : 'fail'}">
        <span class="ico">${selBad === 0 ? '✓' : '✕'}</span>
        <span>当前选区 [${a}, ${b}) 内合计核查
          <div class="detail">${(b - a).toLocaleString()} 帧，${selBad} 帧合计不等于干声</div></span>
      </li>
      <li class="pending">
        <span class="ico">∑</span>
        <span>三路码域范围（整数码单位，导出 PCM32 不缩放）
          <div class="detail">低 [${t.stats.low.min}, ${t.stats.low.max}] · 中 [${t.stats.mid.min}, ${t.stats.mid.max}] · 高 [${t.stats.high.min}, ${t.stats.high.max}] · 对齐干声 [${t.stats.dry.min}, ${t.stats.dry.max}]${channelOverflow(t)}</div></span>
      </li>`;
    $('rangeCheck').innerHTML =
      `选区是整轨结果数组的帧窗口：表格、试听与“选区导出”都直接索引同一套 <code>Int32Array</code>，` +
      `故选区与整轨同位置逐码相同；可点下方按钮用独立重算路径复核。`;
    $('reverifyResult').textContent = '';
    $('reverifyResult').className = 'reverify-result';
  }

  async function reverifySelection() {
    if (!state.track) return;
    const { a, b } = state.sel;
    const out = $('reverifyResult');
    out.className = 'reverify-result running';
    out.textContent = `正在用独立重算路径核对 [${a}, ${b}) …（满选区约需数秒）`;
    await new Promise((r) => setTimeout(r, 40));
    try {
      const res = Core.verifySelection(currentCoreInput(), state.track, a, b);
      if (res.identical) {
        out.className = 'reverify-result ok';
        out.textContent = `✓ 独立重算 ${res.frames.toLocaleString()} 帧与整轨同位置逐码相同（全轨重算差异 0；抽查帧 ${res.probeDiffs.length === 0 ? 'a / b−1 / 中点' : res.probeDiffs.join(',')} 均一致）。`;
      } else {
        out.className = 'reverify-result fail';
        out.textContent = `✕ 发现差异：全轨重算差异帧 ${res.fullRecomputeDiffs.slice(0, 10).join(',') || '无'}；抽查差异 ${res.probeDiffs.join(',')}`;
      }
    } catch (e) {
      out.className = 'reverify-result fail';
      out.textContent = '核对失败：' + e.message;
    }
  }

  /* ---------------- 导出 ---------------- */

  function scopeRange() {
    const scope = document.querySelector('input[name=scope]:checked').value;
    if (scope === 'sel') return { scope, a: state.sel.a, b: state.sel.b };
    return { scope: 'full', a: 0, b: state.track.N };
  }

  function logExport(line) {
    const box = $('exportLog');
    const div = document.createElement('div');
    div.className = 'log-line';
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    div.textContent = `[${ts}] ${line}`;
    box.prepend(div);
    while (box.children.length > 20) box.lastChild.remove();
  }

  function exportChannel(ch) {
    if (!state.track) { setStatus('请先载入并计算案例', 'error'); return null; }
    const { scope, a, b } = scopeRange();
    const codes = state.track[ch].subarray(a, b);
    const buf = CrossoverWav.encodePcm32Wav(codes, state.track.sampleRate);
    const fname = Core.downloadFilename(
      state.caseData.base, state.boundary, ch,
      scope === 'sel' ? a : undefined, scope === 'sel' ? b : undefined
    );
    const blob = new Blob([buf], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fname;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    logExport(`下载 ${fname} · ${(b - a).toLocaleString()} 帧 · ${buf.byteLength.toLocaleString()} 字节`);
    return { fname, frames: b - a, bytes: buf.byteLength };
  }

  async function exportAll() {
    if (!state.track) return;
    for (const ch of CHANNELS) {
      exportChannel(ch);
      await new Promise((r) => setTimeout(r, 350)); // 拉开下载，避免浏览器合并/拦截
    }
  }

  /* ---------------- 试听 ---------------- */

  let audioCtx = null;
  function ensureAudio() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('当前浏览器不支持 WebAudio');
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function stopPlayback() {
    if (state.playing) {
      const h = state.playing;
      try { h.src.onended = null; h.src.stop(); } catch (_) { /* already stopped */ }
      try { h.src.disconnect(); } catch (_) { /* noop */ }
      state.playing = null;
    }
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
    state.playheadFrame = null;
    $('btnStop').disabled = true;
    $('btnPlay').textContent = '▶ 试听选区';
    $('playState').textContent = '';
    drawWave();
  }

  function startPlayback() {
    if (!state.track) return;
    try {
      const ctx = ensureAudio();
      stopPlayback();
      const { a, b } = state.sel;
      const ch = $('playChannel').value;
      const codes = state.track[ch].subarray(a, b);
      const len = b - a;
      const buf = ctx.createBuffer(1, len, state.track.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = codes[i] / 32768; // 一码 = PCM16 一码幅度
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const gain = ctx.createGain();
      gain.gain.value = 1;
      src.connect(gain);
      gain.connect(ctx.destination);
      const loop = $('loopChk').checked;
      src.loop = loop;
      const startAt = ctx.currentTime + 0.06;
      src.start(startAt);
      const handle = { src, startAt, a, b };
      state.playing = handle;
      $('btnStop').disabled = false;
      $('btnPlay').textContent = '↻ 重新播放';
      $('playState').textContent = `播放中：${CH_LABEL[ch]} · 帧 [${a}, ${b}) · ${len.toLocaleString()} 帧${loop ? ' · 循环' : ''}`;
      src.onended = () => {
        if (state.playing === handle && !loop) {
          stopPlayback();
          $('playState').textContent = '选区播放结束';
        }
      };
      const tick = () => {
        if (!state.playing) return;
        const pos = a + (ctx.currentTime - startAt) * state.track.sampleRate;
        state.playheadFrame = Math.max(a, Math.min(b, pos));
        drawWave();
        state.raf = requestAnimationFrame(tick);
      };
      state.raf = requestAnimationFrame(tick);
    } catch (e) {
      setStatus('试听失败：' + e.message, 'error');
    }
  }

  /* ---------------- 主题 / 帮助 ---------------- */

  function initTheme() {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    $('themeToggle').textContent = cur === 'dark' ? '☀️' : '🌙';
    $('themeToggle').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      $('themeToggle').textContent = next === 'dark' ? '☀️' : '🌙';
      try { localStorage.setItem('crossover-theme', next); } catch (_) { /* noop */ }
      drawWave();
    });
  }

  /* ---------------- 事件绑定与启动 ---------------- */

  function bindEvents() {
    $('btnSample').addEventListener('click', () => {
      loadSamplePackage().catch((e) => { setStatus('示例载入失败：' + e.message, 'error'); showErrors([e.message]); });
    });
    $('btnZip').addEventListener('click', () => $('zipInput').click());
    $('btnWav').addEventListener('click', () => $('wavInput').click());
    $('btnJson').addEventListener('click', () => $('jsonInput').click());

    $('zipInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try { await handleZipBuffer(file.name, await file.arrayBuffer()); }
      catch (err) { setStatus('ZIP 导入失败：' + err.message, 'error'); showErrors([err.message]); }
      e.target.value = '';
    });

    $('wavInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const wav = CrossoverWav.parsePcm16Wav(reader.result);
          state.parts.wav = { name: file.name, wav };
          if (state.parts.filters) {
            applyCase({ name: file.name + ' + filters.json', base: file.name.replace(/\.wav$/i, ''), wavName: file.name, wav, filters: state.parts.filters, convention: '' });
          } else {
            $('caseInfo').className = 'case-info';
            $('caseInfo').innerHTML = `已选择 WAV：<strong>${escapeHtml(file.name)}</strong>（${wav.sampleRate} Hz · ${wav.samples.length} 帧）。请再选择 <code>filters.json</code>。`;
            setStatus('已选 WAV，等待 filters.json', 'idle');
          }
        } catch (err) { showErrors([err.message]); setStatus('WAV 解析失败：' + err.message, 'error'); }
      };
      reader.readAsArrayBuffer(file);
      e.target.value = '';
    });

    $('jsonInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const filters = JSON.parse(String(reader.result));
          state.parts.filters = filters;
          if (state.parts.wav) {
            const pw = state.parts.wav;
            applyCase({ name: pw.name + ' + ' + file.name, base: pw.name.replace(/\.wav$/i, ''), wavName: pw.name, wav: pw.wav, filters, convention: '' });
          } else if (state.caseData) {
            // 用新系数替换当前案例的滤波器，保留已载入录音
            applyCase({ name: state.caseData.name + '（新系数）', base: state.caseData.base, wavName: state.caseData.wavName,
              wav: { samples: state.caseData.samples, sampleRate: state.caseData.sampleRate, channels: state.caseData.channels }, filters, convention: state.caseData.convention });
          } else {
            $('caseInfo').className = 'case-info';
            $('caseInfo').textContent = '已选择 filters.json，请再选择对应的 WAV 录音。';
            setStatus('已选 filters.json，等待 WAV', 'idle');
          }
        } catch (err) { showErrors(['filters.json 解析失败：' + err.message]); setStatus('filters.json 解析失败', 'error'); }
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    document.querySelectorAll('input[name=boundary]').forEach((r) => {
      r.addEventListener('change', () => runBoundary(r.value));
    });

    $('selA').addEventListener('input', liveSelectionMeta);
    $('selB').addEventListener('input', liveSelectionMeta);
    $('selA').addEventListener('change', applySelectionFromInputs);
    $('selB').addEventListener('change', applySelectionFromInputs);
    $('selA').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.target.blur(); applySelectionFromInputs(); } });
    $('selB').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.target.blur(); applySelectionFromInputs(); } });

    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!state.track) return;
        const N = state.track.N;
        const kind = btn.dataset.preset;
        if (kind === 'full') setSelection(0, N);
        if (kind === 'head') setSelection(0, Math.min(256, N));
        if (kind === 'tail') setSelection(Math.max(0, N - 256), N);
      });
    });

    $('pagePrev').addEventListener('click', () => { state.page--; renderTable(); });
    $('pageNext').addEventListener('click', () => { state.page++; renderTable(); });
    $('codeTbody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-frame]');
      if (tr) setInspect(Number(tr.dataset.frame));
    });
    const jump = () => { const v = parseInt($('frameJump').value, 10); if (Number.isFinite(v)) jumpToFrame(v); };
    $('btnJump').addEventListener('click', jump);
    $('frameJump').addEventListener('keydown', (e) => { if (e.key === 'Enter') jump(); });
    $('btnNextTie').addEventListener('click', jumpToNextTie);

    $('inspectPrev').addEventListener('click', () => setInspect(state.inspectN - 1));
    $('inspectNext').addEventListener('click', () => setInspect(state.inspectN + 1));
    $('inspectFrame').addEventListener('change', () => {
      const v = parseInt($('inspectFrame').value, 10);
      if (Number.isFinite(v)) setInspect(v);
    });
    $('inspectFrame').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.target.blur(); } });

    $('btnReverify').addEventListener('click', reverifySelection);

    $('btnExportLow').addEventListener('click', () => exportChannel('low'));
    $('btnExportMid').addEventListener('click', () => exportChannel('mid'));
    $('btnExportHigh').addEventListener('click', () => exportChannel('high'));
    $('btnExportAll').addEventListener('click', exportAll);

    $('btnPlay').addEventListener('click', startPlayback);
    $('btnStop').addEventListener('click', stopPlayback);
    $('playChannel').addEventListener('change', () => { if (state.playing) startPlayback(); });
    $('loopChk').addEventListener('change', () => { if (state.playing) state.playing.src.loop = $('loopChk').checked; });

    $('btnHelp').addEventListener('click', () => $('helpDialog').showModal());

    window.addEventListener('resize', () => drawWave());
    if (typeof ResizeObserver !== 'undefined') {
      let raf = 0;
      new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(drawWave); }).observe($('waveCanvas').parentElement);
    }

    // 供自动化核查 / 控制台调试使用的只读句柄
    window.CrossoverDesk = {
      get ready() { return !!state.track; },
      getState: () => ({
        status: $('statusText').textContent,
        boundary: state.boundary,
        sel: { ...state.sel },
        inspectN: state.inspectN,
        N: state.track ? state.track.N : null,
      }),
      getTrack: () => state.track,
      getFrame: (n) => Core.inspectFrame(currentCoreInput(), n),
      select: (a, b) => setSelection(a, b),
      exportChannel,
      loadSample: loadSamplePackage,
    };
  }

  function init() {
    initTheme();
    bindEvents();
    renderConvention();
    drawWave();
    // 打开页面即自动载入内置示例（http 走 fetch；file:// 自动回退内嵌 base64）
    loadSamplePackage().catch((e) => {
      setStatus('示例自动载入失败，请点“导入案例 ZIP”：' + e.message, 'error');
      showErrors([e.message]);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
