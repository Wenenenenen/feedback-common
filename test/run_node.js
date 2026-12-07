/* Node 侧测试：样本回放 + 合成场景 + 输出 dump（供 Python 交叉验证） */
const fs = require('fs');
const path = require('path');
const E = require('../src/engine.js');

let failures = 0;
function assert(cond, msg) {
  if (cond) return;
  failures++;
  console.error('FAIL:', msg);
}
function approx(a, b, tol, msg) {
  assert(Math.abs(a - b) <= tol, `${msg} (got ${a}, want ${b})`);
}

/* ---------- 1. 舍入规则单测：半值远离零 ---------- */
assert(E.divRound(5, 2) === 3, 'divRound 5/2=3');
assert(E.divRound(-5, 2) === -3, 'divRound -5/2=-3');
assert(E.divRound(4, 2) === 2, 'divRound 4/2=2');
assert(E.divRound(-4, 2) === -2, 'divRound -4/2=-2');
assert(E.divRound(1, 3) === 0, 'divRound 1/3=0');
assert(E.divRound(-1, 3) === 0, 'divRound -1/3=0');
assert(E.divRound(32767 * 100 + 50, 100) === 32768, 'divRound generic');
assert(E.clampInt16(40000) === 32767 && E.clampInt16(-40000) === -32768, 'clamp');

/* ---------- 构造合成录音 ---------- */
function buildTrack(plan, block, blockCount) {
  const n = block * blockCount;
  const s = new Int16Array(n);
  for (let b = 0; b < blockCount; b++) {
    const v = plan[b];
    for (let i = 0; i < block; i++) s[b * block + i] = v;
  }
  return s;
}

/* ---------- 2. 切走又切回：旧 bug 复现场景 ---------- */
{
  const block = 100, fade = 400; // 淡化跨 4 块
  const H = 1000, L = 100; // high=900 low=500
  // ch0(pri2): 高 0..5，低 6..7，高 8..11；ch1(pri1): 低 0..5，高 6..9，低 10..11
  const p0 = [H,H,H,H,H,H, L,L, H,H,H,H];
  const p1 = [L,L,L,L,L,L, H,H,H,H, L,L];
  const cfg = {
    block, fade,
    tracks: [
      { name: 'mic0', samples: buildTrack(p0, block, 12), priority: 2, high: 900, low: 500 },
      { name: 'mic1', samples: buildTrack(p1, block, 12), priority: 1, high: 900, low: 500 },
    ],
  };
  const r = E.runMixer(cfg);
  const seatOf = b => r.blocks[b].seat;
  // 判门：ch0 块1 开门；块7 关门（连续两低 6,7）；块9 重开（连续两高 8,9）
  assert(r.blocks[0].channels[0].open === false, 'b0 ch0 closed (1 high)');
  assert(r.blocks[1].channels[0].open === true, 'b1 ch0 open (2 high)');
  assert(r.blocks[6].channels[0].open === true, 'b6 ch0 still open (1 low)');
  assert(r.blocks[7].channels[0].open === false, 'b7 ch0 closed (2 low)');
  assert(r.blocks[8].channels[0].open === false, 'b8 ch0 still closed (1 high)');
  assert(r.blocks[9].channels[0].open === true, 'b9 ch0 reopened (2 high)');
  // ch1 块7 开门、块11 关门
  assert(r.blocks[7].channels[1].open === true, 'b7 ch1 open');
  assert(r.blocks[10].channels[1].open === true, 'b10 ch1 still open (1 low)');
  assert(r.blocks[11].channels[1].open === false, 'b11 ch1 closed (2 low)');
  // 席位：块1..6=ch0，块7..10=ch1（块8 ch0未重开），块9 起 ch0
  assert(seatOf(1) === 0 && seatOf(6) === 0, 'seat ch0 early');
  assert(seatOf(7) === 1 && seatOf(8) === 1, 'seat flips to ch1');
  assert(seatOf(9) === 0, 'seat back to ch0 at b9');
  assert(seatOf(0) === -1, 'b0 no seat');

  // 关键：块9 ch0 重获席位时，淡化必须从“上一帧实际增益”起，而不是 0 或 32768
  const snap9 = r.blocks[9].channels[0].snapshot;
  // ch0 淡出从块7开始（from=32768,to=0），经过块7、8 共 200 帧：
  const gAtEndB8 = 32768 + E.divRound((0 - 32768) * 200, 400); // 16384
  assert(snap9.from === gAtEndB8 && gAtEndB8 === 16384, `fade resumes from actual gain ${snap9.from}`);
  assert(snap9.to === 32768, 're-seat target full');
  assert(snap9.elapsed === 0, 'new fade elapsed restarts');
  // 块7 切走那一刻 from 必须是实际满增益 32768
  assert(r.blocks[7].channels[0].snapshot.from === 32768, 'cut starts from actual full gain');

  // 同席不重启：块1..6 席位一直是 ch0，淡化一次性跨 4 块走到满并保持
  for (const b of [1,2,3,4]) {
    const s = r.blocks[b].channels[0].snapshot;
    assert(s.from === 0 && s.to === 32768, `b${b} ch0 same single fade continuing`);
  }
  assert(r.gainAt(5 * block, 0) === 32768, 'gain reaches full after exactly F frames');
  assert(r.gainAt(5 * block + 1, 0) === 32768 && r.gainAt(6 * block + 50, 0) === 32768, 'holds full without restart');
  // 任何帧增益都在 [0,32768]
  for (let f = 0; f < r.frames; f++) {
    for (let c = 0; c < 2; c++) {
      const g = r.gainAt(f, c);
      assert(g >= 0 && g <= 32768, `gain range f${f} c${c}=${g}`);
    }
  }
  // 空席块0：所有通道目标 0
  assert(r.blocks[0].channels.every(c => c.target === 0), 'empty seat all target 0');
  // 每块最多一个非零目标
  for (const b of r.blocks) {
    const nz = b.channels.filter(c => c.target !== 0).length;
    assert(nz <= 1, `b${b.index} at most one active target`);
  }
}

