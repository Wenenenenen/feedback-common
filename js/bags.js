/* 分袋树合法性校验与建树。
 * 规则：
 *  1) tree_edges 在全部袋上构成一棵树（连通、n-1 条、无重复无向边）
 *  2) 覆盖所有非零标签（每个标签至少出现在一个袋中）
 *  3) 覆盖所有邻接边（每条邻接边的两个端点同时出现在某个袋中）
 *  4) 同标签所在袋在树上连通（running intersection / 连通子树）
 */
(function (G) {
  'use strict';
  var RPG = G.RPG || (G.RPG = {});

  function validateBags(model) {
    var errors = [];
    var bags = model.bags, nBags = bags.length;
    var adj = bags.map(function () { return []; });
    var seenEdge = new Set();

    model.treeEdges.forEach(function (e) {
      var key = e[0] < e[1] ? e[0] + '-' + e[1] : e[1] + '-' + e[0];
      if (seenEdge.has(key)) { errors.push('tree_edges 中边 [' + e[0] + ',' + e[1] + '] 重复'); return; }
      seenEdge.add(key);
      adj[e[0]].push(e[1]);
      adj[e[1]].push(e[0]);
    });
    if (errors.length) return { valid: false, errors: errors };

    if (model.treeEdges.length !== nBags - 1) {
      errors.push('tree_edges 共 ' + model.treeEdges.length + ' 条，' + nBags + ' 个袋的树应有 ' + (nBags - 1) + ' 条');
    }
    // 连通性 BFS
    var visited = new Array(nBags).fill(false);
    var queue = [0]; visited[0] = true;
    while (queue.length) {
      var u = queue.pop();
      adj[u].forEach(function (v) { if (!visited[v]) { visited[v] = true; queue.push(v); } });
    }
    if (visited.some(function (x) { return !x; })) {
      var orphans = visited.map(function (x, i) { return x ? -1 : i; }).filter(function (i) { return i >= 0; });
      errors.push('分袋树不连通，袋 ' + orphans.join(', ') + ' 不可达');
    }
    if (errors.length) return { valid: false, errors: errors };

    // 标签覆盖
    var labelBags = new Map();
    model.labels.forEach(function (id) { labelBags.set(id, []); });
    bags.forEach(function (bag, bi) {
      bag.forEach(function (id) { labelBags.get(id).push(bi); });
    });
    model.labels.forEach(function (id) {
      if (labelBags.get(id).length === 0) errors.push('标签 ' + id + ' 未出现在任何袋中');
    });

    // 邻接边覆盖：两端点需同袋
    model.edgeList.forEach(function (e) {
      var covered = bags.some(function (bag) { return bag.indexOf(e.a) >= 0 && bag.indexOf(e.b) >= 0; });
      if (!covered) errors.push('邻接边 (' + e.a + ',' + e.b + ') 的两个端点未同时出现在任一袋中');
    });

    // 同标签袋集连通：树中 S 连通 <=> 两端都在 S 中的树边数 == |S|-1
    var inSet = new Array(nBags);
    labelBags.forEach(function (bagList, id) {
      if (bagList.length <= 1) return;
      inSet.fill(false);
      bagList.forEach(function (bi) { inSet[bi] = true; });
      var internal = 0;
      model.treeEdges.forEach(function (e) {
        if (inSet[e[0]] && inSet[e[1]]) internal++;
      });
      if (internal !== bagList.length - 1) {
        errors.push('标签 ' + id + ' 所在的袋 ' + bagList.join(', ') + ' 在分袋树上不连通');
      }
    });

    if (errors.length) return { valid: false, errors: errors };
    return { valid: true, errors: [], tree: rootTree(adj) };
  }

  // 以 0 号袋为根，返回 parent/children/后序（孩子必先于父亲）
  function rootTree(adj) {
    var n = adj.length;
    var parent = new Int32Array(n).fill(-1);
    var depth = new Int32Array(n);
    var postorder = [];
    parent[0] = -2;
    (function dfs(u) {
      adj[u].forEach(function (v) {
        if (parent[v] === -1) { parent[v] = u; depth[v] = depth[u] + 1; dfs(v); }
      });
      postorder.push(u);
    })(0);
    var children = adj.map(function (nb, u) {
      return nb.filter(function (v) { return parent[v] === u; });
    });
    return { adj: adj, parent: parent, depth: depth, children: children, postorder: postorder, root: 0 };
  }

  RPG.bags = { validateBags: validateBags, rootTree: rootTree };
})(typeof window !== 'undefined' ? window : globalThis);
