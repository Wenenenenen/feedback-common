/**
 * unfolded-hatch-tracer 核心引擎（无 DOM 依赖，可在浏览器与 Node 中运行）。
 *
 * 算法要点：
 *  - 整条刻纹在「穿面展开坐标系 U2」中是一条直线：起点面用保长仿射映射到 2D，
 *    方向由 at -> toward 的重心参考点给出；
 *  - 每进入一个共边邻面，就把邻面绕共边刚性展平到同一 U2 平面、放在当前面的
 *    对侧，共边两端的 U2 坐标保持不动，因此射线方向在 U2 中始终不变；
 *  - 每段长度等于 U2 中的行进距离（展平是等距变换），与世界长度一致；
 *  - 出口分类优先级：长度恰好用尽（记 length）> 顶点（同点兼边记顶点）>
 *    手设禁行边 > 非流形边 > 开放边 > 普通共边（跨面继续）。
 */

export const STOP_REASON = Object.freeze({
  LENGTH: 'length',
  VERTEX: 'vertex',
  OPEN_EDGE: 'open_edge',
  NONMANIFOLD_EDGE: 'nonmanifold_edge',
  BLOCKED_EDGE: 'blocked_edge',
  ERROR: 'error',
});

export const STOP_REASON_CN = Object.freeze({
  length: '长度到达',
  vertex: '顶点终止',
  open_edge: '开放边终止',
  nonmanifold_edge: '非流形边终止',
  blocked_edge: '禁行边终止',
  error: '追踪出错',
});

export const APP_FORMAT = 'unfolded-hatch-trace/1';

export class TraceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TraceError';
  }
}

/* ---------------- 基础向量 / 数值工具 ---------------- */

const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm3 = (a) => Math.hypot(a[0], a[1], a[2]);
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const sub2 = (a, b) => [a[0] - b[0], a[1] - b[1]];
const add2 = (a, b) => [a[0] + b[0], a[1] + b[1]];
const scale2 = (a, s) => [a[0] * s, a[1] * s];
const dot2 = (a, b) => a[0] * b[0] + a[1] * b[1];
const cross2 = (a, b) => a[0] * b[1] - a[1] * b[0];
const norm2 = (a) => Math.hypot(a[0], a[1]);
const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** 解析数字或分数字符串，如 "1/3"、"-2/5"、"0.5"。 */
export function parseScalar(v, label = '数值') {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TraceError(`${label} 不是有限数: ${String(v)}`);
    return v;
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === '') throw new TraceError(`${label} 为空`);
    const frac = s.match(
      /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*\/\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/,
    );
    if (frac) {
      const den = Number(frac[2]);
      if (den === 0) throw new TraceError(`${label} 的分母为 0: ${s}`);
      const num = Number(frac[1]);
      if (!Number.isFinite(num) || !Number.isFinite(den)) {
        throw new TraceError(`${label} 无法解析分数: ${s}`);
      }
      return num / den;
    }
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  throw new TraceError(`${label} 无法解析为数字或分数: ${JSON.stringify(v)}`);
}

/** 解析三重心坐标并归一化（输入约定和为 1，允许浮点/分数误差）。 */
export function parseBary(v, label) {
  if (!Array.isArray(v) || v.length !== 3) {
    throw new TraceError(`${label} 必须是长度为 3 的重心坐标数组`);
  }
  const w = v.map((x, i) => parseScalar(x, `${label}[${i}]`));
  const sum = w[0] + w[1] + w[2];
  if (!Number.isFinite(sum) || Math.abs(sum) < 1e-12) {
    throw new TraceError(`${label} 重心坐标之和非法: ${sum}`);
  }
  if (Math.abs(sum - 1) > 1e-6) {
    throw new TraceError(`${label} 重心坐标之和应为 1，实际为 ${sum}`);
  }
  return w.map((x) => x / sum);
}

/** 无向边的规范键：顶点索引小者在前。 */
export function edgeKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function edgePair(key) {
  const [a, b] = key.split('|').map(Number);
  return [a, b];
}

