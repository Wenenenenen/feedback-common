/*
 * 技能退点求解器（不依赖任何现成流量/优化库）。
 *
 * 模型：每项技能二选一 —— 保留付 keep 费，退款付 refund 费，费用只按最终选择计一次。
 * 约束：保留一项必须连带保留其全部前置（requires）；互相依赖的技能（强连通分量）
 * 必须同留同退。即求依赖闭包意义下的最小费用闭包。
 *
 * 解法：Tarjan 缩强连通分量 -> 在凝聚 DAG 上把最小费用闭包化为最小 s-t 割，
 * 用自实现的 Dinic 求最大流/最小割 -> 在残余网络中：
 *   R = 源点可达集（所有最优割都包含它 -> 其中的项“必留”，也是保留项最少的最优解）
 *   T = 可达汇点的集（所有最优割都不含它 -> 其中的项“必退”）
 *   其余为“可选”。
 */
(function (global) {
  'use strict';

  var INF = Infinity;

  /* ---------- 图构建：id -> 下标，requires 去重、去自环 ---------- */
  function buildGraph(skills) {
    var n = skills.length;
    var idxOf = new Map();
    for (var i = 0; i < n; i++) idxOf.set(skills[i].id, i);
    var adj = new Array(n);
    for (i = 0; i < n; i++) {
      var req = skills[i].requires || [];
      var seen = new Set();
      var list = [];
      for (var k = 0; k < req.length; k++) {
        var j = idxOf.get(req[k]);
        if (j === undefined || j === i || seen.has(j)) continue;
        seen.add(j);
        list.push(j);
      }
      adj[i] = list;
    }
    return { n: n, adj: adj };
  }

  /* ---------- 迭代版 Tarjan 强连通分量（避免深递归爆栈） ---------- */
  function tarjan(n, adj) {
    var index = new Int32Array(n).fill(-1);
    var low = new Int32Array(n);
    var onStack = new Uint8Array(n);
    var comp = new Int32Array(n).fill(-1);
    var stack = [];
    var idx = 0, compCount = 0;
    var call = []; // [v, 子边指针]

    for (var s = 0; s < n; s++) {
      if (index[s] !== -1) continue;
      index[s] = low[s] = idx++;
      stack.push(s); onStack[s] = 1;
      call.push([s, 0]);
      while (call.length) {
        var top = call[call.length - 1];
        var v = top[0];
        if (top[1] < adj[v].length) {
          var w = adj[v][top[1]++];
          if (index[w] === -1) {
            index[w] = low[w] = idx++;
            stack.push(w); onStack[w] = 1;
            call.push([w, 0]);
          } else if (onStack[w] && index[w] < low[v]) {
            low[v] = index[w];
          }
        } else {
          call.pop();
          if (call.length) {
            var p = call[call.length - 1][0];
            if (low[v] < low[p]) low[p] = low[v];
          }
          if (low[v] === index[v]) {
            var x;
            do {
              x = stack.pop(); onStack[x] = 0; comp[x] = compCount;
            } while (x !== v);
            compCount++;
          }
        }
      }
    }
    return { comp: comp, compCount: compCount };
  }

  /* ---------- BFS 找依赖链：从 start 沿 requires 到第一个满足 isTarget 的项 ---------- */
  function bfsPath(adj, start, isTarget, restrictComp, comp) {
    var n = adj.length;
    var prev = new Int32Array(n).fill(-2);
    prev[start] = -1;
    var q = [start];
    for (var h = 0; h < q.length; h++) {
      var u = q[h];
      if (u !== start && isTarget(u)) {
        var path = [];
        for (var x = u; x !== -1; x = prev[x]) path.push(x);
        return path.reverse();
      }
      var lst = adj[u];
      for (var k = 0; k < lst.length; k++) {
        var v = lst[k];
        if (prev[v] !== -2) continue;
        if (restrictComp >= 0 && comp[v] !== restrictComp) continue;
        prev[v] = u;
        q.push(v);
      }
    }
    return null;
  }

  function conflictResult(chainIdx, skills, sameGroup) {
    var chain = chainIdx.map(function (i) { return skills[i].id; });
    return {
      ok: false,
      conflict: {
        keepId: chain[0],
        refundId: chain[chain.length - 1],
        chain: chain,
        sameGroup: sameGroup
      }
    };
  }

  /* ---------- Dinic 最大流（邻接表用扁平数组） ---------- */
  function maxflow(N, head, to, cap, next, S, T) {
    var level = new Int32Array(N);
    var ptr = new Int32Array(N);
    var q = new Int32Array(N);
    var pathEdge = new Int32Array(N);
    var flow = 0;

    for (;;) {
      level.fill(-1);
      var qh = 0, qt = 0;
      level[S] = 0; q[qt++] = S;
      while (qh < qt) {
        var u = q[qh++];
        for (var e = head[u]; e !== -1; e = next[e]) {
          if (cap[e] > 0 && level[to[e]] === -1) {
            level[to[e]] = level[u] + 1;
            q[qt++] = to[e];
          }
        }
      }
      if (level[T] === -1) break;

      ptr.set(head);
      var v = S;
      for (;;) {
        // advance：沿层次图找增广路
        while (v !== T) {
          var e2 = ptr[v];
          while (e2 !== -1 && !(cap[e2] > 0 && level[to[e2]] === level[v] + 1)) e2 = next[e2];
          ptr[v] = e2;
          if (e2 === -1) break;
          pathEdge[to[e2]] = e2;
          v = to[e2];
        }
        if (v === T) {
          // augment
          var b = INF, u2 = T;
          while (u2 !== S) {
            var pe = pathEdge[u2];
            if (cap[pe] < b) b = cap[pe];
            u2 = to[pe ^ 1];
          }
          if (b === INF) throw new Error('infinite-flow: 锁定约束冲突');
          u2 = T;
          while (u2 !== S) {
            var pe2 = pathEdge[u2];
            cap[pe2] -= b; cap[pe2 ^ 1] += b;
            u2 = to[pe2 ^ 1];
          }
          flow += b;
          v = S;
        } else {
          // retreat
          if (v === S) break;
          level[v] = -1;
          v = to[pathEdge[v] ^ 1];
        }
      }
    }
    return flow;
  }

  /* ---------- 仅做分组分析（导入时用，快速） ---------- */
  function analyze(skills) {
    var g = buildGraph(skills);
    var t = tarjan(g.n, g.adj);
    return buildGroups(t.comp, t.compCount, g.n);
  }

  function buildGroups(comp, C, n) {
    var compSize = new Int32Array(C);
    for (var i = 0; i < n; i++) compSize[comp[i]]++;
    var compGroup = new Int32Array(C).fill(-1);
    var groups = [];
    for (var c = 0; c < C; c++) {
      if (compSize[c] > 1) {
        compGroup[c] = groups.length;
        groups.push({ id: groups.length + 1, size: compSize[c] });
      }
    }
    var groupOf = new Int32Array(n);
    for (i = 0; i < n; i++) groupOf[i] = compGroup[comp[i]];
    return { groupOf: groupOf, groups: groups };
  }

  /* ---------- 主求解 ---------- */
  function solve(skills) {
    var g = buildGraph(skills);
    var n = g.n, adj = g.adj;
    if (n === 0) {
      return {
        ok: true, totalCost: 0, keptCost: 0, refundCost: 0,
        keptCount: 0, refundedCount: 0,
        marks: [], kept: [], groupOf: [], groups: []
      };
    }

    var t = tarjan(n, adj);
    var comp = t.comp, C = t.compCount;

    var compKeep = new Float64Array(C);
    var compRefund = new Float64Array(C);
    var compLock = new Uint8Array(C); // 0 自由 1 锁留 2 锁退 3 冲突
    var keepItem = new Int32Array(C).fill(-1);
    var refundItem = new Int32Array(C).fill(-1);
    var i, c, k;
    for (i = 0; i < n; i++) {
      c = comp[i];
      compKeep[c] += skills[i].keep;
      compRefund[c] += skills[i].refund;
      if (skills[i].lock === 'keep') {
        compLock[c] |= 1;
        if (keepItem[c] < 0) keepItem[c] = i;
      } else if (skills[i].lock === 'refund') {
        compLock[c] |= 2;
        if (refundItem[c] < 0) refundItem[c] = i;
      }
    }

    // 1) 同一互相依赖组内既有锁留又有锁退
    for (c = 0; c < C; c++) {
      if (compLock[c] === 3) {
        var ri = refundItem[c];
        var chainIn = bfsPath(adj, keepItem[c], function (v) { return v === ri; }, c, comp);
        return conflictResult(chainIn, skills, true);
      }
    }

    // 2) 凝聚 DAG（去重边）
    var edgeSet = new Set();
    var dagAdj = new Array(C), dagRev = new Array(C);
    for (c = 0; c < C; c++) { dagAdj[c] = []; dagRev[c] = []; }
    for (i = 0; i < n; i++) {
      var ci = comp[i];
      var lst = adj[i];
      for (k = 0; k < lst.length; k++) {
        var cj = comp[lst[k]];
        if (ci === cj) continue;
        var key = ci * C + cj;
        if (edgeSet.has(key)) continue;
        edgeSet.add(key);
        dagAdj[ci].push(cj);
        dagRev[cj].push(ci);
      }
    }

    // 3) 锁退组件的所有祖先 = 保留闭包内含锁退项的组件；与锁留组件相交即冲突
    var bad = new Uint8Array(C);
    var st = [];
    for (c = 0; c < C; c++) if (compLock[c] === 2) { bad[c] = 1; st.push(c); }
    while (st.length) {
      var u = st.pop();
      var preds = dagRev[u];
      for (k = 0; k < preds.length; k++) {
        var p = preds[k];
        if (!bad[p]) { bad[p] = 1; st.push(p); }
      }
    }
    for (c = 0; c < C; c++) {
      if (compLock[c] === 1 && bad[c]) {
        var chainOut = bfsPath(adj, keepItem[c], function (v) {
          return skills[v].lock === 'refund';
        }, -1, comp);
        return conflictResult(chainOut, skills, false);
      }
    }

    // 4) 建流网络：源侧 = 保留。d = keep - refund；
    //    d>0: c->T(d)；d<0: S->c(-d)；依赖边 c->c'(INF)；
    //    锁留 S->c(INF)；锁退 c->T(INF)。
    var S = C, T = C + 1, N = C + 2;
    var head = new Int32Array(N).fill(-1);
    var to = [], cap = [], next = [];
    function addEdge(a2, b2, w) {
      to.push(b2); cap.push(w); next.push(head[a2]); head[a2] = to.length - 1;
      to.push(a2); cap.push(0); next.push(head[b2]); head[b2] = to.length - 1;
    }
    var d = new Float64Array(C);
    for (c = 0; c < C; c++) {
      d[c] = compKeep[c] - compRefund[c];
      if (d[c] > 0) addEdge(c, T, d[c]);
      else if (d[c] < 0) addEdge(S, c, -d[c]);
      if (compLock[c] === 1) addEdge(S, c, INF);
      else if (compLock[c] === 2) addEdge(c, T, INF);
    }
    edgeSet.forEach(function (key) {
      var a2 = Math.floor(key / C), b2 = key % C;
      addEdge(a2, b2, INF);
    });

    maxflow(N, head, to, cap, next, S, T);

    // 5) 残余网络分类（残余图含反向边：反向边残余量 = 已通过的流量）
    var M = to.length;
    var radj = new Array(N); // radj[u] = 所有指向 u 的边号（任意奇偶）
    for (i = 0; i < N; i++) radj[i] = [];
    for (var e = 0; e < M; e++) radj[to[e]].push(e);
    var inR = new Uint8Array(N);
    var queue = [S]; inR[S] = 1;
    for (var h = 0; h < queue.length; h++) {
      var uu = queue[h];
      for (var e2 = head[uu]; e2 !== -1; e2 = next[e2]) {
        if (cap[e2] > 0 && !inR[to[e2]]) { inR[to[e2]] = 1; queue.push(to[e2]); }
      }
    }
    var canT = new Uint8Array(N);
    queue = [T]; canT[T] = 1;
    for (h = 0; h < queue.length; h++) {
      uu = queue[h];
      var es = radj[uu];
      for (k = 0; k < es.length; k++) {
        var ee = es[k];
        var vv = to[ee ^ 1];
        if (cap[ee] > 0 && !canT[vv]) { canT[vv] = 1; queue.push(vv); }
      }
    }

    // 6) 汇总到每一项
    var groupsInfo = buildGroups(comp, C, n);
    var marks = new Array(n);   // 0 必留 1 必退 2 可选
    var kept = new Array(n);    // 预览（保留项最少的最优解）中是否保留
    var keptCost = 0, refundCost = 0, keptCount = 0;
    for (i = 0; i < n; i++) {
      c = comp[i];
      var keepC = !!inR[c];
      marks[i] = keepC ? 0 : (canT[c] ? 1 : 2);
      kept[i] = keepC ? 1 : 0;
      if (keepC) { keptCost += skills[i].keep; keptCount++; }
      else refundCost += skills[i].refund;
    }

    return {
      ok: true,
      totalCost: keptCost + refundCost,
      keptCost: keptCost,
      refundCost: refundCost,
      keptCount: keptCount,
      refundedCount: n - keptCount,
      marks: marks,
      kept: kept,
      groupOf: Array.from(groupsInfo.groupOf),
      groups: groupsInfo.groups
    };
  }

  var api = { solve: solve, analyze: analyze };
  global.TalentSolver = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  // Web Worker 模式
  if (typeof window === 'undefined' && typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    self.onmessage = function (ev) {
      try {
        self.postMessage({ success: true, data: api.solve(ev.data.skills) });
      } catch (err) {
        self.postMessage({ success: false, error: String((err && err.stack) || err) });
      }
    };
  }
})(typeof self !== 'undefined' ? self : this);
