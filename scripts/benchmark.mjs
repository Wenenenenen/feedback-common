// 满额场景性能基准：烘焙耗时 + 渲染数据准备耗时，多轮取中位数与最差值。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseScene, bakeScene } from '../src/engine/bake.js';

const here = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(readFileSync(join(here, '..', 'samples', 'walkmesh-full-256.json'), 'utf8'));

const ROUNDS = 7;
const bakeTimes = [];
let last;
for (let i = 0; i < ROUNDS; i++) {
  // 每轮重新 parse，避免上游缓存掩盖成本
  const scene = parseScene(JSON.parse(JSON.stringify(raw)));
  const t0 = performance.now();
  last = bakeScene(scene);
  bakeTimes.push(performance.now() - t0);
}

// 模拟 Canvas 渲染所需的数据准备：为每个格生成显示颜色与图层标记
const tRender0 = performance.now();
const { width, height, stands, standCount, rectId } = last;
const cellColor = new Uint32Array(width * height);
let painted = 0;
for (let s = 0; s < standCount; s++) {
  const o = s * 4;
  const status = stands[o + 3];
  if (status === 0) {
    const cell = stands[o];
    cellColor[cell] = stands[o + 1]; // 用地面高度做色键
    painted++;
  }
}
// 矩形描边数据准备
let boundaryCells = 0;
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const cell = y * width + x;
    const id = rectId[cell];
    if (id < 0) continue;
    if (x === 0 || rectId[cell - 1] !== id) boundaryCells++;
    else if (x === width - 1 || rectId[cell + 1] !== id) boundaryCells++;
  }
}
const renderPrepMs = performance.now() - tRender0;

const sorted = [...bakeTimes].sort((a, b) => a - b);
const summary = {
  rounds: ROUNDS,
  bakeMs: {
    min: +sorted[0].toFixed(2),
    median: +sorted[(ROUNDS / 2) | 0].toFixed(2),
    max: +sorted[ROUNDS - 1].toFixed(2),
  },
  renderPrepMs: +renderPrepMs.toFixed(2),
  totalMedianMs: +(sorted[(ROUNDS / 2) | 0] + renderPrepMs).toFixed(2),
  within4s: sorted[ROUNDS - 1] + renderPrepMs < 4000,
  stats: last.stats,
  paintedAliveCells: painted,
  boundaryCells,
  rectCount: last.rects.length,
  crossingCount: last.crossing.length,
  memoryMB: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
};
console.log(JSON.stringify(summary, null, 2));
