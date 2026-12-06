/*
 * 双机位贴色选面 —— 纯求解逻辑（无 DOM 依赖）
 * 浏览器挂到 window.SeamSolver；Node 下 module.exports。
 *
 * 模型：
 *   每面三态：机位 A / 机位 B / 留空（两路均不可见）。
 *   目标 = Σ 逐面贴色代价(unary) + Σ 共边接缝代价(pairwise, 非对称)。
 *   接缝仅在原网恰有两面共边、且两面都可贴时计入。
 *   锁定为硬约束；锁到不可见机位即冲突，禁止导出。
 *
 * 解法：手写 Dinic 最大流求最小割（未使用任何现成求解器）。
 *   节点 i 在源侧 = A，汇侧 = B。
 *   unary:  i→t 容量 E_i(A)，s→i 容量 E_i(B)
 *   接缝:   小面号 i、大面号 j：i→j 容量 ab，j→i 容量 ba
 *   锁定:   锁 A 加 i→t=INF，锁 B 加 s→i=INF
 * 最优解间的可换面：
 *   残流图中源点可达 = 所有最优割里都在源侧(恒 A)；
 *   残流图中能到汇点 = 恒 B；其余面在某些最优解里为 A、某些里为 B。
 * 同分优先 A：
 *   最优割 = 残流 DAG 上含 s 不含 t 的闭集。按面号升序贪心，
 *   能并入闭包（A）就并入，保证字典序最偏 A 的最优分配。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SeamSolver = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_FACES = 40000;
  const CAMERAS = ['A', 'B'];

  function isInt(v) {
    return typeof v === 'number' && Number.isInteger(v);
  }

  /* ---------------- 输入校验 ---------------- */

  function validateCase(data) {
    const errors = [];
    const warnings = [];
    if (!data || typeof data !== 'object') {
      return { ok: false, errors: ['JSON 顶层必须是对象'], warnings };
    }
    if (!Array.isArray(data.vertices)) {
      errors.push('缺少 vertices 数组');
    }
    if (!Array.isArray(data.faces)) {
      errors.push('缺少 faces 数组');
      return { ok: false, errors, warnings };
    }
    if (data.faces.length > MAX_FACES) {
      errors.push(`面数 ${data.faces.length} 超过上限 ${MAX_FACES}`);
    }

    const V = Array.isArray(data.vertices) ? data.vertices.length : 0;
    if (Array.isArray(data.vertices)) {
      data.vertices.forEach((p, idx) => {
        if (!Array.isArray(p) || p.length < 2 ||
          typeof p[0] !== 'number' || typeof p[1] !== 'number') {
          errors.push(`vertices[${idx}] 不是至少含 X、Y 的坐标数组`);
        }
      });
    }

    const seenIds = new Set();
    data.faces.forEach((f, idx) => {
      if (!f || typeof f !== 'object') {
        errors.push(`faces[${idx}] 不是对象`);
        return;
      }
      if (!isInt(f.id)) errors.push(`faces[${idx}].id 不是整数`);
      else if (seenIds.has(f.id)) errors.push(`面号 ${f.id} 重复`);
      else seenIds.add(f.id);
      if (!Array.isArray(f.v) || f.v.length !== 3 ||
        !f.v.every((x) => isInt(x) && x >= 0 && x < V)) {
        errors.push(`面 ${f.id} 的 v 必须是 3 个合法顶点下标`);
      }
      if (!Array.isArray(f.cost) || f.cost.length !== 2) {
        errors.push(`面 ${f.id} 的 cost 必须是长度 2 的数组`);
      } else {
        f.cost.forEach((c, k) => {
          if (c !== null && (!isInt(c) || c < 0 || c > 1000000)) {
            errors.push(`面 ${f.id} 的机位 ${CAMERAS[k]} 代价必须是 null 或 0..1000000 的整数`);
          }
        });
      }
    });

    if (Array.isArray(data.seams)) {
      const seamKeys = new Set();
      data.seams.forEach((e, idx) => {
        if (!Array.isArray(e) || e.length !== 4 ||
          !isInt(e[0]) || !isInt(e[1]) || e[0] === e[1] ||
          !isInt(e[2]) || !isInt(e[3]) || e[2] < 0 || e[3] < 0) {
          errors.push(`seams[${idx}] 必须是 [u,v,ab,ba]，端点为不同整数、代价为非负整数`);
          return;
        }
        const u = Math.min(e[0], e[1]);
        const v = Math.max(e[0], e[1]);
        if (u < 0 || v >= V) errors.push(`seams[${idx}] 顶点下标越界`);
        const key = u * V + v;
        if (seamKeys.has(key)) errors.push(`边 (${u},${v}) 的 seams 定义重复`);
        seamKeys.add(key);
      });
    } else if (data.seams !== undefined) {
      errors.push('seams 必须是数组');
    }

    if (data.locks !== undefined) {
      if (!Array.isArray(data.locks)) {
        errors.push('locks 必须是数组');
      } else {
        data.locks.forEach((lk, idx) => {
          if (!Array.isArray(lk) || lk.length !== 2 ||
            !isInt(lk[0]) || (lk[1] !== 'A' && lk[1] !== 'B')) {
            errors.push(`locks[${idx}] 必须是 [面号, 'A'|'B']`);
          }
        });
      }
    }

    return { ok: errors.length === 0, errors, warnings };
  }

  /* ---------------- 拓扑与接缝建模 ---------------- */

  function buildModel(data) {
    const V = data.vertices.length;
    const faces = data.faces.map((f, index) => {
      const costA = f.cost[0];
      const costB = f.cost[1];
      const labelable = costA !== null || costB !== null;
      return {
        id: f.id,
        v: [f.v[0], f.v[1], f.v[2]],
        cost: [costA, costB],
        index,
        labelable,
        blank: !labelable,
      };
    });

    const idToIndex = new Map();
    faces.forEach((f, i) => idToIndex.set(f.id, i));

    // 边（排序顶点对）-> 共享该边的面下标
    const edgeFaces = new Map();
    const edgeKey = (u, v) => (u < v ? u * V + v : v * V + u);
    faces.forEach((f) => {
      const a = f.v;
      for (let k = 0; k < 3; k++) {
        const key = edgeKey(a[k], a[(k + 1) % 3]);
        let arr = edgeFaces.get(key);
        if (!arr) {
          arr = [];
          edgeFaces.set(key, arr);
        }
        arr.push(f.index);
      }
    });

    // 输入接缝代价表
    const seamCostInput = new Map();
    (data.seams || []).forEach((e) => {
      const u = Math.min(e[0], e[1]);
      const v = Math.max(e[0], e[1]);
      seamCostInput.set(u * V + v, [e[2], e[3]]);
    });

    const warnings = [];
    const seamEdges = [];
    for (const [key, arr] of edgeFaces) {
      // 仅原网恰有两面共边且两面可贴时计接缝
      if (arr.length !== 2) continue;
      const fi = arr[0];
      const fj = arr[1];
      if (!faces[fi].labelable || !faces[fj].labelable) continue;
      const listed = seamCostInput.get(key);
      if (listed === undefined) {
        // 未列边的换机位费用为 0：仍是结构接缝，代价为 0
        seamEdges.push(makeSeam(key, V, faces, fi, fj, 0, 0));
      } else {
        seamEdges.push(makeSeam(key, V, faces, fi, fj, listed[0], listed[1]));
      }
    }
    for (const key of seamCostInput.keys()) {
      if (!edgeFaces.has(key) || edgeFaces.get(key).length !== 2) {
        warnings.push(`输入接缝边 (${Math.floor(key / V)},${key % V}) 不满足两面共边，已忽略`);
      }
    }

    // 文件内锁定（页面侧可再增删）
    const fileLocks = new Map();
    (data.locks || []).forEach(([id, cam]) => fileLocks.set(id, cam));

    return { vertices: data.vertices, faces, idToIndex, seamEdges, warnings, fileLocks };
  }

  function makeSeam(key, V, faces, fi, fj, ab, ba) {
    const u = Math.floor(key / V);
    const v = key % V;
    // 把两面重排为面号(id)升序；输入 ab/ba 的语义本就是
    // 「小面号 A、大面号 B」/「小面号 B、大面号 A」，与传入顺序无关，原样保留。
    let lo = fi;
    let hi = fj;
    if (faces[lo].id > faces[hi].id) {
      lo = fj;
      hi = fi;
    }
    return {
      u,
      v,
      fi: lo, // 小面号所在面下标
      fj: hi, // 大面号所在面下标
      ab,     // 小面号 A、大面号 B
      ba,     // 小面号 B、大面号 A
    };
  }

  /* ---------------- Dinic 最大流（迭代式，防栈溢出） ---------------- */

  function buildFlowGraph(model, locks) {
    const m = model.faces.filter((f) => f.labelable).length;
    const n = m + 2;
    const s = m;
    const t = m + 1;

    // 面下标 -> 流网络节点
    const nodeOf = new Int32Array(model.faces.length).fill(-1);
    let node = 0;
    model.faces.forEach((f, i) => {
      if (f.labelable) nodeOf[i] = node++;
    });

    const head = new Int32Array(n).fill(-1);   // 正向邻接（前向星，含残流反向半边）
    const revHead = new Int32Array(n).fill(-1); // 完整残流图的反向邻接（含半边）
    const to = [];
    const nxt = [];
    const revNxt = [];
    const cap = [];

    function addEdge(u, v, c) {
      if (!Number.isFinite(c) || c <= 0) return;
      const e = to.length;
      // 正向弧 e（偶数）：u->v
      to.push(v); cap.push(c); nxt.push(head[u]); head[u] = e;
      revNxt.push(revHead[v]); revHead[v] = e;
      // 残流反向半边 e+1（奇数）：v->u，同样登记进反向邻接
      to.push(u); cap.push(0); nxt.push(head[v]); head[v] = e + 1;
      revNxt.push(revHead[u]); revHead[u] = e + 1;
    }

    let finiteSum = 0;
    model.faces.forEach((f, i) => {
      if (!f.labelable) return;
      const x = nodeOf[i];
      if (f.cost[0] !== null) {
        addEdge(x, t, f.cost[0]);
        finiteSum += f.cost[0];
      }
      if (f.cost[1] !== null) {
        addEdge(s, x, f.cost[1]);
        finiteSum += f.cost[1];
      }
    });
    model.seamEdges.forEach((e) => {
      const i = nodeOf[e.fi];
      const j = nodeOf[e.fj];
      if (i < 0 || j < 0) return;
      addEdge(i, j, e.ab);
      addEdge(j, i, e.ba);
      finiteSum += e.ab + e.ba;
    });

    // INF 大于全部有限容量之和：任何割掉 INF 弧的切法都严格劣于可行切法
    const INF = finiteSum + 1;
    // 不可见方向 = 硬约束。约定 i∈S(源侧)=A、i∈T(汇侧)=B：
    //   A 不可见 → 禁止 i∈S → i∈S 即割 i->t，故加 i->t=INF（强制 B 侧）
    //   B 不可见 → 禁止 i∈T → i∈T 即割 s->i，故加 s->i=INF（强制 A 侧）
    model.faces.forEach((f, i) => {
      if (!f.labelable) return;
      const x = nodeOf[i];
      if (f.cost[0] === null) addEdge(x, t, INF);
      if (f.cost[1] === null) addEdge(s, x, INF);
    });
    // 锁定硬约束：
    //   锁 A（强制 i∈S）→ i∈T 即割 s->i，加 s->i=INF
    //   锁 B（强制 i∈T）→ i∈S 即割 i->t，加 i->t=INF
    for (const [id, cam] of locks) {
      const fi = model.idToIndex.get(id);
      if (fi === undefined) continue; // 冲突在外面统一报
      const x = nodeOf[fi];
      if (x < 0) continue;
      if (cam === 'A') addEdge(s, x, INF);
      else addEdge(x, t, INF);
    }

    return { n, s, t, nodeOf, head, revHead, to, nxt, revNxt, cap, INF };
  }

  function dinicMaxFlow(g) {
    const { n, s, t, head, to, nxt, cap } = g;
    const level = new Int32Array(n);
    const queue = new Int32Array(n);
    let totalFlow = 0;

    function bfs() {
      level.fill(-1);
      let qh = 0;
      let qt = 0;
      level[s] = 0;
      queue[qt++] = s;
      while (qh < qt) {
        const v = queue[qh++];
        for (let e = head[v]; e !== -1; e = nxt[e]) {
          if (cap[e] > 0 && level[to[e]] < 0) {
            level[to[e]] = level[v] + 1;
            queue[qt++] = to[e];
          }
        }
      }
      return level[t] >= 0;
    }

    // 迭代 Dinic 阻塞流（显式路径栈，等价于递归 dfs 的当前弧算法）。
    // pathV：当前 DFS 路径上的节点；pathEdge[k]：进入 pathV[k+1] 的那条弧。
    const it = new Int32Array(n);
    const pathV = [];
    const pathEdge = [];

    while (bfs()) {
      it.set(head);
      pathV.length = 0;
      pathEdge.length = 0;
      pathV.push(s);

      while (pathV.length) {
        const v = pathV[pathV.length - 1];

        if (v === t) {
          // 瓶颈 = 路径上最小残量
          let f = Infinity;
          for (let k = 0; k < pathEdge.length; k++) {
            if (cap[pathEdge[k]] < f) f = cap[pathEdge[k]];
          }
          for (let k = 0; k < pathEdge.length; k++) {
            const e = pathEdge[k];
            cap[e] -= f;
            cap[e ^ 1] += f;
          }
          totalFlow += f;
          // 回退到路径上第一条饱和弧的出端（其当前弧仍指向饱和弧，下轮跳过）
          let k = 0;
          while (k < pathEdge.length && cap[pathEdge[k]] > 0) k++;
          pathV.length = k + 1;
          pathEdge.length = k;
          continue;
        }

        let e = it[v];
        while (e !== -1 && !(cap[e] > 0 && level[to[e]] === level[v] + 1)) {
          e = nxt[e];
        }
        it[v] = e;

        if (e === -1) {
          // 死路：本阶段该节点无可用弧，置 level=-1 防止被其他父节点重复进入。
          // level 在下一次 BFS 时整体重建，故只在当前阶段生效，安全。
          level[v] = -1;
          pathV.pop();
          pathEdge.pop();
        } else {
          pathEdge.push(e);
          pathV.push(to[e]);
        }
      }
    }
    return totalFlow;
  }

  // 残流正向可达（前向星，cap>0）
  function residualForwardReach(g, start) {
    const { n, head, to, nxt, cap } = g;
    const reach = new Uint8Array(n);
    const stack = [start];
    reach[start] = 1;
    while (stack.length) {
      const v = stack.pop();
      for (let e = head[v]; e !== -1; e = nxt[e]) {
        if (cap[e] > 0 && !reach[to[e]]) {
          reach[to[e]] = 1;
          stack.push(to[e]);
        }
      }
    }
    return reach;
  }

  // 完整残流图上的反向可达：哪些节点能沿任意残流弧（含反向半边）到达 start。
  // revHead[w] 链上每一条弧 e 都满足 to[e]===w（无论奇偶），故 cap[e]>0 即
  // 该弧当前有残量，其出端（前驱）为 to[e^1]。
  function residualReverseReach(g, start) {
    const { n, revHead, to, revNxt, cap } = g;
    const reach = new Uint8Array(n);
    const stack = [start];
    reach[start] = 1;
    while (stack.length) {
      const w = stack.pop();
      for (let e = revHead[w]; e !== -1; e = revNxt[e]) {
        if (cap[e] > 0) {
          const pred = to[e ^ 1];
          if (!reach[pred]) {
            reach[pred] = 1;
            stack.push(pred);
          }
        }
      }
    }
    return reach;
  }

  /* ---------------- 锁定冲突检查 ---------------- */

  function findLockConflicts(model, locks) {
    const conflicts = [];
    const seen = new Map();
    for (const [id, cam] of locks) {
      if (seen.has(id) && seen.get(id) !== cam) {
        conflicts.push({ id, reason: '同一面被同时锁到 A 和 B' });
        continue;
      }
      seen.set(id, cam);
      const fi = model.idToIndex.get(id);
      if (fi === undefined) {
        conflicts.push({ id, reason: `面号 ${id} 不存在` });
        continue;
      }
      const f = model.faces[fi];
      if (f.blank) {
        conflicts.push({ id, reason: '该面两路机位均不可见，只能留空' });
        continue;
      }
      if (cam === 'A' && f.cost[0] === null) {
        conflicts.push({ id, reason: '机位 A 不可见，无法锁定' });
      } else if (cam === 'B' && f.cost[1] === null) {
        conflicts.push({ id, reason: '机位 B 不可见，无法锁定' });
      }
    }
    conflicts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return conflicts;
  }

  /* ---------------- 主求解 ---------------- */

  // locks: Map<面号, 'A'|'B'>
  function solve(model, locks) {
    const conflicts = findLockConflicts(model, locks);
    const F = model.faces.length;
    const assignment = new Int8Array(F).fill(-1); // -1 留空, 0=A, 1=B
    const canSwitch = new Uint8Array(F);
    const lockedOut = new Uint8Array(F);

    locks.forEach((cam, id) => {
      const fi = model.idToIndex.get(id);
      if (fi !== undefined) lockedOut[fi] = 1;
    });

    if (conflicts.length) {
      return {
        ok: false,
        conflicts,
        assignment,
        canSwitch,
        lockedOut,
        totals: null,
        flow: null,
      };
    }

    const labelable = model.faces.filter((f) => f.labelable);
    if (labelable.length === 0) {
      return {
        ok: true,
        conflicts: [],
        assignment,
        canSwitch,
        lockedOut,
        totals: sumCosts(model, assignment),
        flow: 0,
      };
    }

    const g = buildFlowGraph(model, locks);
    const flow = dinicMaxFlow(g);

    const reachS = residualForwardReach(g, g.s);   // 恒 A（最小源侧集）
    const reachT = residualReverseReach(g, g.t);   // 恒 B（能到汇点）

    // 同分按面号顺序优先机位 A：
    // 最优割即残流 DAG 上含 s 不含 t 的闭集；任意闭集之并仍是闭集，
    // 故所有「不属于恒 B」的节点可同时落在源侧，这就是字典序最偏 A
    // 的唯一最优解（面号顺序只决定比较次序，不改变该结果）。
    model.faces.forEach((f, i) => {
      if (!f.labelable) return;
      const x = g.nodeOf[i];
      canSwitch[i] = reachS[x] === 0 && reachT[x] === 0 ? 1 : 0;
      assignment[i] = reachT[x] ? 1 : 0;
    });

    const totals = sumCosts(model, assignment);
    if (totals.total !== flow) {
      // 数值一致性自检（整数容量下不应触发）
      totals.flowMismatch = { flow, total: totals.total };
    }
    return {
      ok: true,
      conflicts: [],
      assignment,
      canSwitch,
      lockedOut,
      totals,
      flow,
    };
  }

  function sumCosts(model, assignment) {
    let unary = 0;
    let seam = 0;
    model.faces.forEach((f, i) => {
      const a = assignment[i];
      if (a === 0) unary += f.cost[0];
      else if (a === 1) unary += f.cost[1];
    });
    model.seamEdges.forEach((e) => {
      const la = assignment[e.fi];
      const lb = assignment[e.fj];
      if (la < 0 || lb < 0 || la === lb) return;
      seam += la === 0 && lb === 1 ? e.ab : e.ba;
    });
    return { unary, seam, total: unary + seam };
  }

  /* ---------------- 导出 ---------------- */

  function buildExport(model, result) {
    const rows = model.faces
      .map((f, i) => ({
        id: f.id,
        camera: result.assignment[i] === 0 ? 'A'
          : result.assignment[i] === 1 ? 'B' : null,
        canSwitch: result.canSwitch[i] === 1,
      }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { totalCost: result.totals.total, faces: rows };
  }

  return {
    MAX_FACES,
    validateCase,
    buildModel,
    solve,
    buildExport,
    findLockConflicts,
  };
});
