/*!
 * Tonewheel Contact Reel — UI controller.
 * 所有音频路径（截听缓冲 / WAV 导出 / 画布数值）都来自 engine.render()
 * 产出的同一个 Int16Array PCM，保证截听区间与完整 WAV 同段逐样本一致。
 */
'use strict';
(function () {
  const E = window.TonewheelEngine;
  if (!E) {
    document.body.innerHTML = '<p style="padding:24px;font-family:monospace">engine.js 加载失败</p>';
    return;
  }

  const $ = (id) => document.getElementById(id);
  const MONO = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const KEY_COLORS = ['#e0a52e', '#2bb8a6', '#5b8def', '#9b7cf0', '#e85d7a',
    '#8fc93a', '#e88a3c', '#2fb8d6', '#d469c8', '#8d99ae'];

  const OUTCOME_UI = {
    press: { label: '生效 · 建立独立预约', cls: 'out-ok' },
    release: { label: '生效 · 立即断开 / 作废', cls: 'out-ok' },
    'repeat-held': { label: '重复按住 · 不另约', cls: 'out-warn' },
    'release-not-held': { label: '松键时本就未按住 · 无效', cls: 'out-dim' },
    'out-of-range': { label: '超出输出长度 · 未处理', cls: 'out-dim' },
    unprocessed: { label: '未处理', cls: 'out-dim' },
  };
  const INST_STATUS_UI = {
    pending: ['待触发', 's-void'],
    closed: ['闭合中', 's-ok'],
    opened: ['已断开', 's-dim'],
    voided: ['已作废', 's-warn'],
  };

  const App = {
    model: null,
    dataName: 'wheel-contacts.json',
    loaded: false,
    readyPromise: null,
    markReady: null,
    frame: 0,
    range: { start: 0, end: 48000 },
    tool: 'seek',
    keyOrder: [],
    colors: {},
    peaks: null,
    tl: null,
    dt: null,
    renderQueued: false,
    drag: null,
    toastTimer: 0,
    ledger: { tab: 'events', rows: [], start: -1, end: -1, raf: 0 },
    audio: { ctx: null, source: null, playing: false, raf: 0, stopFlag: false, a: 0, b: 0 },
  };
  App.readyPromise = new Promise((res) => { App.markReady = res; });

  /* ------------------------------ utils ------------------------------ */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  const clampInt = (v, lo, hi) => {
    let n = Math.floor(Number(v));
    if (!Number.isFinite(n)) n = lo;
    return Math.max(lo, Math.min(hi, n));
  };
  function fmtTime(f) {
    const s = f / E.SAMPLE_RATE;
    const m = Math.floor(s / 60);
    const ss = s - m * 60;
    return `${String(m).padStart(2, '0')}:${ss.toFixed(3).padStart(6, '0')}`;
  }
  function niceStep(approx) {
    const pow = Math.pow(10, Math.floor(Math.log10(approx)));
    const n = approx / pow;
    const m = n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10;
    return m * pow;
  }
  // 人类可读的时间刻度候选（帧）：10ms … 30s，都是整齐时间值。
  const TIME_STEPS = [480, 960, 2400, 4800, 9600, 24000, 48000, 96000, 240000, 480000, 720000, 1440000];
  function timeGridStep(N, w) {
    for (const step of TIME_STEPS) {
      if (N / step <= 12 && (step / N) * w >= 56) return step;
    }
    return TIME_STEPS[TIME_STEPS.length - 1];
  }
  function timeLabel(f, step) {
    if (step >= E.SAMPLE_RATE) {
      const sec = f / E.SAMPLE_RATE;
      return (Number.isInteger(sec) ? sec.toFixed(0) : sec.toFixed(1)) + 's';
    }
    return `${Math.round(f / 48)}ms`;
  }
  function bisectRight(sorted, x) {
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] <= x) lo = mid + 1; else hi = mid; }
    return lo;
  }
  function keyColor(k) {
    const i = App.keyOrder.indexOf(k);
    if (i >= 0) return KEY_COLORS[i % KEY_COLORS.length];
    let h = 0;
    for (const ch of String(k)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return KEY_COLORS[h % KEY_COLORS.length];
  }
  function toast(msg, isError) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('toast-error', !!isError);
    el.hidden = false;
    requestAnimationFrame(() => el.classList.add('show'));
    clearTimeout(App.toastTimer);
    App.toastTimer = setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => { el.hidden = true; }, 220);
    }, 3400);
  }
  function refreshColors() {
    const cs = getComputedStyle(document.documentElement);
    const g = (n) => cs.getPropertyValue(n).trim();
    App.colors = {
      surface2: g('--surface-2'), grid: g('--line'), fg: g('--fg'), muted: g('--muted'),
      trace: g('--trace'), accent: g('--accent'), accentSoft: g('--accent-soft'),
      play: g('--playhead'), bad: g('--bad'), info: g('--info'), good: g('--good'),
    };
  }
  function fitCanvas(cv) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth, h = cv.clientHeight;
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }
  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  /* ------------------------------ loading ------------------------------ */

  async function loadObject(data, name) {
    const model = E.render(data);
    App.model = model;
    App.dataName = name || 'wheel-contacts.json';
    App.frame = 0;
    App.range = { start: 0, end: Math.min(model.N, E.SAMPLE_RATE) };
    App.keyOrder = Array.from(new Set([
      ...model.keys.keys(),
      ...model.events.map((e) => e.key),
    ])).sort();

    refreshColors();
    buildPeaks();
    populateStatus();
    populateKeyFilter();
    buildLedger();
    syncFrameInputs();
    syncRangeInputs();
    updateIdentityBadge(null);
    scheduleRender();

    App.loaded = true;
    if (App.markReady) App.markReady({ model, name: App.dataName });
    return {
      N: model.N,
      events: model.events.length,
      instances: model.instances.length,
      strikes: model.strikes.length,
      capped: model.capped,
      outOfRange: model.outOfRangeEvents,
    };
  }

  function loadWarning(summary) {
    const parts = [];
    if (summary.capped) parts.push(`数据 frames 超过 30 秒上限，已截断为 ${summary.N.toLocaleString()} 帧`);
    if (summary.outOfRange > 0) parts.push(`${summary.outOfRange} 个事件落在输出长度之外，未参与仿真`);
    return parts.join('；');
  }

  async function importFile(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const summary = await loadObject(data, file.name);
      const warn = loadWarning(summary);
      toast(`已导入 ${file.name}：${summary.events.toLocaleString()} 事件 · ${summary.N.toLocaleString()} 帧（${(summary.N / E.SAMPLE_RATE).toFixed(2)}s）` +
        (warn ? `；注意：${warn}` : ''), !!warn);
    } catch (err) {
      console.error('[TonewheelReel] import failed', err);
      toast(`导入失败：${err && err.message ? err.message : err}`, true);
    } finally {
      $('file-input').value = '';
    }
  }

  function populateStatus() {
    const m = App.model;
    $('stat-source').textContent = App.dataName.length > 26 ? App.dataName.slice(0, 24) + '…' : App.dataName;
    $('stat-source').title = App.dataName;
    $('stat-frames').textContent = m.N.toLocaleString();
    $('stat-duration').textContent = (m.N / E.SAMPLE_RATE).toFixed(3) + ' s';
    $('stat-events').textContent = m.events.length.toLocaleString();
    $('stat-keys').textContent = App.keyOrder.length;
    $('stat-wheels').textContent = m.wheels.length;
    $('stat-strikes').textContent = m.strikes.length;
    $('stat-instances').textContent = m.instances.length.toLocaleString();
    const range = $('frame-range');
    range.max = String(m.N - 1);
    range.min = '0';
  }

  function populateKeyFilter() {
    const sel = $('ledger-key-filter');
    const current = sel.value;
    sel.innerHTML = '<option value="">全部键</option>' +
      App.keyOrder.map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join('');
    sel.value = App.keyOrder.includes(current) ? current : '';
  }

  /* ------------------------------ frame state panels ------------------------------ */

  function setFrame(f) {
    if (!App.model) return;
    const nf = clampInt(f, 0, App.model.N - 1);
    if (nf === App.frame) { syncFrameInputs(); return; }
    App.frame = nf;
    syncFrameInputs();
    scheduleRender();
  }
  function stepFrame(delta) { setFrame(App.frame + delta); }

  function syncFrameInputs() {
    const f = App.frame;
    const range = $('frame-range');
    if (Number(range.value) !== f) range.value = String(f);
    const num = $('frame-num');
    if (document.activeElement !== num) num.value = String(f);
    range.style.setProperty('--fill', `${App.model ? (f / Math.max(1, App.model.N - 1)) * 100 : 0}%`);
    $('frame-time').textContent = fmtTime(f);
    markLedgerCurrent();
  }

  function syncRangeInputs() {
    $('range-start').value = String(App.range.start);
    $('range-end').value = String(App.range.end);
  }

  function renderFramePanels() {
    const m = App.model;
    if (!m) return;
    const s = E.frameState(m, App.frame);

    /* events at this frame */
    $('events-count').textContent = String(s.events.length);
    const evBox = $('frame-events');
    if (!s.events.length) {
      evBox.innerHTML = '<div class="list-cap">本帧没有事件 —— 音轮照常旋转、触点状态不变。</div>';
    } else {
      const cap = 160;
      const rows = s.events.slice(0, cap).map((e) => {
        const ui = OUTCOME_UI[e.reason] || OUTCOME_UI.unprocessed;
        return `<div class="ev-row">
          <span class="ev-order">#${e.order}</span>
          <span class="ev-key"><span class="dot" style="background:${keyColor(e.key)}"></span><span class="key-name" title="${esc(e.key)}">${esc(e.key)}</span></span>
          <span class="act act-${e.kind}">${e.kind === 'press' ? '按下' : '松键'}</span>
          <span class="out ${ui.cls}" title="${esc(e.reason)}">${ui.label}</span>
        </div>`;
      }).join('');
      evBox.innerHTML = rows + (s.events.length > cap
        ? `<div class="list-cap">本帧共 ${s.events.length} 个事件，仅显示前 ${cap} 个；完整顺序见底部台账并可跳转本帧。</div>` : '');
    }

    /* held keys */
    const heldBox = $('held-chips');
    heldBox.innerHTML = s.heldKeysAfter.length
      ? s.heldKeysAfter.map((k) => `<span class="key-chip"><span class="dot" style="background:${keyColor(k)}"></span>${esc(k)}</span>`).join('')
      : '<span class="label">帧后无按住键</span>';

    /* endings at this frame */
    const endBox = $('endings-list');
    endBox.innerHTML = s.endings.map((e) => {
      const cls = e.kind === 'open' ? 'end-open' : 'end-void';
      const verb = e.kind === 'open' ? '断开' : '作废';
      return `<span class="end-chip ${cls}" title="实例 #${e.id}">${verb} #${e.id} · ${esc(e.key)} · 轮${e.wheel} · 增益${e.gain}</span>`;
    }).join('');

    /* closed contacts */
    $('closed-count').textContent = String(s.closedContacts.length);
    $('closed-tbody').innerHTML = s.closedContacts.length
      ? s.closedContacts.map((c) => `<tr>
          <td><span class="ev-key"><span class="dot" style="background:${keyColor(c.key)}"></span>${esc(c.key)}</span></td>
          <td class="num">${c.wheel}</td>
          <td class="num">${c.gain}</td>
          <td class="num ${c.tableValue > 0 ? 'pos' : c.tableValue < 0 ? 'neg' : 'dim'}">${c.tableValue}</td>
          <td class="num ${c.contribution > 0 ? 'pos' : c.contribution < 0 ? 'neg' : ''}">${c.contribution}</td>
          <td class="num dim">${c.closeFrame}</td>
        </tr>`).join('')
      : '<tr class="empty-row"><td colspan="6">本帧没有闭合触点</td></tr>';

    /* pending reservations */
    $('pending-count').textContent = String(s.pendingReservations.length);
    $('pending-tbody').innerHTML = s.pendingReservations.length
      ? s.pendingReservations.map((p) => `<tr>
          <td><span class="ev-key"><span class="dot" style="background:${keyColor(p.key)}"></span>${esc(p.key)}</span></td>
          <td class="num">${p.wheel}</td>
          <td class="num">${p.gain}</td>
          <td class="num dim">${p.pressFrame}</td>
          <td class="num">${p.due}</td>
          <td class="num"><span style="color:var(--info);font-weight:600">${p.framesLeft}</span></td>
        </tr>`).join('')
      : '<tr class="empty-row"><td colspan="6">没有待触发的预约</td></tr>';

    /* wheels */
    $('wheels-tbody').innerHTML = s.wheels.map((w) => `<tr${w.gainSum ? ' style="background:var(--trace-soft)"' : ''}>
        <td class="num"><b>${w.index}</b></td>
        <td class="num dim">${w.rawPhase}</td>
        <td class="num">${w.tableIndex}</td>
        <td class="num ${w.tableValue > 0 ? 'pos' : w.tableValue < 0 ? 'neg' : 'dim'}">${w.tableValue}</td>
        <td class="num">${w.gainSum}</td>
        <td class="num ${w.contribution > 0 ? 'pos' : w.contribution < 0 ? 'neg' : ''}">${w.contribution}</td>
      </tr>`).join('');

    /* strike card */
    renderStrikeCard(s);

    /* mix tiles */
    const mx = s.mix;
    $('mix-card').innerHTML = `
      <div class="mix-tile"><span class="k">轮值总和</span><span class="v">${mx.wheelMix}</span></div>
      <div class="mix-tile"><span class="k">打击脉冲</span><span class="v">${mx.pulseAdd}</span></div>
      <div class="mix-tile"><span class="k">混合（夹取前）</span><span class="v">${mx.raw}</span></div>
      <div class="mix-tile is-pcm ${mx.clipped ? 'is-clip' : ''}"><span class="k">PCM16 输出</span><span class="v" id="pcm-value">${mx.pcm}</span></div>`;
    $('clip-note').innerHTML = mx.clipped
      ? `<p class="clip-note">本帧混合值 ${mx.raw} 超出 [${mx.pcmMin}, ${mx.pcmMax}]，已钳制为 ${mx.pcm}。</p>`
      : '';

    drawPulseSpark(s);
  }

  function renderStrikeCard(s) {
    const st = s.strike;
    const card = $('strike-card');
    const sounding = st.activeStart !== null && st.offset !== null && st.offset < st.pulseLength;
    card.classList.toggle('is-live', !!st.startedHere || sounding);
    const strikeIndex = st.record ? App.model.strikes.findIndex((x) => x.frame === st.record.frame) : -1;

    let title, sub;
    if (st.startedHere) {
      title = `打击启动${strikeIndex >= 0 ? ` · 第 ${strikeIndex + 1} 次` : ''} @帧 ${s.frame}`;
      if (st.record && st.record.replacedPrev) sub = `本打击替换了上一次尚未播完的 pulse（从 pulse[0]=${st.pulseValue} 重新开始）。`;
      else if (st.record && st.record.replaced) sub = `pulse 共 ${st.pulseLength} 项；本次打击将在帧 ${st.record.replacedBy} 被新打击替换。`;
      else sub = `pulse 共 ${st.pulseLength} 项，从首项开始逐帧叠加；本帧 pulse[0]=${st.pulseValue}。`;
    } else if (st.activeStart !== null) {
      title = sounding ? `打击包络进行中（始于帧 ${st.activeStart}）` : `打击包络已结束（始于帧 ${st.activeStart}）`;
      sub = '打击是全局帧边界事件：键全部松开后才会再次启动；包络自身按帧播完。';
    } else {
      title = '本帧无打击';
      sub = '规则：仅当帧首无按住键、处理完本帧事件后有键，才启动一次打击。';
    }

    const remain = st.offset === null ? '—' : Math.max(0, st.pulseLength - st.offset);
    card.innerHTML = `
      <div class="strike-title"><span class="strike-pulse-dot"></span>${title}</div>
      <div class="strike-sub">${sub}</div>
      <div class="strike-grid">
        <div class="kv"><span class="k">起始帧</span><span class="v">${st.activeStart === null ? '—' : st.activeStart}</span></div>
        <div class="kv"><span class="k">包络偏移</span><span class="v">${st.offset === null ? '—' : st.offset} / ${st.pulseLength}</span></div>
        <div class="kv"><span class="k">当前 pulse / 剩余</span><span class="v">${st.pulseValue} / ${remain}</span></div>
      </div>`;
  }

  /* ------------------------------ timeline canvas ------------------------------ */

  function buildPeaks() {
    const cv = $('timeline-canvas');
    const w = Math.max(64, Math.floor(cv.clientWidth));
    const cols = w;
    const min = new Int16Array(cols);
    const max = new Int16Array(cols);
    const pcm = App.model.pcm;
    const N = App.model.N;
    for (let x = 0; x < cols; x += 1) {
      const i0 = Math.floor((x * N) / cols);
      const i1 = Math.max(i0 + 1, Math.floor(((x + 1) * N) / cols));
      let mn = 32767, mx = -32768;
      for (let i = i0; i < i1 && i < N; i += 1) {
        const v = pcm[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      min[x] = mn; max[x] = mx;
    }
    App.peaks = { cols, min, max };
  }

  function drawTimeline() {
    const m = App.model;
    const cv = $('timeline-canvas');
    if (!m || !cv.clientWidth) return;
    const { ctx, w, h } = fitCanvas(cv);
    App.tl = { ctx, w, h };
    const C = App.colors;
    const N = m.N;
    const X = (f) => (f / N) * w;

    ctx.fillStyle = C.surface2;
    ctx.fillRect(0, 0, w, h);

    /* time grid + labels (clean human time steps, edge-aware alignment) */
    const step = timeGridStep(N, w);
    ctx.font = `10px ${MONO}`;
    ctx.fillStyle = C.muted;
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;
    ctx.textBaseline = 'bottom';
    for (let f = 0; f <= N; f += step) {
      const x = Math.round(X(f)) + 0.5;
      ctx.globalAlpha = 0.55;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h - 15); ctx.stroke();
      ctx.globalAlpha = 1;
      const label = timeLabel(f, step);
      if (f === 0) { ctx.textAlign = 'left'; ctx.fillText(label, 3, h - 3); }
      else if (f >= N) { ctx.textAlign = 'right'; ctx.fillText(label, w - 3, h - 3); }
      else { ctx.textAlign = 'center'; ctx.fillText(label, x, h - 3); }
    }

    /* waveform */
    const mid = h * 0.52, half = h * 0.37;
    ctx.strokeStyle = C.grid;
    ctx.beginPath(); ctx.moveTo(0, Math.round(mid) + 0.5); ctx.lineTo(w, Math.round(mid) + 0.5); ctx.stroke();
    if (App.peaks) {
      const pk = App.peaks;
      ctx.strokeStyle = C.trace;
      ctx.lineWidth = 1;
      ctx.globalAlpha = 0.92;
      ctx.beginPath();
      for (let x = 0; x < pk.cols; x += 1) {
        const px = ((x + 0.5) / pk.cols) * w;
        const y1 = mid - (pk.max[x] / 32768) * half;
        const y2 = mid - (pk.min[x] / 32768) * half;
        ctx.moveTo(px, y1); ctx.lineTo(px, y2);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    /* audition range */
    const xa = X(App.range.start), xb = X(App.range.end);
    ctx.fillStyle = C.accentSoft;
    ctx.fillRect(xa, 0, Math.max(1, xb - xa), h);
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(xa + 0.5, 0); ctx.lineTo(xa + 0.5, h);
    ctx.moveTo(xb - 0.5, 0); ctx.lineTo(xb - 0.5, h);
    ctx.stroke();

    /* event markers batched by key color */
    const paths = new Map();
    for (const ev of m.events) {
      if (ev.frame < 0 || ev.frame >= N) continue;
      const x = X(ev.frame);
      const col = keyColor(ev.key);
      let p = paths.get(col);
      if (!p) { p = { press: new Path2D(), release: new Path2D() }; paths.set(col, p); }
      if (ev.kind === 1) { p.press.moveTo(x, 2); p.press.lineTo(x, 12); }
      else { p.release.moveTo(x, h - 2); p.release.lineTo(x, h - 12); }
    }
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.95;
    for (const [col, p] of paths) {
      ctx.strokeStyle = col;
      ctx.stroke(p.press);
      ctx.stroke(p.release);
    }
    ctx.globalAlpha = 1;

    /* strike markers */
    for (const s of m.strikes) {
      const x = X(s.frame);
      ctx.strokeStyle = C.accent;
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = C.accent;
      ctx.beginPath();
      ctx.moveTo(x, 15); ctx.lineTo(x + 4.5, 20.5); ctx.lineTo(x, 26); ctx.lineTo(x - 4.5, 20.5);
      ctx.closePath(); ctx.fill();
    }
    ctx.globalAlpha = 1;

    /* playhead */
    const px = X(App.frame);
    ctx.strokeStyle = C.play;
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(px + 0.5, 0); ctx.lineTo(px + 0.5, h); ctx.stroke();
    ctx.fillStyle = C.play;
    ctx.beginPath(); ctx.moveTo(px - 5, 0); ctx.lineTo(px + 5, 0); ctx.lineTo(px, 7); ctx.closePath(); ctx.fill();

    /* frame chip */
    const label = `#${App.frame}`;
    ctx.font = `600 10.5px ${MONO}`;
    const tw = ctx.measureText(label).width + 14;
    let cx = px + 9;
    if (cx + tw > w - 4) cx = px - tw - 9;
    const cy = h - 32;
    ctx.fillStyle = C.play;
    roundRect(ctx, cx, cy, tw, 17, 5); ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx + tw / 2, cy + 9);
  }

  /* ------------------------------ detail canvas ------------------------------ */

  function drawDetail() {
    const m = App.model;
    const cv = $('detail-canvas');
    if (!m || !cv.clientWidth) return;
    const { ctx, w, h } = fitCanvas(cv);
    App.dt = { ctx, w, h };
    const C = App.colors;
    const f = App.frame;
    const H = 384;
    const c0 = Math.max(0, f - H);
    const c1 = Math.min(m.N, f + H + 1);
    const span = Math.max(1, c1 - c0);
    const X = (ff) => ((ff - c0) / span) * w;

    ctx.fillStyle = C.surface2;
    ctx.fillRect(0, 0, w, h);

    /* grid every 64 frames */
    ctx.font = `9.5px ${MONO}`;
    ctx.fillStyle = C.muted;
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    for (let ff = Math.ceil(c0 / 64) * 64; ff <= c1; ff += 64) {
      const x = Math.round(X(ff)) + 0.5;
      ctx.globalAlpha = 0.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillText(String(ff), x, h - 2);
    }

    let mn = 32767, mx = -32768, pmax = 0;
    for (let i = c0; i < c1; i += 1) {
      const v = m.pcm[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      const ss = m.strikeStartAt[i];
      if (ss >= 0) {
        const off = i - ss;
        if (off >= 0 && off < m.pulse.length && m.pulse[off] > pmax) pmax = m.pulse[off];
      }
    }
    const mid = h / 2;
    const yScale = (h * 0.42) / Math.max(32768, Math.abs(mn), Math.abs(mx), pmax);
    const yOf = (v) => mid - v * yScale;

    ctx.strokeStyle = C.grid;
    ctx.beginPath(); ctx.moveTo(0, Math.round(mid) + 0.5); ctx.lineTo(w, Math.round(mid) + 0.5); ctx.stroke();

    /* pulse overlay (brass) */
    if (m.pulse.length) {
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1.3;
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      let started = false;
      for (let i = c0; i < c1; i += 1) {
        const ss = m.strikeStartAt[i];
        let pv = 0;
        if (ss >= 0) { const off = i - ss; if (off >= 0 && off < m.pulse.length) pv = m.pulse[off]; }
        const x = X(i), y = yOf(pv);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    /* PCM line */
    ctx.strokeStyle = C.trace;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = c0; i < c1; i += 1) {
      const x = X(i), y = yOf(m.pcm[i]);
      if (i === c0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    /* sample dots when roughly >= 1 sample per pixel */
    if (span <= w * 1.7) {
      ctx.fillStyle = C.trace;
      for (let i = c0; i < c1; i += 1) {
        ctx.beginPath();
        ctx.arc(X(i), yOf(m.pcm[i]), 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    /* lifecycle markers in window */
    const changeFrames = App.changeFrames || (App.changeFrames = Array.from(m.changesByFrame.keys()).sort((a, b) => a - b));
    let lo = bisectRight(changeFrames, c0 - 1);
    for (let k = lo; k < changeFrames.length && changeFrames[k] <= c1; k += 1) {
      const ff = changeFrames[k];
      const x = X(ff);
      for (const ch of m.changesByFrame.get(ff) || []) {
        const inst = m.instances[ch.id];
        ctx.strokeStyle = ch.add ? keyColor(inst.key) : C.bad;
        ctx.lineWidth = 1.6;
        ctx.globalAlpha = 0.8;
        ctx.beginPath();
        if (ch.add) { ctx.moveTo(x, 0); ctx.lineTo(x, 9); } else { ctx.moveTo(x, h); ctx.lineTo(x, h - 9); }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      for (const e of m.endingsByFrame.get(ff) || []) {
        const inst = m.instances[e.id];
        ctx.fillStyle = e.kind === 'void' ? C.info : C.bad;
        ctx.globalAlpha = 0.9;
        ctx.beginPath();
        ctx.arc(x, e.kind === 'void' ? h - 5 : 5, 2.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }

    /* center playhead */
    const px = X(f);
    ctx.strokeStyle = C.play;
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(px + 0.5, 0); ctx.lineTo(px + 0.5, h); ctx.stroke();
  }

  function drawPulseSpark(s) {
    const cv = $('pulse-spark');
    if (!App.model || !cv.clientWidth) return;
    const { ctx, w, h } = fitCanvas(cv);
    const p = App.model.pulse;
    ctx.clearRect(0, 0, w, h);
    if (!p.length) {
      ctx.fillStyle = App.colors.muted;
      ctx.font = `11px ${MONO}`;
      ctx.textAlign = 'center';
      ctx.fillText('（数据未提供 pulse）', w / 2, h / 2);
      return;
    }
    let max = 1;
    for (const v of p) if (v > max) max = v;
    const X = (i) => (i / (p.length - 1 || 1)) * w;
    const Y = (v) => h - 6 - (v / max) * (h - 12);

    ctx.fillStyle = App.colors.accentSoft;
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i < p.length; i += 1) ctx.lineTo(X(i), Y(p[i]));
    ctx.lineTo(w, h);
    ctx.closePath(); ctx.fill();

    ctx.strokeStyle = App.colors.accent;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < p.length; i += 1) { if (i === 0) ctx.moveTo(X(i), Y(p[i])); else ctx.lineTo(X(i), Y(p[i])); }
    ctx.stroke();

    if (s && s.strike.activeStart !== null && s.strike.offset !== null && s.strike.offset < p.length) {
      const mx = X(s.strike.offset), my = Y(p[s.strike.offset]);
      ctx.strokeStyle = App.colors.play;
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(mx, 0); ctx.lineTo(mx, h); ctx.stroke();
      ctx.fillStyle = App.colors.play;
      ctx.beginPath(); ctx.arc(mx, my, 3.2, 0, Math.PI * 2); ctx.fill();
    }
  }

  function scheduleRender() {
    if (App.renderQueued) return;
    App.renderQueued = true;
    requestAnimationFrame(() => {
      App.renderQueued = false;
      renderFramePanels();
      drawTimeline();
      drawDetail();
      markLedgerCurrent();
    });
  }

  /* ------------------------------ virtual ledger ------------------------------ */

  const ROW_H = 30;

  function ledgerDataset() {
    const tab = App.ledger.tab;
    const filter = $('ledger-key-filter').value;
    const m = App.model;
    if (tab === 'events') {
      return m.events
        .map((ev, i) => ({ ev, oc: m.outcomes[i], jump: ev.frame }))
        .sort((a, b) => a.ev.frame - b.ev.frame || a.ev.order - b.ev.order)
        .filter((r) => !filter || r.ev.key === filter);
    }
    if (tab === 'instances') {
      return m.instances
        .filter((i) => !filter || i.key === filter)
        .map((inst) => ({
          inst,
          jump: inst.status === 'closed' ? inst.closeFrame : inst.endFrame >= 0 ? inst.endFrame : inst.due,
        }));
    }
    return m.strikes.map((s, i) => ({ s, i, jump: s.frame }));
  }

  function buildLedger() {
    const m = App.model;
    $('tab-count-events').textContent = m.events.length.toLocaleString();
    $('tab-count-instances').textContent = m.instances.length.toLocaleString();
    $('tab-count-strikes').textContent = String(m.strikes.length);
    App.ledger.rows = ledgerDataset();
    App.ledger.start = -1;
    const scroll = $('ledger-scroll');
    scroll.dataset.tab = App.ledger.tab;
    scroll.scrollTop = 0;
    $('ledger-spacer').style.height = `${App.ledger.rows.length * ROW_H}px`;
    $('ledger-rows').style.height = `${App.ledger.rows.length * ROW_H}px`;
    $('ledger-rows').replaceChildren();
    drawLedgerSlice();
  }

  function ledgerRowHtml(r, index) {
    const cur = r.jump === App.frame ? ' data-current="true"' : '';
    const jump = ` data-jump="${r.jump}" data-index="${index}"`;
    if (App.ledger.tab === 'events') {
      const e = r.ev;
      const ui = OUTCOME_UI[r.oc && r.oc.reason] || OUTCOME_UI.unprocessed;
      const applied = r.oc && r.oc.applied;
      return `<button type="button" class="ledger-row"${jump}${cur} style="transform:translateY(${index * ROW_H}px);grid-template-columns:92px minmax(80px,1.1fr) 72px minmax(150px,1.5fr) 52px">
        <span class="cell">${e.frame.toLocaleString()}</span>
        <span class="cell r-key"><span class="dot" style="background:${keyColor(e.key)}"></span>${esc(e.key)}</span>
        <span class="cell r-kind ${e.kind === 1 ? 'press' : 'release'}">${e.kind === 1 ? '按下' : '松键'}</span>
        <span class="cell r-status ${applied ? 's-ok' : (r.oc && r.oc.reason === 'repeat-held') ? 's-warn' : 's-dim'}">${ui.label}</span>
        <span class="cell lr-col-extra dim">#${e.order}</span>
      </button>`;
    }
    if (App.ledger.tab === 'instances') {
      const i = r.inst;
      const [statusText, statusCls] = INST_STATUS_UI[i.status] || ['?', 's-dim'];
      const terminal = i.status === 'closed' ? `闭合@${i.closeFrame}`
        : i.endFrame >= 0 ? `结束@${i.endFrame}` : `到期@${i.due}`;
      return `<button type="button" class="ledger-row"${jump}${cur} style="transform:translateY(${index * ROW_H}px);grid-template-columns:54px minmax(80px,1fr) 46px 70px minmax(220px,1.6fr)">
        <span class="cell dim">#${i.id}</span>
        <span class="cell r-key"><span class="dot" style="background:${keyColor(i.key)}"></span>${esc(i.key)}</span>
        <span class="cell">轮${i.wheel}</span>
        <span class="cell">增益${i.gain}</span>
        <span class="cell"><span class="r-status ${statusCls}">${statusText}</span> · 按@${i.pressFrame} 延${i.delay} → 到@${i.due} · ${terminal}</span>
      </button>`;
    }
    const s = r.s;
    const info = s.replaced ? `pulse ${s.pulseLength} 项 · 帧 ${s.replacedBy} 被替换`
      : `pulse ${s.pulseLength} 项 · 完整播放`;
    return `<button type="button" class="ledger-row"${jump}${cur} style="transform:translateY(${index * ROW_H}px);grid-template-columns:92px 96px 80px minmax(200px,1fr)">
      <span class="cell"><b>${s.frame.toLocaleString()}</b></span>
      <span class="cell dim">${fmtTime(s.frame)}</span>
      <span class="cell r-kind press">打击 #${r.i + 1}</span>
      <span class="cell r-status s-ok">${info}</span>
    </button>`;
  }

  function drawLedgerSlice() {
    const scroll = $('ledger-scroll');
    const rows = App.ledger.rows;
    if (!rows.length) { $('ledger-rows').innerHTML = '<div style="padding:18px;color:var(--muted);font-size:12.5px">当前筛选下没有记录。</div>'; return; }
    const top = scroll.scrollTop;
    const viewH = scroll.clientHeight;
    const start = Math.max(0, Math.floor(top / ROW_H) - 3);
    const end = Math.min(rows.length, Math.ceil((top + viewH) / ROW_H) + 3);
    if (start === App.ledger.start && end === App.ledger.end) return;
    App.ledger.start = start; App.ledger.end = end;
    const html = [];
    for (let i = start; i < end; i += 1) html.push(ledgerRowHtml(rows[i], i));
    $('ledger-rows').innerHTML = html.join('');
    markLedgerCurrent();
  }

  function markLedgerCurrent() {
    const box = $('ledger-rows');
    if (!box) return;
    box.querySelectorAll('.ledger-row').forEach((row) => {
      row.dataset.current = String(Number(row.dataset.jump) === App.frame);
    });
  }

  /* ------------------------------ audio audition ------------------------------ */

  function ensureAudioCtx() {
    if (!App.audio.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('当前浏览器不支持 WebAudio');
      App.audio.ctx = new AC();
    }
    return App.audio.ctx;
  }

  function buildSegmentBuffer(a, b) {
    const m = App.model;
    a = clampInt(a, 0, m.N);
    b = clampInt(b, a, m.N);
    const ctx = ensureAudioCtx();
    const len = b - a;
    const buf = ctx.createBuffer(1, len, E.SAMPLE_RATE);
    const ch = buf.getChannelData(0);
    const pcm = m.pcm;
    for (let i = 0; i < len; i += 1) ch[i] = pcm[a + i] / 32768;
    return { buf, a, b };
  }

  function verifyAuditionSegment(a, b) {
    const m = App.model;
    a = clampInt(a, 0, m.N);
    b = clampInt(b, a, m.N);
    const { buf } = buildSegmentBuffer(a, b);
    const ch = buf.getChannelData(0);
    let mismatches = 0;
    let first = null;
    for (let i = 0; i < ch.length; i += 1) {
      const round = Math.round(ch[i] * 32768);
      if (round !== m.pcm[a + i]) {
        mismatches += 1;
        if (!first) first = { offset: i, audition: round, pcm: m.pcm[a + i] };
      }
    }
    return { start: a, end: b, count: b - a, mismatches, first };
  }

  function updateIdentityBadge(verify) {
    const badge = $('identity-badge');
    const { start: a, end: b } = App.range;
    if (verify) {
      if (verify.mismatches === 0) {
        badge.className = 'badge badge-ok';
        badge.textContent = `截听 ${a}–${b} · ${verify.count.toLocaleString()} 样本与 WAV 同源逐样本一致 ✓`;
      } else {
        badge.className = 'badge badge-warn';
        badge.textContent = `一致性异常：${verify.mismatches} 个样本不符`;
      }
    } else {
      badge.className = 'badge';
      badge.textContent = `区间 ${a}–${b}（${(b - a).toLocaleString()} 样本）· 截听与 WAV 共用同一 PCM`;
    }
  }

  function updateTransportButtons() {
    $('btn-stop').disabled = !App.audio.playing;
    $('btn-play-range').textContent = App.audio.playing ? '▶ 截听中…' : '▶ 截听区间';
  }

  function stopAudition() {
    const au = App.audio;
    au.stopFlag = true;
    if (au.source) {
      try { au.source.onended = null; au.source.stop(); } catch (_) { /* already stopped */ }
      try { au.source.disconnect(); } catch (_) { /* noop */ }
    }
    au.source = null;
    au.playing = false;
    cancelAnimationFrame(au.raf);
    updateTransportButtons();
  }

  async function startPlayback(useAll) {
    const m = App.model;
    if (!m) return;
    if (useAll) { App.range.start = 0; App.range.end = m.N; syncRangeInputs(); }
    const a = App.range.start, b = App.range.end;
    if (b <= a) { toast('截听区间为空：请设置起点与终点帧', true); return; }
    stopAudition();
    let ctx;
    try { ctx = ensureAudioCtx(); } catch (err) { toast(err.message, true); return; }
    // 不 await resume()：在用户点击手势内触发即可；suspended 时 start() 也合法，
    // 上下文恢复后音源自动发声。无头/无音频设备环境下 resume 可能不 resolve，
    // 不能让它阻塞播放状态与 UI。
    if (ctx.state === 'suspended') { try { ctx.resume().catch(() => {}); } catch (_) { /* noop */ } }

    const { buf } = buildSegmentBuffer(a, b);
    const verify = verifyAuditionSegment(a, b);
    updateIdentityBadge(verify);

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const loop = $('chk-loop').checked;
    src.loop = loop;
    if (loop) { src.loopStart = 0; src.loopEnd = buf.duration; }

    const au = App.audio;
    au.source = src; au.playing = true; au.stopFlag = false; au.a = a; au.b = b;
    const t0 = ctx.currentTime;
    updateTransportButtons();

    src.onended = () => {
      if (au.source !== src) return;
      au.source = null; au.playing = false;
      cancelAnimationFrame(au.raf);
      updateTransportButtons();
      if (!au.stopFlag) setFrame(Math.max(a, b - 1));
    };
    src.start();

    const tick = () => {
      if (!au.playing || au.source !== src) return;
      const elapsed = ctx.currentTime - t0;
      let pos;
      if (loop) pos = a + (elapsed % buf.duration) * E.SAMPLE_RATE;
      else pos = a + elapsed * E.SAMPLE_RATE;
      const f = clampInt(Math.floor(pos), a, b - 1);
      if (f !== App.frame) setFrame(f);
      au.raf = requestAnimationFrame(tick);
    };
    au.raf = requestAnimationFrame(tick);
  }

  function exportWAV() {
    if (!App.model) { toast('尚未载入数据', true); return null; }
    const bytes = E.encodeWAV(App.model.pcm);
    const blob = new Blob([bytes], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const base = (App.dataName || 'wheel-contacts').replace(/\.json$/i, '');
    const a = document.createElement('a');
    a.href = url;
    a.download = `${base}-${App.model.N}frames-48k-pcm16.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast(`已导出完整 WAV：${App.model.N.toLocaleString()} 帧 / ${(App.model.N / E.SAMPLE_RATE).toFixed(2)}s / ${(bytes.length / 1048576).toFixed(2)} MB`);
    return bytes;
  }

  /* ------------------------------ navigation ------------------------------ */

  function jumpEvent(delta) {
    const ef = App.model.eventFrames;
    const i = bisectRight(ef, App.frame);
    let target;
    if (delta > 0) target = ef[i] !== undefined ? ef[i] : ef[ef.length - 1];
    else target = ef[i - 1] !== undefined ? ef[i - 1] : ef[0];
    if (target !== undefined) setFrame(target);
  }
  function jumpStrike(delta) {
    const sf = App.model.strikes.map((s) => s.frame);
    const i = bisectRight(sf, App.frame);
    let target;
    if (delta > 0) target = sf[i] !== undefined ? sf[i] : sf[sf.length - 1];
    else target = sf[i - 1] !== undefined ? sf[i - 1] : sf[0];
    if (target !== undefined) setFrame(target);
  }

  function frameFromPointer(e) {
    const cv = $('timeline-canvas');
    const rect = cv.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    return clampInt(Math.floor((x / rect.width) * App.model.N), 0, App.model.N - 1);
  }

  /* ------------------------------ theme ------------------------------ */

  function effectiveDark() {
    const d = document.documentElement.dataset.theme;
    if (d === 'dark') return true;
    if (d === 'light') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function updateThemeIcon() {
    $('icon-moon').style.display = effectiveDark() ? 'none' : 'block';
    $('icon-sun').style.display = effectiveDark() ? 'block' : 'none';
  }
  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('tw-contact-reel-theme'); } catch (_) { /* storage blocked */ }
    if (saved === 'dark' || saved === 'light') document.documentElement.dataset.theme = saved;
    updateThemeIcon();
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (!document.documentElement.dataset.theme) { refreshColors(); updateThemeIcon(); scheduleRender(); }
    });
  }

  /* ------------------------------ wiring ------------------------------ */

  function wire() {
    $('btn-import').addEventListener('click', () => $('file-input').click());
    $('file-input').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importFile(file);
    });
    $('btn-load-sample').addEventListener('click', bootSample);
    $('btn-export').addEventListener('click', exportWAV);
    $('btn-theme').addEventListener('click', () => {
      const next = effectiveDark() ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('tw-contact-reel-theme', next); } catch (_) { /* noop */ }
      updateThemeIcon();
      refreshColors();
      scheduleRender();
    });

    $('frame-range').addEventListener('input', (e) => setFrame(Number(e.target.value)));
    $('frame-num').addEventListener('change', (e) => setFrame(Number(e.target.value)));
    $('frame-num').addEventListener('keydown', (e) => { if (e.key === 'Enter') { setFrame(Number(e.target.value)); e.target.blur(); } });
    $('btn-frame-prev').addEventListener('click', () => stepFrame(-1));
    $('btn-frame-next').addEventListener('click', () => stepFrame(1));
    $('btn-prev-event').addEventListener('click', () => jumpEvent(-1));
    $('btn-next-event').addEventListener('click', () => jumpEvent(1));
    $('btn-prev-strike').addEventListener('click', () => jumpStrike(-1));
    $('btn-next-strike').addEventListener('click', () => jumpStrike(1));

    $('range-start').addEventListener('change', () => {
      let a = clampInt($('range-start').value, 0, App.model.N);
      if (a >= App.range.end) App.range.end = Math.min(App.model.N, a + 1);
      App.range.start = a;
      syncRangeInputs(); updateIdentityBadge(null); scheduleRender();
    });
    $('range-end').addEventListener('change', () => {
      let b = clampInt($('range-end').value, 1, App.model.N);
      if (b <= App.range.start) App.range.start = Math.max(0, b - 1);
      App.range.end = b;
      syncRangeInputs(); updateIdentityBadge(null); scheduleRender();
    });
    $('btn-range-set-start').addEventListener('click', () => {
      App.range.start = App.frame;
      if (App.range.end <= App.frame) App.range.end = Math.min(App.model.N, App.frame + 1);
      syncRangeInputs(); updateIdentityBadge(null); scheduleRender();
    });
    $('btn-range-set-end').addEventListener('click', () => {
      App.range.end = App.frame;
      if (App.range.start >= App.frame) App.range.start = Math.max(0, App.frame - 1);
      syncRangeInputs(); updateIdentityBadge(null); scheduleRender();
    });
    $('btn-play-range').addEventListener('click', () => startPlayback(false));
    $('btn-play-all').addEventListener('click', () => startPlayback(true));
    $('btn-stop').addEventListener('click', stopAudition);

    $('tool-seek').addEventListener('click', () => setTool('seek'));
    $('tool-range').addEventListener('click', () => setTool('range'));

    /* timeline pointer */
    const cv = $('timeline-canvas');
    cv.addEventListener('pointerdown', (e) => {
      if (!App.model) return;
      cv.setPointerCapture(e.pointerId);
      const f = frameFromPointer(e);
      App.drag = { mode: App.tool === 'range' || e.shiftKey ? 'range' : 'seek', anchor: f };
      if (App.drag.mode === 'seek') setFrame(f);
      else { App.range.start = f; App.range.end = Math.min(App.model.N, f + 1); syncRangeInputs(); updateIdentityBadge(null); scheduleRender(); }
    });
    cv.addEventListener('pointermove', (e) => {
      if (!App.drag) return;
      const f = frameFromPointer(e);
      if (App.drag.mode === 'seek') setFrame(f);
      else {
        const a = Math.max(0, Math.min(App.drag.anchor, f));
        const b = Math.min(App.model.N, Math.max(App.drag.anchor, f) + 1);
        App.range.start = a; App.range.end = b;
        syncRangeInputs(); updateIdentityBadge(null); scheduleRender();
      }
    });
    const endDrag = () => { App.drag = null; };
    cv.addEventListener('pointerup', endDrag);
    cv.addEventListener('pointercancel', endDrag);

    /* ledger tabs + filter + virtual scroll + row clicks */
    document.querySelectorAll('.tab[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        App.ledger.tab = btn.dataset.tab;
        document.querySelectorAll('.tab[data-tab]').forEach((b) => b.classList.toggle('is-active', b === btn));
        buildLedger();
      });
    });
    $('ledger-key-filter').addEventListener('change', () => buildLedger());
    const scroll = $('ledger-scroll');
    let ledgerRaf = 0;
    scroll.addEventListener('scroll', () => {
      if (ledgerRaf) return;
      ledgerRaf = requestAnimationFrame(() => { ledgerRaf = 0; drawLedgerSlice(); });
    });
    $('ledger-rows').addEventListener('click', (e) => {
      const row = e.target.closest('.ledger-row');
      if (!row || !App.model) return;
      setFrame(Number(row.dataset.jump));
    });

    /* keyboard transport */
    window.addEventListener('keydown', (e) => {
      const t = e.target;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      if (typing || !App.model) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepFrame(e.shiftKey ? -100 : -1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stepFrame(e.shiftKey ? 100 : 1); }
      else if (e.key === 'Home') { e.preventDefault(); setFrame(0); }
      else if (e.key === 'End') { e.preventDefault(); setFrame(App.model.N - 1); }
      else if (e.key === ' ') { e.preventDefault(); if (App.audio.playing) stopAudition(); else startPlayback(false); }
    });

    /* drag & drop JSON */
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); dragDepth += 1; $('drag-overlay').hidden = false;
    });
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $('drag-overlay').hidden = true;
    });
    window.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); dragDepth = 0; $('drag-overlay').hidden = true;
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) await importFile(file);
    });

    /* responsive canvas rebuild */
    let resizeTimer = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (App.model) { buildPeaks(); scheduleRender(); } }, 120);
    });
    ro.observe($('timeline-canvas'));
    window.addEventListener('resize', () => scheduleRender());
  }

  function setTool(tool) {
    App.tool = tool;
    $('tool-seek').classList.toggle('is-active', tool === 'seek');
    $('tool-range').classList.toggle('is-active', tool === 'range');
    $('timeline-canvas').style.cursor = tool === 'range' ? 'crosshair' : 'crosshair';
  }

  async function bootSample() {
    try {
      const res = await fetch('samples/wheel-contacts.json', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const summary = await loadObject(data, 'samples/wheel-contacts.json');
      const warn = loadWarning(summary);
      toast('已重新载入内置样例 wheel-contacts.json' + (warn ? `；${warn}` : ''), !!warn);
    } catch (err) {
      console.warn('[TonewheelReel] fetch sample failed:', err);
      if (window.TW_EMBEDDED_SAMPLE) {
        await loadObject(window.TW_EMBEDDED_SAMPLE, 'wheel-contacts.json（内置副本）');
        toast('已载入内置样例副本（无法 fetch samples/，可能是 file:// 直接打开）');
      } else {
        toast('样例载入失败：' + (err.message || err) + '；请用“导入 JSON”选择文件', true);
      }
    }
  }

  /* ------------------------------ public API ------------------------------ */

  window.TonewheelReel = {
    engine: E,
    version: '1.0.0',
    ready: App.readyPromise,
    get loaded() { return App.loaded; },
    loadObject: (data, name) => loadObject(data, name || 'imported.json'),
    loadJSONText: (text, name) => loadObject(JSON.parse(text), name || 'imported.json'),
    loadFile: importFile,
    loadSample: bootSample,
    getModel: () => App.model,
    getFrame: (f) => E.frameState(App.model, f),
    getCurrentFrame: () => App.frame,
    setFrame,
    setRange: (a, b) => {
      if (!App.model) return;
      App.range.start = clampInt(a, 0, App.model.N);
      App.range.end = clampInt(b, App.range.start + 1, App.model.N);
      syncRangeInputs(); updateIdentityBadge(null); scheduleRender();
      return { ...App.range };
    },
    getRange: () => ({ ...App.range }),
    getPCM: () => App.model.pcm,
    getSegmentPCM: (a, b) => {
      const m = App.model;
      a = clampInt(a, 0, m.N); b = clampInt(b, a, m.N);
      return m.pcm.slice(a, b);
    },
    segmentChecksum: (a, b) => {
      const m = App.model;
      a = clampInt(a, 0, m.N); b = clampInt(b, a, m.N);
      return E.pcmChecksum(m.pcm.subarray(a, b));
    },
    getWAVBytes: () => E.encodeWAV(App.model.pcm),
    exportWAV,
    buildSegmentBuffer,
    verifyAuditionSegment,
    playRange: async (a, b) => {
      if (a !== undefined && b !== undefined) { App.range.start = clampInt(a, 0, App.model.N); App.range.end = clampInt(b, App.range.start + 1, App.model.N); syncRangeInputs(); }
      await startPlayback(false);
      return { stop: stopAudition };
    },
    stopAudition,
    isPlaying: () => App.audio.playing,
  };

  /* ------------------------------ boot ------------------------------ */

  wire();
  initTheme();
  refreshColors();
  bootSample();
})();
