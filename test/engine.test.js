/*
 * 引擎对拍测试。期望值均为按规则手工整数演算得到，不调用引擎自身生成。
 * 运行：node test/engine.test.js
 */
const assert = require('assert');
const E = require('../engine.js');

let passed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (err) { console.error('  ✗ ' + name + '\n    ' + err.message); process.exitCode = 1; }
}

// ---------- 半值远离零：纯整数舍入 ----------
ok('round2SG 整除与符号', () => {
  assert.strictEqual(E.round2SG(0, 7), 0);
  assert.strictEqual(E.round2SG(12000, 3), 8000);   // 24000/3
  assert.strictEqual(E.round2SG(-12000, 3), -8000);
  assert.strictEqual(E.round2SG(5, 2), 5);
});
ok('round2SG 半值一律远离零', () => {
  assert.strictEqual(E.round2SG(1, 4), 1);    // +0.5 → +1
  assert.strictEqual(E.round2SG(-1, 4), -1);  // -0.5 → -1
  assert.strictEqual(E.round2SG(1, 2), 1);    // +0.5 → +1
  assert.strictEqual(E.round2SG(-1, 2), -1);  // -0.5 → -1
  assert.strictEqual(E.round2SG(3, 4), 2);    // 1.5 → 2
  assert.strictEqual(E.round2SG(-3, 4), -2);
  assert.strictEqual(E.round2SG(4000, 3), 2667);  // 2666.67 四舍五入
  assert.strictEqual(E.round2SG(8000, 3), 5333);
});

// ---------- 夹限 ----------
ok('两级夹限边界', () => {
  assert.strictEqual(E.clampWave(E.WAVE_LIMIT + 5), E.WAVE_LIMIT);
  assert.strictEqual(E.clampWave(-E.WAVE_LIMIT - 5), -E.WAVE_LIMIT);
  assert.strictEqual(E.clampI16(E.WAVE_LIMIT), 32767);
  assert.strictEqual(E.clampI16(-E.WAVE_LIMIT), -32768);
});

// ---------- 样本模型手工逐帧演算 ----------
const sample = {
  nodes: 3,
  tubes: [{ ends: [0, 1], delay: 63, g: 2 }, { ends: [1, 2], delay: 79, g: 1 }],
  frames: 12000, listen: 1,
  injections: [[0, 0, 6000]],
  events: [[110, 1, 1, 0], [430, 1, 1, 1]]
};
const R = E.simulate(sample);
const P = R.pressure;

