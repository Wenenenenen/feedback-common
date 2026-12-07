/*!
 * hum-core.js — 随参考电源相位去嗡的核心算法（无任何现成去嗡/陷波接口）
 *
 * 纯原生 JavaScript，UMD：浏览器挂 `window.HumCore`，Node 下
 * `require('./js/hum-core.js')`。
 *
 * 算法严格按包内 `约定.txt`：
 *   - 8 kHz 单声道 PCM16，最长 60 s（480000 帧）。
 *   - basis 为 16 行 × 6 列的 ×256 定点 cos/sin 基表；phase[n] ∈ [0,15]
 *     选择一行；列按谐波 1..3 的余弦、正弦交替排列，取前 2*harmonics 列，
 *     另加全 1 直流列。
 *   - 每个锁相段独立联合最小二乘拟合；标定区间为整帧左闭右开，区间并集
 *     等权（重叠只计一次）；标定为空时用整段。
 *   - 设计矩阵秩不足（方程无唯一解）时该段标记 singular，整段原样保留。
 *   - 扣除只用谐波项（直流参与拟合但不扣除）。
 *   - 帧权重 fade==0 → 1；否则 w = min(1, (n-start)/fade, (end-1-n)/fade)。
 *   - 全程精确有理数（BigInt）运算，直到扣除后的最后一步才舍入：
 *     半整数远离零，再限幅到 PCM16 [-32768, 32767]。
 *   - 段外（未锁相）帧原样通过。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.HumCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SAMPLE_RATE = 8000;
  const MAX_SECONDS = 60;
  const MAX_FRAMES = SAMPLE_RATE * MAX_SECONDS; // 48000
  const INT16_MIN = -32768;
  const INT16_MAX = 32767;
  const BASIS_ROWS = 16;
  const BASIS_COLS = 6;

  class HumError extends Error {
    constructor(message, code) {
      super(message);
      this.name = 'HumError';
      this.code = code || 'HUM_ERROR';
    }
  }

  /* ------------------------------------------------------------------ */
  /* WAV 解码 / 编码（仅 PCM16 单声道；解码器对块布局宽容）               */
  /* ------------------------------------------------------------------ */

  function decodeWav(input) {
    const u8 = input instanceof Uint8Array
      ? input
      : new Uint8Array(input.buffer || input);
    if (u8.length < 44) throw new HumError('WAV 文件过小，不是有效 PCM WAV', 'BAD_WAV');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const four = (off) => String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
    if (four(0) !== 'RIFF' || four(8) !== 'WAVE') {
      throw new HumError('不是 RIFF/WAVE 容器（请提供 PCM16 WAV）', 'BAD_WAV');
    }
    let off = 12;
    let fmt = null;
    let dataOff = -1;
    let dataSize = 0;
    while (off + 8 <= u8.length) {
      const id = four(off);
      const size = dv.getUint32(off + 4, true);
      const body = off + 8;
      if (id === 'fmt ') {
        if (body + 16 > u8.length) throw new HumError('fmt 块截断', 'BAD_WAV');
        fmt = {
          audioFormat: dv.getUint16(body + 0, true),
          channels: dv.getUint16(body + 2, true),
          sampleRate: dv.getUint32(body + 4, true),
          byteRate: dv.getUint32(body + 8, true),
          blockAlign: dv.getUint16(body + 12, true),
          bitsPerSample: dv.getUint16(body + 14, true),
          chunkSize: size,
        };
        // WAVE_FORMAT_EXTENSIBLE (0xFFFE)：校验子格式为 PCM（GUID 前两字节 01 00）
        if (fmt.audioFormat === 0xfffe && size >= 40 && body + 26 <= u8.length) {
          const subFormatCode = dv.getUint16(body + 24, true);
          if (subFormatCode !== 1) {
            throw new HumError('暂不支持 EXTENSIBLE 中的非 PCM 子格式', 'UNSUPPORTED_FORMAT');
          }
        }
      } else if (id === 'data') {
        dataOff = body;
        dataSize = size;
      }
      // 块按偶数字节对齐
      off = body + size + (size & 1);
      if (size === 0 || off <= body) break; // 防御异常块长度
    }
    if (!fmt) throw new HumError('WAV 缺少 fmt 块', 'BAD_WAV');
    if (dataOff < 0) throw new HumError('WAV 缺少 data 块', 'BAD_WAV');
    if (fmt.bitsPerSample !== 16) {
      throw new HumError(`仅支持 16-bit PCM（当前 ${fmt.bitsPerSample} bit）`, 'UNSUPPORTED_FORMAT');
    }
    if (fmt.channels !== 1) {
      throw new HumError(`仅支持单声道（当前 ${fmt.channels} 声道）`, 'UNSUPPORTED_CHANNELS');
    }
    const avail = Math.max(0, Math.min(dataSize, u8.length - dataOff));
    const n = Math.floor(avail / 2);
    const samples = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      samples[i] = dv.getInt16(dataOff + i * 2, true);
    }
    return {
      sampleRate: fmt.sampleRate,
      channels: fmt.channels,
      bitsPerSample: fmt.bitsPerSample,
      samples,
    };
  }

  /** 将 Int16 样本编码为 44 字节头的标准 PCM16 单声道 WAV（Uint8Array）。 */
  function encodeWav16(samples, sampleRate = SAMPLE_RATE) {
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
    dv.setUint32(16, 16, true); // fmt 块长度
    dv.setUint16(20, 1, true); // PCM
    dv.setUint16(22, 1, true); // 单声道
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * 2, true); // 字节率
    dv.setUint16(32, 2, true); // 块对齐
    dv.setUint16(34, 16, true); // 位深
    putStr(36, 'data');
    dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      let v = typeof samples[i] === 'number' ? samples[i] : Number(samples[i]);
      v = Math.round(v);
      if (v > INT16_MAX) v = INT16_MAX;
      else if (v < INT16_MIN) v = INT16_MIN;
      dv.setInt16(44 + i * 2, v, true);
    }
    return new Uint8Array(buf);
  }

  /* ------------------------------------------------------------------ */
  /* 区间工具：整数半开区间并集，重叠/相邻合并（重叠只计一次）            */
  /* ------------------------------------------------------------------ */

  function mergeIntervals(intervals) {
    const iv = (Array.isArray(intervals) ? intervals : [])
      .map((it) => [Math.trunc(Number(it[0])), Math.trunc(Number(it[1]))])
      .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
      .sort((p, q) => (p[0] - q[0]) || (p[1] - q[1]));
    const out = [];
    for (const [a, b] of iv) {
      const last = out[out.length - 1];
      if (!last || a > last[1]) out.push([a, b]);
      else if (b > last[1]) last[1] = b;
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* BigInt 精确有理数                                                    */
  /* ------------------------------------------------------------------ */

  function bigAbs(x) { return x < 0n ? -x : x; }

  function bigGcd(a, b) {
    a = bigAbs(a);
    b = bigAbs(b);
    while (b) { const t = a % b; a = b; b = t; }
    return a;
  }

  /** 规范化有理数 {n, d}，d>0，约分。零统一为 {0,1}。 */
  function rat(n, d) {
    n = BigInt(n);
    d = BigInt(d);
    if (d === 0n) throw new HumError('有理数分母为 0', 'MATH');
    if (d < 0n) { n = -n; d = -d; }
    if (n === 0n) return { n: 0n, d: 1n };
    const g = bigGcd(n, d);
    return { n: n / g, d: d / g };
  }
  const R0 = () => ({ n: 0n, d: 1n });
  const R1 = () => ({ n: 1n, d: 1n });
  const radd = (a, b) => rat(a.n * b.d + b.n * a.d, a.d * b.d);
  const rsub = (a, b) => rat(a.n * b.d - b.n * a.d, a.d * b.d);
  const rmul = (a, b) => rat(a.n * b.n, a.d * b.d);
  const rdiv = (a, b) => {
    if (b.n === 0n) throw new HumError('有理数除零', 'MATH');
    return rat(a.n * b.d, a.d * b.n);
  };
  function ratMin(a, b) {
    return a.n * b.d <= b.n * a.d ? a : b;
  }
  function ratToNumber(a) {
    return Number(a.n) / Number(a.d);
  }

  /**
   * 精确舍入：半整数远离零。输入有理数 pre（{n,d}，d>0），返回舍入后的
   * BigInt 整数。正侧取 floor(abs(pre) + 1/2)；负侧取负的正侧结果，
   * 因此 -963.5 -> -964。
   */
  function roundHalfAwayRat(pre) {
    if (pre.n >= 0n) {
      // floor(pre + 1/2) = floor((2n + d) / (2d))，BigInt 除法向零取整，
      // 对非负分子即向下取整。
      return (2n * pre.n + pre.d) / (2n * pre.d);
    }
    const an = -pre.n;
    const q = (2n * an + pre.d) / (2n * pre.d);
    return -q;
  }

  /** pre 是否恰为半整数（用于报告/测试）。 */
  function isExactHalf(pre) {
    const num2 = 2n * pre.n;
    if (num2 % pre.d !== 0n) return false;
    const q = num2 / pre.d;
    return q % 2n !== 0n;
  }

  /* ------------------------------------------------------------------ */
  /* 最小二乘拟合（正规方程 + 精确分数高斯消元）                          */
  /* ------------------------------------------------------------------ */

  /**
   * @param {number[][]} rows 整数设计行（每行 p 列）
   * @param {number[]} ys     标定帧原始码
   * @param {number} p        列数 = 1 + 2H
   * @returns {{ok:true, beta:Array<{n:bigint,d:bigint}>, rank:number}
   *          |{ok:false, rank:number, reason:string}}
   */
  function solveLeastSquaresExact(rows, ys, p) {
    const m = rows.length;
    if (m < p) return { ok: false, rank: m, reason: `标定样本 ${m} < 参数数 ${p}` };
    // 正规方程 A = X^T X, b = X^T y，全部 BigInt 整数累加
    const A = Array.from({ length: p }, () => new Array(p).fill(0n));
    const b = new Array(p).fill(0n);
    for (let r = 0; r < m; r++) {
      const xr = rows[r];
      const yr = BigInt(Math.trunc(ys[r]));
      for (let i = 0; i < p; i++) {
        const xi = BigInt(Math.trunc(xr[i]));
        b[i] += xi * yr;
        const Ai = A[i];
        for (let j = 0; j < p; j++) {
          Ai[j] += xi * BigInt(Math.trunc(xr[j]));
        }
      }
    }
    // 转有理数增广矩阵并高斯-若尔当消元
    const M = A.map((row, i) => row.map((v) => ({ n: v, d: 1n })).concat([{ n: b[i], d: 1n }]));
    let rank = 0;
    for (let col = 0; col < p; col++) {
      let piv = -1;
      for (let r = col; r < p; r++) {
        if (M[r][col].n !== 0n) { piv = r; break; }
      }
      if (piv === -1) {
        return { ok: false, rank, reason: `设计矩阵秩不足（秩 ${rank} < ${p}），方程无唯一解` };
      }
      const tmp = M[col]; M[col] = M[piv]; M[piv] = tmp;
      const pv = M[col][col];
      for (let j = col; j <= p; j++) M[col][j] = rdiv(M[col][j], pv);
      for (let r = 0; r < p; r++) {
        if (r === col) continue;
        const factor = M[r][col];
        if (factor.n === 0n) continue;
        for (let j = col; j <= p; j++) {
          M[r][j] = rsub(M[r][j], rmul(factor, M[col][j]));
        }
      }
      rank++;
    }
    return { ok: true, beta: M.map((row) => row[p]), rank };
  }

  /**
   * 直接从标定帧累加正规方程并精确求解（避免为 48 万帧物化设计矩阵）。
   * 设计列：[1, basis[phase[k]][0..2h-1]]。
   */
  function fitSegmentFromFrames({ basis, phase, h, calFrames, samples }) {
    const p = 1 + 2 * h;
    const m = calFrames.length;
    if (m < p) return { ok: false, rank: m, reason: `标定样本 ${m} < 参数数 ${p}` };
    const A = Array.from({ length: p }, () => new Array(p).fill(0n));
    const b = new Array(p).fill(0n);
    // 每帧的设计列值（小整数）；列 0 恒为 1
    for (let fi = 0; fi < m; fi++) {
      const k = calFrames[fi];
      const brow = basis[phase[k]];
      const x0 = 1n;
      const x = [x0];
      for (let j = 0; j < 2 * h; j++) x.push(BigInt(Math.trunc(brow[j])));
      const yv = BigInt(Math.trunc(samples[k]));
      for (let i = 0; i < p; i++) {
        const xi = x[i];
        b[i] += xi * yv;
        const Ai = A[i];
        for (let j = 0; j < p; j++) {
          Ai[j] += xi * x[j];
        }
      }
    }
    // 正规方程对称；消元时只需要完整上三角（A[j][i] 已同步）。转增广有理数矩阵。
    const M = A.map((row, i) => row.map((v) => ({ n: v, d: 1n })).concat([{ n: b[i], d: 1n }]));
    let rank = 0;
    for (let col = 0; col < p; col++) {
      let piv = -1;
      for (let r = col; r < p; r++) {
        if (M[r][col].n !== 0n) { piv = r; break; }
      }
      if (piv === -1) {
        return { ok: false, rank, reason: `设计矩阵秩不足（秩 ${rank} < ${p}），方程无唯一解` };
      }
      const tmp = M[col]; M[col] = M[piv]; M[piv] = tmp;
      const pv = M[col][col];
      for (let j = col; j <= p; j++) M[col][j] = rdiv(M[col][j], pv);
      for (let r = 0; r < p; r++) {
        if (r === col) continue;
        const factor = M[r][col];
        if (factor.n === 0n) continue;
        for (let j = col; j <= p; j++) {
          M[r][j] = rsub(M[r][j], rmul(factor, M[col][j]));
        }
      }
      rank++;
    }
    return { ok: true, beta: M.map((row) => row[p]), rank };
  }

  /* ------------------------------------------------------------------ */
  /* 参考数据校验                                                          */
  /* ------------------------------------------------------------------ */

  function validateReference(ref, n) {
    if (!ref || typeof ref !== 'object') throw new HumError('reference.json 不是对象', 'BAD_REF');
    const basis = ref.basis;
    if (!Array.isArray(basis) || basis.length !== BASIS_ROWS) {
      throw new HumError(`basis 必须是 ${BASIS_ROWS} 行基表`, 'BAD_REF');
    }
    for (let i = 0; i < BASIS_ROWS; i++) {
      const row = basis[i];
      if (!Array.isArray(row) || row.length < BASIS_COLS ||
          row.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new HumError(`basis 第 ${i} 行必须含至少 ${BASIS_COLS} 个数值`, 'BAD_REF');
      }
    }
    const phase = ref.phase;
    if (!Array.isArray(phase) || phase.length !== n) {
      throw new HumError(`phase 长度（${Array.isArray(phase) ? phase.length : '?'}）必须与录音帧数（${n}）相等`, 'BAD_REF');
    }
    for (let i = 0; i < n; i++) {
      const v = phase[i];
      if (!Number.isInteger(v) || v < 0 || v >= BASIS_ROWS) {
        throw new HumError(`phase[${i}] = ${v} 超出 0..15 索引范围`, 'BAD_REF');
      }
    }
    if (!Array.isArray(ref.segments) || ref.segments.length === 0) {
      throw new HumError('reference.json 缺少非空 segments 锁相段列表', 'BAD_REF');
    }
    const seen = [];
    for (let i = 0; i < ref.segments.length; i++) {
      const seg = ref.segments[i];
      const s = Math.trunc(Number(seg.start));
      const e = Math.trunc(Number(seg.end));
      const fade = Math.trunc(Number(seg.fade));
      if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e > n || s >= e) {
        throw new HumError(`段 #${i} 范围无效：[${seg.start}, ${seg.end})，帧数 ${n}`, 'BAD_SEGMENT');
      }
      if (!Number.isInteger(fade) || fade < 0) {
        throw new HumError(`段 #${i} 的 fade 必须是非负整数（当前 ${seg.fade}）`, 'BAD_SEGMENT');
      }
      for (const iv of (seg.calibration || [])) {
        const a = Math.trunc(Number(iv[0]));
        const b = Math.trunc(Number(iv[1]));
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < s || b > e || a >= b) {
          throw new HumError(`段 #${i} 标定区间 [${iv[0]}, ${iv[1]}) 必须是段内合法整帧左闭右开区间`, 'BAD_CAL');
        }
      }
      for (const [ps, pe] of seen) {
        if (s < pe && ps < e) {
          throw new HumError(`段 #${i} [${s},${e}) 与段 [${ps},${pe}) 重叠（约定段不重叠）`, 'BAD_SEGMENT');
        }
      }
      seen.push([s, e]);
    }
    return ref;
  }

  /* ------------------------------------------------------------------ */
  /* 主处理                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * 处理一个校音包。
   * @param {object} input
   * @param {Int16Array|number[]} input.samples 原始 PCM16 码（长度 n）
   * @param {number} [input.sampleRate=8000]
   * @param {object} input.ref 解析后的 reference.json
   * @param {number} [input.harmonics] 覆盖谐波组数 1..3；默认 ref.harmonics
   * @returns {{output:Int16Array, sampleRate:number, n:number,
   *            harmonics:number, segments:Array<object>}}
   */
  function processCase(input) {
    if (!input || !input.samples) throw new HumError('缺少样本数据', 'BAD_INPUT');
    const sampleRate = input.sampleRate || SAMPLE_RATE;
    if (sampleRate !== SAMPLE_RATE) {
      throw new HumError(`仅支持 ${SAMPLE_RATE} Hz 采样率（当前 ${sampleRate} Hz）`, 'BAD_RATE');
    }
    const src = input.samples instanceof Int16Array ? input.samples : Int16Array.from(input.samples);
    const n = src.length;
    if (n === 0) throw new HumError('录音为空', 'BAD_INPUT');
    if (n > MAX_FRAMES) {
      throw new HumError(`录音为 ${(n / SAMPLE_RATE).toFixed(1)} 秒，超过 60 秒上限（${MAX_FRAMES} 帧）`, 'TOO_LONG');
    }
    const ref = validateReference(input.ref, n);
    let h = input.harmonics !== undefined && input.harmonics !== null
      ? Math.trunc(Number(input.harmonics))
      : Math.trunc(Number(ref.harmonics || 3));
    if (!Number.isInteger(h) || h < 1 || h > 3) {
      throw new HumError(`谐波组数必须是 1..3（当前 ${input.harmonics ?? ref.harmonics}）`, 'BAD_H');
    }

    const output = new Int16Array(src); // 原样拷贝；未处理帧保持原码
    const reports = [];

    for (let si = 0; si < ref.segments.length; si++) {
      const seg = ref.segments[si];
      const s = Math.trunc(Number(seg.start));
      const e = Math.trunc(Number(seg.end));
      const fade = Math.trunc(Number(seg.fade));
      const calMerged = mergeIntervals(seg.calibration);
      const calIntervals = calMerged.length ? calMerged : [[s, e]];
      const calFrames = [];
      for (const [a, b] of calIntervals) {
        for (let k = a; k < b; k++) calFrames.push(k);
      }

      const p = 1 + 2 * h;
      const fit = fitSegmentFromFrames({ basis: ref.basis, phase: ref.phase, h, calFrames, samples: src });

      const report = {
        index: si,
        start: s,
        end: e,
        fade,
        harmonics: h,
        calibration: calIntervals.map(([a, b]) => [a, b]),
        calibrationRaw: Array.isArray(seg.calibration) ? seg.calibration.map((iv) => [iv[0], iv[1]]) : [],
        calFrames: calFrames.length,
        columns: p,
        rank: fit.rank,
        status: fit.ok ? 'ok' : 'singular',
        reason: fit.ok ? null : fit.reason,
        beta: null,          // number[]：[DC, h1cos, h1sin, ...]（基表单位）
        betaExact: null,     // string[]
        tieFrames: 0,
        processedFrames: 0,
        subtractedRms: 0,    // 实际扣减量 w*hsum 的 RMS（PCM 码）
      };

      if (!fit.ok) {
        // 方程无唯一解：标出该段，整段原样保留（output 已是原码拷贝）
        reports.push(report);
        continue;
      }

      report.beta = fit.beta.map(ratToNumber);
      report.betaExact = fit.beta.map((q) => `${q.n.toString()}/${q.d.toString()}`);

      // 把所有系数写成公共分母 D：beta_j = c_j / D（BigInt 精确）。
      // 于是每帧扣除前值可合并为单个有理数，避免逐帧约分：
      //   hsum = HN / D，w = wn / wd，
      //   pre  = y - (wn/wd)(HN/D) = (y*wd*D - wn*HN) / (wd*D)
      let D = 1n;
      for (const bq of fit.beta) D = (D / bigGcd(D, bq.d)) * bq.d; // lcm
      const c = fit.beta.map((bq) => bq.n * (D / bq.d));

      let humSqSum = 0;
      const Df = Number(D); // 仅用于 RMS 浮点统计；D 过大时退化为 Infinity 也不影响输出
      for (let k = s; k < e; k++) {
        const brow = ref.basis[ref.phase[k]];
        let HN = 0n;
        for (let j = 0; j < 2 * h; j++) HN += c[1 + j] * BigInt(Math.trunc(brow[j]));

        // w = min(1, (k-s)/fade, (e-1-k)/fade)，直接取最小项的分子/分母（不约分）
        let wn = 1n;
        let wd = 1n;
        if (fade !== 0) {
          const lN = BigInt(k - s);
          const lD = BigInt(fade);
          const rN = BigInt(e - 1 - k);
          const rD = BigInt(fade);
          if (lN * wd < wn * lD) { wn = lN; wd = lD; } // 左侧项 < 当前最优
          if (rN * wd < wn * rD) { wn = rN; wd = rD; } // 右侧项 < 当前最优
        }

        const PD = wd * D;
        const PN = BigInt(src[k]) * PD - wn * HN;
        const pre = { n: PN, d: PD };

        if (isExactHalf(pre)) report.tieFrames++;

        let q = roundHalfAwayRat(pre);
        if (q > BigInt(INT16_MAX)) q = BigInt(INT16_MAX);
        else if (q < BigInt(INT16_MIN)) q = BigInt(INT16_MIN);
        output[k] = Number(q);
        report.processedFrames++;

        const hw = (Number(wn) / Number(wd)) * (Number(HN) / Df);
        humSqSum += hw * hw;
      }
      report.subtractedRms = Math.sqrt(humSqSum / (e - s));
      reports.push(report);
    }

    return {
      output,
      sampleRate,
      n,
      harmonics: h,
      segments: reports,
    };
  }

  /** 统计辅助：RMS / 峰值 / 均值（直流偏置）。 */
  function signalStats(samples) {
    let sq = 0;
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      sq += v * v;
      sum += v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    return { rms: Math.sqrt(sq / samples.length), peak, mean: sum / samples.length };
  }

  return {
    // constants
    SAMPLE_RATE, MAX_SECONDS, MAX_FRAMES, INT16_MIN, INT16_MAX,
    HumError,
    // wav
    decodeWav, encodeWav16,
    // intervals / math
    mergeIntervals, rat, roundHalfAwayRat, isExactHalf, solveLeastSquaresExact,
    // main
    validateReference, processCase, signalStats,
  };
});
