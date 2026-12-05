/*!
 * 节庆巡游错峰排练 · 页面控制器
 * 负责：数据载入（fetch 样例 / 内置回退 / 文件导入 / 拖放）、候选禁用恢复、
 * 调用 ParadeSolver、渲染统计 / 状态 / SVG 图 / 图例 / 明细表 / 诊断、导出与复制、主题。
 * 所有来自数据的文本一律走 textContent / createTextNode，不用 innerHTML 拼接。
 */
(function () {
  'use strict';

  var S = window.ParadeSolver;
  var P = window.ParadePalette;
  var ChartFactory = window.ParadeChart;
  var SampleData = window.ParadeSampleData;

  function $(id) { return document.getElementById(id); }

  var state = {
    config: null,
    sourceLabel: '',
    sourceFallback: false,
    disabled: new Set(),
    inspect: null,
    result: null,
    theme: document.documentElement.dataset.theme || 'light',
    timer: null,
    seq: 0
  };

  var chart = ChartFactory.createChart($('chart-mount'), {
    onHoverTeam: function (ti) { syncCardHover(ti); }
  });

  // ------------------------------------------------------------- 小工具

  var toastTimer = null;
  function toast(msg) {
    var box = $('toast');
    $('toast-text').textContent = msg;
    box.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.classList.remove('is-visible'); }, 2800);
  }

  function showAlert(errors, title) {
    $('alert-title').textContent = title || '数据无法导入';
    var ul = $('alert-list');
    ul.textContent = '';
    (errors || ['未知错误']).forEach(function (e) {
      var li = document.createElement('li');
      li.textContent = String(e);
      ul.appendChild(li);
    });
    $('alert-box').classList.add('is-visible');
  }
  function hideAlert() { $('alert-box').classList.remove('is-visible'); }

  function downloadFile(filename, mime, text) {
    var blob = new Blob([text], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }

  function reasonLabel(reason) {
    return ({
      'all-candidates-user-disabled': '候选全部被你禁用',
      'all-candidates-hit-closed': '候选全部撞上停用窗',
      'no-live-candidate': '没有可用候选',
      'no-assignment': '候选域非空但不存在满足全部约束的组合',
      'internal-check-failed': '独立校验未通过（内部错误）'
    })[reason] || reason;
  }

  // ------------------------------------------------------------- 主题

  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('parade-stagger-theme', theme); } catch (e) { /* 隐私模式等 */ }
    if (state.config) {
      renderTeamPanel();
      renderChartLegend();
      renderChart();
    }
  }
  $('theme-toggle').addEventListener('click', function () {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  // ------------------------------------------------------------- 数据载入

  function loadRaw(raw, label, fallback) {
    var norm = S.normalize(raw);
    if (!norm.ok) {
      showAlert(norm.errors, '数据无法导入：请检查 JSON 结构与容量限制');
      setStatus('bad', '数据校验未通过', '已保留当前页面状态；修正文件后重新导入即可。');
      return false;
    }
    hideAlert();
    state.config = norm.config;
    state.sourceLabel = label;
    state.sourceFallback = !!fallback;
    state.disabled = new Set();
    state.inspect = S.inspectCandidates(state.config);
    state.result = null;

    $('source-label').textContent = label;
    $('source-dot').classList.toggle('is-fallback', !!fallback);

    renderTeamPanel();
    renderChartLegend();
    renderTable();
    renderDiagnosis();
    renderStatsPlaceholder();
    scheduleSolve(0);

    if (norm.warnings && norm.warnings.length) {
      toast('导入成功，' + norm.warnings.length + ' 条提示（见规则区数据校验）');
    } else {
      toast('已载入 ' + state.config.teams.length + ' 支队伍、' + state.config.zones.length + ' 条通道');
    }
    return true;
  }

  function loadSampleFromServer() {
    fetch('samples/parade-slots.json', { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (raw) { loadRaw(raw, 'samples/parade-slots.json', false); })
      .catch(function () {
        // file:// 直接打开或静态服务器根目录不同：使用仓库样例的逐字内嵌副本
        loadRaw(SampleData.SAMPLE, SampleData.SOURCE + '（内置副本回退）', true);
      });
  }

  function readFile(file) {
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      showAlert(['文件大小 ' + file.size + ' 字节超过 4MB 上限'], '文件过大');
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      var raw;
      try { raw = JSON.parse(String(reader.result)); }
      catch (e) { showAlert(['JSON 解析失败：' + e.message], '文件不是合法 JSON'); return; }
      loadRaw(raw, file.name, false);
    };
    reader.onerror = function () { showAlert(['文件读取失败'], '导入失败'); };
    reader.readAsText(file);
  }

  $('btn-import').addEventListener('click', function () { $('file-input').click(); });
  $('file-input').addEventListener('change', function (ev) {
    var f = ev.target.files && ev.target.files[0];
    readFile(f);
    ev.target.value = '';
  });
  $('btn-reload-sample').addEventListener('click', function () {
    toast('正在重新读取 samples/parade-slots.json …');
    loadSampleFromServer();
  });

  // 拖放导入
  var dropOverlay = $('drop-overlay');
  var dragDepth = 0;
  function hasFiles(e) {
    return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') !== -1;
  }
  window.addEventListener('dragenter', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    dropOverlay.classList.add('is-visible');
  });
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('dragleave', function (e) {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.classList.remove('is-visible');
  });
  window.addEventListener('drop', function (e) {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.remove('is-visible');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) readFile(f);
  });

  // ------------------------------------------------------------- 候选面板

  function findChip(key) {
    var chips = document.querySelectorAll('#team-list .chip');
    for (var i = 0; i < chips.length; i++) {
      if (chips[i].dataset.key === key) return chips[i];
    }
    return null;
  }

  function blockedReasonText(c) {
    var parts = (c.closedHits || []).map(function (h) {
      return '通道「' + h.zone + '」平移窗 [' + h.interval[0] + ',' + h.interval[1] +
        ') 撞上停用窗 [' + h.closed[0] + ',' + h.closed[1] + ')';
    });
    return '队伍 #' + c.id + ' 的延迟 ' + c.offset + ' 不可选：' + (parts.join('；') || '撞停用窗');
  }

  function renderTeamPanel(focusKey) {
    var list = $('team-list');
    list.textContent = '';
    if (!state.config) return;

    state.config.teams.forEach(function (t, ti) {
      var insp = state.inspect[ti] || [];
      var card = document.createElement('article');
      card.className = 'team-card';
      card.dataset.teamIndex = String(ti);
      card.style.setProperty('--team-card-color', P.colorAt(ti, state.theme));

      var head = document.createElement('div');
      head.className = 'team-head';

      var dot = document.createElement('span');
      dot.className = 'team-dot';
      dot.style.background = 'var(--team-' + (ti + 1) + ')';

      var title = document.createElement('div');
      title.className = 'team-title';
      var name = document.createElement('strong');
      name.textContent = '队伍 #' + t.id;
      title.appendChild(name);
      var meta = document.createElement('span');
      meta.className = 'team-meta';
      var winSummary = t.windows.length
        ? t.windows.map(function (w) { return w.zone + ' [' + w.from + ',' + w.to + ')'; }).join('；')
        : '无通道窗（不占通道）';
      meta.textContent = '权重 ' + t.weight + ' · 相对窗 ' + winSummary;
      meta.title = meta.textContent;
      title.appendChild(meta);

      var choice = document.createElement('span');
      choice.className = 'team-choice is-empty';
      choice.textContent = '未定';

      head.appendChild(dot);
      head.appendChild(title);
      head.appendChild(choice);
      card.appendChild(head);

      var row = document.createElement('div');
      row.className = 'chip-row';

      insp.forEach(function (c) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'chip';
        chip.dataset.key = c.key;
        chip.dataset.offset = String(c.offset);
        var isDisabled = state.disabled.has(c.key);

        if (!c.closedOk) {
          chip.classList.add('chip--blocked');
          chip.setAttribute('aria-disabled', 'true');
          chip.setAttribute('aria-label', blockedReasonText(c));
          chip.title = blockedReasonText(c);
          chip.textContent = String(c.offset);
          chip.addEventListener('click', function () { toast(blockedReasonText(c)); });
        } else {
          chip.setAttribute('aria-pressed', String(isDisabled));
          chip.setAttribute('aria-label', '队伍 #' + t.id + ' 延迟 ' + c.offset + ' 拍，' +
            (isDisabled ? '当前已禁用，点击恢复' : '当前可用，点击禁用'));
          chip.title = isDisabled ? '已禁用：点击恢复候选' : '可用候选：点击禁用该延迟';
          if (isDisabled) chip.classList.add('chip--off');
          chip.textContent = String(c.offset);
          if (state.result && state.result.feasible && state.result.sequence[ti].offset === c.offset) {
            chip.classList.add('chip--selected');
            chip.style.setProperty('--chip-color', P.colorAt(ti, state.theme));
            var check = document.createElement('span');
            check.className = 'chip-check';
            check.setAttribute('aria-hidden', 'true');
            check.textContent = '✓';
            chip.insertBefore(check, chip.firstChild);
          }
          chip.addEventListener('click', function () { toggleCandidate(c.key); });
        }
        row.appendChild(chip);
      });

      card.appendChild(row);

      card.addEventListener('mouseenter', function () { chart.setHighlight(ti); });
      card.addEventListener('mouseleave', function () { chart.setHighlight(null); });

      list.appendChild(card);
    });

    renderSelection();
    if (focusKey) {
      var target = findChip(focusKey);
      if (target) target.focus();
    }
  }

  function toggleCandidate(key) {
    if (state.disabled.has(key)) state.disabled.delete(key);
    else state.disabled.add(key);
    renderTeamPanel(key);
    scheduleSolve(120);
  }

  $('btn-reset-candidates').addEventListener('click', function () {
    if (state.disabled.size === 0) { toast('所有候选本来就是启用状态'); return; }
    state.disabled.clear();
    renderTeamPanel();
    scheduleSolve(0);
    toast('已恢复全部候选延迟');
  });

  function syncCardHover(ti) {
    var cards = document.querySelectorAll('#team-list .team-card');
    for (var i = 0; i < cards.length; i++) {
      cards[i].classList.toggle('is-hover', ti !== null && Number(cards[i].dataset.teamIndex) === ti);
    }
  }

  // ------------------------------------------------------------- 求解

  function setBusy(busy) {
    var btn = $('btn-solve');
    btn.classList.toggle('is-busy', busy);
    btn.disabled = busy;
  }

  function scheduleSolve(delay) {
    clearTimeout(state.timer);
    state.timer = setTimeout(runSolve, delay === undefined ? 80 : delay);
  }

  function runSolve() {
    if (!state.config) { toast('请先导入 parade-slots JSON'); return; }
    var mySeq = ++state.seq;
    setBusy(true);
    // 先让按钮 busy 态绘制一帧，再执行同步搜索
    setTimeout(function () {
      var res;
      try {
        res = S.solve(state.config, { disabledKeys: Array.from(state.disabled) });
      } catch (err) {
        setBusy(false);
        showAlert(['求解器执行异常：' + (err && err.message ? err.message : String(err))], '求解失败');
        return;
      }
      if (mySeq !== state.seq) return; // 已有更新的一次求解
      state.result = res;
      setBusy(false);
      renderResult();
    }, 0);
  }

  $('btn-solve').addEventListener('click', function () {
    clearTimeout(state.timer);
    runSolve();
  });

  // ------------------------------------------------------------- 结果渲染

  function setStatus(kind, title, detail) {
    var banner = $('status-banner');
    banner.className = 'status-banner status-banner--' + kind;
    var icon = $('status-icon');
    if (kind === 'ok') {
      icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
    } else if (kind === 'bad') {
      icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 8v5M12 16.5v.1" /><circle cx="12" cy="12" r="9" /></svg>';
    } else {
      icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 7.6v.1" /></svg>';
    }
    $('status-title').textContent = title;
    $('status-detail').textContent = detail || '';
    var actions = $('status-actions');
    actions.textContent = '';
    if (kind === 'bad' && state.config) {
      var btn = document.createElement('button');
      btn.className = 'btn btn--ghost';
      btn.type = 'button';
      btn.textContent = '查看诊断';
      btn.addEventListener('click', function () {
        $('diagnosis-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      actions.appendChild(btn);
    }
  }

  function renderStatsPlaceholder() {
    $('stat-cost').textContent = '…';
    $('stat-cost-unit').textContent = '';
    $('stat-cost-sub').textContent = 'Σ 权重 × 延迟';
    $('stat-teams').textContent = state.config.teams.length;
    $('stat-zones').textContent = state.config.zones.length;
    $('stat-zones-sub').textContent = '同名 zone 即同一拱门';
    $('stat-candidates').textContent = '…';
    $('stat-candidates-sub').textContent = '每队 ≤ 8 个延迟';
    $('stat-ms').textContent = '…';
    $('stat-nodes').textContent = '手写分支限界';
    $('tile-cost').classList.remove('is-bad');
  }

  function renderResult() {
    var res = state.result;
    var cfg = state.config;
    var cs = res.candidateStats;

    $('stat-teams').textContent = cfg.teams.length;
    $('stat-zones').textContent = cfg.zones.length;
    $('stat-candidates').textContent = cs.liveCandidates + '/' + cs.totalCandidates;
    $('stat-candidates-sub').textContent = '禁用 ' + cs.userDisabled + ' · 停用窗排除 ' + cs.blockedByClosed;
    $('stat-ms').textContent = res.stats.ms < 1 ? res.stats.ms.toFixed(2) : String(Math.round(res.stats.ms));
    $('stat-nodes').textContent = '节点 ' + res.stats.nodes + ' · 叶子 ' + res.stats.leaves + ' · 剪枝 ' + res.stats.prunes;

    if (res.feasible) {
      $('tile-cost').classList.remove('is-bad');
      $('stat-cost').textContent = String(res.cost);
      $('stat-cost-unit').textContent = '代价';
      $('stat-cost-sub').textContent = '字典序最小的最优序列 [' + res.sequence.map(function (s) { return s.offset; }).join(', ') + ']';
      setStatus('ok',
        '已求得全局最优方案，最小加权代价 ' + res.cost,
        '延迟序列（按队 id 升序）：[' + res.sequence.map(function (s) { return s.offset; }).join(', ') +
        ']；独立几何复核通过：0 处停用窗碰撞、0 处异队通道重叠。' +
        ' 搜索 ' + res.stats.nodes + ' 节点 / ' + (res.stats.ms < 1 ? res.stats.ms.toFixed(2) : Math.round(res.stats.ms)) + ' ms。');
    } else {
      $('tile-cost').classList.add('is-bad');
      $('stat-cost').textContent = '无解';
      $('stat-cost-unit').textContent = '';
      $('stat-cost-sub').textContent = '原因：' + reasonLabel(res.reason);
      setStatus('bad',
        '当前候选下无解：' + reasonLabel(res.reason),
        '可用候选 ' + cs.liveCandidates + '/' + cs.totalCandidates +
        '（用户禁用 ' + cs.userDisabled + '，撞停用窗 ' + cs.blockedByClosed + '）。可恢复候选后自动重算。');
    }

    renderChart();
    renderTable();
    renderDiagnosis();
    renderChartLegend();
    renderSelection();
  }

  function backdropPlan() {
    var maxEnd = 1;
    state.config.teams.forEach(function (t) {
      t.windows.forEach(function (w) { maxEnd = Math.max(maxEnd, w.to); });
    });
    state.config.zones.forEach(function (z) {
      z.closed.forEach(function (c) { maxEnd = Math.max(maxEnd, c[1]); });
    });
    return {
      maxTime: maxEnd,
      rows: state.config.zones.map(function (z) {
        return { zone: z.name, closed: z.closed.map(function (iv) { return iv.slice(); }), bars: [] };
      })
    };
  }

  function renderChart() {
    var overlay = $('chart-empty-overlay');
    if (state.result && state.result.feasible) {
      overlay.classList.remove('is-visible');
      chart.render(state.result.plan, state.theme);
    } else {
      chart.render(backdropPlan(), state.theme);
      $('empty-overlay-title').textContent = '当前候选下不存在可行方案';
      $('empty-overlay-text').textContent = '下图保留各通道与停用窗作为约束底图；请在左侧恢复候选、或导入调整后的数据，页面会自动重新求解。';
      overlay.classList.add('is-visible');
    }
  }

  function renderSelection() {
    if (!state.config) return;
    var res = state.result;
    var cards = document.querySelectorAll('#team-list .team-card');
    cards.forEach(function (card) {
      var ti = Number(card.dataset.teamIndex);
      var sel = (res && res.feasible) ? res.sequence[ti].offset : null;
      card.querySelectorAll('.chip').forEach(function (chip) {
        var off = Number(chip.dataset.offset);
        var isSel = sel !== null && off === sel && !chip.classList.contains('chip--blocked');
        chip.classList.toggle('chip--selected', isSel);
        var existing = chip.querySelector('.chip-check');
        if (isSel) {
          chip.style.setProperty('--chip-color', P.colorAt(ti, state.theme));
          if (!existing) {
            var ck = document.createElement('span');
            ck.className = 'chip-check';
            ck.setAttribute('aria-hidden', 'true');
            ck.textContent = '✓';
            chip.insertBefore(ck, chip.firstChild);
          }
        } else if (existing) {
          existing.remove();
        }
      });
      var choice = card.querySelector('.team-choice');
      if (choice) {
        if (sel !== null) {
          choice.textContent = '选定 d=' + sel;
          choice.classList.remove('is-empty');
        } else {
          choice.textContent = '未定';
          choice.classList.add('is-empty');
        }
      }
    });
    var legendItems = document.querySelectorAll('#chart-legend .legend-item[data-team-index]');
    legendItems.forEach(function (item) {
      var ti = Number(item.dataset.teamIndex);
      var team = state.config.teams[ti];
      if (!team) return; // 切换数据集后旧图例可能尚未重建，跳过越界项
      var label = item.querySelector('span:last-child');
      if (label) label.textContent = ' #' + team.id + ' ' + ((res && res.feasible) ? 'd=' + res.sequence[ti].offset : '待定');
    });
  }

  function renderChartLegend() {
    var box = $('chart-legend');
    box.textContent = '';
    if (!state.config) return;

    state.config.teams.forEach(function (t, ti) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'legend-item';
      item.dataset.teamIndex = String(ti);
      item.setAttribute('aria-label', '队伍 #' + t.id + '，点击定位到候选卡片');

      var sw = document.createElement('span');
      sw.className = 'legend-swatch';
      sw.style.background = 'var(--team-' + (ti + 1) + ')';

      var txt = document.createElement('span');
      txt.textContent = ' #' + t.id;
      item.appendChild(sw);
      item.appendChild(txt);

      item.addEventListener('mouseenter', function () { chart.setHighlight(ti); });
      item.addEventListener('mouseleave', function () { chart.setHighlight(null); });
      item.addEventListener('focus', function () { chart.setHighlight(ti); });
      item.addEventListener('blur', function () { chart.setHighlight(null); });
      item.addEventListener('click', function () {
        var card = document.querySelector('#team-list .team-card[data-team-index="' + ti + '"]');
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.add('is-flash');
          setTimeout(function () { card.classList.remove('is-flash'); }, 1300);
        }
        chart.setHighlight(ti);
      });
      box.appendChild(item);
    });

    var closedItem = document.createElement('span');
    closedItem.className = 'legend-item';
    closedItem.style.cursor = 'default';
    var csw = document.createElement('span');
    csw.className = 'legend-swatch closed';
    closedItem.appendChild(csw);
    closedItem.appendChild(document.createTextNode('停用窗（禁止占用）'));
    box.appendChild(closedItem);

    renderSelection();
  }

  // ------------------------------------------------------------- 表格 / 诊断

  function intervalTags(intervals) {
    var frag = document.createDocumentFragment();
    if (!intervals || intervals.length === 0) {
      var none = document.createElement('span');
      none.className = 'interval-tag';
      none.style.opacity = '.55';
      none.textContent = '—';
      frag.appendChild(none);
      return frag;
    }
    intervals.forEach(function (iv) {
      var tag = document.createElement('span');
      tag.className = 'interval-tag';
      tag.textContent = '[' + iv[0] + ', ' + iv[1] + ')';
      frag.appendChild(tag);
    });
    return frag;
  }

  function renderTable() {
    var tb = $('occupancy-tbody');
    tb.textContent = '';
    var res = state.result;

    if (!res || !res.feasible) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'table-empty';
      td.textContent = state.config
        ? '当前候选组合无解：请参考下方诊断卡，恢复候选或调整数据后重新求解。'
        : '导入数据后此处显示通道占用明细。';
      tr.appendChild(td);
      tb.appendChild(tr);
      return;
    }

    res.plan.rows.forEach(function (r) {
      if (r.bars.length === 0) {
        var tr0 = document.createElement('tr');
        tr0.appendChild(cellText(r.zone));
        tr0.appendChild(cellText('—'));
        tr0.appendChild(cellNum('—'));
        var occCell0 = document.createElement('td');
        occCell0.appendChild(intervalTags([]));
        tr0.appendChild(occCell0);
        var closedCell0 = document.createElement('td');
        var closedWrap0 = document.createElement('div');
        closedWrap0.className = 'interval-list';
        closedWrap0.appendChild(intervalTags(r.closed));
        closedCell0.appendChild(closedWrap0);
        tr0.appendChild(closedCell0);
        tb.appendChild(tr0);
        return;
      }
      r.bars.forEach(function (b) {
        var tr = document.createElement('tr');

        tr.appendChild(cellText(r.zone));

        var teamTd = document.createElement('td');
        var teamCell = document.createElement('span');
        teamCell.className = 'cell-team';
        var dot = document.createElement('span');
        dot.className = 'cell-dot';
        dot.style.background = 'var(--team-' + (b.teamIndex + 1) + ')';
        var idTxt = document.createElement('span');
        idTxt.textContent = '#' + b.id;
        teamCell.appendChild(dot);
        teamCell.appendChild(idTxt);
        teamTd.appendChild(teamCell);
        tr.appendChild(teamTd);

        tr.appendChild(cellNum(String(b.offset)));

        var occTd = document.createElement('td');
        var occWrap = document.createElement('div');
        occWrap.className = 'interval-list';
        occWrap.appendChild(intervalTags(b.segments));
        occTd.appendChild(occWrap);
        tr.appendChild(occTd);

        var closedTd = document.createElement('td');
        var closedWrap = document.createElement('div');
        closedWrap.className = 'interval-list';
        if (r.closed.length) {
          r.closed.forEach(function (c) {
            var tag = document.createElement('span');
            tag.className = 'interval-tag closed-tag';
            tag.textContent = '[' + c[0] + ', ' + c[1] + ')';
            closedWrap.appendChild(tag);
          });
        } else {
          closedWrap.appendChild(intervalTags([]));
        }
        closedTd.appendChild(closedWrap);
        tr.appendChild(closedTd);

        tb.appendChild(tr);
      });
    });
  }

  function cellText(text) {
    var td = document.createElement('td');
    td.textContent = text;
    return td;
  }
  function cellNum(text) {
    var td = document.createElement('td');
    td.className = 'num';
    td.textContent = text;
    return td;
  }

  function renderDiagnosis() {
    var card = $('diagnosis-card');
    var ul = $('diag-list');
    ul.textContent = '';
    var res = state.result;
    if (!res || res.feasible) { card.hidden = true; return; }
    card.hidden = false;

    res.diagnostics.forEach(function (d) {
      var li = document.createElement('li');
      li.className = 'diag-item';
      var title = document.createElement('div');
      title.className = 'diag-title';

      if (d.kind === 'empty-domain') {
        title.textContent = '队伍 #' + d.teamId + ' 没有可用候选（' + reasonLabel(d.reason) + '）';
        li.appendChild(title);
        var lines = [];
        if (d.disabledOffsets && d.disabledOffsets.length) {
          lines.push('被你禁用的延迟：' + d.disabledOffsets.join(', ') + ' —— 点击左侧对应芯片即可恢复。');
        }
        if (d.blockedByClosed && d.blockedByClosed.length) {
          d.blockedByClosed.forEach(function (b) {
            lines.push('延迟 ' + b.offset + ' 撞停用窗：' + b.hits.map(function (h) {
              return '通道「' + h.zone + '」[' + h.interval[0] + ',' + h.interval[1] +
                ') 对停用 [' + h.closed[0] + ',' + h.closed[1] + ')';
            }).join('；'));
          });
        }
        if (!lines.length) lines.push('该队所有候选都不满足约束。');
        var sub = document.createElement('ul');
        lines.forEach(function (x) { var l = document.createElement('li'); l.textContent = x; sub.appendChild(l); });
        li.appendChild(sub);
      } else if (d.kind === 'combination') {
        title.textContent = '队伍 #' + d.teamId + ' 的可用延迟为 [' + (d.liveOffsets || []).join(', ') + ']';
        li.appendChild(title);
        var p = document.createElement('div');
        p.textContent = '但与其他队伍的候选组合在所有选择下都发生同通道时间重叠（或停用窗冲突）。可尝试禁用高权重队的小延迟之外的候选、恢复更多延迟，或放宽通道窗 / 停用窗。';
        li.appendChild(p);
      } else {
        title.textContent = '诊断信息';
        li.appendChild(title);
        var pre = document.createElement('div');
        pre.textContent = JSON.stringify(d);
        li.appendChild(pre);
      }
      ul.appendChild(li);
    });
  }

  // ------------------------------------------------------------- 导出 / 复制

  function currentPayload() {
    return S.exportSolutionJson(state.config, state.result, {
      disabledKeys: Array.from(state.disabled),
      exportedAt: new Date().toISOString()
    });
  }

  $('btn-export-json').addEventListener('click', function () {
    if (!state.config || !state.result) { toast('数据尚未载入'); return; }
    var payload = currentPayload();
    var name = 'parade-stagger-' + (state.result.feasible ? 'solution' : 'infeasible') + '.json';
    downloadFile(name, 'application/json;charset=utf-8', JSON.stringify(payload, null, 2));
    toast(state.result.feasible ? '已导出最优方案 JSON' : '已导出无解诊断 JSON');
  });

  $('btn-export-md').addEventListener('click', function () {
    if (!state.config || !state.result) { toast('数据尚未载入'); return; }
    var md = S.buildMarkdownReport(state.config, state.result, { exportedAt: new Date().toISOString() });
    downloadFile('parade-stagger-report.md', 'text/markdown;charset=utf-8', md);
    toast('已导出 Markdown 报告');
  });

  $('btn-copy-json').addEventListener('click', function () {
    if (!state.config || !state.result) { toast('数据尚未载入'); return; }
    var text = JSON.stringify(currentPayload(), null, 2);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('结果 JSON 已复制到剪贴板'); })
        .catch(function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  });

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('结果 JSON 已复制到剪贴板'); }
    catch (e) { toast('复制失败，请改用“导出方案 JSON”'); }
    document.body.removeChild(ta);
  }

  // ------------------------------------------------------------- 调试 / 验收钩子

  window.ParadeApp = {
    get state() { return state; },
    loadRaw: loadRaw,
    loadSampleFromServer: loadSampleFromServer,
    runSolve: runSolve,
    solveWith: function (disabledKeys) {
      var saved = Array.from(state.disabled);
      state.disabled = new Set(disabledKeys || []);
      var res = S.solve(state.config, { disabledKeys: Array.from(state.disabled) });
      state.disabled = new Set(saved);
      return res;
    }
  };

  // ------------------------------------------------------------- 启动

  applyTheme(state.theme);
  loadSampleFromServer();
})();
