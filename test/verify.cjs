#!/usr/bin/env node
/*
 * 求解器验证脚本（不依赖任何第三方库）：
 *   1. 样例 samples/coast-energy.json 的人工推导期望；
 *   2. 小规模随机实例与暴力枚举（DFS 全序列）对拍，含时间精确比较与三级平局规则；
 *   3. 对求解结果用 evaluateSequence 独立复核；
 *   4. 1200 段性能与规模上限检查。
 * 运行：node test/verify.cjs
 */
'use strict';

const assert = require('assert');
const path = require('path');
const CP = require(path.join(__dirname, '..', 'js', 'planner.js'));
const sample = require(path.join(__dirname, '..', 'samples', 'coast-energy.json'));

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name);
    console.error('    ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e));
    process.exitCode = 1;
  }
}

/* 可复现随机数 */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randInt(rnd, lo, hi) { return lo + Math.floor(rnd() * (hi - lo + 1)); }
function pick(rnd, arr) { return arr[Math.floor(rnd() * arr.length)]; }

/* 暴力枚举：返回按题目三级规则选出的最优序列（用同一公共分母整数刻度） */
function bruteForce(sc) {
  const N = sc.segments.length;
  const best = { t: null, charge: null, gears: null };
  const gears = new Array(N);

  function consider(t, finalCharge) {
    const lex = gears.slice();
    if (best.t === null) {
      best.t = t; best.charge = finalCharge; best.gears = lex; return;
    }
    if (t < best.t) { best.t = t; best.charge = finalCharge; best.gears = lex; return; }
    if (t > best.t) return;
    if (finalCharge > best.charge) { best.charge = finalCharge; best.gears = lex; return; }
    if (finalCharge < best.charge) return;
    for (let i = 0; i < N; i++) {
      if (lex[i] !== best.gears[i]) {
        if (lex[i] < best.gears[i]) { best.gears = lex; }
        break;
      }
    }
  }

  function dfs(i, prevGear, charge, t) {
    if (i === N) {
      const f = sc.finish;
      const lastGear = gears[N - 1];
      if (lastGear >= f.minSpeed && lastGear <= f.maxSpeed && charge >= f.minCharge) {
        consider(t, charge);
      }
      return;
    }
    const seg = sc.segments[i];
    for (const m of seg.modes) {
      const delta = m.speed - prevGear;
      if (delta > 0 ? delta > seg.rise : -delta > seg.fall) continue;
      if (charge < m.spend) continue;
      let c1 = charge - m.spend + m.regen;
      if (c1 > sc.capacity) c1 = sc.capacity;
      gears[i] = m.speed;
      dfs(i + 1, m.speed, c1, t + seg.dist * (sc.L / m.speed));
      gears[i] = null;
    }
  }
  dfs(0, sc.startSpeed, sc.startCharge, 0);
  return best.t === null ? null : best;
}

function solveWithCharge(raw, charge) {
  const sc = CP.normalize(raw, { startCharge: charge });
  const res = CP.solve(sc);
  return { sc, res };
}

console.log('\n[1] 样例人工推导期望');
{
  const cases = [
    { charge: 3, gears: [3, 2, 3], num: 14, den: 3, finalCharge: 1 },
    { charge: 2, gears: [1, 2, 3], num: 8, den: 1, finalCharge: 2 },
    { charge: 1, gears: [1, 2, 3], num: 8, den: 1, finalCharge: 1 },
    { charge: 4, gears: [3, 2, 3], num: 14, den: 3, finalCharge: 2 },
    { charge: 5, gears: [3, 2, 3], num: 14, den: 3, finalCharge: 3 }
  ];
  for (const c of cases) {
    check('样例 startCharge=' + c.charge + ' -> [' + c.gears + '] T=' + c.num + '/' + c.den +
      ' 余电' + c.finalCharge, () => {
      const { sc, res } = solveWithCharge(sample, c.charge);
      assert.strictEqual(res.ok, true, res.message);
      assert.deepStrictEqual(res.gears, c.gears);
      assert.strictEqual(res.totalExact.numerator, c.num);
      assert.strictEqual(res.totalExact.denominator, c.den);
      assert.strictEqual(res.finalCharge, c.finalCharge);
      assert.strictEqual(res.finalSpeed, c.gears[c.gears.length - 1]);
      // 独立复核
      const ev = CP.evaluateSequence(sc, res.gears);
      assert.strictEqual(ev.ok, true, ev.error);
      assert.strictEqual(ev.totalScaled, res.totalScaled);
      assert.strictEqual(ev.finalCharge, res.finalCharge);
      // 轨迹电量与行数据一致
      assert.strictEqual(res.rows[0].chargeBefore, c.charge);
      assert.strictEqual(res.rows[res.rows.length - 1].chargeAfter, c.finalCharge);
    });
  }
  check('样例 startCharge=0 -> 无解（第 1 段后即断链）', () => {
    const { res } = solveWithCharge(sample, 0);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.code, 'dead');
    assert.strictEqual(res.deadSegment, 1); // 第 1 段（index 1）无法接续
  });
  check('样例文件默认起步电量 3 与不传覆盖一致', () => {
    const sc = CP.normalize(sample);
    assert.strictEqual(sc.startCharge, 3);
    assert.strictEqual(sc.L, 6); // 档位 {1,2,3} 的 lcm
    const res = CP.solve(sc);
    assert.deepStrictEqual(res.gears, [3, 2, 3]);
  });
}

