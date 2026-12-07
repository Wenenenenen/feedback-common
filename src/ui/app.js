// 陷印校样台 — 应用层
import {
  DEFAULT_PARAMS, normalizeParams, decodeCase, runTrap, scanWorstGaps,
  shiftPlates, exportAuditJSON, exportTrapJSON, manualGapScan, regionInfoAt,
} from '../engine.js';
import {
  buildCompositeCanvas, buildInkPlateCanvas, buildDeltaCanvas, buildHeatCanvas,
  drawStage, drawCursor, drawGapMark, drawLoupe as paintLoupe, inkRGBA,
} from './render.js';
import { BUILTIN_CASES } from './cases.js';

const PARAM_SPEC = [
  { key: 'trap_width', label: '陷印宽', min: 1, max: 6, step: 1, unit: 'px', hint: '单向扩张与步进方向的核心半径' },
  { key: 'paper_threshold', label: '纸面门槛', min: 0, max: 120, step: 1, unit: 'Σ墨', hint: '总墨低于此值判为纸白，直接抑制' },
  { key: 'color_diff_threshold', label: '色差阈值', min: 0, max: 255, step: 1, unit: 'maxΔ', hint: '任一双向最大通道差低于此值判同色' },
  { key: 'step_ratio', label: '步进比', min: 1, max: 3, step: 0.01, unit: '×', hint: '高/低中性密度比达标才单向步进' },
  { key: 'centerline_threshold', label: '中心线阈值', min: 0, max: 1, step: 0.01, unit: 'ND', hint: '两端 ND 差在此内触发双扩' },
  { key: 'trap_tint', label: '陷印浓度', min: 0.05, max: 1, step: 0.01, unit: '×', hint: '候选墨量 = floor(源墨 × 浓度 + 0.5)' },
  { key: 'tac_limit', label: '总墨量上限', min: 100, max: 765, step: 1, unit: 'Σ', hint: '超出只缩新增陷印，原墨不动' },
  { key: 'misreg_radius', label: '错位半径', min: 0, max: 3, step: 1, unit: 'px', hint: '各版独立偏移的最坏漏白搜索半径' },
  { key: 'gap_threshold', label: '漏白阈值', min: 0, max: 200, step: 1, unit: 'Σ墨', hint: '最坏总墨低于此值记漏白' },
];

const state = {
  cases: [],
  activeCase: null,
  model: null,
  result: null,
  scan: null,
  manual: null,
  params: { ...DEFAULT_PARAMS },
  caseDefaults: { ...DEFAULT_PARAMS },
  dirty: false,
  busy: false,
  mode: 'composite',
  plateIndex: 0,
  zoomMode: 'fit',
  view: { zoom: 1, ox: 0, oy: 0, imgW: 0, imgH: 0, cssSize: { width: 0, height: 0 } },
  cursor: { x: 0, y: 0, inside: false },
  locked: false,
  lockCenter: { x: 0, y: 0 },
  offsets: [],
  selectedGap: -1,
  exportTab: 'audit',
  canvases: {},
  images: {},
  needRender: true,
  focusRegion: -1,
};

const $ = (id) => document.getElementById(id);
const els = {};
function cache() {
  const ids = [
    'runstate','runstate-text','export-btn','case-list','dropzone','file-input','case-size','case-note',
    'params-body','params-state','recalc-btn','reset-params-btn','offset-rows','offset-reset',
    'offset-apply-worst','offset-meta','mode-seg','plate-picker','zoom-group','render-btn','viewer',
    'stage-canvas','tag-mode','tag-zoom','tag-size','loading-veil','ro-cursor','ro-region','ro-orig',
    'ro-trap','ro-out','viewer-help','metric-timing','m-regions','m-trapped','m-gaps','m-clamp',
    'loupe-canvas','loupe-ratio','loupe-meta','loupe-note','gap-table','gap-tbody','gap-empty',
    'gap-scan-ms','gap-sum-text','gap-inset','dec-count','dec-summary','dec-list','export-modal',
    'export-tabs','export-text','export-close','export-note','copy-json','toast',
  ];
  for (const id of ids) els[id] = $(id);
}

// ---------- 初始化 ----------
function init() {
  cache();
  state.cases = BUILTIN_CASES;
  buildCaseList();
  buildParams();
  bindEvents();
  resizeStage();
  observeStage();
  loadCase(0);
}

function buildCaseList() {
  const list = els['case-list'];
  list.innerHTML = '';
  state.cases.forEach((c, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'case-btn';
    btn.setAttribute('aria-pressed', 'false');
    btn.dataset.index = String(i);
    btn.innerHTML = `<strong>${escapeHtml(c.name)}</strong>${c.data.width}×${c.data.height} · ${c.data.inks.length} 版`;
    btn.addEventListener('click', () => loadCase(i));
    list.appendChild(btn);
  });
}

function buildParams() {
  const body = els['params-body'];
  body.innerHTML = '';
  for (const spec of PARAM_SPEC) {
    const wrap = document.createElement('div');
    wrap.className = 'param';
    wrap.innerHTML = `
      <div class="param-top">
        <label for="p-${spec.key}">${spec.label}</label>
        <span class="val" id="pv-${spec.key}">—</span>
      </div>
      <input type="range" id="p-${spec.key}" min="${spec.min}" max="${spec.max}" step="${spec.step}" aria-describedby="ph-${spec.key}">
      <span class="hint" id="ph-${spec.key}">${spec.unit} · ${spec.hint}</span>`;
    body.appendChild(wrap);
    const input = wrap.querySelector('input');
    input.addEventListener('input', () => {
      state.params[spec.key] = Number(input.value);
      state.dirty = true;
      updateParamLabels();
      scheduleCompute();
    });
  }
  updateParamLabels();
}

