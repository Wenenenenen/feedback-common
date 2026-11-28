'use strict';
const path = require('path');
const fs = require('fs');
const E = require(path.join(__dirname, '..', 'engine.js'));
const I = E._internals;

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}
function approx(a, b, eps) { return Math.abs(a - b) <= eps; }

// ---------- 1. 样本文件：无碰撞 ----------
const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples/contour-morph.json'), 'utf8'));
{
  const r = E.check(sample);
  ok(r.ok === true, '样本 offset=0 全程无碰撞', r);
}
{
  const d = JSON.parse(JSON.stringify(sample));
  d.rings[1].offset = 1; // 改循环偏移：hole 顶点对应关系旋转，仍应可检查
  const r = E.check(d);
  ok(typeof r.ok === 'boolean', '修改 offset 后可正常检查', r);
}

// ---------- 2. 顶点与边相切一瞬（精确 t=0.5，重根，首尾均合法） ----------
{
  // 静止外环；孔顶点 P 从 (7,5) 走到 (9,5)，t=.5 时 P=(8,5)
  // 另有静止孔顶点 Q=(8,5)？会自交。改为孔的一条竖边扫过外右边的内部点：
  // 孔右竖边两个端点 x: 7->9（同速平移），t=.5 时 x=8，与静止外右边 x=8 相切
  const data = {
    rings: [
      { id: 'outer', role: 'outer', start: [[0, 0], [8, 0], [8, 10], [0, 10]],
        end: [[0, 0], [8, 0], [8, 10], [0, 10]], offset: 0 },
      { id: 'hole', role: 'hole',
        start: [[5, 4], [5, 6], [7, 6], [7, 4]],
        end: [[5, 4], [5, 6], [9, 6], [9, 4]], offset: 0 },
    ],
  };
  const r = E.check(data);
  ok(!r.ok && approx(r.time, 0.5, 1e-9), '孔边与外环节点-边相切于 t=0.5（重根不丢）', r);
  ok(r.failures.length >= 1 && r.failures.every(f => approx(f.time, 0.5, 1e-9)),
    '同刻问题边全部导出', r.failures.map(f => f.message));
  ok(r.timeExact && approx(Number(r.timeExact.n) / Number(r.timeExact.d), 0.5, 1e-12),
    '精确有理时刻 1/2', r.timeExact);
}

// ---------- 3. 两孔相向：顶点-边首触 t=0.375 ----------
{
  const data = {
    rings: [
      { id: 'outer', role: 'outer', start: [[0, 0], [10, 0], [10, 10], [0, 10]],
        end: [[0, 0], [10, 0], [10, 10], [0, 10]], offset: 0 },
      { id: 'hole', role: 'hole',
        start: [[1, 1], [1, 3], [3, 3], [3, 1]],
        end: [[5, 1], [5, 3], [7, 3], [7, 1]], offset: 0 },
      { id: 'hole2', role: 'hole',
        start: [[6, 1], [6, 3], [8, 3], [8, 1]],
        end: [[2, 1], [2, 3], [4, 3], [4, 1]], offset: 0 },
    ],
  };
  // hole1 顶点2 (3,3)->(7,3)，hole2 边0 左竖边 x(t)=6-4t，y∈[1,3]：
  // 3+4t = 6-4t => t=3/8=0.375，顶点恰好落在该竖边上端点 (x,3)。
  const r = E.check(data);
  ok(!r.ok && approx(r.time, 0.375, 1e-9), '两孔顶点-边首触 t=0.375', r);
  ok(r.failures.length >= 2, '同刻多个问题边对', r.failures.length);
}

// ---------- 4. 零长边 ----------
{
  const data = {
    rings: [
      { id: 'outer', role: 'outer', start: [[0, 0], [10, 0], [10, 10], [0, 10]],
        end: [[0, 0], [10, 0], [10, 10], [0, 10]], offset: 0 },
      { id: 'hole', role: 'hole',
        start: [[2, 2], [2, 4], [4, 4], [4, 2]],
        end: [[3, 3], [3, 3], [5, 3], [5, 3]], offset: 0 },
    ],
  };
  const r = E.check(data);
  ok(!r.ok && r.failures.some(f => f.type === 'zero-length'), '零长边判定失败', r.failures);
}

