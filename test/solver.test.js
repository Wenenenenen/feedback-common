/*
 * 求解器验证脚本（Node 直接运行：node test/solver.test.js）
 *  - 用独立暴力枚举 oracle 对拍字典序最优键（n<=9 随机用例 + 锁桌用例）
 *  - 样例 samples/club-round.json 的精确期望
 *  - 坏锁、无解见证
 *  - n=24 性能压测（8 秒预算）与极端稠密用例
 */
'use strict';
const fs = require('fs');
const path = require('path');
const Solver = require('../js/solver.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; }
  else {
    fail++;
    failures.push(name + (extra ? ' :: ' + extra : ''));
    console.error('FAIL:', name, extra || '');
  }
}
function deepEq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

/* ---------------- 暴力 oracle：枚举全部安排并取字典序最小 ---------------- */
function enumerateMatchings(indices, cb) {
  if (indices.length === 0) { cb([]); return; }
  const first = indices[0];
  for (let k = 1; k < indices.length; k++) {
    const partner = indices[k];
    const rest = indices.slice(1, k).concat(indices.slice(k + 1));
    enumerateMatchings(rest, function (pairs) {
      cb([[first, partner]].concat(pairs));
    });
  }
}
function cartesian(lists, cb) {
  if (lists.length === 0) { cb([]); return; }
  const [head, ...tail] = lists;
  cartesian(tail, function (rest) {
    head.forEach(function (opt) { cb([opt].concat(rest)); });
  });
}

function oracle(raw, lockEntries) {
  const prep = Solver.preparePackage(raw);
  if (!prep.ok) return { fatal: prep.errors };
  const pkg = prep.pkg, P = pkg.players, n = P.length;
  const edge = Solver.buildGraph(P, pkg.played, pkg.blocked);

  let lockErrors = [];
  const fixedTables = [];
  let lockedIdx = new Set();
  let fc2 = 0, fc3 = 0, fc4 = 0;
  if (lockEntries !== undefined) {
    const lv = Solver.validateLocks(pkg, edge, lockEntries);
    lockErrors = lv.lockErrors;
    lv.locks.forEach(function (lk) {
      lockedIdx.add(lk.hi); lockedIdx.add(lk.ai);
      fc2 += lk.w2; fc3 += lk.same; fc4 += lk.q4;
      fixedTables.push({ homeId: lk.homeId, awayId: lk.awayId });
    });
  } else {
    // 默认使用包内 locked（样例为空）
    const lv = Solver.validateLocks(pkg, edge, pkg.rawLocks);
    lockErrors = lv.lockErrors;
    lv.locks.forEach(function (lk) {
      lockedIdx.add(lk.hi); lockedIdx.add(lk.ai);
      fc2 += lk.w2; fc3 += lk.same; fc4 += lk.q4;
      fixedTables.push({ homeId: lk.homeId, awayId: lk.awayId });
    });
  }

  const free = P.map(function (_, i) { return i; }).filter(function (i) { return !lockedIdx.has(i); });
  const byeChoices = (n % 2 === 0) ? [null] : free.slice();
  let best = null;
  let maxCount = -1;
  let witnessBest = null;

  byeChoices.forEach(function (bi) {
    const rest = free.filter(function (i) { return bi === null || i !== bi; });
    enumerateMatchings(rest, function (pairs) {
      // 完整排法：所有对都必须有合法边
      const orientLists = pairs.map(function ([i, j]) {
        return edge[i][j] ? edge[i][j].orients : null;
      });
      if (orientLists.some(function (o) { return !o; })) return;

      cartesian(orientLists, function (oris) {
        let c2 = fc2, c3 = fc3, c4 = fc4 + (bi === null ? 0 : Math.abs(P[bi].balance));
        const tables = fixedTables.slice();
        pairs.forEach(function ([i, j], k) {
          const o = oris[k];
          c2 += Math.abs(P[i].score - P[j].score);
          c3 += P[i].club === P[j].club ? 1 : 0;
          c4 += Math.abs(P[o.h].balance + 1) + Math.abs(P[o.a].balance - 1);
          tables.push({ homeId: P[o.h].id, awayId: P[o.a].id });
        });
        const c1 = bi === null ? 0 : P[bi].byes;
        const seq = Solver.buildSequence(bi === null ? null : P[bi].id, tables);
        const key = { c1: c1, c2: c2, c3: c3, c4: c4, seq: seq };
        if (!best || Solver.cmpLexKey(key, best) < 0) best = key;
      });
    });
  });

  // 见证 oracle：允许任意剩余选手不配对，求最大桌数
  function enumAllMatchings(indices, chosen, cb) {
    cb(chosen);
    if (indices.length === 0) return;
    const first = indices[0];
    // 跳过 first
    enumAllMatchings(indices.slice(1), chosen, cb);
    for (let k = 1; k < indices.length; k++) {
      const partner = indices[k];
      if (!edge[first][partner]) continue;
      const rest = indices.slice(1, k).concat(indices.slice(k + 1));
      enumAllMatchings(rest, chosen.concat([[first, partner]]), cb);
    }
  }
  enumAllMatchings(free, [], function (pairs) {
    const count = fixedTables.length + pairs.length;
    if (count > maxCount) { maxCount = count; witnessBest = pairs; }
  });

  return { best: best, lockErrors: lockErrors, maxCount: maxCount };
}

