// 端到端管线：FontDoc + 文本 + 编辑 → 布局 / 覆盖网格 / RGBA 图像 / 报告数据
import { expandGlyph } from './glyf.js';
import { layoutText } from './layout.js';
import {
  segmentsFromExpanded, rasterGlyphRegion, buildChannelCoverages, compositeLinear,
} from './raster.js';

/**
 * 逐字形精确光栅化并 blit 到整幅 K 倍覆盖网格。
 * 每个字形内部使用非零绕数解析面积积分（复合展开、镜像绕向修正均已在 expandGlyph 完成）；
 * 字形网格对齐到全局 K 子列边界与整数行，合并为整文覆盖 s。
 */
export function rasterizeTextCoverage(doc, layout, compositeEdits = {}, K = 3, flatTol = 0.0015) {
  const W = layout.width, H = layout.height;
  const CW = W * K;
  const cov = new Float64Array(CW * H);
  const cache = new Map();
  let totalSegs = 0;
  let glyphRasterMs = 0;

  const editKey = JSON.stringify(compositeEdits || {});
  for (const p of layout.placements) {
    const ck = `${p.gid}|${editKey}`;
    let exp = cache.get(ck);
    if (!exp) { exp = expandGlyph(doc, p.gid, compositeEdits); cache.set(ck, exp); }
    if (exp.empty || !exp.contours.length) continue;
    const segs = segmentsFromExpanded(exp, p.scale, p.x_px, p.y_px, flatTol);
    totalSegs += segs.length;
    const t0 = performanceNow();
    const region = rasterGlyphRegion(segs, K);
    glyphRasterMs += performanceNow() - t0;
    if (!region) continue;
    const { cov: lc, col0, row0, cols, rows } = region;
    // blit（裁剪到画布）
    for (let r = 0; r < rows; r++) {
      const gr = row0 + r;
      if (gr < 0 || gr >= H) continue;
      const srcBase = r * cols;
      const dstBase = gr * CW;
      for (let l = 0; l < cols; l++) {
        const gc = col0 + l;
        if (gc < 0 || gc >= CW) continue;
        cov[dstBase + gc] += lc[srcBase + l];
      }
    }
  }
  for (let i = 0; i < cov.length; i++) if (cov[i] > 1) cov[i] = 1;
  return { cov, totalSegs, glyphRasterMs, expandedCacheSize: cache.size };
}

function performanceNow() {
  return (globalThis.performance && globalThis.performance.now) ? globalThis.performance.now() : Date.now();
}

/**
 * 完整渲染：布局 + 覆盖 + LCD 滤波 + 线性光合成。
 * opts: { pxSize,width,height,kernMode,mode:'gray'|'rgb'|'bgr',fg:[r,g,b],bg:[r,g,b],
 *         compositeEdits, text, cmap, model, lineHeightFactor, flatTol }
 */
export function renderDocument(doc, cmap, model, opts) {
  const tLayout0 = performanceNow();
  const layout = layoutText(doc, opts.text || '', cmap, model, opts);
  const tLayout = performanceNow() - tLayout0;

  const K = opts.mode === 'gray' ? 1 : 3;
  const tR0 = performanceNow();
  const rc = rasterizeTextCoverage(doc, layout, opts.compositeEdits || {}, K, opts.flatTol ?? 0.0015);
  const tRaster = performanceNow() - tR0;

  const tF0 = performanceNow();
  const chan = buildChannelCoverages(rc.cov, layout.width, layout.height, K, opts.mode || 'rgb');
  const image = compositeLinear(chan, layout.width, layout.height, opts.fg || [24, 28, 38], opts.bg || [255, 255, 255]);
  const tFilter = performanceNow() - tF0;

  return {
    layout, cov: rc.cov, chan, image, K,
    timings: { layout: tLayout, raster: tRaster, filterComposite: tFilter, total: tLayout + tRaster + tFilter, segments: rc.totalSegs },
  };
}

/**
 * 单字形检查渲染：把指定 gid 适配到 W×H 画布（可带编辑），返回与 renderDocument 同构的结果
 * 外加供轮廓绘制用的变换参数。mode 固定灰度覆盖 + 透明/指定底色。
 */
export function renderGlyphInspector(doc, gid, compositeEdits, opts = {}) {
  const W = opts.width || 320, H = opts.height || 320;
  const K = opts.K || 1;
  const exp = expandGlyph(doc, gid, compositeEdits || {});
  if (exp.empty) {
    const cov = new Float64Array(W * H * K);
    return { exp, cov, chan: { r: new Float32Array(W * H), g: new Float32Array(W * H), b: new Float32Array(W * H) }, image: compositeLinear({ r: new Float32Array(W*H), g: new Float32Array(W*H), b: new Float32Array(W*H) }, W, H, opts.fg || [24,28,38], opts.bg || [255,255,255]), transform: null };
  }
  const bb = exp.bbox;
  const pad = opts.padding ?? 24;
  const bw = Math.max(1, bb.xMax - bb.xMin), bh = Math.max(1, bb.yMax - bb.yMin);
  const q = Math.min((W - 2 * pad) / bw, (H - 2 * pad) / bh);
  const cx = W / 2, cy = H / 2;
  const ox = cx - ((bb.xMin + bb.xMax) / 2) * q;
  const oy = cy + ((bb.yMin + bb.yMax) / 2) * q; // Y=oy-fy*q，使字体中心映射到 cy
  const segs = segmentsFromExpanded(exp, q, ox, oy, opts.flatTol ?? 0.0008);
  const region = rasterGlyphRegion(segs, K);
  const cov = new Float64Array(W * K * H);
  if (region) {
    const { cov: lc, col0, row0, cols, rows } = region;
    const CW = W * K;
    for (let r = 0; r < rows; r++) {
      const gr = row0 + r; if (gr < 0 || gr >= H) continue;
      for (let l = 0; l < cols; l++) {
        const gc = col0 + l; if (gc < 0 || gc >= CW) continue;
        cov[gr * CW + gc] = lc[r * cols + l];
      }
    }
  }
  const mode = opts.mode || 'gray';
  const chan = buildChannelCoverages(cov, W, H, K, mode);
  const image = compositeLinear(chan, W, H, opts.fg || [30, 34, 48], opts.bg || [248, 250, 252]);
  return { exp, cov, chan, image, K, transform: { q, ox, oy, W, H } };
}

/** 把覆盖网格量化为可哈希/可对比的字节（Float64 → 原始字节） */
export function coverageBytes(cov) {
  return new Uint8Array(cov.buffer, cov.byteOffset, cov.byteLength);
}
