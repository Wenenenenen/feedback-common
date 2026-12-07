/* =====================================================================
   划痕补片台 — 纯计算 + 界面
   规则实现在 solve() 中，与页面「规则」一节逐条对应。
   ===================================================================== */
const MAX_PIXELS = 1000000;
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const pxOf = (W, x, y) => y * W + x;

/* ---------------- 校验与归一化 ---------------- */
function normalizeDoc(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { doc: null, errors: ['JSON 顶层必须是对象'] };
  const W = raw.width, H = raw.height;
  const wOk = isInt(W) && W > 0 && W <= 20000;
  const hOk = isInt(H) && H > 0 && H <= 20000;
  if (!wOk) errors.push('width 必须是 1..20000 的整数');
  if (!hOk) errors.push('height 必须是 1..20000 的整数');
  const framesOk = Array.isArray(raw.frames) && raw.frames.length > 0;
  if (!framesOk) errors.push('frames 必须是非空数组');
  const framesIn = framesOk ? raw.frames : [];
  let pixelTotal = 0;
  if (wOk && hOk) {
    pixelTotal = W * H * framesIn.length;
    if (pixelTotal > MAX_PIXELS) {
      errors.push(`累计像素 ${W}×${H}×${framesIn.length} = ${pixelTotal.toLocaleString()}，超过 1,000,000 上限`);
    }
  }
  const frames = [];
  framesIn.forEach((f, i) => {
    const p = `frames[${i}]`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) { errors.push(`${p} 不是对象`); return; }
    const shotOk = typeof f.shot === 'string' && f.shot.length > 0;
    if (!shotOk) errors.push(`${p}.shot 必须是非空字符串`);
    const off = f.offset;
    const offOk = Array.isArray(off) && off.length === 2 && isInt(off[0]) && isInt(off[1]);
    if (!offOk) errors.push(`${p}.offset 必须是两个整数`);
    const gray = f.gray;
    let grayArr = null;
    if (!Array.isArray(gray) || (wOk && hOk && gray.length !== W * H)) {
      errors.push(`${p}.gray 长度必须是 ${wOk && hOk ? W * H : 'width×height'}，现在是 ${Array.isArray(gray) ? gray.length : '非数组'}`);
    } else {
      for (let k = 0; k < gray.length; k++) {
        const v = gray[k];
        if (!isInt(v) || v < 0 || v > 255) { errors.push(`${p}.gray[${k}] 必须是 0..255 的整数`); break; }
      }
      grayArr = Uint8Array.from(gray);
    }
    const bad = f.bad === undefined ? [] : f.bad;
    if (!Array.isArray(bad)) errors.push(`${p}.bad 必须是数组`);
    const badArr = [];
    if (Array.isArray(bad) && wOk && hOk) {
      const seen = new Set();
      bad.forEach((q, qi) => {
        if (!Array.isArray(q) || q.length !== 2 || !isInt(q[0]) || !isInt(q[1])) { errors.push(`${p}.bad[${qi}] 必须是 [x,y] 整数`); return; }
        const [x, y] = q;
        if (x < 0 || y < 0 || x >= W || y >= H) { errors.push(`${p}.bad[${qi}] 越界 (${x},${y})`); return; }
        const idx = pxOf(W, x, y);
        if (!seen.has(idx)) { seen.add(idx); badArr.push([x, y]); }
      });
    } else if (Array.isArray(bad) && bad.length) errors.push(`${p}.bad 无法校验：width/height 无效`);
    frames.push({
      shot: shotOk ? f.shot : String(f.shot),
      offset: offOk ? [off[0], off[1]] : [0, 0],
      gray: grayArr || new Uint8Array(0),
      bad: badArr,
    });
  });
  let ringLimit = raw.ringLimit === undefined ? 4 : raw.ringLimit;
  if (!(isInt(ringLimit) && ringLimit >= 0 && ringLimit <= 255)) { errors.push('ringLimit 必须是 0..255 的整数'); ringLimit = 4; }
  let blockTolerance = raw.blockTolerance === undefined ? 2 : raw.blockTolerance;
  if (!(isInt(blockTolerance) && blockTolerance >= 0 && blockTolerance <= 255)) { errors.push('blockTolerance 必须是 0..255 的整数'); blockTolerance = 2; }
  if (errors.length) return { doc: null, errors };
  const doc = {
    width: W, height: H, frames, ringLimit, blockTolerance,
    pixelTotal, notes: typeof raw['说明'] === 'string' ? raw['说明'] : '',
  };
  doc.badMasks = frames.map((f) => {
    const m = new Uint8Array(W * H);
    for (const [x, y] of f.bad) m[pxOf(W, x, y)] = 1;
    return m;
  });
  return { doc, errors };
}

