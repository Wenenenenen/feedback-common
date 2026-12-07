/* ---------------- 画布 ---------------- */
function draw() {
  const d = state.doc;
  const cv = $('view');
  const vp = $('viewport');
  if (!d) { if (cv) cv.hidden = true; return; }
  cv.hidden = false;
  const res = state.result;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const availW = Math.max(160, vp.clientWidth - 2);
  const availH = Math.min(Math.max(220, window.innerHeight * 0.62), 640);
  const fit = Math.min(availW / d.width, availH / d.height);
  const baseFit = fit >= 1 ? Math.floor(fit) : fit;
  state.fitScale = baseFit;
  const scale = clamp(baseFit * state.zoomFactor, 0.15, 40);
  state.scale = scale;
  const dw = d.width * scale, dh = d.height * scale;
  cv.style.width = dw + 'px';
  cv.style.height = dh + 'px';
  if (cv.width !== Math.round(dw * dpr) || cv.height !== Math.round(dh * dpr)) {
    cv.width = Math.round(dw * dpr);
    cv.height = Math.round(dh * dpr);
  }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.imageSmoothingEnabled = false;
  const base = baseCanvas(d, res);
  g.clearRect(0, 0, dw, dh);
  g.drawImage(base, 0, 0, dw, dh);
  drawOverlays(g, d, res, scale, dw, dh);
  $('zoomLabel').textContent = scale + '×';
}

