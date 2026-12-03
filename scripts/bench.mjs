// 用法: node --check 或 node scripts/bench.mjs [score.json] [--perf T P]
import { readFileSync } from 'node:fs';
import { prepareModel, align } from '../src/alignment.js';

function makeCase(path) {
  const score = JSON.parse(readFileSync(path, 'utf8'));
  const model = prepareModel(score);
  const r = align(model);
  return { score, model, r };
}

if (process.argv[2] && process.argv[2] !== '--perf') {
  const { score, r } = makeCase(process.argv[2]);
  console.log('feasible:', r.feasible, 'cost:', r.totalCost, 'elapsed(ms):', r.elapsedMs.toFixed(1));
  if (r.feasible) {
    const stateNames = [];
    for (let k = 0; k < score.phones.length; k++) stateNames.push('_', score.phones[k]);
    stateNames.push('_');
    console.log('path:', Array.from(r.path).map((s) => stateNames[s] + '(' + s + ')').join(' '));
    score.phones.forEach((p, k) => {
      console.log(`phone ${k} ${p}: actual=[${r.intervals[k][0]},${r.intervals[k][1]}) earliest=${r.earliest[k]} latest=${r.latest[k]}`);
    });
  } else {
    console.log('reason:', r.reason);
  }
}

// 满额性能基准：T=30000, P=800，最多 64 标签
if (process.argv.includes('--perf')) {
  const i = process.argv.indexOf('--perf');
  const T = Number(process.argv[i + 1] || 30000);
  const P = Number(process.argv[i + 2] || 800);
  const L = 64;
  const phones = Array.from({ length: P }, (_, k) => 'ph' + (k % L));
  // 让相邻音素经常相同（制造必须经过空白的情形）
  const phones2 = Array.from({ length: P }, (_, k) => 'ph' + (k % (L >> 1)));
  const costs = new Array(T);
  for (let t = 0; t < T; t++) {
    const row = { _: Math.floor(Math.random() * 50) };
    for (let l = 0; l < (L >> 1); l++) row['ph' + l] = Math.floor(Math.random() * 1000001);
    costs[t] = row;
  }
  // 约 3% 缺键
  for (let t = 0; t < T; t++) {
    for (let l = 0; l < 32; l++) if (Math.random() < 0.03) delete costs[t]['ph' + l];
    if (Math.random() < 0.02) delete costs[t]._;
  }
  const score = { phones: phones2, lines: [], costs, locks: {} };
  const mem0 = process.memoryUsage().heapUsed;
  const model = prepareModel(score);
  const r = align(model);
  const mem1 = process.memoryUsage().heapUsed;
  console.log(`perf T=${T} P=${P}: feasible=${r.feasible} cost=${r.totalCost} elapsed=${r.elapsedMs.toFixed(0)}ms heapΔ=${((mem1 - mem0) / 1048576).toFixed(0)}MB`);
}
