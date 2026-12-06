// 显示工具：色调映射、sRGB、数字格式化
export function reinhard(x) {
  return x / (1 + x);
}

// 线性 HDR → 显示 sRGB（Reinhard 后 gamma 2.2）
export function displayColor(r, g, b, scale = 1) {
  const f = (v) => {
    const c = Math.pow(reinhard(Math.max(0, v) * scale), 1 / 2.2);
    return Math.round(Math.min(1, c) * 255);
  };
  return [f(r), f(g), f(b)];
}

export const lumOf = (c) => (c ? 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] : 0);

export function fmt(v, d = 3) {
  if (!isFinite(v)) return '—';
  return v.toFixed(d);
}

export function fmtArr(a, d = 3) {
  return '[' + a.map((v) => fmt(v, d)).join(', ') + ']';
}

// 顺序型蓝 ramp（dataviz 参考调色板，light→dark 100→700）
const BLUE_RAMP = [
  [204, 227, 253], [182, 213, 248], [157, 200, 247], [132, 185, 243],
  [106, 171, 241], [81, 156, 237], [51, 140, 237], [37, 125, 224],
  [35, 112, 205], [27, 100, 190], [23, 87, 172], [15, 74, 150], [14, 61, 126],
];

// 亮度 → 蓝色阶（t 为已归一化 0..1）
export function blueRamp(t) {
  const x = Math.min(1, Math.max(0, t)) * (BLUE_RAMP.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  const a = BLUE_RAMP[i];
  const b = BLUE_RAMP[Math.min(i + 1, BLUE_RAMP.length - 1)];
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ];
}

// 5 条圆锥的分类色（dataviz 参考调色板前 5 槽，亮/暗各一套）
export const CONE_COLORS_LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac'];
export const CONE_COLORS_DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b'];

// #rgb / #rrggbb → [r,g,b]；非 hex 输入回退深底色
export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return [13, 15, 20];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
