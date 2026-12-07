// 多色版自动陷印 + 错位漏白扫描引擎（纯 JS，自行实现，未使用现成印前/分色库）
// 规格：samples/ink-trap-cases.zip 内 spec.md

export const DEFAULT_PARAMS = {
  trap_width: 2,
  paper_threshold: 15,
  color_diff_threshold: 25,
  step_ratio: 1.25,
  centerline_threshold: 0.1,
  trap_tint: 1.0,
  tac_limit: 765,
  misreg_radius: 2,
  gap_threshold: 15,
};

const EPS = 1e-12;
const MAX_DIM = 512;
const MAX_CH = 8;
const MAX_TAC = 255 * MAX_CH;

function clampInt(v, lo, hi, dflt) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
}
function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
}

export function normalizeParams(raw) {
  const m = { ...DEFAULT_PARAMS, ...(raw || {}) };
  return {
    trap_width: clampInt(m.trap_width, 1, 6, 2),
    paper_threshold: clampNum(m.paper_threshold, 0, MAX_TAC, 15),
    color_diff_threshold: clampNum(m.color_diff_threshold, 0, 255, 25),
    step_ratio: clampNum(m.step_ratio, 1, 10, 1.25),
    centerline_threshold: clampNum(m.centerline_threshold, 0, 10, 0.1),
    trap_tint: clampNum(m.trap_tint, 0.001, 1, 1),
    tac_limit: clampInt(m.tac_limit, 0, MAX_TAC, 765),
    misreg_radius: clampInt(m.misreg_radius, 0, 3, 2),
    gap_threshold: clampNum(m.gap_threshold, 0, MAX_TAC, 15),
  };
}

function base64ToBytes(data, expected) {
  let bin;
  if (typeof atob === "function") bin = atob(data);
  else bin = globalThis.Buffer.from(data, "base64").toString("binary");
  const out = new Uint8Array(expected);
  const count = Math.min(expected, bin.length);
  for (let i = 0; i < count; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  if (typeof btoa === "function") {
    let s = "";
    const chunk = 8192;
    for (let i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(s);
  }
  return globalThis.Buffer.from(bytes).toString("base64");
}

function readPlate(pl, n, label) {
  if (Array.isArray(pl) || ArrayBuffer.isView(pl)) {
    const out = new Uint8Array(n);
    const count = Math.min(n, pl.length);
    for (let i = 0; i < count; i++) {
      const v = Math.round(Number(pl[i]));
      out[i] = !Number.isFinite(v) ? 0 : v < 0 ? 0 : v > 255 ? 255 : v;
    }
    return out;
  }
  if (pl && pl.encoding === "base64_u8" && typeof pl.data === "string") {
    return base64ToBytes(pl.data, n);
  }
  throw new Error(`版 ${label} 数据格式不受支持（需整数数组或 base64_u8）`);
}

export function decodeCase(json) {
  if (!json || typeof json !== "object") throw new Error("输入不是 JSON 对象");
  const width = Number(json.width);
  const height = Number(json.height);
  if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= MAX_DIM && height <= MAX_DIM)) {
    throw new Error("画布尺寸须为整数且不超过 512 × 512");
  }
  if (!Array.isArray(json.inks) || json.inks.length < 2 || json.inks.length > MAX_CH) {
    throw new Error("油墨版数须为 2..8");
  }
  if (!Array.isArray(json.plates) || json.plates.length !== json.inks.length) {
    throw new Error("plates 数量须与 inks 一致");
  }
  const n = width * height;
  const inks = json.inks.map((ik, i) => ({
    id: String(ik.id ?? `P${i}`),
    name: String(ik.name ?? ik.id ?? `版${i + 1}`),
    rgb: Array.isArray(ik.rgb) && ik.rgb.length >= 3
      ? [0, 1, 2].map((k) => Math.max(0, Math.min(255, Math.round(Number(ik.rgb[k]) || 0))))
      : [20, 20, 20],
    nd: Number.isFinite(Number(ik.nd)) ? Number(ik.nd) : 0,
    opaque: !!ik.opaque,
  }));
  const plates = json.plates.map((pl, i) => readPlate(pl, n, inks[i].id));
  return {
    width, height, inks, plates,
    params: normalizeParams(json.params),
    sourceParams: { ...(json.params || {}) },
  };
}

