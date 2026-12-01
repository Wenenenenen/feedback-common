"use strict";
/* Integration: LSF1 byte round trip through encode/decode, WAV rejection paths. */
const fs = require("fs");
const path = require("path");
require(path.join(__dirname, "..", "js", "crc32.js"));
require(path.join(__dirname, "..", "js", "dsp.js"));
require(path.join(__dirname, "..", "js", "wav.js"));
require(path.join(__dirname, "..", "js", "lsf1.js"));
require(path.join(__dirname, "..", "js", "vocoder.js"));
const VC = globalThis.VC;
let pass = 0, fail = 0;
const ok = (n, c, d) => { if (c) { pass++; } else { fail++; console.error("FAIL", n, d || ""); } };

const buf = fs.readFileSync(path.join(__dirname, "..", ".untrusted", "cases", "voice_a.wav"));
const wav = VC.parseWav(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const p = 12;
const tr = VC.analyzeTrack(wav.samples, p);

// Build frames the way the UI export does, encode then decode
const frames = tr.lsf.map((w, t) => ({ voiced: !!tr.voiced[t], lag: tr.lags[t], gain: tr.gains[t], lsf: w }));
const bytes = VC.encodeLsf1(frames, p, 0);
// frame body: 1 voiced + 2 lag + 2 gain + p lsf + 4 crc = p + 9 bytes
ok("LSF1 字节长度 = 20 + 帧数*(p+9)", bytes.length === 20 + frames.length * (p + 9), "got " + bytes.length);
const decoded = VC.decodeLsf1(bytes);
ok("解码阶数", decoded.order === p);
ok("解码帧数", decoded.frames.length === frames.length);
ok("解码 LSF 严格递增", decoded.frames.every((f) => f.lsf.every((w, k) => k === 0 || w > f.lsf[k - 1])));

// Quantized re-import renders deterministically twice
const s1 = new VC.VocoderSession(p); s1.loadLsf1(decoded);
const r1 = s1.renderFull();
const decoded2 = VC.decodeLsf1(bytes);
const s2 = new VC.VocoderSession(p); s2.loadLsf1(decoded2);
const r2 = s2.renderFull();
ok("重复导入逐样本一致", r1.every((v, i) => v === r2[i]));

// WAV rejection: wrong sample rate, stereo-ish header, truncated
function wavBytes(twiddler) {
  const b = new Uint8Array(buf.slice(0));
  twiddler(b);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}
const viewOf = (b) => new DataView(b.buffer, b.byteOffset);
const expectThrow = (name, buffer, needOffset) => {
  try { VC.parseWav(buffer); ok(name, false, "should have thrown"); }
  catch (e) { ok(name, e instanceof VC.WavError && (!needOffset || e.offset !== undefined), e.message); }
};
expectThrow("拒绝非 16k 采样率", wavBytes((b) => {
  const v = viewOf(b);
  v.setUint32(24, 8000, true); // sampleRate
  v.setUint32(28, 8000 * 1 * 2, true); // byteRate consistent, still wrong rate
}));
expectThrow("拒绝非 16 位", wavBytes((b) => {
  const v = viewOf(b);
  v.setUint16(34, 8, true); // bitsPerSample
  v.setUint16(32, 1, true); // blockAlign
  v.setUint32(28, 16000, true); // byteRate
}));
expectThrow("拒绝坏 RIFF 魔数（带偏移）", wavBytes((b) => { b[0] = 0x58; }), true);
const trunc = buf.slice(0, 20);
expectThrow("拒绝过短文件（带偏移）", trunc.buffer.slice(trunc.byteOffset, trunc.byteOffset + trunc.byteLength), true);

// LSF1 corruption offset reporting and atomic state preservation
const good = new VC.VocoderSession(p); good.loadLsf1(decoded); good.renderFull();
const corrupted = new Uint8Array(bytes); corrupted[20 + 6] ^= 0xFF; // flip a payload byte
let lsfErr = null;
try { VC.decodeLsf1(corrupted); } catch (e) { lsfErr = e; }
ok("坏帧 CRC 报偏移", lsfErr instanceof VC.Lsf1Error && typeof lsfErr.offset === "number");
// state still intact after the failed attempt object was never committed
const still = good.renderFull();
ok("坏流后原状态仍可渲染且一致", still.every((v, i) => v === r1[i]));

console.log("\n" + pass + " passed, " + fail + " failed");
process.exitCode = fail ? 1 : 0;
