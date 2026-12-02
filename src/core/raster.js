// 精确解析覆盖光栅化：
//  - 非零绕数规则（按有向边穿越累积 winding，winding != 0 即覆盖）
//  - 每行像素条带内对线性化边做解析面积积分（条带在顶点 y 与边交点处细分）
//  - 二次贝塞尔自适应展平到远小于 1/512 的公差
//  - 3x RGB/BGR 子列覆盖 + [1/9,2/9,3/9,2/9,1/9] 5 抽头水平滤波
//  - IEC 61966-2-1 sRGB 线性光合成
// 全部为自有实现，不使用任何浏览器文字绘制接口或第三方光栅库。

/**
 * 自适应展平二次贝塞尔为直线段（设备像素坐标）。
 * @param {number} tol 允许的曲线到弦的最大偏离（矢高），px；
 *   二次曲线相对弦线的垂直坐标峰值为控制点垂距的一半，故用 sag = dist/2 判据。
 */
export function flattenQuad(a, c, b, tol = 0.0015, depth = 0, out = []) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len = Math.hypot(dx, dy) || 1e-12;
  const dist = Math.abs((c[0] - a[0]) * dy - (c[1] - a[1]) * dx) / len;
  const sag = dist * 0.5; // 二次贝塞尔相对弦的最大垂直偏离 ≈ |cy|/2
  if (sag <= tol || depth >= 12) {
    out.push([a[0], a[1], b[0], b[1]]);
    return out;
  }
  const m01 = [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2];
  const m12 = [(c[0] + b[0]) / 2, (c[1] + b[1]) / 2];
  const m = [(m01[0] + m12[0]) / 2, (m01[1] + m12[1]) / 2];
  flattenQuad(a, m01, m, tol, depth + 1, out);
  flattenQuad(m, m12, b, tol, depth + 1, out);
  return out;
}

/**
 * 把展开后的字体单位轮廓变换到设备像素坐标并展平。
 * 变换（y 向下）：X = ox + fx*q ; Y = oy - fy*q（oy 为基线 y）
 * 返回扁平段数组 [{x0,y0,x1,y1}]，方向保持轮廓顺序（含镜像翻转后的顺序）。
 */
export function segmentsFromExpanded(expanded, q, ox, oy, tol = 0.002) {
  const segs = [];
  const T = p => [ox + p[0] * q, oy - p[1] * q];
  for (const contour of expanded.contours) {
    for (const s of contour) {
      const a = T(s.a), b = T(s.b);
      if (s.c) {
        const c = T(s.c);
        const flat = flattenQuad(a, c, b, tol);
        for (const [x0, y0, x1, y1] of flat) segs.push({ x0, y0, x1, y1 });
      } else {
        segs.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1] });
      }
    }
  }
  return segs;
}

/**
 * 核心：对一个对齐到子列网格的矩形区域计算解析覆盖率。
 * @param {Array} segments 设备坐标有向直线段
 * @param {Object} region {x0,y0,cols,rows,K}
 *   x0,y0 区域左上角设备坐标；cols=水平子列数（=像素宽*K）；rows=像素行数；
 *   每个子列宽 1/K，每行高 1；子列 l 覆盖 x∈[x0+l/K, x0+(l+1)/K]，行 r 覆盖 y∈[y0+r,y0+r+1]
 * @returns {Float64Array} 长度 cols*rows，值为单元内覆盖面积占比
 */
