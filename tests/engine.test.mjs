import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { AtlasEngine, replay, stateAt } from '../src/engine.mjs';

const here = dirname(fileURLToPath(import.meta.url));
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

// ---------- 样例轨迹 ----------
test('samples/portrait-atlas.json 的完整轨迹', () => {
  const input = JSON.parse(readFileSync(join(here, '../samples/portrait-atlas.json'), 'utf8'));
  const r = replay(input);
  assert.equal(r.records.length, 7);
  assert.deepEqual(r.records.map((x) => x.ok), [true, true, true, true, true, true, true]);

  const modes = r.records.map((x) => x.mode ?? x.op);
  assert.deepEqual(modes, ['direct', 'direct', 'lock', 'direct', 'touch', 'remove', 'direct']);

  // 手工推演的坐标（min-y 再 min-x）
  const at = (i) => stateAt(r, i).snapshot().blocks;
  assert.deepEqual(at(0).find((b) => b.id === 1), { id: 1, x: 0, y: 0, w: 2, h: 1, locked: false, lastUsed: 0 });
  // id2 为 3x1：y=0 行右侧 (2,0) 恰好放得下，优于下一行的 (0,1)
  assert.deepEqual(at(1).find((b) => b.id === 2), { id: 2, x: 2, y: 0, w: 3, h: 1, locked: false, lastUsed: 1 });
  assert.equal(at(2).find((b) => b.id === 2).locked, true);
  // id3 为 3x2：y=0 行被切碎，候选 (0,1) 高 2 会与 (2,0) 块重叠，落到 (0,2)?
  // (0,1) 检查 y∈[1,2]、x∈[0,2]：y=1 空，y=2 空（id2 在 y=0），实际可放 -> (0,1)
  assert.deepEqual(at(3).find((b) => b.id === 3), { id: 3, x: 0, y: 1, w: 3, h: 2, locked: false, lastUsed: 3 });
  assert.equal(at(4).find((b) => b.id === 1).lastUsed, 4);
  assert.equal(at(5).find((b) => b.id === 3), undefined);
  // 删 id3 后空位 (0,1)-(2,2)；id4 为 2x2，min-y 候选 (0,1)
  const b4 = at(6).find((b) => b.id === 4);
  assert.deepEqual({ x: b4.x, y: b4.y }, { x: 0, y: 1 });

  for (let i = 0; i < 7; i++) assert.deepEqual(stateAt(r, i).verify(), []);
});

// ---------- 直放选位：min-y 再 min-x ----------
test('直放始终取最小 y 再最小 x', () => {
  const e = new AtlasEngine(4, 4);
  e.applyOp({ op: 'load', id: 'a', w: 2, h: 2 }, 0);
  // 角点 (2,0) 与 (0,2) 都空，y=0 更优
  const rec = e.applyOp({ op: 'load', id: 'b', w: 2, h: 2 }, 1);
  assert.deepEqual(rec.placed, { x: 2, y: 0 });
  const rec2 = e.applyOp({ op: 'load', id: 'c', w: 4, h: 1 }, 2);
  assert.deepEqual(rec2.placed, { x: 0, y: 2 });
  assert.deepEqual(e.verify(), []);
});

// ---------- 重排：锁块不动，其余按面积降序 ----------
test('重排时锁块钉在原位，移动块按面积降序重放', () => {
  // 5x5 画布。锁块 1x5 竖钉中列 x=2，分成左右各两列的半区。
  // 每个半区沿对角线放 5 个 1x1，使任意相邻两行对都至少有一格被占，
  // 2x2 新块直放无解；重排把 1x1 沉到各半区底部后，顶部让出完整 2x2。
  const e = new AtlasEngine(5, 5);
  e.addBlock(2, 1, 5, 2, 0, 1); e.blocks.get(2).locked = true; // 锁中列
  for (let y = 0; y < 5; y++) {
    e.addBlock(100 + y, 1, 1, y % 2, y, 10 + y);         // 左半对角线
    e.addBlock(200 + y, 1, 1, 3 + (y % 2), y, 20 + y);   // 右半对角线
  }
  assert.deepEqual(e.verify(), []);
  assert.equal(e.findPosition(2, 2), null); // 直放无解
  const rec = e.applyOp({ op: 'load', id: 9, w: 2, h: 2 }, 99);
  assert.equal(rec.ok, true);
  assert.equal(rec.mode, 'repack');
  const b2 = e.snapshot().blocks.find((b) => b.id === 2);
  assert.deepEqual({ x: b2.x, y: b2.y }, { x: 2, y: 0 });
  assert.equal(rec.moved[2], undefined);
  assert.ok(e.blocks.has(9));
  assert.deepEqual(e.verify(), []);
});

