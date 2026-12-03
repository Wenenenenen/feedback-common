/* 引擎规则测试:node test/engine.test.js */
'use strict';
const Engine = require('../engine.js');
const fs = require('fs');
const path = require('path');

let failures = 0;
function ok(cond, msg) {
  if (cond) { console.log('  ok - ' + msg); }
  else { failures++; console.error('  FAIL - ' + msg); }
}
function eq(a, b, msg) { ok(a === b, msg + ' (期望 ' + b + ', 实际 ' + a + ')'); }

function doc(frames, modes, edges, events) {
  return Engine.normalize({ frames, modes, edges, events });
}
function pcmAt(track, f) { return [track.pcm[2 * f], track.pcm[2 * f + 1]]; }

console.log('roundDiv1024 取整(中点远离零)');
eq(Engine.roundDiv1024(0), 0, '0 -> 0');
eq(Engine.roundDiv1024(511), 0, '511 -> 0');
eq(Engine.roundDiv1024(512), 1, '512 -> 1');
eq(Engine.roundDiv1024(1536), 2, '1536 -> 2');
eq(Engine.roundDiv1024(-511), 0, '-511 -> 0');
eq(Engine.roundDiv1024(-512), -1, '-512 -> -1(中点远离零)');
eq(Engine.roundDiv1024(-1536), -2, '-1536 -> -2');

console.log('单振型递推');
{
  // a=1024(1倍),b=0,out=[1024,1024],帧0激励1 -> 恒为1
  const d = doc(4, [{ a: 1024, b: 0, out: [1024, 1024] }], [], [[0, 'hit', 0, 1]]);
  const t = Engine.render(d);
  for (let f = 0; f < 4; f++) eq(t.pcm[2 * f], 1, 'a=1024 帧' + f + ' L=1');
}
{
  // a=1536(1.5倍): 1,2,3,5,8(四舍五入中点远离零)
  const d = doc(5, [{ a: 1536, b: 0, out: [1024, 0] }], [], [[0, 'hit', 0, 1]]);
  const t = Engine.render(d);
  const want = [1, 2, 3, 5, 8];
  for (let f = 0; f < 5; f++) eq(t.pcm[2 * f], want[f], 'a=1536 帧' + f + '=' + want[f]);
}
{
  // 负激励: -1,-2,-3,-5,-8
  const d = doc(5, [{ a: 1536, b: 0, out: [1024, 0] }], [], [[0, 'hit', 0, -1]]);
  const t = Engine.render(d);
  const want = [-1, -2, -3, -5, -8];
  for (let f = 0; f < 5; f++) eq(t.pcm[2 * f], want[f], '负激励 帧' + f + '=' + want[f]);
}
{
  // b(两拍前): a=0,b=1024 -> 值隔拍传递
  const d = doc(5, [{ a: 0, b: 1024, out: [1024, 0] }], [], [[0, 'hit', 0, 7]]);
  const t = Engine.render(d);
  const want = [7, 0, 7, 0, 7];
  for (let f = 0; f < 5; f++) eq(t.pcm[2 * f], want[f], 'b递推 帧' + f + '=' + want[f]);
}

console.log('clear:重置两拍历史与此前累积激励');
{
  // 帧0激励5 -> 5,5;帧2 clear -> 0,0
  const d = doc(4, [{ a: 1024, b: 0, out: [1024, 0] }], [], [[0, 'hit', 0, 5], [2, 'clear', 0]]);
  const t = Engine.render(d);
  const want = [5, 5, 0, 0];
  for (let f = 0; f < 4; f++) eq(t.pcm[2 * f], want[f], 'clear 帧' + f + '=' + want[f]);
}
{
  // 同帧按文件顺序: hit 1000 -> clear -> hit 5,该帧激励为5
  const d = doc(2, [{ a: 0, b: 0, out: [1024, 0] }], [],
    [[0, 'hit', 0, 1000], [0, 'clear', 0], [0, 'hit', 0, 5]]);
  const t = Engine.render(d);
  eq(t.pcm[0], 5, '同帧 hit-clear-hit 后激励为5');
}
{
  // 同帧多 hit 累积
  const d = doc(1, [{ a: 0, b: 0, out: [1024, 0] }], [], [[0, 'hit', 0, 3], [0, 'hit', 0, 4]]);
  const t = Engine.render(d);
  eq(t.pcm[0], 7, '同帧两次 hit 激励累加为7');
}

