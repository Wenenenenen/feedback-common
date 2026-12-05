import { replay, stateAt } from './engine.mjs';

const ROW_H = 38;
const $ = (sel) => document.querySelector(sel);

const els = {
  fileInputs: [$('#file-input'), $('#file-input-2')],
  loadSample: $('#load-sample'), loadSample2: $('#load-sample-2'),
  exportCoords: $('#export-coords'), exportEvictions: $('#export-evictions'),
  stats: $('#stats'), main: $('#main'), empty: $('#empty'),
  statCanvas: $('#stat-canvas'), statOps: $('#stat-ops'),
  statDirect: $('#stat-direct'), statRepack: $('#stat-repack'),
  statEvict: $('#stat-evict'), statFailed: $('#stat-failed'), statResident: $('#stat-resident'),
  opList: $('#op-list'), filterId: $('#filter-id'), filterResult: $('#filter-result'),
  visibleCount: $('#visible-count'),
  prevFail: $('#prev-fail'), nextFail: $('#next-fail'),
  slider: $('#timeline-slider'), pos: $('#timeline-pos'),
  first: $('#step-first'), prev: $('#step-prev'), next: $('#step-next'), last: $('#step-last'),
  canvas: $('#atlas'), tooltip: $('#tooltip'),
  detail: $('#detail'), lru: $('#lru-list'),
  loading: $('#loading'), loadingText: $('#loading-text'),
  globalError: $('#global-error'),
};

const state = {
  result: null,        // replay() 结果
  current: -1,         // 当前查看的指令序号（-1 表示初始空画布）
  visible: [],         // 通过过滤的指令序号
  filtered: false,
};

// ---------- 文件载入 ----------
els.fileInputs.forEach((input) => input.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) readFile(file);
  input.value = '';
}));
els.loadSample.addEventListener('click', loadSample);
els.loadSample2.addEventListener('click', loadSample);
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer.files?.[0];
  if (file) readFile(file);
});

async function readFile(file) {
  showError('');
  try {
    const text = await file.text();
    let json;
    try { json = JSON.parse(text); }
    catch { throw new Error('文件不是合法 JSON'); }
    await runReplay(json, file.name);
  } catch (err) {
    showError(err.message || String(err));
  }
}

async function loadSample() {
  showError('');
  try {
    const resp = await fetch('./samples/portrait-atlas.json');
    if (!resp.ok) throw new Error(`无法读取样例（HTTP ${resp.status}）。请用本地服务器打开，例如 python3 -m http.server`);
    const json = await resp.json();
    await runReplay(json, 'samples/portrait-atlas.json');
  } catch (err) {
    showError(err.message || String(err));
  }
}

function showError(msg) {
  els.globalError.hidden = !msg;
  els.globalError.textContent = msg;
}

// 分块执行回放，2 万条全量在浏览器约 4 秒，拆成微任务块以展示进度
function runReplay(input, label) {
  return new Promise((resolve, reject) => {
    if (!input || !Number.isInteger(input.width) || !Number.isInteger(input.height)) {
      reject(new Error('JSON 缺少合法的 width / height')); return;
    }
    if (!Array.isArray(input.ops)) {
      reject(new Error('JSON 缺少 ops 数组')); return;
    }
    els.loading.hidden = false;
    els.loadingText.textContent = `回放中… 0 / ${Math.min(input.ops.length, 20000)}`;
    // 让遮罩先绘制一帧再执行重活
    requestAnimationFrame(() => setTimeout(() => {
      try {
        const result = replay(input, { maxOps: 20000, checkpointEvery: 256 });
        state.result = result;
        state.current = result.records.length - 1;
        state.visible = result.records.map((_, i) => i);
        state.filtered = false;
        els.loadingText.textContent = '渲染界面…';
        requestAnimationFrame(() => {
          bootUI(label);
          els.loading.hidden = true;
          resolve();
        });
      } catch (err) {
        els.loading.hidden = true;
        reject(err);
      }
    }, 30));
  });
}

