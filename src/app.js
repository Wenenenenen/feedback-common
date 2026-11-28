// 坡度矩校验台前端逻辑（与 src/engine.js 同目录约定，发布时内联进 index.html）
import {
  loadSession, validateValue, fracToString, fracToNumber,
  MAX_EVENTS,
} from './engine.js';

const $ = (id) => document.getElementById(id);
const state = {
  session: null,
  loadErrors: [],
  explicitCells: new Set(),   // 导入时显式给出的格 key
  selected: null,             // [x,y]
  selectRect: null,           // 网格内 [x0,y0,x1,y1)
  lastResult: null,
  replay: null,               // {fresh, queries, errors, idx}
  drag: null,
};

// ---------- 通用 UI ----------
let toastTimer = null;
function toast(msg, bad = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast show' + (bad ? ' bad' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
}
function fmtFrac(f) {
  return `<span class="frac">${fracToString(f)}</span> ` +
    `<span class="frac dec">≈${fracToNumber(f).toPrecision(6)}</span>`;
}

// ---------- 网格画布 ----------
const gridCanvas = $('grid');
const gctx = gridCanvas.getContext('2d');
function setupHiDPI(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w: rect.width, h: rect.height };
}
function cellFromEvent(ev) {
  const s = state.session;
  if (!s) return null;
  const rect = gridCanvas.getBoundingClientRect();
  const px = (ev.clientX - rect.left) / rect.width;
  const py = (ev.clientY - rect.top) / rect.height;
  const x = Math.floor(px * s.width);
  const y = Math.floor(py * s.height);
  if (x < 0 || x >= s.width || y < 0 || y >= s.height) return null;
  return [x, y];
}
function drawGrid() {
  const s = state.session;
  if (!s) return;
  const { w, h } = setupHiDPI(gridCanvas);
  const cw = w / s.width, ch = h / s.height;
  const styles = getComputedStyle(document.documentElement);
  const line = styles.getPropertyValue('--line-soft').trim() || '#1b222c';
  const accent = styles.getPropertyValue('--accent').trim() || '#4ea1ff';
  const warn = styles.getPropertyValue('--warn').trim() || '#e0a23d';
  const good = styles.getPropertyValue('--good').trim() || '#3fbf7f';
  gctx.clearRect(0, 0, w, h);
  // 权重热力底
  let maxW = 1;
  for (let y = 0; y < s.height; y++) {
    for (let x = 0; x < s.width; x++) maxW = Math.max(maxW, s.getCell(x, y).w);
  }
  for (let y = 0; y < s.height; y++) {
    for (let x = 0; x < s.width; x++) {
      const raw = s.getCell(x, y);
      const t = raw.w / maxW;
      gctx.fillStyle = shade(accent, 0.08 + t * 0.55);
      gctx.fillRect(x * cw, y * ch, Math.ceil(cw), Math.ceil(ch));
      if (raw.w === 0) {
        gctx.fillStyle = hexA(warn, 0.5);
        gctx.fillRect(x * cw, y * ch, Math.ceil(cw), Math.ceil(ch));
      }
      if (state.explicitCells.has(s.key(x, y))) {
        gctx.strokeStyle = hexA(good, 0.9);
        gctx.lineWidth = 1.5;
        gctx.strokeRect(x * cw + 1, y * ch + 1, Math.max(cw - 2, 1), Math.max(ch - 2, 1));
      }
    }
  }
  // 网格线（大网格时降密度避免糊成一团）
  gctx.strokeStyle = line;
  gctx.lineWidth = 1;
  const step = Math.max(1, Math.ceil(Math.max(s.width, s.height) / 128));
  gctx.beginPath();
  for (let x = 0; x <= s.width; x += step) {
    gctx.moveTo(x * cw, 0); gctx.lineTo(x * cw, h);
  }
  for (let y = 0; y <= s.height; y += step) {
    gctx.moveTo(0, y * ch); gctx.lineTo(w, y * ch);
  }
  gctx.stroke();
  // 框选
  if (state.selectRect) {
    const [x0, y0, x1, y1] = state.selectRect;
    gctx.fillStyle = hexA(accent, 0.18);
    gctx.fillRect(x0 * cw, y0 * ch, (x1 - x0) * cw, (y1 - y0) * ch);
    gctx.strokeStyle = accent;
    gctx.lineWidth = 2;
    gctx.strokeRect(x0 * cw, y0 * ch, (x1 - x0) * cw, (y1 - y0) * ch);
  }
  // 单格选中
  if (state.selected) {
    const [x, y] = state.selected;
    gctx.strokeStyle = '#ffffff';
    gctx.lineWidth = 2;
    gctx.strokeRect(x * cw + 0.5, y * ch + 0.5, cw - 1, ch - 1);
  }
}
function hexA(hex, a) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function shade(hex, alpha) { return hexA(hex, alpha); }

