// src/core.js —— 分层球壳大气单次散射校片核心（无 DOM 依赖，浏览器 / Node 共用）。
//
// 算法严格按 samples/shell-scatter.json 内嵌 spec 的字面约定实现：
//  1. 球心在世界原点；radii[0] 是黑色实心行星半径，其后至多 8 项是各壳外半径；
//     layers[l] = [消光 σ_l, 红源, 绿源, 蓝源]，在壳 (radii[l], radii[l+1]] 内恒定。
//  2. sun（采样点→太阳）与每条像素射线方向在光程计算前归一化；视线从 t=0 出发，
//     视点在行星实心之外。射线前方穿过“正长度”行星内部才截断；零弦长的掠切不挡光。
//  3. 相机段按壳界与光照状态变化（太阳同轴、半径 Rp 的行星阴影圆柱界）切开；
//     相邻同层同状态的碎段合并为一个积分段。正长度亮段独立做约定四点 Gauss 积分；
//     阴影段不累计散射，但切段结构保留，且其长度照样计入后续节点的视线消光。
//  4. 每个高斯节点分别计算：
//       τ视  = Σ_l σ_l · (射线起点 O 到节点 P(t) 之间落在壳 l 内的长度)
//       τ日  = Σ_l σ_l · (P 沿归一化 sun 到最外壳外之间落在壳 l 内的长度)
//     节点贡献（逐通道）= 源项_c · exp(−τ视 − τ日) · w_i · (t1−t0)/2。
//  5. 导出结构 { width, height, rgb }，rgb 为按图像逐行（行优先）排列的 W*H 个
//     [r,g,b] 线性三元组，不做色调映射、不钳制。

export const GAUSS_NODES = [
  -0.8611363115940526,
  -0.3399810435848563,
  0.3399810435848563,
  0.8611363115940526,
];

export const GAUSS_WEIGHTS = [
  0.3478548451374538,
  0.6521451548625461,
  0.6521451548625461,
  0.3478548451374538,
];

const EPS = 1e-12; // 弦长 / 零长度判定
const CUT_TOL = 1e-11; // 切段边界去重容差

// ---------------------------------------------------------------- 向量
export const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const length3 = (a) => Math.hypot(a[0], a[1], a[2]);

/** 归一化方向；零向量抛错（题面保证非零，UI 输入也会先拦截）。 */
export function normalize3(v) {
  const n = length3(v);
  if (!(n > 0) || !Number.isFinite(n)) throw new Error('方向向量为零或非有限，无法归一化');
  return [v[0] / n, v[1] / n, v[2] / n];
}

// ---------------------------------------------------------------- 几何
/**
 * 单位方向射线 O + t·d 与半径 R 球 |P|=R 的全部实根，按升序返回。
 * 方程 t² + 2(O·d)t + (|O|²−R²) = 0；判别式 < 0 返回 []。
 * 相切时判别式为 0，返回两个相等的根（调用方按零弦长处理）。
 */
export function sphereRoots(o, d, R) {
  const b = dot3(o, d);
  const c = dot3(o, o) - R * R;
  const disc = b * b - c;
  if (disc < 0) return [];
  const sq = Math.sqrt(disc);
  return [-b - sq, -b + sq];
}

/**
 * 从 P 沿单位太阳方向 s 的前向半线与行星球（半径 rp）的相交情况。
 * 仅当存在“正长度”的前向内部弦时 blocked=true；相切（零弦长）不挡光。
 * 返回 u1,u2 为沿 s 的两个参数根，lo/hi 为与 u≥0 前向半线重叠后的弦区间。
 */
export function sunPlanetChord(p, s, rp) {
  const q = dot3(p, s);
  const c = dot3(p, p) - rp * rp;
  const disc = q * q - c;
  if (disc <= 0) return { blocked: false, u1: null, u2: null, lo: null, hi: null };
  const sq = Math.sqrt(disc);
  const u1 = -q - sq;
  const u2 = -q + sq;
  const lo = Math.max(0, u1);
  const hi = u2;
  return { blocked: hi - lo > EPS, u1, u2, lo, hi };
}

/**
 * 半径 r 所属层：layer l 占据 (radii[l], radii[l+1]]（边界归内层）。
 * 返回 -1 = 最外壳之外；-2 = 实心行星内。
 */
