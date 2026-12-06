/* 验收点 5 的满额图构造（bench 与浏览器页面验证共用） */
function buildStressGraph() {
  const NODES = 30000;
  const TARGET_ROADS = 120000;
  const SEGMENTS = NODES - 1; // 29999
  const nodes = Array.from({ length: NODES }, (_, i) => ({ id: i, xy: [i, 0] }));
  const roads = [];
  let id = 1;
  for (let i = 0; i < SEGMENTS; i++) {
    roads.push({ id: id++, a: i, b: i + 1, cost: 1 }); // 基线
    roads.push({ id: id++, a: i, b: i + 1, cost: 2 }); // 费用 2 平行替代
    roads.push({ id: id++, a: i, b: i + 1, cost: 3 }); // 补足平行边
    roads.push({ id: id++, a: i, b: i + 1, cost: 3 });
  }
  while (roads.length < TARGET_ROADS) {
    roads.push({ id: id++, a: 0, b: 1, cost: 3 });
  }
  return { start: 0, end: NODES - 1, nodes, roads };
}

module.exports = { buildStressGraph };
