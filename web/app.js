/*
 * morph-drive 网页主逻辑。
 * 关键不变量：
 *  - Worker 成功后整轨结果整体替换 currentResult；失败/取消保留上次可用结果
 *  - 试听/导出只从 currentResult 用 subarray 裁半开区间，逐样本与整轨一致
 *  - 编辑配置即标记 dirty，波形展示仍基于上次结果直到新计算成功
 */
'use strict';

const $ = (id) => document.getElementById(id);
const engine = MorphEngine; // engine-core.js 在 worker 之外也可直接用于本地曲线求值/编码

// ---------------------------------------------------------------- 全局状态

const state = {
  wav: null,              // {bytes, rate, channels, frames, pcm}
  wavName: '',
  config: null,           // 可编辑的原始配置 {curves, events}
  cfgName: '',
  dirty: false,
  running: false,
  runId: 0,
  result: null,           // 最近一次可用整轨结果
  viewStart: 0,
  viewEnd: 0,             // 波形视口（帧）
  selectStart: -1,
  selectEnd: -1,          // 半开区间
  inspectFrame: -1,
  activeCurve: 1,
  activeNode: 0,
  activeEventRow: -1,
  dragging: null,         // 波形或曲线拖拽状态
  audioCtx: null,
  source: null,
  playSeq: 0,
};

const worker = new Worker('worker.js');

// ---------------------------------------------------------------- 提示

let toastTimer = null;
function toast(msg, kind) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast ' + (kind || '');
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 4200);
}

function setStatus(kind, text, perf) {
  const pill = $('status-pill');
  pill.className = 'pill ' + kind;
  pill.textContent = { idle: '未载入', busy: '计算中', ok: '就绪', err: '错误' }[kind] || kind;
  $('status-text').textContent = text;
  $('perf-text').textContent = perf || '';
}

// ---------------------------------------------------------------- 文件导入

async function readFile(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(new Uint8Array(fr.result));
    fr.onerror = () => reject(fr.error);
    fr.readAsArrayBuffer(file);
  });
}

async function importWav(file) {
  try {
    const bytes = await readFile(file);
    const wav = engine.parseWav(bytes);
    wav.bytes = bytes;
    state.wav = wav;
    state.wavName = file.name;
    // 不清除 state.result：新文件计算失败/取消时仍保留上次可用结果供试听导出
    state.viewStart = 0;
    state.viewEnd = wav.frames;
    state.selectStart = state.selectEnd = -1;
    state.inspectFrame = -1;
    $('wave-channel').innerHTML =
      Array.from({ length: wav.channels }, (_, i) => `<option value="${i}">${i + 1}</option>`).join('');
    drawWave();
    refreshButtons();
    setStatus('idle', `WAV：${file.name}，${wav.frames} 帧 / ${wav.channels} 声道 / 48kHz`);
    toast('WAV 解析成功：' + file.name, 'ok');
  } catch (e) {
    setStatus('err', `WAV 解析失败${e.where ? '（' + e.where + '）' : ''}：${e.message}`);
    toast('WAV 解析失败：' + e.message, 'err');
  }
}

function importConfig(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let raw;
    try {
      raw = JSON.parse(reader.result);
    } catch (e) {
      const where = locateJsonError(reader.result);
      setStatus('err', `配置 JSON 语法错误（${where}）：${e.message}`);
      toast('配置 JSON 语法错误（' + where + '）', 'err');
      return;
    }
    try {
      engine.validateConfig(raw); // 仅校验；编辑态保留原始结构
      if (state.wav) {
        for (const ev of raw.events || []) {
          if (ev.frame >= state.wav.frames) {
            throw new engine.SpecError(`frame=${ev.frame} 超出总帧数 ${state.wav.frames}`,
              `events[${(raw.events || []).indexOf(ev)}]`);
          }
        }
      }
      state.config = deepClone(raw);
      state.cfgName = file.name;
      state.dirty = false;
      state.activeCurve = 1;
      state.activeNode = 0;
      rebuildCurveSelect();
      renderNodeTable();
      renderEventTable();
      drawCurve();
      refreshButtons();
      setStatus('idle', `配置：${file.name}，${raw.curves.length} 条曲线，${(raw.events || []).length} 条事件`);
      toast('配置校验通过：' + file.name, 'ok');
    } catch (e) {
      setStatus('err', `配置校验失败${e.where ? '（' + e.where + '）' : ''}：${e.message}`);
      toast('配置校验失败：' + e.message, 'err');
    }
  };
  reader.readAsText(file);
}

function deepClone(o) {
  return JSON.parse(JSON.stringify(o));
}

