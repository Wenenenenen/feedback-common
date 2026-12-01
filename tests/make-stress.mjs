/* 压测场景生成器：node tests/make-stress.mjs <输出目录>
 * 生成 4 个场景：
 *   stress-solvable.json  14 精灵、每张 4 拆法、成组交叉（组内/跨组循环互锁），可解
 *   stress-hard.json      同上但需要更多精灵切多刀才能解开
 *   stress-unsat.json     所有竖切都解不开的环（同一局部列上前后反转）
 *   stress-budget.json    最小片数解藏在高预算层，验证迭代加深
 */
import { writeFileSync, mkdirSync } from 'node:fs';

const W = 320, H = 240;
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// 生成一张精灵：sw*sh，depth 由若干“前后区域”构成；cuts 给 4 套
function makeSprite(id, x, y, sw, sh, cutPositions, depthFn) {
  const depth = [];
  for (let ly = 0; ly < sh; ly++)
    for (let lx = 0; lx < sw; lx++) depth.push(depthFn(lx, ly));
  const cuts = [[]];
  // 拆法 1..3：取切点前缀的 1/2/3 刀
  for (let k = 1; k <= 3; k++) {
    cuts.push(cutPositions.slice(0, Math.min(k, cutPositions.length)));
  }
  const r = (id * 37) % 200 + 30, g = (id * 71) % 200 + 30, b = (id * 113) % 200 + 30;
  return { id, name: '精灵' + id, x, y, width: sw, height: sh, color: [r, g, b], depth, cuts };
}

/* ---------- 可解压测：14 精灵成组交叉 ----------
 * 两行各 7 张，水平链式重叠（每张与右邻居重叠 18px）。
 * 每个共享重叠段（18 列）内：左 9 列 i 在前、右 9 列 i+1 在前 -> 必须竖切。
 * hard 模式把段内改为逐列交替前后，3 刀也无法完全分离 -> 预期 unsat，
 * 用来验证无解压测路径；solvable 用每段一次翻转，1 刀可解。
 */
function buildSolvable(hard) {
  const n = 14, sw = 44, sh = 28, ov = 18, step = sw - ov; // 相邻精灵恰好重叠 ov 列
  const depth = Array.from({ length: n }, () => new Array(sw * sh).fill(4));
  for (let row = 0; row < 2; row++) {
    for (let i = 0; i < 6; i++) {
      const idx = row * 7 + i, next = idx + 1;
      for (let ly = 0; ly < sh; ly++) {
        for (let t = 0; t < ov; t++) {
          // 对 i：重叠段是自己的右 ov 列；对 i+1：是自己的左 ov 列
          const colI = sw - ov + t, colN = t;
          const iFront = hard ? (t % 2 === 0) : (t < ov / 2);
          depth[idx][ly * sw + colI] = iFront ? 1 : 8;
          depth[next][ly * sw + colN] = iFront ? 8 : 1;
        }
      }
    }
  }
  const sprites = [];
  for (let i = 0; i < n; i++) {
    const row = Math.floor(i / 7), col = i % 7;
    const x = col * step + 6 + row * 12;
    // 行首精灵只有右重叠段（翻转边界在局部 35）；
    // 行尾精灵只有左重叠段（翻转边界在局部 9）；中间精灵两段都有，需两个边界都切
    const isRowStart = col === 0, isRowEnd = col === 6;
    const cutSet = isRowStart ? [12, 24, 35]
      : isRowEnd ? [9, 18, 26]
        : [9, 24, 35];
    sprites.push(makeSprite(i + 1, x, row * 120 + 20,
      sw, sh, cutSet, (lx, ly) => depth[i][ly * sw + lx]));
  }
  return { width: W, height: H, sprites };
}

/* ---------- 无解：同一局部列上前后反转，任何竖切都无法把两像素分开 ---------- */
function buildUnsat() {
  const sprites = [];
  // 7 对精灵（14 张），完全重叠放置；每对在同一局部列的两行上深度反转：
  //   行0：A 在前；行1：B 在前。两个像素局部 x 相同，竖切永远落在同一侧 -> 环不可破
  for (let p = 0; p < 7; p++) {
    const ox = (p % 4) * 76 + 8, oy = Math.floor(p / 4) * 110 + 8;
    const sw = 26, sh = 12;
    const fnA = (lx, ly) => {
      if (ly === 0) return 1;       // A 在前
      if (ly === 1) return 8;       // 同列反转：A 在后
      return 2 + (lx % 3);
    };
    const fnB = (lx, ly) => {
      if (ly === 0) return 8;       // B 在后
      if (ly === 1) return 1;       // B 在前
      return 6 - (lx % 3);
    };
    sprites.push(makeSprite(p * 2 + 1, ox, oy, sw, sh, [8, 16, 22], fnA));
    sprites.push(makeSprite(p * 2 + 2, ox, oy, sw, sh, [8, 16, 22], fnB));
  }
  return { width: W, height: H, sprites };
}

/* ---------- 预算场景：链式重叠，每段一次翻转，最小解必须切开多数精灵 ---------- */
function buildBudget() {
  const n = 14, sw = 30, sh = 20, ov = 8, step = sw - ov; // 恰好重叠 ov 列
  const depth = Array.from({ length: n }, () => new Array(sw * sh).fill(4));
  for (let row = 0; row < 2; row++) {
    for (let i = 0; i < 6; i++) {
      const idx = row * 7 + i, next = idx + 1;
      for (let ly = 0; ly < sh; ly++) {
        for (let t = 0; t < ov; t++) {
          const colI = sw - ov + t, colN = t;
          const iFront = t < ov / 2; // 段内一次翻转
          depth[idx][ly * sw + colI] = iFront ? 1 : 8;
          depth[next][ly * sw + colN] = iFront ? 8 : 1;
        }
      }
    }
  }
  const sprites = [];
  for (let i = 0; i < n; i++) {
    const row = Math.floor(i / 7), col = i % 7;
    sprites.push(makeSprite(i + 1, col * step + 6, row * 110 + 10,
      sw, sh, [4, 12, 22], (lx, ly) => depth[i][ly * sw + lx]));
  }
  return { width: W, height: H, sprites };
}

const outDir = process.argv[2] || 'tests/scenarios';
mkdirSync(outDir, { recursive: true });
const scenes = {
  'stress-solvable.json': buildSolvable(false),
  'stress-hard.json': buildSolvable(true),
  'stress-unsat.json': buildUnsat(),
  'stress-budget.json': buildBudget()
};
for (const [name, data] of Object.entries(scenes)) {
  writeFileSync(outDir + '/' + name, JSON.stringify(data));
  console.log(name, data.sprites.length, 'sprites');
}
