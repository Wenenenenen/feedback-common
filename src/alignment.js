// 纯对齐引擎：无 DOM 依赖，可直接在 Node / Web Worker 中运行。
// 状态编号：2k = 第 k 个空白（k=0..P），2k+1 = 第 k 个音素（k=0..P-1）。
// 边：停留(s->s)、进一格(s->s+1)、音素跨过一个空白跳到“不同”音素(s->s+2)。
// 代价缺键 => 该帧该状态不可走。锁只限制音素的“首次进入”边，停留不受限。
//
// 实现：前向保留完整代价矩阵（滚动行 + 每帧快照），反向用严格的 DP 最优性
// 条件 F(t,c)=F(t-1,pred)+cost(t,c) 判定共达，避免只看入边掩码造成的误判。

const INF = Infinity;

function normalizeLocks(locks, P, T) {
  // 每个音素一组互不相交、按起点排序的闭区间
  const ranges = new Array(P).fill(null);
  const warnings = [];
  if (!locks) return { ranges, warnings };
  for (const key of Object.keys(locks)) {
    const k = Number(key);
    if (!Number.isInteger(k) || k < 0 || k >= P) {
      warnings.push(`锁引用了不存在的音素编号 ${key}，已忽略`);
      continue;
    }
    const raw = locks[key];
    const list = Array.isArray(raw[0]) ? raw : [raw];
    const norm = [];
    for (const item of list) {
      const lo = Number(item[0]);
      const hi = Number(item[1]);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi) {
        warnings.push(`音素 ${k} 的锁区间 [${lo}, ${hi}] 非法，已忽略`);
        continue;
      }
      norm.push([lo, hi]);
    }
    if (norm.length) {
      norm.sort((a, b) => a[0] - b[0]);
      ranges[k] = norm;
    }
  }
  return { ranges, warnings };
}

export function entryAllowed(ranges, k, t) {
  const list = ranges[k];
  if (!list) return true;
  // 区间按起点升序且互不相交；任一个包含 t 即允许
  for (const [lo, hi] of list) {
    if (t < lo) break;
    if (t <= hi) return true;
  }
  return false;
}

export function prepareModel(score) {
  const phones = score.phones.slice();
  const P = phones.length;
  const T = score.costs.length;

  const labelIndex = new Map();
  const labels = [];
  const intern = (lab) => {
    let i = labelIndex.get(lab);
    if (i === undefined) {
      i = labels.length;
      labelIndex.set(lab, i);
      labels.push(lab);
    }
    return i;
  };
  const blankLab = intern('_');
  const phoneLab = new Uint8Array(P);
  for (let k = 0; k < P; k++) phoneLab[k] = intern(phones[k]);
  const L = labels.length;

  // 代价表：-1 表示该帧该标签缺键（不可走）
  const cost = new Int32Array(T * L);
  cost.fill(-1);
  for (let t = 0; t < T; t++) {
    const row = score.costs[t];
    const base = t * L;
    for (const key of Object.keys(row)) {
      const li = labelIndex.get(key);
      if (li !== undefined) cost[base + li] = row[key];
    }
  }

  const { ranges, warnings } = normalizeLocks(score.locks, P, T);
  return { phones, P, T, labels, L, blankLab, phoneLab, cost, ranges, warnings };
}

const emptyFail = (T, reason, P, t0) => ({
  feasible: false,
  reason,
  totalCost: null,
  path: new Uint16Array(0),
  intervals: [],
  earliest: new Int32Array(P).fill(-1),
  latest: new Int32Array(P).fill(-1),
  elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
});

