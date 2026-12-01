// 主应用：绑定 store、渲染器与 DOM；处理画布交互、编辑、导入导出、撤销重做。

import { EditorStore } from '../engine/store.js';
import { GridRenderer, LAYER_COLORS } from './renderer.js';
import { exportBake, exportScene, downloadJSON } from '../engine/export.js';
import {
  STAND_ALIVE, STAND_HEADROOM, STAND_EROSION, REASON_TEXT,
  F_G, F_C, F_STATUS, F_CELL,
} from '../engine/bake.js';

const $ = (sel) => document.querySelector(sel);

let store;
let renderer;
let toastTimer = 0;

async function boot() {
  // 默认加载仓库样本；作为 artifact 发布时样本随页面一起发布，可用 fetch 读取
  let initial;
  try {
    const resp = await fetch('samples/walkmesh-columns.json');
    initial = await resp.json();
  } catch {
    initial = builtinSample();
  }
  store = new EditorStore(initial);
  setupCanvas();
  bindControls();
  store.subscribe(render);
  render(store);
}

function setupCanvas() {
  const canvas = $('#grid');
  const dpr = window.devicePixelRatio || 1;
  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (renderer) {
      renderer.viewW = rect.width;
      renderer.viewH = rect.height;
      renderer.draw();
    }
  };
  window.addEventListener('resize', resize);
  const rect0 = canvas.getBoundingClientRect();
  renderer = new GridRenderer(canvas, store.result, {
    width: rect0.width || 800,
    height: rect0.height || 600,
  });
  resize();
  renderer.fit();

  // 平移（Alt+左键 或 中键）与滚轮缩放
  let panning = false;
  let selecting = false;
  let dragMoved = false;
  let lastPx = 0;
  let lastPy = 0;
  let downCell = -1;

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const wx = (px - renderer.panX) / renderer.zoom;
    const wy = (py - renderer.panY) / renderer.zoom;
    renderer.zoom = Math.min(120, Math.max(0.4, renderer.zoom * factor));
    renderer.panX = px - wx * renderer.zoom;
    renderer.panY = py - wy * renderer.zoom;
    renderer.draw();
  }, { passive: false });

  canvas.addEventListener('mousedown', (e) => {
    const rect = canvas.getBoundingClientRect();
    lastPx = e.clientX - rect.left;
    lastPy = e.clientY - rect.top;
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      panning = true;
      selecting = false;
      canvas.style.cursor = 'grabbing';
      e.preventDefault();
    } else if (e.button === 0) {
      selecting = true;
      panning = false;
      dragMoved = false;
      downCell = renderer.screenToCell(lastPx, lastPy);
    }
  });

  window.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const dx = px - lastPx;
    const dy = py - lastPy;
    if (panning) {
      renderer.panX += dx;
      renderer.panY += dy;
      dragMoved = true;
      renderer.draw();
    } else if (selecting) {
      if (Math.abs(dx) + Math.abs(dy) > 3) dragMoved = true;
      const cell = renderer.screenToCell(px, py);
      renderer.options.hover = cell;
      renderer.draw();
    }
    lastPx = px;
    lastPy = py;
  });

  window.addEventListener('mouseup', (e) => {
    if (panning) {
      panning = false;
      canvas.style.cursor = 'crosshair';
      return;
    }
    if (!selecting) return;
    selecting = false;
    const rect = canvas.getBoundingClientRect();
    const cell = renderer.screenToCell(e.clientX - rect.left, e.clientY - rect.top);
    if (!dragMoved && cell >= 0 && cell === downCell) {
      renderer.options.selected = cell;
      renderInspector(cell);
      renderer.draw();
    }
  });

  canvas.addEventListener('mousemove', (e) => {
    if (panning || selecting) return;
    const rect = canvas.getBoundingClientRect();
    const cell = renderer.screenToCell(e.clientX - rect.left, e.clientY - rect.top);
    if (renderer.options.hover !== cell) {
      renderer.options.hover = cell;
      renderer.draw();
    }
  });
}

