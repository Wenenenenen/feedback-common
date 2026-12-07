"use strict";
/* 界面逻辑：记录装载、台账、听音台、精确结果与导出。核心数学在 core 中。 */

const SAMPLE = __SAMPLE__;

const el = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString("zh-CN");

const state = {
  name: "内置示例 · abx-balance-cases",
  batches: [],
  errors: [],
  scored: [],
  guesses: [],
  changed: [],
  current: null,
  blind: false,
  play: "X",
  filters: { onlyScored: false, onlyBatch: false, scan: false },
  result: null,
  rows: [],       // DOM refs per batch
  headers: [],
  wave: null,
  playhead: null,
  playing: null,
  tableView: false,
  lastTrack: "A",
};

/* ---------------- 记录 ---------------- */
function effectiveBatches() {
  return state.batches.map((b, bi) => ({
    ...b,
    trials: b.trials.map((t, ti) => ({ ...t, guess: state.guesses[bi]?.[ti] ?? null })),
  }));
}

function loadRecord(raw, name) {
  const v = validateRecords(raw);
  state.name = name;
  state.batches = v.batches;
  state.errors = v.errors;
  state.scored = v.batches.map((b) => b.trials.map(() => true));
  state.guesses = v.batches.map((b) => b.trials.map((t) => t.guess));
  state.changed = v.batches.map((b) => b.trials.map(() => false));
  state.current = null;
  state.play = "X";
  stopPlayback();
  buildLedger();
  state.result = null;
  if (!state.errors.length) {
    recompute();
    const first = findSlot(0);
    if (first) selectSlot(first.b, first.t);
  } else {
    renderRefused();
  }
  updateChrome();
}

function findSlot(bStart) {
  for (let b = Math.max(0, bStart); b < state.batches.length; b++) {
    for (let t = 0; t < state.batches[b].trials.length; t++) return { b, t };
  }
  return null;
}

function nextSlot(dir) {
  if (!state.batches.length) return;
  const flat = [];
  state.batches.forEach((b, bi) => b.trials.forEach((_, ti) => flat.push({ b: bi, t: ti })));
  if (!flat.length) return;
  let idx = -1;
  if (state.current) {
    idx = flat.findIndex((p) => p.b === state.current.b && p.t === state.current.t);
  }
  idx = (idx + dir + flat.length) % flat.length;
  selectSlot(flat[idx].b, flat[idx].t);
}

function selectSlot(b, t) {
  state.current = { b, t };
  highlightCurrent();
  renderConsole();
}

/* ---------------- 台账 ---------------- */
function trialState(bi, ti) {
  const tr = state.batches[bi].trials[ti];
  const scored = state.scored[bi][ti];
  const guess = state.guesses[bi][ti];
  if (!scored) return { kind: "cancel", label: "不计分" };
  if (guess === null) return { kind: "blank", label: "未作答" };
  if (state.blind) return { kind: "blind", label: "已作答" };
  if (state.batches[bi].trials[ti].truth === guess) return { kind: "hit", label: "命中" };
  return { kind: "miss", label: "未中" };
}

function buildLedger() {
  const ledger = el("ledger");
  ledger.innerHTML = "";
  state.rows = [];
  state.headers = [];
  if (!state.batches.length) {
    ledger.innerHTML = '<div class="batch"><div class="more">记录中没有可显示的批次。</div></div>';
    return;
  }
  state.batches.forEach((batch, bi) => {
    const block = document.createElement("section");
    block.className = "batch";
    block.setAttribute("aria-label", "批次 " + batch.id);

    const head = document.createElement("div");
    head.className = "batch-head";
    const flagged = state.errors.some((e) => e.batchId === batch.id);
    head.innerHTML =
      '<span class="id">' + esc(batch.id) + "</span>" +
      '<span class="facts">' +
      "<span>槽位 <b>" + batch.n + "</b></span>" +
      "<span>预设 A <b>" + (batch.aCount === null ? "?" : batch.aCount) + "</b></span>" +
      "<span>fixed <b>" + batch.trials.filter((t) => t.fixed).length + "</b></span>" +
      "</span>" +
      '<span class="spacer"></span>' +
      '<span class="count" data-count></span>' +
      (flagged ? '<span class="flag">真值与预设不符 · 拒绝计算</span>' : "");
    block.appendChild(head);

    const cols = document.createElement("div");
    cols.className = "cols";
    cols.setAttribute("aria-hidden", "true");
    cols.innerHTML = "<span></span><span>#</span><span>真</span><span>作答</span><span>状态</span><span></span>";
    block.appendChild(cols);

    const rows = document.createElement("div");
    rows.className = "rows";
    state.rows[bi] = [];
    batch.trials.forEach((tr, ti) => {
      rows.appendChild(buildRow(bi, ti));
    });
    block.appendChild(rows);
    ledger.appendChild(block);
    state.headers[bi] = head;
  });
  refreshHeaders();
  applyFilters();
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function buildRow(bi, ti) {
  const tr = state.batches[bi].trials[ti];
  const row = document.createElement("div");
  row.className = "row";
  row.dataset.b = bi;
  row.dataset.t = ti;
  row.setAttribute("tabindex", "0");

  const chk = document.createElement("input");
  chk.type = "checkbox";
  chk.checked = state.scored[bi][ti];
  chk.title = "计分（取消后仍占用该批 A 名额）";
  chk.setAttribute("aria-label", "第 " + (ti + 1) + " 试次计分");
  chk.addEventListener("change", () => setScored(bi, ti, chk.checked));
  chk.addEventListener("click", (e) => e.stopPropagation());

  const idx = document.createElement("span");
  idx.className = "idx";
  idx.textContent = String(ti + 1);

  const truth = document.createElement("span");
  truth.className = "truth";

  const ans = document.createElement("div");
  ans.className = "ans";
  ["A", "B"].forEach((v) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.ans = v;
    b.textContent = v;
    b.setAttribute("aria-label", "第 " + (ti + 1) + " 试次答 " + v);
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      setGuess(bi, ti, v);
    });
    ans.appendChild(b);
  });
  const clr = document.createElement("button");
  clr.type = "button";
  clr.className = "clear";
  clr.dataset.ans = "clear";
  clr.textContent = "×";
  clr.title = "清除作答（记为未作答）";
  clr.setAttribute("aria-label", "第 " + (ti + 1) + " 试次清除作答");
  clr.addEventListener("click", (e) => {
    e.stopPropagation();
    setGuess(bi, ti, null);
  });
  ans.appendChild(clr);

  const st = document.createElement("span");
  st.className = "state";
  st.setAttribute("data-state", "");

  const tag = document.createElement("span");
  tag.className = "tag";

  row.append(chk, idx, truth, ans, st, tag);
  row.addEventListener("click", () => selectSlot(bi, ti));
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      selectSlot(bi, ti);
    }
  });

  state.rows[bi][ti] = { row, chk, truth, ans, st, tag };
  refreshRow(bi, ti);
  return row;
}