/* ---------------- 随机包生成 ---------------- */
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

/* ---------------- 1. 样例精确期望 ---------------- */
(function testSample() {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'club-round.json'), 'utf8'));
  const out = Solver.solve(raw);
  check('sample solve ok', out.ok === true, JSON.stringify(out).slice(0, 300));
  const r = out.result;
  check('sample status optimal', r.status === 'optimal', r.status);
  check('sample no lock errors', r.lockErrors.length === 0, JSON.stringify(r.lockErrors));
  check('sample byeId null (even)', r.byeId === null);
  check('sample costs (c1=0,c2=6,c3=0,c4=2)',
    r.costs.c1 === 0 && r.costs.c2 === 6 && r.costs.c3 === 0 && r.costs.c4 === 2,
    JSON.stringify(r.costs));
  const seqExpect = [0, 1, 4, 4, 2, 3, 3, 5, 6, 6];
  check('sample canonical seq', deepEq(r.costs.seq, seqExpect), JSON.stringify(r.costs.seq));
  const got = r.tables.map(function (t) { return [t.homeId, t.awayId]; });
  const expectTables = [[4, 1], [3, 2], [6, 5]]; // 主席在前
  check('sample tables orientation/order', deepEq(got, expectTables), JSON.stringify(got));
  check('sample table count 3', r.tables.length === 3);
  // 每张桌代价自洽
  let sum2 = 0, sum4 = 0;
  r.tables.forEach(function (t) {
    sum2 += t.w2;
    sum4 += t.q4;
    check('table ' + t.homeId + '-' + t.awayId + ' post balances',
      t.homePost === t.homeBefore + 1 && t.awayPost === t.awayBefore - 1);
  });
  check('sample table cost sums', sum2 === 6 && sum4 === 2);
  const ora = oracle(raw);
  check('sample oracle agrees', Solver.cmpLexKey(r.costs, ora.best) === 0,
    'solver=' + JSON.stringify(r.costs) + ' oracle=' + JSON.stringify(ora.best));
  console.log('  sample solve ms =', out.ms.toFixed(2), 'nodes =', r.searchStats.nodes);
})();

/* ---------------- 2. 随机对拍（无锁） ---------------- */
(function fuzzNoLocks() {
  const rng = mulberry32(20261202);
  let cases = 0;
  for (let n = 1; n <= 9; n++) {
    const perN = n <= 7 ? 220 : 60;
    for (let c = 0; c < perN; c++) {
      const raw = randomPackage(rng, n, { banProb: 0.05 + rng() * 0.25, clustered: rng() < 0.4 });
      const out = Solver.solve(raw);
      const ora = oracle(raw);
      cases++;
      if (ora.best) {
        check('fuzz n=' + n + ' seed-case ' + cases + ' solver ok', out.ok && out.result.status === 'optimal');
        const k = out.result.costs;
        const cmp = Solver.cmpLexKey(k, ora.best);
        check('fuzz key match n=' + n + ' #' + cases, cmp === 0,
          '\n solver=' + JSON.stringify(k) + '\n oracle=' + JSON.stringify(ora.best) +
          '\n raw=' + JSON.stringify(raw));
      } else {
        check('fuzz witness n=' + n + ' #' + cases, out.result.status === 'witness');
        check('fuzz witness count n=' + n + ' #' + cases,
          out.result.maxLegalTables === ora.maxCount,
          'solver=' + out.result.maxLegalTables + ' oracle=' + ora.maxCount);
      }
    }
  }
  console.log('  fuzz no-lock cases:', cases);
})();

