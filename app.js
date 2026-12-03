/* 耦合板共振校音 —— UI 层
 * 单一事实来源:doc(事件文档) -> track(整轨渲染结果)。
 * 每次编辑产生新 doc 并同步重算 track,试听/导出/定位都只读当前 track,
 * 撤销/重做恢复旧 doc 后重算,引擎确定性保证整轨字节还原。
 */
'use strict';

const $ = (id) => document.getElementById(id);
const ROW_H = 30;

// 各事件类型的参数定义:[字段, 标签, 默认值]
const OPS = {
  hit:   { label: 'hit',   params: [['mode', '模式', 0], ['value', '激励', 1]] },
  clear: { label: 'clear', params: [['mode', '模式', 0]] },
  set:   { label: 'set',   params: [['mode', '模式', 0], ['a', 'a', 0], ['b', 'b', 0]] },
  edge:  { label: 'edge',  params: [['src', '源', 0], ['dst', '目标', 1], ['g', 'g', 0]] },
};

let doc = null;          // 当前文档 {frames, modes, edges, events}
let track = null;        // 当前整轨渲染结果
let undoStack = [];
let redoStack = [];
let sel = { start: 0, end: 0 };   // 半开区间 [start, end)
let inspectFrame = 0;
let renderMs = 0;
let envelope = null, envelopeWidth = 0;

/* ---------- 文档变更(不可变更新 + 撤销) ---------- */
function commit(newDoc, resetSel) {
  if (doc) {
    undoStack.push(doc);
    if (undoStack.length > 200) undoStack.shift();
  }
  redoStack = [];
  doc = newDoc;
  recompute(resetSel);
}

function mutateEvents(fn) {
  const evs = fn(doc.events.slice());
  evs.sort((x, y) => x.frame - y.frame); // 稳定排序,同帧保持文件顺序
  commit({ ...doc, events: evs });
}

function undo() {
  if (!undoStack.length) return;
  redoStack.push(doc);
  doc = undoStack.pop();
  recompute();
}

function redo() {
  if (!redoStack.length) return;
  undoStack.push(doc);
  doc = redoStack.pop();
  recompute();
}

function recompute(resetSel) {
  const t0 = performance.now();
  track = Engine.render(doc);
  renderMs = performance.now() - t0;
  envelope = null;
  if (resetSel) sel = { start: 0, end: doc.frames };
  else sel = { start: Math.min(sel.start, doc.frames), end: Math.min(sel.end, doc.frames) };
  inspectFrame = Math.min(inspectFrame, doc.frames - 1);
  updateAll();
}

function updateAll() {
  updateStats();
  updateButtons();
  drawWave();
  showInspect();
  renderEvRows();
  $('selStart').value = sel.start;
  $('selEnd').value = sel.end;
  $('selStart').max = doc.frames;
  $('selEnd').max = doc.frames;
  $('frameI').max = doc.frames - 1;
  $('frameI').value = inspectFrame;
  $('addFrame').max = doc.frames - 1;
  $('evCount').textContent = '共 ' + doc.events.length + ' 条';
}

function updateStats() {
  $('stats').textContent =
    '振型 ' + doc.modes.length + ' · 耦合边 ' + doc.edges.length +
    ' · 事件 ' + doc.events.length + ' · 帧 ' + doc.frames +
    ' (' + (doc.frames / Engine.SAMPLE_RATE).toFixed(3) + 's) · 整轨渲染 ' +
    renderMs.toFixed(0) + ' ms';
}