export function shellIndexAt(r, radii) {
  const rp = radii[0];
  if (r <= rp) return -2;
  if (r >= radii[radii.length - 1]) return -1;
  for (let l = 0; l < radii.length - 1; l++) {
    if (r > radii[l] && r <= radii[l + 1]) return l;
  }
  return -1;
}

/** 排序并按 CUT_TOL 去重（相邻差 ≤ tol 视为同一交界）。 */
export function dedupeSorted(values, tol = CUT_TOL) {
  const sorted = [...values].sort((x, y) => x - y);
  const out = [];
  for (const x of sorted) {
    if (out.length === 0 || x - out[out.length - 1] > tol) out.push(x);
  }
  return out;
}

// ---------------------------------------------------------------- 输入校验
export function validateConfig(cfg) {
  const errors = [];
  const warnings = [];
  if (!cfg || typeof cfg !== 'object') return { ok: false, errors: ['不是有效的 JSON 对象'], warnings };

  const { width, height, radii, layers, sun, rays } = cfg;
  if (!Number.isInteger(width) || width < 1 || width > 160)
    errors.push(`width 必须是 1..160 的整数（收到 ${width}）`);
  if (!Number.isInteger(height) || height < 1 || height > 96)
    errors.push(`height 必须是 1..96 的整数（收到 ${height}）`);

  if (!Array.isArray(radii) || radii.length < 2 || radii.length > 9) {
    errors.push('radii 必须是 2..9 项数组（首项行星半径 + 至多 8 个壳外半径）');
  } else {
    for (let i = 0; i < radii.length; i++) {
      if (typeof radii[i] !== 'number' || !Number.isFinite(radii[i]) || radii[i] <= 0)
        errors.push(`radii[${i}] 必须是正有限数`);
    }
    for (let i = 1; i < radii.length; i++) {
      if (radii[i] <= radii[i - 1]) errors.push(`radii 必须严格递增（radii[${i}]=${radii[i]} 不大于前项 ${radii[i - 1]}）`);
    }
  }

  if (!Array.isArray(layers) || layers.length !== (Array.isArray(radii) ? radii.length - 1 : -1)) {
    errors.push('layers 项数必须等于 radii 项数减 1（每层 [消光,R,G,B]）');
  } else {
    layers.forEach((ly, i) => {
      if (!Array.isArray(ly) || ly.length !== 4) {
        errors.push(`layers[${i}] 必须是 [消光, 红源, 绿源, 蓝源] 四项`);
        return;
      }
      ly.forEach((x, j) => {
        if (typeof x !== 'number' || !Number.isFinite(x) || x < 0)
          errors.push(`layers[${i}][${j}] 必须是非负有限数`);
      });
    });
  }

  if (!Array.isArray(sun) || sun.length !== 3 || !sun.some((x) => Number(x) !== 0))
    errors.push('sun 必须是非零的三维方向向量');

  if (!Array.isArray(rays)) {
    errors.push('rays 必须是数组');
  } else {
    const expect = Number.isInteger(width) && Number.isInteger(height) ? width * height : null;
    if (expect !== null && rays.length !== expect)
      errors.push(`rays 数量 ${rays.length} 与 width*height=${expect} 不一致（按图像逐行存储）`);
    rays.forEach((ray, i) => {
      if (!Array.isArray(ray) || ray.length !== 2 ||
          !Array.isArray(ray[0]) || ray[0].length !== 3 ||
          !Array.isArray(ray[1]) || ray[1].length !== 3) {
        errors.push(`rays[${i}] 必须是 [[x,y,z],[dx,dy,dz]]`);
        return;
      }
      if (!ray[0].every((x) => typeof x === 'number' && Number.isFinite(x)))
        errors.push(`rays[${i}] 原点含非有限数`);
      if (length3(ray[1]) === 0) errors.push(`rays[${i}] 方向为零向量`);
      else if (Array.isArray(radii) && radii.length >= 1 && length3(ray[0]) <= radii[0])
        warnings.push(`rays[${i}] 视点位于行星实心半径内（题面保证视点在行星外，结果仅供参考）`);
    });
  }

  return { ok: errors.length === 0, errors, warnings };
}

// ---------------------------------------------------------------- 太阳程
/**
 * 节点 P 沿单位太阳方向 s 到最外壳外的逐壳长度与光学厚度。
 * 所有球界（含行星 R0）都参与切段；落在行星内部的子段不属于任何层、不计消光，
 * 但行星两侧壳段会被分别累计（用于阴影节点的明细展示）。
 */
