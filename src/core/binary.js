// 二进制读取/写入工具与 SFNT 校验和（纯 ESM，无 DOM 依赖，可被 Node 与浏览器复用）

export class FontError extends Error {
  /**
   * @param {string} message 错误信息
   * @param {{table?:string, gid?:number, codepoint?:number, offset?:number}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'FontError';
    this.table = info.table;
    this.gid = info.gid;
    this.codepoint = info.codepoint;
    this.offset = info.offset;
  }
}

export class Reader {
  /** @param {Uint8Array|ArrayBuffer} buf */
  constructor(buf) {
    this.buf = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    this.dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    this.p = 0;
  }
  get length() { return this.buf.length; }
  seek(p) { this.p = p; return this; }
  u8(at) { return this.dv.getUint8(at ?? this.p++); }
  s8(at) { return this.dv.getInt8(at ?? this.p++); }
  u16(at) { const v = this.dv.getUint16(at ?? this.p); if (at === undefined) this.p += 2; return v; }
  s16(at) { const v = this.dv.getInt16(at ?? this.p); if (at === undefined) this.p += 2; return v; }
  u32(at) { const v = this.dv.getUint32(at ?? this.p); if (at === undefined) this.p += 4; return v; }
  s32(at) { const v = this.dv.getInt32(at ?? this.p); if (at === undefined) this.p += 4; return v; }
  bytes(n, at) {
    const o = at ?? this.p;
    if (o + n > this.buf.length) throw new FontError(`读取越界: 需要 ${n} 字节 @${o}, 文件仅 ${this.buf.length} 字节`, { offset: o });
    const out = this.buf.subarray(o, o + n);
    if (at === undefined) this.p += n;
    return out;
  }
  tag(at) { return String.fromCharCode(...this.bytes(4, at ?? this.p).map(b => b)); }
  /** 相对某个基址的偏移读取（OpenType 常见的 Offset16/32 都是相对表/子表起点） */
  at(base, off) { return base + off; }
}

/** 按 4 字节零填充后的大端 uint32 求和（SFNT 表校验和算法） */
export function checksum4(data) {
  const src = data instanceof Uint8Array ? data : new Uint8Array(data);
  const pad = (4 - (src.length & 3)) & 3;
  const u8 = pad ? new Uint8Array(src.length + pad) : src;
  if (pad) u8.set(src);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let s = 0;
  for (let i = 0; i < u8.length; i += 4) s = (s + dv.getUint32(i, false)) >>> 0;
  return s >>> 0;
}

export function patchU16(buf, off, v) { new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint16(off, v & 0xFFFF, false); }
export function patchS16(buf, off, v) { new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setInt16(off, v | 0, false); }
export function patchU32(buf, off, v) { new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(off, v >>> 0, false); }

export function concatBytes(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function utf8ToBytes(s) { return new TextEncoder().encode(s); }

/** 跨环境 SHA-256：优先 WebCrypto；不可用时（如部分 file:// 环境）用内置纯 JS 实现 */
export async function sha256Hex(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Js(u8);
}

// 紧凑 FIPS 180-4 SHA-256（仅回退路径使用）
const SHA_K = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }
function sha256Js(msg) {
  const H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
  const len = msg.length;
  const bitLen = len * 8;
  const padLen = (len % 64 < 56) ? (56 - (len % 64)) : (120 - (len % 64));
  const buf = new Uint8Array(len + padLen + 8);
  buf.set(msg);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(buf.length - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(buf.length - 4, bitLen >>> 0, false);
  const W = new Uint32Array(64);
  for (let off = 0; off < buf.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + 4 * i, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA_K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return [...H].map(x => x.toString(16).padStart(8, '0')).join('');
}
