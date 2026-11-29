/* app.js — UI orchestration on top of window.Engine */
(function () {
  'use strict';
  const E = window.Engine;
  const PLATES = ['C', 'M', 'Y', 'K'];
  const INK = { C: '#00a6e0', M: '#e2078b', Y: '#f5d400', K: '#22262a' };
  const INK_NAME = { C: '青 C', M: '品 M', Y: '黄 Y', K: '黑 K' };
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  const state = {
    parsed: null,          // Engine.parseInput result
    cache: {},             // window table cache (per window index + rebuild)
    result: null,          // Engine.solve result
    shifts: null,          // current applied shifts (result.best at solve time)
    locks: {},             // plate -> {dx,dy}
    limit: 8,
    show: { C: true, M: true, Y: true, K: true },
    showWin: true,
    focusWin: null,
    sortByLoss: false,
    details: [],
    busy: false,
  };

  // ── utilities ──────────────────────────────────────────────────────────────
  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }
  function fmt(n) { return Number.isInteger(n) ? String(n) : String(n); }
  const signed = (v) => (v > 0 ? '+' + v : String(v));
  function debounce(fn, ms) {
    let h = null;
    return function () {
      const args = arguments, ctx = this;
      clearTimeout(h);
      h = setTimeout(() => fn.apply(ctx, args), ms);
    };
  }

  // ── data loading ───────────────────────────────────────────────────────────
  function loadFromJson(json, opts) {
    opts = opts || {};
    let raw;
    try { raw = typeof json === 'string' ? JSON.parse(json) : json; }
    catch (e) { throw new Error('JSON 解析失败：' + e.message); }
    const parsed = E.parseInput(raw);
    if (parsed.windows.length > 24) toast('对照窗超过 24 个，仅取前 24 个');
    let totalArea = 0;
    for (const w of parsed.windows) totalArea += (w.rect[2] - w.rect[0]) * (w.rect[3] - w.rect[1]);
    if (totalArea > 147456) toast('窗口总面积超过 147456，仍按全部窗计算');
    if (parsed.W > 384 || parsed.H > 384) toast('图像超过 384×384，仍按原尺寸计算');

    state.parsed = parsed;
    state.cache = {};
    state.locks = Object.assign({}, parsed.locks);
    state.limit = parsed.limit;
    state.show = { C: true, M: true, Y: true, K: true };
    state.focusWin = null;
    state.sortByLoss = false;

    $('#limit').value = state.limit;
    $('#limitOut').value = state.limit;
    buildPlateRoster();
    if (!opts.keepQuiet) toast('已载入 ' + parsed.W + '×' + parsed.H + ' · ' + parsed.windows.length + ' 窗');
    scheduleSolve(true);
  }

  function sampleJson() {
    const el = $('#sampleData');
    return el ? el.textContent : '{}';
  }

  // ── solving ────────────────────────────────────────────────────────────────
  let solveToken = 0;
  let solvePending = false;
  function scheduleSolve() {
    // Coalesce rapid changes: if a solve is running, remember to run once more.
    if (state.busy) { solvePending = true; return; }
    state.busy = true;
    const badge = $('#solveState');
    badge.hidden = false;
    const my = ++solveToken;
    // Double rAF yields two frames so the "计算中" badge definitely paints before
    // the synchronous solve blocks the main thread.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (my !== solveToken) { state.busy = false; return; }
      performSolve();
      state.busy = false;
      badge.hidden = true;
      if (solvePending) { solvePending = false; scheduleSolve(); }
    }));
  }

  function performSolve() {
    const p = state.parsed;
    if (!p) return;
    p.locks = state.locks;
    p.limit = state.limit;
    // drop cache entries whose window shape/enabled changed? cache is table-invariant, safe.
    const t0 = performance.now();
    const res = E.solve(p, { cache: state.cache });
    const elapsed = performance.now() - t0;
    state.result = res;
    state.shifts = res.best;
    state.details = E.windowDetails(p, res.best, state.cache);
    renderAll(elapsed);
  }

  // ── stage rendering ────────────────────────────────────────────────────────
  const _off = document.createElement('canvas'); // native-resolution composite
  function renderStage() {
    const p = state.parsed;
    const cv = $('#stage');
    if (!p) return;
    _off.width = p.W; _off.height = p.H;
    const octx = _off.getContext('2d');
    const img = octx.createImageData(p.W, p.H);
    const d = img.data;
    const shifts = state.shifts || { C: { dx: 0, dy: 0 }, M: { dx: 0, dy: 0 }, Y: { dx: 0, dy: 0 }, K: { dx: 0, dy: 0 } };
    for (let i = 0; i < d.length; i += 4) { d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; d[i + 3] = 255; }
    const inks = {};
    for (const k of PLATES) {
      const hex = INK[k];
      inks[k] = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
    }
    const W = p.W, H = p.H;
    for (const k of PLATES) {
      if (!state.show[k]) continue;
      const pl = p.planes[k], data = pl.data, { dx, dy } = shifts[k], c = inks[k];
      for (let Y = 0; Y < H; Y++) {
        const sy = Y - dy;
        if (sy < 0 || sy >= H) continue;
        const sRow = sy * W, oRow = Y * W;
        for (let X = 0; X < W; X++) {
          const sx = X - dx;
          if (sx < 0 || sx >= W) continue;
          if (data[sRow + sx]) {
            const o = (oRow + X) * 4;
            d[o] = Math.round(d[o] * c[0] / 255);
            d[o + 1] = Math.round(d[o + 1] * c[1] / 255);
            d[o + 2] = Math.round(d[o + 2] * c[2] / 255);
          }
        }
      }
    }
    octx.putImageData(img, 0, 0);

    // scale into the visible canvas at device resolution, then draw crisp overlays
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const baseScale = computeScale(460, null);
    const dispW = Math.max(1, Math.round(p.W * baseScale));
    const dispH = Math.max(1, Math.round(p.H * baseScale));
    cv.style.width = dispW + 'px';
    cv.style.height = dispH + 'px';
    cv.width = Math.round(dispW * dpr);
    cv.height = Math.round(dispH * dpr);
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(_off, 0, 0, cv.width, cv.height);
    drawWindowOverlay(ctx, p, shifts, dispW / p.W, dpr);
    $('#stageDims').textContent = p.W + ' × ' + p.H + ' px';
  }

  // Deterministic stage scale from the available width and a fixed height budget
  // (never reads the canvas-driven wrap height, so it cannot feed back on itself).
  function computeScale(maxH, maxW) {
    const p = state.parsed; const wrap = $('#stageWrap');
    if (!p || !wrap) return 1;
    const cs = getComputedStyle(wrap);
    let availW = Math.max(120, wrap.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
    if (maxW) availW = Math.min(availW, maxW);
    const availH = Math.max(160, Math.min(window.innerHeight * 0.52, maxH || 460));
    let scale = Math.min(availW / p.W, availH / p.H);
    if (scale >= 1) scale = Math.floor(scale); // integer factor keeps binary marks crisp
    return Math.max(scale, 0.02);
  }

  function fitStage() {
    if (!state.parsed) return;
    renderStage();
  }
  // Re-fit the proof when its own width changes (container resize, not window only).
  let _stageW = 0;
  function watchStageWidth() {
    const wrap = $('#stageWrap');
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const w = wrap.clientWidth;
      if (Math.abs(w - _stageW) < 2) return;
      _stageW = w;
      if (state.parsed) renderStage();
    });
    ro.observe(wrap);
  }

  function drawWindowOverlay(ctx, p, shifts, scale, dpr) {
    if (!state.showWin && state.focusWin == null) return;
    const details = state.details || [];
    const S = scale * dpr; // native px -> device px
    const lw = Math.max(1, dpr); // ~1 css px
    ctx.save();
    details.forEach((det) => {
      const [x0, y0, x1, y1] = det.rect;
      const rx = x0 * S, ry = y0 * S, rw = (x1 - x0) * S, rh = (y1 - y0) * S;
      if (state.focusWin === det.i) {
        ctx.lineWidth = lw * 3;
        ctx.strokeStyle = 'rgba(255,255,255,.92)';
        ctx.setLineDash([]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.lineWidth = lw;
        ctx.strokeStyle = det.active ? '#0d1418' : '#7c7c7c';
        ctx.strokeRect(rx, ry, rw, rh);
        // corner ticks reach a fixed device length
        const c = Math.min(rw / 3, rh / 3, 10 * dpr);
        ctx.beginPath();
        for (const [cx, cy, sx, sy] of [[rx, ry, 1, 1], [rx + rw, ry, -1, 1], [rx, ry + rh, 1, -1], [rx + rw, ry + rh, -1, -1]]) {
          ctx.moveTo(cx, cy); ctx.lineTo(cx + sx * c, cy);
          ctx.moveTo(cx, cy); ctx.lineTo(cx, cy + sy * c);
        }
        ctx.lineWidth = lw * 1.5;
        ctx.stroke();
      } else if (state.showWin && det.enabled) {
        ctx.lineWidth = lw;
        ctx.strokeStyle = 'rgba(20,48,74,.5)';
        ctx.setLineDash([]);
        // inset half a line so adjacent full-canvas rects don't clip the same edge
        ctx.strokeRect(rx + lw / 2, ry + lw / 2, rw - lw, rh - lw);
      }
    });
    ctx.restore();
  }

  // ── score panel ────────────────────────────────────────────────────────────
  function renderScore(elapsed) {
    const r = state.result;
    if (!r) return;
    $('#lossBest').innerHTML = fmt(r.loss) + '<span class="u">损失</span>';
    $('#marginVal').textContent = r.margin === null ? '—' : fmt(r.margin);
    $('#secondVal').textContent = r.second === null ? '—' : fmt(r.second);
    const judge = $('#judgeRow');
    judge.innerHTML = '';
    if (r.margin === null) {
      judge.innerHTML = '<span class="pill">仅一个可行位移组</span>';
    } else if (r.margin === 0) {
      judge.innerHTML = '<span class="pill warn">最优并列 ' + r.tiedAtBest + ' 组 · 分差 0</span>';
    } else if (r.margin <= 2) {
      judge.innerHTML = '<span class="pill warn">近乎并列 · 差 ' + fmt(r.margin) + '</span>';
    } else {
      judge.innerHTML = '<span class="pill good">唯一最优 · 领先 ' + fmt(r.margin) + '</span>';
    }
    const meta = [];
    meta.push('可行组 ' + r.groups.toLocaleString('en-US'));
    meta.push('求解 ' + Math.max(1, Math.round(elapsed)) + ' ms');
    meta.push('范围 ±' + state.limit);
    $('#scoreMeta').textContent = meta.join('   ·   ');
  }

  // ── plate roster ───────────────────────────────────────────────────────────
  function buildPlateRoster() {
    const host = $('#plateRows');
    host.innerHTML = '';
    for (const k of PLATES) {
      const row = document.createElement('div');
      row.className = 'prow';
      row.dataset.plate = k;
      const locked = !!state.locks[k] || k === 'C';
      const s = (state.shifts && state.shifts[k]) || { dx: 0, dy: 0 };
      row.innerHTML =
        '<span class="platetag" style="background:' + INK[k] + '; color:' + textOn(INK[k]) + '">' + k + '</span>' +
        '<div class="shiftctl">' +
          '<span class="stepper' + (locked ? ' locked' : '') + '">' +
            '<span class="ax">dx</span>' +
            '<input type="number" min="-64" max="64" step="1" value="' + s.dx + '" data-axis="dx" ' + (locked ? 'disabled' : '') + ' aria-label="' + k + ' x 位移">' +
          '</span>' +
          '<span class="stepper' + (locked ? ' locked' : '') + '">' +
            '<span class="ax">dy</span>' +
            '<input type="number" min="-64" max="64" step="1" value="' + s.dy + '" data-axis="dy" ' + (locked ? 'disabled' : '') + ' aria-label="' + k + ' y 位移">' +
          '</span>' +
          (k === 'C' ? '<span class="calias">固定</span>' : '') +
        '</div>' +
        '<div class="lockwrap">' +
          '<input type="checkbox" id="lock_' + k + '" ' + (locked ? 'checked' : '') + (k === 'C' ? ' disabled' : '') + '>' +
          '<label for="lock_' + k + '">锁</label>' +
        '</div>';
      host.appendChild(row);
      // wire
      if (k !== 'C') {
        $('input[type=checkbox]', row).addEventListener('change', (e) => onToggleLock(k, e.target));
        $$('input[type=number]', row).forEach((inp) => {
          inp.addEventListener('change', () => onShiftInput(k, inp));
        });
      }
    }
  }
  function textOn(hex) {
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.6 ? '#20180a' : '#fff';
  }

  function onToggleLock(k, cb) {
    if (cb.checked) {
      // lock to current solved shift (or current field value)
      const row = $('.prow[data-plate="' + k + '"]');
      const dxv = parseInt($('input[data-axis=dx]', row).value, 10) || 0;
      const dyv = parseInt($('input[data-axis=dy]', row).value, 10) || 0;
      state.locks[k] = { dx: clampShift(dxv), dy: clampShift(dyv) };
    } else {
      delete state.locks[k];
    }
    buildPlateRoster();
    scheduleSolve();
  }
  function clampShift(v) { return Math.max(-state.limit, Math.min(state.limit, v | 0)); }

  function onShiftInput(k, inp) {
    const row = $('.prow[data-plate="' + k + '"]');
    let v = clampShift(parseInt(inp.value, 10) || 0);
    inp.value = v;
    // typing an exact value implicitly locks the plate
    const dxv = parseInt($('input[data-axis=dx]', row).value, 10) || 0;
    const dyv = parseInt($('input[data-axis=dy]', row).value, 10) || 0;
    state.locks[k] = { dx: dxv, dy: dyv };
    const cbnb = $('input[type=checkbox]', row);
    if (!cbnb.checked) cbnb.checked = true;
    $$('.stepper', row).forEach((s) => s.classList.add('locked'));
    $$('input[type=number]', row).forEach((n) => (n.disabled = true));
    scheduleSolve();
  }

  // ── window ledger ──────────────────────────────────────────────────────────
  function renderWindows() {
    const body = $('#winBody');
    const dets = (state.details || []).slice();
    const order = state.sortByLoss
      ? dets.slice().sort((a, b) => b.weighted - a.weighted || a.i - b.i)
      : dets.slice().sort((a, b) => a.i - b.i);
    const maxW = Math.max(1, ...dets.map((d) => d.weighted));
    body.innerHTML = '';
    for (const det of order) {
      const tr = document.createElement('tr');
      tr.dataset.win = det.i;
      if (!det.enabled) tr.classList.add('is-off');
      if (state.focusWin === det.i) tr.classList.add('is-focus');
      const [x0, y0, x1, y1] = det.rect;
      const size = (x1 - x0) + '×' + (y1 - y0);
      const pct = Math.round((det.weighted / maxW) * 100);
      tr.innerHTML =
        '<td class="c-chk" data-label="启用"><input type="checkbox" ' + (det.enabled ? 'checked' : '') + ' aria-label="启用窗 ' + (det.i + 1) + '"></td>' +
        '<td class="num c-idx" data-label="窗">' + (det.i + 1) + '</td>' +
        '<td data-label="版对">' + pairTag(det.pair) + '</td>' +
        '<td class="num c-pos" data-label="位置·尺寸" title="' + det.label + '">(' + x0 + ',' + y0 + ') ' + size + '</td>' +
        '<td class="r num" data-label="上限">' + fmt(det.cap) + '</td>' +
        '<td class="r num" data-label="权">' + fmt(det.weight) + '</td>' +
        '<td class="r num" data-label="原始">' + (det.enabled ? fmt(det.raw) : '—') + '</td>' +
        '<td class="r num" data-label="截后">' + (det.enabled ? fmt(det.capped) : '—') + '</td>' +
        '<td class="r" data-label="加权"><span class="loss-cell"><span class="num">' + (det.enabled ? fmt(det.weighted) : '—') + '</span>' +
          '<span class="loss-bar' + (pct >= 70 ? ' hot' : '') + '" title="相对最大窗"><i style="width:' + (det.enabled ? pct : 0) + '%"></i></span></span></td>' +
        '<td data-label="越界">' + (det.oob && det.enabled ? '<span class="oob-tag">越界</span>' : '<span class="oob-none">—</span>') + '</td>';
      body.appendChild(tr);
      $('input[type=checkbox]', tr).addEventListener('change', (e) => {
        e.stopPropagation();
        onToggleWindow(det.i, e.target.checked);
      });
      tr.addEventListener('click', (e) => {
        if (e.target.tagName === 'INPUT') return;
        state.focusWin = state.focusWin === det.i ? null : det.i;
        renderStage(); renderWindows();
      });
    }
    $('#winCount').textContent = dets.length;
    let area = 0, enabled = 0;
    for (const d of dets) { area += (d.rect[2] - d.rect[0]) * (d.rect[3] - d.rect[1]); if (d.enabled) enabled++; }
    $('#areaHint').textContent = '面积 ' + area.toLocaleString('en-US') + '/147456 · 启用 ' + enabled;
  }

  function pairTag(pair) {
    const [a, b] = pair;
    return '<span class="pairtag">' +
      '<i class="sw-dot" style="background:' + INK[a] + '"></i><b>' + a + '</b>' +
      '<span style="color:var(--faint)">/</span>' +
      '<i class="sw-dot" style="background:' + INK[b] + '"></i><b>' + b + '</b></span>';
  }

  function onToggleWindow(i, on) {
    const w = state.parsed.windows[i];
    if (!w) return;
    w.enabled = on;
    scheduleSolve();
  }

  // ── plate toggles + legend + stage ─────────────────────────────────────────
  function buildPlateToggles() {
    const host = $('#plateToggles');
    host.innerHTML = '';
    for (const k of PLATES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-btn';
      b.setAttribute('aria-pressed', String(state.show[k]));
      b.innerHTML = '<span class="sw" style="background:' + INK[k] + '"></span>' + k;
      b.addEventListener('click', () => {
        state.show[k] = !state.show[k];
        b.setAttribute('aria-pressed', String(state.show[k]));
        renderStage();
        renderLegend();
      });
      host.appendChild(b);
    }
    renderLegend();
  }
  function renderLegend() {
    const host = $('#legend');
    host.innerHTML = PLATES.map((k) =>
      '<span><i style="background:' + INK[k] + '"></i>' + INK_NAME[k] + '</span>').join('');
  }

  // ── export ─────────────────────────────────────────────────────────────────
  function shiftsObject() {
    const o = {};
    for (const k of PLATES) o[k] = { dx: (state.shifts[k] || { dx: 0 }).dx, dy: (state.shifts[k] || { dy: 0 }).dy };
    return {
      best: o,
      loss: state.result.loss,
      second: state.result.second,
      margin: state.result.margin,
      tiedAtBest: state.result.tiedAtBest,
      limit: state.limit,
      locks: state.locks,
      units: 'px, shift adds coordinates to original pixels in the preview',
    };
  }
  function renderExport() {
    $('#shiftsPreview').textContent = PLATES.map((k) =>
      k + '  ' + (state.shifts[k].dx >= 0 ? ' ' : '') + state.shifts[k].dx + ', ' +
      (state.shifts[k].dy >= 0 ? ' ' : '') + state.shifts[k].dy).join('\n');
    const host = $('#p4Grid');
    host.innerHTML = '';
    for (const k of PLATES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'p4-btn';
      const s = state.shifts[k];
      b.innerHTML = '<span class="sw" style="background:' + INK[k] + '"></span>' + k +
        '<span class="d">' + signed(s.dx) + ' ' + signed(s.dy) + '</span>';
      b.title = '查看并导出 ' + k + ' 版 P4（' + state.parsed.W + '×' + state.parsed.H + '，位移 ' + signed(s.dx) + ',' + signed(s.dy) + '）';
      b.addEventListener('click', () => openP4Dialog(k));
      host.appendChild(b);
    }
  }

  function downloadBlob(filename, bytes, mime) {
    try {
      const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 0);
      toast('已导出 ' + filename);
    } catch (e) {
      toast('导出失败：' + e.message);
    }
  }
  function downloadP4(k) {
    const s = state.shifts[k];
    const bytes = E.exportP4(state.parsed.planes[k], s.dx, s.dy);
    downloadBlob('plate_' + k + '_' + signed(s.dx) + '_' + signed(s.dy) + '.p4', bytes, 'image/x-portable-bitmap');
  }
  function downloadShifts() {
    const txt = JSON.stringify(shiftsObject(), null, 2);
    downloadBlob('plate-shifts.json', new TextEncoder().encode(txt), 'application/json');
  }

  // ── export dialog (survives download-blocking previews via copy) ───────────
  let _expBytes = null, _expName = 'plate.p4', _expPlate = 'C', _expAll = false;
  function openP4Dialog(k, all) {
    _expAll = !!all;
    buildExpTabs(k);
    showExpPlate(k);
    const dlg = $('#expDlg');
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }
  function buildExpTabs(active) {
    const host = $('#expTabs');
    host.innerHTML = '';
    if (!_expAll) { return; }
    for (const k of PLATES) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'exp-tab';
      b.innerHTML = '<i class="sw" style="background:' + INK[k] + '"></i>' + k;
      b.setAttribute('aria-pressed', String(k === active));
      b.addEventListener('click', () => { $$('.exp-tab', host).forEach(x => x.setAttribute('aria-pressed','false')); b.setAttribute('aria-pressed','true'); showExpPlate(k); });
      host.appendChild(b);
    }
  }
  function showExpPlate(k) {
    _expPlate = k;
    const p = state.parsed, s = state.shifts[k];
    const bytes = E.exportP4(p.planes[k], s.dx, s.dy);
    _expBytes = bytes;
    _expName = 'plate_' + k + '_' + signed(s.dx) + '_' + signed(s.dy) + '.p4';
    const tag = $('#expTag');
    tag.textContent = k; tag.style.background = INK[k]; tag.style.color = textOn(INK[k]);
    $('#expTitle').textContent = k + ' 版 P4';
    $('#expSub').textContent = p.W + '×' + p.H + ' · 位移 (' + signed(s.dx) + ', ' + signed(s.dy) + ') · ' +
      ((p.W + 7) >> 3) * p.H + ' 字节 + 头';
    $('#expB64').value = bytesToB64(bytes);
    drawP4Preview(k);
  }
  function drawP4Preview(k) {
    const p = state.parsed, pl = p.planes[k];
    const cv = $('#expCanvas');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = computeScale(340, 520);
    const w = Math.round(p.W * scale), h = Math.round(p.H * scale);
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    cv.width = w * dpr; cv.height = h * dpr;
    const ctx = cv.getContext('2d');
    const off = document.createElement('canvas');
    off.width = p.W; off.height = p.H;
    const octx = off.getContext('2d');
    const img = octx.createImageData(p.W, p.H), d = img.data;
    const c = INK[k], rgb = [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
    for (let i = 0; i < d.length; i += 4) {
      const ink = pl.data[i >> 2];
      if (ink) { d[i] = rgb[0]; d[i + 1] = rgb[1]; d[i + 2] = rgb[2]; }
      else { d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; }
      d[i + 3] = 255;
    }
    octx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, cv.width, cv.height);
  }
  function bytesToB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  async function copyText(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg); return true; }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.top = '-1000px';
      document.body.appendChild(ta); ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
      toast(ok ? okMsg : '复制被拦截，请手动全选复制');
      return ok;
    }
  }

  async function copyShifts() {
    const txt = JSON.stringify(shiftsObject().best);
    await copyText(txt, '已复制版位移');
  }

  // ── render orchestration ───────────────────────────────────────────────────
  function renderAll(elapsed) {
   // keep roster field values in sync with solved shifts (unless locked)
    syncRosterValues();
    renderStage();
    renderScore(elapsed);
    renderWindows();
    renderExport();
    $('#inputSpec').textContent =
      state.parsed.W + '×' + state.parsed.H + ' · ' + state.parsed.windows.length + ' 窗 · ±' + state.limit;
  }
  function syncRosterValues() {
    for (const k of PLATES) {
      const row = $('.prow[data-plate="' + k + '"]');
      if (!row) continue;
      const s = state.shifts[k];
      if (state.locks[k] || k === 'C') continue; // locked/cyan keep their own values
      const dxin = $('input[data-axis=dx]', row), dyin = $('input[data-axis=dy]', row);
      if (dxin) dxin.value = s.dx;
      if (dyin) dyin.value = s.dy;
    }
  }

  // ── wiring ─────────────────────────────────────────────────────────────────
  function init() {
    buildPlateToggles();

    $('#btnSample').addEventListener('click', () => {
      try { loadFromJson(sampleJson()); }
      catch (e) { toast(e.message); }
    });
    $('#fileInput').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => { try { loadFromJson(String(rd.result)); } catch (err) { toast(err.message); } };
      rd.onerror = () => toast('读取文件失败');
      rd.readAsText(f);
      e.target.value = '';
    });
    // keyboard opens file picker for the styled label
    const fl = $('#fileInput').previousElementSibling;
    if (fl && fl.tagName === 'LABEL') {
      fl.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#fileInput').click(); } });
    }

    const dlg = $('#pasteDlg');
    $('#btnPaste').addEventListener('click', () => {
      $('#pasteErr').hidden = true;
      $('#pasteText').value = '';
      if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
      setTimeout(() => $('#pasteText').focus(), 30);
    });
    dlg.addEventListener('close', () => {
      if (dlg.returnValue === 'load') {
        try {
          loadFromJson($('#pasteText').value);
        } catch (e) {
          $('#pasteErr').textContent = e.message;
          $('#pasteErr').hidden = false;
          // reopen for correction
          if (typeof dlg.showModal === 'function') { dlg.returnValue = ''; dlg.showModal(); }
        }
      }
    });

    $('#showWin').addEventListener('change', (e) => {
      state.showWin = e.target.checked;
      renderStage();
    });
    $('#btnSort').addEventListener('click', () => {
      state.sortByLoss = !state.sortByLoss;
      $('#btnSort').textContent = state.sortByLoss ? '按序号排序' : '按损失排序';
      renderWindows();
    });
    $('#btnReset').addEventListener('click', () => {
      state.locks = {};
      buildPlateRoster();
      scheduleSolve();
    });
    const limitEl = $('#limit');
    limitEl.addEventListener('input', () => {
      state.limit = parseInt(limitEl.value, 10);
      $('#limitOut').value = state.limit;
      // clamp existing locks
      for (const k of Object.keys(state.locks)) {
        state.locks[k] = { dx: clampShift(state.locks[k].dx), dy: clampShift(state.locks[k].dy) };
      }
      buildPlateRoster();
      scheduleSolveDebounced();
    });
    const scheduleSolveDebounced = debounce(() => scheduleSolve(), 140);

    $('#btnShiftJson').addEventListener('click', downloadShifts);
    $('#btnCopyShifts').addEventListener('click', copyShifts);
    // Open all four P4s at once in one dialog with per-plate tabs.
    $('#btnAllP4').addEventListener('click', () => openP4Dialog('C', true));

    // export dialog
    const expDlg = $('#expDlg');
    $('#expClose').addEventListener('click', () => expDlg.close());
    $('#expCopyB64').addEventListener('click', () => { if (_expBytes) copyText($('#expB64').value, '已复制 P4 Base64'); });
    $('#expDownload').addEventListener('click', () => { if (_expBytes) downloadBlob(_expName, _expBytes, 'image/x-portable-bitmap'); });

    // bootstrap with the bundled sample
    try { loadFromJson(sampleJson(), { keepQuiet: true }); }
    catch (e) {
      $('#inputSpec').textContent = '等待导入';
      console.error(e);
    }
    window.addEventListener('resize', debounce(() => { fitStage(); }, 120));
    watchStageWidth();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
