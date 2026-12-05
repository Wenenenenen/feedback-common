/*
 * app.js — UI controller for the diffuse-coating inverse proof bench.
 * Depends on engine.js (global DC). All imported text is escaped before being
 * inserted into HTML; every computation goes through DC.
 */
(function () {
  'use strict';
  var DC = window.DC;

  /* Embedded copy of samples/diffuse-coating-cases.json, used only when the
     relative fetch is unavailable (e.g. opening index.html via file://). */
  var FALLBACK_CASE = {
    spec: [
      '最多8波段，每层每波段为[Rf,Rb,T]三个0到255的整数码，计算时各除以255。Rf+T和Rb+T各不得超过1。底材码同样除以255。',
      '一个叠片从入射侧向底材列[层名,是否翻面]，最多16层。空数组是裸底材，null是独立黑参考。从底材往入射侧依次合成，每层更新F=Rf+T²·B/(1−Rb·B)，B为下方组合反射率。T为0直接返回Rf。',
      '读数q比较叠片a减叠片b。令d为实数反射率差，合格区间为q−1/2≤255d<q+1/2，负数也按此规则。q中的null表示该波段没有观测，按读数文件顺序求交。校样亮度码把同样的量化规则用于校样的绝对反射率。',
      '导出JSON按波段列ranges、firstConflict、min、max。ranges是升序闭整数档段，firstConflict是从1开始的首次筛空读数号，可行时为null。无档时min和max均为null。'
    ],
    bands: ['短波', '长波'],
    layers: {
      '乳白': [[51, 76, 102], [26, 51, 127]],
      '琥珀': [[102, 51, 51], [76, 51, 102]]
    },
    readings: [
      { a: [['乳白', false]], b: [['琥珀', false]], q: [-33, -41] }
    ],
    preview: [['琥珀', false], ['乳白', true]]
  };

  var CH = { W: 760, H: 280, L: 54, R: 18, T: 18, B: 36 };

  var state = {
    data: null,
    validation: null,
    inverse: null,
    proofs: [],
    proofStack: [],      // array | null (black reference)
    proofDirty: false,
    selected: {},        // band index -> selected reading index
    dragI: null
  };

  // ---------------- small helpers ----------------
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function deepClone(x) { return JSON.parse(JSON.stringify(x)); }
  function fmt(v, digits) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var d = digits === undefined ? 2 : digits;
    var s = Math.abs(v).toFixed(d);
    return (v < 0 ? '−' : '') + s;
  }
  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }
  function showImportError(msg) {
    $('#load-error').innerHTML = '<div class="load-error">' + esc(msg) + '</div>';
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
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
      setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
      toast('已开始下载 ' + filename);
    } catch (e) {
      toast('当前环境拦截了下载，请用「复制 JSON」');
    }
  }

  // ---------------- theme ----------------
  function syncThemeIcon() {
    var t = document.documentElement.dataset.theme || 'light';
    $('#theme-icon-dark').hidden = (t === 'dark');
    $('#theme-icon-light').hidden = (t !== 'dark');
  }

  // ---------------- data loading ----------------
  function loadCase(data, sourceName) {
    state.data = data;
    state.selected = {};
    state.proofDirty = false;
    state.validation = DC.validateCase(data);
    state.proofStack = Array.isArray(data.preview) ? deepClone(data.preview)
      : (data.preview === null ? null : []);

    $('#source-name').textContent = sourceName;
    $('#load-error').innerHTML = '';
    renderValidation();
    renderSpec();
    renderStats();
    renderLayerLibrary();
    renderReadings();
    renderAddSelect();
    renderBench();

    try {
      state.inverse = DC.solveInverse(data);
      state.proofs = state.inverse.bands.map(function (br) {
        return DC.proofForStack(data, state.proofStack, br);
      });
      renderResults();
      renderExport();
      renderExportStack();
    } catch (err) {
      $('#results').innerHTML = '<div class="card"><div class="conflict-box" style="margin:0"><h4>求解中断</h4><div>' + esc(err.message || String(err)) + '</div></div></div>';
    }
  }

  function handleFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try { data = JSON.parse(String(reader.result)); }
      catch (e) { showImportError('文件不是合法 JSON：' + e.message); return; }
      var v = DC.validateCase(data);
      if (!v.ok) {
        state.validation = v;
        renderValidation();
        showImportError('数据包校验未通过，已保留当前数据；请按上方清单修正后重新导入。');
        toast('导入被拒绝：数据包校验未通过');
        return;
      }
      loadCase(data, '导入文件：' + file.name);
      toast('已导入 ' + file.name);
    };
    reader.onerror = function () { showImportError('读取文件失败：' + (reader.error && reader.error.message || '未知错误')); };
    reader.readAsText(file, 'utf-8');
  }

  // ---------------- validation / spec / stats ----------------
  function renderValidation() {
    var v = state.validation;
    var box = $('#validation-box');
    if (!v) { box.innerHTML = ''; return; }
    var warnHtml = v.warnings.length
      ? '<ul class="warn-list">' + v.warnings.map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul>'
      : '';
    if (v.ok) {
      box.innerHTML = '<div class="validation ok"><h3>✓ 数据包校验通过</h3>' +
        '结构、码值范围、Rf+T / Rb+T ≤ 1 与层引用均符合包规格。' + warnHtml + '</div>';
    } else {
      box.innerHTML = '<div class="validation bad"><h3>✗ 校验发现 ' + v.errors.length + ' 个问题，未执行求解</h3>' +
        '<ul>' + v.errors.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>' + warnHtml + '</div>';
    }
  }

  function renderSpec() {
    var spec = state.data.spec;
    $('#spec-details').hidden = !(Array.isArray(spec) && spec.length);
    $('#spec-list').innerHTML = (spec || []).map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
  }

  function renderStats() {
    var d = state.data;
    var constraintCount = 0;
    d.readings.forEach(function (r) {
      (r.q || []).forEach(function (q) { if (q !== null && q !== undefined) constraintCount++; });
    });
    var previewCount = Array.isArray(d.preview) ? d.preview.length : (d.preview === null ? '黑参考' : 0);
    var tiles = [
      { v: String(d.bands.length), l: '波段：' + d.bands.map(esc).join(' / ') },
      { v: String(Object.keys(d.layers).length), l: '层库中的涂层层数' },
      { v: String(d.readings.length), l: '差值读数条数（最多 96）' },
      { v: String(constraintCount), l: '逐波段观测约束数（q 非 null）' },
      { v: String(previewCount), l: '包内 preview 校样叠片层数' }
    ];
    $('#stats').innerHTML = tiles.map(function (t) {
      return '<div class="stat" title="' + esc(t.l) + '"><div class="stat-value">' + esc(t.v) + '</div><div class="stat-label">' + esc(t.l.split('：')[0] || t.l) + '</div></div>';
    }).join('');
  }

  // ---------------- layer library ----------------
  function codeCellHTML(code, label, barClass, ratio, violation) {
    return '<span class="code-cell' + (violation ? ' violation' : '') + '" title="' + label + '=' + code + '，归一化 ' + (code / 255).toFixed(3) + '">' +
      '<span class="cl">' + label + '</span><span class="cv">' + code + '</span>' +
      '<span class="code-bar"><i class="' + barClass + '" style="width:' + Math.max(0, Math.min(100, ratio * 100)).toFixed(1) + '%"></i></span></span>';
  }

  function renderLayerLibrary() {
    var d = state.data;
    var head = '<tr><th>层名</th>' + d.bands.map(function (b) {
      return '<th>' + esc(b) + '<br><span style="font-weight:500;text-transform:none;letter-spacing:0">Rf / Rb / T</span></th>';
    }).join('') + '</tr>';
    var rows = Object.keys(d.layers).map(function (name) {
      var perBand = d.layers[name];
      var cells = perBand.map(function (tri) {
        var rf = tri[0], rb = tri[1], t = tri[2];
        var bad = rf + t > 255 || rb + t > 255;
        return '<td><span class="triple">' +
          codeCellHTML(rf, 'Rf', 'bar-rf', rf / 255, bad) +
          codeCellHTML(rb, 'Rb', 'bar-rb', rb / 255, bad) +
          codeCellHTML(t, 'T', 'bar-t', t / 255, bad) +
          '</span></td>';
      }).join('');
      return '<tr><td><span class="layer-name">' + esc(name) + '</span></td>' + cells + '</tr>';
    }).join('');
    $('#layer-library').innerHTML = '<table class="data"><thead>' + head + '</thead><tbody>' + rows + '</tbody></table>';
  }

  // ---------------- readings ----------------
  function stackChainHTML(stack) {
    if (stack === null || stack === undefined) return '<span class="black-ref">null · 独立黑参考（F = 0）</span>';
    if (stack.length === 0) return '<span class="chip chip-neutral">[] · 裸底材</span>';
    var inner = stack.map(function (e, i) {
      var node = '<span class="layer-chip' + (e[1] ? ' is-flipped' : '') + '">' +
        '<span>' + esc(e[0]) + '</span>' +
        (e[1] ? '<span class="flip-tag">翻面</span>' : '<span class="chip" style="padding:0 6px;font-size:10px">正面</span>') +
        '</span>';
      return node + (i < stack.length - 1 ? '<span class="chain-arrow">→</span>' : '');
    }).join('');
    return '<span class="stack-chain" title="叠片顺序：入射侧 → 底材侧">' + inner + '</span>';
  }

  function qChipHTML(q, band) {
    if (q === null || q === undefined) return '<span class="chip q-chip chip-neutral">' + esc(band) + ' · 无观测（null）</span>';
    return '<span class="chip q-chip">' + esc(band) + ' · q=<b>' + q + '</b> · 区间 [' + (q - 0.5) + ', ' + (q + 0.5) + ')</span>';
  }

  function renderReadings() {
    var d = state.data;
    $('#readings').innerHTML = d.readings.map(function (rd, ri) {
      return '<article class="reading-card">' +
        '<div class="reading-top"><span class="reading-no">#' + (ri + 1) + '</span>' +
        '<div class="reading-stacks">' +
        '<div class="stack-line"><span class="side-tag">a</span>' + stackChainHTML(rd.a) +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="send-proof" data-ri="' + ri + '" data-side="a" style="margin-left:auto">送入校样台</button></div>' +
        '<div class="stack-line"><span class="side-tag side-b">b</span>' + stackChainHTML(rd.b) +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="send-proof" data-ri="' + ri + '" data-side="b" style="margin-left:auto">送入校样台</button></div>' +
        '</div></div>' +
        '<div class="q-row">' + d.bands.map(function (b, bi) { return qChipHTML(rd.q[bi], b); }).join('') + '</div>' +
        '</article>';
    }).join('');
  }

  // ---------------- proof bench editor ----------------
  function renderAddSelect() {
    var sel = $('#add-layer-select');
    sel.innerHTML = Object.keys(state.data.layers).map(function (name) {
      return '<option value="' + esc(name) + '">' + esc(name) + '</option>';
    }).join('');
  }

  function benchRowHTML(e, i, len) {
    var name = e[0], flipped = e[1] === true;
    var tri = state.data.layers[name]
      ? state.data.layers[name].map(function (t, bi) { return state.data.bands[bi] + '[' + t[0] + '/' + t[1] + '/' + t[2] + ']'; }).join(' ')
      : '未知层';
    var grip = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>';
    var up = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>';
    var down = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
    var flipIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>';
    var trash = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
    return '<li class="bench-row" draggable="true" data-i="' + i + '">' +
      '<span class="bench-pos" title="拖动可重排；也可用右侧箭头">' + grip + '<span>' + (i + 1) + '</span></span>' +
      '<div class="bench-layer"><span class="layer-name">' + esc(name) + '</span>' +
      '<span class="bench-face" title="' + esc(tri) + '">' + (flipped ? '已翻面（交换前后反射率）' : '正面朝向入射光') + ' · ' + esc(tri) + '</span></div>' +
      '<div class="bench-controls">' +
      '<button type="button" class="ctrl-btn" data-act="bench-up" data-i="' + i + '"' + (i === 0 ? ' disabled' : '') + ' aria-label="上移一层（更靠近入射侧）" title="上移">' + up + '</button>' +
      '<button type="button" class="ctrl-btn" data-act="bench-down" data-i="' + i + '"' + (i === len - 1 ? ' disabled' : '') + ' aria-label="下移一层（更靠近底材）" title="下移">' + down + '</button>' +
      '<button type="button" class="flip-btn" data-act="bench-flip" data-i="' + i + '" aria-pressed="' + (flipped ? 'true' : 'false') + '" title="交换该层朝向入射光的 Rf / Rb">' + flipIcon + (flipped ? '已翻面' : '翻面') + '</button>' +
      '<button type="button" class="ctrl-btn del-btn" data-act="bench-del" data-i="' + i + '" aria-label="删除该层" title="删除">' + trash + '</button>' +
      '</div></li>';
  }

  function renderBench() {
    var list = $('#bench-list');
    if (state.proofStack === null) {
      list.innerHTML = '<li class="bench-empty">当前校样叠片是 <b>null</b>（独立黑参考，所有波段反射率恒为 0，校样码恒为 0）。<br>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="bench-empty-array" style="margin-top:10px">改为空叠片（裸底材）开始编辑</button></li>';
      return;
    }
    if (state.proofStack.length === 0) {
      list.innerHTML = '<li class="bench-empty">空数组 = 裸底材：校样反射率直接取每波段底材码 / 255。用下方选择器添加涂层层。</li>';
      return;
    }
    list.innerHTML = state.proofStack.map(function (e, i) { return benchRowHTML(e, i, state.proofStack.length); }).join('');
  }

  function afterBenchChange() {
    state.proofDirty = true;
    renderBench();
    refreshResults();
  }

  function refreshResults() {
    state.proofs = state.inverse.bands.map(function (br) {
      return DC.proofForStack(state.data, state.proofStack, br);
    });
    renderResults();
    renderExport();
    renderExportStack();
  }

  // ---------------- results ----------------
  function defaultSelected(br) {
    if (br.firstConflict !== null) return br.firstConflict - 1;
    var obs = br.readings.findIndex(function (r) { return r.observed; });
    return obs >= 0 ? obs : 0;
  }

  function chartScale(br) {
    var vmin = Infinity, vmax = -Infinity;
    br.readings.forEach(function (r) {
      for (var s = 0; s < 256; s++) {
        var v = r.curve[s];
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
      if (r.observed) { vmin = Math.min(vmin, r.q - 0.5); vmax = Math.max(vmax, r.q + 0.5); }
    });
    if (!isFinite(vmin)) { vmin = -1; vmax = 1; }
    var pad = Math.max((vmax - vmin) * 0.08, 1.5);
    vmin -= pad; vmax += pad;
    var iw = CH.W - CH.L - CH.R, ih = CH.H - CH.T - CH.B;
    return {
      vmin: vmin, vmax: vmax,
      xg: function (g) { return CH.L + (g + 0.5) / 256 * iw; },
      yv: function (v) { return CH.T + (vmax - v) / (vmax - vmin) * ih; }
    };
  }

  function niceTicks(min, max, count) {
    var span = max - min;
    var step0 = span / count;
    var mag = Math.pow(10, Math.floor(Math.log10(step0)));
    var norm = step0 / mag;
    var step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
    var start = Math.ceil(min / step) * step;
    var out = [];
    for (var v = start; v <= max + step * 1e-9; v += step) out.push(Number(v.toFixed(10)));
    return out;
  }
  function fmtTick(t) {
    if (Number.isInteger(t)) return String(t);
    return t.toFixed(1);
  }

  function pathFor(curve, xg, yv) {
    var d = '';
    for (var s = 0; s < 256; s++) {
      d += (s === 0 ? 'M' : 'L') + xg(s).toFixed(1) + ' ' + yv(curve[s]).toFixed(1);
    }
    return d;
  }

  function chartSVG(bi) {
    var br = state.inverse.bands[bi];
    if (!br.readings.length) {
      return '<div class="bench-empty">该波段没有任何读数，无法绘制差值曲线。</div>';
    }
    var selRi = state.selected[bi] ?? defaultSelected(br);
    var sel = br.readings[selRi] || br.readings[0];
    var sc = chartScale(br);
    var ticks = niceTicks(sc.vmin, sc.vmax, 4);
    var svg = '<svg class="chart" viewBox="0 0 ' + CH.W + ' ' + CH.H + '" role="img" aria-label="波段 ' + esc(br.band) + ' 的实数差曲线与量化区间">';
    ticks.forEach(function (t) {
      var y = sc.yv(t);
      svg += '<line class="cg-grid" x1="' + CH.L + '" x2="' + (CH.W - CH.R) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>';
      svg += '<text class="cg-axis-label" x="' + (CH.L - 8) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end">' + fmtTick(t) + '</text>';
    });
    if (sc.vmin < 0 && sc.vmax > 0) {
      var y0 = sc.yv(0);
      svg += '<line class="cg-zero" x1="' + CH.L + '" x2="' + (CH.W - CH.R) + '" y1="' + y0.toFixed(1) + '" y2="' + y0.toFixed(1) + '"/>';
    }
    [0, 64, 128, 192, 255].forEach(function (g) {
      var x = sc.xg(g);
      svg += '<line class="cg-grid" x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + (CH.T + (CH.H - CH.T - CH.B)) + '" y2="' + (CH.H - CH.B + 5) + '"/>';
      svg += '<text class="cg-axis-label" x="' + x.toFixed(1) + '" y="' + (CH.H - 12) + '" text-anchor="middle">' + g + '</text>';
    });
    svg += '<text class="cg-axis-title" transform="rotate(-90 16 ' + (CH.T + (CH.H - CH.T - CH.B) / 2) + ')" x="16" y="' + (CH.T + (CH.H - CH.T - CH.B) / 2) + '" text-anchor="middle">255·d（实数差换算码值）</text>';

    if (sel.observed) {
      var yHi = sc.yv(sel.q + 0.5), yLo = sc.yv(sel.q - 0.5);
      svg += '<rect class="cg-bin" x="' + CH.L + '" y="' + yHi.toFixed(1) + '" width="' + (CH.W - CH.L - CH.R) + '" height="' + Math.max(1, yLo - yHi).toFixed(1) + '"/>';
      svg += '<line class="cg-bin-edge" x1="' + CH.L + '" x2="' + (CH.W - CH.R) + '" y1="' + yHi.toFixed(1) + '" y2="' + yHi.toFixed(1) + '"/>';
      svg += '<line class="cg-bin-edge" x1="' + CH.L + '" x2="' + (CH.W - CH.R) + '" y1="' + yLo.toFixed(1) + '" y2="' + yLo.toFixed(1) + '"/>';
      svg += '<text class="cg-bin-label" x="' + (CH.L + 8) + '" y="' + (yHi + 13).toFixed(1) + '">q = ' + sel.q + ' 合格区间 [' + (sel.q - 0.5) + ', ' + (sel.q + 0.5) + ')</text>';
    }
    br.readings.forEach(function (r, i) {
      if (i === selRi) return;
      svg += '<path class="cg-curve-all" d="' + pathFor(r.curve, sc.xg, sc.yv) + '"/>';
    });
    svg += '<path class="cg-curve-active" d="' + pathFor(sel.curve, sc.xg, sc.yv) + '"/>';
    svg += '<line class="cg-cross" id="cross-' + bi + '" x1="0" x2="0" y1="' + CH.T + '" y2="' + (CH.T + CH.H - CH.T - CH.B) + '" style="opacity:0"/>';
    svg += '<circle class="cg-dot" id="dot-' + bi + '" r="4.5" style="opacity:0"/>';
    svg += '<rect class="cg-hit" data-chart-bi="' + bi + '" x="' + CH.L + '" y="' + CH.T + '" width="' + (CH.W - CH.L - CH.R) + '" height="' + (CH.H - CH.T - CH.B) + '"/>';
    svg += '</svg><div class="chart-tip" id="chart-tip-' + bi + '" hidden></div>';
    return '<div class="chart-wrap">' + svg + '</div>';
  }

  function railHTML(br) {
    var ticks = [0, 64, 128, 192, 255].map(function (g) {
      return '<span class="rail-tick" style="left:' + ((g + 0.5) / 256 * 100).toFixed(3) + '%">' + g + '</span>';
    }).join('');
    var segs = br.ranges.map(function (r, si) {
      return '<button type="button" class="rail-seg" data-bi="' + br.index + '" data-si="' + si + '" ' +
        'style="left:' + (r[0] / 256 * 100).toFixed(3) + '%;width:' + ((r[1] - r[0] + 1) / 256 * 100).toFixed(3) + '%" ' +
        'aria-label="可行档段 ' + r[0] + ' 到 ' + r[1] + '，共 ' + (r[1] - r[0] + 1) + ' 档"></button>';
    }).join('');
    return '<div class="rail-wrap"><div class="rail"><div class="rail-base"></div>' + segs +
      '<div class="rail-mid" style="left:' + (128.5 / 256 * 100).toFixed(3) + '%"></div></div>' +
      '<div class="rail-axis">' + ticks + '</div></div>';
  }

  function guessCompareHTML(pf, c128) {
    if (pf.min === null) return '<span class="guess-delta off">无可行档，无法对照中值猜测</span>';
    if (c128 >= pf.min && c128 <= pf.max) {
      return '<span class="guess-delta match">中值码 ' + c128 + ' 落在可行码界 [' + pf.min + ', ' + pf.max + '] 内</span>';
    }
    var delta = c128 < pf.min ? pf.min - c128 : c128 - pf.max;
    var dir = c128 < pf.min ? '偏低' : '偏高';
    return '<span class="guess-delta off">中值猜测' + dir + ' ' + delta + ' 档（可行码界 ' + pf.min + '–' + pf.max + '）</span>';
  }

  function conflictBoxHTML(br, r) {
    var icon = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex:0 0 auto"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
    return '<div class="conflict-box"><h4>' + icon + '第 ' + br.firstConflict + ' 条读数首次把「' + esc(br.band) + '」筛空</h4>' +
      '<div>该读数 q=<code>' + r.q + '</code>，半开合格区间为 <code>[' + (r.q - 0.5) + ', ' + (r.q + 0.5) + ')</code>；' +
      '与前 ' + (br.firstConflict - 1) + ' 条读数按文件顺序求交后，0–255 共 256 个底材档无一满足。' +
      '下图琥珀色带标出该区间，点击读数表行可切换查看各条曲线。</div></div>';
  }

  function bandCardHTML(bi) {
    var br = state.inverse.bands[bi];
    var pf = state.proofs[bi];
    var selRi = state.selected[bi] ?? defaultSelected(br);
    var fcReading = br.firstConflict !== null ? br.readings[br.firstConflict - 1] : null;
    var c128 = DC.proofCodeAt(state.data, state.proofStack, bi, 128);
    var c127 = DC.proofCodeAt(state.data, state.proofStack, bi, 127);

    var segChips = br.ranges.length
      ? br.ranges.map(function (r) {
        return '<span class="seg-chip">' + r[0] + '–' + r[1] + '<span class="seg-count">' + (r[1] - r[0] + 1) + ' 档</span></span>';
      }).join('')
      : '<span class="chip chip-bad">无可行档</span>';

    var proofTile = pf.min === null
      ? '<div class="code-big" style="color:var(--bad)">—</div><div class="code-note">无可行档，min / max 均为 null</div>'
      : '<div class="code-big">' + (pf.min === pf.max ? pf.min : pf.min + '<span class="dash">–</span>' + pf.max) + '</div>' +
        '<div class="code-note">' + (pf.min === pf.max ? '可行档段内校样码一致' : '跨全部可行档的校样码极值') + ' · 当前校样叠片</div>';

    var readingRows = br.readings.map(function (r, i) {
      var status = r.index === br.firstConflict
        ? '<span class="row-status bad">首次筛空</span>'
        : r.observed ? '<span class="row-status ok">参与求交</span>' : '<span class="row-status muted">跳过（无观测）</span>';
      return '<tr class="reading-row' + (i === selRi ? ' selected' : '') + (r.index === br.firstConflict ? ' conflict-row' : '') +
        '" data-bi="' + bi + '" data-ri="' + i + '" tabindex="0" role="button" aria-pressed="' + (i === selRi) + '">' +
        '<td class="mono"><b>#' + r.index + '</b></td>' +
        '<td class="mono">' + (r.observed ? r.q : '<span class="muted">null</span>') + '</td>' +
        '<td class="mono">' + (r.observed ? '[' + (r.q - 0.5) + ', ' + (r.q + 0.5) + ')' : '无观测') + '</td>' +
        '<td class="mono">' + r.alone.length + '</td>' +
        '<td class="mono">' + r.cumulative + '</td>' +
        '<td>' + status + '</td></tr>';
    }).join('');

    var segTableRows = pf.segments.length
      ? pf.segments.map(function (s) {
        return '<tr><td class="mono"><span class="seg-chip" style="font-size:12.5px;padding:2px 9px">' + s.range[0] + '–' + s.range[1] + '</span></td>' +
          '<td class="mono">' + s.gradeCount + '</td><td class="mono">' + s.codeMin + '</td><td class="mono">' + s.codeMax + '</td></tr>';
      }).join('')
      : '<tr><td colspan="4" class="muted">无可行档段，校样码上下界为 null。</td></tr>';

    return '<article class="card band-card" data-band="' + bi + '">' +
      '<div class="band-head"><h3 class="band-title">' + esc(br.band) +
      ' <span class="band-index">BAND ' + String(bi + 1).padStart(2, '0') + '</span></h3>' +
      (br.ranges.length
        ? '<span class="status-pill ok">可行 ' + br.grades.length + ' 档 · ' + br.ranges.length + ' 个分离档段</span>'
        : '<span class="status-pill bad">无可行档 · 第 ' + br.firstConflict + ' 条读数筛空</span>') +
      '</div>' +
      '<div class="result-tiles">' +
      '<div class="result-tile"><div class="rt-label">可行底材档段（升序闭区间）</div><div class="segment-chips">' + segChips + '</div></div>' +
      '<div class="result-tile"><div class="rt-label">校样亮度码上下界</div>' + proofTile + '</div>' +
      '<div class="result-tile"><div class="rt-label">中间值猜测对照（s = 127 / 128）</div>' +
      '<div class="guess-line">中值档 → 校样码 <span class="g-code">' + c127 + '</span> / <span class="g-code">' + c128 + '</span><br>' +
      guessCompareHTML(pf, c128) + '</div></div>' +
      '</div>' +
      (fcReading ? conflictBoxHTML(br, fcReading) : '') +
      '<div class="subhead">底材档轨道 · 琥珀刻线为中间值 128，悬停档段查看对应校样码</div>' +
      railHTML(br) +
      '<div class="subhead">实数差曲线与半开量化区间（点击下方读数行切换）</div>' +
      chartSVG(bi) +
      '<div class="chart-legend">' +
      '<span class="legend-item"><span class="legend-swatch"></span>选中读数 255·d(s)</span>' +
      '<span class="legend-item"><span class="legend-swatch bin"></span>q 合格区间 [q−½, q+½)</span>' +
      (br.readings.length > 1 ? '<span class="legend-item"><span class="legend-swatch" style="border-top-color:var(--ink-3);opacity:.55"></span>其余读数曲线</span>' : '') +
      '<span class="legend-item"><span class="legend-swatch seg"></span>可行档段</span>' +
      '</div>' +
      '<div class="subhead">逐读数求交过程</div>' +
      '<div class="table-wrap"><table class="data readings-table"><thead><tr>' +
      '<th>读数</th><th>q</th><th>合格区间</th><th>本读数单独存活</th><th>累计可行</th><th>状态</th>' +
      '</tr></thead><tbody>' + readingRows + '</tbody></table></div>' +
      '<div class="subhead">档段 × 校样码明细</div>' +
      '<div class="table-wrap"><table class="data"><thead><tr><th>可行档段</th><th>档数</th><th>校样码下界</th><th>校样码上界</th></tr></thead><tbody>' + segTableRows + '</tbody></table></div>' +
      '</article>';
  }

  function renderResults() {
    var host = $('#results');
    if (!state.validation || !state.validation.ok) {
      host.innerHTML = '<div class="card"><div class="conflict-box" style="margin:0"><h4>数据包未通过校验</h4><div>请先在 Step 01 按错误清单修正 JSON，再执行求解。</div></div></div>';
      return;
    }
    host.innerHTML = state.inverse.bands.map(function (_, bi) { return bandCardHTML(bi); }).join('');
    bindCharts();
    bindRailTips();
  }

  // ---------------- chart interaction ----------------
  function bindCharts() {
    $$('svg.chart').forEach(function (svg) {
      var hit = svg.querySelector('.cg-hit');
      if (!hit) return;
      var bi = +hit.dataset.chartBi;
      var wrap = svg.closest('.chart-wrap');
      var tip = $('#chart-tip-' + bi);
      var cross = svg.querySelector('.cg-cross');
      var dot = svg.querySelector('.cg-dot');
      var br = state.inverse.bands[bi];
      var pf = state.proofs[bi];
      var selRi = state.selected[bi] ?? defaultSelected(br);
      var sel = br.readings[selRi] || br.readings[0];
      if (!sel) return;
      var sc = chartScale(br);
      var pt = svg.createSVGPoint();

      svg.addEventListener('pointermove', function (e) {
        var ctm = svg.getScreenCTM();
        if (!ctm) return;
        pt.x = e.clientX; pt.y = e.clientY;
        var p = pt.matrixTransform(ctm.inverse());
        var u = (p.x - CH.L) / (CH.W - CH.L - CH.R) * 256;
        var g = Math.max(0, Math.min(255, Math.floor(u)));
        var x = sc.xg(g), y = sc.yv(sel.curve[g]);
        cross.setAttribute('x1', x.toFixed(1));
        cross.setAttribute('x2', x.toFixed(1));
        cross.style.opacity = 1;
        dot.setAttribute('cx', x.toFixed(1));
        dot.setAttribute('cy', y.toFixed(1));
        dot.style.opacity = 1;

        var xd = sel.curve[g];
        var passLine = '';
        if (sel.observed) {
          var pass = sel.mask[g];
          passLine = '<div>本读数判定：<span class="' + (pass ? 'tt-ok' : 'tt-bad') + '">' + (pass ? '通过 ✓' : '不通过 ✗') +
            '</span> · 区间 [' + (sel.q - 0.5) + ', ' + (sel.q + 0.5) + ')</div>';
        }
        tip.innerHTML = '<div class="tt-title">' + esc(br.band) + ' · 底材档 s = ' + g + '</div>' +
          '<div>255·d = ' + fmt(xd, 3) + '</div>' +
          '<div>d = ' + (xd / 255).toFixed(5) + '</div>' +
          '<div>校样码（当前叠片）= ' + pf.codeAt[g] + '</div>' + passLine;
        tip.hidden = false;
        var wr = wrap.getBoundingClientRect();
        var left = e.clientX - wr.left + 14;
        var top = e.clientY - wr.top + 14;
        var tw = tip.offsetWidth, th = tip.offsetHeight;
        if (left + tw > wr.width - 4) left = e.clientX - wr.left - tw - 14;
        if (top + th > wr.height - 4) top = wr.height - th - 4;
        tip.style.left = Math.max(4, left) + 'px';
        tip.style.top = Math.max(4, top) + 'px';
      });
      svg.addEventListener('pointerleave', function () {
        cross.style.opacity = 0;
        dot.style.opacity = 0;
        tip.hidden = true;
      });
    });
  }

  // ---------------- rail hover tip ----------------
  var railTip = null;
  function ensureRailTip() {
    if (!railTip) {
      railTip = document.createElement('div');
      railTip.className = 'chart-tip';
      railTip.style.position = 'fixed';
      railTip.hidden = true;
      document.body.appendChild(railTip);
    }
    return railTip;
  }
  function railTipHTML(seg, bi, si) {
    var br = state.inverse.bands[bi];
    var pf = state.proofs[bi];
    var s = pf.segments[si];
    if (!s) return '';
    return '<div class="tt-title">' + esc(br.band) + ' · 可行档段 ' + s.range[0] + '–' + s.range[1] + '</div>' +
      '<div>档数：' + s.gradeCount + '</div>' +
      '<div>校样亮度码：' + s.codeMin + (s.codeMin === s.codeMax ? '' : '–' + s.codeMax) + '</div>';
  }
  function bindRailTips() {
    var host = $('#results');
    host.addEventListener('pointermove', function (e) {
      var seg = e.target.closest ? e.target.closest('.rail-seg') : null;
      var tip = ensureRailTip();
      if (!seg) { tip.hidden = true; return; }
      var bi = +seg.dataset.bi, si = +seg.dataset.si;
      tip.innerHTML = railTipHTML(null, bi, si);
      tip.hidden = false;
      var tw = tip.offsetWidth, th = tip.offsetHeight;
      var x = e.clientX + 14, y = e.clientY + 14;
      if (x + tw > window.innerWidth - 8) x = e.clientX - tw - 14;
      if (y + th > window.innerHeight - 8) y = e.clientY - th - 14;
      tip.style.left = Math.max(8, x) + 'px';
      tip.style.top = Math.max(8, y) + 'px';
    });
    host.addEventListener('pointerout', function (e) {
      if (e.target.closest && e.target.closest('.rail-seg')) ensureRailTip().hidden = true;
    });
    host.addEventListener('focusin', function (e) {
      var seg = e.target.closest ? e.target.closest('.rail-seg') : null;
      if (!seg) return;
      var tip = ensureRailTip();
      var bi = +seg.dataset.bi, si = +seg.dataset.si;
      tip.innerHTML = railTipHTML(null, bi, si);
      tip.hidden = false;
      var r = seg.getBoundingClientRect();
      tip.style.left = Math.min(r.left, window.innerWidth - 200) + 'px';
      tip.style.top = (r.top - tip.offsetHeight - 8) + 'px';
    });
    host.addEventListener('focusout', function () { if (railTip) railTip.hidden = true; });
  }

  // ---------------- export ----------------
  function renderExport() {
    $('#export-pre').textContent = DC.exportJSON(state.data, state.inverse, state.proofs);
  }
  function renderExportStack() {
    var desc = state.proofStack === null
      ? '<span class="chip chip-bad">null · 独立黑参考</span>'
      : state.proofStack.length === 0
        ? '<span class="chip chip-neutral">[] · 裸底材</span>'
        : stackChainHTML(state.proofStack);
    $('#export-stack').innerHTML = '当前校样叠片（入射侧 → 底材侧）：' + desc + ' ' +
      (state.proofDirty ? '<span class="chip chip-amber">台面已编辑</span>' : '<span class="chip chip-ok">= 数据包 preview</span>');
  }

  // ---------------- static wiring ----------------
  function wireStatic() {
    syncThemeIcon();
    $('#theme-toggle').addEventListener('click', function () {
      var next = (document.documentElement.dataset.theme || 'light') === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('dc-proof-theme', next); } catch (e) {}
      syncThemeIcon();
    });

    var fileInput = $('#file-input');
    function pick() { fileInput.value = ''; fileInput.click(); }
    $('#btn-import').addEventListener('click', pick);
    $('#btn-pick-file').addEventListener('click', pick);
    fileInput.addEventListener('change', function () { handleFile(fileInput.files[0]); });

    var dz = $('#dropzone');
    dz.addEventListener('click', pick);
    dz.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
    });
    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); dz.classList.add('dragover'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); dz.classList.remove('dragover'); });
    });
    dz.addEventListener('drop', function (e) {
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('drop', function (e) { e.preventDefault(); });

    $('#btn-load-sample').addEventListener('click', function () {
      loadCase(deepClone(FALLBACK_CASE), '内置样例（与 samples/diffuse-coating-cases.json 一致）');
      toast('已载入内置样例');
    });

    $('#btn-goto-export').addEventListener('click', function () {
      $('#export-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    $('#btn-copy-json').addEventListener('click', function () {
      copyText($('#export-pre').textContent).then(function (ok) {
        toast(ok ? 'JSON 已复制到剪贴板' : '复制失败，请手动选择文本');
      });
    });
    $('#btn-download-json').addEventListener('click', function () {
      download('diffuse-proof-export.json', $('#export-pre').textContent, 'application/json;charset=utf-8');
    });
    $('#btn-download-csv').addEventListener('click', function () {
      download('diffuse-proof-segments.csv', DC.buildSegmentCSV(state.inverse, state.proofs), 'text/csv;charset=utf-8');
    });

    // bench top actions
    $('#btn-flip-all').addEventListener('click', function () {
      if (state.proofStack === null) { toast('当前是黑参考，没有叠片可翻面'); return; }
      if (!state.proofStack.length) { toast('空叠片（裸底材）没有层可翻面'); return; }
      state.proofStack = state.proofStack.slice().reverse().map(function (e) { return [e[0], !e[1]]; });
      afterBenchChange();
      toast('整叠翻面：层序反转，每层前后朝向同时交换');
    });
    $('#btn-clear-bench').addEventListener('click', function () {
      state.proofStack = [];
      afterBenchChange();
      toast('校样台已清空为裸底材');
    });
    $('#btn-reset-preview').addEventListener('click', function () {
      state.proofStack = Array.isArray(state.data.preview) ? deepClone(state.data.preview)
        : (state.data.preview === null ? null : []);
      state.proofDirty = false;
      renderBench();
      refreshResults();
      renderExportStack();
      toast('已重置为数据包内的 preview');
    });
    $('#btn-add-layer').addEventListener('click', function () {
      var name = $('#add-layer-select').value;
      if (state.proofStack === null) state.proofStack = [];
      if (state.proofStack.length >= 16) { toast('包规格约定一个叠片最多 16 层'); return; }
      state.proofStack.push([name, false]);
      afterBenchChange();
    });

    // delegated clicks for dynamic content
    document.addEventListener('click', function (e) {
      var actEl = e.target.closest ? e.target.closest('[data-act]') : null;
      if (actEl) {
        var act = actEl.dataset.act;
        if (act === 'send-proof') {
          var ri = +actEl.dataset.ri, side = actEl.dataset.side;
          var st = state.data.readings[ri][side];
          state.proofStack = st === null || st === undefined ? null : deepClone(st);
          state.proofDirty = true;
          renderBench();
          refreshResults();
          toast('已把第 ' + (ri + 1) + ' 条读数的 ' + side + ' 叠片送入校样台');
          var h = $('#bench-h');
          if (h) h.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        if (act === 'bench-empty-array') {
          state.proofStack = [];
          afterBenchChange();
          return;
        }
        if (state.proofStack && Array.isArray(state.proofStack)) {
          var i = +actEl.dataset.i;
          if (act === 'bench-up' && i > 0) {
            var t = state.proofStack[i - 1]; state.proofStack[i - 1] = state.proofStack[i]; state.proofStack[i] = t;
            afterBenchChange();
          } else if (act === 'bench-down' && i < state.proofStack.length - 1) {
            var t2 = state.proofStack[i + 1]; state.proofStack[i + 1] = state.proofStack[i]; state.proofStack[i] = t2;
            afterBenchChange();
          } else if (act === 'bench-flip') {
            state.proofStack[i][1] = !state.proofStack[i][1];
            afterBenchChange();
          } else if (act === 'bench-del') {
            state.proofStack.splice(i, 1);
            afterBenchChange();
          }
        }
        return;
      }
      var row = e.target.closest ? e.target.closest('tr.reading-row') : null;
      if (row && $('#results').contains(row)) {
        var bi = +row.dataset.bi, rri = +row.dataset.ri;
        state.selected[bi] = rri;
        renderResults();
      }
    });

    // keyboard activation for reading rows
    $('#results').addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var row = e.target.closest ? e.target.closest('tr.reading-row') : null;
      if (!row) return;
      e.preventDefault();
      state.selected[+row.dataset.bi] = +row.dataset.ri;
      renderResults();
    });

    // drag-and-drop reorder inside the bench list
    var list = $('#bench-list');
    list.addEventListener('dragstart', function (e) {
      var row = e.target.closest ? e.target.closest('.bench-row') : null;
      if (!row) return;
      state.dragI = +row.dataset.i;
      row.classList.add('dragging');
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(state.dragI)); } catch (err) {}
    });
    list.addEventListener('dragover', function (e) {
      e.preventDefault();
      var row = e.target.closest ? e.target.closest('.bench-row') : null;
      $$('.bench-row', list).forEach(function (r) { r.classList.remove('drag-over'); });
      if (row) row.classList.add('drag-over');
    });
    list.addEventListener('drop', function (e) {
      e.preventDefault();
      var row = e.target.closest ? e.target.closest('.bench-row') : null;
      $$('.bench-row', list).forEach(function (r) { r.classList.remove('drag-over', 'dragging'); });
      if (state.dragI === null || !row) { state.dragI = null; return; }
      var target = +row.dataset.i;
      var from = state.dragI;
      state.dragI = null;
      if (from === target || !Array.isArray(state.proofStack)) return;
      var moved = state.proofStack.splice(from, 1)[0];
      var insertAt = target;
      if (from < target) insertAt = target - 1;
      state.proofStack.splice(insertAt, 0, moved);
      afterBenchChange();
    });
    list.addEventListener('dragend', function () {
      state.dragI = null;
      $$('.bench-row', list).forEach(function (r) { r.classList.remove('drag-over', 'dragging'); });
    });
  }

  // ---------------- boot ----------------
  function boot() {
    wireStatic();
    var name = 'samples/diffuse-coating-cases.json（自动读取）';
    fetch('samples/diffuse-coating-cases.json', { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) { loadCase(data, name); })
      .catch(function () { loadCase(deepClone(FALLBACK_CASE), '内置样例（与 samples/diffuse-coating-cases.json 一致）'); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
