/*!
 * ReturnZip — 极简 ZIP 读取器（浏览器端，无依赖）。
 * 支持 ZIP_STORED 与 ZIP_DEFLATED（用 DecompressionStream('deflate-raw') 解压），
 * 覆盖 return-mix-cases.zip 这类小包（<4GB、无 ZIP64）。
 * 暴露 window.ReturnZip.readEntries(bytes) -> Promise<[{name, data:Uint8Array}]>
 */
(function (root) {
  'use strict';

  function toUint8(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && input.buffer instanceof ArrayBuffer) {
      return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    }
    throw new Error('ZIP 输入需要 ArrayBuffer / Uint8Array');
  }

  function ascii(u8, offset, len) {
    var s = '';
    for (var i = 0; i < len; i++) s += String.fromCharCode(u8[offset + i]);
    return s;
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器不支持 DecompressionStream，无法解压 deflate ZIP；请改用「导入 case.json + WAV」或新版 Chrome/Edge');
    }
    var ds = new DecompressionStream('deflate-raw');
    var stream = new Blob([bytes]).stream().pipeThrough(ds);
    var out = await new Response(stream).arrayBuffer();
    return new Uint8Array(out);
  }

  async function readEntries(input) {
    var u8 = toUint8(input);
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

    // 定位 EOCD（0x06054b50），从尾部向前找（兼容尾部注释）
    var eocd = -1;
    var searchStart = Math.max(0, u8.length - 65557);
    for (var i = u8.length - 22; i >= searchStart; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 ZIP（找不到 EOCD 记录）');
    var totalEntries = dv.getUint16(eocd + 10, true);
    var cdOffset = dv.getUint32(eocd + 16, true);
    if (cdOffset === 0xffffffff) throw new Error('暂不支持 ZIP64 格式');

    var entries = [];
    var p = cdOffset;
    for (var n = 0; n < totalEntries; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP 中央目录结构损坏 @' + p);
      var method = dv.getUint16(p + 10, true);
      var compSize = dv.getUint32(p + 20, true);
      var uncompSize = dv.getUint32(p + 24, true);
      var nameLen = dv.getUint16(p + 28, true);
      var extraLen = dv.getUint16(p + 30, true);
      var commentLen = dv.getUint16(p + 32, true);
      var localOffset = dv.getUint32(p + 42, true);
      var name = ascii(u8, p + 46, nameLen);

      var lNameLen = dv.getUint16(localOffset + 26, true);
      var lExtraLen = dv.getUint16(localOffset + 28, true);
      var dataStart = localOffset + 30 + lNameLen + lExtraLen;
      var raw = u8.subarray(dataStart, dataStart + compSize);

      var data;
      if (method === 0) {
        data = raw.slice();
      } else if (method === 8) {
        data = await inflateRaw(raw);
        if (data.length !== uncompSize) {
          // 不致命：某些写入器尺寸字段可能不同，以解压结果为准
        }
      } else {
        throw new Error('ZIP 条目 ' + name + ' 使用了不支持的压缩方式 ' + method);
      }
      entries.push({ name: name, data: data });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  root.ReturnZip = { readEntries: readEntries };
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
