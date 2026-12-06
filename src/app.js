/* app.js — UI orchestration for the EXR scanline lab.
 * Depends on exr-core.js (global EXRCore) and browser CompressionStream. */
(function () {
  "use strict";
  const EXR = window.EXRCore;

  /* ---------- zlib backend: browser zlib-wrapped deflate ---------- */
  async function streamConv(bytes, Ctor) {
    const stream = new Ctor("deflate");
    const writer = stream.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const ab = await new Response(stream.readable).arrayBuffer();
    return new Uint8Array(ab);
  }
  EXR.setZlib({
    inflate: (b) => streamConv(b, DecompressionStream),
    deflate: (b) => streamConv(b, CompressionStream),
  });

  /* ---------- state ---------- */
  const state = {
    img: null,
    fileName: "",
    view: { mode: "rgb", layer: "(root)", channel: null, exposure: 0, showSubnormal: true },
    cache: new Map(), // channel name -> { lattice, floats, classes, colRemap, rowRemap }
    repairLog: [],
    lastModes: [],
    busy: false,
  };

  const $ = (id) => document.getElementById(id);
  const els = {};
  const ELEMENT_IDS = {
    dropzone: "dropzone", fileInput: "file-input", loadRle: "load-rle", loadZip: "load-zip",
    stats: "stats", view: "view", inspector: "inspector", exposure: "exposure",
    exposureValue: "exposure-value", layerSelect: "layer-select", channelSelect: "channel-select",
    subnormalToggle: "subnormal-toggle", repairChannel: "repair-channel",
    repairAll: "repair-all", resetRepairs: "reset-repairs", expNone: "exp-none",
    expRle: "exp-rle", expZips: "exp-zips", expJson: "exp-json", copyJson: "copy-json",
    channelAudit: "channel-audit", corruptList: "corrupt-list", toast: "toast",
    errorBanner: "error-banner", error: "error-text", fileMeta: "file-meta",
    themeToggle: "theme-toggle", jsonPre: "json-pre", jsonPanel: "json-panel",
    canvasSize: "canvas-size",
  };
  Object.entries(ELEMENT_IDS).forEach(([key, id]) => { els[key] = $(id); });

  /* ---------- embedded samples ---------- */
  const SAMPLES = {
    "half_rle_demo.exr": window.EXR_SAMPLE_RLE,
    "layers_overscan_zip.exr": window.EXR_SAMPLE_ZIP,
  };
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* ---------- toast / errors ---------- */
  let toastTimer = null;
  function toast(msg, kind = "info") {
    els.toast.textContent = msg;
    els.toast.dataset.kind = kind;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 3200);
  }
  function showError(msg) {
    els.error.textContent = msg;
    els.errorBanner.hidden = false;
  }
  function clearError() { els.errorBanner.hidden = true; }

  /* ---------- file loading ---------- */
  async function loadBytes(bytes, name) {
    clearError();
    if (bytes.length > 32 * 1024 * 1024) {
      showError(`文件 ${formatBytes(bytes.length)} 超过 32 MiB 子集上限，已拒收。`);
      return;
    }
    try {
      const img = await EXR.parseEXR(bytes);
      state.img = img;
      state.fileName = name;
      state.cache.clear();
      state.repairLog = [];
      state.lastModes = [];
      const layers = EXR.groupLayers(img.header.channels);
      state.view.layer = layers[0].name;
      state.view.channel = img.header.channels[0].name;
      state.view.mode = "rgb";
      state.view.exposure = 0;
      els.exposure.value = "0";
      els.exposureValue.textContent = "0.0 EV";
      renderAll();
      const warns = img.corrupt.length
        ? `，${img.corrupt.length} 个坏块已隔离`
        : "";
      toast(`已载入 ${name}（${img.header.width}×${img.header.height}，${img.header.channels.length} 通道${warns}）`);
    } catch (e) {
      showError(`拒收 ${name}：${e.message}`);
    }
  }

  els.fileInput.addEventListener("change", async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    loadBytes(new Uint8Array(await f.arrayBuffer()), f.name);
    e.target.value = "";
  });
  els.dropzone.addEventListener("dragover", (e) => { e.preventDefault(); els.dropzone.classList.add("drag"); });
  els.dropzone.addEventListener("dragleave", () => els.dropzone.classList.remove("drag"));
  els.dropzone.addEventListener("drop", async (e) => {
    e.preventDefault();
    els.dropzone.classList.remove("drag");
    const f = e.dataTransfer.files[0];
    if (!f) return;
    loadBytes(new Uint8Array(await f.arrayBuffer()), f.name);
  });
  els.loadRle.addEventListener("click", () => loadBytes(b64ToBytes(SAMPLES["half_rle_demo.exr"]), "half_rle_demo.exr"));
  els.loadZip.addEventListener("click", () => loadBytes(b64ToBytes(SAMPLES["layers_overscan_zip.exr"]), "layers_overscan_zip.exr"));

  /* ---------- channel cache ---------- */
  function channelCache(name) {
    if (state.cache.has(name)) return state.cache.get(name);
    const img = state.img;
    const lattice = EXR.channelLattice(img, name);
    const floats = EXR.readChannelFloats(img, name);
    const classes = EXR.classifyStore(img, name);
    const win = img.header.dataWindow;
    const colRemap = new Int32Array(img.header.width);
    for (let p = 0; p < img.header.width; p++) {
      const x = win.xMin + p;
      let c = Math.round((x - lattice.firstX) / lattice.xSampling);
      c = Math.max(0, Math.min(lattice.nx - 1, c));
      colRemap[p] = c;
    }
    const rowRemap = new Int32Array(img.header.height);
    for (let p = 0; p < img.header.height; p++) {
      const y = win.yMin + p;
      let r = Math.round((y - lattice.firstY) / lattice.ySampling);
      r = Math.max(0, Math.min(lattice.rows - 1, r));
      rowRemap[p] = r;
    }
    const entry = { lattice, floats, classes, colRemap, rowRemap };
    state.cache.set(name, entry);
    return entry;
  }

  function invalidateCache() { state.cache.clear(); }

  /* ---------- rendering ---------- */
  const MARK_NAN = [255, 45, 120];
  const MARK_INF = [255, 176, 32];
  const MARK_SUBNORMAL = [92, 205, 255];

  function displayedChannels() {
    const img = state.img;
    const layer = EXR.groupLayers(img.header.channels).find((l) => l.name === state.view.layer);
    const byBase = new Map(layer.channels.map((c) => [EXR.baseName(c.name), c.name]));
    if (state.view.mode === "single") {
      return { rgb: [state.view.channel, state.view.channel, state.view.channel], alpha: byBase.get("A") || null, mono: true };
    }
    return {
      rgb: [byBase.get("R") || null, byBase.get("G") || null, byBase.get("B") || null],
      alpha: byBase.get("A") || null,
      mono: false,
    };
  }

  function renderCanvas() {
    const img = state.img;
    if (!img) return;
    const { width: W, height: H } = img.header;
    const canvas = els.view;
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    const imageData = ctx.createImageData(W, H);
    const data = imageData.data;
    const gain = Math.pow(2, state.view.exposure);
    const { rgb, alpha, mono } = displayedChannels();
    const caches = rgb.map((n) => (n ? channelCache(n) : null));
    const alphaCache = alpha ? channelCache(alpha) : null;

    for (let py = 0; py < H; py++) {
      for (let px = 0; px < W; px++) {
        const o = (py * W + px) * 4;
        let r = 0, g = 0, b = 0;
        let anomaly = null;
        for (let k = 0; k < 3; k++) {
          const c = caches[k];
          if (!c) continue;
          const idx = c.rowRemap[py] * c.lattice.nx + c.colRemap[px];
          const v = c.floats[idx] * gain;
          const cls = c.classes[idx];
          if (cls === EXR.SAMPLE_CLASS.NAN) { anomaly = MARK_NAN; break; }
          if (cls === EXR.SAMPLE_CLASS.INF) { if (!anomaly) anomaly = MARK_INF; }
          if (state.view.showSubnormal && cls === EXR.SAMPLE_CLASS.SUBNORMAL && !anomaly) anomaly = MARK_SUBNORMAL;
          const cv = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
          if (k === 0) r = cv;
          else if (k === 1) g = cv;
          else b = cv;
        }
        if (mono) { r = g = b = r || g || b; }
        let a = 1;
        if (alphaCache) {
          const ai = alphaCache.rowRemap[py] * alphaCache.lattice.nx + alphaCache.colRemap[px];
          a = Math.max(0, Math.min(1, alphaCache.floats[ai]));
        }
        if (anomaly) {
          data[o] = anomaly[0]; data[o + 1] = anomaly[1]; data[o + 2] = anomaly[2]; data[o + 3] = 255;
        } else {
          // composite over the panel ground when alpha exists
          const bg = 0.075;
          data[o] = Math.round((r * a + bg * (1 - a)) * 255);
          data[o + 1] = Math.round((g * a + bg * (1 - a)) * 255);
          data[o + 2] = Math.round((b * a + bg * (1 - a)) * 255);
          data[o + 3] = 255;
        }
      }
    }
    ctx.putImageData(imageData, 0, 0);

    // corrupt chunk row bands
    for (const c of img.corrupt) {
      const y0 = c.y0 - img.header.dataWindow.yMin;
      const y1 = c.y1 - img.header.dataWindow.yMin;
      ctx.fillStyle = "rgba(255, 77, 109, 0.28)";
      ctx.fillRect(0, y0, W, y1 - y0 + 1);
      ctx.fillStyle = "rgba(255, 77, 109, 0.9)";
      ctx.fillRect(0, y0, Math.max(3, W * 0.012), y1 - y0 + 1);
    }

    // displayWindow frame inside the (possibly overscanned) data window
    const dw = img.header.dataWindow, disp = img.header.displayWindow;
    const fx = disp.xMin - dw.xMin, fy = disp.yMin - dw.yMin;
    const fw = disp.xMax - disp.xMin + 1, fh = disp.yMax - disp.yMin + 1;
    if (fx !== 0 || fy !== 0 || fw !== W || fh !== H) {
      ctx.lineWidth = Math.max(1, Math.round(W / 256));
      ctx.strokeStyle = "rgba(94, 234, 212, 0.95)";
      ctx.setLineDash([Math.max(4, W / 64), Math.max(3, W / 96)]);
      ctx.strokeRect(fx + 0.5, fy + 0.5, fw - 1, fh - 1);
      ctx.setLineDash([]);
    }
  }

  /* ---------- stats + audit panels ---------- */
  function tile(label, value, severity = "") {
    return `<div class="tile ${severity}"><span class="tile-value">${value}</span><span class="tile-label">${label}</span></div>`;
  }
  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KiB`;
    return `${(n / 1048576).toFixed(2)} MiB`;
  }

  function renderStats() {
    const img = state.img;
    const t = img.audit.totals;
    const dw = img.header.dataWindow;
    els.fileMeta.innerHTML =
      `<span class="mono">${escapeHtml(state.fileName)}</span>` +
      `<span class="dim">${formatBytes(img.bytes.length)} · ${img.header.compressionText || EXR.COMP_NAME[img.header.compression]} · ` +
      `dataWindow (${dw.xMin}, ${dw.yMin})–(${dw.xMax}, ${dw.yMax})</span>`;
    els.canvasSize.textContent = `${img.header.width} × ${img.header.height} px`;
    els.stats.innerHTML = [
      tile("尺寸 W×H", `${img.header.width}×${img.header.height}`),
      tile("通道数", img.header.channels.length),
      tile("扫描行块", img.layout.numChunks),
      tile("HALF 采样", t.halfSamples.toLocaleString("en-US")),
      tile("次正规数", t.subnormal.toLocaleString("en-US"), t.subnormal ? "warn" : ""),
      tile("NaN", t.nan.toLocaleString("en-US"), t.nan ? "crit" : ""),
      tile("±Inf", t.inf.toLocaleString("en-US"), t.inf ? "crit" : ""),
      tile("坏块", img.corrupt.length, img.corrupt.length ? "crit" : ""),
    ].join("");
  }

  function renderChannelAudit() {
    const img = state.img;
    const rows = img.audit.channels.map((c) => {
      const bad = c.nanCount + c.infCount;
      return `<tr>
        <td class="mono">${escapeHtml(c.name)}</td>
        <td>${c.pixelType}</td>
        <td class="dim">${c.xSampling}/${c.ySampling}</td>
        <td class="num">${c.sampleCount.toLocaleString("en-US")}</td>
        <td class="num ${c.subnormalCount ? "warn-text" : ""}">${c.subnormalCount}</td>
        <td class="num ${c.nanCount ? "crit-text" : ""}">${c.nanCount}</td>
        <td class="num ${c.infCount ? "crit-text" : ""}">${c.infCount}</td>
        <td class="num dim">${c.min === null ? "—" : fmtNum(c.min)}</td>
        <td class="num dim">${c.max === null ? "—" : fmtNum(c.max)}</td>
      </tr>`;
    }).join("");
    els.channelAudit.innerHTML = `<table>
      <thead><tr><th>通道</th><th>类型</th><th>采样</th><th class="num">样本</th>
      <th class="num">次正规</th><th class="num">NaN</th><th class="num">Inf</th>
      <th class="num">最小</th><th class="num">最大</th></tr></thead>
      <tbody>${rows}</tbody></table>
      <p class="table-note">坐标清单见导出的审计 JSON（含每个 NaN/Inf 的位模式与 (x, y)）。</p>`;

    if (img.corrupt.length) {
      els.corruptList.innerHTML = img.corrupt.map((c) =>
        `<div class="corrupt-row"><span class="crit-text mono">块 #${c.chunk}</span>
         <span class="mono">行 [${c.y0}, ${c.y1}]</span>
         <span class="dim">${escapeHtml(c.reason)}</span></div>`).join("");
      els.corruptList.closest("section").hidden = false;
    } else {
      els.corruptList.closest("section").hidden = true;
    }
  }

  function fmtNum(v) {
    if (!Number.isFinite(v)) return String(v);
    const a = Math.abs(v);
    if (a !== 0 && (a < 1e-3 || a >= 1e5)) return v.toExponential(3);
    return Number(v.toFixed(4)).toString();
  }

  function renderSelectors() {
    const img = state.img;
    const layers = EXR.groupLayers(img.header.channels);
    els.layerSelect.innerHTML = layers.map((l) =>
      `<option value="${escapeHtml(l.name)}"${l.name === state.view.layer ? " selected" : ""}>${escapeHtml(l.name)}（${l.channels.length} 通道）</option>`).join("");
    const layer = layers.find((l) => l.name === state.view.layer);
    els.channelSelect.innerHTML = img.header.channels.map((c) =>
      `<option value="${escapeHtml(c.name)}"${c.name === state.view.channel ? " selected" : ""}>${escapeHtml(c.name)} · ${EXR.PIXEL_TYPE_NAME[c.pixelType]}</option>`).join("");
    // RGB availability hint
    const bases = new Set(layer.channels.map((c) => EXR.baseName(c.name)));
    const hasRGB = ["R", "G", "B"].every((b) => bases.has(b));
    const rgbRadio = document.querySelector('input[name="viewmode"][value="rgb"]');
    rgbRadio.disabled = !hasRGB;
    if (!hasRGB && state.view.mode === "rgb") {
      state.view.mode = "single";
      document.querySelector('input[name="viewmode"][value="single"]').checked = true;
    }
    document.querySelector('input[name="viewmode"][value="rgb"]').checked = state.view.mode === "rgb";
    document.querySelector('input[name="viewmode"][value="single"]').checked = state.view.mode === "single";
    els.channelSelect.disabled = state.view.mode !== "single";
  }

  function renderAll() {
    if (!state.img) return;
    renderStats();
    renderSelectors();
    renderChannelAudit();
    renderCanvas();
  }

  /* ---------- controls ---------- */
  els.exposure.addEventListener("input", () => {
    state.view.exposure = parseFloat(els.exposure.value);
    els.exposureValue.textContent = `${state.view.exposure.toFixed(1)} EV`;
    renderCanvas();
  });
  els.layerSelect.addEventListener("change", () => {
    state.view.layer = els.layerSelect.value;
    invalidateCache();
    renderSelectors();
    renderCanvas();
  });
  els.channelSelect.addEventListener("change", () => {
    state.view.channel = els.channelSelect.value;
    renderCanvas();
  });
  document.querySelectorAll('input[name="viewmode"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      state.view.mode = radio.value;
      els.channelSelect.disabled = state.view.mode !== "single";
      renderCanvas();
    });
  });
  els.subnormalToggle.addEventListener("change", () => {
    state.view.showSubnormal = els.subnormalToggle.checked;
    renderCanvas();
  });

  /* ---------- repair ---------- */
  els.repairChannel.addEventListener("click", () => doRepair([state.view.channel]));
  els.repairAll.addEventListener("click", () => doRepair(state.img.header.channels.map((c) => c.name)));
  els.resetRepairs.addEventListener("click", () => {
    if (!state.img || !state.img.repairSnapshot) { toast("没有可还原的修复"); return; }
    EXR.resetRepairs(state.img);
    state.repairLog = [];
    invalidateCache();
    renderAll();
    toast("已还原到修复前快照");
  });

  async function doRepair(channelNames) {
    if (state.busy) return;
    state.busy = true;
    setButtonsDisabled(true);
    try {
      let total = 0;
      for (const name of channelNames) {
        const reps = EXR.repairChannel(state.img, name);
        for (const r of reps) state.repairLog.push({ channel: name, ...r });
        total += reps.length;
      }
      invalidateCache();
      renderAll();
      toast(total ? `已修复 ${total} 个 NaN/Inf（4 邻有限均值，原快照保留）` : "所选通道没有需要修复的 NaN/Inf", total ? "ok" : "info");
    } finally {
      state.busy = false;
      setButtonsDisabled(false);
    }
  }
  function setButtonsDisabled(on) {
    [els.repairChannel, els.repairAll, els.resetRepairs, els.expNone, els.expRle, els.expZips, els.expJson].forEach((b) => { b.disabled = on; });
  }

  /* ---------- export ---------- */
  async function exportEXR(compression, label) {
    if (state.busy) return;
    state.busy = true;
    setButtonsDisabled(true);
    try {
      const t0 = performance.now();
      const { bytes, chunkModes } = await EXR.writeEXR(state.img, { compression });
      state.lastModes = chunkModes;
      const base = state.fileName.replace(/\.exr$/i, "");
      const suffix = ["none", "rle", "zips"][compression];
      download(bytes, `${base}.repaired.${suffix}.exr`, "application/x-exr");
      toast(`${label} 导出完成，${formatBytes(bytes.length)}，用时 ${(performance.now() - t0).toFixed(0)} ms`, "ok");
    } catch (e) {
      showError(`导出失败：${e.message}`);
    } finally {
      state.busy = false;
      setButtonsDisabled(false);
    }
  }
  els.expNone.addEventListener("click", () => exportEXR(EXR.COMP.NONE, "NONE"));
  els.expRle.addEventListener("click", () => exportEXR(EXR.COMP.RLE, "RLE"));
  els.expZips.addEventListener("click", () => exportEXR(EXR.COMP.ZIPS, "ZIPS"));

  function buildJSON() {
    const img = state.img;
    const h = img.header;
    return {
      file: state.fileName,
      generatedAt: new Date().toISOString(),
      magic: "0x01312f76",
      versionField: h.versionField,
      compression: EXR.COMP_NAME[h.compression],
      lineOrder: "INCREASING_Y",
      dataWindow: h.dataWindow,
      displayWindow: h.displayWindow,
      width: h.width,
      height: h.height,
      chunkCount: img.layout.numChunks,
      linesPerChunk: img.layout.linesPerChunk,
      chunkModes: img.chunkModes,
      totals: img.audit.totals,
      channels: img.audit.channels,
      corruptChunks: img.corrupt,
      repairs: state.repairLog,
      exportCompressionModes: state.lastModes,
    };
  }
  els.expJson.addEventListener("click", () => {
    const text = JSON.stringify(buildJSON(), null, 2);
    els.jsonPre.textContent = text;
    els.jsonPanel.hidden = false;
    els.jsonPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    const blob = new Blob([text], { type: "application/json" });
    const base = state.fileName.replace(/\.exr$/i, "");
    download(blob, `${base}.audit.json`, "application/json");
    toast("审计 JSON 已在下方生成并尝试下载", "ok");
  });
  els.copyJson.addEventListener("click", async () => {
    const text = JSON.stringify(buildJSON(), null, 2);
    els.jsonPre.textContent = text;
    els.jsonPanel.hidden = false;
    try {
      await navigator.clipboard.writeText(text);
      toast("审计 JSON 已复制到剪贴板", "ok");
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast("已选中 JSON，请手动复制");
    }
  });

  function download(content, name, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /* ---------- canvas inspector ---------- */
  els.view.addEventListener("pointermove", (e) => {
    const img = state.img;
    if (!img) return;
    const rect = els.view.getBoundingClientRect();
    const px = Math.max(0, Math.min(img.header.width - 1, Math.floor(((e.clientX - rect.left) / rect.width) * img.header.width)));
    const py = Math.max(0, Math.min(img.header.height - 1, Math.floor(((e.clientY - rect.top) / rect.height) * img.header.height)));
    const x = img.header.dataWindow.xMin + px;
    const y = img.header.dataWindow.yMin + py;
    const inCorrupt = img.corrupt.some((c) => y >= c.y0 && y <= c.y1);
    const lines = [
      `<div class="inspector-head">数据坐标 <span class="mono">(${x}, ${y})</span>${inCorrupt ? ` <span class="crit-pill">坏块行</span>` : ""}</div>`,
    ];
    for (const ch of img.header.channels) {
      const s = EXR.getSampleRaw(img, ch.name, x, y);
      if (!s) { lines.push(`<div class="inspector-row dim"><span class="mono">${escapeHtml(ch.name)}</span><span>采样格点跳过</span></div>`); continue; }
      const bits = "0x" + (s.bits >>> 0).toString(16).padStart(s.kind === "half" ? 4 : 8, "0");
      const cls = s.kind === "half" ? EXR.classifyHalf(s.bits)
        : Number.isNaN(s.value) ? "nan" : !Number.isFinite(s.value) ? "inf" : "normal";
      const clsLabel = { subnormal: "次正规", nan: "NaN", inf: "Inf", normal: "正规", zero: "零" }[cls] || "";
      lines.push(`<div class="inspector-row"><span class="mono">${escapeHtml(ch.name)}</span>
        <span class="num">${fmtNum(s.value)}</span><span class="mono dim">${bits}</span>
        ${clsLabel !== "正规" && clsLabel !== "零" ? `<span class="${cls === "nan" || cls === "inf" ? "crit-pill" : "warn-pill"}">${clsLabel}</span>` : ""}</div>`);
    }
    els.inspector.innerHTML = lines.join("");
  });
  els.view.addEventListener("pointerleave", () => {
    els.inspector.innerHTML = `<span class="dim">将指针移到图像上查看各通道数值与位模式。</span>`;
  });

  /* ---------- theme ---------- */
  els.themeToggle.addEventListener("click", () => {
    const cur = document.documentElement.dataset.theme || "system";
    const next = cur === "dark" ? "light" : cur === "light" ? "" : "dark";
    if (next) document.documentElement.dataset.theme = next;
    else delete document.documentElement.dataset.theme;
    els.themeToggle.textContent = next === "dark" ? "◐ 浅色" : next === "light" ? "◑ 深色" : "◐ 系统";
    try { localStorage.setItem("exr-lab-theme", next); } catch (_) {}
  });
  try {
    const saved = localStorage.getItem("exr-lab-theme");
    if (saved === "dark" || saved === "light") document.documentElement.dataset.theme = saved;
  } catch (_) {}

  /* ---------- utils ---------- */
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* ---------- boot: load the RLE sample so first frame is a working tool ---------- */
  loadBytes(b64ToBytes(SAMPLES["half_rle_demo.exr"]), "half_rle_demo.exr");
})();
