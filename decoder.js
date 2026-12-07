// ADPCM 循环解码器 —— 浏览器与 Node 共用的纯函数模块。
// 不依赖任何现成 ADPCM 库，按 samples/loop-adpcm.json 的「约定」逐码解码。

export const SAMPLE_RATE = 48000;
export const MAX_SECONDS = 60;
export const MAX_FRAMES = SAMPLE_RATE * MAX_SECONDS;

// 事件标志（trace 用）
export const EV_HEADER = 1;   // 该帧装入了块头
export const EV_WRAP = 2;     // 该帧是循环回绕入口
export const EV_RESTORE = 4;  // 回绕时恢复了首次到达起点的状态

// 把 blocks 展开成源帧序列：每字节低半字节先读，只消费 n 个有效码。
export function buildSource(spec) {
  const blockStarts = [];
  let total = 0;
  for (const b of spec.blocks) { blockStarts.push(total); total += b.n; }

  const codes = new Uint8Array(total);
  const blockOf = new Int32Array(total);
  let f = 0;
  spec.blocks.forEach((b, bi) => {
    const hex = b.hex;
    let got = 0;
    for (let k = 0; k + 1 < hex.length && got < b.n; k += 2) {
      const byte = parseInt(hex.slice(k, k + 2), 16);
      if (Number.isNaN(byte)) throw new Error(`块 ${bi} 含非法 hex 字节 @${k}`);
      codes[f] = byte & 15; blockOf[f] = bi; f++; got++;       // 低半字节先
      if (got < b.n) { codes[f] = (byte >> 4) & 15; blockOf[f] = bi; f++; got++; }
    }
    if (got !== b.n) throw new Error(`块 ${bi} 有效码不足：${got}/${b.n}`);
  });

  const headerAt = new Map(); // 源帧号 -> {p, i, block}
  spec.blocks.forEach((b, bi) => headerAt.set(blockStarts[bi], { p: b.p, i: b.i, block: bi }));
  return { codes, blockOf, blockStarts, headerAt, total };
}

// 播放顺序（源帧号流）：首轮 0..loopEnd-1，然后 wraps 次 loopStart..loopEnd-1，
// 最后接 loopEnd..total-1 的其余源帧。
export function* playOrder(total, loopStart, loopEnd, wraps) {
  for (let f = 0; f < loopEnd; f++) yield [f, 0];
  for (let w = 0; w < wraps; w++)
    for (let f = loopStart; f < loopEnd; f++) yield [f, w + 1];
  for (let f = loopEnd; f < total; f++) yield [f, -1];
}

// 完整解码。opts: { loopStart, loopEnd, wraps, mode: 'restore'|'tail', maxFrames? }
// 返回 { samples, srcFrame, code, preP, preI, block, event, firstState, capped }，
// 全部按输出帧对齐，试听与 WAV 导出共用同一份结果，保证任意区间一致。
export function decode(spec, opts) {
  const src = buildSource(spec);
  const steps = spec.steps, indexDelta = spec.index_delta;
  const { loopStart, loopEnd, wraps, mode } = opts;
  const maxFrames = Math.min(opts.maxFrames ?? MAX_FRAMES, MAX_FRAMES);

  if (!(0 <= loopStart && loopStart < loopEnd && loopEnd <= src.total))
    throw new Error(`半开循环区间非法：[${loopStart}, ${loopEnd})，源帧共 ${src.total}`);
  if (!Number.isInteger(wraps) || wraps < 0)
    throw new Error(`回绕次数非法：${wraps}`);
  if (mode !== 'restore' && mode !== 'tail')
    throw new Error(`未知回绕模式：${mode}`);

  const estimate = src.total + wraps * (loopEnd - loopStart);
  const outLen = Math.min(estimate, maxFrames);
  const samples  = new Int16Array(outLen);
  const srcFrame = new Int32Array(outLen);
  const code     = new Uint8Array(outLen);
  const preP     = new Int32Array(outLen);
  const preI     = new Uint8Array(outLen);
  const block    = new Int32Array(outLen);
  const event    = new Uint8Array(outLen);

  let p = 0, i = 0;
  let firstState = null; // 首次到达循环起点的状态：装完应装块头之后、解该码之前
  let o = 0;

  outer:
  for (const [f, pass] of playOrder(src.total, loopStart, loopEnd, wraps)) {
    let ev = 0;
    if (pass > 0 && f === loopStart) {
      // 循环回绕入口：即使起点正好是块首也不装块头，按所选模式处理
      ev |= EV_WRAP;
      if (mode === 'restore') { p = firstState.p; i = firstState.i; ev |= EV_RESTORE; }
      // mode === 'tail'：沿用循环尾状态，什么都不做
    } else {
      const hdr = src.headerAt.get(f);
      if (hdr) { p = hdr.p; i = hdr.i; ev |= EV_HEADER; } // 初次进入与普通跨块装块头
    }
    if (pass === 0 && f === loopStart) firstState = { p, i };

    const d = src.codes[f];
    const m = d & 7;
    preP[o] = p; preI[o] = i;
    const diff = Math.floor((2 * m + 1) * steps[i] / 8);
    p = (d & 8) ? p - diff : p + diff;
    if (p > 32767) p = 32767; else if (p < -32768) p = -32768; // 逐码钳位预测值
    i += indexDelta[m];
    if (i < 0) i = 0; else if (i >= steps.length) i = steps.length - 1; // 逐码钳位步长下标

    samples[o] = p;
    srcFrame[o] = f;
    code[o] = d;
    block[o] = src.blockOf[f];
    event[o] = ev;
    if (++o >= outLen) break outer;
  }

  if (outLen < estimate) { /* 触顶 60 秒，截断 */ }
  return {
    samples: samples.subarray(0, o), srcFrame: srcFrame.subarray(0, o),
    code: code.subarray(0, o), preP: preP.subarray(0, o), preI: preI.subarray(0, o),
    block: block.subarray(0, o), event: event.subarray(0, o),
    firstState, capped: estimate > maxFrames, frames: o,
  };
}

// PCM16 单声道 WAV 编码（与试听共用同一份 samples，区间必然一致）。
export function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const dataLen = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const ws = (off, s) => { for (let k = 0; k < s.length; k++) v.setUint8(off + k, s.charCodeAt(k)); };
  ws(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); ws(8, 'WAVE');
  ws(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);          // PCM
  v.setUint16(22, 1, true);          // 单声道
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ws(36, 'data'); v.setUint32(40, dataLen, true);
  for (let k = 0; k < samples.length; k++) v.setInt16(44 + k * 2, samples[k], true);
  return buf;
}
