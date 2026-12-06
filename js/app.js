// 页面逻辑：加载/调参/重算/渲染/导出。计算全部在 js/engine.js 中完成。

import { conform } from './engine.js';
import { formatTC } from './timecode.js';

const $ = (id) => document.getElementById(id);
const els = {
  exampleSelect: $('exampleSelect'),
  fileInput: $('fileInput'),
  pasteToggleBtn: $('pasteToggleBtn'),
  pastePanel: $('pastePanel'),
  pasteArea: $('pasteArea'),
  pasteLoadBtn: $('pasteLoadBtn'),
  handleInput: $('handleInput'),
  gapInput: $('gapInput'),
  recomputeBtn: $('recomputeBtn'),
  exportBtn: $('exportBtn'),
  status: $('status'),
  errorPanel: $('errorPanel'),
  trackLabels: $('trackLabels'),
  timelineScroll: $('timelineScroll'),
  timelineSpacer: $('timelineSpacer'),
  canvas: $('timelineCanvas'),
  zoomSlider: $('zoomSlider'),
  shortageTable: $('shortageTable').querySelector('tbody'),
  pullTable: $('pullTable').querySelector('tbody'),
  shortageCount: $('shortageCount'),
  pullCount: $('pullCount'),
  tooltip: $('tooltip'),
};

const RULER_H = 26;
const ROW_H = 34;
const PALETTE = ['#4da3ff', '#4dd08a', '#ffb84d', '#c792ea', '#ff7a93', '#5ad4d0', '#d8e06c', '#f78c6c', '#82aaff', '#addb67', '#ffcb6b', '#89ddff'];

let currentInput = null;
let result = null;
let reelFps = new Map();
let reelColors = new Map();
let rowItems = []; // 每轨按 tin 排序的显示项
let nominalFps = 24;

function setStatus(msg) { els.status.textContent = msg; }

function loadInput(obj, sourceName) {
  currentInput = obj;
  reelFps = new Map((obj.reels || []).map((r) => [r.id, r.fps]));
  if (Number.isInteger(obj.default_handle_frames)) els.handleInput.value = obj.default_handle_frames;
  if (Number.isInteger(obj.default_gap_merge)) els.gapInput.value = obj.default_gap_merge;
  setStatus(`${sourceName} 已加载，重算中…`);
  recompute();
}

function recompute() {
  if (!currentInput) { setStatus('请先加载时间线 JSON'); return; }
  const handleFrames = Number(els.handleInput.value);
  const gapMerge = Number(els.gapInput.value);
  const t0 = performance.now();
  result = conform(currentInput, { handleFrames, gapMerge });
  const ms = performance.now() - t0;
  renderErrors();
  if (!result.ok) {
    renderEmpty();
    setStatus(`校验失败：${result.errors.length} 个错误`);
    els.exportBtn.disabled = true;
    return;
  }
  nominalFps = { '24': 24, '25': 25, '29.97_df': 30, '29.97_ndf': 30, '30': 30 }[result.targetFps] || 24;
  buildRows();
  renderTables();
  layoutTimeline();
  els.exportBtn.disabled = false;
  const s = result.stats;
  setStatus(`原子片段 ${s.atoms} · 完全遮挡 ${s.fullyOccluded} · 短缺 ${s.shortageCount} · 拉片 ${s.pullCount} 段 · 重算 ${ms.toFixed(0)} ms`);
}

// ---------- 错误 ----------
function renderErrors() {
  if (result.ok) { els.errorPanel.classList.add('hidden'); els.errorPanel.innerHTML = ''; return; }
  els.errorPanel.classList.remove('hidden');
  els.errorPanel.innerHTML = `<b>输入被拒收（${result.errors.length} 个错误）：</b>` + result.errors
    .map((e) => `<div class="err-item"><span class="err-code">[${e.code}]</span>${escapeHtml(e.message)}` +
      (e.ids && e.ids.length ? `<span class="err-ids">涉及: ${e.ids.map(escapeHtml).join(', ')}</span>` : '') + '</div>')
    .join('');
}