function baseCanvas(d, res) {
  const key = [state.ts, state.target, state.mode, state.result ? state.result.solveId : 'none'].join(':');
  if (state.baseCache && state.baseCache.key === key) return state.baseCache.canvas;
  const original = d.frames[state.target].gray;
  const src = res ? res.corrected : original;
  const off = document.createElement('canvas');
  off.width = d.width; off.height = d.height;
  const g = off.getContext('2d');
  const img = g.createImageData(d.width, d.height);
  const data = img.data;
  for (let p = 0, q = 0; p < d.width * d.height; p++, q += 4) {
    let r, gg, b;
    if (state.mode === 'diff') {
      const dv = Math.abs(src[p] - original[p]);
      if (dv === 0) { r = 15; gg = 18; b = 15; }
      else { r = Math.min(255, 30 + dv * 6); gg = Math.min(255, 60 + dv * 2); b = Math.min(255, 60 + dv * 2); }
    } else if (state.mode === 'original') {
      r = gg = b = original[p];
    } else {
      r = gg = b = src[p];
    }
    data[q] = r; data[q + 1] = gg; data[q + 2] = b; data[q + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  state.baseCache = { key, canvas: off };
  return off;
}

function blockColor(bi) {
  const slot = state.blockSlot.get(bi);
  return slot === undefined ? null : slotColor(slot);
}
function blockBenchColor(bi) {
  const slot = state.blockSlot.get(bi);
  return slot === undefined ? null : benchSlotColor(slot);
}

function drawOverlays(g, d, res, scale, dw, dh) {
  if (!res) return;
  const focus = res.results[state.focus];
  // 其他块的细框
  res.results.forEach((b, bi) => {
    if (bi === state.focus) return;
    const col = blockColor(bi) || cssVal('--bench-danger');
    g.strokeStyle = col;
    g.globalAlpha = 0.75;
    g.lineWidth = 1;
    const x = b.bbox.x0 * scale, y = b.bbox.y0 * scale;
    g.strokeRect(x + 0.5, y + 0.5, (b.bbox.x1 - b.bbox.x0 + 1) * scale - 1, (b.bbox.y1 - b.bbox.y0 + 1) * scale - 1);
    g.globalAlpha = 1;
  });
  // 没来源的块：红色斜线
  if (state.showBlocks) {
    g.save();
    g.strokeStyle = cssVal('--bench-danger');
    g.lineWidth = 1;
    for (const b of res.results) {
      if (b.selected !== null) continue;
      for (const [x, y] of b.pts) {
        const sx = x * scale, sy = y * scale;
        g.beginPath();
        g.moveTo(sx + 1.5, sy + scale - 1.5);
        g.lineTo(sx + scale - 1.5, sy + 1.5);
        g.stroke();
      }
    }
    g.restore();
  }
  // 当前块
  if (focus) {
    const col = blockBenchColor(state.focus);
    const x = focus.bbox.x0 * scale, y = focus.bbox.y0 * scale;
    const w = (focus.bbox.x1 - focus.bbox.x0 + 1) * scale;
    const h = (focus.bbox.y1 - focus.bbox.y0 + 1) * scale;
    if (col) {
      g.globalAlpha = 0.32;
      g.fillStyle = col;
      g.fillRect(x, y, w, h);
      g.globalAlpha = 1;
      g.strokeStyle = col;
      g.lineWidth = 2;
      g.strokeRect(x - 1, y - 1, w + 2, h + 2);
    } else {
      g.globalAlpha = 0.16;
      g.fillStyle = cssVal('--bench-danger');
      g.fillRect(x, y, w, h);
      g.globalAlpha = 1;
      g.strokeStyle = cssVal('--bench-danger');
      g.lineWidth = 2;
      g.strokeRect(x - 1, y - 1, w + 2, h + 2);
    }
    if (state.showRing && scale >= 2.5) {
      g.strokeStyle = cssVal('--bench-mute');
      g.lineWidth = 1;
      for (const [rx, ry] of focus.ring) {
        g.strokeRect(rx * scale + 0.5, ry * scale + 0.5, scale - 1, scale - 1);
      }
    }
  }
  if (state.hover) {
    const { x, y } = state.hover;
    g.strokeStyle = cssVal('--bench-accent');
    g.lineWidth = 1.5;
    g.strokeRect(x * scale + 0.75, y * scale + 0.75, scale - 1.5, scale - 1.5);
  }
  // 块号
  res.results.forEach((b, bi) => {
    const x = b.bbox.x0 * scale, y = b.bbox.y0 * scale;
    const label = String(bi + 1);
    const fs = Math.max(10, Math.min(13, Math.round(scale * 0.5)));
    g.font = `600 ${fs}px "IBM Plex Mono", monospace`;
    const tw = g.measureText(label).width;
    if (y - fs - 5 > -2) {
      g.fillStyle = 'rgba(8,10,8,0.85)';
      g.fillRect(x - 1, y - fs - 5, tw + 7, fs + 4);
      g.fillStyle = blockBenchColor(bi) || cssVal('--bench-danger');
      g.fillText(label, x + 2.5, y - 5);
    }
  });
  if (state.hover) {
    const { x, y } = state.hover;
    const lab = `${x},${y}`;
    g.font = '500 10.5px "IBM Plex Mono", monospace';
    const tw = g.measureText(lab).width;
    const bx = Math.min(dw - tw - 10, x * scale + scale + 4);
    const by = Math.max(2, Math.min(dh - 19, y * scale + scale + 2));
    g.fillStyle = 'rgba(8,10,8,0.88)';
    g.fillRect(bx, by, tw + 8, 16);
    g.fillStyle = cssVal('--bench-ink');
    g.fillText(lab, bx + 4, by + 11.5);
  }
}

function setupViewport() {
  const vp = $('viewport');
  const cv = $('view');
  const toCell = (ev) => {
    const d = state.doc;
    if (!d) return null;
    const r = cv.getBoundingClientRect();
    const x = Math.floor((ev.clientX - r.left) / (r.width / d.width));
    const y = Math.floor((ev.clientY - r.top) / (r.height / d.height));
    if (x < 0 || y < 0 || x >= d.width || y >= d.height) return null;
    return [x, y];
  };
  cv.addEventListener('pointermove', (ev) => {
    const c = toCell(ev);
    if (!c || !state.result) { state.hover = null; return; }
    if (state.hover && state.hover.x === c[0] && state.hover.y === c[1]) return;
    state.hover = { x: c[0], y: c[1] };
    cv.style.cursor = state.blockMap[c[1] * state.doc.width + c[0]] >= 0 ? 'pointer' : 'crosshair';
    if (!rafPending) {
      rafPending = true;
      requestAnimationFrame(() => { rafPending = false; draw(); });
    }
  });
  cv.addEventListener('pointerleave', () => { state.hover = null; draw(); });
  cv.addEventListener('click', (ev) => {
    const c = toCell(ev);
    if (!c || !state.result) return;
    const k = c[1] * state.doc.width + c[0];
    const bi = state.blockMap[k];
    if (bi >= 0) { focusBlock(bi); return; }
    const ri = state.ringMap[k];
    if (ri >= 0) focusBlock(ri);
  });
  vp.addEventListener('wheel', (ev) => {
    if (!state.doc) return;
    ev.preventDefault();
    setZoom(state.zoomFactor * (ev.deltaY < 0 ? 1.2 : 1 / 1.2));
  }, { passive: false });
}

function setZoom(z) {
  state.zoomFactor = clamp(z, 0.4, 24);
  draw();
}

/* ---------------- 图例 ---------------- */
function renderLegend() {
  const el = $('legend');
  el.innerHTML = '';
  const res = state.result;
  if (!res) return;
  if (state.mode === 'diff') {
    const lg = document.createElement('span');
    lg.className = 'lg';
    lg.textContent = '差异 = 校后减原码，亮处是补进去的像素';
    el.appendChild(lg);
    return;
  }
  for (const [slotIdx] of state.frameSlot) {
    const lg = document.createElement('span');
    lg.className = 'lg';
    const sw = document.createElement('span');
    sw.className = 'sw';
    const col = slotColor(state.frameSlot.get(slotIdx));
    sw.style.setProperty('--src', col);
    lg.appendChild(sw);
    lg.appendChild(document.createTextNode(`F${slotIdx} 来源`));
    el.appendChild(lg);
  }
  if (res.results.some((b) => b.selected === null)) {
    const lg = document.createElement('span');
    lg.className = 'lg';
    const sw = document.createElement('span');
    sw.className = 'sw unresolved';
    lg.appendChild(sw);
    lg.appendChild(document.createTextNode('保留原码'));
    el.appendChild(lg);
  }
  const lg = document.createElement('span');
  lg.className = 'lg';
  const sw = document.createElement('span');
  sw.className = 'sw ring';
  lg.appendChild(sw);
  lg.appendChild(document.createTextNode('外圈（当前块）'));
  el.appendChild(lg);
}

/* ---------------- 块列表 ---------------- */
function renderBlockChips() {
  const el = $('blockChips');
  el.innerHTML = '';
  el.classList.remove('many');
  const res = state.result;
  if (!res) return;
  if (!res.results.length) {
    el.innerHTML = '<span class="blk-empty">本帧没有坏点块，无需补片。点帧条换一帧。</span>';
    return;
  }
  if (res.results.length > 20) el.classList.add('many');
  for (let bi = 0; bi < res.results.length; bi++) {
    const b = res.results[bi];
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'blk' + (b.selected === null ? ' bad' : '');
    chip.setAttribute('aria-pressed', bi === state.focus ? 'true' : 'false');
    const dot = document.createElement('span');
    const col = blockColor(bi);
    if (col) { dot.className = 'dot'; dot.style.background = col; }
    else dot.className = 'hatch';
    chip.appendChild(dot);
    const txt = document.createElement('span');
    const bb = b.bbox;
    const span = bb.x0 === bb.x1 && bb.y0 === bb.y1 ? `${bb.x0},${bb.y0}` : `${bb.x0}–${bb.x1}, ${bb.y0}–${bb.y1}`;
    txt.textContent = `${bi + 1} · ${b.pts.length} 点 · ${span} · ${b.selected === null ? '无来源' : 'F' + b.selected}`;
    chip.appendChild(txt);
    chip.addEventListener('click', () => focusBlock(bi));
    el.appendChild(chip);
  }
}

/* ---------------- 块检视 ---------------- */
let previewMode = 'corrected';

function focusBlock(bi) {
  if (!state.result || bi < 0 || bi >= state.result.results.length) return;
  if (state.focus === bi) return;
  state.focus = bi;
  state.previewCand = null;
  renderBlockChips();
  renderBlockPanel();
  renderCandidates();
  draw();
}

function renderBlockPanel() {
  const body = $('blockBody');
  body.innerHTML = '';
  const res = state.result;
  const badge = $('focusNo');
  if (!res || !res.results.length) {
    badge.textContent = '—';
    body.innerHTML = '<p class="candempty">本帧没有坏点块。点帧条换一帧，或载入别的样本。</p>';
    return;
  }
  const bi = state.focus;
  const b = res.results[bi];
  badge.textContent = `块 ${bi + 1} / ${res.results.length}`;
  const head = document.createElement('div');
  head.className = 'blockhead';
  const title = document.createElement('div');
  title.className = 'blocktitle';
  title.textContent = `块 ${bi + 1} · ${b.pts.length} 点`;
  head.appendChild(title);
  const meta = document.createElement('div');
  meta.className = 'blockmeta';
  meta.textContent = `x ${b.bbox.x0}–${b.bbox.x1} · y ${b.bbox.y0}–${b.bbox.y1} · 外圈 ${b.ring.length} 点`;
  head.appendChild(meta);
  const status = document.createElement('span');
  if (b.selected !== null) {
    status.className = 'statuschip ok';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = '#fff';
    status.appendChild(dot);
    status.appendChild(document.createTextNode(`来源 F${b.selected} · 支持 ${b.source.supportCount}`));
  } else {
    status.className = 'statuschip no';
    status.textContent = b.candidates.length ? '无互相支持的来源 · 保留原码' : '没有候选 · 保留原码';
  }
  head.appendChild(status);
  body.appendChild(head);

  const bar = document.createElement('div');
  bar.className = 'mini-seg';
  for (const [key, label] of [['corrected', '校后'], ['original', '原码'], ['source', '来源帧']]) {
    const bt = document.createElement('button');
    bt.type = 'button';
    bt.textContent = label;
    bt.className = previewMode === key ? 'on' : '';
    bt.addEventListener('click', () => { previewMode = key; renderBlockPanel(); });
    bar.appendChild(bt);
  }
  body.appendChild(bar);

  const wrap = document.createElement('div');
  wrap.className = 'previewwrap';
  const pre = document.createElement('canvas');
  pre.id = 'preview';
  wrap.appendChild(pre);
  body.appendChild(wrap);
  const note = document.createElement('p');
  note.className = 'prevnote';
  note.id = 'prevNote';
  body.appendChild(note);
  renderPreview(b);

  if (b.ranked.length > 0) {
    const list = document.createElement('ul');
    list.className = 'lose';
    for (const c of b.ranked) {
      const li = document.createElement('li');
      const sw = document.createElement('span');
      sw.className = 'sw';
      const col = blockColor(bi) || cssVal('--accent');
      sw.style.setProperty('--src', col);
      li.appendChild(sw);
      const txt = document.createElement('span');
      txt.textContent = c.selected
        ? `F${c.index} 选中 · 支持 ${c.supportCount} · 外圈 ${c.ringSum}`
        : `F${c.index} 支持 ${c.supportCount} · 外圈 ${c.ringSum} · 帧距 ${c.distance}`;
      li.appendChild(txt);
      list.appendChild(li);
    }
    body.appendChild(list);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';
  const prev = document.createElement('button');
  prev.type = 'button'; prev.className = 'btn'; prev.textContent = '上一块';
  prev.disabled = bi === 0;
  prev.addEventListener('click', () => focusBlock(bi - 1));
  const next = document.createElement('button');
  next.type = 'button'; next.className = 'btn'; next.textContent = '下一块';
  next.disabled = bi === res.results.length - 1;
  next.addEventListener('click', () => focusBlock(bi + 1));
  actions.appendChild(prev);
  actions.appendChild(next);
  body.appendChild(actions);
}

function renderPreview(b) {
  const pre = $('preview');
  if (!pre) return;
  const d = state.doc;
  const res = state.result;
  const pad = 2;
  const x0 = Math.max(0, b.bbox.x0 - pad), y0 = Math.max(0, b.bbox.y0 - pad);
  const x1 = Math.min(d.width - 1, b.bbox.x1 + pad), y1 = Math.min(d.height - 1, b.bbox.y1 + pad);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const cell = clamp(Math.floor(280 / Math.max(w, h)), 4, 24);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  pre.width = w * cell * dpr;
  pre.height = h * cell * dpr;
  pre.style.width = w * cell + 'px';
  pre.style.height = h * cell + 'px';
  const g = pre.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.imageSmoothingEnabled = false;

  const base = d.frames[state.target].gray;
  const vals = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) vals[y * w + x] = base[(y + y0) * d.width + (x + x0)];

  const previewIdx = state.previewCand;
  const cand = previewIdx !== null
    ? b.candidates.find((c) => c.index === previewIdx)
    : (previewMode === 'source' && b.source ? b.source : null);
  if (previewMode === 'source' && cand && cand.coverageOk) {
    b.pts.forEach(([x, y], k) => { if (cand.blockValues[k] >= 0) vals[(y - y0) * w + (x - x0)] = cand.blockValues[k]; });
    b.ring.forEach(([x, y], k) => { if (cand.ringValues[k] >= 0) vals[(y - y0) * w + (x - x0)] = cand.ringValues[k]; });
  } else if (previewMode === 'corrected' && res && b.selected !== null) {
    b.pts.forEach(([x, y]) => { vals[(y - y0) * w + (x - x0)] = res.corrected[y * d.width + x]; });
  }

  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = vals[y * w + x];
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect(x * cell, y * cell, cell, cell);
  }
  g.strokeStyle = cssVal('--ink-3');
  g.lineWidth = 1;
  for (const [x, y] of b.ring) g.strokeRect((x - x0) * cell + 0.5, (y - y0) * cell + 0.5, cell - 1, cell - 1);
  g.strokeStyle = b.selected !== null ? cssVal('--accent') : cssVal('--danger');
  g.lineWidth = 1.5;
  for (const [x, y] of b.pts) g.strokeRect((x - x0) * cell + 1, (y - y0) * cell + 1, cell - 2, cell - 2);
  if (cand && !cand.coverageOk) {
    g.strokeStyle = cssVal('--danger');
    g.lineWidth = 2;
    b.pts.forEach(([x, y], k) => {
      if (cand.blockValues[k] < 0) g.strokeRect((x - x0) * cell + 0.5, (y - y0) * cell + 0.5, cell - 1, cell - 1);
    });
    b.ring.forEach(([x, y], k) => {
      if (cand.ringValues[k] < 0) g.strokeRect((x - x0) * cell + 0.5, (y - y0) * cell + 0.5, cell - 1, cell - 1);
    });
  }

  const note = $('prevNote');
  if (!note) return;
  const parts = [];
  if (cand && previewMode === 'source') {
    parts.push(`来源帧 F${cand.index} 的原始像素`);
    if (cand.eligible) parts.push(`外圈 Σ${cand.ringSum}`);
    else parts.push(cand.reason);
  } else if (previewIdx !== null && cand) {
    parts.push(`候选 F${cand.index}`);
    parts.push(cand.eligible ? '合格' : cand.reason);
  } else if (b.selected !== null) {
    parts.push(`已补，整块取自 F${b.selected}`);
  } else {
    parts.push('无来源，保留本帧原码');
  }
  note.textContent = parts.join(' · ');
}

/* ---------------- 候选表 ---------------- */
let candSort = { key: 'rank', dir: 1 };
const CAND_COLS = [
  { key: 'index', label: '帧' },
  { key: 'distance', label: '帧距' },
  { key: 'verdict', label: '判' },
  { key: 'supportCount', label: '支持' },
  { key: 'ringSum', label: '外圈和' },
  { key: 'ringMean', label: '均差' },
  { key: 'rank', label: '名次' },
];

function renderCandidates() {
  const tbl = $('candTable');
  tbl.innerHTML = '';
  const res = state.result;
  $('candCount').textContent = '';
  const note = $('candNote');
  note.textContent = '';
  if (!res || !res.results.length) {
    const cap = document.createElement('caption');
    cap.className = 'candempty';
    cap.textContent = '本帧没有坏点块。';
    tbl.appendChild(cap);
    return;
  }
  const b = res.results[state.focus];
  $('candCount').textContent = `${b.candidates.length} 帧候选`;
  const head = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const col of CAND_COLS) {
    const th = document.createElement('th');
    th.textContent = col.label + (candSort.key === col.key ? (candSort.dir > 0 ? ' ↑' : ' ↓') : '');
    th.scope = 'col';
    th.addEventListener('click', () => {
      candSort = { key: col.key, dir: candSort.key === col.key ? -candSort.dir : 1 };
      renderCandidates();
    });
    hr.appendChild(th);
  }
  head.appendChild(hr);
  tbl.appendChild(head);

  const body = document.createElement('tbody');
  const rows = b.candidates.slice().sort(cmpCand);
  for (const c of rows) {
    const tr = document.createElement('tr');
    if (c.selected) tr.className = 'sel';
    if (c.index === state.previewCand) tr.className += ' pv';
    if (!c.eligible) tr.setAttribute('data-dim', '1');
    tr.tabIndex = 0;
    tr.title = c.reason || (c.supportCount ? `支持：F${c.supporters.join(' · F')}` : '没有别的帧支持，不能选');
    tr.appendChild(cellIndex(c));
    tr.appendChild(cellNum(c.distance));
    tr.appendChild(cellVerdict(c));
    tr.appendChild(cellSupport(c));
    tr.appendChild(cellRingSum(c));
    tr.appendChild(cellMean(c));
    tr.appendChild(cellRank(c));
    const act = () => {
      state.previewCand = state.previewCand === c.index ? null : c.index;
      if (state.previewCand !== null && previewMode !== 'original') previewMode = 'source';
      renderCandidates();
      renderBlockPanel();
    };
    tr.addEventListener('click', act);
    tr.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); act(); }
    });
    body.appendChild(tr);
  }
  tbl.appendChild(body);
  note.textContent = capNote(b);
}

