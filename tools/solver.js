'use strict';
/* Stereo caption depth solver — pure functions, no DOM, no external libraries. */

const INF = 1e15;
const MAX_FRAMES = 1200;
const MAX_EYE_PIXELS = 3000000;

function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
function isFiniteNum(v) { return typeof v === 'number' && Number.isFinite(v); }

function parseDoc(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['顶层须为 JSON 对象'] };
  }
  const w = raw.w, h = raw.h;
  if (!isInt(w) || w < 1) errors.push('w 须为正整数');
  if (!isInt(h) || h < 1) errors.push('h 须为正整数');

  const safe = raw.safe;
  if (!Array.isArray(safe) || safe.length !== 4 || !safe.every(isInt)) {
    errors.push('safe 须为 [x,y,w,h] 整数数组');
  } else if (safe[2] < 1 || safe[3] < 1) {
    errors.push('safe 的宽高须为正');
  }

  const range = raw.range;
  if (!Array.isArray(range) || range.length !== 2 || !range.every(isInt)) {
    errors.push('range 须为 [lo,hi] 整数数组');
  } else if (range[0] > range[1]) {
    errors.push('range 的 lo 不能大于 hi');
  }

  if (!isInt(raw.step) || raw.step < 0) errors.push('step 须为非负整数');
  if (!isFiniteNum(raw.margin)) errors.push('margin 须为数字');

  const frames = raw.frames;
  if (!Array.isArray(frames) || frames.length === 0) {
    errors.push('frames 须为非空数组');
  }

  if (errors.length) return { ok: false, errors };

  const frameErrors = [];
  const norm = [];
  const totalPixels = w * h * frames.length;
  if (frames.length > MAX_FRAMES) {
    frameErrors.push(`帧数 ${frames.length} 超过上限 ${MAX_FRAMES}`);
  }
  if (totalPixels > MAX_EYE_PIXELS) {
    frameErrors.push(`累计眼图像素 ${totalPixels} 超过上限 ${MAX_EYE_PIXELS}`);
  }

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const at = `帧 ${i}`;
    if (!f || typeof f !== 'object') { frameErrors.push(`${at} 不是对象`); continue; }
    const box = f.box;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(isInt)) {
      frameErrors.push(`${at} 的 box 须为 [x,y,w,h] 整数数组`); continue;
    }
    if (box[2] < 1 || box[3] < 1) { frameErrors.push(`${at} 的 box 宽高须为正`); continue; }
    const left = f.left, right = f.right;
    const need = w * h;
    if (!Array.isArray(left) || left.length !== need || !Array.isArray(right) || right.length !== need) {
      frameErrors.push(`${at} 的 left/right 须各为长度 ${need} 的数组`); continue;
    }
    let bad = false;
    for (let k = 0; k < need; k++) {
      const lv = left[k], rv = right[k];
      if (!(lv === null || isInt(lv)) || !(rv === null || isInt(rv))) { bad = true; break; }
    }
    if (bad) { frameErrors.push(`${at} 的 left/right 只能含整数或 null`); continue; }
    if (!isInt(f.pref)) { frameErrors.push(`${at} 的 pref 须为整数`); continue; }
    if (!isInt(f.weight) || f.weight < 0) { frameErrors.push(`${at} 的 weight 须为非负整数`); continue; }
    if (f.cut !== undefined && typeof f.cut !== 'boolean') { frameErrors.push(`${at} 的 cut 须为布尔值`); continue; }
    let lock = null;
    if (f.lock !== undefined && f.lock !== null) {
      if (!isInt(f.lock)) { frameErrors.push(`${at} 的 lock 须为整数或 null`); continue; }
      lock = f.lock;
    }
    norm.push({ box: box.slice(), left, right, pref: f.pref, weight: f.weight, cut: !!f.cut, lock });
    if (frameErrors.length > 6) break;
  }

  if (frameErrors.length) {
    return { ok: false, errors: frameErrors, overLimit: frameErrors.some(e => e.includes('超过上限')) };
  }
  return {
    ok: true,
    doc: {
      w, h,
      safe: safe.slice(),
      range: range.slice(),
      step: raw.step,
      margin: raw.margin,
      frames: norm,
      totalPixels
    }
  };
}

/* Geometric candidate interval for one frame (before parallax constraints).
   Returns null with a reason when no caption position can fit. */
