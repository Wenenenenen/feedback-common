// 页面主控：文件载入、编辑、求解调度、时间线、试听、MIDI 导出
import { validateScore, parseScoreText } from './validate.mjs';
import { solve } from './solver.mjs';
import { buildMidi } from './midi.mjs';
import { BendPlayer } from './player.mjs';

const SAMPLE = {
  notes: [
    { start: 0, end: 240, key: 60, velocity: 90, score: 4, required: true, channels: [1, 2], bend: [[0, 8300], [120, 8500]] },
    { start: 120, end: 240, key: 64, velocity: 82, score: 3, required: false, channels: [1, 2, 3], bend: [[120, 8000]] },
    { start: 240, end: 480, key: 67, velocity: 85, score: 5, required: true, channels: [2], bend: [[240, 8100], [360, 8192]] },
  ],
};

const $ = (id) => document.getElementById(id);
const PAGE_SIZE = 100;

const state = {
  notes: null,            // 可编辑工作副本（含 firstCode/lastCode）
  viewNotes: null,        // 当前结果视图对应的音符快照
  result: null,           // 最近一次成功求解结果
  lastGood: null,         // 上次可用结果（取消/坏文件/无解时保留）
  lastGoodNotes: null,    // 与 lastGood 对应的音符快照
  solving: false,
  cancelToken: null,
  dirty: false,
  page: 0,
  filter: '',
  player: new BendPlayer(),
};

// ---------- 主题 ----------
function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('bcs-theme'); } catch { /* ignore */ }
  if (saved) document.documentElement.setAttribute('data-theme', saved);
  $('theme-btn').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('bcs-theme', next); } catch { /* ignore */ }
    if (state.notes) drawTimeline();
  });
}

// ---------- 载入 ----------
function decorate(notes) {
  return notes.map((nt) => ({
    ...nt,
    firstCode: nt.bend[0][1],
    lastCode: nt.bend[nt.bend.length - 1][1],
  }));
}

function loadObject(obj, sourceName) {
  const v = validateScore(obj);
  if (!v.ok) {
    showErrors(v.errors, sourceName);
    setStatus('坏文件', 'bad');
    return false;
  }
  hideErrors();
  state.notes = decorate(v.notes);
  state.viewNotes = null;
  state.result = null;
  state.dirty = false;
  state.page = 0;
  state.filter = '';
  $('filter-input').value = '';
  setStatus(`已载入 ${state.notes.length} 音`, 'good');
  $('solve-btn').disabled = false;
  $('solve-btn').textContent = '求解';
  renderAll();
  return true;
}

function showErrors(errors, sourceName) {
  const box = $('errors-card');
  const ul = $('error-list');
  box.hidden = false;
  ul.innerHTML = '';
  const summary = document.createElement('li');
  summary.textContent = `${sourceName}：${errors.length} 处问题，未覆盖上次可用结果`;
  summary.style.color = 'var(--ink-2)';
  ul.appendChild(summary);
  for (const e of errors.slice(0, 200)) {
    const li = document.createElement('li');
    const where = e.noteIndex === null ? '文件级' : `音符 #${e.noteIndex}`;
    li.innerHTML = `${where} · <span class="field">${e.field}</span> · ${e.message}`;
    ul.appendChild(li);
  }
}
function hideErrors() { $('errors-card').hidden = true; }

function setStatus(text, kind) {
  const p = $('status-pill');
  p.textContent = text;
  p.className = 'pill' + (kind ? ` ${kind}` : '');
}

