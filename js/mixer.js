/*!
 * ReturnMix — mix-minus-return-desk engine.
 *
 * 严格按 samples/return-mix-cases/rules.txt 的整数口径实现：
 *   - 源轨输出帧 n 取源帧 n-delay，轨外补 0（delay 可为负）
 *   - Q8 有符号增益（256 = 原音量，范围 -512..512）
 *   - L>0 渐变：s 帧取旧增益 g；s+k 帧取 g + floor((target-g)*k/L)；s+L 达目标
 *   - L=0：s 帧直接取 target
 *   - 同 (send, frame) 只保留文件中最后一条；新渐变从旧曲线在该帧的精确值接续
 *   - 每个返送按源编号排除全部同源发送；整数乘积求和，只除一次 256，
 *     半格远离零取整，最后钳到 -32768..32767
 *
 * UMD：浏览器中挂到 window.ReturnMix；Node 中 module.exports。
 * 纯函数式核心，不碰 DOM / Audio，可被 Playwright 与 node:test 直接复用。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReturnMix = factory();
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var Q = 256;
  var INT16_MIN = -32768;
  var INT16_MAX = 32767;
  var SAMPLE_RATE = 48000;
  var MAX_FRAMES = 60 * SAMPLE_RATE; // 2,880,000

  // ---------------------------------------------------------------- 基础整数

  function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }

  /** 数学 floor(a / b)，要求 b > 0；a、b 均为安全范围内整数。 */
  function floorDivInt(a, b) {
    var q = Math.trunc(a / b);
    var rem = a - q * b;
    if (rem !== 0 && a < 0) return q - 1; // 向 -∞ 取整
    return q;
  }

  /** 整数 acc / 256，四舍五入到最近整数，恰好半格时远离零。 */
  function roundHalfAwayDiv256(acc) {
    if (acc >= 0) return Math.floor((acc + Q / 2) / Q);
    return -Math.floor((-acc + Q / 2) / Q);
  }

  function clampI16(v) {
    return v < INT16_MIN ? INT16_MIN : (v > INT16_MAX ? INT16_MAX : v);
  }

  function ascii(u8, offset, len) {
    var s = '';
    for (var i = 0; i < len; i++) s += String.fromCharCode(u8[offset + i]);
    return s;
  }

  function writeAscii(dv, offset, text) {
    for (var i = 0; i < text.length; i++) dv.setUint8(offset + i, text.charCodeAt(i));
  }

  function toUint8(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (Buffer && Buffer.isBuffer(input)) return new Uint8Array(input.buffer, input.byteOffset, input.length);
    if (input && input.buffer instanceof ArrayBuffer) return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    throw new Error('需要 Uint8Array / ArrayBuffer / Buffer 形式的 WAV 字节');
  }

  // ---------------------------------------------------------------- WAV 读写

  /** 解析 48kHz 单声道 PCM16 WAV，返回 { sampleRate, samples: Int16Array }。 */
  function parseWavPcm16(input) {
    var u8 = toUint8(input);
    if (u8.length < 44 || ascii(u8, 0, 4) !== 'RIFF' || ascii(u8, 8, 4) !== 'WAVE') {
      throw new Error('不是有效的 RIFF/WAVE 文件');
    }
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var offset = 12;
    var fmt = null, dataOffset = -1, dataSize = 0;
    while (offset + 8 <= u8.length) {
      var id = ascii(u8, offset, 4);
      var size = dv.getUint32(offset + 4, true);
      var body = offset + 8;
      if (id === 'fmt ') {
        fmt = {
          format: dv.getUint16(body, true),
          channels: dv.getUint16(body + 2, true),
          rate: dv.getUint32(body + 4, true),
          bits: dv.getUint16(body + 14, true)
        };
      } else if (id === 'data') {
        dataOffset = body;
        dataSize = size;
      }
      offset = body + size + (size & 1); // chunk 按偶数字节对齐
      if (size === 0) break;
    }
    if (!fmt || dataOffset < 0) throw new Error('WAV 中缺少 fmt / data 块');
    if (fmt.format !== 1) throw new Error('仅支持未压缩 PCM WAV（audioFormat=' + fmt.format + '）');
    if (fmt.channels !== 1 || fmt.bits !== 16 || fmt.rate !== SAMPLE_RATE) {
      throw new Error('仅支持 48kHz 单声道 PCM16（实际 channels=' + fmt.channels +
        ' bits=' + fmt.bits + ' rate=' + fmt.rate + '）');
    }
    var available = Math.floor((u8.length - dataOffset) / 2);
    var count = Math.min(Math.floor(dataSize / 2), available);
    var samples = new Int16Array(count);
    for (var i = 0; i < count; i++) samples[i] = dv.getInt16(dataOffset + i * 2, true);
    return { sampleRate: fmt.rate, samples: samples };
  }

  /** 把 Int16/数字样本编码为 48kHz 单声道 PCM16 WAV 的 ArrayBuffer（44 字节头）。 */
  function encodeWavPcm16(samples, sampleRate) {
    sampleRate = sampleRate || SAMPLE_RATE;
    var n = samples.length;
    var buffer = new ArrayBuffer(44 + n * 2);
    var dv = new DataView(buffer);
    writeAscii(dv, 0, 'RIFF');
    dv.setUint32(4, 36 + n * 2, true);
    writeAscii(dv, 8, 'WAVE');
    writeAscii(dv, 12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);          // PCM
    dv.setUint16(22, 1, true);          // mono
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * 2, true); // byte rate
    dv.setUint16(32, 2, true);          // block align
    dv.setUint16(34, 16, true);        // bits
    writeAscii(dv, 36, 'data');
    dv.setUint32(40, n * 2, true);
    var out = new Int16Array(buffer, 44);
    for (var i = 0; i < n; i++) out[i] = clampI16(samples[i] | 0);
    return buffer;
  }

  // ---------------------------------------------------------------- 口径校验

  function validateSpec(spec) {
    if (!spec || typeof spec !== 'object') throw new Error('case.json 不是对象');
    if (!isInt(spec.frames) || spec.frames <= 0) throw new Error('frames 必须是正整数');
    if (spec.frames > MAX_FRAMES) throw new Error('frames 超过 60 秒上限（2,880,000）');
    if (!Array.isArray(spec.sources) || spec.sources.length === 0) throw new Error('至少需要一条源轨');
    if (spec.sources.length > 8) throw new Error('源轨最多 8 条');
    if (!Array.isArray(spec.sends) || spec.sends.length === 0) throw new Error('至少需要一路发送');
    if (spec.sends.length > 24) throw new Error('发送最多 24 路');
    if (!Array.isArray(spec.returns) || spec.returns.length === 0) throw new Error('至少需要一个返送');
    if (spec.returns.length > 8) throw new Error('返送最多 8 个');
    if (spec.events !== undefined && !Array.isArray(spec.events)) throw new Error('events 必须是数组');

    var sourceIds = new Set();
    spec.sources.forEach(function (s, i) {
      if (!s || typeof s.id !== 'string' || !s.id) throw new Error('sources[' + i + '].id 必须是非空字符串');
      if (sourceIds.has(s.id)) throw new Error('源编号重复：' + s.id);
      sourceIds.add(s.id);
      if (typeof s.file !== 'string' || !s.file) throw new Error('源 ' + s.id + ' 缺少 file');
      if (!isInt(s.delay)) throw new Error('源 ' + s.id + ' 的 delay 必须是整数帧（可为负）');
    });

    var sendIds = new Set();
    spec.sends.forEach(function (s, i) {
      if (!s || typeof s.id !== 'string' || !s.id) throw new Error('sends[' + i + '].id 必须是非空字符串');
      if (sendIds.has(s.id)) throw new Error('发送编号重复：' + s.id);
      sendIds.add(s.id);
      if (!sourceIds.has(s.source)) throw new Error('发送 ' + s.id + ' 引用了不存在的源：' + s.source);
      if (!isInt(s.gain) || s.gain < -512 || s.gain > 512) throw new Error('发送 ' + s.id + ' 的 gain 必须是 -512..512 的 Q8 整数');
    });

    var returnIds = new Set();
    spec.returns.forEach(function (r, i) {
      if (!r || typeof r.id !== 'string' || !r.id) throw new Error('returns[' + i + '].id 必须是非空字符串');
      if (returnIds.has(r.id)) throw new Error('返送编号重复：' + r.id);
      returnIds.add(r.id);
      var omit = r.omit === undefined ? [] : r.omit;
      if (!Array.isArray(omit)) throw new Error('返送 ' + r.id + ' 的 omit 必须是数组');
      omit.forEach(function (sid) {
        if (!sourceIds.has(sid)) throw new Error('返送 ' + r.id + ' 的 omit 引用了不存在的源编号：' + sid);
      });
    });

    (spec.events || []).forEach(function (e, i) {
      if (!e || typeof e !== 'object') throw new Error('events[' + i + '] 不是对象');
      if (!sendIds.has(e.send)) throw new Error('events[' + i + '] 引用了不存在的发送：' + e.send);
      if (!isInt(e.frame) || e.frame < 0) throw new Error('events[' + i + '].frame 必须是非负整数帧');
      if (!isInt(e.target) || e.target < -512 || e.target > 512) throw new Error('events[' + i + '].target 必须是 -512..512 的 Q8 整数');
      if (!isInt(e.length) || e.length < 0) throw new Error('events[' + i + '].length 必须是非负整数帧');
    });
  }

  // ---------------------------------------------------------------- 增益曲线

  /**
   * 构建某一路发送的有效分段。
   * 同帧多条：按文件遍历顺序覆盖，最终保留文件中最后一条。
   * 分段按起帧排序；后一段 g0 取前一段曲线在其起帧的精确值（补齐旧渐变）。
   */
  function buildCurve(initialGain, events) {
    var lastByFrame = new Map();
    events.forEach(function (ev) { lastByFrame.set(ev.frame, ev); }); // 后写覆盖 => 末条
    var frames = Array.from(lastByFrame.keys()).sort(function (a, b) { return a - b; });
    var segments = [];
    frames.forEach(function (f) {
      var ev = lastByFrame.get(f);
      var s = ev.frame;
      var target = ev.target;
      var L = ev.length;
      var g0;
      if (segments.length > 0) {
        var p = segments[segments.length - 1];
        var k = s - p.s;
        if (p.L === 0 || k >= p.L) {
          g0 = p.target; // 旧瞬切或渐变已到目标并保持
        } else {
          g0 = p.g0 + floorDivInt((p.target - p.g0) * k, p.L);
        }
      } else {
        g0 = initialGain;
      }
      segments.push({ s: s, L: L, g0: g0, target: target });
    });
    return { initial: initialGain, segments: segments };
  }

  /** 任意帧 n 的发送增益（Q8 整数），二分查找。 */
  function gainAt(curve, n) {
    var segs = curve.segments;
    if (segs.length === 0 || n < segs[0].s) return curve.initial;
    var lo = 0, hi = segs.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (segs[mid].s <= n) lo = mid + 1; else hi = mid;
    }
    var seg = segs[lo - 1];
    if (seg.L === 0) return seg.target;
    var k = n - seg.s;
    if (k >= seg.L) return seg.target;
    return seg.g0 + floorDivInt((seg.target - seg.g0) * k, seg.L);
  }

  /** 顺序扫描区间时的增益游标（O(区间帧数 + 分段数)）。 */
  function makeWalker(curve, startN) {
    var segIdx = -1;
    var segs = curve.segments;
    while (segIdx + 1 < segs.length && segs[segIdx + 1].s <= startN) segIdx++;
    return {
      valueAt: function (n) {
        while (segIdx + 1 < segs.length && segs[segIdx + 1].s <= n) segIdx++;
        if (segIdx < 0) return curve.initial;
        var seg = segs[segIdx];
        if (seg.L === 0) return seg.target;
        var k = n - seg.s;
        if (k >= seg.L) return seg.target;
        return seg.g0 + floorDivInt((seg.target - seg.g0) * k, seg.L);
      }
    };
  }

  // ---------------------------------------------------------------- 案例装配

  /**
   * 用已解码的源样本装配调音台。
   * @param {object} spec case.json 对象
   * @param {Object<string, Int16Array>} sourceSamples 以源 id 为键的 PCM16 样本
   */
  function createDesk(spec, sourceSamples) {
    validateSpec(spec);
    sourceSamples = sourceSamples || {};

    var sources = new Map();
    spec.sources.forEach(function (s) {
      var samples = sourceSamples[s.id];
      if (!samples) throw new Error('缺少源轨 ' + s.id + ' 的 PCM 样本数据');
      if (!(samples instanceof Int16Array)) samples = Int16Array.from(samples);
      sources.set(s.id, { id: s.id, file: s.file, delay: s.delay, samples: samples });
    });

    var sends = spec.sends.map(function (s) {
      return { id: s.id, source: s.source, gain: s.gain };
    });

    var returns = spec.returns.map(function (r) {
      var omit = (r.omit || []).slice();
      return { id: r.id, omit: omit, omitSet: new Set(omit) };
    });

    var eventsBySend = new Map();
    sends.forEach(function (s) { eventsBySend.set(s.id, []); });
    (spec.events || []).forEach(function (ev, i) {
      eventsBySend.get(ev.send).push({ frame: ev.frame, target: ev.target, length: ev.length, fileIndex: i });
    });

    var curves = new Map();
    var annotations = [];
    sends.forEach(function (s) {
      var evs = eventsBySend.get(s.id);
      var curve = buildCurve(s.gain, evs);
      curves.set(s.id, curve);
      // 文件级标注：同帧末条判定 + 对应有效分段
      var lastIndexByKey = new Map();
      evs.forEach(function (ev) { lastIndexByKey.set(ev.frame, ev.fileIndex); });
      var segByFrame = new Map(curve.segments.map(function (seg) { return [seg.s, seg]; }));
      evs.forEach(function (ev) {
        var kept = lastIndexByKey.get(ev.frame) === ev.fileIndex;
        var seg = segByFrame.get(ev.frame) || null;
        annotations.push({
          fileIndex: ev.fileIndex, send: s.id, frame: ev.frame,
          target: ev.target, length: ev.length, kept: kept,
          segment: seg ? { s: seg.s, L: seg.L, g0: seg.g0, target: seg.target } : null
        });
      });
    });
    annotations.sort(function (a, b) { return a.fileIndex - b.fileIndex; });

    function getReturn(returnId) {
      var r = returns.find(function (x) { return x.id === returnId; });
      if (!r) throw new Error('未知返送编号：' + returnId);
      return r;
    }

    function checkRange(start, end) {
      var a = start === undefined ? 0 : start;
      var b = end === undefined ? spec.frames : end;
      if (!isInt(a) || !isInt(b)) throw new Error('区间帧必须是整数');
      if (a < 0 || b > spec.frames || a > b) {
        throw new Error('导出/渲染区间越界：要求 0 ≤ start ≤ end ≤ ' + spec.frames +
          '，收到 [' + a + ',' + b + ')');
      }
      return [a, b];
    }

    /** 源轨在输出帧 n 取到的样本（含映射下标与越界标记）。 */
    function sourceSampleAt(sourceId, n) {
      var src = sources.get(sourceId);
      if (!src) throw new Error('未知源编号：' + sourceId);
      var idx = n - src.delay;
      var oob = idx < 0 || idx >= src.samples.length;
      return { sample: oob ? 0 : src.samples[idx], sourceIndex: idx, outOfRange: oob };
    }

    /**
     * 渲染某个返送的半开区间 [start, end)，返回 Int16Array（已舍入+限幅）。
     * 该函数是全局帧曲线的纯区间求值，因此 renderRange(r,a,b) 与
     * renderRange(r,0,frames).slice(a,b) 逐位相同。
     */
    function renderRange(returnId, start, end) {
      var ret = getReturn(returnId);
      var range = checkRange(start, end);
      var a = range[0], b = range[1];
      var out = new Int16Array(b - a);
      var included = sends.filter(function (s) { return !ret.omitSet.has(s.source); });
      var walkers = included.map(function (s) {
        return { send: s, walk: makeWalker(curves.get(s.id), a) };
      });
      for (var n = a; n < b; n++) {
        var acc = 0;
        for (var wi = 0; wi < walkers.length; wi++) {
          var w = walkers[wi];
          var g = w.walk.valueAt(n);
          var src = sources.get(w.send.source);
          var idx = n - src.delay;
          var x = (idx >= 0 && idx < src.samples.length) ? src.samples[idx] : 0;
          acc += g * x;
        }
        out[n - a] = clampI16(roundHalfAwayDiv256(acc));
      }
      return out;
    }

    function renderAll(returnId) { return renderRange(returnId, 0, spec.frames); }

    /** 渲染区间并编码为 48kHz 单声道 PCM16 WAV ArrayBuffer。 */
    function renderWav(returnId, start, end) {
      return encodeWavPcm16(renderRange(returnId, start, end), SAMPLE_RATE);
    }

    /** 任意帧的完整审计：源取样、各路增益/乘积、每个返送的累加与结果。 */
    function frameAudit(n) {
      if (!isInt(n) || n < 0 || n >= spec.frames) {
        throw new Error('帧号越界：' + n + '（有效 0..' + (spec.frames - 1) + '）');
      }
      var sourceRows = spec.sources.map(function (s) {
        var r = sourceSampleAt(s.id, n);
        return { id: s.id, delay: s.delay, sourceIndex: r.sourceIndex, sample: r.sample, outOfRange: r.outOfRange };
      });
      var sendRows = sends.map(function (s) {
        var g = gainAt(curves.get(s.id), n);
        var r = sourceSampleAt(s.source, n);
        return {
          id: s.id, source: s.source, gain: g,
          sourceIndex: r.sourceIndex, sample: r.sample, outOfRange: r.outOfRange,
          product: g * r.sample
        };
      });
      var returnRows = returns.map(function (r) {
        var includedSends = [], excludedSends = [], acc = 0;
        sendRows.forEach(function (row) {
          if (r.omitSet.has(row.source)) excludedSends.push(row.id);
          else { includedSends.push(row.id); acc += row.product; }
        });
        var rounded = roundHalfAwayDiv256(acc);
        var output = clampI16(rounded);
        return {
          id: r.id, omit: r.omit.slice(),
          includedSends: includedSends, excludedSends: excludedSends,
          acc: acc, rounded: rounded, output: output, clipped: output !== rounded
        };
      });
      return { frame: n, sources: sourceRows, sends: sendRows, returns: returnRows };
    }

    return {
      spec: spec,
      frames: spec.frames,
      sources: Array.from(sources.values()),
      sends: sends,
      returns: returns,
      curves: curves,
      annotations: annotations,
      sourceSampleAt: sourceSampleAt,
      gainAt: function (sendId, n) {
        if (!curves.has(sendId)) throw new Error('未知发送编号：' + sendId);
        return gainAt(curves.get(sendId), n);
      },
      frameAudit: frameAudit,
      renderRange: renderRange,
      renderAll: renderAll,
      renderWav: renderWav,
      getReturn: getReturn
    };
  }

  /**
   * 从 case.json 对象 + 文件名→WAV 字节 的映射装配（包内约定：WAV 与 case.json 同目录）。
   * files 的键可以是 "host.wav" 或任意路径前缀；按 basename 匹配。
   */
  function loadPackage(spec, files) {
    files = files || {};
    var byBase = new Map();
    Object.keys(files).forEach(function (name) {
      var base = name.split('/').pop().split('\\').pop();
      byBase.set(base, files[name]);
    });
    var sourceSamples = {};
    (spec.sources || []).forEach(function (s) {
      var bytes = byBase.get(s.file) || files[s.file];
      if (!bytes) throw new Error('包内缺少源文件：' + s.file);
      sourceSamples[s.id] = parseWavPcm16(bytes).samples;
    });
    return createDesk(spec, sourceSamples);
  }

  // ---------------------------------------------------------------- 验收自检

  function arrEq(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /**
   * 运行题面五条验收点对应的合成用例（与 tests/engine.test.cjs 同源口径）。
   * 返回 { ok, results:[{name,ok,detail}] }，浏览器「自检」按钮与 Node 测试共用。
   */
  function runAcceptanceSelfCheck() {
    var results = [];
    function check(name, ok, detail) { results.push({ name: name, ok: !!ok, detail: detail === undefined ? null : detail }); }

    // AP1：两轨相同 5 帧 [4,8,12,16,20]，原音量发送，延时 +2 / -2，渲染 7 帧
    (function () {
      var vals = [4, 8, 12, 16, 20];
      var spec = {
        frames: 7,
        sources: [
          { id: 'a', file: 'a.wav', delay: 2 },
          { id: 'b', file: 'b.wav', delay: -2 }
        ],
        sends: [
          { id: 'sa', source: 'a', gain: 256 },
          { id: 'sb', source: 'b', gain: 256 }
        ],
        returns: [{ id: 'r', omit: [] }],
        events: []
      };
      var desk = createDesk(spec, { a: Int16Array.from(vals), b: Int16Array.from(vals) });
      var got = Array.from(desk.renderRange('r', 0, 7));
      var want = [12, 16, 24, 8, 12, 16, 20];
      var a0 = desk.frameAudit(0).sources;
      check('AP1 整数延时取样、轨外补零 → 12,16,24,8,12,16,20', arrEq(got, want), { got: got, want: want });
      check('AP1 帧0：+2 路轨外、-2 路取源帧2=12',
        a0[0].sourceIndex === -2 && a0[0].sample === 0 && a0[0].outOfRange === true &&
        a0[1].sourceIndex === 2 && a0[1].sample === 12 && a0[1].outOfRange === false,
        a0.map(function (s) { return { id: s.id, idx: s.sourceIndex, sample: s.sample, oob: s.outOfRange }; }));
    })();

    // AP2 + AP4：同帧末条、渐变接续、负向 floor、区间等价、排除同源耳返
    (function () {
      var N = 10;
      var spec = {
        frames: N,
        sources: [{ id: 'v', file: 'v.wav', delay: 0 }],
        sends: [{ id: 'm', source: 'v', gain: 256 }],
        returns: [
          { id: 'r', omit: [] },
          { id: 'mute', omit: ['v'] }
        ],
        events: [
          { frame: 5, send: 'm', target: 400, length: 0 },   // 同帧较早：被末条覆盖
          { frame: 2, send: 'm', target: -256, length: 8 },  // 8 帧渐变
          { frame: 5, send: 'm', target: -64, length: 4 }     // 同帧末条：4 帧渐变
        ]
      };
      var desk = createDesk(spec, { v: new Int16Array(N).fill(256) });
      var gains = [5, 6, 7, 8, 9].map(function (n) { return desk.gainAt('m', n); });
      check('AP2 同帧取末条且新渐变从旧值接续 → 帧5..9 增益 64,32,0,-32,-64',
        arrEq(gains, [64, 32, 0, -32, -64]), { gains: gains });

      var part = Array.from(desk.renderRange('r', 6, 10));
      check('AP4 区间 [6,10) 样本 = 32,0,-32,-64（试听与导出同路径）',
        arrEq(part, [32, 0, -32, -64]), { part: part });
      var fullSlice = Array.from(desk.renderAll('r')).slice(6, 10);
      check('AP4 区间渲染与整段渲染后裁切逐位相同', arrEq(part, fullSlice), { part: part, fullSlice: fullSlice });
      var mute = Array.from(desk.renderRange('mute', 6, 10));
      check('AP4 切到排除该物理源的耳返，[6,10) 全 0', arrEq(mute, [0, 0, 0, 0]), { mute: mute });

      var spec2 = {
        frames: 4,
        sources: [{ id: 'z', file: 'z.wav', delay: 0 }],
        sends: [{ id: 'zm', source: 'z', gain: 0 }],
        returns: [{ id: 'r2', omit: [] }],
        events: [{ frame: 0, send: 'zm', target: -1, length: 3 }]
      };
      var d2 = createDesk(spec2, { z: new Int16Array(4) });
      var g2 = [0, 1, 2, 3].map(function (n) { return d2.gainAt('zm', n); });
      check('AP2b 从增益0用3帧渐变到-1：第1帧 floor(-1/3) = -1', arrEq(g2, [0, -1, -1, -1]), { gains: g2 });
    })();

    // AP3：mix-minus 排除全部同源发送；单次求和/舍入/限幅；半格远离零
    (function () {
      var specA = {
        frames: 1,
        sources: [
          { id: 'host', file: 'h.wav', delay: 0 },
          { id: 'guest', file: 'g.wav', delay: 0 }
        ],
        sends: [
          { id: 'h1', source: 'host', gain: 256 },
          { id: 'h2', source: 'host', gain: 256 },
          { id: 'g1', source: 'guest', gain: 256 }
        ],
        returns: [
          { id: 'program', omit: [] },
          { id: 'hostEar', omit: ['host'] }
        ],
        events: []
      };
      var dA = createDesk(specA, { host: Int16Array.of(20000), guest: Int16Array.of(10000) });
      var prog = dA.renderRange('program', 0, 1)[0];
      var hostEar = dA.renderRange('hostEar', 0, 1)[0];
      check('AP3 节目总线：host 双发送+guest → 舍入后 50000 钳为 32767', prog === 32767, { output: prog });
      check('AP3 主持耳返排除 host 全部同源发送 → 10000', hostEar === 10000, { output: hostEar });

      var specB = {
        frames: 1,
        sources: [{ id: 'x', file: 'x.wav', delay: 0 }],
        sends: [
          { id: 't1', source: 'x', gain: 128 },
          { id: 't2', source: 'x', gain: 128 },
          { id: 't3', source: 'x', gain: 128 }
        ],
        returns: [{ id: 'r', omit: [] }],
        events: []
      };
      var dm = createDesk(specB, { x: Int16Array.of(-1) });
      var dp = createDesk(specB, { x: Int16Array.of(1) });
      var om = dm.renderRange('r', 0, 1)[0];
      var op = dp.renderRange('r', 0, 1)[0];
      check('AP3 同一源三个 128 发送：码值 -1 → -2（-1.5 半格远离零）', om === -2, { output: om });
      check('AP3 同一源三个 128 发送：码值 +1 → 2（+1.5 半格远离零）', op === 2, { output: op });
    })();

    // AP5：60 秒恒定 256 源 + 20000 条瞬切（帧 = 144*i，偶 +256 / 奇 -256），导出末 145 帧
    (function () {
      var FR = MAX_FRAMES;
      var src = new Int16Array(FR).fill(256);
      var events = new Array(20000);
      for (var i = 0; i < 20000; i++) {
        events[i] = { frame: 144 * i, send: 'big', target: (i % 2 === 0) ? 256 : -256, length: 0 };
      }
      var spec = {
        frames: FR,
        sources: [{ id: 's', file: 's.wav', delay: 0 }],
        sends: [{ id: 'big', source: 's', gain: 256 }],
        returns: [{ id: 'r', omit: [] }],
        events: events
      };
      var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var desk = createDesk(spec, { s: src });
      var t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var a = FR - 145;
      var out = Array.from(desk.renderRange('r', a, FR));
      var rest = out.slice(1);
      var restOk = rest.length === 144 && rest.every(function (v) { return v === -256; });
      var wav = desk.renderWav('r', a, FR);
      var dv = new DataView(wav);
      var wavOk = wav.byteLength === 44 + 145 * 2 &&
        ascii(new Uint8Array(wav), 0, 4) === 'RIFF' &&
        ascii(new Uint8Array(wav), 8, 4) === 'WAVE' &&
        dv.getUint16(20, true) === 1 && dv.getUint16(22, true) === 1 &&
        dv.getUint32(24, true) === 48000 && dv.getUint16(34, true) === 16 &&
        dv.getUint32(40, true) === 145 * 2;
      check('AP5 末145帧：首帧256，其余144帧-256（2万改动/60秒）',
        out.length === 145 && out[0] === 256 && restOk,
        { first: out[0], restLength: rest.length, restUnique: Array.from(new Set(rest)), compileRenderMs: Math.round(t1 - t0) });
      check('AP5 导出格式 = 48kHz 单声道 PCM16', wavOk, { bytes: wav.byteLength });
    })();

    var ok = results.every(function (r) { return r.ok; });
    return { ok: ok, results: results };
  }

  return {
    Q: Q,
    SAMPLE_RATE: SAMPLE_RATE,
    MAX_FRAMES: MAX_FRAMES,
    roundHalfAwayDiv256: roundHalfAwayDiv256,
    clampI16: clampI16,
    floorDivInt: floorDivInt,
    parseWavPcm16: parseWavPcm16,
    encodeWavPcm16: encodeWavPcm16,
    validateSpec: validateSpec,
    buildCurve: buildCurve,
    gainAt: gainAt,
    createDesk: createDesk,
    loadPackage: loadPackage,
    runAcceptanceSelfCheck: runAcceptanceSelfCheck
  };
});
