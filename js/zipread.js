/*
 * zipread.js — 极简 ZIP 读取器（零依赖）。
 * 仅支持本任务样例包所用的 ZIP（method 0 stored / 8 deflate），
 * 解析中央目录 + 本地头；deflate 原始流交给浏览器/Node 内置 DecompressionStream。
 * 作为不可信数据处理：只解析结构、不执行包内任何代码。
 */
(function (root) {
  'use strict';

  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LOCAL_SIG = 0x04034b50;

  function u16(view, off) { return view.getUint16(off, true); }
  function u32(view, off) { return view.getUint32(off, true); }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前环境不支持 DecompressionStream，无法解压 ZIP deflate 条目；请改用 JSON 导入');
    }
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }

  function decodeName(bytes) {
    try {
      return new TextDecoder('utf-8').decode(bytes);
    } catch (e) {
      let s = '';
      for (const b of bytes) s += String.fromCharCode(b);
      return s;
    }
  }

  /**
   * @param {ArrayBuffer} arrayBuffer
   * @returns {Promise<Record<string, {name:string, text:string, bytes:Uint8Array}>>}
   */
  async function readZip(arrayBuffer) {
    const buf = arrayBuffer instanceof ArrayBuffer ? arrayBuffer : arrayBuffer.buffer;
    const view = new DataView(buf);
    const u8 = new Uint8Array(buf);

    // 定位 EOCD（从尾部向前扫描，兼容注释）
    let eocd = -1;
    const scanStart = Math.max(0, buf.byteLength - 22 - 65535);
    for (let off = buf.byteLength - 22; off >= scanStart; off--) {
      if (u32(view, off) === EOCD_SIG) { eocd = off; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 ZIP：找不到 EOCD 记录');

    const totalEntries = u16(view, eocd + 10);
    const cdOffset = u32(view, eocd + 16);

    const entries = {};
    let p = cdOffset;
    for (let n = 0; n < totalEntries; n++) {
      if (u32(view, p) !== CD_SIG) {
        // 某些写入器在 CD 前有数据描述；给出明确错误而非误解析
        throw new Error('ZIP 中央目录签名错误（条目 ' + n + '）');
      }
      const method = u16(view, p + 10);
      const compSize = u32(view, p + 20);
      const uncompSize = u32(view, p + 24);
      const nameLen = u16(view, p + 28);
      const extraLen = u16(view, p + 30);
      const commentLen = u16(view, p + 32);
      const localOffset = u32(view, p + 42);
      const name = decodeName(u8.subarray(p + 46, p + 46 + nameLen));

      // 本地头定位数据起点
      if (u32(view, localOffset) !== LOCAL_SIG) {
        throw new Error('ZIP 本地文件头签名错误：' + name);
      }
      const lNameLen = u16(view, localOffset + 26);
      const lExtraLen = u16(view, localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const compBytes = u8.subarray(dataStart, dataStart + compSize);

      let data;
      if (method === 0) {
        data = compBytes;
      } else if (method === 8) {
        data = await inflateRaw(compBytes);
        if (uncompSize && data.length !== uncompSize) {
          // 不致命：部分工具的尺寸字段可能不同
        }
      } else {
        throw new Error('ZIP 条目 ' + name + ' 使用不支持的压缩方法 ' + method);
      }
      entries[name] = {
        name,
        bytes: data,
        text: new TextDecoder('utf-8').decode(data)
      };

      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function readZipFile(file) {
    const ab = await file.arrayBuffer();
    return readZip(ab);
  }

  root.ZipRead = { readZip, readZipFile };
})(typeof window !== 'undefined' ? window : globalThis);
