// Main thread: file loading, worker wiring, canvas rendering, slider,
// click hit-testing, ledger filtering/navigation, and CSV download.

const $ = (id) => document.getElementById(id);
const els = {
  view: $('view'), wrap: $('canvas-wrap'), empty: $('empty-hint'),
  threshold: $('threshold'), lvIndex: $('lv-index'), lvGray: $('lv-gray'),
  mSize: $('m-size'), mPores: $('m-pores'), mActive: $('m-active'),
  mTotal: $('m-total'), mBuild: $('m-build'), mFrame: $('m-frame'),
  progress: $('progress-bar'), ledgerBody: $('ledger-body'),
  ledgerCount: $('ledger-count'), detail: $('detail'), toast: $('toast'),
  exportBtn: $('export-csv'), filterRow: $('filter-row'),
};

const worker = new Worker(new URL('./src/worker.js', import.meta.url), { type: 'module' });

const state = {
  width: 0, height: 0, levels: [], poreCount: 0,
  currentUpTo: 0, poreMap: null, overlay: null,
  pores: [], filter: 'all', selected: null,
  pendingPgm: null, pendingMask: null, frameTimer: 0,
};

// ---------------------------------------------------------------- worker RPC

function send(msg, transfer = []) {
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const m = ev.data;
      if (m.kind === 'error') { reject(new Error(m.message)); return; }
      if (m.kind === msg.expect) { worker.removeEventListener('message', onMsg); resolve(m); }
    };
    worker.addEventListener('message', onMsg);
    worker.postMessage(msg, transfer);
  });
}

worker.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.kind === 'progress') {
    els.progress.style.width = `${Math.round(m.frac * 100)}%`;
  }
});

function toast(msg, isError = false) {
  els.toast.textContent = msg;
  els.toast.classList.toggle('error', isError);
  els.toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => els.toast.classList.remove('show'), 3200);
}

// ---------------------------------------------------------------- file load

async function readFile(file) {
  return file.arrayBuffer();
}

async function loadFiles() {
  if (!state.pendingPgm) { toast('请先选择 PGM 文件', true); return; }
  try {
    els.progress.style.width = '0%';
    const msg = { kind: 'load', pgm: state.pendingPgm };
    if (state.pendingMask) msg.mask = state.pendingMask;
    const res = await send({ ...msg, expect: 'loaded' },
      [state.pendingPgm, ...(state.pendingMask ? [state.pendingMask] : [])]);

    state.width = res.width; state.height = res.height;
    state.levels = res.levels; state.poreCount = res.poreCount;
    state.currentUpTo = res.firstUpTo;
    els.view.width = res.width; els.view.height = res.height;
    els.empty.style.display = 'none';
    els.threshold.disabled = false;
    els.threshold.max = res.levelCount - 1;
    els.threshold.value = res.firstUpTo;
    els.mSize.textContent = `${res.width}×${res.height}`;
    els.mTotal.textContent = res.poreCount;
    els.mBuild.textContent = `${res.buildMs.toFixed(0)} ms`;
    els.exportBtn.disabled = false;
    els.progress.style.width = '100%';

    applyFrame(res.first);
    await loadPoreList();
    toast(`构建完成：${res.poreCount} 个孔，${res.levelCount} 个灰阶级，耗时 ${res.buildMs.toFixed(0)} ms`);
  } catch (err) {
    toast(err.message, true);
  }
}

$('pgm-file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (f) { state.pendingPgm = await readFile(f); loadFiles(); }
});
$('mask-file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (f) { state.pendingMask = await readFile(f); if (state.pendingPgm) loadFiles(); }
});

// drag and drop
['dragover', 'dragenter'].forEach((ev) =>
  els.wrap.addEventListener(ev, (e) => { e.preventDefault(); els.wrap.classList.add('dragover'); }));
['dragleave', 'drop'].forEach((ev) =>
  els.wrap.addEventListener(ev, (e) => { e.preventDefault(); els.wrap.classList.remove('dragover'); }));
els.wrap.addEventListener('drop', async (e) => {
  const file = e.dataTransfer.files[0];
  if (!file) return;
  state.pendingPgm = await readFile(file);
  loadFiles();
});

