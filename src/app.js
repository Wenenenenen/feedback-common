// 主应用：状态、文件载入、Worker 调度、锁增删/撤销、视口、选区联动、导出与试听。
import { TimelineView } from './renderer.js';
import { AudioPlayer, parseWav, buildEnvelope, FRAME_SECONDS } from './audio.js';
import { buildExportJSON, buildWebVTT, downloadText } from './exporter.js';

const $ = (sel) => document.querySelector(sel);

const state = {
  score: null,
  model: null, // Worker 返回的精简模型
  result: null,
  costTable: null, // 主线程代价副本（渲染热图用）
  locks: {}, // 工作副本：phoneIdx -> [[lo,hi],...]
  history: [], // 撤销栈：{locks, result, model, score}
  audio: null,
  envelope: null,
  audioFrames: 0,
  view: { start: 0, frames: 0 },
  selectedFrame: -1,
  selectedPhone: -1,
  playFrame: -1,
  pendingLock: null, // 正在划定的锁区间起点 {phone, lo}
};

const player = new AudioPlayer();
let view;

function costAt(frame, labelIdx) {
  if (!state.model) return -1;
  return state.costTable[frame * state.model.L + labelIdx];
}
// 渲染器在任何载入发生前就可能绘制，提前挂上访问器
state.costAt = costAt;
Object.defineProperty(state, 'T', { get: () => (state.model ? state.model.T : 0) });

function setStatus(text, kind = 'info') {
  const el = $('#status');
  el.textContent = text;
  el.className = 'status ' + kind;
}

// ---------- 文件载入 ----------
async function loadScore(file) {
  const text = await file.text();
  const score = JSON.parse(text);
  if (!Array.isArray(score.phones) || !Array.isArray(score.costs)) {
    throw new Error('score.json 缺少 phones 或 costs');
  }
  state.score = score;
  state.locks = JSON.parse(JSON.stringify(score.locks || {}));
  state.history = [];
  // 主线程代价副本（按出现标签内联）
  const labelIndex = new Map();
  const labels = [];
  const intern = (lab) => {
    let i = labelIndex.get(lab);
    if (i === undefined) { i = labels.length; labelIndex.set(lab, i); labels.push(lab); }
    return i;
  };
  intern('_');
  score.phones.forEach((p) => intern(p));
  const L = labels.length;
  const T = score.costs.length;
  const table = new Int32Array(T * L).fill(-1);
  for (let t = 0; t < T; t++) {
    for (const key of Object.keys(score.costs[t])) {
      const li = labelIndex.get(key);
      if (li !== undefined) table[t * L + li] = score.costs[t][key];
    }
  }
  state.costTable = table;
  state._labels = labels;
  state.view = { start: 0, frames: T };
  state.selectedFrame = -1;
  state.selectedPhone = -1;
  await runAlign();
  refreshSize();
  refreshLockPanel();
}

async function loadWav(file) {
  const buf = await file.arrayBuffer();
  const wav = parseWav(buf);
  state.audio = wav;
  state.audioFrames = wav.frames;
  player.load(wav.samples, wav.sampleRate);
  rebuildEnvelope();
  view.draw();
}

function rebuildEnvelope() {
  if (!state.audio) return;
  const plotW = view.width - view.labelW;
  state.envelope = buildEnvelope(state.audio.samples, Math.max(64, plotW));
}

// ---------- Worker 对齐 ----------
let worker = null;
let reqId = 0;
function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./align-worker.js', import.meta.url), { type: 'module' });
  return worker;
}

function runAlign() {
  return new Promise((resolve) => {
    const w = ensureWorker();
    const id = ++reqId;
    const scoreForWorker = {
      phones: state.score.phones,
      lines: state.score.lines || [],
      costs: state.score.costs,
      locks: state.locks,
    };
    setStatus('对齐计算中…');
    const timer = setTimeout(() => setStatus('满额对齐可能耗时数秒…'), 400);
    w.onmessage = (e) => {
      if (e.data.id !== id) return;
      clearTimeout(timer);
      if (!e.data.ok) {
        setStatus('计算失败：' + e.data.error, 'error');
        resolve();
        return;
      }
      state.model = e.data.model;
      state.result = e.data.result;
      if (state.result.feasible) {
        setStatus(`完成：总成本 ${state.result.totalCost}，耗时 ${state.result.elapsedMs.toFixed(0)} ms`, 'ok');
      } else {
        setStatus('无解：' + (state.result.reason || '当前锁约束下不存在完整路径'), 'error');
      }
      refreshInfo();
      view.draw();
      resolve();
    };
    w.postMessage({ id, score: scoreForWorker });
  });
}

