/* Node 测试：node tests/engine.test.js */
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const E = require('../src/engine.js');

let passed = 0;
function ok() { passed++; }

async function main() {
  /* ---------- 1. 银行家舍入 ---------- */
  console.log('银行家舍入（半数到偶数）');
  const r = (n, d) => E.roundHalfEven(E.fr(n, d));
  assert.strictEqual(r(5, 2), 2);    // 2.5 -> 2
  assert.strictEqual(r(7, 2), 4);    // 3.5 -> 4
  assert.strictEqual(r(-5, 2), -2);  // -2.5 -> -2
  assert.strictEqual(r(-7, 2), -4);  // -3.5 -> -4
  assert.strictEqual(r(6, 2), 3);
  assert.strictEqual(r(1, 3), 0);
  assert.strictEqual(r(2, 3), 1);
  assert.strictEqual(r(-1, 3), 0);
  assert.strictEqual(r(0, 1), 0);
  ok(); console.log('  ✓ roundHalfEven');

  /* ---------- 2. 预期表插值与钳位 ---------- */
  console.log('预期表线性插值 / 钳位');
  const pts = [{ x: -200n, e: 0n }, { x: 0n, e: 5000n }, { x: 200n, e: 10000n }];
  const expAt = (n, d) => E.frToDecimal(E.expectedFrac(pts, E.fr(n, d)), 6);
  assert.strictEqual(expAt(0, 1), '0.5');
  assert.strictEqual(expAt(100, 1), '0.75');
  assert.strictEqual(expAt(-100, 1), '0.25');
  assert.strictEqual(expAt(50, 1), '0.625');
  assert.strictEqual(expAt(-300, 1), '0');
  assert.strictEqual(expAt(300, 1), '1');
  assert.strictEqual(expAt(-200, 1), '0');
  assert.strictEqual(expAt(200, 1), '1');
  ok(); console.log('  ✓ expectedFrac');

  /* ---------- 3. 样本手算 ---------- */
  console.log('样本全流程手算');
  const sample = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'samples', 'rating-restatement.json'), 'utf8'));
  const eng = await E.createEngine(sample);
  const P = [1, 2, 3, 4, 5, 6];
  const ends = () => P.map(pid => E.getPlayerLedger(eng, pid).endRating);

  // === v0 基线手算 ===
  // 场11: 甲均(100+102)/2=101, 乙均=100, 均差1 => exp=0.5025
  //   W,f9: (1-.5025)*9=4.4775 -> 4；|4|/2=2 余0 => 1:+2,2:+2,3:-2,4:-2
  // 场12: 1=100 vs 5=110, 均差-10 => exp=0.475；D,f12: (0.5-.475)*12=0.3 -> 0
  // 场13(r2): 3=98 vs 6=110, 均差-12 => exp=0.47；L,f16: -.47*16=-7.52 -> -8
  const v0Ends = [102, 104, 90, 98, 110, 118];
  await E.checkout(eng, 0);
  assert.deepStrictEqual(ends(), v0Ends);

  const mv11 = E.getMatchView(eng, eng.idToIndex.get(11));
  assert.strictEqual(E.frToDecimal(mv11.res.exp, 4), '0.5025');
  assert.strictEqual(mv11.res.delta, 4);
  assert.deepStrictEqual([...mv11.res.parts.values()], [2, 2, -2, -2]);
  const mv12 = E.getMatchView(eng, eng.idToIndex.get(12));
  assert.strictEqual(E.frToDecimal(mv12.res.exp, 4), '0.475');
  assert.strictEqual(mv12.res.delta, 0);
  const mv13 = E.getMatchView(eng, eng.idToIndex.get(13));
  assert.strictEqual(E.frToDecimal(mv13.res.exp, 4), '0.47');
  assert.strictEqual(mv13.res.delta, -8);
  assert.deepStrictEqual([...mv13.res.parts.values()], [-8, 8]);
  ok(); console.log('  ✓ 基线结算与预期值');

  // === v1：场11 改 L ===
  // delta=(0-.5025)*9=-4.5225 -> -5；|-5|/2=2 余1 => 编号小者多1
  //   1:-3,2:-2, 3:+3,4:+2
  // r2 场13 重算：3 轮首=103(=98+5)、6 轮首=110，均差-7 => exp=0.4825
  //   L: -.4825*16=-7.72 -> -8，与旧 delta 相同，r2 无新增评分差
  await E.checkoutHead(eng);
  assert.strictEqual(eng.versions.length, 2);
  assert.deepStrictEqual(ends(), [97, 100, 95, 102, 110, 118]);

  const v11 = E.getMatchView(eng, eng.idToIndex.get(11));
  assert.strictEqual(v11.res.delta, -5);
  assert.deepStrictEqual([...v11.res.parts.values()], [-3, -2, 3, 2]);
  const v13 = E.getMatchView(eng, eng.idToIndex.get(13));
  assert.strictEqual(E.frToDecimal(v13.res.exp, 4), '0.4825');
  assert.strictEqual(v13.res.delta, -8);

  const rep = eng.versions[1];
  assert.deepStrictEqual(rep.dirty.map(mi => eng.matches[mi].id), [11, 13]);
  const r1 = rep.roundDiffs.find(x => x.round === 1);
  const r2 = rep.roundDiffs.find(x => x.round === 2);
  assert.deepStrictEqual(new Map(r1.end),
    new Map([[1, -5], [2, -4], [3, 5], [4, 4]]));
  assert.deepStrictEqual(new Map(r2.start),
    new Map([[1, -5], [2, -4], [3, 5], [4, 4]]));
  // r2 场13 新旧 delta 相同 => 轮末差与轮首一致
  assert.deepStrictEqual(new Map(r2.end),
    new Map([[1, -5], [2, -4], [3, 5], [4, 4]]));
  assert.deepStrictEqual(rep.ratingDiff,
    new Map([[1, -5], [2, -4], [3, 5], [4, 4]]));
  ok(); console.log('  ✓ 勘误增量、支线不传播、逐轮分差');

  const led3 = E.getPlayerLedger(eng, 3);
  assert.strictEqual(led3.startRating, 100);
  assert.deepStrictEqual(
    led3.rows.map(x => [x.round, x.mid, x.roundStart, x.delta, x.roundEnd]),
    [[1, 11, 100, 3, 103], [2, 13, 103, -8, 95]]);
  ok(); console.log('  ✓ 选手轮首/轮末台账');

  await E.checkout(eng, 0);
  assert.deepStrictEqual(ends(), v0Ends);
  assert.strictEqual(E.getMatchView(eng, eng.idToIndex.get(11)).eff.result, 'W');
  await E.checkoutHead(eng);
  assert.deepStrictEqual(ends(), [97, 100, 95, 102, 110, 118]);
  ok(); console.log('  ✓ 旧版本切回 / 回到 HEAD');

  const cmp = await E.compareVersions(eng, 0, 1);
  assert.deepStrictEqual(cmp.changedMatches.map(c => c.mid), [11]);
  assert.deepStrictEqual(cmp.ratingChanges,
    [{ pid: 1, diff: -5 }, { pid: 2, diff: -4 }, { pid: 3, diff: 5 },
     { pid: 4, diff: 4 }]);
  ok(); console.log('  ✓ 版本对照');

  /* ---------- 4. 删除与恢复 ---------- */
  console.log('删除 / 恢复比赛');
  const eng2 = await E.createEngine(sample);
  await E.applyEdit(eng2, { id: 11, active: false });
  let led = E.getPlayerLedger(eng2, 3);
  assert.strictEqual(led.rows[0].eff.active, false);
  assert.strictEqual(led.rows[0].delta, 0);
  // 删除11后 r2：3=100 vs 6=110，均差-10 => exp=.475，L: -.475*16=-7.6 -> -8
  assert.strictEqual(led.rows[1].delta, -8);
  assert.strictEqual(led.endRating, 92); // 100-8
  assert.deepStrictEqual(eng2.versions[1].dirty.map(mi => eng2.matches[mi].id), [11, 13]);

  // 恢复仅置 active=true，result 维持删除前的勘误值 L（规则：未给字段不变）
  await E.applyEdit(eng2, { id: 11, active: true });
  assert.strictEqual(E.getMatchView(eng2, eng2.idToIndex.get(11)).eff.result, 'L');
  assert.strictEqual(E.getMatchView(eng2, eng2.idToIndex.get(11)).eff.active, true);
  // 此时与直接「改成 L」的 v1 同分
  assert.deepStrictEqual(P.map(pid =>
    E.getPlayerLedger(eng2, pid).endRating), [97, 100, 95, 102, 110, 118]);

  // 同时恢复 result 与 active 才回到基线 → TOMB 归并
  await E.applyEdit(eng2, { id: 11, result: 'W', active: true });
  assert.deepStrictEqual(P.map(pid =>
    E.getPlayerLedger(eng2, pid).endRating), v0Ends);
  assert.strictEqual(eng2.headOv.get(eng2.idToIndex.get(11)), E.TOMB);
  ok(); console.log('  ✓ 删除、恢复与 TOMB 归并');

  /* ---------- 5. 余分分配（多人队） ---------- */
  console.log('转移余分给编号较小者');
  const data3 = {
    players: [[1, 100], [2, 100], [3, 100], [7, 100], [8, 100], [9, 100]],
    expectation: [[-1000, 0], [0, 5000], [1000, 10000]],
    matches: [{
      id: 1, round: 1, a: [3, 2, 1], b: [9, 8, 7],
      result: 'W', factor: 7,
    }],
  };
  const eng3 = await E.createEngine(data3);
  // 均差 0 => exp .5 => delta = .5*7 = 3.5 -> 4（半数到偶）
  const v = E.getMatchView(eng3, 0);
  assert.strictEqual(v.res.delta, 4);
  // |4|/3=1 余1：甲排序[1,2,3]余分给1；乙排序[7,8,9]余分给7
  assert.strictEqual(v.res.parts.get(1), 2);
  assert.strictEqual(v.res.parts.get(2), 1);
  assert.strictEqual(v.res.parts.get(3), 1);
  assert.strictEqual(v.res.parts.get(7), -2);
  assert.strictEqual(v.res.parts.get(8), -1);
  assert.strictEqual(v.res.parts.get(9), -1);
  ok(); console.log('  ✓ 余分分配');

  /* ---------- 6. 同轮冻结 ---------- */
  console.log('同轮冻结 + 轮末一次提交');
  const data4 = {
    players: [[1, 100], [2, 100], [3, 100], [4, 100]],
    expectation: [[-1000, 0], [0, 5000], [1000, 10000]],
    matches: [
      { id: 1, round: 1, a: [1], b: [2], result: 'W', factor: 10 },
      { id: 2, round: 1, a: [1], b: [3], result: 'W', factor: 10 },
      { id: 3, round: 1, a: [4], b: [2], result: 'L', factor: 10 },
    ],
  };
  const eng4 = await E.createEngine(data4);
  // 基线：场1(1+5,2-5)、场2(1+5,3-5)、场3 L(4-5,2+5)，同轮都读轮首100
  const e1 = E.getPlayerLedger(eng4, 1);
  assert.deepStrictEqual(e1.rows.map(x => x.delta), [5, 5]);
  assert.strictEqual(e1.rows[1].roundStart, 100);   // 同轮轮首冻结
  assert.strictEqual(E.getPlayerLedger(eng4, 2).endRating, 100); // -5+5
  assert.strictEqual(E.getPlayerLedger(eng4, 3).endRating, 95);
  assert.strictEqual(E.getPlayerLedger(eng4, 4).endRating, 95);
  await E.applyEdit(eng4, { id: 1, result: 'L' });
  // 同轮冻结：场2、场3 不重算，只有场1
  assert.deepStrictEqual(eng4.versions[1].dirty.map(mi => eng4.matches[mi].id), [1]);
  assert.strictEqual(E.getPlayerLedger(eng4, 1).endRating, 100); // -5+5
  assert.strictEqual(E.getPlayerLedger(eng4, 2).endRating, 110); // +5+5
  assert.strictEqual(E.getPlayerLedger(eng4, 3).endRating, 95);  // 未受影响
  assert.strictEqual(E.getPlayerLedger(eng4, 4).endRating, 95);
  ok(); console.log('  ✓ 同轮冻结');

  /* ---------- 7. factor=0 与负起始分 ---------- */
  const data5 = {
    players: [[1, -50], [2, 7]],
    expectation: [[-10, 100], [10, 900]],
    matches: [{ id: 1, round: 1, a: [1], b: [2], result: 'W', factor: 0 }],
  };
  const eng5 = await E.createEngine(data5);
  assert.strictEqual(E.getMatchView(eng5, 0).res.delta, 0);
  assert.strictEqual(E.getPlayerLedger(eng5, 1).endRating, -50);
  ok(); console.log('  ✓ factor=0 / 负起始分');

  /* ---------- 8. 校验失败 ---------- */
  const bad = [
    [{ players: [], expectation: [[0, 5000]], matches: [] }, 'players 非空'],
    [{ players: [[1, 0], [2, 0], [3, 0]], expectation: [[0, 5000]],
      matches: [{ id: 1, round: 1, a: [1, 1], b: [2, 3], result: 'W', factor: 1 }] }, '队内重复'],
    [{ players: [[1, 0], [2, 0]], expectation: [[0, 5000]],
      matches: [{ id: 1, round: 1, a: [1], b: [1], result: 'W', factor: 1 }] }, '跨队重复'],
    [{ players: [[1, 0], [2, 0], [3, 0]], expectation: [[0, 5000]],
      matches: [{ id: 1, round: 1, a: [1], b: [2, 3], result: 'W', factor: 1 }] }, '人数不等'],
    [{ players: [[1, 0], [2, 0]], expectation: [[0, 5000], [0, 6000]],
      matches: [] }, '横坐标严格递增'],
    [{ players: [[1, 0], [2, 0]], expectation: [[0, 5000]],
      matches: [{ id: 1, round: 1, a: [1], b: [2], result: 'X', factor: 1 }] }, 'result 枚举'],
  ];
  for (const [d, label] of bad) {
    let threw = false;
    try { await E.createEngine(d); } catch (e) { threw = true; }
    assert.ok(threw, '应拒绝：' + label);
  }
  ok(); console.log('  ✓ 导入校验');

  /* ---------- 9. 模糊测试：增量 vs 全量重算 ---------- */
  console.log('模糊测试（随机赛季，增量结果 == 全量重算）');
  const rand = mulberry(20261201);
  for (let trial = 0; trial < 12; trial++) {
    const nPlayers = 8 + Math.floor(rand() * 40);
    const nRounds = 4 + Math.floor(rand() * 12);
    const players = [];
    for (let p = 1; p <= nPlayers; p++)
      players.push([p, Math.floor(rand() * 400) - 200]);
    const expTable = [[-400, 0], [-200, 1500], [0, 5000], [200, 8500], [400, 10000]];
    const matches = [];
    let mid = 1;
    for (let rnd = 1; rnd <= nRounds; rnd++) {
      const pool = shuffle([...Array(nPlayers).keys()].map(i => i + 1), rand);
      const teamSize = 1 + Math.floor(rand() * 3);
      let k = 0;
      while (k + 2 * teamSize <= pool.length) {
        const a = pool.slice(k, k + teamSize);
        const b = pool.slice(k + teamSize, k + 2 * teamSize);
        k += 2 * teamSize;
        matches.push({
          id: mid++, round: rnd, a, b,
          result: ['W', 'D', 'L'][Math.floor(rand() * 3)],
          factor: Math.floor(rand() * 20),
        });
      }
    }
    const e = await E.createEngine({ players, expectation: expTable, matches, edits: [] });

    const nEdits = 5 + Math.floor(rand() * 15);
    for (let k = 0; k < nEdits; k++) {
      const target = matches[Math.floor(rand() * matches.length)];
      const edit = { id: target.id };
      if (rand() < 0.55) edit.result = ['W', 'D', 'L'][Math.floor(rand() * 3)];
      else edit.active = rand() < 0.5;
      await E.applyEdit(e, edit);

      const fullOv = new Map();
      for (let v = 1; v < e.versions.length; v++)
        for (const [mi, entry] of e.versions[v].ovDelta) fullOv.set(mi, entry);
      const ref = E.fullRecompute(e, fullOv);
      for (let i = 0; i < nPlayers; i++)
        assert.strictEqual(e.headMat[i], ref.mat[i],
          `trial ${trial} edit ${k}: 选手 ${e.playerIds[i]} 季末分不一致`);
      for (const [mi, res] of e.headDetail)
        for (const [pid, d] of res.parts)
          assert.strictEqual(d, ref.detail[mi].parts.get(pid),
            `trial ${trial} edit ${k}: 场 ${e.matches[mi].id} 选手 ${pid} delta 不一致`);
    }

    const probe = 1 + Math.floor(rand() * (e.versions.length - 1));
    await E.checkout(e, probe);
    const ovAt = new Map();
    for (let v = 1; v <= probe; v++)
      for (const [mi, entry] of e.versions[v].ovDelta) ovAt.set(mi, entry);
    const ref2 = E.fullRecompute(e, ovAt);
    for (let i = 0; i < nPlayers; i++)
      assert.strictEqual(e.viewMat[i], ref2.mat[i], 'checkout 旧版本评分不一致');
    await E.checkoutHead(e);
  }
  ok(); console.log('  ✓ 12 组随机赛季全部一致');

  console.log('\n全部通过：' + passed + ' 项');
}

function mulberry(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle(arr, rand) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

main().catch(err => { console.error(err); process.exit(1); });
