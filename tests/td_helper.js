/* 测试共享：顶点消除法树分解（已验证可产出合法树分解） */
'use strict';

// adjSet: Set("a-b" 双向)；labels: 标签号数组
function eliminationDecomposition(adjSet, labels) {
  const remaining = new Set(labels);
  const bags = [];
  const bagOfV = new Map();
  const nbOfV = new Map();
  while (remaining.size) {
    let v = null, bestDeg = Infinity;
    for (const x of remaining) {
      let d = 0;
      for (const y of remaining) if (y !== x && adjSet.has(x + '-' + y)) d++;
      if (d < bestDeg) { bestDeg = d; v = x; }
    }
    const nb = [];
    for (const y of remaining) if (y !== v && adjSet.has(v + '-' + y)) nb.push(y);
    for (let i = 0; i < nb.length; i++) for (let j = i + 1; j < nb.length; j++) {
      adjSet.add(nb[i] + '-' + nb[j]); adjSet.add(nb[j] + '-' + nb[i]);
    }
    bagOfV.set(v, bags.length);
    nbOfV.set(v, nb);
    bags.push([v].concat(nb).sort((a, b) => a - b));
    remaining.delete(v);
  }
  const treeEdges = [];
  labels.forEach(v => {
    const nb = nbOfV.get(v);
    if (!nb.length) return;
    let parent = Infinity;
    nb.forEach(w => { parent = Math.min(parent, bagOfV.get(w)); });
    treeEdges.push([parent, bagOfV.get(v)]);
  });
  return { bags, tree_edges: treeEdges };
}

module.exports = { eliminationDecomposition };