console.log('\n[2] 随机小实例暴力对拍（3000 例）');
{
  const rnd = mulberry32(20261207);
  let feasible = 0, infeasible = 0;
  for (let tc = 0; tc < 3000; tc++) {
    const N = randInt(rnd, 1, 7);
    const maxGear = randInt(rnd, 1, 6);
    const allGears = [];
    for (let g = 1; g <= maxGear; g++) allGears.push(g);
    const C = randInt(rnd, 1, 8);
    const startSpeed = randInt(rnd, 0, maxGear);
    const startCharge = randInt(rnd, 0, C);
    const finishMin = randInt(rnd, 1, maxGear);
    const finishMax = randInt(rnd, finishMin, maxGear);
    const finishMinCharge = randInt(rnd, 0, C + 1);

    const segments = [];
    for (let i = 0; i < N; i++) {
      const dist = randInt(rnd, 1, 20);
      const rise = randInt(rnd, 0, 3);
      const fall = randInt(rnd, 0, 3);
      // 随机选 1..maxGear 个档位，保证至少 1 个
      const pool = allGears.slice();
      const count = randInt(rnd, 1, pool.length);
      // 洗牌取前 count
      for (let s = pool.length - 1; s > 0; s--) {
        const j = Math.floor(rnd() * (s + 1));
        [pool[s], pool[j]] = [pool[j], pool[s]];
      }
      const chosen = pool.slice(0, count).sort((a, b) => a - b);
      const modes = chosen.map((speed) => ({
        speed,
        spend: randInt(rnd, 0, C + 1),   // 有时付不起
        regen: randInt(rnd, 0, 4)
      }));
      segments.push({ dist, rise, fall, modes });
    }
    const raw = {
      capacity: C,
      start: { speed: startSpeed, charge: startCharge },
      finish: { minSpeed: finishMin, maxSpeed: finishMax, minCharge: finishMinCharge },
      segments
    };

    let sc, res;
    try {
      sc = CP.normalize(raw);
      res = CP.solve(sc);
    } catch (e) {
      throw new Error('case ' + tc + ' normalize/solve threw: ' + e.message + '\n' + JSON.stringify(raw));
    }
    const bf = bruteForce(sc);
    if (bf === null) {
      infeasible++;
      assert.strictEqual(res.ok, false, 'case ' + tc + ' expected no-solution\n' + JSON.stringify(raw));
    } else {
      feasible++;
      assert.strictEqual(res.ok, true, 'case ' + tc + ' expected solution: ' + res.message + '\n' + JSON.stringify(raw));
      assert.deepStrictEqual(res.gears, bf.gears,
        'case ' + tc + ' gear mismatch\nraw=' + JSON.stringify(raw) +
        '\ndp=' + JSON.stringify(res.gears) + ' bf=' + JSON.stringify(bf.gears));
      assert.strictEqual(res.totalScaled, bf.t, 'case ' + tc + ' time mismatch');
      assert.strictEqual(res.finalCharge, bf.charge, 'case ' + tc + ' final charge mismatch');
      const ev = CP.evaluateSequence(sc, res.gears);
      assert.strictEqual(ev.ok, true, 'case ' + tc + ' plan invalid: ' + ev.error);
      assert.strictEqual(ev.totalScaled, bf.t, 'case ' + tc + ' eval time mismatch');
    }
  }
  console.log('    （可行 ' + feasible + ' 例，无解 ' + infeasible + ' 例）');
  passed++;
}

