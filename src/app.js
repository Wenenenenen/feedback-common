/*
 * 封路改道校验台 —— 前端控制器（原生 JS，无框架、无外部依赖）
 * 依赖：src/engine.js（window.TrailEngine）、src/sample-data.js（window.TRAIL_SAMPLE）
 */
(function () {
  'use strict';
  const E = window.TrailEngine;
  if (!E) {
    document.body.innerHTML = '<p style="padding:24px">引擎 src/engine.js 未能加载。</p>';
    return;
  }

  const LANE_CONTROL_GAP_PX = 26; // 平行路段车道曲线控制点间距（弧中点实际偏移约一半）
  const HIT_PX = 9;

  const $ = (id) => document.getElementById(id);
  const els = {
    fileInput: $('fileInput'), loadSampleBtn: $('loadSampleBtn'), intakeNote: $('intakeNote'),
    errorBanner: $('errorBanner'), errorText: $('errorText'),
    startSelect: $('startSelect'), endSelect: $('endSelect'), recomputeBtn: $('recomputeBtn'),
    themeToggle: $('themeToggle'), themeLabel: $('themeLabel'),
    statBaselineCost: $('statBaselineCost'), statBaselineIds: $('statBaselineIds'),
    statBaselineSegments: $('statBaselineSegments'), statRows: $('statRows'),
    statUnreachable: $('statUnreachable'), statMs: $('statMs'),
    mapStage: $('mapStage'), mapCanvas: $('mapCanvas'), mapSvg: $('mapSvg'),
    screenLayer: $('screenLayer'), mapTooltip: $('mapTooltip'), mapEmpty: $('mapEmpty'),
    zoomInBtn: $('zoomInBtn'), zoomOutBtn: $('zoomOutBtn'), fitBtn: $('fitBtn'),
    tableCount: $('tableCount'), rowTbody: $('rowTbody'), rowFilter: $('rowFilter'),
    rowSearch: $('rowSearch'), tableWrap: $('tableWrap'),
    detailCard: $('detailCard'), detailBadge: $('detailBadge'), detailEmpty: $('detailEmpty'),
    detailBody: $('detailBody'),
    dClosed: $('dClosed'), dPos: $('dPos'), dCost: $('dCost'), dDelta: $('dDelta'),
    dLeave: $('dLeave'), dRejoin: $('dRejoin'), dRouteList: $('dRouteList'), dNote: $('dNote'),
  };

  const state = {
    model: null,
    analysis: null,
    result: null,
    selectedRid: null,
    detour: null,
    view: null,          // {k, ox, oy} 世界坐标(笛卡尔 y 向上) -> CSS 像素
    lanes: new Map(),    // rid -> { ord, count }
    theme: 'light',
    hoverRid: null,
    rafPending: false,
    tooltipPos: null,
  };

  /* ---------------- 小工具 ---------------- */

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  const r1 = (v) => Math.round(v * 10) / 10;
  const fmtInt = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—');

  function showError(msg) {
    els.errorBanner.hidden = false;
    els.errorText.textContent = msg;
    els.intakeNote.textContent = '导入失败，已保留当前结果：' + msg;
    els.intakeNote.className = 'intake-note err';
  }
  function clearError() {
    els.errorBanner.hidden = true;
    els.errorText.textContent = '';
  }

  /* ---------------- 主题 ---------------- */

  function readCanvasColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      baseRoad: cs.getPropertyValue('--base-road').trim() || '#b3c0cf',
      nodeFill: cs.getPropertyValue('--surface').trim() || '#ffffff',
      nodeStroke: cs.getPropertyValue('--base-road-strong').trim() || '#93a3b6',
    };
  }
  let canvasColors = readCanvasColors();

  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.dataset.theme = theme;
    els.themeLabel.textContent = theme === 'dark' ? '浅色' : '深色';
    canvasColors = readCanvasColors();
    try { localStorage.setItem('trail-closure-theme', theme); } catch (_) { /* 隐私模式忽略 */ }
    scheduleRender();
  }
  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('trail-closure-theme'); } catch (_) { /* ignore */ }
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved === 'light' || saved === 'dark' ? saved : (prefersDark ? 'dark' : 'light'));
  }
  els.themeToggle.addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'));

  /* ---------------- 数据载入与端点 ---------------- */

  function buildLaneInfo(model) {
    const groups = new Map();
    for (const road of model.roads) {
      const key = road.a < road.b ? road.a + '_' + road.b : road.b + '_' + road.a;
      let g = groups.get(key);
      if (!g) { g = []; groups.set(key, g); }
      g.push(road.rid);
    }
    const lanes = new Map();
    for (const rids of groups.values()) {
      rids.sort((x, y) => x - y); // rid 即记录顺序，确定性
      const count = rids.length;
      rids.forEach((rid, ord) => lanes.set(rid, { ord, count }));
    }
    return lanes;
  }

  function commitModel(model, analysis, sourceLabel) {
    state.model = model;
    state.analysis = analysis;
    state.result = analysis;
    state.selectedRid = null;
    state.detour = null;
    state.lanes = buildLaneInfo(model);
    clearError();

    // 起终点下拉（值用节点下标，稳定）
    const opts = model.nodes.map((nd) =>
      `<option value="${nd.idx}">${esc(nd.id)}</option>`).join('');
    els.startSelect.innerHTML = opts;
    els.endSelect.innerHTML = opts;
    els.startSelect.value = String(analysis.sIdx);
    els.endSelect.value = String(analysis.tIdx);
    els.startSelect.disabled = false;
    els.endSelect.disabled = false;
    els.recomputeBtn.disabled = false;

    els.intakeNote.textContent =
      `${sourceLabel}：${model.nodes.length.toLocaleString('zh-CN')} 路点 / ${model.roads.length.toLocaleString('zh-CN')} 路段` +
      (model.missingXY ? `；${model.missingXY} 个路点缺少坐标，已自动布局` : '') +
      (model.duplicateRoadIds.length ? `；注意 ${model.duplicateRoadIds.length} 个路段编号重复` : '');
    els.intakeNote.className = 'intake-note ok';

    renderStats();
    renderTable();
    renderDetailEmpty();
    fitView();
  }

  function loadData(data, sourceLabel) {
    // 先完整解析+计算，成功后才替换状态，保证失败时保留旧结果
    const model = E.normalizeGraph(data);
    const analysis = E.analyzeModel(model);
    commitModel(model, analysis, sourceLabel || '已导入数据');
    return analysis;
  }

  function loadJSONText(text, sourceLabel) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      showError('JSON 解析失败：' + err.message);
      return null;
    }
    try {
      return loadData(data, sourceLabel);
    } catch (err) {
      showError(err.message || String(err));
      return null;
    }
  }

  async function handleFile(file) {
    if (!file) return;
    try {
      const text = await file.text();
      loadJSONText(text, `已导入 ${file.name}`);
    } catch (err) {
      showError('读取文件失败：' + (err.message || err));
    }
  }

  els.fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    handleFile(file).finally(() => { els.fileInput.value = ''; });
  });
  els.loadSampleBtn.addEventListener('click', () => {
    if (window.TRAIL_SAMPLE) {
      try { loadData(window.TRAIL_SAMPLE, '已载入内置样例（与 samples/trail-closure-detours.json 一致）'); }
      catch (err) { showError(err.message || String(err)); }
    } else {
      showError('内置样例数据 src/sample-data.js 未加载');
    }
  });

  // 拖放 JSON 到页面
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file && /\.json$/i.test(file.name)) handleFile(file);
  });

  function applyEndpoints() {
    if (!state.model) return;
    const sIdx = Number(els.startSelect.value);
    const tIdx = Number(els.endSelect.value);
    try {
      const analysis = E.analyzeModel(state.model, {
        startId: state.model.nodes[sIdx].id,
        endId: state.model.nodes[tIdx].id,
      });
      state.analysis = analysis;
      state.result = analysis;
      state.selectedRid = null;
      state.detour = null;
      renderStats();
      renderTable();
      renderDetailEmpty();
      fitView();
    } catch (err) {
      showError(err.message || String(err));
    }
  }
  els.startSelect.addEventListener('change', applyEndpoints);
  els.endSelect.addEventListener('change', applyEndpoints);
  els.recomputeBtn.addEventListener('click', applyEndpoints);

  /* ---------------- 指标卡 ---------------- */

  function idPreview(ids) {
    if (!ids || !ids.length) return '—';
    const s = ids.map((x) => String(x));
    if (s.length <= 12) return '编号序列 [' + s.join(', ') + ']';
    return `编号序列 [${s.slice(0, 6).join(', ')} … ${s.slice(-4).join(', ')}] 共 ${s.length} 段`;
  }

  function renderStats() {
    const a = state.analysis;
    if (!a) return;
    if (!a.reachable || !a.baseline) {
      els.statBaselineCost.textContent = '不可达';
      els.statBaselineCost.className = 'stat-value is-bad small';
      els.statBaselineIds.textContent = '所选起终点在当前路网中无路径';
      els.statBaselineSegments.textContent = '—';
    } else if (a.sameEndpoint) {
      els.statBaselineCost.textContent = '0';
      els.statBaselineCost.className = 'stat-value is-good';
      els.statBaselineIds.textContent = '起点与终点相同';
      els.statBaselineSegments.textContent = '0';
    } else {
      els.statBaselineCost.textContent = fmtInt(a.baseline.cost);
      els.statBaselineCost.className = 'stat-value is-good';
      els.statBaselineIds.textContent = idPreview(a.baseline.roadIds);
      els.statBaselineSegments.textContent = fmtInt(a.baseline.rids.length);
    }
    els.statRows.textContent = fmtInt(a.rows.length);
    els.statUnreachable.textContent = fmtInt(a.unreachableCount);
    els.statUnreachable.className = 'stat-value' + (a.unreachableCount > 0 ? ' is-bad' : '');
    const ms = a.meta && a.meta.totalMs != null ? a.meta.totalMs : null;
    els.statMs.textContent = ms == null ? '—' : (ms > 0 && ms < 1 ? '<1 ms' : Math.round(ms) + ' ms');
    els.statMs.className = 'stat-value' + (ms != null && ms < 8000 ? ' is-good' : ' is-bad');
  }

  /* ---------------- 费用表（小表全量；大表虚拟滚动，完整数据在 state.analysis.rows） ---------------- */

  const TABLE_ROW_H = 52; // 与 CSS 中 tr[data-rid] 固定行高一致
  const VIRTUAL_THRESHOLD = 200; // 不超过此行数时全部渲染（验收小场景 DOM 即全量）
  let tableRows = [];
  let tableScrollRaf = 0;

  function rowHtml(row) {
    const c = row.closure;
    const stateCls = row.reachable ? 'reachable' : 'unreachable';
    const selectedCls = state.selectedRid === row.closureRid ? ' selected' : '';
    const badge = row.reachable
      ? '<span class="badge badge-ok">可绕行</span>'
      : '<span class="badge badge-bad">不可达</span>';
    const cost = row.reachable ? fmtInt(row.cost) : '—';
    const delta = row.reachable ? (row.delta > 0 ? '+' + fmtInt(row.delta) : '0') : '—';
    const hay = `${row.closureId} ${c.aId} ${c.bId} ${c.cost}`.toLowerCase();
    return `<tr data-rid="${row.closureRid}" data-id="${esc(String(row.closureId))}" data-state="${stateCls}" data-hay="${esc(hay)}" class="${selectedCls.trim()}" tabindex="0" aria-label="封闭路段 ${esc(String(row.closureId))}：${esc(c.aId)} 到 ${esc(c.bId)}，单封费用 ${row.reachable ? fmtInt(row.cost) : '不可达'}">
        <td class="col-pos">${row.pos + 1}</td>
        <td class="col-road"><div class="road-cell">
          <span class="road-id">路段 #${esc(String(row.closureId))}<em class="road-cost-tag">费用 ${fmtInt(c.cost)}</em></span>
          <span class="road-endpoints">${esc(c.aId)} → ${esc(c.bId)}</span>
        </div></td>
        <td class="col-cost">${cost}</td>
        <td class="col-delta">${delta}</td>
        <td class="col-state">${badge}</td>
      </tr>`;
  }

  function placeholderHtml(msg) {
    return `<tr class="table-placeholder"><td colspan="5">${esc(msg)}</td></tr>`;
  }

  function computeFilteredRows() {
    const a = state.analysis;
    if (!a) return [];
    const q = els.rowSearch.value.trim().toLowerCase();
    const f = els.rowFilter.value;
    return a.rows.filter((row) => {
      if (q) {
        const hay = `${row.closureId} ${row.closure.aId} ${row.closure.bId} ${row.closure.cost}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (f === 'reachable' && !row.reachable) return false;
      if (f === 'unreachable' && row.reachable) return false;
      if (f === 'selected' && row.closureRid !== state.selectedRid) return false;
      return true;
    });
  }

  function renderTableWindow() {
    const total = tableRows.length;
    const a = state.analysis;
    if (!a || !a.rows.length) {
      els.rowTbody.innerHTML = placeholderHtml(
        a && a.reachable === false
          ? '所选起终点之间不可达，没有基线可逐段封闭。请更换起终点或导入连通路网。'
          : '导入数据后，这里会列出基线上的每一条路段；点击任意一行查看改道线路。');
      return;
    }
    if (total === 0) {
      els.rowTbody.innerHTML = placeholderHtml('没有符合筛选条件的行。');
      return;
    }
    if (total <= VIRTUAL_THRESHOLD) {
      els.rowTbody.innerHTML = tableRows.map(rowHtml).join('');
      return;
    }
    const scrollTop = els.tableWrap.scrollTop || 0;
    const viewH = els.tableWrap.clientHeight || 420;
    const start = Math.max(0, Math.floor(scrollTop / TABLE_ROW_H) - 2);
    const perView = Math.ceil(viewH / TABLE_ROW_H) + 4;
    const end = Math.min(total, start + perView);
    const topH = start * TABLE_ROW_H;
    const bottomH = (total - end) * TABLE_ROW_H;
    let html = `<tr class="v-spacer" aria-hidden="true"><td colspan="5" style="height:${topH}px"></td></tr>`;
    for (let i = start; i < end; i++) html += rowHtml(tableRows[i]);
    html += `<tr class="v-spacer" aria-hidden="true"><td colspan="5" style="height:${bottomH}px"></td></tr>`;
    els.rowTbody.innerHTML = html;
  }

  function renderTable() {
    const a = state.analysis;
    els.rowSearch.value = '';
    els.rowFilter.value = 'all';
    tableRows = a ? a.rows.slice() : [];
    const n = a ? a.rows.length : 0;
    els.tableCount.textContent = n > VIRTUAL_THRESHOLD ? `${n} 行 · 虚拟滚动` : `${n} 行`;
    els.tableWrap.scrollTop = 0;
    renderTableWindow();
  }

  function refreshTableView(resetScroll) {
    tableRows = computeFilteredRows();
    if (resetScroll) els.tableWrap.scrollTop = 0;
    renderTableWindow();
  }

  // 选中某行时保证它在当前过滤结果与虚拟窗口中（API / 地图点选远端行也能定位）
  function revealRow(rid) {
    if (!tableRows.some((r) => r.closureRid === rid)) {
      els.rowSearch.value = '';
      els.rowFilter.value = 'all';
      tableRows = state.analysis.rows.slice();
    }
    const idx = tableRows.findIndex((r) => r.closureRid === rid);
    if (idx >= 0 && tableRows.length > VIRTUAL_THRESHOLD) {
      const viewH = els.tableWrap.clientHeight || 420;
      const top = idx * TABLE_ROW_H;
      const st = els.tableWrap.scrollTop;
      if (top < st || top > st + viewH - TABLE_ROW_H) {
        els.tableWrap.scrollTop = Math.max(0, top - viewH * 0.35);
      }
    }
    renderTableWindow();
  }

  els.tableWrap.addEventListener('scroll', () => {
    if (tableScrollRaf) return;
    tableScrollRaf = requestAnimationFrame(() => { tableScrollRaf = 0; renderTableWindow(); });
  }, { passive: true });

  els.rowSearch.addEventListener('input', () => {
    clearTimeout(els.rowSearch._t);
    els.rowSearch._t = setTimeout(() => refreshTableView(true), 120);
  });
  els.rowFilter.addEventListener('change', () => refreshTableView(true));

  els.rowTbody.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-rid]');
    if (!tr) return;
    selectRow(Number(tr.dataset.rid), { scrollOnMobile: true });
  });
  els.rowTbody.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const tr = e.target.closest('tr[data-rid]');
    if (!tr) return;
    e.preventDefault();
    selectRow(Number(tr.dataset.rid), { scrollOnMobile: false });
  });

  /* ---------------- 选中行 / 详情 ---------------- */

  function renderDetailEmpty() {
    els.detailEmpty.hidden = false;
    els.detailBody.hidden = true;
    els.detailBadge.hidden = true;
    els.detailBadge.textContent = '';
  }

  function selectRow(rid, opts) {
    if (!state.model || !state.analysis || !state.analysis.rows.length) return null;
    const row = state.analysis.rows.find((r) => r.closureRid === rid);
    if (!row) return null;
    const detour = E.computeDetour(state.model, state.analysis, rid);
    state.selectedRid = rid;
    state.detour = detour;

    revealRow(rid);
    renderDetail(row, detour);
    maybeFocusSelection(row, detour);
    scheduleRender();

    if (opts && opts.scrollOnMobile && window.matchMedia('(max-width: 640px)').matches) {
      els.detailCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return detour;
  }

  function renderDetail(row, d) {
    const a = state.analysis;
    const c = row.closure;
    els.detailEmpty.hidden = true;
    els.detailBody.hidden = false;
    els.detailBadge.hidden = false;
    if (d.reachable) {
      els.detailBadge.className = 'badge badge-ok';
      els.detailBadge.textContent = `可达 · 改道费用 ${fmtInt(d.cost)}`;
    } else {
      els.detailBadge.className = 'badge badge-bad';
      els.detailBadge.textContent = '不可达';
    }
    els.dClosed.textContent = `#${String(row.closureId)}（${c.aId} → ${c.bId}，费用 ${fmtInt(c.cost)}）`;
    els.dPos.textContent = `第 ${row.pos + 1} / ${a.baseline.rids.length} 段`;
    els.dCost.textContent = d.reachable ? fmtInt(d.cost) : '不可达';
    els.dCost.style.color = d.reachable ? '' : 'var(--closed)';
    els.dDelta.textContent = d.reachable
      ? `+${fmtInt(row.delta)}（基线 ${fmtInt(a.baseline.cost)}）`
      : '—';
    els.dLeave.textContent = d.reachable ? `${d.leave.nodeId}（基线第 ${d.leave.baselinePos} 个顶点）` : '无（断连）';
    els.dRejoin.textContent = d.rejoin
      ? `${d.rejoin.nodeId}（基线第 ${d.rejoin.baselinePos} 个顶点）`
      : '无（断连）';

    if (d.reachable) {
      const tagOf = (e) => e.part === 'middle'
        ? '<span class="part-tag part-middle">改道段</span>'
        : (e.part === 'prefix' ? '<span class="part-tag part-prefix">基线前缀</span>'
          : '<span class="part-tag part-suffix">基线后缀</span>');
      els.dRouteList.innerHTML = d.edges.map((e) => `
        <li>
          <span class="seq">${e.seq}</span>
          <span class="rid">#${esc(String(e.id))}</span>
          <span class="ep">${esc(e.aId)} → ${esc(e.bId)}</span>
          <span class="cost">${fmtInt(e.cost)}</span>
          ${tagOf(e)}
        </li>`).join('');
      els.dNote.className = 'detail-note';
      els.dNote.textContent =
        `已在仅封闭实体路段 #${String(row.closureId)} 的图上，按“总费用优先、同费按路段编号序列字典序”重算：` +
        `改道共 ${d.edges.length} 段，其中 ${d.prefixCount} 段沿用基线前缀、${d.suffixCount} 段沿用基线后缀；` +
        `点击地图可查看橙色改道与红叉封闭段。`;
    } else {
      els.dRouteList.innerHTML = '';
      els.dNote.className = 'detail-note warn';
      els.dNote.textContent =
        `封闭实体路段 #${String(row.closureId)}（${c.aId} → ${c.bId}）后，起点 ${a.startId} 与终点 ${a.endId} 之间不存在任何路径` +
        `（平行路段与所有侧路均无法绕回），按规则记为不可达。`;
    }
  }

  /* 大图选中行时把视图缩放到“封闭段 + 实际改道中段 + 离开/回接点”的局部范围。
     注意不能用整条改道顶点序列——平行替代边与基线端点相同，会把共享的整条链带进包围盒。 */
  function maybeFocusSelection(row, d) {
    if (!state.model || state.model.nodes.length <= 80) return;
    const m = state.model;
    const pts = [];
    const closedRoad = m.roads[row.closureRid];
    pts.push(m.nodes[closedRoad.a], m.nodes[closedRoad.b]);
    if (d && d.reachable) {
      pts.push(m.nodes[d.leave.nodeIdx], m.nodes[d.rejoin.nodeIdx]);
      for (const e of d.edges) {
        if (e.part === 'middle') {
          const er = m.roads[e.rid];
          pts.push(m.nodes[er.a], m.nodes[er.b]);
        }
      }
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const nd of pts) {
      if (nd.x < minX) minX = nd.x; if (nd.x > maxX) maxX = nd.x;
      if (nd.y < minY) minY = nd.y; if (nd.y > maxY) maxY = nd.y;
    }
    const bw = maxX - minX;
    const bh = maxY - minY;
    const padX = Math.max(bw * 0.7, 1.5);
    const padY = Math.max(bh * 0.7, 1.0);
    fitView({ minX: minX - padX, maxX: maxX + padX, minY: minY - padY, maxY: maxY + padY });
  }

  /* ---------------- 地图坐标与视图 ---------------- */

  function stageSize() {
    return { w: els.mapStage.clientWidth || 800, h: els.mapStage.clientHeight || 500 };
  }

  function w2s(x, y) {
    const v = state.view;
    return [v.ox + x * v.k, v.oy - y * v.k]; // 笛卡尔 y 向上 → 屏幕 y 向下
  }

  function resizeCanvas() {
    const { w, h } = stageSize();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (els.mapCanvas.width !== cw || els.mapCanvas.height !== ch) {
      els.mapCanvas.width = cw;
      els.mapCanvas.height = ch;
    }
    return { w, h, dpr };
  }

  function fitView(bbox) {
    const { w, h } = resizeCanvas();
    const m = state.model;
    let minX, maxX, minY, maxY;
    if (bbox) {
      ({ minX, maxX, minY, maxY } = bbox);
    } else if (m) {
      minX = Infinity; maxX = -Infinity; minY = Infinity; maxY = -Infinity;
      for (const nd of m.nodes) {
        if (nd.x < minX) minX = nd.x; if (nd.x > maxX) maxX = nd.x;
        if (nd.y < minY) minY = nd.y; if (nd.y > maxY) maxY = nd.y;
      }
    } else {
      minX = 0; maxX = 1; minY = 0; maxY = 1;
    }
    if (!Number.isFinite(minX)) { minX = 0; maxX = 1; minY = 0; maxY = 1; }
    const bw = Math.max(maxX - minX, 1e-9);
    const bh = Math.max(maxY - minY, 1e-9);
    const pad = 70;
    let k = Math.min((w - pad * 2) / bw, (h - pad * 2) / bh);
    if (!Number.isFinite(k) || k <= 0) k = 1;
    k = Math.min(k, 6000);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    state.view = { k, ox: w / 2 - cx * k, oy: h / 2 + cy * k };
    scheduleRender();
  }

  function zoomAt(mx, my, factor) {
    const v = state.view;
    if (!v) return;
    const wx = (mx - v.ox) / v.k;
    const wy = (v.oy - my) / v.k;
    const nk = Math.max(1e-7, Math.min(1e7, v.k * factor));
    v.k = nk;
    v.ox = mx - wx * nk;
    v.oy = my + wy * nk;
    scheduleRender();
  }
  els.zoomInBtn.addEventListener('click', () => { const { w, h } = stageSize(); zoomAt(w / 2, h / 2, 1.35); });
  els.zoomOutBtn.addEventListener('click', () => { const { w, h } = stageSize(); zoomAt(w / 2, h / 2, 1 / 1.35); });
  els.fitBtn.addEventListener('click', () => fitView());

  /* ---------------- Canvas 底图 ---------------- */

  function drawBase() {
    const m = state.model;
    if (!m || !state.view) return;
    const { w, h, dpr } = resizeCanvas();
    const ctx = els.mapCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const v = state.view;

    ctx.save();
    ctx.translate(v.ox, v.oy);
    ctx.scale(v.k, -v.k);

    // 全部路段（直线；平行重叠在满额尺度下无碍，高亮层用车道曲线区分）
    ctx.strokeStyle = canvasColors.baseRoad;
    ctx.lineWidth = 1.5 / v.k;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const road of m.roads) {
      const a = m.nodes[road.a], b = m.nodes[road.b];
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();

    // 路点
    const dotR = 3.1 / v.k;
    ctx.fillStyle = canvasColors.nodeFill;
    ctx.strokeStyle = canvasColors.nodeStroke;
    ctx.lineWidth = 1.2 / v.k;
    ctx.beginPath();
    for (const nd of m.nodes) {
      ctx.moveTo(nd.x + dotR, nd.y);
      ctx.arc(nd.x, nd.y, dotR, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.stroke();

    // 起终点实心强调
    const epR = 5 / v.k;
    ctx.fillStyle = canvasColors.nodeStroke;
    for (const idx of [state.analysis && state.analysis.sIdx, state.analysis && state.analysis.tIdx]) {
      if (idx == null) continue;
      const nd = m.nodes[idx];
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, epR, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /* ---------------- SVG 高亮层（屏幕坐标，车道曲线） ---------------- */

  function roadScreenGeom(road) {
    const m = state.model;
    const a = m.nodes[road.a], b = m.nodes[road.b];
    const [x0, y0] = w2s(a.x, a.y);
    const [x1, y1] = w2s(b.x, b.y);
    const g = { x0, y0, x1, y1, cx: null, cy: null, mx: (x0 + x1) / 2, my: (y0 + y1) / 2 };
    const lane = state.lanes.get(road.rid);
    if (lane && lane.count > 1) {
      const dx = x1 - x0, dy = y1 - y0;
      const len = Math.hypot(dx, dy) || 1;
      const segLen = len;
      let shift = (lane.ord - (lane.count - 1) / 2) * LANE_CONTROL_GAP_PX;
      // 缩放过小（整图适配长链）时把车道偏移收敛到线段长度内，避免退化大弧
      const cap = segLen * 0.42;
      if (Math.abs(shift) > cap) shift = Math.sign(shift) * cap;
      const px = -dy / len, py = dx / len;
      g.cx = (x0 + x1) / 2 + px * shift;
      g.cy = (y0 + y1) / 2 + py * shift;
      g.mx = g.cx == null ? (x0 + x1) / 2 : (x0 + 2 * g.cx + x1) / 4;
      g.my = g.cy == null ? (y0 + y1) / 2 : (y0 + 2 * g.cy + y1) / 4;
    }
    return g;
  }

  function geomD(g) {
    if (g.cx == null) return `M${r1(g.x0)} ${r1(g.y0)}L${r1(g.x1)} ${r1(g.y1)}`;
    return `M${r1(g.x0)} ${r1(g.y0)}Q${r1(r1(g.cx))} ${r1(g.cy)} ${r1(g.x1)} ${r1(g.y1)}`;
  }

  function pathDForRids(rids) {
    const m = state.model;
    let d = '';
    for (const rid of rids) d += geomD(roadScreenGeom(m.roads[rid]));
    return d;
  }

  function markerLeave(p) {
    const [x, y] = w2s(p.x, p.y);
    const H = stageSize().h;
    const above = y > 66; // 靠近地图上沿时标签改放下方，避免被裁剪
    const ty = above ? y - 17 : y + 30;
    return `<circle class="marker-leave-svg" cx="${r1(x)}" cy="${r1(y)}" r="8.5"></circle>` +
      `<text class="marker-label leave" x="${r1(x)}" y="${r1(ty)}" text-anchor="middle" font-size="13">离开 · ${esc(p.nodeId)}</text>`;
  }
  function markerRejoin(p) {
    const [x, y] = w2s(p.x, p.y);
    const H = stageSize().h;
    const below = y < H - 66; // 靠近地图下沿时标签改放上方
    const ty = below ? y + 29 : y - 17;
    const s = 8.5;
    return `<rect class="marker-rejoin-svg" x="${r1(x - s)}" y="${r1(y - s)}" width="${s * 2}" height="${s * 2}" transform="rotate(45 ${r1(x)} ${r1(y)})"></rect>` +
      `<text class="marker-label rejoin" x="${r1(x)}" y="${r1(ty)}" text-anchor="middle" font-size="13">回接 · ${esc(p.nodeId)}</text>`;
  }

  function renderOverlay() {
    const m = state.model;
    if (!m || !state.view) return;
    const { w, h } = stageSize();
    els.mapSvg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    let html = '';

    // 已有角色标签（起终点 / 离开 / 回接）的节点不再画通用节点名，避免文字叠压
    const a = state.analysis;
    const skipLabel = new Set();
    if (a) { skipLabel.add(a.sIdx); skipLabel.add(a.tIdx); }
    if (state.selectedRid != null && state.detour && state.detour.reachable) {
      skipLabel.add(state.detour.leave.nodeIdx);
      skipLabel.add(state.detour.rejoin.nodeIdx);
    }
    // 小图：标注其余路点；大图：不画通用标签
    if (m.nodes.length <= 80) {
      for (const nd of m.nodes) {
        if (skipLabel.has(nd.idx)) continue;
        const [x, y] = w2s(nd.x, nd.y);
        html += `<text class="node-label" x="${r1(x)}" y="${r1(y - 11)}" text-anchor="middle" font-size="12">${esc(nd.id)}</text>`;
      }
    }
    if (a && a.reachable && a.baseline) {
      const sN = m.nodes[a.sIdx], tN = m.nodes[a.tIdx];
      const [sx, sy] = w2s(sN.x, sN.y);
      const [tx, ty] = w2s(tN.x, tN.y);
      html += `<text class="endpoint-label" x="${r1(sx)}" y="${r1(sy + 27)}" text-anchor="middle">起点 ${esc(a.startId)}</text>`;
      html += `<text class="endpoint-label" x="${r1(tx)}" y="${r1(ty - 16)}" text-anchor="middle">终点 ${esc(a.endId)}</text>`;

      // 基线
      const baseD = pathDForRids(a.baseline.rids);
      html += `<path class="route-casing" d="${baseD}" style="stroke-width:9;opacity:.92"></path>`;
      html += `<path class="route-baseline" d="${baseD}" style="stroke-width:4.6"></path>`;

      // 选中行：封闭段 + 改道
      if (state.selectedRid != null && state.detour) {
        const closedRoad = m.roads[state.selectedRid];
        const cd = pathDForRids([state.selectedRid]);
        html += `<path class="route-casing" d="${cd}" style="stroke-width:10;opacity:.95"></path>`;
        html += `<path class="closed-road" d="${cd}" style="stroke-width:5.2"></path>`;
        const cg = roadScreenGeom(closedRoad);
        html += `<text class="closed-x" x="${r1(cg.mx)}" y="${r1(cg.my)}" text-anchor="middle" dominant-baseline="central">✕</text>`;

        const d = state.detour;
        if (d.reachable) {
          const shared = d.edges.filter((e) => e.part !== 'middle').map((e) => e.rid);
          const middle = d.edges.filter((e) => e.part === 'middle').map((e) => e.rid);
          if (shared.length) {
            const sd = pathDForRids(shared);
            html += `<path class="route-casing" d="${sd}" style="stroke-width:8.5;opacity:.9"></path>`;
            html += `<path class="route-shared-dash" d="${sd}" style="stroke-width:4.4"></path>`;
          }
          if (middle.length) {
            const md = pathDForRids(middle);
            html += `<path class="route-casing" d="${md}" style="stroke-width:10.5;opacity:.95"></path>`;
            html += `<path class="route-detour" d="${md}" style="stroke-width:5.2"></path>`;
          }
          html += markerLeave(d.leave);
          html += markerRejoin(d.rejoin);
        }
      }
    }
    els.screenLayer.innerHTML = html;
    els.mapStage.classList.add('has-data');
  }

  function scheduleRender() {
    if (state.rafPending) return;
    state.rafPending = true;
    requestAnimationFrame(() => {
      state.rafPending = false;
      drawBase();
      renderOverlay();
    });
  }

  /* ---------------- 地图命中与提示 ---------------- */

  function distPointSeg(px, py, x0, y0, x1, y1) {
    const dx = x1 - x0, dy = y1 - y0;
    const l2 = dx * dx + dy * dy;
    let t = l2 ? ((px - x0) * dx + (py - y0) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = x0 + t * dx, cy = y0 + t * dy;
    return Math.hypot(px - cx, py - cy);
  }

  function hitRoad(mx, my, baselineOnly) {
    const m = state.model;
    if (!m || !state.view) return null;
    const baseSet = baselineOnly && state.analysis && state.analysis.baseline
      ? new Set(state.analysis.baseline.rids) : null;
    let best = null;
    for (const road of m.roads) {
      if (baseSet && !baseSet.has(road.rid)) continue;
      const a = m.nodes[road.a], b = m.nodes[road.b];
      const [x0, y0] = w2s(a.x, a.y);
      const [x1, y1] = w2s(b.x, b.y);
      const dist = distPointSeg(mx, my, x0, y0, x1, y1);
      if (dist <= HIT_PX && (!best || dist < best.dist)) best = { road, dist };
    }
    return best;
  }

  function updateTooltip(clientX, clientY) {
    const rect = els.mapStage.getBoundingClientRect();
    const mx = clientX - rect.left, my = clientY - rect.top;
    const hit = hitRoad(mx, my, false);
    const tip = els.mapTooltip;
    if (!hit) { tip.hidden = true; state.hoverRid = null; return; }
    const road = hit.road;
    const a = state.model.nodes[road.a], b = state.model.nodes[road.b];
    const isBase = state.analysis && state.analysis.baseline && state.analysis.baseline.rids.includes(road.rid);
    tip.textContent =
      `路段 #${road.id}：${a.id} → ${b.id}\n费用 ${road.cost}${isBase ? '\n基线路段 · 点击查看单封改道' : ''}`;
    tip.hidden = false;
    const tw = tip.offsetWidth || 200, th = tip.offsetHeight || 60;
    let tx = mx + 14, ty = my + 14;
    if (tx + tw > rect.width - 8) tx = mx - tw - 10;
    if (ty + th > rect.height - 8) ty = my - th - 10;
    tip.style.left = tx + 'px';
    tip.style.top = ty + 'px';
  }

  let drag = null;
  let hoverRaf = 0;
  els.mapStage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, ox: state.view.ox, oy: state.view.oy, moved: false };
    els.mapStage.setPointerCapture(e.pointerId);
    els.mapStage.classList.add('dragging');
    els.mapTooltip.hidden = true;
  });
  els.mapStage.addEventListener('pointermove', (e) => {
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 5) drag.moved = true;
      state.view.ox = drag.ox + dx;
      state.view.oy = drag.oy + dy;
      scheduleRender();
      return;
    }
    const cx = e.clientX, cy = e.clientY;
    if (hoverRaf) cancelAnimationFrame(hoverRaf);
    hoverRaf = requestAnimationFrame(() => updateTooltip(cx, cy));
  });
  function endPointer(e) {
    if (!drag) return;
    const wasDrag = drag.moved;
    drag = null;
    els.mapStage.classList.remove('dragging');
    try { els.mapStage.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    if (!wasDrag) {
      const rect = els.mapStage.getBoundingClientRect();
      const hit = hitRoad(e.clientX - rect.left, e.clientY - rect.top, true);
      if (hit) selectRow(hit.road.rid);
    }
  }
  els.mapStage.addEventListener('pointerup', endPointer);
  els.mapStage.addEventListener('pointercancel', endPointer);
  els.mapStage.addEventListener('pointerleave', () => { els.mapTooltip.hidden = true; });
  els.mapStage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = els.mapStage.getBoundingClientRect();
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? 1.18 : 1 / 1.18);
  }, { passive: false });

  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => scheduleRender());
    ro.observe(els.mapStage);
  }
  window.addEventListener('resize', () => scheduleRender());

  /* ---------------- 自动化 API ---------------- */

  window.TrailApp = {
    version: '1.0.0',
    state,
    engine: E,
    loadData,
    loadJSONText,
    loadSample() { return loadData(window.TRAIL_SAMPLE, '已载入内置样例'); },
    setEndpoints(startId, endId) {
      if (!state.model) throw new Error('尚未导入数据');
      const si = state.model.nodeById.has(startId) ? state.model.nodeById.get(startId)
        : state.model.nodeByKey.get(String(startId));
      const ti = state.model.nodeById.has(endId) ? state.model.nodeById.get(endId)
        : state.model.nodeByKey.get(String(endId));
      if (si === undefined || ti === undefined) throw new Error('起终点 id 不存在');
      els.startSelect.value = String(si);
      els.endSelect.value = String(ti);
      applyEndpoints();
      return state.analysis;
    },
    selectRowByRid(rid) { return selectRow(Number(rid)); },
    selectRowById(id) {
      const row = state.analysis && state.analysis.rows.find((r) => String(r.closureId) === String(id));
      if (!row) throw new Error('费用表中找不到路段编号 ' + id);
      return selectRow(row.closureRid);
    },
    getResult() { return state.analysis; },
    getDetour() { return state.detour; },
    setTheme: applyTheme,
    fitView: () => fitView(),
    zoomBy(f) { const { w, h } = stageSize(); zoomAt(w / 2, h / 2, f); },
  };

  /* ---------------- 启动：自动载入与 samples 相同的内置样例 ---------------- */

  initTheme();
  if (window.TRAIL_SAMPLE) {
    try {
      loadData(window.TRAIL_SAMPLE, '已自动载入内置样例（内容同 samples/trail-closure-detours.json）');
    } catch (err) {
      showError(err.message || String(err));
    }
  } else {
    els.mapEmpty.textContent = '内置样例缺失，请导入 samples/trail-closure-detours.json';
  }
})();