test('面积守恒下纯重排无解时走淘汰重排，锁块仍不动', () => {
  // 场景 B：4x4 画布几乎全满（15 格），只剩 1 个碎格，放 2x2 必须淘汰
  const e = new AtlasEngine(4, 4);
  const layout = [
    [10, 11, 12, 13],
    [14, 15, 2, 2],
    [16, 17, 18, 19],
    [20, 21, 22, 23],
  ];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const id = layout[y][x];
      if (id === 2) {
        if (x === 2 && y === 1) {
          e.addBlock(2, 2, 1, x, y, 1);
          e.blocks.get(2).locked = true;
        }
        continue;
      }
      if (!e.blocks.has(id)) e.addBlock(id, 1, 1, x, y, id);
    }
  }
  e.removeBlock(10); // 空出 (0,0)，共 15 格占用
  assert.equal(e.findPosition(2, 2), null);
  const rec = e.applyOp({ op: 'load', id: 9, w: 2, h: 2 }, 99);
  assert.equal(rec.ok, true);
  assert.equal(rec.mode, 'evict-repack');
  assert.ok(rec.evicted.length >= 1);
  const b2 = e.snapshot().blocks.find((b) => b.id === 2);
  assert.deepEqual({ x: b2.x, y: b2.y }, { x: 2, y: 1 });
  assert.ok(!rec.moved[2]);
  assert.ok(e.blocks.has(9));
  assert.deepEqual(e.verify(), []);
});

test('重排试排失败时原布局零挪位（试排走完淘汰路径后回滚）', () => {
  // 4x4：锁块占第 0 列与第 2 列（各 1x4），把可释放空间切成两条 1 列宽竖条。
  // 未锁块填满第 1、3 列。目标 2x2：面积预判放行（可释放 8 >= 4），
  // 但任何重排都无法跨过锁列拼出 2 连续列，几何必然失败，所有试删块回滚。
  const e = new AtlasEngine(4, 4);
  e.addBlock(1, 1, 4, 0, 0, 0); e.blocks.get(1).locked = true;
  e.addBlock(2, 1, 4, 2, 0, 1); e.blocks.get(2).locked = true;
  e.addBlock(3, 1, 4, 1, 0, 2);
  e.addBlock(4, 1, 4, 3, 0, 3);
  assert.deepEqual(e.verify(), []);
  const before = JSON.stringify(e.snapshot());
  const rec = e.applyOp({ op: 'load', id: 9, w: 2, h: 2 }, 9);
  assert.equal(rec.ok, false);
  assert.deepEqual(rec.attemptedEvictions.sort(), [3, 4]);
  assert.equal(JSON.stringify(e.snapshot()), before); // 零挪位、试删全回来
  assert.deepEqual([...e.blocks.keys()].sort(), [1, 2, 3, 4]);
  assert.deepEqual(e.verify(), []);
});

// ---------- LRU 淘汰 ----------
test('淘汰按最久未使用优先，成功后被删块不恢复', () => {
  const e = new AtlasEngine(4, 2); // 8 格
  e.applyOp({ op: 'load', id: 1, w: 2, h: 2 }, 0); // 占 4
  e.applyOp({ op: 'load', id: 2, w: 2, h: 2 }, 1); // (2,0) 占 4，满
  e.applyOp({ op: 'touch', id: 2 }, 2);            // id2 更新，id1 最久
  const rec = e.applyOp({ op: 'load', id: 3, w: 2, h: 2 }, 3);
  assert.equal(rec.ok, true);
  assert.equal(rec.mode, 'evict-direct');
  assert.deepEqual(rec.evicted.map((b) => b.id), [1]);
  assert.ok(!e.blocks.has(1));
  assert.ok(e.blocks.has(2));
  assert.ok(e.blocks.has(3));
  assert.deepEqual(e.verify(), []);
});