function geomRange(doc, fr) {
  const { w, h, safe, range } = doc;
  const [bx, by, bw, bh] = fr.box;
  const [sx, sy, sw, sh] = safe;
  const y0 = Math.max(0, sy), y1 = Math.min(h, sy + sh);
  if (by < y0 || by + bh > y1) return { reason: '字幕框纵向超出安全框或画面' };
  const x0 = Math.max(0, sx), x1 = Math.min(w, sx + sw);
  if (x1 - x0 < bw) return { reason: '安全框宽度小于字幕框宽度' };
  const lo = Math.max(range[0], x0 - bx, bx + bw - x1);
  const hi = Math.min(range[1], x1 - bw - bx, bx - x0);
  if (lo > hi) return { reason: '安全框内没有可用的半视差 d' };
  return { lo, hi };
}

/* Per-eye row/column stats for a caption box of fixed width, for every possible start column.
   colMax[start] = max non-null value over the box at start; colNull[start] = null count. */
function colStats(doc, map, box) {
  const { w } = doc;
  const [bx, by, bw, bh] = box;
  const nStart = w - bw + 1;
  const colMax = new Float64Array(nStart).fill(-Infinity);
  const colNull = new Float64Array(nStart);
  const tmpMax = new Float64Array(nStart);
  const tmpNull = new Float64Array(nStart);
  const dq = new Int32Array(w);

  for (let y = by; y < by + bh; y++) {
    const rowOff = y * w;
    let head = 0, tail = 0, nullCount = 0;
    for (let x = 0; x < w; x++) {
      const v = map[rowOff + x];
      const missing = v === null || v === undefined;
      if (missing) nullCount++;
      if (!missing) {
        while (tail > head && map[rowOff + dq[tail - 1]] <= v) tail--;
        dq[tail++] = x;
      }
      const start = x - bw + 1;
      if (start >= 0) {
        while (head < tail && dq[head] < start) head++;
        tmpMax[start] = head < tail ? map[rowOff + dq[head]] : -Infinity;
        tmpNull[start] = nullCount;
        const outV = map[rowOff + start];
        if (outV === null || outV === undefined) nullCount--;
      }
    }
    for (let s = 0; s < nStart; s++) {
      if (tmpMax[s] > colMax[s]) colMax[s] = tmpMax[s];
      colNull[s] += tmpNull[s];
    }
  }
  return { colMax, colNull };
}

/* All candidate states for a frame: contiguous d interval, feasibility, cost. */
function buildFrameInfo(doc, fr) {
  const g = geomRange(doc, fr);
  if (!g || 'reason' in g) {
    return {
      ok: false, K: 0, lo: 0, hi: -1, D: [], feasible: new Uint8Array(0),
      costs: new Float64Array(0), dmin: [], nulls: [], lock: fr.lock ?? null,
      reason: g ? g.reason : '无可用位置', bw: fr.box[2], bh: fr.box[3]
    };
  }
  const { lo, hi } = g;
  const K = hi - lo + 1;
  const [bx, by, bw, bh] = fr.box;
  const leftStats = colStats(doc, fr.left, fr.box);
  const rightStats = colStats(doc, fr.right, fr.box);
  const D = new Array(K);
  const feasible = new Uint8Array(K);
  const costs = new Float64Array(K);
  const dmin = new Array(K);
  const nulls = new Array(K);
  const lock = fr.lock ?? null;
  let anyFeasible = false;
  let minLock = null;

  for (let j = 0; j < K; j++) {
    const d = lo + j;
    const lx = bx + d, rx = bx - d;
    let n = 0, m = -Infinity;
    if (lx >= 0 && lx < leftStats.colNull.length) {
      n += leftStats.colNull[lx];
      m = Math.max(m, leftStats.colMax[lx]);
    } else {
      n += 1;
    }
    if (rx >= 0 && rx < rightStats.colNull.length) {
      n += rightStats.colNull[rx];
      m = Math.max(m, rightStats.colMax[rx]);
    } else {
      n += 1;
    }
    const dm = m === -Infinity ? Infinity : m + doc.margin;
    const lockOK = lock === null || d === lock;
    const ok = n === 0 && d >= dm && lockOK;
    D[j] = d;
    nulls[j] = n;
    dmin[j] = dm;
    costs[j] = fr.weight * Math.abs(d - fr.pref);
    feasible[j] = ok ? 1 : 0;
    if (ok) anyFeasible = true;
  }
  if (lock !== null && lock < lo) minLock = 'below';
  if (lock !== null && lock > hi) minLock = 'above';
  return {
    ok: true, K, lo, hi, D, feasible, costs, dmin, nulls, lock,
    reason: anyFeasible ? null : '该帧没有可行候选', anyFeasible, lockOut: minLock,
    bw, bh
  };
}

