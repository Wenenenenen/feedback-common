// SMF 0 型 MIDI 导出（MIDI 1.0 字节序：弯音低 7 位在前）
// 约定：480 PPQ、120 BPM；0 刻度发速度与 3 通道弯音灵敏度 RPN（2 半音 0 音分，然后取消 RPN）
// 同刻顺序：Note Off（通道升序）→ 弯音/回中（通道升序）→ Note On（通道升序）；起音前先发首弯音

const PPQ = 480;
const CENTER = 8192;

function vlq(value) {
  const bytes = [value & 0x7f];
  value >>= 7;
  while (value > 0) {
    bytes.push((value & 0x7f) | 0x80);
    value >>= 7;
  }
  return bytes.reverse();
}

function u16(v) {
  return [(v >> 8) & 0xff, v & 0xff];
}

function u32(v) {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function strBytes(s) {
  return [...s].map((c) => c.charCodeAt(0) & 0xff);
}

// bend 事件：En LSB 在前、MSB 在后
function bendBytes(midiChannelZeroBased, code14) {
  const lsb = code14 & 0x7f;
  const msb = (code14 >> 7) & 0x7f;
  return [0xe0 | midiChannelZeroBased, lsb, msb];
}

function noteOffBytes(ch0, key) {
  return [0x80 | ch0, key & 0x7f, 0x40];
}

function noteOnBytes(ch0, key, velocity) {
  return [0x90 | ch0, key & 0x7f, velocity & 0x7f];
}

function ccBytes(ch0, controller, value) {
  return [0xb0 | ch0, controller & 0x7f, value & 0x7f];
}

// notes: 已校验的音符；assignments: 每音 1..3 或 4（丢弃）
export function buildMidi(notes, assignments) {
  // 事件收集：{ tick, order, ch(0..2), bytes }
  // order: 0=RPN/meta 类（tick 0），1=NoteOff，2=Bend，3=NoteOn
  const events = [];

  // tick 0：速度 meta（500000 μs/拍 = 120 BPM）
  events.push({ tick: 0, order: 0, ch: -1, bytes: [0xff, 0x51, 0x03, 0x07, 0xa1, 0x20] });

  // tick 0：每通道 RPN 弯音灵敏度 2 半音 0 音分，然后取消 RPN 选中
  for (let ch0 = 0; ch0 < 3; ch0++) {
    const seq = [
      ccBytes(ch0, 100, 0), // RPN MSB = 0
      ccBytes(ch0, 101, 0), // RPN LSB = 0（弯音灵敏度）
      ccBytes(ch0, 6, 2),   // 数据入口 MSB = 2 半音
      ccBytes(ch0, 38, 0),  // 数据入口 LSB = 0 音分
      ccBytes(ch0, 100, 127), // 取消 RPN
      ccBytes(ch0, 101, 127),
    ];
    for (const b of seq) events.push({ tick: 0, order: 0, ch: ch0, bytes: b });
  }

  // 每通道的占用序列，用于判断衔接 vs 回中
  const byCh = [[], [], []];
  notes.forEach((nt, id) => {
    const ch = assignments[id];
    if (ch !== 4) byCh[ch - 1].push(id);
  });
  byCh.forEach((ids) => ids.sort((a, b) => notes[a].start - notes[b].start || a - b));

  byCh.forEach((ids, ch0) => {
    for (const id of ids) {
      const nt = notes[id];
      // 首弯音必须在 Note On 前
      events.push({ tick: nt.start, order: 2, ch: ch0, bytes: bendBytes(ch0, nt.bend[0][1]) });
      events.push({ tick: nt.start, order: 3, ch: ch0, bytes: noteOnBytes(ch0, nt.key, nt.velocity) });
      // 后续弯音点
      for (let k = 1; k < nt.bend.length; k++) {
        events.push({ tick: nt.bend[k][0], order: 2, ch: ch0, bytes: bendBytes(ch0, nt.bend[k][1]) });
      }
      events.push({ tick: nt.end, order: 1, ch: ch0, bytes: noteOffBytes(ch0, nt.key) });
    }
    // 回中判断：每个释放点若没有同刻同通道接手，则发中心码
    ids.forEach((id) => {
      const nt = notes[id];
      const handoff = ids.some((j) => j !== id && notes[j].start === nt.end);
      if (!handoff) {
        events.push({ tick: nt.end, order: 2, ch: ch0, bytes: bendBytes(ch0, CENTER) });
      }
    });
  });

  // 排序：刻度升序；同刻 order 升序；同组通道升序；RPN 内部顺序由 ch 与推入顺序保证
  events.sort((a, b) => (a.tick - b.tick) || (a.order - b.order) || (a.ch - b.ch));

  // 编码轨道体（可变长增量）
  const track = [];
  let lastTick = 0;
  for (const ev of events) {
    track.push(...vlq(ev.tick - lastTick));
    track.push(...ev.bytes);
    lastTick = ev.tick;
  }
  // 轨结束
  track.push(0x00, 0xff, 0x2f, 0x00);

  // 头部块 + 轨道块
  const header = [
    ...strBytes('MThd'),
    ...u32(6),
    ...u16(0), // format 0
    ...u16(1), // 单轨
    ...u16(PPQ),
  ];
  const trackChunk = [
    ...strBytes('MTrk'),
    ...u32(track.length),
    ...track,
  ];
  return new Uint8Array([...header, ...trackChunk]);
}

// 便捷下载（在浏览器环境调用）
export function downloadMidi(uint8, filename = 'bend-channel-score.mid') {
  const blob = new Blob([uint8], { type: 'audio/midi' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
