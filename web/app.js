// 网页应用控制器：文件载入 -> 计划 -> 演练（单步/自动/掉电注入）-> 现场导入导出。
// 所有持久化语义都由 Engine/Machine 提供，这里只做状态编排与渲染。

const AppState = {
  mode: "idle", // idle | ready | running | done | error
  oldBytes: null,
  newBytes: null,
  plan: null,
  engine: null,
  error: null,
  lastAction: null,
  autoTimer: null,
};

const $ = (id) => document.getElementById(id);

function shortHash(h) {
  return h ? h.slice(0, 12) : "—";
}

function fmtBytes(n) {
  return n.toLocaleString("zh-CN") + " B";
}

function setError(msg) {
  AppState.error = msg;
  const box = $("error-box");
  if (msg) {
    box.hidden = false;
    box.textContent = msg;
    AppState.mode = "error";
  } else {
    box.hidden = true;
    box.textContent = "";
  }
  render();
}

function readFileBytes(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(new Uint8Array(fr.result));
    fr.onerror = () => reject(fr.error);
    fr.readAsArrayBuffer(file);
  });
}

async function handleLoad() {
  const oldFile = $("file-old").files[0];
  const newFile = $("file-new").files[0];
  if (!oldFile || !newFile) {
    setError("请同时选择旧包和新包文件。");
    return;
  }
  try {
    setError(null);
    const [oldBytes, newBytes] = await Promise.all([
      readFileBytes(oldFile),
      readFileBytes(newFile),
    ]);
    const plan = await buildPlan(oldBytes, newBytes);
    await verifyPlan(plan);
    // 显式绑定校验：计划记录的旧包哈希必须等于当前磁盘哈希。
    // 此后任何对磁盘的改动都会在 Engine.start/open 的同一校验处被拒绝。
    const diskHash = await sha256Hex(oldBytes);
    if (diskHash !== plan.oldSha256) {
      throw Object.assign(new Error("旧包哈希与计划绑定值不一致，拒绝执行"), {
        code: "OLD_MISMATCH",
      });
    }
    AppState.oldBytes = oldBytes;
    AppState.newBytes = newBytes;
    AppState.plan = plan;
    AppState.engine = await Engine.start(oldBytes, plan);
    AppState.mode = "ready";
    AppState.lastAction = "计划已生成，旧包哈希核对通过";
    render();
  } catch (e) {
    setError(`${e.code ? "[" + e.code + "] " : ""}${e.message}（当前项目保持不变）`);
  }
}

async function handleStep(withCrash = false) {
  try {
    setError(null);
    if (!AppState.engine || AppState.engine.done) return;
    const before = AppState.engine.machine.log.length;
    const result = await AppState.engine.step(
      withCrash ? { fault: "after-physical" } : {}
    );
    if (withCrash) {
      // 真实演练中此处进程已终止；页面模拟为“现场冻结”，要求用户走恢复流程。
      AppState.lastAction = "模拟掉电：物理写入已落盘，进度尚未记录。可导出现场后在新页面续跑。";
      AppState.mode = "running";
    } else {
      AppState.lastAction = describeAction(result);
    }
    void before;
    if (AppState.engine.done) {
      const v = await AppState.engine.verifyFinal();
      AppState.mode = "done";
      AppState.lastAction = `执行完毕，整包 SHA-256 核对通过：${v.newSha256}`;
    } else if (!withCrash) {
      AppState.mode = "running";
    }
    render();
  } catch (e) {
    if (e instanceof CrashSimulated) {
      AppState.lastAction = "模拟掉电：物理写入已落盘，进度尚未记录。";
      AppState.mode = "running";
      render();
      return;
    }
    setError(`${e.code ? "[" + e.code + "] " : ""}${e.message}（现场已保留，未做任何改动）`);
  }
}

function describeAction(result) {
  if (result.kind === "spill") return `写备用区：块 ${result.target} 的原始内容已入备用区`;
  if (result.kind === "release") return "释放备用区";
  if (result.kind === "write") return `写目标块 ${result.target}`;
  if (result.kind === "log") return `记录进度：${result.recordType}`;
  return "完成一个持久动作";
}