/* ---------------- 镜头与块 ---------------- */
function shotRun(frames, i) {
  const s = frames[i].shot;
  let a = i, b = i;
  while (a > 0 && frames[a - 1].shot === s) a--;
  while (b + 1 < frames.length && frames[b + 1].shot === s) b++;
  return [a, b];
}

function findBlocks(doc, tgt) {
  const { width: W, height: H } = doc;
  const mask = doc.badMasks[tgt];
  const seen = new Uint8Array(W * H);
  const blocks = [];
  for (const [bx, by] of doc.frames[tgt].bad) {
    const s0 = pxOf(W, bx, by);
    if (seen[s0]) continue;
    const stack = [s0];
    seen[s0] = 1;
    const pts = [];
    while (stack.length) {
      const k = stack.pop();
      const x = k % W, y = (k - x) / W;
      pts.push([x, y]);
      for (const [dx, dy] of DIRS) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const nk = pxOf(W, nx, ny);
        if (mask[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
      }
    }
    pts.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    blocks.push({ pts });
  }
  blocks.sort((a, b) => a.pts[0][1] - b.pts[0][1] || a.pts[0][0] - b.pts[0][0] || a.pts.length - b.pts.length);
  return blocks;
}

function ringOf(doc, tgt, pts) {
  const { width: W, height: H } = doc;
  const mask = doc.badMasks[tgt];
  const seen = new Set();
  const ring = [];
  for (const [x, y] of pts) {
    for (const [dx, dy] of DIRS) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const k = pxOf(W, nx, ny);
      if (mask[k] || seen.has(k)) continue;
      seen.add(k);
      ring.push([nx, ny]);
    }
  }
  ring.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  return ring;
}

/**
 * 候选：同镜头、帧距 1–4。
 * 合格：块与外圈每点经 offset 对齐后都落在候选的原始好点上，且外圈 Σ|Δ| ≤ ringLimit × 外圈点数。
 * 互证：两个合格候选在整块每点差 ≤ blockTolerance。
 * 选取：仅限有支持的候选；支持数降序、外圈和升序、帧距升序、帧号升序。整块同一帧。
 */
