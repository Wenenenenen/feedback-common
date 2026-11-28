'use strict';
/* global ContourEngine */

// ---------- 应用状态 ----------
const state = {
  data: null,              // 当前编辑中的数据（深拷贝）
  result: null,            // 当前数据对应的检查结果
  undoStack: [],           // {data, result} 快照
  clock: 0,                // 预览时刻
  problemKeys: new Set(),  // 当前结果中需高亮的边 key "ringId:edgeIndex"
  worker: null,
  seq: 0,
};

const $ = id => document.getElementById(id);
const el = {
  fileInput: $('fileInput'), loadSampleBtn: $('loadSampleBtn'), exportBtn: $('exportBtn'),
  resetBtn: $('resetBtn'), ringList: $('ringList'), checkBtn: $('checkBtn'),
  undoBtn: $('undoBtn'), statusBox: $('statusBox'), statusTitle: $('statusTitle'),
  statusDesc: $('statusDesc'), resultDetail: $('resultDetail'), failureList: $('failureList'),
  stage: $('stage'), svgStage: $('svgStage'), busy: $('busy'),
  slider: $('timeSlider'), timeVal: $('timeVal'), jumpBtn: $('jumpBtn'),
  playBtn: $('playBtn'), tickRow: $('tickRow'), ghostToggle: $('ghostToggle'),
  toast: $('toast'), themeBtn: $('themeBtn'), dataHint: $('dataHint'),
};

// ---------- Worker（blob 注入引擎源码，file:// 下也可用；失败回退主线程） ----------
function createWorker() {
  const node = document.getElementById('engine-source');
  const src = node.textContent;
  try {
    const blob = new Blob([src + '\nself.onmessage=e=>{const r=self.ContourEngine.check(e.data.data);self.postMessage({seq:e.data.seq,r});};'],
      { type: 'application/javascript' });
    const w = new Worker(URL.createObjectURL(blob));
    return w;
  } catch (err) {
    return null;
  }
}

function runCheck(data) {
  return new Promise((resolve) => {
    if (state.worker) {
      const seq = ++state.seq;
      const onMsg = (ev) => {
        if (ev.data.seq !== seq) return;
        state.worker.removeEventListener('message', onMsg);
        resolve(ev.data.r);
      };
      state.worker.addEventListener('message', onMsg);
      state.worker.postMessage({ seq, data });
    } else {
      setTimeout(() => resolve(ContourEngine.check(data)), 0);
    }
  });
}

// ---------- 工具 ----------
function deepCopy(o) { return JSON.parse(JSON.stringify(o)); }
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.toast.classList.remove('show'), 2600);
}
function edgeKey(ringId, edgeIndex) { return ringId + ':' + edgeIndex; }

// ---------- 数据载入 ----------
function loadData(data, sourceLabel) {
  // 先试算以验证输入合法性
  let probe;
  try { probe = ContourEngine.check(data); }
  catch (err) { toast('输入无效：' + err.message); return false; }
  pushUndo();
  state.data = data;
  state.result = null;
  state.clock = 0;
  state.problemKeys = new Set();
  el.dataHint.textContent = `已载入 ${sourceLabel}：${data.rings.length} 个环，共 ${probe.edgeCount} 条边。`;
  el.checkBtn.disabled = false;
  renderRingList();
  renderStage();
  setStatusIdle();
  el.slider.disabled = false;
  el.playBtn.disabled = false;
  el.slider.value = 0;
  updateTime(0);
  return true;
}

function pushUndo() {
  if (state.data) {
    state.undoStack.push({ data: deepCopy(state.data), result: state.result ? deepCopy(state.result) : null });
    if (state.undoStack.length > 50) state.undoStack.shift();
    el.undoBtn.disabled = false;
  }
}

