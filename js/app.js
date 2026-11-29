/* 蓝图换版等价核对 —— 页面逻辑（依赖 js/solver.js 的全局 BlueprintSolver） */
(function () {
  'use strict';
  var solver = window.BlueprintSolver;

  var SAMPLE_FALLBACK = {
    rules: '设备编号为整数，端口名按Unicode码点序比较；两图共用型录。group省略即为固定孔，有组时同类型、同方向、同组内可任意双射；线从out指向in。edge每项是[源设备,源端口,目标设备,目标端口,频道]，可重复。设备external省略即未命名，非空外接名在各图唯一。坐标只用于绘图。',
    types: {
      source: [{ name: 'out', dir: 'out' }],
      mix: [
        { name: 'in0', dir: 'in', group: 'g' },
        { name: 'in1', dir: 'in', group: 'g' },
        { name: 'out', dir: 'out' }
      ]
    },
    left: {
      devices: [
        { id: 1, type: 'source', external: '灯甲', xy: [0, 0] },
        { id: 2, type: 'source', external: '灯乙', xy: [0, 2] },
        { id: 3, type: 'mix', xy: [3, 1] }
      ],
      edges: [[1, 'out', 3, 'in0', 'red'], [2, 'out', 3, 'in1', 'blue']]
    },
    right: {
      devices: [
        { id: 30, type: 'mix', xy: [2, 0] },
        { id: 7, type: 'source', external: '灯乙', xy: [0, 0] },
        { id: 8, type: 'source', external: '灯甲', xy: [0, 2] }
      ],
      edges: [[7, 'out', 30, 'in0', 'blue'], [8, 'out', 30, 'in1', 'red']]
    }
  };

  var state = {
    types: null,
    left: null,
    right: null,
    locks: [],          // [{left, right}]
    result: null,       // 求解结果
    unlockedNote: '',   // 锁定时无解、去掉锁定可解 的提示
    selected: null      // {side:'left'|'right', id}
  };

  var $ = function (id) { return document.getElementById(id); };
  var SVGNS = 'http://www.w3.org/2000/svg';

  /* ---------- 状态提示 ---------- */
  function setStatus(kind, text) {
    var el = $('status');
    el.className = 'status status-' + kind;
    el.textContent = text;
  }

  /* ---------- 导入 ---------- */
  function readJsonFile(input, cb) {
    var f = input.files && input.files[0];
    if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      try { cb(JSON.parse(rd.result)); }
      catch (e) { setStatus('bad', '文件不是合法 JSON：' + e.message); }
      input.value = '';
    };
    rd.readAsText(f);
  }

  function loadCombined(obj) {
    if (!obj || !obj.left || !obj.right) {
      setStatus('bad', '合并文件须包含 left 与 right 两张蓝图');
      return;
    }
    state.types = obj.types || null;
    state.left = obj.left;
    state.right = obj.right;
    state.locks = [];
    state.selected = null;
    solveAndRender();
  }

  function loadSide(side, obj) {
    if (!obj || !Array.isArray(obj.devices) || !Array.isArray(obj.edges)) {
      setStatus('bad', (side === 'left' ? '甲方' : '乙方') + '文件须包含 devices 与 edges 数组');
      return;
    }
    if (obj.types) {
      var incoming = JSON.stringify(obj.types);
      if (state.types && JSON.stringify(state.types) !== incoming) {
        setStatus('bad', '两侧型录 types 不一致，请核对后重新导入');
        return;
      }
      state.types = obj.types;
    }
    state[side] = { devices: obj.devices, edges: obj.edges };
    state.locks = [];
    state.selected = null;
    solveAndRender();
  }

  /* ---------- 求解 ---------- */
  function solveAndRender() {
    state.result = null;
    state.unlockedNote = '';
    if (!state.left || !state.right) {
      setStatus('idle', '已载入 ' + (state.left ? '甲方' : '') + (state.left && state.right ? '、' : '') + (state.right ? '乙方' : '') + '，等待另一侧蓝图。');
      renderAll();
      return;
    }
    if (!state.types) {
      setStatus('bad', '缺少 types 型录（请在合并文件或某一侧文件中提供）');
      renderAll();
      return;
    }
    var r = solver.solveEquivalence({ types: state.types, left: state.left, right: state.right, locks: state.locks });
    state.result = r;
    if (r.status === 'equivalent') {
      setStatus('ok', '✓ 等价：已找到规范最小对应（' + r.deviceMap.length + ' 台设备，' +
        state.left.edges.length + ' 条线），耗时 ' + r.stats.ms.toFixed(1) + ' ms' +
        (state.locks.length ? '，含 ' + state.locks.length + ' 组锁定' : ''));
    } else if (r.status === 'none') {
      var hint = '';
      if (state.locks.length) {
        var r2 = solver.solveEquivalence({ types: state.types, left: state.left, right: state.right, locks: [] });
        if (r2.status === 'equivalent') hint = '；去掉全部锁定后可解，请检查锁定是否正确';
      }
      setStatus('bad', '✗ 无解：' + r.reason + hint + '（耗时 ' + r.stats.ms.toFixed(1) + ' ms）');
    } else {
      setStatus('bad', '输入错误：' + r.message);
    }
    renderAll();
  }

  /* ---------- 布局 ---------- */
  var DEV_W = 150, HEAD_H = 24, ROW_H = 18, PAD = 56, GRID_X = 200, GRID_Y = 150;

  function portLists(typeName) {
    var ports = state.types[typeName] || [];
    var ins = [], outs = [];
    ports.forEach(function (p) {
      (p.dir === 'in' ? ins : outs).push(p.name);
    });
    ins.sort(solver.cmpCodePoints);
    outs.sort(solver.cmpCodePoints);
    return { ins: ins, outs: outs };
  }

  function layoutSide(g) {
    var devs = g.devices;
    var useXy = devs.length > 0 && devs.every(function (d) { return Array.isArray(d.xy); });
    var pos = new Map(), dims = new Map(), anchors = new Map();
    var cols = Math.ceil(Math.sqrt(devs.length || 1));
    devs.forEach(function (d, i) {
      var pl = portLists(d.type);
      var h = HEAD_H + Math.max(pl.ins.length, pl.outs.length, 1) * ROW_H + 8;
      var x, y;
      if (useXy) { x = d.xy[0] * GRID_X + PAD; y = d.xy[1] * GRID_Y + PAD; }
      else { x = (i % cols) * GRID_X + PAD; y = Math.floor(i / cols) * GRID_Y + PAD; }
      pos.set(d.id, [x, y]);
      dims.set(d.id, h);
      pl.ins.forEach(function (p, j) { anchors.set(d.id + '|' + p, [x, y + HEAD_H + j * ROW_H + ROW_H / 2]); });
      pl.outs.forEach(function (p, j) { anchors.set(d.id + '|' + p, [x + DEV_W, y + HEAD_H + j * ROW_H + ROW_H / 2]); });
    });
    var maxX = 0, maxY = 0;
    pos.forEach(function (p, id) {
      maxX = Math.max(maxX, p[0] + DEV_W + PAD);
      maxY = Math.max(maxY, p[1] + dims.get(id) + PAD);
    });
    return { pos: pos, dims: dims, anchors: anchors, w: maxX, h: maxY };
  }

  function hashHue(s) {
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h % 360;
  }

  function groupOf(typeName, port) {
    var ports = state.types[typeName] || [];
    for (var i = 0; i < ports.length; i++) {
      if (ports[i].name === port) return ports[i].group || null;
    }
    return null;
  }

  /* ---------- 图渲染 ---------- */
  function el(tag, attrs, parent) {
    var n = document.createElementNS(SVGNS, tag);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }

  function matchedId(side, id) {
    if (!state.result || state.result.status !== 'equivalent') return null;
    var pairs = state.result.deviceMap;
    for (var i = 0; i < pairs.length; i++) {
      if (side === 'left' && pairs[i].left === id) return pairs[i].right;
      if (side === 'right' && pairs[i].right === id) return pairs[i].left;
    }
    return null;
  }

  function isLocked(side, id) {
    return state.locks.some(function (lk) {
      return (side === 'left' && lk.left === id) || (side === 'right' && lk.right === id);
    });
  }

  function renderSide(side) {
    var host = $(side === 'left' ? 'canvasLeft' : 'canvasRight');
    host.innerHTML = '';
    var g = state[side];
    if (!g) { host.innerHTML = '<p class="muted" style="padding:12px">尚未导入</p>'; return; }
    var lay = layoutSide(g);
    var svg = el('svg', { width: lay.w, height: lay.h, viewBox: '0 0 ' + lay.w + ' ' + lay.h }, host);

    var selId = state.selected && state.selected.side === side ? state.selected.id : null;
    var selMatch = selId !== null ? matchedId(side, selId) : null;
    var hlPorts = {}; // 'devId|port' -> true，所配插孔
    if (selId !== null && state.result && state.result.status === 'equivalent') {
      var leftDev = side === 'left' ? selId : selMatch;
      state.result.portMap.forEach(function (pp) {
        if (pp.leftDevice !== leftDev) return;
        hlPorts[(side === 'left' ? pp.leftDevice : pp.rightDevice) + '|' + (side === 'left' ? pp.leftPort : pp.rightPort)] = true;
      });
    }

    /* 边 */
    var parKey = {};
    g.edges.forEach(function (e) {
      var k = e[0] + '|' + e[1] + '|' + e[2] + '|' + e[3];
      parKey[k] = (parKey[k] || 0) + 1;
    });
    var parSeen = {};
    g.edges.forEach(function (e) {
      var s = e[0], sp = e[1], t = e[2], tp = e[3], ch = e[4];
      var a1 = lay.anchors.get(s + '|' + sp), a2 = lay.anchors.get(t + '|' + tp);
      if (!a1 || !a2) return;
      var k = s + '|' + sp + '|' + t + '|' + tp;
      var idx = parSeen[k] = (parSeen[k] || 0) + 1;
      var n = parKey[k];
      var off = (idx - (n + 1) / 2) * 14;
      var d;
      if (s === t) {
        var x1 = a1[0], y1 = a1[1], x2 = a2[0], y2 = a2[1];
        var top = Math.min(y1, y2) - 34 - Math.abs(off);
        d = 'M' + x1 + ',' + y1 + ' C' + (x1 + 46) + ',' + top + ' ' + (x2 - 46) + ',' + top + ' ' + x2 + ',' + y2;
      } else {
        var dx = Math.max(40, Math.abs(a2[0] - a1[0]) / 2);
        d = 'M' + a1[0] + ',' + a1[1] +
          ' C' + (a1[0] + dx) + ',' + (a1[1] + off) + ' ' + (a2[0] - dx) + ',' + (a2[1] + off) + ' ' + a2[0] + ',' + a2[1];
      }
      var incident = selId !== null && (s === selId || t === selId);
      var cls = 'edge' + (selId !== null ? (incident ? ' hl' : ' dim') : '');
      var color = 'hsl(' + hashHue(String(ch)) + ',65%,42%)';
      var p = el('path', { d: d, 'class': cls, stroke: color }, svg);
      var title = el('title', {}, p);
      title.textContent = s + '.' + sp + ' → ' + t + '.' + tp + '（频道 ' + ch + '）';
    });

    /* 设备 */
    g.devices.forEach(function (dev) {
      var p = lay.pos.get(dev.id);
      var h = lay.dims.get(dev.id);
      var pl = portLists(dev.type);
      var cls = 'dev-box';
      if (dev.id === selId) cls += ' selected';
      else if (dev.id === selMatch) cls += ' matched';
      if (isLocked(side, dev.id)) cls += ' locked';
      var grp = el('g', { 'class': 'dev', transform: 'translate(' + p[0] + ',' + p[1] + ')' }, svg);
      el('rect', { 'class': cls, width: DEV_W, height: h, rx: 6 }, grp);
      var head = el('text', { 'class': 'dev-head', x: 8, y: 16 }, grp);
      head.textContent = '#' + dev.id + '  ' + dev.type;
      if (dev.external) {
        var sub = el('text', { 'class': 'dev-sub', x: DEV_W - 8, y: 16, 'text-anchor': 'end' }, grp);
        sub.textContent = '⌁ ' + dev.external;
      }
      function drawPort(name, j, isIn) {
        var cy = HEAD_H + j * ROW_H + ROW_H / 2;
        var cx = isIn ? 0 : DEV_W;
        var gname = groupOf(dev.type, name);
        var fill = gname ? 'hsl(' + hashHue(dev.type + '|' + gname) + ',70%,60%)' : '#cbd5e1';
        el('circle', { 'class': 'port-dot', cx: cx, cy: cy, r: 5, fill: fill }, grp);
        if (hlPorts[dev.id + '|' + name]) {
          el('circle', { 'class': 'port-halo', cx: cx, cy: cy, r: 9 }, grp);
        }
        var label = el('text', {
          'class': 'port-label',
          x: isIn ? 9 : DEV_W - 9, y: cy + 3,
          'text-anchor': isIn ? 'start' : 'end'
        }, grp);
        label.textContent = name + (gname ? ' ‹' + gname + '›' : '');
      }
      pl.ins.forEach(function (name, j) { drawPort(name, j, true); });
      pl.outs.forEach(function (name, j) { drawPort(name, j, false); });
      grp.addEventListener('click', function () { onDeviceClick(side, dev.id); });
    });
  }

  /* ---------- 交互：选中与锁定 ---------- */
  function onDeviceClick(side, id) {
    var sel = state.selected;
    if (!sel) {
      state.selected = { side: side, id: id };
    } else if (sel.side === side && sel.id === id) {
      state.selected = null;
    } else if (sel.side !== side) {
      var l = sel.side === 'left' ? sel.id : id;
      var r = sel.side === 'left' ? id : sel.id;
      toggleLock(l, r);
      return; // toggleLock 内会 solveAndRender
    } else {
      state.selected = { side: side, id: id };
    }
    renderAll();
  }

  function toggleLock(l, r) {
    var i = state.locks.findIndex(function (lk) { return lk.left === l && lk.right === r; });
    if (i >= 0) {
      state.locks.splice(i, 1);
    } else {
      state.locks = state.locks.filter(function (lk) { return lk.left !== l && lk.right !== r; });
      state.locks.push({ left: l, right: r });
    }
    solveAndRender();
  }

  /* ---------- 表格 ---------- */
  function renderLocksBar() {
    var bar = $('locksBar');
    bar.innerHTML = '';
    if (!state.locks.length) {
      bar.innerHTML = '<span class="muted">无锁定。点击一侧设备、再点另一侧设备即可锁定/取消一对。</span>';
      return;
    }
    state.locks.forEach(function (lk) {
      var chip = document.createElement('span');
      chip.className = 'lockchip';
      chip.textContent = '🔒 甲#' + lk.left + ' ↔ 乙#' + lk.right + ' ';
      var x = document.createElement('button');
      x.textContent = '✕';
      x.title = '取消锁定';
      x.addEventListener('click', function () { toggleLock(lk.left, lk.right); });
      chip.appendChild(x);
      bar.appendChild(chip);
    });
  }

  function renderMapTable() {
    var tb = $('mapTable').querySelector('tbody');
    tb.innerHTML = '';
    if (!state.left) return;
    var solved = state.result && state.result.status === 'equivalent';
    var rByL = {};
    if (solved) state.result.deviceMap.forEach(function (pr) { rByL[pr.left] = pr.right; });
    var rightDevs = {};
    if (state.right) state.right.devices.forEach(function (d) { rightDevs[d.id] = d; });
    var ids = state.left.devices.map(function (d) { return d.id; }).sort(function (a, b) { return a - b; });
    ids.forEach(function (id) {
      var d = state.left.devices.find(function (x) { return x.id === id; });
      var rid = rByL[id];
      var rd = rid !== undefined ? rightDevs[rid] : null;
      var tr = document.createElement('tr');
      if (state.selected && state.selected.side === 'left' && state.selected.id === id) tr.className = 'selected';
      if (state.locks.some(function (lk) { return lk.left === id; })) tr.className += ' locked';
      function td(t) { var c = document.createElement('td'); c.textContent = t; return c; }
      tr.appendChild(td('#' + id));
      tr.appendChild(td(d.type));
      tr.appendChild(td(d.external || '—'));
      tr.appendChild(td('→'));
      tr.appendChild(td(rd ? '#' + rid : (solved ? '?' : '—')));
      tr.appendChild(td(rd ? rd.type : '—'));
      tr.appendChild(td(rd && rd.external ? rd.external : '—'));
      var c = document.createElement('td');
      if (solved && rd) {
        var b = document.createElement('button');
        var locked = state.locks.some(function (lk) { return lk.left === id && lk.right === rid; });
        b.textContent = locked ? '🔒' : '🔓';
        b.title = locked ? '取消锁定' : '锁定此对';
        b.addEventListener('click', function (ev) { ev.stopPropagation(); toggleLock(id, rid); });
        c.appendChild(b);
      }
      tr.appendChild(c);
      tr.addEventListener('click', function () {
        state.selected = { side: 'left', id: id };
        renderAll();
      });
      tb.appendChild(tr);
    });
    $('solveInfo').textContent = state.result && state.result.stats && state.result.stats.steps !== undefined
      ? '（搜索步数 ' + state.result.stats.steps + '）' : '';
  }

  function renderPortTable() {
    var tb = $('portTable').querySelector('tbody');
    tb.innerHTML = '';
    var solved = state.result && state.result.status === 'equivalent';
    if (!state.selected || !solved) {
      $('portHint').textContent = state.selected ? '（当前无解，无端口对应）' : '点击设备查看';
      return;
    }
    var leftDev = state.selected.side === 'left' ? state.selected.id : matchedId('right', state.selected.id);
    if (leftDev === null) { $('portHint').textContent = ''; return; }
    $('portHint').textContent = '甲方 #' + leftDev + ' ↔ 乙方 #' + matchedId('left', leftDev);
    var ldev = state.left.devices.find(function (x) { return x.id === leftDev; });
    state.result.portMap.forEach(function (pp) {
      if (pp.leftDevice !== leftDev) return;
      var tr = document.createElement('tr');
      function td(t) { var c = document.createElement('td'); c.textContent = t; return c; }
      var gl = groupOf(ldev.type, pp.leftPort);
      var gr = groupOf(ldev.type, pp.rightPort);
      tr.appendChild(td(pp.leftPort));
      tr.appendChild(td(gl ? gl : '固定'));
      tr.appendChild(td('→'));
      tr.appendChild(td(pp.rightPort));
      tr.appendChild(td(gr ? gr : '固定'));
      tb.appendChild(tr);
    });
  }

  function renderAll() {
    renderSide('left');
    renderSide('right');
    renderLocksBar();
    renderMapTable();
    renderPortTable();
    var ok = state.result && state.result.status === 'equivalent';
    $('btnExportJson').disabled = !ok;
    $('btnExportCsv').disabled = !ok;
  }

  /* ---------- 导出 / 重查 ---------- */
  function download(name, text, mime) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: mime || 'application/octet-stream' }));
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function exportJson() {
    var r = state.result;
    download('blueprint-mapping.json', JSON.stringify({
      format: 'blueprint-equivalence-mapping',
      version: 1,
      canonical: true,
      generatedAt: new Date().toISOString(),
      locks: state.locks,
      deviceMap: r.deviceMap,
      portMap: r.portMap
    }, null, 2), 'application/json');
  }

  function exportCsv() {
    var q = function (s) { return '"' + String(s).replace(/"/g, '""') + '"'; };
    var lines = ['left_device,left_port,right_device,right_port'];
    state.result.portMap.forEach(function (pp) {
      lines.push([pp.leftDevice, q(pp.leftPort), pp.rightDevice, q(pp.rightPort)].join(','));
    });
    download('blueprint-mapping.csv', '﻿' + lines.join('\r\n'), 'text/csv');
  }

  function recheckMapping(obj) {
    if (!state.types || !state.left || !state.right) {
      setStatus('warn', '请先导入两张蓝图，再导入对应表重查');
      return;
    }
    if (!obj || !Array.isArray(obj.deviceMap) || !Array.isArray(obj.portMap)) {
      setStatus('bad', '对应表格式不对：需要 deviceMap 与 portMap 数组');
      return;
    }
    var v = solver.verifyMapping({
      types: state.types, left: state.left, right: state.right,
      deviceMap: obj.deviceMap, portMap: obj.portMap
    });
    if (v.ok) {
      var note = '';
      if (state.result && state.result.status === 'equivalent') {
        var a = JSON.stringify(state.result.deviceMap) + JSON.stringify(state.result.portMap);
        var b = JSON.stringify(obj.deviceMap) + JSON.stringify(obj.portMap);
        note = a === b ? '，与当前解完全一致' : '，与当前规范最小解不同（同为合法解）';
      }
      setStatus('ok', '✓ 对应表校验通过：是合法等价对应' + note);
    } else {
      setStatus('bad', '✗ 对应表校验失败：' + v.message);
    }
  }

  /* ---------- 事件 ---------- */
  $('btnSample').addEventListener('click', function () {
    function apply(obj) {
      state.types = obj.types;
      state.left = obj.left;
      state.right = obj.right;
      state.locks = [];
      state.selected = null;
      solveAndRender();
    }
    if (location.protocol !== 'file:') {
      fetch('samples/blueprint-equivalence.json')
        .then(function (r) { return r.ok ? r.json() : Promise.reject(); })
        .then(apply)
        .catch(function () { apply(SAMPLE_FALLBACK); });
    } else {
      apply(SAMPLE_FALLBACK);
    }
  });
  $('fileCombined').addEventListener('change', function () { readJsonFile(this, loadCombined); });
  $('fileLeft').addEventListener('change', function () { readJsonFile(this, function (o) { loadSide('left', o); }); });
  $('fileRight').addEventListener('change', function () { readJsonFile(this, function (o) { loadSide('right', o); }); });
  $('fileMapping').addEventListener('change', function () { readJsonFile(this, recheckMapping); });
  $('btnExportJson').addEventListener('click', exportJson);
  $('btnExportCsv').addEventListener('click', exportCsv);
  $('btnPaste').addEventListener('click', function () {
    try { loadCombined(JSON.parse($('pasteText').value)); }
    catch (e) { setStatus('bad', '粘贴内容不是合法 JSON：' + e.message); }
  });

  renderAll();
})();
