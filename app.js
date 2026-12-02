/*
 * 页面逻辑：编辑 → 校验/重算 → 查询 → 画图 → 导出。
 * 引擎见 engine.js（FestEngine）。所有大数以十进制字符串经 BigInt 处理。
 */
/* global FestEngine */
(function () {
  'use strict';
  const E = FestEngine;
  const $ = function (id) { return document.getElementById(id); };

  // 内置样本（与 samples/festival-phases.json 相同，fetch 失败时兜底）
  const EMBEDDED_SAMPLE = {
    devices: [
      { id: '彩灯', period: 5, phase: '1', open: [0, 2] },
      { id: '旋门', period: 6, phase: '-2', open: [0, 3] },
      { id: '水幕', period: 4, phase: '0', open: [0, 1, 2] }
    ],
    blackouts: [['14', '20'], ['42', '45']],
    window: ['-10', '60'],
    rank: '0'
  };

  const EXPORT_CAP = 50000;

  // ---------- 状态 ----------
  // 编辑器里的机关行（全部字符串，重算时才校验）
  let editorDevices = [];
  // 上次有效模型及其结果（非法方案不替换）
  let model = null;
  let modelInfo = null;   // {steps, buildMs, devCount, ivCount}
  let deviceView = [];    // 每机关 {id, period, phase, openSet:Set<BigInt>}
  let lastQuery = null;   // {a, b, count, rank, rankBeat, rankLocal, queryMs}
  let view = { start: 0n, span: 120 };

  // ---------- 小工具 ----------
  function setStatus(msg, kind) {
    const el = $('status');
    el.textContent = msg;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function now() { return performance.now(); }
  function download(name, content, mime) {
    const blob = new Blob([content], { type: mime || 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  // 余数列表文本 → 字符串数组（校验交给引擎）
  function parseListText(text) {
    return text.split(/[\s,，、;；]+/).map(s => s.trim()).filter(Boolean);
  }
  // 停用区间文本 → [[s, e], ...]，每行两个十进制数
  function parseBlackoutsText(text, label) {
    const out = [];
    text.split(/\n+/).forEach(function (line, i) {
      const norm = line.replace(/[\[\]()（）【】]/g, ' ').replace(/\.\.|,|，|、/g, ' ');
      const parts = norm.split(/\s+/).map(s => s.trim()).filter(Boolean);
      if (parts.length === 0) return;
      if (parts.length !== 2) throw new Error(label + ' 第 ' + (i + 1) + ' 行应为两个十进制数（起点 终点）：' + line);
      out.push([parts[0], parts[1]]);
    });
    return out;
  }

  // ---------- 机关编辑表 ----------
  function renderDevices() {
    const tbody = $('devTable').querySelector('tbody');
    tbody.innerHTML = '';
    editorDevices.forEach(function (d, i) {
      const tr = document.createElement('tr');
      tr.innerHTML =
        '<td class="num">' + (i + 1) + '</td>' +
        '<td><input type="text" data-f="id" value="' + esc(d.id) + '" style="width:90px"></td>' +
        '<td><input type="text" data-f="period" value="' + esc(d.period) + '" style="width:70px"></td>' +
        '<td><input type="text" data-f="phase" value="' + esc(d.phase) + '" spellcheck="false"></td>' +
        '<td><input type="text" data-f="open" value="' + esc(d.open) + '" spellcheck="false" placeholder="如：0 2 3"></td>' +
        '<td><textarea data-f="blackouts" rows="2" spellcheck="false" placeholder="起点 终点">' + esc(d.blackouts) + '</textarea></td>' +
        '<td style="white-space:nowrap">' +
          '<button data-act="up" title="上移">↑</button> ' +
          '<button data-act="down" title="下移">↓</button> ' +
          '<button data-act="del" class="danger" title="删除">✕</button>' +
        '</td>';
      tr.querySelectorAll('input,textarea').forEach(function (el) {
        el.addEventListener('input', function () { d[el.dataset.f] = el.value; });
      });
      tr.querySelectorAll('button').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const act = btn.dataset.act;
          if (act === 'del') editorDevices.splice(i, 1);
          else if (act === 'up' && i > 0) { editorDevices.splice(i - 1, 0, editorDevices.splice(i, 1)[0]); }
          else if (act === 'down' && i < editorDevices.length - 1) { editorDevices.splice(i + 1, 0, editorDevices.splice(i, 1)[0]); }
          renderDevices();
        });
      });
      tbody.appendChild(tr);
    });
  }

  function collectRawConfig() {
    const wa = $('winA').value.trim(), wb = $('winB').value.trim();
    return {
      devices: editorDevices.map(function (d, i) {
        let bl;
        try { bl = parseBlackoutsText(d.blackouts, '机关#' + (i + 1) + '「' + d.id + '」的停用区间'); }
        catch (e) { throw e; }
        return { id: d.id || '#' + (i + 1), period: d.period.trim(), phase: d.phase.trim() || '0', open: parseListText(d.open), blackouts: bl };
      }),
      blackouts: parseBlackoutsText($('blackouts').value, '全局停用区间'),
      window: (wa === '' && wb === '') ? null : [wa, wb],
      rank: $('rank').value.trim() === '' ? null : $('rank').value.trim()
    };
  }

  // ---------- 重算 ----------
  function recompute() {
    let raw;
    try {
      raw = collectRawConfig();
    } catch (e) {
      setStatus('配置读取失败：' + e.message + '\n（保留上次有效结果）', 'err');
      return;
    }
    const t0 = now();
    let cfg, m;
    try {
      cfg = E.validateConfig(raw);
      m = E.buildModel(cfg);
    } catch (e) {
      const buildMs = (now() - t0).toFixed(1);
      if (e.overflow) {
        renderMergeInfo(e.steps, e.overflow);
        setStatus('重算被拒绝（耗时 ' + buildMs + ' ms）：' + e.message, 'err');
      } else {
        setStatus('配置非法（保留上次有效结果）：' + e.message, 'err');
      }
      return;
    }
    const buildMs = (now() - t0).toFixed(1);
    model = m;
    modelInfo = { steps: m.steps, buildMs: buildMs, devCount: cfg.devices.length, ivCount: m.intervals.length };
    deviceView = cfg.devices.map(function (d) {
      return { id: d.id, period: d.period, phase: d.phase, openSet: new Set(d.open) };
    });
    renderMergeInfo(m.steps, null);
    setStatus(
      '当前有效模型：' + cfg.devices.length + ' 个机关，共同周期 L=' + m.L.toString() +
      '，共用余数 ' + m.R.length + ' 个，停用并集 ' + m.intervals.length + ' 段（重算耗时 ' + buildMs + ' ms）', 'ok');
    // 重算后自动执行一次查询
    if (cfg.window) { $('winA').value = cfg.window[0].toString(); $('winB').value = cfg.window[1].toString(); }
    if (cfg.rank != null) $('rank').value = cfg.rank.toString();
    runQuery();
    gotoWindow();
  }

  function renderMergeInfo(steps, overflow) {
    let html = '<table><thead><tr><th>合并步</th><th>机关</th><th>周期</th><th>共同周期 L（lcm）</th><th>不同共用余数</th></tr></thead><tbody>';
    steps.forEach(function (s) {
      html += '<tr><td class="num">' + (s.index + 1) + '</td><td>' + esc(s.id) + '</td><td class="num">' +
        s.period.toString() + '</td><td class="num">' + s.L.toString() + '</td><td class="num">' + s.count + '</td></tr>';
    });
    if (overflow) {
      html += '<tr class="overflow-row"><td class="num">' + (overflow.index + 1) + '</td><td>' + esc(overflow.id) +
        '</td><td colspan="2">此步不同共用余数达 ' + overflow.count + '，超过上限 ' + E.CAP + '</td><td>已拒绝</td></tr>';
    }
    html += '</tbody></table>';
    $('mergeInfo').innerHTML = html;
  }

  // ---------- 查询 ----------
  function runQuery() {
    if (!model) { setStatus('尚无有效模型，请先成功重算。', 'err'); return; }
    let a, b, rank = null;
    try {
      a = E.parseDecBounded($('winA').value.trim(), '窗口起点 a');
      b = E.parseDecBounded($('winB').value.trim(), '窗口终点 b');
      if (a >= b) throw new Error('查询窗口需满足 a < b（半开窗口），当前 [' + a + ', ' + b + ')');
      if ($('rank').value.trim() !== '') rank = E.parseDecBounded($('rank').value.trim(), 'rank');
    } catch (e) {
      setStatus('查询参数非法（保留上次结果）：' + e.message, 'err');
      return;
    }
    const t0 = now();
    const count = model.countSync(a, b);
    let rankBeat = null, rankLocal = null;
    if (rank != null) {
      rankBeat = model.kth(rank);
      if (rankBeat != null) rankLocal = model.localResidues(rankBeat);
    }
    const queryMs = (now() - t0).toFixed(2);
    lastQuery = { a: a, b: b, count: count, rank: rank, rankBeat: rankBeat, rankLocal: rankLocal, queryMs: queryMs };
    renderQueryResult();
    draw();
  }

  function renderQueryResult() {
    const q = lastQuery;
    if (!q) { $('queryResult').innerHTML = ''; return; }
    let html = '<div class="result-grid">';
    html += '<div class="result-box"><div class="k">窗口 [' + esc(q.a.toString()) + ', ' + esc(q.b.toString()) + ') 内同拍总数</div>' +
      '<div class="v big">' + esc(q.count.toString()) + '</div></div>';
    if (q.rank != null) {
      if (q.rankBeat == null) {
        html += '<div class="result-box"><div class="k">从 0 起第 ' + esc(q.rank.toString()) + ' 次同拍</div>' +
          '<div class="v">不存在（共用余数为空，永不同拍）</div></div>';
      } else {
        html += '<div class="result-box"><div class="k">从 0 起第 ' + esc(q.rank.toString()) + ' 次同拍</div>' +
          '<div class="v big">' + esc(q.rankBeat.toString()) + '</div>' +
          '<div class="k">' + (q.rankBeat >= q.a && q.rankBeat < q.b ? '✓ 落在查询窗口内' : '不在查询窗口内') + '</div></div>';
        html += '<div class="result-box"><div class="k">该拍各机关局部余数 (t−相位) mod 周期</div><div class="v">' +
          q.rankLocal.map(function (x) { return esc(x.id) + ': ' + x.residue.toString(); }).join('　') + '</div></div>';
      }
    }
    html += '</div>';
    $('queryResult').innerHTML = html;
    $('timing').textContent =
      '重算 ' + (modelInfo ? modelInfo.buildMs : '-') + ' ms（上限 8000）　·　本次计数/定位 ' + q.queryMs + ' ms（上限 1000）';
  }

  // ---------- 画图 ----------
  const ROW_H = 20, LABEL_W = 96, AXIS_H = 34;
  function draw() {
    const cv = $('canvas');
    const hint = $('canvasHint');
    const W = cv.clientWidth || cv.parentElement.clientWidth - 32;
    if (!model) {
      cv.height = 60;
      const ctx0 = cv.getContext('2d');
      ctx0.clearRect(0, 0, W, 60);
      hint.textContent = '尚无有效模型。';
      return;
    }
    const span = view.span;
    const rows = 1 + deviceView.length + 1; // 停用 + 各机关 + 同拍
    cv.width = W;
    cv.height = rows * ROW_H + AXIS_H + 6;
    const ctx = cv.getContext('2d');
    const plotW = W - LABEL_W - 8;
    const colW = plotW / span;

    ctx.font = '11px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';

    const labels = ['停用并集'].concat(deviceView.map(d => d.id)).concat(['同拍']);
    // 行标签
    ctx.fillStyle = '#8b98a8';
    labels.forEach(function (lb, r) {
      ctx.fillText(lb.slice(0, 8), 6, r * ROW_H + ROW_H / 2);
    });
    // 逐拍填色
    for (let i = 0; i < span; i++) {
      const t = view.start + BigInt(i);
      const x = LABEL_W + i * colW;
      const w = Math.max(colW, 0.6);
      const bl = model.blackedOut(t);
      if (bl) { ctx.fillStyle = '#a03c3c'; ctx.fillRect(x, 2, w, ROW_H - 4); }
      else { ctx.fillStyle = '#232a34'; ctx.fillRect(x, 2, w, ROW_H - 4); }
      let allOpen = true;
      for (let d = 0; d < deviceView.length; d++) {
        const dv = deviceView[d];
        const u = ((t - dv.phase) % dv.period + dv.period) % dv.period;
        const open = dv.openSet.has(u);
        if (!open) allOpen = false;
        ctx.fillStyle = open ? '#3fb96f' : '#2a313c';
        ctx.fillRect(x, (1 + d) * ROW_H + 2, w, ROW_H - 4);
      }
      ctx.fillStyle = (allOpen && !bl) ? '#ffd75e' : '#2a313c';
      ctx.fillRect(x, (rows - 1) * ROW_H + 2, w, ROW_H - 4);
    }
    // 标记线
    const axisY = rows * ROW_H;
    function markAt(t, color, dashed) {
      if (t < view.start || t > view.start + BigInt(span)) return;
      const x = LABEL_W + Number(t - view.start) * colW;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.setLineDash(dashed ? [4, 3] : []);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, axisY); ctx.stroke();
      ctx.setLineDash([]);
    }
    if (lastQuery) {
      markAt(lastQuery.a, '#4da3ff', false);
      markAt(lastQuery.b, '#4da3ff', true);
      if (lastQuery.rankBeat != null) markAt(lastQuery.rankBeat, '#ff8c42', false);
    }
    // 轴刻度：起点/中点/终点拍号
    ctx.fillStyle = '#8b98a8';
    const mid = view.start + BigInt(span >> 1);
    ctx.textAlign = 'left'; ctx.fillText(view.start.toString(), LABEL_W, axisY + 12);
    ctx.textAlign = 'center'; ctx.fillText(mid.toString(), LABEL_W + plotW / 2, axisY + 12);
    ctx.textAlign = 'right'; ctx.fillText((view.start + BigInt(span)).toString(), LABEL_W + plotW, axisY + 12);
    ctx.textAlign = 'left';
    ctx.fillText('拍号 →', 6, axisY + 12);
    hint.textContent = '视图 [' + view.start.toString() + ', ' + (view.start + BigInt(span)).toString() +
      ')，每列 1 拍，共 ' + span + ' 拍。';
  }

  function clampSpan(n) { return Math.max(8, Math.min(600, Math.round(n) || 120)); }
  function syncViewInputs() {
    $('viewStart').value = view.start.toString();
    $('viewSpan').value = String(view.span);
  }
  function gotoWindow() {
    if (!lastQuery) return;
    const w = lastQuery.b - lastQuery.a;
    view.start = lastQuery.a;
    view.span = w > 0n && w <= 600n ? Number(w) : 120;
    syncViewInputs(); draw();
  }
  function gotoRank() {
    if (!lastQuery || lastQuery.rankBeat == null) return;
    view.start = lastQuery.rankBeat - BigInt(view.span >> 1);
    syncViewInputs(); draw();
  }

  // ---------- 导出 ----------
  function disambiguatedIds() {
    const seen = {};
    return model.devices.map(function (d, i) {
      const base = d.id;
      if (seen[base]) { seen[base]++; return base + '#' + seen[base]; }
      seen[base] = 1;
      return base;
    });
  }
  function collectExport() {
    if (!model || !lastQuery) { setStatus('请先成功重算并执行一次查询。', 'err'); return null; }
    const q = lastQuery;
    const en = model.enumHits(q.a, q.b, EXPORT_CAP);
    const ids = disambiguatedIds();
    const hits = en.hits.map(function (t) {
      const local = {};
      model.localResidues(t).forEach(function (x, i) { local[ids[i]] = x.residue.toString(); });
      return { t: t.toString(), local: local };
    });
    return { q: q, ids: ids, hits: hits, truncated: en.truncated };
  }
  function exportJSON() {
    const data = collectExport();
    if (!data) return;
    const obj = {
      window: [data.q.a.toString(), data.q.b.toString()],
      total: data.q.count.toString(),
      exported: data.hits.length,
      truncated: data.truncated,
      devices: data.ids,
      hits: data.hits
    };
    download('festival-sync-hits.json', JSON.stringify(obj, null, 2), 'application/json');
  }
  function csvCell(s) {
    s = String(s);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function exportCSV() {
    const data = collectExport();
    if (!data) return;
    const lines = [];
    lines.push('# 窗口,[' + data.q.a.toString() + ', ' + data.q.b.toString() + '),总数,' + data.q.count.toString() +
      (data.truncated ? ',已截断(上限' + EXPORT_CAP + ')' : ''));
    lines.push(['t'].concat(data.ids.map(csvCell)).join(','));
    data.hits.forEach(function (h) {
      lines.push([h.t].concat(data.ids.map(function (id) { return h.local[id]; })).join(','));
    });
    download('festival-sync-hits.csv', '﻿' + lines.join('\n'), 'text/csv');
  }

  // ---------- 导入 ----------
  function fillEditor(cfg) {
    editorDevices = (cfg.devices || []).map(function (d) {
      return {
        id: String(d.id == null ? '' : d.id),
        period: String(d.period),
        phase: String(d.phase == null ? '0' : d.phase),
        open: (d.open || []).join(' '),
        blackouts: (d.blackouts || []).map(iv => iv[0] + ' ' + iv[1]).join('\n')
      };
    });
    $('blackouts').value = (cfg.blackouts || []).map(iv => iv[0] + ' ' + iv[1]).join('\n');
    if (cfg.window) { $('winA').value = String(cfg.window[0]); $('winB').value = String(cfg.window[1]); }
    $('rank').value = cfg.rank == null ? '' : String(cfg.rank);
    renderDevices();
  }
  function importConfig(obj, sourceName) {
    try {
      fillEditor(obj);
      setStatus('已导入 ' + sourceName + '，正在重算…');
      recompute();
    } catch (e) {
      setStatus('导入失败：' + e.message, 'err');
    }
  }
  function loadSampleViaFetch() {
    fetch('samples/festival-phases.json', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (obj) { importConfig(obj, 'samples/festival-phases.json'); })
      .catch(function () { importConfig(EMBEDDED_SAMPLE, '内置样本（fetch 不可用）'); });
  }

  // ---------- 事件 ----------
  $('btnAddDev').addEventListener('click', function () {
    if (editorDevices.length >= E.MAX_DEVICES) { setStatus('机关数量已达上限 ' + E.MAX_DEVICES + '。', 'err'); return; }
    editorDevices.push({ id: '机关' + (editorDevices.length + 1), period: '4', phase: '0', open: '0', blackouts: '' });
    renderDevices();
  });
  $('btnRecompute').addEventListener('click', recompute);
  $('btnQuery').addEventListener('click', runQuery);
  $('btnFetch').addEventListener('click', loadSampleViaFetch);
  $('btnSample').addEventListener('click', function () { importConfig(EMBEDDED_SAMPLE, '内置样本'); });
  $('fileInput').addEventListener('change', function (ev) {
    const f = ev.target.files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = function () {
      try { importConfig(JSON.parse(rd.result), f.name); }
      catch (e) { setStatus('文件不是合法 JSON：' + e.message, 'err'); }
    };
    rd.readAsText(f);
    ev.target.value = '';
  });
  $('btnExportCfg').addEventListener('click', function () {
    let raw;
    try { raw = collectRawConfig(); }
    catch (e) { setStatus('配置读取失败：' + e.message, 'err'); return; }
    download('festival-phases-edited.json', JSON.stringify(raw, null, 2), 'application/json');
  });
  $('btnExportJSON').addEventListener('click', exportJSON);
  $('btnExportCSV').addEventListener('click', exportCSV);

  $('btnPrev').addEventListener('click', function () { view.start -= BigInt(view.span); syncViewInputs(); draw(); });
  $('btnNext').addEventListener('click', function () { view.start += BigInt(view.span); syncViewInputs(); draw(); });
  $('btnZoomIn').addEventListener('click', function () {
    const c = view.start + BigInt(view.span >> 1);
    view.span = clampSpan(view.span / 2);
    view.start = c - BigInt(view.span >> 1);
    syncViewInputs(); draw();
  });
  $('btnZoomOut').addEventListener('click', function () {
    const c = view.start + BigInt(view.span >> 1);
    view.span = clampSpan(view.span * 2);
    view.start = c - BigInt(view.span >> 1);
    syncViewInputs(); draw();
  });
  $('btnGotoWindow').addEventListener('click', gotoWindow);
  $('btnGotoRank').addEventListener('click', gotoRank);
  $('btnRedraw').addEventListener('click', function () {
    try {
      view.start = E.parseDecBounded($('viewStart').value.trim(), '视图起点');
      view.span = clampSpan(parseInt($('viewSpan').value, 10));
    } catch (e) { setStatus(e.message, 'err'); return; }
    syncViewInputs(); draw();
  });
  window.addEventListener('resize', draw);

  // ---------- 启动 ----------
  renderDevices();
  loadSampleViaFetch();
})();
