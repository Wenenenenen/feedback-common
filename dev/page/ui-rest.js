/* ---------- canvas ---------- */
function draw() {
  const d = state.doc;
  const cv = $('view');
  const vp = $('viewport');
  if (!d) { cv.hidden = true; return; }
  cv.hidden = false;
  const res = state.result;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const availW = Math.max(160, vp.clientWidth - 2);
  const availH = Math.min(Math.max(220, window.innerHeight * 0.62), 640);
  const fit = Math.max(1, Math.floor(Math.min(availW / d.width, availH / d.height)));
  state.fitScale = fit;
  const scale = Math.max(1, Math.round(fit * state.zoomFactor));
  state.scale = scale;
  const dw = d.width * scale, dh = d.height * scale;
  cv.style.width = dw + 'px';
  cv.style.height = dh + 'px';
  cv.width = Math.round(dw * dpr);
  cv.height = Math.round(dh * dpr);
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.imageSmoothingEnabled = false;
  g.fillStyle = cssVal('--bench');
  g.fillRect(0, 0, dw, dh);

  const original = d.frames[state.target].gray;
  const src = res ? res.corrected : original;
  const img = g.createImageData(d.width, d.height);
  const data = img.data;
  for (let p = 0, q = 0; p < d.width * d.height; p++, q += 4) {
    let v;
    if (state.mode === 'diff') {
      const dv = Math.abs(src[p] - original[p]);
      v = dv;
      data[q] = 255; data[q + 1] = Math.max(0, 255 - dv * 2); data[q + 2] = Math.max(0, 255 - dv * 2);
    } else {
      v = state.mode === 'original' ? original[p] : src[p];
      data[q] = v; data[q + 1] = v; data[q + 2] = v;
    }
    if (state.mode !== 'diff') { data[q] = state.mode === 'original' ? original[p] : src[p]; data[q + 1] = data[q]; data[q + 2] = data[q]; }
    data[q + 3] = 255;
  }
  const off = document.createElement('canvas');
  off.width = d.width; off.height = d.height;
  off.getContext('2d').putImageData(img, 0, 0);
  g.drawImage(off, 0, 0, dw, dh);
  drawOverlays(g, d, res, scale, dw, dh);
  $('zoomLabel').textContent = scale + '×';
}

