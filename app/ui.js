/*
 * UI controller for the light-reuse validation page.
 * Depends on app/engine.js (window.LightReuseEngine) and app/sample-scene.js
 * (window.DEFAULT_SCENE). No frameworks, no network dependencies.
 */
(function () {
  'use strict';

  var Engine = window.LightReuseEngine;
  if (!Engine) {
    document.body.innerHTML = '<p style="padding:40px;color:#f85149">engine.js 未能加载。</p>';
    return;
  }

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    datasetName: $('datasetName'), datasetMeta: $('datasetMeta'),
    fileInput: $('fileInput'), loadSampleBtn: $('loadSampleBtn'),
    seedInput: $('seedInput'), randomSeedBtn: $('randomSeedBtn'),
    recomputeBtn: $('recomputeBtn'), computeStats: $('computeStats'),
    prevFrameBtn: $('prevFrameBtn'), frameLabel: $('frameLabel'), nextFrameBtn: $('nextFrameBtn'),
    frameSlider: $('frameSlider'), frameJump: $('frameJump'), jumpBtn: $('jumpBtn'), lastFrameBtn: $('lastFrameBtn'),
    viewMode: $('viewMode'), normMode: $('normMode'), showGrid: $('showGrid'), showLabels: $('showLabels'),
    exportBtn: $('exportBtn'), copyJsonBtn: $('copyJsonBtn'), selfCheckBtn: $('selfCheckBtn'), exportStatus: $('exportStatus'),
    canvasWrap: $('canvasWrap'), canvasBox: $('canvasBox'), baseCanvas: $('baseCanvas'), overlayCanvas: $('overlayCanvas'),
    legend: $('legend'), hoverReadout: $('hoverReadout'),
    canvasFrameTitle: $('canvasFrameTitle'), sizeBadge: $('sizeBadge'), selBadge: $('selBadge'),
    inspectorEmpty: $('inspectorEmpty'), inspHead: $('inspHead'), inspBody: $('inspBody'),
    toast: $('toast')
  };
  var baseCtx = els.baseCanvas.getContext('2d');
  var overlayCtx = els.overlayCanvas.getContext('2d');

  var LIGHT_COLORS = ['#4fc3f7', '#81c784', '#ffd54f', '#ff8a65', '#ba68c8', '#4dd0e1', '#f06292', '#aed581'];
  var RAMP_STOPS = [
    [0.00, [0, 0, 0]],
    [0.15, [18, 26, 64]],
    [0.35, [20, 90, 170]],
    [0.55, [0, 170, 200]],
    [0.72, [60, 220, 150]],
    [0.86, [250, 214, 80]],
    [1.00, [255, 255, 255]]
  ];
  var FIXED_NORM_BRIGHT256 = 8 * 4096 * 255; // 8,355,840

  var state = {
    scene: null,        // working scene (seed may be edited)
    datasetName: '',
    datasetBase: 'scene',
    res: null,
    frame: 0,
    selected: -1,
    hover: -1,
    frameMax: [],
    allMaxBright: 1,
    computeMs: 0
  };
  var runSeq = 0;
  var toastTimer = null;

  /* ---------------- helpers ---------------- */

  function toast(msg, isError) {
    els.toast.textContent = msg;
    els.toast.className = 'toast show' + (isError ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.className = 'toast'; }, 2600);
  }

  function cloneJson(obj) { return JSON.parse(JSON.stringify(obj)); }

  function hexToRgb(hex) {
    var n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function lightRgb(k) { return hexToRgb(LIGHT_COLORS[k]); }

  function rampColor(t) {
    if (t <= 0) return RAMP_STOPS[0][1].slice();
    if (t >= 1) return RAMP_STOPS[RAMP_STOPS.length - 1][1].slice();
    for (var s = 0; s < RAMP_STOPS.length - 1; s++) {
      var a = RAMP_STOPS[s], b = RAMP_STOPS[s + 1];
      if (t >= a[0] && t <= b[0]) {
        var u = (t - a[0]) / (b[0] - a[0]);
        return [
          Math.round(a[1][0] + (b[1][0] - a[1][0]) * u),
          Math.round(a[1][1] + (b[1][1] - a[1][1]) * u),
          Math.round(a[1][2] + (b[1][2] - a[1][2]) * u)
        ];
      }
    }
    return [255, 255, 255];
  }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    if (s === 0) { var v = Math.round(l * 255); return [v, v, v]; }
    function hue2rgb(p, q, t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    }
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    var p = 2 * l - q;
    return [
      Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
      Math.round(hue2rgb(p, q, h) * 255),
      Math.round(hue2rgb(p, q, h - 1 / 3) * 255)
    ];
  }

  function surfaceRgb(surface) {
    // Stable hash so the same surface id always gets the same colour.
    var h = (Math.imul(surface | 0, 374761393) >>> 0) % 360;
    return hslToRgb(h, 0.62, 0.56);
  }

  function validateScene(scene) {
    if (!scene || typeof scene !== 'object') throw new Error('顶层不是 JSON 对象');
    if (!Number.isInteger(scene.width) || scene.width <= 0) throw new Error('width 必须为正整数');
    if (!Number.isInteger(scene.height) || scene.height <= 0) throw new Error('height 必须为正整数');
    if (!Number.isInteger(scene.seed) || scene.seed < 0 || scene.seed > 4294967295) {
      throw new Error('seed 必须是 0–4294967295 的无符号整数');
    }
    if (!Array.isArray(scene.frames) || scene.frames.length === 0) throw new Error('frames 必须是非空数组');
    var N = scene.width * scene.height;
    scene.frames.forEach(function (fr, f) {
      if (!Array.isArray(fr) || fr.length !== N) {
        throw new Error('第 ' + f + ' 帧应有 ' + N + ' 个像素，实际 ' + (Array.isArray(fr) ? fr.length : '非数组'));
      }
      var p0 = fr[0];
      if (!p0 || !Array.isArray(p0.local) || p0.local.length !== 2 ||
          !Array.isArray(p0.score) || p0.score.length !== 8) {
        throw new Error('像素字段不符合约定（local 2 项、score 8 项）');
      }
    });
  }

  /* ---------------- scene loading / recompute ---------------- */

  function loadSceneObject(scene, name, baseName) {
    validateScene(scene);
    state.scene = cloneJson(scene);
    state.datasetName = name || '未命名场景';
    state.datasetBase = baseName || (name ? name.replace(/\.json$/i, '').replace(/[^\w一-龥_-]+/g, '_') : 'scene');
    state.frame = 0;
    state.selected = -1;
    state.hover = -1;
    els.datasetName.textContent = state.datasetName;
    els.seedInput.value = String(state.scene.seed);
    els.frameSlider.max = String(state.scene.frames.length - 1);
    els.frameJump.max = String(state.scene.frames.length - 1);
    els.selBadge.textContent = '未选择像素';
    els.inspectorEmpty.hidden = false;
    els.inspHead.hidden = true;
    els.inspBody.hidden = true;
    layoutCanvas();
    recompute();
  }

  async function recompute() {
    var seq = ++runSeq;
    var raw = els.seedInput.value.trim();
    var parsed = Number(raw);
    if (raw === '' || !Number.isInteger(parsed) || parsed < 0 || parsed > 4294967295) {
      els.computeStats.innerHTML = '<span class="bad">种子非法：需为 0–4294967295 的整数，未重算。</span>';
      toast('种子非法，未重算', true);
      return false;
    }
    state.scene.seed = parsed >>> 0;
    els.recomputeBtn.disabled = true;
    els.computeStats.textContent = '计算中… seed=' + state.scene.seed + '（全帧两阶段）';
    // Let the "计算中" state paint before the synchronous engine pass.
    await new Promise(function (r) { setTimeout(r, 40); });
    if (seq !== runSeq) return false;

    var t0 = performance.now();
    var res;
    try {
      res = Engine.computeScene(state.scene);
    } catch (err) {
      els.recomputeBtn.disabled = false;
      els.computeStats.innerHTML = '<span class="bad">计算失败：' + escapeHtml(err.message) + '</span>';
      toast('计算失败：' + err.message, true);
      return false;
    }
    var ms = performance.now() - t0;
    if (seq !== runSeq) return false; // a newer recompute superseded this one

    state.res = res;
    state.computeMs = ms;
    state.frameMax = res.frames.map(function (fr) {
      var m = 0;
      for (var i = 0; i < fr.bright.length; i++) if (fr.bright[i] > m) m = fr.bright[i];
      return m;
    });
    var allMax = 0;
    state.frameMax.forEach(function (m) { if (m > allMax) allMax = m; });
    state.allMaxBright = allMax || 1;

    els.seedInput.value = String(state.scene.seed);
    els.datasetMeta.textContent =
      res.width + '×' + res.height + ' · ' + res.frames.length + ' 帧 · 累计 ' +
      (res.width * res.height * res.frames.length) + ' 像素 · seed=' + state.scene.seed;
    els.sizeBadge.textContent = res.width + '×' + res.height + ' / ' + (res.width * res.height) + ' px';

    var slots = Engine.totalSlots(state.scene);
    var budgetOk = ms < 8000;
    els.computeStats.innerHTML =
      '引擎计算耗时 <span class="' + (budgetOk ? 'ok' : 'bad') + '">' + ms.toFixed(1) + ' ms</span>' +
      '（8 秒预算 ' + (budgetOk ? '✓' : '✗ 超时') + '）\n' +
      '随机槽消耗 ' + slots.toLocaleString('en-US') + ' 个（每像素 7 槽，缺失/越界/零权均耗字）\n' +
      '已就绪：可跳帧、点像素、导出当前帧';
    els.recomputeBtn.disabled = false;

    state.frame = Math.max(0, Math.min(state.frame, res.frames.length - 1));
    setFrame(state.frame, true);
    layoutCanvas();
    publishCurrentExport();
    return true;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------- frame navigation ---------------- */

  function setFrame(f, keepInspector) {
    if (!state.res) return;
    var F = state.res.frames.length;
    f = Math.max(0, Math.min(F - 1, f | 0));
    state.frame = f;
    els.frameSlider.value = String(f);
    els.frameJump.value = String(f);
    els.frameLabel.textContent = '帧 ' + f + ' / ' + (F - 1);
    els.canvasFrameTitle.textContent = '帧 ' + f + '（第 ' + (f + 1) + ' / ' + F + ' 帧）';
    els.prevFrameBtn.disabled = (f === 0);
    els.nextFrameBtn.disabled = (f === F - 1);
    renderBase();
    updateSelBadge();
    if (state.selected >= 0) renderInspector();
    publishCurrentExport();
  }

  function updateSelBadge() {
    if (state.selected < 0 || !state.res) {
      els.selBadge.textContent = '未选择像素';
      return;
    }
    var W = state.res.width;
    var i = state.selected;
    els.selBadge.textContent = '选中 (' + (i % W) + ',' + ((i / W) | 0) + ') #' + i;
  }

  function publishCurrentExport() {
    try {
      window.__currentFrameExport = Engine.exportFrame(state.scene, state.res, state.frame);
    } catch (e) { /* ignore */ }
  }

  /* ---------------- canvas layout & rendering ---------------- */

  function layoutCanvas() {
    var dims = state.res || state.scene;
    if (!dims) return;
    var W = dims.width, H = dims.height;
    var availW = els.canvasWrap.clientWidth || W;
    var availH = Math.max(240, window.innerHeight - 340);
    var scale = Math.min(availW / W, availH / H);
    // Keep tiny grids from becoming absurdly huge? No: scale is bounded by
    // avail space; the sample 4x2 will fill the stage nicely.
    var boxW = Math.max(1, Math.round(W * scale));
    var boxH = Math.max(1, Math.round(H * scale));
    els.canvasBox.style.width = boxW + 'px';
    els.canvasBox.style.height = boxH + 'px';
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    els.overlayCanvas.width = Math.round(boxW * dpr);
    els.overlayCanvas.height = Math.round(boxH * dpr);
    overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawOverlay();
  }

  function currentNorm() {
    var view = els.viewMode.value;
    if (view !== 'bright') return 1;
    var mode = els.normMode.value;
    if (mode === 'fixed') return FIXED_NORM_BRIGHT256;
    if (mode === 'all') return state.allMaxBright;
    return state.frameMax[state.frame] || 1;
  }

  function renderBase() {
    if (!state.res) return;
    var W = state.res.width, H = state.res.height, N = W * H;
    var fr = state.res.frames[state.frame];
    var view = els.viewMode.value;
    var norm = currentNorm();

    if (els.baseCanvas.width !== W) els.baseCanvas.width = W;
    if (els.baseCanvas.height !== H) els.baseCanvas.height = H;

    var img = baseCtx.createImageData(W, H);
    var data = img.data;
    var framePixels = state.scene.frames[state.frame];

    for (var i = 0; i < N; i++) {
      var px = framePixels[i];
      var r = 0, g = 0, b = 0;
      if (view === 'bright') {
        var c = rampColor(fr.bright[i] / norm);
        r = c[0]; g = c[1]; b = c[2];
      } else if (view === 'surface') {
        var sc = surfaceRgb(px.surface);
        r = sc[0]; g = sc[1]; b = sc[2];
      } else {
        var ta = view === 'tlight' ? fr.temporal : fr.spatial;
        var L = ta.light[i];
        if (L < 0) {
          r = 17; g = 21; b = 31;
        } else {
          var lc = lightRgb(L);
          r = lc[0]; g = lc[1]; b = lc[2];
          if (view === 'slight' && ((px.visible >>> L) & 1) !== 1) {
            // Final selected light occluded: record stays valid, brightness 0.
            r = Math.round(r * 0.32 + 46);
            g = Math.round(g * 0.32 + 16);
            b = Math.round(b * 0.32 + 28);
          }
        }
      }
      var o = i * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
    }
    baseCtx.putImageData(img, 0, 0);
    updateLegend();
    drawOverlay();
  }

  function drawOverlay() {
    if (!state.res) return;
    var W = state.res.width, H = state.res.height;
    var boxW = els.canvasBox.clientWidth || W;
    var boxH = els.canvasBox.clientHeight || H;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    overlayCtx.clearRect(0, 0, boxW, boxH);

    var cw = boxW / W, ch = boxH / H;
    var showGrid = els.showGrid.checked;

    if (showGrid && cw >= 5) {
      overlayCtx.strokeStyle = 'rgba(255,255,255,0.15)';
      overlayCtx.lineWidth = 1;
      overlayCtx.beginPath();
      var x, y;
      for (x = 0; x <= W; x++) { overlayCtx.moveTo(x * cw + 0.5, 0); overlayCtx.lineTo(x * cw + 0.5, boxH); }
      for (y = 0; y <= H; y++) { overlayCtx.moveTo(0, y * ch + 0.5); overlayCtx.lineTo(boxW, y * ch + 0.5); }
      overlayCtx.stroke();
    }

    var view = els.viewMode.value;
    if (els.showLabels.checked && cw >= 26) {
      var fs = Math.max(9, Math.min(13, Math.floor(cw * 0.26)));
      overlayCtx.font = '600 ' + fs + 'px ' + 'Consolas, monospace';
      overlayCtx.textBaseline = 'top';
      var N = W * H;
      var fr = state.res.frames[state.frame];
      for (var i = 0; i < N; i++) {
        var cx = (i % W) * cw, cy = ((i / W) | 0) * ch;
        // index label top-left
        overlayCtx.fillStyle = 'rgba(0,0,0,0.55)';
        overlayCtx.fillText(String(i), cx + 3, cy + 2);
        overlayCtx.fillStyle = 'rgba(255,255,255,0.92)';
        overlayCtx.fillText(String(i), cx + 2, cy + 1);
        // light number centred for light views on roomy cells
        if ((view === 'tlight' || view === 'slight') && cw >= 36) {
          var ta = view === 'tlight' ? fr.temporal : fr.spatial;
          var L = ta.light[i];
          overlayCtx.font = '800 ' + Math.max(11, Math.min(22, Math.floor(cw * 0.42))) + 'px Consolas, monospace';
          overlayCtx.textAlign = 'center';
          overlayCtx.textBaseline = 'middle';
          overlayCtx.fillStyle = 'rgba(4,8,16,0.82)';
          var txt = L < 0 ? '–' : String(L);
          overlayCtx.fillText(txt, cx + cw / 2 + 1, cy + ch / 2 + 1);
          overlayCtx.fillStyle = 'rgba(255,255,255,0.95)';
          overlayCtx.fillText(txt, cx + cw / 2, cy + ch / 2);
          overlayCtx.textAlign = 'left';
          overlayCtx.textBaseline = 'top';
          overlayCtx.font = '600 ' + fs + 'px Consolas, monospace';
        }
      }
    }

    if (state.hover >= 0 && state.hover !== state.selected) {
      cellRect(state.hover, 'rgba(255,255,255,0.55)', 1.5, 0);
    }
    if (state.selected >= 0) {
      cellRect(state.selected, 'rgba(0,0,0,0.65)', 4, -1);
      cellRect(state.selected, '#ffeb3b', 2.2, 0);
    }
  }

  function cellRect(i, stroke, lw, inset) {
    var W = state.res.width, H = state.res.height;
    var boxW = els.canvasBox.clientWidth || W;
    var boxH = els.canvasBox.clientHeight || H;
    var cw = boxW / W, ch = boxH / H;
    var x = (i % W) * cw, y = ((i / W) | 0) * ch;
    overlayCtx.strokeStyle = stroke;
    overlayCtx.lineWidth = lw;
    overlayCtx.strokeRect(x + lw / 2 + inset, y + lw / 2 + inset, cw - lw - inset * 2, ch - lw - inset * 2);
  }

  function eventPixel(ev) {
    if (!state.res) return -1;
    var rect = els.overlayCanvas.getBoundingClientRect();
    var W = state.res.width, H = state.res.height;
    var x = Math.floor(((ev.clientX - rect.left) / rect.width) * W);
    var y = Math.floor(((ev.clientY - rect.top) / rect.height) * H);
    if (x < 0 || y < 0 || x >= W || y >= H) return -1;
    return y * W + x;
  }

  function updateHoverReadout(i) {
    if (i < 0 || !state.res) {
      els.hoverReadout.textContent = '把鼠标移到像素上查看坐标；点击像素查看两阶段明细。';
      return;
    }
    var W = state.res.width;
    var px = state.scene.frames[state.frame][i];
    var fr = state.res.frames[state.frame];
    els.hoverReadout.innerHTML =
      '像素 <b>(' + (i % W) + ',' + ((i / W) | 0) + ')</b> #' + i +
      ' · surface=<b>' + px.surface + '</b>' +
      ' · temporal 灯 ' + (fr.temporal.light[i] < 0 ? 'null' : fr.temporal.light[i]) +
      ' · spatial 灯 ' + (fr.spatial.light[i] < 0 ? 'null' : fr.spatial.light[i]) +
      ' · brightness256=<b>' + fr.bright[i] + '</b>（显示 ' + (fr.bright[i] / 256).toFixed(2) + '）';
  }

  /* ---------------- inspector ---------------- */

  function selectPixel(i) {
    if (!state.res) return;
    var N = state.res.width * state.res.height;
    if (i < 0 || i >= N) return;
    state.selected = i;
    updateSelBadge();
    renderInspector();
    drawOverlay();
    if (window.matchMedia && window.matchMedia('(max-width: 1240px)').matches) {
      els.inspectorEmpty.scrollIntoView({ behavior: 'smooth', block: 'start' });
      els.inspHead.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function lightBadgeHtml(L) {
    if (L === null || L < 0) return '<span class="badge null">null</span>';
    return '<span class="badge light" style="background:' + LIGHT_COLORS[L] + '">灯 ' + L + '</span>';
  }

  function sourceText(row) {
    var s = row.source || {};
    if (row.stage === 'temporal' && row.slot === 0) {
      return '本地有序候选 local[0] = 灯 ' + s.light + '（当前分 ' + s.score + '）；n=1，w=' + s.score + '×256=' + row.w;
    }
    if (row.stage === 'temporal' && row.slot === 1) {
      return '本地有序候选 local[1] = 灯 ' + s.light + '（当前分 ' + s.score + '）；n=1，w=' + s.score + '×256=' + row.w;
    }
    if (row.stage === 'temporal' && row.slot === 2) {
      if (s.kind === 'prev' && (s.prevIndex === -1 || state.frame === 0)) {
        return '第一帧或 prev=-1：无对应像素；槽位仍消耗一个随机字，贡献为 0。';
      }
      return '上一帧对应像素 prev=' + s.prevIndex + ' 的第二阶段（最终）记录；来源像素 #' + s.sourcePixel +
        '，表面 ' + s.sourceSurface + ' / 当前表面 ' + s.currentSurface +
        '；来源 light=' + (s.sourceLight === null ? 'null' : s.sourceLight) +
        '，count=' + s.sourceCount + '，gain=' + s.sourceGain;
    }
    return s.name + '（' + (s.dir || s.kind) + '）→ 邻居像素 #' + s.neighborIndex + '，坐标 (' + s.neighborX + ',' + s.neighborY + ')' +
      '；表面 ' + s.sourceSurface + ' / 当前表面 ' + s.currentSurface +
      '；本帧一阶段快照 light=' + (s.sourceLight === null ? 'null' : s.sourceLight) +
      '，count=' + s.sourceCount + '，gain=' + s.sourceGain;
  }

  function slotRowHtml(row) {
    var cls = 'slot-row';
    var verdict;
    if (row.note.indexOf('越界') !== -1) { cls += ' skip'; verdict = '<span class="badge">越界 · 随机字照耗</span>'; }
    else if (row.note.indexOf('表面号不同') !== -1 || row.note.indexOf('拒绝') !== -1) { cls += ' reject'; verdict = '<span class="badge bad">表面不符 · 拒绝借样</span>'; }
    else if (row.w === 0 && row.n > 0) { cls += ' zero'; verdict = '<span class="badge warn">零权候选 · count 仍 +' + row.n + '</span>'; }
    else if (!row.compared) { cls += ' skip'; verdict = '<span class="badge">无贡献 · 耗字</span>'; }
    else if (row.won) { cls += ' won'; verdict = '<span class="badge good">比较通过 → 灯 ' + row.lightAfter + ' 入样</span>'; }
    else { verdict = '<span class="badge">比较未过 · 保持灯 ' + (row.lightAfter === null ? 'null' : row.lightAfter) + '</span>'; }

    var cmpHtml = '';
    if (row.cmp) {
      cmpHtml = '<div class="slot-cmp">' +
        'r·W′ = ' + row.cmp.lhs + '<br>' +
        'w·2³² = ' + row.cmp.rhs + '<br>' +
        '<span class="' + (row.cmp.less ? 'res-true' : 'res-false') + '">r·W′ ' +
        (row.cmp.less ? '&lt;' : '≥') + ' w·2³² ⇒ ' + (row.cmp.less ? '选中候选灯 ' + row.candidateLight : '等号/大于：保留原样本') +
        '</span></div>';
    }

    var noteCls = row.note.indexOf('不同') !== -1 || row.note.indexOf('拒绝') !== -1 ? 'bad'
      : (row.w === 0 && row.n > 0 ? 'warn' : '');

    return '<div class="' + cls + '">' +
      '<div class="slot-head"><span>#' + row.slot + ' ' + escapeHtml(row.label) + '</span>' + verdict + '</div>' +
      '<div class="slot-kv">' +
        '<span class="k">随机字 r</span><span>' + row.r + ' <span style="color:var(--text-faint)">' + row.rHex + '</span></span>' +
        '<span class="k">候选 n / w</span><span>n=' + row.n + '，w=' + row.w + '</span>' +
        '<span class="k">权重 W</span><span>' + row.weightBefore + ' → <b style="color:var(--text)">' + row.weightAfter + '</b></span>' +
        '<span class="k">候选数 C</span><span>' + row.countBefore + ' → <b style="color:var(--text)">' + row.countAfter + '</b></span>' +
      '</div>' +
      cmpHtml +
      '<div class="slot-note ' + noteCls + '">' + escapeHtml(sourceText(row)) + '</div>' +
      (row.note ? '<div class="slot-note ' + noteCls + '">📝 ' + escapeHtml(row.note) + '</div>' : '') +
    '</div>';
  }

  function renderInspector() {
    var f = state.frame, i = state.selected;
    var scene = state.scene, res = state.res;
    var W = res.width;
    var px = scene.frames[f][i];
    var tr = Engine.replayPixel(scene, res, f, i);
    var t = tr.temporal, s = tr.spatial;

    var okT = JSON.stringify(tr.temporal) === JSON.stringify(tr.temporalReplay);
    var okS = JSON.stringify(tr.spatial) === JSON.stringify(tr.spatialReplay);

    els.inspectorEmpty.hidden = true;
    els.inspHead.hidden = false;
    els.inspBody.hidden = false;

    els.inspHead.innerHTML =
      '<div class="coord">像素 (' + (i % W) + ', ' + ((i / W) | 0) + ')</div>' +
      '<div class="sub">index #' + i + '（从左到右、从上到下）· 帧 ' + f + ' / 共 ' + res.frames.length + ' 帧</div>';

    var visChips = '';
    for (var k = 0; k < 8; k++) {
      var on = ((px.visible >>> k) & 1) === 1;
      var sel = (s.light === k);
      visChips += '<span class="vis-chip ' + (on ? 'on' : '') + (sel ? ' sel' : '') +
        '"' + (on ? ' style="background:' + LIGHT_COLORS[k] + '"' : '') +
        ' title="灯 ' + k + ' ' + (on ? '可见（visible 位 ' + k + '=1）' : '被遮挡（位 ' + k + '=0）') + '">' + k + '</span>';
    }

    var scoreCells = '';
    for (var q = 0; q < 8; q++) {
      scoreCells += '<div class="score-cell ' + (s.light === q ? 'hot' : '') + '"><span class="l">灯' + q + '</span>' + px.score[q] + '</div>';
    }

    var prevText;
    if (f === 0) prevText = '首帧约定 prev=-1';
    else if (px.prev < 0) prevText = 'prev=-1（无对应像素）';
    else {
      var srcPx = scene.frames[f - 1][px.prev];
      var match = srcPx.surface === px.surface;
      prevText = 'prev=' + px.prev + ' → 上一帧 #' + px.prev +
        '，表面 ' + srcPx.surface + (match ? ' = 当前 ✓' : ' ≠ 当前 ' + px.surface + ' ✗ 拒绝');
    }

    var brightVerdict;
    if (s.light === null) {
      brightVerdict = '阶段二未选中灯 → brightness256 = 0';
    } else {
      var p = px.score[s.light];
      var visibleNow = ((px.visible >>> s.light) & 1) === 1;
      if (visibleNow) {
        brightVerdict = '灯 ' + s.light + ' 可见：8 × gain ' + s.gain + ' × 分 ' + p + ' = <b>' + tr.brightness256 + '</b>';
      } else {
        brightVerdict = '灯 ' + s.light + ' 被遮挡（visible 位 ' + s.light + '=0）：亮度置 0；spatial 记录不变，仍可供下一帧借用';
      }
    }

    var rowsHtml = tr.rows.map(slotRowHtml).join('');

    els.inspBody.innerHTML =
      '<dl class="fact-grid">' +
        '<dt>表面 surface</dt><dd>' + px.surface + '</dd>' +
        '<dt>prev 映射</dt><dd style="text-align:left">' + escapeHtml(prevText) + '</dd>' +
        '<dt>local 两灯</dt><dd>[' + px.local[0] + ', ' + px.local[1] + ']（有序可重复）</dd>' +
        '<dt>最终灯（spatial）</dt><dd>' + (s.light === null ? 'null' : '灯 ' + s.light) + '</dd>' +
      '</dl>' +
      '<div style="font-size:11.5px;color:var(--text-faint)">visible 位图（第 i 位 = 灯 i 可见；白框为最终选中灯）</div>' +
      '<div class="vis-row">' + visChips + '</div>' +
      '<div style="font-size:11.5px;color:var(--text-faint);margin-top:8px">8 灯当前像素整数分 score（0–255，高亮为最终选中灯）</div>' +
      '<div class="score-row">' + scoreCells + '</div>' +

      '<div class="stage-card temporal">' +
        '<h3>阶段一 · temporal（时序合并）<span class="tag">2 本地槽 + prev 最终样本槽</span></h3>' +
        '<div class="rec-grid">' +
          recCell('灯号 light', t.light === null ? 'null' : t.light, t.light !== null ? LIGHT_COLORS[t.light] : null) +
          recCell('权重 weight', t.weight) +
          recCell('候选数 count', t.count) +
          recCell('归一权重 gain', t.gain) +
        '</div>' +
      '</div>' +

      '<div class="stage-card spatial">' +
        '<h3>阶段二 · spatial（四邻空间）<span class="tag">以阶段一记录为起点 + 4 邻槽</span></h3>' +
        '<div class="rec-grid">' +
          recCell('灯号 light', s.light === null ? 'null' : s.light, s.light !== null ? LIGHT_COLORS[s.light] : null) +
          recCell('权重 weight', s.weight) +
          recCell('候选数 count', s.count) +
          recCell('归一权重 gain', s.gain) +
        '</div>' +
        '<div class="bright-line"><span>brightness256（整数）</span><span class="big">' + tr.brightness256 + '</span></div>' +
        '<div class="bright-line"><span>页面显示亮度 = ÷256</span><span class="disp">' + (tr.brightness256 / 256).toFixed(3) + '</span></div>' +
        '<div class="slot-note" style="margin-top:6px">' + brightVerdict + '</div>' +
      '</div>' +

      '<div class="insp-check">回放一致性（用存储的 7 个随机字重放本像素）：' +
        '<span class="badge ' + (okT ? 'good' : 'bad') + '">temporal ' + (okT ? '一致 ✓' : '不一致 ✗') + '</span> ' +
        '<span class="badge ' + (okS ? 'good' : 'bad') + '">spatial ' + (okS ? '一致 ✓' : '不一致 ✗') + '</span>' +
      '</div>' +

      '<div class="trace-title">逐槽轨迹（固定槽位 · 精确整数比较）</div>' +
      rowsHtml;
  }

  function recCell(k, v, color) {
    var style = color ? ' style="color:' + color + '"' : '';
    return '<div class="rec-cell"><div class="k">' + k + '</div><div class="v' + (k === '灯号 light' ? ' lightval' : '') + '"' + style + '>' + v + '</div></div>';
  }

  /* ---------------- legend ---------------- */

  function updateLegend() {
    var view = els.viewMode.value;
    if (view === 'bright') {
      var norm = currentNorm();
      var stops = RAMP_STOPS.map(function (st) {
        return 'rgb(' + st[1].join(',') + ') ' + Math.round(st[0] * 100) + '%';
      }).join(',');
      els.legend.innerHTML =
        '<span>亮度色标（显示值 = brightness256/256）</span>' +
        '<div style="flex:1 1 220px;min-width:160px">' +
          '<div class="legend-bar" style="background:linear-gradient(90deg,' + stops + ')"></div>' +
          '<div class="legend-ticks"><span>0</span><span>峰值归一 = ' + (norm / 256).toFixed(2) +
            (els.normMode.value === 'frame' ? '（本帧 max ' + state.frameMax[state.frame] + '）'
              : els.normMode.value === 'all' ? '（全帧 max ' + state.allMaxBright + '）' : '（理论上限）') +
            '</span></div>' +
        '</div>';
    } else if (view === 'surface') {
      els.legend.innerHTML = '<span>表面视图：颜色由 surface 编号经稳定哈希映射到 HSL，同表面同色；借样严格要求来源表面号与当前像素一致。</span>';
    } else {
      var which = view === 'tlight' ? '阶段一 temporal' : '阶段二 spatial（最终）';
      var chips = LIGHT_COLORS.map(function (c, k) {
        return '<span class="lg"><span class="sw" style="background:' + c + '"></span>灯' + k + '</span>';
      }).join('');
      els.legend.innerHTML =
        '<span>' + which + ' 选中灯号配色：</span><div class="light-legend">' + chips +
        '<span class="lg"><span class="sw" style="background:#11151f"></span>null</span>' +
        (view === 'slight' ? '<span class="lg"><span class="sw" style="background:#2e1a26"></span>选中但被遮挡（亮度 0）</span>' : '') +
        '</div>';
    }
  }

  /* ---------------- export / self-check ---------------- */

  function currentExportObject() {
    return Engine.exportFrame(state.scene, state.res, state.frame);
  }

  function downloadCurrentExport() {
    if (!state.res) return;
    var obj = currentExportObject();
    window.__lastFrameExport = obj;
    var json = JSON.stringify(obj, null, 2);
    var blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = state.datasetBase + '-frame-' + state.frame + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    els.exportStatus.innerHTML = '<span class="ok">已导出 frame ' + state.frame +
      '：' + obj.pixels.length + ' 像素，' + (blob.size / 1024).toFixed(1) + ' KB → ' +
      escapeHtml(a.download) + '</span>';
    toast('已导出帧 ' + state.frame + ' 的逐像素 JSON');
  }

  async function copyCurrentExport() {
    if (!state.res) return;
    var json = JSON.stringify(currentExportObject(), null, 2);
    try {
      await navigator.clipboard.writeText(json);
      els.exportStatus.innerHTML = '<span class="ok">当前帧 JSON 已复制到剪贴板（' + (json.length / 1024).toFixed(1) + ' KB）</span>';
      toast('JSON 已复制');
    } catch (e) {
      var ta = document.createElement('textarea');
      ta.value = json;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('JSON 已复制（兼容方式）'); }
      catch (_) { toast('复制失败，请用导出按钮', true); }
      ta.remove();
    }
  }

  async function runSelfCheck() {
    if (!state.res) return;
    els.selfCheckBtn.disabled = true;
    els.exportStatus.textContent = '自检中：均匀抽检 200 个像素的逐槽回放…';
    await new Promise(function (r) { setTimeout(r, 30); });
    var t0 = performance.now();
    var N = state.res.width * state.res.height;
    var total = state.scene.frames.length * N;
    var K = Math.min(200, total);
    var bad = 0;
    for (var k = 0; k < K; k++) {
      var flat = Math.floor(k * total / K);
      var f = Math.floor(flat / N), i = flat % N;
      var tr = Engine.replayPixel(state.scene, state.res, f, i);
      if (JSON.stringify(tr.temporal) !== JSON.stringify(tr.temporalReplay) ||
          JSON.stringify(tr.spatial) !== JSON.stringify(tr.spatialReplay)) {
        bad++;
      }
    }
    var ms = performance.now() - t0;
    els.exportStatus.innerHTML = bad === 0
      ? '<span class="ok">自检通过：均匀抽检 ' + K + ' 像素（跨 ' + state.scene.frames.length + ' 帧），7 槽回放与存储记录全部一致，' + ms.toFixed(0) + ' ms。</span>'
      : '<span class="bad">自检发现 ' + bad + ' 个像素回放不一致！</span>';
    toast(bad === 0 ? '抽检回放全部一致 ✓' : '自检发现不一致', bad !== 0);
    els.selfCheckBtn.disabled = false;
  }

  /* ---------------- built-in max-scale stress scene ---------------- */

  function makeStressScene() {
    // 4 frames x 300x200 = 240000 cumulative pixels (the stated ceiling).
    var W = 300, H = 200, FRAMES = 4, N = W * H;
    var s = 20261206 >>> 0;
    function rnd() { s = (Math.imul(1664525, s) + 1013904223) >>> 0; return s / 4294967296; }
    function ri(n) { return Math.floor(rnd() * n); }
    var frames = [];
    for (var f = 0; f < FRAMES; f++) {
      var fp = [];
      for (var i = 0; i < N; i++) {
        var x = i % W;
        var surface = (x < W / 2 ? 7 : 9);
        if (rnd() < 0.12) surface = [0, 3, 11, 65535][ri(4)];
        var prev = -1;
        if (f > 0) {
          var rr = rnd();
          prev = rr < 0.08 ? -1 : (rr < 0.55 ? i : ri(N));
        }
        var score = [];
        for (var k = 0; k < 8; k++) score.push(rnd() < 0.05 ? 0 : ri(256));
        fp.push({
          surface: surface,
          prev: prev,
          local: [ri(8), ri(8)],
          score: score,
          visible: rnd() < 0.88 ? 255 : ri(256)
        });
      }
      frames.push(fp);
    }
    return { width: W, height: H, seed: 20261206, frames: frames };
  }

  /* ---------------- wiring ---------------- */

  els.recomputeBtn.addEventListener('click', recompute);
  els.seedInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') recompute(); });
  els.randomSeedBtn.addEventListener('click', function () {
    els.seedInput.value = String((Math.random() * 4294967296) >>> 0);
    recompute();
  });
  els.loadSampleBtn.addEventListener('click', function () {
    loadSceneObject(window.DEFAULT_SCENE, '内置样例 scene.json（samples/light-reuse-cases.zip）', 'sample');
  });
  els.fileInput.addEventListener('change', function () {
    var file = els.fileInput.files && els.fileInput.files[0];
    if (file) handleFile(file);
    els.fileInput.value = '';
  });
  els.exportBtn.addEventListener('click', downloadCurrentExport);
  els.copyJsonBtn.addEventListener('click', copyCurrentExport);
  els.selfCheckBtn.addEventListener('click', runSelfCheck);

  els.prevFrameBtn.addEventListener('click', function () { setFrame(state.frame - 1); });
  els.nextFrameBtn.addEventListener('click', function () { setFrame(state.frame + 1); });
  els.lastFrameBtn.addEventListener('click', function () { setFrame(state.res.frames.length - 1); });
  els.jumpBtn.addEventListener('click', function () {
    var v = parseInt(els.frameJump.value, 10);
    if (Number.isInteger(v)) setFrame(v);
  });
  els.frameJump.addEventListener('keydown', function (e) { if (e.key === 'Enter') { var v = parseInt(els.frameJump.value, 10); if (Number.isInteger(v)) setFrame(v); } });
  els.frameSlider.addEventListener('input', function () { setFrame(parseInt(els.frameSlider.value, 10)); });

  els.viewMode.addEventListener('change', renderBase);
  els.normMode.addEventListener('change', renderBase);
  els.showGrid.addEventListener('change', drawOverlay);
  els.showLabels.addEventListener('change', drawOverlay);

  els.overlayCanvas.addEventListener('pointermove', function (e) {
    var i = eventPixel(e);
    state.hover = i;
    updateHoverReadout(i);
    drawOverlay();
  });
  els.overlayCanvas.addEventListener('pointerleave', function () {
    state.hover = -1;
    updateHoverReadout(-1);
    drawOverlay();
  });
  els.overlayCanvas.addEventListener('click', function (e) {
    var i = eventPixel(e);
    if (i >= 0) selectPixel(i);
  });

  window.addEventListener('resize', function () { layoutCanvas(); });
  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(function () { layoutCanvas(); });
    ro.observe(els.canvasWrap);
  }

  // Keyboard frame navigation (ignore when typing in form fields).
  document.addEventListener('keydown', function (e) {
    var t = e.target;
    var tag = t && t.tagName ? t.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || (t && t.isContentEditable)) return;
    if (e.key === 'ArrowLeft') { setFrame(state.frame - 1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { setFrame(state.frame + 1); e.preventDefault(); }
  });

  // Drag & drop scene.json anywhere.
  var dragDepth = 0;
  function hasFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') !== -1; }
  document.addEventListener('dragenter', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    els.canvasWrap.classList.add('dragover');
  });
  document.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('dragleave', function (e) {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.canvasWrap.classList.remove('dragover');
  });
  document.addEventListener('drop', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    els.canvasWrap.classList.remove('dragover');
    var files = e.dataTransfer.files || [];
    var file = null;
    for (var k = 0; k < files.length; k++) { if (/\.json$/i.test(files[k].name)) { file = files[k]; break; } }
    if (!file && files.length) file = files[0];
    if (file) handleFile(file);
  });

  async function handleFile(file) {
    try {
      var text = await file.text();
      var scene = JSON.parse(text);
      loadSceneObject(scene, file.name, file.name.replace(/\.json$/i, ''));
      toast('已载入 ' + file.name);
    } catch (err) {
      toast('场景文件无效：' + err.message, true);
      els.computeStats.innerHTML = '<span class="bad">载入失败：' + escapeHtml(err.message) + '</span>';
    }
  }

  // Stress-scene entry point used by the "满额压测" button and automation.
  window.LightReuseApp = {
    engine: Engine,
    getState: function () {
      return {
        dataset: state.datasetName,
        seed: state.scene ? state.scene.seed : null,
        width: state.res ? state.res.width : null,
        height: state.res ? state.res.height : null,
        frameCount: state.res ? state.res.frames.length : 0,
        cumulativePixels: state.scene ? state.scene.width * state.scene.height * state.scene.frames.length : 0,
        frame: state.frame,
        selected: state.selected,
        computeMs: state.computeMs
      };
    },
    loadSceneObject: loadSceneObject,
    loadStressScene: function () { loadSceneObject(makeStressScene(), '内置满额压测场景（4×300×200 = 240000 像素）', 'stress-240k'); },
    setSeed: function (n) { els.seedInput.value = String(n >>> 0); return recompute(); },
    recompute: recompute,
    gotoFrame: function (f) { setFrame(f); return state.frame; },
    selectPixel: selectPixel,
    getFrameExport: function (f) { return Engine.exportFrame(state.scene, state.res, f == null ? state.frame : f); },
    downloadCurrentExport: downloadCurrentExport,
    runSelfCheck: runSelfCheck
  };
  window.__lightReuse = window.LightReuseApp;

  // Add the stress button dynamically? It is referenced in HTML? No — add one
  // to the data section via DOM to keep index.html lean.
  (function addStressButton() {
    var btn = document.createElement('button');
    btn.className = 'ghost';
    btn.style.marginTop = '8px';
    btn.style.width = '100%';
    btn.textContent = '⚡ 生成满额压测场景（累计 240000 像素）';
    btn.addEventListener('click', function () { window.LightReuseApp.loadStressScene(); toast('已生成 24 万像素压测场景，开始全帧计算…'); });
    els.loadSampleBtn.parentNode.parentNode.appendChild(btn);
  })();

  /* ---------------- init ---------------- */
  layoutCanvas();
  if (window.DEFAULT_SCENE) {
    loadSceneObject(window.DEFAULT_SCENE, '内置样例 scene.json（samples/light-reuse-cases.zip）', 'sample');
  } else {
    els.computeStats.innerHTML = '<span class="bad">未找到内置样例 app/sample-scene.js</span>';
  }
})();