function renderEmpty() {
  rowItems = [];
  els.trackLabels.innerHTML = '';
  els.shortageTable.innerHTML = '';
  els.pullTable.innerHTML = '';
  els.shortageCount.textContent = '';
  els.pullCount.textContent = '';
  const ctx = els.canvas.getContext('2d');
  els.canvas.width = els.timelineScroll.clientWidth;
  els.canvas.height = 120;
  ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
  ctx.fillStyle = '#8b94a3';
  ctx.font = '13px sans-serif';
  ctx.fillText('无可显示的时间线', 16, 40);
  els.timelineSpacer.style.width = '1px';
}

// ---------- 表格 ----------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderTables() {
  els.shortageCount.textContent = result.shortages.length ? `（${result.shortages.length} 项）` : '（无）';
  els.shortageTable.innerHTML = result.shortages.map((s) => {
    const fps = reelFps.get(s.reel_id) || result.targetFps;
    return `<tr class="shortage-row"><td class="mono">${escapeHtml(s.clip_id)}</td><td>${escapeHtml(s.reel_id)}</td>` +
      `<td class="num">${s.head_short}</td><td class="num">${s.tail_short}</td>` +
      `<td class="mono">${s.req_in} (${formatTC(s.req_in, fps)})</td>` +
      `<td class="mono">${s.req_out} (${formatTC(s.req_out, fps)})</td></tr>`;
  }).join('') || '<tr><td colspan="6" class="empty-note">无短缺</td></tr>';

  els.pullCount.textContent = `（${result.pullList.length} 段）`;
  els.pullTable.innerHTML = result.pullList.map((p) =>
    `<tr><td>${escapeHtml(p.reel_id)}</td><td class="num">${p.in_frame}</td><td class="num">${p.out_frame}</td>` +
    `<td class="mono">${p.in_tc}</td><td class="mono">${p.out_tc}</td>` +
    `<td class="mono">${p.source_clips.map(escapeHtml).join(', ')}</td></tr>`).join('');
}

// ---------- 时间线 ----------
function reelColor(reelId) {
  if (!reelColors.has(reelId)) reelColors.set(reelId, PALETTE[reelColors.size % PALETTE.length]);
  return reelColors.get(reelId);
}

function buildRows() {
  const nTracks = result.display.trackIds.length;
  rowItems = Array.from({ length: nTracks }, () => []);
  for (const it of result.display.items) {
    if (it.track >= 0 && it.track < nTracks) rowItems[it.track].push(it);
  }
  for (const row of rowItems) row.sort((a, b) => a.tin - b.tin);
  // 轨道标签（含标尺占位）
  let html = `<div class="label" style="height:${RULER_H}px"></div>`;
  for (let i = nTracks - 1; i >= 0; i--) {
    html += `<div class="label" style="height:${ROW_H}px">${escapeHtml(result.display.trackIds[i])}</div>`;
  }
  els.trackLabels.innerHTML = html;
}

function pxPerFrame() {
  const dur = Math.max(result.display.duration, 1);
  const fit = (els.timelineScroll.clientWidth - 4) / dur;
  return fit * Number(els.zoomSlider.value);
}

function layoutTimeline() {
  if (!result || !result.ok) return;
  const ppf = pxPerFrame();
  const totalW = Math.max(1, Math.ceil(result.display.duration * ppf));
  els.timelineSpacer.style.width = `${totalW}px`;
  drawTimeline();
}

