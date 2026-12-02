// 校验台前端控制器：全部能力来自 src/core 自有实现
import { parseSFNT } from './core/sfnt.js';
import { createCmap } from './core/cmap.js';
import { expandGlyph, inspectGlyph } from './core/glyf.js';
import { createKerningModel, applyValuePatches } from './core/kerning.js';
import { renderDocument, renderGlyphInspector, coverageBytes } from './core/pipeline.js';
import { exportTTF } from './core/export-ttf.js';
import { sha256Hex } from './core/binary.js';
import { SAMPLE_FONTS, base64ToBytes } from './core/sample-data.js';
import { benchmarkText } from './core/layout.js';

const $ = (id) => document.getElementById(id);
const DEFAULT_TEXT = 'AVOeé´[]\\\u{1F700}  AV VA VO  AVOeé';
const INSPECT_PX = 460;

const state = {
  doc: null, cmap: null, km: null, fileName: '',
  text: DEFAULT_TEXT,
  pxSize: 44, lineHeight: 1.25, width: 1024, height: 512,
  mode: 'rgb', kernMode: 'gpos-first',
  fg: [24, 28, 42], bg: [255, 255, 255],
  composite: {}, kernPatches: new Map(), gposPatches: new Map(),
  history: [], hIdx: -1,
  selectedGid: 2,
  lastRender: null, lastHash: null, lastLayout: null,
  inspector: null, hoverCell: null,
  renderSeq: 0,
};

/* ---------------- 历史（编辑快照，覆盖复合变换与字距值） ---------------- */
function snapshotEdits() {
  return {
    composite: JSON.parse(JSON.stringify(state.composite)),
    kern: [...state.kernPatches.entries()],
    gpos: [...state.gposPatches.entries()],
  };
}
function restoreSnapshot(snap) {
  state.composite = JSON.parse(JSON.stringify(snap.composite || {}));
  state.kernPatches = new Map(snap.kern || []);
  state.gposPatches = new Map(snap.gpos || []);
}
function resetHistory() {
  state.history = [snapshotEdits()];
  state.hIdx = 0;
  updateHistoryButtons();
}
function pushHistory() {
  const snap = snapshotEdits();
  const top = state.history[state.hIdx];
  // 相同快照（如 fill 与手动 change 重复触发）不产生冗余历史步
  if (top && JSON.stringify(top) === JSON.stringify(snap)) { updateHistoryButtons(); return; }
  state.history = state.history.slice(0, state.hIdx + 1);
  state.history.push(snap);
  if (state.history.length > 60) state.history.shift();
  state.hIdx = state.history.length - 1;
  updateHistoryButtons();
}
function undo() {
  if (state.hIdx <= 0) return;
  state.hIdx--;
  restoreSnapshot(state.history[state.hIdx]);
  updateHistoryButtons();
  refreshAfterEdit();
}
function redo() {
  if (state.hIdx >= state.history.length - 1) return;
  state.hIdx++;
  restoreSnapshot(state.history[state.hIdx]);
  updateHistoryButtons();
  refreshAfterEdit();
}
function updateHistoryButtons() {
  $('btnUndo').disabled = state.hIdx <= 0;
  $('btnRedo').disabled = state.hIdx >= state.history.length - 1;
}

/* ---------------- 错误条 ---------------- */
function showError(err, title = '字体处理失败') {
  const banner = $('errorBanner');
  banner.hidden = false;
  $('errorTitle').textContent = title;
  const parts = [err?.message || String(err)];
  if (err?.table) parts.push(`【表 ${err.table}${err.gid !== undefined ? ` / 字形 gid=${err.gid}` : ''}】`);
  $('errorMsg').textContent = parts.join(' ');
  console.error('[TTF checker]', err);
}
function clearError() { $('errorBanner').hidden = true; }
$('errorClose').addEventListener('click', clearError);

/* ---------------- 字体加载 ---------------- */
async function loadFontBytes(bytes, fileName) {
  try {
    const doc = parseSFNT(bytes, { fileName });
    const cmap = createCmap(doc);
    const km = createKerningModel(doc);
    state.doc = doc; state.cmap = cmap; state.km = km; state.fileName = fileName;
    state.composite = {}; state.kernPatches = new Map(); state.gposPatches = new Map();
    state.selectedGid = Math.min(2, doc.numGlyphs - 1);
    state.lastHash = null;
    resetHistory();
    clearError();
    populateFontPanel();
    populateGlyphSelect();
    buildGidCharMap();
    renderKernTables();
    renderVerdict();
    syncSettingsFromState();
    await renderMain();
    renderInspector();
    switchTab('render');
  } catch (e) {
    showError(e, '字体校验/解析失败（原字体已保留，可继续使用已加载字体）');
  }
}

