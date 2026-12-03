/* 性能压测：最坏允许集（每帧 power=20、无锁，1296 状态全可选）× 900 帧，
 * 以及 180 万像素帧的数据聚合路径。用于核对“2 核 CPU 满额 ≤12s”。
 * 建议单核绑定测量: taskset -c 0 node test/stress.js
 */
'use strict';
const BS = require('../js/solver.js');

function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

async function main() {
  const F = 900, G = 8;
  const profiles = [
    [16, 0, 0, 0], [8, 8, 0, 0], [0, 16, 0, 0], [0, 0, 8, 8],
    [4, 4, 4, 4], [2, 6, 4, 4], [0, 0, 16, 0], [1, 2, 5, 8],
  ];

  // 案例 A：DP 边数最坏（全部状态允许），像素仅 6 个
  {
    const rnd = seeded(7);
    const n = 6;
    const raw = {
      width: 3, height: 2, profiles,
      profile_map: [0, 1, 2, 1, 2, 3],
      weights: [1, 2, 1, 1, 1, 1],
      frames: Array.from({ length: F }, () => ({
        y: Array.from({ length: n }, () => Math.floor(rnd() * 81)),
        power: 20, locks: {}, // 所有档位向量都满足限额
      })),
    };
    const model = BS.normalizeRaw(raw).model;
    const t0 = process.hrtime.bigint();
    const res = await BS.solve(model, { yieldEvery: 100000 });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    console.log(`A 最坏DP 900帧 全状态允许: ${ms.toFixed(1)} ms (solver ${res.solveMs.toFixed(1)} ms), ok=${res.ok}, C=${res.totalWeightedError}`);
    if (!res.ok || ms > 12000) process.exit(1);
  }

  // 案例 B：数据聚合 + 渲染量上限附近 80×25=2000 像素 × 900 帧 = 1.8M 像素帧
  {
    const rnd = seeded(99);
    const W = 80, H = 25, n = W * H;
    const pmap = Array.from({ length: n }, () => Math.floor(rnd() * G));
    const w = Array.from({ length: n }, () => 1 + Math.floor(rnd() * 255));
    const frames = [];
    for (let f = 0; f < F; f++) {
      const y = new Array(n);
      for (let p = 0; p < n; p++) y[p] = Math.floor(rnd() * 81);
      frames.push({ y, power: 20, locks: {} });
    }
    const raw = { width: W, height: H, profiles, profile_map: pmap, weights: w, frames };
    const model = BS.normalizeRaw(raw).model;
    const t0 = process.hrtime.bigint();
    const res = await BS.solve(model, { yieldEvery: 16 });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const sim = BS.simulate(model, res.levels);
    console.log(`B 180万像素帧: ${ms.toFixed(1)} ms (solver ${res.solveMs.toFixed(1)} ms), simulate 帧误差和=${sim.frameWeighted.reduce((a, b) => a + b, 0).toFixed(0)}`);
    if (!res.ok || ms > 12000) process.exit(1);
  }

  // 案例 C：900 帧中后段加入不可达锁，验证提前终止路径也很快
  {
    const rnd = seeded(5);
    const n = 6;
    const frames = Array.from({ length: F }, (_, f) => ({
      y: Array.from({ length: n }, () => Math.floor(rnd() * 81)),
      power: 20,
      // f499 锁 z0=0，f500 锁 z0=2：相邻跳 2 档 -> 首个不可达帧=500
      locks: f === 499 ? { 0: 0 } : f === 500 ? { 0: 2 } : {},
    }));
    const raw = {
      width: 3, height: 2, profiles: profiles.slice(0, 4),
      profile_map: [0, 1, 2, 1, 2, 3], weights: [1, 2, 1, 1, 1, 1], frames,
    };
    const model = BS.normalizeRaw(raw).model;
    const t0 = process.hrtime.bigint();
    const res = await BS.solve(model, { yieldEvery: 100000 });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    console.log(`C 第500帧冲突提前终止: ${ms.toFixed(1)} ms, ok=${res.ok}, firstFrame=${res.firstFrame}（期望 500）`);
    if (res.ok || res.firstFrame !== 500 || ms > 12000) process.exit(1);
  }
  console.log('stress OK');
}
main().catch((e) => { console.error(e); process.exit(2); });
