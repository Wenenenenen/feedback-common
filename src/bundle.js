// IAP1 现场容器：把计划、当前包、备用区、进度日志打成一个自校验二进制文件，
// 用于“导出现场 -> 新页面续跑”。
//
// 布局（大端）：
//   magic "IAP1" | version u8=1 | memberCount u16
//   重复 memberCount 次： id u16 | length u32 | sha256(32B) | payload(length)
//   payloadLength u32（=magic..最后一个 payload 的总长度）
//   payloadSha256(32B)   （对 payloadLength 覆盖区域的整体哈希）
//
// 成员 id：1=plan.json(UTF-8) 2=disk.bin 3=spare.bin(可空) 4=log.jsonl(UTF-8)
// 任何截断都会在长度、成员哈希或尾部整体哈希处暴露；解析失败即拒绝且不动当前项目。

import { concatBytes, sha256Bytes, toHex } from "./crypto.js";

const MAGIC = new Uint8Array([0x49, 0x41, 0x50, 0x31]); // "IAP1"
const VERSION = 1;
const MEMBER = { PLAN: 1, DISK: 2, SPARE: 3, LOG: 4 };
const HEADER_LEN = 4 + 1 + 2;
const RECORD_PREFIX = 2 + 4 + 32;
const TRAILER_LEN = 4 + 32;

export class BundleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BundleError";
    this.code = code;
  }
}

function u16(v) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v);
  return b;
}

function u32(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v);
  return b;
}

export async function encodeBundle({ planText, disk, spare, logText }) {
  const entries = [
    { id: MEMBER.PLAN, payload: encodeUtf8(planText) },
    { id: MEMBER.DISK, payload: new Uint8Array(disk) },
    { id: MEMBER.SPARE, payload: spare ? new Uint8Array(spare) : new Uint8Array(0) },
    { id: MEMBER.LOG, payload: encodeUtf8(logText) },
  ];
  const parts = [MAGIC, u8(VERSION), u16(entries.length)];
  for (const e of entries) {
    const h = await sha256Bytes(e.payload);
    parts.push(u16(e.id), u32(e.payload.length), h, e.payload);
  }
  const body = concatBytes(...parts);
  const bodyHash = await sha256Bytes(body);
  return concatBytes(body, u32(body.length), bodyHash);
}

export async function decodeBundle(bytes) {
  const data = new Uint8Array(bytes);
  if (data.length < HEADER_LEN + TRAILER_LEN) {
    throw new BundleError("BUNDLE_TRUNCATED", "现场包长度不足，已截断");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // 先验尾部整体长度与哈希（截断检测的第一道闸）。
  const trailerOff = data.length - TRAILER_LEN;
  const payloadLength = dv.getUint32(trailerOff);
  if (payloadLength !== trailerOff) {
    throw new BundleError(
      "BUNDLE_TRUNCATED",
      `现场包长度字段不符（期望 ${trailerOff}，记录 ${payloadLength}），已截断或拼接`
    );
  }
  const payloadHash = data.subarray(trailerOff + 4, trailerOff + 36);
  const actualHash = await sha256Bytes(data.subarray(0, trailerOff));
  if (toHex(payloadHash) !== toHex(actualHash)) {
    throw new BundleError("BUNDLE_TAMPERED", "现场包整体哈希不符，已篡改或截断");
  }

  let off = 0;
  for (let i = 0; i < 4; i++) {
    if (data[off + i] !== MAGIC[i]) {
      throw new BundleError("BUNDLE_INVALID", "现场包 magic 不符");
    }
  }
  off += 4;
  if (data[off] !== VERSION) {
    throw new BundleError("BUNDLE_INVALID", `不支持的现场包版本: ${data[off]}`);
  }
  off += 1;
  const memberCount = dv.getUint16(off);
  off += 2;
  if (memberCount !== 4) {
    throw new BundleError("BUNDLE_INVALID", `成员数量应为 4，实际 ${memberCount}`);
  }

  const out = Object.create(null);
  const seen = new Set();
  for (let m = 0; m < memberCount; m++) {
    if (off + RECORD_PREFIX > trailerOff) {
      throw new BundleError("BUNDLE_TRUNCATED", "成员头超出边界，已截断");
    }
    const id = dv.getUint16(off);
    const len = dv.getUint32(off + 2);
    const hash = data.subarray(off + 6, off + 38);
    off += RECORD_PREFIX;
    if (off + len > trailerOff) {
      throw new BundleError("BUNDLE_TRUNCATED", `成员 ${id} 载荷超出边界，已截断`);
    }
    const payload = data.subarray(off, off + len);
    off += len;
    const actual = await sha256Bytes(payload);
    if (toHex(hash) !== toHex(actual)) {
      throw new BundleError("BUNDLE_TAMPERED", `成员 ${id} 哈希不符，已篡改`);
    }
    if (seen.has(id)) {
      throw new BundleError("BUNDLE_INVALID", `成员 ${id} 重复`);
    }
    seen.add(id);
    out[id] = payload;
  }
  if (off !== trailerOff) {
    throw new BundleError("BUNDLE_TRUNCATED", "成员区与尾部边界不一致");
  }
  for (const id of [MEMBER.PLAN, MEMBER.DISK, MEMBER.SPARE, MEMBER.LOG]) {
    if (!seen.has(id)) throw new BundleError("BUNDLE_INVALID", `缺少成员 ${id}`);
  }
  return {
    planText: decodeUtf8(out[MEMBER.PLAN]),
    disk: out[MEMBER.DISK].slice(),
    spare: out[MEMBER.SPARE].length ? out[MEMBER.SPARE].slice() : null,
    logText: decodeUtf8(out[MEMBER.LOG]),
  };
}

// 进度日志以 JSONL 持久化：一行一条，逐行可解析；任何一行损坏都视为截断。
export function serializeLog(log) {
  return log.map((r) => JSON.stringify(r)).join("\n") + (log.length ? "\n" : "");
}

export function deserializeLog(text) {
  if (text.length === 0) return [];
  const lines = text.split("\n").filter((l) => l.length > 0);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const rec = JSON.parse(lines[i]);
      if (!rec || typeof rec !== "object") throw new Error();
      out.push(rec);
    } catch {
      const err = new BundleError(
        "LOG_TRUNCATED",
        `进度日志第 ${i + 1} 行无法解析（截断或损坏）`
      );
      err.code = "LOG_TRUNCATED";
      throw err;
    }
  }
  return out;
}

function encodeUtf8(text) {
  return new TextEncoder().encode(text);
}

function decodeUtf8(u8) {
  return new TextDecoder("utf-8", { fatal: true }).decode(u8);
}

function u8(v) {
  return new Uint8Array([v]);
}
