// crosscheck.test.js — 与独立 Python 暴力参考 tests/reference.py 差分对拍
// 先调用 python3 重新生成夹具与期望，再用 src/engine.js 逐查询比对（容差 1e-9，远严于 1e-6）。
// 运行：node tests/crosscheck.test.js （需要 python3；也可 npm run test:crosscheck）
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const E = require('../src/engine.js');

const ROOT = path.join(__dirname, '..');
try {
  execFileSync('python3', ['-I', path.join(__dirname, 'reference.py')], { cwd: ROOT, stdio: 'inherit' });
} catch (e) {
  console.error('无法运行 Python 参考实现，跳过差分测试：', e.message);
  process.exit(0); // 纯 Node 主测试套件不依赖 Python
}

const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'diff-cases.json'), 'utf8'));
const expected = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'diff-expected.json'), 'utf8'));
const expByName = new Map(expected.map((e) => [e.name, e.expected]));

let compared = 0;
let maxNumErr = 0;
for (const c of cases) {
  const exp = expByName.get(c.name);
  assert.ok(exp, '缺少期望：' + c.name);
  const got = E.runTransfer(c).results;
  assert.strictEqual(got.length, exp.length, c.name + ' 查询数不一致');
  for (let i = 0; i < exp.length; i++) {
    const g = got[i], x = exp[i];
    compared++;
    assert.strictEqual(g.queryId, x.queryId, c.name + ' q' + i + ' id 顺序');
    assert.strictEqual(g.hit, x.hit,
      `${c.name} q=${x.queryId} hit 不一致：js=${g.hit} face=${g.faceId} reason=${g.reason} vs py=${x.hit} face=${x.faceId}`);
    if (!x.hit) continue;
    assert.strictEqual(g.faceId, x.faceId,
      `${c.name} q=${x.queryId} 面号不一致：js=#${g.faceId} d2=${g.d2} vs py=#${x.faceId} d2=${x.d2}`);
    const pairs = [
      ['d2', g.d2, x.d2],
      ['point0', g.point[0], x.point[0]], ['point1', g.point[1], x.point[1]], ['point2', g.point[2], x.point[2]],
      ['w0', g.barycentric[0], x.barycentric[0]], ['w1', g.barycentric[1], x.barycentric[1]], ['w2', g.barycentric[2], x.barycentric[2]],
      ['c0', g.color[0], x.color[0]], ['c1', g.color[1], x.color[1]], ['c2', g.color[2], x.color[2]],
    ];
    for (const [k, a, b] of pairs) {
      const err = Math.abs(a - b);
      maxNumErr = Math.max(maxNumErr, err);
      assert.ok(err < 1e-9, `${c.name} q=${x.queryId} ${k} 误差 ${err}：js=${a} py=${b}`);
    }
    // 重心权和为 1
    const wsum = g.barycentric.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(wsum - 1) < 1e-12, c.name + ' 重心和 ' + wsum);
  }
  console.log('  ✓ ' + c.name + '（' + exp.length + ' 查询）');
}
console.log(`\n差分对拍通过：${cases.length} 个场景、${compared} 个查询，最大数值误差 ${maxNumErr.toExponential(3)}（验收限 1e-6）`);
if (maxNumErr > 1e-9) process.exit(1);
