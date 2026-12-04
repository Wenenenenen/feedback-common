// engine.js — 贴色校样核心：导入解析、源实例仿射、定向筛选、BVH 最近点、重心插值
// 浏览器 / Node 通用，零依赖。规范见 samples/surface-transfer.json 的 format 说明与任务验收点：
//  - 顶点为局部坐标；triangles 每张面有全局唯一 id、零基 v、材质号与逐角线性 RGB
//  - transform 为局部→世界的三行四列仿射矩阵（行主序）
//  - query 的 p/n 在世界坐标；materials 为许可材质；maxD2 为平方距离上限
//  - 几何/距离允许数字或分数字符串（如 "1/2"）
//  - 只保留：材质获准、变换后有向叉积 · 查询法线 > 0（严格正）、非退化的面
//  - 最近点可落在面内/边/顶点；d2 恰等于 maxD2 也接收；同距取小全局面号
//  - 按胜出面 v 顺序的重心权插值三个角色（R/G/B），未命中 color 为 null

'use strict';

const VERSION = 1;
const RESULT_FORMAT = 'surface-attribute-transfer/result';

// 决策容差（只用于浮点边界/平局的等价判定，远小于 1e-6 的数值验收误差）
const GATE_REL = 1e-10;    // d2 <= maxD2 时允许的浮点越界带（相对 maxD2）
const TIE_REL = 1e-9;     // 同距等价带（相对距离尺度），带内视为同距并取小面号
const DEGEN_SINE2 = 1e-14; // |cross|^2 / (|ab|^2|ac|^2) 低于此值视为退化（正弦角平方）
const BVH_LEAF = 6;        // BVH 叶子最大三角数

// ---------------- 标量 / 向量基础 ----------------

// 数字原样返回；分数字符串 "a/b"（a、b 可为小数、带符号、含空白）按 IEEE double 相除；
// 普通数字字符串走 Number。无法解析返回 NaN。
function parseScalar(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (v === null || v === undefined || typeof v === 'boolean') return NaN;
  const s = String(v).trim();
  if (s === '') return NaN;
  const slash = s.indexOf('/');
  if (slash >= 0) {
    const a = s.slice(0, slash).trim();
    const b = s.slice(slash + 1).trim();
    if (a.length > 0 && b.length > 0 && b.indexOf('/') < 0) {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb) && nb !== 0) return na / nb;
    }
    return NaN;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function parseVec3(a) {
  if (!Array.isArray(a) || a.length < 3) return [NaN, NaN, NaN];
  return [parseScalar(a[0]), parseScalar(a[1]), parseScalar(a[2])];
}

