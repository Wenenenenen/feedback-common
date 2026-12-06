/*
 * pgm.js — 8-bit binary grayscale P5 PGM 解析 / 序列化与校验。
 * 纯函数、无 DOM 依赖，浏览器与 Node 均可加载。
 * 约定（见 samples/intra-mode-cases.zip 内 spec.md §1）：
 *   - 仅支持 P5（二进制灰度），maxval 必须为 255（8 位）；
 *   - 宽高为 16 的正整数倍，单边 <= 512。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.IntraPGM = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  class PGMError extends Error {
    constructor(message, code) {
      super(message);
      this.name = 'PGMError';
      this.code = code || 'PGM_INVALID';
    }
  }

  /**
   * 解析 P5 字节。
   * @param {Uint8Array|ArrayBuffer|Buffer} input
   * @returns {{width:number,height:number,maxval:number,pixels:Uint8Array,headerLength:number}}
   */
  function parsePGM(input) {
    let bytes;
    if (input instanceof Uint8Array) bytes = input;
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else if (input && typeof input.length === 'number') bytes = new Uint8Array(input);
    else throw new PGMError('PGM 数据不是字节数组', 'PGM_NOT_BYTES');

    const len = bytes.length;
    let pos = 0;

    function readToken() {
      // 跳过空白与注释（# 到行尾）
      while (pos < len) {
        const c = bytes[pos];
        if (c === 0x23 /* # */) {
          while (pos < len && bytes[pos] !== 0x0a && bytes[pos] !== 0x0d) pos++;
          continue;
        }
        if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0b || c === 0x0c) {
          pos++;
          continue;
        }
        break;
      }
      const start = pos;
      while (pos < len) {
        const c = bytes[pos];
        if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0b || c === 0x0c) break;
        pos++;
      }
      if (start === pos) throw new PGMError('PGM 头部不完整：缺少标记', 'PGM_HEADER_TRUNCATED');
      let token = '';
      for (let i = start; i < pos; i++) token += String.fromCharCode(bytes[i]);
      return token;
    }

    const magic = readToken();
    if (magic !== 'P5') {
      if (magic === 'P2') throw new PGMError('仅支持二进制 P5 PGM，收到的是 ASCII P2，请转换为 P5', 'PGM_NOT_P5');
      throw new PGMError(`不是合法的 P5 PGM（魔数为 ${JSON.stringify(magic)}）`, 'PGM_BAD_MAGIC');
    }

    const wTok = readToken();
    const hTok = readToken();
    const maxTok = readToken();
    const width = parseInt(wTok, 10);
    const height = parseInt(hTok, 10);
    const maxval = parseInt(maxTok, 10);

    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new PGMError(`PGM 宽高非法：${wTok} x ${hTok}`, 'PGM_BAD_DIMENSIONS');
    }
    if (!Number.isInteger(maxval) || maxval <= 0 || maxval > 65535) {
      throw new PGMError(`PGM maxval 非法：${maxTok}`, 'PGM_BAD_MAXVAL');
    }
    if (maxval !== 255) {
      throw new PGMError(`仅支持 8 位灰度 PGM（maxval=255），当前 maxval=${maxval}`, 'PGM_NOT_8BIT');
    }

    // 头部最后一个 token 后的单个空白分隔符（规范允许恰好一个）；readToken 停在空白处，
    // 光栅数据从当前 pos 之后第一个字节开始（按 PGM 约定消费一个分隔字节）。
    if (pos >= len) throw new PGMError('PGM 缺少像素数据', 'PGM_NO_PIXELS');
    const headerLength = pos + 1; // 跳过 maxval 后的单个空白字符
    const expected = width * height;
    if (len - headerLength < expected) {
      throw new PGMError(
        `PGM 像素数据不足：声明 ${width}x${height}=${expected} 字节，实际 ${len - headerLength} 字节`,
        'PGM_TRUNCATED_PIXELS'
      );
    }
    // 8 位采样：每像素 1 字节（maxval=255）。
    const pixels = bytes.subarray(headerLength, headerLength + expected);
    return { width, height, maxval, pixels: new Uint8Array(pixels), headerLength };
  }

  /** 按任务约束校验画幅；不合法时抛出带中文原因的 PGMError。 */
  function validateDimensions(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new PGMError(`宽高必须为正整数，收到 ${width} x ${height}`, 'DIM_NOT_INTEGER');
    }
    if (width % 16 !== 0 || height % 16 !== 0) {
      throw new PGMError(
        `画幅 ${width}x${height} 不合法：宽与高都必须是 16 的整数倍（最近的合规尺寸如 ${Math.round(width / 16) * 16}x${Math.round(height / 16) * 16}）`,
        'DIM_NOT_MULTIPLE_OF_16'
      );
    }
    if (width > 512 || height > 512) {
      throw new PGMError(
        `画幅 ${width}x${height} 超出上限：单边不得超过 512 像素`,
        'DIM_TOO_LARGE'
      );
    }
  }

  /** 解析并做完整任务校验的便捷入口。 */
  function loadPGM(input) {
    const img = parsePGM(input);
    validateDimensions(img.width, img.height);
    return img;
  }

  /** 序列化为 8 位 P5 PGM 字节。 */
  function buildPGM(width, height, pixels) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new PGMError('buildPGM: 非法宽高');
    }
    const expected = width * height;
    if (!pixels || pixels.length < expected) {
      throw new PGMError(`buildPGM: 像素长度不足 ${pixels ? pixels.length : 0} < ${expected}`);
    }
    const header = `P5\n${width} ${height}\n255\n`;
    const hb = new Uint8Array(header.length);
    for (let i = 0; i < header.length; i++) hb[i] = header.charCodeAt(i) & 0xff;
    const out = new Uint8Array(hb.length + expected);
    out.set(hb, 0);
    out.set(pixels.subarray(0, expected), hb.length);
    return out;
  }

  /** base64 -> Uint8Array（浏览器 atob 与 Node 16+ 全局 atob 均可用）。 */
  function decodeBase64(b64) {
    const bin = globalThis.atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /** Uint8Array -> base64。 */
  function encodeBase64(bytes) {
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return globalThis.btoa(bin);
  }

  return { PGMError, parsePGM, loadPGM, validateDimensions, buildPGM, decodeBase64, encodeBase64 };
});