el.undoBtn.addEventListener('click', () => {
  const prev = state.undoStack.pop();
  if (!prev) return;
  state.data = prev.data;
  state.result = prev.result;
  state.problemKeys = new Set();
  if (state.result && !state.result.ok) {
    for (const f of state.result.failures) {
      state.problemKeys.add(edgeKey(f.ringId, f.edgeIndex));
      if (f.ringId2 != null) state.problemKeys.add(edgeKey(f.ringId2, f.edgeIndex2));
    }
  }
  renderRingList();
  renderStage();
  renderResult();
  el.undoBtn.disabled = state.undoStack.length === 0;
  toast('已撤销，恢复上一份数据与结果');
});

el.fileInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (loadData(data, file.name)) toast('已导入 ' + file.name);
  } catch (err) {
    toast('JSON 解析失败：' + err.message);
  } finally {
    el.fileInput.value = '';
  }
});

el.loadSampleBtn.addEventListener('click', async () => {
  try {
    const resp = await fetch('samples/contour-morph.json');
    const data = await resp.json();
    if (loadData(data, '内置样本')) toast('已载入样本');
  } catch (err) {
    // file:// 或离线时的内置兜底样本
    const fallback = {
      rings: [
        { id: 'frame', role: 'outer', start: [[0, 0], [12, 0], [12, 8], [0, 8]],
          end: [[0, 0], [13, 0], [13, 8], [0, 8]], offset: 0 },
        { id: 'hole', role: 'hole', start: [[2, 2], [2, 4], [4, 4], [4, 2]],
          end: [[5, 3], [5, 5], [7, 5], [7, 3]], offset: 0 },
      ],
    };
    if (loadData(fallback, '内置样本')) toast('已载入样本（离线兜底）');
  }
});

el.resetBtn.addEventListener('click', () => {
  pushUndo();
  state.data = null; state.result = null; state.problemKeys = new Set();
  el.ringList.innerHTML = ''; el.stage.innerHTML = '';
  el.checkBtn.disabled = true; el.undoBtn.disabled = state.undoStack.length === 0;
  el.slider.disabled = true; el.jumpBtn.disabled = true; el.playBtn.disabled = true;
  el.tickRow.innerHTML = ''; el.resultDetail.hidden = true;
  setStatusIdle();
  el.dataHint.textContent = '已重置。导入 JSON 或载入样本开始。';
});

// ---------- 环编辑 UI ----------
function renderRingList() {
  el.ringList.innerHTML = '';
  state.data.rings.forEach((ring, ri) => {
    const card = document.createElement('div');
    card.className = 'ring-card';
    const n = ring.start.length;
    card.innerHTML = `
      <div class="head">
        <span class="name"></span>
        <span class="role-tag ${ring.role === 'hole' ? 'hole' : ''}">${ring.role === 'outer' ? '外环' : '孔'}</span>
        <span style="flex:1"></span>
        <button class="btn" data-act="toggle" type="button" style="padding:3px 9px">编辑</button>
      </div>
      <div class="meta"></div>
      <div class="edit"></div>`;
    card.querySelector('.name').textContent = ring.id;
    card.querySelector('.meta').textContent = `${n} 顶点 / ${n} 边 · offset=${ring.offset ?? 0}`;
    const edit = card.querySelector('.edit');

    const offRow = document.createElement('div');
    offRow.className = 'offset-row';
    offRow.innerHTML = `<label class="hint">循环偏移</label>`;
    const offInput = document.createElement('input');
    offInput.type = 'number'; offInput.value = ring.offset ?? 0;
    offInput.addEventListener('change', () => {
      const v = Math.trunc(Number(offInput.value) || 0);
      commitEdit(() => { ring.offset = v; });
    });
    offRow.appendChild(offInput);
    edit.appendChild(offRow);

    const grid = document.createElement('div');
    grid.className = 'coord-grid';
    for (let i = 0; i < n; i++) {
      grid.appendChild(makeCoordCell(ring, i, 'start', 'x'));
      grid.appendChild(makeCoordCell(ring, i, 'start', 'y'));
      grid.appendChild(makeCoordCell(ring, i, 'end', 'x'));
      grid.appendChild(makeCoordCell(ring, i, 'end', 'y'));
    }
    edit.appendChild(grid);

    card.querySelector('[data-act="toggle"]').addEventListener('click', () => {
      card.classList.toggle('open');
    });
    el.ringList.appendChild(card);
  });
}

