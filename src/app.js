// src/app.js —— 分层大气散射校片台主接线：UI 状态、分块异步整图计算、
// 像素点选与分段/节点明细、亮边归因、太阳方向编辑、JSON 导入与线性 RGB 导出。
import {
  analyzePixel, validateConfig, buildExportJSON, linearToDisplay,
} from './core.js';
import { PixelCanvas } from './pixel-canvas.js';
import { PathPanel } from './path-panel.js';
import { GeometryView } from './geometry-view.js';
import { SAMPLE_CONFIG } from './sample-data.js';
import { fmt, fmtVec, fmtRGB, kindLabel, shellColor } from './format.js';

const $ = (id) => document.getElementById(id);
const clamp01 = (x) => Math.max(0, Math.min(1, x));

const state = {
  cfg: null,
  sun: [0, 0, 1],
  result: null, // 最近一次提交的整图 {width,height,rgb,ms}
  selected: 0,
  trace: null, // 当前选中像素的完整轨迹
  selSeg: null,
  selNode: null,
  sourceLabel: '',
  sourceBase: 'shell-scatter',
  busy: false,
};

// ---------------------------------------------------------------- Toast
let toastTimer = null;
function toast(msg, type = 'info', ms = 3400) {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, ms);
}

function setStatus(text) { $('compute-status').textContent = text; }
function setProgress(frac) {
  $('progress-bar').style.width = `${Math.round(clamp01(frac) * 100)}%`;
}

// ---------------------------------------------------------------- 计算调度
// 整图按像素分块、块间让出主线程；太阳拖动时新请求使旧分块在边界取消并重算最新。
let renderToken = 0;
let renderRunning = false;
let idleWaiters = [];

function flushIdle() {
  state.busy = false;
  const ws = idleWaiters;
  idleWaiters = [];
  for (const w of ws) w.resolve();
}

function whenIdle(timeoutMs = 20000) {
  const done = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  if (!state.busy) return done();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      idleWaiters = idleWaiters.filter((w) => w.resolve !== resolve);
      reject(new Error('计算空闲等待超时'));
    }, timeoutMs);
    idleWaiters.push({
      resolve: () => { clearTimeout(timer); resolve(); },
    });
  }).then(done);
}

const yieldToUI = () => new Promise((r) => setTimeout(r, 0));

async function computeImageChunked(cfg, sun, onProgress, isCancelled) {
  const n = cfg.width * cfg.height;
  const rgb = new Array(n);
  const CHUNK = 64;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    // 整图与检视走同一个 analyzePixel，保证导出值与明细完全同源。
    const tr = analyzePixel(cfg, cfg.rays[i], sun);
    rgb[i] = [tr.rgb[0], tr.rgb[1], tr.rgb[2]];
    if ((i + 1) % CHUNK === 0 || i === n - 1) {
      onProgress?.(i + 1, n);
      await yieldToUI();
      if (isCancelled?.()) return null;
    }
  }
  return { width: cfg.width, height: cfg.height, rgb, ms: performance.now() - t0 };
}

function scheduleRender() {
  if (!state.cfg) return;
  renderToken++;
  state.selSeg = null;
  state.selNode = null;
  if (!renderRunning) void renderLoop();
}

async function renderLoop() {
  renderRunning = true;
  state.busy = true;
  setProgress(0);
  try {
    for (;;) {
      const myToken = renderToken;
      const cfg = state.cfg;
      const sun = state.sun.slice();
      setStatus('计算中… 0%');
      const result = await computeImageChunked(
        cfg, sun,
        (done, total) => {
          setProgress(done / total);
          setStatus(`计算中… ${done}/${total} 像素`);
        },
        () => myToken !== renderToken,
      );
      if (result === null) continue; // 已有更新的请求，重算最新配置
      state.result = result;
      pixelCanvas.setResult(result);
      inspectSelected();
      setProgress(1);
      setStatus(`就绪 · ${result.ms.toFixed(0)} ms · ${result.width}×${result.height} · ${result.rgb.length} 像素`);
      flushIdle();
      break;
    }
  } catch (err) {
    flushIdle();
    setStatus('计算失败');
    toast('计算失败：' + (err?.message || err), 'error', 6000);
  } finally {
    renderRunning = false;
  }
}

