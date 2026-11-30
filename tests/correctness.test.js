#!/usr/bin/env node
/**
 * 正确性对拍：随机生成小规模项目，用独立暴力枚举验证 solver 的结论。
 * 验证内容：
 *  1. solver 判 unsolvable/no-combination 时，暴力枚举同样无解；
 *  2. solver 给解时，解合法（同组合不重叠、同槽同插值、宽度连续、pin 满足）；
 *  3. 暴力存在更优（槽更少）的解时，solver 必须同样用更少槽；
 *  4. 字典序最优：暴力枚举所有合法解，比较名称排序后的起始分量序列；
 *  5. 所有在合法组合出现过的变量都被分配，未出现的变量标记 inactive。
 *
 * 暴力器完全独立实现，不引用 solver 内部函数。
 */
'use strict';
const path = require('path');
const MVSolver = require(path.join(__dirname, '..', 'src', 'solver.js'));

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genProject(rng) {
  const F = 1 + Math.floor(rng() * 4); // 1..4 开关 -> 至多 16 组合
  const flags = Array.from({ length: F }, (_, i) => 'f' + i);
  const S = 1 + Math.floor(rng() * 3); // 1..3 槽
  const V = 1 + Math.floor(rng() * 5); // 1..5 变量
  const interps = ['smooth', 'flat', 'noperspective'];
  const varyings = [];
  for (let i = 0; i < V; i++) {
    const width = 1 + Math.floor(rng() * 4);
    const v = {
      name: 'v' + String.fromCharCode(97 + i),
      width,
      interpolation: interps[Math.floor(rng() * interps.length)],
      on: [], off: [],
    };
    // 随机条件
    for (let f = 0; f < F; f++) {
      const r = rng();
      if (r < 0.28) v.on.push(flags[f]);
      else if (r < 0.56) v.off.push(flags[f]);
    }
    if (rng() < 0.22) {
      // pin：挑一个放得下的位置
      const candidates = [];
      for (let p = 0; p < 4 * S; p++) {
        if ((p & 3) + width <= 4) candidates.push(p);
      }
      v.pin = candidates[Math.floor(rng() * candidates.length)];
    }
    varyings.push(v);
  }
  const forbidden = [];
  const fr = 1 + Math.floor(rng() * 2);
  for (let k = 0; k < fr; k++) {
    const rule = { on: [], off: [] };
    for (let f = 0; f < F; f++) {
      const r = rng();
      if (r < 0.3) rule.on.push(flags[f]);
      else if (r < 0.6) rule.off.push(flags[f]);
    }
    forbidden.push(rule);
  }
  return { flags, slots: S, forbidden, varyings };
}

