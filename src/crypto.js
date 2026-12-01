// 哈希与编码基础工具：浏览器与 Node 22 通用（全局 Web Crypto），不依赖任何补丁工具。

const enc = new TextEncoder();

export async function sha256Bytes(bytes) {
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(buf);
}

export async function sha256Hex(bytes) {
  return toHex(await sha256Bytes(bytes));
}

export async function sha256Text(text) {
  return sha256Hex(enc.encode(text));
}

export function toHex(u8) {
  let out = "";
  for (const b of u8) out += b.toString(16).padStart(2, "0");
  return out;
}

export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// 规范化 JSON：对象键排序、无空白，保证同一份数据在任何环境下哈希一致。
export function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalStringify).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalStringify(value[k])).join(",") +
    "}"
  );
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function base64Encode(u8) {
  let out = "";
  const n = u8.length;
  let i = 0;
  for (; i + 2 < n; i += 3) {
    const x = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2];
    out += B64_ALPHABET[(x >> 18) & 63];
    out += B64_ALPHABET[(x >> 12) & 63];
    out += B64_ALPHABET[(x >> 6) & 63];
    out += B64_ALPHABET[x & 63];
  }
  const rem = n - i;
  if (rem === 1) {
    const x = u8[i] << 16;
    out += B64_ALPHABET[(x >> 18) & 63] + B64_ALPHABET[(x >> 12) & 63] + "==";
  } else if (rem === 2) {
    const x = (u8[i] << 16) | (u8[i + 1] << 8);
    out +=
      B64_ALPHABET[(x >> 18) & 63] +
      B64_ALPHABET[(x >> 12) & 63] +
      B64_ALPHABET[(x >> 6) & 63] +
      "=";
  }
  return out;
}

export function base64Decode(str) {
  const clean = str.replace(/[^A-Za-z0-9+/=]/g, "");
  if (clean.length % 4 !== 0) {
    throw new Error("base64 长度非法");
  }
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const groups = clean.length / 4;
  const out = new Uint8Array(groups * 3 - pad);
  let p = 0;
  for (let g = 0; g < groups; g++) {
    const i = g * 4;
    const c0 = B64_ALPHABET.indexOf(clean[i]);
    const c1 = B64_ALPHABET.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === "=" ? 0 : B64_ALPHABET.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === "=" ? 0 : B64_ALPHABET.indexOf(clean[i + 3]);
    if ((c0 | c1 | c2 | c3) < 0) throw new Error("base64 含非法字符");
    const v = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (p < out.length) out[p++] = (v >> 16) & 255;
    if (p < out.length) out[p++] = (v >> 8) & 255;
    if (p < out.length) out[p++] = v & 255;
  }
  return out;
}

export function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