// ---------- 求解 ----------
async function runSolve() {
  if (!state.notes || state.solving) return;
  // 编辑后先校验
  const plain = state.notes.map(({ firstCode, lastCode, ...rest }) => rest);
  const v = validateScore({ notes: plain });
  if (!v.ok) {
    showErrors(v.errors, '当前编辑');
    setStatus('编辑含无效字段', 'bad');
    return;
  }
  hideErrors();
  state.solving = true;
  state.cancelToken = { cancelled: false };
  $('solve-btn').disabled = true;
  $('cancel-btn').hidden = false;
  setStatus('求解中…', 'warn');
  const t0 = performance.now();
  try {
    const res = await solve(state.notes, state.cancelToken);
    const ms = performance.now() - t0;
    if (!res.ok) {
      // 无解：保留上次可用结果，仅标出刻度
      showInfeasible(res);
      setStatus('必留音无解', 'bad');
      $('t-time').textContent = `${Math.round(ms)} ms`;
      return;
    }
    $('infeasible-box').hidden = true;
    state.result = res;
    state.lastGood = res;
    state.lastGoodNotes = state.notes.map((nt) => ({ ...nt }));
    state.dirty = false;
    $('dirty-label').hidden = true;
    $('solve-btn').textContent = '重新求解';
    setStatus(`求解完成 · ${Math.round(ms)} ms`, 'good');
    $('t-time').textContent = `${Math.round(ms)} ms`;
    $('export-btn').disabled = false;
    applyResult();
  } catch (e) {
    if (e.message === '__CANCELLED__') {
      setStatus('已取消 · 保留上次结果', 'warn');
      // 工作副本（含用户编辑）保留在表中；结果区按旧解对应的快照渲染，避免索引错位
      if (state.lastGood) {
        state.result = state.lastGood;
        applyResult(state.lastGoodNotes);
      }
    } else {
      setStatus('求解异常', 'bad');
      console.error(e);
    }
  } finally {
    state.solving = false;
    state.cancelToken = null;
    $('solve-btn').disabled = false;
    $('cancel-btn').hidden = true;
  }
}

function showInfeasible(res) {
  const box = $('infeasible-box');
  box.hidden = false;
  box.innerHTML = `必留音首次排不进去：刻度 <b class="mono">${res.infeasibleTick}</b>（音符 #${res.infeasibleNoteIndex}）。仅看起点截至该刻度的必留音已不存在任何合法分配。上次可用结果仍保留。`;
}

function applyResult(viewNotes = state.notes) {
  const r = state.result;
  state.viewNotes = viewNotes; // 结果视图（时间线/试听/徽标/导出）基于的快照
  const kept = r.assignments.filter((a) => a !== 4).length;
  $('t-count').textContent = viewNotes.length;
  $('t-count-sub').textContent = `上限 6000 · 重叠 ≤ 6`;
  $('t-kept').textContent = `${kept} / ${viewNotes.length - kept}`;
  $('t-kept-sub').textContent = '保留 / 丢弃';
  $('t-score').textContent = r.totalScore.toLocaleString('en-US');
  $('t-cost').textContent = r.totalCost.toLocaleString('en-US');
  $('timeline-card').hidden = false;
  $('player-card').hidden = false;
  $('table-card').hidden = false;
  state.player.setScore(viewNotes, r.assignments);
  $('play-btn').disabled = false;
  $('pause-btn').disabled = false;
  $('stop-btn').disabled = false;
  const maxTick = viewNotes.reduce((m, nt) => Math.max(m, nt.end), 0);
  const slider = $('seek-slider');
  slider.max = maxTick;
  slider.value = 0;
  renderTable();
  drawTimeline();
  updatePlayerUI(0, state.player.activeInfo(0));
}

// ---------- 汇总（无结果时的占位） ----------
function renderAll() {
  $('t-count').textContent = state.notes.length;
  $('t-count-sub').textContent = '待求解';
  $('t-kept').textContent = '–'; $('t-kept-sub').textContent = '';
  $('t-score').textContent = '–';
  $('t-cost').textContent = '–';
  $('t-time').textContent = '–';
  $('timeline-card').hidden = true;
  $('player-card').hidden = true;
  $('table-card').hidden = false;
  $('export-btn').disabled = true;
  $('infeasible-box').hidden = true;
  renderTable();
}

// ---------- 音符表 ----------
function filteredIndices() {
  const f = state.filter.trim().toLowerCase();
  const idx = [];
  for (let i = 0; i < state.notes.length; i++) {
    if (!f) { idx.push(i); continue; }
    if (f.startsWith('#')) { if (String(i) === f.slice(1)) idx.push(i); continue; }
    if (String(state.notes[i].key) === f) idx.push(i);
  }
  return idx;
}