function makeCoordCell(ring, i, phase, axis) {
  const cell = document.createElement('div');
  cell.className = 'cell';
  const label = document.createElement('label');
  label.textContent = `${phase === 'start' ? '起' : '终'}${i}.${axis}`;
  const input = document.createElement('input');
  input.type = 'number'; input.step = 'any'; input.value = ring[phase][i][axis === 'x' ? 0 : 1];
  input.addEventListener('change', () => {
    const v = Number(input.value);
    if (!Number.isFinite(v) || Math.abs(v) > 1000000) {
      input.classList.add('invalid'); toast('坐标需为有限数且绝对值 ≤ 1000000'); return;
    }
    input.classList.remove('invalid');
    commitEdit(() => { ring[phase][i][axis === 'x' ? 0 : 1] = v; });
  });
  cell.append(label, input);
  return cell;
}

// 任何编辑：入栈旧状态，清空旧结果，重绘
function commitEdit(mutator) {
  pushUndo();
  mutator();
  state.result = null;
  state.problemKeys = new Set();
  setStatusIdle();
  renderResult();
  renderStage();
}

// ---------- 运行检查 ----------
el.checkBtn.addEventListener('click', async () => {
  if (!state.data) return;
  el.busy.classList.add('show');
  const t0 = performance.now();
  try {
    const r = await runCheck(deepCopy(state.data));
    r.engineMs = performance.now() - t0;
    state.result = r;
    state.problemKeys = new Set();
    if (!r.ok) {
      for (const f of r.failures) {
        state.problemKeys.add(edgeKey(f.ringId, f.edgeIndex));
        if (f.ringId2 != null && f.edgeIndex2 != null) state.problemKeys.add(edgeKey(f.ringId2, f.edgeIndex2));
      }
    }
    renderResult();
    renderStage();
  } catch (err) {
    toast('检查失败：' + err.message);
  } finally {
    el.busy.classList.remove('show');
  }
});

function setStatusIdle() {
  el.statusBox.className = 'status idle';
  el.statusTitle.textContent = state.result ? (state.result.ok ? '校验通过' : '发现接触') : '等待检查';
  el.statusDesc.textContent = state.result
    ? `上次结果基于编辑前的数据，编辑后请重新运行检查。`
    : '载入数据并点击“运行检查”。';
  el.jumpBtn.disabled = true;
  el.tickRow.innerHTML = '';
}

function renderResult() {
  const r = state.result;
  if (!r) { el.resultDetail.hidden = true; setStatusIdle(); return; }
  if (r.ok) {
    el.statusBox.className = 'status ok';
    el.statusTitle.textContent = '✓ 全程无接触';
    el.statusDesc.textContent = `${r.ringCount} 环 / ${r.edgeCount} 边，闭区间 [0,1] 内未发现违规接触，耗时 ${r.elapsedMs.toFixed(1)} ms。`;
    el.resultDetail.hidden = true;
    el.jumpBtn.disabled = true; el.tickRow.innerHTML = '';
    return;
  }
  el.statusBox.className = 'status bad';
  const t = r.time;
  el.statusTitle.textContent = '✕ 检测到接触';
  el.statusDesc.innerHTML = `最早失败时刻 <span class="time"></span>`;
  el.statusDesc.querySelector('.time').textContent = 't = ' + t.toFixed(10);
  const exact = r.timeExact ? `精确值 ${r.timeExact.n}/${r.timeExact.d}` : '';
  const exactLine = document.createElement('div');
  exactLine.className = 'exact';
  exactLine.textContent = exact + `　·　同刻 ${r.failures.length} 个问题边对 · 引擎 ${r.elapsedMs.toFixed(1)} ms`;
  el.statusDesc.appendChild(exactLine);

  el.resultDetail.hidden = false;
  el.failureList.innerHTML = '';
  const seen = new Set();
  for (const f of r.failures) {
    const k = f.ringId + f.edgeIndex + (f.ringId2 ?? '') + (f.edgeIndex2 ?? '');
    if (seen.has(k)) continue; seen.add(k);
    const item = document.createElement('div');
    item.className = 'failure-item';
    const typeName = { contact: '边接触', 'zero-length': '零长边', outside: '孔越界',
      'boundary-touch': '碰外环边界', nested: '孔嵌套' }[f.type] || f.type;
    item.innerHTML = `<div class="ids"></div><div class="typ"></div><div class="hint"></div>`;
    item.querySelector('.ids').textContent = f.edgeIndex2 == null
      ? `${f.ringId} #${f.edgeIndex ?? ''}`
      : `${f.ringId}[${f.edgeIndex}] ✕ ${f.ringId2}[${f.edgeIndex2}]`;
    item.querySelector('.typ').textContent = typeName;
    item.querySelector('.hint').textContent = f.message;
    item.addEventListener('click', () => jumpToProblem());
    el.failureList.appendChild(item);
  }
  el.jumpBtn.disabled = false;
  // 时间轴刻度
  el.tickRow.innerHTML = '';
  const pct = Math.min(100, Math.max(0, t * 100));
  const tick = document.createElement('div');
  tick.className = 'tick';
  tick.style.left = pct + '%';
  tick.dataset.label = t.toFixed(4);
  tick.title = '首次接触 t=' + t.toFixed(10);
  tick.addEventListener('click', () => jumpToProblem());
  el.tickRow.appendChild(tick);
}

