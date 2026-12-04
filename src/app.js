/*!
 * src/app.js — 压缩词典选型规划台 UI 逻辑（原生 JS，无依赖）。
 * 求解全部委托给 window.ArchivePlanner（src/planner.js）。
 */
(function () {
  'use strict';

  var P = window.ArchivePlanner;
  var $ = function (id) { return document.getElementById(id); };

  var state = {
    raw: null,
    problem: null,          // normalizeProblem 后的规范化数据
    sourceMeta: null,       // { name, kind }
    modes: {},              // dictKey -> 'on' | 'locked' | 'disabled'
    coverage: new Map(),    // dictKey -> 被多少页的 sizes 覆盖
    result: null,           // solve() 返回
    query: '',              // 表格 id 子串过滤
    tablePage: 1
  };

  var toastTimer = null;

  /* ---------------- 工具 ---------------- */

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmt(n) { return P.formatInt(n); }
  function fmtBytes(n) { return P.formatBytes(n); }

  function toast(message, kind) {
    var el = $('toast');
    el.textContent = message;
    el.className = 'toast' + (kind ? ' toast-' + kind : '');
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3600);
  }

  function download(filename, content, mime) {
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

  function stamp() {
    var d = new Date();
    function pad(x) { return String(x).padStart(2, '0'); }
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }

  /* ---------------- 主题 ---------------- */

  function effectiveDark() {
    var t = document.documentElement.dataset.theme;
    if (t === 'dark') return true;
    if (t === 'light') return false;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function updateThemeIcon() {
    var btn = $('theme-toggle');
    btn.querySelector('.theme-icon').textContent = effectiveDark() ? '☀️' : '🌙';
    btn.setAttribute('aria-label', effectiveDark() ? '切换到浅色主题' : '切换到深色主题');
    btn.title = effectiveDark() ? '切换到浅色主题' : '切换到深色主题';
  }
  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem('adp-theme'); } catch (e) { saved = null; }
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
    updateThemeIcon();
    $('theme-toggle').addEventListener('click', function () {
      var next = effectiveDark() ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('adp-theme', next); } catch (e) { /* 隐私模式忽略 */ }
      updateThemeIcon();
    });
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
        if (!document.documentElement.dataset.theme) updateThemeIcon();
      });
    }
  }

  /* ---------------- 数据载入 ---------------- */

  function showLoadError(errors) {
    var panel = $('load-error-panel');
    $('load-error-list').innerHTML = (errors || ['未知数据错误']).map(function (e) {
      return '<li>' + esc(e) + '</li>';
    }).join('');
    panel.hidden = false;
    var badge = $('source-badge');
    badge.className = 'badge badge-source badge-error';
    $('source-badge-text').textContent = '数据有误，未能载入';
    badge.title = '数据校验失败';
  }
  function hideLoadError() { $('load-error-panel').hidden = true; }

  function updateSourceBadge() {
    var b = $('source-badge');
    var meta = state.sourceMeta;
    $('source-badge-text').textContent = meta.name + ' · ' + state.problem.dictionaries.length + ' 词典 / ' +
      state.problem.pages.length + ' 页';
    b.title = meta.name;
    b.className = 'badge badge-source ' + (meta.kind === 'stress' ? 'badge-warn' : 'badge-ok');
  }

  function applyData(raw, meta) {
    var norm = P.normalizeProblem(raw);
    if (!norm.ok) {
      showLoadError(norm.errors);
      toast('数据校验失败：' + norm.errors[0], 'error');
      return false;
    }
    state.raw = raw;
    state.problem = norm.problem;
    state.sourceMeta = meta || { name: '已载入数据', kind: 'custom' };
    state.modes = {};
    state.coverage = new Map();
    norm.problem.dictionaries.forEach(function (d) { state.modes[d.key] = 'on'; });
    norm.problem.pages.forEach(function (p) {
      p.sizes.forEach(function (_v, key) {
        state.coverage.set(key, (state.coverage.get(key) || 0) + 1);
      });
    });
    state.query = '';
    state.tablePage = 1;
    $('page-query').value = '';
    $('cap-input').value = String(norm.problem.limit);
    $('cap-default').textContent = (raw.limit === undefined || raw.limit === null)
      ? String(norm.problem.dictionaries.length) : String(raw.limit);
    hideLoadError();
    updateSourceBadge();
    renderDictControls();
    recompute();
    return true;
  }

  async function loadSample() {
    try {
      var res = await fetch('samples/archive-dictionaries.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var raw = await res.json();
      applyData(raw, { name: 'samples/archive-dictionaries.json', kind: 'sample' });
    } catch (err) {
      // file:// 或静态路径不可达时，使用与 samples 同份的内置副本（src/sample-data.js）
      if (window.ARCHIVE_SAMPLE) {
        applyData(window.ARCHIVE_SAMPLE, { name: 'samples/archive-dictionaries.json（内置同份副本）', kind: 'fallback' });
        toast('未通过 fetch 读到 samples（file:// 打开或服务未启动），已使用内置同份样例；用本地服务器打开可读取真实文件。', 'info');
      } else {
        showLoadError(['无法读取 samples/archive-dictionaries.json：' + err.message + '，且内置样例缺失。']);
      }
    }
  }

  function readJsonFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var raw;
      try { raw = JSON.parse(String(reader.result)); }
      catch (e) { showLoadError(['文件不是合法 JSON：' + e.message]); toast('JSON 解析失败', 'error'); return; }
      var ok = applyData(raw, { name: '导入：' + file.name, kind: 'import' });
      if (ok) toast('已载入 ' + file.name, 'success');
    };
    reader.onerror = function () { toast('读取文件失败', 'error'); };
    reader.readAsText(file);
  }

  /* ---------------- 词典条件控件 ---------------- */

  function renderDictControls() {
    var list = $('dict-list');
    list.innerHTML = '';
    state.problem.dictionaries.forEach(function (d) {
      var row = document.createElement('div');
      row.className = 'dict-row';
      row.dataset.key = d.key;
      row.setAttribute('role', 'listitem');
      row.innerHTML =
        '<div class="dict-row-top">' +
          '<span class="dict-id-badge" title="词典编号">#' + esc(d.id) + '</span>' +
          '<div class="dict-meta"><div class="dict-meta-line">' +
            '<span>词典头 <b>' + fmt(d.header) + '</b> B</span>' +
            '<span>压测覆盖 <b>' + (state.coverage.get(d.key) || 0) + '</b> 页</span>' +
            '<span class="dict-state-tag" data-role-tag></span>' +
          '</div></div>' +
        '</div>' +
        '<div class="seg" role="group" aria-label="词典 #' + esc(d.id) + ' 的状态">' +
          ['on', 'locked', 'disabled'].map(function (m) {
            var label = m === 'on' ? '可用' : (m === 'locked' ? '锁定' : '禁用');
            return '<button type="button" class="seg-btn" data-mode="' + m + '" aria-pressed="false">' + label + '</button>';
          }).join('') +
        '</div>';
      row.querySelectorAll('.seg-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var key = row.dataset.key;
          var mode = btn.dataset.mode;
          // 再次点击当前非「可用」态 => 回到可用
          state.modes[key] = (state.modes[key] === mode && mode !== 'on') ? 'on' : mode;
          refreshDictStates();
          recompute();
        });
      });
      list.appendChild(row);
    });
    refreshDictStates();
  }

  function refreshDictStates() {
    Array.prototype.forEach.call($('dict-list').children, function (row) {
      var key = row.dataset.key;
      var mode = state.modes[key] || 'on';
      row.classList.toggle('is-locked', mode === 'locked');
      row.classList.toggle('is-disabled', mode === 'disabled');
      row.querySelectorAll('.seg-btn').forEach(function (btn) {
        btn.setAttribute('aria-pressed', btn.dataset.mode === mode ? 'true' : 'false');
      });
      var tag = row.querySelector('[data-role-tag]');
      if (tag) {
        tag.className = 'dict-state-tag state-tag-' + mode;
        tag.textContent = mode === 'locked' ? '锁定 · 必选' : (mode === 'disabled' ? '禁用 · 排除' : '可用');
      }
    });
  }

  function currentCap() {
    var v = parseInt($('cap-input').value, 10);
    if (!Number.isFinite(v)) return state.problem ? state.problem.limit : 0;
    return Math.max(0, Math.min(P.HARD_MAX_DICTS, v));
  }

  function currentOpts() {
    var locked = [], disabled = [];
    Object.keys(state.modes).forEach(function (k) {
      if (state.modes[k] === 'locked') locked.push(k);
      else if (state.modes[k] === 'disabled') disabled.push(k);
    });
    return { cap: currentCap(), locked: locked, disabled: disabled };
  }

  /* ---------------- 求解与结果渲染 ---------------- */

  function recompute() {
    if (!state.problem) return;
    var t0 = performance.now();
    var res;
    try {
      res = P.solve(state.problem, currentOpts());
    } catch (err) {
      showLoadError(['求解器异常：' + (err && err.message ? err.message : err)]);
      return;
    }
    var tSolve = performance.now();
    state.result = res;
    state.tablePage = 1;
    populateAttributionFilter();

    if (res.ok) {
      $('infeasible-panel').hidden = true;
      $('summary-panel').hidden = false;
      $('btn-export-json').disabled = false;
      $('btn-export-csv').disabled = false;
      renderSummary(res.plan);
      renderTable();
      renderQueryCard();
    } else {
      $('summary-panel').hidden = true;
      $('infeasible-panel').hidden = false;
      $('infeasible-reasons').innerHTML = res.reasons.map(function (r) {
        return '<li>' + esc(r) + '</li>';
      }).join('');
      $('infeasible-subsets').textContent = fmt(Math.pow(2, state.problem.dictionaries.length));
      $('btn-export-json').disabled = true;
      $('btn-export-csv').disabled = true;
      renderEmptyTable('当前锁定条件无解，没有可导出的方案明细。');
      renderQueryHint();
    }
    var tEnd = performance.now();
    renderSolveMeta(t0, tSolve, tEnd, res);
  }

  function renderSolveMeta(t0, tSolve, tEnd, res) {
    var el = $('solve-meta');
    var solveMs = tSolve - t0;
    var uiMs = tEnd - tSolve;
    var totalMs = tEnd - t0;
    var cls = 'solve-meta ' + (res.ok ? (totalMs < P.BUDGET_MS ? 'is-fast' : 'is-slow') : 'is-error');
    if (res.ok) {
      el.className = cls;
      el.textContent = '重算端到端 ' + totalMs.toFixed(1) + ' ms（求解 ' + solveMs.toFixed(1) +
        ' ms · 渲染 ' + uiMs.toFixed(1) + ' ms）｜8 秒预算 ' + P.BUDGET_MS +
        ' ms：' + (totalMs < P.BUDGET_MS ? '达标 ✓' : '超限 ✗') +
        '｜枚举 ' + fmt(res.plan.engine.subsetCount) + ' 子集';
    } else {
      el.className = 'solve-meta is-error';
      el.textContent = '条件校验未通过：枚举前判定无解（' + solveMs.toFixed(1) + ' ms）。';
    }
  }

  function renderSummary(plan) {
    var t = plan.totals;
    $('stat-total').textContent = fmt(t.totalBytes);
    $('stat-total-human').textContent = '≈ ' + fmtBytes(t.totalBytes);
    $('stat-pages').textContent = fmt(t.pageBytes) + ' B';
    $('stat-headers').textContent = fmt(t.dictionaryHeaderBytes) + ' B';
    $('stat-raw').textContent = fmt(t.rawBytesSum) + ' B';
    $('stat-saved').textContent = fmt(t.savingsVsAllRaw) + ' B';
    var pct = t.rawBytesSum > 0 ? (t.savingsVsAllRaw / t.rawBytesSum * 100) : 0;
    $('stat-saved-pct').textContent = '较全原始压缩 ' + pct.toFixed(2) + '%';
    $('stat-count').textContent = plan.selectedDictionaryCount + ' / ' +
      state.problem.dictionaries.length + ' 本';
    var sub = '实被页使用 ' + plan.usedDictionaryCount + ' 本';
    if (plan.lockedUnusedDictionaryIds.length) {
      sub += '；锁定但零页使用：#' + plan.lockedUnusedDictionaryIds.map(esc).join('、#');
    }
    $('stat-count-sub').textContent = sub;

    var box = $('selected-dicts');
    box.innerHTML = plan.selectedDictionaries.map(function (d) {
      var role = d.locked
        ? '<span class="sd-role role-locked">锁定入选</span>'
        : '<span class="sd-role role-auto">优化入选</span>';
      var usage = d.usedPages > 0
        ? '<span class="sd-usage">被 ' + fmt(d.usedPages) + ' 页使用</span>'
        : '<span class="sd-usage sd-unused">0 页使用 · 头仍计</span>';
      return '<div class="sd-row' + (d.locked ? ' sd-locked' : '') + '">' +
        '<span class="sd-id">#' + esc(d.id) + '</span>' +
        '<span class="sd-detail"><span>词典头 <b>' + fmt(d.header) + '</b> B</span></span>' +
        usage + role + '</div>';
    }).join('') || '<p class="hint">未入选任何词典：全部页面存原字节。</p>';

    $('engine-meta').textContent =
      '数据规模 ' + plan.engine.dictCount + ' 词典 / ' + plan.engine.pageCount + ' 页；' +
      '枚举子集 ' + fmt(plan.engine.subsetCount) + '（可行 ' + fmt(plan.engine.feasibleSubsetCount) +
      '）；求解器计时 ' + plan.engine.elapsedMs + ' ms。';
  }

  function populateAttributionFilter() {
    var sel = $('filter-attribution');
    var current = sel.value;
    var html = '<option value="all">全部归属</option><option value="raw">仅原字节</option>';
    if (state.result && state.result.ok) {
      html += state.result.plan.selectedDictionaries.map(function (d) {
        return '<option value="dict:' + esc(d.key) + '">词典 #' + esc(d.id) + '</option>';
      }).join('');
    }
    sel.innerHTML = html;
    var keep = false;
    Array.prototype.forEach.call(sel.options, function (o) { if (o.value === current) keep = true; });
    sel.value = keep ? current : 'all';
  }

  /* ---------------- 明细表 + 分页 + 筛选 ---------------- */

  function filteredRows() {
    if (!state.result || !state.result.ok) return [];
    var q = state.query.trim();
    var attr = $('filter-attribution').value;
    return state.result.plan.pages.filter(function (rec) {
      if (q && String(rec.id).indexOf(q) === -1) return false;
      if (attr === 'raw' && rec.store !== 'raw') return false;
      if (attr.indexOf('dict:') === 0) {
        var key = attr.slice(5);
        if (rec.store !== 'dictionary' || String(rec.dictionaryId) !== key) return false;
      }
      return true;
    });
  }

  function renderTable() {
    var tbody = $('page-tbody');
    var empty = $('table-empty');
    if (!state.result || !state.result.ok) { renderEmptyTable('当前没有可显示的方案明细。'); return; }

    var rows = filteredRows();
    var pageSize = parseInt($('page-size').value, 10) || 100;
    var pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
    if (state.tablePage > pageCount) state.tablePage = pageCount;
    if (state.tablePage < 1) state.tablePage = 1;
    var start = (state.tablePage - 1) * pageSize;
    var slice = rows.slice(start, start + pageSize);

    if (!rows.length) {
      tbody.innerHTML = '';
      empty.hidden = false;
      empty.textContent = '没有符合筛选条件的页面。';
    } else {
      empty.hidden = true;
      tbody.innerHTML = slice.map(function (rec) {
        var pill = rec.store === 'raw'
          ? '<span class="cell-pill cell-raw">原字节</span>'
          : '<span class="cell-pill cell-dict">压缩词典</span>';
        var dictCell = rec.store === 'dictionary'
          ? '<span class="cell-dict-id">#' + esc(rec.dictionaryId) + '</span>'
          : '<span class="hint">—</span>';
        var savedCls = rec.savedBytes > 0 ? 'cell-saved' : 'cell-saved zero';
        return '<tr>' +
          '<td class="col-id">' + esc(rec.id) + '</td>' +
          '<td class="num">' + fmt(rec.raw) + '</td>' +
          '<td>' + pill + '</td>' +
          '<td>' + dictCell + '</td>' +
          '<td class="num">' + fmt(rec.bytes) + '</td>' +
          '<td class="num ' + savedCls + '">' + fmt(rec.savedBytes) + '</td>' +
        '</tr>';
      }).join('');
    }

    $('page-info').textContent = '第 ' + state.tablePage + ' / ' + pageCount + ' 页 · 匹配 ' +
      fmt(rows.length) + ' / ' + fmt(state.result.plan.pages.length) + ' 页';
    $('page-prev').disabled = state.tablePage <= 1;
    $('page-next').disabled = state.tablePage >= pageCount;
  }

  function renderEmptyTable(msg) {
    $('page-tbody').innerHTML = '';
    var empty = $('table-empty');
    empty.hidden = false;
    empty.textContent = msg || '暂无数据。';
    $('page-info').textContent = '—';
    $('page-prev').disabled = true;
    $('page-next').disabled = true;
  }

  /* ---------------- 页归属精确查询 ---------------- */

  function renderQueryHint() {
    $('page-query-result').innerHTML =
      '<p class="hint">输入页编号后点「查询归属」，可看到该页在当前方案下存原字节还是使用某本词典，以及全部候选压测值与平局判定。</p>';
  }

  function renderQueryCard() {
    var box = $('page-query-result');
    var q = $('page-query').value.trim();
    if (!q) { renderQueryHint(); return; }
    if (!state.result || !state.result.ok) {
      box.innerHTML = '<div class="query-miss">当前无解，无法查询页归属。</div>';
      return;
    }
    var rec = state.result.plan.pages.find(function (p) { return String(p.id) === q; });
    if (!rec) {
      var sugg = state.result.plan.pages.filter(function (p) { return String(p.id).indexOf(q) !== -1; }).slice(0, 8);
      var html = '<div class="query-miss">未找到编号精确为 <strong>#' + esc(q) + '</strong> 的页面。';
      if (sugg.length) {
        html += '<div style="margin-top:10px">相近编号：' + sugg.map(function (s) {
          return '<button type="button" class="btn btn-sm btn-ghost" data-query-fill="' + esc(s.id) +
            '" style="margin:3px">#' + esc(s.id) + '</button>';
        }).join('') + '</div>';
      }
      html += '</div>';
      box.innerHTML = html;
      return;
    }

    var pageObj = state.problem.pages.find(function (p) { return p.key === String(rec.id); });
    var detail = P.assignPage(pageObj, state.result.selectedDicts);
    var tied = detail.candidates.filter(function (c) { return c.bytes === detail.cost; }).length;

    var headPill = detail.mode === 'raw'
      ? '<span class="attribution-pill attr-raw">存原字节</span>'
      : '<span class="attribution-pill attr-dict">使用词典 #' + esc(detail.dictId) + '</span>';

    var rowsHtml = detail.candidates.map(function (c) {
      var name = c.store === 'raw' ? '原字节（raw）' : '词典 #' + esc(c.dictionaryId);
      var flag = '';
      if (c.chosen) flag = '<span class="tie-flag">✓ 采用</span>';
      else if (c.tieWithWinner) flag = '<span class="tie-flag" style="color:var(--fg-faint)">同码量未取</span>';
      return '<tr class="' + (c.chosen ? 'chosen' : '') + '">' +
        '<td>' + name + flag + '</td>' +
        '<td class="num">' + fmt(c.bytes) + ' B</td>' +
      '</tr>';
    }).join('');

    var tieNote = '';
    if (tied > 1) {
      tieNote = '<p class="hint" style="margin-top:10px">存在 ' + tied + ' 个同码量候选；按规则「页内同码量先存原字节，再取小编号词典」判定，最终归属如上。</p>';
    }
    var saveNote = detail.saved > 0
      ? '相比原字节 ' + fmt(detail.raw) + ' B 节省 <strong style="color:var(--green)">' + fmt(detail.saved) + ' B</strong>。'
      : '采用字节与原字节相同（' + fmt(detail.raw) + ' B），按平局规则取原字节。';

    box.innerHTML =
      '<div class="query-card">' +
        '<div class="query-card-head">' +
          '<span class="query-page-id">页 #' + esc(rec.id) + '</span>' +
          headPill +
          '<span class="query-cost">' + fmt(detail.cost) + ' B</span>' +
        '</div>' +
        '<table class="query-candidates"><thead><tr><th>候选方案（当前已选且测过）</th><th class="num">字节数</th></tr></thead>' +
        '<tbody>' + rowsHtml + '</tbody></table>' +
        '<div style="padding:10px 16px 14px;font-size:.84rem;color:var(--fg-dim)">' + saveNote + tieNote + '</div>' +
      '</div>';
  }

  /* ---------------- 导出 ---------------- */

  function exportJson() {
    if (!state.result || !state.result.ok) { toast('当前没有可行方案可导出', 'error'); return; }
    var plan = state.result.plan;
    var payload = {
      source: state.sourceMeta || null,
      exportedAt: new Date().toISOString(),
      plan: plan
    };
    download('archive-dictionary-plan-' + stamp() + '.json', JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8');
    toast('已导出整套方案 JSON：' + plan.pages.length + ' 页归属、' + plan.selectedDictionaryCount + ' 本词典', 'success');
  }

  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function exportCsv() {
    if (!state.result || !state.result.ok) { toast('当前没有可行方案可导出', 'error'); return; }
    var plan = state.result.plan;
    var lines = ['pageId,rawBytes,store,dictionaryId,adoptedBytes,savedBytes'];
    plan.pages.forEach(function (p) {
      lines.push([p.id, p.raw, p.store, p.dictionaryId == null ? '' : p.dictionaryId, p.bytes, p.savedBytes]
        .map(csvCell).join(','));
    });
    var csvBody = String.fromCharCode(0xFEFF) + lines.join('\r\n');
    download('archive-dictionary-pages-' + stamp() + '.csv', csvBody,
      'text/csv;charset=utf-8');
    toast('已导出页归属 CSV：' + plan.pages.length + ' 行', 'success');
  }

  /* ---------------- 拖放 ---------------- */

  function initDragDrop() {
    var depth = 0;
    var overlay = $('drop-overlay');
    window.addEventListener('dragenter', function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') === -1) return;
      e.preventDefault();
      depth++;
      overlay.hidden = false;
    });
    window.addEventListener('dragover', function (e) {
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') !== -1) e.preventDefault();
    });
    window.addEventListener('dragleave', function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') === -1) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) overlay.hidden = true;
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
      depth = 0;
      overlay.hidden = true;
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) readJsonFile(file);
    });
  }

  /* ---------------- 事件绑定与启动 ---------------- */

  function bindEvents() {
    $('btn-recompute').addEventListener('click', recompute);
    $('btn-sample').addEventListener('click', loadSample);
    $('btn-import').addEventListener('click', function () { $('file-input').click(); });
    $('file-input').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (file) readJsonFile(file);
      e.target.value = '';
    });
    $('btn-stress').addEventListener('click', function () {
      var t0 = performance.now();
      var data = P.generateStressDataset({ seed: 20261205 });
      var genMs = performance.now() - t0;
      var ok = applyData(data, {
        name: '满额压测数据 18 词典×50000 页（种子 20261205，生成 ' + genMs.toFixed(0) + 'ms）',
        kind: 'stress'
      });
      if (ok) toast('满额数据已重算：请查看求解计时与 8 秒预算对比', 'success');
    });
    $('btn-export-json').addEventListener('click', exportJson);
    $('btn-export-csv').addEventListener('click', exportCsv);

    var capInput = $('cap-input');
    var capDebounce = null;
    capInput.addEventListener('input', function () {
      if (capDebounce) clearTimeout(capDebounce);
      capDebounce = setTimeout(function () {
        var v = parseInt(capInput.value, 10);
        if (Number.isFinite(v)) recompute();
      }, 180);
    });
    capInput.addEventListener('change', function () {
      var v = parseInt(capInput.value, 10);
      if (Number.isFinite(v)) capInput.value = String(Math.max(0, Math.min(P.HARD_MAX_DICTS, v)));
      recompute();
    });

    var queryInput = $('page-query');
    queryInput.addEventListener('input', function () {
      state.query = queryInput.value;
      state.tablePage = 1;
      renderTable();
    });
    queryInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); renderQueryCard(); }
    });
    $('page-query-btn').addEventListener('click', renderQueryCard);
    $('page-query-clear').addEventListener('click', function () {
      queryInput.value = '';
      state.query = '';
      state.tablePage = 1;
      renderTable();
      renderQueryHint();
      queryInput.focus();
    });
    $('page-query-result').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-query-fill]') : null;
      if (btn) {
        queryInput.value = btn.getAttribute('data-query-fill');
        state.query = queryInput.value;
        state.tablePage = 1;
        renderTable();
        renderQueryCard();
      }
    });

    $('filter-attribution').addEventListener('change', function () { state.tablePage = 1; renderTable(); });
    $('page-size').addEventListener('change', function () { state.tablePage = 1; renderTable(); });
    $('page-prev').addEventListener('click', function () { state.tablePage--; renderTable(); });
    $('page-next').addEventListener('click', function () { state.tablePage++; renderTable(); });

    initDragDrop();
  }

  function init() {
    initTheme();
    bindEvents();
    loadSample();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // 供自动化测试/外部脚本检查状态与复算
  window.ADPApp = {
    getState: function () { return state; },
    recompute: recompute,
    loadSample: loadSample,
    applyData: applyData,
    runPageQuery: renderQueryCard
  };
})();
