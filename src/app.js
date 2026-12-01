/*!
 * 屏障风险校验台 — 界面控制器（无框架、无外部依赖）。
 * 依赖全局 BarrierEngine（src/engine.js）与 BarrierSamples（src/samples.js）。
 */
(function () {
  'use strict';

  var BE = globalThis.BarrierEngine;
  var SAMPLES = globalThis.BarrierSamples || {};
  var C = BE.CONST;
  var QUEUES = C.QUEUES;
  var WRITE_SET = {};
  (C.WRITE_ACCESS || []).forEach(function (a) { WRITE_SET[a] = 1; });

  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  function parseKey(key) { var p = key.split('#'); return { q: p[0], si: Number(p[1]), ci: Number(p[2]) }; }

  var LINK_COLOR = {
    RAW_HAZARD: 'var(--critical)', WAW_HAZARD: 'var(--critical)', ALIAS_OVERLAP: 'var(--critical)',
    UNINITIALIZED_READ: 'var(--critical)', CROSS_QUEUE_UNSYNCED: 'var(--critical)',
    WAR_HAZARD: 'var(--warning)', LAYOUT_MISMATCH: 'var(--warning)',
    SEMAPHORE_DEADLOCK: 'var(--info)', SEMAPHORE_UNSATISFIED: 'var(--info)',
    INVALID_STAGE_ACCESS: 'var(--input)', BAD_ENUM: 'var(--input)',
    SUBRESOURCE_OUT_OF_BOUNDS: 'var(--input)', BUFFER_RANGE_OUT_OF_BOUNDS: 'var(--input)',
    UNKNOWN_RESOURCE: 'var(--input)', UNKNOWN_SEMAPHORE: 'var(--input)', UNKNOWN_QUEUE: 'var(--input)',
    UNKNOWN_HEAP: 'var(--input)', SIGNAL_DUPLICATE: 'var(--input)', SIGNAL_DESCENDING: 'var(--input)',
    SIGNAL_BAD_VALUE: 'var(--input)', RESOURCE_SPEC_VIOLATION: 'var(--input)', DUPLICATE_COMMAND_ID: 'var(--input)'
  };
  var LINK_MARKER = {
    RAW_HAZARD: 'arrow-critical', WAW_HAZARD: 'arrow-critical', ALIAS_OVERLAP: 'arrow-critical',
    UNINITIALIZED_READ: 'arrow-critical', CROSS_QUEUE_UNSYNCED: 'arrow-critical',
    WAR_HAZARD: 'arrow-warning', LAYOUT_MISMATCH: 'arrow-warning',
    SEMAPHORE_DEADLOCK: 'arrow-info', SEMAPHORE_UNSATISFIED: 'arrow-info'
  };
  var TONE_BADGE = { critical: 'CRITICAL', warning: 'WARNING', input: 'INPUT' };

  var state = {
    doc: null, report: null,
    undo: [], redo: [],
    selected: null, draft: null, pending: null, picking: false,
    activeFinding: null, filter: 'all',
    showLinks: true, showChains: false,
    token: 0, uiSeq: 0
  };

  /* ---------------- Toast / 主题 ---------------- */
  var toastTimer = null;
  function toast(msg, type) {
    var t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (type === 'error' ? ' error' : type === 'ok' ? ' ok' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4200);
  }
  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem('bhv-theme'); } catch (e) {}
    var dark = saved ? saved === 'dark' :
      (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    $('#btn-theme').textContent = dark ? '☀️' : '🌓';
  }
  $('#btn-theme').addEventListener('click', function () {
    var cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', cur);
    $('#btn-theme').textContent = cur === 'dark' ? '☀️' : '🌓';
    try { localStorage.setItem('bhv-theme', cur); } catch (e) {}
    requestAnimationFrame(drawLinks);
  });

  /* ---------------- 历史 ---------------- */
  function updateHistoryBtns() {
    $('#btn-undo').disabled = state.undo.length === 0;
    $('#btn-redo').disabled = state.redo.length === 0;
  }
  function pushHistory() {
    state.undo.push(clone(state.doc));
    if (state.undo.length > 100) state.undo.shift();
    state.redo = [];
    updateHistoryBtns();
  }
  function loadDocument(doc) {
    if (state.doc) {
      state.undo.push(clone(state.doc));
      if (state.undo.length > 100) state.undo.shift();
    }
    state.redo = [];
    state.doc = doc;
    state.selected = null; state.draft = null; state.pending = null; state.picking = false;
    $('#pick-hint').hidden = true;
    updateHistoryBtns();
    renderAll();
    runAnalysis();
  }
  function undo() {
    if (!state.undo.length) return;
    state.redo.push(clone(state.doc));
    state.doc = state.undo.pop();
    state.selected = null; state.draft = null; state.pending = null; state.picking = false;
    $('#pick-hint').hidden = true;
    updateHistoryBtns(); renderAll(); runAnalysis();
    toast('已撤销');
  }
  function redo() {
    if (!state.redo.length) return;
    state.undo.push(clone(state.doc));
    state.doc = state.redo.pop();
    state.selected = null; state.draft = null; state.pending = null; state.picking = false;
    $('#pick-hint').hidden = true;
    updateHistoryBtns(); renderAll(); runAnalysis();
    toast('已重做');
  }
  $('#btn-undo').addEventListener('click', undo);
  $('#btn-redo').addEventListener('click', redo);

  /* ---------------- 案例 / 导入导出 ---------------- */
  function sampleDoc(key) {
    if (SAMPLES[key]) return clone(SAMPLES[key]);
    if (key === 'demo_violations') return BE.makeViolationsDoc();
    if (key === 'demo_deadlock') return BE.makeDeadlockDoc();
    if (key === 'stress') return BE.generateStress();
    if (key === 'blank') return BE.makeBlankDoc();
    return clone(SAMPLES.layout_and_raw_hazards);
  }
  $('#btn-sample-load').addEventListener('click', function () {
    var key = $('#sample-select').value;
    loadDocument(sampleDoc(key));
    toast('已载入内置案例：' + key, 'ok');
  });
  $('#btn-import').addEventListener('click', function () { $('#file-input').click(); });
  $('#file-input').addEventListener('change', function (e) {
    var file = e.target.files && e.target.files[0];
    if (file) readJsonFile(file);
    e.target.value = '';
  });
  function readJsonFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var parsed = BE.parseJSON(String(reader.result));
      if (parsed.error) { toast('导入失败：' + parsed.error, 'error'); return; }
      loadDocument(parsed.doc);
      toast('已导入 ' + (parsed.doc.name || file.name) + '，保留原始数据并重新校验', 'ok');
    };
    reader.onerror = function () { toast('文件读取失败', 'error'); };
    reader.readAsText(file);
  }
  var dragDepth = 0;
  window.addEventListener('dragenter', function (e) { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('dragleave', function () { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
  window.addEventListener('drop', function (e) {
    e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
    var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) readJsonFile(file);
  });
  $('#btn-export').addEventListener('click', function () {
    if (!state.doc) return;
    var text = BE.toJSON(state.doc);
    var blob = new Blob([text], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var name = (state.doc.name || 'barrier-case').replace(/[^\w一-龥-]+/g, '_');
    a.href = url; a.download = name + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    toast('已导出当前 JSON（修补后的文档可再次导入并零风险校验）', 'ok');
  });
  $('#btn-roundtrip').addEventListener('click', function () {
    if (!state.doc) return;
    var parsed = BE.parseJSON(BE.toJSON(state.doc));
    if (parsed.error) { toast('往返解析失败：' + parsed.error, 'error'); return; }
    var r = BE.analyze(parsed.doc);
    var intra = r.findings.filter(function (f) { return f.fixableInQueue && C.REPAIR_CODES.indexOf(f.code) >= 0; });
    $('#report-json').textContent = JSON.stringify(reportSummary(r), null, 2);
    toast('导出→导入往返：' + (r.ok ? '零问题 ✅' : '共 ' + r.findings.length + ' 个问题') +
      '；队内可修补残留 ' + intra.length + '。', intra.length === 0 ? 'ok' : 'error');
  });
  $('#btn-copy-report').addEventListener('click', function () {
    if (!state.report) return;
    var text = JSON.stringify(reportSummary(state.report), null, 2);
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('报告 JSON 已复制', 'ok'); }
      catch (e) { toast('复制失败，请手动选择报告文本', 'error'); }
      ta.remove();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('报告 JSON 已复制', 'ok'); }, fallback);
    } else fallback();
  });

  /* ---------------- 分析 / 修补 ---------------- */
  function runAnalysis() {
    var my = ++state.token;
    var mask = $('#lane-loading');
    mask.hidden = false;
    $('#lane-loading-text').textContent = '正在分析 ' + (state.doc.name || '案例') + ' …';
    setTimeout(function () {
      if (my !== state.token) return;
      var rep;
      try { rep = BE.analyze(state.doc); }
      catch (e) {
        console.error(e);
        rep = { findings: [], links: [], coveredChains: [], counts: {}, byCode: {}, durationMs: 0, ok: false,
          semaphoreGraph: { nodes: [], edges: [], semEdges: [], cycles: [] }, resources: [], semaphores: [] };
        toast('分析引擎异常：' + (e && e.message ? e.message : e), 'error');
      }
      state.report = rep;
      mask.hidden = true;
      renderAll();
      requestAnimationFrame(drawLinks);
    }, 24);
  }
  $('#btn-analyze').addEventListener('click', runAnalysis);
  $('#btn-repair').addEventListener('click', function () {
    if (!state.doc) return;
    var btn = $('#btn-repair');
    btn.disabled = true;
    $('#lane-loading').hidden = false;
    $('#lane-loading-text').textContent = '正在按区间刺穿规则生成最少插入屏障…';
    setTimeout(function () {
      var res;
      try { res = BE.repair(state.doc); }
      catch (e) { console.error(e); btn.disabled = false; $('#lane-loading').hidden = true; toast('修补失败：' + e.message, 'error'); return; }
      btn.disabled = false;
      $('#lane-loading').hidden = true;
      if (res.count > 0) {
        pushHistory();
        state.doc = res.doc;
        state.selected = null; state.draft = null; state.pending = null;
        renderAll(); runAnalysis();
      } else { renderAll(); runAnalysis(); }
      var unfix = res.unfixable.length;
      if (res.intraClean && res.count > 0) {
        toast('已插入 ' + res.count + ' 条合并屏障（约定算法下为最少条数），队内风险清零；导出 JSON 再导入为零风险' +
          (unfix ? '；另有 ' + unfix + ' 项跨队列/输入问题不能靠队内屏障修补' : ''), 'ok');
      } else if (res.count === 0) {
        toast(res.intraClean ? '当前文档无需插入屏障，已通过校验' : '没有可由队内屏障修补的风险（见信号量/输入类问题）',
          res.intraClean ? 'ok' : 'error');
      } else {
        toast('已插入 ' + res.count + ' 条屏障，但仍有 ' + res.residual.length + ' 项队内残留（多为同命令内访问）', 'error');
      }
    }, 30);
  });

  /* ---------------- 页签 ---------------- */
  function switchTab(name) {
    $$('.tab-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-tab') === name); });
    $$('.tab-panel').forEach(function (p) { p.hidden = p.getAttribute('data-panel') !== name; });
    if (name === 'barrier') renderBarrierEditor();
    if (name === 'report' && state.report) $('#report-json').textContent = JSON.stringify(reportSummary(state.report), null, 2);
    requestAnimationFrame(drawLinks);
  }
  $$('.tab-btn').forEach(function (b) { b.addEventListener('click', function () { switchTab(b.getAttribute('data-tab')); }); });

  /* ---------------- 统计 / 报告 ---------------- */
  function fmtMs(ms) { return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms'; }
  function renderStats(rep) {
    var c = rep.counts || {};
    $('#stat-queues').textContent = c.queues != null ? c.queues : 3;
    $('#stat-cmds').textContent = c.commands != null ? c.commands : '–';
    $('#stat-res').textContent = c.resources != null ? c.resources : '–';
    $('#stat-acc').textContent = c.accesses != null ? c.accesses : '–';
    $('#stat-barriers').textContent = c.barriers != null ? c.barriers : '–';
    $('#stat-time').textContent = rep.durationMs != null ? fmtMs(rep.durationMs) : '–';
    var n = rep.findings ? rep.findings.length : 0;
    $('#stat-risk').textContent = n;
    $('#tile-risk').classList.toggle('ok', !!rep.ok && n === 0);
    $('#tile-risk').classList.toggle('risk', n > 0);
    var by = rep.byCode || {}, inputN = 0, semN = 0, dataN = 0;
    Object.keys(by).forEach(function (code) {
      var meta = C.FINDING_META[code] || {};
      if (meta.tone === 'input') inputN += by[code];
      if (code.indexOf('SEMAPHORE') === 0) semN += by[code];
      if (C.REPAIR_CODES.indexOf(code) >= 0 || code === 'UNINITIALIZED_READ' || code === 'CROSS_QUEUE_UNSYNCED') dataN += by[code];
    });
    $('#stat-risk-sub').textContent = '数据风险 ' + dataN + ' · 输入 ' + inputN + ' · 信号量 ' + semN;
    $('#tab-findings-count').textContent = n;
  }
  function reportSummary(rep) {
    return {
      engine: rep.engine, version: rep.version, name: rep.name, ok: rep.ok,
      durationMs: rep.durationMs, counts: rep.counts, byCode: rep.byCode,
      semaphoreCycles: ((rep.semaphoreGraph && rep.semaphoreGraph.cycles) || []).map(function (c) { return c.ids; }),
      findings: (rep.findings || []).slice(0, 1000).map(function (f) {
        return { id: f.id, code: f.code, kind: f.kind, label: f.label, severity: f.severity,
          queue: f.queue, submissionId: f.submissionId, commandId: f.commandId,
          resource: f.resource, subresource: f.subresource, message: f.message,
          fixableInQueue: f.fixableInQueue, cycle: f.cycle || null };
      }),
      findingsTruncated: (rep.findings || []).length > 1000
    };
  }

  /* ---------------- 泳道 ---------------- */
  function cmdTypeLabel(t) {
    if (t === 'barrier') return 'BARRIER';
    if (t === 'draw') return 'DRAW';
    if (t === 'dispatch') return 'DISPATCH';
    if (t === 'copy') return 'COPY';
    return String(t || 'CMD').toUpperCase().slice(0, 10);
  }
  function findingCmdMap(rep) {
    var m = {};
    (rep.findings || []).forEach(function (f) {
      if (f.queue && f.si != null && f.ci != null) {
        var k = f.queue + '#' + f.si + '#' + f.ci;
        (m[k] = m[k] || []).push(f);
      }
    });
    return m;
  }
  function renderLanes() {
    var rep = state.report || { findings: [], links: [], coveredChains: [] };
    var cmdMap = findingCmdMap(rep);
    var html = '';
    QUEUES.forEach(function (q) {
      var subs = state.doc.submissions.map(function (s, si) { return { s: s, si: si }; })
        .filter(function (x) { return x.s.queue === q; });
      var nCmd = 0, nBar = 0, nAcc = 0;
      subs.forEach(function (x) {
        (x.s.commands || []).forEach(function (c) {
          nCmd++; if (c.type === 'barrier') nBar++;
          (c.accesses || []).forEach(function () { nAcc++; });
        });
      });
      html += '<section class="lane" data-queue="' + q + '" style="--qc:' + C.QUEUE_COLOR[q] + '">' +
        '<div class="lane-head"><span class="lane-dot"></span>' +
        '<span class="lane-title">' + C.QUEUE_LABEL[q] + '</span>' +
        '<span class="lane-meta">' + q + ' · ' + subs.length + ' 提交 · ' + nCmd + ' 命令 · ' + nBar + ' 屏障 · ' + nAcc + ' 访存</span>' +
        '<button class="btn small" type="button" data-add-queue="' + q + '">＋ 队尾屏障</button></div>' +
        '<div class="lane-track">';
      if (!subs.length) html += '<div class="cmd-empty">该队列暂无提交；点“队尾屏障”创建一条屏障提交。</div>';
      subs.forEach(function (x) {
        var s = x.s;
        html += '<div class="sub-group" data-sub-key="sub#' + x.si + '">' +
          '<div class="sub-head"><span class="sub-id">' + esc(s.id || ('sub_' + x.si)) + '</span>' +
          ((s.waits && s.waits.length) ? '<span class="sub-tag sem" title="时间线等待">等 ' +
            esc(s.waits.map(function (w) { return w.sem + '@' + w.value; }).join(', ')) + '</span>' : '') +
          ((s.signals && s.signals.length) ? '<span class="sub-tag sem" title="时间线发信">发 ' +
            esc(s.signals.map(function (w) { return w.sem + '@' + w.value; }).join(', ')) + '</span>' : '') +
          '</div><div class="cmd-row">';
        (s.commands || []).forEach(function (cmd, ci) {
          var key = q + '#' + x.si + '#' + ci;
          var fs = cmdMap[key] || [];
          var isBar = cmd.type === 'barrier';
          var sel = state.selected && state.selected.q === q && state.selected.si === x.si && state.selected.ci === ci;
          var pend = state.pending && state.pending.q === q && state.pending.si === x.si && state.pending.ci === ci;
          var cls = 'cmd-chip ' + (isBar ? 'is-barrier ' : '') + (fs.length ? 'has-risk ' : '') +
            (sel ? 'selected ' : '') + (pend ? 'pending-target' : '');
          html += '<button type="button" class="' + cls.trim() + '" data-cmd="' + key + '" data-q="' + q +
            '" data-si="' + x.si + '" data-ci="' + ci + '" data-cid="' + esc(cmd.id || '') + '">' +
            '<span class="cmd-add" role="button" tabindex="-1" title="在此命令前插入屏障" data-insert-before="' + key + '">＋</span>' +
            (fs.length ? '<span class="cmd-risk-count">' + fs.length + '</span>' : '') +
            '<span class="cmd-top"><span class="cmd-type">' + esc(cmdTypeLabel(cmd.type)) + '</span>' +
            '<span class="cmd-id" title="' + esc(cmd.id || ('命令 ' + ci)) + '">' + esc(cmd.id || ('#' + ci)) + '</span></span>' +
            '<span class="acc-dots">';
          (cmd.accesses || []).forEach(function (acc, ai) {
            var ep = q + '#' + x.si + '#' + ci + '#' + ai;
            var tip = (acc.resource || '?') + ' · ' + (acc.stage || '?') + ' / ' + (acc.access || '?') +
              (acc.layout ? ' · layout=' + acc.layout : '') +
              (acc.mip != null ? ' · mip' + acc.mip + '/layer' + acc.layer : '') +
              (acc.offset != null ? ' · [' + acc.offset + ',' + ((acc.offset || 0) + (acc.size || 0)) + ')' : '');
            html += '<span class="acc-dot ' + (WRITE_SET[acc.access] ? 'is-write' : 'is-read') +
              '" data-ep="' + ep + '" title="' + esc(tip) + '"></span>';
          });
          html += '</span></button>';
        });
        html += '</div></div>';
      });
      html += '</div></section>';
    });
    $('#lanes').innerHTML = html;

    var canvas = $('#lane-canvas'), scroll = $('#lane-scroll');
    var maxW = 0;
    $$('.lane-track').forEach(function (t) { maxW = Math.max(maxW, t.scrollWidth); });
    var w = Math.max(scroll.clientWidth || 800, maxW + 30);
    canvas.style.width = w + 'px';
    var h = Math.max(canvas.scrollHeight, scroll.clientHeight);
    var svg = $('#risk-svg');
    svg.setAttribute('width', w); svg.setAttribute('height', h);
    svg.style.width = w + 'px'; svg.style.height = h + 'px';
  }

  /* ---------------- SVG 连线 ---------------- */
  function drawLinks() {
    var layer = $('#link-layer');
    if (!layer) return;
    var rep = state.report;
    if (!rep) { layer.innerHTML = ''; return; }
    var canvas = $('#lane-canvas');
    var epMap = {}, subMap = {};
    $$('#lanes [data-ep]').forEach(function (el) { epMap[el.getAttribute('data-ep')] = el; });
    $$('#lanes [data-sub-key]').forEach(function (el) { subMap[el.getAttribute('data-sub-key')] = el; });
    var cr = canvas.getBoundingClientRect();
    function pt(el) {
      var r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2 - cr.left, y: r.top + r.height / 2 - cr.top };
    }
    function pathD(p1, p2, idx) {
      var dx = p2.x - p1.x, dy = p2.y - p1.y;
      if (Math.abs(dy) < 46) {
        var bow = 40 + (idx % 5) * 13;
        return 'M' + p1.x.toFixed(1) + ' ' + p1.y.toFixed(1) +
          ' C' + p1.x.toFixed(1) + ' ' + (p1.y - bow).toFixed(1) + ' ' +
          p2.x.toFixed(1) + ' ' + (p2.y - bow).toFixed(1) + ' ' + p2.x.toFixed(1) + ' ' + p2.y.toFixed(1);
      }
      var cx = Math.max(46, Math.min(240, Math.abs(dx) * 0.45));
      var sgn = dx >= 0 ? 1 : -1;
      return 'M' + p1.x.toFixed(1) + ' ' + p1.y.toFixed(1) +
        ' C' + (p1.x + sgn * cx).toFixed(1) + ' ' + p1.y.toFixed(1) + ', ' +
        (p2.x - sgn * cx).toFixed(1) + ' ' + p2.y.toFixed(1) + ', ' + p2.x.toFixed(1) + ' ' + p2.y.toFixed(1);
    }
    var parts = [];
    var drawn = 0, MAX_LINK = 500;
    if (state.showLinks) {
      (rep.links || []).forEach(function (l, i) {
        if (drawn >= MAX_LINK) return;
        var el1 = l.fromEp ? epMap[l.fromEp] : (l.fromSubKey ? subMap[l.fromSubKey] : null);
        var el2 = l.toEp ? epMap[l.toEp] : (l.toSubKey ? subMap[l.toSubKey] : null);
        if (!el1 || !el2) return;
        var d = pathD(pt(el1), pt(el2), i);
        var col = LINK_COLOR[l.code] || 'var(--critical)';
        var mk = LINK_MARKER[l.code] || 'arrow-critical';
        parts.push('<path class="rlink hit" data-link-id="' + esc(l.id) + '" d="' + d + '"></path>');
        parts.push('<path class="rlink" data-link-id="' + esc(l.id) + '" d="' + d +
          '" style="stroke:' + col + '" marker-end="url(#' + mk + ')"><title>' +
          esc(l.kind + ' ' + l.code + '（点击定位风险）') + '</title></path>');
        drawn++;
      });
    }
    if (state.showChains) {
      var cn = 0;
      (rep.coveredChains || []).forEach(function (c) {
        if (cn >= 300) return;
        var e1 = epMap[c.fromEp], e2 = epMap[c.toEp];
        if (!e1 || !e2) return;
        var d = pathD(pt(e1), pt(e2), cn + 99);
        parts.push('<path class="slink" data-chain="' + esc(c.id) + '" d="' + d +
          '" style="stroke:var(--ok)" marker-end="url(#arrow-ok)"><title>' +
          esc(c.kind + ' 已覆盖 · ' + (c.via || []).join(' → ')) + '</title></path>');
        cn++;
      });
    }
    layer.innerHTML = parts.join('');
    var meta = $('#lane-meta');
    if (meta) meta.textContent = (rep.name ? rep.name + ' · ' : '') +
      '风险连线 ' + ((rep.links || []).length) + ' 条' +
      (((rep.links || []).length > drawn) && state.showLinks ? '（图上绘制 ' + drawn + '）' : '') +
      ' · 已覆盖同步链 ' + ((rep.counts && rep.counts.coveredChains) || 0) + ' 条';

    $$('path.rlink', layer).forEach(function (p) {
      p.addEventListener('click', function () {
        var id = p.getAttribute('data-link-id');
        var l = (state.report.links || []).filter(function (x) { return x.id === id; })[0];
        if (l && l.findingId) selectFinding(l.findingId, true);
      });
      p.addEventListener('mouseenter', function () { highlightLink(p.getAttribute('data-link-id'), true); });
      p.addEventListener('mouseleave', function () { highlightLink(p.getAttribute('data-link-id'), false); });
    });
  }
  function highlightLink(id, on) {
    $$('#link-layer [data-link-id="' + (id || '') + '"]').forEach(function (p) { p.classList.toggle('active', !!on); });
    var l = (state.report.links || []).filter(function (x) { return x.id === id; })[0];
    if (!l) return;
    [l.fromEp, l.toEp].forEach(function (ep) {
      if (!ep) return;
      var el = $('[data-ep="' + ep + '"]');
      if (el) el.classList.toggle('ep-active', !!on);
    });
  }
  $('#chk-links').addEventListener('change', function (e) { state.showLinks = e.target.checked; drawLinks(); });
  $('#chk-chains').addEventListener('change', function (e) { state.showChains = e.target.checked; drawLinks(); });

  /* ---------------- 泳道委托 ---------------- */
  $('#lanes').addEventListener('click', function (e) {
    var addSpan = e.target.closest ? e.target.closest('[data-insert-before]') : null;
    if (addSpan) { e.stopPropagation(); startPending(addSpan.getAttribute('data-insert-before')); return; }
    var addQ = e.target.closest ? e.target.closest('[data-add-queue]') : null;
    if (addQ) { addQueueBarrier(addQ.getAttribute('data-add-queue')); return; }
    var chip = e.target.closest ? e.target.closest('[data-cmd]') : null;
    if (chip) {
      var key = chip.getAttribute('data-cmd');
      if (state.picking) { state.picking = false; $('#pick-hint').hidden = true; startPending(key); return; }
      selectCommand(key);
    }
  });
  $('#btn-add-barrier').addEventListener('click', function () {
    state.picking = true; state.pending = null; state.draft = null;
    $('#pick-hint').hidden = false;
    toast('请点击泳道中任意命令，新屏障将插入到它之前（Esc 取消）');
    renderLanes();
  });
  document.addEventListener('keydown', function (e) {
    var tag = (e.target.tagName || '').toLowerCase();
    var typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
    if (e.key === 'Escape') {
      state.picking = false; state.pending = null; state.draft = null;
      $('#pick-hint').hidden = true; renderLanes(); renderBarrierEditor();
    }
    if (!typing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault(); if (e.shiftKey) redo(); else undo();
    }
    if (!typing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  });
  function newBarrierDraft() {
    state.uiSeq++;
    return {
      id: 'ui_ins_' + Date.now().toString(36) + '_' + state.uiSeq,
      type: 'barrier',
      srcStageMask: ['TOP_OF_PIPE'],
      dstStageMask: ['BOTTOM_OF_PIPE'],
      memoryBarriers: [{ srcAccessMask: [], dstAccessMask: [] }],
      imageBarriers: [], bufferBarriers: []
    };
  }
  function startPending(key) {
    state.pending = parseKey(key);
    state.selected = null;
    state.draft = newBarrierDraft();
    state.picking = false;
    $('#pick-hint').hidden = true;
    switchTab('barrier');
    renderLanes(); renderBarrierEditor();
  }
  function selectCommand(key) {
    var k = parseKey(key);
    state.selected = k; state.pending = null;
    var cmd = state.doc.submissions[k.si].commands[k.ci];
    state.draft = cmd.type === 'barrier' ? clone(cmd) : null;
    switchTab('barrier');
    renderLanes(); renderBarrierEditor();
  }
  function addQueueBarrier(q) {
    pushHistory();
    var barrier = newBarrierDraft();
    barrier.id = 'ui_barrier_' + Date.now().toString(36);
    var sub = { id: 'ui_sub_' + Date.now().toString(36), queue: q, waits: [], signals: [], commands: [barrier] };
    state.doc.submissions.push(sub);
    var si = state.doc.submissions.length - 1;
    state.selected = { q: q, si: si, ci: 0 };
    state.draft = clone(barrier);
    state.pending = null;
    renderAll(); switchTab('barrier');
    toast('已在' + C.QUEUE_LABEL[q] + '队尾新建屏障提交，可在右侧编辑掩码', 'ok');
    runAnalysis();
  }

  /* ---------------- 风险列表 ---------------- */
  function matchFilter(f) {
    if (state.filter === 'all') return true;
    if (state.filter === 'risk') return C.REPAIR_CODES.indexOf(f.code) >= 0 ||
      f.code === 'UNINITIALIZED_READ' || f.code === 'CROSS_QUEUE_UNSYNCED';
    if (state.filter === 'input') return f.tone === 'input';
    if (state.filter === 'sem') return f.code.indexOf('SEMAPHORE') === 0;
    if (state.filter === 'fixable') return f.fixableInQueue && C.REPAIR_CODES.indexOf(f.code) >= 0;
    return true;
  }
  function cardHtml(f) {
    var tone = f.tone || 'critical';
    var badge = TONE_BADGE[tone] || 'CRITICAL';
    var fixable = f.fixableInQueue && C.REPAIR_CODES.indexOf(f.code) >= 0;
    var canEditBarrier = f.queue && f.si != null && f.ci != null && state.doc &&
      state.doc.submissions[f.si] && state.doc.submissions[f.si].commands[f.ci] &&
      state.doc.submissions[f.si].commands[f.ci].type === 'barrier';
    var loc = f.commandId != null ? String(f.commandId) : (f.submissionId || '—');
    return '<div class="issue-card tone-' + tone + (state.activeFinding === f.id ? ' active' : '') +
      '" data-fid="' + f.id + '">' +
      '<div class="issue-head"><span class="code-badge ' + badge + '">' + esc(f.code) + '</span>' +
      '<span class="issue-cmd" title="命令号/提交号">' + esc(loc) + '</span>' +
      (fixable ? '<span class="issue-tag fix">可队内修补</span>' : '<span class="issue-tag nofix">需人工/信号量</span>') +
      '</div>' +
      '<div class="issue-msg">' + esc(f.message) + '</div>' +
      '<div class="issue-actions">' +
      '<button class="btn small" type="button" data-action="locate" data-fid="' + f.id + '">◎ 定位到泳道</button>' +
      (canEditBarrier ? '<button class="btn small" type="button" data-action="edit-barrier" data-fid="' + f.id + '">编辑该屏障</button>' : '') +
      '</div></div>';
  }
  function renderFindings() {
    var rep = state.report;
    var list = $('#findings-list');
    $('#tab-findings-count').textContent = rep ? rep.findings.length : 0;
    if (!rep) { list.innerHTML = '<div class="empty-state">正在初始化…</div>'; return; }
    var fs = rep.findings.filter(matchFilter);
    if (!fs.length) {
      list.innerHTML = '<div class="empty-state"><div class="big">' + (rep.ok ? '🛡️' : '🔍') + '</div>' +
        '<h3>' + (rep.ok ? '未发现风险' : '当前筛选下没有问题') + '</h3>' +
        '<p>' + (rep.ok ? '执行依赖、可用/可见链、布局、子资源与信号量环均通过约定校验。' : '切换筛选条件查看其它问题。') + '</p></div>';
      return;
    }
    var shown = fs.slice(0, 200);
    list.innerHTML = shown.map(cardHtml).join('') +
      (fs.length > 200 ? '<div class="issue-more">仅渲染前 200 条；共 ' + fs.length +
        ' 条，完整数据见“报告”页签（可复制 JSON）。</div>' : '');
  }
  $('#issue-filters').addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('.filter-chip') : null;
    if (!b) return;
    state.filter = b.getAttribute('data-filter');
    $$('.filter-chip').forEach(function (x) { x.classList.toggle('active', x === b); });
    renderFindings();
  });
  $('#findings-list').addEventListener('click', function (e) {
    var actionBtn = e.target.closest ? e.target.closest('[data-action]') : null;
    var card = e.target.closest ? e.target.closest('.issue-card') : null;
    if (actionBtn) {
      var fid = actionBtn.getAttribute('data-fid');
      var f = state.report.findings.filter(function (x) { return x.id === fid; })[0];
      if (!f) return;
      if (actionBtn.getAttribute('data-action') === 'locate') locateFinding(f);
      if (actionBtn.getAttribute('data-action') === 'edit-barrier' && f.queue && f.si != null && f.ci != null) {
        selectCommand(f.queue + '#' + f.si + '#' + f.ci);
      }
      return;
    }
    if (card) {
      var f2 = state.report.findings.filter(function (x) { return x.id === card.getAttribute('data-fid'); })[0];
      if (f2) selectFinding(f2.id, false);
    }
  });
  function selectFinding(fid, fromLink) {
    state.activeFinding = fid;
    renderFindings();
    var f = state.report.findings.filter(function (x) { return x.id === fid; })[0];
    if (f && f.linkId) highlightLink(f.linkId, true);
    var card = $('[data-fid="' + fid + '"]');
    if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (f && !fromLink) locateCmd(f);
  }
  function locateFinding(f) {
    state.activeFinding = f.id;
    renderFindings();
    if (f.linkId) highlightLink(f.linkId, true);
    locateCmd(f);
  }
  function locateCmd(f) {
    if (f.queue && f.si != null && f.ci != null) {
      var el = $('[data-cmd="' + f.queue + '#' + f.si + '#' + f.ci + '"]');
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'center' });
        el.classList.add('selected');
        setTimeout(function () { el.classList.remove('selected'); }, 1600);
      }
    } else if (f.si != null) {
      var sub = $('[data-sub-key="sub#' + f.si + '"]');
      if (sub) sub.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'center' });
    }
  }

  /* ---------------- 屏障编辑器（事件委托只绑定一次） ---------------- */
  function stageLaneClass(tok) {
    if (tok === 'VERTEX_SHADER' || tok === 'FRAGMENT_SHADER' || tok === 'DRAW_INDIRECT' ||
      tok === 'VERTEX_INPUT' || tok === 'EARLY_FRAGMENT_TESTS' || tok === 'LATE_FRAGMENT_TESTS' ||
      tok === 'COLOR_ATTACHMENT_OUTPUT' || tok === 'ALL_GRAPHICS') return 'stage-gfx';
    if (tok === 'COMPUTE_SHADER') return 'stage-cmp';
    if (tok === 'TRANSFER') return 'stage-xfer';
    return '';
  }
  function accessClass(a) { return WRITE_SET[a] ? 'acc-write' : 'acc-read'; }
  function tokenChips(onList, act, side) {
    return C.CONCRETE_STAGES.concat(C.COMPOSITE_STAGES).map(function (tok) {
      var on = onList.indexOf(tok) >= 0;
      return '<button type="button" class="token-chip ' + (on ? 'on ' : '') + stageLaneClass(tok) +
        '" data-act="' + act + '" data-side="' + side + '" data-token="' + esc(tok) + '">' + esc(tok) + '</button>';
    }).join('');
  }
  function accessChips(maskArr, scope) {
    return C.ACCESS_TYPES.map(function (a) {
      var on = maskArr.indexOf(a) >= 0;
      return '<button type="button" class="token-chip ' + (on ? 'on ' + accessClass(a) : '') +
        '" data-act="toggle-acc" data-scope="' + esc(scope) + '" data-token="' + esc(a) + '">' + esc(a) + '</button>';
    }).join('');
  }
  function entryShell(kind, i, inner) {
    return '<div class="entry-row"><div class="entry-head"><span class="mono" style="font-weight:700">' + kind + '[' + i + ']</span>' +
      '<button class="btn small danger" type="button" data-act="del-entry" data-kind="' + kind + '" data-i="' + i + '" style="margin-left:auto">删除</button></div>' + inner + '</div>';
  }
  function resourceOptions(type, selected) {
    return state.doc.resources.filter(function (r) { return r.type === type; }).map(function (r) {
      return '<option value="' + esc(r.id) + '"' + (r.id === selected ? ' selected' : '') + '>' + esc(r.id) + '</option>';
    }).join('');
  }
  function layoutOptions(selected) {
    return C.LAYOUTS.map(function (l) {
      return '<option value="' + l + '"' + (l === selected ? ' selected' : '') + '>' + l + '</option>';
    }).join('');
  }
  function numField(label, value, bind) {
    return '<label>' + label + '<input type="number" data-bind="' + bind + '" value="' + (value == null ? '' : esc(value)) + '"></label>';
  }
  function imageEntryHtml(ie, i) {
    return '<div class="entry-row"><div class="entry-head"><span class="mono" style="font-weight:700">imageBarrier[' + i + ']</span>' +
      '<button class="btn small danger" type="button" data-act="del-entry" data-kind="img" data-i="' + i + '" style="margin-left:auto">删除</button></div>' +
      '<div class="entry-head"><select class="grow" data-bind="imageBarriers.' + i + '.resource">' + resourceOptions('image', ie.resource) + '</select></div>' +
      '<div class="num-grid">' +
      numField('baseMip', ie.baseMip, 'imageBarriers.' + i + '.baseMip') +
      numField('mipCount', ie.mipCount, 'imageBarriers.' + i + '.mipCount') +
      numField('baseLayer', ie.baseLayer, 'imageBarriers.' + i + '.baseLayer') +
      numField('layerCount', ie.layerCount, 'imageBarriers.' + i + '.layerCount') + '</div>' +
      '<div class="entry-head" style="margin-top:6px"><select class="grow" data-bind="imageBarriers.' + i + '.oldLayout">' + layoutOptions(ie.oldLayout) + '</select>' +
      '<span>→</span><select class="grow" data-bind="imageBarriers.' + i + '.newLayout">' + layoutOptions(ie.newLayout) + '</select></div>' +
      '<div class="field-label">srcAccessMask</div><div class="token-grid">' + accessChips(ie.srcAccessMask || [], 'img:' + i + ':src') + '</div>' +
      '<div class="field-label">dstAccessMask</div><div class="token-grid">' + accessChips(ie.dstAccessMask || [], 'img:' + i + ':dst') + '</div></div>';
  }
  function bufferEntryHtml(be, i) {
    return '<div class="entry-row"><div class="entry-head"><span class="mono" style="font-weight:700">bufferBarrier[' + i + ']</span>' +
      '<button class="btn small danger" type="button" data-act="del-entry" data-kind="buf" data-i="' + i + '" style="margin-left:auto">删除</button></div>' +
      '<div class="entry-head"><select class="grow" data-bind="bufferBarriers.' + i + '.resource">' + resourceOptions('buffer', be.resource) + '</select></div>' +
      '<div class="num-grid">' +
      numField('offset', be.offset, 'bufferBarriers.' + i + '.offset') +
      numField('size', be.size == null ? '' : be.size, 'bufferBarriers.' + i + '.size') + '</div>' +
      '<p class="editor-help">size 留空表示整个缓冲。</p>' +
      '<div class="field-label">srcAccessMask</div><div class="token-grid">' + accessChips(be.srcAccessMask || [], 'buf:' + i + ':src') + '</div>' +
      '<div class="field-label">dstAccessMask</div><div class="token-grid">' + accessChips(be.dstAccessMask || [], 'buf:' + i + ':dst') + '</div></div>';
  }
  function commandDetailHtml(k, cmd) {
    var rep = state.report;
    var fs = rep ? (findingCmdMap(rep)[k.q + '#' + k.si + '#' + k.ci] || []) : [];
    var rows = (cmd.accesses || []).map(function (a, i) {
      return '<tr><td class="mono">' + i + '</td><td>' + esc(a.resource) + '</td><td class="mono">' + esc(a.stage) +
        '</td><td class="mono">' + esc(a.access) + '</td><td class="mono">' +
        (a.mip != null ? a.mip + '/' + a.layer : (a.offset != null ? '[' + a.offset + ',' + ((a.offset || 0) + (a.size || 0)) + ')' : '—')) +
        '</td></tr>';
    }).join('');
    return '<div class="editor-card"><h4>命令详情 <span class="issue-cmd">' + esc(cmd.id || '') + '</span></h4>' +
      '<div class="editor-loc">' + k.q + ' · 提交 #' + k.si + ' ' + esc(state.doc.submissions[k.si].id) + ' · 命令 #' + k.ci + '</div>' +
      '<p class="editor-help">这是一条 ' + esc(cmdTypeLabel(cmd.type)) + ' 命令；其访存顺序由前后屏障保证，可在其前方插入屏障。</p>' +
      '<button class="btn small" type="button" data-act="insert-before-selected">＋ 在该命令前插入屏障</button></div>' +
      '<div class="editor-card"><h4>访存记录（' + (cmd.accesses || []).length + '）</h4><div style="overflow-x:auto"><table class="res-table"><thead><tr>' +
      '<th>#</th><th>资源</th><th>阶段</th><th>访存</th><th>子资源/区间</th></tr></thead><tbody>' + rows + '</tbody></table></div></div>' +
      (fs.length ? '<div class="editor-card"><h4>关联问题（' + fs.length + '）</h4>' +
        fs.map(function (f) {
          return '<div class="issue-card tone-' + (f.tone || 'critical') + '" style="cursor:default">' +
            '<span class="code-badge ' + (TONE_BADGE[f.tone] || 'CRITICAL') + '">' + esc(f.code) + '</span> ' +
            '<div class="issue-msg" style="margin:4px 0">' + esc(f.message) + '</div></div>';
        }).join('') + '</div>' : '');
  }
  function barrierCardHtml(k, d, mode) {
    var sub = state.doc.submissions[k.si] || {};
    var loc = k.q + ' · 提交 #' + k.si + ' ' + esc(sub.id || '') + ' · 命令 #' + k.ci +
      (mode === 'new' ? ' 之前（目标：' + esc((sub.commands[k.ci] && sub.commands[k.ci].id) || '') + '）' : '');
    var head = mode === 'new'
      ? '<h4>新增合并屏障</h4><div class="editor-loc">插入位置：' + loc + '</div>'
      : '<h4>编辑屏障 <span class="issue-cmd">' + esc(d.id) + '</span></h4><div class="editor-loc">' + loc + '</div>';
    var actions = mode === 'new'
      ? '<div class="editor-actions"><button class="btn primary" type="button" data-act="save-new">保存并插入</button>' +
        '<button class="btn" type="button" data-act="cancel-new">取消</button></div>' +
        '<p class="editor-help">修补算法会把同一目标命令的全部未覆盖冲突合并进这一条屏障；手动编辑时请确保 src/dst 掩码覆盖两端阶段与访存。</p>'
      : '<div class="editor-actions"><button class="btn primary" type="button" data-act="apply-existing">应用修改（进入撤销栈）</button>' +
        '<button class="btn danger" type="button" data-act="delete-barrier">删除该屏障</button></div>';
    return '<div class="editor-card">' + head + barrierFieldsHtml(d) + actions + '</div>';
  }
  function barrierFieldsHtml(d) {
    return '<label class="field-label" for="barrier-id">命令号 id</label>' +
      '<input type="text" id="barrier-id" data-bind="id" value="' + esc(d.id || '') + '" style="width:100%">' +
      '<label class="field-label">srcStageMask（等待的先前阶段，规则 eventStage ≤ mask）</label>' +
      '<div class="token-grid">' + tokenChips(d.srcStageMask || [], 'toggle-stage', 'src') + '</div>' +
      '<label class="field-label">dstStageMask（放行的后续阶段，规则 mask ≤ eventStage）</label>' +
      '<div class="token-grid">' + tokenChips(d.dstStageMask || [], 'toggle-stage', 'dst') + '</div>' +
      '<label class="field-label">memoryBarriers（全局内存屏障，覆盖所有资源的访问掩码）</label>' +
      ((d.memoryBarriers || []).map(function (m, i) {
        return entryShell('mem', i,
          '<div class="field-label" style="margin-top:2px">srcAccessMask</div><div class="token-grid">' +
          accessChips(m.srcAccessMask || [], 'mem:' + i + ':src') + '</div>' +
          '<div class="field-label">dstAccessMask</div><div class="token-grid">' +
          accessChips(m.dstAccessMask || [], 'mem:' + i + ':dst') + '</div>');
      }).join('') || '') +
      '<button class="btn small entry-add-btn" type="button" data-act="add-entry" data-kind="mem">＋ 添加 memoryBarrier</button>' +
      '<label class="field-label">imageBarriers（逐子资源 oldLayout→newLayout 转换 + 资源访问掩码）</label>' +
      ((d.imageBarriers || []).map(function (ie, i) { return imageEntryHtml(ie, i); }).join('') || '') +
      '<button class="btn small entry-add-btn" type="button" data-act="add-entry" data-kind="img">＋ 添加 imageBarrier</button>' +
      '<label class="field-label">bufferBarriers（字节区间屏障）</label>' +
      ((d.bufferBarriers || []).map(function (be, i) { return bufferEntryHtml(be, i); }).join('') || '') +
      '<button class="btn small entry-add-btn" type="button" data-act="add-entry" data-kind="buf">＋ 添加 bufferBarrier</button>';
  }
  function renderBarrierEditor() {
    var box = $('#barrier-editor');
    if (state.pending) { box.innerHTML = barrierCardHtml(state.pending, state.draft, 'new'); return; }
    if (!state.selected) {
      box.innerHTML = '<div class="empty-state"><div class="big">🛠️</div><h3>屏障编辑</h3>' +
        '<p>点击泳道中的屏障命令编辑其阶段掩码、访存掩码与布局转换；<br>或点命令左上角的 ＋ 在其前插入新屏障，也可用泳道工具栏“＋ 新增屏障”。</p></div>';
      return;
    }
    var k = state.selected;
    var sub = state.doc.submissions[k.si];
    var cmd = sub && sub.commands[k.ci];
    if (!cmd) { state.selected = null; state.draft = null; box.innerHTML = ''; return; }
    if (cmd.type !== 'barrier') { box.innerHTML = commandDetailHtml(k, cmd); return; }
    if (!state.draft || state.draft.id !== cmd.id) state.draft = clone(cmd);
    box.innerHTML = barrierCardHtml(k, state.draft, 'edit');
  }

  // 路径写入：支持 a.b.0.c 与 a[b].c 两种形式
  function draftPath(path, value, isNumber) {
    var d = state.draft;
    var segs = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(function (s) { return s !== ''; });
    for (var i = 0; i < segs.length - 1; i++) {
      var seg = segs[i];
      d = /^\d+$/.test(seg) ? d[Number(seg)] : d[seg];
    }
    var last = segs[segs.length - 1];
    var val = isNumber ? (value === '' ? null : Number(value)) : value;
    if (/^\d+$/.test(last)) d[Number(last)] = val; else d[last] = val;
  }
  function editorInput(e) {
    var el = e.target.closest ? e.target.closest('[data-bind]') : null;
    if (!el || !state.draft) return;
    draftPath(el.getAttribute('data-bind'), el.value, el.type === 'number');
  }
  function editorChange(e) {
    var el = e.target.closest ? e.target.closest('[data-bind]') : null;
    if (!el || !state.draft) return;
    draftPath(el.getAttribute('data-bind'), el.value, el.tagName === 'SELECT' ? false : el.type === 'number');
  }
  function toggleInList(list, tok) {
    var i = list.indexOf(tok);
    if (i >= 0) list.splice(i, 1); else list.push(tok);
  }
  function editorClick(e) {
    var btn = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    if (act === 'insert-before-selected' && state.selected) { startPending(state.selected.q + '#' + state.selected.si + '#' + state.selected.ci); return; }
    if (!state.draft) return;
    if (act === 'toggle-stage') {
      var side = btn.getAttribute('data-side');
      var arr = side === 'src' ? (state.draft.srcStageMask = state.draft.srcStageMask || [])
        : (state.draft.dstStageMask = state.draft.dstStageMask || []);
      toggleInList(arr, btn.getAttribute('data-token'));
      renderBarrierEditor();
    } else if (act === 'toggle-acc') {
      var mm = btn.getAttribute('data-scope').match(/^(mem|img|buf):(\d+):(src|dst)$/);
      if (!mm) return;
      var kind = mm[1], idx = Number(mm[2]), s2 = mm[3], arr2;
      if (kind === 'mem') arr2 = state.draft.memoryBarriers[idx][s2 + 'AccessMask'] =
        state.draft.memoryBarriers[idx][s2 + 'AccessMask'] || [];
      else if (kind === 'img') arr2 = state.draft.imageBarriers[idx][s2 + 'AccessMask'] =
        state.draft.imageBarriers[idx][s2 + 'AccessMask'] || [];
      else arr2 = state.draft.bufferBarriers[idx][s2 + 'AccessMask'] =
        state.draft.bufferBarriers[idx][s2 + 'AccessMask'] || [];
      toggleInList(arr2, btn.getAttribute('data-token'));
      renderBarrierEditor();
    } else if (act === 'add-entry') {
      var kind2 = btn.getAttribute('data-kind');
      var firstImg = (state.doc.resources.filter(function (r) { return r.type === 'image'; })[0] || {}).id || '';
      var firstBuf = (state.doc.resources.filter(function (r) { return r.type === 'buffer'; })[0] || {}).id || '';
      if (kind2 === 'mem') state.draft.memoryBarriers.push({ srcAccessMask: [], dstAccessMask: [] });
      if (kind2 === 'img') state.draft.imageBarriers.push({ resource: firstImg, baseMip: 0, mipCount: 1, baseLayer: 0, layerCount: 1, oldLayout: 'UNDEFINED', newLayout: 'GENERAL', srcAccessMask: [], dstAccessMask: [] });
      if (kind2 === 'buf') state.draft.bufferBarriers.push({ resource: firstBuf, offset: 0, size: null, srcAccessMask: [], dstAccessMask: [] });
      renderBarrierEditor();
    } else if (act === 'del-entry') {
      var kd = btn.getAttribute('data-kind'), di = Number(btn.getAttribute('data-i'));
      if (kd === 'mem') state.draft.memoryBarriers.splice(di, 1);
      if (kd === 'img') state.draft.imageBarriers.splice(di, 1);
      if (kd === 'buf') state.draft.bufferBarriers.splice(di, 1);
      renderBarrierEditor();
    } else if (act === 'apply-existing') {
      var k = state.selected;
      if (!k) return;
      if (!state.draft.id || !String(state.draft.id).trim()) { toast('屏障 id 不能为空', 'error'); return; }
      pushHistory();
      state.doc.submissions[k.si].commands[k.ci] = clone(state.draft);
      state.draft = clone(state.draft);
      renderAll(); runAnalysis();
      toast('屏障已修改并记入撤销栈', 'ok');
    } else if (act === 'delete-barrier') {
      var k2 = state.selected;
      if (!k2) return;
      pushHistory();
      state.doc.submissions[k2.si].commands.splice(k2.ci, 1);
      state.selected = null; state.draft = null;
      renderAll(); runAnalysis();
      toast('屏障已删除（可 Ctrl+Z 撤销）', 'ok');
    } else if (act === 'save-new') {
      var p = state.pending;
      if (!p) return;
      if (!state.draft.id || !String(state.draft.id).trim()) state.draft.id = 'ui_ins_' + Date.now().toString(36);
      var barrier = clone(state.draft);
      barrier.type = 'barrier';
      pushHistory();
      var sub = state.doc.submissions[p.si];
      if (!Array.isArray(sub.commands)) sub.commands = [];
      sub.commands.splice(p.ci, 0, barrier);
      state.pending = null;
      state.selected = { q: p.q, si: p.si, ci: p.ci };
      state.draft = clone(barrier);
      renderAll(); switchTab('barrier'); runAnalysis();
      toast('新屏障已插入（可 Ctrl+Z 撤销）', 'ok');
    } else if (act === 'cancel-new') {
      state.pending = null; state.draft = null;
      renderLanes(); renderBarrierEditor();
    }
  }
  // 编辑器事件委托在启动时绑定一次（#barrier-editor 是持久容器，innerHTML 重建不影响监听）
  $('#barrier-editor').addEventListener('click', editorClick);
  $('#barrier-editor').addEventListener('input', editorInput);
  $('#barrier-editor').addEventListener('change', editorChange);

  /* ---------------- 资源 / 信号量面板 ---------------- */
  function renderResources() {
    var rep = state.report;
    var box = $('#resources-panel');
    if (!rep) { box.innerHTML = '<div class="empty-state">分析后显示资源与信号量。</div>'; return; }
    var html = '<div class="res-section"><h4>📦 资源（' + (rep.resources || []).length + '）与堆别名</h4>' +
      '<div style="overflow-x:auto"><table class="res-table"><thead><tr><th>id</th><th>类型/规格</th><th>堆绑定</th><th>子资源布局（当前视图）</th></tr></thead><tbody>';
    (rep.resources || []).forEach(function (r) {
      var spec = r.type === 'image'
        ? ('image ' + r.mipLevels + ' mip × ' + r.arrayLayers + ' layer = ' + r.subresources + ' 子资源')
        : ('buffer ' + r.byteSize + ' B');
      var heap = r.heapId ? esc(r.heapId + '@' + r.heapOffset) : '—';
      var lay = '';
      if (r.type === 'image' && r.layouts) {
        var snaps = rep.layoutSnapshots || {};
        lay = '<div class="layout-grid">' + r.layouts.map(function (c) {
          var ml = (c.key.split('|')[1] || c.key);
          var resKey = r.id + '|' + c.key;
          // 取各队列视图中“发生过转换”的布局，否则用图形队列视图（种子=初始布局）
          var view = null;
          QUEUES.forEach(function (q) {
            var st = snaps[q] && snaps[q][resKey];
            if (st && (!view || st.layout !== (view.initial))) view = { q: q, st: st, initial: r.layouts.filter(function (x) { return x.key === c.key; })[0].layout };
          });
          if (!view) view = { q: 'graphics', st: { layout: c.layout, initialized: c.initialized }, initial: c.layout };
          var st = view.st;
          return '<span class="lay-cell lay-' + st.layout + '" title="' + esc(r.id + ' ' + c.key +
            ' 最终(' + view.q + '视图)=' + st.layout + (st.initialized ? '' : '（未初始化）') + '；初始=' + view.initial) + '">' +
            esc(ml.replace(':', '/')) + '</span>';
        }).join('') + '</div>';
      }
      html += '<tr><td class="mono"><b>' + esc(r.id) + '</b></td><td>' + esc(spec) + '</td><td class="mono">' + heap + '</td><td>' + lay + '</td></tr>';
    });
    html += '</tbody></table></div></div>';

    html += '<div class="res-section"><h4>🔔 时间线信号量（' + (rep.semaphores || []).length + '）</h4>';
    (rep.semaphoreGraph.cycles || []).forEach(function (cy) {
      html += '<div class="cycle-banner">⚠ 死锁环：' + cy.ids.map(esc).join(' → ') + ' → ' + esc(cy.ids[0]) + '</div>';
    });
    html += semGraphSvg(rep);
    (rep.semaphores || []).forEach(function (s) {
      html += '<div class="sem-card"><div class="sem-id">' + esc(s.id) + '</div>' +
        '<div class="sem-seq">initialValue=' + s.initialValue + '</div>' +
        '<div class="sem-seq">发信：' + (s.signals.length ? s.signals.map(function (x) {
          return esc(x.submissionId + '=' + x.value + '(' + x.stage + ')');
        }).join('；') : '无') + '</div>' +
        '<div class="sem-seq">等待：' + (s.waits.length ? s.waits.map(function (x) {
          return esc(x.submissionId + '≥' + x.value + '(' + x.stage + ')');
        }).join('；') : '无') + '</div></div>';
    });
    html += '<div class="sem-card"><div class="sem-id">跨队列先后边（按值匹配 s ≥ w 的最小发信）</div><div class="sem-edge-list">' +
      ((rep.semaphoreGraph.semEdges || []).map(function (e) {
        return esc(e.fromSubId + ' ──' + e.sem + ' 发' + e.signalValue + '/等' + e.waitValue + '──▶ ' + e.toSubId);
      }).join('<br>') || '无信号量边') + '</div></div>';
    html += '</div>';
    box.innerHTML = html;
  }
  function semGraphSvg(rep) {
    var g = rep.semaphoreGraph || { nodes: [], edges: [], cycles: [] };
    var qx = { graphics: 60, compute: 330, transfer: 600 };
    var perQ = { graphics: 0, compute: 0, transfer: 0 };
    var pos = {};
    (g.nodes || []).forEach(function (n) {
      var q = n.queue || 'graphics';
      var y = 40 + (perQ[q] || 0) * 56;
      perQ[q] = (perQ[q] || 0) + 1;
      pos[n.si] = { x: qx[q] != null ? qx[q] : 60, y: y };
    });
    var counts = Object.keys(perQ).map(function (q) { return perQ[q]; });
    var H = Math.max(200, (counts.length ? Math.max.apply(null, counts) : 1) * 56 + 60);
    var W = 880;
    var cycleSet = {};
    (g.cycles || []).forEach(function (c) { c.nodes.forEach(function (si) { cycleSet[si] = 1; }); });
    var edgeHtml = '';
    (g.edges || []).forEach(function (e) {
      var a = pos[e.from], b = pos[e.to];
      if (!a || !b) return;
      var isCycleEdge = e.kind === 'sem' && cycleSet[e.from] && cycleSet[e.to];
      var color = e.kind === 'queue' ? 'var(--line-strong)' : (isCycleEdge ? 'var(--critical)' : 'var(--info)');
      var width = isCycleEdge ? 2.6 : (e.kind === 'queue' ? 1 : 1.8);
      var marker = isCycleEdge ? 'url(#arrow-critical)' : (e.kind === 'sem' ? 'url(#arrow-info)' : '');
      edgeHtml += '<line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y +
        '" stroke="' + color + '" stroke-width="' + width + '" ' + (e.kind === 'queue' ? 'stroke-dasharray="3 3"' : '') +
        (marker ? ' marker-end="' + marker + '"' : '') + '/>';
    });
    var nodeHtml = (g.nodes || []).map(function (n) {
      var p = pos[n.si]; if (!p) return '';
      var cyc = cycleSet[n.si];
      var label = String(n.id);
      if (label.length > 14) label = label.slice(0, 13) + '…';
      return '<g><rect x="' + (p.x - 52) + '" y="' + (p.y - 16) + '" width="104" height="32" rx="8" ' +
        'fill="' + (cyc ? 'var(--critical-soft)' : 'var(--surface-2)') + '" stroke="' + (cyc ? 'var(--critical)' : 'var(--line-strong)') + '"/>' +
        '<text x="' + p.x + '" y="' + (p.y + 4) + '" text-anchor="middle" font-size="10" font-family="var(--mono)" fill="var(--ink-2)">' +
        esc(label) + '</text></g>';
    }).join('');
    return '<div class="sem-graph-wrap"><svg viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" role="img" aria-label="信号量依赖图">' +
      '<text x="60" y="20" font-size="11" fill="var(--muted)">graphics</text><text x="330" y="20" font-size="11" fill="var(--muted)">compute</text><text x="600" y="20" font-size="11" fill="var(--muted)">transfer</text>' +
      edgeHtml + nodeHtml + '</svg></div>';
  }

  /* ---------------- 总渲染 / 尺寸 ---------------- */
  function renderAll() {
    renderStats(state.report || { counts: {}, findings: [], byCode: {} });
    renderLanes();
    renderFindings();
    renderResources();
    renderBarrierEditor();
    if (state.report && !$('#panel-report').hidden) {
      $('#report-json').textContent = JSON.stringify(reportSummary(state.report), null, 2);
    }
    updateHistoryBtns();
  }
  var resizeT = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeT);
    resizeT = setTimeout(function () { renderLanes(); requestAnimationFrame(drawLinks); }, 120);
  });
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(function () { requestAnimationFrame(drawLinks); });
    ro.observe($('#lane-canvas'));
  }

  /* ---------------- 启动 ---------------- */
  initTheme();
  loadDocument(sampleDoc($('#sample-select').value || 'layout_and_raw_hazards'));

  window.BHV = {
    engine: BE,
    getDoc: function () { return state.doc; },
    getReport: function () { return state.report; },
    loadSample: function (key) { loadDocument(sampleDoc(key)); },
    loadDoc: loadDocument,
    repair: function () { return BE.repair(state.doc); },
    state: state
  };
})();
