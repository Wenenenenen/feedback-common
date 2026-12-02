/*!
 * Weighted Straight Skeleton & 3D Roof Engine
 * 自研加权直骨架：加权角平分线 / 边事件 / 凹角分裂 / 并孔 / 并发退化聚类
 * 无任何 CGAL / polyskel / clipper / 现成直骨架或偏置库依赖。
 * UMD：Node 下 module.exports，浏览器下 window.RoofEngine。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RoofEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ============================ 常量与容差 ============================ */
  const CLUSTER_TOL = 1e-9;      // 并发事件聚类容差（约定 1e-9）
  const H_TOL = 1e-9;            // 同一事件高度容差
  const SNAP_TOL = 1e-7;         // 拓扑归属 / 点在线上的数值容差
  const COINC_TOL = 1e-6;        // 重合链判定（坐标尺度相关时另乘尺度）
  const REFLEX_EPS = 1e-10;
  const MAX_HOLES = 16;
  const MAX_VERTS = 256;
  const SLOPE_MIN = 0.1;
  const SLOPE_MAX = 10.0;
  const DBG = typeof process !== 'undefined' && process.env && process.env.ROOF_DEBUG;

  /* ============================ 基础几何 ============================ */
  const TAU = Math.PI * 2;
  function add(a, b) { return { x: a.x + b.x, y: a.y + b.y }; }
  function sub(a, b) { return { x: a.x - b.x, y: a.y - b.y }; }
  function mul(a, k) { return { x: a.x * k, y: a.y * k }; }
  function dot(a, b) { return a.x * b.x + a.y * b.y; }
  function cross(a, b) { return a.x * b.y - a.y * b.x; }
  function len(a) { return Math.hypot(a.x, a.y); }
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function norm(a) { const l = Math.hypot(a.x, a.y) || 1; return { x: a.x / l, y: a.y / l }; }
  function norm3(a) { const l = Math.hypot(a.x, a.y, a.z) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function finitePoint(p) { return p && Number.isFinite(p.x) && Number.isFinite(p.y); }

  // 有向面积（y 向上，CCW 为正）
  function signedArea(pts) {
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      s += a.x * b.y - b.x * a.y;
    }
    return s / 2;
  }

  // 2x2 线性方程组 [a b; c d][x;y]=[e;f]
  function solve2(a, b, c, d, e, f) {
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-14) return null;
    return { x: (e * d - b * f) / det, y: (a * f - e * c) / det };
  }

  // 3x3 高斯消元（部分主元），解 [x,y,h]
  function solve3(m, rhs) {
    const A = [
      [m[0][0], m[0][1], m[0][2], rhs[0]],
      [m[1][0], m[1][1], m[1][2], rhs[1]],
      [m[2][0], m[2][1], m[2][2], rhs[2]],
    ];
    for (let col = 0; col < 3; col++) {
      let piv = col;
      for (let r = col + 1; r < 3; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
      if (Math.abs(A[piv][col]) < 1e-12) return null;
      if (piv !== col) { const t = A[piv]; A[piv] = A[col]; A[col] = t; }
      for (let r = 0; r < 3; r++) {
        if (r === col) continue;
        const k = A[r][col] / A[col][col];
        for (let c = col; c < 4; c++) A[r][c] -= k * A[col][c];
      }
    }
    return { x: A[0][3] / A[0][0], y: A[1][3] / A[1][1], h: A[2][3] / A[2][2] };
  }

  // 线段相交判定（含端点与共线重叠）。返回 true 表示有任何交点。
  function segIntersect(a, b, c, d) {
    const r = sub(b, a), s = sub(d, c);
    const rxs = cross(r, s);
    const qp = sub(c, a);
    const EPS = 1e-10;
    if (Math.abs(rxs) > EPS) {
      const t = cross(qp, s) / rxs;
      const u = cross(qp, r) / rxs;
      return t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS;
    }
    // 平行：共线才可能相交
    if (Math.abs(cross(qp, r)) > EPS * (1 + len(r))) return false;
    const rr = dot(r, r) || 1;
    const t0 = dot(sub(c, a), r) / rr;
    const t1 = dot(sub(d, a), r) / rr;
    const lo = Math.min(t0, t1), hi = Math.max(t0, t1);
    // 与 [0,1] 有重叠
    return hi >= -EPS && lo <= 1 + EPS && (hi - lo > EPS || true);
  }

  // 点到线段距离与投影参数 t（0..1）
  function pointSegInfo(p, a, b) {
    const ab = sub(b, a);
    const L2 = dot(ab, ab) || 1;
    let t = dot(sub(p, a), ab) / L2;
    const tc = clamp(t, 0, 1);
    const q = { x: a.x + ab.x * tc, y: a.y + ab.y * tc };
    return { t, d: dist(p, q), q };
  }

  // 严格点在多边形内（ray casting）；onBoundary 返回 true
  function pointInRing(p, pts) {
    let inside = false, onBoundary = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[j], b = pts[i];
      if (Math.abs(cross(sub(b, a), sub(p, a))) <= 1e-9 * (1 + len(sub(b, a))) &&
          p.x >= Math.min(a.x, b.x) - 1e-9 && p.x <= Math.max(a.x, b.x) + 1e-9 &&
          p.y >= Math.min(a.y, b.y) - 1e-9 && p.y <= Math.max(a.y, b.y) + 1e-9) {
        onBoundary = true;
      }
      if (((a.y > p.y) !== (b.y > p.y)) &&
          (p.x < (b.x - a.x) * (p.y - a.y) / ((b.y - a.y) || 1e-300) + a.x)) {
        inside = !inside;
      }
    }
    return { inside, onBoundary };
  }

  // 耳切法三角化（支持简单凹多边形，输入点按环序）。返回三角形索引数组 [i,j,k,...]
  function earcut(poly) {
    const n = poly.length;
    if (n < 3) return [];
    const idx = [];
    for (let i = 0; i < n; i++) idx.push(i);
    const tris = [];
    const area = signedArea(poly);
    const sign = area >= 0 ? 1 : -1; // 保证耳尖判定方向
    let guard = 0;
    function pointInTri(p, a, b, c) {
      const d1 = cross(sub(p, b), sub(a, b));
      const d2 = cross(sub(p, c), sub(b, c));
      const d3 = cross(sub(p, a), sub(c, a));
      const hasNeg = d1 < -1e-12 || d2 < -1e-12 || d3 < -1e-12;
      const hasPos = d1 > 1e-12 || d2 > 1e-12 || d3 > 1e-12;
      return !(hasNeg && hasPos);
    }
    while (idx.length > 3 && guard++ < n * n + 10) {
      let ear = -1;
      for (let k = 0; k < idx.length; k++) {
        const i0 = idx[(k - 1 + idx.length) % idx.length];
        const i1 = idx[k];
        const i2 = idx[(k + 1) % idx.length];
        const a = poly[i0], b = poly[i1], c = poly[i2];
        const cr = cross(sub(b, a), sub(c, a)) * sign;
        if (cr <= 1e-12) continue; // 非凸耳尖
        let blocked = false;
        for (const m of idx) {
          if (m === i0 || m === i1 || m === i2) continue;
          if (pointInTri(poly[m], a, b, c)) { blocked = true; break; }
        }
        if (!blocked) { ear = k; break; }
      }
      if (ear < 0) {
        // 退化兜底：切掉最接近共线的顶点，避免死循环
        let best = 0, bestCr = Infinity;
        for (let k = 0; k < idx.length; k++) {
          const i0 = idx[(k - 1 + idx.length) % idx.length];
          const i1 = idx[k];
          const i2 = idx[(k + 1) % idx.length];
          const cr = Math.abs(cross(sub(poly[i1], poly[i0]), sub(poly[i2], poly[i0])));
          if (cr < bestCr) { bestCr = cr; best = k; }
        }
        tris.push([idx[(best - 1 + idx.length) % idx.length], idx[best], idx[(best + 1) % idx.length]]);
        idx.splice(best, 1);
      } else {
        const i0 = idx[(ear - 1 + idx.length) % idx.length];
        const i1 = idx[ear];
        const i2 = idx[(ear + 1) % idx.length];
        tris.push([i0, i1, i2]);
        idx.splice(ear, 1);
      }
    }
    if (idx.length === 3) tris.push([idx[0], idx[1], idx[2]]);
    return tris.flat();
  }

  /* ============================ 输入校验 ============================ */
  // 环索引约定：ring 0 = outer；ring r (r>=1) = holes[r-1]
  function validateDoc(doc) {
    const errors = [];
    if (!doc || typeof doc !== 'object') {
      return [{ code: 'bad-doc', ring: null, message: '输入不是有效的 JSON 对象' }];
    }
    const rings = [];
    if (!doc.outer || !Array.isArray(doc.outer.vertices)) {
      errors.push({ code: 'missing-outer', ring: 0, message: '缺少 outer.vertices 外环' });
      return errors;
    }
    rings.push({ role: 'outer', ringIndex: 0, data: doc.outer });
    const holes = Array.isArray(doc.holes) ? doc.holes : [];
    if (holes.length > MAX_HOLES) {
      errors.push({ code: 'too-many-holes', ring: null, message: `庭院孔数量 ${holes.length} 超过上限 ${MAX_HOLES}` });
    }
    holes.forEach((h, i) => rings.push({ role: 'hole', ringIndex: i + 1, data: h }));

    let totalVerts = 0;
    const parsed = [];
    for (const r of rings) {
      const d = r.data;
      const rv = Array.isArray(d.vertices) ? d.vertices : null;
      const re = Array.isArray(d.edges) ? d.edges : null;
      const label = r.role === 'outer' ? '外环' : `孔洞 ${r.ringIndex}（holes[${r.ringIndex - 1}]）`;
      if (!rv) { errors.push({ code: 'bad-vertices', ring: r.ringIndex, message: `${label} 缺少 vertices 数组` }); continue; }
      if (!re) { errors.push({ code: 'bad-edges', ring: r.ringIndex, message: `${label} 缺少 edges 数组` }); continue; }
      const n = rv.length;
      totalVerts += n;
      if (n < 3) errors.push({ code: 'too-few-vertices', ring: r.ringIndex, vertex: 0, message: `${label} 顶点数 ${n} < 3` });
      if (re.length !== n) {
        errors.push({ code: 'edge-count-mismatch', ring: r.ringIndex, edge: Math.min(re.length, n),
          message: `${label} edges 数量 ${re.length} 与 vertices 数量 ${n} 不一致（edges[i] 对应 vertices[i]→vertices[i+1]）` });
      }
      const pts = [];
      for (let i = 0; i < n; i++) {
        const v = rv[i];
        if (!Array.isArray(v) || v.length < 2 || !Number.isFinite(v[0]) || !Number.isFinite(v[1])) {
          errors.push({ code: 'bad-vertex', ring: r.ringIndex, vertex: i, message: `${label} 顶点 ${i} 坐标非法：${JSON.stringify(v)}` });
          pts.push(null);
        } else pts.push({ x: v[0], y: v[1] });
      }
      // 连续重复顶点（含首尾）
      for (let i = 0; i < n; i++) {
        const a = pts[i], b = pts[(i + 1) % n];
        if (a && b && dist(a, b) <= 1e-12) {
          errors.push({ code: 'duplicate-vertex', ring: r.ringIndex, vertex: i, edge: i,
            message: `${label} 边 ${i}（顶点 ${i}→${(i + 1) % n}）长度为 0：存在连续重复顶点` });
        }
      }
      // 边参数
      const edgeInfo = [];
      for (let i = 0; i < n && i < re.length; i++) {
        const e = re[i] || {};
        const gable = !!e.gable;
        if (gable) {
          edgeInfo.push({ gable: true, slope: null });
        } else {
          const s = Number(e.slope);
          if (!Number.isFinite(s)) {
            errors.push({ code: 'bad-slope', ring: r.ringIndex, edge: i, message: `${label} 边 ${i} slope 不是有限数（${e.slope}）` });
          } else if (s < SLOPE_MIN - 1e-12 || s > SLOPE_MAX + 1e-12) {
            errors.push({ code: 'slope-range', ring: r.ringIndex, edge: i, message: `${label} 边 ${i} slope=${s} 超出允许区间 [${SLOPE_MIN}, ${SLOPE_MAX}]` });
          }
          edgeInfo.push({ gable: false, slope: Number.isFinite(s) ? clamp(s, SLOPE_MIN, SLOPE_MAX) : 1 });
        }
      }
      // 相邻双山墙
      for (let i = 0; i < edgeInfo.length; i++) {
        const j = (i + 1) % edgeInfo.length;
        if (edgeInfo[i].gable && edgeInfo[j].gable) {
          errors.push({ code: 'adjacent-gable', ring: r.ringIndex, edge: i, vertex: (i + 1) % n,
            message: `${label} 相邻边 ${i} 与边 ${j} 同时为垂直山墙（共享顶点 ${(i + 1) % n}），禁止相邻双山墙` });
        }
      }
      if (edgeInfo.length && edgeInfo.every(e => e.gable)) {
        errors.push({ code: 'all-gable', ring: r.ringIndex, message: `${label} 每个环至少需要一条 gable:false 的坡面边` });
      }
      // 方向
      const validPts = pts.filter(Boolean);
      if (validPts.length >= 3) {
        const area = signedArea(validPts);
        if (r.role === 'outer' && area <= 1e-9) {
          errors.push({ code: 'orientation', ring: r.ringIndex, message: `外环必须为逆时针 CCW（当前有向面积 ${area.toFixed(6)}，应为正）` });
        }
        if (r.role === 'hole' && area >= -1e-9) {
          errors.push({ code: 'orientation', ring: r.ringIndex, message: `庭院孔洞必须为顺时针 CW（当前有向面积 ${area.toFixed(6)}，应为负）` });
        }
        // 自交（非相邻边）
        for (let i = 0; i < n; i++) {
          const a = pts[i], b = pts[(i + 1) % n];
          if (!a || !b) continue;
          for (let j = i + 1; j < n; j++) {
            if (j === i) continue;
            // 相邻边：j == i+1，或 i==0 且 j==n-1
            const adjacent = (j === (i + 1) % n) || (i === 0 && j === n - 1);
            if (adjacent) continue;
            const c = pts[j], d = pts[(j + 1) % n];
            if (!c || !d) continue;
            if (segIntersect(a, b, c, d)) {
              errors.push({ code: 'self-intersection', ring: r.ringIndex, edge: i,
                message: `${label} 边 ${i}（顶点 ${i}→${(i + 1) % n}）与非相邻边 ${j}（顶点 ${j}→${(j + 1) % n}）自交/接触` });
            }
          }
        }
      }
      parsed.push({ role: r.role, ringIndex: r.ringIndex, pts, edgeInfo, data: d });
    }
    if (totalVerts > MAX_VERTS) {
      errors.push({ code: 'too-many-vertices', ring: null, message: `所有环顶点总数 ${totalVerts} 超过上限 ${MAX_VERTS}` });
    }
    // 孔洞与外环 / 孔洞之间的关系
    const outer = parsed.find(p => p.role === 'outer');
    const holeParsed = parsed.filter(p => p.role === 'hole');
    if (outer && outer.pts.every(Boolean)) {
      for (const h of holeParsed) {
        const label = `孔洞 ${h.ringIndex}`;
        for (let i = 0; i < h.pts.length; i++) {
          const p = h.pts[i];
          if (!p) continue;
          const pir = pointInRing(p, outer.pts);
          if (pir.onBoundary) errors.push({ code: 'hole-touch-outer', ring: h.ringIndex, vertex: i, message: `${label} 顶点 ${i} 落在外环边界上：孔洞必须严格位于外环内部且不接触` });
          else if (!pir.inside) errors.push({ code: 'hole-outside-outer', ring: h.ringIndex, vertex: i, message: `${label} 顶点 ${i} 位于外环之外：孔洞必须严格位于外环内部` });
        }
        for (let i = 0; i < outer.pts.length; i++) {
          const a = outer.pts[i], b = outer.pts[(i + 1) % outer.pts.length];
          for (let j = 0; j < h.pts.length; j++) {
            const c = h.pts[j], d = h.pts[(j + 1) % h.pts.length];
            if (!a || !b || !c || !d) continue;
            if (segIntersect(a, b, c, d)) {
              errors.push({ code: 'hole-cross-outer', ring: h.ringIndex, edge: j,
                message: `${label} 边 ${j} 与外环边 ${i} 相交或接触：孔洞不得越界/相交` });
            }
          }
        }
        // 嵌套孔洞检测：该孔顶点不得在其它孔内
        for (const h2 of holeParsed) {
          if (h2 === h) continue;
          for (let i = 0; i < h.pts.length; i++) {
            const p = h.pts[i];
            if (!p) continue;
            const pir = pointInRing(p, h2.pts);
            if (pir.inside || pir.onBoundary) {
              errors.push({ code: 'hole-nested', ring: h.ringIndex, vertex: i,
                message: `${label} 顶点 ${i} 位于孔洞 ${h2.ringIndex} 内部/边界：庭院孔之间必须互不相交、互不包含` });
            }
          }
          for (let i = 0; i < h.pts.length; i++) {
            const a = h.pts[i], b = h.pts[(i + 1) % h.pts.length];
            for (let j = 0; j < h2.pts.length; j++) {
              const c = h2.pts[j], d = h2.pts[(j + 1) % h2.pts.length];
              if (!a || !b || !c || !d) continue;
              if (segIntersect(a, b, c, d)) {
                errors.push({ code: 'hole-hole-intersect', ring: h.ringIndex, edge: i,
                  message: `${label} 边 ${i} 与孔洞 ${h2.ringIndex} 边 ${j} 相交或接触` });
              }
            }
          }
        }
      }
    }
    return errors;
  }

  /* ============================ 输入模型 ============================ */
  function buildModel(doc) {
    const rings = [];
    const edgeMap = new Map();
    let eidSeq = 0, vidSeq = 0;
    const ringDefs = [{ role: 'outer', ringIndex: 0, data: doc.outer }];
    (doc.holes || []).forEach((h, i) => ringDefs.push({ role: 'hole', ringIndex: i + 1, data: h }));
    for (const rd of ringDefs) {
      const verts = rd.data.vertices.map(v => ({ x: v[0], y: v[1], vid: vidSeq++ }));
      const edges = rd.data.edges.map((e, i) => {
        const P = verts[i], Q = verts[(i + 1) % verts.length];
        const dx = Q.x - P.x, dy = Q.y - P.y;
        const L = Math.hypot(dx, dy);
        const ux = dx / L, uy = dy / L;           // 有向边单位方向
        const nx = -dy / L, ny = dx / L;          // 指向底面内部的单位法向（约定公式）
        const gable = !!e.gable;
        const slope = gable ? null : Number(e.slope);
        const ed = {
          eid: eidSeq++, ring: rd.ringIndex, ringRole: rd.role, index: i,
          P, Q, L, ux, uy, nx, ny, c: nx * P.x + ny * P.y,
          gable, slope,
          speed: gable ? 0 : 1 / slope,          // 波前法向推进速度（对 h）
        };
        edgeMap.set(ed.eid, ed);
        return ed;
      });
      rings.push({ role: rd.role, ringIndex: rd.ringIndex, verts, edges });
    }
    const footprintArea = (() => {
      let a = 0;
      for (const r of rings) a += signedArea(r.verts.map(v => ({ x: v.x, y: v.y })));
      return Math.abs(a); // outer 正、holes 负，代数和即 footprint
    })();
    return { rings, edgeMap, footprintArea };
  }

  /* ============================ 波前模拟器 ============================ */
  function computeSkeleton(doc) {
    const errors = validateDoc(doc);
    if (errors.length) return { ok: false, errors };
    const model = buildModel(doc);
    const EMap = model.edgeMap;

    // ---- 图节点 / 图边 ----
    const nodes = [];
    const nodeById = new Map();
    function addNode(x, y, h, eventType, edgeIds) {
      const id = nodes.length;
      const n = { id, x, y, h, event_type: eventType, edge_ids: [...new Set(edgeIds)].sort((a, b) => a - b) };
      nodes.push(n); nodeById.set(id, n);
      return id;
    }
    const gedges = [];
    const gedgeKey = new Set();
    let ghostSkipped = 0;
    function addGEdge(u, v, pair, extra) {
      if (u == null || v == null || u === v) return null;
      // 拒绝 XY 重合端点（退化级联可能产生同位节点），杜绝幽灵边
      const nu = nodes[u], nv = nodes[v];
      if (nu && nv && dist(nu, nv) < 1e-10) { ghostSkipped++; return null; }
      const ps = pair ? pair.slice().sort((a, b) => a - b).join(',') : '';
      const key = Math.min(u, v) + '_' + Math.max(u, v) + '_' + ps;
      if (gedgeKey.has(key)) return null;
      gedgeKey.add(key);
      const g = Object.assign({ id: gedges.length, u, v, pair: pair ? pair.slice() : null }, extra || {});
      gedges.push(g);
      return g;
    }

    // ---- 檐口节点（每个输入顶点）----
    const eaveNodeByVid = new Map();
    for (const r of model.rings) {
      for (const v of r.verts) {
        const adj = [r.edges[(r.verts.indexOf(v) - 1 + r.verts.length) % r.verts.length].eid,
                     r.edges[r.verts.indexOf(v)].eid];
        eaveNodeByVid.set(v.vid, addNode(v.x, v.y, 0, 'eave', adj));
      }
    }
    // 檐口图边
    const eaveGEdgeByEid = new Map();
    for (const r of model.rings) {
      r.edges.forEach((e, i) => {
        const u = eaveNodeByVid.get(r.verts[i].vid);
        const v = eaveNodeByVid.get(r.verts[(i + 1) % r.verts.length].vid);
        const g = addGEdge(u, v, [e.eid], { eave: true, sourceEid: e.eid });
        eaveGEdgeByEid.set(e.eid, g);
      });
    }

    // ---- 波前状态 ----
    let cornerSeq = 0, segSeq = 0, fragSeq = 0, clSeq = 0;
    const cornerById = new Map();
    let rings = [];
    for (const r of model.rings) {
      const n = r.verts.length;
      const cs = [];
      for (let i = 0; i < n; i++) {
        const eIn = r.edges[(i - 1 + n) % n].eid;
        const eOut = r.edges[i].eid;
        const c = { id: 'c' + (cornerSeq++), pair: [eIn, eOut], trackStart: eaveNodeByVid.get(r.verts[i].vid), dead: false, inSeg: null, outSeg: null };
        cornerById.set(c.id, c);
        cs.push(c);
      }
      const segs = r.edges.map((e, i) => ({ id: 's' + (segSeq++), eid: e.eid, a: cs[i], b: cs[(i + 1) % n] }));
      segs.forEach(s => { s.a.outSeg = s; s.b.inSeg = s; });
      rings.push({ id: 'r' + r.ringIndex + '_0', ringIndex: r.ringIndex, segs });
    }
    const segById = new Map();
    function reindexSegs() {
      segById.clear();
      for (const r of rings) for (const s of r.segs) segById.set(s.id, s);
    }
    reindexSegs();

    const snapshots = [];
    const warnings = [];

    // 角点在高度 h 的位置（两条源边运动直线的交点）
    function cornerPos(c, h) {
      if (c.degenerate && c.fixed) return { x: c.fixed.x, y: c.fixed.y };
      const [a, b] = c.pair;
      const A = EMap.get(a), B = EMap.get(b);
      const det = A.nx * B.ny - A.ny * B.nx;
      if (Math.abs(det) < 1e-14) return null;
      const c1 = A.c + A.speed * h, c2 = B.c + B.speed * h;
      const p = { x: (c1 * B.ny - A.ny * c2) / det, y: (A.nx * c2 - c1 * B.nx) / det };
      if (Number.isFinite(p.x) && Number.isFinite(p.y)) c.lastPos = p;
      return p;
    }
    function cornerVel(c) {
      const [a, b] = c.pair;
      const A = EMap.get(a), B = EMap.get(b);
      return solve2(A.nx, A.ny, B.nx, B.ny, A.speed, B.speed);
    }
    // 角点轨迹 p(h)=a+h*b（同一角点生命周期内恒定，缓存）；退化角点固定在聚类点
    function cornerTraj(c) {
      if (c.degenerate && c.fixed) return { a: { x: c.fixed.x, y: c.fixed.y }, b: { x: 0, y: 0 } };
      if (!c._traj) c._traj = { a: cornerPos(c, 0), b: cornerVel(c) };
      return c._traj;
    }
    // 角点轨迹与源边 e 的运动直线 n·p = c_e + speed_e*h 的交会（一元一次，替代 3x3）
    function trajMeetEdge(t, eid) {
      const e = EMap.get(eid);
      if (!t.a || !t.b) return null;
      const den = e.nx * t.b.x + e.ny * t.b.y - e.speed;
      if (Math.abs(den) < 1e-14) return null;
      const h = (e.c - (e.nx * t.a.x + e.ny * t.a.y)) / den;
      return { h, p: { x: t.a.x + h * t.b.x, y: t.a.y + h * t.b.y } };
    }
    // 角点在任意 h 的位置（直接用缓存轨迹，避免重复 2x2 求解）
    function trajPos(c, h) {
      const t = cornerTraj(c);
      if (!t.a) return null;
      return { x: t.a.x + h * t.b.x, y: t.a.y + h * t.b.y };
    }

    function captureSnapshot(h) {
      snapshots.push({
        h,
        rings: rings.map(r => ({
          ringIndex: r.ringIndex,
          corners: r.segs.map(s => ({
            pair: s.a.pair.slice(),
            fix: s.a.degenerate && s.a.fixed ? [s.a.fixed.x, s.a.fixed.y] : null,
          })),
          eids: r.segs.map(s => s.eid),
        })),
      });
    }
    captureSnapshot(0);

    // 三条源边直线在同一 h 共点 → 解 (x,y,h)
    function concurrency(eids) {
      const m = eids.map(id => { const e = EMap.get(id); return [e.nx, e.ny, -e.speed]; });
      const rhs = eids.map(id => EMap.get(id).c);
      return solve3(m, rhs);
    }

    // ---- 事件预测（基于角点线性轨迹，热路径无 3x3 消元）----
    function predict(hCur) {
      const cands = [];
      const allCorners = [];
      for (const r of rings) for (const s of r.segs) {
        allCorners.push(s.a);
        // 边事件：段首角点轨迹（邻边 eL∩本段）与段尾邻边 eR 运动直线共点 ⇒ 本段边长归零
        const eR = s.b.outSeg ? s.b.outSeg.eid : s.eid;
        const meet = trajMeetEdge(cornerTraj(s.a), eR);
        if (meet && Number.isFinite(meet.h) && meet.h > hCur + 1e-12 &&
            Number.isFinite(meet.p.x) && Number.isFinite(meet.p.y)) {
          cands.push({ kind: 'edge', h: meet.h, p: meet.p, segId: s.id, ringId: r.id });
        }
      }
      // 分裂 / 并孔：右转弯（相对环方向的凹角）角平分线撞击非相邻活动边实时区间
      for (const r of rings) {
        for (const c of r.segs.map(s => s.a)) {
          const eA = c.inSeg ? c.inSeg.eid : c.pair[0];
          const eB = c.outSeg ? c.outSeg.eid : c.pair[1];
          const EA = EMap.get(eA), EB = EMap.get(eB);
          if (cross({ x: EA.ux, y: EA.uy }, { x: EB.ux, y: EB.uy }) >= -REFLEX_EPS) continue;
          const tc = cornerTraj(c);
          if (!tc.a) continue;
          for (const r2 of rings) {
            for (const s of r2.segs) {
              if (s === c.inSeg || s === c.outSeg) continue;
              if (s.eid === eA || s.eid === eB) continue;
              const meet = trajMeetEdge(tc, s.eid);
              if (!meet || !Number.isFinite(meet.h) || meet.h <= hCur + 1e-12) continue;
              if (!Number.isFinite(meet.p.x) || !Number.isFinite(meet.p.y)) continue;
              const pa = trajPos(s.a, meet.h), pb = trajPos(s.b, meet.h);
              if (!pa || !pb) continue;
              const info = pointSegInfo(meet.p, pa, pb);
              const scale = Math.max(1, Math.hypot(pb.x - pa.x, pb.y - pa.y));
              if (info.d <= SNAP_TOL + 1e-9 * scale && info.t >= -1e-6 && info.t <= 1 + 1e-6) {
                cands.push({ kind: 'split', h: meet.h, p: meet.p,
                  cornerId: c.id, segId: s.id, ringId: r.id, targetRingId: r2.id, t: clamp(info.t, 0, 1) });
              }
            }
          }
        }
      }
      // 凹顶点对撞：任意两个活动角点轨迹线性相交
      const trajCache = allCorners.map(c => ({ c, t: cornerTraj(c) }));
      for (let i = 0; i < trajCache.length; i++) {
        for (let j = i + 1; j < trajCache.length; j++) {
          const c1 = trajCache[i].c, c2 = trajCache[j].c;
          const a1 = trajCache[i].t.a, a2 = trajCache[j].t.a;
          const v1 = trajCache[i].t.b, v2 = trajCache[j].t.b;
          if (!a1 || !a2 || !v1 || !v2) continue;
          const dAx = a1.x - a2.x, dAy = a1.y - a2.y;
          const dBx = v1.x - v2.x, dBy = v1.y - v2.y;
          const vv = dBx * dBx + dBy * dBy;
          if (vv < 1e-18) continue;
          const h = -(dAx * dBx + dAy * dBy) / vv;
          const rx = dAx + h * dBx, ry = dAy + h * dBy;
          if (Math.hypot(rx, ry) <= 1e-7 * Math.max(1, Math.hypot(dAx, dAy)) &&
              h > hCur + 1e-12 && Number.isFinite(h)) {
            const p = trajPos(c1, h);
            if (p) cands.push({ kind: 'corner', h, p, c1: c1.id, c2: c2.id });
          }
        }
      }
      return cands;
    }

    // ---- 候选事件聚类（同 h 且同点，容差 1e-9，并查集）----
    function clusterCandidates(cands, hStar) {
      const batch = cands.filter(c => Math.abs(c.h - hStar) <= H_TOL * 10);
      const parent = batch.map((_, i) => i);
      function find(i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; }
      function union(a, b) { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; }
      for (let i = 0; i < batch.length; i++) {
        for (let j = i + 1; j < batch.length; j++) {
          if (dist(batch[i].p, batch[j].p) <= CLUSTER_TOL) union(i, j);
        }
      }
      const groups = new Map();
      batch.forEach((c, i) => {
        const r = find(i);
        if (!groups.has(r)) groups.set(r, []);
        groups.get(r).push(c);
      });
      const clusters = [];
      for (const items of groups.values()) {
        const h = items.reduce((s, c) => s + c.h, 0) / items.length;
        const p = {
          x: items.reduce((s, c) => s + c.p.x, 0) / items.length,
          y: items.reduce((s, c) => s + c.p.y, 0) / items.length,
        };
        clusters.push({ id: 'cl' + (clSeq++), h, p, items });
      }
      clusters.sort((a, b) => a.p.y - b.p.y || a.p.x - b.p.x);
      return clusters;
    }

    // ---- 事件批处理与环重建 ----
    function resolveBatch(clusters, hStar) {
      // 1) 聚类节点
      for (const cl of clusters) {
        const eids = new Set();
        for (const it of cl.items) {
          if (it.kind === 'edge') { const s = segById.get(it.segId); if (s) eids.add(s.eid); }
          if (it.kind === 'split') { const c = cornerById.get(it.cornerId); if (c) c.pair.forEach(e => eids.add(e)); const s = segById.get(it.segId); if (s) eids.add(s.eid); }
          if (it.kind === 'corner') {
            [it.c1, it.c2].forEach(cid => { const c = cornerById.get(cid); if (c) c.pair.forEach(e => eids.add(e)); });
          }
        }
        cl.nodeId = addNode(cl.p.x, cl.p.y, cl.h, 'event', [...eids]);
      }

      const clById = new Map(clusters.map(c => [c.id, c]));
      const segEdgeCl = new Map();   // 旧 segId -> clusterId（边事件塌缩）
      const splitHits = new Map();   // 旧 segId -> [{clId,t}]
      const clCornerIds = new Map(); // clId -> Set(cornerId)
      const cornerToCl = new Map();
      function bindCorner(cid, clId) {
        if (cornerToCl.has(cid) && cornerToCl.get(cid) !== clId) {
          if (DBG) console.error('[dbg] corner', cid, 'claimed by', cornerToCl.get(cid), 'and', clId);
        } else cornerToCl.set(cid, clId);
        if (!clCornerIds.has(clId)) clCornerIds.set(clId, new Set());
        clCornerIds.get(clId).add(cid);
      }
      for (const cl of clusters) {
        if (!clCornerIds.has(cl.id)) clCornerIds.set(cl.id, new Set());
        for (const it of cl.items) {
          if (it.kind === 'edge') {
            segEdgeCl.set(it.segId, cl.id);
            const s = segById.get(it.segId);
            if (s) { bindCorner(s.a.id, cl.id); bindCorner(s.b.id, cl.id); }
          } else if (it.kind === 'split') {
            if (!splitHits.has(it.segId)) splitHits.set(it.segId, []);
            splitHits.get(it.segId).push({ clId: cl.id, t: it.t });
            bindCorner(it.cornerId, cl.id); // 飞行凹角本身在碰撞点死亡
            const s = segById.get(it.segId);
            if (s && it.t <= 1e-6) bindCorner(s.a.id, cl.id);       // 命中段起点端点
            else if (s && it.t >= 1 - 1e-6) bindCorner(s.b.id, cl.id); // 命中段终点端点
          } else if (it.kind === 'corner') {
            bindCorner(it.c1, cl.id); bindCorner(it.c2, cl.id);
          }
        }
      }

      // 2) 结束所有在聚类点死亡的旧角点轨迹 → 骨架边
      for (const cl of clusters) {
        for (const cid of clCornerIds.get(cl.id)) {
          const c = cornerById.get(cid);
          if (!c) continue;
          if (c.trackStart != null) addGEdge(c.trackStart, cl.nodeId, c.pair);
          c.trackStart = null;
          c.dead = true;
        }
      }

      // 3) 碎裂为片段（边事件删除塌缩段；分裂事件在命中点切分）
      const frags = [];
      for (const ring of rings) {
        for (const s of ring.segs) {
          if (segEdgeCl.has(s.id)) continue;
          let hits = (splitHits.get(s.id) || []).filter(h => h.t > 1e-6 && h.t < 1 - 1e-6)
            .sort((a, b) => a.t - b.t);
          if (!hits.length) {
            frags.push({ id: 'f' + (fragSeq++), eid: s.eid, ringId: ring.id,
              aSite: { k: 'c', cid: s.a.id }, bSite: { k: 'c', cid: s.b.id }, frozen: false });
          } else {
            let prev = { k: 'c', cid: s.a.id };
            for (const h of hits) {
              const site = { k: 'cl', clId: h.clId };
              frags.push({ id: 'f' + (fragSeq++), eid: s.eid, ringId: ring.id, aSite: prev, bSite: site, frozen: false });
              prev = site;
            }
            frags.push({ id: 'f' + (fragSeq++), eid: s.eid, ringId: ring.id, aSite: prev, bSite: { k: 'c', cid: s.b.id }, frozen: false });
          }
        }
      }

      function sitePos(site) {
        if (site.k === 'cl') { const cl = clById.get(site.clId); return { x: cl.p.x, y: cl.p.y }; }
        const c = cornerById.get(site.cid);
        return cornerPos(c, hStar) || { x: NaN, y: NaN };
      }
      function siteCluster(site) {
        if (site.k === 'cl') return site.clId;
        return cornerToCl.get(site.cid) || null;
      }
      // 持久角点（不在任何聚类）对应的图节点：若重合链需要接入，在此分裂轨迹
      function siteGraphNode(site) {
        if (site.k === 'cl') return clById.get(site.clId).nodeId;
        const clId = cornerToCl.get(site.cid);
        if (clId) return clById.get(clId).nodeId;
        const c = cornerById.get(site.cid);
        const p = cornerPos(c, hStar);
        const nid = addNode(p.x, p.y, hStar, 'degenerate', c.pair);
        if (c.trackStart != null) addGEdge(c.trackStart, nid, c.pair);
        c.trackStart = nid; // 轨迹在该节点拆分，后续继续
        return nid;
      }

      // 4) 收集每个聚类点的片段端
      const endsByCl = new Map(clusters.map(c => [c.id, []]));
      for (const f of frags) {
        const ends = [
          { f, end: 'a', site: f.aSite, role: 'out' },
          { f, end: 'b', site: f.bSite, role: 'in' },
        ];
        for (const e of ends) {
          const clId = siteCluster(e.site);
          if (clId == null) continue;
          const P = clById.get(clId).p;
          const otherSite = e.end === 'a' ? f.bSite : f.aSite;
          const Q = sitePos(otherSite);
          e.clId = clId; e.P = P; e.Q = Q;
          e.angle = Math.atan2(Q.y - P.y, Q.x - P.x);
          endsByCl.get(clId).push(e);
        }
      }

      // 5) 全局检测重合链（两个相反方向片段在同一区间重合 → 水平连接骨架边并冻结）
      const usedEnds = new Set();
      for (const cl of clusters) {
        const ends = endsByCl.get(cl.id);
        const ins = ends.filter(e => e.role === 'in' && !e.f.frozen);
        const outs = ends.filter(e => e.role === 'out' && !e.f.frozen);
        const scale = Math.max(1, ...frags.map(f => {
          const a = sitePos(f.aSite), b = sitePos(f.bSite);
          return dist(a, b);
        }));
        for (const i of ins) {
          if (usedEnds.has(i) || i.f.frozen) continue;
          let best = null, bestDQ = COINC_TOL * Math.max(1, scale) + 1e-9;
          const vi = sub(i.Q, i.P), li = len(vi);
          if (li < 1e-12) continue;
          for (const o of outs) {
            if (usedEnds.has(o) || o.f.frozen) continue;
            const vo = sub(o.Q, o.P), lo = len(vo);
            if (lo < 1e-12) continue;
            const cr = Math.abs(cross(vi, vo));
            const dt = dot(vi, vo);
            if (cr <= 1e-6 * Math.max(li, lo) && dt > 0) {
              const dQ = dist(i.Q, o.Q);
              if (dQ < bestDQ) { bestDQ = dQ; best = o; }
            }
          }
          if (best) {
            usedEnds.add(i); usedEnds.add(best);
            i.f.frozen = true; best.f.frozen = true;
            const qSiteI = i.end === 'a' ? i.f.bSite : i.f.aSite;
            const qSiteO = best.end === 'a' ? best.f.bSite : best.f.aSite;
            const qnI = siteGraphNode(qSiteI), qnO = siteGraphNode(qSiteO);
            const qn = qnI != null ? qnI : qnO;
            addGEdge(cl.nodeId, qn, [i.f.eid, best.f.eid]);
          }
        }
      }

      // 6) 剩余端按 IN↔OUT 配对（枚举 + δ 几何简度评分；大聚类用角度贪心）
      const openByCl = new Map();
      for (const cl of clusters) {
        const ends = endsByCl.get(cl.id).filter(e => !usedEnds.has(e) && !e.f.frozen);
        openByCl.set(cl.id, ends);
      }

      // 6b) 确定性配对选择（重合链已在步骤 5 冻结）：
      //  小规模枚举 IN↔OUT 双射，用局部几何罚分选择：同源自配对 / 平行对 / 前向无解重罚，
      //  角度角距作 tie-break（分裂事件的正确交叉配对由此选出；自配对 M0 被重罚淘汰）。
      //  大规模或端数不匹配时用角度循环对齐贪心，保证接线闭合且 O(k log k)。
      const chosen = new Map();
      function pairLocalCost(pr) {
        const eA = EMap.get(pr.inEnd.f.eid), eB = EMap.get(pr.outEnd.f.eid);
        let cost = 0;
        if (pr.inEnd.f.eid === pr.outEnd.f.eid) cost += 1e9;
        const detN = eA.nx * eB.ny - eA.ny * eB.nx;
        if (Math.abs(detN) < 1e-9) cost += 1e9;
        const dang = Math.abs(Math.atan2(
          Math.sin(pr.inEnd.angle - pr.outEnd.angle),
          Math.cos(pr.inEnd.angle - pr.outEnd.angle)));
        cost += dang; // tie-break：射线方向越接近（共线续接）越优先
        return cost;
      }
      function angularGreedy(ends) {
        const sorted = ends.slice().sort((a, b) => a.angle - b.angle);
        const inS = sorted.filter(e => e.role === 'in');
        const outS = sorted.filter(e => e.role === 'out');
        if (inS.length === 0) return [];
        if (outS.length === 0) return inS.map(ie => ({ inEnd: ie, outEnd: null }));
        if (inS.length === outS.length) {
          let bestOff = 0, bestCost = Infinity;
          for (let off = 0; off < outS.length; off++) {
            let c = 0;
            for (let k = 0; k < inS.length; k++) {
              const o = outS[(k + off) % outS.length];
              c += Math.abs(Math.atan2(Math.sin(inS[k].angle - o.angle), Math.cos(inS[k].angle - o.angle)));
            }
            if (c < bestCost) { bestCost = c; bestOff = off; }
          }
          return inS.map((ie, k) => ({ inEnd: ie, outEnd: outS[(k + bestOff) % outS.length] }));
        }
        return inS.map((ie, k) => ({ inEnd: ie, outEnd: outS[k % outS.length] }));
      }
      for (const cl of clusters) {
        const ends = openByCl.get(cl.id);
        const ins = ends.filter(e => e.role === 'in');
        const outs = ends.filter(e => e.role === 'out');
        let opt;
        if (ins.length === 0 && outs.length === 0) opt = [];
        else if (ins.length !== outs.length || ins.length > 3) opt = angularGreedy(ends);
        else {
          const perms = [];
          const used = new Array(outs.length).fill(false);
          (function dfs(k, cur) {
            if (k === ins.length) { perms.push(cur.slice()); return; }
            for (let j = 0; j < outs.length; j++) {
              if (used[j]) continue;
              used[j] = true; cur.push({ inEnd: ins[k], outEnd: outs[j] });
              dfs(k + 1, cur); cur.pop(); used[j] = false;
            }
          })(0, []);
          let best = perms[0], bestC = Infinity;
          for (const p of perms) {
            const c = p.reduce((s, pr) => s + pairLocalCost(pr), 0);
            if (c < bestC) { bestC = c; best = p; }
          }
          opt = best;
        }
        chosen.set(cl.id, opt);
      }

      // 7) 落地选中配对：创建新角点并接线
      const newCornerById = new Map();
      let degeneratePairs = 0;
      for (const cl of clusters) {
        const pairs = chosen.get(cl.id) || [];
        pairs.forEach(pr => {
          const eA = EMap.get(pr.inEnd.f.eid), eB = EMap.get(pr.outEnd.f.eid);
          const detN = eA.nx * eB.ny - eA.ny * eB.nx;
          const parallel = Math.abs(detN) < 1e-9;
          const c = { id: 'c' + (cornerSeq++), pair: [pr.inEnd.f.eid, pr.outEnd.f.eid],
            trackStart: cl.nodeId, dead: false, inSeg: null, outSeg: null,
            degenerate: parallel, fixed: parallel ? { x: cl.p.x, y: cl.p.y } : null };
          if (parallel) { degeneratePairs++; c.lastPos = { x: cl.p.x, y: cl.p.y }; }
          cornerById.set(c.id, c);
          newCornerById.set(pr.inEnd, c);
          newCornerById.set(pr.outEnd, c);
          pr.inEnd.f._bCorner = c;   // in 端是片段的 b 端
          pr.outEnd.f._aCorner = c;  // out 端是片段的 a 端
        });
      }
      if (degeneratePairs) warnings.push(`h=${hStar.toFixed(6)} 批处理含 ${degeneratePairs} 个平行退化角点（已聚类为固定节点）`);
      // 持久角点接线
      for (const f of frags) {
        if (f.frozen) continue;
        if (f.aSite.k === 'c' && !cornerToCl.get(f.aSite.cid)) f._aCorner = cornerById.get(f.aSite.cid);
        if (f.bSite.k === 'c' && !cornerToCl.get(f.bSite.cid)) f._bCorner = cornerById.get(f.bSite.cid);
        // 聚类绑定旧角点但该端未进入配对（理论上不会）：兜底用新角点
        if (!f._aCorner) {
          const clId = siteCluster(f.aSite);
          if (clId != null) {
            const eobj = openByCl.get(clId).find(e => e.f === f && e.end === 'a');
            if (eobj && newCornerById.has(eobj)) f._aCorner = newCornerById.get(eobj);
          }
        }
        if (!f._bCorner) {
          const clId = siteCluster(f.bSite);
          if (clId != null) {
            const eobj = openByCl.get(clId).find(e => e.f === f && e.end === 'b');
            if (eobj && newCornerById.has(eobj)) f._bCorner = newCornerById.get(eobj);
          }
        }
      }

      // 8) 沿角点遍历重建环
      const newRings = [];
      const seenF = new Set();
      for (const f0 of frags) {
        if (f0.frozen || seenF.has(f0.id)) continue;
        const segs = [];
        let f = f0, guard = 0;
        while (f && !seenF.has(f.id) && guard++ < frags.length + 10) {
          seenF.add(f.id);
          if (!f._aCorner || !f._bCorner) {
            throw new Error('wavefront rebuild wiring gap: frag ' + f.id + ' eid ' + f.eid +
              ' aCorner=' + (f._aCorner && f._aCorner.id) + ' bCorner=' + (f._bCorner && f._bCorner.id) +
              ' frozen=' + f.frozen + ' batch h=' + hStar);
          }
          const seg = { id: f.id, eid: f.eid, a: f._aCorner, b: f._bCorner };
          segs.push(seg);
          f._aCorner.outSeg = seg;
          f._bCorner.inSeg = seg;
          // 下一片段 = 以 b 角点为 a 的片段
          const next = frags.find(g => !g.frozen && g._aCorner === f._bCorner && g !== f);
          f = next || null;
        }
        if (segs.length) newRings.push({ id: 'r' + (newRings.length) + '_' + clSeq, ringIndex: segs[0].eid ? ringIndexOfFrag(f0, rings) : 0, segs });
      }
      function ringIndexOfFrag(f, oldRings) {
        // 片段保留原 ringId 前缀信息不可靠（合并后）；环的 ringIndex 仅用于快照分组，
        // slice 不依赖它；用源边所属环即可。
        return EMap.get(f.eid).ring;
      }
      rings = newRings;
      reindexSegs();
    }

    // ---- 主事件循环 ----
    let hCur = 0;
    let iter = 0;
    while (rings.length > 0 && iter++ < 20000) {
      const cands = predict(hCur);
      if (!cands.length) { warnings.push(`h=${hCur.toFixed(9)} 仍有 ${rings.length} 个活动环但无预测事件`); break; }
      cands.sort((a, b) => a.h - b.h);
      const hStar = cands[0].h;
      if (!Number.isFinite(hStar) || hStar < hCur - 1e-9) { warnings.push('事件高度异常，终止'); break; }
      const clusters = clusterCandidates(cands, hStar);
      if (DBG) {
        console.error('[dbg] iter', iter, 'hStar', hStar.toFixed(6), 'rings', rings.length, 'cands', cands.length, 'clusters', clusters.length);
        for (const cl of clusters) {
          console.error('  cl', cl.id, 'P', cl.p.x.toFixed(4), cl.p.y.toFixed(4), 'h', cl.h.toFixed(5),
            'items', cl.items.map(it => `${it.kind}@${it.h.toFixed(4)}${it.segId ? '/' + it.segId : ''}${it.cornerId ? '/' + it.cornerId : ''}`).join(' | '));
        }
      }
      resolveBatch(clusters, hStar);
      hCur = hStar;
      captureSnapshot(hCur);
    }
    if (rings.length > 0) warnings.push('事件循环达到上限或残留环');

    // 关闭仍存活角点的轨迹（兜底：理论上所有轨迹都应在事件节点闭合）
    for (const c of cornerById.values()) {
      if (c.trackStart != null && !c.dead) {
        let p = cornerPos(c, hCur);
        if (!p || !Number.isFinite(p.x)) p = c.lastPos || { x: nodes[c.trackStart].x, y: nodes[c.trackStart].y };
        const nid = addNode(p.x, p.y, hCur, 'final', c.pair);
        addGEdge(c.trackStart, nid, c.pair); // 同位时 addGEdge 自动跳过
        c.trackStart = null;
      }
    }
    if (ghostSkipped) warnings.push(`跳过 ${ghostSkipped} 条同位退化边`);

    /* ============================ 面重建（按源边子图遍历） ============================ */
    const faces = [];
    const faceByEid = new Map();
    const faceCycleIssues = [];
    for (const r of model.rings) {
      for (const e of r.edges) {
        const eaveG = eaveGEdgeByEid.get(e.eid);
        const incident = [eaveG];
        for (const g of gedges) if (!g.eave && g.pair && g.pair.includes(e.eid)) incident.push(g);
        const adj = new Map();
        for (const g of incident) {
          if (!adj.has(g.u)) adj.set(g.u, []);
          if (!adj.has(g.v)) adj.set(g.v, []);
          adj.get(g.u).push({ edge: g, other: g.v });
          adj.get(g.v).push({ edge: g, other: g.u });
        }
        // 从檐口边（按输入方向 V_i→V_{i+1}）出发遍历
        const startU = eaveG.u, startV = eaveG.v;
        const nodeSeq = [startU];
        let cur = startV, prevEdge = eaveG, guard = 0;
        let ok = true;
        while (cur !== startU && guard++ < 10000) {
          const opts = (adj.get(cur) || []).filter(a => a.edge.id !== prevEdge.id);
          if (opts.length !== 1) { ok = false; faceCycleIssues.push({ eid: e.eid, node: cur, opts: opts.length }); break; }
          nodeSeq.push(cur);
          prevEdge = opts[0].edge;
          cur = opts[0].other;
        }
        if (!ok || cur !== startU) {
          // 兜底：用邻接任意图遍历
          faceCycleIssues.push({ eid: e.eid, reason: 'cycle-not-closed' });
        }
        // 提升 3D
        const poly3d = nodeSeq.map(nid => {
          const n = nodes[nid];
          return { x: n.x, y: n.y, z: n.h };
        });
        const poly2d = poly3d.map(p => ({ x: p.x, y: p.y }));
        // 法向（规范朝外/朝上）
        let normal;
        if (e.gable) normal = { x: -e.nx, y: -e.ny, z: 0 }; // 山墙朝外 = 内法向反方向
        else normal = norm3({ x: -e.slope * e.nx, y: -e.slope * e.ny, z: 1 });
        // 绕向校正：使多边形几何叉积与规范法向同向
        let winding = 0;
        for (let i = 0; i < poly3d.length; i++) {
          const a = poly3d[i], b = poly3d[(i + 1) % poly3d.length];
          winding += a.x * b.y - b.x * a.y; // XY 有向面积两倍
        }
        const wantSign = e.gable ? 0 : (normal.z >= 0 ? 1 : -1);
        let oriented = poly3d.slice();
        if (!e.gable && winding * wantSign < 0) oriented.reverse();
        // 山墙：在 (沿边 u, 高 z) 平面内耳切；坡面在 XY 耳切
        let triIdx;
        if (e.gable) {
          const plane2 = oriented.map(p => ({ x: (p.x - e.P.x) * e.ux + (p.y - e.P.y) * e.uy, y: p.z }));
          triIdx = earcut(plane2);
        } else {
          triIdx = earcut(oriented.map(p => ({ x: p.x, y: p.y })));
        }
        // 展开为非索引网格顶点（与 OBJ / Three 逐顶点一致）
        const meshVerts = [];
        const triList = [];
        for (let k = 0; k < triIdx.length; k += 3) {
          const i0 = triIdx[k], i1 = triIdx[k + 1], i2 = triIdx[k + 2];
          const tri = [oriented[i0], oriented[i1], oriented[i2]];
          // 三角形法向与规范法向对齐（必要时交换后两个顶点）
          const tn = norm(cross3(sub3(tri[1], tri[0]), sub3(tri[2], tri[0])));
          if (dot3(tn, normal) < 0) { const t = tri[1]; tri[1] = tri[2]; tri[2] = t; }
          triList.push(tri.map(p => [p.x, p.y, p.z]));
          for (const p of tri) meshVerts.push([p.x, p.y, p.z]);
        }
        const face = {
          eid: e.eid, source_ring: e.ring, source_edge: e.index,
          ringRole: e.ringRole, gable: e.gable, slope: e.slope,
          nx: e.nx, ny: e.ny, c: e.c, px: e.P.x, py: e.P.y, ux: e.ux, uy: e.uy,
          nodes: nodeSeq.slice(), polygon_3d: oriented.map(p => [p.x, p.y, p.z]),
          normal: [normal.x, normal.y, normal.z],
          triangles: triList, meshVertices: meshVerts,
        };
        faces.push(face);
        faceByEid.set(e.eid, face);
      }
    }

    /* ============================ 边分类 ============================ */
    function classifyEdge(g) {
      const [a, b] = g.pair;
      const EA = EMap.get(a), EB = EMap.get(b);
      if (EA.gable || EB.gable) return 'gable_rake';
      const na = nodes[g.u], nb = nodes[g.v];
      const dz = nb.h - na.h;
      const lxy = Math.hypot(nb.x - na.x, nb.y - na.y);
      if (Math.abs(dz) <= 1e-6 * Math.max(lxy, 1e-12)) return 'ridge';
      // 横向探针：沿边两侧分别进入两个面，高度变化同号 → 凹谷(正)/凸脊(负)
      const tx = (nb.x - na.x) / (lxy || 1), ty = (nb.y - na.y) / (lxy || 1);
      const px = -ty, py = tx;
      const mx = (na.x + nb.x) / 2, my = (na.y + nb.y) / 2;
      function sideOf(eid, nidOff) {
        const f = faceByEid.get(eid);
        if (!f) return 1;
        let best = null;
        for (const nid of f.nodes) {
          const n = nodes[nid];
          if (n.id === g.u || n.id === g.v) continue;
          const s = tx * (n.y - my) - ty * (n.x - mx); // cross(t, X-M)
          if (Math.abs(s) > 1e-9) { best = s > 0 ? 1 : -1; break; }
        }
        return best || nidOff;
      }
      const sA = sideOf(a, 1), sB = sideOf(b, -1);
      const gA = EA.slope * (EA.nx * (sA * px) + EA.ny * (sA * py));
      const gB = EB.slope * (EB.nx * (sB * px) + EB.ny * (sB * py));
      if (gA > 1e-8 && gB > 1e-8) return 'valley';
      if (gA < -1e-8 && gB < -1e-8) return 'hip';
      return gA + gB >= 0 ? 'valley' : 'hip';
    }
    for (const g of gedges) {
      if (g.eave) { g.type = 'eave'; continue; }
      g.type = classifyEdge(g);
    }

    /* ============================ 统计与不变量 ============================ */
    let projectedArea = 0;
    let maxHeight = 0;
    for (const n of nodes) maxHeight = Math.max(maxHeight, n.h);
    for (const f of faces) {
      if (f.gable) continue;
      projectedArea += Math.abs(signedArea(f.polygon_3d.map(p => ({ x: p[0], y: p[1] }))));
    }
    // 水密性：逐条图边统计被多少个面环共享（内部骨架边=2，檐口边=1）
    const gEdgeByEndpoints = new Map();
    for (const g of gedges) {
      const k = Math.min(g.u, g.v) + '_' + Math.max(g.u, g.v);
      if (!gEdgeByEndpoints.has(k)) gEdgeByEndpoints.set(k, []);
      gEdgeByEndpoints.get(k).push(g);
    }
    const edgeUseCount = new Map(); // g.id -> 面环使用次数
    const cycleMissing = [];
    for (const f of faces) {
      const seq = f.nodes;
      for (let i = 0; i < seq.length; i++) {
        const a = seq[i], b = seq[(i + 1) % seq.length];
        const k = Math.min(a, b) + '_' + Math.max(a, b);
        const cands = gEdgeByEndpoints.get(k) || [];
        if (!cands.length) { cycleMissing.push({ eid: f.eid, a, b }); continue; }
        // 优先选择 pair 含本面 eid 的边
        let g = cands.find(x => x.pair && x.pair.includes(f.eid)) || cands[0];
        edgeUseCount.set(g.id, (edgeUseCount.get(g.id) || 0) + 1);
      }
    }
    let watertight = true;
    const watertightBad = [];
    for (const g of gedges) {
      const c = edgeUseCount.get(g.id) || 0;
      const want = g.eave ? 1 : 2;
      if (c !== want) { watertight = false; watertightBad.push({ edge: g.id, eave: !!g.eave, pair: g.pair, uses: c }); }
    }
    if (cycleMissing.length) { watertight = false; watertightBad.push({ cycleMissing: cycleMissing.slice(0, 10) }); }
    // NaN / 幽灵边检查
    let nanFound = false, ghostEdges = [];
    for (const n of nodes) if (!Number.isFinite(n.x) || !Number.isFinite(n.y) || !Number.isFinite(n.h)) nanFound = true;
    for (const g of gedges) {
      const u = nodes[g.u], v = nodes[g.v];
      if (!u || !v || dist(u, v) < 1e-12) ghostEdges.push(g.id);
    }
    if (nanFound) warnings.push('存在 NaN 节点');
    if (ghostEdges.length) warnings.push(`存在零长度幽灵边: ${ghostEdges.join(',')}`);

    const result = {
      ok: true,
      name: doc.name || 'untitled',
      model, nodes, gedges, faces, snapshots, warnings,
      stats: {
        footprint_area: model.footprintArea,
        projected_face_area: projectedArea,
        area_error: Math.abs(projectedArea - model.footprintArea) / Math.max(model.footprintArea, 1e-12),
        max_height: maxHeight,
        is_watertight: watertight && !nanFound && ghostEdges.length === 0,
        watertight_bad: watertightBad,
        node_count: nodes.length,
        skeleton_edge_count: gedges.filter(g => !g.eave).length,
        face_count: faces.length,
        event_count: nodes.filter(n => n.event_type !== 'eave').length,
      },
    };
    return result;
  }

  function cross3(a, b) { return { x: a[1] * b[2] - a[2] * b[1], y: a[2] * b[0] - a[0] * b[2], z: a[0] * b[1] - a[1] * b[0] }; }
  function sub3(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

  /* ============================ 高度切面（波前环） ============================ */
  // 取时刻 h 的活动波前环（与演化快照一致）
  function sliceWavefront(result, h) {
    const snaps = result.snapshots;
    if (!snaps.length) return [];
    let snap = snaps[0];
    for (const s of snaps) if (s.h <= h + 1e-12) snap = s;
    if (h > result.stats.max_height + 1e-9) return [];
    const EMap = result.model.edgeMap;
    const rings = [];
    for (const r of snap.rings) {
      const pts = [];
      let bad = false;
      for (const cc of r.corners) {
        if (cc.fix) { pts.push({ x: cc.fix[0], y: cc.fix[1] }); continue; }
        const pair = cc.pair;
        const A = EMap.get(pair[0]), B = EMap.get(pair[1]);
        const det = A.nx * B.ny - A.ny * B.nx;
        if (Math.abs(det) < 1e-14) { bad = true; break; }
        const c1 = A.c + A.speed * h, c2 = B.c + B.speed * h;
        pts.push({ x: (c1 * B.ny - A.ny * c2) / det, y: (A.nx * c2 - c1 * B.nx) / det });
      }
      if (!bad && pts.length >= 3) rings.push(pts);
    }
    return rings;
  }

  // 独立地从三维屋面三角网格求 z=h 的原始交线段（每三角形一段）
  function sliceRoofSegments(result, h) {
    const segments = [];
    const EPS = 1e-10;
    for (const f of result.faces) {
      for (const tri of f.triangles) {
        const hits = [];
        for (let i = 0; i < 3; i++) {
          const a = tri[i], b = tri[(i + 1) % 3];
          const za = a[2] - h, zb = b[2] - h;
          if (Math.abs(za) <= EPS && Math.abs(zb) <= EPS) {
            segments.push([{ x: a[0], y: a[1] }, { x: b[0], y: b[1] }]);
          } else if ((za < -EPS && zb > EPS) || (za > EPS && zb < -EPS)) {
            const t = (h - a[2]) / (b[2] - a[2]);
            hits.push({ x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t });
          } else if (Math.abs(za) <= EPS) {
            hits.push({ x: a[0], y: a[1] });
          } else if (Math.abs(zb) <= EPS) {
            hits.push({ x: b[0], y: b[1] });
          }
        }
        const uniq = [];
        for (const p of hits) if (!uniq.some(q => dist(p, q) < 1e-7)) uniq.push(p);
        if (uniq.length >= 2) segments.push([uniq[0], uniq[1]]);
      }
    }
    return segments;
  }

  // 独立地从三维屋面网格求 z=h 切面环（用于校验/三维 contour）
  function sliceRoofMesh(result, h) {
    const segments = sliceRoofSegments(result, h);
    // 端点聚合为环（量化到 1e-7）
    const key = p => `${Math.round(p.x * 1e7)},${Math.round(p.y * 1e7)}`;
    const adj = new Map();
    for (const s of segments) {
      const k0 = key(s[0]), k1 = key(s[1]);
      if (k0 === k1) continue;
      if (!adj.has(k0)) adj.set(k0, { p: s[0], next: [] });
      if (!adj.has(k1)) adj.set(k1, { p: s[1], next: [] });
      adj.get(k0).next.push(k1); adj.get(k1).next.push(k0);
    }
    const loops = [];
    const seenEdge = new Set();
    for (const start of adj.keys()) {
      // 从每条未走边出发
      for (const nk of adj.get(start).next) {
        const ek = start < nk ? start + '|' + nk : nk + '|' + start;
        if (seenEdge.has(ek)) continue;
        const loop = [];
        let cur = start, prev = null, guard = 0;
        while (cur && guard++ < 200000) {
          loop.push(adj.get(cur).p);
          const nxts = adj.get(cur).next;
          let chosen = null;
          for (const x of nxts) {
            const e2 = cur < x ? cur + '|' + x : x + '|' + cur;
            if (!seenEdge.has(e2)) { chosen = x; break; }
          }
          if (!chosen) break;
          const e2 = cur < chosen ? cur + '|' + chosen : chosen + '|' + cur;
          seenEdge.add(e2);
          prev = cur; cur = chosen;
          if (cur === start) break;
        }
        if (loop.length >= 3) loops.push(loop);
      }
    }
    return loops;
  }

  /* ============================ 导出 OBJ ============================ */
  function exportOBJ(result) {
    const lines = [];
    lines.push('# Weighted Straight Skeleton Roof — 与三维视图网格逐顶点一致');
    lines.push('# generated by RoofEngine (self-implemented weighted wavefront)');
    lines.push('o ' + (result.name || 'roof').replace(/\s+/g, '_'));
    let vCount = 0;
    const faceBlocks = [];
    for (const f of result.faces) {
      const start = vCount; // 本面 meshVertices 个数
      f.meshVertices.forEach((p, i) => {
        lines.push(`v ${p[0].toFixed(10)} ${p[1].toFixed(10)} ${p[2].toFixed(10)}`);
        // vt：沿檐口方向展开 u=沿边距离，v=向内进深（山墙用高度）
        let u, vv;
        if (f.gable) {
          u = (p[0] - f.px) * f.ux + (p[1] - f.py) * f.uy;
          vv = p[2];
        } else {
          u = (p[0] - f.px) * f.ux + (p[1] - f.py) * f.uy;
          vv = f.nx * (p[0] - f.px) + f.ny * (p[1] - f.py); // = z/slope
        }
        lines.push(`vt ${u.toFixed(10)} ${vv.toFixed(10)}`);
        lines.push(`vn ${f.normal[0].toFixed(10)} ${f.normal[1].toFixed(10)} ${f.normal[2].toFixed(10)}`);
        vCount++;
      });
      const triCount = f.meshVertices.length / 3;
      lines.push(`g ring_${f.source_ring}_edge_${f.source_edge}${f.gable ? '_gable' : ''}`);
      lines.push(`usemtl ${f.gable ? 'gable' : 'slope_' + f.slope}`);
      for (let t = 0; t < triCount; t++) {
        const i0 = start + t * 3 + 1, i1 = start + t * 3 + 2, i2 = start + t * 3 + 3;
        lines.push(`f ${i0}/${i0}/${i0} ${i1}/${i1}/${i1} ${i2}/${i2}/${i2}`);
      }
    }
    return lines.join('\n') + '\n';
  }

  /* ============================ 导出骨架 JSON ============================ */
  function exportSkeletonJSON(result) {
    const doc = {
      schema: 'weighted-straight-skeleton/v1',
      name: result.name,
      convention: 'ring index 0=outer, 1..=holes; eid is global source-edge id',
      edges: result.model.rings.flatMap(r => r.edges.map(e => ({
        eid: e.eid, ring: e.ring, ring_role: e.ringRole, edge: e.index,
        slope: e.slope, gable: e.gable,
        from: [e.P.x, e.P.y], to: [e.Q.x, e.Q.y],
      }))),
      nodes: result.nodes.map(n => ({
        id: n.id, x: n.x, y: n.y, h: n.h,
        event_type: n.event_type, edge_ids: n.edge_ids,
      })),
      skeleton_edges: result.gedges.filter(g => !g.eave).map(g => ({
        id: g.id, u: g.u, v: g.v,
        type: g.type, left_edge: g.pair[0], right_edge: g.pair[1],
      })),
      eave_edges: result.gedges.filter(g => g.eave).map(g => ({
        id: g.id, u: g.u, v: g.v, source_edge: g.sourceEid,
      })),
      faces: result.faces.map(f => ({
        source_ring: f.source_ring, source_edge: f.source_edge, eid: f.eid,
        gable: f.gable, slope: f.slope,
        plane: f.gable ? null : { nx: f.nx, ny: f.ny, c: f.c, slope: f.slope },
        polygon_3d: f.polygon_3d,
      })),
      stats: result.stats,
      warnings: result.warnings,
    };
    return JSON.stringify(doc, null, 2);
  }

  // 给 UI 的三维网格数据（非索引三角形，与 OBJ 完全同源）
  function getMeshData(result) {
    const positions = [];
    const normals = [];
    const colors = [];
    for (const f of result.faces) {
      for (const tri of f.triangles) {
        for (const p of tri) {
          positions.push(p[0], p[1], p[2]);
          normals.push(f.normal[0], f.normal[1], f.normal[2]);
        }
      }
    }
    return { positions, normals, faceCount: result.faces.length };
  }

  return {
    validateDoc,
    buildModel,
    compute: computeSkeleton,
    sliceWavefront,
    sliceRoofMesh,
    sliceRoofSegments,
    exportOBJ,
    exportSkeletonJSON,
    getMeshData,
    geometry: { signedArea, earcut, segIntersect, pointInRing, dist, cross, sub },
    constants: { CLUSTER_TOL, MAX_HOLES, MAX_VERTS, SLOPE_MIN, SLOPE_MAX },
  };
});