// ---------- 锁：增 / 删 / 撤销 ----------
function snapshot() {
  state.history.push({
    locks: JSON.parse(JSON.stringify(state.locks)),
    result: state.result ? {
      feasible: state.result.feasible,
      reason: state.result.reason,
      totalCost: state.result.totalCost,
      path: state.result.path,
      intervals: state.result.intervals.map((iv) => iv.slice()),
      earliest: state.result.earliest.slice(),
      latest: state.result.latest.slice(),
      elapsedMs: state.result.elapsedMs,
    } : null,
  });
  if (state.history.length > 200) state.history.shift();
}

async function addLockRange(phone, lo, hi) {
  snapshot();
  const list = state.locks[phone] ? state.locks[phone].map((r) => r.slice()) : [];
  list.push([Math.min(lo, hi), Math.max(lo, hi)]);
  list.sort((a, b) => a[0] - b[0]);
  state.locks[phone] = list;
  await runAlign();
  refreshLockPanel();
}

async function removeLock(phone, index) {
  if (!state.locks[phone]) return;
  snapshot();
  state.locks[phone].splice(index, 1);
  if (state.locks[phone].length === 0) delete state.locks[phone];
  await runAlign();
  refreshLockPanel();
}

async function undo() {
  const prev = state.history.pop();
  if (!prev) {
    setStatus('没有可撤销的操作');
    return;
  }
  state.locks = prev.locks;
  state.result = prev.result;
  // 撤销恢复原时间与结果：直接还原，不重新计算
  if (state.result && state.result.feasible) {
    setStatus(`已撤销：恢复总成本 ${state.result.totalCost} 的结果`, 'ok');
  } else {
    setStatus('已撤销', 'info');
  }
  refreshInfo();
  refreshLockPanel();
  view.draw();
}

// Shift/Ctrl+点击：两次点击划定闭区间；点同一帧则为单点区间
async function onToggleLock(phone, frame) {
  if (!state.pendingLock) {
    state.pendingLock = { phone, lo: frame };
    setStatus(`已选锁起点 帧${frame}，再点一帧设定闭区间右端（音素 ${phone}）`);
    return;
  }
  if (state.pendingLock.phone !== phone) {
    state.pendingLock = { phone, lo: frame };
    setStatus(`已重置锁起点 帧${frame}（音素 ${phone}）`);
    return;
  }
  const { lo } = state.pendingLock;
  state.pendingLock = null;
  await addLockRange(phone, lo, frame);
}

// ---------- 选区联动 ----------
function selectFrame(f) {
  state.selectedFrame = f;
  state.selectedPhone = view.phoneAtFrame(f);
  refreshInfo();
  view.draw();
}

function selectPhone(k) {
  state.selectedPhone = k;
  if (state.result && state.result.feasible) {
    state.selectedFrame = state.result.intervals[k][0];
  }
  refreshInfo();
  view.draw();
}

function refreshInfo() {
  const el = $('#info');
  if (!state.model || !state.result) { el.innerHTML = ''; return; }
  const r = state.result;
  if (!r.feasible) {
    el.innerHTML = `<div class="banner error">⚠ ${r.reason || '无解'}</div>`;
    return;
  }
  const k = state.selectedPhone;
  let detail = '';
  if (k >= 0) {
    const [s, e] = r.intervals[k];
    detail = `
      <div class="card">
        <h4>音素 ${k} · ${state.model.phones[k]}</h4>
        <div>实际区间：帧 [${s}, ${e}) = ${(s * FRAME_SECONDS).toFixed(2)}s – ${(e * FRAME_SECONDS).toFixed(2)}s</div>
        <div>起帧范围（所有最优路径）：最早 ${r.earliest[k]}，最晚 ${r.latest[k]}</div>
      </div>`;
  }
  el.innerHTML = `
    <div class="card">
      <h4>对齐结果</h4>
      <div>总成本：<b>${r.totalCost}</b>　计算耗时：${r.elapsedMs.toFixed(0)} ms</div>
      <div>帧数：${state.model.T}　音素数：${state.model.P}</div>
    </div>${detail}`;
}

function refreshLockPanel() {
  const el = $('#lockList');
  const keys = Object.keys(state.locks).map(Number).sort((a, b) => a - b);
  if (keys.length === 0) {
    el.innerHTML = '<div class="muted">暂无锁。在热图上对某音素 Shift+点击两帧划定闭区间。</div>';
    return;
  }
  el.innerHTML = keys.map((k) => state.locks[k].map((rg, i) => `
    <div class="lock-row">
      <span>音素 ${k} <code>${state.model ? state.model.phones[k] : ''}</code></span>
      <span>帧 [${rg[0]}, ${rg[1]}]</span>
      <button data-k="${k}" data-i="${i}" class="del-lock">删除</button>
    </div>`).join('')).join('');
  el.querySelectorAll('.del-lock').forEach((btn) => {
    btn.addEventListener('click', () => removeLock(Number(btn.dataset.k), Number(btn.dataset.i)));
  });
}

