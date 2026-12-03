/*!
 * wav.js — WAV/PCM16 decode & encode, half-away-from-zero quantization.
 * UMD: works as browser classic script (global DropoutWav), Node CJS require,
 * and inside Web Workers via importScripts.
 *
 * The app only ever deals with 48 kHz stereo PCM16, but the decoder walks
 * chunks and reports precise field paths for anything unsupported.
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.DropoutWav = factory();
})(typeof self !== "undefined" ? self : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  var SUPPORTED_RATE = 48000;
  var SUPPORTED_CHANNELS = 2;
  var SUPPORTED_BITS = 16;
  var MAX_FRAMES = 48000 * 60; // 60 s

  function WavError(path, message) {
    this.name = "WavValidationError";
    this.path = path;
    this.message = message + (path ? "（字段: " + path + "）" : "");
  }
  WavError.prototype = Object.create(Error.prototype);
  WavError.prototype.constructor = WavError;

  function asBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && input.buffer instanceof ArrayBuffer) {
      return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    }
    throw new WavError("", "无法识别的音频字节数据");
  }

  /**
   * Decode a PCM16 stereo WAV. Returns:
   * { sampleRate, channels, bitsPerSample, frames, pcm: Int16Array (interleaved),
   *   dataOffset, dataBytes }
   * Throws WavError with a dotted field path on any unsupported/malformed field.
   */
  function decodeWav(input) {
    var bytes = asBytes(input);
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 44) throw new WavError("RIFF", "文件过短，不是完整 WAV");
    var tag = function (off) {
      return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
    };
    if (tag(0) !== "RIFF") throw new WavError("RIFF", "缺少 RIFF 标识");
    if (tag(8) !== "WAVE") throw new WavError("WAVE", "缺少 WAVE 标识");

    var off = 12;
    var fmt = null, dataOff = -1, dataSize = -1;
    while (off + 8 <= bytes.length) {
      var cid = tag(off);
      var size = dv.getUint32(off + 4, true);
      var body = off + 8;
      if (cid === "fmt ") {
        if (size < 16) throw new WavError("fmt.size", "fmt 块长度不足 16 字节");
        fmt = {
          formatTag: dv.getUint16(body, true),
          channels: dv.getUint16(body + 2, true),
          sampleRate: dv.getUint32(body + 4, true),
          byteRate: dv.getUint32(body + 8, true),
          blockAlign: dv.getUint16(body + 12, true),
          bitsPerSample: dv.getUint16(body + 14, true)
        };
      } else if (cid === "data") {
        dataOff = body;
        dataSize = size;
        break; // data is what we need; trailing chunks irrelevant
      }
      off = body + size + (size & 1); // chunks are word-aligned
    }

    if (!fmt) throw new WavError("fmt", "缺少 fmt 块");
    if (dataOff < 0) throw new WavError("data", "缺少 data 块");

    // WAVE_FORMAT_EXTENSIBLE (0xFFFE): accept only if its subformat is PCM.
    if (fmt.formatTag === 0xFFFE) {
      if (fmt.size >= 40 && bytes.length >= dataOff) {
        // SubFormat GUID starts at fmt body + 24; PCM GUID ends with ...00-00-10-00-80-00-00-aa-00-38-9b-71
        var g = body + 24;
        var pcmGuid = [0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
                       0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
        var isPcm = true;
        for (var i = 0; i < 16; i++) if (bytes[g + i] !== pcmGuid[i]) { isPcm = false; break; }
        if (!isPcm) throw new WavError("fmt.subFormat", "仅支持 PCM（Extensible 子格式不是 PCM）");
        fmt.formatTag = 1;
      } else {
        throw new WavError("fmt.subFormat", "Extensible fmt 块过短，无法确认 PCM 子格式");
      }
    } else if (fmt.formatTag !== 1) {
      throw new WavError("fmt.formatTag", "仅支持未压缩 PCM（formatTag=1），当前为 " + fmt.formatTag);
    }
    if (fmt.channels !== SUPPORTED_CHANNELS)
      throw new WavError("fmt.channels", "本任务仅支持双声道（2），当前为 " + fmt.channels);
    if (fmt.sampleRate !== SUPPORTED_RATE)
      throw new WavError("fmt.sampleRate", "仅支持 48000 Hz，当前为 " + fmt.sampleRate);
    if (fmt.bitsPerSample !== SUPPORTED_BITS)
      throw new WavError("fmt.bitsPerSample", "仅支持 PCM16（16 位），当前为 " + fmt.bitsPerSample + " 位");

    var bytesPerFrame = fmt.channels * (fmt.bitsPerSample / 8); // 4
    var avail = Math.max(0, Math.min(dataSize, bytes.length - dataOff));
    var nSamples = Math.floor(avail / 2);
    var frames = Math.floor(nSamples / fmt.channels);
    if (frames <= 0) throw new WavError("data", "data 块没有有效样本");
    if (frames > MAX_FRAMES)
      throw new WavError("data.frames", "时长超过 60 秒上限（" + frames + " 帧 > " + MAX_FRAMES + "）");

    // Copy into a fresh aligned Int16Array (little-endian PCM).
    var pcm = new Int16Array(frames * fmt.channels);
    var src = new DataView(bytes.buffer, bytes.byteOffset + dataOff, frames * fmt.channels * 2);
    for (var s = 0; s < pcm.length; s++) pcm[s] = src.getInt16(s * 2, true);

    return {
      sampleRate: fmt.sampleRate,
      channels: fmt.channels,
      bitsPerSample: fmt.bitsPerSample,
      frames: frames,
      pcm: pcm,
      dataOffset: dataOff,
      dataBytes: frames * fmt.channels * 2
    };
  }

  /** Round half away from zero (guide: 中点远离零), then clamp to int16. */
  function quantizeHalfAway(x) {
    var q = x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
    if (q > 32767) q = 32767;
    if (q < -32768) q = -32768;
    return q | 0;
  }

  /**
   * Encode interleaved Int16 PCM as a 44-byte-header WAV Blob/Buffer.
   * Returns Uint8Array (Node) / use wavToBlob in browser for download.
   */
  function encodeWav(pcm, sampleRate, channels) {
    sampleRate = sampleRate || SUPPORTED_RATE;
    channels = channels || SUPPORTED_CHANNELS;
    var dataBytes = pcm.length * 2;
    var buf = new ArrayBuffer(44 + dataBytes);
    var dv = new DataView(buf);
    var u8 = new Uint8Array(buf);
    function wStr(off, s) { for (var i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); }
    wStr(0, "RIFF");
    dv.setUint32(4, 36 + dataBytes, true);
    wStr(8, "WAVE");
    wStr(12, "fmt ");
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true); // PCM
    dv.setUint16(22, channels, true);
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * channels * 2, true);
    dv.setUint16(32, channels * 2, true);
    dv.setUint16(34, 16, true);
    wStr(36, "data");
    dv.setUint32(40, dataBytes, true);
    var out = new Int16Array(buf, 44, pcm.length);
    out.set(pcm);
    return u8;
  }

  function wavToBlob(pcm, sampleRate, channels) {
    var u8 = encodeWav(pcm, sampleRate, channels);
    return new Blob([u8], { type: "audio/wav" });
  }

  /** Base64 encode bytes in chunks (safe for multi-MB arrays). */
  function bytesToBase64(bytes) {
    var bin = "";
    var CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return typeof btoa === "function" ? btoa(bin) : Buffer.from(bytes).toString("base64");
  }

  function base64ToBytes(b64) {
    if (typeof atob === "function") {
      var bin = atob(b64);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(b64, "base64"));
  }

  return {
    SUPPORTED_RATE: SUPPORTED_RATE,
    SUPPORTED_CHANNELS: SUPPORTED_CHANNELS,
    SUPPORTED_BITS: SUPPORTED_BITS,
    MAX_FRAMES: MAX_FRAMES,
    WavError: WavError,
    decodeWav: decodeWav,
    encodeWav: encodeWav,
    wavToBlob: wavToBlob,
    quantizeHalfAway: quantizeHalfAway,
    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes
  };
});