function renderTable() {
  const tbody = $('notes-tbody');
  tbody.innerHTML = '';
  const idx = filteredIndices();
  const pages = Math.max(1, Math.ceil(idx.length / PAGE_SIZE));
  state.page = Math.min(state.page, pages - 1);
  const slice = idx.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
  $('page-info').textContent = `${state.page + 1} / ${pages}（${idx.length} 音）`;

  for (const i of slice) {
    const nt = state.notes[i];
    const tr = document.createElement('tr');
    const assign = state.result ? state.result.assignments[i] : null;
    const bendTxt = nt.bend.map(([t, c]) => `${t}:${c}`).join(' ');
    tr.innerHTML = `
      <td class="mono">${i}</td>
      <td class="mono">${nt.start}</td>
      <td class="mono">${nt.end}</td>
      <td class="mono">${nt.key}</td>
      <td class="mono">${nt.velocity}</td>
      <td><input type="number" min="0" max="10000" value="${nt.score}" data-edit="score" data-i="${i}" aria-label="分数"></td>
      <td><input type="checkbox" ${nt.required ? 'checked' : ''} data-edit="required" data-i="${i}" aria-label="必留"></td>
      <td class="wrap-cell">${[1, 2, 3].map((c) => `
        <label class="chk"><input type="checkbox" ${nt.channels.includes(c) ? 'checked' : ''}
          data-edit="ch" data-i="${i}" data-c="${c}">${c}</label>`).join('')}</td>
      <td class="mono muted wrap-cell" style="max-width:220px" title="${bendTxt}">${nt.bend.length} 点</td>
      <td>${assign === null ? '<span class="muted">–</span>' : `<span class="badge-ch badge-${assign}">${assign === 4 ? '丢' : '通' + assign}</span>`}</td>`;
    tbody.appendChild(tr);
  }
}

function onTableEdit(e) {
  const el = e.target;
  const edit = el.dataset.edit;
  if (!edit) return;
  const i = Number(el.dataset.i);
  const nt = state.notes[i];
  if (edit === 'score') {
    const val = Number(el.value);
    if (Number.isInteger(val) && val >= 0 && val <= 10000) nt.score = val;
    else { el.value = nt.score; return; }
  } else if (edit === 'required') {
    nt.required = el.checked;
  } else if (edit === 'ch') {
    const c = Number(el.dataset.c);
    if (el.checked) {
      if (!nt.channels.includes(c)) nt.channels.push(c);
      nt.channels.sort((a, b) => a - b);
    } else {
      if (nt.channels.length === 1) { el.checked = true; return; } // 不允许空
      nt.channels = nt.channels.filter((x) => x !== c);
    }
  }
  markDirty();
}

function markDirty() {
  state.dirty = true;
  $('dirty-label').hidden = false;
  $('solve-btn').textContent = '重新求解';
  setStatus('有未求解的修改', 'warn');
}

// ---------- 时间线 ----------
function drawTimeline() {
  if (!state.result) return;
  const canvas = $('timeline-canvas');
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 800;
  const cssH = 220;
  canvas.width = cssW * dpr;
  canvas.height = cssH * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const styles = getComputedStyle(document.documentElement);
  const colors = ['--ch1', '--ch2', '--ch3'].map((t) => styles.getPropertyValue(t).trim());
  const dropColor = styles.getPropertyValue('--drop').trim();
  const lineColor = styles.getPropertyValue('--line').trim();
  const ink2 = styles.getPropertyValue('--ink-2').trim();

  const padL = 64, padR = 16, padT = 16, padB = 28;
  const plotW = cssW - padL - padR;
  const maxTick = state.viewNotes.reduce((m, nt) => Math.max(m, nt.end), 0);
  const x = (t) => padL + (t / maxTick) * plotW;
  const laneH = (cssH - padT - padB) / 4;

  ctx.clearRect(0, 0, cssW, cssH);
  ctx.font = '11px ui-monospace, monospace';
  ctx.fillStyle = ink2;
  for (let lane = 0; lane < 4; lane++) {
    const y = padT + lane * laneH;
    ctx.strokeStyle = lineColor;
    ctx.beginPath(); ctx.moveTo(padL, y + laneH - 6); ctx.lineTo(cssW - padR, y + laneH - 6); ctx.stroke();
    ctx.fillText(lane < 3 ? `通道 ${lane + 1}` : '丢弃', 8, y + laneH / 2 + 4);
  }
  // 刻度
  const gridN = 8;
  for (let g = 0; g <= gridN; g++) {
    const t = (maxTick / gridN) * g;
    const gx = x(t);
    ctx.strokeStyle = lineColor;
    ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, cssH - padB); ctx.stroke();
    ctx.fillStyle = ink2;
    ctx.fillText(String(Math.round(t)), gx - 14, cssH - 10);
  }

  state.viewNotes.forEach((nt, i) => {
    const a = state.result.assignments[i];
    const lane = a === 4 ? 3 : a - 1;
    const y = padT + lane * laneH + 8;
    const h = laneH - 16;
    ctx.fillStyle = a === 4 ? dropColor : colors[a - 1];
    ctx.globalAlpha = a === 4 ? 0.45 : 0.9;
    ctx.fillRect(x(nt.start), y, Math.max(2, x(nt.end) - x(nt.start)), h);
    ctx.globalAlpha = 1;
  });

  // 播放头
  const playTick = Number($('seek-slider').value);
  const px = x(playTick);
  ctx.strokeStyle = styles.getPropertyValue('--accent').trim();
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(px, padT); ctx.lineTo(px, cssH - padB); ctx.stroke();
  ctx.lineWidth = 1;
}