console.log('耦合边:读同一份历史');
{
  // m0: a=b=0,out=[0,0]; m1: a=b=0,out=[1024,0]; 边 0->1 g=1024
  // 帧0: m0=3,m1=0(边读更新前的m0=0); 帧1: m1=3; 帧2: m1=0
  const d = doc(3,
    [{ a: 0, b: 0, out: [0, 0] }, { a: 0, b: 0, out: [1024, 0] }],
    [[0, 1, 1024]], [[0, 'hit', 0, 3]]);
  const t = Engine.render(d);
  eq(t.pcm[0], 0, '耦合 帧0 L=0(读旧历史)');
  eq(t.pcm[2], 3, '耦合 帧1 L=3');
  eq(t.pcm[4], 0, '耦合 帧2 L=0');
}

console.log('set / edge 事件当帧生效');
{
  const d = doc(3, [{ a: 0, b: 0, out: [1024, 0] }], [], [[0, 'hit', 0, 7], [1, 'set', 0, 1024, 0]]);
  const t = Engine.render(d);
  eq(t.pcm[0], 7, 'set前 帧0=7(激励直入)');
  eq(t.pcm[2], 7, 'set后 帧1=7(a当帧生效)');
  eq(t.pcm[4], 7, 'set后 帧2=7');
}
{
  const d = doc(3,
    [{ a: 0, b: 0, out: [0, 0] }, { a: 0, b: 0, out: [1024, 0] }],
    [[0, 1, 0]], [[0, 'hit', 0, 3], [1, 'edge', 0, 1, 1024]]);
  // 帧1先应用 edge 事件(g:0->1024)再更新,故当帧即读到 m0 的一拍前值3
  const t = Engine.render(d);
  eq(t.pcm[2], 3, 'edge改g当帧生效 帧1=3');
  eq(t.pcm[4], 0, 'edge改g后 帧2=0(m0历史已归零)');
}

console.log('限幅:有符号31位与PCM16');
{
  // a=2048,激励2^20 -> 每帧翻倍,夹到 2^30-1;out=2048 -> PCM 夹到 32767
  const d = doc(15, [{ a: 2048, b: 0, out: [2048, -2048] }], [], [[0, 'hit', 0, 1 << 20]]);
  const t = Engine.render(d);
  const info = Engine.inspect(d, t, 14);
  eq(info.values[0], (1 << 30) - 1, '振型夹到 2^30-1');
  eq(t.pcm[2 * 14], 32767, 'L 夹到 32767');
  eq(t.pcm[2 * 14 + 1], -32768, 'R 夹到 -32768');
}

console.log('定位 inspect 与整轨一致(随机文档)');
{
  // 确定性 PRNG
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const ri = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const M = 8, F = 20000;
  const modes = [];
  for (let i = 0; i < M; i++) modes.push({ a: ri(-2048, 2048), b: ri(-2048, 2048), out: [ri(-2048, 2048), ri(-2048, 2048)] });
  const edges = [];
  const used = new Set();
  while (edges.length < 20) {
    const s = ri(0, M - 1), d2 = ri(0, M - 1), k = s * 32 + d2;
    if (!used.has(k)) { used.add(k); edges.push([s, d2, ri(-2048, 2048)]); }
  }
  const events = [];
  for (let i = 0; i < 300; i++) {
    const f = ri(0, F - 1), r = rnd();
    if (r < 0.6) events.push([f, 'hit', ri(0, M - 1), ri(-(1 << 20), 1 << 20)]);
    else if (r < 0.7) events.push([f, 'clear', ri(0, M - 1)]);
    else if (r < 0.85) events.push([f, 'set', ri(0, M - 1), ri(-2048, 2048), ri(-2048, 2048)]);
    else { const e = edges[ri(0, edges.length - 1)]; events.push([f, 'edge', e[0], e[1], ri(-2048, 2048)]); }
  }
  const d = doc(F, modes, edges, events);
  const t = Engine.render(d);
  let allOk = true;
  for (let i = 0; i < 200; i++) {
    const f = ri(0, F - 1);
    const info = Engine.inspect(d, t, f);
    if (info.L !== t.pcm[2 * f] || info.R !== t.pcm[2 * f + 1]) allOk = false;
    // 激励与手工累积一致
    const exc = new Array(M).fill(0);
    // 注意:clear 会重置,需按文件顺序重放该帧事件
    for (const ev of info.events) {
      if (ev.op === 'hit') exc[ev.mode] += ev.value;
      else if (ev.op === 'clear') exc[ev.mode] = 0;
    }
    for (let m = 0; m < M; m++) if (info.exc[m] !== exc[m]) allOk = false;
  }
  ok(allOk, '200个随机样本:双耳码值与整轨一致、激励与事件重放一致');
  // 确定性:同一文档渲染两次字节一致
  const t2 = Engine.render(d);
  ok(Buffer.from(t.pcm.buffer).equals(Buffer.from(t2.pcm.buffer)), '同一文档两次渲染字节一致');
}

