// 合奏分段调律台 —— 界面主控（原生 ES 模块，无框架、无优化库）。
import {
  normalizeSpec, solve, solveNaive, freqFor,
  solutionToCsv, slotSummaryToCsv, solutionToJson,
  synthesizePcm, encodeWav16,
} from './tuning-core.js';
import { AuditionPlayer } from './audio.js';
import { SAMPLE_SPEC, BUILTIN_DEMOS } from './demos.js';

const PAGE_SIZE = 100;

const state = {
  raw: null,
  sourceLabel: '',
  norm: null,
  locks: {},
  result: null,        // solve() 返回（ok 或 infeasible）
  naive: null,
  viewSlots: [],      // 表格/图表统一使用的槽视图
  mode: 'tuned',
  filter: 'all',
  page: 0,
  selected: 0,
  playingSlot: -1,
  playFrom: 0,
  chart: { cont: true, naive: true, cost: true },
  player: new AuditionPlayer(),
  playing: false,
};

const $ = (id) => document.getElementById(id);
const els = {};

// ---------- 小工具 ----------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmt(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '–';
  if (Number.isInteger(v)) return String(v);
  return String(Math.round(v * 10 ** digits) / 10 ** digits);
}
function fmtSigned(v) {
  const s = fmt(v);
  return v > 0 && Number(v) === v ? `+${s}` : s;
}
// 长序列只在说明里预览前若干项，避免 2400 项把页面撑成数千行；完整序列在图表/导出中。
function seqPreview(seq, max = 20) {
  if (!Array.isArray(seq) || seq.length === 0) return '[]';
  if (seq.length <= max) return `[${seq.join(', ')}]`;
  return `[${seq.slice(0, max).join(', ')}, …]（共 ${seq.length} 项，完整见时间线虚线 / JSON 导出）`;
}
function hueOf(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}
let toastTimer = null;
function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = `show${isErr ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, 3200);
}
function downloadText(name, text, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function downloadBlob(name, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------- 数据载入 ----------
function loadRaw(raw, label) {
  stopPlaybackUI();
  state.raw = raw;
  state.sourceLabel = label;
  state.locks = {};
  state.page = 0;
  state.selected = 0;
  state.filter = 'all';
  $('tableFilter').value = 'all';
  $('jumpSlot').value = '';
  const norm = normalizeSpec(raw);
  state.norm = norm;
  state.locks = norm.model ? { ...norm.model.specLocks } : {};
  renderValidation(norm);
  if (!norm.ok) {
    state.result = null;
    state.naive = null;
    state.viewSlots = [];
    renderBadges();
    renderResult();
    renderChart();
    renderTable();
    updateExportButtons();
    setTransportEnabled(false);
    toast('数据校验未通过，请查看第 1 面板错误列表', true);
    return;
  }
  runSolve();
  toast(`已载入：${label}（${norm.model.slots.length} 槽 / ${(norm.model.totalMs / 1000).toFixed(2)}s）`);
}

function renderValidation(norm) {
  const errList = $('errList');
  const warnList = $('warnList');
  if (norm.errors.length) {
    errList.hidden = false;
    errList.innerHTML = norm.errors.map((e) => `<li>✗ ${esc(e.message)}</li>`).join('');
  } else {
    errList.hidden = true; errList.innerHTML = '';
  }
  if (norm.warnings.length) {
    warnList.hidden = false;
    warnList.innerHTML = norm.warnings.slice(0, 12).map((w) => `<li>⚠ ${esc(w.message)}</li>`).join('')
      + (norm.warnings.length > 12 ? `<li>⚠ 另有 ${norm.warnings.length - 12} 条警告</li>` : '');
  } else {
    warnList.hidden = true; warnList.innerHTML = '';
  }
}

async function fetchSample() {
  const resp = await fetch('./samples/ensemble-tuning.json', { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return await resp.json();
}

// ---------- 求解 ----------
function runSolve() {
  stopPlaybackUI();
  if (!state.raw) return;
  const norm = normalizeSpec(state.raw, { locks: state.locks });
  state.norm = norm;
  if (!norm.ok) {
    state.result = null; state.naive = null; state.viewSlots = [];
    renderValidation(norm); renderBadges(); renderResult(); renderChart(); renderTable();
    updateExportButtons(); setTransportEnabled(false);
    return;
  }
  renderValidation(norm);
  const res = solve(norm.model);
  state.result = res;
  state.naive = res.ok ? solveNaive(norm.model) : null;
  if (res.ok) {
    state.viewSlots = res.slots;
  } else {
    // 无解：构造只读视图（实际偏移缺失），可达集合来自诊断扫描
    const reach = res.reachableStates || [];
    state.viewSlots = norm.model.slots.map((s, i) => ({
      index: i, startMs: s.startMs, endMs: s.endMs, ms: s.ms,
      candidates: s.candidates.slice(), globalOffset: null,
      locked: state.locks[i] !== undefined && state.locks[i] !== null,
      lockValue: state.locks[i] ?? null,
      cost1: null, jump: null,
      reachable: (reach[i] || []).slice(),
      notes: s.notes.map((n) => ({ ...n, actual: null, continues: false })),
    }));
    // 延续标记（按相邻槽共同编号）
    const idSets = norm.model.slots.map((s) => new Set(s.notes.map((n) => n.id)));
    for (const vs of state.viewSlots) {
      for (const n of vs.notes) {
        n.continues = (vs.index > 0 && idSets[vs.index - 1].has(n.id))
          || (vs.index < norm.model.slots.length - 1 && idSets[vs.index + 1].has(n.id));
      }
    }
  }
  renderBadges();
  renderResult();
  renderChart();
  renderTable();
  updateExportButtons();
  setTransportEnabled(res.ok);
  if (res.ok) {
    $('solverStats').textContent = ` ｜ 状态 ${res.stats.stateCount} · 转移检查 ${res.stats.edgeChecks} · 求解 ${res.stats.elapsedMs}ms`;
  } else {
    $('solverStats').textContent = ` ｜ 扫描至第 ${res.firstUnreachable.slotNumber} 槽判定不可达（${res.stats.elapsedMs}ms）`;
  }
}

// ---------- 徽标 ----------
function renderBadges() {
  const n = state.norm?.model;
  if (!n) {
    $('badgeSlots').innerHTML = '槽数 <b>–</b>';
    $('badgeDuration').innerHTML = '总长 <b>–</b>';
    $('badgeIds').innerHTML = '音编号 <b>–</b>';
    const bs = $('badgeStatus'); bs.className = 'badge err'; bs.innerHTML = '状态 <b>未载入</b>';
    return;
  }
  $('badgeSlots').innerHTML = `槽数 <b>${n.slots.length}</b>`;
  $('badgeDuration').innerHTML = `总长 <b>${(n.totalMs / 1000).toFixed(2)}s</b>`;
  $('badgeIds').innerHTML = `音编号 <b>${n.idCount}</b>`;
  const bs = $('badgeStatus');
  if (!state.norm.ok) { bs.className = 'badge err'; bs.innerHTML = '状态 <b>校验失败</b>'; }
  else if (state.result?.ok) { bs.className = 'badge ok'; bs.innerHTML = `状态 <b>已求解 · J1=${fmt(state.result.totals.cost1, 1)}</b>`; }
  else { bs.className = 'badge err'; bs.innerHTML = `状态 <b>无解 · 第${state.result?.firstUnreachable?.slotNumber ?? '?'}槽</b>`; }
}

// ---------- 结果面板 ----------
function renderResult() {
  const box = $('resultBanner');
  const cards = $('summaryCards');
  const note = $('compareNote');
  const lockCount = Object.keys(state.locks).length;
  $('lockInfo').textContent = lockCount ? `当前锁定 ${lockCount} 个槽（琥珀色 🔒）` : '暂无锁定：点击表格候选值或 🔓 图标可锁定偏移';
  $('btnClearLocks').disabled = lockCount === 0;

  if (!state.norm) { box.innerHTML = ''; cards.innerHTML = ''; note.hidden = true; return; }

  if (!state.norm.ok) {
    box.innerHTML = `<div class="banner bad"><div class="bt">⚠ 数据校验未通过，无法求解</div>
      <ul>${state.norm.errors.slice(0, 6).map((e) => `<li>${esc(e.message)}</li>`).join('')}</ul></div>`;
    cards.innerHTML = ''; note.hidden = true;
    return;
  }

  if (!state.result || !state.result.ok) {
    const fu = state.result?.firstUnreachable;
    const lockAtBad = fu && state.locks[fu.index] !== undefined;
    box.innerHTML = `<div class="banner bad">
      <div class="bt">🚫 无解：首个不可达和弦是第 ${fu?.slotNumber ?? '?'} 槽
        <span class="mono" style="font-weight:400;font-size:12px">t = ${((fu?.startMs ?? 0) / 1000).toFixed(2)}–${((fu?.endMs ?? 0) / 1000).toFixed(2)} s（${fu?.ms ?? ''}ms）</span>
      </div>
      <ul>${(fu?.reasons || ['未知原因']).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
      <div class="actions">
        <button class="small" id="bannerClearLocks">清除全部锁定并重解</button>
        ${lockAtBad ? `<button class="small" id="bannerUnlockBad">解除第 ${fu.slotNumber} 槽锁定（${state.locks[fu.index]}）并重解</button>` : ''}
        <button class="small ghost" id="bannerGotoBad">在下表中查看第 ${fu?.slotNumber ?? '?'} 槽</button>
      </div>
    </div>`;
    $('bannerClearLocks').onclick = () => { state.locks = {}; runSolve(); };
    if (lockAtBad) $('bannerUnlockBad').onclick = () => { delete state.locks[fu.index]; runSolve(); };
    $('bannerGotoBad').onclick = () => gotoSlot(fu.index);
    cards.innerHTML = `
      <div class="card"><div class="k">槽数</div><div class="v">${state.norm.model.slots.length}</div></div>
      <div class="card"><div class="k">总时长</div><div class="v">${(state.norm.model.totalMs / 1000).toFixed(2)}<small> s</small></div></div>
      <div class="card lock"><div class="k">已锁定</div><div class="v">${lockCount}</div></div>
      <div class="card"><div class="k">可达性扫描</div><div class="v" style="color:var(--bad)">中断于第 ${fu?.slotNumber ?? '?'} 槽</div></div>`;
    note.hidden = true;
    return;
  }

  const r = state.result;
  const nv = state.naive;
  box.innerHTML = `<div class="banner good"><div class="bt">✓ 有解：已按三级目标取得全局最优序列
      <span class="mono" style="font-weight:400;font-size:12px">${esc(r.lexTiebreak)}｜手写 DP ${r.stats.elapsedMs}ms</span>
    </div></div>`;
  cards.innerHTML = `
    <div class="card accent"><div class="k">① 包内加权平方误差 J1</div><div class="v">${fmt(r.totals.cost1, 3)}<small> cent²·权重</small></div></div>
    <div class="card"><div class="k">② 整体偏移跳变量 J2</div><div class="v">${r.totals.cost2}<small> cent</small></div></div>
    <div class="card good"><div class="k">调律解延续音跳变</div><div class="v">0<small> cent（按编号全一致）</small></div></div>
    <div class="card naive"><div class="k">逐槽独立方案的长音跳变</div><div class="v">${nv.heldJumpCount}<small> 处 / 最大 ${fmt(nv.maxHeldJump, 1)} cent</small></div></div>
    <div class="card lock"><div class="k">锁定槽 / 候选状态</div><div class="v">${lockCount}<small> / ${r.stats.stateCount}</small></div></div>`;

  if (nv.heldJumpCount > 0) {
    const top = nv.heldJumps.slice().sort((a, b) => b.jumpCents - a.jumpCents).slice(0, 4);
    note.hidden = false;
    note.innerHTML = `📌 <b>为什么不能逐槽各自取最纯？</b> 无视延续约束时，各槽独立最优序列为 <span class="mono">${esc(seqPreview(nv.sequence))}</span>，
      延续长音会在 ${nv.heldJumpCount} 个边界改变实际音高，最大跳变 <b>${fmt(nv.maxHeldJump, 1)} 音分</b>（最显著：${top.map((j) => `音编号「${esc(j.id)}」${fmt(j.actualFrom, 1)}→${fmt(j.actualTo, 1)}`).join('；')}）。
      调律解以 J1=${fmt(r.totals.cost1, 2)}（朴素 J1=${fmt(nv.cost1, 2)}，差异来自硬延续约束的代价）换来 <span class="solved-zero">延续跳变恒为 0</span>。
      可用第 4 面板的「逐槽独立 · 跳变示范」直接听这个突变。`;
  } else {
    note.hidden = false;
    note.innerHTML = `ℹ️ 本数据中逐槽独立最优序列 <span class="mono">${esc(seqPreview(nv.sequence))}</span> 恰好满足全部跨槽延续等式，因此与调律解同序列（J1=${fmt(r.totals.cost1, 2)}、J2=${r.totals.cost2}）。可在第 4 面板对比「等律 ET」与「调律」试听；想体验冲突请载入「冲突演示 · 长音漂移」。`;
  }
}

function updateExportButtons() {
  const ok = !!(state.result?.ok);
  $('btnExportCsv').disabled = !ok;
  $('btnExportSlotCsv').disabled = !ok;
  $('btnExportJson').disabled = !ok;
  $('btnWav').disabled = !ok;
}

// ---------- SVG 时间线 ----------
let chartGeom = null;
function hashHue(id) { return hueOf(id); }

function renderChart() {
  const svg = $('chart');
  const box = $('chartBox');
  const W = Math.max(320, Math.floor(box.clientWidth || 900));
  const H = 320;
  svg.setAttribute('width', W);
  svg.setAttribute('height', H);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const slots = state.viewSlots;
  const L = 54, R = 18, T0 = 16, B0 = 196; // 偏移图上下
  const T1 = 216, B1 = 292;                 // 误差柱上下
  const xm = (ms) => L + (ms / (state.norm.model.totalMs || 1)) * (W - L - R);

  if (!slots.length) {
    svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" fill="#6b7891" font-size="14" text-anchor="middle">载入数据并求解后显示时间线</text>`;
    chartGeom = null;
    $('chartLegend').innerHTML = '';
    return;
  }

  // y 域：按本数据实际出现的候选/序列/延续音自动取整适配（不再固定 ±24 压扁小数据）。
  // 注意：压力数据 yVals 可达 10 万+，不能用 Math.min(...arr) 展开（参数上限）。
  let dLo = 0;
  let dHi = 0;
  let hasV = false;
  const includeV = (v) => {
    if (v === null || v === undefined || Number.isNaN(v)) return;
    if (!hasV) { dLo = dHi = v; hasV = true; }
    else { if (v < dLo) dLo = v; if (v > dHi) dHi = v; }
  };
  includeV(0);
  for (const s of slots) { s.candidates.forEach(includeV); if (s.globalOffset !== null) includeV(s.globalOffset); }
  if (state.result?.ok) {
    state.result.sequence.forEach(includeV);
    state.naive?.sequence.forEach(includeV);
    for (const s of state.result.slots) for (const n of s.notes) if (n.continues) includeV(n.actual);
  }
  if (dLo === dHi) { dLo -= 1; dHi += 1; }
  const yPad = (dHi - dLo) * 0.1 + 0.6;
  dLo -= yPad; dHi += yPad;
  // 选“好看”的刻度步长（1/2/5×10^k），目标 4–7 个间隔。
  const rawStep = (dHi - dLo) / 5;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const niceSteps = [1, 2, 5, 10].map((m) => m * mag);
  const step = niceSteps.find((st) => (dHi - dLo) / st <= 7) || niceSteps[niceSteps.length - 1];
  const yMin = Math.floor(dLo / step) * step;
  const yMax = Math.ceil(dHi / step) * step;
  const tickDecimals = step < 1 ? (step < 0.1 ? 2 : 1) : 0;
  const yOff = (v) => B0 - ((v - yMin) / (yMax - yMin)) * (B0 - T0);
  const yTicks = [];
  for (let v = Math.ceil(yMin / step) * step; v <= yMax + step * 1e-6; v += step) {
    yTicks.push(Math.round(v * 1e6) / 1e6);
  }
  const maxCost = state.result?.ok
    ? state.result.slots.reduce((m, s) => Math.max(m, s.cost1), 1)
    : 1;
  const yCost = (c) => B1 - Math.min(1, c / maxCost) * (B1 - T1);

  const parts = [];
  // 背景分区
  parts.push(`<rect x="${L}" y="${T0}" width="${W - L - R}" height="${B0 - T0}" fill="#0b0e14" rx="6"/>`);
  parts.push(`<rect x="${L}" y="${T1}" width="${W - L - R}" height="${B1 - T1}" fill="#0b0e14" rx="6"/>`);

  // 网格 + y 轴刻度
  for (const tv of yTicks) {
    const yy = yOff(tv);
    const isZero = Math.abs(tv) < step * 1e-6;
    parts.push(`<line x1="${L}" y1="${yy.toFixed(1)}" x2="${W - R}" y2="${yy.toFixed(1)}" stroke="${isZero ? '#46536b' : '#232c3d'}" stroke-width="1" ${isZero ? 'stroke-dasharray="4 4"' : ''}/>`);
    parts.push(`<text x="${L - 8}" y="${(yy + 3.5).toFixed(1)}" fill="#6b7891" font-size="10.5" font-family="ui-monospace,monospace" text-anchor="end">${fmt(tv, tickDecimals)}</text>`);
  }
  parts.push(`<text x="${L - 8}" y="${T0 + 4}" fill="#8a97ad" font-size="10.5" text-anchor="end">音分</text>`);
  // 成本区标签与刻度
  parts.push(`<text x="${L - 8}" y="${T1 + 12}" fill="#8a97ad" font-size="10.5" text-anchor="end">J1</text>`);
  parts.push(`<line x1="${L}" y1="${B1}" x2="${W - R}" y2="${B1}" stroke="#2c3648" stroke-width="1"/>`);
  // x 时间刻度
  const total = state.norm.model.totalMs;
  for (let q = 0; q <= 4; q++) {
    const t = (total * q) / 4;
    const xx = xm(t);
    parts.push(`<line x1="${xx.toFixed(1)}" y1="${B0}" x2="${xx.toFixed(1)}" y2="${B1}" stroke="#1c2433" stroke-width="1"/>`);
    parts.push(`<text x="${xx.toFixed(1)}" y="${H - 9}" fill="#6b7891" font-size="10.5" font-family="ui-monospace,monospace" text-anchor="middle">${(t / 1000).toFixed(q === 0 ? 0 : 1)}s</text>`);
  }

  // 候选范围竖线
  for (const s of slots) {
    const xc = xm((s.startMs + s.endMs) / 2);
    const lo = Math.min(...s.candidates), hi = Math.max(...s.candidates);
    parts.push(`<line x1="${xc.toFixed(1)}" y1="${yOff(hi).toFixed(1)}" x2="${xc.toFixed(1)}" y2="${yOff(lo).toFixed(1)}" stroke="#39465e" stroke-width="1" opacity="0.75"/>`);
  }

  // 误差柱
  if (state.chart.cost && state.result?.ok) {
    for (const s of state.result.slots) {
      const x0 = xm(s.startMs), x1p = xm(s.endMs);
      const w = Math.max(0.7, x1p - x0 - 0.4);
      const yy = yCost(s.cost1);
      const sel = s.index === state.selected;
      parts.push(`<rect x="${x0.toFixed(1)}" y="${yy.toFixed(1)}" width="${w.toFixed(1)}" height="${Math.max(1, B1 - yy).toFixed(1)}" fill="${sel ? '#7cc0ff' : '#5aa9ff'}" opacity="${sel ? 0.95 : 0.4}"/>`);
    }
  }

  // 无解：可达集合 + 首个不可达标记
  if (!state.result?.ok && state.result) {
    const fu = state.result.firstUnreachable;
    for (let i = 0; i <= fu.index && i < slots.length; i++) {
      const s = slots[i];
      const xc = xm((s.startMs + s.endMs) / 2);
      for (const v of (s.reachable || [])) {
        parts.push(`<circle cx="${xc.toFixed(1)}" cy="${yOff(v).toFixed(1)}" r="2" fill="#46c98d" opacity="0.9"/>`);
      }
    }
    const xf = xm((fu.startMs + fu.endMs) / 2);
    parts.push(`<line x1="${xf}" y1="${T0}" x2="${xf}" y2="${B1}" stroke="#ff6d6d" stroke-width="1.6" stroke-dasharray="5 4"/>`);
    parts.push(`<text x="${xf + 6}" y="${T0 + 14}" fill="#ff8f8f" font-size="12" font-weight="700">首个不可达 · 第 ${fu.slotNumber} 槽</text>`);
  }

  // 延续音实际偏移水平轨迹（调律解中必为水平线）
  let runCount = 0;
  if (state.chart.cont && state.result?.ok) {
    const runs = new Map();
    for (const s of state.result.slots) {
      for (const n of s.notes) {
        if (!n.continues) continue;
        if (!runs.has(n.id)) runs.set(n.id, { id: n.id, hue: hueOf(n.id), first: s, last: s, actual: n.actual });
        const run = runs.get(n.id);
        run.last = s; run.actual = n.actual;
      }
    }
    runCount = runs.size;
    const labelRuns = runCount <= 12; // run 太多时只画线，编号在表格/悬停里看
    for (const run of runs.values()) {
      const color = `hsl(${run.hue} 72% 66%)`;
      const x0 = xm(run.first.startMs), x1p = xm(run.last.endMs);
      const yy = yOff(run.actual);
      parts.push(`<line x1="${x0.toFixed(1)}" y1="${yy.toFixed(1)}" x2="${x1p.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="${color}" stroke-width="1.7" opacity="0.92"/>`);
      parts.push(`<circle cx="${x0.toFixed(1)}" cy="${yy.toFixed(1)}" r="2.4" fill="${color}"/>`);
      parts.push(`<circle cx="${x1p.toFixed(1)}" cy="${yy.toFixed(1)}" r="2.4" fill="${color}"/>`);
      if (labelRuns) {
        parts.push(`<text x="${(x1p - 5).toFixed(1)}" y="${(yy - 6).toFixed(1)}" fill="${color}" font-size="10.5" font-weight="700" font-family="ui-monospace,monospace" text-anchor="end">${esc(run.id)}</text>`);
      }
    }
  }

  // 朴素方案虚线阶梯
  if (state.chart.naive && state.naive) {
    const nv = state.naive.sequence;
    let d = `M ${xm(slots[0].startMs).toFixed(1)} ${yOff(nv[0]).toFixed(1)}`;
    for (let i = 0; i < slots.length; i++) {
      d += ` H ${xm(slots[i].endMs).toFixed(1)}`;
      if (i < slots.length - 1) d += ` V ${yOff(nv[i + 1]).toFixed(1)}`;
    }
    parts.push(`<path d="${d}" fill="none" stroke="#b48cff" stroke-width="1.6" stroke-dasharray="6 4" opacity="0.95"/>`);
  }

  // 求解整体偏移阶梯 + 点
  if (state.result?.ok) {
    const seq = state.result.sequence;
    let d = `M ${xm(slots[0].startMs).toFixed(1)} ${yOff(seq[0]).toFixed(1)}`;
    for (let i = 0; i < slots.length; i++) {
      d += ` H ${xm(slots[i].endMs).toFixed(1)}`;
      if (i < slots.length - 1) d += ` V ${yOff(seq[i + 1]).toFixed(1)}`;
    }
    parts.push(`<path d="${d}" fill="none" stroke="#5aa9ff" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round"/>`);
    for (const s of state.result.slots) {
      const xc = xm((s.startMs + s.endMs) / 2);
      const yy = yOff(s.globalOffset);
      if (s.locked) {
        parts.push(`<circle cx="${xc.toFixed(1)}" cy="${yy.toFixed(1)}" r="4.2" fill="#f2b84b" stroke="#0d1015" stroke-width="1.4"/>`);
      } else if (s.index === state.selected) {
        parts.push(`<circle cx="${xc.toFixed(1)}" cy="${yy.toFixed(1)}" r="5" fill="none" stroke="#ffffff" stroke-width="1.6"/>`);
        parts.push(`<circle cx="${xc.toFixed(1)}" cy="${yy.toFixed(1)}" r="2.6" fill="#5aa9ff"/>`);
      } else if (slots.length <= 400) {
        parts.push(`<circle cx="${xc.toFixed(1)}" cy="${yy.toFixed(1)}" r="1.7" fill="#9cc8ff" opacity="0.9"/>`);
      }
    }
  }

  // 播放光标
  parts.push(`<line id="cursorLine" x1="${L}" y1="${T0}" x2="${L}" y2="${B1}" stroke="#ffffff" stroke-width="1" opacity="0.55" style="display:none"/>`);

  svg.innerHTML = parts.join('');
  chartGeom = { W, H, L, R, T0, B0, T1, B1, xm, yOff, slots, total, cursorEl: svg.querySelector('#cursorLine') };

  // 图例（延续音按编号着色，编号直接标注在线端；run 过多时只给计数）
  const baseLegend = [];
  if (state.result?.ok) baseLegend.push('<span class="lg"><span class="sw" style="background:#5aa9ff;height:3px"></span>调律整体偏移 cᵢ</span>');
  if (state.chart.naive && state.naive) baseLegend.push('<span class="lg"><span class="sw dash"></span>逐槽独立 cᵢ（跳变来源）</span>');
  if (state.chart.cont && state.result?.ok) {
    baseLegend.push(`<span class="lg"><span class="sw" style="background:linear-gradient(90deg,hsl(190 75% 65%),hsl(140 70% 62%),hsl(300 70% 68%))"></span>延续音实际偏移（按编号彩色水平线${runCount > 12 ? `，${runCount} 条` : ''}）</span>`);
  }
  $('chartLegend').innerHTML = baseLegend.join('');

  updateCursor(state.playing ? state._lastTickMs : null);
}

