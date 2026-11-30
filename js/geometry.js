/* 每簇几何：精确最小包围球（Welzl）、单位球面最小法线球冠、透视锥顶、
 * snorm8 四字节保守打包（计入轴向解码角误差） */
(function (global) {
  'use strict';
  const MC = global.MC || (global.MC = {});
  const v3 = MC.v3;

  const PI = Math.PI;
  // 约定：最小半角 >= pi/2 - 1e-6 即不可剔除。比较留数值裕量，避免 90° 临界被浮点误差误判
  const CAP_LIMIT = PI / 2 - 1e-6;
  function angleAtLimit(halfAngle) { return halfAngle >= CAP_LIMIT - 1e-10; }

  /** 确定性 PRNG（mulberry32），保证分簇后几何结果可复现 */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function solve3(A, b) {
    const m = [
      [A[0], A[1], A[2], b[0]],
      [A[3], A[4], A[5], b[1]],
      [A[6], A[7], A[8], b[2]],
    ];
    for (let col = 0; col < 3; col++) {
      let piv = col;
      for (let r = col + 1; r < 3; r++)
        if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r;
      if (Math.abs(m[piv][col]) < 1e-14) return null;
      const tmp = m[piv]; m[piv] = m[col]; m[col] = tmp;
      for (let r = 0; r < 3; r++) {
        if (r === col) continue;
        const f = m[r][col] / m[col][col];
        for (let k = col; k < 4; k++) m[r][k] -= f * m[col][k];
      }
    }
    return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
  }

  /* ---------------- 3D 最小包围球 ---------------- */

  function sphereFrom1(a) { return { c: v3.copy(a), r: 0 }; }
  function sphereFrom2(a, b) {
    const c = v3.scale(v3.add(a, b), 0.5);
    return { c, r: v3.dist(a, b) / 2 };
  }
  function sphereFrom3(a, b, c) {
    const A = [
      2 * (b[0] - a[0]), 2 * (b[1] - a[1]), 2 * (b[2] - a[2]),
      2 * (c[0] - a[0]), 2 * (c[1] - a[1]), 2 * (c[2] - a[2]),
    ];
    const n = v3.cross(v3.sub(b, a), v3.sub(c, a));
    A.push(n[0], n[1], n[2]);
    const B = [
      b[0] * b[0] + b[1] * b[1] + b[2] * b[2] - (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]),
      c[0] * c[0] + c[1] * c[1] + c[2] * c[2] - (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]),
      v3.dot(n, a),
    ];
    const cen = solve3(A, B);
    if (!cen) return null;
    return { c: cen, r: v3.dist(cen, a) };
  }
  function sphereFrom4(a, b, c, d) {
    const A = [
      2 * (b[0] - a[0]), 2 * (b[1] - a[1]), 2 * (b[2] - a[2]),
      2 * (c[0] - a[0]), 2 * (c[1] - a[1]), 2 * (c[2] - a[2]),
      2 * (d[0] - a[0]), 2 * (d[1] - a[1]), 2 * (d[2] - a[2]),
    ];
    const B = [
      b[0] * b[0] + b[1] * b[1] + b[2] * b[2] - (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]),
      c[0] * c[0] + c[1] * c[1] + c[2] * c[2] - (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]),
      d[0] * d[0] + d[1] * d[1] + d[2] * d[2] - (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]),
    ];
    const cen = solve3(A, B);
    if (!cen) return null;
    return { c: cen, r: v3.dist(cen, a) };
  }

  function sphereContains(s, p) {
    const eps = 1e-10 * Math.max(1, s.r);
    return v3.dist(s.c, p) <= s.r + eps;
  }

  /** 支撑集平凡球；失败时枚举更小支撑集并取覆盖全部点的最小球 */
  function trivialSphere(R) {
    if (R.length === 0) return null; // 空集不包含任何点，强制点进入支撑集
    const tryBuild = () => {
      if (R.length === 1) return sphereFrom1(R[0]);
      if (R.length === 2) return sphereFrom2(R[0], R[1]);
      if (R.length === 3) return sphereFrom3(R[0], R[1], R[2]);
      if (R.length === 4) return sphereFrom4(R[0], R[1], R[2], R[3]);
      return { c: [0, 0, 0], r: 0 };
    };
    const s = tryBuild();
    if (s && R.every((p) => sphereContains(s, p))) return s;
    // 退化支撑：枚举所有去掉一个点的组合
    let best = null;
    for (let i = 0; i < R.length; i++) {
      const sub = R.slice(0, i).concat(R.slice(i + 1));
      const cs = trivialSphere(sub);
      if (cs && R.every((p) => sphereContains(cs, p)) && (!best || cs.r < best.r)) best = cs;
    }
    if (best) return best;
    // 最后兜底：质心 + 最大距离（仅理论上会到达）
    const c = [0, 0, 0];
    R.forEach((p) => { c[0] += p[0]; c[1] += p[1]; c[2] += p[2]; });
    c[0] /= R.length; c[1] /= R.length; c[2] /= R.length;
    let r = 0;
    R.forEach((p) => { r = Math.max(r, v3.dist(c, p)); });
    return { c, r };
  }

  function welzlSphere(P, n, R) {
    if (n === 0 || R.length === 4) {
      if (R.length === 0) return null; // 空基准：不包含任何点
      return trivialSphere(R);
    }
    const p = P[n - 1];
    const d = welzlSphere(P, n - 1, R);
    if (d !== null && sphereContains(d, p)) return d;
    return welzlSphere(P, n - 1, R.concat([p]));
  }

  function minBoundingSphere(points) {
    const P = points.map((p) => v3.copy(p));
    const rnd = mulberry32(0x9e3779b9);
    for (let i = P.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const t = P[i]; P[i] = P[j]; P[j] = t;
    }
    return welzlSphere(P, P.length, []);
  }

  /* ---------------- 单位球面最小法线球冠 ---------------- */

  function capContains(cap, n) {
    if (!cap.cullable) return true;
    // 角度域比较；容差需覆盖单位向量自点积的浮点误差（acos(1-1e-16)≈1.5e-8）
    const d = Math.max(-1, Math.min(1, v3.dot(n, cap.axis)));
    return Math.acos(d) <= cap.halfAngle + 1e-7;
  }

  function capFrom1(a) {
    return { cullable: true, axis: v3.copy(a), halfAngle: 0 };
  }
  function capFrom2(a, b) {
    const s = v3.add(a, b);
    if (v3.len(s) < 1e-12) return { cullable: false, axis: [0, 0, 0], halfAngle: PI };
    const axis = v3.normalize(s);
    const d = Math.max(-1, Math.min(1, v3.dot(a, axis)));
    const halfAngle = Math.acos(d);
    if (angleAtLimit(halfAngle)) return { cullable: false, axis: [0, 0, 0], halfAngle: PI };
    return { cullable: true, axis, halfAngle };
  }
  function capFrom3(a, b, c) {
    // 解 [a;b;c] x = (1,1,1)，等角点
    if (!a || !b || !c) return null;
    const x = solve3([a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]], [1, 1, 1]);
    if (!x || v3.len(x) < 1e-12) return null;
    let axis = v3.normalize(x);
    if (v3.dot(axis, a) < 0) axis = v3.scale(axis, -1);
    const d = Math.max(-1, Math.min(1, v3.dot(a, axis)));
    const halfAngle = Math.acos(d);
    // 三点必须同冠（角度域容差）
    const angB = Math.acos(Math.max(-1, Math.min(1, v3.dot(b, axis))));
    const angC = Math.acos(Math.max(-1, Math.min(1, v3.dot(c, axis))));
    if (angB > halfAngle + 1e-7 || angC > halfAngle + 1e-7) return null;
    if (halfAngle >= CAP_LIMIT) return { cullable: false, axis: [0, 0, 0], halfAngle: PI };
    return { cullable: true, axis, halfAngle };
  }

  /**
   * 单位球面最小包围球冠（精确、确定性）。
   * 三层 Welzl 最小包围圆（球面版），支撑集为 0..3 个必在冠边界的法线：
   *   welzl1: 无边界，遍历点，冠外点升为唯一边界；
   *   welzl2: 一个边界 a，冠外点与 a 共同定界（两点大圆中点）；
   *   welzl3: 两个边界 a,b，冠外点加入后用 capFrom3 三点等角定界。
   * 用固定种子洗牌保证结果确定可复现；空/对跖/共线退化由 capFrom1/2/3 兜底。
   * 最终 halfAngle 是覆盖全部法线的真实最小夹角（再经 enrichClusters 做 snorm8 保守化）。
   */
  function minNormalCap(normals) {
    const P = [];
    for (const n of normals) {
      const u = v3.normalize(n);
      if (!P.some((q) => 1 - v3.dot(q, u) < 1e-12)) P.push(u);
    }
    const N = P.length;
    if (N === 0) return { cullable: false, axis: [0, 0, 0], halfAngle: PI };

    // 确定性洗牌（固定种子）
    const rnd = mulberry32(0x2c1b3c6d);
    for (let i = N - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const t = P[i]; P[i] = P[j]; P[j] = t;
    }

    // 由边界支撑集构造最小冠（R 长度 1..3），枚举其子集取覆盖 R 的最小者
    // 由完整边界支撑集 R（1..3 个点）构造最小冠；必须覆盖 R 中每一个点
    function boundaryCap(R) {
      let cap;
      if (R.length === 1) cap = capFrom1(R[0]);
      else if (R.length === 2) cap = capFrom2(R[0], R[1]);
      else cap = capFrom3(R[0], R[1], R[2]);
      if (cap && cap.cullable && R.every((n) => capContains(cap, n))) return cap;
      // 三点等角无解或对跖退化：回退到覆盖 R 的最小 1/2 点冠
      let best = null;
      const take = (c) => {
        if (!c || !c.cullable || !R.every((n) => capContains(c, n))) return;
        if (!best || c.halfAngle < best.halfAngle) best = c;
      };
      for (let i = 0; i < R.length; i++) take(capFrom1(R[i]));
      for (let i = 0; i < R.length; i++) for (let j = i + 1; j < R.length; j++)
        take(capFrom2(R[i], R[j]));
      return best;
    }

    function welzl(n, R) {
      if (n === 0 || R.length >= 3) {
        const c = boundaryCap(R);
        return c || { cullable: false, axis: [0, 0, 0], halfAngle: PI };
      }
      const p = P[n - 1];
      const d = welzl(n - 1, R);
      if (d.cullable && capContains(d, p)) return d;
      // 支撑集去重（数值近邻视为同一点），避免重复边界点
      if (R.some((q) => 1 - v3.dot(q, p) < 1e-10)) return d.cullable ? d : { cullable: false, axis: [0, 0, 0], halfAngle: PI };
      return welzl(n - 1, R.concat([p]));
    }

    const cap = welzl(N, []);
    // 最终全局复核：半角以该轴对全部法线的真实最大夹角为准（杜绝支撑集数值误差）
    if (cap.cullable) {
      let realMax = 0;
      for (const n of P) realMax = Math.max(realMax, Math.acos(Math.max(-1, Math.min(1, v3.dot(n, cap.axis)))));
      cap.halfAngle = realMax;
      if (angleAtLimit(realMax)) return { cullable: false, axis: [0, 0, 0], halfAngle: PI };
    }
    if (cap.cullable) return cap;
    return { cullable: false, axis: [0, 0, 0], halfAngle: PI };
  }

  /** 暴力 O(m^3) 候选枚举，仅用于测试对照（数学完备，独立实现） */
  function minNormalCapExhaustive(normals) {
    const P = normals.map((n) => v3.copy(n));
    const m = P.length;
    if (m === 0) return { cullable: false, axis: [0, 0, 0], halfAngle: PI };
    const uniq = [];
    for (const n of P) if (!uniq.some((q) => 1 - v3.dot(q, n) < 1e-12)) uniq.push(n);
    const N = uniq.length;
    const covers = (axis, cosHalf) => {
      for (const n of uniq) if (v3.dot(n, axis) < cosHalf - 1e-10) return false;
      return true;
    };
    let best = { cullable: false, axis: [0, 0, 0], halfAngle: PI };
    const consider = (cap) => {
      if (!cap || !cap.cullable || !covers(cap.axis, Math.cos(cap.halfAngle))) return;
      if (angleAtLimit(cap.halfAngle)) return;
      if (!best.cullable || cap.halfAngle < best.halfAngle) best = cap;
    };
    for (let i = 0; i < N; i++) consider(capFrom1(uniq[i]));
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) consider(capFrom2(uniq[i], uniq[j]));
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++)
      for (let k = j + 1; k < N; k++) consider(capFrom3(uniq[i], uniq[j], uniq[k]));
    return best;
  }

  /* ---------------- 锥顶 ---------------- */

  function computeApex(c, axis, normals, v0list) {
    // 可剔除时 dot(n_k, axis) 恒正
    let tStar = -Infinity;
    for (let k = 0; k < normals.length; k++) {
      const n = normals[k];
      const denom = v3.dot(n, axis);
      const num = v3.dot(n, v3.sub(c, v0list[k]));
      const t = num / denom;
      if (t > tStar) tStar = t;
    }
    return v3.sub(c, v3.scale(axis, tStar));
  }

  /* ---------------- 每簇富集 + snorm8 保守量化 ---------------- */

  function enrichClusters(mesh, clusters) {
    const { vertices, indices, faceNormal } = mesh;
    const at = (i) => [vertices[3 * i], vertices[3 * i + 1], vertices[3 * i + 2]];

    for (const cl of clusters) {
      // 最小包围球
      const pts = cl.globalVertices.map(at);
      const sph = minBoundingSphere(pts);
      cl.sphere = sph;

      // 法线列表与 v0 列表
      const normals = cl.triangles.map((t) => [
        faceNormal[3 * t], faceNormal[3 * t + 1], faceNormal[3 * t + 2],
      ]);
      const v0list = cl.triangles.map((t) => at(indices[3 * t]));

      // 最小法线球冠
      const cap = minNormalCap(normals);
      cl.cone = cap;

      if (!cap.cullable) {
        cl.apex = [0, 0, 0];
        cl.apexCons = [0, 0, 0];
        cl.quant = { qx: 0, qy: 0, qz: 0, cutoff: 127, axisDec: [0, 0, 0], thetaCons: PI };
        continue;
      }

      // 精确锥顶（基于未量化轴）
      cl.apex = computeApex(sph.c, cap.axis, normals, v0list);

      // snorm8 轴量化
      const qx = clamp8(Math.round(cap.axis[0] * 127));
      const qy = clamp8(Math.round(cap.axis[1] * 127));
      const qz = clamp8(Math.round(cap.axis[2] * 127));
      if (qx === 0 && qy === 0 && qz === 0) {
        cl.apexCons = [0, 0, 0];
        cl.quant = { qx: 0, qy: 0, qz: 0, cutoff: 127, axisDec: [0, 0, 0], thetaCons: PI };
        cl.cone.cullable = false;
        cl.cone.halfAngle = PI;
        continue;
      }
      const axisDec = v3.normalize([qx, qy, qz]);
      let theta = 0;
      for (const n of normals) {
        const a = Math.acos(Math.max(-1, Math.min(1, v3.dot(n, axisDec))));
        if (a > theta) theta = a;
      }
      if (theta >= CAP_LIMIT) {
        cl.apexCons = [0, 0, 0];
        cl.quant = { qx, qy, qz, cutoff: 127, axisDec, thetaCons: theta };
        cl.cone.cullable = false;
        cl.cone.halfAngle = PI;
        continue;
      }
      let cutoff = Math.min(127, Math.ceil(Math.sin(theta) * 127 + 1e-6));
      if (cutoff >= 127) {
        // 127 为不可剔除保留值；达到即视为不可剔除（只可能偏保守，零误剔）
        cl.apexCons = [0, 0, 0];
        cl.quant = { qx, qy, qz, cutoff: 127, axisDec, thetaCons: theta };
        cl.cone.cullable = false;
        cl.cone.halfAngle = PI;
        continue;
      }
      const apexCons = computeApex(sph.c, axisDec, normals, v0list);
      cl.apexCons = apexCons;
      cl.quant = { qx, qy, qz, cutoff, axisDec, thetaCons: theta };
    }
    return clusters;
  }

  function clamp8(x) { return Math.max(-127, Math.min(127, x)); }

  /** 对给定单位轴 axis，求 normals 相对它的真实最大夹角（保守球冠角） */
  function maxAngleToAxis(normals, axis) {
    let theta = 0;
    for (const n of normals) {
      const a = Math.acos(Math.max(-1, Math.min(1, v3.dot(n, axis))));
      if (a > theta) theta = a;
    }
    return theta;
  }

  /**
   * 逐实例世界空间保守锥。
   * 把局部解码轴 aDec 经 M（含 sign(det) 翻转）变到世界并归一化，
   * 再对“变换后的真实世界法线”重算最大夹角与世界锥顶，确保非均匀缩放下仍保守。
   * @returns {cullable, axisWorld, sinTheta(或1表示不可剔除), apexWorld}
   */
  function buildInstanceCone(mesh, cl, M) {
    const q = cl.quant;
    if (q.cutoff >= 127) return { cullable: false };
    const detSign = MC.det3(M) < 0 ? -1 : 1;
    const axisWorld = v3.normalize(v3.scale(MC.transformDir(M, q.axisDec), detSign));

    // 世界法线（与逐三角形真值叉积同向）与世界 v0
    const { indices, vertices, faceNormal } = mesh;
    const normals = [];
    const v0list = [];
    for (const t of cl.triangles) {
      const i0 = indices[3 * t], i1 = indices[3 * t + 1], i2 = indices[3 * t + 2];
      const a = MC.transformPoint(M, [vertices[3 * i0], vertices[3 * i0 + 1], vertices[3 * i0 + 2]]);
      const b = MC.transformPoint(M, [vertices[3 * i1], vertices[3 * i1 + 1], vertices[3 * i1 + 2]]);
      const c = MC.transformPoint(M, [vertices[3 * i2], vertices[3 * i2 + 1], vertices[3 * i2 + 2]]);
      const wn = v3.normalize(v3.cross(v3.sub(b, a), v3.sub(c, a)));
      normals.push(wn);
      v0list.push(a);
      void i2;
    }
    const theta = maxAngleToAxis(normals, axisWorld);
    if (theta >= CAP_LIMIT - 1e-10) return { cullable: false };
    // 世界包围球心作为锥顶公式中的 c
    const m3 = [M[0], M[1], M[2], M[4], M[5], M[6], M[8], M[9], M[10]];
    const cWorld = MC.transformPoint(M, cl.sphere.c);
    const apexWorld = computeApex(cWorld, axisWorld, normals, v0list);
    return { cullable: true, axisWorld, sinTheta: Math.sin(theta), theta, apexWorld };
  }

  MC.maxAngleToAxis = maxAngleToAxis;
  MC.buildInstanceCone = buildInstanceCone;
  MC.minNormalCapExhaustive = minNormalCapExhaustive;

  MC.minBoundingSphere = minBoundingSphere;
  MC.minNormalCap = minNormalCap;
  MC.computeApex = computeApex;
  MC.enrichClusters = enrichClusters;
  MC.CAP_LIMIT = CAP_LIMIT;
  if (typeof module !== 'undefined' && module.exports) module.exports = MC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
