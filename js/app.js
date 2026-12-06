/* app.js — 页面交互：切帧、调预算、包围盒/树结构对比、射线核对、导出 JSON。 */
'use strict';

const $ = (id) => document.getElementById(id);

const state = {
  caseData: null,
  caseName: '',
  budget: 16,
  cache: new Map(),     // budget -> {results, finalTree}
  frame: 0,
  view: 'rebuilt',      // refit | rebuilt
  proj: 'xy',
  showRays: true,
  showLeaves: true,
  maxDepth: 6,
  prepared: null,       // 每帧 prepareFrame 缓存
};

const TIME_BUDGET_MS = 2000;

/* ---------------- 加载与计算 ---------------- */

function showError(msg) {
  const bar = $('error-bar');
  if (!msg) { bar.hidden = true; return; }
  bar.textContent = msg;
  bar.hidden = false;
}

function loadCase(data, name) {
  try {
    BVHCore.validateCase(data);
  } catch (e) {
    showError('场景校验失败：' + e.message);
    return;
  }
  showError('');
  state.caseData = data;
  state.caseName = name;
  state.budget = BVHCore.clampBudget(data.budget != null ? data.budget : 16);
  state.cache.clear();
  state.prepared = data.frames.map(f => BVHCore.prepareFrame(f));
  state.frame = 0;
  $('budget-slider').value = state.budget;
  $('budget-input').value = state.budget;
  $('frame-slider').max = data.frames.length - 1;
  $('controls').hidden = false;
  $('stats').hidden = false;
  $('main').hidden = false;
  $('btn-export').disabled = false;
  recompute();
}

function currentRun() {
  let run = state.cache.get(state.budget);
  if (!run) {
    const t0 = performance.now();
    run = BVHCore.runSequence(state.caseData, state.budget, { snapshot: true });
    run.total_ms = performance.now() - t0;
    state.cache.set(state.budget, run);
  }
  return run;
}

function recompute() {
  const run = currentRun();
  const nFrames = state.caseData.frames.length;
  if (state.frame >= nFrames) state.frame = nFrames - 1;
  $('frame-slider').value = state.frame;
  const maxMs = Math.max(...run.results.map(r => r.update_ms));
  $('footer-info').textContent =
    `${state.caseName}：${state.caseData.frames.length} 帧，${state.caseData.frames[0].primitives.length} 图元，` +
    `${state.caseData.rays.length} 条射线；预算 ${state.budget} 下全序列重算 ${run.total_ms.toFixed(1)}ms，` +
    `单帧最大更新 ${maxMs.toFixed(1)}ms（限制 ${TIME_BUDGET_MS}ms）` +
    (maxMs > TIME_BUDGET_MS ? ' —— 超时！' : '');
  $('footer-info').style.color = maxMs > TIME_BUDGET_MS ? 'var(--bad)' : '';
  render();
}

/* ---------------- 渲染 ---------------- */

function fmt(x, digits) {
  if (x == null) return '–';
  if (!isFinite(x)) return String(x);
  return Number(x).toPrecision(digits || 7);
}

function render() {
  const run = currentRun();
  const r = run.results[state.frame];
  $('frame-label').textContent = `${state.frame} / ${state.caseData.frames.length - 1}`;

  // 统计卡片
  $('st-refit').textContent = fmt(r.refit_sah);
  $('st-rebuilt').textContent = fmt(r.rebuilt_sah);
  const delta = r.refit_sah - r.rebuilt_sah;
  const pct = r.refit_sah ? (100 * delta / r.refit_sah) : 0;
  const dEl = $('st-delta');
  dEl.textContent = state.frame === 0 ? '–（初始构树）' : `${fmt(delta)}（${pct.toFixed(2)}%）`;
  dEl.className = 'stat-v mono ' + (delta > 1e-12 ? 'good' : '');
  $('st-selected').textContent = r.selected_nodes.length ? r.selected_nodes.join(', ') : '（无）';
  $('st-budget').textContent = `${r.used_budget} / ${r.budget}`;
  const tEl = $('st-time');
  tEl.textContent = state.frame === 0 ? '0 ms' : `${r.update_ms.toFixed(1)} ms`;
  tEl.className = 'stat-v mono ' + (r.update_ms > TIME_BUDGET_MS ? 'bad' : r.update_ms > TIME_BUDGET_MS / 2 ? 'warn' : 'good');

  drawCanvas(r);
  renderTree(r);
  renderRayTable(r);
}

/* ---------------- 包围盒投影 ---------------- */