ok('f=0 激励只在同帧成立，端0 发出 6000', () => {
  assert.deepStrictEqual([P[0][0], P[1][0], P[2][0]], [6000, 0, 0]);
  assert.deepStrictEqual([R.arrivals[0][0][0], R.arrivals[0][1][0]], [0, 0]);
  assert.strictEqual(R.reflected(0, 0, 0), 6000);
  assert.strictEqual(R.reflected(0, 1, 0), 0);
  assert.strictEqual(R.excAt(0, 0), 6000);
  assert.strictEqual(R.excAt(0, 1), 0);
});
ok('f=1..62 管内静默，压力全 0', () => {
  for (const f of [1, 2, 30, 62]) {
    assert.deepStrictEqual([P[0][f], P[1][f], P[2][f]], [0, 0, 0], 'f=' + f);
  }
});
ok('f=63 T0 波到达端1：g2:g1 节点分压 p1=8000，反送 2000', () => {
  assert.deepStrictEqual([P[0][63], P[1][63], P[2][63]], [0, 8000, 0]);
  assert.deepStrictEqual([R.arrivals[0][0][63], R.arrivals[0][1][63]], [0, 6000]);
  assert.strictEqual(R.reflected(0, 0, 63), 0);
  assert.strictEqual(R.reflected(0, 1, 63), 2000);
  // 同帧 T1 端0 把节点压力 8000 发向端2
  assert.deepStrictEqual([R.arrivals[1][0][63], R.arrivals[1][1][63]], [0, 0]);
  assert.strictEqual(R.reflected(1, 0, 63), 8000);
});
ok('f=79 T1 波仍在途（63 发出 + delay 79 = 142 才到）：全静默', () => {
  assert.deepStrictEqual([P[0][79], P[1][79], P[2][79]], [0, 0, 0]);
  assert.deepStrictEqual([R.arrivals[1][0][79], R.arrivals[1][1][79]], [0, 0]);
});
ok('f=126 T0 回波 2000 到达端0：p0=4000 并再次发出', () => {
  assert.deepStrictEqual([P[0][126], P[1][126], P[2][126]], [4000, 0, 0]);
  assert.deepStrictEqual([R.arrivals[0][0][126], R.arrivals[0][1][126]], [2000, 0]);
  assert.strictEqual(R.reflected(0, 0, 126), 2000);
});
ok('f=142 端2 已关：到达波 8000 原幅折回，空和节点 p2=0', () => {
  assert.strictEqual(R.isOpen(1, 1, 109), true);
  assert.strictEqual(R.isOpen(1, 1, 110), false);
  assert.strictEqual(R.isOpen(1, 1, 429), false);
  assert.strictEqual(R.isOpen(1, 1, 430), true);
  assert.deepStrictEqual([P[0][142], P[1][142], P[2][142]], [0, 0, 0]);
  assert.deepStrictEqual([R.arrivals[1][0][142], R.arrivals[1][1][142]], [0, 8000]);
  assert.strictEqual(R.reflected(1, 1, 142), 8000); // 关口 b=a，在途波未被删除
  assert.strictEqual(R.reflected(1, 0, 142), 0);
});
ok('f=189 二次到达端1：p1=round(8000/3)=2667，反送 667', () => {
  assert.strictEqual(P[1][189], 2667);
  assert.deepStrictEqual([R.arrivals[0][0][189], R.arrivals[0][1][189]], [0, 2000]);
  assert.strictEqual(R.reflected(0, 1, 189), 667);
});
ok('f=221 折回波回到节点1：p1=5333，端0 反送 -2667', () => {
  assert.deepStrictEqual([R.arrivals[1][0][221], R.arrivals[1][1][221]], [8000, 0]);
  assert.strictEqual(P[1][221], 5333);
  assert.strictEqual(R.reflected(1, 0, 221), -2667);
  assert.strictEqual(R.reflected(1, 1, 221), 0); // 仍关，b=a=0
});
ok('f=430 阀门重开后端口恢复开口语义', () => {
  assert.strictEqual(R.isOpen(1, 1, 430), true);
});

// ---------- 开放端倍压 + 往返时序（独立最小模型，delay=1）----------
ok('开放端 p=2a、b=a；回波 delay 帧后抵达发送端', () => {
  const one = E.simulate({
    nodes: 2,
    tubes: [{ ends: [0, 1], delay: 1, g: 1 }],
    frames: 4, listen: 0,
    injections: [[0, 0, 100]], events: []
  });
  const p0 = one.pressure[0], p1 = one.pressure[1];
  // f0: p0=100 发出；f1: 开放端1 p1=200 反送100；f2: 回波到端0 p0=200；f3 静默
  assert.deepStrictEqual([p0[0], p1[0]], [100, 0]);
  assert.strictEqual(one.reflected(0, 0, 0), 100);
  assert.deepStrictEqual([p0[1], p1[1]], [0, 200]);
  assert.deepStrictEqual([one.arrivals[0][0][1], one.arrivals[0][1][1]], [0, 100]);
  assert.strictEqual(one.reflected(0, 1, 1), 100);
  assert.deepStrictEqual([p0[2], p1[2]], [200, 0]);
  assert.deepStrictEqual([one.arrivals[0][0][2], one.arrivals[0][1][2]], [100, 0]);
  assert.strictEqual(one.reflected(0, 0, 2), 100);
  assert.deepStrictEqual([p0[3], p1[3]], [0, 200]);
});