function updateParamLabels() {
  for (const spec of PARAM_SPEC) {
    const input = $('p-' + spec.key);
    const label = $('pv-' + spec.key);
    if (!input || !label) continue;
    input.value = String(state.params[spec.key]);
    const v = state.params[spec.key];
    label.textContent = spec.step < 1 ? v.toFixed(2) : String(v);
  }
  els['params-state'].textContent = state.dirty ? '待计算' : '已同步';
  els['params-state'].style.color = state.dirty ? 'var(--warn)' : '';
}

function bindEvents() {
  els['recalc-btn'].addEventListener('click', () => { state.dirty = false; compute(); });
  els['reset-params-btn'].addEventListener('click', () => {
    state.params = { ...state.caseDefaults };
    state.dirty = true;
    updateParamLabels();
    scheduleCompute();
  });
  els['render-btn'].addEventListener('click', () => requestRender());

  for (const b of els['mode-seg'].querySelectorAll('button')) {
    b.addEventListener('click', () => setMode(b.dataset.mode));
  }
  for (const b of els['zoom-group'].querySelectorAll('button')) {
    b.addEventListener('click', () => { state.zoomMode = b.dataset.zoom; syncZoomButtons(); fitOrZoom(); });
  }
  els['offset-reset'].addEventListener('click', () => {
    state.offsets = zeroOffsets(); renderOffsets(); setBusy(true); setTimeout(() => { recomputeManual(); setBusy(false); }, 0);
  });
  els['offset-apply-worst'].addEventListener('click', applyWorstOffsets);

  els['export-btn'].addEventListener('click', openExport);
  els['export-close'].addEventListener('click', () => { els['export-modal'].hidden = true; });
  els['export-modal'].addEventListener('click', (e) => { if (e.target === els['export-modal']) els['export-modal'].hidden = true; });
  for (const b of els['export-tabs'].querySelectorAll('button')) {
    b.addEventListener('click', () => setExportTab(b.dataset.tab));
  }
  els['copy-json'].addEventListener('click', copyExport);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els['export-modal'].hidden) { els['export-modal'].hidden = true; return; }
    if (els['export-modal'].hidden && document.activeElement !== els['export-text']) {
      if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      const gaps = activeGaps().list;
      if (gaps && gaps.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) {
        e.preventDefault();
        const n = gaps.length;
        const cur = Math.max(0, state.selectedGap);
        const i = e.key === 'ArrowDown' ? Math.min(n - 1, cur + 1)
          : e.key === 'ArrowUp' ? Math.max(0, cur - 1)
          : e.key === 'Home' ? 0 : n - 1;
        selectGapAt(i);
        return;
      }
      // Shift + 方向键平移看版台，方向键单独用于切换最坏漏白点
      const step = e.shiftKey ? 48 : 16;
      if (e.key === 'ArrowLeft') { state.view.ox += step; clampPan(); requestRender(); e.preventDefault(); }
      else if (e.key === 'ArrowRight') { state.view.ox -= step; clampPan(); requestRender(); e.preventDefault(); }
    }
  });

  // 文件载入
  els['file-input'].addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) readCaseFile(f);
    e.target.value = '';
  });
  const dz = els['dropzone'];
  for (const ev of ['dragenter', 'dragover']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); });
  for (const ev of ['dragleave', 'drop']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); });
  dz.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) readCaseFile(f);
  });

  const viewer = els.viewer;
  viewer.addEventListener('pointerdown', onPointerDown);
  viewer.addEventListener('pointermove', onPointerMove);
  viewer.addEventListener('pointerup', onPointerUp);
  viewer.addEventListener('pointercancel', onPointerUp);
  viewer.addEventListener('pointerleave', () => { state.cursor.inside = false; if (!state.locked) requestRender(); });
  viewer.addEventListener('wheel', onWheel, { passive: false });
  viewer.addEventListener('dblclick', onDoubleClick);
  window.addEventListener('resize', () => { resizeStage(); });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- 载入案例 ----------
function loadCase(i) {
  const c = state.cases[i];
  if (!c) return;
  state.activeCase = c;
  for (const b of els['case-list'].querySelectorAll('.case-btn')) {
    b.setAttribute('aria-pressed', b.dataset.index === String(i) ? 'true' : 'false');
  }
  try {
    state.model = decodeCase(c.data);
  } catch (err) {
    toast('案例解析失败：' + err.message);
    return;
  }
  state.caseDefaults = { ...state.model.params };
  state.params = { ...state.model.params };
  state.offsets = zeroOffsets();
  state.selectedGap = -1;
  state.locked = false;
  state.dirty = false;
  state.zoomMode = 'fit';
  state.mode = state.mode === 'plates' ? 'composite' : state.mode;
  if (state.mode === 'plates') state.mode = 'composite';
  els['case-size'].textContent = `${c.data.width} × ${c.data.height}`;
  els['case-note'].innerHTML = `<b>${escapeHtml(c.name)}</b>：${escapeHtml(c.note || '')}`;
  rebuildPlatePicker();
  updateParamLabels();
  renderOffsets();
  syncModeButtons();
  syncZoomButtons();
  compute();
}

function readCaseFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const raw = JSON.parse(String(reader.result));
      const model = decodeCase(raw);
      const entry = {
        id: '__custom__', name: file.name.replace(/\.json$/i, ''), note: '由用户载入的校样文件。',
        data: {
          width: model.width, height: model.height, inks: model.inks,
          params: model.sourceParams,
          plates: model.plates.map((p) => toPlateJSON(p)),
        },
      };
      state.cases = [entry, ...state.cases.filter((c) => c.id !== '__custom__')];
      buildCaseList();
      loadCase(0);
      toast(`已载入 ${model.width}×${model.height} · ${model.inks.length} 版`);
    } catch (err) {
      toast('载入失败：' + err.message);
    }
  };
  reader.readAsText(file);
}

function toPlateJSON(pl) {
  const bytes = new Uint8Array(pl);
  let bin = '';
  const CH = 8192;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return { encoding: 'base64_u8', data: btoa(bin) };
}

function zeroOffsets() {
  return state.model ? state.model.inks.map(() => [0, 0]) : [];
}

// ---------- 计算 ----------
let computeTimer = null;
function scheduleCompute() {
  clearTimeout(computeTimer);
  computeTimer = setTimeout(() => { state.dirty = false; updateParamLabels(); compute(); }, 90);
}
function setBusy(v) {
  state.busy = v;
  els.runstate.dataset.busy = v ? '1' : '0';
  els['loading-veil'].hidden = !v;
}

function compute() {
  if (!state.model || state.busy) return;
  setBusy(true);
  // 让出一次事件循环，先画出遮罩
  setTimeout(() => {
    try {
      const t0 = performance.now();
      const res = runTrap(state.model, state.params);
      const scan = scanWorstGaps(res, state.params);
      const t1 = performance.now();
      state.result = res;
      state.scan = scan;
      state.manual = manualGapScan(res.outPlates, state.offsets, res.width, res.height, res.params, res.origSum);
      state.params = { ...res.params };
      rebuildImages();
      state.selectedGap = scan.worstGaps.length ? 0 : -1;
      if (state.selectedGap >= 0) {
        state.locked = true;
        state.lockCenter = { x: scan.worstGaps[0].x, y: scan.worstGaps[0].y };
        state.cursor = { x: scan.worstGaps[0].x, y: scan.worstGaps[0].y, inside: true };
      }
      updateParamLabels();
      updateMetrics(t1 - t0);
      renderGaps();
      renderDecisions();
      renderOffsets();
      renderLoupeMeta();
      fitOrZoom();
      requestRender();
      els.runstate.style.color = '';
      els['runstate-text'].textContent = '已就绪 · ' + Math.round(t1 - t0) + ' ms';
      toast(`${res.params.trap_width}px 陷印 · ${res.trappedPixelCount} 像素增量 · ${scan.gapPixelCount} 漏白`);
    } catch (err) {
      console.error(err);
      els['runstate-text'].textContent = '计算失败';
      toast('计算失败：' + err.message);
    } finally {
      setBusy(false);
    }
  }, 12);
}

function recomputeManual() {
  if (!state.result) return;
  state.manual = manualGapScan(state.result.outPlates, state.offsets, state.result.width, state.result.height, state.result.params, state.result.origSum);
  state.shiftedPlates = shiftPlates(state.result.outPlates, state.offsets, state.result.width, state.result.height);
  state.images.shifted = buildCompositeCanvas(state.shiftedPlates, state.result.width, state.result.height, state.result.inks);
  state.images.manualHeat = buildManualHeat(state.result);
  state.plateCache = null;
  plateModeKey = '';
  updateMetrics(null);
  updateOffsetMeta();
  updateGapSummary();
  renderGaps();
  requestRender();
  renderLoupeMeta();
}

// ---------- 图像 ----------
function rebuildImages() {
  const res = state.result;
  state.images = {};
  state.canvases = {};
  state.images.composite = buildCompositeCanvas(res.outPlates, res.width, res.height, res.inks);

  state.images.delta = buildDeltaCanvas(res);
  state.images.gaps = buildHeatCanvas(res, state.scan, res.params);
  state.images.manualHeat = buildManualHeat(res);
  const shifted = shiftPlates(res.outPlates, state.offsets, res.width, res.height);
  state.images.shifted = buildCompositeCanvas(shifted, res.width, res.height, res.inks);
  state.shiftedPlates = shifted;
}

function buildManualHeat(res) {
  const { width, height } = res;
  const data = new Uint8ClampedArray(width * height * 4);
  const heat = state.manual ? state.manual.heat : null;
  const gapThr = res.params.gap_threshold;
  const scale = Math.max(gapThr * 3, 60);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (!heat || heat[i] === 65535) {
      data[o] = 225; data[o + 1] = 229; data[o + 2] = 231;
      if (res.origSum[i] < res.params.paper_threshold) { data[o] = 241; data[o + 1] = 239; data[o + 2] = 231; }
      data[o + 3] = 255; continue;
    }
    const t = heat[i];
    if (t < gapThr) { data[o] = 214; data[o + 1] = 34; data[o + 2] = 84; }
    else if (t < gapThr * 2) {
      const k = (t - gapThr) / gapThr;
      data[o] = 196 + 24 * k; data[o + 1] = 88 + 40 * k; data[o + 2] = 40 + 20 * k;
    } else {
      const k = Math.min(1, (t - gapThr * 2) / scale);
      data[o] = 200 - 10 * k; data[o + 1] = 214 - 8 * k; data[o + 2] = 224 - 6 * k;
    }
    data[o + 3] = 255;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

function hasOffsets() { return state.offsets.some(([dx, dy]) => dx || dy); }
function currentImage() {
  if (!state.result) return null;
  if (state.mode === 'composite') return hasOffsets() ? state.images.shifted : state.images.composite;
  if (state.mode === 'delta') return state.images.delta;
  if (state.mode === 'gaps') return state.images.gaps;
  if (state.mode === 'plates') return toPlateModeCanvas();
  return state.images.composite;
}

let plateModeKey = '';
let plateModeCanvas = null;
function toPlateModeCanvas() {
  // 分版视图：只显示所选版，按该油墨色铺在纸白上
  const res = state.result;
  const key = String(state.plateIndex) + ':' + res.trappedPixelCount + ':' + (hasOffsets() ? 'o' : 'n');
  if (plateModeCanvas && plateModeKey === key) return plateModeCanvas;
  plateModeKey = key;
  const plates = hasOffsets() && state.shiftedPlates ? state.shiftedPlates : res.outPlates;
  plateModeCanvas = buildInkPlateCanvas(plates[state.plateIndex], res.width, res.height, res.inks[state.plateIndex]);
  return plateModeCanvas;
}

// ---------- 视图 ----------
function resizeStage() {
  const viewer = els.viewer;
  const rect = viewer.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  state.view.cssSize = { width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) };
  state.view.dpr = dpr;
  const canvas = els['stage-canvas'];
  canvas.width = Math.round(state.view.cssSize.width * dpr);
  canvas.height = Math.round(state.view.cssSize.height * dpr);
  if (state.result) fitOrZoom(true);
  requestRender();
}

