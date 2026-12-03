/*!
 * app.js — Dropout Covariance Repair workbench UI controller.
 * Classic script (globals DropoutWav / DropoutSolver / DropoutZip / DropoutWaveView).
 */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var SR = 48000;
  var PAGE_SIZE = 60;
  var HISTORY_MAX = 120;

  // Fallback model if a standalone WAV is imported before any case JSON exists.
  var DEFAULT_MODEL = {
    p: 2,
    a: [[[1.45, 0.1], [0.1, 1.45]], [[-0.55, 0], [0, -0.55]]],
    w: [1, 1],
    lambda: 0.01
  };

  var state = {
    wav: null,            // { name, bytes:Uint8Array, decoded }
    model: null,          // { p, a, w, lambda }
    regions: [[], []],    // normalized half-open intervals per channel
    undo: [], redo: [],
    selected: null,       // { ch, index }
    tool: "select",       // select | mark | erase
    waveMode: "overlay",  // overlay | original | repaired
    playSrc: "original",  // original | repaired
    result: null,
    missing: [],
    valueMap: new Map(),
    repairedFull: null,
    stale: false,
    page: 0,
    solveToken: 0,
    solveTimer: null
  };

  var wv = null;

  /* ============================ small UI helpers ============================ */

  var toastTimer = 0;
  function toast(msg, ms) {
    var t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, ms || 3200);
  }

  function showBanner(title, errors) {
    var banner = $("banner");
    banner.className = "banner banner-error";
    var head = banner.querySelector(".banner-head strong");
    head.textContent = title || "文件字段校验未通过，当前工程已保留";
    var ul = $("banner-errors");
    ul.innerHTML = "";
    var list = Array.isArray(errors) ? errors : [{ path: "", message: String(errors || "未知错误") }];
    list.slice(0, 40).forEach(function (e) {
      var li = document.createElement("li");
      var path = e.path || e.field || "";
      if (path) {
        var code = document.createElement("code");
        code.textContent = path;
        li.appendChild(code);
        li.appendChild(document.createTextNode(" — "));
      }
      li.appendChild(document.createTextNode(e.message || String(e)));
      ul.appendChild(li);
    });
    banner.hidden = false;
  }
  function clearBanner() { $("banner").hidden = true; }

  function showOkBanner(text) {
    var banner = $("banner");
    banner.className = "banner banner-ok";
    banner.querySelector(".banner-head strong").textContent = text;
    $("banner-errors").innerHTML = "";
    banner.hidden = false;
    setTimeout(function () { if (banner.classList.contains("banner-ok")) banner.hidden = true; }, 4000);
  }

  function setStatus(kind, text) {
    var el = $("solve-status");
    el.className = "status status-" + kind;
    el.setAttribute("data-testid", "solve-status");
    el.textContent = text;
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }
  function downloadText(text, filename, mime) {
    downloadBlob(new Blob([text], { type: mime || "application/json;charset=utf-8" }), filename);
  }
  function baseName(name) { return (name || "dropout").replace(/\.[^.]+$/, ""); }
  function fmtSci(x) {
    if (x === 0) return "0";
    if (Math.abs(x) >= 1e-3 || Math.abs(x) < 1e-6) return x.toExponential(2);
    return x.toFixed(6);
  }
  function fmtTime(sFrames) {
    var s = sFrames / SR;
    if (s < 60) return s.toFixed(3) + "s";
    var m = Math.floor(s / 60); return m + ":" + String(Math.floor(s % 60)).padStart(2, "0") + "." + Math.floor((s % 1) * 1000);
  }

  /* ============================ solver worker runner ============================ */

  var runner = {
    worker: null, seq: 0, pending: new Map(), failed: false,
    ensure: function () {
      if (this.worker || this.failed) return;
      var self = this;
      try {
        var w = new Worker("js/solve-worker.js");
        this.worker = w;
        w.onmessage = function (e) {
          var d = e.data || {};
          var p = self.pending.get(d.id);
          if (!p) return;
          if (d.type === "progress") { if (p.onProgress) p.onProgress(d.frac, d.phase); return; }
          self.pending.delete(d.id);
          if (d.ok) p.resolve(d);
          else {
            var err = new Error((d.error && d.error.message) || "求解失败");
            err.name = (d.error && d.error.name) || "Error";
            err.errors = d.error && d.error.errors;
            p.reject(err);
          }
        };
        w.onerror = function (ev) {
          self.failed = true;
          try { w.terminate(); } catch (_) {}
          if (self.worker === w) self.worker = null;
          self.pending.forEach(function (p) { p.reject(new Error("求解 Worker 不可用：" + ((ev && ev.message) || "脚本加载失败"))); });
          self.pending.clear();
        };
      } catch (err) { this.failed = true; this.worker = null; }
    },
    solve: function (payload, onProgress) {
      this.ensure();
      if (this.failed || !this.worker) {
        return new Promise(function (resolve, reject) {
          setTimeout(function () {
            try { resolve(DropoutSolver.solveCase(Object.assign({}, payload, { onProgress: onProgress }))); }
            catch (e) { reject(e); }
          }, 40);
        });
      }
      var id = ++this.seq, self = this;
      return new Promise(function (resolve, reject) {
        self.pending.set(id, { resolve: resolve, reject: reject, onProgress: onProgress });
        try { self.worker.postMessage({ id: id, payload: payload }); }
        catch (e) { self.pending.delete(id); reject(e); }
      });
    }
  };

  /* ============================ history / regions ============================ */

  function snapshotRegions() { return JSON.stringify(state.regions); }
  function restoreSnapshot(s) { state.regions = JSON.parse(s); state.selected = null; state.page = 0; }

  function commitRegions(next) {
    state.undo.push(snapshotRegions());
    if (state.undo.length > HISTORY_MAX) state.undo.shift();
    state.redo = [];
    state.regions = [DropoutSolver.unionIntervals(next[0] || []), DropoutSolver.unionIntervals(next[1] || [])];
    state.page = 0;
    renderRegionLists();
    updateHistoryButtons();
    refreshWaveData();
    requestSolve();
  }

  function undo() {
    if (!state.undo.length) return;
    state.redo.push(snapshotRegions());
    restoreSnapshot(state.undo.pop());
    afterHistoryRestore();
  }
  function redo() {
    if (!state.redo.length) return;
    state.undo.push(snapshotRegions());
    restoreSnapshot(state.redo.pop());
    afterHistoryRestore();
  }
  function afterHistoryRestore() {
    renderRegionLists();
    updateHistoryButtons();
    syncSelectionUI();
    refreshWaveData();
    requestSolve();
  }
  function updateHistoryButtons() {
    $("btn-undo").disabled = state.undo.length === 0;
    $("btn-redo").disabled = state.redo.length === 0;
  }

  function commitRegionEdit(payload) {
    var ch = payload.ch, s = payload.s, e = payload.e;
    if (!(e > s) || s < 0 || !state.wav || e > state.wav.decoded.frames) {
      toast("坏区范围非法：[" + s + "," + e + ")");
      return;
    }
    if (payload.kind === "mark") {
      var merged = DropoutSolver.unionIntervals(state.regions[ch].concat([[s, e]]));
      commitRegions([ch === 0 ? merged : state.regions[0], ch === 1 ? merged : state.regions[1]]);
      state.selected = { ch: ch, index: findCoveringIndex(state.regions[ch], s, e) };
      syncSelectionUI();
      toast("已标记 " + (ch === 0 ? "左耳" : "右耳") + " 坏区 [" + s + "," + e + ")");
    } else {
      var cut = DropoutSolver.subtractInterval(state.regions[ch], s, e);
      commitRegions([ch === 0 ? cut : state.regions[0], ch === 1 ? cut : state.regions[1]]);
      state.selected = null;
      syncSelectionUI();
      toast("已擦除 " + (ch === 0 ? "左耳" : "右耳") + " 范围 [" + s + "," + e + ")");
    }
  }

  function findCoveringIndex(ivs, s, e) {
    for (var i = 0; i < ivs.length; i++) if (ivs[i][0] <= s && ivs[i][1] >= e) return i;
    for (var j = 0; j < ivs.length; j++) if (ivs[j][0] <= s) return j;
    return Math.max(0, ivs.length - 1);
  }

  function renderRegionLists() {
    var container = $("region-lists");
    container.innerHTML = "";
    var N = state.wav ? state.wav.decoded.frames : 0;
    for (var c = 0; c < 2; c++) {
      var ivs = state.regions[c];
      var codeCount = ivs.reduce(function (n, iv) { return n + (iv[1] - iv[0]); }, 0);
      var box = document.createElement("div");
      box.className = "region-channel c" + c;
      var h = document.createElement("h3");
      h.innerHTML = '<span class="dot"></span>' + (c === 0 ? "左耳 L（ch0）" : "右耳 R（ch1）") +
        ' <span class="count">' + ivs.length + ' 段 · ' + codeCount + ' 码</span>';
      box.appendChild(h);

      if (!ivs.length) {
        var empty = document.createElement("div");
        empty.className = "region-empty";
        empty.textContent = "暂无坏区";
        box.appendChild(empty);
      }
      ivs.forEach(function (iv, i) {
        var row = document.createElement("div");
        row.className = "region-row";
        row.dataset.ch = c; row.dataset.i = i;
        var sel = state.selected && state.selected.ch === c && state.selected.index === i;
        if (sel) row.style.outline = "1px solid rgba(251,191,36,0.6)";
        row.innerHTML =
          '<span class="sel-flag">' + (sel ? "●" : "○") + "</span>" +
          '<input type="number" class="rv-start" min="0" max="' + N + '" step="1" value="' + iv[0] + '" aria-label="起始帧" />' +
          '<span class="arrow">→</span>' +
          '<input type="number" class="rv-end" min="1" max="' + N + '" step="1" value="' + iv[1] + '" aria-label="结束帧（不含）" />' +
          '<button class="icon-btn row-del" title="删除该区间" data-del="1">×</button>';
        box.appendChild(row);
      });
      container.appendChild(box);
    }
    $("btn-play-region").disabled = !state.wav;
  }

  // Delegated region-list interactions (select / edit / delete).
  $("region-lists").addEventListener("click", function (e) {
    var row = e.target.closest(".region-row");
    if (!row) return;
    var ch = +row.dataset.ch, i = +row.dataset.i;
    if (e.target.dataset.del) {
      var next = state.regions.map(function (list, cc) {
        if (cc !== ch) return list;
        return list.filter(function (_, idx) { return idx !== i; });
      });
      commitRegions(next);
      state.selected = null;
      syncSelectionUI();
      return;
    }
    if (e.target.tagName !== "INPUT" && e.target.tagName !== "BUTTON") {
      state.selected = { ch: ch, index: i };
      syncSelectionUI();
    }
  });
  $("region-lists").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && e.target.tagName === "INPUT") e.target.blur();
  });
  $("region-lists").addEventListener("change", function (e) {
    var row = e.target.closest(".region-row");
    if (!row) return;
    var ch = +row.dataset.ch, i = +row.dataset.i;
    var sInp = row.querySelector(".rv-start"), eInp = row.querySelector(".rv-end");
    var s = parseInt(sInp.value, 10), en = parseInt(eInp.value, 10);
    var N = state.wav.decoded.frames;
    if (!Number.isInteger(s) || !Number.isInteger(en) || s < 0 || en <= s || en > N) {
      toast("区间必须满足 0 ≤ 起 < 止 ≤ " + N + "（半开）");
      renderRegionLists();
      return;
    }
    var next = state.regions.map(function (list, cc) { return list.slice(); });
    next[ch][i] = [s, en];
    commitRegions(next);
    var merged = state.regions[ch];
    state.selected = { ch: ch, index: findCoveringIndex(merged, s, en) };
    syncSelectionUI();
  });

  function syncSelectionUI() {
    renderRegionLists();
    refreshWaveData();
    renderTable();
    $("btn-play-region").disabled = !state.wav;
    var sel = state.selected;
    if (sel && state.regions[sel.ch] && state.regions[sel.ch][sel.index]) {
      var iv = state.regions[sel.ch][sel.index];
      $("table-title").textContent = "缺失位置明细 · " + (sel.ch === 0 ? "左耳" : "右耳") + " [" + iv[0] + "," + iv[1] + ")";
    } else {
      $("table-title").textContent = "缺失位置明细（全部 " + state.missing.length + " 个码）";
    }
  }

  /* ============================ model editor ============================ */

  function populateModelEditor() {
    var grid = $("a-grid");
    grid.innerHTML = "";
    var m = state.model;
    $("model-p").textContent = m ? m.p : "—";
    if (!m) return;
    m.a.forEach(function (M, k) {
      var box = document.createElement("div");
      box.className = "a-matrix";
      box.dataset.k = k;
      var title = document.createElement("div");
      title.className = "a-title";
      title.innerHTML = "<span>A[" + (k + 1) + "]</span><em>lag " + (k + 1) + "</em>";
      box.appendChild(title);
      var cells = document.createElement("div");
      cells.className = "a-cells";
      for (var r = 0; r < 2; r++) for (var c = 0; c < 2; c++) {
        var inp = document.createElement("input");
        inp.type = "number"; inp.step = "0.05"; inp.value = M[r][c];
        inp.dataset.k = k; inp.dataset.r = r; inp.dataset.c = c;
        inp.setAttribute("aria-label", "A[" + (k + 1) + "][" + r + "][" + c + "]");
        cells.appendChild(inp);
      }
      box.appendChild(cells);
      grid.appendChild(box);
    });
    $("w0").value = m.w[0]; $("w1").value = m.w[1]; $("lambda").value = m.lambda;
  }

  function syncModelInputs() {
    if (!state.model) return;
    $("w0").value = state.model.w[0]; $("w1").value = state.model.w[1];
    $("lambda").value = state.model.lambda;
  }

  function applyModelFromUI() {
    if (!state.wav || !state.model) { toast("请先加载案例或 WAV"); return; }
    var a = [];
    var inputs = $("a-grid").querySelectorAll("input[data-k]");
    inputs.forEach(function (inp) { inp.classList.remove("invalid"); });
    var maxK = 0;
    inputs.forEach(function (inp) { maxK = Math.max(maxK, +inp.dataset.k); });
    for (var k = 0; k <= maxK; k++) a.push([[0, 0], [0, 0]]);
    var badCells = [];
    inputs.forEach(function (inp) {
      var k = +inp.dataset.k, r = +inp.dataset.r, c = +inp.dataset.c;
      var v = parseFloat(inp.value);
      a[k][r][c] = v;
      if (!isFinite(v) || Math.abs(v) > 4) { inp.classList.add("invalid"); badCells.push(inp.getAttribute("aria-label")); }
    });
    var w0 = parseInt($("w0").value, 10), w1 = parseInt($("w1").value, 10);
    var lam = parseFloat($("lambda").value);
    var errors = [];
    var m = DropoutSolver.validateModel({ a: a, w: [w0, w1], lambda: lam }, errors, "");
    if (errors.length) {
      showBanner("模型参数非法，已保留当前模型与工程", errors);
      if (badCells.length) toast("矩阵元素须为 |v|≤4 的有限数：" + badCells.slice(0, 3).join(", "));
      return;
    }
    clearBanner();
    state.model = m;
    populateModelEditor();
    toast("模型参数已应用（p=" + m.p + "，w=[" + m.w + "," + m.w + "]，λ=" + m.lambda + "），重新求解");
    runSolveImmediate();
  }

  /* ============================ wave data / table / stats ============================ */

  function refreshWaveData() {
    if (!wv || !state.wav) return;
    wv.updateData({
      pcm: state.wav.decoded.pcm,
      repairedFull: state.repairedFull,
      N: state.wav.decoded.frames,
      regions: state.regions,
      selected: state.selected,
      tool: state.tool,
      waveMode: state.waveMode
    });
  }

  function currentTableRows() {
    if (state.selected) {
      var sel = state.selected;
      var iv = state.regions[sel.ch] && state.regions[sel.ch][sel.index];
      if (iv) return state.missing.filter(function (m) { return m.ch === sel.ch && m.frame >= iv[0] && m.frame < iv[1]; });
    }
    return state.missing;
  }

  function renderTable() {
    var tbody = $("missing-tbody");
    var rows = currentTableRows();
    var pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    if (state.page >= pages) state.page = pages - 1;
    if (state.page < 0) state.page = 0;
    var slice = rows.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
    tbody.innerHTML = "";
    if (!rows.length) {
      var tr = document.createElement("tr");
      tr.innerHTML = '<td colspan="6" class="table-empty">暂无缺失码 — 标记坏区并求解后，这里列出每个缺失位置的目标值</td>';
      tbody.appendChild(tr);
    } else {
      var frag = document.createDocumentFragment();
      slice.forEach(function (m) {
        var tr = document.createElement("tr");
        tr.innerHTML =
          '<td><span class="ch-pill c' + m.ch + '">' + (m.ch === 0 ? "L" : "R") + " ch" + m.ch + "</span></td>" +
          "<td>" + m.frame + "</td>" +
          "<td>" + (m.frame / SR).toFixed(4) + "</td>" +
          "<td>" + m.before + "</td>" +
          '<td class="val-target">' + m.value.toFixed(6) + "</td>" +
          "<td>" + m.quantized + "</td>";
        frag.appendChild(tr);
      });
      tbody.appendChild(frag);
    }
    $("page-info").textContent = rows.length ? (state.page + 1) + " / " + pages + "（" + rows.length + " 行）" : "0 / 0";
    $("page-prev").disabled = state.page <= 0;
    $("page-next").disabled = state.page >= pages - 1;
  }

  function renderStats(s) {
    var grid = $("stats-grid");
    var cards = [
      ["缺失码 M", state.result.M + " / 上限 100000", ""],
      ["阶数 p", state.result.p + "（≤12）", ""],
      ["求解耗时", s.totalMs.toFixed(1) + " ms", s.totalMs < 8000 ? "good" : ""],
      ["组装算子", s.assembleMs.toFixed(1) + " ms", ""],
      ["Cholesky+打磨", s.factorMs.toFixed(1) + " ms", ""],
      ["法方程最大残差", fmtSci(s.maxNormalResidual), s.maxNormalResidual < 1e-6 ? "good" : "amber"],
      ["加权预测误差 J_data", s.dataTerm.toExponential(4), ""],
      ["正则项 λΣu²", s.regTerm.toExponential(4), ""],
      ["总目标 J", s.total.toExponential(4), "amber"]
    ];
    grid.innerHTML = cards.map(function (c) {
      return '<div class="stat"><div class="stat-k">' + c[0] + '</div><div class="stat-v ' + c[2] + '">' + c[1] + "</div></div>";
    }).join("");
  }

  function frameReadoutHTML(frame) {
    if (!state.wav) return "";
    var N = state.wav.decoded.frames;
    var f = Math.max(0, Math.min(N - 1, Math.round(frame)));
    var pcm = state.wav.decoded.pcm;
    var html = '<div class="ht-title">帧 ' + f + " · " + (f / SR).toFixed(4) + " s</div>";
    for (var c = 0; c < 2; c++) {
      var m = state.valueMap.get(c + ":" + f);
      html += '<div class="ht-row"><span class="ht-k">' + (c === 0 ? "左耳 L" : "右耳 R") + " 原码</span>" +
        '<span class="' + (m ? "ht-miss" : "ht-known") + '">' + pcm[2 * f + c] + "</span></div>";
      if (m) {
        html += '<div class="ht-row"><span class="ht-k">目标未量化</span><span class="ht-miss">' + m.value.toFixed(4) + "</span></div>";
        html += '<div class="ht-row"><span class="ht-k">WAV 量化</span><span class="ht-miss">' + m.quantized + "</span></div>";
      }
    }
    return html;
  }

  /* ============================ solve pipeline ============================ */

  function requestSolve(delay) {
    clearTimeout(state.solveTimer);
    state.solveToken++;
    var token = state.solveToken;
    state.stale = true;
    setStatus("stale", "掩膜/参数已变更，等待重新求解…");
    state.solveTimer = setTimeout(function () { runSolve(token); }, delay || 220);
  }
  function runSolveImmediate() {
    clearTimeout(state.solveTimer);
    state.solveToken++;
    runSolve(state.solveToken);
  }

  async function runSolve(token) {
    if (!state.wav || !state.model) { setStatus("idle", "尚未加载数据"); return; }
    setStatus("running", "求解中：组装两耳耦合算子…");
    var payload = {
      pcm: state.wav.decoded.pcm,
      frames: state.wav.decoded.frames,
      regions: state.regions,
      a: state.model.a,
      w: state.model.w,
      lambda: state.model.lambda
    };
    var tStart = performance.now();
    try {
      var r;
      try {
        r = await runner.solve(payload, function (frac, phase) {
          if (token !== state.solveToken) return;
          if (phase === "assemble") setStatus("running", "组装算子与右端项 " + Math.round(frac * 100) + "%");
        });
      } catch (workerErr) {
        // Worker unavailable (e.g. file:// origin): fall back to inline solve.
        if (!runner.failed) throw workerErr;
        setStatus("running", "Worker 不可用，改用主线程求解…");
        await new Promise(function (res) { setTimeout(res, 30); });
        r = DropoutSolver.solveCase(Object.assign({}, payload, {
          onProgress: function (frac) {
            if (token === state.solveToken) setStatus("running", "组装算子与右端项 " + Math.round(frac * 100) + "%");
          }
        }));
      }
      if (token !== state.solveToken) return;
      applyResult(r, performance.now() - tStart);
    } catch (e) {
      if (token !== state.solveToken) return;
      setStatus("error", "求解失败：" + e.message);
      if (e.errors) showBanner("求解被拒绝，当前工程已保留", e.errors);
      else toast("求解失败：" + e.message);
    }
  }

  function applyResult(r, wallMs) {
    state.result = r;
    state.missing = r.missing || [];
    state.repairedFull = r.repairedFull;
    state.valueMap = new Map();
    state.missing.forEach(function (m) { state.valueMap.set(m.ch + ":" + m.frame, m); });
    state.stale = false;
    state.page = 0;
    renderStats(r.stats);
    renderTable();
    refreshWaveData();
    setStatus("ok", "求解完成 · " + r.M + " 缺失码 · 核心 " + r.stats.totalMs.toFixed(0) +
      " ms（页面墙钟 " + wallMs.toFixed(0) + " ms）· 法方程残差 " + fmtSci(r.stats.maxNormalResidual));
    $("btn-export-wav").disabled = false;
    $("btn-export-json").disabled = false;
    $("btn-play").disabled = false;
    player.invalidate();
    updatePlayTime(0);
  }

  /* ============================ audio playback ============================ */

  var player = {
    ctx: null, origBuf: null, repBuf: null,
    src: null, raf: 0, playing: false,
    range: null, startCtx: 0, startFrame: 0, token: 0,
    ensureCtx: function () {
      if (!this.ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AC();
      }
      if (this.ctx.state === "suspended") this.ctx.resume();
    },
    invalidate: function () { this.origBuf = null; this.repBuf = null; },
    buildBuffer: function (kind) {
      var ctx = this.ctx, N = state.wav.decoded.frames;
      var buf = ctx.createBuffer(2, N, SR);
      var pcm = state.wav.decoded.pcm;
      var rep = state.repairedFull;
      for (var c = 0; c < 2; c++) {
        var ch = buf.getChannelData(c);
        for (var f = 0; f < N; f++) {
          if (kind === "repaired" && rep) ch[f] = rep[2 * f + c] / 32768;
          else ch[f] = pcm[2 * f + c] / 32768;
        }
      }
      return buf;
    },
    play: function (s, e) {
      if (!state.wav) return;
      this.ensureCtx();
      this.stopSource(false);
      var kind = state.playSrc;
      if (kind === "original") { if (!this.origBuf) this.origBuf = this.buildBuffer("original"); }
      else { if (!this.repBuf) this.repBuf = this.buildBuffer("repaired"); }
      var buf = kind === "original" ? this.origBuf : this.repBuf;
      var N = state.wav.decoded.frames;
      s = Math.max(0, Math.floor(s)); e = Math.min(N, Math.ceil(e));
      if (e <= s) e = Math.min(N, s + 1);
      var src = this.ctx.createBufferSource();
      src.buffer = buf;
      var loop = $("loop-region").checked && this.rangeIsRegion;
      src.loop = !!loop;
      if (loop) { src.loopStart = s / SR; src.loopEnd = e / SR; }
      src.connect(this.ctx.destination);
      var myToken = ++this.token;
      src.onended = function () {
        if (player.token !== myToken) return;
        if (!loop) player.finish();
      };
      if (loop) src.start(0, s / SR);
      else src.start(0, s / SR, (e - s) / SR);
      this.src = src;
      this.range = { s: s, e: e };
      this.startCtx = this.ctx.currentTime;
      this.startFrame = s;
      this.playing = true;
      $("btn-play").textContent = "⏸ 暂停";
      $("btn-stop").disabled = false;
      this.tick();
    },
    rangeIsRegion: false,
    tick: function () {
      var self = this;
      cancelAnimationFrame(this.raf);
      var loopFn = function () {
        if (!self.playing) return;
        var f = self.startFrame + (self.ctx.currentTime - self.startCtx) * SR;
        if (wv) wv.setPlayhead(f);
        updatePlayTime(Math.min(f, state.wav.decoded.frames));
        self.raf = requestAnimationFrame(loopFn);
      };
      this.raf = requestAnimationFrame(loopFn);
    },
    finish: function () {
      this.playing = false;
      cancelAnimationFrame(this.raf);
      if (wv) wv.setPlayhead(null);
      $("btn-play").textContent = "▶ 播放";
      $("btn-stop").disabled = true;
      updatePlayTime(0);
    },
    stopSource: function (updateUI) {
      this.token++;
      cancelAnimationFrame(this.raf);
      if (this.src) { try { this.src.onended = null; this.src.stop(); } catch (_) {} try { this.src.disconnect(); } catch (_) {} this.src = null; }
      this.playing = false;
      if (updateUI !== false) {
        if (wv) wv.setPlayhead(null);
        $("btn-play").textContent = "▶ 播放";
        $("btn-stop").disabled = true;
        updatePlayTime(0);
      }
    },
    stop: function () { this.stopSource(true); }
  };

  function updatePlayTime(f) {
    var N = state.wav ? state.wav.decoded.frames : 0;
    $("play-time").textContent = fmtTime(f) + " / " + fmtTime(N);
  }

  function playSelectedRegion() {
    var sel = state.selected;
    if (!sel || !state.regions[sel.ch] || !state.regions[sel.ch][sel.index]) {
      toast("请先在波形上点击一个坏区色带");
      return;
    }
    var iv = state.regions[sel.ch][sel.index];
    player.rangeIsRegion = true;
    player.play(iv[0], iv[1]);
  }

  /* ============================ loading / importing ============================ */

  function commitLoaded(cfg) {
    // All decoding/validation happens before this point, so a bad file never
    // reaches here and the previous project stays intact.
    state.wav = { name: cfg.name, bytes: cfg.bytes, decoded: cfg.decoded };
    state.model = cfg.model;
    state.regions = [DropoutSolver.unionIntervals(cfg.regions[0] || []), DropoutSolver.unionIntervals(cfg.regions[1] || [])];
    state.undo = []; state.redo = [];
    state.selected = null; state.page = 0;
    state.result = null; state.missing = []; state.valueMap = new Map();
    state.repairedFull = null; state.stale = false;
    player.invalidate(); player.stopSource(false);
    updateProjectMeta();
    populateModelEditor();
    renderRegionLists();
    updateHistoryButtons();
    renderTable();
    updatePlayTime(0);
    wv.setData({
      pcm: cfg.decoded.pcm, repairedFull: null, N: cfg.decoded.frames,
      regions: state.regions, selected: null, tool: state.tool, waveMode: state.waveMode
    });
    $("btn-export-wav").disabled = true;
    $("btn-export-json").disabled = true;
    $("btn-solve").disabled = false;
    $("btn-play").disabled = false;
    $("btn-play-region").disabled = false;
    clearBanner();
    syncZoomSlider();
    runSolveImmediate();
  }

  function updateProjectMeta() {
    var el = $("project-meta");
    var txt = $("project-meta-text");
    $("btn-save-project").disabled = !state.wav;
    if (!state.wav) { el.classList.remove("loaded"); txt.textContent = "未加载音频 — 可先载入内置样例"; return; }
    var d = state.wav.decoded;
    el.classList.add("loaded");
    txt.textContent = state.wav.name + " · " + d.sampleRate + "Hz · " + d.channels + "ch · PCM" + d.bitsPerSample +
      " · " + d.frames + " 帧 (" + (d.frames / SR).toFixed(2) + "s)";
  }

  function showImportError(e) {
    var errors = e && e.errors ? e.errors : (e && e.path ? [{ path: e.path, message: e.message }] : [{ path: "", message: (e && e.message) || String(e) }]);
    showBanner("文件字段/格式校验未通过，当前工程已保留", errors);
    toast("导入失败：" + ((e && e.message) || e));
  }

  async function loadSampleFromFetch() {
    var fr = await fetch("samples/fit.json", { cache: "no-store" });
    var wr = await fetch("samples/dropout.wav");
    if (!fr.ok || !wr.ok) throw new Error("内置样例资源 HTTP " + fr.status + "/" + wr.status);
    var fitText = await fr.text();
    var wavBuf = await wr.arrayBuffer();
    var parsed = DropoutSolver.parseCaseJson(fitText);
    var bytes = new Uint8Array(wavBuf);
    var decoded = DropoutWav.decodeWav(bytes);
    commitLoaded({ name: "dropout.wav", bytes: bytes, decoded: decoded, model: parsed.model, regions: DropoutSolver.holesToRegions(parsed.holes) });
  }

  async function handleSampleButton() {
    try { await loadSampleFromFetch(); toast("已载入内置样例并完成联合求解"); }
    catch (e) { showImportError(e); }
  }

  function zipEntryByName(zip, name) {
    if (zip.entries) {
      for (var i = 0; i < zip.entries.length; i++) if (zip.entries[i].name === name) return zip.entries[i];
    }
    return null;
  }

  async function handleZipFile(file) {
    try {
      var buf = await file.arrayBuffer();
      var zip = await DropoutZip.unzip(new Uint8Array(buf));
      // NOTE: zip.map maps name -> raw bytes; entry objects ({name,bytes}) live
      // in zip.entries / findEntry. Resolve entry objects so .bytes is valid.
      var wavEntry = zipEntryByName(zip, "dropout.wav") || DropoutZip.findEntry(zip, ".wav");
      if (!wavEntry) throw new DropoutZip.ZipError("ZIP 根目录未找到 dropout.wav 或任何 .wav");
      var jsonEntry = zipEntryByName(zip, "fit.json") || zipEntryByName(zip, "project.json") || DropoutZip.findEntry(zip, ".json");
      if (!jsonEntry) throw new DropoutZip.ZipError("ZIP 中未找到 fit.json / project.json");
      var text = new TextDecoder("utf-8").decode(jsonEntry.bytes);
      var parsed = DropoutSolver.parseProjectJson(text);
      var decoded = DropoutWav.decodeWav(wavEntry.bytes);
      commitLoaded({
        name: wavEntry.name || file.name,
        bytes: wavEntry.bytes,
        decoded: decoded,
        model: parsed.model,
        regions: parsed.regions
      });
      toast("案例包已载入：" + wavEntry.name + " + " + jsonEntry.name);
    } catch (e) { showImportError(e); }
  }

  async function handleWavFile(file) {
    try {
      var bytes = new Uint8Array(await file.arrayBuffer());
      var decoded = DropoutWav.decodeWav(bytes);
      commitLoaded({ name: file.name, bytes: bytes, decoded: decoded, model: state.model || DEFAULT_MODEL, regions: [[], []] });
      toast("WAV 已载入：可标记坏区，或导入配套 fit.json");
    } catch (e) { showImportError(e); }
  }

  async function handleJsonFile(file) {
    try {
      var text = await file.text();
      var parsed = DropoutSolver.parseProjectJson(text);
      if (parsed.kind === "project" && parsed.source.audioBase64) {
        var bytes = DropoutWav.base64ToBytes(parsed.source.audioBase64);
        var decoded = DropoutWav.decodeWav(bytes);
        commitLoaded({ name: parsed.source.name || file.name, bytes: bytes, decoded: decoded, model: parsed.model, regions: parsed.regions });
        toast("工程已载入（含内嵌音频）");
        return;
      }
      if (!state.wav) throw new Error("JSON 内容有效，但当前没有已加载的 WAV；请先导入 WAV 或案例 ZIP");
      var N = state.wav.decoded.frames;
      var regs = parsed.regions;
      var errs = [];
      regs.forEach(function (ivs, c) {
        ivs.forEach(function (iv, i) {
          DropoutSolver.clampIntervalToFrames(iv[0], iv[1], N).forEach(function (x) {
            errs.push({ path: "regions[" + c + "][" + i + "]", message: x.message });
          });
        });
      });
      if (errs.length) throw new DropoutSolver.ValidationError(errs);
      state.model = parsed.model;
      state.regions = [DropoutSolver.unionIntervals(regs[0]), DropoutSolver.unionIntervals(regs[1])];
      state.undo = []; state.redo = []; state.selected = null; state.page = 0;
      populateModelEditor();
      renderRegionLists();
      updateHistoryButtons();
      renderTable();
      refreshWaveData();
      clearBanner();
      runSolveImmediate();
      toast("已把 JSON 的模型与坏区应用到当前 WAV");
    } catch (e) { showImportError(e); }
  }

  function saveProject() {
    if (!state.wav) { toast("请先加载音频"); return; }
    var proj = {
      kind: "dropout-covariance-repair-project",
      version: 1,
      savedAt: new Date().toISOString(),
      source: {
        name: state.wav.name,
        sampleRate: SR, channels: 2,
        frames: state.wav.decoded.frames,
        pcmBits: 16
      },
      model: state.model,
      regions: state.regions,
      audioBase64: DropoutWav.bytesToBase64(state.wav.bytes)
    };
    downloadText(JSON.stringify(proj), baseName(state.wav.name) + "-project.json");
    toast("工程 JSON 已保存（含内嵌 WAV 与全部坏区）");
  }

  function exportWav() {
    if (!state.result) { toast("请先求解"); return; }
    var out = new Int16Array(state.wav.decoded.pcm); // known codes copied unchanged
    state.missing.forEach(function (m) { out[2 * m.frame + m.ch] = DropoutWav.quantizeHalfAway(m.value); });
    var blob = DropoutWav.wavToBlob(out, SR, 2);
    downloadBlob(blob, baseName(state.wav.name) + "-repaired.wav");
    toast("已导出 WAV：已知码逐样本不变，缺失值中点远离零后夹到 16 位");
  }

  function exportJson() {
    if (!state.result) { toast("请先求解"); return; }
    var payload = DropoutSolver.buildExportPayload({
      name: state.wav.name,
      sampleRate: SR, channels: 2,
      frames: state.wav.decoded.frames, bitsPerSample: 16,
      a: state.model.a, w: state.model.w, lambda: state.model.lambda,
      regions: state.regions
    }, {
      N: state.result.N, M: state.result.M, p: state.result.p,
      missing: state.missing, regions: state.regions, stats: state.result.stats
    });
    downloadText(JSON.stringify(payload, null, 2), baseName(state.wav.name) + "-repair-result.json");
    toast("已导出未量化结果 JSON（" + state.missing.length + " 个缺失位置）");
  }

  /* ============================ hover tooltip / inspector ============================ */

  function handleHover(info) {
    var tip = $("hover-tip");
    if (!info || !state.wav) { tip.hidden = true; return; }
    var html = frameReadoutHTML(info.frame);
    tip.innerHTML = html;
    tip.hidden = false;
    var wrap = $("wave-wrap").getBoundingClientRect();
    var tw = tip.offsetWidth || 220, th = tip.offsetHeight || 120;
    var x = info.clientX - wrap.left + 16;
    var y = info.clientY - wrap.top + 16;
    if (x + tw > wrap.width - 8) x = info.clientX - wrap.left - tw - 12;
    if (y + th > wrap.height - 8) y = wrap.height - th - 8;
    tip.style.left = Math.max(6, x) + "px";
    tip.style.top = Math.max(6, y) + "px";
    $("inspector").innerHTML = frameReadoutText(info.frame);
  }

  function frameReadoutText(frame) {
    var N = state.wav.decoded.frames;
    var f = Math.max(0, Math.min(N - 1, Math.round(frame)));
    var pcm = state.wav.decoded.pcm;
    var lines = ["帧 " + f + "  t=" + (f / SR).toFixed(4) + "s"];
    for (var c = 0; c < 2; c++) {
      var m = state.valueMap.get(c + ":" + f);
      lines.push((c === 0 ? "左耳 ch0" : "右耳 ch1") +
        "  原码=" + pcm[2 * f + c] +
        (m ? "  目标=" + m.value.toFixed(6) + "  量化=" + m.quantized : "  （已知码，固定）"));
    }
    return lines.join("\n");
  }

  /* ============================ view controls ============================ */

  function zoomSpanFor(v) {
    var N = state.wav.decoded.frames;
    var minSpan = Math.max(32, Math.min(N, N / 2000));
    return N * Math.pow(minSpan / N, v / 100);
  }
  function syncZoomSlider() {
    if (!state.wav || !wv) return;
    var N = state.wav.decoded.frames;
    var minSpan = Math.max(32, Math.min(N, N / 2000));
    var span = wv.view.end - wv.view.start;
    var v = 100 * Math.log(span / N) / Math.log(minSpan / N);
    $("zoom-slider").value = Math.max(0, Math.min(100, Math.round(v)));
  }

  /* ============================ wiring ============================ */

  function wire() {
    wv = new DropoutWaveView.WaveView($("waveform"), $("wave-overlay"), $("overview"), {
      onHover: handleHover,
      onCommitRegion: commitRegionEdit,
      onSelectRegion: function (hit) { state.selected = hit; syncSelectionUI(); },
      onPlayRegion: function (hit) { state.selected = hit; syncSelectionUI(); player.rangeIsRegion = true; player.play(hit ? state.regions[hit.ch][hit.index][0] : 0, hit ? state.regions[hit.ch][hit.index][1] : 1); },
      onViewChange: syncZoomSlider
    });
    $("waveform").tabIndex = 0;

    // Read-only inspection hook used by the browser acceptance tests.
    window.__dropoutRepair = {
      get wv() { return wv; },
      get state() { return state; }
    };

    $("btn-sample").addEventListener("click", handleSampleButton);
    $("btn-zip").addEventListener("click", function () { $("file-zip").click(); });
    $("btn-wav").addEventListener("click", function () { $("file-wav").click(); });
    $("btn-json").addEventListener("click", function () { $("file-json").click(); });
    $("btn-load-project").addEventListener("click", function () { $("file-project").click(); });
    $("btn-save-project").addEventListener("click", saveProject);
    $("banner-close").addEventListener("click", function () { $("banner").hidden = true; });

    $("file-zip").addEventListener("change", function (e) { var f = e.target.files[0]; if (f) handleZipFile(f); e.target.value = ""; });
    $("file-wav").addEventListener("change", function (e) { var f = e.target.files[0]; if (f) handleWavFile(f); e.target.value = ""; });
    $("file-json").addEventListener("change", function (e) { var f = e.target.files[0]; if (f) handleJsonFile(f); e.target.value = ""; });
    $("file-project").addEventListener("change", function (e) { var f = e.target.files[0]; if (f) handleJsonFile(f); e.target.value = ""; });

    document.querySelectorAll("[data-tool]").forEach(function (b) {
      b.addEventListener("click", function () {
        state.tool = b.dataset.tool;
        document.querySelectorAll("[data-tool]").forEach(function (x) { x.classList.toggle("active", x === b); });
        refreshWaveData();
        toast("工具：" + b.textContent.trim());
      });
    });

    document.querySelectorAll("[data-wave]").forEach(function (b) {
      b.addEventListener("click", function () {
        state.waveMode = b.dataset.wave;
        document.querySelectorAll("[data-wave]").forEach(function (x) { x.classList.toggle("active", x === b); });
        refreshWaveData();
      });
    });

    document.querySelectorAll("[data-src]").forEach(function (b) {
      b.addEventListener("click", function () {
        state.playSrc = b.dataset.src;
        document.querySelectorAll("[data-src]").forEach(function (x) { x.classList.toggle("active", x === b); });
        if (player.playing && player.range) {
          player.play(player.range.s, player.range.e);
        }
      });
    });

    $("btn-undo").addEventListener("click", undo);
    $("btn-redo").addEventListener("click", redo);
    $("btn-apply-model").addEventListener("click", applyModelFromUI);
    $("btn-solve").addEventListener("click", runSolveImmediate);
    $("btn-export-wav").addEventListener("click", exportWav);
    $("btn-export-json").addEventListener("click", exportJson);

    $("btn-play").addEventListener("click", function () {
      if (!state.wav) return;
      if (player.playing) { player.stop(); }
      else { player.rangeIsRegion = false; player.play(0, state.wav.decoded.frames); }
    });
    $("btn-stop").addEventListener("click", function () { player.stop(); });
    $("btn-play-region").addEventListener("click", playSelectedRegion);
    $("loop-region").addEventListener("change", function () {
      if (player.playing && state.selected) playSelectedRegion();
    });

    $("btn-zoom-in").addEventListener("click", function () { wv.zoomBy(0.65); });
    $("btn-zoom-out").addEventListener("click", function () { wv.zoomBy(1.5); });
    $("btn-fit").addEventListener("click", function () { wv.fit(); });
    $("zoom-slider").addEventListener("input", function () {
      if (!state.wav) return;
      var v = +$("zoom-slider").value;
      var span = zoomSpanFor(v);
      var N = state.wav.decoded.frames;
      var c = (wv.view.start + wv.view.end) / 2;
      var s = c - span / 2, e = s + span;
      if (s < 0) { e -= s; s = 0; }
      if (e > N) { s -= (e - N); e = N; if (s < 0) s = 0; }
      wv.setView({ start: s, end: e });
    });

    $("page-prev").addEventListener("click", function () { state.page--; renderTable(); });
    $("page-next").addEventListener("click", function () { state.page++; renderTable(); });

    // Keyboard shortcuts (ignore while typing in fields).
    document.addEventListener("keydown", function (e) {
      var t = e.target;
      var typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      var mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === "z" || e.key === "Z")) {
        if (typing) return;
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      } else if (mod && (e.key === "y" || e.key === "Y")) {
        if (typing) return;
        e.preventDefault(); redo();
      } else if ((e.key === "Delete" || e.key === "Backspace") && !typing && state.selected &&
                 (t === document.body || t === $("waveform"))) {
        var sel = state.selected;
        var next = state.regions.map(function (list, cc) {
          if (cc !== sel.ch) return list;
          return list.filter(function (_, idx) { return idx !== sel.index; });
        });
        commitRegions(next);
        state.selected = null; syncSelectionUI();
      } else if (e.key === " " && !typing && (t === document.body || t === $("waveform"))) {
        e.preventDefault();
        $("btn-play").click();
      }
    });

    // Drag & drop files anywhere.
    var dragDepth = 0;
    window.addEventListener("dragenter", function (e) {
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0) {
        dragDepth++; $("drop-overlay").hidden = false;
      }
    });
    window.addEventListener("dragover", function (e) { e.preventDefault(); });
    window.addEventListener("dragleave", function () {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) $("drop-overlay").hidden = true;
    });
    window.addEventListener("drop", function (e) {
      e.preventDefault(); dragDepth = 0; $("drop-overlay").hidden = true;
      var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      routeFile(f);
    });

    window.addEventListener("resize", function () { if (wv) { wv._resize(); wv.requestRender(); wv.renderOverview(); } });

    updateProjectMeta();
    renderRegionLists();
    renderTable();
    setStatus("idle", "尚未加载数据 — 点击「载入内置样例」或导入案例 ZIP");
    if (!/[?&]noautoload=1\b/.test(window.location.search)) autoloadSample();
  }

  function routeFile(f) {
    var n = f.name.toLowerCase();
    if (n.endsWith(".zip")) handleZipFile(f);
    else if (n.endsWith(".wav")) handleWavFile(f);
    else if (n.endsWith(".json")) handleJsonFile(f);
    else toast("不支持的文件类型：" + f.name + "（请提供 ZIP / WAV / JSON）");
  }

  function autoloadSample() {
    loadSampleFromFetch().then(function () {
      toast("已自动载入内置样例，可直接标记/求解/导出");
    }).catch(function () {
      // file:// or offline: user can use the buttons / import the zip.
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
