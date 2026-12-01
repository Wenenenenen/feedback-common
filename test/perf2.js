'use strict';
const Solver = require('../js/solver.js');

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const CLUBS = ['红', '蓝', '绿', '黄'];
function randomPackage(rng, n, opts) {
  opts = opts || {};
  const players = [];
  for (let i = 1; i <= n; i++) {
    const seatRoll = rng();
    let seats;
    if (opts.denseSeats) seats = ['主', '客'];
    else if (seatRoll < 0.15) seats = ['主'];
    else if (seatRoll < 0.30) seats = ['客'];
    else seats = ['主', '客'];
    players.push({
      id: i,
      score: opts.clustered ? [0, 10, 20, 100][Math.floor(rng() * 4)] : Math.floor(rng() * 10001),
      club: CLUBS[Math.floor(rng() * (opts.clubs || 4))],
      byes: Math.floor(rng() * 4),
      balance: Math.floor(rng() * 7) - 3,
      seats: seats
    });
  }
  const played = [], blocked = [];
  const pBan = opts.banProb !== undefined ? opts.banProb : 0.12;
  for (let a = 1; a <= n; a++) for (let b = a + 1; b <= n; b++) {
    const r = rng();
    if (r < pBan * 0.5) played.push([a, b]);
    else if (r < pBan) blocked.push([a, b]);
  }
  return { players: players, played: played, blocked: blocked, locked: [] };
}

const rng = mulberry32(424242);
const N = 24;
const LIMIT = parseInt(process.argv[2] || '200', 10);
let maxMs = 0, slow = [];
for (let c = 0; c < LIMIT; c++) {
  const banProb = rng() * 0.3;
  const clustered = rng() < 0.5;
  const raw = randomPackage(rng, N, { banProb: banProb, clustered: clustered });
  const t0 = process.hrtime.bigint();
  const out = Solver.solve(raw);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (ms > maxMs) maxMs = ms;
  if (ms > 500) slow.push({ c, ms: Math.round(ms), status: out.result.status,
    sa: out.result.searchStats.stageA && out.result.searchStats.stageA.nodes,
    sb: out.result.searchStats.stageB && out.result.searchStats.stageB.nodes });
  console.log('case', c, 'ban', banProb.toFixed(3), 'clust', clustered,
    out.result.status, ms.toFixed(1) + 'ms',
    'DP', out.result.searchStats.stageA.dpMs.toFixed(0) + 'ms',
    'tr', out.result.searchStats.stageA.transitions,
    'B节点', out.result.searchStats.stageB ? out.result.searchStats.stageB.nodes : '-');
}
console.log('DONE maxMs', maxMs.toFixed(1), 'slow>', JSON.stringify(slow));
