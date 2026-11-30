"use strict";
/* 六键指法锻造台 —— 界面逻辑（无第三方依赖，file:// 下可直接运行） */

const F = window.Fingering;
const PAGE_SIZE = 50;
const CELL = 28;            // 时间线每拍像素
const FINGER_COLORS = ["var(--f0)", "var(--f1)", "var(--f2)", "var(--f3)"];
const SAMPLE = {
  rules: "键0到5，指0到3；0、1为一手，2、3为一手。一手两指同时占键时编号小的指必须在较小的键上。不占键的指不参与排序。tail为null表示点音，其余必须严格晚于at。allowed省略表示全部指键对允许；给出时每对为[指号,键号]。锁须选自允许对，按输入数组顺序比较结果。",
  initialKeys: [0, 1, 4, 5],
  notes: [
    { id: "a", at: 0, tail: 4, allowed: [[0, 0], [1, 1]] },
    { id: "b", at: 1, tail: null, allowed: [[0, 0], [1, 2], [2, 4]] },
    { id: "c", at: 4, tail: null, allowed: [[0, 0], [1, 1]] },
    { id: "d", at: 4, tail: 7, allowed: [[2, 3], [3, 5]] }
  ]
};

const el = (id) => document.getElementById(id);
const state = {
  chart: null,          // 规范化后的谱面
  locks: {},            // id -> [f,k]
  view: null,           // {source, assignments, byOrd, verify, metrics, capM, stats}
  page: 0,
  beatIndex: 0
};

function toast(msg, type) {
  const t = el("toast");
  t.textContent = msg;
  t.className = "toast" + (type ? " " + type : "");
  t.hidden = false;
  clearTimeout(toast._h);
  toast._h = setTimeout(() => { t.hidden = true; }, 3200);
}
function fingerDot(f) {
  return `<i class="dot-f" style="background:${FINGER_COLORS[f]}"></i>`;
}
function fkText(f, k) {
  return `<span class="fk-tag">${fingerDot(f)}指${f}·键${k}</span>`;
}

/* ---------------- 导入 / 识别 ---------------- */

function parseJsonText(text) {
  return JSON.parse(text);
}

// 识别三种输入：纯谱面、带 locks 的谱面、含 assignments 的导出包
function loadObject(obj) {
  if (!obj || typeof obj !== "object") throw new Error("JSON 顶层必须是对象");
  let chart, locks = {}, assignments = null;
  if (obj.chart && obj.chart.notes) {
    chart = obj.chart;
    locks = obj.locks && typeof obj.locks === "object" ? obj.locks : {};
    assignments = Array.isArray(obj.assignments) ? obj.assignments : null;
  } else if (Array.isArray(obj.notes)) {
    chart = obj;
    locks = obj.locks && typeof obj.locks === "object" ? obj.locks : {};
    assignments = Array.isArray(obj.assignments) ? obj.assignments : null;
  } else {
    throw new Error("找不到 notes 数组（可导入谱面，或含 chart/assignments 的导出包）");
  }
  // 先做结构校验，不合法直接报错不进状态
  const v = F.validateChart(chart, locks);
  if (!v.ok) throw new Error("校验失败：\n" + v.errors.join("\n"));

  state.chart = chart;
  state.locks = { ...v.lockMap };
  state.page = 0;
  state.beatIndex = 0;
  state.view = null;
  el("solveBtn").disabled = false;
  el("exportBtn").disabled = true;
  renderMeta();
  renderLegend();
  renderLockTable();
  clearTimeline();
  el("beatCard").hidden = true;
  setStatusImported(chart, locks, assignments !== null);

  if (assignments) {
    // 独立复核导入的配法（不经过求解器）
    const check = F.checkImported(chart, state.locks, assignments);
    if (check.ok) {
      state.view = {
        source: "import",
        assignments: assignments.map(a => ({ id: a.id, finger: a.finger, key: a.key })),
        byOrd: check.byOrd,
        verify: { ok: true, errors: [], metrics: check.metrics, timeline: check.timeline },
        metrics: check.metrics
      };
      paintView();
      toast("导入配法复核通过", "ok");
    } else {
      // 配法有问题：仍展示谱面与锁，把复核错误列出，不把它当作有效配法
      renderImportErrors(check);
      toast("导入的配法未通过复核", "bad");
    }
  } else {
    toast("谱面已导入，可锁定指键对后求解");
  }
}