// ---------- 启动 UI ----------
function bootUI(label) {
  const r = state.result;
  els.empty.hidden = true;
  els.stats.hidden = false;
  els.main.hidden = false;
  els.exportCoords.disabled = false;
  els.exportEvictions.disabled = false;

  const counts = { direct: 0, repack: 0, evict: 0, failed: 0 };
  for (const rec of r.records) {
    if (!rec.ok) counts.failed++;
    else if (rec.mode === 'direct') counts.direct++;
    else if (rec.mode === 'repack') counts.repack++;
    else if (rec.mode?.startsWith('evict')) counts.evict++;
  }
  els.statCanvas.textContent = `${r.width}×${r.height}`;
  els.statOps.textContent = r.truncated
    ? `${r.records.length}（共 ${r.totalOps}，已截断）` : `${r.records.length}`;
  els.statDirect.textContent = counts.direct;
  els.statRepack.textContent = counts.repack;
  els.statEvict.textContent = counts.evict;
  els.statFailed.textContent = counts.failed;
  updateResidentStat();

  els.slider.max = String(r.records.length - 1);
  els.slider.min = '0';
  els.slider.value = String(Math.max(0, state.current));
  document.title = `头像图集驻留回放 — ${label}`;

  applyFilter(false);
  renderAll();
}

function updateResidentStat() {
  const engine = stateAt(state.result, state.current);
  els.statResident.textContent = `${engine.blocks.size} 块 / ${engine.usedArea} 格`;
}

// ---------- 过滤 ----------
els.filterId.addEventListener('input', () => applyFilter(true));
els.filterResult.addEventListener('change', () => applyFilter(true));

function applyFilter(resetView) {
  const r = state.result;
  const idq = els.filterId.value.trim();
  const kind = els.filterResult.value;
  state.visible = [];
  for (let i = 0; i < r.records.length; i++) {
    const rec = r.records[i];
    if (idq && String(rec.id) !== idq) continue;
    if (kind === 'ok' && !rec.ok) continue;
    if (kind === 'fail' && rec.ok) continue;
    if (kind === 'evict' && !(rec.mode?.startsWith('evict'))) continue;
    if (kind === 'repack' && rec.mode !== 'repack' && rec.mode !== 'evict-repack') continue;
    state.visible.push(i);
  }
  state.filtered = idq !== '' || kind !== 'all';
  els.visibleCount.textContent = `显示 ${state.visible.length} / ${r.records.length}`;
  els.opList.style.height = `${state.visible.length * ROW_H}px`;
  renderOpList();
  if (resetView && state.visible.length) selectIndex(state.visible[0], false);
}

// ---------- 虚拟指令列表 ----------
els.opList.addEventListener('scroll', () => renderOpList());

function renderOpList() {
  const r = state.result;
  const scrollTop = els.opList.scrollTop;
  const viewH = els.opList.clientHeight;
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - 6);
  const end = Math.min(state.visible.length, Math.ceil((scrollTop + viewH) / ROW_H) + 6);

  const frag = document.createDocumentFragment();
  for (let vi = start; vi < end; vi++) {
    const i = state.visible[vi];
    const rec = r.records[i];
    const row = document.createElement('div');
    row.className = 'op-row' + (i === state.current ? ' active' : '');
    row.style.transform = `translateY(${vi * ROW_H}px)`;
    row.dataset.index = String(i);

    const idx = document.createElement('span'); idx.className = 'idx'; idx.textContent = `#${i}`;
    const name = document.createElement('span');
    name.className = 'opname' + (rec.ok ? '' : ' fail-text');
    name.textContent = rec.op;
    const id = document.createElement('span'); id.className = 'opid';
    id.textContent = rec.op === 'load'
      ? `${rec.id}（${rec.w}×${rec.h}）` : String(rec.id);
    const badge = document.createElement('span');
    badge.className = `badge ${rec.mode ?? rec.op}`;
    badge.textContent = rec.ok ? (rec.mode ?? rec.op) : '失败';

    row.append(idx, name, id, badge);
    row.addEventListener('click', () => selectIndex(i, true));
    frag.appendChild(row);
  }
  els.opList.replaceChildren(frag);
}

function scrollActiveIntoView() {
  const vi = state.visible.indexOf(state.current);
  if (vi < 0) return;
  const top = vi * ROW_H;
  const bottom = top + ROW_H;
  if (top < els.opList.scrollTop) els.opList.scrollTop = top;
  else if (bottom > els.opList.scrollTop + els.opList.clientHeight) {
    els.opList.scrollTop = bottom - els.opList.clientHeight;
  }
}

// ---------- 选择 / 时间轴 ----------
function selectIndex(i, scroll) {
  const n = state.result.records.length;
  state.current = Math.max(-1, Math.min(i, n - 1));
  els.slider.value = String(Math.max(0, state.current));
  if (scroll) scrollActiveIntoView();
  renderAll();
}