function sub3(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function add3(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function scale3(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function dist2(a, b) {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

// 三行四列仿射：世界 = M · [x,y,z,1]
function applyAffine(m, p) {
  return [
    m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
    m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
    m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3],
  ];
}

function identityTransform() {
  return [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]];
}

function parseTransform(t) {
  if (!Array.isArray(t) || t.length < 3) return identityTransform();
  const m = [];
  for (let r = 0; r < 3; r++) {
    const row = Array.isArray(t[r]) ? t[r] : [];
    m.push([
      parseScalar(row[0]), parseScalar(row[1]), parseScalar(row[2]), parseScalar(row[3]),
    ]);
    // 缺省按单位仿射补
    for (let c = 0; c < 4; c++) if (!Number.isFinite(m[r][c])) m[r][c] = (c === r ? 1 : 0);
  }
  return m;
}

// ---------------- 点到三角形最近点（Ericson 分支法，同时给重心权） ----------------
// 返回 { d2, q:[x,y,z], w:[wA,wB,wC] }，w 对应 A=v[0]、B=v[1]、C=v[2] 的角顺序。
// 最近点落在边/顶点时，w 直接取该特征的重心坐标（顶点处为 0/1 精确权重）。
function closestPointOnTriangle(p, a, b, c) {
  const ab = sub3(b, a);
  const ac = sub3(c, a);
  const ap = sub3(p, a);
  const d1 = dot3(ab, ap);
  const d2v = dot3(ac, ap);

  // 顶点 A 外侧
  if (d1 <= 0 && d2v <= 0) {
    return { d2: dist2(p, a), q: a.slice(), w: [1, 0, 0], feature: 'vertex-A' };
  }

  const bp = sub3(p, b);
  const d3 = dot3(ab, bp);
  const d4 = dot3(ac, bp);

  // 顶点 B 外侧
  if (d3 >= 0 && d4 <= d3) {
    return { d2: dist2(p, b), q: b.slice(), w: [0, 1, 0], feature: 'vertex-B' };
  }

  // 边 AB 区域
  const vc = d1 * d4 - d3 * d2v;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3); // = d1 / |ab|^2，理论 ∈ [0,1]
    const q = add3(a, scale3(ab, v));
    return { d2: dist2(p, q), q, w: [1 - v, v, 0], feature: 'edge-AB' };
  }

  const cp = sub3(p, c);
  const d5 = dot3(ab, cp);
  const d6 = dot3(ac, cp);

  // 顶点 C 外侧
  if (d6 >= 0 && d5 <= d6) {
    return { d2: dist2(p, c), q: c.slice(), w: [0, 0, 1], feature: 'vertex-C' };
  }

  // 边 AC 区域
  const vb = d5 * d2v - d1 * d6;
  if (vb <= 0 && d2v >= 0 && d6 <= 0) {
    const w = d2v / (d2v - d6); // = d2 / |ac|^2
    const q = add3(a, scale3(ac, w));
    return { d2: dist2(p, q), q, w: [1 - w, 0, w], feature: 'edge-AC' };
  }

  // 边 BC 区域
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); // Q = B + w*(C-B)
    const q = add3(b, scale3(sub3(c, b), w));
    return { d2: dist2(p, q), q, w: [0, 1 - w, w], feature: 'edge-BC' };
  }

  // 面内：重心权 (u,v,w)，Q = A + v*ab + w*ac
  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const u = 1 - v - w;
  const q = add3(a, add3(scale3(ab, v), scale3(ac, w)));
  return { d2: dist2(p, q), q, w: [u, v, w], feature: 'interior' };
}

// 点到轴对齐包围盒的平方距离
function pointAabbDist2(p, mn, mx) {
  let d2 = 0;
  for (let k = 0; k < 3; k++) {
    const d = p[k] < mn[k] ? mn[k] - p[k] : (p[k] > mx[k] ? p[k] - mx[k] : 0);
    d2 += d * d;
  }
  return d2;
}

function aabbOfPoints(pts) {
  const mn = [Infinity, Infinity, Infinity];
  const mx = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < mn[k]) mn[k] = p[k];
      if (p[k] > mx[k]) mx[k] = p[k];
    }
  }
  return { min: mn, max: mx };
}

function expandAabb(box, p) {
  for (let k = 0; k < 3; k++) {
    if (p[k] < box.min[k]) box.min[k] = p[k];
    if (p[k] > box.max[k]) box.max[k] = p[k];
  }
}

// ---------------- 输入解析与场景构建 ----------------

// 接受已解析对象或 JSON 字符串；返回规范化的原始结构（标量仍可能是分数字符串）。
function parseInput(input) {
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (e) {
      throw makeError('BAD_JSON', 'JSON 解析失败：' + e.message);
    }
  }
  if (!data || typeof data !== 'object') throw makeError('BAD_INPUT', '输入需为 JSON 对象');
  if (!Array.isArray(data.sources)) throw makeError('BAD_INPUT', '缺少 sources 数组');
  if (!Array.isArray(data.queries)) throw makeError('BAD_INPUT', '缺少 queries 数组');
  return data;
}

function makeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function materialKey(m) {
  const n = parseScalar(m);
  return Number.isFinite(n) ? n : String(m);
}

