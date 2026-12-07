/*
 * 极简 ZIP 读取器（无第三方依赖）：解析中央目录，支持 method 0（存储）
 * 与 method 8（deflate，走平台自带 DecompressionStream('deflate-raw')）。
 * 仅读取、不落盘；用于载入 crossover-cases.zip 这类案例包。
 * 浏览器全局 CrossoverZip；Node 下 module.exports（Node >= 18 自带
 * DecompressionStream）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CrossoverZip = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EOCD_SIG = 0x06054b50;
  const CEN_SIG = 0x02014b50;
  const LOC_SIG = 0x04034b50;
  const ZIP64_EOCD_SIG = 0x06064b50;

  function asBytes(buffer) {
    if (buffer instanceof Uint8Array) return buffer;
    if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
    if (buffer && buffer.buffer instanceof ArrayBuffer) {
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    throw new Error('ZIP: 需要 ArrayBuffer / Uint8Array');
  }

  function decodeName(bytes, flags) {
    if (flags & 0x0800) {
      return new TextDecoder('utf-8').decode(bytes);
    }
    // 未置 UTF-8 标志时按单字节编码解释；案例包文件名均为 ASCII。
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  async function inflateRaw(compressed) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('当前运行环境缺少 DecompressionStream，无法解压 deflate ZIP；请改用新版浏览器/Node，或分别导入 WAV 与 filters.json');
    }
    const ds = new DecompressionStream('deflate-raw');
    const reader = ds.readable.getReader();
    const writer = ds.writable.getWriter();
    const chunks = [];
    let total = 0;
    // 必须并发地读输出、写输入：先写后读在部分 Chromium 上会因 TransformStream
    // 背压而死锁（writer.close 等输出被消费，而我们还没开始读）。
    const reading = (async () => {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        chunks.push(r.value);
        total += r.value.length;
      }
    })();
    try {
      await writer.write(compressed);
      await writer.close();
    } catch (err) {
      try { await writer.abort(err); } catch (_) { /* noop */ }
      throw err;
    }
    await reading;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  /**
   * 读取 ZIP。返回 { files: [{name, method, data:Uint8Array}], byName: Map }。
   * 同名条目以最后一个为准（ZIP 惯例）。
   */
  async function readZip(buffer) {
    const bytes = asBytes(buffer);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 22) throw new Error('ZIP: 文件过小');

    // 定位 EOCD（从尾部向前搜，允许注释）
    let eocd = -1;
    const maxBack = Math.min(bytes.length - 22, 65557);
    for (let i = bytes.length - 22; i >= bytes.length - 22 - maxBack && i >= 0; i--) {
      if (dv.getUint32(i, true) === EOCD_SIG) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ZIP: 找不到 End of Central Directory（可能不是有效 zip）');
    const centralCount = dv.getUint16(eocd + 10, true);
    let cenOff = dv.getUint32(eocd + 16, true);
    if (cenOff === 0xffffffff || dv.getUint32(eocd + 16, true) === 0xffffffff) {
      throw new Error('ZIP: 暂不支持 ZIP64 案例包');
    }
    if (dv.getUint32(Math.max(0, cenOff - 20), true) === ZIP64_EOCD_SIG) {
      throw new Error('ZIP: 检测到 ZIP64 结构，本案例规模不需要它');
    }

    const files = [];
    const byName = new Map();
    let p = cenOff;
    for (let i = 0; i < centralCount; i++) {
      if (dv.getUint32(p, true) !== CEN_SIG) throw new Error(`ZIP: 中央目录第 ${i} 条记录签名错误 @${p}`);
      const flags = dv.getUint16(p + 8, true);
      const method = dv.getUint16(p + 10, true);
      const compSize = dv.getUint32(p + 20, true);
      const uncompSize = dv.getUint32(p + 24, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const localOff = dv.getUint32(p + 42, true);
      const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
      const name = decodeName(nameBytes, flags);

      if (dv.getUint32(localOff, true) !== LOC_SIG) throw new Error(`ZIP: 条目 ${name} 的本地头签名错误`);
      const locNameLen = dv.getUint16(localOff + 26, true);
      const locExtraLen = dv.getUint16(localOff + 28, true);
      const dataStart = localOff + 30 + locNameLen + locExtraLen;
      const compressed = bytes.subarray(dataStart, dataStart + compSize);

      let data;
      if (method === 0) {
        data = compressed.slice();
      } else if (method === 8) {
        data = await inflateRaw(compressed);
      } else {
        throw new Error(`ZIP: 条目 ${name} 使用不支持的压缩方法 ${method}`);
      }
      if (uncompSize !== 0 && data.length !== uncompSize) {
        throw new Error(`ZIP: 条目 ${name} 解压长度不符（期望 ${uncompSize}，得到 ${data.length}）`);
      }
      const entry = { name, method, data };
      files.push(entry);
      byName.set(name, entry);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { files, byName };
  }

  /** 在 zip 结果中按文件名后缀 / 关键词找条目。 */
  function findEntry(zip, suffixOrPredicate) {
    if (typeof suffixOrPredicate === 'function') {
      return zip.files.find(suffixOrPredicate);
    }
    const suf = String(suffixOrPredicate).toLowerCase();
    return zip.files.find((f) => f.name.toLowerCase().endsWith(suf)) ||
      zip.files.find((f) => f.name.toLowerCase().includes(suf));
  }

  return { readZip, findEntry, inflateRaw };
});
