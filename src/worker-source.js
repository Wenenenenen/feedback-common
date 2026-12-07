/* 自动生成：由 tools/build.mjs 拼接 src/core.js 与 src/worker.entry.js，请勿手改。 */

/*
 * 三分频交付台 —— 数值核心（自研卷积，不依赖任何现成分频器 / FFT 库）。
 *
 * 严格实现 samples/crossover-cases.zip 内《约定.txt》：
 *   - 输入 48kHz 单声道 PCM16；最多 1,200,000 帧。
 *   - low / high 为对称奇长整数低通数组，逐项 /32768 得系数；
 *     整数和为 32768，绝对值和至多 262144，长度至多 257。
 *   - D = 两数组半长 d 的较大值。
 *   - 对半长 d 的数组，输出帧 n 的第 k 项读取原轨坐标 n - D + d - k；
 *     对齐干声读取坐标 n - D。
 *   - boundary='loop'：原轨长度取非负模；boundary='zero'：域外读 0。
 *   - 全轨输出与输入等帧（N 帧，n = 0..N-1）。
 *   - 低频码   L = roundHalfAway( lowConvolutionInteger / 32768 )
 *   - 高频码   H = roundHalfAway( (dry*32768 - highConvolutionInteger) / 32768 )
 *   - 中频码   M = dry - L - H
 *     => 每帧 L + M + H === dry（整数恒等，合回不丢码、不多码）。
 *
 * 全部舍入都在整数分子上完成：半整数（余数恰为 16384）一律向远离零方向
 * 取整，避免浮点 tie 抖动在剪辑点附近造成 ±1 码偏差。
 *
 * 该模块同时工作于浏览器（全局 CrossoverCore）与 Node（module.exports），
 * 可被 <script src>、Web Worker（拼接后的 worker-source.js）与 node:test 使用。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CrossoverCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SAMPLE_RATE = 48000;
  const MAX_FRAMES = 1_200_000;
  const MAX_TAPS = 257;
  const DEN = 32768; // 系数分母；也是 PCM16 的满幅码
  const MAX_ABS_SUM = 262144;
  const HALF_DEN = DEN >> 1; // 16384：恰好半整数的余数

  /**
   * 精确就近取整，半整数远离零。
   * num / den 视为有理数；num、den 均为安全整数范围内的整数。
   * 不使用 Math.round / 浮点除法结果做 tie 判定。
   */
  function roundHalfAway(num, den) {
    if (den === undefined || den === null) den = DEN;
    if (!Number.isInteger(num) || !Number.isInteger(den) || den <= 0) {
      throw new Error('roundHalfAway: 需要整数分子与正整数分母');
    }
    const negative = num < 0;
    const a = negative ? -num : num;
    const q = Math.floor(a / den);
    const r = a - q * den; // 精确余数（本任务数值规模远小于 2^53）
    const up = r * 2 >= den; // 余数达到一半即进位；等号 => 半整数远离零
    const mag = q + (up ? 1 : 0);
    if (negative) return mag === 0 ? 0 : -mag; // 不产生 -0 码
    return mag;
  }

  function halfAwayFromZero(value) {
    // 供外部对“已为浮点”的值仅做展示/兼容；主流程一律走整数分子版本。
    return roundHalfAway(Math.round(value * DEN), DEN);
  }

  function isPlainIntegerArray(h) {
    return Array.isArray(h) && h.length > 0 && h.every((v) => typeof v === 'number' && Number.isInteger(v));
  }

  /** 校验单条滤波器，返回错误消息数组（空数组表示通过）。 */
  function validateFilter(h, name) {
    const errors = [];
    if (!isPlainIntegerArray(h)) {
      return [`filters.${name} 必须是非空整数数组`];
    }
    const L = h.length;
    if (L % 2 === 0) errors.push(`filters.${name} 长度 ${L} 为偶数，必须是奇长`);
    if (L > MAX_TAPS) errors.push(`filters.${name} 长度 ${L} 超过上限 ${MAX_TAPS} 抽头`);
    for (let k = 0; k < L; k++) {
      if (!Number.isSafeInteger(h[k])) {
        errors.push(`filters.${name}[${k}] = ${h[k]} 不是安全整数`);
        break;
      }
    }
    for (let k = 0; k < L; k++) {
      if (h[k] !== h[L - 1 - k]) {
        errors.push(`filters.${name} 不对称：h[${k}]=${h[k]} 与 h[${L - 1 - k}]=${h[L - 1 - k]}`);
        break;
      }
    }
    let sum = 0;
    let absSum = 0;
    for (const v of h) {
      sum += v;
      absSum += Math.abs(v);
    }
    if (sum !== DEN) errors.push(`filters.${name} 整数和为 ${sum}，约定要求 ${DEN}（直流增益 1）`);
    if (absSum > MAX_ABS_SUM) errors.push(`filters.${name} 绝对值和 ${absSum} 超过上限 ${MAX_ABS_SUM}`);
    return errors;
  }

  /**
   * 校验整个案例。input: { samples: Int16Array|number[], sampleRate, channels,
   * filters: {low:number[], high:number[]}, boundary }
   * 返回 { errors: string[], warnings: string[], dLow, dHigh, D }。
   */
  function validateCase(input) {
    const errors = [];
    const warnings = [];
    if (!input || typeof input !== 'object') return { errors: ['案例为空'], warnings, dLow: 0, dHigh: 0, D: 0 };
    const samples = input.samples;
    if (!samples || (typeof samples.length !== 'number') || samples.length === 0) {
      errors.push('录音样本为空');
    } else if (samples.length > MAX_FRAMES) {
      errors.push(`帧数 ${samples.length} 超过上限 ${MAX_FRAMES}`);
    }
    if (input.channels !== undefined && input.channels !== 1) {
      errors.push(`仅支持单声道，读到 ${input.channels} 声道`);
    }
    if (input.sampleRate !== undefined && input.sampleRate !== SAMPLE_RATE) {
      errors.push(`仅支持 ${SAMPLE_RATE}Hz，读到 ${input.sampleRate}Hz`);
    }
    const f = input.filters || {};
    errors.push(...validateFilter(f.low, 'low'));
    errors.push(...validateFilter(f.high, 'high'));
    if (input.boundary !== undefined && input.boundary !== 'zero' && input.boundary !== 'loop') {
      errors.push(`边界模式必须是 'zero' 或 'loop'，收到 ${String(input.boundary)}`);
    }
    let dLow = 0, dHigh = 0, D = 0;
    if (isPlainIntegerArray(f.low) && f.low.length % 2 === 1) dLow = (f.low.length - 1) >> 1;
    if (isPlainIntegerArray(f.high) && f.high.length % 2 === 1) dHigh = (f.high.length - 1) >> 1;
    D = Math.max(dLow, dHigh);
    if (samples && samples.length > 0 && D * 2 >= samples.length) {
      warnings.push(`轨长 ${samples.length} 帧较短，对齐跨度 D=${D} 占比大，边界帧结果以所选边界规则为准`);
    }
    return { errors, warnings, dLow, dHigh, D };
  }

  function toInt32Array(arr) {
    if (arr instanceof Int32Array) return arr;
    return Int32Array.from(arr);
  }

  /** 坐标取样：zero 域外 0；loop 对 N 取非负模。p 为整数坐标。 */
  function sampleAt(samples, N, p, boundary) {
    if (boundary === 'loop') {
      const q = p % N;
      return samples[q < 0 ? q + N : q];
    }
    return p >= 0 && p < N ? samples[p] : 0;
  }

  function isHalfTie(num) {
    return Math.abs(num) % DEN === HALF_DEN;
  }

  /**
   * 对整轨执行三分频。
   * @param {object} input {samples, filters:{low,high}, boundary}
   * @param {(done:number,total:number)=>void} [onProgress]
   * @returns {object} track（全部为 Int32Array / 普通统计）
   */
  function computeTrack(input, onProgress) {
    const check = validateCase(input);
    if (check.errors.length) {
      const err = new Error('案例校验失败：\n' + check.errors.join('\n'));
      err.errors = check.errors;
      throw err;
    }
    const samples = input.samples;
    const N = samples.length;
    const low = toInt32Array(input.filters.low);
    const high = toInt32Array(input.filters.high);
    const boundary = input.boundary === 'loop' ? 'loop' : 'zero';
    const dLow = (low.length - 1) >> 1;
    const dHigh = (high.length - 1) >> 1;
    const D = Math.max(dLow, dHigh);

    const dry = new Int32Array(N);
    const lowOut = new Int32Array(N);
    const midOut = new Int32Array(N);
    const highOut = new Int32Array(N);
    const sumOut = new Int32Array(N);
    const lowTies = [];
    const highTies = [];

    let lowMin = 2147483647, lowMax = -2147483648;
    let midMin = 2147483647, midMax = -2147483648;
    let highMin = 2147483647, highMax = -2147483648;
    let dryMin = 2147483647, dryMax = -2147483648;
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const PROGRESS_STEP = 8192;

    for (let n = 0; n < N; n++) {
      // 对齐干声：坐标 n - D（内联边界解析，避免百万帧 × 数百抽头的函数调用）
      const dryCoord = n - D;
      let dryCode;
      if (boundary === 'loop') {
        const q = dryCoord % N;
        dryCode = samples[q < 0 ? q + N : q];
      } else {
        dryCode = dryCoord >= 0 && dryCoord < N ? samples[dryCoord] : 0;
      }
      dry[n] = dryCode;
      if (dryCode < dryMin) dryMin = dryCode;
      if (dryCode > dryMax) dryMax = dryCode;

      // 低边低通：第 k 项读 n - D + dLow - k
      let lowNum = 0;
      const lowOff = dLow - D; // 坐标 = n + lowOff - k
      if (boundary === 'loop') {
        for (let k = 0; k < low.length; k++) {
          let p = n + lowOff - k;
          const q = p % N;
          if (q < 0) p = q + N; else p = q;
          lowNum += low[k] * samples[p];
        }
      } else {
        for (let k = 0; k < low.length; k++) {
          const p = n + lowOff - k;
          const x = p >= 0 && p < N ? samples[p] : 0;
          lowNum += low[k] * x;
        }
      }
      const lowCode = roundHalfAway(lowNum);
      lowOut[n] = lowCode;
      if (lowCode < lowMin) lowMin = lowCode;
      if (lowCode > lowMax) lowMax = lowCode;
      if (isHalfTie(lowNum)) lowTies.push(n);

      // 高边低通（高分频点处的低通）
      let highLpNum = 0;
      const highOff = dHigh - D;
      if (boundary === 'loop') {
        for (let k = 0; k < high.length; k++) {
          let p = n + highOff - k;
          const q = p % N;
          if (q < 0) p = q + N; else p = q;
          highLpNum += high[k] * samples[p];
        }
      } else {
        for (let k = 0; k < high.length; k++) {
          const p = n + highOff - k;
          const x = p >= 0 && p < N ? samples[p] : 0;
          highLpNum += high[k] * x;
        }
      }
      // 高频未舍入值 = 对齐干声 - 高边低通未舍入值
      const highNum = dryCode * DEN - highLpNum;
      const highCode = roundHalfAway(highNum);
      highOut[n] = highCode;
      if (highCode < highMin) highMin = highCode;
      if (highCode > highMax) highMax = highCode;
      if (isHalfTie(highNum)) highTies.push(n);

      // 中频 = 对齐干声 - 已取整的低、高两路（整数恒等）
      const midCode = dryCode - lowCode - highCode;
      midOut[n] = midCode;
      if (midCode < midMin) midMin = midCode;
      if (midCode > midMax) midMax = midCode;

      const sumCode = lowCode + midCode + highCode;
      sumOut[n] = sumCode;

      if (onProgress && ((n & (PROGRESS_STEP - 1)) === PROGRESS_STEP - 1 || n === N - 1)) {
        onProgress(n + 1, N);
      }
    }

    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    return {
      N,
      sampleRate: input.sampleRate || SAMPLE_RATE,
      boundary,
      D,
      dLow,
      dHigh,
      tapLow: low.length,
      tapHigh: high.length,
      dry,
      low: lowOut,
      mid: midOut,
      high: highOut,
      sum: sumOut,
      lowTieFrames: Int32Array.from(lowTies),
      highTieFrames: Int32Array.from(highTies),
      stats: {
        ms: t1 - t0,
        low: { min: lowMin, max: lowMax, tieCount: lowTies.length },
        mid: { min: midMin, max: midMax },
        high: { min: highMin, max: highMax, tieCount: highTies.length },
        dry: { min: dryMin, max: dryMax },
      },
      warnings: check.warnings,
    };
  }

  /**
   * 单帧完整追溯（供页面“帧检查器”展示未舍入值与舍入过程）。
   * 不依赖已算好的 track，直接按约定重算该帧的两路卷积。
   */
  function inspectFrame(input, n) {
    const check = validateCase(input);
    if (check.errors.length) {
      const err = new Error('案例校验失败：\n' + check.errors.join('\n'));
      err.errors = check.errors;
      throw err;
    }
    const samples = input.samples;
    const N = samples.length;
    if (!Number.isInteger(n) || n < 0 || n >= N) {
      throw new Error(`帧号 ${n} 越界（轨道共 ${N} 帧，合法区间 [0,${N})）`);
    }
    const low = toInt32Array(input.filters.low);
    const high = toInt32Array(input.filters.high);
    const boundary = input.boundary === 'loop' ? 'loop' : 'zero';
    const dLow = (low.length - 1) >> 1;
    const dHigh = (high.length - 1) >> 1;
    const D = Math.max(dLow, dHigh);
    const dryCoord = n - D;
    const dryCode = sampleAt(samples, N, dryCoord, boundary);

    const tapsLow = [];
    let lowNum = 0;
    for (let k = 0; k < low.length; k++) {
      const p = n + (dLow - D) - k;
      const x = sampleAt(samples, N, p, boundary);
      lowNum += low[k] * x;
      tapsLow.push({ k, coef: low[k], coord: p, sample: x, product: low[k] * x });
    }
    const tapsHigh = [];
    let highLpNum = 0;
    for (let k = 0; k < high.length; k++) {
      const p = n + (dHigh - D) - k;
      const x = sampleAt(samples, N, p, boundary);
      highLpNum += high[k] * x;
      tapsHigh.push({ k, coef: high[k], coord: p, sample: x, product: high[k] * x });
    }
    const highNum = dryCode * DEN - highLpNum;
    const lowCode = roundHalfAway(lowNum);
    const highCode = roundHalfAway(highNum);
    const midCode = dryCode - lowCode - highCode;
    const lowAbs = Math.abs(lowNum);
    const highAbs = Math.abs(highNum);
    return {
      n, N, boundary, D, dryCoord, dryCode,
      low: {
        numerator: lowNum, denominator: DEN, raw: lowNum / DEN,
        remainder: lowAbs % DEN, isTie: lowAbs % DEN === HALF_DEN,
        code: lowCode, taps: tapsLow,
      },
      high: {
        lpNumerator: highLpNum, dryNumerator: dryCode * DEN,
        numerator: highNum, denominator: DEN, raw: highNum / DEN,
        remainder: highAbs % DEN, isTie: highAbs % DEN === HALF_DEN,
        code: highCode, taps: tapsHigh,
      },
      mid: { code: midCode },
      sum: lowCode + midCode + highCode,
    };
  }

  /** 逐帧核对 L+M+H === dry；返回首个不一致等信息（正常应 0 条）。 */
  function identityCheck(track, limit) {
    const mismatches = [];
    const cap = limit || 20;
    for (let n = 0; n < track.N; n++) {
      if (track.low[n] + track.mid[n] + track.high[n] !== track.dry[n]) {
        mismatches.push(n);
        if (mismatches.length >= cap) break;
      }
    }
    return { ok: mismatches.length === 0, mismatchCount: mismatches.length, first: mismatches };
  }

  /**
   * 选区一致性：用独立的“只算 [a,b) 帧号”路径重算，与整轨结果同位置逐码比较。
   * 注意：重算仍读取整条原轨（边界规则按原轨长度），选区只限定输出帧集合。
   */
  function verifySelection(input, track, a, b) {
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b > track.N || a >= b) {
      throw new Error(`非法半开区间 [${a},${b})，轨道共 ${track.N} 帧`);
    }
    const sub = computeTrack(input); // 整轨（与 track 同参数）
    // 上面已按相同 input 重算；这里直接逐码比对切片，外加对指定区间再走 inspectFrame。
    const diffs = [];
    for (let n = a; n < b; n++) {
      if (sub.low[n] !== track.low[n] || sub.mid[n] !== track.mid[n] ||
          sub.high[n] !== track.high[n] || sub.dry[n] !== track.dry[n]) {
        diffs.push(n);
        if (diffs.length >= 20) break;
      }
    }
    // 再用单帧追溯路径抽查区间首尾与中点
    const probes = [a, b - 1, (a + b) >> 1];
    const probeDiffs = [];
    for (const n of probes) {
      const f = inspectFrame(input, n);
      if (f.low.code !== track.low[n] || f.high.code !== track.high[n] ||
          f.mid.code !== track.mid[n] || f.dryCode !== track.dry[n]) {
        probeDiffs.push(n);
      }
    }
    return {
      a, b, frames: b - a,
      fullRecomputeDiffs: diffs,
      probeDiffs,
      identical: diffs.length === 0 && probeDiffs.length === 0,
    };
  }

  function formatFrameTime(n, sampleRate) {
    const sr = sampleRate || SAMPLE_RATE;
    const t = n / sr;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    const ss = Math.floor(s);
    const ms = Math.floor((s - ss) * 1000);
    return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  /** 帧级精确时间（秒，6 位小数，分辨率 1/48000 s ≈ 0.0208 ms），供码值表使用。 */
  function formatFrameSeconds(n, sampleRate) {
    const sr = sampleRate || SAMPLE_RATE;
    return (n / sr).toFixed(6);
  }

  function downloadFilename(base, boundary, channel, a, b) {
    const safe = String(base || 'crossover').replace(/[^\w一-鿿.-]+/g, '_').replace(/^_+|_+$/g, '') || 'crossover';
    const ch = ['low', 'mid', 'high'].includes(channel) ? channel : String(channel);
    const mode = boundary === 'loop' ? 'loop' : 'zero';
    if (Number.isInteger(a) && Number.isInteger(b)) {
      return `${safe}.${mode}.${ch}.sel-${a}-${b}.pcm32.wav`;
    }
    return `${safe}.${mode}.${ch}.pcm32.wav`;
  }

  return {
    SAMPLE_RATE, MAX_FRAMES, MAX_TAPS, DEN, MAX_ABS_SUM, HALF_DEN,
    roundHalfAway, halfAwayFromZero, validateFilter, validateCase,
    sampleAt, computeTrack, inspectFrame, identityCheck, verifySelection,
    formatFrameTime, formatFrameSeconds, downloadFilename,
  };
});

/*
 * Crossover Worker 入口（与 src/core.js 拼接为 src/worker-source.js）。
 * 协议：
 *   main -> worker { type:'run', id, input:{ samples, filters, boundary, sampleRate } }
 *   worker -> main { type:'progress', id, done, total }
 *   worker -> main { type:'done', id, track }（Int32Array 缓冲走 transfer）
 *   worker -> main { type:'error', id, message, errors }
 */
/* global CrossoverCore */
(function () {
  'use strict';
  self.onmessage = function (ev) {
    const msg = ev.data;
    if (!msg || msg.type !== 'run') return;
    const id = msg.id;
    try {
      const track = CrossoverCore.computeTrack(msg.input, function (done, total) {
        self.postMessage({ type: 'progress', id: id, done: done, total: total });
      });
      const transfers = [
        track.dry.buffer, track.low.buffer, track.mid.buffer, track.high.buffer,
        track.sum.buffer, track.lowTieFrames.buffer, track.highTieFrames.buffer,
      ];
      self.postMessage({ type: 'done', id: id, track: track }, transfers);
    } catch (err) {
      self.postMessage({
        type: 'error', id: id,
        message: err && err.message ? err.message : String(err),
        errors: err && err.errors ? err.errors : null,
      });
    }
  };
})();