// 构建世界坐标场景：变换顶点、计算有向叉积/退化标记、按材质建 BVH。
function buildScene(input) {
  const data = parseInput(input);

  const triangles = [];
  const materialGroups = new Map(); // materialKey -> Tri[]
  let degenerateCount = 0;
  let nonFiniteCount = 0;
  const sourceBoxes = [];

  data.sources.forEach((src, si) => {
    if (!src || !Array.isArray(src.vertices)) {
      throw makeError('BAD_SOURCE', 'sources[' + si + '] 缺少 vertices 数组');
    }
    const M = parseTransform(src.transform);
    const worldVerts = src.vertices.map((v) => {
      const lv = parseVec3(v);
      if (!lv.every(Number.isFinite)) nonFiniteCount++;
      return applyAffine(M, lv);
    });

    const srcBox = aabbOfPoints(worldVerts.length ? worldVerts : [[0, 0, 0]]);
    sourceBoxes.push(srcBox);

    const tris = Array.isArray(src.triangles) ? src.triangles : [];
    tris.forEach((t, ti) => {
      if (!t || !Array.isArray(t.v) || t.v.length < 3) {
        throw makeError('BAD_TRIANGLE', 'sources[' + si + '].triangles[' + ti + '] 缺少 v[3]');
      }
      const i0 = t.v[0] | 0, i1 = t.v[1] | 0, i2 = t.v[2] | 0;
      if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= worldVerts.length || i1 >= worldVerts.length || i2 >= worldVerts.length) {
        throw makeError('BAD_TRIANGLE',
          '面 id=' + t.id + ' 的顶点索引越界（' + [i0, i1, i2].join(',') + '，顶点数 ' + worldVerts.length + '）');
      }
      const A = worldVerts[i0], B = worldVerts[i1], C = worldVerts[i2];
      const ab = sub3(B, A);
      const ac = sub3(C, A);
      const n = cross3(ab, ac);
      const area2 = dot3(n, n);
      const edgeProd = dot3(ab, ab) * dot3(ac, ac);
      const degenerate =
        !Number.isFinite(area2) || area2 <= 0 ||
        (edgeProd > 0 && area2 / edgeProd < DEGEN_SINE2);
      if (degenerate) degenerateCount++;

      const rgbIn = Array.isArray(t.rgb) ? t.rgb : [];
      const col = [0, 1, 2].map((k) => {
        const c = Array.isArray(rgbIn[k]) ? rgbIn[k] : [1, 1, 1];
        return [parseScalar(c[0]), parseScalar(c[1]), parseScalar(c[2])];
      });

      const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      expandAabb(box, A); expandAabb(box, B); expandAabb(box, C);

      const matKey = materialKey(t.material);
      const tri = {
        idx: triangles.length,
        id: t.id,                 // 全局唯一面号（按数值比较）
        sourceIndex: si,
        triangleInSource: ti,
        material: t.material,
        materialKey: matKey,
        v: [i0, i1, i2],          // 源实例局部顶点索引（角顺序）
        col,                      // 逐角线性 RGB，与 v 同序
        A, B, C, ab, ac, n, area2,
        degenerate,
        min: box.min, max: box.max,
      };
      triangles.push(tri);
      if (!degenerate) {
        if (!materialGroups.has(matKey)) materialGroups.set(matKey, []);
        materialGroups.get(matKey).push(tri);
      }
    });
  });

  // 规范化查询
  const queries = data.queries.map((q, qi) => {
    if (!q || !Array.isArray(q.p)) throw makeError('BAD_QUERY', 'queries[' + qi + '] 缺少 p');
    const p = parseVec3(q.p);
    const n = Array.isArray(q.n) ? parseVec3(q.n) : [0, 0, 1];
    const mats = Array.isArray(q.materials) ? q.materials.map(materialKey) : null;
    const maxD2Raw = parseScalar(q.maxD2);
    const maxD2 = Number.isFinite(maxD2Raw) ? maxD2Raw : Infinity;
    return { raw: q, index: qi, id: q.id, p, n, materials: mats, maxD2 };
  });

  // 世界包围盒（源面 + 查询点），供查看器取景
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const t of triangles) { expandAabb(bounds, t.A); expandAabb(bounds, t.B); expandAabb(bounds, t.C); }
  for (const q of queries) expandAabb(bounds, q.p);
  if (!Number.isFinite(bounds.min[0])) bounds.min = [-1, -1, -1], bounds.max = [1, 1, 1];

  // 每种材质一棵 BVH（材质许可在树级完成）
  const materialTrees = new Map();
  for (const [matKey, list] of materialGroups) {
    materialTrees.set(matKey, buildBVH(list));
  }

  return {
    format: RESULT_FORMAT,
    data,
    sources: data.sources,
    triangles,
    queries,
    materialTrees,
    bounds,
    stats: {
      sources: data.sources.length,
      triangles: triangles.length,
      nonDegenerate: triangles.length - degenerateCount,
      degenerate: degenerateCount,
      queries: queries.length,
      materials: materialGroups.size,
      nonFiniteCoords: nonFiniteCount,
    },
  };
}

