/*!
 * tide-core.js — 海岸关卡涨潮预演：进水标高 / 路线裁决 纯逻辑核心
 *
 * 数据格式（samples/tide-map.json）：
 * {
 *   "height":  [[r0c0, r0c1, ...], ...],   // 格底整数标高 height[row][col]
 *   "inlets":  [[r, c], ...],              // 海口格（0 基行列号）
 *   "barriers": [ {"a":[r,c], "b":[r,c], "crest": int}, ... ], // 挡水边（四邻边）
 *   "level":   int                         // 当前水位
 * }
 *
 * 语义：
 *  - 一条从海口 s 到格 T 的路径 P 所需水位 R(P) = 沿途所有格底与所有挡水边
 *    堤顶标高的最大值（海口格本身也计入）。
 *  - 进水标高 E[T] = min_P R(P)（P 遍历任意海口出发的四邻路径）。
 *  - 路线平局裁决（仅对 E[T] 最优的路径）：
 *      1) 所需水位 R 升序（胜者即 E[T]）
 *      2) 步数（边数）升序
 *      3) 从所点格 T 起，沿 T -> 海口 的方向逐格比较 (row, col) 字典序，小者胜
 *  - 已淹 iff level >= E[T]（等于也算）；水深 = level - height[T]。
 *
 * 本文件同时兼容浏览器（window.TideCore）与 Node（module.exports），无依赖。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TideCore = api;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  const MAX_DIM = 512; // 支持 512×512 格
  const NEG_INF = -Infinity;

  /** 行主序 id：id = r * width + c；id 大小顺序与 (row,col) 字典序一致 */
  function rcId(r, c, width) { return r * width + c; }
  function idRC(id, width) {
    const r = Math.floor(id / width);
    return { r, c: id - r * width };
  }
  function edgeKey(u, v, n) { return u < v ? u * n + v : v * n + u; }

  function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }

  /**
   * 校验并规范化原始 JSON。
   * 返回 { ok:true, map } 或 { ok:false, errors:[string,...] }。
   */
  function parseMap(raw, sourceName) {
    const errors = [];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errors: ['JSON 顶层必须是对象，且包含 height / inlets / barriers 字段'] };
    }
    if (!Array.isArray(raw.height) || raw.height.length === 0) {
      errors.push('height 必须是非空二维数组（height[row][col]）');
      return { ok: false, errors };
    }

    const heightRows = raw.height;
    const H = heightRows.length;
    if (H > MAX_DIM) errors.push(`行数 ${H} 超过上限 ${MAX_DIM}`);
    const W = Array.isArray(heightRows[0]) ? heightRows[0].length : -1;
    if (W <= 0) errors.push('height 第一行必须是非空数组');
    if (W > MAX_DIM) errors.push(`列数 ${W} 超过上限 ${MAX_DIM}`);

    const heights = new Array(H * W);
    let minH = Infinity, maxH = -Infinity;
    for (let r = 0; r < H; r++) {
      const row = heightRows[r];
      if (!Array.isArray(row)) { errors.push(`height[${r}] 不是数组`); continue; }
      if (row.length !== W) errors.push(`height[${r}] 长度 ${row.length} 与首行 ${W} 不一致（矩形网格）`);
      for (let c = 0; c < W; c++) {
        const v = row[c];
        if (!isInt(v)) {
          errors.push(`height[${r}][${c}] = ${JSON.stringify(v)} 不是整数标高`);
          continue;
        }
        heights[rcId(r, c, W)] = v;
        if (v < minH) minH = v;
        if (v > maxH) maxH = v;
      }
    }

    // inlets
    const inletIds = [];
    const inletSet = new Set();
    if (raw.inlets !== undefined) {
      if (!Array.isArray(raw.inlets)) errors.push('inlets 必须是 [[row, col], ...] 数组');
      else raw.inlets.forEach((p, i) => {
        if (!Array.isArray(p) || p.length !== 2 || !isInt(p[0]) || !isInt(p[1])) {
          errors.push(`inlets[${i}] = ${JSON.stringify(p)} 必须是两个整数 [row, col]`);
          return;
        }
        const [r, c] = p;
        if (r < 0 || r >= H || c < 0 || c >= W) {
          errors.push(`inlets[${i}] = [${r}, ${c}] 越界（网格 ${H}×${W}）`);
          return;
        }
        const id = rcId(r, c, W);
        if (!inletSet.has(id)) { inletSet.add(id); inletIds.push(id); }
      });
    }

    // barriers（规范化为去重的邻接边；重复边以后出现的 crest 为准）
    const barriers = [];
    const barrierByKey = new Map();
    const edgeCrest = new Map();
    let minCrest = Infinity, maxCrest = -Infinity;
    if (raw.barriers !== undefined) {
      if (!Array.isArray(raw.barriers)) errors.push('barriers 必须是 [{a,b,crest}, ...] 数组');
      else raw.barriers.forEach((b, i) => {
        if (!b || typeof b !== 'object') { errors.push(`barriers[${i}] 不是对象`); return; }
        const { a, b: bb, crest } = b;
        if (!Array.isArray(a) || a.length !== 2 || !isInt(a[0]) || !isInt(a[1])) {
          errors.push(`barriers[${i}].a = ${JSON.stringify(a)} 必须是整数 [row, col]`); return;
        }
        if (!Array.isArray(bb) || bb.length !== 2 || !isInt(bb[0]) || !isInt(bb[1])) {
          errors.push(`barriers[${i}].b = ${JSON.stringify(bb)} 必须是整数 [row, col]`); return;
        }
        if (!isInt(crest)) { errors.push(`barriers[${i}].crest = ${JSON.stringify(crest)} 不是整数`); return; }
        const [r1, c1] = a, [r2, c2] = bb;
        if (r1 < 0 || r1 >= H || c1 < 0 || c1 >= W) { errors.push(`barriers[${i}].a [${r1},${c1}] 越界`); return; }
        if (r2 < 0 || r2 >= H || c2 < 0 || c2 >= W) { errors.push(`barriers[${i}].b [${r2},${c2}] 越界`); return; }
        const dr = Math.abs(r1 - r2), dc = Math.abs(c1 - c2);
        if (dr + dc !== 1) { errors.push(`barriers[${i}] 端点 [${r1},${c1}] 与 [${r2},${c2}] 必须四邻接（曼哈顿距离 1）`); return; }
        let u = rcId(r1, c1, W), v = rcId(r2, c2, W);
        if (u > v) { const t = u; u = v; v = t; }
        const key = edgeKey(u, v, H * W);
        const rec = { key, u, v, r1: idRC(u, W).r, c1: idRC(u, W).c, r2: idRC(v, W).r, c2: idRC(v, W).c, crest };
        barriers.push(rec);
        barrierByKey.set(key, rec);
        edgeCrest.set(key, crest);
        if (crest < minCrest) minCrest = crest;
        if (crest > maxCrest) maxCrest = crest;
      });
    }

    let level = 0;
    if (raw.level !== undefined) {
      if (!isInt(raw.level)) errors.push(`level = ${JSON.stringify(raw.level)} 必须是整数水位`);
      else level = raw.level;
    }

    if (errors.length) return { ok: false, errors };

    const map = {
      sourceName: sourceName || 'tide-map.json',
      width: W, height: H, n: H * W,
      heights,
      inletIds, inletSet,
      barriers, barrierByKey, edgeCrest,
      level,
      minH: Number.isFinite(minH) ? minH : 0,
      maxH: Number.isFinite(maxH) ? maxH : 0,
      minCrest: Number.isFinite(minCrest) ? minCrest : null,
      maxCrest: Number.isFinite(maxCrest) ? maxCrest : null,
    };
    map.levelBounds = [
      Math.min(map.minH, map.minCrest === null ? map.minH : map.minCrest, level),
      Math.max(map.maxH, map.maxCrest === null ? map.maxH : map.maxCrest, level),
    ];
    return { ok: true, map };
  }

  /** 邻接边的通行所需水位：两端格底与堤顶（无堤则忽略堤顶）的最大值 */
  function edgeWeight(map, u, v) {
    const key = edgeKey(u, v, map.n);
    const crest = map.edgeCrest.get(key);
    let w = map.heights[u];
    const hv = map.heights[v];
    if (hv > w) w = hv;
    if (crest !== undefined && crest > w) w = crest;
    return w;
  }

  /** 枚举某格的四邻 id（不做越界判断，调用方保证 id 合法；这里带边界） */
  function neighborsOf(map, id, out) {
    const W = map.width, H = map.height;
    const r = Math.floor(id / W), c = id - r * W;
    out.length = 0;
    if (r > 0) out.push(id - W);
    if (c + 1 < W) out.push(id + 1);
    if (r + 1 < H) out.push(id + W);
    if (c > 0) out.push(id - 1);
    return out;
  }

  /**
   * 多源 minimax Dijkstra：计算每格进水标高 E。
   * 海口初始代价 = 该海口格底（海口格本身计入）。
   * 松弛：cand = max(E[u], edgeWeight(u,v))。
   * 返回 number[]（不可达为 Infinity；无海口时全部 Infinity）。
   */
  function computeInflow(map) {
    const N = map.n;
    const E = new Array(N).fill(Infinity);
    if (map.inletIds.length === 0) return E;

    // 二叉小顶堆，元素 [key, id]
    const heap = [];
    const heapPush = (k, id) => {
      heap.push([k, id]);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
        i = p;
      }
    };
    const heapPop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        const len = heap.length;
        for (;;) {
          const l = i * 2 + 1, r = l + 1;
          let m = i;
          if (l < len && heap[l][0] < heap[m][0]) m = l;
          if (r < len && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
          i = m;
        }
      }
      return top;
    };

    for (const s of map.inletIds) {
      E[s] = map.heights[s];
      heapPush(E[s], s);
    }

    const nb = [];
    while (heap.length > 0) {
      const [k, u] = heapPop();
      if (k !== E[u]) continue; // 过期条目
      neighborsOf(map, u, nb);
      for (let i = 0; i < nb.length; i++) {
        const v = nb[i];
        const w = edgeWeight(map, u, v);
        const cand = k > w ? k : w;
        if (cand < E[v]) {
          E[v] = cand;
          heapPush(cand, v);
        }
      }
    }
    return E;
  }

  /**
   * 计算选中格 T 的裁决路线。
   *
   * 步骤：
   *  1. thr = E[T]。所有水位最优路径的每条边权都 <= thr；反过来，阈值子图
   *     G(edgeWeight <= thr) 中任何 T -> 海口 的路径其所需水位都恰为 thr
   *     （否则与 E[T] 的最小性矛盾）。
   *  2. 从所有海口在该子图上多源 BFS，dist[x] = x 到最近海口的最少步数。
   *  3. 从 T 贪心走向 dist-1 的邻格；同层候选取 id 最小（= (row,col) 字典序
   *     最小，因为 id 行主序）。这给出“步数相同前提下，从 T 起逐格行列号
   *     字典序最小”的唯一路线。
   *
   * 返回结构见 README / 导出 JSON。
   */
  function computeRoute(map, inflow, tr, tc) {
    const W = map.width, H = map.height, N = map.n;
    if (!isInt(tr) || !isInt(tc) || tr < 0 || tr >= H || tc < 0 || tc >= W) {
      return { reachable: false, reason: 'target-out-of-bounds' };
    }
    const T = rcId(tr, tc, W);
    const thr = inflow[T];
    if (!Number.isFinite(thr) || map.inletIds.length === 0) {
      return { reachable: false, reason: 'no-inlet' };
    }

    // 多源 BFS（阈值子图）
    const dist = new Int32Array(N).fill(-1);
    const queue = new Int32Array(N);
    let qh = 0, qt = 0;
    for (const s of map.inletIds) {
      if (dist[s] === -1) { dist[s] = 0; queue[qt++] = s; }
    }
    const nb = [];
    while (qh < qt) {
      const u = queue[qh++];
      neighborsOf(map, u, nb);
      for (let i = 0; i < nb.length; i++) {
        const v = nb[i];
        if (dist[v] !== -1) continue;
        if (edgeWeight(map, u, v) > thr) continue;
        dist[v] = dist[u] + 1;
        queue[qt++] = v;
      }
    }
    if (dist[T] === -1) return { reachable: false, reason: 'threshold-subgraph-disconnected' };

    // 从 T 起按裁决规则贪心重建（T -> 海口 方向）
    const fromT = [T];
    let x = T;
    const guard = N + 1;
    let stepsGuard = 0;
    while (dist[x] > 0) {
      if (++stepsGuard > guard) break; // 理论不可达（dist 严格递减）
      neighborsOf(map, x, nb);
      let best = -1;
      for (let i = 0; i < nb.length; i++) {
        const y = nb[i];
        if (dist[y] !== dist[x] - 1) continue;
        if (edgeWeight(map, x, y) > thr) continue;
        if (best === -1 || y < best) best = y; // id 小 => (row,col) 字典序小
      }
      if (best === -1) break;
      fromT.push(best);
      x = best;
    }

    const routeIds = fromT.slice().reverse(); // 海口 -> 选中格（展示/导出方向）
    const steps = routeIds.length - 1;
    const originId = routeIds[0];
    const targetId = routeIds[routeIds.length - 1];

    const cells = routeIds.map((id, i) => {
      const rc = idRC(id, W);
      const isInlet = map.inletSet.has(id);
      return {
        index: i,
        row: rc.r, col: rc.c,
        height: map.heights[id],
        isInlet,
        isTarget: id === targetId,
      };
    });

    const segments = [];
    let required = steps === 0 ? map.heights[targetId] : NEG_INF;
    let maxBottom = NEG_INF;
    let maxCrest = null;
    for (const cell of cells) {
      if (cell.height > maxBottom) maxBottom = cell.height;
    }
    for (let i = 1; i < routeIds.length; i++) {
      const u = routeIds[i - 1], v = routeIds[i];
      const key = edgeKey(u, v, N);
      const crest = map.edgeCrest.get(key);
      const w = edgeWeight(map, u, v);
      if (w > required) required = w;
      if (crest !== undefined) {
        if (maxCrest === null || crest > maxCrest) maxCrest = crest;
        const rec = map.barrierByKey.get(key);
        const a = idRC(u, W), b = idRC(v, W);
        segments.push({
          from: { row: a.r, col: a.c },
          to: { row: b.r, col: b.c },
          barrierKey: key,
          crest,
          weight: w,
          barrierIndex: rec ? map.barriers.indexOf(rec) : -1,
        });
      } else {
        const a = idRC(u, W), b = idRC(v, W);
        segments.push({
          from: { row: a.r, col: a.c },
          to: { row: b.r, col: b.c },
          barrierKey: key,
          crest: null,
          weight: w,
          barrierIndex: -1,
        });
      }
    }

    const originRC = idRC(originId, W);
    const targetRC = idRC(targetId, W);
    return {
      reachable: true,
      target: { row: targetRC.r, col: targetRC.c },
      origin: { row: originRC.r, col: originRC.c },
      inletCount: map.inletIds.length,
      steps,
      requiredLevel: required,
      maxBottom,
      maxCrest,
      threshold: thr,
      tieBreak: [
        'required-level-asc',
        'steps-asc',
        'coords-from-target-lexicographic-asc(row,col)',
      ],
      cells,           // 海口 -> 目标
      fromTarget: fromT.map((id) => { const rc = idRC(id, W); return { row: rc.r, col: rc.c }; }), // 目标 -> 海口（裁决顺序）
      segments,
      ids: routeIds,
    };
  }

  /** 淹情统计：E <= level 即已淹（等号算淹）；水深 = level - height */
  function computeFlood(map, inflow) {
    const N = map.n;
    const flooded = new Array(N);
    const depth = new Array(N);
    let floodedCount = 0;
    let maxDepth = 0;
    let minInflow = Infinity, maxInflow = -Infinity;
    for (let id = 0; id < N; id++) {
      const e = inflow[id];
      if (Number.isFinite(e)) {
        if (e < minInflow) minInflow = e;
        if (e > maxInflow) maxInflow = e;
      }
      const isFlooded = Number.isFinite(e) && e <= map.level;
      flooded[id] = isFlooded;
      const d = map.level - map.heights[id];
      depth[id] = d;
      if (isFlooded) {
        floodedCount++;
        if (d > maxDepth) maxDepth = d;
      }
    }
    return {
      flooded, depth, floodedCount,
      dryCount: N - floodedCount,
      maxDepth,
      minInflow: Number.isFinite(minInflow) ? minInflow : null,
      maxInflow: Number.isFinite(maxInflow) ? maxInflow : null,
    };
  }

  /** 导出：整张进水标高图（自描述 JSON） */
  function buildInflowExport(map, inflow, flood) {
    const rows = [];
    const inflowRows = [];
    const floodedRows = [];
    const depthRows = [];
    for (let r = 0; r < map.height; r++) {
      const hRow = [], eRow = [], fRow = [], dRow = [];
      for (let c = 0; c < map.width; c++) {
        const id = rcId(r, c, map.width);
        hRow.push(map.heights[id]);
        eRow.push(Number.isFinite(inflow[id]) ? inflow[id] : null);
        fRow.push(!!flood.flooded[id]);
        dRow.push(flood.flooded[id] ? flood.depth[id] : null);
      }
      rows.push(hRow); inflowRows.push(eRow); floodedRows.push(fRow); depthRows.push(dRow);
    }
    return {
      format: 'tide-inflow-map',
      version: 1,
      exportedAt: new Date().toISOString(),
      source: map.sourceName,
      width: map.width,
      height: map.height,
      coordinateConvention: '0-based [row, col], row-major',
      level: map.level,
      rule: 'inflow[r][c] = min over inlet-to-cell 4-neighbor paths of max(cell bottoms, barrier crests); inlet cells included; flooded iff inflow <= level; depth = level - height',
      height: rows,
      inflow: inflowRows,
      flooded: floodedRows,
      depth: depthRows,
      inlets: map.inletIds.map((id) => idRC(id, map.width)),
      barriers: map.barriers.map((b) => ({
        a: [b.r1, b.c1], b: [b.r2, b.c2], crest: b.crest,
      })),
      stats: {
        cells: map.n,
        floodedCount: flood.floodedCount,
        dryCount: flood.dryCount,
        maxDepth: flood.maxDepth,
        minInflow: flood.minInflow,
        maxInflow: flood.maxInflow,
      },
    };
  }

  /** 导出：当前所选格的裁决路线 */
  function buildRouteExport(map, route) {
    return {
      format: 'tide-route',
      version: 1,
      exportedAt: new Date().toISOString(),
      source: map.sourceName,
      coordinateConvention: '0-based [row, col], route listed from inlet to selected cell',
      level: map.level,
      selectedCell: [route.target.row, route.target.col],
      inflowElevation: route.requiredLevel,
      flooded: route.requiredLevel <= map.level,
      depth: map.level - map.heights[rcId(route.target.row, route.target.col, map.width)],
      steps: route.steps,
      originInlet: [route.origin.row, route.origin.col],
      tieBreak: route.tieBreak,
      maxBottomAlongRoute: route.maxBottom,
      maxCrestAlongRoute: route.maxCrest,
      route: route.cells.map((cell) => ({
        index: cell.index,
        row: cell.row, col: cell.col,
        height: cell.height,
        role: cell.isTarget ? 'selected' : cell.isInlet ? 'inlet' : 'cell',
      })),
      crossedBarriers: route.segments
        .filter((s) => s.crest !== null)
        .map((s) => ({ from: [s.from.row, s.from.col], to: [s.to.row, s.to.col], crest: s.crest })),
    };
  }

  return {
    MAX_DIM,
    parseMap,
    rcId, idRC, edgeKey,
    edgeWeight, neighborsOf,
    computeInflow, computeRoute, computeFlood,
    buildInflowExport, buildRouteExport,
  };
});
