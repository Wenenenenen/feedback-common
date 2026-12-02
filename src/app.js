/* ============================================================
 * 界面控制器：场景状态、剖面绘制、拖动货载、扫角台账与 CSV
 * ============================================================ */
(function () {
  'use strict';

  var E = window.BargeEngine;
  var SAMPLE = window.BARGE_SAMPLE;

  var DEFAULT_ANGLES = [-20, 0, 20];

  var state = {
    raw: null,          /* 可编辑的场景数据（浅拷贝，环引用原数组） */
    scene: null,        /* 校验后的场景 */
    result: null,       /* { rows, zones, intervals, elapsedMs } */
    angleIndex: 0,
    desiredAngle: 0,
    selectedCargo: -1,
    drag: null,
    sweepPending: false
  };

  var $ = function (id) { return document.getElementById(id); };
  var angleDebounce = null;
  var nudgeTimer = null;

  /* ---------------- 小工具 ---------------- */
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function fmt(v, digits) {
    if (v == null || !isFinite(v)) return '—';
    if (Math.abs(v) < 1e-12) return '0';
    var d = digits == null ? 3 : digits;
    var s = v.toFixed(d);
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    if (s === '-0') s = '0';
    return s;
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function css(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }
  function isDark() {
    var attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark') return true;
    if (attr === 'light') return false;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  var toastTimer = null;
  function toast(text) {
    var el = $('toast');
    el.textContent = text;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('on'); }, 2000);
  }

  /* ---------------- 角度解析 ---------------- */
  function parseAngles(text) {
    var parts = String(text).split(/[\s,，;；]+/);
    var seen = {}, out = [], rounded = 0, dropped = 0, invalid = 0;
    for (var i = 0; i < parts.length; i++) {
      var raw = parts[i].trim().replace(/[°度]$/, '');
      if (!raw) continue;
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(raw)) { invalid++; continue; }
      var v = parseFloat(raw);
      var r = Math.round(v);
      if (Math.abs(v - r) > 1e-9) rounded++;
      var key = String(r);
      if (seen[key]) { dropped++; continue; }
      seen[key] = true;
      out.push(r);
    }
    out.sort(function (a, b) { return a - b; });
    var capped = 0;
    if (out.length > E.MAX_ANGLES) { capped = out.length - E.MAX_ANGLES; out = out.slice(0, E.MAX_ANGLES); }
    return { angles: out, rounded: rounded, dropped: dropped, invalid: invalid, capped: capped };
  }

  function anglesToText(angles) {
    return angles.join(', ');
  }

  /* ---------------- 场景装载 ---------------- */
  function cloneRaw(src) {
    return JSON.parse(JSON.stringify(src));
  }

  function applyRaw(raw, opts) {
    opts = opts || {};
    var v = E.validateScene(raw);
    if (v.errors.length) {
      showBanner(v, raw);
      return false;
    }
    hideBanner();
    state.raw = cloneRaw(raw);
    state.scene = v.scene;
    state.selectedCargo = -1;
    state.drag = null;
    $('sceneName').textContent = (opts.name || '导入场景') + ' · ' + v.scene.holds.length + ' 舱 / ' +
      v.scene.cargo.length + ' 载';
    if (v.warnings.length && opts.warn) toast(v.warnings[0]);
    buildControls();
    setAngles(v.scene.angles.length ? v.scene.angles.slice() : DEFAULT_ANGLES.slice(), true);
    return true;
  }

  /* 只更新不改变几何的字段；校验失败保留上次结果 */
  function commitLight(mutator, opts) {
    var draft = cloneRaw(state.raw);
    mutator(draft);
    /* 几何没变：复用已校验的环，只重验质量 / 密度 / 载荷 / 舱状态 */
    var v = E.validateSceneLight(draft, { scene: state.scene }) || E.validateScene(draft);
    if (v.errors.length) {
      showBanner(v, draft);
      return false;
    }
    hideBanner();
    state.raw = draft;
    var sc = state.scene;
    sc.hull = v.scene.hull;
    sc.cargo = v.scene.cargo;
    sc.density = v.scene.density;
    sc.totalMass = v.scene.totalMass;
    sc.holds = v.scene.holds;
    if (opts && opts.keepAngles !== true) setAnglesFromRaw();
    else scheduleSweep();
    return true;
  }

  function setAnglesFromRaw() {
    var parsed = parseAngles(anglesToText(state.raw.angles || []));
    if (!parsed.angles.length) parsed.angles = DEFAULT_ANGLES.slice();
    setAngles(parsed.angles, false);
  }

  function setAngles(angles, fromScene) {
    clearTimeout(angleDebounce);
    angles = angles.slice(0, E.MAX_ANGLES);
    state.raw.angles = angles;
    $('anglesInput').value = anglesToText(angles);
    if (!fromScene) $('anglesInput').dataset.dirty = '';
    scheduleSweep();
  }

  /* ---------------- 错误横幅 ---------------- */
  function showBanner(validation, raw) {
    var banner = $('errorBanner');
    banner.hidden = false;
    var ul = $('errorList');
    ul.innerHTML = '';
    var errs = validation.errors.slice(0, 6);
    for (var i = 0; i < errs.length; i++) {
      var li = document.createElement('li');
      li.textContent = errs[i];
      ul.appendChild(li);
    }
    if (validation.errors.length > errs.length) {
      var more = document.createElement('li');
      more.textContent = '…共 ' + validation.errors.length + ' 条';
      ul.appendChild(more);
    }
    var note = '红色标出导致相交的边。';
    if (state.result) {
      note += '剖面、台账与 CSV 仍是上一次的有效结果（' + state.result.rows.length + ' 个角度）。';
    } else {
      note += '尚未有有效结果。';
    }
    $('errorNote').textContent = note;
    drawErrorThumb(validation.marks || [], raw);
  }

  function hideBanner() {
    $('errorBanner').hidden = true;
  }

  function ringOf(raw, holdIndex, outerRef) {
    if (holdIndex === -1) return raw.outer || null;
    if (holdIndex === -2) return outerRef || (raw && raw.outer) || null;
    if (holdIndex >= 0 && raw.holds && raw.holds[holdIndex]) return raw.holds[holdIndex].ring || null;
    return null;
  }

  function drawErrorThumb(marks, raw) {
    var svg = $('errorThumb');
    var W = 132, H = 96, pad = 7;
    var NS = 'http://www.w3.org/2000/svg';
    svg.innerHTML = '';
    var rings = [];
    if (raw) {
      if (Array.isArray(raw.outer)) rings.push({ ring: raw.outer, outer: true, idx: -1 });
      if (Array.isArray(raw.holds)) {
        raw.holds.forEach(function (h, i) {
          if (h && Array.isArray(h.ring)) rings.push({ ring: h.ring, idx: i });
        });
      }
    }
    var pts = [];
    rings.forEach(function (r) {
      r.ring.forEach(function (p) {
        if (Array.isArray(p) && isFinite(p[0]) && isFinite(p[1])) pts.push(p);
      });
    });
    if (!pts.length) return;
    var xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    pts.forEach(function (p) {
      xmin = Math.min(xmin, p[0]); xmax = Math.max(xmax, p[0]);
      ymin = Math.min(ymin, p[1]); ymax = Math.max(ymax, p[1]);
    });
    var sx = (W - pad * 2) / Math.max(1e-6, xmax - xmin);
    var sy = (H - pad * 2) / Math.max(1e-6, ymax - ymin);
    var s = Math.min(sx, sy);
    var ox = (W - (xmax - xmin) * s) / 2, oy = (H - (ymax - ymin) * s) / 2;
    function X(x) { return ox + (x - xmin) * s; }
    function Y(y) { return H - (oy + (y - ymin) * s); }

    rings.forEach(function (r) {
      var d = '';
      for (var i = 0; i < r.ring.length; i++) {
        var p = r.ring[i];
        if (!Array.isArray(p) || !isFinite(p[0]) || !isFinite(p[1])) continue;
        d += (d ? 'L' : 'M') + X(p[0]).toFixed(2) + ' ' + Y(p[1]).toFixed(2);
      }
      if (!d) return;
      var path = document.createElementNS(NS, 'path');
      path.setAttribute('d', d + 'Z');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', r.outer ? css('--line-strong') : css('--muted'));
      path.setAttribute('stroke-width', r.outer ? '1.2' : '0.9');
      svg.appendChild(path);
    });

    marks.forEach(function (m) {
      var segs = [];
      var ringA = ringOf(raw, m.holdIndex, raw && raw.outer);
      if (ringA && m.a != null) segs.push({ ring: ringA, i: m.a });
      if (m.otherHold != null) {
        var ringB = ringOf(raw, m.otherHold, raw && raw.outer);
        if (ringB && m.otherA != null) segs.push({ ring: ringB, i: m.otherA });
      }
      segs.forEach(function (seg) {
        var a = seg.ring[seg.i], b = seg.ring[(seg.i + 1) % seg.ring.length];
        if (!a || !b) return;
        var ln = document.createElementNS(NS, 'line');
        ln.setAttribute('x1', X(a[0])); ln.setAttribute('y1', Y(a[1]));
        ln.setAttribute('x2', X(b[0])); ln.setAttribute('y2', Y(b[1]));
        ln.setAttribute('stroke', css('--critical'));
        ln.setAttribute('stroke-width', '2');
        ln.setAttribute('stroke-linecap', 'round');
        svg.appendChild(ln);
      });
    });
  }

  /* ---------------- 操纵台 ---------------- */
  function buildControls() {
    var sc = state.scene;
    $('hullMass').value = fmt(sc.hull.mass, 4);
    $('density').value = fmt(sc.density, 4);
    $('hullX').value = fmt(sc.hull.point[0], 4);
    $('hullY').value = fmt(sc.hull.point[1], 4);

    var holdList = $('holdList');
    holdList.innerHTML = '';
    var flooded = 0;
    sc.holds.forEach(function (h, i) {
      if (h.flooded) flooded++;
      var row = document.createElement('div');
      row.className = 'hold-row' + (h.flooded ? ' flooded' : '');
      row.innerHTML =
        '<div class="hold-id"><span class="dot"></span>' +
        '<span class="name">' + esc(h.id) + '</span>' +
        '<span class="area">A ' + fmt(h.area, 2) + '</span></div>' +
        '<button class="switch" type="button" aria-pressed="' + (h.flooded ? 'true' : 'false') +
        '" title="切换封闭 / 进水">' +
        '<span class="knob"></span>' + (h.flooded ? '进水' : '封闭') + '</button>';
      row.querySelector('.switch').addEventListener('click', function () { toggleHold(i); });
      holdList.appendChild(row);
    });
    if (!sc.holds.length) {
      holdList.innerHTML = '<p class="interval-note">场景没有内舱。</p>';
    }
    $('holdCount').textContent = sc.holds.length ? (flooded + ' / ' + sc.holds.length + ' 进水') : '无';

    renderCargoList();
  }

  function computeTotalMass(sc) {
    var m = sc.hull.mass;
    for (var i = 0; i < sc.cargo.length; i++) m += sc.cargo[i].mass;
    return m;
  }

  function renderCargoList() {
    var sc = state.scene;
    var list = $('cargoList');
    list.innerHTML = '';
    sc.cargo.forEach(function (c, i) {
      var row = document.createElement('div');
      row.className = 'cargo-row' + (state.selectedCargo === i ? ' selected' : '');
      row.dataset.index = String(i);
      row.innerHTML =
        '<div class="cargo-main"><span class="name">' + esc(c.id) + '</span>' +
        '<span class="coords">(' + fmt(c.point[0], 2) + ', ' + fmt(c.point[1], 2) + ')</span></div>' +
        '<input type="number" min="0" step="0.1" value="' + fmt(c.mass, 4) + '" aria-label="' +
        esc(c.id) + ' 质量">' +
        '<button class="remove-btn" type="button" aria-label="删除 ' + esc(c.id) + '">×</button>';
      row.querySelector('input').addEventListener('change', function (ev) {
        var val = parseFloat(ev.target.value);
        if (!isFinite(val) || val < 0) { ev.target.value = fmt(state.scene.cargo[i].mass, 4); return; }
        updateCargo(i, { mass: val });
      });
      row.querySelector('.remove-btn').addEventListener('click', function () { removeCargo(i); });
      row.addEventListener('click', function (ev) {
        if (ev.target.tagName === 'INPUT' || ev.target.tagName === 'BUTTON') return;
        selectCargo(i);
      });
      list.appendChild(row);
    });
    if (!sc.cargo.length) {
      list.innerHTML = '<p class="interval-note">没有货载。用“＋ 货载”添加，或导入含 cargo 的场景。</p>';
    }
    $('cargoCount').textContent = sc.cargo.length + ' / ' + E.MAX_CARGO;
  }

  function updateCargoCoords() {
    var rows = $('cargoList').children;
    var sc = state.scene;
    for (var i = 0; i < rows.length && i < sc.cargo.length; i++) {
      var el = rows[i].querySelector('.coords');
      if (el) el.textContent = '(' + fmt(sc.cargo[i].point[0], 2) + ', ' + fmt(sc.cargo[i].point[1], 2) + ')';
    }
  }

  function selectCargo(i) {
    state.selectedCargo = i;
    syncCargoSelection();
    drawSection();
  }

  function syncCargoSelection() {
    var rows = $('cargoList').children;
    for (var i = 0; i < rows.length; i++) {
      rows[i].classList.toggle('selected', i === state.selectedCargo);
    }
  }

  function toggleHold(i) {
    var ok = commitLight(function (d) { d.holds[i].flooded = !d.holds[i].flooded; },
      { keepAngles: true });
    if (ok) buildControls();
  }

  function updateCargo(i, patch) {
    commitLight(function (d) {
      if (patch.mass != null) d.cargo[i].mass = patch.mass;
      if (patch.point != null) d.cargo[i].point = [patch.point[0], patch.point[1]];
    }, { keepAngles: true });
    updateCargoCoords();
  }

  function addCargo() {
    var sc = state.scene;
    if (sc.cargo.length >= E.MAX_CARGO) { toast('货载最多 ' + E.MAX_CARGO + ' 个'); return; }
    var n = sc.cargo.length + 1;
    var ok = commitLight(function (d) {
      d.cargo.push({ id: '货' + n, mass: 1, point: [0, 1] });
    }, { keepAngles: true });
    if (!ok) return;
    buildControls();
    selectCargo(state.scene.cargo.length - 1);
  }

  function removeCargo(i) {
    var ok = commitLight(function (d) { d.cargo.splice(i, 1); }, { keepAngles: true });
    if (!ok) return;
    if (state.selectedCargo === i) state.selectedCargo = -1;
    else if (state.selectedCargo > i) state.selectedCargo--;
    buildControls();
  }

  /* ---------------- 扫角与结果 ---------------- */
  function scheduleSweep() {
    if (state.sweepPending) return;
    state.sweepPending = true;
    requestAnimationFrame(function () {
      state.sweepPending = false;
      sweep();
    });
  }

  function sweep() {
    if (!state.scene) return;
    var sc = state.scene;
    var angleList = (state.raw.angles && state.raw.angles.length) ? state.raw.angles : DEFAULT_ANGLES.slice();
    /* 场景对象角度可能与输入框不同步（输入框尚未提交），以输入框为准 */
    var parsed = parseAngles($('anglesInput').value);
    if (parsed.angles.length) angleList = parsed.angles;
    sc.angles = angleList.slice(0, E.MAX_ANGLES);
    var res = E.solveScene(sc);
    state.result = res;
    var idx = 0;
    if (isFinite(state.desiredAngle)) {
      idx = nearestAngleIndex(res.rows, state.desiredAngle);
    }
    state.angleIndex = idx;
    state.desiredAngle = res.rows[idx] ? res.rows[idx].angle : 0;
    renderResults();
  }

  function nearestAngleIndex(rows, angle) {
    if (!rows.length) return 0;
    var best = 0, bestD = Infinity;
    for (var i = 0; i < rows.length; i++) {
      var d = Math.abs(rows[i].angle - angle);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  function currentRow() {
    if (!state.result || !state.result.rows.length) return null;
    return state.result.rows[clamp(state.angleIndex, 0, state.result.rows.length - 1)];
  }

  function renderResults() {
    renderDigest();
    renderTable();
    renderIntervals();
    renderAngleUI();
    drawSection();
    drawChart();
    var res = state.result;
    $('perfNote').textContent = res
      ? '本次扫角 ' + res.rows.length + ' 角 · ' + (res.elapsedMs != null ? res.elapsedMs.toFixed(1) : '0') + ' ms'
      : '';
  }

  function renderDigest() {
    var sc = state.scene;
    var row = currentRow();
    var res = state.result;
    var dig = $('digest');
    var html = '';
    function stat(k, v, cls) {
      html += '<div class="stat"><span class="k">' + k + '</span><span class="v' +
        (cls ? ' ' + cls : '') + '">' + v + '</span></div>';
    }
    stat('总质量', fmt(sc.totalMass, 4));
    stat('所需排水', fmt(sc.totalMass / sc.density, 4));
    var full = row ? row.fullArea : null;
    stat('满排量', fmt(full, 4), full != null && sc.totalMass / sc.density > full + 1e-6 ? 'bad' : '');
    if (row) {
      stat('当前角度', fmt(row.angle, 0) + '°');
      stat('状态', row.status === 'sunk' ? '沉没' : '漂浮', row.status === 'sunk' ? 'bad' : 'good');
      stat('水线', row.status === 'sunk' ? '—' : fmt(row.waterline, 4));
      stat('净排水', row.status === 'sunk' ? '—' : fmt(row.netArea, 4));
      stat('力矩', row.moment == null ? '—' : fmt(row.moment, 4));
    }
    stat('扫角', res ? res.rows.length + ' 角' : '—');
    dig.innerHTML = html;
  }

  function zoneClass(zone) {
    if (zone === '正') return 'positive';
    if (zone === '负') return 'negative';
    if (zone === '回正') return 'righting';
    return 'zero';
  }

  function renderTable() {
    var res = state.result;
    var body = $('resultBody');
    if (!res) { body.innerHTML = ''; return; }
    var html = '';
    for (var i = 0; i < res.rows.length; i++) {
      var r = res.rows[i];
      var sunk = r.status === 'sunk';
      var zone = res.zones[i] || '';
      html += '<tr data-index="' + i + '" class="' + (sunk ? 'sunk' : '') +
        (i === state.angleIndex ? ' selected' : '') + '">' +
        '<td class="mono">' + fmt(r.angle, 0) + '°</td>' +
        '<td>' + (sunk ? '沉没' : '漂浮') + '</td>' +
        '<td class="mono' + (sunk ? ' empty-cell' : '') + '">' + (sunk ? '—' : fmt(r.waterline, 6)) + '</td>' +
        '<td class="mono' + (sunk ? ' empty-cell' : '') + '">' + (sunk ? '—' : fmt(r.netArea, 6)) + '</td>' +
        '<td class="mono">' + fmt(r.cg[0], 6) + '</td>' +
        '<td class="mono' + (sunk ? ' empty-cell' : '') + '">' + (sunk ? '—' : fmt(r.cb[0], 6)) + '</td>' +
        '<td class="mono' + (sunk ? ' empty-cell' : '') + '">' + (sunk ? '—' : fmt(r.cb[1], 6)) + '</td>' +
        '<td class="mono' + (sunk ? ' empty-cell' : '') + '">' + (sunk ? '—' : fmt(r.moment, 6)) + '</td>' +
        '<td>' + (sunk ? '<span class="zone">断开</span>' :
          '<span class="zone ' + zoneClass(zone) + '">' + zone + '</span>') + '</td>' +
        '</tr>';
    }
    body.innerHTML = html;
    $('tableHint').textContent = res.rows.length + ' 行 · 点行切换剖面角度';
  }

  function renderIntervals() {
    var res = state.result;
    var list = $('intervalList');
    if (!res) { list.innerHTML = ''; return; }
    if (!res.intervals.length) {
      list.innerHTML = '<p class="interval-note">没有连续区间（全部沉没或没有采样）。</p>';
    } else {
      list.innerHTML = res.intervals.map(function (it) {
        var count = it.toIndex - it.fromIndex + 1;
        var range = it.from === it.to ? it.from + '°' : it.from + '° … ' + it.to + '°';
        return '<div class="interval ' + zoneClass(it.kind) + '">' +
          '<span class="kind">' + it.kind + '</span>' +
          '<span class="range">' + range + '</span>' +
          '<span class="count">' + count + ' 角</span></div>';
      }).join('');
    }
    var righting = res.intervals.filter(function (it) { return it.kind === '回正'; }).length;
    $('intervalNote').textContent =
      '相邻有效采样的力矩由正转负才标“回正”，夹在中间的近零采样与两端并作一个区间；' +
      '沉没处断开，不跨首尾。本次 ' + righting + ' 个回正区间。';
  }

  function renderAngleUI() {
    var res = state.result;
    var slider = $('angleSlider');
    if (!res || !res.rows.length) { slider.max = '0'; slider.value = '0'; $('angleReadout').textContent = '—'; return; }
    slider.max = String(res.rows.length - 1);
    slider.value = String(state.angleIndex);
    var row = res.rows[state.angleIndex];
    $('angleReadout').textContent = row.angle + '°';
    $('btnPrevAngle').disabled = state.angleIndex <= 0;
    $('btnNextAngle').disabled = state.angleIndex >= res.rows.length - 1;
    var sc = state.scene;
    var strip = $('canvasStrip');
    var parts = [];
    parts.push('<span>角度 <b>' + row.angle + '°</b></span>');
    parts.push('<span>总质量 <b>' + fmt(sc.totalMass, 4) + '</b></span>');
    if (row.status === 'sunk') {
      parts.push('<span>所需排水 <b>' + fmt(row.reqArea, 4) + '</b> ＞ 满排 <b>' + fmt(row.fullArea, 4) + '</b></span>');
      parts.push('<span style="color:var(--critical)">沉没：无有效浮心与水线</span>');
    } else {
      parts.push('<span>水线 <b>' + fmt(row.waterline, 5) + '</b></span>');
      parts.push('<span>净排水 <b>' + fmt(row.netArea, 5) + '</b></span>');
      parts.push('<span>浮心 <b>(' + fmt(row.cb[0], 4) + ', ' + fmt(row.cb[1], 4) + ')</b></span>');
      parts.push('<span>重心 <b>(' + fmt(row.cg[0], 4) + ', ' + fmt(row.cg[1], 4) + ')</b></span>');
      parts.push('<span>力矩 <b>' + fmt(row.moment, 5) + '</b></span>');
    }
    strip.innerHTML = parts.join('');
  }

  /* ---------------- 剖面绘制 ---------------- */
  var canvas = $('sectionCanvas');
  var ctx = canvas.getContext('2d');
  var view = { scale: 1, ox: 0, oy: 0, xmin: 0, ymin: 0, w: 0, h: 0 };

  function resizeCanvas() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    var w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    view.w = rect.width; view.h = rect.height; view.dpr = dpr;
    return true;
  }

  function angleView() {
    var row = currentRow();
    return row ? row.angle : 0;
  }

  function drawSection() {
    if (!state.scene || !resizeCanvas()) return;
    var sc = state.scene;
    var row = currentRow();
    var deg = row ? row.angle : 0;
    var cs = E.cosSinDeg(deg);
    var c = cs[0], s = cs[1];

    var w = view.w, h = view.h;
    var compact = w < 520;
    var dpr = view.dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    /* 世界坐标的环 */
    function world(ring) {
      return ring.map(function (p) { return [c * p[0] - s * p[1], s * p[0] + c * p[1]]; });
    }
    var outerW = world(sc.outer);
    var holdW = sc.holds.map(function (hd) { return { hold: hd, ring: world(hd.ring) }; });

    var pts = outerW.slice();
    holdW.forEach(function (hw) { pts = pts.concat(hw.ring); });
    var xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    pts.forEach(function (p) {
      xmin = Math.min(xmin, p[0]); xmax = Math.max(xmax, p[0]);
      ymin = Math.min(ymin, p[1]); ymax = Math.max(ymax, p[1]);
    });
    /* 水线在 y = t，画布外仍需要留出水面上下空间 */
    var pad = 26;
    var spanX = Math.max(1e-6, xmax - xmin), spanY = Math.max(1e-6, ymax - ymin);
    var scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
    var ox = (w - spanX * scale) / 2;
    var oy = (h - spanY * scale) / 2;
    function X(x) { return ox + (x - xmin) * scale; }
    function Y(y) { return h - (oy + (y - ymin) * scale); }
    view.scale = scale; view.ox = ox; view.oy = oy; view.xmin = xmin; view.ymin = ymin;
    view.c = c; view.s = s; view.X = X; view.Y = Y; view.outerW = outerW; view.holdW = holdW;

    function path(ring) {
      ctx.beginPath();
      for (var i = 0; i < ring.length; i++) {
        if (i === 0) ctx.moveTo(X(ring[i][0]), Y(ring[i][1]));
        else ctx.lineTo(X(ring[i][0]), Y(ring[i][1]));
      }
      ctx.closePath();
    }

    var surf = css('--surface'), line = css('--line'), lineStrong = css('--line-strong');
    var ink = css('--ink'), muted = css('--muted');
    var hull = css('--hull'), hullInk = css('--hull-ink');
    var water = css('--water'), waterStrong = css('--water-strong');
    var flood = css('--flood'), floodSoft = css('--flood-soft');
    var cargo = css('--cargo'), accent = css('--accent');
    var critical = css('--critical'), brass = css('--brass');

    /* 背景 */
    ctx.fillStyle = surf;
    ctx.fillRect(0, 0, w, h);

    var t = row && row.status === 'float' ? row.waterline : null;
    var tY = t == null ? h : Y(t);

    /* 水面以下铺水色 */
    if (t != null) {
      var g = ctx.createLinearGradient(0, tY, 0, h);
      g.addColorStop(0, water);
      g.addColorStop(1, waterStrong);
      ctx.fillStyle = g;
      ctx.fillRect(0, tY, w, h - tY);
    } else {
      /* 沉没：整片水色 */
      ctx.fillStyle = waterStrong;
      ctx.fillRect(0, 0, w, h);
    }

    /* 船体 */
    path(outerW);
    ctx.fillStyle = hull;
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = hullInk;
    ctx.stroke();

    /* 内舱 */
    holdW.forEach(function (hw) {
      path(hw.ring);
      if (hw.hold.flooded) {
        ctx.fillStyle = floodSoft;
        ctx.fill();
        ctx.save();
        ctx.clip();
        ctx.strokeStyle = flood;
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = 1;
        for (var k = -h; k < w + h; k += 9) {
          ctx.beginPath();
          ctx.moveTo(k, 0);
          ctx.lineTo(k + h, h);
          ctx.stroke();
        }
        ctx.restore();
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = flood;
        ctx.stroke();
      } else {
        ctx.fillStyle = hull;
        ctx.fill();
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = muted;
        ctx.stroke();
        ctx.setLineDash([]);
      }
    });

    /* 水下薄纱：让水线以下整体压暗一点，同时保留舱的区分 */
    if (t != null) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, tY, w, h - tY);
      ctx.clip();
      ctx.fillStyle = water;
      ctx.globalAlpha = isDark() ? 0.35 : 0.42;
      ctx.fillRect(0, tY, w, h - tY);
      ctx.restore();
      ctx.globalAlpha = 1;
    }

    /* 内舱标签 */
    holdW.forEach(function (hw) {
      var cx = 0, cy = 0;
      hw.ring.forEach(function (p) { cx += p[0]; cy += p[1]; });
      cx /= hw.ring.length; cy /= hw.ring.length;
      var px = X(cx), py = Y(cy);
      if (px < 4 || px > w - 4 || py < 4 || py > h - 4) return;
      ctx.font = '500 11px "Noto Sans SC", "PingFang SC", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      var label = hw.hold.id + (hw.hold.flooded ? ' · 进水' : '');
      var tw = ctx.measureText(label).width;
      ctx.fillStyle = isDark() ? 'rgba(8,18,16,.72)' : 'rgba(248,251,249,.82)';
      ctx.fillRect(px - tw / 2 - 4, py - 8, tw + 8, 16);
      ctx.fillStyle = hw.hold.flooded ? flood : muted;
      ctx.fillText(label, px, py);
    });

    /* 水线 */
    if (t != null) {
      ctx.save();
      ctx.setLineDash([9, 5]);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = waterStrong;
      ctx.beginPath();
      ctx.moveTo(0, tY);
      ctx.lineTo(w, tY);
      ctx.stroke();
      ctx.restore();
      /* 水线刻度文字（窄画布上由下方读数条承担，避免与舱标签相撞） */
      if (!compact) {
        ctx.font = '500 10px "IBM Plex Mono", monospace';
        ctx.fillStyle = muted;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText('水线 y = ' + fmt(t, 4), 8, tY - 4);
      }
    }

    /* 水线以下净排水区域的轮廓强调：外环与进水舱的水下部分 */
    /* 这里只做视觉提示，不做几何计算 */
    if (t != null) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, tY, w, h - tY);
      ctx.clip();
      path(outerW);
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.6;
      ctx.stroke();
      holdW.forEach(function (hw) {
        if (!hw.hold.flooded) return;
        path(hw.ring);
        ctx.strokeStyle = flood;
        ctx.stroke();
      });
      ctx.restore();
      ctx.globalAlpha = 1;
    }

    /* 质点 */
    var G = row ? row.cg : null;
    var B = row ? row.cb : null;
    var armsY = G ? Y(G[1]) : 0;

    if (G && B && row.status === 'float') {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = brass;
      ctx.beginPath();
      ctx.moveTo(X(G[0]), Y(G[1]));
      ctx.lineTo(X(B[0]), Y(B[1]));
      ctx.stroke();
      ctx.restore();
      /* 水平力臂：放在 G 下方足够远处，太短时只画线不标数字 */
      var armY = Math.min(h - 14, Math.max(16, armsY + 34));
      ctx.save();
      ctx.strokeStyle = brass;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(X(G[0]), armY);
      ctx.lineTo(X(B[0]), armY);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(X(G[0]), armY - 4); ctx.lineTo(X(G[0]), armY + 4);
      ctx.moveTo(X(B[0]), armY - 4); ctx.lineTo(X(B[0]), armY + 4);
      ctx.stroke();
      ctx.restore();
      if (!compact && Math.abs(X(B[0]) - X(G[0])) >= 46) {
        var label = 'Δx = ' + fmt(B[0] - G[0], 4);
        ctx.font = '500 10px "IBM Plex Mono", monospace';
        var lw = ctx.measureText(label).width;
        var lx = (X(G[0]) + X(B[0])) / 2;
        ctx.fillStyle = isDark() ? 'rgba(8,18,16,.7)' : 'rgba(248,251,249,.85)';
        ctx.fillRect(lx - lw / 2 - 3, armY + 4, lw + 6, 13);
        ctx.fillStyle = brass;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(label, lx, armY + 5);
      }
    }

    function drawG(px, py) {
      ctx.save();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = ink;
      var rr = compact ? 5.5 : 7;
      ctx.beginPath();
      ctx.arc(px, py, rr, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(px, py - rr - 4); ctx.lineTo(px, py - rr);
      ctx.moveTo(px, py + rr); ctx.lineTo(px, py + rr + 4);
      ctx.moveTo(px - rr - 4, py); ctx.lineTo(px - rr, py);
      ctx.moveTo(px + rr, py); ctx.lineTo(px + rr + 4, py);
      ctx.stroke();
      if (!compact) {
        ctx.fillStyle = ink;
        ctx.font = '600 11px "Archivo", sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText('G', px + 9, py - 9);
      }
      ctx.restore();
    }
    function drawB(px, py) {
      ctx.save();
      var rb = compact ? 5.5 : 7;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(px, py, rb, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = surf;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(px - rb - 4, py); ctx.lineTo(px + rb + 4, py);
      ctx.moveTo(px, py - rb - 4); ctx.lineTo(px, py + rb + 4);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      ctx.stroke();
      if (!compact) {
        ctx.fillStyle = accent;
        ctx.font = '700 11px "Archivo", sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText('B', px + 10, py + 8);
      }
      ctx.restore();
    }

    /* 货载 */
    sc.cargo.forEach(function (cg, i) {
      var cp = [c * cg.point[0] - s * cg.point[1], s * cg.point[0] + c * cg.point[1]];
      var px = X(cp[0]), py = Y(cp[1]);
      var r = clamp(4 + Math.sqrt(Math.max(0, cg.mass)) * 2.6, 5, 13);
      if (compact) r = Math.min(r, 10);
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = cargo;
      ctx.globalAlpha = 0.92;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (i === state.selectedCargo) {
        ctx.strokeStyle = brass;
        ctx.lineWidth = 3;
      } else {
        ctx.strokeStyle = surf;
        ctx.lineWidth = 1.6;
      }
      ctx.stroke();
      if (r >= 7) {
        ctx.fillStyle = isDark() ? '#10201e' : '#fffdf5';
        ctx.font = '600 ' + (compact ? 9 : 10) + 'px "IBM Plex Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(fmt(cg.mass, 1), px, py + 0.5);
      }
      ctx.restore();
    });

    if (G) drawG(X(G[0]), Y(G[1]));
    if (B && row.status === 'float') drawB(X(B[0]), Y(B[1]));

    /* 沉没水印 */
    if (row && row.status === 'sunk') {
      ctx.save();
      ctx.translate(w / 2, h / 2);
      ctx.rotate(-Math.PI / 18);
      ctx.font = '700 ' + Math.round(Math.min(w, h) * 0.17) + 'px "Archivo", "Noto Sans SC", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = isDark() ? 'rgba(230,118,106,.22)' : 'rgba(161,49,37,.16)';
      ctx.fillText('沉没', 0, 0);
      ctx.restore();
    }

    /* 比例尺 */
    var barUnits = niceScale(spanX / 4);
    var barPx = barUnits * scale;
    if (barPx > 24 && barPx < w * 0.5) {
      var bx = 12, by = h - 12;
      ctx.save();
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(bx, by); ctx.lineTo(bx + barPx, by);
      ctx.moveTo(bx, by - 3); ctx.lineTo(bx, by + 3);
      ctx.moveTo(bx + barPx, by - 3); ctx.lineTo(bx + barPx, by + 3);
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(barUnits + ' 单位', bx, by - 4);
      ctx.restore();
    }
  }

  function niceScale(v) {
    var pow = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
    var r = v / pow;
    var m = r >= 5 ? 5 : r >= 2 ? 2 : 1;
    return m * pow;
  }

  /* ---------------- 画布交互 ---------------- */
  function canvasLocal(ev) {
    var rect = canvas.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  function screenToWorld(px, py) {
    var x = view.xmin + (px - view.ox) / view.scale;
    var y = view.ymin + (view.h - py - view.oy) / view.scale;
    return [x, y];
  }
  function worldToLocal(wx, wy) {
    var c = view.c, s = view.s;
    return [c * wx + s * wy, -s * wx + c * wy];
  }
  function cargoScreen(i) {
    var sc = state.scene, cg = sc.cargo[i];
    var c = view.c, s = view.s;
    var wx = c * cg.point[0] - s * cg.point[1];
    var wy = s * cg.point[0] + c * cg.point[1];
    return [view.X(wx), view.Y(wy)];
  }

  function hitCargo(px, py) {
    var sc = state.scene;
    var best = -1, bestD = 16;
    for (var i = 0; i < sc.cargo.length; i++) {
      var q = cargoScreen(i);
      var d = Math.hypot(q[0] - px, q[1] - py);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  function hitHold(px, py) {
    var sc = state.scene;
    var wpt = screenToWorld(px, py);
    var lp = worldToLocal(wpt[0], wpt[1]);
    for (var i = 0; i < sc.holds.length; i++) {
      if (E.pointInRing(lp[0], lp[1], sc.holds[i].ring, 0) === 1) return i;
    }
    return -1;
  }

  canvas.addEventListener('pointerdown', function (ev) {
    if (!state.scene || !state.result) return;
    var p = canvasLocal(ev);
    var ci = hitCargo(p.x, p.y);
    if (ci >= 0) {
      state.drag = { cargo: ci, moved: false };
      selectCargo(ci);
      canvas.setPointerCapture(ev.pointerId);
      canvas.style.cursor = 'grabbing';
      ev.preventDefault();
      return;
    }
    var hi = hitHold(p.x, p.y);
    if (hi >= 0) { toggleHold(hi); ev.preventDefault(); }
  });

  canvas.addEventListener('pointermove', function (ev) {
    if (!state.scene) return;
    var p = canvasLocal(ev);
    if (state.drag) {
      var wpt = screenToWorld(p.x, p.y);
      var lp = worldToLocal(wpt[0], wpt[1]);
      lp[0] = clamp(lp[0], -E.MAX_COORD, E.MAX_COORD);
      lp[1] = clamp(lp[1], -E.MAX_COORD, E.MAX_COORD);
      state.drag.moved = true;
      state.scene.cargo[state.drag.cargo].point = [lp[0], lp[1]];
      state.raw.cargo[state.drag.cargo].point = [lp[0], lp[1]];
      state.scene.totalMass = computeTotalMass(state.scene);
      /* 拖动时只重算当前角度，松手后再补全整轮扫角：满额 360 角也能跟手 */
      updateDragPreview();
      ev.preventDefault();
      return;
    }
    canvas.style.cursor = hitCargo(p.x, p.y) >= 0 ? 'grab' : (hitHold(p.x, p.y) >= 0 ? 'pointer' : 'crosshair');
  });

  /* 拖动预览：只更新当前角度的读数与剖面，不动台账和曲线 */
  function updateDragPreview() {
    if (!state.result || !state.result.rows.length) { scheduleSweep(); return; }
    var idx = clamp(state.angleIndex, 0, state.result.rows.length - 1);
    var row = E.computeAngle(state.scene, state.result.rows[idx].angle).row;
    state.result.rows[idx] = row;
    renderDigest();
    renderAngleUI();
    drawSection();
    updateCargoCoords();
  }

  function endDrag(ev) {
    if (!state.drag) return;
    state.drag = null;
    canvas.style.cursor = 'crosshair';
    if (ev && canvas.hasPointerCapture && canvas.hasPointerCapture(ev.pointerId)) {
      canvas.releasePointerCapture(ev.pointerId);
    }
    scheduleSweep();
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('keydown', function (ev) {
    var sc = state.scene;
    if (!sc || !sc.cargo.length) return;
    if (state.selectedCargo < 0) state.selectedCargo = 0;
    var step = ev.shiftKey ? 0.1 : 0.5;
    var dx = 0, dy = 0;
    if (ev.key === 'ArrowLeft') dx = -step;
    else if (ev.key === 'ArrowRight') dx = step;
    else if (ev.key === 'ArrowUp') dy = step;
    else if (ev.key === 'ArrowDown') dy = -step;
    else return;
    ev.preventDefault();
    var cg = sc.cargo[state.selectedCargo];
    cg.point = [clamp(cg.point[0] + dx, -E.MAX_COORD, E.MAX_COORD), clamp(cg.point[1] + dy, -E.MAX_COORD, E.MAX_COORD)];
    state.raw.cargo[state.selectedCargo].point = cg.point.slice();
    cg = null;
    updateDragPreview();
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(scheduleSweep, 220);
  });

  /* ---------------- 力矩图 ---------------- */
  var chartSvg = $('momentChart');
  var chartGeom = null;

  function drawChart() {
    var res = state.result;
    var NS = 'http://www.w3.org/2000/svg';
    chartSvg.innerHTML = '';
    chartGeom = null;
    if (!res || !res.rows.length) return;
    var wrap = $('chartWrap');
    var avail = (wrap ? wrap.clientWidth : 900) - 12;
    var W = Math.round(clamp(avail, 300, 1100));
    var H = W < 520 ? 186 : 230;
    var m = { l: W < 460 ? 44 : 58, r: 16, t: 16, b: 30 };
    chartSvg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    chartSvg.setAttribute('preserveAspectRatio', 'xMidYMid meet');

    var rows = res.rows;
    var angles = rows.map(function (r) { return r.angle; });
    var amin = Math.min.apply(null, angles), amax = Math.max.apply(null, angles);
    if (amax === amin) { amin -= 1; amax += 1; }
    var vals = rows.filter(function (r) { return r.moment != null; }).map(function (r) { return r.moment; });
    var vmax = Math.max(1e-9, Math.max.apply(null, vals.concat([0])));
    var vmin = Math.min(-1e-9, Math.min.apply(null, vals.concat([0])));
    if (vmax === vmin) { vmax = 1; vmin = -1; }
    var padV = (vmax - vmin) * 0.12;
    vmax += padV; vmin -= padV;

    function X(a) { return m.l + (a - amin) / (amax - amin) * (W - m.l - m.r); }
    function Y(v) { return m.t + (vmax - v) / (vmax - vmin) * (H - m.t - m.b); }

    function el(name, attrs, text) {
      var node = document.createElementNS(NS, name);
      for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) node.setAttribute(k, attrs[k]);
      if (text != null) node.textContent = text;
      chartSvg.appendChild(node);
      return node;
    }

    var grid = css('--grid'), line = css('--line-strong'), muted = css('--muted');
    var ink = css('--ink'), pos = css('--pos'), neg = css('--neg');
    var brass = css('--brass'), brassSoft = css('--brass-soft');
    var accent = css('--accent'), surface = css('--surface');

    /* 区间底色 */
    res.intervals.forEach(function (it) {
      if (it.fromIndex == null) return;
      var x0 = X(rows[it.fromIndex].angle);
      var x1 = X(rows[it.toIndex].angle);
      if (x1 - x0 < 1) { x0 -= 2; x1 += 2; }
      var fill = it.kind === '回正' ? brassSoft :
        it.kind === '正' ? 'color-mix(in srgb, ' + pos + ' 10%, transparent)' :
        it.kind === '负' ? 'color-mix(in srgb, ' + neg + ' 10%, transparent)' : 'transparent';
      if (fill === 'transparent') return;
      el('rect', {
        x: x0, y: m.t, width: Math.max(2, x1 - x0), height: H - m.t - m.b,
        fill: fill, style: 'fill:' + fill
      });
      if (it.kind === '回正') {
        el('rect', {
          x: x0, y: m.t, width: Math.max(2, x1 - x0), height: H - m.t - m.b,
          fill: 'none', style: 'stroke:' + brass + ';stroke-width:1;stroke-dasharray:3 3'
        });
      }
    });

    /* 0 线 */
    el('line', { x1: m.l, y1: Y(0), x2: W - m.r, y2: Y(0), style: 'stroke:' + line + ';stroke-width:1;stroke-dasharray:4 4' });

    /* 网格与 y 刻度 */
    var ticks = niceTicks(vmin, vmax, 4);
    ticks.forEach(function (v) {
      var y = Y(v);
      el('line', { x1: m.l, y1: y, x2: W - m.r, y2: y, style: 'stroke:' + grid + ';stroke-width:1' });
      el('text', {
        x: m.l - 8, y: y + 3.5, 'text-anchor': 'end',
        style: 'fill:' + muted + ';font-size:10px'
      }, fmtTick(v));
    });

    /* x 刻度：优先 45°/30°/15° 这类整角 */
    var xticks = angleTicks(amin, amax, Math.max(3, Math.floor((W - m.l - m.r) / 62)));
    xticks.forEach(function (v) {
      var x = X(v);
      el('line', { x1: x, y1: H - m.b, x2: x, y2: H - m.b + 4, style: 'stroke:' + muted + ';stroke-width:1' });
      el('text', {
        x: x, y: H - m.b + 17, 'text-anchor': 'middle',
        style: 'fill:' + muted + ';font-size:10px'
      }, Math.round(v) + '°');
    });

    /* 轴线 */
    el('line', { x1: m.l, y1: m.t, x2: m.l, y2: H - m.b, style: 'stroke:' + line + ';stroke-width:1' });

    /* 分段折线：沉没处断开 */
    var segs = [];
    var cur = [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].status === 'float' && rows[i].moment != null) {
        cur.push(rows[i]);
      } else if (cur.length) { segs.push(cur); cur = []; }
    }
    if (cur.length) segs.push(cur);

    segs.forEach(function (seg) {
      var d = '';
      for (var j = 0; j < seg.length; j++) {
        d += (j === 0 ? 'M' : 'L') + X(seg[j].angle).toFixed(2) + ' ' + Y(seg[j].moment).toFixed(2);
      }
      if (seg.length === 1) {
        el('circle', {
          cx: X(seg[0].angle), cy: Y(seg[0].moment), r: 3,
          style: 'fill:' + accent + ';stroke:' + surface + ';stroke-width:1.5'
        });
      } else {
        el('path', {
          d: d, fill: 'none',
          style: 'stroke:' + accent + ';stroke-width:2;stroke-linejoin:round;stroke-linecap:round'
        });
      }
    });

    /* 采样点：少于 140 个时画点 */
    if (rows.length <= 140) {
      rows.forEach(function (r) {
        if (r.moment == null) return;
        var color = r.moment > E.MOMENT_ZERO ? pos : r.moment < -E.MOMENT_ZERO ? neg : muted;
        el('circle', {
          cx: X(r.angle), cy: Y(r.moment), r: 2.6,
          style: 'fill:' + color + ';stroke:' + surface + ';stroke-width:1'
        });
      });
    }

    /* 当前角度 */
    var row = rows[state.angleIndex];
    if (row) {
      var cx = X(row.angle);
      el('line', { x1: cx, y1: m.t, x2: cx, y2: H - m.b, style: 'stroke:' + ink + ';stroke-width:1;opacity:.55' });
      if (row.moment != null) {
        el('circle', {
          cx: cx, cy: Y(row.moment), r: 4.2,
          style: 'fill:' + accent + ';stroke:' + surface + ';stroke-width:2'
        });
      }
    }

    el('text', {
      x: 4, y: 11, style: 'fill:' + muted + ';font-size:10px'
    }, '力矩 M');

    chartGeom = {
      W: W, H: H, m: m, X: X, amin: amin, amax: amax,
      vmin: vmin, vmax: vmax,
      svgWidth: chartSvg.clientWidth || W
    };

    /* 图表的无障碍表格视图 */
    var tbody = $('chartTableBody');
    if (tbody) {
      tbody.innerHTML = rows.map(function (r, i) {
        var zone = res.zones[i];
        return '<tr data-index="' + i + '" class="' + (i === state.angleIndex ? 'selected' : '') + '">' +
          '<td class="mono">' + r.angle + '°</td>' +
          '<td>' + (r.status === 'sunk' ? '沉没' : '漂浮') + '</td>' +
          '<td class="mono">' + (r.moment == null ? '—' : fmt(r.moment, 6)) + '</td>' +
          '<td>' + (zone ? '<span class="zone ' + zoneClass(zone) + '">' + zone + '</span>' : '—') + '</td>' +
          '</tr>';
      }).join('');
      tbody.onclick = function (ev) {
        var tr = ev.target.closest('tr');
        if (tr) selectAngleIndex(parseInt(tr.dataset.index, 10) || 0);
      };
    }
  }

  function fmtTick(v) {
    if (Math.abs(v) < 1e-12) return '0';
    var a = Math.abs(v);
    if (a >= 1000) return (v / 1000).toFixed(1) + 'k';
    if (a >= 1) return String(Math.round(v * 100) / 100);
    return String(Math.round(v * 1000) / 1000);
  }

  function angleTicks(lo, hi, maxTicks) {
    var steps = [1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 360];
    var span = hi - lo;
    var step = 360;
    for (var i = 0; i < steps.length; i++) {
      if (span / steps[i] <= maxTicks) { step = steps[i]; break; }
    }
    var out = [];
    var start = Math.ceil(lo / step) * step;
    for (var v = start; v <= hi + 1e-9 && out.length < 40; v += step) out.push(v);
    /* 端点太挤时去掉端点 */
    return out;
  }

  function niceTicks(lo, hi, count) {
    var span = hi - lo;
    if (!(span > 0)) return [lo];
    var raw = span / count;
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var r = raw / pow;
    var step = (r >= 5 ? 10 : r >= 2 ? 5 : r >= 1 ? 2 : 1) * pow;
    var start = Math.ceil(lo / step) * step;
    var out = [];
    for (var v = start; v <= hi + step * 1e-9 && out.length < 30; v += step) {
      out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
    }
    return out;
  }

  var tip = $('chartTip');
  function chartPointer(ev) {
    if (!chartGeom || !state.result) return;
    var rect = chartSvg.getBoundingClientRect();
    var px = (ev.clientX - rect.left) / rect.width * chartGeom.W;
    var plotW = chartGeom.W - chartGeom.m.l - chartGeom.m.r;
    var ang = chartGeom.amin + (px - chartGeom.m.l) / plotW * (chartGeom.amax - chartGeom.amin);
    var idx = nearestAngleIndex(state.result.rows, ang);
    var row = state.result.rows[idx];
    if (!row) return;
    var x = chartGeom.X(row.angle);
    var left = x / chartGeom.W * rect.width;
    var zone = state.result.zones[idx] || '';
    tip.innerHTML = '<div class="t">' + row.angle + '° · ' + (row.status === 'sunk' ? '沉没' : '漂浮') + '</div>' +
      '<div class="v">M ' + (row.moment == null ? '—' : fmt(row.moment, 4)) + '</div>' +
      (zone ? '<div class="t">区间 ' + zone + '</div>' : '');
    tip.style.left = clamp(left, 64, rect.width - 64) + 'px';
    var topPx = 10;
    if (row.moment != null) {
      var plotH = chartGeom.H - chartGeom.m.t - chartGeom.m.b;
      var vy = (chartGeom.vmax - row.moment) / (chartGeom.vmax - chartGeom.vmin) * plotH + chartGeom.m.t;
      topPx = vy / chartGeom.H * rect.height;
    }
    tip.style.top = clamp(topPx, 8, rect.height - 10) + 'px';
    tip.classList.add('on');
    if (ev.type === 'click') selectAngleIndex(idx);
  }
  chartSvg.addEventListener('pointermove', chartPointer);
  chartSvg.addEventListener('pointerleave', function () { tip.classList.remove('on'); });
  chartSvg.addEventListener('click', chartPointer);

  /* ---------------- 角度切换 ---------------- */
  function selectAngleIndex(i) {
    if (!state.result || !state.result.rows.length) return;
    i = clamp(i, 0, state.result.rows.length - 1);
    state.angleIndex = i;
    state.desiredAngle = state.result.rows[i].angle;
    syncSelection();
    renderDigest();
    renderAngleUI();
    drawSection();
    drawChart();
  }

  function syncSelection() {
    var body = $('resultBody');
    for (var i = 0; i < body.children.length; i++) {
      body.children[i].classList.toggle('selected', i === state.angleIndex);
    }
  }

  $('angleSlider').addEventListener('input', function () {
    selectAngleIndex(parseInt(this.value, 10) || 0);
  });
  $('btnPrevAngle').addEventListener('click', function () {
    if (state.result) selectAngleIndex(state.angleIndex - 1);
  });
  $('btnNextAngle').addEventListener('click', function () {
    if (state.result) selectAngleIndex(state.angleIndex + 1);
  });

  $('resultBody').addEventListener('click', function (ev) {
    var tr = ev.target.closest('tr');
    if (!tr) return;
    selectAngleIndex(parseInt(tr.dataset.index, 10) || 0);
  });

  /* ---------------- 操纵台事件 ---------------- */
  /* 记住控件值，避免“点别处触发 change”时把 DOM 重建成点击目标消失 */
  function commitHull(field, el) {
    var val = parseFloat(el.value);
    var sc0 = state.scene;
    var cur = field === 'mass' ? sc0.hull.mass
      : field === 'density' ? sc0.density
      : field === 'hx' ? sc0.hull.point[0]
      : sc0.hull.point[1];
    if (isFinite(val) && Math.abs(val - cur) <= 1e-12) { el.value = fmt(cur, 4); return; }
    var bad = false;
    if (!isFinite(val)) bad = true;
    if (field === 'density' && (val < 0.25 || val > 4)) bad = true;
    if (field === 'mass' && val < 0) bad = true;
    if (bad) {
      showInlineError(field === 'density' ? '水密度须在 0.25 到 4 之间' : '数值无效');
      buildControls();
      return;
    }
    hideInlineError();
    var ok = true;
    if (field === 'mass') ok = commitLight(function (d) { d.hull.mass = val; }, { keepAngles: true });
    else if (field === 'density') ok = commitLight(function (d) { d.density = val; }, { keepAngles: true });
    else if (field === 'hx') ok = commitLight(function (d) { d.hull.point = [val, d.hull.point[1]]; }, { keepAngles: true });
    else if (field === 'hy') ok = commitLight(function (d) { d.hull.point = [d.hull.point[0], val]; }, { keepAngles: true });
    syncHullInputs();
    if (!ok) return;
  }

  /* 不重建 DOM，只把字段值规范化——否则“改完质量再点开关”会因为
     点击目标被替换而丢失这一次点击 */
  function syncHullInputs() {
    if (!state.scene) return;
    var sc = state.scene;
    $('hullMass').value = fmt(sc.hull.mass, 4);
    $('density').value = fmt(sc.density, 4);
    $('hullX').value = fmt(sc.hull.point[0], 4);
    $('hullY').value = fmt(sc.hull.point[1], 4);
  }

  function showInlineError(msg) {
    var el = $('angleWarn');
    if (el) el.textContent = msg;
    toast(msg);
  }
  function hideInlineError() { $('angleWarn').textContent = ''; }

  $('hullMass').addEventListener('change', function () { commitHull('mass', this); });
  $('density').addEventListener('change', function () { commitHull('density', this); });
  $('hullX').addEventListener('change', function () { commitHull('hx', this); });
  $('hullY').addEventListener('change', function () { commitHull('hy', this); });
  $('btnAddCargo').addEventListener('click', addCargo);

  $('anglesInput').addEventListener('input', function () {
    var parsed = parseAngles(this.value);
    var warn = $('angleWarn');
    var msg = [];
    if (parsed.invalid) msg.push(parsed.invalid + ' 项非数字已忽略');
    if (parsed.rounded) msg.push(parsed.rounded + ' 个已取整');
    if (parsed.capped) msg.push('超过 360，已取最小 ' + E.MAX_ANGLES + ' 个');
    $('angleCount').textContent = parsed.angles.length ? parsed.angles.length + ' 个角度' : '没有有效角度';
    warn.textContent = msg.join('；');
    clearTimeout(angleDebounce);
    angleDebounce = setTimeout(function () {
      if (parsed.angles.length) {
        state.raw.angles = parsed.angles;
        $('anglesInput').dataset.dirty = '';
        if (state.result && state.result.rows.length) {
          state.desiredAngle = state.result.rows[state.angleIndex].angle;
        }
        scheduleSweep();
      }
    }, 320);
  });

  document.querySelectorAll('[data-preset]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var kind = this.dataset.preset;
      var angles = [];
      if (kind === 'sample') angles = DEFAULT_ANGLES.slice();
      else if (kind === 'full') { for (var a = -180; a < 180; a++) angles.push(a); }
      else if (kind === 'sway') { for (var b = -30; b <= 30; b += 2) angles.push(b); }
      else if (kind === 'heel') { for (var c = -90; c <= 90; c += 5) angles.push(c); }
      setAngles(angles, false);
      $('angleWarn').textContent = '';
      $('angleCount').textContent = angles.length + ' 个角度';
    });
  });

  /* ---------------- CSV ---------------- */
  var lastCsv = '';
  function openCsv() {
    if (!state.result) { toast('还没有可导出的结果'); return; }
    lastCsv = E.toCSV(state.result);
    $('csvText').value = lastCsv;
    var n = state.result.rows.length;
    $('csvNote').textContent = n + ' 行 × 10 列 · UTF-8 BOM · 与台账同源；沉没行的水线、浮心与力矩留空。';
    $('csvModal').hidden = false;
    setTimeout(function () { $('csvText').focus(); $('csvText').select(); }, 0);
  }
  $('btnExportCsv').addEventListener('click', openCsv);
  $('btnExportCsv2').addEventListener('click', openCsv);
  $('btnCsvClose').addEventListener('click', function () { $('csvModal').hidden = true; });
  $('btnCsvClose2').addEventListener('click', function () { $('csvModal').hidden = true; });
  $('btnCopyCsv').addEventListener('click', function () {
    var text = lastCsv;
    function fallback() {
      var ta = $('csvText');
      ta.focus(); ta.select();
      try {
        document.execCommand('copy');
        toast('已选中 CSV，可手动复制');
      } catch (e) { toast('请手动复制选中的文本'); }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('CSV 已复制'); }, fallback);
    } else fallback();
  });
  $('btnDownloadCsv').addEventListener('click', function () {
    var blob = new Blob([lastCsv], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'barge-trim-' + state.result.rows.length + 'angles.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 0);
  });

  /* ---------------- 粘贴与导入 ---------------- */
  function openPaste() {
    $('pasteText').value = '';
    $('pasteNote').textContent = '格式见 samples/barge-trim.json：outer、holds、hull、cargo、density、angles。';
    $('pasteNote').classList.remove('bad');
    $('pasteModal').hidden = false;
    setTimeout(function () { $('pasteText').focus(); }, 0);
  }
  function closePaste() { $('pasteModal').hidden = true; }
  $('btnPaste').addEventListener('click', openPaste);
  $('btnPasteClose').addEventListener('click', closePaste);
  $('btnPasteCancel').addEventListener('click', closePaste);
  $('btnPasteApply').addEventListener('click', function () {
    var text = $('pasteText').value.trim();
    if (!text) { $('pasteNote').textContent = '内容为空。'; $('pasteNote').classList.add('bad'); return; }
    var data;
    try { data = JSON.parse(text); }
    catch (e) {
      $('pasteNote').textContent = 'JSON 解析失败：' + e.message;
      $('pasteNote').classList.add('bad');
      return;
    }
    if (applyRaw(data, { name: '粘贴场景', warn: true })) closePaste();
    else closePaste();
  });

  $('btnSample').addEventListener('click', function () {
    if (SAMPLE) applyRaw(cloneRaw(SAMPLE), { name: '样例', warn: false });
  });

  $('fileInput').addEventListener('change', function () {
    var file = this.files && this.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try { data = JSON.parse(String(reader.result)); }
      catch (e) {
        showBanner({ errors: ['JSON 解析失败：' + e.message], marks: [] }, null);
        return;
      }
      applyRaw(data, { name: file.name.replace(/\.json$/i, ''), warn: true });
    };
    reader.onerror = function () {
      showBanner({ errors: ['文件读取失败'], marks: [] }, null);
    };
    reader.readAsText(file, 'utf-8');
    this.value = '';
  });

  $('btnDismissError').addEventListener('click', hideBanner);

  /* ---------------- 初始化 ---------------- */
  function boot() {
    window.addEventListener('resize', function () { drawSection(); drawChart(); });
    if (window.ResizeObserver) {
      new ResizeObserver(function () { drawSection(); }).observe(canvas);
    }
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', function () { drawSection(); drawChart(); });
    }
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { $('pasteModal').hidden = true; $('csvModal').hidden = true; }
    });
    if (SAMPLE) {
      applyRaw(cloneRaw(SAMPLE), { name: '样例 · barge-trim.json', warn: false });
    } else {
      applyRaw({
        outer: [[-5, 0], [5, 0], [4, 4], [-4, 4]],
        holds: [], hull: { mass: 8, point: [0, 1] },
        cargo: [{ id: '货箱', mass: 3, point: [1, 2] }], density: 1, angles: DEFAULT_ANGLES
      }, { name: '内置兜底', warn: false });
    }
  }

  boot();
})();