/* ---------------- 网格构建与拓扑 ---------------- */

export function buildMesh(doc) {
  if (!doc || typeof doc !== 'object') throw new TraceError('输入 JSON 必须是对象');
  if (!Array.isArray(doc.vertices) || doc.vertices.length < 3) {
    throw new TraceError('vertices 至少包含 3 个三维顶点');
  }
  const vertices = doc.vertices.map((p, i) => {
    if (!Array.isArray(p) || p.length < 2) {
      throw new TraceError(`vertices[${i}] 必须是坐标数组 [x,y,z]（或 [x,y]）`);
    }
    const x = parseScalar(p[0], `vertices[${i}].x`);
    const y = parseScalar(p[1], `vertices[${i}].y`);
    const z = p.length >= 3 ? parseScalar(p[2], `vertices[${i}].z`) : 0;
    if (![x, y, z].every(Number.isFinite)) {
      throw new TraceError(`vertices[${i}] 含非有限坐标`);
    }
    return [x, y, z];
  });

  if (!Array.isArray(doc.faces) || doc.faces.length === 0) {
    throw new TraceError('faces 不能为空');
  }
  const faces = doc.faces.map((f, fi) => {
    if (!Array.isArray(f) || f.length !== 3) {
      throw new TraceError(`faces[${fi}] 必须是三个零基顶点索引`);
    }
    const idx = f.map((x) => {
      const n = typeof x === 'number' ? x : parseScalar(x, `faces[${fi}]`);
      if (!Number.isInteger(n) || n < 0 || n >= vertices.length) {
        throw new TraceError(`faces[${fi}] 顶点索引越界: ${JSON.stringify(x)}`);
      }
      return n;
    });
    if (idx[0] === idx[1] || idx[1] === idx[2] || idx[2] === idx[0]) {
      throw new TraceError(`faces[${fi}] 存在重复顶点，属于退化三角形`);
    }
    const [a, b, c] = idx;
    const ab = dist3(vertices[a], vertices[b]);
    const ac = dist3(vertices[a], vertices[c]);
    const area2 = norm3(cross3(sub3(vertices[b], vertices[a]), sub3(vertices[c], vertices[a])));
    if (!(area2 > 1e-14 * ab * ac)) {
      throw new TraceError(`faces[${fi}] 三角形退化（面积为 0）`);
    }
    return idx;
  });

  // 边 -> 邻接面出现记录
  const edgeMap = new Map();
  const edgeList = [];
  const addOccurrence = (a, b, face, local) => {
    const key = edgeKey(a, b);
    let e = edgeMap.get(key);
    if (!e) {
      e = { key, a: Math.min(a, b), b: Math.max(a, b), occurrences: [] };
      edgeMap.set(key, e);
      edgeList.push(e);
    }
    e.occurrences.push({ face, local });
  };
  faces.forEach((f, fi) => {
    addOccurrence(f[0], f[1], fi, 0); // 局部边 0: v0-v1
    addOccurrence(f[1], f[2], fi, 1); // 局部边 1: v1-v2
    addOccurrence(f[2], f[0], fi, 2); // 局部边 2: v2-v0
  });

  const blocked = new Set();
  const blockedWarnings = [];
  const blockedRaw = doc.blocked ?? [];
  if (!Array.isArray(blockedRaw)) throw new TraceError('blocked 必须是边对数组');
  blockedRaw.forEach((pair, i) => {
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new TraceError(`blocked[${i}] 必须是两个顶点索引 [a,b]`);
    }
    const [a, b] = pair.map((x) => (typeof x === 'number' ? x : parseScalar(x, `blocked[${i}]`)));
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 ||
      a >= vertices.length || b >= vertices.length || a === b) {
      throw new TraceError(`blocked[${i}] 边索引非法: ${JSON.stringify(pair)}`);
    }
    const key = edgeKey(a, b);
    blocked.add(key);
    if (!edgeMap.has(key)) {
      blockedWarnings.push(`blocked[${i}] 的边 [${a},${b}] 不在任何面上，已忽略`);
    }
  });

  let scale = 1;
  for (const p of vertices) {
    scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
  }

  return {
    vertices,
    faces,
    edgeMap,
    edgeList,
    blocked,
    blockedWarnings,
    scale,
    vertexCount: vertices.length,
    faceCount: faces.length,
    edgeCount: edgeList.length,
  };
}

