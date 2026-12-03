/*
 * break-splice-ledger / app.js
 * 页面控制器：状态、时间轴 SVG 渲染与点查、台账交互、导入导出。
 * 依赖 js/engine.js 的全局 BreakSplice（BS）与 js/sample-data.js 的内置小样。
 */
(function () {
  'use strict';
  var BS = window.BreakSplice;
  if (!BS) { console.error('BreakSplice engine failed to load'); return; }

  /* ---------------- 12 活动配色（与引擎掩码位一一对应） ---------------- */
  var CAMP_PALETTE = [
    '#e63946', '#f4a261', '#e9c46a', '#2a9d8f',
    '#2f5bea', '#8338ec', '#06a77d', '#ff006e',
    '#3a86ff', '#fb5607', '#8ac926', '#00b4d8'
  ];
  function campColor(c) { return CAMP_PALETTE[((c % 12) + 12) % 12] || '#888'; }
  function contrastText(hex) {
    var h = String(hex).replace('#', '');
    if (h.length === 3) h = h.split('').map(function (x) { return x + x; }).join('');
    var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    var lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.62 ? '#141a28' : '#ffffff';
  }
  function campChip(c) {
    var col = campColor(c);
    return '<span class="camp-chip" style="background:' + col + ';color:' + contrastText(col) + '">活动 ' + c + '</span>';
  }

  /* ---------------- DOM 小工具 ---------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function el(tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  /* ---------------- 应用状态 ---------------- */
  var app = {
    raw: null,
    sourceName: '',
    v: null,          // Validation
    result: null,     // SolveResult
    handoff: null,
    state: { required: {}, locks: [] },
    view: { mode: 'full' }, // full | window {start,end}
    inspectTick: null,
    selectedKey: null,
    geo: null,
    toastTimer: null
  };

  /* ---------------- Toast / Modal ---------------- */
  function toast(msg, kind) {
    var t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (kind === 'err' ? ' err' : '');
    t.hidden = false;
    clearTimeout(app.toastTimer);
    app.toastTimer = setTimeout(function () { t.hidden = true; }, 2800);
  }
  function openModal(id) { $(id).hidden = false; }
  function closeModal(id) { $(id).hidden = true; }

  /* ---------------- 载入 / 导入 ---------------- */
  function initStateFromPlan(raw) {
    var required = {};
    (raw.breaks || []).forEach(function (br) {
      required[BS ? keyOf(br.id) : String(br.id)] = !!br.required;
    });
    app.state = { required: required, locks: [] };
    app.view = { mode: 'full' };
    app.inspectTick = null;
    app.selectedKey = null;
  }
  function keyOf(id) { return typeof id === 'number' ? 'n:' + id : 's:' + String(id); }

  function loadPlanObject(obj, name) {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('JSON 根节点必须是对象');
    }
    app.raw = obj;
    app.sourceName = name || '导入 JSON';
    initStateFromPlan(obj);
    recompute();
    toast('已载入「' + app.sourceName + '」：' + app.v.breakCount + ' 个插播点 / ' + app.v.optionCount + ' 个选项',
      app.v.ok ? 'ok' : 'err');
  }

  function applyJsonText(text) {
    var obj;
    try { obj = JSON.parse(text); }
    catch (e) { return { ok: false, error: 'JSON 解析失败：' + e.message }; }
    try {
      loadPlanObject(obj, '粘贴编辑的 JSON');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  function readFileText(file) {
    if (file.text) return file.text();
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsText(file);
    });
  }

  function importFile(file) {
    if (!file) return;
    readFileText(file).then(function (text) {
      var r = applyJsonText(text);
      if (!r.ok) { toast('导入失败：' + r.error, 'err'); }
    }).catch(function (e) { toast('读取文件失败：' + e.message, 'err'); });
  }

  /* ---------------- 重新编排与各面板渲染 ---------------- */
  function recompute() {
    var ev = BS.evaluate(app.raw, app.state);
    app.v = ev.validation;
    app.result = ev.result;
    app.handoff = ev.handoff;
    renderStatus();
    renderDiagnosis();
    renderValidation();
    renderLedger();
    renderTimeline();
    renderInspectPanel();
    var pf = $('perfFoot');
    if (pf && app.result) {
      pf.textContent = '本次编排求解 ' + app.result.solveMs.toFixed(1) + ' ms（状态访问 ' +
        (app.result.states || 0) + '）· 预算 8000 ms';
    }
  }

  function renderStatus() {
    var v = app.v, r = app.result;
    $('chipBreaks').textContent = '插播点 ' + v.breakCount + ' / 上限 120';
    $('chipOptions').textContent = '选项 ' + v.optionCount + ' / 上限 600';
    $('chipCampaigns').textContent = '活动 12 类（0–11）';
    $('chipScale').textContent = '刻度 90kHz · 0–10¹²';
    var banner = $('solveBanner');
    var txt = banner.querySelector('.banner-text');
    banner.dataset.status = 'idle';
    if (!r) { txt.textContent = '尚未载入计划'; return; }
    if (r.status === 'optimal') {
      banner.dataset.status = 'optimal';
      var invalidN = BS.collectInvalidOptionIds(v).length;
      txt.textContent = '编排可行：最高总分 ' + r.score +
        ' · 播出序列 [' + r.sequence.join(', ') + ']' +
        ' · ' + r.selected.length + ' 段中选 · 求解 ' + r.solveMs.toFixed(1) + ' ms' +
        (invalidN ? ' · ' + invalidN + ' 个候选不合法已排除' : ' · 候选全部合法');
    } else {
      var cls = r.diagnosis ? r.diagnosis.classification : 'global-conflict';
      banner.dataset.status = cls === 'candidate-invalid' ? 'invalid' : 'conflict';
      if (cls === 'candidate-invalid') {
        txt.textContent = '找不到方案 · 候选本身不合法：必播/锁定点依赖的候选未通过结构校验（见红色清单与台账）';
      } else {
        txt.textContent = '找不到方案 · 全片冲突：候选均合法，但区间不可重叠 / 活动唯一 / 必播锁定无法同时满足';
      }
    }
  }

  function renderDiagnosis() {
    var box = $('diagnosisBody');
    var r = app.result, v = app.v;
    var hardReq = 0, lockN = app.state.locks.length;
    v.breaks.forEach(function (br) {
      var val = app.state.required[br.key];
      if (val != null ? !!val : !!br.required) hardReq++;
    });
    var html = '<div class="diag-constraints">' +
      '<span class="chip">必播点 ' + hardReq + '</span>' +
      '<span class="chip">锁定选项 ' + lockN + '</span>' +
      '<span class="chip">合法候选 ' + (v.optionCount - BS.collectInvalidOptionIds(v).length) + '/' + v.optionCount + '</span>' +
      '</div>';

    if (r.status === 'optimal') {
      var seqChips = r.sequence.map(function (id, i) {
        var opt = v.optionById.get(keyOf(id));
        var c = opt ? (opt.campaigns[0] != null ? opt.campaigns[0] : 0) : 0;
        var col = campColor(c);
        return (i ? '<span class="seq-arrow">→</span>' : '') +
          '<span class="seq-id" style="background:' + col + ';color:' + contrastText(col) + '" title="选项 #' + esc(id) + '">' + esc(id) + '</span>';
      }).join('');
      html += '<div class="solution-summary">' +
        '<div><span class="ss-score">' + r.score + '</span> <span class="ss-label">最高总分</span></div>' +
        '<div class="ss-seq">' + seqChips + '</div>' +
        '<div class="ss-meta">播出顺序选项编号序列（字典序最小平局）· 求解 ' + r.solveMs.toFixed(1) + ' ms</div>' +
        '</div>';
      // 中选明细
      html += '<div class="diag-items">';
      r.selected.forEach(function (o) {
        html += '<div class="diag-item"><span class="diag-kind">选项 #' + esc(o.id) + '</span>' +
          '插播点 #' + esc(o.breakId) + ' · 区间 [' + o.start + ',' + o.end + ') · ' + o.score + ' 分 · ' +
          o.clips.map(function (c) { return '素材' + c.assetId + ' [' + c.sourceIn + ',' + c.sourceOut + ')→活动' + c.campaign; }).join('；') +
          '</div>';
      });
      html += '</div>';
    } else if (r.diagnosis) {
      var d = r.diagnosis;
      html += '<div class="diag-banner ' + (d.classification === 'candidate-invalid' ? 'invalid' : 'conflict') + '">' +
        (d.classification === 'candidate-invalid' ? '候选本身不合法（CANDIDATE INVALID）' : '全片冲突（GLOBAL CONFLICT）') + '</div>';
      html += '<div class="diag-items">';
      d.items.forEach(function (it) {
        var kind = it.kind || it.code || 'item';
        html += '<div class="diag-item kind-' + esc(kind) + '"><span class="diag-kind">' + esc(diagKindLabel(kind)) + '</span>' + esc(it.message || it.text || '') + '</div>';
      });
      html += '</div>';
    }
    box.innerHTML = html;
  }

  function diagKindLabel(k) {
    return ({
      'interval-overlap': '区间重叠',
      'campaign-clash': '活动重复',
      'locked-invalid': '锁定候选非法',
      'required-no-valid-option': '必播无合法候选',
      'state-error': '状态矛盾',
      'combination-conflict': '组合冲突',
      'LOCK_OPTION_MISSING': '锁定缺失',
      'LOCK_SAME_BREAK_MULTIPLE': '同点多锁'
    })[k] || '诊断';
  }

  function renderValidation() {
    var list = $('validationList');
    var badge = $('validCount');
    var invalidIds = BS.collectInvalidOptionIds(app.v);
    var errs = app.v.errors, warns = app.v.warnings;
    badge.textContent = invalidIds.length ? (invalidIds.length + ' 个候选不合法') : '全部合法';
    badge.className = 'count-badge ' + (invalidIds.length ? 'has-err' : 'all-ok');
    var html = '';
    if (!errs.length && !warns.length) {
      html = '<div class="issue-ok">✓ 计划结构与全部 ' + app.v.optionCount + ' 个候选均通过校验：区间含点且对齐切点、素材段落在可切边界、合成等长、活动编号与选项内去重正确。</div>';
    } else {
      errs.forEach(function (it) { html += issueHtml(it, 'error'); });
      warns.forEach(function (it) { html += issueHtml(it, 'warning'); });
    }
    list.innerHTML = html;
  }
  function issueHtml(it, level) {
    var locate = it.optionId != null ?
      '<button class="btn small locate-btn" data-locate-opt="' + esc(keyOf(it.optionId)) + '">定位</button>' : '';
    return '<div class="issue ' + level + '" data-code="' + esc(it.code) + '">' +
      '<span class="issue-code">' + esc(it.code) + '</span>' +
      '<span class="issue-text">' + esc(it.text) + (it.missing ? '（' + esc(it.missing) + '）' : '') + '</span>' +
      locate + '</div>';
  }

  /* ---------------- 台账渲染 ---------------- */
  function isOptionSelected(opt) {
    return app.result && app.result.status === 'optimal' &&
      app.result.sequence.some(function (id) { return BS.cmpOptionId(id, opt.id) === 0; });
  }
  function isOptionLocked(opt) {
    return app.state.locks.some(function (id) { return BS.cmpOptionId(id, opt.id) === 0; });
  }
  function breakEffectiveRequired(br) {
    var v = app.state.required[br.key];
    return v != null ? !!v : !!br.required;
  }

  function renderLedger() {
    var ledger = $('ledger');
    var onlyProblem = $('hideInvalid').checked;
    var html = '';
    var breaks = app.v.breaks.slice().sort(function (a, b) {
      if (a.cue !== null && b.cue !== null && a.cue !== b.cue && a.cue !== b.cue) return a.cue - b.cue;
      return BS.cmpOptionId(a.id, b.id);
    });
    if (!breaks.length) { ledger.innerHTML = '<div class="ledger-empty">计划中没有插播点</div>'; return; }

    breaks.forEach(function (br) {
      var req = breakEffectiveRequired(br);
      var lockedOpt = br.options.find(isOptionLocked) || null;
      var selectedOpt = br.options.find(isOptionSelected) || null;
      var visibleOpts = br.options;
      var hiddenN = 0;
      if (onlyProblem) {
        visibleOpts = br.options.filter(function (o) {
          return !o.valid || isOptionSelected(o) || isOptionLocked(o) || app.selectedKey === o.key;
        });
        hiddenN = br.options.length - visibleOpts.length;
      }
      var statusHtml;
      if (lockedOpt) statusHtml = '<span class="b-status lock">🔒 锁定 #' + esc(lockedOpt.id) + '</span>';
      else if (selectedOpt) statusHtml = '<span class="b-status sel">✓ 中选 #' + esc(selectedOpt.id) + '</span>';
      else if (req && app.result.status === 'infeasible') statusHtml = '<span class="b-status bad">必播未满足</span>';
      else if (req) statusHtml = '<span class="b-status none">必播 · 待编排</span>';
      else statusHtml = '<span class="b-status none">可选</span>';

      html += '<section class="break-card" data-break-key="' + esc(br.key) + '" data-hard="' + (req || lockedOpt ? 'true' : 'false') + '">';
      html += '<header class="break-head">' +
        '<span class="b-id">插播点 #' + esc(br.id) + '</span>' +
        '<span class="b-cue">cue ' + esc(br.cue == null ? '?' : br.cue) + (br.cue != null ? ' · ' + BS.formatTimecode(br.cue) : '') + '</span>' +
        '<label class="req-switch"><input type="checkbox" data-action="req" data-break-key="' + esc(br.key) + '"' +
          (req ? ' checked' : '') + '> 必播</label>' +
        statusHtml +
        '</header><div class="opt-list">';

      visibleOpts.forEach(function (opt) {
        html += optionRowHtml(opt);
      });
      if (hiddenN > 0) html += '<div class="opt-meta" style="padding:6px 14px">已按筛选隐藏 ' + hiddenN + ' 个合法且未中选的选项</div>';
      if (!visibleOpts.length) html += '<div class="opt-meta" style="padding:8px 14px">该插播点没有符合筛选条件的选项</div>';
      html += '</div></section>';
    });
    ledger.innerHTML = html;
  }

  function optionRowHtml(opt) {
    var selected = isOptionSelected(opt);
    var locked = isOptionLocked(opt);
    var cls = 'opt-row' +
      (selected ? ' is-selected' : '') +
      (locked ? ' is-locked' : '') +
      (!opt.valid ? ' is-invalid' : '') +
      (app.selectedKey === opt.key ? ' is-highlight' : '');
    var camps = opt.campaigns.length ? opt.campaigns.map(campChip).join('') :
      (opt.clips.some(function (c) { return c.campaign != null && (c.campaign < 0 || c.campaign > 11); }) ? '<span class="tag tag-invalid">活动编号越界</span>' : '');
    var clips = opt.clips.map(function (c, i) {
      return '<span>素材' + esc(c.assetId) + ' [' + esc(c.sourceIn) + ',' + esc(c.sourceOut) + ')' +
        (c.campaign != null ? ' · 活动' + esc(c.campaign) : '') + '</span>';
    }).join('<span class="clip-sep">→</span>');
    var issues = opt.issues.length ? '<ul class="opt-issues">' +
      opt.issues.map(function (it) { return '<li>' + esc(it.text) + '</li>'; }).join('') + '</ul>' : '';
    var tags = (selected ? '<span class="tag tag-selected">中选</span>' : '') +
      (locked ? '<span class="tag tag-locked">已锁定</span>' : '') +
      (!opt.valid ? '<span class="tag tag-invalid">候选不合法</span>' : '');
    var interval = (opt.start != null && opt.end != null)
      ? '[' + opt.start + ', ' + opt.end + ') · 长度 ' + (opt.end - opt.start) + ' tick'
      : '区间字段缺失或非法';
    return '<article class="' + cls + '" data-option-key="' + esc(opt.key) + '" data-option-id="' + esc(opt.id) + '">' +
      '<button class="lock-btn" type="button" data-action="lock" data-opt-key="' + esc(opt.key) + '" ' +
        'aria-pressed="' + (locked ? 'true' : 'false') + '" title="锁定该选项为硬约束（同一插播点至多一个）">' +
        (locked ? '🔒 已锁定' : '🔓 锁定') + '</button>' +
      '<div class="opt-body">' +
        '<div class="opt-title-line">' +
          '<span class="opt-id">选项 #' + esc(opt.id) + '</span>' +
          '<span class="score-chip">' + (opt.score == null ? '分数非法' : opt.score + ' 分') + '</span>' +
          '<span class="camp-chips">' + camps + '</span>' + tags +
        '</div>' +
        '<div class="opt-meta">' + interval + '</div>' +
        '<div class="opt-clips">' + clips + '</div>' +
        issues +
      '</div></article>';
  }

  /* ---------------- 时间轴 SVG ---------------- */
  var PALETTE = CAMP_PALETTE;

  function currentDomain() {
    var p0 = app.v.programStart, p1 = app.v.programEnd;
    if (app.view.mode === 'window') return [app.view.start, app.view.end];
    if (p0 === null) return [0, 1];
    if (p1 === p0) return [p0 - 1, p1 + 1];
    return [p0, p1];
  }

  function renderTimeline() {
    var svg = $('timelineSvg');
    if (!app.v) { svg.innerHTML = ''; return; }
    var wrap = $('timelineWrap');
    var W = Math.max(wrap.clientWidth || 900, 760);
    var M = { l: 78, r: 26, t: 16, b: 46 };
    var pw = W - M.l - M.r;
    var dom = currentDomain();
    var d0 = dom[0], d1 = dom[1];
    var span = d1 - d0 || 1;
    function x(t) { return M.l + (t - d0) / span * pw; }

    // 候选泳道装箱（贪心区间着色）
    var bars = [];
    app.v.breaks.forEach(function (br) {
      br.options.forEach(function (o) {
        if (o.start == null || o.end == null) return;
        bars.push(o);
      });
    });
    bars.sort(function (a, b) { return a.start - b.start || a.end - b.end || BS.cmpOptionId(a.id, b.id); });
    var laneEnds = [];
    var laneOf = new Map();
    bars.forEach(function (o) {
      var placed = -1;
      for (var i = 0; i < laneEnds.length; i++) {
        if (laneEnds[i] <= o.start) { placed = i; break; }
      }
      if (placed < 0) { placed = laneEnds.length; laneEnds.push(o.end); }
      else laneEnds[placed] = o.end;
      laneOf.set(o.key, placed);
    });
    var laneCount = Math.max(1, laneEnds.length);
    var yTrack = 40, trackH = 52;
    var yCandLabel = 112;
    var yCand0 = 124, laneH = 17, barH = 11;
    var yAxis = yCand0 + laneCount * laneH + 16;
    var H = yAxis + 36;
    app.geo = { W: W, H: H, M: M, pw: pw, d0: d0, d1: d1, x: x };

    var parts = [];
    parts.push('<rect data-bg="1" x="' + M.l + '" y="' + M.t + '" width="' + pw + '" height="' + (yAxis - M.t + 8) + '" fill="transparent"/>');

    // 主切点网格 + 轴刻度
    var cuts = app.v.mainCuts.filter(function (t) { return t >= d0 && t <= d1; });
    var labelEvery = 1;
    if (cuts.length > 1) {
      var minGap = 48;
      for (var i = 1; i < cuts.length; i++) {
        if (x(cuts[i]) - x(cuts[i - 1]) < minGap) { labelEvery = Math.max(labelEvery, Math.ceil(cuts.length / Math.max(1, pw / minGap))); }
      }
    }
    cuts.forEach(function (t, i) {
      var xx = x(t);
      var major = app.v.mainSet && app.v.mainCuts.indexOf(t) === 0 || t === app.v.programEnd;
      parts.push('<line class="tl-grid' + (major ? ' tl-grid-major' : '') + '" x1="' + xx.toFixed(1) + '" y1="' + (yTrack - 6) + '" x2="' + xx.toFixed(1) + '" y2="' + yAxis + '"/>');
      parts.push('<line class="tl-axis" x1="' + xx.toFixed(1) + '" y1="' + yAxis + '" x2="' + xx.toFixed(1) + '" y2="' + (yAxis + 6) + '"/>');
      if (i % labelEvery === 0 || cuts.length <= 8) {
        parts.push('<text class="tl-tick-label" x="' + xx.toFixed(1) + '" y="' + (yAxis + 18) + '" text-anchor="middle">' + esc(t) + '</text>');
      }
    });
    parts.push('<line class="tl-axis" x1="' + M.l + '" y1="' + yAxis + '" x2="' + (W - M.r) + '" y2="' + yAxis + '"/>');
    parts.push('<text class="tl-lane-label" x="10" y="' + (yTrack + trackH / 2 + 4) + '">排期</text>');
    parts.push('<text class="tl-lane-label" x="10" y="' + (yCandLabel + 4) + '">候选</text>');
    parts.push('<text class="tl-lane-label" x="' + M.l + '" y="' + (yCandLabel - 6) + '" style="font-weight:400;fill:var(--text-faint)">全部 ' + bars.length + ' 个选项（按区间装箱；红虚线为不合法候选）</text>');

    // 插播点 cue 标记
    var cueLabelBuckets = {};
    app.v.breaks.forEach(function (br) {
      if (br.cue == null || br.cue < d0 || br.cue > d1) return;
      var xx = x(br.cue);
      parts.push('<path class="tl-cue" d="M' + xx.toFixed(1) + ' 30 L' + (xx - 5) + ' 40 L' + (xx + 5) + ' 40 Z"><title>插播点 #' + esc(br.id) + ' cue=' + br.cue + '</title></path>');
      var bucket = Math.round(xx / 40);
      if (!cueLabelBuckets[bucket]) {
        cueLabelBuckets[bucket] = true;
        parts.push('<text class="tl-cue-label" x="' + xx.toFixed(1) + '" y="26" text-anchor="middle">B' + esc(br.id) + '</text>');
      }
    });

    // 中选排期段（覆盖整节目）
    if (app.result && app.result.status === 'optimal') {
      app.result.segments.forEach(function (s) {
        var sx = x(Math.max(s.start, d0));
        var ex = x(Math.min(s.end, d1));
        var w = Math.max(1, ex - sx);
        if (s.kind === 'program') {
          parts.push('<rect class="tl-seg-prog" data-inspect="1" data-seg="' + s.index + '" x="' + sx.toFixed(1) + '" y="' + yTrack + '" width="' + w.toFixed(1) + '" height="' + trackH + '" rx="6">' +
            '<title>节目原片 [' + s.start + ',' + s.end + ')</title></rect>');
          if (w > 40) parts.push('<text class="tl-seg-label" x="' + (sx + w / 2).toFixed(1) + '" y="' + (yTrack + trackH / 2 + 4) + '" text-anchor="middle" style="fill:var(--text-soft)">节目</text>');
        } else {
          var col = campColor(s.campaign);
          var title = '选项 #' + s.optionId + '（插播点 #' + s.breakId + '）片段' + (s.clipIndex + 1) +
            '：素材' + s.assetId + ' 源 [' + s.sourceStart + ',' + s.sourceEnd + ') 活动' + s.campaign +
            '；节目窗 [' + s.start + ',' + s.end + ')';
          parts.push('<rect class="tl-seg-asset" data-inspect="1" data-seg="' + s.index + '" x="' + sx.toFixed(1) + '" y="' + yTrack + '" width="' + w.toFixed(1) + '" height="' + trackH + '" rx="6" fill="' + col + '">' +
            '<title>' + esc(title) + '</title></rect>');
          if (w > 34) {
            parts.push('<text class="tl-seg-label" x="' + (sx + w / 2).toFixed(1) + '" y="' + (yTrack + trackH / 2 + 4) + '" text-anchor="middle" style="fill:' + contrastText(col) + '">#' + esc(s.optionId) + '</text>');
          }
        }
      });
    } else {
      parts.push('<rect x="' + M.l + '" y="' + yTrack + '" width="' + pw + '" height="' + trackH + '" rx="6" fill="var(--prog-fill)" stroke="var(--border)"/>');
      parts.push('<text x="' + (M.l + pw / 2) + '" y="' + (yTrack + trackH / 2 + 4) + '" text-anchor="middle" class="tl-lane-label" style="fill:var(--text-faint)">当前无可行编排，时间轴仅显示候选区间</text>');
    }

    // 候选条
    bars.forEach(function (o) {
      var lane = laneOf.get(o.key);
      var bx = x(o.start), bw = Math.max(1.5, x(o.end) - x(o.start));
      var by = yCand0 + lane * laneH + 2;
      var cls = 'tl-cand' + (app.selectedKey === o.key ? ' is-selected' : '') +
        (isOptionLocked(o) ? ' is-locked' : '') + (!o.valid ? ' is-invalid' : '');
      var fill = o.valid ? campColor(o.campaigns[0] != null ? o.campaigns[0] : 0) : 'transparent';
      var opacity = o.valid ? (isOptionSelected(o) ? 0.95 : 0.32) : 1;
      var title = '选项 #' + o.id + '（插播点 #' + o.breakId + '）[' + o.start + ',' + o.end + ')' +
        (o.valid ? ' 活动' + o.campaigns.join('/') : ' 不合法：' + o.issues.map(function (i) { return i.text; }).join('；'));
      parts.push('<g class="' + cls + '" data-option-key="' + esc(o.key) + '" data-option-id="' + esc(o.id) + '">' +
        '<rect x="' + bx.toFixed(1) + '" y="' + by + '" width="' + bw.toFixed(1) + '" height="' + barH + '" rx="3" fill="' + fill + '" opacity="' + opacity + '" stroke="' + (o.valid ? campColor(o.campaigns[0] != null ? o.campaigns[0] : 0) : 'var(--bad)') + '" stroke-width="1">' +
        '<title>' + esc(title) + '</title></rect></g>');
    });

    // 点查标记
    if (app.inspectTick != null && app.inspectTick >= d0 && app.inspectTick <= d1) {
      var ix = x(app.inspectTick);
      parts.push('<line class="tl-inspect-line" x1="' + ix.toFixed(1) + '" y1="' + M.t + '" x2="' + ix.toFixed(1) + '" y2="' + yAxis + '"/>');
      parts.push('<circle class="tl-inspect-dot" cx="' + ix.toFixed(1) + '" cy="' + (yTrack + trackH / 2) + '" r="4.5"/>');
    }

    svg.setAttribute('width', W);
    svg.setAttribute('height', H);
    svg.style.width = W + 'px';
    svg.innerHTML = parts.join('');

    renderLegend();
  }

  function renderLegend() {
    var legend = $('legend');
    var html = '<span class="legend-item"><span class="legend-swatch" style="background:var(--prog-fill);border-color:var(--prog)"></span>节目原片区段</span>';
    html += '<span class="legend-item"><span class="legend-swatch" style="background:#2f5bea"></span>中选广告（颜色=活动）</span>';
    for (var c = 0; c < 12; c++) {
      html += '<span class="legend-item"><span class="legend-swatch" style="background:' + CAMP_PALETTE[c] + '"></span>活动 ' + c + '</span>';
    }
    html += '<span class="legend-item"><span class="legend-swatch" style="background:transparent;border:1.5px dashed var(--bad)"></span>不合法候选</span>';
    html += '<span class="legend-item"><span class="legend-swatch" style="background:transparent;border:2px dashed var(--gold)"></span>锁定</span>';
    legend.innerHTML = html;
  }

  /* ---------------- 点查面板 ---------------- */
  function inspectTick(t) {
    var tt = Number(t);
    if (!Number.isFinite(tt)) { toast('请输入整数 tick 时标', 'err'); return null; }
    tt = Math.trunc(tt);
    app.inspectTick = tt;
    $('tickInput').value = tt;
    renderTimeline();
    renderInspectPanel();
    return BS.mapProgramTime(app.v, app.result, tt);
  }

  function renderInspectPanel() {
    var panel = $('inspectPanel');
    if (app.inspectTick == null) {
      panel.dataset.empty = 'true';
      panel.innerHTML = '<span class="inspect-hint">点击时间轴任意位置，或输入节目时标（tick）后点「点查」，映射结果显示在这里：节目时标 → 节目原片或素材源时标（含素材编号、源入出点、片段与活动）。</span>';
      return;
    }
    var m = BS.mapProgramTime(app.v, app.result, app.inspectTick);
    panel.dataset.empty = 'false';
    if (!m.ok) {
      panel.innerHTML = '<div class="inspect-result"><div class="ir-item"><span class="ir-k">节目刻</span><span class="ir-v">' + esc(app.inspectTick) + '</span></div>' +
        '<div class="ir-sentence">无法映射：' + esc(m.reason) + (m.programStart != null ? '（节目范围 [' + m.programStart + ',' + m.programEnd + ']）' : '') + '。当前结果可能无可行编排。</div></div>';
      return;
    }
    var html = '<div class="inspect-result">' +
      '<div class="ir-item"><span class="ir-k">节目时标 t</span><span class="ir-v">' + m.t + ' tick</span><div class="ir-k" style="margin-top:2px">' + BS.formatTimecode(m.t) + '</div></div>';
    if (m.kind === 'program') {
      html += '<div class="ir-item"><span class="ir-k">映射类型</span><span class="ir-v ir-kind-program">节目原片</span></div>' +
        '<div class="ir-item"><span class="ir-k">节目源时标</span><span class="ir-v ir-kind-program">' + m.sourceTime + ' tick</span><div class="ir-k" style="margin-top:2px">' + BS.formatTimecode(m.sourceTime) + '</div></div>' +
        '<div class="ir-sentence">t=' + m.t + ' 位于广告区间之外（或恰为广告右端点，半开区间不含右端），按原节目时标播放，源时标与节目刻相同。</div>';
    } else {
      var col = campColor(m.campaign);
      html += '<div class="ir-item"><span class="ir-k">映射类型</span><span class="ir-v ir-kind-asset">素材源</span></div>' +
        '<div class="ir-item"><span class="ir-k">素材 #' + esc(m.assetId) + ' 源时标</span><span class="ir-v ir-kind-asset">' + m.sourceTime + ' tick</span><div class="ir-k" style="margin-top:2px">' + BS.formatTimecode(m.sourceTime) + '</div></div>' +
        '<div class="ir-item"><span class="ir-k">片段 / 活动</span><span class="ir-v" style="font-size:12.5px">第 ' + (m.clipIndex + 1) + ' 段 · <span class="camp-chip" style="background:' + col + ';color:' + contrastText(col) + '">活动 ' + m.campaign + '</span></span></div>' +
        '<div class="ir-sentence">所属中选选项 #' + esc(m.optionId) + '（插播点 #' + esc(m.breakId) + '）；片段源区间 [' + m.sourceStart + ',' + m.sourceEnd + ')，段内偏移 ' + m.offsetInClip +
        ' tick：源时标 = ' + m.sourceStart + ' + ' + m.offsetInClip + ' = <b>' + m.sourceTime + '</b>。段内半开，切点处归下一段。</div>';
    }
    html += '</div>';
    panel.innerHTML = html;
  }

  /* ---------------- 选择 / 定位 ---------------- */
  function selectOption(key, scroll) {
    app.selectedKey = key;
    renderLedger();
    renderTimeline();
    if (scroll) {
      var row = null;
      var rows = document.querySelectorAll('.opt-row');
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].dataset.optionKey === key) { row = rows[i]; break; }
      }
      if (row) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  /* ---------------- 导出 ---------------- */
  function handoffJsonText() { return JSON.stringify(app.handoff, null, 2); }
  function downloadHandoff() {
    if (!app.handoff) { toast('尚未载入计划', 'err'); return; }
    var text = handoffJsonText();
    var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'break-splice-handoff.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    toast('已导出 break-splice-handoff.json（覆盖 [' + app.handoff.coverage.start + ',' + app.handoff.coverage.end + ')）');
  }
  function openExportPreview() {
    $('exportPre').textContent = handoffJsonText();
    openModal('exportModal');
  }
  function copyHandoff() {
    var text = handoffJsonText();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('交接单 JSON 已复制'); },
        function () { fallbackCopy(text); });
    } else fallbackCopy(text);
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('交接单 JSON 已复制'); }
    catch (e) { toast('复制失败，请手动选择预览文本', 'err'); }
    ta.remove();
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    $('importBtn').addEventListener('click', function () { $('fileInput').click(); });
    $('fileInput').addEventListener('change', function (e) {
      importFile(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
    $('sampleBtn').addEventListener('click', function () {
      var sample = window.BREAK_SPLICE_SAMPLE;
      if (sample) loadPlanObject(JSON.parse(JSON.stringify(sample)), '内置小样');
    });
    $('pasteBtn').addEventListener('click', function () {
      $('jsonEditor').value = app.raw ? JSON.stringify(app.raw, null, 2) : '';
      $('jsonModalErr').hidden = true;
      openModal('jsonModal');
      setTimeout(function () { $('jsonEditor').focus(); }, 50);
    });
    $('jsonCancel').addEventListener('click', function () { closeModal('jsonModal'); });
    $('jsonApply').addEventListener('click', function () {
      var r = applyJsonText($('jsonEditor').value);
      var errBox = $('jsonModalErr');
      if (r.ok) { errBox.hidden = true; closeModal('jsonModal'); }
      else { errBox.textContent = r.error; errBox.hidden = false; }
    });
    $('exportBtn').addEventListener('click', downloadHandoff);
    $('exportBtn2').addEventListener('click', downloadHandoff);
    $('previewBtn').addEventListener('click', openExportPreview);
    $('exportClose').addEventListener('click', function () { closeModal('exportModal'); });
    $('downloadBtn').addEventListener('click', downloadHandoff);
    $('copyBtn').addEventListener('click', copyHandoff);

    $('themeBtn').addEventListener('click', toggleTheme);
    $('tickQueryBtn').addEventListener('click', function () { inspectTick($('tickInput').value); });
    $('tickInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') inspectTick(e.target.value); });
    $('zoomIn').addEventListener('click', function () { zoom(0.5); });
    $('zoomOut').addEventListener('click', function () { zoom(2); });
    $('zoomReset').addEventListener('click', function () { app.view = { mode: 'full' }; renderTimeline(); });
    $('hideInvalid').addEventListener('change', renderLedger);

    // 台账事件委托：必播勾选 + 锁定按钮 + 行选择
    $('ledger').addEventListener('change', function (e) {
      var cb = e.target.closest('input[data-action="req"]');
      if (!cb) return;
      var key = cb.getAttribute('data-break-key');
      app.state.required[key] = cb.checked;
      recompute();
    });
    $('ledger').addEventListener('click', function (e) {
      var lockBtn = e.target.closest('button[data-action="lock"]');
      if (lockBtn) {
        var key = lockBtn.getAttribute('data-opt-key');
        var opt = app.v.optionById.get(key);
        if (!opt) return;
        if (!opt.valid) { toast('该候选本身不合法，不能锁定；请先修正数据', 'err'); return; }
        var idx = app.state.locks.findIndex(function (id) { return BS.cmpOptionId(id, opt.id) === 0; });
        if (idx >= 0) {
          app.state.locks.splice(idx, 1);
          toast('已解除选项 #' + opt.id + ' 的锁定');
        } else {
          // 同一插播点至多一个锁定：移除同点旧锁
          app.state.locks = app.state.locks.filter(function (id) {
            var o = app.v.optionById.get(keyOf(id));
            return !o || o.breakKey !== opt.breakKey;
          });
          app.state.locks.push(opt.id);
          toast('已锁定选项 #' + opt.id + '（插播点 #' + opt.breakId + '）');
        }
        recompute();
        return;
      }
      var row = e.target.closest('.opt-row');
      if (row && !e.target.closest('button')) {
        selectOption(row.getAttribute('data-option-key'), false);
      }
    });

    // 校验清单「定位」
    $('validationList').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-locate-opt]');
      if (btn) selectOption(btn.getAttribute('data-locate-opt'), true);
    });

    // 时间轴点击：候选条选择 / 轨面点查
    $('timelineSvg').addEventListener('click', function (e) {
      var cand = e.target.closest('.tl-cand');
      if (cand) { selectOption(cand.getAttribute('data-option-key'), true); return; }
      if (!app.geo) return;
      var rect = $('timelineSvg').getBoundingClientRect();
      var g = app.geo;
      var clientX = e.clientX != null ? e.clientX : (e.touches && e.touches[0] && e.touches[0].clientX);
      var ux = clientX - rect.left;
      var t = g.d0 + (ux - g.M.l) / g.pw * (g.d1 - g.d0);
      inspectTick(Math.round(t));
    });

    // 模态遮罩 / Esc 关闭
    document.querySelectorAll('.modal').forEach(function (m) {
      m.addEventListener('click', function (e) { if (e.target === m) m.hidden = true; });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { $('jsonModal').hidden = true; $('exportModal').hidden = true; }
    });
    document.querySelectorAll('[data-close]').forEach(function (b) {
      b.addEventListener('click', function () { closeModal(b.getAttribute('data-close')); });
    });

    // 拖放导入
    var overlay = $('dropOverlay');
    var dragDepth = 0;
    window.addEventListener('dragenter', function (e) {
      e.preventDefault(); dragDepth++; overlay.hidden = false;
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function (e) {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) overlay.hidden = true;
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault(); dragDepth = 0; overlay.hidden = true;
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) importFile(f);
    });

    // 响应式重绘时间轴
    var rt = null;
    if (window.ResizeObserver) {
      new ResizeObserver(function () { clearTimeout(rt); rt = setTimeout(renderTimeline, 120); }).observe($('timelineWrap'));
    } else {
      window.addEventListener('resize', function () { clearTimeout(rt); rt = setTimeout(renderTimeline, 120); });
    }
  }

  function zoom(factor) {
    var dom = currentDomain();
    var c = (dom[0] + dom[1]) / 2;
    var half = (dom[1] - dom[0]) / 2 * factor;
    var p0 = app.v.programStart, p1 = app.v.programEnd;
    var minHalf = Math.max(1, (p1 - p0) / 2000);
    half = Math.max(minHalf, Math.min((p1 - p0) / 2, half));
    var s = c - half, e = c + half;
    if (s < p0) { e += p0 - s; s = p0; }
    if (e > p1) { s -= e - p1; e = p1; }
    app.view = { mode: 'window', start: Math.max(p0, s), end: Math.min(p1, e) };
    renderTimeline();
  }

  /* ---------------- 主题 ---------------- */
  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem('bs-theme'); } catch (e) {}
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var theme = saved || (prefersDark ? 'dark' : 'light');
    document.documentElement.dataset.theme = theme;
    $('themeBtn').textContent = theme === 'dark' ? '☀️ 浅色' : '🌙 深色';
    $('themeBtn').setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
  }
  function toggleTheme() {
    var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('bs-theme', next); } catch (e) {}
    $('themeBtn').textContent = next === 'dark' ? '☀️ 浅色' : '🌙 深色';
    $('themeBtn').setAttribute('aria-pressed', next === 'dark' ? 'true' : 'false');
    renderTimeline();
  }

  /* ---------------- 对外测试 / 验收 API ---------------- */
  window.BreakSpliceApp = {
    BS: BS,
    loadPlanObject: loadPlanObject,
    applyJsonText: applyJsonText,
    getApp: function () { return app; },
    getResult: function () { return app.result; },
    getHandoff: function () { return app.handoff; },
    inspectTick: inspectTick,
    setRequired: function (breakId, on) {
      var br = app.v.breaks.find(function (b) { return BS.cmpOptionId(b.id, breakId) === 0; });
      if (!br) return false;
      app.state.required[br.key] = !!on;
      recompute();
      return true;
    },
    toggleLock: function (optionId) {
      var opt = app.v.optionById.get(keyOf(optionId));
      if (!opt) {
        // 兼容字符串 id
        opt = app.v.breaks.reduce(function (acc, br) {
          var f = br.options.find(function (o) { return BS.cmpOptionId(o.id, optionId) === 0; });
          return acc || f;
        }, null);
      }
      if (!opt) return false;
      var idx = app.state.locks.findIndex(function (id) { return BS.cmpOptionId(id, opt.id) === 0; });
      if (idx >= 0) app.state.locks.splice(idx, 1);
      else {
        app.state.locks = app.state.locks.filter(function (id) {
          var o = app.v.optionById.get(keyOf(id));
          return !o || o.breakKey !== opt.breakKey;
        });
        app.state.locks.push(opt.id);
      }
      recompute();
      return true;
    },
    downloadHandoff: downloadHandoff,
    renderTimeline: renderTimeline
  };

  /* ---------------- 启动 ---------------- */
  function boot() {
    initTheme();
    bindEvents();
    var embedded = window.BREAK_SPLICE_SAMPLE;
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      fetch('samples/break-splice-plan.json', { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (obj) { loadPlanObject(obj, 'samples/break-splice-plan.json'); })
        .catch(function () {
          if (embedded) loadPlanObject(JSON.parse(JSON.stringify(embedded)), '内置小样');
          else { $('solveBanner').querySelector('.banner-text').textContent = '内置小样缺失，请导入 JSON'; }
        });
    } else if (embedded) {
      loadPlanObject(JSON.parse(JSON.stringify(embedded)), '内置小样（与 samples/break-splice-plan.json 一致）');
    } else {
      $('solveBanner').querySelector('.banner-text').textContent = '请点击「导入 JSON」载入计划';
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