// ---------------- BVH（中位分割，最长轴；叶子存三角引用数组） ----------------

function centroidAxis(t, axis) {
  return (t.A[axis] + t.B[axis] + t.C[axis]) / 3;
}

function buildBVH(tris) {
  const list = tris.slice();

  function build(items) {
    const mn = [Infinity, Infinity, Infinity];
    const mx = [-Infinity, -Infinity, -Infinity];
    for (const t of items) {
      for (let k = 0; k < 3; k++) {
        if (t.min[k] < mn[k]) mn[k] = t.min[k];
        if (t.max[k] > mx[k]) mx[k] = t.max[k];
      }
    }
    const node = { min: mn, max: mx, left: null, right: null, tris: null };
    if (items.length <= BVH_LEAF) {
      node.tris = items;
      return node;
    }
    // 以质心包围盒最长轴中位分割
    const cmn = [Infinity, Infinity, Infinity], cmx = [-Infinity, -Infinity, -Infinity];
    for (const t of items) {
      for (let k = 0; k < 3; k++) {
        const c = centroidAxis(t, k);
        if (c < cmn[k]) cmn[k] = c;
        if (c > cmx[k]) cmx[k] = c;
      }
    }
    let axis = 0;
    const ext = [cmx[0] - cmn[0], cmx[1] - cmn[1], cmx[2] - cmn[2]];
    if (ext[1] > ext[axis]) axis = 1;
    if (ext[2] > ext[axis]) axis = 2;
    items.sort((t1, t2) => centroidAxis(t1, axis) - centroidAxis(t2, axis) || t1.id - t2.id);
    const mid = items.length >> 1;
    node.left = build(items.slice(0, mid));
    node.right = build(items.slice(mid));
    return node;
  }

  return build(list);
}

// ---------------- 单查询求解 ----------------

function interpolateColor(t, w) {
  const out = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const wk = w[k];
    for (let c = 0; c < 3; c++) out[c] += wk * t.col[k][c];
  }
  return out;
}

// 在一棵 BVH 内做带上限的分支限界最近搜索，结果写入 ctx。
function searchTree(root, q, ctx) {
  const p = q.p;
  const nq = q.n;
  const stack = [root];
  let visitedNodes = 0;

  while (stack.length) {
    const node = stack.pop();
    visitedNodes++;
    const bd2 = pointAabbDist2(p, node.min, node.max);
    // 包围盒最近距离已不可能进入当前同距带 → 剪枝
    const prunePad = TIE_REL * Math.max(1, ctx.bestD2) + 1e-12;
    if (bd2 > ctx.bestD2 + prunePad) continue;

    if (node.tris) {
      for (let i = 0; i < node.tris.length; i++) {
        const t = node.tris[i];
        // 定向闸门：变换后有向叉积 · 查询法线 严格为正
        const facing = t.n[0] * nq[0] + t.n[1] * nq[1] + t.n[2] * nq[2];
        if (!(facing > 0)) continue;
        ctx.orientationPass++;
        const cp = closestPointOnTriangle(p, t.A, t.B, t.C);
        ctx.closestTests++;
        consider(t, cp.d2, cp, ctx);
      }
      continue;
    }

    // 子节点按包围盒距离近者先入栈（栈 LIFO → 近的先弹出）
    const dl = pointAabbDist2(p, node.left.min, node.left.max);
    const dr = pointAabbDist2(p, node.right.min, node.right.max);
    if (dl <= dr) {
      stack.push(node.right);
      stack.push(node.left);
    } else {
      stack.push(node.left);
      stack.push(node.right);
    }
  }
  ctx.visitedNodes += visitedNodes;
}

