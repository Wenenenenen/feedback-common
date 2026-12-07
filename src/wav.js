/*
 * WAV 读写（无第三方依赖）。
 *   - parsePcm16Wav：解析 48kHz 单声道 PCM16 WAV（含常见 chunk 对齐），
 *     返回 { sampleRate, channels, bitsPerSample, samples: Int16Array }。
 *   - encodePcm32Wav：把整数码数组写成单声道 PCM32（bitsPerSample=32）WAV，
 *     码值就是原录音同一整数码尺度，不做任何缩放 / 限幅。
 * 浏览器全局 CrossoverWav；Node 下 module.exports。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CrossoverWav = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function u8(buffer) {
    if (buffer instanceof Uint8Array) return buffer;
    if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
    if (buffer && buffer.buffer instanceof ArrayBuffer) {
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    throw new Error('WAV: 需要 ArrayBuffer / Uint8Array');
  }

  function readStr(view, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint8(off + i));
    return s;
  }

  /** 解析 PCM16 WAV。支持 WAVE_FORMAT_PCM(1) 与 WAVE_FORMAT_EXTENSIBLE(0xFFFE)。 */
  function parsePcm16Wav(buffer) {
    const bytes = u8(buffer);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 44 || readStr(dv, 0, 4) !== 'RIFF' || readStr(dv, 8, 4) !== 'WAVE') {
      throw new Error('WAV: 不是有效的 RIFF/WAVE 文件');
    }
    let off = 12;
    let fmt = null;
    let dataOff = -1;
    let dataLen = 0;
    while (off + 8 <= bytes.length) {
      const id = readStr(dv, off, 4);
      const size = dv.getUint32(off + 4, true);
      const body = off + 8;
      if (id === 'fmt ') {
        if (size < 16 || body + 16 > bytes.length) throw new Error('WAV: fmt chunk 截断');
        const formatTag = dv.getUint16(body + 0, true);
        const channels = dv.getUint16(body + 2, true);
        const sampleRate = dv.getUint32(body + 4, true);
        const bitsPerSample = dv.getUint16(body + 14, true);
        let realTag = formatTag;
        if (formatTag === 0xFFFE && size >= 40 && body + 40 <= bytes.length) {
          // SubFormat GUID 前 2 字节即底层 format tag（PCM = 00000001-...）
          realTag = dv.getUint16(body + 24, true);
        }
        fmt = { formatTag: realTag, channels, sampleRate, bitsPerSample };
      } else if (id === 'data') {
        dataOff = body;
        dataLen = Math.min(size, bytes.length - body);
        break; // data 通常是最后一个大块；找到即可
      }
      off = body + size + (size & 1); // chunk 按字对齐
    }
    if (!fmt) throw new Error('WAV: 缺少 fmt chunk');
    if (dataOff < 0) throw new Error('WAV: 缺少 data chunk');
    if (fmt.formatTag !== 1) {
      throw new Error(`WAV: 仅支持未压缩 PCM（format tag=${fmt.formatTag}），不支持压缩格式`);
    }
    if (fmt.bitsPerSample !== 16) {
      throw new Error(`WAV: 仅支持 PCM16，读到 ${fmt.bitsPerSample} bit`);
    }
    if (fmt.channels !== 1) {
      throw new Error(`WAV: 仅支持单声道，读到 ${fmt.channels} 声道`);
    }
    const frameBytes = 2;
    const frames = Math.floor(dataLen / frameBytes);
    const samples = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      samples[i] = dv.getInt16(dataOff + i * 2, true);
    }
    return {
      sampleRate: fmt.sampleRate,
      channels: fmt.channels,
      bitsPerSample: fmt.bitsPerSample,
      samples,
      dataOffset: dataOff,
      frames,
    };
  }

  /**
   * 编码单声道 PCM32 WAV。codes 为整数码（Int32Array / 普通数组），
   * 直接按 int32 小端写入，不做任何缩放。
   */
  function encodePcm32Wav(codes, sampleRate) {
    const sr = sampleRate || 48000;
    const n = codes.length;
    const blockAlign = 4; // 1 channel * 32 bit
    const byteRate = sr * blockAlign;
    const dataSize = n * 4;
    const buf = new ArrayBuffer(44 + dataSize);
    const dv = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true); // PCM fmt size
    dv.setUint16(20, 1, true);  // WAVE_FORMAT_PCM
    dv.setUint16(22, 1, true);  // mono
    dv.setUint32(24, sr, true);
    dv.setUint32(28, byteRate, true);
    dv.setUint16(32, blockAlign, true);
    dv.setUint16(34, 32, true); // bits
    writeStr(36, 'data');
    dv.setUint32(40, dataSize, true);
    for (let i = 0; i < n; i++) dv.setInt32(44 + i * 4, codes[i] | 0, true);
    return buf;
  }

  /** 解析 PCM32 WAV（测试 / 质检复算用）。 */
  function parsePcm32Wav(buffer) {
    const bytes = u8(buffer);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 44 || readStr(dv, 0, 4) !== 'RIFF' || readStr(dv, 8, 4) !== 'WAVE') {
      throw new Error('WAV: 不是有效的 RIFF/WAVE 文件');
    }
    let off = 12, fmt = null, dataOff = -1, dataLen = 0;
    while (off + 8 <= bytes.length) {
      const id = readStr(dv, off, 4);
      const size = dv.getUint32(off + 4, true);
      const body = off + 8;
      if (id === 'fmt ') {
        fmt = { formatTag: dv.getUint16(body, true), channels: dv.getUint16(body + 2, true),
          sampleRate: dv.getUint32(body + 4, true), bitsPerSample: dv.getUint16(body + 14, true) };
      } else if (id === 'data') {
        dataOff = body; dataLen = Math.min(size, bytes.length - body); break;
      }
      off = body + size + (size & 1);
    }
    if (!fmt || fmt.bitsPerSample !== 32) throw new Error('WAV: 不是 PCM32');
    const n = Math.floor(dataLen / 4);
    const codes = new Int32Array(n);
    for (let i = 0; i < n; i++) codes[i] = dv.getInt32(dataOff + i * 4, true);
    return { ...fmt, samples: codes, frames: n };
  }

  return { parsePcm16Wav, encodePcm32Wav, parsePcm32Wav };
});