// ---------------- 独立暴力器 ----------------
function bruteForce(proj) {
  const F = proj.flags.length;
  const S = proj.slots;
  const total = 1 << F;
  const idx = new Map(proj.flags.map((f, i) => [f, i]));
  const condMask = (arr) => arr.reduce((m, f) => m | (1 << idx.get(f)), 0);
  const vInfo = proj.varyings.map((v) => ({
    ...v,
    onM: condMask(v.on || []),
    offM: condMask(v.off || []),
  }));
  const fInfo = proj.forbidden.map((r) => ({ onM: condMask(r.on || []), offM: condMask(r.off || []) }));

  const legal = [];
  for (let c = 0; c < total; c++) {
    let ok = true;
    for (const r of fInfo) {
      if ((c & r.onM) === r.onM && (c & r.offM) === 0) { ok = false; break; }
    }
    if (ok) legal.push(c);
  }
  if (!legal.length) return { status: 'no-combination', legalCount: 0 };

  const active = vInfo.map((v) =>
    legal.some((c) => (c & v.onM) === v.onM && (c & v.offM) === 0));
  const activeIdx = vInfo.map((_, i) => i).filter((i) => active[i]);

  // 每个活跃变量的候选位置
  const cands = activeIdx.map((vi) => {
    const v = vInfo[vi];
    const out = [];
    if (v.pin !== undefined && v.pin !== null) {
      const slot = v.pin >> 2, start = v.pin & 3;
      if (v.pin < 4 * S && start + v.width <= 4) out.push({ slot, start, p: v.pin });
    } else {
      for (let slot = 0; slot < S; slot++) {
        for (let start = 0; start + v.width <= 4; start++) out.push({ slot, start, p: slot * 4 + start });
      }
    }
    return out;
  });

  // 共现
  const co = (a, b) => legal.some((c) =>
    (c & vInfo[a].onM) === vInfo[a].onM && (c & vInfo[a].offM) === 0 &&
    (c & vInfo[b].onM) === vInfo[b].onM && (c & vInfo[b].offM) === 0);

  let best = null; // { maxSlot, seq }
  const assign = new Array(activeIdx.length);

  function lexSeq() {
    const names = activeIdx.map((vi) => vInfo[vi].name);
    const order = names.map((_, k) => k).sort((a, b) => (names[a] < names[b] ? -1 : names[a] > names[b] ? 1 : 0));
    return order.map((k) => assign[k].p);
  }

  function rec(k) {
    if (k === activeIdx.length) {
      let maxSlot = -1;
      for (const a of assign) maxSlot = Math.max(maxSlot, a.slot);
      const seq = lexSeq();
      if (!best || maxSlot < best.maxSlot ||
        (maxSlot === best.maxSlot && lexLess(seq, best.seq))) {
        best = { maxSlot, seq, assign: assign.map((a) => ({ ...a })) };
      }
      return;
    }
    const vi = activeIdx[k];
    outer:
    for (const pl of cands[k]) {
      for (let j = 0; j < k; j++) {
        const vj = activeIdx[j];
        const q = assign[j];
        if (q.slot !== pl.slot) continue;
        if (vInfo[vi].interpolation !== vInfo[vj].interpolation) continue outer;
        if (co(vi, vj) &&
          pl.start < q.start + vInfo[vj].width && q.start < pl.start + vInfo[vi].width) {
          continue outer;
        }
      }
      assign[k] = pl;
      rec(k + 1);
    }
  }
  rec(0);
  return { status: best ? 'ok' : 'unsolvable', best, active, activeIdx, legalCount: legal.length, vInfo };
}