test('LRU 平局按 id 升序淘汰', () => {
  const e = new AtlasEngine(3, 1);
  e.applyOp({ op: 'load', id: 5, w: 1, h: 1 }, 0);
  e.applyOp({ op: 'load', id: 3, w: 1, h: 1 }, 1);
  e.applyOp({ op: 'load', id: 4, w: 1, h: 1 }, 2);
  // 指令序号天然唯一，平局只能手工调平 lastUsed 来验证比较器
  for (const b of e.blocks.values()) b.lastUsed = 9;
  const rec = e.applyOp({ op: 'load', id: 6, w: 1, h: 1 }, 6);
  assert.equal(rec.ok, true);
  assert.deepEqual(rec.evicted.map((b) => b.id), [3]); // 平局 -> id 最小者
});

test('所有块锁定且画布满时 load 失败且无变化', () => {
  const e = new AtlasEngine(2, 1);
  e.applyOp({ op: 'load', id: 1, w: 1, h: 1 }, 0);
  e.applyOp({ op: 'load', id: 2, w: 1, h: 1 }, 1);
  e.applyOp({ op: 'lock', id: 1, on: true }, 2);
  e.applyOp({ op: 'lock', id: 2, on: true }, 3);
  const before = JSON.stringify(e.snapshot());
  const rec = e.applyOp({ op: 'load', id: 3, w: 1, h: 1 }, 4);
  assert.equal(rec.ok, false);
  assert.equal(rec.reason, '画布已满且无可淘汰的未锁块');
  assert.equal(JSON.stringify(e.snapshot()), before);
});

test('淘汰多个后才成功：试删记录按 LRU 顺序累积', () => {
  const e = new AtlasEngine(4, 1); // 4 格横条，块间互为碎片
  e.applyOp({ op: 'load', id: 1, w: 1, h: 1 }, 0);
  e.applyOp({ op: 'load', id: 2, w: 1, h: 1 }, 1);
  e.applyOp({ op: 'load', id: 3, w: 1, h: 1 }, 2);
  e.applyOp({ op: 'load', id: 4, w: 1, h: 1 }, 3);
  // 放 3 宽：每删 1 个只多 1 格空，必须连删 3 个未锁块才凑得出连续 3 格
  const rec = e.applyOp({ op: 'load', id: 9, w: 3, h: 1 }, 4);
  assert.equal(rec.ok, true);
  assert.deepEqual(rec.evicted.map((b) => b.id), [1, 2, 3]);
  assert.deepEqual(e.verify(), []);
  const b9 = e.blocks.get(9);
  assert.deepEqual({ x: b9.x, y: b9.y }, { x: 0, y: 0 }); // 重排/直放都顶到最左
  assert.ok(e.blocks.has(4));
});

test('新块面积最大时在重排序列中最先放置', () => {
  // 5x5。锁块 1x5 钉中列，未锁小块制造碎片；新块 2x4 面积 8，大于所有现有未锁块。
  // 若实现错误地“先放旧块再补新块”，新块会因空间被挤占而失败或落点异常。
  const e = new AtlasEngine(5, 5);
  e.addBlock(2, 1, 5, 2, 0, 1); e.blocks.get(2).locked = true;
  for (let y = 0; y < 5; y++) {
    e.addBlock(100 + y, 1, 1, y % 2, y, 10 + y);
    e.addBlock(200 + y, 1, 1, 3 + (y % 2), y, 20 + y);
  }
  assert.equal(e.findPosition(2, 4), null);
  const rec = e.applyOp({ op: 'load', id: 9, w: 2, h: 4 }, 99);
  assert.equal(rec.ok, true);
  assert.equal(rec.mode, 'repack');
  const b9 = e.blocks.get(9);
  assert.deepEqual({ x: b9.x, y: b9.y }, { x: 0, y: 0 }); // 最大块抢到最优角点
  assert.deepEqual(e.verify(), []);
});