// ---------------------------------------------------------------- rendering

function applyFrame(frame) {
  state.overlay = new Uint8ClampedArray(frame.overlay);
  state.poreMap = new Int32Array(frame.poreMap);
  const ctx = els.view.getContext('2d');
  const imageData = new ImageData(
    new Uint8ClampedArray(frame.overlay), frame.width, frame.height);
  ctx.putImageData(imageData, 0, 0);
  els.mActive.textContent = frame.activeCount;
  els.mPores.textContent = frame.regions.length;
  els.lvIndex.textContent = state.currentUpTo;
  els.lvGray.textContent = state.levels[state.currentUpTo];
}

// ---------------------------------------------------------------- slider

els.threshold.addEventListener('input', () => {
  state.currentUpTo = Number(els.threshold.value);
  // Coalesce rapid slider moves into one frame request.
  clearTimeout(state.frameTimer);
  state.frameTimer = setTimeout(requestFrame, 12);
});

async function requestFrame() {
  try {
    const t0 = performance.now();
    const res = await send({ kind: 'frame', upTo: state.currentUpTo, expect: 'frame' });
    els.mFrame.textContent = `${(performance.now() - t0).toFixed(0)} ms`;
    applyFrame(res);
    if (state.selected) highlightSelected();
  } catch (err) { toast(err.message, true); }
}

// ---------------------------------------------------------------- click pick

els.view.addEventListener('click', (e) => {
  if (!state.poreMap) return;
  const rect = els.view.getBoundingClientRect();
  const x = Math.floor((e.clientX - rect.left) * (state.width / rect.width));
  const y = Math.floor((e.clientY - rect.top) * (state.height / rect.height));
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return;
  const poreId = state.poreMap[y * state.width + x];
  if (poreId >= 1) selectPore(poreId);
  else if (poreId === -1) toast('该暗区已连通外部，不属于任何存活孔');
});

// ---------------------------------------------------------------- ledger

async function loadPoreList() {
  const res = await send({ kind: 'poreList', expect: 'poreList' });
  state.pores = res.pores;
  renderLedger();
}

function poreState(p) {
  if (p.deathLevel !== null) return 'dead';
  if (p.absorbedBy !== null) return 'absorbed';
  return 'alive';
}

function stateLabel(s) {
  return s === 'dead' ? '外终止' : s === 'absorbed' ? '被吞并' : '存活';
}

// Deterministic pore color matching the worker's golden-angle palette.
function poreColor(id) {
  const hue = (id * 137.508) % 360;
  return `hsl(${hue.toFixed(1)} 62% 55%)`;
}

function renderLedger() {
  const rows = state.pores
    .map((p, idx) => ({ p, s: poreState(p) }))
    .filter(({ s }) => state.filter === 'all' || s === state.filter);
  els.ledgerCount.textContent = `共 ${state.pores.length}，显示 ${rows.length}`;
  els.ledgerBody.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const { p, s } of rows) {
    const tr = document.createElement('tr');
    tr.className = 'pore-row' + (state.selected === p.id ? ' selected' : '');
    tr.dataset.id = p.id;
    tr.innerHTML =
      `<td><span class="dot" style="background:${poreColor(p.id)}"></span>#${p.id}</td>` +
      `<td>${p.birthLevel}</td>` +
      `<td><span class="state-pill state-${s}">${stateLabel(s)}</span></td>` +
      `<td>${p.peakArea}</td>`;
    tr.addEventListener('click', () => selectPore(p.id));
    frag.appendChild(tr);
  }
  els.ledgerBody.appendChild(frag);
}

els.filterRow.addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  state.filter = chip.dataset.filter;
  [...els.filterRow.children].forEach((c) => c.classList.toggle('active', c === chip));
  renderLedger();
});

async function selectPore(id) {
  state.selected = id;
  renderLedger();
  highlightSelected();
  try {
    const res = await send({ kind: 'poreDetail', poreId: id, expect: 'poreDetail' });
    renderDetail(res.pore);
  } catch (err) { toast(err.message, true); }
}