let resizeObs = null;
function observeStage() {
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => { resizeStage(); });
    resizeObs.observe(els.viewer);
  }
}

function fitOrZoom(resizing = false) {
  if (!state.result) return;
  const res = state.result;
  const { width: cw, height: ch } = state.view.cssSize;
  if (!cw || !ch) return;
  const pad = 26;
  const fitZoom = Math.max(1, Math.min((cw - pad * 2) / res.width, (ch - pad * 2) / res.height));
  let zoom;
  if (state.zoomMode === 'fit') zoom = fitZoom;
  else zoom = Number(state.zoomMode);
  zoom = Math.min(zoom, Math.max(1, fitZoom));
  state.view.zoom = zoom;
  state.view.imgW = res.width;
  state.view.imgH = res.height;
  state.view.ox = Math.round((cw - res.width * zoom) / 2);
  state.view.oy = Math.round((ch - res.height * zoom) / 2);
  els['tag-zoom'].textContent = state.zoomMode === 'fit' ? `适应 ${zoom.toFixed(1)}×` : `${zoom}×`;
  els['tag-size'].textContent = `${res.width}×${res.height}`;
  requestRender();
}

function syncModeButtons() {
  for (const b of els['mode-seg'].querySelectorAll('button')) b.setAttribute('aria-pressed', b.dataset.mode === state.mode ? 'true' : 'false');
  els['plate-picker'].hidden = state.mode !== 'plates';
  els['tag-mode'].textContent = { composite: '合成', plates: '分版', delta: '陷印增量', gaps: '漏白热图' }[state.mode];
}
function syncZoomButtons() {
  for (const b of els['zoom-group'].querySelectorAll('button')) b.setAttribute('aria-pressed', b.dataset.zoom === state.zoomMode ? 'true' : 'false');
}

function setMode(mode) {
  state.mode = mode;
  syncModeButtons();
  requestRender();
  renderLoupeMeta();
}

function rebuildPlatePicker() {
  const picker = els['plate-picker'];
  picker.innerHTML = '';
  if (!state.model) return;
  state.model.inks.forEach((ink, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'plate-pick';
    b.dataset.index = String(i);
    b.setAttribute('aria-pressed', i === state.plateIndex ? 'true' : 'false');
    b.innerHTML = `<span class="ink-swatch" style="background:${inkRGBA(ink)}"></span>${escapeHtml(ink.id)}`;
    b.title = ink.name;
    b.addEventListener('click', () => {
      state.plateIndex = i;
      for (const x of picker.querySelectorAll('.plate-pick')) x.setAttribute('aria-pressed', x.dataset.index === String(i) ? 'true' : 'false');
      requestRender();
    });
    picker.appendChild(b);
  });
}

let renderRaf = 0;
function requestRender() { if (!renderRaf) renderRaf = requestAnimationFrame(renderNow); }
function renderNow() {
  renderRaf = 0;
  const res = state.result;
  const canvas = els['stage-canvas'];
  const ctx = canvas.getContext('2d');
  const img = currentImage();
  const inset = (state.mode === 'gaps')
    ? (state.manual ? state.manual.inset : state.scan?.misreg_radius ?? 0)
    : null;
  if (img) drawStage(ctx, state.view, img, { dpr: state.view.dpr, inset });
  if (res) {
    const p = state.cursor;
    if (p.inside || state.locked) {
      drawCursor(ctx, state.view, p.x, p.y, { locked: state.locked });
    }
    if (state.selectedGap >= 0 && state.mode !== 'plates') {
      const g = activeGaps().list[state.selectedGap];
      if (g) drawGapMark(ctx, state.view, g.x, g.y);
    }
  }
  renderLoupe();
}

function renderLoupe() {
  if (!state.result) return;
  const lc = els['loupe-canvas'];
  const host = lc.parentElement;
  const rect = host.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const size = Math.max(80, Math.round(Math.min(rect.width, rect.height)));
  if (lc.width !== Math.round(size * dpr)) {
    lc.width = Math.round(size * dpr);
    lc.height = Math.round(size * dpr);
  }
  const cell = Math.max(2, Math.round(size * dpr / 19));
  const img = state.mode === 'gaps' ? (state.locked && state.manual ? state.images.manualHeat : state.images.gaps) :
    state.mode === 'delta' ? state.images.delta :
    state.mode === 'plates' ? toPlateModeCanvas() : (hasOffsets() ? state.images.shifted : state.images.composite);
  if (!img) return;
  const c = state.locked ? state.lockCenter : state.cursor;
  paintLoupe(lc, img, state.result.width, state.result.height, c.x, c.y, { cell });
  els['loupe-ratio'].textContent = `${Math.round(cell / dpr)} px/格`;
}

