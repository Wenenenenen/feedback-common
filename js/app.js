/*
 * app.js — 净画幅/角标落位校片台 页面主控
 * 职责：案例载入（zip/json/ppm/内嵌样例）、双 Canvas 联动渲染、
 *       监看角标框拖动/手柄/键盘/输入、虚拟列表、求交回算展示、JSON 导出。
 * 几何全部走 js/geometry.js 的精确分数管线，本文件只做交互与渲染。
 */
'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const RatAPI = window.Rat;
  const R = RatAPI.Rat;
  const G = window.Geometry;
  const PPM = window.PPM;
  const ZipIO = window.ZipIO;

  const MON_BACKING_SCALE = 8;   // 监看画布：每 M 单位 8  backing px
  const SRC_BACKING_MAX = 8;     // 源画布：每源像素最多 8 backing px
  const LIST_ROW_H = 47;

  // 24 色区分调色板（按角标编号取色）
  const PALETTE = [
    '#5b9dff', '#ff6b6b', '#4fd08a', '#ffb454', '#c792ea', '#37c3d6',
    '#f78fb3', '#9be564', '#ffd166', '#4dd0e1', '#ef5350', '#66bb6a',
    '#ab47bc', '#26c6da', '#ffa726', '#7e57c2', '#29b6f6', '#ec407a',
    '#9ccc65', '#ffca28', '#26a69a', '#5c6bc0', '#f06292', '#8d6e63',
  ];
  const markColor = (id) => PALETTE[((Math.abs(Number(id)) | 0) % PALETTE.length + PALETTE.length) % PALETTE.length];
  const sameId = (a, b) => String(a) === String(b);
  const numOf = (v) => (v && typeof v === 'object' && 'n' in v ? RatAPI.toNumber(v) : Number(v));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function hexA(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  const state = {
    caseName: '—',
    rawConfig: null,
    ppm: null,
    masterCanvas: null,
    srcScale: 8,
    monScale: 8,
    pipe: null,
    marks: [],                 // [{ id, box: [Rat,Rat,Rat,Rat] }]（监看 M 坐标）
    results: new Map(),       // id -> computeMark 结果
    fit: 'contain',
    selectedId: null,
    hoverId: null,
    filter: '',
    opts: { chroma: true, raw: true, labels: false, link: true },
    drag: null,
    raf: false,
    toastTimer: null,
  };

  // -------------------------------------------------------------------------
  // 通用 UI
  // -------------------------------------------------------------------------
  function toast(msg, kind) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { t.className = 'toast' + (kind ? ' ' + kind : ''); }, 2600);
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function ppmToCanvas(ppm) {
    const cv = document.createElement('canvas');
    cv.width = ppm.width; cv.height = ppm.height;
    const ctx = cv.getContext('2d');
    const img = PPM.toImageData(ppm, window.ImageData);
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  // -------------------------------------------------------------------------
  // 案例载入
  // -------------------------------------------------------------------------
  function resizeSrcCanvas() {
    const cv = $('src-canvas');
    const p = state.ppm;
    const ss = Math.max(1, Math.min(SRC_BACKING_MAX, Math.floor(1024 / p.width), Math.floor(1024 / p.height)));
    state.srcScale = ss;
    cv.width = p.width * ss;
    cv.height = p.height * ss;
  }

  function resizeMonCanvas() {
    const cv = $('mon-canvas');
    const cfg = state.rawConfig;
    const Mw = Number(cfg.monitor[0]);
    const Mh = Number(cfg.monitor[1]);
    const ms = Math.max(2, Math.min(MON_BACKING_SCALE, Math.floor(1536 / Mw), Math.floor(1536 / Mh)));
    state.monScale = ms;
    cv.width = Math.round(Mw * ms);
    cv.height = Math.round(Mh * ms);
  }

  /** 应用一份 delivery 配置（可保留已载入母版）。 */
  function applyConfig(config, caseName) {
    if (!config || !Array.isArray(config.clean) || !Array.isArray(config.monitor)) {
      throw new Error('配置缺少 clean / monitor 字段');
    }
    G.buildPipeline(config); // 先校验（rotation/sar/尺寸）
    state.rawConfig = config;
    state.fit = config.fit === 'cover' ? 'cover' : 'contain';
    state.marks = (config.marks || []).map((m) => ({ id: m.id, box: G.parseRect(m.box) }));
    state.filter = '';
    $('mark-filter').value = '';
    state.selectedId = state.marks.length ? state.marks[0].id : null;
    state.hoverId = null;
    if (caseName) state.caseName = caseName;
    resizeMonCanvas();
    rebuildPipeline();
    $('config-json').value = JSON.stringify(config, null, 2);
    $('config-json').classList.remove('bad');
    syncFitButtons();
    refreshAll();
  }

  function loadCase(pkg) {
    if (pkg.ppmBytes) {
      state.ppm = PPM.decode(pkg.ppmBytes);
      state.masterCanvas = ppmToCanvas(state.ppm);
      resizeSrcCanvas();
    }
    if (!state.ppm) throw new Error('案例缺少母版 PPM');
    applyConfig(pkg.config, pkg.name || state.caseName);
    $('case-name').textContent =
      `${state.caseName} · 母版 ${state.ppm.width}×${state.ppm.height} · 角标 ${state.marks.length} 个`;
  }

  async function boot() {
    let loaded = false;
    // 1) 通过 http 服务时直接读仓库里的官方 zip（最贴近交付用法）
    try {
      const resp = await fetch('samples/clean-window-cases.zip');
      if (resp.ok) {
        const zip = await ZipIO.readZip(new Uint8Array(await resp.arrayBuffer()));
        const picked = ZipIO.pickCaseFiles(zip);
        if (picked) {
          loadCase({ config: picked.config, ppmBytes: picked.ppmBytes, name: 'samples/clean-window-cases.zip' });
          loaded = true;
        }
      }
    } catch (e) { /* file:// 或无服务：走内嵌样例 */ }
    // 2) 内嵌同份样例
    if (!loaded) {
      const sc = window.SAMPLE_CASE;
      if (!sc) throw new Error('无内置样例');
      loadCase({ config: sc.config, ppmBytes: base64ToBytes(sc.ppmBase64), name: '内置样例 clean-window-cases' });
    }
    document.body.dataset.ready = '1';
    console.log('[校片台] 就绪：', state.caseName, state.marks.length, '个角标');
  }

  // -------------------------------------------------------------------------
  // 管线与结果
  // -------------------------------------------------------------------------
  function rebuildPipeline() {
    const cfg = Object.assign({}, state.rawConfig, { fit: state.fit });
    state.pipe = G.buildPipeline(cfg);
    state.results = new Map();
    for (const m of state.marks) state.results.set(m.id, G.computeMark(state.pipe, m));
  }

  function allResults() { return state.marks.map((m) => state.results.get(m.id)); }
  function selectedMark() { return state.marks.find((m) => sameId(m.id, state.selectedId)) || null; }

  function recomputeMark(mk) {
    const r = G.computeMark(state.pipe, mk);
    state.results.set(mk.id, r);
    return r;
  }

  function setFit(mode) {
    if (mode === state.fit) return;
    state.fit = mode;
    rebuildPipeline();
    syncFitButtons();
    renderChain();
    updateStats();
    syncEditor();
    scheduleRender();
    renderList();
    toast(`监看落位切换为 ${mode === 'contain' ? '居中完整显示 contain' : '居中铺满 cover'}`);
  }

  function syncFitButtons() {
    document.querySelectorAll('#fit-seg button').forEach((b) => {
      b.classList.toggle('active', b.dataset.fit === state.fit);
    });
    const p = state.pipe;
    if (p) {
      $('fit-hint').innerHTML =
        `倍率 <code>k = ${RatAPI.fracText(p.k)}</code> ≈ ${RatAPI.decText(p.k, 5)}；` +
        `缩放后净画幅 ${RatAPI.decText(p.sw, 3)}×${RatAPI.decText(p.sh, 3)}（M 单位）；` +
        `居中偏移 ox=${RatAPI.fracText(p.ox)}，oy=${RatAPI.fracText(p.oy)}。` +
        (state.fit === 'contain' ? ' 完整显示，短轴方向留黑边。' : ' 铺满监看，超出部分居中裁掉。');
    }
  }

  // -------------------------------------------------------------------------
  // 变换链面板
  // -------------------------------------------------------------------------
  function chainRow(dt, ddExact, ddApprox) {
    return `<dt>${dt}</dt><dd><span class="exact">${ddExact}</span>` +
      (ddApprox != null ? `<span class="approx">≈ ${ddApprox}</span>` : '') + `</dd>`;
  }
  function rectText(rect, digits) {
    return '[' + rect.map((v) => RatAPI.decText(v, digits || 3)).join(', ') + ']';
  }
  function fracRectText(rect) {
    return '[' + rect.map((v) => RatAPI.fracText(v)).join(', ') + ']';
  }

  function renderChain() {
    const p = state.pipe, ppm = state.ppm;
    if (!p) return;
    const rows = [];
    rows.push(chainRow('母版 PPM', `${ppm.width}×${ppm.height} px`));
    rows.push(chainRow('净画幅 clean（源边）', fracRectText(p.clean),
      `${RatAPI.decText(p.Wc, 3)}×${RatAPI.decText(p.Hc, 3)}`));
    rows.push(chainRow('像素宽高比 SAR', RatAPI.fracText(p.sar), RatAPI.decText(p.sar, 4)));
    rows.push(chainRow('顺时针旋转', `${p.theta}°`));
    rows.push('<div class="chain-sep"></div>');
    rows.push(chainRow('SAR 后 A 空间', `${RatAPI.fracText(p.Wa)}×${RatAPI.fracText(p.Ha)}`,
      `${RatAPI.decText(p.Wa, 3)}×${RatAPI.decText(p.Ha, 3)}`));
    rows.push(chainRow('旋转归零 P 空间', `${RatAPI.fracText(p.Wp)}×${RatAPI.fracText(p.Hp)}`,
      `${RatAPI.decText(p.Wp, 3)}×${RatAPI.decText(p.Hp, 3)}`));
    rows.push(chainRow('监看框 monitor', `${RatAPI.fracText(p.Mw)}×${RatAPI.fracText(p.Mh)}`));
    rows.push(chainRow('落位倍率 k', RatAPI.fracText(p.k), RatAPI.decText(p.k, 5)));
    rows.push(chainRow('居中偏移 (ox,oy)', `(${RatAPI.fracText(p.ox)}, ${RatAPI.fracText(p.oy)})`,
      `(${RatAPI.decText(p.ox, 3)}, ${RatAPI.decText(p.oy, 3)})`));
    rows.push(chainRow('实际显示内容 D', fracRectText(p.displayedM), rectText(p.displayedM, 2)));
    $('chain').innerHTML = rows.join('');
  }

  // -------------------------------------------------------------------------
  // 统计
  // -------------------------------------------------------------------------
  function updateStats() {
    const total = state.marks.length;
    let ok = 0;
    for (const m of state.marks) if (state.results.get(m.id) && state.results.get(m.id).exportRect) ok++;
    const empty = total - ok;
    $('stat-total').textContent = total;
    $('stat-ok').textContent = ok;
    $('stat-empty').textContent = empty;
    $('h-total').textContent = total;
    $('h-ok').textContent = ok;
    $('h-empty').textContent = empty;
    $('pill-case').querySelector('b').textContent = state.caseName.length > 18 ? state.caseName.slice(0, 17) + '…' : state.caseName;
  }

  function refreshAll() {
    renderChain();
    syncFitButtons();
    updateStats();
    syncEditor();
    renderList();
    scheduleRender();
  }

  // -------------------------------------------------------------------------
  // Canvas 渲染
  // -------------------------------------------------------------------------
  function addRectPath(path, rect) {
    const l = numOf(rect[0]), t = numOf(rect[1]);
    const r = numOf(rect[2]), b = numOf(rect[3]);
    path.rect(l, t, r - l, b - t);
  }

  function renderSource() {
    const cv = $('src-canvas');
    const ctx = cv.getContext('2d');
    const ppm = state.ppm, p = state.pipe;
    if (!ppm || !p) return;
    const SS = cv.width / ppm.width;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#0a0d12';
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(state.masterCanvas, 0, 0, cv.width, cv.height);

    ctx.save();
    ctx.scale(SS, SS);

    // 2px 色度格（4:2:0 色度样值对齐的偶数网格）
    if (state.opts.chroma) {
      ctx.lineWidth = 0.07;
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.beginPath();
      for (let x = 0; x <= ppm.width; x += 2) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, ppm.height); }
      for (let y = 0; y <= ppm.height; y += 2) { ctx.moveTo(0, y + 0.5); ctx.lineTo(ppm.width, y + 0.5); }
      ctx.stroke();
    }

    // 净画幅（分数边界）
    const c = p.clean;
    const cl = numOf(c[0]), ct = numOf(c[1]), cr = numOf(c[2]), cb = numOf(c[3]);
    ctx.fillStyle = 'rgba(55,195,214,0.07)';
    ctx.fillRect(cl, ct, cr - cl, cb - ct);
    ctx.lineWidth = 0.22;
    ctx.strokeStyle = '#37c3d6';
    ctx.strokeRect(cl, ct, cr - cl, cb - ct);
    ctx.font = '700 2.3px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'bottom';
    const label = `净画幅 ${fracRectText(c)}`;
    const lw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(10,13,18,0.72)';
    ctx.fillRect(cl, Math.max(0, ct - 2.9), lw + 1.2, 2.7);
    ctx.fillStyle = '#7fe7f2';
    ctx.fillText(label, cl + 0.5, Math.max(2.4, ct - 0.5));

    // 回算原始分数框（琥珀虚线，批量一条路径）
    if (state.opts.raw) {
      const rawPath = new Path2D();
      let any = false;
      for (const m of state.marks) {
        const r = state.results.get(m.id);
        if (r && r.sourceRaw) { addRectPath(rawPath, r.sourceRaw); any = true; }
      }
      if (any) {
        ctx.setLineDash([1.0, 0.7]);
        ctx.lineWidth = 0.15;
        ctx.strokeStyle = 'rgba(255,180,84,0.95)';
        ctx.stroke(rawPath);
        ctx.setLineDash([]);
      }
    }

    // 最终偶数回写框（按颜色分桶批量）
    const buckets = new Map();
    for (const m of state.marks) {
      const r = state.results.get(m.id);
      if (!r || !r.exportRect) continue;
      const col = markColor(m.id);
      if (!buckets.has(col)) buckets.set(col, new Path2D());
      addRectPath(buckets.get(col), r.exportRect);
    }
    for (const [col, path] of buckets) {
      ctx.fillStyle = hexA(col, 0.10);
      ctx.fill(path);
      ctx.lineWidth = 0.18;
      ctx.strokeStyle = col;
      ctx.stroke(path);
    }

    // 聚焦（选中优先，否则悬停联动）
    const focusId = state.selectedId != null ? state.selectedId : (state.opts.link ? state.hoverId : null);
    if (focusId != null) {
      const mk = state.marks.find((m) => sameId(m.id, focusId));
      const r = mk && state.results.get(mk.id);
      if (r && r.exportRect) {
        const fp = new Path2D();
        addRectPath(fp, r.exportRect);
        ctx.lineWidth = 0.55;
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.stroke(fp);
        ctx.lineWidth = 0.26;
        ctx.strokeStyle = markColor(mk.id);
        ctx.stroke(fp);
      }
    }
    ctx.restore();
  }

  function renderMonitor() {
    const cv = $('mon-canvas');
    const ctx = cv.getContext('2d');
    const p = state.pipe;
    if (!p) return;
    const MS = state.monScale;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#0a0d12';
    ctx.fillRect(0, 0, cv.width, cv.height);

    // 内容层：净画幅局部坐标 -> SAR/旋转/落位 -> M -> backing
    const L2M = G.compose(p.p2m, G.compose(p.a2p, p.l2a));
    const t = G.canvasTransform({ s2m: L2M }, 's2m'); // [a,b,c,d,e,f]（M 单位）
    ctx.setTransform(t[0] * MS, t[1] * MS, t[2] * MS, t[3] * MS, t[4] * MS, t[5] * MS);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      state.masterCanvas,
      numOf(p.Lc), numOf(p.Tc), numOf(p.Wc), numOf(p.Hc), // 源中的净画幅分数裁剪
      0, 0, numOf(p.Wc), numOf(p.Hc)                      // 净画幅局部坐标
    );

    // 叠加层：M 坐标
    ctx.setTransform(MS, 0, 0, MS, 0, 0);

    // 监看框边界
    ctx.lineWidth = 0.34;
    ctx.strokeStyle = 'rgba(231,236,243,0.6)';
    ctx.strokeRect(0.17, 0.17, numOf(p.Mw) - 0.34, numOf(p.Mh) - 0.34);

    // 交区 I 统一淡青填充
    const interPath = new Path2D();
    let hasInter = false;
    for (const m of state.marks) {
      const r = state.results.get(m.id);
      if (r && r.intersectionM) { addRectPath(interPath, r.intersectionM); hasInter = true; }
    }
    if (hasInter) { ctx.fillStyle = 'rgba(55,195,214,0.07)'; ctx.fill(interPath); }

    // 有效角标框按颜色分桶
    const colorBuckets = new Map();
    const emptyNoInter = new Path2D();
    const emptyCollapse = new Path2D();
    for (const m of state.marks) {
      const r = state.results.get(m.id);
      if (r.exportRect) {
        const col = markColor(m.id);
        if (!colorBuckets.has(col)) colorBuckets.set(col, new Path2D());
        addRectPath(colorBuckets.get(col), m.box);
      } else if (r.reason === 'even-collapse') {
        addRectPath(emptyCollapse, m.box);
      } else {
        addRectPath(emptyNoInter, m.box);
      }
    }
    for (const [col, path] of colorBuckets) {
      ctx.lineWidth = 0.17;
      ctx.strokeStyle = col;
      ctx.stroke(path);
    }
    ctx.setLineDash([1.1, 0.8]);
    ctx.lineWidth = 0.2;
    ctx.strokeStyle = '#ff6b6b';
    ctx.stroke(emptyNoInter);
    ctx.strokeStyle = '#ffb454';
    ctx.stroke(emptyCollapse);
    ctx.setLineDash([]);

    // 编号
    const showLabels = state.opts.labels || state.marks.length <= 80;
    if (showLabels) {
      ctx.font = '700 2.1px ui-monospace, Consolas, monospace';
      ctx.textBaseline = 'bottom';
      for (const m of state.marks) {
        const r = state.results.get(m.id);
        const l = numOf(G.orderRect(m.box)[0]);
        const t = numOf(G.orderRect(m.box)[1]);
        const txt = '#' + m.id;
        ctx.lineWidth = 0.55;
        ctx.strokeStyle = 'rgba(5,8,12,0.85)';
        ctx.strokeText(txt, l + 0.3, t - 0.25);
        ctx.fillStyle = r.exportRect ? markColor(m.id) : (r.reason === 'even-collapse' ? '#ffb454' : '#ff6b6b');
        ctx.fillText(txt, l + 0.3, t - 0.25);
      }
    }

    // 聚焦角标：白色 halo + 交区强调 + 手柄
    const focusId = state.selectedId != null ? state.selectedId : (state.opts.link ? state.hoverId : null);
    if (focusId != null) {
      const mk = state.marks.find((m) => sameId(m.id, focusId));
      const r = mk && state.results.get(mk.id);
      if (mk) {
        const ordered = G.orderRect(mk.box);
        const fp = new Path2D();
        addRectPath(fp, ordered);
        ctx.lineWidth = 0.55;
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.stroke(fp);
        ctx.lineWidth = 0.26;
        ctx.strokeStyle = markColor(mk.id);
        ctx.stroke(fp);
        if (r && r.intersectionM && sameId(mk.id, state.selectedId)) {
          const ip = new Path2D();
          addRectPath(ip, r.intersectionM);
          ctx.lineWidth = 0.22;
          ctx.strokeStyle = '#37c3d6';
          ctx.stroke(ip);
        }
        if (sameId(mk.id, state.selectedId)) drawHandles(ctx, ordered);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  const HANDLE_NAMES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  function handlePoints(rect) {
    const [l, t, r, b] = rect.map(numOf);
    const cx = (l + r) / 2, cy = (t + b) / 2;
    return {
      nw: [l, t], n: [cx, t], ne: [r, t], e: [r, cy],
      se: [r, b], s: [cx, b], sw: [l, b], w: [l, cy],
    };
  }
  function drawHandles(ctx, rect) {
    const pts = handlePoints(rect);
    const s = 1.15;
    for (const name of HANDLE_NAMES) {
      const [x, y] = pts[name];
      ctx.fillStyle = '#0e1116';
      ctx.strokeStyle = '#37c3d6';
      ctx.lineWidth = 0.22;
      ctx.fillRect(x - s / 2, y - s / 2, s, s);
      ctx.strokeRect(x - s / 2, y - s / 2, s, s);
    }
  }
  function hitHandle(mk, pos, tolX, tolY) {
    const pts = handlePoints(G.orderRect(mk.box));
    for (const name of HANDLE_NAMES) {
      const [x, y] = pts[name];
      if (Math.abs(pos.x - x) <= tolX && Math.abs(pos.y - y) <= tolY) return name;
    }
    return null;
  }

  function scheduleRender() {
    if (state.raf) return;
    state.raf = true;
    requestAnimationFrame(() => {
      state.raf = false;
      renderSource();
      renderMonitor();
    });
  }

  // -------------------------------------------------------------------------
  // 虚拟列表
  // -------------------------------------------------------------------------
  function filteredMarks() {
    const q = state.filter.trim();
    if (!q) return state.marks;
    return state.marks.filter((m) => String(m.id).includes(q));
  }

  function renderList() {
    const list = $('mark-list');
    const spacer = $('list-spacer');
    const rows = $('list-rows');
    const items = filteredMarks();
    spacer.style.height = items.length * LIST_ROW_H + 'px';
    const st = list.scrollTop;
    const vh = list.clientHeight || 248;
    const s = Math.max(0, Math.floor(st / LIST_ROW_H) - 3);
    const e = Math.min(items.length, Math.ceil((st + vh) / LIST_ROW_H) + 3);
    rows.style.transform = `translateY(${s * LIST_ROW_H}px)`;
    if (!items.length) {
      rows.innerHTML = '<div class="list-empty">没有匹配的角标</div>';
      return;
    }
    const html = [];
    for (let i = s; i < e; i++) {
      const m = items[i];
      const r = state.results.get(m.id);
      const col = markColor(m.id);
      const mb = G.orderRect(m.box).map((v) => RatAPI.decText(v, 1)).join(', ');
      let sb, cls;
      if (r.exportRect) { sb = '源 → [' + r.exportRect.join(', ') + ']'; cls = 'ok'; }
      else { sb = r.reason === 'even-collapse' ? '空框 · 偶数内收后无面积' : '空框 · 与显示内容无交区'; cls = 'null'; }
      html.push(
        `<div class="mark-row ${sameId(m.id, state.selectedId) ? 'sel' : ''}" data-id="${esc(String(m.id))}" style="height:${LIST_ROW_H}px">` +
        `<span class="dot" style="background:${col}"></span>` +
        `<span class="mid">#${esc(String(m.id))}</span>` +
        `<span class="info"><span class="mb">${mb}</span><br><span class="sb ${cls}">${sb}</span></span></div>`
      );
    }
    rows.innerHTML = html.join('');
  }

  // -------------------------------------------------------------------------
  // 选中检查器 / 输入
  // -------------------------------------------------------------------------
  const INPUT_IDS = ['in-l', 'in-t', 'in-r', 'in-b'];
  function setInputValue(id, value) {
    const el = $(id);
    if (document.activeElement !== el) el.value = value;
  }

  function updateInspector() {
    const mk = selectedMark();
    const box = $('inspect');
    if (!mk) { box.innerHTML = '未选中角标。在监看画面点击角标，或从列表选择。'; return; }
    const r = state.results.get(mk.id);
    const ord = G.orderRect(mk.box);
    const row = (k, v) => `<div class="ir"><span>${k}</span><b>${v}</b></div>`;
    let badge;
    if (r.exportRect) badge = '<span class="badge ok">有效 · 已偶数内收</span>';
    else if (r.reason === 'even-collapse') badge = '<span class="badge collapse">空框 · 内收后无面积</span>';
    else badge = '<span class="badge empty">空框 · 无交区</span>';
    let html = `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">${badge}<span style="color:var(--faint);font-size:11px">id=${esc(String(mk.id))}</span></div>`;
    html += row('监看框 B', rectText(ord, 3));
    if (r.intersectionM) {
      html += row('交区 I（M）', rectText(r.intersectionM, 3));
      html += row('回算源矩形（分数）', fracRectText(r.sourceRaw));
    } else {
      html += row('交区 I', '∅（B 与实际显示内容不相交）');
    }
    if (r.exportRect) html += row('导出源半开矩形', `[${r.exportRect.join(', ')}]`);
    else if (r.snappedBig) {
      const sn = r.snappedBig;
      html += row('偶数内收尝试', `[${sn.l}, ${sn.t}, ${sn.r}, ${sn.b}] → 无正面积`);
    }
    box.innerHTML = html;
  }

  function syncEditor() {
    const mk = selectedMark();
    $('sel-id').textContent = mk ? '#' + mk.id : '—';
    if (!mk) { INPUT_IDS.forEach((id) => { $(id).value = ''; }); updateInspector(); return; }
    const ord = G.orderRect(mk.box);
    setInputValue('in-l', RatAPI.decText(ord[0], 6));
    setInputValue('in-t', RatAPI.decText(ord[1], 6));
    setInputValue('in-r', RatAPI.decText(ord[2], 6));
    setInputValue('in-b', RatAPI.decText(ord[3], 6));
    updateInspector();
  }

  function selectId(id) {
    state.selectedId = state.marks.some((m) => sameId(m.id, id)) ? id : null;
    syncEditor();
    renderList();
    scheduleRender();
  }

  function readEditorInputs() {
    const vals = INPUT_IDS.map((id) => $(id).value.trim());
    if (vals.some((v) => v === '')) return null;
    try { return vals.map((v) => R(v)); }
    catch (e) { return null; }
  }

  function onEditorInput() {
    const mk = selectedMark();
    if (!mk) return;
    const box = readEditorInputs();
    if (!box) return; // 输入中间态（如 “-”）不打断
    mk.box = box;
    recomputeMark(mk);
    updateStats();
    updateInspector();
    renderList();
    scheduleRender();
  }

  function addMarkAt(pos) {
    const p = state.pipe;
    const Mw = numOf(p.Mw), Mh = numOf(p.Mh);
    let cx = pos ? pos.x : Mw / 2;
    let cy = pos ? pos.y : Mh / 2;
    const w = 36, h = 24;
    cx = Math.min(Math.max(cx, w / 2), Mw - w / 2);
    cy = Math.min(Math.max(cy, h / 2), Mh - h / 2);
    const numericIds = state.marks.map((m) => Number(m.id)).filter(Number.isFinite);
    const id = (numericIds.length ? Math.max(...numericIds) : 0) + 1;
    const mk = { id, box: [R(cx - w / 2), R(cy - h / 2), R(cx + w / 2), R(cy + h / 2)] };
    state.marks.push(mk);
    recomputeMark(mk);
    state.selectedId = id;
    updateStats();
    syncEditor();
    renderList();
    scheduleRender();
    toast(`已新增角标 #${id}，可拖动或输入四边`);
    return id;
  }

  function deleteSelected() {
    const mk = selectedMark();
    if (!mk) return;
    state.marks = state.marks.filter((m) => !sameId(m.id, mk.id));
    state.results.delete(mk.id);
    state.selectedId = state.marks.length ? state.marks[Math.min(state.marks.length - 1, 0)].id : null;
    updateStats();
    syncEditor();
    renderList();
    scheduleRender();
    toast(`已删除角标 #${mk.id}`);
  }

  // -------------------------------------------------------------------------
  // 监看画布指针交互
  // -------------------------------------------------------------------------
  function monPos(e) {
    const cv = $('mon-canvas');
    const r = cv.getBoundingClientRect();
    const p = state.pipe;
    return {
      x: (e.clientX - r.left) / r.width * numOf(p.Mw),
      y: (e.clientY - r.top) / r.height * numOf(p.Mh),
      rect: r,
    };
  }

  function hitMark(pos) {
    const p = state.pipe;
    const tolX = 7 * numOf(p.Mw) / $('mon-canvas').getBoundingClientRect().width;
    const tolY = 7 * numOf(p.Mh) / $('mon-canvas').getBoundingClientRect().height;
    for (let i = state.marks.length - 1; i >= 0; i--) {
      const m = state.marks[i];
      const [l, t, r2, b] = G.orderRect(m.box).map(numOf);
      if (pos.x >= l - tolX && pos.x <= r2 + tolX && pos.y >= t - tolY && pos.y <= b + tolY) return m;
    }
    return null;
  }

  function applyBoxFromDrag(mk) {
    recomputeMark(mk);
    updateStats();
    syncEditor();
    renderList();
    scheduleRender();
  }

  function onMonPointerDown(e) {
    if (!state.pipe) return;
    const pos = monPos(e);
    const p = state.pipe;
    const tolX = 7 * numOf(p.Mw) / pos.rect.width;
    const tolY = 7 * numOf(p.Mh) / pos.rect.height;
    const sel = selectedMark();
    if (sel) {
      const h = hitHandle(sel, pos, tolX, tolY);
      if (h) {
        state.drag = { mode: 'resize', id: sel.id, handle: h };
        $('mon-canvas').setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }
    }
    const hit = hitMark(pos);
    if (hit) {
      selectId(hit.id);
      state.drag = { mode: 'move', id: hit.id, start: { x: pos.x, y: pos.y }, orig: hit.box.map((v) => v) };
      $('mon-canvas').setPointerCapture(e.pointerId);
      e.preventDefault();
    } else {
      state.selectedId = null;
      syncEditor();
      renderList();
      scheduleRender();
    }
  }

  function onMonPointerMove(e) {
    if (!state.pipe) return;
    const pos = monPos(e);
    $('mon-coord').textContent = `监看坐标 x=${RatAPI.decText(RatAPI.fromNumber(pos.x), 2)} y=${RatAPI.decText(RatAPI.fromNumber(pos.y), 2)}`;
    const drag = state.drag;
    if (!drag) {
      const h = hitMark(pos);
      const newHover = h ? h.id : null;
      if (!sameId(newHover, state.hoverId)) {
        state.hoverId = newHover;
        scheduleRender();
      }
      const sel = selectedMark();
      if (sel) {
        const p = state.pipe;
        const tolX = 7 * numOf(p.Mw) / pos.rect.width, tolY = 7 * numOf(p.Mh) / pos.rect.height;
        const hh = hitHandle(sel, pos, tolX, tolY);
        $('mon-canvas').style.cursor = hh ? ({ nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' }[hh]) : (h ? 'move' : 'crosshair');
      } else {
        $('mon-canvas').style.cursor = h ? 'move' : 'crosshair';
      }
      return;
    }
    const mk = state.marks.find((m) => sameId(m.id, drag.id));
    if (!mk) { state.drag = null; return; }
    const px = RatAPI.fromNumber(pos.x), py = RatAPI.fromNumber(pos.y);
    if (drag.mode === 'move') {
      // 用按下时的原始框 + 本次总位移，避免逐事件把累计位移重复加到当前框
      const dx = RatAPI.sub(px, RatAPI.fromNumber(drag.start.x));
      const dy = RatAPI.sub(py, RatAPI.fromNumber(drag.start.y));
      mk.box = drag.orig.map((v, i) => RatAPI.add(v, i % 2 === 0 ? dx : dy));
    } else {
      const b = mk.box;
      const set = (edge, val) => { b[edge] = val; };
      switch (drag.handle) {
        case 'nw': set(0, px); set(1, py); break;
        case 'n': set(1, py); break;
        case 'ne': set(2, px); set(1, py); break;
        case 'e': set(2, px); break;
        case 'se': set(2, px); set(3, py); break;
        case 's': set(3, py); break;
        case 'sw': set(0, px); set(3, py); break;
        case 'w': set(0, px); break;
      }
      mk.box = G.orderRect(mk.box);
    }
    applyBoxFromDrag(mk);
  }

  function onMonPointerUp(e) {
    if (state.drag) {
      state.drag = null;
      try { $('mon-canvas').releasePointerCapture(e.pointerId); } catch (_) {}
      renderList();
    }
  }

  function onSrcPointerMove(e) {
    if (!state.ppm) return;
    const cv = $('src-canvas');
    const r = cv.getBoundingClientRect();
    const sx = (e.clientX - r.left) / r.width * state.ppm.width;
    const sy = (e.clientY - r.top) / r.height * state.ppm.height;
    $('src-coord').textContent = `源坐标 x=${sx.toFixed(3)} y=${sy.toFixed(3)}`;
  }

  // -------------------------------------------------------------------------
  // 导出
  // -------------------------------------------------------------------------
  function exportText() {
    return JSON.stringify(G.exportMap(allResults()), null, 2);
  }
  function downloadExport() {
    const text = exportText();
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'marks-source-rects.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('已导出 marks-source-rects.json（按编号映射，空框 null）', 'ok');
  }
  async function copyExport() {
    const text = exportText();
    try {
      await navigator.clipboard.writeText(text);
      toast('导出 JSON 已复制到剪贴板', 'ok');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('导出 JSON 已复制', 'ok'); }
      catch (_) { toast('复制失败，请用“预览 JSON”手动选择', 'err'); }
      ta.remove();
    }
  }
  function openModal() { $('modal-json').textContent = exportText(); $('modal').hidden = false; }
  function closeModal() { $('modal').hidden = true; }

  // -------------------------------------------------------------------------
  // 文件导入 / 拖放
  // -------------------------------------------------------------------------
  async function handleZipFile(file) {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const zip = await ZipIO.readZip(buf);
      const picked = ZipIO.pickCaseFiles(zip);
      if (!picked) { toast('ZIP 内未找到 delivery.json 与 *.ppm', 'err'); return; }
      loadCase({ config: picked.config, ppmBytes: picked.ppmBytes, name: file.name });
      toast(`已载入 ZIP 案例 ${file.name}（${state.marks.length} 角标）`, 'ok');
    } catch (e) { console.error(e); toast('ZIP 解析失败：' + e.message, 'err'); }
  }
  async function handleJsonFile(file) {
    try {
      const cfg = JSON.parse(await file.text());
      applyConfig(cfg, file.name);
      $('case-name').textContent = `${file.name} · 母版 ${state.ppm.width}×${state.ppm.height} · 角标 ${state.marks.length} 个`;
      toast(`已应用配置 ${file.name}（${state.marks.length} 角标，母版保留）`, 'ok');
    } catch (e) { toast('配置 JSON 无效：' + e.message, 'err'); }
  }
  async function handlePpmFile(file) {
    try {
      const ppm = PPM.decode(new Uint8Array(await file.arrayBuffer()));
      state.ppm = ppm;
      state.masterCanvas = ppmToCanvas(ppm);
      resizeSrcCanvas();
      scheduleRender();
      $('case-name').textContent = `${state.caseName} · 母版 ${ppm.width}×${ppm.height} · 角标 ${state.marks.length} 个`;
      toast(`已载入母版 ${file.name}（${ppm.width}×${ppm.height}）`, 'ok');
    } catch (e) { toast('PPM 解码失败：' + e.message, 'err'); }
  }

  function bindFileInput(inputId, handler) {
    $(inputId).addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) handler(f);
      e.target.value = '';
    });
  }

  let dragDepth = 0;
  function bindDragDrop() {
    const ov = $('drop-overlay');
    window.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || ![...(e.dataTransfer.types || [])].includes('Files')) return;
      e.preventDefault(); dragDepth++; ov.classList.add('show');
    });
    window.addEventListener('dragover', (e) => { if (e.dataTransfer) e.preventDefault(); });
    window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) ov.classList.remove('show'); });
    window.addEventListener('drop', async (e) => {
      e.preventDefault(); dragDepth = 0; ov.classList.remove('show');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      const n = f.name.toLowerCase();
      if (n.endsWith('.zip')) await handleZipFile(f);
      else if (n.endsWith('.json')) await handleJsonFile(f);
      else if (n.endsWith('.ppm') || n.endsWith('.p6')) await handlePpmFile(f);
      else toast('不支持的文件类型（请给 .zip / .json / .ppm）', 'err');
    });
  }

  // -------------------------------------------------------------------------
  // 事件绑定
  // -------------------------------------------------------------------------
  function bindEvents() {
    document.querySelectorAll('#fit-seg button').forEach((b) =>
      b.addEventListener('click', () => setFit(b.dataset.fit)));

    $('opt-chroma').addEventListener('change', (e) => { state.opts.chroma = e.target.checked; scheduleRender(); });
    $('opt-raw').addEventListener('change', (e) => { state.opts.raw = e.target.checked; scheduleRender(); });
    $('opt-labels').addEventListener('change', (e) => { state.opts.labels = e.target.checked; scheduleRender(); });
    $('opt-link').addEventListener('change', (e) => { state.opts.link = e.target.checked; scheduleRender(); });

    $('mark-filter').addEventListener('input', (e) => { state.filter = e.target.value; $('mark-list').scrollTop = 0; renderList(); });
    $('mark-list').addEventListener('scroll', renderList, { passive: true });
    $('list-rows').addEventListener('click', (e) => {
      const row = e.target.closest('.mark-row');
      if (row) selectId(decodeURIComponent(row.dataset.id));
    });

    INPUT_IDS.forEach((id) => $(id).addEventListener('input', onEditorInput));
    $('btn-add-mark').addEventListener('click', () => addMarkAt(null));
    $('btn-del-mark').addEventListener('click', deleteSelected);
    $('btn-fit-intersect').addEventListener('click', () => {
      const mk = selectedMark();
      if (!mk || !state.pipe.displayedM) return;
      mk.box = state.pipe.displayedM.slice();
      recomputeMark(mk); updateStats(); syncEditor(); renderList(); scheduleRender();
      toast('已把监看角标框设为实际显示内容 D', 'ok');
    });

    $('btn-export').addEventListener('click', downloadExport);
    $('btn-export-top').addEventListener('click', downloadExport);
    $('btn-copy-json').addEventListener('click', copyExport);
    $('btn-show-json').addEventListener('click', openModal);
    $('modal-close').addEventListener('click', closeModal);
    $('modal-copy').addEventListener('click', copyExport);
    $('modal-download').addEventListener('click', downloadExport);
    $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });

    $('btn-import-zip').addEventListener('click', () => $('file-zip').click());
    $('btn-import-json').addEventListener('click', () => $('file-json').click());
    $('btn-import-ppm').addEventListener('click', () => $('file-ppm').click());
    bindFileInput('file-zip', handleZipFile);
    bindFileInput('file-json', handleJsonFile);
    bindFileInput('file-ppm', handlePpmFile);
    bindDragDrop();

    $('btn-apply-config').addEventListener('click', () => {
      const ta = $('config-json');
      try {
        const cfg = JSON.parse(ta.value);
        applyConfig(cfg, '配置 JSON（编辑应用）');
        $('case-name').textContent = `${state.caseName} · 母版 ${state.ppm.width}×${state.ppm.height} · 角标 ${state.marks.length} 个`;
        toast('配置已应用', 'ok');
      } catch (e) {
        ta.classList.add('bad');
        toast('JSON 解析/校验失败：' + e.message, 'err');
      }
    });
    $('config-json').addEventListener('input', (e) => e.target.classList.remove('bad'));

    const mon = $('mon-canvas');
    mon.addEventListener('pointerdown', onMonPointerDown);
    mon.addEventListener('pointermove', onMonPointerMove);
    mon.addEventListener('pointerup', onMonPointerUp);
    mon.addEventListener('pointercancel', onMonPointerUp);
    mon.addEventListener('dblclick', (e) => {
      if (!state.pipe) return;
      const pos = monPos(e);
      if (!hitMark(pos)) addMarkAt(pos);
    });
    $('src-canvas').addEventListener('pointermove', onSrcPointerMove);

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeModal(); return; }
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const mk = selectedMark();
      if (!mk || !state.pipe) return;
      const step = e.shiftKey ? 5 : 1;
      let dx = 0, dy = 0;
      if (e.key === 'ArrowLeft') dx = -step;
      else if (e.key === 'ArrowRight') dx = step;
      else if (e.key === 'ArrowUp') dy = -step;
      else if (e.key === 'ArrowDown') dy = step;
      else return;
      e.preventDefault();
      mk.box = mk.box.map((v, i) => RatAPI.add(v, R(i % 2 === 0 ? dx : dy)));
      applyBoxFromDrag(mk);
    });

    // 窗口尺寸变化时列表可视行数依赖 clientHeight，滚动事件会重绘；这里补一次
    window.addEventListener('resize', () => renderList());
  }

  // -------------------------------------------------------------------------
  // 启动 + 测试钩子
  // -------------------------------------------------------------------------
  bindEvents();
  window.__APP__ = {
    state,
    Geometry: G, Rat: RatAPI,
    boot, loadCase, applyConfig, setFit, selectId, addMarkAt, deleteSelected,
    exportText, exportJSON: () => JSON.stringify(G.exportMap(allResults())),
    currentExport: () => G.exportMap(allResults()),
    handleZipFile,
  };
  boot().catch((e) => {
    console.error(e);
    $('case-name').textContent = '载入失败：' + e.message;
    toast('载入失败：' + e.message, 'err');
  });
})();
