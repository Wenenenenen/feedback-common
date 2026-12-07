/*
 * zipio.js — 只读 ZIP 解包（无第三方依赖）
 * 支持 method 0（store）与 method 8（deflate/raw），UTF-8 文件名。
 * Node 下用 zlib.inflateRawSync；浏览器用 DecompressionStream('deflate-raw')。
 * 输入 Uint8Array，输出 { names: string[], files: { [name]: Uint8Array } }。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    global.ZipIO = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LOCAL_SIG = 0x04034b50;

  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  }

  function isNode() {
    return typeof process !== 'undefined' && process && process.versions && !!process.versions.node;
  }

  function inflateRawSyncNode(data) {
    const zlib = require('zlib');
    return new Uint8Array(zlib.inflateRawSync(Buffer.from(data)));
  }

  async function inflateRawBrowser(data) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器不支持 DecompressionStream，无法解 zip；请改用单独的 JSON/PPM 文件导入');
    }
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([data]).stream().pipeThrough(ds);
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  async function inflateRaw(data) {
    if (isNode()) return inflateRawSyncNode(data);
    return inflateRawBrowser(data);
  }

  async function readZip(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    // 找 EOCD（从尾部向前扫，注释最长 65535）
    let eocd = -1;
    const minPos = Math.max(0, bytes.length - 22 - 65535);
    for (let i = bytes.length - 22; i >= minPos; i--) {
      if (u32(bytes, i) === EOCD_SIG) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ZIP: 找不到 End of Central Directory');
    const total = u16(bytes, eocd + 10);
    const cdOffset = u32(bytes, eocd + 16);

    const files = {};
    const names = [];
    let p = cdOffset;
    for (let n = 0; n < total; n++) {
      if (u32(bytes, p) !== CD_SIG) throw new Error('ZIP: 中央目录签名错误 @' + p);
      const flags = u16(bytes, p + 8);
      const method = u16(bytes, p + 10);
      const csize = u32(bytes, p + 20);
      const usize = u32(bytes, p + 24);
      const nameLen = u16(bytes, p + 28);
      const extraLen = u16(bytes, p + 30);
      const commentLen = u16(bytes, p + 32);
      const localOff = u32(bytes, p + 42);
      const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
      const name = new TextDecoder(flags & 0x800 ? 'utf-8' : 'gbk').decode(nameBytes);
      p += 46 + nameLen + extraLen + commentLen;

      if (u32(bytes, localOff) !== LOCAL_SIG) throw new Error('ZIP: 本地头签名错误 ' + name);
      const lNameLen = u16(bytes, localOff + 26);
      const lExtraLen = u16(bytes, localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = bytes.subarray(dataStart, dataStart + csize);

      let content;
      if (method === 0) {
        content = comp.slice();
      } else if (method === 8) {
        content = await inflateRaw(comp);
      } else {
        throw new Error('ZIP: 不支持的压缩方法 ' + method + '（' + name + '）');
      }
      if (usize !== 0 && content.length !== usize && method !== 8) {
        // store 已按 csize 切；deflate 解压长度以实际为准
      }
      files[name] = content;
      names.push(name);
    }
    return { names, files };
  }

  /** 从 zip 内容里取出 delivery 配置与 PPM（按常见文件名匹配）。 */
  function pickCaseFiles(zip) {
    let jsonName = zip.names.find((n) => /delivery\.json$/i.test(n))
      || zip.names.find((n) => /\.json$/i.test(n));
    let ppmName = zip.names.find((n) => /\.ppm$/i.test(n))
      || zip.names.find((n) => /\.p6$/i.test(n));
    if (!jsonName || !ppmName) return null;
    const jsonText = new TextDecoder('utf-8').decode(zip.files[jsonName]);
    return { config: JSON.parse(jsonText), ppmBytes: zip.files[ppmName], jsonName, ppmName };
  }

  return { readZip, pickCaseFiles };
});