gridCanvas.addEventListener('pointerdown', (ev) => {
  const c = cellFromEvent(ev);
  if (!c) return;
  gridCanvas.setPointerCapture(ev.pointerId);
  state.drag = { start: c, end: c, moved: false };
  state.selected = c;
  loadCellToForm(c[0], c[1]);
  drawGrid();
});
gridCanvas.addEventListener('pointermove', (ev) => {
  const c = cellFromEvent(ev);
  if (!c) return;
  const raw = state.session ? state.session.getCell(c[0], c[1]) : null;
  $('hover-chip').textContent = raw ? `[${c[0]},${c[1]}] w=${raw.w}` : '—';
  if (state.drag) {
    if (c[0] !== state.drag.start[0] || c[1] !== state.drag.start[1]) state.drag.moved = true;
    state.drag.end = c;
    const [sx, sy] = state.drag.start;
    state.selectRect = [
      Math.min(sx, c[0]), Math.min(sy, c[1]),
      Math.max(sx, c[0]) + 1, Math.max(sy, c[1]) + 1,
    ];
    $('select-chip').textContent = `框选 ${state.selectRect.join(',')}`;
    syncRectInputs(state.selectRect);
    drawGrid();
  }
});
gridCanvas.addEventListener('pointerup', () => {
  if (!state.drag) return;
  if (!state.drag.moved) { state.selectRect = null; $('select-chip').textContent = '未框选'; }
  else if (state.selectRect) { syncRectInputs(state.selectRect); runRectQuery(); }
  state.drag = null;
  drawGrid();
});
window.addEventListener('resize', () => { drawGrid(); drawEllipse(); });

// ---------- 椭圆（2x2 对称协方差特征分解） ----------
const ellCanvas = $('ellipse');
const ectx = ellCanvas.getContext('2d');
function eig2(a, b, d) {
  // 对称矩阵 [[a,b],[b,d]]
  const tr = a + d, det = a * d - b * b;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const l1 = tr / 2 + disc, l2 = tr / 2 - disc;
  let ang;
  if (Math.abs(b) < 1e-15) ang = a >= d ? 0 : Math.PI / 2;
  else ang = Math.atan2(l1 - a, b); // 特征向量 (l1-a, b)
  return { l1: Math.sqrt(Math.max(0, l1)), l2: Math.sqrt(Math.max(0, l2)), ang };
}
function drawEllipse() {
  const r = state.lastResult;
  const { w, h } = setupHiDPI(ellCanvas);
  const styles = getComputedStyle(document.documentElement);
  const line = styles.getPropertyValue('--line-soft').trim() || '#1b222c';
  const accent = styles.getPropertyValue('--accent').trim() || '#4ea1ff';
  const fgDim = styles.getPropertyValue('--fg-dim').trim() || '#9aa7b6';
  ectx.clearRect(0, 0, w, h);
  const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 26;
  // 坐标轴
  ectx.strokeStyle = line; ectx.lineWidth = 1;
  ectx.beginPath(); ectx.moveTo(14, cy); ectx.lineTo(w - 14, cy);
  ectx.moveTo(cx, 14); ectx.lineTo(cx, h - 14); ectx.stroke();
  ectx.fillStyle = fgDim; ectx.font = '11px monospace';
  ectx.fillText('坡度 x', w - 48, cy - 6); ectx.fillText('坡度 y', cx + 6, 24);
  if (!r || !r.samples) {
    ectx.fillStyle = fgDim; ectx.textAlign = 'center';
    ectx.fillText(r ? '无样本（总权为 0）' : '暂无查询', cx, cy);
    ectx.textAlign = 'start';
    return;
  }
  const a = fracToNumber(r.cov[0]), b = fracToNumber(r.cov[1]), d = fracToNumber(r.cov[2]);
  const mx = fracToNumber(r.mean[0]), my = fracToNumber(r.mean[1]);
  const { l1, l2, ang } = eig2(a, b, d);
  // 自动缩放：以 1σ 半轴最大值适配画布
  const maxAxis = Math.max(l1, l2, 1e-9);
  const scale = R / (maxAxis * 1.25);
  // 均值点（先画在数据坐标，y 轴翻转到屏幕）
  const px = cx + mx * scale, py = cy - my * scale;
  ectx.save();
  ectx.translate(px, py);
  ectx.rotate(-ang); // 屏幕 y 翻转，角度取负
  ectx.fillStyle = hexA(accent, 0.22);
  ectx.strokeStyle = accent; ectx.lineWidth = 2;
  ectx.beginPath();
  ectx.ellipse(0, 0, Math.max(l1 * scale, 0.5), Math.max(l2 * scale, 0.5), 0, 0, Math.PI * 2);
  ectx.fill(); ectx.stroke();
  // 主轴方向线
  ectx.strokeStyle = hexA(accent, 0.7); ectx.lineWidth = 1;
  ectx.beginPath(); ectx.moveTo(-l1 * scale, 0); ectx.lineTo(l1 * scale, 0); ectx.stroke();
  ectx.restore();
  ectx.fillStyle = accent;
  ectx.beginPath(); ectx.arc(px, py, 3.5, 0, Math.PI * 2); ectx.fill();
  ectx.fillStyle = fgDim; ectx.font = '11px monospace';
  ectx.fillText(`μ=(${mx.toPrecision(4)}, ${my.toPrecision(4)})`, px + 7, py - 7);
  ectx.fillText(`σ₁=${l1.toPrecision(4)} σ₂=${l2.toPrecision(4)} θ=${(ang * 180 / Math.PI).toFixed(1)}°`, 16, h - 12);
}

