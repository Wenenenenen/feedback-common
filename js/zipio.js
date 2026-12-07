/*!
 * zipio.js — 最小 ZIP 读取器（无运行时依赖）
 *
 * 支持任务包常见的 ZIP：中央目录 + 本地文件头，压缩方式 0（存储）与
 * 8（raw DEFLATE）。浏览器优先用 DecompressionStream('deflate-raw')；
 * Node 下兜底 require('node:zlib').inflateRawSync。
 * UMD：window.HumZip / require('./js/zipio.js')。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.HumZip = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LF_SIG = 0x04034b50;

  function u8view(input) {
    return input instanceof Uint8Array ? input : new Uint8Array(input.buffer || input);
  }

  function readAscii(u8, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(u8[off + i]);
    return s;
  }

  function findEOCD(u8, dv) {
    // EOCD 最长 22 + 65535 注释；从尾部反向扫描签名
    const minStart = Math.max(0, u8.length - (22 + 65535));
    for (let i = u8.length - 22; i >= minStart; i--) {
      if (dv.getUint32(i, true) === EOCD_SIG) return i;
    }
    return -1;
  }

  /** 解压 raw DEFLATE 字节。 */
  async function inflateRaw(compressed) {
    // 1) 浏览器 / 现代运行时的 DecompressionStream
    if (typeof globalThis.DecompressionStream === 'function') {
      try {
        const ds = new DecompressionStream('deflate-raw');
        const stream = new Blob([compressed]).stream().pipeThrough(ds);
        const ab = await new Response(stream).arrayBuffer();
        return new Uint8Array(ab);
      } catch (eRaw) {
        // 某些环境没有 deflate-raw，尝试 Node zlib 兜底
      }
    }
    // 2) Node 兜底
    try {
      const zlib = require('node:zlib'); // eslint-disable-line no-undef
      const out = zlib.inflateRawSync(Buffer.from(compressed));
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    } catch (e) {
      throw new Error('ZIP 内 deflate 条目解压失败：' + (e && e.message ? e.message : e));
    }
  }

  /**
   * 读取 ZIP 全部条目。
   * @returns {Promise<Array<{name:string, data:Uint8Array, method:number}>>}
   */
  async function readZipEntries(input) {
    const u8 = u8view(input);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const eocd = findEOCD(u8, dv);
    if (eocd < 0) throw new Error('不是有效的 ZIP（找不到 EOCD 记录）');
    const total = dv.getUint16(eocd + 10, true);
    const cdOffset = dv.getUint32(eocd + 16, true);
    if (cdOffset === 0xffffffff || total === 0xffff) {
      throw new Error('暂不支持 ZIP64 包（本任务样本远小于 4 GB）');
    }
    const entries = [];
    let p = cdOffset;
    for (let i = 0; i < total; i++) {
      if (p + 46 > u8.length || dv.getUint32(p, true) !== CD_SIG) {
        throw new Error('ZIP 中央目录记录损坏（条目 ' + i + '）');
      }
      const method = dv.getUint16(p + 10, true);
      const compSize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const localOffset = dv.getUint32(p + 42, true);
      const name = new TextDecoder('utf-8').decode(u8.subarray(p + 46, p + 46 + nameLen));
      // 定位本地文件头与数据起点
      if (dv.getUint32(localOffset, true) !== LF_SIG) {
        throw new Error('ZIP 本地文件头损坏：' + name);
      }
      const lNameLen = dv.getUint16(localOffset + 26, true);
      const lExtraLen = dv.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const compData = u8.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) {
        data = new Uint8Array(compData); // 拷贝，脱离 zip 缓冲视图生命周期
      } else if (method === 8) {
        data = await inflateRaw(compData);
      } else {
        throw new Error('不支持的 ZIP 压缩方式 ' + method + '（' + name + '）');
      }
      entries.push({ name, data, method });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  function baseName(name) {
    const parts = name.split('/');
    return parts[parts.length - 1];
  }

  /**
   * 从任务 ZIP 缓冲中取出 WAV 与 reference.json。
   * @returns {Promise<{wavBytes:Uint8Array, wavName:string, refText:string, ref:object, entries:any[]}>}
   */
  async function loadCaseFromZipBuffer(input) {
    const entries = await readZipEntries(input);
    let wavEntry = null;
    let jsonEntry = null;
    for (const en of entries) {
      const lower = baseName(en.name).toLowerCase();
      if (!wavEntry && lower.endsWith('.wav')) wavEntry = en;
      if (!jsonEntry && lower === 'reference.json') jsonEntry = en;
      if (!jsonEntry && lower.endsWith('.json')) jsonEntry = en;
    }
    if (!wavEntry) throw new Error('ZIP 中未找到 .wav 录音');
    if (!jsonEntry) throw new Error('ZIP 中未找到 reference.json');
    const refText = new TextDecoder('utf-8').decode(jsonEntry.data);
    let ref;
    try {
      ref = JSON.parse(refText);
    } catch (e) {
      throw new Error('reference.json 解析失败：' + e.message);
    }
    return {
      wavBytes: wavEntry.data,
      wavName: baseName(wavEntry.name),
      refText,
      ref,
      entries,
    };
  }

  return { readZipEntries, loadCaseFromZipBuffer, inflateRaw, baseName };
});
