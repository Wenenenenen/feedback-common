/**
 * app.js：页面编排 —— 模型导入、参数表单、追踪、视图联动、禁行边切换、导出。
 */
import {
  trace,
  serializeResult,
  buildMesh,
  edgeKey,
  edgePair,
  parseScalar,
  STOP_REASON_CN,
  TraceError,
} from './tracer.js';
import { View3D } from './view3d.js';
import { UnfoldView } from './view-unfold.js';
import { SAMPLE_DOC } from './sample.js';

const $ = (id) => document.getElementById(id);

const els = {
  fileInput: $('fileInput'),
  btnImport: $('btnImport'),
  btnSample: $('btnSample'),
  btnCopy: $('btnCopy'),
  btnCsv: $('btnCsv'),
  btnExport: $('btnExport'),
  btnResetBlocked: $('btnResetBlocked'),
  btnTrace: $('btnTrace'),
  btnFit: $('btnFit'),
  fileName: $('fileName'),
  metaVertices: $('metaVertices'),
  metaFaces: $('metaFaces'),
  metaEdges: $('metaEdges'),
  warnBox: $('warnBox'),
  inpFace: $('inpFace'),
  at: [$('at0'), $('at1'), $('at2')],
  tw: [$('tw0'), $('tw1'), $('tw2')],
  inpLength: $('inpLength'),
  atHint: $('atHint'),
  dirReadout: $('dirReadout'),
  blockedCount: $('blockedCount'),
  blockedList: $('blockedList'),
  stopBanner: $('stopBanner'),
  statsGrid: $('statsGrid'),
  segBody: $('segBody'),
  canvas3d: $('canvas3d'),
  canvasUnfold: $('canvasUnfold'),
  statusbar: $('statusbar'),
  toast: $('toast'),
  tabs: document.querySelectorAll('.tab'),
  modeBtns: document.querySelectorAll('.mode-btn'),
};

const state = {
  doc: null,
  docName: '',
  mesh: null,
  blocked: new Set(), // 当前生效的禁行边规范键
  result: null,
  selectedOrder: -1,
  view: '3d',
  debounce: 0,
  toastTimer: 0,
};

/* ---------------- 提示与下载 ---------------- */