function updateCursor(timeMs) {
  if (!chartGeom?.cursorEl) return;
  const el = chartGeom.cursorEl;
  if (timeMs === null || timeMs === undefined) { el.style.display = 'none'; return; }
  const xx = chartGeom.xm(Math.min(timeMs, chartGeom.total));
  el.setAttribute('x1', xx.toFixed(1));
  el.setAttribute('x2', xx.toFixed(1));
  el.style.display = '';
}

// 图表交互（监听器只绑一次，svg 内部重建不影响）
function initChartInteraction() {
  const svg = $('chart');
  const tip = $('tooltip');
  svg.addEventListener('mousemove', (ev) => {
    if (!chartGeom || !state.viewSlots.length) { tip.style.display = 'none'; return; }
    const rect = $('chartBox').getBoundingClientRect();
    const px = ev.clientX - rect.left;
    const ms = ((px - chartGeom.L) / (chartGeom.W - chartGeom.L - chartGeom.R)) * chartGeom.total;
    const i = slotAtTime(Math.max(0, Math.min(chartGeom.total, ms)));
    const s = state.viewSlots[i];
    const r = state.result?.ok ? state.result.slots[i] : null;
    const actualLine = s.notes.map((n) => {
      const hue = n.continues ? `hsl(${hueOf(n.id)} 72% 68%)` : 'var(--dim)';
      const act = r ? fmt(n.actual) : '?';
      return `<span style="color:${hue}">${esc(n.id)}</span> ${esc(n.key)} · ${fmtSigned(n.rel)}→<b>${act}</b> <span style="opacity:.6">w${n.weight}</span>`;
    }).join('<br>');
    tip.innerHTML = `<div class="tt-t">第 ${i + 1} 槽 · ${(s.startMs / 1000).toFixed(3)}–${(s.endMs / 1000).toFixed(3)}s</div>
      <div class="mono">时长 ${s.ms}ms ｜ cᵢ = <b>${r ? s.globalOffset : '—'}</b>${s.locked ? ' 🔒' : ''}${r ? ` ｜ J1=${fmt(s.cost1, 2)} ｜ 跳=${s.jump}` : ''}</div>
      <div style="margin-top:4px">${actualLine}</div>`;
    tip.style.display = 'block';
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let tx = px + 14;
    if (tx + tw > rect.width - 8) tx = px - tw - 14;
    let ty = ev.clientY - rect.top + 14;
    if (ty + th > rect.height - 8) ty = rect.height - th - 8;
    tip.style.left = `${Math.max(4, tx)}px`;
    tip.style.top = `${Math.max(4, ty)}px`;
  });
  svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
  svg.addEventListener('click', (ev) => {
    if (!chartGeom || !state.viewSlots.length) return;
    const rect = svg.getBoundingClientRect();
    const px = ev.clientX - rect.left;
    const ms = ((px - chartGeom.L) / (chartGeom.W - chartGeom.L - chartGeom.R)) * chartGeom.total;
    const i = slotAtTime(Math.max(0, Math.min(chartGeom.total, ms)));
    gotoSlot(i);
  });
  let resizeTimer = null;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => renderChart(), 120);
  }).observe($('chartBox'));
}