/* ---------- 3. 优先级 / 能量 / 通道号三级排序 ---------- */
{
  const block = 50, fade = 100, H = 1000, L = 100;
  const mk = amp => buildTrack(new Array(6).fill(amp), block, 6);
  // 三通道全高；ch1 优先级最高 → 席位 ch1
  let r = E.runMixer({ block, fade, tracks: [
    { name: 'a', samples: mk(H), priority: 1, high: 900, low: 500 },
    { name: 'b', samples: mk(H), priority: 3, high: 900, low: 500 },
    { name: 'c', samples: mk(H), priority: 1, high: 900, low: 500 },
  ]});
  assert(r.blocks[2].seat === 1, 'priority wins');
  // 同级 → 能量大者。ch0 振幅 1200，ch2 振幅 1000
  const big = buildTrack(new Array(6).fill(1200), block, 6);
  r = E.runMixer({ block, fade, tracks: [
    { name: 'a', samples: big, priority: 1, high: 900, low: 500 },
    { name: 'b', samples: mk(L), priority: 1, high: 900, low: 500 },
    { name: 'c', samples: mk(H), priority: 1, high: 900, low: 500 },
  ]});
  assert(r.blocks[2].seat === 0, 'energy tiebreak');
  // 同优先级同能量 → 小通道号
  r = E.runMixer({ block, fade, tracks: [
    { name: 'a', samples: mk(H), priority: 1, high: 900, low: 500 },
    { name: 'b', samples: mk(L), priority: 2, high: 900, low: 500 },
    { name: 'c', samples: mk(H), priority: 1, high: 900, low: 500 },
  ]});
  assert(r.blocks[2].seat === 0, 'channel index tiebreak');
}

