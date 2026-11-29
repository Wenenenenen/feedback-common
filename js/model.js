/* 输入解析与校验：JSON -> 标准化模型。
 * 只做"输入本身"的校验；分袋树合法性在 bags.js 中单独判定。 */
(function (G) {
  'use strict';
  var RPG = G.RPG || (G.RPG = {});
  var isInt = RPG.util.isInt, isRgb = RPG.util.isRgb;

  function fail(messages, msg) { messages.push(msg); }

  // 从页数据抽取：每页尺寸、标签像素计数、四邻邻接（含越页来源）
  function scanPages(pages) {
    var pageRows = [], pageCols = [], pixelCount = new Map();
    var edges = new Map();            // "a,b" (a<b) -> {a,b,count,pages:Set}
    var labels = new Set([0]);

    function addEdge(a, b, pageIdx) {
      if (a === b) return;
      var lo = Math.min(a, b), hi = Math.max(a, b);
      var key = lo + ',' + hi;
      var e = edges.get(key);
      if (!e) {
        e = { a: lo, b: hi, count: 0, pages: new Set() };
        edges.set(key, e);
      }
      e.count += 1;
      e.pages.add(pageIdx);
    }

    for (var p = 0; p < pages.length; p++) {
      var grid = pages[p];
      if (!Array.isArray(grid) || grid.length === 0 || !Array.isArray(grid[0])) {
        return { error: '第 ' + p + ' 页不是二维数组' };
      }
      var rows = grid.length, cols = grid[0].length;
      pageRows.push(rows); pageCols.push(cols);
      for (var r = 0; r < rows; r++) {
        var row = grid[r];
        if (!Array.isArray(row) || row.length !== cols) {
          return { error: '第 ' + p + ' 页第 ' + r + ' 行列数不一致（每页必须为矩形）' };
        }
        for (var c = 0; c < cols; c++) {
          var v = row[c];
          if (!isInt(v) || v < 0) return { error: '第 ' + p + ' 页存在非法标签值 ' + JSON.stringify(v) };
          if (v !== 0) {
            labels.add(v);
            pixelCount.set(v, (pixelCount.get(v) || 0) + 1);
          }
          if (c + 1 < cols) { var rv = row[c + 1]; if (v !== 0 && rv !== 0 && v !== rv) addEdge(v, rv, p); }
          if (r + 1 < rows) { var bv = grid[r + 1][c]; if (v !== 0 && bv !== 0 && v !== bv) addEdge(v, bv, p); }
        }
      }
    }
    return {
      pageRows: pageRows, pageCols: pageCols,
      pixelCount: pixelCount, edges: edges, labels: labels
    };
  }

  // 返回 {model} 或 {errors:[...]}
  function parse(raw) {
    var errors = [];
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch (e) { return { errors: ['JSON 解析失败：' + e.message] }; }
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { errors: ['顶层必须是对象'] };
    }

    // ---- pages ----
    if (!Array.isArray(raw.pages) || raw.pages.length === 0) fail(errors, 'pages 必须是非空数组');
    else if (raw.pages.length > 8) fail(errors, '页数最多为 8，当前为 ' + raw.pages.length);
    var scan = null;
    if (errors.length === 0) {
      scan = scanPages(raw.pages);
      if (scan.error) return { errors: [scan.error] };
      scan.pageRows.forEach(function (rows, i) {
        if (rows > 512 || scan.pageCols[i] > 512) {
          fail(errors, '第 ' + i + ' 页尺寸为 ' + scan.pageCols[i] + '×' + rows + '，单页不得超过 512×512');
        }
      });
    }
    if (scan && scan.labels.size - 1 > 80) {
      fail(errors, '非零标签最多 80 个，当前为 ' + (scan.labels.size - 1) + ' 个');
    }

    // ---- palette ----
    if (!Array.isArray(raw.palette) || raw.palette.length === 0) fail(errors, 'palette 必须是非空数组');
    else if (raw.palette.length > 6) fail(errors, '颜色最多 6 种，当前为 ' + raw.palette.length);
    var palette = [];
    if (Array.isArray(raw.palette)) {
      raw.palette.forEach(function (c, i) {
        if (!isRgb(c)) fail(errors, 'palette[' + i + '] 不是合法 RGB 三元组（0-255 整数）');
        else palette.push([c[0], c[1], c[2]]);
      });
    }

    // ---- targets（可选；缺省回退到 palette[0]）----
    var targetMap = new Map();
    if (raw.targets !== undefined && raw.targets !== null) {
      if (typeof raw.targets !== 'object' || Array.isArray(raw.targets)) fail(errors, 'targets 必须是对象');
      else Object.keys(raw.targets).forEach(function (k) {
        var id = Number(k);
        if (!/^\d+$/.test(k) || id <= 0) { fail(errors, 'targets 键必须是正整数标签号：' + k); return; }
        if (!isRgb(raw.targets[k])) { fail(errors, 'targets[' + k + '] 不是合法 RGB 三元组'); return; }
        targetMap.set(id, [raw.targets[k][0], raw.targets[k][1], raw.targets[k][2]]);
      });
    }

    // ---- edge_min（可选；未指定边阈值为 0）----
    var edgeMin = new Map();
    if (raw.edge_min !== undefined && raw.edge_min !== null) {
      if (typeof raw.edge_min !== 'object' || Array.isArray(raw.edge_min)) fail(errors, 'edge_min 必须是对象');
      else Object.keys(raw.edge_min).forEach(function (k) {
        var m = /^(\d+)\s*,\s*(\d+)$/.exec(k);
        if (!m) { fail(errors, 'edge_min 键格式应为 "a,b"：' + k); return; }
        var a = Number(m[1]), b = Number(m[2]);
        var val = raw.edge_min[k];
        if (!isInt(val) || val < 0) { fail(errors, 'edge_min[' + k + '] 必须是非负整数'); return; }
        if (a === b) { fail(errors, 'edge_min[' + k + '] 两端标签相同'); return; }
        if (a > b) { var t = a; a = b; b = t; }
        edgeMin.set(a + ',' + b, val);
      });
    }

    // ---- locks（可选）----
    var locks = new Map();
    if (raw.locks !== undefined && raw.locks !== null) {
      if (typeof raw.locks !== 'object' || Array.isArray(raw.locks)) fail(errors, 'locks 必须是对象');
      else Object.keys(raw.locks).forEach(function (k) {
        var id = Number(k);
        if (!/^\d+$/.test(k) || id <= 0) { fail(errors, 'locks 键必须是正整数标签号：' + k); return; }
        var ci = raw.locks[k];
        if (!isInt(ci) || ci < 0) { fail(errors, 'locks[' + k + '] 必须是非负颜色号'); return; }
        locks.set(id, ci);   // 越界在 palette 已知后统一报
      });
    }

    // ---- bags / tree_edges（分袋合法性由 bags.js 独立判定；二者需同时给出）----
    var bags = null, treeEdges = null;
    var hasBags = raw.bags !== undefined, hasTree = raw.tree_edges !== undefined;
    if (hasBags) {
      if (!Array.isArray(raw.bags) || raw.bags.length === 0) fail(errors, 'bags 必须是非空数组');
      else {
        if (raw.bags.length > 160) fail(errors, '袋数最多 160，当前为 ' + raw.bags.length);
      bags = [];
      raw.bags.forEach(function (bag, i) {
        if (!Array.isArray(bag)) { fail(errors, 'bags[' + i + '] 必须是数组'); bags.push([]); return; }
        if (bag.length > 7) fail(errors, 'bags[' + i + '] 含 ' + bag.length + ' 个标签，每袋最多 7 个');
        var clean = [];
        bag.forEach(function (x) {
          if (!isInt(x) || x <= 0) { fail(errors, 'bags[' + i + '] 含非法标签 ' + JSON.stringify(x)); return; }
          if (clean.indexOf(x) >= 0) { fail(errors, 'bags[' + i + '] 中标签 ' + x + ' 重复'); return; }
          clean.push(x);
        });
        bags.push(clean);
      });
      }
    }
    if (hasTree) {
      if (!Array.isArray(raw.tree_edges)) fail(errors, 'tree_edges 必须是数组');
      else {
        treeEdges = [];
        raw.tree_edges.forEach(function (e, i) {
          if (!Array.isArray(e) || e.length !== 2 || !isInt(e[0]) || !isInt(e[1])) {
            fail(errors, 'tree_edges[' + i + '] 必须是两个整数袋号'); return;
          }
          treeEdges.push([e[0], e[1]]);
        });
      }
    }
    if (hasBags !== hasTree) fail(errors, 'bags 与 tree_edges 必须同时提供（单袋时 tree_edges 为空数组）');

    if (errors.length) return { errors: errors };

    // ---- 交叉引用校验 ----
    var labelList = Array.from(scan.labels).filter(function (x) { return x > 0; }).sort(function (a, b) { return a - b; });
    var labelSet = new Set(labelList);
    var K = palette.length;

    targetMap.forEach(function (_v, id) {
      if (!labelSet.has(id)) fail(errors, 'targets 引用了页面中不存在的标签 ' + id);
    });
    edgeMin.forEach(function (_v, key) {
      var parts = key.split(',');
      if (!labelSet.has(Number(parts[0])) || !labelSet.has(Number(parts[1]))) {
        fail(errors, 'edge_min 引用了不存在的标签：' + key);
      }
    });
    locks.forEach(function (ci, id) {
      if (!labelSet.has(id)) fail(errors, 'locks 引用了页面中不存在的标签 ' + id);
      else if (ci >= K) fail(errors, 'locks[' + id + '] = ' + ci + ' 超出颜色号范围（0..' + (K - 1) + '）');
    });
    if (bags) bags.forEach(function (bag, i) {
      bag.forEach(function (id) { if (!labelSet.has(id)) fail(errors, 'bags[' + i + '] 引用了不存在的标签 ' + id); });
    });
    if (treeEdges && bags) treeEdges.forEach(function (e, i) {
      if (e[0] < 0 || e[0] >= bags.length || e[1] < 0 || e[1] >= bags.length) {
        fail(errors, 'tree_edges[' + i + '] 袋号越界（共 ' + bags.length + ' 袋）');
      } else if (e[0] === e[1]) {
        fail(errors, 'tree_edges[' + i + '] 出现自环');
      }
    });
    if (errors.length) return { errors: errors };
    bags = bags || [];
    treeEdges = treeEdges || [];

    // 每标签目标色（缺省 palette[0]）与单位代价表
    var targets = new Map();
    labelList.forEach(function (id) {
      targets.set(id, targetMap.has(id) ? targetMap.get(id) : palette[0].slice());
    });
    var labelCost = labelList.map(function (id) {
      var w = scan.pixelCount.get(id) || 0;
      var t = targets.get(id);
      var arr = new Float64Array(K);
      for (var k = 0; k < K; k++) arr[k] = w * RPG.util.dist2(palette[k], t);
      return arr;
    });

    var edgeList = Array.from(scan.edges.values()).map(function (e) {
      return {
        a: e.a, b: e.b, count: e.count,
        pages: Array.from(e.pages).sort(function (x, y) { return x - y; }),
        minDist: edgeMin.has(e.a + ',' + e.b) ? edgeMin.get(e.a + ',' + e.b) : 0
      };
    }).sort(function (x, y) { return x.a === y.a ? x.b - y.b : x.a - y.a; });

    return {
      model: {
        pages: raw.pages,
        pageRows: scan.pageRows, pageCols: scan.pageCols,
        palette: palette,
        labels: labelList,
        pixelCount: scan.pixelCount,
        targets: targets,
        edgeMin: edgeMin,
        locks: locks,
        edgeList: edgeList,
        edgeMap: scan.edges,
        bags: bags,
        treeEdges: treeEdges,
        labelCost: labelCost
      }
    };
  }

  RPG.model = { parse: parse, scanPages: scanPages };
})(typeof window !== 'undefined' ? window : globalThis);