function drawTimeline() {
  if (!result || !result.ok) return;
  const scroll = els.timelineScroll;
  const viewW = scroll.clientWidth;
  const nTracks = result.display.trackIds.length;
  const height = RULER_H + nTracks * ROW_H;
  const canvas = els.canvas;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(viewW * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.style.width = `${viewW}px`;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  const ppf = pxPerFrame();
  const x0 = scroll.scrollLeft;
  const x1 = x0 + viewW;
  const f0 = x0 / ppf;
  const f1 = x1 / ppf;

  // 背景
  ctx.fillStyle = '#14171c';
  ctx.fillRect(0, 0, viewW, height);

  // 标尺
  ctx.fillStyle = '#1c2129';
  ctx.fillRect(0, 0, viewW, RULER_H);
  const step = chooseTickStep(ppf);
  ctx.font = '10px monospace';
  ctx.textBaseline = 'middle';
  const firstTick = Math.max(0, Math.floor(f0 / step) * step);
  for (let f = firstTick; f <= f1 + step; f += step) {
    const x = Math.round(f * ppf - x0) + 0.5;
    ctx.strokeStyle = '#2c333f';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
    ctx.fillStyle = '#8b94a3';
    ctx.fillText(formatTC(BigInt(Math.round(f)), result.targetFps), x + 3, RULER_H / 2);
  }

  // 轨道行（索引 0 在最下）
  for (let t = 0; t < nTracks; t++) {
    const rowTop = RULER_H + (nTracks - 1 - t) * ROW_H;
    ctx.fillStyle = t % 2 ? '#181d24' : '#161a21';
    ctx.fillRect(0, rowTop, viewW, ROW_H);
    ctx.strokeStyle = '#2c333f';
    ctx.beginPath();
    ctx.moveTo(0, rowTop + 0.5);
    ctx.lineTo(viewW, rowTop + 0.5);
    ctx.stroke();

    const items = rowItems[t];
    // 二分找第一个 tout >= f0 的项
    let lo = 0, hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].tout >= f0) hi = mid; else lo = mid + 1;
    }
    for (let i = lo; i < items.length; i++) {
      const it = items[i];
      if (it.tin > f1) break;
      drawItem(ctx, it, rowTop, ppf, x0);
    }
  }
}

function drawItem(ctx, it, rowTop, ppf, x0) {
  const pad = 4;
  const h = ROW_H - pad * 2;
  const y = rowTop + pad;
  const color = reelColor(it.reelId);
  // 底层：整个活跃区间（被遮挡部分最终呈现为这个暗色）
  const bx = it.tin * ppf - x0;
  const bw = Math.max(1, (it.tout - it.tin) * ppf);
  ctx.fillStyle = '#3a4150';
  ctx.fillRect(bx, y, bw, h);
  // 可见段
  for (const v of it.visible) {
    const vx = v.tin * ppf - x0;
    const vw = Math.max(1, (v.tout - v.tin) * ppf);
    ctx.globalAlpha = it.transparent ? 0.45 : 1;
    ctx.fillStyle = color;
    ctx.fillRect(vx, y, vw, h);
    ctx.globalAlpha = 1;
    if (it.transparent) {
      ctx.strokeStyle = color;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(vx + 0.5, y + 0.5, vw - 1, h - 1);
      ctx.setLineDash([]);
    }
    if (v.shortage) {
      ctx.strokeStyle = '#ff5d5d';
      ctx.lineWidth = 2;
      ctx.strokeRect(vx + 1, y + 1, Math.max(1, vw - 2), h - 2);
      ctx.lineWidth = 1;
    }
  }
  // 片段名（空间足够时）
  if (bw > 40) {
    ctx.fillStyle = '#e8edf4';
    ctx.font = '10px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.save();
    ctx.beginPath();
    ctx.rect(bx, y, bw, h);
    ctx.clip();
    ctx.fillText(it.path, bx + 3, y + h / 2);
    ctx.restore();
  }
}

function chooseTickStep(ppf) {
  const candidates = [1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];
  for (const sec of candidates) {
    if (sec * nominalFps * ppf >= 90) return sec * nominalFps;
  }
  return 3600 * nominalFps;
}

