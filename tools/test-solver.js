/*
 * tools/test-solver.js — 求解器正确性对拍
 * 用法：node tools/test-solver.js
 * 小网格(可填格 ≤ 18)用子集枚举暴力求全局最优（含字典序平局），与 DP 对拍。
 */
const path = require('path');
const S = require(path.join(__dirname, '..', 'solver.js'));

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; }
  else { fail++; console.error('  ✗ ' + msg); }
}

// ---- 暴力：枚举可填格子集，检查所有纸块（含离框岛）是否与外框连通 ----
function bruteForce(model, disabled = new Set()) {
  const { H, W, cellType, fillCost } = model;
  const fills = model.fills.filter((f) => !disabled.has(f.r * W + f.c));
  const F = fills.length;
  let best = null; // {cost, bitmapString}
  const occ = new Uint8Array(H * W);
  for (let mask = 0; mask < (1 << F); mask++) {
    let cost = 0;
    for (let i = 0; i < F; i++) if (mask & (1 << i)) {
      const f = fills[i];
      occ[f.r * W + f.c] = 1;
      cost += fillCost[f.r * W + f.c];
    }
    if (best && cost > best.cost) { clear(); continue; }
    // BFS：从所有边框上的纸/填格出发
    const seen = new Uint8Array(H * W);
    const q = [];
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      if (r !== 0 && c !== 0 && r !== H - 1 && c !== W - 1) continue;
      const i = r * W + c;
      if (solid(i) && !seen[i]) { seen[i] = 1; q.push(i); }
    }
    while (q.length) {
      const x = q.pop(), r = (x / W) | 0, c = x % W;
      const nbrs = [r > 0 ? x - W : -1, r < H - 1 ? x + W : -1, c > 0 ? x - 1 : -1, c < W - 1 ? x + 1 : -1];
      for (const y of nbrs) if (y >= 0 && !seen[y] && solid(y)) { seen[y] = 1; q.push(y); }
    }
    let allConnected = true;
    for (let i = 0; i < H * W; i++) if (solid(i) && !seen[i]) { allConnected = false; break; }
    if (allConnected) {
      // 行序位图（仅可填格）
      const allFills = model.fills;
      const chosen = new Set();
      for (let i = 0; i < F; i++) if (mask & (1 << i)) chosen.add(fills[i].r * W + fills[i].c);
      const bmp = allFills.map((f) => (chosen.has(f.r * W + f.c) ? '1' : '0')).join('');
      if (!best || cost < best.cost || (cost === best.cost && bmp < best.bmp)) {
        best = { cost, bmp, chosen };
      }
    }
    clear();
    function solid(i) {
      // 枚举中：保留纸或被选中的可填格（occ 只可能标记可填格）
      return cellType[i] === S.PAPER || occ[i] === 1;
    }
    function clear() { for (const f of fills) occ[f.r * W + f.c] = 0; }
  }
  return best;
}

function dpResult(model, opts) {
  const res = S.solve(model, opts);
  const bmp = model.fills.map((f) =>
    res.addedCells.includes(f.r * model.W + f.c) ? '1' : '0').join('');
  return { cost: res.totalCost, bmp, res };
}

// ---- 随机网格生成（保证边框为纸，内部随机） ----
function genGrid(H, W, rnd) {
  const rows = [];
  for (let r = 0; r < H; r++) {
    let line = '';
    for (let c = 0; c < W; c++) {
      if (r === 0 || c === 0 || r === H - 1 || c === W - 1) { line += '#'; continue; }
      const z = rnd();
      if (z < 0.30) line += '#';
      else if (z < 0.62) line += '.';
      else line += String(1 + ((rnd() * 9) | 0));
    }
    rows.push(line);
  }
  return { rows };
}

function runFuzz(trials, maxH, maxW, label) {
  let rndState = 0x12345678;
  const rnd = () => {
    rndState = (rndState * 1664525 + 1013904223) >>> 0;
    return rndState / 4294967296;
  };
  for (let t = 0; t < trials; t++) {
    const H = 5 + ((rnd() * (maxH - 4)) | 0);
    const W = 5 + ((rnd() * (maxW - 4)) | 0);
    const data = genGrid(H, W, rnd);
    let model;
    try { model = S.parseInput(data); } catch (e) { continue; }
    if (model.fills.length === 0 || model.fills.length > 18) continue;
    const bf = bruteForce(model);
    const dp = dpResult(model);
    if (!bf) {
      assert(!dp.res.solvable && dp.res.impossibleIslands.length > 0,
        `${label}#${t}: 暴力无解但 DP 报有解`);
    } else {
      assert(dp.res.solvable, `${label}#${t}: 暴力有解但 DP 报无解`);
      assert(dp.cost === bf.cost,
        `${label}#${t} ${H}x${W}: 代价 ${dp.cost} ≠ 暴力 ${bf.cost}\n${data.rows.join('\n')}`);
      assert(dp.bmp === bf.bmp,
        `${label}#${t} ${H}x${W}: 位图 ${dp.bmp} ≠ 暴力 ${bf.bmp}\n${data.rows.join('\n')}`);
    }
  }
}

