/* Strict PCM16 WAV reader/writer: 16 kHz, 16-bit, mono, little-endian only. */
var VC = globalThis.VC || (globalThis.VC = {});

(function (NS) {
  "use strict";

  const MAX_SECONDS = 60;
  const MAX_SAMPLES = 16000 * MAX_SECONDS;

  class WavError extends Error {
    constructor(message, offset) {
      super(message + (offset !== undefined ? `（字节偏移 0x${offset.toString(16)} / ${offset}）` : ""));
      this.name = "WavError";
      this.offset = offset;
    }
  }

  function parseWav(buffer) {
    const d = new Uint8Array(buffer);
    if (d.length < 44) throw new WavError("文件过短，不是完整 WAV", 0);
    if (d[0] !== 0x52 || d[1] !== 0x49 || d[2] !== 0x46 || d[3] !== 0x46) {
      throw new WavError("缺少 RIFF 魔数", 0);
    }
    if (d[8] !== 0x57 || d[9] !== 0x41 || d[10] !== 0x56 || d[11] !== 0x45) {
      throw new WavError("缺少 WAVE 标识", 8);
    }
    const rdU32 = (o) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
    const rdU16 = (o) => d[o] | (d[o + 1] << 8);

    let p = 12;
    let fmt = null, dataChunk = null;
    while (p + 8 <= d.length) {
      const id = String.fromCharCode(d[p], d[p + 1], d[p + 2], d[p + 3]);
      const size = rdU32(p + 4);
      const bodyStart = p + 8;
      if (bodyStart + size > d.length) throw new WavError(`块 "${id}" 声明长度超出文件`, p + 4);
      if (id === "fmt ") {
        if (size < 16) throw new WavError("fmt 块长度不足 16 字节", p);
        fmt = {
          tag: rdU16(bodyStart),
          channels: rdU16(bodyStart + 2),
          sampleRate: rdU32(bodyStart + 4),
          byteRate: rdU32(bodyStart + 8),
          blockAlign: rdU16(bodyStart + 12),
          bitsPerSample: rdU16(bodyStart + 14),
        };
      } else if (id === "data") {
        dataChunk = { start: bodyStart, size };
      } else if (!["LIST", "fact", "PEAK", "cue ", "bext", "JUNK", "junk"].includes(id)) {
        throw new WavError(`包含不支持的块 "${id}"，仅接受 PCM WAV`, p);
      }
      p = bodyStart + size + (size & 1);
    }
    if (!fmt) throw new WavError("缺少 fmt 块");
    if (!dataChunk) throw new WavError("缺少 data 块");
    if (fmt.tag !== 1) throw new WavError(`仅支持无压缩 PCM（format tag=1），实际为 ${fmt.tag}`);
    if (fmt.channels !== 1) throw new WavError(`仅支持单声道，实际声道数 ${fmt.channels}`);
    if (fmt.sampleRate !== 16000) throw new WavError(`仅支持 16000 Hz 采样率，实际为 ${fmt.sampleRate} Hz`);
    if (fmt.bitsPerSample !== 16) throw new WavError(`仅支持 16 位 PCM，实际为 ${fmt.bitsPerSample} 位`);
    if (fmt.blockAlign !== 2 || fmt.byteRate !== 32000) throw new WavError("块对齐/字节率与 16kHz/16bit/单声道 不符");
    if (dataChunk.size & 1) throw new WavError("data 块长度为奇数，PCM16 数据被截断", dataChunk.start);
    const n = dataChunk.size >> 1;
    if (n === 0) throw new WavError("data 块为空（0 个样本）", dataChunk.start);
    if (n > MAX_SAMPLES) {
      throw new WavError(`音频 ${(n / 16000).toFixed(2)} 秒，超过 60 秒上限（${MAX_SAMPLES} 样本）`);
    }
    const samples = new Float64Array(n);
    const view = new DataView(d.buffer, d.byteOffset + dataChunk.start, dataChunk.size);
    for (let i = 0; i < n; i++) samples[i] = view.getInt16(i * 2, true) / 32768.0;
    return { samples, length: n, pcmStart: dataChunk.start };
  }

  function encodeWavPcm16(pcm16) {
    const n = pcm16.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const d = new Uint8Array(buf);
    const v = new DataView(buf);
    const writeStr = (o, s) => { for (let i = 0; i < s.length; i++) d[o + i] = s.charCodeAt(i); };
    writeStr(0, "RIFF");
    v.setUint32(4, 36 + n * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, 16000, true);
    v.setUint32(28, 32000, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    writeStr(36, "data");
    v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, pcm16[i], true);
    return new Uint8Array(buf);
  }

  NS.parseWav = parseWav;
  NS.encodeWavPcm16 = encodeWavPcm16;
  NS.WavError = WavError;
  NS.MAX_SAMPLES = MAX_SAMPLES;
})(VC);

if (typeof module !== "undefined" && module.exports) module.exports = VC;