// 颜色元组去重（32 位混合哈希 + 碰撞时逐通道比对，保证精确）
function buildColorIndex(plates, C, n) {
  const colorId = new Int32Array(n);
  const tuples = [];
  const firstPixel = [];
  const buckets = new Map();
  const eq = (tuple, i) => {
    for (let c = 0; c < C; c++) if (tuple[c] !== plates[c][i]) return false;
    return true;
  };
  for (let i = 0; i < n; i++) {
    let h = 0x811c9dc5;
    for (let c = 0; c < C; c++) {
      h ^= plates[c][i];
      h = Math.imul(h, 0x01000193) >>> 0;
      h ^= h >>> 15;
    }
    let list = buckets.get(h);
    if (list === undefined) { list = []; buckets.set(h, list); }
    let found = -1;
    for (let k = 0; k < list.length; k++) {
      const id = list[k];
      if (eq(tuples[id], i)) { found = id; break; }
    }
    if (found < 0) {
      found = tuples.length;
      const t = new Uint8Array(C);
      for (let c = 0; c < C; c++) t[c] = plates[c][i];
      tuples.push(t);
      firstPixel.push(i);
      list.push(found);
    }
    colorId[i] = found;
  }
  return { colorId, tuples, firstPixel, numColors: tuples.length };
}

// 4 邻接同色元组连通区，光栅序编号
function buildRegions(width, height, colorId) {
  const n = width * height;
  const labels = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const regionColor = [];
  const regionArea = [];

  for (let start = 0; start < n; start++) {
    if (labels[start] !== -1) continue;
    const cid = colorId[start];
    const rid = regionColor.length;
    regionColor.push(cid);
    labels[start] = rid;
    let sp = 0;
    stack[sp++] = start;
    let count = 0;
    while (sp > 0) {
      const p = stack[--sp];
      count++;
      const x = p % width;
      if (x > 0) { const q = p - 1; if (labels[q] === -1 && colorId[q] === cid) { labels[q] = rid; stack[sp++] = q; } }
      if (x + 1 < width) { const q = p + 1; if (labels[q] === -1 && colorId[q] === cid) { labels[q] = rid; stack[sp++] = q; } }
      if (p >= width) { const q = p - width; if (labels[q] === -1 && colorId[q] === cid) { labels[q] = rid; stack[sp++] = q; } }
      if (p + width < n) { const q = p + width; if (labels[q] === -1 && colorId[q] === cid) { labels[q] = rid; stack[sp++] = q; } }
    }
    regionArea.push(count);
  }
  return { labels, regionColor, regionArea, numRegions: regionColor.length };
}

// 预计算整数欧氏盘偏移
function discOffsets(r) {
  const out = [];
  const r2 = r * r;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy <= r2) out.push(dx, dy);
    }
  }
  return out;
}

const DISC_CACHE = new Map();
function getDisc(r) {
  let d = DISC_CACHE.get(r);
  if (!d) { d = discOffsets(r); DISC_CACHE.set(r, d); }
  return d;
}

