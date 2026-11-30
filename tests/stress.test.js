#!/usr/bin/env node
/**
 * 满额性能压测：12 开关、18 变量、8 槽（规格上限），全部要求 12 秒内给结论。
 * 覆盖：
 *  A. 满额可解（高互斥密度，大量复用机会）
 *  B. 满额可解（高共现密度，接近容量边界）
 *  C. 满额无解（容量超限 / 插值碎片化）
 *  D. 无合法组合（forbidden 覆盖全部 4096 种）
 *  E. pin 越界
 *  F. 混合插值 + 随机 pin 的硬实例（多个种子）
 */
'use strict';
const path = require('path');
const MVSolver = require(path.join(__dirname, '..', 'src', 'solver.js'));

const F = 12, S = 8, V = 18;
const flags = Array.from({ length: F }, (_, i) => 'flag_' + i);
const interps = ['smooth', 'flat', 'noperspective', 'centroid'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 互斥型：6 个簇绑定到 3 个开关的不同取值（同一开关的 on/off 互斥），
// 任一组合下每对互斥簇至多一簇活跃 -> 槽位可大量复用
function caseMutex(rng) {
  const clusterCond = [
    { on: ['flag_0'], off: [] }, { on: [], off: ['flag_0'] },
    { on: ['flag_1'], off: [] }, { on: [], off: ['flag_1'] },
    { on: ['flag_2'], off: [] }, { on: [], off: ['flag_2'] },
  ];
  const varyings = [];
  for (let i = 0; i < V; i++) {
    const c = clusterCond[i % 6];
    // 宽度 1..2：每簇 3 个变量宽度和 <= 6，配合槽内连续摆放与簇间复用，保证可解
    varyings.push({
      name: 'var_' + String(i).padStart(2, '0'),
      width: 1 + Math.floor(rng() * 2),
      interpolation: 'smooth',
      on: c.on.slice(), off: c.off.slice(),
    });
  }
  return { flags, slots: S, forbidden: [], varyings };
}

// 共现型：条件宽松，绝大多数变量在多数组合共现 -> 容量压力，但宽度偏窄保证可解
function caseDense(rng) {
  const varyings = [];
  for (let i = 0; i < V; i++) {
    const v = {
      name: 'var_' + String(i).padStart(2, '0'),
      width: 1 + Math.floor(rng() * 2), // 1..2，总宽 <= 32，单插值可放进 8 槽
      interpolation: 'smooth',
      on: [], off: [],
    };
    for (let f = 0; f < F; f++) {
      const r = rng();
      if (r < 0.1) v.on.push(flags[f]);
      else if (r < 0.2) v.off.push(flags[f]);
    }
    varyings.push(v);
  }
  return { flags, slots: S, forbidden: [], varyings };
}

// 容量无解：8 个 width=4 且无条件（所有组合都同时出现），同插值也需要 8 槽，
// 再塞一个就超；这里用 9 个 width=4 必然无解
function caseCapacityImpossible() {
  const varyings = [];
  for (let i = 0; i < 9; i++) {
    varyings.push({
      name: 'big_' + i, width: 4, interpolation: 'smooth', on: [], off: [],
    });
  }
  return { flags, slots: S, forbidden: [], varyings };
}

// 插值碎片无解：单槽场景下，每个合法组合同时需要 5 个 smooth width-1 + 5 个 flat width-1
function caseInterpImpossible() {
  const varyings = [];
  for (let i = 0; i < 5; i++) {
    varyings.push({ name: 'sm_' + i, width: 1, interpolation: 'smooth', on: [], off: [] });
  }
  for (let i = 0; i < 5; i++) {
    varyings.push({ name: 'fl_' + i, width: 1, interpolation: 'flat', on: [], off: [] });
  }
  return { flags, slots: 1, forbidden: [], varyings };
}

// 无合法组合：两条规则覆盖整个布尔空间（on 为空 + off 单个开关，分别禁用开关 0 的两种取值）
function caseNoCombination() {
  return {
    flags, slots: S,
    forbidden: [
      { on: [], off: ['flag_0'] },
      { on: ['flag_0'], off: [] },
    ],
    varyings: [{ name: 'x', width: 1, interpolation: 'smooth', on: [], off: [] }],
  };
}

function casePinOutOfRange() {
  return {
    flags, slots: S,
    forbidden: [],
    varyings: [
      { name: 'ok', width: 1, interpolation: 'smooth', on: [], off: [], pin: 0 },
      { name: 'bad_global', width: 1, interpolation: 'smooth', on: [], off: [], pin: 4 * S },
      { name: 'bad_cross', width: 4, interpolation: 'smooth', on: [], off: [], pin: 1 },
    ],
  };
}

// 随机硬实例：混合条件、混合插值、约 1/3 带 pin
function caseHardRandom(rng) {
  const varyings = [];
  for (let i = 0; i < V; i++) {
    const v = {
      name: 'h_' + String(i).padStart(2, '0'),
      width: 1 + Math.floor(rng() * 4),
      interpolation: interps[Math.floor(rng() * interps.length)],
      on: [], off: [],
    };
    // 每个开关至多进入 on 或 off 之一，避免永假条件
    for (let f = 0; f < F; f++) {
      const r = rng();
      if (r < 0.16) v.on.push(flags[f]);
      else if (r < 0.32) v.off.push(flags[f]);
    }
    if (rng() < 0.33) {
      const candidates = [];
      for (let p = 0; p < 4 * S; p++) if ((p & 3) + v.width <= 4) candidates.push(p);
      v.pin = candidates[Math.floor(rng() * candidates.length)];
    }
    varyings.push(v);
  }
  // 少量 forbidden，保留大部分组合合法；on/off 取不相交开关集
  const forbidden = [];
  for (let k = 0; k < 3; k++) {
    const on = [], off = [];
    for (let f = 0; f < F; f++) {
      const r = rng();
      if (r < 0.15) on.push(flags[f]);
      else if (r < 0.3) off.push(flags[f]);
    }
    forbidden.push({ on, off });
  }
  return { flags, slots: S, forbidden, varyings };
}

const cases = [];
for (let k = 0; k < 4; k++) cases.push(['A 满额互斥可解#' + k, caseMutex(mulberry32(100 + k)), 'ok']);
for (let k = 0; k < 4; k++) cases.push(['B 满额共现可解#' + k, caseDense(mulberry32(200 + k)), 'ok']);
cases.push(['C1 容量超限无解', caseCapacityImpossible(), 'unsolvable']);
cases.push(['C2 插值碎片无解', caseInterpImpossible(), 'unsolvable']);
cases.push(['D 无合法组合', caseNoCombination(), 'no-combination']);
cases.push(['E pin 越界', casePinOutOfRange(), 'pin-out-of-range']);
for (let k = 0; k < 8; k++) cases.push(['F 随机硬实例#' + k, caseHardRandom(mulberry32(3000 + k * 101)), null]);

const BUDGET = 12000;
let worst = 0, allPass = true;
for (const [label, proj, expectStatus] of cases) {
  const t0 = Date.now();
  const r = MVSolver.analyze(proj);
  const ms = Date.now() - t0;
  worst = Math.max(worst, ms);
  const inBudget = ms <= BUDGET;
  const actualStatus = r.status === 'ok' ? 'ok' : r.errorCode;
  const expectOk = expectStatus === null || actualStatus === expectStatus;
  if (!inBudget || !expectOk) allPass = false;
  const detail = r.status === 'ok'
    ? `ok slots=${r.slotsUsed}/${proj.slots} legal=${r.limits.legalComboCount} nodes=${r.stats.nodes} solves=${r.stats.feasibilitySolves}`
    : `${r.status}/${r.errorCode} nodes=${r.stats ? r.stats.nodes : '-'}`;
  const mark = inBudget && expectOk ? '✔' : '✘';
  const expectNote = expectStatus ? ` 期望=${expectStatus} 实际=${actualStatus}` : '';
  console.log(`${mark} [${String(ms).padStart(5)}ms] ${label.padEnd(22)} ${detail}${expectOk ? '' : expectNote}`);
}
console.log(`\n最差耗时 ${worst}ms，预算 ${BUDGET}ms：${allPass && worst <= BUDGET ? '全部达标 ✔' : '存在失败 ✘'}`);
process.exit(allPass && worst <= BUDGET ? 0 : 1);
