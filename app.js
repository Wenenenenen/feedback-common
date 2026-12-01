/*
 * app.js — KFR1 关键帧压包工作台 前端交互层
 * 依赖 kfr-engine.js 暴露的 window.KFREngine；无任何第三方库。
 */
(function () {
  'use strict';
  const K = window.KFREngine;
  const $ = (id) => document.getElementById(id);

  const COLORS = {
    orig: '#338ced', origSoft: 'rgba(51,140,237,0.16)',
    dec: '#00a888', decSoft: 'rgba(0,168,136,0.16)',
    hold: '#9887ef', holdSoft: 'rgba(152,135,239,0.16)',
    lin: '#e76624', linSoft: 'rgba(231,102,36,0.16)',
    ink: '#efefef', ink2: '#9c9c9c', ink3: '#6f6f6f',
    grid: '#303030', axis: '#474747',
    warning: '#fbb315', critical: '#eb6263', criticalSoft: 'rgba(235,98,99,0.14)',
    good: '#0aac23',
  };

  // ---------------------------------------------------------------------------
  // 全局状态
  // ---------------------------------------------------------------------------
  const S = {
    ds: null,            // 当前原始姿势数据集
    prof: null,          // 误差画像缓存
    profilePromise: null,
    loadSeq: 0,
    runSeq: 0,
    plan: null,          // 最近一次 plan 视图求解结果
    // 重开压包相关
    pkg: null,
    pkgBytes: null,
    pkgErrors: null,     // 与当前 ds 比对的误差
    pkgDs: null,         // 无匹配原始 JSON 时的包内姿势
    pkgRotMismatch: false,
    activeSource: 'none', // 'plan' | 'package' | 'none'
    frame: 0,
    playing: false,
    rafId: 0,
    lastTs: 0,
    acc: 0,
    selectedBone: null,
    hoverBone: null,
    tlHover: null,
    viewMode: 'overlay',
    tol: 1,
    locks: new Set(),
    lastPackageError: null,
    lastWallMs: null,
    cam: { zoom: 1, ox: 0, oy: 0 }, // 舞台用户相机：相对全局适配的缩放与屏幕平移
  };

  const els = {};
  ['jsonFile', 'kfrFile', 'jsonDrop', 'btnLoadSample', 'sourceInfo',
    'tolInput', 'lockedInput', 'btnClearLocks', 'btnLockCurrent', 'btnCompress',
    'progressWrap', 'progressBar', 'progressText', 'computeStatus',
    'btnDownload', 'btnOpenKfr', 'errorBanner', 'errorTitle', 'errorMsg', 'btnDismissError',
    'noticeBanner', 'noticeMsg',
    'statBytes', 'statSegs', 'statWorst', 'statMs',
    'pillSource', 'pillFrames', 'pillBytes', 'pillTime',
    'viewMode', 'btnPrev', 'btnPlay', 'playIcon', 'btnNext', 'frameNum', 'frameTotal', 'speedSel',
    'canvasWrap', 'stageCanvas', 'canvasEmpty', 'hoverBone',
    'scrub', 'timelineCanvas', 'bonePanel', 'boneChart', 'segTable', 'segCountHint'].forEach(id => {
    els[id] = $(id);
  });

  const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function arraysEqual(a, b) { return a.length === b.length && a.every((v, i) => v === b[i]); }

  // ---------------------------------------------------------------------------
  // 画布基础
  // ---------------------------------------------------------------------------
  function fitCanvas(cv) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth || cv.width;
    const h = cv.clientHeight || cv.height;
    const pw = Math.max(1, Math.round(w * dpr));
    const ph = Math.max(1, Math.round(h * dpr));
    if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  // ---------------------------------------------------------------------------
  // 当前视图抽象（plan 与重开包统一）
  // ---------------------------------------------------------------------------
  function currentView() {
    if (S.activeSource === 'package' && S.pkg) {
      const p = S.pkg;
      if (S.pkgErrors) {
        return {
          kind: 'package-compare', N: p.N, B: p.B, parents: p.parents,
          origW: S.ds.W, decW: S.pkgErrors.Wdec, wer: S.pkgErrors.wer,
          frameMax: S.pkgErrors.frameMax, boneMax: S.pkgErrors.boneMax,
          boneMaxFrame: S.pkgErrors.boneMaxFrame,
          segments: p.segments.map(s => ({ a: s.a, b: s.b, L: s.L, mode: s.mode })),
          keyframes: [0].concat(p.segments.map(s => s.b)),
          tol: S.tol, locks: Array.from(S.locks),
          bytes: S.pkgBytes,
        };
      }
      const d = S.pkgDs;
      const zero = new Int32Array(d.N);
      return {
        kind: 'package-only', N: d.N, B: d.B, parents: d.parents,
        origW: d.W, decW: d.W, wer: null,
        frameMax: zero, boneMax: new Int32Array(d.B), boneMaxFrame: new Int32Array(d.B),
        segments: p.segments.map(s => ({ a: s.a, b: s.b, L: s.L, mode: s.mode })),
        keyframes: [0].concat(p.segments.map(s => s.b)),
        tol: null, locks: [], bytes: S.pkgBytes,
      };
    }
    if (S.activeSource === 'plan' && S.plan && S.ds) {
      const p = S.plan;
      return {
        kind: 'plan', N: p.N, B: p.B, parents: S.ds.parents,
        origW: S.ds.W, decW: p.Wdec, wer: p.wer,
        frameMax: p.frameMax, boneMax: p.boneMax, boneMaxFrame: p.boneMaxFrame,
        segments: p.segments, keyframes: p.keyframes,
        tol: p.tolerance, locks: p.locked, bytes: p.bytes,
      };
    }
    return null;
  }

  function activeBytes() {
    if (S.activeSource === 'package') return S.pkgBytes;
    if (S.activeSource === 'plan' && S.plan) return S.plan.bytes;
    return null;
  }

  // ---------------------------------------------------------------------------
  // 状态条 / 横幅
  // ---------------------------------------------------------------------------
  function setPill(el, text, kind) { el.textContent = text; el.dataset.kind = kind || 'muted'; }
  function setStatus(text, kind) {
    els.computeStatus.textContent = text;
    els.computeStatus.className = 'compute-status' + (kind ? ' ' + kind : '');
  }
  function showErrorBanner(err, context) {
    S.lastPackageError = err;
    els.errorTitle.textContent = context ? `压包解析失败 · ${context}` : '压包解析失败';
    const hex = err.hex ? `\n附近字节：${err.hex}` : '';
    els.errorMsg.textContent =
      `字节偏移 ${err.offset}（文件第 ${err.byteNumber} 字节）\n${err.message}${hex}\n` +
      `已保留当前预览，未替换画布中的姿势。`;
    els.errorBanner.hidden = false;
  }
  function hideErrorBanner() { els.errorBanner.hidden = true; S.lastPackageError = null; }
  function showNotice(html) { els.noticeMsg.innerHTML = html; els.noticeBanner.hidden = false; }
  function hideNotice() { els.noticeBanner.hidden = true; }

  // ---------------------------------------------------------------------------
  // 参数读取与求解流水线
  // ---------------------------------------------------------------------------
  function readParams() {
    const tolRaw = els.tolInput.value.trim();
    const tol = Number(tolRaw);
    if (tolRaw === '' || !Number.isInteger(tol) || tol < 0) {
      return { ok: false, error: '误差限值必须是非负整数' };
    }
    const N = S.ds ? S.ds.N : 0;
    const tokens = els.lockedInput.value.split(/[,，\s]+/).filter(Boolean);
    const locks = [];
    for (const tok of tokens) {
      const f = Number(tok);
      if (!Number.isInteger(f) || f < 0 || f >= N) {
        return { ok: false, error: `锁帧编号「${tok}」无效：应为 0..${N - 1} 的整数` };
      }
      if (!locks.includes(f)) locks.push(f);
    }
    locks.sort((a, b) => a - b);
    return { ok: true, tol, locks };
  }

  let debounceTimer = null;
  function scheduleSolve() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { void requestSolve(); }, 160);
  }

  async function requestSolve() {
    if (!S.ds) return;
    const params = readParams();
    if (!params.ok) { setStatus(params.error, 'err'); els.tolInput.setAttribute('aria-invalid', params.error.includes('误差') ? 'true' : 'false'); return; }
    els.tolInput.removeAttribute('aria-invalid');
    if (!S.prof) {
      setStatus('分段误差画像构建中，完成后自动按当前参数求解…');
      if (S.profilePromise) { try { await S.profilePromise; } catch (e) { return; } }
    }
    return doSolve(params);
  }

  async function doSolve(params) {
    if (!S.prof) return;
    const seq = ++S.runSeq;
    const wall0 = performance.now();
    setStatus('正在求字节最优分段（DP + 字典序破平）…');
    await nextFrame();
    let plan;
    try {
      plan = K.solveWithProfile(S.ds, S.prof, params.tol, params.locks);
    } catch (e) {
      setStatus('求解失败：' + (e.message || e), 'err');
      return;
    }
    if (seq !== S.runSeq) return; // 已有更新的一次求解
    S.lastWallMs = performance.now() - wall0;
    S.plan = plan;
    S.activeSource = 'plan';
    S.pkg = null; S.pkgBytes = null; S.pkgErrors = null; S.pkgDs = null;
    S.tol = params.tol;
    S.locks = new Set(params.locks);
    els.lockedInput.value = plan.locked.join(', ');
    els.canvasEmpty.hidden = true;
    els.btnDownload.disabled = false;
    syncChrome();
    renderStatic();
    renderFrame();
    const worst = Math.max.apply(null, plan.frameMax);
    setStatus(`完成：${plan.segments.length} 段 · ${plan.size} 字节 · 最大世界误差 ${worst}/${plan.tolerance} · 改参求解 ${plan.solveMs.toFixed(1)} ms（墙钟 ${S.lastWallMs.toFixed(1)} ms）`,
      worst <= plan.tolerance ? 'ok' : 'err');
  }

  async function loadJsonObject(obj, name) {
    hideErrorBanner(); hideNotice();
    let ds;
    try {
      ds = K.parsePoseInput(obj, name);
    } catch (e) {
      setStatus('JSON 导入失败：' + e.message, 'err');
      els.canvasEmpty.hidden = false;
      els.canvasEmpty.querySelector('p').textContent = '姿势数据无法解析';
      els.canvasEmpty.querySelectorAll('p')[1].textContent = e.message;
      return false;
    }
    const loadSeq = ++S.loadSeq;
    S.ds = ds; S.prof = null; S.plan = null;
    S.pkg = null; S.pkgBytes = null; S.pkgErrors = null; S.pkgDs = null;
    S.activeSource = 'plan';
    S.frame = 0; S.selectedBone = null; S.hoverBone = null;
    S.cam = { zoom: 1, ox: 0, oy: 0 };
    S.tol = ds.toleranceDefault;
    S.locks = new Set(ds.lockedDefault);
    els.tolInput.value = String(ds.toleranceDefault);
    els.lockedInput.value = ds.lockedDefault.join(', ');
    els.sourceInfo.innerHTML = `已载入 <b>${escapeHtml(name)}</b> · ${ds.N} 帧 × ${ds.B} 骨 · 默认限值 ${ds.toleranceDefault} · 默认锁帧 [${ds.lockedDefault.join(', ') || '无'}]`;
    setPill(els.pillSource, name.length > 22 ? name.slice(0, 21) + '…' : name, 'info');
    setPill(els.pillFrames, `${ds.N} 帧 · ${ds.B} 骨`, 'info');
    setPill(els.pillBytes, '— B', 'muted');
    setPill(els.pillTime, '画像中…', 'muted');
    els.btnCompress.disabled = false;
    els.btnDownload.disabled = true;
    els.frameTotal.textContent = String(ds.N - 1);
    els.frameNum.value = '0';
    els.scrub.max = String(ds.N - 1);
    els.scrub.value = '0';
    updateScrubFill();
    els.canvasEmpty.hidden = false;
    els.canvasEmpty.querySelector('p').textContent = `已载入 ${ds.N} 帧 × ${ds.B} 骨，正在构建分段误差画像…`;
    els.canvasEmpty.querySelectorAll('p')[1].textContent = '画像只需一次；之后修改误差或锁帧可瞬时重算';
    renderStatic();
    renderBonePanel(); renderBoneChart();

    els.progressWrap.hidden = false;
    els.progressBar.style.width = '0%';
    els.progressText.textContent = '正在构建分段误差画像… 0%';
    setStatus('正在逐候选段计算世界误差画像…');
    S.profilePromise = K.buildProfileAsync(ds, (p) => {
      if (loadSeq !== S.loadSeq) return;
      const pct = Math.round(p * 100);
      els.progressBar.style.width = pct + '%';
      els.progressText.textContent = `正在构建分段误差画像… ${pct}%`;
    });
    try {
      const prof = await S.profilePromise;
      if (loadSeq !== S.loadSeq) return true;
      S.prof = prof;
      els.progressWrap.hidden = true;
      await doSolve(readParamsSafe());
      return true;
    } catch (e) {
      if (loadSeq === S.loadSeq) {
        els.progressWrap.hidden = true;
        setStatus('画像构建失败：' + (e.message || e), 'err');
      }
      return false;
    }
  }

  function readParamsSafe() {
    const p = readParams();
    return p.ok ? p : { tol: S.tol, locks: Array.from(S.locks).sort((a, b) => a - b) };
  }

  // ---------------------------------------------------------------------------
  // KFR1 打开 / 下载
  // ---------------------------------------------------------------------------
  function openKFRBytes(bytes, name) {
    const res = K.decodeKFR1(bytes);
    if (!res.ok) {
      showErrorBanner(res.error, name);
      // 关键：不触碰 S.plan / 当前视图，旧预览原样保留
      return { ok: false, error: res.error };
    }
    hideErrorBanner();
    S.pkg = res;
    S.pkgBytes = bytes;
    S.lastPackageError = null;
    const rotOrig = (ds) => {
      const out = new Uint8Array(ds.N * ds.B);
      for (let t = 0; t < ds.N; t++) for (let b = 0; b < ds.B; b++) out[t * ds.B + b] = ds.loc[(t * ds.B + b) * 3 + 2] & 0xff;
      return out;
    };
    if (S.ds && S.ds.N === res.N && S.ds.B === res.B && arraysEqual(S.ds.parents, res.parents)) {
      S.pkgErrors = K.computeWorldErrors(S.ds, res.dec);
      const ro = rotOrig(S.ds);
      S.pkgRotMismatch = ro.some((v, i) => v !== res.rot[i]);
      S.pkgDs = null;
      S.activeSource = 'package';
      const worst = Math.max.apply(null, S.pkgErrors.frameMax);
      showNotice(`已重新打开 <b>${escapeHtml(name || '压包')}</b>：${res.N} 帧 / ${res.B} 骨 / ${res.segments.length} 段 / ${bytes.length} 字节，已与当前原始姿势逐帧比对（最大世界误差 ${worst}）。` +
        (S.pkgRotMismatch ? ' ⚠ 包内旋转与当前 JSON 不一致，误差比对仅供参考。' : ''));
    } else {
      S.pkgErrors = null;
      S.pkgDs = K.dsFromDecoded(res, name || 'reopened.kfr1');
      S.pkgRotMismatch = false;
      S.activeSource = 'package';
      showNotice(`已重新打开 <b>${escapeHtml(name || '压包')}</b>：${res.N} 帧 / ${res.B} 骨 / ${res.segments.length} 段 / ${bytes.length} 字节。当前没有结构匹配的原始 JSON，仅展示解码姿势；导入对应 JSON 后即可比对误差与点骨。`);
    }
    S.frame = clamp(S.frame, 0, res.N - 1);
    S.selectedBone = null;
    els.canvasEmpty.hidden = true;
    els.btnDownload.disabled = false;
    els.scrub.max = String(res.N - 1);
    els.frameTotal.textContent = String(res.N - 1);
    syncChrome();
    renderStatic();
    renderFrame();
    renderBonePanel();
    renderBoneChart();
    return { ok: true, pkg: res };
  }

  function doDownload() {
    const bytes = activeBytes();
    if (!bytes) return;
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pose-key-budget.kfr1';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // ---------------------------------------------------------------------------
  // Chrome 同步（ pills / 统计 / 滑杆）
  // ---------------------------------------------------------------------------
  function syncChrome() {
    const v = currentView();
    if (!v) return;
    setPill(els.pillFrames, `${v.N} 帧 · ${v.B} 骨`, 'info');
    const bytes = activeBytes();
    if (bytes) setPill(els.pillBytes, `${bytes.length} B`, v.kind === 'plan' ? 'ok' : 'info');
    if (v.kind === 'plan' && S.plan) {
      setPill(els.pillTime, `求解 ${S.plan.solveMs.toFixed(1)} ms`, 'ok');
      els.statBytes.textContent = String(S.plan.size);
      els.statSegs.textContent = `${S.plan.segments.length} 段 / ${S.plan.keyframes.length} 关键帧`;
      const worst = Math.max.apply(null, S.plan.frameMax);
      els.statWorst.textContent = `${worst}（限 ${S.plan.tolerance}）`;
      els.statWorst.className = worst <= S.plan.tolerance ? 'good' : 'bad';
      els.statMs.textContent = `${S.plan.solveMs.toFixed(1)} ms`;
    } else if (v.kind === 'package-compare' || v.kind === 'package-only') {
      setPill(els.pillTime, '重开解码', 'info');
      els.statBytes.textContent = bytes ? String(bytes.length) : '—';
      els.statSegs.textContent = `${v.segments.length} 段 / ${v.keyframes.length} 关键帧`;
      const worst = v.frameMax ? Math.max.apply(null, v.frameMax) : 0;
      if (v.tol == null) { els.statWorst.textContent = '无原始对比'; els.statWorst.className = ''; }
      else { els.statWorst.textContent = `${worst}（限 ${v.tol}）`; els.statWorst.className = worst <= v.tol ? 'good' : 'bad'; }
      els.statMs.textContent = '—';
    }
    els.frameTotal.textContent = String(v.N - 1);
    els.scrub.max = String(v.N - 1);
    els.frameNum.max = String(v.N - 1);
    setFrame(S.frame, true);
  }

  function updateScrubFill() {
    const max = Number(els.scrub.max) || 0;
    const pct = max > 0 ? (Number(els.scrub.value) / max) * 100 : 0;
    els.scrub.style.setProperty('--fill', pct + '%');
  }

  function setFrame(f, silent) {
    const v = currentView();
    const N = v ? v.N : (S.ds ? S.ds.N : 0);
    S.frame = clamp(Math.round(f) || 0, 0, Math.max(0, N - 1));
    els.scrub.value = String(S.frame);
    els.frameNum.value = String(S.frame);
    updateScrubFill();
    if (!silent) renderFrame();
  }

  // ---------------------------------------------------------------------------
  // 舞台骨骼渲染 + 点选
  // ---------------------------------------------------------------------------
  let stageView = null; // 坐标变换（供命中测试）

  function computeStageTransform(v, w, h) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const scan = (W) => {
      for (let i = 0; i < W.length; i += 2) {
        const x = W[i], y = W[i + 1];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    };
    scan(v.origW); scan(v.decW);
    if (!isFinite(minX)) { minX = -10; maxX = 10; minY = -10; maxY = 10; }
    const pad = 54;
    const sx = Math.max(1, maxX - minX), sy = Math.max(1, maxY - minY);
    const k = Math.min((w - pad * 2) / sx, (h - pad * 2) / sy);
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    return { k, cx, cy, w, h, minX, maxX, minY, maxY };
  }
  /** 基础适配 + 用户相机（缩放/平移）后的有效变换。 */
  function effectiveStageTransform(v, w, h) {
    const t0 = computeStageTransform(v, w, h);
    return { ...t0, k: t0.k * S.cam.zoom, ox: S.cam.ox, oy: S.cam.oy };
  }
  function toScreen(t, wx, wy) {
    return [t.w / 2 + (wx - t.cx) * t.k + (t.ox || 0),
            t.h / 2 - (wy - t.cy) * t.k + (t.oy || 0)];
  }
  function toWorld(t, x, y) {
    return [t.cx + (x - t.w / 2 - (t.ox || 0)) / t.k,
            t.cy - (y - t.h / 2 - (t.oy || 0)) / t.k];
  }
  /** 以屏幕点 (x,y) 为锚缩放 f 倍（保持锚点下的世界点不动）。 */
  function zoomStageAt(x, y, f) {
    const t = stageView;
    if (!t) return;
    const v = currentView(); if (!v) return;
    const [wx, wy] = toWorld(t, x, y);
    const newZoom = clamp(S.cam.zoom * f, 0.25, 80);
    const fReal = newZoom / S.cam.zoom;
    S.cam.zoom = newZoom;
    const k2 = t.k * fReal;
    S.cam.ox = x - t.w / 2 - (wx - t.cx) * k2;
    S.cam.oy = y - t.h / 2 + (wy - t.cy) * k2;
    renderStageFrame();
  }
  function resetStageCam() { S.cam = { zoom: 1, ox: 0, oy: 0 }; renderStageFrame(); }

  function drawSkeleton(ctx, v, W, t, style) {
    const { N, B, parents } = v;
    const fi = S.frame;
    const base = fi * B;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // 骨段：父骨点 -> 本骨点
    for (let b = 0; b < B; b++) {
      const oi = (base + b) * 2;
      const [x, y] = toScreen(t, W[oi], W[oi + 1]);
      const pa = parents[b];
      ctx.beginPath();
      if (pa === -1) { ctx.moveTo(x, y); }
      else {
        const pi = (base + pa) * 2;
        const [px, py] = toScreen(t, W[pi], W[pi + 1]);
        ctx.moveTo(px, py); ctx.lineTo(x, y);
      }
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = style.width;
      if (style.dash) ctx.setLineDash(style.dash); else ctx.setLineDash([]);
      ctx.globalAlpha = style.alpha == null ? 1 : style.alpha;
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    // 关节点
    for (let b = 0; b < B; b++) {
      const oi = (base + b) * 2;
      const [x, y] = toScreen(t, W[oi], W[oi + 1]);
      ctx.beginPath();
      ctx.arc(x, y, style.jointR, 0, Math.PI * 2);
      if (style.jointFill) { ctx.fillStyle = style.jointFill; ctx.fill(); }
      ctx.strokeStyle = style.jointStroke;
      ctx.lineWidth = style.jointWidth || 1.5;
      ctx.stroke();
    }
  }

  function renderStageFrame() {
    const cv = els.stageCanvas;
    const { ctx, w, h } = fitCanvas(cv);
    ctx.clearRect(0, 0, w, h);
    const v = currentView();
    if (!v) { stageView = null; return; }
    const t = effectiveStageTransform(v, w, h);
    stageView = t;
    const fi = S.frame;

    // 原点十字（若在视野内）
    {
      const [ox, oy] = toScreen(t, 0, 0);
      if (ox > 0 && ox < w && oy > 0 && oy < h) {
        ctx.strokeStyle = 'rgba(255,255,255,0.10)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(ox, 0); ctx.lineTo(ox, h); ctx.moveTo(0, oy); ctx.lineTo(w, oy); ctx.stroke();
      }
    }

    const showOrig = S.viewMode !== 'decoded';
    const showDec = S.viewMode !== 'original';

    // 误差连线（原始点 -> 解码点），先画在骨架下层
    if (showOrig && showDec && v.wer) {
      const base = fi * v.B;
      for (let b = 0; b < v.B; b++) {
        const oi = (base + b) * 2;
        const ex = v.wer[oi], ey = v.wer[oi + 1];
        if (ex === 0 && ey === 0) continue;
        const [ox, oy] = toScreen(t, v.origW[oi], v.origW[oi + 1]);
        const [dx, dy] = toScreen(t, v.decW[oi], v.decW[oi + 1]);
        const over = Math.max(Math.abs(ex), Math.abs(ey)) > v.tol;
        ctx.strokeStyle = over ? COLORS.critical : 'rgba(235,98,99,0.55)';
        ctx.lineWidth = over ? 2 : 1.2;
        ctx.setLineDash([3, 3]);
        ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(dx, dy); ctx.stroke();
        ctx.setLineDash([]);
        if (over) {
          ctx.beginPath(); ctx.arc(dx, dy, 7, 0, Math.PI * 2);
          ctx.strokeStyle = COLORS.critical; ctx.lineWidth = 2; ctx.stroke();
        }
      }
    }

    if (showOrig) {
      drawSkeleton(ctx, v, v.origW, t, {
        stroke: COLORS.orig, width: 1.6, dash: [6, 4], alpha: 0.9,
        jointR: 3, jointFill: 'rgba(11,11,11,0.85)', jointStroke: COLORS.orig, jointWidth: 1.6,
      });
    }
    if (showDec) {
      drawSkeleton(ctx, v, v.decW, t, {
        stroke: COLORS.dec, width: 2.6, dash: [], alpha: 0.96,
        jointR: 3.4, jointFill: COLORS.dec, jointStroke: '#06281f', jointWidth: 1.2,
      });
    }

    // 选中 / 悬停骨高亮
    const highlightBone = S.selectedBone != null ? S.selectedBone : S.hoverBone;
    if (highlightBone != null && highlightBone < v.B) {
      const W = showDec ? v.decW : v.origW;
      const base = fi * v.B;
      const oi = (base + highlightBone) * 2;
      const [x, y] = toScreen(t, W[oi], W[oi + 1]);
      const pa = v.parents[highlightBone];
      if (pa !== -1) {
        const pi = (base + pa) * 2;
        const [px, py] = toScreen(t, W[pi], W[pi + 1]);
        ctx.strokeStyle = COLORS.warning; ctx.lineWidth = 4; ctx.globalAlpha = 0.85;
        ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(x, y); ctx.stroke();
        ctx.globalAlpha = 1;
      }
      ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.strokeStyle = COLORS.warning; ctx.lineWidth = 2.2; ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.warning; ctx.fill();
    }

    // 帧信息角标
    drawStageBadge(ctx, w, h, v);
  }

  function drawStageBadge(ctx, w, h, v) {
    const locked = v.locks.includes(S.frame);
    const lines = [];
    lines.push(`帧 ${S.frame} / ${v.N - 1}`);
    if (locked) lines.push('🔒 锁帧 · 两轴世界点完全一致');
    ctx.font = '600 12px ui-monospace, Menlo, Consolas, monospace';
    const pad = 10, lh = 17;
    const bw = Math.max(...lines.map(l => ctx.measureText(l).width)) + pad * 2;
    const bh = lines.length * lh + pad - 4;
    const x = w - bw - 12, y = 12;
    ctx.beginPath();
    roundRect(ctx, x, y, bw, bh, 9);
    ctx.fillStyle = 'rgba(11,11,11,0.72)'; ctx.fill();
    ctx.strokeStyle = locked ? 'rgba(251,179,21,0.6)' : 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 1; ctx.stroke();
    lines.forEach((l, i) => {
      ctx.fillStyle = i === 0 ? COLORS.ink : COLORS.warning;
      ctx.textBaseline = 'top';
      ctx.fillText(l, x + pad, y + 8 + i * lh);
    });
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function stageEventPos(e) {
    const r = els.stageCanvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function pickBone(e) {
    const v = currentView();
    if (!v || !stageView) return null;
    const { x, y } = stageEventPos(e);
    const t = stageView;
    const W = S.viewMode === 'original' ? v.origW : v.decW;
    const base = S.frame * v.B;
    let best = null, bestD = 12;
    for (let b = 0; b < v.B; b++) {
      const oi = (base + b) * 2;
      const [jx, jy] = toScreen(t, W[oi], W[oi + 1]);
      const d = Math.hypot(jx - x, jy - y);
      if (d < bestD) { bestD = d; best = b; }
    }
    if (best != null) return best;
    // 骨段距离
    bestD = 9;
    for (let b = 0; b < v.B; b++) {
      const pa = v.parents[b];
      if (pa === -1) continue;
      const oi = (base + b) * 2, pi = (base + pa) * 2;
      const [x1, y1] = toScreen(t, W[pi], W[pi + 1]);
      const [x2, y2] = toScreen(t, W[oi], W[oi + 1]);
      const d = distToSeg(x, y, x1, y1, x2, y2);
      if (d < bestD) { bestD = d; best = b; }
    }
    return best;
  }

  function distToSeg(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;
    let u = ((px - x1) * dx + (py - y1) * dy) / len2;
    u = clamp(u, 0, 1);
    return Math.hypot(px - (x1 + u * dx), py - (y1 + u * dy));
  }

  // ---------------------------------------------------------------------------
  // 时间轴渲染与交互
  // ---------------------------------------------------------------------------
  const TL = { padL: 48, padR: 14, bandY: 12, bandH: 30, errY: 56, errH: 56, lockY: 124, lockH: 20, axisY: 150 };

  function tlX(v, f, w) {
    const plotW = w - TL.padL - TL.padR;
    if (v.N <= 1) return TL.padL + plotW / 2;
    return TL.padL + (f / (v.N - 1)) * plotW;
  }
  function tlFrameFromX(v, x, w) {
    const plotW = w - TL.padL - TL.padR;
    return clamp(Math.round(((x - TL.padL) / plotW) * (v.N - 1)), 0, v.N - 1);
  }
  function tlLaneAt(y) {
    if (y >= TL.lockY - 6 && y <= TL.lockY + TL.lockH + 6) return 'lock';
    if (y >= TL.errY - 4 && y <= TL.errY + TL.errH + 4) return 'error';
    if (y >= TL.bandY - 4 && y <= TL.bandY + TL.bandH + 4) return 'band';
    return null;
  }

  function renderTimeline() {
    const cv = els.timelineCanvas;
    const { ctx, w, h } = fitCanvas(cv);
    ctx.clearRect(0, 0, w, h);
    const v = currentView();
    // 泳道标签
    ctx.font = '600 10px var(--sans), system-ui, sans-serif';
    ctx.fillStyle = COLORS.ink2;
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText('分段', 8, TL.bandY + TL.bandH / 2);
    ctx.fillText('误差', 8, TL.errY + TL.errH / 2);
    ctx.fillText('锁帧', 8, TL.lockY + TL.lockH / 2);
    if (!v) {
      ctx.fillStyle = COLORS.ink3; ctx.font = '12px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText('载入数据后显示分段 / 误差曲线 / 锁帧', w / 2, h / 2);
      return;
    }

    const x0 = TL.padL, x1 = w - TL.padR;
    // 分段泳道轨道
    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    roundRectPath(ctx, x0, TL.bandY, x1 - x0, TL.bandH, 6); ctx.fill();

    for (const s of v.segments) {
      const a = tlX(v, s.a, w), b = tlX(v, s.b, w);
      const pw = b - a;
      if (pw <= 0) continue;
      const hold = s.mode === 0;
      // 填充按真实像素宽度平铺，相邻段恰好共边，不会叠加增亮
      ctx.fillStyle = hold ? COLORS.holdSoft : COLORS.linSoft;
      ctx.fillRect(a, TL.bandY + 1, pw, TL.bandH - 2);
      if (pw >= 4) {
        ctx.strokeStyle = hold ? 'rgba(152,135,239,0.8)' : 'rgba(231,102,36,0.8)';
        ctx.lineWidth = 1;
        ctx.strokeRect(a + 0.5, TL.bandY + 1.5, Math.max(0.5, pw - 1), TL.bandH - 3);
      }
      if (pw >= 30) {
        ctx.fillStyle = hold ? '#cfc6ff' : '#ffc3a3';
        ctx.font = '600 10px system-ui, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(hold ? '保持' : '线性', (a + b) / 2, TL.bandY + TL.bandH / 2);
      }
    }
    // 关键帧刻度：密集时降低不透明度与线宽，避免梳齿叠加成亮条
    const plotW = w - TL.padL - TL.padR;
    const kfDense = v.keyframes.length > plotW / 4;
    ctx.strokeStyle = kfDense ? 'rgba(239,239,239,0.22)' : 'rgba(239,239,239,0.85)';
    ctx.lineWidth = kfDense ? 0.8 : 1.4;
    for (const kf of v.keyframes) {
      const x = tlX(v, kf, w);
      ctx.beginPath(); ctx.moveTo(x, TL.bandY - 3); ctx.lineTo(x, TL.bandY + TL.bandH + 3); ctx.stroke();
    }

    // 误差曲线泳道
    ctx.fillStyle = 'rgba(255,255,255,0.02)';
    roundRectPath(ctx, x0, TL.errY, x1 - x0, TL.errH, 6); ctx.fill();
    const maxErr = v.frameMax ? Math.max.apply(null, v.frameMax) : 0;
    const tol = v.tol == null ? null : v.tol;
    const scale = Math.max(1, maxErr, tol || 0);
    const eBase = TL.errY + TL.errH - 4, eTop = TL.errY + 4;
    const Yerr = (m) => eBase - clamp(m / scale, 0, 1) * (eBase - eTop);
    // 阈值线
    if (tol != null && tol <= scale) {
      const yt = Yerr(tol);
      ctx.strokeStyle = COLORS.warning; ctx.lineWidth = 1.2; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(x0, yt); ctx.lineTo(x1, yt); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = COLORS.warning; ctx.font = '10px ui-monospace, monospace'; ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
      ctx.fillText(`限值 ${tol}`, x1 - 4, yt - 2);
    }
    if (v.frameMax) {
      ctx.beginPath();
      for (let f = 0; f < v.N; f++) {
        const x = tlX(v, f, w), y = Yerr(v.frameMax[f]);
        if (f === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = COLORS.critical; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();
      ctx.lineTo(tlX(v, v.N - 1, w), eBase); ctx.lineTo(x0, eBase); ctx.closePath();
      ctx.fillStyle = 'rgba(235,98,99,0.16)'; ctx.fill();
      // 峰值标注
      if (maxErr > 0) {
        let pf = 0; for (let f = 1; f < v.N; f++) if (v.frameMax[f] > v.frameMax[pf]) pf = f;
        const px = tlX(v, pf, w), py = Yerr(maxErr);
        ctx.fillStyle = COLORS.critical; ctx.beginPath(); ctx.arc(px, py, 2.6, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#ff9d9e'; ctx.font = '10px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillText(String(maxErr), px, py - 4);
      }
    } else {
      ctx.fillStyle = COLORS.ink3; ctx.font = '11px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('（包内姿势无原始对比）', (x0 + x1) / 2, TL.errY + TL.errH / 2);
    }

    // 锁帧泳道
    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    roundRectPath(ctx, x0, TL.lockY, x1 - x0, TL.lockH, 6); ctx.fill();
    for (const f of v.locks) {
      const x = tlX(v, f, w), yc = TL.lockY + TL.lockH / 2;
      const hover = S.tlHover === f;
      const r = hover ? 8 : 6.5;
      ctx.save();
      ctx.translate(x, yc); ctx.rotate(Math.PI / 4);
      ctx.beginPath(); ctx.rect(-r / 1.414, -r / 1.414, r * 1.414, r * 1.414);
      ctx.fillStyle = COLORS.warning; ctx.fill();
      ctx.strokeStyle = 'rgba(11,11,11,0.8)'; ctx.lineWidth = 1.2; ctx.stroke();
      ctx.restore();
    }

    // x 轴帧刻度
    ctx.fillStyle = COLORS.ink3; ctx.font = '10px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const ticks = [0, Math.floor((v.N - 1) / 4), Math.floor((v.N - 1) / 2), Math.floor((v.N - 1) * 3 / 4), v.N - 1];
    for (const f of new Set(ticks)) ctx.fillText(String(f), tlX(v, f, w), TL.axisY);

    // hover 线
    if (S.tlHover != null) {
      const x = tlX(v, S.tlHover, w);
      ctx.strokeStyle = 'rgba(239,239,239,0.35)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, TL.bandY - 4); ctx.lineTo(x, TL.lockY + TL.lockH + 4); ctx.stroke();
    }
    // 播放头
    const px = tlX(v, S.frame, w);
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(px, TL.bandY - 6); ctx.lineTo(px, TL.lockY + TL.lockH + 5); ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.moveTo(px - 5, TL.bandY - 10); ctx.lineTo(px + 5, TL.bandY - 10); ctx.lineTo(px, TL.bandY - 3); ctx.closePath(); ctx.fill();
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  let tlDragging = false;
  function tlPos(e) {
    const r = els.timelineCanvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width };
  }
  els.timelineCanvas.addEventListener('pointerdown', (e) => {
    const v = currentView(); if (!v) return;
    const p = tlPos(e);
    const lane = tlLaneAt(p.y);
    const f = tlFrameFromX(v, p.x, p.w);
    if (lane === 'lock') {
      toggleLockFrame(f);
      return;
    }
    tlDragging = true;
    els.timelineCanvas.setPointerCapture(e.pointerId);
    setFrame(f);
  });
  els.timelineCanvas.addEventListener('pointermove', (e) => {
    const v = currentView(); if (!v) return;
    const p = tlPos(e);
    const f = tlFrameFromX(v, p.x, p.w);
    if (tlDragging) { setFrame(f); return; }
    if (S.tlHover !== f) { S.tlHover = f; renderTimeline(); }
    els.timelineCanvas.style.cursor = tlLaneAt(p.y) === 'lock' ? 'pointer' : 'crosshair';
  });
  els.timelineCanvas.addEventListener('pointerup', () => { tlDragging = false; });
  els.timelineCanvas.addEventListener('pointerleave', () => { S.tlHover = null; renderTimeline(); });

  function toggleLockFrame(f) {
    if (S.locks.has(f)) S.locks.delete(f); else S.locks.add(f);
    els.lockedInput.value = Array.from(S.locks).sort((a, b) => a - b).join(', ');
    void requestSolve();
  }

  // ---------------------------------------------------------------------------
  // 骨头面板 + 单骨误差曲线
  // ---------------------------------------------------------------------------
  function renderBonePanel() {
    const v = currentView();
    const b = S.selectedBone;
    if (!v || b == null) {
      els.bonePanel.innerHTML = '<p class="hint">尚未选中骨头。在上方骨骼图点击任意关节 / 骨段，查看该骨当前帧与全片的横纵世界误差。</p>';
      return;
    }
    const fi = S.frame;
    const oi = (fi * v.B + b) * 2;
    const ex = v.wer ? v.wer[oi] : 0;
    const ey = v.wer ? v.wer[oi + 1] : 0;
    const err = Math.max(Math.abs(ex), Math.abs(ey));
    const tol = v.tol;
    const pass = tol == null ? null : err <= tol;
    const lockedNow = v.locks.includes(fi);
    const origX = v.origW[oi], origY = v.origW[oi + 1];
    const decX = v.decW[oi], decY = v.decW[oi + 1];
    const pa = v.parents[b];
    const maxB = v.boneMax ? v.boneMax[b] : 0;
    const mf = v.boneMaxFrame ? v.boneMaxFrame[b] : 0;
    const chip = pass === null ? '<span class="bone-tag pass">包内姿势</span>'
      : pass ? `<span class="bone-tag pass">当前帧通过 ≤ ${tol}</span>`
        : `<span class="bone-tag fail">超限 &gt; ${tol}</span>`;
    const lockChip = lockedNow ? '<span class="bone-tag pass">锁帧 · 精确一致</span>' : '';
    els.bonePanel.innerHTML = `
      <div class="bone-detail">
        <div class="bone-title">
          <span class="bone-id">骨 #${b}</span>
          <span class="hint">父骨：${pa === -1 ? '根 (-1)' : '#' + pa}</span>
          ${chip}${lockChip}
        </div>
        <dt>当前帧</dt><dd>帧 ${fi} / ${v.N - 1}</dd>
        <dt>原始世界点</dt><dd>(${origX}, ${origY})</dd>
        <dt>解码世界点</dt><dd>(${decX}, ${decY})</dd>
        <dt>Δx / Δy</dt>
        <dd><span class="${pass === false || Math.abs(ex) > (tol ?? Infinity) ? 'dd-err-bad' : 'dd-err-ok'}">${ex}</span> /
            <span class="${pass === false || Math.abs(ey) > (tol ?? Infinity) ? 'dd-err-bad' : 'dd-err-ok'}">${ey}</span></dd>
        <dt>全片该骨峰值</dt><dd class="${tol != null && maxB > tol ? 'dd-err-bad' : 'dd-err-ok'}">${maxB} @ 帧 ${mf}</dd>
      </div>`;
  }

  function renderBoneChart() {
    const cv = els.boneChart;
    const { ctx, w, h } = fitCanvas(cv);
    ctx.clearRect(0, 0, w, h);
    const v = currentView();
    const b = S.selectedBone;
    const L = 38, R = 12, T = 12, Bm = 20;
    const pw = w - L - R, ph = h - T - Bm;
    if (!v || b == null || !v.wer) {
      ctx.fillStyle = COLORS.ink3; ctx.font = '12px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(v && b != null ? '该压包为单独重开、无原始 JSON 对比' : '点击骨头后显示该骨逐帧世界误差', w / 2, h / 2);
      return;
    }
    const series = new Int32Array(v.N);
    let mx = 1;
    for (let f = 0; f < v.N; f++) {
      const oi = (f * v.B + b) * 2;
      series[f] = Math.max(Math.abs(v.wer[oi]), Math.abs(v.wer[oi + 1]));
      if (series[f] > mx) mx = series[f];
    }
    const tol = v.tol;
    const scale = Math.max(mx, tol || 0, 1);
    const X = (f) => L + (v.N <= 1 ? pw / 2 : (f / (v.N - 1)) * pw);
    const Y = (m) => T + ph - clamp(m / scale, 0, 1) * ph;
    // 网格 + y 刻度
    ctx.strokeStyle = COLORS.grid; ctx.lineWidth = 1; ctx.fillStyle = COLORS.ink3; ctx.font = '10px ui-monospace';
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    const fmtTick = (val) => Number.isInteger(val) ? String(val) : val.toFixed(1);
    for (let i = 0; i <= 2; i++) {
      const val = scale * i / 2, y = Y(val);
      ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(w - R, y); ctx.stroke();
      ctx.fillText(fmtTick(val), L - 6, y);
    }
    if (tol != null && tol <= scale) {
      const yt = Y(tol);
      ctx.strokeStyle = COLORS.warning; ctx.setLineDash([5, 4]); ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(L, yt); ctx.lineTo(w - R, yt); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = COLORS.warning; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
      ctx.fillText(`tol=${tol}`, L + 4, yt - 2);
    }
    // 面积 + 线
    ctx.beginPath();
    for (let f = 0; f < v.N; f++) { const x = X(f), y = Y(series[f]); f === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
    ctx.strokeStyle = mx > (tol ?? Infinity) ? COLORS.critical : COLORS.dec;
    ctx.lineWidth = 1.8; ctx.lineJoin = 'round'; ctx.stroke();
    ctx.lineTo(X(v.N - 1), T + ph); ctx.lineTo(L, T + ph); ctx.closePath();
    ctx.fillStyle = mx > (tol ?? Infinity) ? 'rgba(235,98,99,0.15)' : 'rgba(0,168,136,0.12)';
    ctx.fill();
    // 播放头
    const px = X(S.frame);
    ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(px, T); ctx.lineTo(px, T + ph); ctx.stroke();
    // x 端点
    ctx.fillStyle = COLORS.ink3; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText('0', L, T + ph + 5);
    ctx.fillText(String(v.N - 1), w - R, T + ph + 5);
  }

  // 骨图点击跳转
  els.boneChart.addEventListener('pointerdown', (e) => {
    const v = currentView(); if (!v) return;
    const r = els.boneChart.getBoundingClientRect();
    const L = 38, R = 12, pw = r.width - L - R;
    const x = e.clientX - r.left;
    const f = clamp(Math.round(((x - L) / pw) * (v.N - 1)), 0, v.N - 1);
    setFrame(f);
  });

  // ---------------------------------------------------------------------------
  // 分段表
  // ---------------------------------------------------------------------------
  function renderTable() {
    const v = currentView();
    const tbody = els.segTable.querySelector('tbody');
    els.segCountHint.textContent = v ? `共 ${v.segments.length} 段` : '';
    if (!v) { tbody.innerHTML = '<tr><td colspan="6" class="table-empty">载入数据并求解后显示分段</td></tr>'; return; }
    const dsForCost = S.ds || S.pkgDs;
    tbody.innerHTML = v.segments.map((s, i) => {
      let cost = s.cost;
      if (cost == null && S.pkg && S.activeSource === 'package') {
        const ps = S.pkg.segments[i];
        cost = 1 + K.ulebLen(s.L) + ps.dX.reduce((acc, d, b) => acc + K.ulebLen(K.zigzagEncode(d)) + K.ulebLen(K.zigzagEncode(ps.dY[b])), 0);
      }
      let peak = 0;
      if (v.frameMax) for (let t = s.a; t < s.b; t++) if (v.frameMax[t] > peak) peak = v.frameMax[t];
      const over = v.tol != null && peak > v.tol;
      return `<tr data-i="${i}" title="点击跳转到段首帧 ${s.a}">
        <td>${i + 1}</td>
        <td>[${s.a}, ${s.b}) · ${s.b - s.a}帧</td>
        <td><span class="mode-chip ${s.mode === 0 ? 'hold' : 'lin'}">${s.mode === 0 ? '保持 0' : '线性 1'}</span></td>
        <td>${s.L}</td>
        <td>${cost == null ? '—' : cost}</td>
        <td class="err-cell ${over ? 'bad' : 'good'}">${peak}${v.tol == null ? '' : ` / ${v.tol}`}</td>
      </tr>`;
    }).join('');
    tbody.querySelectorAll('tr').forEach(tr => {
      tr.addEventListener('click', () => {
        const i = Number(tr.dataset.i);
        const s = v.segments[i];
        setFrame(s.a);
      });
    });
    highlightTableRow();
  }
  function highlightTableRow() {
    const v = currentView();
    const tbody = els.segTable.querySelector('tbody');
    if (!v || !tbody.children.length) return;
    let idx = v.segments.findIndex(s => S.frame >= s.a && S.frame < s.b);
    if (idx === -1) idx = v.segments.length - 1; // 末帧 = 最后段尾端点
    tbody.querySelectorAll('tr').forEach((tr, i) => tr.classList.toggle('current', i === idx));
  }

  // ---------------------------------------------------------------------------
  // 总渲染
  // ---------------------------------------------------------------------------
  function renderStatic() {
    renderTimeline();
    renderTable();
    renderBonePanel();
    renderBoneChart();
    renderStageFrame();
  }
  function renderFrame() {
    renderStageFrame();
    renderTimeline(); // 播放头
    renderBonePanel();
    renderBoneChart(); // 播放头
    highlightTableRow();
  }

  // ---------------------------------------------------------------------------
  // 播放
  // ---------------------------------------------------------------------------
  function setPlaying(on) {
    S.playing = on;
    els.btnPlay.setAttribute('aria-label', on ? '暂停' : '播放');
    els.playIcon.innerHTML = on
      ? '<path d="M6 4h4v16H6zM14 4h4v16h-4z"/>'
      : '<path d="M7 4v16l13-8z"/>';
    if (on) { S.lastTs = 0; S.acc = 0; S.rafId = requestAnimationFrame(playLoop); }
    else cancelAnimationFrame(S.rafId);
  }
  function playLoop(ts) {
    if (!S.playing) return;
    const v = currentView();
    if (!v) { setPlaying(false); return; }
    if (!S.lastTs) S.lastTs = ts;
    S.acc += ts - S.lastTs; S.lastTs = ts;
    const interval = Number(els.speedSel.value) || 42;
    let advanced = false;
    while (S.acc >= interval) {
      S.acc -= interval;
      let f = S.frame + 1;
      if (f > v.N - 1) f = 0;
      S.frame = f; advanced = true;
    }
    if (advanced) {
      els.scrub.value = String(S.frame); els.frameNum.value = String(S.frame); updateScrubFill();
      renderFrame();
    }
    S.rafId = requestAnimationFrame(playLoop);
  }

  // ---------------------------------------------------------------------------
  // 事件绑定
  // ---------------------------------------------------------------------------
  function bindEvents() {
    // JSON 导入
    els.jsonDrop.addEventListener('click', () => els.jsonFile.click());
    els.jsonDrop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.jsonFile.click(); } });
    els.jsonFile.addEventListener('change', async () => {
      const f = els.jsonFile.files && els.jsonFile.files[0];
      if (!f) return;
      const text = await f.text();
      let obj;
      try { obj = JSON.parse(text); } catch (e) { setStatus('JSON 文件解析失败：' + e.message, 'err'); return; }
      await loadJsonObject(obj, f.name);
    });
    $('btnLoadSample').addEventListener('click', autoLoadSample);

    // 参数
    els.tolInput.addEventListener('input', scheduleSolve);
    els.lockedInput.addEventListener('input', scheduleSolve);
    els.btnCompress.addEventListener('click', () => { clearTimeout(debounceTimer); void requestSolve(); });
    els.btnClearLocks.addEventListener('click', () => { els.lockedInput.value = ''; void requestSolve(); });
    els.btnLockCurrent.addEventListener('click', () => {
      const set = new Set(S.locks); set.add(S.frame);
      S.locks = set;
      els.lockedInput.value = Array.from(set).sort((a, b) => a - b).join(', ');
      void requestSolve();
    });

    // 下载 / 打开压包
    els.btnDownload.addEventListener('click', doDownload);
    els.btnOpenKfr.addEventListener('click', () => els.kfrFile.click());
    els.kfrFile.addEventListener('change', async () => {
      const f = els.kfrFile.files && els.kfrFile.files[0];
      if (!f) return;
      const buf = await f.arrayBuffer();
      openKFRBytes(new Uint8Array(buf), f.name);
      els.kfrFile.value = '';
    });
    els.btnDismissError.addEventListener('click', hideErrorBanner);

    // 显示模式
    els.viewMode.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-view]');
      if (!btn) return;
      S.viewMode = btn.dataset.view;
      els.viewMode.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
      renderStageFrame();
    });

    // 播放控制
    els.btnPlay.addEventListener('click', () => setPlaying(!S.playing));
    els.btnPrev.addEventListener('click', () => setFrame(S.frame - 1));
    els.btnNext.addEventListener('click', () => setFrame(S.frame + 1));
    els.frameNum.addEventListener('change', () => setFrame(Number(els.frameNum.value)));
    els.scrub.addEventListener('input', () => setFrame(Number(els.scrub.value)));

    // 舞台：拖拽平移、点击点选、滚轮缩放、双击复位
    let stageDrag = null;
    els.stageCanvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      stageDrag = { x: e.clientX, y: e.clientY, ox: S.cam.ox, oy: S.cam.oy, moved: false, id: e.pointerId };
      try { els.stageCanvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    els.stageCanvas.addEventListener('pointermove', (e) => {
      if (stageDrag && (e.buttons & 1)) {
        const dx = e.clientX - stageDrag.x, dy = e.clientY - stageDrag.y;
        if (Math.hypot(dx, dy) > 5) stageDrag.moved = true;
        if (stageDrag.moved) {
          S.cam.ox = stageDrag.ox + dx;
          S.cam.oy = stageDrag.oy + dy;
          els.stageCanvas.style.cursor = 'grabbing';
          renderStageFrame();
        }
      }
    });
    els.stageCanvas.addEventListener('pointerup', (e) => {
      const wasDrag = stageDrag;
      stageDrag = null;
      els.stageCanvas.style.cursor = 'crosshair';
      if (wasDrag && !wasDrag.moved) {
        const b = pickBone(e);
        S.selectedBone = b;
        renderBonePanel(); renderBoneChart(); renderStageFrame();
      }
    });
    els.stageCanvas.addEventListener('pointercancel', () => { stageDrag = null; els.stageCanvas.style.cursor = 'crosshair'; });
    els.stageCanvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = els.stageCanvas.getBoundingClientRect();
      zoomStageAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0012));
    }, { passive: false });
    els.stageCanvas.addEventListener('dblclick', resetStageCam);
    $('camZoomIn').addEventListener('click', () => {
      const r = els.stageCanvas.getBoundingClientRect();
      zoomStageAt(r.width / 2, r.height / 2, 1.3);
    });
    $('camZoomOut').addEventListener('click', () => {
      const r = els.stageCanvas.getBoundingClientRect();
      zoomStageAt(r.width / 2, r.height / 2, 1 / 1.3);
    });
    $('camReset').addEventListener('click', resetStageCam);

    let hoverRaf = 0;
    els.stageCanvas.addEventListener('mousemove', (e) => {
      if (hoverRaf) return;
      hoverRaf = requestAnimationFrame(() => {
        hoverRaf = 0;
        if (stageDrag && stageDrag.moved) return;
        const b = pickBone(e);
        if (b !== S.hoverBone) { S.hoverBone = b; renderStageFrame(); }
        const v = currentView();
        if (b != null && v && v.wer) {
          const oi = (S.frame * v.B + b) * 2;
          els.hoverBone.textContent = `骨 #${b} · Δ(${v.wer[oi]}, ${v.wer[oi + 1]})`;
        } else if (b != null && v) {
          els.hoverBone.textContent = `骨 #${b} · 父 #${v.parents[b]}`;
        } else els.hoverBone.textContent = '';
      });
    });
    els.stageCanvas.addEventListener('mouseleave', () => { S.hoverBone = null; els.hoverBone.textContent = ''; renderStageFrame(); });

    // 键盘
    window.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.code === 'Space') {
        // 焦点在按钮上时交给原生 click，避免双重切换
        if (tag === 'button') return;
        e.preventDefault(); setPlaying(!S.playing);
      }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); setFrame(S.frame - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setFrame(S.frame + 1); }
      else if (e.key === 'Home') { setFrame(0); }
      else if (e.key === 'End') { setFrame(currentView() ? currentView().N - 1 : 0); }
    });

    // 全局拖放
    setupGlobalDrop();

    // 尺寸变化重绘
    const ro = new ResizeObserver(() => { renderStageFrame(); renderTimeline(); renderBoneChart(); });
    ro.observe(els.canvasWrap);
    ro.observe(els.timelineCanvas);
    ro.observe(els.boneChart);
  }

  // ---------------------------------------------------------------------------
  // 全局拖放（JSON / KFR1）
  // ---------------------------------------------------------------------------
  function setupGlobalDrop() {
    const overlay = document.createElement('div');
    overlay.className = 'drop-overlay';
    overlay.innerHTML = '<div class="drop-inner">松开以导入 JSON 姿势或 .kfr1 压包</div>';
    document.body.appendChild(overlay);
    let depth = 0;
    window.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || ![...(e.dataTransfer.types || [])].includes('Files')) return;
      e.preventDefault(); depth++; overlay.classList.add('show');
    });
    window.addEventListener('dragover', (e) => { if (e.dataTransfer) e.preventDefault(); });
    window.addEventListener('dragleave', (e) => {
      e.preventDefault(); depth = Math.max(0, depth - 1);
      if (depth === 0) overlay.classList.remove('show');
    });
    window.addEventListener('drop', async (e) => {
      e.preventDefault(); depth = 0; overlay.classList.remove('show');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      const name = file.name || '';
      const buf = new Uint8Array(await file.arrayBuffer());
      if (/\.kfr1$/i.test(name) || (buf.length >= 4 && buf[0] === 0x4b && buf[1] === 0x46 && buf[2] === 0x52 && buf[3] === 0x31)) {
        openKFRBytes(buf, name);
      } else {
        let obj = null;
        try { obj = JSON.parse(new TextDecoder().decode(buf)); } catch (err) {
          showErrorBanner({ offset: 0, byteNumber: 1, message: '拖入的文件既不是有效 KFR1，也不是有效 JSON：' + err.message, hex: '' }, name);
          return;
        }
        await loadJsonObject(obj, name);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 自动载入样例
  // ---------------------------------------------------------------------------
  async function autoLoadSample() {
    const candidates = ['samples/pose-key-budget.json', './samples/pose-key-budget.json', '../samples/pose-key-budget.json'];
    for (const url of candidates) {
      try {
        const resp = await fetch(url, { cache: 'no-store' });
        if (resp.ok) {
          const obj = await resp.json();
          setStatus(`已从 ${url} 载入样例，开始求解…`);
          await loadJsonObject(obj, 'samples/pose-key-budget.json');
          return;
        }
      } catch (e) { /* 尝试下一个路径 */ }
    }
    if (window.__EMBEDDED_SAMPLE__) {
      setStatus('fetch 样例失败（可能是 file:// 直接打开），改用内置样例…');
      await loadJsonObject(window.__EMBEDDED_SAMPLE__, '内置样例 pose-key-budget.json');
      return;
    }
    setStatus('未找到样例，请点击上方拖放区导入 samples/pose-key-budget.json', 'err');
    els.canvasEmpty.querySelector('p').textContent = '请导入姿势 JSON';
  }

  // ---------------------------------------------------------------------------
  // 对外测试/自动化 API
  // ---------------------------------------------------------------------------
  window.PoseApp = {
    engine: K,
    async loadJSONObject(obj, name) { await loadJsonObject(obj, name || 'api.json'); return this.getState(); },
    async loadJSONText(text, name) { return this.loadJSONObject(JSON.parse(text), name); },
    async loadJSONFile(file) { const t = await file.text(); return this.loadJSONText(t, file.name); },
    async setTolerance(n) {
      els.tolInput.value = String(n);
      if (S.prof) await doSolve(readParamsSafe());
      else if (S.profilePromise) { await S.profilePromise; await doSolve(readParamsSafe()); }
      return this.getState();
    },
    async setLocks(arr) {
      els.lockedInput.value = (arr || []).slice().sort((a, b) => a - b).join(', ');
      if (S.prof) await doSolve(readParamsSafe());
      else if (S.profilePromise) { await S.profilePromise; await doSolve(readParamsSafe()); }
      return this.getState();
    },
    async compress() { clearTimeout(debounceTimer); return requestSolve().then(() => this.getState()); },
    getBytes() { const b = activeBytes(); return b ? new Uint8Array(b) : null; },
    async openKFRBytes(bytes, name) { const r = openKFRBytes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), name || 'api.kfr1'); await nextFrame(); return r; },
    download() { doDownload(); },
    seek(f) { setFrame(f); },
    boneScreenPos(b) {
      const v = currentView(); const cv = els.stageCanvas;
      if (!v) return null;
      const t = effectiveStageTransform(v, cv.clientWidth, cv.clientHeight);
      const W = S.viewMode === 'original' ? v.origW : v.decW;
      const oi = (S.frame * v.B + b) * 2;
      const [x, y] = toScreen(t, W[oi], W[oi + 1]);
      return { x, y };
    },
    timelineX(f) {
      const v = currentView();
      if (!v) return null;
      return tlX(v, f, els.timelineCanvas.clientWidth);
    },
    timelineLockY() { return TL.lockY + TL.lockH / 2; },
    selectBone(b) { S.selectedBone = b; renderBonePanel(); renderBoneChart(); renderStageFrame(); },
    toggleLock(f) { toggleLockFrame(f); },
    setView(m) { S.viewMode = m; els.viewMode.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.view === m)); renderStageFrame(); },
    camState() { return { ...S.cam }; },
    resetCam() { resetStageCam(); },
    async waitForPlan(timeoutMs = 20000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (S.activeSource === 'plan' && S.plan) return this.getState();
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error('waitForPlan 超时');
    },
    getState() {
      const v = currentView();
      return {
        ready: !!S.ds,
        activeSource: S.activeSource,
        frame: S.frame,
        tol: S.tol,
        locks: Array.from(S.locks).sort((a, b) => a - b),
        N: S.ds ? S.ds.N : (S.pkg ? S.pkg.N : null),
        B: S.ds ? S.ds.B : (S.pkg ? S.pkg.B : null),
        plan: S.plan ? {
          size: S.plan.size, segments: S.plan.segments.length,
          keys: S.plan.segments.map(s => [s.b, s.mode]),
          lens: S.plan.segments.map(s => s.L),
          solveMs: S.plan.solveMs, worst: Math.max.apply(null, S.plan.frameMax),
        } : null,
        package: S.pkg ? { bytes: S.pkgBytes.length, segments: S.pkg.segments.length, ok: true } : null,
        lastPackageError: S.lastPackageError,
        previewIntact: S.activeSource === 'plan' && !!S.plan,
        lastWallMs: S.lastWallMs,
        selectedBone: S.selectedBone,
        view: v ? { N: v.N, B: v.B, segments: v.segments.length } : null,
      };
    },
  };

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------
  bindEvents();
  renderStatic();
  autoLoadSample();
})();
