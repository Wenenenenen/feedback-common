/*
 * groove-clearance-plan / js/solver.js
 *
 * 唱片刻纹间距试排 —— 纯手写求解器，不依赖任何优化库。
 *
 * 模型（全部半径/偏移/间距/收量上限均为整数；播放顺序即数组顺序，盘外 -> 盘内）：
 *   扇位 i 的中心半径 r[i]；沟槽两边半径为 r[i]+lo[i]（内边）与 r[i]+hi[i]（外边），lo<=hi。
 *   1) 盘面允许半径 [inner, outer]，含端点：
 *        inner <= r[i]+lo[i]  =>  r[i] >= L[i] = inner - lo[i]
 *        r[i]+hi[i] <= outer  =>  r[i] <= U[i] = outer - hi[i]
 *   2) 播放顺序半径不增：r[i] >= r[i+1]
 *   3) 每步向内收量有各自上限 inwardLimit[i]：
 *        r[i]-r[i+1] <= lim[i]  =>  r[i+1] >= r[i] - lim[i]
 *   4) 同一方位相邻两圈（i 为外圈扇位，i+K 为内圈同方位扇位，K=sectorsPerTurn）：
 *        外圈沟槽内边 - 内圈沟槽外边 >= gap
 *          (r[i]+lo[i]) - (r[i+K]+hi[i+K]) >= gap
 *        => r[i] >= r[i+K] + (gap - lo[i] + hi[i+K])
 *   5) lock[i] 为整数时 r[i] 必须等于该值（用户在页面上的锁定覆盖文件中的 lock）。
 *
 * 所有两两约束都写成下界差分约束  r[v] - r[u] >= w，对应有向边 u -> v（权 w）。
 * 再加一个虚拟源 S（距离 0）向每个顶点连权 L[i] 的边 —— 实现上直接把 dist[i] 初始化为 L[i]。
 * 无正环时，从 S 出发的最长路距离就是满足全部下界约束的【逐分量最小】整数向量，
 * 因而也使总中心半径 sum(r) 最小；此时只要每个 dist[i] <= U[i]，它就是全局最优排法。
 * 存在正环 => 约束互相矛盾，无解；dist[i] > U[i] => 下界传播顶破盘面/锁定上界，无解。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.GrooveSolver = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var MAX_SECTORS = 6000;
  var MIN_PER_TURN = 2;
  var MAX_PER_TURN = 256;
  var MAX_ABS = 1000000;

  function isInt(v) {
    return typeof v === "number" && Number.isInteger(v);
  }

  /** 校验并规范化导入的 JSON；返回 {ok:true,data} 或 {ok:false,errors:[中文...]} */
  function validateData(raw) {
    var errors = [];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, errors: ["文件内容不是有效的 JSON 对象。"] };
    }
    function numField(obj, key, opts, label) {
      var v = obj[key];
      if (!isInt(v)) {
        errors.push(label + "字段 `" + key + "` 必须是整数（收到 " + JSON.stringify(v) + "）。");
        return null;
      }
      if (Math.abs(v) > MAX_ABS) {
        errors.push(label + "字段 `" + key + "` 的绝对值不得超过 " + MAX_ABS + "（收到 " + v + "）。");
      }
      if (opts.nonNeg && v < 0) errors.push(label + "字段 `" + key + "` 不能为负（收到 " + v + "）。");
      return v;
    }

    var inner = numField(raw, "inner", {}, "盘面内限");
    var outer = numField(raw, "outer", {}, "盘面外限");
    if (inner !== null && outer !== null && inner > outer) {
      errors.push("盘面内限 `inner`(" + inner + ") 不得大于外限 `outer`(" + outer + ")。");
    }
    var K = numField(raw, "sectorsPerTurn", {}, "每圈扇位数");
    if (K !== null && (K < MIN_PER_TURN || K > MAX_PER_TURN)) {
      errors.push("`sectorsPerTurn` 必须在 " + MIN_PER_TURN + " 到 " + MAX_PER_TURN + " 之间（收到 " + K + "）。");
    }
    var gap = numField(raw, "gap", { nonNeg: true }, "默认间距");

    var secs = raw.sectors;
    if (!Array.isArray(secs)) {
      errors.push("缺少 `sectors` 数组。");
    } else {
      if (secs.length < 1) errors.push("`sectors` 至少包含 1 个扇位。");
      if (secs.length > MAX_SECTORS) {
        errors.push("扇位数 " + secs.length + " 超过上限 " + MAX_SECTORS + "。");
      }
      for (var i = 0; i < secs.length; i++) {
        var s = secs[i];
        var where = "第 " + i + " 个扇位：";
        if (s === null || typeof s !== "object" || Array.isArray(s)) {
          errors.push(where + "必须是对象。");
          continue;
        }
        var lo = numField(s, "lo", {}, where);
        var hi = numField(s, "hi", {}, where);
        if (lo !== null && hi !== null && lo > hi) {
          errors.push(where + "`lo`(" + lo + ") 不得大于 `hi`(" + hi + ")。");
        }
        numField(s, "inwardLimit", { nonNeg: true }, where);
        if (s.lock !== null && s.lock !== undefined) {
          if (!isInt(s.lock)) errors.push(where + "`lock` 必须是整数或 null（收到 " + JSON.stringify(s.lock) + "）。");
          else if (Math.abs(s.lock) > MAX_ABS) errors.push(where + "`lock` 的绝对值不得超过 " + MAX_ABS + "。");
        }
      }
    }

    if (errors.length) return { ok: false, errors: errors };

    // 深拷贝为规范化纯数据，避免页面状态污染导入对象
    var data = {
      inner: raw.inner,
      outer: raw.outer,
      sectorsPerTurn: raw.sectorsPerTurn,
      gap: raw.gap,
      sectors: raw.sectors.map(function (s) {
        return {
          lo: s.lo,
          hi: s.hi,
          inwardLimit: s.inwardLimit,
          lock: s.lock === undefined ? null : s.lock
        };
      })
    };
    return { ok: true, data: data };
  }

  /**
   * 构造约束图。
   * options.gap：覆盖间距（整数）；options.locks：与 sectors 等长的数组，
   *   每项为整数（强制锁定）或 null（显式解锁）或 undefined（沿用文件 lock）。
   * 返回 {N,K,gap,L,U,edges,adj}，edge = {u,v,w,kind,i?}
   */
  function buildGraph(data, options) {
    options = options || {};
    var N = data.sectors.length;
    var K = data.sectorsPerTurn;
    var gap = isInt(options.gap) ? options.gap : data.gap;
    var locks = options.locks || null;

    var L = new Array(N);
    var U = new Array(N);
    var earlyConflicts = [];
    for (var i = 0; i < N; i++) {
      var s = data.sectors[i];
      var li = data.inner - s.lo;
      var ui = data.outer - s.hi;
      var lock = s.lock;
      if (locks && i < locks.length && locks[i] !== undefined) lock = locks[i];
      if (lock !== null) {
        li = Math.max(li, lock);
        ui = Math.min(ui, lock);
      }
      L[i] = li;
      U[i] = ui;
      if (li > ui) {
        earlyConflicts.push({
          i: i, kind: "lock-bounds", lock: lock,
          discLow: data.inner - s.lo, discHigh: data.outer - s.hi,
          L: li, U: ui
        });
      }
    }

    var edges = [];
    for (var j = 0; j < N - 1; j++) {
      // r[j] >= r[j+1]
      edges.push({ u: j + 1, v: j, w: 0, kind: "mono", i: j });
      // r[j+1] >= r[j] - inwardLimit[j]
      edges.push({ u: j, v: j + 1, w: -data.sectors[j].inwardLimit, kind: "limit", i: j });
    }
    for (var k = 0; k + K < N; k++) {
      // r[k] >= r[k+K] + gap - lo[k] + hi[k+K]
      var w = gap - data.sectors[k].lo + data.sectors[k + K].hi;
      edges.push({ u: k + K, v: k, w: w, kind: "gap", i: k, K: K, need: gap });
    }

    var adj = new Array(N);
    for (var a = 0; a < N; a++) adj[a] = [];
    for (var e = 0; e < edges.length; e++) {
      adj[edges[e].u].push(edges[e]);
    }
    return { N: N, K: K, gap: gap, L: L, U: U, edges: edges, adj: adj, earlyConflicts: earlyConflicts };
  }

  /** SPFA（队列式 Bellman-Ford）+ 路径长度正环探测。返回 {dist, cycleSuspect} */
  function spfa(g) {
    var N = g.N, adj = g.adj;
    var dist = g.L.slice();
    var inQueue = new Array(N);
    var queue = [];
    var qh = 0;
    for (var i = 0; i < N; i++) { inQueue[i] = true; queue.push(i); }
    var pathLen = new Array(N).fill(0);
    var relaxes = 0;
    var CYCLE_GUARD = N + 1;

    while (qh < queue.length) {
      var u = queue[qh++];
      inQueue[u] = false;
      var du = dist[u];
      var outs = adj[u];
      for (var e = 0; e < outs.length; e++) {
        var edge = outs[e];
        var nd = du + edge.w;
        if (nd > dist[edge.v]) {
          dist[edge.v] = nd;
          pathLen[edge.v] = pathLen[u] + 1;
          relaxes++;
          if (pathLen[edge.v] >= CYCLE_GUARD) {
            return { dist: dist, cycleSuspect: true };
          }
          if (!inQueue[edge.v]) {
            inQueue[edge.v] = true;
            queue.push(edge.v);
          }
        }
      }
    }
    return { dist: dist, cycleSuspect: false, relaxes: relaxes };
  }

  /**
   * 权威 Bellman-Ford（最长路）。做 N 轮全边扫描：
   *  - 某轮无更新 => 收敛，返回 converged:true 与 dist；
   *  - 第 N 轮仍有更新 => 存在正环，返回 converged:false 及前驱链以提取环。
   */
  function bellmanFord(g) {
    var N = g.N, edges = g.edges;
    var dist = g.L.slice();
    var pred = new Array(N).fill(-1);
    var predEdge = new Array(N).fill(-1);
    var lastUpdated = -1;
    var pass, ei;
    for (pass = 0; pass < N; pass++) {
      var updated = -1;
      for (ei = 0; ei < edges.length; ei++) {
        var ed = edges[ei];
        var nd = dist[ed.u] + ed.w;
        if (nd > dist[ed.v]) {
          dist[ed.v] = nd;
          pred[ed.v] = ed.u;
          predEdge[ed.v] = ei;
          updated = ed.v;
        }
      }
      lastUpdated = updated;
      if (updated === -1) {
        return { converged: true, dist: dist, pred: pred, predEdge: predEdge, pass: pass };
      }
    }
    // N 轮后仍在更新：提取一个正环
    var x = lastUpdated;
    for (var t = 0; t < N; t++) {
      if (pred[x] === -1) break;
      x = pred[x];
    }
    var cycleVertex = x;
    var cycleEdgeIds = [];
    var seen = {};
    var y = cycleVertex;
    var guard = 0;
    while (y !== -1 && guard++ <= N + 2) {
      var pe = predEdge[y];
      if (pe === -1) break;
      cycleEdgeIds.push(pe);
      y = pred[y];
      if (y === cycleVertex) break;
      if (seen[y]) { cycleVertex = y; break; }
      seen[y] = 1;
    }
    var cycleEdges = cycleEdgeIds.map(function (id) { return edges[id]; });
    var cycleWeight = cycleEdges.reduce(function (acc, ed) { return acc + ed.w; }, 0);
    return {
      converged: false, dist: dist, pred: pred, predEdge: predEdge,
      cycleEdges: cycleEdges, cycleWeight: cycleWeight
    };
  }

  function computeReports(data, r, gap) {
    var N = data.sectors.length, K = data.sectorsPerTurn;
    var inEdge = new Array(N), outEdge = new Array(N), clearance = new Array(N).fill(null);
    for (var i = 0; i < N; i++) {
      var s = data.sectors[i];
      inEdge[i] = r[i] + s.lo;
      outEdge[i] = r[i] + s.hi;
      if (i >= K) {
        var p = i - K;
        clearance[i] = (r[p] + data.sectors[p].lo) - (r[i] + s.hi);
      }
    }
    return { inEdge: inEdge, outEdge: outEdge, clearance: clearance };
  }

  /** 独立校验一个半径向量是否满足全部约束（供测试与诊断使用） */
  function verifySolution(data, r, options) {
    options = options || {};
    var gap = isInt(options.gap) ? options.gap : data.gap;
    var locks = options.locks || null;
    var errors = [];
    if (!Array.isArray(r) || r.length !== data.sectors.length) {
      return { ok: false, errors: ["半径数组长度与扇位数不一致。"] };
    }
    for (var i = 0; i < data.sectors.length; i++) {
      var s = data.sectors[i];
      if (!isInt(r[i])) { errors.push("r[" + i + "] 不是整数。"); continue; }
      if (r[i] + s.lo < data.inner) errors.push("扇位 " + i + " 内边 " + (r[i] + s.lo) + " 小于盘面内限 " + data.inner + "。");
      if (r[i] + s.hi > data.outer) errors.push("扇位 " + i + " 外边 " + (r[i] + s.hi) + " 大于盘面外限 " + data.outer + "。");
      var lock = s.lock;
      if (locks && i < locks.length && locks[i] !== undefined) lock = locks[i];
      if (lock !== null && lock !== undefined && r[i] !== lock) {
        errors.push("扇位 " + i + " 中心半径 " + r[i] + " 与锁定值 " + lock + " 不符。");
      }
    }
    for (var j = 0; j < data.sectors.length - 1; j++) {
      var d = r[j] - r[j + 1];
      if (d < 0) errors.push("扇位 " + j + "->" + (j + 1) + " 半径上升 " + (-d) + "，违反播放顺序不增。");
      if (d > data.sectors[j].inwardLimit) {
        errors.push("扇位 " + j + " 向内收 " + d + " 超过上限 " + data.sectors[j].inwardLimit + "。");
      }
    }
    var K = data.sectorsPerTurn;
    for (var k = 0; k + K < data.sectors.length; k++) {
      var c = (r[k] + data.sectors[k].lo) - (r[k + K] + data.sectors[k + K].hi);
      if (c < gap) {
        errors.push("同方位相邻圈 扇位 " + k + " 与 " + (k + K) + " 间隙 " + c + " 小于要求 " + gap + "。");
      }
    }
    return { ok: errors.length === 0, errors: errors };
  }

  /**
   * 求总中心半径最小的可行排法。
   * 返回：
   *   成功 {ok:true, r, gap, sum, min, max, inEdge, outEdge, clearance, ms}
   *   失败 {ok:false, reason:'invalid'|'lock-bounds'|'positive-cycle'|'upper-bound', ...}
   */
  function solvePlan(rawOrData, options) {
    var t0 = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    var checked = validateData(rawOrData);
    if (!checked.ok) return { ok: false, reason: "invalid", errors: checked.errors };
    var data = checked.data;
    var g = buildGraph(data, options);

    if (g.earlyConflicts.length) {
      return {
        ok: false, reason: "lock-bounds", gap: g.gap,
        conflicts: g.earlyConflicts,
        ms: elapsed(t0)
      };
    }

    var fast = spfa(g);
    var dist, cycleInfo = null;

    if (fast.cycleSuspect) {
      var bf = bellmanFord(g);
      if (bf.converged) {
        dist = bf.dist; // SPFA 误报或快速路径触发过早：以权威 BF 收敛结果为准
      } else {
        cycleInfo = { edges: bf.cycleEdges, weight: bf.cycleWeight };
        return {
          ok: false, reason: "positive-cycle", gap: g.gap,
          cycle: cycleInfo, dist: bf.dist,
          reports: computeReports(data, bf.dist, g.gap),
          ms: elapsed(t0)
        };
      }
    } else {
      dist = fast.dist;
      // 终检：完整扫描确认没有可继续放松的边
      var dirty = false;
      for (var e = 0; e < g.edges.length; e++) {
        var ed = g.edges[e];
        if (dist[ed.u] + ed.w > dist[ed.v]) { dirty = true; break; }
      }
      if (dirty) {
        var bf2 = bellmanFord(g);
        if (!bf2.converged) {
          return {
            ok: false, reason: "positive-cycle", gap: g.gap,
            cycle: { edges: bf2.cycleEdges, weight: bf2.cycleWeight }, dist: bf2.dist,
            reports: computeReports(data, bf2.dist, g.gap),
            ms: elapsed(t0)
          };
        }
        dist = bf2.dist;
      }
    }

    // 上界检查（盘面外边 + 锁定）
    var bad = [];
    for (var i = 0; i < g.N; i++) {
      if (dist[i] > g.U[i]) {
        bad.push({ i: i, r: dist[i], L: g.L[i], U: g.U[i], sector: data.sectors[i] });
      }
    }
    if (bad.length) {
      return {
        ok: false, reason: "upper-bound", gap: g.gap, bad: bad, dist: dist,
        reports: computeReports(data, dist, g.gap), ms: elapsed(t0)
      };
    }

    var r = dist.slice(); // 所有权重与初值均为整数，最长路距离必为整数
    var sum = 0, rmin = r[0], rmax = r[0];
    for (var q = 0; q < r.length; q++) {
      sum += r[q];
      if (r[q] < rmin) rmin = r[q];
      if (r[q] > rmax) rmax = r[q];
    }
    var reports = computeReports(data, r, g.gap);
    return {
      ok: true, r: r, gap: g.gap, sum: sum, min: rmin, max: rmax,
      inEdge: reports.inEdge, outEdge: reports.outEdge, clearance: reports.clearance,
      ms: elapsed(t0)
    };
  }

  function elapsed(t0) {
    var now = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    return Math.round((now - t0) * 100) / 100;
  }

  /** 生成环中一条边的可读描述（供无解诊断） */
  function describeEdge(ed, data) {
    if (ed.kind === "mono") {
      return "不增约束 r[" + ed.i + "] ≥ r[" + (ed.i + 1) + "]";
    }
    if (ed.kind === "limit") {
      return "收量上限 r[" + ed.i + "] − r[" + (ed.i + 1) + "] ≤ " + data.sectors[ed.i].inwardLimit;
    }
    return "同方位相邻圈间隙：扇位 " + ed.i + "（外圈）内边到扇位 " +
      (ed.i + ed.K) + "（内圈）外边 ≥ " + ed.need;
  }

  return {
    MAX_SECTORS: MAX_SECTORS,
    MIN_PER_TURN: MIN_PER_TURN,
    MAX_PER_TURN: MAX_PER_TURN,
    validateData: validateData,
    buildGraph: buildGraph,
    solvePlan: solvePlan,
    verifySolution: verifySolution,
    computeReports: computeReports,
    describeEdge: describeEdge
  };
});
