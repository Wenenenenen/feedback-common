/*
 * 耳返校准台 —— 混音引擎（浏览器 / Node 通用，无第三方依赖）
 *
 * 语义严格按案件包 rules.txt：
 * - frames 为输出总帧数（48kHz，最长 60s = 2,880,000 帧）；最多 8 源轨 / 24 发送 / 8 返送。
 * - 源轨在输出帧 n 取源帧 n - delay；delay 可为负；源轨范围外补 0。
 * - gain / target 为有符号 Q8 整数（-512..512，256 = 原音量）。
 * - 长度 L>0：起帧 s 取旧增益 g；s+k 帧取 g + floor((target-g)*k/L)；
 *   s+L 达到 target，此后保持。L=0：s 帧直接取 target。
 * - 同一 (send, frame) 的改动先按文件位置选末条，再生效；
 *   新改动起点的 g 取旧渐变（已建时间线）在 s 帧的值（链式接上）。
 * - 每个返送按 omit 中的源编号排除“全部同源发送”；剩余发送做
 *   Σ(源取样 * Q8增益)，只除以一次 256，半格远离零取整，最后钳到 [-32768,32767]。
 * - 渲染对每一帧是纯函数：任意半开区间 [a,b) 直接渲染的结果，
 *   与整段 [0,frames) 渲染后切片 [a,b) 逐位一致。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ReturnDeskEngine = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const SAMPLE_RATE = 48000;
  const Q = 256;
  const GAIN_MIN = -512;
  const GAIN_MAX = 512;
  const MAX_SECONDS = 60;
  const MAX_FRAMES = SAMPLE_RATE * MAX_SECONDS; // 2,880,000
  const MAX_SOURCES = 8;
  const MAX_SENDS = 24;
  const MAX_RETURNS = 8;
  const PCM_MIN = -32768;
  const PCM_MAX = 32767;

  class ReturnError extends Error {
    constructor(code, message, extra) {
      super(message);
      this.name = 'ReturnError';
      this.code = code;
      if (extra) Object.assign(this, extra);
    }
  }

  function isInt(x) {
    return typeof x === 'number' && Number.isInteger(x);
  }

  function isNonNegInt(x) {
    return isInt(x) && x >= 0;
  }

  function clampInt16(x) {
    if (x < PCM_MIN) return PCM_MIN;
    if (x > PCM_MAX) return PCM_MAX;
    return x;
  }

  /**
   * acc 是整数乘积和；结果 = round_half_away_from_zero(acc / 256)。
   * 半格即余数绝对值 128：正方向上入、负方向下舍（远离零）。
   */
  function roundDiv256HalfAway(acc) {
    const q = Math.trunc(acc / Q); // 向零取整
    const rem = acc - q * Q;       // 与 acc 同号，|rem| < 256
    if (rem >= Q / 2) return q + 1;
    if (rem <= -Q / 2) return q - 1;
    return q;
  }

  function toUint8(input) {
    if (input instanceof Uint8Array) {
      // 可能是某个 ArrayBuffer 的视图；统一成从 0 开始的独立视图无需拷贝
      return input;
    }
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input && typeof input === 'object' && input.buffer instanceof ArrayBuffer) {
      return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    }
    throw new ReturnError('bad-bytes', '需要 Uint8Array / ArrayBuffer / Buffer 形式的二进制数据');
  }

  function readAscii(dv, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(dv.getUint8(off + i));
    return s;
  }

  /* ---------------- WAV（48kHz 单声道 PCM16）解析 ---------------- */

  /**
   * 解析 PCM16 单声道 48kHz WAV。返回 { sampleRate, channels, bitsPerSample, samples: Int16Array, frames }。
   * 容忍 RIFF 块对齐填充与 WAVE_FORMAT_EXTENSIBLE（PCM 子格式）。
   */
  function parseWavPcm16(input, label) {
    const u8 = toUint8(input);
    const tag = label ? '（' + label + '）' : '';
    if (u8.length < 44) throw new ReturnError('wav-short', 'WAV 文件过短' + tag);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (readAscii(dv, 0, 4) !== 'RIFF' || readAscii(dv, 8, 4) !== 'WAVE') {
      throw new ReturnError('wav-header', '不是 RIFF/WAVE 文件' + tag);
    }
    let off = 12;
    let fmt = null;
    let dataOff = -1;
    let dataLen = 0;
    while (off + 8 <= u8.length) {
      const id = readAscii(dv, off, 4);
      const sz = dv.getUint32(off + 4, true);
      const body = off + 8;
      if (body + sz > u8.length) break; // 截断的块，交给后续校验
      if (id === 'fmt ') {
        if (sz < 16) throw new ReturnError('wav-fmt', 'fmt 块长度非法' + tag);
        const formatTag = dv.getUint16(body, true);
        fmt = {
          formatTag,
          channels: dv.getUint16(body + 2, true),
          sampleRate: dv.getUint32(body + 4, true),
          bitsPerSample: dv.getUint16(body + 14, true),
          extPcm: false,
        };
        if (formatTag === 0xfffe && sz >= 40) {
          // WAVE_FORMAT_EXTENSIBLE：SubFormat GUID 前两字节为格式码（PCM = 0x0001）
          fmt.extPcm = dv.getUint16(body + 24, true) === 0x0001;
        }
      } else if (id === 'data') {
        dataOff = body;
        dataLen = sz;
      }
      off = body + sz + (sz & 1); // 块按偶数字节对齐
    }
    if (!fmt) throw new ReturnError('wav-fmt', '缺少 fmt 块' + tag);
    const isPcm = fmt.formatTag === 1 || (fmt.formatTag === 0xfffe && fmt.extPcm);
    if (!isPcm) throw new ReturnError('wav-format', '只支持未压缩 PCM16 WAV' + tag + '（formatTag=' + fmt.formatTag + '）');
    if (fmt.channels !== 1) throw new ReturnError('wav-channels', '只支持单声道 WAV' + tag + '（实际 ' + fmt.channels + ' 声道）');
    if (fmt.sampleRate !== SAMPLE_RATE) {
      throw new ReturnError('wav-rate', '采样率必须为 48000' + tag + '（实际 ' + fmt.sampleRate + '）');
    }
    if (fmt.bitsPerSample !== 16) {
      throw new ReturnError('wav-bits', '只支持 16-bit PCM' + tag + '（实际 ' + fmt.bitsPerSample + ' bit）');
    }
    if (dataOff < 0) throw new ReturnError('wav-data', '缺少 data 块' + tag);
    const usable = Math.max(0, Math.min(dataLen, u8.length - dataOff));
    const frames = usable >> 1;
    const samples = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      samples[i] = dv.getInt16(dataOff + i * 2, true);
    }
    return { sampleRate: SAMPLE_RATE, channels: 1, bitsPerSample: 16, samples, frames };
  }

  /** 编码为 48kHz 单声道 PCM16 WAV（44 字节头 + 小端样本）。 */
  function encodeWavPcm16(samples, sampleRate) {
    const sr = sampleRate || SAMPLE_RATE;
    const n = samples.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const dv = new DataView(buf);
    const putStr = (off, s) => {
      for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
    };
    putStr(0, 'RIFF');
    dv.setUint32(4, 36 + n * 2, true);
    putStr(8, 'WAVE');
    putStr(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);          // PCM
    dv.setUint16(22, 1, true);          // 单声道
    dv.setUint32(24, sr, true);
    dv.setUint32(28, sr * 2, true);     // 字节率
    dv.setUint16(32, 2, true);          // 块对齐
    dv.setUint16(34, 16, true);
    putStr(36, 'data');
    dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, samples[i] | 0, true);
    return buf;
  }

  /* ---------------- 增益时间线 ---------------- */

  /**
   * 已建立的渐变段按 s 升序，每段 { s, g, t, L }：
   * 在帧 n（n >= 段起帧）的增益。调用方保证 n 落在该段管辖范围语义内。
   */
  function gainAtSegments(segs, initialGain, n) {
    let lo = 0;
    let hi = segs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid].s <= n) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return initialGain;
    const seg = segs[lo - 1];
    if (seg.L === 0) return seg.t;
    const k = n - seg.s;
    if (k >= seg.L) return seg.t;
    return seg.g + Math.floor(((seg.t - seg.g) * k) / seg.L);
  }

  /** 返回最后一个 s <= n 的段下标，没有则 -1。 */
  function segmentIndexAt(segs, n) {
    let lo = 0;
    let hi = segs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid].s <= n) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  function activeSegmentAt(segs, n) {
    const i = segmentIndexAt(segs, n);
    return i >= 0 ? segs[i] : null;
  }

  function validateQ8(v, what) {
    if (!isInt(v) || v < GAIN_MIN || v > GAIN_MAX) {
      throw new ReturnError('gain-range', what + ' 必须是 [-512,512] 内的有符号 Q8 整数（256=原音量），实际: ' + v);
    }
  }

  /**
   * 编译案件包。
   * @param {object} pack { json: case.json 对象, files: { 文件名: Uint8Array|ArrayBuffer } }
   *        files 的键可以是 basename（规则约定 WAV 与 case.json 同目录，file 字段就是文件名）。
   * @returns 编译后的模型（含解析好的源 PCM 与每路发送的链式渐变时间线）
   */
  function compileCase(pack) {
    if (!pack || typeof pack !== 'object') throw new ReturnError('pack', '案件包为空');
    const spec = pack.json || pack.caseJson || pack.spec;
    if (!spec || typeof spec !== 'object') throw new ReturnError('case-json', '缺少 case.json  内容');
    const rawFiles = pack.files || {};
    const fileByName = new Map();
    for (const [key, bytes] of Object.entries(rawFiles)) {
      if (bytes == null) continue;
      const base = String(key).split('/').pop().split('\\').pop();
      fileByName.set(base, toUint8(bytes));
      fileByName.set(String(key), toUint8(bytes));
    }

    if (!isNonNegInt(spec.frames) || spec.frames < 1) {
      throw new ReturnError('frames', 'frames 必须是正整数帧');
    }
    if (spec.frames > MAX_FRAMES) {
      throw new ReturnError('frames-limit', 'frames 最长 60 秒（' + MAX_FRAMES + ' 帧），实际 ' + spec.frames);
    }
    const frames = spec.frames;

    const sourcesRaw = Array.isArray(spec.sources) ? spec.sources : [];
    const sendsRaw = Array.isArray(spec.sends) ? spec.sends : [];
    const returnsRaw = Array.isArray(spec.returns) ? spec.returns : [];
    const eventsRaw = Array.isArray(spec.events) ? spec.events : [];
    if (sourcesRaw.length < 1 || sourcesRaw.length > MAX_SOURCES) {
      throw new ReturnError('sources-limit', '源轨数量必须在 1..' + MAX_SOURCES + ' 之间，实际 ' + sourcesRaw.length);
    }
    if (sendsRaw.length > MAX_SENDS) {
      throw new ReturnError('sends-limit', '发送数量最多 ' + MAX_SENDS + '，实际 ' + sendsRaw.length);
    }
    if (returnsRaw.length < 1 || returnsRaw.length > MAX_RETURNS) {
      throw new ReturnError('returns-limit', '返送数量必须在 1..' + MAX_RETURNS + ' 之间，实际 ' + returnsRaw.length);
    }

    // ---- 源轨 ----
    const sources = [];
    const sourceById = new Map();
    for (let i = 0; i < sourcesRaw.length; i++) {
      const s = sourcesRaw[i] || {};
      const id = s.id;
      if (typeof id !== 'string' || id.length === 0) {
        throw new ReturnError('source-id', '第 ' + (i + 1) + ' 条源轨缺少唯一字符串 id');
      }
      if (sourceById.has(id)) throw new ReturnError('source-dup', '源轨 id 重复: ' + id);
      if (typeof s.file !== 'string' || !s.file) {
        throw new ReturnError('source-file', '源轨 ' + id + ' 缺少 file 字段');
      }
      if (!isInt(s.delay)) {
        throw new ReturnError('source-delay', '源轨 ' + id + ' 的 delay 必须是整数帧（可为负），实际: ' + s.delay);
      }
      const bytes = fileByName.get(s.file) || fileByName.get(s.file.split('/').pop());
      if (!bytes) throw new ReturnError('wav-missing', '源轨 ' + id + ' 引用的音频文件未提供: ' + s.file);
      const wav = parseWavPcm16(bytes, s.file);
      const src = { id, file: s.file, delay: s.delay, wav, samples: wav.samples, sourceFrames: wav.frames };
      sources.push(src);
      sourceById.set(id, src);
    }

    // ---- 发送 ----
    const sends = [];
    const sendById = new Map();
    for (let i = 0; i < sendsRaw.length; i++) {
      const s = sendsRaw[i] || {};
      const id = s.id;
      if (typeof id !== 'string' || id.length === 0) {
        throw new ReturnError('send-id', '第 ' + (i + 1) + ' 路发送缺少唯一字符串 id');
      }
      if (sendById.has(id)) throw new ReturnError('send-dup', '发送 id 重复: ' + id);
      const src = sourceById.get(s.source);
      if (!src) throw new ReturnError('send-source', '发送 ' + id + ' 引用了不存在的源编号: ' + s.source);
      validateQ8(s.gain, '发送 ' + id + ' 的初始 gain');
      const send = { id, source: s.source, sourceRef: src, initialGain: s.gain, automation: [], rawEvents: [] };
      sends.push(send);
      sendById.set(id, send);
    }

    // ---- 返送 ----
    const returns = [];
    const returnById = new Map();
    for (let i = 0; i < returnsRaw.length; i++) {
      const r = returnsRaw[i] || {};
      const id = r.id;
      if (typeof id !== 'string' || id.length === 0) {
        throw new ReturnError('return-id', '第 ' + (i + 1) + ' 个返送缺少唯一字符串 id');
      }
      if (returnById.has(id)) throw new ReturnError('return-dup', '返送 id 重复: ' + id);
      const omitArr = Array.isArray(r.omit) ? r.omit : [];
      const omit = new Set();
      for (const o of omitArr) {
        if (typeof o !== 'string' || !sourceById.has(o)) {
          throw new ReturnError('omit', '返送 ' + id + ' 的 omit 含未知源编号: ' + String(o));
        }
        omit.add(o);
      }
      const ret = {
        id,
        omit: [...omit],
        omitSet: omit,
        includedSends: sends.filter((sd) => !omit.has(sd.source)),
      };
      returns.push(ret);
      returnById.set(id, ret);
    }

    // ---- 事件：先按 (send, frame) 做“文件位置末条胜”去重 ----
    for (let i = 0; i < eventsRaw.length; i++) {
      const e = eventsRaw[i] || {};
      const send = sendById.get(e.send);
      if (!send) throw new ReturnError('event-send', '第 ' + (i + 1) + ' 条改动引用了不存在的发送: ' + e.send);
      if (!isNonNegInt(e.frame)) {
        throw new ReturnError('event-frame', '改动 ' + e.send + ' 的 frame 必须是非负整数帧，实际: ' + e.frame);
      }
      validateQ8(e.target, '改动 ' + e.send + ' @' + e.frame + ' 的 target');
      if (!isNonNegInt(e.length)) {
        throw new ReturnError('event-length', '改动 ' + e.send + ' @' + e.frame + ' 的 length 必须是非负整数帧，实际: ' + e.length);
      }
      send.rawEvents.push({
        frame: e.frame, send: e.send, target: e.target, length: e.length,
        fileIndex: i,
      });
    }

    let dedupedEventCount = 0;
    for (const send of sends) {
      const lastByFrame = new Map(); // frame -> 末条事件（扫描顺序即文件顺序）
      for (const e of send.rawEvents) lastByFrame.set(e.frame, e);
      dedupedEventCount += lastByFrame.size;
      // 时间线按起帧升序生效；同帧已去重，不存在并列。
      const timeline = [...lastByFrame.values()].sort((a, b) => a.frame - b.frame || a.fileIndex - b.fileIndex);
      const segs = [];
      for (const e of timeline) {
        // 新改动起点 g：先补齐旧渐变在该帧的值（链式接上）
        const startGain = gainAtSegments(segs, send.initialGain, e.frame);
        segs.push({ s: e.frame, g: startGain, t: e.target, L: e.length, fileIndex: e.fileIndex });
      }
      send.automation = segs;
    }

    return {
      kind: 'return-mix-case',
      spec,
      frames,
      sampleRate: SAMPLE_RATE,
      sources,
      sends,
      returns,
      sourceById,
      sendById,
      returnById,
      eventCount: eventsRaw.length,
      dedupedEventCount,
    };
  }

  /* ---------------- 单点查询（帧探针） ---------------- */

  function sourceSampleAt(src, n) {
    const index = n - src.delay; // 输出帧 n → 源帧 n-delay
    const samples = src.samples;
    if (index < 0 || index >= samples.length) {
      return { index, value: 0, inRange: false };
    }
    return { index, value: samples[index], inRange: true };
  }

  function sendGainAt(model, sendId, n) {
    const send = model.sendById.get(sendId);
    if (!send) throw new ReturnError('send-id', '未知发送: ' + sendId);
    return gainAtSegments(send.automation, send.initialGain, n);
  }

  /**
   * 查询任意帧 n 的完整探针数据：每个源轨取样、每路发送的延迟源取样/当前 Q8 增益/乘积/
   * 归属返送是否排除，以及所选返送的整数累加、一次除 256 舍入与最终限幅。
   */
  function inspectFrame(model, returnId, n) {
    const ret = model.returnById.get(returnId);
    if (!ret) throw new ReturnError('return-id', '未知返送: ' + returnId);
    if (!isInt(n)) throw new ReturnError('frame', '帧号必须是整数');

    const sources = model.sources.map((src) => ({
      id: src.id,
      file: src.file,
      delay: src.delay,
      ...sourceSampleAt(src, n),
    }));

    const sends = model.sends.map((send) => {
      const gain = gainAtSegments(send.automation, send.initialGain, n);
      const ss = sourceSampleAt(send.sourceRef, n);
      const included = !ret.omitSet.has(send.source);
      const active = activeSegmentAt(send.automation, n);
      let ramp = null;
      if (active) {
        const k = n - active.s;
        ramp = {
          start: active.s,
          g: active.g,
          target: active.t,
          length: active.L,
          k,
          phase: active.L === 0 ? 'zero' : k >= active.L ? 'hold' : 'ramp',
        };
      }
      return {
        id: send.id,
        source: send.source,
        initialGain: send.initialGain,
        gain,
        sampleIndex: ss.index,
        sample: ss.value,
        inRange: ss.inRange,
        product: ss.value * gain,
        included,
        ramp,
      };
    });

    let acc = 0;
    for (const sd of sends) if (sd.included) acc += sd.product;
    const rounded = roundDiv256HalfAway(acc);
    const clipped = clampInt16(rounded);
    return { frame: n, returnId, sources, sends, acc, rounded, clipped };
  }

  /* ---------------- 渲染 ---------------- */

  /**
   * 创建某个返送的渲染会话（游标随绝对帧推进，可连续分块调用）。
   * 每个通道预绑定源 PCM 与时间线，热循环内只做整数运算。
   */
  function createReturnRenderer(model, returnId) {
    const ret = model.returnById.get(returnId);
    if (!ret) throw new ReturnError('return-id', '未知返送: ' + returnId);
    const channels = ret.includedSends.map((send) => ({
      sendId: send.id,
      samples: send.sourceRef.samples,
      srcLen: send.sourceRef.samples.length,
      delay: send.sourceRef.delay,
      segs: send.automation,
      initial: send.initialGain,
      cursor: -1,
    }));

    function gainFor(ch, n) {
      // 推进游标到最后一个 s <= n 的段
      let ci = ch.cursor;
      if (ci < 0) ci = segmentIndexAt(ch.segs, n);
      while (ci + 1 < ch.segs.length && ch.segs[ci + 1].s <= n) ci++;
      ch.cursor = ci;
      const seg = ci >= 0 ? ch.segs[ci] : null;
      if (!seg) return ch.initial;
      if (seg.L === 0) return seg.t;
      const k = n - seg.s;
      if (k >= seg.L) return seg.t;
      return seg.g + Math.floor(((seg.t - seg.g) * k) / seg.L);
    }

    /**
     * 渲染绝对帧区间 [start, end)。结果写入 out（若提供）从 outOffset 开始，
     * 否则新建长度 end-start 的 Int16Array。返回 out。
     */
    function renderRange(start, end, out, outOffset) {
      if (!isNonNegInt(start) || !isNonNegInt(end) || start > end) {
        throw new ReturnError('range', '区间必须满足 0 <= start <= end');
      }
      if (end > model.frames) throw new ReturnError('range', '区间右端超出 frames=' + model.frames);
      const len = end - start;
      const dst = out || new Int16Array(len);
      const off = outOffset || 0;
      if (dst.length < off + len) throw new ReturnError('buffer', '输出缓冲长度不足');
      for (let j = 0; j < len; j++) {
        const n = start + j;
        let acc = 0;
        for (let c = 0; c < channels.length; c++) {
          const ch = channels[c];
          const g = gainFor(ch, n);
          const idx = n - ch.delay;
          const smp = idx >= 0 && idx < ch.srcLen ? ch.samples[idx] : 0;
          acc += smp * g;
        }
        dst[off + j] = clampInt16(roundDiv256HalfAway(acc));
      }
      return dst;
    }

    // 游标初值 -1；首次 gainFor 会按当前绝对帧二分定位，之后随帧推进，
    // 因此从任意中段开始渲染（或分块渲染）都与整段渲染切片一致。
    for (const ch of channels) ch.cursor = -1;
    return { returnId, channels, renderRange };
  }

  /** 同步渲染返送的 [start,end)（默认整段），返回 Int16Array。 */
  function renderReturn(model, returnId, start, end) {
    const a = start === undefined ? 0 : start;
    const b = end === undefined ? model.frames : end;
    return createReturnRenderer(model, returnId).renderRange(a, b);
  }

  /**
   * 分块异步渲染，避免 60s / 24 路时阻塞 UI；每块之间让出事件循环并回报进度。
   * onProgress(0..1)。
   */
  async function renderReturnChunked(model, returnId, start, end, opts) {
    const a = start === undefined ? 0 : start;
    const b = end === undefined ? model.frames : end;
    const options = opts || {};
    const chunkFrames = options.chunkFrames || 240000; // 5 秒一块
    const onProgress = options.onProgress || null;
    const session = createReturnRenderer(model, returnId);
    const out = new Int16Array(b - a);
    for (let cStart = a; cStart < b; cStart += chunkFrames) {
      const cEnd = Math.min(b, cStart + chunkFrames);
      session.renderRange(cStart, cEnd, out, cStart - a);
      if (onProgress) onProgress((cEnd - a) / (b - a));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return out;
  }

  /** 同步导出某路发送在 [start,end) 的 Q8 增益曲线（Int16Array；游标推进，O(帧数+段数)）。 */
  function gainCurve(model, sendId, start, end) {
    const send = model.sendById.get(sendId);
    if (!send) throw new ReturnError('send-id', '未知发送: ' + sendId);
    const a = start === undefined ? 0 : start;
    const b = end === undefined ? model.frames : end;
    if (!isNonNegInt(a) || !isNonNegInt(b) || a > b || b > model.frames) {
      throw new ReturnError('range', '增益曲线区间非法');
    }
    const segs = send.automation;
    const out = new Int16Array(b - a);
    let ci = -1;
    for (let j = 0; j < b - a; j++) {
      const n = a + j;
      if (ci < 0) ci = segmentIndexAt(segs, n);
      while (ci + 1 < segs.length && segs[ci + 1].s <= n) ci++;
      const seg = ci >= 0 ? segs[ci] : null;
      let g;
      if (!seg) g = send.initialGain;
      else if (seg.L === 0) g = seg.t;
      else {
        const k = n - seg.s;
        g = k >= seg.L ? seg.t : seg.g + Math.floor(((seg.t - seg.g) * k) / seg.L);
      }
      out[j] = g;
    }
    return out;
  }

  /**
   * 区间一致性自检：对每个（或指定）返送，比较若干子区间直接渲染结果与整段切片。
   */
  function parityCheck(model, returnIds, intervals) {
    const ids = returnIds && returnIds.length ? returnIds : model.returns.map((r) => r.id);
    const defaultIntervals = () => {
      const f = model.frames;
      const mid = Math.floor(f / 2);
      const list = [
        [0, 1],
        [0, Math.min(f, 48000)],
        [Math.max(0, mid - 17), Math.min(f, mid + 999)],
        [Math.floor(f * 0.37), Math.min(f, Math.floor(f * 0.37) + 12345)],
        [Math.max(0, f - 4096), f],
      ];
      return list.filter(([a, b]) => a < b && b <= f);
    };
    const results = [];
    for (const id of ids) {
      const full = renderReturn(model, id, 0, model.frames);
      const ivs = intervals || defaultIntervals();
      for (const [a, b] of ivs) {
        const part = renderReturn(model, id, a, b);
        let ok = part.length === b - a;
        let firstDiff = -1;
        if (ok) {
          for (let i = 0; i < part.length; i++) {
            if (part[i] !== full[a + i]) { ok = false; firstDiff = i; break; }
          }
        }
        results.push({ returnId: id, start: a, end: b, ok, firstDiff });
      }
    }
    return { ok: results.every((r) => r.ok), results };
  }

  /* ---------------- 最小 ZIP 读取（用于直接加载 return-mix-cases.zip） ---------------- */

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new ReturnError('zip-deflate', '当前环境不支持 DecompressionStream，无法解压 ZIP，请改用解压后的文件夹');
    }
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  /**
   * 解析 ZIP（store/deflate），找出其中的 case.json 及其同目录 WAV，
   * 返回可直接交给 compileCase 的 pack。支持包内带一层目录（如 case1/case.json）。
   */
  async function loadZipPackage(input) {
    const u8 = toUint8(input);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    // 定位 EOCD（签名 0x06054b50，从尾部最多 65557 字节内搜索）
    let eocd = -1;
    const tailStart = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= tailStart; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new ReturnError('zip-eocd', 'ZIP 中找不到中央目录结束记录');
    const total = dv.getUint16(eocd + 10, true);
    let cdOff = dv.getUint32(eocd + 16, true);
    const entries = [];
    let p = cdOff;
    for (let i = 0; i < total; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new ReturnError('zip-cd', 'ZIP 中央目录结构损坏 @' + p);
      const method = dv.getUint16(p + 10, true);
      const compSize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const localOff = dv.getUint32(p + 42, true);
      const name = readAscii(dv, p + 46, nameLen);
      entries.push({ name, method, compSize, localOff });
      p += 46 + nameLen + extraLen + commentLen;
    }
    // 读取每个条目数据
    const dataByName = new Map();
    for (const e of entries) {
      const lh = e.localOff;
      if (dv.getUint32(lh, true) !== 0x04034b50) throw new ReturnError('zip-local', 'ZIP 本地文件头损坏: ' + e.name);
      const lNameLen = dv.getUint16(lh + 26, true);
      const lExtraLen = dv.getUint16(lh + 28, true);
      const dataOff = lh + 30 + lNameLen + lExtraLen;
      const raw = u8.subarray(dataOff, dataOff + e.compSize);
      let data;
      if (e.method === 0) data = raw;
      else if (e.method === 8) data = await inflateRaw(raw);
      else throw new ReturnError('zip-method', '不支持的 ZIP 压缩方式 ' + e.method + '（' + e.name + '）');
      dataByName.set(e.name.replace(/\\/g, '/'), data);
    }
    // 找 case.json（优先路径最浅的）
    const caseEntries = [...dataByName.keys()].filter((n) => /(^|\/)case\.json$/.test(n)).sort((a, b) => a.length - b.length);
    if (caseEntries.length === 0) throw new ReturnError('zip-case', 'ZIP 内未找到 case.json');
    const casePath = caseEntries[0];
    const dir = casePath.includes('/') ? casePath.slice(0, casePath.lastIndexOf('/') + 1) : '';
    let json;
    try {
      json = JSON.parse(new TextDecoder('utf-8').decode(dataByName.get(casePath)));
    } catch (err) {
      throw new ReturnError('zip-json', 'ZIP 内 case.json 解析失败: ' + err.message);
    }
    const files = {};
    for (const [name, data] of dataByName) {
      if (name.toLowerCase().endsWith('.wav') && (dir === '' || name.startsWith(dir))) {
        files[name.split('/').pop()] = data;
      }
    }
    return { json, files, sourceLabel: 'zip:' + casePath };
  }

  /** 把 base64 字符串解码为 Uint8Array（内置案件数据用）。 */
  function base64ToBytes(b64) {
    const bin = (typeof atob === 'function') ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    return out;
  }

  return {
    SAMPLE_RATE, Q, GAIN_MIN, GAIN_MAX, MAX_SECONDS, MAX_FRAMES,
    MAX_SOURCES, MAX_SENDS, MAX_RETURNS, PCM_MIN, PCM_MAX,
    ReturnError,
    isInt, isNonNegInt, clampInt16, roundDiv256HalfAway,
    parseWavPcm16, encodeWavPcm16,
    gainAtSegments, segmentIndexAt, activeSegmentAt,
    compileCase, sourceSampleAt, sendGainAt, gainCurve, inspectFrame,
    createReturnRenderer, renderReturn, renderReturnChunked, parityCheck,
    loadZipPackage, base64ToBytes,
  };
});
