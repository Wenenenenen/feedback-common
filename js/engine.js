/*
 * engine.js — 关卡教学必经点审计 · 核心判定（零依赖，浏览器 / Node 共用）
 *
 * 数据格式（见 samples/tutorial-route.json）：
 *   nodes   : number[]            节点编号，非负整数且各自唯一
 *   spawns  : number[]            出生点节点编号（可有多个）
 *   edges   : { id, from, to, on }[]
 *             id 为非负整数且通道编号唯一；from/to 为有向通道两端；
 *             on 表示通道当前是否启用（缺省视为 true）；
 *             同一对节点之间允许存在多条独立通道（id 不同）。
 *   checks  : { need, target }[]  教学规则：need 教学点，target 目标点。
 *
 * 判定语义（对每条规则，在“当前启用通道”构成的有向图上）：
 *   1. 任何出生点都到不了 target            -> unreachable 不可达
 *   2. 能到，但存在一条出生点->target 且不经过 need 的路线
 *                                          -> bypass 可绕过
 *      （出生时所在点、到达的目标点也算“经过”，即路径节点序列首尾都计入）
 *   3. 其余（所有路线都经过 need）          -> mandatory 必经
 *
 * 实现要点（全部自行实现，未使用任何现成支配树库）：
 *   - 多出生点等价于加一个虚拟根 R，并向每个出生点连一条虚拟边；
 *     “need 出现在每一条 R->target 路径上”正是支配关系。
 *   - 用迭代式支配点不动点（Cooper-Harvey-Kennedy 风格：
 *     DFS 逆后序扫描，idom[v] = 所有已处理前驱 idom 的支配树求交）
 *     一次性求出全图直接支配点，再建支配树并计算 Euler 序，
 *     每条规则 O(1) 判定 dominates(need,target)。
 *   - 可绕过证据路线在点开规则时按需计算：删除教学点 need 后，
 *     从 target 在反图上 BFS 得到到各点的最短跳数 rdist；
 *     再沿 rdist 每层减 1 的边，从头（跨所有合格出生点）逐位取
 *     编号最小的通道，即得到“最短（通道数最少）且通道编号序列
 *     字典序最小”的路线。
 *
 * 规模：节点 + 通道 + 规则合计至多 180000；一次全量重算只需
 *   图遍历 + 少量不动点轮次 + O(R) 规则判定，满足满额切换通道后
 *   8 秒内更新整张规则表。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.TutorialRouteEngine = factory();
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var VERSION = '1.0.0';
  var MAX_TOTAL_ITEMS = 180000;

  var STATUS = {
    UNREACHABLE: 'unreachable',
    BYPASS: 'bypass',
    MANDATORY: 'mandatory'
  };

  var STATUS_LABEL = {
    unreachable: '不可达',
    bypass: '可绕过',
    mandatory: '必经'
  };

  function isIntegerId(x) {
    return typeof x === 'number' && Number.isInteger(x);
  }

  /* ------------------------------------------------------------------ *
   * 输入解析与规范化
   * ------------------------------------------------------------------ */

  /** 解析 JSON 文本，返回 { raw, error }。 */
  function parseJSONText(text) {
    if (typeof text !== 'string') return { raw: null, error: '输入不是文本' };
    try {
      return { raw: JSON.parse(text), error: null };
    } catch (e) {
      var msg = e && e.message ? e.message : String(e);
      var pos = -1;
      var m = /position\s+(\d+)/i.exec(msg);
      if (m) pos = Number(m[1]);
      return {
        raw: null,
        error: 'JSON 语法错误：' + msg + (pos >= 0 ? '（字符位置 ' + pos + '）' : '')
      };
    }
  }

  /**
   * 把已解析的 JSON 对象规范化为可变模型。
   * 返回 { model, errors:[{path,message}], warnings:[...] }。
   * errors 非空时调用方不应替换当前有效模型。
   */
  function parseModel(raw) {
    var errors = [];
    var warnings = [];

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { model: null, errors: [{ path: '$', message: '根节点必须是 JSON 对象' }], warnings: warnings };
    }

    var rawNodes = Array.isArray(raw.nodes) ? raw.nodes : null;
    if (!rawNodes) errors.push({ path: '$.nodes', message: 'nodes 必须是编号数组' });

    // 顶点集合：以 nodes 声明顺序为准，再补上被引用但未声明的编号（防御性）。
    var nodeIds = [];
    var nodeIndex = new Map();
    var duplicateNodes = new Set();
    function addNodeId(id) {
      if (!isIntegerId(id)) return;
      if (nodeIndex.has(id)) { duplicateNodes.add(id); return; }
      nodeIndex.set(id, nodeIds.length);
      nodeIds.push(id);
    }

    if (rawNodes) {
      for (var i = 0; i < rawNodes.length; i++) {
        var nid = rawNodes[i];
        if (!isIntegerId(nid)) {
          errors.push({ path: '$.nodes[' + i + ']', message: '节点编号必须是整数，实际为 ' + JSON.stringify(nid) });
          continue;
        }
        if (nid < 0) warnings.push({ path: '$.nodes[' + i + ']', message: '节点编号按约定应为非负整数：' + nid });
        addNodeId(nid);
      }
    }
    if (duplicateNodes.size) {
      errors.push({
        path: '$.nodes',
        message: '节点编号重复：' + Array.from(duplicateNodes).slice(0, 10).join(', ') +
          (duplicateNodes.size > 10 ? ' 等' : '')
      });
    }

    // spawns（去重，保序）
    var rawSpawns = Array.isArray(raw.spawns) ? raw.spawns : [];
    if (!Array.isArray(raw.spawns)) errors.push({ path: '$.spawns', message: 'spawns 必须是出生点编号数组（可留空）' });
    var spawnIds = [];
    var spawnSeen = new Set();
    for (var si = 0; si < rawSpawns.length; si++) {
      var sp = rawSpawns[si];
      if (!isIntegerId(sp)) {
        errors.push({ path: '$.spawns[' + si + ']', message: '出生点编号必须是整数：' + JSON.stringify(sp) });
        continue;
      }
      addNodeId(sp);
      if (!spawnSeen.has(sp)) { spawnSeen.add(sp); spawnIds.push(sp); }
    }

    // edges
    var rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
    if (!Array.isArray(raw.edges)) errors.push({ path: '$.edges', message: 'edges 必须是通道数组' });
    var edges = [];
    var edgeById = new Map();
    var duplicateEdgeIds = new Set();
    for (var ei = 0; ei < rawEdges.length; ei++) {
      var re = rawEdges[ei];
      var ep = '$.edges[' + ei + ']';
      if (re === null || typeof re !== 'object' || Array.isArray(re)) {
        errors.push({ path: ep, message: '通道必须是对象 {id,from,to,on}' });
        continue;
      }
      var eid = re.id;
      if (!isIntegerId(eid)) {
        errors.push({ path: ep + '.id', message: '通道编号 id 必须是整数：' + JSON.stringify(eid) });
        continue;
      }
      if (eid < 0) warnings.push({ path: ep + '.id', message: '通道编号按约定应为非负整数：' + eid });
      if (edgeById.has(eid)) duplicateEdgeIds.add(eid);
      if (!isIntegerId(re.from) || !isIntegerId(re.to)) {
        errors.push({ path: ep, message: '通道 ' + eid + ' 的 from/to 必须是整数节点编号' });
        continue;
      }
      addNodeId(re.from);
      addNodeId(re.to);
      var edge = { id: eid, from: re.from, to: re.to, on: re.on === undefined ? true : !!re.on, _u: -1, _v: -1 };
      edges.push(edge);
      edgeById.set(eid, edge);
    }
    if (duplicateEdgeIds.size) {
      errors.push({
        path: '$.edges',
        message: '通道编号重复：' + Array.from(duplicateEdgeIds).slice(0, 10).join(', ') +
          (duplicateEdgeIds.size > 10 ? ' 等' : '')
      });
    }

    // checks
    var rawChecks = Array.isArray(raw.checks) ? raw.checks : [];
    if (!Array.isArray(raw.checks)) errors.push({ path: '$.checks', message: 'checks 必须是教学规则数组' });
    var checks = [];
    for (var ci = 0; ci < rawChecks.length; ci++) {
      var rc = rawChecks[ci];
      var cp = '$.checks[' + ci + ']';
      if (rc === null || typeof rc !== 'object' || Array.isArray(rc)) {
        errors.push({ path: cp, message: '规则必须是对象 {need,target}' });
        continue;
      }
      if (!isIntegerId(rc.need) || !isIntegerId(rc.target)) {
        errors.push({ path: cp, message: '规则的 need/target 必须是整数节点编号' });
        continue;
      }
      addNodeId(rc.need);
      addNodeId(rc.target);
      checks.push({ need: rc.need, target: rc.target, _n: -1, _t: -1 });
    }

    for (var k = 0; k < edges.length; k++) {
      edges[k]._u = nodeIndex.get(edges[k].from);
      edges[k]._v = nodeIndex.get(edges[k].to);
    }
    var spawnIdx = spawnIds.map(function (id) { return nodeIndex.get(id); });
    for (var c2 = 0; c2 < checks.length; c2++) {
      checks[c2]._n = nodeIndex.get(checks[c2].need);
      checks[c2]._t = nodeIndex.get(checks[c2].target);
    }

    var total = nodeIds.length + edges.length + checks.length;
    if (total > MAX_TOTAL_ITEMS) {
      warnings.push({ path: '$', message: '节点+通道+规则合计 ' + total + ' 条，超过约定上限 ' + MAX_TOTAL_ITEMS + '；仍会尝试计算' });
    }

    return {
      model: {
        guide: typeof raw.guide === 'string' ? raw.guide : '',
        sourceName: raw.__sourceName || '',
        nodeIds: nodeIds,
        nodeIndex: nodeIndex,
        spawnIds: spawnIds,
        spawnIdx: spawnIdx,
        edges: edges,
        edgeById: edgeById,
        checks: checks,
        totalItems: total
      },
      errors: errors,
      warnings: warnings
    };
  }

  /* ------------------------------------------------------------------ *
   * 支配点分析（自实现 Cooper-Harvey-Kennedy 迭代不动点）
   *
   * 在“真实节点 + 虚拟根 ROOT（向每个出生点连虚拟边）”的有向图上，
   * 求每个可达顶点的直接支配点 idom，并给出支配树 Euler 序以支持
   * O(1) 的 dominates(a,b) 祖先查询。不依赖任何支配树库。
   * ------------------------------------------------------------------ */

  function computeDominators(model) {
    var nV = model.nodeIds.length;
    var ROOT = nV;                 // 虚拟根在顶点下标空间中的位置
    var N = nV + 1;

    // 邻接 / 反邻接表（下标空间）。平行通道保留为重复邻居；禁用通道不进入。
    var adj = new Array(N);
    var radj = new Array(N);
    for (var i = 0; i < N; i++) { adj[i] = []; radj[i] = []; }

    for (var ei = 0; ei < model.edges.length; ei++) {
      var e = model.edges[ei];
      if (e.on === false) continue;
      adj[e._u].push(e._v);
      radj[e._v].push(e._u);
    }
    for (var si = 0; si < model.spawnIdx.length; si++) {
      var s = model.spawnIdx[si];
      adj[ROOT].push(s);
      radj[s].push(ROOT);
    }

    // ---- 迭代 DFS：求逆后序 RPO（同时得到可达集合），避免深链递归爆栈 ----
    var visited = new Uint8Array(N);
    var post = [];
    var stackV = [ROOT];
    var stackCur = [0];
    visited[ROOT] = 1;
    while (stackV.length) {
      var u = stackV[stackV.length - 1];
      var neighbors = adj[u];
      var ci = stackCur[stackCur.length - 1];
      if (ci < neighbors.length) {
        var v = neighbors[ci];
        stackCur[stackCur.length - 1] = ci + 1;
        if (!visited[v]) {
          visited[v] = 1;
          stackV.push(v);
          stackCur.push(0);
        }
      } else {
        post.push(u);
        stackV.pop();
        stackCur.pop();
      }
    }
    var rpo = post.reverse(); // 逆后序：根在最前
    var rpoPos = new Int32Array(N).fill(-1);
    for (var ri = 0; ri < rpo.length; ri++) rpoPos[rpo[ri]] = ri;

    // ---- CHK 迭代支配点 ----
    // idom[v] = 直接支配点（顶点下标）；-1 表示未定 / 不可达。
    var idom = new Int32Array(N).fill(-1);
    idom[ROOT] = ROOT;

    // 支配树求交：沿当前 idom 链把 a、b 抬到同一 RPO 层后汇合。
    function intersect(a, b) {
      var guard = 0;
      while (rpoPos[a] !== rpoPos[b]) {
        while (rpoPos[a] > rpoPos[b]) {
          a = idom[a];
          if (a < 0) return -1;
          if (++guard > N + 5) return -1;
        }
        while (rpoPos[b] > rpoPos[a]) {
          b = idom[b];
          if (b < 0) return -1;
          if (++guard > N + 5) return -1;
        }
      }
      return a;
    }

    var changed = true;
    var passes = 0;
    var MAX_PASSES = 128;
    while (changed && passes < MAX_PASSES) {
      changed = false;
      passes++;
      for (var oi = 0; oi < rpo.length; oi++) {
        var v = rpo[oi];
        if (v === ROOT) continue;
        var preds = radj[v];
        var newIdom = -1;
        for (var pi = 0; pi < preds.length; pi++) {
          var p = preds[pi];
          if (idom[p] === -1) continue; // 尚未求出（本顺序下的不可达/后处理点）
          if (newIdom === -1) {
            newIdom = p;
          } else {
            newIdom = intersect(newIdom, p);
            if (newIdom === -1) break;
          }
        }
        if (newIdom !== -1 && idom[v] !== newIdom) {
          idom[v] = newIdom;
          changed = true;
        }
      }
    }

    var reachable = new Uint8Array(N);
    for (var rj = 0; rj < rpo.length; rj++) reachable[rpo[rj]] = 1;

    // 映射为“每个真实顶点的直接支配点”（虚拟根自身记 -1）
    var idomVertex = new Int32Array(N).fill(-1);
    for (var vi = 0; vi < rpo.length; vi++) {
      var rv = rpo[vi];
      if (rv !== ROOT && idom[rv] >= 0) idomVertex[rv] = idom[rv];
    }

    // ---- 支配树 Euler 序（O(1) 祖先判定）----
    var children = new Array(N);
    for (var cci = 0; cci < N; cci++) children[cci] = [];
    for (var cv = 0; cv < N; cv++) {
      var par = idomVertex[cv];
      if (par >= 0) children[par].push(cv);
    }
    var tin = new Int32Array(N).fill(-1);
    var tout = new Int32Array(N).fill(-1);
    var eulerTimer = 0;
    var eStackV = [ROOT];
    var eStackI = [0];
    tin[ROOT] = eulerTimer++;
    while (eStackV.length) {
      var eu = eStackV[eStackV.length - 1];
      var eidx = eStackI[eStackI.length - 1];
      var ch = children[eu];
      if (eidx < ch.length) {
        var child = ch[eidx];
        eStackI[eStackI.length - 1] = eidx + 1;
        tin[child] = eulerTimer++;
        eStackV.push(child);
        eStackI.push(0);
      } else {
        tout[eu] = eulerTimer - 1;
        eStackV.pop();
        eStackI.pop();
      }
    }

    function dominates(aIdx, tIdx) {
      if (aIdx < 0 || tIdx < 0) return false;
      if (tin[aIdx] < 0 || tin[tIdx] < 0) return false;
      return tin[aIdx] <= tin[tIdx] && tout[tIdx] <= tout[aIdx];
    }

    return {
      N: N,
      ROOT: ROOT,
      reachable: reachable,
      idomVertex: idomVertex,
      idomRaw: idom,
      tin: tin,
      tout: tout,
      passes: passes,
      converged: !changed,
      dominates: dominates,
      rpo: rpo
    };
  }

  /* ------------------------------------------------------------------ *
   * 全表判定
   * ------------------------------------------------------------------ */

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  function analyze(model) {
    var t0 = nowMs();
    var dom = computeDominators(model);

    var rows = new Array(model.checks.length);
    var counts = { unreachable: 0, bypass: 0, mandatory: 0 };
    var enabledEdges = 0;
    var disabledEdges = 0;
    for (var ei = 0; ei < model.edges.length; ei++) {
      if (model.edges[ei].on === false) disabledEdges++;
      else enabledEdges++;
    }

    for (var i = 0; i < model.checks.length; i++) {
      var c = model.checks[i];
      var status;
      var reason;
      if (!dom.reachable[c._t]) {
        status = STATUS.UNREACHABLE;
        reason = '当前启用通道下，没有任何出生点可到达目标 ' + c.target + '。';
      } else if (dom.dominates(c._n, c._t)) {
        status = STATUS.MANDATORY;
        reason = '从任一出生点到目标 ' + c.target + ' 的每条路线都经过教学点 ' + c.need +
          '（出生点与目标点本身也计入经过）。';
      } else {
        status = STATUS.BYPASS;
        reason = '目标 ' + c.target + ' 可达，但存在不经过教学点 ' + c.need + ' 的路线；点开查看最短绕路。';
      }
      counts[status]++;
      rows[i] = {
        index: i,
        need: c.need,
        target: c.target,
        needIdx: c._n,
        targetIdx: c._t,
        status: status,
        statusLabel: STATUS_LABEL[status],
        reason: reason,
        route: null
      };
    }

    return {
      rows: rows,
      counts: counts,
      dominators: dom,
      enabledEdges: enabledEdges,
      disabledEdges: disabledEdges,
      engineMs: Math.round((nowMs() - t0) * 100) / 100,
      totalItems: model.totalItems
    };
  }

  /* ------------------------------------------------------------------ *
   * 单条规则的最短绕路（通道数最少；同长取通道编号序列字典序最小）
   * ------------------------------------------------------------------ */

  function buildRouteGraph(model, blockedIdx) {
    var N = model.nodeIds.length;
    var out = new Array(N);
    var rev = new Array(N);
    for (var i = 0; i < N; i++) { out[i] = []; rev[i] = []; }
    for (var ei = 0; ei < model.edges.length; ei++) {
      var e = model.edges[ei];
      if (e.on === false) continue;
      if (e._u === blockedIdx || e._v === blockedIdx) continue; // 删除教学点
      out[e._u].push(e);
      rev[e._v].push(e._u);
    }
    for (var oi = 0; oi < N; oi++) out[oi].sort(function (a, b) { return a.id - b.id; });
    return { out: out, rev: rev };
  }

  /**
   * @param ruleOrRow { need, target } 或 analyze 产出的 row
   * @returns {found, length, nodeIds:[], edgeIds:[]}
   */
  function findBypassRoute(model, ruleOrRow) {
    var needId = ruleOrRow.need;
    var targetId = ruleOrRow.target;
    var b = model.nodeIndex.get(needId);
    var t = model.nodeIndex.get(targetId);
    if (b === undefined || t === undefined) {
      return { found: false, reason: '规则引用了不存在的节点', nodeIds: [], edgeIds: [] };
    }
    if (b === t) {
      return { found: false, reason: '教学点与目标点相同，目标点本身计入经过', nodeIds: [], edgeIds: [] };
    }

    var g = buildRouteGraph(model, b);

    // 反图 BFS：rdist[v] = 从 v 到目标 t 的最少通道数
    var rdist = new Int32Array(model.nodeIds.length).fill(-1);
    var queue = [t];
    rdist[t] = 0;
    var qh = 0;
    while (qh < queue.length) {
      var v = queue[qh++];
      var preds = g.rev[v];
      for (var pi = 0; pi < preds.length; pi++) {
        var p = preds[pi];
        if (p === b) continue;
        if (rdist[p] === -1) { rdist[p] = rdist[v] + 1; queue.push(p); }
      }
    }

    // 合格起点：所有出生点，但出生点恰为教学点时，出生即经过，不能作绕路起点
    var sources = [];
    for (var si = 0; si < model.spawnIdx.length; si++) {
      var s = model.spawnIdx[si];
      if (s !== b) sources.push(s);
    }

    var k = -1;
    for (var si2 = 0; si2 < sources.length; si2++) {
      var rd = rdist[sources[si2]];
      if (rd !== -1 && (k === -1 || rd < k)) k = rd;
    }
    if (k === -1) {
      return { found: false, reason: '删除教学点后不存在到目标的路线', nodeIds: [], edgeIds: [] };
    }

    // 零通道路线：某合格出生点就是目标点（出生点与目标点重合）
    if (k === 0) {
      return { found: true, length: 0, nodeIds: [model.nodeIds[t]], edgeIds: [], lexTieBreak: true };
    }

    // 第一步：跨所有能在 k 跳内到目标的合格出生点，取可行首边中编号最小者。
    var first = null;
    for (var si3 = 0; si3 < sources.length; si3++) {
      var s3 = sources[si3];
      if (rdist[s3] !== k) continue;
      var firstEdges = g.out[s3];
      for (var fei = 0; fei < firstEdges.length; fei++) {
        var fe = firstEdges[fei];
        if (rdist[fe._v] === k - 1 && (first === null || fe.id < first.id)) first = fe;
      }
    }
    if (!first) {
      return { found: false, reason: '最短绕路重建失败（首步）', nodeIds: [], edgeIds: [] };
    }

    // 后续每一步：在“rdist 恰好减 1”的出边中取编号最小（邻接已按 id 升序）。
    var pathEdges = [first];
    var cur = first._v;
    var rem = k - 1;
    var guard = 0;
    while (cur !== t) {
      var next = null;
      var outs = g.out[cur];
      for (var oi = 0; oi < outs.length; oi++) {
        var oe = outs[oi];
        if (rdist[oe._v] === rem - 1) { next = oe; break; }
      }
      if (!next) {
        return { found: false, reason: '最短绕路重建失败（中途）', nodeIds: [], edgeIds: pathEdges.map(function (e) { return e.id; }) };
      }
      pathEdges.push(next);
      cur = next._v;
      rem--;
      if (++guard > model.nodeIds.length + 5) {
        return { found: false, reason: '路线重建超出保护上限', nodeIds: [], edgeIds: [] };
      }
    }

    var nodeSeq = [model.nodeIds[first._u]];
    var edgeSeq = [];
    for (var pei = 0; pei < pathEdges.length; pei++) {
      nodeSeq.push(model.nodeIds[pathEdges[pei]._v]);
      edgeSeq.push(pathEdges[pei].id);
    }
    return { found: true, length: k, nodeIds: nodeSeq, edgeIds: edgeSeq, lexTieBreak: true };
  }

  /* ------------------------------------------------------------------ *
   * 导出
   * ------------------------------------------------------------------ */

  function csvCell(v) {
    var s = v == null ? '' : String(v);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  /** 导出整张规则表 CSV。routesCache 可选 Map(index->route) 或普通对象。 */
  function buildCSV(model, analysis, routesCache) {
    var header = ['规则序号', '教学点need', '目标target', '判定状态', '状态说明', '绕路通道数', '绕路通道编号序列', '绕路节点序列'];
    var lines = [header.map(csvCell).join(',')];
    for (var i = 0; i < analysis.rows.length; i++) {
      var r = analysis.rows[i];
      var route = null;
      if (routesCache) route = routesCache instanceof Map ? routesCache.get(i) : routesCache[i];
      var seq = route && route.found ? route.edgeIds.join(' ') : '';
      var nodes = route && route.found ? route.nodeIds.join(' -> ') : '';
      var len = route && route.found ? route.length : '';
      lines.push([i, r.need, r.target, r.statusLabel, r.reason, len, seq, nodes].map(csvCell).join(','));
    }
    return lines.join('\r\n');
  }

  function buildJSON(model, analysis, routesCache, meta) {
    var payload = {
      tool: 'tutorial-route-audit',
      version: VERSION,
      exportedAt: new Date().toISOString(),
      sourceName: model.sourceName || '',
      guide: model.guide || '',
      counts: analysis.counts,
      summary: {
        nodes: model.nodeIds.length,
        edges: model.edges.length,
        checks: model.checks.length,
        totalItems: model.totalItems,
        enabledEdges: analysis.enabledEdges,
        disabledEdges: analysis.disabledEdges
      },
      spawns: model.spawnIds.slice(),
      edges: model.edges.map(function (e) { return { id: e.id, from: e.from, to: e.to, on: e.on !== false }; }),
      rules: analysis.rows.map(function (r) {
        var route = null;
        if (routesCache) route = routesCache instanceof Map ? routesCache.get(r.index) : routesCache[r.index];
        return {
          index: r.index,
          need: r.need,
          target: r.target,
          status: r.status,
          statusLabel: r.statusLabel,
          reason: r.reason,
          bypass: route && route.found ? { length: route.length, edgeIds: route.edgeIds, nodeIds: route.nodeIds } : null
        };
      })
    };
    if (meta && meta.note) payload.note = meta.note;
    return JSON.stringify(payload, null, 2);
  }

  return {
    VERSION: VERSION,
    MAX_TOTAL_ITEMS: MAX_TOTAL_ITEMS,
    STATUS: STATUS,
    STATUS_LABEL: STATUS_LABEL,
    parseJSONText: parseJSONText,
    parseModel: parseModel,
    computeDominators: computeDominators,
    analyze: analyze,
    findBypassRoute: findBypassRoute,
    buildCSV: buildCSV,
    buildJSON: buildJSON
  };
});
