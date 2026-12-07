/* chroma-legalizer 页面交互层。依赖全局 ChromaLegal（legalizer-core.js）。 */
(function () {
  'use strict';
  var CL = window.ChromaLegal;
  var $ = function (id) { return document.getElementById(id); };

  var DISPLAY_CHIP_CAP = 300;
  var DISPLAY_UNSOLVED_CAP = 200;

  var embeddedSample = JSON.parse($('embedded-sample').textContent);
  $('convention-text').textContent = (embeddedSample['约定'] || []).join('\n');

  var state = {
    model: null,
    fileLocks: new Map(),
    lock: new Map(),
    result: null,
    selected: null,          // {cx,cy}
    hoverKey: null,
    filter: 'all',
    gridVisible: true
  };

  /* ---------------- 小工具 ---------------- */
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }
  var toastTimer = 0;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 3200);
  }
  function setBusy(on) { $('busy').classList.toggle('show', !!on); }
  function showErrors(errors) {
    $('error-text').textContent = '文件未通过校验，未载入（请按 samples/chroma-legal.json 的格式）：';
    var ul = $('error-list');
    ul.innerHTML = '';
    (errors || ['未知错误']).forEach(function (e) { ul.appendChild(el('li', null, e)); });
    $('error-banner').hidden = false;
  }
  function hideError() { $('error-banner').hidden = true; }
  $('error-close').addEventListener('click', hideError);

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 400);
  }

  /* ---------------- 预览视图（原生像素画布 + 高清叠加网格/点选层） ---------------- */
  function createPreviewView(imgCanvas, overCanvas, stage) {
    var imgCtx = imgCanvas.getContext('2d');
    var ctx = overCanvas.getContext('2d');
    var gridCache = document.createElement('canvas');
    var model = null;
    var dpr = 1, sx = 1, sy = 1;
    var selKey = null, hovKey = null;
    var resizeQueued = false;
    var onPick = null, onHover = null;

    function groupFromEvent(e) {
      var rect = overCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height || !model) return null;
      var ix = (e.clientX - rect.left) / rect.width * model.w;
      var iy = (e.clientY - rect.top) / rect.height * model.h;
      if (ix < 0 || iy < 0 || ix >= model.w || iy >= model.h) return null;
      var cx = Math.floor(ix / 2), cy = Math.floor(iy / 2);
      return { cx: cx, cy: cy, key: cy + ',' + cx };
    }

    function buildGridCache() {
      var gc = gridCache.getContext('2d');
      gc.setTransform(1, 0, 0, 1, 0, 0);
      gc.clearRect(0, 0, gridCache.width, gridCache.height);
      var W = gridCache.width, H = gridCache.height;
      // 单元格在叠加层上的设备像素尺寸；过密时只画淡细线，避免网格成雾
      var cellDev = Math.min(2 * sx, 2 * sy);
      var dense = cellDev < 4;
      function lineSet(vertical) {
        var count = vertical ? model.cw : model.ch;
        if (dense) {
          gc.strokeStyle = 'rgba(225,235,255,0.16)';
          gc.lineWidth = Math.max(1, dpr * 0.75);
          gc.beginPath();
          for (var i = 0; i <= count; i++) {
            var imgPos = Math.min(2 * i, vertical ? model.w : model.h);
            var dev = imgPos * (vertical ? sx : sy);
            if (vertical) { gc.moveTo(dev, 0); gc.lineTo(dev, H); }
            else { gc.moveTo(0, dev); gc.lineTo(W, dev); }
          }
          gc.stroke();
          return;
        }
        // 暗色衬线 + 亮色主线，保证在任意画面上可见；整组线一次 path
        for (var pass = 0; pass < 2; pass++) {
          gc.strokeStyle = pass === 0 ? 'rgba(0,0,0,0.55)' : 'rgba(225,235,255,0.34)';
          gc.lineWidth = (pass === 0 ? 2 : 1) * dpr;
          gc.beginPath();
          for (var j = 0; j <= count; j++) {
            var ip = Math.min(2 * j, vertical ? model.w : model.h);
            var dv = ip * (vertical ? sx : sy);
            if (vertical) { gc.moveTo(dv, 0); gc.lineTo(dv, H); }
            else { gc.moveTo(0, dv); gc.lineTo(W, dv); }
          }
          gc.stroke();
        }
      }
      lineSet(true);
      lineSet(false);
    }

    function cellRect(key) {
      var parts = key.split(',');
      var cy = parseInt(parts[0], 10), cx = parseInt(parts[1], 10);
      var x0 = 2 * cx, y0 = 2 * cy;
      var rw = Math.min(2, model.w - x0), rh = Math.min(2, model.h - y0);
      return {
        cx: cx, cy: cy,
        x: x0 * sx, y: y0 * sy,
        w: Math.max(1, rw * sx), h: Math.max(1, rh * sy)
      };
    }

    function drawBadge(r, text, color) {
      var fs = Math.max(10, 11 * dpr);
      ctx.font = '600 ' + fs + 'px ui-monospace, Consolas, monospace';
      var tw = ctx.measureText(text).width;
      var pad = 5 * dpr, bh = fs + 8 * dpr, bw = tw + pad * 2;
      var bx = r.x + 3 * dpr, by = r.y + 3 * dpr;
      if (bx + bw > overCanvas.width - 2) bx = overCanvas.width - bw - 2;
      if (by + bh > overCanvas.height - 2) by = overCanvas.height - bh - 2;
      if (bx < 2) bx = 2; if (by < 2) by = 2;
      ctx.fillStyle = 'rgba(8,11,19,0.82)';
      roundRect(ctx, bx, by, bw, bh, 5 * dpr);
      ctx.fill();
      ctx.strokeStyle = color; ctx.lineWidth = dpr;
      roundRect(ctx, bx, by, bw, bh, 5 * dpr); ctx.stroke();
      ctx.fillStyle = color;
      ctx.textBaseline = 'middle';
      ctx.fillText(text, bx + pad, by + bh / 2 + 0.5 * dpr);
    }

    function roundRect(c, x, y, w, h, r) {
      r = Math.min(r, w / 2, h / 2);
      c.beginPath();
      c.moveTo(x + r, y);
      c.arcTo(x + w, y, x + w, y + h, r);
      c.arcTo(x + w, y + h, x, y + h, r);
      c.arcTo(x, y + h, x, y, r);
      c.arcTo(x, y, x + w, y, r);
      c.closePath();
    }

    function paint(sel, hov) {
      selKey = sel || null; hovKey = hov || null;
      if (!model) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, overCanvas.width, overCanvas.height);
      if (state.gridVisible) ctx.drawImage(gridCache, 0, 0);

      if (hovKey && hovKey !== selKey) {
        var rh = cellRect(hovKey);
        ctx.fillStyle = 'rgba(57,208,216,0.14)';
        ctx.fillRect(rh.x, rh.y, rh.w, rh.h);
        ctx.strokeStyle = 'rgba(57,208,216,0.95)';
        ctx.lineWidth = 2 * dpr;
        ctx.strokeRect(rh.x + dpr, rh.y + dpr, rh.w - 2 * dpr, rh.h - 2 * dpr);
      }
      if (selKey) {
        var rs = cellRect(selKey);
        ctx.fillStyle = 'rgba(255,176,32,0.20)';
        ctx.fillRect(rs.x, rs.y, rs.w, rs.h);
        ctx.strokeStyle = '#ffb020';
        ctx.lineWidth = 2.5 * dpr;
        ctx.strokeRect(rs.x + 1.25 * dpr, rs.y + 1.25 * dpr, rs.w - 2.5 * dpr, rs.h - 2.5 * dpr);
        drawBadge(rs, '(' + rs.cx + ',' + rs.cy + ')', '#ffb020');
      }
      if (hovKey && hovKey !== selKey) {
        var rh2 = cellRect(hovKey);
        drawBadge(rh2, '(' + rh2.cx + ',' + rh2.cy + ')', '#39d0d8');
      }
    }

    function resize() {
      var rect = overCanvas.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      var bw = Math.round(rect.width * dpr), bh = Math.round(rect.height * dpr);
      if (overCanvas.width !== bw || overCanvas.height !== bh || gridCache.width !== bw) {
        overCanvas.width = bw; overCanvas.height = bh;
        gridCache.width = bw; gridCache.height = bh;
      }
      if (model) {
        sx = overCanvas.width / model.w;
        sy = overCanvas.height / model.h;
        buildGridCache();
      }
      paint(selKey, hovKey);
    }

    function requestResize() {
      if (resizeQueued) return;
      resizeQueued = true;
      requestAnimationFrame(function () { resizeQueued = false; resize(); });
    }

    function setModel(m) {
      model = m;
      imgCanvas.width = m.w;
      imgCanvas.height = m.h;
      requestResize();
    }

    function setImage(rgba) {
      var imgData = imgCtx.createImageData(model.w, model.h);
      imgData.data.set(rgba);
      imgCtx.putImageData(imgData, 0, 0);
    }

    overCanvas.addEventListener('click', function (e) {
      var g = groupFromEvent(e);
      if (g && onPick) onPick(g);
    });
    overCanvas.addEventListener('pointermove', function (e) {
      var g = groupFromEvent(e);
      if (onHover) onHover(g ? g.key : null);
    });
    overCanvas.addEventListener('pointerleave', function () { if (onHover) onHover(null); });

    if (typeof ResizeObserver !== 'undefined') {
      var ro = new ResizeObserver(requestResize);
      ro.observe(stage);
    }
    window.addEventListener('resize', requestResize);

    return {
      setModel: setModel, setImage: setImage, resize: resize, paint: paint,
      attach: function (pick, hover) { onPick = pick; onHover = hover; }
    };
  }

  var beforeView = createPreviewView($('canvas-before'), $('over-before'), $('stage-before'));
  var afterView = createPreviewView($('canvas-after'), $('over-after'), $('stage-after'));
  var views = [beforeView, afterView];

  function refreshOverlays() {
    var sel = state.selected ? CL.groupKey(state.selected.cx, state.selected.cy) : null;
    views.forEach(function (v) { v.paint(sel, state.hoverKey); });
  }

  beforeView.attach(function (g) { selectGroup(g.cx, g.cy, { scrollNarrow: true }); },
    function (key) { state.hoverKey = key; refreshOverlays(); });
  afterView.attach(function (g) { selectGroup(g.cx, g.cy, { scrollNarrow: true }); },
    function (key) { state.hoverKey = key; refreshOverlays(); });

  /* ---------------- 载入文档 ---------------- */
  function setFileMeta(name, m) {
    var meta = $('file-meta');
    meta.innerHTML = '';
    meta.appendChild(el('span', null, '文件：'));
    meta.appendChild(el('b', null, name));
    meta.appendChild(document.createTextNode(' · '));
    meta.appendChild(el('span', null, '画面 '));
    meta.appendChild(el('b', null, m.w + '×' + m.h));
    meta.appendChild(document.createTextNode(' · 色度格 '));
    meta.appendChild(el('b', null, m.cw + '×' + m.ch));
    meta.appendChild(document.createTextNode(' · '));
    meta.appendChild(el('b', null, String(m.cw * m.ch)));
    meta.appendChild(el('span', null, ' 组'));
  }

  function loadObject(obj, name) {
    var checked = CL.loadDocument(obj, name);
    if (!checked.ok) { showErrors(checked.errors); return; }
    hideError();
    var m = checked.model;
    state.model = m;
    state.fileLocks = new Map(m.locks);
    state.lock = new Map(m.locks);
    state.selected = null;
    state.hoverKey = null;
    state.filter = 'all';
    document.querySelectorAll('.fbtn').forEach(function (b) {
      b.classList.toggle('active', b.dataset.filter === 'all');
    });
    $('jump-x').max = m.cw - 1; $('jump-y').max = m.ch - 1;

    beforeView.setModel(m);
    afterView.setModel(m);
    setBusy(true);
    // 让按钮/遮罩先绘制一帧，再执行（最大图求解约半秒）
    requestAnimationFrame(function () {
      setTimeout(function () {
        try {
          state.result = CL.solveAll(m, state.lock);
          beforeView.setImage(CL.renderRGBA(m, m.u0, m.v0));
          afterView.setImage(CL.renderRGBA(m, state.result.uOut, state.result.vOut));
          setFileMeta(name, m);
          renderAll();
          var first = state.result.unsolved.length ? state.result.unsolved[0] : { cx: 0, cy: 0 };
          selectGroup(first.cx, first.cy, { scrollNarrow: false });
          setBusy(false);
          toast('已载入 ' + name + '：' + m.w + '×' + m.h + '，共 ' + state.result.total + ' 组，修正 ' + state.result.changed + ' 组' +
            (state.result.unsolved.length ? '，无解 ' + state.result.unsolved.length + ' 组' : ''));
        } catch (err) {
          setBusy(false);
          showErrors([String(err && err.message ? err.message : err)]);
        }
      }, 30);
    });
  }

  /* ---------------- 汇总渲染 ---------------- */
  function recomputeAggregates() {
    var r = state.result;
    r.unsolved = [];
    r.changed = 0; r.lockedU = 0; r.lockedV = 0; r.lockedBoth = 0; r.lockedGroups = 0;
    r.groups.forEach(function (g) {
      var lk = g.lock || { u: false, v: false };
      if (lk.u) r.lockedU++;
      if (lk.v) r.lockedV++;
      if (lk.u && lk.v) r.lockedBoth++;
      if (lk.u || lk.v) r.lockedGroups++;
      if (g.solution.status === 'unsolvable') {
        r.unsolved.push({ cx: g.cx, cy: g.cy, index: g.index, reason: g.solution.reason });
      } else if (g.solution.U !== g.u0 || g.solution.V !== g.v0) {
        r.changed++;
      }
    });
  }

  function renderStats() {
    var r = state.result, m = state.model;
    var stats = $('stats');
    stats.innerHTML = '';
    function stat(cls, label, value, filter) {
      var d = el('div', 'stat' + (cls ? ' ' + cls : '') + (filter ? ' clickable' : ''));
      d.appendChild(el('span', null, label));
      d.appendChild(el('b', null, String(value)));
      if (filter) d.addEventListener('click', function () { setFilter(filter); });
      stats.appendChild(d);
    }
    stat('', '画面', m.w + '×' + m.h);
    stat('', '色度格', m.cw + '×' + m.ch);
    stat('', '组总数', r.total);
    stat(r.changed ? 'warn' : 'ok', '已改动', r.changed, 'changed');
    stat(r.lockedU + r.lockedV ? 'warn' : '', '锁定轴 U/V', r.lockedU + '/' + r.lockedV, 'locked');
    stat(r.unsolved.length ? 'danger' : 'ok', '无解组', r.unsolved.length, 'unsolved');
  }

  function renderUnsolved() {
    var panel = $('unsolved-panel'), list = $('unsolved-list');
    var us = state.result.unsolved;
    $('unsolved-count').textContent = us.length;
    if (!us.length) { panel.hidden = true; list.innerHTML = ''; return; }
    panel.hidden = false;
    list.innerHTML = '';
    var shown = us.slice(0, DISPLAY_UNSOLVED_CAP);
    shown.forEach(function (u) {
      var b = el('button', 'us-item');
      b.type = 'button';
      b.appendChild(el('span', 'us-coord', '组 (' + u.cx + ', ' + u.cy + ')'));
      b.appendChild(el('span', 'us-reason', u.reason));
      b.addEventListener('click', function () {
        selectGroup(u.cx, u.cy, { scrollNarrow: true });
      });
      list.appendChild(b);
    });
    if (us.length > shown.length) {
      list.appendChild(el('div', 'list-note', '仅列出前 ' + DISPLAY_UNSOLVED_CAP + ' 组；其余可用坐标输入或筛选“无解”逐组查看。'));
    }
  }

  function groupMatchesFilter(g, f) {
    if (f === 'changed') return g.solution.status === 'ok' && (g.solution.U !== g.u0 || g.solution.V !== g.v0);
    if (f === 'locked') { var lk = g.lock || {}; return !!(lk.u || lk.v); }
    if (f === 'unsolved') return g.solution.status === 'unsolvable';
    return true;
  }

  function renderChips() {
    var r = state.result;
    $('cnt-all').textContent = r.total;
    $('cnt-changed').textContent = r.changed;
    $('cnt-locked').textContent = r.lockedGroups;
    $('cnt-unsolved').textContent = r.unsolved.length;

    var strip = $('chip-strip');
    strip.innerHTML = '';
    var f = state.filter;
    var matched = r.groups.filter(function (g) { return groupMatchesFilter(g, f); });
    var shown = matched.slice(0, DISPLAY_CHIP_CAP);
    shown.forEach(function (g) {
      var cls = 'gchip';
      if (g.solution.status === 'unsolvable') cls += ' unsolved';
      else if (g.solution.U !== g.u0 || g.solution.V !== g.v0) cls += ' changed';
      var lk = g.lock || {};
      if (lk.u || lk.v) cls += ' locked';
      if (state.selected && state.selected.cx === g.cx && state.selected.cy === g.cy) cls += ' sel';
      var chip = el('button', cls, '(' + g.cx + ',' + g.cy + ')');
      chip.type = 'button';
      var tip = '组 (' + g.cx + ',' + g.cy + ') 原码 U=' + g.u0 + ' V=' + g.v0;
      if (g.solution.status === 'unsolvable') tip += '；无解：' + g.solution.reason;
      else tip += ' → U=' + g.solution.U + ' V=' + g.solution.V + '，d²=' + g.solution.d2;
      if (lk.u || lk.v) tip += '；锁 ' + (lk.u ? 'U' : '') + (lk.u && lk.v ? 'V' : (lk.v ? 'V' : ''));
      chip.title = tip;
      chip.addEventListener('click', function () { selectGroup(g.cx, g.cy, { scrollNarrow: false }); });
      strip.appendChild(chip);
    });
    if (!matched.length) {
      strip.appendChild(el('span', 'list-note', '当前筛选下没有组。'));
    } else if (matched.length > shown.length) {
      strip.appendChild(el('span', 'list-note', '筛选结果 ' + matched.length + ' 组，仅显示前 ' + DISPLAY_CHIP_CAP + ' 个；请用坐标定位或缩小范围。'));
    }
  }

  function markSelectedChip() {
    var strip = $('chip-strip');
    var sel = state.selected;
    Array.prototype.forEach.call(strip.querySelectorAll('.gchip'), function (c) {
      var m = c.textContent.match(/^\((\d+),(\d+)\)$/);
      c.classList.toggle('sel', !!sel && m && +m[1] === sel.cx && +m[2] === sel.cy);
    });
  }

  function setFilter(f) {
    state.filter = f;
    document.querySelectorAll('.fbtn').forEach(function (b) {
      b.classList.toggle('active', b.dataset.filter === f);
    });
    renderChips();
  }
  document.querySelectorAll('.fbtn').forEach(function (b) {
    b.addEventListener('click', function () { setFilter(b.dataset.filter); });
  });

  function updateExportState() {
    var blocked = !state.model || state.result.unsolved.length > 0;
    $('btn-export').disabled = !!blocked;
    $('btn-copy-json').disabled = !!blocked;
    $('note-after').textContent = state.result.unsolved.length
      ? state.result.unsolved.length + ' 组无解 · 导出已禁止'
      : '已调整 ' + state.result.changed + ' / ' + state.result.total + ' 组';
    $('note-before').textContent = 'U/V = 导入值';
  }

  function renderAll() {
    renderStats();
    renderUnsolved();
    renderChips();
    updateExportState();
    renderInspector();
    refreshOverlays();
  }

  /* ---------------- 组详情 + 像素换算表 ---------------- */
  var CH_NAMES = ['R', 'G', 'B'];
  function buildConvBlock(conv, kind) {
    var box = el('div', 'px-conv ' + kind);
    var head = el('div', 'px-conv-head');
    var tagText = kind === 'before' ? '修前' : (kind === 'after' ? '修后' : '修后·无解');
    head.appendChild(el('span', 'px-tag ' + kind, tagText));
    var sw = el('span', 'px-sw');
    sw.style.background = 'rgb(' + conv.rgb8[0] + ',' + conv.rgb8[1] + ',' + conv.rgb8[2] + ')';
    sw.title = '夹取后 floor((值+8)/16) 的预览 8bit RGB = (' + conv.rgb8.join(',') + ')';
    head.appendChild(sw);
    head.appendChild(el('span', 'px-rgb8', '预览 ' + conv.rgb8.join(',')));
    box.appendChild(head);
    var ch = el('div', 'px-channels');
    for (var i = 0; i < 3; i++) {
      var cv = el('span', 'cv');
      cv.appendChild(el('span', 'cl', CH_NAMES[i]));
      var val = el('b', conv.bad[i] ? 'chv-bad' : '', String(conv.raw[i]));
      val.title = CH_NAMES[i] + ' 舍入前 raw = ' + conv.raw[i] +
        (conv.bad[i] ? '，超出 [0,4080]' : '，在 [0,4080] 内');
      cv.appendChild(val);
      ch.appendChild(cv);
    }
    box.appendChild(ch);
    return box;
  }

  function renderInspector() {
    if (!state.selected || !state.result) return;
    var m = state.model, sel = state.selected;
    var idx = sel.cy * m.cw + sel.cx;
    var g = state.result.groups[idx];
    var sol = g.solution;
    var lk = g.lock || { u: false, v: false };

    $('inspector-empty').hidden = true;
    $('inspector-body').hidden = false;
    $('insp-coord').textContent = '(' + sel.cx + ', ' + sel.cy + ')';

    // 徽标
    var badges = $('insp-badges');
    badges.innerHTML = '';
    badges.appendChild(el('span', 'tag', '覆盖 ' + g.pixels.length + ' 个图内像素（2×2 块）'));
    var rightEdge = (sel.cx === m.cw - 1) && (m.w % 2 === 1);
    var bottomEdge = (sel.cy === m.ch - 1) && (m.h % 2 === 1);
    if (rightEdge || bottomEdge) {
      badges.appendChild(el('span', 'tag edge', '奇数边' + (rightEdge && bottomEdge ? '（右+下）' : rightEdge ? '（右）' : '（下）') + '：只计图内像素'));
    }
    badges.appendChild(el('span', 'tag ' + (sol.status === 'ok' ? 'ok' : 'bad'),
      sol.status === 'ok' ? '求解有解' : '无解'));
    if (lk.u || lk.v) badges.appendChild(el('span', 'tag', '锁：' + (lk.u ? 'U' : '') + (lk.u && lk.v ? '+' : '') + (lk.v ? 'V' : '')));

    // 码对（容器 #pair-u/#pair-v 本身就是 .codes flex 行）
    function pairBox(container, axis, orig, to, locked) {
      container.innerHTML = '';
      if (to === orig) {
        container.appendChild(el('span', 'same', String(orig)));
        container.appendChild(el('span', null, locked ? '· 已锁原码' : '· 原码即最优'));
      } else {
        container.appendChild(el('span', 'from', String(orig)));
        container.appendChild(el('span', 'arrow', '→'));
        container.appendChild(el('span', 'to', String(to)));
        container.appendChild(el('span', null, 'Δ' + axis + '=' + (to - orig)));
      }
    }
    var toU = sol.status === 'ok' ? sol.U : g.u0;
    var toV = sol.status === 'ok' ? sol.V : g.v0;
    pairBox($('pair-u'), 'U', g.u0, toU, lk.u);
    pairBox($('pair-v'), 'V', g.v0, toV, lk.v);

    // 锁按钮
    var bu = $('lock-u-btn'), bv = $('lock-v-btn');
    bu.setAttribute('aria-pressed', lk.u ? 'true' : 'false');
    bv.setAttribute('aria-pressed', lk.v ? 'true' : 'false');
    bu.innerHTML = ''; bu.appendChild(document.createTextNode(lk.u ? '🔓 已锁 U = ' + g.u0 + '（点击解锁）' : '🔒 锁定 U（原码 ' + g.u0 + '）'));
    bv.innerHTML = ''; bv.appendChild(document.createTextNode(lk.v ? '🔓 已锁 V = ' + g.v0 + '（点击解锁）' : '🔒 锁定 V（原码 ' + g.v0 + '）'));

    // 状态
    var gs = $('group-status');
    gs.className = 'group-status ' + (sol.status === 'ok' ? 'ok' : 'bad');
    gs.innerHTML = '';
    if (sol.status === 'ok') {
      gs.appendChild(document.createTextNode('✓ 合法码对 (U,V)=(' + sol.U + ',' + sol.V + ')'));
      gs.appendChild(document.createTextNode('；距原码平方距离 d²=' + sol.d2));
      if (sol.d2 === 0) gs.appendChild(document.createTextNode('，原码本身已在合法域内。'));
      else gs.appendChild(document.createTextNode('（同距时按小 U、小 V 决胜）。'));
    } else {
      gs.textContent = '⛔ ' + sol.reason;
    }

    // 可行界
    var B = CL.groupBounds(g.ys);
    var bb = $('bounds-body');
    bb.innerHTML = '';
    function boundLine(label, value) {
      var d = el('div');
      d.appendChild(el('span', null, label + ' '));
      d.appendChild(el('b', null, value));
      bb.appendChild(d);
    }
    boundLine('a = U−128 ∈', '[' + B.aLo + ', ' + B.aHi + ']  （即 U ∈ [' + (B.aLo + 128) + ', ' + (B.aHi + 128) + ']）');
    boundLine('b = V−128 ∈', '[' + B.bLo + ', ' + B.bHi + ']  （即 V ∈ [' + (B.bLo + 128) + ', ' + (B.bHi + 128) + ']）');
    boundLine('t = a+2b ∈', '[' + B.tLo + ', ' + B.tHi + ']  （G 通道约束聚合）');
    if (sol.status === 'ok') boundLine('所选点', '(a,b)=(' + sol.a + ', ' + sol.b + ') → (U,V)=(' + sol.U + ',' + sol.V + ')');

    // 像素卡片：每组至多 4 个图内像素，每张卡给出修前/修后全套换算值
    var list = $('pixel-list');
    list.innerHTML = '';
    g.pixels.forEach(function (p) {
      var before = CL.pixelConvert(p, g.u0, g.v0);
      var after = sol.status === 'ok' ? CL.pixelConvert(p, sol.U, sol.V) : CL.pixelConvert(p, g.u0, g.v0);
      var card = el('div', 'px-card');
      var head = el('div', 'px-head');
      head.appendChild(el('span', 'px-coord', '(' + p.x + ',' + p.y + ')'));
      head.appendChild(el('span', 'px-y', 'Y = ' + p.Y));
      var flag = el('span', 'px-flag ' + (after.legal ? 'ok' : 'bad'),
        sol.status === 'unsolvable' ? '无解·原值展示' : (before.legal ? '原码即合法' : '已限幅'));
      head.appendChild(flag);
      card.appendChild(head);
      card.appendChild(buildConvBlock(before, 'before'));
      card.appendChild(buildConvBlock(after, sol.status === 'ok' ? 'after' : 'after-fail'));
      list.appendChild(card);
    });
  }

  function selectGroup(cx, cy, opts) {
    if (!state.model) return;
    var m = state.model;
    cx = Math.max(0, Math.min(m.cw - 1, cx | 0));
    cy = Math.max(0, Math.min(m.ch - 1, cy | 0));
    state.selected = { cx: cx, cy: cy };
    $('jump-x').value = cx; $('jump-y').value = cy;
    renderInspector();
    refreshOverlays();
    markSelectedChip();
    if (opts && opts.scrollNarrow && window.innerWidth <= 1180) {
      $('inspector').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  /* ---------------- 锁切换（只重算当前组，即时响应） ---------------- */
  function toggleLock(axis) {
    if (!state.model || !state.selected || !state.result) return;
    var m = state.model, sel = state.selected;
    var key = CL.groupKey(sel.cx, sel.cy);
    var lk = state.lock.get(key) || { u: false, v: false };
    lk[axis] = !lk[axis];
    state.lock.set(key, lk);

    var idx = sel.cy * m.cw + sel.cx;
    var g = state.result.groups[idx];
    g.lock = lk;
    g.solution = CL.solveGroup(g, lk);
    state.result.uOut[idx] = g.solution.status === 'ok' ? g.solution.U : g.u0;
    state.result.vOut[idx] = g.solution.status === 'ok' ? g.solution.V : g.v0;

    recomputeAggregates();
    afterView.setImage(CL.renderRGBA(m, state.result.uOut, state.result.vOut));
    renderStats();
    renderUnsolved();
    renderChips();
    updateExportState();
    renderInspector();
    refreshOverlays();

    var label = axis === 'u' ? 'U' : 'V';
    var msg = '组 (' + sel.cx + ',' + sel.cy + ') 的 ' + label + ' 已' + (lk[axis] ? '锁定为原码' : '解锁并重新选码');
    if (g.solution.status === 'unsolvable') msg += '；⚠ 该组当前无解，导出已禁止';
    toast(msg);
  }
  $('lock-u-btn').addEventListener('click', function () { toggleLock('u'); });
  $('lock-v-btn').addEventListener('click', function () { toggleLock('v'); });

  $('btn-reset-locks').addEventListener('click', function () {
    if (!state.model) { toast('请先载入文件'); return; }
    state.lock = new Map(state.fileLocks);
    state.result = CL.solveAll(state.model, state.lock);
    afterView.setImage(CL.renderRGBA(state.model, state.result.uOut, state.result.vOut));
    renderAll();
    toast('锁状态已恢复为导入 JSON 的 locks（' + state.fileLocks.size + ' 项）并重新求解');
  });

  /* ---------------- 导航 ---------------- */
  $('btn-jump').addEventListener('click', function () {
    if (!state.model) { toast('请先载入文件'); return; }
    var x = parseInt($('jump-x').value, 10), y = parseInt($('jump-y').value, 10);
    if (!Number.isInteger(x) || !Number.isInteger(y)) { toast('请输入整数色度格坐标'); return; }
    if (x < 0 || y < 0 || x >= state.model.cw || y >= state.model.ch) {
      toast('坐标超出范围：X∈[0,' + (state.model.cw - 1) + ']，Y∈[0,' + (state.model.ch - 1) + ']');
      return;
    }
    selectGroup(x, y, { scrollNarrow: false });
  });
  ['jump-x', 'jump-y'].forEach(function (id) {
    $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') $('btn-jump').click(); });
  });
  function stepGroup(delta) {
    if (!state.model) { toast('请先载入文件'); return; }
    var m = state.model, n = m.cw * m.ch;
    var cur = state.selected ? state.selected.cy * m.cw + state.selected.cx : -1;
    var next = (cur + delta + n) % n;
    selectGroup(next % m.cw, Math.floor(next / m.cw), { scrollNarrow: false });
  }
  $('btn-prev').addEventListener('click', function () { stepGroup(-1); });
  $('btn-next').addEventListener('click', function () { stepGroup(1); });

  $('chk-grid').addEventListener('change', function (e) {
    state.gridVisible = e.target.checked;
    refreshOverlays();
  });

  /* ---------------- 导入 / 拖放 / 样例 / 演示 / 导出 ---------------- */
  $('file-input').addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    if (f) handleFile(f);
    e.target.value = '';
  });
  $('btn-sample').addEventListener('click', function () {
    loadObject(embeddedSample, '内置样例（samples/chroma-legal.json 副本）');
  });
  $('btn-demo').addEventListener('click', function () {
    loadObject(CL.buildDemoDocument(), '越界演示（10×6 亮暗紧邻）');
  });
  $('btn-export').addEventListener('click', function () {
    if (!state.model || !state.result) return;
    if (state.result.unsolved.length) {
      toast('存在 ' + state.result.unsolved.length + ' 个无解组，请先处理后再导出');
      return;
    }
    var json = CL.buildExportJSON(state.model, state.result, state.lock);
    downloadBlob(new Blob([json], { type: 'application/json;charset=utf-8' }), 'chroma-legalized.json');
    toast('已下载 chroma-legalized.json：' + state.result.total + ' 组，调整 ' + state.result.changed + ' 组，锁 ' + state.lock.size + ' 项');
  });

  $('btn-copy-json').addEventListener('click', function () {
    if (!state.model || !state.result) return;
    if (state.result.unsolved.length) {
      toast('存在 ' + state.result.unsolved.length + ' 个无解组，请先处理后再导出');
      return;
    }
    var json = CL.buildExportJSON(state.model, state.result, state.lock);
    function fallbackCopy() {
      var ta = document.createElement('textarea');
      ta.value = json;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
      return ok;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(json).then(function () {
        toast('结果 JSON 已复制（' + state.result.total + ' 组），可粘贴保存为 chroma-legalized.json');
      }).catch(function () {
        toast(fallbackCopy() ? '结果 JSON 已复制，可粘贴保存为 chroma-legalized.json' : '复制失败，请使用“下载合法化 JSON”');
      });
    } else {
      toast(fallbackCopy() ? '结果 JSON 已复制，可粘贴保存为 chroma-legalized.json' : '当前环境不支持复制，请使用“下载合法化 JSON”');
    }
  });

  function handleFile(file) {
    if (!/\.json$/i.test(file.name) && file.type && file.type !== 'application/json') {
      // 仍允许尝试解析，但提示
    }
    file.text().then(function (text) {
      var obj;
      try { obj = JSON.parse(text); }
      catch (e) { showErrors(['JSON 解析失败：' + e.message]); return; }
      loadObject(obj, file.name);
    }).catch(function (e) { showErrors(['读取文件失败：' + (e.message || e)]); });
  }

  // 整窗拖放
  var dragDepth = 0;
  var dropOverlay = $('drop-overlay');
  window.addEventListener('dragenter', function (e) {
    if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0) {
      e.preventDefault(); dragDepth++; dropOverlay.classList.add('show');
    }
  });
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('dragleave', function (e) {
    if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0) {
      dragDepth--;
      if (dragDepth <= 0) { dragDepth = 0; dropOverlay.classList.remove('show'); }
    }
  });
  window.addEventListener('drop', function (e) {
    e.preventDefault();
    dragDepth = 0; dropOverlay.classList.remove('show');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  /* ---------------- 启动：优先从仓库相对路径读真实样例，失败用内置副本 ---------------- */
  (function boot() {
    if (location.protocol === 'file:') {
      loadObject(embeddedSample, '内置样例（与 samples/chroma-legal.json 一致；可用“导入 JSON”打开仓库文件）');
      return;
    }
    fetch('samples/chroma-legal.json', { cache: 'no-cache' })
      .then(function (resp) {
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.json();
      })
      .then(function (obj) { loadObject(obj, 'samples/chroma-legal.json'); })
      .catch(function () { loadObject(embeddedSample, '内置样例（与 samples/chroma-legal.json 一致）'); });
  })();
})();