els.slider.addEventListener('input', () => selectIndex(Number(els.slider.value), false));
els.first.addEventListener('click', () => selectIndex(-1, true));
els.prev.addEventListener('click', () => selectIndex(state.current - 1, true));
els.next.addEventListener('click', () => selectIndex(state.current + 1, true));
els.last.addEventListener('click', () => selectIndex(state.result.records.length - 1, true));
document.addEventListener('keydown', (e) => {
  if (state.result === null) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT') return;
  if (e.key === 'ArrowLeft') selectIndex(state.current - 1, true);
  if (e.key === 'ArrowRight') selectIndex(state.current + 1, true);
});

els.prevFail.addEventListener('click', () => jumpFail(-1));
els.nextFail.addEventListener('click', () => jumpFail(1));
function jumpFail(dir) {
  const recs = state.result.records;
  for (let i = state.current + dir; i >= 0 && i < recs.length; i += dir) {
    if (!recs[i].ok) { selectIndex(i, true); return; }
  }
}

// ---------- Canvas 渲染 ----------
function renderCanvas() {
  const r = state.result;
  const i = state.current;
  const engine = stateAt(r, i);
  const canvas = els.canvas;
  const ctx = canvas.getContext('2d');

  const cssSize = Math.min(els.canvas.parentElement.clientWidth - 4, 720);
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = `${cssSize}px`;
  canvas.style.height = `${cssSize}px`;
  canvas.width = Math.round(cssSize * dpr);
  canvas.height = Math.round(cssSize * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssSize, cssSize);

  const pad = 24;
  const cell = (cssSize - pad * 2) / r.width;
  const gridH = cell * r.height;
  const ox = pad, oy = pad;

  // 背景
  ctx.fillStyle = getCss('--panel-2');
  ctx.fillRect(ox, oy, cell * r.width, gridH);

  // 网格线
  ctx.strokeStyle = getCss('--grid');
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= r.width; x++) {
    ctx.moveTo(ox + x * cell + .5, oy);
    ctx.lineTo(ox + x * cell + .5, oy + gridH);
  }
  for (let y = 0; y <= r.height; y++) {
    ctx.moveTo(ox, oy + y * cell + .5);
    ctx.lineTo(ox + cell * r.width, oy + y * cell + .5);
  }
  ctx.stroke();
  ctx.strokeStyle = getCss('--grid-strong');
  ctx.strokeRect(ox + .5, oy + .5, cell * r.width - 1, gridH - 1);

  const rec = i >= 0 ? r.records[i] : null;
  const newId = rec?.ok && rec.op === 'load' ? rec.id : null;
  const movedIds = new Set(Object.keys(rec?.moved ?? {}));
  const removedIds = new Set();
  if (rec && (rec.op === 'remove' || rec.mode?.startsWith('evict'))) {
    if (rec.op === 'remove') removedIds.add(rec.id);
    for (const b of rec.evicted ?? []) removedIds.add(b.id);
  }

  // 淘汰/删除的幽灵块：画在底层（取上一时刻位置）
  if (removedIds.size) {
    const prev = stateAt(r, i - 1);
    for (const b of prev.blocks.values()) {
      if (!removedIds.has(String(b.id)) && !removedIds.has(b.id)) continue;
      drawBlock(ctx, b, cell, ox, oy, 'ghost');
    }
  }

  // 当前块
  for (const b of engine.blocks.values()) {
    let kind = 'normal';
    if (b.locked) kind = 'locked';
    if (String(b.id) === String(newId)) kind = 'new';
    else if (movedIds.has(String(b.id))) kind = 'moved';
    drawBlock(ctx, b, cell, ox, oy, kind);
  }

  // 坐标轴标注
  ctx.fillStyle = getCss('--muted');
  ctx.font = '10px -apple-system, sans-serif';
  ctx.textAlign = 'center';
  for (let x = 0; x < r.width; x += Math.max(1, Math.ceil(r.width / 16))) {
    ctx.fillText(String(x), ox + (x + .5) * cell, oy - 8);
  }
  ctx.textAlign = 'right';
  for (let y = 0; y < r.height; y += Math.max(1, Math.ceil(r.height / 16))) {
    ctx.fillText(String(y), ox - 6, oy + (y + .5) * cell + 3);
  }

  els.pos.textContent = `${i < 0 ? '初始' : '#' + i} / ${r.records.length - 1}`;
  bindTooltip(engine, cell, ox, oy, rec);
}

