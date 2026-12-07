/*
 * ppm.js — 极简 Netpbm 解码（P6 彩色 / P5 灰度，8 位为主）
 * 输入 Uint8Array|Buffer|ArrayBuffer，输出 { width, height, data:Uint8Array(RGB) }。
 * 浏览器与 Node 共用，无依赖。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    global.PPM = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const WS = new Set([0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d]);

  function decode(input) {
    let bytes;
    if (input instanceof Uint8Array) bytes = input;
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else if (input && input.buffer instanceof ArrayBuffer) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.length);
    else throw new Error('PPM: 不支持的输入');

    if (bytes.length < 2 || bytes[0] !== 0x50 || (bytes[1] !== 0x36 && bytes[1] !== 0x35)) {
      throw new Error('PPM: 仅支持 P5/P6');
    }
    const kind = bytes[1] === 0x36 ? 6 : 5;
    let p = 2;
    const tokens = [];
    while (tokens.length < 3) {
      while (p < bytes.length && WS.has(bytes[p])) p++;
      if (bytes[p] === 0x23) { // '#' 注释到行尾
        while (p < bytes.length && bytes[p] !== 0x0a) p++;
        continue;
      }
      const start = p;
      while (p < bytes.length && !WS.has(bytes[p])) p++;
      tokens.push(String.fromCharCode(...bytes.subarray(start, p)));
    }
    p++; // 头与光栅之间的单个分隔符
    const width = parseInt(tokens[0], 10);
    const height = parseInt(tokens[1], 10);
    const maxval = parseInt(tokens[2], 10);
    if (!width || !height || !(maxval > 0)) throw new Error('PPM: 头字段非法');
    if (maxval > 255) throw new Error('PPM: 暂只支持 8 位样值');

    const out = new Uint8Array(width * height * 3);
    if (kind === 6) {
      const need = width * height * 3;
      if (p + need > bytes.length) throw new Error('PPM: 像素数据长度不足');
      if (maxval === 255) {
        out.set(bytes.subarray(p, p + need));
      } else {
        for (let i = 0; i < need; i++) out[i] = Math.round(bytes[p + i] * 255 / maxval);
      }
    } else {
      const need = width * height;
      if (p + need > bytes.length) throw new Error('PGM: 像素数据长度不足');
      for (let i = 0; i < need; i++) {
        const v = maxval === 255 ? bytes[p + i] : Math.round(bytes[p + i] * 255 / maxval);
        out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = v;
      }
    }
    return { width, height, maxval, data: out, channels: 3 };
  }

  /** RGB 数据 → 浏览器 Canvas 可用的 ImageData（RGBA，不透明）。 */
  function toImageData(ppm, ImageDataCtor) {
    const Ctor = ImageDataCtor || (typeof ImageData !== 'undefined' ? ImageData : null);
    if (!Ctor) throw new Error('PPM.toImageData: 当前环境无 ImageData');
    const img = new Ctor(ppm.width, ppm.height);
    const d = img.data;
    for (let i = 0, j = 0; i < ppm.data.length; i += 3, j += 4) {
      d[j] = ppm.data[i]; d[j + 1] = ppm.data[i + 1]; d[j + 2] = ppm.data[i + 2]; d[j + 3] = 255;
    }
    return img;
  }

  return { decode, toImageData };
});