function setStatusImported(chart, locks, hadAssignments) {
  const lockCount = Object.keys(locks).length;
  el("statusBody").innerHTML = `
    <div class="kv">
      <dt>音符数</dt><dd>${chart.notes.length}</dd>
      <dt>起音拍数</dt><dd>${new Set(chart.notes.map(n => n.at)).size}</dd>
      <dt>锁数量</dt><dd>${lockCount}</dd>
      <dt>配法</dt><dd>${hadAssignments ? "随文件附带（见复核）" : "无"}</dd>
    </div>`;
}

function renderImportErrors(check) {
  const errs = (check.errors || []).map(e => `<li>${escapeHtml(e)}</li>`).join("");
  el("statusBody").innerHTML =
    `<span class="badge badge-bad">配法复核失败</span>
     <ul class="small" style="padding-left:18px;margin:8px 0 0">${errs}</ul>
     <p class="small muted">已载入谱面与锁，修正后可重新求解或重新导入。</p>`;
  el("timelineWrap").innerHTML =
    `<div class="empty-hint">配法未通过复核，未绘制时间线。</div>`;
}

/* ---------------- 求解 ---------------- */

function runSolve() {
  if (!state.chart) return;
  const timeLimitMs = Math.max(1, parseInt(el("timeLimit").value, 10) || 10000);
  const nodeLimit = Math.max(1, parseInt(el("nodeLimit").value, 10) || 5e8);
  const r = F.solveChart(state.chart, state.locks, { timeLimitMs, nodeLimit });

  if (r.status === "invalid") {
    el("statusBody").innerHTML =
      `<span class="badge badge-bad">输入非法</span><ul class="small">` +
      r.errors.map(e => `<li>${escapeHtml(e)}</li>`).join("") + `</ul>`;
    toast("输入校验失败", "bad");
    return;
  }
  if (r.status === "infeasible") {
    state.view = null;
    el("exportBtn").disabled = true;
    el("beatCard").hidden = true;
    clearTimeline();
    el("statusBody").innerHTML = `
      <span class="badge badge-bad">无解</span>
      <p style="margin:8px 0 4px"><b>最早接不下去的起音拍：${r.beat}</b></p>
      <p class="small muted">该拍音符：${r.noteIds.map(escapeHtml).join("、")}</p>
      <p class="small muted">已严格穷尽到该拍的全部状态；这不是搜索超时。可解锁相关指键对后重试。</p>
      <div class="kv small"><dt>枚举节点</dt><dd>${r.nodes.toLocaleString()}</dd><dt>耗时</dt><dd>${r.ms} ms</dd></div>`;
    toast("无解：最早卡在拍 " + r.beat, "bad");
    return;
  }
  if (r.status === "timeout") {
    el("statusBody").innerHTML = `
      <span class="badge badge-warn">搜索超时</span>
      <p style="margin:8px 0 4px"><b>中断于起音拍：${r.beat}</b>（已完成上一拍 ${r.lastProcessedBeat ?? "—"}）</p>
      <p class="small muted">预算内未搜完，<b>不能据此判定无解</b>。请加大时间/节点预算后重试。</p>
      <div class="kv small"><dt>已枚举节点</dt><dd>${r.nodes.toLocaleString()}</dd><dt>耗时</dt><dd>${r.ms} ms</dd></div>`;
    toast("搜索超时（不等于无解）", "bad");
    return;
  }

  // solved
  state.view = {
    source: "solver",
    assignments: r.assignments,
    byOrd: r.byOrd,
    verify: r.verify,
    metrics: r.metrics,
    capM: r.capM,
    stats: { nodes: r.nodes, ms: r.ms, statesPeak: r.statesPeak, layers: r.layers }
  };
  paintView();
  toast("求解完成：最大移动 " + r.metrics.maxMove + "，总移动 " + r.metrics.totalMove, "ok");
}

function paintView() {
  const v = state.view;
  el("exportBtn").disabled = false;
  renderStatusSolved();
  renderTimeline();
  renderBeatBrowser();
  renderLockTable();
}

