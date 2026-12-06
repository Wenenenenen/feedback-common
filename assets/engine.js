/*!
 * masking-bit-auditor / engine.js
 * 音频心理声学掩蔽模型 + 32 子带迭代比特分配（纯手写，无任何心理声学/音频编码库）。
 *
 * 算法约定严格来自 samples/spec.md：
 *   §2 周期 Hann 窗 + 512 DFT + 功率谱 P[k]
 *   §3 分段邻域音调峰、三线线性功率合并、consumed 标记、临界带余线几何中心非音调源
 *   §4 听阈过滤 -> 手动禁用剔除 -> 0.5 Bark 相邻淘汰（最靠前冲突对、立即删除、已删不再淘汰）
 *   §5 分段扩展函数 + 听阈功率域合成 LTg + 32 子带 SMR
 *   §6 预算 + 首次头开销下逐轮选择当前 MNR 最小且可负担的子带升档
 *   §7 导出 JSON 结构
 *
 * 浏览器：window.MBAEngine；Node：module.exports。
 */
'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MBAEngine = factory();
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  /* ============================================================ 基础工具 */

  const N_BINS = 256; // 谱线索引 0..255，有效 1..255
  const LN10 = Math.LN10;
  const LN10_OVER_10 = LN10 / 10;
  const LOG10_FACTOR = 1 / LN10;

  // 功率域换算。exp 形式与 10^x 数学等价，V8 下显著快于 Math.pow(10, x)，
  // 双精度结果差异仅 1~2 ulp（对拍偏差 < 1e-11 dB）。
  function pow10(x) { return Math.exp(x * LN10); }          // 10^x
  function pow10db(db) { return Math.exp(db * LN10_OVER_10); } // 10^(db/10)
  function log10(x) { return Math.log(x) * LOG10_FACTOR; }

  class WavValidationError extends Error {
    constructor(reason) {
      super(reason);
      this.name = 'WavValidationError';
      this.reason = reason;
    }
  }

  /**
   * 解析并校验 48kHz / 单声道 / 16-bit 小端 PCM WAV。
   * 接受 ArrayBuffer、TypedArray 或 Node Buffer。
   * 返回 { sampleRate, samples: Float64Array, sampleCount, durationSec }。
   */
  function decodeWav(input) {
    let u8;
    if (input instanceof ArrayBuffer) {
      u8 = new Uint8Array(input);
    } else if (ArrayBuffer.isView(input)) {
      u8 = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    } else if (input && input.buffer instanceof ArrayBuffer) {
      u8 = new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    } else {
      throw new WavValidationError('无法识别的 WAV 数据（需要 ArrayBuffer 或字节数组）');
    }
    if (u8.length < 44) throw new WavValidationError('文件过小，不是完整的 WAV（至少 44 字节头）');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const cc = (off) => String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
    if (cc(0) !== 'RIFF' || cc(8) !== 'WAVE') {
      throw new WavValidationError('不是有效的 WAV 文件：缺少 RIFF/WAVE 标识');
    }

    // 遍历 chunk，找 fmt 与 data
    let fmtOff = -1, fmtSize = 0, dataOff = -1, dataSize = 0;
    let pos = 12;
    while (pos + 8 <= u8.length) {
      const id = cc(pos);
      const size = dv.getUint32(pos + 4, true);
      const body = pos + 8;
      if (id === 'fmt ') { fmtOff = body; fmtSize = size; }
      else if (id === 'data') { dataOff = body; dataSize = size; }
      pos = body + size + (size & 1); // chunk 按 2 字节对齐
      if (size === 0 || pos > u8.length) break;
    }
    if (fmtOff < 0) throw new WavValidationError('WAV 缺少 fmt 块，无法确认音频格式');
    if (dataOff < 0) throw new WavValidationError('WAV 缺少 data 块，不含音频数据');
    if (fmtSize < 16) throw new WavValidationError('fmt 块长度异常');

    const formatTag = dv.getUint16(fmtOff + 0, true);
    const channels = dv.getUint16(fmtOff + 2, true);
    const sampleRate = dv.getUint32(fmtOff + 4, true);
    const bitsPerSample = dv.getUint16(fmtOff + 14, true);

    // WAVE_FORMAT_EXTENSIBLE (0xFFFE)：解析 SubFormat GUID 前 2 字节判定是否 PCM
    let isPcm = formatTag === 1;
    if (!isPcm && formatTag === 0xfffe && fmtSize >= 40) {
      // fmt 扩展：cbSize@+16, wValidBits@+18, dwChannelMask@+20, SubFormat GUID@+24
      const subFmtCode = dv.getUint16(fmtOff + 24, true);
      isPcm = subFmtCode === 1; // KSDATAFORMAT_SUBTYPE_PCM 的数据格式码
    }
    if (!isPcm) {
      throw new WavValidationError(`仅支持未压缩 16-bit PCM WAV，当前格式标记为 0x${formatTag.toString(16)}`);
    }
    if (channels !== 1) {
      throw new WavValidationError(`仅支持单声道 WAV，当前声道数为 ${channels}`);
    }
    if (bitsPerSample !== 16) {
      throw new WavValidationError(`仅支持 16 位 PCM WAV，当前位宽为 ${bitsPerSample} 位`);
    }
    if (sampleRate !== 48000) {
      throw new WavValidationError(`仅支持 48000 Hz 采样率 WAV，当前采样率为 ${sampleRate} Hz`);
    }

    const availBytes = Math.max(0, Math.min(dataSize, u8.length - dataOff));
    const sampleCount = Math.floor(availBytes / 2);
    if (sampleCount === 0) throw new WavValidationError('WAV data 块不含音频样本');
    const durationSec = sampleCount / sampleRate;
    if (durationSec > 60 + 1e-9) {
      throw new WavValidationError(`音频时长 ${durationSec.toFixed(2)} 秒，超过 60 秒上限`);
    }

    const samples = new Float64Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = dv.getInt16(dataOff + i * 2, true) / 32768.0;
    }
    return { sampleRate, samples, sampleCount, durationSec };
  }

  /* ============================================================ FFT（基 2 迭代） */

  /** 原地复数 radix-2 FFT（与 spec 的 DFT 定义一致：无归一化）。 */
  function fftRadix2(re, im) {
    const n = re.length;
    // 位逆序置换
    let j = 0;
    for (let i = 1; i < n; i++) {
      let bit = n >> 1;
      while (j & bit) { j ^= bit; bit >>= 1; }
      j ^= bit;
      if (i < j) {
        const tr = re[i]; re[i] = re[j]; re[j] = tr;
        const ti = im[i]; im[i] = im[j]; im[j] = ti;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const ang = -2 * Math.PI / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let start = 0; start < n; start += len) {
        let cr = 1, ci = 0;
        for (let k = start; k < start + half; k++) {
          const ur = re[k], ui = im[k];
          const vr = re[k + half] * cr - im[k + half] * ci;
          const vi = re[k + half] * ci + im[k + half] * cr;
          re[k] = ur + vr; im[k] = ui + vi;
          re[k + half] = ur - vr; im[k + half] = ui - vi;
          const ncr = cr * wr - ci * wi;
          const nci = cr * wi + ci * wr;
          cr = ncr; ci = nci;
        }
      }
    }
  }

  function makeWindow(nfft) {
    const w = new Float64Array(nfft);
    for (let n = 0; n < nfft; n++) w[n] = 0.5 * (1 - Math.cos(2 * Math.PI * n / nfft));
    return w;
  }

  /* ============================================================ §2 功率谱 */

  function computeSpectrum(frame, params, window) {
    const nfft = params.fft_size;
    const re = new Float64Array(nfft);
    const im = new Float64Array(nfft);
    for (let n = 0; n < nfft; n++) re[n] = frame[n] * window[n];
    fftRadix2(re, im);
    const p = new Float64Array(N_BINS);
    const n2 = nfft * nfft;
    for (let k = 1; k < N_BINS; k++) {
      const mag2 = re[k] * re[k] + im[k] * im[k];
      p[k] = Math.max(-200.0, 96.0 + 10.0 * log10(mag2 / n2 + 1e-30));
    }
    return p;
  }

  /* ============================================================ §3 掩蔽源提取 */

  function tonalOffsets(k) {
    if (k >= 3 && k <= 62) return [-2, 2];
    if (k >= 63 && k <= 126) return [-3, -2, 2, 3];
    if (k >= 127 && k <= 249) return [-6, -5, -4, -3, -2, 2, 3, 4, 5, 6];
    return [];
  }

  /**
   * 逐帧提取音调源与非音调源。
   * 返回 { candidates: 原始候选（含 id/index/spl/type 与审计附加字段）, consumed: Uint8Array }。
   */
  function extractSources(P, params) {
    const consumed = new Uint8Array(N_BINS);
    const candidates = [];

    // --- 音调峰：k=3..249 升序扫描 ---
    for (let k = 3; k <= 249; k++) {
      const js = tonalOffsets(k);
      const isPeak = P[k] > P[k - 1] && P[k] >= P[k + 1];
      if (!isPeak) continue;
      let marginOk = true;
      for (let q = 0; q < js.length; q++) {
        if (P[k] - P[k + js[q]] < 7.0) { marginOk = false; break; }
      }
      if (!marginOk) continue;

      // 线性功率域合并三线（dB 域相加会算偏，必须先转功率）
      const ptm = 10 * log10(
        pow10(P[k - 1] / 10) + pow10(P[k] / 10) + pow10(P[k + 1] / 10)
      );
      consumed[k - 1] = 1; consumed[k] = 1; consumed[k + 1] = 1;
      candidates.push({
        id: 'tonal@' + k,
        index: k,
        spl: ptm,
        type: 'tonal',
        consumedLines: [k - 1, k, k + 1],
      });
    }

    // --- 非音调源：逐临界带合并未被消耗的余线，几何中心定位 ---
    const bands = params.critical_bands;
    for (let bi = 0; bi < bands.length; bi++) {
      const lo = bands[bi][0], hi = bands[bi][1];
      const U = [];
      for (let k = lo; k <= hi; k++) if (!consumed[k]) U.push(k);
      if (U.length === 0) continue;
      let powerSum = 0, lnSum = 0;
      for (let q = 0; q < U.length; q++) {
        powerSum += pow10(P[U[q]] / 10);
        lnSum += Math.log(U[q]);
      }
      const pnm = 10 * log10(powerSum);
      let kBar = Math.floor(Math.exp(lnSum / U.length) + 0.5);
      if (kBar < lo) kBar = lo;
      if (kBar > hi) kBar = hi;
      candidates.push({
        id: 'nontonal@' + kBar,
        index: kBar,
        spl: pnm,
        type: 'non_tonal',
        band: bi,
        lines: U,
      });
    }
    return { candidates, consumed };
  }

  /* ============================================================ §4 删减 */

  /** 邻近淘汰的保留判定：spl 大者；|Δspl|<=1e-12 取小索引；仍相同 tonal 优先。 */
  function decideWinner(a, b) {
    if (Math.abs(a.spl - b.spl) <= 1e-12) {
      if (a.index !== b.index) return a.index < b.index ? a : b;
      return a.type === 'tonal' ? a : b;
    }
    return a.spl > b.spl ? a : b;
  }

  /**
   * 听阈过滤 + 手动禁用 + 0.5 Bark 邻近淘汰。
   * @param {Array} candidates extractSources 的原始候选（不会被修改）
   * @param {Set<string>|Array<string>} disabledIds 网页手动关闭的源 id
   * @returns {{active: Array, all: Array}} active 为最终保留源（按排序后顺序），
   *          all 为每个候选的审计状态（按输入顺序，状态字段已更新）。
   */
  function pruneSources(candidates, params, disabledIds) {
    const bark = params.bark;
    const ltq = params.ltq;
    const disabled = disabledIds instanceof Set ? disabledIds : new Set(disabledIds || []);
    const all = [];
    const alive = [];

    for (const c of candidates) {
      const c2 = Object.assign({}, c);
      if (disabled.has(c.id)) {
        c2.status = 'disabled';
        all.push(c2);
        continue;
      }
      if (c2.spl < ltq[c2.index]) {
        c2.status = 'below_ltq';
        all.push(c2);
        continue;
      }
      c2.status = 'active';
      alive.push(c2);
      all.push(c2);
    }

    // 排序键：index 升序；同 index tonal 优先于 non_tonal
    alive.sort((a, b) => (a.index - b.index) || (a.type === 'tonal' ? -1 : 1));

    // 每轮取最靠前的冲突相邻对，立即删除较弱者；删除后重新扫描
    for (;;) {
      let conflict = -1;
      for (let i = 0; i + 1 < alive.length; i++) {
        const a = alive[i], b = alive[i + 1];
        if (bark[b.index] - bark[a.index] < 0.5) { conflict = i; break; }
      }
      if (conflict < 0) break;
      const a = alive[conflict], b = alive[conflict + 1];
      const keep = decideWinner(a, b);
      const lose = keep === a ? b : a;
      lose.status = 'eliminated';
      lose.eliminatedBy = keep.id;
      lose.eliminatedBySpl = keep.spl;
      alive.splice(keep === a ? conflict + 1 : conflict, 1);
    }
    return { active: alive, all };
  }

  /* ============================================================ §5 扩展函数 / LTg / SMR */

  function spreadingValue(dz, splJ, type, barkJ) {
    const av = type === 'tonal'
      ? -1.525 - 0.275 * barkJ - 4.5
      : -1.525 - 0.175 * barkJ - 0.5;
    let vf;
    if (dz < -1.0) {
      vf = 17 * (dz + 1) - (0.4 * splJ + 6);
    } else if (dz < 0.0) {
      vf = (0.4 * splJ + 6) * dz;
    } else if (dz < 1.0) {
      vf = -17 * dz;
    } else {
      vf = -(dz - 1) * (17 - 0.15 * splJ) - 17;
    }
    return splJ + av + vf; // T(i,j)
  }

  /**
   * 功率域合成全局掩蔽阈值 LTg[1..255]（单遍累加，求和顺序与 spec 一致：
   * 先 ltq 功率，再按 active 源顺序逐项叠加）。
   */
  function computeLTg(active, params) {
    const bark = params.bark;
    const ltq = params.ltq;
    const acc = new Float64Array(N_BINS);
    for (let i = 1; i < N_BINS; i++) acc[i] = pow10(ltq[i] / 10);

    for (let j = 0; j < active.length; j++) {
      const src = active[j];
      const jb = bark[src.index];
      const splJ = src.spl;
      const tonal = src.type === 'tonal';
      const av = tonal ? (-1.525 - 0.275 * jb - 4.5) : (-1.525 - 0.175 * jb - 0.5);
      const c = 0.4 * splJ + 6;
      for (let i = 1; i < N_BINS; i++) {
        const dz = bark[i] - jb;
        if (dz < -3.0 || dz >= 8.0) continue;
        let vf;
        if (dz < -1.0) {
          vf = 17 * (dz + 1) - c;
        } else if (dz < 0.0) {
          vf = c * dz;
        } else if (dz < 1.0) {
          vf = -17 * dz;
        } else {
          vf = -(dz - 1) * (17 - 0.15 * splJ) - 17;
        }
        const T = splJ + av + vf;
        acc[i] += pow10(T / 10);
      }
    }
    const LTg = new Float64Array(N_BINS);
    for (let i = 1; i < N_BINS; i++) LTg[i] = 10 * log10(acc[i]);
    return { LTg };
  }

  /** 按需计算每个活动源对全部线的 T(i,j) 曲线（UI 审计用，单帧开销可忽略）。 */
  function computeSourceCurves(active, params) {
    const bark = params.bark;
    return active.map((src) => {
      const jb = bark[src.index];
      const splJ = src.spl;
      const av = src.type === 'tonal' ? (-1.525 - 0.275 * jb - 4.5) : (-1.525 - 0.175 * jb - 0.5);
      const c = 0.4 * splJ + 6;
      const T = new Float64Array(N_BINS);
      for (let i = 1; i < N_BINS; i++) {
        const dz = bark[i] - jb;
        if (dz >= -3.0 && dz < 8.0) {
          let vf;
          if (dz < -1.0) vf = 17 * (dz + 1) - c;
          else if (dz < 0.0) vf = c * dz;
          else if (dz < 1.0) vf = -17 * dz;
          else vf = -(dz - 1) * (17 - 0.15 * splJ) - 17;
          T[i] = splJ + av + vf;
        } else {
          T[i] = NaN;
        }
      }
      return { id: src.id, index: src.index, type: src.type, spl: src.spl, T };
    });
  }

  /** 32 子带范围：优先 params.subbands，否则按 spec §1 的固定公式。 */
  function subbandRanges(params) {
    if (Array.isArray(params.subbands) && params.subbands.length === 32) {
      return params.subbands.map((r) => [r[0], r[1]]);
    }
    const ranges = [];
    for (let sb = 0; sb < 31; sb++) ranges.push([sb * 8 + 1, sb * 8 + 8]);
    ranges.push([249, 255]);
    return ranges;
  }

  function computeSMR(P, LTg, ranges) {
    const smr = new Array(32);
    for (let sb = 0; sb < 32; sb++) {
      const lo = ranges[sb][0], hi = ranges[sb][1];
      let pMax = -Infinity, ltMin = Infinity;
      for (let k = lo; k <= hi; k++) {
        if (P[k] > pMax) pMax = P[k];
        if (LTg[k] < ltMin) ltMin = LTg[k];
      }
      smr[sb] = pMax - ltMin;
    }
    return smr;
  }

  /* ============================================================ §6 迭代比特分配 */

  /** 从档 a 升到档 b 的增量开销：比特增量×12 + 仅当 a 为 0 档时的一次性头开销。 */
  function upgradeCost(table, a, b, headerBits, samplesPerSubbandFrame) {
    return (table[b].bits_per_sample - table[a].bits_per_sample) * samplesPerSubbandFrame
      + (table[a].bits_per_sample === 0 ? headerBits : 0);
  }

  /** 按 params 对象缓存排序后的档位表与升档成本（同一配置下万帧复用）。 */
  const allocCache = new WeakMap();
  function prepareAlloc(params) {
    const cached = allocCache.get(params);
    if (cached) return cached;
    const table = params.alloc_table
      .map((t) => ({ bits_per_sample: t.bits_per_sample, snr_db: t.snr_db }))
      .sort((a, b) => a.bits_per_sample - b.bits_per_sample);
    const spf = params.samples_per_subband_frame;
    const header = params.header_bits;
    const stepCost = new Array(table.length - 1);
    const headerPart = new Array(table.length - 1);
    const bitPart = new Array(table.length - 1);
    for (let a = 0; a < table.length - 1; a++) {
      bitPart[a] = (table[a + 1].bits_per_sample - table[a].bits_per_sample) * spf;
      headerPart[a] = table[a].bits_per_sample === 0 ? header : 0;
      stepCost[a] = bitPart[a] + headerPart[a];
    }
    const prepared = { table, snr: table.map((t) => t.snr_db), stepCost, headerPart, bitPart, maxLevel: table.length - 1 };
    allocCache.set(params, prepared);
    return prepared;
  }

  /**
   * 逐轮升档。每轮在“未到最高档且下一档 cost<=rem”的子带中，
   * 选当前 MNR = table[idx].snr - SMR 最小者（|Δ|<=1e-12 取小 sb）。
   * 没有任何可负担子带即结束（不因全局最小 MNR 负担不起而提前结束）。
   */
  function allocate(smr, params, budget, wantTrace) {
    const { table, snr, stepCost, headerPart, bitPart, maxLevel } = prepareAlloc(params);
    const idx = new Array(32).fill(0);
    // 当前档位下每个子带的 MNR（升档后仅该子带变化，避免每轮重复减法）
    const curMnr = new Array(32);
    for (let sb = 0; sb < 32; sb++) curMnr[sb] = snr[0] - smr[sb];
    let rem = budget;
    let used = 0;
    const trace = wantTrace === false ? null : [];

    for (let round = 1; ; round++) {
      let bestSb = -1;
      let bestMnr = 0;
      let bestCost = 0;
      for (let sb = 0; sb < 32; sb++) {
        const a = idx[sb];
        if (a >= maxLevel) continue;
        const cost = stepCost[a];
        if (cost > rem) continue; // 整数预算/整数开销，比较精确
        const mnr = curMnr[sb];
        if (bestSb === -1) {
          bestSb = sb; bestMnr = mnr; bestCost = cost;
        } else if (mnr < bestMnr - 1e-12) {
          bestSb = sb; bestMnr = mnr; bestCost = cost;
        } else if (Math.abs(mnr - bestMnr) <= 1e-12 && sb < bestSb) {
          bestSb = sb; bestMnr = mnr; bestCost = cost;
        }
      }
      if (bestSb === -1) break;

      const sb = bestSb;
      const a = idx[sb];
      if (trace) {
        trace.push({
          round,
          sb,
          from_level: a,
          to_level: a + 1,
          from_bits: table[a].bits_per_sample,
          to_bits: table[a + 1].bits_per_sample,
          cost: bestCost,
          header_part: headerPart[a],
          bit_part: bitPart[a],
          mnr_before: bestMnr,
          rem_before: rem,
        });
      }
      idx[sb] = a + 1;
      curMnr[sb] = snr[idx[sb]] - smr[sb];
      rem -= bestCost;
      used += bestCost;
    }

    let minMnr = Infinity;
    for (let sb = 0; sb < 32; sb++) {
      if (curMnr[sb] < minMnr) minMnr = curMnr[sb];
    }
    return { allocLevel: idx, bitsUsed: used, bitsRemaining: rem, minMnr, mnr: curMnr, trace, table };
  }

  /** 为某帧按需（重新）生成完整分配轮次明细；分配结果与批量路径完全一致。 */
  function ensureFrameTrace(track, frameIndex) {
    const f = track.frames[frameIndex];
    const full = allocate(f.smr, track.params, track.budget, true);
    f.trace = full.trace;
    // 以带 trace 的确定性结果为准刷新一次（数值应完全相同）
    f.allocLevel = full.allocLevel;
    f.bitsUsed = full.bitsUsed;
    f.bitsRemaining = full.bitsRemaining;
    f.minMnr = full.minMnr;
    f.mnr = full.mnr;
    return f;
  }

  /* ============================================================ 整轨分析与状态重算 */

  function normalizeDisabled(disabledByFrame) {
    const out = {};
    if (!disabledByFrame) return out;
    for (const k of Object.keys(disabledByFrame)) {
      const v = disabledByFrame[k];
      out[k] = v instanceof Set ? v : new Set(v || []);
    }
    return out;
  }

  /**
   * 整轨分析。
   * @param {Float64Array|number[]} samples 归一化样本
   * @param {object} params params.json 配置
   * @param {object} [opts] { sampleRate=48000, budget, disabledByFrame: {frameIndex: id[]|Set} }
   * @returns 可被 UI 直接使用、并可增量重算的 track 对象
   */
  function analyzeTrack(samples, params, opts) {
    opts = opts || {};
    const sampleRate = opts.sampleRate || params.sample_rate || 48000;
    const budget = opts.budget != null ? opts.budget : params.default_frame_bit_budget;
    const disabledByFrame = normalizeDisabled(opts.disabledByFrame);
    const n = samples.length;
    const hop = params.hop_size;
    const nfft = params.fft_size;
    const frameCount = Math.floor((n + hop - 1) / hop); // m*hop < n 的帧数 = ceil(n/hop)
    const window = makeWindow(nfft);
    const ranges = subbandRanges(params);

    const frames = new Array(frameCount);
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    for (let m = 0; m < frameCount; m++) {
      const start = m * hop;
      const frame = new Float64Array(nfft);
      for (let q = 0; q < nfft; q++) {
        const pos = start + q;
        if (pos < n) frame[q] = samples[pos]; // 末尾不足补零
      }
      const P = computeSpectrum(frame, params, window);
      const { candidates, consumed } = extractSources(P, params);
      const disabled = disabledByFrame[m] || new Set();
      const { active, all } = pruneSources(candidates, params, disabled);
      const { LTg } = computeLTg(active, params);
      const smr = computeSMR(P, LTg, ranges);
      const alloc = allocate(smr, params, budget);

      frames[m] = {
        frameIndex: m,
        startSample: start,
        startTime: start / sampleRate,
        P, LTg,
        smr,
        mnr: alloc.mnr,
        allocLevel: alloc.allocLevel,
        bitsUsed: alloc.bitsUsed,
        bitsRemaining: alloc.bitsRemaining,
        minMnr: alloc.minMnr,
        trace: alloc.trace,
        rawCandidates: candidates,
        candidates: all,
        active: active.map((c) => ({ id: c.id, index: c.index, spl: c.spl, type: c.type })),
        activeList: active, // 含审计字段的完整活动源（供曲线/表格）
        consumed,
      };
    }

    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    return {
      sampleRate,
      frameCount,
      budget,
      params,
      ranges,
      frames,
      disabledByFrame,
      analyzeMs: t1 - t0,
    };
  }

  /** 预算变化：仅重跑 32 子带分配（SMR 不变）。批量路径不生成轮次明细，
   *  选中帧的 trace 由 ensureFrameTrace 按需补算。 */
  function reallocateAll(track, budget) {
    track.budget = budget;
    for (const f of track.frames) {
      const alloc = allocate(f.smr, track.params, budget, false);
      f.allocLevel = alloc.allocLevel;
      f.bitsUsed = alloc.bitsUsed;
      f.bitsRemaining = alloc.bitsRemaining;
      f.minMnr = alloc.minMnr;
      f.mnr = alloc.mnr;
      f.trace = null;
    }
    return track;
  }

  /** 开关某帧的某个源后，从原始候选重跑删减→阈值→SMR→分配。 */
  function setSourceEnabled(track, frameIndex, sourceId, enabled) {
    const f = track.frames[frameIndex];
    if (!f) return track;
    if (!track.disabledByFrame[frameIndex]) track.disabledByFrame[frameIndex] = new Set();
    const set = track.disabledByFrame[frameIndex];
    if (enabled) set.delete(sourceId); else set.add(sourceId);

    const { active, all } = pruneSources(f.rawCandidates, track.params, set);
    const { LTg } = computeLTg(active, track.params);
    const smr = computeSMR(f.P, LTg, track.ranges);
    const alloc = allocate(smr, track.params, track.budget);
    f.LTg = LTg;
    f.smr = smr;
    f.mnr = alloc.mnr;
    f.allocLevel = alloc.allocLevel;
    f.bitsUsed = alloc.bitsUsed;
    f.bitsRemaining = alloc.bitsRemaining;
    f.minMnr = alloc.minMnr;
    f.trace = alloc.trace;
    f.candidates = all;
    f.active = active.map((c) => ({ id: c.id, index: c.index, spl: c.spl, type: c.type }));
    f.activeList = active;
    return track;
  }

  function resetFrameToggles(track, frameIndex) {
    if (track.disabledByFrame[frameIndex]) track.disabledByFrame[frameIndex].clear();
    return setSourceEnabled(track, frameIndex, '__none__', true);
  }

  /** 当前帧的逐条扩展曲线（UI 按需调用）。 */
  function frameCurves(track, frameIndex) {
    const f = track.frames[frameIndex];
    return computeSourceCurves(f.activeList, track.params);
  }

  /* ============================================================ §7 导出 */

  /** 生成 spec 第 7 节规定的导出对象（字段与顺序严格一致）。 */
  function buildExport(track) {
    return {
      sample_rate: track.sampleRate,
      frame_count: track.frameCount,
      frame_bit_budget: track.budget,
      frames: track.frames.map((f) => ({
        frame_index: f.frameIndex,
        maskers: f.active.map((m) => ({ index: m.index, spl: m.spl, type: m.type })),
        smr: f.smr.slice(),
        alloc_level: f.allocLevel.slice(),
        bits_used: f.bitsUsed,
        bits_remaining: f.bitsRemaining,
        min_mnr: f.minMnr,
      })),
    };
  }

  /** 审计明细导出：在 §7 结构上附加频谱/阈值/候选去向/分配轮次。 */
  function buildAuditExport(track) {
    const base = buildExport(track);
    base.frames = track.frames.map((f, i) => {
      const b = base.frames[i];
      const trace = f.trace || allocate(f.smr, track.params, track.budget, true).trace;
      return Object.assign({}, b, {
        start_sample: f.startSample,
        P: Array.from(f.P),
        LTg: Array.from(f.LTg),
        mnr: f.mnr.slice(),
        candidate_audit: f.candidates.map((c) => ({
          id: c.id, index: c.index, spl: c.spl, type: c.type,
          status: c.status, eliminated_by: c.eliminatedBy || null,
        })),
        alloc_trace: trace,
      });
    });
    return base;
  }

  return {
    // 主 API
    decodeWav,
    analyzeTrack,
    reallocateAll,
    ensureFrameTrace,
    setSourceEnabled,
    resetFrameToggles,
    frameCurves,
    buildExport,
    buildAuditExport,
    // 测试 / 高级用途
    fftRadix2,
    makeWindow,
    computeSpectrum,
    extractSources,
    pruneSources,
    computeLTg,
    spreadingValue,
    subbandRanges,
    computeSMR,
    upgradeCost,
    allocate,
    decideWinner,
    WavValidationError,
  };
});
