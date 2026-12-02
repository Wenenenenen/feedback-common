/* ============================================================
 * 驳船稳性求解核心
 *
 * 纯函数，不依赖 DOM、Canvas 或任何现成的浮力 / 多边形裁切库。
 *
 * 约定（与 samples/barge-trim.json 的“说明”字段一致）：
 *  - 坐标 x 向右、y 向上；角度绕原点逆时针；重力取单位值 1。
 *  - 旋转后水线是水平线 y = t，y ≤ t 的一侧为水下。
 *  - 净排水面积 = 外环水下面积 − 所有“进水”内舱的水下面积；封闭舱不扣。
 *    水线把外环或内舱截成多个不连通部分时，逐块累加。
 *  - 浮心 B 是净排水区域的形心；力矩 M = 总质量 × (x_B − x_G)。
 *  - 所需排水超过满排量 → 沉没；恰好满排 → 水线取 y_max
 *    （能淹没整个外环的最低水线）。
 *  - |M| ≤ 1e-6 记零。一段连续零采样，只有当它左右最近的非零采样
 *    分别为正、负时，才与这两个采样并作一个“回正”区间；其余零采样
 *    单独成“零”区间。沉没断开区间。扫角去重后升序，不跨首尾。
 * ============================================================ */
(function (global) {
  'use strict';

  var MOMENT_ZERO = 1e-6;
  var MAX_POINTS = 2000;
  var MAX_CARGO = 32;
  var MAX_ANGLES = 360;
  var MAX_COORD = 32;
  var BISECT_ITERS = 64;

  /* ---------------- 基础向量 ---------------- */
  function cross(ax, ay, bx, by) { return ax * by - ay * bx; }
  function vlen(x, y) { return Math.hypot(x, y); }

  /* 0/90/180/270 用精确三角函数值，避免 cos(90°) ≈ 6e-17 的噪声 */
  function cosSinDeg(deg) {
    if (Number.isInteger(deg)) {
      var r = ((deg % 360) + 360) % 360;
      if (r === 0) return [1, 0];
      if (r === 90) return [0, 1];
      if (r === 180) return [-1, 0];
      if (r === 270) return [0, -1];
    }
    var rad = deg * Math.PI / 180;
    return [Math.cos(rad), Math.sin(rad)];
  }

  function rotateRing(ring, c, s) {
    var out = new Array(ring.length);
    for (var i = 0; i < ring.length; i++) {
      var p = ring[i];
      out[i] = [c * p[0] - s * p[1], s * p[0] + c * p[1]];
    }
    return out;
  }

  /* ---------------- 多边形基础 ---------------- */
  function signedArea(ring) {
    var s = 0;
    for (var i = 0, n = ring.length; i < n; i++) {
      var a = ring[i], b = ring[(i + 1) % n];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return s / 2;
  }

  function ringCentroid(ring) {
    var a = 0, mx = 0, my = 0;
    for (var i = 0, n = ring.length; i < n; i++) {
      var p = ring[i], q = ring[(i + 1) % n];
      var cr = p[0] * q[1] - q[0] * p[1];
      a += cr;
      mx += (p[0] + q[0]) * cr;
      my += (p[1] + q[1]) * cr;
    }
    a *= 0.5;
    if (a === 0) return null;
    return [mx / (6 * a), my / (6 * a)];
  }

  function distPointSeg(px, py, ax, ay, bx, by) {
    var abx = bx - ax, aby = by - ay;
    var l2 = abx * abx + aby * aby;
    if (l2 < 1e-30) return vlen(px - ax, py - ay);
    var t = ((px - ax) * abx + (py - ay) * aby) / l2;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    return vlen(px - (ax + t * abx), py - (ay + t * aby));
  }

  /* 0 外部，1 内部，2 边界（容差内） */
  function pointInRing(px, py, ring, tol) {
    var inside = false;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      var a = ring[j], b = ring[i];
      if (distPointSeg(px, py, a[0], a[1], b[0], b[1]) <= tol) return 2;
      if ((a[1] > py) !== (b[1] > py)) {
        var x = (b[0] - a[0]) * (py - a[1]) / (b[1] - a[1]) + a[0];
        if (px < x) inside = !inside;
      }
    }
    return inside ? 1 : 0;
  }

  /* 两线段关系：null 或 { touch, collinear, overlapLength, t, u } */
  function segRelation(ax, ay, bx, by, cx, cy, dx, dy) {
    var rx = bx - ax, ry = by - ay;
    var sx = dx - cx, sy = dy - cy;
    var lr = vlen(rx, ry), ls = vlen(sx, sy);
    var eps = 1e-12 * (lr + ls + 1);
    var den = cross(rx, ry, sx, sy);
    var qx = cx - ax, qy = cy - ay;
    if (Math.abs(den) > eps * lr * ls) {
      var t = cross(qx, qy, sx, sy) / den;
      var u = cross(qx, qy, rx, ry) / den;
      var tolT = 1e-12, tolU = 1e-12;
      if (t < -tolT || t > 1 + tolT || u < -tolU || u > 1 + tolU) return null;
      var touch = t <= tolT || t >= 1 - tolT || u <= tolU || u >= 1 - tolU;
      return { touch: touch, collinear: false, t: t, u: u, overlapLength: 0 };
    }
    /* 平行：共线才可能接触 */
    var dq = cross(qx, qy, rx, ry);
    if (Math.abs(dq) > eps * lr * (vlen(qx, qy) + 1)) return null;
    var rr = rx * rx + ry * ry;
    if (rr < 1e-30) return null;
    var t0 = (qx * rx + qy * ry) / rr;
    var t1 = ((dx - ax) * rx + (dy - ay) * ry) / rr;
    var lo = Math.min(t0, t1), hi = Math.max(t0, t1);
    var segTol = 1e-9;
    if (hi < -segTol || lo > 1 + segTol) return null;
    var overlap = Math.min(hi, 1) - Math.max(lo, 0);
    return {
      touch: overlap <= segTol, collinear: true,
      overlapLength: Math.max(0, overlap), t: Math.max(0, Math.min(1, lo)), u: 0
    };
  }

  /* ---------------- 轮廓清洗 ---------------- */
  function cleanRing(raw, label, warnings, errors) {
    if (!Array.isArray(raw) || raw.length < 3) {
      errors.push(label + '：至少需要 3 个点');
      return null;
    }
    if (raw.length > MAX_POINTS) {
      errors.push(label + '：点数 ' + raw.length + '，上限 ' + MAX_POINTS);
      return null;
    }
    var ring = [];
    var dropped = 0;
    for (var i = 0; i < raw.length; i++) {
      var p = raw[i];
      if (!Array.isArray(p) || p.length < 2 || !isFinite(p[0]) || !isFinite(p[1])) {
        errors.push(label + '：第 ' + (i + 1) + ' 个点不是有效坐标');
        return null;
      }
      var x = +p[0], y = +p[1];
      if (Math.abs(x) > MAX_COORD + 1e-9 || Math.abs(y) > MAX_COORD + 1e-9) {
        errors.push(label + '：第 ' + (i + 1) + ' 个点超出 ±' + MAX_COORD);
        return null;
      }
      var last = ring[ring.length - 1];
      if (last && Math.abs(last[0] - x) <= 1e-12 && Math.abs(last[1] - y) <= 1e-12) {
        dropped++;
        continue;
      }
      ring.push([x, y]);
    }
    if (ring.length > 1) {
      var first = ring[0], end = ring[ring.length - 1];
      if (Math.abs(first[0] - end[0]) <= 1e-12 && Math.abs(first[1] - end[1]) <= 1e-12) {
        ring.pop();
        dropped++;
      }
    }
    if (dropped > 0) warnings.push(label + '：已去掉 ' + dropped + ' 个重复点（含重复末点）');
    if (ring.length < 3) {
      errors.push(label + '：去重后不足 3 个点');
      return null;
    }
    return ring;
  }

  function edgeName(i) { return '边 ' + (i + 1); }
  function edgePair(a, b) { return edgeName(a) + ' 与 ' + edgeName(b); }

  /* 返回自相交信息：{ errors: string[], marks: [{a,b}] }。仅检查同一环内部。 */
  function ringSelfCheck(ring, label, marks, holdIndex) {
    var errs = [];
    var n = ring.length;
    var i, j;
    for (i = 0; i < n; i++) {
      var ax = ring[i][0], ay = ring[i][1];
      var bx = ring[(i + 1) % n][0], by = ring[(i + 1) % n][1];
      if (vlen(bx - ax, by - ay) <= 1e-12) {
        errs.push(edgeName(i) + ' 长度为零');
        marks.push({ holdIndex: holdIndex, a: i, b: i });
        continue;
      }
      for (j = i + 1; j < n; j++) {
        var adjacent = (j === i + 1) || (i === 0 && j === n - 1);
        var cx = ring[j][0], cy = ring[j][1];
        var dx = ring[(j + 1) % n][0], dy = ring[(j + 1) % n][1];
        var rel = segRelation(ax, ay, bx, by, cx, cy, dx, dy);
        if (!rel) continue;
        if (adjacent) {
          /* 相邻边允许共线同向，折返重叠才算坏 */
          var ux = bx - ax, uy = by - ay;
          var vx = dx - cx, vy = dy - cy;
          if (rel.collinear && (ux * vx + uy * vy) < 0) {
            errs.push(edgePair(i, j) + ' 共线折返重叠');
            marks.push({ holdIndex: holdIndex, a: i, b: j });
            break;
          }
          continue;
        }
        if (rel.collinear && rel.overlapLength <= 1e-9) continue; /* 仅端点相接由重复点清洗处理 */
        errs.push(rel.collinear
          ? edgePair(i, j) + ' 共线重叠'
          : edgePair(i, j) + ' 相交');
        marks.push({ holdIndex: holdIndex, a: i, b: j });
        break;
      }
      if (errs.length > 24) break;
    }
    return errs;
  }

  function ringCrossCheck(ringA, ringB, labelA, labelB, marks, holdIndex, otherHold, allowTouch) {
    var n = ringA.length, m = ringB.length;
    for (var i = 0; i < n; i++) {
      var ax = ringA[i][0], ay = ringA[i][1];
      var bx = ringA[(i + 1) % n][0], by = ringA[(i + 1) % n][1];
      /* AABB 粗筛 */
      var minax = Math.min(ax, bx), maxax = Math.max(ax, bx);
      var minay = Math.min(ay, by), maxay = Math.max(ay, by);
      for (var j = 0; j < m; j++) {
        var cx = ringB[j][0], cy = ringB[j][1];
        var dx = ringB[(j + 1) % m][0], dy = ringB[(j + 1) % m][1];
        if (Math.max(cx, dx) < minax - 1e-9 || Math.min(cx, dx) > maxax + 1e-9) continue;
        if (Math.max(cy, dy) < minay - 1e-9 || Math.min(cy, dy) > maxay + 1e-9) continue;
        var rel = segRelation(ax, ay, bx, by, cx, cy, dx, dy);
        if (!rel) continue;
        if (allowTouch && rel.touch) continue;
        marks.push({ holdIndex: holdIndex, a: i, otherHold: otherHold, otherA: j });
        return labelA + ' 的 ' + edgeName(i) + ' 与 ' + labelB + ' 的 ' + edgeName(j) +
          (rel.touch && !rel.collinear ? ' 相接触' : ' 相交');
      }
    }
    return null;
  }

  /* ---------------- 输入校验 ---------------- */

  /* 只重验质量、密度、载荷与舱状态，环几何沿用上一次已校验的结果。
   * 用于拖动货载、改质量这类不改变轮廓的编辑，避免 2000 点每次做 O(n²) 自交检查。
   * allowed 是上一次的校验结果：只要轮廓引用数量与点数和草稿一致就复用。 */
  function sameRing(raw, clean) {
    if (!Array.isArray(raw) || raw.length !== clean.length) return false;
    for (var i = 0; i < clean.length; i++) {
      var p = raw[i];
      if (!Array.isArray(p) || p[0] !== clean[i][0] || p[1] !== clean[i][1]) return false;
    }
    return true;
  }

  function validateSceneLight(data, allowed) {
    if (!allowed || !allowed.scene) return null;
    var outer = allowed.scene.outer;
    var holds = allowed.scene.holds;
    if (!sameRing(data.outer, outer)) return null;
    if (!Array.isArray(data.holds) || data.holds.length !== holds.length) return null;
    for (var i = 0; i < holds.length; i++) {
      var h = data.holds[i];
      if (!h || !sameRing(h.ring, holds[i].ring)) return null;
    }
    var warnings = [];
    var errors = [];

    var cargoRaw = Array.isArray(data.cargo) ? data.cargo : [];
    if (cargoRaw.length > MAX_CARGO) errors.push('点载荷 ' + cargoRaw.length + ' 个，超过上限 ' + MAX_CARGO);
    var cargo = [];
    for (var ci = 0; ci < cargoRaw.length && ci < MAX_CARGO; ci++) {
      var g = cargoRaw[ci] || {};
      if (!Array.isArray(g.point) || !isFinite(g.point[0]) || !isFinite(g.point[1])) {
        errors.push('载荷 #' + (ci + 1) + ' 缺少有效坐标');
        continue;
      }
      if (!isFinite(g.mass) || +g.mass < 0) {
        errors.push('载荷 #' + (ci + 1) + ' 质量无效');
        continue;
      }
      cargo.push({
        id: g.id != null && g.id !== '' ? String(g.id) : '货' + (ci + 1),
        mass: +g.mass,
        point: [+g.point[0], +g.point[1]],
        sourceIndex: ci
      });
    }

    var hullMass = data.hull && isFinite(data.hull.mass) ? +data.hull.mass : 0;
    var hullPoint = data.hull && Array.isArray(data.hull.point) &&
      isFinite(data.hull.point[0]) && isFinite(data.hull.point[1])
      ? [+data.hull.point[0], +data.hull.point[1]] : [0, 0];
    if (!isFinite(hullMass) || hullMass < 0) errors.push('船体质量无效');

    var density = isFinite(data.density) ? +data.density : 1;
    if (!(density >= 0.25 && density <= 4)) errors.push('水密度须在 0.25 到 4 之间');

    var totalMass = hullMass + cargo.reduce(function (s, c) { return s + c.mass; }, 0);
    if (!(totalMass > 0)) errors.push('船体质量与全部载荷质量之和须大于 0');

    var nextHolds = holds.map(function (h, k) {
      return {
        id: h.id, ring: h.ring,
        flooded: !!(data.holds[k] && data.holds[k].flooded),
        area: h.area, sourceIndex: h.sourceIndex
      };
    });

    var scene = errors.length ? null : {
      outer: allowed.scene.outer,
      holds: nextHolds,
      hull: { mass: hullMass, point: hullPoint },
      cargo: cargo,
      density: density,
      totalMass: totalMass,
      angles: allowed.scene.angles,
      totalPoints: allowed.scene.totalPoints
    };
    return { errors: errors, warnings: warnings, marks: [], scene: scene };
  }

  function validateScene(data) {
    var errors = [];
    var warnings = [];
    var marks = [];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { errors: ['导入内容不是 JSON 对象'], warnings: warnings, marks: marks, scene: null };
    }

    var outer = cleanRing(data.outer, '外环', warnings, errors);
    if (outer) {
      var selfErrs = ringSelfCheck(outer, '外环', marks, -1);
      if (selfErrs.length) {
        errors.push('外环：' + selfErrs.slice(0, 4).join('；') +
          (selfErrs.length > 4 ? '；…共 ' + selfErrs.length + ' 处' : ''));
      } else if (Math.abs(signedArea(outer)) < 1e-12) {
        errors.push('外环面积为零');
      }
    }

    var holds = [];
    var rawHolds = Array.isArray(data.holds) ? data.holds : [];
    if (rawHolds.length > 64) errors.push('内舱 ' + rawHolds.length + ' 个，超过上限 64');
    for (var hi = 0; hi < rawHolds.length && hi < 64; hi++) {
      var h = rawHolds[hi] || {};
      var hlabel = '内舱 ' + (h.id != null && h.id !== '' ? '“' + h.id + '”' : '#' + (hi + 1));
      var ring = cleanRing(h.ring, hlabel, warnings, errors);
      if (!ring) continue;
      var hErrs = ringSelfCheck(ring, hlabel, marks, hi);
      if (hErrs.length) {
        errors.push(hErrs.slice(0, 4).join('；'));
        continue;
      }
      if (Math.abs(signedArea(ring)) < 1e-12) {
        errors.push(hlabel + ' 面积为零');
        continue;
      }
      if (outer) {
        var onTol = 1e-9;
        var bad = -1, state = 0, onEdge = 0;
        for (var vi = 0; vi < ring.length; vi++) {
          state = pointInRing(ring[vi][0], ring[vi][1], outer, onTol);
          if (state === 0) { bad = vi; break; }
          if (state === 2) onEdge++;
        }
        if (onEdge && bad < 0) warnings.push(hlabel + ' 有顶点贴在外环边上');
        if (bad >= 0) {
          errors.push(hlabel + ' 的顶点 ' + (bad + 1) + ' 在外环之外');
          marks.push({ holdIndex: hi, a: 0, otherHold: -2, otherA: 0, vertex: bad, kind: 'outside' });
          continue;
        }
        var ha = Math.abs(signedArea(ring)), oa = Math.abs(signedArea(outer));
        if (ha >= oa - 1e-9 * oa) {
          errors.push(hlabel + ' 面积不小于外环，无法作为内舱');
          continue;
        }
        var crossMsg = ringCrossCheck(ring, outer, hlabel, '外环', marks, hi, -2, true);
        if (crossMsg) {
          errors.push(crossMsg);
          continue;
        }
      }
      holds.push({
        id: h.id != null && h.id !== '' ? String(h.id) : '舱' + (hi + 1),
        ring: ring,
        flooded: !!h.flooded,
        area: Math.abs(signedArea(ring)),
        sourceIndex: hi
      });
    }

    /* 内舱之间的相交 / 包含（互不接触） */
    for (var a = 0; a < holds.length; a++) {
      for (var b = a + 1; b < holds.length; b++) {
        var A = holds[a], B = holds[b];
        var msg = ringCrossCheck(A.ring, B.ring, '内舱“' + A.id + '”', '内舱“' + B.id + '”',
          marks, A.sourceIndex, B.sourceIndex);
        if (!msg) {
          var AinsideB = pointInRing(A.ring[0][0], A.ring[0][1], B.ring, 1e-9);
          var BinsideA = pointInRing(B.ring[0][0], B.ring[0][1], A.ring, 1e-9);
          if (AinsideB === 1 || AinsideB === 2) msg = '内舱“' + A.id + '”位于内舱“' + B.id + '”内';
          else if (BinsideA === 1 || BinsideA === 2) msg = '内舱“' + B.id + '”位于内舱“' + A.id + '”内';
        }
        if (msg) errors.push('内舱相交：' + msg);
      }
    }

    var cargoRaw = Array.isArray(data.cargo) ? data.cargo : [];
    if (cargoRaw.length > MAX_CARGO) {
      errors.push('点载荷 ' + cargoRaw.length + ' 个，超过上限 ' + MAX_CARGO);
    }
    var cargo = [];
    for (var ci = 0; ci < cargoRaw.length && ci < MAX_CARGO; ci++) {
      var g = cargoRaw[ci] || {};
      if (!Array.isArray(g.point) || !isFinite(g.point[0]) || !isFinite(g.point[1])) {
        errors.push('载荷 #' + (ci + 1) + ' 缺少有效坐标');
        continue;
      }
      if (!isFinite(g.mass) || +g.mass < 0) {
        errors.push('载荷 #' + (ci + 1) + ' 质量无效');
        continue;
      }
      cargo.push({
        id: g.id != null && g.id !== '' ? String(g.id) : '货' + (ci + 1),
        mass: +g.mass,
        point: [+g.point[0], +g.point[1]],
        sourceIndex: ci
      });
    }

    var hullMass = data.hull && isFinite(data.hull.mass) ? +data.hull.mass : 0;
    var hullPoint = data.hull && Array.isArray(data.hull.point) &&
      isFinite(data.hull.point[0]) && isFinite(data.hull.point[1])
      ? [+data.hull.point[0], +data.hull.point[1]] : [0, 0];
    if (!isFinite(hullMass) || hullMass < 0) errors.push('船体质量无效');

    var density = isFinite(data.density) ? +data.density : 1;
    if (!(density >= 0.25 && density <= 4)) errors.push('水密度须在 0.25 到 4 之间');

    var totalMass = hullMass + cargo.reduce(function (s, c) { return s + c.mass; }, 0);
    if (!(totalMass > 0)) errors.push('船体质量与全部载荷质量之和须大于 0');

    var totalPts = (outer ? outer.length : 0) +
      holds.reduce(function (s, h) { return s + h.ring.length; }, 0);
    if (outer && totalPts > MAX_POINTS) {
      errors.push('轮廓共 ' + totalPts + ' 点，超过上限 ' + MAX_POINTS);
    }

    var angles = [];
    var seen = {};
    var rounded = 0;
    var rawAngles = Array.isArray(data.angles) ? data.angles : [];
    for (var k = 0; k < rawAngles.length; k++) {
      var ang = rawAngles[k];
      if (!isFinite(ang)) continue;
      ang = +ang;
      var r = Math.round(ang);
      if (Math.abs(ang - r) > 1e-9) rounded++;
      var key = String(r);
      if (!seen[key]) { seen[key] = true; angles.push(r); }
    }
    if (rounded) warnings.push(rounded + ' 个非整数角度已四舍五入');
    angles.sort(function (x, y) { return x - y; });
    if (angles.length > MAX_ANGLES) {
      warnings.push('角度 ' + angles.length + ' 个，超过上限 ' + MAX_ANGLES + '，只取最小的 ' + MAX_ANGLES + ' 个');
      angles = angles.slice(0, MAX_ANGLES);
    }

    var scene = null;
    if (!errors.length) {
      scene = {
        outer: outer,
        holds: holds,
        hull: { mass: hullMass, point: hullPoint },
        cargo: cargo,
        density: density,
        totalMass: totalMass,
        angles: angles,
        totalPoints: totalPts
      };
    }
    return { errors: errors, warnings: warnings, marks: marks, scene: scene };
  }

  /* ============================================================
   * 水下面积与一阶矩（格林公式线积分，不做多边形裁切）
   *
   * 区域 = 多边形 ∩ {y ≤ t}。边界上的水平边 dy = 0 不贡献：
   *   面积      A  = ∮ x dy
   *   ∬ x dA    Mx = ∮ x²/2 dy
   *   ∬ y dA    My = ∮ x·y dy
   * 每条边只保留 y ≤ t 的参数区间；凹多边形和“水线把区域截成
   * 多个不连通部分”都会自然按边界累加，无需显式合并。
   * ============================================================ */
  function ringToFlat(ring, c, s) {
    var n = ring.length;
    var flat = new Float64Array(n * 2);
    var ymin = Infinity, ymax = -Infinity;
    for (var i = 0; i < n; i++) {
      var x = ring[i][0], y = ring[i][1];
      var X = c * x - s * y, Y = s * x + c * y;
      flat[2 * i] = X;
      flat[2 * i + 1] = Y;
      if (Y < ymin) ymin = Y;
      if (Y > ymax) ymax = Y;
    }
    return { flat: flat, n: n, ymin: ymin, ymax: ymax };
  }

  function submergedInto(r, t, acc) {
    if (!(t > r.ymin)) return acc || [0, 0, 0];
    var flat = r.flat, n = r.n;
    var area = acc ? acc[0] : 0;
    var mx = acc ? acc[1] : 0;
    var my = acc ? acc[2] : 0;
    for (var i = 0; i < n; i++) {
      var j = (i + 1) % n;
      var px = flat[2 * i], py = flat[2 * i + 1];
      var qx = flat[2 * j], qy = flat[2 * j + 1];
      var dx = qx - px, dy = qy - py;
      if (dy === 0) continue;
      var a, b;
      if (dy > 0) {
        a = 0;
        b = (t - py) / dy;
        if (b > 1) b = 1;
      } else {
        a = (t - py) / dy;
        if (a < 0) a = 0;
        b = 1;
      }
      if (!(b > a)) continue;
      var db = b - a;
      var b2 = b * b - a * a;
      var b3 = b * b * b - a * a * a;
      area += dy * (px * db + dx * b2 / 2);
      mx += dy / 2 * (px * px * db + px * dx * b2 + dx * dx * b3 / 3);
      my += dy * (px * py * db + (px * dy + py * dx) * b2 / 2 + dx * dy * b3 / 3);
    }
    if (acc) { acc[0] = area; acc[1] = mx; acc[2] = my; return acc; }
    return [area, mx, my];
  }

  /* 带方向归一化（顺时针环取反） */
  function submergedStats(r, t) {
    var s = submergedInto(r, t, null);
    if (s[0] < 0) { s[0] = -s[0]; s[1] = -s[1]; s[2] = -s[2]; }
    return s;
  }

  /* 旋转后的场景：外环 + 内舱（各自 flat）+ 质点 */
  function rotateScene(scene, deg) {
    var cs = cosSinDeg(deg);
    var c = cs[0], s = cs[1];
    var outer = ringToFlat(scene.outer, c, s);
    var holds = new Array(scene.holds.length);
    for (var i = 0; i < scene.holds.length; i++) {
      var h = scene.holds[i];
      var r = ringToFlat(h.ring, c, s);
      holds[i] = {
        id: h.id, flooded: h.flooded, sourceIndex: h.sourceIndex,
        flat: r.flat, n: r.n, ymin: r.ymin, ymax: r.ymax,
        ringWorld: null
      };
    }
    var mass = 0, gx = 0, gy = 0;
    var hull = null;
    if (scene.hull.mass > 0) {
      var hx = c * scene.hull.point[0] - s * scene.hull.point[1];
      var hy = s * scene.hull.point[0] + c * scene.hull.point[1];
      mass += scene.hull.mass; gx += scene.hull.mass * hx; gy += scene.hull.mass * hy;
    }
    var cargo = new Array(scene.cargo.length);
    for (var k = 0; k < scene.cargo.length; k++) {
      var cg = scene.cargo[k];
      var wx = c * cg.point[0] - s * cg.point[1];
      var wy = s * cg.point[0] + c * cg.point[1];
      mass += cg.mass; gx += cg.mass * wx; gy += cg.mass * wy;
      cargo[k] = { id: cg.id, mass: cg.mass, point: [wx, wy], sourceIndex: cg.sourceIndex };
    }
    var cgw = mass > 0 ? [gx / mass, gy / mass] : [0, 0];
    return {
      angle: deg, c: c, s: s,
      outer: outer, holds: holds, cargo: cargo,
      mass: mass, cg: cgw,
      fullNetArea: null
    };
  }

  /* 净排水面积与一阶矩：外环 − 进水舱 */
  function netStatsAt(rot, t) {
    var o = submergedStats(rot.outer, t);
    var area = o[0], mx = o[1], my = o[2];
    var holes = [];
    for (var i = 0; i < rot.holds.length; i++) {
      var h = rot.holds[i];
      if (!h.flooded) continue;
      var hs = submergedStats(h, t);
      if (hs[0] > 0) {
        holes.push({ holdIndex: h.sourceIndex, area: hs[0] });
        area -= hs[0]; mx -= hs[1]; my -= hs[2];
      }
    }
    return { area: area, mx: mx, my: my, holes: holes };
  }

  function fullNetArea(rot) {
    var t = rot.outer.ymax + 1;
    var s = netStatsAt(rot, t);
    return Math.max(0, s.area);
  }

  /* 单调不减的净排水面积 A(t)；求最低的 t 使 A(t) ≥ target（二分） */
  function lowestWaterline(rot, target) {
    var lo = rot.outer.ymin - 1;
    var hi = rot.outer.ymax + 1;
    for (var it = 0; it < BISECT_ITERS; it++) {
      var mid = (lo + hi) / 2;
      if (mid === lo || mid === hi) break;
      if (netStatsAt(rot, mid).area < target) lo = mid; else hi = mid;
      if (hi - lo <= 1e-15 * (1 + Math.abs(hi))) break;
    }
    return (lo + hi) / 2;
  }

  /* 求水线：净排水面积 = mass / density。
   * 超出满排 → 沉没；恰好满排 → 能淹没外环的最低水线。 */
  function solveWaterline(rot, density) {
    var req = rot.mass / density;
    var fullArea = fullNetArea(rot);
    var scale = Math.max(1, Math.abs(fullArea));
    var tol = 1e-12 * scale;
    if (req > fullArea + tol) {
      return {
        status: 'sunk', waterline: null, stats: null,
        reqArea: req, fullArea: fullArea, exactFull: false
      };
    }
    if (req >= fullArea - tol) {
      /* 恰好满排：取刚好淹没整个外环的最低水线 */
      var tf = lowestWaterline(rot, fullArea - tol);
      var top = rot.outer.ymax;
      if (tf > top - 1e-9) tf = top;
      return {
        status: 'float', waterline: tf, stats: netStatsAt(rot, tf),
        reqArea: req, fullArea: fullArea, exactFull: true
      };
    }
    var t = lowestWaterline(rot, req);
    return {
      status: 'float', waterline: t, stats: netStatsAt(rot, t),
      reqArea: req, fullArea: fullArea, exactFull: false
    };
  }

  function cleanNum(v) {
    if (!isFinite(v)) return v;
    var r = Math.round(v * 1e12) / 1e12;
    return r === 0 ? 0 : r;
  }

  function computeAngle(scene, deg) {
    var rot = rotateScene(scene, deg);
    var sol = solveWaterline(rot, scene.density);
    var row = {
      angle: deg,
      status: sol.status,
      waterline: null,
      netArea: null,
      cg: [cleanNum(rot.cg[0]), cleanNum(rot.cg[1])],
      cb: null,
      moment: null,
      reqArea: sol.reqArea,
      fullArea: sol.fullArea,
      subArea: null,
      holes: []
    };
    if (sol.status === 'sunk') return { row: row, rot: rot };
    var st = sol.stats;
    var area = st.area;
    row.waterline = cleanNum(sol.waterline);
    row.netArea = cleanNum(area);
    row.subArea = cleanNum(st.area);
    row.holes = st.holes.map(function (h) { return { holdIndex: h.holdIndex, area: cleanNum(h.area) }; });
    if (area > 1e-12) {
      var bx = st.mx / area, by = st.my / area;
      row.cb = [cleanNum(bx), cleanNum(by)];
      row.moment = cleanNum(rot.mass * (bx - rot.cg[0]));
    }
    return { row: row, rot: rot };
  }

  /* ---------------- 力矩符号与区间 ---------------- */
  function momentSign(row) {
    if (row.status !== 'float' || row.moment == null || !isFinite(row.moment)) return null;
    if (row.moment > MOMENT_ZERO) return 1;
    if (row.moment < -MOMENT_ZERO) return -1;
    return 0;
  }

  /* rows 已按角度升序。返回 intervals（只覆盖漂浮段，沉没断开）。 */
  function groupMoments(rows) {
    var signs = new Array(rows.length);
    for (var i = 0; i < rows.length; i++) signs[i] = momentSign(rows[i]);
    var zones = new Array(rows.length);
    for (var zi = 0; zi < rows.length; zi++) {
      zones[zi] = rows[zi].status === 'float' ? '零' : null;
    }
    var intervals = [];
    var start = -1;
    for (var k = 0; k <= rows.length; k++) {
      var floating = k < rows.length && rows[k].status === 'float';
      if (floating && start < 0) start = k;
      if (!floating && start >= 0) {
        emitSegment(rows, signs, zones, intervals, start, k - 1);
        start = -1;
      }
    }
    return { zones: zones, intervals: intervals };
  }

  /* 漂浮段 [s, e]：先找连续非零采样之间的 正→负 跨越，
   * 跨越区间（含夹着的零采样）标“回正”；其余按符号标正/负/零。 */
  function emitSegment(rows, signs, zones, intervals, s, e) {
    var i;
    for (i = s; i <= e; i++) {
      zones[i] = signs[i] === 1 ? '正' : signs[i] === -1 ? '负' : '零';
    }
    var prev = -1;
    for (i = s; i <= e; i++) {
      if (signs[i] === 0) continue;
      if (prev >= 0 && signs[prev] === 1 && signs[i] === -1) {
        /* 只有中间全是近零采样时，才与两端并作一个回正区间 */
        var onlyZeros = true;
        for (var z = prev + 1; z < i; z++) {
          if (signs[z] !== 0) { onlyZeros = false; break; }
        }
        if (onlyZeros) {
          zones[prev] = '回正';
          zones[i] = '回正';
          for (var m = prev + 1; m < i; m++) zones[m] = '回正';
        }
      }
      prev = i;
    }
    var j = s;
    while (j <= e) {
      var z = zones[j], je = j;
      while (je + 1 <= e && zones[je + 1] === z) je++;
      intervals.push({
        kind: z,
        from: rows[j].angle,
        to: rows[je].angle,
        fromIndex: j,
        toIndex: je
      });
      j = je + 1;
    }
  }

  /* ---------------- 整场景求解 ---------------- */
  function solveScene(scene) {
    var rows = [];
    var t0 = nowMs();
    for (var i = 0; i < scene.angles.length; i++) {
      rows.push(computeAngle(scene, scene.angles[i]).row);
    }
    var g = groupMoments(rows);
    var elapsed = nowMs() - t0;
    return { rows: rows, zones: g.zones, intervals: g.intervals, elapsedMs: elapsed };
  }

  function nowMs() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  /* ---------------- CSV ---------------- */
  var CSV_HEADER = ['角度', '状态', '水线', '净排水面积', '重心x', '重心y', '浮心x', '浮心y', '力矩', '力矩区间'];

  function fmtNum(v) {
    if (v == null || !isFinite(v)) return '';
    if (v === 0) return '0';
    var r = Math.round(v * 1e12) / 1e12;
    if (r === 0) return '0';
    var s = r.toFixed(12);
    s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }

  function quote(s) {
    s = String(s);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function toCSV(result) {
    var rows = result.rows, zones = result.zones;
    var lines = [CSV_HEADER.join(',')];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var sunk = r.status === 'sunk';
      lines.push([
        quote(fmtNum(r.angle)),
        quote(sunk ? '沉没' : '漂浮'),
        sunk ? '' : quote(fmtNum(r.waterline)),
        sunk ? '' : quote(fmtNum(r.netArea)),
        quote(fmtNum(r.cg[0])),
        quote(fmtNum(r.cg[1])),
        sunk || !r.cb ? '' : quote(fmtNum(r.cb[0])),
        sunk || !r.cb ? '' : quote(fmtNum(r.cb[1])),
        sunk || r.moment == null ? '' : quote(fmtNum(r.moment)),
        sunk ? '' : quote(zones[i] || '')
      ].join(','));
    }
    return '﻿' + lines.join('\r\n') + '\r\n';
  }

  var Engine = {
    MOMENT_ZERO: MOMENT_ZERO,
    MAX_POINTS: MAX_POINTS,
    MAX_CARGO: MAX_CARGO,
    MAX_ANGLES: MAX_ANGLES,
    MAX_COORD: MAX_COORD,
    CSV_HEADER: CSV_HEADER,
    cosSinDeg: cosSinDeg,
    signedArea: signedArea,
    ringCentroid: ringCentroid,
    pointInRing: pointInRing,
    segRelation: segRelation,
    validateScene: validateScene,
    validateSceneLight: validateSceneLight,
    ringToFlat: ringToFlat,
    rotateScene: rotateScene,
    submergedStats: submergedStats,
    netStatsAt: netStatsAt,
    fullNetArea: fullNetArea,
    solveWaterline: solveWaterline,
    computeAngle: computeAngle,
    momentSign: momentSign,
    groupMoments: groupMoments,
    solveScene: solveScene,
    fmtNum: fmtNum,
    toCSV: toCSV
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Engine;
  global.BargeEngine = Engine;
})(typeof globalThis !== 'undefined' ? globalThis : this);