// 1) 样例文件
{
  const fs = require('fs');
  const model = S.parseInput(fs.readFileSync(path.join(__dirname, '..', 'samples', 'stencil-bridges.json'), 'utf8'));
  const res = S.solve(model);
  const bf = bruteForce(model);
  assert(res.solvable, '样例应可解');
  assert(res.totalCost === bf.cost, `样例代价 ${res.totalCost} ≠ 暴力 ${bf.cost}`);
  const bmp = model.fills.map((f) => res.addedCells.includes(f.r * model.W + f.c) ? '1' : '0').join('');
  assert(bmp === bf.bmp, `样例位图 ${bmp} ≠ 暴力 ${bf.bmp}`);
  console.log(`样例: 代价=${res.totalCost} 增补格=${res.addedCells.length} 岛数=${model.fills.length ? res.islandPaths.length : 0}`);
}

// 2) 手工构造：共享桥（一个格同时救两岛，应优于两条独立桥）
{
  // 水平可填走廊 (4,1..4)，两岛分别在 (3,4)/(5,4) 夹住共享格 (4,4)；
  // 填 (4,1) 接框 + (4,4) 共享，2 格即可让两岛全部接框
  // 列: 012345678；岛 (2,4)/(6,4)，可填走廊 (4,0..4) 接左框，(3,4)(5,4) 夹住共享格
  const rows = [
    '#########',
    '#.......#',
    '#...#...#',
    '#...1...#',
    '11111...#',
    '#...1...#',
    '#...#...#',
    '#.......#',
    '#########',
  ];
  const model = S.parseInput({ rows });
  const res = S.solve(model);
  const bf = bruteForce(model);
  assert(res.totalCost === bf.cost, `共享桥代价 ${res.totalCost} ≠ ${bf.cost}`);
  // 走廊无其他接框路径，整条都必须填；共享格 (4,4) 同时接入两岛
  const sharedCell = 4 * 9 + 4;
  assert(res.addedCells.includes(sharedCell), '共享桥格 (4,4) 必须入选');
  assert(res.addedCells.length === 7, `应填 7 格，得到 ${res.addedCells.length}`);
  console.log(`共享桥: 代价=${res.totalCost} 格=${JSON.stringify(res.added.map(a => [a.r, a.c]))}`);
}

// 3) 无解：岛被禁填孔完全包围
{
  const rows = [
    '#######',
    '#.....#',
    '#..#..#',
    '#..#..#',
    '#.....#',
    '#######',
  ];
  const model = S.parseInput({ rows });
  const res = S.solve(model);
  assert(!res.solvable, '被禁填孔包围的岛应无解');
  assert(res.impossibleIslands.length === 1, `应标出 1 个不可达岛，得到 ${res.impossibleIslands.length}`);
  console.log(`无解判定: 不可达岛=${res.impossibleIslands.map(x => x.island).join(',')}`);
}

// 4) 平局字典序：两条等代价路径，选行序位图 0 优先者
{
  // 中央岛 (4,4)；上桥 (1,4)(2,4)(3,4) 与下桥 (5,4)(6,4)(7,4) 均三格等代价，二选一
  const rows = [
    '#########',
    '#...1...#',
    '#...1...#',
    '#...1...#',
    '#...#...#',
    '#...1...#',
    '#...1...#',
    '#...1...#',
    '#########',
  ];
  const model = S.parseInput({ rows });
  const res = S.solve(model);
  const bf = bruteForce(model);
  assert(res.totalCost === bf.cost, '字典序用例代价不符');
  const bmp = model.fills.map((f) => res.addedCells.includes(f.r * model.W + f.c) ? '1' : '0').join('');
  assert(bmp === bf.bmp, `字典序位图 ${bmp} ≠ 暴力 ${bf.bmp}`);
  // fills 行序 (1,4)(2,4)(3,4)(5,4)(6,4)(7,4)；0 优先 -> 早行格尽量留 0 -> 选下桥 '000111'
  assert(bmp === '000111', `应选下方桥（早行格留 0），位图=${bmp}`);
  console.log(`字典序平局: 位图=${bmp}`);
}