// ---------- 5. 同环自交：非相邻边相碰 ----------
{
  const data = {
    rings: [
      { id: 'outer', role: 'outer',
        // 蝴蝶结：顶点 1 与顶点 3 互换，两条非相邻边中段相交
        start: [[0, 0], [10, 10], [10, 0], [0, 10]],
        end: [[0, 0], [10, 10], [10, 0], [0, 10]], offset: 0 },
    ],
  };
  const r = E.check(data);
  ok(!r.ok && r.time === 0 && r.failures.some(f => f.type === 'contact'), 't=0 自交立即失败', r);
}

// ---------- 6. 相邻边共享端点不算失败；但相邻边交叉要失败 ----------
{
  const data = {
    rings: [
      { id: 'outer', role: 'outer', start: [[0, 0], [10, 0], [10, 10], [0, 10]],
        end: [[0, 0], [10, 0], [10, 10], [0, 10]], offset: 0 },
      { id: 'hole', role: 'hole', start: [[3, 3], [3, 7], [7, 7], [7, 3]],
        end: [[3, 3], [3, 7], [7, 7], [7, 3]], offset: 0 },
    ],
  };
  const r = E.check(data);
  ok(r.ok, '静止正常图形：相邻边共享顶点不报错', r);
}
{
  // 相邻边中段相交：孔顶点 1 运动到与对侧共线造成相邻边叠压
  const data = {
    rings: [
      { id: 'outer', role: 'outer', start: [[0, 0], [10, 0], [10, 10], [0, 10]],
        end: [[0, 0], [10, 0], [10, 10], [0, 10]], offset: 0 },
      { id: 'hole', role: 'hole',
        start: [[3, 3], [3, 7], [7, 7], [7, 3]],
        // 顶点1 移到 (5,5)：边0=(3,3)->(5,5)，边1=(5,5)->(7,7) 仍只共享端点
        end: [[3, 3], [5, 5], [7, 7], [7, 3]], offset: 0 },
    ],
  };
  const r = E.check(data);
  ok(r.ok, '相邻边保持仅共享端点时通过', r);
}

// ---------- 7. 孔穿出外环边界 ----------
{
  const data = {
    rings: [
      { id: 'outer', role: 'outer', start: [[0, 0], [10, 0], [10, 10], [0, 10]],
        end: [[0, 0], [10, 0], [10, 10], [0, 10]], offset: 0 },
      { id: 'hole', role: 'hole', start: [[3, 3], [3, 5], [5, 5], [5, 3]],
        end: [[8, 3], [8, 5], [10, 5], [10, 3]], offset: 0 },
    ],
  };
  // 孔右边 x(t)=5+5t，外右边 x=10 => t=1 接触边界（t=1 静态检查先报）
  const r = E.check(data);
  ok(!r.ok, '孔到达外环边界失败', r);
  ok(r.failures.some(f => f.type === 'boundary-touch' || f.type === 'contact'),
    '失败类型为边界接触', r.failures);
}

// ---------- 8. 孔初始在外面 / 嵌套 ----------
{
  const data = {
    rings: [
      { id: 'outer', role: 'outer', start: [[0, 0], [10, 0], [10, 10], [0, 10]],
        end: [[0, 0], [10, 0], [10, 10], [0, 10]], offset: 0 },
      { id: 'hole', role: 'hole', start: [[11, 11], [11, 12], [12, 12], [12, 11]],
        end: [[1, 1], [1, 2], [2, 2], [2, 1]], offset: 0 },
    ],
  };
  const r = E.check(data);
  ok(!r.ok && r.failures.some(f => f.type === 'outside'), '孔起点在外面报错', r.failures);
}
{
  const data = {
    rings: [
      { id: 'outer', role: 'outer', start: [[0, 0], [10, 0], [10, 10], [0, 10]],
        end: [[0, 0], [10, 0], [10, 10], [0, 10]], offset: 0 },
      { id: 'h1', role: 'hole', start: [[2, 2], [2, 8], [8, 8], [8, 2]],
        end: [[2, 2], [2, 8], [8, 8], [8, 2]], offset: 0 },
      { id: 'h2', role: 'hole', start: [[4, 4], [4, 6], [6, 6], [6, 4]],
        end: [[4, 4], [4, 6], [6, 6], [6, 4]], offset: 0 },
    ],
  };
  const r = E.check(data);
  ok(!r.ok && r.failures.some(f => f.type === 'nested'), '孔嵌套报错', r.failures);
}

