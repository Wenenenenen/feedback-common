/* 纸模展开 · 铰链方片网 —— 界面层（经典脚本，file:// 可用） */
/* global HingedNet */
(function () {
  'use strict';

  const H = window.HingedNet;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  const SAMPLE_URL = 'samples/hinged-panel-net.json';

  // 为 file:// 直接打开准备的兜底样例（与 samples/hinged-panel-net.json 完全一致）
  const FALLBACK_SAMPLE = {
    root: 'A',
    faces: {
      A: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]],
      B: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]],
      C: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]],
      D: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]],
      E: [[1, 1, 0], [0, 1, 0], [0, 1, 1], [1, 1, 1]],
      F: [[0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 1, 1]],
    },
    hinges: [
      ['AC', 'A', 3, 'C', 0, 1, 'free'],
      ['AD', 'A', 2, 'D', 0, 1, 'free'],
      ['AE', 'A', 1, 'E', 0, 1, 'free'],
      ['AF', 'A', 0, 'F', 0, 1, 'free'],
      ['BC', 'B', 0, 'C', 2, 1, 'free'],
      ['BD', 'B', 1, 'D', 2, 1, 'free'],
    ],
  };

  const state = {
    raw: null,
    model: null,
    solution: null,
    error: null,
    selectedHinge: null,
    show: { labels: true, numbers: true, grid: false, cells: true },
    zoom: 1,
    fitScale: 1,
    view: null, // {minX,minY,maxX,maxY,w,h}
    solving: false,
  };

  /* ------------------------------- 工具 ------------------------------- */

  function setNotice(kind, title, detail) {
    const el = $('#notice');
    if (!kind) { el.setAttribute('hidden', ''); el.className = 'notice'; el.innerHTML = ''; return; }
    el.removeAttribute('hidden');
    el.className = 'notice ' + kind;
    const badge = kind === 'format' ? '格式错误' : kind === 'no-solution' ? '无解' : '提示';
    el.innerHTML = '';
    const b = document.createElement('span');
    b.className = 'badge'; b.textContent = badge;
    const body = document.createElement('div');
    body.className = 'body';
    const strong = document.createElement('strong');
    strong.textContent = title;
    body.appendChild(strong);
    if (detail) {
      const p = document.createElement('p');
      p.innerHTML = detail; // 调用方传入已转义片段
      body.appendChild(p);
    }
    el.append(b, body);
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function pill(el, text, cls) {
    el.textContent = text;
    el.className = 'pill' + (cls ? ' ' + cls : '');
  }

  function download(name, text, mime) {
    const blob = new Blob([text], { type: mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 0);
  }

  /* ----------------------------- 载入/校验 ----------------------------- */

  function loadRaw(raw, sourceLabel) {
    state.raw = raw;
    state.solution = null;
    state.selectedHinge = null;
    $('#brandSub').textContent = sourceLabel || 'hinged-panel-net';
    const parsed = H.parseModel(raw);
    if (!parsed.ok) {
      state.model = null;
      state.error = parsed.error;
      state.solution = null;
      pill($('#solvePill'), '输入无效', 'bad');
      showParseError(parsed.error);
      renderAll();
      return false;
    }
    state.model = parsed.model;
    state.error = null;
    setNotice(null);
    renderAll();
    return true;
  }

  function showParseError(err) {
    let detail = esc(err.message);
    if (err.hingeId) detail += ` <code>边 ${esc(err.hingeId)}</code>`;
    if (err.face) detail += ` <code>片 ${esc(err.face)}</code>`;
    if (err.edgeIndex !== undefined) detail += ` <code>边索引 ${err.edgeIndex}</code>`;
    setNotice('format', `输入不合法（${err.code}）`, detail);
  }

  async function loadSample() {
    try {
      const res = await fetch(SAMPLE_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const raw = await res.json();
      loadRaw(raw, '样例 · ' + SAMPLE_URL);
    } catch (e) {
      loadRaw(FALLBACK_SAMPLE, '样例（内置兜底，file:// 模式）');
      setNotice('info', '已载入内置样例', '当前是 <code>file://</code> 或取不到 <code>' + esc(SAMPLE_URL) + '</code>，使用与文件逐字一致的内置样例。');
    }
    solveNow();
  }

  /* ------------------------------ 满额输入 ------------------------------ */

  function buildWorstCase() {
    // 3×6 共面网格，27 条候选里取 26 条：这是 18 片 / 26 候选里生成树最多的构型之一。
    const R = 3, C = 6;
    const faces = {};
    const id = (r, c) => 'F' + String(r * C + c).padStart(2, '0');
    for (let r = 0; r < R; r++) {
      for (let c = 0; c < C; c++) faces[id(r, c)] = [[c, r, 0], [c + 1, r, 0], [c + 1, r + 1, 0], [c, r + 1, 0]];
    }
    const cand = [];
    for (let r = 0; r < R; r++) {
      for (let c = 0; c < C; c++) {
        if (c + 1 < C) cand.push([id(r, c), 1, id(r, c + 1), 3]);
        if (r + 1 < R) cand.push([id(r, c), 2, id(r + 1, c), 0]);
      }
    }
    // 去掉一条竖边，保留 26 条
    const dropAt = cand.findIndex((v, i) => i >= 6 && v[0] === id(1, 2) && v[1] === 2);
    if (cand.length > 26 && dropAt >= 0) cand.splice(dropAt, 1);
    const hinges = cand.slice(0, 26).map((v, i) => [`H${String(i).padStart(2, '0')}`, v[0], v[1], v[2], v[3], ((i * 5) % 4), 'free']);
    return { root: id(0, 0), faces, hinges };
  }

  /* ------------------------------ 求解 ------------------------------ */

  function solveNow() {
    if (!state.model || state.solving) return;
    state.solving = true;
    pill($('#solvePill'), '求解中…', 'warn');
    $('#solveBtn').disabled = true;
    $('#exportSvg').disabled = true;
    $('#exportJson').disabled = true;
    setNotice(null);
    // 让浏览器先画出「求解中」，再跑同步求解
    requestAnimationFrame(() => setTimeout(() => {
      let s;
      try {
        s = H.solve(state.model, { budgetMs: 11000 });
      } catch (e) {
        state.solving = false;
        $('#solveBtn').disabled = false;
        pill($('#solvePill'), '出错', 'bad');
        setNotice('format', '求解过程异常', esc(e && e.message || String(e)));
        return;
      }
      state.solution = s;
      state.solving = false;
      $('#solveBtn').disabled = false;
      if (s.status === 'ok') {
        pill($('#solvePill'), `最优 · 切割费 ${s.cutCost}`, 'good');
        setNotice(null);
      } else if (s.status === 'no-solution') {
        pill($('#solvePill'), '合法但无解', 'bad');
        setNotice('no-solution', '合法输入，但没有可行的展开', esc(s.message) + `　已枚举 ${(s.search.leaves || 0).toLocaleString()} 棵候选树。`);
      } else if (s.status === 'timeout') {
        pill($('#solvePill'), '超时', 'bad');
        setNotice('format', '求解超时', esc(s.message));
      }
      renderAll();
    }, 0));
  }

  /* ------------------------------ 渲染 ------------------------------ */

  function renderAll() {
    renderCanvas();
    renderHingeTable();
    renderFaceTable();
    renderResult();
    const solved = state.solution && state.solution.status === 'ok';
    $('#exportSvg').disabled = !solved;
    $('#exportJson').disabled = !solved;
  }

  function computeBounds() {
    if (!state.model) return null;
    if (state.solution && state.solution.status === 'ok') return H.boundsOf(state.solution.layout);
    // 未求解：用三维包围盒近似，仅用于画个占位
    return null;
  }

  function renderCanvas() {
    const svg = $('#net');
    const empty = $('#emptyNote');
    const showSvg = Boolean(state.model && state.solution && state.solution.status === 'ok');
    if (!showSvg) {
      empty.removeAttribute('hidden');
      svg.setAttribute('hidden', '');
      $('#boundsPill').textContent = state.model ? '未求解' : '—';
      return;
    }
    empty.setAttribute('hidden', '');
    svg.removeAttribute('hidden');

    const layout = state.solution.layout;
    const b = H.boundsOf(layout);
    const pad = 0.55;
    const vb = { minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad };
    vb.w = vb.maxX - vb.minX; vb.h = vb.maxY - vb.minY;
    state.view = vb;

    // 屏幕坐标：y 向下翻转，让“上方”保持视觉上方
    const S = 100;
    const sx = (x) => (x - vb.minX) * S;
    const sy = (y) => (vb.maxY - y) * S;

    state.baseViewBox = [0, 0, vb.w * S, vb.h * S];
    svg.setAttribute('viewBox', `0 0 ${vb.w * S} ${vb.h * S}`);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');

    const layerGrid = $('#netGrid');
    const layerFaces = $('#netFaces');
    const layerLabels = $('#netFaceLabels');
    const layerHinges = $('#netHinges');
    const layerHi = $('#netHighlights');
    layerGrid.innerHTML = '';
    layerFaces.innerHTML = '';
    layerLabels.innerHTML = '';
    layerHinges.innerHTML = '';
    layerHi.innerHTML = '';

    // 网格（方格坐标）
    if (state.show.grid) {
      const g = [];
      for (let x = Math.floor(b.minX); x <= Math.ceil(b.maxX); x++) {
        g.push(`<line x1="${sx(x)}" y1="${sy(b.minY)}" x2="${sx(x)}" y2="${sy(b.maxY)}" stroke="var(--line)" stroke-width="0.6"/>`);
      }
      for (let y = Math.floor(b.minY); y <= Math.ceil(b.maxY); y++) {
        g.push(`<line x1="${sx(b.minX)}" y1="${sy(y)}" x2="${sx(b.maxX)}" y2="${sy(y)}" stroke="var(--line)" stroke-width="0.6"/>`);
      }
      layerGrid.innerHTML = g.join('');
    }

    const keptSet = new Set(state.solution.kept);
    const selected = state.selectedHinge;
    const selHinge = selected ? state.model.hingeById[selected] : null;

    // 方片
    for (const id of state.model.faceIds) {
      const cs = H.placedCorners(layout.placements.get(id));
      const pts = cs.map((p) => `${sx(p[0])},${sy(p[1])}`).join(' ');
      const isRoot = id === state.model.root;
      const involvesSel = selHinge && (selHinge.a === id || selHinge.b === id);
      const fill = involvesSel ? 'var(--accent-soft)' : (isRoot ? 'rgba(176,122,66,0.12)' : 'var(--panel-2)');
      const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      poly.setAttribute('points', pts);
      poly.setAttribute('fill', fill);
      poly.setAttribute('stroke', 'var(--line-2)');
      poly.setAttribute('stroke-width', '1.4');
      poly.setAttribute('class', 'face');
      poly.setAttribute('data-face', id);
      poly.addEventListener('click', () => { selectHinge(null); highlightFace(id); });
      layerFaces.appendChild(poly);

      const c = layout.cells.get(id);
      if (state.show.labels) {
        const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        t.setAttribute('x', sx(c[0] + 0.5));
        t.setAttribute('y', sy(c[1] + 0.45));
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('dominant-baseline', 'central');
        t.setAttribute('font-size', '22');
        t.setAttribute('font-weight', '600');
        t.setAttribute('fill', 'var(--fg)');
        t.textContent = id;
        layerLabels.appendChild(t);
      }
      if (state.show.cells) {
        const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        // 放到格子左上角内侧，避免与居中的片号重叠
        t.setAttribute('x', sx(c[0]) + 6);
        t.setAttribute('y', sy(c[1] + 1) + 13);
        t.setAttribute('text-anchor', 'start');
        t.setAttribute('class', 'cellcoord');
        t.textContent = `${c[0]},${c[1]}`;
        layerLabels.appendChild(t);
      }
    }

    // 铰链
    for (const h of state.model.hinges) {
      const kept = keptSet.has(h.id);
      drawHinge(layerHinges, h, h.a, h.ea, kept, sx, sy, h.id === selected);
      if (!kept) drawHinge(layerHinges, h, h.b, h.eb, kept, sx, sy, h.id === selected);
      if (state.show.numbers && !kept) {
        // 裁切配对号只对「被切开」的边有意义；保留边是折线，无需配对
        const pn = h.rank;
        const segA = segOf(layout, h.a, h.ea, sx, sy);
        drawPairLabel(layerLabels, segA, layout, h.a, pn, kept, sx, sy);
        const segB = segOf(layout, h.b, h.eb, sx, sy);
        drawPairLabel(layerLabels, segB, layout, h.b, pn, kept, sx, sy);
      }
    }

    // 选中高亮：两端点
    if (selHinge) {
      const segs = [[selHinge.a, selHinge.ea]];
      if (!keptSet.has(selHinge.id)) segs.push([selHinge.b, selHinge.eb]);
      for (const [f, e] of segs) {
        const seg = segOf(layout, f, e, sx, sy);
        layerHi.innerHTML += `<line x1="${seg.x0}" y1="${seg.y0}" x2="${seg.x1}" y2="${seg.y1}" stroke="var(--accent)" stroke-width="9" stroke-linecap="round" opacity="0.35"/>`
          + `<circle cx="${seg.x0}" cy="${seg.y0}" r="7" fill="var(--accent)"/><circle cx="${seg.x1}" cy="${seg.y1}" r="7" fill="var(--accent)"/>`;
      }
    }

    const bb = H.boundsOf(layout);
    $('#boundsPill').textContent = `${bb.width}×${bb.height} 格`;
    $('#zoomLabel').textContent = Math.round(state.zoom * 100) + '%';
  }

  function segOf(layout, face, edge, sx, sy) {
    const cs = H.placedCorners(layout.placements.get(face));
    const a = cs[edge], b = cs[(edge + 1) % 4];
    return { x0: sx(a[0]), y0: sy(a[1]), x1: sx(b[0]), y1: sy(b[1]), p0: a, p1: b };
  }

  function drawHinge(layer, h, face, edge, kept, sx, sy, selected) {
    const seg = segOf(state.solution.layout, face, edge, sx, sy);
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', seg.x0); line.setAttribute('y1', seg.y0);
    line.setAttribute('x2', seg.x1); line.setAttribute('y2', seg.y1);
    line.setAttribute('stroke', kept ? 'var(--fold)' : 'var(--cut)');
    line.setAttribute('stroke-width', selected ? '8' : (kept ? '6' : '4'));
    line.setAttribute('stroke-linecap', 'round');
    if (!kept) line.setAttribute('stroke-dasharray', '10 7');
    line.setAttribute('class', 'hinge');
    line.setAttribute('data-hinge', h.id);
    line.addEventListener('click', (ev) => { ev.stopPropagation(); selectHinge(h.id); });
    layer.appendChild(line);
  }

  function drawPairLabel(layer, seg, layout, face, pn, kept, sx, sy) {
    const c = layout.cells.get(face);
    const cx = sx(c[0] + 0.5), cy = sy(c[1] + 0.5);
    const mx = (seg.x0 + seg.x1) / 2, my = (seg.y0 + seg.y1) / 2;
    let nx = mx - cx, ny = my - cy;
    const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
    // 贴着切边内侧、靠近本片角上，避免压住片号（片号在格子中心）
    const lx = mx + nx * 17, ly = my + ny * 17;
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('pointer-events', 'none');
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', lx - 11); rect.setAttribute('y', ly - 9.5);
    rect.setAttribute('width', 22); rect.setAttribute('height', 19); rect.setAttribute('rx', 5);
    rect.setAttribute('fill', 'var(--panel)');
    rect.setAttribute('stroke', kept ? 'var(--fold)' : 'var(--cut)');
    rect.setAttribute('stroke-width', '1.3');
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    t.setAttribute('x', lx); t.setAttribute('y', ly);
    t.setAttribute('text-anchor', 'middle'); t.setAttribute('dominant-baseline', 'central');
    t.setAttribute('font-size', '13'); t.setAttribute('font-weight', '700');
    t.setAttribute('fill', kept ? 'var(--fold)' : 'var(--cut)');
    t.textContent = pn;
    g.append(rect, t);
    layer.appendChild(g);
  }

  function highlightFace(id) {
    // 同步选中表格行
    $$('#faceTable tbody tr').forEach((tr) => tr.classList.toggle('selected', tr.dataset.face === id));
  }

  /* ---------------------------- 铰链表 ---------------------------- */

  function renderHingeTable() {
    const tbody = $('#hingeTable tbody');
    tbody.innerHTML = '';
    if (!state.model) return;
    const keptSet = state.solution && state.solution.status === 'ok' ? new Set(state.solution.kept) : null;
    for (const h of state.model.hinges) {
      const tr = document.createElement('tr');
      tr.dataset.hinge = h.id;
      if (h.id === state.selectedHinge) tr.classList.add('selected');
      const verdict = keptSet
        ? (keptSet.has(h.id) ? '<span class="tag keep">保留(折)</span>' : '<span class="tag cut">切开</span>')
        : '<span class="tag no">—</span>';
      tr.innerHTML = `<td class="num">${h.rank}</td>`
        + `<td class="id">${esc(h.id)}</td>`
        + `<td class="mono">${esc(h.a)}·${h.ea}</td>`
        + `<td class="mono">${esc(h.b)}·${h.eb}</td>`
        + `<td class="num">${h.cost}</td>`
        + `<td>${modeSelect(h)}</td>`
        + `<td>${verdict}</td>`;
      tr.addEventListener('click', (ev) => {
        if (ev.target.closest('select')) return;
        selectHinge(h.id);
      });
      tbody.appendChild(tr);
    }
  }

  function modeSelect(h) {
    const opts = H.MODES.map((m) => `<option value="${m}"${m === h.mode ? ' selected' : ''}>${modeLabel(m)}</option>`).join('');
    return `<select data-mode-for="${esc(h.id)}" aria-label="边 ${esc(h.id)} 模式">${opts}</select>`;
  }
  function modeLabel(m) { return m === 'free' ? '自由' : m === 'keep' ? '必留' : '必切'; }

  function selectHinge(id) {
    state.selectedHinge = id;
    $$('#hingeTable tbody tr').forEach((tr) => tr.classList.toggle('selected', tr.dataset.hinge === id));
    if (state.model && id) {
      const h = state.model.hingeById[id];
      if (h) {
        // 选中时切到「铰链」页
        switchTab('hinges');
      }
    }
    renderCanvas();
  }

  /* ---------------------------- 方片表 ---------------------------- */

  function renderFaceTable() {
    const tbody = $('#faceTable tbody');
    tbody.innerHTML = '';
    if (!state.model) return;
    const ok = state.solution && state.solution.status === 'ok';
    for (const id of state.model.faceIds) {
      const tr = document.createElement('tr');
      tr.dataset.face = id;
      if (ok) {
        const pl = state.solution.layout.placements.get(id);
        const c = state.solution.layout.cells.get(id);
        const par = state.solution.layout.parent.get(id);
        tr.innerHTML = `<td class="id">${esc(id)}</td>`
          + `<td class="num">${pl.d * 90}</td>`
          + `<td class="num">${c[0]}</td>`
          + `<td class="num">${c[1]}</td>`
          + `<td class="mono">${par ? esc(par) : '（根）'}</td>`;
      } else {
        tr.innerHTML = `<td class="id">${esc(id)}</td><td colspan="4" class="dim">未求解</td>`;
      }
      tr.addEventListener('click', () => { selectHinge(null); highlightFace(id); switchTab('faces'); });
      tbody.appendChild(tr);
    }
  }

  /* ---------------------------- 结果面板 ---------------------------- */

  function renderResult() {
    const body = $('#resultBody');
    if (!state.model) { body.innerHTML = '<p class="dim">先载入一个 JSON。</p>'; return; }
    if (!state.solution) { body.innerHTML = '<p class="dim">尚未求解。点右上「求解最优」。</p>'; return; }
    const s = state.solution;
    if (s.status !== 'ok') {
      const kindLabel = s.status === 'no-solution' ? '合法但无解' : '未完成';
      body.innerHTML = `<h3>${kindLabel}</h3><p class="msg">${esc(s.message || '')}</p>`
        + `<dl class="kv"><dt>候选树</dt><dd>${(s.search.leaves || 0).toLocaleString()}</dd>`
        + `<dt>访问节点</dt><dd>${(s.search.nodes || 0).toLocaleString()}</dd>`
        + `<dt>耗时</dt><dd>${s.search.elapsedMs || 0} ms</dd></dl>`;
      return;
    }
    const hinges = state.model.hinges;
    const keptSet = new Set(s.kept);
    const seq = hinges.slice()
      .sort((a, b) => a.rank - b.rank)
      .map((h) => `<span class="${keptSet.has(h.id) ? 'kept' : 'cut'}" title="${keptSet.has(h.id) ? '保留(折)' : '切开'} · 费用 ${h.cost}">${h.rank}·${esc(h.id)}</span>`)
      .join('');
    const bb = H.boundsOf(s.layout);
    body.innerHTML = `<h3>最优展开</h3>`
      + `<dl class="kv">`
      + `<dt>切割费</dt><dd>${s.cutCost}</dd>`
      + `<dt>保留边费</dt><dd>${s.keptCost}</dd>`
      + `<dt>占用范围</dt><dd>${bb.width} × ${bb.height} 格</dd>`
      + `<dt>候选树</dt><dd>${(s.search.leaves || 0).toLocaleString()}（合法 ${(s.search.validLeaves || 0).toLocaleString()}）</dd>`
      + `<dt>访问节点</dt><dd>${(s.search.nodes || 0).toLocaleString()}</dd>`
      + `<dt>求解耗时</dt><dd>${s.search.elapsedMs} ms</dd>`
      + `</dl>`
      + `<hr class="soft">`
      + `<h3>边编号序列（升序，用于同价决胜）</h3>`
      + `<div class="seq">${seq}</div>`
      + `<h3>保留边（按编号）</h3>`
      + `<div class="seq">${s.kept.map((id) => `<span class="kept">${state.model.hingeById[id].rank}·${esc(id)}</span>`).join('') || '<span>（无，单片面）</span>'}</div>`
      + `<h3>切开边</h3>`
      + `<div class="seq">${s.cut.map((id) => `<span class="cut">${state.model.hingeById[id].rank}·${esc(id)}</span>`).join('') || '<span>（无）</span>'}</div>`;
  }

  /* ------------------------------ 标签页 ------------------------------ */

  function switchTab(which) {
    const map = { hinges: ['tabHinges', 'paneHinges'], faces: ['tabFaces', 'paneFaces'], result: ['tabResult', 'paneResult'] };
    for (const k of Object.keys(map)) {
      const [tabId, paneId] = map[k];
      const on = k === which;
      $('#' + tabId).classList.toggle('active', on);
      $('#' + tabId).setAttribute('aria-selected', String(on));
      if (on) $('#' + paneId).removeAttribute('hidden');
      else $('#' + paneId).setAttribute('hidden', '');
    }
  }

  /* ------------------------------ 导出 ------------------------------ */

  function exportSvg() {
    if (!(state.solution && state.solution.status === 'ok')) return;
    const svg = H.buildSvg(state.model, state.solution, { square: 96 });
    download('hinged-panel-net.svg', svg, 'image/svg+xml');
  }

  function exportJson() {
    if (!(state.solution && state.solution.status === 'ok')) return;
    const json = H.buildLayoutJson(state.model, state.solution);
    download('hinged-panel-net-layout.json', JSON.stringify(json, null, 2), 'application/json');
  }

  /* ------------------------------ 事件 ------------------------------ */

  function bind() {
    $('#fileInput').addEventListener('change', async (ev) => {
      const f = ev.target.files && ev.target.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        let raw;
        try { raw = JSON.parse(text); } catch (e) {
          state.model = null; state.solution = null;
          setNotice('format', 'JSON 解析失败', esc(e.message));
          renderAll();
          return;
        }
        if (loadRaw(raw, '导入 · ' + f.name)) solveNow();
      } catch (e) {
        setNotice('format', '读取文件失败', esc(e.message));
      } finally {
        ev.target.value = '';
      }
    });
    $('#loadSample').addEventListener('click', loadSample);
    $('#loadWorst').addEventListener('click', () => {
      if (loadRaw(buildWorstCase(), '满额 18 片 / 26 候选')) solveNow();
    });
    $('#solveBtn').addEventListener('click', solveNow);

    $('#tabHinges').addEventListener('click', () => switchTab('hinges'));
    $('#tabFaces').addEventListener('click', () => switchTab('faces'));
    $('#tabResult').addEventListener('click', () => switchTab('result'));

    // 模式下拉
    $('#hingeTable').addEventListener('change', (ev) => {
      const sel = ev.target.closest('select[data-mode-for]');
      if (!sel || !state.model) return;
      const id = sel.getAttribute('data-mode-for');
      const h = state.model.hingeById[id];
      if (!h) return;
      h.mode = sel.value;
      // 模式改动后旧解失效
      state.solution = null;
      pill($('#solvePill'), '待重新求解', 'warn');
      renderAll();
      solveNow();
    });

    $('#allFree').addEventListener('click', () => {
      if (!state.model) return;
      for (const h of state.model.hinges) h.mode = 'free';
      state.solution = null;
      renderAll();
      solveNow();
    });
    $('#applyCost').addEventListener('click', () => {
      if (!state.model) return;
      const v = Number($('#bulkCost').value);
      if (!Number.isSafeInteger(v) || v < 0) { setNotice('format', '费用必须是 ≥0 的整数', ''); return; }
      for (const h of state.model.hinges) h.cost = v;
      state.solution = null;
      renderAll();
      solveNow();
    });

    const toggles = [
      ['toggleLabels', 'labels'], ['toggleNumbers', 'numbers'],
      ['toggleGrid', 'grid'], ['toggleCells', 'cells'],
    ];
    for (const [id, key] of toggles) {
      $('#' + id).addEventListener('click', (ev) => {
        state.show[key] = !state.show[key];
        ev.currentTarget.setAttribute('aria-pressed', String(state.show[key]));
        renderCanvas();
      });
    }

    $('#zoomIn').addEventListener('click', () => applyZoom(state.zoom * 1.2));
    $('#zoomOut').addEventListener('click', () => applyZoom(state.zoom / 1.2));
    $('#zoomFit').addEventListener('click', () => applyZoom(1));

    $('#exportSvg').addEventListener('click', exportSvg);
    $('#exportJson').addEventListener('click', exportJson);

    // 键盘：Esc 取消选中
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { selectHinge(null); }
    });
  }

  function applyZoom(z) {
    state.zoom = Math.max(0.4, Math.min(4, z));
    const svg = $('#net');
    const base = state.baseViewBox;
    if (!base) { $('#zoomLabel').textContent = Math.round(state.zoom * 100) + '%'; return; }
    const [bx, by, bw, bh] = base;
    const nw = bw / state.zoom, nh = bh / state.zoom;
    const cx = bx + bw / 2, cy = by + bh / 2;
    svg.setAttribute('viewBox', `${cx - nw / 2} ${cy - nh / 2} ${nw} ${nh}`);
    $('#zoomLabel').textContent = Math.round(state.zoom * 100) + '%';
  }

  /* ------------------------------ 启动 ------------------------------ */

  function boot() {
    bind();
    switchTab('hinges');
    // 首屏：优先 fetch 样例；失败用兜底
    loadSample();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
