// 应用编排：状态、重算流水线、视图切换与事件绑定
import {
  normalizeCase, buildMipmaps, traceSurface, inspectPixel, makeStressCase,
} from './engine.js';
import { renderHeatmap, pixelFromEvent, renderLegend } from './heatmap.js';
import { renderSlice, sliceCellFromEvent, paintBase } from './slices.js';
import { renderInspector, conePalette } from './inspector.js';
import { runSmokeTests } from './smoke.js';
import { buildExportJSON, downloadJSON } from './export.js';
import { lumOf, fmt } from './util.js';

const $ = (id) => document.getElementById(id);

const state = {
  raw: null,
  data: null,
  mode: 'anisotropic',
  faults: { swapOrder: false, clampOOB: false, zeroBias: false },
  mips: null,
  trace: null,
  inspection: null,
  selected: null,
  viewMode: 'rgb',
  exposure: 1,
  slice: { axis: 1, layer: 1, L: 1, dirIdx: 0, channel: 'rgba' },
  paintColor: [0.7, 0.1, 0.1, 1],
  paintMode: 'add',
  timings: { build: 0, trace: 0 },
};

const SWATCHES = [
  { name: '灰墙', rgba: [0.2, 0.2, 0.2, 1] },
  { name: '红薄墙', rgba: [0.7, 0.1, 0.1, 1] },
  { name: '暖发射体', rgba: [3.0, 2.6, 1.8, 1] },
  { name: '蓝', rgba: [0.15, 0.2, 0.6, 1] },
  { name: '绿', rgba: [0.1, 0.5, 0.2, 1] },
];

const DIR_LABELS = ['+X', '-X', '+Y', '-Y', '+Z', '-Z'];

// ---------------------------------------------------------------------------
// 加载与重算
// ---------------------------------------------------------------------------
async function boot() {
  bindStaticUI();
  let loaded = false;
  try {
    const res = await fetch('data/thin_wall_room.json');
    if (res.ok) {
      state.raw = await res.json();
      loaded = true;
    }
  } catch { /* file:// 或离线时走内置用例 */ }
  if (!loaded) state.raw = makeStressCase(16);
  loadCase(state.raw, true);
  runSmokePanel();
}

function loadCase(raw, resetSlice) {
  const norm = normalizeCase(raw);
  if (!norm.ok) {
    $('error-box').hidden = false;
    $('error-box').textContent = '输入不合法：' + norm.errors.join('；');
    return;
  }
  $('error-box').hidden = true;
  state.raw = raw;
  state.data = norm.data;
  state.inspection = null;
  state.selected = null;
  if (resetSlice) state.slice.layer = 1;
  recompute();
  syncControlsToCase();
}

function recompute() {
  const { data, mode, faults } = state;
  state.mips = buildMipmaps(data.base, mode, { swapOrder: faults.swapOrder });
  state.trace = traceSurface(data, state.mips, mode, faults);
  state.timings = { build: state.mips.buildMs, trace: state.trace.traceMs };
  if (state.selected) updateInspection(state.selected.px, state.selected.py);
  $('slice-dir').disabled = state.mode === 'isotropic';
  renderAll();
  renderMetrics();
}