/* ---------------- 重心坐标与 2D 展开帧 ---------------- */

function baryPoint2(uv, w) {
  return [
    w[0] * uv[0][0] + w[1] * uv[1][0] + w[2] * uv[2][0],
    w[0] * uv[0][1] + w[1] * uv[1][1] + w[2] * uv[2][1],
  ];
}

/** 由 2D 展开三角形求 q 的重心坐标（顺序与 uv 顶点一致）。 */
export function baryCoords2(uv, q) {
  const [A, B, C] = uv;
  const den = cross2(sub2(B, A), sub2(C, A));
  if (Math.abs(den) < 1e-18) return [1 / 3, 1 / 3, 1 / 3];
  const lB = cross2(sub2(q, A), sub2(C, A)) / den;
  const lC = cross2(sub2(B, A), sub2(q, A)) / den;
  return [1 - lB - lC, lB, lC];
}

function baryPoint3(mesh, fi, w) {
  const f = mesh.faces[fi];
  const V = mesh.vertices;
  return [
    w[0] * V[f[0]][0] + w[1] * V[f[1]][0] + w[2] * V[f[2]][0],
    w[0] * V[f[0]][1] + w[1] * V[f[1]][1] + w[2] * V[f[2]][1],
    w[0] * V[f[0]][2] + w[1] * V[f[1]][2] + w[2] * V[f[2]][2],
  ];
}

function map2To3(mesh, fi, uv, q2) {
  return baryPoint3(mesh, fi, baryCoords2(uv, q2));
}

/** 起始面的规范保长映射：局部顶点 0 -> 原点，1 -> (+x,0)，2 -> y>0 一侧。 */
function initialFrame(mesh, fi) {
  const f = mesh.faces[fi];
  const V = mesh.vertices;
  const O = V[f[0]];
  const e1 = sub3(V[f[1]], O);
  const len1 = norm3(e1);
  const ex = scale3(e1, 1 / len1);
  const q = sub3(V[f[2]], O);
  const x = dot3(q, ex);
  const h = Math.sqrt(Math.max(0, dot3(q, q) - x * x));
  return { uv: [[0, 0], [len1, 0], [x, h]] };
}

/**
 * 把邻面 nface 绕共边 key 展平到当前 U2 坐标系：
 * 共边两端沿用当前帧的 U2 位置，邻面第三顶点放在当前面第三顶点的对侧，
 * 并保持到共边两端的真实距离（刚性等距）。
 */
function unfoldFrame(mesh, curFace, curFrame, key, nface) {
  const [a, b] = edgePair(key);
  const cf = mesh.faces[curFace];
  const nf = mesh.faces[nface];
  const A = curFrame.uv[cf.indexOf(a)];
  const B = curFrame.uv[cf.indexOf(b)];
  const V = mesh.vertices;

  const edgeLen3 = dist3(V[a], V[b]);
  const edgeDir2 = scale2(sub2(B, A), 1 / dist2(A, B)); // U2 单位方向

  const cId = nf.find((v) => v !== a && v !== b);
  const C3 = V[cId];
  const r0 = dist3(C3, V[a]);
  const r1 = dist3(C3, V[b]);
  const along = (r0 * r0 - r1 * r1 + edgeLen3 * edgeLen3) / (2 * edgeLen3);
  const height = Math.sqrt(Math.max(0, r0 * r0 - along * along));
  const perp = [-edgeDir2[1], edgeDir2[0]];

  const base = add2(A, scale2(edgeDir2, along));
  const C1 = add2(base, scale2(perp, height));
  const C2 = add2(base, scale2(perp, -height));

  const curThirdId = cf.find((v) => v !== a && v !== b);
  const Cur = curFrame.uv[cf.indexOf(curThirdId)];
  const edgeVec = sub2(B, A);
  const sideCur = cross2(edgeVec, sub2(Cur, A));
  const side1 = cross2(edgeVec, sub2(C1, A));
  // 选择与当前面第三顶点异侧的候选，即“展平后位于共边另一侧”。
  const Cp = sideCur * side1 < 0 ? C1 : C2;

  const nuv = [null, null, null];
  nuv[nf.indexOf(a)] = A;
  nuv[nf.indexOf(b)] = B;
  nuv[nf.indexOf(cId)] = Cp;
  return { uv: nuv };
}

