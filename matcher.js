/*
 * 手势符文校验核心（浏览器 / Node 通用，无任何外部依赖）。
 * 规则（与数据包说明一致）：
 *  - 坐标为绝对值至 1000000 的整数；每笔先去连续重复点；空笔、整幅宽高均为 0 拒绝。
 *  - 整幅减最小坐标，各轴共用 256/较长边 的比例，半数向远离零取整，不再去重。
 *  - 模板可先左右镜像再旋转 90° 整数倍，变换后重新减最小坐标；试画不变。
 *  - 模板各组依次消费同样笔数，组内一一对应。
 *  - 点距为两点横纵差绝对值之和；路径从首对到尾对，步为横、纵或斜；
 *    横纵多付罚分；同类连续横步或纵步最多 2 步，斜步清零。
 *  - 预算 = 全部模板 × 变换 × 同组候选笔对的点数乘积之和；可倒画的笔正反分别计入；
 *    笔数与试画不同的模板不计。
 */
(function (global) {
  'use strict';

  var LIMITS = {
    maxTemplates: 48,     // 至多 48 个模板
    maxStrokes: 10,       // 每个符号至多 10 笔
    maxPoints: 128,       // 每笔至多 128 点
    maxCoord: 1000000,    // 坐标绝对值上限
    normSize: 256,        // 归一化长边
    maxHoldRun: 2,        // 同类连续横/纵步上限
    cellBudget: 20000000, // 对齐格预算上限（2000 万）
    timeBudgetMs: 8000    // 满额比较时限
  };

  function roundHalfAway(v) { return v < 0 ? -Math.round(-v) : Math.round(v); }

  function isInt(v) { return typeof v === 'number' && isFinite(v) && Math.floor(v) === v; }

  /* 校验原始（未归一化）符号。返回错误字符串或 null。 */
  function validateRawSymbol(strokes) {
    if (!Array.isArray(strokes) || strokes.length === 0) return '没有笔';
    if (strokes.length > LIMITS.maxStrokes)
      return '笔数 ' + strokes.length + ' 超过上限 ' + LIMITS.maxStrokes;
    for (var s = 0; s < strokes.length; s++) {
      var st = strokes[s];
      if (!Array.isArray(st) || st.length === 0) return '第 ' + (s + 1) + ' 笔为空笔';
      if (st.length > LIMITS.maxPoints)
        return '第 ' + (s + 1) + ' 笔点数 ' + st.length + ' 超过上限 ' + LIMITS.maxPoints;
      for (var i = 0; i < st.length; i++) {
        var p = st[i];
        if (!Array.isArray(p) || p.length !== 2 || !isInt(p[0]) || !isInt(p[1]))
          return '第 ' + (s + 1) + ' 笔第 ' + (i + 1) + ' 点不是整数坐标对';
        if (Math.abs(p[0]) > LIMITS.maxCoord || Math.abs(p[1]) > LIMITS.maxCoord)
          return '第 ' + (s + 1) + ' 笔第 ' + (i + 1) + ' 点坐标绝对值超过 ' + LIMITS.maxCoord;
      }
    }
    return null;
  }

  function dedupConsecutive(points) {
    var out = [];
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      var q = out[out.length - 1];
      if (!q || q[0] !== p[0] || q[1] !== p[1]) out.push([p[0], p[1]]);
    }
    return out;
  }

  /* 归一化：每笔去连续重复点 → 整幅减最小坐标 → 各轴共用 256/较长边 缩放
   * （半数向远离零取整，不再去重）。返回 { strokes, width, height } 或 { error }。 */
  function normalizeSymbol(rawStrokes) {
    var strokes = [];
    for (var s = 0; s < rawStrokes.length; s++) {
      var st = dedupConsecutive(rawStrokes[s]);
      if (st.length === 0) return { error: '第 ' + (s + 1) + ' 笔为空笔' };
      strokes.push(st);
    }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (s = 0; s < strokes.length; s++) {
      for (var i = 0; i < strokes[s].length; i++) {
        var x = strokes[s][i][0], y = strokes[s][i][1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    var w = maxX - minX, h = maxY - minY;
    if (w === 0 && h === 0) return { error: '整幅宽高均为 0' };
    var scale = LIMITS.normSize / Math.max(w, h);
    var out = strokes.map(function (st) {
      return st.map(function (p) {
        return [roundHalfAway((p[0] - minX) * scale), roundHalfAway((p[1] - minY) * scale)];
      });
    });
    return { strokes: out, width: w, height: h };
  }

  /* 模板变换：先左右镜像，再旋转 90° 整数倍，变换后重新减最小坐标。 */
  function transformSymbol(norm, mirror, rotation) {
    var minX = Infinity, minY = Infinity;
    var moved = norm.strokes.map(function (st) {
      return st.map(function (p) {
        var x = p[0], y = p[1], nx, ny;
        if (mirror) x = -x;
        switch (rotation) {
          case 90: nx = -y; ny = x; break;
          case 180: nx = -x; ny = -y; break;
          case 270: nx = y; ny = -x; break;
          default: nx = x; ny = y;
        }
        if (nx < minX) minX = nx;
        if (ny < minY) minY = ny;
        return [nx, ny];
      });
    });
    return {
      strokes: moved.map(function (st) {
        return st.map(function (p) { return [p[0] - minX, p[1] - minY]; });
      })
    };
  }

  function reversedPts(pts) { return pts.slice().reverse(); }

  /*
   * 逐笔单调对齐（只算分，滚动行）。
   * 状态：S0 上一步为斜/起点；H1/H2 连续横步第 1/2 步；V1/V2 连续纵步第 1/2 步。
   * 横纵步多付 holdCost；同类连续横步或纵步最多 2 步；斜步清零。
   * 返回最小总分，无法对齐返回 Infinity。
   */
  function pairCost(tPts, aPts, holdCost) {
    var n = tPts.length, m = aPts.length;
    var pS0 = new Float64Array(m), pH1 = new Float64Array(m), pH2 = new Float64Array(m),
        pV1 = new Float64Array(m), pV2 = new Float64Array(m);
    var cS0 = new Float64Array(m), cH1 = new Float64Array(m), cH2 = new Float64Array(m),
        cV1 = new Float64Array(m), cV2 = new Float64Array(m);
    for (var i = 0; i < n; i++) {
      var tx = tPts[i][0], ty = tPts[i][1];
      for (var j = 0; j < m; j++) {
        var dx = tx - aPts[j][0]; if (dx < 0) dx = -dx;
        var dy = ty - aPts[j][1]; if (dy < 0) dy = -dy;
        var d = dx + dy;
        if (i === 0 && j === 0) {
          cS0[0] = d; cH1[0] = cH2[0] = cV1[0] = cV2[0] = Infinity;
          continue;
        }
        var s0 = Infinity;
        if (i > 0 && j > 0) {
          var b = pS0[j - 1];
          if (pH1[j - 1] < b) b = pH1[j - 1];
          if (pH2[j - 1] < b) b = pH2[j - 1];
          if (pV1[j - 1] < b) b = pV1[j - 1];
          if (pV2[j - 1] < b) b = pV2[j - 1];
          s0 = b + d;
        }
        cS0[j] = s0;
        var h1 = Infinity, h2 = Infinity;
        if (i > 0) {
          var bh = pS0[j];
          if (pV1[j] < bh) bh = pV1[j];
          if (pV2[j] < bh) bh = pV2[j];
          h1 = bh + d + holdCost;
          h2 = pH1[j] + d + holdCost;
        }
        cH1[j] = h1; cH2[j] = h2;
        var v1 = Infinity, v2 = Infinity;
        if (j > 0) {
          var bv = cS0[j - 1];
          if (cH1[j - 1] < bv) bv = cH1[j - 1];
          if (cH2[j - 1] < bv) bv = cH2[j - 1];
          v1 = bv + d + holdCost;
          v2 = cV1[j - 1] + d + holdCost;
        }
        cV1[j] = v1; cV2[j] = v2;
      }
      var t;
      t = pS0; pS0 = cS0; cS0 = t;
      t = pH1; pH1 = cH1; cH1 = t;
      t = pH2; pH2 = cH2; cH2 = t;
      t = pV1; pV1 = cV1; cV1 = t;
      t = pV2; pV2 = cV2; cV2 = t;
    }
    var r = pS0[m - 1];
    if (pH1[m - 1] < r) r = pH1[m - 1];
    if (pH2[m - 1] < r) r = pH2[m - 1];
    if (pV1[m - 1] < r) r = pV1[m - 1];
    if (pV2[m - 1] < r) r = pV2[m - 1];
    return r;
  }

  function argmin5(states, k) {
    var s = 0;
    for (var t = 1; t < 5; t++) if (states[t][k] < states[s][k]) s = t;
    return s;
  }
  function argmin3(states, a, b, c, k) {
    var s = a;
    if (states[b][k] < states[s][k]) s = b;
    if (states[c][k] < states[s][k]) s = c;
    return s;
  }

  /* 与 pairCost 同规则，但保留完整表格并回溯路径（用于见证）。
   * 返回 { cost, path }，path 元素 { i, j, step, d, pen }，
   * step: 'start' | 'diag' | 't'（模板进、试画停）| 'a'（试画进、模板停）。 */
  function pairCostWithPath(tPts, aPts, holdCost) {
    var n = tPts.length, m = aPts.length, size = n * m;
    var S0 = new Float64Array(size), H1 = new Float64Array(size),
        H2 = new Float64Array(size), V1 = new Float64Array(size), V2 = new Float64Array(size);
    for (var i = 0; i < n; i++) {
      var tx = tPts[i][0], ty = tPts[i][1];
      for (var j = 0; j < m; j++) {
        var dx = tx - aPts[j][0]; if (dx < 0) dx = -dx;
        var dy = ty - aPts[j][1]; if (dy < 0) dy = -dy;
        var d = dx + dy, k = i * m + j;
        if (i === 0 && j === 0) {
          S0[k] = d; H1[k] = H2[k] = V1[k] = V2[k] = Infinity;
          continue;
        }
        var s0 = Infinity;
        if (i > 0 && j > 0) {
          var p = k - m - 1;
          s0 = Math.min(S0[p], H1[p], H2[p], V1[p], V2[p]) + d;
        }
        S0[k] = s0;
        var h1 = Infinity, h2 = Infinity;
        if (i > 0) {
          var q = k - m;
          h1 = Math.min(S0[q], V1[q], V2[q]) + d + holdCost;
          h2 = H1[q] + d + holdCost;
        }
        H1[k] = h1; H2[k] = h2;
        var v1 = Infinity, v2 = Infinity;
        if (j > 0) {
          var r = k - 1;
          v1 = Math.min(S0[r], H1[r], H2[r]) + d + holdCost;
          v2 = V1[r] + d + holdCost;
        }
        V1[k] = v1; V2[k] = v2;
      }
    }
    var states = [S0, H1, H2, V1, V2];
    var last = size - 1, s = 0;
    for (var t = 1; t < 5; t++) if (states[t][last] < states[s][last]) s = t;
    var cost = states[s][last];
    if (!isFinite(cost)) return { cost: Infinity, path: null };
    var path = [];
    var ci = n - 1, cj = m - 1;
    for (;;) {
      var kk = ci * m + cj;
      var ddx = tPts[ci][0] - aPts[cj][0]; if (ddx < 0) ddx = -ddx;
      var ddy = tPts[ci][1] - aPts[cj][1]; if (ddy < 0) ddy = -ddy;
      path.push({
        i: ci, j: cj,
        step: s === 0 ? (ci === 0 && cj === 0 ? 'start' : 'diag') : (s <= 2 ? 't' : 'a'),
        d: ddx + ddy,
        pen: s === 0 ? 0 : holdCost
      });
      if (ci === 0 && cj === 0) break;
      if (s === 0) { s = argmin5(states, kk - m - 1); ci--; cj--; }
      else if (s === 1) { s = argmin3(states, 0, 3, 4, kk - m); ci--; }
      else if (s === 2) { s = 1; ci--; }
      else if (s === 3) { s = argmin3(states, 0, 1, 2, kk - 1); cj--; }
      else { s = 3; cj--; }
    }
    path.reverse();
    return { cost: cost, path: path };
  }

  function popcount(x) { var c = 0; while (x) { x &= x - 1; c++; } return c; }

  /* 组内一一配对：k×k 代价矩阵的最小权完美匹配（k ≤ 10，位掩码 DP）。
   * 返回 { cost, perm }，perm[t] = 试画笔下标；无法配对 cost 为 Infinity。 */
  function bestAssignment(costM) {
    var k = costM.length, size = 1 << k;
    var dp = new Float64Array(size);
    for (var i = 0; i < size; i++) dp[i] = Infinity;
    dp[0] = 0;
    var parent = new Int32Array(size);
    for (var mask = 0; mask < size; mask++) {
      var t = popcount(mask);
      if (t >= k || dp[mask] === Infinity) continue;
      for (var a = 0; a < k; a++) {
        if (mask & (1 << a)) continue;
        var c = dp[mask] + costM[t][a];
        var nm = mask | (1 << a);
        if (c < dp[nm]) { dp[nm] = c; parent[nm] = a; }
      }
    }
    if (dp[size - 1] === Infinity) return { cost: Infinity, perm: null };
    var perm = new Array(k), mk = size - 1;
    for (var tt = k - 1; tt >= 0; tt--) {
      var aa = parent[mk];
      perm[tt] = aa;
      mk &= ~(1 << aa);
    }
    return { cost: dp[size - 1], perm: perm };
  }

  function buildTransforms(tpl) {
    var out = [];
    var mirrors = tpl.mirror ? [false, true] : [false];
    for (var m = 0; m < mirrors.length; m++)
      for (var r = 0; r < tpl.rotations.length; r++)
        out.push({ mirror: mirrors[m], rotation: tpl.rotations[r] });
    return out;
  }

  /* 整理包内模板：校验、归一化、展开变换列表。 */
  function prepareTemplates(rawTemplates) {
    return rawTemplates.map(function (rt, idx) {
      var tpl = {
        id: (rt && isInt(rt.id)) ? rt.id : idx,
        name: (rt && typeof rt.name === 'string') ? rt.name : '',
        rotations: [], mirror: false, groups: [], strokeCount: 0,
        norm: null, error: null, transforms: []
      };
      var rawRots = (rt && Array.isArray(rt.rotations)) ? rt.rotations : [0];
      var rots = [];
      for (var i = 0; i < rawRots.length; i++) {
        var r = rawRots[i];
        if ((r === 0 || r === 90 || r === 180 || r === 270) && rots.indexOf(r) < 0) rots.push(r);
      }
      if (rots.length === 0) tpl.error = '没有可用的旋转';
      tpl.rotations = rots.sort(function (a, b) { return a - b; });
      tpl.mirror = !!(rt && rt.mirror);
      var groups = rt && rt.groups;
      if (!tpl.error && (!Array.isArray(groups) || groups.length === 0)) tpl.error = '没有笔组';
      var flatRaw = [];
      if (!tpl.error) {
        for (var g = 0; g < groups.length; g++) {
          var grp = groups[g];
          if (!Array.isArray(grp) || grp.length === 0) { tpl.error = '第 ' + (g + 1) + ' 组为空'; break; }
          var outGrp = [];
          for (var s = 0; s < grp.length; s++) {
            var st = grp[s];
            if (!st || !Array.isArray(st.points)) { tpl.error = '第 ' + (g + 1) + ' 组第 ' + (s + 1) + ' 笔缺少 points'; break; }
            outGrp.push({ reverse: !!st.reverse, points: st.points });
            flatRaw.push(st.points);
          }
          if (tpl.error) break;
          tpl.groups.push(outGrp);
        }
      }
      if (!tpl.error) {
        var verr = validateRawSymbol(flatRaw);
        if (verr) tpl.error = verr;
      }
      if (!tpl.error) {
        var norm = normalizeSymbol(flatRaw);
        if (norm.error) tpl.error = norm.error;
        else { tpl.norm = norm; tpl.strokeCount = flatRaw.length; }
      }
      tpl.transforms = buildTransforms(tpl);
      return tpl;
    });
  }

  /* 预算：全部模板 × 变换 × 同组候选笔对的点数乘积之和；
   * 可倒画的笔正反分别计入；笔数与试画不同的模板不计。 */
  function computeBudget(templates, attemptNorm) {
    var total = 0, details = [];
    var aLen = attemptNorm.strokes.map(function (s) { return s.length; });
    for (var ti = 0; ti < templates.length; ti++) {
      var tpl = templates[ti];
      if (tpl.error) { details.push({ id: tpl.id, cells: 0, note: '无效：' + tpl.error }); continue; }
      if (tpl.strokeCount !== aLen.length) { details.push({ id: tpl.id, cells: 0, note: '笔数不符（不计入）' }); continue; }
      var perCombo = 0, aBase = 0;
      for (var g = 0; g < tpl.groups.length; g++) {
        var grp = tpl.groups[g];
        for (var s = 0; s < grp.length; s++) {
          var tLen = tpl.norm.strokes[aBase + s].length;
          var mult = grp[s].reverse ? 2 : 1;
          for (var a = 0; a < grp.length; a++) perCombo += tLen * aLen[aBase + a] * mult;
        }
        aBase += grp.length;
      }
      var cells = perCombo * tpl.transforms.length;
      total += cells;
      details.push({ id: tpl.id, cells: cells, note: '' });
    }
    return { total: total, details: details };
  }

  /* 单个模板：对每个变换求组内最优配对，取总分最低的合法配法。 */
  function matchTemplate(tpl, attemptNorm, holdCost) {
    var best = null;
    for (var c = 0; c < tpl.transforms.length; c++) {
      var combo = tpl.transforms[c];
      var tf = transformSymbol(tpl.norm, combo.mirror, combo.rotation);
      var total = 0, ok = true, groupsOut = [];
      var aBase = 0;
      for (var g = 0; g < tpl.groups.length && ok; g++) {
        var grp = tpl.groups[g], k = grp.length;
        var costM = [], dirM = [];
        for (var ti = 0; ti < k; ti++) {
          costM.push([]); dirM.push([]);
          var tPts = tf.strokes[aBase + ti];
          for (var ai = 0; ai < k; ai++) {
            var aPts = attemptNorm.strokes[aBase + ai];
            var c0 = pairCost(tPts, aPts, holdCost);
            var c1 = Infinity;
            if (grp[ti].reverse) c1 = pairCost(reversedPts(tPts), aPts, holdCost);
            if (c0 <= c1) { costM[ti][ai] = c0; dirM[ti][ai] = 0; }
            else { costM[ti][ai] = c1; dirM[ti][ai] = 1; }
          }
        }
        var asg = bestAssignment(costM);
        if (!isFinite(asg.cost)) { ok = false; break; }
        total += asg.cost;
        groupsOut.push({ aBase: aBase, perm: asg.perm, dirM: dirM });
        aBase += k;
      }
      if (ok && (best === null || total < best.score)) {
        best = { score: total, mirror: combo.mirror, rotation: combo.rotation, tf: tf, groups: groupsOut };
      }
    }
    if (!best) return { id: tpl.id, name: tpl.name, status: 'unalignable' };
    /* 见证：对最优变换重算路径，记录每对点的来路。 */
    var witness = { mirror: best.mirror, rotation: best.rotation, groups: [] };
    for (var g2 = 0; g2 < best.groups.length; g2++) {
      var go = best.groups[g2];
      var pairs = [];
      for (var t2 = 0; t2 < go.perm.length; t2++) {
        var a2 = go.perm[t2];
        var tIdx = go.aBase + t2, aIdx = go.aBase + a2;
        var rev = go.dirM[t2][a2] === 1;
        var pts = best.tf.strokes[tIdx];
        if (rev) pts = reversedPts(pts);
        var aPts2 = attemptNorm.strokes[aIdx];
        var pw = pairCostWithPath(pts, aPts2, holdCost);
        var n2 = pts.length;
        var path = pw.path.map(function (cell) {
          return {
            t: rev ? (n2 - 1 - cell.i) : cell.i,
            a: cell.j, step: cell.step, d: cell.d, pen: cell.pen
          };
        });
        pairs.push({
          tStroke: tIdx, aStroke: aIdx, reversed: rev, cost: pw.cost,
          tPts: pts, aPts: aPts2, path: path
        });
      }
      witness.groups.push({ pairs: pairs });
    }
    return { id: tpl.id, name: tpl.name, status: 'ok', score: best.score, witness: witness };
  }

  /* 整幅试画对全部模板。结果排序：可比较者按 (分数, 模板编号)，
   * 无法对齐 / 笔数不符 / 无效依次靠后并按编号排序。 */
  function matchAttempt(attemptNorm, templates, holdCost) {
    var results = [], cellsUsed = 0;
    for (var ti = 0; ti < templates.length; ti++) {
      var tpl = templates[ti];
      if (tpl.error) { results.push({ id: tpl.id, name: tpl.name, status: 'invalid', error: tpl.error }); continue; }
      if (tpl.strokeCount !== attemptNorm.strokes.length) {
        results.push({ id: tpl.id, name: tpl.name, status: 'incompatible' });
        continue;
      }
      /* 与预算同口径的计格 */
      var perCombo = 0, aBase = 0;
      for (var g = 0; g < tpl.groups.length; g++) {
        var grp = tpl.groups[g];
        for (var s = 0; s < grp.length; s++) {
          var tLen = tpl.norm.strokes[aBase + s].length;
          var mult = grp[s].reverse ? 2 : 1;
          for (var a = 0; a < grp.length; a++)
            perCombo += tLen * attemptNorm.strokes[aBase + a].length * mult;
        }
        aBase += grp.length;
      }
      cellsUsed += perCombo * tpl.transforms.length;
      results.push(matchTemplate(tpl, attemptNorm, holdCost));
    }
    var rank = { ok: 0, unalignable: 1, incompatible: 2, invalid: 3 };
    results.sort(function (x, y) {
      if (rank[x.status] !== rank[y.status]) return rank[x.status] - rank[y.status];
      if (x.status === 'ok' && x.score !== y.score) return x.score - y.score;
      return x.id - y.id;
    });
    return { results: results, cellsUsed: cellsUsed };
  }

  var Matcher = {
    LIMITS: LIMITS,
    validateRawSymbol: validateRawSymbol,
    normalizeSymbol: normalizeSymbol,
    transformSymbol: transformSymbol,
    pairCost: pairCost,
    pairCostWithPath: pairCostWithPath,
    bestAssignment: bestAssignment,
    buildTransforms: buildTransforms,
    prepareTemplates: prepareTemplates,
    computeBudget: computeBudget,
    matchAttempt: matchAttempt
  };
  global.Matcher = Matcher;
  if (typeof module !== 'undefined' && module.exports) module.exports = Matcher;
})(typeof self !== 'undefined' ? self : globalThis);
