/*!
 * app.js — 齿轮箱离合台账页面交互
 * 依赖 js/gear-engine.js 暴露的全局 GearEngine（经典脚本，无构建步骤）。
 */
(function () {
  'use strict';

  var GE = window.GearEngine;
  if (!GE) {
    document.body.insertAdjacentHTML('beforeend', '<p style="color:#ff6b6b;padding:24px">核心引擎 js/gear-engine.js 加载失败。</p>');
    return;
  }

  var PAGE_SIZE = 100;
  var BUDGET_MS = 8000;

  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function ratText(r) { return r ? GE.rtext(r) : '?'; }
  function decText(r) {
    if (!r) return '';
    var d = GE.rdecimal(r);
    return Number.isFinite(d) ? '≈ ' + String(Math.round(d * 1e6) / 1e6) : '';
  }

  var state = {
    prepared: null,
    batch: null,
    docName: '',
    eventPos: -1,
    analysis: null,
    pair: null,
    focusRoot: null,
    tablePage: 0,
    tableFilter: '',
    recomputeQueued: false
  };

  /* ---------------- 横幅 ---------------- */

  var bannerTimer = null;
  function showBanner(msg, kind, holdMs) {
    var box = $('banner');
    $('banner-msg').textContent = msg;
    box.className = 'banner' + (kind === 'info' ? ' info' : '');
    box.hidden = false;
    if (bannerTimer) clearTimeout(bannerTimer);
    if (holdMs) bannerTimer = setTimeout(function () { box.hidden = true; }, holdMs);
  }
  $('banner-close').addEventListener('click', function () { $('banner').hidden = true; });

  /* ---------------- 轴号解析 ---------------- */

  function buildShaftTextMap(prepared) {
    var m = new Map();
    prepared.shaftIds.forEach(function (id) { m.set(String(id), id); });
    return m;
  }

  function readPair() {
    if (!state.prepared) return null;
    var map = state.prepared._textMap || (state.prepared._textMap = buildShaftTextMap(state.prepared));
    var rawA = $('shaft-a').value.trim();
    var rawB = $('shaft-b').value.trim();
    var aId = map.has(rawA) ? map.get(rawA) : (rawA === '' ? undefined : null);
    var bId = map.has(rawB) ? map.get(rawB) : (rawB === '' ? undefined : null);
    if (aId === undefined || bId === undefined) return { empty: true };
    if (aId === null || bId === null) return { invalid: true, rawA: rawA, rawB: rawB };
    return {
      aId: aId, bId: bId,
      aNode: state.prepared.nodeOf.get(aId),
      bNode: state.prepared.nodeOf.get(bId)
    };
  }

  function populateShaftOptions() {
    var dl = $('shaft-options');
    dl.innerHTML = state.prepared.shaftIds.map(function (id) {
      return '<option value="' + esc(id) + '"></option>';
    }).join('');
  }

  /* ---------------- 文档载入 ---------------- */

  function loadDocument(raw, name) {
    var prepared;
    try {
      prepared = GE.prepareDocument(raw);
    } catch (e) {
      showBanner('导入失败：' + (e.message || e), 'error', 8000);
      return;
    }
    state.prepared = prepared;
    prepared._textMap = buildShaftTextMap(prepared);
    state.batch = null;
    state.docName = name;
    state.focusRoot = null;
    state.tablePage = 0;
    state.tableFilter = '';
    $('preset-filter').value = '';

    var slider = $('event-slider');
    slider.min = -1;
    slider.max = Math.max(-1, prepared.eventCount - 1);
    // 默认停在日志最后一条指令（台账终态）；样例终态正是“松离合 + 摘马达后查 0→2”
    state.eventPos = prepared.eventCount - 1;
    slider.value = String(state.eventPos);

    var qs = prepared.events.filter(function (e) { return e.op === 'query'; });
    if (qs.length) {
      $('shaft-a').value = String(qs[qs.length - 1].fromId);
      $('shaft-b').value = String(qs[qs.length - 1].toId);
    } else {
      $('shaft-a').value = String(prepared.shaftIds[0]);
      $('shaft-b').value = String(prepared.shaftIds[Math.min(1, prepared.shaftIds.length - 1)]);
    }
    $('shaft-a').classList.remove('invalid');
    $('shaft-b').classList.remove('invalid');

    populateShaftOptions();
    $('doc-meta').textContent = name + ' · ' + prepared.shaftIds.length + ' 轴 / ' +
      prepared.eventCount + ' 指令 / ' + prepared.queryCount + ' 查询';
    $('doc-meta').title = name;

    runBatch();
    recompute();
    renderPresetTable();
    showBanner('已载入 ' + name + '：' + prepared.shaftIds.length + ' 根轴、' +
      prepared.eventCount + ' 条指令、' + prepared.queryCount + ' 条预设查询', 'info', 3600);
  }

  function runBatch(button) {
    var btn = button || $('btn-bench');
    btn.disabled = true;
    setTimeout(function () {
      try {
        var b = GE.runPresetQueries(state.prepared);
        state.batch = b;
        renderBench(b);
        renderPresetTable();
      } catch (e) {
        showBanner('预设查询演算失败：' + (e.message || e), 'error', 8000);
      } finally {
        btn.disabled = false;
      }
    }, 20);
  }

  /* ---------------- 时间轴 / 当前指令 ---------------- */

  function clampPos(p) {
    var max = state.prepared ? state.prepared.eventCount - 1 : -1;
    return Math.max(-1, Math.min(max, p | 0));
  }

  function scheduleRecompute() {
    if (state.recomputeQueued) return;
    state.recomputeQueued = true;
    requestAnimationFrame(function () {
      state.recomputeQueued = false;
      recompute();
    });
  }

  function updateSliderFill() {
    var slider = $('event-slider');
    var max = Number(slider.max);
    var min = Number(slider.min);
    var pct = max === min ? 0 : ((Number(slider.value) - min) / (max - min)) * 100;
    slider.style.setProperty('--fill', pct + '%');
  }

  function eventDescription(ev) {
    if (!ev) return '<p class="muted">载入日志后在此显示当前指令的含义。</p>';
    if (ev.op === 'join') {
      var neg = ev.r[0] < 0n;
      return '<div><span class="ev-op ev-join">JOIN 接合</span>' +
        '离合 <b>#' + esc(ev.id) + '</b>：轴 <b>' + esc(ev.fromId) + '</b> → 轴 <b>' + esc(ev.toId) + '</b>，' +
        '约束 <span class="frac">ω_' + esc(ev.toId) + ' = ' +
        '<span class="' + (neg ? 'neg' : '') + '">' + esc(ratText(ev.r)) + '</span> · ω_' + esc(ev.fromId) + '</span>' +
        (neg ? '（负倍率，允许反转）' : '') + '</div>';
    }
    if (ev.op === 'open') {
      return '<div><span class="ev-op ev-open">OPEN 松开</span>' +
        '松开离合 <b>#' + esc(ev.id) + '</b>，移除该接合边；' +
        '此后该边不再参与分组与环路判定（卡住的组可能因此恢复）。</div>';
    }
    if (ev.op === 'motor') {
      if (!ev.m) {
        return '<div><span class="ev-op ev-motor">MOTOR 摘除</span>轴 <b>' + esc(ev.shaftId) + '</b> 的马达被摘除（speed = null），' +
          '该轴不再提供绝对转速锚点，所在一致组只显示相对传动比。</div>';
      }
      var mneg = ev.m[0] < 0n;
      return '<div><span class="ev-op ev-motor">MOTOR 马达</span>' +
        '轴 <b>' + esc(ev.shaftId) + '</b> 接入马达，设定有符号转速 ' +
        '<span class="frac ' + (mneg ? 'neg' : '') + '">' + esc(ratText(ev.m)) + '</span>' +
        '（精确有理数' + (mneg ? '，反转' : '') + '）。同组其它马达换算值必须与此一致。</div>';
    }
    if (ev.op === 'query') {
      return '<div><span class="ev-op ev-query">QUERY 预设查询</span>' +
        '查询轴 <b>' + esc(ev.fromId) + '</b> 与轴 <b>' + esc(ev.toId) + '</b>：' +
        '同组 / 卡死 / 比值或转速见右侧查询结果与预设表。</div>';
    }
    return '<div><span class="ev-op ev-init">UNKNOWN</span>未知指令类型：' + esc(ev.op) + '</div>';
  }

  function renderTimeline() {
    updateSliderFill();
    var pos = state.eventPos;
    var label = $('pos-label');
    var detail = $('event-detail');
    if (pos < 0) {
      label.textContent = '初始状态：尚未执行任何指令（k = 0）';
      detail.innerHTML = '<div><span class="ev-op ev-init">INIT</span>所有离合均未接合、所有马达均未接入。</div>';
      return;
    }
    var ev = state.prepared.events[pos];
    label.textContent = '第 ' + (pos + 1) + ' / ' + state.prepared.eventCount + ' 条指令（已应用前 ' + (pos + 1) + ' 条）· ' +
      ({ join: '接合', open: '松开', motor: '马达', query: '查询' }[ev.op] || ev.op);
    detail.innerHTML = eventDescription(ev);
  }

  function renderStats() {
    var a = state.analysis;
    $('stat-shafts').textContent = state.prepared.shaftIds.length;
    $('stat-events').textContent = state.prepared.eventCount;
    $('stat-cursor').textContent = state.eventPos < 0 ? '0 / ' + state.prepared.eventCount : (state.eventPos + 1) + ' / ' + state.prepared.eventCount;
    if (!a) return;
    $('stat-edges').textContent = a.activeEdges.length;
    $('stat-motors').textContent = a.activeMotorCount;
    $('stat-groups').textContent = a.groups.length;
    var locked = a.groups.filter(function (g) { return g.locked; }).length;
    $('stat-locked').textContent = locked;
    $('stat-locked').parentElement.classList.toggle('has-locked', locked > 0);
  }

  /* ---------------- 组选择 ---------------- */

  function groupStatusText(g) {
    if (g.locked) return '卡死';
    if (g.anchor) return '有马达 · 精确转速';
    return '仅相对传动比';
  }

  function renderGroupSelect() {
    var sel = $('group-select');
    var a = state.analysis;
    if (!a) { sel.innerHTML = ''; return; }
    var groups = a.groups.slice().sort(function (g1, g2) {
      return (g2.members.length - g1.members.length) || g1.rootNode - g2.rootNode;
    });
    var html = groups.map(function (g) {
      return '<option value="' + g.rootNode + '">组 ' + esc(g.rootId) + ' · ' + g.members.length + ' 轴 · ' +
        esc(groupStatusText(g)) + '</option>';
    }).join('');
    if (sel.innerHTML !== html) sel.innerHTML = html;

    var valid = state.focusRoot != null && a.groupByRoot.has(state.focusRoot);
    if (!valid) {
      var chosen = null;
      var pair = state.pair;
      if (pair && !pair.invalid && !pair.empty) {
        var ga = a.groupByRoot.get(a.rootOf[pair.aNode]);
        var gb = a.groupByRoot.get(a.rootOf[pair.bNode]);
        if (ga && gb) chosen = ga.members.length >= gb.members.length ? ga : gb;
      }
      if (!chosen) chosen = groups.filter(function (g) { return !!g.anchor; })[0] || groups[0];
      state.focusRoot = chosen.rootNode;
    }
    sel.value = String(state.focusRoot);
  }

  /* ---------------- 查询结果 ---------------- */

  function buildAdj(analysis) {
    var adj = new Map();
    analysis.activeEdges.forEach(function (e) {
      if (!adj.has(e.u)) adj.set(e.u, []);
      if (!adj.has(e.v)) adj.set(e.v, []);
      adj.get(e.u).push({ e: e, other: e.v, forward: true });
      adj.get(e.v).push({ e: e, other: e.u, forward: false });
    });
    return adj;
  }

  function bfsPath(adj, a, b) {
    if (a === b) return [];
    var prev = new Map();
    prev.set(a, null);
    var queue = [a];
    var head = 0;
    while (head < queue.length) {
      var x = queue[head++];
      if (x === b) break;
      var steps = adj.get(x) || [];
      for (var i = 0; i < steps.length; i++) {
        var st = steps[i];
        if (!prev.has(st.other)) { prev.set(st.other, { from: x, step: st }); queue.push(st.other); }
      }
    }
    if (!prev.has(b)) return null;
    var path = [];
    var cur = b;
    while (cur !== a) {
      var p = prev.get(cur);
      path.unshift({ from: p.from, to: cur, step: p.step });
      cur = p.from;
    }
    return path;
  }

  function groupMiniHTML(analysis, node, label) {
    var g = analysis.groupByRoot.get(analysis.rootOf[node]);
    if (!g) return '';
    var cls = g.locked ? 'tag-lock' : (g.anchor ? 'tag-motor' : 'tag-diff');
    return '<div class="group-mini"><div class="gm-row"><span>' + esc(label) + ' 轴 ' +
      esc(state.prepared.shaftIds[node]) + ' 所在组</span><span class="tag ' + cls + '">' +
      esc(groupStatusText(g)) + '</span></div>' +
      '<div class="gm-row"><span>组内轴数 / 马达数</span><span class="mono">' + g.members.length + ' / ' + g.motorCount + '</span></div></div>';
  }

  function conflictHTML(analysis, root) {
    var cyc = analysis.cycleConflicts.filter(function (c) { return analysis.dsu.find(c.u)[0] === root; });
    var mot = analysis.motorConflicts.filter(function (c) { return analysis.dsu.find(c.shaft)[0] === root; });
    if (!cyc.length && !mot.length) return '';
    var CAP = 6;
    function capItems(list, render) {
      var shown = list.slice(0, CAP);
      var html = shown.map(render).join('');
      if (list.length > CAP) {
        html += '<li class="conflict-more">… 另有 ' + (list.length - CAP) +
          ' 条同类冲突未展开；可拖动时间轴到矛盾出现的指令，或在预设表中按轴号筛选定位。</li>';
      }
      return html;
    }
    var items = capItems(cyc, function (c) {
      return '<li>矛盾接合 <b>#' + esc(c.edgeId) + '</b>（轴 ' + esc(c.fromId) + '→' + esc(c.toId) +
        '，倍率 <span class="mono">' + esc(ratText(c.r)) + '</span>）；已有路径倍率 ' +
        '<span class="mono">' + esc(ratText(c.pathRatio)) + '</span>，环路倍率积 = ' +
        '<span class="mono">' + esc(ratText(c.loopProduct)) + '</span> ≠ 1</li>';
    });
    items += capItems(mot, function (c) {
      return '<li>马达冲突：轴 <b>' + esc(c.shaftId) + '</b> 设定转速 ' +
        '<span class="mono">' + esc(ratText(c.speed)) + '</span>，换算到组根轴为 ' +
        '<span class="mono">' + esc(ratText(c.implied)) + '</span>，与已有马达换算值 ' +
        '<span class="mono">' + esc(ratText(c.existing)) + '</span> 不相等</li>';
    });
    return '<div class="conflict-box"><div class="conflict-title">卡死原因（约束矛盾，整组不可运转；' +
      '环矛盾 ' + cyc.length + ' 条 / 马达冲突 ' + mot.length + ' 条）</div><ul>' + items + '</ul></div>';
  }

  function chainHTML(path, aId, bId) {
    if (!path) return '';
    var product = GE.rat(1, 1);
    var parts = ['<span class="chain-node">' + esc(aId) + '</span>'];
    path.forEach(function (seg) {
      var e = seg.step.e;
      var r = seg.step.forward ? e.r : GE.rinv(e.r);
      product = GE.rmul(product, r);
      parts.push('<span class="chain-op">—[×' + esc(ratText(r)) + ']→</span>');
      parts.push('<span class="chain-node">' + esc(state.prepared.shaftIds[seg.to]) + '</span>');
    });
    return '<div class="chain-box"><div class="chain-title">传动链推导（沿活动接合边，反向边取倒数）</div>' +
      '<div class="chain-line">' + parts.join('') +
      ' <span class="chain-product">路径乘积 ω_' + esc(bId) + '/ω_' + esc(aId) + ' = ' + esc(ratText(product)) +
      '</span></div></div>';
  }

  function renderQuery() {
    var box = $('query-result');
    var pair = state.pair;
    $('shaft-a').classList.toggle('invalid', !!(pair && pair.invalid && pair.rawA.trim() !== '' &&
      !state.prepared._textMap.has(pair.rawA.trim())));
    $('shaft-b').classList.toggle('invalid', !!(pair && pair.invalid && pair.rawB.trim() !== '' &&
      !state.prepared._textMap.has(pair.rawB.trim())));

    if (!state.analysis) return;
    if (!pair || pair.empty) {
      box.innerHTML = '<p class="muted">请输入两根轴的轴号（可从下拉列表选择）。拖动时间轴时结果实时重算。</p>';
      state.highlightPath = null;
      return;
    }
    if (pair.invalid) {
      box.innerHTML = '<div class="verdict verdict-lock"><span class="verdict-icon">✕</span><div>轴号无法识别' +
        '<div class="verdict-sub">请使用日志 <code>shafts</code> 中存在的轴号。</div></div></div>';
      state.highlightPath = null;
      return;
    }

    var analysis = state.analysis;
    var ans = analysis.dsu.pairAnswer(pair.aNode, pair.bNode);
    var view = GE.formatAnswer(ans, state.prepared, pair.aId, pair.bId);

    if (!ans.sameGroup) {
      state.highlightPath = null;
      box.innerHTML =
        '<div class="verdict verdict-diff"><span class="verdict-icon">⇄</span><div>轴 ' + esc(pair.aId) +
        ' 与轴 ' + esc(pair.bId) + ' 不在同一组' +
        '<div class="verdict-sub">当前时刻没有任何活动接合路径连通二者，因此不存在可用传动比；两组各自的状态如下。</div></div></div>' +
        groupMiniHTML(analysis, pair.aNode, '轴 A') +
        groupMiniHTML(analysis, pair.bNode, '轴 B');
      return;
    }

    var adj = buildAdj(analysis);
    var path = bfsPath(adj, pair.aNode, pair.bNode);
    state.highlightPath = path;

    if (ans.locked) {
      box.innerHTML =
        '<div class="verdict verdict-lock"><span class="verdict-icon">⛔</span><div>两轴同组，但整组卡死' +
        '<div class="verdict-sub">组根：轴 ' + esc(view.rootId) + '；环路倍率乘积不为 1，或同组马达换算转速不一致。' +
        '松开对应离合 / 摘除或修正马达后，跳到新指令即可恢复。</div></div></div>' +
        conflictHTML(analysis, ans.root) +
        groupMiniHTML(analysis, pair.aNode, '轴 A');
      return;
    }

    var head = view.motorized
      ? '<div class="verdict verdict-ok"><span class="verdict-icon">✓</span><div>两轴同组 · 约束一致 · 有马达' +
        '<div class="verdict-sub">组根轴 ' + esc(view.rootId) + ' 的精确转速为 ' + esc(view.anchorText) +
        '（已约分），组内各轴转速由有理倍率精确推出。</div></div></div>'
      : '<div class="verdict verdict-ok" style="border-color:rgba(245,181,68,.45);background:var(--accent-soft);color:var(--accent)">' +
        '<span class="verdict-icon">✓</span><div>两轴同组 · 约束一致 · 无马达' +
        '<div class="verdict-sub">该组没有活动马达，只能给出相对传动比（不提供绝对转速）。</div></div></div>';

    var cells =
      '<div class="answer-cell wide ratio-cell"><span class="ac-label">传动比（终点 / 起点）</span>' +
      '<span class="ac-value">ω_' + esc(pair.bId) + ' = ' + esc(view.ratioText) + ' · ω_' + esc(pair.aId) + '</span>' +
      (decText(ans.ratio) ? '<span class="ac-dec">' + decText(ans.ratio) + '</span>' : '') +
      '<div class="ac-label" style="margin-top:5px">反向：ω_' + esc(pair.aId) + ' = ' +
      esc(GE.rtext(GE.rinv(ans.ratio))) + ' · ω_' + esc(pair.bId) + '</div></div>';

    if (view.motorized) {
      cells +=
        '<div class="answer-cell speed-cell"><span class="ac-label">轴 A（' + esc(pair.aId) + '）精确转速</span>' +
        '<span class="ac-value">' + esc(view.speedFromText) + '</span>' +
        (decText(ans.speedA) ? '<span class="ac-dec">' + decText(ans.speedA) + '</span>' : '') + '</div>' +
        '<div class="answer-cell speed-cell"><span class="ac-label">轴 B（' + esc(pair.bId) + '）精确转速</span>' +
        '<span class="ac-value">' + esc(view.speedToText) + '</span>' +
        (decText(ans.speedB) ? '<span class="ac-dec">' + decText(ans.speedB) + '</span>' : '') + '</div>';
    }

    box.innerHTML = head + '<div class="answer-grid">' + cells + '</div>' +
      chainHTML(path, pair.aId, pair.bId) +
      groupMiniHTML(analysis, pair.aNode, '轴 A');
  }

  /* ---------------- Canvas 结构图 ---------------- */

  var GraphView = {
    canvas: null, ctx: null, ro: null,
    positions: new Map(), screen: new Map(),
    edges: [], group: null, analysis: null,
    hoverNode: -1, drawQueued: false,
    view: { scale: 1, ox: 0, oy: 0 },
    W: 1000, H: 440,

    init: function () {
      this.canvas = $('graph-canvas');
      this.ctx = this.canvas.getContext('2d');
      var self = this;
      this.ro = new ResizeObserver(function () { self.scheduleDraw(); });
      this.ro.observe(this.canvas.parentElement);
      this.canvas.addEventListener('pointermove', function (e) { self.onMove(e); });
      this.canvas.addEventListener('pointerleave', function () {
        self.hoverNode = -1;
        $('graph-tooltip').hidden = true;
        self.scheduleDraw();
      });
      this.canvas.addEventListener('click', function (e) { self.onClick(e); });
    },

    scheduleDraw: function () {
      if (this.drawQueued) return;
      this.drawQueued = true;
      requestAnimationFrame(function () { this.drawQueued = false; this.draw(); }.bind(this));
    },

    nodeAtEvent: function (e) {
      var rect = this.canvas.getBoundingClientRect();
      var x = e.clientX - rect.left, y = e.clientY - rect.top;
      var best = null, bestD = Infinity;
      this.screen.forEach(function (p, node) {
        var d = Math.hypot(p.x - x, p.y - y);
        var hitR = Math.max(11, p.r + 7);
        if (d <= hitR && d < bestD) { best = node; bestD = d; }
      });
      return best;
    },

    onMove: function (e) {
      var hit = this.nodeAtEvent(e);
      var tip = $('graph-tooltip');
      if (hit == null) {
        if (this.hoverNode !== -1) { this.hoverNode = -1; this.scheduleDraw(); }
        tip.hidden = true;
        this.canvas.style.cursor = 'default';
        return;
      }
      if (hit !== this.hoverNode) { this.hoverNode = hit; this.scheduleDraw(); }
      this.canvas.style.cursor = 'pointer';
      var m = this.group.members.filter(function (mm) { return mm.node === hit; })[0];
      if (m) {
        var lines = ['轴 #' + m.id];
        if (m.motor) lines.push('马达设定转速 ' + GE.rtext(m.motor));
        if (m.speed) lines.push('当前精确转速 ' + GE.rtext(m.speed));
        lines.push(groupStatusText(this.group));
        tip.textContent = lines.join('\n');
        var rect = this.canvas.getBoundingClientRect();
        var sx = e.clientX - rect.left, sy = e.clientY - rect.top;
        tip.hidden = false;
        var tw = tip.offsetWidth, th = tip.offsetHeight;
        tip.style.left = Math.min(rect.width - tw - 8, sx + 14) + 'px';
        tip.style.top = Math.max(6, sy - th - 10) + 'px';
      }
    },

    onClick: function (e) {
      var hit = this.nodeAtEvent(e);
      if (hit == null || !state.prepared) return;
      var id = state.prepared.shaftIds[hit];
      var mode = (document.querySelector('input[name="clickmode"]:checked') || {}).value || 'A';
      var input = $(mode === 'B' ? 'shaft-b' : 'shaft-a');
      input.value = String(id);
      input.classList.remove('invalid');
      refreshPairAndQuery();
      this.draw();
    },

    layout: function (group, edges, preferNode) {
      var W = this.W, H = this.H;
      var pos = new Map();
      var n = group.members.length;
      this.mode = n <= 24 ? 'small' : (n <= 300 ? 'medium' : 'large');
      this.matrixCell = 10;

      if (this.mode === 'small') {
        var adj = new Map();
        edges.forEach(function (e) {
          if (!adj.has(e.u)) adj.set(e.u, []);
          if (!adj.has(e.v)) adj.set(e.v, []);
          adj.get(e.u).push(e.v); adj.get(e.v).push(e.u);
        });
        var root = (preferNode != null && group.members.some(function (m) { return m.node === preferNode; }))
          ? preferNode : group.members[0].node;
        var depth = new Map([[root, 0]]);
        var order = [root];
        for (var i = 0; i < order.length; i++) {
          var x = order[i];
          (adj.get(x) || []).forEach(function (y) {
            if (!depth.has(y)) { depth.set(y, depth.get(x) + 1); order.push(y); }
          });
        }
        var layers = new Map();
        group.members.forEach(function (m) {
          var d = depth.has(m.node) ? depth.get(m.node) : 99;
          if (!layers.has(d)) layers.set(d, []);
          layers.get(d).push(m.node);
        });
        var maxD = 0;
        layers.forEach(function (_v, d) { if (d > maxD) maxD = d; });
        var x0 = 110, x1 = W - 110;
        layers.forEach(function (nodes, d) {
          var x = maxD === 0 ? W / 2 : x0 + (x1 - x0) * (d / maxD);
          var cnt = nodes.length;
          var gap = cnt <= 1 ? 0 : Math.min(64, (H - 130) / (cnt - 1));
          var total = gap * (cnt - 1);
          nodes.forEach(function (nd, i) {
            pos.set(nd, { x: x, y: H / 2 - total / 2 + i * gap });
          });
        });
      } else if (this.mode === 'medium') {
        var R = Math.min(W, H) / 2 - 64;
        group.members.forEach(function (m, i) {
          var ang = -Math.PI / 2 + (2 * Math.PI * i) / n;
          pos.set(m.node, { x: W / 2 + R * Math.cos(ang), y: H / 2 + R * Math.sin(ang) });
        });
      } else {
        // 超大组：轴号矩阵点阵（边网会糊成一团，改为只突出查询链）
        var cols = Math.max(1, Math.ceil(Math.sqrt(n * (W / H))));
        var rows = Math.ceil(n / cols);
        var cwWorld = W / (cols + 1);
        var chWorld = H / (rows + 1);
        this.matrixCell = Math.min(cwWorld, chWorld);
        group.members.forEach(function (m, i) {
          var c = i % cols, r = Math.floor(i / cols);
          pos.set(m.node, { x: cwWorld * (c + 1), y: chWorld * (r + 1) });
        });
      }
      return pos;
    },

    draw: function () {
      var analysis = state.analysis;
      if (!analysis || !state.prepared || !this.ctx) return;
      var canvas = this.canvas, ctx = this.ctx;
      var rect = canvas.getBoundingClientRect();
      var cw = Math.max(80, rect.width);
      var ch = Math.max(220, rect.height || 440);
      var dpr = window.devicePixelRatio || 1;
      var pw = Math.round(cw * dpr), ph = Math.round(ch * dpr);
      if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);

      var g = analysis.groupByRoot.get(state.focusRoot) || analysis.groups[0];
      if (!g) return;
      this.group = g; this.analysis = analysis;

      var memberNodes = new Set(g.members.map(function (m) { return m.node; }));
      var edges = analysis.activeEdges.filter(function (e) { return memberNodes.has(e.u) && memberNodes.has(e.v); });
      this.edges = edges;

      var prefer = state.pair && !state.pair.invalid && !state.pair.empty ? state.pair.aNode : null;
      var pos = this.layout(g, edges, prefer); // 内部设置 this.mode: small / medium / large
      this.positions = pos;
      var mode = this.mode;

      var scale = Math.min(cw / this.W, ch / this.H);
      var ox = (cw - this.W * scale) / 2;
      var oy = (ch - this.H * scale) / 2;
      this.view = { scale: scale, ox: ox, oy: oy };
      function sx(p) { return ox + p.x * scale; }
      function sy(p) { return oy + p.y * scale; }

      var nodeR;
      if (mode === 'small') nodeR = 9;
      else if (mode === 'medium') nodeR = Math.max(3, 4.4 * scale);
      else nodeR = Math.max(2.2, Math.min(4.2, this.matrixCell * scale * 0.32));

      this.screen = new Map();
      g.members.forEach(function (m) {
        var p = pos.get(m.node);
        if (p) this.screen.set(m.node, { x: sx(p), y: sy(p), r: nodeR });
      }, this);

      var conflictIds = new Set();
      analysis.cycleConflicts.forEach(function (c) {
        if (analysis.dsu.find(c.u)[0] === g.rootNode) conflictIds.add(c.edgeId);
      });
      var highlightEdges = new Set();
      if (state.highlightPath) state.highlightPath.forEach(function (seg) { highlightEdges.add(seg.step.e); });

      // 平行边计数（用于弯曲 / 线宽）
      var pairCount = new Map(), pairIndex = new Map();
      edges.forEach(function (e) {
        var key = e.u < e.v ? e.u + '|' + e.v : e.v + '|' + e.u;
        pairCount.set(key, (pairCount.get(key) || 0) + 1);
      });
      var fontK = Math.min(1, Math.max(0.8, cw / 760));

      function edgeGeom(e) {
        var p1 = pos.get(e.u), p2 = pos.get(e.v);
        if (!p1 || !p2) return null;
        var x1 = sx(p1), y1 = sy(p1), x2 = sx(p2), y2 = sy(p2);
        var key = e.u < e.v ? e.u + '|' + e.v : e.v + '|' + e.u;
        var mult = pairCount.get(key) || 1;
        var cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
        var curve = 0, cpx = cx, cpy = cy;
        if (mode === 'small' && mult > 1) {
          var idx = pairIndex.get(key) || 0;
          pairIndex.set(key, idx + 1);
          var dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
          var nx = -dy / len, ny = dx / len;
          curve = (idx - (mult - 1) / 2) * 20;
          cpx = cx + nx * curve; cpy = cy + ny * curve;
        }
        return { x1: x1, y1: y1, x2: x2, y2: y2, cpx: cpx, cpy: cpy, curve: curve };
      }

      // ---- 边 ----
      if (mode === 'large') {
        // 数千轴的大组：全量边网不可读，只高亮当前查询的传动链
        highlightEdges.forEach(function (e) {
          var gm = edgeGeom(e);
          if (!gm) return;
          ctx.beginPath();
          ctx.moveTo(gm.x1, gm.y1);
          ctx.lineTo(gm.x2, gm.y2);
          ctx.strokeStyle = '#f5b544';
          ctx.lineWidth = 2.6;
          ctx.shadowColor = 'rgba(245,181,68,.5)';
          ctx.shadowBlur = 6;
          ctx.stroke();
          ctx.shadowBlur = 0;
        });
      } else {
        edges.forEach(function (e) {
          var gm = edgeGeom(e);
          if (!gm) return;
          var isHL = highlightEdges.has(e);
          var isBad = conflictIds.has(e.id) && (mode === 'small' || conflictIds.size <= 24);
          ctx.beginPath();
          ctx.moveTo(gm.x1, gm.y1);
          if (gm.curve !== 0) ctx.quadraticCurveTo(gm.cpx, gm.cpy, gm.x2, gm.y2);
          else ctx.lineTo(gm.x2, gm.y2);
          if (isHL) {
            ctx.strokeStyle = '#f5b544'; ctx.lineWidth = 3.4;
            ctx.shadowColor = 'rgba(245,181,68,.55)'; ctx.shadowBlur = 8;
          } else if (isBad) {
            ctx.strokeStyle = '#ff6b6b'; ctx.lineWidth = 2.2; ctx.setLineDash([7, 5]);
          } else if (mode === 'small') {
            var key = e.u < e.v ? e.u + '|' + e.v : e.v + '|' + e.u;
            var mult = pairCount.get(key) || 1;
            ctx.strokeStyle = mult > 1 ? 'rgba(159,176,198,0.55)' : 'rgba(159,176,198,0.38)';
            ctx.lineWidth = Math.min(2.6, 1.1 + Math.log2(mult + 1) * 0.5);
          } else {
            ctx.strokeStyle = 'rgba(159,176,198,0.16)';
            ctx.lineWidth = 1;
          }
          ctx.stroke();
          ctx.shadowBlur = 0;
          ctx.setLineDash([]);

          // 方向箭头 + 倍率标签（仅小图）
          if (mode === 'small') {
            var t = 0.62;
            var ax, ay, dx, dy;
            if (gm.curve !== 0) {
              var mt = 1 - t;
              ax = mt * mt * gm.x1 + 2 * mt * t * gm.cpx + t * t * gm.x2;
              ay = mt * mt * gm.y1 + 2 * mt * t * gm.cpy + t * t * gm.y2;
              dx = 2 * mt * (gm.cpx - gm.x1) + 2 * t * (gm.x2 - gm.cpx);
              dy = 2 * mt * (gm.cpy - gm.y1) + 2 * t * (gm.y2 - gm.cpy);
            } else {
              ax = gm.x1 + (gm.x2 - gm.x1) * t; ay = gm.y1 + (gm.y2 - gm.y1) * t;
              dx = gm.x2 - gm.x1; dy = gm.y2 - gm.y1;
            }
            var ang = Math.atan2(dy, dx), ah = 7;
            ctx.beginPath();
            ctx.moveTo(ax + ah * Math.cos(ang), ay + ah * Math.sin(ang));
            ctx.lineTo(ax + ah * Math.cos(ang + 2.5), ay + ah * Math.sin(ang + 2.5));
            ctx.lineTo(ax + ah * Math.cos(ang - 2.5), ay + ah * Math.sin(ang - 2.5));
            ctx.closePath();
            ctx.fillStyle = isHL ? '#f5b544' : (isBad ? '#ff6b6b' : 'rgba(159,176,198,0.75)');
            ctx.fill();

            var lx = gm.curve !== 0 ? gm.cpx : (gm.x1 + gm.x2) / 2;
            var ly = gm.curve !== 0 ? gm.cpy : (gm.y1 + gm.y2) / 2;
            var fs = 11 * fontK;
            ctx.font = '600 ' + fs + 'px ui-monospace, Menlo, Consolas, monospace';
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            var label = GE.rtext(e.r);
            ctx.lineWidth = 3.5;
            ctx.strokeStyle = 'rgba(11,15,21,0.85)';
            ctx.strokeText(label, lx, ly - 10 * fontK);
            ctx.fillStyle = isHL ? '#ffd98a' : (isBad ? '#ff9b9b' : '#b9c7da');
            ctx.fillText(label, lx, ly - 10 * fontK);
          }
        });
      }

      // ---- 节点 ----
      g.members.forEach(function (m) {
        var p = this.screen.get(m.node);
        if (!p) return;
        var isA = state.pair && !state.pair.invalid && !state.pair.empty && m.node === state.pair.aNode;
        var isB = state.pair && !state.pair.invalid && !state.pair.empty && m.node === state.pair.bNode;
        var isHover = this.hoverNode === m.node;
        var fill = g.locked ? '#ff6b6b' : (g.anchor ? '#3ddc97' : '#7d8fa8');
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = fill;
        ctx.globalAlpha = mode === 'large' ? 0.95 : 0.92;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.lineWidth = (isA || isB) ? 3.2 : (m.motor && mode === 'small' ? 2.2 : 1.4);
        ctx.strokeStyle = (isA || isB) ? '#f5b544' : (m.motor ? '#4cc2ff' : (isHover ? '#ffffff' : 'rgba(231,238,247,0.35)'));
        ctx.stroke();

        if (m.motor && mode === 'small') {
          var mx = p.x + p.r + 2, my = p.y - p.r - 2;
          ctx.beginPath(); ctx.arc(mx, my, 8, 0, Math.PI * 2);
          ctx.fillStyle = '#4cc2ff'; ctx.fill();
          ctx.fillStyle = '#06121c';
          ctx.font = '800 10px ui-monospace, monospace';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText('M', mx, my + 0.5);
        }

        var showLabel = mode === 'small' || isA || isB || isHover;
        if (showLabel) {
          var fs2 = (isA || isB ? 12.5 : 11.5) * fontK;
          ctx.font = (isA || isB ? '700 ' : '600 ') + fs2 + 'px ui-monospace, Menlo, Consolas, monospace';
          ctx.textAlign = 'center'; ctx.textBaseline = 'top';
          var ly2 = p.y + p.r + 5;
          ctx.lineWidth = 3.5;
          ctx.strokeStyle = 'rgba(11,15,21,0.9)';
          ctx.strokeText('#' + m.id, p.x, ly2);
          ctx.fillStyle = (isA || isB) ? '#ffd98a' : '#e7eef7';
          ctx.fillText('#' + m.id, p.x, ly2);
          if (m.motor && mode === 'small') {
            ctx.font = '600 ' + (10.5 * fontK) + 'px ui-monospace, monospace';
            ctx.strokeText(GE.rtext(m.motor), p.x, ly2 + 14 * fontK);
            ctx.fillStyle = '#7fd4ff';
            ctx.fillText(GE.rtext(m.motor), p.x, ly2 + 14 * fontK);
          }
        }
      }, this);

      if (mode === 'large') {
        ctx.font = '600 11.5px ' + 'ui-monospace, Menlo, Consolas, monospace';
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        var note = '点阵按轴号排列：每点 1 根轴（本组 ' + g.members.length + ' 轴）；点击节点可设为查询轴，悬停看转速';
        ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(11,15,21,0.75)';
        ctx.strokeText(note, 12, 10);
        ctx.fillStyle = '#8fa3bd';
        ctx.fillText(note, 12, 10);
      }
    }
  };

  /* ---------------- 预设查询表 ---------------- */

  function renderBench(b) {
    var over = b.elapsedMs > BUDGET_MS;
    var pct = Math.min(100, (b.elapsedMs / BUDGET_MS) * 100);
    $('bench-bar-fill').style.width = pct + '%';
    $('bench-bar-fill').classList.toggle('over', over);
    $('bench-summary').innerHTML =
      '全部 <b>' + b.queryCount + '</b> 条预设查询（' + b.shaftCount + ' 轴 / ' + b.eventCount + ' 指令）' +
      '批量演算耗时 <span class="big-ms' + (over ? ' over' : '') + '">' + b.elapsedMs.toFixed(0) +
      ' ms</span> / ' + BUDGET_MS + ' ms · ' + (over ? '超出预算' : '达标 ✓');
  }

  function verdictTag(q) {
    var r = q.result;
    if (r.locked) return '<span class="tag tag-lock">卡死</span>';
    if (!r.sameGroup) return '<span class="tag tag-diff">不同组</span>';
    return '<span class="tag tag-ok">同组 · 运转</span>' +
      (r.motorized ? '<span class="tag tag-motor">马达</span>' : '');
  }

  function detailText(q) {
    var r = q.result;
    if (r.locked) return '<span class="muted">整组卡死，无数值</span>';
    if (!r.sameGroup) return '<span class="muted">无约束路径</span>';
    var s = 'ω' + esc(q.to) + '/ω' + esc(q.from) + ' = <b class="mono">' + esc(r.ratioText) + '</b>';
    if (r.motorized) s += '<br><span class="mono" style="color:var(--green)">ω' + esc(q.from) + '=' + esc(r.speedFromText) +
      ' · ω' + esc(q.to) + '=' + esc(r.speedToText) + '</span>';
    return s;
  }

  function renderPresetTable() {
    var tbody = $('preset-tbody');
    if (!state.batch) { tbody.innerHTML = '<tr><td colspan="5" class="muted" style="padding:16px">载入日志后显示预设查询。</td></tr>'; return; }
    var f = state.tableFilter.trim().toLowerCase();
    var rows = state.batch.queries.map(function (q, i) { return { q: q, i: i }; }).filter(function (row) {
      if (!f) return true;
      var q = row.q, r = q.result;
      var hay = [q.eventNumber, q.from, q.to, r.ratioText, r.speedFromText, r.speedToText,
        r.locked ? '卡死 locked' : '', r.sameGroup ? '同组 same' : '不同组 different',
        r.motorized ? '马达 motor' : ''].join(' ').toLowerCase();
      return hay.indexOf(f) !== -1;
    });
    var pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    state.tablePage = Math.max(0, Math.min(state.tablePage, pages - 1));
    var start = state.tablePage * PAGE_SIZE;
    var slice = rows.slice(start, start + PAGE_SIZE);

    tbody.innerHTML = slice.map(function (row) {
      var q = row.q;
      return '<tr data-event="' + q.eventIndex + '" data-qindex="' + row.i + '">' +
        '<td class="mono muted">' + (row.i + 1) + '</td>' +
        '<td class="mono">#' + q.eventNumber + '</td>' +
        '<td class="pair">' + esc(q.from) + ' → ' + esc(q.to) + '</td>' +
        '<td>' + verdictTag(q) + '</td>' +
        '<td>' + detailText(q) + '</td></tr>';
    }).join('');

    $('preset-page-info').textContent = '第 ' + (state.tablePage + 1) + ' / ' + pages + ' 页 · ' +
      rows.length + ' / ' + state.batch.queries.length + ' 条';
    $('preset-prev-page').disabled = state.tablePage === 0;
    $('preset-next-page').disabled = state.tablePage >= pages - 1;
    highlightActivePresetRow();
  }

  function highlightActivePresetRow() {
    var tbody = $('preset-tbody');
    if (!tbody) return;
    var rows = tbody.querySelectorAll('tr[data-event]');
    rows.forEach(function (tr) {
      tr.classList.toggle('active', Number(tr.dataset.event) === state.eventPos);
    });
  }

  function jumpToEvent(eventIndex) {
    state.eventPos = clampPos(eventIndex);
    $('event-slider').value = String(state.eventPos);
    var q = state.batch ? state.batch.queries.filter(function (x) { return x.eventIndex === eventIndex; })[0] : null;
    if (q) {
      $('shaft-a').value = String(q.from);
      $('shaft-b').value = String(q.to);
    }
    recompute();
    document.querySelector('.query-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ---------------- 总重算 ---------------- */

  function refreshPairAndQuery() {
    state.pair = readPair();
    renderQuery();
  }

  function recompute() {
    if (!state.prepared) return;
    state.analysis = GE.analyzePrefix(state.prepared, state.eventPos + 1);
    renderTimeline();
    renderStats();
    refreshPairAndQuery();
    renderGroupSelect();
    GraphView.draw();
    highlightActivePresetRow();
  }

  /* ---------------- 事件绑定 ---------------- */

  function bind() {
    GraphView.init();
    // 轻量调试 / 自动化句柄（不影响页面功能）
    window.GearLedgerUI = { GraphView: GraphView, state: state };

    $('btn-import').addEventListener('click', function () { $('file-input').click(); });
    $('file-input').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) handleFile(file);
    });
    $('btn-sample').addEventListener('click', function () {
      loadDocument(GE.SAMPLE_DOC, '内置样例 samples/gear-clutches.json');
    });

    var slider = $('event-slider');
    slider.addEventListener('input', function () {
      state.eventPos = clampPos(Number(slider.value));
      scheduleRecompute();
    });
    slider.addEventListener('change', function () { recompute(); });

    $('btn-initial').addEventListener('click', function () {
      state.eventPos = -1; slider.value = '-1'; recompute();
    });
    $('btn-prev').addEventListener('click', function () {
      state.eventPos = clampPos(state.eventPos - 1); slider.value = String(state.eventPos); recompute();
    });
    $('btn-next').addEventListener('click', function () {
      state.eventPos = clampPos(state.eventPos + 1); slider.value = String(state.eventPos); recompute();
    });
    $('btn-jump').addEventListener('click', doJump);
    $('jump-input').addEventListener('keydown', function (e) { if (e.key === 'Enter') doJump(); });
    function doJump() {
      var n = parseInt($('jump-input').value, 10);
      if (!Number.isFinite(n) || n < 1) { showBanner('请输入从 1 开始的指令序号', 'error', 2600); return; }
      state.eventPos = clampPos(n - 1);
      slider.value = String(state.eventPos);
      recompute();
    }

    $('shaft-a').addEventListener('input', function () { refreshPairAndQuery(); GraphView.draw(); });
    $('shaft-b').addEventListener('input', function () { refreshPairAndQuery(); GraphView.draw(); });
    $('btn-query').addEventListener('click', function () {
      refreshPairAndQuery();
      GraphView.draw();
      $('query-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });

    $('group-select').addEventListener('change', function (e) {
      state.focusRoot = Number(e.target.value);
      GraphView.draw();
    });
    document.querySelectorAll('input[name="clickmode"]').forEach(function (r) {
      r.addEventListener('change', function () { GraphView.draw(); });
    });

    $('btn-bench').addEventListener('click', function () {
      if (state.prepared) runBatch($('btn-bench'));
    });
    $('btn-stress').addEventListener('click', function () {
      var btn = $('btn-stress');
      btn.disabled = true;
      setTimeout(function () {
        try {
          var doc = GE.createStressLog({
            shaftCount: 4096, eventCount: 60000, queryCount: 12000,
            seed: 46793, style: 'structured'
          });
          loadDocument(doc, '满额压测日志（内置写实生成 4096 轴 / 60000 指令 / 12000 查询，含卡死-恢复窗口）');
          showBanner('满额写实日志已载入：128 条传动链 + 故障窗口，批量计时见性能卡片（预算 8 秒）', 'info', 5000);
        } catch (e) {
          showBanner('压测日志生成失败：' + (e.message || e), 'error', 6000);
        } finally {
          btn.disabled = false;
        }
      }, 30);
    });

    $('preset-filter').addEventListener('input', function (e) {
      state.tableFilter = e.target.value;
      state.tablePage = 0;
      renderPresetTable();
    });
    $('preset-prev-page').addEventListener('click', function () { state.tablePage--; renderPresetTable(); });
    $('preset-next-page').addEventListener('click', function () { state.tablePage++; renderPresetTable(); });
    $('preset-tbody').addEventListener('click', function (e) {
      var tr = e.target.closest('tr[data-event]');
      if (tr) jumpToEvent(Number(tr.dataset.event));
    });

    // 拖放导入
    var overlay = $('drop-overlay');
    var dragDepth = 0;
    window.addEventListener('dragenter', function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') === -1) return;
      e.preventDefault(); dragDepth++; overlay.hidden = false;
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function () {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) overlay.hidden = true;
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault(); dragDepth = 0; overlay.hidden = true;
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) handleFile(file);
    });
  }

  function handleFile(file) {
    if (!/\.json$/i.test(file.name) && file.type !== 'application/json') {
      showBanner('请选择 .json 格式的齿轮箱日志', 'error', 5000);
      return;
    }
    file.text().then(function (txt) {
      var raw;
      try { raw = JSON.parse(txt); }
      catch (e) { showBanner('JSON 解析失败：' + e.message, 'error', 8000); return; }
      loadDocument(raw, file.name);
    }).catch(function (e) { showBanner('读取文件失败：' + (e.message || e), 'error', 6000); });
  }

  /* ---------------- 启动：优先 fetch 样例，file:// 回退内置 ---------------- */

  function autoLoad() {
    if (location.protocol === 'file:') {
      loadDocument(GE.SAMPLE_DOC, '内置样例 samples/gear-clutches.json（file:// 直开回退）');
      return;
    }
    fetch('samples/gear-clutches.json', { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (raw) { loadDocument(raw, 'samples/gear-clutches.json'); })
      .catch(function () { loadDocument(GE.SAMPLE_DOC, '内置样例 samples/gear-clutches.json（fetch 失败回退）'); });
  }

  bind();
  autoLoad();
})();
