// 精确平衡审计：只负责数学，不依赖任何统计检验函数或第三方库。
//
// 模型（与 samples/abx-balance-cases.zip 中的约定一致）：
//   * 每批在非 fixed 槽位中随机指定恰好 aCount 个槽位为 A，其余为 B。
//   * fixed 槽位在枚举时始终保持其记录真值，不参与随机分配。
//   * 取消计分或未作答的槽位**依旧占用**分配名额，只是不进入实际分。
//   * 实际分 = 计分且作答、猜对记录真值的试次数。
//   * 各批的分配相互独立，故命中数分布为各批分布的卷积，分母为各批
//     C(非 fixed 槽位数, 非 fixed 且为 A 的名额) 的乘积。

export const MAX_SLOTS = 1200;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function labelOf(b, i) {
  if (isObj(b) && typeof b.id === 'string' && b.id.trim()) return b.id.trim();
  return `第 ${i + 1} 批`;
}

export function validateRecords(obj) {
  const errors = [];
  if (!isObj(obj) || !Array.isArray(obj.batches)) {
    return { batches: [], errors: [{ batchId: null, message: '记录必须是包含 batches 数组的 JSON 对象。' }] };
  }
  if (obj.batches.length === 0) {
    return { batches: [], errors: [{ batchId: null, message: '记录中没有批次。' }] };
  }
  const batches = [];
  const seen = new Set();
  let totalSlots = 0;

  obj.batches.forEach((b, bi) => {
    const label = labelOf(b, bi);
    if (!isObj(b)) {
      errors.push({ batchId: label, message: `批次 ${label} 不是对象。` });
      return;
    }
    if (typeof b.id === 'string' && b.id.trim()) {
      if (seen.has(label)) errors.push({ batchId: label, message: `批次 id「${label}」重复。` });
      seen.add(label);
    }
    let aCountValid = typeof b.aCount === 'number' && Number.isInteger(b.aCount) && b.aCount >= 0;
    if (!aCountValid) {
      errors.push({ batchId: label, message: `批次 ${label}：aCount 必须是非负整数，当前为 ${JSON.stringify(b.aCount)}。` });
    }
    if (!Array.isArray(b.trials)) {
      errors.push({ batchId: label, message: `批次 ${label} 的 trials 不是数组。` });
      return;
    }
    const trials = [];
    let structural = false;
    b.trials.forEach((t, ti) => {
      const where = `批次 ${label} 第 ${ti + 1} 个试次`;
      if (!isObj(t)) {
        errors.push({ batchId: label, message: `${where}不是对象。` });
        structural = true;
        return;
      }
      let truth = null, guess = null, fixed = false;
      if (t.truth !== 'A' && t.truth !== 'B') {
        errors.push({ batchId: label, message: `${where}：truth 为 ${JSON.stringify(t.truth)}，只接受 A 或 B。` });
        structural = true;
      } else truth = t.truth;
      if (t.guess === null || t.guess === 'A' || t.guess === 'B') guess = t.guess;
      else {
        errors.push({
          batchId: label,
          message: t.guess === undefined
            ? `${where}：缺少 guess 字段；未作答请显式写 null。`
            : `${where}：guess 为 ${JSON.stringify(t.guess)}，只接受 A、B 或 null。`,
        });
        structural = true;
      }
      if (t.fixed === undefined) fixed = false;
      else if (typeof t.fixed === 'boolean') fixed = t.fixed;
      else {
        errors.push({ batchId: label, message: `${where}：fixed 必须为布尔值。` });
        structural = true;
      }
      trials.push({ truth, guess, fixed });
    });
    totalSlots += b.trials.length;

    if (aCountValid && !structural) {
      const aCount = trials.filter((t) => t.truth === 'A').length;
      if (aCount !== b.aCount) {
        errors.push({
          batchId: label,
          message: `批次 ${label}：记录真值中有 ${aCount} 个 A，与预设 aCount=${b.aCount} 不符；该批的 A 名额无法由随机分配复现。`,
        });
      }
    }
    batches.push({
      id: label,
      index: bi,
      aCount: aCountValid ? b.aCount : null,
      trials,
      n: trials.length,
    });
  });

  if (totalSlots > MAX_SLOTS) {
    errors.push({ batchId: null, message: `记录共 ${totalSlots} 个槽位，超过 ${MAX_SLOTS} 次的上限。` });
  }
  return { batches, errors };
}

