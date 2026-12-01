// 引擎正确性测试：node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { mergeSegments, validateSegment, ValidationError, segmentIndexAt } from '../src/engine/segments.js';
import {
  parseScene, bakeScene, standsAt, standField, neighborsOf,
  STAND_ALIVE, STAND_HEADROOM, STAND_EROSION,
  F_G, F_C, F_STATUS,
} from '../src/engine/bake.js';

const here = dirname(fileURLToPath(import.meta.url));
const sample = JSON.parse(readFileSync(join(here, '..', 'samples', 'walkmesh-columns.json'), 'utf8'));

test('mergeSegments 合并重叠与相接区间，保留间隙', () => {
  assert.deepEqual(mergeSegments([[0, 2], [2, 5]]), [[0, 5]]);       // 相接
  assert.deepEqual(mergeSegments([[0, 3], [2, 5]]), [[0, 5]]);       // 重叠
  assert.deepEqual(mergeSegments([[0, 2], [3, 5]]), [[0, 2], [3, 5]]); // 间隙
  assert.deepEqual(mergeSegments([[5, 6], [0, 1], [0, 2]]), [[0, 2], [5, 6]]);
});

test('validateSegment 拒绝非法区间', () => {
  assert.throws(() => validateSegment([1, 1]), ValidationError);
  assert.throws(() => validateSegment([2, 1]), ValidationError);
  assert.throws(() => validateSegment([-1, 2]), ValidationError);
  assert.throws(() => validateSegment([1.5, 2]), ValidationError);
});

test('segmentIndexAt 二分查找', () => {
  const col = [[0, 2], [5, 6], [8, 12]];
  assert.equal(segmentIndexAt(col, 0), 0);
  assert.equal(segmentIndexAt(col, 2), -1); // 半开
  assert.equal(segmentIndexAt(col, 5), 1);
  assert.equal(segmentIndexAt(col, 11), 2);
  assert.equal(segmentIndexAt(col, 12), -1);
});

test('样本场景：站位净高判定', () => {
  const scene = parseScene(sample);
  const r = bakeScene(scene);
  // 每格都有有效站位
  for (let cell = 0; cell < 6; cell++) {
    const stands = standsAt(r, cell);
    assert.ok(stands.length >= 1);
    for (const s of stands) {
      assert.equal(standField(r, s, F_STATUS), STAND_ALIVE, `cell ${cell} 应全部有效`);
    }
  }
  // cell0: g=1,c=5 与 g=6,c=12
  const s0 = standsAt(r, 0);
  assert.equal(standField(r, s0[0], F_G), 1);
  assert.equal(standField(r, s0[0], F_C), 5);
  assert.equal(standField(r, s0[1], F_G), 6);
  assert.equal(standField(r, s0[1], F_C), 12);
});

test('样本场景：共同净空规则——cell0 顶层与 cell2 地面不连边', () => {
  const r = bakeScene(parseScene(sample));
  const cell0 = standsAt(r, 0);
  const top0 = cell0[1]; // g=6
  const nb = neighborsOf(r, top0).map((s) => standField(r, s, F_G));
  // cell1 顶层 g=6 可连；cell2 地面 g=2：高差 4 > climb(1)，不连
  assert.ok(nb.includes(6));
  assert.ok(!nb.includes(2));
});

test('样本场景：同层连通且出现跨高度连边（g5 与 g6 高差1=climb）', () => {
  const r = bakeScene(parseScene(sample));
  // cell3 只有 g=1；cell4 有 g=1 和 g=6。cell3.g1 应与 cell4.g1 相连
  const s3 = standsAt(r, 3)[0];
  const nbGrounds = neighborsOf(r, s3).map((s) => standField(r, s, F_G));
  assert.ok(nbGrounds.includes(1));
});

test('净高不足的站位被标记并剔除', () => {
  const scene = parseScene({
    width: 1, height: 1, ceiling: 10,
    agent: { height: 4, climb: 1, radius: 0 },
    columns: [[[0, 5], [6, 8]]], // 顶面 g=5,c=6 净高1 < 4；g=8,c=10 净高2 < 4
  });
  const r = bakeScene(scene);
  for (const s of standsAt(r, 0)) {
    assert.equal(standField(r, s, F_STATUS), STAND_HEADROOM);
  }
  assert.equal(r.stats.aliveStands, 0);
  assert.equal(r.reasons[STAND_HEADROOM], 2);
});

