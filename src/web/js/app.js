/*
 * Page controller: import, classification rebuild, canvas view, tree browser,
 * cell table and JSON export.  Geometry and classification come from
 * opacity-tree.js; this file only presents them.
 */
(function () {
  'use strict';

  const T = window.OpacityTree;
  const SAMPLE_URL = '../samples/opacity-microtriangles.json';
  const SAMPLE_FILES = [
    { url: SAMPLE_URL, label: '基础样例 opacity-microtriangles.json' },
    { url: '../samples/wrap-boundary.json', label: '绕回 / 格线边界 wrap-boundary.json' },
  ];

  const EMBEDDED_SAMPLE = {
    alpha: [[0, 0, 220, 220], [0, 0, 220, 220], [0, 0, 220, 220], [0, 0, 220, 220]],
    threshold: 128,
    depth: 2,
    triangles: [
      { id: 7, uv256: [[64, 64], [832, 64], [320, 704]] },
      { id: 8, uv256: [[576, 64], [944, 128], [704, 832]] },
    ],
  };

  const ui = {
    sampleSelect: document.getElementById('sample-select'),
    file: document.getElementById('file-input'),
    threshold: document.getElementById('threshold'),
    thresholdVal: document.getElementById('threshold-val'),
    depth: document.getElementById('depth'),
    faceSelect: document.getElementById('face-select'),
    exportBtn: document.getElementById('export-btn'),
    stats: document.getElementById('stats'),
    error: document.getElementById('error'),
    canvas: document.getElementById('view'),
    resetView: document.getElementById('reset-view'),
    hover: document.getElementById('hover'),
    tree: document.getElementById('tree'),
    faceHint: document.getElementById('face-hint'),
    nodePath: document.getElementById('node-path'),
    nodeKind: document.getElementById('node-kind'),
    nodeStats: document.getElementById('node-stats'),
    cellBody: document.getElementById('cell-body'),
    cellNote: document.getElementById('cell-note'),
    expandAll: document.getElementById('expand-all'),
    collapseAll: document.getElementById('collapse-all'),
  };

  const state = {
    model: null,          // validated model from last import
    threshold: 128,
    depth: 2,
    faces: [],            // {face, root} — root built lazily
    byId: new Map(),
    selectedFaceId: null,
    selectedPath: [],     // child indices from the root
    expanded: new Set(),  // path strings for the selected face
    hoverCell: null,
    view: null,           // {cx, cy, scale} in texel units
    generation: 0,
  };

  /* ------------------------------------------------------------------ */
  /* helpers                                                            */

  function fail(message) {
    ui.error.textContent = message;
    ui.error.classList.add('show');
  }

  function clearError() {
    ui.error.classList.remove('show');
    ui.error.textContent = '';
  }

  function pathKey(path) {
    return path.length ? path.join('.') : '0';
  }

  function resolvePath(root, path) {
    let node = root;
    for (const step of path) {
      if (!node.children) return null;
      node = node.children[step];
      if (!node) return null;
    }
    return node;
  }

  function fmtNum(v) {
    // scaled -> texel coordinate without float noise
    return (v / T.SCALE).toString();
  }

  function nodeLabel(path) {
    return path.length ? '根.' + path.join('.') : '根';
  }

  function nodeKindName(kind) {
    return { T: 'T 全透明', O: 'O 全不透明', M: 'M 混合', U: 'U 未知（深度到限）' }[kind] || kind;
  }

  const COLORS = {};
  function readPalette() {
    const cs = getComputedStyle(document.documentElement);
    const get = (name) => cs.getPropertyValue(name).trim();
    COLORS.texelZero = get('--panel');
    COLORS.texelFull = get('--muted');
    COLORS.grid = get('--border');
    COLORS.text = get('--text');
    COLORS.muted = get('--muted');
    COLORS.accent = get('--accent');
    COLORS.T = get('--blue');
    COLORS.O = get('--amber');
    COLORS.M = get('--violet');
    COLORS.U = get('--rose');
    COLORS.panel = get('--panel');
  }

  /* ------------------------------------------------------------------ */
  /* classification                                                     */

  function rebuild() {
    if (!state.model) return;
    const generation = ++state.generation;
    const model = state.model;
    model.threshold = state.threshold;
    model.depth = state.depth;

    const started = performance.now();
    // Trees are built lazily: only the face on screen is classified now,
    // everything else waits until it is selected or exported.  This keeps a
    // threshold drag responsive even with 1024 faces at depth 4.
    const faces = model.faces.map((face) => ({ face, root: null }));
    const byId = new Map(faces.map((entry) => [entry.face.id, entry]));

    if (generation !== state.generation) return;

    state.faces = faces;
    state.byId = byId;

    const id = state.selectedFaceId;
    if (id === null || !byId.has(id)) {
      state.selectedFaceId = faces.length ? faces[0].face.id : null;
    }
    state.selectedPath = [];
    state.expanded = new Set(['0']);
    const entry = selectedEntry();
    if (entry) entry.root = T.buildFaceTree(model, entry.face);
    fitView();
    syncFaceSelect();
    renderStats(performance.now() - started);
    renderAll();
  }

  function ensureTree(entry) {
    if (entry && !entry.root) entry.root = T.buildFaceTree(state.model, entry.face);
    return entry ? entry.root : null;
  }

  function entryValue(entry) {
    ensureTree(entry);
    return T.treeValue(ensureTree(entry));
  }

  function renderStats(elapsed) {
    const entry = selectedEntry();
    let nodes = 0;
    let leaves = 0;
    let unknown = 0;
    let cells = 0;
    const walk = (n) => {
      nodes++;
      cells += T.nodeCounts(state.model, n).cellCount;
      if (n.kind === 'U') unknown++;
      if (!n.children) leaves++;
      else n.children.forEach(walk);
    };
    if (entry) walk(ensureTree(entry));
    ui.stats.textContent =
      `${state.faces.length} 面 · 面 ${entry ? entry.face.id : '—'}：` +
      `${nodes} 节点 · ${leaves} 叶 · ${unknown} U · ${cells} 格次 · ` +
      `重算 ${elapsed.toFixed(1)} ms`;
  }

  /* ------------------------------------------------------------------ */
  /* view / camera                                                      */

  function selectedEntry() {
    return state.byId.get(state.selectedFaceId) || null;
  }

  function faceBounds(entry) {
    const verts = entry.face.verts;
    const x0 = Math.min(...verts.map((v) => v[0]));
    const x1 = Math.max(...verts.map((v) => v[0]));
    const y0 = Math.min(...verts.map((v) => v[1]));
    const y1 = Math.max(...verts.map((v) => v[1]));
    return { x0, x1, y0, y1 };
  }

  function fitView() {
    const entry = selectedEntry();
    if (!entry) { state.view = { cx: 0, cy: 0, scale: 24 }; return; }
    const b = faceBounds(entry);
    const pad = 2 * T.SCALE;
    const x0 = T.floorDiv(b.x0 - pad, T.SCALE) * T.SCALE;
    const y0 = T.floorDiv(b.y0 - pad, T.SCALE) * T.SCALE;
    const x1 = (T.floorDiv(b.x1 + pad, T.SCALE) + 1) * T.SCALE;
    const y1 = (T.floorDiv(b.y1 + pad, T.SCALE) + 1) * T.SCALE;
    const cssW = ui.canvas.clientWidth || 480;
    const cssH = ui.canvas.clientHeight || 480;
    const scale = Math.min(cssW / ((x1 - x0) / T.SCALE), cssH / ((y1 - y0) / T.SCALE));
    state.view = {
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      scale: Math.max(1, Math.min(120, scale)),
    };
    requestAnimationFrame(() => { sizeCanvas(); draw(); });
  }

  function sizeCanvas() {
    const shell = ui.canvas.parentElement;
    const width = Math.max(240, Math.min(shell.clientWidth, 820));
    const viewportCap = Math.round((window.innerHeight || 800) * 0.62);
    const height = Math.max(220, Math.min(Math.round(width * 0.74), viewportCap));
    const dpr = window.devicePixelRatio || 1;
    if (ui.canvas.width !== Math.round(width * dpr) || ui.canvas.height !== Math.round(height * dpr)) {
      ui.canvas.width = Math.round(width * dpr);
      ui.canvas.height = Math.round(height * dpr);
      ui.canvas.style.width = width + 'px';
      ui.canvas.style.height = height + 'px';
    }
    ui.canvas._cssW = width;
    ui.canvas._cssH = height;
  }

  function screenToTexel(px, py) {
    const w = ui.canvas._cssW || 1;
    const h = ui.canvas._cssH || 1;
    const v = state.view;
    return {
      x: v.cx / T.SCALE + (px - w / 2) / v.scale,
      y: v.cy / T.SCALE + (py - h / 2) / v.scale,
    };
  }

  function texelToScreen(x, y) {
    const w = ui.canvas._cssW || 1;
    const h = ui.canvas._cssH || 1;
    const v = state.view;
    return {
      x: w / 2 + (x - v.cx / T.SCALE) * v.scale,
      y: h / 2 + (y - v.cy / T.SCALE) * v.scale,
    };
  }

  /* ------------------------------------------------------------------ */
  /* canvas rendering                                                   */

  function draw() {
    const ctx = ui.canvas.getContext('2d');
    sizeCanvas();
    const dpr = window.devicePixelRatio || 1;
    const w = ui.canvas._cssW;
    const h = ui.canvas._cssH;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const entry = selectedEntry();
    const model = state.model;
    if (!entry || !model) {
      ctx.fillStyle = COLORS.panel;
      ctx.fillRect(0, 0, w, h);
      return;
    }
    const view = state.view;

    // visible texel window
    const tl = screenToTexel(0, 0);
    const br = screenToTexel(w, h);
    const ci0 = Math.floor(tl.x);
    const ci1 = Math.ceil(br.x);
    const cj0 = Math.floor(tl.y);
    const cj1 = Math.ceil(br.y);

    // 1. wrapped texture
    for (let j = cj0; j < cj1; j++) {
      for (let i = ci0; i < ci1; i++) {
        const a = T.texelAlpha(model, i, j).alpha;
        const p0 = texelToScreen(i, j);
        const s = view.scale;
        ctx.fillStyle = texelShade(a);
        ctx.fillRect(p0.x, p0.y, s + 0.6, s + 0.6);
      }
    }

    // 2. grid lines
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = ci0; i <= ci1; i++) {
      const p = texelToScreen(i, 0);
      ctx.moveTo(Math.round(p.x) + 0.5, 0);
      ctx.lineTo(Math.round(p.x) + 0.5, h);
    }
    for (let j = cj0; j <= cj1; j++) {
      const p = texelToScreen(0, j);
      ctx.moveTo(0, Math.round(p.y) + 0.5);
      ctx.lineTo(w, Math.round(p.y) + 0.5);
    }
    ctx.stroke();

    // 3. all faces, faint outlines (selection aid)
    ctx.lineWidth = 1;
    for (const other of state.faces) {
      if (other.face.id === entry.face.id) continue;
      drawTriangle(ctx, other.face.verts, 'rgba(128,140,160,0.4)', false);
    }

    drawNodeCells(ctx, entry, model);


    // 7. hover cell
    if (state.hoverCell) {
      const p = texelToScreen(state.hoverCell.i, state.hoverCell.j);
      ctx.strokeStyle = COLORS.text;
      ctx.lineWidth = 2;
      ctx.strokeRect(p.x + 0.5, p.y + 0.5, view.scale - 1, view.scale - 1);
    }
  }

  function drawNodeCells(ctx, entry, model) {
    const root = ensureTree(entry);
    const node = resolvePath(root, state.selectedPath) || root;
    const rows = T.cellRows(model, node);
    const color = COLORS[node.kind === 'M' ? 'M' : node.kind === 'U' ? 'U' : node.kind];
    const s = state.view.scale;

    // Visited cells, tinted by each cell's own verdict: transparent -> blue,
    // opaque -> amber.  Outline weights scale with zoom so the mesh stays
    // legible when a node spans just a few texels.
    for (const row of rows) {
      const p = texelToScreen(row.i, row.j);
      const inset = s >= 6 ? 0.9 : 0.2;
      ctx.fillStyle = withAlpha(row.opaque ? COLORS.O : COLORS.T, 0.34);
      ctx.fillRect(p.x + inset, p.y + inset, Math.max(0, s - 2 * inset), Math.max(0, s - 2 * inset));
      ctx.strokeStyle = withAlpha(row.opaque ? COLORS.O : COLORS.T, 0.95);
      ctx.lineWidth = s >= 10 ? 1.4 : 1;
      ctx.strokeRect(p.x + inset, p.y + inset, Math.max(0, s - 2 * inset), Math.max(0, s - 2 * inset));
    }

    // children of a mixed node, dashed: the split the tree is about to make
    if (node.children) {
      ctx.setLineDash([4, 4]);
      for (const child of node.children) {
        drawTriangle(ctx, child.verts, withAlpha(COLORS.accent, 0.6), false);
      }
      ctx.setLineDash([]);
    }

    // the node's triangle, outlined in its classification colour
    drawTriangle(ctx, node.verts, color, true);
  }

  function texelShade(alpha) {
    // muted slate ramp so classification overlays stay readable
    const t = alpha / 255;
    const r = Math.round(40 + 105 * t);
    const g = Math.round(50 + 112 * t);
    const b = Math.round(64 + 116 * t);
    return `rgb(${r},${g},${b})`;
  }

  function withAlpha(color, a) {
    // color is expected as #rrggbb from the palette
    if (/^#([0-9a-f]{6})$/i.test(color)) {
      const v = parseInt(color.slice(1), 16);
      return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
    }
    return color;
  }

  function drawTriangle(ctx, verts, color, thick) {
    ctx.strokeStyle = color;
    ctx.lineWidth = thick ? 2 : 1;
    ctx.beginPath();
    for (let k = 0; k < 3; k++) {
      const p = texelToScreen(verts[k][0] / T.SCALE, verts[k][1] / T.SCALE);
      if (k === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    }
    ctx.closePath();
    ctx.stroke();
  }

  /* ------------------------------------------------------------------ */
  /* tree panel                                                         */

  function renderTree() {
    const entry = selectedEntry();
    ui.tree.textContent = '';
    if (!entry) return;
    ui.faceHint.textContent = `面 id ${entry.face.id}`;

    const rows = document.createDocumentFragment();
    const build = (node, path) => {
      const key = pathKey(path);
      const row = document.createElement('div');
      row.className = 'tree-row';
      row.dataset.path = key;
      if (pathKey(state.selectedPath) === key) row.classList.add('sel');
      row.style.paddingLeft = (8 + path.length * 15) + 'px';

      const caret = document.createElement('span');
      caret.className = 'tw' + (node.children ? '' : ' leaf');
      caret.textContent = node.children ? (state.expanded.has(key) ? '▾' : '▸') : '·';
      row.appendChild(caret);

      const badge = document.createElement('span');
      badge.className = 'badge ' + (node.kind === 'M' ? 'M' : node.kind);
      badge.textContent = node.kind === 'M' ? 'M' : node.kind;
      row.appendChild(badge);

      const label = document.createElement('span');
      label.className = 'lbl';
      label.textContent = path.length ? path.join('.') : '根';
      row.appendChild(label);

      const count = document.createElement('span');
      count.className = 'cnt';
      const c = T.nodeCounts(state.model, node);
      count.textContent = `${c.transparent}T/${c.opaque}O`;
      row.appendChild(count);

      row.addEventListener('click', (ev) => {
        if (node.children && ev.target === caret) {
          toggleExpand(key);
        } else {
          selectNode(path.slice());
        }
      });
      rows.appendChild(row);

      if (node.children && state.expanded.has(key)) {
        node.children.forEach((child, idx) => build(child, path.concat(idx)));
      }
    };
    build(ensureTree(entry), []);
    ui.tree.appendChild(rows);
  }

  function toggleExpand(key) {
    if (state.expanded.has(key)) state.expanded.delete(key);
    else state.expanded.add(key);
    renderTree();
  }

  function selectNode(path) {
    state.selectedPath = path;
    renderTree();
    renderNodePanel();
    requestDraw();
  }

  function expandAll(bool) {
    state.expanded = new Set();
    const entry = selectedEntry();
    if (entry && bool) {
      const walk = (node, path) => {
        if (!node.children) return;
        state.expanded.add(pathKey(path));
        node.children.forEach((child, idx) => walk(child, path.concat(idx)));
      };
      walk(ensureTree(entry), []);
    } else {
      state.expanded = new Set(['0']);
    }
    renderTree();
  }

  /* ------------------------------------------------------------------ */
  /* node detail panel                                                  */

  function renderNodePanel() {
    const entry = selectedEntry();
    ui.nodeStats.textContent = '';
    ui.cellBody.textContent = '';
    if (!entry) { ui.nodePath.textContent = ''; ui.nodeKind.textContent = ''; return; }
    const root = ensureTree(entry);
    const node = resolvePath(root, state.selectedPath) || root;
    const model = state.model;
    const rows = T.cellRows(model, node);

    ui.nodePath.textContent = nodeLabel(state.selectedPath);
    ui.nodeKind.innerHTML = '';
    const badge = document.createElement('span');
    badge.className = 'badge ' + (node.kind === 'M' ? 'M' : node.kind);
    badge.textContent = node.kind === 'M' ? 'M' : node.kind;
    ui.nodeKind.appendChild(badge);
    ui.nodeKind.appendChild(document.createTextNode(' ' + nodeKindName(node.kind)));

    const verts = node.verts;
    const counts = T.nodeCounts(model, node);
    const info = [
      ['深度', String(node.depth)],
      ['顶点 a', `${fmtNum(verts[0][0])}, ${fmtNum(verts[0][1])}`],
      ['顶点 b', `${fmtNum(verts[1][0])}, ${fmtNum(verts[1][1])}`],
      ['顶点 c', `${fmtNum(verts[2][0])}, ${fmtNum(verts[2][1])}`],
      ['访问格', `${counts.cellCount}（不透明 ${counts.opaque}，透明 ${counts.transparent}）`],
    ];
    for (const [k, v] of info) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      ui.nodeStats.appendChild(dt);
      ui.nodeStats.appendChild(dd);
    }

    const frag = document.createDocumentFragment();
    for (const row of rows) {
      const tr = document.createElement('tr');
      const cells = [
        `${row.i},${row.j}`,
        `${row.wi},${row.wj}`,
        String(row.alpha),
      ];
      for (const text of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.appendChild(td);
      }
      const td = document.createElement('td');
      td.textContent = row.opaque ? '不透明' : '透明';
      td.className = row.opaque ? 'op' : 'tr';
      tr.appendChild(td);
      tr.addEventListener('mouseenter', () => {
        state.hoverCell = { i: row.i, j: row.j };
        requestDraw();
      });
      tr.addEventListener('mouseleave', () => {
        state.hoverCell = null;
        requestDraw();
      });
      frag.appendChild(tr);
    }
    ui.cellBody.appendChild(frag);

    const wrapInfo = model.width !== 1 || model.height !== 1
      ? `纹理 ${model.width}×${model.height}，原格按各自非负余数绕回。`
      : '纹理 1×1。';
    ui.cellNote.textContent =
      `${wrapInfo} 阈值 ${state.threshold}：α ≥ 阈值即为不透明；` +
      '边与顶点访问到的格也计入。';
  }

  /* ------------------------------------------------------------------ */
  /* page-wide rendering                                                */

  function renderAll() {
    renderTree();
    renderNodePanel();
    requestDraw();
  }

  let drawQueued = false;
  function requestDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => {
      drawQueued = false;
      draw();
    });
  }

  function syncFaceSelect() {
    ui.faceSelect.textContent = '';
    for (const entry of state.faces) {
      const opt = document.createElement('option');
      opt.value = String(entry.face.id);
      opt.textContent = `面 ${entry.face.id}`;
      if (entry.face.id === state.selectedFaceId) opt.selected = true;
      ui.faceSelect.appendChild(opt);
    }
  }

  /* ------------------------------------------------------------------ */
  /* pointer interaction                                                */

  let drag = null;

  function canvasPoint(ev) {
    const rect = ui.canvas.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  function faceAt(texelX, texelY) {
    // exact point-in-triangle with scaled integer coordinates
    const x = texelX * T.SCALE;
    const y = texelY * T.SCALE;
    for (const entry of state.faces) {
      const [a, b, c] = entry.face.verts;
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      const s1 = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
      const s2 = (c[0] - b[0]) * (y - b[1]) - (c[1] - b[1]) * (x - b[0]);
      const s3 = (a[0] - c[0]) * (y - c[1]) - (a[1] - c[1]) * (x - c[0]);
      const eps = T.SCALE; // one texel tolerance for picking
      const hit = area > 0
        ? (s1 >= -eps && s2 >= -eps && s3 >= -eps)
        : (s1 <= eps && s2 <= eps && s3 <= eps);
      if (hit) return entry;
    }
    return null;
  }

  ui.canvas.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    const p = canvasPoint(ev);
    const w = screenToTexel(p.x, p.y);
    drag = {
      startX: ev.clientX,
      startY: ev.clientY,
      cx: state.view.cx,
      cy: state.view.cy,
      moved: false,
      texel: w,
    };
    try {
      ui.canvas.setPointerCapture(ev.pointerId);
    } catch {
      // Synthetic events have no active pointer; dragging still works via
      // pointermove, so a failed capture is harmless.
    }
  });

  ui.canvas.addEventListener('pointermove', (ev) => {
    const p = canvasPoint(ev);
    const w = screenToTexel(p.x, p.y);
    const i = Math.floor(w.x);
    const j = Math.floor(w.y);
    if (state.model) {
      const t = T.texelAlpha(state.model, i, j);
      state.hoverCell = { i, j };
      ui.hover.textContent =
        `原格 (${i}, ${j}) → 绕回 (${t.wi}, ${t.wj}) · α ${t.alpha} · ` +
        `${t.alpha >= state.threshold ? '不透明' : '透明'}`;
      requestDraw();
    }
    if (drag) {
      const dx = ev.clientX - drag.startX;
      const dy = ev.clientY - drag.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
      state.view.cx = drag.cx - dx * T.SCALE / state.view.scale;
      state.view.cy = drag.cy - dy * T.SCALE / state.view.scale;
      requestDraw();
    }
  });

  function endDrag(ev) {
    if (!drag) return;
    const wasClick = !drag.moved;
    const texel = drag.texel;
    drag = null;
    if (wasClick) {
      const entry = faceAt(texel.x, texel.y);
      if (entry && entry.face.id !== state.selectedFaceId) {
        state.selectedFaceId = entry.face.id;
        state.selectedPath = [];
        state.expanded = new Set(['0']);
        fitView();
        syncFaceSelect();
        renderAll();
      }
    }
  }
  ui.canvas.addEventListener('pointerup', endDrag);
  ui.canvas.addEventListener('pointercancel', () => { drag = null; });

  ui.canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const p = canvasPoint(ev);
    const before = screenToTexel(p.x, p.y);
    const factor = Math.exp(-ev.deltaY * 0.0015);
    state.view.scale = Math.max(0.5, Math.min(400, state.view.scale * factor));
    const after = screenToTexel(p.x, p.y);
    state.view.cx += (before.x - after.x) * T.SCALE;
    state.view.cy += (before.y - after.y) * T.SCALE;
    requestDraw();
  }, { passive: false });

  ui.canvas.addEventListener('pointerleave', () => {
    state.hoverCell = null;
    if (!drag) ui.hover.textContent = '悬停查看格坐标与透明度';
    requestDraw();
  });

  /* ------------------------------------------------------------------ */
  /* import / controls                                                  */

  function applyDocument(doc) {
    clearError();
    let model;
    try {
      model = T.validate(doc);
    } catch (err) {
      fail('导入失败：' + err.message);
      return false;
    }
    state.model = model;
    state.threshold = model.threshold;
    state.depth = model.depth;
    ui.threshold.value = String(state.threshold);
    ui.thresholdVal.textContent = String(state.threshold);
    ui.depth.value = String(state.depth);
    state.selectedFaceId = model.faces[0].id;
    state.selectedPath = [];
    state.expanded = new Set(['0']);
    rebuild();
    return true;
  }

  function loadSample(url = SAMPLE_URL) {
    fetch(url, { cache: 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((doc) => {
        if (!applyDocument(doc)) return;
      })
      .catch(() => {
        // Offline or file://: fall back to the embedded copy of the sample.
        if (url === SAMPLE_URL) applyDocument(EMBEDDED_SAMPLE);
        else fail('无法读取样例 ' + url + '，请直接导入 JSON 文件。');
      });
  }

  function fillSampleSelect() {
    ui.sampleSelect.textContent = '';
    for (const item of SAMPLE_FILES) {
      const opt = document.createElement('option');
      opt.value = item.url;
      opt.textContent = item.label;
      ui.sampleSelect.appendChild(opt);
    }
  }

  ui.file.addEventListener('change', () => {
    const file = ui.file.files && ui.file.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      let doc;
      try {
        doc = JSON.parse(String(reader.result));
      } catch (err) {
        fail('JSON 解析失败：' + err.message);
        return;
      }
      applyDocument(doc);
    };
    reader.onerror = () => fail('读取文件失败');
    reader.readAsText(file);
    ui.file.value = '';
  });

  let thresholdQueued = false;
  ui.threshold.addEventListener('input', () => {
    state.threshold = Number(ui.threshold.value);
    ui.thresholdVal.textContent = String(state.threshold);
    if (thresholdQueued) return;
    thresholdQueued = true;
    requestAnimationFrame(() => {
      thresholdQueued = false;
      rebuild();
    });
  });

  ui.depth.addEventListener('change', () => {
    state.depth = Number(ui.depth.value);
    rebuild();
  });

  ui.faceSelect.addEventListener('change', () => {
    const id = Number(ui.faceSelect.value);
    if (!state.byId.has(id)) return;
    state.selectedFaceId = id;
    state.selectedPath = [];
    state.expanded = new Set(['0']);
    fitView();
    renderAll();
  });

  ui.exportBtn.addEventListener('click', () => {
    if (!state.model) return;
    const doc = T.exportDocument(state.model);
    const text = JSON.stringify(doc, null, 2) + '\n';
    const blob = new Blob([text], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'opacity-microtriangles-classification.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 0);
  });

  ui.resetView.addEventListener('click', () => fitView());
  ui.expandAll.addEventListener('click', () => expandAll(true));
  ui.collapseAll.addEventListener('click', () => expandAll(false));

  window.addEventListener('resize', () => {
    if (!state.model) { requestDraw(); return; }
    fitView();
  });

  const themeQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const onTheme = () => { readPalette(); requestDraw(); };
  if (themeQuery.addEventListener) themeQuery.addEventListener('change', onTheme);
  else themeQuery.addListener(onTheme);

  // expose a small hook for automated checks
  window.opacityMicrotree = {
    getState: () => ({
      faceId: state.selectedFaceId,
      path: state.selectedPath,
      threshold: state.threshold,
      depth: state.depth,
      faces: state.faces.map((f) => ({ id: f.face.id, tree: entryValue(f) })),
    }),
    exportDocument: () => (state.model ? T.exportDocument(state.model) : null),
    applyDocument,
    selectFace: (id) => {
      if (!state.byId.has(id)) return false;
      state.selectedFaceId = id;
      state.selectedPath = [];
      state.expanded = new Set(['0']);
      fitView();
      syncFaceSelect();
      renderAll();
      return true;
    },
    selectNode: (path) => {
      const entry = selectedEntry();
      if (!entry || !resolvePath(ensureTree(entry), path)) return false;
      selectNode(path);
      return true;
    },
    loaded: () => Boolean(state.model),
    // test hooks: canvas projection and picking
    viewInfo: () => ({
      cx: state.view.cx, cy: state.view.cy, scale: state.view.scale,
      width: ui.canvas._cssW, height: ui.canvas._cssH, scaleUnit: T.SCALE,
    }),
    hitTest: (texelX, texelY) => {
      const hit = faceAt(texelX, texelY);
      return hit ? hit.face.id : null;
    },
  };

  /* ------------------------------------------------------------------ */
  /* boot                                                               */

  readPalette();
  fillSampleSelect();
  ui.sampleSelect.addEventListener('change', () => {
    loadSample(ui.sampleSelect.value);
  });
  sizeCanvas();
  draw();
  loadSample();
})();
