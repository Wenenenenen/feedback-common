// 各向异性体素 Mipmap + 圆锥追踪间接光引擎
// 严格对应 samples-extracted/spec.md §2–§4，无任何第三方 GI / 体素库。
// 所有颜色均为预乘 alpha 的线性 RGB。

export const TAN_HALF = 1 / Math.sqrt(3); // 60° 顶角圆锥
export const CONE_WEIGHTS = [0.28, 0.18, 0.18, 0.18, 0.18];
export const VALID_GRID_SIZES = [8, 16, 32, 64];

// 方向索引：0:+X 1:-X 2:+Y 3:-Y 4:+Z 5:-Z
export const DIR_META = [
  { name: '+X', axis: 0, sign: 1 },
  { name: '-X', axis: 0, sign: -1 },
  { name: '+Y', axis: 1, sign: 1 },
  { name: '-Y', axis: 1, sign: -1 },
  { name: '+Z', axis: 2, sign: 1 },
  { name: '-Z', axis: 2, sign: -1 },
];

function makeGrid(size) {
  return { size, data: new Float32Array(size * size * size * 4) };
}

const idx4 = (x, y, z, s) => ((x * s + y) * s + z) * 4;

// ---------------------------------------------------------------------------
// 输入校验 / 规范化（spec §1）
// ---------------------------------------------------------------------------
export function normalizeCase(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ['根节点必须是 JSON 对象'], data: null };
  }
  const N = raw.grid_size;
  if (!VALID_GRID_SIZES.includes(N)) {
    errors.push(`grid_size 须为 ${VALID_GRID_SIZES.join('/')} 之一，收到 ${N}`);
  }
  const voxels = Array.isArray(raw.voxels) ? raw.voxels : null;
  if (!voxels) errors.push('voxels 必须是数组');
  let voxelError = false;
  const surf = raw.surface;
  if (!surf || !(surf.width <= 128 && surf.height <= 96) ||
      !Array.isArray(surf.pixels) ||
      surf.pixels.length !== surf.width * surf.height) {
    errors.push('surface 尺寸须 ≤ 128×96 且 pixels 长度 = width*height');
  }
  if (errors.length) return { ok: false, errors, data: null };

  const base = makeGrid(N);
  const d = base.data;
  for (const v of voxels) {
    const { x, y, z } = v;
    if (![x, y, z].every((q) => Number.isInteger(q) && q >= 0 && q < N)) {
      errors.push(`非法体素坐标 ${JSON.stringify({ x, y, z })}`);
      voxelError = true;
      continue;
    }
    const a = Math.min(1, Math.max(0, +v.a || 0));
    const i = idx4(x, y, z, N);
    // 输入声明为已预乘，仍做一次保护性裁剪
    d[i] = Math.max(0, +v.r || 0);
    d[i + 1] = Math.max(0, +v.g || 0);
    d[i + 2] = Math.max(0, +v.b || 0);
    d[i + 3] = a;
  }
  if (voxelError) return { ok: false, errors, data: null };
  const tp = raw.trace_params || {};
  const params = {
    normal_bias: num(tp.normal_bias, 1.0),
    start_dist: num(tp.start_dist, 1.0),
    step_factor: num(tp.step_factor, 0.5),
    alpha_threshold: num(tp.alpha_threshold, 0.95),
    max_dist: num(tp.max_dist, N * 1.5),
  };
  const pixels = surf.pixels.map((p) => {
    if (p === null || p === undefined) return null;
    const n = p.normal.map(Number);
    const nl = Math.hypot(n[0], n[1], n[2]) || 1;
    return {
      pos: p.pos.map(Number),
      normal: [n[0] / nl, n[1] / nl, n[2] / nl],
    };
  });
  return {
    ok: true,
    errors,
    data: {
      N,
      base,
      params,
      surface: { width: surf.width, height: surf.height, pixels },
    },
  };
}

const num = (v, fallback) => (typeof v === 'number' && isFinite(v) ? v : fallback);