function refreshRow(bi, ti) {
  const refs = state.rows[bi][ti];
  if (!refs) return;
  const tr = state.batches[bi].trials[ti];
  const guess = state.guesses[bi][ti];
  refs.chk.checked = state.scored[bi][ti];
  refs.truth.textContent = tr.truth === null ? "?" : state.blind ? "·" : tr.truth;
  refs.truth.classList.toggle("masked", state.blind);
  refs.ans.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("on", guess !== null && b.dataset.ans === guess);
  });
  const s = trialState(bi, ti);
  refs.st.textContent = s.label;
  refs.st.className = "state " + (s.kind === "hit" ? "hit" : s.kind === "miss" ? "miss" : s.kind === "cancel" ? "cancel" : "");
  const tags = [];
  if (tr.fixed) tags.push("FIXED");
  if (state.changed[bi][ti]) tags.push("已改");
  refs.tag.textContent = tags.join(" · ");
  refs.tag.classList.toggle("changed", state.changed[bi][ti]);

}

function refreshAllRows() {
  state.batches.forEach((b, bi) => b.trials.forEach((_, ti) => refreshRow(bi, ti)));
  refreshHeaders();
}

function refreshHeaders() {
  state.batches.forEach((b, bi) => {
    const head = state.headers[bi];
    if (!head) return;
    const cnt = head.querySelector("[data-count]");
    if (!cnt) return;
    let scored = 0, answered = 0;
    b.trials.forEach((_, ti) => {
      if (state.scored[bi][ti]) scored++;
      if (state.scored[bi][ti] && state.guesses[bi][ti] !== null) answered++;
    });
    cnt.innerHTML = "计入 <b>" + scored + "</b> · 计入且作答 <b>" + answered + "</b>";
  });
}

function highlightCurrent() {
  state.rows.forEach((arr, bi) => {
    if (!arr) return;
    arr.forEach((refs, ti) => {
      if (!refs) return;
      const on = state.current && state.current.b === bi && state.current.t === ti;
      refs.row.classList.toggle("current", !!on);
      if (on) {
        const c = state.headers[bi]?.closest(".batch");
        const cb = c?.closest(".ledger");
        if (cb) {
          const r = refs.row.getBoundingClientRect();
          const lr = cb.getBoundingClientRect();
          if (r.top < lr.top + 40 || r.bottom > lr.bottom - 10) refs.row.scrollIntoView({ block: "nearest" });
        }
      }
    });
  });
}

let recomputeTimer = null;
function scheduleRecompute() {
  clearTimeout(recomputeTimer);
  recomputeTimer = setTimeout(() => recompute(), 140);
}

function setGuess(bi, ti, val) {
  const orig = state.batches[bi].trials[ti].guess;
  state.guesses[bi][ti] = val;
  state.changed[bi][ti] = val !== orig;
  refreshRow(bi, ti);
  refreshHeaders();
  if (state.current && state.current.b === bi && state.current.t === ti) renderConsole();
  scheduleRecompute();
}

function setScored(bi, ti, on) {
  state.scored[bi][ti] = on;
  refreshRow(bi, ti);
  refreshHeaders();
  applyFilters();
  if (state.current && state.current.b === bi && state.current.t === ti) renderConsole();
  scheduleRecompute();
}

