/* LSF1 binary stream: hand-rolled reader/writer with CRC-32 and atomic decode.
   Layout (little-endian), per samples convention section 5:
   header 20B: "LSF1" | version u16 | order u16 | hop u16 | flags u16 |
               num_frames u32 | header_crc32 u32 (over first 16 bytes)
   frame:    voiced u8 | pitch_lag u16 | log_gain_q16 i16 | p * lsf u8 | payload_crc32 u32 */
var VC = globalThis.VC || (globalThis.VC = {});

(function (NS) {
  "use strict";

  const MAGIC = 0x3146534C; // "LSF1" little-endian
  const HEADER_SIZE = 20;
  const VALID_ORDERS = new Set([8, 10, 12, 16]);
  const FLAG_SECONDARY_EXCITATION = 1;
  const FLAG_MORPH = 2;

  class Lsf1Error extends Error {
    constructor(message, offset) {
      super(message + (offset !== undefined ? "（字节偏移 0x" + offset.toString(16) + " / " + offset + "）" : ""));
      this.name = "Lsf1Error";
      this.offset = offset;
    }
  }

  function quantizeLsf(omega, p) {
    const q = new Uint8Array(p);
    for (let k = 0; k < p; k++) {
      q[k] = Math.max(1, Math.min(254, Math.round((omega[k] / Math.PI) * 255)));
    }
    for (let k = 1; k < p; k++) {
      if (q[k] <= q[k - 1]) q[k] = Math.min(254, q[k - 1] + 1);
    }
    if (q[p - 1] > 254) {
      q[p - 1] = 254;
      for (let k = p - 2; k >= 0; k--) q[k] = Math.max(1, Math.min(q[k], q[k + 1] - 1));
    }
    return q;
  }

  function dequantizeLsf(q, p) {
    const w = new Float64Array(p);
    for (let k = 0; k < p; k++) w[k] = (q[k] * Math.PI) / 255;
    return w;
  }

  function encodeLogGain(gain) {
    const g = Math.max(gain, Math.pow(2, -15));
    return Math.max(-32768, Math.min(32767, Math.round(Math.log2(g) * 1024)));
  }

  function decodeLogGain(code) {
    return Math.pow(2, code / 1024);
  }

  /**
   * @param frames array of {voiced:boolean, lag:number, gain:number, lsf:Float64Array}
   */
  function encodeLsf1(frames, p, flags = 0) {
    const hop = NS.HOP;
    const frameLen = 1 + 2 + 2 + p + 4;
    const total = HEADER_SIZE + frames.length * frameLen;
    const buf = new ArrayBuffer(total);
    const u8 = new Uint8Array(buf);
    const v = new DataView(buf);

    v.setUint32(0, MAGIC, true);
    v.setUint16(4, 1, true);
    v.setUint16(6, p, true);
    v.setUint16(8, hop, true);
    v.setUint16(10, flags & 0xFFFF, true);
    v.setUint32(12, frames.length, true);
    v.setUint32(16, NS.crc32(u8, 0, 16), true);

    let off = HEADER_SIZE;
    for (const f of frames) {
      const frameStart = off;
      v.setUint8(off, f.voiced ? 1 : 0); off += 1;
      const lag = f.voiced ? f.lag : 0;
      if (f.voiced && !(lag >= 20 && lag <= 240)) throw new Lsf1Error("pitch_lag 必须在 20..240 之间");
      v.setUint16(off, lag, true); off += 2;
      v.setInt16(off, encodeLogGain(f.gain), true); off += 2;
      const q = quantizeLsf(f.lsf, p);
      for (let k = 0; k < p; k++) { v.setUint8(off, q[k]); off += 1; }
      v.setUint32(off, NS.crc32(u8, frameStart, off), true);
      off += 4;
    }
    return u8;
  }

  /**
   * Strict decode. Throws Lsf1Error with a byte offset on any problem.
   * Never returns partial data: the caller keeps its previous state on throw.
   */
  function decodeLsf1(buffer) {
    const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const fail = (msg, off) => { throw new Lsf1Error(msg, off); };

    if (u8.length < HEADER_SIZE) fail("文件截断：不足 20 字节文件头", u8.length);
    if (v.getUint32(0, true) !== MAGIC) fail("坏魔数：不是 LSF1 流", 0);
    const version = v.getUint16(4, true);
    if (version !== 1) fail(`不支持的版本号 ${version}（仅支持 1）`, 4);
    const p = v.getUint16(6, true);
    if (!VALID_ORDERS.has(p)) fail(`非法 LPC 阶数 ${p}（仅支持 8/10/12/16）`, 6);
    const hop = v.getUint16(8, true);
    if (hop !== 160) fail(`非法 hop ${hop}（约定 hop=160）`, 8);
    const flags = v.getUint16(10, true);
    const numFrames = v.getUint32(12, true);
    const hdrCrc = v.getUint32(16, true);
    const calcHdrCrc = NS.crc32(u8, 0, 16);
    if (hdrCrc !== calcHdrCrc) fail(`文件头 CRC-32 不匹配（记录 0x${hdrCrc.toString(16)}，计算 0x${calcHdrCrc.toString(16)}）`, 16);

    const frameLen = 1 + 2 + 2 + p + 4;
    const expectedLen = HEADER_SIZE + numFrames * frameLen;
    if (u8.length < expectedLen) fail(`截断帧：声明 ${numFrames} 帧需 ${expectedLen} 字节，实际仅 ${u8.length} 字节`, u8.length);
    if (u8.length > expectedLen) fail(`存在 ${u8.length - expectedLen} 字节尾部杂数据`, expectedLen);

    const frames = [];
    let off = HEADER_SIZE;
    for (let t = 0; t < numFrames; t++) {
      const frameStart = off;
      const payloadCrcAt = frameStart + frameLen - 4;
      const recordedCrc = v.getUint32(payloadCrcAt, true);
      const calcCrc = NS.crc32(u8, frameStart, payloadCrcAt);
      if (recordedCrc !== calcCrc) {
        fail(`第 ${t} 帧载荷 CRC-32 不匹配（记录 0x${recordedCrc.toString(16)}，计算 0x${calcCrc.toString(16)}）`, payloadCrcAt);
      }
      const voiced = v.getUint8(off);
      if (voiced > 1) fail(`第 ${t} 帧 voiced 字段非法（${voiced}），仅允许 0/1`, off);
      off += 1;
      const lag = v.getUint16(off, true);
      if (voiced === 1 && !(lag >= 20 && lag <= 240)) fail(`第 ${t} 帧 pitch_lag=${lag} 非法（浊音须在 20..240）`, off);
      if (voiced === 0 && lag !== 0) fail(`第 ${t} 帧清音 pitch_lag 必须为 0，实际 ${lag}`, off);
      off += 2;
      const gainCode = v.getInt16(off, true);
      off += 2;
      const q = new Uint8Array(p);
      let prev = 0;
      for (let k = 0; k < p; k++) {
        q[k] = v.getUint8(off);
        if (q[k] < 1 || q[k] > 254) fail(`第 ${t} 帧 LSF[${k}]=${q[k]} 越界（允许 1..254）`, off);
        if (q[k] <= prev) fail(`第 ${t} 帧 LSF 非严格递增（位置 ${k}，q=${q[k]}，前值=${prev}）`, off);
        prev = q[k];
        off += 1;
      }
      off += 4; // crc consumed
      frames.push({
        voiced: voiced === 1,
        lag,
        gain: decodeLogGain(gainCode),
        lsf: dequantizeLsf(q, p),
      });
    }
    return { version, order: p, hop, flags, frames };
  }

  NS.LSF1_HEADER_SIZE = HEADER_SIZE;
  NS.LSF1_FLAG_SECONDARY_EXCITATION = FLAG_SECONDARY_EXCITATION;
  NS.LSF1_FLAG_MORPH = FLAG_MORPH;
  NS.Lsf1Error = Lsf1Error;
  NS.quantizeLsf = quantizeLsf;
  NS.dequantizeLsf = dequantizeLsf;
  NS.encodeLogGain = encodeLogGain;
  NS.decodeLogGain = decodeLogGain;
  NS.encodeLsf1 = encodeLsf1;
  NS.decodeLsf1 = decodeLsf1;
})(VC);

if (typeof module !== "undefined" && module.exports) module.exports = VC;
