/* Bitstream primitives: EPB, bit reader/writer, exp-Golomb, byte utils. */
(function (root) {
  'use strict';
  const AVC = root.AVC || (root.AVC = {});
  const B = (AVC.Bitstream = AVC.Bitstream || {});

  B.AVCError = class AVCError extends Error {
    constructor(message, code, details) {
      super(message);
      this.name = 'AVCError';
      this.code = code || 'AVC_ERROR';
      this.details = details || null;
    }
  };
  B.error = (msg, code, details) => new B.AVCError(msg, code, details);

  /** Remove emulation-prevention bytes from a NAL payload (after the 1-byte header). */
  B.unescape = function (bytes) {
    const out = new Uint8Array(bytes.length);
    let n = 0;
    let zeros = 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (zeros >= 2 && b === 3) {
        zeros = 0;
        continue;
      }
      out[n++] = b;
      if (b === 0) zeros++;
      else zeros = 0;
    }
    return out.subarray(0, n);
  };

  /** Re-insert emulation-prevention bytes (returns a fresh Uint8Array). */
  B.escape = function (rbsp) {
    let extra = 0;
    let zeros = 0;
    for (let i = 0; i < rbsp.length; i++) {
      const b = rbsp[i];
      if (zeros >= 2 && b <= 3) {
        extra++;
        zeros = b === 0 ? 1 : 0;
        continue;
      }
      if (b === 0) zeros++;
      else zeros = 0;
    }
    const out = new Uint8Array(rbsp.length + extra);
    let n = 0;
    zeros = 0;
    for (let i = 0; i < rbsp.length; i++) {
      const b = rbsp[i];
      if (zeros >= 2 && b <= 3) {
        out[n++] = 3;
        zeros = 0;
      }
      out[n++] = b;
      if (b === 0) zeros++;
      else zeros = 0;
    }
    return out;
  };

  /** Map an RBSP byte offset to an EBSP (escaped) byte offset within a NAL payload. */
  B.rbspToEbspOffset = function (rbsp, rbspOffset) {
    let extra = 0;
    let zeros = 0;
    for (let i = 0; i < rbspOffset && i < rbsp.length; i++) {
      const b = rbsp[i];
      if (zeros >= 2 && b <= 3) {
        extra++;
        zeros = b === 0 ? 1 : 0;
        continue;
      }
      if (b === 0) zeros++;
      else zeros = 0;
    }
    return rbspOffset + extra;
  };

  /** Index of the last non-zero byte in the RBSP (-1 when all zero). */
  B.lastNonZero = function (rbsp) {
    for (let i = rbsp.length - 1; i >= 0; i--) if (rbsp[i] !== 0) return i;
    return -1;
  };

  /** Bit index of the rbsp_stop_one_bit (last set bit in the RBSP), -1 if none. */
  B.stopBitIndex = function (rbsp) {
    const last = B.lastNonZero(rbsp);
    if (last < 0) return -1;
    const b = rbsp[last];
    let hb = 7;
    while (hb >= 0 && ((b >>> hb) & 1) === 0) hb--;
    return last * 8 + (7 - hb);
  };

  B.BitReader = class BitReader {
    constructor(bytes) {
      this.bytes = bytes;
      this.pos = 0;
      this.len = bytes.length * 8;
    }
    get bitsLeft() {
      return this.len - this.pos;
    }
    get bytePos() {
      return this.pos >>> 3;
    }
    readBit() {
      if (this.pos >= this.len) throw B.error('读取越界：位流提前结束', 'BIT_EOF', { bitPos: this.pos });
      const byte = this.bytes[this.pos >>> 3];
      const bit = (byte >>> (7 - (this.pos & 7))) & 1;
      this.pos++;
      return bit;
    }
    readBits(n) {
      if (n === 0) return 0;
      if (n > 32) throw B.error('位宽超过 32 位不支持', 'BIT_WIDTH');
      const end = this.pos + n;
      if (end > this.len) throw B.error('读取越界：位流提前结束', 'BIT_EOF', { bitPos: this.pos });
      let v = 0;
      let i = this.pos;
      while (i < end) {
        const bi = i >>> 3;
        const off = i & 7;
        const take = Math.min(8 - off, end - i);
        const chunk = (this.bytes[bi] >>> (8 - off - take)) & ((1 << take) - 1);
        v = v * (1 << take) + chunk;
        i += take;
      }
      this.pos = end;
      return v;
    }
    readBitsBig(n) {
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 2 + this.readBit();
      return v;
    }
    readUE() {
      let lz = 0;
      while (this.readBit() === 0) {
        lz++;
        if (lz > 31) throw B.error('exp-Golomb 前缀过长', 'BIT_UE_OVERFLOW', { bitPos: this.pos });
      }
      if (lz === 0) return 0;
      return Math.pow(2, lz) - 1 + this.readBits(lz);
    }
    readSE() {
      const k = this.readUE();
      if (k & 1) return (k + 1) / 2;
      return k === 0 ? 0 : -(k / 2);
    }
    skipBits(n) {
      if (n < 0) throw B.error('skip 负数', 'BIT_SKIP');
      if (this.pos + n > this.len) throw B.error('读取越界：位流提前结束', 'BIT_EOF', { bitPos: this.pos });
      this.pos += n;
    }
    byteAlign() {
      this.pos = Math.min((this.pos + 7) & ~7, this.len);
    }
    get isByteAligned() {
      return (this.pos & 7) === 0;
    }
    /** more_rbsp_data(): true when the current position precedes the stop bit. */
    moreRbspData() {
      const stop = B.stopBitIndex(this.bytes);
      if (stop < 0) return false;
      return this.pos < stop;
    }
  };

  B.BitWriter = class BitWriter {
    constructor() {
      this.bytes = new Uint8Array(64);
      this.len = 0;
      this.bit = 0;
      this.bitBuf = 0;
    }
    _ensure(extra) {
      if (this.len + extra <= this.bytes.length) return;
      let cap = this.bytes.length;
      while (cap < this.len + extra) cap *= 2;
      const nb = new Uint8Array(cap);
      nb.set(this.bytes.subarray(0, this.len));
      this.bytes = nb;
    }
    writeBit(v) {
      this.writeBits(1, v);
    }
    writeBits(n, v) {
      if (n <= 0) return;
      if (n > 24) {
        this.writeBits(n - 8, Math.floor(v / 256));
        this.writeBits(8, v & 0xff);
        return;
      }
      const mask = (1 << n) - 1;
      this.bitBuf = ((this.bitBuf << n) | (v & mask)) >>> 0;
      this.bit += n;
      while (this.bit >= 8) {
        this.bit -= 8;
        this._ensure(1);
        this.bytes[this.len++] = (this.bitBuf >>> this.bit) & 0xff;
      }
      this.bitBuf &= (1 << this.bit) - 1;
    }
    writeUE(v) {
      v = Math.floor(v);
      if (v < 0) throw B.error('exp-Golomb 值不能为负', 'BIT_UE_NEG');
      const n = v + 1;
      const bits = Math.floor(Math.log2(n)) + 1;
      this.writeBits(bits - 1, 0);
      this.writeBits(bits, n);
    }
    writeSE(v) {
      v = Math.floor(v);
      this.writeUE(v <= 0 ? -2 * v : 2 * v - 1);
    }
    get bitPos() {
      return this.len * 8 + this.bit;
    }
    get isByteAligned() {
      return this.bit === 0;
    }
    byteAlignZero() {
      while (this.bit !== 0) this.writeBit(0);
    }
    fillOnesToByteAlign() {
      while (this.bit !== 0) this.writeBit(1);
    }
    writeBytes(bytes) {
      for (let i = 0; i < bytes.length; i++) this.writeBits(8, bytes[i]);
    }
    finish() {
      if (this.bit === 0) {
        const out = new Uint8Array(this.len);
        out.set(this.bytes.subarray(0, this.len));
        return out;
      }
      const out = new Uint8Array(this.len + 1);
      out.set(this.bytes.subarray(0, this.len));
      out[this.len] = (this.bitBuf << (8 - this.bit)) & 0xff;
      return out;
    }
  };

  /** Copy bits [start, end) from src into writer (chunked, ~16 bits per step). */
  B.copyBits = function (writer, src, start, end) {
    if (end <= start) return;
    let i = start;
    const n = src.length;
    while (i + 16 <= end) {
      const off = i & 7;
      const bi = i >>> 3;
      let v = ((src[bi] << 8) | (bi + 1 < n ? src[bi + 1] : 0)) & 0xffff;
      if (off) v = ((v << off) & 0xffff) | ((bi + 2 < n ? src[bi + 2] : 0) >>> (8 - off));
      writer.writeBits(16, v);
      i += 16;
    }
    if (i < end) {
      const take = end - i;
      const off = i & 7;
      const bi = i >>> 3;
      let v = ((src[bi] << 8) | (bi + 1 < n ? src[bi + 1] : 0)) & 0xffff;
      if (off) v = ((v << off) & 0xffff) | ((bi + 2 < n ? src[bi + 2] : 0) >>> (8 - off));
      writer.writeBits(take, (v >>> (16 - take)) & ((1 << take) - 1));
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