function applyFilters() {
  const { onlyScored, onlyBatch } = state.filters;
  state.rows.forEach((arr, bi) => {
    if (!arr) return;
    arr.forEach((refs, ti) => {
      if (!refs) return;
      const hideScored = onlyScored && !state.scored[bi][ti];
      refs.row.classList.toggle("hidden-row", hideScored);
    });
    const block = state.headers[bi]?.closest(".batch");
    if (block) block.classList.toggle("hidden-row", !!(onlyBatch && state.current && state.current.b !== bi));
  });
  // 当前批过滤时保证当前批可见
  if (onlyBatch && state.current) {
    const block = state.headers[state.current.b]?.closest(".batch");
    if (block) block.classList.remove("hidden-row");
  }
}

/* ---------------- 听音台 ---------------- */
function currentTrial() {
  if (!state.current) return null;
  const { b, t } = state.current;
  const batch = state.batches[b];
  if (!batch) return null;
  return { batch, bi: b, ti: t, trial: batch.trials[t] };
}

function renderConsole() {
  const c = currentTrial();
  el("console-slot").textContent = state.current
    ? "槽位 " + (state.current.t + 1)
    : "槽位 —";
  if (!c) {
    el("console-batch").textContent = "—";
    el("console-index").textContent = "";
    el("console-progress").textContent = "—";
    return;
  }
  el("console-batch").textContent = c.batch.id;
  el("console-index").textContent = "第 " + (c.ti + 1) + " 个试次 · 槽位真值 " + (state.blind ? "隐藏" : c.trial.truth ?? "未知");
  const chance = c.trial.fixed ? "fixed · 分配中固定" : "随机分配";
  el("console-tag").textContent = chance;
  const guess = state.guesses[c.bi][c.ti];
  document.querySelectorAll("#seg-answer button").forEach((b) => {
    b.classList.toggle("on", b.dataset.answer === guess && guess !== null);
  });
  document.querySelectorAll("#seg-score button").forEach((b) => {
    b.classList.toggle("on", b.dataset.score === (state.scored[c.bi][c.ti] ? "on" : "off"));
  });
  document.querySelectorAll("#seg-play button").forEach((b) => {
    b.classList.toggle("on", b.dataset.play === state.play);
  });
  const flatPos = flattenIndex();
  const total = state.batches.reduce((s, b) => s + b.trials.length, 0);
  el("console-progress").textContent = "试次 " + (flatPos + 1) + " / " + total;
  updatePlayButtons();
  drawScope(false);
  updateWaveMeta();
  applyFilters();
}

function updateWaveMeta() {
  const c = currentTrial();
  const meta = el("wave-meta");
  if (!c) { meta.textContent = "—"; return; }
  const files = ["audio-A", "audio-B"].map((id) => {
    try {
      const info = parseWav(el(id).src);
      const khz = info.fmt ? (info.fmt.rate / 1000).toFixed(0) + " kHz" : "";
      const bits = info.fmt ? info.fmt.bits + " bit" : "";
      const dur = info.duration.toFixed(2) + " s";
      return [khz, bits, dur].filter(Boolean).join(" · ") + " · " + info.samples.length + " 帧";
    } catch (_) { return ""; }
  });
  meta.textContent = files[0] === files[1]
    ? "A.wav = B.wav · " + files[0]
    : "A.wav " + files[0] + " ／ B.wav " + files[1];
}

function flattenIndex() {
  if (!state.current) return 0;
  let n = 0;
  for (let b = 0; b < state.current.b; b++) n += state.batches[b].trials.length;
  return n + state.current.t;
}

function updatePlayButtons() {
  const c = currentTrial();
  const xBtn = document.querySelector('#seg-play button[data-play="X"]');
  if (xBtn) {
    xBtn.disabled = !c || c.trial.truth === null;
    xBtn.title = c && c.trial.truth !== null ? "播放当次 X（真值对应的版本）" : "真值缺失，无法确定 X";
  }
}

function playKind(kind) {
  const c = currentTrial();
  if (!c) return;
  let which = kind;
  if (kind === "X") {
    if (c.trial.truth !== "A" && c.trial.truth !== "B") return;
    which = c.trial.truth;
  }
  stopPlayback();
  const audio = which === "A" ? el("audio-A") : el("audio-B");
  try {
    audio.currentTime = 0;
  } catch (_) {}
  state.playing = audio;
  state.lastTrack = which;
  const p = audio.play();
  if (p && p.catch) p.catch(() => {});
  drawScope(true, which);
}

function stopPlayback() {
  ["audio-A", "audio-B"].forEach((id) => {
    const a = el(id);
    a.pause();
    try { a.currentTime = 0; } catch (_) {}
  });
  state.playing = null;
}

document.querySelectorAll("#seg-play button").forEach((b) => {
  b.addEventListener("click", () => {
    state.play = b.dataset.play;
    renderConsole();
    playKind(b.dataset.play);
  });
});
document.querySelectorAll("#seg-answer button").forEach((b) => {
  b.addEventListener("click", () => {
    if (!state.current) return;
    const v = b.dataset.answer === "clear" ? null : b.dataset.answer;
    setGuess(state.current.b, state.current.t, v);
  });
});
document.querySelectorAll("#seg-score button").forEach((b) => {
  b.addEventListener("click", () => {
    if (!state.current) return;
    setScored(state.current.b, state.current.t, b.dataset.score === "on");
  });
});
el("btn-prev").addEventListener("click", () => nextSlot(-1));
el("btn-next").addEventListener("click", () => nextSlot(1));

