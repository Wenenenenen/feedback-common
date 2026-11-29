/* Haptic duty conformer solver.
 *
 * Model (see samples/haptic-duty.json):
 *   power   : shared supply cap on gearL + gearR (0..6)
 *   cool    : per-side cooling per tick (0..24), applied first, floored at 0
 *   heatCap : per-side temperature ceiling (0..24)
 *   tailCap : per-side end-of-run temperature ceiling (<= heatCap)
 *   ticks[] : { target:[L,R] 0..3, weight:[L,R] 0..255, lock:[L|null,R|null] }
 *
 * Per tick: gear 0..3; |gear - previous tick gear| <= 1 per side;
 * gearL + gearR <= power; temp' = max(0, temp - cool) + gear^2 <= heatCap.
 * Start gears and temps are 0. The last tick ends at gear 0 on both sides and
 * within tailCap. No extra ticks are appended.
 *
 * Objective, lexicographic:
 *   1) total weighted absolute deviation  sum weight * |gear - target|
 *   2) total gear shifts (both sides; the first tick compares against 0)
 *   3) tick-by-tick smallest (gearL, gearR), in that order
 *
 * Exact solution: backward DP over (gearL, gearR, tempL, tempR), restricted to
 * the states a forward pass proves reachable at each tick. No external
 * scheduling solver.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HapticSolver = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_TICKS = 1800;

  function isInt(v, lo, hi) {
    return Number.isInteger(v) && v >= lo && v <= hi;
  }

  function validate(model) {
    const errors = [];
    if (!model || typeof model !== 'object' || Array.isArray(model)) return ['数据必须是 JSON 对象'];
    const power = model.power, cool = model.cool, heatCap = model.heatCap, tailCap = model.tailCap;
    if (!isInt(power, 0, 6)) errors.push('power 必须是 0..6 的整数');
    if (!Array.isArray(cool) || cool.length !== 2 || !isInt(cool[0], 0, 24) || !isInt(cool[1], 0, 24)) errors.push('cool 必须是两个 0..24 的整数');
    if (!Array.isArray(heatCap) || heatCap.length !== 2 || !isInt(heatCap[0], 0, 24) || !isInt(heatCap[1], 0, 24)) errors.push('heatCap 必须是两个 0..24 的整数');
    if (!Array.isArray(tailCap) || tailCap.length !== 2 || !isInt(tailCap[0], 0, 24) || !isInt(tailCap[1], 0, 24)) errors.push('tailCap 必须是两个 0..24 的整数');
    if (Array.isArray(heatCap) && Array.isArray(tailCap)) {
      if (tailCap[0] > heatCap[0] || tailCap[1] > heatCap[1]) errors.push('tailCap 不得大于 heatCap');
    }
    if (!Array.isArray(model.ticks)) errors.push('ticks 必须是数组');
    else if (model.ticks.length < 1) errors.push('至少需要 1 拍');
    else if (model.ticks.length > MAX_TICKS) errors.push(`最多 ${MAX_TICKS} 拍，当前 ${model.ticks.length} 拍`);
    else {
      for (let i = 0; i < model.ticks.length; i++) {
        const tk = model.ticks[i];
        const at = `第 ${i + 1} 拍`;
        if (!tk || typeof tk !== 'object') { errors.push(`${at} 不是对象`); continue; }
        for (const key of ['target', 'weight', 'lock']) {
          if (!Array.isArray(tk[key]) || tk[key].length !== 2) errors.push(`${at} ${key} 必须是长度 2 的数组`);
        }
        if (Array.isArray(tk.target)) {
          if (!isInt(tk.target[0], 0, 3) || !isInt(tk.target[1], 0, 3)) errors.push(`${at} target 必须是两个 0..3 的整数`);
        }
        if (Array.isArray(tk.weight)) {
          if (!isInt(tk.weight[0], 0, 255) || !isInt(tk.weight[1], 0, 255)) errors.push(`${at} weight 必须是两个 0..255 的整数`);
        }
        if (Array.isArray(tk.lock)) {
          for (let s = 0; s < 2; s++) {
            if (tk.lock[s] !== null && !isInt(tk.lock[s], 0, 3)) errors.push(`${at} lock 必须是 null 或 0..3 的整数`);
          }
        }
      }
    }
    return errors;
  }

  function solve(model) {
    const errors = validate(model);
    if (errors.length) {
      return { ok: false, status: 'invalid', errors, message: errors.join('；') };
    }
    const ticks = model.ticks;
    const N = ticks.length;
    const power = model.power;
    const coolL = model.cool[0], coolR = model.cool[1];
    const capL = model.heatCap[0], capR = model.heatCap[1];
    const tailL = model.tailCap[0], tailR = model.tailCap[1];
    const TL = capL + 1, TR = capR + 1;
    const S = 16 * TL * TR;
    const BIG = 2 * N + 4; // primary (deviation) dominates any secondary difference

    // ---------- state tables ----------
    const stGL = new Uint8Array(S), stGR = new Uint8Array(S);
    const stTL = new Uint8Array(S), stTR = new Uint8Array(S);
    const validArr = [];
    const codeValid = new Uint8Array(16);
    for (let code = 0; code < 16; code++) {
      const gL = code >> 2, gR = code & 3;
      if (gL + gR > power) continue;
      codeValid[code] = 1;
      for (let tL = 0; tL <= capL; tL++) {
        for (let tR = 0; tR <= capR; tR++) {
          const s = (code * TL + tL) * TR + tR;
          stGL[s] = gL; stGR[s] = gR; stTL[s] = tL; stTR[s] = tR;
          validArr.push(s);
        }
      }
    }
    const V = validArr.length;
    const posOf = new Int32Array(S).fill(-1);
    for (let vi = 0; vi < V; vi++) posOf[validArr[vi]] = vi;

    // ---------- transitions (state -> next states) ----------
    const tmpChoice = [], tmpSucc = [], tmpSec = [], tmpStart = [0];
    for (let vi = 0; vi < V; vi++) {
      const s = validArr[vi];
      const gL = stGL[s], gR = stGR[s], tL = stTL[s], tR = stTR[s];
      for (let nL = Math.max(0, gL - 1); nL <= Math.min(3, gL + 1); nL++) {
        for (let nR = Math.max(0, gR - 1); nR <= Math.min(3, gR + 1); nR++) {
          const code = (nL << 2) | nR;
          if (!codeValid[code]) continue;
          const ntL = Math.max(0, tL - coolL) + nL * nL;
          if (ntL > capL) continue;
          const ntR = Math.max(0, tR - coolR) + nR * nR;
          if (ntR > capR) continue;
          tmpChoice.push(code);
          tmpSucc.push(((code * TL + ntL) * TR) + ntR);
          tmpSec.push((nL !== gL ? 1 : 0) + (nR !== gR ? 1 : 0));
        }
      }
      tmpStart.push(tmpChoice.length);
    }
    const transStart = Int32Array.from(tmpStart);
    const transChoice = Uint8Array.from(tmpChoice);
    const transSucc = Uint16Array.from(tmpSucc);
    const transSec = Uint8Array.from(tmpSec);

    // ---------- forward reachability (tick constraints only, no tail rule) ----------
    // reachBits[t] = set of states reachable after ticks 0..t.
    const B = (S + 7) >> 3;
    const reachBits = new Array(N);
    let reach = new Uint8Array(S);
    let nextReach = new Uint8Array(S);
    let list = [0];
    let prefixBreak = -1;
    let reachableBefore = 1;

    for (let t = 0; t < N; t++) {
      const tk = ticks[t];
      const lockL = tk.lock[0], lockR = tk.lock[1];
      const nextList = [];
      for (let li = 0; li < list.length; li++) {
        const vi = posOf[list[li]];
        for (let k = transStart[vi], ke = transStart[vi + 1]; k < ke; k++) {
          const c = transChoice[k];
          const nL = c >> 2, nR = c & 3;
          if (lockL !== null && nL !== lockL) continue;
          if (lockR !== null && nR !== lockR) continue;
          const su = transSucc[k];
          if (!nextReach[su]) { nextReach[su] = 1; nextList.push(su); }
        }
      }
      if (nextList.length === 0) {
        prefixBreak = t;
        reachableBefore = list.length;
        break;
      }
      const bits = new Uint8Array(B);
      for (let i = 0; i < nextList.length; i++) bits[nextList[i] >> 3] |= 1 << (nextList[i] & 7);
      reachBits[t] = bits;
      for (let li = 0; li < list.length; li++) reach[list[li]] = 0;
      const tmp = reach; reach = nextReach; nextReach = tmp;
      list = nextList;
    }

    if (prefixBreak >= 0) {
      const prefixSchedule = reconstructPrefix(reachBits, prefixBreak, stGL, stGR, stTL, stTR,
        transStart, transChoice, transSucc, posOf, ticks, coolL, coolR);
      if (prefixBreak === 0) {
        // Nothing could ever move: the reference boundary is the start state.
        prefixSchedule.length = 0;
      }
      const hint = diagnoseBreak(prefixBreak, ticks, power, reachBits, stGL, stGR);
      return {
        ok: false, status: 'prefix-infeasible', breakTick: prefixBreak,
        reachableBefore, breakHint: hint,
        schedule: prefixSchedule, totals: summarize(prefixSchedule), reference: true,
        message: `第 ${prefixBreak + 1} 拍（索引 ${prefixBreak}）起没有任何可延续的前缀。`,
        N, power, stateCount: S
      };
    }

    // ---------- backward DP ----------
    const arg = new Uint8Array(N * S).fill(255);
    const primEnc = new Float64Array(16);
    const layerStates = new Int32Array(V);
    let fNext = new Float64Array(S).fill(Infinity);
    let fCur = new Float64Array(S).fill(Infinity);
    for (let vi = 0; vi < V; vi++) {
      const s = validArr[vi];
      if (stGL[s] === 0 && stGR[s] === 0 && stTL[s] <= tailL && stTR[s] <= tailR) fNext[s] = 0;
    }

    for (let t = N - 1; t >= 0; t--) {
      const tk = ticks[t];
      const tgtL = tk.target[0], tgtR = tk.target[1];
      const wL = tk.weight[0], wR = tk.weight[1];
      const lockL = tk.lock[0], lockR = tk.lock[1];
      for (let code = 0; code < 16; code++) {
        const nL = code >> 2, nR = code & 3;
        if (!codeValid[code] ||
            (lockL !== null && nL !== lockL) ||
            (lockR !== null && nR !== lockR)) {
          primEnc[code] = Infinity;
          continue;
        }
        primEnc[code] = (wL * Math.abs(nL - tgtL) + wR * Math.abs(nR - tgtR)) * BIG;
      }
      const base = t * S;
      // layer(t) = states reachable after t ticks; layer(0) = {0}
      const n = t === 0 ? 1 : readBits(reachBits[t - 1], layerStates);
      if (t === 0) layerStates[0] = 0;
      for (let li = 0; li < n; li++) {
        const s = layerStates[li];
        const vi = posOf[s];
        let best = Infinity, bestC = 255;
        for (let k = transStart[vi], ke = transStart[vi + 1]; k < ke; k++) {
          const c = transChoice[k];
          const pc = primEnc[c];
          if (pc === Infinity) continue;
          const v = pc + fNext[transSucc[k]] + transSec[k];
          if (v < best || (v === best && c < bestC)) { best = v; bestC = c; }
        }
        fCur[s] = best;
        arg[base + s] = bestC;
      }
      const fTmp = fNext; fNext = fCur; fCur = fTmp;
    }

    const rootCost = fNext[0];
    if (!(rootCost < Infinity)) {
      return tailFailure(N, power, S, ticks, coolL, coolR, tailL, tailR, TL, TR, V, validArr,
        stGL, stGR, stTL, stTR, transStart, transChoice, transSucc, reachBits, posOf,
        codeValid, arg);
    }

    // ---------- reconstruct (smallest code among optimal continuations) ----------
    const schedule = [];
    let state = 0;
    let prevL = 0, prevR = 0;
    let sumDev = 0, sumShift = 0, maxTL = 0, maxTR = 0;
    for (let t = 0; t < N; t++) {
      const c = arg[t * S + state];
      if (c === 255) throw new Error('internal: no transition at tick ' + t);
      const nL = c >> 2, nR = c & 3;
      const ntL = Math.max(0, stTL[state] - coolL) + nL * nL;
      const ntR = Math.max(0, stTR[state] - coolR) + nR * nR;
      const row = rowFrom(t, c, prevL, prevR, ticks[t], ntL, ntR);
      sumDev += row.devL + row.devR;
      sumShift += row.shiftL + row.shiftR;
      if (ntL > maxTL) maxTL = ntL;
      if (ntR > maxTR) maxTR = ntR;
      schedule.push(row);
      prevL = nL; prevR = nR;
      state = c * TL * TR + ntL * TR + ntR;
    }

    return {
      ok: true, status: 'optimal',
      message: '已找到精确最优方案。',
      N, power, stateCount: S,
      totals: {
        deviation: sumDev,
        shifts: sumShift,
        maxTempL: maxTL, maxTempR: maxTR,
        endTempL: schedule[N - 1].tempL,
        endTempR: schedule[N - 1].tempR,
        endGearL: schedule[N - 1].gearL,
        endGearR: schedule[N - 1].gearR
      },
      schedule,
      costEncoded: rootCost
    };
  }

  /* ---------- helpers ---------- */

  function readBits(bits, out) {
    let n = 0;
    for (let b = 0, len = bits.length; b < len; b++) {
      let m = bits[b];
      while (m) {
        const low = m & -m;
        out[n++] = (b << 3) + (31 - Math.clz32(low));
        m ^= low;
      }
    }
    return n;
  }

  function rowFrom(t, code, prevL, prevR, tk, ntL, ntR) {
    const nL = code >> 2, nR = code & 3;
    return {
      t,
      targetL: tk.target[0], targetR: tk.target[1],
      weightL: tk.weight[0], weightR: tk.weight[1],
      lockL: tk.lock[0], lockR: tk.lock[1],
      gearL: nL, gearR: nR,
      tempL: ntL, tempR: ntR,
      shiftL: nL !== prevL ? 1 : 0,
      shiftR: nR !== prevR ? 1 : 0,
      devL: tk.weight[0] * Math.abs(nL - tk.target[0]),
      devR: tk.weight[1] * Math.abs(nR - tk.target[1])
    };
  }

  /* Prefix path: greedy forward, smallest code whose successor is reachable
   * at the next tick. reachBits[k] holds the reachable set after k+1 ticks. */
  function reconstructPrefix(reachBits, last, stGL, stGR, stTL, stTR,
    transStart, transChoice, transSucc, posOf, ticks, coolL, coolR) {
    const out = [];
    let state = 0, prevL = 0, prevR = 0;
    for (let t = 0; t < last; t++) {
      const tk = ticks[t];
      let chosen = -1, nextState = state, ntL = stTL[state], ntR = stTR[state];
      const vi = posOf[state];
      for (let k = transStart[vi], ke = transStart[vi + 1]; k < ke; k++) {
        const c = transChoice[k];
        const nL = c >> 2, nR = c & 3;
        if (tk.lock[0] !== null && nL !== tk.lock[0]) continue;
        if (tk.lock[1] !== null && nR !== tk.lock[1]) continue;
        const su = transSucc[k];
        if (!((reachBits[t][su >> 3] >> (su & 7)) & 1)) continue;
        chosen = c; nextState = su;
        ntL = Math.max(0, stTL[state] - coolL) + nL * nL;
        ntR = Math.max(0, stTR[state] - coolR) + nR * nR;
        break;
      }
      if (chosen < 0) break; // defensive; should not happen
      out.push(rowFrom(t, chosen, prevL, prevR, tk, ntL, ntR));
      prevL = chosen >> 2; prevR = chosen & 3;
      state = nextState;
    }
    return out;
  }

  /* Why did tick t have no continuation? */
  function diagnoseBreak(t, ticks, power, reachBits, stGL, stGR) {
    const tk = ticks[t];
    const lockL = tk.lock[0], lockR = tk.lock[1];
    const detail = { lockL, lockR, power, tick: t };
    if (lockL !== null && lockR !== null && lockL + lockR > power) return { reason: 'lock-power', detail };
    if (lockL !== null && lockL > power) return { reason: 'lock-power', detail };
    if (lockR !== null && lockR > power) return { reason: 'lock-power', detail };
    const states = [];
    if (t === 0) states.push(0);
    else {
      const bits = reachBits[t - 1];
      for (let b = 0; b < bits.length; b++) {
        let m = bits[b];
        while (m) {
          const low = m & -m;
          states.push((b << 3) + (31 - Math.clz32(low)));
          m ^= low;
        }
      }
    }
    const gearsL = new Set(), gearsR = new Set();
    for (const s of states) { gearsL.add(stGL[s]); gearsR.add(stGR[s]); }
    detail.reachableGearL = [...gearsL].sort();
    detail.reachableGearR = [...gearsR].sort();
    let anyStep = false;
    for (const gL of gearsL) {
      if (lockL !== null && Math.abs(gL - lockL) > 1) continue;
      for (const gR of gearsR) {
        if (lockR !== null && Math.abs(gR - lockR) > 1) continue;
        if (gL + gR > power) continue;
        anyStep = true;
      }
    }
    if (!anyStep) {
      if (lockL !== null || lockR !== null) return { reason: 'lock-step', detail };
      return { reason: 'step', detail };
    }
    return { reason: 'heat', detail };
  }

  /* Tail-condition failure: prefix-wise feasible but no full plan ends at
   * gear 0/0 within the tail caps. Report the closest reachable end
   * temperatures (end gears still 0) and a reference schedule reaching them. */
  function tailFailure(N, power, S, ticks, coolL, coolR, tailL, tailR, TL, TR, V, validArr,
    stGL, stGR, stTL, stTR, transStart, transChoice, transSucc, reachBits, posOf,
    codeValid, arg) {
    const PEN = 1e6;
    let fA = new Float64Array(S).fill(Infinity);
    let fB = new Float64Array(S).fill(Infinity);
    for (let vi = 0; vi < V; vi++) {
      const s = validArr[vi];
      if (stGL[s] !== 0 || stGR[s] !== 0) continue;
      const overL = stTL[s] > tailL ? 1 : 0;
      const overR = stTR[s] > tailR ? 1 : 0;
      const excess = Math.max(0, stTL[s] - tailL) + Math.max(0, stTR[s] - tailR);
      fA[s] = (overL + overR) * PEN + excess;
    }
    const allowedArr = new Uint8Array(16);
    const layerStates = new Int32Array(V);
    for (let t = N - 1; t >= 0; t--) {
      const tk = ticks[t];
      const lockL = tk.lock[0], lockR = tk.lock[1];
      for (let code = 0; code < 16; code++) {
        const nL = code >> 2, nR = code & 3;
        allowedArr[code] = (!codeValid[code] ||
          (lockL !== null && nL !== lockL) ||
          (lockR !== null && nR !== lockR)) ? 0 : 1;
      }
      const base = t * S;
      const n = t === 0 ? 1 : readBits(reachBits[t - 1], layerStates);
      if (t === 0) layerStates[0] = 0;
      for (let li = 0; li < n; li++) {
        const s = layerStates[li];
        const vi = posOf[s];
        let best = Infinity, bestC = 255;
        for (let k = transStart[vi], ke = transStart[vi + 1]; k < ke; k++) {
          const c = transChoice[k];
          if (!allowedArr[c]) continue;
          const v = fA[transSucc[k]];
          if (v < best || (v === best && c < bestC)) { best = v; bestC = c; }
        }
        fB[s] = best;
        arg[base + s] = bestC;
      }
      const tmp = fA; fA = fB; fB = tmp;
    }
    if (!(fA[0] < Infinity)) {
      return {
        ok: false, status: 'tail-infeasible', tailReason: 'zero-unreachable',
        message: '前缀逐拍可行，但末拍无法同时落到两侧 0 挡（锁挡或换挡步进限制）。',
        N, power, stateCount: S
      };
    }

    let state = 0, prevL = 0, prevR = 0;
    const schedule = [];
    for (let t = 0; t < N; t++) {
      const c = arg[t * S + state];
      const nL = c >> 2, nR = c & 3;
      const ntL = Math.max(0, stTL[state] - coolL) + nL * nL;
      const ntR = Math.max(0, stTR[state] - coolR) + nR * nR;
      schedule.push(rowFrom(t, c, prevL, prevR, ticks[t], ntL, ntR));
      prevL = nL; prevR = nR;
      state = c * TL * TR + ntL * TR + ntR;
    }
    const endL = stTL[state], endR = stTR[state];
    let firstOver = -1;
    for (let i = 0; i < schedule.length; i++) {
      if (schedule[i].tempL > tailL || schedule[i].tempR > tailR) { firstOver = i; break; }
    }
    return {
      ok: false, status: 'tail-infeasible', tailReason: 'tail-cap',
      tailHint: {
        endL, endR, capL: tailL, capR: tailR,
        overL: Math.max(0, endL - tailL), overR: Math.max(0, endR - tailR),
        firstOver
      },
      schedule, totals: summarize(schedule), reference: true,
      message: `前缀逐拍可行，末拍也能落到两侧 0 挡，但尾温仍为 左 ${endL}° / 右 ${endR}°，` +
        `超过尾热上限 ${tailL}° / ${tailR}°。`,
      N, power, stateCount: S
    };
  }

  function summarize(schedule) {
    if (!schedule || schedule.length === 0) {
      return {
        deviation: 0, shifts: 0, maxTempL: 0, maxTempR: 0,
        endTempL: 0, endTempR: 0, endGearL: 0, endGearR: 0, empty: true
      };
    }
    let dev = 0, shifts = 0, maxTL = 0, maxTR = 0;
    for (const s of schedule) {
      dev += s.devL + s.devR;
      shifts += s.shiftL + s.shiftR;
      if (s.tempL > maxTL) maxTL = s.tempL;
      if (s.tempR > maxTR) maxTR = s.tempR;
    }
    const last = schedule[schedule.length - 1];
    return {
      deviation: dev, shifts, maxTempL: maxTL, maxTempR: maxTR,
      endTempL: last.tempL, endTempR: last.tempR,
      endGearL: last.gearL, endGearR: last.gearR
    };
  }

  return { solve, validate, MAX_TICKS };
});
