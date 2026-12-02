/*
 * 引擎正确性与性能测试（无依赖，直接 node test/engine.test.js）
 * 1) 样本验收值  2) 小规模随机配置与逐拍暴力对拍  3) 溢出指名
 * 4) 大数（±10^50）  5) 满额性能（重算 < 8s，查询 < 1s）
 */
'use strict';
const assert = require('assert');
const path = require('path');
const E = require(path.join(__dirname, '..', 'engine.js'));

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log('  ✓ ' + name);
}

// ---------- 1. 样本验收 ----------
console.log('样本验收:');
const sample = require(path.join(__dirname, '..', 'samples', 'festival-phases.json'));
{
  const cfg = E.validateConfig(sample);
  const model = E.buildModel(cfg);
  // 手算：合并后 R = {1,13,16,28,46,58} (mod 60)
  assert.strictEqual(model.L, 60n, 'L 应为 lcm(5,6,4)=60');
  assert.deepStrictEqual(model.R, [1n, 13n, 16n, 28n, 46n, 58n]);
  // 窗口 [-10,60)：周期命中 {-2,1,13,16,28,46,58}，[14,20) 停用去掉 16 → 6
  assert.strictEqual(model.countSync(-10n, 60n), 6n, '窗口同拍数应为 6');
  // 从 0 起第 0 次同拍 = 1
  assert.strictEqual(model.kth(0n), 1n, 'rank 0 应为拍 1');
  assert.strictEqual(model.kth(1n), 13n, 'rank 1 应为拍 13');
  // 负 rank：0 以下倒数第 1 个同拍 = -2
  assert.strictEqual(model.kth(-1n), -2n, 'rank -1 应为拍 -2');
  // 局部余数
  const lr = model.localResidues(1n);
  assert.deepStrictEqual(lr.map(x => x.residue), [0n, 3n, 1n]);
  ok('样本：合并表、窗口计数 6、rank 0 → 1、负 rank、局部余数', () => {});
}

// ---------- 2. 随机小规模对拍 ----------
console.log('随机对拍:');
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function bruteIsSync(cfg, t) {
  for (const d of cfg.devices) {
    const u = ((t - d.phase) % d.period + d.period) % d.period;
    if (!d.open.some(o => o === u)) return false;
  }
  for (const d of cfg.devices) {
    for (const [s, e] of d.blackouts) if (t >= s && t < e) return false;
  }
  for (const [s, e] of cfg.blackouts) if (t >= s && t < e) return false;
  return true;
}
const rnd = mulberry32(20261203);
const RANGE_LO = -400n, RANGE_HI = 400n; // 暴力覆盖范围须包住所有查询窗口
for (let trial = 0; trial < 300; trial++) {
  const nDev = 1 + Math.floor(rnd() * 5);
  const raw = { devices: [], blackouts: [] };
  for (let i = 0; i < nDev; i++) {
    const period = 2 + Math.floor(rnd() * 11); // 2..12
    const nOpen = Math.floor(rnd() * (period + 1)); // 可能为空集
    const open = [];
    for (let j = 0; j < nOpen; j++) open.push(Math.floor(rnd() * period));
    const dev = {
      id: 'd' + i,
      period: period,
      phase: String(Math.floor(rnd() * 81) - 40),
      open: open
    };
    if (rnd() < 0.4) {
      dev.blackouts = [];
      const nb = 1 + Math.floor(rnd() * 3);
      for (let j = 0; j < nb; j++) {
        const s = Math.floor(rnd() * 200) - 100;
        dev.blackouts.push([String(s), String(s + 1 + Math.floor(rnd() * 20))]);
      }
    }
    raw.devices.push(dev);
  }
  const ngb = Math.floor(rnd() * 4);
  for (let j = 0; j < ngb; j++) {
    const s = Math.floor(rnd() * 200) - 100;
    raw.blackouts.push([String(s), String(s + 1 + Math.floor(rnd() * 30))]);
  }
  const cfg = E.validateConfig(raw);
  const model = E.buildModel(cfg);

  // 暴力清单
  const brute = [];
  for (let t = RANGE_LO; t < RANGE_HI; t++) if (bruteIsSync(cfg, t)) brute.push(t);

  // 计数对拍（含跨 0、全负、全正窗口）
  for (let q = 0; q < 12; q++) {
    const a = RANGE_LO + BigInt(Math.floor(rnd() * 500));
    const b = a + BigInt(Math.floor(rnd() * 120));
    const expect = brute.filter(t => t >= a && t < b).length;
    const got = model.countSync(a, b);
    assert.strictEqual(got, BigInt(expect), `trial ${trial} 窗口 [${a},${b}) 计数`);
  }
  // isSync 对拍
  for (let q = 0; q < 40; q++) {
    const t = RANGE_LO + BigInt(Math.floor(rnd() * 600));
    assert.strictEqual(model.isSync(t), bruteIsSync(cfg, t), `trial ${trial} isSync(${t})`);
  }
  // rank 对拍（非负与负）
  const nonNeg = brute.filter(t => t >= 0n);
  const neg = brute.filter(t => t < 0n);
  if (model.R.length > 0) {
    for (let k = 0; k < Math.min(nonNeg.length, 8); k++) {
      assert.strictEqual(model.kth(BigInt(k)), nonNeg[k], `trial ${trial} rank ${k}`);
    }
    for (let k = 1; k <= Math.min(neg.length, 8); k++) {
      assert.strictEqual(model.kth(BigInt(-k)), neg[neg.length - k], `trial ${trial} rank ${-k}`);
    }
    // firstHitGE 对拍
    for (let q = 0; q < 10; q++) {
      const x = RANGE_LO + BigInt(Math.floor(rnd() * 600));
      const expect = brute.find(t => t >= x);
      const got = model.firstHitGE(x);
      if (expect === undefined) {
        // 暴力范围之外：命中必须是真的同拍且落在暴力范围右端之外
        assert.ok(got === null || (got >= RANGE_HI && bruteIsSync(cfg, got)), `trial ${trial} firstHitGE(${x}) 越界命中`);
      } else {
        assert.strictEqual(got, expect, `trial ${trial} firstHitGE(${x})`);
      }
    }
  } else {
    assert.strictEqual(model.kth(0n), null);
    assert.strictEqual(model.firstHitGE(0n), null);
  }
  // 枚举对拍
  const en = model.enumHits(-50n, 120n, 100000);
  assert.deepStrictEqual(en.hits, brute.filter(t => t >= -50n && t < 120n), `trial ${trial} 枚举`);
}
ok('300 组随机配置：计数 / isSync / rank / firstHitGE / 枚举 全部与逐拍暴力一致', () => {});

