/*
 * MP3 比特蓄水池无损拼接与增益步进 — 核心引擎
 * ------------------------------------------------------------
 * 纯手写 MPEG-1 Audio Layer III 帧解析 / 边信息位级改写 / CRC-16 /
 * main_data 蓄水池重排（动态规划）/ Xing|Info 头帧生成。
 * 不依赖 ffmpeg、lame 或任何现成 MP3 库。
 *
 * 浏览器挂到 window.MP3RS，Node 通过 module.exports 暴露。
 */
(function (root) {
  'use strict';

  /* ============================================================
   * 常量
   * ========================================================== */
  const BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const SAMPLE_RATES = [44100, 48000, 32000, 0];
  const MAX_FRAMES = 12000;
  const MAX_SOURCES = 4;
  const RESERVOIR_MAX = 511; // main_data_begin 9 bit
  const XING_BITRATE_INDEX = 5; // 64 kbps，与样例一致

  const ERROR_CODES = {
    BAD_SYNC: '坏同步 / 垃圾间隙',
    ILLEGAL_BITRATE: '非法码率索引',
    ILLEGAL_SAMPLE_RATE: '非法采样率索引',
    UNSUPPORTED_VERSION: '不支持的 MPEG 版本',
    UNSUPPORTED_LAYER: '不支持的 Layer',
    TRUNCATED_FRAME: '帧被截断',
    CRC_MISMATCH: 'CRC-16 不匹配',
    RESERVOIR_UNDERFLOW: '蓄水池回溯越界',
    MAIN_DATA_OVERFLOW: '主数据超出可用蓄水池',
    PAYLOAD_EXCEEDS_MAX_RESERVOIR: '载荷超过最大蓄水池容量',
    MIXED_SAMPLE_RATE: '混采样率拼接',
    MIXED_CHANNELS: '混声道数拼接',
    TOO_MANY_SOURCES: '素材数量超过上限',
    OUTPUT_FRAME_LIMIT: '输出帧数超过上限',
    NO_FRAMES: '没有可输出的帧',
    INVALID_RANGE: '片段帧区间非法',
    INVALID_GAIN_STEP: '增益步进非法',
    EMPTY_FILE: '空文件',
    TAG_ONLY: '文件仅含标签',
    INTERNAL: '内部错误'
  };

  /* ============================================================
   * 错误
   * ========================================================== */
  class Mp3Error extends Error {
    constructor(code, byteOffset, frameIndex, message, extra) {
      super(message || ERROR_CODES[code] || code);
      this.name = 'Mp3Error';
      this.code = code;
      this.byteOffset = byteOffset === null || byteOffset === undefined ? null : byteOffset;
      this.frameIndex = frameIndex === null || frameIndex === undefined ? null : frameIndex;
      if (extra) Object.assign(this, extra);
    }
    toJSON() {
      return { code: this.code, byteOffset: this.byteOffset, frameIndex: this.frameIndex, message: this.message };
    }
  }

  function fail(code, byteOffset, frameIndex, message, extra) {
    throw new Mp3Error(code, byteOffset, frameIndex, message, extra);
  }

  /* ============================================================
   * 位读写（MSB 优先）
   * ========================================================== */
  function getBits(buf, bitPos, n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const p = bitPos + i;
      v = (v << 1) | ((buf[p >> 3] >> (7 - (p & 7))) & 1);
    }
    return v >>> 0;
  }

  function setBits(buf, bitPos, n, value) {
    for (let i = 0; i < n; i++) {
      const p = bitPos + i;
      const bit = (value >>> (n - 1 - i)) & 1;
      const mask = 1 << (7 - (p & 7));
      if (bit) buf[p >> 3] |= mask;
      else buf[p >> 3] &= ~mask;
    }
  }

  /* ============================================================
   * CRC-16：多项式 0x8005，初值 0xFFFF，MSB 优先
   * ========================================================== */
  const CRC_TABLE = (function () {
    const t = new Uint16Array(256);
    for (let i = 0; i < 256; i++) {
      let crc = i << 8;
      for (let b = 0; b < 8; b++) {
        crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
      }
      t[i] = crc;
    }
    return t;
  })();

  function crc16(bytes, init) {
    let crc = init === undefined ? 0xffff : init;
    for (let i = 0; i < bytes.length; i++) {
      crc = ((crc << 8) & 0xffff) ^ CRC_TABLE[((crc >> 8) ^ bytes[i]) & 0xff];
    }
    return crc;
  }

  /* ============================================================
   * 帧头
   * ========================================================== */
  function parseHeader(buf, offset) {
    if (offset + 4 > buf.length) return null;
    const b0 = buf[offset], b1 = buf[offset + 1], b2 = buf[offset + 2], b3 = buf[offset + 3];
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
    const version = (b1 >> 3) & 0x3;
    const layer = (b1 >> 1) & 0x3;
    const protectionBit = b1 & 0x1;
    const bitrateIndex = (b2 >> 4) & 0xf;
    const sampleRateIndex = (b2 >> 2) & 0x3;
    const paddingBit = (b2 >> 1) & 0x1;
    const privateBit = b2 & 0x1;
    const mode = (b3 >> 6) & 0x3;
    return {
      offset, version, layer, protectionBit, bitrateIndex, sampleRateIndex,
      paddingBit, privateBit, mode, b3,
      bitrate: BITRATES[bitrateIndex] || 0,
      sampleRate: SAMPLE_RATES[sampleRateIndex] || 0
    };
  }

  function channelCount(mode) { return mode === 3 ? 1 : 2; }
  function frameLength(bitrateKbps, sampleRate, paddingBit) {
    return Math.floor((144000 * bitrateKbps) / sampleRate) + paddingBit;
  }
  function sideInfoBytes(nch) { return nch === 1 ? 17 : 32; }
  function sideInfoOffset(protectionBit) { return 4 + (protectionBit === 0 ? 2 : 0); }
  function crcBytesOf(protectionBit) { return protectionBit === 0 ? 2 : 0; }

  function buildHeaderBytes(h) {
    const b0 = 0xff;
    const b1 = 0xe0 | ((h.version & 0x3) << 3) | ((h.layer & 0x3) << 1) | (h.protectionBit & 0x1);
    const b2 = ((h.bitrateIndex & 0xf) << 4) | ((h.sampleRateIndex & 0x3) << 2) | ((h.paddingBit & 0x1) << 1) | (h.privateBit & 0x1);
    const b3 = h.b3 !== undefined ? h.b3 : ((h.mode & 0x3) << 6);
    return new Uint8Array([b0, b1, b2, b3]);
  }

  /* ============================================================
   * 边信息
   * ========================================================== */
  function parseSideInfo(sideBuf, nch, baseBit) {
    const start = baseBit || 0;
    const mainDataBegin = getBits(sideBuf, start, 9);
    const privateBitsLen = nch === 1 ? 5 : 3;
    const scfsiLen = nch === 1 ? 4 : 8;
    const granules = [];
    const blockBase = start + 9 + privateBitsLen + scfsiLen;
    for (let gr = 0; gr < 2; gr++) {
      for (let ch = 0; ch < nch; ch++) {
        const blockBit = blockBase + (gr * nch + ch) * 59;
        granules.push({
          gr, ch, bitOffset: blockBit,
          part2_3_length: getBits(sideBuf, blockBit, 12),
          big_values: getBits(sideBuf, blockBit + 12, 9),
          global_gain: getBits(sideBuf, blockBit + 21, 8)
        });
      }
    }
    let totalP23 = 0;
    for (const g of granules) totalP23 += g.part2_3_length;
    return {
      mainDataBegin, privateBitsLen, scfsiLen, granules,
      totalPart2_3Length: totalP23,
      dataBytes: Math.ceil(totalP23 / 8)
    };
  }

  /* ============================================================
   * ID3
   * ========================================================== */
  function parseId3v2(buf) {
    if (buf.length < 10) return { present: false, length: 0 };
    if (!(buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33)) return { present: false, length: 0 };
    const sz = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    const footer = (buf[5] & 0x10) ? 10 : 0;
    return { present: true, length: 10 + sz + footer, bytes: buf.slice(0, 10 + sz + footer) };
  }

  function parseId3v1(buf) {
    if (buf.length < 128) return { present: false, length: 0, offset: buf.length };
    const o = buf.length - 128;
    if (buf[o] === 0x54 && buf[o + 1] === 0x41 && buf[o + 2] === 0x47) {
      return { present: true, length: 128, offset: o, bytes: buf.slice(o) };
    }
    return { present: false, length: 0, offset: buf.length };
  }

  /* ============================================================
   * Xing / Info
   * ========================================================== */
  const XING_MAGIC = 0x58696e67; // "Xing"
  const INFO_MAGIC = 0x496e666f; // "Info"

  function findXingTag(frameBuf) {
    for (let i = 4; i + 8 <= frameBuf.length; i++) {
      const m = ((frameBuf[i] << 24) | (frameBuf[i + 1] << 16) | (frameBuf[i + 2] << 8) | frameBuf[i + 3]) >>> 0;
      if (m === XING_MAGIC || m === INFO_MAGIC) return { offset: i, isInfo: m === INFO_MAGIC };
    }
    return null;
  }

  function readU32(buf, p) {
    return ((buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3]) >>> 0;
  }
  function writeU32(buf, p, v) {
    buf[p] = (v >>> 24) & 0xff; buf[p + 1] = (v >>> 16) & 0xff;
    buf[p + 2] = (v >>> 8) & 0xff; buf[p + 3] = v & 0xff;
  }

  function readXing(frameBuf, tagOffset) {
    let p = tagOffset + 4;
    const flags = readU32(frameBuf, p); p += 4;
    const out = { flags };
    if (flags & 0x1) { out.frames = readU32(frameBuf, p); p += 4; }
    if (flags & 0x2) { out.bytes = readU32(frameBuf, p); p += 4; }
    if (flags & 0x4) { out.toc = frameBuf.slice(p, p + 100); p += 100; }
    if (flags & 0x8) { out.quality = readU32(frameBuf, p); }
    return out;
  }

  /* ============================================================
   * MP3 流解析（含 CRC 与蓄水池结构校验）
   * ========================================================== */
  function parseMp3(arrayBuffer, sourceName) {
    const buf = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    if (buf.length === 0) fail('EMPTY_FILE', 0, null, '文件为空');

    const id3v2 = parseId3v2(buf);
    let pos = id3v2.length;
    const id3v1 = parseId3v1(buf);
    const audioEnd = id3v1.present ? id3v1.offset : buf.length;
    if (pos >= audioEnd) fail('TAG_ONLY', pos, null, '文件仅包含标签，没有音频帧');

    const firstHeader = parseHeader(buf, pos);
    if (!firstHeader) fail('BAD_SYNC', pos, null, `偏移 ${pos}：未找到有效的 MPEG-1 Layer III 帧同步`);
    validateHeaderFixed(firstHeader, pos, null);

    const frames = [];
    let xingInfo = null;
    let sawFirst = false;
    // 逻辑蓄水池：已出现各帧槽位字节的拼接（跳过帧头/CRC/边信息）
    let reservoir = [];

    while (pos + 4 <= audioEnd) {
      const h = parseHeader(buf, pos);
      if (!h) fail('BAD_SYNC', pos, frames.length, `偏移 ${pos}：在预期位置没有帧同步字（垃圾间隙）`);
      validateHeaderFixed(h, pos, frames.length);
      const len = frameLength(h.bitrate, h.sampleRate, h.paddingBit);
      if (pos + len > audioEnd) {
        fail('TRUNCATED_FRAME', pos, frames.length, `偏移 ${pos}：帧被截断（需要 ${len} 字节，剩余 ${audioEnd - pos}）`);
      }
      const nch = channelCount(h.mode);
      const crcBytes = crcBytesOf(h.protectionBit);
      const sideOff = sideInfoOffset(h.protectionBit);
      const sideBytes = sideInfoBytes(nch);
      const sideBuf = buf.subarray(pos + sideOff, pos + sideOff + sideBytes);

      if (!sawFirst) {
        sawFirst = true;
        const tag = findXingTag(buf.subarray(pos, pos + len));
        if (tag) {
          xingInfo = readXing(buf.subarray(pos, pos + len), tag.offset);
          xingInfo.offset = pos;
          xingInfo.length = len;
          pos += len;
          continue;
        }
      }

      const si = parseSideInfo(sideBuf, nch);

      if (h.protectionBit === 0) {
        const stored = (buf[pos + 4] << 8) | buf[pos + 5];
        const covered = new Uint8Array(2 + sideBytes);
        covered[0] = buf[pos + 2]; covered[1] = buf[pos + 3];
        covered.set(sideBuf, 2);
        const calc = crc16(covered);
        if (calc !== stored) {
          fail('CRC_MISMATCH', pos, frames.length,
            `帧 ${frames.length}（偏移 ${pos}）CRC-16 校验失败：存储 0x${stored.toString(16).padStart(4, '0')}，计算 0x${calc.toString(16).padStart(4, '0')}`);
        }
      }

      const dataStart = pos + sideOff + sideBytes;
      const d = si.dataBytes;
      const slotLen = len - 4 - crcBytes - sideBytes;
      const prevLen = reservoir.length;
      // 先把本帧槽位追加进逻辑蓄水池（读取窗口可延伸进本帧槽位）
      for (let i = 0; i < slotLen; i++) reservoir.push(buf[dataStart + i]);
      // 可从前面蓄水池回溯的字节数（上限 511）
      const available = Math.min(RESERVOIR_MAX, prevLen);
      if (si.mainDataBegin > available) {
        fail('RESERVOIR_UNDERFLOW', pos, frames.length,
          `帧 ${frames.length}（偏移 ${pos}）main_data_begin=${si.mainDataBegin} 超过可用蓄水池 ${available} 字节`);
      }
      if (d > si.mainDataBegin + slotLen) {
        fail('MAIN_DATA_OVERFLOW', pos, frames.length,
          `帧 ${frames.length}（偏移 ${pos}）载荷 ${d} 字节超过 main_data_begin + 槽位 = ${si.mainDataBegin + slotLen} 字节`);
      }
      const start = prevLen - si.mainDataBegin;
      const payload = Uint8Array.from(reservoir.slice(start, start + d));
      // 仅保留最近 2048 字节（mdb 最大 511 + 单帧最大载荷）
      if (reservoir.length > 4096) reservoir = reservoir.slice(reservoir.length - 2048);

      frames.push({
        index: frames.length, offset: pos, length: len, header: h, nch,
        sideInfo: si, dataStart, slotLength: slotLen, payload, bytes: buf.slice(pos, pos + len)
      });
      pos += len;
    }

    if (frames.length === 0) fail('NO_FRAMES', pos, null, '没有解析到任何音频帧');

    const sr = frames[0].header.sampleRate;
    const nch0 = frames[0].nch;
    for (const f of frames) {
      if (f.header.sampleRate !== sr) {
        fail('MIXED_SAMPLE_RATE', f.offset, f.index, `文件内混采样率：帧 ${f.index} 为 ${f.header.sampleRate}Hz，首帧为 ${sr}Hz`);
      }
      if (f.nch !== nch0) {
        fail('MIXED_CHANNELS', f.offset, f.index, `文件内混声道数：帧 ${f.index} 为 ${f.nch} 声道，首帧为 ${nch0}`);
      }
    }

    let available = 0;
    for (const f of frames) {
      const si = f.sideInfo;
      const slot = f.length - 4 - crcBytesOf(f.header.protectionBit) - sideInfoBytes(f.nch);
      const d = si.dataBytes;
      if (si.mainDataBegin > available) {
        fail('RESERVOIR_UNDERFLOW', f.offset, f.index,
          `帧 ${f.index}（偏移 ${f.offset}）main_data_begin=${si.mainDataBegin} 超过可用蓄水池 ${available} 字节`);
      }
      if (d > si.mainDataBegin + slot) {
        fail('MAIN_DATA_OVERFLOW', f.offset, f.index,
          `帧 ${f.index}（偏移 ${f.offset}）载荷 ${d} 字节超过 main_data_begin + 槽位 = ${si.mainDataBegin + slot} 字节`);
      }
      available = Math.min(RESERVOIR_MAX, available + slot - d);
    }

    return {
      name: sourceName || 'mp3', bytes: buf, id3v2, id3v1, xing: xingInfo,
      sampleRate: sr, channels: nch0, frames
    };
  }

  function validateHeaderFixed(h, offset, frameIndex) {
    if (h.version !== 3) fail('UNSUPPORTED_VERSION', offset, frameIndex, `偏移 ${offset}：仅支持 MPEG-1（version=3）`);
    if (h.layer !== 1) fail('UNSUPPORTED_LAYER', offset, frameIndex, `偏移 ${offset}：仅支持 Layer III`);
    if (h.bitrateIndex === 0 || h.bitrateIndex === 15) {
      fail('ILLEGAL_BITRATE', offset, frameIndex, `偏移 ${offset}：非法码率索引 ${h.bitrateIndex}`);
    }
    if (h.sampleRateIndex === 3) {
      fail('ILLEGAL_SAMPLE_RATE', offset, frameIndex, `偏移 ${offset}：非法采样率索引 3`);
    }
  }

  /* ============================================================
   * 片段 → 输出序列
   * ========================================================== */
  function buildOutputSequence(clips, sources, options) {
    const opts = options || {};
    const out = [];
    const srcMap = sources instanceof Map ? sources : new Map(Object.entries(sources || {}));
    for (let ci = 0; ci < clips.length; ci++) {
      const c = clips[ci];
      const src = srcMap.get(c.sourceId);
      if (!src) fail('INTERNAL', null, null, `片段引用了不存在的素材 ${c.sourceId}`);
      const start = c.startFrame | 0;
      const end = c.endFrame | 0;
      if (!(start >= 0 && end <= src.frames.length && start < end)) {
        fail('INVALID_RANGE', null, start, `片段 [${start}, ${end}) 非法，素材 ${c.sourceId} 共 ${src.frames.length} 帧`);
      }
      const gs = c.gainStep | 0;
      if (gs < -20 || gs > 20) fail('INVALID_GAIN_STEP', null, start, `增益步进 ${gs} 超出 [-20, 20]`);
      for (let fi = start; fi < end; fi++) {
        if (out.length >= MAX_FRAMES) {
          fail('OUTPUT_FRAME_LIMIT', null, out.length, `输出帧数超过上限 ${MAX_FRAMES}`);
        }
        out.push({
          sourceId: c.sourceId, source: src, frame: src.frames[fi],
          sourceFrameIndex: fi, gainStep: gs, outputIndex: out.length, clipIndex: ci
        });
      }
    }
    if (out.length === 0) fail('NO_FRAMES', null, null, '没有可输出的帧');
    return out;
  }

  /* ============================================================
   * 增益改写（只改边信息，main_data 不动）
   * ========================================================== */
  function applyGainToSide(sideBuf, nch, gainStep) {
    const clamped = [];
    if (!gainStep) return { sideBuf, clamped };
    const base = 9 + (nch === 1 ? 5 : 3) + (nch === 1 ? 4 : 8);
    for (let gr = 0; gr < 2; gr++) {
      for (let ch = 0; ch < nch; ch++) {
        const off = base + (gr * nch + ch) * 59 + 21;
        const raw = getBits(sideBuf, off, 8);
        let next = raw + gainStep;
        let clampedFlag = false;
        if (next > 255) { next = 255; clampedFlag = true; }
        else if (next < 0) { next = 0; clampedFlag = true; }
        if (next !== raw) setBits(sideBuf, off, 8, next);
        if (clampedFlag) clamped.push({ gr, ch, rawValue: raw, clampedValue: next });
      }
    }
    return { sideBuf, clamped };
  }

  /* ============================================================
   * 动态规划：全局最小总字节数蓄水池重排
   * ========================================================== */
  function planLayout(items, sampleRate, nch) {
    const first = items[0];
    const slot15Of = (it) => frameLength(BITRATES[14], sampleRate, 0) - 4 - it.crcBytes - sideInfoBytes(nch);
    const needPreamble = first.d > slot15Of(first) && first.d <= slot15Of(first) + RESERVOIR_MAX;
    if (first.d > slot15Of(first) + RESERVOIR_MAX) {
      fail('PAYLOAD_EXCEEDS_MAX_RESERVOIR', first.offset, 0,
        `首帧载荷 ${first.d} 字节超过最大蓄水池 ${slot15Of(first) + RESERVOIR_MAX} 字节`);
    }

    const all = needPreamble ? [{ preamble: true, d: 0, crcBytes: 0 }].concat(items) : items;
    const n = all.length;
    const STATES = RESERVOIR_MAX + 1;
    const INF = 0x3fffffff;
    const choice = new Uint8Array(n * STATES);
    let next = new Int32Array(STATES);
    let cur = new Int32Array(STATES);
    const lens = new Int32Array(15);
    const slots = new Int32Array(15);

    for (let i = n - 1; i >= 0; i--) {
      const it = all[i];
      const d = it.d;
      const crcB = it.crcBytes;
      const cb = i * STATES;
      for (let b = 1; b <= 14; b++) {
        lens[b] = frameLength(BITRATES[b], sampleRate, 0);
        slots[b] = lens[b] - 4 - crcB - sideInfoBytes(nch);
      }
      for (let u = 0; u < STATES; u++) {
        let best = INF, bestB = 0;
        for (let b = 1; b <= 14; b++) {
          const s = slots[b];
          if (u + s < d) continue;
          let nu = u + s - d;
          if (nu > RESERVOIR_MAX) nu = RESERVOIR_MAX;
          const cost = lens[b] + next[nu];
          if (cost < best) { best = cost; bestB = b; }
        }
        cur[u] = best;
        choice[cb + u] = bestB;
      }
      const tmp = next; next = cur; cur = tmp;
    }

    const totalBytes = next[0];
    if (totalBytes >= INF) fail('PAYLOAD_EXCEEDS_MAX_RESERVOIR', null, 0, '无法在蓄水池约束下完成重排');

    const plan = [];
    const reservoirBefore = [];
    const reservoirAfter = [];
    let u = 0;
    for (let i = 0; i < n; i++) {
      const it = all[i];
      const b = choice[i * STATES + u];
      if (!b) fail('PAYLOAD_EXCEEDS_MAX_RESERVOIR', null, i, `第 ${i} 帧无法分配合法码率`);
      const len = frameLength(BITRATES[b], sampleRate, 0);
      const slot = len - 4 - it.crcBytes - sideInfoBytes(nch);
      const after = u + slot - it.d;
      const padding = Math.max(0, after - RESERVOIR_MAX);
      plan.push({
        bitrateIndex: b, mainDataBegin: u, slotSize: slot, frameLength: len,
        paddingBytes: after > RESERVOIR_MAX ? after - RESERVOIR_MAX : 0,
        preamble: !!it.preamble
      });
      reservoirBefore.push(u);
      u = Math.min(RESERVOIR_MAX, after);
      reservoirAfter.push(u);
    }
    return { plan, all, totalBytes, reservoirBefore, reservoirAfter, preambleCount: needPreamble ? 1 : 0 };
  }

  /* ============================================================
   * 编码：构建连续 main_data 流 + 帧 + Xing/Info
   * ========================================================== */
  function encodeProject(outputSequence, layout, opts) {
    const options = opts || {};
    const firstItem = outputSequence[0];
    const sampleRate = firstItem.frame.header.sampleRate;
    const nch = firstItem.frame.nch;
    const all = layout.all;
    const plan = layout.plan;
    const n = all.length;
    const sideBytes = sideInfoBytes(nch);

    // 1. 预算每帧的输出帧长、槽位、payload 与边信息
    const entries = [];
    let streamLength = 0;
    let clampEvents = [];
    let planIdx = 0;
    const firstMode = firstItem.frame.header.mode;
    const firstB3 = firstItem.frame.header.b3;
    for (let i = 0; i < n; i++) {
      const it = all[i];
      const p = plan[i];
      let payload = null;
      let side = null;
      let headerB3 = firstB3;
      let privateBit = 0;
      let protectionBit = 1;
      let mode = firstMode;
      let srcFrame = null;
      let gainStep = 0;
      let outputIndex = -1;
      if (!it.preamble) {
        const seq = outputSequence[planIdx];
        srcFrame = seq.frame;
        gainStep = seq.gainStep;
        outputIndex = seq.outputIndex;
        payload = seq.frame.payload;
        // 拷贝边信息并做增益改写
        const rawSide = seq.source.bytes.subarray(
          seq.frame.dataStart - sideBytes,
          seq.frame.dataStart
        );
        side = rawSide.slice();
        if (gainStep) {
          const r = applyGainToSide(side, nch, gainStep);
          for (const c of r.clamped) {
            clampEvents.push({
              // 输出帧序号（含静音前导），与图表 / 报告索引一致
              outputFrame: i, gr: c.gr, ch: c.ch,
              rawValue: c.rawValue, clampedValue: c.clampedValue
            });
          }
        }
        headerB3 = seq.frame.header.b3;
        privateBit = seq.frame.header.privateBit;
        protectionBit = seq.frame.header.protectionBit;
        mode = seq.frame.header.mode;
        planIdx++;
      }
      streamLength += payload ? payload.length : 0;
      streamLength += p.paddingBytes;
      entries.push({
        plan: p, payload, side, headerB3, privateBit, protectionBit, mode,
        crcBytes: it.crcBytes, preamble: !!it.preamble, srcFrame, gainStep, outputIndex
      });
    }

    // 2. 构建连续 main_data 流（payload + 溢出补 0）
    const stream = new Uint8Array(streamLength);
    let sp = 0;
    for (const e of entries) {
      if (e.payload && e.payload.length) { stream.set(e.payload, sp); sp += e.payload.length; }
      sp += e.plan.paddingBytes; // 0x00
    }
    if (sp !== streamLength) throw new Error('stream length mismatch');

    // 3. 组装帧
    const frames = [];
    const slotStarts = [];
    let tail = 0;
    for (let i = 0; i < n; i++) {
      const e = entries[i];
      const p = e.plan;
      const len = p.frameLength;
      const slot = p.slotSize;
      const crcB = e.crcBytes;
      const out = new Uint8Array(len);
      // 头
      const hb = buildHeaderBytes({
        version: 3, layer: 1, protectionBit: e.protectionBit,
        bitrateIndex: p.bitrateIndex, sampleRateIndex: firstItem.frame.header.sampleRateIndex,
        paddingBit: 0, privateBit: e.privateBit, mode: e.mode, b3: e.headerB3
      });
      out.set(hb, 0);
      let off = 4;
      if (crcB) off += 2;
      // 边信息（含 mdb 与增益）
      const side = e.side ? e.side.slice() : new Uint8Array(sideBytes); // 前导全 0
      setBits(side, 0, 9, p.mainDataBegin);
      out.set(side, off);
      off += sideBytes;
      // 槽位：从流中切出（不足补 0）
      slotStarts.push(tail);
      const avail = Math.min(slot, Math.max(0, streamLength - tail));
      if (avail > 0) out.set(stream.subarray(tail, tail + avail), off);
      tail += slot;
      // CRC
      if (crcB) {
        const covered = new Uint8Array(2 + sideBytes);
        covered[0] = out[2]; covered[1] = out[3];
        covered.set(out.subarray(6, 6 + sideBytes), 2);
        const c = crc16(covered);
        out[4] = (c >> 8) & 0xff; out[5] = c & 0xff;
      }
      frames.push({ bytes: out, plan: p, entry: e });
    }

    // 4. 统计与 Xing / Info
    const xingLen = frameLength(BITRATES[XING_BITRATE_INDEX], sampleRate, 0);
    let audioTotal = 0;
    const lens = [];
    const bitrates = [];
    for (const f of frames) {
      lens.push(f.bytes.length);
      audioTotal += f.bytes.length;
      bitrates.push(f.plan.bitrateIndex);
    }
    const sameBitrate = bitrates.every((b) => b === bitrates[0]);
    const totalBytes = xingLen + audioTotal;
    const toc = buildToc(lens, xingLen, totalBytes);
    const xingFrame = buildXingFrame({
      sampleRate, channels: nch, mode: firstItem.frame.header.mode,
      sampleRateIndex: firstItem.frame.header.sampleRateIndex,
      frameCount: frames.length, totalBytes, toc, sameBitrate
    });

    // 5. 文件（可选保留标签）
    const keepTags = options.keepTags !== false;
    const id3v2Bytes = keepTags && firstItem.source.id3v2.present ? firstItem.source.id3v2.bytes : null;
    const id3v1Bytes = keepTags && firstItem.source.id3v1.present ? firstItem.source.id3v1.bytes : null;

    let totalLen = xingLen + audioTotal + (id3v2Bytes ? id3v2Bytes.length : 0) + (id3v1Bytes ? id3v1Bytes.length : 0);
    const file = new Uint8Array(totalLen);
    let fp = 0;
    if (id3v2Bytes) { file.set(id3v2Bytes, fp); fp += id3v2Bytes.length; }
    file.set(xingFrame, fp); fp += xingLen;
    for (const f of frames) { file.set(f.bytes, fp); fp += f.bytes.length; }
    if (id3v1Bytes) { file.set(id3v1Bytes, fp); fp += id3v1Bytes.length; }

    return {
      file, frames, xing: { frame: xingFrame, frameCount: frames.length, totalBytes, toc, sameBitrate, offset: id3v2Bytes ? id3v2Bytes.length : 0, length: xingLen },
      layout, entries, slotStarts, stream, streamLength,
      clampEvents, sampleRate, channels: nch, audioTotal,
      timing: {}
    };
  }

  /* ============================================================
   * Xing/Info 帧
   * ========================================================== */
  function buildXingFrame(opts) {
    const { sampleRate, channels, mode, sampleRateIndex, frameCount, totalBytes, toc, sameBitrate } = opts;
    const siBytes = sideInfoBytes(channels);
    const len = frameLength(BITRATES[XING_BITRATE_INDEX], sampleRate, 0);
    const frame = new Uint8Array(len);
    const hb = buildHeaderBytes({
      version: 3, layer: 1, protectionBit: 1,
      bitrateIndex: XING_BITRATE_INDEX,
      sampleRateIndex: sampleRateIndex === undefined ? SAMPLE_RATES.indexOf(sampleRate) : sampleRateIndex,
      paddingBit: 0, mode: mode === undefined ? (channels === 1 ? 3 : 0) : mode,
      privateBit: 0, b3: (mode === undefined ? (channels === 1 ? 3 : 0) : mode) << 6
    });
    frame.set(hb, 0);
    let p = 4 + siBytes;
    const magic = sameBitrate ? 'Info' : 'Xing';
    frame[p] = magic.charCodeAt(0); frame[p + 1] = magic.charCodeAt(1);
    frame[p + 2] = magic.charCodeAt(2); frame[p + 3] = magic.charCodeAt(3);
    p += 4;
    writeU32(frame, p, 0xf); p += 4;
    writeU32(frame, p, frameCount); p += 4;
    writeU32(frame, p, totalBytes); p += 4;
    if (toc) frame.set(toc.subarray ? toc.subarray(0, 100) : toc.slice(0, 100), p);
    p += 100;
    writeU32(frame, p, 0);
    return frame;
  }

  function buildToc(frameLengths, xingLength, totalBytes) {
    const N = frameLengths.length;
    const toc = new Uint8Array(100);
    const prefix = new Int32Array(N + 1);
    for (let i = 0; i < N; i++) prefix[i + 1] = prefix[i] + frameLengths[i];
    for (let k = 1; k < 100; k++) {
      const idx = Math.floor((k * N) / 100) + 1;
      if (idx >= N) { toc[k] = 255; continue; }
      const off = xingLength + prefix[idx];
      toc[k] = Math.min(255, Math.floor((off * 256) / totalBytes));
    }
    return toc;
  }

  /* ============================================================
   * 高层管线
   * ========================================================== */
  function buildProject(input) {
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const { sources, clips } = input;
    const srcMap = sources instanceof Map ? sources : new Map(Object.entries(sources || {}));
    if (srcMap.size > MAX_SOURCES) {
      fail('TOO_MANY_SOURCES', null, null, `导入素材 ${srcMap.size} 份，超过上限 ${MAX_SOURCES} 份`);
    }
    let sr = null, nch0 = null;
    for (const [, src] of srcMap) {
      if (sr === null) { sr = src.sampleRate; nch0 = src.channels; continue; }
      if (src.sampleRate !== sr) {
        fail('MIXED_SAMPLE_RATE', src.frames[0].offset, 0,
          `素材 ${src.name} 采样率 ${src.sampleRate}Hz 与首个素材 ${sr}Hz 不一致`);
      }
      if (src.channels !== nch0) {
        fail('MIXED_CHANNELS', src.frames[0].offset, 0,
          `素材 ${src.name} 声道数 ${src.channels} 与首个素材 ${nch0} 不一致`);
      }
    }

    const outputSequence = buildOutputSequence(clips, srcMap, {});

    // 预处理 DP 输入
    const items = [];
    for (const seq of outputSequence) {
      const crcBytes = crcBytesOf(seq.frame.header.protectionBit);
      items.push({
        d: seq.frame.sideInfo.dataBytes, crcBytes,
        offset: seq.frame.offset, outputIndex: seq.outputIndex
      });
    }
    const layout = planLayout(items, sr, nch0);
    const encoded = encodeProject(outputSequence, layout, input.options || {});

    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    encoded.timing = { planAndEncodeMs: +(t1 - t0).toFixed(2) };
    encoded.outputSequence = outputSequence;
    encoded.payloadHash = hashFrames(encoded.frames.map((f) => {
      // 前导帧 payload 为空
      const e = f.entry;
      return e.payload || new Uint8Array(0);
    }));
    encoded.gains = extractGains(encoded.frames, nch0);
    encoded.clampEvents = encoded.clampEvents;
    return encoded;
  }

  /* ============================================================
   * 哈希与一致性
   * ========================================================== */
  function fnv1a32(bytes) {
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  function hashFrames(payloads) {
    let h = 0x811c9dc5;
    for (const p of payloads) {
      for (let i = 0; i < p.length; i++) {
        h ^= p[i];
        h = Math.imul(h, 0x01000193) >>> 0;
      }
    }
    return h >>> 0;
  }

  function extractGains(frames, nch) {
    const out = [];
    for (let fi = 0; fi < frames.length; fi++) {
      const f = frames[fi];
      const hd = parseHeader(f.bytes, 0);
      const si = parseSideInfo(f.bytes.subarray(sideInfoOffset(hd.protectionBit)), nch);
      out.push(si.granules.map((g) => g.global_gain));
    }
    return out;
  }

  /**
   * 导出后再导入一致性校验：
   * 载荷哈希、逐帧 global_gain、CRC-16（由 parseMp3 校验）全部一致。
   */
  function verifyRoundTrip(file, expected) {
    let parsed;
    try {
      parsed = parseMp3(file, 'roundtrip');
    } catch (e) {
      return { ok: false, error: e.toJSON ? e.toJSON() : { code: 'INTERNAL', message: String(e) } };
    }
    const payloadHash = hashFrames(parsed.frames.map((f) => f.payload));
    const gains = extractGains(parsed.frames.map((f) => ({ bytes: f.bytes })), parsed.channels);
    const expectedGains = expected.gains;
    let gainMatch = gains.length === expectedGains.length;
    if (gainMatch) {
      outer: for (let i = 0; i < gains.length; i++) {
        const a = gains[i], b = expectedGains[i];
        if (a.length !== b.length) { gainMatch = false; break; }
        for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) { gainMatch = false; break outer; }
      }
    }
    const payloadMatch = payloadHash === expected.payloadHash;
    return {
      ok: payloadMatch && gainMatch,
      payloadMatch, gainMatch,
      payloadHash, payloadHashExpected: expected.payloadHash,
      frameCount: parsed.frames.length,
      frameCountExpected: expected.frames.length,
      crcOk: true, // parseMp3 不抛 CRC_MISMATCH 即通过
      parsed
    };
  }

  /* ============================================================
   * 汇出
   * ========================================================== */
  const API = {
    BITRATES, SAMPLE_RATES, MAX_FRAMES, MAX_SOURCES, RESERVOIR_MAX, XING_BITRATE_INDEX,
    ERROR_CODES, Mp3Error,
    crc16, getBits, setBits,
    parseHeader, parseSideInfo, parseMp3,
    frameLength, sideInfoBytes, channelCount, sideInfoOffset, crcBytesOf, buildHeaderBytes,
    findXingTag, readXing, buildXingFrame, buildToc,
    buildOutputSequence, applyGainToSide, planLayout, encodeProject, buildProject,
    fnv1a32, hashFrames, extractGains, verifyRoundTrip,
    readU32, writeU32
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.MP3RS = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