// ---------------------------------------------------------------- 视图实例
const pixelCanvas = new PixelCanvas($('pixel-canvas'), {
  onSelect: (i) => selectPixel(i),
  onHover: (i) => {
    const el = $('hover-info');
    if (!el) return;
    if (i < 0 || !state.cfg) { el.textContent = ''; return; }
    el.textContent = `悬停 (${i % state.cfg.width}, ${Math.floor(i / state.cfg.width)}) · #${i}`;
  },
});

const pathPanel = new PathPanel($('path-canvas'), {
  onSelectSeg: (i) => { state.selSeg = i; state.selNode = null; syncSelection(); },
  onSelectNode: (seg, gi) => { state.selSeg = seg; state.selNode = gi; syncSelection(); },
});

const geometryView = new GeometryView($('scene-canvas'));

function currentSelNode() {
  return state.selNode != null && state.selSeg != null
    ? { seg: state.selSeg, gi: state.selNode }
    : null;
}

// ---------------------------------------------------------------- 像素选择与检视
function selectPixel(i) {
  if (!state.cfg) return;
  const n = state.cfg.width * state.cfg.height;
  state.selected = Math.max(0, Math.min(n - 1, i));
  state.selSeg = null;
  state.selNode = null;
  pixelCanvas.setSelected(state.selected);
  inspectSelected();
}

function inspectSelected() {
  if (!state.cfg) return;
  const ray = state.cfg.rays[state.selected];
  state.trace = analyzePixel(state.cfg, ray, state.sun);
  const segs = state.trace.segments;
  if (state.selSeg == null || !segs[state.selSeg]) {
    const firstLit = segs.findIndex((s) => s.kind === 'lit' && s.nodes.length > 0);
    const firstNode = segs.findIndex((s) => s.nodes.length > 0);
    state.selSeg = firstLit >= 0 ? firstLit : firstNode >= 0 ? firstNode : segs.length ? 0 : null;
  }
  const W = state.cfg.width;
  const coord = `(${state.selected % W}, ${Math.floor(state.selected / W)})`;
  $('inspect-title').textContent = `${coord} #${state.selected}`;
  $('attr-title').textContent = `#${state.selected}`;
  renderReadout();
  renderAttribution();
  renderSegList();
  renderNodeList();
  pathPanel.setLayers(state.cfg.layers);
  pathPanel.setTrace(state.trace);
  pathPanel.setSelection({ seg: state.selSeg, node: state.selNode });
  geometryView.setData({
    cfg: state.cfg, trace: state.trace, selected: state.selected, selNode: currentSelNode(),
  });
}

function syncSelection() {
  document.querySelectorAll('.seg-item').forEach((el) => {
    el.classList.toggle('active', Number(el.dataset.seg) === state.selSeg);
  });
  renderNodeList();
  pathPanel.setSelection({ seg: state.selSeg, node: state.selNode });
  geometryView.setData({
    cfg: state.cfg, trace: state.trace, selected: state.selected, selNode: currentSelNode(),
  });
}

function renderReadout() {
  const t = state.trace;
  const W = state.cfg.width;
  const col = state.selected % W;
  const row = Math.floor(state.selected / W);
  const counts = { lit: 0, shadow: 0, outside: 0 };
  for (const s of t.segments) counts[s.kind]++;
  const ray = state.cfg.rays[state.selected];
  $('pixel-readout').innerHTML = `
    <div class="ro-main">
      <span class="ro-pill">像素 (${col}, ${row}) · 行优先 #${state.selected}</span>
      <span class="ro-line">原点 O=${fmtVec(ray[0], 3)} · 归一化射线 d=${fmtVec(t.dir, 4)}</span>
      <span class="ro-line">视线终点 tEnd=${t.tEnd == null ? '不与大气相交（全黑）' : fmt(t.tEnd, 4)}
        ${t.occludedByPlanet ? '· <b class="warn">前方穿过行星实心，已在入口截断</b>' : '· 未穿过正长度行星内部（掠切不挡）'}</span>
      <span class="ro-line">切段 ${t.segments.length}：亮段 ${counts.lit} · 阴影段 ${counts.shadow} · 真空段 ${counts.outside}
        ${counts.shadow ? '· <b class="warn">含行星阴影段：该段散射不计，视线消光仍累计</b>' : ''}</span>
    </div>
    <span id="hover-info" class="ro-hover"></span>`;
}