// ---------- 交互 ----------
function clientToPixel(ev) {
  const rect = els.viewer.getBoundingClientRect();
  const lx = ev.clientX - rect.left, ly = ev.clientY - rect.top;
  const x = (lx - state.view.ox) / state.view.zoom;
  const y = (ly - state.view.oy) / state.view.zoom;
  if (x < 0 || y < 0 || x >= state.view.imgW || y >= state.view.imgH) return null;
  return { x: Math.floor(x), y: Math.floor(y), lx, ly };
}

let drag = null;
function onPointerDown(ev) {
  if (ev.button !== 0) return;
  const p = clientToPixel(ev);
  drag = { startX: ev.clientX, startY: ev.clientY, ox: state.view.ox, oy: state.view.oy, moved: false, p, id: ev.pointerId };
  els.viewer.setPointerCapture?.(ev.pointerId);
}
function onPointerMove(ev) {
  const p = clientToPixel(ev);
  if (drag) {
    const dx = ev.clientX - drag.startX, dy = ev.clientY - drag.startY;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) { drag.moved = true; els.viewer.classList.add('panning'); }
    if (drag.moved) {
      state.view.ox = drag.ox + dx;
      state.view.oy = drag.oy + dy;
      clampPan();
      requestRender();
      return;
    }
  }
  if (p) {
    state.cursor = { x: p.x, y: p.y, inside: true };
    if (!state.locked) { updateReadoutRaw(p.x, p.y); requestRender(); }
    else updateHoverOnly(p.x, p.y);
  } else if (!drag) {
    state.cursor.inside = false;
    requestRender();
  }
}
function onPointerUp(ev) {
  if (!drag) return;
  const wasDrag = drag.moved;
  els.viewer.classList.remove('panning');
  try { els.viewer.releasePointerCapture?.(drag.id); } catch { /* 忽略 */ }
  const p = clientToPixel(ev);
  drag = null;
  // 单击：把放大镜与光标锁定到该像素（再次单击同一像素则释放锁定）
  if (!wasDrag && p) {
    const same = state.locked && state.lockCenter.x === p.x && state.lockCenter.y === p.y;
    if (same) state.locked = false;
    else { state.locked = true; state.lockCenter = { x: p.x, y: p.y }; }
    state.cursor = { x: p.x, y: p.y, inside: true };
    updateReadoutRaw(p.x, p.y);
    renderLoupe();
    renderLoupeMeta();
    requestRender();
  }
}
function onDoubleClick(ev) {
  const p = clientToPixel(ev);
  if (!p) return;
  if (state.zoomMode === 'fit') { state.zoomMode = '8'; } else { state.zoomMode = 'fit'; }
  syncZoomButtons();
  fitOrZoom();
  // 以当前像素为中心
  if (state.zoomMode !== 'fit') {
    state.view.ox = Math.round(state.view.cssSize.width / 2 - p.x * state.view.zoom);
    state.view.oy = Math.round(state.view.cssSize.height / 2 - p.y * state.view.zoom);
    clampPan();
  }
  requestRender();
}
function onWheel(ev) {
  if (!state.result) return;
  ev.preventDefault();
  const rect = els.viewer.getBoundingClientRect();
  const lx = ev.clientX - rect.left, ly = ev.clientY - rect.top;
  const px = (lx - state.view.ox) / state.view.zoom;
  const py = (ly - state.view.oy) / state.view.zoom;
  const factor = ev.deltaY < 0 ? 1.18 : 1 / 1.18;
  const nz = Math.max(0.5, Math.min(16, state.view.zoom * factor));
  state.view.ox = Math.round(lx - px * nz);
  state.view.oy = Math.round(ly - py * nz);
  state.view.zoom = nz;
  state.zoomMode = 'custom';
  syncZoomButtons();
  els['tag-zoom'].textContent = `${nz.toFixed(2)}×`;
  requestRender();
}
function clampPan() {
  const zoom = state.view.zoom;
  const w = state.view.imgW * zoom, h = state.view.imgH * zoom;
  const cw = state.view.cssSize.width, ch = state.view.cssSize.height;
  const margin = 40;
  if (w <= cw) state.view.ox = Math.round((cw - w) / 2);
  else state.view.ox = Math.max(cw - w - margin, Math.min(margin, state.view.ox));
  if (h <= ch) state.view.oy = Math.round((ch - h) / 2);
  else state.view.oy = Math.max(ch - h - margin, Math.min(margin, state.view.oy));
}

function updateReadoutRaw(x, y) {
  const res = state.result;
  if (!res) return;
  const i = y * res.width + x;
  els['ro-cursor'].textContent = `${x}, ${y}`;
  const r = res.labels[i];
  els['ro-region'].textContent = `#${r}${res.isPaper[r] ? ' 纸白' : ''}${res.hasOpaque[r] ? ' 专色' : ''}`;
  els['ro-orig'].textContent = channelSum(res.origPlates, i, res.inks.length);
  els['ro-trap'].textContent = channelSum(res.trapPlates, i, res.inks.length);
  els['ro-out'].textContent = channelSum(res.outPlates, i, res.inks.length);
  renderLoupeMeta();
}
function updateHoverOnly(x, y) {
  const res = state.result;
  if (!res) return;
  const i = y * res.width + x;
  els['ro-cursor'].textContent = `${x}, ${y}`;
}
function channelSum(plates, i, C) {
  let sum = 0;
  const parts = [];
  for (let c = 0; c < C; c++) {
    const v = plates[c][i];
    if (v) { sum += v; parts.push(`${state.result.inks[c].id}${v}`); }
  }
  return `${sum}${parts.length ? ' · ' + parts.join(' ') : ''}`;
}

