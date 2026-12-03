/*!
 * zip.js — tiny read-only ZIP reader for case packages (no dependencies).
 * Supports Store (0) and Deflate (8, via DecompressionStream 'deflate-raw').
 * Central-directory parsing with path-traversal protection.
 * UMD: browser global DropoutZip / Node require.
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.DropoutZip = factory();
})(typeof self !== "undefined" ? self : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  function ZipError(message, path) {
    this.name = "ZipError";
    this.message = message + (path ? "（条目: " + path + "）" : "");
  }
  ZipError.prototype = Object.create(Error.prototype);
  ZipError.prototype.constructor = ZipError;

  function u16(dv, o) { return dv.getUint16(o, true); }
  function u32(dv, o) { return dv.getUint32(o, true); }

  function safeName(name) {
    // Reject absolute paths, drive letters and parent traversal.
    if (name.indexOf("\\") >= 0) name = name.replace(/\\/g, "/");
    if (name[0] === "/" || /^[a-zA-Z]:/.test(name)) return null;
    var parts = name.split("/");
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === ".." || parts[i] === "") {
        // empty segments are fine (trailing slash / root); '..' is not.
        if (parts[i] === "..") return null;
      }
    }
    return name;
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new ZipError("当前环境不支持 DecompressionStream，无法解压 deflate ZIP");
    }
    var ds = new DecompressionStream("deflate-raw");
    var blob = new Blob([bytes]);
    var outStream = blob.stream().pipeThrough(ds);
    var ab = await new Response(outStream).arrayBuffer();
    return new Uint8Array(ab);
  }

  /**
   * Read a ZIP from ArrayBuffer/Uint8Array.
   * Returns { entries: [{name, bytes}], map: Map<string,Uint8Array> }.
   */
  async function unzip(input) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 22 || u32(dv, 0) !== 0x04034b50 && u32(dv, 0) !== 0x02014b50) {
      // A zip may start with a local header; the signature check above covers it.
      if (u32(dv, 0) !== 0x04034b50) throw new ZipError("不是有效的 ZIP 文件（缺少 PK 标识）");
    }

    // Locate End Of Central Directory (search backwards; comment <= 65535).
    var eocd = -1;
    var minStart = Math.max(0, bytes.length - 22 - 65535);
    for (var o = bytes.length - 22; o >= minStart; o--) {
      if (u32(dv, o) === 0x06054b50) { eocd = o; break; }
    }
    if (eocd < 0) throw new ZipError("找不到 ZIP 中央目录结束记录（EOCD）");

    var totalEntries = u16(dv, eocd + 10);
    var cdSize = u32(dv, eocd + 12);
    var cdOff = u32(dv, eocd + 16);
    if (cdOff === 0xffffffff || cdSize === 0xffffffff)
      throw new ZipError("不支持 ZIP64 归档");

    var entries = [];
    var map = new Map();
    var p = cdOff;
    for (var i = 0; i < totalEntries; i++) {
      if (u32(dv, p) !== 0x02014b50) throw new ZipError("中央目录条目签名错误（第 " + i + " 条）");
      var method = u16(dv, p + 10);
      var compSize = u32(dv, p + 20);
      var uncompSize = u32(dv, p + 24);
      var nameLen = u16(dv, p + 28);
      var extraLen = u16(dv, p + 30);
      var commentLen = u16(dv, p + 32);
      var localOff = u32(dv, p + 42);
      var rawName = new TextDecoder("utf-8").decode(bytes.subarray(p + 46, p + 46 + nameLen));
      var name = safeName(rawName);
      if (name === null) throw new ZipError("ZIP 条目路径非法（疑似路径穿越）", rawName);

      // Local header to find the real data start.
      if (u32(dv, localOff) !== 0x04034b50) throw new ZipError("本地文件头签名错误", name);
      var lNameLen = u16(dv, localOff + 26);
      var lExtraLen = u16(dv, localOff + 28);
      var dataStart = localOff + 30 + lNameLen + lExtraLen;
      var comp = bytes.subarray(dataStart, dataStart + compSize);

      var data;
      if (method === 0) {
        data = new Uint8Array(comp); // copy? subarray view is fine (bytes stays alive)
      } else if (method === 8) {
        data = await inflateRaw(comp);
        if (uncompSize !== 0 && data.length !== uncompSize) {
          throw new ZipError("解压长度与中央目录不一致", name);
        }
      } else {
        throw new ZipError("不支持的压缩方法 " + method + "（仅 Store/Deflate）", name);
      }

      var entry = { name: name, bytes: data, method: method, size: data.length };
      entries.push(entry);
      if (!map.has(name)) map.set(name, data);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { entries: entries, map: map };
  }

  /** Find the first file ending with suffix in the zip map (case-insensitive). */
  function findEntry(zip, suffix) {
    var low = suffix.toLowerCase();
    var names = Array.from(zip.map.keys());
    for (var i = 0; i < names.length; i++) {
      if (names[i].toLowerCase().endsWith(low)) return { name: names[i], bytes: zip.map.get(names[i]) };
    }
    return null;
  }

  return { unzip: unzip, findEntry: findEntry, ZipError: ZipError };
});