// ---------------------------------------------------------------------------
// §2 Mipmap 构建
// ---------------------------------------------------------------------------
function buildAnisoLevel(dst, src, axis, sign, swapOrder) {
  const S = dst.size;
  const out = dst.data;
  const sd = src.data;
  const ss = src.size; // = 2*S
  for (let x = 0; x < S; x++) {
    for (let y = 0; y < S; y++) {
      for (let z = 0; z < S; z++) {
        let r = 0, g = 0, b = 0, a = 0;
        const c0 = [2 * x, 2 * y, 2 * z];
        const c1 = [2 * x, 2 * y, 2 * z];
        c0[axis] = 2 * [x, y, z][axis];
        c1[axis] = c0[axis] + 1;
        for (let q1 = 0; q1 < 2; q1++) {
          for (let q2 = 0; q2 < 2; q2++) {
            const p0 = c0.slice();
            const p1 = c1.slice();
            // 把垂直轴的 +1 偏移写回
            const verticalAxes = [0, 1, 2].filter((ax) => ax !== axis);
            p0[verticalAxes[0]] = 2 * [x, y, z][verticalAxes[0]] + q1;
            p1[verticalAxes[0]] = p0[verticalAxes[0]];
            p0[verticalAxes[1]] = 2 * [x, y, z][verticalAxes[1]] + q2;
            p1[verticalAxes[1]] = p0[verticalAxes[1]];
            const i0 = idx4(p0[0], p0[1], p0[2], ss);
            const i1 = idx4(p1[0], p1[1], p1[2], ss);
            // sign>0：低坐标一侧在前；sign<0：高坐标一侧在前
            const frontIsLow = sign > 0;
            const fi = (frontIsLow !== swapOrder) ? i0 : i1;
            const bi = (frontIsLow !== swapOrder) ? i1 : i0;
            const inv = 1 - sd[fi + 3];
            r += sd[fi] + inv * sd[bi];
            g += sd[fi + 1] + inv * sd[bi + 1];
            b += sd[fi + 2] + inv * sd[bi + 2];
            a += sd[fi + 3] + inv * sd[bi + 3];
          }
        }
        const o = idx4(x, y, z, S);
        out[o] = r * 0.25;
        out[o + 1] = g * 0.25;
        out[o + 2] = b * 0.25;
        out[o + 3] = a * 0.25;
      }
    }
  }
}

function buildIsoLevel(dst, src) {
  const S = dst.size;
  const out = dst.data;
  const sd = src.data;
  const ss = src.size;
  for (let x = 0; x < S; x++) {
    for (let y = 0; y < S; y++) {
      for (let z = 0; z < S; z++) {
        let r = 0, g = 0, b = 0, a = 0;
        const bx = 2 * x, by = 2 * y, bz = 2 * z;
        for (let dx = 0; dx < 2; dx++) {
          for (let dy = 0; dy < 2; dy++) {
            for (let dz = 0; dz < 2; dz++) {
              const i = idx4(bx + dx, by + dy, bz + dz, ss);
              r += sd[i]; g += sd[i + 1]; b += sd[i + 2]; a += sd[i + 3];
            }
          }
        }
        const o = idx4(x, y, z, S);
        out[o] = r / 8;
        out[o + 1] = g / 8;
        out[o + 2] = b / 8;
        out[o + 3] = a / 8;
      }
    }
  }
}

export function buildMipmaps(base, mode, { swapOrder = false } = {}) {
  const t0 = performance.now();
  const N = base.size;
  const maxMip = Math.log2(N);
  // iso[L]：各向同性 8 格平均；aniso[L]：6 方向网格（L>=1）
  const iso = new Array(maxMip + 1);
  const aniso = new Array(maxMip + 1);
  iso[0] = base;
  aniso[0] = base;
  let prevIso = base;
  const prevAniso = new Array(6); // 每个方向上一层
  for (let L = 1; L <= maxMip; L++) {
    const S = N / 2 ** L;
    iso[L] = makeGrid(S);
    buildIsoLevel(iso[L], prevIso);
    prevIso = iso[L];
    aniso[L] = new Array(6);
    for (let dir = 0; dir < 6; dir++) {
      const g = makeGrid(S);
      const src = L === 1 ? base : prevAniso[dir];
      const { axis, sign } = DIR_META[dir];
      buildAnisoLevel(g, src, axis, sign, swapOrder);
      aniso[L][dir] = g;
      prevAniso[dir] = g;
    }
  }
  return { iso, aniso, maxMip, buildMs: performance.now() - t0 };
}

