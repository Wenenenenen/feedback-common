// Quorum scratch patcher — pure solver (no DOM). Single source of truth for the rules.
export const MAX_PIXELS = 1000000;

const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const px = (W, x, y) => y * W + x;

export function normalizeDoc(raw) {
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
  const n = framesIn.length;
  let pixelTotal = 0;
  if (wOk && hOk) {
    pixelTotal = W * H * n;
    if (pixelTotal > MAX_PIXELS) errors.push(`累计像素 ${W}×${H}×${n} = ${pixelTotal.toLocaleString()}，超过上限 1,000,000`);
  } else pixelTotal = 0;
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
      errors.push(`${p}.gray 长度必须是 ${wOk && hOk ? W * H : 'width×height'}`);
    } else {
      for (let k = 0; k < gray.length; k++) {
        const v = gray[k];
        if (!isInt(v) || v < 0 || v > 255) { errors.push(`${p}.gray[${k}] 必须是 0..255 的整数`); break; }
      }
      if (wOk && hOk) grayArr = Uint8Array.from(gray);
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
        if (!seen.has(px(W, x, y))) { seen.add(px(W, x, y)); badArr.push([x, y]); }
      });
    } else if (Array.isArray(bad) && bad.length) errors.push(`${p}.bad 无法校验：width/height 无效`);
    frames.push({
      shot: shotOk ? f.shot : String(f.shot),
      offset: offOk ? [off[0], off[1]] : [0, 0],
      gray: grayArr || new Uint8Array(0),
      bad: badArr,
    });
  });
  const ringLimit = isInt(raw.ringLimit) && raw.ringLimit >= 0 && raw.ringLimit <= 255 ? raw.ringLimit : 4;
  const blockTolerance = isInt(raw.blockTolerance) && raw.blockTolerance >= 0 && raw.blockTolerance <= 255 ? raw.blockTolerance : 2;
  if (raw.ringLimit !== undefined && !(isInt(raw.ringLimit) && raw.ringLimit >= 0 && raw.ringLimit <= 255)) errors.push('ringLimit 必须是 0..255 的整数');
  if (raw.blockTolerance !== undefined && !(isInt(raw.blockTolerance) && raw.blockTolerance >= 0 && raw.blockTolerance <= 255)) errors.push('blockTolerance 必须是 0..255 的整数');
  if (errors.length) return { doc: null, errors };
  const doc = { width: W, height: H, frames, ringLimit, blockTolerance, pixelTotal, notes: typeof raw['说明'] === 'string' ? raw['说明'] : '' };
  doc.badMasks = frames.map((f) => {
    const m = new Uint8Array(W * H);
    for (const [x, y] of f.bad) m[px(W, x, y)] = 1;
    return m;
  });
  return { doc, errors };
}

export function shotRun(frames, i) {
  const s = frames[i].shot;
  let a = i, b = i;
  while (a > 0 && frames[a - 1].shot === s) a--;
  while (b + 1 < frames.length && frames[b + 1].shot === s) b++;
  return [a, b];
}

/** 4-neighbour connected components of the target's bad points, sorted top-to-bottom. */
export function findBlocks(doc, tgt) {
  const { width: W, height: H } = doc;
  const mask = doc.badMasks[tgt];
  const seen = new Uint8Array(W * H);
  const blocks = [];
  for (const [bx, by] of doc.frames[tgt].bad) {
    const s0 = px(W, bx, by);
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
        const nk = px(W, nx, ny);
        if (mask[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
      }
    }
    pts.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    blocks.push({ pts });
  }
  blocks.sort((a, b) => a.pts[0][1] - b.pts[0][1] || a.pts[0][0] - b.pts[0][0] || a.pts.length - b.pts.length);
  return blocks;
}

/** Unique in-image original good points 4-adjacent to the block. */
export function ringOf(doc, tgt, pts) {
  const { width: W, height: H } = doc;
  const mask = doc.badMasks[tgt];
  const seen = new Set();
  const ring = [];
  for (const [x, y] of pts) for (const [dx, dy] of DIRS) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    const k = px(W, nx, ny);
    if (mask[k] || seen.has(k)) continue;
    seen.add(k);
    ring.push([nx, ny]);
  }
  ring.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  return ring;
}

/**
 * Candidate set: frames in the target's own contiguous shot run, 0 < |Δindex| <= 4.
 * A candidate is valid iff, in the target's registered coordinates, every block point and
 * every ring point lands inside the candidate image on one of the candidate's ORIGINAL
 * good points, and its ring Σ|Δ| <= ringLimit × ringCount (empty ring counts as 0).
 * Two valid candidates support each other iff every block point differs by <= blockTolerance.
 * Pick only from supported candidates: supporters desc, ringSum asc, distance asc, index asc.
 * One frame supplies the whole block.
 */