function solve(doc, targetIndex, ringLimit, blockTolerance) {
  const { width: W, height: H, frames } = doc;
  const tgt = targetIndex;
  const tf = frames[tgt];
  const toff = tf.offset;
  const tg = tf.gray;
  const contig = shotRun(frames, tgt);
  const candIdx = [];
  for (let j = contig[0]; j <= contig[1]; j++) if (j !== tgt && Math.abs(j - tgt) <= 4) candIdx.push(j);

  const out = Uint8Array.from(tg);
  const results = [];

  for (const { pts } of findBlocks(doc, tgt)) {
    const ring = ringOf(doc, tgt, pts);
    const ringVals = ring.map(([x, y]) => tg[pxOf(W, x, y)]);
    const bbox = { x0: Infinity, y0: Infinity, x1: -1, y1: -1 };
    for (const [x, y] of pts) {
      if (x < bbox.x0) bbox.x0 = x;
      if (x > bbox.x1) bbox.x1 = x;
      if (y < bbox.y0) bbox.y0 = y;
      if (y > bbox.y1) bbox.y1 = y;
    }
    const candidates = candIdx.map((j) => {
      const cf = frames[j];
      const coff = cf.offset;
      const cmask = doc.badMasks[j];
      const cg = cf.gray;
      const dxOff = toff[0] - coff[0], dyOff = toff[1] - coff[1];
      const blockValues = new Array(pts.length);
      let ok = true, oob = 0, hitBad = 0, ringSum = 0, ringOk = true;
      for (let k = 0; k < pts.length; k++) {
        const cx = pts[k][0] + dxOff, cy = pts[k][1] + dyOff;
        if (cx < 0 || cy < 0 || cx >= W || cy >= H) { ok = false; oob++; blockValues[k] = -1; continue; }
        if (cmask[pxOf(W, cx, cy)]) { ok = false; hitBad++; blockValues[k] = -1; continue; }
        blockValues[k] = cg[pxOf(W, cx, cy)];
      }
      const ringValues = new Array(ring.length);
      for (let k = 0; k < ring.length; k++) {
        const cx = ring[k][0] + dxOff, cy = ring[k][1] + dyOff;
        if (cx < 0 || cy < 0 || cx >= W || cy >= H) { ok = false; oob++; ringOk = false; ringValues[k] = -1; continue; }
        if (cmask[pxOf(W, cx, cy)]) { ok = false; hitBad++; ringOk = false; ringValues[k] = -1; continue; }
        ringValues[k] = cg[pxOf(W, cx, cy)];
        ringSum += Math.abs(ringVals[k] - ringValues[k]);
      }
      const ringPass = ringOk && ringSum <= ringLimit * ring.length;
      return {
        index: j, distance: Math.abs(j - tgt),
        blockValues, ringValues, coverageOk: ok, oob, hitBad,
        ringSum, ringCount: ring.length, ringMean: ring.length ? ringSum / ring.length : 0,
        ringPass, eligible: ok && ringPass,
        reason: !ok ? (oob ? '块或外圈落在候选图幅之外' : '块或外圈压在候选自己的坏点上') : (ringPass ? null : '外圈均差超上限'),
        supporters: [], supportCount: 0, rank: -1, selected: false,
      };
    });
    const elig = candidates.filter((c) => c.eligible);
    for (let a = 0; a < elig.length; a++) {
      for (let b = a + 1; b < elig.length; b++) {
        let maxd = 0;
        for (let k = 0; k < pts.length; k++) {
          const d = Math.abs(elig[a].blockValues[k] - elig[b].blockValues[k]);
          if (d > maxd) maxd = d;
          if (maxd > blockTolerance) break;
        }
        if (maxd <= blockTolerance) {
          elig[a].supporters.push(elig[b].index);
          elig[b].supporters.push(elig[a].index);
        }
      }
    }
    for (const c of elig) { c.supporters.sort((x, y) => x - y); c.supportCount = c.supporters.length; }
    const ranked = elig.filter((c) => c.supportCount > 0).sort((a, b) =>
      b.supportCount - a.supportCount || a.ringSum - b.ringSum || a.distance - b.distance || a.index - b.index);
    ranked.forEach((c, r) => { c.rank = r; });
    const selected = ranked.length ? ranked[0] : null;
    if (selected) {
      selected.selected = true;
      pts.forEach(([x, y], k) => { out[pxOf(W, x, y)] = selected.blockValues[k]; });
    }
    results.push({
      pts, ring, ringVals, bbox, candidates, ranked,
      selected: selected ? selected.index : null,
      source: selected,
    });
  }
  const badPixels = results.reduce((s, b) => s + b.pts.length, 0);
  const patchedPixels = results.reduce((s, b) => s + (b.selected !== null ? b.pts.length : 0), 0);
  return {
    targetIndex: tgt, shotRun: contig, candidateIdx: candIdx, results, corrected: out,
    stats: {
      badPixels, patchedPixels, unresolvedPixels: badPixels - patchedPixels,
      blocks: results.length,
      patchedBlocks: results.filter((b) => b.selected !== null).length,
      unresolvedBlocks: results.filter((b) => b.selected === null).length,
      candidates: candIdx.length, ringLimit, blockTolerance,
    },
  };
}

/* =====================================================================
   界面
   ===================================================================== */
const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const cssVal = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const SOURCE_SLOTS = 8;