/* ---------------- 射线与三角形求最近出口 ---------------- */

const LOCAL_EDGES = [[0, 1], [1, 2], [2, 0]];

/**
 * 在当前面的 U2 三角形内，求从 p 沿单位方向 d 的最近前向边界交点。
 * excludeKey 为进入本面时经过的共边（起点落在该边上，需排除 t=0 自交）。
 */
function findExit(mesh, face, frame, p, d, excludeKey, eps) {
  const f = mesh.faces[face];
  const uv = frame.uv;
  const hits = [];

  for (let li = 0; li < 3; li += 1) {
    const [i, j] = LOCAL_EDGES[li];
    const key = edgeKey(f[i], f[j]);
    if (key === excludeKey) continue;
    const A = uv[i];
    const B = uv[j];
    const e = sub2(B, A);
    const den = cross2(d, e);
    if (Math.abs(den) < 1e-15 * Math.max(1, norm2(e))) continue; // 平行
    const ap = sub2(A, p);
    const t = cross2(ap, e) / den;
    const u = cross2(ap, d) / den; // A + u e
    if (t < -eps) continue;
    if (u < -1e-9 || u > 1 + 1e-9) continue;
    hits.push({ t: Math.max(t, 0), u, li, key, local: li, A, B });
  }

  if (hits.length === 0) return null;
  hits.sort((h1, h2) => h1.t - h2.t);
  const tMin = hits[0].t;
  const X = [p[0] + d[0] * tMin, p[1] + d[1] * tMin];

  // 顶点判定：交点到三角形任一 U2 顶点足够近，则记为该全局顶点。
  let vertexLocal = -1;
  let vertexDist = Infinity;
  for (let k = 0; k < 3; k += 1) {
    const dd = dist2(X, uv[k]);
    if (dd < vertexDist) {
      vertexDist = dd;
      vertexLocal = k;
    }
  }
  const vertexId = vertexDist <= eps ? f[vertexLocal] : null;

  const chosen = hits[0];
  return {
    t: tMin,
    X,
    key: chosen.key,
    local: chosen.local,
    u: chosen.u,
    vertexId,
    vertexDist,
    hits,
  };
}

/* ---------------- 主追踪 ---------------- */

/**
 * 执行刻纹追踪。
 * @param {object} doc 输入 JSON（格式见 samples/unfolded-hatch.json）
 * @param {object} [options]
 * @param {number} [options.maxSteps=500000] 穿面步数安全上限
 * @returns {object} 完整结果（含每段 3D 端点、重心、长度、穿面顺序与停因，
 *                   以及供展开视图使用的 view 数据）
 */