export function solve(doc, targetIndex, ringLimit = doc.ringLimit, blockTolerance = doc.blockTolerance) {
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
  let patchedPixels = 0, unresolvedPixels = 0, patchedBlocks = 0;

  for (const { pts } of findBlocks(doc, tgt)) {
    const ring = ringOf(doc, tgt, pts);
    const ringVals = ring.map(([x, y]) => tg[px(W, x, y)]);
    const bbox = { x0: Infinity, y0: Infinity, x1: -1, y1: -1 };
    for (const [x, y] of pts) {
      if (x < bbox.x0) bbox.x0 = x; if (x > bbox.x1) bbox.x1 = x;
      if (y < bbox.y0) bbox.y0 = y; if (y > bbox.y1) bbox.y1 = y;
    }
    const candidates = candIdx.map((j) => {
      const cf = frames[j];
      const coff = cf.offset;
      const cmask = doc.badMasks[j];
      const cg = cf.gray;
      const dxOff = toff[0] - coff[0], dyOff = toff[1] - coff[1];
      const blockValues = new Array(pts.length);
      let ok = true, oob = 0, hitBad = 0, ringSum = 0, ringOk = true, maxDiffSeen = 0;
      for (let k = 0; k < pts.length; k++) {
        const cx = pts[k][0] + dxOff, cy = pts[k][1] + dyOff;
        if (cx < 0 || cy < 0 || cx >= W || cy >= H) { ok = false; oob++; blockValues[k] = -1; continue; }
        if (cmask[px(W, cx, cy)]) { ok = false; hitBad++; blockValues[k] = -1; continue; }
        blockValues[k] = cg[px(W, cx, cy)];
      }
      const cRing = new Array(ring.length);
      for (let k = 0; k < ring.length; k++) {
        const cx = ring[k][0] + dxOff, cy = ring[k][1] + dyOff;
        if (cx < 0 || cy < 0 || cx >= W || cy >= H) { ok = false; oob++; ringOk = false; cRing[k] = -1; continue; }
        if (cmask[px(W, cx, cy)]) { ok = false; hitBad++; ringOk = false; cRing[k] = -1; continue; }
        cRing[k] = cg[px(W, cx, cy)];
        ringSum += Math.abs(ringVals[k] - cRing[k]);
      }
      const ringPass = ringOk && ringSum <= ringLimit * ring.length;
      const eligible = ok && ringPass;
      return {
        index: j, distance: Math.abs(j - tgt), shot: cf.shot,
        blockValues, ringValues: cRing, coverageOk: ok, oob, hitBad,
        ringSum, ringCount: ring.length, ringMean: ring.length ? ringSum / ring.length : 0,
        ringPass, eligible,
        reason: !ok ? (oob ? '块或外圈落在候选图幅之外' : '块或外圈压在候选自己的坏点上') : (ringPass ? null : '外圈均差超上限'),
        supporters: [], supportCount: 0, rank: -1, selected: false, maxDiffToBest: null,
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
        if (maxd <= blockTolerance) { elig[a].supporters.push(elig[b].index); elig[b].supporters.push(elig[a].index); }
      }
    }
    for (const c of elig) { c.supporters.sort((x, y) => x - y); c.supportCount = c.supporters.length; }
    const ranked = elig.filter((c) => c.supportCount > 0).sort((a, b) =>
      b.supportCount - a.supportCount || a.ringSum - b.ringSum || a.distance - b.distance || a.index - b.index);
    ranked.forEach((c, r) => { c.rank = r; });
    const selected = ranked.length ? ranked[0] : null;
    if (selected) {
      selected.selected = true;
      if (ranked.length > 1) {
        const rv = ranked[1].blockValues;
        let md = 0;
        for (let k = 0; k < pts.length; k++) md = Math.max(md, Math.abs(selected.blockValues[k] - rv[k]));
        selected.maxDiffToBest = md;
      }
      pts.forEach(([x, y], k) => { out[px(W, x, y)] = selected.blockValues[k]; });
      patchedPixels += pts.length;
      patchedBlocks++;
    } else unresolvedPixels += pts.length;
    results.push({
      pts, ring, ringVals, bbox,
      candidates, ranked,
      selected: selected ? selected.index : null,
      selectedRank: selected ? 0 : -1,
      source: selected,
    });
  }
  const badPixels = results.reduce((s, b) => s + b.pts.length, 0);
  return {
    targetIndex: tgt, shotRun: contig, candidateIdx: candIdx, results, corrected: out,
    stats: {
      badPixels, patchedPixels, unresolvedPixels,
      blocks: results.length, patchedBlocks, unresolvedBlocks: results.length - patchedBlocks,
      candidates: candIdx.length, ringLimit, blockTolerance,
    },
  };
}