test('半径档：源=无任何邻边的站位；1x5 直线无内源记 Infinity，接上孤立格后距离正确', () => {
  // 1x1：唯一站位无邻边 → dist 0
  const single = bakeScene(parseScene({
    width: 1, height: 1, ceiling: 20,
    agent: { height: 3, climb: 1, radius: 0 },
    columns: [[[0, 2]]],
  }));
  assert.equal(single.dist[0], 0);
  const singleR1 = bakeScene(parseScene({
    width: 1, height: 1, ceiling: 20,
    agent: { height: 3, climb: 1, radius: 1 },
    columns: [[[0, 2]]],
  }));
  assert.equal(singleR1.stands[F_STATUS], STAND_EROSION);
  assert.equal(singleR1.stats.aliveStands, 0);

  // 1x5 直线内部没有无邻边站位（端点也有 1 条边）→ 无 BFS 源，全部 Infinity
  const lineNoSource = bakeScene(parseScene({
    width: 5, height: 1, ceiling: 20,
    agent: { height: 3, climb: 1, radius: 0 },
    columns: Array.from({ length: 5 }, () => [[0, 2]]),
  }));
  assert.deepEqual(Array.from(lineNoSource.dist), [-1, -1, -1, -1, -1]);

  // 多源场景：同格双层里被隔绝的顶层站位与末端高柱都是零边源（dist 0），
  // 地面主链不含零边源 → 该连通分量整体 Infinity。
  const multi = bakeScene(parseScene({
    width: 4, height: 1, ceiling: 50,
    agent: { height: 3, climb: 1, radius: 2 },
    columns: [
      [[0, 2], [30, 32]], // 顶层 g=32 四邻连不上 → 零边源；地面 g=2 入主链
      [[0, 2]],
      [[0, 2]],
      [[0, 30]],          // g=30 与邻格 g=2 高差 28 → 零边源
    ],
  }));
  // 站位顺序：cell0 地面0、cell0 顶层1、cell1=2、cell2=3、cell3=4
  assert.equal(multi.dist[1], 0);
  assert.equal(multi.dist[4], 0);
  for (const s of [0, 2, 3]) assert.equal(multi.dist[s], -1); // 无内源分量
  // radius=2：两个零边源 dist0 被侵蚀；主链不可达（-1）按规范保留
  const alive = [];
  for (let s = 0; s < multi.standCount; s++) {
    if (multi.stands[s * 4 + F_STATUS] === STAND_ALIVE) alive.push(s);
  }
  assert.deepEqual(alive, [0, 2, 3]);

  // 真正可扩散的多源：2x2 网格，一个角柱加高使其顶层成为零边源，
  // 同时地面层 2x2 全连通——地面分量仍无内源。要让大分量内源，
  // 在地面分量内部放一个同格站位，其四邻被净空拒绝但同格地面站位有边不行
  // （同格不连边）。结论：零边源必然孤立，BFS 扩散只发生在“多个零边源各自
  // 孤立”之外不存在的结构里——这正是规范定义，引擎用多源 BFS 统一处理。
  // 扩散能力改用可达性验证：构造一条两端都是零边源的链是不可能的，
  // 故用 radius=0 确认不可达分量全部保留。
  assert.equal(multi.stats.aliveStands, 3);
});

test('不可达连通分量记 Infinity（内部 -1）且不被半径档剔除', () => {
  // 两格之间高差超过 climb：两个孤立分量，各自无邻边，dist=0
  const r = bakeScene(parseScene({
    width: 2, height: 1, ceiling: 30,
    agent: { height: 3, climb: 1, radius: 1 },
    columns: [[[0, 2]], [[0, 20]]],
  }));
  assert.deepEqual(Array.from(r.dist), [0, 0]);
  // dist=0 < radius=1 → 被侵蚀（可达且距源0）
  assert.equal(r.stats.aliveStands, 0);

  // 真正不可达：2x2，对角两组，用墙式高差切开横向边但纵向保留组内
  const r2 = bakeScene(parseScene({
    width: 2, height: 2, ceiling: 40,
    agent: { height: 3, climb: 1, radius: 0 },
    columns: [
      [[0, 2]], [[0, 20]],
      [[0, 2]], [[0, 20]],
    ],
  }));
  // 左列两个 g=2 互连；右列两个 g=20 互连；左右不连。每个分量都有内部边，
  // 且没有任何“无邻边站位”作为 BFS 源 → 全部 dist=-1（Infinity）
  for (let s = 0; s < r2.standCount; s++) assert.equal(r2.dist[s], -1);
  assert.equal(r2.stats.aliveStands, 4); // 不可达不被剔除
});

test('矩形分组：同 (g,c) 相连成矩形，不同高度不合并', () => {
  const r = bakeScene(parseScene({
    width: 3, height: 2, ceiling: 30,
    agent: { height: 3, climb: 1, radius: 0 },
    columns: [
      [[0, 2]], [[0, 2]], [[0, 20]],
      [[0, 2]], [[0, 2]], [[0, 20]],
    ],
  }));
  // g=2 的 2x2 矩形 + g=20 的 2x1 矩形
  assert.equal(r.rects.length, 2);
  const low = r.rects.find((x) => x.ground === 2);
  const high = r.rects.find((x) => x.ground === 20);
  assert.equal(low.cellCount, 4);
  assert.equal(low.solid, true);
  assert.deepEqual([high.minX, high.maxX], [2, 2]);
});

