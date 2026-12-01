// 多层可走区烘焙核心。纯函数、无 DOM 依赖，可在 Node 与浏览器中运行。
//
// 站位（stand）：每段实心段顶面即一个候选站位，地面 g = 段顶 hi，
// 净空 c = 下一段段底（柱顶则为全局 ceiling）。净高 c - g >= agent.height 才有效。
// 连边：四邻柱的两个有效站位，地面高差 <= climb 且共同净空
//   min(c1,c2) - max(g1,g2) >= height 时连通（不只选最近一层）。
// 距离：无任何邻边的有效站位距离为 0（多源），沿全部连边多源 BFS；
//   到不了的连通分量记 Infinity（内部用 -1 表示）。
// 半径档：dist < radius 的可达站位剔除；不可达站位保留并标 Infinity。
// 矩形：幸存站位按 (g,c) 四邻连通分组成矩形区域，记录逐行等宽列段。

import { ValidationError, normalizeColumns } from './segments.js';

export const MAX_DIM = 256;
export const MAX_TOTAL_SEGMENTS = 130000;
export const MAX_CEILING = 1_000_000;

// 站位状态
export const STAND_ALIVE = 0;
export const STAND_HEADROOM = 1; // 净高不足，建站时即剔除
export const STAND_EROSION = 2;  // 距零边站位步数小于半径档

export const REASON_TEXT = {
  [STAND_HEADROOM]: '净高不足',
  [STAND_EROSION]: '半径档内（距边界步数不足）',
};

// 扁平站位数组每条记录的字段偏移
export const F_CELL = 0;
export const F_G = 1;
export const F_C = 2;
export const F_STATUS = 3;
export const STAND_STRIDE = 4;

function requirePositiveInt(v, name, max) {
  if (!Number.isInteger(v) || v <= 0 || (max !== undefined && v > max)) {
    throw new ValidationError(`${name} 必须是 1..${max ?? '∞'} 的整数，实际 ${JSON.stringify(v)}`);
  }
}

/** 解析并校验场景；返回规范化场景（columns 已逐柱合并）。 */
export function parseScene(input) {
  if (typeof input === 'string') input = JSON.parse(input);
  if (!input || typeof input !== 'object') {
    throw new ValidationError('场景必须是 JSON 对象');
  }
  const { width, height, ceiling } = input;
  requirePositiveInt(width, 'width', MAX_DIM);
  requirePositiveInt(height, 'height', MAX_DIM);
  requirePositiveInt(ceiling, 'ceiling', MAX_CEILING);

  const agent = input.agent || {};
  for (const key of ['height', 'climb', 'radius']) {
    if (!Number.isInteger(agent[key]) || agent[key] < 0) {
      throw new ValidationError(`agent.${key} 必须是非负整数，实际 ${JSON.stringify(agent[key])}`);
    }
  }
  if (agent.height === 0) {
    throw new ValidationError('agent.height 必须 >= 1');
  }
  if (agent.radius > Math.max(width, height)) {
    throw new ValidationError(`agent.radius(${agent.radius}) 不能超过网格最大边长 ${Math.max(width, height)}`);
  }

  const total = width * height;
  if (!Array.isArray(input.columns) || input.columns.length !== total) {
    throw new ValidationError(`columns 长度应为 ${total}`);
  }
  let rawCount = 0;
  for (const col of input.columns) {
    if (!Array.isArray(col)) throw new ValidationError('每根柱必须是区间数组');
    rawCount += col.length;
  }
  if (rawCount > MAX_TOTAL_SEGMENTS) {
    throw new ValidationError(`实心高度段累计 ${rawCount} 超过上限 ${MAX_TOTAL_SEGMENTS}`);
  }

  const columns = normalizeColumns(input.columns, width, height, ceiling);
  let mergedCount = 0;
  for (const col of columns) mergedCount += col.length;

  return {
    width,
    height,
    ceiling,
    agent: { height: agent.height, climb: agent.climb, radius: agent.radius },
    columns,
    stats: { rawSegments: rawCount, mergedSegments: mergedCount },
  };
}