["audio-A", "audio-B"].forEach((id) => {
  const a = el(id);
  a.addEventListener("ended", () => {
    state.playing = null;
    drawScope(false);
    if (state.filters.scan) nextSlot(1);
  });
  a.addEventListener("timeupdate", () => {
    if (state.playing === a) drawScope(false, id === "audio-A" ? "A" : "B", a.currentTime / (a.duration || 0.6));
  });
});

/* ---------------- 波形（解析内嵌 WAV） ---------------- */
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function parseWav(src) {
  if (!state.wave) state.wave = {};
  const key = src;
  if (state.wave[key]) return state.wave[key];
  const b64 = src.split(",")[1] || "";
  const bytes = base64ToBytes(b64);
  const dv = new DataView(bytes.buffer);
  let pos = 12;
  let fmt = null, dataOffset = 0, dataLen = 0;
  while (pos + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const size = dv.getUint32(pos + 4, true);
    if (id === "fmt ") fmt = {
      channels: dv.getUint16(pos + 10, true),
      rate: dv.getUint32(pos + 12, true),
      bits: dv.getUint16(pos + 22, true),
    };
    if (id === "data") { dataOffset = pos + 8; dataLen = size; }
    pos += 8 + size + (size % 2);
  }
  const samples = new Float32Array(dataLen / 2);
  let maxAbs = 1;
  for (let i = 0; i < samples.length; i++) {
    const v = dv.getInt16(dataOffset + i * 2, true);
    samples[i] = v;
    if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
  }
  const info = { samples, maxAbs, fmt, duration: samples.length / (fmt ? fmt.rate : 8000) };
  state.wave[key] = info;
  return info;
}

