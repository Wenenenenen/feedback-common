/*!
 * exr-core.js — Hand-written OpenEXR 2.0 single-part scanline subset.
 * No EXR libraries: only a host zlib (browser CompressionStream / Node zlib),
 * injected via setZlib so this file stays identical in browser and Node tests.
 *
 * Supported subset (see samples spec.md):
 *  - magic 0x01312F76, version low byte 2; tiled/deep/multipart rejected
 *  - NONE(0) / RLE(1) / ZIPS(2, 1 line/chunk) / ZIP(3, 16 lines/chunk)
 *  - UINT/HALF/FLOAT channels, ASCII-sorted chlist, x/ySampling 1|2
 *  - closed-interval box2i windows incl. negative coordinates
 *  - uncompressed raw-block fallback when packed_size == raw_size
 *  - OpenEXR predictor + odd/even half-interleave, signed-byte RLE
 *  - corrupt chunk isolation: bad blocks marked, good blocks still decoded
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.EXRCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAGIC = 0x01312f76;
  const VERSION = 2; // scanline, single part, increasing Y
  const COMP = { NONE: 0, RLE: 1, ZIPS: 2, ZIP: 3 };
  const COMP_NAME = ["NONE", "RLE", "ZIPS", "ZIP"];
  const LINES_PER_CHUNK = [1, 1, 1, 16];
  const PIXEL_TYPE = { UINT: 0, HALF: 1, FLOAT: 2 };
  const PIXEL_BYTES = [4, 2, 4];
  const PIXEL_TYPE_NAME = ["UINT", "HALF", "FLOAT"];
  const MAX_CHANNELS = 16;
  const MAX_DIM = 1024;

  class EXRError extends Error {
    constructor(message, code) {
      super(message);
      this.name = "EXRError";
      this.code = code || "exr-error";
    }
  }

  /* ------------------------------------------------------------------ */
  /* zlib injection: { deflate(bytes)->Promise<Uint8Array>,             */
  /*                  inflate(bytes)->Promise<Uint8Array> }             */
  /* ------------------------------------------------------------------ */
  let _zlib = null;
  function setZlib(z) { _zlib = z; }

  /* ------------------------------------------------------------------ */
  /* little-endian readers/writers over a backing buffer                */
  /* ------------------------------------------------------------------ */
  class Reader {
    constructor(bytes, pos = 0) {
      this.b = bytes;
      this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      this.p = pos;
    }
    u8() { return this.dv.getUint8(this.p++); }
    i32() { const v = this.dv.getInt32(this.p, true); this.p += 4; return v; }
    u32() { const v = this.dv.getUint32(this.p, true); this.p += 4; return v; }
    u64() {
      const lo = this.dv.getUint32(this.p, true);
      const hi = this.dv.getUint32(this.p + 4, true);
      this.p += 8;
      return hi * 0x100000000 + lo;
    }
    bytes(n) { const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
    cstr() {
      const start = this.p;
      while (this.dv.getUint8(this.p) !== 0) this.p++;
      const s = utf8Decode(this.b.subarray(start, this.p));
      this.p++;
      return s;
    }
    get eof() { return this.p >= this.b.length; }
  }

  function utf8Decode(u8) {
    try { return new TextDecoder("utf-8").decode(u8); }
    catch (_) {
      let s = "";
      for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
      return s;
    }
  }

  function utf8Encode(s) { return new TextEncoder().encode(s); }

  class Writer {
    constructor() { this.chunks = []; this.length = 0; }
    u8(v) { const b = new Uint8Array(1); new DataView(b.buffer).setUint8(0, v); this.push(b); }
    i32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); this.push(b); }
    u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); this.push(b); }
    u64(v) {
      const b = new Uint8Array(8);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, v % 0x100000000, true);
      dv.setUint32(4, Math.floor(v / 0x100000000), true);
      this.push(b);
    }
    f32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); this.push(b); }
    push(b) { this.chunks.push(b); this.length += b.length; }
    cstr(s) { this.push(utf8Encode(s)); this.u8(0); }
    finish() {
      const out = new Uint8Array(this.length);
      let o = 0;
      for (const c of this.chunks) { out.set(c, o); o += c.length; }
      return out;
    }
  }

  /* ------------------------------------------------------------------ */
  /* IEEE 754 half precision, bit-level hand implementation             */
  /* ------------------------------------------------------------------ */
  // half bits -> JS number (NaN/Inf preserved)
  function halfToFloatBits(h) {
    const sign = (h >>> 15) & 1;
    const exp = (h >>> 10) & 0x1f;
    const mant = h & 0x3ff;
    if (exp === 0) {
      if (mant === 0) return sign << 31; // ±0.0
      // subnormal: (mant/1024) * 2^-14, build via float arithmetic then read bits
      const f = (sign ? -1 : 1) * (mant / 1024) * Math.pow(2, -14);
      return f32BitsOf(f);
    }
    if (exp < 31) {
      const newExp = exp - 15 + 127;
      return (sign << 31) | (newExp << 23) | (mant << 13);
    }
    // exp 31: Inf / NaN — preserve payload through the float NaN space
    return (sign << 31) | 0x7f800000 | (mant << 13);
  }

  function halfToFloat(h) {
    const b = halfToFloatBits(h);
    const ab = new ArrayBuffer(4);
    new DataView(ab).setUint32(0, b >>> 0, false);
    return new DataView(ab).getFloat32(0, false);
  }

  function f32BitsOf(f) {
    const ab = new ArrayBuffer(4);
    new DataView(ab).setFloat32(0, f, false);
    return new DataView(ab).getUint32(0, false);
  }

  function bitsToF32(bits) {
    const ab = new ArrayBuffer(4);
    new DataView(ab).setUint32(0, bits >>> 0, false);
    return new DataView(ab).getFloat32(0, false);
  }

  // IEEE 754 round-to-nearest-even, integer-based (no float rounding error)
  function f32ToHalfBits(f) {
    const bits = f32BitsOf(f);
    const sign = (bits >>> 31) & 1;
    const exp = (bits >>> 23) & 0xff;
    const mant = bits & 0x7fffff;
    // NaN / Inf
    if (exp === 0xff) {
      if (mant === 0) return (sign << 15) | 0x7c00;
      // NaN: keep quiet bit, truncate payload
      return (sign << 15) | 0x7c00 | 0x200 | (mant >>> 13);
    }
    // ±0
    if (exp === 0 && mant === 0) return sign << 15;
    // 24-bit significand with implicit 1 (zero for subnormal input)
    const fullMant = mant | (exp === 0 ? 0 : 0x800000);
    const unbiased = exp === 0 ? -126 : exp - 127;

    if (unbiased >= 15) {
      // exponent out of half range -> ±Inf
      if (unbiased > 15) return (sign << 15) | 0x7c00;
      // unbiased == 15: normal, possible rounding into Inf handled below
      const shift = 13;
      const rem = fullMant & ((1 << shift) - 1);
      let rounded = fullMant >>> shift;
      const tie = 1 << (shift - 1);
      if (rem > tie || (rem === tie && (rounded & 1))) rounded++;
      if (rounded >= 0x800) return (sign << 15) | 0x7c00;
      return (sign << 15) | (30 << 10) | (rounded & 0x3ff);
    }
    if (unbiased >= -14) {
      // normal half: hExp 1..30, RNE over the 13 dropped mantissa bits
      const hExp = unbiased + 15;
      const shift = 13;
      const rem = fullMant & ((1 << shift) - 1);
      let rounded = fullMant >>> shift;
      const tie = 1 << (shift - 1);
      if (rem > tie || (rem === tie && (rounded & 1))) rounded++;
      if (rounded >= 0x800) {
        // significand overflow bumps the exponent
        if (hExp === 30) return (sign << 15) | 0x7c00;
        return (sign << 15) | ((hExp + 1) << 10);
      }
      return (sign << 15) | (hExp << 10) | (rounded & 0x3ff);
    }
    // unbiased <= -15: half subnormal (or zero).
    // subnormal significand = fullMant * 2^unbiased measured in units of 2^-24
    const shift = -unbiased - 1; // -15 -> 14 ... -25 -> 24
    if (shift >= 25) return sign << 15; // smaller than half the min subnormal
    const rem = fullMant & ((1 << shift) - 1);
    let m = fullMant >>> shift;
    const tie = 1 << (shift - 1);
    if (rem > tie || (rem === tie && (m & 1))) m++;
    if (m >= 1024) return (sign << 15) | 0x0400; // promoted to smallest normal
    return (sign << 15) | m;
  }

  function classifyHalf(h) {
    const exp = (h >>> 10) & 0x1f;
    const mant = h & 0x3ff;
    if (exp === 0) return mant === 0 ? "zero" : "subnormal";
    if (exp === 31) return mant === 0 ? "inf" : "nan";
    return "normal";
  }

  /* ------------------------------------------------------------------ */
  /* RLE (OpenEXR signed-byte run length)                               */
  /* ------------------------------------------------------------------ */
  function rleDecode(payload, expectedSize) {
    const out = new Uint8Array(expectedSize);
    let q = 0, o = 0;
    while (q < payload.length) {
      const n = payload[q] < 128 ? payload[q] : payload[q] - 256; // int8
      q++;
      if (n < 0) {
        const cnt = -n;
        if (q + cnt > payload.length || o + cnt > expectedSize)
          throw new EXRError("RLE run overruns input", "rle-overrun");
        out.set(payload.subarray(q, q + cnt), o);
        q += cnt; o += cnt;
      } else {
        const cnt = n + 1;
        if (q >= payload.length || o + cnt > expectedSize)
          throw new EXRError("RLE repeat overruns input", "rle-overrun");
        const v = payload[q++];
        out.fill(v, o, o + cnt);
        o += cnt;
      }
    }
    if (o !== expectedSize) throw new EXRError(`RLE decoded ${o} != ${expectedSize}`, "rle-size");
    return out;
  }

  // Simple, spec-valid RLE encoder (literal runs + repeated-byte runs)
  function rleEncode(raw) {
    const out = new Writer();
    let i = 0;
    const N = raw.length;
    while (i < N) {
      // repeated run?
      let run = 1;
      while (i + run < N && raw[i + run] === raw[i] && run < 127) run++;
      if (run >= 3) {
        out.u8(run - 1); // n >= 0 => repeat n+1
        out.u8(raw[i]);
        i += run;
        continue;
      }
      // literal run up to next good repeat or 127 bytes
      let start = i;
      while (i < N) {
        let r2 = 1;
        while (i + r2 < N && raw[i + r2] === raw[i] && r2 < 127) r2++;
        if (r2 >= 3 || i - start >= 127) break;
        i++;
      }
      const lit = raw.subarray(start, i);
      out.u8(256 - lit.length); // negative int8 => copy -n bytes
      out.push(lit);
    }
    return out.finish();
  }

  /* ------------------------------------------------------------------ */
  /* OpenEXR predictor + odd/even half-interleave                       */
  /* ------------------------------------------------------------------ */
  function predictorDecode(tmp) {
    for (let i = 1; i < tmp.length; i++)
      tmp[i] = (tmp[i - 1] + tmp[i] - 128 + 256) & 0xff;
  }

  function predictorEncode(tmp) {
    for (let i = tmp.length - 1; i >= 1; i--)
      tmp[i] = (tmp[i] - tmp[i - 1] + 128 + 256) & 0xff;
  }

  function interleaveDecode(tmp) {
    const N = tmp.length;
    const half = (N + 1) >> 1;
    const raw = new Uint8Array(N);
    for (let k = 0; 2 * k < N; k++) {
      raw[2 * k] = tmp[k];
      if (2 * k + 1 < N) raw[2 * k + 1] = tmp[half + k];
    }
    return raw;
  }

  function interleaveEncode(raw) {
    const N = raw.length;
    const half = (N + 1) >> 1;
    const tmp = new Uint8Array(N);
    let k = 0;
    for (; 2 * k < N; k++) {
      tmp[k] = raw[2 * k];
      if (2 * k + 1 < N) tmp[half + k] = raw[2 * k + 1];
    }
    return tmp;
  }

  /* ------------------------------------------------------------------ */
  /* Header parse / serialize                                           */
  /* ------------------------------------------------------------------ */
  function parseHeader(bytes) {
    const r = new Reader(bytes);
    const magic = r.u32();
    if (magic !== MAGIC)
      throw new EXRError(`bad magic 0x${magic.toString(16).padStart(8, "0")}, not an OpenEXR file`, "bad-magic");
    const versionField = r.u32();
    if ((versionField & 0xff) !== VERSION)
      throw new EXRError(`unsupported EXR version ${versionField & 0xff} (only 2)`, "bad-version");
    // spec: tiled=bit 9, deep=bit 11, multipart=bit 12 of the full 32-bit field
    if (versionField & (1 << 9)) throw new EXRError("tiled scanline flag (bit 9) is not supported", "tiled");
    if (versionField & (1 << 11)) throw new EXRError("deep data flag (bit 11) is not supported", "deep");
    if (versionField & (1 << 12)) throw new EXRError("multipart flag (bit 12) is not supported", "multipart");

    const attrs = new Map();
    while (true) {
      const name = r.cstr();
      if (name === "") break;
      const type = r.cstr();
      const size = r.u32();
      if (r.p + size > bytes.length)
        throw new EXRError(`attribute ${name} payload overruns file`, "attr-overrun");
      const payload = bytes.slice(r.p, r.p + size);
      r.p += size;
      attrs.set(name, { name, type, size, payload });
    }

    for (const req of ["channels", "compression", "dataWindow", "displayWindow", "lineOrder"])
      if (!attrs.has(req)) throw new EXRError(`missing required attribute ${req}`, "missing-attr");

    const channels = parseChlist(attrs.get("channels").payload);
    if (channels.length > MAX_CHANNELS)
      throw new EXRError(`too many channels: ${channels.length} > ${MAX_CHANNELS}`, "too-many-channels");
    for (let i = 1; i < channels.length; i++) {
      if (channels[i - 1].name >= channels[i].name)
        throw new EXRError(`channel list not strictly ASCII-sorted at ${channels[i].name}`, "channel-order");
    }
    const compression = attrs.get("compression").payload[0];
    if (compression > 3)
      throw new EXRError(`unsupported compression code ${compression}`, "bad-compression");
    const dw = parseBox2i(attrs.get("dataWindow").payload);
    const dispw = parseBox2i(attrs.get("displayWindow").payload);
    const lineOrder = attrs.get("lineOrder").payload[0];
    if (lineOrder !== 0)
      throw new EXRError(`only INCREASING_Y lineOrder supported (got ${lineOrder})`, "line-order");

    const width = dw.xMax - dw.xMin + 1;
    const height = dw.yMax - dw.yMin + 1;
    if (width < 1 || height < 1 || width > MAX_DIM || height > MAX_DIM)
      throw new EXRError(`dataWindow dimensions ${width}x${height} outside 1..${MAX_DIM}`, "bad-dimensions");

    return {
      headerEnd: r.p,
      versionField,
      attrs,
      channels,
      compression,
      dataWindow: dw,
      displayWindow: dispw,
      lineOrder,
      width,
      height,
    };
  }

  function parseChlist(payload) {
    const r = new Reader(payload);
    const out = [];
    while (!r.eof && r.u8peek() !== 0) {
      const name = r.cstr();
      const pixelType = r.i32();
      const pLinear = r.u8();
      r.p += 3; // reserved
      const xSampling = r.i32();
      const ySampling = r.i32();
      if (pixelType < 0 || pixelType > 2)
        throw new EXRError(`channel ${name} bad pixel type ${pixelType}`, "bad-pixel-type");
      if (xSampling !== 1 && xSampling !== 2)
        throw new EXRError(`channel ${name} xSampling must be 1 or 2`, "bad-sampling");
      if (ySampling !== 1 && ySampling !== 2)
        throw new EXRError(`channel ${name} ySampling must be 1 or 2`, "bad-sampling");
      out.push({ name, pixelType, pLinear, xSampling, ySampling });
    }
    return out;
  }

  // Reader needs a peek helper; attach lazily
  Reader.prototype.u8peek = function () { return this.dv.getUint8(this.p); };

  function parseBox2i(payload) {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    return {
      xMin: dv.getInt32(0, true),
      yMin: dv.getInt32(4, true),
      xMax: dv.getInt32(8, true),
      yMax: dv.getInt32(12, true),
    };
  }

  function box2iBytes(b) {
    const w = new Writer();
    w.i32(b.xMin); w.i32(b.yMin); w.i32(b.xMax); w.i32(b.yMax);
    return w.finish();
  }

  function chlistBytes(channels) {
    const w = new Writer();
    for (const c of channels) {
      w.cstr(c.name);
      w.i32(c.pixelType);
      w.u8(c.pLinear);
      w.push(new Uint8Array(3));
      w.i32(c.xSampling);
      w.i32(c.ySampling);
    }
    w.u8(0);
    return w.finish();
  }

  /* ------------------------------------------------------------------ */
  /* layout: which samples a (chunk, line, channel) owns, raw sizes     */
  /* ------------------------------------------------------------------ */
  function samplesX(channel, win) {
    const out = [];
    for (let x = win.xMin; x <= win.xMax; x++)
      if (x % channel.xSampling === 0) out.push(x);
    return out;
  }

  function channelPresentAtY(ch, y) { return y % ch.ySampling === 0; }

  function chunkLayout(header) {
    const { channels, dataWindow: win, height, compression } = header;
    const lpc = LINES_PER_CHUNK[compression];
    const numChunks = Math.ceil(height / lpc);
    const chunks = [];
    for (let c = 0; c < numChunks; c++) {
      const y0 = win.yMin + c * lpc;
      const nLines = Math.min(lpc, win.yMax - y0 + 1);
      const y1 = y0 + nLines - 1;
      let rawSize = 0;
      const lineSpans = [];
      for (let li = 0; li < nLines; li++) {
        const y = y0 + li;
        let lineStart = rawSize;
        for (const ch of channels) {
          if (!channelPresentAtY(ch, y)) continue;
          const nx = samplesX(ch, win).length;
          rawSize += nx * PIXEL_BYTES[ch.pixelType];
        }
        lineSpans.push({ y, start: lineStart });
      }
      chunks.push({ index: c, y0, y1, nLines, rawSize, lineSpans });
    }
    return { linesPerChunk: lpc, numChunks, chunks };
  }

  /* ------------------------------------------------------------------ */
  /* full parse: header + offset table + every chunk (fault tolerant)   */
  /* ------------------------------------------------------------------ */
  async function parseEXR(bytes) {
    const header = parseHeader(bytes);
    const layout = chunkLayout(header);
    const tableStart = header.headerEnd;
    const tableEnd = tableStart + 8 * layout.numChunks;
    if (tableEnd > bytes.length)
      throw new EXRError("offset table overruns file", "table-overrun");
    const tr = new Reader(bytes, tableStart);
    const offsets = [];
    for (let i = 0; i < layout.numChunks; i++) offsets.push(tr.u64());

    // per-channel byte stores, sized to full window; null where sampling skips
    const stores = new Map();
    for (const ch of header.channels) {
      const nx = samplesX(ch, header.dataWindow).length;
      const ny = Math.ceil(header.height / ch.ySampling);
      const store = new Uint8Array(nx * PIXEL_BYTES[ch.pixelType] * ny);
      stores.set(ch.name, store);
    }

    const corrupt = [];
    const chunkModes = [];
    // original chunk bytes, kept so untouched chunks can be written back bit-identically
    const originalChunks = new Array(layout.numChunks).fill(null);

    for (const ck of layout.chunks) {
      const off = offsets[ck.index];
      let reason = null;
      if (off === 0 || off + 8 > bytes.length) reason = "chunk offset out of bounds";
      let cy = 0, packed = 0;
      if (!reason) {
        const cr = new Reader(bytes, off);
        cy = cr.i32();
        packed = cr.i32();
        if (cy !== ck.y0) reason = `chunk_y ${cy} != expected ${ck.y0}`;
        else if (packed < 0 || off + 8 + packed > bytes.length)
          reason = "packed_size out of bounds";
      }
      if (reason) {
        corrupt.push({ chunk: ck.index, y0: ck.y0, y1: ck.y1, reason });
        chunkModes.push("corrupt");
        continue;
      }
      const payload = bytes.subarray(off + 8, off + 8 + packed);
      originalChunks[ck.index] = { y: cy, packedSize: packed, payload: payload.slice() };
      let raw;
      try {
        if (packed === ck.rawSize) {
          raw = payload.slice(); // uncompressed raw-block fallback
          chunkModes.push("raw-fallback");
        } else if (packed > ck.rawSize) {
          throw new EXRError(`packed_size ${packed} > raw_size ${ck.rawSize}`, "packed-too-big");
        } else if (header.compression === COMP.NONE) {
          throw new EXRError("NONE compression block smaller than raw_size", "none-shrunk");
        } else if (header.compression === COMP.RLE) {
          const tmp = rleDecode(payload, ck.rawSize);
          predictorDecode(tmp);
          raw = interleaveDecode(tmp);
          chunkModes.push("RLE");
        } else {
          if (!_zlib) throw new EXRError("zlib backend not configured", "no-zlib");
          const tmp = new Uint8Array(await _zlib.inflate(payload));
          if (tmp.length !== ck.rawSize)
            throw new EXRError(`inflate length ${tmp.length} != raw_size ${ck.rawSize}`, "inflate-size");
          predictorDecode(tmp);
          raw = interleaveDecode(tmp);
          chunkModes.push(COMP_NAME[header.compression]);
        }
      } catch (e) {
        corrupt.push({ chunk: ck.index, y0: ck.y0, y1: ck.y1, reason: e.message || String(e) });
        chunkModes.push("corrupt");
        continue;
      }
      unpackChunk(raw, ck, header, stores);
    }

    const image = {
      bytes,
      header,
      layout,
      offsets,
      stores,
      corrupt,
      chunkModes,
      originalChunks,
      dirtyChunks: new Set(),
      // snapshot kept for repair: filled lazily on first repair call
      repairSnapshot: null,
    };
    image.audit = auditImage(image);
    return image;
  }

  function unpackChunk(raw, ck, header, stores) {
    const { channels, dataWindow: win } = header;
    let rp = 0;
    for (let li = 0; li < ck.nLines; li++) {
      const y = ck.y0 + li;
      for (const ch of channels) {
        if (!channelPresentAtY(ch, y)) continue;
        const xs = samplesX(ch, win);
        const bps = PIXEL_BYTES[ch.pixelType];
        const store = stores.get(ch.name);
        const row = sampleRowIndex(ch, y, win);
        const dstOff = row * xs.length * bps;
        store.set(raw.subarray(rp, rp + xs.length * bps), dstOff);
        rp += xs.length * bps;
      }
    }
    if (rp !== ck.rawSize)
      throw new EXRError(`unpack consumed ${rp} != raw_size ${ck.rawSize}`, "unpack-size");
  }

  // row index inside a channel store (ySampling may be 2; negative y uses modulo)
  function sampleRowIndex(ch, y, win) {
    // first present row >= win.yMin
    let first = win.yMin;
    if (first % ch.ySampling !== 0) first += (ch.ySampling - (first % ch.ySampling));
    return (y - first) / ch.ySampling;
  }

  function sampleColIndex(ch, x, win) {
    let first = win.xMin;
    if (first % ch.xSampling !== 0) first += (ch.xSampling - (first % ch.xSampling));
    return (x - first) / ch.xSampling;
  }

  /* ------------------------------------------------------------------ */
  /* accessors                                                          */
  /* ------------------------------------------------------------------ */
  function getSampleRaw(image, channelName, x, y) {
    const ch = image.header.channels.find(c => c.name === channelName);
    if (!ch || !channelPresentAtY(ch, y) || x % ch.xSampling !== 0) return null;
    const win = image.header.dataWindow;
    if (x < win.xMin || x > win.xMax || y < win.yMin || y > win.yMax) return null;
    const xs = samplesX(ch, win);
    const col = sampleColIndex(ch, x, win);
    const row = sampleRowIndex(ch, y, win);
    const bps = PIXEL_BYTES[ch.pixelType];
    const off = (row * xs.length + col) * bps;
    const store = image.stores.get(channelName);
    const dv = new DataView(store.buffer, store.byteOffset, store.byteLength);
    if (ch.pixelType === PIXEL_TYPE.HALF) return { kind: "half", bits: dv.getUint16(off, true), value: halfToFloat(dv.getUint16(off, true)) };
    if (ch.pixelType === PIXEL_TYPE.FLOAT) return { kind: "float", bits: dv.getUint32(off, true), value: dv.getFloat32(off, true) };
    return { kind: "uint", bits: dv.getUint32(off, true), value: dv.getUint32(off, true) };
  }

  function setSampleNumber(image, channelName, x, y, value) {
    const ch = image.header.channels.find(c => c.name === channelName);
    const win = image.header.dataWindow;
    const xs = samplesX(ch, win);
    const col = sampleColIndex(ch, x, win);
    const row = sampleRowIndex(ch, y, win);
    const bps = PIXEL_BYTES[ch.pixelType];
    const off = (row * xs.length + col) * bps;
    const store = image.stores.get(channelName);
    const dv = new DataView(store.buffer, store.byteOffset, store.byteLength);
    if (ch.pixelType === PIXEL_TYPE.HALF) dv.setUint16(off, f32ToHalfBits(value), true);
    else if (ch.pixelType === PIXEL_TYPE.FLOAT) dv.setFloat32(off, value, true);
    else dv.setUint32(off, Math.max(0, Math.min(0xffffffff, Math.round(value))), true);
    markDirty(image, y);
  }

  function markDirty(image, y) {
    const lpc = LINES_PER_CHUNK[image.header.compression];
    const c = Math.floor((y - image.header.dataWindow.yMin) / lpc);
    image.dirtyChunks.add(c);
  }

  /* ------------------------------------------------------------------ */
  /* audit: subnormal / NaN / Inf counts and coordinates                */
  /* ------------------------------------------------------------------ */
  // compare two finite half bit patterns without float conversion
  function halfLess(a, b) {
    const sa = a >>> 15, sb = b >>> 15;
    if (sa !== sb) return sa === 1; // negative < positive
    const magA = a & 0x7fff, magB = b & 0x7fff;
    return sa === 0 ? magA < magB : magA > magB;
  }

  // reusable single-float scratch so half->float allocates nothing
  const _scratch = new ArrayBuffer(4);
  const _scratchDV = new DataView(_scratch);
  function halfToFloatFast(h) {
    _scratchDV.setUint32(0, halfToFloatBits(h), false);
    return _scratchDV.getFloat32(0, false);
  }

  function auditImage(image) {
    const { channels, dataWindow: win } = image.header;
    const result = {
      width: image.header.width,
      height: image.header.height,
      dataWindow: { ...win },
      displayWindow: { ...image.header.displayWindow },
      compression: COMP_NAME[image.header.compression],
      channels: [],
      corruptChunks: image.corrupt.map(c => ({ ...c })),
      totals: { halfSamples: 0, subnormal: 0, nan: 0, inf: 0, nonFinite: 0 },
    };
    for (const ch of channels) {
      const xs = samplesX(ch, win);
      const nx = xs.length;
      const bps = PIXEL_BYTES[ch.pixelType];
      const store = image.stores.get(ch.name);
      const rows = store.length / (nx * bps);
      const dv = new DataView(store.buffer, store.byteOffset, store.byteLength);
      const info = {
        name: ch.name,
        pixelType: PIXEL_TYPE_NAME[ch.pixelType],
        xSampling: ch.xSampling,
        ySampling: ch.ySampling,
        sampleCount: nx * rows,
        subnormalCount: 0, nanCount: 0, infCount: 0,
        nanCoords: [], infCoords: [], min: null, max: null,
      };
      const firstY = win.yMin + (((ch.ySampling - (win.yMin % ch.ySampling)) % ch.ySampling) + ch.ySampling) % ch.ySampling;
      if (ch.pixelType === PIXEL_TYPE.HALF) {
        let minBits = 0, maxBits = 0, haveMin = false;
        let off = 0;
        for (let r = 0; r < rows; r++) {
          const y = firstY + r * ch.ySampling;
          for (let c = 0; c < nx; c++, off += 2) {
            const h = dv.getUint16(off, true);
            result.totals.halfSamples++;
            const exp = (h >>> 10) & 0x1f;
            const mant = h & 0x3ff;
            if (exp === 0) {
              if (mant !== 0) { info.subnormalCount++; result.totals.subnormal++; }
            } else if (exp === 31) {
              const x = xs[c];
              if (mant === 0) {
                pushCoord(info.infCoords, x, y, h); info.infCount++; result.totals.inf++;
              } else {
                pushCoord(info.nanCoords, x, y, h); info.nanCount++; result.totals.nan++;
              }
              continue;
            }
            if (!haveMin) { minBits = maxBits = h; haveMin = true; }
            else {
              if (halfLess(h, minBits)) minBits = h;
              if (halfLess(maxBits, h)) maxBits = h;
            }
          }
        }
        if (haveMin) { info.min = halfToFloatFast(minBits); info.max = halfToFloatFast(maxBits); }
      } else if (ch.pixelType === PIXEL_TYPE.FLOAT) {
        let minV = 0, maxV = 0, have = false;
        let off = 0;
        for (let r = 0; r < rows; r++) {
          const y = firstY + r * ch.ySampling;
          for (let c = 0; c < nx; c++, off += 4) {
            const v = dv.getFloat32(off, true);
            if (Number.isNaN(v)) {
              pushCoord(info.nanCoords, xs[c], y, dv.getUint32(off, true));
              info.nanCount++; result.totals.nan++;
            } else if (!Number.isFinite(v)) {
              pushCoord(info.infCoords, xs[c], y, dv.getUint32(off, true));
              info.infCount++; result.totals.inf++;
            } else {
              if (!have) { minV = maxV = v; have = true; }
              else { if (v < minV) minV = v; if (v > maxV) maxV = v; }
            }
          }
        }
        if (have) { info.min = minV; info.max = maxV; }
      } else {
        let minV = 0, maxV = 0;
        const total = rows * nx;
        for (let i = 0; i < total; i++) {
          const v = dv.getUint32(i * 4, true);
          if (i === 0 || v < minV) minV = v;
          if (i === 0 || v > maxV) maxV = v;
        }
        info.min = minV; info.max = maxV;
      }
      result.channels.push(info);
    }
    result.totals.nonFinite = result.totals.nan + result.totals.inf;
    return result;
  }

  function pushCoord(list, x, y, bits) {
    if (list.length < 5000) list.push({ x, y, bits: "0x" + (bits >>> 0).toString(16).padStart(charsFor(bits), "0") });
  }
  function charsFor(bits) { return bits > 0xffff ? 8 : 4; }
  function updateMinMax(info, v) {
    if (typeof v !== "number" || Number.isNaN(v) || !Number.isFinite(v)) return;
    if (info.min === null || v < info.min) info.min = v;
    if (info.max === null || v > info.max) info.max = v;
  }

  /* ------------------------------------------------------------------ */
  /* repair: 4-neighbour mean from the ORIGINAL snapshot, finite only   */
  /* ------------------------------------------------------------------ */
  function takeSnapshot(image) {
    const snap = new Map();
    for (const [name, store] of image.stores) snap.set(name, store.slice());
    image.repairSnapshot = snap;
  }

  function isFiniteSample(image, channelName, x, y) {
    const s = getSampleRaw(image, channelName, x, y);
    if (!s) return false;
    return Number.isFinite(s.value);
  }

  function repairChannel(image, channelName) {
    if (!image.repairSnapshot) takeSnapshot(image);
    const ch = image.header.channels.find(c => c.name === channelName);
    if (!ch) throw new EXRError(`no such channel ${channelName}`, "no-channel");
    const win = image.header.dataWindow;
    const xs = samplesX(ch, win);
    const bps = PIXEL_BYTES[ch.pixelType];
    const rows = image.stores.get(channelName).length / (xs.length * bps);
    const firstY = win.yMin + ((ch.ySampling - (win.yMin % ch.ySampling)) % ch.ySampling);

    // work against the snapshot values, write into live stores
    const snapStore = image.repairSnapshot.get(channelName);
    const liveStore = image.stores.get(channelName);
    const snapDV = new DataView(snapStore.buffer, snapStore.byteOffset, snapStore.byteLength);
    const readAt = (r, c) => {
      const off = (r * xs.length + c) * bps;
      if (ch.pixelType === PIXEL_TYPE.HALF) return halfToFloat(snapDV.getUint16(off, true));
      if (ch.pixelType === PIXEL_TYPE.FLOAT) return snapDV.getFloat32(off, true);
      return snapDV.getUint32(off, true);
    };
    const repairs = [];
    for (let r = 0; r < rows; r++) {
      const y = firstY + r * ch.ySampling;
      for (let c = 0; c < xs.length; c++) {
        const x = xs[c];
        const cur = getSampleRaw(image, channelName, x, y);
        if (!cur || Number.isFinite(cur.value)) continue;
        // four neighbours on the snapshot at matching sampling lattice
        const neigh = [];
        const cand = [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]];
        for (const [nr, nc] of cand) {
          if (nr < 0 || nr >= rows || nc < 0 || nc >= xs.length) continue;
          const v = readAt(nr, nc);
          if (Number.isFinite(v)) neigh.push(v);
        }
        const replacement = neigh.length ? neigh.reduce((a, b) => a + b, 0) / neigh.length : 0.0;
        setSampleNumber(image, channelName, x, y, replacement);
        repairs.push({
          x, y,
          kind: Number.isNaN(cur.value) ? "NaN" : (cur.value > 0 ? "+Inf" : "-Inf"),
          replacement,
          neighborCount: neigh.length,
        });
      }
    }
    image.audit = auditImage(image);
    return repairs;
  }

  function repairAll(image) {
    const out = {};
    for (const ch of image.header.channels) {
      const r = repairChannel(image, ch.name);
      if (r.length) out[ch.name] = r;
    }
    return out;
  }

  function resetRepairs(image) {
    if (!image.repairSnapshot) return 0;
    let n = 0;
    for (const [name, snap] of image.repairSnapshot) {
      image.stores.get(name).set(snap);
      n += snap.length;
    }
    image.dirtyChunks.clear();
    image.audit = auditImage(image);
    return n;
  }

  const SAMPLE_CLASS = { ZERO: 0, SUBNORMAL: 1, NORMAL: 2, INF: 3, NAN: 4 };

  // lattice geometry the renderer needs to map samples to window pixels
  function channelLattice(image, name) {
    const ch = image.header.channels.find(c => c.name === name);
    const win = image.header.dataWindow;
    const xs = samplesX(ch, win);
    const bps = PIXEL_BYTES[ch.pixelType];
    const rows = image.stores.get(name).length / (xs.length * bps);
    const firstY = win.yMin + (((ch.ySampling - (win.yMin % ch.ySampling)) % ch.ySampling) + ch.ySampling) % ch.ySampling;
    return {
      name, pixelType: ch.pixelType,
      xSampling: ch.xSampling, ySampling: ch.ySampling,
      firstX: xs[0], firstY, nx: xs.length, rows, xs,
    };
  }

  // all samples of a channel as JS floats (NaN/Inf preserved), row-major on the lattice
  function readChannelFloats(image, name) {
    const ch = image.header.channels.find(c => c.name === name);
    const store = image.stores.get(name);
    const dv = new DataView(store.buffer, store.byteOffset, store.byteLength);
    const bps = PIXEL_BYTES[ch.pixelType];
    const n = store.length / bps;
    const out = new Float32Array(n);
    if (ch.pixelType === PIXEL_TYPE.HALF) {
      for (let i = 0; i < n; i++) out[i] = halfToFloatFast(dv.getUint16(i * 2, true));
    } else if (ch.pixelType === PIXEL_TYPE.FLOAT) {
      for (let i = 0; i < n; i++) out[i] = dv.getFloat32(i * 4, true);
    } else {
      for (let i = 0; i < n; i++) out[i] = dv.getUint32(i * 4, true);
    }
    return out;
  }

  // per-sample classification codes (see SAMPLE_CLASS)
  function classifyStore(image, name) {
    const ch = image.header.channels.find(c => c.name === name);
    const store = image.stores.get(name);
    const dv = new DataView(store.buffer, store.byteOffset, store.byteLength);
    const bps = PIXEL_BYTES[ch.pixelType];
    const n = store.length / bps;
    const out = new Uint8Array(n);
    if (ch.pixelType === PIXEL_TYPE.HALF) {
      for (let i = 0; i < n; i++) {
        const h = dv.getUint16(i * 2, true);
        const exp = (h >>> 10) & 0x1f, mant = h & 0x3ff;
        out[i] = exp === 0 ? (mant === 0 ? SAMPLE_CLASS.ZERO : SAMPLE_CLASS.SUBNORMAL)
          : exp === 31 ? (mant === 0 ? SAMPLE_CLASS.INF : SAMPLE_CLASS.NAN)
          : SAMPLE_CLASS.NORMAL;
      }
    } else if (ch.pixelType === PIXEL_TYPE.FLOAT) {
      for (let i = 0; i < n; i++) {
        const v = dv.getFloat32(i * 4, true);
        if (Number.isNaN(v)) out[i] = SAMPLE_CLASS.NAN;
        else if (!Number.isFinite(v)) out[i] = SAMPLE_CLASS.INF;
        else if (v === 0) out[i] = SAMPLE_CLASS.ZERO;
        else {
          const bits = dv.getUint32(i * 4, true);
          out[i] = ((bits >>> 23) & 0xff) === 0 ? SAMPLE_CLASS.SUBNORMAL : SAMPLE_CLASS.NORMAL;
        }
      }
    } else {
      for (let i = 0; i < n; i++) out[i] = dv.getUint32(i * 4, true) === 0 ? SAMPLE_CLASS.ZERO : SAMPLE_CLASS.NORMAL;
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* re-encode                                                          */
  /* ------------------------------------------------------------------ */
  function buildRawChunk(image, ck) {
    const { channels, dataWindow: win } = image.header;
    const out = new Uint8Array(ck.rawSize);
    let rp = 0;
    for (let li = 0; li < ck.nLines; li++) {
      const y = ck.y0 + li;
      for (const ch of channels) {
        if (!channelPresentAtY(ch, y)) continue;
        const xs = samplesX(ch, win);
        const bps = PIXEL_BYTES[ch.pixelType];
        const row = sampleRowIndex(ch, y, win);
        const srcOff = row * xs.length * bps;
        const len = xs.length * bps;
        out.set(image.stores.get(ch.name).subarray(srcOff, srcOff + len), rp);
        rp += len;
      }
    }
    return out;
  }

  async function encodeChunkPayload(compression, raw) {
    if (compression === COMP.NONE) return { payload: raw, mode: "NONE" };
    // transform: interleave then predictor (reverse of decode)
    const tmp = interleaveEncode(raw);
    predictorEncode(tmp);
    if (compression === COMP.RLE) {
      const packed = rleEncode(tmp);
      if (packed.length >= raw.length) return { payload: raw, mode: "raw-fallback" };
      return { payload: packed, mode: "RLE" };
    }
    if (!_zlib) throw new EXRError("zlib backend not configured", "no-zlib");
    const packed = await _zlib.deflate(tmp);
    if (packed.length >= raw.length) return { payload: raw, mode: "raw-fallback" };
    return { payload: packed, mode: COMP_NAME[compression] };
  }

  async function writeEXR(image, { compression = null } = {}) {
    const comp = compression === null ? image.header.compression : compression;
    if (!(comp >= 0 && comp <= 3)) throw new EXRError("bad compression choice", "bad-compression");
    const sameComp = comp === image.header.compression;
    // rebuild header, preserving every original attribute payload
    const w = new Writer();
    w.u32(MAGIC);
    w.u32(VERSION);
    const sortedAttrs = [...image.header.attrs.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const attr of sortedAttrs) {
      let payload = attr.payload;
      if (attr.name === "compression") {
        payload = new Uint8Array([comp]);
      } else if (attr.name === "channels") {
        payload = chlistBytes(image.header.channels);
      }
      w.cstr(attr.name);
      w.cstr(attr.type);
      w.u32(payload.length);
      w.push(payload);
    }
    w.u8(0); // header terminator

    const layout = chunkLayout({ ...image.header, compression: comp });
    // placeholder offset table; patch after chunks
    const tablePos = w.length;
    for (let i = 0; i < layout.numChunks; i++) w.u64(0);
    const chunkOffsets = [];
    const modes = [];
    for (const ck of layout.chunks) {
      chunkOffsets.push(w.length);
      const orig = sameComp ? image.originalChunks[ck.index] : null;
      // untouched chunk: write original bytes back verbatim. This covers both
      // good chunks (bit-identical lossless readback) and still-corrupt chunks
      // (their surviving lines are preserved inside the original payload).
      if (orig && !image.dirtyChunks.has(ck.index)) {
        w.i32(orig.y);
        w.i32(orig.packedSize);
        w.push(orig.payload);
        modes.push(image.chunkModes[ck.index] || "original");
        continue;
      }
      // missing (corrupt-with-no-payload) and never edited: keep a zero-filled
      // raw block so the exported file stays structurally valid
      const raw = buildRawChunk(image, ck);
      const { payload, mode } = await encodeChunkPayload(comp, raw);
      w.i32(ck.y0);
      w.i32(payload.length);
      w.push(payload);
      modes.push(mode);
    }
    const file = w.finish();
    const dv = new DataView(file.buffer);
    for (let i = 0; i < layout.numChunks; i++) {
      const v = chunkOffsets[i];
      dv.setUint32(tablePos + i * 8, v % 0x100000000, true);
      dv.setUint32(tablePos + i * 8 + 4, Math.floor(v / 0x100000000), true);
    }
    return { bytes: file, chunkModes: modes };
  }

  /* ------------------------------------------------------------------ */
  /* layers (channel name prefix before the last dot)                   */
  /* ------------------------------------------------------------------ */
  function layerOf(channelName) {
    const i = channelName.lastIndexOf(".");
    return i < 0 ? "" : channelName.slice(0, i);
  }
  function baseName(channelName) {
    const i = channelName.lastIndexOf(".");
    return i < 0 ? channelName : channelName.slice(i + 1);
  }
  function groupLayers(channels) {
    const map = new Map();
    for (const c of channels) {
      const layer = layerOf(c.name) || "(root)";
      if (!map.has(layer)) map.set(layer, []);
      map.get(layer).push(c);
    }
    return [...map.entries()].map(([name, chans]) => ({ name, channels: chans }));
  }

  return {
    MAGIC, VERSION, COMP, COMP_NAME, LINES_PER_CHUNK, PIXEL_TYPE, PIXEL_BYTES,
    PIXEL_TYPE_NAME, MAX_CHANNELS, MAX_DIM, EXRError,
    setZlib,
    Reader, Writer,
    halfToFloat, halfToFloatBits, f32ToHalfBits, f32BitsOf, bitsToF32, classifyHalf,
    rleDecode, rleEncode,
    predictorDecode, predictorEncode, interleaveDecode, interleaveEncode,
    parseHeader, parseChlist, parseBox2i, box2iBytes, chlistBytes,
    chunkLayout, samplesX, sampleRowIndex, sampleColIndex, channelPresentAtY,
    parseEXR, unpackChunk, getSampleRaw, setSampleNumber,
    auditImage, takeSnapshot, repairChannel, repairAll, resetRepairs,
    channelLattice, readChannelFloats, classifyStore, SAMPLE_CLASS,
    writeEXR, buildRawChunk, encodeChunkPayload,
    layerOf, baseName, groupLayers,
  };
});