export function coverageRegion(segments, region) {
  const { x0, y0, cols, rows, K } = region;
  const cov = new Float64Array(cols * rows);
  if (!segments.length || cols <= 0 || rows <= 0) return cov;

  // 按行桶收集与条带相交的段
  const buckets = new Array(rows);
  for (let r = 0; r < rows; r++) buckets[r] = [];
  for (const s of segments) {
    const yLo = Math.min(s.y0, s.y1), yHi = Math.max(s.y0, s.y1);
    if (yHi <= y0 || yLo >= y0 + rows) continue;
    const r0 = Math.max(0, Math.floor(yLo - y0));
    const r1 = Math.min(rows - 1, Math.ceil(yHi - y0) - 1);
    for (let r = r0; r <= r1; r++) buckets[r].push(s);
  }

  for (let r = 0; r < rows; r++) {
    const yT = y0 + r, yB = yT + 1;
    const edges = [];
    for (const s of buckets[r]) {
      if (s.y0 === s.y1) continue; // 水平边不参与水平扫描穿越
      const lo = Math.max(yT, Math.min(s.y0, s.y1));
      const hi = Math.min(yB, Math.max(s.y0, s.y1));
      if (hi - lo <= 1e-12) continue;
      const dy = s.y1 - s.y0;
      const dx = s.x1 - s.x0;
      edges.push({
        id: edges.length,
        d: s.y1 > s.y0 ? 1 : -1, // y 向下坐标系中的有向穿越符号
        lo, hi,
        xAt: y => s.x0 + (dx * (y - s.y0)) / dy,
      });
    }
    if (edges.length < 2) continue;

    // 条带内的 y 断点：段端点（顶点）
    const breaks = [yT, yB];
    // 端点 y 已体现在各段自身；用段的实际端点判断
    for (const s of buckets[r]) {
      const yLo = Math.min(s.y0, s.y1), yHi = Math.max(s.y0, s.y1);
      if (yLo > yT + 1e-12 && yLo < yB - 1e-12) breaks.push(yLo);
      if (yHi > yT + 1e-12 && yHi < yB - 1e-12) breaks.push(yHi);
    }
    breaks.sort((a, b) => a - b);
    const ub = [];
    for (const b of breaks) if (!ub.length || b - ub[ub.length - 1] > 1e-10) ub.push(b);

    for (let b = 0; b < ub.length - 1; b++) {
      integrateBand(edges, ub[b], ub[b + 1], r, x0, cols, K, cov, 0);
    }
  }
  for (let i = 0; i < cov.length; i++) { if (cov[i] < 0) cov[i] = 0; else if (cov[i] > 1) cov[i] = 1; }
  return cov;
}

function integrateBand(allEdges, ba, bb, row, x0, cols, K, cov, depth) {
  const L = bb - ba;
  if (L <= 1e-12) return;
  const EPS = 1e-9;
  // 只保留 y 覆盖整个当前微条带的边（顶点断点细分后，带外段不得外推参与穿越）
  const active = allEdges.filter(e => e.lo <= ba + EPS && e.hi >= bb - EPS);
  if (active.length < 2) return;
  // 在带内取近端点探针排序，避免两条边在带首共享顶点时 x 完全相等、
  // 按 id 平局排序导致穿越顺序反转（孔楔形被吞，g2 孔顶点 case）。
  const yA = ba + L * 1e-4;
  const yB = bb - L * 1e-4;
  const xa = new Map(), xb = new Map();
  for (const e of active) { xa.set(e.id, e.xAt(yA)); xb.set(e.id, e.xAt(yB)); }
  const orderA = [...active].sort((p, q) => xa.get(p.id) - xa.get(q.id) || p.id - q.id);
  const orderB = [...active].sort((p, q) => xb.get(p.id) - xb.get(q.id) || p.id - q.id);
  let stable = orderA.length === orderB.length;
  if (stable) for (let i = 0; i < orderA.length; i++) if (orderA[i].id !== orderB[i].id) { stable = false; break; }

  if (!stable && depth < 10) {
    // 带内存在边穿越（不同轮廓相交）：求所有交点 y 并细分后重算
    const splits = [ba, bb];
    const x0a = new Map(), x0b = new Map(), slope = new Map();
    for (const e of active) {
      x0a.set(e.id, e.xAt(ba)); x0b.set(e.id, e.xAt(bb));
      slope.set(e.id, (x0b.get(e.id) - x0a.get(e.id)) / L);
    }
    for (let i = 0; i < active.length; i++) {
      for (let k = i + 1; k < active.length; k++) {
        const e1 = active[i], e2 = active[k];
        const da = x0a.get(e1.id) - x0a.get(e2.id);
        const dv = slope.get(e1.id) - slope.get(e2.id);
        if (Math.abs(dv) < 1e-15) continue;
        const t = -da / dv; // y = ba + t
        if (t > 1e-9 && t < L - 1e-9) splits.push(ba + t);
      }
    }
    splits.sort((a, b) => a - b);
    const us = [];
    for (const s of splits) if (!us.length || s - us[us.length - 1] > 1e-10) us.push(s);
    if (us.length > 2) {
      for (let i = 0; i < us.length - 1; i++) integrateBand(allEdges, us[i], us[i + 1], row, x0, cols, K, cov, depth + 1);
      return;
    }
    // 交点都在带端点（顶点重合）：探针序已给出正确顺序，继续用 orderA 积分
  }

  // 顺序稳定（或交点位于带端点）：按探针处排序做非零绕数游走，求填充区间（winding != 0）
  let cum = 0;
  let left = null;
  for (const cr of orderA) {
    const before = cum;
    cum += cr.d;
    if (before === 0 && cum !== 0) left = cr;
    else if (before !== 0 && cum === 0 && left) {
      emitInterval(left, cr, ba, bb, row, x0, cols, K, cov);
      left = null;
    }
  }
}

