'use strict';
/*
 * 页面状态与交互。
 *  - 网格数据以 [x, y] 为锁格坐标，内部 id = y * W + x。
 *  - 每次求解都基于「当前」输入（行列和 + 锁格），成功后把结果快照连同
 *    输入指纹一起保存；导出时再核对指纹，确保导出的 P4 与当前输入同版，
 *    无解或输入已改动但尚未重新求解时一律拒绝导出旧解。
 */
(function () {
  const E = window.OrthoDensity;
  const CLS = { WHITE: 0, BLACK: 1, EITHER: 2 };

  const SAMPLE = {
    row_sums: [2, 1, 2],
    column_sums: [1, 2, 1, 1],
    locked_black: [[1, 0]],
    locked_white: [[0, 2], [3, 0]],
  };

  const S = {
    H: 0, W: 0,
    rowSums: [],
    colSums: [],
    black: new Set(),
    white: new Set(),
    mode: 'cycle',
    zoom: 12,
    result: null,
    resultFingerprint: null,
    dirty: true,
    hover: null,
    sourceLabel: '样例',
  };

  // ------------------------------------------------------------ 元素
  const $ = (id) => document.getElementById(id);
  const els = {
    fileInput: $('fileInput'), btnSample: $('btnSample'), btnReset: $('btnReset'),
    inputH: $('inputH'), inputW: $('inputW'),
    rowSumList: $('rowSumList'), colSumList: $('colSumList'), sumMismatch: $('sumMismatch'),
    countLockBlack: $('countLockBlack'), countLockWhite: $('countLockWhite'), btnClearLocks: $('btnClearLocks'),
    zoom: $('zoom'), zoomOut: $('zoomOut'), btnFit: $('btnFit'),
    showClasses: $('showClasses'), showLocks: $('showLocks'), autoSolve: $('autoSolve'),
    btnExportJson: $('btnExportJson'), btnExportP4: $('btnExportP4'), exportHint: $('exportHint'),
    statusBar: $('statusBar'), statusText: $('statusText'), timingText: $('timingText'), btnSolve: $('btnSolve'),
    canvas: $('grid'), canvasScroll: $('canvasScroll'), hoverTip: $('hoverTip'), canvasStage: $('canvasStage'),
    resultBody: $('resultBody'), detailBody: $('detailBody'), footBuild: $('footBuild'),
  };
  const ctx = els.canvas.getContext('2d');

  // ------------------------------------------------------------ 工具
  function idOf(x, y) { return y * S.W + x; }
  function coordOf(id) { const x = id % S.W; return [x, (id - x) / S.W]; }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function clampInt(v, lo, hi, fallback) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, n));
  }

  // ------------------------------------------------------------ 输入
  function inputObject() {
    const black = [], white = [];
    for (const id of S.black) black.push(coordOf(id));
    for (const id of S.white) white.push(coordOf(id));
    black.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    white.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    return {
      row_sums: S.rowSums.slice(),
      column_sums: S.colSums.slice(),
      locked_black: black,
      locked_white: white,
    };
  }

  function fingerprint() {
    return JSON.stringify(inputObject());
  }

  function setSize(H, W, rowSums, colSums, blackList, whiteList) {
    H = clampInt(H, 1, 160, 1);
    W = clampInt(W, 1, 160, 1);
    S.H = H; S.W = W;
    S.rowSums = new Array(H).fill(0);
    S.colSums = new Array(W).fill(0);
    for (let y = 0; y < H; y++) {
      const v = rowSums && rowSums[y];
      S.rowSums[y] = Number.isInteger(v) ? Math.max(0, v) : 0;
    }
    for (let x = 0; x < W; x++) {
      const v = colSums && colSums[x];
      S.colSums[x] = Number.isInteger(v) ? Math.max(0, v) : 0;
    }
    S.black = new Set();
    S.white = new Set();
    for (const [x, y] of blackList || []) if (x >= 0 && x < W && y >= 0 && y < H) S.black.add(idOf(x, y));
    for (const [x, y] of whiteList || []) if (x >= 0 && x < W && y >= 0 && y < H) S.white.add(idOf(x, y));
    for (const id of S.black) S.white.delete(id);
  }

  function loadInput(obj, label) {
    if (!obj || typeof obj !== 'object') throw new Error('文件内容不是 JSON 对象');
    const rs = obj.row_sums, cs = obj.column_sums;
    if (!Array.isArray(rs) || !Array.isArray(cs)) throw new Error('缺少 row_sums / column_sums 数组');
    if (rs.length < 1 || cs.length < 1) throw new Error('行、列数必须至少为 1');
    if (rs.length > 160 || cs.length > 160) throw new Error(`尺寸 ${rs.length}×${cs.length} 超过 160×160 上限`);
    const validInts = arr => arr.every(v => Number.isInteger(v) && v >= 0);
    if (!validInts(rs)) throw new Error('row_sums 必须是非负整数数组');
    if (!validInts(cs)) throw new Error('column_sums 必须是非负整数数组');
    const pairs = (v, name) => {
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v)) throw new Error(`${name} 必须是 [[x,y], ...]`);
      return v.map((p, i) => {
        if (!Array.isArray(p) || p.length !== 2 || !Number.isInteger(p[0]) || !Number.isInteger(p[1])) {
          throw new Error(`${name}[${i}] 必须是整数坐标对 [x,y]`);
        }
        if (p[0] < 0 || p[0] >= cs.length || p[1] < 0 || p[1] >= rs.length) {
          throw new Error(`${name}[${i}] = [${p[0]},${p[1]}] 超出 ${cs.length}×${rs.length} 网格`);
        }
        return p;
      });
    };
    const black = pairs(obj.locked_black, 'locked_black');
    const white = pairs(obj.locked_white, 'locked_white');
    const blackKeys = new Set();
    for (const [x, y] of black) {
      const k = x + ',' + y;
      if (blackKeys.has(k)) throw new Error(`锁黑格 [${x},${y}] 重复出现`);
      blackKeys.add(k);
    }
    const whiteKeys = new Set();
    for (const [x, y] of white) {
      const k = x + ',' + y;
      if (whiteKeys.has(k)) throw new Error(`锁白格 [${x},${y}] 重复出现`);
      if (blackKeys.has(k)) throw new Error(`格 [${x},${y}] 同时被锁黑与锁白`);
      whiteKeys.add(k);
    }
    setSize(rs.length, cs.length, rs, cs, black, white);
    S.sourceLabel = label || '导入';
    rebuildSumInputs();
    updateLockCounts();
    invalidate();
    solveNow();
  }

  function loadSample() {
    loadInput(JSON.parse(JSON.stringify(SAMPLE)), '样例 samples/orthogonal-density.json');
  }

  function invalidate() {
    S.dirty = true;
    S.result = null;
    S.resultFingerprint = null;
    updateExportState();
    updateStatus('idle', '输入已修改，等待求解');
    renderResult();
    draw();
  }

  function solveNow() {
    const input = inputObject();
    const fp = fingerprint();
    const t0 = (performance && performance.now) ? performance.now() : Date.now();
    let result;
    try {
      result = E.analyse(input);
    } catch (err) {
      S.result = null;
      S.resultFingerprint = null;
      S.dirty = false;
      updateStatus('bad', '输入错误：' + err.message);
      updateExportState();
      renderResult();
      renderDetail();
      draw();
      return;
    }
    const ms = ((performance && performance.now) ? performance.now() : Date.now()) - t0;
    S.result = result;
    S.dirty = false;
    S.resultFingerprint = result.feasible ? fp : null;
    S.lastSolveMs = ms;
    if (result.feasible) {
      updateStatus('ok', '可行：已给出 P4 最简解与逐格分类');
      els.timingText.textContent = `${result.size.H}×${result.size.W} · ${ms.toFixed(0)} ms`;
    } else if (result.phase === 'direct') {
      updateStatus('bad', '无解：存在直接超限的行 / 列');
      els.timingText.textContent = `${result.size.H}×${result.size.W} · ${ms.toFixed(0)} ms`;
    } else {
      updateStatus('bad', '无解：消去锁格后仍不可行');
      els.timingText.textContent = `${result.size.H}×${result.size.W} · ${ms.toFixed(0)} ms`;
    }
    updateExportState();
    renderResult();
    renderDetail();
    draw();
  }

  // ------------------------------------------------------------ 状态栏
  function updateStatus(kind, text) {
    const dot = els.statusBar.querySelector('.status-dot');
    dot.className = 'status-dot ' + kind;
    els.statusText.textContent = text;
    if (kind !== 'ok') els.timingText.textContent = '';
  }

  function updateExportState() {
    // 只有「当前输入」求解成功、且结果指纹与当前输入一致时才允许导出
    const ok = !!(S.result && S.result.feasible && S.resultFingerprint === fingerprint());
    els.btnExportJson.disabled = !ok;
    els.btnExportP4.disabled = !ok;
    if (ok) {
      els.exportHint.textContent = '导出与当前输入同版的 P4 与逐格状态（含校验和）。';
      els.exportHint.style.color = '';
    } else if (S.result && !S.result.feasible) {
      els.exportHint.textContent = '当前无解，旧解一律不得冒充当前解导出。';
      els.exportHint.style.color = 'var(--conflict)';
    } else if (S.dirty) {
      els.exportHint.textContent = '输入已改动，尚未求解，不能导出旧的解。';
      els.exportHint.style.color = 'var(--warn)';
    } else {
      els.exportHint.textContent = '当前无有效解，导出不可用。';
      els.exportHint.style.color = '';
    }
  }

  // ------------------------------------------------------------ 行列和列表
  function rebuildSumInputs() {
    els.inputH.value = S.H;
    els.inputW.value = S.W;
    renderSumList(els.rowSumList, 'row', S.H, S.rowSums);
    renderSumList(els.colSumList, 'col', S.W, S.colSums);
    updateSumMismatch();
  }

  function updateSumMismatch() {
    let a = 0, b = 0;
    for (const v of S.rowSums) a += v;
    for (const v of S.colSums) b += v;
    els.sumMismatch.textContent = a === b ? `Σ ${a}` : `Σ行 ${a} ≠ Σ列 ${b}`;
    els.sumMismatch.style.color = a === b ? 'var(--ink-faint)' : 'var(--warn)';
  }

  function renderSumList(container, kind, count, values) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const li = document.createElement('li');
      const idx = document.createElement('span');
      idx.className = 'idx';
      idx.textContent = i;
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.min = '0';
      inp.max = String(kind === 'row' ? S.W : S.H);
      inp.value = String(values[i]);
      inp.dataset.index = String(i);
      inp.dataset.kind = kind;
      inp.setAttribute('aria-label', `${kind === 'row' ? '第 ' + i + ' 行' : '第 ' + i + ' 列'}的和`);
      inp.addEventListener('input', onSumInput);
      inp.addEventListener('blur', onSumBlur);
      li.appendChild(idx); li.appendChild(inp);
      frag.appendChild(li);
    }
    container.replaceChildren(frag);
    markBadSums();
  }

  function markBadSums() {
    for (const inp of els.rowSumList.querySelectorAll('input')) {
      const i = Number(inp.dataset.index);
      const v = S.rowSums[i] ?? 0;
      inp.classList.toggle('bad', v > S.W);
      inp.title = v > S.W ? `行和 ${v} 超过列数 ${S.W}` : '';
    }
    for (const inp of els.colSumList.querySelectorAll('input')) {
      const i = Number(inp.dataset.index);
      const v = S.colSums[i] ?? 0;
      inp.classList.toggle('bad', v > S.H);
      inp.title = v > S.H ? `列和 ${v} 超过行数 ${S.H}` : '';
    }
  }

  function onSumInput(ev) {
    const inp = ev.target;
    const i = Number(inp.dataset.index);
    const max = inp.dataset.kind === 'row' ? S.W : S.H;
    const raw = inp.value.trim();
    if (raw === '') return; // 正在编辑，失焦再规范化
    let v = Math.round(Number(raw));
    if (!Number.isFinite(v)) v = 0;
    v = Math.max(0, Math.min(1600, v));
    if (inp.dataset.kind === 'row') S.rowSums[i] = v; else S.colSums[i] = v;
    updateSumMismatch();
    markBadSums();
    invalidate();
    scheduleAutoSolve();
  }

  function onSumBlur(ev) {
    const inp = ev.target;
    const i = Number(inp.dataset.index);
    if (inp.dataset.kind === 'row') inp.value = String(S.rowSums[i] ?? 0);
    else inp.value = String(S.colSums[i] ?? 0);
    markBadSums();
  }

  let autoTimer = null;
  function scheduleAutoSolve() {
    if (!els.autoSolve.checked) return;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = setTimeout(() => { autoTimer = null; solveNow(); }, 110);
  }

  // ------------------------------------------------------------ 锁格
  function cycleCell(id) {
    if (S.black.has(id)) { S.black.delete(id); S.white.add(id); }
    else if (S.white.has(id)) { S.white.delete(id); }
    else { S.black.add(id); }
    return S.black.has(id) || S.white.has(id);
  }
  function paintCell(id) {
    if (S.mode === 'cycle') return cycleCell(id);
    if (S.mode === 'black') { S.black.add(id); S.white.delete(id); return true; }
    if (S.mode === 'white') { S.white.add(id); S.black.delete(id); return true; }
    S.black.delete(id); S.white.delete(id); return true;
  }
  function updateLockCounts() {
    els.countLockBlack.textContent = S.black.size;
    els.countLockWhite.textContent = S.white.size;
  }

  // ------------------------------------------------------------ 画布
  function cellSize() { return S.zoom; }
  function gutter() { return Math.max(22, Math.min(40, S.zoom * 2 + 10)); }

  function layoutCanvas() {
    const cs = cellSize();
    const gut = gutter();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = gut + S.W * cs + 4;
    const cssH = gut + S.H * cs + 4;
    els.canvas.width = Math.round(cssW * dpr);
    els.canvas.height = Math.round(cssH * dpr);
    els.canvas.style.width = cssW + 'px';
    els.canvas.style.height = cssH + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function draw() {
    if (!S.H || !S.W) { ctx.clearRect(0, 0, els.canvas.width, els.canvas.height); return; }
    layoutCanvas();
    const cs = cellSize(), gut = gutter();
    const res = (S.result && S.result.feasible) ? S.result : null;
    const cls = res ? res.cls : null;
    const sol = res ? res.first.cells : null;
    const showCls = els.showClasses.checked;
    const showLocks = els.showLocks.checked;

    const cBg = cssVar('--bg'), cPanel = cssVar('--panel'), cLine = cssVar('--line');
    const cEither = cssVar('--either'), cEitherInk = cssVar('--either-ink');
    const cBlack = cssVar('--black'), cBlackInk = cssVar('--black-ink');
    const cWhite = cssVar('--white');
    const cLockB = cssVar('--lock-black'), cLockW = cssVar('--lock-white');
    const cConflict = cssVar('--conflict');
    const cInk = cssVar('--ink'), cInkFaint = cssVar('--ink-faint');

    ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
    ctx.fillStyle = cPanel;
    ctx.fillRect(0, 0, gutter() + S.W * cs + 4, gutter() + S.H * cs + 4);

    // 行、列标签
    ctx.font = `${Math.max(9, Math.min(11, cs - 1))}px ${cssVar('--mono') || 'monospace'}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const badRows = new Set(), badCols = new Set();
    if (S.result && !S.result.feasible && S.result.phase === 'direct') {
      for (const v of S.result.violations) {
        if (v.scope === 'row') badRows.add(v.index);
        if (v.scope === 'column') badCols.add(v.index);
      }
    }
    ctx.fillStyle = cInkFaint;
    for (let x = 0; x < S.W; x++) {
      const cx = gut + x * cs + cs / 2;
      if (badCols.has(x)) ctx.fillStyle = cConflict; else ctx.fillStyle = cInkFaint;
      if (cs >= 9) ctx.fillText(String(S.colSums[x]), cx, gut / 2);
      else if (S.colSums[x] > 0) ctx.fillRect(cx - 1, gut / 2 - 1, 2, 2);
    }
    ctx.textAlign = 'right';
    for (let y = 0; y < S.H; y++) {
      const cy = gut + y * cs + cs / 2;
      if (badRows.has(y)) ctx.fillStyle = cConflict; else ctx.fillStyle = cInkFaint;
      if (cs >= 9) ctx.fillText(String(S.rowSums[y]), gut - 6, cy);
      else if (S.rowSums[y] > 0) ctx.fillRect(gut - 9, cy - 1, 2, 2);
    }

    // 格子底色：分类（基于全体可行解）优先；无解时退化为锁格展示
    for (let y = 0; y < S.H; y++) {
      for (let x = 0; x < S.W; x++) {
        const id = idOf(x, y);
        const px = gut + x * cs, py = gut + y * cs;
        let bg = cBg;
        if (res && showCls) {
          if (cls[id] === CLS.EITHER) bg = cEither;
          else if (cls[id] === CLS.BLACK) bg = cBlack;
          else bg = cWhite;
        } else if (!res && sol !== null) {
          bg = sol[id] ? cBlack : cBg;
        }
        ctx.fillStyle = bg;
        ctx.fillRect(px, py, cs, cs);
      }
    }

    // 解：必有黑点画实心块；「两者皆可」里当前取黑的格画半调块（同色更淡），
    // 以便在满尺寸缩略图里仍能看出首解形状，同时与必黑一眼区分。
    if (res) {
      const cEitherBlack = cssVar('--either-black');
      for (let y = 0; y < S.H; y++) {
        for (let x = 0; x < S.W; x++) {
          const id = idOf(x, y);
          if (!sol[id]) continue;
          const px = gut + x * cs, py = gut + y * cs;
          if (cls[id] === CLS.BLACK) {
            drawBlock(px, py, cs, cBlack, cBlackInk, 1);
          } else if (cls[id] === CLS.EITHER) {
            drawBlock(px, py, cs, cEitherBlack, cEitherInk, 0);
          }
        }
      }
    }

    // 网格线
    if (cs >= 5) {
      ctx.strokeStyle = cLine;
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      for (let x = 0; x <= S.W; x++) {
        const px = gut + x * cs + 0.25;
        ctx.moveTo(px, gut); ctx.lineTo(px, gut + S.H * cs);
      }
      for (let y = 0; y <= S.H; y++) {
        const py = gut + y * cs + 0.25;
        ctx.moveTo(gut, py); ctx.lineTo(gut + S.W * cs, py);
      }
      ctx.stroke();
    }

    // 锁格：粗框 + 角标。锁黑红实线方框、锁白蓝虚线方框，与解的填充视觉分离
    if (showLocks) {
      for (const id of S.black) {
        const [x, y] = coordOf(id);
        drawLock(gut + x * cs, gut + y * cs, cs, cLockB, false);
      }
      for (const id of S.white) {
        const [x, y] = coordOf(id);
        drawLock(gut + x * cs, gut + y * cs, cs, cLockW, true);
      }
    }

    // 超限行列整行整列描边
    if (badRows.size || badCols.size) {
      ctx.save();
      ctx.strokeStyle = cConflict;
      ctx.lineWidth = 2;
      for (const y of badRows) ctx.strokeRect(gut + 1, gut + y * cs + 1, S.W * cs - 2, cs - 2);
      for (const x of badCols) ctx.strokeRect(gut + x * cs + 1, gut + 1, cs - 2, S.H * cs - 2);
      ctx.restore();
    }

    // 悬停高亮
    if (S.hover) {
      const [hx, hy] = S.hover;
      ctx.save();
      ctx.strokeStyle = cInk;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(gut + hx * cs + 0.75, gut + hy * cs + 0.75, cs - 1.5, cs - 1.5);
      ctx.restore();
    }

    // 无解时的行集 / 列集高亮
    if (S.result && !S.result.feasible && S.result.phase === 'residual' && S.result.witness) {
      const w = S.result.witness;
      ctx.save();
      ctx.strokeStyle = cConflict;
      ctx.lineWidth = 2;
      for (const y of w.rowSet) {
        ctx.strokeRect(gut + 1, gut + y * cs + 1, S.W * cs - 2, cs - 2);
      }
      for (const x of w.colSet) {
        ctx.strokeRect(gut + x * cs + 1, gut + 1, cs - 2, S.H * cs - 2);
      }
      ctx.fillStyle = 'rgba(217,79,155,0.10)';
      for (const y of w.rowSet) for (const x of w.colSet) {
        ctx.fillRect(gut + x * cs, gut + y * cs, cs, cs);
      }
      ctx.restore();
    }
  }

  function drawBlock(px, py, cs, fill, ink, solid) {
    const pad = cs >= 10 ? 1 : 0;
    ctx.fillStyle = fill;
    ctx.fillRect(px + pad, py + pad, cs - pad * 2, cs - pad * 2);
    if (!solid && cs < 7) return;
    if (cs >= 14) {
      // 中央一个小点：黑格实心块，皆可格用空心点，提示“这只是一种补法”
      ctx.beginPath();
      ctx.arc(px + cs / 2, py + cs / 2, Math.max(1.5, cs * 0.12), 0, Math.PI * 2);
      if (solid) {
        ctx.fillStyle = ink;
        ctx.fill();
      } else {
        ctx.strokeStyle = ink;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    } else if (!solid && cs >= 7) {
      ctx.fillStyle = ink;
      ctx.fillRect(px + cs / 2 - 1, py + cs / 2 - 1, 2, 2);
    }
  }

  function drawLock(px, py, cs, color, dashed) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.5, Math.min(3, cs * 0.18));
    if (dashed) ctx.setLineDash([Math.max(2, cs * 0.28), Math.max(2, cs * 0.22)]);
    const inset = ctx.lineWidth / 2 + 0.5;
    ctx.strokeRect(px + inset, py + inset, cs - inset * 2, cs - inset * 2);
    ctx.restore();
    // 左上角小三角补充区分（打印 / 色盲友好）
    if (cs >= 8) {
      ctx.fillStyle = color;
      const t = Math.max(3, cs * 0.3);
      ctx.beginPath();
      ctx.moveTo(px + 1, py + 1);
      ctx.lineTo(px + 1 + t, py + 1);
      ctx.lineTo(px + 1, py + 1 + t);
      ctx.closePath();
      ctx.fill();
    }
  }

  // ------------------------------------------------------------ 结果面板
  function renderResult() {
    const r = S.result;
    if (!r) {
      els.resultBody.innerHTML = '<p class="placeholder">输入已改动，等待重新求解。</p>';
      return;
    }
    if (r.feasible) {
      const c = r.stats.classCounts;
      const total = r.size.H * r.size.W;
      els.resultBody.innerHTML = `
        <p><span class="badge ok">可行</span> 已按行展开、0 在 1 之前的字典序给出最简解（P4）。</p>
        <div class="count-row">
          <span class="count-chip either">两者皆可 <b>${c.either}</b></span>
          <span class="count-chip black">必黑 <b>${c.black}</b></span>
          <span class="count-chip white">必白 <b>${c.white}</b></span>
        </div>
        <p class="term-explain">分类基于全部可行解（怀疑某格另有补法时，会标成「两者皆可」），共 ${total} 格。</p>
        <h3>首解（P4）</h3>
        <div class="matrix-peek">${escapeHtml(previewMatrix(r, 18, 39))}</div>
        <dl class="kv">
          <dt>首解黑格数</dt><dd>${r.stats.blackCount}</dd>
          <dt>交替翻转次数</dt><dd>${r.stats.flips}</dd>
          <dt>强连通分量</dt><dd>${r.stats.components}（${r.stats.arcs} 条交换弧）</dd>
          <dt>耗时</dt><dd>流 ${fmtMs(r.timings.flow)} · 最简 ${fmtMs(r.timings.lex)} · 分类 ${fmtMs(r.timings.classify)}</dd>
        </dl>
        <p class="term-explain">格内实心块 = 必黑；空心点块 = 两者皆可（当前取黑）；没有块 = 必白或当前取白。</p>`;
    } else if (r.phase === 'direct') {
      const rows = r.violations.filter(v => v.scope === 'row');
      const cols = r.violations.filter(v => v.scope === 'column');
      const total = r.violations.filter(v => v.scope === 'total');
      els.resultBody.innerHTML = `
        <p><span class="badge bad">无解</span> 存在直接超限的行 / 列，无需流动即可判定。</p>
        ${total.map(v => `<p class="term-explain">${escapeHtml(v.detail)}。</p>`).join('')}
        ${rows.length ? `<h3>超限行（${rows.length}）</h3><ul class="violation-list">${rows.map(v =>
          `<li><span class="tag">行 ${v.index}</span>${escapeHtml(v.detail)}</li>`).join('')}</ul>` : ''}
        ${cols.length ? `<h3>超限列（${cols.length}）</h3><ul class="violation-list">${cols.map(v =>
          `<li><span class="tag">列 ${v.index}</span>${escapeHtml(v.detail)}</li>`).join('')}</ul>` : ''}
        <p class="term-explain">解除对应锁格或调整行列和后再求解；当前不可导出。</p>`;
    } else {
      const w = r.witness;
      els.resultBody.innerHTML = `
        <p><span class="badge bad">无解</span> 各行、各列单独看都不超限，但锁格消去后仍不可行。</p>
        <h3>容量核对式</h3>
        <div class="formula">
          <span class="lhs">${w.demand}</span><span class="op"> &gt; </span>${w.colCapacity}<span class="op"> + </span>${w.otherAvailable}
          <span class="note">行集 R 的剩余需求 ${w.demand} &gt; 所选列集 C 的剩余容量 ${w.colCapacity} + 其余列可用格数 ${w.otherAvailable}</span>
        </div>
        <h3>行集 R（${w.rowSet.length} 行）</h3>
        <p class="set-list">${w.rowSet.join(', ')}</p>
        <h3>列集 C（${w.colSet.length} 列）</h3>
        <p class="set-list">${w.colSet.join(', ')}</p>
        <h3>核对明细</h3>
        <table class="mini-table">
          <thead><tr><th>项</th><th class="num">值</th><th>说明</th></tr></thead>
          <tbody>
            <tr><td>Σ 行集剩余需求</td><td class="num">${w.demand}</td><td>行集内每行在锁格之后还要填的黑格数之和</td></tr>
            <tr><td>Σ 列集剩余容量</td><td class="num">${w.colCapacity}</td><td>列集内每列在锁格之后还能容纳的黑格数之和</td></tr>
            <tr><td>其余列可用格</td><td class="num">${w.otherAvailable}</td><td>行集的行在列集之外的未锁格数</td></tr>
            <tr><td>差额</td><td class="num">${w.slack}</td><td>需求超出容量的部分，&gt; 0 即不可行</td></tr>
          </tbody>
        </table>
        <h3>行集明细</h3>
        <table class="mini-table">
          <thead><tr><th>行</th><th class="num">行和</th><th class="num">锁黑</th><th class="num">剩余</th></tr></thead>
          <tbody>${w.rowFull.map(e => `<tr><td>${e.index}</td><td class="num">${e.sum}</td><td class="num">${e.locked}</td><td class="num">${e.remaining}</td></tr>`).join('')}</tbody>
        </table>
        <h3>列集明细</h3>
        <table class="mini-table">
          <thead><tr><th>列</th><th class="num">列和</th><th class="num">锁黑</th><th class="num">剩余</th></tr></thead>
          <tbody>${w.colFull.map(e => `<tr><td>${e.index}</td><td class="num">${e.sum}</td><td class="num">${e.locked}</td><td class="num">${e.remaining}</td></tr>`).join('')}</tbody>
        </table>
        <p class="term-explain">画布上以洋红描出的行列即此 R / C；该反证可由输入直接复核。当前不可导出。</p>`;
    }
  }

  function fmtMs(v) {
    if (v === undefined || v === null) return '—';
    return v < 10 ? v.toFixed(1) + 'ms' : Math.round(v) + 'ms';
  }

  function previewMatrix(r, maxRows, maxCols) {
    const { H, W } = r.size;
    const A = r.first.cells;
    const lines = [];
    const rows = Math.min(H, maxRows);
    const cols = Math.min(W, maxCols);
    for (let y = 0; y < rows; y++) {
      let s = '';
      for (let x = 0; x < cols; x++) s += A[y * W + x] ? '1' : '0';
      if (cols < W) s += '…';
      lines.push(s);
    }
    if (rows < H) lines.push('…（共 ' + H + ' 行）');
    return lines.join('\n');
  }

  // ------------------------------------------------------------ 悬停详情
  function renderDetail() {
    if (!S.hover) {
      els.detailBody.innerHTML = '<p class="placeholder">把鼠标移到格子上查看行列和、锁定与分类。</p>';
      return;
    }
    const [x, y] = S.hover;
    const id = idOf(x, y);
    const lockedBlack = S.black.has(id), lockedWhite = S.white.has(id);
    const r = S.result;
    const tags = [];
    if (lockedBlack) tags.push('<span class="tag lockb">人工锁黑</span>');
    if (lockedWhite) tags.push('<span class="tag lockw">人工锁白</span>');
    if (r && r.feasible) {
      const c = r.cls[id];
      const val = r.first.cells[id] ? 1 : 0;
      const label = c === CLS.EITHER ? '两者皆可' : (c === CLS.BLACK ? '必黑' : '必白');
      tags.push(`<span class="tag ${c === CLS.EITHER ? 'e' : c === CLS.BLACK ? 'b' : 'w'}">${label}</span>`);
      const sw = `<span class="swatch" style="background:${c === CLS.EITHER ? 'var(--either-black)' : c === CLS.BLACK ? 'var(--black)' : 'var(--white)'}"></span>`;
      els.detailBody.innerHTML = `
        <div class="cell-line">${sw}<b class="mono">[${x}, ${y}]</b><span style="color:var(--ink-dim)">x=列, y=行</span></div>
        <div class="taglist">${tags.join('')}</div>
        <dl class="kv">
          <dt>首解取值</dt><dd>${val}${lockedBlack ? '（锁黑）' : lockedWhite ? '（锁白）' : ''}</dd>
          <dt>该行和</dt><dd>${S.rowSums[y]} / ${S.W}</dd>
          <dt>该列和</dt><dd>${S.colSums[x]} / ${S.H}</dd>
        </dl>
        <p class="term-explain">${explainCell(x, y, c)}</p>`;
    } else {
      els.detailBody.innerHTML = `
        <div class="cell-line"><b class="mono">[${x}, ${y}]</b><span style="color:var(--ink-dim)">x=列, y=行</span></div>
        <div class="taglist">${tags.join('') || '<span class="tag">未锁</span>'}</div>
        <dl class="kv">
          <dt>该行和</dt><dd>${S.rowSums[y]} / ${S.W}</dd>
          <dt>该列和</dt><dd>${S.colSums[x]} / ${S.H}</dd>
        </dl>
        <p class="term-explain">${r ? '当前无解，不给出逐格分类。' : '尚未求解，不给出逐格分类。'}</p>`;
    }
  }

  function explainCell(x, y, c) {
    if (c === CLS.EITHER) {
      return '存在另一组可行补法在此格取相反值（该格位于交替环上），所以只能标为「两者皆可」。';
    }
    if (c === CLS.BLACK) {
      return '全部可行解中此格都为黑：若把它改成白，行和 / 列和无法同时满足。';
    }
    return '全部可行解中此格都为白：若把它改成黑，行和 / 列和无法同时满足。';
  }

  // ------------------------------------------------------------ 交互：画布
  function eventToCell(ev) {
    const rect = els.canvas.getBoundingClientRect();
    const px = ev.clientX - rect.left, py = ev.clientY - rect.top;
    const gut = gutter(), cs = cellSize();
    const x = Math.floor((px - gut) / cs), y = Math.floor((py - gut) / cs);
    if (x < 0 || y < 0 || x >= S.W || y >= S.H) return null;
    return [x, y];
  }

  let painting = false;
  let paintMode = null;
  let visited = null;

  els.canvas.addEventListener('pointerdown', (ev) => {
    const c = eventToCell(ev);
    if (!c) return;
    els.canvas.setPointerCapture(ev.pointerId);
    painting = true;
    visited = new Set();
    const id = idOf(c[0], c[1]);
    paintMode = S.mode;
    paintCell(id);
    visited.add(id);
    S.hover = c;
    afterPaint();
  });
  els.canvas.addEventListener('pointermove', (ev) => {
    const c = eventToCell(ev);
    if (!c) {
      if (S.hover) { S.hover = null; draw(); renderDetail(); }
      els.hoverTip.hidden = true;
      return;
    }
    if (S.hover && S.hover[0] === c[0] && S.hover[1] === c[1] && !painting) return;
    S.hover = c;
    if (painting) {
      const id = idOf(c[0], c[1]);
      if (!visited.has(id)) {
        paintCell(id);
        visited.add(id);
      }
    }
    draw();
    renderDetail();
    showHoverTip(c, ev);
  });
  const endPaint = () => {
    if (!painting) return;
    painting = false;
    afterPaint();
  };
  els.canvas.addEventListener('pointerup', endPaint);
  els.canvas.addEventListener('pointercancel', endPaint);
  els.canvas.addEventListener('pointerleave', () => {
    els.hoverTip.hidden = true;
    if (!painting) { S.hover = null; draw(); renderDetail(); }
  });

  function showHoverTip(c, ev) {
    const [x, y] = c;
    const id = idOf(x, y);
    const parts = [`[${x},${y}]`];
    if (S.black.has(id)) parts.push('锁黑');
    else if (S.white.has(id)) parts.push('锁白');
    if (S.result && S.result.feasible) {
      const k = S.result.cls[id];
      parts.push(k === CLS.EITHER ? '皆可' : k === CLS.BLACK ? '必黑' : '必白');
      parts.push('解=' + (S.result.first.cells[id] ? 1 : 0));
    }
    els.hoverTip.textContent = parts.join(' · ');
    const rect = els.canvasStage.getBoundingClientRect();
    els.hoverTip.style.left = (ev.clientX - rect.left) + 'px';
    els.hoverTip.style.top = (ev.clientY - rect.top) + 'px';
    els.hoverTip.hidden = false;
  }

  function afterPaint() {
    updateLockCounts();
    invalidate();
    draw();
    renderDetail();
    if (els.autoSolve.checked) scheduleAutoSolve();
  }

  // ------------------------------------------------------------ 交互：面板
  for (const btn of document.querySelectorAll('.mode')) {
    btn.addEventListener('click', () => {
      S.mode = btn.dataset.mode;
      for (const b of document.querySelectorAll('.mode')) b.classList.toggle('active', b === btn);
    });
  }

  els.btnSample.addEventListener('click', () => {
    try { loadSample(); } catch (err) { updateStatus('bad', '样例载入失败：' + err.message); }
  });
  els.btnReset.addEventListener('click', () => {
    try { loadSample(); } catch (err) { updateStatus('bad', '还原失败：' + err.message); }
  });
  els.btnClearLocks.addEventListener('click', () => {
    S.black.clear(); S.white.clear();
    afterPaint();
  });
  els.fileInput.addEventListener('change', async () => {
    const file = els.fileInput.files && els.fileInput.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const obj = JSON.parse(text);
      loadInput(obj, file.name);
    } catch (err) {
      updateStatus('bad', '导入失败：' + err.message);
    } finally {
      els.fileInput.value = '';
    }
  });
  els.zoom.addEventListener('input', () => {
    S.zoom = Number(els.zoom.value);
    els.zoomOut.value = String(S.zoom);
    draw();
  });
  els.btnFit.addEventListener('click', () => {
    fitZoom();
  });
  els.showClasses.addEventListener('change', draw);
  els.showLocks.addEventListener('change', draw);
  els.btnSolve.addEventListener('click', () => solveNow());
  els.autoSolve.addEventListener('change', () => {
    if (els.autoSolve.checked) solveNow();
    else { S.dirty = true; invalidate(); }
  });

  function fitZoom() {
    const avail = els.canvasScroll.clientWidth - gutter() - 24;
    if (!S.W || avail <= 0) return;
    const z = Math.max(3, Math.min(28, Math.floor(avail / S.W)));
    S.zoom = z;
    els.zoom.value = String(z);
    els.zoomOut.value = String(z);
    draw();
  }

  // ------------------------------------------------------------ 导出
  function currentExportState() {
    // 页面层的双保险：结果指纹 + 引擎层逐项核对输入
    if (!(S.result && S.result.feasible && S.resultFingerprint === fingerprint())) {
      updateExportState();
      return null;
    }
    try {
      return E.exportState(S.result, inputObject());
    } catch (err) {
      updateStatus('bad', '导出被拒绝：' + err.message);
      S.result = null;
      S.resultFingerprint = null;
      updateExportState();
      renderResult();
      draw();
      return null;
    }
  }

  els.btnExportJson.addEventListener('click', () => {
    const payload = currentExportState();
    if (!payload) return;
    download('orthogonal-density-state.json', JSON.stringify(payload, null, 2));
  });
  els.btnExportP4.addEventListener('click', () => {
    const payload = currentExportState();
    if (!payload) return;
    const lines = [];
    lines.push(`# P4（按行展开，0 在 1 之前的最小解） ${payload.size.rows}×${payload.size.columns}`);
    lines.push(`# 校验和 ${payload.checksum}`);
    for (const row of payload.solution_p4) lines.push(row);
    download('orthogonal-density-p4.txt', lines.join('\n') + '\n');
  });

  function download(name, text) {
    const blob = new Blob([text], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // ------------------------------------------------------------ 启动
  function boot() {
    els.footBuild.textContent = '引擎 ' + (E && E.version ? E.version : 'v1') + ' · 上限 160×160';
    els.zoomOut.value = String(S.zoom);
    // file:// 下 fetch 样例可能受限，直接用内置副本，保证双击即可用
    loadSample();
    draw();
    fitZoom();
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: light)');
      const onChange = () => draw();
      if (mq.addEventListener) mq.addEventListener('change', onChange);
    }
  }

  window.addEventListener('resize', () => draw());
  boot();
})();
