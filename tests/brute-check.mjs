/* 暴力枚举对照：枚举所有拆法组合，验证 solver 选出的解与穷举最优一致 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../src/solver.js');

let pass = 0, solvableCount = 0, unsatCount = 0;
function check(name, data, disabled) {
  const sc = S.loadScene(data);
  const n = sc.sprites.length;
  const enabled = sc.sprites.map((s, i) =>
    s.cuts.map((_, k) => k).filter(k => !(disabled && disabled[i] && disabled[i][k])));

  // 笛卡尔积枚举全部组合
  let best = null;
  function enumerate(idx, picks) {
    if (idx === n) {
      const g = S.buildGraph(sc, picks);
      if (S.findCycle(g.adj, g.total) !== null) return;
      const total = picks.reduce((a, k, i) => a + sc.sprites[i].cuts[k].length + 1, 0);
      if (best === null || total < best.total ||
        (total === best.total && JSON.stringify(picks) < JSON.stringify(best.picks))) {
        best = { total, picks: picks.slice() };
      }
      return;
    }
    for (const k of enabled[idx]) { picks.push(k); enumerate(idx + 1, picks); picks.pop(); }
  }
  enumerate(0, []);

  const r = S.solve(sc, disabled);
  if (best === null) {
    unsatCount++;
    if (r.status !== 'unsat') throw new Error(name + ': 暴力枚举无解但 solver 返回 ' + r.status);
    if (!r.cycle) throw new Error(name + ': 无解结果缺少带证据的环');
  } else {
    solvableCount++;
    if (r.status !== 'ok') throw new Error(name + ': 暴力枚举有解但 solver 报 unsat');
    if (r.totalSlices !== best.total)
      throw new Error(name + ': 片数 ' + r.totalSlices + ' ≠ 最优 ' + best.total);
    if (JSON.stringify(r.schemes) !== JSON.stringify(best.picks))
      throw new Error(name + ': 拆法 ' + r.schemes + ' ≠ 字典序最优 ' + best.picks);
    if (!S.validateSolution(sc, r).ok) throw new Error(name + ': 解未通过逐像素校验');
  }
  pass++;
  console.log('  ✓ ' + name + (best ? '（最优 ' + best.total + ' 片 ' + JSON.stringify(best.picks) + '）' : '（均无解）'));
}

// 1. 样例
check('样例', JSON.parse(readFileSync(new URL('../samples/sprite-depths.json', import.meta.url))));

// 2. 随机小场景：3-5 精灵，多拆法，随机深度（含透明、同深度）
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function randomScene(seed, n, w, h) {
  const r = rng(seed);
  const sprites = [];
  const sw = Math.min(8, w - 1), sh = Math.min(4, h - 1);
  for (let i = 0; i < n; i++) {
    const x = Math.floor(r() * (w - sw));
    const y = Math.floor(r() * (h - sh));
    // 每张精灵一个主导深度梯度（沿 x 单调），叠加局部翻转与噪声，
    // 使竖切大概率能分离前后关系 -> 产生足够多可解场景
    const base = 1 + Math.floor(r() * 3);
    const dir = r() < 0.5 ? 1 : -1;
    const depth = [];
    for (let ly = 0; ly < sh; ly++) {
      for (let lx = 0; lx < sw; lx++) {
        if (r() < 0.12) { depth.push(0); continue; } // 透明
        let d = base + dir * lx + Math.floor(r() * 3);
        if (r() < 0.22) d += (r() < 0.5 ? -3 : 3);    // 局部翻转
        depth.push(Math.max(1, d));
      }
    }
    // 切点：随机 1-3 个合法切点，0 号不切
    const cset = new Set();
    while (cset.size < 3) cset.add(1 + Math.floor(r() * (sw - 1)));
    const arr = [...cset].sort((a, b) => a - b);
    const cuts = [[], [arr[0]], [arr[0], arr[1]], [arr[0], arr[1], arr[2]]];
    sprites.push({
      id: i + 1, x, y, width: sw, height: sh,
      color: [Math.floor(r() * 255), Math.floor(r() * 255), Math.floor(r() * 255)],
      depth, cuts
    });
  }
  return { width: w, height: h, sprites };
}

for (let seed = 1; seed <= 60; seed++) {
  const n = 2 + (seed % 3); // 2..4 张，小画布上重叠与可解比例均衡
  check('随机场景 #' + seed + ' (' + n + '精灵)', randomScene(seed, n, 20, 10));
}

// 3. 带禁用拆法的随机场
for (let seed = 100; seed < 120; seed++) {
  const data = randomScene(seed, 3, 18, 9);
  const disabled = data.sprites.map(() => ({}));
  const r = rng(seed * 7);
  data.sprites.forEach((s, i) => {
    s.cuts.forEach((_, k) => { if (k > 0 && r() < 0.4) disabled[i][k] = true; });
  });
  check('禁用拆法随机 #' + seed, data, disabled);
}

console.log('\n' + pass + ' 个暴力对照全部一致（可解 ' + solvableCount + ' / 无解 ' + unsatCount + '）');
if (solvableCount < 10) throw new Error('可解场景覆盖不足: ' + solvableCount);
