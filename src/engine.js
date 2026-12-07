/*
 * 多话筒优先级自动混音引擎 —— 纯整数规则实现（无 DOM 依赖，可在 Node/浏览器运行）
 *
 * 规则来源：routing.json「约定」
 *  - 每路同长 48kHz 单声道 PCM16，初始全关闭、增益 0
 *  - 块能量 = 块内平方和 / 实有帧数（整数）
 *  - 高区 ms >= high²；低区 ms < low²；中区；条件不满足连续计数归零
 *  - 连续两块高区开门，连续两块低区关门
 *  - 开路按 priority 降序、平方平均降序、通道号升序选唯一发言席
 *  - Q15 满增益 32768；切席从上一帧实际增益 g0 起淡
 *  - 淡化第 k 帧：g0 + round((目标-g0)*k/F)，半值远离零
 *  - 同席不重启淡化；混音乘加后除 32768、舍入（半值远离零）、限幅
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MixerEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var GAIN_MAX = 32768;

  /* 有符号整数除法，四舍五入、半值远离零（b 必须为正） */
  function divRound(a, b) {
    var q = Math.trunc(a / b);
    var r = a - q * b;
    if (r !== 0 && 2 * Math.abs(r) >= b) q += r > 0 ? 1 : -1;
    return q;
  }

  function clampInt16(v) {
    if (v > 32767) return 32767;
    if (v < -32768) return -32768;
    return v;
  }

  /* ---------- WAV 解析 / 编码 ---------- */

  function parseWav(buffer) {
    var bytes = new Uint8Array(buffer);
    if (bytes.length < 44 || readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') {
      throw new Error('不是 WAVE 文件');
    }
    var pos = 12;
    var fmt = null;
    var dataBytes = null;
    while (pos + 8 <= bytes.length) {
      var id = readAscii(bytes, pos, 4);
      var size = readU32(bytes, pos + 4);
      var bodyStart = pos + 8;
      if (bodyStart + size > bytes.length) throw new Error('WAV 块长度越界: ' + id);
      if (id === 'fmt ') {
        fmt = {
          tag: readU16(bytes, bodyStart),
          channels: readU16(bytes, bodyStart + 2),
          sampleRate: readU32(bytes, bodyStart + 4),
          bitsPerSample: readU16(bytes, bodyStart + 14),
        };
      } else if (id === 'data') {
        dataBytes = bytes.subarray(bodyStart, bodyStart + size);
      }
      pos = bodyStart + size + (size & 1); // 块按字对齐
    }
    if (!fmt) throw new Error('缺少 fmt 块');
    if (!dataBytes) throw new Error('缺少 data 块');
    if (fmt.tag !== 1) throw new Error('仅支持 PCM 格式 (format tag=1)，实际为 ' + fmt.tag);
    if (fmt.channels !== 1) throw new Error('仅支持单声道，实际声道数 ' + fmt.channels);
    if (fmt.bitsPerSample !== 16) throw new Error('仅支持 16bit，实际位深 ' + fmt.bitsPerSample);
    if (fmt.sampleRate !== 48000) throw new Error('仅支持 48kHz，实际采样率 ' + fmt.sampleRate);
    if (dataBytes.length % 2 !== 0) throw new Error('data 块长度为奇数');
    var samples = new Int16Array(dataBytes.length / 2);
    var view = new DataView(dataBytes.buffer, dataBytes.byteOffset, dataBytes.length);
    for (var i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true);
    return { sampleRate: fmt.sampleRate, samples: samples };
  }

  function encodeWavPcm16(sampleRate, samples) {
    var dataSize = samples.length * 2;
    var buf = new ArrayBuffer(44 + dataSize);
    var u8 = new Uint8Array(buf);
    var dv = new DataView(buf);
    writeAscii(u8, 0, 'RIFF');
    dv.setUint32(4, 36 + dataSize, true);
    writeAscii(u8, 8, 'WAVE');
    writeAscii(u8, 12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true); // PCM
    dv.setUint16(22, 1, true); // mono
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    writeAscii(u8, 36, 'data');
    dv.setUint32(40, dataSize, true);
    for (var i = 0; i < samples.length; i++) dv.setInt16(44 + i * 2, samples[i], true);
    return buf;
  }

  function readAscii(bytes, off, len) {
    var s = '';
    for (var i = 0; i < len; i++) s += String.fromCharCode(bytes[off + i]);
    return s;
  }
  function writeAscii(bytes, off, s) {
    for (var i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
  }
  function readU16(bytes, off) {
    return bytes[off] | (bytes[off + 1] << 8);
  }
  function readU32(bytes, off) {
    return bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24);
  }

  /* ---------- 核心混音 ---------- */

  /**
   * @param {object} cfg
   *   block: 块长（帧），fade: 淡化帧数
   *   tracks: [{ name, samples: Int16Array, priority, high, low }]
   * @returns 见末尾返回结构
   */
  function runMixer(cfg) {
    var block = cfg.block | 0;
    var fade = cfg.fade | 0;
    var tracks = cfg.tracks;
    if (!Number.isInteger(block) || block <= 0) throw new Error('block 必须为正整数');
    if (!Number.isInteger(fade) || fade <= 0) throw new Error('fade 必须为正整数');
    if (!tracks || tracks.length === 0) throw new Error('至少需要一路通道');
    if (tracks.length > 8) throw new Error('最多支持 8 路通道');
    var frames = tracks[0].samples.length;
    if (frames > 48000 * 60) throw new Error('录音最长 60 秒');
    for (var c = 0; c < tracks.length; c++) {
      var t = tracks[c];
      if (t.samples.length !== frames) throw new Error('各通道帧数不一致: 通道0=' + frames + ' 通道' + c + '=' + t.samples.length);
      if (!(t.high >= t.low && t.low > 0)) throw new Error('通道 ' + c + ' 阈值需满足 high >= low > 0');
      if (!Number.isInteger(t.priority)) throw new Error('通道 ' + c + ' 优先级必须为整数');
    }

    var nCh = tracks.length;
    var blockCount = Math.ceil(frames / block);

    // 每路通道的判门状态（连续计数、开路状态）
    var highRun = new Int32Array(nCh);
    var lowRun = new Int32Array(nCh);
    var open = new Uint8Array(nCh);

    // 淡化状态：每通道当前 from/to/已走帧数 elapsed
    var fadeFrom = new Int32Array(nCh);
    var fadeTo = new Int32Array(nCh);
    var fadeElapsed = new Int32Array(nCh);
    var prevTarget = new Int32Array(nCh); // 上一块目标，初值 0（初始全关）
    for (var c0 = 0; c0 < nCh; c0++) prevTarget[c0] = 0;

    var blocks = [];
    var output = new Int16Array(frames);

    for (var b = 0; b < blockCount; b++) {
      var start = b * block;
      var len = Math.min(block, frames - start); // 末块按实有帧数
      var rec = {
        index: b,
        start: start,
        len: len,
        channels: [],
        seat: -1,
        openList: [],
        ranking: [],
      };

      // 1) 块能量与判门
      for (var ch = 0; ch < nCh; ch++) {
        var smp = tracks[ch].samples;
        var sumSq = 0;
        for (var j = 0; j < len; j++) {
          var x = smp[start + j];
          sumSq += x * x;
        }
        var meanSquare = Math.floor(sumSq / len);
        var high2 = tracks[ch].high * tracks[ch].high;
        var low2 = tracks[ch].low * tracks[ch].low;
        var zone;
        if (meanSquare >= high2) {
          zone = 'H';
          highRun[ch]++;
          lowRun[ch] = 0;
        } else if (meanSquare < low2) {
          zone = 'L';
          lowRun[ch]++;
          highRun[ch] = 0;
        } else {
          zone = 'M';
          highRun[ch] = 0;
          lowRun[ch] = 0;
        }
        var wasOpen = !!open[ch];
        if (!wasOpen && highRun[ch] >= 2) open[ch] = 1;
        else if (wasOpen && lowRun[ch] >= 2) open[ch] = 0;

        rec.channels.push({
          meanSquare: meanSquare,
          rms: Math.sqrt(meanSquare),
          zone: zone,
          highRun: highRun[ch],
          lowRun: lowRun[ch],
          open: !!open[ch],
          target: 0,
          fadeState: '',
          firstGain: 0,
          lastGain: 0,
          snapshot: { from: 0, to: 0, elapsed: 0 },
        });
        if (open[ch]) rec.openList.push(ch);
      }

      // 2) 开路中选唯一发言席：priority 降序、平方平均降序、通道号升序
      rec.ranking = rec.openList.slice().sort(function (a, z) {
        var pa = tracks[a].priority, pz = tracks[z].priority;
        if (pa !== pz) return pz - pa;
        var ea = rec.channels[a].meanSquare, ez = rec.channels[z].meanSquare;
        if (ea !== ez) return ez - ea;
        return a - z;
      });
      if (rec.ranking.length > 0) rec.seat = rec.ranking[0];

      // 3) 本块目标 + 淡化状态更新（块边界生效）
      for (var ch2 = 0; ch2 < nCh; ch2++) {
        var target = ch2 === rec.seat ? GAIN_MAX : 0;
        var crec = rec.channels[ch2];
        crec.target = target;

        if (target !== prevTarget[ch2]) {
          // 切席：从上一帧实际增益起新淡化（修复旧工具把未淡完增益当推满的问题）
          var g0 = gainOf(fadeFrom[ch2], fadeTo[ch2], fadeElapsed[ch2], fade);
          fadeFrom[ch2] = g0;
          fadeTo[ch2] = target;
          fadeElapsed[ch2] = 0;
        }
        // 同席：保留原淡化继续走，不重启

        crec.snapshot = { from: fadeFrom[ch2], to: fadeTo[ch2], elapsed: fadeElapsed[ch2] };
        crec.fadeState = describeFade(fadeFrom[ch2], fadeTo[ch2], fadeElapsed[ch2], fade);
        crec.firstGain = gainOf(fadeFrom[ch2], fadeTo[ch2], fadeElapsed[ch2] + 1, fade);
        crec.lastGain = gainOf(fadeFrom[ch2], fadeTo[ch2], Math.min(fade, fadeElapsed[ch2] + len), fade);

        prevTarget[ch2] = target;
      }

      // 4) 逐帧增益 + 整数混音
      for (var fj = 0; fj < len; fj++) {
        var frameIdx = start + fj;
        var acc = 0;
        for (var ch3 = 0; ch3 < nCh; ch3++) {
          var k = Math.min(fade, fadeElapsed[ch3] + fj + 1);
          var g = gainOf(fadeFrom[ch3], fadeTo[ch3], k, fade);
          acc += tracks[ch3].samples[frameIdx] * g;
        }
        output[frameIdx] = clampInt16(divRound(acc, GAIN_MAX));
      }

      // 块结束后推进淡化计数
      for (var ch4 = 0; ch4 < nCh; ch4++) {
        fadeElapsed[ch4] = Math.min(fade, fadeElapsed[ch4] + len);
      }

      blocks.push(rec);
    }

    /* 任意帧、任意通道的增益（与逐帧循环同一公式，供图表/详情调用） */
    function gainAt(frame, ch) {
      var bIdx = Math.min(blocks.length - 1, Math.floor(frame / block));
      var snap = blocks[bIdx].channels[ch].snapshot;
      var local = frame - blocks[bIdx].start;
      var k2 = Math.min(fade, snap.elapsed + local + 1);
      return gainOf(snap.from, snap.to, k2, fade);
    }

    return {
      frames: frames,
      block: block,
      fade: fade,
      trackCount: nCh,
      blockCount: blockCount,
      blocks: blocks,
      output: output,
      gainAt: gainAt,
      gainMax: GAIN_MAX,
    };
  }

  function gainOf(from, to, k, fade) {
    if (from === to || k >= fade) return to;
    return from + divRound((to - from) * k, fade);
  }

  function describeFade(from, to, elapsed, fade) {
    if (from === to) return to === GAIN_MAX ? '保持满增益' : '保持关闭';
    if (elapsed >= fade) return to === GAIN_MAX ? '保持满增益' : '保持关闭';
    return to === GAIN_MAX ? '淡入中' : '淡出中';
  }

  return {
    GAIN_MAX: GAIN_MAX,
    divRound: divRound,
    clampInt16: clampInt16,
    parseWav: parseWav,
    encodeWav: encodeWavPcm16,
    runMixer: runMixer,
  };
});