export function runTrap(model, rawParams) {
  const t0 = nowMs();
  const width = model.width;
  const height = model.height;
  const C = model.inks.length;
  const n = width * height;
  const plates = model.plates;
  const inks = model.inks;
  const p = normalizeParams(rawParams ?? model.params);
  const W = p.trap_width;
  const paperThr = p.paper_threshold;
  const cdt = p.color_diff_threshold;

  const { colorId, tuples, firstPixel, numColors } = buildColorIndex(plates, C, n);
  const regions = buildRegions(width, height, colorId);
  const labels = regions.labels;
  const R = regions.numRegions;
  const tSeg = nowMs();

  // 区域属性
  const isPaper = new Uint8Array(R);
  const hasOpaque = new Uint8Array(R);
  const regionNd = new Float64Array(R);
  const regionSum = new Int32Array(R);
  for (let r = 0; r < R; r++) {
    const px = firstPixel[regions.regionColor[r]];
    let sum = 0, nd = 0, opaque = 0;
    for (let c = 0; c < C; c++) {
      const v = plates[c][px];
      sum += v;
      nd += (v / 255.0) * inks[c].nd;
      if (inks[c].opaque && v >= cdt) opaque = 1;
    }
    regionSum[r] = sum;
    regionNd[r] = nd;
    hasOpaque[r] = opaque;
    if (sum < paperThr) isPaper[r] = 1;
  }

  // 邻接对（无序去重，Set 存 pairKey）
  const pairKeys = new Set();
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const a = labels[i];
      if (x + 1 < width) {
        const b = labels[i + 1];
        if (a !== b) pairKeys.add(a < b ? a * R + b : b * R + a);
      }
      if (y + 1 < height) {
        const b = labels[i + width];
        if (a !== b) pairKeys.add(a < b ? a * R + b : b * R + a);
      }
    }
  }

  // 方向判决：按源区域索引的扩张列表（避免逐像素 Map 查找）
  const expByRegion = new Array(R);
  const decisions = [];
  const MAX_DEC = 20000;
  let decisionCount = 0;
  for (const key of pairKeys) {
    const a = Math.floor(key / R);
    const b = key % R;
    if (isPaper[a] || isPaper[b]) continue;
    const pa = firstPixel[regions.regionColor[a]];
    const pb = firstPixel[regions.regionColor[b]];
    let diff = 0;
    for (let c = 0; c < C; c++) {
      const d = Math.abs(plates[c][pa] - plates[c][pb]);
      if (d > diff) diff = d;
    }
    if (diff < cdt) continue;

    let exps = null;
    let kind = "suppressed";
    if (hasOpaque[a] !== hasOpaque[b]) {
      const src = hasOpaque[a] ? b : a;
      const dst = hasOpaque[a] ? a : b;
      exps = [{ src, dst, r: W }];
      kind = "opaque";
    } else {
      const ndA = regionNd[a], ndB = regionNd[b];
      if (Math.abs(ndA - ndB) <= p.centerline_threshold + EPS) {
        let high, low;
        if (ndA > ndB + EPS) { high = a; low = b; }
        else if (ndB > ndA + EPS) { high = b; low = a; }
        else { high = a > b ? a : b; low = a > b ? b : a; }
        const rc = Math.ceil(W / 2), rf = Math.floor(W / 2);
        exps = [];
        if (rc >= 1) exps.push({ src: low, dst: high, r: rc });
        if (rf >= 1) exps.push({ src: high, dst: low, r: rf });
        kind = "centerline";
      } else {
        const L = ndA < ndB ? a : b;
        const H = ndA < ndB ? b : a;
        if (regionNd[H] / Math.max(regionNd[L], 0.001) >= p.step_ratio) {
          exps = [{ src: L, dst: H, r: W }];
          kind = "step";
        }
      }
    }
    if (exps && exps.length) {
      for (const e of exps) {
        let list = expByRegion[e.src];
        if (!list) { list = []; expByRegion[e.src] = list; }
        list.push(e);
      }
      decisionCount++;
      if (decisions.length < MAX_DEC) {
        decisions.push({ a, b, kind, expansions: exps, nd_a: regionNd[a], nd_b: regionNd[b], diff });
      }
    }
  }
  const tDec = nowMs();

  // 区域候选墨量（trap_tint）与非零通道列表
  const candByColor = new Uint8ClampedArray(numColors * C);
  const activeChannels = [];
  for (let ci = 0; ci < numColors; ci++) {
    const px = firstPixel[ci];
    const act = [];
    for (let c = 0; c < C; c++) {
      const v = Math.max(0, Math.min(255, Math.floor(plates[c][px] * p.trap_tint + 0.5)));
      candByColor[ci * C + c] = v;
      if (v > 0) act.push(c);
    }
    activeChannels.push(Int32Array.from(act));
  }

  // 严格门控扩张：只写入 region_id(q) == dst
  const trapCand = new Uint8Array(C * n);
  const propose = (pix, ex) => {
    const x = pix % width;
    const y = (pix - x) / width;
    const dst = ex.dst;
    const cid = regions.regionColor[ex.src];
    const base = cid * C;
    const act = activeChannels[cid];
    if (act.length === 0) return;
    const offs = getDisc(ex.r);
    for (let k = 0; k < offs.length; k += 2) {
      const xx = x + offs[k];
      const yy = y + offs[k + 1];
      if (xx < 0 || xx >= width || yy < 0 || yy >= height) continue;
      const q = yy * width + xx;
      if (labels[q] !== dst) continue;
      for (let a = 0; a < act.length; a++) {
        const c = act[a];
        const v = candByColor[base + c];
        const idx = c * n + q;
        if (v > trapCand[idx]) trapCand[idx] = v;
      }
    }
  };

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const a = labels[i];
      if (x + 1 < width) {
        const b = labels[i + 1];
        if (a !== b) {
          const ea = expByRegion[a];
          if (ea) for (let k = 0; k < ea.length; k++) if (ea[k].dst === b) propose(i, ea[k]);
          const eb = expByRegion[b];
          if (eb) for (let k = 0; k < eb.length; k++) if (eb[k].dst === a) propose(i + 1, eb[k]);
        }
      }
      if (y + 1 < height) {
        const b = labels[i + width];
        if (a !== b) {
          const ea = expByRegion[a];
          if (ea) for (let k = 0; k < ea.length; k++) if (ea[k].dst === b) propose(i, ea[k]);
          const eb = expByRegion[b];
          if (eb) for (let k = 0; k < eb.length; k++) if (eb[k].dst === a) propose(i + width, eb[k]);
        }
      }
    }
  }
  const tExp = nowMs();

  // 合并 + TAC 保底 + 分离原墨/增量
  const outPlates = [];
  const trapPlates = [];
  for (let c = 0; c < C; c++) {
    outPlates.push(new Uint8Array(n));
    trapPlates.push(new Uint8Array(n));
  }
  const origSum = new Uint16Array(n);
  const deltaArr = new Uint8Array(C);
  const fracArr = new Float64Array(C);
  let trappedPixelCount = 0;
  let tacClampedPixels = 0;

  for (let i = 0; i < n; i++) {
    let sOrig = 0;
    for (let c = 0; c < C; c++) sOrig += plates[c][i];
    origSum[i] = sOrig;
    let sDelta = 0;
    for (let c = 0; c < C; c++) {
      const orig = plates[c][i];
      const cand = trapCand[c * n + i];
      const d = cand > orig ? cand - orig : 0;
      deltaArr[c] = d;
      sDelta += d;
    }
    if (sDelta === 0) {
      for (let c = 0; c < C; c++) outPlates[c][i] = plates[c][i];
      continue;
    }
    if (sOrig >= p.tac_limit) {
      // 原墨已满额：绝不削减原墨，也不新增陷印
      for (let c = 0; c < C; c++) outPlates[c][i] = plates[c][i];
      tacClampedPixels++;
      continue;
    }
    if (sOrig + sDelta <= p.tac_limit) {
      for (let c = 0; c < C; c++) {
        outPlates[c][i] = plates[c][i] + deltaArr[c];
        trapPlates[c][i] = deltaArr[c];
      }
      trappedPixelCount++;
      continue;
    }
    trappedPixelCount++;
    // 仅缩放新增陷印增量，原墨 orig_c 完全保留
    const budget = p.tac_limit - sOrig;
    const scale = budget / sDelta;
    let used = 0;
    const order = [];
    for (let c = 0; c < C; c++) {
      const d = deltaArr[c]; // 原始增量
      const fl = Math.floor(d * scale);
      deltaArr[c] = fl;
      used += fl;
      if (d > 0) {
        fracArr[c] = d * scale - fl;
        order.push(c);
      }
    }
    let rem = budget - used;
    order.sort((x, y) => fracArr[y] - fracArr[x] || x - y);
    for (let k = 0; k < rem && k < order.length; k++) deltaArr[order[k]]++;
    for (let c = 0; c < C; c++) {
      const v = deltaArr[c];
      outPlates[c][i] = plates[c][i] + v;
      trapPlates[c][i] = v;
    }
    tacClampedPixels++;
  }
  const tTac = nowMs();

  return {
    width, height, inks, params: p, sourceParams: model.sourceParams,
    labels, numRegions: R, regionSum, regionNd, regionColor: regions.regionColor, regionArea: regions.regionArea,
    isPaper, hasOpaque, colorId, tuples, firstPixel, numColors,
    origPlates: plates, outPlates, trapPlates, origSum,
    trappedPixelCount, tacClampedPixels, decisions, decisionCount,
    timings: { segment: tSeg - t0, decide: tDec - tSeg, expand: tExp - tDec, tac: tTac - tExp, total: tTac - t0 },
  };
}

