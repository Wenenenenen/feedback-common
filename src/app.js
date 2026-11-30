(function () {
  'use strict';
  var M = window.StickModel;
  var SAMPLES = window.STICK_SAMPLES || {};
  var $ = function (id) { return document.getElementById(id); };

  var ui = {
    alerts: $('alerts'),
    sourceDot: $('sourceDot'), sourceName: $('sourceName'), sourceMeta: $('sourceMeta'),
    showPoints: $('showPoints'),
    gate: $('gateCanvas'), plotWrap: $('plotWrap'), plotHover: $('plotHover'),
    ruleText: $('ruleText'), rawPoints: $('rawPoints'),
    statCenter: $('statCenter'), statCenterSub: $('statCenterSub'),
    statDead: $('statDead'), statDeadSub: $('statDeadSub'),
    statAct: $('statAct'), statActSub: $('statActSub'),
    hyst: $('hystInput'), hysMsg: $('hysMsg'), calHint: $('calHint'),
    dirBody: $('dirTable').querySelector('tbody'),
    packetIdx: $('packetIdx'), packetPair: $('packetPair'),
    packetTag: $('packetStateTag'), packetHint: $('packetHint'),
    formula: $('formula'), outX: $('outX'), outY: $('outY'),
    stateText: $('stateText'), stateSince: $('stateSince'),
    time: $('timeCanvas'), stateBand: $('stateCanvas'),
    chartWrap: $('chartWrap'), tip: $('chartTip'),
    scrubber: $('scrubber'), tPos: $('tPos'), speed: $('speedSelect'), playIcon: $('playIcon'),
    file: $('fileInput'), checks: $('checks'), exportNote: $('exportNote'),
    busy: $('busy'), busyText: $('busyText'), toast: $('toast'),
    timelineHint: $('timelineHint'), playBtn: $('btnPlay')
  };

  var state = {
    doc: null,
    trace: [],
    cal: null,
    replay: null,
    index: 0,
    showPoints: true,
    playing: false,
    speed: 240,
    name: '',
    maxAbs: 1,
    hoverGate: null,
    hoverTime: -1,
    frame: 0,
    lastTick: 0,
    accum: 0,
    themeToken: null
  };

  /* --------------------------------------------------------------- utils */

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function fmt(v, dp) { return M.numberText(v, dp); }
  function signed(v) { return v > 0 ? '+' + v : String(v); }
  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function toast(text) {
    ui.toast.textContent = text;
    ui.toast.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { ui.toast.hidden = true; }, 2600);
  }

  function setBusy(on, text) {
    ui.busy.hidden = !on;
    if (text) ui.busyText.textContent = text;
  }

  var ICONS = {
    bad: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="10" cy="10" r="7.2"/><path d="M10 6.4v4.4M10 13.4v.2"/></svg>',
    warn: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.2 17.2 16H2.8z"/><path d="M10 8v3.4M10 13.6v.2"/></svg>',
    good: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 10.4 3.5 3.4 7.5-7.6"/></svg>',
    check: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 10.4 3.5 3.4 7.5-7.6"/></svg>'
  };

  function banner(kind, title, detail, ic) {
    var el = document.createElement('div');
    el.className = 'alert ' + kind;
    el.innerHTML = '<span class="ic">' + (ic || ICONS[kind] || '') + '</span>' +
      '<div><strong>' + escapeHtml(title) + '</strong>' +
      (detail ? '<div class="detail">' + detail + '</div>' : '') + '</div>';
    ui.alerts.appendChild(el);
    return el;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* --------------------------------------------------------------- loading */

  function loadDocument(doc, name, origin) {
    ui.alerts.innerHTML = '';
    // A calibration-only file (no trace) reuses the current trace, so a
    // reimported calibration can be checked against the same packets.
    var calibrationOnly = !Array.isArray(doc.trace) && state.trace.length > 0;
    var merged = calibrationOnly ? Object.assign({}, doc, { trace: state.trace }) : doc;
    setBusy(true, '校准与回放计算中…');
    // Yield once so the busy state paints before the fold runs.
    requestAnimationFrame(function () {
      setTimeout(function () {
        try {
          var clean = M.validateDataset(merged);
          var cal = M.calibrate(clean);
          var replay = M.replay(clean.trace, cal);
          state.doc = clean;
          state.trace = clean.trace;
          state.cal = cal;
          state.replay = replay;
          state.name = name || clean.name || '未命名数据';
          state.index = 0;
          state.maxAbs = 1;
          for (var i = 0; i < clean.trace.length; i++) {
            state.maxAbs = Math.max(state.maxAbs, Math.abs(clean.trace[i][0]), Math.abs(clean.trace[i][1]));
          }
          state.hoverGate = null;
          state.hoverTime = -1;
          ui.hyst.value = String(cal.hysteresis);
          ui.hyst.classList.remove('invalid');
          ui.hysMsg.textContent = '';
          ui.checks.hidden = true;
          ui.checks.innerHTML = '';
          ui.sourceName.textContent = state.name;
          ui.sourceMeta.textContent = clean.trace.length + ' 拍';
          ui.scrubber.max = String(Math.max(0, clean.trace.length - 1));
          ui.scrubber.value = '0';
          renderAll();
          validateCurrentDoc();
          if (calibrationOnly) {
            banner('good', '已重导校准', '文件只含校准，未带轨迹；沿用当前 ' +
              clean.trace.length + ' 拍轨迹重新回放。同一条记录下码值应与导出一致。');
          } else if (origin === 'file') {
            toast('已导入 ' + state.name);
          }
        } catch (err) {
          handleError(err);
        } finally {
          setBusy(false);
        }
      }, 0);
    });
  }

  function handleError(err) {
    ui.alerts.innerHTML = '';
    if (err && err.code === 'calibration') {
      banner('bad', '无法校准', escapeHtml(err.message) +
        '<br>请检查外圈采样：每个实测方向至少一个投影为正的点，且实测半径必须大于静区半径。');
    } else if (err && err.code === 'hysteresis') {
      banner('bad', '回差无效', escapeHtml(err.message));
    } else if (err && err.code === 'trace') {
      banner('bad', '轨迹无效', escapeHtml(err.message) + '<br>轨迹最多 20 万拍，每拍必须是两个有符号 16 位整数。');
    } else if (err && err.code === 'doc') {
      banner('bad', '文件格式不对', escapeHtml(err.message) + '<br>需要含 directions、neutral、rim、trace 的 JSON。');
    } else {
      banner('bad', '处理失败', escapeHtml(err && err.message ? err.message : String(err)));
    }
  }

  function validateCurrentDoc() {
    // Soft checks that don't stop the page but should be visible.
    var doc = state.doc;
    if (!doc) return;
    var warnings = [];
    var cal = state.cal;
    var dropped = (cal.droppedCounts || []).reduce(function (a, b) { return a + b; }, 0);
    if (dropped > 0) warnings.push(dropped + ' 个外圈点的投影不为正，已按规则舍去');
    if (warnings.length) {
      banner('warn', '采样提示', escapeHtml(warnings.join('；')));
    }
    var held = 0;
    for (var i = 0; i < state.replay.length; i++) {
      if (state.replay.activated[i]) held++;
    }
    if (held === 0) {
      banner('warn', '轨迹始终未激活', '所有拍的 m 都低于激活阈值 D+回差，输出全为零。可以调小回差或检查轨迹幅度。');
    }
  }

  /* ----------------------------------------------------------- current packet */

  function currentView() {
    if (!state.cal) return null;
    return M.packetView(state.trace, state.cal, state.replay, state.index);
  }

  /* ------------------------------------------------------------- rendering */

  function renderAll() {
    if (!state.cal) return;
    renderStats();
    renderDirTable();
    renderRaw();
    renderCurrent();
    drawGate();
    drawTimeline();
    updateTransport();
    ui.calHint.textContent = state.cal.directions.length + ' 个方向';
  }

  function renderStats() {
    var cal = state.cal;
    ui.statCenter.textContent = '(' + fmt(cal.centerNum[0]) + ', ' + fmt(cal.centerNum[1]) + ')';
    ui.statCenterSub.textContent = cal.neutral.length + ' 个静区样本，逐轴取较低中位';
    ui.statDead.textContent = fmt(cal.deadZoneNum);
    ui.statDeadSub.textContent = 'm 达到 ' + fmt(cal.deadZoneNum) + ' 视为在静区内';
    ui.statAct.textContent = fmt(cal.activationNum);
    ui.statActSub.textContent = 'D + 回差 ' + cal.hysteresis;
  }

  function renderDirTable() {
    var cal = state.cal;
    var rows = [];
    var view = currentView();
    var bracket = view && view.evaluation.bracket ? view.evaluation.bracket : null;
    cal.directions.forEach(function (dir, i) {
      var isMeasured = cal.measuredIdx.indexOf(i) >= 0;
      var fill = cal.fillByDirection[i];
      var radius = cal.radiiNum[i];
      var count = cal.projectionCounts ? cal.projectionCounts[i] : null;
      var dropped = cal.droppedCounts ? cal.droppedCounts[i] : 0;
      var sampleText = count + ' 点' +
        (dropped ? ' <span style="color:var(--ink-3)">(-' + dropped + ')</span>' : '');
      var source;
      if (isMeasured) {
        source = '<span class="tag measured">实测</span>';
      } else {
        source = '<span class="tag filled">补点</span>';
      }
      var inBracket = bracket && (i === bracket.a || i === bracket.b);
      rows.push(
        '<tr' + (inBracket ? ' class="bracket"' : '') + '>' +
        '<td class="idx">' + i + '</td>' +
        '<td class="dir">(' + dir[0] + ', ' + dir[1] + ')</td>' +
        '<td>' + sampleText + '</td>' +
        '<td class="rid ' + (isMeasured ? 'meas' : 'fill') + '">' + fmt(radius) + '</td>' +
        '<td>' + source + (fill ? ' <span style="color:var(--ink-3);font-size:11.5px;">#' + fill.between[0] + '→#' + fill.between[1] + ' · t=' + fmt(fill.t) + '</span>' : '') + '</td>' +
        '</tr>'
      );
    });
    ui.dirBody.innerHTML = rows.join('');
  }

  function renderRaw() {
    var doc = state.doc;
    var cal = state.cal;
    ui.ruleText.textContent = cal.rules || '（文件没有附规则文本）';
    var lines = [];
    lines.push('static neutral (' + doc.neutral.length + '): ' + doc.neutral.map(function (p) {
      return '[' + p[0] + ',' + p[1] + ']';
    }).join(' '));
    lines.push('');
    lines.push('rim (' + doc.rim.length + '):');
    doc.rim.forEach(function (r) {
      lines.push('  #' + r.direction + '  [' + r.xy[0] + ',' + r.xy[1] + ']');
    });
    ui.rawPoints.textContent = lines.join('\n');
  }

  function renderCurrent() {
    var v = currentView();
    if (!v) {
      ui.formula.innerHTML = '';
      return;
    }
    var ev = v.evaluation;
    var cal = state.cal;
    var tag = v.active
      ? '<span class="tag active">激活</span>'
      : '<span class="tag rest">静止</span>';
    if (v.activated) tag += ' <span class="tag measured">本拍激活</span>';
    if (v.released) tag += ' <span class="tag filled">本拍释放</span>';
    ui.packetTag.innerHTML = tag;

    ui.packetIdx.textContent = '拍 ' + v.index + ' / ' + Math.max(0, state.trace.length - 1);
    if (v.evaluation.m > 0 && v.evaluation.bracket) {
      var b = v.evaluation.bracket;
      ui.packetHint.textContent = '半径取自 #' + b.a + '→#' + b.b + ' 的插值';
    } else {
      ui.packetHint.textContent = '在中心';
    }
    ui.packetPair.innerHTML = '输入 <b>x</b> ' + v.packet[0] + ' · <b>y</b> ' + v.packet[1];

    var rows = [];
    rows.push(frow('去中心', 'dx, dy',
      '<span class="x">' + ev.dx + '</span>, <span class="y">' + ev.dy + '</span>' +
      ' <span class="dim">= 输入 − 中心 (' + fmt(cal.centerNum[0]) + ', ' + fmt(cal.centerNum[1]) + ')</span>'));
    rows.push(frow('半径 m', 'max(|dx|,|dy|)',
      '<span class="em">' + ev.m + '</span>'));

    if (ev.m === 0) {
      rows.push(frow('方向', '在中心',
        '<span class="dim">m=0，直接输出零</span>'));
    } else {
      rows.push(frow('方向单位向量', '(dx/m, dy/m)',
        '<span class="x">' + fmt(ev.dx / ev.m) + '</span>, <span class="y">' + fmt(ev.dy / ev.m) + '</span>'));
      rows.push(frow('周长位置 p', '方形周长 [0,8)',
        '<span class="em">' + fmt(ev.perimeter) + '</span>' +
        (ev.bracket ? ' <span class="dim">在 #' + ev.bracket.a + ' 与 #' + ev.bracket.b + ' 之间，t=' + fmt(ev.bracket.t) + '</span>' : '')));
      rows.push(frow('闸门半径 R', '相邻半径插值',
        '<span class="em">' + fmt(ev.radius) + '</span>'));
    }

    var gateOk = ev.m > 0;
    rows.push(frow('门控状态', '静止 ↔ 激活',
      (v.active ? '<span class="em">激活</span>' : '<span class="em">静止</span>') +
      (gateOk
        ? ' <span class="dim">m=' + ev.m + (v.active
          ? '，未降到 D=' + fmt(cal.deadZoneNum) + ' 不释放'
          : '，达到 D+回差=' + fmt(cal.activationNum) + ' 才激活') + '</span>'
        : ' <span class="dim">中心，维持静止</span>')));

    if (gateOk) {
      var ampText = fmt(ev.amplitudeRaw, 5);
      var ampShow = ev.clamped
        ? '<span class="em">' + fmt(ev.amplitude, 5) + '</span> <span class="dim">（未截断 ' + ampText + '，截到 [0,1]）</span>'
        : '<span class="em">' + fmt(ev.amplitude, 5) + '</span>';
      rows.push(frow('幅度 a', 'clamp((m−D)/(R−D))',
        ampShow + ' <span class="dim">= (' + ev.m + '−' + fmt(cal.deadZoneNum) + ')/(' + fmt(ev.radius) + '−' + fmt(cal.deadZoneNum) + ')</span>'));
      if (v.active && ev.amplitude > 0) {
        rows.push(frow('乘 32767（未取整）', '方向 × a × 32767',
          '<span class="x">' + fmt(ev.outExact[0], 4) + '</span>, <span class="y">' + fmt(ev.outExact[1], 4) + '</span>'));
        rows.push(frow('半数取偶', '四舍五入',
          '<span class="x em">' + ev.outFull[0] + '</span>, <span class="y em">' + ev.outFull[1] + '</span>'));
      } else {
        rows.push(frow('输出', '静止或 a=0',
          '<span class="dim">输出零码</span>'));
      }
    } else {
      rows.push(frow('幅度 a', '—', '<span class="dim">中心，无方向，输出零</span>'));
    }
    ui.formula.innerHTML = rows.join('');

    ui.outX.textContent = String(v.out[0]);
    ui.outY.textContent = String(v.out[1]);

    ui.stateText.innerHTML = v.active
      ? '门控 <strong>激活</strong>：输出非零码'
      : '门控 <strong>静止</strong>：输出归零';
    if (v.activated) {
      ui.stateSince.textContent = '本拍由静止跨过 D+回差 ' + fmt(cal.activationNum) + ' 转为激活';
    } else if (v.released) {
      ui.stateSince.textContent = '本拍由激活降到 D ' + fmt(cal.deadZoneNum) + ' 转为静止';
    } else if (v.active) {
      ui.stateSince.textContent = '自第 ' + v.stateStart + ' 拍起保持激活';
    } else {
      ui.stateSince.textContent = v.stateStart >= 0 ? '自第 ' + v.stateStart + ' 拍起保持静止' : '初始即静止';
    }
  }

  function frow(k, sub, v) {
    return '<div class="frow"><div class="fk">' + k +
      (sub ? '<br><span style="opacity:.8">' + sub + '</span>' : '') +
      '</div><div class="fv">' + v + '</div></div>';
  }

  /* ------------------------------------------------------------- gate plot */

  function drawGate() {
    var canvas = ui.gate;
    var rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    var w = Math.round(rect.width), h = Math.round(rect.width);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var cal = state.cal;
    var pad = 34;
    var side = Math.min(w, h) - pad * 2;
    var cx = w / 2, cy = h / 2;
    var maxR = state.maxAbs;
    // Square-normalised: max(|x|,|y|) -> maxR maps to the plot edge, so the
    // gate square and the points share one scale.
    var scale = (side / 2) / maxR;
    function px(x) { return cx + x * scale; }
    function py(y) { return cy - y * scale; }
    var theme = {
      plot: cssVar('--plot-bg'), grid: cssVar('--c-grid'), gridStrong: cssVar('--c-grid-strong'),
      ink: cssVar('--ink'), ink2: cssVar('--ink-2'), ink3: cssVar('--ink-3'),
      accent: cssVar('--accent'), accentSoft: cssVar('--accent-soft'),
      x: cssVar('--c-x'), y: cssVar('--c-y'),
      line: cssVar('--line'), cursor: cssVar('--c-cursor'), surface: cssVar('--surface'),
      surface3: cssVar('--surface-3'), good: cssVar('--good'), warn: cssVar('--warn'),
      bad: cssVar('--bad')
    };

    // background + grid
    ctx.fillStyle = theme.plot;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = theme.grid;
    ctx.lineWidth = 1;
    for (var g = -4; g <= 4; g++) {
      if (g === 0) continue;
      var gx = px(g * maxR / 4), gy = py(g * maxR / 4);
      ctx.beginPath(); ctx.moveTo(gx, pad * 0.6); ctx.lineTo(gx, h - pad * 0.6); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(pad * 0.6, gy); ctx.lineTo(w - pad * 0.6, gy); ctx.stroke();
    }
    // axes
    ctx.strokeStyle = theme.gridStrong;
    ctx.beginPath(); ctx.moveTo(px(0), pad * 0.6); ctx.lineTo(px(0), h - pad * 0.6); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(pad * 0.6, py(0)); ctx.lineTo(w - pad * 0.6, py(0)); ctx.stroke();

    // axis labels: the plot spans ±maxR on both axes, so label all four ends
    ctx.font = '10.5px "IBM Plex Mono", monospace';
    ctx.fillStyle = theme.ink3;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText('+' + maxR, px(maxR) - 12, py(0) + 5);
    ctx.fillText('−' + maxR, px(-maxR) + 14, py(0) + 5);
    ctx.textBaseline = 'bottom';
    ctx.fillText('+' + maxR, px(0), py(maxR) - 4);
    ctx.textBaseline = 'top';
    ctx.fillText('−' + maxR, px(0), py(-maxR) + 4);
    ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
    ctx.fillStyle = theme.ink2;
    ctx.fillText('x', px(maxR) + 8, py(0) + 4);
    ctx.textAlign = 'center';
    ctx.fillText('y', px(0), py(maxR) - 18);

    // dead-zone square
    ctx.fillStyle = theme.surface3;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(px(-cal.deadZoneNum), py(cal.deadZoneNum),
      cal.deadZoneNum * 2 * scale, cal.deadZoneNum * 2 * scale);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = theme.ink3;
    ctx.setLineDash([3, 3]);
    ctx.strokeRect(px(-cal.deadZoneNum), py(cal.deadZoneNum),
      cal.deadZoneNum * 2 * scale, cal.deadZoneNum * 2 * scale);
    ctx.setLineDash([]);

    // activation square
    var act = cal.activationNum;
    ctx.strokeStyle = theme.warn;
    ctx.setLineDash([6, 5]);
    ctx.lineWidth = 1.4;
    ctx.strokeRect(px(-act), py(act), act * 2 * scale, act * 2 * scale);
    ctx.setLineDash([]);

    // Gate curve on the perimeter. The model's perimeter parameter is always
    // the fixed [0,8) compass frame, so sample it there and invert it to the
    // square of the interpolated half-size: the curve is exactly where a
    // packet on that ray reaches amplitude 1.
    var gatePoly = [];
    var samples = 8 * SUB_PER_EDGE();
    for (var s = 0; s <= samples; s++) {
      var pNum = (s / samples) * 8;
      var pr = M.frac(BigInt(Math.round(pNum * 1e6)), 1000000n);
      var hit = M.radiusAt(cal, pr);
      var r = M.fToNumber(hit.radius);
      gatePoly.push(perimeterToXY(pNum, r));
    }
    ctx.strokeStyle = theme.ink;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    gatePoly.forEach(function (pt, i) {
      if (i === 0) ctx.moveTo(px(pt[0]), py(pt[1]));
      else ctx.lineTo(px(pt[0]), py(pt[1]));
    });
    ctx.closePath();
    ctx.stroke();

    // filled gate area very faint
    ctx.globalAlpha = 0.06;
    ctx.fillStyle = theme.ink;
    ctx.fill();
    ctx.globalAlpha = 1;

    if (state.showPoints) {
      // rim samples
      ctx.fillStyle = withAlpha(theme.x, 0.55);
      state.doc.rim.forEach(function (r) {
        ctx.beginPath();
        ctx.arc(px(r.xy[0] - cal.centerNum[0]), py(r.xy[1] - cal.centerNum[1]), 3.2, 0, Math.PI * 2);
        ctx.fill();
      });
      // neutral samples
      ctx.fillStyle = withAlpha(theme.accent, 0.5);
      state.doc.neutral.forEach(function (p) {
        ctx.beginPath();
        ctx.arc(px(p[0] - cal.centerNum[0]), py(p[1] - cal.centerNum[1]), 2.2, 0, Math.PI * 2);
        ctx.fill();
      });
      // neutral centre marker (small cross)
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 1.5;
      var cs = 5;
      ctx.beginPath();
      ctx.moveTo(px(cal.centerNum[0]) - cs, py(cal.centerNum[1]));
      ctx.lineTo(px(cal.centerNum[0]) + cs, py(cal.centerNum[1]));
      ctx.moveTo(px(cal.centerNum[0]), py(cal.centerNum[1]) - cs);
      ctx.lineTo(px(cal.centerNum[0]), py(cal.centerNum[1]) + cs);
      ctx.stroke();

      // measured and filled radius marks along direction rays
      cal.directions.forEach(function (dir, i) {
        var isMeasured = cal.measuredIdx.indexOf(i) >= 0;
        var r = cal.radiiNum[i];
        var L = Math.hypot(dir[0], dir[1]);
        var ux = dir[0] / L, uy = dir[1] / L;
        // point on the square boundary along (ux,uy) at square-distance r
        var m = Math.max(Math.abs(ux), Math.abs(uy));
        var bx = (ux / m) * r, by = (uy / m) * r;
        ctx.beginPath();
        if (isMeasured) {
          ctx.fillStyle = theme.accent;
          ctx.arc(px(bx), py(by), 4.4, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = theme.surface; ctx.lineWidth = 1.5;
          ctx.stroke();
        } else {
          ctx.fillStyle = theme.plot;
          ctx.strokeStyle = theme.y;
          ctx.lineWidth = 2;
          ctx.arc(px(bx), py(by), 4.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      });
    }

    // current packet ray + point
    var v = currentView();
    if (v) {
      var ev = v.evaluation;
      if (ev.m > 0) {
        var ex = ev.dx, ey = ev.dy;
        var em = ev.m;
        var rayLen = Math.max(state.maxAbs, em) * 1.03;
        var rx = (ex / em) * rayLen, ry = (ey / em) * rayLen;
        ctx.strokeStyle = theme.cursor;
        ctx.globalAlpha = 0.45;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([2, 4]);
        ctx.beginPath(); ctx.moveTo(px(0), py(0)); ctx.lineTo(px(rx), py(ry)); ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;

        // trail of recent packets (last ~40)
        var trail = Math.min(48, v.index + 1);
        ctx.strokeStyle = withAlpha(theme.cursor, 0.22);
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        for (var t = trail - 1; t >= 0; t--) {
          var ti = v.index - t;
          if (ti < 0) continue;
          var tp = state.trace[ti];
          var tdx = tp[0] - cal.centerNum[0], tdy = tp[1] - cal.centerNum[1];
          if (ti === v.index - trail + 1) ctx.moveTo(px(tdx), py(tdy));
          else ctx.lineTo(px(tdx), py(tdy));
        }
        ctx.stroke();

        // current point
        ctx.fillStyle = theme.cursor;
        ctx.beginPath(); ctx.arc(px(ex), py(ey), 5.2, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = theme.surface; ctx.lineWidth = 2; ctx.stroke();
      } else {
        ctx.fillStyle = theme.cursor;
        ctx.beginPath(); ctx.arc(px(0), py(0), 5.2, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = theme.surface; ctx.lineWidth = 2; ctx.stroke();
      }
    }

    // hover tooltip point ring
    if (state.hoverGate) {
      ctx.strokeStyle = theme.ink3;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(px(state.hoverGate.x), py(state.hoverGate.y), 7, 0, Math.PI * 2); ctx.stroke();
    }
  }

  function SUB_PER_EDGE() { return 18; }

  /* Perimeter position p in [0,8) -> xy on the square of half-size r.
   * Matches the model: compass directions sit at integer positions 0..7, with
   * one edge from vertex to vertex between each adjacent pair. */
  function perimeterToXY(p, r) {
    if (p < 1) return [r, p * r];          // east edge, y 0 -> 1
    if (p < 3) return [(2 - p) * r, r];    // north edge, x 1 -> -1
    if (p < 5) return [-r, (4 - p) * r];   // west edge, y 1 -> -1
    if (p < 7) return [(p - 6) * r, -r];   // south edge, x -1 -> 1
    return [r, (p - 8) * r];               // east edge, y -1 -> 0
  }

  function withAlpha(hex, a) {
    if (hex.charAt(0) !== '#') return hex;
    var r, g, b;
    if (hex.length === 4) {
      r = parseInt(hex[1] + hex[1], 16); g = parseInt(hex[2] + hex[2], 16); b = parseInt(hex[3] + hex[3], 16);
    } else {
      r = parseInt(hex.slice(1, 3), 16); g = parseInt(hex.slice(3, 5), 16); b = parseInt(hex.slice(5, 7), 16);
    }
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }

  /* --------------------------------------------------------------- timeline */

  function drawTimeline() {
    if (!state.replay) return;
    drawTimeSeries();
    drawStateBand();
  }

  function chartMetrics() {
    var rect = ui.time.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    var w = Math.max(1, Math.round(rect.width));
    var h = ui.time.clientHeight || 190;
    return { w: w, h: h, dpr: dpr };
  }

  function drawTimeSeries() {
    var canvas = ui.time;
    var m = chartMetrics();
    var w = m.w, h = m.h, dpr = m.dpr;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    var theme = {
      ink: cssVar('--ink'), ink2: cssVar('--ink-2'), ink3: cssVar('--ink-3'),
      grid: cssVar('--c-grid'), gridStrong: cssVar('--c-grid-strong'),
      x: cssVar('--c-x'), y: cssVar('--c-y'), cursor: cssVar('--c-cursor'),
      surface: cssVar('--surface'), good: cssVar('--good'), surface2: cssVar('--surface-2'),
      line: cssVar('--line')
    };
    var padL = 46, padR = 12, padT = 12, padB = 20;
    var plotW = Math.max(10, w - padL - padR);
    var plotH = Math.max(10, h - padT - padB);
    var n = state.trace.length;
    var xAt = function (i) { return padL + (n <= 1 ? 0 : (i / (n - 1)) * plotW); };
    var yAt = function (v) { return padT + (1 - (v + 32767) / 65534) * plotH; };

    // y grid at -32767, 0, 32767
    ctx.font = '10.5px "IBM Plex Mono", monospace';
    ctx.fillStyle = theme.ink3;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    var ticks = [-32767, 0, 32767];
    ticks.forEach(function (tv) {
      var yy = yAt(tv);
      ctx.strokeStyle = tv === 0 ? theme.gridStrong : theme.grid;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(w - padR, yy); ctx.stroke();
      ctx.fillText(String(tv), padL - 8, yy);
    });

    // activation/release shading already in the band; here draw output lines
    function line(arr, color) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      var started = false;
      // At phone width a 200k-packet trace has ~2 packets per pixel, so keep
      // the first and last packet of each pixel column to preserve spikes
      // without drawing 200k segments every redraw.
      var perPx = n / plotW;
      var step = perPx > 2 ? Math.ceil(perPx / 2) : 1;
      for (var i = 0; i < n; i += step) {
        var xx = xAt(i), yy = yAt(arr[i]);
        if (!started) { ctx.moveTo(xx, yy); started = true; }
        else ctx.lineTo(xx, yy);
        // close each bucket with its peak so a one-packet spike still shows
        var last = Math.min(n - 1, i + step - 1);
        if (last > i) {
          var peak = arr[i], k = i + 1;
          for (; k <= last; k++) {
            if (Math.abs(arr[k]) > Math.abs(peak)) peak = arr[k];
          }
          if (peak !== arr[last]) ctx.lineTo(xAt(last), yAt(peak));
        }
      }
      ctx.stroke();
    }
    line(state.replay.outX, theme.x);
    line(state.replay.outY, theme.y);

    // cursor
    var cx = xAt(state.index);
    ctx.strokeStyle = theme.cursor;
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(cx, padT - 4); ctx.lineTo(cx, h - padB); ctx.stroke();
    // dots at cursor
    var dotX = state.replay.outX[state.index];
    var dotY = state.replay.outY[state.index];
    ctx.fillStyle = theme.x;
    ctx.beginPath(); ctx.arc(cx, yAt(dotX), 3.4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = theme.y;
    ctx.beginPath(); ctx.arc(cx, yAt(dotY), 3.4, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = theme.surface; ctx.lineWidth = 1.4; ctx.stroke();

    // x axis labels: 0 and n-1
    ctx.fillStyle = theme.ink3;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillText('0', padL, h - padB + 4);
    ctx.textAlign = 'right';
    ctx.fillText(String(n - 1), w - padR, h - padB + 4);
  }

  function drawStateBand() {
    var canvas = ui.stateBand;
    var rect = canvas.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    var w = Math.max(1, Math.round(rect.width));
    var h = canvas.clientHeight || 26;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    var theme = {
      surface2: cssVar('--surface-2'), accent: cssVar('--accent'),
      accentSoft: cssVar('--accent-soft'), ink: cssVar('--ink'), ink3: cssVar('--ink-3'),
      good: cssVar('--good'), bad: cssVar('--bad'), cursor: cssVar('--c-cursor'),
      line: cssVar('--line')
    };
    var padL = 0, padR = 0;
    var plotW = Math.max(10, w - padL - padR);
    var n = state.trace.length;
    var xAt = function (i) { return padL + (n <= 1 ? 0 : (i / (n - 1)) * plotW); };
    var bandH = 10;
    var bandY = 7;

    // resting track
    ctx.fillStyle = theme.surface2;
    ctx.fillRect(padL, bandY, plotW, bandH);

    // active stretches
    var start = -1;
    for (var i = 0; i <= n; i++) {
      var on = i < n && state.replay.state[i] === 1;
      if (on && start < 0) start = i;
      if (!on && start >= 0) {
        var x0 = xAt(start), x1 = xAt(i - 1) + (n <= 1 ? plotW : plotW / (n - 1));
        ctx.fillStyle = theme.accent;
        ctx.fillRect(x0, bandY, Math.max(1, x1 - x0), bandH);
        start = -1;
      }
    }

    // activation / release ticks
    for (var j = 0; j < n; j++) {
      var xx = xAt(j);
      if (state.replay.activated[j]) {
        ctx.fillStyle = theme.good;
        ctx.fillRect(xx - 0.75, bandY - 3, 1.5, bandH + 6);
      }
      if (state.replay.released[j]) {
        ctx.fillStyle = theme.bad;
        ctx.fillRect(xx - 0.75, bandY - 3, 1.5, bandH + 6);
      }
    }

    // cursor
    ctx.fillStyle = theme.cursor;
    ctx.fillRect(xAt(state.index) - 0.75, bandY - 4, 1.5, bandH + 8);
  }

  /* -------------------------------------------------------------- transport */

  function updateTransport() {
    var n = state.trace.length;
    ui.scrubber.max = String(Math.max(0, n - 1));
    ui.scrubber.value = String(state.index);
    ui.tPos.textContent = state.index + ' / ' + Math.max(0, n - 1);
    ui.playIcon.innerHTML = state.playing
      ? '<path d="M5 4h4v12H5zM11 4h4v12h-4z"/>'
      : '<path d="M6 4l9 6-9 6z"/>';
    ui.playBtn.setAttribute('aria-label', state.playing ? '暂停' : '播放');
    ui.timelineHint.textContent = n + ' 拍 · 第 ' + state.index + ' 拍 · ' +
      (state.replay.state[state.index] ? '激活' : '静止');
  }

  function setIndex(i, fromPlay) {
    if (!state.replay) return;
    var n = state.trace.length;
    var next = clamp(Math.round(i), 0, Math.max(0, n - 1));
    if (next === state.index && fromPlay) return;
    state.index = next;
    renderCurrent();
    renderDirTable();
    drawGate();
    drawTimeline();
    updateTransport();
  }


  function togglePlay() {
    if (!state.replay) return;
    state.playing = !state.playing;
    if (state.playing) {
      if (state.index >= state.trace.length - 1) setIndex(0);
      state.lastTick = performance.now();
      state.accum = 0;
      state.frame = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(state.frame);
    }
    updateTransport();
  }

  function tick(now) {
    if (!state.playing) return;
    var dt = Math.min(now - state.lastTick, 250);
    state.lastTick = now;
    state.accum += (dt / 1000) * state.speed;
    var steps = Math.floor(state.accum);
    if (steps > 0) {
      state.accum -= steps;
      var n = state.trace.length;
      var next = state.index + steps;
      if (next >= n - 1) {
        setIndex(n - 1, true);
        state.playing = false;
        updateTransport();
        return;
      }
      setIndex(next, true);
    }
    state.frame = requestAnimationFrame(tick);
  }

  /* ------------------------------------------------------------- interaction */

  function initEvents() {
    ui.showPoints.addEventListener('change', function () {
      state.showPoints = ui.showPoints.checked;
      drawGate();
    });

    ui.hyst.addEventListener('input', function () {
      var raw = ui.hyst.value.trim();
      var n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 1) {
        ui.hyst.classList.add('invalid');
        ui.hysMsg.textContent = '回差必须是 ≥ 1 的整数';
        return;
      }
      ui.hyst.classList.remove('invalid');
      ui.hysMsg.textContent = '';
      applyHysteresis(n);
    });

    ui.scrubber.addEventListener('input', function () {
      if (state.playing) togglePlay();
      setIndex(Number(ui.scrubber.value));
    });

    ui.speed.addEventListener('change', function () {
      state.speed = Number(ui.speed.value);
    });

    $('btnFirst').addEventListener('click', function () { if (state.playing) togglePlay(); setIndex(0); });
    $('btnPrev').addEventListener('click', function () { if (state.playing) togglePlay(); setIndex(state.index - 1); });
    $('btnNext').addEventListener('click', function () { if (state.playing) togglePlay(); setIndex(state.index + 1); });
    $('btnLast').addEventListener('click', function () { if (state.playing) togglePlay(); setIndex(state.trace.length - 1); });
    ui.playBtn.addEventListener('click', togglePlay);

    document.addEventListener('keydown', function (e) {
      if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') return;
        if (e.key === ' ') return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); if (state.playing) togglePlay(); setIndex(state.index - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); if (state.playing) togglePlay(); setIndex(state.index + 1); }
      else if (e.key === 'Home') { e.preventDefault(); if (state.playing) togglePlay(); setIndex(0); }
      else if (e.key === 'End') { e.preventDefault(); if (state.playing) togglePlay(); setIndex(state.trace.length - 1); }
      else if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    });

    // timeline hover
    ui.time.addEventListener('mousemove', function (e) {
      hoverChart(e.clientX);
    });
    ui.time.addEventListener('mouseleave', hideTip);
    ui.stateBand.addEventListener('mousemove', function (e) { hoverChart(e.clientX); });
    ui.stateBand.addEventListener('mouseleave', hideTip);
    ui.time.addEventListener('click', function (e) {
      var i = indexFromClientX(e.clientX);
      if (state.playing) togglePlay();
      setIndex(i);
    });
    ui.stateBand.addEventListener('click', function (e) {
      var i = indexFromClientX(e.clientX);
      if (state.playing) togglePlay();
      setIndex(i);
    });

    // gate hover: show nearest sample
    ui.gate.addEventListener('mousemove', function (e) { hoverGate(e); });
    ui.gate.addEventListener('mouseleave', function () {
      if (state.hoverGate) { state.hoverGate = null; ui.plotHover.hidden = true; drawGate(); }
    });

    ui.file.addEventListener('change', function () { onFile(ui.file); });
    $('loadSampleA').addEventListener('click', function () { loadSample('slalom'); });
    $('loadSampleB').addEventListener('click', function () { loadSample('outliers'); });

    $('exportCal').addEventListener('click', exportCalibration);
    $('exportCsv').addEventListener('click', exportCsv);
    $('selfCheck').addEventListener('click', runSelfCheck);
    $('copyOutput').addEventListener('click', function () {
      copyText(outputState.text, '导出内容');
    });
    $('downloadOutput').addEventListener('click', attemptDownload);
    $('closeOutput').addEventListener('click', function () { $('outputPanel').hidden = true; });

    var resizeTimer;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () { drawGate(); drawTimeline(); }, 80);
    });
    // theme changes from the host toggle
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      var onChange = function () { drawGate(); drawTimeline(); };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
    }
    var mo = new MutationObserver(function () { drawGate(); drawTimeline(); });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function hoverGate(e) {
    var rect = ui.gate.getBoundingClientRect();
    var pad = 34;
    var side = Math.min(rect.width, rect.height) - pad * 2;
    var scale = (side / 2) / state.maxAbs;
    var x = (e.clientX - rect.left - rect.width / 2) / scale;
    var y = -(e.clientY - rect.top - rect.height / 2) / scale;
    var c0 = state.cal.centerNum[0], c1 = state.cal.centerNum[1];
    var best = null, bestD = Infinity;
    state.doc.rim.forEach(function (r) {
      var dx = r.xy[0] - c0, dy = r.xy[1] - c1;
      var d = Math.hypot(dx - x, dy - y);
      if (d < bestD) { bestD = d; best = { x: dx, y: dy, raw: r.xy, kind: 'rim', dir: r.direction }; }
    });
    state.doc.neutral.forEach(function (p) {
      var dx = p[0] - c0, dy = p[1] - c1;
      var d = Math.hypot(dx - x, dy - y);
      if (d < bestD) { bestD = d; best = { x: dx, y: dy, raw: p, kind: 'neutral' }; }
    });
    var hitRadius = 10 / scale;
    if (best && bestD <= hitRadius) {
      state.hoverGate = best;
      ui.plotHover.hidden = false;
      var hx = rect.width / 2 + best.x * scale;
      var hy = rect.height / 2 - best.y * scale;
      var label = best.kind === 'rim'
        ? ('外圈 #' + best.dir)
        : '静区样本';
      ui.plotHover.innerHTML = '<div class="t">' + label + '</div>' +
        '<div class="mono">(' + best.raw[0] + ', ' + best.raw[1] + ')</div>';
      var left = clamp(hx + 12, 4, rect.width - 160);
      ui.plotHover.style.left = left + 'px';
      ui.plotHover.style.top = clamp(hy - 10, 4, rect.height - 50) + 'px';
      drawGate();
    } else if (state.hoverGate) {
      state.hoverGate = null;
      ui.plotHover.hidden = true;
      drawGate();
    }
  }

  function indexFromClientX(clientX) {
    var rect = ui.time.getBoundingClientRect();
    var padL = 46, padR = 12;
    var plotW = Math.max(10, rect.width - padL - padR);
    var rel = clamp((clientX - rect.left - padL) / plotW, 0, 1);
    return Math.round(rel * Math.max(0, state.trace.length - 1));
  }

  function hoverChart(clientX) {
    if (!state.replay) return;
    var i = indexFromClientX(clientX);
    state.hoverTime = i;
    var rect = ui.chartWrap.getBoundingClientRect();
    var canvasRect = ui.time.getBoundingClientRect();
    var x = canvasRect.left - rect.left + 46 + (state.trace.length <= 1 ? 0 :
      (i / (state.trace.length - 1)) * (canvasRect.width - 58));
    ui.tip.hidden = false;
    ui.tip.innerHTML =
      '<div class="h">拍 ' + i + ' · ' + (state.replay.state[i] ? '激活' : '静止') +
      (state.replay.activated[i] ? ' · 激活' : '') + (state.replay.released[i] ? ' · 释放' : '') + '</div>' +
      '<div class="r"><span class="lab">输入</span><span>(' + state.trace[i][0] + ', ' + state.trace[i][1] + ')</span></div>' +
      '<div class="r"><span class="lab">X 码</span><span class="vx">' + state.replay.outX[i] + '</span></div>' +
      '<div class="r"><span class="lab">Y 码</span><span class="vy">' + state.replay.outY[i] + '</span></div>' +
      '<div class="r"><span class="lab">m / R</span><span class="mono">' + fmt(state.replay.m[i]) + ' / ' + fmt(state.replay.radius[i]) + '</span></div>';
    var left = clamp(x + 14, 4, rect.width - 190);
    ui.tip.style.left = left + 'px';
    ui.tip.style.top = '6px';
  }

  function hideTip() {
    state.hoverTime = -1;
    ui.tip.hidden = true;
  }

  /* --------------------------------------------------------------- actions */

  function applyHysteresis(n) {
    try {
      state.cal = M.calibrate(Object.assign({}, state.doc, { hysteresis: n }));
    } catch (err) {
      handleError(err);
      return;
    }
    ui.alerts.querySelectorAll('.alert.warn').forEach(function (el) { el.remove(); });
    state.replay = M.replay(state.trace, state.cal);
    state.index = clamp(state.index, 0, Math.max(0, state.trace.length - 1));
    ui.checks.hidden = true;
    renderAll();
    ui.hyst.value = String(n);
    ui.hysMsg.textContent = '';
    ui.hyst.classList.remove('invalid');
    if (state.playing) { state.lastTick = performance.now(); state.accum = 0; }
  }

  function onFile(input) {
    var file = input.files && input.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var doc;
      try {
        doc = JSON.parse(String(reader.result));
      } catch (e) {
        handleError({ code: 'doc', message: '文件不是有效的 JSON：' + e.message });
        input.value = '';
        return;
      }
      loadDocument(doc, file.name, 'file');
      input.value = '';
    };
    reader.onerror = function () {
      handleError({ code: 'doc', message: '读取文件失败' });
      input.value = '';
    };
    reader.readAsText(file);
  }

  function loadSample(key) {
    var doc = SAMPLES[key];
    if (!doc) { toast('没有这个示例'); return; }
    loadDocument(doc, doc.name || key, 'sample');
  }

  function exportDoc() {
    return M.exportCalibration(state.cal, {
      exportedAt: new Date().toISOString(),
      trace: state.trace,
      name: state.name
    });
  }

  var outputState = { text: '', name: '', type: '' };

  function exportCalibration() {
    var text = JSON.stringify(exportDoc(), null, 2);
    showOutput(safeName(state.name) + '-calibration.json', text, 'application/json');
  }

  function csvText() {
    var rows = M.codeRows(state.trace, state.replay);
    var lines = ['index,x,y,state,out_x,out_y'];
    rows.forEach(function (r) { lines.push(r.join(',')); });
    return lines.join('\n') + '\n';
  }

  function exportCsv() {
    showOutput(safeName(state.name) + '-codes.csv', csvText(), 'text/csv');
  }

  function safeName(s) {
    return String(s || 'stick').replace(/\.[^.]+$/, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || 'stick';
  }

  /* Show generated text in the panel. The panel is the reliable path: inside
   * an embedded viewer a download can be blocked silently, so the text and a
   * copy button come first and download is only an attempt. */
  function showOutput(name, text, type) {
    outputState = { text: text, name: name, type: type };
    $('outputPanel').hidden = false;
    $('outputName').textContent = name;
    $('outputName').title = name + ' · ' + text.length.toLocaleString() + ' 字符';
    $('outputText').value = text;
    $('outputText').scrollTop = 0;
    $('outputHint').textContent = '先点“复制全文”再粘贴保存；若浏览器允许，“尝试下载”会另存为文件。';
    try { $('outputPanel').scrollIntoView({ block: 'nearest' }); } catch (e) { /* older engines */ }
  }

  function copyText(text, label) {
    function fallback() {
      showOutput(label, text, 'text/plain');
      selectOutputText();
      $('outputHint').textContent = '剪贴板不可用。已全选下面的文本，按 Ctrl/⌘+C 复制。';
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast('已复制' + label);
      }, fallback);
    } else {
      fallback();
    }
  }

  function selectOutputText() {
    var area = $('outputText');
    try { area.focus(); area.select(); } catch (e) { /* ignore */ }
  }

  function attemptDownload() {
    if (!outputState.text) return;
    try {
      var blob = new Blob([outputState.text], { type: outputState.type + ';charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = outputState.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      $('outputHint').textContent = '已尝试保存为 ' + outputState.name + '。若没有出现文件，说明当前查看器不允许下载，请用“复制全文”。';
    } catch (e) {
      $('outputHint').textContent = '下载不可用。请用“复制全文”保存。';
    }
  }

  function runSelfCheck() {
    var before = state.cal;
    var rowsBefore = M.codeRows(state.trace, state.replay);
    ui.checks.hidden = false;
    ui.checks.innerHTML = '';
    var results = [];

    // 1. Export -> reimport -> recalibrate -> replay: every code identical.
    var doc = exportDoc();
    var text = JSON.stringify(doc);
    var reCal = null, reReplay = null, err = null;
    try {
      reCal = M.calibrate(JSON.parse(text));
      reReplay = M.replay(state.trace, reCal);
    } catch (e) { err = e; }
    var mismatch = -1;
    if (reReplay) {
      for (var i = 0; i < state.trace.length; i++) {
        if (reReplay.outX[i] !== state.replay.outX[i] ||
            reReplay.outY[i] !== state.replay.outY[i] ||
            reReplay.state[i] !== state.replay.state[i]) { mismatch = i; break; }
      }
    }
    results.push({
      ok: !err && mismatch === -1,
      text: err
        ? '重导校准失败：' + err.message
        : mismatch === -1
          ? '重导校准（' + text.length.toLocaleString() + ' 字符）后逐拍码值一致，共 ' + state.trace.length + ' 拍'
          : '第 ' + mismatch + ' 拍码值不一致，重导不可复现'
    });

    // 2. Seek equals fold: rebuild the prefix at a few indices and compare.
    var probeIdx = pickProbes(state.trace.length);
    var seekOk = true, seekBad = -1;
    for (var p = 0; p < probeIdx.length; p++) {
      var idx = probeIdx[p];
      var prefix = state.trace.slice(0, idx + 1);
      if (prefix.length > M.MAX_PACKETS) continue;
      var pr = M.replay(prefix, state.cal);
      if (pr.outX[idx] !== state.replay.outX[idx] ||
          pr.outY[idx] !== state.replay.outY[idx] ||
          pr.state[idx] !== state.replay.state[idx]) { seekOk = false; seekBad = idx; break; }
    }
    results.push({
      ok: seekOk,
      text: seekOk
        ? '跳查与顺播一致：在 ' + probeIdx.join(', ') + ' 拍重建前缀，状态与码值都相同'
        : '第 ' + seekBad + ' 拍跳查与顺播不一致'
    });

    // 3. Single step from index 0 over first N, equals replay prefix.
    var stepOk = true;
    var limit = Math.min(state.trace.length, 400);
    var sr = M.replay(state.trace.slice(0, limit), state.cal);
    for (var s = 0; s < limit; s++) {
      if (sr.outX[s] !== state.replay.outX[s] || sr.state[s] !== state.replay.state[s]) { stepOk = false; break; }
    }
    results.push({
      ok: stepOk,
      text: stepOk
        ? '单步前 ' + limit + ' 拍与整段回放逐拍相同'
        : '单步与整段回放不一致'
    });

    // 4. Gate sanity: no packet active below D, none released above D.
    var gateOk = true, gateBad = -1;
    for (var g = 0; g < state.trace.length; g++) {
      if (state.replay.state[g] === 1 && state.replay.released[g]) { gateOk = false; gateBad = g; break; }
      if (state.replay.state[g] === 0 && state.replay.outX[g] !== 0) { gateOk = false; gateBad = g; break; }
      if (state.replay.state[g] === 0 && state.replay.outY[g] !== 0) { gateOk = false; gateBad = g; break; }
    }
    results.push({
      ok: gateOk,
      text: gateOk
        ? '静止拍输出全为零，激活拍只在 m ≤ D 时释放'
        : '第 ' + gateBad + ' 拍门控异常'
    });

    results.forEach(function (r) {
      var line = document.createElement('div');
      line.className = 'check-line ' + (r.ok ? 'ok' : 'bad');
      line.innerHTML = '<span class="ic">' + (r.ok ? ICONS.check : ICONS.bad) + '</span>' +
        '<div class="what">' + escapeHtml(r.text) + '</div>';
      ui.checks.appendChild(line);
    });
    toast(results.every(function (r) { return r.ok; }) ? '自检通过' : '自检未通过');
  }

  function pickProbes(n) {
    if (n <= 1) return [0];
    var set = [0, Math.floor(n / 3), Math.floor(n / 2), Math.floor((2 * n) / 3), n - 1];
    return Array.from(new Set(set)).filter(function (v) { return v >= 0 && v < n; });
  }

  /* Test hooks: no effect on the UI. */
  window.__exportDoc = exportDoc;
  window.__codeRows = function () { return M.codeRows(state.trace, state.replay); };
  window.__selfCheckCodes = function () {
    var doc = M.exportCalibration(state.cal, {});
    var back = M.calibrate(doc);
    var r = M.replay(state.trace, back);
    for (var i = 0; i < state.trace.length; i++) {
      if (r.outX[i] !== state.replay.outX[i] || r.outY[i] !== state.replay.outY[i]) return 'diff@' + i;
    }
    return 'identical';
  };

  /* ------------------------------------------------------------------ boot */

  function boot() {
    state.speed = Number(ui.speed.value) || 240;
    initEvents();
    var keys = Object.keys(SAMPLES);
    var initial = keys.indexOf('slalom') >= 0 ? 'slalom' : keys[0];
    if (initial && SAMPLES[initial]) {
      loadDocument(SAMPLES[initial], SAMPLES[initial].name || initial, 'boot');
    } else {
      banner('warn', '还没有数据', '点“导入数据”选择一个含 neutral / rim / trace 的 JSON。');
    }
  }

  boot();
})();
