// 表面缓冲热图：RGB 合成 / 亮度蓝 ramp 两种视图，支持点选
import { displayColor, blueRamp, lumOf } from './util.js';

export function renderHeatmap(canvas, trace, surface, opts) {
  const { viewMode, exposure, bgColor, selected } = opts;
  const W = surface.width, H = surface.height;
  const cell = Math.max(2, Math.floor(640 / W));
  canvas.width = W * cell;
  canvas.height = H * cell;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  let maxLum = 1e-6;
  for (const p of trace.pixels) if (p) maxLum = Math.max(maxLum, lumOf(p));

  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const p = trace.pixels[py * W + px];
      if (p === null) continue;
      let rgb;
      if (viewMode === 'luminance') {
        rgb = blueRamp(lumOf(p) / maxLum);
      } else {
        rgb = displayColor(p[0], p[1], p[2], exposure);
      }
      ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
      ctx.fillRect(px * cell, py * cell, cell, cell);
    }
  }

  if (selected) {
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ff5d5d';
    ctx.strokeRect(selected.x * cell + 1, selected.y * cell + 1, cell - 2, cell - 2);
  }
}

export function pixelFromEvent(canvas, evt, surface) {
  const rect = canvas.getBoundingClientRect();
  const cx = (evt.clientX - rect.left) * (canvas.width / rect.width);
  const cy = (evt.clientY - rect.top) * (canvas.height / rect.height);
  const cellX = canvas.width / surface.width;
  const cellY = canvas.height / surface.height;
  const px = Math.floor(cx / cellX);
  const py = Math.floor(cy / cellY);
  if (px < 0 || py < 0 || px >= surface.width || py >= surface.height) return null;
  return { px, py };
}

// 亮度图例（蓝 ramp 渐变条 + 刻度）
export function renderLegend(container, maxLum) {
  const stops = [];
  for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    const c = blueRamp(t);
    stops.push(`rgb(${c[0]},${c[1]},${c[2]}) ${(t * 100).toFixed(0)}%`);
  }
  container.innerHTML = `
    <div class="legend-bar" style="background: linear-gradient(90deg, ${stops.join(',')})"></div>
    <div class="legend-ticks"><span>0</span><span>亮度（线性，峰值 ${maxLum.toFixed(3)}）</span><span>${maxLum.toFixed(2)}</span></div>`;
}