function populateFontPanel() {
  const doc = state.doc;
  const name = (() => { try { return doc.tables.get('name') ? readNameSafe(doc) : ''; } catch { return ''; } })();
  $('fontMeta').innerHTML = `
    <div class="fname">${escapeHtml(name || doc.fileName || 'font.ttf')}</div>
    <div class="kv">
      <span class="kv-chip">upem=${doc.unitsPerEm}</span>
      <span class="kv-chip">glyphs=${doc.numGlyphs}</span>
      <span class="kv-chip">loca=${doc.indexToLocFormat === 0 ? 'short(u16×2)' : 'long(u32)'}</span>
      <span class="kv-chip">hMetrics=${doc.numberOfHMetrics}</span>
      <span class="kv-chip">tables=${doc.numTables}</span>
      <span class="kv-chip">${(doc.bytes.length / 1024).toFixed(1)} KiB</span>
    </div>`;
  const tc = $('tableChecks');
  tc.innerHTML = '';
  for (const t of doc.validation.tables) {
    const row = document.createElement('div');
    row.className = 'tc-row';
    row.title = t.ok ? `checksum ${t.expected.toString(16)} 一致` : `目录校验和 ${t.expected.toString(16)} ≠ 计算 ${t.computed.toString(16)}`;
    row.innerHTML = `<span class="tc-tag">${escapeHtml(t.tag)}</span>
      <span class="tc-detail">off=${t.offset} len=${t.length}</span>
      <span class="${t.ok ? 'tc-ok' : 'tc-bad'}">${t.ok ? '✓' : '✗ 校验和'}</span>`;
    tc.appendChild(row);
  }
  const fileRow = document.createElement('div');
  fileRow.className = 'tc-row';
  fileRow.innerHTML = `<span class="tc-tag">FILE</span><span class="tc-detail">checkSumAdjustment 整文件 magic</span>
    <span class="${doc.validation.fileOk ? 'tc-ok' : 'tc-bad'}">${doc.validation.fileOk ? '✓ B1B0AFBA' : '✗'}</span>`;
  tc.appendChild(fileRow);
}
function readNameSafe(doc) {
  // 轻量 name 读取（sfnt.readFontName 已导出逻辑的本地副本调用）
  const t = doc.tables.get('name'); if (!t) return '';
  const d = t.raw;
  const count = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint16(2, false);
  const strOff = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint16(4, false);
  for (let i = 0; i < count; i++) {
    const o = 6 + 12 * i;
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const pid = dv.getUint16(o, false), nid = dv.getUint16(o + 6, false);
    const len = dv.getUint16(o + 8, false), off = dv.getUint16(o + 10, false);
    if (nid !== 1) continue;
    const raw = d.subarray(strOff + off, strOff + off + len);
    return pid === 3 || pid === 0 ? new TextDecoder('utf-16be').decode(raw).replace(/\0/g, '') : new TextDecoder('latin1').decode(raw);
  }
  return '';
}
function renderVerdict() {
  const v = $('verdict');
  const ok = state.doc.validation.checksumValid;
  const bad = state.doc.validation.tables.filter(t => !t.ok).map(t => t.tag);
  v.className = 'verdict ' + (ok ? 'ok' : 'bad');
  v.innerHTML = ok
    ? `<span class="big">✓ SFNT 校验通过</span><div>全部表校验和（head 按 adjustment 置零计算）与整文件 <code>0xB1B0AFBA</code> 均合规；cmap / loca / glyf / kern / GPOS 解析成功。</div>`
    : `<span class="big">✗ 校验发现问题</span><div>异常表：${bad.join(', ')}。仍可查看解析结果，但导出会重建全部校验和。</div>`;
}

/* ---------------- 字形选择与字符标签 ---------------- */
let gidChar = new Map();
function buildGidCharMap() {
  gidChar = new Map();
  const cmap = state.cmap;
  try {
    const f12 = cmap.format12;
    if (f12) for (const g of f12.groups) {
      for (let cp = g.startChar; cp <= g.endChar && cp - g.startChar < 200000; cp++) {
        const gid = g.startGlyph + (cp - g.startChar);
        if (gid > 0 && !gidChar.has(gid)) gidChar.set(gid, String.fromCodePoint(cp));
      }
    }
    const f4 = cmap.format4;
    if (f4) for (const s of f4.segments) {
      for (let cp = s.startCode; cp <= s.endCode; cp++) {
        if (cp > 0xFFFF) break;
        const gid = cmap.map(cp);
        if (gid > 0 && !gidChar.has(gid)) gidChar.set(gid, String.fromCodePoint(cp));
        if (s.endCode - s.startCode > 70000) break;
      }
    }
  } catch (e) { console.warn('gid char map', e); }
}
function populateGlyphSelect() {
  const sel = $('glyphSelect');
  sel.innerHTML = '';
  for (let g = 0; g < state.doc.numGlyphs; g++) {
    const opt = document.createElement('option');
    opt.value = String(g);
    const ch = gidChar.get(g);
    opt.textContent = `gid ${g}${ch ? `  ${ch}` : ''}`;
    if (g === state.selectedGid) opt.selected = true;
    sel.appendChild(opt);
  }
}
$('glyphSelect').addEventListener('change', (e) => {
  state.selectedGid = Number(e.target.value);
  state.hoverCell = null;
  renderInspector();
});