function slotAtTime(t) {
  const sl = state.viewSlots;
  let lo = 0, hi = sl.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sl[mid].startMs <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function gotoSlot(i) {
  if (!state.viewSlots.length) return;
  i = Math.max(0, Math.min(state.viewSlots.length - 1, i));
  state.selected = i;
  if (state.filter !== 'all') { state.filter = 'all'; $('tableFilter').value = 'all'; }
  state.page = Math.floor(i / PAGE_SIZE);
  renderTable();
  renderChart();
  const row = document.querySelector(`#tableBody tr[data-slot="${i}"]`);
  if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// ---------- 表格 + 分页 + 锁定 ----------
function filteredIndices() {
  const all = state.viewSlots.map((_, i) => i);
  if (state.filter === 'locked') return all.filter((i) => state.locks[i] !== undefined && state.locks[i] !== null);
  if (state.filter === 'continued') return all.filter((i) => state.viewSlots[i].notes.some((n) => n.continues));
  if (state.filter === 'bad' && state.result?.ok) {
    const costs = state.result.slots.map((s) => s.cost1).sort((a, b) => a - b);
    const median = costs[Math.floor(costs.length / 2)];
    return all.filter((i) => state.result.slots[i].cost1 >= median);
  }
  return all;
}

function renderTable() {
  const body = $('tableBody');
  if (!state.viewSlots.length) {
    body.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--faint);padding:26px">${state.norm && !state.norm.ok ? '数据校验未通过，无调律表' : '尚未载入数据'}</td></tr>`;
    $('pager').innerHTML = '';
    $('tableCount').textContent = '';
    return;
  }
  const indices = filteredIndices();
  const pageCount = Math.max(1, Math.ceil(indices.length / PAGE_SIZE));
  state.page = Math.min(state.page, pageCount - 1);
  const start = state.page * PAGE_SIZE;
  const pageIdx = indices.slice(start, start + PAGE_SIZE);
  const r = state.result?.ok ? state.result : null;

  body.innerHTML = pageIdx.map((i) => {
    const s = state.viewSlots[i];
    const lockedVal = state.locks[i] ?? null;
    const isLocked = lockedVal !== null && lockedVal !== undefined;
    const chosen = r ? r.sequence[i] : null;
    const candChips = s.candidates.map((v) => {
      const cls = ['chip'];
      if (isLocked && lockedVal === v) cls.push('locked-chip');
      else if (chosen !== null && chosen === v) cls.push('chosen');
      return `<button class="${cls.join(' ')}" data-act="chip" data-i="${i}" data-v="${v}" title="点击锁定该槽整体偏移为 ${v}（再次点击该锁定值解除）">${v}</button>`;
    }).join('');
    const noteChips = s.notes.map((n) => {
      const hue = hueOf(n.id);
      const contCls = n.continues ? 'cont' : '';
      const style = n.continues ? `--hue:${hue}` : '';
      const act = r ? fmt(n.actual) : '?';
      return `<span class="nchip ${contCls}" style="${style}" title="音编号 ${esc(n.id)}｜MIDI ${n.key}｜相对 ${n.rel} cent｜权重 ${n.weight}${n.continues ? '｜跨槽延续，实际偏移必须一致' : ''}">${n.continues ? '<span class="linkmark">↔</span>' : ''}${esc(n.id)} <span style="opacity:.65">${n.key}</span> · ${fmtSigned(n.rel)}→<b>${act}</b> <span class="w">w${n.weight}</span></span>`;
    }).join('');
    const rowCls = [
      'slot-row',
      i === state.selected ? 'selected' : '',
      isLocked ? 'locked-row' : '',
      i === state.playingSlot ? 'playing-row' : '',
    ].join(' ');
    const jumpHot = r && r.slots[i].jump >= 6 ? 'hot' : '';
    return `<tr class="${rowCls}" data-slot="${i}">
      <td class="slot-id"><button class="slot-link" data-act="select" data-i="${i}" title="在时间线中定位">${i + 1}</button><span class="slot-time">${(s.startMs / 1000).toFixed(2)}–${(s.endMs / 1000).toFixed(2)}s</span></td>
      <td class="mono" style="white-space:nowrap;color:var(--dim)">${s.ms}ms</td>
      <td><div class="cand-chips">${candChips}</div></td>
      <td><div class="glob-cell"><span class="glob-val">${chosen === null ? '—' : chosen}</span>
        <button class="lock-btn ${isLocked ? 'locked' : ''}" data-act="lock" data-i="${i}" title="${isLocked ? '解除锁定' : '锁定当前选定偏移'}">${isLocked ? '🔒' : '🔓'}</button></div></td>
      <td><div class="notes-cell">${noteChips}</div></td>
      <td class="num-cell">${r ? fmt(s.cost1, 2) : '—'}</td>
      <td class="num-cell ${jumpHot}">${r ? s.jump : '—'}</td>
    </tr>`;
  }).join('');

  $('tableCount').textContent = `筛选命中 ${indices.length} 槽；本页第 ${start + 1}–${Math.min(start + PAGE_SIZE, indices.length)} 槽（每页 ${PAGE_SIZE}）`;
  $('pager').innerHTML = `
    <button class="small" data-page="first" ${state.page === 0 ? 'disabled' : ''}>« 首页</button>
    <button class="small" data-page="prev" ${state.page === 0 ? 'disabled' : ''}>‹ 上一页</button>
    <span class="info">第 <b class="mono">${state.page + 1}</b> / ${pageCount} 页</span>
    <button class="small" data-page="next" ${state.page >= pageCount - 1 ? 'disabled' : ''}>下一页 ›</button>
    <button class="small" data-page="last" ${state.page >= pageCount - 1 ? 'disabled' : ''}>末页 »</button>`;
}

function initTableInteraction() {
  $('tableBody').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const i = Number(btn.dataset.i);
    const act = btn.dataset.act;
    if (act === 'select') { gotoSlot(i); return; }
    if (act === 'chip') {
      const v = Number(btn.dataset.v);
      if (state.locks[i] === v) delete state.locks[i];
      else state.locks[i] = v;
      state.selected = i;
      runSolve();
      return;
    }
    if (act === 'lock') {
      if (state.locks[i] !== undefined && state.locks[i] !== null) delete state.locks[i];
      else if (state.result?.ok) state.locks[i] = state.result.sequence[i];
      else { toast('当前无解：请先解除导致不可达的锁定或更换数据', true); return; }
      state.selected = i;
      runSolve();
    }
  });
  $('pager').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-page]');
    if (!b || b.disabled) return;
    const indices = filteredIndices();
    const pageCount = Math.max(1, Math.ceil(indices.length / PAGE_SIZE));
    const p = b.dataset.page;
    if (p === 'first') state.page = 0;
    if (p === 'prev') state.page = Math.max(0, state.page - 1);
    if (p === 'next') state.page = Math.min(pageCount - 1, state.page + 1);
    if (p === 'last') state.page = pageCount - 1;
    renderTable();
  });
  $('tableFilter').addEventListener('change', (e) => { state.filter = e.target.value; state.page = 0; renderTable(); });
  $('btnJump').addEventListener('click', () => {
    const v = Number($('jumpSlot').value);
    if (!Number.isInteger(v) || v < 1 || v > state.viewSlots.length) { toast(`请输入 1–${state.viewSlots.length} 的槽号`, true); return; }
    gotoSlot(v - 1);
  });
  $('jumpSlot').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnJump').click(); });
  $('btnClearLocks').addEventListener('click', () => { state.locks = {}; runSolve(); toast('已清除全部锁定'); });
}

