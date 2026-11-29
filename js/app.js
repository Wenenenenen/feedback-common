/* 主应用：导入、编辑（锁/邻接阈值）、求解编排、历史回看、越页来源、导出。 */
(function (G) {
  'use strict';
  var RPG = G.RPG;
  var el = RPG.util.el, swatch = RPG.util.swatch, rgbCss = RPG.util.rgbCss,
    rgbHex = RPG.util.rgbHex, dist2 = RPG.util.dist2, fmt = RPG.util.fmt;

  var state = {
    raw: null,              // 最近一次导入的原始 JSON
    model: null,            // 解析模型
    bagValid: null,         // validateBags 结果
    workingLocks: null,     // Map(label -> colorIdx)，编辑中
    workingEdgeMin: null,   // Map("a,b" -> int)
    current: null,          // 当前展示的有效结果 {assignment,cost,elapsedMs,statesScanned,at}
    history: [],            // 历次有效结果（新在前）
    historyIndex: -1,       // -1 表示展示 current
    pageIdx: 0,
    highlightEdge: null,    // {a,b}
    solving: false
  };

  function $(id) { return document.getElementById(id); }

  function setBanner(kind, html) {
    var b = $('banner');
    b.className = 'banner ' + (kind || 'hidden');
    b.innerHTML = html || '';
  }

  // ---------- 导入 ----------
  async function handleImport(file) {
    var text;
    try { text = await file.text(); } catch (e) { return setBanner('error', '文件读取失败：' + e.message); }
    var parsed;
    try { parsed = RPG.model.parse(text); }
    catch (e) { return setBanner('error', '解析异常：' + e.message); }
    if (parsed.errors) {
      setBanner('error', '<b>输入校验失败</b>（未改动当前结果）：<ul>' +
        parsed.errors.map(function (m) { return '<li>' + escapeHtml(m) + '</li>'; }).join('') + '</ul>');
      return;
    }
    state.raw = JSON.parse(text);
    state.model = parsed.model;
    state.workingLocks = new Map(state.model.locks);
    state.workingEdgeMin = new Map(state.model.edgeMin);
    state.current = null; state.history = []; state.historyIndex = -1;
    state.pageIdx = 0; state.highlightEdge = null;

    var bv = RPG.bags.validateBags(state.model);
    state.bagValid = bv;
    if (!bv.valid) {
      setBanner('error', '<b>分袋无效</b>（未改动当前结果）：<ul>' +
        bv.errors.map(function (m) { return '<li>' + escapeHtml(m) + '</li>'; }).join('') + '</ul>');
    } else {
      setBanner('info', '导入成功：' + state.model.pages.length + ' 页、' +
        state.model.labels.length + ' 个标签、' + state.model.edgeList.length + ' 条邻接、' +
        state.model.bags.length + ' 个袋。可直接求解或先编辑约束。');
    }
    renderAll();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  // ---------- 求解 ----------
  async function runSolve() {
    if (!state.model) return setBanner('error', '请先导入数据');
    if (state.solving) return;
    var bv = RPG.bags.validateBags(state.model);
    state.bagValid = bv;
    if (!bv.valid) {
      setBanner('error', '<b>分袋无效，无法求解</b>：<ul>' +
        bv.errors.map(function (m) { return '<li>' + escapeHtml(m) + '</li>'; }).join('') + '</ul>');
      renderAll();
      return;
    }
    state.solving = true;
    $('solveBtn').disabled = true;
    setBanner('info', '求解中…（精确树分解 DP，时限 12 秒）');
    await new Promise(function (r) { setTimeout(r, 30); }); // 让 banner 先绘制

    var t0 = Date.now();
    var result;
    try {
      result = await RPG.solver.solve(state.model, bv.tree, {
        locks: state.workingLocks,
        edgeMin: state.workingEdgeMin
      }, { timeLimit: 12000 });
    } catch (e) {
      state.solving = false; $('solveBtn').disabled = false;
      return setBanner('error', '求解器异常：' + escapeHtml(e.message) + '（上次有效结果保留）');
    }
    state.solving = false; $('solveBtn').disabled = false;

    if (result.status !== 'ok') {
      // 失败不覆盖上次有效结果
      if (result.reason === 'unsat') {
        setBanner('error', '<b>约束无解</b>：当前锁色与邻接最小距离下不存在合法配色。上次有效结果保留。');
      } else {
        setBanner('error', '<b>求解超时（12 秒）</b>：未能在时限内确认精确解。上次有效结果保留。');
      }
      return;
    }
    var snapshot = {
      assignment: result.assignment,
      cost: result.cost,
      elapsedMs: result.elapsedMs,
      statesScanned: result.statesScanned,
      at: new Date(),
      locks: new Map(state.workingLocks),
      edgeMin: new Map(state.workingEdgeMin)
    };
    if (state.current) state.history.unshift(state.current);
    state.current = snapshot;
    state.historyIndex = -1;
    var totalPixels = state.model.labels.reduce(function (acc, id) { return acc + (state.model.pixelCount.get(id) || 0); }, 0);
    setBanner('success', '求解成功：目标值（像素×平方误差之和）= <b>' + fmt(Math.round(result.cost)) +
      '</b>，扫描 ' + fmt(result.statesScanned) + ' 状态，耗时 ' + result.elapsedMs + ' ms，共 ' +
      fmt(totalPixels) + ' 个非背景像素。可在下方查看换色前后对比。');
    renderAll();
  }

  // ---------- 渲染各面板 ----------
  function renderAll() {
    renderMeta();
    renderPageTabs();
    renderCanvas();
    renderLabelTable();
    renderEdgeTable();
    renderBagView();
    renderHistory();
    renderExportState();
  }

  function renderMeta() {
    var m = state.model;
    var box = $('meta');
    box.innerHTML = '';
    if (!m) { box.textContent = '尚未导入数据'; return; }
    var valid = state.bagValid && state.bagValid.valid;
    box.appendChild(el('div', { class: 'meta-row' }, [
      tag(m.pages.length + ' 页'), tag(m.labels.length + ' 标签'), tag(m.edgeList.length + ' 邻接'),
      tag(m.palette.length + ' 色'), tag(m.bags.length + ' 袋'),
      el('span', { class: 'tag ' + (valid ? 'tag-ok' : 'tag-bad'), text: valid ? '分袋合法' : '分袋无效' })
    ]));
  }
  function tag(text) { return el('span', { class: 'tag', text: text }); }

  function renderPageTabs() {
    var box = $('pageTabs');
    box.innerHTML = '';
    if (!state.model) return;
    state.model.pages.forEach(function (_p, i) {
      box.appendChild(el('button', {
        class: 'tab' + (i === state.pageIdx ? ' active' : ''),
        text: '第 ' + (i + 1) + ' 页',
        onclick: function () { state.pageIdx = i; state.highlightEdge = null; renderPageTabs(); renderCanvas(); renderEdgeTable(); }
      }));
    });
  }

  function displayedSnapshot() {
    if (state.historyIndex === -1) return state.current;
    return state.history[state.historyIndex] || null;
  }

  function renderCanvas() {
    var wrap = $('canvasWrap');
    wrap.innerHTML = '';
    if (!state.model) return;
    var snap = displayedSnapshot();
    var canvas = el('canvas', { id: 'pageCanvas', class: 'page-canvas' });
    wrap.appendChild(canvas);
    if (!snap) {
      var ctx = canvas.getContext('2d');
      canvas.width = state.model.pageCols[state.pageIdx];
      canvas.height = state.model.pageRows[state.pageIdx];
      ctx.fillStyle = '#f4f5f7'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#999'; ctx.font = '20px sans-serif';
      ctx.fillText('尚无有效配色结果', 24, 40);
      return;
    }
    RPG.render.renderPage(canvas, state.model.pages[state.pageIdx], state.model.palette,
      snap.assignment, { highlightEdge: state.highlightEdge });
    var info = $('canvasInfo');
    if (state.highlightEdge) {
      var e = state.highlightEdge;
      info.textContent = '高亮邻接边 (' + e.a + ',' + e.b + ') 的四邻接触像素';
    } else info.textContent = '';
  }

  function renderLabelTable() {
    var box = $('labelTable');
    box.innerHTML = '';
    var m = state.model;
    if (!m) return;
    var snap = displayedSnapshot();
    var table = el('table', { class: 'grid' });
    table.appendChild(el('thead', {}, [el('tr', {}, [
      th('标签'), th('像素总数'), th('目标色'), th('锁定'), th('配色（当前结果）'), th('单色平方误差')
    ])]));
    var tbody = el('tbody');
    m.labels.forEach(function (id, li) {
      var lock = state.workingLocks.get(id);
      var tr = el('tr');
      tr.appendChild(el('td', { text: String(id) }));
      tr.appendChild(el('td', { text: fmt(m.pixelCount.get(id) || 0) }));
      tr.appendChild(el('td', {}, [swatch(m.targets.get(id), rgbHex(m.targets.get(id))), textNode(rgbHex(m.targets.get(id)))]));
      // 锁下拉
      var sel = el('select', {
        onchange: function (ev) {
          var v = ev.target.value;
          if (v === '') state.workingLocks.delete(id);
          else state.workingLocks.set(id, Number(v));
        }
      });
      sel.appendChild(el('option', { value: '', text: '不锁定' }));
      m.palette.forEach(function (c, k) {
        var o = el('option', { value: String(k), text: '色号 ' + k + ' ' + rgbHex(c) });
        if (lock === k) o.selected = true;
        sel.appendChild(o);
      });
      tr.appendChild(el('td', {}, [sel]));
      // 结果色
      var ci = snap ? snap.assignment.get(id) : null;
      tr.appendChild(ci == null
        ? el('td', { class: 'muted', text: '—' })
        : el('td', {}, [swatch(m.palette[ci], '色号 ' + ci), textNode('色号 ' + ci)]));
      tr.appendChild(ci == null
        ? el('td', { class: 'muted', text: '—' })
        : el('td', { text: String(dist2(m.palette[ci], m.targets.get(id))) }));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    box.appendChild(table);
  }

  function renderEdgeTable() {
    var box = $('edgeTable');
    box.innerHTML = '';
    var m = state.model;
    if (!m) return;
    var snap = displayedSnapshot();
    var table = el('table', { class: 'grid' });
    table.appendChild(el('thead', {}, [el('tr', {}, [
      th('邻接边'), th('接触像素'), th('出现页'), th('最小 RGB² 距离'), th('当前实际距离²'), th('状态'), th('来源/高亮')
    ])]));
    var tbody = el('tbody');
    m.edgeList.forEach(function (e) {
      var key = e.a + ',' + e.b;
      var cur = state.workingEdgeMin.has(key) ? state.workingEdgeMin.get(key) : 0;
      var tr = el('tr');
      tr.appendChild(el('td', { text: '(' + e.a + ', ' + e.b + ')' }));
      tr.appendChild(el('td', { text: fmt(e.count) }));
      tr.appendChild(el('td', { text: e.pages.map(function (p) { return p + 1; }).join(', ') }));
      var inp = el('input', {
        type: 'number', min: '0', step: '100', value: String(cur), style: 'width:7em',
        onchange: function (ev) {
          var v = parseInt(ev.target.value, 10);
          if (!Number.isFinite(v) || v < 0) { ev.target.value = cur; return; }
          if (v === 0) state.workingEdgeMin.delete(key);
          else state.workingEdgeMin.set(key, v);
        }
      });
      tr.appendChild(el('td', {}, [inp]));
      var actual = snap ? dist2(m.palette[snap.assignment.get(e.a)], m.palette[snap.assignment.get(e.b)]) : null;
      tr.appendChild(actual == null ? el('td', { class: 'muted', text: '—' }) : el('td', { text: fmt(actual) }));
      var ok = actual == null ? null : actual >= cur;
      tr.appendChild(actual == null
        ? el('td', { class: 'muted', text: '—' })
        : el('td', { class: ok ? 'ok' : 'bad', text: ok ? '满足' : '违规' }));
      var onCurrentPage = e.pages.indexOf(state.pageIdx) >= 0;
      var hlBtn = el('button', {
        class: 'mini' + (state.highlightEdge && state.highlightEdge.a === e.a && state.highlightEdge.b === e.b ? ' active' : ''),
        text: onCurrentPage ? '本页高亮' : '跳到第 ' + (e.pages[0] + 1) + ' 页高亮',
        onclick: function () {
          state.highlightEdge = { a: e.a, b: e.b };
          if (!onCurrentPage) state.pageIdx = e.pages[0];
          renderAll();
        }
      });
      tr.appendChild(el('td', {}, [hlBtn]));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    box.appendChild(el('p', { class: 'hint', text: '距离为 RGB 三通道差值平方之和；阈值 0 表示不限制（同色允许）。点击高亮按钮可在对应页查看该边的四邻接触像素，"出现页"列即越页邻接来源。' }));
    box.appendChild(table);
  }

  function renderBagView() {
    var box = $('bagView');
    box.innerHTML = '';
    var m = state.model;
    if (!m) return;
    var bv = state.bagValid;
    if (!bv) return;
    var head = el('div', { class: 'hint' }, [
      textNode(bv.valid ? '分袋树校验通过：' + m.bags.length + ' 个袋，' + m.treeEdges.length + ' 条树边。'
        : '分袋树无效，详见顶部错误。')
    ]);
    box.appendChild(head);
    var rows = m.bags.map(function (bag, i) {
      return el('span', { class: 'bag-chip', title: '袋 ' + i + '（' + bag.length + ' 标签）' }, [
        el('b', { text: '袋' + i }), textNode(' [' + bag.join(',') + ']')
      ]);
    });
    box.appendChild(el('div', { class: 'bag-list' }, rows));
  }

  function renderHistory() {
    var box = $('history');
    box.innerHTML = '';
    if (!state.model) return;
    if (!state.current) {
      box.appendChild(el('p', { class: 'hint', text: '尚无求解结果。每次成功求解都会在此留下快照，失败不会覆盖。' }));
      return;
    }
    var ul = el('div', { class: 'history-list' });
    function row(snap, idx, label) {
      var active = idx === state.historyIndex;
      var changed = idx !== -1 && state.historyIndex === -1 ? diffSummary(state.current, snap) : null;
      var btn = el('button', {
        class: 'hist' + (active ? ' active' : ''),
        onclick: function () {
          state.historyIndex = idx;
          renderAll();
        }
      }, [
        el('div', { class: 'hist-title', text: label + ' · 目标值 ' + fmt(Math.round(snap.cost)) }),
        el('div', { class: 'hist-sub', text: snap.at.toLocaleTimeString('zh-CN') + ' · ' +
          snap.elapsedMs + 'ms · ' + fmt(snap.statesScanned) + ' 状态' +
          (snap.locks.size ? ' · 锁 ' + snap.locks.size : '') +
          (changed ? ' · 与当前差异：' + changed : '') })
      ]);
      return btn;
    }
    ul.appendChild(row(state.current, -1, '当前结果'));
    state.history.forEach(function (snap, i) { ul.appendChild(row(snap, i, '历史 #' + (i + 1))); });
    box.appendChild(ul);
    if (state.historyIndex !== -1) {
      box.appendChild(el('p', { class: 'hint warn' }, [
        textNode('正在回看历史快照（只读）。点击"当前结果"返回；编辑约束或重新求解不影响快照。'),
        el('button', { class: 'mini', text: '回到当前结果', onclick: function () { state.historyIndex = -1; renderAll(); } })
      ]));
    }
  }

  // 两个快照间换色标签数
  function diffSnapshot(a, b) {
    var changed = [];
    state.model.labels.forEach(function (id) {
      if (a.assignment.get(id) !== b.assignment.get(id)) {
        changed.push({ id: id, from: b.assignment.get(id), to: a.assignment.get(id) });
      }
    });
    return changed;
  }
  function diffSummary(current, old) {
    var d = diffSnapshot(current, old);
    if (!d.length) return '无换色';
    return d.length + ' 标签换色（' + d.slice(0, 4).map(function (x) {
      return x.id + ':' + x.from + '→' + x.to;
    }).join('，') + (d.length > 4 ? '…' : '') + '）';
  }

  function renderExportState() {
    var snap = displayedSnapshot();
    ['exportPageBtn', 'exportAllBtn', 'exportCsvBtn'].forEach(function (id) {
      $(id).disabled = !snap;
    });
  }

  function th(t) { return el('th', { text: t }); }
  function textNode(t) { return document.createTextNode(t); }

  // ---------- 导出动作 ----------
  async function onExportPage() {
    var snap = displayedSnapshot();
    if (!snap) return;
    await RPG.render.exportPagePng(state.model, snap.assignment, state.pageIdx);
  }
  async function onExportAll() {
    var snap = displayedSnapshot();
    if (!snap) return;
    await RPG.render.exportAllPngs(state.model, snap.assignment);
  }
  function onExportCsv() {
    var snap = displayedSnapshot();
    if (!snap) return;
    RPG.render.exportColorTable(state.model, snap.assignment);
  }

  // ---------- 启动 ----------
  function init() {
    $('fileInput').addEventListener('change', function (ev) {
      if (ev.target.files[0]) handleImport(ev.target.files[0]);
    });
    $('loadSampleBtn').addEventListener('click', async function () {
      try {
        var resp = await fetch('samples/region-palette.json');
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        var text = await resp.text();
        var blob = new File([text], 'region-palette.json', { type: 'application/json' });
        handleImport(blob);
      } catch (e) {
        setBanner('error', '内置样例加载失败（通过 file:// 打开时浏览器可能禁止 fetch）。请用文件选择器手动选择 samples/region-palette.json。');
      }
    });
    $('solveBtn').addEventListener('click', runSolve);
    $('exportPageBtn').addEventListener('click', onExportPage);
    $('exportAllBtn').addEventListener('click', onExportAll);
    $('exportCsvBtn').addEventListener('click', onExportCsv);

    // 拖拽导入
    var drop = document.body;
    drop.addEventListener('dragover', function (e) { e.preventDefault(); });
    drop.addEventListener('drop', function (e) {
      e.preventDefault();
      if (e.dataTransfer.files[0]) handleImport(e.dataTransfer.files[0]);
    });
  }

  G.addEventListener('DOMContentLoaded', init);
})(window);
