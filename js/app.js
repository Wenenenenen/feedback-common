/*!
 * ReturnMix Desk —— 耳返混音台 UI 接线。
 * 混音口径全部在 js/mixer.js（与 Node 测试共用）；本文件只负责状态、渲染、
 * Web Audio 试听、ZIP/文件导入与 WAV 下载。
 * 对外稳定钩子：window.ReturnMixDesk（也别名 window.MixDesk）。
 */
(function () {
  'use strict';

  var Mix = window.ReturnMix;
  var ReturnZip = window.ReturnZip;

  // 24 路发送的区分色（与图例、路由圆点、曲线一致）
  var PALETTE = [
    '#38bdf8', '#fbbf24', '#34d399', '#a78bfa', '#fb7185', '#fb923c',
    '#22d3ee', '#e879f9', '#a3e635', '#f472b6', '#60a5fa', '#facc15',
    '#2dd4bf', '#c084fc', '#fdba74', '#4ade80', '#f87171', '#818cf8',
    '#5eead4', '#eab308', '#7dd3fc', '#d8b4fe', '#bef264', '#fda4af'
  ];

  // ---------------------------------------------------------------- DOM 工具
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function sendColor(index) { return PALETTE[index % PALETTE.length]; }
  function formatTC(n) {
    var ms = Math.round(n * 1000 / 48000);
    var mm = Math.floor(ms / 60000);
    var ss = Math.floor(ms / 1000) % 60;
    var mmm = ms % 1000;
    function p2(x) { return String(x).padStart(2, '0'); }
    function p3(x) { return String(x).padStart(3, '0'); }
    return p2(mm) + ':' + p2(ss) + '.' + p3(mmm);
  }
  function formatMult(g) {
    var s = (g / 256).toFixed(4).replace(/\.?0+$/, '');
    return s === '-0' ? '0' : s;
  }
  function signedClass(v) { return v > 0 ? 'num-pos' : (v < 0 ? 'num-neg' : 'num-zero'); }
  function b64ToBytes(b64) {
    var bin = atob(b64);
    var u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  // ---------------------------------------------------------------- 状态
  var desk = null;
  var currentReturnId = null;
  var frame = 0;                 // 审计/查询帧
  var range = { start: 0, end: 0 };
  var fullCache = new Map();     // returnId -> Int16Array 整段
  var tabEls = new Map();

  var waveCanvas = $('waveCanvas');
  var gainCanvas = $('gainCanvas');
  var waveBase = null;           // 波形离屏底图（按 返送+尺寸 缓存）
  var waveDrag = null;
  var resizeScheduled = false;

  var audioCtx = null;
  var activeSource = null;
  var playToken = 0;
  var rafId = 0;
  var audio = { playing: false, playback: null, playhead: null };
  var lastAuditUi = 0;

  // ---------------------------------------------------------------- 提示
  function setStatus(msg) { $('statusBar').textContent = msg; }
  function showError(msg) {
    $('errorText').textContent = msg;
    $('errorBanner').hidden = false;
    setStatus('出错：' + msg);
  }
  function hideError() { $('errorBanner').hidden = true; }
  function setExportStatus(msg, kind) {
    var el = $('exportStatus');
    el.textContent = msg;
    el.className = 'export-status' + (kind ? ' ' + kind : '');
  }
  function setPlayState(text, live) {
    var el = $('playState');
    el.textContent = text;
    el.className = 'play-state' + (live ? ' live' : '');
  }

  // ---------------------------------------------------------------- 案例载入
  function loadCase(spec, files, label) {
    var newDesk = Mix.loadPackage(spec, files); // 校验/解析失败会抛错
    stopPlayback();
    desk = newDesk;
    currentReturnId = desk.returns[0].id;
    frame = 0;
    range = { start: 0, end: desk.frames };
    fullCache.clear();
    waveBase = null;
    tabEls.clear();
    $('caseBadge').textContent = label;
    $('caseBadge').title = label;
    hideError();
    renderAll();
    document.documentElement.dataset.mixDeskReady = '1';
    window.__MixDeskReady = true;
    setStatus('已载入「' + label + '」：' + desk.frames.toLocaleString() + ' 帧（' +
      (desk.frames / 48000).toFixed(3) + 's）· ' + desk.sources.length + ' 源轨 / ' +
      desk.sends.length + ' 发送 / ' + desk.returns.length + ' 耳返 / ' +
      desk.annotations.length + ' 条改动 · 48kHz 单声道 PCM16');
  }

  async function importZipFile(file) {
    var buf = await file.arrayBuffer();
    var entries = await ReturnZip.readEntries(buf);
    var jsonEntry = entries.find(function (e) { return /(^|\/)case\.json$/i.test(e.name); });
    if (!jsonEntry) throw new Error('ZIP 内未找到 case.json');
    var spec = JSON.parse(new TextDecoder('utf-8').decode(jsonEntry.data));
    var files = {};
    entries.forEach(function (e) {
      if (/\.wav$/i.test(e.name)) files[e.name] = e.data;
    });
    loadCase(spec, files, 'ZIP · ' + file.name);
  }

  async function importFiles(fileList) {
    var arr = Array.prototype.slice.call(fileList);
    var jsonFile = arr.find(function (f) { return /(^|\/)case\.json$/i.test(f.name); });
    if (!jsonFile) throw new Error('请选择 case.json（可同时选择同目录 WAV）');
    var spec = JSON.parse(await jsonFile.text());
    var files = {};
    for (var i = 0; i < arr.length; i++) {
      var f = arr[i];
      if (/\.wav$/i.test(f.name)) files[f.name] = new Uint8Array(await f.arrayBuffer());
    }
    loadCase(spec, files, '文件 · ' + jsonFile.name);
  }

  // ---------------------------------------------------------------- 渲染：耳返
  function renderReturnTabs() {
    var wrap = $('returnTabs');
    wrap.innerHTML = '';
    tabEls.clear();
    desk.returns.forEach(function (r) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'return-tab';
      b.setAttribute('role', 'tab');
      b.dataset.return = r.id;
      b.setAttribute('aria-selected', r.id === currentReturnId ? 'true' : 'false');
      b.innerHTML =
        '<span><span class="rt-id">' + esc(r.id) + '</span>' +
        '<span class="rt-sub">' + (r.omit.length ? '排除源：' + esc(r.omit.join('、')) : '不排除任何源（节目总线）') + '</span></span>' +
        '<span class="rt-out">—</span>';
      b.addEventListener('click', function () { selectReturn(r.id); });
      wrap.appendChild(b);
      tabEls.set(r.id, b);
    });
  }

  function updateReturnTabValues(audit) {
    audit.returns.forEach(function (rr) {
      var b = tabEls.get(rr.id);
      if (!b) return;
      var out = b.querySelector('.rt-out');
      out.textContent = rr.output;
      out.classList.toggle('clipped', rr.clipped);
    });
  }

  function renderReturnInfo() {
    var r = desk.getReturn(currentReturnId);
    var excludedSends = desk.sends.filter(function (s) { return r.omitSet.has(s.source); });
    var includedSends = desk.sends.filter(function (s) { return !r.omitSet.has(s.source); });
    var html = '<div>当前耳返 <code style="font-family:var(--mono);color:var(--cyan)">' + esc(r.id) +
      '</code> 的 mix-minus 规则：</div><div class="chip-row">';
    if (r.omit.length === 0) {
      html += '<span class="chip chip-include">全部源进入（无排除）</span>';
    } else {
      r.omit.forEach(function (sid) {
        var n = desk.sends.filter(function (s) { return s.source === sid; }).length;
        html += '<span class="chip chip-exclude">排除源 ' + esc(sid) + '（' + n + ' 路同源发送全部剔除）</span>';
      });
    }
    html += '</div><div class="chip-row">';
    includedSends.forEach(function (s) {
      html += '<span class="chip chip-include" style="border-color:' + sendColor(desk.sends.indexOf(s)) + '55;color:' + sendColor(desk.sends.indexOf(s)) + '">● ' + esc(s.id) + '</span>';
    });
    excludedSends.forEach(function (s) {
      html += '<span class="chip chip-exclude">✕ ' + esc(s.id) + '</span>';
    });
    html += '</div>';
    $('returnInfo').innerHTML = html;
  }

  function selectReturn(id) {
    if (!desk || id === currentReturnId) return;
    currentReturnId = id;
    tabEls.forEach(function (b, rid) { b.setAttribute('aria-selected', rid === id ? 'true' : 'false'); });
    waveBase = null;
    stopPlayback();
    renderReturnInfo();
    renderAudit(); // 内部会渲染返送汇总、本帧输出条并更新标签数值
    paintWave();
    drawGainChart();
    setStatus('已切换耳返：' + id);
  }

  // ---------------------------------------------------------------- 渲染：路由 / 事件
  function renderRouteList() {
    var wrap = $('routeList');
    wrap.innerHTML = '';
    desk.sources.forEach(function (src) {
      var sends = desk.sends.filter(function (s) { return s.source === src.id; });
      var block = document.createElement('div');
      block.className = 'route-source';
      var head = '<div class="route-source-head">' +
        '<span class="src-icon" aria-hidden="true">🎙</span>' +
        '<span class="src-id">' + esc(src.id) + '</span>' +
        '<span class="src-meta">delay ' + src.delay + ' · ' + src.samples.length.toLocaleString() + ' 样本</span></div>';
      var rows = sends.map(function (s) {
        var idx = desk.sends.indexOf(s);
        var c = sendColor(idx);
        return '<div class="route-send">' +
          '<span class="dot" style="background:' + c + ';color:' + c + '"></span>' +
          '<span class="send-id">' + esc(s.id) + '</span>' +
          '<span class="send-arrow">→</span><span class="text-cell" style="color:var(--text-dim)">' + esc(s.source) + '</span>' +
          '<span class="send-gain">Q8 ' + s.gain + ' · ×' + formatMult(s.gain) + '</span></div>';
      }).join('');
      block.innerHTML = head + '<div class="route-sends">' + rows + '</div>';
      wrap.appendChild(block);
    });
  }

  function renderEventsTable() {
    var body = $('eventsBody');
    var anns = desk.annotations;
    var CAP = 300, EDGE = 150;
    var rowsHtml = [];
    function rowHtml(a) {
      var targetCls = signedClass(a.target);
      var status;
      if (a.kept) {
        var sub = a.segment ? '<div class="cell-sub">起帧接旧值 g₀=' + a.segment.g0 + '</div>' : '';
        status = '<span class="badge tag-ok">末条生效</span>' + sub;
      } else {
        status = '<span class="badge">同帧末条覆盖</span>';
      }
      return '<tr class="' + (a.kept ? 'row-kept' : 'row-dropped') + '">' +
        '<td>' + (a.fileIndex + 1) + '</td>' +
        '<td title="' + formatTC(a.frame) + '">' + a.frame.toLocaleString() + '</td>' +
        '<td><span style="color:' + sendColor(desk.sends.findIndex(function (s) { return s.id === a.send; })) + '">●</span> ' + esc(a.send) + '</td>' +
        '<td class="' + targetCls + '">' + a.target + '</td>' +
        '<td>' + (a.length === 0 ? '0 <span style="color:var(--text-faint)">(瞬切)</span>' : a.length.toLocaleString()) + '</td>' +
        '<td>' + status + '</td></tr>';
    }
    if (anns.length <= CAP) {
      anns.forEach(function (a) { rowsHtml.push(rowHtml(a)); });
      $('eventsNote').textContent = '共 ' + anns.length + ' 条改动；同帧同发送只取文件末条，新渐变从旧曲线在当帧的值接上。';
    } else {
      for (var i = 0; i < EDGE; i++) rowsHtml.push(rowHtml(anns[i]));
      rowsHtml.push('<tr><td colspan="6" style="text-align:center;color:var(--text-faint);font-family:var(--sans)">… 中间 ' +
        (anns.length - EDGE * 2).toLocaleString() + ' 条省略（曲线仍按全部 ' + anns.length + ' 条精确构建）…</td></tr>');
      for (var j = anns.length - EDGE; j < anns.length; j++) rowsHtml.push(rowHtml(anns[j]));
      $('eventsNote').textContent = '共 ' + anns.length.toLocaleString() + ' 条改动（60 秒 / 2 万次规模）；表格仅展示首尾各 ' + EDGE + ' 条。';
    }
    body.innerHTML = rowsHtml.join('');
  }

  // ---------------------------------------------------------------- 渲染：审计
  function renderAudit() {
    if (!desk) return;
    var audit = desk.frameAudit(frame);
    $('auditFrameTitle').textContent = '帧 ' + frame + ' / ' + desk.frames + ' · ' + formatTC(frame);

    $('sourceAuditBody').innerHTML = audit.sources.map(function (s) {
      return '<tr>' +
        '<td style="color:var(--violet);font-weight:700">' + esc(s.id) + '</td>' +
        '<td>' + s.delay + '</td>' +
        '<td>' + s.sourceIndex + '</td>' +
        '<td class="' + signedClass(s.sample) + '">' + s.sample + '</td>' +
        '<td>' + (s.outOfRange ? '<span class="badge tag-oob">轨外补零</span>' : '<span class="badge tag-ok">轨内取样</span>') + '</td>' +
        '</tr>';
    }).join('');

    $('sendAuditBody').innerHTML = audit.sends.map(function (row) {
      var idx = desk.sends.findIndex(function (s) { return s.id === row.id; });
      return '<tr>' +
        '<td><span style="color:' + sendColor(idx) + '">●</span> ' + esc(row.id) + '</td>' +
        '<td class="text-cell" style="color:var(--text-dim)">' + esc(row.source) + '</td>' +
        '<td class="' + signedClass(row.gain) + '">' + row.gain + '</td>' +
        '<td style="color:var(--amber)">×' + formatMult(row.gain) + '</td>' +
        '<td>' + row.sourceIndex + (row.outOfRange ? ' <span class="badge tag-oob">0</span>' : '') + '</td>' +
        '<td class="' + signedClass(row.sample) + '">' + row.sample + '</td>' +
        '<td class="' + signedClass(row.product) + '">' + row.product.toLocaleString() + '</td>' +
        '</tr>';
    }).join('');

    renderReturnAudit(audit);
    renderReturnStrip(audit);
    updateReturnTabValues(audit);
  }

  function renderReturnAudit(audit) {
    var rr = audit.returns.find(function (x) { return x.id === currentReturnId; });
    var sendById = new Map(audit.sends.map(function (s) { return [s.id, s]; }));
    var sendsHtml = audit.sends.map(function (row) {
      var idx = desk.sends.findIndex(function (s) { return s.id === row.id; });
      var c = sendColor(idx);
      if (rr.includedSends.indexOf(row.id) >= 0) {
        return '<div class="ra-send-line">' +
          '<span class="legend-line" style="background:' + c + ';width:12px;height:3px;align-self:center"></span>' +
          '<span class="rs-name">' + esc(row.id) + '</span>' +
          '<span class="rs-calc">' + row.gain + ' × ' + row.sample + ' = ' + row.product + '</span></div>';
      }
      return '<div class="ra-send-line excluded">' +
        '<span class="legend-line" style="background:var(--red);width:12px;height:3px;align-self:center"></span>' +
        '<span class="rs-name">' + esc(row.id) + '</span>' +
        '<span class="rs-calc">已排除（源 ' + esc(row.source) + ' 在 omit）</span></div>';
    }).join('');

    var clipBadge = rr.clipped ? '<span class="badge tag-clip">超出 int16，已限幅</span>' : '<span class="badge tag-ok">未限幅</span>';
    $('returnAuditTitle').textContent = '返送汇总 · ' + currentReturnId + '（仅当前选中耳返做一次舍入+限幅）';
    $('returnAudit').innerHTML =
      '<div class="ra-card is-active">' +
      '<div class="ra-head"><span class="ra-id">' + esc(rr.id) + '</span>' +
      rr.omit.map(function (sid) { return '<span class="chip chip-exclude">omit ' + esc(sid) + '</span>'; }).join('') +
      (rr.omit.length === 0 ? '<span class="chip chip-include">omit 为空</span>' : '') +
      '<span class="ra-output ' + (rr.clipped ? 'clipped' : '') + '">' + rr.output + '</span>' +
      clipBadge + '</div>' +
      '<div class="ra-sends">' + sendsHtml + '</div>' +
      '<div class="ra-math">' +
      mathRow('整数乘积求和 Σ', rr.acc.toLocaleString()) +
      mathRow('只除一次 256', '(' + rr.acc + ') / 256 = ' + (rr.acc / 256).toFixed(4)) +
      mathRow('半格远离零舍入', String(rr.rounded)) +
      mathRow('钳到 [-32768, 32767]', String(rr.output)) +
      '</div></div>';
  }

  function mathRow(k, v) {
    return '<div class="math-row"><span class="math-k">' + k + '</span><span class="math-v">' + esc(v) + '</span></div>';
  }

  function renderReturnStrip(audit) {
    var wrap = $('returnStrip');
    wrap.innerHTML = '';
    audit.returns.forEach(function (rr) {
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'strip-card';
      card.setAttribute('aria-pressed', rr.id === currentReturnId ? 'true' : 'false');
      var v = rr.output;
      var pct = clamp(v / 32768, -1, 1) * 50; // 相对中点的百分比偏移
      var left = v >= 0 ? 50 : 50 + pct;
      var width = Math.abs(pct);
      var color = rr.clipped ? 'var(--red)' : 'var(--cyan)';
      card.innerHTML =
        '<div class="strip-top"><span class="strip-id">' + esc(rr.id) + '</span>' +
        '<span class="strip-val ' + (rr.clipped ? 'clipped' : '') + '">' + v + (rr.clipped ? ' ▲' : '') + '</span></div>' +
        '<div class="strip-track"><span class="strip-zero"></span>' +
        '<span class="strip-fill" style="left:' + left + '%;width:' + width + '%;background:' + color + '"></span></div>';
      card.addEventListener('click', function () { selectReturn(rr.id); });
      wrap.appendChild(card);
    });
  }

  // ---------------------------------------------------------------- 控件同步
  function syncFrameControls() {
    $('frameInput').value = frame;
    var sl = $('frameSlider');
    sl.max = desk.frames - 1;
    sl.value = frame;
    $('frameTimecode').textContent = formatTC(frame);
  }
  function syncRangeInputs() {
    $('rangeStart').value = range.start;
    $('rangeEnd').value = range.end;
    updateRangeDuration();
  }
  function updateRangeDuration() {
    var len = Math.max(0, range.end - range.start);
    $('rangeDuration').textContent = len.toLocaleString() + ' 帧 · ' + (len / 48000).toFixed(3) + ' s';
  }
  function setFrame(n) {
    if (!desk) return;
    frame = clamp(Math.round(Number(n) || 0), 0, desk.frames - 1);
    syncFrameControls();
    renderAudit();
    paintWave();
    drawGainChart();
  }

  // ---------------------------------------------------------------- Canvas 几何
  function canvasGeom(c) {
    var rect = c.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    var w = Math.max(60, rect.width), h = Math.max(40, rect.height);
    var bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (c.width !== bw || c.height !== bh) { c.width = bw; c.height = bh; }
    return { w: w, h: h, dpr: dpr };
  }

  function getFullMix(rid) {
    if (!fullCache.has(rid)) fullCache.set(rid, desk.renderAll(rid));
    return fullCache.get(rid);
  }

  // ---------------------------------------------------------------- 波形
  function buildWaveBase(rid, w, h, dpr) {
    var key = rid + '@' + Math.round(w) + 'x' + Math.round(h) + '@' + dpr;
    if (waveBase && waveBase.key === key) return waveBase;
    var samples = getFullMix(rid);
    var N = samples.length;
    var off = document.createElement('canvas');
    off.width = Math.round(w * dpr);
    off.height = Math.round(h * dpr);
    var ctx = off.getContext('2d');
    var W = off.width, H = off.height;
    ctx.fillStyle = '#080d18';
    ctx.fillRect(0, 0, W, H);
    // 网格
    ctx.strokeStyle = 'rgba(27,39,64,.7)';
    ctx.lineWidth = 1;
    [0.25, 0.75].forEach(function (f) {
      var y = Math.round(H * f) + .5;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    });
    ctx.strokeStyle = 'rgba(34,49,77,.95)';
    var mid = Math.round(H / 2) + .5;
    ctx.beginPath(); ctx.moveTo(0, mid); ctx.lineTo(W, mid); ctx.stroke();
    // 逐像素列 min/max
    var topPad = 6 * dpr, botPad = 6 * dpr;
    var yOf = function (v) { return H / 2 - (v / 32768) * (H / 2 - topPad); };
    ctx.strokeStyle = 'rgba(56,189,248,.92)';
    ctx.lineWidth = Math.max(1, dpr);
    ctx.beginPath();
    for (var x = 0; x < W; x++) {
      var lo = Math.floor(x * N / W);
      var hi = Math.min(N, Math.max(lo + 1, Math.ceil((x + 1) * N / W)));
      var mn = 32767, mx = -32768;
      for (var i = lo; i < hi; i++) { var v = samples[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      var y1 = yOf(mx), y2 = yOf(mn);
      ctx.moveTo(x + .5, y1);
      ctx.lineTo(x + .5, Math.max(y1 + 1, y2));
    }
    ctx.stroke();
    waveBase = { key: key, canvas: off };
    return waveBase;
  }

  function currentPlayheadFrame() {
    if (audio.playing && audio.playhead != null) return audio.playhead;
    return frame;
  }

  function paintWave() {
    if (!desk) return;
    var g = canvasGeom(waveCanvas);
    var base = buildWaveBase(currentReturnId, g.w, g.h, g.dpr);
    var ctx = waveCanvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, waveCanvas.width, waveCanvas.height);
    ctx.drawImage(base.canvas, 0, 0, g.w, g.h);
    ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);

    var w = g.w, h = g.h;
    var xOfBoundary = function (b) { return b / desk.frames * w; };
    // 选区
    var x0 = xOfBoundary(range.start), x1 = xOfBoundary(range.end);
    ctx.fillStyle = 'rgba(251,191,36,.10)';
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
    ctx.strokeStyle = 'rgba(251,191,36,.9)';
    ctx.lineWidth = 1.5;
    [x0, x1].forEach(function (x) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      ctx.fillStyle = 'rgba(251,191,36,.95)';
      ctx.fillRect(x - 3, 0, 6, 10);
    });
    // 播放头 / 查询帧
    var ph = currentPlayheadFrame();
    var px = xOfBoundary(ph);
    ctx.strokeStyle = 'rgba(248,113,113,.95)';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.stroke();
    ctx.fillStyle = '#f87171';
    ctx.beginPath(); ctx.arc(px, 6, 3.5, 0, Math.PI * 2); ctx.fill();
  }

  function frameAtWavePointer(e) {
    var rect = waveCanvas.getBoundingClientRect();
    var x = e.clientX - rect.left;
    return clamp(Math.floor(x / rect.width * desk.frames), 0, desk.frames - 1);
  }
  function boundaryAtWavePointer(e) {
    var rect = waveCanvas.getBoundingClientRect();
    var x = e.clientX - rect.left;
    return clamp(Math.round(x / rect.width * desk.frames), 0, desk.frames);
  }

  function wireWavePointer() {
    waveCanvas.addEventListener('pointerdown', function (e) {
      if (!desk) return;
      waveCanvas.setPointerCapture(e.pointerId);
      var rect = waveCanvas.getBoundingClientRect();
      var x = e.clientX - rect.left;
      var sx = range.start / desk.frames * rect.width;
      var ex = range.end / desk.frames * rect.width;
      var mode;
      if (Math.abs(x - sx) <= 9) mode = 'handle-start';
      else if (Math.abs(x - ex) <= 9) mode = 'handle-end';
      else mode = 'pending';
      waveDrag = { mode: mode, pointerId: e.pointerId, startX: e.clientX, moved: false, f0: frameAtWavePointer(e) };
      if (mode === 'handle-start' || mode === 'handle-end') {
        e.preventDefault();
      }
    });
    waveCanvas.addEventListener('pointermove', function (e) {
      var d = waveDrag;
      if (!d) return;
      if (Math.abs(e.clientX - d.startX) > 4) d.moved = true;
      if (d.mode === 'pending' && d.moved) {
        d.mode = 'select';
        range = { start: d.f0, end: Math.min(desk.frames, d.f0 + 1) };
      }
      if (d.mode === 'select') {
        var f = frameAtWavePointer(e);
        range.start = Math.min(d.f0, f);
        range.end = Math.min(desk.frames, Math.max(d.f0, f) + 1);
        syncRangeInputs();
        paintWave();
      } else if (d.mode === 'handle-start') {
        var b = boundaryAtWavePointer(e);
        range.start = clamp(b, 0, range.end - 1);
        syncRangeInputs(); paintWave();
      } else if (d.mode === 'handle-end') {
        var b2 = boundaryAtWavePointer(e);
        range.end = clamp(b2, range.start + 1, desk.frames);
        syncRangeInputs(); paintWave();
      }
    });
    function endDrag(e) {
      var d = waveDrag;
      if (!d) return;
      waveDrag = null;
      try { waveCanvas.releasePointerCapture(e.pointerId); } catch (err) {}
      if (d.mode === 'pending' && !d.moved) {
        setFrame(d.f0); // 单击 = 定位查询帧
      } else if (d.mode === 'select' || d.mode === 'handle-start' || d.mode === 'handle-end') {
        syncRangeInputs();
        setExportStatus('已用波形框选区间 [' + range.start + ', ' + range.end + ')：可试听选区或导出 WAV。', '');
      }
    }
    waveCanvas.addEventListener('pointerup', endDrag);
    waveCanvas.addEventListener('pointercancel', function () { waveDrag = null; });
  }

  // ---------------------------------------------------------------- 增益曲线
  function drawGainChart() {
    if (!desk) return;
    var g = canvasGeom(gainCanvas);
    var ctx = gainCanvas.getContext('2d');
    var w = g.w, h = g.h, dpr = g.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#080d18';
    ctx.fillRect(0, 0, w, h);

    var padL = 46, padR = 14, padT = 12, padB = 22;
    var pw = w - padL - padR, ph = h - padT - padB;
    var yOf = function (gain) { return padT + (1 - (gain + 512) / 1024) * ph; };
    var xOf = function (n) { return padL + (n / desk.frames) * pw; };

    // 横向网格 + Q8 刻度
    [512, 256, 0, -256, -512].forEach(function (gv) {
      var y = yOf(gv);
      ctx.strokeStyle = gv === 0 ? 'rgba(58,85,126,.9)' : (gv === 256 || gv === -256 ? 'rgba(147,165,196,.28)' : 'rgba(27,39,64,.8)');
      ctx.lineWidth = 1;
      if (gv === 256 || gv === -256) ctx.setLineDash([4, 4]); else ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(padL, y + .5); ctx.lineTo(w - padR, y + .5); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = gv === 0 ? '#93a5c4' : '#6b7d9e';
      ctx.font = '10px ' + 'ui-monospace, Consolas, monospace';
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.fillText(String(gv), padL - 7, y);
    });
    // 时间轴刻度
    ctx.fillStyle = '#6b7d9e';
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    [0, 0.25, 0.5, 0.75, 1].forEach(function (f) {
      var n = Math.round(f * desk.frames);
      var x = xOf(n);
      ctx.fillText(f === 0 ? '0' : (f === 1 ? (desk.frames / 48000).toFixed(0) + 's' : (f * desk.frames / 48000).toFixed(1) + 's'), x, h - padB + 6);
    });

    // 每路发送曲线（按像素列取样 + 精确 gainAt）
    desk.sends.forEach(function (s, i) {
      var c = sendColor(i);
      ctx.strokeStyle = c;
      ctx.lineWidth = 1.7;
      ctx.globalAlpha = 0.95;
      ctx.beginPath();
      var steps = Math.max(2, Math.floor(pw));
      for (var x = 0; x <= steps; x++) {
        var n = Math.min(desk.frames - 1, Math.floor(x / steps * desk.frames));
        var gv = desk.gainAt(s.id, n);
        var X = padL + (x / steps) * pw;
        var Y = yOf(gv);
        if (x === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    });

    // 生效改动点（事件过多时跳过标记，曲线本身仍精确）
    var kept = desk.annotations.filter(function (a) { return a.kept; });
    if (kept.length <= 80) {
      kept.forEach(function (a) {
        var idx = desk.sends.findIndex(function (s) { return s.id === a.send; });
        var gv = desk.gainAt(a.send, a.frame);
        var x = xOf(a.frame), y = yOf(gv);
        ctx.save();
        ctx.translate(x, y); ctx.rotate(Math.PI / 4);
        ctx.fillStyle = sendColor(idx);
        ctx.strokeStyle = '#080d18'; ctx.lineWidth = 1.2;
        ctx.fillRect(-4, -4, 8, 8);
        ctx.strokeRect(-4, -4, 8, 8);
        ctx.restore();
      });
    }

    // 播放头 / 查询帧
    var ph = currentPlayheadFrame();
    var px = xOf(ph);
    ctx.strokeStyle = 'rgba(248,113,113,.9)';
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(px, padT); ctx.lineTo(px, h - padB); ctx.stroke();
  }

  function renderGainLegend() {
    $('gainLegend').innerHTML = desk.sends.map(function (s, i) {
      var c = sendColor(i);
      return '<span class="legend-item"><span class="legend-line" style="background:' + c + '"></span>' +
        esc(s.id) + ' <span style="color:var(--text-faint)">初值 Q8 ' + s.gain + '</span></span>';
    }).join('') + '<span class="legend-item"><span class="legend-event" style="background:var(--amber)"></span>改动点（末条生效）</span>' +
      '<span class="legend-item"><span style="color:#f87171;font-family:var(--mono)">┃</span>当前帧</span>';
  }

  function wireGainPointer() {
    function gainFrameAt(e) {
      var rect = gainCanvas.getBoundingClientRect();
      var padL = 46, padR = 14;
      var x = e.clientX - rect.left;
      var pw = rect.width - padL - padR;
      return clamp(Math.floor((x - padL) / pw * desk.frames), 0, desk.frames - 1);
    }
    gainCanvas.addEventListener('pointerdown', function (e) {
      if (!desk) return;
      setFrame(gainFrameAt(e));
    });
    gainCanvas.addEventListener('pointermove', function (e) {
      if (e.buttons === 1 && desk) setFrame(gainFrameAt(e));
    });
  }

  // ---------------------------------------------------------------- 音频试听
  function ensureAudioCtx() {
    if (!audioCtx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      try { audioCtx = new AC({ sampleRate: 48000 }); }
      catch (err) { audioCtx = new AC(); }
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function updatePlayButton() {
    var btn = $('btnPlay');
    btn.classList.toggle('is-playing', audio.playing);
    btn.querySelector('.icon-play').textContent = audio.playing ? '❚❚' : '▶';
    btn.querySelector('.btn-play-label').textContent = audio.playing ? '暂停' : '播放';
    btn.setAttribute('aria-label', audio.playing ? '暂停' : '播放（从当前帧起播）');
  }

  function stopPlayback() {
    playToken++;
    if (activeSource) {
      var s = activeSource;
      activeSource = null;
      s.onended = null;
      try { s.stop(); } catch (e) {}
    }
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    audio.playing = false;
    audio.playback = null;
    audio.playhead = null;
    updatePlayButton();
    setPlayState('就绪', false);
  }

  function startPreview(samples, startFrame, mode) {
    stopPlayback();
    var token = playToken;
    var ctx = ensureAudioCtx();
    var buf = ctx.createBuffer(1, samples.length, 48000);
    var ch = buf.getChannelData(0);
    for (var i = 0; i < samples.length; i++) ch[i] = samples[i] / 32768;
    var src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    activeSource = src;
    audio.playing = true;
    audio.playback = { t0: ctx.currentTime, startFrame: startFrame, lengthFrames: samples.length, mode: mode };
    audio.playhead = startFrame;
    src.onended = function () {
      if (token !== playToken) return;
      handlePlaybackEnd();
    };
    src.start();
    updatePlayButton();
    setPlayState(mode === 'range' ? '试听选区 [' + range.start + ',' + range.end + ')' : '从帧 ' + startFrame + ' 起播', true);
    window.ReturnMixDesk.lastPreview = {
      returnId: currentReturnId, start: startFrame, end: startFrame + samples.length, samples: samples
    };
    lastAuditUi = 0;
    rafId = requestAnimationFrame(rafTick);
  }

  function rafTick() {
    if (!audio.playing || !audio.playback) return;
    var pb = audio.playback;
    var elapsed = (audioCtx.currentTime - pb.t0) * 48000;
    var ph = pb.startFrame + elapsed;
    if (ph >= pb.startFrame + pb.lengthFrames) ph = pb.startFrame + pb.lengthFrames - 1;
    audio.playhead = clamp(Math.floor(ph), 0, desk.frames - 1);
    var sl = $('frameSlider');
    if (document.activeElement !== sl) {
      sl.value = audio.playhead;
      $('frameInput').value = audio.playhead;
      $('frameTimecode').textContent = formatTC(audio.playhead);
    }
    paintWave();
    var now = performance.now();
    if (now - lastAuditUi > 120) {
      frame = audio.playhead; // 审计面板跟随播放位置（暂停/结束时固化）
      renderAudit();
      drawGainChart();
      lastAuditUi = now;
    }
    rafId = requestAnimationFrame(rafTick);
  }

  function handlePlaybackEnd() {
    audio.playing = false;
    activeSource = null;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    updatePlayButton();
    var pb = audio.playback;
    var endFrame = pb ? clamp(pb.startFrame + pb.lengthFrames - 1, 0, desk.frames - 1) : frame;
    audio.playhead = null;
    frame = endFrame;
    syncFrameControls();
    renderAudit();
    paintWave();
    drawGainChart();
    setPlayState('播放结束', false);
    setStatus('试听结束：' + currentReturnId + '（' + (pb ? pb.lengthFrames : 0) + ' 帧，样本与同区间导出 WAV 同源同路径）');
  }

  function playTail() {
    if (!desk) return;
    var f = frame;
    var samples = desk.renderRange(currentReturnId, f, desk.frames);
    startPreview(samples, f, 'tail');
  }

  function playRange() {
    if (!desk) return;
    var r;
    try { r = readRangeInputs(); } catch (e) { showError(e.message); return; }
    range = r;
    syncRangeInputs();
    var samples = desk.renderRange(currentReturnId, r.start, r.end);
    startPreview(samples, r.start, 'range');
  }

  function togglePlay() {
    if (!desk) return;
    if (audio.playing) {
      var pb = audio.playback;
      var n = frame;
      if (audioCtx && pb) {
        var elapsed = (audioCtx.currentTime - pb.t0) * 48000;
        n = clamp(Math.floor(pb.startFrame + elapsed), pb.startFrame,
          Math.min(desk.frames - 1, pb.startFrame + pb.lengthFrames - 1));
      }
      stopPlayback();
      setFrame(n);
      setPlayState('已暂停 @ 帧 ' + n, false);
    } else {
      playTail();
    }
  }

  // ---------------------------------------------------------------- 导出
  function readRangeInputs() {
    var a = Number($('rangeStart').value);
    var b = Number($('rangeEnd').value);
    if (!Number.isInteger(a) || !Number.isInteger(b)) throw new Error('区间起/止帧必须是整数');
    if (a < 0 || b > desk.frames) throw new Error('区间越界：要求 0 ≤ 起 < 止 ≤ ' + desk.frames + '，收到 [' + a + ',' + b + ')');
    if (a >= b) throw new Error('区间必须非空且左闭右开：起帧 ' + a + ' 必须小于止帧 ' + b);
    return { start: a, end: b };
  }

  function commitRangeInputs() {
    var a = Number($('rangeStart').value);
    var b = Number($('rangeEnd').value);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b > desk.frames || a >= b) {
      // 中间态（例如先改起帧、止帧还是旧值）：保留用户已输入的文本，只提示，不回滚；
      // 导出/试听时 readRangeInputs 会再次校验。
      var msg = '区间暂无效：需要 0 ≤ 起帧 < 止帧 ≤ ' + desk.frames +
        '（当前 [' + a + ', ' + b + ')）；请补全另一个字段。';
      setExportStatus(msg, 'err');
      return;
    }
    range = { start: a, end: b };
    updateRangeDuration();
    paintWave();
    setExportStatus('区间 [' + range.start + ', ' + range.end + ')：' +
      (range.end - range.start).toLocaleString() + ' 帧，可「试听选区」或「导出 WAV」。', '');
  }

  function doExport() {
    if (!desk) return;
    var r;
    try { r = readRangeInputs(); } catch (e) { showError(e.message); return; }
    range = r;
    syncRangeInputs();
    var buffer = desk.renderWav(currentReturnId, r.start, r.end);
    var bytes = new Uint8Array(buffer);
    var blob = new Blob([buffer], { type: 'audio/wav' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var name = 'mix-minus-' + currentReturnId + '-' + r.start + '-' + r.end + '.wav';
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    window.ReturnMixDesk.lastExport = { returnId: currentReturnId, start: r.start, end: r.end, bytes: bytes };
    setExportStatus('已导出 ' + name + '：' + (r.end - r.start).toLocaleString() + ' 帧 / ' +
      ((r.end - r.start) / 48000).toFixed(3) + 's，' + buffer.byteLength +
      ' 字节（48kHz 单声道 PCM16；与整段渲染裁切逐位相同）。', 'ok');
    setStatus('导出 WAV：' + name);
  }

  // ---------------------------------------------------------------- 自检
  function runSelfCheckUi() {
    var report = Mix.runAcceptanceSelfCheck();
    $('selfCheckPanel').hidden = false;
    var list = $('selfCheckList');
    list.innerHTML = '';
    report.results.forEach(function (r) {
      var li = document.createElement('li');
      li.className = r.ok ? 'sc-pass' : 'sc-fail';
      var detail = '';
      if (!r.ok && r.detail) detail = ' <span class="sc-detail">' + esc(JSON.stringify(r.detail)) + '</span>';
      li.innerHTML = '<span class="sc-mark">' + (r.ok ? 'PASS' : 'FAIL') + '</span><span>' + esc(r.name) + '</span>' + detail;
      list.appendChild(li);
    });
    var st = $('selfCheckStatus');
    if (report.ok) {
      st.textContent = '全部逐位一致（' + report.results.length + '/' + report.results.length + '）';
      st.className = 'selfcheck-status ok';
      setStatus('口径自检通过：' + report.results.length + '/' + report.results.length + ' 项全部逐位一致（AP1 延时 / AP2 渐变与同帧末条 / AP3 mix-minus 舍入限幅 / AP4 区间等价 / AP5 两万改动）');
    } else {
      var bad = report.results.filter(function (r) { return !r.ok; }).length;
      st.textContent = bad + ' 项失败';
      st.className = 'selfcheck-status bad';
      setStatus('口径自检未通过：' + bad + ' 项失败，详见自检面板');
    }
    return report;
  }

  // ---------------------------------------------------------------- 总渲染
  function renderAll() {
    renderReturnTabs();
    renderReturnInfo();
    renderRouteList();
    renderEventsTable();
    renderGainLegend();
    syncFrameControls();
    syncRangeInputs();
    renderAudit();
    paintWave();
    drawGainChart();
    $('statusRight').textContent = '48 kHz · mono · PCM16 · Q8 整数口径';
  }

  function scheduleRedraw() {
    if (resizeScheduled) return;
    resizeScheduled = true;
    requestAnimationFrame(function () {
      resizeScheduled = false;
      waveBase = null;
      paintWave();
      drawGainChart();
    });
  }

  // ---------------------------------------------------------------- 事件接线
  function wireEvents() {
    $('btnPlay').addEventListener('click', togglePlay);
    $('btnStop').addEventListener('click', function () {
      stopPlayback();
      setFrame(0);
      setStatus('已停止，播放头回到第 0 帧');
    });
    $('btnAuditionRange').addEventListener('click', playRange);
    $('btnExportWav').addEventListener('click', doExport);
    $('btnSelfCheck').addEventListener('click', runSelfCheckUi);
    $('selfCheckClose').addEventListener('click', function () { $('selfCheckPanel').hidden = true; });
    $('errorClose').addEventListener('click', hideError);

    $('frameInput').addEventListener('input', function (e) { setFrame(e.target.value); });
    $('frameInput').addEventListener('change', function (e) { setFrame(e.target.value); });
    var slider = $('frameSlider');
    slider.addEventListener('input', function (e) { setFrame(e.target.value); });
    slider.addEventListener('change', function (e) {
      if (audio.playing) { // 松手 seek：从新帧继续播
        frame = clamp(Number(e.target.value), 0, desk.frames - 1);
        playTail();
      }
    });

    $('rangeStart').addEventListener('change', commitRangeInputs);
    $('rangeEnd').addEventListener('change', commitRangeInputs);

    $('btnImportZip').addEventListener('click', function () { $('zipInput').click(); });
    $('btnImportFiles').addEventListener('click', function () { $('filesInput').click(); });
    $('zipInput').addEventListener('change', async function (e) {
      var f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try { await importZipFile(f); } catch (err) { showError('ZIP 导入失败：' + (err && err.message ? err.message : err)); }
    });
    $('filesInput').addEventListener('change', async function (e) {
      // 先快照 File 数组再清空 value：input.value='' 会让活的 FileList 变空
      var fl = Array.prototype.slice.call(e.target.files || []);
      e.target.value = '';
      if (!fl.length) return;
      try { await importFiles(fl); } catch (err) { showError('文件导入失败：' + (err && err.message ? err.message : err)); }
    });

    // 空格播放/暂停（输入控件内不拦截）
    document.addEventListener('keydown', function (e) {
      if (e.code !== 'Space' && e.key !== ' ') return;
      var t = e.target;
      var tag = t && t.tagName ? t.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return;
      e.preventDefault();
      togglePlay();
    });

    // 拖放导入
    var dragDepth = 0;
    var overlay = $('dropOverlay');
    window.addEventListener('dragenter', function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') < 0) return;
      e.preventDefault();
      dragDepth++;
      overlay.hidden = false;
    });
    window.addEventListener('dragover', function (e) {
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0) e.preventDefault();
    });
    window.addEventListener('dragleave', function () {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) overlay.hidden = true;
    });
    window.addEventListener('drop', async function (e) {
      e.preventDefault();
      dragDepth = 0;
      overlay.hidden = true;
      var files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      try {
        if (files.length === 1 && /\.zip$/i.test(files[0].name)) await importZipFile(files[0]);
        else await importFiles(files);
      } catch (err) { showError('拖放导入失败：' + (err && err.message ? err.message : err)); }
    });

    window.addEventListener('resize', scheduleRedraw);
    if (typeof ResizeObserver !== 'undefined') {
      var ro = new ResizeObserver(scheduleRedraw);
      ro.observe(waveCanvas);
      ro.observe(gainCanvas);
    }
    wireWavePointer();
    wireGainPointer();
  }

  // ---------------------------------------------------------------- 口径文本
  function renderRules() {
    $('rulesText').textContent =
      '· 输出总帧数 frames，最长 60s（2,880,000）；最多 8 源 / 24 发送 / 8 返送。\n' +
      '· 源轨在输出帧 n 取源帧 n−delay；delay 可为负，轨外一律补 0。\n' +
      '· gain/target 为有符号 Q8（−512..512），256 = 原音量。\n' +
      '· L>0：s 帧取旧增益 g；s+k 取 g+floor((target−g)·k/L)；s+L 达目标后保持。\n' +
      '· L=0：s 帧直接取目标；新改动起点先补齐旧渐变在该帧的值。\n' +
      '· 同帧同发送按文件位置只保留末条，再生效。\n' +
      '· 返送 omit 源编号：排除该源的全部发送；乘积求和只除一次 256，\n' +
      '  半格远离零取整，最后钳到 −32768..32767（只舍入/限幅一次）。\n' +
      '· 试听与导出均为 48kHz 单声道 PCM16；导出区间 [起,止) 左闭右开。\n' +
      '· 区间渲染是全局帧曲线的纯求值，故中段起播/区间导出与整段渲染后裁切逐位相同。';
  }

  // ---------------------------------------------------------------- 对外 API
  window.ReturnMixDesk = {
    engine: Mix,
    get desk() { return desk; },
    get returnId() { return currentReturnId; },
    get frame() { return frame; },
    get range() { return { start: range.start, end: range.end }; },
    selectReturn: selectReturn,
    setFrame: function (n) { setFrame(n); },
    setRange: function (a, b) {
      range = { start: a, end: b };
      syncRangeInputs(); paintWave();
    },
    audit: function (n) { return desk.frameAudit(n == null ? frame : n); },
    renderRange: function (rid, a, b) { return desk.renderRange(rid || currentReturnId, a, b); },
    renderWavBytes: function (rid, a, b) { return desk.renderWav(rid || currentReturnId, a, b); },
    exportWav: doExport,
    playFromFrame: function (n) { if (n != null) setFrame(n); playTail(); },
    playRange: playRange,
    stop: stopPlayback,
    loadPackage: function (spec, files) { loadCase(spec, files || {}, 'API 载入案例'); },
    loadZipBytes: async function (bytes) {
      var entries = await ReturnZip.readEntries(bytes);
      var jsonEntry = entries.find(function (e) { return /(^|\/)case\.json$/i.test(e.name); });
      var spec = JSON.parse(new TextDecoder().decode(jsonEntry.data));
      var files = {};
      entries.forEach(function (e) { if (/\.wav$/i.test(e.name)) files[e.name] = e.data; });
      loadCase(spec, files, 'API ZIP 载入');
    },
    runSelfCheck: function () { return Mix.runAcceptanceSelfCheck(); },
    lastPreview: null,
    lastExport: null
  };
  window.MixDesk = window.ReturnMixDesk;

  // ---------------------------------------------------------------- 启动
  function boot() {
    renderRules();
    wireEvents();
    try {
      var bundled = window.RETURN_MIX_CASE;
      if (!bundled || !bundled.case) throw new Error('缺少内置案例 js/case-data.js');
      var files = {};
      Object.keys(bundled.wavs || {}).forEach(function (name) {
        files[name] = b64ToBytes(bundled.wavs[name]);
      });
      loadCase(bundled.case, files, '内置案例 · return-mix-cases');
    } catch (err) {
      setStatus('内置案例加载失败：' + (err && err.message ? err.message : err));
      showError('内置案例加载失败：' + (err && err.message ? err.message : err) +
        '。可使用「导入案例 ZIP」选择 samples/return-mix-cases.zip。');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