// ---------- 试听 ----------
function setTransportEnabled(ok) {
  $('btnPlay').disabled = !ok;
  $('btnWav').disabled = !ok;
  if (!ok) { $('btnStop').disabled = true; }
}

function startPlayback(fromSlot = 0) {
  if (!state.result?.ok) { toast('没有可试听的可行解', true); return; }
  state.playFrom = fromSlot;
  state.playing = true;
  state.playingSlot = -1;
  $('btnPlay').textContent = '↻';
  $('btnStop').disabled = false;
  const mode = state.mode;
  state.player.play(state.result, mode, {
    fromSlot,
    naiveSequence: state.naive?.sequence || null,
    onTick: handleTick,
    onEnd: handlePlayEnd,
  }).then(() => {
    $('audioRate').textContent = `AudioContext 采样率 ${state.player.sampleRate ?? '?'} Hz（目标 48000）`;
  }).catch((err) => {
    console.error(err);
    toast('音频启动失败：' + (err?.message || err), true);
    stopPlaybackUI();
  });
}

function handleTick({ timeMs, progress, slotIndex, sampleRate }) {
  state._lastTickMs = timeMs;
  const total = state.norm.model.totalMs;
  $('progressFill').style.width = `${progress * 100}%`;
  $('progressKnob').style.left = `${progress * 100}%`;
  $('timeRead').textContent = `${(timeMs / 1000).toFixed(2)} / ${(total / 1000).toFixed(2)} s`;
  $('nowSlot').innerHTML = `第 <b>${slotIndex + 1}</b> 槽 · ${(timeMs / 1000).toFixed(2)}s`;
  updateCursor(timeMs);
  if (slotIndex !== state.playingSlot) {
    const prev = document.querySelector(`#tableBody tr.playing-row`);
    if (prev) prev.classList.remove('playing-row');
    state.playingSlot = slotIndex;
    const row = document.querySelector(`#tableBody tr[data-slot="${slotIndex}"]`);
    if (row) row.classList.add('playing-row');
  }
  if (sampleRate) $('audioRate').textContent = `AudioContext 采样率 ${sampleRate} Hz（目标 48000）`;
}