function shellChipHtml(tauBy, lengths) {
  return state.cfg.layers.map((ly, l) => {
    if ((lengths[l] || 0) === 0 && (tauBy[l] || 0) === 0) return '';
    const c = shellColor(l);
    return `<span class="chip" style="--chip-c:${c}">L${l} τ=${fmt(tauBy[l], 4)}<i> · ℓ=${fmt(lengths[l], 3)} · σ=${fmt(ly[0], 2)}</i></span>`;
  }).join('');
}

// ---------------------------------------------------------------- 亮边归因
function channelBar(label, ci, color) {
  const t = state.trace;
  const total = t.rgb[ci];
  const litSegs = t.segments.filter((s) => s.kind === 'lit' && s.layer >= 0);
  const stack = litSegs.map((s) => {
    const v = s.rgb[ci];
    if (!(v > 0)) return '';
    const frac = total > 0 ? v / total : 0;
    return `<i style="width:${(frac * 100).toFixed(3)}%;background:${shellColor(s.layer)}"
              title="段 #${s.index} · L${s.layer} · 贡献 ${fmt(v, 6)}"></i>`;
  }).join('');
  return `<div class="ab-row">
    <span class="ab-label" style="color:${color}">${label}</span>
    <div class="attr-bar" title="按亮段构成（颜色=壳层）">${stack}</div>
    <span class="ab-val">${fmt(total, 5)}</span>
  </div>`;
}

function renderAttribution() {
  const t = state.trace;
  const el = $('attribution');
  if (!t) { el.innerHTML = '<div class="empty">选择像素后显示归因。</div>'; return; }

  const disp = [0, 1, 2].map((c) => Math.round(255 * clamp01(linearToDisplay(t.rgb[c], 'reinhard', 1))));
  const litSegs = t.segments.filter((s) => s.kind === 'lit' && s.layer >= 0);
  const shadowSegs = t.segments.filter((s) => s.kind === 'shadow');

  // 按壳汇总亮段贡献
  const agg = state.cfg.layers.map(() => [0, 0, 0]);
  for (const s of litSegs) for (let c = 0; c < 3; c++) agg[s.layer][c] += s.rgb[c];
  const aggRows = agg.map((rgb, l) => {
    if (!rgb.some((x) => x > 0)) return '';
    return `<div class="arow"><span><i class="chip-dot" style="background:${shellColor(l)}"></i>壳 L${l}（r∈[${fmt(state.cfg.radii[l], 2)}, ${fmt(state.cfg.radii[l + 1], 2)}]）亮段合计</span><b>[${fmtRGB(rgb, 5)}]</b></div>`;
  }).join('');

  let note;
  if (t.tEnd == null) {
    note = '<div class="attr-note">该射线不与最外壳相交，没有任何大气光程，导出 RGB 全零。</div>';
  } else if (shadowSegs.length > 0) {
    const ranges = shadowSegs.map((s) => `#${s.index} t∈[${fmt(s.t0, 3)}, ${fmt(s.t1, 3)}]（长 ${fmt(s.length, 3)}）`).join('；');
    note = `<div class="attr-note shadow-note">检出 <b>${shadowSegs.length}</b> 个行星阴影段：${ranges}。
      这些段的阳光程被行星以正长度弦挡住，按约定<b>跳过散射、贡献为 0</b>，所以当前亮边里没有“被行星挡住的阳光”；
      但阴影段的壳内长度仍计入后续节点的 τ视（见各段“段末累计 τ视”与节点卡片）。其余亮段全部来自大气本身的单次散射。</div>`;
  } else {
    note = `<div class="attr-note lit-note">该射线所有壳段的采样点太阳程均未被行星遮挡（含掠切不挡）：
      当前像素的亮边<b>全部来自大气自身的单次散射</b>，不存在被行星挡住却计入的阳光段。${t.occludedByPlanet ? '视线虽在行星表面截断，但截断点之前的壳段均为日照通畅的亮段。' : ''}</div>`;
  }

  const trunc = t.occludedByPlanet
    ? `<div class="attr-note">视线于 <b>t=${fmt(t.tEnd, 4)}</b> 触及行星实心表面并截断，其后为黑色行星内部，不参与积分。</div>`
    : '';

  el.innerHTML = `
    <div class="attr-rgb">
      <span class="attr-swatch" style="background:rgb(${disp[0]},${disp[1]},${disp[2]})" title="色块为 Reinhard 预览色；数值为线性值"></span>
      <div class="nums">线性 RGB（未映射）<br><b>[${fmt(t.rgb[0], 6)}, ${fmt(t.rgb[1], 6)}, ${fmt(t.rgb[2], 6)}]</b></div>
    </div>
    <div class="attr-bars">
      ${channelBar('R', 0, '#ff7676')}
      ${channelBar('G', 1, '#7dffa8')}
      ${channelBar('B', 2, '#7db8ff')}
    </div>
    <div class="attr-rows">${aggRows}</div>
    ${trunc}
    ${note}`;
}