function updateButtons() {
  const has = !!doc;
  $('undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
  $('exportJson').disabled = !has;
  $('addBtn').disabled = !has;
  const canPlay = has && sel.end > sel.start;
  $('play').disabled = !canPlay;
  $('exportWav').disabled = !canPlay;
}

/* ---------- 事件校验 ---------- */
function validateEvent(ev) {
  const E = Engine;
  if (!Number.isInteger(ev.frame) || ev.frame < 0 || ev.frame >= doc.frames) {
    return '帧号必须在 [0,' + doc.frames + ') 内';
  }
  const M = doc.modes.length;
  const modeOk = (m) => Number.isInteger(m) && m >= 0 && m < M;
  switch (ev.op) {
    case 'hit':
      if (!modeOk(ev.mode)) return '模式编号无效';
      if (!Number.isInteger(ev.value) || Math.abs(ev.value) > E.EXC_ABS) return '激励绝对值不能超过 2^20';
      return null;
    case 'clear':
      if (!modeOk(ev.mode)) return '模式编号无效';
      return null;
    case 'set':
      if (!modeOk(ev.mode)) return '模式编号无效';
      if (!Number.isInteger(ev.a) || Math.abs(ev.a) > E.PARAM_ABS ||
          !Number.isInteger(ev.b) || Math.abs(ev.b) > E.PARAM_ABS) return 'a、b 绝对值不能超过 2048';
      return null;
    case 'edge':
      if (!modeOk(ev.src) || !modeOk(ev.dst)) return '源、目标编号无效';
      if (!Number.isInteger(ev.g) || Math.abs(ev.g) > E.PARAM_ABS) return 'g 绝对值不能超过 2048';
      if (!doc.edges.some((e) => e.src === ev.src && e.dst === ev.dst)) {
        return '边 (' + ev.src + '→' + ev.dst + ') 不存在,edge 只能改已有边';
      }
      return null;
  }
  return '未知类型';
}

function describeEvent(ev) {
  switch (ev.op) {
    case 'hit': return 'hit 模式' + ev.mode + ' 激励' + ev.value;
    case 'clear': return 'clear 模式' + ev.mode;
    case 'set': return 'set 模式' + ev.mode + ' a=' + ev.a + ' b=' + ev.b;
    case 'edge': return 'edge ' + ev.src + '→' + ev.dst + ' g=' + ev.g;
  }
  return ev.op;
}

/* ---------- 波形 ---------- */
function buildEnvelope(width) {
  const frames = doc.frames, pcm = track.pcm;
  const minL = new Float32Array(width), maxL = new Float32Array(width);
  const minR = new Float32Array(width), maxR = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const f0 = Math.floor((x * frames) / width);
    const f1 = Math.max(f0 + 1, Math.floor(((x + 1) * frames) / width));
    let loL = 32767, hiL = -32768, loR = 32767, hiR = -32768;
    for (let f = f0; f < f1; f++) {
      const L = pcm[2 * f], R = pcm[2 * f + 1];
      if (L < loL) loL = L; if (L > hiL) hiL = L;
      if (R < loR) loR = R; if (R > hiR) hiR = R;
    }
    minL[x] = loL; maxL[x] = hiL; minR[x] = loR; maxR[x] = hiR;
  }
  return { minL, maxL, minR, maxR };
}