export function sunPathThroughShells(p, s, radii, layers) {
  const nL = layers.length;
  const rm = radii[radii.length - 1];
  const zeroLengths = () => new Array(nL).fill(0);

  const q = dot3(p, s);
  const cOut = dot3(p, p) - rm * rm;
  const discOut = q * q - cOut;
  if (!(discOut > 0)) {
    return { lengths: zeroLengths(), tauByLayer: zeroLengths(), tauSun: 0, tOut: null, chord: null, blocked: false };
  }
  // P 在最外壳内时 cOut<0，唯一正根即沿 +s 的外壳出口。
  const tOut = -q + Math.sqrt(discOut);

  const cuts = [0, tOut];
  for (const R of radii) {
    for (const t of sphereRoots(p, s, R)) {
      if (t > 0 && t < tOut + EPS) cuts.push(Math.min(t, tOut));
    }
  }
  const cs = dedupeSorted(cuts);

  const lengths = zeroLengths();
  for (let k = 0; k < cs.length - 1; k++) {
    const a = cs[k];
    const b = cs[k + 1];
    if (b <= a) continue;
    const tm = 0.5 * (a + b);
    const mid = add3(p, scale3(s, tm));
    const li = shellIndexAt(length3(mid), radii);
    if (li >= 0) lengths[li] += b - a;
  }

  const tauByLayer = layers.map((ly, l) => ly[0] * lengths[l]);
  const chordInfo = sunPlanetChord(p, s, radii[0]);
  return {
    lengths,
    tauByLayer,
    tauSun: tauByLayer.reduce((a, b) => a + b, 0),
    tOut,
    chord: chordInfo.blocked ? [chordInfo.lo, chordInfo.hi] : null,
    blocked: chordInfo.blocked,
  };
}

// ---------------------------------------------------------------- 单像素
/**
 * 计算一条像素射线的完整分段与高斯采样点明细（UI 检视与导出共用同一代码路径）。
 * @param {object} cfg 已校验配置
 * @param {[number[], number[]]} ray [原点, 方向]（方向任意长度，内部归一化）
 * @param {number[]} sunDir 太阳方向（任意长度，内部归一化）
 * @returns 像素轨迹 trace（含 segments/nodes 明细与线性 rgb）
 */
