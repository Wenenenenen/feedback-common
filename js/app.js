/*!
 * Boom Replay 应用控制器：导入 / 规划 / 跳帧检查 / 播放 / 表格 / 导出。
 * 依赖 js/boom-core.js、js/view3d.js、js/timeline.js（均为全局，无模块打包）。
 */
(function () {
  'use strict';

  var Core = window.BoomCore;
  var $ = function (id) { return document.getElementById(id); };

  var state = {
    rawName: '',
    result: null,
    doc: null,
    records: [],
    stats: null,
    frame: 0,
    follow: true,
    tier: 0,
    selectedBoxId: null,
    playing: false,
    fps: 24,
    loop: true,
    showExpanded: true,
    showGrid: true,
    showTicks: true,
    scrollTable: false
  };

  var view, timeline;
  var loadSeq = 0;
  var rafId = null, lastTs = 0, acc = 0;
  var lastCurRow = null;

  /* ---------------- 小工具 ---------------- */

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function fmtCoord(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    if (Number.isInteger(n)) return String(n);
    return n.toFixed(4);
  }
  function toast(msg, type) {
    var stack = $('toastStack');
    while (stack.children.length >= 3) stack.removeChild(stack.firstChild);
    var el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    var dot = document.createElement('span');
    dot.className = 't-dot';
    var txt = document.createElement('span');
    txt.textContent = msg;
    el.appendChild(dot); el.appendChild(txt);
    stack.appendChild(el);
    setTimeout(function () {
      el.classList.add('leaving');
      setTimeout(function () { el.remove(); }, 240);
    }, 3400);
  }
  function downloadText(filename, text, mime) {
    var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }
  function stamp() {
    return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  }

  /* ---------------- 载入数据 ---------------- */

  async function loadObject(raw, name, opts) {
    opts = opts || {};
    var mySeq = ++loadSeq;
    stopPlay();
    var v = Core.validateDocument(raw);
    if (!v.ok) {
      renderValidation(v);
      if (!opts.silent) toast('导入失败：' + v.errors[0], 'err');
      return false;
    }
    renderValidation(v);
    if (!opts.silent) $('stageChip').innerHTML = '<span class="dot"></span><span>正在规划档位…</span>';
    try {
      var result = await Core.planAsync(raw, function (p, done, total) {
        if (opts.silent) return;
        var chip = $('stageChip');
        if (chip) chip.innerHTML = '<span class="dot"></span><span>正在规划档位 ' + done + ' / ' + total + ' 帧…</span>';
      });
      if (mySeq !== loadSeq) return false; // 已有更新的载入
      if (!result.ok) { renderValidation(result); if (!opts.silent) toast('规划失败：' + result.errors[0], 'err'); return false; }

      state.result = result;
      state.doc = result.data;
      state.records = result.records;
      state.stats = result.stats;
      state.rawName = name || '未命名数据';
      state.frame = 0;
      state.follow = true;
      state.tier = result.records[0].tier;
      state.selectedBoxId = null;
      state.scrollTable = false;

      $('sourcePill').textContent = state.rawName.length > 26 ? state.rawName.slice(0, 25) + '…' : state.rawName;
      $('sourcePill').title = state.rawName;

      buildDataSummary();
      buildBoxList();
      buildTable();
      timeline.setData(state.records);
      view.setScene({ frames: state.doc.frames, boxes: state.doc.boxes, radius: state.doc.radius });
      syncControls();
      renderAll();
      if (!opts.silent) toast('已载入 ' + state.rawName + '：' + state.stats.frameCount + ' 帧 / ' + state.stats.boxCount + ' 个挡盒', 'ok');
      return true;
    } catch (err) {
      toast('计算异常：' + (err && err.message ? err.message : err), 'err');
      return false;
    }
  }

  function renderValidation(v) {
    var box = $('validationBox');
    var msgs = [];
    if (v && v.errors && v.errors.length) msgs.push({ kind: 'err', items: v.errors });
    if (v && v.warnings && v.warnings.length) msgs.push({ kind: 'warn', items: v.warnings });
    if (!msgs.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.className = 'validation ' + (msgs.some(function (m) { return m.kind === 'err'; }) ? 'err' : 'warn');
    box.innerHTML = msgs.map(function (m) {
      return '<div><b>' + (m.kind === 'err' ? '错误（未载入）' : '提示') + '</b></div><ul>' +
        m.items.map(function (s) { return '<li>' + escapeHtml(s) + '</li>'; }).join('') + '</ul>';
    }).join('');
  }

  async function handleFile(file) {
    if (!file) return;
    if (file.size > 16 * 1024 * 1024) { toast('文件超过 16MB 上限', 'err'); return; }
    try {
      var text = await file.text();
      var raw = JSON.parse(text);
      await loadObject(raw, file.name);
    } catch (err) {
      toast('JSON 读取失败：' + (err && err.message ? err.message : err), 'err');
    }
  }

  /* ---------------- 概览 / 表格 / 盒列表（构建一次，逐帧更新） ---------------- */

  function buildDataSummary() {
    var s = state.stats, d = state.doc;
    var cells = [
      { k: '帧数 frames', v: s.frameCount, cls: '' },
      { k: '挡盒 boxes', v: s.boxCount, cls: '' },
      { k: '镜头半宽 radius', v: d.radius, cls: 'accent' },
      { k: '每帧伸长 extend（档）', v: d.extend, cls: 'ceil' },
      { k: '切镜帧', v: s.cutFrames, cls: 'accent' },
      { k: '阻塞帧', v: s.blockedFrames, cls: s.blockedFrames > 0 ? 'bad' : 'good' },
      { k: '平均实际档', v: s.avgTier.toFixed(1), cls: '' },
      { k: '最高档', v: s.maxTier === null ? '—' : s.maxTier, cls: 'good' },
      { k: '最低档', v: s.minTier === null ? '—' : s.minTier, cls: '' }
    ];
    $('dataSummary').innerHTML = cells.map(function (c) {
      return '<div class="stat"><span class="k">' + escapeHtml(c.k) + '</span>' +
        '<span class="v ' + c.cls + '">' + c.v + '</span></div>';
    }).join('');
  }

  function buildTable() {
    var tb = $('frameTbody');
    tb.innerHTML = state.records.map(function (r) {
      var cam = r.camera;
      var cutCell = r.cut
        ? '<td class="ctr"><span class="cell-cut" title="切镜帧">切</span></td>'
        : '<td class="ctr"><span class="cell-faint" style="color:var(--fg-faint)">·</span></td>';
      var statusCell = r.blocked
        ? '<td><span class="cell-block">阻塞</span></td>'
        : '<td><span class="cell-ok">正常</span></td>';
      var ids = r.blockerIds.length ? r.blockerIds.join(', ')
        : (r.activeBoxIds.length ? r.activeBoxIds.join(', ') : '—');
      var idTitle = r.blockerIds.length ? ('阻塞盒：' + r.blockerIds.join(', '))
        : (r.activeBoxIds.length ? ('启用盒：' + r.activeBoxIds.join(', ')) : '本帧无启用盒');
      return '<tr data-frame="' + r.frame + '" class="' + (r.blocked ? 'blocked-row' : '') + '" title="点击跳转到第 ' + r.frame + ' 帧">' +
        '<td class="num">' + r.frame + '</td>' +
        cutCell + statusCell +
        '<td class="num cell-tier">' + r.tier + '</td>' +
        '<td class="num">' + r.ceiling + '</td>' +
        '<td class="num" title="camera.x=' + cam.x + '">' + fmtCoord(cam.x) + '</td>' +
        '<td class="num" title="camera.y=' + cam.y + '">' + fmtCoord(cam.y) + '</td>' +
        '<td class="num" title="camera.z=' + cam.z + '">' + fmtCoord(cam.z) + '</td>' +
        '<td class="cell-ids" title="' + escapeHtml(idTitle) + '">' + escapeHtml(ids) + '</td>' +
        '</tr>';
    }).join('');
    $('tableCount').textContent = state.records.length + ' 行';
    lastCurRow = null;
  }

  function buildBoxList() {
    var list = $('boxList');
    if (!state.doc.boxes.length) {
      list.innerHTML = '<div class="box-empty">该数据没有挡盒，所有档位均可用。</div>';
      return;
    }
    list.innerHTML = '';
    state.doc.boxes.forEach(function (b) {
      var row = document.createElement('div');
      row.className = 'box-row';
      row.dataset.id = String(b.id);
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      var color = b.kind === 'arm' ? 'var(--c-arm)' : 'var(--c-point)';
      row.innerHTML =
        '<span class="box-dot" style="--bc:' + color + '"></span>' +
        '<span class="box-id">#' + escapeHtml(b.id) + '</span>' +
        '<span class="box-meta">' +
          '<span class="bm-line1">' +
            '<span class="kind-tag ' + b.kind + '">' + (b.kind === 'arm' ? '挡臂 arm' : '挡机位 point') + '</span>' +
            '<span>窗 [' + b.from + ', ' + b.to + ')</span>' +
          '</span>' +
          '<span class="bm-range"></span>' +
        '</span>' +
        '<span class="box-result"></span>';
      row.addEventListener('click', function () { selectBox(b.id); });
      row.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectBox(b.id); }
      });
      list.appendChild(row);
    });
  }

  function boxById(id) {
    return state.doc.boxes.find(function (b) { return String(b.id) === String(id); });
  }

  function updateBoxRows() {
    if (!state.doc) return;
    var t = effectiveTier();
    var activeCount = 0, hitCount = 0;
    var rows = $('boxList').querySelectorAll('.box-row');
    rows.forEach(function (row) {
      var b = boxById(row.dataset.id);
      if (!b) return;
      var info = Core.inspectBox(state.doc, state.frame, b, t);
      if (info.active) activeCount++;
      if (info.hit) hitCount++;
      row.classList.toggle('inactive', !info.active);
      row.classList.toggle('hit', info.hit);
      row.classList.toggle('selected', String(state.selectedBoxId) === String(b.id));
      var rangeEl = row.querySelector('.bm-range');
      var resEl = row.querySelector('.box-result');
      if (!info.active) {
        rangeEl.textContent = '本帧不在半开窗 [' + b.from + ', ' + b.to + ') 内';
        resEl.textContent = '未启用';
        resEl.className = 'box-result off';
      } else if (info.range) {
        rangeEl.textContent = '禁档区间 [' + info.range.lo + ', ' + info.range.hi + ']' +
          (b.kind === 'arm' && info.range.hi === 1024 ? '（后缀，含更高档）' : '');
        if (info.hit) { resEl.textContent = '碰撞'; resEl.className = 'box-result hit'; }
        else { resEl.textContent = '通过'; resEl.className = 'box-result miss'; }
      } else {
        rangeEl.textContent = '几何上不与本臂段/机位轨迹相交';
        resEl.textContent = '通过';
        resEl.className = 'box-result miss';
      }
    });
    var pill = $('boxHitPill');
    if (!activeCount) { pill.textContent = '本帧无启用盒'; pill.className = 'pill'; }
    else if (hitCount > 0) { pill.textContent = hitCount + ' / ' + activeCount + ' 盒碰撞'; pill.className = 'pill pill-bad'; }
    else { pill.textContent = '0 / ' + activeCount + ' 盒碰撞'; pill.className = 'pill pill-good'; }
  }

  function updateTableCursor() {
    var tb = $('frameTbody');
    var row = tb.querySelector('tr[data-frame="' + state.frame + '"]');
    if (lastCurRow && lastCurRow !== row) lastCurRow.classList.remove('cur');
    if (row) {
      row.classList.add('cur');
      lastCurRow = row;
      if (state.scrollTable) row.scrollIntoView({ block: 'nearest' });
    }
    state.scrollTable = false;
  }

  function selectBox(id) {
    state.selectedBoxId = (String(state.selectedBoxId) === String(id)) ? null : id;
    renderAll();
    if (state.selectedBoxId !== null) {
      var row = $('boxList').querySelector('.box-row[data-id="' + cssEscapeAttr(id) + '"]');
      if (row) row.scrollIntoView({ block: 'nearest' });
    }
  }
  function cssEscapeAttr(s) { return String(s).replace(/"/g, '\\"'); }

  /* ---------------- 当前帧面板 ---------------- */

  function effectiveTier() {
    if (!state.records.length) return 0;
    return state.follow ? state.records[state.frame].tier : state.tier;
  }

  function renderChip() {
    var rec = state.records[state.frame];
    var t = effectiveTier();
    var chip = $('stageChip');
    // 保留 stage-hud/hud-tc 的定位类，只切换状态修饰类
    var mod = (state.follow && rec.blocked) ? ' is-bad' : (rec.cut ? ' is-cut' : '');
    chip.className = 'stage-hud hud-tc status-chip' + mod;
    var phase = state.follow ? (rec.blocked ? '阻塞' : (rec.cut ? '切镜' : '续镜')) : '检查档';
    chip.innerHTML = '<span class="dot"></span><span>帧 ' + state.frame +
      ' · 档 ' + t + (state.follow ? '' : '（实际 ' + rec.tier + '）') +
      ' · ' + phase + ' · 上限 ' + rec.ceiling + '</span>';
  }

  function renderFrameCard() {
    var rec = state.records[state.frame];
    var d = state.doc;
    var fr = d.frames[state.frame];
    var t = effectiveTier();
    var pCheck = Core.cameraAtTier(fr, t);
    var badges = $('frameBadges');
    var cutBadge = rec.firstFrame
      ? '<span class="badge b-cut">首帧 · 视为切镜</span>'
      : rec.cut ? '<span class="badge b-cut">切镜 cut</span>' : '<span class="badge">续镜</span>';
    var stateBadge = rec.blocked
      ? '<span class="badge b-bad">候选全禁 · 阻塞</span>'
      : '<span class="badge b-ok">档位可用</span>';
    badges.innerHTML = cutBadge + stateBadge;

    var heroNote = rec.blocked
      ? '所有候选档均被禁，记录零档并标阻塞'
      : (rec.cut ? '切镜：全档取最大可用' : '续镜：受伸长上限约束');
    var ruleText;
    if (rec.blocked) {
      ruleText = rec.cut
        ? '本帧为切镜帧（' + (rec.firstFrame ? '首帧恒切' : 'cut=true') + '），但 0..1024 全档均被启用挡盒禁止 → 记 <b>tier=0</b> 并标 <b>blocked</b>'
        : '续镜上限 = 上拍实际档 <b>' + rec.prevTier + '</b> + extend <b>' + d.extend + '</b> = <b>' + rec.ceiling +
          '</b>；0..' + rec.ceiling + ' 档全部被禁 → 记 <b>tier=0</b> 并标 <b>blocked</b>';
    } else if (rec.cut) {
      ruleText = rec.firstFrame
        ? '首帧按规则视为切镜：在 0..1024 全档中取最大可用档 → <b>' + rec.tier + '</b>'
        : '本帧 cut=true（切镜）：忽略上拍档约束，在 0..1024 全档中取最大可用档 → <b>' + rec.tier + '</b>';
    } else {
      ruleText = '续镜：上拍实际档 <b>' + rec.prevTier + '</b> + extend <b>' + d.extend + '</b> = 上限 <b>' + rec.ceiling +
        '</b>；在 0..' + rec.ceiling + ' 中取最大可用档 → <b>' + rec.tier + '</b>';
    }

    $('frameDecision').innerHTML =
      '<div class="tier-hero' + (rec.blocked ? ' blocked' : '') + '">' +
        '<span class="th-label">实际档</span>' +
        '<span class="th-tier">' + rec.tier + '</span>' +
        '<span class="th-max">/ 1024</span>' +
        '<span class="th-note">' + heroNote + '</span>' +
      '</div>' +
      '<div class="rule-line' + (rec.cut ? ' cut' : '') + '">' + ruleText + '</div>' +
      '<div class="coord-grid">' +
        '<span class="ck">跟随原点 look</span><span class="cv">[' + fr.look.join(', ') + ']</span>' +
        '<span class="ck">理想机位 ideal</span><span class="cv">[' + fr.ideal.join(', ') + ']</span>' +
        '<span class="ck">实际机位 P(' + rec.tier + ')</span><span class="cv" title="' + rec.camera.x + ',' + rec.camera.y + ',' + rec.camera.z + '">[' +
          fmtCoord(rec.camera.x) + ', ' + fmtCoord(rec.camera.y) + ', ' + fmtCoord(rec.camera.z) + ']</span>' +
        '<span class="ck">检查档机位 P(' + t + ')</span><span class="cv" title="' + pCheck[0] + ',' + pCheck[1] + ',' + pCheck[2] + '">[' +
          fmtCoord(pCheck[0]) + ', ' + fmtCoord(pCheck[1]) + ', ' + fmtCoord(pCheck[2]) + ']</span>' +
        '<span class="ck">本帧启用盒</span><span class="cv">' + (rec.activeBoxIds.length ? escapeHtml(rec.activeBoxIds.join(', ')) : '无') + '</span>' +
      '</div>';
  }

  function renderView() {
    if (!state.doc) return;
    var t = effectiveTier();
    var rec = state.records[state.frame];
    var fr = state.doc.frames[state.frame];
    var P = Core.cameraAtTier(fr, t);
    var armHit = false, pointHit = false;
    var boxesView = state.doc.boxes.map(function (b) {
      var info = Core.inspectBox(state.doc, state.frame, b, t);
      if (info.hit) { if (b.kind === 'arm') armHit = true; else pointHit = true; }
      return {
        id: b.id, kind: b.kind, min: b.min, max: b.max,
        emin: info.expanded.min, emax: info.expanded.max,
        active: info.active, hit: info.hit, contact: info.contact,
        selected: String(state.selectedBoxId) === String(b.id),
        hover: view.hoverId === b.id
      };
    });
    view.render({
      O: fr.look, I: fr.ideal, P: P, tier: t,
      tierLabel: state.follow ? '实际档 ' + t : '检查档 ' + t + ' · 实际 ' + rec.tier,
      armHit: armHit, pointHit: pointHit,
      radius: state.doc.radius,
      boxes: boxesView,
      showExpanded: state.showExpanded,
      showGrid: state.showGrid,
      showTicks: state.showTicks
    });
  }

  function renderAll() {
    if (!state.result) return;
    syncControls();
    renderChip();
    renderFrameCard();
    updateBoxRows();
    updateTableCursor();
    timeline.setFrame(state.frame);
    renderView();
  }

  function syncControls() {
    var n = state.records.length;
    var fr = $('frameRange');
    fr.max = String(Math.max(0, n - 1));
    fr.value = String(state.frame);
    $('frameInput').max = String(Math.max(0, n - 1));
    $('frameInput').value = String(state.frame);
    $('frameTotal').textContent = '/ ' + (n - 1);
    var t = effectiveTier();
    $('tierRange').value = String(t);
    $('tierInput').value = String(t);
    $('tgFollow').checked = state.follow;
    $('playIcon').textContent = state.playing ? '❚❚' : '▶';
  }

  /* ---------------- 跳帧 / 档位 / 播放 ---------------- */

  function seekFrame(f, opts) {
    if (!state.records.length) return;
    opts = opts || {};
    var n = state.records.length;
    f = Math.max(0, Math.min(n - 1, Math.round(f)));
    state.frame = f;
    if (state.follow) state.tier = state.records[f].tier;
    state.scrollTable = !!opts.user;
    renderAll();
  }

  function setInspectTier(t) {
    t = Math.max(0, Math.min(Core.TIERS, Math.round(t)));
    state.tier = t;
    state.follow = false;
    renderAll();
  }
  function setFollow(on) {
    state.follow = !!on;
    if (state.follow) state.tier = state.records[state.frame].tier;
    renderAll();
  }

  function startPlay() {
    if (!state.records.length || state.playing) return;
    state.playing = true;
    lastTs = 0; acc = 0;
    $('playIcon').textContent = '❚❚';
    rafId = requestAnimationFrame(playLoop);
  }
  function stopPlay() {
    state.playing = false;
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    var icon = $('playIcon');
    if (icon) icon.textContent = '▶';
  }
  function togglePlay() { state.playing ? stopPlay() : startPlay(); }

  function playLoop(ts) {
    if (!state.playing) return;
    if (!lastTs) lastTs = ts;
    acc += ts - lastTs;
    lastTs = ts;
    var stepMs = 1000 / state.fps;
    while (acc >= stepMs) {
      acc -= stepMs;
      if (state.frame + 1 >= state.records.length) {
        if (state.loop) { seekFrame(0); }
        else { stopPlay(); return; }
      } else {
        seekFrame(state.frame + 1);
      }
    }
    rafId = requestAnimationFrame(playLoop);
  }

  /* ---------------- 导出 ---------------- */

  function exportCSV() {
    if (!state.result) { toast('请先载入数据', 'err'); return; }
    var csv = Core.recordsToCSV(state.result);
    downloadText('camera-boom-frames-' + stamp() + '.csv', csv, 'text/csv;charset=utf-8');
    toast('已导出逐帧 CSV（' + state.records.length + ' 行）', 'ok');
  }
  function exportJSON() {
    if (!state.result) { toast('请先载入数据', 'err'); return; }
    var json = Core.recordsToJSON(state.result, state.rawName);
    downloadText('camera-boom-records-' + stamp() + '.json', json, 'application/json;charset=utf-8');
    toast('已导出逐帧 JSON（' + state.records.length + ' 条记录）', 'ok');
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindEvents() {
    $('btnImport').addEventListener('click', function () { $('fileInput').click(); });
    $('fileInput').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      handleFile(f);
      e.target.value = ''; // 允许重复选同一文件
    });
    $('btnSample').addEventListener('click', function () {
      if (window.SAMPLE_CAMERA_BOOM) loadObject(window.SAMPLE_CAMERA_BOOM, 'samples/camera-boom.json（内置）');
      else toast('内置样例缺失', 'err');
    });
    $('btnExportCSV').addEventListener('click', exportCSV);
    $('btnExportJSON').addEventListener('click', exportJSON);

    $('btnPlay').addEventListener('click', togglePlay);
    $('btnPrev').addEventListener('click', function () { stopPlay(); seekFrame(state.frame - 1, { user: true }); });
    $('btnNext').addEventListener('click', function () { stopPlay(); seekFrame(state.frame + 1, { user: true }); });

    $('frameRange').addEventListener('input', function (e) { seekFrame(+e.target.value, { user: true }); });
    $('frameInput').addEventListener('change', function (e) {
      var v = parseInt(e.target.value, 10);
      if (!isNaN(v)) seekFrame(v, { user: true });
      else syncControls();
    });

    $('tierRange').addEventListener('input', function (e) { setInspectTier(+e.target.value); });
    $('tierInput').addEventListener('change', function (e) {
      var v = parseInt(e.target.value, 10);
      if (!isNaN(v)) setInspectTier(v);
      else syncControls();
    });
    $('tgFollow').addEventListener('change', function (e) { setFollow(e.target.checked); });
    $('btnTierActual').addEventListener('click', function () { setFollow(true); });

    $('fpsSelect').addEventListener('change', function (e) { state.fps = +e.target.value; });
    $('tgLoop').addEventListener('change', function (e) { state.loop = e.target.checked; });
    $('tgExpanded').addEventListener('change', function (e) { state.showExpanded = e.target.checked; renderView(); });
    $('tgGrid').addEventListener('change', function (e) { state.showGrid = e.target.checked; renderView(); });
    $('tgTicks').addEventListener('change', function (e) { state.showTicks = e.target.checked; renderView(); });

    document.querySelectorAll('.vp[data-view]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        view.setPreset(btn.dataset.view);
        document.querySelectorAll('.vp[data-view]').forEach(function (b) { b.classList.remove('is-active'); });
        btn.classList.add('is-active');
        renderView();
      });
    });
    $('btnViewReset').addEventListener('click', function () {
      view.resetView();
      document.querySelectorAll('.vp[data-view]').forEach(function (b) {
        b.classList.toggle('is-active', b.dataset.view === 'iso');
      });
      renderView();
    });
    view.onViewChange = function () {
      document.querySelectorAll('.vp[data-view]').forEach(function (b) { b.classList.remove('is-active'); });
    };
    view.onPickBox = function (id) { if (id !== null) selectBox(id); };

    // 表格事件委托
    $('frameTbody').addEventListener('click', function (e) {
      var tr = e.target.closest ? e.target.closest('tr[data-frame]') : null;
      if (tr) { stopPlay(); seekFrame(+tr.dataset.frame, { user: true }); }
    });

    // 键盘快捷键（输入控件内不拦截）
    window.addEventListener('keydown', function (e) {
      var tag = (e.target && e.target.tagName) || '';
      if (/^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(tag) || (e.target && e.target.isContentEditable)) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); stopPlay(); seekFrame(state.frame - (e.shiftKey ? 10 : 1), { user: true }); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stopPlay(); seekFrame(state.frame + (e.shiftKey ? 10 : 1), { user: true }); }
      else if (e.key === 'Home') { e.preventDefault(); stopPlay(); seekFrame(0, { user: true }); }
      else if (e.key === 'End') { e.preventDefault(); stopPlay(); seekFrame(state.records.length - 1, { user: true }); }
      else if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    });

    // 拖放导入
    var overlay = $('dropOverlay'), dragDepth = 0;
    function hasFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0; }
    window.addEventListener('dragenter', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault(); dragDepth++; overlay.hidden = false;
    });
    window.addEventListener('dragover', function (e) { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    window.addEventListener('dragleave', function (e) {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) overlay.hidden = true;
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault(); dragDepth = 0; overlay.hidden = true;
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });
  }

  /* ---------------- 启动 ---------------- */

  function init() {
    view = new window.BoomView3D($('view3d'));
    timeline = new window.BoomTimeline($('timeline'), {
      onSeek: function (f) { stopPlay(); seekFrame(f, { user: true }); }
    });
    bindEvents();

    // 1) 内置样例保证 file:// 直开 / Artifact 首屏即有真实数据
    if (window.SAMPLE_CAMERA_BOOM) {
      loadObject(window.SAMPLE_CAMERA_BOOM, 'samples/camera-boom.json（内置）');
    }
    // 2) 通过 HTTP 服务打开时，静默用仓库中的原始样例替换内置副本（二者内容一致）
    fetch('samples/camera-boom.json', { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (raw) { loadObject(raw, 'samples/camera-boom.json', { silent: true }); })
      .catch(function () { /* file:// 或无服务时保留内置样例 */ });
  }

  // 供自动化 / 控制台使用的稳定 API
  window.BoomApp = {
    loadObject: loadObject,
    handleFile: handleFile,
    seekFrame: function (f) { seekFrame(f, { user: true }); },
    setInspectTier: setInspectTier,
    setFollow: setFollow,
    togglePlay: togglePlay,
    exportCSV: exportCSV,
    exportJSON: exportJSON,
    getCSV: function () { return state.result ? Core.recordsToCSV(state.result) : ''; },
    getJSON: function () { return state.result ? Core.recordsToJSON(state.result, state.rawName) : ''; },
    getState: function () {
      return {
        frame: state.frame,
        tier: effectiveTier(),
        follow: state.follow,
        playing: state.playing,
        source: state.rawName,
        stats: state.stats,
        records: state.records,
        doc: state.doc
      };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
