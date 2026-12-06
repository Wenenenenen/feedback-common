/*
 * 封路改道校验引擎（无任何现成路径库）
 *
 * 规则：
 *  1. 无向双向路网，路段费用为正整数；两点间允许平行路段；每条实体路段有唯一编号。
 *  2. 基线路线：总费用最小；同费时按“从起点出发的路段编号序列”做字典序比较
 *     （编号为数字时按数值比较，否则按字符串比较；序列首项最小者胜，局部贪心即全局最优）。
 *  3. 费用表：对基线上的每一条实体路段，单独封闭它（只封这一条），求 S→T 最短费用。
 *     批量计算用“双最短路树 + 绕行候选区间 + 扫描线区间取 min”，复杂度 O(m log n + m log m)，
 *     不对每条基线边各跑一次 Dijkstra。
 *  4. 点选某行时，在“删掉该实体路段”的图上用同一套费用/字典序规则求改道路线，
 *     并按实体路段编号对齐出离开 / 回接基线的位置。
 *
 * 同时兼容 Node（module.exports，供 tests/tools 使用）与浏览器经典 <script>（window.TrailEngine）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TrailEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  const LIMITS = { nodes: 30000, roads: 120000 };

  class EngineError extends Error {
    constructor(message, code) {
      super(message);
      this.name = 'EngineError';
      this.code = code || 'ENGINE_ERROR';
    }
  }

  const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now() : Date.now());

  /* ------------------------------------------------------------------ */
  /* 编号比较：数字编号按数值序，其余按字符串码元序                         */
  /* ------------------------------------------------------------------ */
  function numericValueOrNaN(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v.trim());
      return Number.isFinite(n) ? n : NaN;
    }
    return NaN;
  }

  function idCompare(a, b) {
    const na = numericValueOrNaN(a);
    const nb = numericValueOrNaN(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      return na < nb ? -1 : na > nb ? 1 : 0;
    }
    const sa = String(a);
    const sb = String(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  /* ------------------------------------------------------------------ */
  /* 图归一化与校验                                                       */
  /* ------------------------------------------------------------------ */
  function resolveNodeIndex(nodeById, nodeByKey, key) {
    if (key === undefined || key === null) return undefined;
    if (nodeById.has(key)) return nodeById.get(key);
    const skey = String(key);
    if (nodeByKey.has(skey)) return nodeByKey.get(skey);
    return undefined;
  }

  function normalizeGraph(raw) {
    const t0 = now();
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new EngineError('导入内容必须是一个 JSON 对象（含 nodes 与 roads）', 'BAD_ROOT');
    }
    const rawNodes = raw.nodes;
    const rawRoads = raw.roads;
    if (!Array.isArray(rawNodes)) throw new EngineError('缺少 nodes 数组', 'BAD_NODES');
    if (!Array.isArray(rawRoads)) throw new EngineError('缺少 roads 数组', 'BAD_ROADS');
    if (rawNodes.length > LIMITS.nodes) {
      throw new EngineError(`路点数量 ${rawNodes.length} 超过上限 ${LIMITS.nodes}`, 'LIMIT_NODES');
    }
    if (rawRoads.length > LIMITS.roads) {
      throw new EngineError(`路段数量 ${rawRoads.length} 超过上限 ${LIMITS.roads}`, 'LIMIT_ROADS');
    }

    const nodeById = new Map();
    const nodeByKey = new Map();
    const nodes = new Array(rawNodes.length);
    let missingXY = 0;

    for (let i = 0; i < rawNodes.length; i++) {
      const n = rawNodes[i];
      if (n === null || typeof n !== 'object' || Array.isArray(n)) {
        throw new EngineError(`nodes[${i}] 必须是对象`, 'BAD_NODE');
      }
      const id = n.id;
      if (id === undefined || id === null || (typeof id === 'string' && id.trim() === '')) {
        throw new EngineError(`nodes[${i}] 缺少有效 id`, 'BAD_NODE_ID');
      }
      if (nodeById.has(id)) {
        throw new EngineError(`路点 id 重复：${String(id)}`, 'DUP_NODE_ID');
      }
      let x = 0;
      let y = 0;
      let hasXY = false;
      if (Array.isArray(n.xy) && n.xy.length >= 2) {
        const px = Number(n.xy[0]);
        const py = Number(n.xy[1]);
        if (Number.isFinite(px) && Number.isFinite(py)) {
          x = px;
          y = py;
          hasXY = true;
        }
      }
      if (!hasXY) missingXY++;
      nodes[i] = { id, idx: i, x, y, hasXY };
      nodeById.set(id, i);
      nodeByKey.set(String(id), i);
    }

    const roads = new Array(rawRoads.length);
    const roadIdSeen = new Map();
    const duplicateRoadIds = [];
    for (let i = 0; i < rawRoads.length; i++) {
      const r = rawRoads[i];
      if (r === null || typeof r !== 'object' || Array.isArray(r)) {
        throw new EngineError(`roads[${i}] 必须是对象`, 'BAD_ROAD');
      }
      if (r.id === undefined || r.id === null || (typeof r.id === 'string' && r.id.trim() === '')) {
        throw new EngineError(`roads[${i}] 缺少有效 id`, 'BAD_ROAD_ID');
      }
      const cost = r.cost;
      if (typeof cost !== 'number' || !Number.isInteger(cost) || cost <= 0) {
        throw new EngineError(`路段 ${String(r.id)} 的 cost 必须是正整数（当前：${JSON.stringify(cost)}）`, 'BAD_COST');
      }
      const a = resolveNodeIndex(nodeById, nodeByKey, r.a);
      const b = resolveNodeIndex(nodeById, nodeByKey, r.b);
      if (a === undefined) {
        throw new EngineError(`路段 ${String(r.id)} 的端点 “${String(r.a)}” 不在 nodes 中`, 'BAD_ENDPOINT');
      }
      if (b === undefined) {
        throw new EngineError(`路段 ${String(r.id)} 的端点 “${String(r.b)}” 不在 nodes 中`, 'BAD_ENDPOINT');
      }
      if (roadIdSeen.has(r.id)) duplicateRoadIds.push(r.id);
      else roadIdSeen.set(r.id, i);
      roads[i] = { rid: i, id: r.id, a, b, cost };
    }

    const n = nodes.length;
    const adj = new Array(n);
    for (let i = 0; i < n; i++) adj[i] = [];
    for (const road of roads) {
      adj[road.a].push({ to: road.b, rid: road.rid, w: road.cost });
      adj[road.b].push({ to: road.a, rid: road.rid, w: road.cost });
    }

    // 缺少坐标的拓扑图：给一个确定性的可读布局（仅影响绘图，不影响计算）
    if (missingXY > 0) layoutMissingCoords(nodes, adj);

    const startId = raw.start !== undefined && raw.start !== null ? raw.start : (n ? nodes[0].id : undefined);
    const endId = raw.end !== undefined && raw.end !== null ? raw.end : (n ? nodes[n - 1].id : undefined);
    const startIdx = resolveNodeIndex(nodeById, nodeByKey, startId);
    const endIdx = resolveNodeIndex(nodeById, nodeByKey, endId);
    if (startIdx === undefined) throw new EngineError(`默认起点 “${String(startId)}” 不在 nodes 中`, 'BAD_START');
    if (endIdx === undefined) throw new EngineError(`默认终点 “${String(endId)}” 不在 nodes 中`, 'BAD_END');

    return {
      raw,
      nodes,
      roads,
      adj,
      nodeById,
      nodeByKey,
      startId: nodes[startIdx].id,
      endId: nodes[endIdx].id,
      startIdx,
      endIdx,
      duplicateRoadIds,
      missingXY,
      limits: LIMITS,
      normalizeMs: now() - t0,
    };
  }

  /* 无坐标时的确定性布局：小规模做弹簧松弛，大规模直接网格 */
  function layoutMissingCoords(nodes, adj) {
    const n = nodes.length;
    const seedRand = (seed) => {
      let s = seed >>> 0;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
      };
    };
    const rand = seedRand(20261207);
    const free = [];
    for (const nd of nodes) {
      if (!nd.hasXY) {
        // 环形初始位置，避免全部叠在原点
        const ang = rand() * Math.PI * 2;
        const rad = 40 + rand() * 120;
        nd.x = Math.cos(ang) * rad + (rand() - 0.5) * 40;
        nd.y = Math.sin(ang) * rad + (rand() - 0.5) * 40;
        free.push(nd.idx);
      }
    }
    if (n > 500 || free.length > 500) {
      const cols = Math.ceil(Math.sqrt(n));
      for (const i of free) {
        nodes[i].x = (i % cols) * 120;
        nodes[i].y = Math.floor(i / cols) * 120;
      }
      return;
    }
    const ITER = 140;
    const ideal = 110;
    for (let it = 0; it < ITER; it++) {
      const cooling = 1 - it / ITER;
      const fx = new Float64Array(n);
      const fy = new Float64Array(n);
      for (let u = 0; u < n; u++) {
        const nu = nodes[u];
        for (const e of adj[u]) {
          const nv = nodes[e.to];
          let dx = nv.x - nu.x;
          let dy = nv.y - nu.y;
          let len = Math.hypot(dx, dy) || 1e-6;
          const force = (len - ideal) * 0.02 * cooling;
          fx[u] += (dx / len) * force;
          fy[u] += (dy / len) * force;
        }
        // 向心重力，防止散开
        fx[u] -= nu.x * 0.002 * cooling;
        fy[u] -= nu.y * 0.002 * cooling;
      }
      // 小规模斥力，避免节点重叠
      if (n <= 200) {
        for (let i = 0; i < n; i++) {
          for (let j = i + 1; j < n; j++) {
            let dx = nodes[i].x - nodes[j].x;
            let dy = nodes[i].y - nodes[j].y;
            let len2 = dx * dx + dy * dy;
            if (len2 < 1) { dx = (rand() - 0.5) * 0.1; dy = (rand() - 0.5) * 0.1; len2 = dx * dx + dy * dy + 1e-6; }
            const len = Math.sqrt(len2);
            const rep = 900 / len2 * cooling;
            fx[i] += (dx / len) * rep; fy[i] += (dy / len) * rep;
            fx[j] -= (dx / len) * rep; fy[j] -= (dy / len) * rep;
          }
        }
      }
      for (const i of free) {
        nodes[i].x += Math.max(-14, Math.min(14, fx[i]));
        nodes[i].y += Math.max(-14, Math.min(14, fy[i]));
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 二叉堆 + Dijkstra（正整数费用；blockedRid 表示被封闭的实体路段）       */
  /* ------------------------------------------------------------------ */
  class MinHeap {
    constructor() { this.d = []; this.v = []; }
    get size() { return this.d.length; }
    _less(da, va, db, vb) { return da < db || (da === db && va < vb); }
    _swap(i, j) {
      const td = this.d[i]; this.d[i] = this.d[j]; this.d[j] = td;
      const tv = this.v[i]; this.v[i] = this.v[j]; this.v[j] = tv;
    }
    push(d, v) {
      this.d.push(d); this.v.push(v);
      let i = this.d.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (this._less(this.d[i], this.v[i], this.d[p], this.v[p])) { this._swap(i, p); i = p; }
        else break;
      }
    }
    peek() { return [this.d[0], this.v[0]]; }
    pop() {
      const rd = this.d[0];
      const rv = this.v[0];
      const ld = this.d.pop();
      const lv = this.v.pop();
      if (this.d.length > 0) {
        this.d[0] = ld; this.v[0] = lv;
        let i = 0;
        const n = this.d.length;
        for (;;) {
          const l = (i * 2) + 1;
          const r = l + 1;
          let b = i;
          if (l < n && this._less(this.d[l], this.v[l], this.d[b], this.v[b])) b = l;
          if (r < n && this._less(this.d[r], this.v[r], this.d[b], this.v[b])) b = r;
          if (b === i) break;
          this._swap(i, b);
          i = b;
        }
      }
      return [rd, rv];
    }
  }

  function dijkstra(model, src, blockedRid) {
    const n = model.nodes.length;
    const dist = new Float64Array(n).fill(Infinity);
    const order = [];
    const heap = new MinHeap();
    dist[src] = 0;
    heap.push(0, src);
    while (heap.size > 0) {
      const [d, u] = heap.pop();
      if (d !== dist[u]) continue;
      order.push(u);
      const au = model.adj[u];
      for (let i = 0; i < au.length; i++) {
        const e = au[i];
        if (e.rid === blockedRid) continue;
        const nd = d + e.w;
        if (nd < dist[e.to]) {
          dist[e.to] = nd;
          heap.push(nd, e.to);
        }
      }
    }
    return { dist, order };
  }

  /* ------------------------------------------------------------------ */
  /* 字典序最短路：先用 ds/dt 筛出“位于某条最短 S-T 路上”的紧边，            */
  /* 再从起点每步选编号最小的可用紧边（首元素决定字典序，局部贪心正确）。     */
  /* ------------------------------------------------------------------ */
  function roadView(model, road) {
    return {
      rid: road.rid,
      id: road.id,
      a: road.a,
      b: road.b,
      aId: model.nodes[road.a].id,
      bId: model.nodes[road.b].id,
      cost: road.cost,
    };
  }

  function lexShortest(model, sIdx, tIdx, blockedRid, ds, dt) {
    const D = ds[tIdx];
    if (!Number.isFinite(D)) return { reachable: false, cost: null, rids: [], verts: [], roadIds: [], nodeIds: [], segments: [] };

    const rids = [];
    const verts = [sIdx];
    let u = sIdx;
    const guard = model.nodes.length + 4;

    for (let step = 0; step < guard; step++) {
      if (u === tIdx) break;
      let bestRid = -1;
      let bestTo = -1;
      let bestId = null;
      const au = model.adj[u];
      for (let i = 0; i < au.length; i++) {
        const e = au[i];
        if (e.rid === blockedRid) continue;
        const v = e.to;
        if (!Number.isFinite(dt[v])) continue;
        if (ds[u] + e.w + dt[v] !== D) continue; // 不在任何最短 S-T 路上
        const road = model.roads[e.rid];
        if (bestRid === -1 || idCompare(road.id, bestId) < 0 ||
          (idCompare(road.id, bestId) === 0 && e.rid < bestRid)) {
          bestRid = e.rid;
          bestTo = v;
          bestId = road.id;
        }
      }
      if (bestRid === -1) {
        // 理论上不会发生：最短路上的下一条边一定满足紧边等式
        return { reachable: false, cost: null, rids: [], verts: [], roadIds: [], nodeIds: [], segments: [] };
      }
      rids.push(bestRid);
      verts.push(bestTo);
      u = bestTo;
    }
    if (u !== tIdx) {
      throw new EngineError('字典序基线选择异常：路径未能到达终点（可能存在环）', 'LEX_LOOP');
    }
    return {
      reachable: true,
      cost: D,
      rids,
      verts,
      roadIds: rids.map((rid) => model.roads[rid].id),
      nodeIds: verts.map((v) => model.nodes[v].id),
      segments: rids.map((rid) => roadView(model, model.roads[rid])),
    };
  }

  /* ------------------------------------------------------------------ */
  /* 最短路径树挂接：返回 att[x] = x 沿树走向根的链上遇到的第一个基线顶点序号  */
  /* ------------------------------------------------------------------ */
  function buildAttach(model, dist, order, baseVerts, posOnPath, toward) {
    const n = model.nodes.length;
    const k = baseVerts.length - 1;
    const parent = new Int32Array(n).fill(-1);
    const att = new Int32Array(n).fill(-1);

    // 强制基线本身成为树的一条根链（基线是最短路，其每条前缀/后缀也最短）
    if (toward === 's') {
      for (let j = 1; j <= k; j++) parent[baseVerts[j]] = baseVerts[j - 1];
    } else {
      for (let j = 0; j < k; j++) parent[baseVerts[j]] = baseVerts[j + 1];
    }
    for (let j = 0; j <= k; j++) att[baseVerts[j]] = j;

    for (const v of order) {
      if (posOnPath[v] !== -1) continue; // 基线顶点已固定
      let bestRid = -1;
      let bestTo = -1;
      let bestId = null;
      const au = model.adj[v];
      for (let i = 0; i < au.length; i++) {
        const e = au[i];
        if (!Number.isFinite(dist[e.to])) continue;
        if (dist[e.to] + e.w !== dist[v]) continue; // 紧边
        const road = model.roads[e.rid];
        if (bestRid === -1 || idCompare(road.id, bestId) < 0 ||
          (idCompare(road.id, bestId) === 0 && e.rid < bestRid)) {
          bestRid = e.rid; bestTo = e.to; bestId = road.id;
        }
      }
      if (bestRid === -1) continue;
      parent[v] = bestTo;
      att[v] = att[bestTo]; // 父节点距离严格更小，必已处理
    }
    return att;
  }

  /* ------------------------------------------------------------------ */
  /* 主分析：基线 + 整张单封费用表                                         */
  /* ------------------------------------------------------------------ */
  function analyzeModel(model, opts) {
    opts = opts || {};
    const tStart = now();
    const sIdx = opts.startId !== undefined && opts.startId !== null
      ? resolveNodeIndex(model.nodeById, model.nodeByKey, opts.startId) : model.startIdx;
    const tIdx = opts.endId !== undefined && opts.endId !== null
      ? resolveNodeIndex(model.nodeById, model.nodeByKey, opts.endId) : model.endIdx;
    if (sIdx === undefined) throw new EngineError(`起点 “${String(opts.startId)}” 不在 nodes 中`, 'BAD_START');
    if (tIdx === undefined) throw new EngineError(`终点 “${String(opts.endId)}” 不在 nodes 中`, 'BAD_END');

    const meta = {
      nodeCount: model.nodes.length,
      roadCount: model.roads.length,
      normalizeMs: Math.round((model.normalizeMs || 0) * 100) / 100,
    };

    if (sIdx === tIdx) {
      meta.analyzeMs = 0;
      meta.totalMs = Math.round((now() - tStart) * 100) / 100;
      return {
        ok: true, reachable: true, sameEndpoint: true,
        startId: model.nodes[sIdx].id, endId: model.nodes[tIdx].id,
        sIdx, tIdx,
        baseline: { reachable: true, cost: 0, rids: [], verts: [sIdx], roadIds: [], nodeIds: [model.nodes[sIdx].id], segments: [] },
        rows: [], unreachableCount: 0, candidateCount: 0,
        duplicateRoadIds: model.duplicateRoadIds || [],
        missingXY: model.missingXY || 0,
        meta,
      };
    }

    const tDijk = now();
    const ds = dijkstra(model, sIdx, -1);
    const dt = dijkstra(model, tIdx, -1);
    meta.dijkstraMs = Math.round((now() - tDijk) * 100) / 100;

    const tBase = now();
    const baseline = lexShortest(model, sIdx, tIdx, -1, ds.dist, dt.dist);
    meta.baselineMs = Math.round((now() - tBase) * 100) / 100;

    if (!baseline.reachable) {
      meta.analyzeMs = Math.round((now() - tStart) * 100) / 100;
      meta.totalMs = meta.normalizeMs + meta.analyzeMs;
      return {
        ok: true, reachable: false, sameEndpoint: false,
        startId: model.nodes[sIdx].id, endId: model.nodes[tIdx].id,
        sIdx, tIdx, baseline: null, rows: [], unreachableCount: 0, candidateCount: 0,
        duplicateRoadIds: model.duplicateRoadIds || [],
        missingXY: model.missingXY || 0,
        meta,
      };
    }

    const k = baseline.rids.length;
    const posOnPath = new Int32Array(model.nodes.length).fill(-1);
    for (let j = 0; j <= k; j++) posOnPath[baseline.verts[j]] = j;
    const isBaselineRoad = new Uint8Array(model.roads.length);
    for (const rid of baseline.rids) isBaselineRoad[rid] = 1;

    const tTable = now();
    const attS = buildAttach(model, ds.dist, ds.order, baseline.verts, posOnPath, 's');
    const attT = buildAttach(model, dt.dist, dt.order, baseline.verts, posOnPath, 't');

    // 每个候选绕行（非基线路段的每个方向）覆盖基线边区间 [L+1, R]，值为 ds[u]+w+dt[v]
    const buckets = new Array(k + 2);
    for (let i = 0; i <= k + 1; i++) buckets[i] = [];
    let candidateCount = 0;
    const addCandidate = (u, v, w) => {
      const L = attS[u];
      const R = attT[v];
      if (L < 0 || R < 0 || L >= R) return;
      const du = ds.dist[u];
      const dv = dt.dist[v];
      if (!Number.isFinite(du) || !Number.isFinite(dv)) return;
      const value = du + w + dv;
      buckets[L + 1].push([value, R]);
      candidateCount++;
    };
    for (const road of model.roads) {
      if (isBaselineRoad[road.rid]) continue; // 基线实体边本身不能当绕行桥
      addCandidate(road.a, road.b, road.cost);
      addCandidate(road.b, road.a, road.cost);
    }

    // 扫描线：位置 i（封闭第 i 条基线边，i=1..k）取所有 l<=i<=r 候选的最小值
    const heap = new MinHeap();
    const tableCost = new Array(k).fill(null);
    for (let i = 1; i <= k; i++) {
      const evs = buckets[i];
      for (let i2 = 0; i2 < evs.length; i2++) heap.push(evs[i2][0], evs[i2][1]);
      while (heap.size > 0 && heap.peek()[1] < i) heap.pop();
      if (heap.size > 0) tableCost[i - 1] = heap.peek()[0];
    }
    meta.tableMs = Math.round((now() - tTable) * 100) / 100;

    const rows = new Array(k);
    let unreachableCount = 0;
    for (let j = 0; j < k; j++) {
      const rid = baseline.rids[j];
      const road = model.roads[rid];
      const cost = tableCost[j];
      const reachable = cost !== null;
      if (!reachable) unreachableCount++;
      rows[j] = {
        pos: j, // 从起点起的基线序号（0 基）
        closureRid: rid,
        closureId: road.id,
        closure: roadView(model, road),
        cost: reachable ? cost : null,
        reachable,
        delta: reachable ? cost - baseline.cost : null,
      };
    }

    meta.analyzeMs = Math.round((now() - tStart) * 100) / 100;
    meta.totalMs = Math.round((meta.normalizeMs + meta.analyzeMs) * 100) / 100;

    return {
      ok: true,
      reachable: true,
      sameEndpoint: false,
      startId: model.nodes[sIdx].id,
      endId: model.nodes[tIdx].id,
      sIdx,
      tIdx,
      baseline: {
        reachable: true,
        cost: baseline.cost,
        rids: baseline.rids,
        verts: baseline.verts,
        roadIds: baseline.roadIds,
        nodeIds: baseline.nodeIds,
        segments: baseline.segments,
        arcs: baseline.segments, // 别名，便于自动化读取
      },
      rows,
      unreachableCount,
      candidateCount,
      duplicateRoadIds: model.duplicateRoadIds || [],
      missingXY: model.missingXY || 0,
      meta,
    };
  }

  function analyze(raw, opts) {
    const model = normalizeGraph(raw);
    return analyzeModel(model, opts);
  }

  /* ------------------------------------------------------------------ */
  /* 点选一行：封闭 closureRid 后，按同一规则求改道线路并对齐离开/回接      */
  /* ------------------------------------------------------------------ */
  function computeDetour(model, analysis, closureRid) {
    const t0 = now();
    if (!analysis || !analysis.reachable || !analysis.baseline) {
      return { reachable: false, closureRid, cost: null, rids: [], roadIds: [], nodeIds: [], edges: [], leave: null, rejoin: null, ms: 0 };
    }
    const sIdx = analysis.sIdx;
    const tIdx = analysis.tIdx;
    const ds = dijkstra(model, sIdx, closureRid);
    const dt = dijkstra(model, tIdx, closureRid);
    const path = lexShortest(model, sIdx, tIdx, closureRid, ds.dist, dt.dist);
    const ms = Math.round((now() - t0) * 100) / 100;

    if (!path.reachable) {
      return {
        reachable: false,
        closureRid,
        cost: null,
        rids: [], roadIds: [], nodeIds: [], edges: [],
        leave: null, rejoin: null,
        ms,
      };
    }

    const baseRids = analysis.baseline.rids;
    const baseVerts = analysis.baseline.verts;
    const k = baseRids.length;
    const h = path.rids.length;

    // 与基线的连续前缀 / 连续后缀按“实体路段内部编号”对齐
    let prefix = 0;
    const maxPrefix = Math.min(k, h);
    while (prefix < maxPrefix && path.rids[prefix] === baseRids[prefix]) prefix++;
    let suffix = 0;
    while (suffix < k && suffix < h &&
      path.rids[h - 1 - suffix] === baseRids[k - 1 - suffix]) suffix++;

    const leaveVert = baseVerts[prefix];
    const rejoinVert = baseVerts[k - suffix];
    const toPoint = (vertIdx, baselinePos) => {
      const nd = model.nodes[vertIdx];
      return { baselinePos, nodeIdx: vertIdx, nodeId: nd.id, x: nd.x, y: nd.y };
    };

    const baseRidSet = new Set(baseRids);
    const edges = path.rids.map((rid, seq) => {
      const rv = roadView(model, model.roads[rid]);
      let part;
      if (seq < prefix) part = 'prefix';
      else if (seq >= h - suffix) part = 'suffix';
      else part = 'middle';
      return {
        seq: seq + 1,
        rid,
        id: rv.id,
        aId: rv.aId,
        bId: rv.bId,
        cost: rv.cost,
        onBaseline: baseRidSet.has(rid),
        part, // prefix=沿用基线段（离开前）, suffix=沿用基线段（回接后）, middle=实际改道段
      };
    });

    return {
      reachable: true,
      closureRid,
      cost: path.cost,
      rids: path.rids,
      roadIds: path.roadIds,
      nodeIds: path.nodeIds,
      verts: path.verts,
      edges,
      prefixCount: prefix,
      suffixCount: suffix,
      leave: toPoint(leaveVert, prefix),
      rejoin: toPoint(rejoinVert, k - suffix),
      ms,
    };
  }

  return {
    LIMITS,
    EngineError,
    idCompare,
    normalizeGraph,
    analyze,
    analyzeModel,
    dijkstra,
    lexShortest,
    computeDetour,
    now,
  };
});
