/* 等距精灵深度拆片 —— 界面逻辑 */
(function () {
  'use strict';
  var S = window.SpriteSolver;

  /* ---------- 全局状态 ---------- */
  var state = {
    raw: null,          // 原始 JSON
    scene: null,        // loadScene 归一化结果
    disabled: [],       // 每精灵 {拆法号: true}
    result: null,       // solve 结果
    view: 'before',     // before | after
    selected: null,     // 选中像素 {x,y}
    scale: 8,
    show: { grid: false, cuts: true, conflict: true }
  };

  var $ = function (id) { return document.getElementById(id); };
  var base = $('baseCanvas'), overlay = $('overlayCanvas');
  var bctx = base.getContext('2d'), octx = overlay.getContext('2d');

  /* ---------- 工具 ---------- */
  function toast(msg, isErr) {
    var t = $('toast') || makeToast();
    t.textContent = msg;
    t.className = 'toast show' + (isErr ? ' err' : '');
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.className = 'toast'; }, 3200);
  }
  function makeToast() {
    var d = document.createElement('div');
    d.id = 'toast';
    document.body.appendChild(d);
    return d;
  }
  function rgb(c, a) {
    return a === undefined ? 'rgb(' + c.join(',') + ')' : 'rgba(' + c.concat(a).join(',') + ')';
  }
  function darken(c, f) { return c.map(function (v) { return Math.round(v * f); }); }

  /* ---------- 载入 ---------- */
  function loadJSON(obj) {
    try {
      var scene = S.loadScene(obj);
      state.raw = obj;
      state.scene = scene;
      state.disabled = scene.sprites.map(function () { return {}; });
      state.result = null;
      state.selected = null;
      $('solveBtn').disabled = false;
      $('exportBtn').disabled = true;
      $('exportPngBtn').disabled = true;
      renderSceneMeta();
      renderSpriteList();
      setView('before');
      computeScale();
      renderAll();
      toast('已载入 ' + scene.sprites.length + ' 张精灵，画布 ' + scene.width + '×' + scene.height);
    } catch (e) {
      toast('数据错误：' + e.message, true);
    }
  }

  function computeScale() {
    var sc = state.scene;
    if (!sc) return;
    var wrapW = $('canvasWrap').clientWidth - 36;
    var byW = Math.floor(wrapW / sc.width);
    state.scale = Math.max(2, Math.min(12, byW));
  }

  /* ---------- 场景元信息 / 精灵列表 ---------- */
  function renderSceneMeta() {
    var sc = state.scene;
    $('sceneMeta').innerHTML =
      '<div class="kv">' +
      '<b>画布</b><span>' + sc.width + ' × ' + sc.height + '</span>' +
      '<b>精灵</b><span>' + sc.sprites.length + ' 张</span>' +
      '<b>拆法总数</b><span>' + sc.sprites.reduce(function (a, s) { return a + s.cuts.length; }, 0) + '</span>' +
      '</div>';
  }

  function renderSpriteList() {
    var sc = state.scene;
    var html = '';
    sc.sprites.forEach(function (sp, i) {
      var picked = state.result && state.result.status === 'ok' ? state.result.schemes[i] : -1;
      html += '<div class="sprite-item">';
      html += '<div class="sprite-title"><span class="swatch" style="background:' + rgb(sp.color) + '"></span>' +
        '<span>#' + sp.id + ' ' + sp.name + '</span>' +
        '<span class="muted">(' + sp.width + '×' + sp.height + ' @ ' + sp.x + ',' + sp.y + ')</span></div>';
      html += '<div class="scheme-row">';
      sp.cuts.forEach(function (cuts, k) {
        var off = !!state.disabled[i][k];
        var cls = 'scheme-chip' + (off ? ' off' : '') + (picked === k ? ' picked' : '');
        var label = k === 0 ? '不切' : '切@[' + cuts.join(',') + ']';
        html += '<button class="' + cls + '" data-sp="' + i + '" data-k="' + k + '">' +
          '<span class="tag">' + k + '</span> ' + label + (cuts.length ? ' · ' + (cuts.length + 1) + '片' : ' · 1片') +
          '</button>';
      });
      html += '</div></div>';
    });
    $('spriteList').innerHTML = html;
    $('spriteList').querySelectorAll('.scheme-chip').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var i = +btn.dataset.sp, k = +btn.dataset.k;
        if (k === 0 && state.disabled[i][0] && Object.keys(state.disabled[i]).length >= state.scene.sprites[i].cuts.length) {
          toast('至少保留一个可用拆法', true);
          return;
        }
        state.disabled[i][k] = !state.disabled[i][k];
        // 保证至少一个拆法可用
        var sp = state.scene.sprites[i];
        var anyEnabled = sp.cuts.some(function (_, kk) { return !state.disabled[i][kk]; });
        if (!anyEnabled) { state.disabled[i][k] = !state.disabled[i][k]; toast('至少保留一个可用拆法', true); return; }
        state.result = null;
        invalidateResultUI();
        renderSpriteList();
        renderAll();
      });
    });
  }

  function invalidateResultUI() {
    $('exportBtn').disabled = true;
    $('exportPngBtn').disabled = true;
    $('resultBody').className = 'muted';
    $('resultBody').textContent = '拆法禁用状态已变更，请重新求解';
    $('cycleCard').hidden = true;
  }

  /* ---------- 求解 ---------- */
  function runSolve() {
    if (!state.scene) return;
    try {
      var r = S.solve(state.scene, state.disabled);
      state.result = r;
      state.selected = null;
      renderSpriteList();
      renderResult();
      setView(r.status === 'ok' ? 'after' : 'before');
      renderAll();
      if (r.status === 'ok') {
        var v = S.validateSolution(state.scene, r);
        toast(v.ok ? '求解成功：' + r.totalSlices + ' 片，逐像素校验通过（' + r.metrics.ms.toFixed(1) + 'ms）'
          : '校验失败：' + v.errors[0], !v.ok);
        $('exportBtn').disabled = !v.ok;
        $('exportPngBtn').disabled = !v.ok;
      } else {
        toast('无解：' + r.reason + '，已画出带证据的环', true);
      }
    } catch (e) {
      toast('求解异常：' + e.message, true);
    }
  }

  function renderResult() {
    var r = state.result, body = $('resultBody');
    if (!r) { body.className = 'muted'; body.textContent = '尚未求解'; return; }
    if (r.status === 'ok') {
      body.className = '';
      var rows = r.schemes.map(function (k, i) {
        var sp = state.scene.sprites[i];
        return '#' + sp.id + ' → 拆法 <b>' + k + '</b>（' +
          (k === 0 ? '整片' : sp.cuts[k].length + ' 刀 / ' + (sp.cuts[k].length + 1) + ' 片') + '）';
      });
      body.innerHTML =
        '<p><span class="pill ok">可绘 DAG</span></p>' +
        '<div class="kv">' +
        '<b>总片数</b><span>' + r.totalSlices + '</span>' +
        '<b>绘制步数</b><span>' + r.order.length + '</span>' +
        '<b>约束边</b><span>' + countEdges(r.graph) + '</span>' +
        '<b>搜索访问</b><span>' + r.metrics.nodesVisited + ' 节点</span>' +
        '<b>耗时</b><span>' + r.metrics.ms.toFixed(2) + ' ms</span>' +
        '</div><div style="margin-top:8px;font-size:12px;line-height:1.8">' + rows.join('<br>') + '</div>';
    } else {
      body.className = '';
      body.innerHTML = '<p><span class="pill bad">无解</span></p>' +
        '<div class="muted">' + r.reason + '</div>' +
        '<div class="kv" style="margin-top:8px"><b>搜索访问</b><span>' +
        (r.metrics.nodesVisited || 0) + ' 节点</span><b>耗时</b><span>' +
        r.metrics.ms.toFixed(2) + ' ms</span></div>';
      renderCycle();
    }
  }

  function countEdges(g) {
    return g.adj.reduce(function (a, vs) { return a + vs.length; }, 0);
  }

  /* ---------- 环图（无解证据） ---------- */
  function renderCycle() {
    var r = state.result;
    var card = $('cycleCard');
    if (!r || r.status === 'ok' || !r.cycle) { card.hidden = true; return; }
    card.hidden = false;
    var g = r.graph, cyc = r.cycle;
    var n = cyc.nodes.length, R = 90, cx = 130, cy = 115;
    function pt(idx) {
      var ang = -Math.PI / 2 + idx * 2 * Math.PI / n;
      return [cx + R * Math.cos(ang), cy + R * Math.sin(ang)];
    }
    var svg = '<svg class="cycle-svg" viewBox="0 0 260 230" xmlns="http://www.w3.org/2000/svg">';
    svg += '<defs><marker id="arr" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">' +
      '<path d="M0,0 L8,4 L0,8 Z" fill="#f0b429"/></marker></defs>';
    cyc.edges.forEach(function (e) {
      var uIdx = cyc.nodes.indexOf(e.u);
      var p1 = pt(uIdx), p2 = pt((uIdx + 1) % n);
      svg += '<line x1="' + p1[0] + '" y1="' + p1[1] + '" x2="' + p2[0] + '" y2="' + p2[1] +
        '" stroke="#f0b429" stroke-width="2" marker-end="url(#arr)"/>';
    });
    cyc.nodes.forEach(function (nodeId, idx) {
      var p = pt(idx), nd = g.nodes[nodeId], sp = state.scene.sprites[nd.sprite];
      svg += '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="20" fill="' + rgb(sp.color) +
        '" stroke="#e6ecf4" stroke-width="1.5"/>';
      svg += '<text x="' + p[0] + '" y="' + (p[1] + 4) + '" text-anchor="middle" font-size="11" fill="#fff">#' +
        sp.id + '</text>';
    });
    svg += '</svg>';
    var list = '<ul class="cycle-edge-list" style="padding-left:18px">';
    cyc.edges.forEach(function (e) {
      var a2 = g.nodes[e.u], b2 = g.nodes[e.v];
      var sa = state.scene.sprites[a2.sprite], sb = state.scene.sprites[b2.sprite];
      list += '<li>#' + sa.id + ' 先于 #' + sb.id + '，见证像素 <code>(' + e.x + ',' + e.y + ')</code>（点击该像素查看）</li>';
    });
    list += '</ul>';
    $('cycleBody').innerHTML = svg + list;
  }

  /* ---------- 画布渲染 ---------- */
  function sizeCanvas() {
    var sc = state.scene, k = state.scale;
    [base, overlay].forEach(function (c) {
      c.width = sc.width * k;
      c.height = sc.height * k;
      c.style.width = c.width + 'px';
      c.style.height = c.height + 'px';
    });
  }

  function clearCanvas() {
    bctx.clearRect(0, 0, base.width, base.height);
    octx.clearRect(0, 0, overlay.width, overlay.height);
    $('emptyHint').style.display = state.scene ? 'none' : '';
  }

  function renderAll() {
    if (!state.scene) { clearCanvas(); $('statusBar').textContent = '未加载场景'; return; }
    sizeCanvas();
    clearCanvas();
    if (state.view === 'before') renderBefore();
    else renderAfter();
    renderOverlay();
    renderStatus();
    if (state.selected) renderEvidence(state.selected.x, state.selected.y);
  }

  // 绘制单个精灵的矩形像素块
  function paintSprite(sp, shade) {
    var k = state.scale;
    for (var ly = 0; ly < sp.height; ly++) {
      for (var lx = 0; lx < sp.width; lx++) {
        var d = sp.depth[ly * sp.width + lx];
        if (d === 0) continue;
        var col = shade ? darken(sp.color, 0.62) : sp.color;
        bctx.fillStyle = rgb(col);
        bctx.fillRect((sp.x + lx) * k, (sp.y + ly) * k, k, k);
      }
    }
  }

  // 拆分前：整片按精灵编号升序绘制
  function renderBefore() {
    var sc = state.scene;
    sc.sprites.forEach(function (sp) { paintSprite(sp, false); });
  }

  // 拆分后：按求解得到的绘制序逐片绘制
  function renderAfter() {
    var r = state.result;
    if (!r || r.status !== 'ok') { renderBefore(); return; }
    var sc = state.scene, k = state.scale, g = r.graph;
    r.order.forEach(function (nodeId) {
      var nd = g.nodes[nodeId], sp = sc.sprites[nd.sprite];
      for (var ly = 0; ly < sp.height; ly++) {
        for (var lx = nd.lx0; lx < nd.lx1; lx++) {
          if (sp.depth[ly * sp.width + lx] === 0) continue;
          bctx.fillStyle = rgb(sp.color);
          bctx.fillRect((sp.x + lx) * k, (sp.y + ly) * k, k, k);
        }
      }
    });
  }

  /* ---------- 覆盖层：网格 / 片边界 / 冲突 / 环 / 选中 ---------- */
  function renderOverlay() {
    var sc = state.scene, k = state.scale;
    octx.clearRect(0, 0, overlay.width, overlay.height);

    if (state.show.grid) {
      octx.strokeStyle = 'rgba(255,255,255,.08)';
      octx.lineWidth = 1;
      for (var x = 0; x <= sc.width; x++) line(octx, x * k, 0, x * k, sc.height * k);
      for (var y = 0; y <= sc.height; y++) line(octx, 0, y * k, sc.width * k, y * k);
    }

    // 片边界（仅 after 视图且有解）
    if (state.show.cuts && state.view === 'after' && state.result && state.result.status === 'ok') {
      var r = state.result;
      state.scene.sprites.forEach(function (sp, i) {
        var intervals = S.schemeSlices(sp, r.schemes[i]);
        octx.strokeStyle = 'rgba(255,255,255,.85)';
        octx.lineWidth = 1;
        intervals.forEach(function (itv) {
          var gx0 = sp.x + itv[0], gx1 = sp.x + itv[1];
          rect(octx, gx0 * k + .5, sp.y * k + .5, (gx1 - gx0) * k - 1, sp.height * k - 1);
        });
      });
    }

    // 冲突 / 环标记
    if (state.show.conflict) {
      if (state.view === 'before' && state.scene) markConflicts();
      if (state.result && state.result.status === 'unsat' && state.result.cycle) markCyclePixels();
    }

    // 选中像素
    if (state.selected) {
      var px = state.selected.x, py = state.selected.y;
      octx.strokeStyle = '#4f9cff';
      octx.lineWidth = 2;
      octx.strokeRect(px * k + 1, py * k + 1, k - 2, k - 2);
    }
  }

  function line(c, x1, y1, x2, y2) { c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke(); }
  function rect(c, x, y, w, h) { c.strokeRect(x, y, w, h); }

  function markConflicts() {
    var sc = state.scene, k = state.scale;
    var marks = S.naiveConflicts(sc);
    octx.fillStyle = 'rgba(239,95,103,.45)';
    for (var y = 0; y < sc.height; y++) {
      for (var x = 0; x < sc.width; x++) {
        if (marks[y * sc.width + x]) octx.fillRect(x * k, y * k, k, k);
      }
    }
  }

  function markCyclePixels() {
    var k = state.scale, cyc = state.result.cycle, seen = {};
    octx.fillStyle = 'rgba(240,180,41,.55)';
    cyc.edges.forEach(function (e) {
      var key = e.x + ',' + e.y;
      if (seen[key]) return;
      seen[key] = true;
      octx.fillRect(e.x * k, e.y * k, k, k);
    });
  }

  function renderStatus() {
    var sc = state.scene, bar = $('statusBar');
    var parts = ['<span>画布 <b>' + sc.width + '×' + sc.height + '</b></span>'];
    parts.push('<span>视图 <b>' + (state.view === 'before' ? '拆分前·整片序' : '拆分后·约束序') + '</b></span>');
    if (state.result) {
      if (state.result.status === 'ok') {
        parts.push('<span class="status-ok">● 可绘：<b>' + state.result.totalSlices + '</b> 片，' +
          state.result.order.length + ' 步，' + state.result.metrics.ms.toFixed(1) + 'ms</span>');
      } else {
        parts.push('<span class="status-bad">● 无解（环长 ' +
          (state.result.cycle ? state.result.cycle.nodes.length : 0) + '）</span>');
      }
    }
    if (state.selected) parts.push('<span>选中像素 <b>(' + state.selected.x + ',' + state.selected.y + ')</b></span>');
    bar.innerHTML = parts.join('');
  }

  /* ---------- 像素证据面板 ---------- */
  function renderEvidence(px, py) {
    var sc = state.scene;
    var schemes = state.result && state.result.status === 'ok'
      ? state.result.schemes
      : sc.sprites.map(function () { return 0; });
    var ev = S.pixelEvidence(sc, schemes, px, py);
    var body = $('evidenceBody');
    if (ev.covering.length === 0) {
      body.className = 'muted';
      body.innerHTML = '<div class="ev-pixel">像素 (' + px + ',' + py + ')</div>无任何不透明覆盖片（透明）';
      return;
    }
    body.className = '';
    var html = '<div class="ev-pixel">像素 (' + px + ',' + py + ') — 前 → 后 共 ' + ev.covering.length + ' 片</div>';
    ev.covering.forEach(function (c, idx) {
      var sp = sc.sprites[c.sprite];
      html += '<div class="ev-cover"><span class="ev-rank">' + (idx + 1) + '</span>' +
        '<span class="swatch" style="background:' + rgb(sp.color) + ';width:12px;height:12px;border-radius:3px"></span>' +
        '<span>#' + sp.id + ' ' + sp.name + ' · 片' + c.slice + ' · 深度 ' + c.depth + '</span></div>';
    });
    if (ev.pairs.length) {
      html += '<div style="margin-top:10px">';
      ev.pairs.forEach(function (pr) {
        html += '<div class="ev-pair"><b>' + pr.front.name + '</b> <span class="ev-arrow">▶ 后画</span>' +
          ' / <b>' + pr.back.name + '</b> <span class="ev-arrow">▶ 先画</span><br><span class="muted">' +
          pr.reason + '</span></div>';
      });
      html += '</div>';
    }
    body.innerHTML = html;
  }

  /* ---------- 视图切换 ---------- */
  function setView(v) {
    state.view = v;
    document.querySelectorAll('.seg').forEach(function (b) {
      b.classList.toggle('active', b.dataset.view === v);
    });
    renderAll();
  }

  /* ---------- 导出 ---------- */
  function exportSolution() {
    var r = state.result;
    if (!r || r.status !== 'ok') return;
    var sc = state.scene;
    var g = r.graph;
    var drawOrder = r.order.map(function (nodeId, step) {
      var nd = g.nodes[nodeId], sp = sc.sprites[nd.sprite];
      return {
        step: step,
        spriteId: sp.id,
        spriteIndex: nd.sprite,
        slice: nd.slice,
        // 半开竖片：全局坐标 [gx0, gx1)，纵向覆盖精灵全高
        gx0: sp.x + nd.lx0,
        gx1: sp.x + nd.lx1,
        gy0: sp.y,
        gy1: sp.y + sp.height,
        localX0: nd.lx0,
        localX1: nd.lx1
      };
    });
    var payload = {
      canvas: { width: sc.width, height: sc.height },
      objective: { totalSlices: r.totalSlices, rule: '总片数最少；平手按精灵编号、拆法编号取最小' },
      schemes: sc.sprites.map(function (sp, i) {
        return { spriteId: sp.id, scheme: r.schemes[i], cuts: sp.cuts[r.schemes[i]] };
      }),
      slices: sc.sprites.map(function (sp, i) {
        var intervals = S.schemeSlices(sp, r.schemes[i]);
        return {
          spriteId: sp.id,
          slices: intervals.map(function (itv) {
            return { localX0: itv[0], localX1: itv[1], globalX0: sp.x + itv[0], globalX1: sp.x + itv[1] };
          })
        };
      }),
      drawOrder: drawOrder,
      metrics: {
        constraintEdges: countEdges(g),
        nodesVisited: r.metrics.nodesVisited,
        solveMs: Number(r.metrics.ms.toFixed(3))
      }
    };
    download('sprite-partition-solution.json', JSON.stringify(payload, null, 2), 'application/json');
    toast('已导出 ' + r.totalSlices + ' 个切片与 ' + drawOrder.length + ' 步绘制顺序');
  }

  function exportPNG() {
    if (!state.result || state.result.status !== 'ok') return;
    var url = base.toDataURL('image/png');
    var a = document.createElement('a');
    a.href = url;
    a.download = 'sprite-partition-render.png';
    a.click();
    toast('已导出渲染 PNG');
  }

  function download(name, text, mime) {
    var blob = new Blob([text], { type: mime });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  /* ---------- 事件 ---------- */
  $('fileInput').addEventListener('change', function (e) {
    var f = e.target.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      try { loadJSON(JSON.parse(reader.result)); }
      catch (err) { toast('JSON 解析失败：' + err.message, true); }
    };
    reader.readAsText(f);
    e.target.value = '';
  });
  $('loadSampleBtn').addEventListener('click', function () {
    fetch('samples/sprite-depths.json')
      .then(function (r) { return r.json(); })
      .then(loadJSON)
      .catch(function () { toast('样例加载失败（请通过 http 服务打开页面）', true); });
  });
  $('solveBtn').addEventListener('click', runSolve);
  $('exportBtn').addEventListener('click', exportSolution);
  $('exportPngBtn').addEventListener('click', exportPNG);
  document.querySelectorAll('.seg').forEach(function (b) {
    b.addEventListener('click', function () { setView(b.dataset.view); });
  });
  $('showGrid').addEventListener('change', function (e) { state.show.grid = e.target.checked; renderAll(); });
  $('showCuts').addEventListener('change', function (e) { state.show.cuts = e.target.checked; renderAll(); });
  $('showConflict').addEventListener('change', function (e) { state.show.conflict = e.target.checked; renderAll(); });

  overlay.parentElement.addEventListener('click', function (e) {
    if (!state.scene) return;
    var rectBox = base.getBoundingClientRect();
    var k = state.scale;
    var px = Math.floor((e.clientX - rectBox.left) / k);
    var py = Math.floor((e.clientY - rectBox.top) / k);
    if (px < 0 || py < 0 || px >= state.scene.width || py >= state.scene.height) return;
    state.selected = { x: px, y: py };
    renderAll();
  });
  overlay.parentElement.addEventListener('mousemove', function (e) {
    if (!state.scene) return;
    overlay.parentElement.style.cursor = 'crosshair';
  });
  window.addEventListener('resize', function () {
    if (!state.scene) return;
    computeScale();
    renderAll();
  });
})();