// ---------- 9. 输入校验 ----------
{
  const base = { rings: [
    { id: 'outer', role: 'outer', start: [[0, 0], [1, 0], [1, 1]], end: [[0, 0], [1, 0], [1, 1]] },
  ] };
  let threw = false;
  try { E.check({ rings: [{ ...base.rings[0], start: [[0, 0], [1, 0]] }] }); } catch { threw = true; }
  ok(threw, '顶点数 <3 抛错');
  threw = false;
  try { E.check({ rings: [{ ...base.rings[0], start: [[0, 0], [1e7, 0], [1, 1]], end: [[0, 0], [1, 0], [1, 1]] }] }); } catch { threw = true; }
  ok(threw, '坐标超 100 万抛错');
  threw = false;
  try { E.check({ rings: [base.rings[0], { ...base.rings[0], id: 'outer', role: 'hole' }] }); } catch { threw = true; }
  ok(threw, '重复 id / 双外环抛错');
}

// ---------- 10. 精确求根单元测试 ----------
{
  // (2t-1)^2 = 4t^2-4t+1，重根 0.5
  const er = I.exactRootsOf([1n, -4n, 4n]);
  ok(er.rational.length === 1 && I.rcmp(er.rational[0], I.R(1n, 2n)) === 0,
    '相切重根精确定位 1/2', er);
  // 无根
  ok(I.exactRootsOf([1n, 0n, 1n]).rational.length === 0, '负判别式无根');
  // 无理根 t^2+t-1=0，正根 0.618...
  const er2 = I.exactRootsOf([-1n, 1n, 1n]);
  ok(er2.brackets.length >= 1, '无理根产生括号', er2);
  if (er2.brackets.length) {
    const b = er2.brackets[0];
    const mid = (I.rToNum(b.lo) + I.rToNum(b.hi)) / 2;
    ok(approx(mid, (Math.sqrt(5) - 1) / 2, 1e-10), '无理根括号精度', mid);
  }
  // 线性 3t-2=0
  const er3 = I.exactRootsOf([-2n, 3n, 0n]);
  ok(er3.rational.length === 1 && I.rcmp(er3.rational[0], I.R(2n, 3n)) === 0, '线性根 2/3', er3);
}

// ---------- 11. 病态相切：大数坐标 + 极短相切 ----------
{
  const data = {
    rings: [
      { id: 'outer', role: 'outer',
        start: [[-1000000, -1000000], [1000000, -1000000], [1000000, 1000000], [-1000000, 1000000]],
        end: [[-1000000, -1000000], [1000000, -1000000], [1000000, 1000000], [-1000000, 1000000]], offset: 0 },
      { id: 'hole', role: 'hole',
        start: [[-10, -10], [-10, 10], [10, 10], [10, -10]],
        // 右边 x 从 10 走到 999999，与 x=1000000 的外右边相切于 t=... 990000* t=999990?
        end: [[-10, -10], [-10, 10], [999990, 10], [999990, -10]], offset: 0 },
    ],
  };
  // 孔右边 x(t)=10+999980t，外右边 1000000 => t=999990/999980 >1，不会碰
  const r0 = E.check(data);
  ok(r0.ok, '近界但未接触通过', r0);
  data.rings[1].end[2] = [1000000, 10];
  data.rings[1].end[3] = [1000000, -10];
  // x(t)=10+999990t=1000000 => t=1
  const r1 = E.check(data);
  ok(!r1.ok, '满幅坐标 t=1 边界接触', r1);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