function drawScope(active, which, progress) {
  const canvas = el("osc");
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || 260;
  const h = canvas.clientHeight || 66;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const rule = css.getPropertyValue("--rule").trim() || "#ddd";
  const surface = css.getPropertyValue("--surface-2").trim() || "#f3f3f3";
  const accent = css.getPropertyValue("--accent").trim() || "#0b6567";
  const muted = css.getPropertyValue("--muted").trim() || "#777";

  ctx.fillStyle = surface;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = rule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  const track = active && which ? which : state.lastTrack;
  let info = null;
  try {
    info = parseWav(el(track === "A" ? "audio-A" : "audio-B").src);
  } catch (_) {}
  if (!info) return;
  const { samples, maxAbs } = info;
  const mid = h / 2;
  const amp = h * 0.42;
  ctx.strokeStyle = active ? accent : muted;
  ctx.lineWidth = active ? 1.6 : 1.2;
  ctx.beginPath();
  const cols = Math.floor(w);
  for (let x = 0; x < cols; x++) {
    const a = Math.floor((x / cols) * samples.length);
    const b = Math.max(a + 1, Math.floor(((x + 1) / cols) * samples.length));
    let lo = Infinity, hi = -Infinity;
    for (let i = a; i < b && i < samples.length; i++) {
      const v = samples[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (lo === Infinity) continue;
    const y1 = mid - (hi / maxAbs) * amp;
    const y2 = mid - (lo / maxAbs) * amp;
    if (x === 0) ctx.moveTo(x, y1);
    else ctx.lineTo(x, y1);
    ctx.lineTo(x, Math.max(y2, y1 + 0.5));
  }
  ctx.stroke();
  if (active && progress != null) {
    const px = Math.max(0, Math.min(1, progress)) * w;
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.18;
    ctx.fillRect(0, 0, px, h);
    ctx.globalAlpha = 1;
  }
}

/* ---------------- 结果 ---------------- */
function recompute() {
  if (state.errors.length) { renderRefused(); updateChrome(); return; }
  const result = analyze(effectiveBatches(), state.scored);
  if (!result.ok) { state.result = null; renderRefused(result.error); return; }
  state.result = result;
  renderResults(result);
  updateChrome();
}

function renderRefused(message) {
  state.result = null;
  renderErrors();
  const errBlock = el("errors");
  if (!errBlock.hidden && !state.errors.length && message) {
    errBlock.innerHTML = '<div class="error">' + esc(message) + "</div>";
  }
  const stats = ["v-E", "v-obs", "v-NK", "v-denom"];
  stats.forEach((id) => (el(id).textContent = "—"));
  el("v-ge").textContent = "拒绝计算";
  el("v-ge-frac").textContent = "记录与预设不符或有结构错误，未生成任何概率。";
  const dec = el("decision");
  dec.className = "decision flagged";
  dec.textContent = state.errors.length
    ? "拒绝计算：记录真值与预设数量不一致或存在结构错误，见上方逐批说明。"
    : "拒绝计算：" + (message || "记录无法解析。");
  el("denom-note").textContent = "";
  el("chart").innerHTML = '<div class="chart-empty">未计算：先修正记录中的问题。</div>';
  el("chart-note").textContent = "";
  el("csv-box").value = "";
  el("csv-box").hidden = true;
  el("copy-hint").textContent = "未生成 CSV。";
  el("btn-copy").disabled = true;
  el("batch-table").querySelector("tbody").innerHTML = "";
  renderBatchTable(null);
  const stb = el("score-table").querySelector("tbody");
  stb.innerHTML = "";
  el("tableview").hidden = true;
  el("btn-table-toggle").hidden = true;
  updateChrome();
}

function renderErrors() {
  const block = el("errors");
  if (!state.errors.length) { block.hidden = true; block.innerHTML = ""; return; }
  block.hidden = false;
  block.innerHTML = state.errors
    .map((e) => '<div class="error">' + (e.batchId ? '<span class="bid">' + esc(e.batchId) + "</span> · " : "") + esc(e.message) + "</div>")
    .join("");
}

function renderResults(res) {
  renderErrors();
  el("v-E").textContent = fmt(res.E);
  el("v-obs").textContent = fmt(res.observed);
  el("v-NK").textContent = fmt(res.N) + " / " + fmt(res.batches.reduce((s, b) => s + b.n, 0));
  const denom = res.denominator;
  el("v-denom").textContent = approxBig(denom) + "（" + denom.toString().length + " 位）";
  const peak = res.rows.reduce((m, r) => (r.prob > res.rows[m].prob ? r.score : m), 0);
  const peakProb = res.rows[peak].prob;
  el("chart-note").textContent =
    "峰值在得分 " + peak + "（p ≈ " + (peakProb < 0.001 ? peakProb.toExponential(2) : peakProb.toFixed(3)) + "）；" +
    "实得分 " + res.observed + " 及以上的概率合计（约分分数）见左侧。";
  el("denom-note").innerHTML =
    "分母 = " +
    res.batches.map((b) => "C(" + b.freeSlots + "," + b.kFree + ")").join(" × ") +
    " = " + approxBig(denom) +
    (res.batches.length > 1 ? "；各批独立，故各自的分母相乘。" : "。");

  const pct = res.geProb <= 1 ? (res.geProb * 100).toFixed(res.geProb < 0.001 ? 3 : 1) + "%" : "—";
  el("v-ge").innerHTML = pct + ' <small>精确分数见下</small>';
  el("v-ge-frac").textContent = res.geFraction;

  const dec = el("decision");
  const threshold = 0.05;
  if (res.E === 0) {
    dec.className = "decision";
    dec.textContent = "没有计分且作答的试次：实得分为 0，命中总数不可能超过它，概率为 1。";
  } else if (res.geProb <= threshold) {
    dec.className = "decision suspicious";
    dec.textContent =
      "实得分 " + res.observed + " / " + res.E + "。按各批预设 A 数的等概率分配，命中数不低于 " + res.observed +
      " 的方案只占 " + pct + "，低于常用的 5% 界限；这批回答的命中偏高。";
  } else {
    dec.className = "decision notsuspicious";
    dec.textContent =
      "实得分 " + res.observed + " / " + res.E + "。命中数不低于 " + res.observed +
      " 的概率为 " + pct + "，不低于常用的 5% 界限，与随机分配相容。";
  }

  renderChart(res);
  renderScoreTable(res);
  renderBatchTable(res);
  renderCsv(res);
  el("results-meta").textContent =
    "分数区间 0–" + res.E + " · 实得分 " + res.observed + " · " + res.batches.length + " 批";
}

function renderScoreTable(res) {
  const tbody = el("score-table").querySelector("tbody");
  tbody.innerHTML = "";
  const rows = res.rows;
  const limit = 4000;
  const shown = rows.slice(0, limit);
  for (const r of shown) {
    const tr = document.createElement("tr");
    if (r.score >= res.observed) tr.className = "ge";
    if (r.score === res.observed) tr.className += " obs";
    const c1 = document.createElement("td");
    c1.textContent = String(r.score);
    const c2 = document.createElement("td");
    c2.className = "frac";
    c2.textContent = r.fraction;
    const c3 = document.createElement("td");
    c3.textContent = r.prob === 0 ? "0" : r.prob < 0.001 ? r.prob.toExponential(3) : r.prob.toFixed(4);
    tr.append(c1, c2, c3);
    tbody.appendChild(tr);
  }
  if (rows.length > limit) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 3;
    td.textContent = "…分数表在此截断，完整数据见下方 CSV。";
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  el("tableview").hidden = !state.tableView;
  el("btn-table-toggle").hidden = state.tableView;
  el("btn-table").hidden = !state.tableView;
}

function renderCsv(res) {
  el("csv-box").hidden = false;
  el("btn-copy").disabled = false;
  const lines = res.csv.split("\n");
  el("csv-box").value = res.csv;
  el("copy-hint").textContent =
    "列：score、probability、probability_ge_actual；概率均为约分分数，不可达写 0/1。共 " + (lines.length - 1) + " 个分数。";
}



el("btn-copy").addEventListener("click", async () => {
  if (!state.result) return;
  const text = state.result.csv;
  try {
    await navigator.clipboard.writeText(text);
    el("copy-hint").textContent = "已复制全部 " + (text.split("\n").length - 1) + " 行 CSV 到剪贴板。";
  } catch (_) {
    const box = el("csv-box");
    box.value = text;
    box.focus();
    box.select();
    el("copy-hint").textContent = "无法自动写入剪贴板，已在文本框中全选；请按 Ctrl+C 复制。";
  }
});

function renderBatchTable(res) {
  el("batch-caption").textContent = state.errors.length
    ? "拒绝计算 · 分配空间照常列出，概率不给"
    : "非 fixed 槽位 · A 名额 · 单批分母";
  const tbody = el("batch-table").querySelector("tbody");
  tbody.innerHTML = "";
  state.batches.forEach((b, bi) => {
    const tr = document.createElement("tr");
    const flagged = state.errors.some((e) => e.batchId === b.id);
    if (flagged) tr.className = "flag";
    const space = batchSpace(b, state.scored[bi] || b.trials.map(() => true));
    const cells = [
      b.id,
      b.n,
      b.aCount === null ? "?" : b.aCount,
      b.trials.filter((t) => t.fixed).length,
      space.freeSlots,
      space.kFree === null ? "?" : space.kFree,
      space.active,
      space.valid ? "C(" + space.freeSlots + "," + space.kFree + ") = " + approxBig(space.denominator) : "无效",
    ];
    cells.forEach((v, i) => {
      const td = document.createElement("td");
      td.textContent = v;
      if (i === 1 || i > 2) td.className = "mono";
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
}

/* ---------------- 图表 ---------------- */
let chartCanvas = null;
let chartGeom = null;

function renderChart(res) {
  const host = el("chart");
  host.innerHTML = "";
  chartCanvas = null;
  chartGeom = null;
  if (!res || res.E < 0) {
    host.innerHTML = '<div class="chart-empty">未计算。</div>';
    return;
  }
  const n = res.rows.length;
  if (n <= 1) {
    host.innerHTML = '<div class="chart-empty">唯一分数 ' + res.rows[0].score + '，概率 ' + res.rows[0].fraction + '。</div>';
    el("chart-note").textContent = "";
    return;
  }
  const holder = document.createElement("div");
  holder.className = "chart-holder";
  const canvas = document.createElement("canvas");
  canvas.style.display = "block";
  canvas.style.width = "100%";
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label",
    "命中数 0 到 " + res.E + " 的精确概率分布，实得分 " + res.observed);
  holder.appendChild(canvas);
  host.appendChild(holder);
  chartCanvas = canvas;

  chartGeom = { left: 0, step: 1, hover: null };
  const tip = document.createElement("div");
  tip.style.cssText =
    "position:absolute;pointer-events:none;background:var(--surface);border:1px solid var(--rule-strong);" +
    "border-radius:5px;padding:6px 9px;font-size:11.5px;line-height:1.45;font-family:var(--mono);" +
    "color:var(--ink);box-shadow:0 4px 14px rgba(0,0,0,.10);display:none;max-width:280px;z-index:2;white-space:normal;";
  holder.appendChild(tip);

  const draw = () => drawChart(res);
  draw();
  const ro = new ResizeObserver(() => draw());
  ro.observe(holder);

  canvas.addEventListener("mousemove", (ev) => {
    if (!chartGeom) return;
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const i = chartGeom.binAtX(x);
    if (i == null) {
      if (chartGeom.hoverBin != null) { chartGeom.hoverBin = null; drawChart(res); }
      tip.style.display = "none";
      return;
    }
    if (chartGeom.hoverBin !== i) {
      chartGeom.hoverBin = i;
      drawChart(res);
      const b = chartGeom.bins[i];
      const label = b.start === b.end ? "得分 " + b.start : "得分 " + b.start + "–" + b.end;
      let fracText = "";
      if (b.start === b.end) {
        const f = res.rows[b.start].fraction;
        fracText = "（" + (f.length > 46 ? f.slice(0, 20) + "…" + f.slice(-20) : f) + "）";
      }
      tip.textContent = label + " · p = " + (b.prob === 0 ? "0" : b.prob < 0.001 ? b.prob.toExponential(3) : b.prob.toFixed(4)) + fracText;
      tip.style.display = "block";
      const tx = Math.min(holder.clientWidth - tip.offsetWidth - 4, Math.max(4, x + 12));
      tip.style.left = tx + "px";
      tip.style.top = "6px";
    }
  });
  canvas.addEventListener("mouseleave", () => {
    tip.style.display = "none";
    if (chartGeom) { chartGeom.hoverBin = null; drawChart(res); }
  });

}

function drawChart(res) {
  const canvas = chartCanvas;
  if (!canvas || !res) return;
  const holder = canvas.parentElement;
  const width = Math.max(220, holder.clientWidth);
  const height = 214;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.style.height = height + "px";
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue("--ink").trim();
  const muted = css.getPropertyValue("--muted").trim();
  const rule = css.getPropertyValue("--rule").trim();
  const bar = css.getPropertyValue("--accent").trim();
  const wash = css.getPropertyValue("--accent-soft").trim();

  const padL = 46, padR = 12, padT = 12, padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = res.rows.length;
  const E = res.E;
  const base = padT + plotH;

  // 分数过多时按等宽分箱，保证每根柱有可读宽度；分箱只在图上，表格与 CSV 保持逐分精确。
  const pxPerScore = plotW / Math.max(1, E);
  const binSize = pxPerScore < 5 ? Math.ceil(5 / pxPerScore) : 1;
  const bins = [];
  for (let start = 0; start <= E; start += binSize) {
    const end = Math.min(E, start + binSize - 1);
    let prob = 0, count = 0n;
    for (let s2 = start; s2 <= end; s2++) {
      const r = res.rows[s2];
      prob += r.prob;
      count += r.count;
    }
    bins.push({ start, end, prob, count });
  }
  const maxP = Math.max(...bins.map((b) => b.prob), 1e-12);
  const xOf = (score) => padL + (score / Math.max(1, E)) * plotW;
  const yOf = (p) => padT + plotH - (p / maxP) * plotH;
  const step = plotW / Math.max(1, bins.length);
  const slotW = Math.max(1, step - (step >= 6 ? 2 : 0));
  const hoverBin = chartGeom && chartGeom.hoverBin != null ? chartGeom.hoverBin : null;

  // ≥ 实得分 wash
  const xObs = xOf(res.observed);
  ctx.fillStyle = wash;
  ctx.globalAlpha = 0.55;
  ctx.fillRect(xObs, padT, padL + plotW - xObs, plotH);
  ctx.globalAlpha = 1;

  // gridlines + y labels
  ctx.strokeStyle = rule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH * i) / 4;
    ctx.moveTo(padL, y + 0.5);
    ctx.lineTo(padL + plotW, y + 0.5);
  }
  ctx.stroke();

  // baseline
  ctx.strokeStyle = ink;
  ctx.globalAlpha = 0.25;
  ctx.beginPath();
  ctx.moveTo(padL, base + 0.5);
  ctx.lineTo(padL + plotW, base + 0.5);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // bars
  bins.forEach((b, i) => {
    if (b.prob <= 0) return;
    const cx = padL + (i + 0.5) * step;
    const top = yOf(b.prob);
    const left = cx - slotW / 2;
    ctx.fillStyle = bar;
    if (step >= 6) roundTopRect(ctx, left, top, slotW, base - top, 4);
    else ctx.fillRect(left, top, slotW, base - top);
  });

  // 实得分竖线
  ctx.strokeStyle = bar;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(xObs, padT);
  ctx.lineTo(xObs, base);
  ctx.stroke();

  // y 轴刻度：不同标签才写
  ctx.fillStyle = muted;
  ctx.font = '11px "IBM Plex Mono", ui-monospace, monospace';
  ctx.textAlign = "right";
  let lastLabel = null;
  for (let i = 0; i <= 4; i++) {
    const p = (maxP * i) / 4;
    const label = p === 0 ? "0" : p >= 0.02 ? (p * 100).toFixed(1) + "%" : p.toExponential(1);
    const y = padT + plotH - (plotH * i) / 4;
    if (label !== lastLabel) ctx.fillText(label, padL - 6, y + 4);
    lastLabel = label;
  }

  // x 轴刻度
  ctx.textAlign = "center";
  const ticks = Math.min(6, E + 1);
  let lastTick = -1;
  for (let i = 0; i < ticks; i++) {
    const s2 = Math.round((i * E) / (ticks - 1));
    if (s2 === lastTick) continue;
    lastTick = s2;
    ctx.fillText(String(s2), xOf(s2), height - 10);
  }
  if (binSize > 1) {
    ctx.textAlign = "left";
    ctx.fillStyle = muted;
    ctx.font = '10.5px "IBM Plex Mono", ui-monospace, monospace';
    ctx.fillText("每柱 " + binSize + " 个分数", padL, padT + 10);
  }

  // 实得分标签
  ctx.fillStyle = ink;
  ctx.font = '600 11.5px "IBM Plex Sans", system-ui, sans-serif';
  const labelText = "实得分 " + res.observed;
  const tw = ctx.measureText(labelText).width;
  ctx.textAlign = "right";
  const lx = padL + plotW - 5;
  const ly = padT + 13;
  ctx.fillStyle = css.getPropertyValue("--surface").trim();
  ctx.globalAlpha = 0.82;
  ctx.fillRect(lx - tw - 4, ly - 11, tw + 8, 15);
  ctx.globalAlpha = 1;
  ctx.fillStyle = ink;
  ctx.fillText(labelText, lx, ly);

  // 悬停
  if (hoverBin != null && bins[hoverBin] && bins[hoverBin].prob > 0) {
    const b = bins[hoverBin];
    const cx = padL + (hoverBin + 0.5) * step;
    const top = yOf(b.prob);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.55;
    ctx.strokeRect(cx - slotW / 2 - 1, top - 1, slotW + 2, base - top + 2);
    ctx.globalAlpha = 1;
  }

  chartGeom = {
    left: padL, step, base, bins, binSize,
    hoverBin,
    binAtX: (x) => {
      const i = Math.floor((x - padL) / step);
      return i >= 0 && i < bins.length ? i : null;
    },
  };
}

function roundTopRect(ctx, x, y, w, h, r) {
  if (h < 1) return;
  const rr = Math.min(r, w / 2, h);
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h);
  ctx.closePath();
  ctx.fill();
}

/* ---------------- 页头状态 ---------------- */
function updateChrome() {
  const total = state.batches.reduce((s, b) => s + b.trials.length, 0);
  el("stamp-name").textContent = truncate(state.name, 18);
  el("stamp-name").title = state.name;
  el("stamp-shape").textContent = state.batches.length + " 批 / " + total + " 槽位";
  let scored = 0, answered = 0;
  state.batches.forEach((b, bi) => b.trials.forEach((_, ti) => {
    if (state.scored[bi][ti]) scored++;
    if (state.scored[bi][ti] && state.guesses[bi][ti] !== null) answered++;
  }));
  el("stamp-scored").textContent = scored + " / " + answered;
  const dot = el("stamp-dot");
  const st = el("stamp-status");
  if (state.errors.length) {
    dot.className = "dot bad";
    st.textContent = "拒绝计算 · " + state.errors.length + " 处问题";
  } else {
    dot.className = "dot";
    st.textContent = "精确计算就绪";
  }
  el("ledger-meta").textContent = state.batches.length + " 批 · " + total + " 槽位";
  el("results-meta").textContent = state.result
    ? "分数区间 0–" + state.result.E + " · 实得分 " + state.result.observed
    : "未计算";
  document.querySelectorAll(".batch-head .flag").forEach(() => {});
}

function truncate(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

el("btn-table-toggle").addEventListener("click", () => {
  state.tableView = true;
  if (state.result) renderScoreTable(state.result);
});

el("btn-table").addEventListener("click", () => {
  state.tableView = false;
  if (state.result) renderScoreTable(state.result);
});

/* ---------------- 记录来源 ---------------- */
el("btn-sample").addEventListener("click", () => loadRecord(SAMPLE, "内置示例 · abx-balance-cases"));

el("btn-open").addEventListener("click", () => el("file-record").click());
el("file-record").addEventListener("change", (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    let raw;
    try {
      raw = JSON.parse(String(reader.result));
    } catch (err) {
      state.name = f.name;
      state.batches = [];
      state.errors = [{ batchId: null, message: "JSON 解析失败：" + err.message }];
      buildLedger();
      renderRefused();
      updateChrome();
      return;
    }
    loadRecord(raw, f.name);
  };
  reader.readAsText(f);
  e.target.value = "";
});

el("btn-paste").addEventListener("click", () => {
  const box = el("loader");
  const open = box.hidden;
  box.hidden = !open;
  el("btn-paste").setAttribute("aria-expanded", String(!open));
  if (!open) return;
  el("paste-msg").textContent = "字段：batches[].id、aCount、trials[].truth / guess / fixed；guess 可为 A、B 或 null。";
  el("paste-box").focus();
});

el("paste-cancel").addEventListener("click", () => {
  el("loader").hidden = true;
  el("btn-paste").setAttribute("aria-expanded", "false");
});

el("paste-load").addEventListener("click", () => {
  const text = el("paste-box").value.trim();
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    el("paste-msg").textContent = "JSON 解析失败：" + err.message;
    return;
  }
  el("loader").hidden = true;
  el("btn-paste").setAttribute("aria-expanded", "false");
  loadRecord(raw, "粘贴的记录");
});

el("btn-truth").addEventListener("click", () => {
  state.blind = !state.blind;
  el("btn-truth").textContent = state.blind ? "显示真值" : "隐藏真值（盲听）";
  el("btn-truth").setAttribute("aria-pressed", String(state.blind));
  refreshAllRows();
  renderConsole();
});

el("opt-only-scored").addEventListener("change", (e) => {
  state.filters.onlyScored = e.target.checked;
  applyFilters();
});
el("opt-only-current").addEventListener("change", (e) => {
  state.filters.onlyBatch = e.target.checked;
  applyFilters();
  if (state.filters.onlyBatch && state.current) {
    const block = state.headers[state.current.b]?.closest(".batch");
    if (block) block.scrollIntoView({ block: "nearest" });
  }
});
el("opt-scan").addEventListener("change", (e) => {
  state.filters.scan = e.target.checked;
});

window.addEventListener("keydown", (e) => {
  const tag = (e.target && e.target.tagName) || "";
  if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
  if (!state.current) return;
  const k = e.key.toLowerCase();
  if (k === "a" || k === "b") {
    setGuess(state.current.b, state.current.t, k.toUpperCase());
  } else if (k === "x" || k === " ") {
    e.preventDefault();
    state.play = "X";
    renderConsole();
    playKind("X");
  } else if (e.key === "ArrowRight") {
    nextSlot(1);
  } else if (e.key === "ArrowLeft") {
    nextSlot(-1);
  }
});

window.addEventListener("resize", () => {
  if (state.result) drawChart(state.result);
  drawScope(false);
});

/* 初始：内置示例直接进入可操作状态 */
loadRecord(SAMPLE, "内置示例 · abx-balance-cases");