console.log('示例文件 samples/coupled-plate.json');
{
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'coupled-plate.json'), 'utf8'));
  const d = Engine.normalize(raw);
  const t0 = process.hrtime.bigint();
  const t = Engine.render(d);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('  渲染耗时 ' + ms.toFixed(1) + ' ms');
  // 手算: 帧0 m0=1500,m1=0 -> L=round(1500*320/1024)=round(468.75)=469, R=round(1500*100/1024)=round(146.48)=146
  eq(t.pcm[0], 469, '示例 帧0 L=469');
  eq(t.pcm[1], 146, '示例 帧0 R=146');
  // 帧1: m0=round(1990*1500/1024)=round(2915.04)=2915; m1=round(8*1500/1024)=round(11.72)=12
  // L=round((2915*320+12*110)/1024)=round(934120/1024)=round(912.23)=912
  // R=round((2915*100+12*350)/1024)=round(295700/1024)=round(288.77)=289
  eq(t.pcm[2], 912, '示例 帧1 L=912');
  eq(t.pcm[3], 289, '示例 帧1 R=289');
  const t2 = Engine.render(d);
  ok(Buffer.from(t.pcm.buffer).equals(Buffer.from(t2.pcm.buffer)), '示例两次渲染字节一致');
}

console.log('WAV 导出与区间一致性');
{
  const d = doc(1000, [{ a: 1536, b: -1000, out: [500, -700] }], [], [[0, 'hit', 0, 12345], [500, 'hit', 0, -9999]]);
  const t = Engine.render(d);
  const s = 100, e = 400;
  const wav = new DataView(Engine.encodeWav(t.pcm, s, e));
  eq(wav.getUint32(24, true), 48000, 'WAV 采样率 48000');
  eq(wav.getUint16(22, true), 2, 'WAV 双声道');
  eq(wav.getUint16(34, true), 16, 'WAV 16位');
  eq(wav.getUint32(40, true), (e - s) * 4, 'WAV 数据长度');
  let same = true;
  for (let i = 0; i < (e - s) * 2; i++) {
    if (wav.getInt16(44 + i * 2, true) !== t.pcm[s * 2 + i]) { same = false; break; }
  }
  ok(same, '导出区间与整轨相应区间逐样本一致');
}

console.log('满负荷性能:32振型/64边/8万事件/30秒');
{
  let seed = 999;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const ri = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const M = 32, F = 48000 * 30;
  const modes = [];
  for (let i = 0; i < M; i++) modes.push({ a: ri(-2048, 2048), b: ri(-2048, 2048), out: [ri(-2048, 2048), ri(-2048, 2048)] });
  const edges = [];
  const used = new Set();
  while (edges.length < 64) {
    const s = ri(0, M - 1), d2 = ri(0, M - 1), k = s * 32 + d2;
    if (!used.has(k)) { used.add(k); edges.push([s, d2, ri(-2048, 2048)]); }
  }
  const events = [];
  for (let i = 0; i < 80000; i++) {
    const f = ri(0, F - 1), r = rnd();
    if (r < 0.7) events.push([f, 'hit', ri(0, M - 1), ri(-(1 << 20), 1 << 20)]);
    else if (r < 0.8) events.push([f, 'clear', ri(0, M - 1)]);
    else if (r < 0.9) events.push([f, 'set', ri(0, M - 1), ri(-2048, 2048), ri(-2048, 2048)]);
    else { const e = edges[ri(0, edges.length - 1)]; events.push([f, 'edge', e[0], e[1], ri(-2048, 2048)]); }
  }
  const d = doc(F, modes, edges, events);
  const t0 = process.hrtime.bigint();
  const t = Engine.render(d);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('  整轨渲染 ' + ms.toFixed(0) + ' ms(预算 8000 ms)');
  ok(ms < 8000, '整轨渲染在8秒内');
  const i0 = process.hrtime.bigint();
  for (let i = 0; i < 100; i++) Engine.inspect(d, t, ri(0, F - 1));
  const ims = Number(process.hrtime.bigint() - i0) / 1e6 / 100;
  console.log('  单次定位 ' + ims.toFixed(2) + ' ms(预算 200 ms)');
  ok(ims < 200, '任意样本定位在200毫秒内');
}

console.log(failures === 0 ? '\n全部通过' : '\n' + failures + ' 项失败');
process.exit(failures === 0 ? 0 : 1);