function renderStatusSolved() {
  const v = state.view;
  const srcBadge = v.source === "import"
    ? `<span class="badge badge-warn">来自导入复核</span>`
    : `<span class="badge badge-ok">求解器最优解</span>`;
  const stats = v.stats ? `
    <div class="kv small" style="margin-top:8px">
      <dt>最小移动上限 M*</dt><dd>${v.capM}</dd>
      <dt>DP 层数</dt><dd>${v.stats.layers}</dd>
      <dt>峰值状态</dt><dd>${v.stats.statesPeak.toLocaleString()}</dd>
      <dt>枚举节点</dt><dd>${v.stats.nodes.toLocaleString()}</dd>
      <dt>耗时</dt><dd>${v.stats.ms} ms</dd>
    </div>` : `
    <p class="small muted" style="margin-top:8px">该指标来自独立复核，未经过求解器搜索。</p>`;
  el("statusBody").innerHTML = `
    ${srcBadge}
    <div class="metric-grid">
      <div class="metric"><b>${v.metrics.maxMove}</b><span>最大单次移动</span></div>
      <div class="metric"><b>${v.metrics.totalMove}</b><span>移动总和</span></div>
    </div>
    <p class="small muted" style="margin:4px 0">优化顺序：先最小化最大单次移动，再最小化总移动，最后按输入顺序取（指,键）字典序最小。</p>
    ${stats}
    <p class="small" style="margin-bottom:0">复核：${
      v.verify.ok ? '<span class="badge badge-ok">通过</span>'
                  : '<span class="badge badge-bad">失败</span>'}</p>`;
}

/* ---------------- 锁定表 ---------------- */

function allPairs() {
  const out = [];
  for (let f = 0; f < F.NF; f++) for (let k = 0; k < F.NK; k++) out.push([f, k]);
  return out;
}
function allowedPairs(note) {
  if (!note.allowed) return allPairs();
  return note.allowed.map(p => [p[0], p[1]]);
}

function renderMeta() {
  const c = state.chart;
  el("chartMeta").textContent =
    c ? `音符 ${c.notes.length} 个 · 锁 ${Object.keys(state.locks).length} 个 · 初始键 [${c.initialKeys.join(",")}]`
      : "尚未导入谱面";
}

function renderLegend() {
  el("fingerLegend").innerHTML = [0, 1, 2, 3]
    .map(f => `<span><i style="background:${FINGER_COLORS[f]}"></i>指 ${f}${f < 2 ? "（手 A）" : "（手 B）"}</span>`)
    .join("");
}

function renderLockTable() {
  const tbody = el("lockTable").querySelector("tbody");
  if (!state.chart) { tbody.innerHTML = ""; el("pageInfo").textContent = ""; return; }
  const notes = state.chart.notes;
  const pages = Math.max(1, Math.ceil(notes.length / PAGE_SIZE));
  state.page = Math.min(state.page, pages - 1);
  const start = state.page * PAGE_SIZE;
  const slice = notes.slice(start, start + PAGE_SIZE);
  const assignMap = state.view
    ? Object.fromEntries(state.view.assignments.map(a => [a.id, a])) : {};

  tbody.innerHTML = slice.map(note => {
    const pairs = allowedPairs(note);
    const lock = state.locks[note.id];
    const asg = assignMap[note.id];
    const chips = pairs.map(([f, k]) => {
      const isLocked = lock && lock[0] === f && lock[1] === k;
      const isAsg = asg && asg.finger === f && asg.key === k;
      const cls = "pair-chip" + (isLocked ? " locked" : "") + (isAsg ? " assigned" : "");
      return `<button type="button" class="${cls}" data-id="${escapeAttr(note.id)}"
                data-f="${f}" data-k="${k}" title="${isLocked ? "点击解锁" : "点击锁定"}">
                ${fingerDot(f)}${f},${k}${isLocked ? " 🔒" : ""}</button>`;
    }).join("");
    const tailTxt = note.tail === null || note.tail === undefined ? "点音" : note.tail;
    const asgTxt = asg
      ? `<span class="assign-tag">${fingerDot(asg.finger)}指${asg.finger} → 键${asg.key}</span>`
      : '<span class="muted small">—</span>';
    return `<tr>
      <td><b>${escapeHtml(note.id)}</b></td>
      <td>${note.at}</td>
      <td>${tailTxt}</td>
      <td>${chips}</td>
      <td>${asgTxt}</td>
    </tr>`;
  }).join("");
  el("pageInfo").textContent = `${start + 1}–${Math.min(start + PAGE_SIZE, notes.length)} / ${notes.length}`;
  renderMeta();
}