// ---------- 3. 合并溢出指名 ----------
console.log('容量与校验:');
{
  // 前两个机关 64 余数互素周期 → 4096；第三个 64 余数 → 262144 > 20000，应在第 3 步指名
  const raw = { devices: [
    { id: '甲', period: 4091, phase: '0', open: Array.from({length: 64}, (_, i) => i) },
    { id: '乙', period: 4093, phase: '0', open: Array.from({length: 64}, (_, i) => i) },
    { id: '丙', period: 4095, phase: '0', open: Array.from({length: 64}, (_, i) => i) }
  ], blackouts: [] };
  const cfg = E.validateConfig(raw);
  let err = null;
  try { E.buildModel(cfg); } catch (e) { err = e; }
  assert.ok(err && err.overflow, '应抛出溢出错误');
  assert.strictEqual(err.overflow.id, '丙');
  assert.strictEqual(err.overflow.index, 2);
  assert.strictEqual(err.overflow.count, 64 * 64 * 64);
  assert.strictEqual(err.steps.length, 2, '应保留前 2 步记录');
  ok('溢出在第 3 步指名「丙」并给出余数 262144', () => {});
}
{
  // 非法方案：超界周期 / 余数越界 / 区间反向 / 数量超限 / 空 open 合法
  assert.throws(() => E.validateConfig({ devices: [{ id: 'x', period: 1, phase: '0', open: [] }] }), /周期/);
  assert.throws(() => E.validateConfig({ devices: [{ id: 'x', period: 4097, phase: '0', open: [] }] }), /周期/);
  assert.throws(() => E.validateConfig({ devices: [{ id: 'x', period: 5, phase: '0', open: [5] }] }), /余数/);
  assert.throws(() => E.validateConfig({ devices: [], blackouts: [['5', '5']] }), /起点 < 终点/);
  assert.throws(() => E.validateConfig({ devices: [], blackouts: [['5', '3']] }), /起点 < 终点/);
  assert.throws(() => E.validateConfig({ devices: Array(21).fill({ id: 'x', period: 2, phase: '0', open: [0] }) }), /20/);
  assert.throws(() => E.validateConfig({ devices: [{ id: 'x', period: 100, phase: '0', open: Array.from({length: 65}, (_, i) => i) }] }), /64/);
  assert.throws(() => E.validateConfig({ devices: [], blackouts: Array(4001).fill(['0', '1']) }), /4000/);
  assert.throws(() => E.validateConfig({ devices: [{ id: 'x', period: 2, phase: (10n ** 50n + 1n).toString(), open: [0] }] }), /10\^50/);
  // 空可用集合法 → 永不同拍
  const cfg = E.validateConfig({ devices: [{ id: 'x', period: 5, phase: '0', open: [] }] });
  const m = E.buildModel(cfg);
  assert.strictEqual(m.countSync(-1000n, 1000n), 0n);
  assert.strictEqual(m.kth(0n), null);
  // 重复余数按集合去重
  const cfg2 = E.validateConfig({ devices: [{ id: 'x', period: 5, phase: '0', open: [1, 1, 2, 2, 2] }] });
  assert.strictEqual(cfg2.devices[0].open.length, 2);
  ok('非法输入均被拒绝；空可用集合法；重复余数去重', () => {});
}