/* Points that block candidate d at a frame (missing measurements or nearer-than-d parallax). */
function blockersAt(doc, fr, d) {
  const [bx, by, bw, bh] = fr.box;
  const { w, margin } = doc;
  const out = [];
  for (let eye = 0; eye < 2; eye++) {
    const map = eye === 0 ? fr.left : fr.right;
    const startX = eye === 0 ? bx + d : bx - d;
    for (let y = by; y < by + bh; y++) {
      for (let x = startX; x < startX + bw; x++) {
        if (x < 0 || x >= w) continue;
        const v = map[y * w + x];
        if (v === null || v === undefined) {
          out.push({ eye: eye === 0 ? 'L' : 'R', x, y, value: null, need: null, kind: 'missing' });
        } else if (v + margin > d) {
          out.push({ eye: eye === 0 ? 'L' : 'R', x, y, value: v, need: v + margin, kind: 'near' });
        }
      }
    }
  }
  out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'near' ? -1 : 1;
    if (a.kind === 'near') return b.value - a.value || a.eye.localeCompare(b.eye) || a.y - b.y || a.x - b.x;
    return a.eye.localeCompare(b.eye) || a.y - b.y || a.x - b.x;
  });
  return out;
}

/* Sliding-window minimum of prevP over values [d-step, d+step], evaluated on the current frame's interval. */
function windowMinPrev(prev, loPrev, hiPrev, step, loCur, hiCur, out) {
  const Kp = hiPrev - loPrev + 1;
  const Kc = hiCur - loCur + 1;
  out.fill(INF);
  if (Kp <= 0) return;
  const dq = new Int32Array(Kp);
  let head = 0, tail = 0, add = 0;
  for (let j = 0; j < Kc; j++) {
    const d = loCur + j;
    const hiV = d + step, loV = d - step;
    while (add < Kp && loPrev + add <= hiV) {
      const v = prev[add];
      if (v < INF) {
        while (tail > head && prev[dq[tail - 1]] >= v) tail--;
        dq[tail++] = add;
      }
      add++;
    }
    while (head < tail && loPrev + dq[head] < loV) head++;
    out[j] = head < tail ? prev[dq[head]] : INF;
  }
}

function hasFinite(arr) {
  for (let i = 0; i < arr.length; i++) if (arr[i] < INF) return true;
  return false;
}

/* Segment tree over a frame's candidate values.
   Each node keeps min primary FP, and among entries at that FP the minima of (FJ - value) and (FJ + value). */
function buildTree(lo, K, FP, FJ) {
  let size = 1;
  while (size < K) size <<= 1;
  const P = new Float64Array(2 * size).fill(INF);
  const M = new Float64Array(2 * size).fill(INF);
  const Q = new Float64Array(2 * size).fill(INF);
  for (let i = 0; i < K; i++) {
    if (FP[i] < INF) {
      const v = lo + i;
      P[size + i] = FP[i];
      M[size + i] = FJ[i] - v;
      Q[size + i] = FJ[i] + v;
    }
  }
  for (let i = size - 1; i >= 1; i--) {
    const a = 2 * i, b = 2 * i + 1;
    if (P[a] < P[b]) { P[i] = P[a]; M[i] = M[a]; Q[i] = Q[a]; }
    else if (P[b] < P[a]) { P[i] = P[b]; M[i] = M[b]; Q[i] = Q[b]; }
    else { P[i] = P[a]; M[i] = Math.min(M[a], M[b]); Q[i] = Math.min(Q[a], Q[b]); }
  }
  return { size, P, M, Q };
}