// ---------- 表单 ----------
function loadCellToForm(x, y) {
  const raw = state.session.getCell(x, y);
  $('in-x').value = x; $('in-y').value = y;
  $('in-w').value = raw.w; $('in-turn').value = raw.turn;
  $('in-mx').value = raw.mean[0]; $('in-my').value = raw.mean[1];
  $('in-cxx').value = raw.cov[0]; $('in-cxy').value = raw.cov[1]; $('in-cyy').value = raw.cov[2];
  $('in-mirror').value = String(raw.mirror);
}
function readForm() {
  const num = (id) => Number($(id).value);
  return {
    w: num('in-w'),
    mean: [num('in-mx'), num('in-my')],
    cov: [num('in-cxx'), num('in-cxy'), num('in-cyy')],
    turn: num('in-turn'), mirror: $('in-mirror').value === 'true',
  };
}
function syncRectInputs(rect) {
  $('in-x0').value = rect[0]; $('in-y0').value = rect[1];
  $('in-x1').value = rect[2]; $('in-y1').value = rect[3];
}
$('btn-apply').addEventListener('click', () => {
  if (!state.session) return toast('请先导入数据', true);
  const x = Number($('in-x').value), y = Number($('in-y').value);
  const value = readForm();
  const check = validateValue(value);
  if (!check.ok) {
    $('edit-status').innerHTML = `<span class="badge bad">编辑被拒绝</span><span class="err">格 [${x},${y}]：${check.errors.join('；')}</span>`;
    toast(`编辑失败：${check.errors[0]}`, true);
    return;
  }
  const r = state.session.edit(x, y, value);
  if (!r.ok) {
    $('edit-status').innerHTML = `<span class="badge bad">编辑被拒绝</span><span class="err">${r.errors.join('；')}</span>`;
    return;
  }
  $('edit-status').innerHTML = `<span class="badge good">已写入</span> 格 [${x},${y}]，公共坐标矩已更新`;
  state.selected = [x, y];
  drawGrid();
  if (state.selectRect) runRectQuery();
});
$('btn-query').addEventListener('click', () => {
  if (!state.session) return;
  const x = Number($('in-x').value), y = Number($('in-y').value);
  syncRectInputs([x, y, x + 1, y + 1]);
  runRectQuery();
});