function drawOverlays(g, d, res, scale, dw, dh) {
  if (!res) return;
  const focus = res.results[state.focus];
  const slotOf = (bi) => state.blockSlot.get(bi);
  const colOf = (bi) => {
    const s = slotOf(bi);
    return s === undefined ? null : slotColor(s);
  };
  // non-focused blocks: thin outline
  res.results.forEach((b, bi) => {
    if (bi === state.focus) return;
    const col = colOf(bi) || cssVal('--bench-danger');
    g.strokeStyle = col;
    g.globalAlpha = 0.8;
    g.lineWidth = 1;
    const x = b.bbox.x0 * scale, y = b.bbox.y0 * scale;
    g.strokeRect(x + 0.5, y + 0.5, (b.bbox.x1 - b.bbox.x0 + 1) * scale - 1, (b.bbox.y1 - b.bbox.y0 + 1) * scale - 1);
    g.globalAlpha = 1;
  });
  // unresolved cells: red diagonal
  if (state.showBlocks) {
    g.save();
    g.strokeStyle = cssVal('--bench-danger');
    g.lineWidth = 1;
    g.globalAlpha = 0.9;
    res.results.forEach((b) => {
      if (b.selected !== null) return;
      for (const [x, y] of b.pts) {
        const sx = x * scale, sy = y * scale;
        g.beginPath();
        g.moveTo(sx + 1.5, sy + scale - 1.5);
        g.lineTo(sx + scale - 1.5, sy + 1.5);
        g.stroke();
      }
    });
    g.restore();
  }
  // focused block fill
  if (focus) {
    const col = colOf(state.focus);
    const x = focus.bbox.x0 * scale, y = focus.bbox.y0 * scale;
    const w = (focus.bbox.x1 - focus.bbox.x0 + 1) * scale;
    const h = (focus.bbox.y1 - focus.bbox.y0 + 1) * scale;
    if (col) {
      g.globalAlpha = 0.34; g.fillStyle = col; g.fillRect(x, y, w, h);
      g.globalAlpha = 1; g.strokeStyle = col; g.lineWidth = 2;
      g.strokeRect(x - 1, y - 1, w + 2, h + 2);
    } else {
      g.globalAlpha = 0.18; g.fillStyle = cssVal('--bench-danger'); g.fillRect(x, y, w, h);
      g.globalAlpha = 1; g.strokeStyle = cssVal('--bench-danger'); g.lineWidth = 2;
      g.strokeRect(x - 1, y - 1, w + 2, h + 2);
    }
    // ring cells of focused block
    if (state.showRing) {
      g.strokeStyle = cssVal('--bench-mute');
      g.lineWidth = 1;
      for (const [rx, ry] of focus.ring) {
        g.strokeRect(rx * scale + 0.5, ry * scale + 0.5, scale - 1, scale - 1);
      }
    }
  }
  // hover cell
  if (state.hover) {
    const { x, y } = state.hover;
    g.strokeStyle = cssVal('--bench-accent');
    g.lineWidth = 1.5;
    g.strokeRect(x * scale + 0.75, y * scale + 0.75, scale - 1.5, scale - 1.5);
  }
  // block number tabs
  res.results.forEach((b, bi) => {
    const x = b.bbox.x0 * scale, y = b.bbox.y0 * scale;
    const label = String(bi + 1);
    const fs = Math.max(10, Math.min(13, Math.round(scale * 0.5)));
    g.font = `600 ${fs}px "IBM Plex Mono", monospace`;
    const tw = g.measureText(label).width;
    const ty = y - fs - 4;
    if (ty > -2) {
      g.fillStyle = 'rgba(8,10,8,0.82)';
      g.fillRect(x - 1, y - fs - 5, tw + 7, fs + 4);
      g.fillStyle = colOf(bi) || cssVal('--bench-danger');
      g.fillText(label, x + 2.5, y - 5);
    }
  });
  if (state.hover) {
    const { x, y } = state.hover;
    const lab = `${x},${y}`;
    g.font = '500 11px "IBM Plex Mono", monospace';
    const tw = g.measureText(lab).width;
    const bx = Math.min(dw - tw - 10, x * scale + scale + 4);
    const by = Math.max(2, Math.min(dh - 20, y * scale + scale + 2));
    g.fillStyle = 'rgba(8,10,8,0.85)';
    g.fillRect(bx, by, tw + 8, 17);
    g.fillStyle = cssVal('--bench-ink');
    g.fillText(lab, bx + 4, by + 12);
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
    state.hover = { x: c[0], y: c[1] };
    cv.style.cursor = state.blockMap[c[1] * state.doc.width + c[0]] >= 0 ? 'pointer' : 'crosshair';
    draw();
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
}

function setZoom(z) {
  state.zoomFactor = clamp(z, 1 / state.fitScale, 30);
  draw();
}

/* ---------- block chips ---------- */
function renderBlockChips() {
  const el = $('blockChips');
  el.innerHTML = '';
  const res = state.result;
  if (!res) return;
  if (!res.results.length) {
    el.innerHTML = '<span class="blk-empty">本帧没有坏点块，无需补片。</span>';
    return;
  }
  for (let bi = 0; bi < res.results.length; bi++) {
    const b = res.results[bi];
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'blk' + (b.selected === null ? ' bad' : '');
    chip.setAttribute('aria-pressed', bi === state.focus ? 'true' : 'false');
    const dot = document.createElement('span');
    const slot = state.blockSlot.get(bi);
    if (slot !== undefined) { dot.className = 'dot'; dot.style.background = slotColor(slot); }
    else { dot.className = 'hatch'; }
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

/* ---------- focus / block panel ---------- */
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

let previewMode = 'corrected';

function renderBlockPanel() {
  const body = $('blockBody');
  body.innerHTML = '';
  const res = state.result;
  const badge = $('focusNo');
  if (!res || !res.results.length) {
    badge.textContent = '—';
    body.innerHTML = '<p class="candempty">本帧没有坏点块。换一帧，或用「打开 JSON」载入含坏点的帧。</p>';
    return;
  }
  const bi = state.focus;
  const b = res.results[bi];
  badge.textContent = `块 ${bi + 1} / ${res.results.length}`;
  const head = document.createElement('div');
  head.className = 'blockhead';
  const title = document.createElement('div');
  title.className = 'blocktitle';
  const bb = b.bbox;
  title.textContent = `块 ${bi + 1} · ${b.pts.length} 点`;
  head.appendChild(title);
  const meta = document.createElement('div');
  meta.className = 'blockmeta';
  meta.textContent = `x ${bb.x0}–${bb.x1} · y ${bb.y0}–${bb.y1} · 外圈 ${b.ring.length} 点`;
  head.appendChild(meta);
  const status = document.createElement('span');
  if (b.selected !== null) {
    status.className = 'statuschip ok';
    const slot = state.blockSlot.get(bi);
    status.innerHTML = `<span class="dot" style="background:${slotColor(slot)}"></span> 来源 F${b.selected}`;
  } else {
    status.className = 'statuschip no';
    status.textContent = '无来源 · 保留原码';
  }
  head.appendChild(status);
  body.appendChild(head);

  // preview toolbar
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

  if (b.ranked.length > 1) {
    const list = document.createElement('ul');
    list.className = 'lose';
    for (const c of b.ranked) {
      const li = document.createElement('li');
      const sw = document.createElement('span');
      const slot = state.blockSlot.get(bi);
      sw.className = 'sw';
      sw.style.background = slotColor(slot);
      li.appendChild(sw);
      const txt = document.createElement('span');
      txt.textContent = c.selected
        ? `F${c.index} · 选中 · 支持 ${c.supportCount}`
        : `F${c.index} · 支持 ${c.supportCount} · 外圈 ${c.ringSum}`;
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
  actions.appendChild(prev); actions.appendChild(next);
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
  const cell = clamp(Math.floor(300 / Math.max(w, h)), 4, 26);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  pre.width = w * cell * dpr; pre.height = h * cell * dpr;
  pre.style.width = w * cell + 'px'; pre.style.height = h * cell + 'px';
  const g = pre.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.imageSmoothingEnabled = false;

  const base = d.frames[state.target].gray;
  const vals = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) vals[y * w + x] = base[(y + y0) * d.width + (x + x0)];

  const previewIdx = state.previewCand;
  const cand = previewIdx !== null ? b.candidates.find((c) => c.index === previewIdx) : null;
  const useCand = previewIdx !== null && cand && cand.eligible;
  if (previewMode === 'source' && useCand) {
    const c = cand;
    b.pts.forEach(([x, y], k) => { vals[(y - y0) * w + (x - x0)] = c.blockValues[k]; });
    b.ring.forEach(([x, y], k) => { if (c.ringValues[k] >= 0) vals[(y - y0) * w + (x - x0)] = c.ringValues[k]; });
  } else if (previewMode === 'corrected' && res && b.selected !== null && previewIdx === null) {
    b.pts.forEach(([x, y]) => { vals[(y - y0) * w + (x - x0)] = res.corrected[y * d.width + x]; });
  }

  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = vals[y * w + x];
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect(x * cell, y * cell, cell, cell);
  }
  // ring outline
  g.strokeStyle = cssVal('--mute-ink');
  g.lineWidth = 1;
  for (const [x, y] of b.ring) g.strokeRect((x - x0) * cell + 0.5, (y - y0) * cell + 0.5, cell - 1, cell - 1);
  // block outline
  g.strokeStyle = b.selected !== null ? cssVal('--accent') : cssVal('--danger');
  g.lineWidth = 1.5;
  for (const [x, y] of b.pts) g.strokeRect((x - x0) * cell + 1, (y - y0) * cell + 1, cell - 2, cell - 2);
  // candidate invalid points marked
  if (previewIdx !== null && cand && !cand.eligible) {
    g.strokeStyle = cssVal('--danger');
    g.lineWidth = 2;
    b.pts.forEach(([x, y], k) => {
      if (cand.blockValues[k] < 0) g.strokeRect((x - x0) * cell + 0.5, (y - y0) * cell + 0.5, cell - 1, cell - 1);
    });
  }

  const note = $('prevNote');
  if (note) {
    const parts = [];
    if (previewIdx !== null && cand) {
      parts.push(cand.eligible ? `预览候选 F${cand.index}` : `预览 F${cand.index}（不合格）`);
    } else if (b.selected !== null) parts.push(`校后 · 来源 F${b.selected}`);
    else parts.push('校后 · 无来源');
    if (useCand) parts.push(`外圈和 ${cand.ringSum}`);
    note.textContent = parts.join(' · ');
  }
}

/* ---------- candidates ---------- */
let candSort = { key: 'rank', dir: 1 };
const CAND_COLS = [
  { key: 'index', label: '帧', align: 'left' },
  { key: 'distance', label: '帧距' },
  { key: 'supportCount', label: '支持' },
  { key: 'ringSum', label: '外圈和' },
  { key: 'ringMean', label: '均差' },
  { key: 'rank', label: '名次' },
];

function renderCandidates() {
  const tbl = $('candTable');
  tbl.innerHTML = '';
  const res = state.result;
  const count = $('candCount');
  const note = $('candNote');
  count.textContent = '';
  if (!res || !res.results.length) {
    tbl.innerHTML = '<caption class="candempty">本帧没有坏点块。</caption>';
    note.textContent = '';
    return;
  }
  const b = res.results[state.focus];
  count.textContent = `${b.candidates.length} 帧候选`;
  const head = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const col of CAND_COLS) {
    const th = document.createElement('th');
    th.textContent = col.label;
    if (col.align === 'left') th.style.textAlign = 'left';
    th.title = `按${col.label}排序`;
    th.style.cursor = 'pointer';
    th.addEventListener('click', () => {
      candSort = { key: col.key, dir: candSort.key === col.key ? -candSort.dir : 1 };
      renderCandidates();
    });
    if (candSort.key === col.key) th.textContent = col.label + (candSort.dir > 0 ? ' ↑' : ' ↓');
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
    tr.title = c.reason || (c.eligible ? (c.supportCount ? `支持 ${c.supporters.length} 帧：F${c.supporters.join(' · F')}` : '没有别的帧支持') : '');
    tr.appendChild(cellIndex(c));
    tr.appendChild(cellNum(c.distance));
    tr.appendChild(cellSupport(c));
    tr.appendChild(cellRingSum(c));
    tr.appendChild(cellMean(c));
    tr.appendChild(cellRank(c));
    const act = () => {
      state.previewCand = state.previewCand === c.index ? null : c.index;
      renderCandidates();
      renderBlockPanel();
    };
    tr.addEventListener('click', act);
    tr.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); act(); } });
    body.appendChild(tr);
  }
  tbl.appendChild(body);
  note.textContent = capNote(b);
}