async function handleAuto() {
  if (AppState.autoTimer) {
    clearInterval(AppState.autoTimer);
    AppState.autoTimer = null;
    render();
    return;
  }
  AppState.autoTimer = setInterval(async () => {
    if (!AppState.engine || AppState.engine.done) {
      clearInterval(AppState.autoTimer);
      AppState.autoTimer = null;
      render();
      return;
    }
    await handleStep(false);
  }, 350);
  render();
}

async function handleReset() {
  if (AppState.autoTimer) {
    clearInterval(AppState.autoTimer);
    AppState.autoTimer = null;
  }
  if (!AppState.oldBytes || !AppState.plan) return;
  try {
    AppState.engine = await Engine.start(AppState.oldBytes, AppState.plan);
    AppState.mode = "ready";
    AppState.lastAction = "已重置为旧包初始状态";
    setError(null);
    render();
  } catch (e) {
    setError(e.message);
  }
}

async function handleExportBundle() {
  try {
    const e = AppState.engine;
    const bundle = await encodeBundle({
      planText: planToJson(AppState.plan),
      disk: e.machine.disk,
      spare: e.machine.spare,
      logText: serializeLog(e.machine.log),
    });
    downloadBytes(bundle, "iap-scene.iap1", "application/octet-stream");
    AppState.lastAction = `现场已导出（${fmtBytes(bundle.length)}），可在新页面导入续跑`;
    render();
  } catch (e) {
    setError(e.message);
  }
}

async function handleExportPackage() {
  try {
    const e = AppState.engine;
    if (!e.done) {
      setError("计划尚未执行完毕，不能导出成品包。");
      return;
    }
    const out = e.exportPackage();
    // 网页侧独立再算一次整体哈希并与新包比对（若载入了新包）。
    if (AppState.newBytes) {
      const same =
        out.length === AppState.newBytes.length &&
        out.every((b, i) => b === AppState.newBytes[i]);
      if (!same) {
        setError("导出前逐字节比对失败：结果与新版不一致。");
        return;
      }
    }
    downloadBytes(out, "depot-patched.bin", "application/octet-stream");
    AppState.lastAction = "成品包已导出，逐字节等于新版";
    render();
  } catch (e) {
    setError(e.message);
  }
}

async function handleExportPlan() {
  try {
    downloadBytes(
      new TextEncoder().encode(planToJson(AppState.plan)),
      "iap-plan.json",
      "application/json"
    );
  } catch (e) {
    setError(e.message);
  }
}

async function handleImportBundle(file) {
  try {
    setError(null);
    const bytes = await readFileBytes(file);
    const parsed = await decodeBundle(bytes);
    const plan = planFromJson(parsed.planText);
    const engine = await Engine.open({
      disk: parsed.disk,
      plan,
      spare: parsed.spare,
      spareSha256: parsed.spare ? await sha256Hex(parsed.spare) : null,
      log: deserializeLog(parsed.logText),
    });
    AppState.plan = plan;
    AppState.engine = engine;
    AppState.oldBytes = null; // 现场续跑不依赖原始旧包文件
    AppState.mode = engine.done ? "done" : "running";
    AppState.lastAction = `现场已导入并通过对账，日志 ${engine.machine.log.length} 条，可继续执行`;
    render();
  } catch (e) {
    setError(`${e.code ? "[" + e.code + "] " : ""}${e.message}（现场包被拒绝，当前项目未改动）`);
  }
}

