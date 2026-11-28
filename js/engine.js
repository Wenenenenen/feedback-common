/*
 * 正交二值层片复原引擎（无外部依赖；浏览器 / Node / Worker 共用）
 *
 * 问题：给定 H 行、W 列的二值矩阵，行和 rowSums、列和 colSums，以及若干
 * 锁定为 1（锁黑）或锁定为 0（锁白）的格子，求：
 *   1) 是否可行；
 *   2) 若可行，按行展开、0 在 1 之前的字典序最小解（下称 P4 顺序）；
 *   3) 每一格在全部可行解中的取值：必白 / 必黑 / 两者皆可。
 *
 * 算法（全部自实现，不调用现成的最大流或匹配库）：
 *
 *   · 可行性 = 带上下界的二分流。先做直接超限检查（行/列需求超过容量、
 *     锁黑数超过需求、总行和≠总列和）；再在“扣掉锁格后的剩余需求”上
 *     用自写 Dinic 求行→列的最大流，满流即可行。
 *   · 不可行且非直接超限时，取残量网络中从源可达的行集合 R 与列集合 C
 *     （最小割的行侧），得到容量反证：
 *         Σ_{行∈R} 剩余需求  >  Σ_{列∈C} 剩余容量 + Σ_{行∈R,列∉C} 可用空格数
 *     左侧的行单独看都不超限，所以必须靠“行集 + 列集”才能解释。
 *   · 字典序最小：从任一可行解出发，按 P4 顺序逐格判断。若当前格为 1，
 *     在“尚未定格的空格”构成的交替有向图上找一条从该行到该列的通路；
 *     找到就把通路上所有格取反（行和、列和都不变，该格由 1 变 0），
 *     再定格。所有格只定格一次，故为 O(HW·(H+W))。
 *   · 逐格分类：在“未锁格 + P4 解取向”构成的交替有向图上求强连通分量，
 *     行节点与列节点同属一个分量 ⇔ 该格可经交替环翻转 ⇔ 存在另一可行解
 *     在该格取反值；否则该格在全部可行解中固定为首解取值。这一判据与
 *     P4 解无关（任一可行解都给出相同的可达性关系），所以分类是对全体
 *     可行解的判断，而非对某一个解的判断。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OrthoDensity = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CLS_WHITE = 0, CLS_BLACK = 1, CLS_EITHER = 2;
  const CLS_NAME = ['white', 'black', 'either'];

  // ---------------------------------------------------------------- Dinic
  function MaxFlow(n) {
    this.n = n;
    this.head = new Int32Array(n).fill(-1);
    this.to = [];
    this.cap = [];
    this.nxt = [];
  }
  MaxFlow.prototype.addEdge = function (u, v, c) {
    this.to.push(v); this.cap.push(c); this.nxt.push(this.head[u]); this.head[u] = this.to.length - 1;
    this.to.push(u); this.cap.push(0); this.nxt.push(this.head[v]); this.head[v] = this.to.length - 1;
    return this.to.length - 2;
  };
  MaxFlow.prototype.maxflow = function (s, t) {
    // 本网络是 源→行→列→汇 的三层图，分层路径长度恒为 3，递归深度很小。
    const n = this.n, to = this.to, cap = this.cap, nxt = this.nxt, head = this.head;
    const level = new Int32Array(n), it = new Int32Array(n), q = new Int32Array(n);
    let flow = 0;
    function bfs() {
      level.fill(-1); level[s] = 0;
      let qh = 0, qt = 0; q[qt++] = s;
      while (qh < qt) {
        const u = q[qh++];
        for (let e = head[u]; e !== -1; e = nxt[e]) {
          if (cap[e] > 0 && level[to[e]] < 0) { level[to[e]] = level[u] + 1; q[qt++] = to[e]; }
        }
      }
      return level[t] >= 0;
    }
    function dfs(u, f) {
      if (u === t) return f;
      for (; it[u] !== -1; it[u] = nxt[it[u]]) {
        const e = it[u], v = to[e];
        if (cap[e] > 0 && level[v] === level[u] + 1) {
          const r = dfs(v, f < cap[e] ? f : cap[e]);
          if (r > 0) { cap[e] -= r; cap[e ^ 1] += r; return r; }
        }
      }
      return 0;
    }
    while (bfs()) {
      for (let i = 0; i < n; i++) it[i] = head[i];
      let f;
      while ((f = dfs(s, 1 << 30)) > 0) flow += f;
    }
    return flow;
  };

  // -------------------------------------------------------- 输入规范化
  /*
   * 输入（与 samples/orthogonal-density.json 一致）：
   *   {
   *     row_sums:    number[W]，第 y 行的黑格数，
   *     column_sums: number[H]，第 x 列的黑格数，
   *     locked_black: [[x, y], ...]——锁黑格（x 为列、y 为行，从 0 开始），
   *     locked_white: [[x, y], ...]——锁白格
   *   }
   * 输出规模不超过 160×160。
   * 返回 { H, W, rowSums, colSums, black:Set(id), white:Set(id) } 或抛错。
   * 格子 id = y * W + x。
   */
  const MAX_SIDE = 160;
  function normalize(input) {
    if (!input || typeof input !== 'object') throw new Error('输入必须是 JSON 对象');
    const rs = input.row_sums, cs = input.column_sums;
    if (!Array.isArray(rs) || !Array.isArray(cs)) throw new Error('row_sums / column_sums 必须是数组');
    const H = rs.length, W = cs.length;
    if (H < 1 || W < 1) throw new Error('至少要有 1 行 1 列');
    if (H > MAX_SIDE || W > MAX_SIDE) throw new Error(`尺寸不得超过 ${MAX_SIDE}×${MAX_SIDE}（当前 ${H}×${W}）`);

    const rowSums = new Int32Array(H);
    const colSums = new Int32Array(W);
    for (let y = 0; y < H; y++) {
      const v = rs[y];
      if (!Number.isInteger(v)) throw new Error(`第 ${y} 行的和必须是整数（得到 ${JSON.stringify(v)}）`);
      if (v < 0) throw new Error(`第 ${y} 行的和不能为负数（${v}）`);
      rowSums[y] = v;
    }
    for (let x = 0; x < W; x++) {
      const v = cs[x];
      if (!Number.isInteger(v)) throw new Error(`第 ${x} 列的和必须是整数（得到 ${JSON.stringify(v)}）`);
      if (v < 0) throw new Error(`第 ${x} 列的和不能为负数（${v}）`);
      colSums[x] = v;
    }
    const black = new Set(), white = new Set();
    function readLocks(list, name, set) {
      if (list === undefined || list === null) return;
      if (!Array.isArray(list)) throw new Error(`${name} 必须是 [[x,y], ...] 数组`);
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!Array.isArray(item) || item.length !== 2) throw new Error(`${name}[${i}] 必须是 [x,y] 坐标对`);
        const x = item[0], y = item[1];
        if (!Number.isInteger(x) || !Number.isInteger(y)) throw new Error(`${name}[${i}] 坐标必须是整数`);
        if (x < 0 || x >= W || y < 0 || y >= H) {
          throw new Error(`${name}[${i}] 坐标 [${x},${y}] 超出 ${W}×${H} 网格（x∈[0,${W - 1}], y∈[0,${H - 1}]）`);
        }
        set.add(y * W + x);
      }
    }
    readLocks(input.locked_black, 'locked_black', black);
    readLocks(input.locked_white, 'locked_white', white);
    for (const id of black) {
      if (white.has(id)) {
        const x = id % W, y = (id - x) / W;
        throw new Error(`格 [${x},${y}] 同时被锁黑和锁白`);
      }
    }
    return { H, W, rowSums, colSums, black, white };
  }

  function toCoords(id, W) {
    const x = id % W;
    return [x, (id - x) / W];
  }

  // ------------------------------------------------------------ 主分析
  /*
   * 返回：
   *   不可行（阶段一，直接超限）：
   *     { feasible:false, phase:'direct', violations:[{scope:'row'|'column'|'total', index, ...}] }
   *   不可行（阶段二，锁格消去后仍无解）：
   *     { feasible:false, phase:'residual', witness:{...} }
   *   可行：
   *     { feasible:true, size:{H,W}, first:{...}, cls:Uint8Array, stats, timings }
   *
   * cls[id] ∈ {0 必白, 1 必黑, 2 两者皆可}，基于全部可行解。
   */
  function analyse(input) {
    const { H, W, rowSums, colSums, black, white } = normalize(input);
    const t0 = now();
    const N = H * W;

    // ---------- 阶段一：不经过流动的直接超限 ----------
    const violations = [];
    const blackRow = new Int32Array(H), blackCol = new Int32Array(W);
    const whiteRow = new Int32Array(H), whiteCol = new Int32Array(W);
    for (const id of black) { const x = id % W, y = (id - x) / W; blackRow[y]++; blackCol[x]++; }
    for (const id of white) { const x = id % W, y = (id - x) / W; whiteRow[y]++; whiteCol[x]++; }

    for (let y = 0; y < H; y++) {
      if (blackRow[y] > rowSums[y]) {
        violations.push({
          scope: 'row', index: y, kind: 'lock-exceeds-demand',
          detail: `第 ${y} 行锁黑 ${blackRow[y]} 格，已超过行和 ${rowSums[y]}`,
          locked: blackRow[y], demand: rowSums[y],
        });
      }
      const usable = W - whiteRow[y];
      if (rowSums[y] > usable) {
        violations.push({
          scope: 'row', index: y, kind: 'demand-exceeds-capacity',
          detail: `第 ${y} 行需要 ${rowSums[y]} 个黑格，扣掉 ${whiteRow[y]} 个锁白后只剩 ${usable} 格可用`,
          demand: rowSums[y], capacity: usable, width: W, white: whiteRow[y],
        });
      }
    }
    for (let x = 0; x < W; x++) {
      if (blackCol[x] > colSums[x]) {
        violations.push({
          scope: 'column', index: x, kind: 'lock-exceeds-demand',
          detail: `第 ${x} 列锁黑 ${blackCol[x]} 格，已超过列和 ${colSums[x]}`,
          locked: blackCol[x], demand: colSums[x],
        });
      }
      const usable = H - whiteCol[x];
      if (colSums[x] > usable) {
        violations.push({
          scope: 'column', index: x, kind: 'demand-exceeds-capacity',
          detail: `第 ${x} 列需要 ${colSums[x]} 个黑格，扣掉 ${whiteCol[x]} 个锁白后只剩 ${usable} 格可用`,
          demand: colSums[x], capacity: usable, height: H, white: whiteCol[x],
        });
      }
    }
    let totalRow = 0, totalCol = 0;
    for (let y = 0; y < H; y++) totalRow += rowSums[y];
    for (let x = 0; x < W; x++) totalCol += colSums[x];
    if (totalRow !== totalCol) {
      violations.push({
        scope: 'total', kind: 'sum-mismatch',
        detail: `所有行和合计 ${totalRow}，列和合计 ${totalCol}，两者必须相等`,
        rowTotal: totalRow, colTotal: totalCol,
      });
    }
    if (violations.length) {
      return {
        feasible: false, phase: 'direct', violations,
        size: { H, W }, timings: { total: now() - t0 }, cls: null, first: null,
      };
    }

    // ---------- 剩余需求与剩余网络 ----------
    const remRow = new Int32Array(H), remCol = new Int32Array(W);
    for (let y = 0; y < H; y++) remRow[y] = rowSums[y] - blackRow[y];
    for (let x = 0; x < W; x++) remCol[x] = colSums[x] - blackCol[x];
    const free = new Uint8Array(N);
    for (let y = 0; y < H; y++) {
      const base = y * W;
      for (let x = 0; x < W; x++) {
        const id = base + x;
        if (!black.has(id) && !white.has(id)) free[id] = 1;
      }
    }
    const S = 0, ROW0 = 1, COL0 = 1 + H, T = 1 + H + W;
    const mf = new MaxFlow(T + 1);
    let total = 0;
    for (let y = 0; y < H; y++) { mf.addEdge(S, ROW0 + y, remRow[y]); total += remRow[y]; }
    for (let x = 0; x < W; x++) mf.addEdge(COL0 + x, T, remCol[x]);
    const cellEdge = new Int32Array(N).fill(-1);
    for (let y = 0; y < H; y++) {
      const base = y * W;
      for (let x = 0; x < W; x++) {
        const id = base + x;
        if (free[id]) cellEdge[id] = mf.addEdge(ROW0 + y, COL0 + x, 1);
      }
    }
    const flow = mf.maxflow(S, T);
    const tFlow = now();

    if (flow !== total) {
      return {
        feasible: false, phase: 'residual', size: { H, W }, cls: null, first: null,
        violations: [],
        witness: buildWitness(mf, H, W, S, ROW0, COL0, T, remRow, remCol, free, rowSums, colSums, blackRow, blackCol),
        timings: { flow: tFlow - t0, total: now() - t0 },
      };
    }

    // ---------- 提取首解 ----------
    const A = new Uint8Array(N);
    for (const id of black) A[id] = 1;
    for (let y = 0; y < H; y++) {
      const base = y * W;
      for (let x = 0; x < W; x++) {
        const id = base + x;
        // 正向单元格容量 1：残量 0 表示流 1（该格为黑）
        if (free[id] && mf.cap[cellEdge[id]] === 0) A[id] = 1;
      }
    }

    // ---------- P4 字典序最小化 ----------
    const lexStats = lexMinimize(A, H, W, free);
    const tLex = now();

    // ---------- 逐格分类（基于全部可行解） ----------
    const classInfo = classifyAll(A, H, W, free);
    const tEnd = now();

    const first = {
      cells: A,
      blackCount: countOnes(A),
      toString() { return cellsToString(A, H, W); },
    };

    return {
      feasible: true,
      phase: 'solved',
      size: { H, W },
      rowSums: Array.from(rowSums),
      colSums: Array.from(colSums),
      violations: [],
      locks: { black: Array.from(black), white: Array.from(white) },
      first,
      cls: classInfo.cls,
      stats: {
        flips: lexStats.flips,
        arcs: classInfo.arcs,
        components: classInfo.components,
        blackCount: first.blackCount,
        classCounts: countClasses(classInfo.cls, H * W),
      },
      timings: { flow: tFlow - t0, lex: tLex - tFlow, classify: tEnd - tLex, total: tEnd - t0 },
    };
  }

  function now() {
    if (typeof performance !== 'undefined' && performance.now) return performance.now();
    return Date.now();
  }

  function countOnes(A) { let c = 0; for (let i = 0; i < A.length; i++) c += A[i]; return c; }
  function countClasses(cls, n) {
    const out = [0, 0, 0];
    for (let i = 0; i < n; i++) out[cls[i]]++;
    return { white: out[0], black: out[1], either: out[2] };
  }
  function cellsToString(A, H, W) {
    const lines = new Array(H);
    for (let y = 0; y < H; y++) {
      let s = '';
      for (let x = 0; x < W; x++) s += A[y * W + x] ? '1' : '0';
      lines[y] = s;
    }
    return lines.join('\n');
  }

  // ------------------------------------------------- 最小割 → 容量见证
  /*
   * 不可行时，残量网络中从源 S 可达的节点构成最小割的源侧：
   * 行集 R（源可达的行）、列集 C（源可达的列）。对任意 (R,C)，
   * 割容量 = Σ_{y∉R} remRow[y] + Σ_{x∈C} remCol[x] + |{(y,x): y∈R, x∉C, 未锁}|
   * 而总需求 = Σ_all remRow[y]，故“割小于总需求”等价于
   *     Σ_{y∈R} remRow[y]  >  Σ_{x∈C} remCol[x] + |{(y,x): y∈R, x∉C, 未锁}|
   * 即该行集的剩余需求超过了所选列的剩余容量加其余列的可用格数。
   *
   * 注：割越紧，上式左右差（slack = 总需求 − 割容量）越大；最小割给出
   * 最大的 slack，是所有割中最有说服力的反证。slack 对全部最小割相同，
   * 因此取源可达集即可。
   */
  function buildWitness(mf, H, W, S, ROW0, COL0, T, remRow, remCol, free, rowSums, colSums, blackRow, blackCol) {
    const size = T + 1;
    const reach = new Uint8Array(size);
    const q = new Int32Array(size);
    let qh = 0, qt = 0;
    reach[S] = 1; q[qt++] = S;
    while (qh < qt) {
      const u = q[qh++];
      for (let e = mf.head[u]; e !== -1; e = mf.nxt[e]) {
        if (mf.cap[e] > 0 && !reach[mf.to[e]]) { reach[mf.to[e]] = 1; q[qt++] = mf.to[e]; }
      }
    }
    const rowSet = [], colSet = [];
    for (let y = 0; y < H; y++) if (reach[ROW0 + y]) rowSet.push(y);
    for (let x = 0; x < W; x++) if (reach[COL0 + x]) colSet.push(x);
    return witnessOf(rowSet, colSet, H, W, remRow, remCol, free, rowSums, colSums, blackRow, blackCol);
  }

  function witnessOf(rowSet, colSet, H, W, remRow, remCol, free, rowSums, colSums, blackRow, blackCol) {
    const inC = new Uint8Array(W);
    for (const x of colSet) inC[x] = 1;
    let demand = 0, colCap = 0;
    for (const y of rowSet) demand += remRow[y];
    for (const x of colSet) colCap += remCol[x];
    const otherCells = [];
    for (const y of rowSet) {
      const base = y * W;
      for (let x = 0; x < W; x++) if (!inC[x] && free[base + x]) otherCells.push([x, y]);
    }
    const otherAvailable = otherCells.length;
    return {
      rowSet: rowSet.slice(), colSet: colSet.slice(),
      rowFull: rowSet.map(y => ({ index: y, sum: rowSums[y], locked: blackRow[y], remaining: remRow[y] })),
      colFull: colSet.map(x => ({ index: x, sum: colSums[x], locked: blackCol[x], remaining: remCol[x] })),
      demand, colCapacity: colCap, otherAvailable, otherCells,
      formula: `${demand} > ${colCap} + ${otherAvailable}`,
      lhs: demand, rhs: colCap + otherAvailable,
      slack: demand - colCap - otherAvailable,
    };
  }

  // ------------------------------------------------------ P4 字典序最小
  /*
   * 交替有向图：空格行节点 y 与列节点 H+x 之间，
   *   A[id]=0 → 弧 y → H+x（该格可由 0 翻成 1 之后供列“让出”）
   *   A[id]=1 → 弧 H+x → y
   * 当前格 (y,x) 为 1 且存在 y → H+x 的通路时，通路上所有格取反即可把它变 0，
   * 且行和、列和不变。已定格的格不再参与，保证逐格扫描一遍即得字典序最小。
   */
  function lexMinimize(A, H, W, free) {
    const N = H * W;
    const frozen = new Uint8Array(N);
    const V = H + W;
    const visited = new Int32Array(V);
    const prevNode = new Int32Array(V), prevCell = new Int32Array(V);
    const q = new Int32Array(V);
    let stamp = 0, flips = 0;
    for (let y = 0; y < H; y++) {
      const base = y * W;
      for (let x = 0; x < W; x++) {
        const id = base + x;
        if (!free[id]) continue;
        if (A[id] === 1) {
          stamp++;
          const target = H + x;
          visited[y] = stamp; prevNode[y] = -1; prevCell[y] = -1;
          let qh = 0, qt = 0; q[qt++] = y;
          let found = false;
          while (qh < qt && !found) {
            const u = q[qh++];
            if (u < H) {
              const rbase = u * W;
              for (let xx = 0; xx < W; xx++) {
                const cid = rbase + xx;
                if (!free[cid] || frozen[cid] || A[cid] !== 0) continue;
                const v = H + xx;
                if (visited[v] === stamp) continue;
                visited[v] = stamp; prevNode[v] = u; prevCell[v] = cid;
                if (v === target) { found = true; break; }
                q[qt++] = v;
              }
            } else {
              const col = u - H;
              for (let yy = 0; yy < H; yy++) {
                const cid = yy * W + col;
                if (!free[cid] || frozen[cid] || A[cid] !== 1) continue;
                if (visited[yy] === stamp) continue;
                visited[yy] = stamp; prevNode[yy] = u; prevCell[yy] = cid;
                q[qt++] = yy;
              }
            }
          }
          if (found) {
            let v = target;
            while (v !== -1 && prevCell[v] !== -1) {
              A[prevCell[v]] ^= 1;
              v = prevNode[v];
            }
            A[id] = 0;
            flips++;
          }
        }
        frozen[id] = 1;
      }
    }
    return { flips };
  }

  // ---------------------------------------------------- 全解分类（SCC）
  /*
   * 交替有向图同上。行节点 y 与列节点 H+x 强连通 ⇔ 存在一条经过该格的
   * 交替环（或退化到同格），把环上格取反得到另一可行解且该格取反值；
   * 不连通则任何可行解中该格都等于首解取值。锁格不参与。
   */
  function classifyAll(A, H, W, free) {
    const V = H + W;
    const N = H * W;
    const adjHead = new Int32Array(V).fill(-1);
    const adjTo = new Int32Array(N), adjNext = new Int32Array(N);
    let arcs = 0;
    for (let y = 0; y < H; y++) {
      const base = y * W;
      for (let x = 0; x < W; x++) {
        const id = base + x;
        if (!free[id]) continue;
        const u = A[id] === 0 ? y : H + x;
        const v = A[id] === 0 ? H + x : y;
        adjTo[arcs] = v; adjNext[arcs] = adjHead[u]; adjHead[u] = arcs; arcs++;
      }
    }
    const index = new Int32Array(V).fill(-1), low = new Int32Array(V), comp = new Int32Array(V).fill(-1);
    const onStack = new Uint8Array(V), stack = new Int32Array(V);
    const callNode = new Int32Array(V), callEdge = new Int32Array(V);
    let idx = 0, compCount = 0, sp = 0;
    for (let s = 0; s < V; s++) {
      if (index[s] !== -1) continue;
      let callSp = 0;
      callNode[callSp] = s; callEdge[callSp] = adjHead[s]; callSp++;
      index[s] = low[s] = idx++; stack[sp++] = s; onStack[s] = 1;
      while (callSp > 0) {
        const u = callNode[callSp - 1];
        const e = callEdge[callSp - 1];
        if (e !== -1) {
          callEdge[callSp - 1] = adjNext[e];
          const v = adjTo[e];
          if (index[v] === -1) {
            index[v] = low[v] = idx++; stack[sp++] = v; onStack[v] = 1;
            callNode[callSp] = v; callEdge[callSp] = adjHead[v]; callSp++;
          } else if (onStack[v] && index[v] < low[u]) {
            low[u] = index[v];
          }
        } else {
          if (low[u] === index[u]) {
            while (true) {
              const w = stack[--sp]; onStack[w] = 0; comp[w] = compCount;
              if (w === u) break;
            }
            compCount++;
          }
          callSp--;
          if (callSp > 0) {
            const p = callNode[callSp - 1];
            if (low[u] < low[p]) low[p] = low[u];
          }
        }
      }
    }
    const cls = new Uint8Array(N);
    for (let y = 0; y < H; y++) {
      const base = y * W;
      for (let x = 0; x < W; x++) {
        const id = base + x;
        if (!free[id]) cls[id] = A[id];
        else cls[id] = comp[y] === comp[H + x] ? CLS_EITHER : A[id];
      }
    }
    return { cls, arcs, components: compCount };
  }

  // ------------------------------------------------------------ 导出
  /*
   * 导出当前解与逐格状态：
   *   {
   *     format: 'orthogonal-density-state',
   *     size: { rows, columns },
   *     row_sums, column_sums,
   *     locked_black, locked_white: [[x,y], ...],
   *     solution_p4: string[]（按行，'0'/'1'）,
   *     solution_p4_flat: string（按行展开的一行长串）,
   *     classes: { '0'|'1'|'2': count }, class_rows: string[]（按行，'w'/'b'/'e'）,
   *     timings_ms, stats,
   *     checksum: 简单 FNV-1a 十六进制，用于同版校验
   *   }
   */
  function exportState(result, input) {
    if (!result || !result.feasible) {
      throw new Error('当前无可行解，不能导出解');
    }
    const { H, W } = result.size;
    // 防御性核对：传入的输入必须与结果同版（尺寸、行列和、锁格都逐项吻合），
    // 且首解在给定输入下确实满足全部约束，否则拒绝导出任何旧解。
    const norm = normalize(input);
    if (norm.H !== H || norm.W !== W) throw new Error('输入尺寸与结果不一致，拒绝导出');
    for (let y = 0; y < H; y++) {
      if (norm.rowSums[y] !== result.rowSums[y]) throw new Error(`第 ${y} 行和与结果不一致，拒绝导出`);
    }
    for (let x = 0; x < W; x++) {
      if (norm.colSums[x] !== result.colSums[x]) throw new Error(`第 ${x} 列和与结果不一致，拒绝导出`);
    }
    if (result.locks) {
      const sameSet = (arr, set) => arr.length === set.size && arr.every(id => set.has(id));
      if (!sameSet(result.locks.black, norm.black) || !sameSet(result.locks.white, norm.white)) {
        throw new Error('锁格与结果不一致，拒绝导出');
      }
    }
    const check = verifySolution(input, result.first.cells);
    if (!check.ok) throw new Error('首解与当前输入不符，拒绝导出：' + check.errors[0]);
    const A = result.first.cells, cls = result.cls;
    const rows = [], classRows = [], lockRows = [];
    const flat = [];
    for (let y = 0; y < H; y++) {
      let s = '', cs = '', ls = '';
      for (let x = 0; x < W; x++) {
        const id = y * W + x;
        s += A[id] ? '1' : '0';
        cs += cls[id] === CLS_EITHER ? 'e' : (cls[id] === CLS_BLACK ? 'b' : 'w');
        ls += norm.black.has(id) ? '1' : (norm.white.has(id) ? '2' : '0');
        flat.push(A[id] ? '1' : '0');
      }
      rows.push(s); classRows.push(cs); lockRows.push(ls);
    }
    const black = [], white = [];
    for (const id of norm.black) black.push(toCoords(id, W));
    for (const id of norm.white) white.push(toCoords(id, W));
    black.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    white.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    const payload = {
      format: 'orthogonal-density-state',
      version: 1,
      size: { rows: H, columns: W },
      row_sums: result.rowSums.slice(),
      column_sums: result.colSums.slice(),
      locked_black: black,
      locked_white: white,
      solution_p4: rows.slice(),
      solution_p4_flat: flat.join(''),
      classes: result.stats.classCounts,
      class_rows: classRows.slice(),
      lock_rows: lockRows.slice(),
      stats: result.stats,
      timings_ms: result.timings,
    };
    // 校验和只覆盖与“解同版”相关的内容，不含耗时等非确定字段。
    const canonical = {
      format: payload.format, version: payload.version,
      size: payload.size, row_sums: payload.row_sums, column_sums: payload.column_sums,
      locked_black: payload.locked_black, locked_white: payload.locked_white,
      solution_p4: payload.solution_p4, solution_p4_flat: payload.solution_p4_flat,
      classes: payload.classes, class_rows: payload.class_rows, lock_rows: payload.lock_rows,
    };
    payload.checksum = fnv1a(JSON.stringify(canonical));
    return payload;
  }

  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }

  // ------------------------------------------------------------ 校验
  /* 独立复核：给定解与输入，逐行列核对和与锁格 */
  function verifySolution(input, cells) {
    const { H, W, rowSums, colSums, black, white } = normalize(input);
    const errors = [];
    for (let y = 0; y < H; y++) {
      let s = 0;
      for (let x = 0; x < W; x++) s += cells[y * W + x] ? 1 : 0;
      if (s !== rowSums[y]) errors.push(`第 ${y} 行实际 ${s} ≠ 行和 ${rowSums[y]}`);
    }
    for (let x = 0; x < W; x++) {
      let s = 0;
      for (let y = 0; y < H; y++) s += cells[y * W + x] ? 1 : 0;
      if (s !== colSums[x]) errors.push(`第 ${x} 列实际 ${s} ≠ 列和 ${colSums[x]}`);
    }
    for (const id of black) if (!cells[id]) errors.push(`锁黑格 ${JSON.stringify(toCoords(id, W))} 在解中为白`);
    for (const id of white) if (cells[id]) errors.push(`锁白格 ${JSON.stringify(toCoords(id, W))} 在解中为黑`);
    return { ok: errors.length === 0, errors };
  }

  return {
    version: '1.0.0',
    analyse,
    normalize,
    exportState,
    verifySolution,
    MaxFlow,
    CLS_WHITE, CLS_BLACK, CLS_EITHER, CLS_NAME,
    MAX_SIDE,
    _internals: { lexMinimize, classifyAll, buildWitness, fnv1a },
  };
});