function consider(t, d2, cp, ctx) {
  const limit = ctx.limit;
  const gateEps = GATE_REL * Math.max(1, Math.abs(limit));
  if (d2 > limit + gateEps) return; // 超过平方上限（含浮点带）
  const scale = Math.max(1, Math.abs(d2), Math.abs(ctx.bestD2));
  const tieEps = TIE_REL * scale;
  const tid = typeof t.id === 'number' ? t.id : Number(t.id);
  const idNum = Number.isFinite(tid) ? tid : Infinity;

  if (d2 < ctx.bestD2 - tieEps) {
    ctx.bestD2 = d2;
    ctx.bestId = idNum;
    ctx.best = { t, d2, q: cp.q, w: cp.w, feature: cp.feature };
  } else if (Math.abs(d2 - ctx.bestD2) <= tieEps && idNum < ctx.bestId) {
    // 同距（浮点等价带内）取小面号
    ctx.bestD2 = d2;
    ctx.bestId = idNum;
    ctx.best = { t, d2, q: cp.q, w: cp.w, feature: cp.feature };
  }
}

// 对一个规范化查询执行完整筛选 + 最近点 + 插值，返回导出记录。
function solveQuery(scene, q) {
  const limit = q.maxD2;
  const gateEps = GATE_REL * Math.max(1, Number.isFinite(limit) ? Math.abs(limit) : 1);
  const ctx = {
    limit: Number.isFinite(limit) ? limit : Infinity,
    bestD2: Number.isFinite(limit) ? limit + gateEps : Infinity,
    bestId: Infinity,
    best: null,
    orientationPass: 0,
    closestTests: 0,
    visitedNodes: 0,
    materialTreesVisited: 0,
  };

  for (const [matKey, root] of scene.materialTrees) {
    if (q.materials && !q.materials.includes(matKey)) continue;
    ctx.materialTreesVisited++;
    searchTree(root, q, ctx);
  }

  const checks = {
    materialTrees: ctx.materialTreesVisited,
    orientationPass: ctx.orientationPass,
    closestTests: ctx.closestTests,
    bvhNodes: ctx.visitedNodes,
  };

  if (!ctx.best) {
    return {
      queryId: q.id,
      index: q.index,
      hit: false,
      faceId: null,
      triIndex: null,
      sourceIndex: null,
      material: null,
      d2: null,
      distance: null,
      point: null,
      barycentric: null,
      cornerVertices: null,
      feature: null,
      color: null,
      maxD2: Number.isFinite(limit) ? limit : null,
      checks,
      reason: 'no-eligible-face-within-maxD2',
    };
  }

  const win = ctx.best;
  const t = win.t;
  const color = interpolateColor(t, win.w);
  // 最终边界复核：落在浮点 gate 带内视为恰好等于上限而接收
  const within = win.d2 <= limit + gateEps;
  if (!within) {
    return {
      queryId: q.id, index: q.index, hit: false, faceId: null, triIndex: null,
      sourceIndex: null, material: null, d2: win.d2, distance: Math.sqrt(win.d2),
      point: win.q, barycentric: win.w, cornerVertices: t.v.slice(), feature: win.feature,
      color: null, maxD2: Number.isFinite(limit) ? limit : null, checks,
      reason: 'beyond-maxD2',
    };
  }

  return {
    queryId: q.id,
    index: q.index,
    hit: true,
    faceId: t.id,
    triIndex: t.idx,
    sourceIndex: t.sourceIndex,
    material: t.material,
    materialKey: t.materialKey,
    d2: win.d2,
    distance: Math.sqrt(win.d2),
    point: win.q.slice(),
    barycentric: win.w.slice(),
    cornerVertices: t.v.slice(),
    feature: win.feature,
    color,
    maxD2: Number.isFinite(limit) ? limit : null,
    checks,
    reason: null,
  };
}