function updateInspection(px, py) {
  const cell = state.data.surface.pixels[py * state.data.surface.width + px];
  if (!cell) {
    state.inspection = null;
    state.selected = null;
    return;
  }
  state.selected = { px, py };
  state.inspection = inspectPixel(state.data, state.mips, state.mode, state.faults, px, py);
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------
function themeBg() {
  return getComputedStyle(document.documentElement)
    .getPropertyValue('--canvas-bg').trim() || '#101014';
}

function renderAll() {
  renderHeatmap($('heatmap-canvas'), state.trace, state.data.surface, {
    viewMode: state.viewMode,
    exposure: state.exposure,
    bgColor: themeBg(),
    selected: state.selected,
  });
  const lums = state.trace.pixels.filter(Boolean).map(lumOf);
  renderLegend($('heatmap-legend'), Math.max(...lums, 1e-6));
  renderSliceView();
  renderInspector($('inspector-host'), state.inspection, state.data.N, conePalette());
}

function renderSliceView() {
  const { L, axis, dirIdx, channel } = state.slice;
  const maxLayer = (L === 0 || state.mode === 'isotropic')
    ? state.mips.iso[L].size
    : state.mips.aniso[L][dirIdx].size;
  state.slice.layer = Math.min(state.slice.layer, maxLayer - 1);
  const layerSel = $('slice-layer');
  layerSel.max = maxLayer - 1;
  layerSel.value = state.slice.layer;
  $('slice-layer-val').textContent = state.slice.layer;
  const info = renderSlice($('slice-canvas'), state.mips, state.mode, {
    L, axis, layer: state.slice.layer, dirIdx, channel, bgColor: themeBg(),
  });
  $('slice-canvas').dataset.size = info.S;
  $('slice-canvas').dataset.axes = info.axes.join(',');
  $('slice-canvas').dataset.axis = axis;
  $('slice-title').textContent =
    `L${L} ${L === 0 ? '各向同性基础层' : state.mode === 'isotropic' ? '各向同性' : DIR_LABELS[dirIdx]} · ` +
    `${['X', 'Y', 'Z'][axis]}=${state.slice.layer} 切片（边长 ${info.S}）`;
}

function renderMetrics() {
  const px = state.trace.pixels.filter(Boolean);
  const lums = px.map(lumOf);
  const mean = lums.reduce((s, v) => s + v, 0) / lums.length;
  const black = px.filter((p) => lumOf(p) < 1e-4).length;
  const maxL = Math.max(...lums);
  $('metric-build').textContent = state.timings.build.toFixed(0) + ' ms';
  $('metric-trace').textContent = state.timings.trace.toFixed(0) + 'ms';
  $('metric-mean').textContent = fmt(mean, 4);
  $('metric-max').textContent = fmt(maxL, 3);
  $('metric-black').textContent = `${black} / ${px.length}`;
  const faultCount = Object.values(state.faults).filter(Boolean).length;
  $('fault-pill').textContent = faultCount ? `${faultCount} 个故障注入开启` : '约定实现（无故障）';
  $('fault-pill').classList.toggle('pill-warn', faultCount > 0);
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------
function bindStaticUI() {
  // 模式
  document.querySelectorAll('input[name="mode"]').forEach((el) => {
    el.addEventListener('change', () => { state.mode = el.value; recompute(); });
  });
  // 故障注入
  $('fault-swap').addEventListener('change', (e) => { state.faults.swapOrder = e.target.checked; recompute(); });
  $('fault-clamp').addEventListener('change', (e) => { state.faults.clampOOB = e.target.checked; recompute(); });
  $('fault-bias').addEventListener('change', (e) => { state.faults.zeroBias = e.target.checked; recompute(); });

  // 热图
  document.querySelectorAll('input[name="heat-view"]').forEach((el) => {
    el.addEventListener('change', () => { state.viewMode = el.value; renderAll(); });
  });
  $('exposure').addEventListener('input', (e) => {
    state.exposure = parseFloat(e.target.value);
    $('exposure-val').textContent = state.exposure.toFixed(1);
    renderAll();
  });
  $('heatmap-canvas').addEventListener('click', (e) => {
    const hit = pixelFromEvent($('heatmap-canvas'), e, state.data.surface);
    if (!hit) return;
    updateInspection(hit.px, hit.py);
    renderAll();
    switchTab('tab-inspect');
  });

  // 切片控制
  $('slice-mip').addEventListener('change', (e) => { state.slice.L = parseInt(e.target.value, 10); renderSliceView(); });
  $('slice-axis').addEventListener('change', (e) => { state.slice.axis = parseInt(e.target.value, 10); renderSliceView(); });
  $('slice-dir').addEventListener('change', (e) => { state.slice.dirIdx = parseInt(e.target.value, 10); renderSliceView(); });
  $('slice-channel').addEventListener('change', (e) => { state.slice.channel = e.target.value; renderSliceView(); });
  $('slice-layer').addEventListener('input', (e) => {
    state.slice.layer = parseInt(e.target.value, 10); renderSliceView();
  });
  // 切片点击：L0 为编辑落笔，其余层显示该格 RGBA
  $('slice-canvas').addEventListener('click', onSliceClick);

  // 色板与笔模式
  $('swatch-row').innerHTML = SWATCHES.map((s, i) => `
    <button class="swatch-btn" data-i="${i}" title="${s.name}">
      <span class="swatch" style="background:rgb(${s.rgba.slice(0, 3).map((v) =>
    Math.round(Math.pow(v / (1 + v), 1 / 2.2) * 255)).join(',')})"></span>${s.name}
    </button>`).join('') + '<button class="swatch-btn" data-i="erase">清空</button>';
  $('swatch-row').addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch-btn');
    if (!btn) return;
    document.querySelectorAll('.swatch-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    if (btn.dataset.i === 'erase') state.paintMode = 'erase';
    else { state.paintMode = 'add'; state.paintColor = SWATCHES[+btn.dataset.i].rgba; }
  });
  $('swatch-row').querySelector('.swatch-btn').classList.add('active');

  // 标签页
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // 导入 / 导出 / 压力测试
  $('file-input').addEventListener('change', onFileImport);
  $('export-btn').addEventListener('click', onExport);
  $('stress-btn').addEventListener('click', onStress);
  $('reset-btn').addEventListener('click', () => loadCase(state.raw, true));
}

function switchTab(id) {
  document.querySelectorAll('.tab-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.tab === id));
  document.querySelectorAll('.tab-panel').forEach((p) =>
    p.classList.toggle('active', p.id === id));
}

function onSliceClick(e) {
  const canvas = $('slice-canvas');
  const S = parseInt(canvas.dataset.size, 10);
  const hit = sliceCellFromEvent(canvas, e, S);
  if (!hit) return;
  const axes = canvas.dataset.axes.split(',').map(Number);
  const axis = parseInt(canvas.dataset.axis, 10);
  const { L } = state.slice;
  if (L === 0) {
    const changed = paintBase(state.data.base, axis, state.slice.layer,
      hit.u, hit.v, axes, state.paintColor, state.paintMode !== 'erase');
    if (changed) recompute();
    return;
  }
  // 粗层级只读：展示该格 RGBA
  const c = [0, 0, 0];
  c[axis] = state.slice.layer;
  c[axes[0]] = hit.u;
  c[axes[1]] = hit.v;
  const rgba = readAt(L, c);
  $('slice-readout').hidden = false;
  $('slice-readout').textContent =
    `L${L} 格 (x,y,z)=(${c[0]},${c[1]},${c[2]})　RGBA = [${rgba.map((v) => fmt(v, 4)).join(', ')}]`;
}

function readAt(L, c) {
  const { mode } = state;
  const { dirIdx } = state.slice;
  const grid = (L === 0 || mode === 'isotropic')
    ? state.mips.iso[L] : state.mips.aniso[L][dirIdx];
  const i = ((c[0] * grid.size + c[1]) * grid.size + c[2]) * 4;
  return [0, 1, 2, 3].map((k) => grid.data[i + k]);
}

function syncControlsToCase() {
  const N = state.data.N;
  $('case-meta').textContent =
    `网格 ${N}³ · 表面 ${state.data.surface.width}×${state.data.surface.height} · maxMip=${Math.log2(N)}`;
  const mipSel = $('slice-mip');
  mipSel.innerHTML = Array.from({ length: Math.log2(N) + 1 },
    (_, L) => `<option value="${L}">L${L}（边长 ${N / 2 ** L}）</option>`).join('');
  mipSel.value = String(Math.min(1, Math.log2(N)));
  state.slice.L = parseInt(mipSel.value, 10);
  $('slice-dir').disabled = state.mode === 'isotropic';
  document.querySelectorAll('input[name="mode"]').forEach((el) => {
    el.checked = el.value === state.mode;
  });
}

function onFileImport(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const raw = JSON.parse(reader.result);
      loadCase(raw, true);
    } catch (err) {
      $('error-box').hidden = false;
      $('error-box').textContent = 'JSON 解析失败：' + err.message;
    }
  };
  reader.readAsText(file);
  e.target.value = '';
}