// ---------- 同帧多事件按文件顺序 ----------
function valveOrderModel(events) {
  return E.simulate({
    nodes: 2,
    tubes: [{ ends: [0, 1], delay: 1, g: 1 }],
    frames: 2, listen: 0, injections: [], events: events
  });
}
ok('同帧事件稳定保持文件顺序：先开后关→关，先关后开→开', () => {
  const closeLast = valveOrderModel([[0, 0, 1, 1], [0, 0, 1, 0]]);
  assert.strictEqual(closeLast.isOpen(0, 1, 0), false);
  const openLast = valveOrderModel([[0, 0, 1, 0], [0, 0, 1, 1]]);
  assert.strictEqual(openLast.isOpen(0, 1, 0), true);
});

// ---------- 激励同帧相加、压力夹限、PCM 夹限 ----------
ok('同帧同点 injections 相加，节点压力先夹 ±2^23，PCM16 再夹', () => {
  const big = E.simulate({
    nodes: 2,
    tubes: [{ ends: [0, 1], delay: 1, g: 1 }],
    frames: 2, listen: 0,
    injections: [[0, 0, 9000000], [0, 0, 9000000]],
    events: []
  });
  assert.strictEqual(big.pressure[0][0], E.WAVE_LIMIT);
  const pcm = big.pcm16(0);
  assert.strictEqual(pcm[0], 32767);
  assert.strictEqual(pcm.length, 2);
});

// ---------- 校验 ----------
ok('非法模型被拒：25 管 / delay 0 / 自环 / 帧越界', () => {
  const base = { nodes: 2, frames: 4, listen: 0, injections: [], events: [] };
  assert.ok(E.validateModel(Object.assign({}, base, {
    tubes: Array.from({ length: 25 }, () => ({ ends: [0, 1], delay: 1, g: 1 }))
  })).errors.length > 0);
  assert.ok(E.validateModel(Object.assign({}, base, {
    tubes: [{ ends: [0, 1], delay: 0, g: 1 }]
  })).errors.length > 0);
  assert.ok(E.validateModel(Object.assign({}, base, {
    tubes: [{ ends: [1, 1], delay: 1, g: 1 }]
  })).errors.length > 0);
  assert.ok(E.validateModel(Object.assign({}, base, {
    tubes: [{ ends: [0, 1], delay: 1, g: 1 }],
    events: [[9, 0, 0, 0]]
  })).errors.length > 0);
  assert.strictEqual(E.validateModel(Object.assign({}, base, {
    tubes: [{ ends: [0, 1], delay: 1, g: 1 }]
  })).errors.length, 0);
});

// ---------- WAV 手工核头 ----------
ok('PCM16 WAV 头部与采样字节符合 RIFF 小端', () => {
  const wav = E.buildWav(new Int16Array([-32768, 0, 32767, 1]));
  const s = (o, n) => String.fromCharCode(...wav.subarray(o, o + n));
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.strictEqual(s(0, 4), 'RIFF');
  assert.strictEqual(dv.getUint32(4, true), 36 + 8);
  assert.strictEqual(s(8, 4), 'WAVE');
  assert.strictEqual(s(12, 4), 'fmt ');
  assert.strictEqual(dv.getUint16(20, true), 1);
  assert.strictEqual(dv.getUint16(22, true), 1);
  assert.strictEqual(dv.getUint32(24, true), 48000);
  assert.strictEqual(dv.getUint32(28, true), 96000);
  assert.strictEqual(dv.getUint16(32, true), 2);
  assert.strictEqual(dv.getUint16(34, true), 16);
  assert.strictEqual(s(36, 4), 'data');
  assert.strictEqual(dv.getUint32(40, true), 8);
  assert.strictEqual(dv.getInt16(44, true), -32768);
  assert.strictEqual(dv.getInt16(46, true), 0);
  assert.strictEqual(dv.getInt16(48, true), 32767);
  assert.strictEqual(dv.getInt16(50, true), 1);
  assert.strictEqual(wav.length, 52);
});

console.log(process.exitCode ? '\n有测试失败' : ('\n全部通过：' + passed + ' 项'));
