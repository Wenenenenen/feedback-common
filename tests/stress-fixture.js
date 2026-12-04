// stress-fixture.js — 验收点 6 的 200×200 网格压力夹具（4 万张正向小面 + 1 万正上方查询）
// 规则：行 r、列 c（均 0..199），间距 4；每格一张正向直角小面，
// 局部世界顶点 (4c,4r,0)、(4c+1.2,4r,0)、(4c,4r+1.2,0)，全局 id = r*200+c。
// 前 50 行（r=0..49）每格一个正上方查询 (4c+0.4, 4r+0.4, 2)，共 50*200=10000。
'use strict';

function makeGrid() {
  const N = 200;
  const SP = 4;
  const vertices = [];
  const triangles = [];
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      const base = vertices.length;
      const x = c * SP, y = r * SP;
      vertices.push([x, y, 0], [x + 1.2, y, 0], [x, y + 1.2, 0]);
      triangles.push({
        id: r * N + c,
        v: [base, base + 1, base + 2],
        material: 1,
        rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
      });
    }
  }
  const queries = [];
  for (let r = 0; r < 50; r++) {
    for (let c = 0; c < N; c++) {
      queries.push({
        id: r * N + c, // 查询 id 与格号同构，便于抽查
        p: [c * SP + 0.4, r * SP + 0.4, 2],
        n: [0, 0, 1],
        materials: [1],
        maxD2: 100,
      });
    }
  }
  return {
    format: 'stress-200x200',
    sources: [{ vertices, triangles, transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] }],
    queries,
  };
}

function expectedCellForQuery(q) {
  // 查询按 r 外层 c 内层生成，id = r*200+c
  const id = q.id;
  const r = Math.floor(id / 200);
  const c = id % 200;
  return { row: r, col: c, faceId: r * 200 + c };
}

module.exports = { makeGrid, expectedCellForQuery, GRID_N: 200, GRID_ROWS_QUERIES: 50, SPACING: 4 };
