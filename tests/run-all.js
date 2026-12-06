/*
 * run-all.js — Intra Mode Lab 核心测试与 Python 预言机交叉验证。
 *
 * 运行：node tests/run-all.js
 * 前置：先 `python3 -I tests/gen_fixtures.py` 生成 tests/fixtures。
 *
 * 覆盖：
 *  1) 六个夹具（官方样例 / qp0 无损 / 32 / 64 / 128 多 Slice 锁定 / 512 满额）
 *     JS 引擎导出 JSON 与 Python oracle expected.json 逐字段一致（psnr 容差）；
 *     重构 PGM 与 expected.pgm 字节一致；
 *     中小夹具额外比对 9 模式候选 SATD/代价、MPM、参考补位值；
 *  2) qstep 全 QP 表与 Python 公式一致；
 *  3) 非法输入（PGM 维度/魔数、配置、锁定前提）拒绝码与坐标；
 *  4) spec 点名的 Z=3/7/11/13/15 右上不可用与跨 Slice 边界语义断言；
 *  5) 512x512 整帧重算性能预算 <= 2000ms；
 *  6) PGM 往返。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// 夹具缺失时自动用 Python 预言机生成（tests/gen_fixtures.py，仅用标准库）
if (!fs.existsSync(path.join(ROOT, 'tests', 'fixtures', 'cases', 'sample64', 'expected.json'))) {
  console.log('未发现测试夹具，先运行 python3 -I tests/gen_fixtures.py …');
  execSync('python3 -I tests/gen_fixtures.py', { cwd: ROOT, stdio: 'inherit' });
}
const IntraPGM = require(path.join(ROOT, 'js', 'pgm.js'));
const IntraConfig = require(path.join(ROOT, 'js', 'config.js'));
const IntraEngine = require(path.join(ROOT, 'js', 'engine.js'));
const IntraExporter = require(path.join(ROOT, 'js', 'exporter.js'));

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.error(`  ✗ ${name}\n    ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e}`);
  }
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

function deepCompare(actual, expected, pathStr, opts) {
  opts = opts || {};
  if (typeof expected === 'number') {
    if (typeof actual !== 'number') throw new assert.AssertionError({ message: `${pathStr}: 期望数字, 实际 ${typeof actual}` });
    if (Number.isInteger(expected) && Number.isInteger(actual)) {
      if (actual !== expected) throw new Error(`${pathStr}: ${actual} !== ${expected}`);
    } else {
      const tol = opts.psnrTol && pathStr.endsWith('psnr') ? opts.psnrTol : 1e-12;
      if (Math.abs(actual - expected) > tol * Math.max(1, Math.abs(expected))) {
        throw new Error(`${pathStr}: ${actual} !== ${expected} (tol ${tol})`);
      }
    }
    return;
  }
  if (typeof expected === 'boolean' || typeof expected === 'string') {
    if (actual !== expected) throw new Error(`${pathStr}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
    return;
  }
  if (expected === null) {
    if (actual !== null && actual !== undefined) throw new Error(`${pathStr}: 期望 null, 实际 ${JSON.stringify(actual)}`);
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) throw new Error(`${pathStr}: 期望数组`);
    if (actual.length !== expected.length) throw new Error(`${pathStr}: 数组长度 ${actual.length} !== ${expected.length}`);
    for (let i = 0; i < expected.length; i++) deepCompare(actual[i], expected[i], `${pathStr}[${i}]`, opts);
    return;
  }
  if (typeof expected === 'object') {
    if (typeof actual !== 'object' || actual === null) throw new Error(`${pathStr}: 期望对象`);
    const keys = Object.keys(expected);
    for (const k of keys) {
      if (!(k in actual)) throw new Error(`${pathStr}.${k}: 缺少字段`);
      deepCompare(actual[k], expected[k], `${pathStr}.${k}`, opts);
    }
  }
}

function runCase(caseDir, { full } = {}) {
  const name = path.basename(caseDir);
  const pgmBytes = fs.readFileSync(path.join(caseDir, 'input.pgm'));
  const image = IntraPGM.loadPGM(new Uint8Array(pgmBytes));
  const rawCfg = readJson(path.join(caseDir, 'config.json'));
  const cfg = IntraConfig.normalizeConfig(rawCfg, image.width, image.height);
  const report = IntraEngine.runEncode(image, cfg);
  const exported = IntraExporter.buildReportJSON(report);
  const expected = readJson(path.join(caseDir, 'expected.json'));
  deepCompare(exported, expected, name, { psnrTol: 1e-9 });

  const jsPgm = IntraExporter.reconstructedPGMBytes(report);
  const pyPgm = fs.readFileSync(path.join(caseDir, 'expected.pgm'));
  if (jsPgm.length !== pyPgm.length) {
    throw new Error(`${name}: PGM 长度 ${jsPgm.length} !== ${pyPgm.length}`);
  }
  let diffs = 0;
  for (let i = 0; i < jsPgm.length; i++) if (jsPgm[i] !== pyPgm[i]) { if (diffs < 5) console.error(`    PGM byte diff @${i}: js=${jsPgm[i]} py=${pyPgm[i]}`); diffs++; }
  if (diffs) throw new Error(`${name}: 重构 PGM 有 ${diffs} 字节不一致`);

  if (full && fs.existsSync(path.join(caseDir, 'expected_full.json'))) {
    const expFull = readJson(path.join(caseDir, 'expected_full.json'));
    if (report.qstep !== expFull.qstep) throw new Error(`${name}: qstep ${report.qstep} !== ${expFull.qstep}`);
    if (report.total_satd !== expFull.total_satd) throw new Error(`${name}: total_satd`);
    if (report.total_mode_bits !== expFull.total_mode_bits) throw new Error(`${name}: total_mode_bits`);
    if (report.psnr === null ? expFull.psnr !== null : Math.abs(report.psnr - expFull.psnr) > 1e-9) {
      throw new Error(`${name}: psnr`);
    }
    for (let i = 0; i < expFull.blocks.length; i++) {
      const eb = expFull.blocks[i];
      const jb = report.blocks[i];
      for (const k of ['bx', 'by', 'z', 'slice_id', 'mpm', 'mode', 'mode_bits', 'satd', 'cost', 'rdo_mode', 'locked']) {
        if (jb[k] !== eb[k]) throw new Error(`${name} block#${i} ${k}: js=${jb[k]} py=${eb[k]}`);
      }
      deepCompare(jb.avail_flags, eb.avail_flags, `${name} block#${i}.avail_flags`);
      deepCompare(jb.refs, eb.refs, `${name} block#${i}.refs`);
      for (let m = 0; m < 9; m++) {
        const ec = eb.candidates[m];
        const jc = jb.candidates[m];
        if (jc.mode !== ec.mode || jc.available !== ec.available) throw new Error(`${name} block#${i} cand${m} avail`);
        if (ec.available) {
          if (jc.satd !== ec.satd) throw new Error(`${name} block#${i} cand${m} satd: ${jc.satd} !== ${ec.satd}`);
          if (jc.bits !== ec.bits) throw new Error(`${name} block#${i} cand${m} bits`);
          if (jc.cost !== ec.cost) throw new Error(`${name} block#${i} cand${m} cost: ${jc.cost} !== ${ec.cost}`);
        }
      }
    }
  }
  return { name, report, exported };
}

console.log('\n== 1. Python 预言机交叉验证 ==');
const casesDir = path.join(ROOT, 'tests', 'fixtures', 'cases');
const caseNames = fs.readdirSync(casesDir).filter((n) => fs.statSync(path.join(casesDir, n)).isDirectory()).sort();
for (const name of caseNames) {
  const full = name !== 'case512_perf';
  test(`夹具 ${name} 导出 JSON + 重构 PGM${full ? ' + 全候选/参考' : '（满额）'}`, () => {
    runCase(path.join(casesDir, name), { full });
  });
}

console.log('\n== 2. qstep 公式表 ==');
test('JS qstepForQP 与 Python 表 qp 0..51 完全一致', () => {
  const table = readJson(path.join(ROOT, 'tests', 'fixtures', 'qstep_table.json'));
  for (let qp = 0; qp <= 51; qp++) {
    const js = IntraEngine.qstepForQP(qp);
    const py = table[String(qp)];
    assert.strictEqual(js, py, `qp=${qp}: js=${js} py=${py}`);
  }
});

console.log('\n== 2b. 9 种预测公式手工抽查（固定参考，独立手算）==');
test('固定参考 L=[10,20,30,40] T=[100,110,120,130] TR=[200,210,220,230] TL=50', () => {
  const refs = { L: [10, 20, 30, 40], T: [100, 110, 120, 130], TR: [200, 210, 220, 230], TL: 50 };
  const avail = { L: true, T: true, TR: true, TL: true };
  // [mode, x, y, 手算期望值]
  const checks = [
    [0, 0, 0, 100], [0, 3, 3, 130],
    [1, 0, 0, 10], [1, 3, 2, 30],
    [2, 0, 0, 70], [2, 3, 3, 70],
    [3, 0, 0, 110], [3, 1, 0, 120], [3, 0, 1, 120], [3, 3, 3, 228], [3, 3, 2, 220],
    [4, 0, 0, 53], [4, 3, 3, 53], [4, 3, 0, 120], [4, 0, 3, 30],
    [5, 0, 0, 30], [5, 1, 0, 75], [5, 0, 1, 53], [5, 0, 2, 23], [5, 0, 3, 20],
    [5, 1, 1, 53], [5, 3, 0, 115], [5, 2, 1, 90],
    [6, 0, 0, 30], [6, 0, 1, 15], [6, 0, 2, 25], [6, 0, 3, 35],
    [6, 1, 0, 53], [6, 2, 0, 90], [6, 3, 0, 110], [6, 1, 1, 53],
    [7, 0, 0, 105], [7, 3, 0, 165], [7, 0, 1, 110], [7, 3, 1, 185],
    [7, 0, 2, 115], [7, 3, 2, 205], [7, 0, 3, 120], [7, 3, 3, 210],
    [8, 0, 0, 15], [8, 1, 0, 20], [8, 2, 0, 25], [8, 3, 0, 30],
    [8, 2, 1, 35], [8, 3, 1, 38], [8, 1, 2, 38],
    [8, 2, 2, 40], [8, 0, 3, 40], [8, 3, 3, 40]
  ];
  for (const [m, x, y, want] of checks) {
    const pred = IntraEngine.predictMode(m, refs, avail);
    const got = pred[y * 4 + x];
    assert.strictEqual(got, want, `mode${m} (${x},${y}): got ${got}, hand ${want}`);
  }
});

test('DC 分情形：仅 T / 仅 L / 全无为 128', () => {
  const refsT = { L: [0, 0, 0, 0], T: [100, 100, 100, 100], TR: [0, 0, 0, 0], TL: 0 };
  const pT = IntraEngine.predictMode(2, refsT, { L: false, T: true });
  assert.ok([...pT].every((v) => v === (400 + 2) >> 2)); // 100
  const refsL = { L: [60, 60, 60, 60], T: [0, 0, 0, 0], TR: [0, 0, 0, 0], TL: 0 };
  const pL = IntraEngine.predictMode(2, refsL, { L: true, T: false });
  assert.ok([...pL].every((v) => v === (240 + 2) >> 2)); // 60
  const p0 = IntraEngine.predictMode(2, { L: [128, 128, 128, 128], T: [128, 128, 128, 128], TR: [128, 128, 128, 128], TL: 128 }, { L: false, T: false });
  assert.ok([...p0].every((v) => v === 128));
});

console.log('\n== 3. 非法输入拒绝 ==');
const invalidDir = path.join(ROOT, 'tests', 'fixtures', 'invalid');
for (const name of fs.readdirSync(invalidDir).filter((n) => fs.statSync(path.join(invalidDir, n)).isDirectory()).sort()) {
  const dir = path.join(invalidDir, name);
  const expect = readJson(path.join(dir, 'expect.json'));
  test(`非法用例 ${name} -> ${expect.code}`, () => {
    const pgmBytes = fs.readFileSync(path.join(dir, 'input.pgm'));
    const rawCfg = readJson(path.join(dir, 'config.json'));
    if (expect.kind === 'pgm') {
      try {
        IntraPGM.loadPGM(new Uint8Array(pgmBytes));
        throw new Error('应当拒绝非法 PGM');
      } catch (e) {
        assert.strictEqual(e.code, expect.code, `错误码 ${e.code} !== ${expect.code}: ${e.message}`);
      }
      return;
    }
    const image = IntraPGM.loadPGM(new Uint8Array(pgmBytes));
    if (expect.kind === 'config') {
      assert.throws(() => IntraConfig.normalizeConfig(rawCfg, image.width, image.height),
        (e) => e.name === 'ConfigError' || e.code === 'ConfigError');
      return;
    }
    if (expect.kind === 'lock') {
      const cfg = IntraConfig.normalizeConfig(rawCfg, image.width, image.height);
      try {
        IntraEngine.runEncode(image, cfg);
        throw new Error('锁定不可用模式应当被拒绝');
      } catch (e) {
        assert.strictEqual(e.name, 'EngineError');
        assert.strictEqual(e.details.code, expect.code);
        assert.strictEqual(e.details.bx, expect.bx);
        assert.strictEqual(e.details.by, expect.by);
        assert.strictEqual(e.details.mode, expect.mode);
      }
      return;
    }
    throw new Error('未知 expect.kind ' + expect.kind);
  });
}

console.log('\n== 4. 可用性 / Z 序 / Slice 语义断言（官方样例）==');
const sample = runCase(path.join(casesDir, 'sample64'));
const rep = sample.report;
function block(bx, by) { return rep.blocksByBi[by * rep.grid.NW + bx]; }

test('样例块数 = 256（64x64 / 4x4）且按全局编码序排列', () => {
  assert.strictEqual(rep.blocks.length, 256);
  rep.blocks.forEach((b, i) => assert.strictEqual(b.order_index, i));
});

test('左上角 (0,0) 四参考全不可用 -> DC=128 预测、mpm=2、mode=2', () => {
  const b = block(0, 0);
  assert.deepStrictEqual(b.avail_flags, { L: false, T: false, TR: false, TL: false });
  assert.strictEqual(b.mpm, 2);
  assert.strictEqual(b.mode, 2);
  assert.deepStrictEqual(b.refs.T, [128, 128, 128, 128]);
  assert.deepStrictEqual(b.refs.L, [128, 128, 128, 128]);
  // DC 预测全 128
  const pred = IntraEngine.predictMode(2, b.refs, b.avail_flags);
  assert.ok([...pred].every((v) => v === 128));
});

test('spec 点名 Z=3 块 (1,1) 的 TR 尚未编码 -> avail_TR=false 且 TR 补 T[3]', () => {
  const b = block(1, 1);
  assert.strictEqual(b.z, 3);
  assert.strictEqual(b.avail_flags.TR, false);
  assert.strictEqual(b.avail_flags.T, true); // T 邻块 (1,0) z=1 已编码
  assert.ok(b.refs.TR.every((v) => v === b.refs.T[3]));
});

test('Z=7 块 (3,1) 的 TR 位于下一宏块 (4,0)，全局次序更晚 -> false（该 MB 同属 Slice0，纯次序拦截）', () => {
  const b = block(3, 1);
  assert.strictEqual(b.z, 7);
  assert.strictEqual(b.slice_id, 0);
  assert.strictEqual(b.avail_flags.TR, false);
});

test('Z=11/13/15 块 (1,3)/(3,2)/(3,3) 的 TR 均不可用', () => {
  assert.strictEqual(block(1, 3).avail_flags.TR, false); // z=11, TR->(2,2) z=12
  assert.strictEqual(block(3, 2).avail_flags.TR, false); // z=13, TR-> 下一MB (0,1)
  assert.strictEqual(block(3, 3).avail_flags.TR, false); // z=15, TR-> 下一MB (0,3)
});

test('Z=4 块 (2,0) 顶边 TR 越界 -> false；Z=6 块 (2,1) TR=(3,0) z=5 已编码 -> true', () => {
  assert.strictEqual(block(2, 0).avail_flags.TR, false);
  assert.strictEqual(block(2, 1).avail_flags.TR, true);
  assert.strictEqual(block(2, 1).avail_flags.T, true);
});

test('样例 Slice 格局：Slice0=左上 2x2 MB（bx0..7,by0..7），(4,0) 左邻同 Slice0 可用、顶越界', () => {
  const b = block(4, 0);
  assert.strictEqual(b.slice_id, 0);
  assert.deepStrictEqual(b.avail_flags, { L: true, T: false, TR: false, TL: false });
});

test('跨 Slice 边界：Slice1 顶左块 (8,0) 的左邻 (7,0) 属 Slice0 且顶越界 -> 四参考全不可用 -> DC', () => {
  const b = block(8, 0);
  assert.strictEqual(b.slice_id, 1);
  assert.deepStrictEqual(b.avail_flags, { L: false, T: false, TR: false, TL: false });
  assert.strictEqual(b.mode, 2);
});

test('跨 Slice 边界：Slice2 顶行块 (0,8) 的 T 邻属 Slice0 -> T=false', () => {
  const b = block(0, 8);
  assert.strictEqual(b.slice_id, 2);
  assert.strictEqual(b.avail_flags.T, false);
  assert.strictEqual(b.avail_flags.L, false); // 画幅左缘
});

test('同 Slice 内 Z=10 块 (0,3) 的 T=(0,2)z=8、TR=(1,2)z=9 均可用', () => {
  const b = block(0, 3);
  assert.strictEqual(b.avail_flags.T, true);
  assert.strictEqual(b.avail_flags.TR, true);
});

test('bx=0 块 (0,3) 的 L/TL 坐标 x=-1 越界 -> L=false、TL=false（T/TR 可用）', () => {
  const b = block(0, 3);
  assert.strictEqual(b.avail_flags.L, false);
  assert.strictEqual(b.avail_flags.TL, false);
  assert.strictEqual(b.avail_flags.T, true);
  assert.strictEqual(b.avail_flags.TR, true);
});

test('次序表与 spec Z 序逐格一致：grid.seqOfBlock == mbi*16+z', () => {
  const g = rep.grid;
  for (let mby = 0; mby < g.MBH; mby++) {
    for (let mbx = 0; mbx < g.MBW; mbx++) {
      const mbi = mby * g.MBW + mbx;
      for (let z = 0; z < 16; z++) {
        const bx = mbx * 4 + IntraEngine.ZX[z];
        const by = mby * 4 + IntraEngine.ZY[z];
        assert.strictEqual(g.seqOfBlock[by * g.NW + bx], mbi * 16 + z, `seq mismatch ${bx},${by}`);
      }
    }
  }
  // 逆表 ZIDX 与 ZX/ZY 互逆
  for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
    assert.strictEqual(IntraEngine.ZX[IntraEngine.ZIDX[sy * 4 + sx]], sx);
    assert.strictEqual(IntraEngine.ZY[IntraEngine.ZIDX[sy * 4 + sx]], sy);
  }
});

test('独立可用性模型（测试内第三套实现）逐块比对样例全部 256 块', () => {
  // 直接按 spec §2/§3 用 Map 建次序，不引用引擎 grid
  const W = 64, H = 64, NW = 16;
  const slices = readJson(path.join(casesDir, 'sample64', 'config.json')).mb_slices;
  const seqMap = new Map();
  const sliceMap = new Map();
  for (let mby = 0; mby < 4; mby++) for (let mbx = 0; mbx < 4; mbx++) {
    const S = slices[mby * 4 + mbx];
    for (let z = 0; z < 16; z++) {
      const bx = mbx * 4 + IntraEngine.ZX[z];
      const by = mby * 4 + IntraEngine.ZY[z];
      seqMap.set(`${bx},${by}`, (mby * 4 + mbx) * 16 + z);
      sliceMap.set(`${bx},${by}`, S);
    }
  }
  const availOf = (bx, by, S, cur) => {
    if (bx < 0 || by < 0 || bx >= 16 || by >= 16) return false;
    const k = `${bx},${by}`;
    return sliceMap.get(k) === S && seqMap.get(k) < cur;
  };
  for (const b of rep.blocks) {
    const cur = seqMap.get(`${b.bx},${b.by}`);
    const S = b.slice_id;
    const expect = {
      L: availOf(b.bx - 1, b.by, S, cur),
      T: availOf(b.bx, b.by - 1, S, cur),
      TR: availOf(b.bx + 1, b.by - 1, S, cur),
      TL: availOf(b.bx - 1, b.by - 1, S, cur)
    };
    assert.deepStrictEqual(b.avail_flags, expect,
      `block(${b.bx},${b.by}) flags js=${JSON.stringify(b.avail_flags)} expect=${JSON.stringify(expect)}`);
  }
});

test('MPM 语义：mpm = min(左模式或2, 上模式或2)', () => {
  for (const b of rep.blocks) {
    const grid = rep.grid;
    const leftVal = b.avail_flags.L ? rep.blocksByBi[b.by * grid.NW + b.bx - 1].mode : 2;
    const topVal = b.avail_flags.T ? rep.blocksByBi[(b.by - 1) * grid.NW + b.bx].mode : 2;
    assert.strictEqual(b.mpm, Math.min(leftVal, topVal), `block(${b.bx},${b.by}) mpm ${b.mpm}`);
  }
});

test('RDO 同价取小号：所有块 mode 等于候选中 cost 最小且模式号最小者（无锁块）', () => {
  for (const b of rep.blocks) {
    if (b.locked) continue;
    let best = null;
    for (const c of b.candidates) {
      if (!c.available) continue;
      if (best === null || c.cost < best.cost) best = c;
    }
    assert.strictEqual(b.mode, best.mode, `block(${b.bx},${b.by}) mode ${b.mode} != rdo ${best.mode}`);
    assert.strictEqual(b.cost, best.cost);
  }
});

test('锁定块的 mode 强制为锁定值，且其 cost/satd 与该模式候选一致', () => {
  const lockedCase = runCase(path.join(casesDir, 'case64_multi'));
  for (const b of lockedCase.report.blocks) {
    if (!b.locked) continue;
    assert.strictEqual(b.mode, b.lock_mode);
    const c = b.candidates[b.mode];
    assert.ok(c.available);
    assert.strictEqual(b.satd, c.satd);
    assert.strictEqual(b.cost, c.cost);
  }
});

console.log('\n== 5. 性能预算（512x512 整帧重算 <= 2000ms）==');
test('case512_perf 引擎耗时 <= 2000ms（Node 同 V8）', () => {
  const dir = path.join(casesDir, 'case512_perf');
  const image = IntraPGM.loadPGM(new Uint8Array(fs.readFileSync(path.join(dir, 'input.pgm'))));
  const cfg = IntraConfig.normalizeConfig(readJson(path.join(dir, 'config.json')), image.width, image.height);
  // 预热一次（含 JIT），再计时两次取最小值
  IntraEngine.runEncode(image, cfg);
  const t0 = process.hrtime.bigint();
  const r1 = IntraEngine.runEncode(image, cfg);
  const t1 = process.hrtime.bigint();
  const r2 = IntraEngine.runEncode(image, cfg);
  const t2 = process.hrtime.bigint();
  const ms1 = Number(t1 - t0) / 1e6;
  const ms2 = Number(t2 - t1) / 1e6;
  const minMs = Math.min(ms1, ms2);
  console.log(`    512x512 run times: ${ms1.toFixed(1)}ms / ${ms2.toFixed(1)}ms (engine internal ${r1.compute_ms.toFixed(1)}ms / ${r2.compute_ms.toFixed(1)}ms)`);
  assert.ok(minMs <= 2000, `整帧重算 ${minMs.toFixed(0)}ms 超过 2000ms 预算`);
  assert.strictEqual(r1.blocks.length, 16384);
});

console.log('\n== 6. PGM 往返与导出文本 ==');
test('buildPGM -> loadPGM 字节往返一致', () => {
  const w = 16, h = 16;
  const px = new Uint8Array(w * h);
  for (let i = 0; i < px.length; i++) px[i] = (i * 37 + 11) & 0xff;
  const bytes = IntraPGM.buildPGM(w, h, px);
  const img = IntraPGM.loadPGM(bytes);
  assert.strictEqual(img.width, w);
  assert.strictEqual(img.height, h);
  assert.ok(img.pixels.every((v, i) => v === px[i]));
});

test('reportToJSONText 可被 JSON.parse 且顶层字段符合 spec §6', () => {
  const text = IntraExporter.reportToJSONText(rep);
  const obj = JSON.parse(text);
  for (const k of ['width', 'height', 'qp', 'lambda', 'psnr', 'total_satd', 'total_mode_bits', 'blocks']) {
    assert.ok(k in obj, `缺少顶层字段 ${k}`);
  }
  const b0 = obj.blocks[0];
  for (const k of ['bx', 'by', 'slice_id', 'avail_flags', 'mpm', 'mode', 'satd', 'cost']) {
    assert.ok(k in b0, `block 缺少字段 ${k}`);
  }
  assert.strictEqual(obj.blocks.length, 256);
});

console.log(`\n========================================`);
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  console.error('\n失败明细：');
  for (const f of failures) console.error(`- ${f.name}: ${f.error.message}`);
  process.exit(1);
}
console.log('全部核心测试通过 ✅');