const PROJ_AXES = { xy: [0, 1], xz: [0, 2], yz: [1, 2] };

function depthColor(depth) {
  const hue = (depth * 47) % 360;
  return `hsla(${hue}, 70%, 60%, 0.85)`;
}

function drawCanvas(r) {
  const cv = $('canvas');
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);

  const tree = state.view === 'refit' ? r.refit_tree : r.rebuilt_tree;
  if (!tree) return;
  const [ax, ay] = PROJ_AXES[state.proj];

  // 场景范围（根盒 + 5% 边距）
  let minX = tree.bmin[ax], maxX = tree.bmax[ax], minY = tree.bmin[ay], maxY = tree.bmax[ay];
  const padX = (maxX - minX || 1) * 0.05, padY = (maxY - minY || 1) * 0.05;
  minX -= padX; maxX += padX; minY -= padY; maxY += padY;
  const sx = W / (maxX - minX), sy = H / (maxY - minY);
  const s = Math.min(sx, sy);
  const ox = (W - s * (maxX - minX)) / 2, oy = (H - s * (maxY - minY)) / 2;
  const px = (x) => ox + (x - minX) * s;
  const py = (y) => H - (oy + (y - minY) * s); // y 翻转，符合直觉

  // 节点盒（限深）
  const hl = new Set(state.view === 'refit' ? r.selected_nodes : r.rebuilt_roots);
  const st = [[tree, 0]];
  const boxes = [];
  while (st.length) {
    const [n, d] = st.pop();
    if (d > state.maxDepth && !(state.showLeaves && n.prims)) continue;
    if (n.prims && !state.showLeaves && d > state.maxDepth) continue;
    boxes.push([n, d]);
    if (!n.prims) { st.push([n.left, d + 1]); st.push([n.right, d + 1]); }
  }
  boxes.sort((a, b) => a[1] - b[1]);
  for (const [n, d] of boxes) {
    const x0 = px(n.bmin[ax]), x1 = px(n.bmax[ax]);
    const y0 = py(n.bmax[ay]), y1 = py(n.bmin[ay]);
    ctx.strokeStyle = depthColor(d);
    ctx.lineWidth = hl.has(n.id) ? 3 : 1;
    if (hl.has(n.id)) ctx.strokeStyle = '#ff5cf0';
    ctx.strokeRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
  }

  // 射线
  if (state.showRays) {
    const F = state.prepared[state.frame];
    for (const rs of r.ray_stats) {
      const ray = state.caseData.rays.find(x => x.id === rs.ray_id);
      if (!ray) continue;
      const stat = state.view === 'refit' ? rs.refit : rs.rebuilt;
      const tEnd = stat.hit_t != null ? stat.hit_t : ray.tmax;
      const x0 = px(ray.origin[ax]), y0 = py(ray.origin[ay]);
      const x1 = px(ray.origin[ax] + ray.dir[ax] * tEnd);
      const y1 = py(ray.origin[ay] + ray.dir[ay] * tEnd);
      ctx.strokeStyle = stat.hit_prim_id >= 0 ? 'rgba(76,195,138,0.7)' : 'rgba(138,151,168,0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
      ctx.fillStyle = '#e8edf5';
      ctx.beginPath(); ctx.arc(x0, y0, 2.5, 0, 7); ctx.fill();
      if (stat.hit_t != null) {
        ctx.fillStyle = '#4cc38a';
        ctx.beginPath(); ctx.arc(x1, y1, 3, 0, 7); ctx.fill();
      }
    }
  }

  ctx.fillStyle = 'rgba(138,151,168,0.9)';
  ctx.font = '11px sans-serif';
  ctx.fillText(`投影 ${state.proj.toUpperCase()} · ${boxes.length} 个节点盒 · 视图：${state.view === 'refit' ? '仅 Refit' : '最优重建后'}`, 8, H - 8);
}

/* ---------------- 树结构视图 ---------------- */