// ---------------------------------------------------------------- 分段列表
function renderSegList() {
  const el = $('seg-list');
  el.innerHTML = '';
  for (const s of state.trace.segments) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `seg-item ${s.kind}${state.selSeg === s.index ? ' active' : ''}`;
    btn.dataset.seg = String(s.index);

    let meta = '';
    if (s.layer >= 0) {
      meta = `<span>壳 L${s.layer}：r∈[${fmt(state.cfg.radii[s.layer], 3)}, ${fmt(state.cfg.radii[s.layer + 1], 3)}]</span>
        <span>消光 σ=${fmt(state.cfg.layers[s.layer][0], 3)}</span>
        <span>源 RGB=[${fmtRGB(state.cfg.layers[s.layer].slice(1), 4)}]</span>
        <span>段末累计 τ视=${fmt(s.tauLOSEnd, 4)}</span>`;
    } else {
      meta = `<span>${s.kind === 'outside' ? '位于最外壳之外（真空，无散射层）' : '无壳层归属'}</span>`;
    }
    const rgbTxt = s.kind === 'shadow'
      ? '<span class="seg-rgb-val zero">阴影段：跳过散射，段贡献 RGB = [0, 0, 0]；视线消光仍计入后续节点</span>'
      : s.kind === 'outside'
        ? '<span class="seg-rgb-val dim">真空段：无高斯采样点、无贡献</span>'
        : `<span class="seg-rgb-val">段贡献线性 RGB = [${fmtRGB(s.rgb, 6)}]</span>`;
    btn.innerHTML = `
      <div class="seg-top">
        <span class="badge ${s.kind}">${kindLabel(s.kind)}</span>
        <span class="seg-idx">段 ${s.index}</span>
        <span class="seg-t">t [${fmt(s.t0, 3)}, ${fmt(s.t1, 3)}] · Δt=${fmt(s.length, 3)}</span>
      </div>
      <div class="seg-meta">${meta}</div>
      ${rgbTxt}`;
    btn.addEventListener('click', () => {
      state.selSeg = s.index;
      state.selNode = null;
      syncSelection();
    });
    el.appendChild(btn);
  }
}

