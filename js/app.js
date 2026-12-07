/*!
 * app.js — 校音台页面交互：载入案例、段报告/标定编辑、双波形渲染、
 * 悬停读数与跳转、A/B 试听、同源 WAV 导出。依赖 hum-core.js 与 zipio.js。
 */
(function () {
  'use strict';

  const Hum = window.HumCore;
  const Zip = window.HumZip;
  const SR = Hum.SAMPLE_RATE;

  const $ = (id) => document.getElementById(id);

  const state = {
    sourceName: null,
    wavName: null,
    wav: null,            // {sampleRate, channels, bitsPerSample, samples:Int16Array}
    packageRef: null,    // 包内原始 reference（重置标定用）
    ref: null,           // 工作副本（标定编辑会改）
    harmonics: 2,
    result: null,        // Hum.processCase 返回
    hoverFrame: null,
    activeTrack: null,   // 'orig' | 'res'
    urlOrig: null,
    urlRes: null,
  };

  /* ---------------- 通用 UI ---------------- */

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function setStatus(msg, kind) {
    const el = $('statusText');
    el.textContent = msg || '';
    el.className = 'status-line' + (kind ? ' ' + kind : '');
  }
  function showError(msg) {
    $('errorDetail').textContent = msg;
    $('errorBox').hidden = false;
  }
  function clearError() {
    $('errorBox').hidden = true;
    $('errorDetail').textContent = '';
  }

  function fmtTime(frames) {
    return (frames / SR).toFixed(3) + ' s';
  }

  /* ---------------- 主题 ---------------- */

  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('hum-theme'); } catch (_) { saved = null; }
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
    updateThemeLabel();
    $('themeToggle').addEventListener('click', () => {
      const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('hum-theme', next); } catch (_) { /* 隐私模式等场景忽略 */ }
      updateThemeLabel();
      scheduleWaveDraw();
    });
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => scheduleWaveDraw());
  }
  function updateThemeLabel() {
    const dark = document.documentElement.dataset.theme === 'dark' ||
      (!document.documentElement.dataset.theme && window.matchMedia('(prefers-color-scheme: dark)').matches);
    $('themeIcon').textContent = dark ? '☀' : '◐';
    $('themeLabel').textContent = dark ? '浅色' : '深色';
  }
  function vizColor(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  /* ---------------- 载入案例 ---------------- */

  function setCaseMeta(lines) {
    $('caseMeta').innerHTML = lines.join('　·　');
  }

  function applyCase(wav, ref, sourceName, wavName) {
    clearError();
    state.wav = wav;
    state.sourceName = sourceName;
    state.wavName = wavName || 'recording.wav';
    state.packageRef = JSON.parse(JSON.stringify(ref));
    state.ref = JSON.parse(JSON.stringify(ref));
    const pkgH = Math.trunc(Number(ref.harmonics || 2));
    state.harmonics = (pkgH >= 1 && pkgH <= 3) ? pkgH : 2;
    $('harmonicsSelect').value = String(state.harmonics);
    $('harmonicsNote').innerHTML =
      `包内 <code>reference.json</code> 声明 <code>harmonics = ${escapeHtml(ref.harmonics ?? '未声明')}</code>，` +
      `当前按 H=${state.harmonics} 取前 ${2 * state.harmonics} 个谐波列 + 直流列。切换 H 会对所有锁相段重新独立拟合并重建导出。`;
    setCaseMeta([
      `<b>${escapeHtml(sourceName)}</b>`,
      `${wav.sampleRate} Hz / ${wav.channels}ch / ${wav.bitsPerSample}bit PCM16`,
      `${wav.samples.length} 帧 · ${(wav.samples.length / SR).toFixed(3)} s`,
      `段数 ${state.ref.segments.length}`,
    ]);
    runProcessing();
  }

  async function loadPackedBytes(buffer, sourceName) {
    const packed = await Zip.loadCaseFromZipBuffer(new Uint8Array(buffer));
    const wav = Hum.decodeWav(packed.wavBytes);
    applyCase(wav, packed.ref, sourceName, packed.wavName);
  }

  async function fetchSample() {
    const btn = $('loadSampleBtn');
    btn.disabled = true;
    setStatus('正在读取 samples/hum-phase-cases.zip …');
    try {
      const resp = await fetch('samples/hum-phase-cases.zip', { cache: 'no-cache' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const buf = await resp.arrayBuffer();
      await loadPackedBytes(buf, 'samples/hum-phase-cases.zip（仓库内置样例）');
      setStatus('已载入包内样例：1 个锁相段 [0,8000)、fade=80、标定 [100,1300)，拟合与波形已生成。', 'ok');
    } catch (e) {
      showError('样例载入失败：' + e.message);
      setStatus('可改用上方拖放/选择按钮载入解压后的 ZIP 或 WAV+reference.json。', 'err');
      document.body.dataset.caseReady = '0';
    } finally {
      btn.disabled = false;
    }
  }

  async function handleFileList(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    clearError();
    try {
      const zipFile = files.find((f) => /\.zip$/i.test(f.name));
      if (zipFile) {
        const buf = await zipFile.arrayBuffer();
        await loadPackedBytes(buf, zipFile.name);
        setStatus(`已从 ${zipFile.name} 载入案例并完成处理。`, 'ok');
        return;
      }
      const wavFile = files.find((f) => /\.wav$/i.test(f.name));
      const jsonFile = files.find((f) => /\.json$/i.test(f.name));
      if (!wavFile) throw new Error('未在所选文件中找到 .wav 录音（可直接选择整个 ZIP）');
      if (!jsonFile) throw new Error('未找到 reference.json（锁相段与逐帧相位）；请同时选择 JSON 或直接选择 ZIP');
      const wav = Hum.decodeWav(await wavFile.arrayBuffer());
      let ref;
      try {
        ref = JSON.parse(await jsonFile.text());
      } catch (e) {
        throw new Error('reference.json 解析失败：' + e.message);
      }
      applyCase(wav, ref, `${wavFile.name} + ${jsonFile.name}`, wavFile.name);
      setStatus(`已载入 ${wavFile.name} 与 ${jsonFile.name}，处理完成。`, 'ok');
    } catch (e) {
      showError(e.message || String(e));
      setStatus('文件载入/处理失败，请检查输入是否符合 8 kHz 单声道 PCM16 与包内约定。', 'err');
      document.body.dataset.caseReady = '0';
    }
  }

  /* ---------------- 处理与段报告 ---------------- */

  function runProcessing() {
    if (!state.wav || !state.ref) return;
    try {
      const res = Hum.processCase({
        samples: state.wav.samples,
        sampleRate: state.wav.sampleRate,
        ref: state.ref,
        harmonics: state.harmonics,
      });
      state.result = res;
      clearError();
      renderSegmentCards();
      renderAllWaves();
      updateAudioUrls();
      updateStats();
      updateExportNote();
      $('listenOriginal').disabled = false;
      $('listenResidual').disabled = false;
      $('exportBtn').disabled = false;
      document.body.dataset.caseReady = '1';
      publishState();
    } catch (e) {
      showError(e.message || String(e));
      setStatus('当前设置无法完成处理；上一次成功结果仍保留在波形与导出中。', 'err');
      publishState();
    }
  }

  function coefRow(name, betaVal, exact, peak) {
    return `<tr>
      <td class="coef-role">${escapeHtml(name)}</td>
      <td class="num" title="精确值 ${escapeHtml(exact || '')}">${betaVal == null ? '—' : betaVal.toFixed(6)}</td>
      <td class="num">${peak}</td>
    </tr>`;
  }

  function renderSegmentCards() {
    const list = $('segmentList');
    const res = state.result;
    $('segCount').textContent = `（共 ${res.segments.length} 段，H=${res.harmonics}）`;
    list.innerHTML = '';
    res.segments.forEach((rep) => {
      const seg = state.ref.segments[rep.index];
      const card = document.createElement('section');
      card.className = 'seg-card' + (rep.status === 'singular' ? ' is-singular' : '');
      card.dataset.segIndex = String(rep.index);

      const badge = rep.status === 'ok'
        ? '<span class="seg-badge ok">● 方程有唯一解 · 已联合拟合</span>'
        : '<span class="seg-badge singular">▲ 方程无唯一解 · 整段原样保留</span>';

      const chips = (seg.calibration && seg.calibration.length)
        ? seg.calibration.map((iv, ci) =>
            `<span class="cal-chip">[${escapeHtml(iv[0])}, ${escapeHtml(iv[1])})` +
            `<button type="button" class="chip-del" data-action="del-cal" data-seg="${rep.index}" data-cal="${ci}" aria-label="删除标定区间 ${ci + 1}" title="删除该标定区间">×</button></span>`
          ).join('')
        : '<span class="cal-chip empty">未指定标定区间 → 使用整段 [' + rep.start + ', ' + rep.end + ')</span>';

      let coefHtml = '';
      if (rep.status === 'ok') {
        const rows = [coefRow('直流 DC（参与联合拟合，但不进入扣除）', rep.beta[0], rep.betaExact[0], '—（直流偏置，保留在残差中）')];
        for (let j = 0; j < 2 * rep.harmonics; j++) {
          const hh = Math.floor(j / 2) + 1;
          const kind = j % 2 === 0 ? '余弦 cos' : '正弦 sin';
          const bv = rep.beta[1 + j];
          const peak = '≈ ' + (Math.abs(bv) * 256).toFixed(1) + ' 码峰值';
          rows.push(coefRow(`h${hh} ${kind}（基表第 ${j} 列）`, bv, rep.betaExact[1 + j], peak));
        }
        coefHtml = `<div class="coef-wrap"><table class="coef-table">
          <thead><tr><th>拟合项</th><th>系数 β（基表整数列单位）</th><th>折合 PCM 幅度</th></tr></thead>
          <tbody>${rows.join('')}</tbody></table>
          <p class="coef-note">基表列为 ×256 定点 cos/sin，故谐波在 PCM 码域的幅度约为 |β|×256；扣除项 = Σ β·basis[phase[n]][col]，不含直流。</p></div>`;
      } else {
        coefHtml = `<div class="seg-warn">${escapeHtml(rep.reason || '设计矩阵秩不足')}。
          按约定该段不做任何扣除，<code>output</code> 中 [${rep.start}, ${rep.end}) 与原码逐帧相同；可尝试增加覆盖更多相位索引的标定区间或降低 H。</div>`;
      }

      card.innerHTML = `
        <div class="seg-head">
          <span class="seg-title">锁相段 #${rep.index}</span>
          <span class="seg-range">[${rep.start}, ${rep.end}) · ${(rep.end - rep.start)} 帧 · ${fmtTime(rep.end - rep.start)}</span>
          ${badge}
        </div>
        <div class="seg-meta">
          <span>fade = ${rep.fade}${rep.fade === 0 ? '（权重恒为 1）' : '（端点线性淡变）'}</span>
          <span>标定并集：${rep.calibration.map((iv) => `[${iv[0]},${iv[1]})`).join('、') || '整段'}</span>
          <span>标定帧数 ${rep.calFrames}</span>
          <span>设计秩 ${rep.rank} / 列数 ${rep.columns}</span>
          <span>半整数舍入点 ${rep.tieFrames} 帧</span>
          <span>实际扣减 RMS ${rep.subtractedRms.toFixed(1)} 码</span>
        </div>
        <div class="cal-block">
          <div class="cal-label">可选标定区间（整帧左闭右开，须在本段内；重叠只计一次）：</div>
          <div class="cal-chips" id="calChips-${rep.index}">${chips}</div>
          <form class="cal-add" id="calAddForm-${rep.index}">
            <input type="number" id="calStart-${rep.index}" min="0" step="1" placeholder="起帧" aria-label="标定区间起始帧">
            <span class="dash">至</span>
            <input type="number" id="calEnd-${rep.index}" min="0" step="1" placeholder="止帧（开）" aria-label="标定区间结束帧（左闭右开）">
            <button type="submit" class="btn btn-secondary">添加区间</button>
            <button type="button" class="btn btn-ghost" data-action="reset-cal" data-seg="${rep.index}">恢复包内标定</button>
          </form>
        </div>
        ${coefHtml}
      `;
      list.appendChild(card);
    });
  }

  /* 段卡片事件委托 */
  $('segmentList').addEventListener('click', (e) => {
    const del = e.target.closest('button[data-action="del-cal"]');
    const reset = e.target.closest('button[data-action="reset-cal"]');
    if (del) {
      const si = Number(del.dataset.seg);
      const ci = Number(del.dataset.cal);
      const arr = state.ref.segments[si].calibration;
      if (Array.isArray(arr)) { arr.splice(ci, 1); runProcessing(); }
    } else if (reset) {
      const si = Number(reset.dataset.seg);
      const pkgCal = state.packageRef.segments[si].calibration;
      if (pkgCal === undefined) delete state.ref.segments[si].calibration;
      else state.ref.segments[si].calibration = JSON.parse(JSON.stringify(pkgCal));
      runProcessing();
      setStatus(`段 #${si} 已恢复为包内标定区间。`, 'ok');
    }
  });
  $('segmentList').addEventListener('submit', (e) => {
    const form = e.target.closest('form[id^="calAddForm-"]');
    if (!form) return;
    e.preventDefault();
    const si = Number(form.id.split('-').pop());
    const a = Math.trunc(Number($(`calStart-${si}`).value));
    const b = Math.trunc(Number($(`calEnd-${si}`).value));
    const seg = state.ref.segments[si];
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < seg.start || b > seg.end || a >= b) {
      showError(`段 #${si} 标定区间无效：需要 ${seg.start} ≤ 起 < 止 ≤ ${seg.end} 的整数帧（左闭右开）。`);
      return;
    }
    if (!Array.isArray(seg.calibration)) seg.calibration = [];
    seg.calibration.push([a, b]);
    clearError();
    runProcessing();
    setStatus(`段 #${si} 已添加标定 [${a}, ${b})，并集重算后重新联合拟合。`, 'ok');
  });

  $('harmonicsSelect').addEventListener('change', (e) => {
    state.harmonics = Number(e.target.value);
    runProcessing();
    setStatus(`已按 H=${state.harmonics} 对全部锁相段重新独立拟合。`, 'ok');
  });

  /* ---------------- 统计 / 音频 / 导出 ---------------- */

  function updateStats() {
    const o = Hum.signalStats(state.wav.samples);
    const r = Hum.signalStats(state.result.output);
    const db = 20 * Math.log10(r.rms / Math.max(1e-9, o.rms));
    $('origStats').textContent = `RMS ${o.rms.toFixed(1)} 码 · 峰值 ${o.peak} · 直流偏置 ${(o.mean || 0).toFixed(0)}`;
    $('resStats').textContent = `RMS ${r.rms.toFixed(1)} 码 · 峰值 ${r.peak} · RMS ${db >= 0 ? '+' : ''}${db.toFixed(1)} dB（含保留直流）`;
  }

  function updateExportNote() {
    const n = state.result.n;
    $('exportNote').textContent =
      `将导出 ${n} 帧（${(n / SR).toFixed(3)} s）8 kHz 单声道 PCM16；与残差波形、“试听残差”使用同一份舍入限幅后的 Int16 结果。`;
  }

  function updateAudioUrls() {
    if (state.urlOrig) URL.revokeObjectURL(state.urlOrig);
    if (state.urlRes) URL.revokeObjectURL(state.urlRes);
    const origWav = Hum.encodeWav16(state.wav.samples, SR);
    const resWav = Hum.encodeWav16(state.result.output, SR);
    state.urlOrig = URL.createObjectURL(new Blob([origWav], { type: 'audio/wav' }));
    state.urlRes = URL.createObjectURL(new Blob([resWav], { type: 'audio/wav' }));
    const audio = $('compareAudio');
    audio.removeAttribute('src');
    audio.load();
    state.activeTrack = null;
    $('abHint').textContent = '点击“试听原音 / 试听残差”切换同一段录音的两个版本';
    $('listenOriginal').classList.remove('btn-active');
    $('listenResidual').classList.remove('btn-active');
  }

  function playTrack(which) {
    if (!state.result) return;
    const audio = $('compareAudio');
    const url = which === 'orig' ? state.urlOrig : state.urlRes;
    if (state.activeTrack !== which || !audio.src) {
      audio.src = url;
      state.activeTrack = which;
    }
    $('listenOriginal').classList.toggle('btn-active', which === 'orig');
    $('listenResidual').classList.toggle('btn-active', which === 'res');
    $('abHint').textContent = which === 'orig' ? '正在试听：原音（含嗡声与直流）' : '正在试听：残差（相干去嗡后）';
    if (audio.ended) audio.currentTime = 0;
    const p = audio.play();
    if (p && p.catch) p.catch(() => { /* 自动播放被拦截时，用户可用原生控件播放 */ });
  }
  $('listenOriginal').addEventListener('click', () => playTrack('orig'));
  $('listenResidual').addEventListener('click', () => playTrack('res'));
  $('compareAudio').addEventListener('ended', () => {
    $('abHint').textContent = '播放结束；可再次点击任一版本对照';
  });

  $('exportBtn').addEventListener('click', () => {
    if (!state.result) return;
    const bytes = Hum.encodeWav16(state.result.output, SR);
    const blob = new Blob([bytes], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const base = (state.wavName || 'recording.wav').replace(/\.wav$/i, '');
    const a = document.createElement('a');
    a.href = url;
    a.download = `${base}-dehum.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    setStatus(`已导出 ${a.download}（${bytes.length} 字节，PCM16 8 kHz 单声道）。`, 'ok');
  });

  /* ---------------- 波形视图 ---------------- */

  const views = {};

  function niceCeil(v) {
    if (v <= 0) return 1;
    const pow = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / pow;
    let step;
    if (n <= 1) step = 1;
    else if (n <= 2) step = 2;
    else if (n <= 5) step = 5;
    else step = 10;
    return step * pow;
  }

  class WaveView {
    constructor(canvasId, wrapId, samplesGetter, colorVar, otherGetter) {
      this.canvas = $(canvasId);
      this.wrap = $(wrapId);
      this.ctx = this.canvas.getContext('2d');
      this.getSamples = samplesGetter;
      this.colorVar = colorVar;
      this.geom = null;
      this._raf = 0;
      this.bindHover();
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => this.scheduleDraw());
        ro.observe(this.wrap);
      }
      window.addEventListener('resize', () => this.scheduleDraw());
    }

    scheduleDraw() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = 0; this.draw(); });
    }

    bindHover() {
      this.canvas.addEventListener('mousemove', (e) => {
        if (!this.geom) return;
        const rect = this.canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const g = this.geom;
        if (x < g.M.l || x > g.M.l + g.pw) {
          state.hoverFrame = null;
        } else {
          const k = Math.round(((x - g.M.l) / g.pw) * (g.n - 1));
          state.hoverFrame = Math.max(0, Math.min(g.n - 1, k));
        }
        updateHoverReadout();
        renderAllWaves();
      });
      this.canvas.addEventListener('mouseleave', () => {
        state.hoverFrame = null;
        updateHoverReadout();
        renderAllWaves();
      });
      this.canvas.addEventListener('click', () => {
        if (state.hoverFrame == null || !state.result) return;
        const audio = $('compareAudio');
        audio.currentTime = state.hoverFrame / SR;
      });
    }

    draw(sharedScale) {
      const samples = this.getSamples();
      if (!samples || !samples.length) return;
      const n = samples.length;
      const cssW = this.wrap.clientWidth || this.canvas.clientWidth || 800;
      const cssH = this.canvas.clientHeight || 190;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const bw = Math.round(cssW * dpr);
      const bh = Math.round(cssH * dpr);
      if (this.canvas.width !== bw || this.canvas.height !== bh) {
        this.canvas.width = bw;
        this.canvas.height = bh;
      }
      const ctx = this.ctx;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const M = { l: 54, r: 14, t: 14, b: 26 };
      const pw = Math.max(10, cssW - M.l - M.r);
      const ph = Math.max(10, cssH - M.t - M.b);
      const scale = sharedScale || niceCeil(Math.max(1, Hum.signalStats(samples).peak * 1.05));
      const Xk = (k) => M.l + Math.min(1, Math.max(0, k / (n - 1))) * pw;
      const Yv = (v) => M.t + ph * (1 - (v + scale) / (2 * scale));
      this.geom = { M, pw, ph, n, Xk, Yv, cssW, cssH };

      const cGrid = vizColor('--grid');
      const cGridStrong = vizColor('--grid-strong');
      const cInk2 = vizColor('--text-secondary');
      const cInkFaint = vizColor('--text-faint');
      const cOrig = vizColor('--series-orig');
      const cRes = vizColor('--series-res');
      const cGood = vizColor('--status-good');
      const cBad = vizColor('--status-bad');
      const cGoodSoft = vizColor('--status-good-soft');
      const cBadSoft = vizColor('--status-bad-soft');
      const cCalStrip = vizColor('--cal-strip');
      const cFade = vizColor('--fade-line');

      /* 网格 + 纵轴标签（两图同 scale） */
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textBaseline = 'middle';
      const ticks = [scale, scale / 2, 0, -scale / 2, -scale];
      ticks.forEach((v, idx) => {
        const y = Yv(v);
        ctx.strokeStyle = v === 0 ? cGridStrong : cGrid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(M.l, Math.round(y) + 0.5);
        ctx.lineTo(M.l + pw, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.fillStyle = cInk2;
        ctx.textAlign = 'right';
        ctx.fillText(String(Math.round(v)), M.l - 7, y);
      });

      /* 时间轴标签 */
      ctx.fillStyle = cInk2;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      [0, 0.25, 0.5, 0.75, 1].forEach((f) => {
        const k = Math.round(f * (n - 1));
        const x = Xk(k);
        const t = k / SR;
        const label = t >= 10 ? t.toFixed(0) + 's' : t.toFixed(2) + 's';
        ctx.fillText(label, Math.max(M.l + 14, Math.min(M.l + pw - 14, x)), M.t + ph + 7);
      });

      /* 段背景 / 标定条 / 淡变边界 */
      if (state.result) {
        state.result.segments.forEach((rep) => {
          const x0 = Xk(rep.start);
          const x1 = Xk(rep.end);
          const wBand = Math.max(1, x1 - x0);
          ctx.fillStyle = rep.status === 'ok' ? cGoodSoft : cBadSoft;
          ctx.fillRect(x0, M.t, wBand, ph);
          ctx.strokeStyle = rep.status === 'ok' ? cGood : cBad;
          ctx.globalAlpha = 0.55;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(Math.round(x0) + 0.5, M.t); ctx.lineTo(Math.round(x0) + 0.5, M.t + ph);
          ctx.moveTo(Math.round(x1) + 0.5, M.t); ctx.lineTo(Math.round(x1) + 0.5, M.t + ph);
          ctx.stroke();
          ctx.globalAlpha = 1;

          // 段名/状态标签（带宽足够时）
          if (wBand > 52) {
            ctx.font = '600 10.5px -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            ctx.fillStyle = rep.status === 'ok' ? cGood : cBad;
            ctx.fillText(`段#${rep.index}${rep.status === 'singular' ? ' 无解' : ''}`, x0 + 5, M.t + 3);
          }

          // 标定区间顶部条
          rep.calibration.forEach(([a, b]) => {
            const ca = Xk(a);
            const cb = Xk(b);
            ctx.fillStyle = cCalStrip;
            ctx.fillRect(ca, M.t + 1, Math.max(1.5, cb - ca), 4);
          });

          // 淡变边界虚线
          if (rep.fade > 0 && rep.status === 'ok') {
            [rep.start + rep.fade, rep.end - rep.fade].forEach((kb) => {
              if (kb <= rep.start || kb >= rep.end) return;
              const x = Xk(kb);
              ctx.save();
              ctx.strokeStyle = cFade;
              ctx.globalAlpha = 0.75;
              ctx.lineWidth = 1;
              ctx.setLineDash([4, 3]);
              ctx.beginPath();
              ctx.moveTo(Math.round(x) + 0.5, M.t + 6);
              ctx.lineTo(Math.round(x) + 0.5, M.t + ph);
              ctx.stroke();
              ctx.restore();
            });
          }
        });
      }

      /* 波形：按像素列取 min/max 包络 */
      const traceColor = this.colorVar === '--series-orig' ? cOrig : cRes;
      ctx.strokeStyle = traceColor;
      ctx.lineWidth = 1.1;
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (let px = 0; px < pw; px++) {
        const a = Math.floor((px / pw) * n);
        const b = Math.max(a + 1, Math.floor(((px + 1) / pw) * n));
        let lo = Infinity;
        let hi = -Infinity;
        const end = Math.min(b, n);
        for (let k = a; k < end; k++) {
          const v = samples[k];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        if (!isFinite(lo)) { lo = hi = samples[Math.min(a, n - 1)]; }
        const x = M.l + px + 0.5;
        ctx.moveTo(x, Yv(hi));
        ctx.lineTo(x, Yv(lo));
      }
      ctx.stroke();

      /* 悬停十字线 + 当前点 */
      if (state.hoverFrame != null) {
        const k = state.hoverFrame;
        const x = Xk(k);
        ctx.strokeStyle = cInk2;
        ctx.globalAlpha = 0.65;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, M.t);
        ctx.lineTo(Math.round(x) + 0.5, M.t + ph);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        const y = Yv(samples[k]);
        ctx.beginPath();
        ctx.arc(x, y, 3.4, 0, Math.PI * 2);
        ctx.fillStyle = traceColor;
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = vizColor('--surface-1');
        ctx.stroke();
      }
    }
  }

  function renderAllWaves() {
    if (!state.wav || !state.result) return;
    const peakOrig = Hum.signalStats(state.wav.samples).peak;
    const peakRes = Hum.signalStats(state.result.output).peak;
    const sharedScale = niceCeil(Math.max(peakOrig, peakRes) * 1.05);
    views.orig.draw(sharedScale);
    views.res.draw(sharedScale);
  }
  function scheduleWaveDraw() {
    if (views.orig) views.orig.scheduleDraw();
    if (views.res) views.res.scheduleDraw();
  }

  function updateHoverReadout() {
    const el = $('hoverReadout');
    if (state.hoverFrame == null || !state.result) {
      el.textContent = '移动鼠标查看逐帧读数；点击波形可把试听跳转到该帧。';
      return;
    }
    const k = state.hoverFrame;
    const yo = state.wav.samples[k];
    const yr = state.result.output[k];
    const rep = state.result.segments.find((s) => k >= s.start && k < s.end);
    let where;
    if (!rep) {
      where = '段外 · 未锁相 · 原样通过';
    } else if (rep.status === 'singular') {
      where = `段#${rep.index} 无解 · 整段原样保留`;
    } else {
      let w;
      if (rep.fade === 0) w = 1;
      else w = Math.min(1, (k - rep.start) / rep.fade, (rep.end - 1 - k) / rep.fade);
      where = `段#${rep.index} [${rep.start},${rep.end}) fade=${rep.fade} · w=${w.toFixed(4)}`;
    }
    el.textContent = `帧 ${k} / ${(k / SR).toFixed(4)} s　｜　原音 ${yo}　｜　残差 ${yr}　｜　${where}`;
  }

  /* ---------------- 调试 / 评测钩子 ---------------- */

  function snapshot() {
    if (!state.result) return { ready: false };
    return {
      ready: true,
      sourceName: state.sourceName,
      wavName: state.wavName,
      sampleRate: state.wav.sampleRate,
      channels: state.wav.channels,
      bitsPerSample: state.wav.bitsPerSample,
      n: state.result.n,
      durationSec: state.result.n / SR,
      harmonics: state.result.harmonics,
      packageHarmonics: state.packageRef ? state.packageRef.harmonics : null,
      caseReady: document.body.dataset.caseReady,
      segments: state.result.segments.map((s) => ({
        index: s.index, start: s.start, end: s.end, fade: s.fade,
        status: s.status, reason: s.reason, rank: s.rank, columns: s.columns,
        calibration: s.calibration, calFrames: s.calFrames,
        beta: s.beta, betaExact: s.betaExact, tieFrames: s.tieFrames,
        processedFrames: s.processedFrames, subtractedRms: s.subtractedRms,
      })),
      origStats: Hum.signalStats(state.wav.samples),
      residualStats: Hum.signalStats(state.result.output),
      exportName: `${(state.wavName || 'recording.wav').replace(/\.wav$/i, '')}-dehum.wav`,
    };
  }
  function publishState() {
    window.__humState = snapshot();
  }

  window.__hum = {
    getState: snapshot,
    getOutput: () => state.result ? state.result.output : null,
    getOriginal: () => state.wav ? state.wav.samples : null,
    async loadZipBuffer(buffer, name) {
      await loadPackedBytes(buffer, name || 'in-memory.zip');
      return snapshot();
    },
    setHarmonics(h) {
      state.harmonics = Number(h);
      $('harmonicsSelect').value = String(state.harmonics);
      runProcessing();
      return snapshot();
    },
    reprocess: runProcessing,
    core: Hum,
    zip: Zip,
  };

  /* ---------------- 事件绑定与启动 ---------------- */

  function init() {
    initTheme();

    views.orig = new WaveView('waveOriginal', 'wrapOriginal', () => state.wav && state.wav.samples, '--series-orig');
    views.res = new WaveView('waveResidual', 'wrapResidual', () => state.result && state.result.output, '--series-res');

    const fileInput = $('fileInput');
    const zone = $('dropZone');
    $('pickFilesBtn').addEventListener('click', (e) => { e.stopPropagation(); fileInput.click(); });
    zone.addEventListener('click', (e) => {
      if (e.target.closest('#pickFilesBtn')) return;
      fileInput.click();
    });
    zone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
    });
    fileInput.addEventListener('change', () => {
      handleFileList(fileInput.files);
      fileInput.value = '';
    });

    ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => {
      e.preventDefault(); e.stopPropagation(); zone.classList.add('dragover');
    }));
    ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => {
      e.preventDefault(); e.stopPropagation();
      if (ev === 'drop' || !zone.contains(e.relatedTarget)) zone.classList.remove('dragover');
    }));
    zone.addEventListener('drop', (e) => {
      zone.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files) handleFileList(e.dataTransfer.files);
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());

    $('loadSampleBtn').addEventListener('click', fetchSample);

    // 自动载入仓库样例（仅 http(s) 下可 fetch；file:// 时给出提示）
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      fetchSample();
    } else {
      setStatus('当前以 file:// 直接打开：请点击“选择文件”载入解压后的 ZIP（或多选 transfer.wav 与 reference.json）。');
      document.body.dataset.caseReady = '0';
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