// ---------- 读数 ----------
function updateMetrics(totalMs) {
  const res = state.result;
  const scan = state.scan;
  if (!res) return;
  els['m-regions'].textContent = res.numRegions;
  els['m-trapped'].textContent = res.trappedPixelCount;
  const anyOffset = state.offsets.some(([dx, dy]) => dx || dy);
  els['m-gaps'].textContent = anyOffset && state.manual ? state.manual.gapPixelCount : scan.gapPixelCount;
  els['m-clamp'].textContent = res.tacClampedPixels;
  const t = res.timings;
  els['metric-timing'].textContent = totalMs != null
    ? `陷印 ${res.timings.total.toFixed(0)}ms · 扫描 ${scan.scanMs.toFixed(0)}ms`
    : `手工偏移扫描 ${state.manual ? state.manual.scanMs.toFixed(0) : 0}ms`;
  els['gap-scan-ms'].textContent = `${scan.scanMs.toFixed(0)} ms · R=${scan.misreg_radius}`;
  updateGapSummary();
  els['dec-count'].textContent = `${res.decisionCount ?? res.decisions.length} 对`;
}

function updateGapSummary() {
  const res = state.result;
  const scan = state.scan;
  if (!res || !scan) return;
  const anyOffset = state.offsets.some(([dx, dy]) => dx || dy);
  const m = state.manual;
  if (anyOffset && m) {
    els['gap-sum-text'].textContent = `手工偏移下 ${m.gapPixelCount} 漏白 / ${res.width * res.height} 像素`;
    els['gap-inset'].textContent = `内缩 ${m.inset}px · 阈值 ${res.params.gap_threshold} Σ`;
    els['gap-scan-ms'].textContent = `手工 ${m.scanMs.toFixed(0)} ms`;
  } else {
    els['gap-sum-text'].textContent = `安全内区 ${scan.gapPixelCount} 漏白 / ${res.width * res.height} 像素`;
    els['gap-inset'].textContent = `内缩 ${scan.misreg_radius}px · 阈值 ${res.params.gap_threshold} Σ`;
    els['gap-scan-ms'].textContent = `${scan.scanMs.toFixed(0)} ms · R=${scan.misreg_radius}`;
  }
}

// ---------- 漏白表 ----------
let shownGaps = 120;
function activeGaps() {
  const anyOffset = state.offsets.some(([dx, dy]) => dx || dy);
  if (anyOffset && state.manual) return { list: state.manual.gaps, count: state.manual.gapPixelCount, manual: true };
  return { list: state.scan ? state.scan.worstGaps : [], count: state.scan ? state.scan.gapPixelCount : 0, manual: false };
}
function renderGaps() {
  const act = activeGaps();
  const tbody = els['gap-tbody'];
  tbody.innerHTML = '';
  const rows = act.list.slice(0, shownGaps);
  els['gap-empty'].hidden = act.count > 0;
  els['gap-table'].hidden = act.count === 0;

  const C = state.result.inks.length;
  rows.forEach((g, i) => {
    const tr = document.createElement('tr');
    tr.dataset.focus = i === state.selectedGap ? '1' : '0';
    tr.innerHTML = `
      <td class="lead">${i + 1}</td>
      <td>${g.x},${g.y}</td>
      <td class="tot">${g.worst_total}</td>
      <td class="vec">${offsetSummary(g.offsets, C)}</td>
      <td class="act"><button class="btn small" type="button" data-gap="${i}">定位</button></td>`;
    tr.addEventListener('click', (e) => { if (!e.target.closest('button')) selectGapAt(i); });
    tr.querySelector('button').addEventListener('click', () => selectGapAt(i));
    tbody.appendChild(tr);
  });
  if (act.count > 0 && act.list.length > shownGaps) {
    const more = document.createElement('tr');
    more.innerHTML = `<td colspan="5" class="lead">另有 ${act.list.length - shownGaps} 行未显示；按方向键可继续浏览</td>`;
    tbody.appendChild(more);
  }
}
function offsetSummary(offsets, C) {
  const parts = [];
  for (let c = 0; c < C; c++) {
    const [dx, dy] = offsets[c] || [0, 0];
    if (dx || dy) parts.push(`${state.result.inks[c].id} ${fmtVec(dx, dy)}`);
  }
  return parts.length ? parts.join(' · ') : '全 0';
}
function fmtVec(dx, dy) { return `${dx >= 0 ? '+' : ''}${dx},${dy >= 0 ? '+' : ''}${dy}`; }