export function trace(doc, options = {}) {
  const maxSteps = options.maxSteps ?? 500000;
  const mesh = buildMesh(doc);
  const scale = Math.max(mesh.scale, parseScalar(doc.trace?.length ?? 0) || 0, 1);
  const eps = 1e-9 * scale; // 几何重合/顶点吸附容差（远小于 1e-6 端点精度要求）
  const lenEps = 1e-9 * scale; // 长度恰好用尽的等值带

  const tr = doc.trace;
  if (!tr || typeof tr !== 'object') throw new TraceError('缺少 trace 起线参数');

  const face0 = Number(tr.face);
  if (!Number.isInteger(face0) || face0 < 0 || face0 >= mesh.faces.length) {
    throw new TraceError(`trace.face 起始面索引越界: ${JSON.stringify(tr.face)}`);
  }
  const atW = parseBary(tr.at, 'trace.at');
  const towardW = parseBary(tr.toward, 'trace.toward');
  const length = parseScalar(tr.length, 'trace.length');
  if (length < 0) throw new TraceError('trace.length 不能为负数');

  // 严格面内：at 的三个重心分量都必须为正。
  if (atW.some((w) => w <= 1e-10)) {
    throw new TraceError('trace.at 必须是严格面内点（三个重心分量均需为正）');
  }

  const at3 = baryPoint3(mesh, face0, atW);
  const toward3 = baryPoint3(mesh, face0, towardW);
  const d3Raw = sub3(toward3, at3);
  const d3Len = norm3(d3Raw);
  if (!(d3Len > 1e-12 * scale)) {
    throw new TraceError('trace.at 与 trace.toward 重合，方向为零，无法起线');
  }
  const direction3 = scale3(d3Raw, 1 / d3Len);

  const frame0 = initialFrame(mesh, face0);
  const p0 = baryPoint2(frame0.uv, atW);
  const pToward2 = baryPoint2(frame0.uv, towardW);
  const d2Raw = sub2(pToward2, p0);
  const d2Len = norm2(d2Raw);
  const d2 = scale2(d2Raw, 1 / d2Len); // U2 中单位方向；整条展开链中保持不变

  const blockedPairs = [...mesh.blocked]
    .sort()
    .map((k) => edgePair(k));

  const result = {
    format: APP_FORMAT,
    ok: true,
    params: {
      face: face0,
      atBary: atW,
      towardBary: towardW,
      length,
      start: at3,
      toward: toward3,
      direction: direction3,
    },
    blocked: blockedPairs,
    warnings: [...mesh.blockedWarnings],
    segments: [],
    stop: null,
    stats: {
      vertices: mesh.vertexCount,
      faces: mesh.faceCount,
      edges: mesh.edgeCount,
      segments: 0,
      crossings: 0,
      traveled: 0,
      maxStepReached: false,
    },
  };

  // 长度为 0：直接在起点按长度到达结束，不产生片段。
  if (length === 0) {
    result.stop = {
      reason: STOP_REASON.LENGTH,
      point: at3,
      face: face0,
      vertexId: null,
      edge: null,
      incidentFaces: null,
      traveled: 0,
      requestedLength: 0,
    };
    result.stats.traveled = 0;
    return result;
  }

  const segments = result.segments;
  const faceOrder = [];
  const faceOrders = new Map(); // faceId -> [segmentOrder...]

  let face = face0;
  let frame = frame0;
  let p2 = p0; // 当前段起点在 U2 中的位置
  let entry3 = at3; // 当前段起点的 3D 坐标（跨棱时复用上一段终点，保证逐点连续）
  let entryKey = null;
  let traveled = 0;
  let steps = 0;

  const recordFace = (fi, order) => {
    faceOrder.push(fi);
    if (!faceOrders.has(fi)) faceOrders.set(fi, []);
    faceOrders.get(fi).push(order);
  };

  const makeSegment = ({ from3, to3, fromBary, toBary, segLength, edgeIn, edgeOut, endReason, view }) => ({
    order: segments.length,
    face,
    from: from3,
    to: to3,
    fromBary,
    toBary,
    length: segLength,
    edgeIn: edgeIn ? edgePair(edgeIn) : null,
    edgeOut: edgeOut ? edgePair(edgeOut) : null,
    endReason,
    view,
  });

  while (true) {
    steps += 1;
    if (steps > maxSteps) {
      result.ok = false;
      result.stats.maxStepReached = true;
      result.stop = {
        reason: STOP_REASON.ERROR,
        point: map2To3(mesh, face, frame.uv, p2),
        face,
        vertexId: null,
        edge: null,
        incidentFaces: null,
        traveled,
        requestedLength: length,
        message: `穿面步数超过安全上限 ${maxSteps}，请检查参数或网格`,
      };
      break;
    }

    const remaining = length - traveled;
    if (!(remaining > 0)) {
      result.stop = {
        reason: STOP_REASON.LENGTH,
        point: entry3,
        face,
        vertexId: null,
        edge: null,
        incidentFaces: null,
        traveled,
        requestedLength: length,
      };
      break;
    }

    // 段起点在当前面中的重心坐标（跨棱后 p2 落在新面的共边上）。
    const entryBary = baryCoords2(frame.uv, p2);

    const exit = findExit(mesh, face, frame, p2, d2, entryKey, eps);
    if (!exit) {
      result.ok = false;
      result.stop = {
        reason: STOP_REASON.ERROR,
        point: map2To3(mesh, face, frame.uv, p2),
        face,
        vertexId: null,
        edge: entryKey ? edgePair(entryKey) : null,
        incidentFaces: null,
        traveled,
        requestedLength: length,
        message: '当前面内未能求得射线出口（可能方向与边平行或数值异常）',
      };
      break;
    }

    const { t: tExit, X, vertexId } = exit;
    const exitBary = baryCoords2(frame.uv, X);
    const exit3 = baryPoint3(mesh, face, exitBary);
    const exitView = { uv: frame.uv.map((q) => [q[0], q[1]]), from2: [p2[0], p2[1]], to2: [X[0], X[1]] };

    // 1) 长度在到达出口之前（或恰好在出口等值带内）用尽：优先记长度到达。
    if (remaining <= tExit + lenEps) {
      let tEnd;
      let end2;
      if (remaining >= tExit - lenEps) {
        // 长度与出口重合（含浮点误差）：终点吸附到交点，原因仍记 length。
        tEnd = tExit;
        end2 = X;
      } else {
        tEnd = remaining;
        end2 = [p2[0] + d2[0] * remaining, p2[1] + d2[1] * remaining];
      }
      const endBary = baryCoords2(frame.uv, end2);
      const end3 = baryPoint3(mesh, face, endBary);
      const seg = makeSegment({
        from3: entry3,
        to3: end3,
        fromBary: entryBary,
        toBary: endBary,
        segLength: tEnd,
        edgeIn: entryKey,
        edgeOut: exit.key,
        endReason: STOP_REASON.LENGTH,
        view: { uv: frame.uv.map((q) => [q[0], q[1]]), from2: [p2[0], p2[1]], to2: [end2[0], end2[1]] },
      });
      segments.push(seg);
      recordFace(face, seg.order);
      traveled += tEnd;
      result.stop = {
        reason: STOP_REASON.LENGTH,
        point: end3,
        face,
        vertexId: null,
        edge: vertexId != null ? null : edgePair(exit.key),
        exitVertexId: vertexId,
        exitEdge: edgePair(exit.key),
        incidentFaces: null,
        traveled,
        requestedLength: length,
        exactAtExit: Math.abs(remaining - tExit) <= lenEps,
      };
      break;
    }

    // 2) 完整走到出口且仍有剩余长度：先记录本段（穿面片段）。
    const seg = makeSegment({
      from3: entry3,
      to3: exit3,
      fromBary: entryBary,
      toBary: exitBary,
      segLength: tExit,
      edgeIn: entryKey,
      edgeOut: exit.key,
      endReason: 'cross',
      view: exitView,
    });
    segments.push(seg);
    recordFace(face, seg.order);
    traveled += tExit;

    // 2a) 同点同时碰到顶点和边：一律记顶点（最高优先级的终止几何原因）。
    if (vertexId != null) {
      seg.endReason = STOP_REASON.VERTEX;
      result.stop = {
        reason: STOP_REASON.VERTEX,
        point: exit3,
        face,
        vertexId,
        edge: edgePair(exit.key),
        incidentFaces: null,
        traveled,
        requestedLength: length,
      };
      break;
    }

    const edgeInfo = mesh.edgeMap.get(exit.key);

    // 2b) 手设禁行边。
    if (mesh.blocked.has(exit.key)) {
      seg.endReason = STOP_REASON.BLOCKED_EDGE;
      result.stop = {
        reason: STOP_REASON.BLOCKED_EDGE,
        point: exit3,
        face,
        vertexId: null,
        edge: edgePair(exit.key),
        incidentFaces: edgeInfo.occurrences.map((o) => o.face),
        traveled,
        requestedLength: length,
      };
      break;
    }

    // 2c) 开放边（仅一个邻接面，即边界）。
    if (edgeInfo.occurrences.length === 1) {
      seg.endReason = STOP_REASON.OPEN_EDGE;
      result.stop = {
        reason: STOP_REASON.OPEN_EDGE,
        point: exit3,
        face,
        vertexId: null,
        edge: edgePair(exit.key),
        incidentFaces: edgeInfo.occurrences.map((o) => o.face),
        traveled,
        requestedLength: length,
      };
      break;
    }

    // 2d) 非流形边（三个及以上面共用）。
    if (edgeInfo.occurrences.length > 2) {
      seg.endReason = STOP_REASON.NONMANIFOLD_EDGE;
      result.stop = {
        reason: STOP_REASON.NONMANIFOLD_EDGE,
        point: exit3,
        face,
        vertexId: null,
        edge: edgePair(exit.key),
        incidentFaces: edgeInfo.occurrences.map((o) => o.face),
        traveled,
        requestedLength: length,
      };
      break;
    }

    // 2e) 普通共边（恰两个面）：展平邻面并沿原直线继续。
    const nbrOcc = edgeInfo.occurrences.find((o) => o.face !== face);
    const nface = nbrOcc.face;
    frame = unfoldFrame(mesh, face, frame, exit.key, nface);
    face = nface;
    p2 = X; // 同一交点在 U2 中的位置（共边两端映射一致）
    entry3 = exit3; // 复用同一 3D 点，保证相邻片段端点严格相同
    entryKey = exit.key;
    result.stats.crossings += 1;
  }

  result.stats.segments = segments.length;
  result.stats.traveled = traveled;
  result.stats.revisits = [...faceOrders.entries()]
    .filter(([, orders]) => orders.length > 1)
    .map(([fi, orders]) => ({ face: fi, orders: [...orders] }));

  return result;
}