function bindControls() {
  // 参数滑杆
  for (const key of ['height', 'climb', 'radius']) {
    const input = $(`#agent-${key}`);
    input.addEventListener('input', () => {
      const v = Number(input.value);
      $(`#agent-${key}-val`).textContent = String(v);
    });
    input.addEventListener('change', () => {
      store.setAgent({ [key]: Number(input.value) });
    });
  }

  $('#btn-undo').addEventListener('click', () => { store.undo(); });
  $('#btn-redo').addEventListener('click', () => { store.redo(); });
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) store.redo(); else store.undo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      store.redo();
    }
  });

  $('#btn-fit').addEventListener('click', () => renderer.fit());
  $('#btn-zoom-in').addEventListener('click', () => { renderer.zoom *= 1.25; renderer.draw(); });
  $('#btn-zoom-out').addEventListener('click', () => { renderer.zoom /= 1.25; renderer.draw(); });

  $('#opt-removed').addEventListener('change', (e) => { renderer.options.showRemoved = e.target.checked; renderer.draw(); });
  $('#opt-rects').addEventListener('change', (e) => { renderer.options.showRects = e.target.checked; renderer.draw(); });
  $('#opt-crossing').addEventListener('change', (e) => { renderer.options.showCrossing = e.target.checked; renderer.draw(); });
  $('#opt-dist').addEventListener('change', (e) => { renderer.options.showDistances = e.target.checked; renderer.draw(); });

  $('#file-import').addEventListener('change', handleImport);
  $('#btn-import').addEventListener('click', () => $('#file-import').click());
  $('#btn-export-bake').addEventListener('click', () => {
    downloadJSON(exportBake(store.result), `walkmesh-bake-${store.result.width}x${store.result.height}.json`);
  });
  $('#btn-export-scene').addEventListener('click', () => {
    downloadJSON(exportScene(store.base), 'walkmesh-scene.json');
  });
  $('#btn-sample-small').addEventListener('click', () => store.loadScene(builtinSample()));
  $('#btn-sample-full').addEventListener('click', loadFullSample);

  $('#theme-toggle').addEventListener('click', () => {
    const root = document.documentElement;
    const cur = root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    root.dataset.theme = cur === 'dark' ? 'light' : 'dark';
    renderer.refreshTheme();
  });
}

async function loadFullSample() {
  try {
    const resp = await fetch('samples/walkmesh-full-256.json');
    const data = await resp.json();
    store.loadScene(data);
    toast('已加载 256×256 满额场景', 'info');
  } catch {
    toast('满额样本 samples/walkmesh-full-256.json 读取失败');
  }
}

function handleImport(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      store.loadScene(data);
      toast(`已导入 ${data.width}×${data.height} 场景`, 'info');
    } catch (err) {
      toast(`导入失败：${err.message}`);
    }
  };
  reader.readAsText(file);
  e.target.value = '';
}

// ---- 全局渲染（store 变化时） ---------------------------------------------
function render(s) {
  renderer.setResult(s.result);
  syncAgentInputs(s.base.agent);
  renderStats(s.result);
  renderLegend(s.result);
  renderLayerChips(s.result);
  renderInspector(renderer.options.selected);
  renderStatus(s);
  $('#btn-undo').disabled = !s.canUndo();
  $('#btn-redo').disabled = !s.canRedo();
}

function syncAgentInputs(agent) {
  for (const key of ['height', 'climb', 'radius']) {
    $(`#agent-${key}`).value = agent[key];
    $(`#agent-${key}-val`).textContent = String(agent[key]);
  }
  $('#agent-radius').max = String(Math.max(store.base.width, store.base.height));
}

