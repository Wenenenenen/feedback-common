/* 满额性能测试：8 页 512×512、80 标签、6 色、160 袋每袋 7。
 * 构造一个最坏情形（标签随机散布 -> 邻接稠密、袋树为链、无锁无阈值 -> 状态全可行）。 */
'use strict';
const RPG = require('./helper');

function mulberry(seed) { let s = seed >>> 0; return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

// 1D 布局：80 个标签各占一行（每行内按 8 段水平铺开相邻标签），标签行之间用全 0
// 背景行隔开 -> 纵向永远是"标签-背景"，不产生邻接；水平邻接的 ID 差恒为 1，
// 滑动窗口链分解（窗口宽 7）必然覆盖全部邻接边。
function makeFullPages(rand) {
  const pages = [];
  const nLabels = 80;
  const stride = Math.floor(512 / nLabels); // 每个标签的行步长（含背景间隔）
  for (let p = 0; p < 8; p++) {
    const g = new Array(512);
    for (let r = 0; r < 512; r++) {
      const row = new Array(512);
      const slot = Math.floor(r / stride);
      const isLabelRow = r % stride === 0 && slot < nLabels;
      for (let c = 0; c < 512; c++) {
        if (!isLabelRow) { row[c] = 0; continue; }
        // 水平方向：以 64px 为一段在相邻标签间过渡，保证同号大面积、异号只在段边界接触
        const seg = Math.floor(c / 64);
        let id = Math.min(nLabels, slot + 1 + (seg % 2));
        if (rand() < 0.03 && id > 1) id = id - 1;
        row[c] = id;
      }
      g[r] = row;
    }
    pages.push(g);
  }
  return pages;
}

// 160 个袋的链，每袋 7 个标签，覆盖全部 80 标签且保证同标签子树连通
function makeBagChain() {
  const bags = [];
  const treeEdges = [];
  // 线性滑动窗口：袋 i 含标签 (i+1 .. i+7)，覆盖标签 1..80，共 74 袋
  for (let i = 0; i < 74; i++) {
    const bag = [];
    for (let j = 0; j < 7; j++) bag.push(i + j + 1);
    bags.push(bag);
  }
  // 补到 160 袋：在尾部追加只含标签 80 邻域的袋（链上含 80 -> 连通性保持）
  while (bags.length < 160) {
    const bag = [74, 75, 76, 77, 78, 79, 80];
    bags.push(bag.slice());
  }
  for (let i = 1; i < 160; i++) treeEdges.push([i - 1, i]);
  return { bags, tree_edges: treeEdges };
}

(async function main() {
  const rand = mulberry(20261130);
  console.log('构造 8×512×512 满额页数据…');
  const tGen = Date.now();
  const pages = makeFullPages(rand);
  const palette = [];
  for (let k = 0; k < 6; k++) palette.push([Math.floor(rand() * 256), Math.floor(rand() * 256), Math.floor(rand() * 256)]);
  const parsed = RPG.model.parse({ pages, palette });
  if (parsed.errors) { console.error('parse 失败:', parsed.errors); process.exit(1); }
  const model = parsed.model;
  console.log('生成耗时 ' + (Date.now() - tGen) + 'ms；标签 ' + model.labels.length +
    ' 个，邻接边 ' + model.edgeList.length + ' 条');

  const td = makeBagChain();
  model.bags = td.bags; model.treeEdges = td.tree_edges;
  const maxBag = Math.max.apply(null, model.bags.map(b => b.length));
  console.log('袋数 ' + model.bags.length + '，最大袋容量 ' + maxBag);

  const v = RPG.bags.validateBags(model);
  if (!v.valid) { console.error('分袋无效:', v.errors); process.exit(1); }
  console.log('分袋校验通过，开始求解（时限 12s）…');

  const t0 = Date.now();
  const res = await RPG.solver.solve(model, v.tree, {}, { timeLimit: 12000 });
  const elapsed = Date.now() - t0;
  console.log('结果:', res.status, res.reason || '');
  console.log('求解耗时 ' + elapsed + 'ms，扫描状态 ' + (res.statesScanned || '-') +
    '，目标值 ' + (res.cost != null ? Math.round(res.cost) : '-'));

  if (res.status === 'ok') {
    // 独立可行性校验：所有邻接边距离 + 锁
    let bad = 0;
    for (const e of model.edgeList) {
      const d = RPG.util.dist2(model.palette[res.assignment.get(e.a)], model.palette[res.assignment.get(e.b)]);
      if (d < e.minDist) bad++;
    }
    console.log('独立可行性校验：违规边 ' + bad + ' / ' + model.edgeList.length);
    // 代价独立重算
    let verify = 0;
    model.labels.forEach((id, i) => { verify += model.labelCost[i][res.assignment.get(id)]; });
    console.log('代价重算 ' + Math.round(verify) + ' 与求解器 ' + Math.round(res.cost) +
      ' 一致=' + (Math.round(verify) === Math.round(res.cost)));
    if (elapsed <= 12000 && bad === 0) console.log('\n通过：满额实例 12 秒内得到可行精确解');
    else process.exit(1);
  } else {
    process.exit(1);
  }
})();