function drawBlock(ctx, b, cell, ox, oy, kind) {
  const x = ox + b.x * cell, y = oy + b.y * cell, w = b.w * cell, h = b.h * cell;
  const styles = {
    normal: ['--block', '--block-stroke'],
    locked: ['--locked', '--locked-stroke'],
    new:    ['--new', '--new'],
    moved:  ['--moved', '--moved'],
    ghost:  [null, '--danger'],
  };
  const [fill, stroke] = styles[kind];
  if (kind === 'ghost') {
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = getCss(stroke);
    ctx.globalAlpha = .8;
    ctx.strokeRect(x + 2, y + 2, w - 4, h - 4);
    ctx.restore();
    labelBlock(ctx, b, x, y, w, h, cell, '--danger');
    return;
  }
  ctx.fillStyle = getCss(fill);
  ctx.fillRect(x + 1, y + 1, w - 2, h - 2);
  ctx.strokeStyle = getCss(stroke);
  ctx.lineWidth = b.locked ? 2.2 : 1.2;
  ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
  if (b.locked) {
    ctx.save();
    ctx.fillStyle = getCss('--locked-stroke');
    const r = Math.min(9, cell * .28);
    const lx = x + w - r - 5, ly = y + 5;
    ctx.beginPath();
    ctx.arc(lx, ly + r * .5, r * .55, Math.PI, 0);
    ctx.strokeStyle = getCss('--locked-stroke');
    ctx.lineWidth = 1.6; ctx.stroke();
    ctx.fillRect(lx - r * .55, ly + r * .45, r * 1.1, r * .9);
    ctx.restore();
  }
  labelBlock(ctx, b, x, y, w, h, cell);
}

function labelBlock(ctx, b, x, y, w, h, cell, colorVar) {
  if (cell < 14) return;
  const fs = Math.min(13, Math.max(9, cell * .42));
  ctx.font = `650 ${fs}px -apple-system, sans-serif`;
  ctx.fillStyle = colorVar ? getCss(colorVar) : 'rgba(255,255,255,.92)';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  const text = String(b.id);
  const tx = x + 5, ty = y + 4;
  if (!colorVar) {
    // 深色文字适配浅色块：用半透明遮罩保证可读
    const metrics = ctx.measureText(text);
    ctx.fillStyle = 'rgba(15,20,32,.35)';
    ctx.fillRect(tx - 2, ty - 1, metrics.width + 4, fs + 2);
    ctx.fillStyle = '#fff';
  }
  ctx.fillText(text, tx, ty);
}

function bindTooltip(engine, cell, ox, oy, rec) {
  const canvas = els.canvas;
  canvas.onmousemove = (e) => {
    const rect = canvas.getBoundingClientRect();
    const gx = Math.floor((e.clientX - rect.left - ox) / cell);
    const gy = Math.floor((e.clientY - rect.top - oy) / cell);
    const hit = [...engine.blocks.values()].find(
      (b) => gx >= b.x && gx < b.x + b.w && gy >= b.y && gy < b.y + b.h,
    );
    if (!hit) { els.tooltip.hidden = true; return; }
    els.tooltip.hidden = false;
    els.tooltip.textContent =
      `id ${hit.id}  ${hit.w}×${hit.h}\n位置 (${hit.x}, ${hit.y})\n` +
      `锁定: ${hit.locked ? '是' : '否'}  最近使用 #${hit.lastUsed}`;
    els.tooltip.style.left = `${e.clientX - rect.left + 14}px`;
    els.tooltip.style.top = `${e.clientY - rect.top + 14}px`;
  };
  canvas.onmouseleave = () => { els.tooltip.hidden = true; };
  void rec;
}

function getCss(varName) {
  return getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
}