/** 把一个线性移动的填充区间 [eL(y), eR(y)] 对各子列单元的面积积分累加进 cov */
function emitInterval(eL, eR, ya, yb, row, x0, cols, K, cov) {
  const L = yb - ya;
  const lA = eL.xAt(ya), lB = eL.xAt(yb);
  const rA = eR.xAt(ya), rB = eR.xAt(yb);
  const xLo = Math.min(lA, lB, rA, rB);
  const xHi = Math.max(lA, lB, rA, rB);
  const invW = K; // 每子列宽 1/K
  let k0 = Math.floor((xLo - x0) * invW);
  let k1 = Math.floor((xHi - x0) * invW);
  if (k0 < 0) k0 = 0;
  if (k1 > cols - 1) k1 = cols - 1;
  if (k0 > k1) return;

  const xAt = (e, y) => e.xAt(y);
  const overlapAt = (y, xl, xr) => {
    const l = xAt(eL, y), r = xAt(eR, y);
    const o = Math.min(r, xr) - Math.max(l, xl);
    return o > 0 ? o : 0;
  };

  for (let k = k0; k <= k1; k++) {
    const xl = x0 + k / K;
    const xr = x0 + (k + 1) / K;
    // 收集区间端点线与列边界相交的 y 断点
    const ys = [ya, yb];
    const addRoot = (xA, xB, target) => {
      const v = (xB - xA) / L;
      if (Math.abs(v) < 1e-15) return;
      const t = (target - xA) / v;
      if (t > 1e-12 && t < L - 1e-12) ys.push(ya + t);
    };
    addRoot(lA, lB, xl); addRoot(lA, lB, xr);
    addRoot(rA, rB, xl); addRoot(rA, rB, xr);
    ys.sort((a, b) => a - b);
    const uy = [];
    for (const y of ys) if (!uy.length || y - uy[uy.length - 1] > 1e-11) uy.push(y);
    let area = 0;
    for (let i = 0; i < uy.length - 1; i++) {
      const a = uy[i], b = uy[i + 1];
      const oa = overlapAt(a, xl, xr), ob = overlapAt(b, xl, xr);
      area += (oa + ob) * 0.5 * (b - a); // 分段线性 → 梯形精确积分
    }
    // 单元面积 = (1/K)*1；覆盖率 = 积分面积 / 单元面积 = area*K
    cov[row * cols + k] += area * K;
  }
}

/** 整幅文本汤的覆盖栅格（全局坐标，K=1 灰度 / K=3 LCD） */
export function rasterCoverageSoup(segments, width, height, K) {
  return coverageRegion(segments, { x0: 0, y0: 0, cols: width * K, rows: height, K });
}

/**
 * 单个字形渲染到对齐网格并返回局部覆盖（供检查器/逐字形 blit）。
 * 网格原点对齐到全局 K 子列边界与整数行。
 */
export function rasterGlyphRegion(segments, K) {
  if (!segments.length) return null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of segments) {
    if (s.x0 < minX) minX = s.x0; if (s.x1 < minX) minX = s.x1;
    if (s.x0 > maxX) maxX = s.x0; if (s.x1 > maxX) maxX = s.x1;
    if (s.y0 < minY) minY = s.y0; if (s.y1 < minY) minY = s.y1;
    if (s.y0 > maxY) maxY = s.y0; if (s.y1 > maxY) maxY = s.y1;
  }
  const col0 = Math.floor(minX * K);
  const row0 = Math.floor(minY);
  const cols = Math.max(1, Math.ceil(maxX * K) - col0);
  const rows = Math.max(1, Math.ceil(maxY) - row0);
  const x0 = col0 / K;
  const y0 = row0;
  const cov = coverageRegion(segments, { x0, y0, cols, rows, K });
  return { cov, col0, row0, cols, rows, x0, y0 };
}

const KERNEL = [1 / 9, 2 / 9, 3 / 9, 2 / 9, 1 / 9];

