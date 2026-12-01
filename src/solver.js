/*
 * sprite-depth-partitioner 求解核心（无外部依赖，浏览器 / Node 通用 UMD）
 *
 * 模型：
 *  - 每张精灵按所选拆法的局部整数横坐标切成连续半开竖片 [x0, x1)
 *  - 同一精灵的竖片像素互不相交，因此同精灵片之间不存在约束边
 *  - 对画布每个像素，收集所有覆盖该像素的不透明片，按 (depth, 精灵编号)
 *    升序排列（depth 越小越近；同深度编号小的在前），所有两两配对都生成
 *    “后排片先画 -> 前排片后画”的有向边，边记录一个见证像素
 *  - 可选拆法组合构成 DAG 才有解；Kahn 拓扑取 (精灵编号, 片序) 最小的就绪片
 */
(function (global) {
  'use strict';

  var MAX_SPRITES = 14;
  var MAX_W = 320;
  var MAX_H = 240;
  var MAX_SCHEMES = 4;
  var NODE_BASE = 64; // 节点编号 u*64+v 编码边键，节点总数 <= 14*4=56

  function fail(msg) { throw new Error(msg); }
  function isInt(v) { return Number.isInteger(v); }

  /* ---------------- 输入校验与归一化 ---------------- */

  function loadScene(raw) {
    if (!raw || typeof raw !== 'object') fail('数据必须是 JSON 对象');
    var width = raw.width, height = raw.height;
    if (!isInt(width) || width < 1 || width > MAX_W)
      fail('画布 width 必须是 1..' + MAX_W + ' 的整数');
    if (!isInt(height) || height < 1 || height > MAX_H)
      fail('画布 height 必须是 1..' + MAX_H + ' 的整数');
    if (!Array.isArray(raw.sprites) || raw.sprites.length < 1)
      fail('sprites 至少包含 1 张精灵');
    if (raw.sprites.length > MAX_SPRITES)
      fail('精灵最多 ' + MAX_SPRITES + ' 张');

    var sprites = raw.sprites.map(function (s, idx) {
      if (!s || typeof s !== 'object') fail('精灵 #' + idx + ' 不是对象');
      if (!isInt(s.id)) fail('精灵 #' + idx + ' 缺少整数 id');
      ['x', 'y', 'width', 'height'].forEach(function (k) {
        if (!isInt(s[k])) fail('精灵 ' + s.id + ' 的 ' + k + ' 必须是整数');
      });
      if (s.width < 1 || s.height < 1) fail('精灵 ' + s.id + ' 宽高必须为正');
      if (s.x < 0 || s.y < 0 || s.x + s.width > width || s.y + s.height > height)
        fail('精灵 ' + s.id + ' 超出画布范围');
      if (!Array.isArray(s.depth) || s.depth.length !== s.width * s.height)
        fail('精灵 ' + s.id + ' 的 depth 长度必须等于 width*height');
      var depth = new Uint32Array(s.width * s.height);
      for (var p = 0; p < depth.length; p++) {
        var d = s.depth[p];
        if (!isInt(d) || d < 0) fail('精灵 ' + s.id + ' 的 depth 必须是非负整数');
        depth[p] = d;
      }
      var color = Array.isArray(s.color) && s.color.length === 3 ? s.color : [200, 200, 200];
      color = color.map(function (c) {
        if (!isInt(c) || c < 0 || c > 255) fail('精灵 ' + s.id + ' 的 color 分量需在 0..255');
        return c;
      });

      if (!Array.isArray(s.cuts) || s.cuts.length < 1 || s.cuts.length > MAX_SCHEMES)
        fail('精灵 ' + s.id + ' 需要 1..' + MAX_SCHEMES + ' 套拆法');
      var cuts = s.cuts.map(function (arr, k) {
        if (!Array.isArray(arr)) fail('精灵 ' + s.id + ' 的拆法 ' + k + ' 必须是数组');
        if (k === 0 && arr.length !== 0) fail('精灵 ' + s.id + ' 的 0 号拆法必须为空（不切）');
        var prev = 0;
        for (var q = 0; q < arr.length; q++) {
          var c = arr[q];
          if (!isInt(c) || c <= prev || c >= s.width)
            fail('精灵 ' + s.id + ' 拆法 ' + k + ' 的切点必须是严格递增、落在 1..width-1 的整数');
          prev = c;
        }
        return arr.slice();
      });

      // 每个拆法预计算 localX -> 片序 的查找表
      var luts = cuts.map(function (arr) { return buildSliceLut(arr, s.width); });

      return {
        id: s.id,
        name: typeof s.name === 'string' && s.name ? s.name : ('精灵' + s.id),
        x: s.x, y: s.y, width: s.width, height: s.height,
        color: color, depth: depth, cuts: cuts, luts: luts
      };
    });

    var ids = {};
    sprites.forEach(function (s) {
      if (ids[s.id]) fail('精灵 id 重复: ' + s.id);
      ids[s.id] = true;
    });
    // 编号即精灵 id，内部按 id 升序排列，rank 用于所有“编号小在前”的比较
    sprites.sort(function (a, b) { return a.id - b.id; });

    return { width: width, height: height, sprites: sprites };
  }

  function buildSliceLut(cuts, width) {
    var lut = new Uint8Array(width);
    var s = 0;
    for (var x = 0; x < width; x++) {
      // 切点 c 是片边界 [.., c) 与 [c, ..)：x >= c 时进入下一片
      while (s < cuts.length && cuts[s] <= x) s++;
      lut[x] = s;
    }
    return lut;
  }

  // 拆法 k 的半开竖片区间（局部坐标），最后一片右界为 width
  function schemeSlices(sprite, k) {
    var cuts = sprite.cuts[k], out = [], prev = 0;
    for (var i = 0; i < cuts.length; i++) { out.push([prev, cuts[i]]); prev = cuts[i]; }
    out.push([prev, sprite.width]);
    return out;
  }

  /* ---------------- 成对约束（带缓存） ---------------- */

  // 计算精灵 i(拆法 ki) 与 j(拆法 kj) 之间的全部像素约束
  // 边方向：back(后排) -> front(前排)，front 按 (depth, rank) 取小
  function pairEdges(scene, i, ki, j, kj) {
    var a = scene.sprites[i], b = scene.sprites[j];
    var x0 = Math.max(a.x, b.x), x1 = Math.min(a.x + a.width, b.x + b.width);
    var y0 = Math.max(a.y, b.y), y1 = Math.min(a.y + a.height, b.y + b.height);
    var out = [];
    if (x0 >= x1 || y0 >= y1) return out;
    var lutA = a.luts[ki], lutB = b.luts[kj];
    for (var y = y0; y < y1; y++) {
      var ra = (y - a.y) * a.width, rb = (y - b.y) * b.width;
      for (var x = x0; x < x1; x++) {
        var da = a.depth[ra + (x - a.x)];
        var db = b.depth[rb + (x - b.x)];
        if (da === 0 || db === 0) continue; // 深度 0 = 透明，不参与
        var sa = lutA[x - a.x], sb = lutB[x - b.x];
        var aFront = (da < db) || (da === db && i < j);
        if (aFront) {
          // a 在前：后(b)先画 -> 前(a)后画
          out.push({ bk: j, bs: sb, fr: i, fs: sa, x: x, y: y });
        } else {
          // b 在前：后(a)先画 -> 前(b)后画
          out.push({ bk: i, bs: sa, fr: j, fs: sb, x: x, y: y });
        }
      }
    }
    return out;
  }

  /* ---------------- 图工具 ---------------- */

  function edgeKey(u, v) { return u * NODE_BASE + v; }

  // 在 adj 的前 nodeCount 个节点中找环，返回环节点序列（首尾不重复），无环返回 null
  function findCycle(adj, nodeCount) {
    var color = new Uint8Array(nodeCount); // 0 未访问 1 在栈上 2 完成
    var parent = new Int16Array(nodeCount).fill(-1);
    var cycle = null;
    function dfs(u) {
      color[u] = 1;
      var vs = adj[u];
      for (var it = 0; it < vs.length; it++) {
        var v = vs[it];
        if (v >= nodeCount) continue;
        if (color[v] === 0) {
          parent[v] = u;
          if (dfs(v)) return true;
        } else if (color[v] === 1) {
          // 边 u->v 且 v 在当前递归栈上：回边构成环 v -> ... -> u -> v
          var path = [v];
          var x = u;
          while (x !== v) { path.push(x); x = parent[x]; }
          path.reverse(); // v -> ... -> u，再由 u -> v 闭合
          cycle = path;
          return true;
        }
      }
      color[u] = 2;
      return false;
    }
    for (var s = 0; s < nodeCount; s++) {
      if (color[s] === 0 && dfs(s)) break;
    }
    return cycle;
  }

  // 给定每个精灵的拆法选择，完整建图
  function buildGraph(scene, schemes) {
    var n = scene.sprites.length;
    var base = new Int32Array(n);
    var nodes = [];
    var total = 0;
    for (var i = 0; i < n; i++) {
      base[i] = total;
      var intervals = schemeSlices(scene.sprites[i], schemes[i]);
      for (var s = 0; s < intervals.length; s++) {
        nodes.push({
          sprite: i, slice: s,
          lx0: intervals[s][0], lx1: intervals[s][1]
        });
      }
      total += intervals.length;
    }
    var adj = [];
    for (var a = 0; a < total; a++) adj.push([]);
    var witness = new Map();
    for (var i2 = 0; i2 < n; i2++) {
      for (var j2 = i2 + 1; j2 < n; j2++) {
        var es = pairEdges(scene, i2, schemes[i2], j2, schemes[j2]);
        for (var e = 0; e < es.length; e++) {
          var ed = es[e];
          var u = base[ed.bk] + ed.bs, v = base[ed.fr] + ed.fs;
          var key = edgeKey(u, v);
          if (!witness.has(key)) {
            witness.set(key, { x: ed.x, y: ed.y });
            adj[u].push(v);
          }
        }
      }
    }
    return { nodes: nodes, base: base, adj: adj, witness: witness, total: total };
  }

  // Kahn 拓扑；就绪节点中每次取 (精灵编号 rank, 片序) 最小
  // 边 u->v 语义为“u 先画、v 后画”，v 的入度即它尚未满足的先序约束数
  function kahnOrder(graph) {
    var total = graph.total, adj = graph.adj;
    var indeg = new Uint16Array(total);
    for (var u = 0; u < total; u++)
      for (var t = 0; t < adj[u].length; t++) indeg[adj[u][t]]++;
    var emitted = new Uint8Array(total);
    var order = [];
    for (var done = 0; done < total; done++) {
      var pick = -1;
      for (var v = 0; v < total; v++) {
        if (emitted[v] || indeg[v] !== 0) continue;
        if (pick === -1 || compareNode(graph.nodes, v, pick) < 0) pick = v;
      }
      if (pick === -1) fail('内部错误：图中存在环，无法拓扑排序');
      emitted[pick] = 1;
      order.push(pick);
      for (var q = 0; q < adj[pick].length; q++) indeg[adj[pick][q]]--;
    }
    return order;
  }

  function compareNode(nodes, a, b) {
    var na = nodes[a], nb = nodes[b];
    return na.sprite - nb.sprite || na.slice - nb.slice;
  }

  /* ---------------- 主求解：迭代加深 DFS ---------------- */

  function solve(scene, disabled) {
    var t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    var n = scene.sprites.length;
    disabled = disabled || [];
    var enabled = [];
    for (var i = 0; i < n; i++) {
      var dis = disabled[i] || {};
      var list = [];
      for (var k = 0; k < scene.sprites[i].cuts.length; k++) if (!dis[k]) list.push(k);
      if (list.length === 0) {
        return unsatResult(scene, '精灵 ' + scene.sprites[i].name + ' 的所有拆法都被禁用', t0);
      }
      enabled.push(list);
    }

    var minCount = enabled.map(function (l, idx) {
      var mn = Infinity;
      l.forEach(function (k) {
        mn = Math.min(mn, scene.sprites[idx].cuts[k].length + 1);
      });
      return mn;
    });
    var maxCount = enabled.map(function (l, idx) {
      var mx = 0;
      l.forEach(function (k) {
        mx = Math.max(mx, scene.sprites[idx].cuts[k].length + 1);
      });
      return mx;
    });
    var tMin = minCount.reduce(function (a, b) { return a + b; }, 0);
    var tMax = maxCount.reduce(function (a, b) { return a + b; }, 0);

    var chosen = new Int16Array(n);
    var base = new Int32Array(n);
    var maxNodes = tMax;
    var adj = [];
    for (var z = 0; z < maxNodes; z++) adj.push([]);
    var witness = new Map();
    var cache = new Map();
    var visited = 0;

    function cachedPair(i, ki, j, kj) {
      var key = i + '|' + ki + '|' + j + '|' + kj;
      var v = cache.get(key);
      if (v === undefined) {
        v = pairEdges(scene, i, ki, j, kj);
        cache.set(key, v);
      }
      return v;
    }

    function dfs(depth, used, budget) {
      if (depth === n) return true;
      var remMin = 0;
      for (var r = depth + 1; r < n; r++) remMin += minCount[r];
      var list = enabled[depth];
      for (var q = 0; q < list.length; q++) {
        var k = list[q]; // 拆法编号升序，保证字典序最优
        var cnt = scene.sprites[depth].cuts[k].length + 1;
        if (used + cnt + remMin > budget) continue;
        base[depth] = used;
        var added = [];
        for (var j = 0; j < depth; j++) {
          var es = cachedPair(j, chosen[j], depth, k);
          for (var e = 0; e < es.length; e++) {
            var ed = es[e];
            var u = base[ed.bk] + ed.bs, v = base[ed.fr] + ed.fs;
            var key = edgeKey(u, v);
            if (witness.has(key)) continue;
            witness.set(key, { x: ed.x, y: ed.y });
            adj[u].push(v);
            added.push(key);
          }
        }
        visited++;
        var cyc = findCycle(adj, used + cnt);
        if (cyc === null) {
          chosen[depth] = k;
          if (dfs(depth + 1, used + cnt, budget)) return true;
        }
        for (var a2 = 0; a2 < added.length; a2++) {
          var kk = added[a2];
          var uu = (kk / NODE_BASE) | 0, vv = kk % NODE_BASE;
          var pos = adj[uu].indexOf(vv);
          if (pos >= 0) adj[uu].splice(pos, 1);
          witness.delete(kk);
        }
      }
      return false;
    }

    for (var T = tMin; T <= tMax; T++) {
      if (dfs(0, 0, T)) {
        var schemes = Array.prototype.slice.call(chosen);
        var graph = buildGraph(scene, schemes);
        var order = kahnOrder(graph);
        var ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        return {
          status: 'ok',
          schemes: schemes,
          graph: graph,
          order: order,
          totalSlices: graph.total,
          metrics: { ms: ms, nodesVisited: visited, budget: T }
        };
      }
    }
    return unsatResult(scene, '所有启用的拆法组合都无法消除绘制约束环', t0, visited);
  }

  function unsatResult(scene, reason, t0, visited) {
    // 用 0 号整片图找一条带像素证据的环
    var zero = scene.sprites.map(function () { return 0; });
    var graph = buildGraph(scene, zero);
    var path = findCycle(graph.adj, graph.total);
    var cycle = null;
    if (path) {
      cycle = { nodes: path.slice(), edges: [] };
      for (var i = 0; i < path.length; i++) {
        var u = path[i], v = path[(i + 1) % path.length];
        var w = graph.witness.get(edgeKey(u, v));
        cycle.edges.push({ u: u, v: v, x: w ? w.x : -1, y: w ? w.y : -1 });
      }
    }
    var ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return {
      status: 'unsat',
      reason: reason,
      graph: graph,
      cycle: cycle,
      metrics: { ms: ms, nodesVisited: visited || 0 }
    };
  }

  /* ---------------- 像素证据 / 校验 / 整片视图 ---------------- */

  // 某像素上所有覆盖片（含深度、片序），按前->后排序，并给出两两绘制约束
  function pixelEvidence(scene, schemes, px, py) {
    var covering = [];
    for (var i = 0; i < scene.sprites.length; i++) {
      var s = scene.sprites[i];
      if (px < s.x || py < s.y || px >= s.x + s.width || py >= s.y + s.height) continue;
      var lx = px - s.x, ly = py - s.y;
      var d = s.depth[ly * s.width + lx];
      if (d === 0) continue;
      covering.push({
        sprite: i, id: s.id, name: s.name,
        slice: s.luts[schemes[i]][lx],
        depth: d, localX: lx
      });
    }
    covering.sort(function (a, b) {
      return a.depth - b.depth || a.sprite - b.sprite;
    });
    var pairs = [];
    for (var a2 = 0; a2 < covering.length; a2++) {
      for (var b2 = a2 + 1; b2 < covering.length; b2++) {
        var front = covering[a2], back = covering[b2];
        pairs.push({
          front: front, back: back,
          equalDepth: front.depth === back.depth,
          reason: front.depth === back.depth
            ? '同深度 ' + front.depth + '，编号 ' + front.id + ' < ' + back.id + '，' + front.name + ' 在前'
            : '深度 ' + front.depth + ' < ' + back.depth + '，' + front.name + ' 在前'
        });
      }
    }
    return { x: px, y: py, covering: covering, pairs: pairs };
  }

  // 校验解：逐像素验证绘制顺序里每个后排片都早于前排片
  function validateSolution(scene, result) {
    if (result.status !== 'ok') return { ok: false, errors: ['非可解结果'] };
    var pos = new Int16Array(result.graph.total);
    result.order.forEach(function (nodeId, idx) { pos[nodeId] = idx; });
    var errors = [];
    var W = scene.width, H = scene.height;
    for (var y = 0; y < H; y++) {
      for (var x = 0; x < W; x++) {
        var ev = pixelEvidence(scene, result.schemes, x, y);
        for (var p = 0; p < ev.pairs.length; p++) {
          var pr = ev.pairs[p];
          var u = result.graph.base[pr.back.sprite] + pr.back.slice;
          var v = result.graph.base[pr.front.sprite] + pr.front.slice;
          if (!(pos[u] < pos[v])) {
            errors.push('像素(' + x + ',' + y + ') 绘制顺序违反约束: ' +
              pr.back.name + ' 应先于 ' + pr.front.name);
          }
        }
      }
    }
    return { ok: errors.length === 0, errors: errors.slice(0, 10) };
  }

  // 整片按精灵编号升序直接绘制时，哪些像素的最终可见精灵与深度前排不一致
  function naiveConflicts(scene) {
    var W = scene.width, H = scene.height;
    var marks = new Uint8Array(W * H);
    for (var y = 0; y < H; y++) {
      for (var x = 0; x < W; x++) {
        var frontRank = -1, lastRank = -1;
        var bestDepth = Infinity;
        for (var i = 0; i < scene.sprites.length; i++) {
          var s = scene.sprites[i];
          if (x < s.x || y < s.y || x >= s.x + s.width || y >= s.y + s.height) continue;
          var d = s.depth[(y - s.y) * s.width + (x - s.x)];
          if (d === 0) continue;
          lastRank = i; // 编号升序绘制，最后画的覆盖者
          if (d < bestDepth || (d === bestDepth && i < frontRank)) {
            bestDepth = d; frontRank = i;
          }
        }
        if (frontRank !== -1 && lastRank !== frontRank) marks[y * W + x] = 1;
      }
    }
    return marks;
  }

  var api = {
    MAX_SPRITES: MAX_SPRITES, MAX_W: MAX_W, MAX_H: MAX_H, MAX_SCHEMES: MAX_SCHEMES,
    loadScene: loadScene,
    schemeSlices: schemeSlices,
    pairEdges: pairEdges,
    buildGraph: buildGraph,
    findCycle: findCycle,
    kahnOrder: kahnOrder,
    solve: solve,
    pixelEvidence: pixelEvidence,
    validateSolution: validateSolution,
    naiveConflicts: naiveConflicts,
    edgeKey: edgeKey
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.SpriteSolver = api;
})(typeof window !== 'undefined' ? window : globalThis);