function slotColor(slot) {
  const i = (slot % SOURCE_SLOTS) + 1;
  return cssVal('--s' + i);
}
function benchSlotColor(slot) {
  const i = (slot % SOURCE_SLOTS) + 1;
  return cssVal('--b-s' + i);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let rafPending = false;
const state = {
  doc: null, sourceName: '', target: 0, ringLimit: 4, blockTolerance: 2,
  result: null, focus: 0, mode: 'corrected', zoomFactor: 1, fitScale: 1, scale: 1,
  showBlocks: true, showRing: true, previewCand: null,
  frameSlot: new Map(), blockSlot: new Map(), blockMap: null, ringMap: null,
  hover: null, ts: 0, freshSolve: false,
};

/* ---------------- 提示 ---------------- */
function showAlert(lines) {
  const el = $('loadAlert');
  const shown = lines.slice(0, 6).map((l) => `<li>${escapeHtml(l)}</li>`).join('');
  const more = lines.length > 6 ? `<li>还有 ${lines.length - 6} 处问题</li>` : '';
  el.innerHTML = `<strong>这个文件没有载入。</strong><ul>${shown}${more}</ul>`;
  el.hidden = false;
}
const hideAlert = () => { $('loadAlert').hidden = true; };

/* ---------------- 顶部信息 ---------------- */
function countShots() {
  let c = 0, prev = null;
  for (const f of state.doc.frames) if (f.shot !== prev) { c++; prev = f.shot; }
  return c;
}
function renderFacts() {
  const ul = $('facts');
  ul.innerHTML = '';
  if (!state.doc) return;
  const d = state.doc;
  const items = [
    { t: `尺寸 ${d.width}×${d.height}` },
    { t: `${d.frames.length} 帧 · ${countShots()} 镜头` },
    { t: `累计像素 ${d.pixelTotal.toLocaleString()} / 1,000,000`, hot: d.pixelTotal <= MAX_PIXELS },
    { t: `本帧 F${state.target} · 镜头 ${d.frames[state.target].shot}` },
  ];
  for (const it of items) {
    const li = document.createElement('li');
    li.textContent = it.t;
    if (it.hot) li.className = 'hot';
    ul.appendChild(li);
  }
}

/* ---------------- 载入 ---------------- */
function loadDoc(raw, name, opts = {}) {
  const { doc, errors } = normalizeDoc(raw);
  if (!doc) { showAlert(errors); return false; }
  hideAlert();
  state.doc = doc;
  state.sourceName = name;
  state.ts++;
  state.ringLimit = doc.ringLimit;
  state.blockTolerance = doc.blockTolerance;
  syncToleranceUI();
  const withBad = doc.frames.findIndex((f) => f.bad.length > 0);
  const ti = opts.target !== undefined && opts.target >= 0 && opts.target < doc.frames.length
    ? opts.target : (withBad >= 0 ? withBad : 0);
  state.target = ti;
  state.focus = 0;
  state.previewCand = null;
  state.zoomFactor = 1;
  state.hover = null;
  state.result = null;
  thumbCache.clear();
  $('srcName').textContent = name;
  $('srcName').title = name;
  $('vpEmpty').hidden = true;
  $('chkBlocks').checked = state.showBlocks;
  $('chkRing').checked = state.showRing;
  renderRail();
  renderFacts();
  state.freshSolve = true;
  scheduleSolve(0);
  return true;
}
function syncToleranceUI() {
  const ring = $('ringRange'), block = $('blockRange');
  ring.max = Math.max(60, state.ringLimit);
  block.max = Math.max(60, state.blockTolerance);
  ring.value = state.ringLimit;
  $('ringNum').value = state.ringLimit;
  $('ringOut').textContent = state.ringLimit;
  block.value = state.blockTolerance;
  $('blockNum').value = state.blockTolerance;
  $('blockOut').textContent = state.blockTolerance;
}

/* ---------------- 求解调度 ---------------- */
let solveTimer = 0, solveSeq = 0;
function scheduleSolve(delay) {
  clearTimeout(solveTimer);
  if (!state.doc) return;
  setRunLine('<b>计算中…</b>');
  const seq = ++solveSeq;
  solveTimer = setTimeout(() => runSolve(seq), delay || 0);
}
function runSolve(seq) {
  if (!state.doc || seq !== solveSeq) return;
  const t0 = performance.now();
  const res = solve(state.doc, state.target, state.ringLimit, state.blockTolerance);
  res.ms = performance.now() - t0;
  res.solveId = (state.solveId = (state.solveId || 0) + 1);
  state.result = res;
  assignSlots(res);
  buildHitMaps();
  if (state.freshSolve) {
    state.freshSolve = false;
    let pick = res.results.findIndex((b) => b.pts.length >= 2 && b.selected !== null);
    if (pick < 0) pick = res.results.findIndex((b) => b.pts.length >= 2);
    if (pick < 0) pick = 0;
    state.focus = Math.max(0, pick);
  }
  if (state.focus >= res.results.length) state.focus = Math.max(0, res.results.length - 1);
  if (state.previewCand !== null) {
    const b = res.results[state.focus];
    if (!b || !b.candidates.some((c) => c.index === state.previewCand)) state.previewCand = null;
  }
  const s = res.stats;
  setRunLine(`<b>${s.blocks}</b> 块 · <b>${s.patchedPixels}</b> 点已补 · <b>${s.unresolvedPixels}</b> 点保留原码 · ${res.ms < 1 ? '<1' : res.ms.toFixed(1)} ms`);
  renderRail(); renderFacts(); renderLegend(); renderBlockChips(); renderBlockPanel(); renderCandidates();
  renderExport();
  draw();
}
function assignSlots(res) {
  state.frameSlot = new Map();
  state.blockSlot = new Map();
  let slot = 0;
  res.results.forEach((b, bi) => {
    if (b.selected !== null) {
      if (!state.frameSlot.has(b.selected)) state.frameSlot.set(b.selected, slot++);
      state.blockSlot.set(bi, state.frameSlot.get(b.selected));
    }
  });
}
function buildHitMaps() {
  const { width: W, height: H } = state.doc;
  const blockMap = new Int32Array(W * H).fill(-1);
  const ringMap = new Int32Array(W * H).fill(-1);
  state.result.results.forEach((b, bi) => {
    for (const [x, y] of b.pts) blockMap[y * W + x] = bi;
    if (state.showRing) for (const [x, y] of b.ring) {
      const k = y * W + x;
      if (blockMap[k] === -1 && ringMap[k] === -1) ringMap[k] = bi;
    }
  });
  state.blockMap = blockMap;
  state.ringMap = ringMap;
}
const setRunLine = (html) => { $('runLine').innerHTML = html; };

/* ---------------- 容差 ---------------- */
function bindTolerance() {
  const apply = (which, value) => {
    value = clamp(Math.round(Number(value) || 0), 0, 255);
    if (which === 'ring') state.ringLimit = value; else state.blockTolerance = value;
    syncToleranceUI();
    scheduleSolve(80);
  };
  for (const which of ['ring', 'block']) {
    const range = $(which + 'Range'), num = $(which + 'Num');
    range.addEventListener('input', () => { num.value = range.value; apply(which, range.value); });
    num.addEventListener('change', () => apply(which, num.value));
    num.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); apply(which, num.value); }
    });
  }
}