/** 生成可下载/可贴出的导出对象（只含公开字段，不含视图辅助数据）。 */
export function serializeResult(result) {
  return {
    format: result.format,
    generatedAt: new Date().toISOString(),
    input: {
      vertexCount: result.stats.vertices,
      faceCount: result.stats.faces,
      edgeCount: result.stats.edges,
      trace: {
        face: result.params.face,
        at: result.params.atBary,
        toward: result.params.towardBary,
        length: result.params.length,
      },
    },
    start: {
      face: result.params.face,
      atBarycentric: result.params.atBary,
      at: result.params.start,
      towardBarycentric: result.params.towardBary,
      toward: result.params.toward,
      direction: result.params.direction,
      length: result.params.length,
    },
    blockedEdges: result.blocked.map(([a, b]) => [a, b]),
    segments: result.segments.map((s) => ({
      order: s.order,
      face: s.face,
      from: s.from,
      to: s.to,
      fromBarycentric: s.fromBary,
      toBarycentric: s.toBary,
      length: s.length,
      edgeIn: s.edgeIn,
      edgeOut: s.edgeOut,
      endReason: s.endReason,
    })),
    stop: {
      reason: result.stop.reason,
      reasonChinese: STOP_REASON_CN[result.stop.reason] ?? result.stop.reason,
      point: result.stop.point,
      face: result.stop.face,
      vertexId: result.stop.vertexId,
      edge: result.stop.edge,
      incidentFaces: result.stop.incidentFaces,
      traveledLength: result.stop.traveled,
      requestedLength: result.stop.requestedLength,
      exactAtExit: result.stop.exactAtExit ?? null,
      message: result.stop.message ?? null,
    },
    stats: {
      segmentCount: result.stats.segments,
      crossingCount: result.stats.crossings,
      traveledLength: result.stats.traveled,
      revisitFaces: result.stats.revisits,
      warnings: result.warnings,
    },
  };
}

/** 便捷方法：直接从输入文档得到导出 JSON 字符串。 */
export function traceToExportJSON(doc, options) {
  return JSON.stringify(serializeResult(trace(doc, options)), null, 2);
}
