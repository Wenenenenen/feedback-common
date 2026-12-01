// UI 层冒烟测试：用最小 Canvas/DOM 桩跑渲染器与 store，不依赖浏览器。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseScene, bakeScene, STAND_ALIVE, F_STATUS } from '../src/engine/bake.js';
import { EditorStore } from '../src/engine/store.js';
import { exportBake } from '../src/engine/export.js';

const here = dirname(fileURLToPath(import.meta.url));
const sample = JSON.parse(readFileSync(join(here, '..', 'samples', 'walkmesh-columns.json'), 'utf8'));

function makeCtxStub() {
  const calls = [];
  return {
    calls,
    fillRect() { calls.push(['fillRect', arguments.length]); },
    clearRect() { calls.push(['clearRect']); },
    strokeRect() { calls.push(['strokeRect']); },
    beginPath() { calls.push(['beginPath']); },
    moveTo() { calls.push(['moveTo']); },
    lineTo() { calls.push(['lineTo']); },
    stroke() { calls.push(['stroke']); },
    fillText() { calls.push(['fillText']); },
    save() {}, restore() {},
    set fillStyle(v) { calls.push(['fillStyle', v]); },
    set strokeStyle(v) { calls.push(['strokeStyle', v]); },
    set lineWidth(v) { calls.push(['lineWidth', v]); },
    set font(v) {},
    set textAlign(v) {},
    set textBaseline(v) {},
    set globalAlpha(v) {},
  };
}

function makeCanvasStub(w = 800, h = 600) {
  return {
    clientWidth: w,
    clientHeight: h,
    width: w,
    height: h,
    style: {},
    getContext() { return makeCtxStub(); },
    addEventListener() {},
  };
}

test('EditorStore：编辑、撤销、重做与非法操作回滚', () => {
  const store = new EditorStore(sample);
  const before = store.result.stats.aliveStands;
  assert.ok(before > 0);

  // 合法编辑：把 cell2 改成空柱
  const ok = store.setColumn(2, [], '清空柱');
  assert.equal(ok, true);
  assert.equal(store.canUndo(), true);
  assert.equal(store.canRedo(), false);

  store.undo();
  assert.equal(store.result.stats.aliveStands, before);
  assert.equal(store.canRedo(), true);

  store.redo();
  assert.equal(store.result.stats.aliveStands, before - 1); // cell2 原 1 站位

  // 非法编辑（区间端点反转）应失败且不改变状态、不入撤销栈
  const undoDepth = store.undoStack.length;
  const bad = store.addSegment(0, 5, 2);
  assert.equal(bad, false);
  assert.ok(store.lastError instanceof Error);
  assert.equal(store.undoStack.length, undoDepth);
});

test('EditorStore：agent 参数调整触发重烘焙', () => {
  const store = new EditorStore(sample);
  const edges0 = store.result.stats.edges;
  store.setAgent({ climb: 0 }, '调大步高限制');
  // climb 变 0 后，g5/g6 之间高差 1 的边消失
  assert.ok(store.result.stats.edges <= edges0);
  store.undo();
  assert.equal(store.result.stats.edges, edges0);
});

test('exportBake：矩形、跨边、剔除原因结构完整', () => {
  const store = new EditorStore(sample);
  const out = exportBake(store.result);
  assert.equal(out.format, 'layered-walkmesh-bake/1');
  assert.ok(out.rectangles.length >= 1);
  for (const rect of out.rectangles) {
    assert.ok(Array.isArray(rect.rowSpans));
    assert.equal(typeof rect.ground, 'number');
    assert.ok(rect.cellCount >= 1);
  }
  assert.ok(Array.isArray(out.crossingEdges));
  assert.ok(Array.isArray(out.removedStands));
  assert.ok(out.stats.reasonCounts);
  // 跨边端点坐标一致
  for (const e of out.crossingEdges) {
    assert.notEqual(e.rectA, e.rectB);
    assert.ok(Number.isInteger(e.a.x) && Number.isInteger(e.a.y));
  }
});

test('GridRenderer 冒烟：桩 canvas 上完整绘制不抛错', async () => {
  // 渲染器引用 document，给最小桩
  globalThis.document = {
    documentElement: { style: {} },
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '#0b0f1a' });
  const { GridRenderer } = await import('../src/ui/renderer.js');

  const result = bakeScene(parseScene(sample));
  const canvas = makeCanvasStub();
  const renderer = new GridRenderer(canvas, result);
  assert.doesNotThrow(() => renderer.draw());
  assert.doesNotThrow(() => {
    renderer.options.showDistances = true;
    renderer.options.showRemoved = true;
    renderer.zoom = 20;
    renderer.draw();
  });
  // 坐标换算
  const cell = renderer.screenToCell(renderer.panX + 1.5 * renderer.zoom, renderer.panY + 0.5 * renderer.zoom);
  assert.equal(cell, 1);
  assert.equal(renderer.screenToCell(-999, -999), -1);
  // 图层色板稳定
  const grounds = renderer.groundLevels();
  assert.ok(grounds.length >= 1);
  assert.match(renderer.layerColor(grounds[0]), /^#/);
});

test('满额场景 store 加载与导出在预算内', async () => {
  const full = JSON.parse(readFileSync(join(here, '..', 'samples', 'walkmesh-full-256.json'), 'utf8'));
  const t0 = performance.now();
  const store = new EditorStore(full);
  const out = exportBake(store.result);
  const ms = performance.now() - t0;
  assert.ok(ms < 4000, `烘焙+导出耗时 ${ms}ms 超过 4000ms`);
  assert.ok(out.rectangles.length >= 1);
  assert.equal(out.grid.width, 256);
  // 幸存站位全部带状态
  let alive = 0;
  for (let s = 0; s < store.result.standCount; s++) {
    if (store.result.stands[s * 4 + F_STATUS] === STAND_ALIVE) alive++;
  }
  assert.equal(alive, store.result.stats.aliveStands);
});
