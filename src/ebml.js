/*
 * EBML 基础读写：VINT、元素头、最小长度编码、错误模型。
 * 同时支持浏览器（globalThis.EBML）与 Node（module.exports）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EBML = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  class MkvError extends Error {
    constructor(code, byteOffset, elementId, message) {
      super(message);
      this.name = 'MkvError';
      this.code = code;
      this.byteOffset = byteOffset;
      this.elementId = elementId == null ? null : String(elementId).toLowerCase();
    }
    toJSON() {
      return {
        code: this.code,
        byteOffset: this.byteOffset,
        elementId: this.elementId,
        message: this.message,
      };
    }
  }

  const ID_NAMES = {
    '1a45dfa3': 'EBML',
    '4286': 'EBMLVersion',
    '42f7': 'EBMLReadVersion',
    '42f2': 'EBMLMaxIDLength',
    '42f3': 'EBMLMaxSizeLength',
    '4282': 'DocType',
    '4287': 'DocTypeVersion',
    '4285': 'DocTypeReadVersion',
    '18538067': 'Segment',
    'ec': 'Void',
    '114d9b74': 'SeekHead',
    '4dbb': 'Seek',
    '53ab': 'SeekID',
    '53ac': 'SeekPosition',
    '1549a966': 'Info',
    '2ad7b1': 'TimestampScale',
    '4489': 'Duration',
    '7ba9': 'Title',
    '4d80': 'MuxingApp',
    '5741': 'WritingApp',
    '1654ae6b': 'Tracks',
    'ae': 'TrackEntry',
    'd7': 'TrackNumber',
    '73c5': 'TrackUID',
    '83': 'TrackType',
    '86': 'CodecID',
    '63a2': 'CodecPrivate',
    '23e383': 'DefaultDuration',
    '56aa': 'CodecDelay',
    '56bb': 'SeekPreRoll',
    'e0': 'Video',
    'e1': 'Audio',
    'b0': 'PixelWidth',
    'ba': 'PixelHeight',
    'b5': 'SamplingFrequency',
    '9f': 'Channels',
    '536e': 'DisplayWidth',
    '54b0': 'DisplayHeight',
    '22b59c': 'Language',
    '1f43b675': 'Cluster',
    'e7': 'Timestamp',
    'a3': 'SimpleBlock',
    'a0': 'BlockGroup',
    'a1': 'Block',
    '9b': 'BlockDuration',
    'fb': 'ReferenceBlock',
    '75a2': 'DiscardPadding',
    '1c53bb6b': 'Cues',
    'bb': 'CuePoint',
    'b3': 'CueTime',
    'b7': 'CueTrackPositions',
    'f7': 'CueTrack',
    'f1': 'CueClusterPosition',
    'f0': 'CueRelativePosition',
    'b2': 'CueDuration',
  };

  const MASTER_IDS = new Set([
    '1a45dfa3', '18538067', '114d9b74', '4dbb', '1549a966', '1654ae6b',
    'ae', 'e0', 'e1', '1f43b675', 'a0', '1c53bb6b', 'bb', 'b7',
  ]);

  /** 元素 ID 的规范长度区间（含前导标记位）。 */
  const ID_RANGES = [
    null,
    [0x80, 0xfe],
    [0x4000, 0x7ffe],
    [0x200000, 0x3ffffe],
    [0x10000000, 0x1ffffffe],
  ];

  function elementName(idHex) {
    return ID_NAMES[idHex] || null;
  }

  function isMasterId(idHex) {
    return MASTER_IDS.has(idHex);
  }

  /**
   * 读取 VINT。
   * @param {Uint8Array} bytes
   * @param {number} pos
   * @param {number} end
   * @param {'id'|'size'} kind
   * @returns {{value:number,length:number,unknown:boolean,raw:Uint8Array}}
   */
  function readVint(bytes, pos, end, kind) {
    if (pos >= end) {
      throw new MkvError('TRUNCATED_VINT', pos, null, '在文件末尾读取 VINT 时数据不足');
    }
    const first = bytes[pos];
    if (first === 0) {
      throw new MkvError(
        kind === 'id' ? 'INVALID_ELEMENT_ID' : 'INVALID_VINT',
        pos,
        null,
        kind === 'id' ? '元素 ID 不能以 0x00 开头' : 'VINT 首字节为 0x00，无法确定长度'
      );
    }
    let length = 1;
    let mask = 0x80;
    while (length <= 8 && (first & mask) === 0) {
      mask >>= 1;
      length++;
    }
    if (length > 8) {
      throw new MkvError('INVALID_VINT', pos, null, 'VINT 长度超过 8 字节');
    }
    if (kind === 'id' && length > 4) {
      throw new MkvError('INVALID_ELEMENT_ID', pos, null, '元素 ID 长度超过 4 字节');
    }
    if (pos + length > end) {
      throw new MkvError(
        'TRUNCATED_VINT',
        pos,
        null,
        'VINT 声明 ' + length + ' 字节，但剩余数据只有 ' + (end - pos) + ' 字节'
      );
    }
    let value = kind === 'id' ? first : first & (mask - 1);
    for (let i = 1; i < length; i++) {
      value = value * 256 + bytes[pos + i];
    }
    let unknown = false;
    if (kind === 'size') {
      const allOnes = Math.pow(2, 7 * length) - 1;
      unknown = value === allOnes;
    }
    const raw = bytes.subarray(pos, pos + length);
    return { value, length, unknown, raw };
  }

  /** 解析并校验元素 ID（最短编码、1..4 字节）。 */
  function readId(bytes, pos, end) {
    const v = readVint(bytes, pos, end, 'id');
    const range = ID_RANGES[v.length];
    if (!range || v.value < range[0] || v.value > range[1]) {
      throw new MkvError(
        'NON_SHORTEST_ID',
        pos,
        toHex(v.value, v.length),
        '元素 ID 0x' + toHex(v.value, v.length) + ' 不是最短编码（' + v.length + ' 字节）'
      );
    }
    return v;
  }

  /**
   * 读取元素头。返回偏移全部为文件绝对偏移。
   */
  function readElementHeader(bytes, pos, end, options) {
    const opts = options || {};
    const id = readId(bytes, pos, end);
    const idHex = toHex(id.value, id.length);
    const sizePos = pos + id.length;
    if (sizePos > end) {
      throw new MkvError('TRUNCATED_ELEMENT', pos, idHex, '元素 ' + pretty(idHex) + ' 缺少长度字段');
    }
    const size = readVint(bytes, sizePos, end, 'size');
    const dataStart = sizePos + size.length;
    if (size.unknown) {
      if (!opts.allowUnknown) {
        throw new MkvError(
          'UNKNOWN_SIZE_NOT_ALLOWED',
          sizePos,
          idHex,
          '元素 ' + pretty(idHex) + ' 使用了未知长度，只有 Segment/Cluster 等 Master 元素允许'
        );
      }
      return {
        id: idHex, idLength: id.length, idStart: pos, sizeLength: size.length,
        sizePos, size: null, dataStart, end: null, unknown: true,
      };
    }
    if (dataStart + size.value > end) {
      throw new MkvError(
        'TRUNCATED_ELEMENT',
        pos,
        idHex,
        '元素 ' + pretty(idHex) + ' 声明长度 ' + size.value + '，超出可用范围 ' + (end - dataStart) + ' 字节'
      );
    }
    return {
      id: idHex, idLength: id.length, idStart: pos, sizeLength: size.length,
      sizePos, size: size.value, dataStart, end: dataStart + size.value, unknown: false,
    };
  }

  /** 无符号大端整数读取。 */
  function readUint(bytes, pos, length) {
    let v = 0;
    for (let i = 0; i < length; i++) v = v * 256 + bytes[pos + i];
    return v;
  }

  /** 有符号大端整数读取（二补码）。 */
  function readInt(bytes, pos, length) {
    if (length === 0) return 0;
    let v = readUint(bytes, pos, length);
    const bits = length * 8;
    const half = Math.pow(2, bits - 1);
    if (v >= half) v -= Math.pow(2, bits);
    return v;
  }

  function readFloat(bytes, pos, length) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + pos, length);
    if (length === 4) return dv.getFloat32(0, false);
    if (length === 8) return dv.getFloat64(0, false);
    return NaN;
  }

  /** size 的最短 VINT 编码（排除全 1 的未知长度模式）。 */
  function encodeVintSize(value) {
    if (!Number.isFinite(value) || value < 0) throw new Error('非法 VINT 值: ' + value);
    for (let length = 1; length <= 8; length++) {
      const max = Math.pow(2, 7 * length) - 2; // 全 1 保留给未知长度
      if (value <= max) {
        const out = new Uint8Array(length);
        let v = value;
        for (let i = length - 1; i >= 0; i--) {
          out[i] = v & 0xff;
          v = Math.floor(v / 256);
        }
        const marker = Math.pow(2, 8 - length);
        out[0] |= marker;
        return out;
      }
    }
    throw new Error('VINT 值过大: ' + value);
  }

  function vintSize(value) {
    return encodeVintSize(value).length;
  }

  /** 元素 ID 的字节编码（最短自然长度）。 */
  function encodeId(id) {
    let v;
    if (typeof id === 'string') {
      const s = id.replace(/^0x/i, '').toLowerCase();
      v = parseInt(s, 16);
      if (!Number.isFinite(v)) throw new Error('非法元素 ID: ' + id);
      const natural = Math.max(1, Math.ceil(s.length / 2));
      const out = new Uint8Array(natural);
      let x = v;
      for (let i = natural - 1; i >= 0; i--) {
        out[i] = x & 0xff;
        x = Math.floor(x / 256);
      }
      return out;
    }
    v = id;
    let natural = 1;
    for (let n = 1; n <= 4; n++) {
      if (v >= ID_RANGES[n][0]) natural = n;
    }
    const out = new Uint8Array(natural);
    let x = v;
    for (let i = natural - 1; i >= 0; i--) {
      out[i] = x & 0xff;
      x = Math.floor(x / 256);
    }
    return out;
  }

  /** 最小字节数的无符号整数编码（EBML uint，非 VINT）。 */
  function encodeUint(value, minLength) {
    let v = Math.max(0, Math.floor(value));
    let length = Math.max(1, minLength || 0);
    while (length < 8 && v >= Math.pow(2, 8 * length)) length++;
    const out = new Uint8Array(length);
    for (let i = length - 1; i >= 0; i--) {
      out[i] = v & 0xff;
      v = Math.floor(v / 256);
    }
    return out;
  }

  /** 最小字节数的有符号整数编码（EBML int，二补码）。 */
  function encodeInt(value) {
    let v = Math.floor(value);
    if (v === 0) return new Uint8Array([0]);
    let length = 1;
    while (length < 8) {
      const half = Math.pow(2, length * 8 - 1);
      if (v >= -half && v < half) break;
      length++;
    }
    const out = new Uint8Array(length);
    let x = v < 0 ? v + Math.pow(2, length * 8) : v;
    for (let i = length - 1; i >= 0; i--) {
      out[i] = x & 0xff;
      x = Math.floor(x / 256);
    }
    return out;
  }

  function encodeFloat64(value) {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setFloat64(0, value, false);
    return out;
  }

  /** 元素 ID 的最短原始字节匹配，用于 SeekID / Cue 查找。 */
  function idBytesToHex(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }

  function toHex(value, length) {
    let s = value.toString(16);
    while (s.length < length * 2) s = '0' + s;
    return s;
  }

  function pretty(idHex) {
    const n = ID_NAMES[idHex];
    return n ? n + ' (0x' + idHex.toUpperCase() + ')' : '0x' + idHex.toUpperCase();
  }

  function elementHeaderSize(idLength, payloadSize) {
    return idLength + vintSize(payloadSize);
  }

  return {
    MkvError,
    ID_NAMES,
    MASTER_IDS,
    elementName,
    isMasterId,
    readVint,
    readId,
    readElementHeader,
    readUint,
    readInt,
    readFloat,
    encodeVintSize,
    vintSize,
    encodeId,
    encodeUint,
    encodeInt,
    encodeFloat64,
    idBytesToHex,
    toHex,
    pretty,
    elementHeaderSize,
  };
});
