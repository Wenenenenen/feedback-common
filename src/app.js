/*
 * 主界面逻辑：PGM 载入、Worker 通信、画布渲染与交互、查询/总览/导出。
 * 索引版本 token 由 worker 单调发放；任何边长或掩膜变更都会令 token 失效，
 * 查询与导出在重新索引前一律拒绝，杜绝新旧分组混用。
 */
(function () {
  'use strict';

  const $ = function (id) { return document.getElementById(id); };
  const els = {
    fileInput: $('fileInput'), maskInput: $('maskInput'),
    fileName: $('fileName'), maskName: $('maskName'),
    sizeInput: $('sizeInput'), buildBtn: $('buildBtn'), cancelBtn: $('cancelBtn'),
    themeToggle: $('themeToggle'),
    progressWrap: $('progressWrap'), progressFill: $('progressFill'),
    progressLabel: $('progressLabel'), statusText: $('statusText'),
    staleBanner: $('staleBanner'), rebuildBtn: $('rebuildBtn'),
    errorBanner: $('errorBanner'), errorText: $('errorText'), dismissError: $('dismissError'),
    canvas: $('viewCanvas'), zoomOut: $('zoomOut'), zoomIn: $('zoomIn'),
    zoomReset: $('zoomReset'), zoomLabel: $('zoomLabel'),
    coordX: $('coordX'), coordY: $('coordY'), jumpBtn: $('jumpBtn'),
    tileValid: $('tileValid'), tileGroups: $('tileGroups'),
    tileDup: $('tileDup'), tileMembers: $('tileMembers'),
    tabBtns: document.querySelectorAll('.tabs button'),
    tabPanes: document.querySelectorAll('.tabpane'),
    ovTableBody: $('ovTableBody'), ovTotal: $('ovTotal'),
    ovPrev: $('ovPrev'), ovNext: $('ovNext'), ovRange: $('ovRange'), ovPager: $('ovPager'),
    detailEmpty: $('detailEmpty'), detailBody: $('detailBody'),
    detailTitle: $('detailTitle'), detailMeta: $('detailMeta'),
    matchList: $('matchList'), matchPager: $('matchPager'),
    matchPrev: $('matchPrev'), matchNext: $('matchNext'), matchRange: $('matchRange'),
    exportFmt: $('exportFmt'), exportSingles: $('exportSingles'),
    exportRun: $('exportRun'), exportCopy: $('exportCopy'),
    exportPreview: $('exportPreview'), exportStatus: $('exportStatus'),
    toast: $('toast'),
  };

  const PAGE_OVERVIEW = 25;
  const PAGE_MATCH = 40;

  const state = {
    image: null,          // parsePGM 结果
    maskPixels: null,     // Uint8Array 或 null
    maskName: '',
    token: 0,
    stats: null,
    selected: null,       // {x, y}
    hover: null,
    zoom: 1,
    ovOffset: 0,
    ovRows: [],
    ovTotal: 0,
    matchOffset: 0,
    matchTotal: 0,
    lastQuery: null,
    dirty: false,
    building: false,
    exportSeq: 0,
  };

  let worker = null;
  let reqSeq = 0;
  const pending = new Map();

  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { els.toast.classList.remove('show'); }, 2200);
  }

  function showError(msg) {
    els.errorText.textContent = msg;
    els.errorBanner.hidden = false;
  }
  function clearError() { els.errorBanner.hidden = true; }

  // ---------------- Worker ----------------
  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker('worker.js');
    worker.onmessage = function (ev) {
      const m = ev.data;
      if (m.type === 'progress') {
        const phaseName = {
          validity: '统计有效像素', sliding: '滑窗极值',
          index: '建立旋转索引', finalize: '汇总分组', done: '完成',
        }[m.phase] || m.phase;
        els.progressFill.style.width = Math.round(m.frac * 100) + '%';
        els.progressLabel.textContent = phaseName + ' · ' + Math.round(m.frac * 100) + '%';
        return;
      }
      if (m.type === 'built') {
        finishBuild(m);
        return;
      }
      if (m.type === 'cancelled') {
        state.building = false;
        els.statusText.textContent = '索引已取消';
        setBuildButtons();
        return;
      }
      if (m.type === 'error') {
        if (m.reqId && pending.has(m.reqId)) {
          pending.get(m.reqId).reject(new Error(m.message));
          pending.delete(m.reqId);
        } else {
          state.building = false;
          setBuildButtons();
          showError(m.message);
        }
        return;
      }
      if (m.type === 'stale') {
        const p = pending.get(m.reqId);
        if (p) { p.reject(new Error(m.message)); pending.delete(m.reqId); }
        markDirty();
        return;
      }
      if (m.type === 'export-chunk' || m.type === 'export-done') {
        const p = pending.get('export-' + m.reqId);
        if (!p) return;
        if (m.type === 'export-chunk') {
          p.chunks.push(m.text);
        } else {
          if (m.text) p.chunks.push(m.text);
          pending.delete('export-' + m.reqId);
          p.resolve(p.chunks.join(''));
        }
        return;
      }      if (m.type === 'result') {
        const p = pending.get(m.reqId);
        if (p) { p.resolve(m.result); pending.delete(m.reqId); }
      }
    };
    worker.onerror = function (e) {
      showError('Worker 错误: ' + (e.message || '未知错误'));
    };
    return worker;
  }

  function send(msg) {
    const reqId = ++reqSeq;
    return new Promise(function (resolve, reject) {
      pending.set(reqId, { resolve: resolve, reject: reject });
      ensureWorker().postMessage(Object.assign({ reqId: reqId, token: state.token }, msg));
    });
  }

  // ---------------- 文件载入 ----------------
  function readFile(file) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onload = function () { resolve(new Uint8Array(fr.result)); };
      fr.onerror = function () { reject(new Error('文件读取失败: ' + file.name)); };
      fr.readAsArrayBuffer(file);
    });
  }

  els.fileInput.addEventListener('change', async function (e) {
    const file = e.target.files[0];
    if (!file) return;
    clearError();
    try {
      const bytes = await readFile(file);
      const img = self.TileEngine.parsePGM(bytes, '主图');
      state.image = img;
      els.fileName.textContent = file.name + ' · ' + img.width + '×' + img.height +
        ' · ' + (img.bytesPerSample * 8) + '位';
      state.maskPixels = null;
      els.maskName.textContent = '未选择';
      els.maskInput.value = '';
      markDirty();
      renderImage();
      autoBuild();
    } catch (err) {
      showError(err.message);
    }
  });

  els.maskInput.addEventListener('change', async function (e) {
    const file = e.target.files[0];
    if (!file) return;
    if (!state.image) { showError('请先载入主图'); return; }
    clearError();
    try {
      const bytes = await readFile(file);
      const mask = self.TileEngine.parseMask(bytes, state.image.width, state.image.height);
      state.maskPixels = mask;
      state.maskName = file.name;
      els.maskName.textContent = file.name;
      markDirty();
      renderImage();
      autoBuild();
    } catch (err) {
      state.maskPixels = null;
      els.maskName.textContent = '未选择';
      showError(err.message);
    }
  });

  els.sizeInput.addEventListener('change', function () {
    let v = parseInt(els.sizeInput.value, 10);
    if (!Number.isFinite(v)) v = 8;
    v = Math.max(self.TileEngine.MIN_SIZE, Math.min(self.TileEngine.MAX_SIZE, v));
    els.sizeInput.value = v;
    if (state.image) { markDirty(); autoBuild(); }
  });

  function markDirty() {
    state.dirty = true;
    state.token = 0;
    state.stats = null;
    state.selected = null;
    state.ovRows = [];
    state.matchTotal = 0;
    els.staleBanner.hidden = false;
    resetTiles();
    renderOverviewEmpty('参数已变更，等待重新索引');
    renderDetailEmpty('参数已变更，请先重新建立索引');
    els.exportPreview.value = '';
    drawOverlay();
  }

  function autoBuild() {
    if (state.image) els.buildBtn.click();
  }

  // ---------------- 索引构建 ----------------
  els.buildBtn.addEventListener('click', function () {
    if (!state.image) { showError('请先载入 PGM 主图'); return; }
    clearError();
    state.dirty = false;
    state.building = true;
    setBuildButtons();
    els.progressWrap.hidden = false;
    els.progressFill.style.width = '2%';
    els.progressLabel.textContent = '开始索引…';
    els.statusText.textContent = '索引中…';
    ensureWorker().postMessage({
      type: 'build',
      width: state.image.width,
      height: state.image.height,
      size: parseInt(els.sizeInput.value, 10),
      pixels: state.image.pixels,
      mask: state.maskPixels,
    });
  });

  els.cancelBtn.addEventListener('click', function () {
    if (!state.building) return;
    ensureWorker().postMessage({ type: 'cancel' });
    state.building = false;
    setBuildButtons();
    els.statusText.textContent = '正在取消…';
    els.progressLabel.textContent = '取消中';
  });

  function setBuildButtons() {
    els.buildBtn.disabled = state.building;
    els.cancelBtn.hidden = !state.building;
    els.buildBtn.hidden = state.building;
  }

  function finishBuild(m) {
    state.building = false;
    state.dirty = false;
    state.token = m.token;
    state.stats = m.stats;
    state.ovOffset = 0;
    state.matchOffset = 0;
    state.selected = null;
    els.staleBanner.hidden = true;
    els.progressFill.style.width = '100%';
    els.progressLabel.textContent = '完成 · 耗时 ' + m.stats.buildMs + ' ms';
    els.statusText.textContent = '索引就绪 · ' + m.stats.buildMs + ' ms';
    setBuildButtons();
    fillTiles(m.stats);
    loadOverview();
    renderDetailEmpty('在图上点击任意图块，或从总览中选择一个组');
    drawOverlay();
  }

  els.rebuildBtn.addEventListener('click', function () { els.buildBtn.click(); });

  function resetTiles() {
    els.tileValid.textContent = '–';
    els.tileGroups.textContent = '–';
    els.tileDup.textContent = '–';
    els.tileMembers.textContent = '–';
  }
  function fillTiles(s) {
    els.tileValid.textContent = s.validBlocks.toLocaleString();
    els.tileGroups.textContent = s.groupCount.toLocaleString();
    els.tileDup.textContent = s.dupGroups.toLocaleString();
    els.tileMembers.textContent = s.dupMembers.toLocaleString();
  }

  // ---------------- 画布渲染 ----------------
  const ctx = els.canvas.getContext('2d');
  let baseImageData = null;

  function renderImage() {
    const img = state.image;
    if (!img) return;
    const W = img.width, H = img.height;
    els.canvas.width = W;
    els.canvas.height = H;
    const id = ctx.createImageData(W, H);
    const px = img.pixels;
    let lo = px[0], hi = px[0];
    for (let i = 1; i < px.length; i++) {
      if (px[i] < lo) lo = px[i];
      if (px[i] > hi) hi = px[i];
    }
    const span = Math.max(1, hi - lo);
    const d = id.data;
    for (let i = 0; i < px.length; i++) {
      const g = Math.round(((px[i] - lo) / span) * 255);
      d[i * 4] = g; d[i * 4 + 1] = g; d[i * 4 + 2] = g; d[i * 4 + 3] = 255;
    }
    baseImageData = id;
    applyZoom();
    drawOverlay();
  }

  function applyZoom() {
    if (!state.image) return;
    const z = state.zoom;
    els.zoomLabel.textContent = z + '×';
    els.canvas.style.width = Math.round(state.image.width * z) + 'px';
    els.canvas.style.height = Math.round(state.image.height * z) + 'px';
  }

  function drawOverlay() {
    if (!baseImageData) return;
    const img = state.image;
    const W = img.width, H = img.height;
    ctx.putImageData(baseImageData, 0, 0);

    // 掩膜：无效像素叠青色斜纹感（半透明覆盖）
    if (state.maskPixels) {
      ctx.fillStyle = 'rgba(21,168,148,0.28)';
      const m = state.maskPixels;
      ctx.beginPath();
      for (let i = 0; i < m.length; i++) {
        if (!m[i]) ctx.rect(i % W, (i / W) | 0, 1, 1);
      }
      ctx.fill();
    }

    const s = parseInt(els.sizeInput.value, 10) || 8;
    const sel = state.selected;

    // 选中块：蓝色
    if (sel) {
      strokeRect(sel.x, sel.y, s, getCss('--accent'), 2);
    }
    // 悬停候选块：细线
    if (state.hover && (!sel || state.hover.x !== sel.x || state.hover.y !== sel.y)) {
      strokeRect(state.hover.x, state.hover.y, s, getCss('--fg-3'), 1);
    }
  }

  function strokeRect(x, y, s, color, lw) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.strokeRect(x + 0.5, y + 0.5, s - 1, s - 1);
    ctx.restore();
  }

  function getCss(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function highlightMatches(matches) {
    drawOverlay();
    const s = parseInt(els.sizeInput.value, 10) || 8;
    ctx.save();
    ctx.strokeStyle = getCss('--match');
    ctx.lineWidth = 1.5;
    for (const m of matches) {
      ctx.strokeRect(m.x + 0.5, m.y + 0.5, s - 1, s - 1);
    }
    ctx.restore();
  }

  els.zoomIn.addEventListener('click', function () { setZoom(state.zoom * 1.5); });
  els.zoomOut.addEventListener('click', function () { setZoom(state.zoom / 1.5); });
  els.zoomReset.addEventListener('click', function () { setZoom(1); });
  function setZoom(z) {
    state.zoom = Math.max(1, Math.min(24, z));
    applyZoom();
  }

  function eventToBlock(e) {
    const rect = els.canvas.getBoundingClientRect();
    const cssX = (e.clientX - rect.left) / rect.width * state.image.width;
    const cssY = (e.clientY - rect.top) / rect.height * state.image.height;
    const s = parseInt(els.sizeInput.value, 10) || 8;
    const x = Math.max(0, Math.min(state.image.width - s, Math.floor(cssX)));
    const y = Math.max(0, Math.min(state.image.height - s, Math.floor(cssY)));
    return { x: x, y: y };
  }

  els.canvas.addEventListener('mousemove', function (e) {
    if (!state.image) return;
    state.hover = eventToBlock(e);
    drawOverlay();
    if (state.lastQuery) highlightMatches(state.lastQuery.matches || []);
  });
  els.canvas.addEventListener('mouseleave', function () {
    state.hover = null;
    drawOverlay();
    if (state.lastQuery) highlightMatches(state.lastQuery.matches || []);
  });
  els.canvas.addEventListener('click', function (e) {
    if (!state.image || !state.token) return;
    const b = eventToBlock(e);
    selectBlock(b.x, b.y);
  });

  els.jumpBtn.addEventListener('click', function () {
    if (!state.image || !state.token) return;
    const x = parseInt(els.coordX.value, 10);
    const y = parseInt(els.coordY.value, 10);
    if (Number.isFinite(x) && Number.isFinite(y)) selectBlock(x, y);
  });

  async function selectBlock(x, y) {
    state.selected = { x: x, y: y };
    state.matchOffset = 0;
    els.coordX.value = x;
    els.coordY.value = y;
    switchTab('detail');
    drawOverlay();
    await runQuery(x, y, 0);
  }

  // ---------------- 查询 ----------------
  async function runQuery(x, y, offset) {
    if (!state.token) { markDirty(); return; }
    try {
      const r = await send({ type: 'query', x: x, y: y, offset: offset, limit: PAGE_MATCH });
      if (state.selected && state.selected.x === x && state.selected.y === y) {
        state.lastQuery = r;
        state.matchTotal = r.totalMatches || 0;
        state.matchOffset = offset;
        renderDetail(r);
        highlightMatches(r.matches || []);
      }
    } catch (err) {
      showError(err.message);
      markDirty();
    }
  }

  function renderDetailEmpty(msg) {
    els.detailEmpty.hidden = false;
    els.detailBody.hidden = true;
    els.detailEmpty.textContent = msg;
    els.matchPager.hidden = true;
  }

  function renderDetail(r) {
    els.detailEmpty.hidden = true;
    els.detailBody.hidden = false;
    if (r.invalid) {
      renderDetailEmpty('该块覆盖了无效像素，未参与索引（坐标 ' + r.x + ', ' + r.y + '）');
      return;
    }
    els.detailTitle.textContent = '块 (' + r.x + ', ' + r.y + ') · 组 #' + r.groupId;
    els.detailMeta.innerHTML =
      metaHtml('组内成员', r.groupSize) +
      metaHtml('块内最小/最大', r.min + ' / ' + r.max) +
      metaHtml('不重叠匹配', r.totalMatches) +
      metaHtml('重叠已排除', r.overlapCount);

    if (!r.totalMatches) {
      els.matchList.innerHTML = '<div class="empty-note">同组其余成员都与该块窗口重叠，<br>没有不重叠的匹配位置</div>';
      els.matchPager.hidden = true;
      return;
    }
    els.matchList.innerHTML = '';
    for (const m of r.matches) {
      const card = document.createElement('div');
      card.className = 'match-card';
      const badges = m.rotations.map(function (rr) {
        return '<span class="rot-badge">' + rr.rotation + '°</span>';
      }).join('');
      const deltas = m.rotations.map(function (rr) {
        const cls = rr.delta === 0 ? '' : (rr.delta < 0 ? 'neg' : 'pos');
        return '<span class="delta ' + cls + '">Δ=' + formatSigned(rr.delta) + '</span>';
      }).join(' ');
      card.innerHTML =
        '<div class="top"><span class="coord">(' + m.x + ', ' + m.y + ')</span>' +
        '<span class="rot-badges">' + badges + '</span></div>' +
        '<div class="top"><span class="delta">顺时针旋转对齐</span>' + deltas + '</div>';
      card.addEventListener('click', function () {
        selectBlock(m.x, m.y);
      });
      els.matchList.appendChild(card);
    }
    renderPager(els.matchPager, els.matchPrev, els.matchNext, els.matchRange,
      state.matchOffset, PAGE_MATCH, r.totalMatches, function (next) {
        state.matchOffset = next;
        runQuery(r.x, r.y, next);
      });
  }

  function metaHtml(k, v) {
    return '<div class="meta-item"><div class="k">' + k + '</div><div class="v">' + v + '</div></div>';
  }
  function formatSigned(v) { return (v > 0 ? '+' : '') + v; }

  // ---------------- 总览 ----------------
  async function loadOverview() {
    if (!state.token) return;
    try {
      const r = await send({ type: 'overview', offset: state.ovOffset, limit: PAGE_OVERVIEW });
      state.ovRows = r.rows;
      state.ovTotal = r.total;
      renderOverview(r);
    } catch (err) {
      showError(err.message);
    }
  }

  function renderOverviewEmpty(msg) {
    els.ovTableBody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--fg-3)">' +
      msg + '</td></tr>';
    els.ovTotal.textContent = '0';
    els.ovRange.textContent = '–';
    els.ovPrev.disabled = true;
    els.ovNext.disabled = true;
    els.ovPager.hidden = true;
  }

  function renderOverview(r) {
    els.ovTotal.textContent = r.total.toLocaleString();
    els.ovTableBody.innerHTML = '';
    if (!r.rows.length) {
      renderOverviewEmpty('没有成员数 ≥ 2 的重复组');
      return;
    }
    const maxSize = r.rows[0].size;
    for (const row of r.rows) {
      const tr = document.createElement('tr');
      if (state.selected && state.lastQuery && state.lastQuery.groupId === row.groupId) {
        tr.className = 'selected';
      }
      const w = Math.max(3, Math.round((row.size / maxSize) * 70));
      tr.innerHTML =
        '<td>#' + row.groupId + '</td>' +
        '<td><span class="size-bar" style="width:' + w + 'px"></span>' + row.size + '</td>' +
        '<td>(' + row.firstX + ', ' + row.firstY + ')</td>' +
        '<td>' + row.min + '…' + row.max + '</td>';
      tr.addEventListener('click', function () {
        selectBlock(row.firstX, row.firstY);
      });
      els.ovTableBody.appendChild(tr);
    }
    renderPager(els.ovPager, els.ovPrev, els.ovNext, els.ovRange,
      r.offset, PAGE_OVERVIEW, r.total, function (next) {
        state.ovOffset = next;
        loadOverview();
      });
  }

  function renderPager(wrap, prev, next, rangeEl, offset, limit, total, onPage) {
    wrap.hidden = false;
    const start = total === 0 ? 0 : offset + 1;
    const end = Math.min(total, offset + limit);
    rangeEl.textContent = start + '–' + end + ' / ' + total;
    prev.disabled = offset <= 0;
    next.disabled = offset + limit >= total;
    prev.onclick = function () { if (offset > 0) onPage(offset - limit); };
    next.onclick = function () { if (offset + limit < total) onPage(offset + limit); };
  }

  // ---------------- 导出 ----------------
  els.exportRun.addEventListener('click', async function () {
    if (!state.token) { showError('索引已过期，请先重新建立索引'); return; }
    const reqId = ++reqSeq;
    state.exportSeq = reqId;
    els.exportStatus.textContent = '正在生成导出…';
    els.exportPreview.value = '';
    try {
      const text = await new Promise(function (resolve, reject) {
        pending.set('export-' + reqId, { chunks: [], resolve: resolve, reject: reject });
        ensureWorker().postMessage({
          type: 'export',
          reqId: reqId,
          token: state.token,
          format: els.exportFmt.value,
          includeSingletons: els.exportSingles.checked,
        });
      });
      if (state.exportSeq !== reqId) return;
      els.exportPreview.value = text.slice(0, 200000);
      els.exportStatus.textContent = '已生成 ' + text.length.toLocaleString() + ' 字符；预览截断到 20 万字符，复制可获得完整内容';
      els.exportPreview.dataset.full = text;
    } catch (err) {
      els.exportStatus.textContent = '导出失败';
      showError(err.message);
    }
  });

  els.exportCopy.addEventListener('click', async function () {
    const full = els.exportPreview.dataset.full || els.exportPreview.value;
    if (!full) { toast('没有可复制的导出内容'); return; }
    try {
      await navigator.clipboard.writeText(full);
      toast('完整导出已复制到剪贴板');
    } catch (err) {
      els.exportPreview.select();
      toast('剪贴板不可用，已选中文本，请手动复制');
    }
  });

  // ---------------- 标签页 / 主题 ----------------
  function switchTab(name) {
    els.tabBtns.forEach(function (b) {
      b.classList.toggle('active', b.dataset.tab === name);
    });
    els.tabPanes.forEach(function (p) {
      p.classList.toggle('active', p.id === 'tab-' + name);
    });
  }
  els.tabBtns.forEach(function (b) {
    b.addEventListener('click', function () { switchTab(b.dataset.tab); });
  });

  els.themeToggle.addEventListener('click', function () {
    const root = document.documentElement;
    const cur = root.dataset.theme ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    root.dataset.theme = cur === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('ics-theme', root.dataset.theme); } catch (e) { /* 忽略 */ }
    drawOverlay();
    if (state.lastQuery) highlightMatches(state.lastQuery.matches || []);
  });
  try {
    const saved = localStorage.getItem('ics-theme');
    if (saved) document.documentElement.dataset.theme = saved;
  } catch (e) { /* 忽略 */ }

  els.dismissError.addEventListener('click', clearError);

  // ---------------- 启动：尝试自动载入随包样图 ----------------
  async function loadSample() {
    try {
      const res = await fetch('samples/isometric-copies.pgm');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = await res.arrayBuffer();
      const img = self.TileEngine.parsePGM(new Uint8Array(buf), '样图');
      state.image = img;
      els.fileName.textContent = 'isometric-copies.pgm · ' + img.width + '×' + img.height + ' · 16位';
      renderImage();
      els.buildBtn.click();
    } catch (e) {
      // file:// 等环境禁止 fetch 本地文件属正常情况，静默回退到手动上传
      renderDetailEmpty('请通过左上角“载入 PGM”选择扫描图');
    }
  }

  setBuildButtons();
  renderOverviewEmpty('尚未建立索引');
  renderDetailEmpty('载入图像并建立索引后，点击图块查看匹配');
  loadSample();
})();