// ---------------------------------------------------------------------------
// §3 三线性 / 跨层采样
// ---------------------------------------------------------------------------
// 整数层三线性。u = p / 2^L - 0.5。越界格点归零（clampOOB 为故障注入）。
function trilinear(grid, ux, uy, uz, clampOOB, out) {
  const S = grid.size;
  const d = grid.data;
  let ix = Math.floor(ux);
  let iy = Math.floor(uy);
  let iz = Math.floor(uz);
  const fx = ux - ix, fy = uy - iy, fz = uz - iz;

  const corner = (cx, cy, cz) => {
    let x = cx, y = cy, z = cz;
    if (clampOOB) {
      x = x < 0 ? 0 : x >= S ? S - 1 : x;
      y = y < 0 ? 0 : y >= S ? S - 1 : y;
      z = z < 0 ? 0 : z >= S ? S - 1 : z;
    } else if (x < 0 || y < 0 || z < 0 || x >= S || y >= S || z >= S) {
      return; // 越界一律 (0,0,0,0)
    }
    const i = idx4(x, y, z, S);
    const wx = (cx === ix ? 1 - fx : fx);
    const wy = (cy === iy ? 1 - fy : fy);
    const wz = (cz === iz ? 1 - fz : fz);
    const w = wx * wy * wz;
    out[0] += d[i] * w;
    out[1] += d[i + 1] * w;
    out[2] += d[i + 2] * w;
    out[3] += d[i + 3] * w;
  };

  out[0] = out[1] = out[2] = out[3] = 0;
  for (let dx = 0; dx < 2; dx++) {
    for (let dy = 0; dy < 2; dy++) {
      for (let dz = 0; dz < 2; dz++) {
        corner(ix + dx, iy + dy, iz + dz);
      }
    }
  }
  return out;
}

// 方向选择：dx>=0 → +X(dir 0)，否则 -X(dir 1)，其余轴同理
function dirIndex(component, baseIdx) {
  return component >= 0 ? baseIdx : baseIdx + 1;
}

// 独立 scratch：L0 与 L1 各一套，避免跨层插值共享同一数组互相覆盖
const triScratch = [0, 0, 0, 0];
const sA0 = [0, 0, 0, 0], sY0 = [0, 0, 0, 0], sZ0 = [0, 0, 0, 0];
const sA1 = [0, 0, 0, 0], sY1 = [0, 0, 0, 0], sZ1 = [0, 0, 0, 0];

function sampleIntegerLevel(L, p, dvec, mips, mode, clampOOB, scratch, sx, sy, sz) {
  const scale = 1 / 2 ** L;
  const ux = p[0] * scale - 0.5;
  const uy = p[1] * scale - 0.5;
  const uz = p[2] * scale - 0.5;
  if (L === 0 || mode === 'isotropic') {
    return trilinear(mips.iso[L], ux, uy, uz, clampOOB, scratch);
  }
  const set = mips.aniso[L];
  trilinear(set[dirIndex(dvec[0], 0)], ux, uy, uz, clampOOB, sx);
  trilinear(set[dirIndex(dvec[1], 2)], ux, uy, uz, clampOOB, sy);
  trilinear(set[dirIndex(dvec[2], 4)], ux, uy, uz, clampOOB, sz);
  const wx = dvec[0] * dvec[0];
  const wy = dvec[1] * dvec[1];
  const wz = dvec[2] * dvec[2];
  scratch[0] = sx[0] * wx + sy[0] * wy + sz[0] * wz;
  scratch[1] = sx[1] * wx + sy[1] * wy + sz[1] * wz;
  scratch[2] = sx[2] * wx + sy[2] * wy + sz[2] * wz;
  scratch[3] = sx[3] * wx + sy[3] * wy + sz[3] * wz;
  return scratch;
}

// 浮点 mip 跨层线性插值，结果写入 target（默认新数组）
export function sampleAniso(p, dvec, mip, mips, mode, clampOOB, target = null) {
  const maxMip = mips.maxMip;
  const m = mip < 0 ? 0 : mip > maxMip ? maxMip : mip;
  const L0 = Math.floor(m);
  const L1 = Math.min(maxMip, L0 + 1);
  const fm = m - L0;
  const a = sampleIntegerLevel(L0, p, dvec, mips, mode, clampOOB, triScratch, sA0, sY0, sZ0);
  const out = target || [0, 0, 0, 0];
  if (L1 === L0) {
    out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; out[3] = a[3];
    return out;
  }
  const b = sampleIntegerLevel(L1, p, dvec, mips, mode, clampOOB, sA1, sA1, sY1, sZ1);
  out[0] = a[0] + (b[0] - a[0]) * fm;
  out[1] = a[1] + (b[1] - a[1]) * fm;
  out[2] = a[2] + (b[2] - a[2]) * fm;
  out[3] = a[3] + (b[3] - a[3]) * fm;
  return out;
}