/* ---------------- 帧条 ---------------- */
const thumbCache = new Map();
function frameThumb(k) {
  const key = `${state.ts}:${k}`;
  const hit = thumbCache.get(key);
  if (hit) return hit;
  const d = state.doc, f = d.frames[k];
  const tw = 96, th = Math.max(1, Math.round(tw * d.height / d.width));
  const c = document.createElement('canvas');
  c.width = tw; c.height = th;
  const g = c.getContext('2d');
  const img = g.createImageData(d.width, d.height);
  for (let p = 0, q = 0; p < d.width * d.height; p++, q += 4) {
    const v = f.gray[p];
    img.data[q] = v; img.data[q + 1] = v; img.data[q + 2] = v; img.data[q + 3] = 255;
  }
  const off = document.createElement('canvas');
  off.width = d.width; off.height = d.height;
  off.getContext('2d').putImageData(img, 0, 0);
  g.imageSmoothingEnabled = false;
  g.drawImage(off, 0, 0, tw, th);
  if (f.bad.length) {
    const cw = tw / d.width, ch = th / d.height;
    g.fillStyle = '#e4553c';
    const dotW = Math.max(1.2, cw * 0.55), dotH = Math.max(1.2, ch * 0.55);
    for (const [x, y] of f.bad) g.fillRect(x * cw + cw / 2 - dotW / 2, y * ch + ch / 2 - dotH / 2, dotW, dotH);
  }
  if (thumbCache.size > 800) thumbCache.clear();
  thumbCache.set(key, c);
  return c;
}