function lexLess(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

// ---------------- 校验 solver 解的物理合法性 ----------------
function verifySolution(proj, r) {
  const errs = [];
  const S = proj.slots;
  const idx = new Map(proj.flags.map((f, i) => [f, i]));
  const condMask = (arr) => (arr || []).reduce((m, f) => m | (1 << idx.get(f)), 0);
  const vInfo = proj.varyings.map((v) => ({
    ...v, onM: condMask(v.on), offM: condMask(v.off),
  }));

  // 每个合法组合检查重叠 + 插值
  const total = 1 << proj.flags.length;
  for (let c = 0; c < total; c++) {
    const legal = r.legalCombos.some((lc) => lc.mask === c);
    if (!legal) continue;
    const used = new Map(); // slot -> Map(comp -> var)
    for (const v of vInfo) {
      if (!((c & v.onM) === v.onM && (c & v.offM) === 0)) continue;
      const a = r.varyings.find((x) => x.name === v.name);
      if (!a || !a.active) { errs.push(`组合${c} 中变量 ${v.name} 应活跃但未分配`); continue; }
      if (a.width !== v.width) errs.push(`${v.name} 宽度被改`);
      if (a.start + a.width > 4) errs.push(`${v.name} 越槽边界`);
      if (a.slot >= S) errs.push(`${v.name} 槽号越界`);
      if (v.pin !== undefined && v.pin !== null && a.p !== v.pin) errs.push(`${v.name} 未遵守 pin`);
      if (!used.has(a.slot)) used.set(a.slot, new Map());
      const m = used.get(a.slot);
      for (const comp of a.components) {
        if (m.has(comp)) errs.push(`组合${c} 槽${a.slot} 分量${comp} 重叠: ${m.get(comp)} / ${v.name}`);
        m.set(comp, v.name);
      }
    }
    // 同槽插值一致
    const slotInterp = new Map();
    for (const v of vInfo) {
      if (!((c & v.onM) === v.onM && (c & v.offM) === 0)) continue;
      const a = r.varyings.find((x) => x.name === v.name);
      if (!a || !a.active) continue;
      if (slotInterp.has(a.slot) && slotInterp.get(a.slot) !== v.interpolation) {
        errs.push(`组合${c} 槽${a.slot} 插值方式不一致`);
      }
      slotInterp.set(a.slot, v.interpolation);
    }
  }
  // 不活跃变量
  for (const v of vInfo) {
    const a = r.varyings.find((x) => x.name === v.name);
    const appearsActive = r.legalCombos.some((lc) =>
      (lc.mask & v.onM) === v.onM && (lc.mask & v.offM) === 0);
    if (appearsActive && (!a || !a.active)) errs.push(`${v.name} 在合法组合出现却未分配`);
    if (!appearsActive && a && a.active) errs.push(`${v.name} 从不活跃却被分配`);
  }
  return errs;
}

// ---------------- 主流程 ----------------
const N = parseInt(process.argv[2] || '400', 10);
const seedBase = parseInt(process.argv[3] || '20261201', 10);
let fails = 0;
const mismatchExamples = [];

for (let t = 0; t < N; t++) {
  const rng = mulberry32(seedBase + t * 7919);
  const proj = genProject(rng);
  let r;
  try {
    r = MVSolver.analyze(proj);
  } catch (e) {
    fails++;
    mismatchExamples.push({ proj, error: String(e && e.stack || e) });
    continue;
  }
  const bf = bruteForce(proj);

  if (r.status === 'timeout') { fails++; mismatchExamples.push({ proj, error: 'timeout' }); continue; }

  if (bf.status === 'no-combination') {
    if (r.errorCode !== 'no-combination') {
      fails++; mismatchExamples.push({ proj, got: r.errorCode, want: 'no-combination' });
    }
    continue;
  }
  if (bf.status === 'unsolvable') {
    if (r.errorCode !== 'unsolvable') {
      fails++; mismatchExamples.push({ proj, got: r.status + ':' + r.errorCode, want: 'unsolvable' });
    }
    continue;
  }
  // bf ok
  if (r.status !== 'ok') {
    fails++; mismatchExamples.push({ proj, got: r.status + ':' + r.errorCode, want: 'ok' });
    continue;
  }
  const physErrs = verifySolution(proj, r);
  if (physErrs.length) {
    fails++; mismatchExamples.push({ proj, physical: physErrs });
    continue;
  }
  // 最优槽号
  if (r.slotsUsed !== bf.best.maxSlot + 1) {
    fails++;
    mismatchExamples.push({ proj, gotSlots: r.slotsUsed, wantSlots: bf.best.maxSlot + 1 });
    continue;
  }
  // 字典序
  const names = proj.varyings.filter((v) => r.varyings.find((x) => x.name === v.name).active)
    .map((v) => v.name).sort();
  const gotSeq = names.map((nm) => r.varyings.find((x) => x.name === nm).p);
  if (JSON.stringify(gotSeq) !== JSON.stringify(bf.best.seq)) {
    fails++;
    mismatchExamples.push({ proj, gotSeq, wantSeq: bf.best.seq });
  }
}

console.log(`随机对拍 ${N} 例，失败 ${fails} 例`);
if (mismatchExamples.length) {
  console.log(JSON.stringify(mismatchExamples.slice(0, 5), null, 2));
  process.exit(1);
}
console.log('全部通过 ✔');