function treeQuery(tree, l, r) {
  if (l > r) return { p: INF, m: INF, q: INF };
  let l0 = l + tree.size, r0 = r + tree.size;
  let ap = INF, am = INF, aq = INF;
  while (l0 <= r0) {
    if (l0 & 1) {
      const p = tree.P[l0], m = tree.M[l0], q = tree.Q[l0];
      if (p < ap) { ap = p; am = m; aq = q; }
      else if (p === ap) { am = Math.min(am, m); aq = Math.min(aq, q); }
      l0++;
    }
    if (!(r0 & 1)) {
      const p = tree.P[r0], m = tree.M[r0], q = tree.Q[r0];
      if (p < ap) { ap = p; am = m; aq = q; }
      else if (p === ap) { am = Math.min(am, m); aq = Math.min(aq, q); }
      r0--;
    }
    l0 >>= 1; r0 >>= 1;
  }
  return { p: ap, m: am, q: aq };
}

/* G_i(d): best (primary, secondary) pair from the next frame onward, including the jump d->next. */
function successorPair(tree, loNext, KNext, d, step) {
  if (KNext <= 0) return { p: 0, j: 0 };
  const a = Math.max(0, (d - step) - loNext);
  const b = Math.min(KNext - 1, d - loNext);
  const c = Math.max(0, (d + 1) - loNext);
  const e = Math.min(KNext - 1, (d + step) - loNext);
  const left = treeQuery(tree, a, b);
  const right = treeQuery(tree, c, e);
  const p = Math.min(left.p, right.p);
  if (p >= INF) return { p: INF, j: INF };
  let j = INF;
  if (left.p === p) j = Math.min(j, left.m + d);
  if (right.p === p) j = Math.min(j, right.q - d);
  return { p, j };
}

function pairEq(p0, p1, q0, q1) { return p0 === q0 && p1 === q1; }

function solveShot(doc, shotInfos) {
  const step = doc.step;
  const n = shotInfos.length;

  // Forward reachability on primary cost.
  let prev = null, prevLo = 0, prevHi = -1, prevK = 0;
  for (let k = 0; k < shotInfos.length; k++) {
    const info = shotInfos[k];
    if (info.K === 0 || !info.anyFeasible) return { solvable: false, unreachableAt: k };
    if (k === 0) {
      prev = new Float64Array(info.K).fill(INF);
      for (let j = 0; j < info.K; j++) if (info.feasible[j]) prev[j] = info.costs[j];
    } else {
      const cur = new Float64Array(info.K).fill(INF);
      const win = new Float64Array(info.K);
      windowMinPrev(prev, prevLo, prevHi, step, info.lo, info.hi, win);
      for (let j = 0; j < info.K; j++) {
        if (info.feasible[j] && win[j] < INF) cur[j] = win[j] + info.costs[j];
      }
      prev = cur;
    }
    prevLo = info.lo; prevHi = info.hi; prevK = info.K;
    if (!hasFinite(prev)) return { solvable: false, unreachableAt: k };
  }

  // Backward lexicographic pair DP: F_i(d) = cost_i(d) + G_i(d).
  const suffix = new Array(shotInfos.length);
  {
    const info = shotInfos[shotInfos.length - 1];
    const FP = new Float64Array(info.K).fill(INF);
    const FJ = new Float64Array(info.K).fill(INF);
    for (let j = 0; j < info.K; j++) if (info.feasible[j]) { FP[j] = info.costs[j]; FJ[j] = 0; }
    suffix[shotInfos.length - 1] = { lo: info.lo, K: info.K, FP, FJ };
  }
  for (let k = shotInfos.length - 2; k >= 0; k--) {
    const info = shotInfos[k];
    const next = suffix[k + 1];
    const tree = buildTree(next.lo, next.K, next.FP, next.FJ);
    const FP = new Float64Array(info.K).fill(INF);
    const FJ = new Float64Array(info.K).fill(INF);
    for (let j = 0; j < info.K; j++) {
      if (!info.feasible[j]) continue;
      const d = info.lo + j;
      const sp = successorPair(tree, next.lo, next.K, d, step);
      if (sp.p >= INF) continue;
      FP[j] = info.costs[j] + sp.p;
      FJ[j] = sp.j;
    }
    suffix[k] = { lo: info.lo, K: info.K, FP, FJ };
  }

  // Greedy reconstruction: lexicographically smallest d among the optimal (primary, secondary) pairs.
  const depth = new Array(shotInfos.length);
  let dPrev = null;
  let R0 = 0, R1 = 0;
  for (let k = 0; k < shotInfos.length; k++) {
    const info = shotInfos[k];
    let chosen = -1, gp = 0, gj = 0;
    if (k === 0) {
      let T = INF, J = INF;
      for (let j = 0; j < info.K; j++) {
        if (!info.feasible[j]) continue;
        const p = suffix[0].FP[j], jj = suffix[0].FJ[j];
        if (p < T || (p === T && jj < J)) { T = p; J = jj; }
      }
      if (T >= INF) return { solvable: false, unreachableAt: 0 };
      for (let j = 0; j < info.K; j++) {
        if (info.feasible[j] && suffix[0].FP[j] === T && suffix[0].FJ[j] === J) { chosen = j; break; }
      }
      if (k < shotInfos.length - 1) {
        const next = suffix[1];
        const tree = buildTree(next.lo, next.K, next.FP, next.FJ);
        const sp = successorPair(tree, next.lo, next.K, info.lo + chosen, step);
        gp = sp.p; gj = sp.j;
      }
      dPrev = info.lo + chosen;
      depth[k] = dPrev;
      R0 = gp; R1 = gj;
    } else {
      let tree = null;
      if (k < shotInfos.length - 1) {
        const next = suffix[k + 1];
        tree = buildTree(next.lo, next.K, next.FP, next.FJ);
      }
      for (let j = 0; j < info.K; j++) {
        if (!info.feasible[j]) continue;
        const d = info.lo + j;
        if (Math.abs(d - dPrev) > step) continue;
        let spP = 0, spJ = 0;
        if (tree) {
          const sp = successorPair(tree, suffix[k + 1].lo, suffix[k + 1].K, d, step);
          if (sp.p >= INF) continue;
          spP = sp.p; spJ = sp.j;
        }
        const pr0 = info.costs[j] + spP;
        const pr1 = Math.abs(d - dPrev) + spJ;
        if (pairEq(pr0, pr1, R0, R1)) {
          chosen = j; gp = spP; gj = spJ; break;
        }
      }
      if (chosen < 0) return { solvable: false, internalError: `重建失败于帧 ${k}`, unreachableAt: k };
      dPrev = info.lo + chosen;
      depth[k] = dPrev;
      R0 = gp; R1 = gj;
    }
  }

  let primary = 0, jumps = 0;
  for (let k = 0; k < shotInfos.length; k++) {
    const info = shotInfos[k];
    primary += info.costs[depth[k] - info.lo];
    if (k > 0) jumps += Math.abs(depth[k] - depth[k - 1]);
  }
  return { solvable: true, depth, primary, jumps };
}

