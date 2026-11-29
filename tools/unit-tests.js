#!/usr/bin/env node
/*
 * 边界条件单元测试 + 128 节点压力测试。
 * 不依赖 Python，直接对照手算结果。  node tools/unit-tests.js
 */
'use strict';
const path = require('path');
const E = require(path.join(__dirname, '..', 'web', 'engine-core.js'));

let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log('✓ ' + name);
  } else {
    failed++;
    console.log('✗ ' + name + (detail ? '  ' + detail : ''));
  }
}
function approx(a, b, tol) {
  return Math.abs(a - b) <= (tol === undefined ? 1e-12 : tol);
}
const yieldTick = () => new Promise((r) => setImmediate(r));

async function main() {
  // 曲线: 节点 [0, L=10, R=20], [10, L=30, R=40]
  const cfg = E.validateConfig({
    curves: [[[0, 10, 20], [10, 30, 40]]],
    events: [],
  });
  const c = cfg.curves[0];

  // 节点本身取 R；同值在断点取右值
  check('节点 x=0 取 R=20', E.curveEval(c, 0) === 20);
  check('节点 x=10 取 R=40', E.curveEval(c, 10) === 40);
  // 外侧：首 L 常值、末 R 常值
  check('左端外侧取首 L=10', E.curveEval(c, -100) === 10);
  check('右端外侧取末 R=40', E.curveEval(c, 100) === 40);
  // 区间内：左 R(20) 线性到右 L(30)，中点 25
  check('区间中点 (20+30)/2=25', E.curveEval(c, 5) === 25);
  check('区间 1/4 点=22.5', E.curveEval(c, 2.5) === 22.5);
  // 恒等曲线
  check('curve0 恒等', E.curveEval(null, 12345.25) === 12345.25);

  // 积分：恒等曲线两点积分 = (x0+x1)/2（线性被积函数的解析结果）
  check('恒等积分=(x0+x1)/2', approx(E.integrate(2, 4, null, null), 3));
  // x 相等：0.5*(f0(x)+f1(x))
  check('x相等退化积分', approx(E.integrate(5, 5, c, null), 0.5 * (E.curveEval(c, 5) + 5)));

  // 常值曲线积分：被积函数恒为 K，积分=K
  const flat = E.validateConfig({ curves: [[[-1, 7, 7], [1, 7, 7]]], events: [] }).curves[0];
  check('常值曲线积分=K', approx(E.integrate(-50, 50, flat, flat), 7));

  // 含跳变曲线积分：x 从 -5 到 15 跨越两个节点，分段二次解析积分与分段数值积分对照
  const jump = E.validateConfig({
    curves: [[[0, 0, 100], [10, 200, 300]]], events: [],
  }).curves[0];
  {
    const x0 = -5, x1 = 15;
    const ana = E.integrate(x0, x1, jump, jump);
    const num = piecewiseNumeric(jump, jump, x0, x1);
    check('跳变曲线解析积分≈数值积分', approx(ana, num, 1e-6), `ana=${ana} num=${num}`);
  }

  // 两条不同曲线交叉加权积分的数值对照
  {
    const c1 = E.validateConfig({ curves: [[[-10, -8, -8], [10, 8, 8]]], events: [] }).curves[0];
    const c2 = jump;
    const x0 = -8, x1 = 12;
    const ana = E.integrate(x0, x1, c1, c2);
    const num = piecewiseNumeric(c1, c2, x0, x1);
    check('双曲线加权解析积分≈数值积分', approx(ana, num, 1e-5), `ana=${ana} num=${num}`);
  }

  // 舍入：半值远离零；1e-7 内的近半值也按半值
  check('round(0.5)=1', E.roundHalfAway(0.5) === 1);
  check('round(-0.5)=-1', E.roundHalfAway(-0.5) === -1);
  check('round(2.4999999) 距半值1e-7→3', E.roundHalfAway(2.4999999) === 3);
  check('round(2.5000001) 近半值→3', E.roundHalfAway(2.5000001) === 3);
  check('round(2.49999989) 距半值1.1e-7→2', E.roundHalfAway(2.49999989) === 2);
  check('round(-2.4999999) 距半值1e-7→-3', E.roundHalfAway(-2.4999999) === -3);
  check('round(100.5)=101', E.roundHalfAway(100.5) === 101);
  check('round(100.4999999)=101', E.roundHalfAway(100.4999999) === 101);
  check('round(100.4999998)=100', E.roundHalfAway(100.4999998) === 100);
  check('round(0)=0', E.roundHalfAway(0) === 0);
  check('饱和上界', E.saturatePCM16(40000) === 32767);
  check('饱和下界', E.saturatePCM16(-40000) === -32768);

  // 同帧多事件文件顺序 + 乱序排序 + 重置
  {
    const wav = {
      rate: 48000, channels: 1, frames: 10,
      pcm: [Int16Array.from({ length: 10 }, (_, i) => 100 * i)],
    };
    const conf = E.validateConfig({
      curves: [[[0, 0, 0], [100, 50, 50]]],
      events: [
        { frame: 5, reset: true },
        { frame: 2, gain: 2 },
        { frame: 2, curve: 1 },   // 同帧后一条切曲线
        { frame: 2, gain: 3 },     // 同帧最后一条 gain 生效
      ],
    });
    const { gainTbl, curveTbl, resetTbl } = E.buildFrameTables(conf.events, 10, 1);
    check('同帧最后 gain 生效', gainTbl[2] === 3 && gainTbl[1] === 65536);
    check('同帧 curve 生效', curveTbl[2] === 1 && curveTbl[1] === 0);
    check('乱序事件按帧排序', gainTbl[3] === 3);
    check('reset 标记', resetTbl[5] === 1 && resetTbl[4] === 0);
    const r = await E.processAll(wav, conf, { yield: yieldTick });
    // 重置帧 v、d 从零开始：帧5 的 d == v（prevV=prevD=0）
    const v5 = r.integral.v[0][5];
    const d5 = r.integral.d[0][5];
    check('重置帧 d==v', d5 === v5, `v5=${v5} d5=${d5}`);
    // 首帧同样 d==v
    check('首帧 d==v', r.integral.d[0][0] === r.integral.v[0][0]);
  }

  // 取消：置位 signal 必须抛出 cancelled，且不产生结果对象
  {
    const N = 500000;
    const wav = {
      rate: 48000, channels: 1, frames: N,
      pcm: [Int16Array.from({ length: N }, (_, i) => (i % 101) - 50)],
    };
    const conf = E.validateConfig({ curves: [[[-100, -50, -50], [100, 50, 50]]], events: [] });
    const signal = { cancelled: false };
    E._setCancelInterval(1024);
    let threw = null;
    try {
      await E.processAll(wav, conf, {
        signal,
        yield: yieldTick,
        onProgress: () => { signal.cancelled = true; },
      });
    } catch (e) {
      threw = e;
    }
    E._setCancelInterval(16384);
    check('取消抛 cancelled', threw !== null && threw.cancelled === true);
  }

  // 校验失败要带定位且不吞错
  {
    const bads = [
      [{ curves: [] }, /curves 数量/],
      [{ curves: [[[1, 0, 0]]] }, /2\.\.128/],
      [{ curves: [[[1, 0, 0], [1, 0, 0]]] }, /非严格递增/],
      [{ curves: [[[1, 0, 0], [2, 0, 999999]]] }, /端点值/],
      [{ curves: [[[1, 0, 0], [2, 0, 0]]], events: [{ frame: -1 }] }, /frame/],
      [{ curves: [[[1, 0, 0], [2, 0, 0]]], events: [{ frame: 0, gain: 0 }] }, /gain/],
      [{ curves: [[[1, 0, 0], [2, 0, 0]]], events: [{ frame: 0, reset: 1 }] }, /reset/],
      [{ curves: [[[1, 0, 0], [2, 0, 0]]], events: [{ frame: 0 }] }, /至少含/],
      [{ curves: [[[1, 0, 0], [2, 0, 0]]], events: [{ frame: 0, curve: 9 }] }, /不存在/],
    ];
    let allOk = true;
    for (const [raw, re] of bads) {
      try {
        E.validateConfig(raw);
        allOk = false;
        console.log('  未拒绝: ' + JSON.stringify(raw));
      } catch (e) {
        if (!re.test(e.message)) {
          allOk = false;
          console.log('  错误信息不匹配: ' + e.message);
        }
      }
    }
    check('非法配置全部拒绝且带信息', allOk);
  }

  // 128 节点压力：构造满节点曲线 + 大驱动，确保性能与正确性（分段数值积分对照）
  {
    const nodes = [];
    for (let i = 0; i < 128; i++) {
      const x = -524288 + Math.round((1048576 / 127) * i);
      nodes.push([x, (i * 7919) % 65537 - 32768, (i * 104729) % 65537 - 32768]);
    }
    const big = E.validateConfig({ curves: [nodes], events: [] }).curves[0];
    const x0 = -600000, x1 = 600000;   // 跨全部 128 节点
    const ana = E.integrate(x0, x1, big, big);
    const num = piecewiseNumeric(big, big, x0, x1);
    check('128 节点全跨积分≈分段数值积分', approx(ana, num, 1e-3), `ana=${ana} num=${num}`);

    // 计时：满节点曲线处理 100 万帧（两模式）
    const M = 1000000;
    const wav = {
      rate: 48000, channels: 1, frames: M,
      pcm: [Int16Array.from({ length: M }, (_, i) =>
        Math.round(30000 * Math.sin(i / 50)))],
    };
    const conf = E.validateConfig({ curves: [nodes], events: [{ frame: 0, gain: 1048576 }] });
    const t0 = Date.now();
    await E.processAll(wav, conf, { yield: yieldTick });
    const ms = Date.now() - t0;
    console.log(`  128 节点/百万帧两模式耗时 ${ms}ms`);
    check('128 节点压力可完成', ms < 60000);
  }

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}

/** 在节点切分后的连续开区间上做中点数值积分，避开跳变点本身。 */
function piecewiseNumeric(c0, c1, x0, x1) {
  const xs = [];
  for (const c of [c0, c1]) {
    if (c) for (const x of c.xs) if (x > x0 && x < x1) xs.push(x);
  }
  const cuts = [x0, ...xs, x1].sort((a, b) => a - b)
    .filter((v, i, a) => i === 0 || v !== a[i - 1]);
  const denom = x1 - x0;
  let total = 0;
  for (let s = 0; s < cuts.length - 1; s++) {
    const a = cuts[s], b = cuts[s + 1];
    const Ns = 4096;
    let acc = 0;
    for (let i = 0; i < Ns; i++) {
      const t = (i + 0.5) / Ns;          // 段内参数
      const x = a + (b - a) * t;
      const u = (x - x0) / denom;        // 全局 u，权重 (1-u)/u 必须用它
      acc += (1 - u) * E.curveEval(c0, x) + u * E.curveEval(c1, x);
    }
    total += (acc / Ns) * (b - a);
  }
  return total / denom;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