// ---------- 详情面板 ----------
function renderDetail() {
  const r = state.result;
  const i = state.current;
  if (i < 0) {
    els.detail.innerHTML = '<h3>初始状态</h3><p style="color:var(--muted)">画布为空，尚未执行任何指令。</p>';
    return;
  }
  const rec = r.records[i];
  const op = r.ops[i];
  const rows = [];
  rows.push(kv('指令序号', `#${i}`));
  rows.push(kv('类型', rec.op));
  rows.push(kv('id', String(rec.id)));
  if (rec.op === 'load') rows.push(kv('尺寸', `${rec.w} × ${rec.h}`));
  if ('on' in op) rows.push(kv('锁/解锁', op.on === false ? '解锁' : '加锁'));

  let head;
  if (!rec.ok) {
    head = `<h3 class="fail-text">执行失败</h3><div class="fail-box">${escapeHtml(rec.reason)}</div>`;
    if (rec.attemptedEvictions?.length) {
      rows.push(`<div class="section-title">试删后已回滚的块</div>` +
        rec.attemptedEvictions.map((id) => `<div class="evict-item">id ${escapeHtml(String(id))}</div>`).join(''));
    }
  } else {
    head = `<h3>执行成功</h3>`;
    if (rec.mode) rows.push(kv('装入方式', modeText(rec.mode)));
    if (rec.placed) rows.push(kv('落点', `(${rec.placed.x}, ${rec.placed.y})`));
    if (rec.op === 'lock') rows.push(kv('当前锁定', rec.locked ? '是' : '否'));
    if (rec.op === 'remove') rows.push(kv('释放区域', `(${rec.freed.x}, ${rec.freed.y}) ${rec.freed.w}×${rec.freed.h}${rec.locked ? '（锁块显式删除）' : ''}`));

    const moveEntries = Object.entries(rec.moved ?? {});
    if (moveEntries.length) {
      rows.push('<div class="section-title">移动块（锁块不在其中）</div>');
      for (const [id, m] of moveEntries) {
        rows.push(`<div class="move-item">id ${escapeHtml(id)}：(${m.from.x}, ${m.from.y}) → (${m.to.x}, ${m.to.y})</div>`);
      }
    }
    if (rec.evicted?.length) {
      rows.push('<div class="section-title">本次淘汰（LRU 顺序）</div>');
      for (const b of rec.evicted) {
        rows.push(`<div class="evict-item">id ${escapeHtml(String(b.id))} ${b.w}×${b.h}，原位置 (${b.x}, ${b.y})，最近使用 #${b.lastUsed}</div>`);
      }
    }
  }
  els.detail.innerHTML = head + '<dl class="kv">' + rows.join('') + '</dl>';
}

function modeText(mode) {
  return {
    direct: '直放（原布局不动）',
    repack: '重排（副本试排成功后提交）',
    'evict-direct': '淘汰后直放',
    'evict-repack': '淘汰后重排',
  }[mode] ?? mode;
}
function kv(k, v) { return `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`; }
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- LRU 面板 ----------
function renderLru() {
  const engine = stateAt(state.result, state.current);
  const all = [...engine.blocks.values()]
    .sort((a, b) => (a.lastUsed !== b.lastUsed
      ? a.lastUsed - b.lastUsed
      : compareId(a.id, b.id)));
  if (!all.length) {
    els.lru.innerHTML = '<p style="color:var(--muted)">画布为空</p>';
    return;
  }
  els.lru.innerHTML = all.map((b, rank) => `
    <div class="lru-row">
      <span class="lru-rank">${rank + 1}</span>
      <span class="lru-id">${escapeHtml(String(b.id))}</span>
      <span class="lru-meta">${b.w}×${b.h} · #${b.lastUsed}</span>
      ${b.locked ? '<span class="lock-flag">🔒 不参与淘汰</span>' : ''}
    </div>`).join('');
}

function compareId(a, b) {
  const na = typeof a === 'number', nb = typeof b === 'number';
  if (na && nb) return a - b;
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

// ---------- 导出 ----------
els.exportCoords.addEventListener('click', () => {
  const r = state.result;
  const engine = stateAt(r, state.current);
  const payload = {
    source: 'portrait-atlas-replay',
    exportedAtIndex: state.current,
    width: r.width, height: r.height,
    usedArea: engine.usedArea,
    blocks: engine.snapshot().blocks,
  };
  download(`atlas-coords-${state.current < 0 ? 'initial' : state.current}.json`,
    JSON.stringify(payload, null, 2), 'application/json');
});

els.exportEvictions.addEventListener('click', () => {
  const r = state.result;
  const header = 'op_index,new_id,mode,placed_x,placed_y,evicted_id,evicted_w,evicted_h,evicted_x,evicted_y,last_used';
  const lines = [header];
  for (const entry of r.evictionLog) {
    for (const b of entry.evicted) {
      lines.push([
        entry.index, entry.newId, entry.mode,
        entry.placed.x, entry.placed.y,
        b.id, b.w, b.h, b.x, b.y, b.lastUsed,
      ].join(','));
    }
  }
  download('atlas-evictions.csv', lines.join('\n'), 'text/csv');
});

function download(name, content, mime) {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- 统一渲染 ----------
function renderAll() {
  renderOpList();
  renderCanvas();
  renderDetail();
  renderLru();
  updateResidentStat();
}

window.addEventListener('resize', () => { if (state.result) renderCanvas(); });
