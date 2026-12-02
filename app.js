/* 旁白排队台 —— 应用层：导入、时间线、单步/跳时、编辑、导出与自检 */
(function () {
  'use strict';

  var E = window.CalloutEngine;
  if (!E) throw new Error('调度引擎未加载');

  var SAMPLE_URL = 'samples/callout-queue.json';
  var MAX_DOMAIN = E.MAX_TIME;
  var ROW_H = 26;
  var LANE_H = 17;

  var state = {
    raw: null,            // 原始命令数组（编辑源）
    fileName: '',
    built: null,          // 引擎输出
    cursor: 0,
    selected: -1,         // note id
    selectedCmd: -1,      // 命令在规范化数组中的下标
    view: { from: 0, span: 5000 },
    follow: true,
    playing: false,
    speed: 10,
    filter: '',
    filtered: [],
    undo: [],
    lastExport: null,
    checkRun: false
  };

  var els = {};
  var colors = {};
  var canvas, ctx, ovCanvas, ovCtx;
  var dpr = 1;
  var cssW = 0, cssH = 0;
  var ovW = 0, ovH = 0;
  var playRaf = 0, playBase = 0, playCursor = 0;
  var toastTimer = 0;
  var cmdScrollTop = 0;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtInt(n) {
    if (n === null || n === undefined) return '—';
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }
  function fmtDur(ms) {
    if (ms == null) return '—';
    if (ms >= 3600000) return (ms / 3600000).toFixed(2) + ' h';
    if (ms >= 60000) return (ms / 60000).toFixed(2) + ' min';
    if (ms >= 1000) return (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + ' s';
    return Math.round(ms) + ' ms';
  }
  function clampTime(t, allowBeyond) {
    if (!isFinite(t)) return 0;
    t = Math.round(t);
    if (t < 0) return 0;
    if (allowBeyond) return Math.min(t, MAX_DOMAIN);
    var end = state.built ? state.built.stats.endTime : 0;
    if (t > Math.max(end, 0)) return Math.max(end, 0);
    return t;
  }
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.hidden = true; }, 2600);
  }

  /* ---------------- 主题色读取 ---------------- */
  function readColors() {
    var cs = getComputedStyle(document.documentElement);
    function c(name) { return cs.getPropertyValue(name).trim(); }
    colors = {
      surface: c('--surface'),
      surface2: c('--surface-2'),
      surface3: c('--surface-3'),
      ink: c('--ink'),
      ink2: c('--ink-2'),
      muted: c('--muted'),
      line: c('--line'),
      lineStrong: c('--line-strong'),
      accent: c('--accent'),
      accentSoft: c('--accent-soft'),
      play: c('--play'),
      playSoft: c('--play-soft'),
      done: c('--done'),
      doneSoft: c('--done-soft'),
      mute: c('--mute'),
      muteSoft: c('--mute-soft'),
      discard: c('--discard'),
      discardSoft: c('--discard-soft'),
      cursor: c('--cursor'),
      amber: c('--amber'),
      amberSoft: c('--amber-soft'),
      danger: c('--danger')
    };
  }

  /* ---------------- 数据载入 ---------------- */
  function deepCopy(v) { return JSON.parse(JSON.stringify(v)); }

  function extractRaw(input) {
    if (Array.isArray(input)) return input;
    if (input && Array.isArray(input.commands)) return input.commands;
    return null;
  }

  /** 重放或有编辑时把按钮切到忙碌态并让出一帧，避免大输入卡住点击反馈。 */
  function withBusy(label, fn) {
    var btn = label === 'check' ? els.checkBtn : els.applyBtn;
    var old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '重放中…';
    return new Promise(function (resolve) {
      setTimeout(function () {
        var out;
        try { out = fn(); } finally {
          btn.disabled = false;
          btn.textContent = old;
        }
        resolve(out);
      }, 24);
    });
  }

  function loadRaw(raw, name, opts) {
    opts = opts || {};
    var t0 = performance.now();
    var result = E.normalize({ commands: raw });
    if (!result.ok) {
      showErrors(result.errors, raw, name);
      return false;
    }
    var tl;
    var simStart = performance.now();
    try {
      tl = E.simulate(result.commands);
      tl._lastMs = performance.now() - simStart;
    } catch (err) {
      showFatal('调度失败：' + err.message, name);
      return false;
    }
    tl.inputStats = result.stats;
    hideAlert();
    state.raw = raw;
    state.built = tl;
    state.fileName = name || state.fileName;
    state.selected = -1;
    state.selectedCmd = -1;
    if (!opts.keepUndo) state.undo = [];
    els.fileNote.textContent = state.fileName || '未命名输入';
    els.fileNote.title = els.fileNote.textContent;
    state.cursor = 0;
    state.view.from = 0;
    state.view.span = Math.max(20, tl.stats.endTime || 20);
    els.jumpInput.value = '';
    els.jumpInput.classList.remove('invalid');
    rebuildFilter();
    renderAll();
    var ms = performance.now() - t0;
    tl._loadMs = ms;
    if (!opts.quiet) {
      toast('已载入 ' + fmtInt(tl.stats.commands) + ' 条命令 · ' + fmtInt(tl.stats.parts) + ' 个片段 · ' + Math.round(ms) + ' ms');
    }
    return true;
  }

  function showErrors(errors, raw, name) {
    var bar = els.alertBar;
    els.alertTitle.textContent = '输入被拒绝，未生成时间线';
    var shown = errors.slice(0, 40);
    els.alertSub.textContent = name + ' · ' + errors.length + ' 处问题' + (errors.length > 40 ? '（只列前 40 处）' : '');
    var html = '';
    for (var i = 0; i < shown.length; i++) {
      var e = shown[i];
      var where = e.index >= 0 ? '第 ' + (e.index + 1) + ' 条（下标 ' + e.index + '）' : '顶层';
      var field = e.field ? ' · ' + e.field : '';
      html += '<li>' + esc(where + field + '：' + e.message) + '</li>';
    }
    els.alertList.innerHTML = html;
    bar.hidden = false;
    if (state.built) bar.querySelector('.alert-keep').textContent = '旧时间线仍然保留，导出继续使用上一次可用的结果。';
    else bar.querySelector('.alert-keep').textContent = '没有可用的旧结果，请修正后重试。';
  }
  function showFatal(msg, name) {
    els.alertTitle.textContent = '无法生成时间线';
    els.alertSub.textContent = name || '';
    els.alertList.innerHTML = '<li>' + esc(msg) + '</li>';
    els.alertBar.hidden = false;
  }
  function hideAlert() { els.alertBar.hidden = true; }

  function loadSample() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
      loadRaw(deepCopy(BUILTIN_SAMPLE), '样例 · callout-queue.json');
      return;
    }
    fetch(SAMPLE_URL).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      var raw = extractRaw(data);
      if (!raw) throw new Error('样例格式不认识');
      loadRaw(raw, '样例 · callout-queue.json');
    }).catch(function () {
      // 离线时退回到内置样例
      loadRaw(deepCopy(BUILTIN_SAMPLE), '内置样例');
    });
  }

  var DEMO = [
    { at: 0, op: 'put', key: '背包', priority: 1, until: 4200,
      parts: [['背包还剩', 600], ['三个空位', 650], ['一格药水', 500]] },
    { at: 300, op: 'put', key: '路标', priority: 3, until: 1900,
      parts: [['左边是出口', 700]] },
    { at: 1000, op: 'put', key: '路标', priority: 3, until: 1900,
      parts: [['右边塌了', 500]] },
    { at: 1400, op: 'mute' },
    { at: 1800, op: 'unmute' },
    { at: 2000, op: 'cancel', key: '背包' },
    { at: 2500, op: 'put', key: '警报', priority: 9, until: 3000,
      parts: [['敌人靠近', 900]] },
    { at: 3200, op: 'put', key: '补给', priority: 2, until: 3600,
      parts: [['远处闪着光', 2000]] },
    { at: 5000, op: 'put', key: '提示', priority: 0, until: 5200,
      parts: [['快走', 400]] },
    { at: 5020, op: 'mute' },
    { at: 5300, op: 'unmute' }
  ];

  var BUILTIN_SAMPLE = [
    { at: 0, op: 'put', key: '背包', priority: 1, until: 5500, parts: [['背包还剩', 600], ['三个空位', 650]] },
    { at: 300, op: 'put', key: '路标', priority: 3, until: 3500, parts: [['左边是出口', 700]] },
    { at: 1800, op: 'mute' },
    { at: 2100, op: 'unmute' },
    { at: 2600, op: 'cancel', key: '路标' }
  ];

  function handleFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try {
        data = JSON.parse(String(reader.result));
      } catch (err) {
        showErrors([{ index: -1, field: '', message: 'JSON 解析失败：' + err.message }], file.name);
        return;
      }
      var raw = extractRaw(data);
      if (!raw) {
        showErrors([{ index: -1, field: '', message: '顶层应为 { commands: [...] } 或命令数组' }], file.name);
        return;
      }
      loadRaw(raw, file.name);
    };
    reader.onerror = function () {
      showErrors([{ index: -1, field: '', message: '读取文件失败' }], file.name);
    };
    reader.readAsText(file);
  }

  /* ---------------- 渲染总入口 ---------------- */
  function renderAll() {
    renderStats();
    renderTimeline();
    renderOverview();
    renderCursorState();
    renderDetail();
    renderCommands();
    renderExportPreview();
  }

  function renderStats() {
    var tl = state.built;
    if (!tl) {
      els.statCommands.textContent = '—';
      els.statParts.textContent = '—';
      els.statNotes.textContent = '—';
      els.statSpan.textContent = '—';
      return;
    }
    els.statCommands.textContent = fmtInt(tl.stats.commands);
    els.statParts.textContent = fmtInt(tl.stats.parts);
    els.statNotes.textContent = fmtInt(tl.stats.notes);
    els.statSpan.textContent = fmtDur(tl.stats.endTime - tl.stats.startTime);
    els.cmdCountLabel.textContent = fmtInt(tl.stats.commands) + ' 条命令 · ' + fmtInt(tl.stats.parts) + ' 个片段';
  }

  /* ---------------- 坐标与刻度 ---------------- */
  function viewEnd() { return state.view.from + state.view.span; }
  /** 统一设置视窗：整数毫秒，夹在 [0, endTime] 内，跨度至少 20。 */
  function setView(from, span) {
    var end = state.built ? Math.max(20, state.built.stats.endTime) : MAX_DOMAIN;
    span = Math.round(Math.max(20, Math.min(MAX_DOMAIN, span)));
    from = Math.round(from);
    if (from < 0) from = 0;
    if (from + span > end) from = Math.max(0, end - span);
    if (span > end) span = end;
    state.view.from = from;
    state.view.span = span;
  }
  var PLOT_LEFT = 54, PLOT_RIGHT = 12;
  function plotWidth() { return Math.max(20, cssW - PLOT_LEFT - PLOT_RIGHT); }
  function timeToX(t) {
    return PLOT_LEFT + ((t - state.view.from) / state.view.span) * plotWidth();
  }
  function xToTime(x) {
    var frac = (x - PLOT_LEFT) / plotWidth();
    return Math.round(state.view.from + frac * state.view.span);
  }
  function niceStep(span, targetTicks) {
    var raw = span / Math.max(2, targetTicks);
    var pow = Math.pow(10, Math.floor(Math.log10(raw)));
    var n = raw / pow;
    var mult = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return mult * pow;
  }

  /* ---------------- 时间线画布 ---------------- */
  function resizeCanvas() {
    dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas = $('timeline');
    ctx = canvas.getContext('2d');
    var rect = canvas.getBoundingClientRect();
    cssW = Math.max(200, rect.width);
    cssH = Math.max(200, rect.height);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ovCanvas = $('overview');
    ovCtx = ovCanvas.getContext('2d');
    var orect = ovCanvas.getBoundingClientRect();
    ovW = Math.max(200, orect.width);
    ovH = Math.max(30, orect.height);
    ovCanvas.width = Math.round(ovW * dpr);
    ovCanvas.height = Math.round(ovH * dpr);
    ovCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function laneRows(tl, from, to) {
    // 收集窗口内可见通知：提交在窗口内 + 窗口开始时仍在等待的前若干条 + 当前选中
    var notes = tl.notes;
    var rows = [];
    var lo = 0, hi = notes.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (notes[mid].at < from) lo = mid + 1; else hi = mid;
    }
    // 最早的仍在窗口内留有痕迹的通知：前缀最大末端首次超过 from 的下标
    var pm = tl.prefixMaxEnd;
    var lo2 = 0, hi2 = notes.length;
    while (lo2 < hi2) {
      var mid2 = (lo2 + hi2) >> 1;
      if (pm[mid2] <= from) lo2 = mid2 + 1; else hi2 = mid2;
    }
    var startIdx = Math.max(0, Math.min(lo - 1, lo2));
    var limit = 400;
    // 扫描预算：极少见的长等待通知会让前缀最大值长期居高，避免每帧扫全表
    var budget = 6000;
    var scanned = 0;
    for (var i = startIdx; i < notes.length && rows.length < limit && scanned < budget; i++, scanned++) {
      var n = notes[i];
      if (n.at > to) break;
      var span = noteSpan(n);
      if (span.to < from) continue;
      rows.push({ note: n, from: Math.max(span.from, 0), to: span.to });
    }
    if (lo > 0) {
      var waiting = E.waitingAt(tl, from, 12);
      for (var w = 0; w < waiting.items.length && rows.length < limit + 12; w++) {
        var nn = notes[waiting.items[w].noteId];
        if (!rows.some(function (r) { return r.note === nn; })) {
          var sp = noteSpan(nn);
          rows.push({ note: nn, from: Math.max(sp.from, 0), to: sp.to });
        }
      }
    }
    if (state.selected >= 0) {
      var sel = notes[state.selected];
      if (sel && !rows.some(function (r) { return r.note === sel; })) {
        var s2 = noteSpan(sel);
        rows.push({ note: sel, from: Math.max(s2.from, 0), to: s2.to });
      }
    }
    // 泳道分配
    var laneEnds = [];
    var assigned = [];
    for (var k = 0; k < rows.length; k++) {
      var r = rows[k];
      var placed = -1;
      for (var l = 0; l < laneEnds.length; l++) {
        if (laneEnds[l] <= r.from) { placed = l; break; }
      }
      if (placed < 0) {
        if (laneEnds.length >= 14) { r.overflow = true; continue; }
        placed = laneEnds.length;
        laneEnds.push(0);
      }
      laneEnds[placed] = r.to;
      r.lane = placed;
      assigned.push(r);
    }
    return { rows: assigned, laneCount: Math.max(1, laneEnds.length) };
  }

  function noteSpan(n) {
    if (n._span) return n._span;
    var from = n.at;
    var to = n.at;
    for (var i = 0; i < n.recs.length; i++) {
      var r = n.recs[i];
      if (r.end > to) to = r.end;
      if (r.discardAt > to) to = r.discardAt;
      if (r.start > to) to = r.start;
    }
    var pending = false;
    for (var j = 0; j < n.recs.length; j++) {
      if (n.recs[j].start < 0 && !n.recs[j].reason) pending = true;
    }
    if (n.alive && pending) to = Math.max(to, n.until);
    if (to <= from) to = from + 1;
    n._span = { from: from, to: to };
    return n._span;
  }

  function renderTimeline() {
    if (!ctx) return;
    var tl = state.built;
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = colors.surface;
    ctx.fillRect(0, 0, cssW, cssH);

    var padL = PLOT_LEFT, padR = PLOT_RIGHT, padT = 10;
    var plotX = padL, plotW = Math.max(20, cssW - padL - padR);
    var plotTop = padT + 26;          // 播放通道
    var plotBottom = cssH - 22;        // 轴
    var laneAreaTop = plotTop + 34;
    var laneAreaH = Math.max(40, plotBottom - laneAreaTop);

    function tx(t) { return plotX + ((t - state.view.from) / state.view.span) * plotW; }
    function xToT(x) { return Math.round(state.view.from + ((x - plotX) / plotW) * state.view.span); }
    var rightEdge = plotX + plotW;

    // 背景与网格
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotX, plotTop - 4, plotW, plotBottom - plotTop + 4);
    ctx.clip();

    var step = niceStep(state.view.span, Math.max(4, Math.floor(plotW / 110)));
    var t0 = Math.ceil(state.view.from / step) * step;
    ctx.font = '10px ' + 'ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'top';
    for (var t = t0; t <= viewEnd(); t += step) {
      var x = tx(t);
      ctx.strokeStyle = colors.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, plotTop - 4);
      ctx.lineTo(Math.round(x) + 0.5, plotBottom);
      ctx.stroke();
      ctx.fillStyle = colors.muted;
      ctx.textAlign = 'center';
      ctx.fillText(fmtAxis(t), x, plotBottom + 5);
    }
    // 静音区间
    var ms = tl.muteStates;
    for (var i = 0; i < ms.length; i++) {
      if (!ms[i].muted) continue;
      var mFrom = ms[i].t;
      var mTo = (i + 1 < ms.length) ? ms[i + 1].t : tl.stats.endTime;
      if (mTo < state.view.from || mFrom > viewEnd()) continue;
      var a = tx(Math.max(mFrom, state.view.from));
      var b = tx(Math.min(mTo, viewEnd()));
      ctx.fillStyle = colors.muteSoft;
      ctx.fillRect(a, plotTop - 4, Math.max(1, b - a), plotBottom - plotTop + 4);
    }
    // 截止标记（窗口内截止的通知）
    ctx.restore();

    // 播放通道
    ctx.save();
    ctx.fillStyle = colors.surface2;
    roundRect(ctx, plotX, plotTop - 2, plotW, 26, 5);
    ctx.fill();
    ctx.strokeStyle = colors.line;
    ctx.stroke();
    var visible = visibleSegments(tl, state.view.from, viewEnd());
    for (var si = 0; si < visible.length; si++) {
      var rec = visible[si];
      var sx = tx(rec.start);
      var ex = tx(Math.min(rec.end, viewEnd()));
      var csx = Math.max(tx(Math.max(rec.start, state.view.from)), plotX);
      if (ex < plotX || sx > rightEdge) continue;
      csx = Math.min(csx, rightEdge - 2);
      var w = Math.max(2, ex - csx);
      var playingNow = rec.start <= state.cursor && state.cursor < rec.end;
      ctx.fillStyle = playingNow ? colors.play : colors.done;
      roundRect(ctx, csx, plotTop + 2, w, 18, 3);
      ctx.fill();
      if (w > 46) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(csx, plotTop + 2, w, 18);
        ctx.clip();
        ctx.fillStyle = '#f7fffe';
        ctx.font = '10.5px ' + 'ui-monospace, Menlo, monospace';
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.fillText(tl.notes[rec.noteId].key + ' · ' + rec.text, csx + 5, plotTop + 11);
        ctx.restore();
      }
    }
    ctx.restore();

    // 泳道
    var layout = laneRows(tl, state.view.from, viewEnd());
    var laneH = Math.min(LANE_H, laneAreaH / Math.max(1, layout.laneCount));
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotX, laneAreaTop, plotW, laneAreaH);
    ctx.clip();
    // 间隔线
    for (var g = 0; g <= layout.laneCount; g++) {
      var gy = laneAreaTop + g * laneH;
      if (g === layout.laneCount) break;
      ctx.strokeStyle = colors.line;
      ctx.beginPath();
      ctx.moveTo(plotX, Math.round(gy) + 0.5);
      ctx.lineTo(plotX + plotW, Math.round(gy) + 0.5);
      ctx.stroke();
    }
    for (var ri = 0; ri < layout.rows.length; ri++) {
      drawNoteRow(tl, layout.rows[ri], laneAreaTop, laneH, tx);
    }
    if (!layout.rows.length) {
      ctx.fillStyle = colors.muted;
      ctx.font = '12px ' + 'system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('此窗口没有通知，滚轮缩小或拖动游标。', plotX + 8, laneAreaTop + 10);
    }
    ctx.restore();

    // 轴标签与游标
    ctx.save();
    ctx.fillStyle = colors.muted;
    ctx.font = '10.5px ' + 'system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('播放', padL - 8, plotTop + 11);
    ctx.fillText('通知', padL - 8, laneAreaTop + 2);

    if (state.cursor >= state.view.from && state.cursor <= viewEnd()) {
      var cx = tx(state.cursor);
      ctx.strokeStyle = colors.cursor;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(Math.round(cx) + 0.5, plotTop - 6);
      ctx.lineTo(Math.round(cx) + 0.5, plotBottom);
      ctx.stroke();
      ctx.fillStyle = colors.cursor;
      ctx.beginPath();
      ctx.moveTo(cx - 4, plotTop - 6);
      ctx.lineTo(cx + 4, plotTop - 6);
      ctx.lineTo(cx, plotTop - 1);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();

    // 时间标注
    els.windowLabel.textContent = fmtInt(state.view.from) + ' – ' + fmtInt(viewEnd()) + ' ms · ' + fmtInt(layout.rows.length) + ' 条通知在视窗内';
  }

  function drawNoteRow(tl, row, laneTop, laneH, tx) {
    var n = row.note;
    var right = cssW - 12;
    var x = Math.max(tx(row.from), 54);
    var x2 = tx(row.to);
    if (x > right - 3) x = right - 3;
    var w = Math.max(3, Math.min(x2, right) - x);
    var y = laneTop + row.lane * laneH + 2;
    var h = Math.max(6, laneH - 4);
    var isSel = n.id === state.selected;
    var active = state.cursor >= row.from && state.cursor <= row.to;
    var baseColor = colors.accent;
    var soft = colors.accentSoft;
    // 状态：等待 / 被替换 / 取消 / 过期 / 播完
    var diff = cursorDiff(tl, n, state.cursor);
    if (diff === 'expired' || diff === 'cancelled' || diff === 'replaced') {
      baseColor = colors.discard;
      soft = colors.discardSoft;
    } else if (diff === 'done') {
      baseColor = colors.done;
      soft = colors.doneSoft;
    } else if (diff === 'playing') {
      baseColor = colors.play;
      soft = colors.playSoft;
    }
    ctx.save();
    ctx.globalAlpha = active ? 1 : 0.82;
    ctx.fillStyle = soft;
    roundRect(ctx, x, y, w, h, 3);
    ctx.fill();
    ctx.strokeStyle = isSel ? colors.ink : baseColor;
    ctx.lineWidth = isSel ? 1.5 : 1;
    roundRect(ctx, x, y, w, h, 3);
    ctx.stroke();
    // 片段切分
    for (var i = 0; i < n.recs.length; i++) {
      var r = n.recs[i];
      if (r.start < 0) continue;
      var a = Math.max(tx(r.start), x);
      var b = Math.min(tx(r.end), x + w);
      if (b <= a) continue;
      ctx.fillStyle = r.end <= state.cursor ? baseColor : colors.surface3;
      ctx.globalAlpha = active ? 0.9 : 0.55;
      ctx.fillRect(a, y + h - 3, Math.max(1, b - a), 2);
      ctx.globalAlpha = active ? 1 : 0.82;
    }
    // 丢弃标记
    if (n.recs.length && n.recs[n.recs.length - 1].discardAt >= 0) {
      var dx = tx(n.recs[n.recs.length - 1].discardAt);
      ctx.strokeStyle = colors.discard;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(dx + 0.5, y - 1);
      ctx.lineTo(dx + 0.5, y + h + 1);
      ctx.stroke();
    }
    if (w > 60) {
      ctx.beginPath();
      ctx.rect(x + 2, y, Math.max(0, w - 4), h);
      ctx.clip();
      ctx.fillStyle = colors.ink2;
      ctx.font = '10.5px ' + 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      var label = n.key;
      if (w > 130) label += '  P' + n.priority + '  ≤' + shortNum(n.until);
      ctx.fillText(label, x + 5, y + h / 2);
    }
    ctx.restore();
  }

  function cursorDiff(tl, n, t) {
    var any = false, anyPlaying = false, anyPending = false;
    for (var i = 0; i < n.recs.length; i++) {
      var r = n.recs[i];
      if (r.start >= 0 && r.start <= t) {
        any = true;
        if (t < r.end) anyPlaying = true;
      } else if (r.reason && r.discardAt <= t) {
        any = true;
      } else if (r.start > t) {
        anyPending = true;
      }
    }
    if (anyPlaying) return 'playing';
    if (n.alive && anyPending) return 'waiting';
    if (n.recs.length) {
      var last = n.recs[n.recs.length - 1];
      if (last.reason === 1) return 'replaced';
      if (last.reason === 2) return 'cancelled';
      if (last.reason === 3) return 'expired';
    }
    return any ? 'done' : 'waiting';
  }

  function visibleSegments(tl, from, to) {
    var s = tl.started;
    var lo = 0, hi = s.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (s[mid].start < from) lo = mid + 1; else hi = mid;
    }
    var out = [];
    for (var i = Math.max(0, lo - 1); i < s.length; i++) {
      if (s[i].start > to) break;
      if (s[i].end < from) continue;
      out.push(s[i]);
      if (out.length > 500) break;
    }
    return out;
  }

  function fmtAxis(ms) {
    if (ms === 0) return '0';
    if (Math.abs(ms) >= 1e9) return (ms / 1e9).toFixed(2) + 'e9';
    if (Math.abs(ms) >= 1e6) return (ms / 1e6).toFixed(2) + 'M';
    if (Math.abs(ms) >= 1e5) return Math.round(ms / 1000) + 'k';
    return String(Math.round(ms));
  }
  function shortNum(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'e9';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e4) return (n / 1000).toFixed(1) + 'k';
    return String(n);
  }

  function roundRect(c, x, y, w, h, r) {
    r = Math.min(r, h / 2, w / 2);
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  /* ---------------- 全局概览 ---------------- */
  function renderOverview() {
    if (!ovCtx) return;
    var tl = state.built;
    ovCtx.clearRect(0, 0, ovW, ovH);
    ovCtx.fillStyle = colors.surface2;
    ovCtx.fillRect(0, 0, ovW, ovH);
    if (!tl) return;
    var end = Math.max(1, tl.stats.endTime);
    var bins = Math.min(600, Math.max(80, Math.floor(ovW / 3)));
    var counts = new Float64Array(bins);
    var maxC = 0;
    var times = tl.events.t;
    for (var i = 0; i < times.length; i++) {
      var b = Math.min(bins - 1, Math.floor((times[i] / end) * bins));
      counts[b]++;
      if (counts[b] > maxC) maxC = counts[b];
    }
    var bw = ovW / bins;
    for (var k = 0; k < bins; k++) {
      if (!counts[k]) continue;
      var h = Math.max(1, (counts[k] / Math.max(1, maxC)) * (ovH - 10));
      ovCtx.fillStyle = colors.accent;
      ovCtx.globalAlpha = 0.55;
      ovCtx.fillRect(k * bw, ovH - 2 - h, Math.max(1, bw - 0.4), h);
    }
    ovCtx.globalAlpha = 1;
    // 视窗
    var vx = (state.view.from / end) * ovW;
    var vw = Math.max(2, (state.view.span / end) * ovW);
    ovCtx.fillStyle = colors.accentSoft;
    ovCtx.fillRect(vx, 0, Math.min(vw, ovW - vx), ovH);
    ovCtx.strokeStyle = colors.accent;
    ovCtx.lineWidth = 1;
    ovCtx.strokeRect(Math.round(vx) + 0.5, 0.5, Math.max(1, vw) - 1, ovH - 1);
    // 游标
    var cx = (state.cursor / end) * ovW;
    ovCtx.strokeStyle = colors.cursor;
    ovCtx.lineWidth = 1.5;
    ovCtx.beginPath();
    ovCtx.moveTo(cx + 0.5, 0);
    ovCtx.lineTo(cx + 0.5, ovH);
    ovCtx.stroke();
    ovCtx.fillStyle = colors.muted;
    ovCtx.font = '9.5px ui-monospace, Menlo, monospace';
    ovCtx.textBaseline = 'top';
    ovCtx.textAlign = 'left';
    ovCtx.fillText('0', 3, 2);
    ovCtx.textAlign = 'right';
    ovCtx.fillText(shortNum(end), ovW - 3, 2);
  }

  /* ---------------- 游标状态 ---------------- */
  function renderCursorState() {
    var tl = state.built;
    els.timeReadout.textContent = fmtInt(state.cursor);
    els.timeHuman.textContent = fmtDur(state.cursor);
    if (!tl) return;
    var st = E.stateAt(tl, state.cursor);
    if (st.playing) {
      els.statePlaying.textContent = st.playing.key;
      els.statePlaying.title = st.playing.rec.text;
      els.statePlaying.className = 'v hot';
      var pct = Math.min(100, ((state.cursor - st.playing.rec.start) / st.playing.rec.ms) * 100);
      els.segFill.style.width = pct + '%';
      els.segProgress.textContent = '片段 ' + (st.playing.rec.partIndex + 1) + '/' +
        tl.notes[st.playing.rec.noteId].recs.length + ' · 剩 ' + fmtDur(st.playing.remain) +
        ' · “' + st.playing.rec.text + '”';
    } else {
      els.statePlaying.textContent = '空闲';
      els.statePlaying.title = '';
      els.statePlaying.className = 'v';
      els.segFill.style.width = '0%';
      els.segProgress.textContent = '无播放中片段';
    }
    els.stateMuted.textContent = st.muted ? '是' : '否';
    els.stateMuted.className = 'v' + (st.muted ? ' muted-on' : '');
    els.stateWaiting.textContent = fmtInt(st.waitingTotal);
    els.stateNext.textContent = st.nextEvent === null ? '—' : fmtInt(st.nextEvent);
    els.stateEvent.textContent = 't = ' + fmtInt(state.cursor) + ' ms';

    // 待播列表
    var html = '';
    var items = st.waiting.slice(0, 14);
    for (var i = 0; i < items.length; i++) {
      var w = items[i];
      var n = tl.notes[w.noteId];
      html += '<li class="' + (i === 0 ? 'lead' : '') + '" data-note="' + n.id + '" title="' +
        esc('key ' + n.key + ' · 优先级 ' + n.priority + ' · 截止 ' + n.until + ' · 提交序号 ' + n.submit) + '">' +
        '<span class="idx">' + (i + 1) + '</span>' +
        '<span class="wk">' + esc(n.key) + '</span>' +
        '<span class="wm">P' + n.priority + ' · 余 ' + n.recs.length + '</span></li>';
    }
    els.waitList.innerHTML = html;
    els.waitEmpty.hidden = items.length > 0;
    els.waitList.hidden = items.length === 0;
    if (st.waitingTotal > items.length) {
      els.waitEmpty.hidden = false;
      els.waitEmpty.textContent = '另有 ' + fmtInt(st.waitingTotal - items.length) + ' 条等待中。';
    } else if (items.length === 0) {
      els.waitEmpty.textContent = '此刻没有等待中的通知。';
    }
    els.undoBtn.disabled = state.undo.length === 0;
  }

  /* ---------------- 通知详情 ---------------- */
  function renderDetail() {
    var tl = state.built;
    var panel = els.detailPanel;
    if (!tl) { panel.innerHTML = '<p class="detail-empty">尚未载入数据。</p>'; els.detailSub.textContent = '未选中'; return; }
    var noteId = state.selected;
    if (noteId < 0) {
      var st = E.stateAt(tl, state.cursor);
      noteId = st.playing ? st.playing.rec.noteId : -1;
    }
    if (noteId < 0) {
      panel.innerHTML = '<p class="detail-empty">点时间线里的通知条或待播项查看详情。</p>';
      els.detailSub.textContent = '未选中';
      return;
    }
    var nd = E.notificationAt(tl, noteId, state.cursor);
    if (!nd) { panel.innerHTML = '<p class="detail-empty">未找到该通知。</p>'; return; }
    els.detailSub.textContent = '通知 #' + noticeNumber(tl, noteId);
    var parts = '';
    var shownParts = nd.parts.length > 40 ? 40 : nd.parts.length;
    for (var i = 0; i < shownParts; i++) {
      var p = nd.parts[i];
      var cls = p.status === 'playing' ? 'playing' : p.status === 'done' ? 'done' : p.status === 'discarded' ? 'discarded' : '';
      var status;
      if (p.status === 'playing') status = '播放中 · 至 ' + fmtInt(p.end);
      else if (p.status === 'done') status = fmtInt(p.start) + ' – ' + fmtInt(p.end);
      else if (p.status === 'discarded') status = reasonName(p.reason) + ' @ ' + fmtInt(p.discardAt);
      else status = '未开播 · ' + p.ms + ' ms';
      parts += '<li class="' + cls + '">' +
        '<span class="pi">' + (i + 1) + '</span>' +
        '<span class="pt">' + esc(p.text) + '</span>' +
        '<span class="ps">' + esc(status) + '</span></li>';
    }
    var nowPlaying = false, nowPending = false;
    for (var pi = 0; pi < nd.parts.length; pi++) {
      if (nd.parts[pi].status === 'playing') nowPlaying = true;
      if (nd.parts[pi].status === 'pending') nowPending = true;
    }
    var pillCls = nowPlaying ? 'play' : nowPending ? 'pending' : 'done';
    var pillTxt = nowPlaying ? '播放中' : nowPending ? '待播' : '已结束';
    panel.innerHTML =
      '<div class="detail-head"><span class="dk">' + esc(nd.key) + '</span>' +
      '<span class="di">提交 @ ' + fmtInt(nd.submittedAt) + ' ms · 序 #' + nd.submit + '</span></div>' +
      '<div class="detail-meta">' +
      '<span class="pill ' + pillCls + '">' + pillTxt + '</span>' +
      '<span class="pill">优先级 ' + nd.priority + '</span>' +
      '<span class="pill">截止 ' + fmtInt(nd.until) + '</span>' +
      '<span class="pill">余 ' + countLeft(nd) + '</span>' +
      '</div>' +
      '<ul class="part-list">' + parts + '</ul>' +
      (nd.parts.length > shownParts ? '<p class="note-line">该通知共 ' + nd.parts.length + ' 段，只列前 ' + shownParts + ' 段。</p>' : '') +
      '<p class="note-line">片段状态按游标时刻 t = ' + fmtInt(state.cursor) + ' 计算。</p>';
  }

  function countLeft(nd) {
    var c = 0;
    for (var i = 0; i < nd.parts.length; i++) if (nd.parts[i].status === 'pending') c++;
    return c + ' 段';
  }
  function noticeNumber(tl, noteId) { return tl.notes[noteId].submit; }
  function reasonName(r) {
    if (r === 1) return '被替换';
    if (r === 2) return '取消';
    if (r === 3) return '过期';
    return '丢弃';
  }

  /* ---------------- 命令列表（虚拟滚动） ---------------- */
  function rebuildFilter() {
    var tl = state.built;
    var f = state.filter.trim().toLowerCase();
    var idx = [];
    if (tl) {
      for (var i = 0; i < tl.commands.length; i++) {
        var c = tl.commands[i];
        if (!f || (c.key && c.key.toLowerCase().indexOf(f) >= 0) || c.op.indexOf(f) >= 0) idx.push(i);
      }
    }
    state.filtered = idx;
  }

  function renderCommands() {
    var tl = state.built;
    var rowsEl = els.cmdRows;
    if (!tl) { rowsEl.innerHTML = '<div class="cmd-empty">暂无命令。</div>'; els.cmdSpacer.style.height = '0px'; return; }
    var list = state.filtered;
    if (!list.length) {
      rowsEl.innerHTML = '<div class="cmd-empty">没有匹配的命令。</div>';
      els.cmdSpacer.style.height = '40px';
      return;
    }
    var scroll = els.cmdScroll;
    var viewH = scroll.clientHeight || 330;
    var top = scroll.scrollTop;
    var startRow = Math.max(0, Math.floor(top / ROW_H) - 4);
    var endRow = Math.min(list.length, Math.ceil((top + viewH) / ROW_H) + 4);
    els.cmdSpacer.style.height = (list.length * ROW_H) + 'px';
    var html = '';
    for (var row = startRow; row < endRow; row++) {
      var ci = list[row];
      var c = tl.commands[ci];
      var isSel = ci === state.selectedCmd;
      var parts = c.op === 'put' ? c.parts.length : '';
      html += '<div class="cmd-row' + (isSel ? ' sel' : '') + '" style="top:' + (row * ROW_H) + 'px" data-ci="' + ci + '" role="row">' +
        '<span class="dim">' + (c.fileIndex + 1) + '</span>' +
        '<span>' + c.at + '</span>' +
        '<span class="op-' + c.op + '">' + c.op + '</span>' +
        '<span class="key">' + esc(c.key || '') + '</span>' +
        '<span class="dim">' + (c.op === 'put' ? c.priority : '') + '</span>' +
        '<span class="dim">' + (c.op === 'put' ? shortNum(c.until) : '') + '</span>' +
        '<span class="dim">' + parts + '</span>' +
        '</div>';
    }
    rowsEl.innerHTML = html;
  }

  /* ---------------- 编辑 ---------------- */
  function selectCommand(ci) {
    state.selectedCmd = ci;
    var tl = state.built;
    if (!tl || ci < 0 || ci >= tl.commands.length) {
      els.formTitle.textContent = '选择左侧命令开始编辑';
      els.formError.hidden = true;
      renderCommands();
      return;
    }
    var c = tl.commands[ci];
    els.edAt.value = c.at;
    els.edOp.value = c.op;
    els.edKey.value = c.key || '';
    els.edPriority.value = c.op === 'put' ? c.priority : '';
    els.edUntil.value = c.op === 'put' ? c.until : '';
    els.edParts.value = c.op === 'put' ? c.parts.map(function (p) {
      return '["' + p[0].replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '", ' + p[1] + ']';
    }).join('\n') : '';
    syncFormEnabled();
    els.formTitle.textContent = '编辑第 ' + (c.fileIndex + 1) + ' 条（' + c.op + '）';
    els.formError.hidden = true;
    renderCommands();
  }

  function syncFormEnabled() {
    var op = els.edOp.value;
    var put = op === 'put';
    els.edKey.disabled = !(put || op === 'cancel');
    els.edPriority.disabled = !put;
    els.edUntil.disabled = !put;
    els.edParts.disabled = !put;
  }

  function parseParts(text) {
    var lines = text.split('\n');
    var parts = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var v;
      try {
        v = JSON.parse(line);
      } catch (e) {
        return { error: '第 ' + (i + 1) + ' 行不是合法 JSON：' + e.message };
      }
      if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || !Number.isInteger(v[1])) {
        return { error: '第 ' + (i + 1) + ' 行应为 ["文字", 整数毫秒]' };
      }
      parts.push([v[0], v[1]]);
    }
    if (!parts.length) return { error: '至少需要一个片段' };
    return { parts: parts };
  }

  function applyEdit(ev) {
    ev.preventDefault();
    if (!state.built || state.selectedCmd < 0) return;
    els.formError.hidden = true;
    var snapRaw = state.raw;
    var snapCursor = state.cursor;
    var snapSelected = state.selected;
    var snapFrom = state.view.from;
    var snapSpan = state.view.span;
    var submitted = readFormEdit();
    if (!submitted) return;
    withBusy('apply', function () {
      doApplyEdit(submitted, snapRaw, snapCursor, snapSelected, snapFrom, snapSpan);
    });
  }

  function readFormEdit() {
    var c = state.built.commands[state.selectedCmd];
    var at = Number(els.edAt.value);
    if (!Number.isInteger(at) || at < 0 || at > MAX_DOMAIN) { failForm('at 必须是 0 到 1e12 的整数'); return null; }
    var op = els.edOp.value;
    var obj = { at: at, op: op };
    if (op === 'put') {
      var pr = Number(els.edPriority.value);
      var un = Number(els.edUntil.value);
      if (!Number.isInteger(pr) || pr < 0) { failForm('priority 必须是非负整数'); return null; }
      if (!Number.isInteger(un) || un < 0 || un > MAX_DOMAIN) { failForm('until 必须是 0 到 1e12 的整数'); return null; }
      if (!els.edKey.value) { failForm('put 需要 key'); return null; }
      var pp = parseParts(els.edParts.value);
      if (pp.error) { failForm(pp.error); return null; }
      obj.key = els.edKey.value;
      obj.priority = pr;
      obj.until = un;
      obj.parts = pp.parts;
    } else if (op === 'cancel') {
      if (!els.edKey.value) { failForm('cancel 需要 key'); return null; }
      obj.key = els.edKey.value;
    }
    return { obj: obj, filePos: c.fileIndex };
  }

  function doApplyEdit(edit, snapRaw, snapCursor, snapSelected, snapFrom, snapSpan) {
    var next = snapRaw.slice();
    next[edit.filePos] = edit.obj;
    var undoEntry = { raw: snapRaw, cursor: snapCursor, selected: snapSelected,
      viewFrom: snapFrom, viewSpan: snapSpan };
    state.undo.push(undoEntry);
    if (state.undo.length > 40) state.undo.shift();
    var keep = state.undo.slice();
    var ok = loadRaw(next, state.fileName, { quiet: true, keepUndo: true });
    state.undo = keep;
    if (!ok) {
      // 坏命令：保留旧结果与旧命令表，并就近提示
      state.undo.pop();
      state.raw = snapRaw;
      state.cursor = snapCursor;
      els.undoBtn.disabled = state.undo.length === 0;
      els.formError.textContent = '未应用，旧时间线保留。详见上方错误列表。';
      els.formError.hidden = false;
      renderCommands();
      return;
    }
    state.cursor = clampTime(snapCursor);
    setView(snapFrom, snapSpan);
    state.selectedCmd = -1;
    els.formTitle.textContent = '选择左侧命令开始编辑';
    renderAll();
    els.undoBtn.disabled = state.undo.length === 0;
    toast('已应用并重放，用时 ' + Math.round(state.built._lastMs || 0) + ' ms');
  }

  function failForm(msg) {
    els.formError.textContent = msg;
    els.formError.hidden = false;
    return false;
  }

  function undoEdit() {
    if (!state.undo.length) return;
    var snap = state.undo.pop();
    var keep = state.undo.slice();
    var ok = loadRaw(snap.raw, state.fileName, { quiet: true, keepUndo: true });
    state.undo = keep;
    if (ok) {
      state.cursor = clampTime(snap.cursor);
      state.selected = snap.selected;
      state.view.from = snap.viewFrom;
      state.view.span = snap.viewSpan;
      setView(snap.viewFrom, snap.viewSpan);
      renderAll();
      toast('已撤销一次改动');
    }
    els.undoBtn.disabled = state.undo.length === 0;
  }

  /* ---------------- 导出 ---------------- */
  function buildExport() {
    if (!state.built) return null;
    var ex = E.exportTimeline(state.built);
    ex.file = state.fileName;
    ex.generatedAt = new Date().toISOString();
    return ex;
  }

  function renderExportPreview() {
    var ex = buildExport();
    if (!ex) { els.exportPreview.textContent = '（无数据）'; els.exportMeta.textContent = '—'; return; }
    var discCount = 0;
    for (var di = 0; di < ex.segments.length; di++) if (ex.segments[di].discardReason) discCount++;
    var tail = ex.segments.slice(0, 10);
    var lines = tail.map(function (s) {
      return (s.key + ' #' + (s.partIndex + 1)).slice(0, 18).padEnd(18) +
        ' ' + (s.start == null ? '—' : s.start) + '–' + (s.end == null ? '—' : s.end) +
        '  ' + s.status + (s.discardReason ? ' ' + s.discardReason + '@' + s.discardAt : '');
    });
    els.exportPreview.textContent = lines.join('\n');
    els.exportMeta.textContent = fmtInt(ex.segments.length) + ' 段 · ' + fmtInt(discCount) + ' 段丢弃';
    state.lastExport = ex;
  }

  function download(filename, text, mime) {
    try {
      var blob = new Blob([text], { type: mime });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
      toast('已生成 ' + filename);
    } catch (e) {
      toast('无法下载：' + e.message + '，可改用复制');
    }
  }

  function exportJSON() {
    var ex = buildExport();
    if (!ex) return toast('没有可导出的数据');
    download('callout-timeline.json', JSON.stringify(ex, null, 2), 'application/json');
  }
  function exportCSV() {
    if (!state.built) return toast('没有可导出的数据');
    download('callout-timeline.csv', E.toCSV(state.built), 'text/csv');
  }
  function copyJSON() {
    var ex = buildExport();
    if (!ex) return toast('没有可导出的数据');
    var text = JSON.stringify(ex);
    var textarea = els.copyFallback;
    function fallback() {
      textarea.value = text;
      textarea.hidden = false;
      textarea.select();
      try {
        document.execCommand('copy');
        toast('已复制（兼容模式）');
      } catch (e) {
        toast('复制失败，请手动选择下方文本');
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('已复制 ' + fmtInt(ex.segments.length) + ' 段'); }, fallback);
    } else {
      fallback();
    }
  }

  /* ---------------- 一致性检查 ---------------- */
  function runCheck() {
    var tl = state.built;
    if (!tl) { els.checkOut.textContent = '没有数据'; return; }
    var problems = [];
    // 1 通道不重叠
    var lastEnd = -1;
    for (var i = 0; i < tl.started.length; i++) {
      var r = tl.started[i];
      if (r.start < lastEnd) problems.push('通道重叠于 ' + r.start);
      lastEnd = Math.max(lastEnd, r.end);
    }
    // 2 未在截止后开始
    for (var k = 0; k < tl.started.length; k++) {
      var rr = tl.started[k];
      if (rr.start >= tl.notes[rr.noteId].until) problems.push('片段在截止后开始 #' + rr.noteId);
      if (problems.length > 5) break;
    }
    // 3 计数守恒
    var done = 0, disc = 0;
    for (var m = 0; m < tl.records.length; m++) {
      if (tl.records[m].status === 'done') done++;
      if (tl.records[m].reason) disc++;
    }
    if (done + disc !== tl.records.length) problems.push('片段计数不守恒 ' + done + '+' + disc + '≠' + tl.records.length);
    // 4 跳转与暴力查询一致
    var end = Math.max(1, tl.stats.endTime);
    var samples = 12;
    for (var s = 0; s < samples && problems.length < 6; s++) {
      var t = Math.floor((s / samples) * end + (end / samples) * 0.37);
      t = Math.min(t, end);
      var st = E.stateAt(tl, t);
      var brute = bruteState(tl, t);
      if (st.waitingTotal !== brute.total) problems.push('t=' + t + ' 待播数 ' + st.waitingTotal + '≠' + brute.total);
      else {
        for (var q = 0; q < Math.min(8, brute.items.length); q++) {
          if (!st.waiting[q] || st.waiting[q].noteId !== brute.items[q].noteId) {
            problems.push('t=' + t + ' 待播顺序不一致');
            break;
          }
        }
      }
      var bp = brute.playing;
      var sp = st.playing ? st.playing.rec : null;
      if ((bp ? bp.idx : -1) !== (sp ? sp.idx : -1)) problems.push('t=' + t + ' 播放片段不一致');
    }
    // 5 重放确定性
    var again = E.normalize({ commands: state.raw });
    if (again.ok) {
      var tl2 = E.simulate(again.commands);
      var a = E.exportTimeline(tl).segments;
      var b = E.exportTimeline(tl2).segments;
      if (a.length !== b.length) problems.push('重放片段数不一致');
      else {
        for (var z = 0; z < a.length; z++) {
          if (a[z].start !== b[z].start || a[z].end !== b[z].end || a[z].discardAt !== b[z].discardAt) {
            problems.push('重放结果在片段 ' + z + ' 处不同');
            break;
          }
        }
      }
    }
    state.checkRun = true;
    if (!problems.length) {
      els.checkOut.textContent = '通过：通道、截止、计数、跳转、重放均一致';
      els.checkOut.className = 'check-out ok';
      toast('一致性检查通过');
    } else {
      els.checkOut.textContent = '发现 ' + problems.length + ' 项：' + problems.slice(0, 2).join('；');
      els.checkOut.className = 'check-out bad';
    }
  }

  function bruteState(tl, t) {
    var play = null;
    for (var i = 0; i < tl.started.length; i++) {
      var r = tl.started[i];
      if (r.start <= t && t < r.end) { play = r; break; }
      if (r.start > t) break;
    }
    var items = [];
    for (var k = 0; k < tl.waitIntervals.length; k++) {
      var w = tl.waitIntervals[k];
      if (w.from <= t && t < w.to) items.push(w);
    }
    items.sort(function (a, b) {
      return (b.priority - a.priority) || (a.until - b.until) || (a.submit - b.submit);
    });
    return { playing: play, total: items.length, items: items };
  }

  /* ---------------- 播放 ---------------- */
  function togglePlay() {
    if (state.playing) stopPlay();
    else startPlay();
  }
  function startPlay() {
    if (!state.built) return;
    if (state.cursor >= state.built.stats.endTime) state.cursor = 0;
    state.playing = true;
    playBase = performance.now();
    playCursor = state.cursor;
    els.playIcon.innerHTML = '<path d="M4.4 3.2h2.5v9.6H4.4zM9.1 3.2h2.5v9.6H9.1z"/>';
    els.playBtn.setAttribute('aria-label', '暂停');
    tickPlay();
  }
  function stopPlay() {
    state.playing = false;
    cancelAnimationFrame(playRaf);
    els.playIcon.innerHTML = '<path d="M5 3.1v9.8L12.9 8z"/>';
    els.playBtn.setAttribute('aria-label', '播放');
  }
  function tickPlay() {
    if (!state.playing) return;
    var now = performance.now();
    var adv = (now - playBase) * state.speed;
    var t = Math.floor(playCursor + adv);
    if (t >= state.built.stats.endTime) {
      setCursor(state.built.stats.endTime, true);
      stopPlay();
      return;
    }
    setCursor(t, true);
    playRaf = requestAnimationFrame(tickPlay);
  }
  function setCursor(t, allowBeyond) {
    state.cursor = clampTime(t, allowBeyond);
    if (state.follow) centerView(state.cursor);
    renderTimeline();
    renderOverview();
    renderCursorState();
    renderDetail();
  }
  function centerView(t) {
    if (t < state.view.from || t > viewEnd()) {
      setView(t - state.view.span / 2, state.view.span);
    }
  }

  /* ---------------- 交互 ---------------- */
  function bindCanvas() {
    var dragging = false;
    var dragMoved = false;
    var dragStartX = 0;
    var dragStartFrom = 0;
    var pointerDownTime = 0;

    canvas.addEventListener('pointerdown', function (e) {
      dragging = true;
      dragMoved = false;
      dragStartX = e.clientX;
      dragStartFrom = state.view.from;
      pointerDownTime = performance.now();
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dx = e.clientX - dragStartX;
      if (Math.abs(dx) > 3) dragMoved = true;
      if (dragMoved) {
        var plotW = plotWidth();
        var dt = (dx / plotW) * state.view.span;
        state.view.from = Math.max(0, Math.min(Math.max(0, state.built.stats.endTime - state.view.span), Math.round(dragStartFrom - dt)));
        els.followToggle.checked = false;
        state.follow = false;
        renderTimeline();
        renderOverview();
      }
    });
    canvas.addEventListener('pointerup', function (e) {
      if (!dragging) return;
      dragging = false;
      if (!dragMoved) {
        var rect = canvas.getBoundingClientRect();
        var x = e.clientX - rect.left;
        var y = e.clientY - rect.top;
          var plotX = PLOT_LEFT, plotW = plotWidth();
        if (x >= plotX && x <= plotX + plotW) {
          var t = Math.round(state.view.from + ((x - plotX) / plotW) * state.view.span);
          setCursor(t);
          hitTest(x, y);
        }
      }
    });
    canvas.addEventListener('wheel', function (e) {
      if (!state.built) return;
      e.preventDefault();
      var rect = canvas.getBoundingClientRect();
      var x = e.clientX - rect.left;
      var frac = Math.max(0, Math.min(1, (x - PLOT_LEFT) / plotWidth()));
      var anchor = state.view.from + frac * state.view.span;
      var factor = e.deltaY > 0 ? 1.22 : 1 / 1.22;
      var newSpan = Math.max(20, Math.min(MAX_DOMAIN, state.view.span * factor));
      setView(Math.round(anchor - frac * newSpan), newSpan);
      els.followToggle.checked = false;
      state.follow = false;
      renderTimeline();
      renderOverview();
    }, { passive: false });

    canvas.addEventListener('dblclick', function (e) {
      var rect = canvas.getBoundingClientRect();
      fitView();
    });
  }

  function hitTest(x, y) {
    var tl = state.built;
    if (!tl) return;
    var plotTop = 36;
    var plotBottom = cssH - 22;
    var laneAreaTop = plotTop + 34;
    if (y < laneAreaTop - 26) return;
    var layout = laneRows(tl, state.view.from, viewEnd());
    var laneH = Math.min(LANE_H, Math.max(40, plotBottom - laneAreaTop) / Math.max(1, layout.laneCount));
    var lane = Math.floor((y - laneAreaTop) / laneH);
    // 播放通道：按片段命中
    if (y < laneAreaTop) {
      var plotX0 = PLOT_LEFT, plotW0 = plotWidth();
      var t0 = state.view.from + ((x - plotX0) / plotW0) * state.view.span;
      var seg = null;
      var vis = visibleSegments(tl, state.view.from, viewEnd());
      for (var si = 0; si < vis.length; si++) {
        if (vis[si].start <= t0 && t0 < vis[si].end) { seg = vis[si]; break; }
      }
      if (seg) {
        state.selected = seg.noteId;
        setCursor(seg.start);
        renderTimeline();
        renderDetail();
        focusCmdOfNote(tl.notes[seg.noteId]);
      }
      return;
    }
    // 找该泳道上 x 对应的行
    var plotX = PLOT_LEFT, plotW = plotWidth();
    var t = state.view.from + ((x - plotX) / plotW) * state.view.span;
    var best = null, bestD = Infinity;
    for (var i = 0; i < layout.rows.length; i++) {
      var r = layout.rows[i];
      if (r.lane !== lane) continue;
      if (t < r.from - state.view.span * 0.002 || t > r.to) continue;
      var d = Math.abs((r.from + r.to) / 2 - t);
      if (d < bestD) { bestD = d; best = r; }
    }
    if (best) {
      state.selected = best.note.id;
      renderTimeline();
      renderDetail();
      focusCmdOfNote(best.note);
    }
  }

  function focusCmdOfNote(note) {
    var tl = state.built;
    var target = -1;
    if (note.cmdIndex >= 0 && tl.commands[note.cmdIndex] &&
        tl.commands[note.cmdIndex].op === 'put' && tl.commands[note.cmdIndex].key === note.key) {
      target = note.cmdIndex;
    }
    if (target < 0) {
      // 退回到按 key 与提交时刻匹配；同刻同键取文件位置最靠后的那条
      for (var i = tl.commands.length - 1; i >= 0; i--) {
        var c = tl.commands[i];
        if (c.op === 'put' && c.key === note.key && c.at === note.at) { target = i; break; }
      }
    }
    if (target >= 0) {
      selectCommand(target);
      scrollCmdIntoView(target);
    }
  }

  function scrollCmdIntoView(ci) {
    var pos = state.filtered.indexOf(ci);
    if (pos < 0) { state.filter = ''; els.filterInput.value = ''; rebuildFilter(); pos = state.filtered.indexOf(ci); }
    if (pos >= 0) {
      els.cmdScroll.scrollTop = Math.max(0, pos * ROW_H - 60);
      renderCommands();
    }
  }

  function fitView() {
    if (!state.built) return;
    state.view.from = 0;
    state.view.span = Math.max(20, state.built.stats.endTime || 20);
    setView(0, state.view.span);
    state.follow = false;
    els.followToggle.checked = false;
    renderTimeline();
    renderOverview();
  }

  function zoom(factor) {
    if (!state.built) return;
    var center = state.view.from + state.view.span / 2;
    var ns = Math.max(20, Math.min(MAX_DOMAIN, state.view.span * factor));
    setView(center - ns / 2, ns);
    renderTimeline();
    renderOverview();
  }

  function stepEvent(dir) {
    if (!state.built) return;
    var t = dir > 0 ? E.nextEventTime(state.built, state.cursor) : E.prevEventTime(state.built, state.cursor);
    if (t === null) {
      t = dir > 0 ? state.built.stats.endTime : 0;
    }
    setCursor(t);
  }

  function jumpTo() {
    var v = els.jumpInput.value.trim();
    if (!/^\d+$/.test(v)) {
      els.jumpInput.classList.add('invalid');
      toast('请输入 0 到 1e12 之间的整数毫秒');
      return;
    }
    var t = Number(v);
    if (!Number.isSafeInteger(t) || t < 0 || t > MAX_DOMAIN) {
      els.jumpInput.classList.add('invalid');
      toast('时间超出 0 – 1e12');
      return;
    }
    els.jumpInput.classList.remove('invalid');
    var end = state.built ? state.built.stats.endTime : t;
    if (state.built && t > end) {
      toast('该时刻晚于时间线末尾 ' + fmtInt(end) + ' ms，游标停在末尾');
      t = end;
    }
    if (state.built && state.view.span > end / 8 && end > 0) {
      state.view.span = Math.max(20, end / 8);
    }
    setView(t - state.view.span / 2, state.view.span);
    state.follow = false;
    els.followToggle.checked = false;
    setCursor(t);
  }

  /* ---------------- 绑定 ---------------- */
  function bind() {
    var ids = ['statCommands', 'statParts', 'statNotes', 'statSpan', 'fileNote', 'alertBar', 'alertTitle',
      'alertSub', 'alertList', 'windowLabel', 'timeReadout', 'timeHuman', 'prevEventBtn', 'playBtn',
      'playIcon', 'nextEventBtn', 'jumpInput', 'jumpBtn', 'jumpEndBtn', 'fitBtn', 'zoomOutBtn',
      'zoomInBtn', 'zoomLabel', 'followToggle', 'speedSelect', 'stateEvent', 'statePlaying',
      'stateMuted', 'stateWaiting', 'stateNext', 'segFill', 'segProgress', 'waitList', 'waitEmpty',
      'detailSub', 'detailPanel', 'keySearch', 'keySearchBtn', 'cmdCountLabel', 'filterInput',
      'undoBtn', 'cmdTable', 'cmdScroll', 'cmdSpacer', 'cmdRows', 'cmdForm', 'formTitle',
      'formError', 'edAt', 'edOp', 'edKey', 'edPriority', 'edUntil', 'edParts', 'applyBtn',
      'formResetBtn', 'exportMeta', 'exportPreview', 'copyFallback', 'exportJsonBtn2',
      'exportCsvBtn2', 'copyJsonBtn', 'checkBtn', 'checkOut', 'toast', 'dropVeil', 'fileInput',
      'sampleBtn', 'exportJsonBtn', 'exportCsvBtn', 'copyBtn'];
    ids.forEach(function (id) { els[id] = $(id); });
    els.exportMeta = $('exportMeta');
    els.exportMeta.textContent = '—';

    $('fileInput').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      handleFile(f);
      e.target.value = '';
    });
    $('sampleBtn').addEventListener('click', loadSample);
    $('demoBtn').addEventListener('click', function () {
      if (loadRaw(deepCopy(DEMO), '演示 · 抢占/替换/取消/静音/过期')) {
        fitView();
        state.cursor = 0;
        setCursor(0);
      }
    });
    $('exportJsonBtn').addEventListener('click', exportJSON);
    $('exportCsvBtn').addEventListener('click', exportCSV);
    $('copyBtn').addEventListener('click', copyJSON);
    $('exportJsonBtn2').addEventListener('click', exportJSON);
    $('exportCsvBtn2').addEventListener('click', exportCSV);
    $('copyJsonBtn').addEventListener('click', copyJSON);
    $('checkBtn').addEventListener('click', runCheck);

    $('prevEventBtn').addEventListener('click', function () { stepEvent(-1); });
    $('nextEventBtn').addEventListener('click', function () { stepEvent(1); });
    $('playBtn').addEventListener('click', togglePlay);
    $('jumpBtn').addEventListener('click', jumpTo);
    $('jumpInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') jumpTo(); });
    $('jumpEndBtn').addEventListener('click', function () {
      if (!state.built) return;
      setCursor(state.built.stats.endTime);
    });
    $('fitBtn').addEventListener('click', fitView);
    $('zoomInBtn').addEventListener('click', function () { zoom(1 / 1.6); });
    $('zoomOutBtn').addEventListener('click', function () { zoom(1.6); });
    $('followToggle').addEventListener('change', function (e) {
      state.follow = e.target.checked;
      if (state.follow) centerView(state.cursor);
    });
    $('speedSelect').addEventListener('change', function (e) {
      state.speed = Number(e.target.value) || 1;
    });

    $('waitList').addEventListener('click', function (e) {
      var li = e.target.closest('[data-note]');
      if (!li) return;
      state.selected = Number(li.getAttribute('data-note'));
      renderTimeline();
      renderDetail();
      var tl = state.built;
      if (tl) focusCmdOfNote(tl.notes[state.selected]);
    });

    $('keySearchBtn').addEventListener('click', function () {
      var q = $('keySearch').value;
      if (!state.built || !q) return;
      var best = -1;
      for (var i = state.built.notes.length - 1; i >= 0; i--) {
        if (state.built.notes[i].key === q) { best = i; break; }
      }
      if (best < 0) { toast('没有 key 为 “' + q + '” 的通知'); return; }
      state.selected = best;
      renderTimeline();
      renderDetail();
      focusCmdOfNote(state.built.notes[best]);
    });
    $('keySearch').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') $('keySearchBtn').click();
    });

    $('filterInput').addEventListener('input', function (e) {
      state.filter = e.target.value;
      rebuildFilter();
      els.cmdScroll.scrollTop = 0;
      renderCommands();
    });

    els.cmdRows.addEventListener('click', function (e) {
      var row = e.target.closest('[data-ci]');
      if (!row) return;
      selectCommand(Number(row.getAttribute('data-ci')));
    });
    els.cmdScroll.addEventListener('scroll', function () { renderCommands(); });

    els.cmdForm.addEventListener('submit', applyEdit);
    els.edOp.addEventListener('change', syncFormEnabled);
    $('formResetBtn').addEventListener('click', function () {
      if (state.selectedCmd >= 0) selectCommand(state.selectedCmd);
    });
    $('undoBtn').addEventListener('click', undoEdit);

    document.addEventListener('keydown', function (e) {
      var tag = (e.target.tagName || '').toLowerCase();
      var editing = tag === 'input' || tag === 'textarea' || tag === 'select';
      if (e.key === ' ' && !editing) { e.preventDefault(); togglePlay(); }
      else if (e.key === 'ArrowRight' && !editing) { e.preventDefault(); stepEvent(1); }
      else if (e.key === 'ArrowLeft' && !editing) { e.preventDefault(); stepEvent(-1); }
      else if ((e.key === '=' || e.key === '+') && !editing) { e.preventDefault(); zoom(1 / 1.6); }
      else if (e.key === '-' && !editing) { e.preventDefault(); zoom(1.6); }
      else if (e.key === 'Home' && !editing) { e.preventDefault(); setCursor(0); }
      else if (e.key === 'End' && !editing) { e.preventDefault(); setCursor(state.built ? state.built.stats.endTime : 0); }
    });

    // 概览条：单击或拖动定位游标
    var ovDrag = false;
    function ovSeek(e) {
      if (!state.built) return;
      var rect = ovCanvas.getBoundingClientRect();
      var f = Math.max(0, Math.min(1, (e.clientX - rect.left) / ovW));
      var t = Math.round(f * state.built.stats.endTime);
      setView(t - state.view.span / 2, state.view.span);
      setCursor(t);
    }
    $('overview').addEventListener('pointerdown', function (e) {
      ovDrag = true;
      ovCanvas.setPointerCapture(e.pointerId);
      ovSeek(e);
    });
    $('overview').addEventListener('pointermove', function (e) { if (ovDrag) ovSeek(e); });
    $('overview').addEventListener('pointerup', function () { ovDrag = false; });
    $('overview').addEventListener('pointercancel', function () { ovDrag = false; });

    // 拖放
    var dragDepth = 0;
    window.addEventListener('dragenter', function (e) {
      e.preventDefault();
      dragDepth++;
      els.dropVeil.hidden = false;
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function () {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) els.dropVeil.hidden = true;
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
      dragDepth = 0;
      els.dropVeil.hidden = true;
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });

    // 主题变化重取颜色
    var mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
    if (mq && mq.addEventListener) {
      mq.addEventListener('change', function () { readColors(); renderTimeline(); renderOverview(); });
    }

    var resizeTimer = 0;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        resizeCanvas();
        renderTimeline();
        renderOverview();
      }, 80);
    });
  }

  function updateZoomLabel() {
    els.zoomLabel.textContent = fmtDur(state.view.span);
  }

  /* ---------------- 启动 ---------------- */
  function init() {
    bind();
    readColors();
    resizeCanvas();
    bindCanvas();
    // 保留 zoom 标签在每个渲染循环后更新
    var orig = renderTimeline;
    renderTimeline = function () { orig(); updateZoomLabel(); };
    loadSample();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