function handlePlayEnd() {
  state.playing = false;
  state.playingSlot = -1;
  state._lastTickMs = null;
  $('btnPlay').textContent = '▶';
  $('btnStop').disabled = true;
  $('nowSlot').textContent = '播放结束';
  document.querySelectorAll('#tableBody tr.playing-row').forEach((r) => r.classList.remove('playing-row'));
  updateCursor(null);
}

function stopPlaybackUI() {
  state.player.stop();
  state.playing = false;
  state.playingSlot = -1;
  state._lastTickMs = null;
  $('btnPlay').textContent = '▶';
  $('btnStop').disabled = true;
  $('progressFill').style.width = '0%';
  $('progressKnob').style.left = '0%';
  if (state.norm) {
    $('timeRead').textContent = `0.00 / ${(state.norm.model.totalMs / 1000).toFixed(2)} s`;
  }
  $('nowSlot').textContent = '未播放';
  document.querySelectorAll('#tableBody tr.playing-row').forEach((r) => r.classList.remove('playing-row'));
  updateCursor(null);
}

function initAudioInteraction() {
  document.querySelectorAll('#modeSeg button').forEach((b) => {
    b.addEventListener('click', () => {
      state.mode = b.dataset.mode;
      document.querySelectorAll('#modeSeg button').forEach((x) => x.classList.toggle('active', x === b));
      if (state.playing) startPlayback(state.playFrom); // 切换模式立即以新模式重播
    });
  });
  $('btnPlay').addEventListener('click', () => {
    if (state.playing) startPlayback(0); // 播放中点击 = 从头重播
    else startPlayback(0);
  });
  $('btnStop').addEventListener('click', stopPlaybackUI);
  $('volume').addEventListener('input', (e) => state.player.setVolume(Number(e.target.value)));
  $('progress').addEventListener('click', (e) => {
    const rect = $('progress').getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const total = state.norm.model.totalMs;
    const targetMs = ratio * total;
    const i = slotAtTime(targetMs);
    startPlayback(i);
  });
  $('btnWav').addEventListener('click', () => {
    if (!state.result?.ok) return;
    const mode = state.mode;
    toast('正在离线合成 48kHz WAV…');
    setTimeout(() => {
      try {
        const pcm = synthesizePcm(state.result, mode, 48000, { naiveSequence: state.naive?.sequence || null });
        const wav = encodeWav16(pcm.pcm, 48000);
        const blob = new Blob([wav], { type: 'audio/wav' });
        const name = mode === 'tuned' ? 'ensemble-tuning-调律-48k.wav'
          : mode === 'et' ? 'ensemble-tuning-等律ET-48k.wav'
          : 'ensemble-tuning-逐槽独立跳变示范-48k.wav';
        downloadBlob(name, blob);
        toast(`WAV 已导出：${pcm.pcm.length} 样本 / ${(pcm.pcm.length / 48000).toFixed(2)}s`);
      } catch (err) {
        console.error(err);
        toast('WAV 合成失败：' + (err?.message || err), true);
      }
    }, 60);
  });
}

