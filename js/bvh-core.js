/*
 * bvh-core.js — 确定性 16 桶 Binned SAH BVH、帧间 Refit、预算内精确最优子树重建、射线遍历。
 * 纯算法核心：不依赖 DOM，浏览器（window.BVHCore）与 Node（module.exports）均可用。
 * 规则见 samples/bvh-budget-cases.zip 内 spec.md。
 */
const BVHCore = (() => {
  'use strict';

  const NUM_BINS = 16;
  const EPS_SPAN = 1e-9;      // 质心跨度退化阈值
  const EPS_SPLIT_TIE = 1e-12; // 切分代价平手阈值
  const EPS_SA = 1e-12;        // SA(B) 有效阈值
  const EPS_GAIN = 1e-12;      // 候选子树最小净降幅
  const EPS_GAIN_TIE = 1e-9;   // 总降幅平手阈值
  const EPS_T_ENTER = 1e-12;   // 子节点进入距离平手阈值
  const EPS_MT = 1e-9;         // Möller–Trumbore 行列式容差
  const EPS_T_HIT = 1e-12;     // 同 t 判定阈值

  const MAX_PRIMS = 4096;
  const MAX_BUDGET = 512;

  /* ---------------- 基础几何 ---------------- */

  function saOf(bmin, bmax) {
    const dx = bmax[0] - bmin[0], dy = bmax[1] - bmin[1], dz = bmax[2] - bmin[2];
    return 2 * (dx * dy + dy * dz + dz * dx);
  }

  /* ---------------- 输入校验与帧预处理 ---------------- */

  function validateCase(data) {
    if (!data || typeof data !== 'object') throw new Error('输入不是合法 JSON 对象');
    const sah = data.sah;
    if (!sah) throw new Error('缺少 sah 配置');
    if (sah.num_bins !== NUM_BINS) throw new Error('num_bins 必须固定为 16');
    for (const k of ['c_trav', 'c_isect']) {
      if (typeof sah[k] !== 'number' || !isFinite(sah[k])) throw new Error('sah.' + k + ' 非法');
    }
    if (!Number.isInteger(sah.max_leaf) || sah.max_leaf < 1) throw new Error('sah.max_leaf 非法');
    if (!Array.isArray(data.frames) || data.frames.length < 1) throw new Error('frames 为空');
    const n0 = data.frames[0].primitives.length;
    if (n0 < 1 || n0 > MAX_PRIMS) throw new Error('图元数须为 1..' + MAX_PRIMS + '，实际 ' + n0);
    for (const f of data.frames) {
      if (!Array.isArray(f.primitives)) throw new Error('帧缺少 primitives');
      if (f.primitives.length !== n0) throw new Error('各帧图元数不一致');
      const seen = new Set();
      for (const p of f.primitives) {
        if (!Number.isInteger(p.id) || p.id < 0 || p.id >= n0) throw new Error('图元 id 须为 0..N-1');
        if (seen.has(p.id)) throw new Error('图元 id 重复: ' + p.id);
        seen.add(p.id);
        for (const vk of ['v0', 'v1', 'v2']) {
          const v = p[vk];
          if (!Array.isArray(v) || v.length !== 3 || v.some(x => typeof x !== 'number' || !isFinite(x))) {
            throw new Error('图元 ' + p.id + ' 顶点非法');
          }
        }
      }
    }
    if (!Array.isArray(data.rays)) throw new Error('缺少 rays 数组');
    for (const r of data.rays) {
      for (const k of ['origin', 'dir']) {
        if (!Array.isArray(r[k]) || r[k].length !== 3 || r[k].some(x => typeof x !== 'number' || !isFinite(x))) {
          throw new Error('射线 ' + r.id + ' 的 ' + k + ' 非法');
        }
      }
      if (!(r.tmin <= r.tmax)) throw new Error('射线 ' + r.id + ' 的 tmin/tmax 非法');
    }
    return true;
  }

  function prepareFrame(frame) {
    const prims = frame.primitives;
    const n = prims.length;
    const bmin = new Array(n), bmax = new Array(n), cent = new Array(n), tris = new Array(n);
    const idToIdx = new Map();
    for (let i = 0; i < n; i++) {
      const p = prims[i];
      idToIdx.set(p.id, i);
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      const vs = [p.v0, p.v1, p.v2];
      for (const v of vs) {
        for (let a = 0; a < 3; a++) {
          if (v[a] < mn[a]) mn[a] = v[a];
          if (v[a] > mx[a]) mx[a] = v[a];
        }
      }
      bmin[i] = mn; bmax[i] = mx;
      cent[i] = [0.5 * (mn[0] + mx[0]), 0.5 * (mn[1] + mx[1]), 0.5 * (mn[2] + mx[2])];
      tris[i] = [p.v0, p.v1, p.v2];
    }
    return { n, bmin, bmax, cent, tris, idToIdx };
  }

  /* ---------------- 16 桶 Binned SAH 构树 ---------------- */

  function makeLeaf(node, primIds) {
    node.prims = primIds.slice().sort((a, b) => a - b);
    node.count = node.prims.length;
    return node;
  }

  // 对图元集合 primIds（图元 id 数组）递归构树，返回未编号的子树根。
  function buildSubtree(primIds, F, sah) {
    const N = primIds.length;
    const bmin = [Infinity, Infinity, Infinity], bmax = [-Infinity, -Infinity, -Infinity];
    const cmin = [Infinity, Infinity, Infinity], cmax = [-Infinity, -Infinity, -Infinity];
    for (const id of primIds) {
      const i = F.idToIdx.get(id);
      const pbmin = F.bmin[i], pbmax = F.bmax[i], c = F.cent[i];
      for (let a = 0; a < 3; a++) {
        if (pbmin[a] < bmin[a]) bmin[a] = pbmin[a];
        if (pbmax[a] > bmax[a]) bmax[a] = pbmax[a];
        if (c[a] < cmin[a]) cmin[a] = c[a];
        if (c[a] > cmax[a]) cmax[a] = c[a];
      }
    }
    const node = {
      bmin, bmax, sa: saOf(bmin, bmax),
      left: null, right: null, prims: null, count: 0,
      weight: N, id: -1, subRaw: 0,
    };
    if (N <= sah.max_leaf) return makeLeaf(node, primIds);

    let anyAxis = false;
    let bestCost = Infinity, bestAxis = -1, bestS = -1;
    const saB = node.sa;
    for (let axis = 0; axis < 3; axis++) {
      const span = cmax[axis] - cmin[axis];
      if (span <= EPS_SPAN) continue;
      anyAxis = true;
      const cnt = new Array(NUM_BINS).fill(0);
      const bbMin = [], bbMax = [];
      for (let b = 0; b < NUM_BINS; b++) {
        bbMin.push([Infinity, Infinity, Infinity]);
        bbMax.push([-Infinity, -Infinity, -Infinity]);
      }
      for (const id of primIds) {
        const i = F.idToIdx.get(id);
        let b = Math.floor(NUM_BINS * (F.cent[i][axis] - cmin[axis]) / span);
        if (b > NUM_BINS - 1) b = NUM_BINS - 1;
        else if (b < 0) b = 0;
        cnt[b]++;
        const pbmin = F.bmin[i], pbmax = F.bmax[i];
        for (let a = 0; a < 3; a++) {
          if (pbmin[a] < bbMin[b][a]) bbMin[b][a] = pbmin[a];
          if (pbmax[a] > bbMax[b][a]) bbMax[b][a] = pbmax[a];
        }
      }
      // 前缀（左）与后缀（右）桶合并
      const preCnt = new Array(NUM_BINS + 1).fill(0);
      const preMin = [null], preMax = [null];
      for (let b = 0; b < NUM_BINS; b++) {
        preCnt[b + 1] = preCnt[b] + cnt[b];
        const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
        if (b > 0) {
          for (let a = 0; a < 3; a++) { mn[a] = preMin[b][a]; mx[a] = preMax[b][a]; }
        }
        for (let a = 0; a < 3; a++) {
          if (bbMin[b][a] < mn[a]) mn[a] = bbMin[b][a];
          if (bbMax[b][a] > mx[a]) mx[a] = bbMax[b][a];
        }
        preMin.push(mn); preMax.push(mx);
      }
      const sufCnt = new Array(NUM_BINS + 1).fill(0);
      const sufMin = new Array(NUM_BINS + 1).fill(null);
      const sufMax = new Array(NUM_BINS + 1).fill(null);
      sufMin[NUM_BINS] = [Infinity, Infinity, Infinity];
      sufMax[NUM_BINS] = [-Infinity, -Infinity, -Infinity];
      for (let b = NUM_BINS - 1; b >= 0; b--) {
        sufCnt[b] = sufCnt[b + 1] + cnt[b];
        const mn = sufMin[b + 1].slice(), mx = sufMax[b + 1].slice();
        for (let a = 0; a < 3; a++) {
          if (bbMin[b][a] < mn[a]) mn[a] = bbMin[b][a];
          if (bbMax[b][a] > mx[a]) mx[a] = bbMax[b][a];
        }
        sufMin[b] = mn; sufMax[b] = mx;
      }
      if (saB <= EPS_SA) continue;
      for (let s = 1; s <= NUM_BINS - 1; s++) {
        const nl = preCnt[s], nr = sufCnt[s];
        if (nl === 0 || nr === 0) continue;
        const saL = saOf(preMin[s], preMax[s]);
        const saR = saOf(sufMin[s], sufMax[s]);
        const cost = sah.c_trav + (saL * nl + saR * nr) / saB * sah.c_isect;
        if (cost < bestCost - EPS_SPLIT_TIE) {
          bestCost = cost; bestAxis = axis; bestS = s;
        }
      }
    }

    if (bestAxis >= 0 && bestCost < sah.c_isect * N) {
      const span = cmax[bestAxis] - cmin[bestAxis];
      const leftIds = [], rightIds = [];
      for (const id of primIds) {
        const i = F.idToIdx.get(id);
        let b = Math.floor(NUM_BINS * (F.cent[i][bestAxis] - cmin[bestAxis]) / span);
        if (b > NUM_BINS - 1) b = NUM_BINS - 1;
        else if (b < 0) b = 0;
        if (b < bestS) leftIds.push(id); else rightIds.push(id);
      }
      node.left = buildSubtree(leftIds, F, sah);
      node.right = buildSubtree(rightIds, F, sah);
      return node;
    }
    if (!anyAxis) {
      // 三轴质心跨度全退化：按 id 升序平分
      const sorted = primIds.slice().sort((a, b) => a - b);
      const mid = Math.floor(N / 2);
      node.left = buildSubtree(sorted.slice(0, mid), F, sah);
      node.right = buildSubtree(sorted.slice(mid), F, sah);
      return node;
    }
    return makeLeaf(node, primIds);
  }

  // 前序 DFS（根 -> 左 -> 右）连续编号
  function assignIds(root) {
    let next = 0;
    const st = [root];
    while (st.length) {
      const n = st.pop();
      n.id = next++;
      if (n.right) st.push(n.right);
      if (n.left) st.push(n.left);
    }
  }

  // 自底向上重算 weight 与 SubRawSAH（要求 node.sa 已是最新）
  function computeMetrics(root, sah) {
    function rec(n) {
      if (n.prims) {
        n.weight = n.count;
        n.subRaw = n.sa * n.count * sah.c_isect;
      } else {
        rec(n.left); rec(n.right);
        n.weight = n.left.weight + n.right.weight;
        n.subRaw = n.sa * sah.c_trav + n.left.subRaw + n.right.subRaw;
      }
    }
    rec(root);
  }

  function treeSAH(root) {
    const saRoot = saOf(root.bmin, root.bmax);
    return saRoot === 0 ? (root.subRaw === 0 ? 0 : Infinity) : root.subRaw / saRoot;
  }

  /* ---------------- 帧间 Refit ---------------- */

  function refit(root, F) {
    function rec(n) {
      if (n.prims) {
        const bmin = [Infinity, Infinity, Infinity], bmax = [-Infinity, -Infinity, -Infinity];
        for (const id of n.prims) {
          const i = F.idToIdx.get(id);
          for (let a = 0; a < 3; a++) {
            if (F.bmin[i][a] < bmin[a]) bmin[a] = F.bmin[i][a];
            if (F.bmax[i][a] > bmax[a]) bmax[a] = F.bmax[i][a];
          }
        }
        n.bmin = bmin; n.bmax = bmax;
      } else {
        rec(n.left); rec(n.right);
        for (let a = 0; a < 3; a++) {
          n.bmin[a] = Math.min(n.left.bmin[a], n.right.bmin[a]);
          n.bmax[a] = Math.max(n.left.bmax[a], n.right.bmax[a]);
        }
      }
      n.sa = saOf(n.bmin, n.bmax);
    }
    rec(root);
  }

  /* ---------------- 候选子树与增益 ---------------- */

  function collectIds(n) {
    const out = [];
    const st = [n];
    while (st.length) {
      const x = st.pop();
      if (x.prims) {
        for (const p of x.prims) out.push(p);
      } else {
        st.push(x.left); st.push(x.right);
      }
    }
    return out;
  }

  // 对所有 w(u) <= B 的内部节点，用最新图元独立重建候选子树并计算净降幅。
  function collectCandidates(root, F, sah, B) {
    const cands = [];
    function walk(n) {
      if (n.prims) return;
      if (n.weight <= B) {
        const ids = collectIds(n);
        const newRoot = buildSubtree(ids, F, sah);
        computeMetrics(newRoot, sah);
        const gain = n.subRaw - newRoot.subRaw;
        if (gain > EPS_GAIN) cands.push({ node: n, gain, newRoot });
      }
      walk(n.left); walk(n.right);
    }
    walk(root);
    return cands;
  }

  /* ---------------- 预算内精确最优子树选择（树上背包 DP） ----------------
   * f(u, b) = 子树 u 内、预算 b 下的最优 {gain, weight, 决策}
   *   取 u：gain(u)（要求 u 为候选且 w(u) <= b），子孙不可再取 —— 天然满足互不祖先约束
   *   不取：左右子树预算分配的最优合并
   * 比较序：总降幅大者优先；差 <= 1e-9 时占图元少者优先；再平手按节点号升序列表字典序。
   */
  function selectOptimal(root, cands, B) {
    if (cands.length === 0 || B <= 0) return [];
    const candMap = new Map();
    for (const c of cands) candMap.set(c.node, c);

    function listOf(cell) {
      if (cell.list) return cell.list;
      let l;
      if (cell.kind === 'take') l = [cell.node.id];
      else if (cell.kind === 'zero') l = [];
      else if (cell.kind === 'pass') l = listOf(cell.src);
      else { // comb：合并两个已升序列表
        const a = listOf(cell.l), b = listOf(cell.r);
        l = [];
        let i = 0, j = 0;
        while (i < a.length && j < b.length) l.push(a[i] <= b[j] ? a[i++] : b[j++]);
        while (i < a.length) l.push(a[i++]);
        while (j < b.length) l.push(b[j++]);
      }
      cell.list = l;
      return l;
    }

    function better(a, b) { // a 严格优于 b？
      if (a.gain > b.gain + EPS_GAIN_TIE) return true;
      if (b.gain > a.gain + EPS_GAIN_TIE) return false;
      if (a.weight !== b.weight) return a.weight < b.weight;
      const la = listOf(a), lb = listOf(b);
      const m = Math.min(la.length, lb.length);
      for (let i = 0; i < m; i++) {
        if (la[i] !== lb[i]) return la[i] < lb[i];
      }
      return la.length < lb.length;
    }

    const ZERO = () => ({ gain: 0, weight: 0, kind: 'zero', list: null });

    function dp(n) {
      const L = n.left ? dp(n.left) : null;
      const R = n.right ? dp(n.right) : null;
      const cand = candMap.get(n);
      const isCand = cand !== undefined;
      if (!isCand && !L && !R) return null;
      const cap = Math.min(B, n.weight);
      const capL = L ? L.cells.length - 1 : -1;
      const capR = R ? R.cells.length - 1 : -1;
      const cells = new Array(cap + 1);
      for (let b = 0; b <= cap; b++) {
        let best;
        if (!L && !R) {
          best = ZERO();
        } else if (!R) {
          const src = L.cells[Math.min(b, capL)];
          best = { gain: src.gain, weight: src.weight, kind: 'pass', src, list: null };
        } else if (!L) {
          const src = R.cells[Math.min(b, capR)];
          best = { gain: src.gain, weight: src.weight, kind: 'pass', src, list: null };
        } else {
          best = null;
          const lo = Math.max(0, b - capR), hi = Math.min(b, capL);
          for (let b1 = lo; b1 <= hi; b1++) {
            const lc = L.cells[b1], rc = R.cells[b - b1];
            const c = { gain: lc.gain + rc.gain, weight: lc.weight + rc.weight, kind: 'comb', l: lc, r: rc, list: null };
            if (!best || better(c, best)) best = c;
          }
        }
        if (isCand && n.weight <= b) {
          const tk = { gain: cand.gain, weight: n.weight, kind: 'take', node: n, list: null };
          if (better(tk, best)) best = tk;
        }
        cells[b] = best;
      }
      return { cells };
    }

    const table = dp(root);
    if (!table) return [];
    const bestCell = table.cells[table.cells.length - 1];
    const out = [];
    (function rec(cell) {
      if (cell.kind === 'take') out.push(candMap.get(cell.node));
      else if (cell.kind === 'pass') rec(cell.src);
      else if (cell.kind === 'comb') { rec(cell.l); rec(cell.r); }
    })(bestCell);
    return out;
  }

  /* ---------------- 应用重建 ---------------- */

  function applyRebuilds(root, selected, sah) {
    if (selected.length === 0) return root;
    const rep = new Map();
    for (const s of selected) rep.set(s.node, s.newRoot);
    function rec(n) {
      const r = rep.get(n);
      if (r) return r;
      if (!n.prims) {
        n.left = rec(n.left);
        n.right = rec(n.right);
      }
      return n;
    }
    const newRoot = rec(root);
    assignIds(newRoot);
    computeMetrics(newRoot, sah);
    return newRoot;
  }

  /* ---------------- 射线遍历 ---------------- */

  // Slab 包围盒求交（使用原始 dir）；命中 [tmin, tmax] 返回进入距离，否则 null。
  function slabEnter(bmin, bmax, o, d, tmin, tmax) {
    let tEnter = -Infinity, tExit = Infinity;
    for (let a = 0; a < 3; a++) {
      const da = d[a];
      if (da === 0) {
        if (o[a] < bmin[a] || o[a] > bmax[a]) return null;
      } else {
        let t1 = (bmin[a] - o[a]) / da, t2 = (bmax[a] - o[a]) / da;
        if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
        if (t1 > tEnter) tEnter = t1;
        if (t2 < tExit) tExit = t2;
      }
    }
    if (tEnter > tExit || tExit < tmin || tEnter > tmax) return null;
    return tEnter;
  }

  // 双面 Möller–Trumbore，命中 [tmin, bestT] 返回 t，否则 null。
  function triHit(v0, v1, v2, o, d, tmin, bestT) {
    const e1x = v1[0] - v0[0], e1y = v1[1] - v0[1], e1z = v1[2] - v0[2];
    const e2x = v2[0] - v0[0], e2y = v2[1] - v0[1], e2z = v2[2] - v0[2];
    const px = d[1] * e2z - d[2] * e2y;
    const py = d[2] * e2x - d[0] * e2z;
    const pz = d[0] * e2y - d[1] * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det > -EPS_MT && det < EPS_MT) return null;
    const inv = 1 / det;
    const tx = o[0] - v0[0], ty = o[1] - v0[1], tz = o[2] - v0[2];
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) return null;
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv;
    if (v < 0 || u + v > 1) return null;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t < tmin || t > bestT) return null;
    return t;
  }

  // 先近后远遍历，按当前最近命中剪枝；返回精确计数。
  function traceRay(root, ray, F) {
    const o = ray.origin, d = ray.dir, tmin = ray.tmin;
    let bestT = ray.tmax, bestId = -1;
    let visited = 0, triTests = 0;
    const t0 = slabEnter(root.bmin, root.bmax, o, d, tmin, bestT);
    if (t0 === null) return { hit_prim_id: -1, hit_t: null, visited_nodes: 0, tri_tests: 0 };
    const st = [[root, t0]];
    while (st.length) {
      const top = st.pop();
      const n = top[0], te = top[1];
      if (te > bestT) continue; // 剪枝，不计入 visited_nodes
      visited++;
      if (n.prims) {
        for (const pid of n.prims) {
          const tri = F.tris[F.idToIdx.get(pid)];
          triTests++;
          const t = triHit(tri[0], tri[1], tri[2], o, d, tmin, bestT);
          if (t !== null) {
            if (bestId === -1 || t < bestT - EPS_T_HIT || pid < bestId) {
              bestT = t; bestId = pid;
            }
          }
        }
      } else {
        const tl = slabEnter(n.left.bmin, n.left.bmax, o, d, tmin, bestT);
        const tr = slabEnter(n.right.bmin, n.right.bmax, o, d, tmin, bestT);
        if (tl !== null && tr !== null) {
          if (tl < tr - EPS_T_ENTER) { st.push([n.right, tr]); st.push([n.left, tl]); }
          else if (tr < tl - EPS_T_ENTER) { st.push([n.left, tl]); st.push([n.right, tr]); }
          else { st.push([n.right, tr]); st.push([n.left, tl]); } // 平手先左
        } else if (tl !== null) {
          st.push([n.left, tl]);
        } else if (tr !== null) {
          st.push([n.right, tr]);
        }
      }
    }
    return { hit_prim_id: bestId, hit_t: bestId === -1 ? null : bestT, visited_nodes: visited, tri_tests: triTests };
  }

  /* ---------------- 整序列推进 ---------------- */

  function clampBudget(b) {
    b = Math.floor(Number(b));
    if (!isFinite(b) || b < 0) b = 0;
    if (b > MAX_BUDGET) b = MAX_BUDGET;
    return b;
  }

  function cloneTree(n) {
    const c = {
      bmin: n.bmin.slice(), bmax: n.bmax.slice(), sa: n.sa,
      left: null, right: null,
      prims: n.prims ? n.prims.slice() : null, count: n.count,
      weight: n.weight, id: n.id, subRaw: n.subRaw,
    };
    if (n.left) { c.left = cloneTree(n.left); c.right = cloneTree(n.right); }
    return c;
  }

  // 从第 0 帧初始构树开始逐帧推进，返回每帧结果（含导出字段与计时）。
  // opts.snapshot 为真时，每帧附带 refit_tree / rebuilt_tree 快照与 rebuilt_roots（重建子树根新编号）。
  function runSequence(data, budget, opts) {
    opts = opts || {};
    validateCase(data);
    const now = opts.nowFn || (() => Date.now());
    const snapshot = !!opts.snapshot;
    const sah = data.sah;
    const B = clampBudget(budget);
    const frames = data.frames.map(prepareFrame);
    const allIds = data.frames[0].primitives.map(p => p.id);

    const traceAll = (tree, F) => data.rays.map(r => traceRay(tree, r, F));

    let tree = buildSubtree(allIds, frames[0], sah);
    assignIds(tree);
    computeMetrics(tree, sah);

    const results = [];
    {
      const sah0 = treeSAH(tree);
      const rays0 = traceAll(tree, frames[0]);
      const entry = {
        frame_index: 0, budget: B,
        refit_sah: sah0, rebuilt_sah: sah0,
        selected_nodes: [], used_budget: 0,
        ray_stats: data.rays.map((r, i) => ({ ray_id: r.id, refit: rays0[i], rebuilt: rays0[i] })),
        update_ms: 0,
      };
      if (snapshot) {
        entry.refit_tree = cloneTree(tree);
        entry.rebuilt_tree = cloneTree(tree);
        entry.rebuilt_roots = [];
      }
      results.push(entry);
    }

    for (let f = 1; f < frames.length; f++) {
      const F = frames[f];
      const t0 = now();
      refit(tree, F);
      computeMetrics(tree, sah);
      const refitSAH = treeSAH(tree);
      const refitRays = traceAll(tree, F); // 纯 Refit 树（重建前）的射线统计

      const refitSnap = snapshot ? cloneTree(tree) : null;
      const cands = collectCandidates(tree, F, sah, B);
      const selected = selectOptimal(tree, cands, B);
      const used = selected.reduce((a, s) => a + s.node.weight, 0);
      const selIds = selected.map(s => s.node.id).sort((a, b) => a - b);

      tree = applyRebuilds(tree, selected, sah);
      const rebuiltSAH = treeSAH(tree);
      const rebuiltRays = traceAll(tree, F);
      const ms = now() - t0;

      const entry = {
        frame_index: f, budget: B,
        refit_sah: refitSAH, rebuilt_sah: rebuiltSAH,
        selected_nodes: selIds, used_budget: used,
        ray_stats: data.rays.map((r, i) => ({ ray_id: r.id, refit: refitRays[i], rebuilt: rebuiltRays[i] })),
        update_ms: ms,
      };
      if (snapshot) {
        entry.refit_tree = refitSnap;
        entry.rebuilt_tree = cloneTree(tree);
        entry.rebuilt_roots = selected.map(s => s.newRoot.id).sort((a, b) => a - b);
      }
      results.push(entry);
    }
    return { results, finalTree: tree };
  }

  // 导出 JSON（严格按 spec §6 字段）
  function exportResults(data, budget, results) {
    return {
      budget: clampBudget(budget),
      frames: results.map(r => ({
        frame_index: r.frame_index,
        budget: r.budget,
        refit_sah: r.refit_sah,
        rebuilt_sah: r.rebuilt_sah,
        selected_nodes: r.selected_nodes,
        used_budget: r.used_budget,
        ray_stats: r.ray_stats,
      })),
    };
  }

  return {
    EPS: { EPS_SPAN, EPS_SPLIT_TIE, EPS_GAIN, EPS_GAIN_TIE, EPS_T_ENTER, EPS_MT, EPS_T_HIT },
    MAX_PRIMS, MAX_BUDGET,
    saOf, validateCase, prepareFrame,
    buildSubtree, assignIds, computeMetrics, treeSAH, refit,
    collectIds, collectCandidates, selectOptimal, applyRebuilds,
    slabEnter, triHit, traceRay,
    clampBudget, runSequence, exportResults, cloneTree,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = BVHCore;