/* ---------- 4. 中区不改变门状态，计数归零 ---------- */
{
  const block = 50, fade = 100;
  // 高、中、高 → 两次高不连续，不开门；高、高、中、高 → 块1开门后保持
  const H = 1000, M = 700, L = 100;
  const s0 = buildTrack([H,M,H,H,H,H], block, 6);
  const s1 = buildTrack(new Array(6).fill(L), block, 6);
  const r = E.runMixer({ block, fade, tracks: [
    { name: 'a', samples: s0, priority: 1, high: 900, low: 500 },
    { name: 'b', samples: s1, priority: 1, high: 900, low: 500 },
  ]});
  assert(r.blocks[0].channels[0].zone === 'H' && r.blocks[0].channels[0].highRun === 1, 'zone H run1');
  assert(r.blocks[1].channels[0].zone === 'M' && r.blocks[1].channels[0].highRun === 0, 'mid resets run');
  assert(r.blocks[2].channels[0].open === false, 'non-consecutive high no open');
  assert(r.blocks[3].channels[0].open === true, 'open after two consecutive high');
  assert(r.blocks[4].channels[0].open === true, 'stays open through high');
}

/* ---------- 5. 末块按实有帧数 ---------- */
{
  const block = 100, fade = 200;
  const full = buildTrack(new Array(3).fill(1000), block, 3); // 300 帧
  const short = full.slice(0, 250); // 250 帧，末块 50 帧
  const r = E.runMixer({ block, fade, tracks: [
    { name: 'a', samples: short, priority: 1, high: 900, low: 500 },
  ]});
  assert(r.blocks.length === 3, '3 blocks incl partial');
  assert(r.blocks[2].len === 50, 'partial block actual frame count');
  assert(r.blocks[2].channels[0].meanSquare === 1000000, 'partial block ms uses actual len');
  assert(r.output.length === 250, 'output length matches');
}

/* ---------- 6. 样本数据：完整跑 + dump 给 Python 交叉验证 ---------- */
const sampleDir = path.join(__dirname, '..', 'extracted', 'mixer-routing');
const routing = JSON.parse(fs.readFileSync(path.join(sampleDir, 'routing.json'), 'utf8'));
const parsed = routing.tracks.map(t => {
  const fileBuf = fs.readFileSync(path.join(sampleDir, t.file));
  const ab = fileBuf.buffer.slice(fileBuf.byteOffset, fileBuf.byteOffset + fileBuf.byteLength);
  const w = E.parseWav(ab);
  return { name: t.file, samples: w.samples, priority: t.priority, high: t.high, low: t.low };
});
const sampleResult = E.runMixer({ block: routing.block, fade: routing.fade, tracks: parsed });
assert(parsed.every(p => p.samples.length === parsed[0].samples.length), 'equal length');
assert(sampleResult.frames === 40037, 'sample frame count');
assert(sampleResult.blocks[sampleResult.blocks.length - 1].len === 40037 - 83 * 480, 'last partial block 197');

// 席位轨迹摘要
const seatTrace = sampleResult.blocks.map(b => b.seat).join('');
console.log('sample seat trace:', seatTrace);
console.log('sample blocks:', sampleResult.blocks.length, 'frames:', sampleResult.frames);

// dump：逐块记录 + 输出 raw（Int16 LE）
const dump = {
  block: routing.block, fade: routing.fade, frames: sampleResult.frames,
  tracks: routing.tracks.map(t => ({ file: t.file, priority: t.priority, high: t.high, low: t.low })),
  blocks: sampleResult.blocks.map(b => ({
    index: b.index, start: b.start, len: b.len, seat: b.seat, openList: b.openList, ranking: b.ranking,
    channels: b.channels.map(c => ({
      meanSquare: c.meanSquare, zone: c.zone, highRun: c.highRun, lowRun: c.lowRun,
      open: c.open, target: c.target, fadeState: c.fadeState,
      firstGain: c.firstGain, lastGain: c.lastGain, snapshot: c.snapshot,
    })),
  })),
};
fs.writeFileSync(path.join(__dirname, 'dump_node.json'), JSON.stringify(dump));
fs.writeFileSync(path.join(__dirname, 'dump_node_output.raw'), Buffer.from(sampleResult.output.buffer));

// 也导出一份 WAV 供人工试听检查
const wavBuf = Buffer.from(E.encodeWav(48000, sampleResult.output));
fs.writeFileSync(path.join(__dirname, 'dump_node_output.wav'), wavBuf);

if (failures === 0) console.log('\nAll Node assertions passed.');
else { console.error(`\n${failures} assertion(s) failed.`); process.exit(1); }