/**
 * JSON.parse 失败时的定位器：做一次轻量词法扫描，
 * 返回“第 L 行第 C 列，附近 ‘…’”。容忍后续错误，只报第一个可疑位置。
 */
function locateJsonError(text) {
  const stack = [];
  let i = 0;
  const lineCol = (p) => {
    let line = 1;
    let lastNL = -1;
    for (let k = 0; k < p; k++) if (text[k] === '\n') { line++; lastNL = k; }
    return { line, col: p - lastNL };
  };
  const fmt = (p) => {
    const { line, col } = lineCol(p);
    const around = text.slice(Math.max(0, p - 12), p + 12).replace(/\s+/g, ' ');
    return `第 ${line} 行第 ${col} 列，附近 “${around}”`;
  };
  const skipWs = () => { while (i < text.length && /\s/.test(text[i])) i++; };

  const scanValue = () => {
    skipWs();
    if (i >= text.length) return { ok: false, pos: i };
    const ch = text[i];
    if (ch === '{') return scanObject();
    if (ch === '[') return scanArray();
    if (ch === '"') return scanString();
    // 数字 / true / false / null
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|^true|^false|^null/.exec(text.slice(i));
    if (m) { i += m[0].length; return { ok: true }; }
    return { ok: false, pos: i };
  };
  const scanString = () => {
    i++; // 开引号
    while (i < text.length) {
      const c = text[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '"') { i++; return { ok: true }; }
      if (c === '\n') return { ok: false, pos: i };
      i++;
    }
    return { ok: false, pos: i };
  };
  const scanObject = () => {
    stack.push('}');
    i++;
    skipWs();
    if (text[i] === '}') { i++; stack.pop(); return { ok: true }; }
    while (i < text.length) {
      skipWs();
      if (text[i] !== '"') return { ok: false, pos: i };
      const ks = scanString();
      if (!ks.ok) return ks;
      skipWs();
      if (text[i] !== ':') return { ok: false, pos: i };
      i++;
      const vs = scanValue();
      if (!vs.ok) return vs;
      skipWs();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; stack.pop(); return { ok: true }; }
      return { ok: false, pos: i };
    }
    return { ok: false, pos: i };
  };
  const scanArray = () => {
    stack.push(']');
    i++;
    skipWs();
    if (text[i] === ']') { i++; stack.pop(); return { ok: true }; }
    while (i < text.length) {
      const vs = scanValue();
      if (!vs.ok) return vs;
      skipWs();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') { i++; stack.pop(); return { ok: true }; }
      return { ok: false, pos: i };
    }
    return { ok: false, pos: i };
  };

  const r = scanValue();
  if (!r.ok) return fmt(r.pos);
  skipWs();
  if (i < text.length) return fmt(i);          // 根值之后还有杂字符
  if (stack.length) return fmt(text.length);   // 括号未闭合
  return fmt(Math.max(0, text.length - 1));
}

// ---------------------------------------------------------------- Worker 调度

function startRun() {
  if (!state.wav || !state.config || state.running) return;
  const runId = ++state.runId;
  state.running = true;
  refreshButtons();
  setStatus('busy', '计算中…（可取消，取消不会覆盖现有结果）');
  const t0 = performance.now();
  worker.postMessage({
    type: 'run',
    wav: state.wav.bytes,
    config: deepClone(state.config),
  });
  state._runT0 = t0;
}

function cancelRun() {
  if (!state.running) return;
  worker.postMessage({ type: 'cancel' });
  setStatus('busy', '正在取消…');
}

worker.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.runId !== state.runId) return;
  if (msg.type === 'status') {
    setStatus('busy', `解析完成：${msg.frames} 帧 × ${msg.channels} 声道，开始递推…`);
  } else if (msg.type === 'progress') {
    setStatus('busy', `计算中… ${Math.round(msg.progress * 100)}%（可取消）`);
  } else if (msg.type === 'done') {
    state.running = false;
    state.result = {
      integral: msg.integral,
      direct: msg.direct,
      gainTbl: msg.gainTbl,
      curveTbl: msg.curveTbl,
      resetTbl: msg.resetTbl,
      frames: msg.frames,
      channels: msg.channels,
    };
    state.dirty = false;
    refreshButtons();
    drawWave();
    if (state.inspectFrame >= 0) renderInspector(state.inspectFrame);
    const wall = Math.round(performance.now() - state._runT0);
    setStatus('ok',
      `两种模式已出齐：${msg.frames} 帧 × ${msg.channels} 声道`,
      `引擎 ${msg.elapsed}ms / 端到端 ${wall}ms`);
    toast('计算完成', 'ok');
  } else if (msg.type === 'cancelled') {
    state.running = false;
    refreshButtons();
    setStatus(state.result ? 'ok' : 'idle',
      '已取消，保留上次可用结果' + (state.result ? '' : '（尚无结果）'));
    toast('计算已取消，未覆盖已有结果');
  } else if (msg.type === 'error') {
    state.running = false;
    refreshButtons();
    const where = msg.where ? `（${msg.where}）` : '';
    setStatus('err', `${msg.stage === 'wav' ? 'WAV' : '配置'}错误${where}：${msg.message}`);
    toast('计算失败：' + msg.message + where, 'err');
  }
};

