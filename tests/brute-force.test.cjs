"use strict";
// 独立暴力穷举（不剪枝全 DFS）与求解器结果对照，验证三级优化目标与无解判定。
const test = require("node:test");
const assert = require("node:assert/strict");
const F = require("../js/solver.js");

function bruteForce(chart) {
  const v = F.validateChart(chart, {});
  if (!v.ok) return { invalid: true };
  const m = F.buildModel(chart, v.lockMap);
  const byOrd = new Array(m.notes.length);
  let best = null;
  const lexLt = (a, b) => {
    for (let i = 0; i < a.length; i++) {
      const x = a[i], y = b[i];
      if (typeof x === "number") { if (x !== y) return x < y; }
      else { for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return x[j] < y[j]; }
    }
    return false;
  };
  const dfs = (bi, lk, holds, mmax, total) => {
    if (bi === m.startBeats.length) {
      const seq = byOrd.map(a => a[0] * F.NK + a[1]);
      const key = [mmax, total, seq];
      if (!best || lexLt(key, best.key)) best = { key, mmax, total };
      return;
    }
    const beat = m.startBeats[bi];
    const bn = m.startsAt.get(beat).map(o => m.notes[o]);
    const h2 = holds.map(x => (x && x.t > beat ? x : null));
    const hf = [0, 0, 0, 0], hk = [0, 0, 0, 0, 0, 0];
    h2.forEach((h, f) => { if (h) { hf[f] = 1; hk[h.k] = 1; } });
    const lists = bn.map(n => n.activeCands.filter(p => !hf[p[0]] && !hk[p[1]]));
    if (lists.some(l => l.length === 0)) return;
    const uf = hf.slice(), uk = hk.slice(), pick = [];
    const recurse = (i) => {
      if (i === bn.length) {
        for (const [lo, hi] of F.HANDS) {
          const occ = (f) => {
            const h = h2[f]; if (h) return h.k;
            const p = pick.find(x => x[0] === f); return p ? p[1] : null;
          };
          const a = occ(lo), b = occ(hi);
          if (a !== null && b !== null && a >= b) return;
        }
        const nlk = lk.slice(), nh = h2.map(x => x);
        let s = 0, mx = 0;
        pick.forEach((p, i) => {
          const f = p[0], k = p[1], d = Math.abs(k - lk[f]);
          s += d; mx = Math.max(mx, d); nlk[f] = k;
          if (bn[i].tail !== null) nh[f] = { k, t: bn[i].tail, ord: bn[i].ord };
          byOrd[bn[i].ord] = p;
        });
        dfs(bi + 1, nlk, nh, Math.max(mmax, mx), total + s);
        return;
      }
      for (const p of lists[i]) {
        if (uf[p[0]] || uk[p[1]]) continue;
        uf[p[0]] = 1; uk[p[1]] = 1; pick.push(p);
        recurse(i + 1);
        pick.pop(); uf[p[0]] = 0; uk[p[1]] = 0;
      }
    };
    recurse(0);
  };
  dfs(0, m.initialKeys.slice(), [null, null, null, null], 0, 0);
  return best ? { mmax: best.mmax, total: best.total } : { infeasible: true };
}

test("暴力穷举对照: 300 个随机小谱的状态与三级目标完全一致", () => {
  let seed = 20261201;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let mismatches = 0, solved = 0, infeas = 0;
  for (let t = 0; t < 300; t++) {
    const ns = [];
    const n = 5 + Math.floor(rnd() * 6);
    for (let i = 0; i < n; i++) {
      const at = Math.floor(rnd() * 4);
      const long = rnd() < 0.4;
      const note = { id: "n" + i, at, tail: long ? at + 1 + Math.floor(rnd() * 3) : null };
      if (rnd() < 0.6) {
        const set = new Set();
        const c = 1 + Math.floor(rnd() * 4);
        while (set.size < c) set.add(Math.floor(rnd() * 4) * F.NK + Math.floor(rnd() * 6));
        note.allowed = [...set].map(s => [Math.floor(s / F.NK), s % F.NK]);
      }
      ns.push(note);
    }
    ns.sort((a, b) => a.at - b.at);
    const chart = { initialKeys: [0, 1, 4, 5], notes: ns };
    const got = F.solveChart(chart, {}, { timeLimitMs: 30000 });
    const want = bruteForce(chart);
    if (want.infeasible) {
      infeas++;
      if (got.status !== "infeasible") { mismatches++; console.log("应为无解却给解", chart); }
      continue;
    }
    if (got.status !== "solved") { mismatches++; console.log("应可解却报", got.status, chart); continue; }
    solved++;
    if (got.metrics.maxMove !== want.mmax || got.metrics.totalMove !== want.total) {
      mismatches++;
      console.log("目标不一致", JSON.stringify(chart), "got", got.metrics, "want", want);
    }
    if (got.verify.ok === false) { mismatches++; console.log("自复核失败", got.verify.errors); }
  }
  assert.equal(mismatches, 0, "存在 " + mismatches + " 个不一致");
  assert.ok(solved > 100 && infeas > 0, "可解 " + solved + " 无解 " + infeas);
});
