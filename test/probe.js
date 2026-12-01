'use strict';
const Solver = require('../js/solver.js');
const which = process.argv[2] || 'identical';

function mkIdentical(n) {
  return {
    players: Array.from({ length: n }, (_, i) => ({
      id: i + 1, score: 50, club: '同', byes: 0, balance: 0, seats: ['主', '客']
    })), played: [], blocked: [], locked: []
  };
}
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomPackage(rng, n) {
  const CLUBS = ['红', '蓝', '绿', '黄'];
  const players = [];
  for (let i = 1; i <= n; i++) {
    const r = rng();
    players.push({
      id: i,
      score: Math.floor(rng() * 10001),
      club: CLUBS[Math.floor(rng() * 4)],
      byes: Math.floor(rng() * 4),
      balance: Math.floor(rng() * 7) - 3,
      seats: r < 0.15 ? ['主'] : r < 0.3 ? ['客'] : ['主', '客']
    });
  }
  const played = [], blocked = [];
  for (let a = 1; a <= n; a++) for (let b = a + 1; b <= n; b++) {
    const r = rng();
    if (r < 0.06) played.push([a, b]);
    else if (r < 0.15) blocked.push([a, b]);
  }
  return { players, played, blocked, locked: [] };
}

if (which === 'identical') {
  const raw = mkIdentical(24);
  const t = Date.now();
  const out = Solver.solve(raw);
  console.log('identical24 status', out.result.status, 'ms', Date.now() - t,
    'nodes', out.result.searchStats.nodes, 'leaves', out.result.searchStats.leaves);
  console.log('seq', JSON.stringify(out.result.costs.seq));
} else if (which === 'random') {
  const seed = parseInt(process.argv[3] || '1', 10);
  const rng = mulberry32(seed);
  const raw = randomPackage(rng, 24);
  const t = Date.now();
  const out = Solver.solve(raw);
  console.log('random seed', seed, 'status', out.result.status, 'ms', Date.now() - t,
    'nodes', out.result.searchStats.nodes, 'leaves', out.result.searchStats.leaves,
    'costs', JSON.stringify(out.result.costs));
} else if (which === 'mixflat') {
  // 半相同：分数只有两档、社团只有两个，制造大量并列代价
  const rng = mulberry32(7);
  const raw = {
    players: Array.from({ length: 24 }, (_, i) => ({
      id: i + 1,
      score: i < 12 ? 100 : 0,
      club: i < 12 ? 'A' : 'B',
      byes: 0, balance: 0, seats: ['主', '客']
    })), played: [], blocked: [], locked: []
  };
  const t = Date.now();
  const out = Solver.solve(raw);
  console.log('mixflat status', out.result.status, 'ms', Date.now() - t,
    'nodes', out.result.searchStats.nodes, 'leaves', out.result.searchStats.leaves,
    'costs', JSON.stringify(out.result.costs));
}