// 5) 改价记录
{
  const rows = ['#####', '#1#1#', '#...#', '#####'];
  const model = S.parseInput({
    rows,
    改价: [[1, 1, 9]],
  });
  assert(model.fillCost[1 * 5 + 1] === 9, '改价应生效');
  const res = S.solve(model);
  const bf = bruteForce(model);
  assert(res.totalCost === bf.cost, `改价后代价 ${res.totalCost} ≈ ${bf.cost}`);
  console.log(`改价: (1,1)->9, 最优代价=${res.totalCost}`);
}

// 6) 禁用可填格后最优解变化；禁用唯一桥 -> 无解
{
  const rows = [
    '#########',
    '#...1...#',
    '#...1...#',
    '#...1...#',
    '#...#...#',
    '#...1...#',
    '#...1...#',
    '#...1...#',
    '#########',
  ];
  const model = S.parseInput({ rows });
  const disabled = new Set([1 * 9 + 4, 2 * 9 + 4, 3 * 9 + 4]); // 禁用整条上桥
  const res = S.solve(model, { disabled });
  assert(res.solvable, '禁用上桥后下桥应仍可解');
  const bf = bruteForce(model, disabled);
  assert(res.totalCost === bf.cost, `禁用后代价 ${res.totalCost} ≠ ${bf.cost}`);
  const disabled2 = new Set([
    1 * 9 + 4, 2 * 9 + 4, 3 * 9 + 4,
    5 * 9 + 4, 6 * 9 + 4, 7 * 9 + 4,
  ]);
  const res2 = S.solve(model, { disabled: disabled2 });
  assert(!res2.solvable && res2.impossibleIslands.length === 1, '禁用全部桥应无解');
  console.log('禁用格: 单桥禁用重求解 ✓, 全禁无解 ✓');
}

// 7) 随机对拍（普通块大小）
runFuzz(300, 9, 9, 'fuzz');

// 8) 随机对拍（强制小分块，覆盖多轮冻结路径）
{
  let rndState = 0x9e3779b9;
  const rnd = () => {
    rndState = (rndState * 1664525 + 1013904223) >>> 0;
    return rndState / 4294967296;
  };
  let n = 0;
  for (let t = 0; t < 400 && n < 120; t++) {
    const H = 6 + ((rnd() * 4) | 0), W = 6 + ((rnd() * 4) | 0);
    const model = S.parseInput(genGrid(H, W, rnd));
    if (model.fills.length < 6 || model.fills.length > 16) continue;
    n++;
    const bf = bruteForce(model);
    const dp = dpResult(model, { chunkSize: 3 });
    if (bf) {
      assert(dp.cost === bf.cost, `分块#${t}: 代价 ${dp.cost} ≠ ${bf.cost}`);
      assert(dp.bmp === bf.bmp, `分块#${t}: 位图 ${dp.bmp} ≠ ${bf.bmp}`);
    } else {
      assert(!dp.res.solvable, `分块#${t}: 暴力无解但 DP 有解`);
    }
  }
  console.log(`分块字典序对拍: ${n} 例`);
}

// 9) P4 与增补 JSON 往返
{
  // 岛 (1,1) 不接框，可填格 (2,1) 连到下框
  const rows = ['#######', '#.#...#', '#.1...#', '#.....#', '#######'];
  const model = S.parseInput({ rows });
  const res = S.solve(model);
  const p4 = S.encodeP4(model, res.addedCells);
  const text = new TextDecoder().decode(p4);
  const lines = text.split('\n');
  assert(lines[0] === 'P4' && lines[1] === '7 5', 'P4 头格式');
  const headerLen = new TextEncoder().encode(`P4\n7 5\n`).length;
  const bytes = p4.slice(headerLen);
  const aug = S.buildAugmentJson(model, res);
  assert(aug.addedBitmap.length === model.fills.length, '增补位图长度=可填格数');
  assert(aug.totalCost === res.totalCost, 'JSON 代价一致');
  for (const cell of res.addedCells) {
    assert((bytes[cell >> 3] & (1 << (7 - (cell & 7)))) !== 0, `P4 格 ${cell} 应为 1`);
  }
  console.log('P4/JSON 导出: ✓');
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