// 一次性跑完全部查询（Node 测试 / 外部校验直接调用）。
function runTransfer(input, opts) {
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const scene = buildScene(input);
  const results = new Array(scene.queries.length);
  for (let i = 0; i < scene.queries.length; i++) {
    results[i] = solveQuery(scene, scene.queries[i]);
    if (opts && typeof opts.onProgress === 'function') opts.onProgress(i + 1, scene.queries.length, results[i]);
  }
  const elapsedMs = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
  const hits = results.filter((r) => r.hit).length;
  return {
    format: RESULT_FORMAT,
    version: VERSION,
    generatedAt: new Date().toISOString(),
    engine: 'surface-attribute-transfer-js',
    numericTolerance: 1e-6,
    stats: { ...scene.stats, hits, misses: results.length - hits, elapsedMs: Math.round(elapsedMs * 1000) / 1000 },
    results,
  };
}

// ---------------- 导出序列化 ----------------

function roundTrip(x) { return x; } // 保留 double 最短往返表示，验收容差 1e-6

function resultsToJSON(payload) {
  return JSON.stringify(payload, null, 2);
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// 结果简表 CSV（不含查询点；查询点/上限见 resultsToCSVFull）
function resultsToCSV(results) {
  const header = [
    'queryId', 'hit', 'faceId', 'triIndex', 'sourceIndex', 'material',
    'w0', 'w1', 'w2', 'r', 'g', 'b',
    'd2', 'distance', 'hitX', 'hitY', 'hitZ', 'feature', 'reason',
  ];
  const lines = [header.join(',')];
  for (const r of results) {
    const w = r.barycentric || [null, null, null];
    const c = r.color || [null, null, null];
    const p = r.point || [null, null, null];
    lines.push([
      r.queryId, r.hit ? 1 : 0, r.faceId, r.triIndex, r.sourceIndex, r.material,
      w[0], w[1], w[2], c[0], c[1], c[2],
      r.d2, r.distance, p[0], p[1], p[2], r.feature || '', r.reason || '',
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

// 更完整的 CSV：附带查询点 p 与上限（app 可改用此函数，传入 scene）
function resultsToCSVFull(scene, results) {
  const qById = new Map(scene.queries.map((q) => [q.index, q]));
  const header = [
    'queryId', 'hit', 'faceId', 'triIndex', 'sourceIndex', 'material',
    'w_corner0', 'w_corner1', 'w_corner2', 'r', 'g', 'b',
    'd2', 'distance', 'hitX', 'hitY', 'hitZ',
    'queryX', 'queryY', 'queryZ', 'maxD2', 'feature', 'reason',
  ];
  const lines = [header.join(',')];
  for (const r of results) {
    const q = qById.get(r.index);
    const w = r.barycentric || [null, null, null];
    const c = r.color || [null, null, null];
    const hp = r.point || [null, null, null];
    const qp = q ? q.p : [null, null, null];
    lines.push([
      r.queryId, r.hit ? 1 : 0, r.faceId, r.triIndex, r.sourceIndex, r.material,
      w[0], w[1], w[2], c[0], c[1], c[2],
      r.d2, r.distance, hp[0], hp[1], hp[2],
      qp[0], qp[1], qp[2], r.maxD2, r.feature || '', r.reason || '',
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

const api = {
  VERSION, RESULT_FORMAT,
  parseScalar, parseVec3, parseInput, parseTransform, applyAffine,
  sub3, add3, scale3, dot3, cross3, dist2,
  closestPointOnTriangle, pointAabbDist2, aabbOfPoints,
  buildScene, buildBVH, solveQuery, runTransfer,
  interpolateColor, materialKey, makeError,
  resultsToJSON, resultsToCSV, resultsToCSVFull,
  DEGEN_SINE2, GATE_REL, TIE_REL,
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.SurfaceTransfer = api;
