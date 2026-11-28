/*
 * 展陈纸模方片展开核心（纯函数、无 DOM）。
 * 浏览器挂到 globalThis.HingedNet；Node 下可用 require() 直接测试。
 *
 * 输入格式（samples/hinged-panel-net.json）：
 * {
 *   "root": "A",
 *   "faces": { "A": [[x,y,z] × 4], ... },          // 4 个角，按巡回顺序
 *   "hinges": [ ["AC","A",3,"C",0,1,"free"], ... ] // 边ID,片甲,甲边,片乙,乙边,非负整数切割费,模式
 * }
 *
 * 边 i 指从角 i 到角 (i+1)%4。根的四角映到 (0,0)、(1,0)、(1,1)、(0,1)。
 * 候选铰链的两条边必须是同一条物理边、端接方向相反：
 *   faces[a][ea] === faces[b][eb+1] 且 faces[a][ea+1] === faces[b][eb]
 * 每片的同一条物理边最多出现在一条候选铰链里。
 *
 * 合法展开：保留边集合是一棵覆盖所有方片的树；根放平后逐片刚体摆放，
 * 子片贴父边折到外侧（由“逆向端接”唯一确定）；任意两片可共享边或角点，
 * 但内部不得重叠（单位方格 ⇒ 格子互不相同）。
 * 目标：切割费用（被切开的铰链费用之和）最小；同费用时，升序保留边编号序列
 * 字典序最小。边编号 = 边 ID 的 ASCII 序，从 1 起。
 *
 * 错误分两类：kind='format'（格式/几何/端点/占用错误）与 kind='no-solution'。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.HingedNet = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_FACES = 18;
  const MAX_HINGES = 26;
  const MODES = ['free', 'keep', 'cut'];
  const LOCAL = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const ERR = { FORMAT: 'format', NO_SOLUTION: 'no-solution' };
  const DEFAULT_BUDGET_MS = 11000;

  /* ---------------------------- 小工具 ---------------------------- */

  const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isNonNegInt = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  const isPoint = (p) => Array.isArray(p) && p.length === 3 && p.every((c) => typeof c === 'number' && Number.isFinite(c));
  const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  const ptKey = (p) => p[0] + ',' + p[1] + ',' + p[2];
  const asciiCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const fmtPt = (p) => '(' + p.join(',') + ')';
  function formatError(code, message, extra) { const e = { kind: ERR.FORMAT, code, message }; if (extra) Object.assign(e, extra); return e; }
  function noSolutionError(message, extra) { const e = { kind: ERR.NO_SOLUTION, code: 'NO_SOLUTION', message }; if (extra) Object.assign(e, extra); return e; }
  const fail = (error) => ({ ok: false, error });

  /* ---------------------------- 几何校验 ---------------------------- */

  function checkFaceGeometry(corners) {
    if (!Array.isArray(corners) || corners.length !== 4) return { error: '方片须正好 4 个角点' };
    if (!corners.every(isPoint)) return { error: '角点须是 3 个有限数字组成的数组' };
    const axisOf = [];
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      let axis = -1;
      for (let k = 0; k < 3; k++) {
        if (a[k] !== b[k]) {
          if (axis !== -1) return { error: '边必须平行于单一坐标轴' };
          axis = k;
        }
      }
      if (axis === -1) return { error: '方片存在零长边' };
      if (Math.abs(a[axis] - b[axis]) !== 1) return { error: '方片边长必须为 1' };
      axisOf.push(axis);
    }
    for (let i = 0; i < 4; i++) if (axisOf[i] === axisOf[(i + 1) % 4]) return { error: '方片角点未形成轴对齐矩形' };
    const used = new Set(axisOf);
    if (used.size !== 2) return { error: '方片角点未形成轴对齐矩形' };
    let normalAxis = 0;
    while (used.has(normalAxis)) normalAxis++;
    const slab = corners[0][normalAxis];
    for (const c of corners) if (c[normalAxis] !== slab) return { error: '方片角点不在同一平面上（非轴对齐）' };
    // 闭合且为单位正方形：c1−c0 与 c3−c0 是两条单位正交边，c2 = c1 + (c3−c0)
    const e1 = [corners[1][0] - corners[0][0], corners[1][1] - corners[0][1], corners[1][2] - corners[0][2]];
    const e2 = [corners[3][0] - corners[0][0], corners[3][1] - corners[0][1], corners[3][2] - corners[0][2]];
    const l1 = e1[0] * e1[0] + e1[1] * e1[1] + e1[2] * e1[2];
    const l2 = e2[0] * e2[0] + e2[1] * e2[1] + e2[2] * e2[2];
    const dp = e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2];
    if (l1 !== 1 || l2 !== 1 || dp !== 0) return { error: '方片角点未形成单位正方形' };
    for (let k = 0; k < 3; k++) {
      if (corners[2][k] !== corners[1][k] + e2[k]) return { error: '方片角点未形成闭合单位正方形' };
    }
    return { ok: true, normalAxis, slabPos: slab };
  }

  const edgePoints = (corners, i) => [corners[i], corners[(i + 1) % 4]];
  function sameEdgeUndirected(a, b) {
    return (samePoint(a[0], b[0]) && samePoint(a[1], b[1])) || (samePoint(a[0], b[1]) && samePoint(a[1], b[0]));
  }
  const sameEdgeReversed = (a, b) => samePoint(a[0], b[1]) && samePoint(a[1], b[0]);

  /* ---------------------------- 解析 ---------------------------- */

  function parseModel(raw) {
    if (!isPlainObject(raw)) return fail(formatError('BAD_ROOT', '输入必须是 JSON 对象'));
    if (!isPlainObject(raw.faces)) return fail(formatError('BAD_FACES', '缺少 faces 对象'));
    if (!Array.isArray(raw.hinges)) return fail(formatError('BAD_HINGES', '缺少 hinges 数组'));
    if (typeof raw.root !== 'string') return fail(formatError('BAD_ROOT', '缺少 root（方片 ID 字符串）'));

    const faceIds = Object.keys(raw.faces).sort(asciiCompare);
    if (faceIds.length === 0) return fail(formatError('NO_FACES', 'faces 为空'));
    if (faceIds.length > MAX_FACES) return fail(formatError('TOO_MANY_FACES', `方片数 ${faceIds.length} 超过上限 ${MAX_FACES}`));
    for (const id of faceIds) {
      if (!/^[\x21-\x7e]+$/.test(id)) return fail(formatError('BAD_FACE_ID', `方片 ID "${id}" 必须是非空可打印 ASCII`));
    }
    if (!Object.prototype.hasOwnProperty.call(raw.faces, raw.root)) {
      return fail(formatError('BAD_ROOT', `root "${raw.root}" 不在 faces 中`));
    }
    const faceInfo = Object.create(null);
    for (const id of faceIds) {
      const g = checkFaceGeometry(raw.faces[id]);
      if (!g.ok) return fail(formatError('BAD_FACE_GEOMETRY', `方片 ${id} 几何不合法：${g.error}`, { face: id }));
      faceInfo[id] = { normalAxis: g.normalAxis, slabPos: g.slabPos };
    }
    if (raw.hinges.length > MAX_HINGES) return fail(formatError('TOO_MANY_HINGES', `铰链数 ${raw.hinges.length} 超过上限 ${MAX_HINGES}`));

    // 占用键：片 + 该片物理边（用两端点的无序键，避免有向/反向的漏判）
    const usedFaceEdge = new Map();
    const idsSeen = new Set();
    const hinges = [];
    let totalCost = 0;
    for (let idx = 0; idx < raw.hinges.length; idx++) {
      const row = raw.hinges[idx];
      const where = `hinges[${idx}]`;
      if (!Array.isArray(row) || row.length !== 7) return fail(formatError('BAD_HINGE_SHAPE', `${where} 必须是 7 元数组`, { index: idx }));
      const [id, a, ea, b, eb, cost, mode] = row;
      if (typeof id !== 'string' || !/^[\x21-\x7e]+$/.test(id)) {
        return fail(formatError('BAD_HINGE_ID', `${where} 的边 ID 必须是非空可打印 ASCII`, { index: idx }));
      }
      if (idsSeen.has(id)) return fail(formatError('DUP_HINGE_ID', `边 ID "${id}" 重复`, { hingeId: id }));
      idsSeen.add(id);
      if (typeof a !== 'string' || !Object.prototype.hasOwnProperty.call(raw.faces, a)) {
        return fail(formatError('BAD_HINGE_FACE', `${where} (${id}) 的片甲 "${a}" 不存在`, { hingeId: id }));
      }
      if (typeof b !== 'string' || !Object.prototype.hasOwnProperty.call(raw.faces, b)) {
        return fail(formatError('BAD_HINGE_FACE', `${where} (${id}) 的片乙 "${b}" 不存在`, { hingeId: id }));
      }
      if (a === b) return fail(formatError('HINGE_SAME_FACE', `${where} (${id}) 的两端是同一片 ${a}`, { hingeId: id }));
      if (!Number.isInteger(ea) || ea < 0 || ea >= 4) return fail(formatError('BAD_EDGE_INDEX', `${where} (${id}) 的甲边索引 ${ea} 不在 0..3`, { hingeId: id, face: a, edgeIndex: ea }));
      if (!Number.isInteger(eb) || eb < 0 || eb >= 4) return fail(formatError('BAD_EDGE_INDEX', `${where} (${id}) 的乙边索引 ${eb} 不在 0..3`, { hingeId: id, face: b, edgeIndex: eb }));
      if (!isNonNegInt(cost)) return fail(formatError('BAD_COST', `${where} (${id}) 的切割费必须是非负整数`, { hingeId: id }));
      if (typeof mode !== 'string' || !MODES.includes(mode)) return fail(formatError('BAD_MODE', `${where} (${id}) 的模式 "${mode}" 须为 free/keep/cut`, { hingeId: id }));

      const pa = edgePoints(raw.faces[a], ea);
      const pb = edgePoints(raw.faces[b], eb);
      if (!sameEdgeUndirected(pa, pb)) {
        return fail(formatError(
          'EDGE_MISMATCH',
          `铰链 ${id} 端点错配：${a} 的边 ${ea} [${fmtPt(pa[0])}–${fmtPt(pa[1])}] 与 ${b} 的边 ${eb} [${fmtPt(pb[0])}–${fmtPt(pb[1])}] 不是同一条物理边`,
          { hingeId: id, a, ea, b, eb, edgeA: pa, edgeB: pb, reason: 'not-same-edge' },
        ));
      }
      if (!sameEdgeReversed(pa, pb)) {
        return fail(formatError(
          'EDGE_MISMATCH',
          `铰链 ${id} 端点朝向错配：${a} 的边 ${ea} 与 ${b} 的边 ${eb} 是同一条物理边，但两端未逆向相接`,
          { hingeId: id, a, ea, b, eb, edgeA: pa, edgeB: pb, reason: 'not-reversed' },
        ));
      }
      const ka = a + '#' + edgeKey(pa);
      const kb = b + '#' + edgeKey(pb);
      if (usedFaceEdge.has(ka)) {
        return fail(formatError('EDGE_ALREADY_USED',
          `片 ${a} 的边 ${ea} 已由铰链 ${usedFaceEdge.get(ka)} 占用（同一片的同一条边最多参加一条候选）`,
          { hingeId: id, face: a, edgeIndex: ea, otherHinge: usedFaceEdge.get(ka) }));
      }
      if (usedFaceEdge.has(kb)) {
        return fail(formatError('EDGE_ALREADY_USED',
          `片 ${b} 的边 ${eb} 已由铰链 ${usedFaceEdge.get(kb)} 占用（同一片的同一条边最多参加一条候选）`,
          { hingeId: id, face: b, edgeIndex: eb, otherHinge: usedFaceEdge.get(kb) }));
      }
      usedFaceEdge.set(ka, id);
      usedFaceEdge.set(kb, id);

      hinges.push({ id, a, ea, b, eb, cost, mode, inputIndex: idx });
      totalCost += cost;
    }

    hinges.sort((x, y) => asciiCompare(x.id, y.id));
    hinges.forEach((h, i) => { h.rank = i + 1; });
    const hingeById = Object.create(null);
    for (const h of hinges) hingeById[h.id] = h;

    return {
      ok: true,
      model: { root: raw.root, faceIds, faces: raw.faces, faceInfo, hinges, hingeById, totalCost, warnings: [] },
    };
  }

  function edgeKey(pair) {
    const a = ptKey(pair[0]), b = ptKey(pair[1]);
    return a < b ? a + '~' + b : b + '~' + a;
  }

  /* ---------------------------- 刚体摆放 ---------------------------- */

  function rotate(d, s, t) {
    d = ((d % 4) + 4) % 4;
    for (let k = 0; k < d; k++) { const ns = -t; t = s; s = ns; }
    return [s, t];
  }
  function placedCorners(pl) {
    const out = [];
    for (let k = 0; k < 4; k++) {
      const r = rotate(pl.d, LOCAL[k][0], LOCAL[k][1]);
      out.push([r[0] + pl.tx, r[1] + pl.ty]);
    }
    return out;
  }
  function cellOf(pl) {
    let minx = Infinity, miny = Infinity;
    for (const p of placedCorners(pl)) { if (p[0] < minx) minx = p[0]; if (p[1] < miny) miny = p[1]; }
    return [minx, miny];
  }
  /**
   * 子片贴父边：子角 eb → 父角 ea+1，子角 eb+1 → 父角 ea（与父边反向重合）。
   * 由候选边的逆向端接，这唯一地把子片折到父片外侧。
   */
  function placeChild(parentPl, ea, eb) {
    const P = placedCorners(parentPl);
    const targetA = P[(ea + 1) % 4];
    const targetB = P[ea];
    const lj = LOCAL[eb], lj1 = LOCAL[(eb + 1) % 4];
    const vlocX = lj1[0] - lj[0], vlocY = lj1[1] - lj[1];
    const vplX = targetB[0] - targetA[0], vplY = targetB[1] - targetA[1];
    let d = -1;
    for (let r = 0; r < 4; r++) {
      const rv = rotate(r, vlocX, vlocY);
      if (rv[0] === vplX && rv[1] === vplY) { d = r; break; }
    }
    if (d < 0) throw new Error('internal: no rotation');
    const rl = rotate(d, lj[0], lj[1]);
    return { d, tx: targetA[0] - rl[0], ty: targetA[1] - rl[1] };
  }

  // 预计算所有 (父边, 子边) 的局部刚体变换：父片在原点、角 0 在 (0,0)
  const CHILD_D = new Int8Array(16);
  const CHILD_X = new Int8Array(16);
  const CHILD_Y = new Int8Array(16);
  for (let ea = 0; ea < 4; ea++) {
    for (let eb = 0; eb < 4; eb++) {
      const t = placeChild({ d: 0, tx: 0, ty: 0 }, ea, eb);
      const k = ea * 4 + eb;
      CHILD_D[k] = t.d; CHILD_X[k] = t.tx; CHILD_Y[k] = t.ty;
    }
  }

  /**
   * 依据保留边集合摆放全部方片。返回
   *   { ok:true, placements:Map, cells:Map, cellsByKey:Map, order:[], parent:Map }
   * 或 { ok:false, reason, message }。
   */
  function layoutTree(model, keptIds) {
    const n = model.faceIds.length;
    const adj = new Map();
    for (const id of model.faceIds) adj.set(id, []);
    for (const hid of keptIds) {
      const h = model.hingeById[hid];
      if (!h) return { ok: false, reason: 'unknown-hinge', message: `未知铰链 ${hid}` };
      adj.get(h.a).push({ to: h.b, myEdge: h.ea, theirEdge: h.eb });
      adj.get(h.b).push({ to: h.a, myEdge: h.eb, theirEdge: h.ea });
    }
    const placements = new Map();
    const parent = new Map();
    const order = [model.root];
    placements.set(model.root, { d: 0, tx: 0, ty: 0 });
    parent.set(model.root, null);
    for (let qi = 0; qi < order.length; qi++) {
      const f = order[qi];
      for (const step of adj.get(f)) {
        if (placements.has(step.to)) {
          if (parent.get(f) !== step.to) return { ok: false, reason: 'cycle', message: '保留边含环，不是树' };
          continue;
        }
        placements.set(step.to, placeChild(placements.get(f), step.myEdge, step.theirEdge));
        parent.set(step.to, f);
        order.push(step.to);
      }
    }
    if (keptIds.length !== n - 1) {
      return { ok: false, reason: 'kept-edge-count', message: `保留边数 ${keptIds.length} 不等于片数−1 (${n - 1})` };
    }
    if (placements.size !== n) {
      return { ok: false, reason: 'disconnected', message: `保留边不是覆盖所有方片的树（仅 ${placements.size}/${n} 片连通）` };
    }
    const cells = new Map();
    const cellsByKey = new Map();
    for (const f of model.faceIds) {
      const c = cellOf(placements.get(f));
      cells.set(f, c);
      const key = c[0] + ',' + c[1];
      if (cellsByKey.has(key)) {
        return { ok: false, reason: 'overlap', message: `方片 ${f} 与 ${cellsByKey.get(key)} 落在同一格 (${key})，内部重叠` };
      }
      cellsByKey.set(key, f);
    }
    return { ok: true, placements, cells, cellsByKey, order, parent };
  }

  /* ---------------------------- 求解 ---------------------------- */

  // 比较两个升序编号序列（数字，逐项字典序）
  function cmpRankLists(a, b) {
    if (!b) return -1;
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  }

  /**
   * solve(model, {budgetMs, now}) 返回：
   *   { status:'ok', kept, cut, cutCost, keptCost, layout, order, parent, search }
   *   | { status:'no-solution', message, detail, search }
   *   | { status:'timeout', message, search }
   *
   * 枚举自由边的子集（必留边预先并入），回滚并查集剪掉成环分支；
   * 选满 n−1 条边（含全部必留边）时做刚体摆放与格子重叠校验。
   * 目标：保留边费用和最大；同价按升序保留边编号序列字典序最小。
   */
  function solve(model, opts) {
    opts = opts || {};
    const budgetMs = typeof opts.budgetMs === 'number' ? opts.budgetMs : DEFAULT_BUDGET_MS;
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const t0 = now();
    const faceIds = model.faceIds;
    const n = faceIds.length;
    const hinges = model.hinges;

    const keepList = hinges.filter((h) => h.mode === 'keep');
    const freeList = hinges.filter((h) => h.mode === 'free');
    const cutList = hinges.filter((h) => h.mode === 'cut');
    const forcedCutCost = cutList.reduce((s, h) => s + h.cost, 0);
    const baseSearch = {
      nodes: 0, leaves: 0, validLeaves: 0, timedOut: false, elapsedMs: 0,
      budgetMs, forcedCutCost, freeEdges: freeList.length, keptForced: keepList.length,
    };
    const failNo = (message, detail) => ({
      status: 'no-solution', message, detail,
      search: Object.assign({}, baseSearch, { elapsedMs: now() - t0 }),
    });

    // 必留边无环
    {
      const uf = new UnionFind(faceIds);
      for (const h of keepList) {
        if (!uf.union(h.a, h.b)) {
          return failNo(`必留边中存在环：加入 ${h.id} 后闭合成环，保留边无法成为树`, { type: 'keep-cycle', hingeId: h.id });
        }
      }
    }
    if (keepList.length > n - 1) {
      return failNo(`必留边数 ${keepList.length} 超过树所需的 ${n - 1} 条`, { type: 'too-many-kept' });
    }
    const needFromFree = n - 1 - keepList.length;

    const faceIndex = new Map();
    faceIds.forEach((f, i) => faceIndex.set(f, i));
    const rootIdx = faceIndex.get(model.root);

    // 候选边（keep + free）的紧凑数组；方向统一为「从 u 接出到 v」
    const all = keepList.concat(freeList);
    const M = all.length;
    const eU = new Int32Array(M), eV = new Int32Array(M);
    const eEU = new Int8Array(M), eEV = new Int8Array(M);
    const eCost = new Float64Array(M);
    const eRank = new Int32Array(M);
    const eKeep = new Uint8Array(M);
    for (let i = 0; i < M; i++) {
      const h = all[i];
      eU[i] = faceIndex.get(h.a); eV[i] = faceIndex.get(h.b);
      eEU[i] = h.ea; eEV[i] = h.eb;
      eCost[i] = h.cost; eRank[i] = h.rank; eKeep[i] = h.mode === 'keep' ? 1 : 0;
    }
    // 自由边在 all 中的下标（keep 在前，free 在后且保持 all 的原始顺序）
    const keepCount = keepList.length;
    const freeIdxInAll = [];
    for (let i = 0; i < M; i++) if (!eKeep[i]) freeIdxInAll.push(i);
    // 按费用降序尝试，利于尽早找到高分解，收紧上界（不影响正确性与决胜）
    freeIdxInAll.sort((x, y) => (eCost[y] - eCost[x]) || (eRank[x] - eRank[y]));
    const F = freeIdxInAll.length;
    const order = Int32Array.from(freeIdxInAll);
    const suffix = new Float64Array(F + 1);
    for (let i = F - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + Math.max(0, eCost[order[i]]);
    const keepProfit = keepList.reduce((s, h) => s + h.cost, 0);

    // 并查集（回滚，禁止路径压缩）
    const par = new Int32Array(n);
    const rnk = new Int16Array(n);
    for (let i = 0; i < n; i++) { par[i] = i; rnk[i] = 0; }
    function find(x) { while (par[x] !== x) x = par[x]; return x; }
    function unionRollback(a, b) {
      const ra = find(a), rb = find(b);
      if (ra === rb) return null;
      let root, child, oldRank = 0;
      if (rnk[ra] < rnk[rb]) { child = ra; root = rb; }
      else if (rnk[ra] > rnk[rb]) { child = rb; root = ra; }
      else { child = rb; root = ra; oldRank = rnk[ra]; rnk[ra]++; }
      par[child] = root;
      return { child, root, oldRank };
    }
    for (let i = 0; i < keepCount; i++) unionRollback(eU[i], eV[i]);

    /* ---- 叶子布局：无分配、基于标记数组 ---- */
    const GRID = 2 * n + 3;
    const GRID_OFF = n + 1;
    const occ = new Int32Array(GRID * GRID); // 0 = 空；否则 = 时间戳
    let stamp = 0;
    const visStamp = new Int32Array(n);
    const pD = new Int8Array(n), pX = new Int32Array(n), pY = new Int32Array(n);
    const cX = new Int32Array(n), cY = new Int32Array(n);
    const head = new Int32Array(n);
    const toArr = new Int32Array(M * 2);
    const myE = new Int8Array(M * 2);
    const thE = new Int8Array(M * 2);
    const nxt = new Int32Array(M * 2);
    const stack = new Int32Array(n * 2);
    let keepEdgeIdx = null; // 填充于下方
    keepEdgeIdx = [];
    for (let i = 0; i < M; i++) if (eKeep[i]) keepEdgeIdx.push(i);

    let bestProfit = -Infinity;
    let bestRanks = null;
    let bestSel = null;      // 选中的边（all 下标）
    let bestSnap = null;     // {d,x,y,cx,cy}
    let nodes = 0, leaves = 0, validLeaves = 0;
    let timedOut = false;
    const chosen = [];       // all 下标（仅自由边）

    function tryLayout(selEdges, selLen) {
      stamp++;
      head.fill(-1);
      for (let k = 0; k < selLen; k++) {
        const i = selEdges[k];
        const a = eU[i], b = eV[i];
        // a -> b
        let p = k * 2;
        toArr[p] = b; myE[p] = eEU[i]; thE[p] = eEV[i]; nxt[p] = head[a]; head[a] = p;
        // b -> a
        p = k * 2 + 1;
        toArr[p] = a; myE[p] = eEV[i]; thE[p] = eEU[i]; nxt[p] = head[b]; head[b] = p;
      }
      let sp = 0;
      stack[sp++] = rootIdx;
      visStamp[rootIdx] = stamp;
      pD[rootIdx] = 0; pX[rootIdx] = 0; pY[rootIdx] = 0;
      cX[rootIdx] = 0; cY[rootIdx] = 0;
      occ[GRID_OFF * GRID + GRID_OFF] = stamp;
      let seen = 1;
      while (sp > 0) {
        const f = stack[--sp];
        const fd = pD[f], fx = pX[f], fy = pY[f];
        for (let p = head[f]; p !== -1; p = nxt[p]) {
          const g = toArr[p];
          if (visStamp[g] === stamp) continue; // 树中只会回指父片（并查集已保证无环）
          const k = myE[p] * 4 + thE[p];
          const cd = CHILD_D[k];
          const lx = CHILD_X[k], ly = CHILD_Y[k];
          const r = rotate(fd, lx, ly);
          const gd = (fd + cd) & 3;
          const gx = r[0] + fx, gy = r[1] + fy;
          // 子片格子：局部最小角 + 平移
          const minLx = MINX[gd], minLy = MINY[gd];
          const ccx = gx + minLx, ccy = gy + minLy;
          const oi = (ccy + GRID_OFF) * GRID + (ccx + GRID_OFF);
          if (oi < 0 || oi >= occ.length) return false;
          if (occ[oi] === stamp) return false; // 重叠
          occ[oi] = stamp;
          visStamp[g] = stamp;
          pD[g] = gd; pX[g] = gx; pY[g] = gy; cX[g] = ccx; cY[g] = ccy;
          seen++;
          stack[sp++] = g;
        }
      }
      return seen === n;
    }

    // 复用缓冲，避免每个叶子分配（满额下叶子可达十几万）
    const selBuf = new Int32Array(M);
    const rankBuf = new Int32Array(n - 1);
    const tmpD = new Int8Array(n), tmpX = new Int32Array(n), tmpY = new Int32Array(n);
    const tmpCX = new Int32Array(n), tmpCY = new Int32Array(n);

    function consider() {
      leaves++;
      let len = 0;
      for (let k = 0; k < keepCount; k++) selBuf[len++] = keepEdgeIdx[k];
      for (let k = 0; k < chosen.length; k++) selBuf[len++] = chosen[k];
      if (!tryLayout(selBuf, len)) return;
      validLeaves++;
      let profit = keepProfit;
      for (let k = 0; k < len; k++) {
        const ei = selBuf[k];
        rankBuf[k] = eRank[ei];
        if (!eKeep[ei]) profit += eCost[ei];
      }
      // 编号升序（插入排序：n≤18）
      for (let a = 1; a < len; a++) {
        const v = rankBuf[a];
        let b = a - 1;
        while (b >= 0 && rankBuf[b] > v) { rankBuf[b + 1] = rankBuf[b]; b--; }
        rankBuf[b + 1] = v;
      }
      let better = false;
      if (profit > bestProfit) better = true;
      else if (profit === bestProfit && cmpRankLists(rankBuf.subarray(0, len), bestRanks) < 0) better = true;
      if (better) {
        bestProfit = profit;
        bestRanks = Array.from(rankBuf.subarray(0, len));
        bestSel = Int32Array.from(selBuf.subarray(0, len));
        tmpD.set(pD); tmpX.set(pX); tmpY.set(pY); tmpCX.set(cX); tmpCY.set(cY);
        bestSnap = { d: tmpD.slice(), x: tmpX.slice(), y: tmpY.slice(), cx: tmpCX.slice(), cy: tmpCY.slice() };
      }
    }

    function rec(i, cnt, profit) {
      if (timedOut) return;
      if ((++nodes & 511) === 0 && now() - t0 > budgetMs) { timedOut = true; return; }
      if (cnt === needFromFree) { consider(); return; }
      if (F - i < needFromFree - cnt) return;
      if (bestRanks !== null && keepProfit + profit + suffix[i] < bestProfit) return;
      const ei = order[i];
      const rb = unionRollback(eU[ei], eV[ei]);
      if (rb) {
        chosen.push(ei);
        rec(i + 1, cnt + 1, profit + eCost[ei]);
        chosen.pop();
        par[rb.child] = rb.child;
        rnk[rb.root] = rb.oldRank;
        if (timedOut) return;
      }
      rec(i + 1, cnt, profit);
    }

    rec(0, 0, 0);

    const search = {
      nodes, leaves, validLeaves, timedOut, elapsedMs: now() - t0, budgetMs,
      forcedCutCost, freeEdges: F, keptForced: keepCount,
    };
    if (timedOut) {
      return {
        status: 'timeout',
        message: `搜索在 ${budgetMs}ms 预算内未完成（访问 ${nodes} 个节点，找到 ${validLeaves} 棵合法展开），无法确认最优`,
        search,
      };
    }
    if (!bestSel) {
      return {
        status: 'no-solution',
        message: '合法输入无解：不存在既满足必留/必切、又是不重叠展开的保留边树',
        detail: { type: 'no-unfoldable-tree' },
        search,
      };
    }

    // 由最佳快照组装布局
    const placements = new Map();
    const cells = new Map();
    const cellsByKey = new Map();
    for (let i = 0; i < n; i++) {
      const id = faceIds[i];
      placements.set(id, { d: bestSnap.d[i], tx: bestSnap.x[i], ty: bestSnap.y[i] });
      cells.set(id, [bestSnap.cx[i], bestSnap.cy[i]]);
      cellsByKey.set(bestSnap.cx[i] + ',' + bestSnap.cy[i], id);
    }
    const keptIds = [];
    for (let k = 0; k < bestSel.length; k++) keptIds.push(all[bestSel[k]].id);
    keptIds.sort(asciiCompare);
    const keptSet = new Set(keptIds);
    const parent = new Map();
    const bfs = [model.root];
    parent.set(model.root, null);
    const adj2 = new Map();
    for (const id of faceIds) adj2.set(id, []);
    for (const h of hinges) if (keptSet.has(h.id)) { adj2.get(h.a).push(h.b); adj2.get(h.b).push(h.a); }
    for (let qi = 0; qi < bfs.length; qi++) {
      for (const nb of adj2.get(bfs[qi])) {
        if (!parent.has(nb)) { parent.set(nb, bfs[qi]); bfs.push(nb); }
      }
    }
    const cut = hinges.filter((h) => !keptSet.has(h.id)).map((h) => h.id).sort(asciiCompare);
    const cutCost = hinges.filter((h) => !keptSet.has(h.id)).reduce((s, h) => s + h.cost, 0);
    return {
      status: 'ok',
      kept: keptIds,
      cut,
      cutCost,
      keptCost: bestProfit,
      layout: { ok: true, placements, cells, cellsByKey, order: bfs, parent },
      order: bfs,
      parent,
      search,
    };
  }

  // 局部旋转后四个角的最小坐标，用于从刚体变换直接得格子
  const MINX = new Int8Array(4);
  const MINY = new Int8Array(4);
  for (let d = 0; d < 4; d++) {
    let mnx = 0, mny = 0;
    for (let k = 0; k < 4; k++) {
      const r = rotate(d, LOCAL[k][0], LOCAL[k][1]);
      mnx = Math.min(mnx, r[0]); mny = Math.min(mny, r[1]);
    }
    MINX[d] = mnx; MINY[d] = mny;
  }

  class UnionFind {
    constructor(items) { this.parent = new Map(); for (const it of items) this.parent.set(it, it); }
    find(x) {
      let r = x;
      while (this.parent.get(r) !== r) r = this.parent.get(r);
      while (this.parent.get(x) !== r) { const nx = this.parent.get(x); this.parent.set(x, r); x = nx; }
      return r;
    }
    union(a, b) {
      const ra = this.find(a), rb = this.find(b);
      if (ra === rb) return false;
      this.parent.set(ra, rb);
      return true;
    }
  }

  /* ---------------------------- 校验给定集合 ---------------------------- */

  function validateKept(model, keptIds) {
    const set = new Set(keptIds);
    const problems = [];
    for (const h of model.hinges) {
      if (h.mode === 'keep' && !set.has(h.id)) problems.push({ kind: 'constraint', message: `必留边 ${h.id} 未保留` });
      if (h.mode === 'cut' && set.has(h.id)) problems.push({ kind: 'constraint', message: `必切边 ${h.id} 被保留` });
    }
    const laid = layoutTree(model, keptIds);
    if (!laid.ok) problems.push({ kind: laid.reason, message: laid.message });
    return { ok: problems.length === 0, problems, layout: laid.ok ? laid : null };
  }

  /* ---------------------------- 导出 ---------------------------- */

  function boundsOf(layout) {
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const [, c] of layout.cells) {
      minx = Math.min(minx, c[0]); miny = Math.min(miny, c[1]);
      maxx = Math.max(maxx, c[0] + 1); maxy = Math.max(maxy, c[1] + 1);
    }
    return { minX: minx, minY: miny, maxX: maxx, maxY: maxy, width: maxx - minx, height: maxy - miny };
  }

  function buildLayoutJson(model, solution) {
    if (!solution || solution.status !== 'ok') {
      return { status: solution ? solution.status : 'no-solution', message: solution ? solution.message || null : null };
    }
    const { layout } = solution;
    const keptSet = new Set(solution.kept);
    const faces = model.faceIds.map((id) => {
      const pl = layout.placements.get(id);
      const cell = layout.cells.get(id);
      return {
        id,
        rotation: pl.d,
        cell: { x: cell[0], y: cell[1] },
        parent: layout.parent.get(id) || null,
        corners: placedCorners(pl),
      };
    });
    const cells = {};
    for (const id of model.faceIds) { const c = layout.cells.get(id); cells[id] = [c[0], c[1]]; }
    return {
      status: 'ok',
      root: model.root,
      faces,
      cells,
      hinges: model.hinges.map((h) => ({
        id: h.id,
        number: h.rank,
        pair: keptSet.has(h.id) ? null : h.rank,
        a: h.a, edgeA: h.ea,
        b: h.b, edgeB: h.eb,
        cost: h.cost,
        mode: h.mode,
        kept: keptSet.has(h.id),
        cut: !keptSet.has(h.id),
      })),
      kept: solution.kept.slice(),
      cut: solution.cut.slice(),
      cutCost: solution.cutCost,
      keptCost: solution.keptCost,
      bounds: boundsOf(layout),
      notes: [
        'cell 为整数格：以根片展开后左下角为原点，单位 1。',
        'rotation 为逆时针 90° 次数；corners 为展开后的二维物理坐标。',
        'number = 按边 ID 的 ASCII 序从 1 起的边编号。',
        'pair = 裁切配对号：仅被切开的铰链有值，两侧边共用该号（等于其边编号）。',
      ],
    };
  }

  /**
   * 生成 SVG：单位格 → square 像素；y 轴翻转保持屏幕方向。
   * 保留边画实线（折线）；切开边在两片各自的边上画虚线，并标注相同的配对号，
   * 便于裁剪后配对。切开边两侧在展开图上通常并不相邻。
   */
  function buildSvg(model, solution, opts) {
    opts = opts || {};
    const SQUARE = opts.square || 96;
    const PAD = opts.pad || 54;
    const TOP = 46;
    if (!solution || solution.status !== 'ok') {
      const msg = escapeXml((solution && solution.message) || (solution && solution.status) || '无解');
      return `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="150" viewBox="0 0 760 150">`
        + `<rect width="760" height="150" fill="#ffffff"/>`
        + `<text x="28" y="54" font-family="sans-serif" font-size="16" font-weight="700" fill="#b00020">无法导出布局</text>`
        + `<text x="28" y="88" font-family="sans-serif" font-size="13" fill="#444">${msg}</text></svg>`;
    }
    const { layout } = solution;
    const b = boundsOf(layout);
    const W = Math.max(560, b.width * SQUARE + PAD * 2);
    const H = b.height * SQUARE + PAD * 2 + TOP;
    const sx = (x) => PAD + (x - b.minX) * SQUARE;
    const sy = (y) => TOP + PAD + (b.maxY - y) * SQUARE;
    const keptSet = new Set(solution.kept);
    const out = [];

    out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(W)}" height="${fmt(H)}" viewBox="0 0 ${fmt(W)} ${fmt(H)}" role="img" aria-label="纸模展开图">`);
    out.push(`<rect width="${fmt(W)}" height="${fmt(H)}" fill="#ffffff"/>`);
    out.push(`<text x="${fmt(PAD)}" y="29" font-family="sans-serif" font-size="15" font-weight="700" fill="#1c2430">纸模展开图 · 根 ${escapeXml(model.root)} · 切割费 ${solution.cutCost}</text>`);

    // 面片
    out.push('<g id="faces" stroke-linejoin="round">');
    for (const id of model.faceIds) {
      const cs = placedCorners(layout.placements.get(id));
      let d = '';
      cs.forEach((p, i) => { d += `${i === 0 ? 'M' : 'L'}${fmt(sx(p[0]))},${fmt(sy(p[1]))} `; });
      d += 'Z';
      const isRoot = id === model.root;
      out.push(`<path d="${d}" fill="${isRoot ? '#fff3df' : '#f6f8fb'}" stroke="#2b3440" stroke-width="1.5" data-face="${escapeXml(id)}"/>`);
    }
    out.push('</g>');

    // 面片 ID
    out.push(`<g id="face-labels" font-family="sans-serif" font-size="${fmt(Math.round(SQUARE * 0.22))}" fill="#24405f" text-anchor="middle" dominant-baseline="central">`);
    for (const id of model.faceIds) {
      const c = layout.cells.get(id);
      out.push(`<text x="${fmt(sx(c[0] + 0.5))}" y="${fmt(sy(c[1] + 0.5))}" data-face-label="${escapeXml(id)}">${escapeXml(id)}</text>`);
    }
    out.push('</g>');

    // 铰链
    out.push('<g id="hinges">');
    for (const h of model.hinges) {
      const kept = keptSet.has(h.id);
      const segA = edgeLine(layout, h.a, h.ea, sx, sy);
      const stroke = kept ? '#8a5a2b' : '#cf3a3a';
      const dash = kept ? '' : ' stroke-dasharray="9 6"';
      const width = kept ? 5 : 3.4;
      out.push(lineTag(segA, stroke, width, dash, h.id, kept ? 'fold' : 'cut', kept ? null : h.rank));
      if (kept) {
        // 折线：中线内侧标边 ID
        smallId(out, layout, h.a, segA, '#6b4319', h.id, sx, sy);
      } else {
        const segB = edgeLine(layout, h.b, h.eb, sx, sy);
        out.push(lineTag(segB, stroke, width, dash, h.id, 'cutB', h.rank));
        // 两侧配对号：各自朝本片中心偏
        pairBadge(out, layout, h.a, segA, h.rank, sx, sy);
        pairBadge(out, layout, h.b, segB, h.rank, sx, sy);
      }
    }
    out.push('</g>');

    // 图例 / 摘要（底部两行，避免与图形重叠）
    const ly1 = H - 40, ly2 = H - 20;
    out.push('<g font-family="sans-serif" font-size="12.5" fill="#333">');
    out.push(`<line x1="${fmt(PAD)}" y1="${fmt(ly1)}" x2="${fmt(PAD + 38)}" y2="${fmt(ly1)}" stroke="#8a5a2b" stroke-width="5"/>`);
    out.push(`<text x="${fmt(PAD + 46)}" y="${fmt(ly1 + 4)}">保留（折）</text>`);
    out.push(`<line x1="${fmt(PAD + 168)}" y1="${fmt(ly1)}" x2="${fmt(PAD + 206)}" y2="${fmt(ly1)}" stroke="#cf3a3a" stroke-width="3.4" stroke-dasharray="9 6"/>`);
    out.push(`<text x="${fmt(PAD + 214)}" y="${fmt(ly1 + 4)}">切开：两侧配对号相同</text>`);
    out.push(`<text x="${fmt(PAD)}" y="${fmt(ly2 + 4)}" font-size="11.5" fill="#555">保留边：${escapeXml(solution.kept.join(' ') || '（无）')}</text>`);
    out.push(`<text x="${fmt(W - PAD)}" y="${fmt(ly2 + 4)}" font-size="11.5" fill="#555" text-anchor="end">切割费 ${solution.cutCost}</text>`);
    out.push('</g>');
    out.push('</svg>');
    return out.join('\n');
  }

  function edgeLine(layout, face, edgeIdx, sx, sy) {
    const cs = placedCorners(layout.placements.get(face));
    const p0 = cs[edgeIdx], p1 = cs[(edgeIdx + 1) % 4];
    return { x0: sx(p0[0]), y0: sy(p0[1]), x1: sx(p1[0]), y1: sy(p1[1]) };
  }

  function lineTag(seg, stroke, width, dash, hid, side, pair) {
    return `<line x1="${fmt(seg.x0)}" y1="${fmt(seg.y0)}" x2="${fmt(seg.x1)}" y2="${fmt(seg.y1)}" `
      + `stroke="${stroke}" stroke-width="${width}" stroke-linecap="round"${dash} `
      + `data-hinge="${escapeXml(hid)}" data-side="${side}"${pair != null ? ` data-pair="${pair}"` : ''}/>`;
  }

  function inwardNormal(layout, face, seg, sx, sy) {
    const cell = layout.cells.get(face);
    const cx = sx(cell[0] + 0.5), cy = sy(cell[1] + 0.5);
    const mx = (seg.x0 + seg.x1) / 2, my = (seg.y0 + seg.y1) / 2;
    let nx = cx - mx, ny = cy - my;
    const nl = Math.hypot(nx, ny) || 1;
    return { mx, my, nx: nx / nl, ny: ny / nl };
  }

  function pairBadge(out, layout, face, seg, num, sx, sy) {
    const { mx, my, nx, ny } = inwardNormal(layout, face, seg, sx, sy);
    const lx = mx + nx * 17, ly = my + ny * 17;
    out.push('<g font-family="sans-serif" text-anchor="middle" dominant-baseline="central">');
    out.push(`<rect x="${fmt(lx - 13)}" y="${fmt(ly - 10.5)}" width="26" height="21" rx="6" fill="#ffffff" stroke="#cf3a3a" stroke-width="1.3"/>`);
    out.push(`<text x="${fmt(lx)}" y="${fmt(ly)}" font-size="12.5" font-weight="700" fill="#a41f1f" data-pair="${num}" data-pair-face="${escapeXml(face)}">${num}</text>`);
    out.push('</g>');
  }

  function smallId(out, layout, face, seg, fill, hid, sx, sy) {
    const { mx, my, nx, ny } = inwardNormal(layout, face, seg, sx, sy);
    out.push(`<text x="${fmt(mx + nx * 13)}" y="${fmt(my + ny * 13)}" font-family="sans-serif" font-size="9.5" fill="${fill}" text-anchor="middle" dominant-baseline="central" data-hinge-id="${escapeXml(hid)}">${escapeXml(hid)}</text>`);
  }

  const fmt = (v) => String(Math.round(v * 1000) / 1000);
  function escapeXml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
  }

  return {
    MAX_FACES, MAX_HINGES, MODES, ERR, DEFAULT_BUDGET_MS,
    parseModel, layoutTree, placeChild, placedCorners, cellOf,
    solve, validateKept, buildLayoutJson, buildSvg, boundsOf,
    asciiCompare, cmpRankLists, checkFaceGeometry, UnionFind,
  };
});
