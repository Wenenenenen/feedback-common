/*
 * 组队副本联机日志 —— 因果核心算法（无第三方依赖，不使用现成向量时钟库）
 *
 * 模型：
 *   事件编号对 [actor, seq]，同一 actor 的 seq 从 1 起无缺口。
 *   每条事件的直接前置 = 本端上一条 (actor, seq-1)（隐式）+ after 中显式列出的跨端事件（≤2）。
 *   这些边构成一张 DAG；happens-before 就是 DAG 上的可达关系。
 *
 * 关键技巧：同一端被某事件可达的事件一定是该端 seq 的一个前缀
 *   （本端链是全序：若 (a,s) 可达 v，则 (a,1..s) 都可达 v）。
 *   所以为每个事件 v 维护 H(v, b) = v 可达的 b 端最大 seq（0 表示不可达），
 *   判断 u=(a,su) 是否先于 v 只需 su <= H(v, a)，单次查询 O(1)（稠密表）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CausalCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DENSE_LIMIT = 6000000; // V*k 超过该阈值改用稀疏 Map 存储 H

  const idOf = (a, s) => a + ':' + s;

  // ---------- 1. 输入校验：缺项 / 重号 / 缺口 / 自引用 / 成环，全部定位 ----------

  function validateInput(data) {
    const fatal = [];
    const warns = [];
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { fatal: [{ loc: '根对象', msg: 'JSON 根必须是对象，含 events / caps / queries' }], warns };
    }
    const rawEvents = data.events;
    if (!Array.isArray(rawEvents)) {
      return { fatal: [{ loc: 'events', msg: 'events 必须是数组' }], warns };
    }

    const seenIndex = new Map(); // id -> 首次出现的数组下标
    const actorSeqSet = new Map();
    const parsed = [];

    rawEvents.forEach((ev, idx) => {
      const loc = 'events[' + idx + ']';
      if (typeof ev !== 'object' || ev === null || Array.isArray(ev)) {
        fatal.push({ loc, msg: '事件必须是对象' });
        return;
      }
      const a = ev.actor;
      const s = ev.seq;
      const okHead = Number.isInteger(a) && a >= 1 && Number.isInteger(s) && s >= 1;
      if (!Number.isInteger(a) || a < 1) fatal.push({ loc, msg: 'actor 必须是 ≥1 的整数' });
      if (!Number.isInteger(s) || s < 1) fatal.push({ loc, msg: 'seq 必须是 ≥1 的整数' });

      const after = [];
      if (ev.after === undefined) {
        /* 缺省为空，合法 */
      } else if (!Array.isArray(ev.after)) {
        fatal.push({ loc, msg: 'after 必须是数组（缺省为空）' });
      } else {
        if (ev.after.length > 2) {
          fatal.push({ loc, msg: 'after 最多列 2 个跨端前置，实际有 ' + ev.after.length + ' 个' });
        }
        ev.after.forEach((pair, j) => {
          const ploc = loc + '.after[' + j + ']';
          if (!Array.isArray(pair) || pair.length !== 2 ||
            !Number.isInteger(pair[0]) || !Number.isInteger(pair[1]) ||
            pair[0] < 1 || pair[1] < 1) {
            fatal.push({ loc: ploc, msg: '跨端前置必须是 [端编号, 序号] 的正整数对' });
            return;
          }
          if (okHead && pair[0] === a) {
            fatal.push({ loc: ploc, msg: 'after 只能列其他端，不能引用本端 ' + a + '（本端前置由 seq 链隐式表达）' });
          }
          after.push([pair[0], pair[1]]);
        });
      }

      if (okHead) {
        const id = idOf(a, s);
        if (seenIndex.has(id)) {
          fatal.push({ loc, msg: '事件 [' + a + ',' + s + '] 重号，首次出现于 events[' + seenIndex.get(id) + ']' });
        } else {
          seenIndex.set(id, idx);
          parsed.push({ actor: a, seq: s, after, rawIndex: idx });
        }
        if (!actorSeqSet.has(a)) actorSeqSet.set(a, new Set());
        actorSeqSet.get(a).add(s);
      }
    });

    // 本端序号缺口
    for (const [a, set] of actorSeqSet) {
      let maxS = 0;
      for (const s of set) if (s > maxS) maxS = s;
      for (let s = 1; s <= maxS; s++) {
        if (!set.has(s)) fatal.push({ loc: '端 ' + a, msg: '本端序号缺口：缺少事件 [' + a + ',' + s + ']' });
      }
    }

    // 显式前置缺项
    for (const ev of parsed) {
      for (const [b, r] of ev.after) {
        if (!seenIndex.has(idOf(b, r))) {
          fatal.push({
            loc: '[' + ev.actor + ',' + ev.seq + ']',
            msg: '显式跨端前置 [' + b + ',' + r + '] 在日志中不存在（缺项）'
          });
        }
      }
    }

    // caps 校验（不致命，非法项忽略并告警）
    const caps = {};
    const rawCaps = data.caps;
    if (rawCaps !== undefined && rawCaps !== null) {
      if (typeof rawCaps !== 'object' || Array.isArray(rawCaps)) {
        warns.push({ loc: 'caps', msg: 'caps 必须是端编号到上限的映射，已整体忽略' });
      } else {
        for (const [k, v] of Object.entries(rawCaps)) {
          const a = Number(k);
          if (!Number.isInteger(a) || a < 1 || !Number.isInteger(v) || v < 0) {
            warns.push({ loc: 'caps.' + k, msg: '上限必须是非负整数，已忽略该项' });
          } else {
            caps[a] = v;
          }
        }
      }
    }

    // queries 形状校验（不致命，坏查询逐条标记）
    const queries = [];
    if (data.queries !== undefined) {
      if (!Array.isArray(data.queries)) {
        warns.push({ loc: 'queries', msg: 'queries 必须是数组，已整体忽略' });
      } else {
        data.queries.forEach((q, i) => {
          const loc = 'queries[' + i + ']';
          const okPair = (p) => Array.isArray(p) && p.length === 2 &&
            Number.isInteger(p[0]) && Number.isInteger(p[1]) && p[0] >= 1 && p[1] >= 1;
          if (!Array.isArray(q) || q.length !== 2 || !okPair(q[0]) || !okPair(q[1])) {
            warns.push({ loc, msg: '查询必须是两个编号对，已标记为无效' });
            queries.push({ u: null, v: null, invalid: true });
          } else {
            queries.push({ u: [q[0][0], q[0][1]], v: [q[1][0], q[1][1]], invalid: false });
          }
        });
      }
    }

    return { fatal, warns, parsed, caps, queries };
  }

  // ---------- 2. 建图 + 成环定位（迭代 DFS，避免 12 万链递归爆栈） ----------

  function buildModel(parsed) {
    const actors = [...new Set(parsed.map(e => e.actor))].sort((x, y) => x - y);
    const actorIdx = new Map(actors.map((a, i) => [a, i]));
    const V = parsed.length;

    // 固定节点下标：按 (actor, seq) 排序，本端链上节点连续，seq-1 即父节点
    const nodes = parsed.slice().sort((e1, e2) =>
      e1.actor - e2.actor || e1.seq - e2.seq);
    const idToNode = new Map();
    nodes.forEach((n, i) => { n.index = i; idToNode.set(idOf(n.actor, n.seq), n); });

    const parents = new Array(V);
    const children = new Array(V);
    for (let i = 0; i < V; i++) { parents[i] = []; children[i] = []; }

    for (const n of nodes) {
      if (n.seq > 1) {
        const p = idToNode.get(idOf(n.actor, n.seq - 1));
        parents[n.index].push(p.index);
        children[p.index].push(n.index);
      }
      for (const [b, r] of n.after) {
        const p = idToNode.get(idOf(b, r));
        if (p) {
          parents[n.index].push(p.index);
          children[p.index].push(n.index);
        }
      }
    }

    // 迭代 DFS 找第一条回边并还原环上的节点。
    // 显式入口/出口帧，严格模拟递归 DFS：入口置灰，全部子节点处理完的出口才置黑。
    const color = new Uint8Array(V); // 0 白 / 1 灰 / 2 黑
    const grayStack = [];            // 当前灰节点（入口帧），用于还原环
    const cycle = findCycle();

    function findCycle() {
      for (let root = 0; root < V; root++) {
        if (color[root] !== 0) continue;
        const work = [{ node: root, exit: false, ci: 0 }];
        while (work.length) {
          const f = work[work.length - 1];
          const u = f.node;
          if (f.exit) {
            color[u] = 2;
            grayStack.pop();
            work.pop();
            continue;
          }
          if (!f.entered) {
            f.entered = true;
            color[u] = 1;
            grayStack.push(u);
          }
          if (f.ci < children[u].length) {
            const w = children[u][f.ci++];
            if (color[w] === 0) {
              work.push({ node: w, exit: false, ci: 0 });
            } else if (color[w] === 1) {
              const path = [];
              for (const x of grayStack) {
                if (x === w || path.length) path.push(x);
              }
              path.push(w);
              return path.map(i => [nodes[i].actor, nodes[i].seq]);
            }
          } else {
            f.exit = true;
          }
        }
      }
      return null;
    }

    if (cycle) return { actors, actorIdx, nodes, idToNode, parents, children, cycle };

    // Kahn 拓扑序（无环时一定能取完全部节点）
    const indeg = new Uint32Array(V);
    for (let i = 0; i < V; i++) indeg[i] = parents[i].length;
    const queue = new Int32Array(V);
    let qh = 0, qt = 0;
    for (let i = 0; i < V; i++) if (indeg[i] === 0) queue[qt++] = i;
    const topo = new Int32Array(V);
    let ti = 0;
    while (qh < qt) {
      const u = queue[qh++];
      topo[ti++] = u;
      for (const w of children[u]) if (--indeg[w] === 0) queue[qt++] = w;
    }
    const topoPos = new Int32Array(V);
    for (let i = 0; i < V; i++) topoPos[topo[i]] = i;

    return { actors, actorIdx, nodes, idToNode, parents, children, cycle: null, topo, topoPos };
  }

  // ---------- 3. H 表：每个事件可达各端的最大 seq ----------

  function buildReachability(model) {
    const N = model.nodes.length;
    const k = model.actors.length;
    const dense = N * k <= DENSE_LIMIT;
    const { topo, parents, nodes, actorIdx } = model;

    if (dense) {
      const H = new Int32Array(N * k); // 行按拓扑序
      for (let p = 0; p < N; p++) {
        const u = topo[p];
        const row = p * k;
        for (const pi of parents[u]) {
          const pr = model.topoPos[pi] * k;
          for (let j = 0; j < k; j++) {
            if (H[pr + j] > H[row + j]) H[row + j] = H[pr + j];
          }
        }
        H[row + actorIdx.get(nodes[u].actor)] = nodes[u].seq;
      }
      return {
        dense: true,
        // u 是否可达 v（u 先于或等于 v）
        reaches(uNode, vNode) {
          const row = model.topoPos[vNode.index] * k;
          return H[row + actorIdx.get(uNode.actor)] >= uNode.seq;
        }
      };
    }

    // 稀疏：每节点一个 Map（端下标 -> 最大 seq）
    const HM = new Array(N);
    for (let p = 0; p < N; p++) {
      const u = topo[p];
      const m = new Map();
      for (const pi of parents[u]) {
        for (const [aj, r] of HM[model.topoPos[pi]]) {
          const cur = m.get(aj);
          if (cur === undefined || r > cur) m.set(aj, r);
        }
      }
      m.set(actorIdx.get(nodes[u].actor), nodes[u].seq);
      HM[p] = m;
    }
    return {
      dense: false,
      reaches(uNode, vNode) {
        const r = HM[model.topoPos[vNode.index]].get(actorIdx.get(uNode.actor));
        return r !== undefined && r >= uNode.seq;
      }
    };
  }

  // ---------- 4. 批量比较 ----------

  function compareBatch(model, reach, queries) {
    return queries.map(q => {
      if (q.invalid) return { u: null, v: null, result: 'invalid' };
      const u = model.idToNode.get(idOf(q.u[0], q.u[1]));
      const v = model.idToNode.get(idOf(q.v[0], q.v[1]));
      if (!u || !v) return { u: q.u, v: q.v, result: 'invalid' };
      if (u.index === v.index) return { u: q.u, v: q.v, result: 'same' };
      if (reach.reaches(u, v)) return { u: q.u, v: q.v, result: 'before' };
      if (reach.reaches(v, u)) return { u: q.u, v: q.v, result: 'after' };
      return { u: q.u, v: q.v, result: 'concurrent' };
    });
  }

  // ---------- 5. 最大合法截面（各端上限内、依赖封闭、事件最多） ----------
  /*
   * 选每端端点 t_a <= cap_a；截面对每端是 seq 前缀。
   * 可行条件：t_a 前缀内任何事件的跨端前置 (b,r) 都满足 r <= t_b。
   * 从 t=cap 出发，用工作列表反复把违约端收缩到当前约束下的最大可行前缀
   * （可行性对 seq 单调，二分定位）。不动点分量wise最大 => 事件总数最大。
   */

  function buildCutRequirements(model) {
    const changePoints = new Map(); // actor -> [{s, req: Map(actor -> 最大所需 seq)}]
    const dependents = new Map();   // actor b -> 引用过 b 的端集合
    // nodes 已按 (actor, seq) 排序，按端切片一次遍历，整体 O(V)
    let i = 0;
    while (i < model.nodes.length) {
      const a = model.nodes[i].actor;
      const cps = [];
      const cur = new Map();
      while (i < model.nodes.length && model.nodes[i].actor === a) {
        const n = model.nodes[i++];
        let changed = false;
        for (const [b, r] of n.after) {
          const old = cur.get(b) || 0;
          if (r > old) { cur.set(b, r); changed = true; }
          if (!dependents.has(b)) dependents.set(b, new Set());
          dependents.get(b).add(a);
        }
        if (changed) cps.push({ s: n.seq, req: new Map(cur) });
      }
      changePoints.set(a, cps);
    }
    return { changePoints, dependents };
  }

  function computeCut(model, caps, req) {
    const maxSeq = new Map();
    for (const n of model.nodes) {
      const m = maxSeq.get(n.actor) || 0;
      if (n.seq > m) maxSeq.set(n.actor, n.seq);
    }
    const t = new Map();
    for (const a of model.actors) {
      const cap = caps[a];
      t.set(a, Math.min(cap === undefined ? maxSeq.get(a) : cap, maxSeq.get(a)));
    }

    const feasible = (a, s) => {
      if (s === 0) return true;
      const cps = req.changePoints.get(a);
      let L = 0, R = cps.length - 1, p = -1;
      while (L <= R) {
        const m = (L + R) >> 1;
        if (cps[m].s <= s) { p = m; L = m + 1; } else R = m - 1;
      }
      if (p < 0) return true;
      for (const [b, r] of cps[p].req) {
        if ((t.get(b) || 0) < r) return false;
      }
      return true;
    };

    const queue = model.actors.slice();
    const inQueue = new Set(queue);
    let guard = 0;
    const maxShrinks = model.nodes.length + model.actors.length + 1;
    while (queue.length) {
      const a = queue.shift();
      inQueue.delete(a);
      let lo = 0, hi = t.get(a), best = 0;
      while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (feasible(a, m)) { best = m; lo = m + 1; } else hi = m - 1;
      }
      if (best < t.get(a)) {
        t.set(a, best);
        if (++guard > maxShrinks) throw new Error('截面收缩未收敛（内部错误）');
        for (const d of (req.dependents.get(a) || [])) {
          if (!inQueue.has(d)) { queue.push(d); inQueue.add(d); }
        }
      }
    }

    let includedCount = 0;
    for (const a of model.actors) includedCount += t.get(a);
    return { endpoints: t, includedCount, maxSeq };
  }

  // ---------- 6. 从被截事件到越界前置的一条依赖链（BFS 最短路） ----------
  /*
   * 起点：某端第一条被截掉但仍在 cap 内的事件（t_a < seq <= cap_a）。
   * 沿依赖父边反向 BFS，终点：第一个 seq 超出本端 cap 的祖先（越界前置）。
   * 截面向下封闭，截面内节点的祖先必在截面内，所以只需展开截面外节点，
   * 且有限 DAG 上一定能追溯到至少一个超 cap 的祖先。
   */

  function findDependencyChain(model, caps, startActor, startSeq, endpoints) {
    const start = model.idToNode.get(idOf(startActor, startSeq));
    if (!start) return null;
    const inCut = (n) => n.seq <= endpoints.get(n.actor);
    const beyondCap = (n) => {
      const cap = caps[n.actor];
      return cap !== undefined && n.seq > cap;
    };
    if (inCut(start)) return null;

    const prev = new Map(); // node index -> {from, kind}
    const q = [start.index];
    let head = 0;
    let terminal = null;
    while (head < q.length) {
      const ui = q[head++];
      const u = model.nodes[ui];
      for (const pi of model.parents[ui]) {
        if (prev.has(pi) || pi === start.index) continue;
        const p = model.nodes[pi];
        const kind = (p.actor === u.actor && p.seq === u.seq - 1) ? 'local' : 'cross';
        prev.set(pi, { from: ui, kind });
        if (beyondCap(p)) { terminal = pi; head = q.length; break; }
        if (!inCut(p)) q.push(pi); // 截面内节点不可能再通向越界祖先
      }
    }
    if (terminal === null) return null;

    const hops = [];
    let cur = terminal;
    while (cur !== start.index) {
      const edge = prev.get(cur);
      const child = model.nodes[edge.from];
      const parent = model.nodes[cur];
      hops.unshift({
        from: [child.actor, child.seq],
        to: [parent.actor, parent.seq],
        kind: edge.kind
      });
      cur = edge.from;
    }
    const termNode = model.nodes[terminal];
    return {
      start: [start.actor, start.seq],
      hops,
      terminal: [termNode.actor, termNode.seq],
      terminalCap: caps[termNode.actor]
    };
  }

  // 整页入口：校验通过后一次性算出全部结果
  function analyze(data) {
    const report = validateInput(data);
    if (report.fatal.length) return { ok: false, fatal: report.fatal, warns: report.warns };

    const model = buildModel(report.parsed);
    if (model.cycle) {
      return {
        ok: false,
        fatal: [{
          loc: '成环',
          msg: '依赖边存在环，环上事件：' + model.cycle.map(p => '[' + p[0] + ',' + p[1] + ']').join(' → ') + ' → 回到起点'
        }],
        warns: report.warns
      };
    }
    const reach = buildReachability(model);
    const req = buildCutRequirements(model);
    const cut = computeCut(model, report.caps, req);
    const baseResults = compareBatch(model, reach, report.queries);
    const annotate = (results, endpoints) => results.map(r => {
      if (r.result === 'invalid') return r;
      return Object.assign({}, r, {
        uInCut: r.u[1] <= endpoints.get(r.u[0]),
        vInCut: r.v[1] <= endpoints.get(r.v[0])
      });
    });
    const queryResults = annotate(baseResults, cut.endpoints);

    return {
      ok: true,
      warns: report.warns,
      model, reach, req,
      caps: report.caps,
      cut,
      queries: report.queries,
      queryResults,
      // cap 调整后复算截面与查询的截面归属
      recompute(nextCaps) {
        const next = computeCut(model, nextCaps, req);
        return { cut: next, queryResults: annotate(baseResults, next.endpoints) };
      }
    };
  }

  return {
    DENSE_LIMIT,
    validateInput,
    buildModel,
    buildReachability,
    compareBatch,
    buildCutRequirements,
    computeCut,
    findDependencyChain,
    analyze,
    idOf
  };
});