// ---------- 查询 ----------
function runRectQuery() {
  const s = state.session;
  if (!s) return;
  const rect = ['in-x0', 'in-y0', 'in-x1', 'in-y1'].map((id) => Number($(id).value));
  if (rect.some((v) => !Number.isInteger(v))) {
    toast('矩形坐标必须是整数', true); return;
  }
  const r = s.query(rect);
  if (!r.ok) { toast(r.errors[0], true); return; }
  state.lastResult = r;
  renderQuery(r);
  drawEllipse();
}
function renderQuery(r) {
  const box = $('query-result');
  if (!r.samples) {
    box.innerHTML = `<div class="metric" style="margin-top:8px"><div class="lab">矩形 ${r.rect.join(',')}</div>
      <div class="val" style="color:var(--warn)">无样本（总权为 0）</div></div>`;
    return;
  }
  box.innerHTML = `
    <div class="metric-row" style="margin-top:8px">
      <div class="metric"><div class="lab">总权重</div><div class="val">${r.weight}</div></div>
      <div class="metric"><div class="lab">均值 μx</div><div class="val">${fmtFrac(r.mean[0])}</div></div>
      <div class="metric"><div class="lab">均值 μy</div><div class="val">${fmtFrac(r.mean[1])}</div></div>
    </div>
    <dl class="kv" style="margin-top:10px">
      <dt>cov xx</dt><dd>${fmtFrac(r.cov[0])}</dd>
      <dt>cov xy</dt><dd>${fmtFrac(r.cov[1])}</dd>
      <dt>cov yy</dt><dd>${fmtFrac(r.cov[2])}</dd>
    </dl>
    <div class="small" style="margin-top:6px">矩形 [${r.rect.join(', ')})，分数已约分；含不同均值格间散布</div>`;
}
$('btn-rect-query').addEventListener('click', runRectQuery);

// ---------- 载入 ----------
function ingest(obj, sourceName) {
  let loaded;
  try { loaded = loadSession(obj); }
  catch (e) { toast(`载入失败：${e.message}`, true); return false; }
  state.session = loaded.session;
  state.loadErrors = loaded.loadErrors;
  state.explicitCells = new Set();
  for (const c of obj.cells || []) {
    if (Array.isArray(c.at) && c.at[0] >= 0 && c.at[0] < loaded.session.width &&
        c.at[1] >= 0 && c.at[1] < loaded.session.height) {
      state.explicitCells.add(loaded.session.key(c.at[0], c.at[1]));
    }
  }
  state.selected = null; state.selectRect = null; state.lastResult = null; state.replay = null;
  $('grid-meta').textContent = `${sourceName} · ${loaded.session.width}×${loaded.session.height} · 事件 ${loaded.eventsKept}`;
  $('grid-dims').textContent = `${loaded.session.width} × ${loaded.session.height}`;
  $('grid-status').innerHTML = loaded.loadErrors.length
    ? `<span class="badge bad">${loaded.loadErrors.length} 处载入问题</span><span class="small">详见回放日志区</span>`
    : `<span class="badge good">载入干净</span>`;
  if (loaded.truncated) toast(`事件超过 ${MAX_EVENTS}，仅保留前 ${MAX_EVENTS} 条`, true);
  else if (loaded.loadErrors.length) toast(`${loaded.loadErrors.length} 处格/事件被拒，已隔离`, true);
  else toast('载入完成');
  loadCellToForm(0, 0);
  syncRectInputs([0, 0, Math.min(4, loaded.session.width), Math.min(4, loaded.session.height)]);
  $('replay-scrub').max = String(loaded.session.events.length);
  $('replay-scrub').value = '0'; $('replay-scrub').disabled = loaded.session.events.length === 0;
  renderReplayLog(loaded.loadErrors, true);
  drawGrid(); drawEllipse();
  return true;
}
$('btn-load').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', async (ev) => {
  const f = ev.target.files[0];
  if (!f) return;
  try {
    const obj = JSON.parse(await f.text());
    ingest(obj, f.name);
  } catch (e) { toast(`JSON 解析失败：${e.message}`, true); }
  ev.target.value = '';
});
$('btn-sample').addEventListener('click', async () => {
  try {
    const obj = await (await fetch('./samples/slope-moments.json')).json();
    ingest(obj, '内置示例');
  } catch (e) {
    // 内联发布后无相对路径时的兜底样本
    ingest(fallbackSample(), '内置示例');
  }
});
// 拖放
const drop = $('drop-hint');
['dragover', 'dragenter'].forEach((evName) =>
  document.body.addEventListener(evName, (ev) => { ev.preventDefault(); drop.classList.add('drag'); }));