// ---- 大整数与小工具 -------------------------------------------------------
const binomCache = new Map();
export function binomRow(m) {
  let row = binomCache.get(m);
  if (row) return row;
  row = new Array(m + 1);
  row[0] = 1n;
  for (let i = 1; i <= m; i++) row[i] = (row[i - 1] * BigInt(m - i + 1)) / BigInt(i);
  binomCache.set(m, row);
  return row;
}

export function gcdBig(a, b) {
  if (a < 0n) a = -a;
  if (b < 0n) b = -b;
  while (b) { const r = a % b; a = b; b = r; }
  return a;
}

export function frac(n, d) {
  if (n === 0n) return '0/1';
  if (d === 0n) throw new Error('零分母');
  const g = gcdBig(n, d);
  return `${n / g}/${d / g}`;
}

export function bitLength(n) {
  if (n === 0n) return 0;
  return n.toString(2).length;
}

export function ratioDouble(num, den) {
  if (num === 0n) return 0;
  const nb = bitLength(num), db = bitLength(den);
  if (nb <= 1000 && db <= 1000) return Number(num) / Number(den);
  const ns = nb > 60 ? nb - 60 : 0;
  const ds = db > 60 ? db - 60 : 0;
  const a = Number(num >> BigInt(ns));
  const b = Number(den >> BigInt(ds));
  return (a / b) * Math.pow(2, ns - ds);
}

export function approxBig(n) {
  if (n < 1000000n) return String(n);
  const s = n.toString();
  const digits = s.length;
  return `${s[0]}.${s.slice(1, 4)}e${digits - 1}`;
}

// ---- 单批精确命中数分布 ---------------------------------------------------
function batchDistribution(b, scored) {
  const trials = b.trials;
  let fixedA = 0, baseHits = 0, active = 0;
  let m1 = 0, m2 = 0, m3 = 0; // 计分作答猜 A / 计分作答猜 B / 不产生得分的非 fixed 槽位
  for (let i = 0; i < trials.length; i++) {
    const t = trials[i];
    const on = !!scored[i] && t.guess !== null;
    if (on) active++;
    if (t.fixed) {
      if (t.truth === 'A') fixedA++;
      if (on && t.guess === t.truth) baseHits++;
    } else if (!on) m3++;
    else if (t.guess === 'A') m1++;
    else m2++;
  }
  const nFree = m1 + m2 + m3;
  const kFree = b.aCount - fixedA;
  const sizes = [m1, m2, m3];
  const rows = [binomRow(m1), binomRow(m2), binomRow(m3)];
  const freeCounts = new Array(m1 + m2 + 1).fill(0n);

  // 两个较小的组配对枚举，第三组由 A 名额约束唯一确定。
  const pairs = [[0, 1, 2], [0, 2, 1], [1, 2, 0]];
  let best = pairs[0], bestProd = Infinity;
  for (const p of pairs) {
    const prod = (sizes[p[0]] + 1) * (sizes[p[1]] + 1);
    if (prod < bestProd) { bestProd = prod; best = p; }
  }
  const [i, j, k] = best;

  for (let a = 0; a <= sizes[i]; a++) {
    const ca = rows[i][a];
    if (ca === 0n) continue;
    for (let bb = 0; bb <= sizes[j]; bb++) {
      const cb = rows[j][bb];
      if (cb === 0n) continue;
      const c = kFree - a - bb;
      if (c < 0 || c > sizes[k]) continue;
      const cc = rows[k][c];
      if (cc === 0n) continue;
      const amt = [0, 0, 0];
      amt[i] = a; amt[j] = bb; amt[k] = c;
      const h = m2 + amt[0] - amt[1];
      freeCounts[h] += ca * cb * cc;
    }
  }
  const counts = new Array(baseHits + m1 + m2 + 1).fill(0n);
  for (let h = 0; h < freeCounts.length; h++) {
    if (freeCounts[h]) counts[baseHits + h] = freeCounts[h];
  }
  const rowN = binomRow(nFree);
  const denominator = rowN[kFree];

  return {
    id: b.id,
    n: b.n,
    aCount: b.aCount,
    fixedCount: trials.filter((t) => t.fixed).length,
    fixedA,
    freeSlots: nFree,
    kFree,
    active,
    baseHits,
    maxHits: baseHits + m1 + m2,
    counts, // 绝对命中数 -> 分配方案数
    denominator,
    denomText: nFree === 0 ? 'C(0,0)=1' : `C(${nFree},${kFree})=${approxBig(denominator)}`,
  };
}