function renderStats(r) {
  const st = r.stats;
  $('#stats').innerHTML = `
    <div class="stat"><div class="num">${st.totalStands}</div><div class="lbl">候选站位</div></div>
    <div class="stat"><div class="num">${st.aliveStands}</div><div class="lbl">幸存站位</div></div>
    <div class="stat"><div class="num">${st.edges}</div><div class="lbl">单位连边</div></div>
    <div class="stat"><div class="num">${st.rectangles}</div><div class="lbl">矩形区域</div></div>
    <div class="stat"><div class="num">${st.crossingEdges}</div><div class="lbl">跨矩形边</div></div>
    <div class="stat"><div class="num">${st.mergedSegments}</div><div class="lbl">合并后段数</div></div>
  `;
}

function renderLegend(r) {
  const grounds = renderer.groundLevels();
  const items = grounds.map((g, i) => `
    <div class="item"><span class="swatch" style="background:${LAYER_COLORS[i % LAYER_COLORS.length]}"></span>地面高 g=${g}</div>
  `).join('');
  $('#legend').innerHTML = `
    ${items}
    <div class="item"><span class="swatch" style="background:rgba(248,113,113,0.65)"></span>${REASON_TEXT[STAND_HEADROOM]}</div>
    <div class="item"><span class="swatch" style="background:rgba(192,132,252,0.6)"></span>${REASON_TEXT[STAND_EROSION]}</div>
    <div class="item"><span class="swatch" style="background:rgba(255,255,255,0.12)"></span>无站位空格</div>
    <div class="item"><span class="swatch" style="background:#fbbf24"></span>跨矩形连边</div>
  `;
}

function renderLayerChips(r) {
  const grounds = renderer.groundLevels();
  const active = renderer.options.activeLayer;
  let html = `<button class="chip ${active === 'all' ? 'active' : ''}" data-layer="all">全部层</button>`;
  html += grounds.map((g, i) => `
    <button class="chip ${active === g ? 'active' : ''}" data-layer="${g}">
      <span class="dot" style="background:${LAYER_COLORS[i % LAYER_COLORS.length]}"></span>g=${g}
    </button>`).join('');
  const box = $('#layer-chips');
  box.innerHTML = html;
  box.querySelectorAll('.chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = btn.dataset.layer;
      renderer.options.activeLayer = v === 'all' ? 'all' : Number(v);
      renderer.draw();
      renderLayerChips(r);
    });
  });
}

