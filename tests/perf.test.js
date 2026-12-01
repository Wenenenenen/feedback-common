'use strict';
const E = require('../src/engine.js');

const n = 18;
const players = Array.from({ length: n }, (_, i) => 'P' + i);
// 96 个目标，每个都是满额独立四槽（18 人全可上），前置全部留空：最重的首屏场景
const goals = [];
for (let g = 0; g < 96; g++) {
  goals.push({
    id: 'G' + g,
    requires: [],
    slots: [players.slice(), players.slice(), players.slice(), players.slice()],
    score: (g % 7) - 3,
  });
}
const data = { players, goals };

const t0 = process.hrtime.bigint();
const game = E.parseGame(data);
const topo = E.topoOrder(game);
const { comp } = E.buildCompletion(game, topo.order);
const v = E.valueTable(game, comp);
const t1 = process.hrtime.bigint();
const all = Array.from({ length: n }, (_, i) => i);
const sh = E.shapleyForSubset(v, all);
const t2 = process.hrtime.bigint();

const buildMs = Number(t1 - t0) / 1e6;
const shapleyMs = Number(t2 - t1) / 1e6;
console.log('构建 v 表: ' + buildMs.toFixed(1) + ' ms');
console.log('全量 Shapley: ' + shapleyMs.toFixed(1) + ' ms');
console.log('总耗时: ' + (buildMs + shapleyMs).toFixed(1) + ' ms');
if (buildMs + shapleyMs > 6000) {
  console.error('超出 6 秒限制');
  process.exit(1);
}
console.log('前 3 名贡献: ' + sh.slice(0, 3).map(E.fracStr).join('  '));

// 单目标也测一遍
const tg0 = process.hrtime.bigint();
const one = E.shapleyForGoal(comp[0], game.goals[0].score, all);
const tg1 = process.hrtime.bigint();
console.log('单目标 Shapley: ' + (Number(tg1 - tg0) / 1e6).toFixed(1) + ' ms ' + one.slice(0, 2).map(E.fracStr).join('  '));