el("lockTable").addEventListener("click", (e) => {
  const btn = e.target.closest(".pair-chip");
  if (!btn || !state.chart) return;
  const id = btn.dataset.id, f = +btn.dataset.f, k = +btn.dataset.k;
  const cur = state.locks[id];
  if (cur && cur[0] === f && cur[1] === k) delete state.locks[id];
  else state.locks[id] = [f, k];
  renderLockTable();
  runSolve(); // 锁变化后自动重算
});

el("prevPage").addEventListener("click", () => { state.page = Math.max(0, state.page - 1); renderLockTable(); });
el("nextPage").addEventListener("click", () => {
  const pages = Math.ceil(state.chart.notes.length / PAGE_SIZE);
  state.page = Math.min(pages - 1, state.page + 1); renderLockTable();
});

/* ---------------- 时间线 ---------------- */

function clearTimeline() {
  el("timelineWrap").innerHTML =
    `<div class="empty-hint">导入并求解后，这里显示 6 条键轨与长音条。</div>`;
}

function renderTimeline() {
  const v = state.view;
  if (!v) { clearTimeline(); return; }
  const notes = state.chart.notes;
  const byId = Object.fromEntries(v.assignments.map(a => [a.id, a]));
  const maxBeat = notes.reduce((m, n) => Math.max(m, n.at, n.tail ?? n.at), 0);
  const width = (maxBeat + 2) * CELL;

  // 移动分查表（来自复核时间线）
  const moveOf = {};
  for (const t of v.verify.timeline)
    for (const p of t.presses) moveOf[p.id] = p.move;

  const rows = [];
  for (let k = 0; k < F.NK; k++) {
    const bars = notes.filter(n => byId[n.id] && byId[n.id].key === k).map(n => {
      const a = byId[n.id];
      const color = FINGER_COLORS[a.finger];
      const mv = moveOf[n.id] ?? 0;
      if (n.tail === null || n.tail === undefined) {
        const left = n.at * CELL + CELL / 2 - 9;
        return `<button type="button" class="tl-note dot" data-id="${escapeAttr(n.id)}"
          style="left:${left}px;background:${color}" title="${escapeAttr(n.id)} 点音 指${a.finger} 键${k} 移动${mv}">
          ${escapeHtml(n.id)}</button>`;
      }
      const left = n.at * CELL + 2;
      const w = Math.max(18, (n.tail - n.at) * CELL - 4);
      return `<button type="button" class="tl-note" data-id="${escapeAttr(n.id)}"
        style="left:${left}px;width:${w}px;background:${color}"
        title="${escapeAttr(n.id)} 长音 拍${n.at}→${n.tail} 指${a.finger} 键${k} 移动${mv}">
        ${escapeHtml(n.id)}<span class="mv">${mv}</span></button>`;
    }).join("");
    rows.push(`<div class="tl-row">
      <div class="tl-key">键${k}</div>
      <div class="tl-track">
        <div class="tl-grid">${Array.from({ length: maxBeat + 2 }, () => "<i></i>").join("")}</div>
        ${bars}
      </div>
    </div>`);
  }
  // 拍轴刻度（密度随长度自适应）
  const step = maxBeat > 60 ? Math.ceil(maxBeat / 40) : (maxBeat > 20 ? 5 : 1);
  const ticks = [];
  for (let b = 0; b <= maxBeat; b += step) {
    ticks.push(`<span class="tl-tick" style="left:${b * CELL + CELL / 2}px">${b}</span>`);
  }
  el("timelineWrap").innerHTML = `<div class="timeline" style="width:${width}px">
    ${rows.join("")}
    <div class="tl-axis"><div></div><div class="tl-track">${ticks.join("")}</div></div>
  </div>`;

  // 点击键轨上的音符：锁定/解锁它当前的指键对
  el("timelineWrap").querySelectorAll(".tl-note").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.id;
      const a = byId[id]; if (!a) return;
      const cur = state.locks[id];
      if (cur && cur[0] === a.finger && cur[1] === a.key) delete state.locks[id];
      else state.locks[id] = [a.finger, a.key];
      renderLockTable();
      runSolve();
    });
  });
}

/* ---------------- 逐拍浏览 ---------------- */

