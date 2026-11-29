/* 精确配色求解器（树分解动态规划）。
 *
 * 分袋树即图的树分解：袋内枚举颜色（每袋 <=7 标签、<=6 色，单袋状态 <= 6^7），
 * 子树通过"分隔子=子袋∩父袋"的消息合并。代价上界 < 2^53，全程 f64 整数精确。
 *
 * 同分时取"按标签编号顺序的颜色号序列"字典序最小：每条消息保留取得最优值的
 * 回溯状态（backpointer），比较两个状态即沿 backpointer 递归比较两棵子树，
 * 比较结果按节点记忆化。
 */
(function (G) {
  'use strict';
  var RPG = G.RPG || (G.RPG = {});

  function solve(model, tree, overrides, opts) {
    opts = opts || {};
    var timeLimit = opts.timeLimit != null ? opts.timeLimit : 12000;
    var locks = (overrides && overrides.locks) || model.locks;
    var edgeMin = (overrides && overrides.edgeMin) || model.edgeMin;

    var K = model.palette.length;
    var bags = model.bags;
    var nBags = bags.length;
    var postorder = tree.postorder, children = tree.children;
    var t0 = Date.now();
    var stateCounter = 0;
    var checkEvery = 200000;
    var untilCheck = checkEvery;

    function tick(n) {
      stateCounter += n;
      untilCheck -= n;
      if (untilCheck <= 0) {
        untilCheck = checkEvery;
        if (Date.now() - t0 > timeLimit) return true;
      }
      return false;
    }

    // 距离平方表（颜色对）
    var dtable = new Float64Array(K * K);
    for (var a = 0; a < K; a++) for (var b = 0; b < K; b++) {
      dtable[a * K + b] = RPG.util.dist2(model.palette[a], model.palette[b]);
    }

    // 标签 -> 颜色单位代价行
    var costRowOf = new Map();
    model.labels.forEach(function (id, li) { costRowOf.set(id, model.labelCost[li]); });

    // 邻接边按 a,b 查阈值
    function threshold(x, y) {
      var lo = Math.min(x, y), hi = Math.max(x, y);
      var v = edgeMin.get(lo + ',' + hi);
      return v == null ? 0 : v;
    }

    // 邻接边 -> 归属节点（同时含两端点的、编号最小的袋）。
    // 每条边只能在一个节点检查，否则会在多个袋重复施加同一约束（结果仍正确但冗余且易误判）
    var edgeHome = new Map();
    model.edgeList.forEach(function (e) {
      for (var u0 = 0; u0 < nBags; u0++) {
        var b0 = bags[u0];
        if (b0.indexOf(e.a) >= 0 && b0.indexOf(e.b) >= 0) { edgeHome.set(e.a + ',' + e.b, u0); return; }
      }
    });

    // ---- 节点静态数据 ----
    var nodes = bags.map(function (bag, u) {
      var p = tree.parent[u];
      var parentBagSet = p >= 0 ? new Set(bags[p]) : new Set();
      var domain = bag.map(function (id) {
        var lock = locks.get(id);
        if (lock != null) return [lock];
        var d = new Array(K);
        for (var k = 0; k < K; k++) d[k] = k;
        return d;
      });
      var widths = domain.map(function (d) { return d.length; });
      var nStates = widths.reduce(function (acc, w) { return acc * w; }, 1);

      // 局部代价：标签仅在其"最高袋"（父袋不含该标签的节点）计一次，避免分隔子上重复
      var localCost = bag.map(function (id, i) {
        var row = costRowOf.get(id);
        if (parentBagSet.has(id)) return new Float64Array(widths[i]); // 代价留给更高的袋
        return Float64Array.from(domain[i], function (c) { return row[c]; });
      });

      // 局部邻接边：仅处理归属本节点的边（每条边全局检查一次）
      var localEdges = [];
      var posInBag = new Map();
      bag.forEach(function (id, i) { posInBag.set(id, i); });
      model.edgeList.forEach(function (e) {
        if (edgeHome.get(e.a + ',' + e.b) !== u) return;
        var pa = posInBag.get(e.a), pb = posInBag.get(e.b);
        localEdges.push({ i: pa, j: pb, minDist: threshold(e.a, e.b) });
      });

      // 边相容性位掩码：allowedMask[edgeIdx][domIdx_i] -> 位置 j 允许的域序号位掩码
      // 规则仅为"距离平方 >= 阈值"；阈值为 0 时同色（距离 0）合法
      var allowedMask = localEdges.map(function (ed) {
        var mask = new Uint16Array(widths[ed.i]); // K<=6，16 位足够
        for (var ci = 0; ci < widths[ed.i]; ci++) {
          var m = 0;
          var colI = domain[ed.i][ci];
          for (var cj = 0; cj < widths[ed.j]; cj++) {
            if (dtable[colI * K + domain[ed.j][cj]] >= ed.minDist) m |= (1 << cj);
          }
          mask[ci] = m;
        }
        return mask;
      });
      return {
        id: u, bag: bag, domain: domain, widths: widths, nStates: nStates,
        localCost: localCost, localEdges: localEdges, allowedMask: allowedMask,
        children: children[u],
        sepPosChild: null, sepPosParent: null, sepWidths: null, sepRadix: null,
        nSepStates: 0,
        dp: null, msg: null, msgBp: null,
        subtreeLabels: null, ownedLabels: null, childDispatch: null
      };
    });

    // ---- 父子分隔子 ----
    tree.parent.forEach(function (p, u) {
      if (p < 0) return;
      var child = nodes[u], par = nodes[p];
      var parPos = new Map();
      par.bag.forEach(function (id, i) { parPos.set(id, i); });
      var posChild = [], posParent = [];
      child.bag.forEach(function (id, i) {
        if (parPos.has(id)) { posChild.push(i); posParent.push(parPos.get(id)); }
      });
      child.sepPosChild = posChild;
      child.sepPosParent = posParent;
      child.sepWidths = posChild.map(function (i) { return child.widths[i]; });
      child.sepRadix = new Array(posChild.length + 1);
      child.sepRadix[posChild.length] = 1;
      for (var i = posChild.length - 1; i >= 0; i--) {
        child.sepRadix[i] = child.sepRadix[i + 1] * child.sepWidths[i];
      }
      child.nSepStates = child.sepRadix[0];
      // 父状态 -> 分隔子序号：父袋位置 pp 上的域序号，乘该分隔变量在分隔子打包序号中的位权
      child.parentProjMult = posParent.map(function (pp, s) {
        return { parentPos: pp, weight: child.sepRadix[s + 1] };
      });
      // 子状态 -> 分隔子序号：子袋位置 cp 上的域序号，同样按分隔子位权打包
      child.childProjMult = posChild.map(function (cp, s) {
        return { childPos: cp, weight: child.sepRadix[s + 1] };
      });
    });

    // ---- 子树标签集合与各节点"拥有"的标签（拥有=在子树但不在父袋），均按后序计算 ----
    postorder.forEach(function (u) {
      var nd = nodes[u];
      var set = new Set(nd.bag);
      nd.children.forEach(function (c) { nodes[c].subtreeLabels.forEach(function (id) { set.add(id); }); });
      nd.subtreeLabels = Array.from(set).sort(function (x, y) { return x - y; });
      var p = tree.parent[u];
      var parentBag = p >= 0 ? new Set(nodes[p].bag) : new Set();
      nd.ownedLabels = nd.subtreeLabels.filter(function (id) { return !parentBag.has(id); });
      nd.childDispatch = new Map();
      nd.children.forEach(function (c, ci) {
        nodes[c].ownedLabels.forEach(function (id) { nd.childDispatch.set(id, ci); });
      });
      nd.posOfLabel = new Map();
      nd.bag.forEach(function (id, i) { nd.posOfLabel.set(id, i); });
    });

    // ---- 递归比较器（按标签编号字典序），结果按节点记忆化 ----
    function makeComparator() {
      var memo = nodes.map(function () { return new Map(); });
      function cmp(u, s1, s2) {
        if (s1 === s2) return 0;
        var key = s1 < s2 ? s1 * 4294967296 + s2 : s2 * 4294967296 + s1;
        var mm = memo[u];
        var cached = mm.get(key);
        if (cached !== undefined) return s1 < s2 ? cached : -cached;
        var r = compare(u, s1, s2);
        mm.set(key, r);
        return r;
      }
      function colorAt(nd, state, pos) {
        // 打包序号 -> 某位置的域内序号
        var radix = 1;
        for (var q = pos + 1; q < nd.widths.length; q++) radix *= nd.widths[q];
        var di = Math.floor(state / radix) % nd.widths[pos];
        return nd.domain[pos][di];
      }
      function compare(u, s1, s2) {
        var nd = nodes[u];
        var owned = nd.ownedLabels;
        // 归并各子节点的 owned 列表本身即整体有序（subtreeLabels 有序，过滤父袋后仍有序）
        var childStates1 = nd.children.map(function (c) { return nodes[c].msgBp[project(nd, s1, c)]; });
        var childStates2 = nd.children.map(function (c) { return nodes[c].msgBp[project(nd, s2, c)]; });
        for (var li = 0; li < owned.length; li++) {
          var id = owned[li];
          var localPos = nd.posOfLabel.has(id) ? nd.posOfLabel.get(id) : -1;
          if (localPos >= 0) {
            var c1 = colorAt(nd, s1, localPos), c2 = colorAt(nd, s2, localPos);
            if (c1 !== c2) return c1 < c2 ? -1 : 1;
          } else {
            var ci = nd.childDispatch.get(id);
            var cs1 = childStates1[ci], cs2 = childStates2[ci];
            if (cs1 === cs2) continue; // 该子树整棵一致，跳过其全部标签
            var r = cmp(nd.children[ci], cs1, cs2);
            if (r !== 0) return r;
          }
        }
        return 0;
      }
      // 父状态 -> 子节点 c 的分隔子打包序号
      function project(nd, parentState, c) {
        var child = nodes[c];
        var idx = 0;
        var mults = child.parentProjMult;
        // 先解出父状态各位置域序号（调用处已频繁，直接除模）
        for (var s = 0; s < mults.length; s++) {
          var pp = mults[s].parentPos;
          var radix = 1;
          for (var q = pp + 1; q < nd.widths.length; q++) radix *= nd.widths[q];
          var di = Math.floor(parentState / radix) % nd.widths[pp];
          idx += di * mults[s].weight;
        }
        return idx;
      }
      return { cmp: cmp, project: project };
    }
    var cmpKit = makeComparator();

    function locallyValid(nd, digits) {
      var eds = nd.localEdges;
      for (var e = 0; e < eds.length; e++) {
        var ed = eds[e];
        var mask = nd.allowedMask[e][digits[ed.i]];
        if (((mask >> digits[ed.j]) & 1) === 0) return false;
      }
      return true;
    }

    // ---- 后序 DP ----
    for (var po = 0; po < postorder.length; po++) {
      var u = postorder[po];
      var nd = nodes[u];
      var k0 = nd.bag.length;
      var dp = new Float64Array(nd.nStates);
      dp.fill(Infinity);

      var digits = new Uint8Array(k0);
      var cost = 0;
      for (var i = 0; i < k0; i++) cost += nd.localCost[i][0];

      for (var state = 0; state < nd.nStates; state++) {
        var valid = locallyValid(nd, digits);
        if (valid) {
          var total = cost;
          var feasible = true;
          for (var ci2 = 0; ci2 < nd.children.length; ci2++) {
            var child = nodes[nd.children[ci2]];
            var sepIdx = 0;
            for (var sp = 0; sp < child.parentProjMult.length; sp++) {
              var m = child.parentProjMult[sp];
              sepIdx += digits[m.parentPos] * m.weight;
            }
            var mc = child.msg[sepIdx];
            if (mc === Infinity) { feasible = false; break; }
            total += mc;
          }
          if (feasible) dp[state] = total;
        }

        if (tick(1)) return Promise.resolve({ status: 'error', reason: 'timeout' });

        // 里程表进位，并增量维护 cost
        var pivot = k0 - 1;
        while (pivot >= 0 && digits[pivot] + 1 >= nd.widths[pivot]) pivot--;
        if (pivot >= 0) {
          for (var q = pivot + 1; q < k0; q++) {
            cost -= nd.localCost[q][digits[q]];
            digits[q] = 0;
            cost += nd.localCost[q][0];
          }
          cost -= nd.localCost[pivot][digits[pivot]];
          digits[pivot]++;
          cost += nd.localCost[pivot][digits[pivot]];
        }
      }

      nd.dp = dp;

      // ---- 构造给父节点的消息（分隔子上的最优值 + 回溯状态）----
      var p = tree.parent[u];
      if (p >= 0) {
        var msg = new Float64Array(nd.nSepStates);
        msg.fill(Infinity);
        var msgBp = new Uint32Array(nd.nSepStates);
        var mults = nd.childProjMult;
        for (var st = 0; st < nd.nStates; st++) {
          var v = dp[st];
          if (v === Infinity) continue;
          var si = 0;
          // 子状态投影：按子袋自身位置除模取域序号
          for (var s2 = 0; s2 < mults.length; s2++) {
            var cp2 = mults[s2].childPos;
            var radix2 = 1;
            for (var q2 = cp2 + 1; q2 < nd.widths.length; q2++) radix2 *= nd.widths[q2];
            var di2 = Math.floor(st / radix2) % nd.widths[cp2];
            si += di2 * mults[s2].weight;
          }
          var cur = msg[si];
          if (v < cur || (v === cur && cmpKit.cmp(u, st, msgBp[si]) < 0)) {
            msg[si] = v; msgBp[si] = st;
          }
        }
        nd.msg = msg; nd.msgBp = msgBp;
        nd.dp = null; // 父节点只需消息；比较器与重建走 msgBp
      }
    }

    // ---- 根：选最优（同分字典序最小）----
    var root = nodes[tree.root];
    var best = -1;
    for (var rs = 0; rs < root.nStates; rs++) {
      if (root.dp[rs] === Infinity) continue;
      if (best === -1 || root.dp[rs] < root.dp[best] ||
          (root.dp[rs] === root.dp[best] && cmpKit.cmp(root.id, rs, best) < 0)) {
        best = rs;
      }
    }
    if (best === -1) return Promise.resolve({ status: 'error', reason: 'unsat' });

    // ---- 回溯重建完整赋值 ----
    var assignment = new Map();
    function digitsOf(nd, state) {
      var out = new Uint8Array(nd.bag.length);
      var x = state;
      for (var i = nd.bag.length - 1; i >= 0; i--) {
        out[i] = x % nd.widths[i];
        x = Math.floor(x / nd.widths[i]);
      }
      return out;
    }
    (function reconstruct(u, state) {
      var nd2 = nodes[u];
      var dg = digitsOf(nd2, state);
      for (var i = 0; i < nd2.bag.length; i++) {
        if (!assignment.has(nd2.bag[i])) assignment.set(nd2.bag[i], nd2.domain[i][dg[i]]);
      }
      nd2.children.forEach(function (c) {
        var sepIdx2 = 0;
        var child2 = nodes[c];
        for (var sp2 = 0; sp2 < child2.parentProjMult.length; sp2++) {
          var mm = child2.parentProjMult[sp2];
          sepIdx2 += dg[mm.parentPos] * mm.weight;
        }
        reconstruct(c, child2.msgBp[sepIdx2]);
      });
    })(tree.root, best);

    // 可行性自检：所有标签都拿到颜色
    var missing = model.labels.filter(function (id) { return !assignment.has(id); });
    if (missing.length) return Promise.resolve({ status: 'error', reason: 'unsat', detail: '标签 ' + missing.join(',') + ' 无可行颜色' });

    var totalCost = root.dp[best];
    return Promise.resolve({
      status: 'ok',
      assignment: assignment,
      cost: totalCost,
      statesScanned: stateCounter,
      elapsedMs: Date.now() - t0
    });
  }

  RPG.solver = { solve: solve };
})(typeof window !== 'undefined' ? window : globalThis);
