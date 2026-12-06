/* 双机位贴色选面台 —— 页面应用逻辑（依赖 solver.js 的 window.SeamSolver） */
(function () {
  'use strict';
  const Solver = window.SeamSolver;

  /* ---------------- 全局状态 ---------------- */
  const state = {
    raw: null,          // 原始 JSON
    model: null,        // buildModel 结果
    locks: new Map(),   // 面号 -> 'A'|'B'（文件锁 + 页面锁合并）
    result: null,       // solve 结果
    selected: -1,       // 选中的面下标
    hover: -1,
    view: { scale: 1, tx: 0, ty: 0 },
    bounds: null,       // 投影包围盒
    page: 0,
    pageSize: 25,
    filter: 'all',
    search: '',
    filtered: [],       // 当前过滤后的面下标
    exportJson: '',
  };

  const $ = (id) => document.getElementById(id);
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  /* ---------------- 主题 ---------------- */
  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('seam-theme'); } catch (e) { /* ignore */ }
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.setAttribute('data-theme', saved);
    }
    $('themeToggle').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      const darkNow = cur ? cur === 'dark'
        : window.matchMedia('(prefers-color-scheme: dark)').matches;
      const next = darkNow ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('seam-theme', next); } catch (e) { /* ignore */ }
      draw();
    });
  }

  /* ---------------- Toast ---------------- */
  let toastTimer = null;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  /* ---------------- 数据导入 ---------------- */
  function loadData(text, sourceName) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      showImportBanner('danger', `JSON 解析失败：${e.message}`);
      return;
    }
    const v = Solver.validateCase(data);
    if (!v.ok) {
      showImportBanner('danger',
        `输入不合法，已拒绝载入（${v.errors.length} 处）`, v.errors.slice(0, 8));
      return;
    }
    state.raw = data;
    state.model = Solver.buildModel(data);
    state.locks = new Map(state.model.fileLocks);
    state.selected = -1;
    state.hover = -1;
    state.page = 0;
    state.search = '';
    $('searchId').value = '';
    state.filter = 'all';
    $('filterCam').value = 'all';
    computeBounds();
    fitView();
    rerunSolve();
    const warns = state.model.warnings || [];
    const parts = [`已载入 <b>${sourceName}</b>：${state.model.faces.length} 面、${data.vertices.length} 顶点、${state.model.seamEdges.length} 条接缝`];
    if (state.locks.size) parts.push(`文件内锁定 ${state.locks.size} 面`);
    showImportBanner(warns.length ? 'warn' : 'ok', parts.join('，'), warns.slice(0, 6));
    $('statsPanel').hidden = false;
    $('detailPanel').hidden = true;
    $('tablePanel').hidden = false;
    $('exportPanel').hidden = false;
  }

  function showImportBanner(kind, html, list) {
    const el = $('importBanner');
    el.hidden = false;
    el.className = `banner ${kind}`;
    el.innerHTML = `<div class="txt"><div>${html}</div>` +
      (list && list.length ? `<ul>${list.map((x) => `<li>${escapeHtml(String(x))}</li>`).join('')}</ul>` : '') +
      `</div>`;
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  /* ---------------- 求解与渲染编排 ---------------- */
  function rerunSolve() {
    const res = Solver.solve(state.model, state.locks);
    state.result = res;
    updateFiltered();
    renderStats();
    renderConflict();
    renderTable();
    renderDetail();
    renderExport();
    draw();
  }

  function renderStats() {
    const { model, result } = state;
    if (!result.ok) {
      $('stTotal').textContent = '冲突';
      $('stUnary').textContent = '–';
      $('stSeam').textContent = '–';
      $('stA').textContent = '–';
      $('stB').textContent = '–';
      $('stBlank').textContent = '–';
      return;
    }
    const exp = Solver.buildExport(model, result);
    const a = exp.faces.filter((r) => r.camera === 'A').length;
    const b = exp.faces.filter((r) => r.camera === 'B').length;
    const blank = exp.faces.filter((r) => r.camera === null).length;
    const sw = exp.faces.filter((r) => r.canSwitch).length;
    $('stTotal').textContent = fmt(result.totals.total);
    $('stUnary').textContent = fmt(result.totals.unary);
    $('stSeam').textContent = fmt(result.totals.seam);
    $('stA').textContent = fmt(a);
    $('stB').textContent = fmt(b);
    $('stBlank').textContent = `${fmt(blank)} / ${fmt(sw)}`;
  }

  function renderConflict() {
    const el = $('conflictBanner');
    const conflicts = state.result.conflicts || [];
    if (!conflicts.length) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.className = 'banner danger';
    el.innerHTML = `<div class="txt"><div><b>锁定冲突，已停止导出</b>（${conflicts.length} 面）</div>
      <ul>${conflicts.slice(0, 12).map((c) => `<li>面 ${c.id}：${escapeHtml(c.reason)}</li>`).join('')}</ul></div>`;
  }

  /* ---------------- 过滤 ---------------- */
  function updateFiltered() {
    const { model, result, locks } = state;
    const conflictIds = new Set((result.conflicts || []).map((c) => c.id));
    const q = state.search.trim();
    state.filtered = model.faces
      .map((f, i) => i)
      .filter((i) => {
        const f = model.faces[i];
        if (q && !String(f.id).includes(q)) return false;
        switch (state.filter) {
          case 'A': return result.assignment[i] === 0;
          case 'B': return result.assignment[i] === 1;
          case 'blank': return f.blank;
          case 'switch': return result.canSwitch[i] === 1;
          case 'locked': return locks.has(f.id);
          case 'conflict': return conflictIds.has(f.id);
          default: return true;
        }
      })
      .sort((i, j) => (model.faces[i].id < model.faces[j].id ? -1 : 1));
    const maxPage = Math.max(0, Math.ceil(state.filtered.length / state.pageSize) - 1);
    if (state.page > maxPage) state.page = maxPage;
  }

  function renderTable() {
    const { model, result, locks } = state;
    const tbody = $('faceRows');
    const start = state.page * state.pageSize;
    const rows = state.filtered.slice(start, start + state.pageSize);
    const conflictIds = new Set((result.conflicts || []).map((c) => c.id));
    tbody.innerHTML = rows.map((i) => {
      const f = model.faces[i];
      const a = result.assignment[i];
      const cam = a === 0 ? 'A' : a === 1 ? 'B' : null;
      const dot = cam === 'A' ? 'a' : cam === 'B' ? 'b' : 'blank';
      const camText = cam ? cam : '留空';
      const cost0 = f.cost[0] === null ? '—' : fmt(f.cost[0]);
      const cost1 = f.cost[1] === null ? '—' : fmt(f.cost[1]);
      const locked = locks.get(f.id);
      const conflict = conflictIds.has(f.id);
      return `<tr data-i="${i}" class="${state.selected === i ? 'selected' : ''}">
        <td><span class="mono">${f.id}</span>${conflict ? ' <span style="color:var(--danger)">⚠</span>' : ''}</td>
        <td><span class="cam-cell"><span class="cam-dot ${dot}"></span>${camText}</span></td>
        <td class="mono">${cost0} / ${cost1}</td>
        <td>${result.canSwitch[i] === 1 ? '<span class="pill switch">可换</span>' : ''}</td>
        <td>${locked ? `<span class="lock-glyph">🔒 ${locked}</span>` : ''}</td>
      </tr>`;
    }).join('');
    tbody.querySelectorAll('tr').forEach((tr) => {
      tr.addEventListener('click', () => selectFace(Number(tr.dataset.i), true));
    });
    const total = state.filtered.length;
    $('pageInfo').textContent = total ? `${start + 1}–${Math.min(start + state.pageSize, total)}` : '0';
    $('filterCount').textContent = `${fmt(total)} 面`;
    $('prevPage').disabled = state.page <= 0;
    $('nextPage').disabled = start + state.pageSize >= total;
  }

  /* ---------------- 选中面详情与锁定 ---------------- */
  function selectFace(i, reveal) {
    state.selected = i;
    renderDetail();
    renderTable();
    draw();
    if (reveal) {
      const panel = $('detailPanel');
      panel.hidden = false;
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function renderDetail() {
    const panel = $('detailPanel');
    const i = state.selected;
    if (i < 0 || !state.model) { panel.hidden = true; return; }
    panel.hidden = false;
    const { model, result, locks } = state;
    const f = model.faces[i];
    const a = result.assignment[i];
    const cam = a === 0 ? 'A' : a === 1 ? 'B' : null;
    const locked = locks.get(f.id);
    const conflictIds = new Set((result.conflicts || []).map((c) => c.id));
    const conflict = conflictIds.has(f.id);
    const rows = [
      ['面号 id', `<span class="mono">${f.id}</span>`],
      ['当前机位', cam ? `<span class="pill ${cam.toLowerCase()}">机位 ${cam}</span>` : '<span class="pill blank">留空</span>'],
      ['贴色代价 A', f.cost[0] === null ? '<span class="muted">不可见</span>' : `<span class="mono">${fmt(f.cost[0])}</span>`],
      ['贴色代价 B', f.cost[1] === null ? '<span class="muted">不可见</span>' : `<span class="mono">${fmt(f.cost[1])}</span>`],
      ['可换机位', result.canSwitch[i] === 1 ? '<span class="pill switch">是（存在同分最优解）</span>' : '否'],
      ['锁定状态', locked ? `🔒 锁到机位 ${locked}` : '未锁定'],
    ];
    $('faceDetail').innerHTML =
      (conflict ? `<div class="banner danger" style="margin-bottom:10px"><div class="txt">锁定冲突：${escapeHtml((result.conflicts.find((c) => c.id === f.id) || {}).reason || '')}</div></div>` : '') +
      rows.map(([k, val]) => `<div class="row"><span class="k">${k}</span><span class="val">${val}</span></div>`).join('');

    // 锁按钮可用性
    const lockABtn = $('lockA');
    const lockBBtn = $('lockB');
    lockABtn.disabled = f.blank || f.cost[0] === null;
    lockBBtn.disabled = f.blank || f.cost[1] === null;
    lockABtn.classList.toggle('locked', locked === 'A');
    lockBBtn.classList.toggle('locked', locked === 'B');
    lockABtn.textContent = locked === 'A' ? '✓ 已锁 A' : '锁 A';
    lockBBtn.textContent = locked === 'B' ? '✓ 已锁 B' : '锁 B';
    $('unlockFace').disabled = !locked;
  }

  function lockSelected(cam) {
    const i = state.selected;
    if (i < 0) return;
    const f = state.model.faces[i];
    if (f.blank) { toast('该面双路不可见，只能留空'); return; }
    if (cam === 'A' && f.cost[0] === null) { toast('机位 A 不可见，无法锁定'); return; }
    if (cam === 'B' && f.cost[1] === null) { toast('机位 B 不可见，无法锁定'); return; }
    if (state.locks.get(f.id) === cam) state.locks.delete(f.id); // 再点同机位 = 解锁
    else state.locks.set(f.id, cam);
    rerunSolve();
    toast(state.locks.has(f.id) ? `面 ${f.id} 已锁到机位 ${cam}` : `面 ${f.id} 已解锁`);
  }

  function unlockSelected() {
    const i = state.selected;
    if (i < 0) return;
    const f = state.model.faces[i];
    if (state.locks.delete(f.id)) {
      rerunSolve();
      toast(`面 ${f.id} 已解除锁定`);
    }
  }

  /* ---------------- 导出 ---------------- */
  function renderExport() {
    const { model, result } = state;
    if (!result.ok) {
      state.exportJson = '';
      $('exportPreview').textContent = '存在锁定冲突，导出已停止。请先在清单中筛出冲突面并解除或改锁。';
      $('copyExport').disabled = true;
      $('downloadExport').disabled = true;
      return;
    }
    $('copyExport').disabled = false;
    $('downloadExport').disabled = false;
    const exp = Solver.buildExport(model, result);
    state.exportJson = JSON.stringify(exp, null, 2);
    const preview = state.exportJson.length > 6000
      ? state.exportJson.slice(0, 6000) + '\n… （完整内容请复制或下载）'
      : state.exportJson;
    $('exportPreview').textContent = preview;
  }

  async function copyExport() {
    if (!state.exportJson) return;
    try {
      await navigator.clipboard.writeText(state.exportJson);
      toast('已复制导出 JSON');
    } catch (e) {
      // 回退：选中文本
      const box = $('exportPreview');
      const range = document.createRange();
      range.selectNodeContents(box);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      toast('剪贴板受限，已全选，请手动复制');
    }
  }

  function downloadExport() {
    if (!state.exportJson) return;
    const blob = new Blob([state.exportJson], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'camera-seam-assignment.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------------- 画布：投影与视图 ---------------- */
  const canvas = $('meshCanvas');
  const ctx = canvas.getContext('2d');
  let dpr = 1;

  function computeBounds() {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of state.model.vertices) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    if (!isFinite(minX)) { minX = 0; maxX = 1; minY = 0; maxY = 1; }
    if (maxX === minX) maxX = minX + 1;
    if (maxY === minY) maxY = minY + 1;
    state.bounds = { minX, maxX, minY, maxY };
  }

  function fitView() {
    if (!state.bounds) return;
    const stage = $('canvasStage');
    const w = stage.clientWidth || 800;
    const h = stage.clientHeight || 500;
    const b = state.bounds;
    const pad = 40;
    const sx = (w - pad * 2) / (b.maxX - b.minX);
    const sy = (h - pad * 2) / (b.maxY - b.minY);
    const scale = Math.min(sx, sy);
    state.view.scale = scale;
    // 居中
    const projW = (b.maxX - b.minX) * scale;
    const projH = (b.maxY - b.minY) * scale;
    state.view.tx = (w - projW) / 2 - b.minX * scale;
    state.view.ty = (h - projH) / 2 + b.maxY * scale; // Y 翻转
  }

  // 世界 XY -> 屏幕（Y 轴翻转，符合俯视投影习惯）
  function project(x, y) {
    return {
      x: x * state.view.scale + state.view.tx,
      y: -y * state.view.scale + state.view.ty,
    };
  }
  function unproject(sx, sy) {
    return {
      x: (sx - state.view.tx) / state.view.scale,
      y: -(sy - state.view.ty) / state.view.scale,
    };
  }

  function resizeCanvas() {
    const stage = $('canvasStage');
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }

  function faceColor(i) {
    const f = state.model.faces[i];
    const a = state.result.assignment[i];
    if (f.blank) return cssVar('--blank-soft');
    return a === 0 ? cssVar('--cam-a-soft') : cssVar('--cam-b-soft');
  }

  function draw() {
    if (!state.model) { drawEmpty(); return; }
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);
    const { model, result } = state;

    // 1. 面
    for (let i = 0; i < model.faces.length; i++) {
      const f = model.faces[i];
      const pts = f.v.map((vi) => {
        const p = model.vertices[vi];
        return project(p[0], p[1]);
      });
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[1].x, pts[1].y);
      ctx.lineTo(pts[2].x, pts[2].y);
      ctx.closePath();
      ctx.fillStyle = faceColor(i);
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = cssVar('--line-strong');
      ctx.stroke();
    }

    // 2. 接缝（异机相邻）
    if ($('showSeams').checked) {
      ctx.lineCap = 'round';
      for (const e of model.seamEdges) {
        const la = result.assignment[e.fi];
        const lb = result.assignment[e.fj];
        if (la < 0 || lb < 0 || la === lb) continue;
        const p1 = project(model.vertices[e.u][0], model.vertices[e.u][1]);
        const p2 = project(model.vertices[e.v][0], model.vertices[e.v][1]);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.lineWidth = 3;
        ctx.strokeStyle = cssVar('--seam');
        ctx.stroke();
      }
    }

    // 3. 可换面描边
    if ($('showSwitch').checked) {
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = cssVar('--seam');
      for (let i = 0; i < model.faces.length; i++) {
        if (result.canSwitch[i] !== 1) continue;
        const f = model.faces[i];
        const pts = f.v.map((vi) => {
          const p = model.vertices[vi];
          return project(p[0], p[1]);
        });
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.lineTo(pts[2].x, pts[2].y);
        ctx.closePath();
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    // 4. 锁定徽记
    for (const [id, cam] of state.locks) {
      const i = model.idToIndex.get(id);
      if (i === undefined) continue;
      drawLockBadge(i, cam);
    }

    // 5. 悬停 / 选中高亮
    if (state.hover >= 0 && state.hover !== state.selected) outlineFace(state.hover, cssVar('--fg-faint'), 1.5);
    if (state.selected >= 0) outlineFace(state.selected, cssVar('--accent'), 2.5);

    // 6. 面号标签
    if ($('showLabels').checked) drawLabels();
  }

  function outlineFace(i, color, width) {
    const f = state.model.faces[i];
    const pts = f.v.map((vi) => {
      const p = state.model.vertices[vi];
      return project(p[0], p[1]);
    });
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.closePath();
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  function faceCentroid(i) {
    const f = state.model.faces[i];
    let sx = 0, sy = 0;
    for (const vi of f.v) {
      const p = state.model.vertices[vi];
      sx += p[0]; sy += p[1];
    }
    return project(sx / 3, sy / 3);
  }

  function drawLockBadge(i, cam) {
    const c = faceCentroid(i);
    ctx.beginPath();
    ctx.arc(c.x, c.y - 11, 7, 0, Math.PI * 2);
    ctx.fillStyle = cssVar('--fg');
    ctx.fill();
    ctx.fillStyle = cssVar('--bg');
    ctx.font = '600 9px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(cam, c.x, c.y - 10.5);
  }

  function drawLabels() {
    const { model } = state;
    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < model.faces.length; i++) {
      const c = faceCentroid(i);
      ctx.fillStyle = cssVar('--fg');
      ctx.fillText(String(model.faces[i].id), c.x, c.y);
    }
  }

  function drawEmpty() {
    const w = canvas.clientWidth || 800;
    const h = canvas.clientHeight || 400;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = cssVar('--fg-faint');
    ctx.font = '500 14px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('载入案例后在此显示模型 XY 投影', w / 2, h / 2);
  }

  /* ---------------- 画布交互：命中、缩放、平移 ---------------- */
  function pointInFace(sx, sy, i) {
    const f = state.model.faces[i];
    const pts = f.v.map((vi) => {
      const p = state.model.vertices[vi];
      return project(p[0], p[1]);
    });
    return pointInTriangle(sx, sy, pts[0], pts[1], pts[2]);
  }

  function pointInTriangle(px, py, a, b, c) {
    const d1 = sign(px, py, a, b);
    const d2 = sign(px, py, b, c);
    const d3 = sign(px, py, c, a);
    const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
    const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(hasNeg && hasPos);
  }
  function sign(px, py, a, b) {
    return (px - b.x) * (a.y - b.y) - (a.x - b.x) * (py - b.y);
  }

  function hitTest(sx, sy) {
    const { model } = state;
    // 逆序：后画的在上
    for (let i = model.faces.length - 1; i >= 0; i--) {
      if (pointInFace(sx, sy, i)) return i;
    }
    return -1;
  }

  function canvasPos(evt) {
    const rect = canvas.getBoundingClientRect();
    return { x: evt.clientX - rect.left, y: evt.clientY - rect.top };
  }

  let dragging = false;
  let dragMoved = false;
  let dragStart = null;
  let panStart = null;

  canvas.addEventListener('pointerdown', (evt) => {
    if (!state.model) return;
    canvas.setPointerCapture(evt.pointerId);
    const p = canvasPos(evt);
    dragging = true;
    dragMoved = false;
    dragStart = p;
    panStart = { tx: state.view.tx, ty: state.view.ty };
  });

  canvas.addEventListener('pointermove', (evt) => {
    if (!state.model) return;
    const p = canvasPos(evt);
    if (dragging) {
      const dx = p.x - dragStart.x;
      const dy = p.y - dragStart.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) dragMoved = true;
      state.view.tx = panStart.tx + dx;
      state.view.ty = panStart.ty + dy;
      hideTooltip();
      draw();
      return;
    }
    const i = hitTest(p.x, p.y);
    if (i !== state.hover) {
      state.hover = i;
      draw();
    }
    if (i >= 0) showTooltip(p.x, p.y, i);
    else hideTooltip();
  });

  canvas.addEventListener('pointerup', (evt) => {
    if (!state.model) return;
    const p = canvasPos(evt);
    if (dragging && !dragMoved) {
      const i = hitTest(p.x, p.y);
      if (i >= 0) selectFace(i, true);
    }
    dragging = false;
  });

  canvas.addEventListener('pointerleave', () => {
    state.hover = -1;
    hideTooltip();
    draw();
  });

  canvas.addEventListener('wheel', (evt) => {
    if (!state.model) return;
    evt.preventDefault();
    const p = canvasPos(evt);
    const before = unproject(p.x, p.y);
    const factor = Math.exp(-evt.deltaY * 0.0012);
    const newScale = Math.min(40, Math.max(0.02, state.view.scale * factor));
    state.view.scale = newScale;
    // 以光标为锚点缩放
    state.view.tx = p.x - before.x * newScale;
    state.view.ty = p.y + before.y * newScale;
    draw();
  }, { passive: false });

  function showTooltip(x, y, i) {
    const { model, result, locks } = state;
    const f = model.faces[i];
    const a = result.assignment[i];
    const cam = a === 0 ? 'A' : a === 1 ? 'B' : '留空';
    const c0 = f.cost[0] === null ? '不可见' : fmt(f.cost[0]);
    const c1 = f.cost[1] === null ? '不可见' : fmt(f.cost[1]);
    const lock = locks.has(f.id) ? ` · 锁${locks.get(f.id)}` : '';
    const sw = result.canSwitch[i] === 1 ? ' · 可换' : '';
    const tt = $('tooltip');
    tt.innerHTML =
      `<div class="tt-id">面 ${f.id}${lock}${sw}</div>` +
      `<div class="tt-row"><span>机位</span><span>${cam}</span></div>` +
      `<div class="tt-row"><span>代价 A</span><span>${c0}</span></div>` +
      `<div class="tt-row"><span>代价 B</span><span>${c1}</span></div>`;
    tt.style.display = 'block';
    const stage = $('canvasStage').getBoundingClientRect();
    let tx = x + 14;
    let ty = y + 14;
    if (tx + tt.offsetWidth > stage.width) tx = x - tt.offsetWidth - 10;
    if (ty + tt.offsetHeight > stage.height) ty = y - tt.offsetHeight - 10;
    tt.style.left = tx + 'px';
    tt.style.top = ty + 'px';
  }
  function hideTooltip() { $('tooltip').style.display = 'none'; }

  /* ---------------- 数字格式化 ---------------- */
  function fmt(n) {
    return Number(n).toLocaleString('en-US');
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    $('loadSample').addEventListener('click', async () => {
      try {
        const resp = await fetch('sample-cases.json');
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const text = await resp.text();
        loadData(text, '样例 camera-seam-cases.json');
        toast('已载入样例');
      } catch (e) {
        showImportBanner('danger', `载入样例失败：${e.message}。可改用「选择 JSON 文件」。`);
      }
    });

    $('pickFile').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (evt) => {
      const file = evt.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => loadData(String(reader.result), file.name);
      reader.readAsText(file);
      evt.target.value = '';
    });

    const stage = $('canvasStage');
    const drop = $('dropHint');
    ['dragover', 'dragenter'].forEach((ev) =>
      stage.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach((ev) =>
      stage.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('drag'); }));
    stage.addEventListener('drop', (e) => {
      const file = e.dataTransfer.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => loadData(String(reader.result), file.name);
      reader.readAsText(file);
    });

    $('lockA').addEventListener('click', () => lockSelected('A'));
    $('lockB').addEventListener('click', () => lockSelected('B'));
    $('unlockFace').addEventListener('click', unlockSelected);

    $('filterCam').addEventListener('change', (e) => {
      state.filter = e.target.value; state.page = 0; updateFiltered(); renderTable();
    });
    $('searchId').addEventListener('input', (e) => {
      state.search = e.target.value.replace(/[^0-9-]/g, ''); state.page = 0; updateFiltered(); renderTable();
    });
    $('prevPage').addEventListener('click', () => { if (state.page > 0) { state.page--; renderTable(); } });
    $('nextPage').addEventListener('click', () => { state.page++; renderTable(); });

    $('copyExport').addEventListener('click', copyExport);
    $('downloadExport').addEventListener('click', downloadExport);

    $('fitView').addEventListener('click', () => { fitView(); draw(); });
    ['showSeams', 'showLabels', 'showSwitch'].forEach((id) =>
      $(id).addEventListener('change', draw));

    window.addEventListener('resize', () => { if (state.model) { fitView(); resizeCanvas(); } });
  }

  /* ---------------- 启动 ---------------- */
  function start() {
    initTheme();
    bindEvents();
    resizeCanvas();
    // 自动尝试载入同目录样例，使首屏即处于工作状态
    fetch('sample-cases.json')
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error('no sample'))))
      .then((text) => loadData(text, '样例 camera-seam-cases.json'))
      .catch(() => { /* 无样例时停留在空状态 */ });
  }

  if (window.claude && window.claude.hot && window.claude.hot.ready) {
    window.claude.hot.ready(start);
  } else {
    start();
  }
})();