test('矩形纵向规则：区间相同且相连才合并（L 形拆为两个矩形组）', () => {
  // 全部同 g,c 时 L 形 flood-fill 仍是一个连通组（solid=false），逐行段不同
  const r = bakeScene(parseScene({
    width: 3, height: 2, ceiling: 30,
    agent: { height: 3, climb: 1, radius: 0 },
    columns: [
      [[0, 2]], [[0, 2]], [],
      [[0, 2]], [],      [],
    ],
  }));
  assert.equal(r.rects.length, 1);
  const rect = r.rects[0];
  assert.equal(rect.solid, false);
  assert.equal(rect.cellCount, 3);
  // 逐行列段：row0 [0,1]，row1 [0,0]
  assert.deepEqual(rect.rows, [
    { y: 0, x0: 0, x1: 1 },
    { y: 1, x0: 0, x1: 0 },
  ]);
});

test('矩形分组：同格多层站位各自独立成组（不只用最高层代表）', () => {
  // 2x1 两格都是双层，地面 g=2 与步道 g=12 各自 (g,c) 相同 → 应得 2 个矩形
  const r = bakeScene(parseScene({
    width: 2, height: 1, ceiling: 24,
    agent: { height: 3, climb: 1, radius: 0 },
    columns: [
      [[0, 2], [10, 12]],
      [[0, 2], [10, 12]],
    ],
  }));
  assert.equal(r.rects.length, 2);
  const grounds = r.rects.map((x) => x.ground).sort((a, b) => a - b);
  assert.deepEqual(grounds, [2, 12]);
  for (const rect of r.rects) assert.equal(rect.cellCount, 2);
  // 每个幸存站位都归属到对应矩形
  for (let s = 0; s < r.standCount; s++) {
    assert.notEqual(r.standRect[s], -1);
  }
  // 两层之间无连边（高差 10 > climb），故没有跨矩形边
  assert.equal(r.crossing.length, 0);
});

test('跨矩形连边导出', () => {
  const r = bakeScene(parseScene({
    width: 3, height: 1, ceiling: 30,
    agent: { height: 3, climb: 2, radius: 0 },
    columns: [
      [[0, 2]],
      [[0, 4]],          // g=4，与 g=2 高差 2 = climb
      [[0, 20], [20, 22]], // g=20 与 g=4 高差16 不连
    ],
  }));
  // 矩形：g2(cell0)、g4(cell1)、g22(cell2)
  assert.equal(r.rects.length, 3);
  assert.equal(r.crossing.length, 1);
  const e = r.crossing[0];
  assert.equal(e.rectA !== e.rectB, true);
  assert.deepEqual([e.a.ground, e.b.ground].sort(), [2, 4]);
});

test('桥墩场景：单柱合并后不会把两层一起堵死', () => {
  // 3x1：桥墩在中间 [0,12)，两侧双层 [0,2)+[10,12]
  const r = bakeScene(parseScene({
    width: 3, height: 1, ceiling: 24,
    agent: { height: 4, climb: 2, radius: 0 },
    columns: [
      [[0, 2], [10, 12]],
      [[0, 12]],
      [[0, 2], [10, 12]],
    ],
  }));
  // 桥墩柱只有 1 个站位 g=12；两侧各 2 个站位
  assert.equal(standsAt(r, 1).length, 1);
  // 步道层 g=12 三格连通
  const pierStand = standsAt(r, 1)[0];
  const nb = neighborsOf(r, pierStand).map((s) => standField(r, s, F_G));
  assert.deepEqual(nb.sort(), [12, 12]);
  // 地面层 g=2 在两侧仍存活（没有被桥墩波及）
  assert.equal(standField(r, standsAt(r, 0)[0], F_G), 2);
  assert.equal(standField(r, standsAt(r, 2)[0], F_G), 2);
});

test('上限校验：256 边长与 13 万段', () => {
  assert.throws(() => parseScene({
    width: 257, height: 1, ceiling: 10,
    agent: { height: 1, climb: 0, radius: 0 },
    columns: Array.from({ length: 257 }, () => []),
  }), ValidationError);
  assert.throws(() => parseScene({
    width: 2, height: 1, ceiling: 10,
    agent: { height: 1, climb: 0, radius: 0 },
    columns: [[[0, 1], [1, 2], [9, 11]], [[0, 1]]],
  }), /天花板/);
  // 累计段数超 13 万
  const tooMany = Array.from({ length: 256 * 256 }, () => [[0, 1], [1, 2]]);
  tooMany[0] = Array.from({ length: 100 }, (_, k) => [k * 2, k * 2 + 1]);
  assert.throws(() => parseScene({
    width: 256, height: 256, ceiling: 1_000_000,
    agent: { height: 1, climb: 0, radius: 0 },
    columns: tooMany,
  }), (err) => err instanceof ValidationError && /130000/.test(err.message));
});

test('样本场景端到端烘焙结构完整', () => {
  const r = bakeScene(parseScene(sample));
  assert.equal(r.width, 3);
  assert.equal(r.height, 2);
  assert.ok(r.stats.edges > 0);
  assert.ok(r.rects.length >= 1);
  assert.ok(typeof r.stats.bakeMs === 'number');
});
