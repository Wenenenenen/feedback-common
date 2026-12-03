/*!
 * 碰撞通道编译器 — 页面交互与渲染（无框架、无外部依赖）。
 * 求解全部委托给 assets/solver.js 的 CollisionSolver。
 */
(function () {
  'use strict';
  var CS = window.CollisionSolver;
  if (!CS) {
    document.getElementById('resultBody').innerHTML =
      '<div class="import-error-banner"><div class="ie-body"><h3>求解器脚本未加载</h3>' +
      '请确认 assets/solver.js 与本页面在同一站点目录下。</div></div>';
    return;
  }

  /* 与 samples/collision-channels.json 完全一致的内置副本：
     当页面以 file:// 打开或样本路径不可达时兜底，保证首屏即真实数据。 */
  var EMBEDDED_SAMPLE = {
    allowed: [['货车', '闸门'], ['货车', '标牌'], ['吊篮', '闸门']],
    required: [['货车', '闸门'], ['吊篮', '闸门']],
    templates: [
      { id: 1, slot: 0, from: ['货车'], to: ['闸门', '标牌'], cost: 1 },
      { id: 2, slot: 0, from: ['货车', '吊篮'], to: ['闸门'], cost: 3 },
      { id: 3, slot: 1, from: ['吊篮'], to: ['闸门'], cost: 0 }
    ],
    locked: []
  };

  var state = {
    config: null,
    sourceName: '',
    sourceEmbedded: false,
    locked: new Set(),
    result: null,
    expandedTpls: new Set(),
    expandedReqs: new Set(),
    filter: 'all',
    search: '',
    focusLockId: null,
    toastTimer: null
  };

  /* ---------------- 小工具 ---------------- */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtCost(c) {
    if (typeof c === 'number' && Number.isInteger(c)) return String(c);
    return String(c);
  }
  function popcount(x) { var n = 0; while (x) { x &= x - 1; n++; } return n; }

  function svg(inner, size, sw) {
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="' + (sw || 2) + '" stroke-linecap="round" ' +
      'stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
  }
  var ICON = {
    lock: svg('<rect x="3" y="11" width="18" height="11" rx="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>', 15, 2),
    lockSm: svg('<rect x="3" y="11" width="18" height="11" rx="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>', 12, 2.2),
    unlock: svg('<rect x="3" y="11" width="18" height="11" rx="2"></rect><path d="M7 11V7a5 5 0 0 1 9.9-1"></path>', 13, 2.1),
    chevron: svg('<polyline points="6 9 12 15 18 9"></polyline>', 16, 2.2),
    check: svg('<polyline points="20 6 9 17 4 12"></polyline>', 13, 2.6),
    checkCircle: svg('<circle cx="12" cy="12" r="10"></circle><polyline points="8 12 11 15 16 9"></polyline>', 22, 2),
    x: svg('<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>', 13, 2.4),
    alert: svg('<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line>', 22, 2),
    warn: svg('<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line>', 16, 2.1),
    sun: svg('<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"></path>', 17, 2),
    moon: svg('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>', 17, 2),
    copy: svg('<rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>', 14, 2),
    layers: svg('<polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline>', 13, 2)
  };
  function icon(name, size) {
    var s = ICON[name] || '';
    if (size && s.indexOf('width="') === 0) return s; // 已固定尺寸的图标直接用
    if (size) return s.replace('width="15" height="15"', 'width="' + size + '" height="' + size + '"')
      .replace('width="22" height="22"', 'width="' + size + '" height="' + size + '"')
      .replace('width="16" height="16"', 'width="' + size + '" height="' + size + '"')
      .replace('width="13" height="13"', 'width="' + size + '" height="' + size + '"')
      .replace('width="12" height="12"', 'width="' + size + '" height="' + size + '"')
      .replace('width="14" height="14"', 'width="' + size + '" height="' + size + '"')
      .replace('width="17" height="17"', 'width="' + size + '" height="' + size + '"');
    return s;
  }

  function toast(msg) {
    var el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  /* ---------------- 数据载入 ---------------- */
  function applyRaw(raw, name, opts) {
    opts = opts || {};
    var norm = CS.normalize(raw);
    var slot = document.getElementById('importErrorSlot');
    if (!norm.ok) {
      slot.innerHTML =
        '<div class="import-error-banner" role="alert"><span style="flex:0 0 auto">' + ICON.alert + '</span>' +
        '<div class="ie-body"><h3>JSON 校验未通过，已保留当前数据</h3>' +
        '<div>文件「' + esc(name) + '」不符合 collision-channels 结构，请修正后重新导入：</div>' +
        '<pre>' + esc(norm.errors.join('\n')) + '</pre></div>' +
        '<button class="icon-btn" data-act="dismiss-import-error" aria-label="关闭错误" style="margin-left:auto">' + ICON.x + '</button></div>';
      return false;
    }
    state.config = norm.config;
    state.raw = raw;
    state.sourceName = name;
    state.sourceEmbedded = !!opts.embedded;
    state.locked = new Set(norm.config.fileLocks);
    state.expandedTpls = new Set();
    state.expandedReqs = new Set();
    state.filter = 'all';
    state.search = '';
    var searchEl = document.getElementById('tplSearch');
    if (searchEl) searchEl.value = '';
    slot.innerHTML = '';
    recompile();
    return true;
  }

  function readFile(file) {
    if (!file) return;
    if (!/\.json$/i.test(file.name) && file.type !== 'application/json') {
      toast('请选择 .json 文件');
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      var raw;
      try { raw = JSON.parse(String(reader.result)); }
      catch (e) {
        document.getElementById('importErrorSlot').innerHTML =
          '<div class="import-error-banner" role="alert"><span style="flex:0 0 auto">' + ICON.alert + '</span>' +
          '<div class="ie-body"><h3>JSON 解析失败</h3><pre>' + esc(e.message) + '</pre></div></div>';
        return;
      }
      applyRaw(raw, file.name);
    };
    reader.onerror = function () { toast('文件读取失败'); };
    reader.readAsText(file, 'utf-8');
  }

  /* ---------------- 求解与总渲染 ---------------- */
  function recompile() {
    if (!state.config) return;
    try {
      state.result = CS.compile(state.config, Array.from(state.locked));
    } catch (e) {
      state.result = null;
      document.getElementById('resultBody').innerHTML =
        '<div class="import-error-banner"><div class="ie-body"><h3>求解过程出现异常</h3><pre>' +
        esc(e && e.stack ? e.stack : String(e)) + '</pre></div></div>';
      return;
    }
    renderSourceBar();
    renderResult();
    renderRack();
    renderReqSide();
    renderAllowed();
    renderTemplates();
    renderAlgStats();
    updateChrome();
    if (state.focusLockId != null) {
      var btn = document.querySelector('[data-act="toggle-lock"][data-id="' + state.focusLockId + '"]');
      if (btn) btn.focus();
      state.focusLockId = null;
    }
  }

  function updateChrome() {
    var exp = document.getElementById('exportBtn');
    exp.disabled = !(state.result && state.result.status === 'optimal');
    document.getElementById('unlockAllBtn').hidden = state.locked.size === 0;
    var chip = document.getElementById('resultChip');
    var r = state.result;
    if (!r) { chip.className = 'status-badge muted'; chip.textContent = '待求解'; return; }
    if (r.status === 'optimal') {
      chip.className = 'status-badge ok';
      chip.textContent = '最优解 · ' + r.solution.channelCount + ' 通道';
    } else if (r.status === 'lock-conflict') {
      chip.className = 'status-badge bad';
      chip.textContent = '锁定冲突 ' + r.conflicts.length + ' 项';
    } else {
      chip.className = 'status-badge warn';
      chip.textContent = '无可行配置';
    }
    renderThemeButton();
  }

  /* ---------------- 数据源条 ---------------- */
  function renderSourceBar() {
    var c = state.config;
    var pills =
      '<span class="stat-pill">模板 <b>' + c.templates.length + '</b>/96</span>' +
      '<span class="stat-pill">槽位 <b>' + c.slotIds.length + '</b>/16</span>' +
      '<span class="stat-pill">必报 <b>' + c.required.length + '</b>/16</span>' +
      '<span class="stat-pill">许可 <b>' + c.allowedPairs.length + '</b> 对</span>';
    if (state.locked.size) pills += '<span class="stat-pill warn">' + ICON.lockSm + ' 已锁定 <b>' + state.locked.size + '</b> 份</span>';
    if (c.warnings.length) {
      pills += '<span class="stat-pill warn" title="' + esc(c.warnings.join('\n')) + '">' + ICON.warn +
        ' ' + c.warnings.length + ' 条数据提示</span>';
    }
    document.getElementById('sourceBar').innerHTML =
      '<span class="source-dot"></span>' +
      '<span class="source-name" title="' + esc(state.sourceName) + '">' + esc(state.sourceName) +
      (state.sourceEmbedded ? '（浏览器直开时使用内置副本）' : '') + '</span>' +
      pills;
  }

  /* ---------------- 结果区 ---------------- */
  function requiredLabelsForMask(mask) {
    var out = [];
    for (var i = 0; i < state.config.required.length; i++) {
      if (mask & (1 << i)) {
        var p = state.config.required[i];
        out.push('第' + (i + 1) + '对 ' + p[0] + '→' + p[1]);
      }
    }
    return out;
  }

  function channelCard(t) {
    var isLocked = state.locked.has(t.id);
    var labels = requiredLabelsForMask(t.mask);
    var cover = labels.length
      ? labels.map(function (l) {
          return '<span class="cov-line"><span class="cov-dot">' + ICON.check + '</span><span>覆盖必报 ' + esc(l) + '</span></span>';
        }).join('')
      : '<span class="cov-line"><span class="cov-dot" style="color:var(--ink-3)">·</span><span>不直接覆盖必报关系</span></span>';
    return '<article class="channel-card' + (isLocked ? ' is-locked' : '') + '">' +
      '<div class="ch-top">' +
        '<span class="tpl-id">#' + t.id + '</span>' +
        '<span class="slot-chip">槽 ' + t.slot + '</span>' +
        (isLocked ? '<span class="lock-tag">' + ICON.lockSm + '锁定</span>' : '') +
        '<span class="cost-chip">代价 <b>' + fmtCost(t.cost) + '</b></span>' +
      '</div>' +
      '<div class="flow">' +
        t.from.map(function (x) { return '<span class="type-chip from">' + esc(x) + '</span>'; }).join('') +
        '<span class="flow-arrow">→</span>' +
        t.to.map(function (x) { return '<span class="type-chip to">' + esc(x) + '</span>'; }).join('') +
      '</div>' +
      '<div class="cover-note">' + cover + '</div>' +
    '</article>';
  }

  function coverRow(c) {
    var open = state.expandedReqs.has(c.index);
    var candRows = c.candidates.map(function (k) {
      var tags = (k.selected ? '<span class="tag-pick">最优选用</span> ' : '') +
        (k.locked ? '<span class="tag-lock">已锁定</span>' : '') +
        (!k.selected && !k.locked ? '<span class="status-badge muted">候选</span>' : '');
      return '<tr><td class="mono"><b>#' + k.id + '</b></td><td class="mono">槽 ' + k.slot +
        '</td><td class="mono">' + fmtCost(k.cost) + '</td><td>' + tags + '</td></tr>';
    }).join('');
    if (!candRows) candRows = '<tr><td colspan="4" style="color:var(--danger)">没有任何合法模板覆盖这对关系</td></tr>';

    return '<div class="cover-row ' + (c.covered ? 'is-covered' : 'is-missing') + '" id="req-row-' + c.index + '">' +
      '<button class="cover-head" type="button" data-act="toggle-req" data-i="' + c.index +
        '" aria-expanded="' + open + '">' +
        '<span class="req-index">第 ' + (c.index + 1) + ' 对</span>' +
        '<span class="req-pair">' + esc(c.pair[0]) + '<span class="arrow">→</span>' + esc(c.pair[1]) + '</span>' +
        '<span class="cover-state">' +
          c.coveredBy.map(function (id) { return '<span class="mini-id">#' + id + '</span>'; }).join('') +
          '<span class="status-badge ' + (c.covered ? 'ok' : 'bad') + '">' +
            (c.covered ? ICON.check + ' 已覆盖' : ICON.x + ' 未覆盖') + '</span>' +
          '<span class="chev">' + ICON.chevron + '</span>' +
        '</span>' +
      '</button>' +
      '<div class="cover-detail" ' + (open ? '' : 'hidden') + '>' +
        '<div class="detail-hint">方向固定：仅当模板的发起组含「' + esc(c.pair[0]) +
          '」且接收组含「' + esc(c.pair[1]) + '」时才算覆盖。可覆盖该对的全部合法模板：</div>' +
        '<div class="cand-table-wrap"><table class="data-table"><thead><tr>' +
          '<th>模板</th><th>槽位</th><th>代价</th><th>状态</th>' +
        '</tr></thead><tbody>' + candRows + '</tbody></table></div>' +
      '</div>' +
    '</div>';
  }

  function emittedTable(emitted) {
    var rows = emitted.map(function (rec) {
      return '<tr><td class="pair-cell">' + esc(rec.from) + ' → ' + esc(rec.to) + '</td>' +
        '<td>' + (rec.allowed ? '<span class="tag-yes">✓ 许可表内</span>' : '<span class="tag-no">✕ 表外</span>') + '</td>' +
        '<td>' + (rec.requiredIndexes.length ? rec.requiredIndexes.map(function (i) { return '第' + (i + 1) + '对'; }).join('、') : '—') + '</td>' +
        '<td><div class="emit-chips">' + rec.emitters.map(function (e) {
          return '<span class="mini-id" title="槽位 ' + e.slot + '">' + e.id + '@槽' + e.slot + '</span>';
        }).join('') + '</div></td></tr>';
    }).join('');
    return '<div class="data-table-wrap"><table class="data-table pair-table"><thead><tr>' +
      '<th>通知对（发起 → 接收）</th><th>许可表</th><th>对应必报</th><th>发出通道</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function renderOptimal(r) {
    var sol = r.solution;
    var slotCount = new Set(sol.templates.map(function (t) { return t.slot; })).size;
    var seq = sol.sequence.map(function (id) { return '<span class="seq-chip">#' + id + '</span>'; }).join('');
    var html =
      '<div class="result-banner banner-ok">' +
        '<span class="banner-icon">' + ICON.checkCircle + '</span>' +
        '<div style="min-width:0">' +
          '<h2>精确配置已求得：启用 ' + sol.channelCount + ' 条通道</h2>' +
          '<p>全部 ' + r.config.required.length + ' 对必报关系均被覆盖，所有上报对都在许可表内，每槽至多一份模板。' +
            '该方案按「通道数 → 总代价 → 升序编号序列」为全局最优' +
            (r.lockedIds.length ? '；其中锁定模板 ' + r.lockedIds.map(function (i) { return '#' + i; }).join('、') + ' 已强制纳入' : '') + '。</p>' +
        '</div>' +
      '</div>' +
      '<div class="metrics">' +
        '<div class="metric"><div class="m-label">' + ICON.layers + ' 启用通道数 · 第一目标</div>' +
          '<div class="m-value accent">' + sol.channelCount + '</div>' +
          '<div class="m-note">占用 ' + slotCount + ' 个槽位（共 ' + r.config.slotIds.length + ' 个有模板的槽）</div></div>' +
        '<div class="metric"><div class="m-label">总代价 · 第二目标</div>' +
          '<div class="m-value">' + fmtCost(sol.totalCost) + '</div>' +
          '<div class="m-note">所选模板 cost 之和</div></div>' +
        '<div class="metric"><div class="m-label">升序模板编号序列 · 第三目标</div>' +
          '<div class="seq-chips">' + seq + '</div>' +
          '<div class="m-note">同数量同代价时字典序最小</div></div>' +
      '</div>' +
      '<h3 class="block-title">启用通道（' + sol.templates.length + '）</h3>' +
      '<div class="channel-grid">' + sol.templates.map(channelCard).join('') + '</div>' +
      '<div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">' +
        '<button class="btn btn-sm" type="button" data-act="copy-json">' + ICON.copy + ' 复制配置 JSON</button>' +
      '</div>' +
      '<h3 class="block-title">必报关系覆盖明细（点击每一行展开候选通道）</h3>' +
      '<div class="cover-list">' + sol.coverage.map(coverRow).join('') + '</div>' +
      '<details class="collapse" style="margin-top:16px">' +
        '<summary>所选通道实际发出的全部通知对（' + sol.emitted.length + ' 对，含非必报但许可内的接触）' +
          '<span class="chev">' + ICON.chevron + '</span></summary>' +
        '<div class="collapse-body">' + emittedTable(sol.emitted) + '</div>' +
      '</details>';
    document.getElementById('resultBody').innerHTML = html;
  }

  function renderConflict(r) {
    var cards = r.conflicts.map(function (c) {
      var btnIds = c.unlockIds || c.ids;
      var buttons = btnIds.map(function (id) {
        return '<button class="btn btn-sm btn-danger-soft" type="button" data-act="unlock" data-id="' + id + '">' +
          ICON.unlock + ' 解除 #' + id + ' 锁定</button>';
      }).join('');
      return '<div class="issue-card">' +
        '<div class="issue-title">' + ICON.alert + '<span>' + esc(c.title) + '</span></div>' +
        '<div class="issue-msg">' + esc(c.message) + '</div>' +
        '<div class="issue-actions">' + buttons + '</div>' +
      '</div>';
    }).join('');
    document.getElementById('resultBody').innerHTML =
      '<div class="result-banner banner-conflict">' +
        '<span class="banner-icon">' + ICON.alert + '</span>' +
        '<div style="min-width:0"><h2>存在 ' + r.conflicts.length + ' 项锁定冲突，暂不求解</h2>' +
        '<p>锁定表示强制启用。下列锁定条件本身违反槽位互斥或许可表约束；每条都给出了原因，点击按钮解除对应锁定后会立即重新求解。</p></div>' +
      '</div>' +
      '<div class="issue-list">' + cards + '</div>';
  }

  function diagBadge(status) {
    if (status === 'no-channel') return '<span class="status-badge bad">' + ICON.x + '无可用通道</span>';
    if (status === 'slot-contention') return '<span class="status-badge warn">' + ICON.warn + '槽位互斥</span>';
    return '<span class="status-badge ok">' + ICON.check + '努力方案已覆盖</span>';
  }

  function renderUnsat(r) {
    var d = r.diagnosis;
    var items = d.pairDiagnosis.map(function (p) {
      var cands = p.candidates.map(function (c) {
        var suffix = (c.locked ? ' · 已锁定' : '') + (c.inEffort ? ' · 最大覆盖方案选用' : '');
        return '<span class="cand-chip">#' + c.id + ' · 槽' + c.slot + ' · 代价' + fmtCost(c.cost) + esc(suffix) + '</span>';
      }).join('') || '<span class="cand-chip">无合法候选模板</span>';
      return '<div class="diag-item" id="diag-row-' + p.index + '">' +
        '<div class="diag-head">' +
          '<span class="req-index" style="width:auto">第 ' + (p.index + 1) + ' 对</span>' +
          '<span class="diag-pair">' + esc(p.pair[0]) + ' → ' + esc(p.pair[1]) + '</span>' +
          (p.inAllowed ? '<span class="status-badge muted">在许可表内</span>'
                       : '<span class="status-badge bad">不在许可表</span>') +
          diagBadge(p.status) +
        '</div>' +
        '<ul class="diag-reasons">' + p.reasons.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' +
        '<div class="diag-cands">' + cands + '</div>' +
      '</div>';
    }).join('');

    var effortHtml = '';
    if (d.effort) {
      var e = d.effort;
      effortHtml = '<h3 class="block-title">最大覆盖努力方案（非可行解，仅用于定位冲突）</h3>' +
        '<div class="metric" style="margin-bottom:12px">' +
          '<div class="m-label">尽量覆盖</div>' +
          '<div class="m-value" style="font-size:20px">' + d.coveredCount + ' / ' + d.requiredCount + ' 对必报</div>' +
          '<div class="m-note">序列 ' + e.sequence.map(function (i) { return '#' + i; }).join(' ') +
            ' · 通道 ' + e.channelCount + ' · 代价 ' + fmtCost(e.totalCost) + '</div>' +
        '</div>' +
        '<div class="channel-grid">' + e.templates.map(channelCard).join('') + '</div>';
    }

    document.getElementById('resultBody').innerHTML =
      '<div class="result-banner banner-unsat">' +
        '<span class="banner-icon">' + ICON.warn + '</span>' +
        '<div style="min-width:0"><h2>当前约束下没有可行配置</h2>' +
        '<p>锁定条件没有冲突，但无法同时覆盖全部 ' + d.requiredCount + ' 对必报关系。' +
          '下面逐对说明原因：是缺少合法通道、关系不在许可表，还是槽位互斥导致无法同选。' +
          '可调整锁定、更换/补充模板或放宽必报后重新导入。</p></div>' +
      '</div>' +
      '<div class="diag-list">' + items + '</div>' + effortHtml;
  }

  function renderResult() {
    var r = state.result;
    if (!r) return;
    if (r.status === 'optimal') renderOptimal(r);
    else if (r.status === 'lock-conflict') renderConflict(r);
    else renderUnsat(r);
  }

  /* ---------------- 槽位机架 ---------------- */
  function renderRack() {
    var c = state.config;
    var slots = [];
    for (var s = 0; s < CS.MAX_SLOTS; s++) slots.push(s);
    c.slotIds.forEach(function (s) { if (s >= CS.MAX_SLOTS) slots.push(s); });

    var cellHtml = slots.map(function (slot) {
      var cls = 'rack-cell';
      var pick = '<span class="rack-pick">空槽</span>';
      var title = '槽位 ' + slot + '：点击筛选该槽模板';
      var r = state.result;

      if (r && r.status === 'optimal') {
        var id = r.solution.slotAssignment.get(slot);
        if (id != null) {
          var t = c.tplById.get(id);
          var locked = state.locked.has(id);
          cls += locked ? ' is-locked' : ' is-selected';
          pick = '<span class="rack-pick">#' + id + '</span>' +
            '<span style="font-size:10px;color:var(--ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
            esc(t.from[0]) + '→' + esc(t.to[0]) + '</span>';
          title = '槽位 ' + slot + ' 最优选用 #' + id + '（' + t.from.join('/') + '→' + t.to.join('/') + '）';
        }
      } else if (r && r.status === 'lock-conflict') {
        var lockedHere = c.templates.filter(function (t) { return t.slot === slot && state.locked.has(t.id); });
        if (lockedHere.length >= 2) {
          cls += ' is-conflict';
          pick = '<span class="rack-pick">' + lockedHere.map(function (t) { return '#' + t.id; }).join(' / ') + '</span>';
          title = '槽位 ' + slot + ' 锁定冲突：' + lockedHere.map(function (t) { return '#' + t.id; }).join('、');
        } else if (lockedHere.length === 1) {
          cls += ' is-locked';
          pick = '<span class="rack-pick">#' + lockedHere[0].id + '</span>';
          title = '槽位 ' + slot + ' 锁定 #' + lockedHere[0].id;
        }
      } else if (r && r.status === 'unsat' && r.diagnosis.effort) {
        var eid = r.diagnosis.effort.slotAssignment.get(slot);
        var lh = c.templates.filter(function (t) { return t.slot === slot && state.locked.has(t.id); });
        if (eid != null) { cls += ' is-effort'; pick = '<span class="rack-pick">#' + eid + '</span>'; }
        if (lh.length === 1) cls += ' is-locked';
      }
      if (slot >= CS.MAX_SLOTS) cls += ' is-extra';

      return '<button type="button" class="' + cls + '" data-act="slot-filter" data-slot="' + slot + '" title="' + esc(title) + '">' +
        '<span class="rack-slot">槽 ' + slot + '</span>' + pick + '</button>';
    }).join('');

    document.getElementById('rackGrid').innerHTML = cellHtml;
    document.getElementById('rackLegend').innerHTML =
      '<span><span class="legend-dot" style="background:var(--accent)"></span>最优选用</span>' +
      '<span><span class="legend-dot" style="background:var(--lock)"></span>用户锁定</span>' +
      '<span><span class="legend-dot" style="background:var(--danger)"></span>同槽锁定冲突</span>' +
      '<span><span class="legend-dot" style="background:var(--warn)"></span>无解时努力方案</span>' +
      '<span><span class="legend-dot" style="background:var(--line-strong)"></span>空槽</span>';
  }

  /* ---------------- 右侧必报 / 许可 ---------------- */
  function renderReqSide() {
    var c = state.config;
    var r = state.result;
    var html = c.required.map(function (p, i) {
      var dotCls = 'muted';
      if (r && r.status === 'optimal') dotCls = r.solution.coverage[i].covered ? 'ok' : 'bad';
      else if (r && r.status === 'unsat') {
        var st = r.diagnosis.pairDiagnosis[i].status;
        dotCls = st === 'no-channel' ? 'bad' : (st === 'slot-contention' ? 'warn' : 'ok');
      }
      return '<button type="button" class="req-item" data-act="goto-req" data-i="' + i + '" ' +
        'title="在结果中展开第 ' + (i + 1) + ' 对的覆盖详情">' +
        '<span class="req-n">R' + (i + 1) + '</span>' +
        '<span class="req-txt">' + esc(p[0]) + ' → ' + esc(p[1]) + '</span>' +
        '<span class="req-state"><span class="state-dot ' + dotCls + '"></span></span>' +
      '</button>';
    }).join('');
    document.getElementById('reqSideList').innerHTML = html || '<div class="empty-state">暂无必报关系</div>';
  }

  function renderAllowed() {
    var list = state.config.allowedPairs;
    document.getElementById('allowedList').innerHTML =
      list.map(function (p) { return '<span class="allow-chip">' + esc(p[0]) + ' → ' + esc(p[1]) + '</span>'; }).join('') ||
      '<span class="detail-hint">许可表为空：任何模板都会因越权而不可用。</span>';
  }

  function renderAlgStats() {
    var el = document.getElementById('algStats');
    var c = state.config;
    if (!c) { el.innerHTML = '<span>等待数据载入…</span>'; return; }
    var lines = [];
    var r = state.result;
    if (r && r.stats) {
      lines.push('<span>必报掩码位：' + r.stats.maskBits + ' bit（状态上限 2^' + r.stats.maskBits + '）</span>');
      lines.push('<span>DP 峰值状态：' + r.stats.dpStatesPeak.toLocaleString() +
        ' · 状态迁移：' + r.stats.transitions.toLocaleString() + '</span>');
    }
    lines.push('<span>规模：' + c.templates.length + ' 模板 / ' + c.slotIds.length +
      ' 槽 / ' + c.required.length + ' 必报</span>');
    el.innerHTML = lines.join('');
  }

  /* ---------------- 模板清单 ---------------- */
  var FILTERS = [
    { f: 'all', label: '全部' },
    { f: 'legal', label: '合法' },
    { f: 'illegal', label: '越权' },
    { f: 'locked', label: '已锁定' }
  ];

  function renderFilterChips(counts) {
    var html = FILTERS.map(function (f) {
      var n = counts[f.f] != null ? '<span class="n">' + counts[f.f] + '</span>' : '';
      return '<button type="button" class="filter-chip' + (state.filter === f.f ? ' active' : '') +
        '" data-act="set-filter" data-f="' + f.f + '">' + f.label + n + '</button>';
    }).join('');
    if (state.filter.indexOf('slot:') === 0) {
      var s = state.filter.slice(5);
      html += '<button type="button" class="filter-chip active" data-act="set-filter" data-f="all" title="清除槽位筛选">槽 ' + s + ' ✕</button>';
    }
    document.getElementById('filterChips').innerHTML = html;
  }

  function templateRow(t) {
    var isLocked = state.locked.has(t.id);
    var open = state.expandedTpls.has(t.id);
    var selectedNow = false, effortNow = false;
    var r = state.result;
    if (r && r.status === 'optimal') selectedNow = r.solution.ids.indexOf(t.id) >= 0;
    if (r && r.status === 'unsat' && r.diagnosis.effort) effortNow = r.diagnosis.effort.ids.indexOf(t.id) >= 0;

    var reqIndexByKey = new Map(state.config.requiredKeys.map(function (k, i) { return [k, i]; }));
    var pairsHtml = t.pairs.map(function (p) {
      var k = CS.pairKey(p[0], p[1]);
      var allowed = state.config.allowedSet.has(k);
      var ri = reqIndexByKey.has(k) ? reqIndexByKey.get(k) : -1;
      return '<div class="pair-line' + (allowed ? '' : ' illegal') + '">' +
        '<span class="pmark" style="color:' + (allowed ? 'var(--ok)' : 'var(--danger)') + '">' +
          (allowed ? ICON.check : ICON.x) + '</span>' +
        '<span class="pflow">' + esc(p[0]) + ' → ' + esc(p[1]) + '</span>' +
        (ri >= 0 ? '<span class="tag-pick">必报第' + (ri + 1) + '对</span>' : '') +
        (!allowed ? '<span class="tag-no">许可表外</span>' : '') +
      '</div>';
    }).join('');

    var metaTags =
      '<span class="slot-chip">槽 ' + t.slot + '</span>' +
      '<span class="cost-chip">代价 <b>' + fmtCost(t.cost) + '</b></span>' +
      (t.mask ? '<span class="status-badge ok">' + ICON.check + '覆盖 ' + popcount(t.mask) + ' 对必报</span>'
              : '<span class="status-badge muted">不覆盖必报</span>') +
      (selectedNow ? '<span class="tag-pick">当前最优选用</span>' : '') +
      (effortNow ? '<span class="tag-effort">最大覆盖努力选用</span>' : '') +
      (isLocked ? '<span class="tag-lock">' + ICON.lockSm + '已锁定</span>' : '');

    var note = '';
    if (!t.legal) {
      note = '<div class="tpl-warn-note">该模板的笛卡尔积含 ' + t.illegal.length +
        ' 对许可表外通知（方向固定，无法只取子集），求解器不会选用它；若锁定它，结果区会列出锁定冲突原因。</div>';
    } else if (selectedNow) {
      note = '<div class="tpl-ok-note">该模板属于当前精确最优配置。</div>';
    }

    return '<div class="tpl-row' + (open ? ' open' : '') + (isLocked ? ' is-locked' : '') +
        (selectedNow ? ' is-selected' : '') + '" role="button" tabindex="0" ' +
        'data-act="toggle-tpl" data-id="' + t.id + '" aria-expanded="' + open + '">' +
      '<button type="button" class="tpl-lock-btn" data-act="toggle-lock" data-id="' + t.id + '" ' +
        'aria-pressed="' + isLocked + '" title="' + (isLocked ? '解除锁定' : '锁定为强制启用') + '" ' +
        'aria-label="' + (isLocked ? '解除模板 #' + t.id + ' 的锁定' : '锁定模板 #' + t.id) + '">' +
        (isLocked ? ICON.lock : ICON.unlock) + '</button>' +
      '<div class="tpl-main">' +
        '<div class="tpl-line1">' +
          '<span class="tpl-id">#' + t.id + '</span>' +
          '<span class="slot-chip">槽 ' + t.slot + '</span>' +
          (t.legal ? '<span class="status-badge ok">合法</span>' : '<span class="status-badge bad">越权 ' + t.illegal.length + ' 对</span>') +
          (isLocked ? '<span class="lock-tag">' + ICON.lockSm + '锁定</span>' : '') +
          '<span class="cost-chip" style="margin-left:0">cost ' + fmtCost(t.cost) + '</span>' +
        '</div>' +
        '<div class="tpl-flow">' +
          t.from.map(function (x) { return '<span class="type-chip from">' + esc(x) + '</span>'; }).join('') +
          '<span class="flow-arrow">→</span>' +
          t.to.map(function (x) { return '<span class="type-chip to">' + esc(x) + '</span>'; }).join('') +
        '</div>' +
      '</div>' +
      '<span class="chev" style="align-self:center;color:var(--ink-3)">' + ICON.chevron + '</span>' +
      '<div class="tpl-detail"><div class="tpl-detail-inner">' +
        '<div class="tpl-detail-grid">' + pairsHtml + '</div>' +
        '<div class="tpl-detail-meta">' + metaTags + '</div>' +
        note +
      '</div></div>' +
    '</div>';
  }

  function renderTemplates() {
    var c = state.config;
    var counts = { all: c.templates.length, legal: 0, illegal: 0, locked: state.locked.size };
    c.templates.forEach(function (t) { if (t.legal) counts.legal++; else counts.illegal++; });
    renderFilterChips(counts);

    var list = c.templates.slice().sort(function (a, b) { return a.id - b.id; });
    var f = state.filter;
    if (f === 'legal') list = list.filter(function (t) { return t.legal; });
    else if (f === 'illegal') list = list.filter(function (t) { return !t.legal; });
    else if (f === 'locked') list = list.filter(function (t) { return state.locked.has(t.id); });
    else if (f.indexOf('slot:') === 0) {
      var slot = parseInt(f.slice(5), 10);
      list = list.filter(function (t) { return t.slot === slot; });
    }
    var q = state.search.trim().toLowerCase();
    if (q) {
      list = list.filter(function (t) {
        if (String(t.id).indexOf(q) >= 0 || String(t.slot).indexOf(q) >= 0) return true;
        return t.from.concat(t.to).some(function (x) { return x.toLowerCase().indexOf(q) >= 0; });
      });
    }

    document.getElementById('tplCount').textContent = '显示 ' + list.length + ' / ' + c.templates.length + ' 份';
    var listEl = document.getElementById('tplList');
    if (!list.length) {
      listEl.innerHTML = '<div class="empty-state"><span class="big">▦</span>没有符合当前筛选/搜索的模板</div>';
      return;
    }
    listEl.innerHTML = list.map(templateRow).join('');
  }

  /* ---------------- 主题 ---------------- */
  function effectiveDark() {
    var explicit = document.documentElement.dataset.theme;
    if (explicit === 'dark') return true;
    if (explicit === 'light') return false;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function renderThemeButton() {
    var btn = document.getElementById('themeBtn');
    var dark = effectiveDark();
    btn.innerHTML = dark ? ICON.sun : ICON.moon;
    btn.title = dark ? '切换到浅色主题' : '切换到深色主题';
    btn.setAttribute('aria-label', btn.title);
  }
  function toggleTheme() {
    var next = effectiveDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('cc-theme', next); } catch (e) { /* 忽略 */ }
    renderThemeButton();
  }

  /* ---------------- 导出 / 复制 ---------------- */
  function resultJsonText() {
    var obj = CS.exportConfig(state.result);
    return obj ? JSON.stringify(obj, null, 2) : '';
  }
  function copyResult() {
    var text = resultJsonText();
    if (!text) { toast('当前没有可导出的最优配置'); return; }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('配置 JSON 已复制'); }
      catch (e) { toast('复制失败，请用“导出配置”下载'); }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('配置 JSON 已复制到剪贴板'); }, fallback);
    } else fallback();
  }
  function exportResult() {
    var text = resultJsonText();
    if (!text) { toast('当前没有可导出的最优配置'); return; }
    try {
      var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'collision-channel-config.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      toast('已生成 collision-channel-config.json');
    } catch (e) {
      copyResult();
    }
  }

  /* ---------------- 弹窗 / 拖放 ---------------- */
  var pasteOverlay = document.getElementById('pasteOverlay');
  function openPaste() {
    pasteOverlay.hidden = false;
    document.getElementById('pasteError').hidden = true;
    var ta = document.getElementById('pasteText');
    setTimeout(function () { ta.focus(); }, 30);
  }
  function closePaste() { pasteOverlay.hidden = true; }
  function submitPaste() {
    var text = document.getElementById('pasteText').value;
    var errEl = document.getElementById('pasteError');
    var raw;
    try { raw = JSON.parse(text); }
    catch (e) {
      errEl.hidden = false;
      errEl.textContent = 'JSON 解析失败：' + e.message;
      return;
    }
    if (applyRaw(raw, '粘贴的 JSON')) {
      closePaste();
      document.getElementById('pasteText').value = '';
      toast('已导入并完成精确求解');
    } else {
      errEl.hidden = false;
      errEl.textContent = '数据结构校验未通过，请查看页面顶部的错误清单。';
    }
  }

  var dragDepth = 0;
  var dropOverlay = document.getElementById('dropOverlay');
  function bindDragDrop() {
    window.addEventListener('dragenter', function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') < 0) return;
      e.preventDefault();
      dragDepth++;
      dropOverlay.hidden = false;
    });
    window.addEventListener('dragover', function (e) {
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0) e.preventDefault();
    });
    window.addEventListener('dragleave', function (e) {
      if (e.relatedTarget === null) { dragDepth = 0; dropOverlay.hidden = true; return; }
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dropOverlay.hidden = true;
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
      dragDepth = 0;
      dropOverlay.hidden = true;
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) readFile(file);
    });
  }

  /* ---------------- 事件委托 ---------------- */
  function handleAction(el) {
    var act = el.getAttribute('data-act');
    var id = el.getAttribute('data-id');
    switch (act) {
      case 'toggle-lock': {
        var nid = Number(id);
        state.focusLockId = nid;
        if (state.locked.has(nid)) state.locked.delete(nid);
        else state.locked.add(nid);
        recompile();
        break;
      }
      case 'unlock': {
        var uid = Number(id);
        state.locked.delete(uid);
        recompile();
        toast('已解除 #' + uid + ' 锁定');
        break;
      }
      case 'unlock-all':
        state.locked.clear();
        recompile();
        toast('已解除全部锁定');
        break;
      case 'toggle-tpl': {
        var tid = Number(id);
        if (state.expandedTpls.has(tid)) state.expandedTpls.delete(tid);
        else state.expandedTpls.add(tid);
        renderTemplates();
        break;
      }
      case 'toggle-req': {
        var ri = Number(el.getAttribute('data-i'));
        if (state.expandedReqs.has(ri)) state.expandedReqs.delete(ri);
        else state.expandedReqs.add(ri);
        renderResult();
        break;
      }
      case 'goto-req': {
        var gi = Number(el.getAttribute('data-i'));
        state.expandedReqs.add(gi);
        renderResult();
        var target = document.getElementById('req-row-' + gi) || document.getElementById('diag-row-' + gi) ||
          document.getElementById('resultCard');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        break;
      }
      case 'slot-filter':
        state.filter = 'slot:' + el.getAttribute('data-slot');
        renderTemplates();
        document.getElementById('tplCardTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
        break;
      case 'set-filter':
        state.filter = el.getAttribute('data-f');
        renderTemplates();
        break;
      case 'theme': toggleTheme(); break;
      case 'paste-open': openPaste(); break;
      case 'paste-cancel': closePaste(); break;
      case 'paste-submit': submitPaste(); break;
      case 'import-btn': document.getElementById('fileInput').click(); break;
      case 'export-btn': exportResult(); break;
      case 'copy-json': copyResult(); break;
      case 'dismiss-import-error': document.getElementById('importErrorSlot').innerHTML = ''; break;
    }
  }

  function bindEvents() {
    document.addEventListener('click', function (e) {
      // 模板展开详情区内的点击（选择文本等）不触发行折叠。
      if (e.target.closest && e.target.closest('.tpl-detail')) return;
      var el = e.target.closest ? e.target.closest('[data-act]') : null;
      if (el) handleAction(el);
    });
    // 行作为键盘可操作元素
    document.addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.getAttribute &&
          e.target.getAttribute('role') === 'button' && e.target.hasAttribute('data-act')) {
        e.preventDefault();
        handleAction(e.target);
      }
      if (e.key === 'Escape' && !pasteOverlay.hidden) closePaste();
    });
    document.getElementById('fileInput').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      readFile(file);
      e.target.value = '';
    });
    document.getElementById('tplSearch').addEventListener('input', function (e) {
      state.search = e.target.value || '';
      renderTemplates();
    });
    document.getElementById('themeBtn').addEventListener('click', toggleTheme);
    document.getElementById('pasteBtn').addEventListener('click', openPaste);
    document.getElementById('pasteCancel').addEventListener('click', closePaste);
    document.getElementById('pasteSubmit').addEventListener('click', submitPaste);
    document.getElementById('importBtn').addEventListener('click', function () {
      document.getElementById('fileInput').click();
    });
    document.getElementById('exportBtn').addEventListener('click', exportResult);
    document.getElementById('unlockAllBtn').addEventListener('click', function () {
      state.locked.clear();
      recompile();
      toast('已解除全部锁定');
    });
    pasteOverlay.addEventListener('click', function (e) {
      if (e.target === pasteOverlay) closePaste();
    });
    bindDragDrop();
  }

  /* ---------------- 启动：优先 fetch 仓库样例，失败用内置副本 ---------------- */
  function boot() {
    bindEvents();
    renderThemeButton();
    if (window.fetch) {
      fetch('samples/collision-channels.json', { cache: 'no-store' })
        .then(function (resp) {
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          return resp.json();
        })
        .then(function (raw) { applyRaw(raw, 'samples/collision-channels.json'); })
        .catch(function () { applyRaw(EMBEDDED_SAMPLE, 'samples/collision-channels.json', { embedded: true }); });
    } else {
      applyRaw(EMBEDDED_SAMPLE, 'samples/collision-channels.json', { embedded: true });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
