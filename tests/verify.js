/* Independent brute-force verifier for small models, plus randomized differential tests. */
'use strict';
const { solve } = require('../src/solver.js');

function better(a, b) {
  if (a.dev !== b.dev) return a.dev < b.dev;
  if (a.shifts !== b.shifts) return a.shifts < b.shifts;
  for (let i = 0; i < a.gears.length; i++) if (a.gears[i] !== b.gears[i]) return a.gears[i] < b.gears[i];
  return false;
}

function brute(model) {
  const { power, cool, heatCap, tailCap, ticks } = model;
  const N = ticks.length;
  let best = null, anyFull = false, prefixLen = 0;
  const pathG = new Array(N);

  function pref(t, prevL, prevR, tL, tR) {
    if (t === N) return;
    const tk = ticks[t];
    const lockL = tk.lock[0], lockR = tk.lock[1];
    for (let nL = 0; nL < 4; nL++) {
      if (lockL !== null && nL !== lockL) continue;
      if (Math.abs(nL - prevL) > 1) continue;
      for (let nR = 0; nR < 4; nR++) {
        if (lockR !== null && nR !== lockR) continue;
        if (Math.abs(nR - prevR) > 1) continue;
        if (nL + nR > power) continue;
        const ntL = Math.max(0, tL - cool[0]) + nL * nL;
        const ntR = Math.max(0, tR - cool[1]) + nR * nR;
        if (ntL > heatCap[0] || ntR > heatCap[1]) continue;
        prefixLen = Math.max(prefixLen, t + 1);
        pref(t + 1, nL, nR, ntL, ntR);
      }
    }
  }
  pref(0, 0, 0, 0, 0);

  function dfs(t, prevL, prevR, tL, tR, dev, shifts) {
    if (t === N) {
      anyFull = true;
      const cand = { dev, shifts, gears: pathG.slice() };
      if (!best || better(cand, best)) best = cand;
      return;
    }
    const tk = ticks[t];
    const lockL = tk.lock[0], lockR = tk.lock[1];
    for (let nL = 0; nL < 4; nL++) {
      if (lockL !== null && nL !== lockL) continue;
      if (Math.abs(nL - prevL) > 1) continue;
      for (let nR = 0; nR < 4; nR++) {
        if (lockR !== null && nR !== lockR) continue;
        if (Math.abs(nR - prevR) > 1) continue;
        if (nL + nR > power) continue;
        const ntL = Math.max(0, tL - cool[0]) + nL * nL;
        const ntR = Math.max(0, tR - cool[1]) + nR * nR;
        if (ntL > heatCap[0] || ntR > heatCap[1]) continue;
        if (t === N - 1) {
          if (nL !== 0 || nR !== 0) continue;
          if (ntL > tailCap[0] || ntR > tailCap[1]) continue;
        }
        pathG[t] = (nL << 2) | nR;
        dfs(t + 1, nL, nR, ntL, ntR,
          dev + tk.weight[0] * Math.abs(nL - tk.target[0]) + tk.weight[1] * Math.abs(nR - tk.target[1]),
          shifts + (nL !== prevL ? 1 : 0) + (nR !== prevR ? 1 : 0));
      }
    }
  }
  dfs(0, 0, 0, 0, 0, 0, 0);
  return { best, anyFull, prefixLen, N };
}

function rnd(seed) { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; }

function randModel(r) {
  const ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const N = ri(1, 5);
  const power = ri(0, 6);
  const cool = [ri(0, 4), ri(0, 4)];
  const heatCap = [ri(0, 12), ri(0, 12)];
  const tailCap = [ri(0, heatCap[0]), ri(0, heatCap[1])];
  const ticks = [];
  for (let t = 0; t < N; t++) {
    ticks.push({
      target: [ri(0, 3), ri(0, 3)],
      weight: [ri(0, 9), ri(0, 9)],
      lock: [r() < 0.25 ? ri(0, 3) : null, r() < 0.25 ? ri(0, 3) : null],
    });
  }
  return { power, cool, heatCap, tailCap, ticks };
}

let fails = 0;
const trials = 5000;
for (let seed = 1; seed <= trials; seed++) {
  const r = rnd(seed * 2654435761);
  const m = randModel(r);
  const got = solve(m);
  const ref = brute(m);
  let wantStatus;
  if (ref.prefixLen < ref.N) wantStatus = 'prefix-infeasible';
  else if (!ref.anyFull) wantStatus = 'tail-infeasible';
  else wantStatus = 'optimal';
  if (got.status !== wantStatus) {
    fails++;
    console.log('STATUS MISMATCH seed', seed, got.status, wantStatus, JSON.stringify(m));
    if (fails > 5) break;
    continue;
  }
  if (wantStatus === 'prefix-infeasible') {
    if (got.breakTick !== ref.prefixLen) { fails++; console.log('BREAK MISMATCH seed', seed, got.breakTick, ref.prefixLen); }
  } else if (wantStatus === 'optimal') {
    if (got.totals.deviation !== ref.best.dev || got.totals.shifts !== ref.best.shifts) {
      fails++;
      console.log('OPT MISMATCH seed', seed, got.totals, ref.best, JSON.stringify(m));
    } else {
      const gs = got.schedule.map(s => (s.gearL << 2) | s.gearR);
      for (let i = 0; i < gs.length; i++) {
        if (gs[i] !== ref.best.gears[i]) {
          fails++;
          console.log('LEX MISMATCH seed', seed, 'tick', i, gs, ref.best.gears, JSON.stringify(m));
          break;
        }
      }
    }
  }
  if (fails > 5) break;
}
console.log(fails === 0 ? `OK: ${trials} randomized models match brute force` : `FAILURES: ${fails}`);
process.exit(fails === 0 ? 0 : 1);
