// 看版台渲染：合成/分版/增量/漏白热图 + 放大镜 + 十字光标
import { compositeRGBA, manualGapScan } from '../engine.js';

const PAPER = [246, 243, 232];

export function inkRGBA(ink) {
  return `rgb(${ink.rgb[0]},${ink.rgb[1]},${ink.rgb[2]})`;
}

// 合成图：减色近似（保留纸白即画布背景）
export function buildCompositeCanvas(plates, width, height, inks) {
  const data = compositeRGBA(plates, width, height, { inks, paper: PAPER });
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

// 该版以自身油墨色铺在纸白上（分版检视）
export function buildInkPlateCanvas(plate, width, height, ink) {
  const data = new Uint8ClampedArray(width * height * 4);
  const rgb = ink.rgb;
  for (let i = 0; i < width * height; i++) {
    const v = plate[i] / 255;
    const o = i * 4;
    data[o] = PAPER[0] + (rgb[0] - PAPER[0]) * v;
    data[o + 1] = PAPER[1] + (rgb[1] - PAPER[1]) * v;
    data[o + 2] = PAPER[2] + (rgb[2] - PAPER[2]) * v;
    data[o + 3] = 255;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

// 陷印增量图：原合成压暗，增量以青色叠加，TAC 缩减边缘用琥珀
export function buildDeltaCanvas(result) {
  const { width, height, inks, origPlates, outPlates, trapPlates } = result;
  const data = compositeRGBA(origPlates, width, height, { inks, paper: PAPER });
  const n = width * height;
  // 合成后的增量图：把陷印增量本身画成青色，原有墨压成底灰
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    let sumTrap = 0, sumOrig = 0;
    for (let c = 0; c < inks.length; c++) {
      sumTrap += trapPlates[c][i];
      sumOrig += origPlates[c][i];
    }
    if (sumTrap > 0) {
      const t = Math.min(1, sumTrap / 320);
      data[o] = 210 - 170 * t;
      data[o + 1] = 232 - 60 * t;
      data[o + 2] = 238 - 20 * t;
      data[o + 3] = 255;
    } else {
      const g = 248 - Math.min(210, sumOrig * 0.55);
      data[o] = g; data[o + 1] = g + 2; data[o + 2] = g + 3; data[o + 3] = 255;
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

// 漏白热图：总墨量 -> 冷灰(安全) -> 琥珀 -> 品红(漏白)
export function buildHeatCanvas(result, scan, params) {
  const { width, height } = result;
  const n = width * height;
  const data = new Uint8ClampedArray(n * 4);
  const h = scan.worstTotals;
  const gapThr = params.gap_threshold;
  const paperThr = params.paper_threshold;
  const scale = Math.max(gapThr * 3, 60);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const t = h[i];
    if (t === 65535) {
      // 安全内区外 / 纸白
      data[o] = 225; data[o + 1] = 229; data[o + 2] = 231; data[o + 3] = 255;
      const paperish = result.origSum[i] < paperThr;
      if (paperish) { data[o] = 241; data[o + 1] = 239; data[o + 2] = 231; }
      continue;
    }
    const r = t / scale;
    if (t < gapThr) {
      data[o] = 214; data[o + 1] = 34; data[o + 2] = 84;
    } else if (t < gapThr * 2) {
      const k = (t - gapThr) / gapThr;
      data[o] = 196 + 24 * k; data[o + 1] = 88 + 40 * k; data[o + 2] = 40 + 20 * k;
    } else {
      const k = Math.min(1, (t - gapThr * 2) / scale);
      data[o] = 200 - 10 * k; data[o + 1] = 214 - 8 * k; data[o + 2] = 224 - 6 * k;
    }
    data[o + 3] = 255;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

// 画布：缩放 + 平移 + 最近邻，画网格与标尺，以及安全内区框
export function drawStage(ctx, view, imageCanvas, opts) {
  const { width, height } = view.cssSize;
  const dpr = opts.dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const zoom = view.zoom;
  const ox = view.ox, oy = view.oy;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(imageCanvas, ox, oy, view.imgW * zoom, view.imgH * zoom);

  // 安全内区虚线框
  if (opts.inset != null && opts.inset > 0) {
    const inset = opts.inset * zoom;
    const x = ox + inset, y = oy + inset;
    const w = (view.imgW - opts.inset * 2) * zoom;
    const h = (view.imgH - opts.inset * 2) * zoom;
    if (w > 0 && h > 0) {
      ctx.save();
      ctx.setLineDash([vpx(4), vpx(4)]);
      ctx.strokeStyle = 'rgba(8,122,151,0.55)';
      ctx.lineWidth = px(1);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }
  }

  // 像素网格：只在放大到足够看清单像素时出现，保持极淡
  if (zoom >= 8) {
    ctx.save();
    ctx.strokeStyle = 'rgba(90,105,112,0.16)';
    ctx.lineWidth = px(1);
    ctx.beginPath();
    for (let x = ox; x <= ox + view.imgW * zoom + 0.5; x += zoom) { ctx.moveTo(x, oy); ctx.lineTo(x, oy + view.imgH * zoom); }
    for (let y = oy; y <= oy + view.imgH * zoom + 0.5; y += zoom) { ctx.moveTo(ox, y); ctx.lineTo(ox + view.imgW * zoom, y); }
    ctx.stroke();
    ctx.restore();
  }

  // 画布边框
  ctx.save();
  ctx.strokeStyle = 'rgba(40,52,58,0.55)';
  ctx.lineWidth = px(1);
  ctx.strokeRect(ox - 0.5, oy - 0.5, view.imgW * zoom + 1, view.imgH * zoom + 1);
  ctx.restore();
}

// 十字光标 3px 3px 的像素格标记
export function drawCursor(ctx, view, cx, cy, opts) {
  const zoom = view.zoom;
  const x = view.ox + cx * zoom, y = view.oy + cy * zoom;
  if (x < view.ox - zoom || y < view.oy - zoom) return;
  if (x > view.ox + view.imgW * zoom || y > view.oy + view.imgH * zoom) return;
  const len = Math.max(view.cssSize.width, view.cssSize.height) * 2;
  ctx.save();
  ctx.strokeStyle = opts.locked ? 'rgba(200,40,90,0.9)' : 'rgba(8,122,151,0.85)';
  ctx.lineWidth = px(1);
  ctx.setLineDash([vpx(3), vpx(3)]);
  ctx.beginPath();
  ctx.moveTo(0, y + zoom / 2); ctx.lineTo(view.cssSize.width, y + zoom / 2);
  ctx.moveTo(x + zoom / 2, 0); ctx.lineTo(x + zoom / 2, view.cssSize.height);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = opts.locked ? 'rgba(200,40,90,0.9)' : 'rgba(8,122,151,0.9)';
  ctx.lineWidth = px(2);
  ctx.strokeRect(x - 1, y - 1, zoom + 2, zoom + 2);
  ctx.restore();
}

// 选中漏白点标记
export function drawGapMark(ctx, view, gx, gy) {
  const zoom = view.zoom;
  if (zoom < 1) return;
  const x = view.ox + gx * zoom, y = view.oy + gy * zoom;
  const s = Math.max(zoom, 6);
  ctx.save();
  ctx.strokeStyle = 'rgba(194,42,85,1)';
  ctx.lineWidth = px(2);
  ctx.beginPath();
  ctx.arc(x + zoom / 2, y + zoom / 2, s * 0.8 + px(3), 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

// 放大镜：以 (cx,cy) 为中心，像素放大 N 倍画在方形画布
export function drawLoupe(canvas, sourceCanvas, width, height, cx, cy, opts = {}) {
  const ctx = canvas.getContext('2d');
  const cw = canvas.width, ch = canvas.height;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, cw, ch);
  const cell = opts.cell || 1; // 每像素显示尺寸（dpr 后的物理像素）
  const cells = Math.max(3, Math.floor(Math.min(cw, ch) / cell));
  const half = Math.floor(cells / 2);
  const sx = cx - half, sy = cy - half;
  // 超出画布区域画成空格底
  ctx.fillStyle = 'rgba(210,215,218,1)';
  ctx.fillRect(0, 0, cw, ch);
  const cropX = Math.max(0, sx), cropY = Math.max(0, sy);
  const cropW = Math.min(width, sx + cells) - cropX;
  const cropH = Math.min(height, sy + cells) - cropY;
  if (cropW > 0 && cropH > 0) {
    ctx.drawImage(sourceCanvas, cropX, cropY, cropW, cropH,
      (cropX - sx) * cell, (cropY - sy) * cell, cropW * cell, cropH * cell);
  }
  // 中心十字
  const centerCell = (half) * cell;
  ctx.save();
  ctx.strokeStyle = 'rgba(8,122,151,0.9)';
  ctx.lineWidth = 1;
  ctx.strokeRect(centerCell, centerCell, cell, cell);
  ctx.beginPath();
  ctx.moveTo(0, centerCell + cell / 2); ctx.lineTo(cw, centerCell + cell / 2);
  ctx.moveTo(centerCell + cell / 2, 0); ctx.lineTo(centerCell + cell / 2, ch);
  ctx.globalAlpha = 0.35;
  ctx.stroke();
  ctx.restore();
  // 网格
  if (cell >= 6) {
    ctx.save();
    ctx.globalAlpha = 0.2;
    ctx.strokeStyle = '#000';
    ctx.beginPath();
    for (let k = 0; k <= cells; k++) { const p = k * cell + 0.5; ctx.moveTo(p, 0); ctx.lineTo(p, ch); ctx.moveTo(0, p); ctx.lineTo(cw, p); }
    ctx.stroke();
    ctx.restore();
  }
  return { cells, sx, sy };
}

function px(n) { return n; }
function vpx(n) { return n; }
