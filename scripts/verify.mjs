// 正确性验证：DFS 枚举每条完整路径（逐路径独立计算成本/序列/进入帧），与引擎逐项对照。
// 规则：起点状态0或1；终点状态2P-1或2P；边=停留/进一格/音素跨空白跳到不同音素；
// 缺键不可走；锁只约束音素的“首次进入”边（进一格与跳跃都算首次进入，停留不算）。
import { prepareModel, align } from '../src/alignment.js';

let seed = 123456789;
function rand() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
const ri = (n) => Math.floor(rand() * n);

function brute(model) {
  const { P, T, L, blankLab, phoneLab, cost, ranges } = model;
  const cAt = (t, s) =>
    (s & 1) === 0 ? cost[t * L + blankLab] : cost[t * L + phoneLab[(s - 1) >> 1]];
  const lockOK = (k, t) => {
    const list = ranges[k];
    if (!list) return true;
    return list.some(([lo, hi]) => t >= lo && t <= hi);
  };

  let bestCost = Infinity;
  const bestPaths = []; // 每条是完整状态数组

  // 迭代 DFS，状态：[t, s, seq[]]
  const stack = [];
  for (const s of [0, 1]) {
    const c = cAt(0, s);
    if (c < 0) continue;
    if (s === 1 && !lockOK(0, 0)) continue;
    stack.push([1, s, [s], c]);
  }
  while (stack.length) {
    const [t, ps, seq, acc] = stack.pop();
    if (t === T) {
      if (ps !== 2 * P - 1 && ps !== 2 * P) continue;
      if (acc < bestCost) {
        bestCost = acc;
        bestPaths.length = 0;
        bestPaths.push(seq);
      } else if (acc === bestCost) {
        bestPaths.push(seq);
      }
      continue;
    }
    const isPhone = (ps & 1) === 1;
    const k = isPhone ? (ps - 1) >> 1 : ps >> 1;
    const tryEdge = (ns, entryK) => {
      const c = cAt(t, ns);
      if (c < 0) return;
      if (entryK >= 0 && !lockOK(entryK, t)) return;
      stack.push([t + 1, ns, seq.concat(ns), acc + c]);
    };
    tryEdge(ps, -1); // 停留
    if (isPhone) tryEdge(ps + 1, -1); // 音素->空白
    else if (k < P) tryEdge(ps + 1, k); // 空白->音素 k（首次进入）
    if (isPhone && k + 1 < P && phoneLab[k] !== phoneLab[k + 1]) {
      tryEdge(ps + 2, k + 1); // 跳跃（首次进入，仅不同音素）
    }
  }

  if (bestPaths.length === 0) return { feasible: false };

  // 字典序最小
  const lexLess = (a, b) => {
    for (let t = 0; t < T; t++) if (a[t] !== b[t]) return a[t] < b[t];
    return false;
  };
  let lex = bestPaths[0];
  for (const p of bestPaths) if (lexLess(p, lex)) lex = p;

  // 每条路径的进入帧：状态首次成为某音素的位置
  const earliest = new Array(P).fill(T);
  const latest = new Array(P).fill(-1);
  for (const p of bestPaths) {
    const seen = new Set();
    for (let t = 0; t < T; t++) {
      const s = p[t];
      if ((s & 1) === 1) {
        const k = (s - 1) >> 1;
        if (!seen.has(k)) {
          seen.add(k);
          if (t < earliest[k]) earliest[k] = t;
          if (t > latest[k]) latest[k] = t;
        }
      }
    }
  }
  return { feasible: true, cost: bestCost, lex, earliest, latest };
}

function genCase() {
  const T = 4 + ri(10);
  const P = 1 + ri(5);
  const nLab = 1 + ri(4);
  const phones = Array.from({ length: P }, () => 'p' + ri(nLab));
  const labels = [...new Set(phones), '_'];
  const costs = [];
  for (let t = 0; t < T; t++) {
    const row = {};
    for (const lab of labels) {
      if (rand() < 0.12) continue;
      row[lab] = ri(20);
    }
    costs.push(row);
  }
  const locks = {};
  const nLocks = ri(P + 1);
  for (let i = 0; i < nLocks; i++) {
    const k = ri(P);
    const lo = ri(T);
    const hi = lo + ri(Math.min(4, T - lo));
    if (rand() < 0.3 && hi - lo >= 2) {
      const mid = lo + 1 + ri(hi - lo - 1);
      locks[k] = [[lo, mid - 1], [mid, hi]];
    } else {
      locks[k] = [[lo, hi]];
    }
  }
  return { phones, lines: [], costs, locks };
}

let fails = 0;
const N = 20000;
for (let it = 0; it < N; it++) {
  const score = genCase();
  const model = prepareModel(score);
  const r = align(model);
  const b = brute(model);
  if (r.feasible !== b.feasible) {
    console.log('MISMATCH feasibility', it, JSON.stringify(score), r.feasible, b.feasible);
    if (++fails > 8) break;
    continue;
  }
  if (!r.feasible) continue;
  if (r.totalCost !== b.cost) {
    console.log('MISMATCH cost', it, r.totalCost, b.cost, JSON.stringify(score));
    if (++fails > 8) break;
  }
  const rp = Array.from(r.path);
  if (rp.some((v, i) => v !== b.lex[i])) {
    console.log('MISMATCH lex', it, rp.join(','), 'vs', b.lex.join(','), JSON.stringify(score));
    if (++fails > 8) break;
  }
  for (let k = 0; k < model.P; k++) {
    if (r.earliest[k] !== b.earliest[k] || r.latest[k] !== b.latest[k]) {
      console.log('MISMATCH range', it, 'phone', k, [r.earliest[k], r.latest[k]], 'vs', [b.earliest[k], b.latest[k]], JSON.stringify(score));
      fails++;
      break;
    }
  }
  if (fails > 8) break;
}
console.log(fails === 0 ? `ALL ${N} RANDOM CASES PASSED` : `${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