function highlightSelected() {
  // Re-tint: draw overlay then overlay a bright outline color on the picked
  // pore by scanning the pore map. Done on a fresh ImageData copy.
  if (!state.overlay || state.selected == null) return;
  const img = new ImageData(
    new Uint8ClampedArray(state.overlay), state.width, state.height);
  const id = state.selected;
  for (let i = 0; i < state.poreMap.length; i++) {
    if (state.poreMap[i] !== id) continue;
    const o = i * 4;
    img.data[o] = 255; img.data[o + 1] = 214; img.data[o + 2] = 0; img.data[o + 3] = 235;
  }
  els.view.getContext('2d').putImageData(img, 0, 0);
}

function renderDetail(p) {
  const s = poreState(p);
  const reason = p.deathReason === 'border' ? '连通图像边界'
    : p.deathReason === 'mask-gap' ? '连通掩膜缺口' : '–';
  els.detail.classList.add('open');
  els.detail.innerHTML =
    `<h3><span class="dot" style="background:${poreColor(p.id)}"></span>孔 #${p.id}
       <span class="state-pill state-${s}">${stateLabel(s)}</span></h3>
     <div class="grid2">
       <div class="kv"><span class="k">出生灰度级</span><span class="v">${p.birthLevel}（第 ${p.birthLevelIndex} 级）</span></div>
       <div class="kv"><span class="k">出生坐标 (行,列)</span><span class="v">(${p.birthRow}, ${p.birthCol})</span></div>
       <div class="kv"><span class="k">峰值面积 / 格</span><span class="v">${p.peakArea}</span></div>
       <div class="kv"><span class="k">终态</span><span class="v">${stateLabel(s)}</span></div>
       ${p.absorbedBy !== null ? `<div class="kv"><span class="k">吞并去向</span><span class="v">并入孔 #${p.absorbedBy} @ 灰度 ${p.absorbedAtLevel}</span></div>` : ''}
       ${p.deathLevel !== null ? `<div class="kv"><span class="k">外终止灰度 / 原因</span><span class="v">${p.deathLevel} / ${reason}</span></div>` : ''}
     </div>
     <div class="jump-row">
       <button data-jump="birth">跳到出生级</button>
       <button data-jump="death" ${p.deathLevel === null ? 'disabled' : ''}>跳到死亡前一级</button>
       <button data-jump="absorb" ${p.absorbedBy === null ? 'disabled' : ''}>跳到吞并前一级</button>
     </div>`;

  els.detail.querySelectorAll('[data-jump]').forEach((btn) => {
    btn.addEventListener('click', () => jumpPore(p, btn.dataset.jump));
  });
}

function jumpPore(p, where) {
  let target;
  if (where === 'birth') target = p.birthLevelIndex;
  else if (where === 'death') target = Math.max(0, p.deathLevelIndex - 1);
  else target = Math.max(0, p.absorbedAtLevelIndex - 1);
  els.threshold.value = target;
  state.currentUpTo = target;
  requestFrame();
}

// ---------------------------------------------------------------- CSV export

els.exportBtn.addEventListener('click', async () => {
  try {
    const res = await send({ kind: 'csv', expect: 'csv' });
    const names = {
      ledger: 'pore-ledger.csv',
      births: 'pore-births.csv',
      deaths: 'pore-deaths.csv',
      absorbs: 'pore-absorbs.csv',
      external: 'pore-external-terminations.csv',
    };
    for (const [key, csv] of Object.entries(res.tables)) {
      downloadCsv(names[key], csv);
      await new Promise((r) => setTimeout(r, 150));
    }
    toast('已导出 5 个 CSV（总台账、出生、死亡、吞并、外终止）');
  } catch (err) { toast(err.message, true); }
});

function downloadCsv(filename, text) {
  const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------- theme

const themeBtn = $('theme-toggle');
try {
  const saved = localStorage.getItem('pore-theme');
  if (saved) document.documentElement.dataset.theme = saved;
} catch { /* storage may be unavailable */ }
themeBtn.addEventListener('click', () => {
  const cur = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = cur;
  try { localStorage.setItem('pore-theme', cur); } catch { /* ignore */ }
});