// ---------- 导出 ----------
function initExport() {
  $('btnExportCsv').addEventListener('click', () => {
    if (!state.result?.ok) return;
    downloadText('ensemble-tuning-逐槽调律表.csv', solutionToCsv(state.result), 'text/csv;charset=utf-8');
    toast('已导出逐槽·逐音调律表 CSV（UTF-8 BOM）');
  });
  $('btnExportSlotCsv').addEventListener('click', () => {
    if (!state.result?.ok) return;
    downloadText('ensemble-tuning-槽级摘要.csv', slotSummaryToCsv(state.result), 'text/csv;charset=utf-8');
    toast('已导出槽级摘要 CSV');
  });
  $('btnExportJson').addEventListener('click', () => {
    if (!state.result?.ok) return;
    downloadText('ensemble-tuning-solution.json', solutionToJson(state.result, { source: state.sourceLabel }), 'application/json;charset=utf-8');
    toast('已导出求解结果 JSON');
  });
}

// ---------- 文件 / 拖拽 / 演示 ----------
function initDataIo() {
  $('btnPickFile').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const raw = JSON.parse(text);
      loadRaw(raw, `文件 ${file.name}`);
    } catch (err) {
      toast('JSON 解析失败：' + (err?.message || err), true);
    } finally {
      e.target.value = '';
    }
  });
  $('btnLoadSample').addEventListener('click', async () => {
    try {
      const raw = await fetchSample();
      loadRaw(raw, '仓库样例 samples/ensemble-tuning.json（HTTP 载入）');
    } catch (err) {
      loadRaw(SAMPLE_SPEC, '内置样例副本（fetch 仓库文件失败：' + err.message + '）');
    }
  });
  const dz = $('dropzone');
  dz.addEventListener('click', () => $('fileInput').click());
  ['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', async (e) => {
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    try {
      const raw = JSON.parse(await file.text());
      loadRaw(raw, `拖入文件 ${file.name}`);
    } catch (err) {
      toast('JSON 解析失败：' + (err?.message || err), true);
    }
  });
  const demoBox = $('demoButtons');
  for (const d of BUILTIN_DEMOS) {
    const b = document.createElement('button');
    b.className = 'small ghost';
    b.textContent = d.label;
    b.title = d.hint || '';
    b.addEventListener('click', () => {
      const spec = d.spec || (d.specFactory ? d.specFactory() : null);
      if (spec) loadRaw(spec, d.label);
    });
    demoBox.appendChild(b);
  }
}

// ---------- 启动 ----------
function init() {
  // 缓存常用元素（$ 每次 getElementById 也可，这里保持简单）
  initDataIo();
  initTableInteraction();
  initChartInteraction();
  initAudioInteraction();
  initExport();
  // 测试/调试钩子
  window.__ET = {
    state,
    loadRaw,
    runSolve,
    normalizeSpec, solve, solveNaive,
    loadSampleViaFetch: fetchSample,
  };
  (async () => {
    try {
      const raw = await fetchSample();
      loadRaw(raw, '仓库样例 samples/ensemble-tuning.json（自动 HTTP 载入）');
    } catch (_) {
      loadRaw(SAMPLE_SPEC, '内置样例副本（自动 fetch 不可用）');
    }
  })();
}

document.addEventListener('DOMContentLoaded', init);