function selectGapAt(i) {
  const act = activeGaps();
  const g = act.list[i];
  if (!g) return;
  if (act.manual) {
    selectGapPoint(g.x, g.y);
    state.selectedGap = i;
    renderGaps();
    return;
  }
  selectGap(i);
}
function selectGap(i) {
  state.selectedGap = i;
  const g = state.scan.worstGaps[i];
  if (!g) return;
  state.locked = true;
  state.lockCenter = { x: g.x, y: g.y };
  state.cursor = { x: g.x, y: g.y, inside: true };
  if (state.zoomMode === 'fit') { state.zoomMode = '8'; syncZoomButtons(); }
  fitOrZoomToPoint(g.x, g.y);
  updateReadoutRaw(g.x, g.y);
  renderGaps();
  renderLoupeMeta();
  requestRender();
}
function fitOrZoomToPoint(x, y) {
  const res = state.result;
  const { width: cw, height: ch } = state.view.cssSize;
  if (!cw || !ch) return;
  let zoom;
  if (state.zoomMode === 'fit') zoom = Math.max(1, Math.min((cw - 52) / res.width, (ch - 52) / res.height));
  else zoom = Number(state.zoomMode) || 4;
  zoom = Math.min(Math.max(zoom, 1), 16);
  state.view.zoom = zoom;
  state.view.imgW = res.width; state.view.imgH = res.height;
  state.view.ox = Math.round(cw / 2 - x * zoom);
  state.view.oy = Math.round(ch / 2 - y * zoom);
  clampPan();
  els['tag-zoom'].textContent = `${zoom}×`;
}

// ---------- 放大镜读数 ----------
function renderLoupeMeta() {
  const res = state.result;
  const meta = els['loupe-meta'];
  if (!res) { meta.innerHTML = ''; return; }
  const c = state.locked ? state.lockCenter : state.cursor;
  const x = Math.max(0, Math.min(res.width - 1, c.x)), y = Math.max(0, Math.min(res.height - 1, c.y));
  const i = y * res.width + x;
  const r = res.labels[i];
  const rows = [];
  rows.push(['坐标', `${x}, ${y}${state.locked ? ' · 已锁定' : ''}`]);
  rows.push(['连通区', `#${r}${res.isPaper[r] ? ' 纸白' : ''}${res.hasOpaque[r] ? ' 不透明专色' : ''}`]);
  rows.push(['原墨', fmtPlate(res.origPlates, i, res.inks)]);
  rows.push(['陷印增量', fmtPlate(res.trapPlates, i, res.inks)]);
  rows.push(['出墨', fmtPlate(res.outPlates, i, res.inks)]);
  rows.push(['Σ 原/出', `${res.origSum[i]} / ${sumAt(res.outPlates, i, res.inks.length)}`]);
  const gap = state.manual && state.manual.heat[i] !== 65535 ? state.manual.heat[i] : null;
  if (gap != null) rows.push(['最坏总墨', `${gap}${gap < res.params.gap_threshold ? ' · 漏白' : ''}`]);
  meta.innerHTML = rows.map(([k, v]) => `<div class="row"><span>${k}</span><span>${escapeHtml(String(v))}</span></div>`).join('');
  els['loupe-note'].textContent = state.locked
    ? '放大镜锁定中；单击看版台换点，再次单击释放锁定。'
    : '放大镜跟随光标；单击看版台可锁定像素。';
}
function fmtPlate(plates, i, inks) {
  const parts = [];
  inks.forEach((ink, c) => { if (plates[c][i]) parts.push(`${ink.id}${plates[c][i]}`); });
  return parts.length ? parts.join(' ') : '—';
}
function sumAt(plates, i, C) { let s = 0; for (let c = 0; c < C; c++) s += plates[c][i]; return s; }

// ---------- 判决 ----------
function renderDecisions() {
  const res = state.result;
  if (!res) return;
  const kinds = { opaque: 0, step: 0, centerline: 0 };
  for (const d of res.decisions) kinds[d.kind] = (kinds[d.kind] || 0) + 1;
  const total = res.decisionCount ?? res.decisions.length;
  els['dec-summary'].innerHTML = `
    <span class="chip opaque"><b>专色优先</b> ${kinds.opaque || 0}</span>
    <span class="chip step"><b>步进</b> ${kinds.step || 0}</span>
    <span class="chip center"><b>中心线</b> ${kinds.centerline || 0}</span>
    <span class="chip"><b>合计</b> ${total}</span>`;
  const list = els['dec-list'];
  list.innerHTML = '';
  const slice = res.decisions.slice(0, 120);
  if (!slice.length) {
    list.innerHTML = '<div class="dec-none">本案例没有触发扩张的相邻区域对。</div>';
    return;
  }
  slice.forEach((d, i) => {
    const row = document.createElement('div');
    row.className = 'dec-row';
    const ex = d.expansions.map((e) => `#${e.src}→#${e.dst} r${e.r}`).join(' · ');
    row.innerHTML = `<span class="idx">${i + 1}</span>
      <span class="txt"><b>#${d.a}</b> / <b>#${d.b}</b> ${ex}</span>
      <span class="tag ${d.kind}">${kindLabel(d.kind)}</span>`;
    row.title = `ND ${d.nd_a.toFixed(3)} / ${d.nd_b.toFixed(3)} · maxΔ ${d.diff}`;
    row.addEventListener('click', () => focusRegionOnA(d.a, d.b));
    list.appendChild(row);
  });
}
function kindLabel(k) { return { opaque: '专色', step: '步进', centerline: '中心线' }[k] || k; }

function focusRegionOnA(a, b) {
  // 找到区域 a 的一个像素然后高亮定位
  const res = state.result;
  for (let i = 0; i < res.width * res.height; i++) {
    if (res.labels[i] === a) {
      const x = i % res.width, y = Math.floor(i / res.width);
      selectGapPoint(x, y);
      return;
    }
  }
}
function selectGapPoint(x, y) {
  state.locked = true;
  state.lockCenter = { x, y };
  state.cursor = { x, y, inside: true };
  if (state.zoomMode === 'fit') { state.zoomMode = '8'; syncZoomButtons(); }
  fitOrZoomToPoint(x, y);
  updateReadoutRaw(x, y);
  renderLoupeMeta();
  requestRender();
}