// ---------------------------------------------------------------- 波形绘制

const waveCanvas = $('wave-canvas');
const waveCtx = waveCanvas.getContext('2d');

function resizeCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(50, Math.round(rect.width));
  const h = Math.max(50, Math.round(rect.height));
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w, h, ctx };
}

function drawWave() {
  const { w, h, ctx } = resizeCanvas(waveCanvas);
  ctx.fillStyle = '#0f141b';
  ctx.fillRect(0, 0, w, h);
  drawGrid(ctx, w, h);
  if (!state.result) {
    ctx.fillStyle = '#8a98a8';
    ctx.font = '13px monospace';
    ctx.fillText('导入文件并完成计算后在此对照两种波形', 16, h / 2);
    return;
  }
  const ch = Number($('wave-channel').value) || 0;
  const vs = state.viewStart;
  const ve = state.viewEnd;
  const halfH = h / 2;
  const bandH = h / 2 - 6;

  // 中线分隔
  ctx.strokeStyle = '#2a3646';
  ctx.beginPath();
  ctx.moveTo(0, halfH);
  ctx.lineTo(w, halfH);
  ctx.stroke();

  drawModeWave(ctx, state.result.integral.out[ch], vs, ve, w, 0, bandH, '#4da3ff', '积分');
  drawModeWave(ctx, state.result.direct.out[ch], vs, ve, w, halfH + 2, bandH, '#ffb454', '直算');

  // 重置点标记
  ctx.fillStyle = '#ff6b6b';
  for (let f = vs; f < ve; f++) {
    if (state.result.resetTbl[f]) {
      const x = frameToX(f, vs, ve, w);
      ctx.fillRect(x - 0.5, 0, 1.5, h);
    }
  }

  // 框选
  if (state.selectStart >= 0) {
    const x0 = frameToX(state.selectStart, vs, ve, w);
    const x1 = frameToX(state.selectEnd, vs, ve, w);
    ctx.fillStyle = 'rgba(77,163,255,0.18)';
    ctx.fillRect(x0, 0, x1 - x0, h);
    ctx.strokeStyle = 'rgba(77,163,255,0.8)';
    ctx.strokeRect(x0 + 0.5, 0.5, Math.max(1, x1 - x0 - 1), h - 1);
  }

  // 点查游标
  if (state.inspectFrame >= 0) {
    const x = frameToX(state.inspectFrame, vs, ve, w);
    ctx.strokeStyle = '#e6edf5';
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

function drawGrid(ctx, w, h) {
  ctx.strokeStyle = 'rgba(42,54,70,0.6)';
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const y = (h / 4) * i;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
}

function drawModeWave(ctx, arr, vs, ve, w, top, bandH, color, label) {
  ctx.fillStyle = color;
  ctx.font = '11px monospace';
  ctx.fillText(label, 8, top + 12);
  const span = ve - vs;
  const midY = top + bandH / 2;
  const scale = bandH / 2 / 32768;
  ctx.fillStyle = color;
  // 每像素 min/max 聚合，保证缩小时不丢尖峰
  for (let px = 0; px < w; px++) {
    const f0 = vs + Math.floor((px / w) * span);
    const f1 = Math.max(f0 + 1, vs + Math.floor(((px + 1) / w) * span));
    let mn = arr[f0], mx = arr[f0];
    for (let f = f0 + 1; f < f1 && f < ve; f++) {
      const v = arr[f];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const yTop = midY - mx * scale;
    const yBot = midY - mn * scale;
    ctx.fillRect(px, yTop, 1, Math.max(1, yBot - yTop));
  }
}

function frameToX(f, vs, ve, w) {
  return ((f - vs) / (ve - vs)) * w;
}
function xToFrame(x, vs, ve, w) {
  const f = vs + Math.round((x / w) * (ve - vs));
  return Math.max(vs, Math.min(ve - 1, f));
}

// 波形交互：单击点查，拖拽框选
waveCanvas.addEventListener('mousedown', (e) => {
  if (!state.result) return;
  const rect = waveCanvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const f = xToFrame(x, state.viewStart, state.viewEnd, rect.width);
  state.dragging = { kind: 'wave', startX: x, startF: f, moved: false };
});
window.addEventListener('mousemove', (e) => {
  const d = state.dragging;
  if (!d) return;
  if (d.kind === 'wave') {
    const rect = waveCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (Math.abs(x - d.startX) > 3) d.moved = true;
    const f = xToFrame(x, state.viewStart, state.viewEnd, rect.width);
    state.selectStart = Math.min(d.startF, f);
    state.selectEnd = Math.max(d.startF, f) + 1; // 半开
    updateSelText();
    drawWave();
  } else if (d.kind === 'curve-node') {
    handleCurveDrag(e);
  }
});
window.addEventListener('mouseup', (e) => {
  const d = state.dragging;
  if (!d) return;
  if (d.kind === 'wave') {
    const rect = waveCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (!d.moved) {
      state.inspectFrame = xToFrame(x, state.viewStart, state.viewEnd, rect.width);
      state.selectStart = state.selectEnd = -1;
      renderInspector(state.inspectFrame);
    } else if (state.selectStart >= 0) {
      state.inspectFrame = state.selectStart;
      renderInspector(state.inspectFrame);
    }
    updateSelText();
    drawWave();
  }
  state.dragging = null;
});

function updateSelText() {
  const el = $('sel-text');
  if (state.selectStart < 0) {
    el.textContent = state.result ? '未框选（整轨 0..' + state.result.frames + '）' : '';
  } else {
    const len = state.selectEnd - state.selectStart;
    el.textContent = `半开区间 [${state.selectStart}, ${state.selectEnd})，${len} 帧 / ${(len / 48000).toFixed(4)}s`;
  }
}

// 滚轮缩放（以指针位置为锚）
waveCanvas.addEventListener('wheel', (e) => {
  if (!state.result) return;
  e.preventDefault();
  const rect = waveCanvas.getBoundingClientRect();
  const anchorX = e.clientX - rect.left;
  const anchorF = xToFrame(anchorX, state.viewStart, state.viewEnd, rect.width);
  const factor = e.deltaY > 0 ? 2 : 0.5;
  let span = state.viewEnd - state.viewStart;
  let next = Math.round(span * factor);
  next = Math.max(16, Math.min(state.result.frames, next));
  const left = Math.round(anchorF - (anchorX / rect.width) * next);
  state.viewStart = Math.max(0, Math.min(state.result.frames - next, left));
  state.viewEnd = state.viewStart + next;
  drawWave();
}, { passive: false });

$('btn-zoom-in').onclick = () => zoomView(0.5);
$('btn-zoom-out').onclick = () => zoomView(2);
$('btn-fit').onclick = () => {
  if (!state.result) return;
  state.viewStart = 0;
  state.viewEnd = state.result.frames;
  drawWave();
};
$('btn-clear-sel').onclick = () => {
  state.selectStart = state.selectEnd = -1;
  updateSelText();
  drawWave();
};
function zoomView(factor) {
  if (!state.result) return;
  const span = state.viewEnd - state.viewStart;
  const next = Math.max(16, Math.min(state.result.frames, Math.round(span * factor)));
  const center = (state.viewStart + state.viewEnd) >> 1;
  state.viewStart = Math.max(0, Math.min(state.result.frames - next, center - (next >> 1)));
  state.viewEnd = state.viewStart + next;
  drawWave();
}
$('wave-channel').onchange = drawWave;

// ---------------------------------------------------------------- 点查面板

function renderInspector(f) {
  const box = $('inspector');
  if (!state.result) {
    box.innerHTML = '<div class="ins-empty">尚无计算结果</div>';
    return;
  }
  const r = state.result;
  const ch = Number($('wave-channel').value) || 0;
  const gain = r.gainTbl[f];
  const pcm = state.wav.pcm[ch][f];
  const x = (pcm * gain) / engine.GAIN_UNITY;
  const rows = [];
  const item = (k, v, cls) =>
    `<div class="ins-item"><div class="k">${k}</div><div class="v ${cls || ''}">${v}</div></div>`;
  rows.push(item('帧号', f));
  rows.push(item('PCM 输入 (ch' + (ch + 1) + ')', pcm));
  rows.push(item('gain', gain));
  rows.push(item('驱动 x = PCM×gain/65536', x.toFixed(6)));
  rows.push(item('当前曲线编号', r.curveTbl[f]));
  rows.push(item('重置帧', r.resetTbl[f] ? '是（v、d 已清零）' : '否'));
  for (const mode of ['integral', 'direct']) {
    const label = mode === 'integral' ? '积分' : '直算';
    rows.push(item(`${label} z`, r[mode].z[ch][f].toFixed(6), mode));
    rows.push(item(`${label} v（未饱和）`, r[mode].v[ch][f], mode));
    rows.push(item(`${label} d（未饱和）`, r[mode].d[ch][f].toFixed(3), mode));
    rows.push(item(`${label} 输出 PCM16`, r[mode].out[ch][f], mode));
  }
  box.innerHTML = `<div class="ins-grid">${rows.join('')}</div>`;
}

// ---------------------------------------------------------------- 曲线编辑

const curveCanvas = $('curve-canvas');
const curveCtx = curveCanvas.getContext('2d');
const CURVE_PAD = 34;

function rebuildCurveSelect() {
  const sel = $('curve-select');
  sel.innerHTML = state.config.curves
    .map((_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');
  sel.value = String(Math.min(state.activeCurve, state.config.curves.length));
}

function currentCurve() {
  return state.config.curves[state.activeCurve - 1];
}

function curveBounds() {
  // 固定坐标窗：x ±524288，y ±65536，与规格量纲一致
  return { xMin: -524288, xMax: 524288, yMin: -65536, yMax: 65536 };
}
function cToPx(cx, cy, w, h) {
  const b = curveBounds();
  return {
    x: CURVE_PAD + ((cx - b.xMin) / (b.xMax - b.xMin)) * (w - 2 * CURVE_PAD),
    y: CURVE_PAD + (1 - (cy - b.yMin) / (b.yMax - b.yMin)) * (h - 2 * CURVE_PAD),
  };
}
function pxToC(px, py, w, h) {
  const b = curveBounds();
  return {
    x: b.xMin + ((px - CURVE_PAD) / (w - 2 * CURVE_PAD)) * (b.xMax - b.xMin),
    y: b.yMax - ((py - CURVE_PAD) / (h - 2 * CURVE_PAD)) * (b.yMax - b.yMin),
  };
}

function drawCurve() {
  if (!state.config) return;
  const { w, h, ctx } = resizeCanvas(curveCanvas);
  ctx.fillStyle = '#0f141b';
  ctx.fillRect(0, 0, w, h);
  const b = curveBounds();

  // 坐标轴线
  ctx.strokeStyle = '#2a3646';
  const zero = cToPx(0, 0, w, h);
  ctx.beginPath();
  ctx.moveTo(CURVE_PAD, zero.y);
  ctx.lineTo(w - CURVE_PAD, zero.y);
  ctx.moveTo(zero.x, CURVE_PAD);
  ctx.lineTo(zero.x, h - CURVE_PAD);
  ctx.stroke();
  ctx.fillStyle = '#8a98a8';
  ctx.font = '10px monospace';
  ctx.fillText(String(b.xMin), CURVE_PAD, h - 12);
  ctx.fillText('0', zero.x + 2, h - 12);
  ctx.fillText(String(b.xMax), w - CURVE_PAD - 30, h - 12);
  ctx.fillText(String(b.yMax), 4, CURVE_PAD + 4);
  ctx.fillText(String(b.yMin), 4, h - CURVE_PAD);

  const curve = currentCurve();

  // 外侧常值延伸：首 L / 末 R
  const first = curve[0];
  const last = curve[curve.length - 1];
  drawSeg(ctx, b.xMin, first[1], first[0], first[1], w, h, '#5a6b80', true);
  drawSeg(ctx, last[0], last[2], b.xMax, last[2], w, h, '#5a6b80', true);

  // 区间：左节点 R 线性到右节点 L
  for (let i = 0; i < curve.length - 1; i++) {
    drawSeg(ctx, curve[i][0], curve[i][2], curve[i + 1][0], curve[i + 1][1], w, h, '#4da3ff', false);
  }

  // 节点：L 空心、R 实心；L≠R 时画竖向跳变标记
  curve.forEach((node, i) => {
    const [nx, l, r] = node;
    if (l !== r) {
      const p1 = cToPx(nx, l, w, h);
      const p2 = cToPx(nx, r, w, h);
      ctx.strokeStyle = '#ffb454';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const pL = cToPx(nx, l, w, h);
    const pR = cToPx(nx, r, w, h);
    ctx.strokeStyle = '#ffb454';
    ctx.beginPath();
    ctx.arc(pL.x, pL.y, 4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = i === state.activeNode ? '#ff6b6b' : '#4da3ff';
    ctx.beginPath();
    ctx.arc(pR.x, pR.y, 4.5, 0, Math.PI * 2);
    ctx.fill();
    if (i === state.activeNode) {
      ctx.strokeStyle = '#fff';
      ctx.beginPath();
      ctx.arc(pR.x, pR.y, 7, 0, Math.PI * 2);
      ctx.stroke();
    }
  });
}

function drawSeg(ctx, x0, y0, x1, y1, w, h, color, dashed) {
  const p0 = cToPx(x0, y0, w, h);
  const p1 = cToPx(x1, y1, w, h);
  ctx.strokeStyle = color;
  ctx.setLineDash(dashed ? [4, 4] : []);
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(p0.x, p0.y);
  ctx.lineTo(p1.x, p1.y);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
}

curveCanvas.addEventListener('mousedown', (e) => {
  if (!state.config) return;
  const rect = curveCanvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;
  const curve = currentCurve();
  // 命中节点（R 点优先，再 L 点）
  let hit = -1;
  let best = 14 * 14;
  curve.forEach((node, i) => {
    const pR = cToPx(node[0], node[2], rect.width, rect.height);
    const pL = cToPx(node[0], node[1], rect.width, rect.height);
    const dR = (pR.x - px) ** 2 + (pR.y - py) ** 2;
    const dL = (pL.x - px) ** 2 + (pL.y - py) ** 2;
    if (Math.min(dR, dL) < best) { best = Math.min(dR, dL); hit = i; }
  });
  if (hit >= 0) {
    state.activeNode = hit;
    state.dragging = {
      kind: 'curve-node',
      part: (() => {
        const node = curve[hit];
        const pR = cToPx(node[0], node[2], rect.width, rect.height);
        const pL = cToPx(node[0], node[1], rect.width, rect.height);
        const dR = (pR.x - px) ** 2 + (pR.y - py) ** 2;
        const dL = (pL.x - px) ** 2 + (pL.y - py) ** 2;
        return dR <= dL ? 'R' : 'L';
      })(),
    };
    renderNodeTable();
    drawCurve();
  }
});

function handleCurveDrag(e) {
  const d = state.dragging;
  if (!d || d.kind !== 'curve-node') return;
  const rect = curveCanvas.getBoundingClientRect();
  const c = pxToC(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
  const curve = currentCurve();
  const i = state.activeNode;
  const node = curve[i];
  // x 只能在相邻节点之间拖动，吸附为整数，保持严格递增
  const minX = i > 0 ? curve[i - 1][0] + 1 : -524288;
  const maxX = i < curve.length - 1 ? curve[i + 1][0] - 1 : 524288;
  const nx = Math.max(minX, Math.min(maxX, Math.round(c.x)));
  const ny = Math.max(-65536, Math.min(65536, Math.round(c.y)));
  node[0] = nx;
  if (d.part === 'R') node[2] = ny;
  else node[1] = ny;
  markDirty();
  renderNodeTable();
  drawCurve();
}

function renderNodeTable() {
  if (!state.config) return;
  const curve = currentCurve();
  $('node-tbody').innerHTML = curve.map((node, i) => `
    <tr class="${i === state.activeNode ? 'selected' : ''}">
      <td><a href="#" data-pick="${i}" style="color:inherit">${i}</a></td>
      <td><input type="number" data-i="${i}" data-k="0" value="${node[0]}" min="-524288" max="524288"></td>
      <td><input type="number" data-i="${i}" data-k="1" value="${node[1]}" min="-65536" max="65536"></td>
      <td><input type="number" data-i="${i}" data-k="2" value="${node[2]}" min="-65536" max="65536"></td>
    </tr>`).join('');
  $('node-tbody').querySelectorAll('input').forEach((inp) => {
    inp.onchange = () => {
      const i = Number(inp.dataset.i);
      const k = Number(inp.dataset.k);
      const v = Number(inp.value);
      if (!Number.isInteger(v) || Math.abs(v) > (k === 0 ? 524288 : 65536)) {
        toast('数值越界或非整数', 'err');
        renderNodeTable();
        return;
      }
      const curve2 = currentCurve();
      if (k === 0) {
        const lo = i > 0 ? curve2[i - 1][0] : -Infinity;
        const hi = i < curve2.length - 1 ? curve2[i + 1][0] : Infinity;
        if (!(v > lo && v < hi)) {
          toast('x 必须严格递增', 'err');
          renderNodeTable();
          return;
        }
      }
      curve2[i][k] = v;
      markDirty();
      drawCurve();
    };
  });
  $('node-tbody').querySelectorAll('[data-pick]').forEach((a) => {
    a.onclick = (e) => {
      e.preventDefault();
      state.activeNode = Number(a.dataset.pick);
      renderNodeTable();
      drawCurve();
    };
  });
}

$('curve-select').onchange = (e) => {
  state.activeCurve = Number(e.target.value);
  state.activeNode = 0;
  renderNodeTable();
  drawCurve();
};
$('btn-add-node').onclick = () => {
  const curve = currentCurve();
  if (curve.length >= 128) return toast('每条曲线最多 128 个节点', 'err');
  // 找一个最大空隙的中间插入
  let best = -1;
  let bestGap = -1;
  for (let i = 0; i < curve.length - 1; i++) {
    const gap = curve[i + 1][0] - curve[i][0];
    if (gap > bestGap) { bestGap = gap; best = i; }
  }
  if (best < 0 || bestGap < 2) {
    // 没有内部空隙时尝试两端
    const first = curve[0][0];
    const last = curve[curve.length - 1][0];
    if (first > -524288) curve.unshift([first - 1, 0, 0]);
    else if (last < 524288) curve.push([last + 1, 0, 0]);
    else return toast('x 轴已无插入空间', 'err');
  } else {
    const x = curve[best][0] + Math.floor(bestGap / 2);
    curve.splice(best + 1, 0, [x, 0, 0]);
    state.activeNode = best + 1;
  }
  markDirty();
  renderNodeTable();
  drawCurve();
};
$('btn-del-node').onclick = () => {
  const curve = currentCurve();
  if (curve.length <= 2) return toast('每条曲线至少 2 个节点', 'err');
  curve.splice(state.activeNode, 1);
  state.activeNode = Math.min(state.activeNode, curve.length - 1);
  markDirty();
  renderNodeTable();
  drawCurve();
};

// ---------------------------------------------------------------- 事件表

function renderEventTable() {
  if (!state.config) return;
  const evs = state.config.events || (state.config.events = []);
  $('event-tbody').innerHTML = evs.map((ev, i) => `
    <tr class="${i === state.activeEventRow ? 'selected' : ''}">
      <td><a href="#" data-epick="${i}" style="color:inherit">${i}</a></td>
      <td><input type="number" data-ei="${i}" data-ek="frame" value="${ev.frame}" min="0"></td>
      <td><input type="number" data-ei="${i}" data-ek="curve" value="${ev.curve === undefined ? '' : ev.curve}" min="0" max="${state.config.curves.length}"></td>
      <td><input type="number" data-ei="${i}" data-ek="gain" value="${ev.gain === undefined ? '' : ev.gain}" min="1" max="1048576"></td>
      <td><input type="checkbox" data-ei="${i}" data-ek="reset" ${ev.reset ? 'checked' : ''}></td>
    </tr>`).join('');
  $('event-tbody').querySelectorAll('input').forEach((inp) => {
    inp.onchange = () => commitEventEdit(inp);
  });
  $('event-tbody').querySelectorAll('[data-epick]').forEach((a) => {
    a.onclick = (e) => {
      e.preventDefault();
      state.activeEventRow = Number(a.dataset.epick);
      renderEventTable();
    };
  });
}

function commitEventEdit(inp) {
  const i = Number(inp.dataset.ei);
  const k = inp.dataset.ek;
  const ev = state.config.events[i];
  if (k === 'reset') {
    if (inp.checked) ev.reset = true;
    else delete ev.reset;
  } else if (inp.value === '') {
    delete ev[k];
  } else {
    const v = Number(inp.value);
    if (!Number.isInteger(v)) return toast('必须是整数', 'err');
    if (k === 'frame') {
      if (v < 0 || (state.wav && v >= state.wav.frames)) {
        toast('frame 超出 [0, 总帧数)', 'err');
        renderEventTable();
        return;
      }
    }
    if (k === 'curve' && (v < 0 || v > state.config.curves.length)) {
      toast('curve 不存在（0 为恒等）', 'err');
      renderEventTable();
      return;
    }
    if (k === 'gain' && !(v >= 1 && v <= 1048576)) {
      toast('gain 超出 1..1048576', 'err');
      renderEventTable();
      return;
    }
    ev[k] = v;
  }
  if (!('curve' in ev) && !('gain' in ev) && !('reset' in ev)) {
    state.config.events.splice(i, 1);
    state.activeEventRow = -1;
  }
  markDirty();
  renderEventTable();
}

$('btn-add-event').onclick = () => {
  if (!state.config) return;
  if (state.config.events.length >= 20000) return toast('最多 20000 条事件', 'err');
  const frame = state.inspectFrame >= 0 ? state.inspectFrame : 0;
  state.config.events.push({ frame, gain: 65536 });
  state.activeEventRow = state.config.events.length - 1;
  markDirty();
  renderEventTable();
};
$('btn-del-event').onclick = () => {
  if (state.activeEventRow < 0) return;
  state.config.events.splice(state.activeEventRow, 1);
  state.activeEventRow = -1;
  markDirty();
  renderEventTable();
};

function markDirty() {
  state.dirty = true;
  refreshButtons();
  setStatus('idle', '配置已修改，点击「开始计算」生成新结果；现有波形与试听保持不变');
}

// ---------------------------------------------------------------- 试听 / 导出

function ensureAudioCtx() {
  if (!state.audioCtx) state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
  return state.audioCtx;
}

function selectedRange() {
  if (state.selectStart < 0) return [0, state.result.frames];
  return [state.selectStart, state.selectEnd];
}

function buildAudioBuffer(mode) {
  const [s, e] = selectedRange();
  const r = state.result;
  const slice = engine.sliceResult(r, mode, s, e);
  const ctxA = ensureAudioCtx();
  const buf = ctxA.createBuffer(r.channels, slice.frames, 48000);
  for (let ch = 0; ch < r.channels; ch++) {
    // 拷贝到 AudioBuffer 自有存储；数据源仍是整轨 subarray，值逐样本一致
    buf.copyToChannel(Float32Array.from(slice.out[ch], (v) => v / 32768), ch);
  }
  return { buf, s, e };
}

$('btn-play').onclick = () => {
  if (!state.result) return;
  stopPlayback();
  const mode = $('play-mode').value;
  const t0 = performance.now();
  const { buf, s, e } = buildAudioBuffer(mode);
  const ctxA = ensureAudioCtx();
  const src = ctxA.createBufferSource();
  const playSeq = ++state.playSeq;
  src.buffer = buf;
  src.connect(ctxA.destination);
  // 自然结束或 stop() 都会触发 onended；只允许最新一次播放改动按钮状态
  src.onended = () => {
    if (state.playSeq !== playSeq) return;
    state.source = null;
    $('btn-stop').disabled = true;
  };
  src.start();
  state.source = src;
  $('btn-stop').disabled = false;
  const ms = Math.round(performance.now() - t0);
  $('play-text').textContent =
    `试听 [${s}, ${e}) 共 ${e - s} 帧，模式=${mode === 'integral' ? '积分' : '直算'}，起播准备 ${ms}ms`;
};
$('btn-stop').onclick = stopPlayback;
function stopPlayback() {
  state.playSeq++; // 使任何在途 onended 失效
  if (state.source) {
    try { state.source.stop(); } catch (_) { /* 已停止 */ }
    state.source = null;
  }
  $('btn-stop').disabled = true;
}

$('btn-export-wav').onclick = () => {
  if (!state.result) return;
  const mode = $('play-mode').value;
  const [s, e] = selectedRange();
  const slice = engine.sliceResult(state.result, mode, s, e);
  const bytes = engine.encodeWav(state.result.channels, 48000, slice.out);
  const blob = new Blob([bytes], { type: 'audio/wav' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const base = (state.wavName || 'input').replace(/\.wav$/i, '');
  a.download = `${base}.${mode}.[${s}-${e}).wav`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`已导出半开区间 [${s}, ${e})，${slice.frames} 帧，无新增头尾样本`, 'ok');
};

$('btn-export-cfg').onclick = () => {
  if (!state.config) return;
  const blob = new Blob([JSON.stringify(state.config, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (state.cfgName || 'morph-drive-config.json').replace(/\.json$/i, '') + '.edited.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

// ---------------------------------------------------------------- 按钮状态 / 初始化

function refreshButtons() {
  const ready = !!(state.wav && state.config);
  $('btn-run').disabled = !ready || state.running;
  $('btn-cancel').disabled = !state.running;
  $('btn-export-cfg').disabled = !state.config;
  $('btn-play').disabled = !state.result;
  $('btn-export-wav').disabled = !state.result;
  updateSelText();
}

$('wav-input').onchange = (e) => e.target.files[0] && importWav(e.target.files[0]);
$('cfg-input').onchange = (e) => e.target.files[0] && importConfig(e.target.files[0]);
$('btn-run').onclick = startRun;
$('btn-cancel').onclick = cancelRun;

window.addEventListener('resize', () => {
  drawWave();
  drawCurve();
});

refreshButtons();
setStatus('idle', '请导入 48kHz / 16bit / 单或双声道 WAV（≤60 秒）与配置 JSON');

// 测试钩子：供 E2E 精确设置半开选区（不影响正常交互路径）
window.__morphTest = {
  setSelection(s, e) {
    state.selectStart = s;
    state.selectEnd = e;
    updateSelText();
    drawWave();
  },
  getState: () => ({ running: state.running, hasResult: !!state.result, dirty: state.dirty }),
};