function renderRail() {
  const rail = $('rail');
  rail.innerHTML = '';
  if (!state.doc) return;
  const frames = state.doc.frames;
  const cand = new Set(state.result ? state.result.candidateIdx : []);
  let i = 0;
  while (i < frames.length) {
    const shot = frames[i].shot;
    let j = i;
    while (j + 1 < frames.length && frames[j + 1].shot === shot) j++;
    const group = document.createElement('div');
    group.className = 'shotgroup';
    const label = document.createElement('div');
    label.className = 'shotlabel';
    label.textContent = `镜头 ${shot} · ${i === j ? 'F' + i : 'F' + i + '–' + j}`;
    group.appendChild(label);
    const list = document.createElement('div');
    list.className = 'frames';
    for (let k = i; k <= j; k++) list.appendChild(frameButton(k, cand));
    group.appendChild(list);
    rail.appendChild(group);
    i = j + 1;
  }
  const note = $('railNote');
  if (!state.result) { note.textContent = ''; return; }
  const c = state.result.candidateIdx;
  note.textContent = c.length
    ? `本帧候选：同镜头、帧距 ≤ 4 — F${c.join(' · F')}`
    : '本帧同镜头前后四帧内没有候选。';
}

function frameButton(k, cand) {
  const d = state.doc, f = d.frames[k];
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'frame';
  btn.dataset.idx = k;
  const thumb = frameThumb(k);
  const im = document.createElement('img');
  im.className = 'thumb';
  im.alt = '';
  im.src = thumb.toDataURL();
  im.style.setProperty('--ar', d.width + '/' + d.height);
  btn.appendChild(im);

  const meta = document.createElement('div');
  meta.className = 'fmeta';
  const num = document.createElement('div');
  num.className = 'fnum';
  num.innerHTML = `F${k}<i>${escapeHtml(f.shot)}</i>`;
  meta.appendChild(num);
  const sub = document.createElement('div');
  sub.className = 'fsub';
  sub.textContent = `Δ${f.offset[0]},${f.offset[1]} · 坏点 ${f.bad.length}`;
  meta.appendChild(sub);

  const tags = document.createElement('div');
  tags.className = 'ftags';
  if (k === state.target) {
    const t = document.createElement('span');
    t.className = 'ftag t-target';
    t.textContent = '本帧';
    tags.appendChild(t);
  }
  if (state.result && state.frameSlot.has(k)) {
    const slot = state.frameSlot.get(k);
    const col = slotColor(slot);
    const t = document.createElement('span');
    t.className = 'ftag t-src';
    t.style.setProperty('--src', col);
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = col;
    t.appendChild(dot);
    t.appendChild(document.createTextNode('来源'));
    tags.appendChild(t);
    btn.style.setProperty('--src', col);
  }
  if (cand.has(k)) {
    const t = document.createElement('span');
    t.className = 'ftag t-cand';
    t.textContent = '候选';
    tags.appendChild(t);
  }
  if (tags.childNodes.length) meta.appendChild(tags);
  btn.appendChild(meta);

  btn.classList.toggle('is-target', k === state.target);
  btn.classList.toggle('is-cand', cand.has(k));
  btn.classList.toggle('is-source', !!(state.result && state.frameSlot.has(k)));
  btn.classList.toggle('dim', k !== state.target && !cand.has(k) && !(state.result && state.frameSlot.has(k)));
  btn.setAttribute('aria-pressed', k === state.target ? 'true' : 'false');
  btn.addEventListener('click', () => setTarget(k));
  return btn;
}

function setTarget(k) {
  if (!state.doc || k === state.target) return;
  state.target = k;
  state.focus = 0;
  state.previewCand = null;
  state.zoomFactor = 1;
  state.hover = null;
  state.freshSolve = true;
  renderFacts();
  scheduleSolve(0);
  renderRail();
}