/* ---------------- 3. 随机对拍（带锁） ---------------- */
(function fuzzLocks() {
  const rng = mulberry32(998877);
  let cases = 0, lockCases = 0;
  for (let n = 2; n <= 9; n++) {
    for (let c = 0; c < 120; c++) {
      const raw = randomPackage(rng, n, { banProb: 0.1 + rng() * 0.2 });
      const prep = Solver.preparePackage(raw);
      const edge = Solver.buildGraph(prep.pkg.players, prep.pkg.played, prep.pkg.blocked);
      // 从合法边里挑 0~2 张不共选手的锁
      const entries = [];
      const used = new Set();
      const edges = [];
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        if (edge[i][j]) edges.push([i, j]);
      }
      for (let attempt = 0; attempt < 6 && entries.length < 2; attempt++) {
        const [i, j] = edges[Math.floor(rng() * edges.length)] || [];
        if (i === undefined || used.has(i) || used.has(j)) continue;
        const e = edge[i][j];
        const o = e.orients[Math.floor(rng() * e.orients.length)];
        entries.push([prep.pkg.players[o.h].id, prep.pkg.players[o.a].id]);
        used.add(i); used.add(j);
        lockCases++;
      }
      // 偶尔插入一条坏锁
      if (rng() < 0.3) entries.push([n + 100, n + 101]);
      const out = Solver.solve(raw, entries);
      const ora = oracle(raw, entries);
      cases++;
      check('lock fuzz lockErrors agree #' + cases,
        out.lockErrors.length === ora.lockErrors.length,
        'solver=' + out.lockErrors.length + ' oracle=' + ora.lockErrors.length +
        ' entries=' + JSON.stringify(entries));
      const validLocks = entries.length - out.lockErrors.length;
      if (ora.best) {
        check('lock fuzz key match #' + cases,
          Solver.cmpLexKey(out.result.costs, ora.best) === 0,
          '\n solver=' + JSON.stringify(out.result.costs) +
          '\n oracle=' + JSON.stringify(ora.best) + ' entries=' + JSON.stringify(entries));
        // 合法锁必须原样出现在结果桌中
        out.result.tables.forEach(function (t) {
          if (t.locked) {
            const match = out.result.validLocks.some(function (l) {
              return l.homeId === t.homeId && l.awayId === t.awayId;
            });
            check('locked table preserved', match, JSON.stringify(t));
          }
        });
        check('lock fuzz locked count', out.result.tables.filter(function (t) { return t.locked; }).length === validLocks);
      } else {
        check('lock fuzz witness count #' + cases,
          out.result.status === 'witness' && out.result.maxLegalTables === ora.maxCount,
          'solver=' + out.result.status + '/' + out.result.maxLegalTables + ' oracle=' + ora.maxCount);
      }
    }
  }
  console.log('  fuzz lock cases:', cases, 'valid locks generated:', lockCases);
})();

