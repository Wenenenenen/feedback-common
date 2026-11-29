/*
 * solver.js — 纸质漏印模板加桥：节点加权 Steiner 树精确求解器（无外部依赖）
 *
 * 问题：网格中保留纸(#)必须全部经四邻接连到外框；禁填孔(.)不可填回；
 *       可填格(数字/改价)可填回，每格代价只计一次，求全局最小增补代价。
 *
 * 算法：网格收缩为图后，终端（外框 + 至多 9 个纸岛，共 ≤10）上的
 *       节点加权 Dreyfus-Wagner 动态规划：
 *         dp[S][v] = 连接终端集合 S 且包含节点 v 的最小权树
 *       合并： dp[S][v] = min_{T⊂S} dp[T][v] + dp[S\T][v] - w(v)
 *       扩展： 以 dp 为初值做节点加权 Dijkstra（走边到 u 再加权 w(u)）
 *       平局： 增补位图按行序字典序（0 优先），用分块 BigInt 位权多轮冻结求解。
 */
(function (global, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof globalThis !== 'undefined') globalThis.StencilSolver = api;
  if (typeof global !== 'undefined') global.StencilSolver = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PAPER = 1, BLOCKED = 0, FILL = 2;

  // 位图字典序：位 g 对应行序第 g 个可填格（g 越小越靠左），0 优先。
  // 找最低的不同位（最早出现差异的格）：该位为 0 的一方字典序更小。
  // null 表示未到达，视为无穷大。
  function lexLess(a, b) {
    if (b === null) return a !== null;
    if (a === null) return false;
    const diff = a ^ b;
    if (diff === 0n) return false;
    const lowest = diff & -diff; // 最低置位
    return (a & lowest) === 0n;
  }

  // ---------- 输入解析 ----------

  function parseInput(data) {
    if (typeof data === 'string') {
      data = JSON.parse(data);
    }
    if (!data || !Array.isArray(data.rows) || data.rows.length === 0) {
      throw new Error('输入缺少 rows 字符串数组');
    }
    const rows = data.rows.map((r) => String(r));
    const H = rows.length;
    const W = rows[0].length;
    if (H > 128 || W > 128) throw new Error('网格不得超过 128×128');
    if (!rows.every((r) => r.length === W)) throw new Error('各行必须等宽');

    const cellType = new Uint8Array(H * W);
    const fillCost = new Int32Array(H * W);
    const fillIndex = new Int32Array(H * W).fill(-1);
    const fills = [];

    for (let r = 0; r < H; r++) {
      const line = rows[r];
      for (let c = 0; c < W; c++) {
        const ch = line[c];
        const idx = r * W + c;
        if (ch === '#') {
          cellType[idx] = PAPER;
        } else if (ch === '.') {
          cellType[idx] = BLOCKED;
        } else if (ch >= '0' && ch <= '9') {
          cellType[idx] = FILL;
          fillCost[idx] = ch.charCodeAt(0) - 48;
          fillIndex[idx] = fills.length;
          fills.push({ r, c, cost: fillCost[idx] });
        } else {
          throw new Error(`第 ${r + 1} 行第 ${c + 1} 列含非法字符 "${ch}"（仅支持 # . 0-9）`);
        }
      }
    }
    if (fills.length > 3072) throw new Error('可填格数量超过 3072');

    // 坐标改价：支持 [r,c,cost] / {r,c,cost} / {row,col,cost} 等写法
    const ovRaw = data.改价 ?? data.priceOverrides ?? data.costOverrides ?? data.overrides ?? data.costs;
    if (ovRaw != null) {
      if (!Array.isArray(ovRaw)) throw new Error('改价记录必须是数组');
      for (const item of ovRaw) {
        let r, c, cost;
        if (Array.isArray(item)) {
          [r, c, cost] = item;
        } else if (item && typeof item === 'object') {
          r = item.r ?? item.row ?? item.x;
          c = item.c ?? item.col ?? item.y;
          cost = item.cost ?? item.代价 ?? item.price ?? item.v;
        }
        if (!Number.isInteger(r) || !Number.isInteger(c) || !Number.isInteger(cost)) {
          throw new Error('改价记录格式应为 [行, 列, 代价] 或 {r,c,cost}');
        }
        if (r < 0 || r >= H || c < 0 || c >= W) throw new Error(`改价坐标 (${r},${c}) 超出网格`);
        const idx = r * W + c;
        if (cellType[idx] !== FILL) throw new Error(`改价坐标 (${r},${c}) 不是可填格`);
        if (cost < 1 || cost > 255) throw new Error(`代价必须为 1..255 的整数，收到 ${cost}`);
        fillCost[idx] = cost;
        fills[fillIndex[idx]].cost = cost;
      }
    }
    // 数字 0 的内联代价不符合 1..255 约定
    for (const f of fills) {
      if (f.cost < 1 || f.cost > 255) {
        throw new Error(`可填格 (${f.r},${f.c}) 代价 ${f.cost} 不在 1..255`);
      }
    }

    return makeModel(H, W, cellType, fillCost, fillIndex, fills);
  }

  // 由编辑器状态构造模型（costs/disabled 已修改）
  function makeModel(H, W, cellType, fillCost, fillIndex, fills) {
    const signatureParts = [H, W, ''];
    for (let r = 0; r < H; r++) {
      let s = '';
      for (let c = 0; c < W; c++) s += cellType[r * W + c] === PAPER ? '#' : '.';
      signatureParts[2] += s;
    }
    const costSig = fills.map((f) => `${f.r},${f.c}:${fillCost[f.r * W + f.c]}`).join('|');
    const signature = JSON.stringify([H, W, signatureParts[2], costSig]);
    return { H, W, cellType, fillCost, fillIndex, fills, signature };
  }

  // ---------- 图收缩 ----------
  //
  // 节点：每个保留纸四邻连通块一个节点（权 0）；每个启用的可填格一个节点（权=代价）；
  //       虚拟外框节点 V（权 0），与所有接边框的纸块及边框可填格相连。
  // 边：  原网格四邻接关系（禁填/禁用格不存在于图中）。

  function buildGraph(model, disabled) {
    const { H, W, cellType, fillCost, fillIndex } = model;
    const N0 = H * W;
    const compOfCell = new Int32Array(N0).fill(-1);
    const comps = []; // {cells:[], frame:bool}
    const stack = [];

    for (let s = 0; s < N0; s++) {
      if (cellType[s] !== PAPER || compOfCell[s] !== -1) continue;
      const id = comps.length;
      const cells = [];
      let frame = false;
      compOfCell[s] = id;
      stack.push(s);
      while (stack.length) {
        const x = stack.pop();
        cells.push(x);
        const r = (x / W) | 0, c = x % W;
        if (r === 0 || c === 0 || r === H - 1 || c === W - 1) frame = true;
        if (r > 0) { const y = x - W; if (cellType[y] === PAPER && compOfCell[y] === -1) { compOfCell[y] = id; stack.push(y); } }
        if (r < H - 1) { const y = x + W; if (cellType[y] === PAPER && compOfCell[y] === -1) { compOfCell[y] = id; stack.push(y); } }
        if (c > 0) { const y = x - 1; if (cellType[y] === PAPER && compOfCell[y] === -1) { compOfCell[y] = id; stack.push(y); } }
        if (c < W - 1) { const y = x + 1; if (cellType[y] === PAPER && compOfCell[y] === -1) { compOfCell[y] = id; stack.push(y); } }
      }
      comps.push({ cells, frame });
    }

    const islandCompIds = [];
    const frameCompIds = [];
    comps.forEach((cp, id) => (cp.frame ? frameCompIds.push(id) : islandCompIds.push(id)));
    if (islandCompIds.length > 9) throw new Error('离框纸岛数量超过 9');

    // 节点编号：纸块 0..C-1，可填格 C..C+F-1，虚拟外框 V = 末位
    const C = comps.length;
    const enabledFills = [];
    const fillNodeOfCell = new Int32Array(N0).fill(-1);
    for (const f of model.fills) {
      const idx = f.r * W + f.c;
      if (disabled && disabled.has(idx)) continue;
      fillNodeOfCell[idx] = C + enabledFills.length;
      enabledFills.push({ cell: idx, r: f.r, c: f.c, cost: fillCost[idx] });
    }
    const F = enabledFills.length;
    const V = C + F;
    const N = V + 1;

    const weight = new Int32Array(N);
    for (let i = 0; i < F; i++) weight[C + i] = enabledFills[i].cost;
    const cellOfNode = new Int32Array(N).fill(-1);
    for (let i = 0; i < F; i++) cellOfNode[C + i] = enabledFills[i].cell;

    const adj = Array.from({ length: N }, () => []);
    const edgeSet = new Set();
    const addEdge = (a, b) => {
      const key = a < b ? a + ',' + b : b + ',' + a;
      if (edgeSet.has(key)) return;
      edgeSet.add(key);
      adj[a].push(b); adj[b].push(a);
    };
    const nodeAt = (idx) => {
      const t = cellType[idx];
      if (t === PAPER) return compOfCell[idx];
      if (t === FILL) return fillNodeOfCell[idx]; // 禁用时为 -1
      return -1;
    };
    for (let r = 0; r < H; r++) {
      for (let c = 0; c < W; c++) {
        const idx = r * W + c;
        const a = nodeAt(idx);
        if (a < 0) continue;
        if (c < W - 1) { const b = nodeAt(idx + 1); if (b >= 0 && a !== b) addEdge(a, b); }
        if (r < H - 1) { const b = nodeAt(idx + W); if (b >= 0 && a !== b) addEdge(a, b); }
        if ((r === 0 || c === 0 || r === H - 1 || c === W - 1) && cellType[idx] === FILL) {
          addEdge(a, V); // 边框可填格直接接外框
        }
      }
    }
    for (const id of frameCompIds) addEdge(id, V);

    // 终端：外框 V + 每个离框岛的纸块节点
    const terminals = [V, ...islandCompIds];
    const islandTerminalIndex = islandCompIds.map((_, i) => i + 1);

    // 全填可达性：从外框 BFS，接不到的岛即“即使全填也无法接框”
    const reachable = new Uint8Array(N);
    {
      const q = [V];
      reachable[V] = 1;
      for (let head = 0; head < q.length; head++) {
        for (const u of adj[q[head]]) if (!reachable[u]) { reachable[u] = 1; q.push(u); }
      }
    }
    const impossibleIslands = [];
    const solvableTerminals = [V];
    islandCompIds.forEach((compId, i) => {
      if (reachable[compId]) solvableTerminals.push(compId);
      else impossibleIslands.push({ island: i + 1, compId, anchorCell: comps[compId].cells[0] });
    });

    return {
      H, W, cellType, comps, compOfCell, islandCompIds, frameCompIds,
      enabledFills, fillNodeOfCell, cellOfNode, weight, adj, N, V,
      terminals, solvableTerminals, impossibleIslands,
    };
  }

  // ---------- 二叉堆（数值代价） ----------

  function makeHeap() {
    const hc = []; // cost
    const hn = []; // node
    const hp = []; // penalty bigint
    return {
      size: 0,
      push(cost, node, pen) {
        let i = hc.length;
        hc.push(cost); hn.push(node); hp.push(pen);
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (hc[p] < cost || (hc[p] === cost && !lexLess(pen, hp[p]))) break;
          [hc[p], hc[i]] = [hc[i], hc[p]];
          [hn[p], hn[i]] = [hn[i], hn[p]];
          [hp[p], hp[i]] = [hp[i], hp[p]];
          i = p;
        }
        this.size++;
      },
      pop() {
        const cost = hc[0], node = hn[0], pen = hp[0];
        this.size--;
        const lc = hc.pop(), ln = hn.pop(), lp = hp.pop();
        if (hc.length) {
          hc[0] = lc; hn[0] = ln; hp[0] = lp;
          let i = 0;
          for (;;) {
            const l = i * 2 + 1, r = l + 1;
            let m = i;
            if (l < hc.length && (hc[l] < hc[m] || (hc[l] === hc[m] && lexLess(hp[l], hp[m])))) m = l;
            if (r < hc.length && (hc[r] < hc[m] || (hc[r] === hc[m] && lexLess(hp[r], hp[m])))) m = r;
            if (m === i) break;
            [hc[m], hc[i]] = [hc[i], hc[m]];
            [hn[m], hn[i]] = [hn[i], hn[m]];
            [hp[m], hp[i]] = [hp[i], hp[m]];
            i = m;
          }
        }
        return [cost, node, pen];
      },
    };
  }

  // ---------- 纯数值二叉堆 ----------

  function makeNumHeap() {
    const hc = [], hn = [];
    return {
      size: 0,
      push(cost, node) {
        let i = hc.length;
        hc.push(cost); hn.push(node);
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (hc[p] <= hc[i]) break;
          [hc[p], hc[i]] = [hc[i], hc[p]];
          [hn[p], hn[i]] = [hn[i], hn[p]];
          i = p;
        }
        this.size++;
      },
      pop() {
        const cost = hc[0], node = hn[0];
        this.size--;
        const lc = hc.pop(), ln = hn.pop();
        if (hc.length) {
          hc[0] = lc; hn[0] = ln;
          let i = 0;
          for (;;) {
            const l = i * 2 + 1, r = l + 1;
            let m = i;
            if (l < hc.length && hc[l] < hc[m]) m = l;
            if (r < hc.length && hc[r] < hc[m]) m = r;
            if (m === i) break;
            [hc[m], hc[i]] = [hc[i], hc[m]];
            [hn[m], hn[i]] = [hn[i], hn[m]];
            i = m;
          }
        }
        return [cost, node];
      },
    };
  }

  // ---------- 纯数值 Dreyfus-Wagner：求每个 (mask,v) 的最优整数代价界 ----------

  function dwNumeric(graph, termNodes, forbidden) {
    const { N, adj, weight } = graph;
    const K = termNodes.length;
    const masks = 1 << K;
    const Q = masks * N;
    const cost = new Float64Array(Q).fill(Infinity);
    const idx = (s, v) => s * N + v;

    for (let t = 0; t < K; t++) cost[idx(1 << t, termNodes[t])] = weight[termNodes[t]];

    for (let s = 1; s < masks; s++) {
      if ((s & (s - 1)) !== 0) {
        for (let v = 0; v < N; v++) {
          if (forbidden.has(v)) continue;
          let sub = (s - 1) & s;
          while (sub) {
            const other = s ^ sub;
            if (sub < other) {
              const ia = idx(sub, v), ib = idx(other, v);
              if (cost[ia] !== Infinity && cost[ib] !== Infinity) {
                const c = cost[ia] + cost[ib] - weight[v];
                if (c < cost[idx(s, v)]) cost[idx(s, v)] = c;
              }
            }
            sub = (sub - 1) & s;
          }
        }
      }
      // 数值 Dijkstra（二叉堆 + 懒删除）
      const dist = new Float64Array(N);
      const heap = makeNumHeap();
      for (let v = 0; v < N; v++) {
        dist[v] = cost[idx(s, v)];
        if (dist[v] !== Infinity) heap.push(dist[v], v);
      }
      while (heap.size) {
        const [dc, v] = heap.pop();
        if (dc > dist[v]) continue;
        for (const u of adj[v]) {
          if (forbidden.has(u)) continue;
          const nd = dc + weight[u];
          if (nd < dist[u]) {
            dist[u] = nd;
            cost[idx(s, u)] = nd;
            heap.push(nd, u);
          }
        }
      }
    }
    return cost;
  }

  // ---------- 一轮词法 Dreyfus-Wagner（给定禁用集、位权窗口、数值代价界） ----------
  // 仅在整数代价等于数值界的状态上保留位图，BigInt 运算被限制在最优前沿。

  function dwRun(graph, termNodes, forbidden, bitPen, onProgress, passLabel, bound) {
    const { N, adj, weight, V } = graph;
    const K = termNodes.length;
    const masks = 1 << K;
    const Q = masks * N;
    const cost = new Float64Array(Q).fill(Infinity);
    const pen = new Array(Q).fill(null);
    const prevType = new Int8Array(Q).fill(-1); // 0 种子, 1 合并, 2 边扩展
    const prevNode = new Int32Array(Q).fill(-1);
    const prevSub = new Int32Array(Q).fill(-1);

    const idx = (s, v) => s * N + v;
    const better = (s, v, c, p, type, pn, ps) => {
      const i = idx(s, v);
      if (c < cost[i] || (c === cost[i] && (cost[i] === Infinity || lexLess(p, pen[i])))) {
        cost[i] = c; pen[i] = p; prevType[i] = type; prevNode[i] = pn; prevSub[i] = ps;
        return true;
      }
      return false;
    };

    // 单终端种子（终端节点权 0，必在数值界上）
    for (let t = 0; t < K; t++) {
      const s = 1 << t, v = termNodes[t];
      better(s, v, weight[v], bitPen[v], 0, -1, -1);
    }

    for (let s = 1; s < masks; s++) {
      if ((s & (s - 1)) === 0) {
        dijkstra(s);
        continue;
      }
      // 合并阶段：只枚举 sub < s^sub，每对一次；用数值界剪枝
      for (let v = 0; v < N; v++) {
        if (forbidden.has(v)) continue;
        let sub = (s - 1) & s;
        while (sub) {
          const other = s ^ sub;
          if (sub < other) {
            const ia = idx(sub, v), ib = idx(other, v);
            if (cost[ia] !== Infinity && cost[ib] !== Infinity) {
              const c = cost[ia] + cost[ib] - weight[v];
              if (c > bound[idx(s, v)]) { sub = (sub - 1) & s; continue; } // 非最优代价，剪枝
              const iCur = idx(s, v);
              if (c < cost[iCur] || (c === cost[iCur] && lexLess(pen[ia] | pen[ib], pen[iCur]))) {
                better(s, v, c, pen[ia] | pen[ib], 1, -1, sub);
              }
            }
          }
          sub = (sub - 1) & s;
        }
      }
      dijkstra(s);
      if (onProgress) onProgress({ pass: passLabel, mask: s, masks });
    }

    function dijkstra(s) {
      const heap = makeHeap();
      for (let v = 0; v < N; v++) {
        const i = idx(s, v);
        if (cost[i] !== Infinity) heap.push(cost[i], v, pen[i]);
      }
      while (heap.size) {
        const [dc, v, dp] = heap.pop();
        const i = idx(s, v);
        // 堆项有效条件：代价不劣于当前状态，且同代价时惩罚不更差（相等也允许扩展）
        if (dc > cost[i] || (dc === cost[i] && lexLess(pen[i], dp))) continue;
        for (const u of adj[v]) {
          if (forbidden.has(u)) continue;
          const j = idx(s, u);
          const nc = dc + weight[u];
          if (nc > bound[j]) continue; // 超出该状态最优整数代价，不可能进最终解
          if (nc > cost[j]) continue;
          const np = dp | bitPen[u];
          if (nc === cost[j] && !lexLess(np, pen[j])) continue;
          cost[j] = nc; pen[j] = np;
          prevType[j] = 2; prevNode[j] = v; prevSub[j] = -1;
          heap.push(nc, u, np);
        }
      }
    }

    // 选最优根节点
    const full = masks - 1;
    let root = -1;
    for (let v = 0; v < N; v++) {
      const i = idx(full, v);
      if (cost[i] === Infinity) continue;
      if (root < 0 || cost[i] < cost[idx(full, root)] ||
        (cost[i] === cost[idx(full, root)] && lexLess(pen[i], pen[idx(full, root)]))) root = v;
    }
    if (root < 0) return { feasible: false };

    // 回溯重建树
    const treeNodes = new Set();
    const seen = new Uint8Array(Q);
    const st = [[full, root]];
    while (st.length) {
      const [m, v] = st.pop();
      const i = idx(m, v);
      if (seen[i]) continue;
      seen[i] = 1;
      treeNodes.add(v);
      const ty = prevType[i];
      if (ty === 1) {
        const sub = prevSub[i];
        st.push([sub, v], [m ^ sub, v]);
      } else if (ty === 2) {
        st.push([m, prevNode[i]]);
      }
    }
    return { feasible: true, cost: cost[idx(full, root)], penalty: pen[idx(full, root)], treeNodes };
  }

  // ---------- 主求解入口（分块字典序） ----------

  function solve(model, opts = {}) {
    const disabled = opts.disabled instanceof Set ? opts.disabled : new Set(opts.disabled || []);
    const graph = buildGraph(model, disabled);
    const { N, V, weight, cellOfNode, enabledFills, comps } = graph;

    const base = {
      modelSignature: model.signature,
      graph,
      solvable: graph.impossibleIslands.length === 0,
      impossibleIslands: graph.impossibleIslands.map((x) => ({
        island: x.island, r: model.cellType ? (x.anchorCell / model.W) | 0 : 0,
        c: x.anchorCell % model.W, cell: x.anchorCell,
      })),
      totalCost: 0, added: [], addedCells: [], treeNodes: [], islandPaths: [],
    };
    if (graph.solvableTerminals.length === 1) return finish(base, graph, model, new Set());

    const termNodes = graph.solvableTerminals;
    const F = enabledFills.length;

    // 分块策略：单轮全宽最快（省去重复 DP），仅在状态总量逼近上限时退化为分块控内存。
    // 实测 K=10、N≈3083 单轮约 450MB 堆、8 秒内；Q 更小则一律单轮。
    const K = termNodes.length;
    const Q = (1 << K) * N;
    let chunk = opts.chunkSize || (Q <= 3300000 ? F : 1024);
    if (chunk > F) chunk = F;

    // 数值代价界只取决于图、终端与禁用集；禁用集随分块增长，故每轮重算一次（纯数值，很快）。
    const forbidden = new Set(); // 冻结为 0 的图节点
    let lastTree = null, lastCost = 0;
    const passes = Math.ceil(F / chunk);

    for (let lo = 0, pass = 0; lo < F; lo += chunk, pass++) {
      const hi = Math.min(lo + chunk, F);
      const bound = dwNumeric(graph, termNodes, forbidden);
      // 局部位权：本窗口内第 g 格占第 g-lo 位。更早块的决策已冻结（0 被显式禁用、
      // 1 由不变量隐式保持），本轮惩罚只需表达窗口内的行序，比较器按最低不同位判 0 优先。
      const penalties = new Array(N).fill(0n);
      for (let g = lo; g < hi; g++) {
        const node = C_(graph) + g;
        penalties[node] = 1n << BigInt(g - lo);
      }
      const run = dwRun(graph, termNodes, forbidden, penalties, opts.onProgress, `${pass + 1}/${passes}`, bound);
      if (!run.feasible) {
        // 理论上不可达：可达性已预检，此处防御
        base.solvable = false;
        return finish(base, graph, model, lastTree || new Set());
      }
      lastCost = run.cost;
      lastTree = run.treeNodes;
      // 本块中未入选的可填格冻结为 0（入选位由不变量隐式保持）
      for (let g = lo; g < hi; g++) {
        const node = C_(graph) + g;
        if (!run.treeNodes.has(node)) forbidden.add(node);
      }
    }
    return finishWith(base, graph, model, lastTree, lastCost, forbidden);
  }

  function C_(graph) {
    return graph.comps.length;
  }

  function finishWith(base, graph, model, treeNodes, totalCost, forbidden) {
    base.solvable = base.impossibleIslands.length === 0;
    base.totalCost = totalCost;
    base.treeNodes = [...treeNodes];
    const added = [];
    for (const node of treeNodes) {
      const cell = graph.cellOfNode[node];
      if (cell >= 0) {
        added.push({
          cell, r: (cell / model.W) | 0, c: cell % model.W,
          cost: graph.weight[node], node,
        });
      }
    }
    added.sort((a, b) => a.cell - b.cell);
    base.added = added;
    base.addedCells = added.map((a) => a.cell);
    base.islandPaths = buildPaths(graph, model, treeNodes);
    base.forbiddenNodes = [...forbidden];
    return base;
  }

  function finish(base, graph, model, treeNodes) {
    base.islandPaths = buildPaths(graph, model, treeNodes);
    base.treeNodes = [...treeNodes];
    return base;
  }

  // 各岛沿最终树到外框的连通路径（树内 BFS 最短路）
  function buildPaths(graph, model, treeNodes) {
    const { adj, V, islandCompIds, comps } = graph;
    const inTree = treeNodes instanceof Set ? treeNodes : new Set(treeNodes);
    const paths = [];
    islandCompIds.forEach((compId, i) => {
      if (!inTree.has(compId)) return; // 不可达岛
      const prev = new Int32Array(graph.N).fill(-2);
      prev[V] = -1;
      const q = [V];
      let found = false;
      for (let h = 0; h < q.length && !found; h++) {
        const v = q[h];
        for (const u of adj[v]) {
          if (!inTree.has(u) || prev[u] !== -2) continue;
          prev[u] = v;
          if (u === compId) { found = true; break; }
          q.push(u);
        }
      }
      const nodePath = [];
      let cur = compId;
      while (cur !== -1) { nodePath.push(cur); cur = prev[cur]; }
      const cells = [];
      for (const node of nodePath) {
        const cell = graph.cellOfNode[node];
        if (cell >= 0) cells.push(cell);
      }
      // 纸块端点：取岛上锚点格与外框纸块的接入口
      const anchor = comps[compId].cells[0];
      paths.push({
        island: i + 1,
        compId,
        nodes: nodePath,
        cells,
        anchorCell: anchor,
        frameCell: pickFrameEntry(graph, nodePath),
      });
    });
    return paths;
  }

  function pickFrameEntry(graph, nodePath) {
    for (const node of nodePath) {
      if (node < graph.comps.length && graph.comps[node].frame) return graph.comps[node].cells[0];
    }
    return -1;
  }

  // ---------- P4 编码（保留纸=1，MSB 优先，末字节补 0） ----------

  function encodeP4(model, addedCells) {
    const { H, W, cellType } = model;
    const added = new Set(addedCells);
    const bytes = new Uint8Array(Math.ceil(H * W / 8));
    for (let r = 0; r < H; r++) {
      for (let c = 0; c < W; c++) {
        const idx = r * W + c;
        const bit = cellType[idx] === PAPER || added.has(idx) ? 1 : 0;
        if (bit) bytes[idx >> 3] |= 1 << (7 - (idx & 7));
      }
    }
    const header = new TextEncoder().encode(`P4\n${W} ${H}\n`);
    const out = new Uint8Array(header.length + bytes.length);
    out.set(header, 0);
    out.set(bytes, header.length);
    return out;
  }

  // 增补 JSON（位图仅覆盖可填格，按行序，0/1 字符串）
  function buildAugmentJson(model, result) {
    const addedSet = new Set(result.addedCells);
    const bitmap = model.fills.map((f) => (addedSet.has(f.r * model.W + f.c) ? '1' : '0')).join('');
    return {
      format: 'stencil-bridges-augment/1',
      inputSignature: model.signature,
      grid: { rows: model.H, cols: model.W },
      solvable: result.solvable,
      totalCost: result.totalCost,
      added: result.added.map((a) => ({ r: a.r, c: a.c, cost: a.cost })),
      addedBitmap: bitmap,
      islandPaths: result.islandPaths.map((p) => ({
        island: p.island,
        cells: p.cells.map((cell) => [(cell / model.W) | 0, cell % model.W]),
        anchor: [(p.anchorCell / model.W) | 0, p.anchorCell % model.W],
      })),
      unreachableIslands: result.impossibleIslands.map((x) => ({
        island: x.island, r: x.r, c: x.c,
      })),
    };
  }

  return {
    PAPER, BLOCKED, FILL,
    parseInput, makeModel, buildGraph, solve, encodeP4, buildAugmentJson,
  };
});