function renderBeatBrowser() {
  const v = state.view;
  if (!v) { el("beatCard").hidden = true; return; }
  el("beatCard").hidden = false;
  const tl = v.verify.timeline;
  state.beatIndex = Math.min(state.beatIndex, tl.length - 1);
  const sel = el("beatSelect");
  sel.innerHTML = tl.map((t, i) =>
    `<option value="${i}"${i === state.beatIndex ? " selected" : ""}>拍 ${t.beat}</option>`).join("");
  renderBeatDetail();
}

function renderBeatDetail() {
  const t = state.view.verify.timeline[state.beatIndex];
  const rel = t.releases.map(r =>
    `<span class="tag rel">释放 ${escapeHtml(r.id)} ${fkText(r.finger, r.key)}</span>`).join("")
    || '<span class="muted small">无释放</span>';
  const press = t.presses.map(p =>
    `<span class="tag">按下 ${escapeHtml(p.id)} ${fkText(p.finger, p.key)} <b>移动 ${p.move}</b></span>`).join("")
    || '<span class="muted small">无按下</span>';
  const held = t.held.map(h =>
    `<span class="tag">${fkText(h.finger, h.key)} 至拍${h.tail}</span>`).join("")
    || '<span class="muted small">无活跃长音</span>';
  el("beatDetail").innerHTML = `
    <div class="beat-block"><h3>① 先释放（尾拍 = ${t.beat}）</h3><div class="beat-line">${rel}</div></div>
    <div class="beat-block"><h3>② 再按下（本拍起音）</h3><div class="beat-line">${press}</div></div>
    <div class="beat-block"><h3>按下后活跃长音</h3><div class="beat-line">${held}</div></div>
    <div class="beat-block"><h3>各指末次落键 / 累计移动</h3>
      <div class="beat-line">
        ${t.lastKeys.map((k, f) => `<span class="tag">${fingerDot(f)}指${f}→键${k}</span>`).join("")}
        <span class="tag">本拍累计总移动 <b>${t.totalMove}</b></span>
        <span class="tag">历史最大单次 <b>${t.maxMove}</b></span>
      </div>
    </div>`;
}

el("beatSelect")?.addEventListener("change", (e) => {
  state.beatIndex = +e.target.value; renderBeatDetail();
});
el("prevBeat").addEventListener("click", () => {
  if (!state.view) return;
  state.beatIndex = Math.max(0, state.beatIndex - 1);
  el("beatSelect").value = String(state.beatIndex);
  renderBeatDetail();
});
el("nextBeat").addEventListener("click", () => {
  if (!state.view) return;
  const max = state.view.verify.timeline.length - 1;
  state.beatIndex = Math.min(max, state.beatIndex + 1);
  el("beatSelect").value = String(state.beatIndex);
  renderBeatDetail();
});

/* ---------------- 导出 ---------------- */

function exportBundle() {
  if (!state.chart || !state.view) return;
  const bundle = {
    format: F.FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    chart: state.chart,
    locks: state.locks,
    assignments: state.view.assignments,
    metrics: state.view.metrics
  };
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "fingering-assignment.json";
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  toast("已导出可重新导入的配法包", "ok");
}
el("exportBtn").addEventListener("click", exportBundle);

/* ---------------- 顶部按钮 / 文件 / 弹层 ---------------- */

el("solveBtn").addEventListener("click", runSolve);
el("loadSampleBtn").addEventListener("click", () => {
  try { loadObject(JSON.parse(JSON.stringify(SAMPLE))); }
  catch (err) { toast(err.message, "bad"); }
});
el("fileInput").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try { loadObject(parseJsonText(reader.result)); }
    catch (err) { toast(err.message, "bad"); }
  };
  reader.onerror = () => toast("读取文件失败", "bad");
  reader.readAsText(file);
  e.target.value = "";
});

const modal = el("modalBackdrop");
el("pasteBtn").addEventListener("click", () => {
  el("pasteArea").value = "";
  modal.hidden = false;
  el("pasteArea").focus();
});
el("modalCancel").addEventListener("click", () => { modal.hidden = true; });
modal.addEventListener("click", (e) => { if (e.target === modal) modal.hidden = true; });
el("modalOk").addEventListener("click", () => {
  try {
    loadObject(parseJsonText(el("pasteArea").value));
    modal.hidden = true;
  } catch (err) { toast(err.message, "bad"); }
});

/* ---------------- 工具 ---------------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

// 首次进入自动载入样例，便于直接体验
el("loadSampleBtn").click();
