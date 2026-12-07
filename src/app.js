/* 优先级话筒混音台 —— 页面逻辑（引擎由 engine.js 提供，挂在全局 MixerEngine） */
(function () {
  'use strict';
  var E = window.MixerEngine;
  /* SAMPLE_BUNDLE 由构建期注入到外层脚本的全局 const，这里直接读取 */
  var PAGE_SIZE = 25;

  var state = {
    importedCfg: null,      // 导入时的参数快照（用于恢复）
    cfg: null,              // 当前可编辑配置 { block, fade, tracks:[{name,samples,priority,high,low}] }
    result: null,           // runMixer 结果
    selectedBlock: 0,
    page: 0,
    onlyChange: false,
    visibleBlocks: [],
    hoverBlock: -1,
    audioCtx: null,
    sourceNode: null,
    playStartCtx: 0,
    playOffset: 0,
    playing: false,
    rafId: null,
  };

  var $ = function (id) { return document.getElementById(id); };

  /* ---------------- 主题 ---------------- */
  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem('pmf-theme'); } catch (e) { /* ignore */ }
    if (saved) document.documentElement.setAttribute('data-theme', saved);
    $('themeBtn').addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', cur);
      try { localStorage.setItem('pmf-theme', cur); } catch (e) { /* ignore */ }
      if (state.result) renderTimeline();
    });
  }

  /* ---------------- 提示 ---------------- */
  var toastTimer = null;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2600);
  }

  function fmtTime(sec) {
    if (!isFinite(sec)) sec = 0;
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    var ms = Math.round((sec - Math.floor(sec)) * 1000);
    if (ms === 1000) { ms = 0; s++; }
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') + '.' + String(ms).padStart(3, '0');
  }

  /* ---------------- 文件导入 ---------------- */
  var pendingFiles = []; // {name, arrayBuffer}
  var pendingRouting = null;

  function setDropHandlers() {
    var drop = $('drop'), input = $('fileInput');
    $('chooseBtn').addEventListener('click', function () { input.click(); });
    drop.addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () { ingestFiles(input.files); input.value = ''; });
    input.addEventListener('click', function (e) { e.stopPropagation(); });
    ['dragover', 'dragenter'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('drag'); });
    });
    drop.addEventListener('drop', function (e) {
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files) ingestFiles(e.dataTransfer.files);
    });
  }

  function ingestFiles(fileList) {
    var jobs = [];
    for (var i = 0; i < fileList.length; i++) {
      (function (f) {
        jobs.push(f.arrayBuffer().then(function (ab) {
          if (f.name.toLowerCase().endsWith('.json')) {
            pendingRouting = JSON.parse(new TextDecoder().decode(ab));
          } else if (f.name.toLowerCase().endsWith('.wav')) {
            pendingFiles.push({ name: f.name, buffer: ab });
          } else {
            throw new Error('不支持的文件类型: ' + f.name);
          }
        }));
      })(fileList[i]);
    }
    Promise.all(jobs).then(tryAssemble).catch(function (err) {
      showImportError(err.message || String(err));
    });
  }

  function showImportError(msg) {
    var box = $('importError');
    box.hidden = false;
    box.className = 'error-box';
    box.textContent = msg;
  }
  function clearImportError() { $('importError').hidden = true; }

  /* 用 routing + WAV 组装配置；文件可分多次拖入，凑齐即载入 */
  function tryAssemble() {
    renderFileList();
    if (!pendingRouting) {
      if (pendingFiles.length) showImportError('还需要 routing.json 配置文件');
      return;
    }
    var r = pendingRouting;
    try {
      if (!Array.isArray(r.tracks) || r.tracks.length === 0) throw new Error('routing.json 中没有 tracks');
      if (r.tracks.length > 8) throw new Error('最多支持 8 路，配置中有 ' + r.tracks.length + ' 路');
      var byName = {};
      pendingFiles.forEach(function (f) { byName[f.name.toLowerCase()] = f; });
      var tracks = [];
      var missing = [];
      r.tracks.forEach(function (t) {
        var f = byName[(t.file || '').toLowerCase()];
        if (!f) { missing.push(t.file); return; }
        // 复制独立副本，避免底层 ArrayBuffer 被视图共享或转移
        var wav = E.parseWav(f.buffer.slice(0));
        tracks.push({
          name: t.file, samples: wav.samples,
          priority: t.priority | 0, high: t.high | 0, low: t.low | 0,
        });
      });
      if (missing.length) throw new Error('缺少录音文件: ' + missing.join(', '));
      validateTracks(tracks);
      var cfg = {
        block: r.block | 0, fade: r.fade | 0,
        tracks: tracks,
      };
      if (!(cfg.block > 0 && cfg.fade > 0)) throw new Error('block/fade 必须为正整数');
      loadConfig(cfg);
      clearImportError();
      toast('已导入 ' + tracks.length + ' 路录音，共 ' + tracks[0].samples.length + ' 帧');
    } catch (err) {
      showImportError(err.message || String(err));
    }
  }

  function validateTracks(tracks) {
    var n = tracks[0].samples.length;
    if (n > 48000 * 60) throw new Error('录音超过 60 秒上限');
    tracks.forEach(function (t, i) {
      if (t.samples.length !== n) throw new Error('各通道帧数不一致: ' + t.name + ' 为 ' + t.samples.length + ' 帧，首路为 ' + n + ' 帧');
      if (!(t.high >= t.low && t.low > 0)) throw new Error('通道 ' + i + ' 阈值需满足 high ≥ low > 0');
    });
  }

  function renderFileList() {
    var box = $('fileList');
    box.innerHTML = '';
    if (pendingRouting) {
      box.appendChild(fileItem('routing.json', true, 'JSON'));
    }
    var wanted = {};
    (pendingRouting && pendingRouting.tracks || []).forEach(function (t) { wanted[(t.file || '').toLowerCase()] = true; });
    pendingFiles.forEach(function (f) {
      var matched = !pendingRouting || wanted[f.name.toLowerCase()];
      box.appendChild(fileItem(f.name, matched, matched ? 'WAV' : '未在配置中'));
    });
  }
  function fileItem(name, ok, meta) {
    var d = document.createElement('div');
    d.className = 'file-item';
    d.innerHTML = '<span class="dot ' + (ok ? 'ok' : 'bad') + '"></span><span class="fname"></span><span class="meta"></span>';
    d.querySelector('.fname').textContent = name;
    d.querySelector('.meta').textContent = meta;
    return d;
  }

  /* ---------------- 内置示例 ---------------- */
  function loadSampleBundle() {
    try {
      // 构建后是对象字面量；测试桩/旧路径可能给字符串，两种都兼容
      var bundle = typeof window.SAMPLE_BUNDLE === 'string'
        ? JSON.parse(window.SAMPLE_BUNDLE)
        : window.SAMPLE_BUNDLE;
      pendingRouting = bundle.routing;
      pendingFiles = Object.keys(bundle.files).map(function (name) {
        var bin = atob(bundle.files[name]);
        var arr = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return { name: name, buffer: arr.buffer };
      });
      tryAssemble();
    } catch (err) {
      showImportError('示例载入失败: ' + (err.message || err));
    }
  }

  /* ---------------- 配置载入 / 参数编辑 / 重算 ---------------- */
  function cloneCfg(cfg) {
    return {
      block: cfg.block, fade: cfg.fade,
      tracks: cfg.tracks.map(function (t) {
        return { name: t.name, samples: t.samples, priority: t.priority, high: t.high, low: t.low };
      }),
    };
  }

  function loadConfig(cfg) {
    stopPlayback();
    state.importedCfg = cloneCfg(cfg);
    state.cfg = cloneCfg(cfg);
    state.selectedBlock = 0;
    state.page = 0;
    renderParamForms();
    recompute();
    ['playBtn', 'stopBtn', 'sourceSel', 'exportWavBtn', 'exportCfgBtn'].forEach(function (id) { $(id).disabled = false; });
    $('sourceSel').disabled = false;
  }

  function recompute() {
    if (!state.cfg) return;
    try {
      validateTracks(state.cfg.tracks);
      state.result = E.runMixer(state.cfg);
      state.selectedBlock = Math.min(state.selectedBlock, state.result.blockCount - 1);
      buildVisibleBlocks();
      renderAll();
    } catch (err) {
      showImportError(err.message || String(err));
    }
  }

  function renderParamForms() {
    var cfg = state.cfg;
    $('pBlock').value = cfg.block;
    $('pFade').value = cfg.fade;
    var box = $('trackCards');
    box.innerHTML = '';
    cfg.tracks.forEach(function (t, i) {
      var card = document.createElement('div');
      card.className = 'track-card';
      card.style.borderLeftColor = 'var(--ch' + i + ')';
      card.innerHTML =
        '<div class="tc-head"><span class="dot" style="background:var(--ch' + i + ')"></span>' +
        '<span class="tc-name"></span><span class="pill">通道 ' + i + '</span></div>' +
        '<div class="tc-inputs">' +
        '<label>priority <input type="number" step="1" data-i="' + i + '" data-k="priority"></label>' +
        '<label>high <input type="number" min="1" step="1" data-i="' + i + '" data-k="high"></label>' +
        '<label>low <input type="number" min="1" step="1" data-i="' + i + '" data-k="low"></label>' +
        '</div>';
      card.querySelector('.tc-name').textContent = t.name;
      var ins = card.querySelectorAll('input');
      ins[0].value = t.priority; ins[1].value = t.high; ins[2].value = t.low;
      box.appendChild(card);
    });
  }

  function bindParamEdits() {
    var recomputeTimer = null;
    function schedule() {
      clearTimeout(recomputeTimer);
      recomputeTimer = setTimeout(recompute, 120);
    }
    $('pBlock').addEventListener('input', function () {
      var v = parseInt(this.value, 10);
      this.classList.toggle('invalid', !(v > 0));
      if (v > 0) { state.cfg.block = v; schedule(); }
    });
    $('pFade').addEventListener('input', function () {
      var v = parseInt(this.value, 10);
      this.classList.toggle('invalid', !(v > 0));
      if (v > 0) { state.cfg.fade = v; schedule(); }
    });
    $('trackCards').addEventListener('input', function (e) {
      var inp = e.target;
      if (!inp.dataset.k) return;
      var i = +inp.dataset.i, k = inp.dataset.k;
      var v = parseInt(inp.value, 10);
      var ok = Number.isInteger(v) && (k === 'priority' || v > 0);
      inp.classList.toggle('invalid', !ok);
      if (ok) {
        state.cfg.tracks[i][k] = v;
        if (k === 'high' || k === 'low') {
          var t = state.cfg.tracks[i];
          inp.classList.toggle('invalid', !(t.high >= t.low && t.low > 0));
        }
        schedule();
      }
    });
    $('resetBtn').addEventListener('click', function () {
      if (!state.importedCfg) return;
      state.cfg = cloneCfg(state.importedCfg);
      renderParamForms();
      recompute();
      toast('已恢复为导入时的参数');
    });
  }

  /* ---------------- 可见块（分页/过滤） ---------------- */
  function buildVisibleBlocks() {
    var r = state.result;
    var all = r.blocks.map(function (b) { return b.index; });
    if (state.onlyChange) {
      state.visibleBlocks = all.filter(function (idx) {
        if (idx === 0) return true;
        return r.blocks[idx].seat !== r.blocks[idx - 1].seat;
      });
    } else {
      state.visibleBlocks = all;
    }
    var pages = Math.max(1, Math.ceil(state.visibleBlocks.length / PAGE_SIZE));
    state.page = Math.min(state.page, pages - 1);
  }

  /* ---------------- 时间线画布 ---------------- */
  var TL = { padR: 10, outH: 70, gap: 12, rowH: 44, rowGap: 8, padT: 8, padB: 6, axisH: 18 };

  function tlGeometry() {
    var cv = $('timeline');
    var cssW = cv.clientWidth || 900;
    var nCh = state.result.trackCount;
    var labelW = cssW < 520 ? 58 : 96;
    var plotLeft = labelW;
    var plotW = cssW - plotLeft - TL.padR;
    var cssH = TL.padT + TL.outH + TL.gap + nCh * (TL.rowH + TL.rowGap) + TL.axisH + TL.padB;
    return { cssW: cssW, cssH: cssH, labelW: labelW, plotLeft: plotLeft, plotW: plotW };
  }

  function frameToX(frame, geo) {
    return geo.plotLeft + (frame / state.result.frames) * geo.plotW;
  }
  function xToFrame(x, geo) {
    return Math.floor(((x - geo.plotLeft) / geo.plotW) * state.result.frames);
  }
  function channelRowTop(i) {
    return TL.padT + TL.outH + TL.gap + i * (TL.rowH + TL.rowGap);
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function renderTimeline() {
    if (!state.result) return;
    var cv = $('timeline');
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var geo = tlGeometry();
    cv.style.height = geo.cssH + 'px';
    cv.width = Math.round(geo.cssW * dpr);
    cv.height = Math.round(geo.cssH * dpr);
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, geo.cssW, geo.cssH);

    var r = state.result;
    var grid = cssVar('--grid'), dim = cssVar('--fg-faint');
    var plotRight = geo.plotLeft + geo.plotW;
    var rowsBottom = channelRowTop(r.trackCount - 1) + TL.rowH;

    // 标签栏与绘图区分隔线
    ctx.strokeStyle = cssVar('--border-strong');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(geo.labelW - 6 + 0.5, TL.padT);
    ctx.lineTo(geo.labelW - 6 + 0.5, rowsBottom);
    ctx.stroke();

    // 发言席分段背景（仅绘图区）
    var segStart = 0;
    for (var b = 1; b <= r.blockCount; b++) {
      var prev = r.blocks[b - 1].seat;
      var cur = b < r.blockCount ? r.blocks[b].seat : -2;
      if (cur !== prev) {
        if (prev >= 0) {
          var x0 = frameToX(r.blocks[segStart].start, geo);
          var x1 = frameToX(Math.min(r.frames, r.blocks[b - 1].start + r.block), geo);
          ctx.fillStyle = hexWithAlpha(cssVar('--ch' + prev), 0.18);
          ctx.fillRect(x0, TL.padT, x1 - x0, TL.outH);
        }
        segStart = b;
      }
    }

    // 输出波形（按像素列降采样取峰值）
    var step = Math.max(1, Math.floor(r.frames / geo.plotW));
    ctx.beginPath();
    ctx.strokeStyle = cssVar('--accent');
    ctx.lineWidth = 1.4;
    var mid = TL.padT + TL.outH / 2;
    ctx.moveTo(geo.plotLeft, mid);
    for (var f = 0; f < r.frames; f += step) {
      var peak = 0;
      for (var k = f; k < Math.min(f + step, r.frames); k++) {
        var a = Math.abs(r.output[k]);
        if (a > peak) peak = a;
      }
      var x = frameToX(f, geo);
      var amp = (peak / 32768) * (TL.outH / 2 - 4);
      ctx.lineTo(x, mid - amp);
      ctx.lineTo(x, mid + amp);
    }
    ctx.stroke();
    // 输出行标签（标签栏内）
    ctx.fillStyle = dim;
    ctx.font = '600 11px ' + cssVar('--sans');
    ctx.textBaseline = 'middle';
    ctx.fillText('混音输出', 4, mid);
    ctx.textBaseline = 'alphabetic';

    // 块分隔线（贯穿绘图区）
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    r.blocks.forEach(function (blk) {
      var x = Math.round(frameToX(blk.start, geo)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, TL.padT); ctx.lineTo(x, rowsBottom); ctx.stroke();
    });

    // 每通道行：RMS 柱（对数刻度）+ high/low 阈值线 + 增益包络
    var maxRms = 1;
    r.blocks.forEach(function (blk) { blk.channels.forEach(function (c) { if (c.rms > maxRms) maxRms = c.rms; }); });
    var logMax = Math.log10(maxRms + 1);
    for (var ch = 0; ch < r.trackCount; ch++) {
      var top = channelRowTop(ch);
      var col = cssVar('--ch' + ch);
      // 行底
      ctx.fillStyle = hexWithAlpha(col, 0.07);
      ctx.fillRect(geo.plotLeft, top, geo.plotW, TL.rowH);
      // RMS 柱
      r.blocks.forEach(function (blk) {
        var c = blk.channels[ch];
        var bx0 = frameToX(blk.start, geo);
        var bx1 = frameToX(Math.min(r.frames, blk.start + blk.len), geo);
        var hRatio = Math.log10(c.rms + 1) / logMax;
        var bh = Math.max(c.rms > 0 ? 1.5 : 0, hRatio * (TL.rowH - 6));
        ctx.fillStyle = hexWithAlpha(col, c.open ? 0.9 : 0.32);
        ctx.fillRect(bx0 + 0.5, top + TL.rowH - 3 - bh, Math.max(1, bx1 - bx0 - 1), bh);
      });
      // high/low 阈值线（与 RMS 同一对数刻度）
      var track = state.cfg.tracks[ch];
      [['high', '--critical'], ['low', '--good']].forEach(function (pair) {
        var val = track[pair[0]];
        var ratio = Math.log10(val + 1) / logMax;
        var y = top + TL.rowH - 3 - ratio * (TL.rowH - 6);
        ctx.strokeStyle = hexWithAlpha(cssVar(pair[1]), 0.95);
        ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(geo.plotLeft, y); ctx.lineTo(plotRight, y); ctx.stroke();
        ctx.setLineDash([]);
      });
      // 增益包络（块内阶梯）
      ctx.beginPath();
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      r.blocks.forEach(function (blk, bi) {
        var x0 = frameToX(blk.start, geo);
        var x1 = frameToX(Math.min(r.frames, blk.start + blk.len), geo);
        var g0 = r.gainAt(blk.start, ch);
        var g1 = r.gainAt(Math.min(r.frames - 1, blk.start + blk.len - 1), ch);
        var y0 = top + TL.rowH - 3 - (g0 / E.GAIN_MAX) * (TL.rowH - 6);
        var y1 = top + TL.rowH - 3 - (g1 / E.GAIN_MAX) * (TL.rowH - 6);
        if (bi === 0) ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y0);
        ctx.lineTo(x1, y1);
      });
      ctx.stroke();
      // 通道标签（独立标签栏，两行：CH 号 + 文件名截断）
      ctx.fillStyle = col;
      ctx.font = '700 12px ' + cssVar('--sans');
      ctx.textBaseline = 'middle';
      ctx.fillText('CH' + ch, 4, top + 13);
      ctx.fillStyle = dim;
      ctx.font = '10px ' + cssVar('--mono');
      var name = state.cfg.tracks[ch].name;
      var maxChars = geo.labelW < 70 ? 9 : 14;
      if (name.length > maxChars) name = name.slice(0, maxChars - 1) + '…';
      ctx.fillText(name, 4, top + 30);
      ctx.textBaseline = 'alphabetic';
    }

    // 时间轴刻度（仅绘图区，窄屏减少刻度避免重叠）
    ctx.fillStyle = dim;
    ctx.font = '10.5px ' + cssVar('--mono');
    ctx.textBaseline = 'alphabetic';
    var ticks = geo.plotW < 320 ? 4 : 6;
    for (var ti = 0; ti <= ticks; ti++) {
      var ff = Math.round((r.frames / ticks) * ti);
      var xx = frameToX(ff, geo);
      var label = fmtTime(ff / 48000).slice(0, 8);
      if (ti === ticks) xx = plotRight - ctx.measureText(label).width;
      else if (ti > 0) xx -= ctx.measureText(label).width / 2;
      ctx.fillText(label, Math.max(geo.plotLeft, xx), geo.cssH - 4);
    }

    // 选中块高亮
    var sel = r.blocks[state.selectedBlock];
    if (sel) {
      var sx0 = frameToX(sel.start, geo);
      var sx1 = frameToX(Math.min(r.frames, sel.start + sel.len), geo);
      ctx.strokeStyle = cssVar('--fg');
      ctx.lineWidth = 1.6;
      ctx.strokeRect(sx0 + 0.5, TL.padT, Math.max(2, sx1 - sx0), rowsBottom - TL.padT);
    }
    // hover 高亮
    if (state.hoverBlock >= 0 && state.hoverBlock !== state.selectedBlock) {
      var hb = r.blocks[state.hoverBlock];
      var hx0 = frameToX(hb.start, geo);
      var hx1 = frameToX(Math.min(r.frames, hb.start + hb.len), geo);
      ctx.strokeStyle = hexWithAlpha(cssVar('--fg'), 0.55);
      ctx.lineWidth = 1;
      ctx.strokeRect(hx0 + 0.5, TL.padT, Math.max(2, hx1 - hx0), rowsBottom - TL.padT);
    }

    // 播放头
    if (state.playing && state.sourceNode) {
      var pos = getPlayPosition();
      var px = frameToX(Math.round(pos * 48000), geo);
      ctx.strokeStyle = cssVar('--warn');
      ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.moveTo(px, TL.padT); ctx.lineTo(px, rowsBottom); ctx.stroke();
    }
  }

  function hexWithAlpha(hex, alpha) {
    var h = hex.replace('#', '');
    if (h.length === 3) h = h.split('').map(function (c) { return c + c; }).join('');
    var n = parseInt(h, 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
  }

  function eventToBlock(e) {
    var rect = $('timeline').getBoundingClientRect();
    var geo = tlGeometry();
    var x = e.clientX - rect.left;
    if (x < geo.plotLeft || x > geo.plotLeft + geo.plotW) return -1;
    var f = xToFrame(x, geo);
    return Math.max(0, Math.min(state.result.blockCount - 1, Math.floor(f / state.result.block)));
  }

  function bindTimeline() {
    var cv = $('timeline');
    cv.addEventListener('click', function (e) {
      if (!state.result) return;
      var idx = eventToBlock(e);
      if (idx >= 0) selectBlock(idx, true);
    });
    cv.addEventListener('mousemove', function (e) {
      if (!state.result) return;
      var idx = eventToBlock(e);
      if (idx < 0) { if (state.hoverBlock !== -1) { state.hoverBlock = -1; renderTimeline(); } return; }
      if (idx !== state.hoverBlock) { state.hoverBlock = idx; renderTimeline(); }
      cv.title = tooltipFor(idx);
    });
    cv.addEventListener('mouseleave', function () { state.hoverBlock = -1; if (state.result) renderTimeline(); });
    window.addEventListener('resize', function () { if (state.result) renderTimeline(); });
  }

  function tooltipFor(idx) {
    var b = state.result.blocks[idx];
    var parts = ['块 ' + idx + ' · 帧 ' + b.start + '+' + b.len, '席位: ' + (b.seat >= 0 ? 'CH' + b.seat : '空席')];
    b.channels.forEach(function (c, i) {
      parts.push('CH' + i + ' RMS=' + Math.round(c.rms) + ' ' + zoneText(c.zone) + (c.open ? ' 开' : ' 关') + ' g=' + c.firstGain + '→' + c.lastGain);
    });
    return parts.join('\n');
  }
  function zoneText(z) { return z === 'H' ? '高区' : z === 'L' ? '低区' : '中区'; }

  /* ---------------- 块详情与表格 ---------------- */
  function selectBlock(idx, ensureVisible) {
    state.selectedBlock = idx;
    renderInspector();
    renderTimeline();
    if (ensureVisible) {
      var pageIdx = state.visibleBlocks.indexOf(idx);
      if (pageIdx >= 0) {
        var pg = Math.floor(pageIdx / PAGE_SIZE);
        if (pg !== state.page) { state.page = pg; renderTable(); }
        else renderTable();
      }
    }
  }

  function renderInspector() {
    var r = state.result;
    var b = r.blocks[state.selectedBlock];
    $('inspectorTitle').textContent = '块 ' + b.index + ' / ' + (r.blockCount - 1);
    var kv = $('blockKv');
    kv.innerHTML = '';
    var items = [
      ['帧范围', b.start + ' – ' + (b.start + b.len - 1) + '（实有 ' + b.len + ' 帧）'],
      ['时间', fmtTime(b.start / 48000) + ' – ' + fmtTime((b.start + b.len) / 48000)],
      ['发言席', b.seat >= 0 ? 'CH' + b.seat + '（' + state.cfg.tracks[b.seat].name + '）' : '空席（全部目标 0）'],
      ['开路通道', b.openList.length ? b.openList.map(function (c) { return 'CH' + c; }).join(', ') : '无'],
      ['排序结果', b.ranking.length ? b.ranking.map(function (c) { return 'CH' + c; }).join(' › ') : '—'],
    ];
    items.forEach(function (it) {
      var d = document.createElement('div');
      d.className = 'item';
      d.innerHTML = '<div class="k"></div><div class="v" style="font-size:13.5px"></div>';
      d.querySelector('.k').textContent = it[0];
      d.querySelector('.v').textContent = it[1];
      kv.appendChild(d);
    });
    // 每通道判门依据 + 所选帧增益
    b.channels.forEach(function (c, i) {
      var d = document.createElement('div');
      d.className = 'item';
      d.style.borderLeft = '3px solid var(--ch' + i + ')';
      d.innerHTML = '<div class="k"></div><div class="v"></div><div style="font-size:11.5px;color:var(--fg-faint);margin-top:3px"></div>';
      d.querySelector('.k').textContent = 'CH' + i + ' ' + state.cfg.tracks[i].name;
      d.querySelector('.v').innerHTML =
        'RMS <b>' + Math.round(c.rms) + '</b> <span class="zone-' + c.zone + '">' + zoneText(c.zone) + '</span> ' +
        (c.open ? '开门' : '关闭') + ' · 高连' + c.highRun + ' 低连' + c.lowRun;
      d.querySelector('div:last-child').textContent =
        '目标 ' + c.target + ' · ' + c.fadeState + ' · 帧增益 ' + c.firstGain + ' → ' + c.lastGain +
        '（淡化 from ' + c.snapshot.from + ' to ' + c.snapshot.to + ' elapsed ' + c.snapshot.elapsed + '）';
      kv.appendChild(d);
    });
  }

  function renderTable() {
    var r = state.result;
    var head = $('tableHead');
    var body = $('tableBody');
    head.innerHTML = '';
    body.innerHTML = '';

    var hdr = document.createElement('tr');
    ['块', '时间', '席位', '开路'].forEach(function (t) {
      var th = document.createElement('th'); th.textContent = t; hdr.appendChild(th);
    });
    for (var hci = 0; hci < r.trackCount; hci++) {
      var th = document.createElement('th');
      th.innerHTML = '<span class="mini-dot" style="background:var(--ch' + hci + ')"></span>CH' + hci;
      hdr.appendChild(th);
    }
    head.appendChild(hdr);

    var slice = state.visibleBlocks.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
    slice.forEach(function (idx) {
      var b = r.blocks[idx];
      var tr = document.createElement('tr');
      if (idx === state.selectedBlock) tr.className = 'selected';
      tr.appendChild(td(String(b.index)));
      tr.appendChild(td(fmtTime(b.start / 48000).slice(0, 8)));
      var seatTd = td(b.seat >= 0 ? 'CH' + b.seat : '—');
      if (b.seat >= 0) seatTd.style.color = 'var(--ch' + b.seat + ')';
      seatTd.style.fontWeight = '700';
      tr.appendChild(seatTd);
      tr.appendChild(td(String(b.openList.length)));
      b.channels.forEach(function (c, i) {
        var tdEl = document.createElement('td');
        tdEl.style.fontFamily = 'var(--mono)';
        tdEl.innerHTML = '<span class="zone-' + c.zone + '">' + c.zone + '</span> ' +
          (c.open ? '开' : '关') + ' ' + c.firstGain;
        tdEl.title = 'RMS ' + Math.round(c.rms) + ' · 目标 ' + c.target + ' · ' + c.fadeState +
          ' · 首帧增益 ' + c.firstGain + ' 末帧 ' + c.lastGain;
        tr.appendChild(tdEl);
      });
      tr.addEventListener('click', function () { selectBlock(idx, false); renderTable(); });
      body.appendChild(tr);
    });

    var pages = Math.max(1, Math.ceil(state.visibleBlocks.length / PAGE_SIZE));
    $('pageInfo').textContent = '第 ' + (state.page + 1) + '/' + pages + ' 页 · 共 ' + state.visibleBlocks.length + ' 块';
    $('prevPage').disabled = state.page === 0;
    $('nextPage').disabled = state.page >= pages - 1;
  }
  function td(text) { var d = document.createElement('td'); d.textContent = text; return d; }

  function bindPager() {
    $('prevPage').addEventListener('click', function () { state.page = Math.max(0, state.page - 1); renderTable(); });
    $('nextPage').addEventListener('click', function () {
      var pages = Math.max(1, Math.ceil(state.visibleBlocks.length / PAGE_SIZE));
      state.page = Math.min(pages - 1, state.page + 1); renderTable();
    });
    $('onlyChange').addEventListener('change', function () {
      state.onlyChange = this.checked; state.page = 0; buildVisibleBlocks(); renderTable();
    });
  }

  /* ---------------- 图例与摘要 ---------------- */
  function renderLegendAndMeta() {
    var r = state.result;
    $('legend').innerHTML = '';
    var defs = [
      ['发言席分段', 'var(--accent)', 0.4],
      ['RMS 柱（亮=开路）', null, 0],
      ['增益包络', null, 0],
      ['high 阈值', 'var(--critical)', 0.9],
      ['low 阈值', 'var(--good)', 0.9],
    ];
    defs.forEach(function (d) {
      var li = document.createElement('span');
      li.className = 'li';
      li.innerHTML = '<span class="sw"></span><span></span>';
      li.querySelector('span:last-child').textContent = d[0];
      if (d[1]) li.querySelector('.sw').style.background = d[1];
      else li.querySelector('.sw').style.background = 'var(--fg-faint)';
      $('legend').appendChild(li);
    });
    var changes = 0;
    for (var i = 1; i < r.blockCount; i++) if (r.blocks[i].seat !== r.blocks[i - 1].seat) changes++;
    var activeFrames = 0;
    for (var f2 = 0; f2 < r.frames; f2++) if (r.output[f2] !== 0) activeFrames++;
    $('tlMeta').innerHTML =
      '<span>帧数 <b>' + r.frames + '</b></span>' +
      '<span>时长 <b>' + fmtTime(r.frames / 48000) + '</b></span>' +
      '<span>块 <b>' + r.blockCount + '</b>（' + r.block + ' 帧/块）</span>' +
      '<span>淡化 <b>' + r.fade + '</b> 帧</span>' +
      '<span>切席次数 <b>' + changes + '</b></span>' +
      '<span>输出非静音帧 <b>' + activeFrames + '</b></span>';

    var sel = $('sourceSel');
    sel.innerHTML = '';
    [['混音输出', -1]].concat(
      state.cfg.tracks.map(function (t, i) { return ['CH' + i + ' 原始 ' + t.name, i]; })
    ).forEach(function (opt) {
      var o = document.createElement('option');
      o.value = String(opt[1]); o.textContent = opt[0];
      sel.appendChild(o);
    });
  }

  /* ---------------- 试听 ---------------- */
  function ensureCtx() {
    if (!state.audioCtx) state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
    return state.audioCtx;
  }
  function int16ToBuffer(ctx, samples) {
    var buf = ctx.createBuffer(1, samples.length, 48000);
    var data = buf.getChannelData(0);
    for (var i = 0; i < samples.length; i++) data[i] = samples[i] / 32768;
    return buf;
  }
  function currentSamples() {
    var which = parseInt($('sourceSel').value, 10);
    return which < 0 ? state.result.output : state.cfg.tracks[which].samples;
  }
  function makeNode(offset) {
    var ctx = ensureCtx();
    var node = ctx.createBufferSource();
    node.buffer = int16ToBuffer(ctx, currentSamples());
    node.connect(ctx.destination);
    node.start(0, offset);
    node.onended = function () {
      if (state.sourceNode !== node) return; // 被 stop/切源替换，忽略
      state.sourceNode = null;
      state.playing = false;
      state.playOffset = 0;
      $('playBtn').textContent = '试听';
      cancelAnimationFrame(state.rafId);
      renderTimeline();
      updatePos();
    };
    state.sourceNode = node;
    state.playStartCtx = ctx.currentTime;
    state.playing = true;
    $('playBtn').textContent = '暂停';
    tickPos();
  }
  function stopPlayback(resetOffset) {
    if (state.sourceNode) {
      try { state.sourceNode.onended = null; state.sourceNode.stop(); } catch (e) { /* already stopped */ }
      state.sourceNode = null;
    }
    state.playing = false;
    if (resetOffset) state.playOffset = 0;
    cancelAnimationFrame(state.rafId);
    var pb = $('playBtn');
    if (pb) pb.textContent = state.playOffset > 0 ? '继续' : '试听';
  }
  function getPlayPosition() {
    if (state.playing && state.audioCtx) {
      return Math.min(state.result.frames / 48000,
        state.playOffset + (state.audioCtx.currentTime - state.playStartCtx));
    }
    return state.playOffset || 0;
  }
  function tickPos() {
    updatePos();
    if (state.playing) {
      renderTimeline();
      state.rafId = requestAnimationFrame(tickPos);
    }
  }
  function updatePos() {
    if (!state.result) return;
    $('playPos').textContent = fmtTime(getPlayPosition()) + ' / ' + fmtTime(state.result.frames / 48000);
  }
  function bindTransport() {
    $('playBtn').addEventListener('click', function () {
      if (!state.result) return;
      if (state.playing) {
        state.playOffset = getPlayPosition();
        stopPlayback(false);
      } else {
        makeNode(state.playOffset || 0);
      }
    });
    $('stopBtn').addEventListener('click', function () {
      stopPlayback(true);
      updatePos();
      renderTimeline();
    });
    $('sourceSel').addEventListener('change', function () {
      stopPlayback(true);
      updatePos();
      renderTimeline();
    });
  }

  /* ---------------- 导出 ---------------- */
  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 500);
  }
  function bindExport() {
    $('exportWavBtn').addEventListener('click', function () {
      if (!state.result) return;
      var buf = E.encodeWav(48000, state.result.output);
      downloadBlob(new Blob([buf], { type: 'audio/wav' }), 'mixer-output-48k-mono-pcm16.wav');
      $('exportNote').hidden = false;
      toast('已生成 PCM16 WAV：' + state.result.frames + ' 帧');
    });
    $('exportCfgBtn').addEventListener('click', function () {
      if (!state.cfg) return;
      var out = {
        block: state.cfg.block, fade: state.cfg.fade,
        tracks: state.cfg.tracks.map(function (t, i) {
          return { file: t.name, priority: t.priority, high: t.high, low: t.low };
        }),
      };
      downloadBlob(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }), 'routing.current.json');
      $('exportNote').hidden = false;
      toast('已导出当前阈值与优先级配置');
    });
  }

  /* ---------------- 总渲染 ---------------- */
  function renderAll() {
    renderTimeline();
    renderInspector();
    buildVisibleBlocks();
    renderTable();
    renderLegendAndMeta();
    updatePos();
  }

  /* ---------------- 启动 ---------------- */
  document.addEventListener('DOMContentLoaded', function () {
    initTheme();
    setDropHandlers();
    bindParamEdits();
    bindTimeline();
    bindPager();
    bindTransport();
    bindExport();
    $('sampleBtn').addEventListener('click', function () {
      pendingFiles = []; pendingRouting = null;
      loadSampleBundle();
    });
    loadSampleBundle(); // 首屏即进入真实工作状态
  });
})();