// ---------- 4. 大数 ----------
console.log('大数:');
{
  const BIG = 10n ** 50n;
  const raw = { devices: [
    { id: 'A', period: 7, phase: (BIG - 3n).toString(), open: [0, 3] },
    { id: 'B', period: 11, phase: (-BIG + 5n).toString(), open: [1] }
  ], blackouts: [[(BIG - 20n).toString(), (BIG - 1n).toString()]],
    window: [(-BIG).toString(), BIG.toString()], rank: '0' };
  const cfg = E.validateConfig(raw);
  const m = E.buildModel(cfg);
  // 与暴力在若干小区间对拍
  for (const c of [0n, BIG - 20n, -BIG + 7n, 12345678901234567890n]) {
    for (let w = 1n; w <= 3n; w++) {
      let expect = 0n;
      for (let t = c; t < c + 40n; t++) {
        let okk = true;
        for (const d of cfg.devices) {
          const u = ((t - d.phase) % d.period + d.period) % d.period;
          if (!d.open.includes(u)) { okk = false; break; }
        }
        if (okk) for (const [s, e] of cfg.blackouts) if (t >= s && t < e) { okk = false; break; }
        if (okk) expect++;
      }
      assert.strictEqual(m.countSync(c, c + 40n), expect, '大数附近计数 @' + c);
    }
  }
  // ±10^50 全窗计数瞬时返回且非负
  const total = m.countSync(-BIG, BIG);
  assert.ok(total >= 0n);
  // rank 定位在 ±10^50 量级窗口附近
  const t0 = m.kth(0n);
  assert.ok(t0 !== null && m.isSync(t0) && t0 >= 0n);
  assert.ok(!m.isSync(t0 - 1n) || t0 - 1n < 0n ? true : false);
  ok('±10^50 相位/端点/窗口下计数与定位正确', () => {});
}

// ---------- 5. 满额性能 ----------
console.log('性能:');
{
  // 构造 20 机关、每步余数逼近 2 万上限、lcm 巨大的满额方案
  const devs = [
    { id: 'p1', period: 4091, phase: '0', open: Array.from({length: 64}, (_, i) => i) },
    { id: 'p2', period: 4093, phase: '1', open: Array.from({length: 64}, (_, i) => i) },
    { id: 'p3', period: 4095, phase: '2', open: [0, 1, 2, 3] } // 4096*4=16384 ≤ 20000
  ];
  const primes = [101, 103, 107, 109, 113, 127, 131, 137, 139, 149, 151, 157, 163, 167, 173, 179, 181];
  primes.forEach((p, i) => devs.push({ id: 'q' + i, period: p, phase: String(i), open: [i % p] }));
  const blackouts = [];
  for (let i = 0; i < 4000; i++) {
    const s = BigInt(i) * 1000003n - 10n ** 40n;
    blackouts.push([s.toString(), (s + 500000n).toString()]);
  }
  const raw = { devices: devs, blackouts: blackouts,
    window: [(-(10n ** 50n)).toString(), (10n ** 50n).toString()], rank: '123456789' };
  const cfg = E.validateConfig(raw);

  let t0 = process.hrtime.bigint();
  const m = E.buildModel(cfg);
  let ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  重算（20 机关合并 + 4000 段并集）：${ms.toFixed(1)} ms，L≈10^${m.L.toString().length - 1}，|R|=${m.R.length}`);
  assert.ok(m.R.length <= E.CAP);
  assert.ok(ms < 8000, '重算须在 8 秒内');

  t0 = process.hrtime.bigint();
  const cnt = m.countSync(-(10n ** 50n), 10n ** 50n);
  ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  ±10^50 窗口计数：${ms.toFixed(2)} ms（命中 ${cnt}）`);
  assert.ok(ms < 1000, '窗口计数须在 1 秒内');

  t0 = process.hrtime.bigint();
  const beat = m.kth(123456789n);
  ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  定位第 123456789 次同拍：${ms.toFixed(2)} ms → ${beat}`);
  assert.ok(beat !== null && m.isSync(beat));
  assert.ok(ms < 1000, '定位须在 1 秒内');

  t0 = process.hrtime.bigint();
  const beat2 = m.kth(-987654321n);
  ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  定位倒数第 987654321 次同拍：${ms.toFixed(2)} ms → ${beat2}`);
  assert.ok(beat2 !== null && m.isSync(beat2) && beat2 < 0n);
  assert.ok(ms < 1000, '负 rank 定位须在 1 秒内');

  // 随机窗口计数 1000 次总耗时
  t0 = process.hrtime.bigint();
  for (let i = 0; i < 1000; i++) {
    const a = BigInt(Math.floor(Math.random() * 1e18)) - 5n ** 40n;
    m.countSync(a, a + BigInt(Math.floor(Math.random() * 1e9)));
  }
  ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  1000 次随机窗口计数共 ${ms.toFixed(1)} ms`);
  assert.ok(ms < 1000, '单次计数应远低于 1 秒');
  ok('满额重算 < 8s，任意窗口计数 / 定位 < 1s', () => {});
}

console.log(`\n全部通过（${passed} 组）。`);
