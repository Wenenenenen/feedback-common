/*
 * app.js — 审计台 UI 装配（无依赖）
 * 依赖 js/engine.js 暴露的 window.TutorialRouteEngine；
 * 对外同时在 window.TutorialRoute 上提供可编程 API（供自动化 / 校验使用）。
 */
(function () {
  'use strict';

  var Engine = window.TutorialRouteEngine;
  if (!Engine) {
    document.body.innerHTML = '<p style="padding:40px;font-family:sans-serif">engine.js 加载失败，请通过静态服务器打开或检查文件。</p>';
    return;
  }

  /* 与 samples/tutorial-route.json 同内容的内置兜底示例（file:// 下 fetch 不可用时使用） */
  var EMBEDDED_SAMPLE = {
    guide: '节点、边编号均为非负整数且各自唯一。spawns是出生点，from和to是有向边两端。need是教学点，target是目标点。',
    nodes: [0, 1, 2, 3, 4, 5],
    spawns: [0],
    edges: [
      { id: 1, from: 0, to: 1, on: true },
      { id: 2, from: 1, to: 2, on: true },
      { id: 3, from: 2, to: 3, on: true },
      { id: 4, from: 0, to: 4, on: true },
      { id: 5, from: 4, to: 3, on: false },
      { id: 6, from: 3, to: 2, on: true }
    ],
    checks: [
      { need: 1, target: 3 },
      { need: 2, target: 5 }
    ]
  };

  var EDGE_ROW_H = 52;   // 与 CSS --row-h 保持一致
  var RULE_ROW_H = 46;  // 与 CSS --rule-row-h 保持一致
  var EDGE_OVERSCAN = 8;
  var RULE_OVERSCAN = 6;
  var CHAIN_RENDER_CAP = 240;

  /* ---------------- DOM 快捷方式 ---------------- */
  function $(id) { return document.getElementById(id); }
  var els = {
    importBtn: $('importBtn'), fileInput: $('fileInput'),
    exportBtn: $('exportBtn'), exportJsonBtn: $('exportJsonBtn'),
    datasetMeta: $('datasetMeta'), edgeCount: $('edgeCount'),
    statTotal: $('statTotal'), statMandatory: $('statMandatory'),
    statBypass: $('statBypass'), statUnreachable: $('statUnreachable'),
    updateMs: $('updateMs'),
    errorBanner: $('errorBanner'), errorList: $('errorList'),
    edgesAllOn: $('edgesAllOn'), edgesAllOff: $('edgesAllOff'),
    edgeFilter: $('edgeFilter'), edgeJumpId: $('edgeJumpId'), edgeJumpToggle: $('edgeJumpToggle'),
    edgeScroll: $('edgeScroll'), edgeSpacerTop: $('edgeSpacerTop'), edgeSpacerBottom: $('edgeSpacerBottom'),
    edgeList: $('edgeList'), edgeEmpty: $('edgeEmpty'),
    statusFilter: $('statusFilter'), ruleFilter: $('ruleFilter'),
    ruleScroll: $('ruleScroll'), ruleBody: $('ruleBody'), ruleEmpty: $('ruleEmpty'),
    detailOverlay: $('detailOverlay'), detailBody: $('detailBody'), detailClose: $('detailClose'),
    dropHint: $('dropHint'), toast: $('toast')
  };

  /* ---------------- 状态 ---------------- */
  var model = null;
  var analysis = null;
  var routeCache = new Map();   // ruleIndex -> routeResult（切换通道后清空）
  var openIndex = null;
  var edgeView = [];
  var ruleView = [];
  var lastUpdateMs = 0;
  var toastTimer = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function toast(msg, kind) {
    els.toast.textContent = msg;
    els.toast.className = 'toast show' + (kind ? ' ' + kind : '');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.className = 'toast'; }, 3200);
  }

  function showErrors(errors) {
    els.errorList.innerHTML = (errors || []).slice(0, 20).map(function (e) {
      return '<li><code>' + esc(e.path || '$') + '</code>：' + esc(e.message) + '</li>';
    }).join('');
    els.errorBanner.classList.remove('hidden');
  }
  function hideErrors() { els.errorBanner.classList.add('hidden'); els.errorList.innerHTML = ''; }

  /* ---------------- 数据装载 ---------------- */
  function applyModel(m, name) {
    m.sourceName = name || m.sourceName || '未命名数据';
    model = m;
    routeCache.clear();
    openIndex = null;
    els.detailOverlay.classList.add('hidden');
    els.edgeFilter.value = '';
    els.ruleFilter.value = '';
    els.statusFilter.value = 'all';
    els.edgeJumpId.value = '';
    edgeView = model.edges.slice();
    ruleView = [];
    els.edgeScroll.scrollTop = 0;
    els.ruleScroll.scrollTop = 0;
    recompute();
    renderEdgeWindow();
  }

  function loadData(rawOrText, name) {
    try {
      var raw = typeof rawOrText === 'string' ? JSON.parse(rawOrText) : rawOrText;
      var r = Engine.parseModel(raw);
      if (r.errors.length) {
        showErrors(r.errors);
        return { ok: false, errors: r.errors };
      }
      hideErrors();
      applyModel(r.model, name || (raw && raw.__sourceName) || '外部导入数据');
      if (r.warnings.length) toast('已载入：' + model.nodeIds.length + ' 节点 / ' + model.edges.length +
        ' 通道 / ' + model.checks.length + ' 规则（' + r.warnings.length + ' 条警告）');
      return { ok: true, warnings: r.warnings, counts: analysis.counts };
    } catch (e) {
      showErrors([{ path: '$', message: 'JSON 解析失败：' + (e && e.message ? e.message : e) }]);
      return { ok: false, errors: [{ message: String(e) }] };
    }
  }

  function handleFile(file) {
    if (!file) return;
    if (!/\.json$/i.test(file.name) && file.type && file.type.indexOf('json') === -1) {
      toast('请选择 .json 格式的关卡数据文件', 'error');
      return;
    }
    file.text().then(function (text) {
      var pr = Engine.parseJSONText(text);
      if (pr.error) { showErrors([{ path: '$.json', message: pr.error }]); return; }
      var r = Engine.parseModel(pr.raw);
      if (r.errors.length) { showErrors(r.errors); return; }
      hideErrors();
      applyModel(r.model, file.name);
      toast('已导入 ' + file.name + '：' + model.nodeIds.length + ' 节点 / ' +
        model.edges.length + ' 通道 / ' + model.checks.length + ' 规则', 'success');
    }).catch(function (e) {
      showErrors([{ path: 'file', message: '读取文件失败：' + (e && e.message ? e.message : e) }]);
    });
  }

  /* ---------------- 整表重算 ---------------- */
  function recompute() {
    if (!model) return;
    var t0 = (performance && performance.now) ? performance.now() : Date.now();
    analysis = Engine.analyze(model);
    var t1 = (performance && performance.now) ? performance.now() : Date.now();
    lastUpdateMs = Math.round((t1 - t0) * 100) / 100;

    var c = analysis.counts;
    els.statTotal.textContent = model.checks.length;
    els.statMandatory.textContent = c.mandatory;
    els.statBypass.textContent = c.bypass;
    els.statUnreachable.textContent = c.unreachable;
    els.updateMs.textContent = lastUpdateMs.toFixed(1);
    els.updateMs.closest('.chip').classList.toggle('slow', lastUpdateMs > 8000);

    els.edgeCount.textContent = model.edges.length;
    els.datasetMeta.innerHTML =
      '数据源 <b>' + esc(model.sourceName) + '</b> · 节点 <b>' + model.nodeIds.length + '</b> · ' +
      '通道 <b>' + model.edges.length + '</b>（启用 ' + analysis.enabledEdges + ' / 停用 ' +
      analysis.disabledEdges + '）· 规则 <b>' + model.checks.length + '</b> · 合计 <b>' +
      model.totalItems + '</b> / ' + Engine.MAX_TOTAL_ITEMS;

    renderRules();
    renderEdgeWindow();
    if (openIndex != null) openDetail(openIndex);
  }

  /** 切换通道开关（唯一的状态变更入口，API 与 UI 共用）。 */
  function setEdgeOn(id, on) {
    if (!model) return { ok: false, error: '尚未载入数据' };
    var e = model.edgeById.get(Number(id));
    if (!e) return { ok: false, error: '找不到通道编号 ' + id };
    var next = typeof on === 'boolean' ? on : (e.on === false);
    if (e.on !== next) {
      e.on = next;
      routeCache.clear();
      recompute();
    }
    return { ok: true, id: e.id, on: e.on !== false, counts: analysis.counts, updateMs: lastUpdateMs };
  }

  /* ---------------- 规则表渲染（虚拟窗口：2 万行也只挂载可视行） ---------------- */
  function computeRuleView() {
    var status = els.statusFilter.value;
    var q = els.ruleFilter.value.trim();
    var out = [];
    for (var i = 0; i < analysis.rows.length; i++) {
      var r = analysis.rows[i];
      if (status !== 'all' && r.status !== status) continue;
      if (q) {
        var hay = String(r.need) + ' ' + String(r.target) + ' ' + String(r.index);
        if (hay.indexOf(q) === -1) continue;
      }
      out.push(i);
    }
    return out;
  }

  function ruleSpacerHTML(heightPx) {
    return '<tr class="rule-spacer" aria-hidden="true"><td colspan="6" style="height:' +
      heightPx + 'px;padding:0;border:none;background:transparent"></td></tr>';
  }

  function ruleRowHTML(r) {
    var statusClass = 'badge badge-' + r.status;
    var actionText = r.status === 'bypass' ? '查看绕路' : (r.status === 'mandatory' ? '查看判定' : '查看原因');
    return '<tr class="rule-row" data-rule-index="' + r.index + '" data-status="' + r.status +
      '" tabindex="0" aria-label="规则 ' + r.index + '：教学点 ' + r.need + ' 目标 ' + r.target + '，' + r.statusLabel + '">' +
      '<td class="col-idx"><span class="rule-idx">#' + r.index + '</span></td>' +
      '<td class="col-node"><span class="node-pill need">' + esc(r.need) + '</span></td>' +
      '<td class="col-node"><span class="node-pill target">' + esc(r.target) + '</span></td>' +
      '<td class="col-status"><span class="' + statusClass + '"><span class="dot"></span>' + r.statusLabel + '</span></td>' +
      '<td class="col-reason"><div class="rule-reason" title="' + esc(r.reason) + '">' + esc(r.reason) + '</div></td>' +
      '<td class="col-action"><button type="button" class="btn-mini" data-action="detail">' + actionText + '</button></td>' +
      '</tr>';
  }

  function renderRuleWindow() {
    if (!analysis) return;
    var total = ruleView.length;
    if (total === 0) {
      els.ruleBody.innerHTML = '';
      els.ruleEmpty.classList.remove('hidden');
      return;
    }
    els.ruleEmpty.classList.add('hidden');
    var scrollTop = els.ruleScroll.scrollTop || 0;
    var viewH = els.ruleScroll.clientHeight || 520;
    var start = Math.max(0, Math.floor(scrollTop / RULE_ROW_H) - RULE_OVERSCAN);
    var end = Math.min(total, Math.ceil((scrollTop + viewH) / RULE_ROW_H) + RULE_OVERSCAN);
    if (start >= total) start = Math.max(0, total - 1); // 筛选/状态变化后滚动位置可能越界
    if (end <= start) end = Math.min(total, start + 1);
    var html = ruleSpacerHTML(start * RULE_ROW_H);
    for (var k = start; k < end; k++) html += ruleRowHTML(analysis.rows[ruleView[k]]);
    html += ruleSpacerHTML((total - end) * RULE_ROW_H);
    els.ruleBody.innerHTML = html;
  }

  /** 筛选条件或整表结果变化时重建视图。 */
  function renderRules() {
    if (!analysis) return;
    ruleView = computeRuleView();
    renderRuleWindow();
  }

  /* ---------------- 通道虚拟列表（12 万行也只渲染可视窗口） ---------------- */
  function applyEdgeFilter() {
    var q = els.edgeFilter.value.trim().toLowerCase();
    if (!q) {
      edgeView = model.edges.slice();
    } else {
      var tokens = q.replace(/→|->/g, ' ').replace(/[^0-9a-zA-Z一-龥]+/g, ' ').trim().split(' ').filter(Boolean);
      edgeView = model.edges.filter(function (e) {
        var hay = (e.id + ' ' + e.from + ' ' + e.to + ' ' + e.from + '->' + e.to).toLowerCase();
        for (var i = 0; i < tokens.length; i++) if (hay.indexOf(tokens[i]) === -1) return false;
        return true;
      });
    }
    els.edgeScroll.scrollTop = 0;
    renderEdgeWindow();
    els.edgeEmpty.classList.toggle('hidden', edgeView.length !== 0);
  }

  function edgeRowHTML(e) {
    var on = e.on !== false;
    return '<li class="edge-row ' + (on ? 'is-on' : 'is-off') + '" data-edge-id="' + e.id + '" style="height:' + EDGE_ROW_H + 'px">' +
      '<input type="checkbox" class="edge-checkbox" data-edge-id="' + e.id + '"' + (on ? ' checked' : '') +
      ' aria-label="开关通道 ' + e.id + '（' + e.from + ' 到 ' + e.to + '）">' +
      '<span class="edge-id">#' + e.id + '</span>' +
      '<span class="edge-route">' + esc(e.from) + '<span class="arrow">→</span>' + esc(e.to) + '</span>' +
      '<span class="edge-state">' + (on ? '启用' : '停用') + '</span>' +
      '</li>';
  }

  function renderEdgeWindow() {
    if (!model) return;
    var total = edgeView.length;
    var scrollTop = els.edgeScroll.scrollTop || 0;
    var viewH = els.edgeScroll.clientHeight || 400;
    var start = Math.max(0, Math.floor(scrollTop / EDGE_ROW_H) - EDGE_OVERSCAN);
    var end = Math.min(total, Math.ceil((scrollTop + viewH) / EDGE_ROW_H) + EDGE_OVERSCAN);
    els.edgeSpacerTop.style.height = (start * EDGE_ROW_H) + 'px';
    els.edgeSpacerBottom.style.height = ((total - end) * EDGE_ROW_H) + 'px';
    var slice = edgeView.slice(start, end);
    els.edgeList.innerHTML = slice.map(edgeRowHTML).join('');
  }

  function flashEdgeRow(id) {
    var row = els.edgeList.querySelector('.edge-row[data-edge-id="' + id + '"]');
    if (row) {
      row.classList.remove('flash');
      // 强制重排以重放动画
      void row.offsetWidth;
      row.classList.add('flash');
    }
  }

  /* ---------------- 规则详情 ---------------- */
  function routeChainHTML(route) {
    var nodes = route.nodeIds;
    var edges = route.edgeIds;
    var capped = edges.length > CHAIN_RENDER_CAP;
    var shownEdges = capped ? edges.slice(0, CHAIN_RENDER_CAP) : edges;
    var shownNodes = capped ? nodes.slice(0, CHAIN_RENDER_CAP + 1) : nodes;
    var html = '<div class="route-chain">';
    for (var i = 0; i < shownNodes.length; i++) {
      var cls = 'chain-node';
      if (i === 0) cls += ' start';
      if (i === nodes.length - 1) cls += ' end';
      html += '<span class="' + cls + '">' + esc(shownNodes[i]) + '</span>';
      if (i < shownEdges.length) {
        html += '<span class="chain-arrow">→</span><span class="chain-edge">通道 #' + esc(shownEdges[i]) + '</span>';
      }
    }
    if (capped) html += '<span class="route-capped">… 路线较长，图中仅展示前 ' + CHAIN_RENDER_CAP + ' 段，完整编号序列见下方与导出</span>';
    html += '</div>';
    return html;
  }

  function openDetail(i) {
    openIndex = i;
    var r = analysis.rows[i];
    if (!r) { closeDetail(); return; }
    var html = '';
    html += '<h2 class="detail-title" id="detailTitle">规则 #' + i + '：教学点 <code>' + esc(r.need) +
      '</code> → 目标 <code>' + esc(r.target) + '</code></h2>';
    html += '<p class="detail-sub">在当前通道开关状态下，对「任一出生点到目标 ' + esc(r.target) +
      '」的全部有向路线做支配判定；出生点与目标点本身计为经过。</p>';

    html += '<div class="detail-verdict">';
    html += '<span class="badge badge-' + r.status + '"><span class="dot"></span>' + r.statusLabel + '</span>';
    html += '<span class="verdict-text">' + esc(r.reason) + '</span>';
    html += '</div>';

    if (r.status === Engine.STATUS.BYPASS) {
      var route = routeCache.get(i);
      if (!route) {
        route = Engine.findBypassRoute(model, r);
        routeCache.set(i, route);
      }
      if (route && route.found) {
        if (route.length === 0) {
          html += '<div class="detail-section"><h3>不经过教学点 ' + esc(r.need) + ' 的最短路线</h3>';
          html += '<div class="callout callout-zero"><span>🌱</span><div><b>零条通道路线：</b>出生点（同时也是本次目标点）为节点 <code>' +
            esc(route.nodeIds[0]) + '</code>，出生即到达、且未经过教学点 <code>' + esc(r.need) +
            '</code>。这是通道数最少（0 段）的证据，通道编号序列为空 <code>[]</code>。</div></div></div>';
        } else {
          html += '<div class="detail-section"><h3>不经过教学点 ' + esc(r.need) + ' 的最短路线（' + route.length + ' 条通道）</h3>';
          html += routeChainHTML(route);
          html += '<div class="sequence-box"><span class="seq-label">通道编号序列（同长取字典序最小）</span>' +
            '<code id="routeSequence">[' + route.edgeIds.join(', ') + ']</code>' +
            '<button type="button" class="copy-btn" id="copySeq">复制序列</button></div>';
        }
        html += '<div class="detail-meta"><span>起点节点 <b>' + esc(route.nodeIds[0]) + '</b></span>' +
          '<span>终点节点 <b>' + esc(route.nodeIds[route.nodeIds.length - 1]) + '</b></span>' +
          '<span>通道数 <b>' + route.length + '</b></span>' +
          '<span>参与比较的候选均为等长最短路</span></div>';
      } else {
        html += '<div class="callout callout-gray">未能重建绕路：' + esc(route && route.reason ? route.reason : '未知原因') + '</div>';
      }
    } else if (r.status === Engine.STATUS.MANDATORY) {
      html += '<div class="detail-section"><h3>为什么是必经</h3>';
      html += '<div class="callout callout-info"><span>🔒</span><div>自研支配分析显示：教学点 <code>' + esc(r.need) +
        '</code> 位于虚拟根（连接全部出生点）到目标 <code>' + esc(r.target) +
        '</code> 的支配链上——也就是说，<b>无论从哪个出生点出发、走哪条通道组合，所有到达目标的路线都包含该教学点</b>（起点 / 终点本身命中也算经过）。' +
        '若想验证绕路，可在左侧关闭或新增侧门通道后观察状态变化。</div></div></div>';
    } else {
      html += '<div class="detail-section"><h3>为什么是不可达</h3>';
      html += '<div class="callout callout-gray"><span>🚫</span><div>在当前启用通道下，从任一出生点出发都无法沿有向通道到达目标 <code>' +
        esc(r.target) + '</code>。可在左侧开启相关通道（例如默认关闭的侧门）后重新判定。</div></div></div>';
    }

    els.detailBody.innerHTML = html;
    els.detailOverlay.classList.remove('hidden');

    var copyBtn = $('copySeq');
    if (copyBtn) {
      copyBtn.addEventListener('click', function () {
        var seq = '[' + (route && route.edgeIds ? route.edgeIds.join(', ') : '') + ']';
        copyText(seq).then(function () { copyBtn.textContent = '已复制 ✓'; setTimeout(function () { copyBtn.textContent = '复制序列'; }, 1600); });
      });
    }
  }

  function closeDetail() {
    openIndex = null;
    els.detailOverlay.classList.add('hidden');
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text).catch(fallbackCopy);
    return Promise.resolve(fallbackCopy());
    function fallbackCopy() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (e) { /* ignore */ }
      document.body.removeChild(ta);
    }
  }

  /* ---------------- 导出 ---------------- */
  function download(filename, content, mime) {
    var blob = new Blob([content], { type: mime || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }
  function stamp() {
    var d = new Date();
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  function exportCSV() {
    if (!analysis) return '';
    var csv = Engine.buildCSV(model, analysis, routeCache);
    download('tutorial-route-table-' + stamp() + '.csv', '\uFEFF' + csv, 'text/csv;charset=utf-8');
    toast('已导出规则表 CSV（状态与页面一致；已查看的绕路证据一并写入）', 'success');
    return csv;
  }
  function exportJSON() {
    if (!analysis) return '';
    var json = Engine.buildJSON(model, analysis, routeCache);
    download('tutorial-route-table-' + stamp() + '.json', json, 'application/json;charset=utf-8');
    toast('已导出规则表 JSON', 'success');
    return json;
  }

  /* ---------------- 事件绑定 ---------------- */
  els.importBtn.addEventListener('click', function () { els.fileInput.click(); });
  els.fileInput.addEventListener('change', function () {
    if (els.fileInput.files && els.fileInput.files[0]) handleFile(els.fileInput.files[0]);
    els.fileInput.value = '';
  });
  els.exportBtn.addEventListener('click', exportCSV);
  els.exportJsonBtn.addEventListener('click', exportJSON);

  els.edgesAllOn.addEventListener('click', function () {
    if (!model) return;
    var changed = false;
    model.edges.forEach(function (e) { if (e.on === false) { e.on = true; changed = true; } });
    if (changed) { routeCache.clear(); recompute(); toast('已开启全部 ' + model.edges.length + ' 条通道', 'success'); }
  });
  els.edgesAllOff.addEventListener('click', function () {
    if (!model) return;
    var changed = false;
    model.edges.forEach(function (e) { if (e.on !== false) { e.on = false; changed = true; } });
    if (changed) { routeCache.clear(); recompute(); toast('已关闭全部 ' + model.edges.length + ' 条通道，判定表已更新'); }
  });

  els.edgeFilter.addEventListener('input', applyEdgeFilter);
  els.edgeScroll.addEventListener('scroll', function () {
    requestAnimationFrame(renderEdgeWindow);
  }, { passive: true });

  // 通道开关：事件委托（虚拟列表会重建行 DOM，监听挂在持久的 <ul> 上）
  els.edgeList.addEventListener('change', function (ev) {
    var cb = ev.target && ev.target.closest ? ev.target.closest('.edge-checkbox') : null;
    if (!cb) return;
    var id = Number(cb.dataset.edgeId);
    var res = setEdgeOn(id, cb.checked);
    if (!res.ok) toast(res.error || '切换失败', 'error');
  });

  function jumpToggle() {
    var raw = els.edgeJumpId.value.trim();
    if (raw === '') { toast('请输入通道编号', 'error'); return; }
    var id = Number(raw);
    var e = model && model.edgeById.get(id);
    if (!e) { toast('找不到通道编号 ' + raw, 'error'); return; }
    var res = setEdgeOn(id, !e.on);
    if (res.ok) {
      els.edgeFilter.value = String(id);
      applyEdgeFilter();
      var idxInView = edgeView.findIndex(function (x) { return x.id === id; });
      if (idxInView >= 0) els.edgeScroll.scrollTop = Math.max(0, idxInView * EDGE_ROW_H - 120);
      renderEdgeWindow();
      flashEdgeRow(id);
      toast('通道 #' + id + ' 已' + (res.on ? '开启' : '关闭') +
        '，整表重算 ' + lastUpdateMs.toFixed(1) + ' ms（可绕过 ' + analysis.counts.bypass +
        ' / 必经 ' + analysis.counts.mandatory + ' / 不可达 ' + analysis.counts.unreachable + '）');
    } else {
      toast(res.error || '切换失败', 'error');
    }
  }
  els.edgeJumpToggle.addEventListener('click', jumpToggle);
  els.edgeJumpId.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') jumpToggle(); });

  els.statusFilter.addEventListener('change', function () { els.ruleScroll.scrollTop = 0; renderRules(); });
  els.ruleFilter.addEventListener('input', function () { els.ruleScroll.scrollTop = 0; renderRules(); });
  els.ruleScroll.addEventListener('scroll', function () {
    requestAnimationFrame(renderRuleWindow);
  }, { passive: true });

  els.ruleBody.addEventListener('click', function (ev) {
    var tr = ev.target.closest ? ev.target.closest('tr.rule-row') : null;
    if (!tr) return;
    openDetail(Number(tr.dataset.ruleIndex));
  });
  els.ruleBody.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    var tr = ev.target.closest ? ev.target.closest('tr.rule-row') : null;
    if (!tr) return;
    ev.preventDefault();
    openDetail(Number(tr.dataset.ruleIndex));
  });

  els.detailClose.addEventListener('click', closeDetail);
  els.detailOverlay.addEventListener('click', function (ev) { if (ev.target === els.detailOverlay) closeDetail(); });
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && !els.detailOverlay.classList.contains('hidden')) closeDetail(); });

  // 拖拽导入
  var dragDepth = 0;
  window.addEventListener('dragenter', function (ev) {
    if (!ev.dataTransfer || Array.prototype.indexOf.call(ev.dataTransfer.types || [], 'Files') === -1) return;
    ev.preventDefault(); dragDepth++; els.dropHint.classList.remove('hidden');
  });
  window.addEventListener('dragover', function (ev) { ev.preventDefault(); });
  window.addEventListener('dragleave', function () {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropHint.classList.add('hidden');
  });
  window.addEventListener('drop', function (ev) {
    ev.preventDefault(); dragDepth = 0; els.dropHint.classList.add('hidden');
    var f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  // 窗口尺寸变化时重绘虚拟窗口
  window.addEventListener('resize', function () { renderEdgeWindow(); renderRuleWindow(); });

  /* ---------------- 启动：内置示例 + 尝试加载仓库样例 ---------------- */
  applyModel(Engine.parseModel(EMBEDDED_SAMPLE).model, '内置示例（与 samples/tutorial-route.json 一致）');

  if (typeof fetch === 'function') {
    fetch('samples/tutorial-route.json', { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (raw) {
        var r = Engine.parseModel(raw);
        if (!r.errors.length) applyModel(r.model, 'samples/tutorial-route.json');
      })
      .catch(function () { /* file:// 或无服务器时继续使用内置示例 */ });
  }

  /* ---------------- 可编程 API（供自动化测试 / 校验脚本） ---------------- */
  var api = {
    engine: Engine,
    loadJSON: loadData,
    loadFile: handleFile,
    setEdgeOn: setEdgeOn,
    toggleEdge: function (id, on) { return setEdgeOn(id, on); },
    recompute: recompute,
    openDetail: openDetail,
    closeDetail: closeDetail,
    exportCSV: exportCSV,
    exportJSON: exportJSON,
    getState: function () {
      return {
        sourceName: model ? model.sourceName : '',
        lastUpdateMs: lastUpdateMs,
        totalItems: model ? model.totalItems : 0,
        counts: analysis ? analysis.counts : null,
        enabledEdges: analysis ? analysis.enabledEdges : 0,
        disabledEdges: analysis ? analysis.disabledEdges : 0,
        rows: analysis ? analysis.rows.map(function (r) {
          return {
            index: r.index, need: r.need, target: r.target,
            status: r.status, statusLabel: r.statusLabel, reason: r.reason,
            route: routeCache.has(r.index) ? routeCache.get(r.index) : null
          };
        }) : [],
        edgeIds: model ? model.edges.map(function (e) { return e.id; }) : []
      };
    },
    getRow: function (i) { return analysis ? analysis.rows[i] : null; },
    getBypassRoute: function (i) {
      if (!analysis) return null;
      var r = analysis.rows[i];
      var route = Engine.findBypassRoute(model, r);
      routeCache.set(i, route);
      if (openIndex === i) openDetail(i);
      return route;
    },
    isReady: function () { return !!(model && analysis); }
  };
  // window.TutorialRoute 即引擎 + 页面 API（Node 下 require engine 得到纯引擎）
  window.TutorialRoute = Object.assign(Engine, api);
  window.TutorialRouteApp = api;
  // 暴露最近一次整表重算耗时（闭包内变量的实时 getter）
  Object.defineProperty(window.TutorialRoute, 'lastUpdateMs', {
    configurable: true,
    get: function () { return lastUpdateMs; }
  });

  // 供冒烟测试等待
  document.documentElement.setAttribute('data-app-ready', '1');
})();