// 安全内区独立偏移最坏漏白扫描（可分离最小值滤波，逐版独立）
export function scanWorstGaps(result, rawParams) {
  const t0 = nowMs();
  const width = result.width;
  const height = result.height;
  const C = result.inks.length;
  const p = normalizeParams(rawParams ?? result.params);
  const R = p.misreg_radius;
  const n = width * height;
  const out = result.outPlates;
  const origSum = result.origSum;
  const paperThr = p.paper_threshold;
  const gapThr = p.gap_threshold;

  const gaps = [];
  const heat = new Uint16Array(n).fill(65535); // 65535 = 不安全内区/纸白，不参与热图
  const safetyCriteria = "R <= x <= W-1-R 且 R <= y <= H-1-R 内原图非纸白像素";

  if (R === 0) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (origSum[i] < paperThr) continue;
        let total = 0;
        for (let c = 0; c < C; c++) total += out[c][i];
        heat[i] = total;
        if (total < gapThr) {
          const offsets = [];
          for (let c = 0; c < C; c++) offsets.push([0, 0]);
          gaps.push({ x, y, worst_total: total, offsets });
        }
      }
    }
    const t1 = nowMs();
    return finishGaps(gaps, t1 - t0, R, safetyCriteria, heat);
  }

  const totalMin = new Uint16Array(n);
  const offX = new Int8Array(C * n);
  const offY = new Int8Array(C * n);
  const rowMin = new Uint8Array(n);
  const rowDx = new Int8Array(n);

  for (let c = 0; c < C; c++) {
    const pl = out[c];
    // 横向：dx 由 -R 到 R 递增扫描，同值保留更小 dx
    for (let y = 0; y < height; y++) {
      const base = y * width;
      for (let x = 0; x < width; x++) {
        let best = 256, bdx = 0;
        for (let dx = -R; dx <= R; dx++) {
          const sx = x - dx;
          if (sx < 0 || sx >= width) continue;
          const v = pl[base + sx];
          if (v < best) { best = v; bdx = dx; }
        }
        rowMin[base + x] = best;
        rowDx[base + x] = bdx;
      }
    }
    // 纵向：dy in [-R,R]，比较 (min, dx, dy) 字典序
    for (let y = R; y <= height - 1 - R; y++) {
      for (let x = R; x <= width - 1 - R; x++) {
        let best = 256, bdx = 0, bdy = 0;
        for (let dy = -R; dy <= R; dy++) {
          const src = (y - dy) * width + x;
          const v = rowMin[src];
          const dx = rowDx[src];
          if (v < best || (v === best && (dx < bdx || (dx === bdx && dy < bdy)))) {
            best = v;
            bdx = dx;
            bdy = dy;
          }
        }
        const i = y * width + x;
        totalMin[i] += best;
        offX[c * n + i] = bdx;
        offY[c * n + i] = bdy;
      }
    }
  }

  for (let y = R; y <= height - 1 - R; y++) {
    for (let x = R; x <= width - 1 - R; x++) {
      const i = y * width + x;
      if (origSum[i] < paperThr) continue;
      const total = totalMin[i];
      heat[i] = total;
      if (total < gapThr) {
        const offsets = [];
        for (let c = 0; c < C; c++) offsets.push([offX[c * n + i], offY[c * n + i]]);
        gaps.push({ x, y, worst_total: total, offsets });
      }
    }
  }
  const t1 = nowMs();
  return finishGaps(gaps, t1 - t0, R, safetyCriteria, heat);
}