function renderInspector(cell) {
  const box = $('#inspector');
  if (cell === undefined || cell < 0) {
    box.innerHTML = '<p style="color:var(--fg-dim);font-size:12px">点击网格中的柱查看各层站位、删去原因并编辑实心段。</p>';
    return;
  }
  const r = store.result;
  const x = cell % r.width;
  const y = (cell / r.width) | 0;
  const stands = [];
  for (let k = 0, s = r.colStart[cell]; k < r.colCount[cell]; k++, s++) stands.push(s);

  const cards = stands.map((s) => {
    const o = s * 4;
    const g = r.stands[o + F_G];
    const c = r.stands[o + F_C];
    const status = r.stands[o + F_STATUS];
    const d = r.dist[s];
    let badge;
    if (status === STAND_HEADROOM) badge = `<span class="reason headroom">${REASON_TEXT[STAND_HEADROOM]}（净高 ${c - g} &lt; ${r.agent.height}）</span>`;
    else if (status === STAND_EROSION) badge = `<span class="reason erosion">${REASON_TEXT[STAND_EROSION]}（距边界 ${d} &lt; ${r.agent.radius}）</span>`;
    else if (d === -1) badge = '<span class="reason infinity">幸存但不可达（距离 ∞）</span>';
    else badge = `<span class="reason alive">幸存 · 距边界 ${d} 步</span>`;
    const dead = status !== STAND_ALIVE ? 'dead' : '';
    return `
      <div class="stand-card ${dead}">
        <div class="row"><span>地面 g</span><strong>${g}</strong></div>
        <div class="row"><span>净空顶 c</span><strong>${c}</strong></div>
        <div class="row"><span>净高</span><strong>${c - g}</strong></div>
        ${badge}
      </div>`;
  }).join('') || '<p style="color:var(--fg-dim);font-size:12px">该柱没有实心段。</p>';

  const segs = store.base.columns[cell];
  const segRows = segs.map((seg, i) => `
    <div class="seg-row" data-i="${i}">
      <input type="number" value="${seg[0]}" data-bound="0" min="0" max="${store.base.ceiling}">
      <input type="number" value="${seg[1]}" data-bound="1" min="0" max="${store.base.ceiling}">
      <button data-act="del" title="删除该段">✕</button>
    </div>`).join('');

  box.innerHTML = `
    <div class="cell-coord">柱 (x=${x}, y=${y}) · 索引 ${cell}</div>
    <h2>站位（${stands.length}）</h2>
    <div class="stand-list">${cards}</div>
    <h2>实心段编辑（半开区间）</h2>
    <div class="seg-editor" id="seg-editor">
      ${segRows}
      <div class="seg-row">
        <input type="number" id="new-lo" placeholder="lo" min="0" max="${store.base.ceiling}">
        <input type="number" id="new-hi" placeholder="hi" min="0" max="${store.base.ceiling}">
        <button data-act="add" class="primary">+</button>
      </div>
    </div>
    <p style="font-size:11px;color:var(--fg-dim);margin-top:8px">
      相接或重叠的段保存时自动合并；非法区间会被拒绝并可撤销。
    </p>
  `;

  box.querySelectorAll('.seg-row').forEach((row) => {
    const i = Number(row.dataset.i);
    row.querySelector('[data-act="del"]')?.addEventListener('click', () => {
      store.removeSegment(cell, i);
    });
    row.querySelectorAll('input[data-bound]').forEach((input) => {
      input.addEventListener('change', () => {
        const bound = Number(input.dataset.bound);
        const next = segs.map((s) => [s[0], s[1]]);
        next[i][bound] = Number(input.value);
        store.setColumn(cell, next, `修改柱(${x},${y})区间`);
      });
    });
  });
  box.querySelector('[data-act="add"]')?.addEventListener('click', () => {
    const lo = Number($('#new-lo').value);
    const hi = Number($('#new-hi').value);
    if (Number.isInteger(lo) && Number.isInteger(hi)) {
      store.addSegment(cell, lo, hi);
    } else {
      toast('区间端点必须是整数');
    }
  });
}

function renderStatus(s) {
  const st = s.result.stats;
  const bar = $('#statusbar');
  const err = s.lastError
    ? `<span class="err">✕ ${s.lastError.message}</span>`
    : `<span class="ok">● 烘焙完成</span>`;
  bar.innerHTML = `
    ${err}
    <span>${s.result.width}×${s.result.height} 格 · 天花板 ${s.result.ceiling}</span>
    <span>身高 ${s.result.agent.height} · 步高 ${s.result.agent.climb} · 半径档 ${s.result.agent.radius}</span>
    <span class="spacer"></span>
    <span>烘焙 ${st.bakeMs.toFixed(1)} ms</span>
    <span>矩形 ${st.rectangles} · 跨边 ${st.crossingEdges}</span>
  `;
}

function toast(message, kind = 'error') {
  document.querySelectorAll('.toast').forEach((t) => t.remove());
  const el = document.createElement('div');
  el.className = `toast ${kind === 'info' ? 'info' : ''}`;
  el.textContent = message;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 3600);
}

function builtinSample() {
  return {
    width: 3, height: 2, ceiling: 12,
    agent: { height: 3, climb: 1, radius: 0 },
    columns: [[[0, 1], [5, 6]], [[0, 1], [5, 6]], [[0, 2]], [[0, 1]], [[0, 1], [5, 6]], [[0, 2]]],
  };
}

boot().catch((err) => {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = `启动失败：${err.message}`;
  document.body.appendChild(el);
  console.error(err);
});