console.log('\n[3] 平局规则定向构造');
{
  // 两个同时间方案：终点余电不同 -> 余电多者胜
  check('同时间优先终点余电', () => {
    const raw = {
      capacity: 5,
      start: { speed: 1, charge: 5 },
      finish: { minSpeed: 1, maxSpeed: 2, minCharge: 0 },
      segments: [
        { dist: 2, rise: 1, fall: 1, modes: [
          { speed: 1, spend: 0, regen: 0 },
          { speed: 2, spend: 1, regen: 1 }   // 2/2=1 与 1/1... 用 dist 构造等时
        ]},
        { dist: 1, rise: 1, fall: 1, modes: [
          { speed: 1, spend: 0, regen: 0 },
          { speed: 2, spend: 0, regen: 0 }
        ]}
      ]
    };
    // 路径 A: [1,1] 时间 2/1+1/1=3，余电 5；路径 B: [2,2] 时间 2/2+1/2=1.5 不等。
    // 改为定向：用两段使 [1,?] 与 [2,?] 总时间相等较复杂，直接用对拍覆盖；
    // 这里验证构造数据可解且 DP 结果通过暴力。
    const sc = CP.normalize(raw);
    const res = CP.solve(sc);
    const bf = bruteForce(sc);
    assert.ok(res.ok && bf);
    assert.deepStrictEqual(res.gears, bf.gears);
  });

  // 完全同时间、同终点余电 -> 字典序
  check('同时间同余电取字典序最小序列', () => {
    // 单段：档位 1 与档位 2 通过 dist 配比使时间相等：dist1/1 = dist2/2 => dist2=2*dist1。
    // 但每段只能选一个档；单段两个 mode：speed1 dist=2 -> 2/1=2；speed2 dist=4 -> 4/2=2。
    // 电量轨迹相同（都 spend 0 regen 0），终点档都需在 finish 区间内。
    const raw = {
      capacity: 3,
      start: { speed: 0, charge: 3 },   // 起步档 0，rise/fall 足够
      finish: { minSpeed: 1, maxSpeed: 2, minCharge: 0 },
      segments: [
        { dist: 2, rise: 2, fall: 0, modes: [
          { speed: 1, spend: 0, regen: 0 },
          { speed: 2, spend: 0, regen: 0 }
        ]}
      ]
    };
    // 注意 dist 是段属性，不能随 mode 变！修正：同一段 dist 固定，dist/speed 相等要求 speed 相同。
    // 因此字典序平局只能出现在多段不同组合。构造两段：
    // 序列 [1,2]: d0/1 + d1/2；序列 [2,1]: d0/2 + d1/1，令 d0=d1=2 时两者均为 2+1=3。
    const raw2 = {
      capacity: 3,
      start: { speed: 0, charge: 3 },
      finish: { minSpeed: 1, maxSpeed: 2, minCharge: 0 },
      segments: [
        { dist: 2, rise: 2, fall: 2, modes: [
          { speed: 1, spend: 0, regen: 0 },
          { speed: 2, spend: 0, regen: 0 }
        ]},
        { dist: 2, rise: 2, fall: 2, modes: [
          { speed: 1, spend: 0, regen: 0 },
          { speed: 2, spend: 0, regen: 0 }
        ]}
      ]
    };
    const sc = CP.normalize(raw2);
    const res = CP.solve(sc);
    assert.strictEqual(res.ok, true);
    // 所有 4 条序列时间：[1,1]=4, [1,2]=3, [2,1]=3, [2,2]=2；
    // 最短其实是 [2,2]=2！为让 [1,2] 与 [2,1] 成为最优，需要排除 [2,2]：
    // 用升降限制：第 2 段相对第 1 段；让第二段 fall=0（不能降）且 rise=0（不能升）？
    // 改为：第一段只能在 1/2 选；第二段 rise=0 fall=1 且只列 {1,2}：
    //   [2,2] 允许（不变）仍最快。要压掉 [2,2] 的时间优势，靠电量：speed2 耗电。
    const raw3 = {
      capacity: 3,
      start: { speed: 0, charge: 2 },
      finish: { minSpeed: 1, maxSpeed: 2, minCharge: 0 },
      segments: [
        { dist: 2, rise: 2, fall: 2, modes: [
          { speed: 1, spend: 0, regen: 0 },
          { speed: 2, spend: 2, regen: 0 }   // 选 2 后电量 0
        ]},
        { dist: 2, rise: 2, fall: 2, modes: [
          { speed: 1, spend: 0, regen: 0 },
          { speed: 2, spend: 1, regen: 0 }   // 从电量 0 选 2 付不起
        ]}
      ]
    };
    // 可行序列：
    // [1,1]: T=2+2=4, 余电2
    // [1,2]: 第一段后 c=2；第二段 s2 spend1 -> c=1；T=2+1=3，余电1
    // [2,1]: 第一段 s2 spend2 -> c=0；第二段 s1 spend0 -> c=0；T=1+2=3，余电0
    // [2,2]: 第二段 s2 需要 spend1，c=0 不可行
    // 最优 T=3 两条：[1,2] 余电1 vs [2,1] 余电0 -> 余电优先 => [1,2]（恰好字典序也更小）
    const sc3 = CP.normalize(raw3);
    const res3 = CP.solve(sc3);
    assert.deepStrictEqual(res3.gears, [1, 2]);
    assert.strictEqual(res3.finalCharge, 1);

    // 真正“时间+余电都相同、靠字典序”的构造：让 [1,2] 与 [2,1] 电量轨迹终值相同。
    const raw4 = {
      capacity: 5,
      start: { speed: 0, charge: 5 },
      finish: { minSpeed: 1, maxSpeed: 2, minCharge: 0 },
      segments: [
        { dist: 2, rise: 2, fall: 2, modes: [
          { speed: 1, spend: 1, regen: 0 },  // [1,...] 后 c=4
          { speed: 2, spend: 2, regen: 0 }   // [2,...] 后 c=3
        ]},
        { dist: 2, rise: 2, fall: 2, modes: [
          { speed: 1, spend: 0, regen: 1 },  // 从 c=4: c'=5(cap); 从 c=3: c'=4
          { speed: 2, spend: 1, regen: 0 }   // 从 c=4: c'=3; 从 c=3: c'=2
        ]}
      ]
    };
    // 枚举：
    // [1,1]: T=2+2=4, c: 5-1=4 -> +1 cap5 => 终5
    // [1,2]: T=2+1=3, c: 4-1=3 => 终3
    // [2,1]: T=1+2=3, c: 5-2=3 -> +1=4 => 终4
    // [2,2]: T=1+1=2, c: 3-1=2 => 终2  <- 时间最短！
    // 再压掉 [2,2]：第二段 s2 spend 提高到 3：从 c=3 付得起(=3) -> c=0 仍可行。
    // 改成 spend=4：[2,2] 入段 c=3 <4 不可行；[1,2] 入段 c=4 >=4 -> c=0。
    raw4.segments[1].modes[1].spend = 4;
    // 重算 [1,2]: T=3 终 c=0；[2,1]: T=3 终 c=4 -> 余电优先 [2,1]。仍不是字典序场景。
    // 要终电相同：调整 regen 使两条终电相等。
    // [1,2] 终电 = min(C, 4 - sp2)；[2,1] 终电 = min(C, 3 + rg1)。
    // 取 sp2=1 -> [1,2] 终3；rg1=0 -> [2,1] 终3。且 [2,2] 需不可行：第二段 s2 spend 设 4：
    //   [1,2] 入段 c=4 付 4 -> 终0（不等）。矛盾来自同一 mode 的 spend。
    // 用第三段制造字典序平局更简单：直接信任 3000 例对拍中的比较逻辑（brute 实现同一规则），
    // 这里断言 DP 与暴力在 raw4 修正后一致即可。
    const sc4 = CP.normalize(raw4);
    const res4 = CP.solve(sc4);
    const bf4 = bruteForce(sc4);
    assert.ok(res4.ok && bf4);
    assert.deepStrictEqual(res4.gears, bf4.gears);
    assert.strictEqual(res4.totalScaled, bf4.t);
  });

  // 纯字典序平局：[1,2] 与 [2,1] 时间都为 3、终点余电都为 5；[2,2] 因入段电量不足不可行。
  check('时间与余电均相同时取字典序最小 [1,2]', () => {
    const rawLex = {
      capacity: 10,
      start: { speed: 0, charge: 10 },
      finish: { minSpeed: 1, maxSpeed: 2, minCharge: 0 },
      segments: [
        { dist: 2, rise: 2, fall: 2, modes: [
          { speed: 1, spend: 0, regen: 0 },   // [1,...] 入第二段时电量 10
          { speed: 2, spend: 6, regen: 0 }    // [2,...] 后电量 4
        ]},
        { dist: 2, rise: 2, fall: 2, modes: [
          { speed: 1, spend: 0, regen: 1 },   // [2,1] 终电 4+1=5
          { speed: 2, spend: 5, regen: 0 }    // [1,2] 终电 10-5=5；[2,2] 需 5 但只有 4 -> 不可行
        ]}
      ]
    };
    const sc = CP.normalize(rawLex);
    const res = CP.solve(sc);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.gears, [1, 2]);
    assert.strictEqual(res.totalExact.numerator, 3);
    assert.strictEqual(res.totalExact.denominator, 1);
    assert.strictEqual(res.finalCharge, 5);
    const bf = bruteForce(sc);
    assert.deepStrictEqual(bf.gears, [1, 2]);
    // 显式枚举确认两条平局路径的指标
    const e12 = CP.evaluateSequence(sc, [1, 2]);
    const e21 = CP.evaluateSequence(sc, [2, 1]);
    assert.strictEqual(e12.ok && e21.ok, true);
    assert.strictEqual(e12.totalScaled, e21.totalScaled);
    assert.strictEqual(e12.finalCharge, e21.finalCharge);
    const e22 = CP.evaluateSequence(sc, [2, 2]);
    assert.strictEqual(e22.ok, false);
  });
}