function finishGaps(gaps, elapsed, R, criteria, heat) {
  const worst = gaps.slice().sort((a, b) => a.worst_total - b.worst_total || a.y - b.y || a.x - b.x);
  return {
    misreg_radius: R,
    gapPixelCount: gaps.length,
    worstGaps: worst,
    worstTotals: heat,
    scanMs: elapsed,
    safetyCriteria: criteria,
  };
}

// 手工偏移下的漏白检查：按给定各版偏移采样 out_c(x - dx_c, y - dy_c)（越界取 0），
// 只统计安全内区（内缩 = max(misreg_radius, 各版最大偏移绝对值)）的原图非纸白像素。
export function manualGapScan(outPlates, offsets, width, height, params, origSum) {
  const t0 = nowMs();
  const C = outPlates.length;
  const p = normalizeParams(params);
  const gapThr = p.gap_threshold;
  const paperThr = p.paper_threshold;
  const n = width * height;
  let maxAbs = 0;
  for (let c = 0; c < C; c++) {
    const o = offsets?.[c];
    if (!o) continue;
    maxAbs = Math.max(maxAbs, Math.abs(o[0] | 0), Math.abs(o[1] | 0));
  }
  const inset = Math.max(p.misreg_radius, maxAbs);
  const heat = new Uint16Array(n).fill(65535);
  const gaps = [];
  if (inset > Math.floor(Math.min(width, height) / 2)) {
    return { inset, gapPixelCount: 0, gaps, heat, scanMs: nowMs() - t0, offsets };
  }
  for (let y = inset; y <= height - 1 - inset; y++) {
    for (let x = inset; x <= width - 1 - inset; x++) {
      const i = y * width + x;
      if (origSum[i] < paperThr) continue;
      let total = 0;
      for (let c = 0; c < C; c++) {
        const o = offsets?.[c] ?? [0, 0];
        const sx = x - o[0], sy = y - o[1];
        if (sx >= 0 && sx < width && sy >= 0 && sy < height) total += outPlates[c][sy * width + sx];
      }
      heat[i] = total;
      if (total < gapThr) gaps.push({ x, y, worst_total: total, offsets: offsets.map((o) => [o?.[0] ?? 0, o?.[1] ?? 0]) });
    }
  }
  return { inset, gapPixelCount: gaps.length, gaps: gaps.sort((a, b) => a.worst_total - b.worst_total || a.y - b.y || a.x - b.x), heat, scanMs: nowMs() - t0, offsets };
}