function onExport() {
  const obj = buildExportJSON(state);
  const ok = downloadJSON(obj, `voxel-cone-${state.mode}-${state.data.N}.json`);
  const host = $('export-fallback');
  if (!ok) {
    host.hidden = false;
    host.querySelector('textarea').value = JSON.stringify(obj, null, 2);
  } else {
    host.hidden = true;
  }
}

function onStress() {
  const btn = $('stress-btn');
  btn.disabled = true;
  btn.textContent = '满额构建中…';
  setTimeout(() => {
    const raw = makeStressCase(64);
    const norm = normalizeCase(raw);
    const t0 = performance.now();
    const mips = buildMipmaps(norm.data.base, 'anisotropic');
    const tr = traceSurface(norm.data, mips, 'anisotropic');
    const total = performance.now() - t0;
    $('stress-result').hidden = false;
    $('stress-result').innerHTML =
      `64³ + 128×96 满额：构建 <b>${mips.buildMs.toFixed(0)} ms</b> · ` +
      `5 锥追踪 <b>${tr.traceMs.toFixed(0)} ms</b> · 合计 <b>${total.toFixed(0)} ms</b>` +
      (total <= 3000 ? ' <span class="ok">✓ ≤ 3 秒预算</span>' : ' <span class="bad">✗ 超出 3 秒</span>');
    btn.disabled = false;
    btn.textContent = '运行 64³ 满额压测';
  }, 30);
}

function runSmokePanel() {
  const checks = runSmokeTests();
  const failed = checks.filter((c) => !c.ok);
  $('smoke-result').hidden = false;
  $('smoke-result').className = failed.length ? 'smoke bad' : 'smoke ok';
  $('smoke-result').innerHTML = failed.length
    ? `浏览器冒烟测试 ${checks.length - failed.length}/${checks.length} 通过：` +
      failed.map((f) => `<br>✗ ${f.name} ${f.detail}`).join('')
    : `浏览器冒烟测试 ${checks.length}/${checks.length} 全部通过（over 方向 / 越界归零 / 跨层插值 / 圆锥基 / 薄墙遮挡 / 起步偏移）`;
}

boot();

// 供页面内集成测试读取状态
if (typeof window !== 'undefined') window.__appState = state;
