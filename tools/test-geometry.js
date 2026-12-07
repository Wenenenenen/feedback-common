#!/usr/bin/env node
/*
 * test-geometry.js — 几何核心单测 + 与 Python Fraction 预言机夹具对拍 + 2 万角标性能
 * 运行：node tools/test-geometry.js   （Node >= 18，无第三方依赖）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const Rat = require(path.join(ROOT, 'js', 'rat.js'));
const Geometry = require(path.join(ROOT, 'js', 'geometry.js'));
const PPM = require(path.join(ROOT, 'js', 'ppm.js'));
const ZipIO = require(path.join(ROOT, 'js', 'zipio.js'));
const fixtures = require(path.join(ROOT, 'tools', 'fixtures', 'geometry-cases.json'));

let passed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e)); process.exitCode = 1; }
}
function eqDeep(name, got, want) {
  try { assert.deepStrictEqual(got, want); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    got= ' + JSON.stringify(got) + '\n    want=' + JSON.stringify(want)); process.exitCode = 1; }
}

console.log('\n[1] Rat 精确分数');
ok('parse p/q 与小数', () => {
  assert.strictEqual(Rat.fracText(Rat.parse('3/2')), '3/2');
  assert.strictEqual(Rat.fracText(Rat.parse('187/2')), '187/2');
  assert.strictEqual(Rat.toNumber(Rat.parse('4/3')), 4 / 3);
  assert.strictEqual(Rat.fracText(Rat.parse('1.5')), '3/2');
  assert.strictEqual(Rat.fracText(Rat.parse('0.25')), '1/4');
  assert.throws(() => Rat.parse('1/0'));
});
ok('四则与比较精确', () => {
  const a = Rat.parse('21/23'), b = Rat.parse('2');
  assert.strictEqual(Rat.fracText(Rat.div(Rat.sub(Rat.parse('128'), Rat.mul(Rat.parse('60'), a)), b)), '842/23');
  assert.ok(Rat.lt(Rat.parse('0.333'), Rat.parse('1/3')));
  assert.ok(Rat.gt(Rat.parse('1/3'), Rat.parse('0.333')));
  assert.strictEqual(Rat.decText(Rat.parse('842/23'), 4), '36.6087');
});
ok('偶数向内收', () => {
  assert.strictEqual(Rat.evenCeilBig(Rat.parse('1.5')), 2n);
  assert.strictEqual(Rat.evenCeilBig(Rat.parse('2')), 2n);
  assert.strictEqual(Rat.evenCeilBig(Rat.parse('2.1')), 4n);
  assert.strictEqual(Rat.evenFloorBig(Rat.parse('93.5')), 92n);
  assert.strictEqual(Rat.evenFloorBig(Rat.parse('62')), 62n);
  assert.strictEqual(Rat.evenFloorBig(Rat.parse('61.9')), 60n);
});

console.log('\n[2] 官方样例精确管线（contain / cover）');
const sampleCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'clean-window', 'delivery.json'), 'utf8'));
const pipeC = Geometry.buildPipeline(sampleCfg);
ok('contain 关键分数', () => {
  assert.strictEqual(Rat.fracText(pipeC.k), '21/23');
  assert.strictEqual(Rat.fracText(pipeC.ox), '842/23');
  assert.strictEqual(Rat.fracText(pipeC.oy), '0');
  assert.strictEqual(Rat.fracText(pipeC.Wp), '60');
  assert.strictEqual(Rat.fracText(pipeC.Hp), '368/3');
  assert.strictEqual(Rat.fracText(pipeC.fittedCleanM[0]), '842/23');
  assert.strictEqual(Rat.fracText(pipeC.fittedCleanM[2]), '2102/23');
});
const expC = Geometry.exportMap(Geometry.computeAll(pipeC, sampleCfg.marks));
eqDeep('contain 导出与 Python 预言机一致', expC, { '1': [14, 24, 28, 58], '2': [60, 4, 86, 34] });

const coverCfg = Object.assign({}, sampleCfg, { fit: 'cover' });
const pipeV = Geometry.buildPipeline(coverCfg);
ok('cover 关键分数', () => {
  assert.strictEqual(Rat.fracText(pipeV.k), '32/15');
  assert.strictEqual(Rat.fracText(pipeV.ox), '0');
  assert.strictEqual(Rat.fracText(pipeV.oy), '-3368/45');
});
const expV = Geometry.exportMap(Geometry.computeAll(pipeV, coverCfg.marks));
eqDeep('cover 导出与 Python 预言机一致', expV, { '1': [34, 30, 38, 42], '2': [54, 20, 64, 32] });

console.log('\n[3] 326 组 Python Fraction 夹具对拍');
let fixtureChecks = 0;
for (const c of fixtures.cases) {
  const pipe = Geometry.buildPipeline(c.config);
  // 管线标量
  for (const key of ['k', 'ox', 'oy', 'Wp', 'Hp']) {
    const got = Rat.fracText(pipe[key]);
    if (got !== c.pipe[key]) {
      console.error(`  ✗ 管道标量 ${c.name}.${key}: got ${got} want ${c.pipe[key]}`);
      process.exitCode = 1;
    }
    fixtureChecks++;
  }
  const results = Geometry.computeAll(pipe, c.config.marks);
  const gotMap = Geometry.exportMap(results);
  for (const [id, want] of Object.entries(c.expected)) {
    const got = gotMap[id];
    const same = Array.isArray(want)
      ? Array.isArray(got) && got.length === 4 && got.every((v, i) => v === want[i])
      : got === null;
    if (!same) {
      console.error(`  ✗ 案例 ${c.name} 角标 ${id}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
      process.exitCode = 1;
    }
    fixtureChecks++;
  }
  // 逆映射恒等：M -> S -> M 精确回到原点
  for (const [mx, my] of [[Rat.Rat(0), Rat.Rat(0)], [pipe.Mw, pipe.Mh], [Rat.parse('37/7'), Rat.parse('11/3')]]) {
    const [sx, sy] = Geometry.mapPoint(pipe.m2s, mx, my);
    const [bx, by] = Geometry.mapPoint(pipe.s2m, sx, sy);
    if (!Rat.eq(bx, mx) || !Rat.eq(by, my)) {
      console.error(`  ✗ 逆映射不恒等 ${c.name}: (${Rat.fracText(mx)},${Rat.fracText(my)}) -> (${Rat.fracText(bx)},${Rat.fracText(by)})`);
      process.exitCode = 1;
    }
    fixtureChecks++;
  }
}
if (process.exitCode !== 1) { passed++; console.log(`  ✓ ${fixtures.cases.length} 案例 / ${fixtureChecks} 项断言全部一致`); }

console.log('\n[4] 边界语义手测');
ok('完全落在监看外 → no-intersection → null', () => {
  const cfg = { clean: ['0', '0', '96', '64'], sar: '1', rotation: 0, monitor: [128, 112], fit: 'contain',
    marks: [{ id: 1, box: ['-40', '-40', '-10', '-10'] }] };
  const p = Geometry.buildPipeline(cfg);
  const r = Geometry.computeMark(p, cfg.marks[0]);
  assert.strictEqual(r.empty, true);
  assert.strictEqual(r.reason, 'no-intersection');
  assert.strictEqual(r.exportRect, null);
});
ok('交区存在但偶数内收后无面积 → even-collapse → null', () => {
  const cfg = { clean: ['0', '0', '16', '16'], sar: '1', rotation: 0, monitor: [16, 16], fit: 'contain',
    marks: [{ id: 1, box: ['7.2', '7.2', '8.1', '8.1'] }] };
  const p = Geometry.buildPipeline(cfg);
  const r = Geometry.computeMark(p, cfg.marks[0]);
  assert.strictEqual(r.empty, true);
  assert.strictEqual(r.reason, 'even-collapse');
  assert.strictEqual(r.exportRect, null);
});
ok('270° 满幅往返：偶数框原样回写', () => {
  const cfg = { clean: ['0', '0', '100', '60'], sar: '1', rotation: 270, monitor: [60, 100], fit: 'contain',
    marks: [{ id: 1, box: ['2', '2', '58', '98'] }] };
  const p = Geometry.buildPipeline(cfg);
  const r = Geometry.computeMark(p, cfg.marks[0]);
  assert.deepStrictEqual(r.exportRect, [2, 2, 98, 58]);
  assert.ok(r.exportRect.every((v) => v % 2 === 0));
});
ok('导出矩形均为左闭右开的偶整数', () => {
  for (const r of Geometry.computeAll(pipeC, sampleCfg.marks)) {
    const b = r.exportRect;
    assert.ok(b && b[0] < b[2] && b[1] < b[3]);
    assert.ok(b.every((v) => Number.isInteger(v) && v % 2 === 0));
  }
});

console.log('\n[5] PPM 解码与 ZIP 读取');
ok('master.ppm 96×64 且首像素正确', () => {
  const buf = fs.readFileSync(path.join(ROOT, 'samples', 'clean-window', 'master.ppm'));
  const img = PPM.decode(buf);
  assert.strictEqual(img.width, 96); assert.strictEqual(img.height, 64);
  assert.deepStrictEqual([img.data[0], img.data[1], img.data[2]], [0, 0, 200]);
  assert.strictEqual(img.data[((0 * 96 + 4) * 3) + 0], 20); // x=4,y=0 R=0x14
});
(async () => {
  try {
    const zipBuf = fs.readFileSync(path.join(ROOT, 'samples', 'clean-window-cases.zip'));
    const zip = await ZipIO.readZip(new Uint8Array(zipBuf));
    const picked = ZipIO.pickCaseFiles(zip);
    assert.ok(picked, '应选出 delivery.json 与 master.ppm');
    assert.deepStrictEqual(picked.config, sampleCfg);
    const ppmFromZip = PPM.decode(picked.ppmBytes);
    const ppmFromDisk = PPM.decode(fs.readFileSync(path.join(ROOT, 'samples', 'clean-window', 'master.ppm')));
    assert.strictEqual(ppmFromZip.width, ppmFromDisk.width);
    assert.ok(Buffer.from(ppmFromZip.data).equals(Buffer.from(ppmFromDisk.data)));
    passed++; console.log('  ✓ zip 解包 → 配置/PPM 与 samples/clean-window 一致');
  } catch (e) {
    console.error('  ✗ zip 测试失败\n    ' + (e.stack || e));
    process.exitCode = 1;
  }

  console.log('\n[6] 2 万角标性能与容量');
  const N = 20000;
  const bigMarks = [];
  let seed = 1234567;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 1; i <= N; i++) {
    const x = rnd() * 120, y = rnd() * 104;
    const w = 2 + rnd() * 30, h = 2 + rnd() * 24;
    bigMarks.push({ id: i, box: [x.toFixed(3), y.toFixed(3), (x + w).toFixed(3), (y + h).toFixed(3)] });
  }
  const bigCfg = { clean: sampleCfg.clean, sar: sampleCfg.sar, rotation: 90, monitor: [128, 112], fit: 'contain', marks: bigMarks };
  const t0 = process.hrtime.bigint();
  const bigPipe = Geometry.buildPipeline(bigCfg);
  const bigResults = Geometry.computeAll(bigPipe, bigMarks);
  const bigMap = Geometry.exportMap(bigResults);
  const t1 = process.hrtime.bigint();
  const ms = Number(t1 - t0) / 1e6;
  assert.strictEqual(Object.keys(bigMap).length, N);
  let nonNull = 0;
  for (const k of Object.keys(bigMap)) {
    const v = bigMap[k];
    if (v) { nonNull++; assert.ok(v.length === 4 && v.every((x) => Number.isInteger(x) && x % 2 === 0)); }
  }
  console.log(`  · ${N} 角标全管线 + 导出映射耗时 ${ms.toFixed(1)} ms（非空 ${nonNull}）`);
  assert.ok(ms < 1500, `2 万角标计算应 <1.5s，实际 ${ms}ms`);
  passed++; console.log('  ✓ 2 万角标计算/导出在预算内，schema 全部合法');

  console.log(`\n结果：${passed} 组断言通过${process.exitCode ? '，存在失败' : '，全部通过'}`);
  process.exit(process.exitCode || 0);
})();