// 某像素的区域信息（供放大镜/检查器显示）
export function regionInfoAt(result, x, y) {
  if (x < 0 || y < 0 || x >= result.width || y >= result.height) return null;
  const i = y * result.width + x;
  const r = result.labels[i];
  return {
    region: r,
    color: Array.from(result.tuples[result.regionColor[r]]),
    sum: result.regionSum[r],
    nd: result.regionNd[r],
    isPaper: !!result.isPaper[r],
    hasOpaque: !!result.hasOpaque[r],
    area: result.regionArea[r],
  };
}

// 手工偏移采样（越界取 0）
export function shiftPlates(outPlates, offsets, width, height) {
  const C = outPlates.length;
  const n = width * height;
  const shifted = [];
  for (let c = 0; c < C; c++) {
    const src = outPlates[c];
    const dx = offsets?.[c]?.[0] ?? 0;
    const dy = offsets?.[c]?.[1] ?? 0;
    if (dx === 0 && dy === 0) { shifted.push(src); continue; }
    const dst = new Uint8Array(n);
    for (let y = 0; y < height; y++) {
      const sy = y - dy;
      if (sy < 0 || sy >= height) continue;
      const dstBase = y * width;
      const srcBase = sy * width;
      if (dx === 0) {
        dst.set(src.subarray(srcBase, srcBase + width), dstBase);
      } else {
        for (let x = 0; x < width; x++) {
          const sx = x - dx;
          if (sx < 0 || sx >= width) continue;
          dst[dstBase + x] = src[srcBase + sx];
        }
      }
    }
    shifted.push(dst);
  }
  return shifted;
}

