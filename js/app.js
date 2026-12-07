/*
 * 唱片刻纹 · 间距试排 —— 页面交互与 Canvas 渲染
 * 求解全部委托 js/solver.js（手写差分约束，无优化库）。
 */
(function () {
  "use strict";

  var S = window.GrooveSolver;
  if (!S) { document.body.innerHTML = '<p style="padding:40px">求解器 js/solver.js 未能加载。</p>'; return; }

  /* ---------------- DOM ---------------- */
  var $ = function (id) { return document.getElementById(id); };
  var els = {
    themeToggle: $("themeToggle"),
    importBtn: $("importBtn"), sampleBtn: $("sampleBtn"), fileInput: $("fileInput"),
    dragOverlay: $("dragOverlay"),
    metaFile: $("metaFile"), metaN: $("metaN"), metaK: $("metaK"), metaTurns: $("metaTurns"),
    metaDisc: $("metaDisc"), metaGap0: $("metaGap0"),
    importErrors: $("importErrors"),
    gapInput: $("gapInput"), gapHint: $("gapHint"),
    lockSummary: $("lockSummary"), unlockAllBtn: $("unlockAllBtn"), resetLocksBtn: $("resetLocksBtn"),
    statusBadge: $("statusBadge"), statusText: $("statusText"),
    heroStats: $("heroStats"), sumValue: $("sumValue"), rangeValue: $("rangeValue"),
    msValue: $("msValue"), edgeValue: $("edgeValue"),
    reasonBox: $("reasonBox"), exportBtn: $("exportBtn"), copyBtn: $("copyBtn"), exportHint: $("exportHint"),
    wheelFrame: $("wheelFrame"), wheelCanvas: $("wheelCanvas"), wheelTooltip: $("wheelTooltip"),
    wheelEmpty: $("wheelEmpty"), profileCanvas: $("profileCanvas"),
    scaleNote: $("scaleNote"),
    jumpInput: $("jumpInput"), jumpBtn: $("jumpBtn"), prevBtn: $("prevBtn"), nextBtn: $("nextBtn"),
    inspectorBody: $("inspectorBody"),
    tableDetails: $("tableDetails"), tableBody: $("tableBody"), tableCount: $("tableCount"),
    toastWrap: $("toastWrap"), liveRegion: $("liveRegion")
  };

  /* ---------------- 固定的轮盘配色（黑色唱片实体，两种主题下一致） ---------------- */
  var WHEEL_COLORS = {
    surface: "#0a0a0d",
    vinylInner: "#191920",
    vinylOuter: "#0b0b0f",
    hub: "#050507",
    ring: "rgba(255,255,255,0.26)",
    ringSoft: "rgba(255,255,255,0.12)",
    label: "rgba(236,236,242,0.78)",
    groove: "#338ced",
    grooveStroke: "rgba(157,200,247,0.9)",
    grooveEvenAlpha: 0.52,
    grooveOddAlpha: 0.38,
    select: "#ffc233",
    selectFill: "rgba(242,166,0,0.30)",
    neighbor: "#9887ef",
    neighborFill: "rgba(152,135,239,0.26)",
    ok: "#0aac23",
    okText: "#53c556",
    bad: "#eb6263",
    badText: "#ff8586",
    hover: "rgba(255,255,255,0.75)",
    pillBg: "rgba(12,12,16,0.86)"
  };

  /* ---------------- 状态 ---------------- */
  var state = {
    data: null,          // 校验后的规范化数据
    fileName: null,
    gap: 5,
    locks: null,         // number|null[]，与 sectors 等长（null=无锁定）
    result: null,       // solver 返回（成功或失败）
    reports: null,      // 统一的 {inEdge,outEdge,clearance}（成功取自顶层，失败取 res.reports）
    rView: null,         // 用于渲染的半径向量（失败时为 best-effort dist）
    scaleMode: "disc",   // 轮盘径向映射：disc=盘面全域；fit=适配排法范围
    selected: 0,
    wheelHover: null,
    profHover: null,
    solving: false
  };
  var WG = null;        // 轮盘几何缓存（命中测试用）
  var PG = null;        // 剖面几何缓存
  var drawQueued = false;
  var gapDebounce = null;

  /* ---------------- 小工具 ---------------- */
  function toast(msg, kind) {
    var t = document.createElement("div");
    t.className = "toast" + (kind === "ok" ? " toast-ok" : kind === "err" ? " toast-err" : "");
    t.textContent = msg;
    els.toastWrap.appendChild(t);
    setTimeout(function () {
      t.style.opacity = "0";
      t.style.transition = "opacity .25s";
      setTimeout(function () { t.remove(); }, 260);
    }, 2600);
  }
  function announce(msg) { els.liveRegion.textContent = msg; }
  function fmt(n) { return Number(n).toLocaleString("zh-CN"); }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function rafDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(function () { drawQueued = false; drawWheel(); drawProfile(); });
  }
  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  /* ---------------- 主题 ---------------- */
  function applyThemeBtn() {
    var dark = document.documentElement.dataset.theme !== "light";
    els.themeToggle.setAttribute("aria-pressed", dark ? "true" : "false");
    els.themeToggle.title = dark ? "当前深色主题，切换到浅色" : "当前浅色主题，切换到深色";
  }
  els.themeToggle.addEventListener("click", function () {
    var next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("gcp-theme", next); } catch (e) {}
    applyThemeBtn();
    rafDraw();
  });
  applyThemeBtn();

  // 轮盘径向映射切换
  function updateScaleNote() {
    if (!state.data) { els.scaleNote.textContent = "按盘面允许半径 [inner, outer] 等比映射"; return; }
    els.scaleNote.textContent = state.scaleMode === "disc"
      ? "按盘面允许半径 [" + state.data.inner + ", " + state.data.outer + "] 等比映射"
      : "放大到本次排法的沟槽半径范围（盘面 [" + state.data.inner + ", " + state.data.outer + "] 限可能在视野外）";
  }
  document.querySelectorAll(".seg-btn[data-scale]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.scaleMode = btn.dataset.scale === "fit" ? "fit" : "disc";
      document.querySelectorAll(".seg-btn[data-scale]").forEach(function (b) {
        var on = b === btn;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
      updateScaleNote();
      rafDraw();
    });
  });

  /* ---------------- 数据导入 ---------------- */
  function showImportErrors(errors) {
    els.importErrors.hidden = false;
    els.importErrors.innerHTML = "";
    errors.forEach(function (m) {
      var li = document.createElement("li");
      li.textContent = m;
      els.importErrors.appendChild(li);
    });
  }
  function clearImportErrors() { els.importErrors.hidden = true; els.importErrors.innerHTML = ""; }

  function loadData(raw, fileName) {
    var checked = S.validateData(raw);
    if (!checked.ok) {
      showImportErrors(checked.errors);
      toast("JSON 校验未通过，请查看数据卡片中的错误", "err");
      return false;
    }
    clearTimeout(gapDebounce);
    clearImportErrors();
    state.data = checked.data;
    state.fileName = fileName || "未命名 JSON";
    state.gap = state.data.gap;
    state.locks = state.data.sectors.map(function (s) { return s.lock; });
    els.gapInput.value = String(state.data.gap);
    els.gapInput.classList.remove("invalid");
    els.gapHint.textContent = "修改后自动重新求最优排法；间距为非负整数。";
    state.selected = 0;
    for (var i = 0; i < state.locks.length; i++) {
      if (state.locks[i] !== null) { state.selected = i; break; }
    }
    els.jumpInput.value = "";
    updateMeta();
    renderTable();
    renderInspector();
    setStatusSolving();
    rafDraw();
    runSolve();
    toast("已载入 " + state.data.sectors.length + " 个扇位（" + state.fileName + "）", "ok");
    return true;
  }

  function updateMeta() {
    var d = state.data, N = d.sectors.length, K = d.sectorsPerTurn;
    var turns = Math.ceil(N / K);
    var rem = N - (turns - 1) * K;
    els.metaFile.textContent = state.fileName;
    els.metaFile.title = state.fileName;
    els.metaN.textContent = N + " / 6000";
    els.metaK.textContent = K + "（2–256）";
    els.metaTurns.textContent = turns + " 圈" + (rem < K ? "（末圈 " + rem + " 位）" : "（每圈满位）");
    els.metaDisc.textContent = "[" + d.inner + ", " + d.outer + "]";
    els.metaGap0.textContent = String(d.gap);
    els.exportBtn.disabled = true;
    els.copyBtn.disabled = true;
    els.unlockAllBtn.disabled = false;
    els.resetLocksBtn.disabled = false;
    els.wheelEmpty.hidden = true;
    updateScaleNote();
  }

  function readFile(file) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { toast("文件超过 8MB，已拒绝", "err"); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var raw;
      try { raw = JSON.parse(String(reader.result)); }
      catch (e) { showImportErrors(["JSON 解析失败：" + e.message]); toast("JSON 解析失败", "err"); return; }
      loadData(raw, file.name);
    };
    reader.onerror = function () { toast("读取文件失败", "err"); };
    reader.readAsText(file);
  }

  els.importBtn.addEventListener("click", function () { els.fileInput.click(); });
  els.fileInput.addEventListener("change", function () {
    if (els.fileInput.files && els.fileInput.files[0]) readFile(els.fileInput.files[0]);
    els.fileInput.value = "";
  });
  els.sampleBtn.addEventListener("click", function () {
    if (window.GROOVE_SAMPLE_DATA) loadData(window.GROOVE_SAMPLE_DATA, "内置示例 groove-clearance.json");
    else toast("内置示例数据缺失（js/sample-data.js）", "err");
  });

  // 拖拽导入
  var dragDepth = 0;
  window.addEventListener("dragenter", function (e) {
    if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") < 0) return;
    e.preventDefault(); dragDepth++;
    els.dragOverlay.hidden = false;
  });
  window.addEventListener("dragover", function (e) { e.preventDefault(); });
  window.addEventListener("dragleave", function (e) {
    e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dragOverlay.hidden = true;
  });
  window.addEventListener("drop", function (e) {
    e.preventDefault(); dragDepth = 0; els.dragOverlay.hidden = true;
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) readFile(f);
  });

  /* ---------------- 求解调度 ---------------- */
  function setStatusSolving() {
    state.solving = true;
    els.statusBadge.dataset.state = "solving";
    els.statusText.textContent = "正在求最小总中心半径排法…";
    els.heroStats.hidden = true;
    els.reasonBox.hidden = true;
  }
  function scheduleSolve() {
    clearTimeout(gapDebounce);
    setStatusSolving();
    gapDebounce = setTimeout(runSolve, 200);
  }

  els.gapInput.addEventListener("input", function () {
    var v = Number(els.gapInput.value);
    if (!Number.isInteger(v) || v < 0 || v > S.MAX_ABS) {
      els.gapInput.classList.add("invalid");
      els.gapHint.textContent = "间距必须是 0–1,000,000 的整数；当前输入未生效。";
      return;
    }
    els.gapInput.classList.remove("invalid");
    els.gapHint.textContent = "修改后自动重新求最优排法；间距为非负整数。";
    state.gap = v;
    scheduleSolve();
  });

  function runSolve() {
    if (!state.data) return;
    var gapVal = Number(els.gapInput.value);
    if (!Number.isInteger(gapVal) || gapVal < 0 || gapVal > S.MAX_ABS) {
      els.gapInput.classList.add("invalid");
      return;
    }
    state.gap = gapVal;
    var res;
    try {
      res = S.solvePlan(state.data, { gap: gapVal, locks: state.locks });
    } catch (e) {
      console.error(e);
      res = { ok: false, reason: "invalid", errors: ["求解器内部错误：" + e.message] };
    }
    state.result = res;
    state.rView = res.ok ? res.r : (res.dist || null);
    state.reports = res.ok
      ? { inEdge: res.inEdge, outEdge: res.outEdge, clearance: res.clearance }
      : (res.reports || null);
    state.solving = false;
    renderStatus();
    renderInspector();
    renderTable();
    rafDraw();
    if (res.ok) {
      announce("求解完成：有解，最小总中心半径 " + res.sum + "，共 " + res.r.length + " 个扇位。");
    } else {
      announce("求解完成：无解。" + reasonShort(res));
    }
  }

  function reasonShort(res) {
    if (res.reason === "positive-cycle") return "约束环矛盾。";
    if (res.reason === "upper-bound") return "半径传播顶破盘面或锁定上界。";
    if (res.reason === "lock-bounds") return "锁定半径超出盘面允许区间。";
    return "数据不合法。";
  }

  function renderStatus() {
    var res = state.result;
    var lockedCount = state.locks ? state.locks.filter(function (v) { return v !== null; }).length : 0;
    els.lockSummary.innerHTML = state.data
      ? "当前锁定 <b>" + lockedCount + "</b> / " + state.data.sectors.length + " 个中心半径；生效间距 <b>" + state.gap + "</b>。"
      : "尚未导入数据。";

    if (!res) {
      els.statusBadge.dataset.state = "idle";
      els.statusText.textContent = "等待导入数据";
      els.heroStats.hidden = true;
      els.reasonBox.hidden = true;
      els.exportBtn.disabled = true; els.copyBtn.disabled = true;
      return;
    }

    if (res.ok) {
      els.statusBadge.dataset.state = "ok";
      els.statusText.textContent = "有解 · 已求得总中心半径最小的排法";
      els.heroStats.hidden = false;
      els.sumValue.textContent = fmt(res.sum);
      els.rangeValue.textContent = res.min + " ~ " + res.max;
      els.msValue.textContent = res.ms + " ms";
      var E = 2 * (state.data.sectors.length - 1) + Math.max(0, state.data.sectors.length - state.data.sectorsPerTurn);
      els.edgeValue.textContent = String(E);
      els.reasonBox.hidden = true;
      els.exportBtn.disabled = false;
      els.copyBtn.disabled = false;
      els.exportHint.textContent = "导出按输入顺序排列的 " + res.r.length + " 个中心半径整数（Σr = " + res.sum + "）。";
      return;
    }

    els.exportBtn.disabled = true;
    els.copyBtn.disabled = true;
    els.heroStats.hidden = true;
    els.reasonBox.hidden = false;
    els.statusBadge.dataset.state = "bad";
    els.statusText.textContent = noSolutionTitle(res);
    var html = '<div class="reason-title"><span aria-hidden="true">✕</span>' + noSolutionTitle(res) + "</div>";
    if (res.reason === "lock-bounds") {
      html += "<ul>" + res.conflicts.slice(0, 10).map(function (c) {
        return "<li>扇位 <b>#" + c.i + "</b> 锁定值 <b>" + c.lock + "</b> 不在其盘面中心区间 [" +
          c.discLow + ", " + c.discHigh + "] 内（合并锁定后区间 [" + c.L + ", " + c.U + "]）。</li>";
      }).join("") + "</ul>";
    } else if (res.reason === "positive-cycle" && res.cycle) {
      html += '<p style="margin:4px 0;color:var(--ink-2)">以下约束首尾相接形成正权环（环权 +' + res.cycle.weight +
        "），任何整数半径都无法同时满足：</p><ul>" +
        res.cycle.edges.slice(0, 12).map(function (ed) {
          return "<li>" + S.describeEdge(ed, state.data) + "</li>";
        }).join("") + "</ul>";
      if (res.cycle.edges.length > 12) html += "<p class='hint'>…环上共 " + res.cycle.edges.length + " 条约束边。</p>";
    } else if (res.reason === "upper-bound" && res.bad) {
      html += "<ul>" + res.bad.slice(0, 10).map(function (b) {
        return "<li>扇位 <b>#" + b.i + "</b> 的最小中心半径被传播到 <b>" + b.r +
          "</b>，超过其上界 <b>" + b.U + "</b>（盘面外限/锁定；该位 lo=" + b.sector.lo + "、hi=" +
          b.sector.hi + "）。</li>";
      }).join("") + "</ul>";
      if (res.bad.length > 10) html += "<p class='hint'>共 " + res.bad.length + " 个扇位顶破上界。</p>";
    } else if (res.errors) {
      html += "<ul>" + res.errors.slice(0, 10).map(function (m) { return "<li>" + escapeHtml(m) + "</li>"; }).join("") + "</ul>";
    }
    els.reasonBox.innerHTML = html;
    els.exportHint.textContent = "当前无可行排法，导出已禁用；请调大间距以外的约束余量或解除冲突锁定后重试。";
  }

  function noSolutionTitle(res) {
    if (res.reason === "positive-cycle") return "无解：间距与收量上限构成矛盾环";
    if (res.reason === "upper-bound") return "无解：所需半径超出盘面 / 锁定上界";
    if (res.reason === "lock-bounds") return "无解：锁定半径与盘面范围冲突";
    return "无解：输入数据不满足求解条件";
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ---------------- 导出 / 复制 ---------------- */
  function planArrayText() {
    if (!state.result || !state.result.ok) return null;
    return JSON.stringify(state.result.r);
  }
  els.exportBtn.addEventListener("click", function () {
    var text = planArrayText();
    if (text === null) { toast("当前无解，不能导出", "err"); return; }
    var blob = new Blob([text], { type: "application/json;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = "groove-clearance-plan.json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    toast("已导出 groove-clearance-plan.json（" + state.result.r.length + " 个整数）", "ok");
  });
  els.copyBtn.addEventListener("click", function () {
    var text = planArrayText();
    if (text === null) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast("半径数组已复制到剪贴板", "ok"); },
        function () { fallbackCopy(text); });
    } else fallbackCopy(text);
  });
  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); toast("半径数组已复制到剪贴板", "ok"); }
    catch (e) { toast("复制失败，请使用导出", "err"); }
    ta.remove();
  }

  /* ---------------- 锁定操作 ---------------- */
  els.unlockAllBtn.addEventListener("click", function () {
    if (!state.data) return;
    state.locks = state.locks.map(function () { return null; });
    toast("已解除全部中心半径锁定");
    runSolve();
  });
  els.resetLocksBtn.addEventListener("click", function () {
    if (!state.data) return;
    state.locks = state.data.sectors.map(function (s) { return s.lock; });
    toast("已恢复为文件中的锁定设置");
    runSolve();
  });

  /* ---------------- 选择 ---------------- */
  function selectIndex(i, fromKeyboard) {
    if (!state.data) return;
    var N = state.data.sectors.length;
    i = clamp(Math.round(Number(i) || 0), 0, N - 1);
    state.selected = i;
    renderInspector();
    syncTableSelection();
    rafDraw();
    var r = state.rView ? state.rView[i] : null;
    var t = Math.floor(i / state.data.sectorsPerTurn), j = i % state.data.sectorsPerTurn;
    announce("选中扇位 " + i + "，第 " + (t + 1) + " 圈第 " + (j + 1) + " 位" +
      (r !== null && r !== undefined ? "，中心半径 " + r : ""));
    if (els.tableDetails.open) {
      var row = els.tableBody.querySelector('tr[data-i="' + i + '"]');
      if (row) row.scrollIntoView({ block: "nearest" });
    }
    if (fromKeyboard) els.wheelCanvas.focus();
  }

  els.jumpBtn.addEventListener("click", function () {
    if (els.jumpInput.value.trim() === "") { els.jumpInput.focus(); return; }
    selectIndex(Number(els.jumpInput.value));
  });
  els.jumpInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); els.jumpBtn.click(); }
  });
  els.prevBtn.addEventListener("click", function () { selectIndex(state.selected - 1, true); });
  els.nextBtn.addEventListener("click", function () { selectIndex(state.selected + 1, true); });

  /* ---------------- 检查器 ---------------- */
  function sectorIssues(i) {
    var d = state.data, s = d.sectors[i], r = state.rView;
    var issues = [];
    if (!r || r[i] === undefined) return issues;
    var rv = r[i];
    if (rv + s.lo < d.inner) issues.push("内边 " + (rv + s.lo) + " < 盘面内限 " + d.inner);
    if (rv + s.hi > d.outer) issues.push("外边 " + (rv + s.hi) + " > 盘面外限 " + d.outer);
    if (i < d.sectors.length - 1) {
      var step = rv - r[i + 1];
      if (step < 0) issues.push("到下一位半径上升 " + (-step));
      else if (step > s.inwardLimit) issues.push("向内收 " + step + " > 本步上限 " + s.inwardLimit);
    }
    var K = d.sectorsPerTurn;
    if (i >= K && state.reports) {
      var c = state.reports.clearance[i];
      if (c < state.gap) issues.push("与上圈间隙 " + c + " < 要求 " + state.gap);
    }
    var lock = state.locks ? state.locks[i] : null;
    if (lock !== null && lock !== undefined && rv !== lock) {
      issues.push("中心 " + rv + " ≠ 锁定值 " + lock);
    }
    return issues;
  }

  function renderInspector() {
    // 保留正在输入的锁定值草稿
    var oldInput = els.inspectorBody.querySelector("#lockValueInput");
    var draft = null;
    if (oldInput && document.activeElement === oldInput) {
      draft = { value: oldInput.value, start: oldInput.selectionStart, end: oldInput.selectionEnd };
    }

    var d = state.data;
    if (!d) {
      els.inspectorBody.innerHTML = '<p class="inspector-empty">尚未选择扇位。点击轮盘中的任意沟槽段，或使用上方编号跳转。</p>';
      return;
    }
    var i = state.selected, K = d.sectorsPerTurn, N = d.sectors.length;
    var s = d.sectors[i];
    var t = Math.floor(i / K), j = i % K;
    var r = state.rView ? state.rView[i] : null;
    var lock = state.locks ? state.locks[i] : null;
    var reps = state.reports;
    var inE = reps ? reps.inEdge[i] : (r !== null ? r + s.lo : null);
    var outE = reps ? reps.outEdge[i] : (r !== null ? r + s.hi : null);
    var issues = sectorIssues(i);
    var isFeasible = !!(state.result && state.result.ok);

    var html = "";
    html += '<div class="ins-head">';
    html += "<h3>扇位 #" + i + "</h3>";
    html += '<span class="chip">第 ' + (t + 1) + ' 圈 · 第 ' + (j + 1) + " 位</span>";
    if (lock !== null) html += '<span class="chip chip-lock">🔒 锁定 r=' + lock + "</span>";
    if (!isFeasible && issues.length) html += '<span class="chip chip-bad">存在违例</span>';
    html += "</div>";

    if (issues.length) {
      html += '<ul class="violation-list">' + issues.map(function (m) { return "<li>" + escapeHtml(m) + "</li>"; }).join("") + "</ul>";
    }

    html += '<table class="radial-table" aria-label="扇位半径明细"><tbody>';
    html += "<tr><th scope='row'>中心半径 r</th><td><span class='big-r'>" + (r === null || r === undefined ? "—" : r) + "</span>" +
      (lock !== null ? ' <span class="lock-pill">LOCK</span>' : "") + "</td></tr>";
    html += "<tr><th scope='row'>沟槽内边 r+lo</th><td class='edge-in'>" + (inE === null ? "—" : inE) +
      ' <span class="muted">(r + ' + s.lo + ")</span></td></tr>";
    html += "<tr><th scope='row'>沟槽外边 r+hi</th><td class='edge-out'>" + (outE === null ? "—" : outE) +
      ' <span class="muted">(r + ' + s.hi + ")</span></td></tr>";
    html += "<tr><th scope='row'>径向偏移 lo / hi</th><td>" + s.lo + " / " + s.hi + "</td></tr>";
    html += "<tr><th scope='row'>盘面允许的中心区间</th><td>[" + (d.inner - s.lo) + ", " + (d.outer - s.hi) + "]</td></tr>";
    if (i < N - 1) {
      var actualStep = (r !== null && state.rView) ? r - state.rView[i + 1] : null;
      html += "<tr><th scope='row'>本步向内收量上限</th><td>≤ " + s.inwardLimit +
        (actualStep !== null ? ' <span class="muted">（实际 ' + actualStep + "）</span>" : "") + "</td></tr>";
    } else {
      html += "<tr><th scope='row'>本步向内收量上限</th><td><span class='muted'>末位，无后继步</span></td></tr>";
    }
    html += "</tbody></table>";

    // 与上圈间隙
    html += renderGapPanel(i, K, d, r);

    // 锁定操作
    html += '<div class="lock-panel">';
    html += '<label class="field-label" for="lockValueInput">锁定 / 修改中心半径（整数）</label>';
    html += '<div class="lock-actions">';
    html += '<input type="number" id="lockValueInput" min="' + S.MAX_ABS * -1 + '" max="' + S.MAX_ABS +
      '" step="1" inputmode="numeric" value="' + (lock !== null ? lock : (r === null || r === undefined ? "" : r)) +
      '" aria-label="要锁定的中心半径整数">';
    html += '<button type="button" class="btn btn-primary btn-sm" data-lock-apply>锁定此值</button>';
    html += '<button type="button" class="btn btn-ghost btn-sm" data-lock-current' + (r === null ? " disabled" : "") +
      ">锁定当前 r</button>";
    if (lock !== null) html += '<button type="button" class="btn btn-danger btn-sm" data-unlock>解除锁定</button>';
    html += "</div></div>";

    els.inspectorBody.innerHTML = html;

    if (draft) {
      var ni = els.inspectorBody.querySelector("#lockValueInput");
      if (ni) { ni.value = draft.value; try { ni.focus(); ni.setSelectionRange(draft.start, draft.end); } catch (e) {} }
    }
  }

  function renderGapPanel(i, K, d, r) {
    if (i < K) {
      var next = i + K < d.sectors.length ? i + K : -1;
      return '<div class="gap-panel"><div class="gap-line"><span class="gap-require">这是第 1 圈（最外圈）扇位，没有上一圈。</span></div>' +
        '<div class="gap-detail">' + (next >= 0 ? "同方位内圈对应扇位为 #" + next + "（点击轮盘或表格可查看其间隙）。" : "该方位没有内圈相邻扇位。") +
        "</div></div>";
    }
    var p = i - K;
    var c = state.reports ? state.reports.clearance[i] : null;
    var need = state.gap;
    var ok = c !== null && c >= need;
    var html = '<div class="gap-panel ' + (c === null ? "" : ok ? "gap-ok" : "gap-bad") + '">';
    html += '<div class="gap-line"><span class="gap-require">与上圈 #' + p + ' 同方位间隙</span>' +
      '<span class="gap-num">' + (c === null ? "—" : c) + "</span></div>";
    html += '<div class="gap-require">要求：外圈沟槽内边 − 内圈沟槽外边 ≥ <b>' + need + "</b></div>";
    if (r !== null) {
      var sp = d.sectors[p], sc = d.sectors[i];
      html += '<div class="gap-detail">(' + (state.rView[p] + sp.lo) + " 外圈#" + p + "内边) − (" +
        (r + sc.hi) + " 本圈#" + i + "外边)</div>";
    }
    if (c !== null) {
      html += '<div class="gap-verdict">' + (ok ? "✓ 达标，富余 " + (c - need) : "✕ 不足，还差 " + (need - c)) + "</div>";
    }
    html += "</div>";
    return html;
  }

  // 检查器事件委托
  els.inspectorBody.addEventListener("click", function (e) {
    var btn = e.target.closest("button");
    if (!btn || !state.data) return;
    var i = state.selected;
    if (btn.hasAttribute("data-unlock")) {
      state.locks[i] = null;
      toast("扇位 #" + i + " 已解锁");
      runSolve();
    } else if (btn.hasAttribute("data-lock-current")) {
      if (state.rView && state.rView[i] !== undefined) applyLock(i, state.rView[i]);
    } else if (btn.hasAttribute("data-lock-apply")) {
      var inp = els.inspectorBody.querySelector("#lockValueInput");
      var v = inp ? Number(inp.value) : NaN;
      if (!Number.isInteger(v) || Math.abs(v) > S.MAX_ABS) { toast("请输入 " + (-S.MAX_ABS) + " ~ " + S.MAX_ABS + " 的整数", "err"); return; }
      applyLock(i, v);
    }
  });
  els.inspectorBody.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && e.target && e.target.id === "lockValueInput") {
      e.preventDefault();
      var btn = els.inspectorBody.querySelector("[data-lock-apply]");
      if (btn) btn.click();
    }
  });
  function applyLock(i, v) {
    state.locks[i] = v;
    toast("扇位 #" + i + " 中心半径锁定为 " + v);
    runSolve();
  }

  /* ---------------- 数据表 ---------------- */
  function renderTable() {
    var d = state.data;
    if (!d) { els.tableBody.innerHTML = ""; els.tableCount.textContent = ""; return; }
    var N = d.sectors.length, K = d.sectorsPerTurn;
    els.tableCount.textContent = "（" + N + " 行，点击行选中）";
    var rv = state.rView;
    var reps = state.reports;
    var rows = [];
    for (var i = 0; i < N; i++) {
      var s = d.sectors[i], t = Math.floor(i / K), j = i % K;
      var r = rv ? rv[i] : null;
      var inE = reps ? reps.inEdge[i] : (r === null ? null : r + s.lo);
      var outE = reps ? reps.outEdge[i] : (r === null ? null : r + s.hi);
      var c = reps ? reps.clearance[i] : null;
      var gapCell = '<span class="lock-none">—</span>';
      if (c !== null && c !== undefined) {
        var okc = c >= state.gap;
        gapCell = '<span class="' + (okc ? "gap-ok" : "gap-bad") + '">' + c + " / " + state.gap + "</span>";
      } else if (i >= K) {
        gapCell = '<span class="lock-none">—</span>';
      } else {
        gapCell = '<span class="lock-none">最外圈</span>';
      }
      var lock = state.locks ? state.locks[i] : null;
      var lockCell = lock !== null ? '<span class="lock-pill">' + lock + "</span>" : '<span class="lock-none">—</span>';
      rows.push('<tr data-i="' + i + '" tabindex="-1" class="' + (i === state.selected ? "selected" : "") + '">' +
        "<td>#" + i + "</td>" +
        "<td>" + (t + 1) + "·" + (j + 1) + "</td>" +
        "<td>" + (r === null || r === undefined ? "—" : r) + "</td>" +
        "<td>" + (inE === null ? "—" : inE) + "</td>" +
        "<td>" + (outE === null ? "—" : outE) + "</td>" +
        "<td>" + gapCell + "</td>" +
        "<td>" + lockCell + "</td></tr>");
    }
    els.tableBody.innerHTML = rows.join("");
  }
  function syncTableSelection() {
    var prev = els.tableBody.querySelector("tr.selected");
    if (prev) prev.classList.remove("selected");
    var row = els.tableBody.querySelector('tr[data-i="' + state.selected + '"]');
    if (row) row.classList.add("selected");
  }
  els.tableBody.addEventListener("click", function (e) {
    var tr = e.target.closest("tr[data-i]");
    if (tr) selectIndex(Number(tr.getAttribute("data-i")));
  });

  /* ============================================================
     轮盘 Canvas
     ============================================================ */
  function fitCanvas(canvas) {
    var rect = canvas.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    var W = Math.max(1, rect.width), H = Math.max(1, rect.height);
    var bw = Math.round(W * dpr), bh = Math.round(H * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx: ctx, W: W, H: H };
  }

  function wheelLayout(W, H) {
    var d = state.data;
    var cx = W / 2, cy = H / 2;
    var Rmax = Math.min(W, H) / 2 - 15;
    var mode = state.scaleMode === "fit" ? "fit" : "disc";
    var dLo, dHi;
    if (mode === "fit" && state.reports) {
      // 适配本次排法的沟槽实际半径范围，把圈层铺满画面
      dLo = Infinity; dHi = -Infinity;
      for (var fi = 0; fi < d.sectors.length; fi++) {
        dLo = Math.min(dLo, state.reports.inEdge[fi], state.reports.outEdge[fi]);
        dHi = Math.max(dHi, state.reports.inEdge[fi], state.reports.outEdge[fi]);
      }
      if (!isFinite(dLo) || dHi - dLo < 1) { dLo = d.inner; dHi = d.outer; }
      var padF = (dHi - dLo) * 0.06 + 1e-6;
      dLo -= padF; dHi += padF;
    } else {
      // 盘面全域：[inner, outer] 物理等比映射
      dLo = d.inner; dHi = d.outer;
      var padD = (dHi - dLo) * 0.02 + 1e-6;
      dLo -= padD; dHi += padD;
    }
    if (dHi - dLo < 1) { dLo -= 1; dHi += 1; }
    var Rc = Math.max(12, Rmax * 0.1);
    var scale = (Rmax - Rc) / (dHi - dLo);
    function px(r) { return Rc + (r - dLo) * scale; }
    function invPx(p) { return dLo + (p - Rc) / scale; }
    var K = d.sectorsPerTurn, step = 2 * Math.PI / K, inset = step * 0.07;
    return {
      W: W, H: H, cx: cx, cy: cy, Rmax: Rmax, dLo: dLo, dHi: dHi, Rc: Rc, scale: scale, mode: mode,
      px: px, invPx: invPx, K: K, step: step, inset: inset,
      angleCenter: function (j) { return -Math.PI / 2 + (j + 0.5) * step; },
      slotPhi: function (j) { return [-Math.PI / 2 + j * step + inset, -Math.PI / 2 + (j + 1) * step - inset]; }
    };
  }

  function annularPath(ctx, g, i, rIn, rOut) {
    var j = i % g.K;
    var phi = g.slotPhi(j);
    var a0 = phi[0], a1 = phi[1];
    ctx.beginPath();
    ctx.arc(g.cx, g.cy, rOut, a0, a1, false);
    ctx.arc(g.cx, g.cy, rIn, a1, a0, true);
    ctx.closePath();
  }

  function drawWheel() {
    var canvas = els.wheelCanvas;
    var fit = fitCanvas(canvas);
    var ctx = fit.ctx, W = fit.W, H = fit.H;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = WHEEL_COLORS.surface;
    ctx.fillRect(0, 0, W, H);
    if (!state.data || !state.rView) { WG = null; return; }

    var g = wheelLayout(W, H);
    WG = g;
    var d = state.data, N = d.sectors.length;
    var reps = state.reports;
    var rv = state.rView;
    var Rinner = g.px(d.inner);
    var Router = g.px(d.outer);
    // disc 模式唱片外沿即盘面外限；fit 模式唱片铺满可用半径，外限环可能在视野外
    var Rbase = g.mode === "fit" ? g.Rmax : Math.min(Router, g.Rmax);
    var outerRingVisible = Router <= g.Rmax + 1;

    // 唱片底
    var grad = ctx.createRadialGradient(g.cx, g.cy, Math.max(2, Rbase * 0.05), g.cx, g.cy, Rbase);
    grad.addColorStop(0, WHEEL_COLORS.vinylInner);
    grad.addColorStop(0.72, "#101015");
    grad.addColorStop(1, WHEEL_COLORS.vinylOuter);
    ctx.beginPath(); ctx.arc(g.cx, g.cy, Rbase, 0, Math.PI * 2);
    ctx.fillStyle = grad; ctx.fill();
    ctx.lineWidth = 1.2; ctx.strokeStyle = WHEEL_COLORS.ringSoft; ctx.stroke();

    // 同心纹理
    ctx.save();
    ctx.beginPath(); ctx.arc(g.cx, g.cy, Rbase, 0, Math.PI * 2); ctx.clip();
    for (var rr = Rbase * 0.18; rr < Rbase; rr += Math.max(7, Rbase * 0.035)) {
      ctx.beginPath(); ctx.arc(g.cx, g.cy, rr, 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(255,255,255,0.022)"; ctx.lineWidth = 1; ctx.stroke();
    }
    ctx.restore();

    // 标签区（内限以内）与轴孔
    ctx.beginPath(); ctx.arc(g.cx, g.cy, Math.max(0, Math.min(Rinner, Rbase)), 0, Math.PI * 2);
    ctx.fillStyle = "rgba(255,255,255,0.035)"; ctx.fill();
    ctx.setLineDash([4, 4]); ctx.lineWidth = 1; ctx.strokeStyle = WHEEL_COLORS.ring; ctx.stroke();
    ctx.setLineDash([]);
    var Rhub = Math.max(5, Rbase * 0.022);
    ctx.beginPath(); ctx.arc(g.cx, g.cy, Rhub, 0, Math.PI * 2);
    ctx.fillStyle = WHEEL_COLORS.hub; ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.22)"; ctx.stroke();

    // 外限环（fit 模式下若超出适配视野则不画）
    if (outerRingVisible) {
      ctx.beginPath(); ctx.arc(g.cx, g.cy, Math.min(Router, Rbase), 0, Math.PI * 2);
      ctx.lineWidth = 1.4; ctx.strokeStyle = WHEEL_COLORS.ring; ctx.stroke();
    }

    // 普通沟槽带（按圈奇偶分两个 Path2D，减少状态切换）
    var sel = state.selected;
    var pairB = sel >= g.K ? sel - g.K : (sel + g.K < N ? sel + g.K : -1);
    var hover = state.wheelHover;
    var badSet = {};
    for (var bi = 0; bi < N; bi++) {
      if (rv[bi] + d.sectors[bi].lo < d.inner || rv[bi] + d.sectors[bi].hi > d.outer) badSet[bi] = true;
      if (bi >= g.K && reps && reps.clearance[bi] !== null && reps.clearance[bi] < state.gap) { badSet[bi] = true; badSet[bi - g.K] = true; }
    }

    var pathEven = new Path2D(), pathOdd = new Path2D();
    for (var i = 0; i < N; i++) {
      if (i === sel || i === pairB || hover === i || badSet[i]) continue;
      var s = d.sectors[i];
      var rA = g.px(rv[i] + s.lo), rB = g.px(rv[i] + s.hi);
      if (rB < rA) { var tmp = rA; rA = rB; rB = tmp; }
      var p = (Math.floor(i / g.K) % 2 === 0) ? pathEven : pathOdd;
      var jj = i % g.K, phi = g.slotPhi(jj);
      p.moveTo(g.cx + Math.cos(phi[0]) * rB, g.cy + Math.sin(phi[0]) * rB);
      p.arc(g.cx, g.cy, rB, phi[0], phi[1], false);
      p.arc(g.cx, g.cy, rA, phi[1], phi[0], true);
      p.closePath();
    }
    ctx.fillStyle = WHEEL_COLORS.groove;
    ctx.globalAlpha = WHEEL_COLORS.grooveEvenAlpha; ctx.fill(pathEven);
    ctx.globalAlpha = WHEEL_COLORS.grooveOddAlpha; ctx.fill(pathOdd);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = WHEEL_COLORS.grooveStroke; ctx.lineWidth = 0.6;
    ctx.globalAlpha = 0.5; ctx.stroke(pathEven); ctx.stroke(pathOdd); ctx.globalAlpha = 1;

    // 违例红色描边
    Object.keys(badSet).forEach(function (key) {
      var bi2 = Number(key);
      if (bi2 === sel || bi2 === pairB) return;
      var bs = d.sectors[bi2];
      var ba = g.px(rv[bi2] + bs.lo), bb = g.px(rv[bi2] + bs.hi);
      if (bb < ba) { var t2 = ba; ba = bb; bb = t2; }
      annularPath(ctx, g, bi2, Math.min(ba, bb), Math.max(ba, bb));
      ctx.strokeStyle = WHEEL_COLORS.bad; ctx.lineWidth = 1.3; ctx.stroke();
    });

    // 悬停描边
    if (hover !== null && hover !== sel && hover !== pairB && !badSet[hover]) {
      var hs = d.sectors[hover];
      var ha = g.px(rv[hover] + hs.lo), hb = g.px(rv[hover] + hs.hi);
      annularPath(ctx, g, hover, Math.min(ha, hb), Math.max(ha, hb));
      ctx.strokeStyle = WHEEL_COLORS.hover; ctx.lineWidth = 1.4; ctx.stroke();
    }

    // 同方位相邻圈高亮（紫色）
    if (pairB >= 0) {
      var ps = d.sectors[pairB];
      var pa = g.px(rv[pairB] + ps.lo), pb = g.px(rv[pairB] + ps.hi);
      annularPath(ctx, g, pairB, Math.min(pa, pb), Math.max(pa, pb));
      ctx.fillStyle = WHEEL_COLORS.neighborFill; ctx.fill();
      ctx.strokeStyle = WHEEL_COLORS.neighbor; ctx.lineWidth = 2; ctx.stroke();
    }

    // 间隙测量线（选中位有上圈时）
    if (sel >= g.K && reps && reps.clearance[sel] !== null) {
      drawGapMeasure(ctx, g, sel, pairB === sel - g.K ? pairB : sel - g.K, reps);
    }

    // 选中扇位（琥珀，带光晕与底色）
    var ss = d.sectors[sel];
    var sa = g.px(rv[sel] + ss.lo), sb = g.px(rv[sel] + ss.hi);
    annularPath(ctx, g, sel, Math.min(sa, sb), Math.max(sa, sb));
    ctx.fillStyle = WHEEL_COLORS.selectFill; ctx.fill();
    ctx.save();
    ctx.shadowColor = "rgba(242,166,0,0.55)"; ctx.shadowBlur = 12;
    ctx.strokeStyle = WHEEL_COLORS.select; ctx.lineWidth = 2.4; ctx.stroke();
    ctx.restore();

    // 半径环文字标注（右上固定角度）
    drawRingLabel(ctx, g, d.inner, "内限 " + d.inner, -Math.PI / 2 + 0.92, Math.min(Rinner, Rbase), false);
    if (outerRingVisible) {
      drawRingLabel(ctx, g, d.outer, "外限 " + d.outer, -Math.PI / 2 + 0.92, Math.min(Router, Rbase), true);
    }
  }

  function drawRingLabel(ctx, g, value, text, ang, r, outer) {
    var x = g.cx + Math.cos(ang) * r;
    var y = g.cy + Math.sin(ang) * r;
    ctx.font = "600 10.5px ui-monospace, Menlo, Consolas, monospace";
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
    var lx = x + 7, ly = y + (outer ? -2 : 2);
    var w = ctx.measureText(text).width;
    lx = clamp(lx, 4, g.W - w - 6);
    ctx.fillStyle = WHEEL_COLORS.pillBg;
    roundRect(ctx, lx - 4, ly - 8, w + 8, 16, 5); ctx.fill();
    ctx.fillStyle = WHEEL_COLORS.label;
    ctx.fillText(text, lx, ly + 0.5);
  }

  function drawGapMeasure(ctx, g, innerIdx, outerIdx, reps) {
    var j = innerIdx % g.K;
    var ang = g.angleCenter(j);
    var c = reps.clearance[innerIdx];
    var good = c >= state.gap;
    var color = good ? WHEEL_COLORS.ok : WHEEL_COLORS.bad;
    var r1 = g.px(state.rView[outerIdx] + state.data.sectors[outerIdx].lo); // 外圈沟槽内边
    var r2 = g.px(state.rView[innerIdx] + state.data.sectors[innerIdx].hi);  // 内圈沟槽外边
    if (r2 > r1) { var t = r1; r1 = r2; r2 = t; } // 视觉上 r1(外)>=r2(内)
    var x1 = g.cx + Math.cos(ang) * r1, y1 = g.cy + Math.sin(ang) * r1;
    var x2 = g.cx + Math.cos(ang) * r2, y2 = g.cy + Math.sin(ang) * r2;
    var mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    var tx = -Math.sin(ang), ty = Math.cos(ang); // 切线方向（刻度方向）
    ctx.save();
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.lineCap = "round";
    // 径向尺寸线
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    // 两端刻度
    var tick = 5;
    [[x1, y1], [x2, y2]].forEach(function (pt) {
      ctx.beginPath();
      ctx.moveTo(pt[0] + tx * tick, pt[1] + ty * tick);
      ctx.lineTo(pt[0] - tx * tick, pt[1] - ty * tick);
      ctx.stroke();
    });
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(x1, y1, 2.6, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(x2, y2, 2.6, 0, Math.PI * 2); ctx.fill();

    // 数值 pill：沿切线侧置，连接线指向尺寸线中点
    var label = "间隙 " + c + " / ≥" + state.gap;
    ctx.font = "800 11.5px ui-monospace, Menlo, Consolas, monospace";
    var w = ctx.measureText(label).width;
    var pw = w + 14, ph = 19;
    var off = ph / 2 + 12;
    var cxp = mx + tx * off, cyp = my + ty * off;
    var pxx = clamp(cxp - pw / 2, 4, g.W - pw - 4);
    var pyy = clamp(cyp - ph / 2, 4, g.H - ph - 4);
    var pcx = pxx + pw / 2, pcy = pyy + ph / 2;
    ctx.strokeStyle = color; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(mx, my); ctx.lineTo(pcx, pcy); ctx.stroke();
    ctx.fillStyle = WHEEL_COLORS.pillBg;
    roundRect(ctx, pxx, pyy, pw, ph, 7); ctx.fill();
    ctx.strokeStyle = color; ctx.lineWidth = 1;
    roundRect(ctx, pxx, pyy, pw, ph, 7); ctx.stroke();
    ctx.fillStyle = good ? WHEEL_COLORS.okText : WHEEL_COLORS.badText;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(label, pcx, pcy + 0.5);
    ctx.restore();
  }

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /* ---------------- 轮盘指针交互 ---------------- */
  function pointerPos(canvas, e) {
    var rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function pickWheel(x, y) {
    if (!state.data || !state.rView || !WG) return null;
    var g = WG, d = state.data, N = d.sectors.length;
    var dx = x - g.cx, dy = y - g.cy;
    var rp = Math.hypot(dx, dy);
    var phi = Math.atan2(dy, dx);
    var theta = phi + Math.PI / 2;
    theta = ((theta % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    var j = Math.floor(theta / g.step);
    j = clamp(j, 0, g.K - 1);
    var best = null, bestScore = Infinity;
    for (var t = 0; t * g.K + j < N; t++) {
      var i = t * g.K + j;
      var s = d.sectors[i];
      var ra = g.px(state.rView[i] + s.lo), rb = g.px(state.rView[i] + s.hi);
      var rA = Math.min(ra, rb), rB = Math.max(ra, rb);
      var radialGap = rp < rA ? rA - rp : (rp > rB ? rp - rB : 0);
      var theta0 = j * g.step, theta1 = (j + 1) * g.step;
      var angGap = theta < theta0 ? theta0 - theta : (theta > theta1 ? theta - theta1 : 0);
      var midR = (rA + rB) / 2;
      var angGapPx = angGap * Math.max(rp, midR, 12);
      var score = radialGap + angGapPx;
      if (score < bestScore) { bestScore = score; best = i; }
    }
    return bestScore <= 11 ? best : null;
  }

  els.wheelCanvas.addEventListener("pointermove", function (e) {
    if (!state.data) return;
    var p = pointerPos(els.wheelCanvas, e);
    var hit = pickWheel(p.x, p.y);
    state.wheelHover = hit;
    els.wheelCanvas.style.cursor = hit !== null ? "pointer" : "crosshair";
    if (hit !== null) {
      var d = state.data, K = d.sectorsPerTurn, s = d.sectors[hit];
      var t = Math.floor(hit / K), j = hit % K;
      var r = state.rView[hit];
      var inE = state.reports ? state.reports.inEdge[hit] : r + s.lo;
      var outE = state.reports ? state.reports.outEdge[hit] : r + s.hi;
      els.wheelTooltip.hidden = false;
      els.wheelTooltip.innerHTML = "<b>#" + hit + "</b> 第" + (t + 1) + "圈·第" + (j + 1) +
        "位<br>中心 r=" + r + "　内边 " + inE + "　外边 " + outE;
      var frameRect = els.wheelFrame.getBoundingClientRect();
      var tw = els.wheelTooltip.offsetWidth, th = els.wheelTooltip.offsetHeight;
      var tx = p.x + 14, ty = p.y + 14;
      if (tx + tw > frameRect.width - 6) tx = p.x - tw - 12;
      if (ty + th > frameRect.height - 6) ty = p.y - th - 12;
      els.wheelTooltip.style.left = Math.max(4, tx) + "px";
      els.wheelTooltip.style.top = Math.max(4, ty) + "px";
    } else {
      els.wheelTooltip.hidden = true;
    }
    rafDraw();
  });
  els.wheelCanvas.addEventListener("pointerleave", function () {
    state.wheelHover = null;
    els.wheelTooltip.hidden = true;
    rafDraw();
  });
  els.wheelCanvas.addEventListener("click", function (e) {
    var p = pointerPos(els.wheelCanvas, e);
    var hit = pickWheel(p.x, p.y);
    if (hit !== null) selectIndex(hit);
  });
  els.wheelCanvas.addEventListener("keydown", function (e) {
    if (!state.data) return;
    var n = state.selected;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); selectIndex(n + 1, true); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); selectIndex(n - 1, true); }
    else if (e.key === "Home") { e.preventDefault(); selectIndex(0, true); }
    else if (e.key === "End") { e.preventDefault(); selectIndex(state.data.sectors.length - 1, true); }
  });

  /* ============================================================
     半径剖面 Canvas
     ============================================================ */
  function profileLayout(W, H) {
    var padL = 48, padR = 14, padT = 14, padB = 26;
    return { W: W, H: H, padL: padL, padR: padR, padT: padT, padB: padB,
      iw: W - padL - padR, ih: H - padT - padB };
  }

  function drawProfile() {
    var canvas = els.profileCanvas;
    var fit = fitCanvas(canvas);
    var ctx = fit.ctx, W = fit.W, H = fit.H;
    ctx.clearRect(0, 0, W, H);
    if (!state.data || !state.rView) { PG = null; return; }
    var g = profileLayout(W, H); PG = g;
    var d = state.data, N = d.sectors.length, rv = state.rView;
    var yLo = Math.min.apply(null, rv), yHi = Math.max.apply(null, rv);
    if (state.locks) for (var li = 0; li < N; li++) { if (state.locks[li] !== null) { yLo = Math.min(yLo, state.locks[li]); yHi = Math.max(yHi, state.locks[li]); } }
    if (yHi - yLo < 2) { yLo -= 1; yHi += 1; }
    var yPad = (yHi - yLo) * 0.12; yLo -= yPad; yHi += yPad;
    function x(i) { return g.padL + (N === 1 ? g.iw / 2 : i / (N - 1) * g.iw); }
    function y(v) { return g.padT + (1 - (v - yLo) / (yHi - yLo)) * g.ih; }

    var ink2 = cssVar("--ink-3") || "#8a8f98";
    var line = cssVar("--line") || "rgba(255,255,255,0.1)";
    var groove = cssVar("--groove") || "#338ced";
    var select = cssVar("--select") || "#f2a600";

    // 网格与 y 刻度
    ctx.font = "10.5px ui-monospace, Menlo, Consolas, monospace";
    ctx.textAlign = "right"; ctx.textBaseline = "middle";
    var ticks = 4;
    for (var tk = 0; tk <= ticks; tk++) {
      var tv = yLo + (yHi - yLo) * tk / ticks;
      var ty = y(tv);
      ctx.beginPath(); ctx.moveTo(g.padL, ty); ctx.lineTo(W - g.padR, ty);
      ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = ink2;
      ctx.fillText(String(Math.round(tv)), g.padL - 7, ty);
    }
    // x 刻度
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    [0, Math.floor((N - 1) / 2), N - 1].forEach(function (xi) {
      ctx.fillStyle = ink2;
      ctx.fillText("#" + xi, x(xi), H - g.padB + 8);
    });
    // 圈分界（圈数不多时）
    var turns = Math.ceil(N / d.sectorsPerTurn);
    if (turns <= 40) {
      ctx.strokeStyle = line; ctx.setLineDash([3, 4]);
      for (var b = d.sectorsPerTurn; b < N; b += d.sectorsPerTurn) {
        ctx.beginPath(); ctx.moveTo(x(b), g.padT); ctx.lineTo(x(b), H - g.padB); ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    // 面积 + 步线（后阶梯）
    var stepPath = new Path2D();
    stepPath.moveTo(x(0), y(rv[0]));
    for (var i = 1; i < N; i++) {
      stepPath.lineTo(x(i), y(rv[i - 1]));
      stepPath.lineTo(x(i), y(rv[i]));
    }
    var areaPath = new Path2D(stepPath);
    areaPath.lineTo(x(N - 1), H - g.padB);
    areaPath.lineTo(x(0), H - g.padB);
    areaPath.closePath();
    var grad = ctx.createLinearGradient(0, g.padT, 0, H - g.padB);
    grad.addColorStop(0, groove + "33");
    grad.addColorStop(1, groove + "05");
    ctx.fillStyle = grad; ctx.fill(areaPath);
    ctx.strokeStyle = groove; ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.stroke(stepPath);

    // 锁定菱形
    if (state.locks) {
      for (var k2 = 0; k2 < N; k2++) {
        var lv = state.locks[k2];
        if (lv === null) continue;
        var lx = x(k2), ly = y(lv), dr = 4.2;
        ctx.beginPath();
        ctx.moveTo(lx, ly - dr); ctx.lineTo(lx + dr, ly); ctx.lineTo(lx, ly + dr); ctx.lineTo(lx - dr, ly);
        ctx.closePath();
        ctx.fillStyle = select; ctx.fill();
        ctx.strokeStyle = cssVar("--bg-input") || "#101014"; ctx.lineWidth = 1.2; ctx.stroke();
      }
    }

    // 悬停十字
    if (state.profHover !== null && state.profHover !== state.selected) {
      var hx = x(state.profHover), hy = y(rv[state.profHover]);
      ctx.beginPath(); ctx.moveTo(hx, g.padT); ctx.lineTo(hx, H - g.padB);
      ctx.strokeStyle = "rgba(128,128,140,0.5)"; ctx.lineWidth = 1; ctx.stroke();
      ctx.beginPath(); ctx.arc(hx, hy, 4, 0, Math.PI * 2);
      ctx.fillStyle = groove; ctx.fill();
    }

    // 选中标记
    var sx = x(state.selected), sy = y(rv[state.selected]);
    ctx.beginPath(); ctx.moveTo(sx, g.padT); ctx.lineTo(sx, H - g.padB);
    ctx.strokeStyle = select; ctx.globalAlpha = 0.55; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.beginPath(); ctx.arc(sx, sy, 5, 0, Math.PI * 2);
    ctx.fillStyle = select; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = cssVar("--bg-card") || "#15151a"; ctx.stroke();

    // 选中数值标签
    var label = "#" + state.selected + "  r=" + rv[state.selected];
    ctx.font = "800 11.5px ui-monospace, Menlo, Consolas, monospace";
    var lw = ctx.measureText(label).width;
    var lxx = clamp(sx + 9, g.padL, W - g.padR - lw - 12);
    var lyy = clamp(sy - 26, g.padT + 2, H - g.padB - 18);
    ctx.fillStyle = cssVar("--tooltip-bg") || "rgba(16,16,20,0.94)";
    roundRect(ctx, lxx, lyy, lw + 12, 18, 6); ctx.fill();
    ctx.strokeStyle = select; ctx.lineWidth = 1; roundRect(ctx, lxx, lyy, lw + 12, 18, 6); ctx.stroke();
    ctx.fillStyle = cssVar("--tooltip-ink") || "#efefef";
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillText(label, lxx + 6, lyy + 9.5);
  }

  function pickProfile(x) {
    if (!PG || !state.data) return null;
    var g = PG, N = state.data.sectors.length;
    var ratio = (x - g.padL) / g.iw;
    var i = Math.round(ratio * (N - 1));
    return clamp(i, 0, N - 1);
  }
  els.profileCanvas.addEventListener("pointermove", function (e) {
    var p = pointerPos(els.profileCanvas, e);
    state.profHover = pickProfile(p.x);
    rafDraw();
  });
  els.profileCanvas.addEventListener("pointerleave", function () { state.profHover = null; rafDraw(); });
  els.profileCanvas.addEventListener("click", function (e) {
    var p = pointerPos(els.profileCanvas, e);
    var i = pickProfile(p.x);
    if (i !== null) selectIndex(i);
  });

  /* ---------------- 尺寸观察 ---------------- */
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(function () { rafDraw(); });
    ro.observe(els.wheelFrame);
    ro.observe(els.profileCanvas.parentElement);
  }
  window.addEventListener("resize", rafDraw);

  /* ---------------- 启动：优先 fetch 仓库示例，失败用内嵌副本 ---------------- */
  function bootstrap() {
    rafDraw();
    // 仅在 http(s) 服务下 fetch 仓库中的样例文件；file:// 直接用内嵌副本，避免浏览器报错
    if (location.protocol !== "http:" && location.protocol !== "https:") {
      if (window.GROOVE_SAMPLE_DATA) loadData(window.GROOVE_SAMPLE_DATA, "内置示例（samples/groove-clearance.json 副本）");
      else {
        els.statusBadge.dataset.state = "idle";
        els.statusText.textContent = "请导入 JSON 数据";
      }
      return;
    }
    fetch("samples/groove-clearance.json", { cache: "no-store" })
      .then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
      })
      .then(function (raw) { loadData(raw, "samples/groove-clearance.json"); })
      .catch(function () {
        if (window.GROOVE_SAMPLE_DATA) {
          loadData(window.GROOVE_SAMPLE_DATA, "内置示例（samples/groove-clearance.json 副本）");
        } else {
          els.statusBadge.dataset.state = "idle";
          els.statusText.textContent = "请导入 JSON 数据";
        }
      });
  }
  bootstrap();

  // 只读调试/自动化钩子（不影响页面逻辑）
  window.__GCP_DEBUG__ = {
    get state() { return state; },
    get wheelGeom() { return WG; },
    selectIndex: selectIndex
  };
})();