/* ---------------- 设置绑定 ---------------- */
function syncSettingsFromState() {
  $('textInput').value = state.text;
  $('pxSize').value = state.pxSize;
  $('lineHeight').value = state.lineHeight;
  $('canvasW').value = state.width;
  $('canvasH').value = state.height;
  $('renderMode').value = state.mode;
  $('kernMode').value = state.kernMode;
  $('fgColor').value = toHex(state.fg); $('fgHex').value = toHex(state.fg);
  $('bgColor').value = toHex(state.bg); $('bgHex').value = toHex(state.bg);
  $('kernModeReadout').textContent = { 'gpos-first': 'GPOS 优先', 'kern-only': '仅 kern', none: '禁用字距' }[state.kernMode];
}
function toHex([r, g, b]) { return '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join(''); }
function parseHex(s) {
  let m = /^#?([0-9a-f]{6})$/i.exec(s.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
let mainDebounce = 0;
function scheduleMainRender(delay = 90) {
  clearTimeout(mainDebounce);
  mainDebounce = setTimeout(() => { renderMain(); }, delay);
}
$('textInput').addEventListener('input', (e) => { state.text = e.target.value; scheduleMainRender(160); });
$('pxSize').addEventListener('input', (e) => { state.pxSize = clampInt(e.target.value, 8, 400, 44); scheduleMainRender(); });
$('lineHeight').addEventListener('input', (e) => { state.lineHeight = clampNum(e.target.value, 0.8, 3, 1.25); scheduleMainRender(); });
$('canvasW').addEventListener('input', (e) => { state.width = clampInt(e.target.value, 64, 4096, 1024); resizeMainCanvas(); scheduleMainRender(); });
$('canvasH').addEventListener('input', (e) => { state.height = clampInt(e.target.value, 64, 4096, 512); resizeMainCanvas(); scheduleMainRender(); });
$('renderMode').addEventListener('change', (e) => { state.mode = e.target.value; scheduleMainRender(0); });
$('kernMode').addEventListener('change', (e) => {
  state.kernMode = e.target.value;
  $('kernModeReadout').textContent = { 'gpos-first': 'GPOS 优先', 'kern-only': '仅 kern', none: '禁用字距' }[state.kernMode];
  renderKernTables();
  scheduleMainRender(0);
});
function bindColor(pickerId, hexId, key) {
  const picker = $(pickerId), hex = $(hexId);
  picker.addEventListener('input', () => { state[key] = parseHex(picker.value); hex.value = picker.value; scheduleMainRender(0); });
  hex.addEventListener('change', () => {
    const c = parseHex(hex.value);
    if (c) { state[key] = c; picker.value = toHex(c); scheduleMainRender(0); }
    else hex.value = toHex(state[key]);
  });
}
bindColor('fgColor', 'fgHex', 'fg');
bindColor('bgColor', 'bgHex', 'bg');
function clampInt(v, lo, hi, dft) { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dft; }
function clampNum(v, lo, hi, dft) { const n = parseFloat(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dft; }
function resizeMainCanvas() {
  const c = $('mainCanvas'); c.width = state.width; c.height = state.height;
}

/* ---------------- 主渲染 ---------------- */
function currentKerningModel() {
  const sources = {};
  if (state.kernPatches.size) sources.kern = applyValuePatches(state.doc.tables.get('kern').raw, state.kernPatches);
  if (state.gposPatches.size) sources.GPOS = applyValuePatches(state.doc.tables.get('GPOS').raw, state.gposPatches);
  return createKerningModel(state.doc, sources);
}

async function renderMain() {
  if (!state.doc) return;
  const seq = ++state.renderSeq;
  $('renderLoading').hidden = false;
  try {
    state.km = currentKerningModel();
    resizeMainCanvas();
    // 让 loading 有机会绘制
    await new Promise(r => setTimeout(r, 0));
    const r = renderDocument(state.doc, state.cmap, state.km, {
      text: state.text, pxSize: state.pxSize, width: state.width, height: state.height,
      kernMode: state.kernMode, mode: state.mode, fg: state.fg, bg: state.bg,
      lineHeightFactor: state.lineHeight, compositeEdits: state.composite,
    });
    if (seq !== state.renderSeq) return; // 被更新的请求取代
    state.lastRender = r; state.lastLayout = r.layout;
    const canvas = $('mainCanvas');
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(r.image.data, state.width, state.height), 0, 0);
    $('renderStats').innerHTML =
      `耗时 <b class="${r.timings.total < 1500 ? 'tc-ok' : 'tc-bad'}">${r.timings.total.toFixed(0)} ms</b>` +
      `（排版 ${r.timings.layout.toFixed(1)} / 光栅 ${r.timings.raster.toFixed(0)} / 滤波合成 ${r.timings.filterComposite.toFixed(0)}）` +
      ` · ${r.layout.placements.length} 字 / ${r.layout.lines.length} 行 · ${r.timings.segments} 展平段 · K=${r.K}`;
    const hash = await sha256Hex(coverageBytes(r.cov));
    if (seq !== state.renderSeq) return;
    state.lastHash = hash;
    $('covSha').textContent = `coverage_sha256: ${hash.slice(0, 32)}…`;
    renderReportJson(hash);
    renderTextKernTable();
  } catch (e) {
    showError(e, '渲染失败');
  } finally {
    if (seq === state.renderSeq) $('renderLoading').hidden = true;
  }
}

function refreshAfterEdit() {
  renderKernTables();
  renderTextKernTable();
  renderMain();
  renderInspector();
}

/* ---------------- 轮廓检查器 ---------------- */
function renderInspector() {
  if (!state.doc) return;
  const gid = state.selectedGid;
  const base = $('inspectBase'), over = $('inspectOverlay');
  base.width = INSPECT_PX; base.height = INSPECT_PX;
  over.width = INSPECT_PX; over.height = INSPECT_PX;
  let r;
  try {
    r = renderGlyphInspector(state.doc, gid, state.composite, {
      width: INSPECT_PX, height: INSPECT_PX, K: 1, mode: 'gray', padding: 34, flatTol: 0.0008,
      fg: [26, 32, 48], bg: [247, 249, 252],
    });
  } catch (e) { showError(e, `gid=${gid} 轮廓展开失败`); return; }
  state.inspector = r;
  const bctx = base.getContext('2d');
  bctx.putImageData(new ImageData(r.image.data, INSPECT_PX, INSPECT_PX), 0, 0);
  drawInspectorOverlay();
  const exp = r.exp;
  $('glyphInfo').textContent = exp.empty ? `gid ${gid} · 空轮廓`
    : exp.kind === 'composite' ? `gid ${gid} · 复合 · ${exp.placed.length} 组件 · ${exp.contours.length} 轮廓`
    : `gid ${gid} · 简单字形 · ${exp.contours.length} 轮廓 · ${exp.alignPoints.length} 展开点`;
  renderComponentEditor(gid, exp);
  renderGlyphPoints(exp);
  $('hoverCov').textContent = '移动鼠标查看像素覆盖率';
}

function drawInspectorOverlay() {
  const over = $('inspectOverlay');
  const ctx = over.getContext('2d');
  ctx.clearRect(0, 0, INSPECT_PX, INSPECT_PX);
  const r = state.inspector;
  if (!r || !r.transform) return;
  const { q, ox, oy } = r.transform;
  const X = (x) => ox + x * q;
  const Y = (y) => oy - y * q;
  // 轮廓路径
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(0, 170, 220, .95)';
  ctx.lineWidth = 1.4;
  for (const contour of r.exp.contours) {
    ctx.beginPath();
    for (const s of contour) {
      ctx.moveTo(X(s.a[0]), Y(s.a[1]));
      if (s.c) ctx.quadraticCurveTo(X(s.c[0]), Y(s.c[1]), X(s.b[0]), Y(s.b[1]));
      else ctx.lineTo(X(s.b[0]), Y(s.b[1]));
    }
    ctx.stroke();
  }
  // 点
  for (const contour of r.exp.contours) {
    for (const s of contour) {
      drawDot(ctx, X(s.a[0]), Y(s.a[1]), 2.4, '#22d3ee');
      drawDot(ctx, X(s.b[0]), Y(s.b[1]), 2.4, '#22d3ee');
      if (s.c) drawDot(ctx, X(s.c[0]), Y(s.c[1]), 2.8, '#ffb454');
    }
  }
  // 悬停单元
  if (state.hoverCell) {
    const [i, j, c] = state.hoverCell;
    ctx.strokeStyle = 'rgba(248, 113, 113, .95)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(i + 0.5, j + 0.5, 1, 1);
    ctx.fillStyle = 'rgba(248,113,113,.12)';
    ctx.fillRect(i, j, 1, 1);
  }
}
function drawDot(ctx, x, y, rad, color) {
  ctx.beginPath(); ctx.arc(x, y, rad, 0, Math.PI * 2);
  ctx.fillStyle = color; ctx.fill();
  ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(10,16,28,.8)'; ctx.stroke();
}
$('inspectOverlay').addEventListener('mousemove', (e) => {
  const r = state.inspector; if (!r) return;
  const rect = e.target.getBoundingClientRect();
  const x = (e.clientX - rect.left) * INSPECT_PX / rect.width;
  const y = (e.clientY - rect.top) * INSPECT_PX / rect.height;
  const i = Math.floor(x), j = Math.floor(y);
  if (i < 0 || j < 0 || i >= INSPECT_PX || j >= INSPECT_PX) { state.hoverCell = null; drawInspectorOverlay(); return; }
  const c = r.cov[j * INSPECT_PX + i];
  state.hoverCell = [i, j, c];
  $('hoverCov').textContent = `像素 (${i}, ${j})  解析覆盖率 c = ${c.toFixed(5)}（误差预算 1/512 ≈ 0.001953）`;
  drawInspectorOverlay();
});
$('inspectOverlay').addEventListener('mouseleave', () => { state.hoverCell = null; drawInspectorOverlay(); });

function renderComponentEditor(gid, exp) {
  const box = $('componentEditor');
  if (exp.kind !== 'composite') {
    box.innerHTML = `<h3>组件变换</h3><div class="muted">gid ${gid} 是简单字形，无可编辑复合组件。轮廓点与曲线见下。</div>`;
    return;
  }
  let html = `<h3>复合组件变换（gid ${gid}，编辑即时生效，可撤销）</h3>`;
  exp.placed.forEach((p, ci) => {
    const key = `${gid}:${ci}`;
    const edit = state.composite[key] || {};
    const isMirror = p.det < 0;
    html += `<div class="comp-item" data-key="${key}">
      <div class="comp-head">
        <span class="comp-title">组件 #${ci} → gid ${p.gid}${gidChar.get(p.gid) ? ` 「${escapeHtml(gidChar.get(p.gid))}」` : ''}</span>
        <span>${isMirror ? '<span class="badge mirror">det&lt;0 镜像已反向</span>' : '<span class="badge">正手性</span>'}
              ${p.edit ? '<span class="badge edit">已编辑</span>' : ''}</span>
      </div>
      <div class="comp-flags">${describeFlags(p.flags)} · det=${p.det.toFixed(4)} · 实际平移 (${p.tx.toFixed(2)}, ${p.ty.toFixed(2)})${p.align ? ` · 点对齐 arg1=${p.align.arg1}/arg2=${p.align.arg2}` : ''}</div>
      ${p.xy ? `
      <div class="comp-grid two">
        <label>dx (fu)<input data-field="dx" type="number" step="1" value="${fmtNum(edit.dx ?? p.dx)}"></label>
        <label>dy (fu)<input data-field="dy" type="number" step="1" value="${fmtNum(edit.dy ?? p.dy)}"></label>
      </div>
      <label class="field" style="margin:6px 0 0;display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-dim)">
        <input type="checkbox" data-field="scaledOffset" ${p.scaledOffset ? 'checked' : ''} style="width:auto"> SCALED_COMPONENT_OFFSET（位移随 M 缩放；否则不缩放）
      </label>` : `
      <div class="comp-grid two">
        <label>parentPts 索引 arg1<input data-field="arg1" type="number" step="1" min="0" value="${edit.arg1 ?? p.align.arg1}"></label>
        <label>childPts 索引 arg2<input data-field="arg2" type="number" step="1" min="0" value="${edit.arg2 ?? p.align.arg2}"></label>
      </div>`}
      <div class="comp-grid four" style="margin-top:6px">
        <label>M a (xx)<input data-field="m0" type="number" step="0.00006103515625" value="${fmtNum(edit.m ? edit.m[0] : p.M[0], 6)}"></label>
        <label>M b (xy)<input data-field="m1" type="number" step="0.00006103515625" value="${fmtNum(edit.m ? edit.m[1] : p.M[1], 6)}"></label>
        <label>M c (yx)<input data-field="m2" type="number" step="0.00006103515625" value="${fmtNum(edit.m ? edit.m[2] : p.M[2], 6)}"></label>
        <label>M d (yy)<input data-field="m3" type="number" step="0.00006103515625" value="${fmtNum(edit.m ? edit.m[3] : p.M[3], 6)}"></label>
      </div>
      <div class="comp-actions" style="margin-top:8px">
        <button class="mini-btn" data-action="reset">复位该组件</button>
      </div>
    </div>`;
  });
  box.innerHTML = html;

  box.querySelectorAll('.comp-item').forEach(item => {
    const key = item.dataset.key;
    item.querySelectorAll('input[data-field]').forEach(inp => {
      const field = inp.dataset.field;
      const apply = () => {
        const patch = state.composite[key] || (state.composite[key] = {});
        if (field === 'scaledOffset') patch.scaledOffset = inp.checked;
        else if (field.startsWith('m')) {
          const idx = Number(field[1]);
          const m = patch.m ? patch.m.slice() : expandGlyph(state.doc, Number(key.split(':')[0]), {}).placed[Number(key.split(':')[1])].M.slice();
          m[idx] = clampNum(inp.value, -4, 4, m[idx]);
          patch.m = m;
        } else {
          patch[field] = field === 'scaledOffset' ? inp.checked : clampInt(inp.value, -100000, 100000, Number(inp.value) || 0);
        }
        scheduleInspectorRefresh();
      };
      inp.addEventListener('input', apply);
      inp.addEventListener('change', () => { apply(); pushHistory(); refreshAfterEdit(); });
    });
    item.querySelector('[data-action="reset"]').addEventListener('click', () => {
      delete state.composite[key];
      pushHistory();
      refreshAfterEdit();
    });
  });
}
let inspectTimer = 0;
function scheduleInspectorRefresh() {
  clearTimeout(inspectTimer);
  inspectTimer = setTimeout(() => renderInspector(), 120);
}

function renderGlyphPoints(exp) {
  const box = $('glyphPoints');
  if (exp.kind !== 'simple' || !exp.simple) { box.innerHTML = '<h3>点列</h3><div class="muted">复合字形的展开点用于点对齐索引（见组件编辑器）。</div>'; return; }
  const pts = exp.simple.points || [];
  let rows = pts.map((p, i) => `<tr><td>${i}</td><td>${p.x}</td><td>${p.y}</td><td>${p.on ? 'on' : 'off'}</td><td>0x${p.flag.toString(16).padStart(2, '0')}</td></tr>`).join('');
  box.innerHTML = `<h3>存储点（${pts.length}，增量坐标已还原）</h3>
    <div class="table-scroll point-table"><table class="data-table"><thead><tr><th>#</th><th>x</th><th>y</th><th>类型</th><th>flag</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
function describeFlags(flags) {
  const names = [];
  const bits = [
    [0x0001, 'ARG_WORDS'], [0x0002, 'XY_VALUES'], [0x0008, 'SCALE'], [0x0020, 'MORE'],
    [0x0040, 'XY_SCALE'], [0x0080, '2x2'], [0x0100, 'INSTR'], [0x0200, 'USE_MY_METRICS'],
    [0x0400, 'OVERLAP'], [0x0800, 'SCALED_OFFSET'], [0x1000, 'UNSCALED_OFFSET'],
  ];
  for (const [b, n] of bits) if (flags & b) names.push(n);
  return `flags=0x${flags.toString(16).padStart(4, '0')} [${names.join('|')}]`;
}
function fmtNum(v, digits = 2) { return Number(v).toFixed(digits).replace(/\.?0+$/, ''); }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/* ---------------- 字距表 ---------------- */
function renderKernTables() {
  if (!state.km) return;
  // kern 全表
  $('kernCount').textContent = state.km.kernEntries.length;
  const kt = $('kernTable');
  kt.innerHTML = `<thead><tr><th>left gid</th><th>right gid</th><th>字符</th><th>xAdvance (fu)</th><th>补丁偏移</th></tr></thead><tbody>` +
    state.km.kernEntries.map(e => `<tr>
      <td>${e.left}</td><td>${e.right}</td>
      <td class="char-cell">${escapeHtml((gidChar.get(e.left) || '·') + (gidChar.get(e.right) || '·'))}</td>
      <td><input class="kern-edit" data-table="kern" data-offset="${e.valueOffset}" type="number" step="1" value="${e.value}"></td>
      <td class="muted">kern+${e.valueOffset}</td></tr>`).join('') + `</tbody>`;
  // GPOS 全表
  $('gposCount').textContent = state.km.gposEntries.length;
  const gt = $('gposTable');
  gt.innerHTML = `<thead><tr><th>来源</th><th>定位</th><th>键 / 类别对</th><th>xAdvance (fu)</th><th>补丁偏移</th></tr></thead><tbody>` +
    state.km.gposEntries.map(e => {
      const loc = e.kind === 'gpos-f1'
        ? `Lookup ${e.lookup} / Sub ${e.subtable} / PairSet ${e.pairSet}`
        : `Lookup ${e.lookup} / Sub ${e.subtable}`;
      const key = e.kind === 'gpos-f1' ? `(${e.firstGid}, ${e.secondGid})` : `class(${e.class1},${e.class2})`;
      return `<tr>
        <td><span class="src-tag ${e.kind}">${e.kind === 'gpos-f1' ? 'GPOS Fmt1' : 'GPOS Fmt2'}</span></td>
        <td class="muted">${loc}</td>
        <td>${key}</td>
        <td><input class="kern-edit" data-table="GPOS" data-offset="${e.valueOffset}" type="number" step="1" value="${e.value}"></td>
        <td class="muted">GPOS+${e.valueOffset}</td></tr>`;
    }).join('') + `</tbody>`;
  bindKernEditInputs(kt); bindKernEditInputs(gt);
  renderTextKernTable();
}

function bindKernEditInputs(tableEl) {
  tableEl.querySelectorAll('input.kern-edit').forEach(inp => {
    const apply = () => {
      const val = clampInt(inp.value, -32768, 32767, 0);
      const map = inp.dataset.table === 'kern' ? state.kernPatches : state.gposPatches;
      map.set(Number(inp.dataset.offset), val);
      scheduleMainRender(60);
    };
    inp.addEventListener('input', apply);
    inp.addEventListener('change', () => { apply(); pushHistory(); refreshAfterEdit(); });
  });
}

function renderTextKernTable() {
  const tbl = $('textKernTable');
  if (!state.km || !state.lastLayout) { tbl.innerHTML = ''; return; }
  const items = state.lastLayout.placements;
  const rows = [];
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1], b = items[i];
    const res = state.km.resolve(a.gid, b.gid, state.kernMode);
    rows.push({ a, b, res });
  }
  // 去重（按 gid 对 + 模式值），保留首次出现
  const seen = new Set();
  const uniq = [];
  for (const r of rows) {
    const k = `${r.a.gid}-${r.b.gid}`;
    if (seen.has(k)) continue; seen.add(k); uniq.push(r);
  }
  tbl.innerHTML = `<thead><tr><th>字符对</th><th>gid 对</th><th>生效 xAdvance (fu)</th><th>来源</th><th>编辑来源值</th></tr></thead><tbody>` +
    uniq.map(({ a, b, res }) => {
      const srcLabel = res.source === 'gpos-f1' ? '<span class="src-tag src-gpos-f1">GPOS Format1</span>'
        : res.source === 'gpos-f2' ? '<span class="src-tag src-gpos-f2">GPOS Format2</span>'
        : res.source === 'kern' ? '<span class="src-tag src-kern">kern Format0</span>'
        : '<span class="src-tag src-none">无命中</span>';
      const detail = res.detail;
      const edit = detail && detail.valueOffset != null
        ? `<input class="kern-edit" data-table="${detail.table}" data-offset="${detail.valueOffset}" type="number" step="1" value="${detail.value}">`
        : '<span class="muted">—</span>';
      return `<tr>
        <td class="char-cell">${escapeHtml(a.char)}${escapeHtml(b.char)}</td>
        <td>${a.gid}→${b.gid}</td>
        <td class="${res.value === 0 ? 'val-zero' : ''}">${res.value}</td>
        <td>${srcLabel}</td><td>${edit}</td></tr>`;
    }).join('') + `</tbody>`;
  bindKernEditInputs(tbl);
}

/* ---------------- 标签页 ---------------- */
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));
function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tabpane').forEach(p => p.classList.toggle('active', p.dataset.pane === name));
  if (name === 'inspect') renderInspector();
}

/* ---------------- JSON 报告 ---------------- */
function buildReport(hash) {
  const L = state.lastLayout;
  return {
    font_info: {
      fileName: state.fileName,
      font_name: readNameSafe(state.doc),
      unitsPerEm: state.doc.unitsPerEm,
      numGlyphs: state.doc.numGlyphs,
      indexToLocFormat: state.doc.indexToLocFormat,
      checksum_valid: state.doc.validation.checksumValid,
    },
    layout: (L?.placements || []).map(p => ({
      codepoint: p.codepoint,
      gid: p.gid,
      x_px: round4(p.x_px),
      y_px: round4(p.y_px),
      advance_px: round4(p.advance_px),
      kern_fu: p.kern_fu,
    })),
    raster: {
      width: state.width, height: state.height, mode: state.mode,
      kern_priority: state.kernMode,
      px_size: state.pxSize,
      coverage_sha256: hash || state.lastHash || null,
    },
  };
}
function round4(v) { return Math.round(v * 1e4) / 1e4; }
function renderReportJson(hash) {
  $('reportJson').textContent = JSON.stringify(buildReport(hash), null, 2);
}
$('btnCopyJson').addEventListener('click', async () => {
  const text = $('reportJson').textContent;
  try { await navigator.clipboard.writeText(text); flashButton($('btnCopyJson'), '已复制 ✓'); }
  catch { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); flashButton($('btnCopyJson'), '已复制 ✓'); }
});
$('btnDownloadJson').addEventListener('click', () => {
  downloadBlob(new Blob([$('reportJson').textContent], { type: 'application/json' }), 'truetype-raster-report.json');
});
function flashButton(btn, msg) { const old = btn.textContent; btn.textContent = msg; setTimeout(() => { btn.textContent = old; }, 1400); }

/* ---------------- 导出 / 回导校验 ---------------- */
function currentEdits() {
  return { composite: state.composite, kern: state.kernPatches, GPOS: state.gposPatches };
}
$('btnExportTtf').addEventListener('click', () => {
  if (!state.doc) return;
  try {
    const ex = exportTTF(state.doc, currentEdits());
    const name = (state.fileName || 'font.ttf').replace(/\.ttf$/i, '') + '.edited.ttf';
    downloadBlob(new Blob([ex.bytes], { type: 'font/ttf' }), name);
    flashButton($('btnExportTtf'), `已导出 ${ex.bytes.length} 字节 ✓`);
  } catch (e) { showError(e, '导出失败'); }
});
$('btnReimport').addEventListener('click', async () => {
  if (!state.doc) return;
  const out = $('reimportResult');
  out.className = 'reimport-result'; out.textContent = '正在导出并回导校验…';
  try {
    // 确保当前编辑渲染已完成并拿到哈希
    await renderMain();
    const ex = exportTTF(state.doc, currentEdits());
    const name = (state.fileName || 'font.ttf').replace(/\.ttf$/i, '') + '.edited.ttf';
    downloadBlob(new Blob([ex.bytes], { type: 'font/ttf' }), name);
    const doc2 = parseSFNT(ex.bytes, { fileName: name });
    if (!doc2.validation.checksumValid) throw new Error('导出文件校验和无效');
    const cmap2 = createCmap(doc2);
    const km2 = createKerningModel(doc2);
    const r2 = renderDocument(doc2, cmap2, km2, {
      text: state.text, pxSize: state.pxSize, width: state.width, height: state.height,
      kernMode: state.kernMode, mode: state.mode, fg: state.fg, bg: state.bg,
      lineHeightFactor: state.lineHeight, compositeEdits: {}, // 编辑已烘焙进 glyf/kern/GPOS
    });
    const hash2 = await sha256Hex(coverageBytes(r2.cov));
    const ok = hash2 === state.lastHash;
    out.className = 'reimport-result ' + (ok ? 'ok' : 'bad');
    out.textContent = ok
      ? `✓ 回导一致：表校验和合规，重渲染 coverage_sha256 与编辑态完全相同（${hash2.slice(0, 16)}…），已下载 ${name}`
      : `✗ 回导覆盖哈希不一致（原 ${state.lastHash?.slice(0, 12)} / 回导 ${hash2.slice(0, 12)}）`;
    if (!ok) console.warn('reimport hash mismatch', state.lastHash, hash2);
  } catch (e) {
    out.className = 'reimport-result bad'; out.textContent = '✗ ' + (e.message || e);
    showError(e, '回导校验失败');
  }
});
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ---------------- 性能基准 ---------------- */
$('btnBench').addEventListener('click', () => {
  if (!state.doc) return;
  const res = $('benchResult');
  res.textContent = '基准运行中…';
  setTimeout(() => {
    try {
      const text = benchmarkText(512);
      const km = currentKerningModel();
      const t0 = performance.now();
      const r = renderDocument(state.doc, state.cmap, km, {
        text, pxSize: 36, width: 1024, height: 512, kernMode: state.kernMode,
        mode: 'rgb', fg: state.fg, bg: state.bg, lineHeightFactor: 1.2, compositeEdits: state.composite,
      });
      const ms = performance.now() - t0;
      const pass = ms < 1500;
      res.innerHTML = `<span class="${pass ? 'bench-pass' : 'bench-fail'}">${pass ? '✓' : '✗'} 512 字 1024×512 RGB：${ms.toFixed(0)} ms</span>
        <span class="muted">（预算 1500 ms；光栅 ${r.timings.raster.toFixed(0)} ms，${r.timings.segments} 段）</span>`;
    } catch (e) { res.innerHTML = `<span class="bench-fail">基准失败：${escapeHtml(e.message)}</span>`; showError(e, '基准失败'); }
  }, 30);
});

/* ---------------- 样例 / 上传 / 拖放 ---------------- */
$('btnLoadCompact').addEventListener('click', () => loadFontBytes(base64ToBytes(SAMPLE_FONTS[0].base64), SAMPLE_FONTS[0].fileName));
$('btnLoadBench').addEventListener('click', () => loadFontBytes(base64ToBytes(SAMPLE_FONTS[1].base64), SAMPLE_FONTS[1].fileName));
$('btnUpload').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (file.size > 16 * 1024 * 1024) { showError(new Error(`文件 ${(file.size / 1048576).toFixed(2)} MiB 超过 16 MiB 上限`), '文件过大'); return; }
  const buf = await file.arrayBuffer();
  await loadFontBytes(new Uint8Array(buf), file.name);
  e.target.value = '';
});
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('dropOverlay').hidden = false; });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('dropOverlay').hidden = true; });
window.addEventListener('drop', async (e) => {
  e.preventDefault(); dragDepth = 0; $('dropOverlay').hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (file.size > 16 * 1024 * 1024) { showError(new Error(`文件 ${(file.size / 1048576).toFixed(2)} MiB 超过 16 MiB 上限`), '文件过大'); return; }
  await loadFontBytes(new Uint8Array(await file.arrayBuffer()), file.name);
});

/* ---------------- 快捷键 ---------------- */
window.addEventListener('keydown', (e) => {
  const tag = (document.activeElement?.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) {
    e.preventDefault(); e.shiftKey ? redo() : undo();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !typing) {
    e.preventDefault(); redo();
  }
});
$('btnUndo').addEventListener('click', undo);
$('btnRedo').addEventListener('click', redo);

/* ---------------- 启动：自动载入 compact_short 样例 ---------------- */
syncSettingsFromState();
resizeMainCanvas();
loadFontBytes(base64ToBytes(SAMPLE_FONTS[0].base64), SAMPLE_FONTS[0].fileName);