export function align(model) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { P, T, L, blankLab, phoneLab, cost, ranges } = model;

  if (T === 0 || P === 0) return emptyFail(T, '帧数或音素数为 0', P, t0);

  // 完整前向代价矩阵：Fp[t*P+k] 音素、Fb[t*(P+1)+k] 空白
  const Fp = new Float64Array(T * P);
  const Fb = new Float64Array(T * (P + 1));
  Fp.fill(INF);
  Fb.fill(INF);

  // ---- 第 0 帧：可从初始空白(状态0)或首音素(状态1)开始 ----
  {
    const cb = cost[blankLab];
    if (cb >= 0) Fb[0] = cb;
    const cp = cost[phoneLab[0]];
    if (cp >= 0 && entryAllowed(ranges, 0, 0)) Fp[0] = cp;
  }

  // ---- 前向 DP ----
  for (let t = 1; t < T; t++) {
    const base = t * L;
    const pRow = t * P;
    const bRow = t * (P + 1);
    const pPrev = (t - 1) * P;
    const bPrev = (t - 1) * (P + 1);

    // 空白 2k：停留自空白 k，或进一格自音素 k-1
    for (let k = 0; k <= P; k++) {
      const cb = cost[base + blankLab];
      if (cb < 0) continue;
      let best = Fb[bPrev + k];
      if (k >= 1) {
        const v = Fp[pPrev + k - 1];
        if (v < best) best = v;
      }
      if (best < INF) Fb[bRow + k] = best + cb;
    }

    // 音素 2k+1：停留自音素 k，进一格自空白 k，跳跃自不同音素 k-1
    for (let k = 0; k < P; k++) {
      const cp = cost[base + phoneLab[k]];
      if (cp < 0) continue;
      let best = Fp[pPrev + k]; // 停留
      if (entryAllowed(ranges, k, t)) {
        const va = Fb[bPrev + k]; // 进一格（首次进入）
        if (va < best) best = va;
        if (k >= 1 && phoneLab[k] !== phoneLab[k - 1]) {
          const vl = Fp[pPrev + k - 1]; // 跳跃（首次进入，仅不同音素）
          if (vl < best) best = vl;
        }
      }
      if (best < INF) Fp[pRow + k] = best + cp;
    }
  }

  const endPhone = Fp[(T - 1) * P + P - 1];
  const endBlank = Fb[(T - 1) * (P + 1) + P];
  const OPT = Math.min(endPhone, endBlank);
  if (OPT === INF) return emptyFail(T, '当前锁约束下不存在完整路径', P, t0);

  // ---- 反向共达：严格 DP 最优性条件 ----
  const coreP = new Uint8Array(T * P);
  const coreB = new Uint8Array(T * (P + 1));
  let nextP = new Uint8Array(P);
  let nextB = new Uint8Array(P + 1);
  let curP = new Uint8Array(P);
  let curB = new Uint8Array(P + 1);

  const lastPRow = (T - 1) * P;
  const lastBRow = (T - 1) * (P + 1);
  // 终点只能是末音素(2P-1)或尾空白(2P)，且代价须等于 OPT
  if (endPhone === OPT) {
    nextP[P - 1] = 1;
    coreP[lastPRow + P - 1] = 1;
  }
  if (endBlank === OPT) {
    nextB[P] = 1;
    coreB[lastBRow + P] = 1;
  }

  const earliest = new Int32Array(P).fill(T);
  const latest = new Int32Array(P).fill(-1);
  // 末帧音素若共达，其入边（进格/跳跃）满足最优性即一次首次进入
  if (nextP[P - 1]) {
    const t = T - 1;
    const k = P - 1;
    const fHere = Fp[lastPRow + k];
    const cp = cost[t * L + phoneLab[k]];
    let isEntry = false;
    if (entryAllowed(ranges, k, t)) {
      const va = Fb[lastBRow - (P + 1) + k];
      if (va < INF && va + cp === fHere) isEntry = true;
      if (!isEntry && k >= 1 && phoneLab[k] !== phoneLab[k - 1]) {
        const vl = Fp[lastPRow - P + k - 1];
        if (vl < INF && vl + cp === fHere) isEntry = true;
      }
    }
    if (isEntry) {
      earliest[k] = t;
      latest[k] = t;
    }
  }

  for (let t = T - 2; t >= 0; t--) {
    curP.fill(0);
    curB.fill(0);
    const pRow = t * P;
    const bRow = t * (P + 1);
    const pNext = (t + 1) * P;
    const bNext = (t + 1) * (P + 1);
    const baseNext = (t + 1) * L;

    // 空白 2k 在 t 的后继（在 t+1）：停留到空白 k、进一格到音素 k
    for (let k = 0; k <= P; k++) {
      const fHere = Fb[bRow + k];
      if (fHere === INF) continue;
      let ok = false;
      // 停留：t+1 空白 k
      if (nextB[k]) {
        const c = cost[baseNext + blankLab];
        if (c >= 0 && fHere + c === Fb[bNext + k]) ok = true;
      }
      // 进一格：t+1 音素 k（空白->音素，是音素 k 的首次进入，须过锁）
      if (!ok && k < P && nextP[k] && entryAllowed(ranges, k, t + 1)) {
        const c = cost[baseNext + phoneLab[k]];
        if (c >= 0 && fHere + c === Fp[pNext + k]) ok = true;
      }
      if (ok) {
        curB[k] = 1;
        coreB[bRow + k] = 1;
      }
    }

    // 音素 2k+1 在 t 的后继（在 t+1）：停留到音素 k、进一格到空白 k+1、跳跃到不同音素 k+1
    for (let k = 0; k < P; k++) {
      const fHere = Fp[pRow + k];
      if (fHere === INF) continue;
      let ok = false;
      // 停留
      if (nextP[k]) {
        const c = cost[baseNext + phoneLab[k]];
        if (c >= 0 && fHere + c === Fp[pNext + k]) ok = true;
      }
      // 进一格到空白 k+1
      if (!ok && nextB[k + 1]) {
        const c = cost[baseNext + blankLab];
        if (c >= 0 && fHere + c === Fb[bNext + k + 1]) ok = true;
      }
      // 跳跃到不同音素 k+1（音素 k+1 的首次进入，须过锁）
      if (
        !ok &&
        k + 1 < P &&
        nextP[k + 1] &&
        phoneLab[k] !== phoneLab[k + 1] &&
        entryAllowed(ranges, k + 1, t + 1)
      ) {
        const c = cost[baseNext + phoneLab[k + 1]];
        if (c >= 0 && fHere + c === Fp[pNext + k + 1]) ok = true;
      }
      if (ok) {
        curP[k] = 1;
        coreP[pRow + k] = 1;
      }
    }

    // 统计本帧共达音素格的“首次进入”：进入边的前驱在 t-1 帧，须满足最优性
    const pPrevRow = (t - 1) * P;
    const bPrevRow = (t - 1) * (P + 1);
    for (let k = 0; k < P; k++) {
      if (!curP[k]) continue;
      const fHere = Fp[pRow + k];
      const cHere = cost[t * L + phoneLab[k]];
      let isEntry = false;
      if (entryAllowed(ranges, k, t)) {
        // 进一格：t-1 空白 k -> t 音素 k
        const va = Fb[bPrevRow + k];
        if (va < INF && va + cHere === fHere) isEntry = true;
        // 跳跃：t-1 不同音素 k-1 -> t 音素 k
        if (!isEntry && k >= 1 && phoneLab[k] !== phoneLab[k - 1]) {
          const vl = Fp[pPrevRow + k - 1];
          if (vl < INF && vl + cHere === fHere) isEntry = true;
        }
      }
      if (isEntry) {
        if (t < earliest[k]) earliest[k] = t;
        if (t > latest[k]) latest[k] = t;
      }
    }

    [curP, nextP] = [nextP, curP];
    [curB, nextB] = [nextB, curB];
  }

  // ---- t=0 起点特例：状态0(初始空白)与状态1(首音素)无前驱 ----
  // 共达性：该格本身在某条最优路径上（F 值有限且能接上共达后缀，已由反向传播判定）。
  // 反向循环已据 t=1 的最优入边把 t=0 格标进 coreB/coreP；这里只需补首音素的“起点进入”。
  if (coreP[0] && Fp[0] < INF) {
    // 首音素在 t=0 作为起点：它本身就是一次首次进入（帧 0）
    if (0 < earliest[0]) earliest[0] = 0;
    if (0 > latest[0]) latest[0] = 0;
  }

  // ---- 前向贪心重建字典序最小状态流 ----
  // 每帧在“共达且最优”的候选里选编号最小的状态。
  const path = new Uint16Array(T);
  // 第 0 帧：优先状态 0（初始空白），否则状态 1（首音素）
  if (coreB[0]) path[0] = 0;
  else path[0] = 1;

  for (let t = 1; t < T; t++) {
    const s = path[t - 1];
    const isPhone = (s & 1) === 1;
    const k = isPhone ? (s - 1) >> 1 : s >> 1;
    const pRow = t * P;
    const bRow = t * (P + 1);
    const base = t * L;
    let chosen = -1;

    // 候选按目标状态编号升序：停留 s、进一格 s+1、跳跃 s+2
    if (isPhone) {
      const fPrev = Fp[(t - 1) * P + k];
      const cStay = cost[base + phoneLab[k]];
      // 停留 -> 音素 k
      if (coreP[pRow + k] && cStay >= 0 && fPrev + cStay === Fp[pRow + k]) {
        chosen = s;
      }
      // 进一格 -> 空白 k+1
      if (chosen < 0 && coreB[bRow + k + 1]) {
        const c = cost[base + blankLab];
        if (c >= 0 && fPrev + c === Fb[bRow + k + 1]) chosen = s + 1;
      }
      // 跳跃 -> 不同音素 k+1
      if (
        chosen < 0 &&
        k + 1 < P &&
        coreP[pRow + k + 1] &&
        phoneLab[k] !== phoneLab[k + 1] &&
        entryAllowed(ranges, k + 1, t)
      ) {
        const c = cost[base + phoneLab[k + 1]];
        if (c >= 0 && fPrev + c === Fp[pRow + k + 1]) chosen = s + 2;
      }
    } else {
      const fPrev = Fb[(t - 1) * (P + 1) + k];
      const cStay = cost[base + blankLab];
      // 停留 -> 空白 k
      if (coreB[bRow + k] && cStay >= 0 && fPrev + cStay === Fb[bRow + k]) {
        chosen = s;
      }
      // 进一格 -> 音素 k（首次进入，须过锁）
      if (
        chosen < 0 &&
        k < P &&
        coreP[pRow + k] &&
        entryAllowed(ranges, k, t)
      ) {
        const c = cost[base + phoneLab[k]];
        if (c >= 0 && fPrev + c === Fp[pRow + k]) chosen = s + 1;
      }
    }

    if (chosen < 0) {
      return {
        feasible: false,
        reason: '内部错误：共达路径重建失败',
        totalCost: null,
        path: new Uint16Array(0),
        intervals: [],
        earliest,
        latest,
        elapsedMs: 0,
      };
    }
    path[t] = chosen;
  }

  // ---- 每音素在字典序最优路径上的实际半开区间 ----
  const intervals = new Array(P);
  let runK = -1;
  let runStart = 0;
  for (let t = 0; t <= T; t++) {
    const s = t < T ? path[t] : -1;
    const k = s > 0 && (s & 1) === 1 ? (s - 1) >> 1 : -1;
    if (k !== runK) {
      if (runK >= 0) intervals[runK] = [runStart, t];
      runK = k;
      runStart = t;
    }
  }

  return {
    feasible: true,
    totalCost: OPT,
    path,
    intervals,
    earliest,
    latest,
    elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
  };
}
