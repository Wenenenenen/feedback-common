// Mip 切片查看器 + L0 体素编辑器（增删体素后重算）
import { displayColor, blueRamp, lumOf, hexToRgb } from './util.js';

const idx4 = (x, y, z, s) => ((x * s + y) * s + z) * 4;

// 读取某层某套网格的体素 RGBA（L0 / iso / aniso 六方向）
export function readVoxel(mips, mode, L, dirIdx, x, y, z) {
  let grid;
  if (L === 0 || mode === 'isotropic') {
    grid = mips.iso[L];
  } else {
    grid = mips.aniso[L][dirIdx];
  }
  if (!grid || x < 0 || y < 0 || z < 0 ||
      x >= grid.size || y >= grid.size || z >= grid.size) return null;
  const i = idx4(x, y, z, grid.size);
  return [grid.data[i], grid.data[i + 1], grid.data[i + 2], grid.data[i + 3]];
}

// 轴切片：固定主轴坐标，画另外两轴。返回 canvas 绘制数据并处理点击映射
export function renderSlice(canvas, mips, mode, opts) {
  const { axis, layer, dirIdx, channel, bgColor } = opts;
  const L = opts.L;
  const S = (L === 0 || mode === 'isotropic')
    ? mips.iso[L].size
    : mips.aniso[L][dirIdx].size;
  const cell = Math.max(4, Math.floor(420 / S));
  canvas.width = S * cell;
  canvas.height = S * cell;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const axes = [0, 1, 2].filter((a) => a !== axis);
  let maxV = 1e-6;
  const vals = [];
  for (let u = 0; u < S; u++) {
    for (let v = 0; v < S; v++) {
      const c = [0, 0, 0];
      c[axis] = layer;
      c[axes[0]] = u;
      c[axes[1]] = v;
      const rgba = readVoxel(mips, mode, L, dirIdx, c[0], c[1], c[2]);
      vals.push(rgba);
      if (rgba) maxV = Math.max(maxV, channel === 'rgba' ? lumOf(rgba) : rgba[channelIndex(channel)]);
    }
  }
  vals.forEach((rgba, k) => {
    const u = Math.floor(k / S), v = k % S;
    let rgb;
    if (!rgba) {
      rgb = hexToRgb(bgColor);
    } else if (channel === 'rgba') {
      rgb = displayColor(rgba[0], rgba[1], rgba[2], 1);
    } else if (channel === 'a') {
      rgb = blueRamp(rgba[3]);
    } else {
      rgb = blueRamp(rgba[channelIndex(channel)] / maxV);
    }
    ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    ctx.fillRect(u * cell, v * cell, cell, cell);
  });
  return { S, cell, axes };
}

const channelIndex = (ch) => ({ r: 0, g: 1, b: 2, a: 3 }[ch]);

export function sliceCellFromEvent(canvas, evt, S) {
  const rect = canvas.getBoundingClientRect();
  const cx = (evt.clientX - rect.left) * (canvas.width / rect.width);
  const cy = (evt.clientY - rect.top) * (canvas.height / rect.height);
  const cell = canvas.width / S;
  const u = Math.floor(cx / cell), v = Math.floor(cy / cell);
  if (u < 0 || v < 0 || u >= S || v >= S) return null;
  return { u, v };
}

// L0 编辑器：在固定切片上落笔（add=true 写入色板，add=false 清空）
export function paintBase(base, axis, layer, u, v, axes, color, add) {
  const c = [0, 0, 0];
  c[axis] = layer;
  c[axes[0]] = u;
  c[axes[1]] = v;
  const [x, y, z] = c;
  if (x < 0 || y < 0 || z < 0 || x >= base.size || y >= base.size || z >= base.size) return false;
  const i = idx4(x, y, z, base.size);
  if (add) {
    base.data[i] = color[0];
    base.data[i + 1] = color[1];
    base.data[i + 2] = color[2];
    base.data[i + 3] = color[3];
  } else {
    base.data[i] = base.data[i + 1] = base.data[i + 2] = base.data[i + 3] = 0;
  }
  return true;
}