// ---------- 视口 ----------
function refreshSize() {
  const width = $('#stage').clientWidth;
  view.resize(width, state.model ? state.model.P : 1);
  if (state.model && state.view.frames === 0) state.view = { start: 0, frames: state.model.T };
  rebuildEnvelope();
  applyViewport();
}

function applyViewport() {
  if (!state.model) return;
  const maxStart = Math.max(0, state.model.T - state.view.frames);
  state.view.start = Math.min(Math.max(0, state.view.start), maxStart);
  view.setViewport(state.view.start, state.view.frames);
  $('#viewLabel').textContent = `帧 ${state.view.start} – ${state.view.start + state.view.frames}（共 ${state.model.T}）`;
  view.draw();
}

function zoom(factor, centerFrame) {
  if (!state.model) return;
  const T = state.model.T;
  const center = centerFrame ?? state.view.start + state.view.frames / 2;
  const newFrames = Math.max(20, Math.min(T, Math.round(state.view.frames * factor)));
  const ratio = (center - state.view.start) / state.view.frames;
  state.view.frames = newFrames;
  state.view.start = Math.round(center - ratio * newFrames);
  applyViewport();
}

// ---------- 导出 ----------
function exportJSON() {
  if (!state.result || !state.result.feasible) { setStatus('当前无解，无法导出', 'error'); return; }
  const payload = buildExportJSON(state.score, state.model, state.result);
  downloadText('alignment.json', JSON.stringify(payload, null, 2));
}

function exportVTT() {
  if (!state.result || !state.result.feasible) { setStatus('当前无解，无法导出', 'error'); return; }
  const vtt = buildWebVTT(state.score, state.model, state.result);
  downloadText('subtitles.vtt', vtt, 'text/vtt');
}

// ---------- 初始化 ----------
function init() {
  view = new TimelineView($('#canvas'), {
    getState: () => state,
    onSelectFrame: selectFrame,
    onSelectPhone: selectPhone,
    onToggleLock,
    onSeek: (sec) => player.seek(sec),
  });

  $('#fileScore').addEventListener('change', (e) => {
    if (e.target.files[0]) loadScore(e.target.files[0]).catch((err) => setStatus('载入失败：' + err.message, 'error'));
  });
  $('#fileWav').addEventListener('change', (e) => {
    if (e.target.files[0]) loadWav(e.target.files[0]).catch((err) => setStatus('音频载入失败：' + err.message, 'error'));
  });
  $('#btnUndo').addEventListener('click', undo);
  $('#btnJson').addEventListener('click', exportJSON);
  $('#btnVtt').addEventListener('click', exportVTT);
  $('#btnPlay').addEventListener('click', () => player.play());
  $('#btnPause').addEventListener('click', () => player.pause());
  $('#btnStop').addEventListener('click', () => player.stop());
  $('#zoomIn').addEventListener('click', () => zoom(0.5));
  $('#zoomOut').addEventListener('click', () => zoom(2));
  $('#zoomFit').addEventListener('click', () => {
    if (!state.model) return;
    state.view = { start: 0, frames: state.model.T };
    applyViewport();
  });
  $('#panLeft').addEventListener('click', () => { state.view.start -= Math.round(state.view.frames * 0.4); applyViewport(); });
  $('#panRight').addEventListener('click', () => { state.view.start += Math.round(state.view.frames * 0.4); applyViewport(); });

  // 滚轮缩放（以指针帧为中心）、Shift+滚轮平移
  $('#canvas').addEventListener('wheel', (e) => {
    if (!state.model) return;
    e.preventDefault();
    const rect = e.target.getBoundingClientRect();
    const f = view.xToFrame(e.clientX - rect.left);
    if (e.shiftKey) {
      state.view.start += (e.deltaY > 0 ? 1 : -1) * Math.round(state.view.frames * 0.15);
      applyViewport();
    } else {
      zoom(e.deltaY > 0 ? 1.2 : 1 / 1.2, f);
    }
  }, { passive: false });

  player.onTime = (sec) => {
    state.playFrame = Math.floor(sec / FRAME_SECONDS);
    view.draw();
  };

  window.addEventListener('resize', refreshSize);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); }
  });

  // 测试/控制台钩子
  window.__app = {
    get state() { return state; },
    addLockRange,
    removeLock,
    undo,
    runAlign,
    selectFrame,
    selectPhone,
    zoom,
  };

  refreshSize();
}

document.addEventListener('DOMContentLoaded', init);