function cmpCand(a, b) {
  const dir = candSort.dir, k = candSort.key;
  if (k === 'rank') {
    const ra = a.rank < 0 ? 1e9 : a.rank, rb = b.rank < 0 ? 1e9 : b.rank;
    return (ra - rb) * dir || (b.supportCount - a.supportCount) || a.index - b.index;
  }
  if (k === 'index') return (a.index - b.index) * dir;
  if (k === 'supportCount') return (b.supportCount - a.supportCount) * dir || a.ringSum - b.ringSum || a.index - b.index;
  if (k === 'ringSum') return (a.ringSum - b.ringSum) * dir || a.index - b.index;
  if (k === 'distance') return (a.distance - b.distance) * dir || a.index - b.index;
  if (k === 'verdict') {
    const va = a.eligible ? 0 : 1;
    return (va - (b.eligible ? 0 : 1)) * dir || a.index - b.index;
  }
  if (k === 'ringMean') return (a.ringMean - b.ringMean) * dir || a.index - b.index;
  return a.index - b.index;
}

function cellIndex(c) {
  const el = document.createElement('td');
  const chip = document.createElement('span');
  chip.className = 'fchip';
  if (c.eligible) {
    const dot = document.createElement('span');
    dot.className = 'dot';
    const col = blockColor(state.focus) || cssVal('--accent');
    dot.style.background = col;
    dot.style.opacity = c.selected ? '1' : '0.4';
    chip.appendChild(dot);
  } else {
    const hole = document.createElement('span');
    hole.className = 'hole';
    chip.appendChild(hole);
  }
  chip.appendChild(document.createTextNode('F' + c.index));
  el.appendChild(chip);
  return el;
}
function cellNum(v) {
  const el = document.createElement('td');
  el.className = 'num';
  el.textContent = String(v);
  return el;
}
function cellVerdict(c) {
  const el = document.createElement('td');
  if (c.eligible) {
    el.className = 'ver ok';
    el.textContent = '合格';
  } else {
    el.className = 'ver bad';
    el.textContent = c.coverageOk ? '外圈' : (c.oob && !c.hitBad ? '出界' : '坏点');
  }
  el.title = c.reason || '合格，可参与互证';
  return el;
}
function cellSupport(c) {
  const el = document.createElement('td');
  el.className = 'num';
  if (c.supportCount) {
    const strong = document.createElement('strong');
    strong.textContent = c.supportCount;
    el.appendChild(strong);
  } else {
    el.className = 'num zero';
    el.textContent = '0';
  }
  return el;
}
function cellRingSum(c) {
  const el = document.createElement('td');
  if (!c.coverageOk) { el.className = 'num zero'; el.textContent = '—'; return el; }
  el.className = 'num' + (c.ringPass ? '' : ' bad');
  el.textContent = String(c.ringSum);
  return el;
}
function cellMean(c) {
  const el = document.createElement('td');
  if (!c.coverageOk) { el.className = 'num zero'; el.textContent = '—'; return el; }
  el.className = 'num' + (c.ringPass ? '' : ' bad');
  el.textContent = c.ringCount === 0 ? '0' : c.ringMean.toFixed(1);
  return el;
}
function cellRank(c) {
  const el = document.createElement('td');
  if (c.rank < 0) { el.className = 'num zero'; el.textContent = '—'; return el; }
  el.className = 'num rank';
  el.textContent = String(c.rank + 1);
  return el;
}
function capNote(b) {
  const s = `外圈上限 ${state.ringLimit} · 互证容差 ${state.blockTolerance}`;
  if (b.selected !== null && b.ranked.length > 1) {
    return `${s}。支持数 → 外圈和 → 帧距 → 帧号，选中 F${b.selected}。`;
  }
  if (b.selected !== null) return `${s}。只有 F${b.selected} 合格且有另一帧支持。`;
  if (b.candidates.length === 0) return `${s}。同镜头前后四帧里没有候选。`;
  if (!b.ranked.length) return `${s}。没有两帧在整块上互相支持。`;
  return `${s}。`;
}
