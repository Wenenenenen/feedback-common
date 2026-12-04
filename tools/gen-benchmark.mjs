/**
 * 生成满额基准网格：100x100 格子 -> 10201 顶点 / 20000 三角面。
 * 带轻微高度起伏以产生真实二面角；输出到参数指定路径（默认 /tmp/hatch-full.json）。
 *
 * 用法：node tools/gen-benchmark.mjs [输出路径]
 */
import { writeFileSync } from 'node:fs';

const outPath = process.argv[2] || '/tmp/hatch-full.json';
const N = 100; // 每边格子数 -> 2*N*N = 20000 面
const STEP = 1;

const vertices = [];
const zAt = (x, y) => 0.35 * Math.sin(x * 0.22) * Math.cos(y * 0.19) + 0.12 * Math.sin((x + y) * 0.11);
for (let y = 0; y <= N; y++) {
  for (let x = 0; x <= N; x++) {
    vertices.push([x * STEP, y * STEP, zAt(x, y)]);
  }
}
const id = (x, y) => y * (N + 1) + x;
const faces = [];
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    // 交替对角线，避免全部同向
    if ((x + y) % 2 === 0) {
      faces.push([id(x, y), id(x + 1, y), id(x + 1, y + 1)]);
      faces.push([id(x, y), id(x + 1, y + 1), id(x, y + 1)]);
    } else {
      faces.push([id(x, y), id(x + 1, y), id(x, y + 1)]);
      faces.push([id(x + 1, y), id(x + 1, y + 1), id(x, y + 1)]);
    }
  }
}

// 起始面取中心附近一个三角形；方向取一个不与网格轴对齐的重心参考点
const cx = Math.floor(N / 2);
const cy = Math.floor(N / 2);
const startFace = (cy * N + cx) * 2; // 该 cell 的第一个面
const doc = {
  format: 'benchmark-grid-20k',
  note: '100x100 起伏网格，20000 面，用于规模与性能验证',
  vertices,
  faces,
  blocked: [[id(cx + 2, cy + 1), id(cx + 2, cy + 2)]],
  trace: {
    face: startFace,
    at: ['1/3', '1/3', '1/3'],
    toward: [0.18, 0.52, 0.3],
    length: 80,
  },
};

writeFileSync(outPath, JSON.stringify(doc));
console.log(`written ${outPath}: ${vertices.length} vertices, ${faces.length} faces, trace.face=${startFace}`);