function toast(message, isError = false, ms = 2600) {
  const t = els.toast;
  t.textContent = message;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function setStatus(text) {
  els.statusbar.textContent = text;
}

function downloadText(filename, text, mime = 'application/json') {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/* ---------------- 视图初始化 ---------------- */

const view3d = new View3D(els.canvas3d, {
  onPickFace: (hit, mode) => {
    if (!state.doc) return;
    els.inpFace.value = String(hit.face);
    const fmt = (w) => {
      // 保留足够精度，同时去掉浮点噪声
      const r = Math.round(w * 1e9) / 1e9;
      return String(r);
    };
    const inputs = mode === 'at' ? els.at : els.tw;
    hit.bary.forEach((w, i) => { inputs[i].value = fmt(Math.max(0, w)); });
    updateAtHint();
    scheduleTrace(0);
    toast(mode === 'at' ? `已在面 #${hit.face} 设置起点` : `已在面 #${hit.face} 设置方向参考点`);
  },
  onPickEdge: (key) => toggleBlockedKey(key),
  onPickSegment: (order) => selectSegment(order, true),
});

const unfoldView = new UnfoldView(els.canvasUnfold, {
  onPickSegment: (order) => selectSegment(order, true),
});

/* ---------------- 模型加载 ---------------- */

function loadDocument(doc, name = '导入的 JSON') {
  // 先用引擎构建网格做校验，失败则抛出给调用方
  const mesh = buildMesh(doc);
  state.doc = doc;
  state.docName = name;
  state.mesh = mesh;
  state.blocked = new Set(mesh.blocked);
  state.result = null;
  state.selectedOrder = -1;

  els.fileName.textContent = name;
  els.fileName.title = name;
  els.metaVertices.textContent = mesh.vertexCount.toLocaleString();
  els.metaFaces.textContent = mesh.faceCount.toLocaleString();
  els.metaEdges.textContent = mesh.edgeCount.toLocaleString();
  els.inpFace.max = String(mesh.faceCount - 1);

  // 用文档自带 trace 填充表单（保留原始分数字符串）
  const tr = doc.trace;
  if (tr && typeof tr === 'object') {
    if (tr.face !== undefined) els.inpFace.value = String(tr.face);
    if (Array.isArray(tr.at)) tr.at.forEach((v, i) => { if (els.at[i]) els.at[i].value = String(v); });
    if (Array.isArray(tr.toward)) tr.toward.forEach((v, i) => { if (els.tw[i]) els.tw[i].value = String(v); });
    if (tr.length !== undefined) els.inpLength.value = String(tr.length);
  }
  updateAtHint();

  // 警告信息
  const warns = [...mesh.blockedWarnings];
  if (mesh.faceCount > 20000) {
    warns.push(`面数 ${mesh.faceCount} 超过建议上限 20000，仍可追踪但交互可能变慢`);
  }
  if (warns.length) {
    els.warnBox.hidden = false;
    els.warnBox.classList.remove('error');
    els.warnBox.textContent = warns.join('；');
  } else {
    els.warnBox.hidden = true;
    els.warnBox.textContent = '';
  }

  renderBlockedList();
  view3d.setMesh(mesh);
  view3d.setBlockedKeys(state.blocked);
  selectSegment(-1, false);
  scheduleTrace(0);
  setStatus(`已加载 ${name}：${mesh.vertexCount} 顶点 / ${mesh.faceCount} 面 / ${mesh.edgeCount} 边`);
}

async function loadSample() {
  try {
    const resp = await fetch('samples/unfolded-hatch.json', { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const doc = await resp.json();
    loadDocument(doc, 'samples/unfolded-hatch.json');
  } catch (err) {
    // file:// 或服务不可用时使用内置同款示例
    loadDocument(SAMPLE_DOC, 'unfolded-hatch.json（内置示例）');
    console.info('未能 fetch 示例文件，使用内置示例：', err.message);
  }
}

/* ---------------- 禁行边 ---------------- */

function blockedPairs() {
  return [...state.blocked].sort().map((k) => edgePair(k));
}

function renderBlockedList() {
  const keys = [...state.blocked].sort();
  els.blockedCount.textContent = String(keys.length);
  if (keys.length === 0) {
    els.blockedList.innerHTML = '<span class="blocked-empty">无禁行边 —— 切到「切换禁行边」模式后点击棱边</span>';
    return;
  }
  els.blockedList.innerHTML = '';
  for (const key of keys) {
    const [a, b] = edgePair(key);
    const chip = document.createElement('span');
    chip.className = 'blocked-chip';
    const label = document.createElement('span');
    label.textContent = `[${a}, ${b}]`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-label', `解除禁行边 [${a},${b}]`);
    btn.textContent = '×';
    btn.addEventListener('click', () => toggleBlockedKey(key));
    chip.append(label, btn);
    els.blockedList.appendChild(chip);
  }
}

function toggleBlockedKey(key) {
  if (!state.mesh) return;
  if (state.blocked.has(key)) {
    state.blocked.delete(key);
    toast(`已解除禁行边 [${edgePair(key).join(',')}]`);
  } else {
    state.blocked.add(key);
    toast(`已设为禁行边 [${edgePair(key).join(',')}]`);
  }
  renderBlockedList();
  view3d.setBlockedKeys(state.blocked);
  scheduleTrace(0);
}

/* ---------------- 参数读取与追踪 ---------------- */

function readFormTrace() {
  const face = parseScalar(els.inpFace.value, '起始面');
  if (!Number.isInteger(face) || face < 0 || face >= state.mesh.faceCount) {
    throw new TraceError(`起始面索引无效：${els.inpFace.value}（应为 0..${state.mesh.faceCount - 1} 的整数）`);
  }
  const at = els.at.map((inp) => inp.value.trim());
  const toward = els.tw.map((inp) => inp.value.trim());
  const length = parseScalar(els.inpLength.value, '长度');
  if (length < 0) throw new TraceError('长度不能为负数');
  // 提前校验重心和，给出友好错误
  const checkSum = (arr, label) => {
    const ws = arr.map((v, i) => parseScalar(v, `${label}[${i}]`));
    const sum = ws[0] + ws[1] + ws[2];
    if (Math.abs(sum - 1) > 1e-6) {
      throw new TraceError(`${label} 重心坐标之和应为 1，当前为 ${formatNum(sum)}`);
    }
    return arr;
  };
  checkSum(at, 'at');
  checkSum(toward, 'toward');
  return { face, at, toward, length };
}

function updateAtHint() {
  if (!state.mesh) { els.atHint.textContent = '对应面顶点：–'; return; }
  const fi = Number(els.inpFace.value);
  if (Number.isInteger(fi) && fi >= 0 && fi < state.mesh.faces.length) {
    els.atHint.textContent = `面 #${fi} 顶点索引：[${state.mesh.faces[fi].join(', ')}]（依次对应 λ0 λ1 λ2）`;
  } else {
    els.atHint.textContent = '面索引无效';
  }
}

function scheduleTrace(delay = 350) {
  clearTimeout(state.debounce);
  state.debounce = setTimeout(runTrace, delay);
}

function runTrace() {
  if (!state.doc || !state.mesh) return;
  clearTimeout(state.debounce);
  let traceParams;
  try {
    traceParams = readFormTrace();
  } catch (err) {
    showTraceError(err);
    return;
  }
  const input = {
    ...state.doc,
    blocked: blockedPairs(),
    trace: traceParams,
  };
  const t0 = performance.now();
  let result;
  try {
    result = trace(input);
  } catch (err) {
    showTraceError(err);
    return;
  }
  const ms = (performance.now() - t0).toFixed(1);
  state.result = result;
  state.selectedOrder = -1;

  renderResult(result, ms);
  view3d.setResult(result);
  view3d.setBlockedKeys(state.blocked);
  unfoldView.setResult(result);
  selectSegment(-1, false);

  // 供自动化检查 / 控制台调用的稳定 API
  window.__HATCH_LAST_EXPORT__ = serializeResult(result);
  setStatus(
    `追踪完成：${result.segments.length} 个片段 · ${result.stats.crossings} 次跨棱 · ` +
    `停因=${STOP_REASON_CN[result.stop.reason] || result.stop.reason} · 耗时 ${ms} ms`,
  );
}

function showTraceError(err) {
  const msg = err instanceof TraceError ? err.message : `追踪失败：${err.message}`;
  els.stopBanner.dataset.reason = 'error';
  els.stopBanner.textContent = '参数或数据有误';
  const detail = document.createElement('div');
  detail.className = 'stop-detail';
  detail.textContent = msg;
  els.stopBanner.appendChild(detail);
  toast(msg, true, 4200);
  setStatus(`追踪未执行：${msg}`);
}

/* ---------------- 结果渲染 ---------------- */

function formatNum(x, digits = 4) {
  if (!Number.isFinite(x)) return '–';
  const ax = Math.abs(x);
  if (ax !== 0 && (ax < 1e-4 || ax >= 1e7)) return x.toExponential(3);
  return String(Number(x.toFixed(digits)));
}

function reasonTag(reason) {
  const cn = STOP_REASON_CN[reason] || reason;
  return `<span class="tag tag-${reason}">${cn}</span>`;
}

function renderResult(result, ms) {
  const stop = result.stop;
  els.stopBanner.dataset.reason = stop.reason || 'error';
  els.stopBanner.textContent = STOP_REASON_CN[stop.reason] || stop.reason;
  const detailParts = [];
  detailParts.push(`终点 [${stop.point.map((x) => formatNum(x, 6)).join(', ')}]`);
  detailParts.push(`累计行程 ${formatNum(stop.traveled, 6)} / 请求 ${formatNum(stop.requestedLength, 6)}`);
  if (stop.vertexId != null) detailParts.push(`顶点 #${stop.vertexId}`);
  if (stop.edge) detailParts.push(`边 [${stop.edge.join(',')}]`);
  if (stop.exactAtExit) detailParts.push('长度与出口重合，按长度到达记');
  if (stop.message) detailParts.push(stop.message);
  const detail = document.createElement('div');
  detail.className = 'stop-detail';
  detail.textContent = detailParts.join('　·　');
  els.stopBanner.appendChild(detail);

  const uniqueFaces = new Set(result.segments.map((s) => s.face));
  const stats = [
    ['片段数', String(result.segments.length)],
    ['跨棱次数', String(result.stats.crossings)],
    ['总行程', formatNum(result.stats.traveled, 4)],
    ['经过面（去重）', String(uniqueFaces.size)],
    ['重复经过面', String(result.stats.revisits.length)],
    ['计算耗时', `${ms} ms`],
  ];
  els.statsGrid.innerHTML = stats.map(([k, v]) =>
    `<div class="stat-cell"><div class="v">${v}</div><div class="k">${k}</div></div>`).join('');

  // 方向读out
  const d = result.params.direction;
  els.dirReadout.innerHTML =
    `单位方向 d = [${d.map((x) => (x >= 0 ? ' ' : '') + x.toFixed(4)).join(', ')}]<br>` +
    `起点 P0 = [${result.params.start.map((x) => formatNum(x, 4)).join(', ')}] · L = ${formatNum(result.params.length, 6)}`;

  // 片段表
  if (result.segments.length === 0) {
    els.segBody.innerHTML = '<tr><td colspan="5" style="color:var(--ink-faint);text-align:center;padding:14px">长度为 0，未产生片段（起点即长度到达）</td></tr>';
    return;
  }
  const rows = result.segments.map((s) => {
    const isLast = s.order === result.segments.length - 1;
    const endReason = isLast ? result.stop.reason : 'cross';
    const edgeOut = s.edgeOut ? `[${s.edgeOut.join(',')}]` : '—';
    return `<tr data-order="${s.order}">
      <td>${s.order + 1}</td>
      <td>#${s.face}</td>
      <td title="${s.length}">${formatNum(s.length, 4)}</td>
      <td>${edgeOut}</td>
      <td>${reasonTag(endReason)}</td>
    </tr>`;
  }).join('');
  els.segBody.innerHTML = rows;
  els.segBody.querySelectorAll('tr').forEach((tr) => {
    tr.addEventListener('click', () => selectSegment(Number(tr.dataset.order), false));
  });
}

function selectSegment(order, scroll) {
  state.selectedOrder = order;
  els.segBody.querySelectorAll('tr').forEach((tr) => {
    tr.classList.toggle('selected', Number(tr.dataset.order) === order);
  });
  view3d.setSelectedOrder(order);
  unfoldView.setSelectedOrder(order);
  if (scroll && order >= 0) {
    const tr = els.segBody.querySelector(`tr[data-order="${order}"]`);
    if (tr) tr.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

/* ---------------- 导出 ---------------- */

function exportJSON() {
  if (!state.result) { toast('尚无追踪结果，请先加载模型并追踪', true); return; }
  const payload = serializeResult(state.result);
  downloadText(`hatch-trace-${timestamp()}.json`, JSON.stringify(payload, null, 2), 'application/json');
  toast('已导出结果 JSON（含穿面片段与停因）');
}

function exportCSV() {
  if (!state.result) { toast('尚无追踪结果', true); return; }
  const payload = serializeResult(state.result);
  const header = [
    'order', 'face', 'from_x', 'from_y', 'from_z', 'to_x', 'to_y', 'to_z',
    'length', 'edge_in_a', 'edge_in_b', 'edge_out_a', 'edge_out_b', 'end_reason',
    'stop_reason', 'stop_point_x', 'stop_point_y', 'stop_point_z',
  ];
  const rows = payload.segments.map((s) => {
    const stop = payload.stop;
    const isLast = s.order === payload.segments.length - 1;
    return [
      s.order, s.face,
      ...s.from, ...s.to,
      s.length,
      s.edgeIn ? s.edgeIn[0] : '', s.edgeIn ? s.edgeIn[1] : '',
      s.edgeOut ? s.edgeOut[0] : '', s.edgeOut ? s.edgeOut[1] : '',
      s.endReason,
      isLast ? stop.reason : '',
      ...(isLast ? stop.point : ['', '', '']),
    ].map(csvCell);
  });
  const csv = '﻿' + [header, ...rows].map((r) => r.join(',')).join('\r\n');
  downloadText(`hatch-segments-${timestamp()}.csv`, csv, 'text/csv');
  toast('已导出片段 CSV');
}

function csvCell(v) {
  if (v === null || v === undefined || v === '') return '';
  const s = typeof v === 'number' ? String(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function copyJSON() {
  if (!state.result) { toast('尚无追踪结果', true); return; }
  const text = JSON.stringify(serializeResult(state.result), null, 2);
  try {
    await navigator.clipboard.writeText(text);
    toast('结果 JSON 已复制到剪贴板');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('结果 JSON 已复制到剪贴板'); }
    catch { toast('复制失败，请使用导出按钮', true); }
    ta.remove();
  }
}

/* ---------------- 视图切换与模式 ---------------- */

function switchView(name) {
  state.view = name;
  els.tabs.forEach((t) => {
    const active = t.dataset.view === name;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  els.canvas3d.hidden = name !== '3d';
  els.canvasUnfold.hidden = name !== 'unfold';
  if (name === 'unfold') {
    unfoldView.resize();
    if (state.result) unfoldView.setResult(state.result);
  } else {
    view3d.resize();
  }
}

function setMode(mode) {
  els.modeBtns.forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  view3d.setMode(mode);
  if (mode !== 'browse' && state.view !== '3d') switchView('3d');
}

/* ---------------- 事件绑定 ---------------- */

els.btnImport.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  const file = els.fileInput.files?.[0];
  if (!file) return;
  file.text().then((text) => {
    try {
      loadDocument(JSON.parse(text), file.name);
      toast(`已导入 ${file.name}`);
    } catch (err) {
      toast(`导入失败：${err.message}`, true, 5000);
      setStatus(`导入失败：${err.message}`);
    }
  }).catch((err) => toast(`读取文件失败：${err.message}`, true));
  els.fileInput.value = '';
});

els.btnSample.addEventListener('click', () => { loadSample(); toast('已载入示例模型'); });
els.btnExport.addEventListener('click', exportJSON);
els.btnCsv.addEventListener('click', exportCSV);
els.btnCopy.addEventListener('click', copyJSON);
els.btnTrace.addEventListener('click', () => runTrace());
els.btnFit.addEventListener('click', () => {
  if (state.view === '3d') view3d.resetView();
  else unfoldView.resetView();
});
els.btnResetBlocked.addEventListener('click', () => {
  if (!state.mesh) return;
  state.blocked = new Set(state.mesh.blocked);
  renderBlockedList();
  view3d.setBlockedKeys(state.blocked);
  scheduleTrace(0);
  toast('已恢复为输入文件中的禁行边');
});

for (const inp of [els.inpFace, ...els.at, ...els.tw, els.inpLength]) {
  inp.addEventListener('input', () => {
    if (inp === els.inpFace) updateAtHint();
    scheduleTrace(350);
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runTrace(); }
  });
}

els.tabs.forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));
els.modeBtns.forEach((b) => b.addEventListener('click', () => {
  const next = b.dataset.mode;
  setMode(view3d.mode === next && next !== 'browse' ? 'browse' : next);
}));

// 拖拽导入
window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  file.text().then((text) => {
    try { loadDocument(JSON.parse(text), file.name); toast(`已导入 ${file.name}`); }
    catch (err) { toast(`导入失败：${err.message}`, true, 5000); }
  });
});

// 暴露稳定 API 供自动化测试 / 控制台使用
window.__HATCH__ = {
  trace,
  serializeResult,
  buildMesh,
  parseScalar,
  edgePair,
  SAMPLE_DOC,
};
window.__HATCH_APP__ = {
  getState: () => ({
    docName: state.docName,
    blocked: blockedPairs(),
    mode: view3d.mode,
    view: state.view,
    selectedOrder: state.selectedOrder,
    result: state.result ? serializeResult(state.result) : null,
  }),
  loadDocument: (doc, name) => loadDocument(doc, name || 'api.json'),
  setParams: (p) => {
    if (p.face !== undefined) els.inpFace.value = String(p.face);
    if (Array.isArray(p.at)) p.at.forEach((v, i) => { els.at[i].value = String(v); });
    if (Array.isArray(p.toward)) p.toward.forEach((v, i) => { els.tw[i].value = String(v); });
    if (p.length !== undefined) els.inpLength.value = String(p.length);
    updateAtHint();
    return runTrace();
  },
  toggleBlocked: (edge) => {
    const key = Array.isArray(edge) ? edgeKey(edge[0], edge[1]) : edge;
    toggleBlockedKey(key);
    return blockedPairs();
  },
  setMode,
  switchView,
  selectSegment,
  runTrace: () => runTrace(),
  views: { view3d, unfoldView },
};

/* ---------------- 启动：自动载入示例 ---------------- */
setStatus('正在载入示例…');
loadSample();