// 减色合成（纸白底，油墨乘性近似）
export function compositeRGBA(plates, width, height, opts = {}) {
  const C = plates.length;
  const inks = opts.inks;
  const paper = opts.paper ?? [250, 247, 238];
  const n = width * height;
  const data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    let r = paper[0], g = paper[1], b = paper[2];
    for (let c = 0; c < C; c++) {
      const v = plates[c][i];
      if (!v) continue;
      const rgb = inks[c].rgb;
      const f = v / 255.0;
      r -= f * (255 - rgb[0]);
      g -= f * (255 - rgb[1]);
      b -= f * (255 - rgb[2]);
    }
    const o = i * 4;
    data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
  }
  return data;
}

// 导出审计 JSON（spec §5）
export function exportAuditJSON(result, scan) {
  return {
    width: result.width,
    height: result.height,
    params: result.params,
    inks: result.inks,
    trapped_pixel_count: result.trappedPixelCount,
    gap_pixel_count: scan.gapPixelCount,
    out_plates: result.outPlates.map((pl) => ({ encoding: "base64_u8", data: bytesToBase64(pl) })),
    trap_delta_plates: result.trapPlates.map((pl) => ({ encoding: "base64_u8", data: bytesToBase64(pl) })),
    worst_gaps: scan.worstGaps.map((g) => ({ x: g.x, y: g.y, worst_total: g.worst_total, offsets: g.offsets })),
    scan: {
      misreg_radius: scan.misreg_radius,
      gap_threshold: result.params.gap_threshold,
      safety_inset: scan.misreg_radius,
      safety_criteria: scan.safetyCriteria,
      scan_ms: round4(scan.scanMs),
    },
    engine_timings_ms: { ...roundObj(result.timings), scan: round4(scan.scanMs) },
  };
}

export function exportTrapJSON(result, scan) {
  const MAX_DEC = 20000;
  const dec = [];
  for (const d of result.decisions) {
    if (dec.length >= MAX_DEC) break;
    dec.push({
      a: d.a, b: d.b, kind: d.kind,
      nd_a: round6(d.nd_a), nd_b: round6(d.nd_b),
      max_channel_diff: d.diff,
      expansions: d.expansions.map((e) => ({ src: e.src, dst: e.dst, radius: e.r })),
    });
  }
  const trappedByRegion = new Uint32Array(result.numRegions);
  for (let i = 0; i < result.width * result.height; i++) {
    const rid = result.labels[i];
    for (let c = 0; c < result.inks.length; c++) {
      if (result.trapPlates[c][i]) { trappedByRegion[rid]++; break; }
    }
  }
  const C = result.inks.length;
  const regionStats = [];
  for (let r = 0; r < result.numRegions; r++) {
    const px = result.firstPixel[result.regionColor[r]];
    const cyan = [];
    for (let c = 0; c < C; c++) cyan.push(result.origPlates[c][px]);
    regionStats.push({
      region: r,
      color: cyan,
      pixel_count: result.regionArea[r],
      sum: result.regionSum[r],
      nd: round6(result.regionNd[r]),
      is_paper: !!result.isPaper[r],
      has_opaque: !!result.hasOpaque[r],
      trapped_pixels: trappedByRegion[r],
    });
  }
  return {
    width: result.width,
    height: result.height,
    params: result.params,
    ink_count: C,
    region_count: result.numRegions,
    trapped_pixel_count: result.trappedPixelCount,
    tac_clamped_pixel_count: result.tacClampedPixels,
    decision_count: result.decisionCount ?? result.decisions.length,
    decisions_truncated: (result.decisionCount ?? result.decisions.length) > MAX_DEC,
    decisions: dec,
    region_stats: regionStats,
    gap_pixel_count: scan?.gapPixelCount ?? 0,
    engine_timings_ms: { ...roundObj(result.timings), scan: round4(scan?.scanMs ?? 0) },
  };
}

function round6(v) { return Math.round(v * 1e6) / 1e6; }
function round4(v) { return Math.round(v * 1e4) / 1e4; }
function roundObj(o) { const r = {}; for (const k of Object.keys(o)) r[k] = round4(o[k]); return r; }

function nowMs() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Number(process.hrtime.bigint()) / 1e6;
}

export const ENGINE_META = {
  name: "多色版自动陷印与错位漏白校样引擎",
  version: "1.0.0",
  note: "全部算法自实现，未使用现成印前分色库",
};