['dragleave', 'drop'].forEach((evName) =>
  document.body.addEventListener(evName, (ev) => { ev.preventDefault(); drop.classList.remove('drag'); }));
document.body.addEventListener('drop', async (ev) => {
  const f = ev.dataTransfer.files[0];
  if (!f) return;
  try { ingest(JSON.parse(await f.text()), f.name); }
  catch (e) { toast(`JSON 解析失败：${e.message}`, true); }
});
function fallbackSample() {
  return {
    width: 4, height: 3,
    default: { w: 1, mean: [0, 0], cov: [1, 0, 1], turn: 0, mirror: false },
    cells: [{ at: [3, 1], value: { w: 2, mean: [2, 1], cov: [4, 1, 2], turn: 1, mirror: true } }],
    events: [
      { type: 'query', rect: [-1, 0, 2, 2] },
      { type: 'edit', at: [0, 0], value: { w: 0, mean: [0, 0], cov: [0, 0, 0], turn: 0, mirror: false } },
      { type: 'query', rect: [-1, 0, 2, 2] },
    ],
  };
}

// ---------- 回放 ----------
function ensureReplay() {
  const s = state.session;
  // 回放基于当前会话状态的全新副本，不污染交互态
  state.replay = {
    fresh: s.fork(), queries: [], errors: [], idx: 0,
    events: s.events,
  };
}
$('btn-replay-all').addEventListener('click', () => {
  if (!state.session) return toast('请先导入数据', true);
  const t0 = performance.now();
  const rep = state.session.replay();
  const dt = performance.now() - t0;
  state.replay = { ...rep, idx: state.session.events.length, events: state.session.events };
  $('m-time').textContent = `${dt.toFixed(0)} ms`;
  $('m-failed').textContent = String(rep.stats.failedEdits);
  $('m-queries').textContent = String(rep.stats.queries);
  $('replay-badge').textContent = dt <= 15000 ? '达标 ≤15s' : '超时 >15s';
  $('replay-badge').className = 'badge ' + (dt <= 15000 ? 'good' : 'bad');
  $('replay-status').textContent =
    `回放 ${rep.stats.replayed} 事件：编辑 ${rep.stats.edits}（失败 ${rep.stats.failedEdits}），查询 ${rep.stats.queries}`;
  $('replay-scrub').value = String(rep.stats.replayed);
  $('replay-progress').style.width = `${(rep.stats.replayed / Math.max(1, state.session.events.length)) * 100}%`;
  renderReplayLog(rep.errors, false, rep.queries);
  // 满额回放后展示最后一条查询
  if (rep.queries.length) {
    const last = rep.queries[rep.queries.length - 1];
    state.lastResult = last; renderQuery(last); syncRectInputs(last.rect); drawEllipse();
  }
  toast(dt <= 15000 ? `满额回放 ${dt.toFixed(0)}ms，达标` : `回放 ${dt.toFixed(0)}ms，超时`, dt > 15000);
});
$('btn-step').addEventListener('click', () => {
  if (!state.session) return;
  if (!state.replay || state.replay.fresh === undefined) ensureReplay();
  const rp = state.replay;
  if (rp.idx >= rp.events.length) return toast('已到事件末尾');
  const ev = rp.events[rp.idx];
  if (ev.type === 'query') {
    const r = rp.fresh.query(ev.rect);
    if (r.ok) { rp.queries.push({ seq: rp.idx, ...r }); state.lastResult = r; renderQuery(r); syncRectInputs(r.rect); drawEllipse(); }
    else rp.errors.push({ seq: rp.idx, type: 'query', errors: r.errors });
  } else {
    const r = rp.fresh.edit(ev.at[0], ev.at[1], ev.value);
    if (!r.ok) rp.errors.push({ seq: rp.idx, type: 'edit', at: ev.at, errors: r.errors });
  }
  rp.idx++;
  $('replay-scrub').value = String(rp.idx);
  $('replay-progress').style.width = `${(rp.idx / Math.max(1, rp.events.length)) * 100}%`;
  $('replay-status').textContent = `单步 ${rp.idx}/${rp.events.length}：${ev.type}${ev.at ? ' [' + ev.at + ']' : ''}`;
  renderReplayLog(rp.errors, false, rp.queries);
});
$('btn-reset-replay').addEventListener('click', () => {
  state.replay = null;
  $('replay-scrub').value = '0'; $('replay-progress').style.width = '0%';
  $('replay-badge').textContent = '未开始'; $('replay-badge').className = 'badge';
  $('m-time').textContent = $('m-failed').textContent = $('m-queries').textContent = '—';
  $('replay-status').textContent = '—';
  renderReplayLog(state.loadErrors, true);
});
function renderReplayLog(errors, isLoad, queries = null) {
  const el = $('replay-log');
  const parts = [];
  if (isLoad && errors.length) {
    parts.push('<table><thead><tr><th>#</th><th>对象</th><th>问题</th></tr></thead><tbody>');
    for (const e of errors.slice(0, 500)) {
      parts.push(`<tr><td>${e.index}</td><td>${e.type}${e.cell ? ' [' + e.cell + ']' : ''}</td>
        <td class="err" style="color:var(--bad)">${e.errors.join('<br>')}</td></tr>`);
    }
    parts.push('</tbody></table>');
    if (errors.length > 500) parts.push(`<div class="small">仅显示前 500 条，共 ${errors.length} 条</div>`);
  } else if (!isLoad) {
    parts.push(`<div class="small" style="margin-bottom:6px">失败编辑/查询 ${errors.length} 条${queries ? `；成功查询 ${queries.length} 条` : ''}</div>`);
    if (errors.length) {
      parts.push('<table><thead><tr><th>seq</th><th>类型</th><th>问题</th></tr></thead><tbody>');
      for (const e of errors.slice(0, 500)) {
        parts.push(`<tr><td>${e.seq}</td><td>${e.type}${e.at ? ' [' + e.at + ']' : ''}</td>
          <td style="color:var(--bad)">${e.errors.join('<br>')}</td></tr>`);
      }
      parts.push('</tbody></table>');
    }
    if (queries && queries.length) {
      parts.push('<table style="margin-top:8px"><thead><tr><th>seq</th><th>W</th><th>μx</th><th>μy</th><th>cov(xx,xy,yy)</th></tr></thead><tbody>');
      for (const q of queries.slice(-300)) {
        parts.push(q.samples
          ? `<tr><td>${q.seq}</td><td class="num">${q.weight}</td>
             <td>${fracToString(q.mean[0])}</td><td>${fracToString(q.mean[1])}</td>
             <td>${q.cov.map(fracToString).join('<br>')}</td></tr>`
          : `<tr><td>${q.seq}</td><td colspan="4" style="color:var(--warn)">无样本</td></tr>`);
      }
      parts.push('</tbody></table>');
      if (queries.length > 300) parts.push(`<div class="small">仅显示最近 300 条查询，共 ${queries.length} 条；完整结果请导出</div>`);
    }
  } else {
    parts.push('<div class="small">载入无错误。满额回放后此处显示失败事件与查询分数。</div>');
  }
  el.innerHTML = parts.join('');
}

