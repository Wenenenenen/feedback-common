// MIDI 导出字节级校验
import { buildMidi } from '../src/midi.mjs';
import { readFileSync } from 'node:fs';

function hex(u8) {
  return [...u8].map((b) => b.toString(16).padStart(2, '0')).join(' ');
}

function parseVlq(arr, i) {
  let v = 0;
  for (;;) {
    const b = arr[i++];
    v = (v << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return [v, i];
}

let failures = 0;
const eq = (cond, msg) => {
  if (!cond) { failures++; console.log('❌', msg); }
  else console.log('✅', msg);
};

// 构造两个音：同通道衔接（应计费用、不回中）+ 另一通道孤立音（结束回中）
const notes = [
  {
    start: 0, end: 240, key: 60, velocity: 90, score: 4, required: true,
    channels: [1, 2], bend: [[0, 8300], [120, 8500]],
    firstCode: 8300, lastCode: 8500,
  },
  {
    start: 240, end: 480, key: 67, velocity: 85, score: 5, required: true,
    channels: [1], bend: [[240, 8100], [360, 8192]],
    firstCode: 8100, lastCode: 8192,
  },
  {
    start: 0, end: 120, key: 72, velocity: 70, score: 2, required: false,
    channels: [1, 2, 3], bend: [[0, 8000]],
    firstCode: 8000, lastCode: 8000,
  },
];
// 分配：音0→通道1，音1→通道1（衔接），音2→通道3
const assignments = [1, 1, 3];
const midi = buildMidi(notes, assignments);
console.log('MIDI 长度', midi.length, '字节');
console.log(hex(midi));

// 1) 头部
eq(hex(midi.slice(0, 4)) === '4d 54 68 64', 'MThd 标识');
const headerLen = (midi[4] << 24 | midi[5] << 16 | midi[6] << 8 | midi[7]) >>> 0;
eq(headerLen === 6, '头长度 6');
eq(midi[8] === 0 && midi[9] === 0, 'format 0');
eq(midi[10] === 0 && midi[11] === 1, '单轨');
eq(midi[12] === 1 && midi[13] === 0xe0, '480 PPQ（01 e0）');
eq(hex(midi.slice(14, 18)) === '4d 54 72 6b', 'MTrk 标识');

// 2) 解析轨道事件
let i = 22; // 跳过 MThd(14) + MTrk 头(8)
const parsed = [];
let tick = 0;
while (i < midi.length) {
  let delta;
  [delta, i] = parseVlq(midi, i);
  tick += delta;
  const status = midi[i];
  if (status === 0xff) {
    const meta = midi[i + 1];
    const len = midi[i + 2];
    const data = midi.slice(i + 3, i + 3 + len);
    parsed.push({ tick, type: 'meta', meta, data: [...data] });
    i += 3 + len;
  } else if ((status & 0xf0) === 0xb0) {
    parsed.push({ tick, type: 'cc', ch: status & 0x0f, cc: midi[i + 1], val: midi[i + 2] });
    i += 3;
  } else if ((status & 0xf0) === 0xe0) {
    const lsb = midi[i + 1];
    const msb = midi[i + 2];
    parsed.push({ tick, type: 'bend', ch: status & 0x0f, code: (msb << 7) | lsb });
    i += 3;
  } else if ((status & 0xf0) === 0x90) {
    parsed.push({ tick, type: 'on', ch: status & 0x0f, key: midi[i + 1], vel: midi[i + 2] });
    i += 3;
  } else if ((status & 0xf0) === 0x80) {
    parsed.push({ tick, type: 'off', ch: status & 0x0f, key: midi[i + 1] });
    i += 3;
  } else {
    console.log('未知状态', status.toString(16), 'at', i);
    failures++;
    break;
  }
}
const last = parsed[parsed.length - 1];
eq(last.type === 'meta' && last.meta === 0x2f, '轨结束事件');

// 3) tick 0 速度
const tempo = parsed.find((e) => e.type === 'meta' && e.meta === 0x51);
eq(!!tempo && tempo.tick === 0 && hex(new Uint8Array(tempo.data)) === '07 a1 20', '120 BPM 速度事件');

// 4) 3 通道 RPN 序列
for (let ch = 0; ch < 3; ch++) {
  const rpns = parsed.filter((e) => e.type === 'cc' && e.ch === ch && e.tick === 0);
  const pairs = rpns.map((e) => [e.cc, e.val]);
  const want = [[100, 0], [101, 0], [6, 2], [38, 0], [100, 127], [101, 127]];
  eq(JSON.stringify(pairs) === JSON.stringify(want), `通道 ${ch + 1} RPN 灵敏度 2 半音并取消选中`);
}

// 5) 弯音编码：8300 → lsb 8300&0x7f, msb 8300>>7
const b0 = parsed.find((e) => e.type === 'bend' && e.ch === 0 && e.tick === 0);
eq(!!b0 && b0.code === 8300, `首弯音 8300 解码正确（实得 ${b0?.code}）`);

// 6) 同刻顺序：tick 240 通道0 先 off（音0结束）再 bend（音1首码 8100）再 on
const at240 = parsed.filter((e) => e.tick === 240 && e.ch === 0).map((e) => e.type);
eq(JSON.stringify(at240) === JSON.stringify(['off', 'bend', 'on']), '同刻 off→bend→on 顺序');

// 7) 衔接不回中：通道0 在 tick 240 没有中心码 8192
const ch0Center240 = parsed.some((e) => e.type === 'bend' && e.ch === 0 && e.tick === 240 && e.code === 8192);
eq(!ch0Center240, '衔接处不回中');

// 8) 孤立音结束回中：通道2（第三通道）tick 120 有中心码
const ch2Center = parsed.find((e) => e.type === 'bend' && e.ch === 2 && e.tick === 120 && e.code === 8192);
eq(!!ch2Center, '孤立音释放回中');

// 9) Note On 的 velocity 保留
const on60 = parsed.find((e) => e.type === 'on' && e.key === 60);
eq(!!on60 && on60.vel === 90, 'velocity 90 保留');

// 10) 丢弃音不出现：构造全丢场景
const midi2 = buildMidi(notes, [4, 4, 4]);
const hasNote = parsed.length; // 上一个文件
const parsed2 = [];
{
  let j = 22;
  let t2 = 0;
  while (j < midi2.length) {
    let d;
    [d, j] = parseVlq(midi2, j);
    t2 += d;
    const st = midi2[j];
    if (st === 0xff) { j += 3 + midi2[j + 2]; continue; }
    if ((st & 0xf0) === 0x90 || (st & 0xf0) === 0x80) {
      parsed2.push(st & 0xf0);
      j += 3;
    } else if ((st & 0xf0) === 0xe0 || (st & 0xf0) === 0xb0) {
      j += 3;
    } else break;
  }
}
eq(parsed2.length === 0, '全丢弃时无 Note 事件（仅 RPN/meta）');

console.log(failures === 0 ? '\n✅ MIDI 全部通过' : `\n❌ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