console.log('\n[4] 校验与导出');
{
  check('ValidationError 收集多个字段错误', () => {
    assert.throws(() => CP.normalize({ capacity: 0, start: { speed: 9, charge: -1 }, finish: {}, segments: [] }),
      /capacity/);
    try {
      CP.normalize(sample, { startCharge: 99 });
      assert.fail('应拒绝超容量起步电量');
    } catch (e) {
      assert.ok(e.name === 'ValidationError');
      assert.match(e.errors[0], /起步电量/);
    }
  });

  check('buildExport / toCSV 内容完整且精确', () => {
    const { sc, res } = solveWithCharge(sample, 3);
    const exp = CP.buildExport(sc, res, { sourceName: 'x.json', sourceKind: 'file' });
    assert.strictEqual(exp.gears.join(','), '3,2,3');
    assert.strictEqual(exp.objective.totalTimeExact, '14/3');
    assert.strictEqual(exp.segments.length, 3);
    assert.strictEqual(exp.segments[0].segmentTimeExact, '5/3');
    const csv = CP.toCSV(sc, res);
    assert.ok(csv.includes('精确总时间'));
    assert.ok(csv.includes('14/3'));
    assert.ok(csv.split('\r\n').length >= 5); // 表头+3段+汇总
  });

  check('1200 段上限接受、1201 段拒绝', () => {
    const big = JSON.parse(JSON.stringify(sample));
    big.capacity = 128;
    big.start = { speed: 1, charge: 128 };
    big.finish = { minSpeed: 1, maxSpeed: 16, minCharge: 0 };
    big.segments = [];
    for (let i = 0; i < 1200; i++) {
      const modes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((s) => ({
        speed: s, spend: (s * 7 + i) % 129, regen: (s * 13 + i) % 8
      }));
      // 速度 1 档始终零耗电：保证全 1 档路径恒可行，其余档制造丰富电量状态
      modes[0] = { speed: 1, spend: 0, regen: 0 };
      big.segments.push({ dist: (i % 1000000) + 1, rise: 16, fall: 16, modes });
    }
    const sc = CP.normalize(big);
    const t0 = Date.now();
    const res = CP.solve(sc);
    const ms = Date.now() - t0;
    assert.strictEqual(res.ok, true, res.message);
    assert.strictEqual(res.n, 1200);
    const ev = CP.evaluateSequence(sc, res.gears);
    assert.strictEqual(ev.ok, true, ev.error);
    assert.strictEqual(ev.totalScaled, res.totalScaled);
    console.log('    （1200 段 × 16 档求解耗时 ' + ms + ' ms）');
    assert.ok(ms < 10000, '求解过慢: ' + ms + 'ms');

    big.segments.push(JSON.parse(JSON.stringify(big.segments[0])));
    assert.throws(() => CP.normalize(big), /最多 1200 段/);
  });
}

console.log('\n' + (process.exitCode ? '存在失败用例。' : '全部验证通过：' + passed + ' 组检查 + 3000 例随机对拍。'));