// ---------------------------------------------------------------- 节点卡片
function renderNodeList() {
  const el = $('node-list');
  const label = $('node-seg-label');
  const seg = state.trace && state.selSeg != null ? state.trace.segments[state.selSeg] : null;
  label.textContent = seg
    ? `段 #${seg.index} · ${kindLabel(seg.kind)} · ${seg.nodes.length} 个高斯点`
    : '';
  if (!seg) { el.innerHTML = '<div class="empty">选择上方分段以查看采样点。</div>'; return; }
  if (!seg.nodes.length) { el.innerHTML = '<div class="empty">该段为真空段，没有壳内高斯采样点。</div>'; return; }

  el.innerHTML = '';
  for (const n of seg.nodes) {
    const card = document.createElement('div');
    card.className = `node-card${state.selNode === n.gIndex ? ' active' : ''}${n.blocked ? ' blocked' : ''}`;
    card.dataset.gi = String(n.gIndex);
    card.innerHTML = `
      <div class="nc-top">
        <b>G${n.gIndex + 1}</b>
        <span>ξ=${fmt(n.gaussNode, 5)}</span>
        <span>w′=w·Δt/2=${fmt(n.weightMapped, 5)}</span>
        <span class="nc-t">t=${fmt(n.t, 4)}</span>
        <span class="badge tiny ${n.blocked ? 'shadow' : 'lit'}">${n.blocked ? '太阳程被行星挡' : '太阳程通畅'}</span>
      </div>
      <div class="nc-pos">采样点 P=${fmtVec(n.pos, 3)} · 所在壳 L${n.layer}
        · 行星前向弦${n.planetChord ? ` s∈[${fmt(n.planetChord[0], 3)}, ${fmt(n.planetChord[1], 3)}]` : ' 无正长度弦'}</div>
      <div class="tau-grid">
        <div class="tau-box los">
          <div class="tau-title">相机起点 → 采样点 · 视线逐壳消光</div>
          <div class="tau-big">τ视 = ${fmt(n.tauLOS, 5)}</div>
          <div class="chips">${shellChipHtml(n.tauLOSByLayer, n.losLengths)}</div>
        </div>
        <div class="tau-box sun">
          <div class="tau-title">采样点 → 太阳 · 沿 sun 到壳外逐壳消光</div>
          <div class="tau-big">τ日 = ${fmt(n.tauSun, 5)}</div>
          <div class="chips">${shellChipHtml(n.tauSunByLayer, n.sunLengths)}</div>
        </div>
      </div>
      <div class="nc-foot">
        <span>透射因子 e<sup>−(τ视+τ日)</sup> = <b>${fmt(n.attenuation, 6)}</b></span>
        <span>节点贡献 RGB = [${fmtRGB(n.contribution, 6)}]</span>
      </div>`;
    card.addEventListener('click', () => {
      state.selNode = state.selNode === n.gIndex ? null : n.gIndex;
      syncSelection();
    });
    el.appendChild(card);
  }
}

// ---------------------------------------------------------------- 太阳方向
function vecFromAngles(azDeg, elDeg) {
  const az = (azDeg * Math.PI) / 180;
  const el = (elDeg * Math.PI) / 180;
  const ce = Math.cos(el);
  return [ce * Math.cos(az), ce * Math.sin(az), Math.sin(el)];
}
function anglesFromVec(v) {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  const z = clamp01(Math.abs(v[2] / n)) * (v[2] < 0 ? -1 : 1);
  const el = (Math.asin(Math.max(-1, Math.min(1, v[2] / n))) * 180) / Math.PI;
  const az = (Math.atan2(v[1] / n, v[0] / n) * 180) / Math.PI;
  return { az, el };
}
function syncSunControls() {
  const { az, el } = anglesFromVec(state.sun);
  $('sun-az').value = String(Math.round(az));
  $('sun-el').value = String(Math.round(el));
  $('az-val').textContent = `${az.toFixed(0)}°`;
  $('el-val').textContent = `${el.toFixed(0)}°`;
  $('sun-x').value = Number(state.sun[0].toFixed(5));
  $('sun-y').value = Number(state.sun[1].toFixed(5));
  $('sun-z').value = Number(state.sun[2].toFixed(5));
}

let sunDebounce = null;
function onSunEdited() {
  syncSunControls();
  // 选中像素的明细即时重算（单射线，开销极小）；整图防抖重算。
  state.selSeg = null;
  state.selNode = null;
  inspectSelected();
  clearTimeout(sunDebounce);
  setStatus('太阳方向已修改，排队重算整图…');
  sunDebounce = setTimeout(scheduleRender, 120);
}