function downloadBytes(u8, name, mime) {
  const blob = new Blob([u8], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------- 渲染 ----------------
function render() {
  const haveEngine = !!AppState.engine;
  const setDisabled = (id, v) => {
    const el = $(id);
    if (el) el.disabled = v;
  };
  setDisabled("btn-step", !haveEngine || AppState.engine?.done);
  setDisabled("btn-crash", !haveEngine || AppState.engine?.done);
  setDisabled("btn-auto", !haveEngine || AppState.engine?.done);
  setDisabled("btn-reset", !AppState.oldBytes);
  setDisabled("btn-export-bundle", !haveEngine);
  setDisabled("btn-export-package", !(haveEngine && AppState.engine.done));
  setDisabled("btn-export-plan", !AppState.plan);
  const autoBtn = $("btn-auto");
  if (autoBtn) autoBtn.textContent = AppState.autoTimer ? "暂停自动" : "自动执行";

  if (AppState.lastAction && $("last-action")) $("last-action").textContent = AppState.lastAction;

  if (!AppState.plan) {
    for (const id of ["overview", "dependency", "timeline", "diskview", "logview"]) {
      const el = $(id);
      if (el) el.hidden = true;
    }
    return;
  }
  const overview = $("overview");
  if (overview) overview.hidden = false;
  renderOverview();
  renderDependency();
  renderTimeline();
  renderDisk();
  renderLog();
}

function renderOverview() {
  const p = AppState.plan;
  const e = AppState.engine;
  const prog = e ? e.progress : { done: 0, total: 0 };
  $("ov-stats").innerHTML = `
    <div class="stat"><span class="stat-k">块大小</span><span class="stat-v">${p.blockSize} B</span></div>
    <div class="stat"><span class="stat-k">块数</span><span class="stat-v">${p.blockCount}</span></div>
    <div class="stat"><span class="stat-k">保留 keep</span><span class="stat-v op-keep">${p.stats.keep}</span></div>
    <div class="stat"><span class="stat-k">复制 copy</span><span class="stat-v op-copy">${p.stats.copy}</span></div>
    <div class="stat"><span class="stat-k">字面 literal</span><span class="stat-v op-literal">${p.stats.literal}</span></div>
    <div class="stat"><span class="stat-k">持久动作</span><span class="stat-v">${prog.done}/${prog.total}</span></div>
  `;
  $("ov-hash").innerHTML = `
    <div class="hash-line"><span class="hash-k">旧包 SHA-256</span><code>${p.oldSha256}</code></div>
    <div class="hash-line"><span class="hash-k">新包 SHA-256</span><code>${p.newSha256}</code></div>
    <div class="hash-line"><span class="hash-k">计划摘要</span><code>${p.planSha256}</code></div>
  `;
  const pct = prog.total ? Math.round((prog.done / prog.total) * 100) : 0;
  $("progress-bar").style.width = pct + "%";
  $("progress-pct").textContent = pct + "%";
  const modeText = {
    idle: "待载入",
    ready: "待执行",
    running: "执行中",
    done: "已完成",
    error: "已拒绝",
  }[AppState.mode];
  $("mode-pill").textContent = modeText;
  $("mode-pill").className = "pill mode-" + AppState.mode;
  $("spare-state").textContent = e?.machine.spareOccupied
    ? `占用（块 ${e.machine.log.filter((r) => r.type === "SPILL").slice(-1)[0]?.target ?? "?"} 的副本）`
    : "空闲";
}

function opBadge(op) {
  const label = { keep: "保留", copy: "复制", literal: "字面" }[op];
  return `<span class="badge op-${op}">${label}</span>`;
}

function renderDependency() {
  const p = AppState.plan;
  const rows = p.blocks
    .map((b) => {
      const detail =
        b.op === "keep"
          ? "同位置内容未变"
          : b.op === "copy"
          ? `源块 <b>${b.source}</b>（旧包中同内容最小块号）`
          : "字面块（内容随计划携带）";
      return `<tr>
        <td class="mono">${b.target}</td>
        <td>${opBadge(b.op)}</td>
        <td>${detail}</td>
        <td class="mono hash-cell" title="${b.sha256}">${shortHash(b.sha256)}</td>
      </tr>`;
    })
    .join("");
  $("dependency-rows").innerHTML = rows;

  // 环信息
  const sched = AppState.engine.schedule;
  const cycleText = sched.cycles.length
    ? sched.cycles
        .map((c) => `环 [${c.nodes.join(" → ")}]，块 ${c.spilled} 入备用区`)
        .join("<br>")
    : "无复制环，不需要备用区拆环";
  $("cycle-info").innerHTML = cycleText;
}

function renderTimeline() {
  const e = AppState.engine;
  const doneStepIndices = new Set(
    e.machine.log.filter((r) => r.type === "WROTE" || r.type === "SPILL" || r.type === "RELEASED")
      .map((r) => r.stepIndex)
  );
  const rows = e.schedule.steps
    .map((s, i) => {
      const done = doneStepIndices.has(i);
      let desc;
      if (s.type === "spill") desc = `备用区 ← 块 ${s.target} 原内容`;
      else if (s.type === "release") desc = "释放备用区";
      else if (s.kind === "literal") desc = `块 ${s.target} ← 字面内容`;
      else if (s.fromSpare) desc = `块 ${s.target} ← 备用区（块 ${s.source} 原内容）`;
      else desc = `块 ${s.target} ← 复制块 ${s.source}`;
      return `<tr class="${done ? "row-done" : ""}">
        <td class="mono">${i}</td>
        <td><span class="step-type st-${s.type}">${stepLabel(s)}</span></td>
        <td>${desc}</td>
        <td>${done ? "✓ 已持久化" : "待执行"}</td>
      </tr>`;
    })
    .join("");
  $("timeline-rows").innerHTML = rows;
}

function stepLabel(s) {
  if (s.type === "spill") return "写备用";
  if (s.type === "release") return "释放备用";
  if (s.kind === "literal") return "写目标·字面";
  if (s.fromSpare) return "写目标·备用";
  return "写目标·复制";
}

function renderDisk() {
  const e = AppState.engine;
  const p = AppState.plan;
  const written = new Set(e.machine.log.filter((r) => r.type === "WROTE").map((r) => r.target));
  const cells = [];
  for (let t = 0; t < p.blockCount; t++) {
    const h = e.machine.peekBlock(t);
    // peekBlock 可用；哈希异步，这里用计划状态+日志状态着色，哈希在日志面板展示。
    void h;
    const planOp = p.blocks.find((b) => b.target === t).op;
    let cls = "cell";
    if (written.has(t)) cls += " cell-written";
    else if (planOp === "keep") cls += " cell-keep";
    cells.push(
      `<div class="${cls}" title="块 ${t}（${planOp}）">
        <span class="cell-no">${t}</span>
        <span class="cell-state">${written.has(t) ? "新" : planOp === "keep" ? "留" : "旧"}</span>
      </div>`
    );
  }
  $("disk-cells").innerHTML = cells.join("");
}

function renderLog() {
  const e = AppState.engine;
  if (!e.machine.log.length) {
    $("log-rows").innerHTML = `<tr><td colspan="5" class="muted">尚无进度记录</td></tr>`;
    return;
  }
  $("log-rows").innerHTML = e.machine.log
    .map((r) => {
      const target = r.target ?? "—";
      const hash = r.sha256 ? shortHash(r.sha256) : "—";
      return `<tr>
        <td class="mono">${r.seq}</td>
        <td><span class="badge log-${r.type}">${r.type}</span></td>
        <td class="mono">${target}</td>
        <td class="mono hash-cell" title="${r.sha256 ?? ""}">${hash}</td>
        <td class="mono hash-cell" title="${r.digest}">${shortHash(r.digest)}</td>
      </tr>`;
    })
    .join("");
}

// ---------------- 事件绑定 ----------------
$("btn-load").addEventListener("click", handleLoad);
$("btn-step").addEventListener("click", () => handleStep(false));
$("btn-crash").addEventListener("click", () => handleStep(true));
$("btn-auto").addEventListener("click", handleAuto);
$("btn-reset").addEventListener("click", handleReset);
$("btn-export-bundle").addEventListener("click", handleExportBundle);
$("btn-export-package").addEventListener("click", handleExportPackage);
$("btn-export-plan").addEventListener("click", handleExportPlan);
$("file-bundle").addEventListener("change", (ev) => {
  const f = ev.target.files[0];
  if (f) handleImportBundle(f);
});

render();