function renderTree(r) {
  const tree = state.view === 'refit' ? r.refit_tree : r.rebuilt_tree;
  const hl = new Set(state.view === 'refit' ? r.selected_nodes : r.rebuilt_roots);
  const MAX_ROWS = 4000;
  const lines = [];
  let count = 0, total = 0;
  const st = [[tree, 0]];
  while (st.length) {
    const [n, d] = st.pop();
    total++;
    if (count < MAX_ROWS) {
      count++;
      const indent = '  '.repeat(Math.min(d, 40));
      const tag = n.prims ? `L prims=[${n.prims.join(',')}]` : `I w=${n.weight}`;
      const cls = hl.has(n.id) ? 'sel' : (n.prims ? 'leaf' : '');
      lines.push(`<span class="${cls}">${indent}#${n.id} ${tag} SA=${fmt(n.sa, 5)}</span>`);
    }
    if (!n.prims) { st.push([n.right, d + 1]); st.push([n.left, d + 1]); }
  }
  if (total > MAX_ROWS) lines.push(`<span>… 共 ${total} 节点，仅显示前 ${MAX_ROWS} 个（前序）</span>`);
  $('tree-view').innerHTML = lines.join('\n');
}

/* ---------------- 射线核对表 ---------------- */

function renderRayTable(r) {
  const tbody = $('ray-table').querySelector('tbody');
  const rows = [];
  let nMismatch = 0;
  for (const rs of r.ray_stats) {
    const a = rs.refit, b = rs.rebuilt;
    const samePrim = a.hit_prim_id === b.hit_prim_id;
    const sameT = (a.hit_t == null && b.hit_t == null) ||
      (a.hit_t != null && b.hit_t != null && Math.abs(a.hit_t - b.hit_t) <= 1e-9 * Math.max(1, Math.abs(a.hit_t)));
    const ok = samePrim && sameT;
    if (!ok) nMismatch++;
    rows.push(
      `<tr class="${ok ? '' : 'mismatch'}">` +
      `<td>${rs.ray_id}</td>` +
      `<td>${a.hit_prim_id}</td><td>${fmt(a.hit_t)}</td><td>${a.visited_nodes}</td><td>${a.tri_tests}</td>` +
      `<td>${b.hit_prim_id}</td><td>${fmt(b.hit_t)}</td><td>${b.visited_nodes}</td><td>${b.tri_tests}</td>` +
      `<td class="${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✗'}</td></tr>`
    );
  }
  tbody.innerHTML = rows.join('');
  const title = $('ray-panel-title');
  title.textContent = `射线核对（Refit vs 重建：命中必须一致）— ${r.ray_stats.length} 条，` +
    (nMismatch ? `${nMismatch} 条不一致！` : '全部一致');
  title.style.color = nMismatch ? 'var(--bad)' : '';
}

/* ---------------- 导出 ---------------- */

function exportJSON() {
  const run = currentRun();
  const out = BVHCore.exportResults(state.caseData, state.budget, run.results);
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `bvh-results-${state.caseName.replace(/\W+/g, '_')}-B${state.budget}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------------- 事件绑定 ---------------- */

$('btn-sample').addEventListener('click', () => loadCase(SAMPLE_CASE, 'moving_clusters.json'));
$('btn-export').addEventListener('click', exportJSON);
$('file-input').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    try { loadCase(JSON.parse(rd.result), f.name); }
    catch (err) { showError('JSON 解析失败：' + err.message); }
  };
  rd.readAsText(f);
  e.target.value = '';
});

$('btn-prev').addEventListener('click', () => { if (state.frame > 0) { state.frame--; recompute(); } });
$('btn-next').addEventListener('click', () => {
  if (state.frame < state.caseData.frames.length - 1) { state.frame++; recompute(); }
});
$('frame-slider').addEventListener('input', (e) => { state.frame = Number(e.target.value); render(); });

let budgetTimer = null;
function onBudget(v) {
  state.budget = BVHCore.clampBudget(v);
  $('budget-slider').value = state.budget;
  $('budget-input').value = state.budget;
  clearTimeout(budgetTimer);
  budgetTimer = setTimeout(recompute, 120); // 拖动防抖
}
$('budget-slider').addEventListener('input', (e) => onBudget(e.target.value));
$('budget-input').addEventListener('change', (e) => onBudget(e.target.value));

$('view-seg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state.view = b.dataset.view;
  for (const x of $('view-seg').children) x.classList.toggle('on', x === b);
  render();
});
$('proj-seg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state.proj = b.dataset.proj;
  for (const x of $('proj-seg').children) x.classList.toggle('on', x === b);
  render();
});
$('chk-rays').addEventListener('change', (e) => { state.showRays = e.target.checked; render(); });
$('chk-leaves').addEventListener('change', (e) => { state.showLeaves = e.target.checked; render(); });
$('depth-input').addEventListener('change', (e) => {
  state.maxDepth = Math.max(0, Math.min(64, Number(e.target.value) || 0));
  render();
});

// 启动即载入内置样例
loadCase(SAMPLE_CASE, 'moving_clusters.json');
