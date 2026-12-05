/*
 * stress-gen.cjs — 满额压测数据生成（CommonJS，供 verify.cjs / e2e.mjs / bench 使用）
 *
 * 严格对应验收点 5：
 *   - 4 万个节点的有向环（节点 0..39999，相邻节点间 3 条独立通道）
 *   - 共 40000 节点 + 120000 通道 + 20000 规则 = 180000 条（上限）
 *   - 最后一条环通道（编号 120000，原为 39999 -> 0 的第三条）
 *     改造成默认关闭的捷径 0 -> 30000
 *   - 出生点 0；20000 条规则依次为 need=1..20000，target=30000
 *
 * 初始（捷径关）：所有规则均为「必经」（唯一节点序列 0,1,...,30000）。
 * 打开捷径：所有规则立即变为「可绕过」（最短绕路即通道 120000，长度 1）。
 * 关闭捷径：全部恢复「必经」。
 */
'use strict';

function buildStressData(options) {
  const opts = options || {};
  const N = opts.nodes || 40000;
  const parallel = opts.parallel || 3;
  const ruleCount = opts.rules || 20000;
  const shortcutTarget = opts.shortcutTarget != null ? opts.shortcutTarget : 30000;

  const nodes = new Array(N);
  for (let i = 0; i < N; i++) nodes[i] = i;

  const spawns = [0];
  const edges = [];
  let nextId = 1;
  for (let i = 0; i < N; i++) {
    const a = i;
    const b = (i + 1) % N;
    for (let k = 0; k < parallel; k++) {
      edges.push({ id: nextId++, from: a, to: b, on: true });
    }
  }

  // 把最后一条环边改造成默认关闭的 0 -> shortcutTarget 捷径
  const shortcut = edges[edges.length - 1];
  shortcut.from = 0;
  shortcut.to = shortcutTarget;
  shortcut.on = false;
  shortcut.renamed = true;
  const shortcutId = shortcut.id;

  const checks = [];
  for (let need = 1; need <= ruleCount; need++) {
    checks.push({ need: need, target: shortcutTarget });
  }

  return {
    guide: 'stress-180k',
    nodes: nodes,
    spawns: spawns,
    edges: edges,
    checks: checks,
    meta: {
      shortcutId: shortcutId,
      shortcutTarget: shortcutTarget,
      ringNodes: N,
      parallel: parallel,
      ruleCount: ruleCount,
      totalItems: N + edges.length + checks.length
    }
  };
}

if (require.main === module) {
  const fs = require('fs');
  const path = require('path');
  const out = process.argv[2] || path.join(__dirname, '..', 'tmp', 'stress-180k.json');
  const data = buildStressData();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(data));
  console.log('written ' + out + ' (' + (fs.statSync(out).size / 1024 / 1024).toFixed(1) + ' MB)');
  console.log(JSON.stringify(data.meta));
}

module.exports = { buildStressData };