// 单批分配空间的静态摘要（不依赖命中分布，可在拒绝状态展示）。
export function batchSpace(b, scored) {
  const trials = b.trials;
  let fixedA = 0, active = 0, answered = 0;
  for (let i = 0; i < trials.length; i++) {
    const t = trials[i];
    if (t.fixed && t.truth === 'A') fixedA++;
    if (!!scored[i] && t.guess !== null) active++;
    if (!!scored[i] && t.guess !== null) answered++;
  }
  const freeSlots = trials.filter((t) => !t.fixed).length;
  const kFree = (b.aCount === null ? null : b.aCount - fixedA);
  const valid = kFree !== null && kFree >= 0 && kFree <= freeSlots;
  const denominator = valid ? binomRow(freeSlots)[kFree] : null;
  return { freeSlots, fixedA, kFree, valid, active, answered, denominator };
}

export function analyze(batches, scoredByBatch) {
  const perBatch = [];
  let E = 0, N = 0, observed = 0, maxHits = 0;

  for (let bi = 0; bi < batches.length; bi++) {
    const b = batches[bi];
    if (b.aCount === null) continue;
    const scored = scoredByBatch?.[bi] ?? b.trials.map(() => true);
    const d = batchDistribution(b, scored);
    perBatch.push(d);
    E += d.active;
    N += b.aCount;
    maxHits += d.maxHits;
    for (let i = 0; i < b.trials.length; i++) {
      const t = b.trials[i];
      if (!!scored[i] && t.guess !== null && t.guess === t.truth) observed++;
    }
  }
  if (perBatch.length === 0) {
    return { ok: false, error: '没有可计算的批次。' };
  }

  let total = [1n];
  let denominator = 1n;
  for (const d of perBatch) {
    denominator *= d.denominator;
    const next = new Array(total.length + d.counts.length - 1).fill(0n);
    for (let i = 0; i < total.length; i++) {
      const a = total[i];
      if (a === 0n) continue;
      for (let j = 0; j < d.counts.length; j++) {
        const c = d.counts[j];
        if (c === 0n) continue;
        next[i + j] += a * c;
      }
    }
    total = next;
  }

  let geCount = 0n;
  for (let h = observed; h < total.length; h++) if (total[h]) geCount += total[h];

  const rows = [];
  let longestFrac = 0;
  for (let s = 0; s <= E; s++) {
    const c = s < total.length ? total[s] : 0n;
    const f = frac(c, denominator);
    if (f.length > longestFrac) longestFrac = f.length;
    rows.push({ score: s, count: c, fraction: f, prob: ratioDouble(c, denominator) });
  }

  const geFraction = frac(geCount, denominator);
  const batchesInfo = perBatch.map((d) => ({
    id: d.id,
    n: d.n,
    aCount: d.aCount,
    fixedCount: d.fixedCount,
    freeSlots: d.freeSlots,
    kFree: d.kFree,
    active: d.active,
    maxHits: d.maxHits,
    denomText: d.denomText,
    denom: d.denominator,
  }));

  return {
    ok: true,
    batches: batchesInfo,
    E, N,
    observed,
    denominator,
    geCount,
    geFraction,
    geProb: ratioDouble(geCount, denominator),
    rows,
    longestFrac,
    maxHits,
    csv: makeCsv(rows, geFraction),
  };
}

export function makeCsv(rows, geFraction) {
  const lines = ['score,probability,probability_ge_actual'];
  for (const r of rows) lines.push(`${r.score},${r.fraction},${geFraction}`);
  return lines.join('\n') + '\n';
}