/** 对规范化场景执行完整烘焙。 */
export function bakeScene(scene) {
  const t0 = now();
  const { width, height, ceiling, columns } = scene;
  const { height: H, climb: CLIMB, radius: RADIUS } = scene.agent;
  const totalCells = width * height;

  // ---- 1. 站位 ----------------------------------------------------------
  const colStart = new Int32Array(totalCells);
  const colCount = new Int32Array(totalCells);
  let totalMerged = 0;
  for (let cell = 0; cell < totalCells; cell++) totalMerged += columns[cell].length;

  const stands = new Int32Array(totalMerged * STAND_STRIDE);
  let standCount = 0;
  for (let cell = 0; cell < totalCells; cell++) {
    const segs = columns[cell];
    colStart[cell] = standCount;
    colCount[cell] = segs.length;
    for (let k = 0; k < segs.length; k++) {
      const g = segs[k][1]; // 实心段顶面
      const c = k + 1 < segs.length ? segs[k + 1][0] : ceiling;
      const o = standCount * STAND_STRIDE;
      stands[o + F_CELL] = cell;
      stands[o + F_G] = g;
      stands[o + F_C] = c;
      stands[o + F_STATUS] = c - g >= H ? STAND_ALIVE : STAND_HEADROOM;
      standCount++;
    }
  }

  // ---- 2. 四邻连边（每条无向边存一份，邻接双向） ------------------------
  // 一对邻柱可能产生多层 × 多层条边，数量无法由柱数静态确定，故边本体与
  // 邻接弧均使用动态数组；head 仍是类型化数组。
  const head = new Int32Array(standCount).fill(-1);
  const nextArc = []; // 每条弧：同起点下一条弧
  const arcTo = [];   // 每条弧：对端站位
  const edgeA = [];   // 每条无向边的两端
  const edgeB = [];
  let edgeCount = 0;

  const addEdge = (a, b) => {
    edgeA.push(a);
    edgeB.push(b);
    edgeCount++;
    arcTo.push(b);
    nextArc.push(head[a]);
    head[a] = arcTo.length - 1;
    arcTo.push(a);
    nextArc.push(head[b]);
    head[b] = arcTo.length - 1;
  };

  const connectPair = (cellA, cellB) => {
    const a0 = colStart[cellA];
    const b0 = colStart[cellB];
    const an = colCount[cellA];
    const bn = colCount[cellB];
    for (let i = 0; i < an; i++) {
      const oa = (a0 + i) * STAND_STRIDE;
      if (stands[oa + F_STATUS] !== STAND_ALIVE) continue;
      const g1 = stands[oa + F_G];
      const c1 = stands[oa + F_C];
      for (let j = 0; j < bn; j++) {
        const ob = (b0 + j) * STAND_STRIDE;
        if (stands[ob + F_STATUS] !== STAND_ALIVE) continue;
        const g2 = stands[ob + F_G];
        if (Math.abs(g1 - g2) > CLIMB) continue;
        const c2 = stands[ob + F_C];
        // 共同净空：两者站位上方都容得下整个人
        const common = Math.min(c1, c2) - Math.max(g1, g2);
        if (common < H) continue;
        addEdge(a0 + i, b0 + j);
      }
    }
  };

  for (let y = 0; y < height; y++) {
    const rowBase = y * width;
    for (let x = 0; x < width; x++) {
      const cell = rowBase + x;
      if (x + 1 < width) connectPair(cell, cell + 1);
      if (y + 1 < height) connectPair(cell, cell + width);
    }
  }

  // ---- 3. 多源 BFS：零邻边站位为距 0 的源 -------------------------------
  const dist = new Int32Array(standCount).fill(-1); // -1 = Infinity（不可达）
  const queue = new Int32Array(standCount);
  let qHead = 0;
  let qTail = 0;
  for (let s = 0; s < standCount; s++) {
    const o = s * STAND_STRIDE;
    if (stands[o + F_STATUS] === STAND_ALIVE && head[s] === -1) {
      dist[s] = 0;
      queue[qTail++] = s;
    }
  }
  while (qHead < qTail) {
    const s = queue[qHead++];
    const d = dist[s];
    for (let p = head[s]; p !== -1; p = nextArc[p]) {
      const v = arcTo[p]; // 邻接弧 p 的对端站位
      if (dist[v] === -1) {
        dist[v] = d + 1;
        queue[qTail++] = v;
      }
    }
  }

  // ---- 4. 半径档剔除 -----------------------------------------------------
  if (RADIUS > 0) {
    for (let s = 0; s < standCount; s++) {
      const o = s * STAND_STRIDE;
      if (stands[o + F_STATUS] !== STAND_ALIVE) continue;
      const d = dist[s];
      if (d !== -1 && d < RADIUS) {
        stands[o + F_STATUS] = STAND_EROSION;
      }
    }
  }

  // ---- 5. 幸存站位按 (g,c) 连通分组成矩形 -------------------------------
  // 节点是“幸存站位”而非格：同格多层站位各自属于自己的 (g,c) 组。
  // 相邻两格中存在 (g,c) 完全相同的幸存站位即连通（四邻 flood-fill）。
  const standRect = new Int32Array(standCount).fill(-1); // 每个幸存站位的组 id
  const rectId = new Int32Array(totalCells).fill(-1);    // 每格首个组 id（渲染用）
  const cellQueue = new Int32Array(totalCells);
  const memberMark = new Int32Array(totalCells).fill(-1); // 复用的成员标记（按 rid）
  const rects = [];

  // 每格紧凑存储存活站位：stand 索引数组（站位本身按 g 升序，key 单调）
  const cellAlive = new Array(totalCells);
  for (let cell = 0; cell < totalCells; cell++) {
    const arr = [];
    for (let k = 0, s = colStart[cell]; k < colCount[cell]; k++, s++) {
      if (stands[s * STAND_STRIDE + F_STATUS] === STAND_ALIVE) arr.push(s);
    }
    cellAlive[cell] = arr;
  }
  // 在某格按 (g,c) 二分查找对应站位，没有返回 -1
  const findStand = (cell, keyG, keyC) => {
    const arr = cellAlive[cell];
    let lo = 0;
    let hi = arr.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = arr[mid];
      const g = stands[s * STAND_STRIDE + F_G];
      if (g < keyG) lo = mid + 1;
      else if (g > keyG) hi = mid - 1;
      else return stands[s * STAND_STRIDE + F_C] === keyC ? s : -1;
    }
    return -1;
  };

  for (let startCell = 0; startCell < totalCells; startCell++) {
    for (const seed of cellAlive[startCell]) {
      if (standRect[seed] !== -1) continue;
      const rid = rects.length;
      const keyG = stands[seed * STAND_STRIDE + F_G];
      const keyC = stands[seed * STAND_STRIDE + F_C];

      let qH = 0;
      let qT = 0;
      cellQueue[qT++] = startCell;
      standRect[seed] = rid;
      const memberCells = [];
      let minX = startCell % width;
      let maxX = minX;
      let minY = (startCell / width) | 0;
      let maxY = minY;

      while (qH < qT) {
        const cell = cellQueue[qH++];
        memberCells.push(cell);
        memberMark[cell] = rid;
        const x = cell % width;
        const y = (cell / width) | 0;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;

        const enqueue = (nb) => {
          if (nb < 0) return;
          const sNb = findStand(nb, keyG, keyC);
          if (sNb === -1 || standRect[sNb] !== -1) return;
          standRect[sNb] = rid; // 占位防重复入队
          cellQueue[qT++] = nb;
        };
        if (x > 0) enqueue(cell - 1);
        if (x + 1 < width) enqueue(cell + 1);
        if (y > 0) enqueue(cell - width);
        if (y + 1 < height) enqueue(cell + width);
      }

      for (const cell of memberCells) {
        if (rectId[cell] === -1) rectId[cell] = rid;
      }

      // 逐行列段：横向连续成段；flood-fill 的四邻约束保证纵向仅区间相同且相连才同组
      const rows = [];
      for (let y = minY; y <= maxY; y++) {
        let x = minX;
        while (x <= maxX) {
          if (memberMark[y * width + x] !== rid) { x++; continue; }
          const x0 = x;
          while (x + 1 <= maxX && memberMark[y * width + x + 1] === rid) x++;
          rows.push({ y, x0, x1: x });
          x++;
        }
      }
      const boxW = maxX - minX + 1;
      const boxH = maxY - minY + 1;
      rects.push({
        id: rid,
        ground: keyG,
        ceiling: keyC,
        minX, minY, maxX, maxY,
        cellCount: memberCells.length,
        solid: memberCells.length === boxW * boxH,
        rows,
        standIds: memberCells.map((cell) => findStand(cell, keyG, keyC)),
      });
    }
  }

  // ---- 6. 跨矩形单位连边（端点均幸存但所属矩形不同） --------------------
  const crossing = [];
  for (let e = 0; e < edgeCount; e++) {
    const a = edgeA[e];
    const b = edgeB[e];
    if (stands[a * STAND_STRIDE + F_STATUS] !== STAND_ALIVE) continue;
    if (stands[b * STAND_STRIDE + F_STATUS] !== STAND_ALIVE) continue;
    const ca = stands[a * STAND_STRIDE + F_CELL];
    const cb = stands[b * STAND_STRIDE + F_CELL];
    const ra = standRect[a];
    const rb = standRect[b];
    if (ra === rb || ra === -1 || rb === -1) continue;
    crossing.push({
      edgeIndex: e,
      a: { cell: ca, stand: a, ground: stands[a * STAND_STRIDE + F_G] },
      b: { cell: cb, stand: b, ground: stands[b * STAND_STRIDE + F_G] },
      rectA: ra,
      rectB: rb,
    });
  }

  // ---- 统计 -------------------------------------------------------------
  const reasons = {};
  let aliveCount = 0;
  let headroomRemoved = 0;
  let erosionRemoved = 0;
  for (let s = 0; s < standCount; s++) {
    const st = stands[s * STAND_STRIDE + F_STATUS];
    if (st === STAND_ALIVE) aliveCount++;
    else if (st === STAND_HEADROOM) headroomRemoved++;
    else erosionRemoved++;
  }
  if (headroomRemoved) reasons[STAND_HEADROOM] = headroomRemoved;
  if (erosionRemoved) reasons[STAND_EROSION] = erosionRemoved;

  const elapsedMs = now() - t0;
  return {
    width,
    height,
    ceiling,
    agent: { ...scene.agent },
    columns,
    // 扁平站位
    stands,
    standCount,
    colStart,
    colCount,
    // 图
    head,
    nextArc,
    arcTo,
    edgeA,
    edgeB,
    edgeCount,
    dist,
    // 矩形与跨边
    rectId,
    standRect,
    rects,
    crossing,
    // 元信息
    reasons,
    stats: {
      ...scene.stats,
      aliveStands: aliveCount,
      totalStands: standCount,
      edges: edgeCount,
      rectangles: rects.length,
      crossingEdges: crossing.length,
      bakeMs: elapsedMs,
    },
  };
}

/** 取某格的全部站位索引（含被剔除的）。 */
export function standsAt(result, cell) {
  const out = [];
  const start = result.colStart[cell];
  for (let k = 0; k < result.colCount[cell]; k++) out.push(start + k);
  return out;
}

/** 读取站位字段。 */
export function standField(result, stand, field) {
  return result.stands[stand * STAND_STRIDE + field];
}

/** 枚举某站位的邻居站位索引。 */
export function neighborsOf(result, stand) {
  const out = [];
  for (let p = result.head[stand]; p !== -1; p = result.nextArc[p]) {
    out.push(result.arcTo[p]);
  }
  return out;
}

function now() {
  if (typeof performance !== 'undefined' && performance.now) return performance.now();
  return Date.now();
}