// ---------- 悬停提示 ----------
function onHover(ev) {
  if (!result || !result.ok) return;
  const rect = els.canvas.getBoundingClientRect();
  const y = ev.clientY - rect.top;
  const nTracks = result.display.trackIds.length;
  if (y < RULER_H || y >= RULER_H + nTracks * ROW_H) { hideTooltip(); return; }
  const track = nTracks - 1 - Math.floor((y - RULER_H) / ROW_H);
  const ppf = pxPerFrame();
  const f = (els.timelineScroll.scrollLeft + (ev.clientX - rect.left)) / ppf;
  const items = rowItems[track] || [];
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].tout >= f) hi = mid; else lo = mid + 1;
  }
  const it = items[lo];
  if (!it || it.tin > f || f >= it.tout) { hideTooltip(); return; }
  const fps = reelFps.get(it.reelId) || result.targetFps;
  const visRows = it.visible.map((v) => {
    const visTc = `${formatTC(BigInt(Math.round(v.tin)), result.targetFps)}→${formatTC(BigInt(Math.round(v.tout)), result.targetFps)}`;
    const reqTc = `源 [${v.reqIn}, ${v.reqOut}) = ${formatTC(BigInt(v.reqIn), fps)}→${formatTC(BigInt(v.reqOut), fps)}`;
    return `<div class="t-row">可见 ${visTc} · ${reqTc}${v.shortage ? ' <span class="t-short">短缺</span>' : ''}</div>`;
  }).join('');
  els.tooltip.innerHTML =
    `<div class="t-title">${escapeHtml(it.path)} <span class="t-row">@ ${escapeHtml(it.reelId)}</span></div>` +
    `<div class="t-row">时间线 [${formatTC(BigInt(Math.round(it.tin)), result.targetFps)} → ${formatTC(BigInt(Math.round(it.tout)), result.targetFps)})` +
    `${it.transparent ? ' · 转场/透明（不遮挡）' : ''}</div>` +
    (visRows || '<div class="t-row">完全被上层遮挡</div>');
  els.tooltip.classList.remove('hidden');
  const tw = els.tooltip.offsetWidth;
  els.tooltip.style.left = `${Math.min(ev.clientX + 12, window.innerWidth - tw - 8)}px`;
  els.tooltip.style.top = `${ev.clientY + 14}px`;
}
function hideTooltip() { els.tooltip.classList.add('hidden'); }

// ---------- 导出 ----------
function exportJson() {
  if (!result || !result.ok) return;
  const out = {
    target_fps: result.targetFps,
    handle_frames: result.handleFrames,
    gap_merge: result.gapMerge,
    shortages: result.shortages,
    pull_list: result.pullList,
  };
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'conform-result.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---------- 事件 ----------
els.exampleSelect.addEventListener('change', async () => {
  const name = els.exampleSelect.value;
  if (!name) return;
  try {
    const resp = await fetch(`examples/${name}.json`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    loadInput(await resp.json(), `示例 ${name}`);
  } catch (e) {
    setStatus(`示例加载失败（file:// 下请改用导入/粘贴，或用 python3 -m http.server 启动）: ${e.message}`);
  }
});
els.fileInput.addEventListener('change', () => {
  const file = els.fileInput.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try { loadInput(JSON.parse(reader.result), file.name); }
    catch (e) { setStatus(`JSON 解析失败: ${e.message}`); }
  };
  reader.readAsText(file);
});
els.pasteToggleBtn.addEventListener('click', () => els.pastePanel.classList.toggle('hidden'));
els.pasteLoadBtn.addEventListener('click', () => {
  try { loadInput(JSON.parse(els.pasteArea.value), '粘贴内容'); }
  catch (e) { setStatus(`JSON 解析失败: ${e.message}`); }
});
els.recomputeBtn.addEventListener('click', recompute);
els.exportBtn.addEventListener('click', exportJson);
let debounceTimer = null;
for (const input of [els.handleInput, els.gapInput]) {
  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(recompute, 200);
  });
}
els.zoomSlider.addEventListener('input', layoutTimeline);
els.timelineScroll.addEventListener('scroll', () => requestAnimationFrame(drawTimeline));
window.addEventListener('resize', () => { if (result && result.ok) layoutTimeline(); });
els.canvas.addEventListener('mousemove', onHover);
els.canvas.addEventListener('mouseleave', hideTooltip);

renderEmpty();
setStatus('请加载示例、导入或粘贴时间线 JSON');
