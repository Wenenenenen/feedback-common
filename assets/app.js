/*!
 * app.js — 页面主控：导入/校验、整轨分析、预算与源开关重算、
 * 表格与图表联动、JSON 导出、主题。引擎全部来自 window.MBAEngine。
 */
'use strict';
(function () {
  const MBA = window.MBAEngine;
  const Charts = window.MBACharts;
  const $ = (id) => document.getElementById(id);

  const state = {
    params: window.MBA_DEFAULT_PARAMS || null,
    table: null,
    track: null,
    samples: null,
    loadedName: '',
    frame: 0,
    budget: (window.MBA_DEFAULT_PARAMS && window.MBA_DEFAULT_PARAMS.default_frame_bit_budget) || 1024,
    xscale: 'bark',
    show: { P: true, LTg: true, LTQ: true, removed: false },
    highlightSource: null,
    highlightSb: null,
    traceFilter: 'all',
    budgetTimer: null,
    ready: false,
  };

  /* ------------------------------------------------------------ 小工具 */
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function sortedTable(params) {
    return params.alloc_table
      .map((t) => ({ bits_per_sample: t.bits_per_sample, snr_db: t.snr_db }))
      .sort((a, b) => a.bits_per_sample - b.bits_per_sample);
  }
  function fmtHz(k, sr, nfft) {
    const hz = k * (sr || 48000) / (nfft || 512);
    return hz >= 1000 ? (hz / 1000).toFixed(2) + ' kHz' : hz.toFixed(0) + ' Hz';
  }
  function setStatus(text, kind) {
    const el = $('status-text');
    el.textContent = text;
    el.className = 'status-text' + (kind ? ' ' + kind : '');
  }
  function showError(msg) {
    const b = $('error-banner');
    b.hidden = false; b.textContent = '⚠ ' + msg;
  }
  function clearError() { const b = $('error-banner'); b.hidden = true; b.textContent = ''; }

  /* ------------------------------------------------------------ 图表视图 */
  const spectrumView = new Charts.SpectrumView($('spectrum-canvas'), $('spectrum-tooltip'), {
    onMarkerClick: (id) => focusSource(id, true),
  });
  const subbandView = new Charts.SubbandView(
    $('smr-canvas'), $('smr-tooltip'), $('bits-canvas'), $('bits-tooltip'),
    { onSbClick: (sb) => focusSb(sb) }
  );
  const timelineView = new Charts.TimelineView($('timeline-canvas'), {
    onSeek: (fi) => selectFrame(fi),
  });

  function renderCharts() {
    if (!state.track) return;
    const f = state.track.frames[state.frame];
    if (!state.table) state.table = sortedTable(state.params);
    spectrumView.render({
      frame: f, params: state.params, sampleRate: state.track.sampleRate,
      xscale: state.xscale, show: state.show, highlightSource: state.highlightSource,
    });
    subbandView.render({
      frame: f, params: state.params, ranges: state.track.ranges,
      table: state.table, highlightSb: state.highlightSb,
    });
    timelineView.render({ track: state.track, selected: state.frame });
  }

  /* ------------------------------------------------------------ 瓦片 */
  function renderTiles() {
    const t = state.track, f = t.frames[state.frame];
    $('tile-frame').textContent = String(state.frame);
    $('tile-frame-time').textContent = `t=${f.startTime.toFixed(3)}s · 起始样本 ${f.startSample}`;
    const nTonal = f.active.filter((m) => m.type === 'tonal').length;
    $('tile-maskers').textContent = String(f.active.length);
    $('tile-maskers-split').textContent = `音调 ${nTonal} · 非音调 ${f.active.length - nTonal}`;
    $('tile-used').textContent = String(f.bitsUsed);
    $('tile-budget').textContent = String(t.budget);
    $('tile-rem').textContent = `剩余 ${f.bitsRemaining} bit`;
    const mnrEl = $('tile-min-mnr');
    mnrEl.textContent = (f.minMnr >= 0 ? '+' : '') + f.minMnr.toFixed(2) + ' dB';
    const stateEl = $('tile-mnr-state');
    if (f.minMnr >= 0) {
      stateEl.textContent = '全部子带 MNR ≥ 0，档位 SNR 盖住 SMR';
      stateEl.className = 'tile-sub good';
    } else {
      stateEl.textContent = '存在 MNR < 0 子带：编码噪声可能越过掩蔽（漏噪风险）';
      stateEl.className = 'tile-sub bad';
    }
    $('tile-rounds').textContent = f.trace ? String(f.trace.length) : '…';
    const hdr = f.trace ? f.trace.filter((r) => r.header_part > 0).length : 0;
    $('tile-header-rounds').textContent = `含首次头开销 ${hdr} 次（每次 +${state.params.header_bits} bit）`;
  }

  /* ------------------------------------------------------------ 掩蔽源表 */
  function statusBadge(c) {
    if (c.status === 'active') return '<span class="badge active">● 活跃</span>';
    if (c.status === 'disabled') return '<span class="badge disabled">已手动禁用</span>';
    if (c.status === 'below_ltq') {
      return `<span class="badge below">低于听阈剔除</span><div class="why">spl ${c.spl.toFixed(1)} &lt; LTQ ${state.params.ltq[c.index].toFixed(1)}</div>`;
    }
    if (c.status === 'eliminated') {
      return `<span class="badge eliminated">0.5 Bark 邻近淘汰</span><div class="why">被 ${c.eliminated_by} 保留（其 spl ${(c.eliminatedBySpl || 0).toFixed(1)}）</div>`;
    }
    return `<span class="badge disabled">${c.status}</span>`;
  }

  function renderMaskerTable() {
    const f = state.track.frames[state.frame];
    const disabled = state.track.disabledByFrame[state.frame];
    const rows = f.candidates.slice().sort((a, b) =>
      a.index - b.index || (a.type === 'tonal' ? -1 : 1));
    const sr = state.track.sampleRate, nfft = state.params.fft_size;
    $('masker-tbody').innerHTML = rows.map((c) => {
      const checked = !(disabled && disabled.has(c.id));
      const typeBadge = c.type === 'tonal'
        ? '<span class="badge tonal">▲ 音调</span>'
        : '<span class="badge nontonal">● 非音调</span>';
      return `<tr data-id="${c.id}" class="${c.status !== 'active' ? 'row-dim' : ''} ${state.highlightSource === c.id ? 'row-highlight' : ''}">
        <td class="col-switch"><input type="checkbox" data-id="${c.id}" ${checked ? 'checked' : ''}
          aria-label="启用或禁用源 ${c.id}"></td>
        <td>${typeBadge}</td>
        <td class="num">${c.index}</td>
        <td class="num">${fmtHz(c.index, sr, nfft)}</td>
        <td class="num">${state.params.bark[c.index].toFixed(2)}</td>
        <td class="num">${c.spl.toFixed(1)}</td>
        <td class="num">${state.params.ltq[c.index].toFixed(1)}</td>
        <td class="status-cell">${statusBadge(c)}</td>
      </tr>`;
    }).join('');
    const rawTonal = f.rawCandidates.filter((c) => c.type === 'tonal').length;
    const rawNon = f.rawCandidates.length - rawTonal;
    $('spectrum-foot').textContent =
      `帧 ${state.frame}（t=${f.startTime.toFixed(3)}s）：检出音调峰 ${rawTonal} 个、临界带非音调候选 ${rawNon} 个；` +
      `听阈/开关/0.5 Bark 删减后存活 ${f.active.length} 个源参与 LTg 合成（音调 ${f.active.filter((m) => m.type === 'tonal').length}）。`;
  }

  /* ------------------------------------------------------------ 子带分配表 */
  function renderAllocTable() {
    const t = state.track, f = t.frames[state.frame], table = state.table;
    const spent = new Array(32).fill(0);
    if (f.trace) for (const r of f.trace) spent[r.sb] += r.cost;
    const header = state.params.header_bits, spf = state.params.samples_per_subband_frame;
    $('alloc-tbody').innerHTML = t.ranges.map(([lo, hi], sb) => {
      const lvl = f.allocLevel[sb], cur = table[lvl];
      const mnr = f.mnr[sb];
      let next = '—';
      if (lvl < table.length - 1) {
        const nxt = table[lvl + 1];
        const cost = (nxt.bits_per_sample - cur.bits_per_sample) * spf
          + (cur.bits_per_sample === 0 ? header : 0);
        next = String(cost);
      } else next = '最高档';
      return `<tr data-sb="${sb}" class="${state.highlightSb === sb ? 'row-highlight' : ''}" style="cursor:pointer">
        <td class="num"><strong>${sb}</strong></td>
        <td>${lo}–${hi}</td>
        <td class="num">${f.smr[sb].toFixed(1)}</td>
        <td class="num"><span class="lvl-pill">${lvl}</span></td>
        <td class="num">${cur.bits_per_sample}</td>
        <td class="num">${cur.snr_db.toFixed(0)}</td>
        <td class="num"><span class="${mnr >= 0 ? 'mnr-good' : 'mnr-bad'}" title="MNR = 档位 SNR − SMR">${mnr.toFixed(1)}</span></td>
        <td class="num">${spent[sb]}</td>
        <td class="num">${next}</td>
      </tr>`;
    }).join('');
  }

  /* ------------------------------------------------------------ 轮次表 */
  function renderTraceTable() {
    const f = state.track.frames[state.frame];
    if (!f.trace) MBA.ensureFrameTrace(state.track, state.frame);
    const trace = f.trace || [];
    let rows = trace;
    if (state.traceFilter === 'header') rows = trace.filter((r) => r.header_part > 0);
    if (state.traceFilter === 'sb') rows = state.highlightSb != null ? trace.filter((r) => r.sb === state.highlightSb) : [];
    const body = $('trace-tbody');
    if (rows.length === 0) {
      body.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text-tertiary);padding:18px">没有符合筛选条件的轮次</td></tr>';
      return;
    }
    body.innerHTML = rows.map((r) => {
      const mnrCls = r.mnr_before >= 0 ? 'mnr-good' : 'mnr-bad';
      return `<tr data-round="${r.round}" data-sb="${r.sb}" class="${state.highlightSb === r.sb ? 'row-highlight' : ''}" style="cursor:pointer">
        <td class="num">${r.round}</td>
        <td class="num"><strong>${r.sb}</strong></td>
        <td>L${r.from_level}（${r.from_bits} bit）→ L${r.to_level}（${r.to_bits} bit）</td>
        <td class="num"><strong>${r.cost}</strong> <span style="color:var(--text-tertiary)">= ${r.bit_part}${r.header_part ? '+' + r.header_part : ''}</span></td>
        <td class="num">${r.header_part > 0 ? '+' + r.header_part : '—'}</td>
        <td class="num"><span class="${mnrCls}">${r.mnr_before.toFixed(2)}</span></td>
        <td class="num">${r.rem_before.toFixed(0)}</td>
      </tr>`;
    }).join('') + `<tr class="trace-summary" style="position:sticky;bottom:0;background:var(--surface-3);font-weight:700">
      <td colspan="3">合计（帧 ${state.frame}）</td>
      <td class="num">${f.bitsUsed}</td>
      <td colspan="2" style="color:var(--text-secondary)">剩余预算</td>
      <td class="num">${f.bitsRemaining.toFixed(0)}</td>
    </tr>`;
  }

  function renderFrameViews() {
    renderTiles();
    renderMaskerTable();
    renderAllocTable();
    renderTraceTable();
    renderCharts();
  }

  /* ------------------------------------------------------------ 帧切换 / 聚焦 */
  function selectFrame(i) {
    if (!state.track) return;
    state.frame = clamp(i | 0, 0, state.track.frameCount - 1);
    const f = state.track.frames[state.frame];
    $('frame-range').value = String(state.frame);
    $('frame-label').textContent = `帧 ${state.frame} / ${state.track.frameCount - 1} · t = ${f.startTime.toFixed(3)} s`;
    if (!f.trace) MBA.ensureFrameTrace(state.track, state.frame);
    renderFrameViews();
  }

  function focusSource(id, scroll) {
    state.highlightSource = id;
    renderCharts();
    const tr = $('masker-tbody').querySelector(`tr[data-id="${CSS.escape(id)}"]`);
    if (tr) {
      $('masker-tbody').querySelectorAll('tr.row-highlight').forEach((r) => {
        if (r.dataset.id !== id) r.classList.remove('row-highlight');
      });
      tr.classList.add('row-highlight');
      if (scroll) tr.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function focusSb(sb) {
    state.highlightSb = sb;
    $('trace-filter').value = 'sb';
    state.traceFilter = 'sb';
    renderAllocTable();
    renderTraceTable();
    renderCharts();
    const tr = $('trace-tbody').querySelector(`tr[data-sb="${sb}"]`);
    if (tr) tr.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /* ------------------------------------------------------------ 预算 */
  function syncBudgetUI() {
    const v = state.budget;
    $('budget-value').textContent = String(v);
    $('budget-number').value = String(v);
    const range = $('budget-range');
    range.value = String(Math.min(v, Number(range.max)));
    range.style.setProperty('--fill', (Math.min(v, Number(range.max)) / Number(range.max) * 100) + '%');
    document.querySelectorAll('.chip[data-budget]').forEach((ch) => {
      ch.classList.toggle('active', Number(ch.dataset.budget) === v);
    });
    $('tile-budget').textContent = String(v);
  }

  function applyBudget() {
    if (!state.track) return;
    const t0 = performance.now();
    MBA.reallocateAll(state.track, state.budget);
    MBA.ensureFrameTrace(state.track, state.frame);
    const ms = performance.now() - t0;
    renderTiles(); renderAllocTable(); renderTraceTable(); renderCharts();
    setStatus(`完成：预算 ${state.budget} bit 已重算 ${state.track.frameCount} 帧分配（${ms.toFixed(0)} ms）`, 'ok');
  }

  function setBudget(v) {
    state.budget = Math.max(0, Math.round(Number(v) || 0));
    syncBudgetUI();
    clearTimeout(state.budgetTimer);
    applyBudget();
  }

  function scheduleBudget() {
    syncBudgetUI();
    clearTimeout(state.budgetTimer);
    state.budgetTimer = setTimeout(applyBudget, 90);
  }

  /* ------------------------------------------------------------ 文件 / 分析 */
  async function loadWavBuffer(buf, name) {
    clearError();
    setStatus('正在解析与校验 WAV（48kHz / 单声道 / 16-bit PCM / ≤60s）…');
    await tick();
    let decoded;
    try {
      decoded = MBA.decodeWav(buf);
    } catch (e) {
      showError('WAV 被拒绝：' + (e.message || e));
      setStatus('已拒绝文件：' + (e.reason || e.message), 'err');
      return;
    }
    state.samples = decoded.samples;
    state.loadedName = name;
    $('file-info').textContent =
      `${name} · ${decoded.sampleRate} Hz · 单声道 · 16-bit PCM · ${decoded.durationSec.toFixed(2)} s · ${decoded.sampleCount.toLocaleString()} samples`;
    setStatus(`正在整轨分析 ${decoded.durationSec.toFixed(1)} s 音频（自写 FFT + 掩蔽模型 + 32 带分配）…`);
    await tick();

    const track = MBA.analyzeTrack(decoded.samples, state.params, {
      sampleRate: decoded.sampleRate, budget: state.budget,
    });
    state.track = track;
    state.table = sortedTable(state.params);
    state.frame = 0; state.highlightSb = null; state.highlightSource = null;
    const range = $('frame-range');
    range.max = String(track.frameCount - 1); range.value = '0';
    $('frame-label').textContent = `帧 0 / ${track.frameCount - 1} · t = 0.000 s`;
    $('export-json-btn').disabled = false;
    $('export-audit-btn').disabled = false;
    $('copy-json-btn').disabled = false;
    renderFrameViews();
    $('perf-info').textContent =
      `整轨分析 ${track.analyzeMs.toFixed(0)} ms / ${track.frameCount} 帧（预算 ${track.budget}）`;
    setStatus(`完成：${name} · ${track.frameCount} 帧 · 引擎整轨分析 ${track.analyzeMs.toFixed(0)} ms（要求 ≤ 3000 ms）`, 'ok');
    state.ready = true;
    window.dispatchEvent(new CustomEvent('mba-ready'));
  }

  async function handleWavFile(file) {
    if (!file) return;
    if (!/\.wav$/i.test(file.name) && file.type && file.type !== 'audio/wav' && file.type !== 'audio/wave' && file.type !== 'audio/x-wav') {
      // 仍尝试解析，decodeWav 会给出权威错误
    }
    try {
      const buf = await file.arrayBuffer();
      await loadWavBuffer(buf, file.name);
    } catch (e) {
      showError('读取文件失败：' + (e.message || e));
      setStatus('读取文件失败：' + (e.message || e), 'err');
    }
  }

  async function loadParamsFile(file) {
    if (!file) return;
    try {
      const p = JSON.parse(await file.text());
      if (!p || !Array.isArray(p.bark) || p.bark.length < 256 || !Array.isArray(p.ltq) || p.ltq.length < 256
        || !Array.isArray(p.alloc_table) || p.alloc_table.length === 0 || !Array.isArray(p.critical_bands)) {
        throw new Error('params.json 缺少 bark[256]/ltq[256]/critical_bands/alloc_table 等必需字段');
      }
      if (p.fft_size !== 512 || p.hop_size !== 256) {
        throw new Error('本核对台严格按 spec 使用 fft_size=512、hop_size=256，替换参数中的帧尺寸不被支持');
      }
      state.params = p; state.table = sortedTable(p);
      updateParamsInfo();
      if (state.samples) {
        setStatus('参数已替换，正在用新 params.json 重新整轨分析…');
        await tick();
        const track = MBA.analyzeTrack(state.samples, state.params, { sampleRate: state.track ? state.track.sampleRate : 48000, budget: state.budget });
        state.track = track; state.frame = clamp(state.frame, 0, track.frameCount - 1);
        const range = $('frame-range'); range.max = String(track.frameCount - 1);
        MBA.ensureFrameTrace(track, state.frame);
        renderFrameViews();
        setStatus(`完成：已按新 params.json 重算 ${track.frameCount} 帧（${track.analyzeMs.toFixed(0)} ms）`, 'ok');
      } else {
        setStatus('params.json 已替换（尚未加载音频）', 'ok');
      }
    } catch (e) {
      showError('params.json 无效：' + (e.message || e));
      setStatus('参数替换失败：' + (e.message || e), 'err');
    }
  }

  function updateParamsInfo() {
    const p = state.params;
    $('params-info').textContent =
      `fft ${p.fft_size} · hop ${p.hop_size} · 头开销 ${p.header_bits} · 每子带帧 ${p.samples_per_subband_frame} 样点 · ${p.alloc_table.length} 个档位 · 默认预算 ${p.default_frame_bit_budget}`;
  }

  /* ------------------------------------------------------------ 导出 */
  function downloadJSON(obj, filename) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  function exportSpec() {
    if (!state.track) return;
    downloadJSON(MBA.buildExport(state.track), `masking-bit-allocation_b${state.budget}_${Date.now()}.json`);
    setStatus('已导出 §7 核对 JSON（sample_rate / frame_count / frame_bit_budget / frames）', 'ok');
  }
  async function exportAudit() {
    if (!state.track) return;
    setStatus('正在生成审计明细 JSON（含 P/LTg/候选去向/轮次）…');
    await tick();
    try {
      const obj = MBA.buildAuditExport(state.track);
      downloadJSON(obj, `masking-bit-audit_b${state.budget}_${Date.now()}.json`);
      setStatus('已导出审计明细 JSON', 'ok');
    } catch (e) {
      showError('审计导出失败：' + (e.message || e));
    }
  }
  async function copyJSON() {
    if (!state.track) return;
    const text = JSON.stringify(MBA.buildExport(state.track), null, 2);
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
    }
    const btn = $('copy-json-btn');
    const old = btn.textContent; btn.textContent = '已复制 ✓';
    setTimeout(() => { btn.textContent = old; }, 1400);
  }

  /* ------------------------------------------------------------ 主题 */
  function syncThemeButton() {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    $('theme-icon').textContent = dark ? '☀️' : '🌙';
    $('theme-label').textContent = dark ? '浅色' : '深色';
    $('theme-toggle').setAttribute('aria-pressed', String(dark));
  }
  function toggleTheme() {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('mba-theme', next); } catch (e) { /* ignore */ }
    syncThemeButton();
    renderCharts();
  }

  /* ------------------------------------------------------------ 事件绑定 */
  function wire() {
    $('wav-pick-btn').addEventListener('click', () => $('wav-file-input').click());
    $('wav-file-input').addEventListener('change', (e) => { handleWavFile(e.target.files[0]); e.target.value = ''; });
    $('sample-load-btn').addEventListener('click', () => {
      if (window.MBA_SAMPLE_WAV) loadWavBuffer(window.MBA_SAMPLE_WAV.toUint8Array(), 'tone_noise_sample.wav（内置样例）');
      else setStatus('内置样例资源缺失（assets/sample-wav.js）', 'err');
    });

    const dz = $('dropzone');
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault(); dz.classList.remove('dragover');
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleWavFile(f);
    });
    dz.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('wav-file-input').click(); }
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());

    $('params-pick-btn').addEventListener('click', () => $('params-file-input').click());
    $('params-file-input').addEventListener('change', (e) => { loadParamsFile(e.target.files[0]); e.target.value = ''; });
    $('params-reset-btn').addEventListener('click', () => {
      state.params = window.MBA_DEFAULT_PARAMS; state.table = sortedTable(state.params);
      state.budget = state.params.default_frame_bit_budget; syncBudgetUI(); updateParamsInfo();
      if (state.samples) {
        (async () => {
          setStatus('正在恢复内置参数并重新分析…'); await tick();
          const track = MBA.analyzeTrack(state.samples, state.params, { sampleRate: state.track ? state.track.sampleRate : 48000, budget: state.budget });
          state.track = track; state.frame = 0;
          $('frame-range').max = String(track.frameCount - 1);
          renderFrameViews();
          setStatus(`完成：已恢复内置 params.json，重算 ${track.frameCount} 帧`, 'ok');
        })();
      } else updateParamsInfo();
    });

    const range = $('budget-range');
    range.addEventListener('input', () => { state.budget = Number(range.value); scheduleBudget(); });
    range.addEventListener('change', () => { clearTimeout(state.budgetTimer); applyBudget(); });
    const num = $('budget-number');
    num.addEventListener('change', () => setBudget(clamp(Number(num.value) || 0, 0, 100000)));
    document.querySelectorAll('.chip[data-budget]').forEach((ch) =>
      ch.addEventListener('click', () => setBudget(Number(ch.dataset.budget))));

    $('frame-range').addEventListener('input', (e) => selectFrame(Number(e.target.value)));
    $('frame-prev').addEventListener('click', () => selectFrame(state.frame - 1));
    $('frame-next').addEventListener('click', () => selectFrame(state.frame + 1));

    $('masker-tbody').addEventListener('change', (e) => {
      const cb = e.target.closest('input[type="checkbox"][data-id]');
      if (!cb || !state.track) return;
      MBA.setSourceEnabled(state.track, state.frame, cb.dataset.id, cb.checked);
      renderFrameViews();
      setStatus(`帧 ${state.frame}：源 ${cb.dataset.id} 已${cb.checked ? '启用' : '禁用'}，掩蔽/SMR/分配已重算`, 'ok');
    });
    $('masker-tbody').addEventListener('mouseover', (e) => {
      const tr = e.target.closest('tr[data-id]');
      if (tr && state.highlightSource !== tr.dataset.id) { state.highlightSource = tr.dataset.id; renderCharts(); }
    });
    $('masker-tbody').addEventListener('mouseout', (e) => {
      const tr = e.target.closest('tr[data-id]');
      if (tr && !tr.contains(e.relatedTarget)) { state.highlightSource = null; renderCharts(); }
    });
    $('masker-reset-btn').addEventListener('click', () => {
      if (!state.track) return;
      MBA.resetFrameToggles(state.track, state.frame);
      state.highlightSource = null;
      renderFrameViews();
      setStatus(`帧 ${state.frame} 的源开关已全部重置为启用`, 'ok');
    });

    $('alloc-tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-sb]');
      if (tr) focusSb(Number(tr.dataset.sb));
    });
    $('alloc-tbody').addEventListener('mouseover', (e) => {
      const tr = e.target.closest('tr[data-sb]');
      if (tr && state.highlightSb !== Number(tr.dataset.sb)) { state.highlightSb = Number(tr.dataset.sb); renderCharts(); }
    });
    $('alloc-tbody').addEventListener('mouseout', (e) => {
      const tr = e.target.closest('tr[data-sb]');
      if (tr && !tr.contains(e.relatedTarget)) { state.highlightSb = null; renderCharts(); }
    });
    $('trace-tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-sb]');
      if (tr) { state.highlightSb = Number(tr.dataset.sb); renderAllocTable(); renderCharts(); }
    });
    $('trace-filter').addEventListener('change', (e) => { state.traceFilter = e.target.value; renderTraceTable(); });

    document.querySelectorAll('.seg[data-xscale]').forEach((b) => b.addEventListener('click', () => {
      state.xscale = b.dataset.xscale;
      document.querySelectorAll('.seg[data-xscale]').forEach((x) => x.classList.toggle('active', x === b));
      renderCharts();
    }));
    $('lg-P').addEventListener('change', (e) => { state.show.P = e.target.checked; renderCharts(); });
    $('lg-LTg').addEventListener('change', (e) => { state.show.LTg = e.target.checked; renderCharts(); });
    $('lg-LTQ').addEventListener('change', (e) => { state.show.LTQ = e.target.checked; renderCharts(); });
    $('lg-removed').addEventListener('change', (e) => { state.show.removed = e.target.checked; renderCharts(); });

    $('theme-toggle').addEventListener('click', toggleTheme);
    $('export-json-btn').addEventListener('click', exportSpec);
    $('export-audit-btn').addEventListener('click', exportAudit);
    $('copy-json-btn').addEventListener('click', copyJSON);

    window.addEventListener('resize', () => renderCharts());
  }

  /* ------------------------------------------------------------ 启动 + 评测 API */
  function init() {
    wire();
    syncThemeButton();
    updateParamsInfo();
    syncBudgetUI();
    state.table = sortedTable(state.params);
    // 对外评测/自动化接口
    window.MBAApp = {
      getExportJSON: () => (state.track ? MBA.buildExport(state.track) : null),
      getAuditJSON: () => (state.track ? MBA.buildAuditExport(state.track) : null),
      getTrack: () => state.track,
      getState: () => state,
      loadWavBuffer,
      loadSample: () => loadWavBuffer(window.MBA_SAMPLE_WAV.toUint8Array(), 'tone_noise_sample.wav（内置样例）'),
      setBudget,
      selectFrame,
      setSourceEnabled: (fi, id, on) => { MBA.setSourceEnabled(state.track, fi, id, on); renderFrameViews(); },
      isReady: () => state.ready,
    };
    // 自动载入内置样例（file:// 与 http:// 均可）
    if (window.MBA_SAMPLE_WAV) {
      loadWavBuffer(window.MBA_SAMPLE_WAV.toUint8Array(), 'tone_noise_sample.wav（内置样例）');
    } else {
      setStatus('内置样例资源缺失，请选择 WAV 文件', 'err');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