export function analyzePixel(cfg, ray, sunDir) {
  const radii = cfg.radii;
  const layers = cfg.layers;
  const nL = layers.length;
  const rp = radii[0];

  const o = ray[0];
  const d = normalize3(ray[1]);
  const s = normalize3(sunDir == null ? cfg.sun : sunDir);
  const gn = Array.isArray(cfg.gaussNodes) && cfg.gaussNodes.length === 4 ? cfg.gaussNodes : GAUSS_NODES;
  const gw = Array.isArray(cfg.gaussWeights) && cfg.gaussWeights.length === 4 ? cfg.gaussWeights : GAUSS_WEIGHTS;

  const trace = {
    origin: o.slice(),
    dir: d,
    sun: s,
    tEnd: null,
    occludedByPlanet: false,
    segments: [],
    rgb: [0, 0, 0],
  };

  // 相机射线与每个球（行星 + 各壳外半径）的全部前向根。
  const camRoots = radii.map((R) => sphereRoots(o, d, R).filter((t) => t >= 0));

  // ---- 行星截断：前方穿过正长度行星内部才截断；相切（零弦）不挡 ----
  let occluded = false;
  let tEnd = null;
  const planetRoots = camRoots[0];
  if (planetRoots.length === 2 && planetRoots[1] - planetRoots[0] > EPS && planetRoots[1] > 0) {
    const tEnter = planetRoots[0] > 0 ? planetRoots[0] : 0;
    if (planetRoots[1] - tEnter > EPS && planetRoots[1] > 0) {
      occluded = true;
      // 视点在行星外（题面保证），较近的正根即行星表面入口。
      tEnd = tEnter > 0 ? tEnter : planetRoots[1];
    }
  }
  trace.occludedByPlanet = occluded;

  if (!occluded) {
    const outerRoots = camRoots[radii.length - 1];
    if (outerRoots.length === 0) {
      // 射线不与最外壳相交：整条射线无大气，线性黑像素。
      return trace;
    }
    tEnd = Math.max(...outerRoots);
  }
  trace.tEnd = tEnd;

  // ---- 行星阴影界：太阳同轴圆柱 |P − (P·s)s| = Rp 与相机射线的交点 ----
  // P(t) 在垂直于 s 的平面上的分量 = op + t·dp（op/op 为 O、d 的正交投影）。
  const dp = sub3(d, scale3(s, dot3(d, s)));
  const op = sub3(o, scale3(s, dot3(o, s)));
  const aCyl = dot3(dp, dp);
  const bCyl = dot3(op, dp);
  const cCyl = dot3(op, op) - rp * rp;
  const shadowCuts = [];
  if (aCyl > 1e-18) {
    const discC = bCyl * bCyl - aCyl * cCyl;
    if (discC >= -1e-10) {
      const sq = Math.sqrt(Math.max(0, discC));
      for (const t of [(-bCyl - sq) / aCyl, (-bCyl + sq) / aCyl]) {
        if (t > 0 && t < tEnd) shadowCuts.push(t);
      }
    }
  }

  // ---- 汇总切段边界：0、tEnd、全部球界前向根、阴影圆柱根 ----
  let cuts = [0, tEnd];
  for (const roots of camRoots) {
    for (const t of roots) {
      if (t > 0 && t < tEnd + EPS) cuts.push(Math.min(t, tEnd));
    }
  }
  cuts.push(...shadowCuts);
  cuts = dedupeSorted(cuts).filter((c) => c <= tEnd + EPS);
  if (Math.abs(cuts[cuts.length - 1] - tEnd) > CUT_TOL) cuts.push(tEnd);
  else cuts[cuts.length - 1] = tEnd;

  // ---- 区间层归属与光照状态（中点判定，边界已全部切开，状态在区间内恒定）----
  const rawIntervals = [];
  for (let k = 0; k < cuts.length - 1; k++) {
    const t0 = cuts[k];
    const t1 = cuts[k + 1];
    const length = t1 - t0;
    if (length <= EPS) continue;
    const tm = 0.5 * (t0 + t1);
    const pm = add3(o, scale3(d, tm));
    const rMid = length3(pm);
    const layer = shellIndexAt(rMid, radii);
    const blockedMid = sunPlanetChord(pm, s, rp).blocked;
    const kind = layer < 0 ? 'outside' : blockedMid ? 'shadow' : 'lit';
    rawIntervals.push({ t0, t1, length, tm, layer, kind, rMid });
  }

  // 合并相邻“同层且同光照状态”的区间：圆柱穿越点若不改变前向遮挡状态、
  // 或球界相切点，都不是 spec 意义上的状态变化，合并后作为一个独立积分段。
  const parts = [];
  for (const iv of rawIntervals) {
    const prev = parts[parts.length - 1];
    if (prev && prev.layer === iv.layer && prev.kind === iv.kind) {
      prev.t1 = iv.t1;
      prev.length = prev.t1 - prev.t0;
      prev.tm = 0.5 * (prev.t0 + prev.t1);
      prev.rMid = length3(add3(o, scale3(d, prev.tm)));
    } else {
      parts.push({ ...iv });
    }
  }

  // 到给定 t 为止、逐壳的视线长度（跨所有段累计，阴影段长度同样计入）。
  const losLengthsTo = (tNode) => {
    const los = new Array(nL).fill(0);
    for (const it of parts) {
      const a = Math.max(it.t0, 0);
      const b = Math.min(it.t1, tNode);
      if (b > a && it.layer >= 0) los[it.layer] += b - a;
    }
    return los;
  };
  const losTauAt = (tNode) => {
    const los = losLengthsTo(tNode);
    return layers.reduce((acc, ly, l) => acc + ly[0] * los[l], 0);
  };

  // ---- 逐段四点高斯积分 ----
  for (let si = 0; si < parts.length; si++) {
    const iv = parts[si];
    const seg = {
      index: trace.segments.length,
      t0: iv.t0,
      t1: iv.t1,
      length: iv.length,
      layer: iv.layer,
      radiusMid: iv.rMid,
      kind: iv.kind,
      rgb: [0, 0, 0],
      tauLOSStart: losTauAt(iv.t0), // 段起点处的累计视线光学厚度（含此前阴影段）
      tauLOSEnd: losTauAt(iv.t1),   // 段终点处的累计视线光学厚度
      nodes: [],
    };

    if (iv.layer >= 0) {
      const half = 0.5 * iv.length;
      for (let gi = 0; gi < 4; gi++) {
        const g = gn[gi];
        const w = gw[gi];
        const weightMapped = w * half; // 映射后的积分权重 w_i · Δt/2
        const tNode = iv.tm + half * g;
        const pNode = add3(o, scale3(d, tNode));

        // 两程光学厚度分别按层累计。
        const losLengths = losLengthsTo(tNode);
        const tauLOSByLayer = layers.map((ly, l) => ly[0] * losLengths[l]);
        const tauLOS = tauLOSByLayer.reduce((a, b) => a + b, 0);

        const sun = sunPathThroughShells(pNode, s, radii, layers);
        const attenuation = Math.exp(-(tauLOS + sun.tauSun));

        const contribution = [0, 0, 0];
        if (iv.kind === 'lit') {
          const src = layers[iv.layer]; // [σ, R, G, B]
          for (let ch = 0; ch < 3; ch++) {
            contribution[ch] = src[ch + 1] * attenuation * weightMapped;
            seg.rgb[ch] += contribution[ch];
            trace.rgb[ch] += contribution[ch];
          }
        }
        // 阴影段 / 真空段的 contribution 保持 0；节点两程光厚仍完整记录供检视。

        seg.nodes.push({
          gIndex: gi,
          gaussNode: g,
          weight: w,
          weightMapped,
          t: tNode,
          pos: pNode,
          layer: shellIndexAt(length3(pNode), radii),
          tauLOS,
          tauSun: sun.tauSun,
          tauLOSByLayer,
          tauSunByLayer: sun.tauByLayer,
          losLengths,
          sunLengths: sun.lengths,
          sunExit: sun.tOut,
          planetChord: sun.chord,
          blocked: sun.blocked,
          attenuation,
          contribution,
        });
      }
    }
    trace.segments.push(seg);
  }

  return trace;
}

