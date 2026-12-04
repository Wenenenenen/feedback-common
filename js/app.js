/*!
 * app.js — 偏振透看片校样台界面逻辑（无框架、无外部依赖）。
 * 计算全部委托给 js/polarcore.js（UMD，浏览器下为 window.PolarCore）。
 */
'use strict';

(function () {
  const C = window.PolarCore;
  if (!C) {
    document.body.insertAdjacentHTML(
      'afterbegin',
      '<div style="padding:16px;color:#c0392b;font-family:monospace">polarcore.js 未加载，计算核心不可用。</div>'
    );
    return;
  }

  const $ = (id) => document.getElementById(id);
  const els = {
    btnImport: $('btn-import'), fileInput: $('file-input'),
    btnLoadSample: $('btn-load-sample'), btnDemo: $('btn-demo'), btnSwap: $('btn-swap'),
    btnTheme: $('btn-theme'), btnExportConfig: $('btn-export-config'), btnExportGrid: $('btn-export-grid'),
    btnCopyTrace: $('btn-copy-trace'), banner: $('banner'), bannerTitle: $('banner-title'),
    bannerList: $('banner-list'), bannerClose: $('banner-close'), dropHint: $('drop-hint'),
    toastRoot: $('toast-root'), datasetName: $('dataset-name'), canvasSize: $('canvas-size'),
    filmCount: $('film-count'), sourceCount: $('source-count'), stageWrap: $('stage-wrap'),
    cvMain: $('cv-main'), overlay: $('cv-overlay'), filmTags: $('film-tags'),
    stageLoading: $('stage-loading'), scaleMode: $('scale-mode'), scaleFixedWrap: $('scale-fixed-wrap'),
    scaleMax: $('scale-max'), scaleInvert: $('scale-invert'), hoverReadout: $('hover-readout'),
    gridStats: $('grid-stats'), filmList: $('film-list'), formatText: $('format-text'),
    pixelLabel: $('pixel-label'), inspectorBody: $('inspector-body'), footStatus: $('foot-status'),
  };

  const PALETTE = [
    '#e4572e', '#2f80ed', '#1b9e77', '#d9a400', '#8e44ad', '#e84393',
    '#00a8b5', '#7f8c8d', '#c0392b', '#27ae60', '#f39c12', '#6c5ce7',
  ];

  const state = {
    fileName: null,
    model: null,            // 已校验的深拷贝模型，编辑直接改它
    grid: null,             // { width, height, finalIntensity: number[] }
    stats: null,
    autoMax: 1,
    selected: null,         // { x, y } 整数像素索引
    scale: { mode: 'auto', max: 1, invert: false },
    swapPair: null,         // [swap-a id, swap-b id]
    colorById: new Map(),
  };

  let updateRaf = 0;
  let tagLayoutRaf = 0;

  /* ---------------- 小工具 ---------------- */

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  /** 轨迹表格统一显示 9 位小数（舍入误差 ≤ 5e-10，满足 1e-6 核对要求）。 */
  function fmt9(v) {
    if (!Number.isFinite(v)) return '—';
    let s = v.toFixed(9);
    if (s === '-0.000000000') s = '0.000000000';
    return s;
  }

  function fmtShort(v) {
    if (!Number.isFinite(v)) return '—';
    if (v === 0) return '0';
    const a = Math.abs(v);
    if (a >= 1e-3 && a < 1e7) return String(Number(v.toFixed(6)));
    return v.toExponential(6);
  }

  /**
   * 表格单元格的紧凑显示：保留 6 位小数（显示舍入误差 ≤ 5e-7，满足 1e-6 要求），
   * 去掉尾随零；完整双精度值始终放在 data-v 属性、getSelectedTrace() 与导出 JSON 中。
   */
  function fmtCell(v) {
    if (!Number.isFinite(v)) return '—';
    if (v === 0) return '0';
    const a = Math.abs(v);
    if (a >= 1e-4 && a < 1e7) return String(Number(v.toFixed(6)));
    return v.toExponential(4);
  }

  function axisLabel(a) {
    return String(Math.round(Number(a) * 1000) / 1000);
  }

  function normAxis(a) {
    const v = ((Number(a) % 360) + 360) % 360;
    return Math.round(v * 1000) / 1000;
  }

  function fmtCx(z) {
    const re = String(Number(z[0].toFixed(9)));
    const imAbs = String(Number(Math.abs(z[1]).toFixed(9)));
    return `${re} ${z[1] < 0 ? '−' : '+'} ${imAbs}i`;
  }

  function complexMul(a, b) {
    return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  }

  function filmKind(f) {
    const eq = (p, q, tol = 1e-9) =>
      Math.abs(p[0] - q[0]) <= tol && Math.abs(p[1] - q[1]) <= tol;
    if (eq(f.a, [1, 0]) && eq(f.b, [0, 0])) return '理想线偏振片';
    if (eq(f.a, [1, 0]) && eq(f.b, [-1, 0])) return '半波片 HWP';
    if (eq(f.a, [1, 0]) && (eq(f.b, [0, 1]) || eq(f.b, [0, -1]))) return '1/4 波片 QWP';
    return '自定义轴向片';
  }

  function filmById(id) {
    return state.model ? state.model.films.find((f) => f.id === id) : null;
  }

  function colorOf(id) {
    return state.colorById.get(id) || PALETTE[0];
  }

  function rankMap() {
    return new Map(C.globalOrder(state.model).map((o) => [o.film.id, o.rank]));
  }

  function toast(msg, kind) {
    const t = document.createElement('div');
    t.className = 'toast' + (kind ? ' ' + kind : '');
    t.textContent = msg;
    els.toastRoot.appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity .22s ease';
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 240);
    }, 2800);
  }

  function showBanner(kind, title, messages) {
    els.banner.className = 'banner ' + kind;
    els.banner.hidden = false;
    els.bannerTitle.textContent = title;
    els.bannerList.innerHTML = '';
    (messages || []).slice(0, 25).forEach((m) => {
      const li = document.createElement('li');
      li.textContent = m;
      els.bannerList.appendChild(li);
    });
  }

  function hideBanner() {
    els.banner.hidden = true;
  }

  function downloadJson(obj, filename) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function baseName() {
    const n = (state.fileName || 'polarized-film').split('/').pop().replace(/\.json$/i, '');
    return n || 'polarized-film';
  }

  async function fetchJson(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
    return r.json();
  }

  function embeddedJson(id) {
    return JSON.parse($(id).textContent);
  }

  /* ---------------- 主题 ---------------- */

  function effectiveTheme() {
    const attr = document.documentElement.dataset.theme;
    if (attr === 'light' || attr === 'dark') return attr;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark' : 'light';
  }

  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    els.btnTheme.textContent = t === 'dark' ? '☀️' : '🌙';
    try { localStorage.setItem('pf-theme', t); } catch (e) { /* ignore */ }
  }

  /* ---------------- 载入 / 导入 ---------------- */

  function detectSwapPair(model) {
    const a = model.films.find((f) => f.role === 'swap-a');
    const b = model.films.find((f) => f.role === 'swap-b');
    return a && b ? [a.id, b.id] : null;
  }

  function loadModel(raw, fileName) {
    const v = C.validate(raw);
    if (!v.ok) {
      showBanner(
        'error',
        `「${fileName}」校验未通过：${v.errors.length} 个问题，当前画面与数据保持不变`,
        v.errors.map((e) => `${e.path}：${e.message}`)
      );
      toast('导入失败：格式校验未通过', 'err');
      return false;
    }

    hideBanner();
    state.model = v.model;
    state.fileName = fileName;
    state.swapPair = detectSwapPair(v.model);
    state.colorById = new Map();
    v.model.films.forEach((f, i) => state.colorById.set(f.id, PALETTE[i % PALETTE.length]));

    const [W, H] = v.model.canvas;
    if (els.cvMain.width !== W) els.cvMain.width = W;
    if (els.cvMain.height !== H) els.cvMain.height = H;

    els.datasetName.textContent = fileName;
    els.datasetName.title = fileName;
    els.canvasSize.textContent = `${W}×${H}`;
    els.filmCount.textContent = `${v.model.films.length} 片`;
    els.sourceCount.textContent = `${v.model.sources.length} 光源`;
    els.formatText.textContent = v.model.format || C.DEFAULT_FORMAT;

    els.btnSwap.hidden = !state.swapPair;

    // 新数据重置标尺为自动；反相保留用户习惯
    state.scale.mode = 'auto';
    els.scaleMode.value = 'auto';
    els.scaleFixedWrap.hidden = true;

    buildFilmCards();
    state.selected = { x: Math.floor(W / 2), y: Math.floor(H / 2) };

    recompute();
    renderInspector();

    els.btnExportConfig.disabled = false;
    els.btnExportGrid.disabled = false;
    els.btnCopyTrace.disabled = false;

    if (v.warnings.length) {
      showBanner(
        'warn',
        `「${fileName}」已载入，但有 ${v.warnings.length} 条提醒（计算仍按规则执行）`,
        v.warnings.map((w) => `${w.path}：${w.message}`)
      );
    }
    return true;
  }

  async function loadSample() {
    els.stageLoading.hidden = false;
    els.stageLoading.textContent = '正在载入 samples/polarized-film.json …';
    try {
      const raw = await fetchJson('samples/polarized-film.json');
      if (loadModel(raw, 'samples/polarized-film.json')) {
        els.stageLoading.hidden = true;
      } else {
        els.stageLoading.textContent = '样片校验失败，见顶部横幅';
      }
    } catch (e) {
      try {
        const raw = embeddedJson('builtin-sample');
        loadModel(raw, '内置样片（与 samples/polarized-film.json 一致）');
        els.stageLoading.hidden = true;
        toast('HTTP 不可用，已使用 index.html 内嵌样片', 'ok');
      } catch (e2) {
        els.stageLoading.textContent = '样片载入失败：' + esc(e.message);
        showBanner('error', '样片载入失败', [String(e.message), String(e2 && e2.message)]);
      }
    }
  }

  async function loadDemo() {
    try {
      const raw = await fetchJson('samples/demo-256x192.json');
      if (loadModel(raw, 'samples/demo-256x192.json')) {
        toast('256×192 演示已载入：点「⇄ 互换波片顺序」看中心方块由暗变亮', 'ok');
      }
    } catch (e) {
      try {
        const raw = embeddedJson('builtin-demo');
        loadModel(raw, '内置演示（与 samples/demo-256x192.json 一致）');
        toast('HTTP 不可用，已使用内嵌 256×192 演示', 'ok');
      } catch (e2) {
        showBanner('error', '演示载入失败', [String(e.message), String(e2 && e2.message)]);
      }
    }
  }

  async function importFile(file) {
    if (!file) return;
    let raw;
    try {
      raw = JSON.parse(await file.text());
    } catch (e) {
      showBanner('error', `「${file.name}」不是合法 JSON`, [e.message]);
      toast('JSON 解析失败', 'err');
      return;
    }
    if (loadModel(raw, file.name)) toast(`已导入 ${file.name}`, 'ok');
  }

  /* ---------------- 片卡编辑 ---------------- */

  function buildFilmCards() {
    const host = els.filmList;
    host.innerHTML = '';
    const ranks = rankMap();

    state.model.films.forEach((f, i) => {
      const color = state.colorById.get(f.id) || PALETTE[i % PALETTE.length];
      const card = document.createElement('article');
      card.className = 'film-card';
      card.dataset.filmId = String(f.id);
      card.style.setProperty('--fc', color);
      if (f.note) card.title = String(f.note);

      const roleText = f.role === 'swap-a' ? '顺序敏感对 A' : f.role === 'swap-b' ? '顺序敏感对 B' : f.role;
      card.innerHTML =
        '<div class="film-card-head">' +
          `<span class="film-rank">层 #${ranks.get(f.id)}</span>` +
          `<span class="film-id">片 #${esc(f.id)}</span>` +
          (f.role ? `<span class="film-role">${esc(roleText)}</span>` : '') +
          `<span class="film-type">${filmKind(f)}</span>` +
        '</div>' +
        '<div class="film-controls">' +
          '<div class="axis-ctl">' +
            `<label for="axis-num-${esc(f.id)}">轴角 axis（度；滑块 0–360，数值框可填任意角）</label>` +
            '<div class="axis-row">' +
              `<input type="range" min="0" max="360" step="0.5" data-axis-range aria-label="片 ${esc(f.id)} 轴角滑块">` +
              `<input type="number" id="axis-num-${esc(f.id)}" step="any" data-axis-num aria-label="片 ${esc(f.id)} 轴角度数">` +
            '</div>' +
          '</div>' +
          '<div>' +
            '<div class="z-ctl-label">深度 z（小的先传播）</div>' +
            '<div class="z-ctl">' +
              `<button type="button" data-z-step="-1" aria-label="片 ${esc(f.id)} 深度减一">−</button>` +
              `<input type="number" id="z-num-${esc(f.id)}" step="1" data-z-num aria-label="片 ${esc(f.id)} 深度">` +
              `<button type="button" data-z-step="1" aria-label="片 ${esc(f.id)} 深度加一">+</button>` +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="film-meta">' +
          `<span>框 <span class="meta-box">[${f.box.join(', ')}]</span></span>` +
          `<span>a = <span class="meta-box">[${f.a.join(', ')}]</span></span>` +
          `<span>b = <span class="meta-box">[${f.b.join(', ')}]</span></span>` +
        '</div>';
      host.appendChild(card);

      const range = card.querySelector('[data-axis-range]');
      const num = card.querySelector('[data-axis-num]');
      const znum = card.querySelector('[data-z-num]');
      range.value = String(normAxis(f.axis));
      num.value = axisLabel(f.axis);
      znum.value = String(f.z);

      range.addEventListener('input', () => {
        f.axis = Number(range.value);
        num.value = axisLabel(f.axis);
        scheduleUpdate();
      });
      num.addEventListener('input', () => {
        const v = Number(num.value);
        if (Number.isFinite(v)) {
          f.axis = v;
          range.value = String(normAxis(v));
          scheduleUpdate();
        }
      });
      znum.addEventListener('input', () => {
        const v = Number(znum.value);
        if (Number.isFinite(v)) {
          f.z = v;
          scheduleUpdate();
        }
      });
      card.querySelector('[data-z-step="-1"]').addEventListener('click', () => {
        f.z = (Number.isFinite(f.z) ? f.z : 0) - 1;
        znum.value = String(f.z);
        scheduleUpdate();
      });
      card.querySelector('[data-z-step="1"]').addEventListener('click', () => {
        f.z = (Number.isFinite(f.z) ? f.z : 0) + 1;
        znum.value = String(f.z);
        scheduleUpdate();
      });
    });
  }

  function syncCardInputs(id) {
    const card = document.querySelector(`.film-card[data-film-id="${id}"]`);
    if (!card) return;
    const f = filmById(id);
    if (!f) return;
    card.querySelector('[data-axis-num]').value = axisLabel(f.axis);
    card.querySelector('[data-axis-range]').value = String(normAxis(f.axis));
    card.querySelector('[data-z-num]').value = String(f.z);
  }

  function updateCardRanks() {
    const ranks = rankMap();
    document.querySelectorAll('.film-card').forEach((card) => {
      const id = Number(card.dataset.filmId);
      const r = ranks.get(id);
      const el = card.querySelector('.film-rank');
      if (el && r !== undefined) el.textContent = '层 #' + r;
    });
  }

  function doSwapPair() {
    if (!state.swapPair) return false;
    const [ida, idb] = state.swapPair;
    const fa = filmById(ida);
    const fb = filmById(idb);
    if (!fa || !fb) return false;
    const za = fa.z;
    fa.z = fb.z;
    fb.z = za;
    syncCardInputs(ida);
    syncCardInputs(idb);
    return true;
  }

  /* ---------------- 计算与画面渲染 ---------------- */

  function scheduleUpdate() {
    if (updateRaf) return;
    updateRaf = requestAnimationFrame(() => {
      updateRaf = 0;
      recompute();
    });
  }

  function effectiveScale() {
    if (state.scale.mode === 'fixed') {
      const v = parseFloat(els.scaleMax.value);
      if (Number.isFinite(v) && v > 0) return v;
    }
    return state.autoMax > 0 ? state.autoMax : 1;
  }

  function recompute() {
    if (!state.model) return;
    const t0 = performance.now();
    state.grid = C.computeFinalGrid(state.model);
    const g = state.grid.finalIntensity;
    let mx = 0;
    let mn = Infinity;
    let sum = 0;
    for (let i = 0; i < g.length; i++) {
      const v = g[i];
      if (v > mx) mx = v;
      if (v < mn) mn = v;
      sum += v;
    }
    state.autoMax = mx > 0 ? mx : 1;
    state.stats = { min: mn, max: mx, mean: sum / g.length, ms: performance.now() - t0 };

    renderImage();
    renderOverlay();
    renderTags();
    updateCardRanks();
    updateScaleUI();
    updateStatsUI();
    if (state.selected) renderInspector();

    const [W, H] = state.model.canvas;
    els.footStatus.textContent =
      `计算 ${W}×${H}=${W * H} 像素 · ${state.model.films.length} 片 · 网格 ${state.stats.ms.toFixed(1)} ms` +
      ' · 双精度复振幅，与公式绝对误差 < 1e-6';
  }

  function updateScaleUI() {
    els.scaleMode.value = state.scale.mode;
    els.scaleFixedWrap.hidden = state.scale.mode !== 'fixed';
    if (state.scale.mode === 'auto') {
      els.scaleMax.value = String(Number(state.autoMax.toPrecision(8)));
    }
  }

  function updateStatsUI() {
    if (!state.stats) return;
    els.gridStats.innerHTML =
      `min ${fmtShort(state.stats.min)} · max ${fmtShort(state.stats.max)} · 均值 ${fmtShort(state.stats.mean)}`;
  }

  function renderImage() {
    const cv = els.cvMain;
    const W = state.grid.width;
    const H = state.grid.height;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(W, H);
    const data = img.data;
    const scale = effectiveScale();
    const invert = state.scale.invert;
    const g = state.grid.finalIntensity;
    for (let i = 0; i < g.length; i++) {
      let t = g[i] / scale;
      if (!Number.isFinite(t) || t < 0) t = 0;
      else if (t > 1) t = 1;
      let v = Math.round(t * 255);
      if (invert) v = 255 - v;
      const o = i * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function svgRect(x, y, w, h, stroke, width, fill) {
    const r = document.createElementNS(SVG_NS, 'rect');
    r.setAttribute('x', x);
    r.setAttribute('y', y);
    r.setAttribute('width', Math.max(0, w));
    r.setAttribute('height', Math.max(0, h));
    if (fill) { r.setAttribute('fill', fill); } else { r.setAttribute('fill', 'none'); }
    r.setAttribute('stroke', stroke);
    r.setAttribute('stroke-width', String(width));
    r.setAttribute('vector-effect', 'non-scaling-stroke');
    return r;
  }

  function renderOverlay() {
    const svg = els.overlay;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const [W, H] = state.model.canvas;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

    for (const f of state.model.films) {
      const color = colorOf(f.id);
      const [x0, y0, x1, y1] = f.box;
      const r = svgRect(x0, y0, x1 - x0, y1 - y0, color, 1.7, color);
      r.setAttribute('fill-opacity', '0.045');
      const title = document.createElementNS(SVG_NS, 'title');
      title.textContent = `片 #${f.id} · z=${f.z} · axis=${f.axis}° · box=[${f.box.join(',')}]`;
      r.appendChild(title);
      svg.appendChild(r);

      // 主轴方向线：方向向量 (c, s) 与公式同一坐标系（SVG y 向下即画布 y 向下）
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      const half = (Math.min(x1 - x0, y1 - y0) * 0.31);
      const th = (Number(f.axis) * Math.PI) / 180;
      const dx = Math.cos(th) * half;
      const dy = Math.sin(th) * half;
      const axisLine = document.createElementNS(SVG_NS, 'line');
      axisLine.setAttribute('x1', cx - dx);
      axisLine.setAttribute('y1', cy - dy);
      axisLine.setAttribute('x2', cx + dx);
      axisLine.setAttribute('y2', cy + dy);
      axisLine.setAttribute('stroke', color);
      axisLine.setAttribute('stroke-width', '2');
      axisLine.setAttribute('stroke-linecap', 'round');
      axisLine.setAttribute('opacity', '0.85');
      axisLine.setAttribute('vector-effect', 'non-scaling-stroke');
      svg.appendChild(axisLine);
    }

    if (state.selected) {
      const { x, y } = state.selected;
      svg.appendChild(svgRect(x, y, 1, 1, 'rgba(0,0,0,0.6)', 5, 'none'));
      svg.appendChild(svgRect(x, y, 1, 1, '#ff3b5c', 2.2, 'none'));
    }
  }

  function renderTags() {
    const host = els.filmTags;
    host.innerHTML = '';
    const [W, H] = state.model.canvas;
    const ranks = rankMap();
    for (const f of state.model.films) {
      const color = colorOf(f.id);
      const tag = document.createElement('div');
      tag.className = 'film-tag';
      tag.dataset.filmId = String(f.id);
      tag.dataset.left = String((f.box[0] / W) * 100);
      tag.dataset.top = String((f.box[1] / H) * 100);
      tag.style.left = tag.dataset.left + '%';
      tag.style.top = tag.dataset.top + '%';
      tag.style.setProperty('--fc', color);
      tag.innerHTML =
        `<span class="tag-rank">${ranks.get(f.id)}</span>#${esc(f.id)} · z${esc(axisLabel(f.z))} · ${esc(axisLabel(f.axis))}°`;
      host.appendChild(tag);
    }
    scheduleTagLayout();
  }

  function scheduleTagLayout() {
    if (tagLayoutRaf) return;
    tagLayoutRaf = requestAnimationFrame(() => {
      tagLayoutRaf = 0;
      layoutTags();
    });
  }

  function tagRect(tag, wr) {
    const r = tag.getBoundingClientRect();
    return { l: r.left - wr.left, t: r.top - wr.top, r: r.right - wr.left, b: r.bottom - wr.top };
  }

  function boxesOverlap(a, b, pad) {
    return !(a.r + pad < b.l || a.l - pad > b.r || a.b + pad < b.t || a.t - pad > b.b);
  }

  /** 标签按锚点摆放；重叠时向下错开，并夹紧在画面内。 */
  function layoutTags() {
    const wrap = els.stageWrap;
    const wr = wrap.getBoundingClientRect();
    if (!wr.width || !wr.height) return;
    const tags = Array.from(els.filmTags.children);
    const placed = [];
    for (const tag of tags) {
      const baseX = (parseFloat(tag.dataset.left) / 100) * wr.width;
      const baseY = (parseFloat(tag.dataset.top) / 100) * wr.height;
      let dx = 5;
      let dy = 5;
      tag.style.transform = `translate(${dx}px, ${dy}px)`;
      let box = tagRect(tag, wr);
      let guard = 0;
      while (guard++ < 30) {
        const hit = placed.find((p) => boxesOverlap(box, p, 3));
        if (!hit) break;
        dy = hit.b - baseY + 5;
        tag.style.transform = `translate(${dx}px, ${dy}px)`;
        box = tagRect(tag, wr);
      }
      if (box.r > wr.width - 4) {
        dx -= box.r - (wr.width - 4);
        tag.style.transform = `translate(${dx}px, ${dy}px)`;
        box = tagRect(tag, wr);
      }
      if (box.b > wr.height - 4) {
        dy -= box.b - (wr.height - 4);
        tag.style.transform = `translate(${dx}px, ${dy}px)`;
        box = tagRect(tag, wr);
      }
      placed.push(box);
    }
  }

  /* ---------------- 像素选择与核查面板 ---------------- */

  function pixelFromEvent(e) {
    if (!state.model) return null;
    const rect = els.cvMain.getBoundingClientRect();
    const [W, H] = state.model.canvas;
    const px = Math.floor(((e.clientX - rect.left) / rect.width) * W);
    const py = Math.floor(((e.clientY - rect.top) / rect.height) * H);
    if (px < 0 || py < 0 || px >= W || py >= H) return null;
    return { x: px, y: py };
  }

  function selectPixel(x, y) {
    if (!state.model) return;
    const [W, H] = state.model.canvas;
    x = Math.max(0, Math.min(W - 1, x | 0));
    y = Math.max(0, Math.min(H - 1, y | 0));
    state.selected = { x, y };
    renderOverlay();
    renderInspector();
  }

  function principalOf(prevEx, prevEy, film) {
    const th = (Number(film.axis) * Math.PI) / 180;
    const c = Math.cos(th);
    const s = Math.sin(th);
    const p = [c * prevEx[0] + s * prevEy[0], c * prevEx[1] + s * prevEy[1]];
    const q = [-s * prevEx[0] + c * prevEy[0], -s * prevEx[1] + c * prevEy[1]];
    const p1 = complexMul(film.a, p);
    const q1 = complexMul(film.b, q);
    return { p, q, p1, q1 };
  }

  function principalHtml(beam, tr) {
    let rows = '';
    for (let k = 1; k < beam.stages.length; k++) {
      const prev = beam.stages[k - 1];
      const hit = tr.hitOrder[k - 1];
      const f = filmById(hit.id);
      if (!f) continue;
      const d = principalOf(prev.ex, prev.ey, f);
      rows +=
        '<tr>' +
        `<td class="film-cell">#${esc(f.id)} · ${axisLabel(f.axis)}°</td>` +
        `<td class="num">${fmtCx(d.p)}</td>` +
        `<td class="num">${fmtCx(d.q)}</td>` +
        `<td class="num">${fmtCx(d.p1)}</td>` +
        `<td class="num">${fmtCx(d.q1)}</td>` +
        '</tr>';
    }
    if (!rows) return '';
    return (
      '<details class="princ-details"><summary>展开：主轴 / 横轴分量与乘系数后的中间量</summary>' +
      '<div class="princ-wrap"><div class="table-scroll"><table class="princ-table">' +
      '<thead><tr><th>片</th><th>p = c·ex + s·ey</th><th>q = −s·ex + c·ey</th>' +
      '<th>a·p</th><th>b·q</th></tr></thead><tbody>' + rows + '</tbody></table></div></div></details>'
    );
  }

  function beamHtml(beam, tr) {
    let rows = '';
    beam.stages.forEach((s, k) => {
      const isLast = k === beam.stages.length - 1;
      const stageName = k === 0 ? '初始' : `第${k}片`;
      const filmCell = k === 0 ? '—' : `#${s.filmId}`;
      rows +=
        `<tr class="${isLast ? 'final-row' : ''}">` +
        `<td class="stage-name">${stageName}</td>` +
        `<td class="film-cell">${filmCell}</td>` +
        `<td class="num" data-v="${s.ex[0]}">${fmtCell(s.ex[0])}</td>` +
        `<td class="num" data-v="${s.ex[1]}">${fmtCell(s.ex[1])}</td>` +
        `<td class="num" data-v="${s.ey[0]}">${fmtCell(s.ey[0])}</td>` +
        `<td class="num" data-v="${s.ey[1]}">${fmtCell(s.ey[1])}</td>` +
        `<td class="num I-cell" data-v="${s.I}">${fmtCell(s.I)}</td>` +
        '</tr>';
    });
    return (
      `<section class="beam-block" data-source="${beam.sourceId}">` +
      '<div class="beam-head"><h4>光束 · 光源 #' + esc(beam.sourceId) + '</h4>' +
      `<span class="beam-I">该束最终 I = <b data-v="${beam.finalIntensity}">${fmt9(beam.finalIntensity)}</b></span></div>` +
      '<div class="table-scroll"><table class="trace-table">' +
      '<thead><tr><th>阶段</th><th>经过片</th><th>ex 实部</th><th>ex 虚部</th>' +
      '<th>ey 实部</th><th>ey 虚部</th><th title="I = |ex|² + |ey|²">I</th></tr></thead>' +
      `<tbody>${rows}</tbody></table></div>` +
      principalHtml(beam, tr) +
      '</section>'
    );
  }

  function combinedHtml(tr) {
    let rows = '';
    tr.combinedIntensity.forEach((I, k) => {
      const last = k === tr.combinedIntensity.length - 1;
      const film = k === 0 ? '—' : `#${tr.hitIds[k - 1]}`;
      const name = k === 0 ? '初始' : `第${k}片`;
      rows +=
        `<tr class="${last ? 'final-row' : ''}">` +
        `<td class="stage-name">${name}</td>` +
        `<td class="film-cell">${film}</td>` +
        `<td class="num I-cell" data-v="${I}">${fmtCell(I)}</td></tr>`;
    });
    return (
      '<section class="beam-block"><div class="beam-head"><h4>各阶段总强度</h4>' +
      '<span class="beam-I">不同光源只加强度，不加复分量</span></div>' +
      '<div class="table-scroll"><table class="combined-table">' +
      '<thead><tr><th>阶段</th><th>经过片</th><th>Σ 各束 I</th></tr></thead>' +
      `<tbody>${rows}</tbody></table></div></section>`
    );
  }

  function renderInspector() {
    const body = els.inspectorBody;
    if (!state.model) {
      body.innerHTML = '<p class="muted">尚未载入数据。</p>';
      return;
    }
    if (!state.selected) {
      body.innerHTML = '<p class="muted">点击左侧画面中的任意像素查看轨迹。</p>';
      return;
    }
    const { x, y } = state.selected;
    const [W, H] = state.model.canvas;
    if (x < 0 || y < 0 || x >= W || y >= H) {
      state.selected = null;
      body.innerHTML = '<p class="muted">选择已失效，请重新点击像素。</p>';
      return;
    }

    const tr = C.tracePixel(state.model, x, y);
    els.pixelLabel.textContent = `像素 (${x}, ${y}) · 最终 I=${fmtShort(tr.finalIntensity)}`;

    const ranks = rankMap();
    let html =
      '<div class="pi-final">' +
      '<span class="pi-final-label">最终总强度</span>' +
      `<span class="pi-final-value" data-v="${tr.finalIntensity}">${fmt9(tr.finalIntensity)}</span>` +
      `<span class="pi-final-sub">像素索引 (${x}, ${y}) · 中心 (${x + 0.5}, ${y + 0.5}) · ` +
      (tr.active ? `${tr.beams.length} 束光` : '无光源框覆盖') + '</span></div>';

    html += '<div class="pi-chain">';
    html += `<span class="chain-node src">光源 ${tr.beams.map((b) => '#' + esc(b.sourceId)).join(' / ') || '—'}</span>`;
    tr.hitOrder.forEach((h) => {
      html += '<span class="chain-arrow">→</span>';
      html +=
        `<span class="chain-node" style="border-color:${colorOf(h.id)}66">` +
        `第 ${ranks.get(h.id) ?? '?'} 层 · #${esc(h.id)} · z=${esc(axisLabel(h.z))} · ${esc(axisLabel(h.axis))}°</span>`;
    });
    html += '</div>';

    if (!tr.active) {
      html += `<div class="pi-empty">像素 (${x}, ${y}) 的中心不在任何光源框内：该位置没有光束，最终强度为 0（画面黑色）。</div>`;
    }
    tr.beams.forEach((beam) => { html += beamHtml(beam, tr); });
    html += combinedHtml(tr);

    body.innerHTML = html;

    const hit = new Set(tr.hitIds.map(String));
    document.querySelectorAll('.film-card').forEach((card) => {
      card.classList.toggle('pixel-hit', hit.has(card.dataset.filmId));
    });
  }

  function currentTrace() {
    if (!state.model || !state.selected) return null;
    return C.tracePixel(state.model, state.selected.x, state.selected.y);
  }

  /* ---------------- 导出 ---------------- */

  function exportConfig() {
    if (!state.model) return;
    downloadJson(state.model, `${baseName()}-config.json`);
    toast('已导出当前配置 JSON（含修改后的 axis / z）', 'ok');
  }

  function exportGrid() {
    if (!state.model || !state.grid) return;
    const payload = {
      tool: 'polarized-film-reel',
      version: C.VERSION,
      exportedAt: new Date().toISOString(),
      sourceFile: state.fileName,
      canvas: state.model.canvas,
      scale: { mode: state.scale.mode, scaleMax: effectiveScale(), invert: state.scale.invert },
      note: 'finalIntensity 为行优先（y 外层、x 内层）的最终总强度，双精度计算',
      finalIntensity: state.grid.finalIntensity,
    };
    downloadJson(payload, `${baseName()}-grid.json`);
    toast(`已导出 ${state.grid.finalIntensity.length} 个像素的最终强度`, 'ok');
  }

  async function copyTrace() {
    const tr = currentTrace();
    if (!tr) return;
    const text = JSON.stringify(tr, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      toast('选中像素的完整轨迹 JSON 已复制', 'ok');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        toast('轨迹 JSON 已复制（兼容模式）', 'ok');
      } catch (e2) {
        toast('复制失败：可改用 window.__POLARIZED_FILM__.getSelectedTrace()', 'err');
      }
      ta.remove();
    }
  }

  /* ---------------- 事件绑定 ---------------- */

  els.btnImport.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', () => {
    const file = els.fileInput.files && els.fileInput.files[0];
    if (file) importFile(file);
    els.fileInput.value = '';
  });
  els.btnLoadSample.addEventListener('click', loadSample);
  els.btnDemo.addEventListener('click', loadDemo);
  els.btnSwap.addEventListener('click', () => {
    if (doSwapPair()) {
      scheduleUpdate();
      const [ida, idb] = state.swapPair;
      toast(`已互换 #${ida} 与 #${idb} 的深度，画面与轨迹已重算`, 'ok');
    }
  });
  els.btnTheme.addEventListener('click', () => applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark'));
  els.btnExportConfig.addEventListener('click', exportConfig);
  els.btnExportGrid.addEventListener('click', exportGrid);
  els.btnCopyTrace.addEventListener('click', copyTrace);
  els.bannerClose.addEventListener('click', hideBanner);

  els.scaleMode.addEventListener('change', () => {
    state.scale.mode = els.scaleMode.value;
    if (state.scale.mode === 'fixed') {
      els.scaleMax.value = String(Number(state.autoMax.toPrecision(8)));
    }
    els.scaleFixedWrap.hidden = state.scale.mode !== 'fixed';
    scheduleUpdate();
  });
  els.scaleMax.addEventListener('input', () => scheduleUpdate());
  els.scaleInvert.addEventListener('change', () => {
    state.scale.invert = els.scaleInvert.checked;
    scheduleUpdate();
  });

  els.stageWrap.addEventListener('click', (e) => {
    const p = pixelFromEvent(e);
    if (p) selectPixel(p.x, p.y);
  });
  els.stageWrap.addEventListener('mousemove', (e) => {
    const p = pixelFromEvent(e);
    if (!p || !state.grid) { els.hoverReadout.textContent = ''; return; }
    const I = state.grid.finalIntensity[p.y * state.model.canvas[0] + p.x];
    els.hoverReadout.textContent = `悬停 (${p.x}, ${p.y})  I=${fmt9(I)}`;
  });
  els.stageWrap.addEventListener('mouseleave', () => { els.hoverReadout.textContent = ''; });

  els.cvMain.addEventListener('keydown', (e) => {
    if (!state.model || !state.selected) return;
    const step = e.shiftKey ? 10 : 1;
    let { x, y } = state.selected;
    if (e.key === 'ArrowLeft') x -= step;
    else if (e.key === 'ArrowRight') x += step;
    else if (e.key === 'ArrowUp') y -= step;
    else if (e.key === 'ArrowDown') y += step;
    else return;
    e.preventDefault();
    selectPixel(x, y);
  });

  // 拖放导入
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
      e.preventDefault();
      dragDepth++;
      els.dropHint.hidden = false;
    }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropHint.hidden = true;
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dropHint.hidden = true;
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) await importFile(file);
  });

  // 尺寸变化时重新排布标签（画布本身用 CSS 自适应）
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => scheduleTagLayout());
    ro.observe(els.stageWrap);
  }
  window.addEventListener('resize', scheduleTagLayout);

  /* ---------------- 自动化 / 评测接口 ---------------- */

  function apiSetAxis(id, axis) {
    const f = filmById(Number(id));
    if (!f) throw new Error(`找不到片 id=${id}`);
    const v = Number(axis);
    if (!Number.isFinite(v)) throw new Error('axis 必须是数字');
    f.axis = v;
    syncCardInputs(f.id);
    recompute();
    return api.getState();
  }

  function apiSetZ(id, z) {
    const f = filmById(Number(id));
    if (!f) throw new Error(`找不到片 id=${id}`);
    const v = Number(z);
    if (!Number.isFinite(v)) throw new Error('z 必须是数字');
    f.z = v;
    syncCardInputs(f.id);
    recompute();
    return api.getState();
  }

  const api = {
    PolarCore: C,
    get state() { return state; },
    getState() {
      return {
        fileName: state.fileName,
        canvas: state.model ? state.model.canvas : null,
        selected: state.selected ? { ...state.selected } : null,
        swapPair: state.swapPair ? [...state.swapPair] : null,
        scale: { ...state.scale },
        stats: state.stats ? { ...state.stats } : null,
        model: state.model,
        grid: state.grid ? state.grid.finalIntensity.slice() : null,
      };
    },
    tracePixel: (x, y) => C.tracePixel(state.model, Number(x), Number(y)),
    computeGrid: () => C.computeFinalGrid(state.model),
    loadModel: (raw, name) => loadModel(raw, name || 'api-import.json'),
    loadSample: () => loadSample(),
    loadDemo: () => loadDemo(),
    setFilmAxis: apiSetAxis,
    setFilmZ: apiSetZ,
    swapOrder: () => { if (doSwapPair()) { recompute(); return true; } return false; },
    selectPixel: (x, y) => { selectPixel(Number(x), Number(y)); return state.selected ? { ...state.selected } : null; },
    getSelectedTrace: () => currentTrace(),
  };

  window.PolarCore = C;
  window.__POLARIZED_FILM__ = api;
  window.__PF_APP__ = api;

  // 主题按钮初始图标
  applyTheme(effectiveTheme());

  // 启动：自动载入仓库样片（HTTP）或内嵌副本（file://）
  loadSample();
})();
