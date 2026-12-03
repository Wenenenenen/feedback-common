'use strict';
// Application controller. Wrapped in an IIFE because the browser build
// concatenates every module into one classic-script scope.
(() => {
  const SR = 48000;
  const HISTORY_CAP_BINS = 200000; // keep per-iteration spectra only when small

  const el = (id) => document.getElementById(id);
  const state = {
    rawCase: null,          // original imported case (immutable reference)
    caseData: null,         // current editable working copy
    fileName: '',
    result: null,           // last successful reconstruction
    lastSettings: null,     // settings label for the retained result
    error: null,
    running: false,
    keepHistory: false,
    audio: null,
  };

  // ------------------------------------------------------------- file import
  async function readCaseFile(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.zip')) {
      if (typeof fflate === 'undefined') {
        throw new Error('解析 zip 需要 fflate 库（CDN 未加载）。请解压后直接选择其中的 .json。');
      }
      const buf = new Uint8Array(await file.arrayBuffer());
      const unzipped = fflate.unzipSync(buf);
      const jsonName = Object.keys(unzipped).find((k) => k.toLowerCase().endsWith('.json'));
      if (!jsonName) throw new Error('压缩包内没有找到 .json 案例文件。');
      return { text: new TextDecoder().decode(unzipped[jsonName]), entry: jsonName };
    }
    return { text: await file.text(), entry: file.name };
  }

  function deepCopy(v) {
    return JSON.parse(JSON.stringify(v));
  }

  // Build a working case from the imported one plus edited constraints.
  function workingCase() {
    const c = deepCopy(state.rawCase);
    c.anchors = state.caseData.anchors.map((a) => a.map(Number));
    c.pairs = state.caseData.pairs.map((p) => p.map(Number));
    return c;
  }

  // ------------------------------------------------------------- run
  async function runReconstruction() {
    if (state.running) return;
    const iters = parseInt(el('iterations').value, 10);
    if (!state.rawCase) {
      flashError('请先导入案例文件。');
      return;
    }
    state.running = true;
    el('runBtn').disabled = true;
    el('progress').hidden = false;
    clearError();
    const t0 = performance.now();
    try {
      const caseData = workingCase();
      const T = caseData.magnitudes.length;
      const B = (caseData.n >> 1) + 1;
      state.keepHistory = T * B <= HISTORY_CAP_BINS;
      const result = await reconstructParallel(caseData, iters, {
        workerFactory: createBlobWorker,
        workerCount: 2,
        keepHistory: state.keepHistory,
        onProgress: (done, total) => {
          el('progressBar').style.width = `${(done / total) * 100}%`;
          el('progressText').textContent = `第 ${done} / ${total} 轮`;
        },
      });
      state.result = result;
      state.caseData = caseData;
      state.lastSettings = {
        iterations: iters,
        anchors: deepCopy(caseData.anchors),
        pairs: deepCopy(caseData.pairs),
      };
      state.error = null;
      renderAll(performance.now() - t0);
    } catch (e) {
      // keep the previous result on screen, label the settings that failed
      state.error = e;
      renderError(e, iters);
    } finally {
      state.running = false;
      el('runBtn').disabled = false;
      el('progress').hidden = true;
      el('progressBar').style.width = '0%';
    }
  }

  // ------------------------------------------------------------- workers
  function createBlobWorker() {
    const blob = new Blob([WORKER_SOURCE], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    let handler = null, errHandler = null;
    worker.addEventListener('message', (ev) => handler && handler(ev.data));
    worker.addEventListener('error', (ev) => errHandler && errHandler(ev));
    return {
      post: (msg) => worker.postMessage(msg),
      set onMessage(fn) { handler = fn; },
      set onerror(fn) {
        errHandler = (ev) => fn(ev.message ? new Error(ev.message) : ev);
      },
      terminate: () => { worker.terminate(); URL.revokeObjectURL(url); },
    };
  }

  // ------------------------------------------------------------- errors
  function clearError() {
    el('errorBanner').hidden = true;
    el('errorBanner').textContent = '';
  }
  function flashError(msg) {
    el('errorBanner').hidden = false;
    el('errorBanner').textContent = msg;
  }
  function renderError(e, iters) {
    const loc = e.loc ? `（帧 ${e.loc.frame}，频点 ${e.loc.bin}${
      e.loc.channel !== undefined ? `，声道 ${e.loc.channel === 0 ? '左' : '右'}` : ''}）` : '';
    const retained = state.result
      ? `已保留上次成功结果，对应设置：${formatSettings(state.lastSettings)}。`
      : '尚无成功结果可保留。';
    el('errorBanner').hidden = false;
    el('errorBanner').innerHTML =
      `<strong>本次求值失败</strong>（轮数=${iters}）${loc}：${escapeHtml(e.message)}<br>${escapeHtml(retained)}`;
  }
  function formatSettings(s) {
    if (!s) return '—';
    return `轮数 ${s.iterations}，锚 ${s.anchors.length} 条，相位差 ${s.pairs.length} 条`;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ------------------------------------------------------------- constraint editor
  function renderConstraints() {
    const half = state.rawCase.n >> 1;
    el('anchorRows').innerHTML = state.caseData.anchors.map((a, i) => constraintRow('anchor', a, i, half)).join('');
    el('pairRows').innerHTML = state.caseData.pairs.map((p, i) => constraintRow('pair', p, i, half)).join('');
    el('anchorCount').textContent = state.caseData.anchors.length;
    el('pairCount').textContent = state.caseData.pairs.length;
    bindRowEvents();
  }

  function constraintRow(kind, vals, idx, half) {
    const isAnchor = kind === 'anchor';
    const cells = isAnchor
      ? [['t', vals[0]], ['ch', vals[1]], ['k', vals[2]], ['q', vals[3]]]
      : [['t', vals[0]], ['k', vals[1]], ['q', vals[2]]];
    const inputs = cells.map(([key, val]) =>
      `<input data-kind="${kind}" data-idx="${idx}" data-key="${key}"
        inputmode="numeric" value="${val}" aria-label="${key}">`).join('');
    const note = isAnchor ? '锚' : '相位差';
    const title = isAnchor ? '单耳锚 [t, 声道, k, q]' : '双耳相位差 [t, k, q]';
    return `<div class="row${isAnchor ? '' : ' pair'}" data-kind="${kind}">
      <span class="row-note" title="${title}">${note}</span>${inputs}
      <button class="del" data-kind="${kind}" data-idx="${idx}" aria-label="删除">✕</button>
    </div>`;
  }

  function bindRowEvents() {
    el('anchorRows').querySelectorAll('input').forEach((inp) => inp.addEventListener('change', onEditCell));
    el('pairRows').querySelectorAll('input').forEach((inp) => inp.addEventListener('change', onEditCell));
    el('anchorRows').querySelectorAll('.del').forEach((b) => b.addEventListener('click', () => deleteRow('anchor', +b.dataset.idx)));
    el('pairRows').querySelectorAll('.del').forEach((b) => b.addEventListener('click', () => deleteRow('pair', +b.dataset.idx)));
  }

  function onEditCell(ev) {
    const { kind, idx, key } = ev.target.dataset;
    const list = kind === 'anchor' ? state.caseData.anchors : state.caseData.pairs;
    const keyIdx = kind === 'anchor' ? ['t', 'ch', 'k', 'q'].indexOf(key) : ['t', 'k', 'q'].indexOf(key);
    const v = parseInt(ev.target.value, 10);
    if (Number.isInteger(v)) list[idx][keyIdx] = v;
    renderConstraints();
  }

  function deleteRow(kind, idx) {
    if (kind === 'anchor') state.caseData.anchors.splice(idx, 1);
    else state.caseData.pairs.splice(idx, 1);
    renderConstraints();
  }

  function addRow(kind) {
    const T = state.caseData.magnitudes.length;
    if (kind === 'anchor') state.caseData.anchors.push([0, 0, 1, 0]);
    else state.caseData.pairs.push([0, 1, 0]);
    void T;
    renderConstraints();
  }

  // ------------------------------------------------------------- charts
  function renderAll(elapsedMs) {
    renderMeta();
    renderResidualChart();
    renderSpectrogramControls();
    renderSpectrogram();
    renderExportState(elapsedMs);
  }

  function renderMeta() {
    const c = state.rawCase;
    const r = state.result;
    const dur = c.length / SR;
    el('meta').innerHTML = [
      ['文件', state.fileName],
      ['FFT 窗 n', c.n],
      ['帧步长 H', r.hop],
      ['帧数', `${r.frames}（上限 2400）`],
      ['输出长度', `${c.length} 样本（固定）`],
      ['时长', `${dur.toFixed(4)} s @ ${SR} Hz`],
      ['零幅频点', countZeroBins(c)],
      ['并行', `${r.workerUsed} 个 worker（按声道）`],
    ].map(([k, v]) => `<div class="meta-item"><span>${k}</span><strong>${escapeHtml(String(v))}</strong></div>`).join('');
  }

  function countZeroBins(c) {
    let n = 0;
    for (const fr of c.magnitudes) for (const ch of fr) for (const v of ch) if (v === 0) n++;
    return n;
  }

  function renderResidualChart() {
    const cv = el('residualChart');
    const r = state.result;
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth, H = 220;
    cv.width = W * dpr; cv.height = H * dpr;
    const ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);
    drawResidual(ctx, W, H, r.residuals);
  }

  function drawResidual(ctx, W, H, residuals) {
    const css = getComputedStyle(document.documentElement);
    const fg = css.getPropertyValue('--fg').trim();
    const muted = css.getPropertyValue('--muted').trim();
    const accent = css.getPropertyValue('--accent').trim();
    const grid = css.getPropertyValue('--grid').trim();
    ctx.clearRect(0, 0, W, H);
    const padL = 56, padR = 12, padT = 16, padB = 28;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const logs = residuals.map((v) => Math.log10(Math.max(v, 1e-300)));
    const minV = Math.min(...logs), maxV = Math.max(...logs);
    const span = Math.max(maxV - minV, 1e-9);
    const x = (i) => padL + (residuals.length === 1 ? plotW / 2 : (i / (residuals.length - 1)) * plotW);
    const y = (lv) => padT + (1 - (lv - minV) / span) * plotH;
    ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.font = '11px ui-monospace, monospace';
    ctx.fillStyle = muted;
    for (let g = 0; g <= 4; g++) {
      const yy = padT + (g / 4) * plotH;
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
      const lv = maxV - (g / 4) * span;
      ctx.fillText(`10^${lv.toFixed(1)}`, 4, yy + 3);
    }
    ctx.strokeStyle = accent; ctx.lineWidth = 2;
    ctx.beginPath();
    logs.forEach((lv, i) => { i === 0 ? ctx.moveTo(x(i), y(lv)) : ctx.lineTo(x(i), y(lv)); });
    ctx.stroke();
    ctx.fillStyle = accent;
    logs.forEach((lv, i) => { ctx.beginPath(); ctx.arc(x(i), y(lv), 3, 0, Math.PI * 2); ctx.fill(); });
    ctx.fillStyle = fg;
    residuals.forEach((v, i) => {
      if (i === 0 || i === residuals.length - 1) {
        ctx.fillStyle = muted;
        ctx.fillText(String(i + 1), x(i) - 3, H - 8);
        ctx.fillStyle = accent;
        ctx.fillText(v.toExponential(3), x(i) - 24, y(logs[i]) - 8);
      }
    });
  }

  function renderSpectrogramControls() {
    const r = state.result;
    const iterSel = el('specIter');
    const hasHistory = !!r.history;
    iterSel.innerHTML = '';
    const maxIt = hasHistory ? r.iterations : 1;
    for (let i = 1; i <= maxIt; i++) {
      const opt = document.createElement('option');
      opt.value = i - 1; opt.textContent = `第 ${i} 轮`;
      iterSel.appendChild(opt);
    }
    iterSel.value = String(maxIt - 1);
    iterSel.disabled = !hasHistory;
    el('historyNote').hidden = hasHistory;
    iterSel.onchange = renderSpectrogram;
    el('specChannel').onchange = renderSpectrogram;
    el('specKind').onchange = renderSpectrogram;
  }

  function renderSpectrogram() {
    const r = state.result;
    if (!r) return;
    const it = parseInt(el('specIter').value, 10) || (r.iterations - 1);
    const ch = parseInt(el('specChannel').value, 10);
    const kind = el('specKind').value; // projected | reanalysed | delta
    const cv = el('spectrogram');
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth, H = 260;
    cv.width = W * dpr; cv.height = H * dpr;
    const ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);

    let re, im;
    if (r.history) {
      const h = r.history[it];
      re = kind === 'projected' ? h.projectedRe[ch] : h.reanalysedRe[ch];
      im = kind === 'projected' ? h.projectedIm[ch] : h.reanalysedIm[ch];
    } else {
      re = kind === 'projected' ? r.projectedRe[ch] : lastReanalysedRe(ch);
      im = kind === 'projected' ? r.projectedIm[ch] : lastReanalysedIm(ch);
    }
    drawHeatmap(ctx, W, H, re, im, r, kind, ch);
  }

  // Without history we only retain the final reanalysed spectrum inside the
  // last iteration's z arrays; the engine returns projected, so recompute the
  // final reanalysed spectrum once and cache it on the result.
  function lastReanalysedRe(ch) {
    if (!state.result._finalRe) cacheFinalReanalysis();
    return state.result._finalRe[ch];
  }
  function lastReanalysedIm(ch) {
    if (!state.result._finalRe) cacheFinalReanalysis();
    return state.result._finalIm[ch];
  }
  function cacheFinalReanalysis() {
    const r = state.result;
    const fft = new FFT(r.n);
    const w = makeWindow(r.n);
    r._finalRe = [new Float64Array(r.frames * r.B), new Float64Array(r.frames * r.B)];
    r._finalIm = [new Float64Array(r.frames * r.B), new Float64Array(r.frames * r.B)];
    for (let ch = 0; ch < 2; ch++) {
      const fullRe = new Float64Array(r.n), fullIm = new Float64Array(r.n);
      for (let t = 0; t < r.frames; t++) {
        analyseFrame(fft, w, r.time[ch], r.starts[t], r.n, r.length,
          fullRe, fullIm, r._finalRe[ch], r._finalIm[ch], t * r.B);
      }
    }
  }

  function drawHeatmap(ctx, W, H, re, im, r, kind, ch) {
    const css = getComputedStyle(document.documentElement);
    const T = r.frames, B = r.B;
    const mags = new Float64Array(T * B);
    for (let i = 0; i < T * B; i++) mags[i] = Math.hypot(re[i], im[i]);
    if (kind === 'delta' && r.history) {
      const h = r.history[parseInt(el('specIter').value, 10) || r.iterations - 1];
      const aRe = h.reanalysedRe[ch], aIm = h.reanalysedIm[ch];
      const pRe = h.projectedRe[ch], pIm = h.projectedIm[ch];
      for (let i = 0; i < T * B; i++) {
        mags[i] = Math.hypot(aRe[i] - pRe[i], aIm[i] - pIm[i]);
      }
    }
    let lo = Infinity, hi = -Infinity;
    for (const v of mags) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo < 1e-12) hi = lo + 1;
    const img = ctx.createImageData(T, B);
    for (let t = 0; t < T; t++) {
      for (let k = 0; k < B; k++) {
        const norm = (mags[t * B + k] - lo) / (hi - lo);
        const [rr, gg, bb] = heatColor(norm);
        const px = (k * T + t) * 4;
        img.data[px] = rr; img.data[px + 1] = gg; img.data[px + 2] = bb; img.data[px + 3] = 255;
      }
    }
    // putImageData ignores scaling; use an offscreen canvas to stretch
    const off = document.createElement('canvas');
    off.width = T; off.height = B;
    off.getContext('2d').putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, W, H);
    const muted = css.getPropertyValue('--muted').trim();
    ctx.fillStyle = muted; ctx.font = '11px ui-monospace, monospace';
    ctx.fillText(`帧 →（共 ${T}）`, 6, H - 6);
    ctx.save();
    ctx.translate(12, H / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillText('频点 k →', 0, 0);
    ctx.restore();
    markConflicts(ctx, W, H, r);
  }

  function markConflicts(ctx, W, H, r) {
    // highlight bins carrying a pair or an anchor so constraints are visible
    const T = r.frames, B = r.B;
    const marks = [];
    for (const [t, ch, k] of state.caseData.anchors) marks.push({ t, ch, k, c: 'anchor' });
    for (const [t, k] of state.caseData.pairs) {
      marks.push({ t, ch: 0, k, c: 'pair' }); marks.push({ t, ch: 1, k, c: 'pair' });
    }
    const selCh = parseInt(el('specChannel').value, 10);
    ctx.save();
    for (const m of marks) {
      if (m.ch !== selCh) continue;
      const x = (m.t / T) * W, hh = H / B, y = m.k * hh;
      ctx.strokeStyle = m.c === 'pair' ? '#ff5d5d' : '#ffd166';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, y, Math.max(W / T, 2), Math.max(hh, 2));
    }
    ctx.restore();
  }

  // perceptually uniform-ish blue→teal→amber ramp
  function heatColor(u) {
    u = Math.max(0, Math.min(1, u));
    const stops = [
      [12, 18, 38], [30, 64, 108], [24, 130, 150],
      [90, 180, 160], [220, 210, 120], [240, 160, 70],
    ];
    const seg = u * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(seg));
    const f = seg - i;
    const a = stops[i], b = stops[i + 1];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }

  // ------------------------------------------------------------- exports / playback
  function renderExportState(elapsedMs) {
    el('timing').textContent =
      `本次重建 ${elapsedMs.toFixed(0)} ms（${state.result.workerUsed} worker）`;
    el('exportBar').hidden = false;
  }

  function doExport(kind) {
    if (!state.result) return;
    const r = state.result;
    const base = state.fileName.replace(/\.(json|zip)$/i, '') || 'reconstruction';
    const stamp = `i${state.lastSettings.iterations}`;
    if (kind === 'pcm16') {
      downloadBytes(encodeWavPcm16(r.time[0], r.time[1], SR),
        `${base}-${stamp}-pcm16.wav`, 'audio/wav');
    } else if (kind === 'float64') {
      downloadBytes(encodeWavFloat64(r.time[0], r.time[1], SR),
        `${base}-${stamp}-f64.wav`, 'audio/wav');
    } else if (kind === 'json') {
      const doc = buildResidualJson(r, state.lastSettings, conflictReport());
      downloadBytes(new TextEncoder().encode(JSON.stringify(doc, null, 2)),
        `${base}-${stamp}-residual.json`, 'application/json');
    }
  }

  function conflictReport() {
    // structural conflicts already throw; report the constraint map instead
    return {
      anchors: state.caseData.anchors,
      pairs: state.caseData.pairs,
      note: '重复约束与双锚/相位差冲突会在求值前拒绝并定位到帧与频点。',
    };
  }

  let audioCtx = null;
  function togglePlay() {
    if (!state.result) return;
    if (state.audio && state.audio.playing) { stopPlay(); return; }
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const r = state.result;
    const buf = audioCtx.createBuffer(2, r.length, SR);
    buf.copyToChannel(Float32Array.from(r.time[0]), 0);
    buf.copyToChannel(Float32Array.from(r.time[1]), 1);
    const src = audioCtx.createBufferSource();
    src.buffer = buf;
    const gain = audioCtx.createGain();
    gain.gain.value = parseFloat(el('volume').value);
    src.connect(gain).connect(audioCtx.destination);
    src.start();
    state.audio = { src, gain, playing: true };
    el('playBtn').textContent = '停止';
    src.onended = () => { stopPlay(); };
  }
  function stopPlay() {
    if (state.audio) {
      try { state.audio.src.stop(); } catch { /* already stopped */ }
      state.audio = null;
    }
    el('playBtn').textContent = '试听';
  }

  // ------------------------------------------------------------- wiring
  function wire() {
    el('fileInput').addEventListener('change', async (ev) => {
      const file = ev.target.files[0];
      if (!file) return;
      try {
        const { text, entry } = await readCaseFile(file);
        const parsed = JSON.parse(text);
        validateCase(parsed); // surface structural errors before first run
        state.rawCase = parsed;
        state.caseData = {
          anchors: deepCopy(parsed.anchors || []),
          pairs: deepCopy(parsed.pairs || []),
          magnitudes: parsed.magnitudes,
        };
        state.fileName = entry;
        state.result = null; state.lastSettings = null;
        el('iterations').value = Math.min(32, Math.max(1, parsed.iterations || 16));
        el('iterValue').textContent = el('iterations').value;
        renderConstraints();
        renderMetaEmpty(file, entry);
        await runReconstruction();
      } catch (e) {
        flashError(`导入失败：${e.message}`);
      }
    });
    el('iterations').addEventListener('input', () => {
      el('iterValue').textContent = el('iterations').value;
    });
    el('runBtn').addEventListener('click', runReconstruction);
    el('addAnchor').addEventListener('click', () => addRow('anchor'));
    el('addPair').addEventListener('click', () => addRow('pair'));
    el('playBtn').addEventListener('click', togglePlay);
    el('volume').addEventListener('input', () => {
      if (state.audio) state.audio.gain.gain.value = parseFloat(el('volume').value);
    });
    el('expPcm').addEventListener('click', () => doExport('pcm16'));
    el('expF64').addEventListener('click', () => doExport('float64'));
    el('expJson').addEventListener('click', () => doExport('json'));
    window.addEventListener('resize', () => {
      if (state.result) { renderResidualChart(); renderSpectrogram(); }
    });
    el('themeToggle').addEventListener('click', () => {
      const root = document.documentElement;
      const cur = root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      root.dataset.theme = cur === 'dark' ? 'light' : 'dark';
    });
  }

  function renderMetaEmpty(file, entry) {
    el('meta').innerHTML =
      `<div class="meta-item"><span>文件</span><strong>${escapeHtml(entry)}</strong></div>
       <div class="meta-item"><span>大小</span><strong>${(file.size / 1024).toFixed(1)} KB</strong></div>`;
    el('exportBar').hidden = true;
  }

  window.addEventListener('DOMContentLoaded', wire);
})();