/** 整图渲染：返回导出结构与逐像素明细（traces 与 rays 同序、行优先）。 */
export function renderImage(cfg, sunOverride) {
  const check = validateConfig(cfg);
  if (!check.ok) throw new Error(check.errors.join('\n'));
  const sun = sunOverride == null ? cfg.sun : sunOverride;
  const rgb = [];
  const traces = [];
  for (const ray of cfg.rays) {
    const tr = analyzePixel(cfg, ray, sun);
    rgb.push([tr.rgb[0], tr.rgb[1], tr.rgb[2]]);
    traces.push(tr);
  }
  return { width: cfg.width, height: cfg.height, rgb, traces };
}

/** 仅算导出 RGB（UI 整图重绘 / CLI / 测试用；与 renderImage 同一核心路径）。 */
export function computeRGB(cfg, sunOverride) {
  const check = validateConfig(cfg);
  if (!check.ok) throw new Error(check.errors.join('\n'));
  const sun = sunOverride == null ? cfg.sun : sunOverride;
  return {
    width: cfg.width,
    height: cfg.height,
    rgb: cfg.rays.map((ray) => {
      const tr = analyzePixel(cfg, ray, sun);
      return [tr.rgb[0], tr.rgb[1], tr.rgb[2]];
    }),
  };
}

/** 导出 JSON 文本：严格三键 {width,height,rgb}，全精度线性值。 */
export function buildExportJSON(result) {
  return JSON.stringify({ width: result.width, height: result.height, rgb: result.rgb }, null, 2);
}

// ---------------------------------------------------------------- 显示映射（仅屏幕预览，绝不进入导出）
export function linearToDisplay(c, mode = 'reinhard', exposure = 1) {
  const x = Math.max(0, Number.isFinite(c) ? c : 0) * exposure;
  if (mode === 'linear') return Math.min(1, x);
  if (mode === 'srgb') {
    const y = Math.min(1, x);
    return y <= 0.0031308 ? 12.92 * y : 1.055 * Math.pow(y, 1 / 2.4) - 0.055;
  }
  if (mode === 'aces') {
    const a = 2.51, b = 0.03, c2 = 2.43, d = 0.59, e = 0.14;
    return Math.min(1, Math.max(0, (x * (a * x + b)) / (x * (c2 * x + d) + e)));
  }
  // reinhard（默认）
  return x / (1 + x);
}