function cmpCand(a, b) {
  const dir = candSort.dir;
  const k = candSort.key;
  const ra = a.rank < 0 ? 1e9 : a.rank, rb = b.rank < 0 ? 1e9 : b.rank;
  if (k === 'rank') return (ra - rb) * dir || a.index - b.index;
  if (k === 'index') return (a.index - b.index) * dir;
  if (k === 'supportCount') return (b.supportCount - a.supportCount) * dir || a.index - b.index;
  if (k === 'ringSum') return (a.ringSum - b.ringSum) * dir || a.index - b.index;
  if (k === 'distance') return (a.distance - b.distance) * dir || a.index - b.index;
  if (k === 'ringMean') return (a.ringMean - b.ringMean) * dir || a.index - b.index;
  return a.index - b.index;
}

function td(text, cls) {
  const el = document.createElement('td');
  if (cls) el.className = cls;
  if (typeof text === 'string') el.textContent = text; else el.appendChild(text);
  return el;
}
function cellIndex(c) {
  const el = document.createElement('td');
  el.style.textAlign = 'left';
  const chip = document.createElement('span');
  chip.className = 'fchip';
  const slot = state.blockSlot.get(state.focus);
  if (c.eligible) {
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = slotColor(slot === undefined ? 0 : slot);
    dot.style.opacity = c.selected ? '1' : '0.45';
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
function cellNum(v) { return td(String(v), 'num'); }
function cellSupport(c) {
  if (!c.supportCount) return td('0', 'num zero');
  const el = td('', 'num');
  const strong = document.createElement('strong');
  strong.textContent = c.supportCount;
  el.appendChild(strong);
  return el;
}
function cellRingSum(c) {
  if (!c.eligible && !c.coverageOk) return td('—', 'num zero');
  return td(c.ringCount === 0 ? '0' : String(c.ringSum), c.ringPass ? 'num' : 'num bad');
}
function cellMean(c) {
  if (!c.eligible && !c.coverageOk) return td('—', 'num zero');
  return td(c.ringCount === 0 ? '0' : c.ringMean.toFixed(1), c.ringPass ? 'num' : 'num bad');
}
function cellRank(c) {
  if (c.rank < 0) return td('—', 'num zero');
  return td(String(c.rank + 1), 'num rank');
}
function capNote(b) {
  const s = `外圈上限 ${state.ringLimit} · 互证容差 ${state.blockTolerance}`;
  if (b.selected !== null && b.ranked.length > 1) return `${s}。按支持数 → 外圈和 → 帧距 → 帧号排下来选 F${b.selected}。`;
  if (b.selected !== null) return `${s}。只有 F${b.selected} 合格且有另一帧支持。`;
  if (b.candidates.length === 0) return `${s}。同镜头前后四帧里没有候选。`;
  if (!b.ranked.length) return `${s}。没有两帧在整块上互相支持。`;
  return `${s}。`;
}

/* ---------- export ---------- */
let exportDirty = true;
function markExportStale() {
  exportDirty = true;
  const msg = $('expMsg');
  if (msg && msg.classList.contains('ok')) {
    msg.className = 'expMsg';
    msg.textContent = '';
  }
  renderExport(false);
}

function correctedFrame() {
  const res = state.result;
  if (!res) return null;
  return res.corrected;
}

function buildPGM(bytes, W, H) {
  const header = `P5\n# scratch-quorum corrected frame\n${W} ${H}\n255\n`;
  const out = new Uint8Array(header.length + bytes.length);
  for (let i = 0; i < header.length; i++) out[i] = header.charCodeAt(i);
  out.set(bytes, header.length);
  return { bytes: out, header };
}

function b64FromBytes(bytes) {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(s);
}

function renderExport(showPayload) {
  const d = state.doc;
  const expHead = $('expHead');
  const expBytes = $('expBytes');
  if (!d) { if (expHead) expHead.textContent = ''; if (expBytes) expBytes.textContent = ''; return; }
  const cv = correctedFrame();
  if (!cv) return;
  const { bytes, header } = buildPGM(cv, d.width, d.height);
  $('expHead').textContent = header.replace(/\n/g, ' ⏎ ');
  $('expBytes').textContent = `${bytes.length} 字节 · ${d.width}×${d.height} · 坏点 ${state.result.stats.unresolvedPixels} 处保留原码`;
  const nameEl = $('expName');
  if (!nameEl.value.trim() || exportDirty) {
    const t = state.target;
    nameEl.value = `frame-${String(t).padStart(3, '0')}-patched.pgm`;
    exportDirty = false;
  }
  const pre = $('expPreview');
  if (pre) {
    const cell = Math.max(2, Math.floor(Math.min(120 / d.width, 80 / d.height)));
    pre.width = d.width * cell; pre.height = d.height * cell;
    pre.style.width = d.width * cell + 'px'; pre.style.height = d.height * cell + 'px';
    const g = pre.getContext('2d');
    g.imageSmoothingEnabled = false;
    const img = g.createImageData(d.width, d.height);
    for (let p = 0; p < d.width * d.height; p++) {
      const v = cv[p];
      img.data[p * 4] = v; img.data[p * 4 + 1] = v; img.data[p * 4 + 2] = v; img.data[p * 4 + 3] = 255;
    }
    const offC = document.createElement('canvas');
    offC.width = d.width; offC.height = d.height;
    offC.getContext('2d').putImageData(img, 0, 0);
    g.drawImage(offC, 0, 0, pre.width, pre.height);
  }
  // payload for copy
  if (showPayload) {
    const ta = $('expPayload');
    ta.value = b64FromBytes(bytes);
    $('expPayloadWrap').hidden = false;
    ta.focus();
    ta.select();
  }
}

function copyText(text) {
  return navigator.clipboard.writeText(text).catch(() => {
    const ta = $('expPayload');
    ta.value = text;
    $('expPayloadWrap').hidden = false;
    ta.focus(); ta.select();
    throw new Error('fallback');
  });
}

function setupExport() {
  $('btnCopyB64').addEventListener('click', () => {
    renderExport(true);
    const text = $('expPayload').value;
    const msg = $('expMsg');
    copyText(text).then(() => {
      msg.className = 'expMsg ok';
      msg.textContent = `已复制 Base64（${text.length} 字符）。在终端存成文件：`;
      $('expCmd').hidden = false;
      $('expCmd').textContent = `printf %s '${text.slice(0, 0)}' | base64 -d > ${$('expName').value}`;
      $('expCmd').textContent = `base64 -d > ${$('expName').value}   # 粘贴已复制的 Base64，回车后 Ctrl-D`;
    }).catch(() => {
      msg.className = 'expMsg err';
      msg.textContent = '剪贴板被拒绝。下面文本框里已选中 Base64，请手动复制。';
      $('expCmd').hidden = false;
      $('expCmd').textContent = `base64 -d > ${$('expName').value}`;
    });
  });
  $('btnShowB64').addEventListener('click', () => {
    renderExport($('expPayloadWrap').hidden);
  });
  $('btnCopyCmd').addEventListener('click', () => {
    const cmd = $('expCmd').textContent;
    copyText(cmd).then(() => {
      const msg = $('expMsg');
      msg.className = 'expMsg ok';
      msg.textContent = '命令已复制。';
    }).catch(() => {
      const msg = $('expMsg');
      msg.className = 'expMsg err';
      msg.textContent = '剪贴板被拒绝，请手动选中命令复制。';
    });
  });
}

/* ---------- samples + boot ---------- */
function setupSamples() {
  for (const key of ['demo', 'original']) {
    const btn = key === 'demo' ? $('loadDemo') : $('loadOriginal');
    btn.addEventListener('click', () => {
      const raw = SAMPLE_DOCS[key];
      loadDoc(raw, key === 'demo' ? 'scratch-quorum-demo.json' : 'scratch-quorum.json', { target: raw.__target });
    });
  }
  $('fileInput').addEventListener('change', (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      let raw;
      try { raw = JSON.parse(reader.result); }
      catch (e) { showAlert(['不是合法 JSON：' + e.message]); return; }
      loadDoc(raw, file.name, {});
    };
    reader.onerror = () => showAlert(['读文件失败']);
    reader.readAsText(file);
  });
  // drag & drop
  const dropTarget = document.body;
  dropTarget.addEventListener('dragover', (e) => { e.preventDefault(); });
  dropTarget.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    if (!/\.json$/i.test(file.name)) { showAlert(['请拖入 .json 文件']); return; }
    const reader = new FileReader();
    reader.onload = () => {
      let raw;
      try { raw = JSON.parse(reader.result); } catch (err) { showAlert(['不是合法 JSON：' + err.message]); return; }
      loadDoc(raw, file.name, {});
    };
    reader.readAsText(file);
  });
}

