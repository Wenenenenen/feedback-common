/*
 * tools/perf.js — 性能与规模基准
 * 用法：node tools/perf.js
 * 重点：8 岛 + ~1024 可填格（题面硬性指标，15 秒内精确解），
 *       以及 9 岛 / 3072 可填格的上限压力测试。
 */
const path = require('path');
const S = require(path.join(__dirname, '..', 'solver.js'));

// 生成 H×W 网格：边框纸；每个岛都保证一条可填走廊接框；其余随机为可填/禁填。
function gen(H, W, islandCount, fillTarget, rnd) {
  const grid = Array.from({ length: H }, () => Array(W).fill('.'));
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    if (r === 0 || c === 0 || r === H - 1 || c === W - 1) grid[r][c] = '#';
  }
  const reserved = new Set(); // 走廊格，不可转禁填
  // 沿不同行放岛，每个岛向左开一条可填走廊到左框
  const rowsUsed = [];
  for (let k = 0; k < islandCount; k++) {
    const ir = 2 + Math.floor((k + 0.5) * (H - 4) / islandCount);
    const ic = 4 + ((rnd() * (W - 10)) | 0);
    rowsUsed.push(ir);
    grid[ir][ic] = '#';
    if (grid[ir][ic + 1] !== '#') grid[ir][ic + 1] = '#'; // 2 格宽小岛
    for (let c = 1; c <= ic; c++) {
      if (grid[ir][c] === '.') grid[ir][c] = '1';
      reserved.add(ir * W + c);
    }
  }
  // 随机填充其余内部格，再用禁填孔压到 fillTarget
  for (let r = 1; r < H - 1; r++) for (let c = 1; c < W - 1; c++) {
    if (grid[r][c] === '.') grid[r][c] = rnd() < 0.85 ? '1' : '.';
  }
  let fills = countFills();
  let guard = 0;
  const cells = [];
  for (let r = 1; r < H - 1; r++) for (let c = 1; c < W - 1; c++) {
    const i = r * W + c;
    if (grid[r][c] === '1' && !reserved.has(i)) cells.push(i);
  }
  // 打乱后逐个转禁填
  for (let i = cells.length - 1; i > 0 && fills > fillTarget; i--) {
    const j = (rnd() * (i + 1)) | 0;
    [cells[i], cells[j]] = [cells[j], cells[i]];
    const idx = cells[i];
    grid[(idx / W) | 0][idx % W] = '.';
    fills--;
  }
  return { rows: grid.map((row) => row.join('')) };
  function countFills() {
    let n = 0;
    for (let r = 1; r < H - 1; r++) for (let c = 1; c < W - 1; c++) if (grid[r][c] === '1') n++;
    return n;
  }
}

function bench(label, H, W, islands, fills) {
  let st = (label.length * 2654435761 + islands * 97 + fills) >>> 0;
  const rnd = () => { st = (st * 1664525 + 1013904223) >>> 0; return st / 4294967296; };
  const data = gen(H, W, islands, fills, rnd);
  const model = S.parseInput(data);
  const g0 = S.buildGraph(model, new Set());
  const t0 = Date.now();
  const res = S.solve(model, {
    onProgress: (p) => { if (p.mask === (p.masks - 1)) process.stderr.write(`\r  ${label} pass ${p.pass} mask ${p.mask}/${p.masks}   `); },
  });
  const ms = Date.now() - t0;
  process.stderr.write('\r');
  console.log(`${label}: ${H}×${W} 岛=${g0.islandCompIds.length} 可填=${model.fills.length} 节点=${g0.N}`);
  console.log(`  可解=${res.solvable} 代价=${res.totalCost} 增补=${res.addedCells.length} 用时=${ms}ms ${ms <= 15000 ? '✓' : '✗ >15s'}`);
  const addedSet = new Set(res.addedCells);
  return { ms, res, model, addedSet };
}

const main = bench('硬性指标', 128, 128, 8, 1024);
const max1 = bench('上限-9岛', 128, 128, 9, 3072);
const max2 = bench('上限-8岛密填', 128, 128, 8, 3000);

function verifyConnected(model, addedSet) {
  const { H, W, cellType } = model;
  const seen = new Uint8Array(H * W);
  const q = [];
  const solid = (i) => cellType[i] === S.PAPER || (cellType[i] === S.FILL && addedSet.has(i));
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    if (r !== 0 && c !== 0 && r !== H - 1 && c !== W - 1) continue;
    const i = r * W + c;
    if (solid(i) && !seen[i]) { seen[i] = 1; q.push(i); }
  }
  while (q.length) {
    const x = q.pop(), r = (x / W) | 0, c = x % W;
    const nb = [r > 0 ? x - W : -1, r < H - 1 ? x + W : -1, c > 0 ? x - 1 : -1, c < W - 1 ? x + 1 : -1];
    for (const y of nb) if (y >= 0 && !seen[y] && solid(y)) { seen[y] = 1; q.push(y); }
  }
  for (let i = 0; i < H * W; i++) if (solid(i) && !seen[i]) return false;
  return true;
}
for (const [name, b] of [['硬性', main], ['上限9', max1], ['上限8', max2]]) {
  console.log(`${name} 连通性独立校验: ${verifyConnected(b.model, b.addedSet) ? '✓' : '✗'}`);
}
