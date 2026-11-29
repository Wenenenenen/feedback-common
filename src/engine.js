'use strict';
/* Plate registration consensus engine.
 * Pure, dependency-free; works in Node (module.exports) and browser (window.Engine).
 *
 * Model (per brief):
 *  - Four plates C,M,Y,K of identical size, 1 = ink/mark.
 *  - A window sits fixed on its first plate's original pixels (rect, half-open).
 *  - For a shift group {dP}, a window with pair [A,B] compares plate A at (x,y)
 *    against plate B at (x + dA.x - dB.x, y + dA.y - dB.y). Any sample falling
 *    outside B's canvas counts as one mismatch for that pixel/row.
 *  - Window raw mismatch is capped at the window's cap, then multiplied by weight.
 *  - Total loss = sum over enabled windows. Cyan is fixed at (0,0).
 *  - Minimise total loss; tie-break lexicographic by (C.dx,C.dy,M.dx,M.dy,Y.dx,Y.dy,K.dx,K.dy).
 *  - Also report the gap to the next distinct shift group's score (0 if tied).
 */
(function (root) {
  const PLATES = ['C', 'M', 'Y', 'K'];

  // ---------- decoding ----------
  function decodePlane(rows) {
    const H = rows.length;
    const W = H ? rows[0].length : 0;
    const data = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const r = rows[y];
      for (let x = 0; x < W; x++) {
        const v = typeof r === 'string' ? r.charCodeAt(x) : r[x];
        data[y * W + x] = (v === 49 || v === 1 || v === true) ? 1 : 0;
      }
    }
    return { w: W, h: H, data };
  }

  function parseInput(json) {
    if (typeof json === 'string') json = JSON.parse(json);
    const planesIn = json.planes || json.plates;
    if (!planesIn) throw new Error('缺少 planes');
    const planes = {};
    let W = 0, H = 0;
    for (const p of PLATES) {
      if (!planesIn[p]) throw new Error('缺少版 ' + p);
      const dec = decodePlane(planesIn[p]);
      planes[p] = dec;
      W = dec.w; H = dec.h;
    }
    for (const p of PLATES) {
      if (planes[p].w !== W || planes[p].h !== H) throw new Error('四版尺寸不一致');
    }
    const windows = (json.windows || []).map((w, i) => {
      const pair = w.pair || w.pairs;
      if (!pair || pair.length !== 2) throw new Error('窗 ' + (i + 1) + ' 缺少 pair');
      let [x0, y0, x1, y1] = w.rect;
      x0 = Math.max(0, Math.min(W, x0 | 0)); y0 = Math.max(0, Math.min(H, y0 | 0));
      x1 = Math.max(0, Math.min(W, x1 | 0)); y1 = Math.max(0, Math.min(H, y1 | 0));
      if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
      if (y1 < y0) { const t = y0; y0 = y1; y1 = t; }
      const area = (x1 - x0) * (y1 - y0);
      const cap = (w.cap == null) ? area : Math.max(0, Number(w.cap));
      const weight = (w.weight == null) ? 1 : Number(w.weight);
      return {
        i, pair: [pair[0], pair[1]], rect: [x0, y0, x1, y1],
        cap, weight, enabled: w.enabled !== false,
        label: w.label || w.name || ('窗 ' + (i + 1)),
      };
    });
    const limit = Math.max(0, Math.min(64, json.limit == null ? 8 : (json.limit | 0)));
    const locks = {};
    const rawLocks = json.locks || {};
    for (const p of PLATES) {
      if (!(p in rawLocks)) continue;
      const v = rawLocks[p];
      if (v === false || v == null) continue;
      if (v === true) locks[p] = { dx: 0, dy: 0 };
      else if (Array.isArray(v)) locks[p] = { dx: Number(v[0]) | 0, dy: Number(v[1]) | 0 };
      else if (typeof v === 'object' && v.dx != null) locks[p] = { dx: Number(v.dx) | 0, dy: Number(v.dy) | 0 };
    }
    delete locks.C; // cyan never moves
    return { planes, windows, limit, locks, W, H };
  }

  // ---------- per-window tables ----------
  // One window's capped-and-weighted loss over r = dA - dB in [-2L,2L]^2,
  // flattened as (ry+2L)*R + (rx+2L), R = 4L+1.
  function buildWindowTable(planes, w, L) {
    const R = 4 * L + 1, off = 2 * L;
    const tab = new Float64Array(R * R);
    const A = planes[w.pair[0]], B = planes[w.pair[1]];
    const W = A.w, H = A.h, ad = A.data, bd = B.data;
    const [x0, y0, x1, y1] = w.rect;
    const wW = x1 - x0, area = wW * (y1 - y0);
    if (area === 0) return tab;
    const cap = w.cap, wt = w.weight;
    for (let ry = -2 * L; ry <= 2 * L; ry++) {
      const rowBase = (ry + off) * R + off;
      const iy0 = Math.max(y0, -ry), iy1 = Math.min(y1, H - ry);
      if (iy1 <= iy0) {
        const v = Math.min(area, cap) * wt;
        for (let rx = -2 * L; rx <= 2 * L; rx++) tab[rowBase + rx] += v;
        continue;
      }
      const inRows = iy1 - iy0;
      for (let rx = -2 * L; rx <= 2 * L; rx++) {
        const ix0 = Math.max(x0, -rx), ix1 = Math.min(x1, W - rx);
        let raw;
        if (ix1 <= ix0) raw = area;
        else {
          raw = area - (ix1 - ix0) * inRows; // pixels outside B's canvas
          for (let y = iy0; y < iy1; y++) {
            const aRow = y * W, bRow = (y + ry) * W + rx;
            for (let x = ix0; x < ix1; x++) {
              if (ad[aRow + x] !== bd[bRow + x]) raw++;
            }
          }
        }
        tab[rowBase + rx] += (raw > cap ? cap : raw) * wt;
      }
    }
    return tab;
  }

  // Sum enabled windows' tables per ordered pair. Returns { 'CM':Float64Array, ... }
  function buildTables(planes, windows, L, cache) {
    const R = 4 * L + 1;
    const size = R * R;
    const tables = {};
    for (const p of PLATES) for (const q of PLATES) if (p !== q) tables[p + q] = new Float64Array(size);
    for (const w of windows) {
      if (!w.enabled) continue;
      const key = w.pair[0] + w.pair[1];
      if (key[0] === key[1] || !tables[key]) continue;
      let wt = cache && cache[w.i];
      if (!wt || wt.length !== size) {
        wt = buildWindowTable(planes, w, L);
        if (cache) cache[w.i] = wt;
      }
      const dest = tables[key];
      for (let k = 0; k < size; k++) dest[k] += wt[k];
    }
    return tables;
  }

  // ---------- solving ----------
  function valueList(L, lock) {
    if (lock) return [{ dx: lock.dx, dy: lock.dy }];
    const a = [];
    for (let dx = -L; dx <= L; dx++) for (let dy = -L; dy <= L; dy++) a.push({ dx, dy });
    return a;
  }

  function solve(parsed, opts) {
    opts = opts || {};
    const { planes, windows, limit: L, locks } = parsed;
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const t0 = now();
    const tables = buildTables(planes, windows, L, opts.cache);
    const tBuild = now();
    const R = 4 * L + 1, off = 2 * L, size = R * R;
    const EMPTY = new Float64Array(size);
    const T = (k) => tables[k] || EMPTY;
    const tCM = T('CM'), tMC = T('MC'), tCY = T('CY'), tYC = T('YC'),
      tCK = T('CK'), tKC = T('KC'), tMY = T('MY'), tYM = T('YM'),
      tMK = T('MK'), tKM = T('KM'), tYK = T('YK'), tKY = T('KY');

    const Mlist = valueList(L, locks.M);
    const Ylist = valueList(L, locks.Y);
    const Klist = valueList(L, locks.K);
    const total = Mlist.length * Ylist.length * Klist.length;

    let minVal = Infinity, secondVal = Infinity, minCount = 0, bestKey = null;
    const idx = (rx, ry) => (ry + off) * R + (rx + off);
    const EPS = 1e-9;

    // Iteration order is lexicographic in (M.dx,M.dy,Y.dx,Y.dy,K.dx,K.dy), so the
    // first group reaching the minimum already satisfies the tie-break; later
    // equal groups only increment the tie count.
    for (let mi = 0; mi < Mlist.length; mi++) {
      const M = Mlist[mi];
      const fM = tCM[idx(-M.dx, -M.dy)] + tMC[idx(M.dx, M.dy)];
      for (let yi = 0; yi < Ylist.length; yi++) {
        const Y = Ylist[yi];
        const base = fM
          + tCY[idx(-Y.dx, -Y.dy)] + tYC[idx(Y.dx, Y.dy)]
          + tMY[idx(M.dx - Y.dx, M.dy - Y.dy)] + tYM[idx(Y.dx - M.dx, Y.dy - M.dy)];
        for (let ki = 0; ki < Klist.length; ki++) {
          const K = Klist[ki];
          const tot = base
            + tCK[idx(-K.dx, -K.dy)] + tKC[idx(K.dx, K.dy)]
            + tMK[idx(M.dx - K.dx, M.dy - K.dy)] + tKM[idx(K.dx - M.dx, K.dy - M.dy)]
            + tYK[idx(Y.dx - K.dx, Y.dy - K.dy)] + tKY[idx(K.dx - Y.dx, K.dy - Y.dy)];
          if (tot < minVal - EPS) {
            if (minVal < Infinity) secondVal = Math.min(secondVal, minVal);
            minVal = tot; minCount = 1;
            bestKey = [M.dx, M.dy, Y.dx, Y.dy, K.dx, K.dy];
          } else if (tot <= minVal + EPS) {
            minCount++;
          } else if (tot < secondVal) {
            secondVal = tot;
          }
        }
      }
    }
    const t1 = now();
    let secondOut;
    let margin;
    if (total <= 1) {
      margin = null; secondOut = null;
    } else if (minCount >= 2) {
      // the next distinct score is the tied minimum itself (some other group also
      // reaches it); the gap to that group is 0.
      margin = 0; secondOut = minVal;
    } else {
      margin = secondVal - minVal; secondOut = secondVal;
    }
    const best = {
      C: { dx: 0, dy: 0 },
      M: { dx: bestKey[0], dy: bestKey[1] },
      Y: { dx: bestKey[2], dy: bestKey[3] },
      K: { dx: bestKey[4], dy: bestKey[5] },
    };
    return {
      best, loss: minVal,
      second: secondOut,
      margin, tiedAtBest: minCount, groups: total,
      buildMs: tBuild - t0, solveMs: t1 - tBuild, totalMs: t1 - t0,
    };
  }

  // ---------- per-window detail for a given shift group ----------
  function windowRawMismatch(planes, w, rx, ry) {
    const A = planes[w.pair[0]], B = planes[w.pair[1]];
    const W = A.w, H = A.h, ad = A.data, bd = B.data;
    const [x0, y0, x1, y1] = w.rect;
    let mism = 0;
    for (let y = y0; y < y1; y++) {
      const byy = y + ry;
      if (byy < 0 || byy >= H) { mism += (x1 - x0); continue; }
      const aRow = y * W, bRow = byy * W;
      for (let x = x0; x < x1; x++) {
        const bxx = x + rx;
        if (bxx < 0 || bxx >= W) mism++;
        else if (ad[aRow + x] !== bd[bRow + bxx]) mism++;
      }
    }
    return mism;
  }

  function windowDetails(parsed, shifts, cache) {
    const { planes, windows, limit: L } = parsed;
    const R = 4 * L + 1, off = 2 * L, size = R * R;
    return windows.map((w) => {
      const A = shifts[w.pair[0]], B = shifts[w.pair[1]];
      let rx = A.dx - B.dx, ry = A.dy - B.dy;
      const inRange = rx >= -2 * L && rx <= 2 * L && ry >= -2 * L && ry <= 2 * L;
      rx = Math.max(-2 * L, Math.min(2 * L, rx)); ry = Math.max(-2 * L, Math.min(2 * L, ry));
      const raw = w.enabled ? windowRawMismatch(planes, w, rx, ry) : 0;
      const capped = Math.min(raw, w.cap);
      // out-of-bounds flag: any pixel of B sampled off-canvas
      let oob = false;
      {
        const [x0, y0, x1, y1] = w.rect, Bp = planes[w.pair[1]];
        for (let y = y0; y < y1 && !oob; y++) {
          if (y + ry < 0 || y + ry >= Bp.h) { oob = true; break; }
        }
        if (!oob) {
          for (let x = x0; x < x1; x++) {
            if (x + rx < 0 || x + rx >= Bp.w) { oob = true; break; }
          }
        }
      }
      return {
        ...w, rx, ry, raw, capped, weighted: capped * w.weight, oob, inRange,
        active: w.enabled,
      };
    });
  }

  // Overlay RGB for the four plates at a given shift group. Returns ImageData-like
  // {w,h,data:Uint8ClampedArray} composited multiplicatively.
  function composeOverlay(parsed, shifts, inks) {
    const { planes, W, H } = parsed;
    const out = new Uint8ClampedArray(W * H * 4);
    const rgb = inks || {
      C: [0, 174, 239], M: [236, 0, 140], Y: [255, 241, 0], K: [35, 31, 32],
    };
    for (const p of PLATES) {
      const pl = planes[p], d = pl.data, { dx, dy } = shifts[p];
      const c = rgb[p];
      for (let Y = 0; Y < H; Y++) {
        const sy = Y - dy;
        if (sy < 0 || sy >= H) continue;
        const sRow = sy * W, oRow = Y * W;
        for (let X = 0; X < W; X++) {
          const sx = X - dx;
          if (sx < 0 || sx >= W) continue;
          if (d[sRow + sx]) {
            const o = (oRow + X) * 4;
            // multiply blend on white paper
            out[o] = (out[o] === 0 && out[o + 3] === 0) ? 255 : out[o];
            out[o + 1] = (out[o + 1] === 0 && out[o + 3] === 0) ? 255 : out[o + 1];
            out[o + 2] = (out[o + 2] === 0 && out[o + 3] === 0) ? 255 : out[o + 2];
            out[o + 3] = 255;
            out[o] = out[o] * c[0] / 255;
            out[o + 1] = out[o + 1] * c[1] / 255;
            out[o + 2] = out[o + 2] * c[2] / 255;
          }
        }
      }
    }
    // fill untouched pixels white
    for (let i = 0; i < out.length; i += 4) {
      if (out[i + 3] === 0) { out[i] = 255; out[i + 1] = 255; out[i + 2] = 255; out[i + 3] = 255; }
    }
    return { w: W, h: H, data: out };
  }

  // ---------- P4 export (shift applied; off-canvas = white/0) ----------
  function exportP4(plane, dx, dy) {
    const { w: W, h: H, data } = plane;
    const rowBytes = (W + 7) >> 3;
    const header = 'P4\n' + W + ' ' + H + '\n';
    const out = new Uint8Array(header.length + rowBytes * H);
    for (let i = 0; i < header.length; i++) out[i] = header.charCodeAt(i);
    let pos = header.length;
    for (let Y = 0; Y < H; Y++) {
      const sy = Y - dy;
      const rowStart = pos;
      for (let b = 0; b < rowBytes; b++) out[rowStart + b] = 0;
      if (sy >= 0 && sy < H) {
        const srcRow = sy * W;
        for (let X = 0; X < W; X++) {
          const sx = X - dx;
          if (sx >= 0 && sx < W && data[srcRow + sx]) {
            out[rowStart + (X >> 3)] |= (0x80 >> (X & 7));
          }
        }
      }
      pos += rowBytes;
    }
    return out;
  }

  const api = {
    PLATES, decodePlane, parseInput, buildWindowTable, buildTables,
    solve, windowRawMismatch, windowDetails, composeOverlay, exportP4,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Engine = api;
})(typeof window !== 'undefined' ? window : globalThis);
