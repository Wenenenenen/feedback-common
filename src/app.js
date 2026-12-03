'use strict';
/* Relic Cache Odds —— 页面控制器：状态、渲染、交互、导入导出与自动化钩子 */
(function () {
  var Engine = window.RelicEngine;
  if (!Engine) { console.error('RelicEngine 未加载'); return; }

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    fileInput: $('fileInput'), importBtn: $('importBtn'), loadSampleBtn: $('loadSampleBtn'),
    exportConfigBtn: $('exportConfigBtn'), copyConfigBtn: $('copyConfigBtn'),
    copyWitnessBtn: $('copyWitnessBtn'), exportWitnessBtn: $('exportWitnessBtn'),
    alertBox: $('alertBox'), alertBody: $('alertBody'), alertClose: $('alertClose'),
    sourceBadge: $('sourceBadge'), sourceLabel: $('sourceLabel'), computeText: $('computeText'),
    weightHead: $('weightHead'), weightBody: $('weightBody'),
    dimCount: $('dimCount'), totalWeight: $('totalWeight'), placementCount: $('placementCount'),
    lockedCount: $('lockedCount'),
    noSolution: $('noSolution'), noSolutionReason: $('noSolutionReason'),
    probWrap: $('probWrap'), probHead: $('probHead'), probBody: $('probBody'), probCleared: $('probCleared'),
    lookupForm: $('lookupForm'), ticketInput: $('ticketInput'), lookupBtn: $('lookupBtn'),
    lookupHint: $('lookupHint'), lookupResult: $('lookupResult'),
    witnessText: $('witnessText'), themeToggle: $('themeToggle')
  };

  var state = {
    source: '内置样例',
    caches: [],
    relicsRaw: [],
    relicIds: [],      // BigInt[]
    weights: [],       // BigInt[][]
    lockByCache: []    // number[]，-1 = 未锁
  };
  var ledger = null;
  var lastQuery = null; // { input, result }

  /* ---------------- 小工具 ---------------- */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function showAlert(msg) {
    els.alertBody.textContent = msg;
    els.alertBox.classList.add('show');
  }
  function hideAlert() { els.alertBox.classList.remove('show'); }

  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime || 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(url); }, 2000);
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () {
        return fallbackCopy(text);
      });
    }
    return Promise.resolve(fallbackCopy(text));
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  function pctParts(m) {
    if (m.num === '0') return { text: '0.00%', width: '0%' };
    var num = BigInt(m.num), den = BigInt(m.den);
    var bp = num * 10000n / den; // 基点（1/100 个百分点）
    var whole = bp / 100n;
    var frac = bp % 100n;
    return { text: whole.toString() + '.' + frac.toString().padStart(2, '0') + '%', width: (Number(bp) / 100).toString() + '%' };
  }

  /* ---------------- 载入与状态 ---------------- */

  function loadRaw(raw, source) {
    var problem;
    try {
      problem = Engine.normalizeRaw(raw);
    } catch (e) {
      showAlert('导入失败：' + e.message);
      return false;
    }
    state.caches = problem.cacheNames;
    state.relicsRaw = problem.relicIdRaw;
    state.relicIds = problem.relicIds;
    state.weights = problem.w;
    state.lockByCache = problem.lockByCache;
    state.source = source;
    els.sourceLabel.textContent = source;
    els.sourceBadge.classList.remove('stale');
    hideAlert();
    renderEditor();
    recompute();
    return true;
  }

  function currentProblem() {
    return {
      n: state.caches.length,
      cacheNames: state.caches,
      relicIds: state.relicIds,
      relicIdRaw: state.relicsRaw,
      w: state.weights,
      lockByCache: state.lockByCache.slice()
    };
  }

  /* ---------------- 权重 / 锁定编辑 ---------------- */

  function renderEditor() {
    var n = state.caches.length;
    var head = ['<tr><th class="cache-head" scope="col">藏点 ＼ 遗物<br><small>列序 = relics 数组</small></th>'];
    for (var j = 0; j < n; j++) {
      head.push('<th scope="col"><span class="mono">#' + esc(state.relicIds[j].toString()) + '</span></th>');
    }
    head.push('<th scope="col" class="lock-col">锁定</th></tr>');
    els.weightHead.innerHTML = head.join('');

    var body = [];
    for (var i = 0; i < n; i++) {
      var row = ['<tr data-cache-i="' + i + '">'];
      row.push('<th class="cache-head" scope="row">' +
        '<span class="cache-name">' + esc(state.caches[i]) + '</span>' +
        '<span class="cache-lock-state" data-lock-state-i="' + i + '">未锁</span></th>');
      for (var jj = 0; jj < n; jj++) {
        var id = state.relicIds[jj].toString();
        var wv = state.weights[i][jj].toString();
        row.push('<td class="weight-cell' + (state.weights[i][jj] === 0n ? ' zero' : '') + '" data-i="' + i + '" data-j="' + jj + '" data-relic-id="' + esc(id) + '">' +
          '<div class="w-input-wrap">' +
          '<input type="text" inputmode="numeric" class="weight-input" data-weight-input data-i="' + i + '" data-j="' + jj + '" ' +
          'value="' + esc(wv) + '" aria-label="藏点「' + esc(state.caches[i]) + '」对遗物 #' + esc(id) + ' 的权重">' +
          '<button type="button" class="lock-cell-btn" data-lock-cell data-i="' + i + '" data-j="' + jj + '" ' +
          'aria-pressed="false" title="锁定 藏点「' + esc(state.caches[i]) + '」→ 遗物 #' + esc(id) + '">锁</button>' +
          '</div></td>');
      }
      var opts = ['<option value="">不锁定（解锁）</option>'];
      for (var k = 0; k < n; k++) {
        opts.push('<option value="' + esc(state.relicIds[k].toString()) + '">#' + esc(state.relicIds[k].toString()) + '</option>');
      }
      row.push('<td class="lock-col"><div class="lock-row">' +
        '<select class="lock-select" data-lock-select data-i="' + i + '" aria-label="藏点「' + esc(state.caches[i]) + '」的锁定遗物">' + opts.join('') + '</select>' +
        '<button type="button" class="btn sm ghost" data-unlock-row data-i="' + i + '" disabled>解锁</button>' +
        '</div></td></tr>');
      body.push(row.join(''));
    }
    els.weightBody.innerHTML = body.join('');
    syncLockUI();
  }

  function syncLockUI() {
    for (var i = 0; i < state.caches.length; i++) {
      var li = state.lockByCache[i];
      var locked = li !== -1;
      var sel = els.weightBody.querySelector('select.lock-select[data-i="' + i + '"]');
      if (sel) {
        sel.value = locked ? state.relicIds[li].toString() : '';
        sel.classList.toggle('locked', locked);
      }
      var btn = els.weightBody.querySelector('button[data-unlock-row][data-i="' + i + '"]');
      if (btn) btn.disabled = !locked;
      var st = els.weightBody.querySelector('[data-lock-state-i="' + i + '"]');
      if (st) {
        st.textContent = locked ? '已锁 #' + state.relicIds[li].toString() : '未锁';
        st.classList.toggle('locked', locked);
      }
      var cells = els.weightBody.querySelectorAll('button[data-lock-cell][data-i="' + i + '"]');
      cells.forEach(function (b) {
        var j = Number(b.getAttribute('data-j'));
        var on = locked && li === j;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('is-locked', on);
        b.title = on
          ? '解除 藏点「' + state.caches[i] + '」→ 遗物 #' + state.relicIds[j].toString() + ' 的锁定'
          : '锁定 藏点「' + state.caches[i] + '」→ 遗物 #' + state.relicIds[j].toString();
      });
    }
  }

  function markEdited() {
    els.sourceLabel.textContent = state.source + ' · 已手动修改';
    els.sourceBadge.classList.add('stale');
  }

  /** 从所有权重输入框同步到 state；有非法值时返回 false。 */
  function syncWeightsFromDom() {
    var inputs = els.weightBody.querySelectorAll('input.weight-input');
    var bad = [];
    inputs.forEach(function (inp) {
      var i = Number(inp.getAttribute('data-i'));
      var j = Number(inp.getAttribute('data-j'));
      var label = '藏点「' + state.caches[i] + '」× 遗物 #' + state.relicIds[j].toString();
      try {
        var v = Engine.parseWeight(inp.value, label);
        state.weights[i][j] = v;
        inp.classList.remove('invalid');
        var cell = inp.closest('td.weight-cell');
        if (cell) cell.classList.toggle('zero', v === 0n);
      } catch (e) {
        inp.classList.add('invalid');
        bad.push(e.message);
      }
    });
    if (bad.length) {
      showAlert('有 ' + bad.length + ' 个权重不是合法的非负整数，暂未重算：\n' + bad.slice(0, 6).join('\n') +
        (bad.length > 6 ? '\n……另有 ' + (bad.length - 6) + ' 处' : ''));
      els.computeText.textContent = '存在非法权重';
      return false;
    }
    hideAlert();
    return true;
  }

  function onWeightsEdited() {
    if (!syncWeightsFromDom()) return;
    markEdited();
    recompute();
  }

  function setRowLock(i, j) {
    if (i < 0 || i >= state.caches.length) return;
    state.lockByCache[i] = j; // -1 解锁
    syncLockUI();
    markEdited();
    recompute();
  }

  function toggleCellLock(i, j) {
    setRowLock(i, state.lockByCache[i] === j ? -1 : j);
  }

  /* ---------------- 核算渲染 ---------------- */

  function recompute() {
    try {
      ledger = Engine.solve(currentProblem());
    } catch (e) {
      showAlert('核算失败：' + (e && e.message ? e.message : e));
      return;
    }
    renderStats();
    renderProbability();
    renderNoSolution();
    runLookupFromInput();
    renderWitness();
    els.computeText.textContent = '已核算';
  }

  function renderStats() {
    els.dimCount.textContent = state.caches.length + ' × ' + state.caches.length;
    els.totalWeight.textContent = ledger.total.toString();
    els.totalWeight.setAttribute('data-value', ledger.total.toString());
    els.placementCount.textContent = ledger.placementCount.toString();
    els.placementCount.setAttribute('data-value', ledger.placementCount.toString());
    var locked = state.lockByCache.filter(function (x) { return x >= 0; }).length;
    els.lockedCount.textContent = String(locked);
  }

  function renderNoSolution() {
    if (ledger.ok) {
      els.noSolution.classList.remove('show');
      els.noSolutionReason.textContent = '';
    } else {
      els.noSolutionReason.textContent = ledger.reason || '当前配置不存在合法摆法。';
      els.noSolution.classList.add('show');
    }
  }

  function renderProbability() {
    if (!ledger.ok) {
      els.probWrap.hidden = true;
      els.probCleared.hidden = false;
      els.probBody.innerHTML = '';
      els.probHead.innerHTML = '';
      return;
    }
    els.probWrap.hidden = false;
    els.probCleared.hidden = true;

    var head = ['<tr><th class="row-head" scope="col">藏点 ＼ 遗物<br><small>按编号数值升序</small></th>'];
    ledger.idOrder.forEach(function (j) {
      head.push('<th scope="col"><span class="mono">#' + esc(ledger.relicIds[j].toString()) + '</span></th>');
    });
    head.push('</tr>');
    els.probHead.innerHTML = head.join('');

    var rows = [];
    for (var i = 0; i < ledger.n; i++) {
      rows.push('<tr><th class="row-head" scope="row">' + esc(ledger.cacheNames[i]) + '</th>');
      ledger.idOrder.forEach(function (j) {
        var m = ledger.margins[i][j];
        var pp = pctParts(m);
        var cls = 'prob-frac' + (m.num === '0' ? ' is-zero' : (m.num === m.den ? ' is-one' : ''));
        var title = '藏点「' + ledger.cacheNames[i] + '」放遗物 #' + m.relicId +
          '：分子票数 ' + m.numerator + ' / 总权重 ' + ledger.total.toString() +
          '；约分概率 ' + m.text + '（' + pp.text + '）';
        rows.push(
          '<td class="prob-cell" data-cache-i="' + i + '" data-relic-j="' + j + '" data-relic-id="' + esc(m.relicId) +
          '" data-num="' + esc(m.num) + '" data-den="' + esc(m.den) + '" data-numerator="' + esc(m.numerator) + '" title="' + esc(title) + '">' +
          '<span class="' + cls + '" data-prob-frac>' + esc(m.text) + '</span>' +
          '<div class="prob-bar" aria-hidden="true"><i style="width:' + pp.width + '"></i></div>' +
          '<small class="prob-pct" style="color:var(--ink-faint);font-size:11.5px">' + pp.text + '</small>' +
          '</td>');
      });
      rows.push('</tr>');
    }
    els.probBody.innerHTML = rows.join('');
  }

  /* ---------------- 票号查验 ---------------- */

  function renderLookupIdle(message) {
    lastQuery = null;
    els.lookupResult.innerHTML = '<div class="lr-idle">' + esc(message || '输入十进制票号后点击「查验票号」，这里会显示命中摆法与区间。') + '</div>';
    els.ticketInput.classList.remove('invalid');
    els.lookupHint.textContent = ledger && ledger.ok
      ? '当前合法票号为整数 0 ≤ t < ' + ledger.total.toString() + '（共 ' + ledger.total.toString() + ' 个票位）。'
      : '当前配置无解，票号簿未生成。';
  }

  function runLookupFromInput() {
    var raw = els.ticketInput.value;
    if (raw.trim() === '') { renderLookupIdle(); return; }
    var res = ledger.lookup(raw);
    lastQuery = { input: raw, result: res };
    renderLookup(res);
  }

  function renderLookup(res) {
    if (res.found) {
      els.ticketInput.classList.remove('invalid');
      els.lookupHint.textContent = '命中区间 ' + res.intervalText + '；合法票号 0 ≤ t < ' + ledger.total.toString() + '。';
      var lis = res.assignments.map(function (a) {
        return '<li><span class="lr-cache">' + esc(a.cacheName) + '</span><span class="lr-arrow">→</span>' +
          '<span class="lr-relic mono">#' + esc(a.relicId) + '</span>' +
          '<span class="lr-factor">权重 ' + esc(a.weight) + '</span></li>';
      }).join('');
      els.lookupResult.innerHTML =
        '<div class="lr-card" data-lookup-card>' +
        '<div class="lr-card-head">' +
        '<span class="lr-ticket">票号 ' + esc(res.ticket) + '</span>' +
        '<span class="lr-ordinal">命中第 ' + (BigInt(res.ordinal) + 1n).toString() + ' 个有效摆法（0 起序号 ' + esc(res.ordinal) + '）</span>' +
        '</div>' +
        '<div class="lr-interval" data-lr-interval>' + esc(res.intervalText) + '</div>' +
        '<p class="lr-meta">区间长度 = 摆法权重 W = <b class="mono">' + esc(res.weight) + '</b>；对应整数票号 ' + esc(res.integerTickets) + '；件内偏移 ' + esc(res.offset) + '。</p>' +
        '<ol class="lr-placement" data-lr-placement>' + lis + '</ol>' +
        '<p class="lr-offset">按藏点输入顺序的遗物编号序列：' +
        res.assignments.map(function (a) { return '#' + esc(a.relicId); }).join(' → ') + '</p>' +
        '</div>';
    } else if (res.state === 'no-solution') {
      els.ticketInput.classList.remove('invalid');
      els.lookupHint.textContent = '当前配置无解，票号结果已清空。';
      els.lookupResult.innerHTML = '<div class="lr-idle" data-lookup-cleared>🚫 ' + esc(res.message) + '</div>';
    } else {
      if (res.state === 'out-of-range' || res.state === 'invalid') els.ticketInput.classList.add('invalid');
      els.lookupHint.textContent = res.state === 'out-of-range'
        ? '越界票号不返回摆法；请输入 ' + res.closedRange + ' 内的十进制整数。'
        : '请输入非负十进制整数票号。';
      els.lookupResult.innerHTML = '<div class="lr-error" data-lookup-error><b>未返回摆法</b>' + esc(res.message) + '</div>';
    }
  }

  /* ---------------- 见证文本 / 导出 ---------------- */

  function buildWitness() {
    var L = [];
    L.push('【遗物藏点核算台 · 精确账本见证】');
    L.push('生成时间: ' + new Date().toISOString());
    L.push('数据来源: ' + state.source);
    L.push('规模: ' + state.caches.length + ' 个藏点 / ' + state.caches.length + ' 件遗物（上限 16）');
    L.push('藏点输入顺序: ' + state.caches.join('、'));
    L.push('遗物数组列序: [' + state.relicIds.map(function (x) { return '#' + x.toString(); }).join(', ') + ']');
    L.push('票号排序键（按藏点位逐位比较遗物编号数值升序）: [' +
      ledger.idOrder.map(function (j) { return '#' + ledger.relicIds[j].toString(); }).join(', ') + ']');
    var lockDesc = state.lockByCache.map(function (j, i) {
      return j === -1 ? null : state.caches[i] + ' → #' + state.relicIds[j].toString();
    }).filter(Boolean);
    L.push('锁定: ' + (lockDesc.length ? lockDesc.join('；') : '无'));
    L.push('票号约定: 有效摆法按上述字典序依次分配连续票号，第 k 个摆法占半开区间 [start, start+W)，W=摆法权重，票号从 0 起。');
    if (!ledger.ok) {
      L.push('');
      L.push('核算结果: 当前配置无解（总权重 T = 0）。');
      L.push('无解原因: ' + ledger.reason);
      L.push('概率表与票号结果: 已清空。');
      if (lastQuery) {
        L.push('最近票号输入: ' + lastQuery.input + ' → 未返回摆法（' + (lastQuery.result.message || '无解') + '）');
      }
      return L.join('\n');
    }
    L.push('有效摆法件数: ' + ledger.placementCount.toString());
    L.push('总权重 T: ' + ledger.total.toString());
    L.push('');
    L.push('每点各遗物概率（分子 = 该配对所有摆法权重之和；分数已约分）:');
    for (var i = 0; i < ledger.n; i++) {
      L.push('  藏点「' + state.caches[i] + '」:');
      ledger.idOrder.forEach(function (j) {
        var m = ledger.margins[i][j];
        L.push('    #' + m.relicId + ' : 分子 ' + m.numerator + ' / T ' + ledger.total.toString() +
          '  →  ' + m.text + '（' + pctParts(m).text + '）');
      });
    }
    L.push('');
    if (lastQuery && lastQuery.result && lastQuery.result.found) {
      var r = lastQuery.result;
      L.push('票号查验: 输入 ' + r.ticket);
      L.push('  命中: 第 ' + (BigInt(r.ordinal) + 1n).toString() + ' 个有效摆法（0 起序号 ' + r.ordinal + '）');
      L.push('  半开区间: ' + r.intervalText + '（整数票号 ' + r.integerTickets + '）');
      L.push('  摆法权重 W（区间长度）: ' + r.weight + '；件内偏移: ' + r.offset);
      L.push('  摆法构成（按藏点输入顺序）:');
      r.assignments.forEach(function (a) {
        L.push('    ' + a.cacheName + ' → #' + a.relicId + '（该点权重 ' + a.weight + '）');
      });
    } else if (lastQuery && lastQuery.result) {
      L.push('票号查验: 输入 ' + lastQuery.input + ' → ' + (lastQuery.result.message || '未命中'));
    } else {
      L.push('票号查验: 尚未输入票号。');
    }
    return L.join('\n');
  }

  function renderWitness() {
    els.witnessText.value = buildWitness();
  }

  function snapshot() {
    if (!ledger) return null;
    var probRows = [];
    for (var i = 0; i < ledger.n; i++) {
      var cells = [];
      ledger.idOrder.forEach(function (j) {
        var m = ledger.margins[i][j];
        cells.push({
          cacheIndex: i, cacheName: ledger.cacheNames[i],
          relicColumnIndex: j, relicId: m.relicId,
          numerator: m.numerator, reducedNum: m.num, reducedDen: m.den, text: m.text
        });
      });
      probRows.push({ cacheIndex: i, cacheName: ledger.cacheNames[i], cells: cells });
    }
    return {
      app: 'relic-cache-odds',
      source: state.source,
      generatedAt: new Date().toISOString(),
      ok: ledger.ok,
      reason: ledger.reason || null,
      n: ledger.n,
      caches: state.caches.slice(),
      relics: state.relicIds.map(function (x) { return x.toString(); }),
      relicOrderById: ledger.idOrder.map(function (j) { return ledger.relicIds[j].toString(); }),
      locks: state.lockByCache.map(function (j, i) {
        return j === -1 ? null : { cacheIndex: i, cache: state.caches[i], relicColumnIndex: j, relicId: state.relicIds[j].toString() };
      }).filter(Boolean),
      totalWeight: ledger.total.toString(),
      placementCount: ledger.placementCount.toString(),
      probabilities: probRows,
      ticketQuery: lastQuery ? lastQuery.result : null,
      witness: els.witnessText.value
    };
  }

  function exportWitnessJson() {
    renderWitness();
    download('relic-cache-witness.json', JSON.stringify(snapshot(), null, 2), 'application/json;charset=utf-8');
  }

  function exportConfigText() {
    return Engine.serializeProblem(currentProblem(), state.source);
  }

  /* ---------------- 文件导入 / 拖放 / 主题 ---------------- */

  function importFile(file) {
    if (!file) return;
    file.text().then(function (text) {
      var raw;
      try { raw = JSON.parse(text); }
      catch (e) { showAlert('文件「' + file.name + '」不是合法 JSON：' + e.message); return; }
      loadRaw(raw, '文件 ' + file.name);
    }).catch(function (e) { showAlert('读取文件失败：' + e.message); });
  }

  function initTheme() {
    var root = document.documentElement;
    var saved = null;
    try { saved = localStorage.getItem('relic-cache-theme'); } catch (e) {}
    if (saved === 'light' || saved === 'dark') root.setAttribute('data-theme', saved);
    function darkNow() {
      return root.getAttribute('data-theme') === 'dark' ||
        (!root.getAttribute('data-theme') && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    }
    function paint() { els.themeToggle.textContent = darkNow() ? '☀️ 浅色' : '🌙 暗色'; }
    els.themeToggle.addEventListener('click', function () {
      root.setAttribute('data-theme', darkNow() ? 'light' : 'dark');
      try { localStorage.setItem('relic-cache-theme', root.getAttribute('data-theme')); } catch (e) {}
      paint();
    });
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', paint);
      else if (mq.addListener) mq.addListener(paint);
    }
    paint();
  }

  function bindEvents() {
    els.importBtn.addEventListener('click', function () { els.fileInput.click(); });
    els.fileInput.addEventListener('change', function () {
      if (els.fileInput.files && els.fileInput.files[0]) importFile(els.fileInput.files[0]);
      els.fileInput.value = '';
    });
    els.loadSampleBtn.addEventListener('click', function () {
      var raw = JSON.parse($('embeddedSample').textContent);
      loadRaw(raw, '内置样例 samples/relic-cache-odds.json');
    });
    els.alertClose.addEventListener('click', hideAlert);

    els.weightBody.addEventListener('input', function (e) {
      if (e.target.closest('input.weight-input')) onWeightsEdited();
    });
    els.weightBody.addEventListener('click', function (e) {
      var cellBtn = e.target.closest('button[data-lock-cell]');
      if (cellBtn) { toggleCellLock(Number(cellBtn.getAttribute('data-i')), Number(cellBtn.getAttribute('data-j'))); return; }
      var unlockBtn = e.target.closest('button[data-unlock-row]');
      if (unlockBtn && !unlockBtn.disabled) setRowLock(Number(unlockBtn.getAttribute('data-i')), -1);
    });
    els.weightBody.addEventListener('change', function (e) {
      var sel = e.target.closest('select.lock-select');
      if (!sel) return;
      var i = Number(sel.getAttribute('data-i'));
      var v = sel.value;
      if (v === '') { setRowLock(i, -1); return; }
      var j = -1;
      for (var k = 0; k < state.relicIds.length; k++) {
        if (state.relicIds[k].toString() === v) { j = k; break; }
      }
      if (j >= 0) setRowLock(i, j);
    });

    els.lookupForm.addEventListener('submit', function (e) {
      e.preventDefault();
      runLookupFromInput();
      renderWitness();
    });

    els.copyWitnessBtn.addEventListener('click', function () {
      renderWitness();
      copyText(els.witnessText.value).then(function (ok) {
        els.copyWitnessBtn.textContent = ok ? '✓ 已复制' : '复制失败，请手动选择';
        setTimeout(function () { els.copyWitnessBtn.textContent = '📋 复制见证文本'; }, 1600);
      });
    });
    els.exportWitnessBtn.addEventListener('click', exportWitnessJson);
    els.exportConfigBtn.addEventListener('click', function () {
      download('relic-cache-config.json', exportConfigText(), 'application/json;charset=utf-8');
    });
    els.copyConfigBtn.addEventListener('click', function () {
      copyText(exportConfigText()).then(function (ok) {
        els.copyConfigBtn.textContent = ok ? '✓ 已复制' : '复制失败';
        setTimeout(function () { els.copyConfigBtn.textContent = '📋 复制当前配置 JSON'; }, 1600);
      });
    });

    // 拖放导入
    var depth = 0;
    window.addEventListener('dragenter', function (e) {
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) {
        e.preventDefault(); depth++; document.body.classList.add('dragging');
      }
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function () {
      depth = Math.max(0, depth - 1);
      if (depth === 0) document.body.classList.remove('dragging');
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault(); depth = 0; document.body.classList.remove('dragging');
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) importFile(f);
    });
  }

  /* ---------------- 自动化钩子（供校验脚本 / 调试使用） ---------------- */

  function apiSetWeight(i, j, value) {
    var inp = els.weightBody.querySelector('input.weight-input[data-i="' + i + '"][data-j="' + j + '"]');
    if (!inp) throw new Error('找不到权重输入框 i=' + i + ' j=' + j);
    inp.value = String(value);
    if (!syncWeightsFromDom()) throw new Error('权重非法：' + value);
    markEdited();
    recompute();
    return snapshot();
  }

  function apiSetLock(i, relicId) {
    var j = -1;
    if (relicId !== null && relicId !== undefined && relicId !== '') {
      var key = Engine.bigIntId(relicId).toString();
      for (var k = 0; k < state.relicIds.length; k++) {
        if (state.relicIds[k].toString() === key) { j = k; break; }
      }
      if (j < 0) throw new Error('未知遗物编号：' + relicId);
    }
    setRowLock(i, j);
    return snapshot();
  }

  window.RelicCacheOdds = {
    engine: Engine,
    getState: function () {
      return {
        source: state.source,
        caches: state.caches.slice(),
        relics: state.relicIds.map(function (x) { return x.toString(); }),
        weights: state.weights.map(function (row) { return row.map(function (x) { return x.toString(); }); }),
        lockByCache: state.lockByCache.slice()
      };
    },
    getSnapshot: snapshot,
    loadObject: function (obj, label) { return loadRaw(obj, label || '自动化导入对象'); },
    loadSample: function () {
      return loadRaw(JSON.parse($('embeddedSample').textContent), '内置样例 samples/relic-cache-odds.json');
    },
    setWeight: apiSetWeight,
    setLock: apiSetLock,
    lookupTicket: function (t) {
      els.ticketInput.value = String(t);
      runLookupFromInput();
      renderWitness();
      return lastQuery ? lastQuery.result : null;
    },
    copyWitness: function () { renderWitness(); return els.witnessText.value; }
  };

  /* ---------------- 启动 ---------------- */

  initTheme();
  bindEvents();
  els.ticketInput.value = '0';
  var sampleRaw = null;
  try { sampleRaw = JSON.parse($('embeddedSample').textContent); }
  catch (e) { showAlert('内置样例解析失败：' + e.message); }
  if (sampleRaw) loadRaw(sampleRaw, '内置样例 samples/relic-cache-odds.json');
})();
