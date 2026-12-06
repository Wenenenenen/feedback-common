/*!
 * coast-energy-planner / app.js
 * 页面交互：数据导入、起步电量联动、调用 planner.js 求解、
 * 渲染结果横幅 / 指标 / 两张联动 SVG 图 / 分段表 / 导出。
 * 所有来自文件的文本均通过 textContent / createTextNode 注入，避免 HTML 注入。
 */
(function () {
  'use strict';

  var CP = window.CoastPlanner;
  if (!CP) {
    document.body.innerHTML = '<p style="padding:24px;font-family:sans-serif">求解器 js/planner.js 加载失败，请检查文件。</p>';
    return;
  }

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var SVG_TAGS = { svg: 1, path: 1, circle: 1, line: 1, rect: 1, text: 1, g: 1 };
  function el(tag, attrs, children) {
    var node = SVG_TAGS[tag] ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.setAttribute('class', attrs[k]);
        else if (k === 'text') node.textContent = attrs[k];
        else node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  var state = {
    raw: null,
    sourceName: 'samples/coast-energy.json',
    sourceKind: 'fetch',
    startCharge: null,
    scenario: null,
    result: null,
    hoverK: null,
    geom: null
  };

  var solveTimer = null;
  var resizeTimer = null;

  /* ================= 主题 ================= */

  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem('ce-theme'); } catch (e) { /* ignore */ }
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.dataset.theme = (saved === 'light' || saved === 'dark') ? saved : (prefersDark ? 'dark' : 'light');
    $('#themeToggle').addEventListener('click', function () {
      var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('ce-theme', next); } catch (e) { /* ignore */ }
    });
  }

  /* ================= 数据载入 ================= */

  function setSourceMeta(name, kind, sc, hasError) {
    var box = $('#sourceMeta');
    var text = $('#sourceMetaText');
    box.classList.toggle('error', !!hasError);
    if (hasError) {
      text.textContent = name;
    } else if (sc) {
      text.textContent = name + ' · ' + sc.segments.length + ' 段 · 容量 ' + sc.capacity +
        ' · 起步档 ' + sc.startSpeed + ' · 起步电量 ' + sc.startCharge;
    } else {
      text.textContent = name;
    }
  }

  function showDataErrors(errors) {
    var box = $('#dataError');
    box.hidden = false;
    box.textContent = Array.isArray(errors) ? errors.join('\n') : String(errors);
  }
  function clearDataErrors() {
    var box = $('#dataError');
    box.hidden = true;
    box.textContent = '';
  }

  function applyData(raw, name, kind) {
    state.raw = raw;
    state.sourceName = name;
    state.sourceKind = kind;
    clearDataErrors();
    var chargeInput = $('#startCharge');
    chargeInput.classList.remove('invalid');
    var c = raw && typeof raw === 'object' && raw.start ? raw.start.charge : null;
    if (Number.isInteger(c) && c >= 0) {
      state.startCharge = c;
      chargeInput.value = c;
    }
    refresh();
  }

  function loadInitialSample() {
    setSourceMeta('正在载入 samples/coast-energy.json …', 'fetch', null, false);
    fetch('samples/coast-energy.json', { cache: 'no-cache' })
      .then(function (resp) {
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.json();
      })
      .then(function (raw) {
        applyData(raw, 'samples/coast-energy.json', 'fetch');
      })
      .catch(function () {
        if (window.COAST_SAMPLE) {
          applyData(window.COAST_SAMPLE, '内置样例（与 samples/coast-energy.json 一致）', 'embedded');
        } else {
          setSourceMeta('样例加载失败', 'fetch', null, true);
          showDataErrors(['无法加载 samples/coast-energy.json，且内置样例缺失。请通过“选择 JSON 文件”导入。']);
        }
      });
  }

  function importFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var raw;
      try {
        raw = JSON.parse(String(reader.result));
      } catch (err) {
        setSourceMeta(file.name + '（JSON 解析失败）', 'file', null, true);
        showDataErrors(['文件不是合法 JSON：' + err.message]);
        renderInvalidBanner('文件解析失败', '无法解析 ' + file.name + '：' + err.message);
        return;
      }
      applyData(raw, file.name, 'file');
    };
    reader.onerror = function () {
      showDataErrors(['读取文件失败：' + (reader.error && reader.error.message ? reader.error.message : '未知错误')]);
    };
    reader.readAsText(file, 'utf-8');
  }

  function bindImport() {
    var dz = $('#dropzone');
    var input = $('#fileInput');
    var pickBtn = $('#pickFileBtn');
    var sampleBtn = $('#loadSampleBtn');

    function openPicker() { input.click(); }
    dz.addEventListener('click', openPicker);
    dz.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPicker(); }
    });
    pickBtn.addEventListener('click', openPicker);
    input.addEventListener('change', function () {
      if (input.files && input.files[0]) importFile(input.files[0]);
      input.value = '';
    });
    sampleBtn.addEventListener('click', function () {
      if (window.COAST_SAMPLE) applyData(window.COAST_SAMPLE, '内置样例（与 samples/coast-energy.json 一致）', 'embedded');
    });

    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); dz.classList.add('dragover'); });
    });
    ['dragleave', 'dragdrop', 'drop'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); dz.classList.remove('dragover'); });
    });
    dz.addEventListener('drop', function (e) {
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) importFile(f);
    });
    // 防止拖到卡片外时浏览器直接打开文件
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('drop', function (e) { e.preventDefault(); });
  }

  /* ================= 参数联动 ================= */

  function bindParams() {
    var chargeInput = $('#startCharge');
    var range = $('#chargeRange');
    var hint = $('#chargeHint');

    chargeInput.addEventListener('input', function () {
      var v = chargeInput.value === '' ? null : Number(chargeInput.value);
      var cap = state.scenario ? state.scenario.capacity : (state.raw && Number.isInteger(state.raw.capacity) ? state.raw.capacity : 128);
      if (v === null || !Number.isInteger(v) || v < 0 || v > cap) {
        chargeInput.classList.add('invalid');
        hint.textContent = '起步电量必须是 0–' + cap + ' 的整数；当前输入未生效。';
        return;
      }
      chargeInput.classList.remove('invalid');
      hint.textContent = '修改后立即重新求最优解；电量为非负整数且不超过电池容量。';
      state.startCharge = v;
      range.value = v;
      scheduleSolve();
    });
    range.addEventListener('input', function () {
      var v = Number(range.value);
      chargeInput.value = v;
      chargeInput.classList.remove('invalid');
      state.startCharge = v;
      scheduleSolve();
    });
  }

  function scheduleSolve() {
    clearTimeout(solveTimer);
    solveTimer = setTimeout(refresh, 180);
  }

  function updateParamPanel(sc) {
    $('#capacityText').textContent = sc.capacity;
    $('#capacityBadge').textContent = sc.capacity;
    var range = $('#chargeRange');
    range.max = sc.capacity;
    if (state.startCharge === null) state.startCharge = sc.startCharge;
    range.value = Math.max(0, Math.min(sc.capacity, state.startCharge));
    $('#startSpeedBadge').textContent = sc.startSpeed + (sc.startSpeed === 0 ? '（初始档）' : '');
    $('#finishBadge').textContent = '档位 ' + sc.finish.minSpeed + '–' + sc.finish.maxSpeed +
      ' · 余电 ≥ ' + sc.finish.minCharge;
  }

  /* ================= 求解与总渲染 ================= */

  function refresh() {
    if (!state.raw) return;
    var sc;
    try {
      sc = CP.normalize(state.raw, { startCharge: state.startCharge });
    } catch (e) {
      handleNormalizeError(e);
      return;
    }
    state.scenario = sc;
    updateParamPanel(sc);
    setSourceMeta(state.sourceName, state.sourceKind, sc, false);
    clearDataErrors();

    var res;
    try {
      res = CP.solve(sc);
    } catch (err) {
      renderInvalidBanner('求解器内部错误', String(err && err.message ? err.message : err));
      return;
    }
    state.result = res;
    renderStatus(sc, res);
    if (res.ok) {
      $('#chartsCard').hidden = false;
      $('#tableCard').hidden = false;
      $('#exportCard').hidden = false;
      renderCharts(sc, res);
      renderTable(sc, res);
    } else {
      $('#chartsCard').hidden = true;
      $('#tableCard').hidden = true;
      $('#exportCard').hidden = true;
    }
  }

  function handleNormalizeError(e) {
    var errors = e && e.errors ? e.errors : [String(e)];
    var chargeOnly = errors.length === 1 && /起步电量/.test(errors[0]);
    if (chargeOnly) {
      var input = $('#startCharge');
      input.classList.add('invalid');
      $('#chargeHint').textContent = errors[0];
      return;
    }
    showDataErrors(errors);
    setSourceMeta(state.sourceName + '（数据校验未通过）', state.sourceKind, null, true);
    renderInvalidBanner('数据校验未通过，无法求解', errors.join('\n'));
    $('#chartsCard').hidden = true;
    $('#tableCard').hidden = true;
    $('#exportCard').hidden = true;
  }

  function iconCheck() {
    return el('span', { class: 'result-icon', 'aria-hidden': 'true' }, [
      el('svg', { viewBox: '0 0 24 24', width: '22', height: '22', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [
        el('path', { d: 'M20 6 9 17l-5-5' })
      ])
    ]);
  }
  function iconWarn() {
    return el('span', { class: 'result-icon', 'aria-hidden': 'true' }, [
      el('svg', { viewBox: '0 0 24 24', width: '22', height: '22', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [
        el('path', { d: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z' }),
        el('path', { d: 'M12 9v4' }), el('path', { d: 'M12 17h.01' })
      ])
    ]);
  }
  function iconInfo() {
    return el('svg', { viewBox: '0 0 24 24', width: '15', height: '15', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, [
      el('circle', { cx: '12', cy: '12', r: '9' }), el('path', { d: 'M12 16v-4' }), el('path', { d: 'M12 8h.01' })
    ]);
  }

  function renderInvalidBanner(title, message) {
    var slot = $('#statusSlot');
    slot.textContent = '';
    var banner = el('div', { class: 'result-banner bad' }, [
      iconWarn(),
      el('div', { class: 'result-main' }, [
        el('div', { class: 'result-title', text: title }),
        el('p', { class: 'result-msg', text: message })
      ])
    ]);
    slot.appendChild(banner);
  }

  function fracText(num, den) { return den === 1 ? String(num) : num + '/' + den; }

  // 段时间精确分数：先约分，分母为 1 时直接显示整数
  function segmentTimeText(r) {
    var sg = CP.gcd(r.dist, r.speed);
    return fracText(r.dist / sg, r.speed / sg);
  }

  function renderStatus(sc, res) {
    var slot = $('#statusSlot');
    slot.textContent = '';

    if (!res.ok) {
      var main = el('div', { class: 'result-main' }, [
        el('div', { class: 'result-title', text: '无解：当前约束下不存在合规配速' }),
        el('p', { class: 'result-msg', text: res.message })
      ]);
      if (res.hint) main.appendChild(el('p', { class: 'result-hint', text: res.hint }));
      if (res.diagnostics) {
        var d = res.diagnostics;
        var chips = [];
        if (typeof d.reachableTerminalStates === 'number') chips.push('可到达终点状态 ' + d.reachableTerminalStates + ' 个');
        chips.push('可达终档最高余电 ' + d.maxChargeOverall);
        if (d.gearIntervalReachable) {
          chips.push('终点档位区间可达，其内最高余电 ' + d.maxChargeWithinFinishGear);
        } else {
          chips.push('终点档位区间不可达');
          if (d.reachableFinalSpeeds && d.reachableFinalSpeeds.length) {
            chips.push('可达终档：' + d.reachableFinalSpeeds.join('、'));
          }
        }
        main.appendChild(el('ul', { class: 'diag-list' }, chips.map(function (t) { return el('li', { text: t }); })));
      }
      slot.appendChild(el('div', { class: 'result-banner bad' }, [iconWarn(), main]));
      return;
    }

    var ft = res.totalExact;
    var meterPct = Math.round((res.finalCharge / sc.capacity) * 100);
    var meterLow = res.finalCharge / sc.capacity <= 0.25;

    var metrics = el('div', { class: 'metrics' }, [
      el('div', { class: 'metric' }, [
        el('div', { class: 'metric-label', text: '精确总时间（Σ 长度 ÷ 档位）' }),
        el('div', { class: 'metric-value fraction', text: fracText(ft.numerator, ft.denominator) }),
        el('div', { class: 'metric-sub', text: '≈ ' + res.totalDecimal.toFixed(6) + ' 时间单位' })
      ]),
      el('div', { class: 'metric' }, [
        el('div', { class: 'metric-label', text: '终点余电（平局优先项）' }),
        el('div', { class: 'metric-value', text: res.finalCharge + ' / ' + sc.capacity }),
        el('div', { class: 'meter' }, [el('div', { class: 'meter-fill' + (meterLow ? ' low' : ''), style: 'width:' + meterPct + '%' })])
      ]),
      el('div', { class: 'metric' }, [
        el('div', { class: 'metric-label', text: '终点档位' }),
        el('div', { class: 'metric-value', text: String(res.finalSpeed) }),
        el('div', { class: 'metric-sub', text: '要求 [' + sc.finish.minSpeed + ', ' + sc.finish.maxSpeed + '] · 余电 ≥ ' + sc.finish.minCharge })
      ]),
      el('div', { class: 'metric' }, [
        el('div', { class: 'metric-label', text: '段数 / 精确公分母' }),
        el('div', { class: 'metric-value', text: String(sc.n) }),
        el('div', { class: 'metric-sub', text: 'LCM = ' + sc.L + '（整数刻度比较）' })
      ])
    ]);

    var tie = el('div', { class: 'tie-note' }, [
      iconInfo(),
      el('span', { text: '裁决顺序：总时间按公共分母整数精确比较 → 同时间取终点余电更多 → 再取档位序列字典序最小。当前方案即该顺序下的唯一最优（含平局裁决）。' })
    ]);

    var mainOk = el('div', { class: 'result-main' }, [
      el('div', { class: 'result-title', text: '已求得全局最短合规配速' }),
      el('p', { class: 'result-msg', text: '最优档位序列（按段）：' + res.gears.join(' · ') }),
      metrics,
      tie
    ]);
    slot.appendChild(el('div', { class: 'result-banner ok' }, [iconCheck(), mainOk]));
  }

  /* ================= 图表 ================= */

  function niceXKeys(n) {
    var set = {};
    var keys = [];
    for (var j = 0; j <= 5; j++) {
      var k = Math.round((j * n) / 5);
      if (!set[k]) { set[k] = true; keys.push(k); }
    }
    return keys.sort(function (a, b) { return a - b; });
  }

  function chargeTicks(C) {
    var candidates = [1, 2, 5, 10, 20, 25, 50, 100];
    var step = candidates[candidates.length - 1];
    for (var i = 0; i < candidates.length; i++) {
      if (C / candidates[i] <= 7) { step = candidates[i]; break; }
    }
    var ticks = [];
    for (var c = 0; c <= C; c += step) ticks.push(c);
    if (ticks[ticks.length - 1] !== C && C - ticks[ticks.length - 1] >= step * 0.5) ticks.push(C);
    return ticks;
  }

  function svgEl(name, attrs) {
    var node = document.createElementNS('http://www.w3.org/2000/svg', name);
    if (attrs) Object.keys(attrs).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    return node;
  }

  function renderCharts(sc, res) {
    var batteryHost = $('#batteryChartHost');
    var gearHost = $('#gearChartHost');
    var W = Math.max(300, Math.round(batteryHost.clientWidth || 820));
    var padL = 46, padR = 52, padT = 16, padB = 30;
    var plotW = W - padL - padR;

    var n = sc.n;
    function X(k) { return padL + (k / n) * plotW; }

    // ---- 电量图几何 ----
    var BH = 232;
    var bPlotH = BH - padT - padB;
    function BY(c) { return padT + bPlotH * (1 - c / sc.capacity); }
    var bTicks = chargeTicks(sc.capacity);

    // ---- 档位图几何（固定 0..16）----
    var GH = 168;
    var gPlotH = GH - padT - padB;
    function GY(g) { return padT + gPlotH * (1 - g / 16); }
    var gTicks = [0, 4, 8, 12, 16];

    state.geom = { W: W, X: X, BY: BY, GY: GY, sc: sc, res: res, BH: BH, GH: GH, padT: padT, padB: padB };

    var xKeys = niceXKeys(n);

    /* ---------- 电量 SVG（用字符串组装静态部分，交互层随后取节点） ---------- */
    var bParts = [];
    bParts.push('<svg width="' + W + '" height="' + BH + '" role="img" aria-label="沿程电量图，共 ' + n + ' 段">');
    // 横向网格 + Y 刻度
    bTicks.forEach(function (c) {
      var y = BY(c);
      bParts.push('<line class="grid-line" x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '"/>');
      bParts.push('<text class="tick-text" x="' + (padL - 8) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end">' + c + '</text>');
    });
    // 纵向 X 刻度网格 + 标签
    xKeys.forEach(function (k) {
      var x = X(k);
      bParts.push('<line class="grid-line" x1="' + x.toFixed(1) + '" y1="' + padT + '" x2="' + x.toFixed(1) + '" y2="' + (BH - padB) + '" opacity="0.6"/>');
      bParts.push('<text class="tick-text" x="' + x.toFixed(1) + '" y="' + (BH - 9) + '" text-anchor="middle">' + (k === 0 ? '起步' : k) + '</text>');
    });
    // 坐标轴底线
    bParts.push('<line class="axis-line" x1="' + padL + '" y1="' + (BH - padB) + '" x2="' + (W - padR) + '" y2="' + (BH - padB) + '"/>');

    // 终点最低电量参考线
    if (sc.finish.minCharge > 0) {
      var ym = BY(sc.finish.minCharge);
      bParts.push('<line class="threshold-line" x1="' + padL + '" y1="' + ym.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + ym.toFixed(1) + '" stroke-dasharray="5 4"/>');
      bParts.push('<text class="threshold-label" x="' + (padL + 7) + '" y="' + (ym - 6).toFixed(1) + '" style="paint-order:stroke;stroke:var(--surface);stroke-width:3px;stroke-linejoin:round">终点最低电量 ≥ ' + sc.finish.minCharge + '</text>');
    }

    // 电量面积 + 折线（点 k=0 起步，k=i+1 第 i 段后）
    var bPts = [{ k: 0, c: sc.startCharge }];
    res.rows.forEach(function (r, i) { bPts.push({ k: i + 1, c: r.chargeAfter }); });
    var lineD = bPts.map(function (p, idx) {
      return (idx === 0 ? 'M ' : 'L ') + X(p.k).toFixed(1) + ' ' + BY(p.c).toFixed(1);
    }).join(' ');
    var areaD = lineD + ' L ' + X(n).toFixed(1) + ' ' + BY(0).toFixed(1) +
      ' L ' + X(0).toFixed(1) + ' ' + BY(0).toFixed(1) + ' Z';
    bParts.push('<path class="area-blue" d="' + areaD + '"/>');
    bParts.push('<path class="series-line-blue" d="' + lineD + '"/>');

    // 终点端点 + 直接标签
    var endC = res.finalCharge;
    bParts.push('<circle cx="' + X(n).toFixed(1) + '" cy="' + BY(endC).toFixed(1) + '" r="4.5" style="fill:var(--series-blue);stroke:var(--surface);stroke-width:2"/>');
    bParts.push('<text class="end-label" x="' + (X(n) - 10).toFixed(1) + '" y="' + (BY(endC) - 10).toFixed(1) + '" text-anchor="end">余电 ' + endC + '</text>');

    // 十字线层
    bParts.push('<g class="cross-group" id="chB" style="display:none;pointer-events:none">' +
      '<line class="crosshair-line" y1="' + padT + '" y2="' + (BH - padB) + '"/>' +
      '<circle class="ch-dot" r="4.5" style="fill:var(--series-blue);stroke:var(--surface);stroke-width:2"/>' +
      '</g>');
    // 命中层
    bParts.push('<rect class="hit-area" x="' + padL + '" y="' + padT + '" width="' + plotW + '" height="' + bPlotH + '"/>');
    bParts.push('</svg>');
    batteryHost.innerHTML = bParts.join('');

    /* ---------- 档位 SVG ---------- */
    var gParts = [];
    gParts.push('<svg width="' + W + '" height="' + GH + '" role="img" aria-label="各段档位阶梯图，共 ' + n + ' 段">');
    gTicks.forEach(function (g) {
      var y = GY(g);
      gParts.push('<line class="grid-line" x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '"/>');
      gParts.push('<text class="tick-text" x="' + (padL - 8) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end">' + g + '</text>');
    });
    xKeys.forEach(function (k) {
      var x = X(k);
      gParts.push('<line class="grid-line" x1="' + x.toFixed(1) + '" y1="' + padT + '" x2="' + x.toFixed(1) + '" y2="' + (GH - padB) + '" opacity="0.6"/>');
      gParts.push('<text class="tick-text" x="' + x.toFixed(1) + '" y="' + (GH - 9) + '" text-anchor="middle">' + (k === 0 ? '起步' : k) + '</text>');
    });
    gParts.push('<line class="axis-line" x1="' + padL + '" y1="' + (GH - padB) + '" x2="' + (W - padR) + '" y2="' + (GH - padB) + '"/>');

    // 阶梯线：每段在 [i, i+1] 上保持该段档位，边界处竖直跳变
    var stepD = 'M ' + X(0).toFixed(1) + ' ' + GY(res.gears[0]).toFixed(1);
    for (var i = 0; i < n; i++) {
      stepD += ' H ' + X(i + 1).toFixed(1);
      if (i + 1 < n) stepD += ' V ' + GY(res.gears[i + 1]).toFixed(1);
    }
    gParts.push('<path class="series-line-violet" d="' + stepD + '"/>');

    // 固定起步档空心点
    gParts.push('<circle cx="' + X(0).toFixed(1) + '" cy="' + GY(sc.startSpeed).toFixed(1) + '" r="4" style="fill:var(--surface);stroke:var(--text-secondary);stroke-width:2"/>');

    // 终点端点 + 标签
    gParts.push('<circle cx="' + X(n).toFixed(1) + '" cy="' + GY(res.finalSpeed).toFixed(1) + '" r="4.5" style="fill:var(--series-violet);stroke:var(--surface);stroke-width:2"/>');
    gParts.push('<text class="end-label" x="' + (X(n) - 10).toFixed(1) + '" y="' + (GY(res.finalSpeed) - 10).toFixed(1) + '" text-anchor="end">档位 ' + res.finalSpeed + '</text>');

    gParts.push('<g class="cross-group" id="chG" style="display:none;pointer-events:none">' +
      '<line class="crosshair-line" y1="' + padT + '" y2="' + (GH - padB) + '"/>' +
      '<circle class="ch-dot" r="4.5" style="fill:var(--series-violet);stroke:var(--surface);stroke-width:2"/>' +
      '</g>');
    gParts.push('<rect class="hit-area" x="' + padL + '" y="' + padT + '" width="' + plotW + '" height="' + gPlotH + '"/>');
    gParts.push('</svg>');
    gearHost.innerHTML = gParts.join('');

    bindChartInteraction(batteryHost.querySelector('svg'), gearHost.querySelector('svg'));
    state.hoverK = null;
    hideTooltip();
  }

  function kFromEvent(svg, e) {
    var geom = state.geom;
    if (!geom) return 0;
    var ctm = svg.getScreenCTM();
    if (!ctm) return null;
    var pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    var p = pt.matrixTransform(ctm.inverse());
    var k = Math.round((p.x - 46) / (geom.W - 46 - 52) * geom.sc.n);
    return Math.max(0, Math.min(geom.sc.n, k));
  }

  function chargeAtK(k) {
    var g = state.geom;
    if (k === 0) return g.sc.startCharge;
    return g.res.rows[k - 1].chargeAfter;
  }
  function gearAtK(k) {
    var g = state.geom;
    if (k === 0) return g.sc.startSpeed;
    return g.res.gears[k - 1];
  }

  function setHover(k) {
    state.hoverK = k;
    var geom = state.geom;
    var chB = $('#chB'), chG = $('#chG');
    if (k === null || !geom || !chB || !chG) {
      if (chB) chB.style.display = 'none';
      if (chG) chG.style.display = 'none';
      $all('#segmentTbody tr.row-hover').forEach(function (tr) { tr.classList.remove('row-hover'); });
      return;
    }
    var x = geom.X(k);
    var lineB = chB.querySelector('line');
    lineB.setAttribute('x1', x.toFixed(1));
    lineB.setAttribute('x2', x.toFixed(1));
    var dotB = chB.querySelector('circle');
    dotB.setAttribute('cx', x.toFixed(1));
    dotB.setAttribute('cy', geom.BY(chargeAtK(k)).toFixed(1));
    chB.style.display = '';

    var lineG = chG.querySelector('line');
    lineG.setAttribute('x1', x.toFixed(1));
    lineG.setAttribute('x2', x.toFixed(1));
    var dotG = chG.querySelector('circle');
    dotG.setAttribute('cx', x.toFixed(1));
    dotG.setAttribute('cy', geom.GY(gearAtK(k)).toFixed(1));
    chG.style.display = '';

    $all('#segmentTbody tr.row-hover').forEach(function (tr) { tr.classList.remove('row-hover'); });
    if (k >= 1) {
      var tr = $('#segmentTbody tr[data-i="' + (k - 1) + '"]');
      if (tr) tr.classList.add('row-hover');
    }
  }

  var tooltip = $('#chartTooltip');

  function ttRow(color, label, value) {
    var row = el('div', { class: 'tt-row' });
    row.appendChild(el('span', { class: 'tt-key', style: 'background:' + color }));
    row.appendChild(el('span', { text: label }));
    row.appendChild(el('span', { class: 'tt-val', text: value }));
    return row;
  }

  function buildTip(k) {
    var geom = state.geom;
    var sc = geom.sc, res = geom.res;
    var frag = document.createDocumentFragment();
    if (k === 0) {
      frag.appendChild(el('div', { class: 'tt-title', text: '起步状态（边界 0）' }));
      frag.appendChild(ttRow('var(--series-violet)', '起步档', String(sc.startSpeed)));
      frag.appendChild(ttRow('var(--series-blue)', '起步电量', sc.startCharge + ' / ' + sc.capacity));
      return frag;
    }
    var r = res.rows[k - 1];
    frag.appendChild(el('div', { class: 'tt-title', text: '第 ' + k + ' 段跑完后（边界 ' + k + '/' + sc.n + '）' }));
    frag.appendChild(ttRow('var(--series-violet)', '档位', String(r.speed)));
    frag.appendChild(ttRow('transparent', '段长度', String(r.dist)));
    frag.appendChild(ttRow('transparent', '升 / 降限', '↑' + r.rise + ' / ↓' + r.fall));
    frag.appendChild(el('div', { class: 'tt-divider' }));
    frag.appendChild(ttRow('var(--series-blue)', '电量', r.chargeBefore + ' → ' + r.chargeAfter + ' / ' + sc.capacity));
    frag.appendChild(ttRow('transparent', '耗电 / 回收', r.spend + ' / +' + r.regen));
    frag.appendChild(ttRow('transparent', '段时间（精确）', segmentTimeText(r)));
    frag.appendChild(ttRow('transparent', '段时间（约）', (r.dist / r.speed).toFixed(4)));
    return frag;
  }

  function showTip(k, clientX, clientY) {
    tooltip.hidden = false;
    tooltip.textContent = '';
    tooltip.appendChild(buildTip(k));
    var card = $('#chartsCard');
    var cardRect = card.getBoundingClientRect();
    var x, y;
    if (clientX != null) {
      x = clientX - cardRect.left + 16;
      y = clientY - cardRect.top + 14;
    } else {
      var dot = $('#chB circle.ch-dot');
      var r = dot ? dot.getBoundingClientRect() : cardRect;
      x = r.left - cardRect.left + 14;
      y = r.top - cardRect.top - tooltip.offsetHeight - 10;
    }
    tooltip.style.left = '0px';
    tooltip.style.top = '0px';
    var tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
    if (x + tw > cardRect.width - 10) x = x - tw - 28;
    if (y + th > cardRect.height - 8) y = y - th - 22;
    tooltip.style.left = Math.max(6, x) + 'px';
    tooltip.style.top = Math.max(6, y) + 'px';
  }

  function hideTooltip() { tooltip.hidden = true; tooltip.textContent = ''; }

  function bindChartInteraction(bSvg, gSvg) {
    [bSvg, gSvg].forEach(function (svg) {
      svg.addEventListener('pointermove', function (e) {
        var k = kFromEvent(svg, e);
        if (k == null) return;
        setHover(k);
        showTip(k, e.clientX, e.clientY);
      });
      svg.addEventListener('pointerleave', function () {
        setHover(null);
        hideTooltip();
      });
    });
    // 键盘方向键在 host 上只绑定一次（SVG 会随重绘替换，host 不变）
    [$('#batteryChartHost'), $('#gearChartHost')].forEach(function (host) {
      if (host.dataset.keyBound) return;
      host.dataset.keyBound = '1';
      host.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        if (!state.geom) return;
        var cur = state.hoverK == null ? 0 : state.hoverK;
        var k = e.key === 'ArrowRight' ? Math.min(state.geom.sc.n, cur + 1) : Math.max(0, cur - 1);
        setHover(k);
        showTip(k, null, null);
      });
    });
  }

  /* ================= 表格 ================= */

  function td(text, opts) {
    opts = opts || {};
    var node = el('td', opts.cls ? { class: opts.cls } : null, [text]);
    return node;
  }

  function renderTable(sc, res) {
    var tbody = $('#segmentTbody');
    $('#tableCount').textContent = sc.n + ' 段';
    tbody.textContent = '';
    var frag = document.createDocumentFragment();

    res.rows.forEach(function (r) {
      var tr = el('tr', { 'data-i': r.index });

      tr.appendChild(td(String(r.index + 1)));
      tr.appendChild(td(String(r.dist), { cls: 'num' }));

      var gearTd = el('td');
      gearTd.appendChild(el('span', { class: 'gear-chip', text: String(r.speed) }));
      tr.appendChild(gearTd);

      tr.appendChild(td('↑' + r.rise + ' / ↓' + r.fall, { cls: 'num' }));
      tr.appendChild(td(String(r.spend), { cls: 'num' }));
      tr.appendChild(td('+' + r.regen, { cls: 'num' }));
      tr.appendChild(td(String(r.chargeBefore), { cls: 'num charge-cell' }));
      tr.appendChild(td(String(r.chargeAfter), { cls: 'num charge-cell' + (r.index === sc.n - 1 ? ' is-final' : '') }));

      var timeTd = el('td');
      timeTd.appendChild(el('span', { class: 'time-frac', text: segmentTimeText(r) + '（约 ' + (r.dist / r.speed).toFixed(3) + '）' }));
      tr.appendChild(timeTd);

      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
  }

  // 表格行悬停与图表十字线联动（事件委托，只绑定一次）
  function bindTableHover() {
    var tbody = $('#segmentTbody');
    tbody.addEventListener('pointerover', function (e) {
      var tr = e.target.closest ? e.target.closest('tr[data-i]') : null;
      if (tr) setHover(Number(tr.dataset.i) + 1);
    });
    tbody.addEventListener('pointerleave', function () {
      setHover(null);
    });
  }

  /* ================= 导出 ================= */

  function downloadBlob(filename, content, mime) {
    var blob = new Blob([content], { type: mime || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }

  function timestamp() {
    var d = new Date();
    function p(x) { return String(x).padStart(2, '0'); }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function exportJson() {
    if (!state.result || !state.scenario || !state.result.ok) return;
    var data = CP.buildExport(state.scenario, state.result, {
      sourceName: state.sourceName,
      sourceKind: state.sourceKind
    });
    downloadBlob('coast-energy-plan-' + timestamp() + '.json', JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
    feedback('已导出 JSON：含各段档位、沿程电量与精确总时间 ' + data.objective.totalTimeExact + '。', true);
  }

  function exportCsv() {
    if (!state.result || !state.scenario || !state.result.ok) return;
    var csv = CP.toCSV(state.scenario, state.result);
    downloadBlob('coast-energy-plan-' + timestamp() + '.csv', '﻿' + csv, 'text/csv;charset=utf-8');
    feedback('已导出 CSV 分段明细表（UTF-8 BOM，Excel 可直接打开）。', true);
  }

  function summaryText() {
    var sc = state.scenario, res = state.result;
    var ft = res.totalExact;
    return [
      '【海岸竞速分段配速方案】',
      '数据来源：' + state.sourceName,
      '起步参数：起步档 ' + sc.startSpeed + '，起步电量 ' + sc.startCharge + ' / ' + sc.capacity,
      '终点要求：档位 [' + sc.finish.minSpeed + ', ' + sc.finish.maxSpeed + ']，余电 ≥ ' + sc.finish.minCharge,
      '段数：' + sc.n,
      '最优档位序列：' + res.gears.join(' → '),
      '精确总时间：' + ft.numerator + '/' + ft.denominator + '（≈ ' + res.totalDecimal.toFixed(10) + '）',
      '终点：档位 ' + res.finalSpeed + '，余电 ' + res.finalCharge + ' / ' + sc.capacity,
      '裁决：最短精确时间 → 终点余电最多 → 档位序列字典序最小'
    ].join('\n');
  }

  function copySummary() {
    if (!state.result || !state.result.ok) return;
    var text = summaryText();
    function done() { feedback('结果摘要已复制到剪贴板。', true); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  }
  function fallbackCopy(text, done) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); }
    catch (e) { feedback('复制失败，请手动选择文本。', false); }
    ta.remove();
  }

  var feedbackTimer = null;
  function feedback(msg, ok) {
    var box = $('#exportFeedback');
    box.textContent = msg;
    box.classList.toggle('feedback-ok', !!ok);
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(function () { box.textContent = ''; box.classList.remove('feedback-ok'); }, 4200);
  }

  function bindExport() {
    $('#exportJsonBtn').addEventListener('click', exportJson);
    $('#exportCsvBtn').addEventListener('click', exportCsv);
    $('#copySummaryBtn').addEventListener('click', copySummary);
  }

  /* ================= 尺寸变化重绘 ================= */

  function bindResize() {
    var ro = null;
    if (window.ResizeObserver) {
      ro = new ResizeObserver(function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () {
          if (state.result && state.result.ok && state.scenario) renderCharts(state.scenario, state.result);
        }, 140);
      });
      ro.observe($('#batteryChartHost'));
      ro.observe($('#gearChartHost'));
    }
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        if (state.result && state.result.ok && state.scenario) renderCharts(state.scenario, state.result);
      }, 140);
    });
  }

  /* ================= 启动 ================= */

  initTheme();
  bindImport();
  bindParams();
  bindExport();
  bindResize();
  bindTableHover();
  loadInitialSample();
})();