// ---------------------------------------------------------------------------
// §4 5 圆锥漫反射追踪
// ---------------------------------------------------------------------------
export function coneBasis(n) {
  const ref = Math.abs(n[1]) < 0.999 ? [0, 1, 0] : [1, 0, 0];
  let t = [
    ref[1] * n[2] - ref[2] * n[1],
    ref[2] * n[0] - ref[0] * n[2],
    ref[0] * n[1] - ref[1] * n[0],
  ];
  const tl = Math.hypot(t[0], t[1], t[2]);
  t = [t[0] / tl, t[1] / tl, t[2] / tl];
  const b = [
    n[1] * t[2] - n[2] * t[1],
    n[2] * t[0] - n[0] * t[2],
    n[0] * t[1] - n[1] * t[0],
  ];
  return { t, b };
}

export function coneDirections(n) {
  const { t, b } = coneBasis(n);
  const k = Math.sqrt(3) / 2;
  return [
    [n[0], n[1], n[2]],
    [0.5 * n[0] + k * t[0], 0.5 * n[1] + k * t[1], 0.5 * n[2] + k * t[2]],
    [0.5 * n[0] - k * t[0], 0.5 * n[1] - k * t[1], 0.5 * n[2] - k * t[2]],
    [0.5 * n[0] + k * b[0], 0.5 * n[1] + k * b[1], 0.5 * n[2] + k * b[2]],
    [0.5 * n[0] - k * b[0], 0.5 * n[1] - k * b[1], 0.5 * n[2] - k * b[2]],
  ];
}

// 单锥步进。record=true 时记录每一步轨迹。
export function traceCone(pos, n, dvec, N, mips, mode, params, faults = {}, record = false) {
  const bias = faults.zeroBias ? 0 : params.normal_bias;
  const o = [pos[0] + n[0] * bias, pos[1] + n[1] * bias, pos[2] + n[2] * bias];
  let dist = params.start_dist;
  let r = 0, g = 0, b = 0, a = 0;
  const steps = record ? [] : null;
  let reason = 'max_dist';
  const sample = [0, 0, 0, 0];

  while (a < params.alpha_threshold && dist <= params.max_dist) {
    const px = o[0] + dvec[0] * dist;
    const py = o[1] + dvec[1] * dist;
    const pz = o[2] + dvec[2] * dist;
    if (px < 0 || py < 0 || pz < 0 || px > N || py > N || pz > N) {
      reason = 'out_of_bounds';
      break;
    }
    const D = Math.max(1.0, 2.0 * dist * TAN_HALF);
    const mip = Math.log2(D);
    sampleAniso([px, py, pz], dvec, mip, mips, mode, !!faults.clampOOB, sample);
    const inv = 1 - a;
    r += inv * sample[0];
    g += inv * sample[1];
    b += inv * sample[2];
    a += inv * sample[3];
    if (record) {
      steps.push({
        dist,
        pos: [px, py, pz],
        diameter: D,
        mip,
        sample_rgba: [sample[0], sample[1], sample[2], sample[3]],
        accum_rgba: [r, g, b, a],
      });
    }
    if (a >= params.alpha_threshold) {
      reason = 'alpha_threshold';
      break;
    }
    dist += Math.max(1.0, D * params.step_factor);
  }
  if (a >= params.alpha_threshold && reason !== 'alpha_threshold') reason = 'alpha_threshold';
  return { rgb: [r, g, b], a, reason, steps };
}

// 整个表面缓冲追踪，返回行优先 rgb（背景像素为 null）
export function traceSurface(data, mips, mode, faults = {}) {
  const t0 = performance.now();
  const { N, surface, params } = data;
  const W = surface.width, H = surface.height;
  const out = new Array(W * H);
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const cell = surface.pixels[py * W + px];
      if (!cell) { out[py * W + px] = null; continue; }
      const dirs = coneDirections(cell.normal);
      let r = 0, g = 0, b = 0;
      for (let k = 0; k < 5; k++) {
        const res = traceCone(cell.pos, cell.normal, dirs[k], N, mips, mode, params, faults, false);
        r += CONE_WEIGHTS[k] * res.rgb[0];
        g += CONE_WEIGHTS[k] * res.rgb[1];
        b += CONE_WEIGHTS[k] * res.rgb[2];
      }
      out[py * W + px] = [r, g, b];
    }
  }
  return { pixels: out, traceMs: performance.now() - t0 };
}