test('面积预判直接拦截时状态不变', () => {
  // 3x3 画布放入一个 3x3 锁块（占 9 格中的 6 格用两个锁块），未锁块占 2 格，
  // 目标 2x2 需 4 格，但可释放面积只有 2，预判直接拦截、不进入试删。
  const e = new AtlasEngine(3, 3);
  e.addBlock(1, 3, 2, 0, 0, 0); e.blocks.get(1).locked = true; // 锁顶两行 6 格
  e.addBlock(2, 1, 1, 0, 2, 1);
  e.addBlock(3, 1, 1, 1, 2, 2);
  assert.deepEqual(e.verify(), []);
  const before = JSON.stringify(e.snapshot());
  const rec = e.applyOp({ op: 'load', id: 9, w: 2, h: 2 }, 3);
  assert.equal(rec.ok, false);
  assert.equal(rec.reason, '即使淘汰全部未锁块，面积仍放不下');
  assert.deepEqual(rec.attemptedEvictions, []);
  assert.equal(JSON.stringify(e.snapshot()), before);
  assert.deepEqual([...e.blocks.keys()].sort(), [1, 2, 3]);
  assert.deepEqual(e.verify(), []);
});

// ---------- 锁 / 解锁 / 显式删除 ----------
test('锁块可显式 remove，解锁后可被淘汰', () => {
  const e = new AtlasEngine(2, 1);
  e.applyOp({ op: 'load', id: 1, w: 1, h: 1 }, 0);
  e.applyOp({ op: 'load', id: 2, w: 1, h: 1 }, 1);
  e.applyOp({ op: 'lock', id: 1, on: true }, 2);
  const rec = e.applyOp({ op: 'load', id: 3, w: 1, h: 1 }, 3);
  assert.equal(rec.ok, true);
  assert.deepEqual(rec.evicted.map((b) => b.id), [2]); // 锁块 1 不参与淘汰

  e.applyOp({ op: 'lock', id: 1, on: false }, 4);
  const rec2 = e.applyOp({ op: 'load', id: 4, w: 1, h: 1 }, 5);
  assert.equal(rec2.ok, true);
  assert.deepEqual(rec2.evicted.map((b) => b.id), [1]);

  e.applyOp({ op: 'load', id: 5, w: 1, h: 1 }, 6);
  e.applyOp({ op: 'lock', id: 5, on: true }, 7);
  const rm = e.applyOp({ op: 'remove', id: 5 }, 8);
  assert.equal(rm.ok, true);
  assert.equal(rm.locked, true);
  assert.ok(!e.blocks.has(5));
});

// ---------- 指令合法性 ----------
test('非法指令失败且不污染状态', () => {
  const e = new AtlasEngine(3, 3);
  assert.equal(e.applyOp({ op: 'touch', id: 1 }, 0).ok, false);
  assert.equal(e.applyOp({ op: 'remove', id: 1 }, 1).ok, false);
  assert.equal(e.applyOp({ op: 'lock', id: 1, on: true }, 2).ok, false);
  e.applyOp({ op: 'load', id: 1, w: 1, h: 1 }, 3);
  assert.equal(e.applyOp({ op: 'load', id: 1, w: 1, h: 1 }, 4).ok, false); // 重复 id
  assert.equal(e.applyOp({ op: 'load', id: 2, w: 4, h: 1 }, 5).ok, false); // 超宽
  assert.equal(e.applyOp({ op: 'load', id: 3, w: 0, h: 1 }, 6).ok, false);
  assert.equal(e.blocks.size, 1);
  assert.deepEqual(e.verify(), []);
});

// ---------- 检查点回放与前向执行一致 ----------
test('stateAt 任意位置与顺序执行结果一致', () => {
  const input = JSON.parse(readFileSync(join(here, '../samples/portrait-atlas.json'), 'utf8'));
  const r = replay(input, { checkpointEvery: 2 });
  const e = new AtlasEngine(r.width, r.height);
  for (let i = -1; i < r.records.length; i++) {
    if (i >= 0) e.applyOp(r.ops[i], i);
    const s1 = JSON.stringify(e.snapshot());
    const s2 = JSON.stringify(stateAt(r, i).snapshot());
    assert.equal(s2, s1, `index ${i} 快照不一致`);
  }
});

// ---------- 2 万条上限与截断 ----------
test('超过 2 万条只取前 2 万并标记 truncated', () => {
  const ops = [];
  for (let i = 0; i < 20005; i++) ops.push({ op: 'touch', id: 1 });
  const r = replay({ width: 2, height: 2, ops });
  assert.equal(r.records.length, 20000);
  assert.equal(r.truncated, true);
  assert.equal(r.totalOps, 20005);
});

console.log(`\n${passed} 项测试全部通过`);