// ---------- 偏移 ----------
function renderOffsets() {
  const rows = els['offset-rows'];
  rows.innerHTML = '';
  if (!state.model) return;
  state.model.inks.forEach((ink, c) => {
    const [dx, dy] = state.offsets[c] || [0, 0];
    const wrap = document.createElement('div');
    wrap.className = 'offset-row';
    wrap.innerHTML = `
      <span class="ink-swatch" style="background:${inkRGBA(ink)}" title="${escapeHtml(ink.name)}"></span>
      <span class="ink-name"><b>${escapeHtml(ink.id)}</b> ${escapeHtml(ink.name)}</span>
      <div class="mini-num" data-axis="x">
        <button type="button" data-delta="-1" aria-label="X 左移">−</button>
        <span data-val>${dx >= 0 ? '+' : ''}${dx}</span>
        <button type="button" data-delta="1" aria-label="X 右移">+</button>
      </div>
      <div class="mini-num" data-axis="y">
        <button type="button" data-delta="-1" aria-label="Y 上移">−</button>
        <span data-val>${dy >= 0 ? '+' : ''}${dy}</span>
        <button type="button" data-delta="1" aria-label="Y 下移">+</button>
      </div>`;
    wrap.querySelectorAll('.mini-num').forEach((num) => {
      const axis = num.dataset.axis === 'x' ? 0 : 1;
      for (const b of num.querySelectorAll('button')) {
        b.addEventListener('click', () => {
          const delta = Number(b.dataset.delta);
          setOffset(c, axis, (state.offsets[c][axis] || 0) + delta);
        });
      }
      // 数值区可拖动调偏（每 8px 一档），也支持滚轮
      const valEl = num.querySelector('[data-val]');
      valEl.title = '拖动或滚轮调整该版偏移';
      valEl.style.cursor = 'ew-resize';
      let start = null;
      valEl.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        start = { x: e.clientX, base: state.offsets[c][axis] || 0, id: e.pointerId };
        valEl.setPointerCapture?.(e.pointerId);
      });
      valEl.addEventListener('pointermove', (e) => {
        if (!start) return;
        const steps = Math.round((e.clientX - start.x) / 8);
        setOffset(c, axis, start.base + steps);
      });
      const endDrag = () => { start = null; };
      valEl.addEventListener('pointerup', endDrag);
      valEl.addEventListener('pointercancel', endDrag);
      num.addEventListener('wheel', (e) => {
        e.preventDefault();
        setOffset(c, axis, (state.offsets[c][axis] || 0) + (e.deltaY < 0 ? 1 : -1));
      }, { passive: false });
    });
    rows.appendChild(wrap);
  });
  updateOffsetMeta();
}

function setOffset(c, axis, value) {
  const R = state.params.misreg_radius;
  const lim = Math.max(3, R);
  value = Math.max(-lim, Math.min(lim, value));
  state.offsets[c][axis] = value;
  const row = els['offset-rows'].children[c];
  if (row) {
    const num = row.querySelector(axis === 0 ? '[data-axis="x"]' : '[data-axis="y"]');
    num.querySelector('[data-val]').textContent = (value >= 0 ? '+' : '') + value;
  }
  updateOffsetMeta();
  clearTimeout(setOffset._t);
  setOffset._t = setTimeout(() => { recomputeManual(); syncModeIfNeeded(); }, 40);
}

function syncModeIfNeeded() {
  // 有非零偏移时自动切到分版视图更直观，但保留用户选择
}

function updateOffsetMeta() {
  const any = state.offsets.some(([dx, dy]) => dx || dy);
  const meta = els['offset-meta'];
  const inset = state.manual ? state.manual.inset : state.params.misreg_radius;
  meta.innerHTML = any
    ? `手工偏移已生效 · 合成视图显示位移后各版 · 安全内区内缩 <b>${inset}px</b>`
    : '各版未偏移 · 最坏扫描按独立偏移半径搜索。';
  els['m-gaps'].textContent = state.manual && any ? state.manual.gapPixelCount : (state.scan ? state.scan.gapPixelCount : '—');
}

function applyWorstOffsets() {
  const act = activeGaps();
  if (!act.list.length) { toast('没有可套用的最坏漏白点'); return; }
  const g = act.list[Math.max(0, state.selectedGap)];
  state.offsets = g.offsets.map((o) => [o[0], o[1]]);
  renderOffsets();
  recomputeManual();
  toast(`已套用 (${g.x},${g.y}) 的各版偏移向量`);
}

// ---------- 导出 ----------
function openExport() {
  if (!state.result) return;
  setExportTab(state.exportTab);
  els['export-modal'].hidden = false;
}
function setExportTab(tab) {
  state.exportTab = tab;
  for (const b of els['export-tabs'].querySelectorAll('button')) b.setAttribute('aria-pressed', b.dataset.tab === tab ? 'true' : 'false');
  const audit = exportAuditJSON(state.result, state.scan);
  const trap = exportTrapJSON(state.result, state.scan);
  const obj = tab === 'audit' ? audit : trap;
  const text = JSON.stringify(obj, null, tab === 'audit' ? 0 : 1);
  els['export-text'].value = text;
  els['export-note'].textContent = `${tab === 'audit' ? '陷印 & 漏白审计' : '方向判决明细'} · ${(text.length / 1024).toFixed(1)} KB`;
}
async function copyExport() {
  const text = els['export-text'].value;
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板');
  } catch {
    const ta = els['export-text'];
    ta.focus(); ta.select();
    try { document.execCommand('copy'); toast('已复制（兼容模式）'); }
    catch { toast('复制失败，请手动全选复制'); }
  }
}

let toastTimer = null;
function toast(msg) {
  const t = els.toast;
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

// 启动
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
