/* 性能与规模测试：node tests/perf.test.js
 * 满额：1 万选手、12 万场、2000 勘误；验证增量勘误 2 秒内可查。 */
'use strict';
const E = require('../src/engine.js');

function mulberry(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildDataset(nPlayers, nMatches, nEdits, seed) {
  const rand = mulberry(seed);
  const players = [];
  for (let p = 1; p <= nPlayers; p++)
    players.push([p, Math.floor(rand() * 400) - 200]);
  const expTable = [[-400, 0], [-200, 1500], [0, 5000], [200, 8500], [400, 10000]];

  // 估算轮数：每轮约 nPlayers/2 人参赛（1v1 为主，混排多人队）
  const matches = [];
  let mid = 1, round = 1, placed = 0;
  const perRound = Math.max(4, Math.floor(nPlayers / 2));
  while (matches.length < nMatches) {
    const pool = [];
    for (let i = 1; i <= nPlayers; i++) pool.push(i);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    let k = 0;
    while (k < pool.length - 1 && matches.length < nMatches && placed < perRound) {
      const teamSize = 1 + Math.floor(rand() * 3); // 1..3（留余量，样本含 1..4）
      if (k + 2 * teamSize > pool.length) break;
      const a = pool.slice(k, k + teamSize);
      const b = pool.slice(k + teamSize, k + 2 * teamSize);
      k += 2 * teamSize;
      matches.push({
        id: mid++, round, a, b,
        result: ['W', 'D', 'L'][Math.floor(rand() * 3)],
        factor: Math.floor(rand() * 20),
      });
      placed++;
    }
    round++;
    placed = 0;
  }

  const edits = [];
  for (let i = 0; i < nEdits; i++) {
    const target = matches[Math.floor(rand() * matches.length)];
    const edit = { id: target.id };
    if (rand() < 0.6) edit.result = ['W', 'D', 'L'][Math.floor(rand() * 3)];
    else edit.active = rand() < 0.5;
    edits.push(edit);
  }
  return { players, expectation: expTable, matches, edits };
}

async function main() {
  const mb = () => Math.round(process.memoryUsage().heapUsed / 1048576);
  const N = process.argv.includes('--full')
    ? { p: 10000, m: 120000, e: 2000 }
    : { p: 2000, m: 20000, e: 300 };

  console.log(`规模：选手 ${N.p} / 比赛 ${N.m} / 勘误 ${N.e}`);
  const data = buildDataset(N.p, N.m, N.e, 42);
  console.log('数据集生成完毕，起始堆 ' + mb() + ' MB');

  const t0 = Date.now();
  const eng = await E.createEngine(data, (msg, pct) => {
    if (pct % 25 === 0) process.stdout.write(`\r  ${msg} ${pct}%`);
  });
  const buildMs = Date.now() - t0;
  console.log(`\n导入+基线+${N.e}条勘误增量应用：${buildMs} ms，堆 ${mb()} MB`);
  console.log('版本数', eng.versions.length, '轮数', eng.rounds.length);

  // 单条勘误增量延迟（满额赛季、小波及）
  const probe = data.matches[Math.floor(N.m * 0.2)];
  const t1 = Date.now();
  const v = await E.applyEdit(eng, { id: probe.id, result: 'L' });
  const editMs = Date.now() - t1;
  console.log(`\n单条勘误应用：${editMs} ms（重算 ${v.dirty.length} 场，` +
    `波及轮 ${v.roundDiffs.length}）`);
  console.log('  期望 < 2000 ms（小波及 ≤100 场）：', editMs < 2000 ? '达标' : '未达标');

  // 查询延迟
  const t2 = Date.now();
  const ledger = E.getPlayerLedger(eng, 1);
  const qMs = Date.now() - t2;
  console.log(`\n选手台账查询：${qMs} ms（${ledger.rows.length} 条出场）`);

  const t3 = Date.now();
  E.getRatings(eng);
  console.log(`全员季末评分查询：${Date.now() - t3} ms`);

  const t4 = Date.now();
  await E.checkout(eng, Math.floor(eng.versions.length / 2));
  const coMs = Date.now() - t4;
  console.log(`切到中间旧版本：${coMs} ms`);
  await E.checkoutHead(eng);

  const t5 = Date.now();
  await E.compareVersions(eng, 0, eng.versions.length - 1);
  console.log(`首尾版本对照：${Date.now() - t5} ms`);

  // 增量正确性：与全量重算比对
  const fullOv = new Map();
  for (let i = 1; i < eng.versions.length; i++)
    for (const [mi, entry] of eng.versions[i].ovDelta) fullOv.set(mi, entry);
  const ref = E.fullRecompute(eng, fullOv);
  let mismatch = 0;
  for (let i = 0; i < N.p; i++) if (eng.headMat[i] !== ref.mat[i]) mismatch++;
  console.log('\n增量 vs 全量重算不一致选手数：', mismatch);
  console.log('峰值堆占用约 ' + mb() + ' MB');

  if (mismatch !== 0) process.exit(1);
  if (process.argv.includes('--full') && editMs >= 2000) {
    console.log('性能未达 2 秒目标');
    process.exit(2);
  }
  console.log('\n性能测试通过');
}

main().catch(err => { console.error(err); process.exit(1); });
