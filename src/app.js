// app.js — 界面接线：导入（文件/拖入/示例）、分块计算进度、结果表与分页筛选、
// 选中详情、三维联动、JSON/CSV 导出，并暴露 window.SurfaceProof 供自动化校验调用。
(function () {
  'use strict';

  const E = window.SurfaceTransfer;
  const $ = (id) => document.getElementById(id);

  const els = {
    dropzone: $('dropzone'), fileInput: $('fileInput'), sampleBtn: $('sampleBtn'), rerunBtn: $('rerunBtn'),
    progressWrap: $('progressWrap'), progressFill: $('progressFill'), progressText: $('progressText'),
    status: $('status'), canvas: $('view3d'), toast: $('toast'),
    statSources: $('statSources'), statTriangles: $('statTriangles'), statDegen: $('statDegen'),
    statHits: $('statHits'), statMisses: $('statMisses'),
    detailBody: $('detailBody'), focusBtn: $('focusBtn'), legendSwatch: $('legendSwatch'),
    exportJsonBtn: $('exportJsonBtn'), exportCsvBtn: $('exportCsvBtn'),
    resultBody: $('resultBody'), countAll: $('countAll'), countHit: $('countHit'), countMiss: $('countMiss'),
    searchInput: $('searchInput'), pagePrev: $('pagePrev'), pageNext: $('pageNext'),
    pageInfo: $('pageInfo'), pageSize: $('pageSize'), rowHint: $('rowHint'),
    themeBtn: $('themeBtn'), resetViewBtn: $('resetViewBtn'),
    tgFaces: $('tgFaces'), edgeMode: $('edgeMode'), tgLinks: $('tgLinks'), tgEndpoints: $('tgEndpoints'),
    tgQueries: $('tgQueries'), tgLabels: $('tgLabels'), tgBounds: $('tgBounds'), tgAxes: $('tgAxes'),
  };

  const state = {
    name: '',
    data: null,
    scene: null,
    payload: null,
    results: [],
    running: false,
    filter: 'all',
    search: '',
    page: 1,
    pageSize: 100,
    selectedIds: new Set(),
    activeId: null,
  };

  const view = new window.ProofView(els.canvas);
  let toastTimer = 0;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2600);
  }
  function setStatus(kind, msg) {
    els.status.className = 'status' + (kind ? ' ' + kind : '');
    els.status.textContent = msg;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function linCss(c, alpha) {
    const enc = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055);
    const r = Math.round(enc(c[0]) * 255), g = Math.round(enc(c[1]) * 255), b = Math.round(enc(c[2]) * 255);
    return alpha === undefined ? 'rgb(' + r + ',' + g + ',' + b + ')' : 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }
  function fmt4(x) {
    if (x === null || x === undefined || Number.isNaN(x)) return '—';
    const a = Math.abs(x);
    if (a !== 0 && (a < 1e-4 || a >= 1e7)) return x.toExponential(3);
    return x.toFixed(4);
  }
  function fmtW(x) {
    if (x === null || x === undefined || Number.isNaN(x)) return '—';
    return Math.abs(x) < 5e-10 ? '0' : (Math.abs(x - 1) < 5e-10 ? '1' : x.toFixed(4));
  }
  function yieldFrame() { return new Promise((r) => setTimeout(r, 0)); }

  // ---------------- 计算（分块让出主线程，更新进度） ----------------
  async function runSceneAsync(scene, name) {
    const n = scene.queries.length;
    const results = new Array(n);
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    els.progressWrap.classList.add('on');
    els.progressFill.style.width = '0%';
    els.progressText.textContent = '计算 0 / ' + n + ' …';
    const CHUNK = 200;
    for (let i = 0; i < n; i++) {
      results[i] = E.solveQuery(scene, scene.queries[i]);
      if ((i + 1) % CHUNK === 0 || i === n - 1) {
        const done = i + 1;
        els.progressFill.style.width = (100 * done / n).toFixed(1) + '%';
        els.progressText.textContent = '计算 ' + done + ' / ' + n + ' …';
        await yieldFrame();
      }
    }
    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const hits = results.filter((r) => r.hit).length;
    const payload = {
      format: E.RESULT_FORMAT,
      version: E.VERSION,
      generatedAt: new Date().toISOString(),
      sourceName: name,
      engine: 'surface-attribute-transfer-js',
      numericTolerance: 1e-6,
      stats: Object.assign({}, scene.stats, { hits, misses: n - hits, elapsedMs: Math.round((t1 - t0) * 1000) / 1000 }),
      results,
    };
    els.progressFill.style.width = '100%';
    els.progressText.textContent = '完成：命中 ' + hits + ' / ' + n + '，用时 ' + payload.stats.elapsedMs + ' ms';
    setTimeout(() => els.progressWrap.classList.remove('on'), 900);
    return payload;
  }

  function commitPayload(payload, name) {
    state.payload = payload;
    state.results = payload.results;
    state.name = name || payload.sourceName || '';
    state.filter = 'all'; state.search = ''; state.page = 1;
    els.searchInput.value = '';
    document.querySelectorAll('.filter-bar .seg button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.filter === 'all' ? 'true' : 'false'));

    const st = payload.stats;
    els.statSources.textContent = st.sources;
    els.statTriangles.textContent = st.triangles;
    els.statDegen.textContent = st.degenerate;
    els.statHits.textContent = st.hits;
    els.statMisses.textContent = st.misses;
    els.countAll.textContent = st.queries;
    els.countHit.textContent = st.hits;
    els.countMiss.textContent = st.misses;

    els.exportJsonBtn.disabled = false;
    els.exportCsvBtn.disabled = false;
    els.rerunBtn.disabled = false;

    view.setScene(state.scene, state.results);
    const firstId = state.results.length ? state.results[0].queryId : null;
    state.activeId = firstId;
    state.selectedIds = new Set(firstId !== null ? [firstId] : []);
    view.setSelection(Array.from(state.selectedIds), state.activeId);
    if (state.results[0] && state.results[0].color) els.legendSwatch.style.background = linCss(state.results[0].color);

    renderTable();
    renderDetail();
    setStatus(st.degenerate ? 'warn' : 'ok',
      '已导入 ' + state.name + '\n源实例 ' + st.sources + ' · 源三角面 ' + st.triangles +
      '（退化跳过 ' + st.degenerate + '，有效 ' + st.nonDegenerate + '）· 查询 ' + st.queries +
      '\n命中 ' + st.hits + ' · 未命中 ' + st.misses + ' · 核心计算 ' + st.elapsedMs + ' ms');
  }

  async function loadObject(obj, name) {
    if (state.running) { toast('上一次计算仍在进行'); return; }
    state.running = true;
    setStatus('', '正在解析与构建世界坐标场景（仿射变换 / BVH）…');
    await yieldFrame(); // 先让状态文案与进度条渲染，再做同步构建
    try {
      const scene = E.buildScene(obj); // 同步校验，失败直接抛
      state.data = obj;
      state.scene = scene;
      setStatus('', '正在计算 ' + scene.queries.length + ' 个查询点（' + scene.triangles.length + ' 张源面）…');
      const payload = await runSceneAsync(scene, name);
      commitPayload(payload, name);
      toast('转移完成：' + payload.stats.hits + ' 命中 / ' + payload.stats.queries + ' 查询');
    } catch (err) {
      console.error(err);
      setStatus('error', '导入/计算失败：' + (err && err.message ? err.message : String(err)));
      toast('导入失败：' + (err && err.code ? err.code : 'ERROR'));
    } finally {
      state.running = false;
    }
  }

  async function loadText(text, name) {
    let obj;
    try { obj = JSON.parse(text); }
    catch (e) { setStatus('error', 'JSON 解析失败：' + e.message); toast('JSON 解析失败'); return; }
    await loadObject(obj, name);
  }

  // ---------------- 结果表 ----------------
  function filteredRows() {
    const f = state.filter;
    const q = state.search.trim();
    return state.results.filter((r) => {
      if (f === 'hit' && !r.hit) return false;
      if (f === 'miss' && r.hit) return false;
      if (q && !String(r.queryId).toLowerCase().includes(q.toLowerCase())) return false;
      return true;
    });
  }

  function renderTable() {
    const rows = filteredRows();
    const pages = Math.max(1, Math.ceil(rows.length / state.pageSize));
    if (state.page > pages) state.page = pages;
    const start = (state.page - 1) * state.pageSize;
    const slice = rows.slice(start, start + state.pageSize);
    const body = els.resultBody;
    body.innerHTML = '';
    if (!slice.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6; td.className = 'hint'; td.textContent = state.results.length ? '没有符合筛选条件的查询。' : '尚未导入数据。';
      tr.appendChild(td); body.appendChild(tr);
    }
    const frag = document.createDocumentFragment();
    for (const r of slice) {
      const tr = document.createElement('tr');
      tr.dataset.id = String(r.queryId);
      if (r.queryId === state.activeId) tr.classList.add('active');
      if (state.selectedIds.has(r.queryId) && r.queryId !== state.activeId) tr.classList.add('sel');
      const w = r.barycentric;
      const c = r.color;
      const wTxt = w ? w.map(fmtW).join(' , ') : '—';
      const cTxt = c ? c.map((x) => x.toFixed(3)).join(' , ') : '无色';
      tr.innerHTML =
        '<td class="num">' + esc(r.queryId) + '</td>' +
        '<td><span class="badge ' + (r.hit ? 'hit' : 'miss') + '">' + (r.hit ? '命中' : '未命中') + '</span></td>' +
        '<td class="num">' + (r.hit ? '#' + esc(r.faceId) : '—') + '</td>' +
        '<td class="num" title="' + (r.d2 === null ? '' : String(r.d2)) + '">' + fmt4(r.d2) + '</td>' +
        '<td class="wcell" title="' + (w ? w.map(String).join(' , ') : '') + '">' + esc(wTxt) + '</td>' +
        '<td><span style="display:inline-flex;align-items:center;gap:6px;">' +
          '<i class="sw" style="background:' + (c ? linCss(c) : 'transparent') + '"></i>' +
          '<span class="num" style="font-size:11.5px">' + esc(cTxt) + '</span></span></td>';
      tr.addEventListener('click', (ev) => {
        if (ev.ctrlKey || ev.metaKey) {
          if (state.selectedIds.has(r.queryId)) state.selectedIds.delete(r.queryId);
          else state.selectedIds.add(r.queryId);
          state.activeId = r.queryId;
          syncSelection({ focus: true });
        } else {
          state.selectedIds = new Set([r.queryId]);
          state.activeId = r.queryId;
          syncSelection({ focus: true });
        }
      });
      frag.appendChild(tr);
    }
    body.appendChild(frag);

    els.pageInfo.textContent = state.page + ' / ' + pages;
    els.pagePrev.disabled = state.page <= 1;
    els.pageNext.disabled = state.page >= pages;
    els.rowHint.textContent = rows.length ? ('显示 ' + (start + 1) + '–' + Math.min(start + state.pageSize, rows.length) + ' / 共 ' + rows.length + ' 条') : '';
  }

  function syncSelection(opts) {
    view.setSelection(Array.from(state.selectedIds), state.activeId);
    renderTable();
    renderDetail();
    if (opts && opts.focus && state.activeId !== null) view.focusQuery(state.activeId);
  }

  // ---------------- 详情 ----------------
  function row(k, v) { return '<dt>' + k + '</dt><dd>' + v + '</dd>'; }
  function vecTxt(v, digits) { return '[' + v.map((x) => (digits ? fmt4(x) : String(x))).join(', ') + ']'; }

  function renderDetail() {
    const id = state.activeId;
    const r = state.results.find((x) => x.queryId === id);
    const q = state.scene ? state.scene.queries.find((qq) => qq.id === id) : null;
    els.focusBtn.disabled = !r || !r.hit;
    if (!r) {
      els.detailBody.innerHTML = '<div class="hint">在下方结果表选择一个查询点，查看筛选、最近点、重心权与逐角颜色。</div>';
      return;
    }
    let html = '<dl>';
    html += row('查询 id', esc(r.queryId));
    if (q) {
      html += row('世界 p', '<span title="' + esc(q.p.join(',')) + '">' + vecTxt(q.p, true) + '</span>');
      html += row('法线 n', vecTxt(q.n, true));
      html += row('许可材质', q.materials ? q.materials.map(esc).join('、') : '全部');
      html += row('maxD2', r.maxD2 === null ? '∞' : esc(String(r.maxD2)));
    }
    html += row('结果', r.hit
      ? '<span class="badge hit">命中 #' + esc(r.faceId) + '</span>'
      : '<span class="badge miss">未命中（无色）</span> <span class="hint">' + esc(r.reason || '') + '</span>');
    if (r.hit) {
      html += row('源实例 / 材质', esc(r.sourceIndex) + ' · 材质 ' + esc(r.material) + ' · 全局三角序 ' + esc(r.triIndex));
      html += row('最近特征', esc(r.feature || ''));
      html += row('d²（全精度）', esc(String(r.d2)));
      html += row('距离', esc(String(r.distance)));
      html += row('最近点 q', '<span title="' + esc(r.point.join(',')) + '">' + vecTxt(r.point, true) + '</span>');
      html += row('重心权 w', '<span title="' + esc(r.barycentric.join(',')) + '">' + vecTxt(r.barycentric, true) + '</span>');
      html += row('角顶点序 v', '[' + r.cornerVertices.map(esc).join(', ') + ']（源局部零基索引）');
      html += row('转移色 RGB', '<span class="color-row"><i class="sw" style="width:22px;height:22px;background:' + linCss(r.color) + '"></i>' +
        '<span class="num" title="' + esc(r.color.join(',')) + '">[' + r.color.map((x) => x.toFixed(6)).join(', ') + ']</span>' +
        '<span class="hint">线性值；色块按 sRGB 显示</span></span>');
      // 逐角贡献表
      const t = state.scene.triangles[r.triIndex];
      if (t) {
        html += '</dl><table class="corner-table"><thead><tr><th>角 k</th><th>局部顶点</th><th>重心权 wₖ</th><th>角颜色 RGB（线性）</th><th>色样</th></tr></thead><tbody>';
        for (let k = 0; k < 3; k++) {
          html += '<tr><td>' + k + '</td><td class="num">v[' + k + ']=' + esc(t.v[k]) + '</td>' +
            '<td class="num">' + esc(String(r.barycentric[k])) + '</td>' +
            '<td class="num">[' + t.col[k].map((x) => x.toFixed(4)).join(', ') + ']</td>' +
            '<td><i class="sw" style="background:' + linCss(t.col[k]) + '"></i></td></tr>';
        }
        html += '</tbody></table><dl>';
      }
    } else if (r.d2 !== null && r.point) {
      html += row('最近 d²', esc(String(r.d2)) + '（超出上限，未接收）');
    }
    html += '</dl>';
    els.detailBody.innerHTML = html;
    if (r.hit && r.color) els.legendSwatch.style.background = linCss(r.color);
  }

  // ---------------- 导出 ----------------
  function download(filename, text, mime) {
    const blob = new Blob([text], { type: mime || 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  function exportJSON() {
    if (!state.payload) { toast('尚无计算结果'); return null; }
    const text = E.resultsToJSON(state.payload);
    download('surface-transfer-result.json', text, 'application/json;charset=utf-8');
    toast('已导出 surface-transfer-result.json');
    return state.payload;
  }
  function exportCSV() {
    if (!state.scene || !state.results.length) { toast('尚无计算结果'); return; }
    const csv = E.resultsToCSVFull(state.scene, state.results);
    download('surface-transfer-results.csv', csv, 'text/csv;charset=utf-8');
    toast('已导出 surface-transfer-results.csv');
  }

  // ---------------- 导入交互 ----------------
  els.dropzone.addEventListener('click', (e) => {
    if (e.target === els.fileInput) return;
    els.fileInput.click();
  });
  els.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.fileInput.click(); }
  });
  els.fileInput.addEventListener('change', () => {
    const f = els.fileInput.files && els.fileInput.files[0];
    if (!f) return;
    const name = f.name;
    f.text().then((text) => loadText(text, name)).catch((err) => {
      console.error(err); setStatus('error', '读取文件失败：' + err.message);
    });
    els.fileInput.value = ''; // 允许重复选择同一文件
  });
  ['dragenter', 'dragover'].forEach((ev) => els.dropzone.addEventListener(ev, (e) => {
    e.preventDefault(); els.dropzone.classList.add('drag');
  }));
  ['dragleave', 'drop'].forEach((ev) => els.dropzone.addEventListener(ev, (e) => {
    e.preventDefault(); els.dropzone.classList.remove('drag');
  }));
  els.dropzone.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) f.text().then((text) => loadText(text, f.name)).catch((err) => setStatus('error', '读取拖入文件失败：' + err.message));
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  els.sampleBtn.addEventListener('click', async () => {
    setStatus('', '正在载入 samples/surface-transfer.json …');
    try {
      const resp = await fetch('samples/surface-transfer.json', { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const obj = await resp.json();
      await loadObject(obj, 'samples/surface-transfer.json');
    } catch (err) {
      // file:// 或离线：使用内置同份示例
      if (window.SAMPLE_SURFACE) {
        await loadObject(JSON.parse(JSON.stringify(window.SAMPLE_SURFACE)), '内置样例（同 samples/surface-transfer.json）');
      } else {
        setStatus('error', '示例载入失败：' + err.message + '；请点击选择 samples/surface-transfer.json');
      }
    }
  });
  els.rerunBtn.addEventListener('click', () => { if (state.data) loadObject(state.data, state.name); });

  // ---------------- 视图控件 ----------------
  view.onPickQuery = (id) => controller.selectQuery(id, { focus: true });
  view.onPickFace = (faceId) => {
    const r = state.results.find((x) => x.hit && x.faceId === faceId);
    if (r) controller.selectQuery(r.queryId, { focus: true });
    else toast('面 #' + faceId + ' 没有成为任何查询的胜出面（可在 JSON 结果中核对）');
  };
  els.resetViewBtn.addEventListener('click', () => view.resetCamera());
  els.tgFaces.addEventListener('change', () => view.setOptions({ faces: els.tgFaces.checked }));
  els.tgLinks.addEventListener('change', () => view.setOptions({ links: els.tgLinks.checked }));
  els.tgEndpoints.addEventListener('change', () => view.setOptions({ endpoints: els.tgEndpoints.checked }));
  els.tgQueries.addEventListener('change', () => view.setOptions({ queries: els.tgQueries.checked }));
  els.tgLabels.addEventListener('change', () => view.setOptions({ labels: els.tgLabels.checked }));
  els.tgBounds.addEventListener('change', () => view.setOptions({ bounds: els.tgBounds.checked }));
  els.tgAxes.addEventListener('change', () => view.setOptions({ axes: els.tgAxes.checked }));
  els.edgeMode.addEventListener('change', () => {
    view.setOptions({ edges: els.edgeMode.value === 'auto' ? null : els.edgeMode.value === 'on' });
  });

  // ---------------- 筛选 / 分页 ----------------
  document.querySelectorAll('.filter-bar .seg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      state.page = 1;
      document.querySelectorAll('.filter-bar .seg button').forEach((b) => b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'));
      renderTable();
    });
  });
  els.searchInput.addEventListener('input', () => { state.search = els.searchInput.value; state.page = 1; renderTable(); });
  els.pageSize.addEventListener('change', () => { state.pageSize = Number(els.pageSize.value); state.page = 1; renderTable(); });
  els.pagePrev.addEventListener('click', () => { state.page = Math.max(1, state.page - 1); renderTable(); });
  els.pageNext.addEventListener('click', () => { state.page += 1; renderTable(); });

  // ---------------- 导出按钮 / 主题 ----------------
  els.exportJsonBtn.addEventListener('click', exportJSON);
  els.exportCsvBtn.addEventListener('click', exportCSV);

  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('st-theme'); } catch (e) { /* 隐私模式 */ }
    const systemDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved || (systemDark ? 'dark' : 'light');
    document.documentElement.dataset.theme = theme;
    els.themeBtn.textContent = theme === 'dark' ? '浅色主题' : '深色主题';
  }
  els.themeBtn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    els.themeBtn.textContent = next === 'dark' ? '浅色主题' : '深色主题';
    try { localStorage.setItem('st-theme', next); } catch (e) { /* ignore */ }
    view.requestDraw();
  });
  initTheme();

  // ---------------- 对外自动化契约 ----------------
  const controller = {
    engine: E,
    view,
    get state() {
      return {
        name: state.name,
        running: state.running,
        stats: state.payload ? state.payload.stats : null,
        results: state.results,
        selectedIds: Array.from(state.selectedIds),
        activeQueryId: state.activeId,
        options: Object.assign({}, view.options),
      };
    },
    // 直接对数据对象/JSON 字符串跑核心（同步，返回完整结果载荷）
    run(input) { return E.runTransfer(input); },
    // 经页面管线导入（含三维/表格/导出状态更新），返回 payload
    async loadJSON(input, name) {
      const obj = typeof input === 'string' ? JSON.parse(input) : input;
      await loadObject(obj, name || 'automation.json');
      return state.payload;
    },
    selectQuery(id, opts) {
      state.activeId = id;
      if (!opts || !opts.keepSelection) state.selectedIds = new Set([id]);
      syncSelection(opts || {});
    },
    setSelection(ids, activeId) {
      state.selectedIds = new Set(ids || []);
      if (activeId !== undefined) state.activeId = activeId;
      view.setSelection(Array.from(state.selectedIds), state.activeId);
      renderTable(); renderDetail();
    },
    getResult(id) { return state.results.find((r) => r.queryId === id) || null; },
    exportJSON,
    exportCSV,
  };
  window.SurfaceProof = controller;

  // 启动：自动载入内置样例，打开即有内容（与 samples/surface-transfer.json 同份）
  loadObject(JSON.parse(JSON.stringify(window.SAMPLE_SURFACE)), '内置样例（samples/surface-transfer.json）');
})();
