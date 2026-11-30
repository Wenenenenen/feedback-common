/* 手势符文校验台 —— 页面逻辑（依赖 matcher.js，可用 worker.js 后台计算）。 */
(function () {
  'use strict';
  var M = window.Matcher;
  var L = M.LIMITS;

  /* ---------- 状态 ---------- */
  var state = {
    templates: [],        // prepareTemplates 后的模板（UI 可改旋转/镜像/可倒画）
    attemptRaw: [],       // 试画原始笔迹
    attemptNorm: null,    // 归一化后的试画
    attemptError: null,
    results: null,        // 上次校验结果（预算超限时保留）
    cellsUsed: 0,
    elapsedMs: null,
    selected: -1,
    pkgLabel: null
  };

  var STROKE_COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4',
    '#42d4f4', '#f032e6', '#bfef45', '#469990', '#9a6324'];

  /* ---------- DOM 工具 ---------- */
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmt(n) { return Number(n).toLocaleString('zh-CN'); }

  var msgBox = $('msg');
  function setMsg(text, isErr) {
    msgBox.textContent = text || '';
    msgBox.className = isErr ? 'err' : 'ok';
  }

  /* ---------- 试画画布 ---------- */
  var pad = $('pad'), pctx = pad.getContext('2d');
  var PAD_SIZE = 360, MIN_STEP = 3;
  var drawing = false, curStroke = null, truncatedHint = false;

  function padPos(e) {
    var r = pad.getBoundingClientRect();
    var x = Math.round((e.clientX - r.left) * (pad.width / r.width));
    var y = Math.round((e.clientY - r.top) * (pad.height / r.height));
    if (x < 0) x = 0; if (x > pad.width) x = pad.width;
    if (y < 0) y = 0; if (y > pad.height) y = pad.height;
    return [x, y];
  }

  pad.addEventListener('pointerdown', function (e) {
    e.preventDefault();
    if (state.attemptRaw.length >= L.maxStrokes) {
      setMsg('最多 ' + L.maxStrokes + ' 笔，请先删笔。', true);
      return;
    }
    pad.setPointerCapture(e.pointerId);
    drawing = true; truncatedHint = false;
    curStroke = [padPos(e)];
    redrawPad();
  });
  pad.addEventListener('pointermove', function (e) {
    if (!drawing || !curStroke) return;
    var p = padPos(e);
    var q = curStroke[curStroke.length - 1];
    if (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) < MIN_STEP) return;
    if (curStroke.length >= L.maxPoints) {
      if (!truncatedHint) { truncatedHint = true; setMsg('单笔最多 ' + L.maxPoints + ' 点，本笔已截断。', true); }
      return;
    }
    curStroke.push(p);
    redrawPad();
  });
  function endStroke() {
    if (!drawing) return;
    drawing = false;
    if (curStroke && curStroke.length > 0) {
      state.attemptRaw.push(curStroke);
      curStroke = null;
      setAttempt(state.attemptRaw);
    }
  }
  pad.addEventListener('pointerup', endStroke);
  pad.addEventListener('pointercancel', endStroke);

  function drawStrokes(ctx, strokes, box, scale, withDots) {
    for (var s = 0; s < strokes.length; s++) {
      var st = strokes[s];
      ctx.strokeStyle = STROKE_COLORS[s % STROKE_COLORS.length];
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (var i = 0; i < st.length; i++) {
        var x = box.x + st[i][0] * scale, y = box.y + st[i][1] * scale;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      if (withDots) {
        ctx.fillStyle = STROKE_COLORS[s % STROKE_COLORS.length];
        for (i = 0; i < st.length; i++) {
          ctx.beginPath();
          ctx.arc(box.x + st[i][0] * scale, box.y + st[i][1] * scale, 2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  function redrawPad() {
    pctx.fillStyle = '#1b1e24';
    pctx.fillRect(0, 0, pad.width, pad.height);
    pctx.strokeStyle = '#2a2f38';
    pctx.lineWidth = 1;
    for (var g = 0; g <= pad.width; g += 36) {
      pctx.beginPath(); pctx.moveTo(g, 0); pctx.lineTo(g, pad.height); pctx.stroke();
      pctx.beginPath(); pctx.moveTo(0, g); pctx.lineTo(pad.width, g); pctx.stroke();
    }
    drawStrokes(pctx, state.attemptRaw, { x: 0, y: 0 }, 1, true);
    if (curStroke) drawStrokes(pctx, [curStroke], { x: 0, y: 0 }, 1, true);
  }

  /* ---------- 试画数据 ---------- */
  function setAttempt(raw) {
    state.attemptRaw = raw;
    state.attemptError = null;
    state.attemptNorm = null;
    if (raw.length > 0) {
      var err = M.validateRawSymbol(raw);
      if (err) state.attemptError = err;
      else {
        var norm = M.normalizeSymbol(raw);
        if (norm.error) state.attemptError = norm.error;
        else state.attemptNorm = norm;
      }
    }
    renderAttempt();
    updateBudget();
  }

  function renderAttempt() {
    redrawPad();
    var list = $('strokeList');
    list.innerHTML = '';
    state.attemptRaw.forEach(function (st, i) {
      var li = el('li');
      var dot = el('span', 'dot');
      dot.style.background = STROKE_COLORS[i % STROKE_COLORS.length];
      li.appendChild(dot);
      li.appendChild(el('span', null, '笔 ' + (i + 1) + ' · ' + st.length + ' 点'));
      var del = el('button', 'mini', '删除');
      del.addEventListener('click', function () {
        state.attemptRaw.splice(i, 1);
        setAttempt(state.attemptRaw);
      });
      li.appendChild(del);
      list.appendChild(li);
    });
    var info = $('attemptInfo');
    if (state.attemptError) {
      info.textContent = '试画无效：' + state.attemptError;
      info.className = 'bad-text';
    } else if (!state.attemptNorm) {
      info.textContent = '尚未提供试画（可直接在画布上画，或导入轨迹）。';
      info.className = 'dim';
    } else {
      info.textContent = '笔数 ' + state.attemptNorm.strokes.length +
        ' · 原始宽 ' + state.attemptNorm.width + ' 高 ' + state.attemptNorm.height +
        ' · 已归一化到长边 ' + L.normSize;
      info.className = 'ok-text';
    }
    var pv = $('normPreview'), pc = pv.getContext('2d');
    pc.fillStyle = '#1b1e24';
    pc.fillRect(0, 0, pv.width, pv.height);
    if (state.attemptNorm) {
      drawStrokes(pc, state.attemptNorm.strokes, { x: 4, y: 4 }, (pv.width - 8) / L.normSize, false);
    }
  }

  $('btnUndo').addEventListener('click', function () {
    if (state.attemptRaw.length === 0) return;
    state.attemptRaw.pop();
    setAttempt(state.attemptRaw);
  });
  $('btnClear').addEventListener('click', function () { setAttempt([]); });

  /* ---------- 模板列表 ---------- */
  function renderTemplates() {
    $('tplCount').textContent = state.templates.length + ' / ' + L.maxTemplates;
    var host = $('tplList');
    host.innerHTML = '';
    state.templates.forEach(function (tpl, ti) {
      var det = el('details', 'tpl');
      var sum = el('summary');
      sum.innerHTML = '<b>#' + esc(tpl.id) + '</b> ' + esc(tpl.name || '（未命名）') +
        ' · ' + tpl.strokeCount + ' 笔 · ' + tpl.groups.length + ' 组 ' +
        (tpl.error ? '<span class="badge bad">无效</span>' : '<span class="badge ok">有效</span>');
      det.appendChild(sum);
      var body = el('div', 'tpl-body');

      if (tpl.error) body.appendChild(el('div', 'bad-text', '错误：' + tpl.error));

      if (tpl.norm) {
        var cv = el('canvas', 'tpl-preview');
        cv.width = 84; cv.height = 84;
        var c2 = cv.getContext('2d');
        c2.fillStyle = '#1b1e24';
        c2.fillRect(0, 0, cv.width, cv.height);
        drawStrokes(c2, tpl.norm.strokes, { x: 4, y: 4 }, (cv.width - 8) / L.normSize, false);
        body.appendChild(cv);
      }

      var rotRow = el('div', 'row');
      rotRow.appendChild(el('span', 'lbl', '允许旋转：'));
      [0, 90, 180, 270].forEach(function (r) {
        var lab = el('label', 'chk');
        var cb = el('input');
        cb.type = 'checkbox';
        cb.checked = tpl.rotations.indexOf(r) >= 0;
        cb.addEventListener('change', function () {
          var rots = [0, 90, 180, 270].filter(function (rr) {
            return rr === r ? cb.checked : tpl.rotations.indexOf(rr) >= 0;
          });
          if (rots.length === 0) {
            cb.checked = true;
            setMsg('模板 #' + tpl.id + ' 至少保留一个旋转。', true);
            return;
          }
          tpl.rotations = rots;
          tpl.transforms = M.buildTransforms(tpl);
          updateBudget();
        });
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(r + '°'));
        rotRow.appendChild(lab);
      });
      var mirLab = el('label', 'chk');
      var mirCb = el('input');
      mirCb.type = 'checkbox';
      mirCb.checked = tpl.mirror;
      mirCb.addEventListener('change', function () {
        tpl.mirror = mirCb.checked;
        tpl.transforms = M.buildTransforms(tpl);
        updateBudget();
      });
      mirLab.appendChild(mirCb);
      mirLab.appendChild(document.createTextNode('允许镜像'));
      rotRow.appendChild(mirLab);
      body.appendChild(rotRow);

      var sIdx = 0;
      tpl.groups.forEach(function (grp, g) {
        grp.forEach(function (st, s) {
          var row = el('div', 'row stroke-row');
          var dot = el('span', 'dot');
          dot.style.background = STROKE_COLORS[sIdx % STROKE_COLORS.length];
          row.appendChild(dot);
          row.appendChild(el('span', null,
            '笔 ' + (sIdx + 1) + ' · 组 ' + (g + 1) + ' · ' + st.points.length + ' 点'));
          var revLab = el('label', 'chk');
          var revCb = el('input');
          revCb.type = 'checkbox';
          revCb.checked = st.reverse;
          revCb.addEventListener('change', function () {
            st.reverse = revCb.checked;
            updateBudget();
          });
          revLab.appendChild(revCb);
          revLab.appendChild(document.createTextNode('可倒画'));
          row.appendChild(revLab);
          body.appendChild(row);
          sIdx++;
        });
      });
      det.appendChild(body);
      host.appendChild(det);
    });
  }

  /* ---------- 预算 ---------- */
  function currentBudget() {
    if (!state.attemptNorm || state.templates.length === 0) return null;
    return M.computeBudget(state.templates, state.attemptNorm);
  }

  function updateBudget() {
    var b = currentBudget();
    var info = $('budgetInfo');
    if (!b) { info.textContent = '预算：—（等待有效试画与模板）'; info.className = 'dim'; return; }
    var over = b.total > L.cellBudget;
    info.textContent = '预算：' + fmt(b.total) + ' / ' + fmt(L.cellBudget) + ' 格' +
      (over ? '（超限！）' : '');
    info.className = over ? 'bad-text' : 'ok-text';
  }

  /* ---------- 校验 ---------- */
  var worker = null, workerFailed = false;
  function getWorker() {
    if (worker || workerFailed) return worker;
    try { worker = new Worker('worker.js'); }
    catch (e) { workerFailed = true; worker = null; }
    return worker;
  }

  function onRun() {
    if (!state.attemptNorm) { setMsg('试画无效或未提供，无法校验。', true); return; }
    if (state.templates.length === 0) { setMsg('尚未导入模板。', true); return; }
    var b = currentBudget();
    if (b.total > L.cellBudget) {
      setMsg('预算 ' + fmt(b.total) + ' 格超过上限 ' + fmt(L.cellBudget) +
        '，本次未执行，保留上次结果。', true);
      return;
    }
    var holdCost = Number($('holdCost').value);
    if (!isFinite(holdCost) || holdCost < 0) { setMsg('停步罚分必须是非负数字。', true); return; }
    $('runBtn').disabled = true;
    setMsg('校验中…');
    var payload = { attempt: state.attemptNorm, templates: state.templates, holdCost: holdCost };
    var w = getWorker();
    if (w) {
      w.onmessage = function (e) { finishRun(e.data, false); };
      w.onerror = function () {
        workerFailed = true; worker = null;
        var t0 = performance.now();
        var out = M.matchAttempt(payload.attempt, payload.templates, payload.holdCost);
        finishRun({ results: out.results, cellsUsed: out.cellsUsed, elapsed: performance.now() - t0 }, true);
      };
      w.postMessage(payload);
    } else {
      setTimeout(function () {
        var t0 = performance.now();
        var out = M.matchAttempt(payload.attempt, payload.templates, payload.holdCost);
        finishRun({ results: out.results, cellsUsed: out.cellsUsed, elapsed: performance.now() - t0 }, true);
      }, 30);
    }
  }

  function finishRun(data, syncMode) {
    $('runBtn').disabled = false;
    state.results = data.results;
    state.cellsUsed = data.cellsUsed;
    state.elapsedMs = data.elapsed;
    state.selected = -1;
    var over = data.elapsed > L.timeBudgetMs;
    setMsg('校验完成：计格 ' + fmt(data.cellsUsed) + ' · 耗时 ' +
      data.elapsed.toFixed(1) + ' ms' + (syncMode ? '（主线程同步计算）' : '') +
      (over ? '，超过 ' + L.timeBudgetMs + ' ms 时限！' : ''), over);
    renderResults();
  }

  $('runBtn').addEventListener('click', onRun);

  /* ---------- 结果 ---------- */
  function threshold() { return Number($('threshold').value); }

  function transformText(w) {
    return '旋转 ' + w.rotation + '°' + (w.mirror ? ' · 已镜像' : ' · 未镜像');
  }

  function statusText(r) {
    switch (r.status) {
      case 'ok': return r.score <= threshold() ? '认可' : '超阈值';
      case 'unalignable': return '无法对齐';
      case 'incompatible': return '笔数不符';
      default: return '无效';
    }
  }

  function renderResults() {
    var verdict = $('verdict');
    var host = $('resultsBody');
    host.innerHTML = '';
    $('witness').innerHTML = '';
    if (!state.results) { verdict.textContent = ''; verdict.className = 'verdict'; return; }
    var top = null;
    for (var i = 0; i < state.results.length; i++) {
      if (state.results[i].status === 'ok') { top = state.results[i]; break; }
    }
    if (top && top.score <= threshold()) {
      verdict.textContent = '✓ 识别为 #' + top.id + ' ' + (top.name || '') +
        '（分数 ' + top.score + ' ≤ 阈值 ' + threshold() + '）';
      verdict.className = 'verdict ok';
    } else if (top) {
      verdict.textContent = '✗ 不识别（最佳 #' + top.id + ' ' + (top.name || '') +
        ' 分数 ' + top.score + ' 超过阈值 ' + threshold() + '）';
      verdict.className = 'verdict bad';
    } else {
      verdict.textContent = '✗ 不识别（没有可比较的模板）';
      verdict.className = 'verdict bad';
    }
    var rank = 0;
    state.results.forEach(function (r, i) {
      var tr = el('tr');
      if (r.status === 'ok') rank++;
      var accepted = r.status === 'ok' && r.score <= threshold();
      tr.innerHTML =
        '<td>' + (r.status === 'ok' ? rank : '—') + '</td>' +
        '<td>#' + esc(r.id) + ' ' + esc(r.name || '') + '</td>' +
        '<td>' + (r.status === 'ok' ? r.score : '—') + '</td>' +
        '<td class="' + (accepted ? 'ok-text' : 'bad-text') + '">' + statusText(r) + '</td>' +
        '<td>' + (r.witness ? esc(transformText(r.witness)) : '—') + '</td>';
      if (r.status === 'ok') {
        tr.className = 'clickable';
        tr.addEventListener('click', function () {
          state.selected = i;
          var rows = host.querySelectorAll('tr');
          rows.forEach(function (row) { row.classList.remove('sel'); });
          tr.classList.add('sel');
          renderWitness(r);
        });
      }
      host.appendChild(tr);
    });
  }

  /* ---------- 见证 ---------- */
  var STEP_TEXT = { start: '起点', diag: '斜', t: '模进（试停）', a: '试进（模停）' };
  var STEP_COLOR = { start: '#888', diag: '#4caf50', t: '#ff9800', a: '#03a9f4' };

  function drawPairCanvas(cv, pair) {
    var ctx = cv.getContext('2d');
    var W = cv.width, H = cv.height;
    ctx.fillStyle = '#1b1e24';
    ctx.fillRect(0, 0, W, H);
    var padPx = 12, halfW = (W - padPx * 3) / 2, boxH = H - padPx * 2;
    function tPos(p) {
      return [padPx + p[0] / L.normSize * halfW, padPx + p[1] / L.normSize * boxH];
    }
    function aPos(p) {
      return [padPx * 2 + halfW + p[0] / L.normSize * halfW, padPx + p[1] / L.normSize * boxH];
    }
    ctx.strokeStyle = '#2a2f38';
    ctx.strokeRect(padPx, padPx, halfW, boxH);
    ctx.strokeRect(padPx * 2 + halfW, padPx, halfW, boxH);
    pair.path.forEach(function (cell) {
      var tp = pair.tPts[pair.reversed ? (pair.tPts.length - 1 - cell.t) : cell.t];
      var ap = pair.aPts[cell.a];
      var p1 = tPos(tp), p2 = aPos(ap);
      ctx.strokeStyle = STEP_COLOR[cell.step] || '#888';
      ctx.globalAlpha = 0.35;
      ctx.beginPath();
      ctx.moveTo(p1[0], p1[1]);
      ctx.lineTo(p2[0], p2[1]);
      ctx.stroke();
      ctx.globalAlpha = 1;
    });
    function drawSeq(pts, pos, color) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      pts.forEach(function (p, i) {
        var q = pos(p);
        if (i === 0) ctx.moveTo(q[0], q[1]); else ctx.lineTo(q[0], q[1]);
      });
      ctx.stroke();
      ctx.fillStyle = color;
      pts.forEach(function (p) {
        var q = pos(p);
        ctx.beginPath();
        ctx.arc(q[0], q[1], 2.5, 0, Math.PI * 2);
        ctx.fill();
      });
    }
    drawSeq(pair.tPts, tPos, '#e6194b');
    drawSeq(pair.aPts, aPos, '#3cb44b');
    ctx.fillStyle = '#9aa4b2';
    ctx.font = '11px sans-serif';
    ctx.fillText('模板笔 ' + (pair.tStroke + 1) + (pair.reversed ? '（倒画）' : ''), padPx, H - 2);
    ctx.fillText('试画笔 ' + (pair.aStroke + 1), padPx * 2 + halfW, H - 2);
  }

  function renderWitness(r) {
    var host = $('witness');
    host.innerHTML = '';
    var w = r.witness;
    host.appendChild(el('h3', null,
      '见证：#' + r.id + ' ' + (r.name || '') + ' · 总分 ' + r.score + ' · ' + transformText(w)));
    var orderText = w.groups.map(function (g, gi) {
      return '组 ' + (gi + 1) + '：' + g.pairs.map(function (p) {
        return '模笔 ' + (p.tStroke + 1) + ' → 试笔 ' + (p.aStroke + 1);
      }).join('，');
    }).join('；');
    host.appendChild(el('div', 'dim', '笔序：' + orderText));
    w.groups.forEach(function (g, gi) {
      g.pairs.forEach(function (p) {
        var card = el('div', 'pair-card');
        card.appendChild(el('div', 'pair-head',
          '组 ' + (gi + 1) + ' · 模笔 ' + (p.tStroke + 1) + ' ↔ 试笔 ' + (p.aStroke + 1) +
          ' · ' + (p.reversed ? '倒画' : '正向') + ' · 对分 ' + p.cost));
        var cv = el('canvas', 'pair-cv');
        cv.width = 340; cv.height = 180;
        card.appendChild(cv);
        var tblWrap = el('div', 'path-wrap');
        var tbl = el('table', 'path-tbl');
        tbl.innerHTML = '<thead><tr><th>序</th><th>模板点</th><th>试画点</th>' +
          '<th>点距</th><th>停步罚</th><th>步型</th></tr></thead>';
        var tb = el('tbody');
        p.path.forEach(function (cell, k) {
          var tr = el('tr');
          tr.innerHTML = '<td>' + (k + 1) + '</td><td>' + cell.t + '</td><td>' + cell.a +
            '</td><td>' + cell.d + '</td><td>' + cell.pen + '</td><td>' +
            STEP_TEXT[cell.step] + '</td>';
          tb.appendChild(tr);
        });
        tbl.appendChild(tb);
        tblWrap.appendChild(tbl);
        card.appendChild(tblWrap);
        host.appendChild(card);
        drawPairCanvas(cv, p);
      });
    });
  }

  /* ---------- 导入 / 导出 ---------- */
  function loadPackage(pkg, label) {
    if (!pkg || typeof pkg !== 'object') { setMsg('数据包不是有效的 JSON 对象。', true); return; }
    var rawT = pkg.templates;
    if (!Array.isArray(rawT) || rawT.length === 0) { setMsg('数据包内没有模板。', true); return; }
    if (rawT.length > L.maxTemplates) {
      setMsg('模板数 ' + rawT.length + ' 超过上限 ' + L.maxTemplates + '，已拒绝导入。', true);
      return;
    }
    state.templates = M.prepareTemplates(rawT);
    state.results = null;
    state.selected = -1;
    state.pkgLabel = label;
    if (isFinite(pkg.hold_cost)) $('holdCost').value = pkg.hold_cost;
    if (isFinite(pkg.threshold)) $('threshold').value = pkg.threshold;
    if (Array.isArray(pkg.attempt)) setAttempt(pkg.attempt);
    renderTemplates();
    renderResults();
    updateBudget();
    setMsg('已导入数据包「' + label + '」：模板 ' + rawT.length + ' 个' +
      (Array.isArray(pkg.attempt) ? '，含试画一份。' : '。'));
  }

  function readJsonFile(file, cb) {
    var rd = new FileReader();
    rd.onload = function () {
      try { cb(JSON.parse(rd.result)); }
      catch (e) { setMsg('JSON 解析失败：' + e.message, true); }
    };
    rd.readAsText(file);
  }

  $('filePkg').addEventListener('change', function (e) {
    var f = e.target.files[0];
    if (f) readJsonFile(f, function (j) { loadPackage(j, f.name); });
    e.target.value = '';
  });
  $('btnImportPkg').addEventListener('click', function () { $('filePkg').click(); });

  $('btnSample').addEventListener('click', function () {
    fetch('samples/gesture-runes.json')
      .then(function (r) { return r.json(); })
      .then(function (j) { loadPackage(j, 'samples/gesture-runes.json'); })
      .catch(function () {
        setMsg('示例包加载失败：请通过 http 服务打开页面（如 python3 -m http.server），或改用文件导入。', true);
      });
  });

  $('fileAttempt').addEventListener('change', function (e) {
    var f = e.target.files[0];
    if (f) readJsonFile(f, function (j) {
      var arr = Array.isArray(j) ? j : j && j.attempt;
      if (!Array.isArray(arr)) { setMsg('轨迹文件应为笔迹数组或含 attempt 字段。', true); return; }
      var err = M.validateRawSymbol(arr);
      if (err) { setMsg('轨迹无效：' + err, true); return; }
      setAttempt(arr);
      setMsg('已导入试画轨迹：' + arr.length + ' 笔。');
    });
    e.target.value = '';
  });
  $('btnImportAttempt').addEventListener('click', function () { $('fileAttempt').click(); });

  function download(name, text) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  $('btnExportAttempt').addEventListener('click', function () {
    if (state.attemptRaw.length === 0) { setMsg('还没有试画可导出。', true); return; }
    download('rune-attempt.json', JSON.stringify({ attempt: state.attemptRaw }, null, 2));
  });

  $('btnExportResults').addEventListener('click', function () {
    if (!state.results) { setMsg('还没有校验结果可导出。', true); return; }
    var top = null;
    for (var i = 0; i < state.results.length; i++)
      if (state.results[i].status === 'ok') { top = state.results[i]; break; }
    var recognized = top && top.score <= threshold()
      ? { id: top.id, name: top.name, score: top.score } : null;
    var out = {
      说明: '手势符文校验结果与见证',
      package: state.pkgLabel,
      threshold: threshold(),
      hold_cost: Number($('holdCost').value),
      cell_budget: L.cellBudget,
      cells_used: state.cellsUsed,
      elapsed_ms: Math.round(state.elapsedMs * 100) / 100,
      recognized: recognized,
      results: state.results.map(function (r) {
        var o = { id: r.id, name: r.name, status: r.status };
        if (r.status === 'ok') {
          o.score = r.score;
          o.accepted = r.score <= threshold();
          o.witness = r.witness;
        } else if (r.error) o.error = r.error;
        return o;
      })
    };
    download('rune-results.json', JSON.stringify(out, null, 2));
  });

  /* ---------- 初始化 ---------- */
  redrawPad();
  renderAttempt();
  updateBudget();
  fetch('samples/gesture-runes.json')
    .then(function (r) { return r.json(); })
    .then(function (j) { loadPackage(j, 'samples/gesture-runes.json'); })
    .catch(function () {
      setMsg('提示：可点击「载入示例包」或「导入数据包」。若直接以 file:// 打开，请用文件导入。');
    });
})();