$('sun-az').addEventListener('input', () => {
  state.sun = vecFromAngles(Number($('sun-az').value), Number($('sun-el').value));
  onSunEdited();
});
$('sun-el').addEventListener('input', () => {
  state.sun = vecFromAngles(Number($('sun-az').value), Number($('sun-el').value));
  onSunEdited();
});
for (const id of ['sun-x', 'sun-y', 'sun-z']) {
  $(id).addEventListener('input', () => {
    const x = Number($('sun-x').value);
    const y = Number($('sun-y').value);
    const z = Number($('sun-z').value);
    if (![x, y, z].every(Number.isFinite)) return;
    if (Math.hypot(x, y, z) === 0) return; // 零方向不接受（题面要求非零）
    state.sun = [x, y, z];
    const { az, el } = anglesFromVec(state.sun);
    $('sun-az').value = String(Math.round(az));
    $('sun-el').value = String(Math.round(el));
    $('az-val').textContent = `${az.toFixed(0)}°`;
    $('el-val').textContent = `${el.toFixed(0)}°`;
    state.selSeg = null;
    state.selNode = null;
    inspectSelected();
    clearTimeout(sunDebounce);
    setStatus('太阳方向已修改，排队重算整图…');
    sunDebounce = setTimeout(scheduleRender, 120);
  });
}
$('sun-presets').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-sun]');
  if (!btn) return;
  state.sun = btn.dataset.sun.split(',').map(Number);
  clearTimeout(sunDebounce);
  syncSunControls();
  state.selSeg = null;
  state.selNode = null;
  inspectSelected();
  scheduleRender();
});

// ---------------------------------------------------------------- 预览映射
$('disp-mode').addEventListener('change', () => pixelCanvas.setDisplay({ mode: $('disp-mode').value }));
$('disp-exposure').addEventListener('input', () => {
  $('exp-val').textContent = Number($('disp-exposure').value).toFixed(2);
  pixelCanvas.setDisplay({ exposure: Number($('disp-exposure').value) });
});
$('disp-grid').addEventListener('change', () => pixelCanvas.setDisplay({ grid: $('disp-grid').checked }));
$('disp-labels').addEventListener('change', () => pixelCanvas.setDisplay({ labels: $('disp-labels').checked }));
$('disp-autogain').addEventListener('change', () => pixelCanvas.setDisplay({ autoGain: $('disp-autogain').checked }));

// ---------------------------------------------------------------- 三维开关
$('tg-rays').addEventListener('change', (e) => geometryView.setToggles({ rays: e.target.checked }));
$('tg-cyl').addEventListener('change', (e) => geometryView.setToggles({ cylinder: e.target.checked }));
$('tg-shells').addEventListener('change', (e) => geometryView.setToggles({ shells: e.target.checked }));
$('tg-axes').addEventListener('change', (e) => geometryView.setToggles({ axes: e.target.checked }));
$('btn-scene-reset').addEventListener('click', () => geometryView.resetView());

// ---------------------------------------------------------------- 素材载入 / 导入 / 拖放
function updateSourceInfo() {
  const c = state.cfg;
  $('pixel-dims').textContent = `${c.width}×${c.height} · ${c.width * c.height} 像素`;
  $('source-info').innerHTML = `
    <div class="src-name">${state.sourceLabel}</div>
    <div class="src-grid">
      <span>尺寸 <b>${c.width}×${c.height}</b>（上限 160×96）</span>
      <span>半径链 radii = <b>[${c.radii.join(', ')}]</b></span>
      <span>壳层 <b>${c.layers.length}</b>（至多 8）</span>
      <span>像素射线 <b>${c.rays.length}</b> 条（逐行行优先）</span>
      <span>四点高斯节点 <b>${Array.isArray(c.gaussNodes) ? '使用输入数组' : '内置约定值'}</b></span>
    </div>`;
}