function drawWave(playhead) {
  const cv = $('wave');
  const W = cv.clientWidth, H = cv.clientHeight || 180;
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#10141a';
  ctx.fillRect(0, 0, W, H);
  if (!track) return;
  if (!envelope || envelopeWidth !== W) {
    envelope = buildEnvelope(W);
    envelopeWidth = W;
  }
  const frames = doc.frames;
  // 选区
  const sx0 = (sel.start / frames) * W, sx1 = (sel.end / frames) * W;
  ctx.fillStyle = 'rgba(79,163,255,0.12)';
  ctx.fillRect(sx0, 0, sx1 - sx0, H);
  // 波形:上半 L,下半 R
  const half = H / 2;
  ctx.fillStyle = '#4fa3ff';
  for (let x = 0; x < W; x++) {
    const y0 = half / 2 - (envelope.maxL[x] / 32768) * (half / 2 - 2);
    const y1 = half / 2 - (envelope.minL[x] / 32768) * (half / 2 - 2);
    ctx.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
  ctx.fillStyle = '#ffb454';
  for (let x = 0; x < W; x++) {
    const y0 = H * 0.75 - (envelope.maxR[x] / 32768) * (half / 2 - 2);
    const y1 = H * 0.75 - (envelope.minR[x] / 32768) * (half / 2 - 2);
    ctx.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
  ctx.strokeStyle = '#2c3442';
  ctx.beginPath(); ctx.moveTo(0, half); ctx.lineTo(W, half); ctx.stroke();
  // 定位游标
  const cx = (inspectFrame / frames) * W;
  ctx.strokeStyle = '#e5e9f0';
  ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.stroke();
  // 播放头
  if (playhead !== undefined && playhead !== null) {
    const px = (playhead / frames) * W;
    ctx.strokeStyle = '#7dff9a';
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke();
  }
}

function xToFrame(e) {
  const rect = $('wave').getBoundingClientRect();
  const x = Math.min(Math.max(e.clientX - rect.left, 0), rect.width);
  return Math.min(doc.frames, Math.floor((x / rect.width) * doc.frames));
}

let dragging = false, dragAnchor = 0, dragMoved = false;
$('wave').addEventListener('mousedown', (e) => {
  if (!track) return;
  dragging = true; dragMoved = false;
  dragAnchor = xToFrame(e);
  sel = { start: dragAnchor, end: dragAnchor };
  drawWave();
});
window.addEventListener('mousemove', (e) => {
  if (!dragging) return;
  const f = xToFrame(e);
  if (f !== dragAnchor) dragMoved = true;
  sel = { start: Math.min(dragAnchor, f), end: Math.max(dragAnchor, f) };
  $('selStart').value = sel.start;
  $('selEnd').value = sel.end;
  updateSelInfo();
  drawWave();
});
window.addEventListener('mouseup', (e) => {
  if (!dragging) return;
  dragging = false;
  if (!dragMoved) { // 单击:定位样本
    inspectFrame = Math.min(dragAnchor, doc.frames - 1);
    $('frameI').value = inspectFrame;
    showInspect();
  }
  updateButtons();
  drawWave();
});

function updateSelInfo() {
  const n = sel.end - sel.start;
  $('selInfo').textContent = n > 0
    ? n + ' 帧 (' + (n / Engine.SAMPLE_RATE).toFixed(3) + 's)'
    : '空区间';
}

function onSelInput() {
  if (!doc) return;
  let s = Math.max(0, Math.min(doc.frames, Math.floor(+$('selStart').value || 0)));
  let t = Math.max(0, Math.min(doc.frames, Math.floor(+$('selEnd').value || 0)));
  if (s > t) [s, t] = [t, s];
  sel = { start: s, end: t };
  $('selStart').value = s;
  $('selEnd').value = t;
  updateSelInfo();
  updateButtons();
  drawWave();
}
$('selStart').addEventListener('change', onSelInput);
$('selEnd').addEventListener('change', onSelInput);

/* ---------- 试听(与导出共用当前 track 的同一份 PCM) ---------- */
let actx = null, srcNode = null, playT0 = 0, playStartFrame = 0, rafId = 0;

function stopPlay() {
  if (srcNode) { try { srcNode.stop(); } catch (_) {} srcNode = null; }
  cancelAnimationFrame(rafId);
  $('play').textContent = '试听';
  $('play').classList.remove('playing');
  drawWave();
}

function play() {
  if (!track || sel.end <= sel.start) return;
  if (srcNode) { stopPlay(); return; }
  actx = actx || new (window.AudioContext || window.webkitAudioContext)();
  const n = sel.end - sel.start;
  const buf = actx.createBuffer(2, n, Engine.SAMPLE_RATE);
  const L = buf.getChannelData(0), R = buf.getChannelData(1);
  const pcm = track.pcm, s2 = sel.start * 2;
  for (let i = 0; i < n; i++) {
    L[i] = pcm[s2 + 2 * i] / 32768;
    R[i] = pcm[s2 + 2 * i + 1] / 32768;
  }
  srcNode = actx.createBufferSource();
  srcNode.buffer = buf;
  srcNode.connect(actx.destination);
  playStartFrame = sel.start;
  playT0 = actx.currentTime;
  srcNode.onended = () => { if (srcNode) stopPlay(); };
  srcNode.start();
  $('play').textContent = '停止';
  $('play').classList.add('playing');
  const tick = () => {
    if (!srcNode) return;
    const pos = playStartFrame + (actx.currentTime - playT0) * Engine.SAMPLE_RATE;
    drawWave(pos);
    if (pos < sel.end) rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}
$('play').addEventListener('click', play);

/* ---------- 导出 ---------- */
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

$('exportWav').addEventListener('click', () => {
  if (!track || sel.end <= sel.start) return;
  const buf = Engine.encodeWav(track.pcm, sel.start, sel.end);
  download(new Blob([buf], { type: 'audio/wav' }),
    'coupled-plate_' + sel.start + '_' + sel.end + '.wav');
});

function docToJson(d) {
  const evs = d.events.map((ev) => {
    switch (ev.op) {
      case 'hit': return [ev.frame, 'hit', ev.mode, ev.value];
      case 'clear': return [ev.frame, 'clear', ev.mode];
      case 'set': return [ev.frame, 'set', ev.mode, ev.a, ev.b];
      case 'edge': return [ev.frame, 'edge', ev.src, ev.dst, ev.g];
    }
  });
  const out = {
    frames: d.frames,
    modes: d.modes.map((m) => ({ a: m.a, b: m.b, out: [m.out[0], m.out[1]] })),
    edges: d.edges.map((e) => [e.src, e.dst, e.g]),
    events: evs,
  };
  if (d.guide) out.guide = d.guide;
  return out;
}

$('exportJson').addEventListener('click', () => {
  if (!doc) return;
  download(new Blob([JSON.stringify(docToJson(doc))], { type: 'application/json' }),
    'coupled-plate-edited.json');
});

/* ---------- 样本定位 ---------- */
function showInspect() {
  if (!track) return;
  inspectFrame = Math.max(0, Math.min(doc.frames - 1, Math.floor(inspectFrame) || 0));
  const t0 = performance.now();
  const info = Engine.inspect(doc, track, inspectFrame);
  const ms = performance.now() - t0;
  $('locateMs').textContent = '定位耗时 ' + ms.toFixed(1) + ' ms';
  $('earOut').textContent = 'L = ' + info.L + ' · R = ' + info.R;
  const fe = $('frameEvents');
  fe.textContent = info.events.length
    ? '该帧事件: ' + info.events.map(describeEvent).join(' ; ')
    : '该帧无事件';
  const tb = $('modeTable').querySelector('tbody');
  tb.textContent = '';
  info.values.forEach((v, m) => {
    const tr = document.createElement('tr');
    const cells = [m, info.exc[m], v, info.a[m], info.b[m], doc.modes[m].out[0], doc.modes[m].out[1]];
    for (const c of cells) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.appendChild(td);
    }
    tb.appendChild(tr);
  });
}

$('frameI').addEventListener('change', () => {
  if (!doc) return;
  inspectFrame = Math.floor(+$('frameI').value || 0);
  showInspect();
  drawWave();
});

/* ---------- 事件表(虚拟滚动) ---------- */
const evViewport = $('evViewport');
const evSpacer = $('evSpacer');

function paramInputsRow(ev) {
  // 返回 [[字段, 标签, 值], ...]
  return OPS[ev.op].params.map(([field, label]) => [field, label, ev[field]]);
}

function renderEvRows() {
  evViewport.querySelectorAll('.ev-row').forEach((n) => n.remove());
  if (!doc) { evSpacer.style.height = '0px'; return; }
  const evs = doc.events;
  evSpacer.style.height = evs.length * ROW_H + 'px';
  const viewH = evViewport.clientHeight || 320;
  const first = Math.max(0, Math.floor(evViewport.scrollTop / ROW_H) - 5);
  const last = Math.min(evs.length, first + Math.ceil(viewH / ROW_H) + 10);
  for (let i = first; i < last; i++) {
    evViewport.appendChild(buildEvRow(i, evs[i]));
  }
}

function buildEvRow(i, ev) {
  const row = document.createElement('div');
  row.className = 'ev-row';
  row.style.top = i * ROW_H + 'px';

  const idx = document.createElement('span');
  idx.className = 'idx';
  idx.textContent = i;
  row.appendChild(idx);

  const frameIn = document.createElement('input');
  frameIn.type = 'number';
  frameIn.value = ev.frame;
  frameIn.title = '帧';
  frameIn.addEventListener('change', () => {
    const nv = { ...ev, frame: Math.floor(+frameIn.value || 0) };
    commitEventEdit(i, nv, ev);
  });
  row.appendChild(frameIn);

  const typeSel = document.createElement('select');
  for (const op of Object.keys(OPS)) {
    const o = document.createElement('option');
    o.value = op; o.textContent = op;
    typeSel.appendChild(o);
  }
  typeSel.value = ev.op;
  typeSel.addEventListener('change', () => {
    const nv = { frame: ev.frame, op: typeSel.value };
    for (const [field, , def] of OPS[typeSel.value].params) nv[field] = def;
    commitEventEdit(i, nv, ev);
  });
  row.appendChild(typeSel);

  for (const [field, label, val] of paramInputsRow(ev)) {
    const lab = document.createElement('span');
    lab.className = 'plabel';
    lab.textContent = label;
    row.appendChild(lab);
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.value = val;
    inp.addEventListener('change', () => {
      const nv = { ...ev, [field]: Math.floor(+inp.value || 0) };
      commitEventEdit(i, nv, ev);
    });
    row.appendChild(inp);
  }

  const del = document.createElement('button');
  del.className = 'del';
  del.textContent = '删除';
  del.addEventListener('click', () => {
    mutateEvents((evs) => { evs.splice(i, 1); return evs; });
  });
  row.appendChild(del);
  return row;
}

function commitEventEdit(i, newEv, oldEv) {
  const err = validateEvent(newEv);
  if (err) { alert('修改无效:' + err); renderEvRows(); return; }
  mutateEvents((evs) => { evs[i] = newEv; return evs; });
}

evViewport.addEventListener('scroll', () => {
  if (doc) requestAnimationFrame(renderEvRows);
});

$('jumpFrame').addEventListener('change', () => {
  if (!doc) return;
  const f = Math.floor(+$('jumpFrame').value || 0);
  const evs = doc.events;
  let lo = 0, hi = evs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (evs[mid].frame < f) lo = mid + 1; else hi = mid; }
  evViewport.scrollTop = lo * ROW_H;
  renderEvRows();
});

/* ---------- 添加事件 ---------- */
function rebuildAddParams() {
  const op = $('addType').value;
  const box = $('addParams');
  box.textContent = '';
  for (const [field, label, def] of OPS[op].params) {
    const lab = document.createElement('label');
    lab.textContent = label + ' ';
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.id = 'add_' + field;
    inp.value = def;
    lab.appendChild(inp);
    box.appendChild(lab);
  }
}
$('addType').addEventListener('change', rebuildAddParams);
rebuildAddParams();

$('addBtn').addEventListener('click', () => {
  if (!doc) return;
  const op = $('addType').value;
  const ev = { frame: Math.floor(+$('addFrame').value || 0), op };
  for (const [field] of OPS[op].params) ev[field] = Math.floor(+$('add_' + field).value || 0);
  const err = validateEvent(ev);
  if (err) { alert('事件无效:' + err); return; }
  mutateEvents((evs) => { evs.push(ev); return evs; });
});

/* ---------- 撤销/重做 ---------- */
$('undo').addEventListener('click', undo);
$('redo').addEventListener('click', redo);
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
  }
});

/* ---------- 导入 ---------- */
function loadDoc(raw, sourceName) {
  try {
    const d = Engine.normalize(raw);
    commit(d, true);
    inspectFrame = 0;
    updateAll();
    return true;
  } catch (err) {
    alert('导入失败(' + sourceName + '):' + err.message);
    return false;
  }
}

$('file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    try { loadDoc(JSON.parse(rd.result), f.name); }
    catch (err) { alert('导入失败:' + err.message); }
  };
  rd.readAsText(f);
  e.target.value = '';
});

function loadSample(silent) {
  fetch('samples/coupled-plate.json')
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then((j) => loadDoc(j, 'samples/coupled-plate.json'))
    .catch((err) => {
      if (silent) $('stats').textContent = '未载入文件(请用"导入JSON"选择文件,或通过 http 服务访问页面)';
      else alert('载入示例失败:' + err.message + '(请通过 http 服务访问页面,或用"导入JSON"选择文件)');
    });
}
$('loadSample').addEventListener('click', () => loadSample(false));

// 启动时尝试自动载入示例(经 http 服务访问时有效)
loadSample(true);