/**
 * 由 K 倍水平分辨率覆盖网格生成每像素 R/G/B 通道覆盖率。
 * mode: 'gray' | 'rgb' | 'bgr'
 * 返回 { r,g,b: Float32Array(width*height) }
 */
export function buildChannelCoverages(cov, width, height, K, mode) {
  const n = width * height;
  const r = new Float32Array(n), g = new Float32Array(n), b = new Float32Array(n);
  if (mode === 'gray' || K === 1) {
    for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
      const c = Math.min(1, Math.max(0, cov[j * width + i]));
      r[j * width + i] = c; g[j * width + i] = c; b[j * width + i] = c;
    }
    return { r, g, b };
  }
  const CW = width * 3;
  const filtered = new Float64Array(CW * height);
  for (let j = 0; j < height; j++) {
    const rowBase = j * CW;
    const covRow = j * CW;
    for (let k = 0; k < CW; k++) {
      let v = 0;
      for (let t = -2; t <= 2; t++) {
        const q = k + t;
        if (q < 0 || q >= CW) continue; // 边界外补 0
        v += KERNEL[t + 2] * cov[covRow + q];
      }
      filtered[rowBase + k] = v;
    }
    for (let i = 0; i < width; i++) {
      const f0 = filtered[rowBase + 3 * i];
      const f1 = filtered[rowBase + 3 * i + 1];
      const f2 = filtered[rowBase + 3 * i + 2];
      const idx = j * width + i;
      if (mode === 'bgr') { r[idx] = f2; g[idx] = f1; b[idx] = f0; }
      else { r[idx] = f0; g[idx] = f1; b[idx] = f2; }
    }
  }
  return { r, g, b };
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
// sRGB 编码 LUT（线性光 12bit 量化 → 8 位），避免每像素 Math.pow
const ENCODE_LUT_BITS = 12;
const ENCODE_LUT_N = 1 << ENCODE_LUT_BITS;
let encodeLUT = null;
function linearToSrgb8(v) {
  if (v <= 0) return 0;
  if (v >= 1) return 255;
  if (!encodeLUT) {
    encodeLUT = new Uint8Array(ENCODE_LUT_N + 1);
    for (let i = 0; i <= ENCODE_LUT_N; i++) {
      const x = i / ENCODE_LUT_N;
      const s = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
      encodeLUT[i] = Math.round(Math.max(0, Math.min(1, s)) * 255);
    }
  }
  return encodeLUT[Math.round(v * ENCODE_LUT_N)];
}

/**
 * 线性光 alpha 合成并输出 8 位 RGBA（自己写像素，不经过浏览器文字接口）。
 * @param {Object} chan {r,g,b} 覆盖率 0..1
 * @param {[number,number,number]} fg 前景 sRGB 0..255
 * @param {[number,number,number]} bg 背景 sRGB 0..255
 */
export function compositeLinear(chan, width, height, fg = [20, 24, 32], bg = [255, 255, 255]) {
  const out = new Uint8ClampedArray(width * height * 4);
  const fgLin = fg.map(v => srgbToLinear(v / 255));
  const bgLin = bg.map(v => srgbToLinear(v / 255));
  const cr = chan.r, cg = chan.g, cb = chan.b;
  for (let p = 0; p < width * height; p++) {
    let cov = cr[p]; if (cov < 0) cov = 0; else if (cov > 1) cov = 1;
    out[p * 4] = linearToSrgb8(fgLin[0] * cov + bgLin[0] * (1 - cov));
    cov = cg[p]; if (cov < 0) cov = 0; else if (cov > 1) cov = 1;
    out[p * 4 + 1] = linearToSrgb8(fgLin[1] * cov + bgLin[1] * (1 - cov));
    cov = cb[p]; if (cov < 0) cov = 0; else if (cov > 1) cov = 1;
    out[p * 4 + 2] = linearToSrgb8(fgLin[2] * cov + bgLin[2] * (1 - cov));
    out[p * 4 + 3] = 255;
  }
  return { data: out, width, height };
}

/** 便捷：从覆盖网格直接产出 RGBA ImageData 可用的 Uint8ClampedArray */
export function renderCoverageToRGBA(cov, width, height, K, mode, fg, bg) {
  const chan = buildChannelCoverages(cov, width, height, K, mode);
  return compositeLinear(chan, width, height, fg, bg);
}