// ---------- 时间控制 ----------
function updateTime(t) {
  state.clock = t;
  el.timeVal.textContent = 't = ' + t.toFixed(6);
  if (Number(el.slider.value) !== Math.round(t * 100000)) el.slider.value = Math.round(t * 100000);
  renderStage();
}
el.slider.addEventListener('input', () => updateTime(Number(el.slider.value) / 100000));

function jumpToProblem() {
  if (state.result && !state.result.ok) {
    updateTime(state.result.time);
    toast('已跳到首次接触时刻 t=' + state.result.time.toFixed(8));
  }
}
el.jumpBtn.addEventListener('click', jumpToProblem);

let playing = false, playRAF = null, playLast = 0;
el.playBtn.addEventListener('click', () => {
  playing = !playing;
  el.playBtn.textContent = playing ? '暂停' : '播放';
  if (playing) {
    playLast = performance.now();
    const step = (now) => {
      if (!playing) return;
      const dt = (now - playLast) / 1000; playLast = now;
      let t = state.clock + dt * 0.35;
      if (t > 1) t = 0;
      updateTime(t);
      playRAF = requestAnimationFrame(step);
    };
    playRAF = requestAnimationFrame(step);
  } else if (playRAF) cancelAnimationFrame(playRAF);
});

document.addEventListener('keydown', (e) => {
  if (el.slider.disabled || e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.key === 'ArrowLeft') { updateTime(Math.max(0, state.clock - 0.002)); e.preventDefault(); }
  if (e.key === 'ArrowRight') { updateTime(Math.min(1, state.clock + 0.002)); e.preventDefault(); }
});

el.ghostToggle.addEventListener('change', () => renderStage());