// ---------- 试听 UI ----------
function updatePlayerUI(tick, info) {
  $('tick-label').textContent = `tick ${tick}`;
  const slider = $('seek-slider');
  if (Number(slider.value) !== tick) slider.value = tick;
  info.bendByCh.forEach((code, idx) => {
    const pct = (code / 16383) * 100;
    $('meter-' + (idx + 1)).style.width = pct + '%';
    $('code-' + (idx + 1)).textContent = code;
  });
  const names = info.active.map((a) => `#${a.id}(通${a.ch},key${a.key},码${a.code})`);
  $('active-notes').textContent = names.length ? `在响：${names.join('  ')}` : '该刻无在响音';
  drawTimeline();
}

function initPlayer() {
  state.player.onTick = (tick, info) => updatePlayerUI(tick, info);
  $('play-btn').addEventListener('click', () => state.player.play());
  $('pause-btn').addEventListener('click', () => state.player.pause());
  $('stop-btn').addEventListener('click', () => state.player.stop());
  $('seek-slider').addEventListener('input', (e) => {
    const t = Number(e.target.value);
    state.player.seek(t);
  });
  $('timeline-canvas').addEventListener('click', (e) => {
    if (!state.result) return;
    const rect = e.target.getBoundingClientRect();
    const padL = 64, padR = 16;
    const frac = (e.clientX - rect.left - padL) / (rect.width - padL - padR);
    const maxTick = Number($('seek-slider').max);
    state.player.seek(Math.max(0, Math.min(maxTick, Math.round(frac * maxTick))));
  });
  window.addEventListener('resize', () => { if (state.result) drawTimeline(); });
}

// ---------- MIDI 导出 ----------
function exportMidi() {
  if (!state.result) return;
  const bytes = buildMidi(state.viewNotes, state.result.assignments);
  const blob = new Blob([bytes], { type: 'audio/midi' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'bend-channel-score.mid';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  // 兜底：沙箱拦截下载时给出 base64 复制
  const b64 = btoa(String.fromCharCode(...bytes));
  const status = document.createElement('div');
  status.className = 'muted';
  status.style.fontSize = '12px';
  status.style.marginTop = '6px';
  status.textContent = `已生成 ${bytes.length} 字节 SMF 0。若浏览器拦截下载，点此复制 base64：`;
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'ghost';
  copyBtn.textContent = '复制 base64';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(b64);
      copyBtn.textContent = '已复制';
    } catch {
      const ta = document.createElement('textarea');
      ta.value = b64;
      document.body.appendChild(ta);
      ta.select();
      copyBtn.textContent = '请手动 Ctrl+C';
    }
  });
  status.appendChild(copyBtn);
  const old = document.getElementById('export-status');
  if (old) old.remove();
  status.id = 'export-status';
  $('export-btn').after(status);
}

// ---------- 事件绑定 ----------
function init() {
  initTheme();
  initPlayer();
  $('file-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    const parsed = parseScoreText(text);
    if (!parsed.ok) {
      showErrors(parsed.errors, file.name);
      setStatus('JSON 语法错误', 'bad');
      return;
    }
    loadObject(parsed.data, file.name);
  });
  $('sample-btn').addEventListener('click', () => loadObject(SAMPLE, '内置样例'));
  $('solve-btn').addEventListener('click', runSolve);
  $('cancel-btn').addEventListener('click', () => { if (state.cancelToken) state.cancelToken.cancelled = true; });
  $('export-btn').addEventListener('click', exportMidi);
  $('notes-tbody').addEventListener('change', onTableEdit);
  $('filter-input').addEventListener('input', (e) => {
    state.filter = e.target.value;
    state.page = 0;
    if (state.notes) renderTable();
  });
  $('page-prev').addEventListener('click', () => { state.page = Math.max(0, state.page - 1); renderTable(); });
  $('page-next').addEventListener('click', () => { state.page++; renderTable(); });

  // 首帧载入样例，工具打开即处于真实工作态
  loadObject(SAMPLE, '内置样例');
}

init();