function loadConfig(cfg, label) {
  const check = validateConfig(cfg);
  if (!check.ok) {
    toast('JSON 校验失败：' + check.errors.slice(0, 4).join('；'), 'error', 8000);
    return false;
  }
  clearTimeout(sunDebounce);
  renderToken++; // 使可能在跑的旧渲染在最近分块取消
  state.cfg = cfg;
  state.sourceLabel = label;
  const m = String(label).match(/([\w\-.]+?)\.json/i);
  state.sourceBase = m ? m[1] : 'shell-scatter';
  state.sun = Array.isArray(cfg.sun) && cfg.sun.length === 3 ? cfg.sun.slice() : [0, 0, 1];
  state.result = null;
  state.trace = null;
  state.selSeg = null;
  state.selNode = null;
  const n = cfg.width * cfg.height;
  state.selected = /shell-scatter/i.test(label) ? Math.min(3, n - 1) : 0;
  syncSunControls();
  updateSourceInfo();
  pixelCanvas.setResult({ width: cfg.width, height: cfg.height, rgb: [] });
  pathPanel.setTrace(null);
  scheduleRender();
  selectPixel(state.selected);
  toast(`已载入 ${label}：${cfg.width}×${cfg.height}，${cfg.layers.length} 壳 / ${n} 射线`, 'ok', 4200);
  if (check.warnings.length) console.warn('配置警告：', check.warnings);
  return true;
}

async function loadSample() {
  try {
    const resp = await fetch('samples/shell-scatter.json', { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const cfg = await resp.json();
    loadConfig(cfg, 'samples/shell-scatter.json（HTTP 载入）');
  } catch (err) {
    console.warn('样例 fetch 失败，使用内置同款兜底：', err);
    loadConfig(SAMPLE_CONFIG, '内置样例 shell-scatter.json（fetch 不可用时的同款数据）');
  }
}

$('btn-sample').addEventListener('click', loadSample);
$('btn-import').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) void readFile(f);
  e.target.value = '';
});

async function readFile(file) {
  try {
    const text = await file.text();
    const cfg = JSON.parse(text);
    loadConfig(cfg, `文件 ${file.name} · ${(file.size / 1024).toFixed(1)} KB`);
  } catch (err) {
    toast('读取/解析 JSON 失败：' + (err?.message || err), 'error', 6000);
  }
}

window.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
window.addEventListener('dragleave', (e) => { if (e.relatedTarget === null) document.body.classList.remove('dragging'); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) void readFile(f);
});

// ---------------------------------------------------------------- 导出 / 复制
async function currentExportText() {
  await whenIdle(20000);
  if (!state.result) throw new Error('还没有渲染结果');
  return buildExportJSON(state.result);
}

$('btn-export').addEventListener('click', async () => {
  try {
    const text = await currentExportText();
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.sourceBase || 'shell-scatter'}-linear-rgb.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast(`已导出 ${state.result.rgb.length} 个像素的线性 RGB（全精度、未色调映射）`, 'ok', 4200);
  } catch (err) {
    toast('导出失败：' + (err?.message || err), 'error');
  }
});

$('btn-copy').addEventListener('click', async () => {
  try {
    const text = await currentExportText();
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('导出 JSON 已复制到剪贴板', 'ok');
  } catch (err) {
    toast('复制失败：' + (err?.message || err), 'error');
  }
});

// ---------------------------------------------------------------- 键盘切换像素
window.addEventListener('keydown', (e) => {
  if (!state.cfg) return;
  const tag = (e.target && e.target.tagName) || '';
  if (/INPUT|SELECT|TEXTAREA/.test(tag)) return;
  const W = state.cfg.width;
  let i = state.selected;
  if (e.key === 'ArrowLeft') i -= 1;
  else if (e.key === 'ArrowRight') i += 1;
  else if (e.key === 'ArrowUp') i -= W;
  else if (e.key === 'ArrowDown') i += W;
  else return;
  e.preventDefault();
  selectPixel(i);
});

// ---------------------------------------------------------------- 自动化 / 验收钩子
window.__hazeApp = {
  get exportJSON() { return state.result ? buildExportJSON(state.result) : null; },
  get result() { return state.result; },
  get trace() { return state.trace; },
  get state() { return state; },
  get busy() { return state.busy; },
  whenIdle,
  loadSample,
  loadConfig,
  selectPixel,
  setSun(v) {
    state.sun = Array.isArray(v) && v.length === 3 ? v.slice() : [0, 0, 1];
    clearTimeout(sunDebounce);
    syncSunControls();
    state.selSeg = null;
    state.selNode = null;
    inspectSelected();
    scheduleRender();
  },
};

// ---------------------------------------------------------------- 启动
syncSunControls();
void loadSample();