// ---------- SVG 渲染 ----------
const SVGNS = 'http://www.w3.org/2000/svg';
function renderStage() {
  const svg = el.stage;
  svg.innerHTML = '';
  if (!state.data) return;
  const t = state.clock;
  const snap = ContourEngine.snapshotAt(state.data, t);
  const snap0 = ContourEngine.snapshotAt(state.data, 0);
  const snap1 = ContourEngine.snapshotAt(state.data, 1);

  // 计算视口包围盒（含端点轮廓）
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of [...snap, ...(el.ghostToggle.checked ? [...snap0, ...snap1] : [])]) {
    for (const p of s.points) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
  }
  if (!Number.isFinite(minX)) return;
  const pad = Math.max((maxX - minX), (maxY - minY)) * 0.08 + 1;
  minX -= pad; maxX += pad; minY -= pad; maxY += pad;
  const w = maxX - minX, h = maxY - minY;
  // y 轴翻转（数学坐标 -> 屏幕坐标）
  const toX = x => x - minX;
  const toY = y => maxY - y;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

  const ringById = new Map(snap.map(s => [s.id, s]));

  // 端点虚线轮廓
  if (el.ghostToggle.checked) {
    for (const s of [...snap0, ...snap1]) {
      const d = polygonPath(s.points, toX, toY);
      const path = document.createElementNS(SVGNS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('class', 'ring-stroke ghost ' + (s.role === 'hole' ? 'hole' : ''));
      svg.appendChild(path);
    }
  }

  // 当前时刻填充与描边
  for (const s of snap) {
    const d = polygonPath(s.points, toX, toY);
    const fill = document.createElementNS(SVGNS, 'path');
    fill.setAttribute('d', d);
    fill.setAttribute('class', s.role === 'outer' ? 'ring-fill-outer' : 'ring-fill-hole');
    svg.appendChild(fill);
  }
  // 边（逐条绘制以便高亮）
  for (const s of snap) {
    const n = s.points.length;
    for (let i = 0; i < n; i++) {
      const a = s.points[i], b = s.points[(i + 1) % n];
      const line = document.createElementNS(SVGNS, 'line');
      line.setAttribute('x1', toX(a.x)); line.setAttribute('y1', toY(a.y));
      line.setAttribute('x2', toX(b.x)); line.setAttribute('y2', toY(b.y));
      const isProblem = state.problemKeys.has(edgeKey(s.id, i));
      line.setAttribute('class', 'ring-stroke ' + (s.role === 'hole' ? 'hole ' : '') + (isProblem ? 'problem' : ''));
      if (isProblem) {
        const title = document.createElementNS(SVGNS, 'title');
        title.textContent = `${s.id} 边 ${i} @ t=${state.result.time.toFixed(8)}`;
        line.appendChild(title);
      }
      svg.appendChild(line);
    }
    for (let i = 0; i < n; i++) {
      const p = s.points[i];
      const c = document.createElementNS(SVGNS, 'circle');
      c.setAttribute('cx', toX(p.x)); c.setAttribute('cy', toY(p.y));
      c.setAttribute('r', Math.max(w, h) * 0.006);
      const vertexProblem = state.problemKeys.has(edgeKey(s.id, i)) ||
        state.problemKeys.has(edgeKey(s.id, (i - 1 + n) % n));
      c.setAttribute('class', 'vertex ' + (s.role === 'hole' ? 'hole ' : '') + (vertexProblem ? 'problem-vertex' : ''));
      svg.appendChild(c);
    }
  }
}

function polygonPath(points, toX, toY) {
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(p.x).toFixed(3)},${toY(p.y).toFixed(3)}`).join(' ') + ' Z';
}

// ---------- 导出结果 ----------
el.exportBtn.addEventListener('click', () => {
  if (!state.result) { toast('没有可导出的结果，请先运行检查'); return; }
  const r = state.result;
  const out = {
    ok: r.ok,
    earliestTime: r.ok ? null : r.time,
    earliestTimeExact: r.timeExact,
    toleranceGuarantee: 1e-8,
    edgeCount: r.edgeCount,
    ringCount: r.ringCount,
    elapsedMs: r.elapsedMs,
    problems: r.ok ? [] : r.failures.map(f => ({
      type: f.type,
      ringId: f.ringId, edgeIndex: f.edgeIndex,
      otherRingId: f.ringId2, otherEdgeIndex: f.edgeIndex2,
      message: f.message,
    })),
    dataAtCheck: state.data,
    exportedAt: new Date().toISOString(),
  };
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'contour-morph-result.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出结果 JSON（含问题环/边编号与精确时刻）');
});

// ---------- 主题 ----------
el.themeBtn.addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.getAttribute('data-theme') === 'dark';
  root.setAttribute('data-theme', dark ? 'light' : 'dark');
});

// ---------- 启动 ----------
state.worker = createWorker();
renderStage();
