/* 加权直骨架屋顶 —— 页面交互层（纯原生 JS + Three.js 全局 UMD） */
(function () {
  'use strict';
  const E = window.RoofEngine;
  const THREE = window.THREE;
  const SAMPLES = window.ROOF_SAMPLES || {};

  const TYPE_COLOR = { ridge: 0xfbbf24, valley: 0xa78bfa, hip: 0xfb923c, gable_rake: 0xf472b6 };
  const TYPE_CSS = { ridge: '#fbbf24', valley: '#a78bfa', hip: '#fb923c', gable_rake: '#f472b6' };
  const TYPE_LABEL = { ridge: '脊线 ridge', valley: '谷线 valley', hip: '脊坡 hip', gable_rake: '山墙斜檐 gable_rake' };

  /* ---------------- 全局状态 ---------------- */
  let doc = null;
  let result = null;
  let h = 0;
  let hMax = 1;
  let computeMs = 0;
  let selection = null; // {kind:'source'|'skeleton'|'node', id}
  const history = { stack: [], index: -1 };
  let playing = false, playRAF = null, playT = 0;

  const $ = id => document.getElementById(id);
  const banner = $('banner');
  const canvas2d = $('canvas2d'), ctx2d = canvas2d.getContext('2d');
  const view2d = { W: 0, H: 0, dpr: 1, scale: 1, cx: 0, cy: 0, panX: 0, panY: 0 };

  const canvas3d = $('canvas3d');
  let renderer3d = null, scene3d = null, camera3d = null;
  const three = {}; // groups + slice objects
  const orbit = { theta: -0.7, phi: 1.02, radius: 120, target: new THREE.Vector3() };
  let pickables = [];

  const drag = { mode: null, ring: -1, vi: -1, moved: false, startX: 0, startY: 0, lastX: 0, lastY: 0,
    candidateDoc: null, liveResult: null, lastLive: 0, panStart: null, hit: null };

  /* ---------------- 工具 ---------------- */
  const clone = o => JSON.parse(JSON.stringify(o));
  const fmt = (x, n = 3) => (Number.isFinite(x) ? x.toFixed(n) : '—');
  function download(filename, text, mime) {
    const blob = new Blob([text], { type: mime || 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  function docBounds(d) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const rings = [d.outer, ...(d.holes || [])];
    for (const r of rings) for (const v of r.vertices) {
      minX = Math.min(minX, v[0]); maxX = Math.max(maxX, v[0]);
      minY = Math.min(minY, v[1]); maxY = Math.max(maxY, v[1]);
    }
    if (!isFinite(minX)) { minX = minY = 0; maxX = maxY = 10; }
    return { minX, minY, maxX, maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w: maxX - minX, h: maxY - minY };
  }

  /* ---------------- 横幅 ---------------- */
  function showErrors(errors) {
    const lines = errors.slice(0, 14).map(e => {
      const ring = e.ring == null ? '全局' : (e.ring === 0 ? '外环(ring 0)' : `孔洞环 ring ${e.ring}`);
      const loc = [ring, e.edge != null ? `边 ${e.edge}` : null, e.vertex != null ? `顶点 ${e.vertex}` : null].filter(Boolean).join(' · ');
      return `• [${loc}] ${e.message}`;
    });
    banner.className = 'banner';
    banner.innerHTML = `<span class="b-icon">⚠</span><div>${lines.join('\n')}${errors.length > 14 ? `\n… 共 ${errors.length} 条错误` : ''}</div>`;
  }
  function showOk(msg) {
    banner.className = 'banner ok';
    banner.innerHTML = `<span class="b-icon">✓</span><div>${msg}</div>`;
  }
  function hideBanner() { banner.className = 'banner hidden'; }

  /* ---------------- 历史 ---------------- */
  function pushHistory(d) {
    history.stack = history.stack.slice(0, history.index + 1);
    history.stack.push(clone(d));
    if (history.stack.length > 120) history.stack.shift();
    history.index = history.stack.length - 1;
    updateUndoRedo();
  }
  function updateUndoRedo() {
    $('btnUndo').disabled = history.index <= 0;
    $('btnRedo').disabled = history.index >= history.stack.length - 1;
  }
  function loadDoc(d) {
    doc = clone(d);
    selection = null;
    frameNext3d = true;
    pushHistory(doc);
    recompute(true);
  }
  function commitEdit(nd) {
    if (JSON.stringify(nd) === JSON.stringify(doc)) return;
    doc = nd;
    pushHistory(doc);
    recompute(false);
  }
  function undo() {
    if (history.index <= 0) return;
    history.index--; doc = clone(history.stack[history.index]);
    selection = null; recompute(false); updateUndoRedo();
  }
  function redo() {
    if (history.index >= history.stack.length - 1) return;
    history.index++; doc = clone(history.stack[history.index]);
    selection = null; recompute(false); updateUndoRedo();
  }

  /* ---------------- 计算与刷新 ---------------- */
  function recompute(resetHeight) {
    const t0 = performance.now();
    let res;
    try { res = E.compute(doc); }
    catch (e) { showErrors([{ code: 'engine', message: '引擎异常: ' + (e && e.message) }]); console.error(e); return; }
    computeMs = performance.now() - t0;
    if (!res.ok) { showErrors(res.errors || [{ message: '计算被拒绝' }]); return; }
    result = res;
    hMax = Math.max(res.stats.max_height, 1e-6);
    if (resetHeight || h > hMax) h = hMax * 0.45;
    $('hSlider').max = String(hMax);
    $('hNumber').max = String(hMax);
    syncHControls();
    hideBanner();
    fit2d();
    build3d(frameNext3d);
    frameNext3d = false;
    updateSlice3d();
    render2d();
    renderStats();
    renderTables();
    renderSelection();
    updateSelectionHighlights();
  }

  function setH(v, fromControl) {
    if (!result) return;
    h = Math.min(hMax, Math.max(0, v));
    syncHControls();
    updateSlice3d();
    render2d();
    const rings = E.sliceWavefront(result, h);
    $('hMeta').textContent = `h = ${fmt(h, 4)} / h_max = ${fmt(hMax, 4)} · 活动波前环 ${rings.length} 个`;
    $('hBadge').textContent = `h = ${fmt(h, 3)}`;
  }
  function syncHControls() {
    $('hSlider').value = String(h);
    $('hNumber').value = h.toFixed(3);
    $('hBadge').textContent = `h = ${fmt(h, 3)}`;
  }

  /* ================= 二维画布 ================= */
  function resize2d() {
    const wrap = canvas2d.parentElement;
    const w = wrap.clientWidth, hh = wrap.clientHeight;
    view2d.W = w; view2d.H = hh; view2d.dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas2d.width = Math.round(w * view2d.dpr);
    canvas2d.height = Math.round(hh * view2d.dpr);
  }
  function fit2d() {
    if (!doc) return;
    const b = docBounds(doc);
    view2d.cx = b.cx; view2d.cy = b.cy;
    const pad = 46;
    const sx = (view2d.W - pad * 2) / Math.max(b.w, 1e-6);
    const sy = (view2d.H - pad * 2) / Math.max(b.h, 1e-6);
    view2d.scale = Math.min(sx, sy);
    view2d.panX = 0; view2d.panY = 0;
  }
  function w2s(wx, wy) {
    return {
      x: (wx - view2d.cx) * view2d.scale + view2d.W / 2 + view2d.panX,
      y: view2d.H / 2 - (wy - view2d.cy) * view2d.scale + view2d.panY,
    };
  }
  function s2w(sx, sy) {
    return {
      x: (sx - view2d.W / 2 - view2d.panX) / view2d.scale + view2d.cx,
      y: -(sy - view2d.H / 2 - view2d.panY) / view2d.scale + view2d.cy,
    };
  }
  function ringVertices(d, ring) { return ring === 0 ? d.outer.vertices : d.holes[ring - 1].vertices; }

  function render2d() {
    if (!doc || !result) return;
    resize2d();
    const ctx = ctx2d;
    ctx.setTransform(view2d.dpr, 0, 0, view2d.dpr, 0, 0);
    ctx.clearRect(0, 0, view2d.W, view2d.H);
    // 背景网格
    drawGrid2d(ctx);

    const vdoc = drag.candidateDoc || doc;
    const vres = drag.liveResult || result;

    // 底面填充（外环 + 孔洞，evenodd）
    ctx.beginPath();
    traceRingPath(ctx, vdoc.outer.vertices);
    for (const hole of (vdoc.holes || [])) traceRingPath(ctx, hole.vertices);
    ctx.fillStyle = drag.candidateDoc ? 'rgba(52,211,153,0.10)' : 'rgba(56,189,248,0.07)';
    ctx.fill('evenodd');

    // 檐口/底图边（源边）
    const rings = [vdoc.outer, ...(vdoc.holes || [])];
    rings.forEach((r, ri) => {
      const ringIdx = ri; // 0 outer, 1.. holes
      r.edges.forEach((e, ei) => {
        const a = w2s(r.vertices[ei][0], r.vertices[ei][1]);
        const b = w2s(r.vertices[(ei + 1) % r.vertices.length][0], r.vertices[(ei + 1) % r.vertices.length][1]);
        const isSel = selection && selection.kind === 'source' && result.model.edgeMap &&
          (() => { const ed = result.model.edgeMap ? [...result.model.edgeMap.values()].find(x => x.ring === ringIdx && x.index === ei) : null; return selection.id === (ed ? ed.eid : -1); })();
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
        if (isSel) { ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 4.5; }
        else if (e.gable) { ctx.strokeStyle = TYPE_CSS.gable; ctx.lineWidth = 3; }
        else { ctx.strokeStyle = '#7d8aa3'; ctx.lineWidth = 1.6; }
        ctx.lineCap = 'round'; ctx.stroke();
        if (isSel) { ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2; ctx.stroke(); }
      });
    });

    // 骨架边
    for (const g of vres.gedges) {
      if (g.eave) continue;
      const u = vres.nodes[g.u], v = vres.nodes[g.v];
      const a = w2s(u.x, u.y), b = w2s(v.x, v.y);
      const isSel = selection && selection.kind === 'skeleton' && selection.id === g.id;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = isSel ? '#ffffff' : (TYPE_CSS[g.type] || '#ccc');
      ctx.lineWidth = isSel ? 3.4 : 1.7;
      ctx.globalAlpha = drag.liveResult ? 0.55 : 0.95;
      ctx.stroke(); ctx.globalAlpha = 1;
    }

    // 波前环（当前 h）
    const wfRings = E.sliceWavefront(vres, h);
    ctx.save();
    ctx.shadowColor = 'rgba(34,211,238,.8)'; ctx.shadowBlur = 7;
    ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 2.2; ctx.lineJoin = 'round';
    for (const ring of wfRings) {
      ctx.beginPath();
      ring.forEach((p, i) => { const s = w2s(p.x, p.y); if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.closePath(); ctx.stroke();
    }
    ctx.restore();

    // 事件节点
    for (const n of vres.nodes) {
      if (n.event_type === 'eave') continue;
      const s = w2s(n.x, n.y);
      const multi = (n.edge_ids || []).length >= 3 || n.event_type === 'multi';
      const isSel = selection && selection.kind === 'node' && selection.id === n.id;
      ctx.beginPath(); ctx.arc(s.x, s.y, isSel ? 7 : (multi ? 5.5 : 4), 0, Math.PI * 2);
      ctx.fillStyle = isSel ? '#ffffff' : (multi ? '#fde68a' : '#67e8f9');
      ctx.fill();
      ctx.lineWidth = 1.4; ctx.strokeStyle = 'rgba(10,14,22,.9)'; ctx.stroke();
    }

    // 可拖拽顶点手柄
    const drawHandles = (d, ringIdx) => {
      const vs = ringVertices(d, ringIdx);
      vs.forEach((v, vi) => {
        const s = w2s(v[0], v[1]);
        const active = drag.mode === 'vertex' && drag.ring === ringIdx && drag.vi === vi;
        const hover = drag.hoverVertex && drag.hoverVertex.ring === ringIdx && drag.hoverVertex.vi === vi;
        const sz = active ? 7 : (hover ? 6.5 : 4.6);
        ctx.beginPath(); ctx.rect(s.x - sz / 2, s.y - sz / 2, sz, sz);
        ctx.fillStyle = active ? '#34d399' : '#f8fafc';
        ctx.fill();
        ctx.lineWidth = 1.4; ctx.strokeStyle = '#0b0e14'; ctx.stroke();
      });
    };
    drawHandles(vdoc, 0);
    (vdoc.holes || []).forEach((_, hi) => drawHandles(vdoc, hi + 1));
  }

  function traceRingPath(ctx, verts) {
    verts.forEach((v, i) => { const s = w2s(v[0], v[1]); if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
    ctx.closePath();
  }
  function drawGrid2d(ctx) {
    const b = docBounds(doc);
    const step = niceStep(view2d.scale);
    const x0 = Math.floor((b.minX - 20) / step) * step, x1 = b.maxX + 20;
    const y0 = Math.floor((b.minY - 20) / step) * step, y1 = b.maxY + 20;
    ctx.strokeStyle = 'rgba(148,163,184,.08)'; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = x0; x <= x1; x += step) { const a = w2s(x, y0), bb = w2s(x, y1); ctx.moveTo(a.x, a.y); ctx.lineTo(bb.x, bb.y); }
    for (let y = y0; y <= y1; y += step) { const a = w2s(x0, y), bb = w2s(x1, y); ctx.moveTo(a.x, a.y); ctx.lineTo(bb.x, bb.y); }
    ctx.stroke();
  }
  function niceStep(scale) {
    const target = 70 / scale;
    const pow = Math.pow(10, Math.floor(Math.log10(target)));
    const n = target / pow;
    return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7 ? 5 : 10) * pow;
  }

  /* ---------- 2D 命中测试 ---------- */
  function eventPos(n) { return w2s(n.x, n.y); }
  function hitTest2d(sx, sy) {
    // 顶点手柄优先
    for (let ring = 0; ring <= (doc.holes || []).length; ring++) {
      const vs = ringVertices(doc, ring);
      for (let vi = 0; vi < vs.length; vi++) {
        const s = w2s(vs[vi][0], vs[vi][1]);
        if (Math.hypot(s.x - sx, s.y - sy) <= 9) return { type: 'vertex', ring, vi };
      }
    }
    // 事件节点
    for (const n of result.nodes) {
      if (n.event_type === 'eave') continue;
      const s = eventPos(n);
      if (Math.hypot(s.x - sx, s.y - sy) <= 9) return { type: 'node', id: n.id };
    }
    // 骨架边
    let best = null, bestD = 6;
    for (const g of result.gedges) {
      if (g.eave) continue;
      const u = result.nodes[g.u], v = result.nodes[g.v];
      const a = w2s(u.x, u.y), b = w2s(v.x, v.y);
      const info = segScreenInfo(sx, sy, a, b);
      if (info.d < bestD) { bestD = info.d; best = { type: 'skeleton', id: g.id }; }
    }
    if (best) return best;
    // 底图边
    bestD = 7;
    const rings = [doc.outer, ...(doc.holes || [])];
    for (let ring = 0; ring < rings.length; ring++) {
      const r = rings[ring];
      for (let ei = 0; ei < r.edges.length; ei++) {
        const a = w2s(r.vertices[ei][0], r.vertices[ei][1]);
        const b = w2s(r.vertices[(ei + 1) % r.vertices.length][0], r.vertices[(ei + 1) % r.vertices.length][1]);
        const info = segScreenInfo(sx, sy, a, b);
        if (info.d < bestD) { bestD = info.d; best = { type: 'source', ring, edge: ei }; }
      }
    }
    return best;
  }
  function segScreenInfo(px, py, a, b) {
    const abx = b.x - a.x, aby = b.y - a.y, L2 = abx * abx + aby * aby || 1;
    let t = ((px - a.x) * abx + (py - a.y) * aby) / L2;
    t = Math.max(0, Math.min(1, t));
    return { d: Math.hypot(px - (a.x + abx * t), py - (a.y + aby * t)), t };
  }
  function sourceEidOf(ring, edge) {
    const ed = [...result.model.edgeMap.values()].find(x => x.ring === ring && x.index === edge);
    return ed ? ed.eid : null;
  }
  function focusWorld(wx, wy) {
    view2d.panX = -(wx - view2d.cx) * view2d.scale;
    view2d.panY = (wy - view2d.cy) * view2d.scale;
    render2d();
  }

  /* ---------- 2D 指针交互 ---------- */
  function bind2d() {
    canvas2d.addEventListener('pointerdown', e => {
      canvas2d.setPointerCapture(e.pointerId);
      const rect = canvas2d.getBoundingClientRect();
      const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
      drag.startX = drag.lastX = sx; drag.startY = drag.lastY = sy; drag.moved = false;
      const hit = hitTest2d(sx, sy);
      drag.hit = hit;
      if (hit && hit.type === 'vertex') {
        drag.mode = 'vertex'; drag.ring = hit.ring; drag.vi = hit.vi;
        drag.candidateDoc = clone(doc); drag.liveResult = null;
        $('dragHint').classList.remove('hidden');
      } else {
        drag.mode = 'maybe';
      }
    });
    canvas2d.addEventListener('pointermove', e => {
      const rect = canvas2d.getBoundingClientRect();
      const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
      const dx = sx - drag.lastX, dy = sy - drag.lastY;
      if (Math.hypot(sx - drag.startX, sy - drag.startY) > 4) drag.moved = true;
      drag.lastX = sx; drag.lastY = sy;
      if (drag.mode === 'vertex') {
        const w = s2w(sx, sy);
        const vs = ringVertices(drag.candidateDoc, drag.ring);
        vs[drag.vi] = [w.x, w.y];
        const errs = E.validateDoc(drag.candidateDoc);
        const hint = $('dragHint');
        if (errs.length) {
          hint.classList.remove('ok');
          hint.textContent = '✗ ' + (errs[0].message || '非法编辑');
          drag.liveResult = null;
        } else {
          hint.classList.add('ok'); hint.textContent = '✓ 合法位置，松开提交';
          const now = performance.now();
          if (now - drag.lastLive > 160) {
            drag.lastLive = now;
            try { const lr = E.compute(drag.candidateDoc); if (lr.ok) drag.liveResult = lr; } catch (_) {}
          }
        }
        render2d();
      } else if (drag.mode === 'maybe' && e.buttons === 1 && (!drag.hit || drag.hit.type !== 'vertex')) {
        // 拖空白 / 非手柄处 → 平移
        if (drag.moved) {
          view2d.panX += dx; view2d.panY += dy;
          render2d();
        }
      } else {
        // hover 光标
        const hit = hitTest2d(sx, sy);
        drag.hoverVertex = hit && hit.type === 'vertex' ? hit : null;
        canvas2d.style.cursor = hit && hit.type === 'vertex' ? 'grab' : (hit ? 'pointer' : 'crosshair');
      }
    });
    function endPointer(e) {
      const rect = canvas2d.getBoundingClientRect();
      const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
      if (drag.mode === 'vertex') {
        const errs = E.validateDoc(drag.candidateDoc);
        $('dragHint').classList.add('hidden');
        if (!errs.length) {
          commitEdit(drag.candidateDoc);
          showOk('顶点已移动，骨架与屋顶已重建（可 Ctrl+Z 撤销）');
          setTimeout(hideBanner, 2600);
        } else {
          showErrors(errs); // 保留原 result / doc
        }
        drag.mode = null; drag.candidateDoc = null; drag.liveResult = null;
        render2d();
      } else if (drag.mode === 'maybe' && !drag.moved && drag.hit) {
        handlePick(drag.hit);
      }
      drag.mode = null; drag.hit = null;
    }
    canvas2d.addEventListener('pointerup', endPointer);
    canvas2d.addEventListener('pointercancel', () => {
      drag.mode = null; drag.candidateDoc = null; drag.liveResult = null;
      $('dragHint').classList.add('hidden'); render2d();
    });
    canvas2d.addEventListener('wheel', e => {
      e.preventDefault();
      const rect = canvas2d.getBoundingClientRect();
      const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
      const before = s2w(sx, sy);
      const k = Math.exp(-e.deltaY * 0.0012);
      view2d.scale = Math.min(1e5, Math.max(1e-4, view2d.scale * k));
      const after = s2w(sx, sy);
      view2d.panX += (after.x - before.x) * view2d.scale;
      view2d.panY -= (after.y - before.y) * view2d.scale;
      render2d();
    }, { passive: false });
    $('btnFit2d').addEventListener('click', () => { resize2d(); fit2d(); render2d(); });
  }

  function handlePick(hit) {
    if (hit.type === 'source') {
      const eid = sourceEidOf(hit.ring, hit.edge);
      if (eid != null) select({ kind: 'source', id: eid });
    } else if (hit.type === 'skeleton') select({ kind: 'skeleton', id: hit.id });
    else if (hit.type === 'node') select({ kind: 'node', id: hit.id });
  }
  function select(sel) {
    selection = sel;
    render2d();
    renderSelection();
    renderTables();
    updateSelectionHighlights();
  }

  /* ================= 三维视图（Three.js） ================= */
  function init3d() {
    renderer3d = new THREE.WebGLRenderer({ canvas: canvas3d, antialias: true });
    renderer3d.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer3d.setClearColor(0x0b0e14, 1);
    renderer3d.toneMapping = THREE.ACESFilmicToneMapping;
    renderer3d.toneMappingExposure = 1.08;
    scene3d = new THREE.Scene();
    scene3d.fog = new THREE.Fog(0x0b0e14, 320, 1100);
    camera3d = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
    scene3d.add(new THREE.HemisphereLight(0xd6e4ff, 0x141a28, 0.85));
    const dir = new THREE.DirectionalLight(0xffffff, 1.0);
    dir.position.set(1.2, 2.2, 0.9); scene3d.add(dir);
    const dir2 = new THREE.DirectionalLight(0x88aaff, 0.3);
    dir2.position.set(-1.4, 1.0, -1.2); scene3d.add(dir2);
    three.roofGroup = new THREE.Group(); three.lineGroup = new THREE.Group();
    three.nodeGroup = new THREE.Group(); three.groundGroup = new THREE.Group();
    three.sliceGroup = new THREE.Group(); three.hlGroup = new THREE.Group();
    scene3d.add(three.groundGroup, three.roofGroup, three.lineGroup, three.nodeGroup, three.sliceGroup, three.hlGroup);
    bind3dOrbit();
    requestAnimationFrame(loop3d);
  }
  function resize3d() {
    if (!renderer3d || !camera3d) return;
    const wrap = canvas3d.parentElement;
    const w = wrap.clientWidth, hh = wrap.clientHeight;
    if (!w || !hh) return;
    renderer3d.setSize(w, hh, false);
    camera3d.aspect = w / hh; camera3d.updateProjectionMatrix();
  }
  function M(p) { return new THREE.Vector3(p[0], p[2], p[1]); } // 本引擎 (x,y,z=高) → Three (x, Y=高, Z=y)

  function disposeGroup(g) {
    while (g.children.length) {
      const ch = g.children.pop();
      ch.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) { (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m.dispose()); } });
    }
  }
  function faceColor(f) {
    if (f.gable) return new THREE.Color(0xd8e0ec);
    if (f.source_ring === 0) {
      // 外环坡面：钢蓝—青灰家族，按源边小幅变化，避免荧光感
      const c = new THREE.Color().setHSL(0.575 + (f.eid % 6) * 0.008, 0.42 + (f.eid % 3) * 0.05, 0.50 + (f.eid % 4) * 0.035);
      return c;
    }
    // 孔侧坡面：堇紫家族，与外环区分
    return new THREE.Color().setHSL(0.73 + (f.eid % 5) * 0.012, 0.42, 0.58 + (f.eid % 3) * 0.04);
  }
  let frameNext3d = true;
  function build3d(frameCamera) {
    resize3d();
    [three.roofGroup, three.lineGroup, three.nodeGroup, three.groundGroup, three.sliceGroup, three.hlGroup].forEach(disposeGroup);
    pickables = [];
    const b = docBounds(doc);
    const diag = Math.hypot(b.w, b.h);

    // 地面底面（含孔洞 Shape）
    const shape = new THREE.Shape();
    doc.outer.vertices.forEach((v, i) => i ? shape.lineTo(v[0], v[1]) : shape.moveTo(v[0], v[1]));
    shape.closePath();
    for (const hole of (doc.holes || [])) {
      const path = new THREE.Path();
      hole.vertices.forEach((v, i) => i ? path.lineTo(v[0], v[1]) : path.moveTo(v[0], v[1]));
      path.closePath(); shape.holes.push(path);
    }
    const groundGeo = new THREE.ShapeGeometry(shape);
    groundGeo.rotateX(Math.PI / 2);
    const ground = new THREE.Mesh(groundGeo, new THREE.MeshStandardMaterial({ color: 0x182236, roughness: 1, metalness: 0, side: THREE.DoubleSide }));
    ground.position.y = -0.02;
    three.groundGroup.add(ground);
    const grid = new THREE.GridHelper(Math.max(b.w, b.h) * 1.4, 40, 0x2b3a57, 0x1c2740);
    grid.position.set(b.cx, -0.05, b.cy);
    grid.material.transparent = true; grid.material.opacity = 0.5;
    three.groundGroup.add(grid);

    // 屋面三角网格（与 OBJ 同源 triangles）
    for (const f of result.faces) {
      const pos = [];
      for (const tri of f.triangles) for (const p of tri) pos.push(p[0], p[2], p[1]);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({ color: faceColor(f), roughness: 0.72, metalness: 0.06, side: THREE.DoubleSide, flatShading: true });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData = { kind: 'source', id: f.eid };
      three.roofGroup.add(mesh); pickables.push(mesh);
    }
    // 骨架 / 檐口线
    for (const g of result.gedges) {
      const u = result.nodes[g.u], v = result.nodes[g.v];
      const geo = new THREE.BufferGeometry().setFromPoints([M([u.x, u.y, u.h]), M([v.x, v.y, v.h])]);
      const col = g.eave ? 0x7c8aa5 : (TYPE_COLOR[g.type] || 0xffffff);
      const mat = new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: g.eave ? 0.85 : 1, toneMapped: false });
      const line = new THREE.Line(geo, mat);
      line.userData = { kind: g.eave ? 'eave' : 'skeleton', id: g.id };
      three.lineGroup.add(line);
      if (!g.eave) pickables.push(line);
    }
    // 事件节点球
    const nr = Math.max(0.18, diag * 0.0045);
    for (const n of result.nodes) {
      if (n.event_type === 'eave') continue;
      const geo = new THREE.SphereGeometry(nr, 14, 10);
      const mat = new THREE.MeshBasicMaterial({ color: (n.edge_ids || []).length >= 3 ? 0xfde68a : 0x67e8f9, toneMapped: false });
      const sph = new THREE.Mesh(geo, mat);
      sph.position.copy(M([n.x, n.y, n.h]));
      sph.userData = { kind: 'node', id: n.id };
      three.nodeGroup.add(sph); pickables.push(sph);
    }
    // 切面平面
    const planeGeo = new THREE.PlaneGeometry(Math.max(b.w, 1), Math.max(b.h, 1));
    planeGeo.rotateX(Math.PI / 2);
    const plane = new THREE.Mesh(planeGeo, new THREE.MeshBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.1, side: THREE.DoubleSide, depthWrite: false }));
    plane.position.set(b.cx, h, b.cy);
    plane.userData = { kind: 'slicePlane' };
    three.sliceGroup.add(plane);
    three.slicePlane = plane;
    // 相机取景（仅首次 / 切换文档 / 点“重置视角”时重置；编辑重算保留用户视角）
    if (frameCamera) {
      orbit.target.set(b.cx, hMax * 0.22, b.cy);
      orbit.radius = Math.max(b.w, b.h, hMax) * 1.75;
      orbit.theta = -0.72; orbit.phi = 1.06;
    }
    updateCamera();
    updateSlice3d();
    updateSelectionHighlights();
  }
  function updateSlice3d() {
    if (!result || !three.sliceGroup) return;
    // 清除旧 contour（保留 plane）
    for (let i = three.sliceGroup.children.length - 1; i >= 0; i--) {
      const ch = three.sliceGroup.children[i];
      if (ch.userData && ch.userData.kind === 'contour') {
        three.sliceGroup.remove(ch); ch.geometry.dispose(); ch.material.dispose();
      }
    }
    if (three.slicePlane) three.slicePlane.position.y = h;
    const show = $('chkSlicePlane').checked;
    if (three.slicePlane) three.slicePlane.visible = show;
    const rings = E.sliceWavefront(result, h);
    for (const ring of rings) {
      const pts = ring.map(p => new THREE.Vector3(p.x, h + 0.01, p.y));
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const line = new THREE.LineLoop(geo, new THREE.LineBasicMaterial({ color: 0xa5f3fc, transparent: true, opacity: 0.95, toneMapped: false }));
      line.userData = { kind: 'contour' };
      three.sliceGroup.add(line);
    }
  }
  function updateCamera() {
    const { theta, phi, radius, target } = orbit;
    camera3d.position.set(
      target.x + radius * Math.sin(phi) * Math.sin(theta),
      target.y + radius * Math.cos(phi),
      target.z + radius * Math.sin(phi) * Math.cos(theta)
    );
    camera3d.lookAt(target);
  }
  function bind3dOrbit() {
    let mode = null, lx = 0, ly = 0, moved = false;
    canvas3d.addEventListener('contextmenu', e => e.preventDefault());
    canvas3d.addEventListener('pointerdown', e => {
      canvas3d.setPointerCapture(e.pointerId);
      lx = e.clientX; ly = e.clientY; moved = false;
      mode = (e.button === 2 || e.shiftKey) ? 'pan' : 'rotate';
    });
    canvas3d.addEventListener('pointermove', e => {
      if (!mode) return;
      const dx = e.clientX - lx, dy = e.clientY - ly; lx = e.clientX; ly = e.clientY;
      if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
      if (mode === 'rotate') {
        orbit.theta -= dx * 0.006;
        orbit.phi = Math.min(1.52, Math.max(0.12, orbit.phi - dy * 0.006));
        updateCamera();
      } else {
        const panScale = orbit.radius * 0.0016;
        const right = new THREE.Vector3().setFromMatrixColumn(camera3d.matrix, 0);
        const up = new THREE.Vector3().setFromMatrixColumn(camera3d.matrix, 1);
        orbit.target.addScaledVector(right, -dx * panScale);
        orbit.target.addScaledVector(up, dy * panScale);
        updateCamera();
      }
    });
    canvas3d.addEventListener('pointerup', e => {
      if (mode && !moved && e.button === 0) pick3d(e);
      mode = null;
    });
    canvas3d.addEventListener('wheel', e => {
      e.preventDefault();
      orbit.radius = Math.min(2600, Math.max(4, orbit.radius * Math.exp(e.deltaY * 0.0011)));
      updateCamera();
    }, { passive: false });
    $('btnReset3d').addEventListener('click', () => { if (doc) build3d(true); });
    $('chkSlicePlane').addEventListener('change', updateSlice3d);
    $('chkEdges').addEventListener('change', () => { three.lineGroup.visible = $('chkEdges').checked; });
  }
  const raycaster = new THREE.Raycaster();
  function pick3d(e) {
    const rect = canvas3d.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.params.Line.threshold = orbit.radius * 0.006;
    raycaster.setFromCamera(ndc, camera3d);
    const hits = raycaster.intersectObjects(pickables, false);
    if (!hits.length) { select(null); return; }
    const ud = hits[0].object.userData;
    if (ud.kind === 'source') select({ kind: 'source', id: ud.id });
    else if (ud.kind === 'skeleton') select({ kind: 'skeleton', id: ud.id });
    else if (ud.kind === 'node') select({ kind: 'node', id: ud.id });
  }
  function loop3d() {
    requestAnimationFrame(loop3d);
    if (renderer3d && scene3d && camera3d) renderer3d.render(scene3d, camera3d);
  }
  function updateSelectionHighlights() {
    if (!three.hlGroup) return;
    disposeGroup(three.hlGroup);
    if (!selection || !result) return;
    const addLine = (a, b, color, w) => {
      const geo = new THREE.BufferGeometry().setFromPoints([M(a), M(b)]);
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color, linewidth: 3, toneMapped: false }));
      three.hlGroup.add(line);
    };
    if (selection.kind === 'skeleton') {
      const g = result.gedges.find(x => x.id === selection.id);
      if (g) { const u = result.nodes[g.u], v = result.nodes[g.v]; addLine([u.x, u.y, u.h], [v.x, v.y, v.h], 0xffffff); }
    } else if (selection.kind === 'node') {
      const n = result.nodes[selection.id];
      if (n) {
        const geo = new THREE.SphereGeometry(Math.max(0.3, docBounds(doc).diag ? Math.hypot(docBounds(doc).w, docBounds(doc).h) * 0.007 : 1), 16, 12);
        const sph = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true, toneMapped: false }));
        sph.position.copy(M([n.x, n.y, n.h])); three.hlGroup.add(sph);
      }
    } else if (selection.kind === 'source') {
      // 高亮该源边对应的檐口边 + 其所有骨架邻边
      const e = result.model.edgeMap.get(selection.id);
      if (e) {
        addLine([e.P.x, e.P.y, 0], [e.Q.x, e.Q.y, 0], 0xffffff);
        for (const g of result.gedges) if (!g.eave && g.pair.includes(e.eid)) {
          const u = result.nodes[g.u], v = result.nodes[g.v];
          addLine([u.x, u.y, u.h], [v.x, v.y, v.h], 0x7dd3fc);
        }
      }
    }
  }

  /* ================= 右侧面板 ================= */
  function renderStats() {
    const s = result.stats;
    const rows = [
      ['占地面积', fmt(s.footprint_area, 2)],
      ['坡面投影面积', fmt(s.projected_face_area, 2)],
      ['面积相对误差', (s.area_error * 100).toExponential(2) + ' %', s.area_error <= 1e-5 ? 'good' : 'bad'],
      ['最大高度 h_max', fmt(s.max_height, 3)],
      ['水密流形', s.is_watertight ? '是 ✓' : '否 ✗', s.is_watertight ? 'good' : 'bad'],
      ['节点 / 骨架边', `${s.node_count} / ${s.skeleton_edge_count}`],
      ['屋面面数', String(s.face_count)],
      ['计算耗时', computeMs.toFixed(1) + ' ms', computeMs < 2000 ? 'good' : 'bad'],
    ];
    $('statsGrid').innerHTML = rows.map(([k, v, cls]) =>
      `<div class="stat"><div class="k">${k}</div><div class="v ${cls || ''}" title="${v}">${v}</div></div>`).join('');
  }
  function renderTables() {
    const tb = $('edgeTable').querySelector('tbody');
    const edges = result.gedges.filter(g => !g.eave).sort((a, b) => a.id - b.id);
    $('edgeCount').textContent = `(${edges.length})`;
    tb.innerHTML = edges.map(g => {
      const um = result.nodes[g.u], vm = result.nodes[g.v];
      const sel = selection && selection.kind === 'skeleton' && selection.id === g.id ? 'sel' : '';
      return `<tr class="${sel}" data-kind="skeleton" data-id="${g.id}">
        <td>E${g.id}</td>
        <td><span class="t-dot" style="background:${TYPE_CSS[g.type]}"></span>${g.type}</td>
        <td>${g.pair[0]}·${g.pair[1]}</td>
        <td>${fmt((um.h + vm.h) / 2, 2)}</td></tr>`;
    }).join('');
    tb.querySelectorAll('tr').forEach(tr => tr.addEventListener('click', () => select({ kind: 'skeleton', id: +tr.dataset.id })));

    const nb = $('nodeTable').querySelector('tbody');
    const nodes = result.nodes.filter(n => n.event_type !== 'eave').sort((a, b) => a.h - b.h || a.id - b.id);
    $('nodeCount').textContent = `(${nodes.length})`;
    nb.innerHTML = nodes.map(n => {
      const sel = selection && selection.kind === 'node' && selection.id === n.id ? 'sel' : '';
      return `<tr class="${sel}" data-kind="node" data-id="${n.id}">
        <td>N${n.id}</td><td>${n.event_type}</td><td>${fmt(n.x, 1)}</td><td>${fmt(n.y, 1)}</td><td>${fmt(n.h, 2)}</td></tr>`;
    }).join('');
    nb.querySelectorAll('tr').forEach(tr => tr.addEventListener('click', () => {
      const n = result.nodes[+tr.dataset.id];
      select({ kind: 'node', id: n.id });
      focusWorld(n.x, n.y);
    }));
  }
  function renderSelection() {
    const body = $('selectionBody');
    if (!selection) { body.innerHTML = '<div class="muted">在二维或三维视图中点击底图边、骨架边或事件节点。</div>'; return; }
    if (selection.kind === 'skeleton') {
      const g = result.gedges.find(x => x.id === selection.id);
      if (!g) { selection = null; return renderSelection(); }
      const u = result.nodes[g.u], v = result.nodes[g.v];
      body.innerHTML = `
        <div class="sel-row"><span class="k">骨架边</span><span class="v">E${g.id}</span></div>
        <div class="sel-row"><span class="k">分类</span><span class="v"><span class="type-badge type-${g.type}">${TYPE_LABEL[g.type]}</span></span></div>
        <div class="sel-row"><span class="k">端点</span><span class="v">N${g.u} → N${g.v}</span></div>
        <div class="sel-row"><span class="k">坐标/高</span><span class="v">(${fmt(u.x, 2)},${fmt(u.y, 2)},${fmt(u.h, 2)})<br>(${fmt(v.x, 2)},${fmt(v.y, 2)},${fmt(v.h, 2)})</span></div>
        <div class="sel-row"><span class="k">相邻源边</span><span class="v">
          <button class="mini" data-src="${g.pair[0]}">eid ${g.pair[0]}</button>
          <button class="mini" data-src="${g.pair[1]}">eid ${g.pair[1]}</button></span></div>`;
      body.querySelectorAll('[data-src]').forEach(b => b.addEventListener('click', () => select({ kind: 'source', id: +b.dataset.src })));
    } else if (selection.kind === 'node') {
      const n = result.nodes[selection.id];
      const deg = result.gedges.filter(g => !g.eave && (g.u === n.id || g.v === n.id)).length;
      body.innerHTML = `
        <div class="sel-row"><span class="k">事件节点</span><span class="v">N${n.id}</span></div>
        <div class="sel-row"><span class="k">事件类型</span><span class="v">${n.event_type}</span></div>
        <div class="sel-row"><span class="k">位置</span><span class="v">(${fmt(n.x, 4)}, ${fmt(n.y, 4)})</span></div>
        <div class="sel-row"><span class="k">高度 h</span><span class="v">${fmt(n.h, 5)}</span></div>
        <div class="sel-row"><span class="k">骨架度数</span><span class="v">${deg}${deg >= 4 ? '（多路聚类）' : ''}</span></div>
        <div class="sel-row"><span class="k">涉及源边</span><span class="v">${(n.edge_ids || []).map(e => `<button class="mini" data-src="${e}">${e}</button>`).join(' ')}</span></div>`;
      body.querySelectorAll('[data-src]').forEach(b => b.addEventListener('click', () => select({ kind: 'source', id: +b.dataset.src })));
    } else if (selection.kind === 'source') {
      const e = result.model.edgeMap.get(selection.id);
      const f = result.faces.find(x => x.eid === selection.id);
      if (!e) { selection = null; return renderSelection(); }
      const ringLabel = e.ring === 0 ? '外环 outer' : `庭院孔洞 ring ${e.ring}`;
      body.innerHTML = `
        <div class="sel-row"><span class="k">源边</span><span class="v">eid ${e.eid} · ${ringLabel} · 边 ${e.index}</span></div>
        <div class="sel-row"><span class="k">端点</span><span class="v">(${fmt(e.P.x, 2)},${fmt(e.P.y, 2)}) → (${fmt(e.Q.x, 2)},${fmt(e.Q.y, 2)})</span></div>
        <div class="sel-row"><span class="k">长度</span><span class="v">${fmt(e.L, 3)}</span></div>
        <div class="sel-row"><span class="k">屋面面</span><span class="v">${f ? (f.gable ? '垂直山墙' : `坡面 z=${f.slope}·n·(x-P)`) : '—'}</span></div>
        <div class="edit-row">
          <label>坡度 slope
            <input type="range" id="editSlopeRange" min="0.1" max="10" step="0.01" value="${e.slope == null ? 1 : e.slope}" ${e.gable ? 'disabled' : ''}>
          </label>
          <input type="number" id="editSlopeNum" min="0.1" max="10" step="0.01" value="${e.slope == null ? '' : e.slope}" ${e.gable ? 'disabled' : ''}>
        </div>
        <div class="edit-row">
          <label class="chk"><input type="checkbox" id="editGable" ${e.gable ? 'checked' : ''}> 垂直山墙 gable（内缩速度 0）</label>
          <button class="btn primary" id="editApply">应用修改</button>
        </div>
        <div class="muted" style="margin-top:6px">修改将通过合法性校验（相邻双山墙/自交/坡度范围会被拦截并保留原结果），并进入撤销栈。</div>`;
      const apply = () => {
        const gable = $('editGable').checked;
        const slope = parseFloat($('editSlopeNum').value);
        const nd = clone(doc);
        const ringData = e.ring === 0 ? nd.outer : nd.holes[e.ring - 1];
        ringData.edges[e.index] = { slope: Number.isFinite(slope) ? slope : (e.slope || 1), gable };
        const errs = E.validateDoc(nd);
        if (errs.length) { showErrors(errs); renderSelection(); return; }
        hideBanner();
        commitEdit(nd);
        showOk(`已修改 ${ringLabel} 边 ${e.index}（${gable ? '山墙' : 'slope=' + slope}）`);
        setTimeout(hideBanner, 2600);
      };
      $('editApply').addEventListener('click', apply);
      $('editGable').addEventListener('change', () => {
        const g = $('editGable').checked;
        $('editSlopeRange').disabled = g; $('editSlopeNum').disabled = g;
      });
      $('editSlopeRange').addEventListener('input', ev => { $('editSlopeNum').value = ev.target.value; });
      $('editSlopeNum').addEventListener('input', ev => { $('editSlopeRange').value = ev.target.value; });
      $('editSlopeNum').addEventListener('keydown', ev => { if (ev.key === 'Enter') apply(); });
    }
  }

  /* ================= 高度播放 ================= */
  function togglePlay() {
    playing = !playing;
    $('btnPlay').textContent = playing ? '⏸ 暂停' : '▶ 播放';
    if (playing) { playT = performance.now(); playRAF = requestAnimationFrame(playTick); }
    else cancelAnimationFrame(playRAF);
  }
  function playTick(now) {
    if (!playing) return;
    const dt = Math.min(60, now - playT); playT = now;
    h += dt * hMax / 7000; // 约 7 秒扫完
    if (h >= hMax) h = 0;
    setH(h);
    playRAF = requestAnimationFrame(playTick);
  }

  /* ================= 导入 / 导出 / 样例 ================= */
  function loadJSONFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      let parsed;
      try { parsed = JSON.parse(reader.result); } catch (e) { showErrors([{ code: 'json', message: 'JSON 解析失败: ' + e.message }]); return; }
      const errs = E.validateDoc(parsed);
      if (errs.length) { showErrors(errs); return; }
      loadDoc(parsed);
      showOk(`已载入「${parsed.name || file.name}」：${parsed.outer.vertices.length} 外环顶点，${(parsed.holes || []).length} 个庭院孔`);
      setTimeout(hideBanner, 3200);
    };
    reader.readAsText(file);
  }
  function bindTopbar() {
    const sel = $('sampleSelect');
    const labels = { l_shape_asymmetric: 'L 形不对称（山墙 + 变坡）', courtyard_mansion: '四合院庄园（1 庭院孔 + 加权）', symmetric_cross: '对称十字（12 凹角 · 并发塌缩）' };
    Object.keys(SAMPLES).forEach(k => {
      const o = document.createElement('option'); o.value = k; o.textContent = labels[k] || k; sel.appendChild(o);
    });
    sel.addEventListener('change', () => { if (SAMPLES[sel.value]) { loadDoc(SAMPLES[sel.value]); showOk('已切换样例：' + (labels[sel.value] || sel.value)); setTimeout(hideBanner, 2200); } });
    $('btnImport').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', e => { if (e.target.files[0]) loadJSONFile(e.target.files[0]); e.target.value = ''; });
    $('btnUndo').addEventListener('click', undo);
    $('btnRedo').addEventListener('click', redo);
    $('btnOBJ').addEventListener('click', () => { if (result) download((doc.name || 'roof') + '.obj', E.exportOBJ(result), 'text/plain'); });
    $('btnJSON').addEventListener('click', () => { if (result) download((doc.name || 'roof') + '.skeleton.json', E.exportSkeletonJSON(result), 'application/json'); });
    $('hSlider').addEventListener('input', e => { if (playing) togglePlay(); setH(parseFloat(e.target.value)); });
    $('hNumber').addEventListener('change', e => { if (playing) togglePlay(); setH(parseFloat(e.target.value) || 0); });
    $('btnPlay').addEventListener('click', togglePlay);
    // 拖放 JSON
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f && /\.json$/i.test(f.name)) loadJSONFile(f); });
    // 快捷键
    window.addEventListener('keydown', e => {
      const tag = (e.target.tagName || '').toLowerCase();
      const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
      else if (!typing && e.key === ' ') { e.preventDefault(); togglePlay(); }
    });
  }

  /* ---------------- 图例 ---------------- */
  function buildLegends() {
    $('legend2d').innerHTML = [
      ['line', TYPE_CSS.wave, '波前环 @h'],
      ['line', TYPE_CSS.ridge, 'ridge 水平脊'],
      ['line', TYPE_CSS.valley, 'valley 谷线'],
      ['line', TYPE_CSS.hip, 'hip 凸脊'],
      ['line', TYPE_CSS.gable, 'gable_rake 山墙檐'],
      ['dot', '#f8fafc', '可拖拽顶点'],
    ].map(([kind, color, label]) => kind === 'line'
      ? `<div class="legend-row"><span class="legend-swatch" style="background:${color}"></span>${label}</div>`
      : `<div class="legend-row"><span class="legend-dot" style="background:${color}"></span>${label}</div>`).join('');
    $('legend3d').innerHTML = ['ridge', 'valley', 'hip', 'gable_rake'].map(t =>
      `<div class="legend-row"><span class="legend-swatch" style="background:${TYPE_CSS[t]}"></span>${TYPE_LABEL[t]}</div>`).join('') +
      `<div class="legend-row"><span class="legend-swatch" style="background:#64748b"></span>檐口边</div>`;
  }

  /* ---------------- 尺寸自适应 ---------------- */
  function resizeAll() { resize2d(); resize3d(); if (doc) { fit2d(); render2d(); } }
  window.addEventListener('resize', resizeAll);
  new ResizeObserver(() => { resize2d(); resize3d(); render2d(); }).observe(canvas2d.parentElement);
  new ResizeObserver(() => resize3d()).observe(canvas3d.parentElement);

  /* ---------------- 启动 ---------------- */
  // 调试 / 自动化测试钩子（不影响正常使用）
  window.__roofApp = {
    get doc() { return doc; },
    get result() { return result; },
    get h() { return h; },
    setH(v) { setH(v); },
    select, undo, redo,
    loadDoc(d) { loadDoc(d); },
    moveVertex(ring, vi, x, y) { const nd = clone(doc); ringVertices(nd, ring)[vi] = [x, y]; return commitEdit(nd); },
    vertexScreen(ring, vi) {
      const v = ringVertices(doc, ring)[vi];
      const s = w2s(v[0], v[1]);
      const r = canvas2d.getBoundingClientRect();
      return { x: r.left + s.x, y: r.top + s.y };
    },
    editEdge(ring, ei, patch) { const nd = clone(doc); const rd = ring === 0 ? nd.outer : nd.holes[ring - 1]; rd.edges[ei] = Object.assign({}, rd.edges[ei], patch); return commitEdit(nd); },
    validate(d) { return E.validateDoc(d); },
    exportOBJ() { return E.exportOBJ(result); },
    exportJSON() { return E.exportSkeletonJSON(result); },
  };
  function init() {
    buildLegends();
    bindTopbar();
    bind2d();
    init3d();
    resize2d();
    updateUndoRedo();
    const firstKey = Object.keys(SAMPLES)[0];
    $('sampleSelect').value = firstKey;
    loadDoc(SAMPLES[firstKey]);
    setH(hMax * 0.45);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