/* ---------------- 4. 坏锁逐条报错 ---------------- */
(function testBadLocks() {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'club-round.json'), 'utf8'));
  const badEntries = [
    [99, 100],            // 不存在 → 坏
    [1, 1],               // 同一人 → 坏
    [1, 2],               // played 重赛 → 坏（不占用锁选手）
    [3, 6],               // blocked 禁配 → 坏（不占用锁选手）
    ['x', 2],             // 非整数 → 坏
    [1, 3],               // 合法锁，应保留
    [1, 4]                // 与上一条共用编号 1 → 重叠坏锁
  ];
  const out = Solver.solve(raw, badEntries);
  check('bad locks: 6 errors expected', out.lockErrors.length === 6,
    'got ' + out.lockErrors.length + ': ' + JSON.stringify(out.lockErrors.map(function (e) { return e.reason; })));
  const reasons = out.lockErrors.map(function (e) { return e.reason; }).join('|');
  check('bad lock reason unknown id', reasons.includes('不在选手名册'));
  check('bad lock reason same person', reasons.includes('同为编号 1'));
  check('bad lock reason played', reasons.includes('已有交手记录'));
  check('bad lock reason blocked', reasons.includes('禁配记录'));
  check('bad lock reason format', reasons.includes('格式错误'));
  check('bad lock reason overlap', reasons.includes('共用选手'));
  // 合法锁 [1,3] 应保留
  check('good lock preserved amid bad',
    out.result.validLocks.some(function (l) { return l.homeId === 1 && l.awayId === 3; }),
    JSON.stringify(out.result.validLocks));

  // 席位方向坏锁：两个只能坐主席的人锁成 [a,b]
  const seatRaw = {
    players: [
      { id: 1, score: 1, club: 'A', byes: 0, balance: 0, seats: ['主'] },
      { id: 2, score: 2, club: 'B', byes: 0, balance: 0, seats: ['主'] },
      { id: 3, score: 3, club: 'A', byes: 0, balance: 0, seats: ['主', '客'] },
      { id: 4, score: 4, club: 'B', byes: 0, balance: 0, seats: ['主', '客'] }
    ], played: [], blocked: [], locked: []
  };
  const out2 = Solver.solve(seatRaw, [[1, 2]]);
  check('seat-direction bad lock reported', out2.lockErrors.length === 1 &&
    out2.lockErrors[0].reason.includes('主客方向不合规'),
    JSON.stringify(out2.lockErrors));
  // 无锁时 1、2 互为对手也无合法方向 → 该边不存在；但 1 可与 3/4 配（1 主，对方客）
  const out3 = Solver.solve(seatRaw);
  check('seat-restricted package finds optimal', out3.result.status === 'optimal', out3.result.status);
  const p1Table = out3.result.tables.find(function (t) { return t.homeId === 1 || t.awayId === 1; });
  check('seat-only-home player must be home', p1Table && p1Table.homeId === 1, JSON.stringify(p1Table));
})();

/* ---------------- 5. 无解见证 ---------------- */
(function testWitness() {
  // 4 人：只允许 (1,2) 一桌（其余对全部禁掉 / 席位封死）
  const raw = {
    players: [
      { id: 1, score: 10, club: 'A', byes: 0, balance: 0, seats: ['主', '客'] },
      { id: 2, score: 9, club: 'A', byes: 0, balance: 0, seats: ['主', '客'] },
      { id: 3, score: 8, club: 'B', byes: 0, balance: 0, seats: ['主', '客'] },
      { id: 4, score: 7, club: 'B', byes: 0, balance: 0, seats: ['主', '客'] }
    ],
    played: [[1, 3], [1, 4], [2, 3], [2, 4], [3, 4]],
    blocked: [], locked: []
  };
  const out = Solver.solve(raw);
  check('witness status', out.result.status === 'witness', out.result.status);
  check('witness max tables = 1', out.result.maxLegalTables === 1, String(out.result.maxLegalTables));
  check('witness keeps (1,2)', out.result.tables.length === 1 &&
    ((out.result.tables[0].homeId === 1 && out.result.tables[0].awayId === 2) ||
     (out.result.tables[0].homeId === 2 && out.result.tables[0].awayId === 1)),
    JSON.stringify(out.result.tables));
  check('witness leftovers', deepEq(out.result.leftoverIds.sort(), [3, 4]),
    JSON.stringify(out.result.leftoverIds));
  check('witness official flag false', out.result.official === false);

  // 锁桌保留 + 锁后无解：锁 (1,2)，剩余 (3,4) 被禁 → 见证只有锁桌 1 张
  const out2 = Solver.solve(raw, [[1, 2]]);
  check('witness with lock count 1', out2.result.status === 'witness' &&
    out2.result.maxLegalTables === 1 && out2.result.tables[0].locked === true,
    JSON.stringify(out2.result.result || out2.result));
})();