function boot() {
  bindTolerance();
  setupViewport();
  setupExport();
  setupSamples();
  for (const btn of document.querySelectorAll('#modeSeg button')) {
    btn.addEventListener('click', () => {
      state.mode = btn.dataset.mode;
      for (const b of document.querySelectorAll('#modeSeg button')) b.classList.toggle('on', b.dataset.mode === state.mode);
      $('legend').hidden = state.mode !== 'corrected';
      draw();
    });
  }
  for (const btn of document.querySelectorAll('[data-z]')) {
    btn.addEventListener('click', () => {
      if (btn.dataset.z === 'in') setZoom(state.zoomFactor * 1.3);
      else if (btn.dataset.z === 'out') setZoom(state.zoomFactor / 1.3);
      else { state.zoomFactor = 1; draw(); }
    });
  }
  $('chkBlocks').addEventListener('change', () => { state.showBlocks = $('chkBlocks').checked; buildHitMaps(); draw(); });
  $('chkRing').addEventListener('change', () => { state.showRing = $('chkRing').checked; buildHitMaps(); draw(); });
  let rz = 0;
  window.addEventListener('resize', () => {
    clearTimeout(rz);
    rz = setTimeout(draw, 120);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.target && /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName)) return;
    if (!state.result) return;
    if (ev.key === ']' || ev.key === '.') focusBlock(Math.min(state.result.results.length - 1, state.focus + 1));
    if (ev.key === '[' || ev.key === ',') focusBlock(Math.max(0, state.focus - 1));
    if (ev.key === '=' || ev.key === '+') setZoom(state.zoomFactor * 1.3);
    if (ev.key === '-') setZoom(state.zoomFactor / 1.3);
  });
  // initial sample
  loadDoc(SAMPLE_DOCS.demo, 'scratch-quorum-demo.json', { target: SAMPLE_DOCS.demo.__target });
}

boot();
