/* 技能树退点核对 —— UI 逻辑。求解在 solver.js（Web Worker 或主线程回退）。 */
(function () {
  'use strict';

  var MAX_ITEMS = 60000;
  var PAGE_SIZE = 200;
  var MARK_NAMES = ['必留', '必退', '可选'];
  var MARK_KEYS = ['must-keep', 'must-refund', 'optional'];

  // 与 samples/talent-refunds.json 一致的内置示例（file:// 下 fetch 失败时兜底）
  var EMBEDDED_SAMPLE = '{"guide":"id为唯一非负整数。费用为0至1000000000的整数。requires每项为被保留时也须保留的技能编号。lock取keep、refund或free。费用只按每项的最终选择计一次。","skills":[{"id":1,"keep":3,"refund":0,"requires":[],"lock":"free"},{"id":2,"keep":0,"refund":5,"requires":[1],"lock":"free"},{"id":3,"keep":1,"refund":1,"requires":[],"lock":"free"},{"id":4,"keep":0,"refund":4,"requires":[1],"lock":"refund"}]}';

  var skills = null;        // [{id, keep, refund, requires:[id...], lock}]
  var groupOf = [];         // 每项的依赖组号（0 起），-1 = 无组
  var groups = [];          // [{id, size}]
  var result = null;        // 最近一次求解结果
  var stale = false;        // 求解后锁定又被修改
  var solving = false;

  var state = { q: '', mark: 'all', lock: 'all', group: 'all', groupId: -1, page: 0 };

  function $(id) { return document.getElementById(id); }
  var els = {};
  ['fileInput', 'loadSample', 'dataInfo', 'errors', 'conflictPanel', 'summary',
   'stTotal', 'stKeepCost', 'stRefundCost', 'stPreview', 'stMarks', 'stTime',
   'staleBanner', 'search', 'markFilter', 'lockFilter', 'groupFilter',
   'solveBtn', 'exportBtn', 'resetLocks', 'groupBar', 'tbody', 'pager'
  ].forEach(function (id) { els[id] = $(id); });

  /* ---------------- 导入与校验 ---------------- */

  function validCost(x) {
    return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 1e9;
  }

  function validate(raw) {
    var errors = [];
    if (!raw || !Array.isArray(raw.skills)) {
      return { errors: ['文件格式错误：缺少 skills 数组。'] };
    }
    var arr = raw.skills;
    if (arr.length > MAX_ITEMS) {
      return { errors: ['技能数 ' + arr.length + ' 超过上限 ' + MAX_ITEMS + '。'] };
    }
    var seen = new Set();
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var s = arr[i] || {};
      var tag = '第 ' + (i + 1) + ' 项：';
      if (!Number.isInteger(s.id) || s.id < 0) { errors.push(tag + 'id 须为唯一非负整数。'); continue; }
      if (seen.has(s.id)) { errors.push(tag + 'id ' + s.id + ' 重复。'); continue; }
      seen.add(s.id);
      if (!validCost(s.keep) || !validCost(s.refund)) {
        errors.push(tag + 'keep/refund 费用须为 0 至 1000000000 的整数。'); continue;
      }
      var lock = s.lock == null ? 'free' : s.lock;
      if (lock !== 'keep' && lock !== 'refund' && lock !== 'free') {
        errors.push(tag + 'lock 须为 keep、refund 或 free。'); continue;
      }
      var req = s.requires == null ? [] : s.requires;
      if (!Array.isArray(req)) { errors.push(tag + 'requires 须为数组。'); continue; }
      var badReq = false;
      for (var k = 0; k < req.length; k++) {
        if (!Number.isInteger(req[k]) || req[k] < 0) { errors.push(tag + 'requires 含非法 id。'); badReq = true; break; }
      }
      if (badReq) continue;
      out.push({ id: s.id, keep: s.keep, refund: s.refund, requires: req.slice(), lock: lock });
    }
    if (!errors.length) {
      for (i = 0; i < out.length; i++) {
        var rq = out[i].requires;
        for (var k2 = 0; k2 < rq.length; k2++) {
          if (!seen.has(rq[k2])) {
            errors.push('id ' + out[i].id + ' 的 requires 引用了不存在的 id ' + rq[k2] + '。');
            break;
          }
        }
        if (errors.length >= 20) break;
      }
    }
    if (errors.length > 20) errors = errors.slice(0, 20).concat(['……共 ' + errors.length + ' 处错误']);
    return { errors: errors, skills: out };
  }

  function loadData(raw, sourceName) {
    var v = validate(raw);
    if (v.errors.length) {
      els.errors.textContent = '导入失败：\n' + v.errors.join('\n');
      els.errors.classList.remove('hidden');
      return;
    }
    els.errors.classList.add('hidden');
    skills = v.skills;
    var an = TalentSolver.analyze(skills);
    groupOf = Array.from(an.groupOf);
    groups = an.groups;
    result = null;
    stale = false;
    state.page = 0;
    state.groupId = -1;
    els.dataInfo.textContent = '已导入 ' + skills.length + ' 项（' + sourceName + '）· ' +
      groups.length + ' 个互相依赖组';
    els.solveBtn.disabled = false;
    els.resetLocks.disabled = false;
    hideConflict();
    renderAll();
  }

  els.fileInput.addEventListener('change', function () {
    var f = els.fileInput.files && els.fileInput.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      try { loadData(JSON.parse(reader.result), f.name); }
      catch (e) {
        els.errors.textContent = '导入失败：JSON 解析错误（' + e.message + '）';
        els.errors.classList.remove('hidden');
      }
    };
    reader.readAsText(f);
    els.fileInput.value = '';
  });

  els.loadSample.addEventListener('click', function () {
    function fallback() { loadData(JSON.parse(EMBEDDED_SAMPLE), '内置示例'); }
    if (typeof fetch !== 'function') { fallback(); return; }
    fetch('samples/talent-refunds.json')
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (j) { loadData(j, 'samples/talent-refunds.json'); })
      .catch(fallback);
  });

  /* ---------------- 求解 ---------------- */

  var worker = null;
  var workerBroken = false;

  function runSolver(payload) {
    return new Promise(function (resolve, reject) {
      if (workerBroken) {
        try { resolve(TalentSolver.solve(payload.skills)); }
        catch (e) { reject(e); }
        return;
      }
      try {
        if (!worker) {
          worker = new Worker('solver.js');
          worker.onerror = function () {
            workerBroken = true;
            try { worker.terminate(); } catch (e) { /* ignore */ }
            worker = null;
            try { resolve(TalentSolver.solve(payload.skills)); }
            catch (e2) { reject(e2); }
          };
        }
        worker.onmessage = function (ev) {
          if (ev.data && ev.data.success) resolve(ev.data.data);
          else reject(new Error(ev.data && ev.data.error || '求解失败'));
        };
        worker.postMessage({ skills: payload.skills });
      } catch (e) {
        workerBroken = true;
        try { resolve(TalentSolver.solve(payload.skills)); }
        catch (e2) { reject(e2); }
      }
    });
  }

  els.solveBtn.addEventListener('click', function () {
    if (!skills || solving) return;
    solving = true;
    els.solveBtn.disabled = true;
    els.solveBtn.textContent = '求解中…';
    var t0 = performance.now();
    runSolver({ skills: skills }).then(function (res) {
      var elapsed = Math.round(performance.now() - t0);
      solving = false;
      els.solveBtn.disabled = false;
      els.solveBtn.textContent = '求解最优方案';
      if (res.ok === false) {
        result = null;
        showConflict(res.conflict);
      } else {
        result = res;
        result._elapsed = elapsed;
        hideConflict();
      }
      stale = false;
      renderAll();
    }, function (err) {
      solving = false;
      els.solveBtn.disabled = false;
      els.solveBtn.textContent = '求解最优方案';
      els.errors.textContent = '求解出错：' + err.message;
      els.errors.classList.remove('hidden');
    });
  });

  function markStale() {
    if (result && !stale) stale = true;
    renderSummary();
  }

  /* ---------------- 冲突展示 ---------------- */

  function showConflict(conf) {
    var html = '<b>锁定冲突：</b>锁留项 #' + conf.keepId +
      ' 的保留闭包中包含锁退项 #' + conf.refundId + '，二者无法同时满足。';
    if (conf.sameGroup) html += '两项处于同一互相依赖组，必须同留同退。';
    html += '<div class="chain">依赖链：' + conf.chain.map(function (id, i) {
      var tag = '';
      if (i === 0) tag = '（锁留）';
      else if (i === conf.chain.length - 1) tag = '（锁退）';
      return '<a data-goto="' + id + '">#' + id + '</a>' + tag;
    }).join(' → ') + '</div>';
    els.conflictPanel.innerHTML = html;
    els.conflictPanel.classList.remove('hidden');
  }

  function hideConflict() {
    els.conflictPanel.classList.add('hidden');
    els.conflictPanel.innerHTML = '';
  }

  els.conflictPanel.addEventListener('click', function (e) {
    var t = e.target;
    if (t.dataset && t.dataset.goto) {
      els.search.value = t.dataset.goto;
      state.q = t.dataset.goto;
      state.page = 0;
      renderTable();
    }
  });

  /* ---------------- 渲染 ---------------- */

  function filteredIndices() {
    var out = [];
    var q = state.q.trim();
    var tokens = q ? q.split(/[\s,，]+/).filter(Boolean) : null;
    var idSet = null;
    if (tokens && tokens.every(function (t) { return /^\d+$/.test(t); })) {
      idSet = new Set(tokens.map(Number));
    }
    for (var i = 0; i < skills.length; i++) {
      var s = skills[i];
      if (idSet) { if (!idSet.has(s.id)) continue; }
      else if (tokens && tokens.length) {
        var str = String(s.id);
        if (!tokens.every(function (t) { return str.indexOf(t) !== -1; })) continue;
      }
      if (state.lock !== 'all' && s.lock !== state.lock) continue;
      if (state.mark !== 'all') {
        if (!result) continue;
        if (String(result.marks[i]) !== state.mark) continue;
      }
      if (state.groupId >= 0) { if (groupOf[i] !== state.groupId) continue; }
      else if (state.group === 'grouped') { if (groupOf[i] < 0) continue; }
      else if (state.group === 'single') { if (groupOf[i] >= 0) continue; }
      out.push(i);
    }
    return out;
  }

  function renderSummary() {
    if (!result) {
      els.summary.classList.add('hidden');
      els.staleBanner.classList.add('hidden');
      els.exportBtn.disabled = true;
      return;
    }
    els.summary.classList.remove('hidden');
    els.stTotal.textContent = String(result.totalCost);
    els.stKeepCost.textContent = String(result.keptCost);
    els.stRefundCost.textContent = String(result.refundCost);
    els.stPreview.textContent = '留 ' + result.keptCount + ' 项 · 退 ' + result.refundedCount + ' 项';
    var cnt = [0, 0, 0];
    for (var i = 0; i < result.marks.length; i++) cnt[result.marks[i]]++;
    els.stMarks.textContent = '必留 ' + cnt[0] + ' · 必退 ' + cnt[1] + ' · 可选 ' + cnt[2];
    els.stTime.textContent = result._elapsed + ' ms';
    els.staleBanner.classList.toggle('hidden', !stale);
    els.exportBtn.disabled = stale;
  }

  function renderGroupBar() {
    if (state.groupId < 0) {
      els.groupBar.classList.add('hidden');
      els.groupBar.innerHTML = '';
      return;
    }
    var g = groups[state.groupId];
    els.groupBar.innerHTML = '<span>互相依赖组 <b>#' + g.id + '</b> · ' + g.size +
      ' 项（同留同退，锁定任一项即锁定整组）</span>' +
      '<button data-act="keep">整组锁留</button>' +
      '<button data-act="refund">整组锁退</button>' +
      '<button data-act="free">整组解锁</button>' +
      '<button data-act="close">退出组视图</button>';
    els.groupBar.classList.remove('hidden');
  }

  els.groupBar.addEventListener('click', function (e) {
    var act = e.target.dataset && e.target.dataset.act;
    if (!act) return;
    if (act === 'close') {
      state.groupId = -1;
      state.page = 0;
      renderAll();
      return;
    }
    for (var i = 0; i < skills.length; i++) {
      if (groupOf[i] === state.groupId) skills[i].lock = act;
    }
    markStale();
    renderTable();
  });

  function renderTable() {
    var idx = filteredIndices();
    var pages = Math.max(1, Math.ceil(idx.length / PAGE_SIZE));
    if (state.page >= pages) state.page = pages - 1;
    var start = state.page * PAGE_SIZE;
    var rows = idx.slice(start, start + PAGE_SIZE);
    var html = '';
    for (var r = 0; r < rows.length; r++) {
      var i = rows[r];
      var s = skills[i];
      var req = s.requires;
      var reqHtml = req.length === 0 ? '—' :
        '<span class="req-list" title="' + req.join(', ') + '">' +
        req.slice(0, 6).join(', ') + (req.length > 6 ? ' …(共' + req.length + ')' : '') + '</span>';
      var grpHtml = groupOf[i] >= 0 ?
        '<span class="badge grp" data-g="' + groupOf[i] + '" title="点击查看整组">组#' +
        (groupOf[i] + 1) + '·' + groups[groupOf[i]].size + '项</span>' : '—';
      var lockHtml = '<select class="lockSel" data-i="' + i + '">' +
        '<option value="free"' + (s.lock === 'free' ? ' selected' : '') + '>自由</option>' +
        '<option value="keep"' + (s.lock === 'keep' ? ' selected' : '') + '>锁留</option>' +
        '<option value="refund"' + (s.lock === 'refund' ? ' selected' : '') + '>锁退</option>' +
        '</select>';
      var markHtml = '—', pvHtml = '—';
      if (result) {
        var mk = result.marks[i];
        markHtml = '<span class="badge ' +
          (mk === 0 ? 'mk-keep' : mk === 1 ? 'mk-refund' : 'mk-opt') + '">' +
          MARK_NAMES[mk] + '</span>';
        pvHtml = result.kept[i] ? '<span class="pv-keep">留</span>' : '<span class="pv-refund">退</span>';
      }
      html += '<tr><td class="num">' + s.id + '</td>' +
        '<td class="num">' + s.keep + '</td>' +
        '<td class="num">' + s.refund + '</td>' +
        '<td>' + reqHtml + '</td>' +
        '<td>' + grpHtml + '</td>' +
        '<td>' + lockHtml + '</td>' +
        '<td>' + markHtml + '</td>' +
        '<td>' + pvHtml + '</td></tr>';
    }
    if (!rows.length) {
      html = '<tr><td colspan="8" class="muted" style="text-align:center">无匹配项</td></tr>';
    }
    els.tbody.innerHTML = html;
    els.pager.innerHTML =
      '<button id="pgPrev"' + (state.page <= 0 ? ' disabled' : '') + '>上一页</button>' +
      '<span>第 ' + (state.page + 1) + ' / ' + pages + ' 页 · 共 ' + idx.length + ' 条</span>' +
      '<button id="pgNext"' + (state.page >= pages - 1 ? ' disabled' : '') + '>下一页</button>' +
      '<span>跳至 <input id="pgJump" type="number" min="1" max="' + pages + '"> 页</span>';
    $('pgPrev').addEventListener('click', function () { state.page--; renderTable(); });
    $('pgNext').addEventListener('click', function () { state.page++; renderTable(); });
    $('pgJump').addEventListener('change', function () {
      var p = parseInt($('pgJump').value, 10);
      if (p >= 1 && p <= pages) { state.page = p - 1; renderTable(); }
    });
  }

  function renderAll() {
    if (!skills) {
      els.tbody.innerHTML = '';
      els.pager.innerHTML = '';
      renderSummary();
      return;
    }
    renderSummary();
    renderGroupBar();
    renderTable();
  }

  /* ---------------- 表格交互 ---------------- */

  els.tbody.addEventListener('change', function (e) {
    var t = e.target;
    if (t.classList && t.classList.contains('lockSel')) {
      skills[+t.dataset.i].lock = t.value;
      markStale();
    }
  });

  els.tbody.addEventListener('click', function (e) {
    var t = e.target;
    if (t.dataset && t.dataset.g !== undefined) {
      state.groupId = +t.dataset.g;
      state.page = 0;
      renderAll();
    }
  });

  els.search.addEventListener('input', function () {
    state.q = els.search.value;
    state.page = 0;
    renderTable();
  });
  els.markFilter.addEventListener('change', function () {
    state.mark = els.markFilter.value;
    state.page = 0;
    renderTable();
  });
  els.lockFilter.addEventListener('change', function () {
    state.lock = els.lockFilter.value;
    state.page = 0;
    renderTable();
  });
  els.groupFilter.addEventListener('change', function () {
    state.group = els.groupFilter.value;
    state.groupId = -1;
    state.page = 0;
    renderAll();
  });

  els.resetLocks.addEventListener('click', function () {
    if (!skills) return;
    for (var i = 0; i < skills.length; i++) skills[i].lock = 'free';
    markStale();
    renderTable();
  });

  /* ---------------- 导出 ---------------- */

  els.exportBtn.addEventListener('click', function () {
    if (!result || stale) return;
    var keepIds = [], refundIds = [], marks = [];
    for (var i = 0; i < skills.length; i++) {
      var id = skills[i].id;
      var kept = !!result.kept[i];
      (kept ? keepIds : refundIds).push(id);
      marks.push({
        id: id,
        mark: MARK_KEYS[result.marks[i]],
        keptInPreview: kept,
        group: groupOf[i] >= 0 ? groupOf[i] + 1 : null
      });
    }
    var locks = {};
    skills.forEach(function (s) { if (s.lock !== 'free') locks[s.id] = s.lock; });
    var out = {
      totalCost: result.totalCost,
      keptCost: result.keptCost,
      refundCost: result.refundCost,
      keptCount: result.keptCount,
      refundedCount: result.refundedCount,
      note: 'preview 为所有最优方案中保留项最少的一套；mark 为该 ID 在所有最优方案中的状态',
      preview: { keep: keepIds, refund: refundIds },
      marks: marks,
      locks: locks
    };
    var blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'refund-plan.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  });

  renderAll();
})();