/* ---------------- 6. n=24 性能与极端用例 ---------------- */
(function perf() {
  if (process.env.SKIP_PERF) { console.log('  perf section skipped (SKIP_PERF)'); return; }
  const rng = mulberry32(424242);
  let maxMs = 0, maxCase = null;
  const N = 24;
  for (let c = 0; c < 40; c++) {
    const raw = randomPackage(rng, N, { banProb: rng() * 0.3, clustered: rng() < 0.5 });
    const t0 = process.hrtime.bigint();
    const out = Solver.solve(raw);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (ms > maxMs) { maxMs = ms; maxCase = { c: c, status: out.result.status, nodes: out.result.searchStats.nodes }; }
    check('perf case ' + c + ' under 8s', ms < 8000, ms.toFixed(1) + 'ms');
  }
  console.log('  n=24 random 40 cases max ms =', maxMs.toFixed(2), JSON.stringify(maxCase));

  // 极端稠密：全员完全相同 → 代价全部常数，靠编号序列破平
  const identical = {
    players: Array.from({ length: N }, function (_, i) {
      return { id: i + 1, score: 50, club: '同', byes: 0, balance: 0, seats: ['主', '客'] };
    }), played: [], blocked: [], locked: []
  };
  const t0 = process.hrtime.bigint();
  const out = Solver.solve(identical);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const seq = out.result.costs.seq;
  const expectSeq = [0];
  for (let i = 1; i <= N; i += 2) expectSeq.push(i, i + 1, i); // (1,2,1)(3,4,3)...
  check('identical dense canonical optimum', deepEq(seq, expectSeq),
    'seq=' + JSON.stringify(seq) + ' ms=' + ms.toFixed(1));
  check('identical dense under 8s', ms < 8000, ms.toFixed(1) + 'ms');
  console.log('  identical dense ms =', ms.toFixed(2), 'nodes =', out.result.searchStats.nodes);

  // 24 人带 2 张锁的随机性能
  let maxLockMs = 0;
  for (let c = 0; c < 20; c++) {
    const raw = randomPackage(rng, N, { banProb: rng() * 0.2 });
    const prep = Solver.preparePackage(raw);
    const edge = Solver.buildGraph(prep.pkg.players, prep.pkg.played, prep.pkg.blocked);
    const entries = [];
    const used = new Set();
    const allEdges = [];
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) if (edge[i][j]) allEdges.push([i, j]);
    for (let a = 0; a < 20 && entries.length < 2; a++) {
      const [i, j] = allEdges[Math.floor(rng() * allEdges.length)] || [];
      if (i === undefined || used.has(i) || used.has(j)) continue;
      const o = edge[i][j].orients[0];
      entries.push([prep.pkg.players[o.h].id, prep.pkg.players[o.a].id]);
      used.add(i); used.add(j);
    }
    const t1 = process.hrtime.bigint();
    Solver.solve(raw, entries);
    const lms = Number(process.hrtime.bigint() - t1) / 1e6;
    if (lms > maxLockMs) maxLockMs = lms;
    check('perf lock case ' + c + ' under 8s', lms < 8000, lms.toFixed(1) + 'ms');
  }
  console.log('  n=24 locked 20 cases max ms =', maxLockMs.toFixed(2));
})();

/* ---------------- 7. 包校验 ---------------- */
(function testValidation() {
  check('too many players rejected',
    Solver.preparePackage({ players: Array.from({ length: 25 }, (_, i) => ({
      id: i + 1, score: 1, club: 'A', byes: 0, balance: 0, seats: ['主', '客']
    })) }).ok === false);
  check('bad score rejected', Solver.preparePackage({ players: [
    { id: 1, score: 99999, club: 'A', byes: 0, balance: 0, seats: ['主', '客'] }] }).ok === false);
  check('duplicate id rejected', Solver.preparePackage({ players: [
    { id: 1, score: 1, club: 'A', byes: 0, balance: 0, seats: ['主', '客'] },
    { id: 1, score: 2, club: 'B', byes: 0, balance: 0, seats: ['主', '客'] }] }).ok === false);
  check('not json object rejected', Solver.preparePackage(null).ok === false);
  const one = Solver.solve({ players: [
    { id: 7, score: 5, club: 'X', byes: 2, balance: -1, seats: ['主', '客'] }],
    played: [], blocked: [], locked: [] });
  check('single player bye', one.result.status === 'optimal' && one.result.byeId === 7 &&
    one.result.costs.c1 === 2 && one.result.costs.c4 === 1 /* |-1| */,
    JSON.stringify(one.result.costs));
})();

console.log('\n================ 测试结果 ================');
console.log('PASS:', pass, ' FAIL:', fail);
if (fail) { console.error('失败用例:\n - ' + failures.join('\n - ')); process.exit(1); }
console.log('全部通过 ✅');
