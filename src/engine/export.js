// 烘焙结果导出：矩形（含逐行列段）+ 全部跨矩形单位连边 + 场景元信息。
// 纯数据 JSON，可被外部工具直接消费；不依赖任何导航网格库。

import {
  STAND_ALIVE, STAND_HEADROOM, STAND_EROSION, REASON_TEXT,
  F_G, F_C, F_STATUS, F_CELL,
} from './bake.js';

/** 导出完整烘焙结果（矩形 + 跨边 + 被删站位原因 + 统计）。 */
export function exportBake(result) {
  const rectangles = result.rects.map((r) => ({
    id: r.id,
    ground: r.ground,
    ceiling: r.ceiling,
    bounds: { minX: r.minX, minY: r.minY, maxX: r.maxX, maxY: r.maxY },
    cellCount: r.cellCount,
    solid: r.solid,
    // 纵向仅合并区间相同且相连的段：逐行 [x0,x1] 原样导出；
    // 单元格集合可由 rowSpans 与网格宽度无损派生，不内联以控制大场景体积。
    rowSpans: r.rows.map((row) => ({ y: row.y, x0: row.x0, x1: row.x1 })),
  }));

  const crossingEdges = result.crossing.map((e) => ({
    edgeIndex: e.edgeIndex,
    rectA: e.rectA,
    rectB: e.rectB,
    a: { cell: e.a.cell, x: e.a.cell % result.width, y: (e.a.cell / result.width) | 0, ground: e.a.ground },
    b: { cell: e.b.cell, x: e.b.cell % result.width, y: (e.b.cell / result.width) | 0, ground: e.b.ground },
  }));

  const removed = [];
  for (let s = 0; s < result.standCount; s++) {
    const o = s * 4;
    const status = result.stands[o + F_STATUS];
    if (status === STAND_ALIVE) continue;
    const cell = result.stands[o + F_CELL];
    removed.push({
      stand: s,
      cell,
      x: cell % result.width,
      y: (cell / result.width) | 0,
      ground: result.stands[o + F_G],
      ceiling: result.stands[o + F_C],
      reasonCode: status,
      reason: REASON_TEXT[status] || '未知',
      distance: result.dist[s] === -1 ? null : result.dist[s],
    });
  }

  // 不可达但幸存的站位（距离 Infinity）：按矩形紧凑分组，只存格索引整数数组，
  // 避免十万级对象的字段重复；坐标可由 grid.width 无损还原。
  const unreachableByRect = new Map();
  for (let s = 0; s < result.standCount; s++) {
    const o = s * 4;
    if (result.stands[o + F_STATUS] === STAND_ALIVE && result.dist[s] === -1) {
      const rid = result.standRect[s];
      let group = unreachableByRect.get(rid);
      if (!group) {
        group = { rectId: rid, ground: result.stands[o + F_G], count: 0, cells: [] };
        unreachableByRect.set(rid, group);
      }
      group.cells.push(result.stands[o + F_CELL]);
      group.count++;
    }
  }
  const unreachable = [...unreachableByRect.values()];

  return {
    format: 'layered-walkmesh-bake/1',
    grid: { width: result.width, height: result.height, ceiling: result.ceiling },
    agent: { ...result.agent },
    rectangles,
    crossingEdges,
    removedStands: removed,
    unreachableStands: unreachable,
    stats: {
      ...result.stats,
      reasonCounts: Object.fromEntries(
        Object.entries(result.reasons).map(([k, v]) => [REASON_TEXT[k] || k, v]),
      ),
    },
  };
}

/** 触发浏览器下载（在用户点击事件中调用）。 */
export function downloadJSON(data, filename) {
  const text = JSON.stringify(data, null, 2);
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 场景本身的导出（可重新导入的 columns 格式）。 */
export function exportScene(scene) {
  return {
    width: scene.width,
    height: scene.height,
    ceiling: scene.ceiling,
    agent: { ...scene.agent },
    columns: scene.columns.map((col) => col.map((s) => [s[0], s[1]])),
  };
}

export { STAND_HEADROOM, STAND_EROSION };