function shotBounds(frames) {
  const shots = [];
  let s = 0;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].cut) { shots.push({ start: s, end: i }); s = i; }
  }
  shots.push({ start: s, end: frames.length });
  return shots;
}

function solveFilm(doc, infoFactory) {
  const n = doc.frames.length;
  const shots = shotBounds(doc.frames);
  const depth = new Array(n).fill(null);
  const outShots = [];
  let earliest = null;
  let solvable = true;

  for (const sh of shots) {
    const infos = [];
    for (let i = sh.start; i < sh.end; i++) infos.push(infoFactory(i));
    const res = solveShot(doc, infos);
    if (res.solvable) {
      for (let k = 0; k < infos.length; k++) depth[sh.start + k] = res.depth[k];
      outShots.push({
        start: sh.start, end: sh.end, solvable: true,
        primary: res.primary, jumps: res.jumps, depth: res.depth
      });
    } else {
      solvable = false;
      const at = sh.start + (res.unreachableAt ?? 0);
      if (earliest === null || at < earliest) earliest = at;
      outShots.push({
        start: sh.start, end: sh.end, solvable: false,
        unreachableAt: at, error: res.internalError ?? null, primary: null, jumps: null, depth: null
      });
    }
  }
  let primary = null, jumps = null;
  if (solvable) {
    primary = outShots.reduce((a, s) => a + s.primary, 0);
    jumps = outShots.reduce((a, s) => a + s.jumps, 0);
  }
  return { solvable, depth, shots: outShots, earliestUnreachable: earliest, primary, jumps };
}

module.exports = {
  INF, MAX_FRAMES, MAX_EYE_PIXELS,
  parseDoc, geomRange, colStats, buildFrameInfo, blockersAt,
  solveFilm, shotBounds, solveShot, windowMinPrev, buildTree, treeQuery, successorPair
};