// 单个像素的完整 5 锥轨迹（检查器用）
export function inspectPixel(data, mips, mode, faults, px, py) {
  const { N, surface, params } = data;
  const cell = surface.pixels[py * surface.width + px];
  if (!cell) return null;
  const dirs = coneDirections(cell.normal);
  const cones = dirs.map((dvec, k) => {
    const res = traceCone(cell.pos, cell.normal, dvec, N, mips, mode, params, faults, true);
    return {
      index: k,
      weight: CONE_WEIGHTS[k],
      dir: dvec,
      rgb: res.rgb,
      alpha: res.a,
      reason: res.reason,
      steps: res.steps,
    };
  });
  return {
    x: px, y: py,
    pos: cell.pos.slice(),
    normal: cell.normal.slice(),
    cones,
    rgb: [
      cones.reduce((s, c) => s + c.weight * c.rgb[0], 0),
      cones.reduce((s, c) => s + c.weight * c.rgb[1], 0),
      cones.reduce((s, c) => s + c.weight * c.rgb[2], 0),
    ],
  };
}

// ---------------------------------------------------------------------------
// 满额压力用例（64³ + 128×96 表面），确定性 LCG
// ---------------------------------------------------------------------------
export function makeStressCase(N = 64) {
  let seed = 123456789;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const voxels = [];
  const push = (x, y, z, r, g, b, a = 1) =>
    voxels.push({ x, y, z, r, g, b, a });
  for (let x = 0; x < N; x++) {
    for (let z = 0; z < N; z++) {
      push(x, 0, z, 0.2, 0.2, 0.2); // 地板
    }
  }
  const wallH = Math.floor(N * 0.45);
  for (let y = 0; y <= wallH; y++) {
    for (let q = 0; q < N; q++) {
      push(0, y, q, 0.25, 0.25, 0.3);
      push(N - 1, y, q, 0.25, 0.25, 0.3);
      push(q, y, 0, 0.3, 0.25, 0.25);
      push(q, y, N - 1, 0.3, 0.25, 0.25);
    }
  }
  // 单格薄墙（带门洞），把房间隔成两半
  const wallX = N / 2;
  const doorLo = Math.floor(N * 0.35), doorHi = Math.floor(N * 0.55);
  for (let y = 1; y <= wallH; y++) {
    for (let z = 1; z < N - 1; z++) {
      if (y < 4 && z >= doorLo && z <= doorHi) continue;
      push(wallX, y, z, 0.6, 0.08, 0.08);
    }
  }
  // 左室发射体
  for (let x = N / 4 - 2; x <= N / 4 + 2; x++) {
    for (let y = N / 8; y <= N / 8 + 4; y++) {
      for (let z = N / 4 - 2; z <= N / 4 + 2; z++) {
        push(x, y, z, 3.0, 2.6, 1.8);
      }
    }
  }
  // 右室散布色块
  const palette = [[0.1, 0.5, 0.2], [0.15, 0.2, 0.6], [0.6, 0.4, 0.05]];
  for (let i = 0; i < 400; i++) {
    const x = wallX + 2 + Math.floor(rand() * (N / 2 - 4));
    const y = 1 + Math.floor(rand() * 3);
    const z = 1 + Math.floor(rand() * (N - 2));
    const c = palette[Math.floor(rand() * palette.length)];
    push(x, y, z, c[0], c[1], c[2]);
  }
  const W = 128, H = 96;
  const pixels = [];
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const wx = 0.7 + (px / (W - 1)) * (N - 1.4);
      const wz = 0.8 + (py / (H - 1)) * (N - 1.6);
      pixels.push({ pos: [wx, 1.05, wz], normal: [0, 1, 0] });
    }
  }
  return {
    grid_size: N,
    voxels,
    trace_params: {
      normal_bias: 1.0, start_dist: 1.0, step_factor: 0.5,
      alpha_threshold: 0.95, max_dist: N * 1.5,
    },
    surface: { width: W, height: H, pixels },
  };
}