// ---------- 导出 ----------
$('btn-export').addEventListener('click', () => {
  if (!state.session) return toast('请先导入数据', true);
  const t0 = performance.now();
  const rep = state.session.replay();
  const dt = performance.now() - t0;
  const payload = {
    generatedAt: new Date().toISOString(),
    grid: { width: state.session.width, height: state.session.height },
    replay: {
      elapsedMs: Math.round(dt), within15s: dt <= 15000,
      stats: rep.stats, failedEvents: rep.errors,
    },
    queries: rep.queries.map((q) => q.samples ? {
      seq: q.seq, rect: q.rect, samples: true,
      weight: q.weight.toString(),
      mean: q.mean.map((f) => ({ num: f.num.toString(), den: f.den.toString(), text: fracToString(f) })),
      cov: q.cov.map((f) => ({ num: f.num.toString(), den: f.den.toString(), text: fracToString(f) })),
    } : { seq: q.seq, rect: q.rect, samples: false }),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'slope-moment-query-results.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`已导出 ${rep.queries.length} 条查询（精确分数，回放 ${dt.toFixed(0)}ms）`);
});

// ---------- 主题 ----------
$('theme-toggle').addEventListener('click', () => {
  const root = document.documentElement;
  const darkNow = (root.dataset.theme ||
    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
  root.dataset.theme = darkNow ? 'light' : 'dark';
  drawGrid(); drawEllipse();
});

// 初始空态
drawGrid(); drawEllipse();
