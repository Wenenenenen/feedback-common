// src/format.js —— 展示用格式化与壳层配色（只服务 UI，不参与数值计算）。

export const SHELL_COLORS = [
  '#f5a623', // L0 暖橙（最内壳）
  '#4fc3f7', // L1 青蓝
  '#b388ff', // L2 紫
  '#66bb6a', // L3 绿
  '#ef5350', // L4 红
  '#26c6da', // L5 青
  '#ffca28', // L6 黄
  '#ec407a', // L7 品红
];

export function shellColor(layer) {
  return layer >= 0 ? SHELL_COLORS[layer % SHELL_COLORS.length] : '#94a3b8';
}

/** 紧凑数字格式；0 原样显示，极小/极大用指数。 */
export function fmt(x, digits = 5) {
  if (x === null || x === undefined || Number.isNaN(x)) return '—';
  if (x === 0) return '0';
  const ax = Math.abs(x);
  if (!Number.isFinite(x)) return String(x);
  if (ax >= 10000 || ax < 1e-5) return x.toExponential(3);
  return String(Number(x.toFixed(digits)));
}

export function fmtVec(v, digits = 3) {
  return `(${fmt(v[0], digits)}, ${fmt(v[1], digits)}, ${fmt(v[2], digits)})`;
}

export function fmtRGB(rgb, digits = 6) {
  return rgb.map((x) => fmt(x, digits)).join(', ');
}

export function kindLabel(kind) {
  if (kind === 'lit') return '亮段';
  if (kind === 'shadow') return '阴影段';
  return '真空段';
}

/** #rrggbb + alpha(0..1) -> rgba()。 */
export function withAlpha(hex, alpha) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}
