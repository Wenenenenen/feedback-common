/*
 * motion-band.js —  masked micro-motion magnification core.
 *
 * Rules (from the sample package's 约定):
 *  - frames' pixels are row-major 8-bit gray, null = missing; cut=true opens a new shot.
 *  - For each valid pixel, background = mean of all in-image valid pixels (center included)
 *    in the 3×3 neighborhood of that frame. diff = original − background.
 *  - Short/long temporal windows are centered on the target frame, radius in frames, both
 *    ends included. Each direction stops at a cut or at the first frame where this pixel
 *    is missing.
 *  - increment = gain × (short-window diff mean − long-window diff mean), clamped to ±cap,
 *    added back to the original code, clamped to 0..255, then rounded half-up. Missing
 *    stays missing.
 *
 * Arithmetic is exact: each diff is a rational with denominator dividing 2520
 * (lcm of 1..9, the possible 3×3 valid counts), so diffs are stored as integers
 * diffK = diff × 2520 and all window sums are exact integers; the only rounding
 * is the final half-up rounding, done in integer arithmetic.
 *
 * Runs in the browser (window.MotionBand) and in Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MotionBand = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_TOTAL_PIXELS = 4000000; // 累计最多 400 万灰度像素
  var DEN = 2520; // lcm(1..9)：3×3 窗口有效点数的可能取值都整除它

  /**
   * Validate an imported package and normalize it into typed arrays.
   * Throws Error with a Chinese message on any rule violation.
   * Returns { w, h, F, N, data, valid, cut, params }.
   */
  function load(pkg) {
    if (!pkg || typeof pkg !== 'object') throw new Error('导入内容不是 JSON 对象');
    var w = pkg.w, h = pkg.h;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
      throw new Error('w/h 必须是正整数');
    }
    var frames = pkg.frames;
    if (!Array.isArray(frames) || frames.length === 0) throw new Error('frames 必须是非空数组');
    var N = w * h;
    var F = frames.length;
    var total = N * F;
    if (total > MAX_TOTAL_PIXELS) {
      throw new Error('累计像素 ' + total + ' 超过上限 ' + MAX_TOTAL_PIXELS + '（400 万）');
    }
    var data = new Uint8Array(total);
    var valid = new Uint8Array(total);
    var cut = new Uint8Array(F);
    for (var f = 0; f < F; f++) {
      var fr = frames[f];
      if (!fr || !Array.isArray(fr.pixels) || fr.pixels.length !== N) {
        throw new Error('第 ' + f + ' 帧 pixels 长度应为 ' + N);
      }
      cut[f] = fr.cut ? 1 : 0;
      var px = fr.pixels, base = f * N;
      for (var i = 0; i < N; i++) {
        var v = px[i];
        if (v === null) continue; // 缺测
        if (!Number.isInteger(v) || v < 0 || v > 255) {
          throw new Error('第 ' + f + ' 帧第 ' + i + ' 像素非法：' + v);
        }
        data[base + i] = v;
        valid[base + i] = 1;
      }
    }
    return {
      w: w, h: h, F: F, N: N, total: total,
      data: data, valid: valid, cut: cut,
      params: { short: pkg.short, long: pkg.long, gain: pkg.gain, cap: pkg.cap }
    };
  }

  function checkParams(p) {
    var names = { short: '短半径', long: '长半径', gain: '增益', cap: '限幅' };
    for (var k in names) {
      if (!Number.isInteger(p[k])) throw new Error(names[k] + ' 必须是整数');
    }
    if (p.short < 0 || p.short > 64) throw new Error('短半径须在 0 至 64');
    if (p.long < 0 || p.long > 64) throw new Error('长半径须在 0 至 64');
    if (p.short > p.long) throw new Error('短半径不能大于长半径');
    if (p.gain < 0 || p.gain > 8) throw new Error('增益须在 0 至 8');
    if (p.cap < 0 || p.cap > 255) throw new Error('限幅须在 0 至 255');
  }

  /** shotStart/shotEnd per frame (cut=true opens a new shot at that frame). */
  function buildShotIndex(ctx) {
    var F = ctx.F, cut = ctx.cut;
    var shotStart = new Int32Array(F);
    var shotEnd = new Int32Array(F);
    var s = 0;
    for (var f = 0; f < F; f++) {
      if (cut[f]) s = f;
      shotStart[f] = s;
    }
    var e = F - 1;
    for (f = F - 1; f >= 0; f--) {
      shotEnd[f] = e;
      if (cut[f]) e = f - 1;
    }
    ctx.shotStart = shotStart;
    ctx.shotEnd = shotEnd;
  }

  /**
   * Per-frame 3×3 valid-neighborhood background; diff stored exactly as
   * diffK = (original − background) × DEN, an integer. Fills ctx.diffK (Int32Array).
   */
  function buildDiffs(ctx) {
    var w = ctx.w, h = ctx.h, F = ctx.F, N = ctx.N;
    var data = ctx.data, valid = ctx.valid;
    var diffK = new Int32Array(ctx.total);
    var W1 = w + 1;
    var sum = new Float64Array(W1 * (h + 1));
    var cnt = new Int32Array(W1 * (h + 1));
    for (var f = 0; f < F; f++) {
      var base = f * N;
      sum.fill(0);
      cnt.fill(0);
      for (var y = 0; y < h; y++) {
        var rowAcc = 0, rowCnt = 0;
        var r0 = base + y * w;
        var sRow = (y + 1) * W1, sRowUp = y * W1;
        for (var x = 0; x < w; x++) {
          var i = r0 + x;
          if (valid[i]) { rowAcc += data[i]; rowCnt += 1; }
          sum[sRow + x + 1] = sum[sRowUp + x + 1] + rowAcc;
          cnt[sRow + x + 1] = cnt[sRowUp + x + 1] + rowCnt;
        }
      }
      for (y = 0; y < h; y++) {
        var y0 = y > 0 ? y - 1 : 0;
        var y1 = y + 1 < h ? y + 1 : h - 1;
        r0 = base + y * w;
        for (x = 0; x < w; x++) {
          i = r0 + x;
          if (!valid[i]) continue;
          var x0 = x > 0 ? x - 1 : 0;
          var x1 = x + 1 < w ? x + 1 : w - 1;
          var A = y0 * W1 + x0, B = y0 * W1 + x1 + 1;
          var C = (y1 + 1) * W1 + x0, D = (y1 + 1) * W1 + x1 + 1;
          var s = sum[D] - sum[B] - sum[C] + sum[A];
          var c = cnt[D] - cnt[B] - cnt[C] + cnt[A];
          diffK[i] = data[i] * DEN - s * (DEN / c); // 精确整数
        }
      }
    }
    ctx.diffK = diffK;
  }

  /**
   * Combine exact window sums into the final output code.
   * sSumK/lSumK: sums of diffK over the short/long windows; sCnt/lCnt: frame counts.
   * increment = gain × (sSumK/(DEN·sCnt) − lSumK/(DEN·lCnt)), clamped to ±cap,
   * added to orig, clamped to 0..255, rounded half-up — all in exact integer math.
   */
  function finalize(orig, sSumK, sCnt, lSumK, lCnt, gain, cap) {
    var num = gain * (sSumK * lCnt - lSumK * sCnt); // 增量分子（分母 den）
    var den = DEN * sCnt * lCnt;
    var capNum = cap * den;
    if (num > capNum) num = capNum; else if (num < -capNum) num = -capNum;
    var vN = orig * den + num;
    if (vN < 0) vN = 0;
    var maxN = 255 * den;
    if (vN > maxN) vN = maxN;
    return Math.floor((2 * vN + den) / (2 * den)); // 就近舍入，半值向上（仅此一处舍入）
  }

  /**
   * Run the magnification. ctx comes from load(); shot index and diffs are cached
   * across recomputes with different params.
   * Returns { out: Uint8Array, ms: number } — out holds valid pixels only; check ctx.valid.
   */
  function compute(ctx, params) {
    checkParams(params);
    if (!ctx.shotStart) buildShotIndex(ctx);
    if (!ctx.diffK) buildDiffs(ctx);
    var t0 = (typeof performance !== 'undefined' ? performance : Date).now();

    var F = ctx.F, N = ctx.N, valid = ctx.valid, diffK = ctx.diffK;
    var cut = ctx.cut;
    var out = new Uint8Array(ctx.total);
    var rS = params.short, rL = params.long, gain = params.gain, cap = params.cap;

    // Per-shot, per-pixel contiguous valid runs + prefix sums of diffK along time.
    var f0 = 0;
    while (f0 < F) {
      var f1 = f0;
      while (f1 + 1 < F && !cut[f1 + 1]) f1++;
      var L = f1 - f0 + 1;
      var csum = new Float64Array(L + 1); // 整数前缀和，float64 在 2^53 内精确
      var runLo = new Int32Array(L);
      var runHi = new Int32Array(L);
      var ok = new Uint8Array(L);
      for (var p = 0; p < N; p++) {
        var acc = 0, rs = -1;
        csum[0] = 0;
        for (var i = 0; i < L; i++) {
          var idx = (f0 + i) * N + p;
          if (valid[idx]) {
            ok[i] = 1;
            acc += diffK[idx];
            if (rs < 0) rs = i;
            runLo[i] = rs;
            runHi[i] = -1; // closed later
          } else {
            ok[i] = 0;
            if (rs >= 0) {
              for (var j = rs; j < i; j++) runHi[j] = i - 1;
              rs = -1;
            }
          }
          csum[i + 1] = acc;
        }
        if (rs >= 0) {
          for (j = rs; j < L; j++) runHi[j] = L - 1;
        }
        for (i = 0; i < L; i++) {
          if (!ok[i]) continue;
          idx = (f0 + i) * N + p;
          // 短窗：[i-rS, i+rS] 收缩到该点连续有效且不跨镜头的范围
          var lo = i - rS; if (lo < runLo[i]) lo = runLo[i];
          var hi = i + rS; if (hi > runHi[i]) hi = runHi[i];
          var sSum = csum[hi + 1] - csum[lo], sCnt = hi - lo + 1;
          // 长窗同理
          lo = i - rL; if (lo < runLo[i]) lo = runLo[i];
          hi = i + rL; if (hi > runHi[i]) hi = runHi[i];
          var lSum = csum[hi + 1] - csum[lo], lCnt = hi - lo + 1;
          out[idx] = finalize(ctx.data[idx], sSum, sCnt, lSum, lCnt, gain, cap);
        }
      }
      f0 = f1 + 1;
    }
    var t1 = (typeof performance !== 'undefined' ? performance : Date).now();
    return { out: out, ms: t1 - t0 };
  }

  /**
   * Inspect one pixel of one frame after compute(): original, background, diff,
   * the actual short/long window frame ranges and means, and the increment.
   * Returns { missing: true } for a missing pixel.
   */
  function inspect(ctx, params, f, p) {
    checkParams(params);
    var idx = f * ctx.N + p;
    if (!ctx.valid[idx]) return { missing: true };
    var w = ctx.w, h = ctx.h;
    var x = p % w, y = (p / w) | 0;
    var y0 = y > 0 ? y - 1 : 0, y1 = y + 1 < h ? y + 1 : h - 1;
    var x0 = x > 0 ? x - 1 : 0, x1 = x + 1 < w ? x + 1 : w - 1;
    var s = 0, c = 0;
    for (var yy = y0; yy <= y1; yy++) {
      for (var xx = x0; xx <= x1; xx++) {
        var ii = f * ctx.N + yy * w + xx;
        if (ctx.valid[ii]) { s += ctx.data[ii]; c++; }
      }
    }
    var bg = s / c;
    // contiguous valid run within the shot around frame f
    var lo = f, hi = f;
    while (lo - 1 >= ctx.shotStart[f] && ctx.valid[(lo - 1) * ctx.N + p]) lo--;
    while (hi + 1 <= ctx.shotEnd[f] && ctx.valid[(hi + 1) * ctx.N + p]) hi++;
    function win(r) {
      var a = Math.max(f - r, lo), b = Math.min(f + r, hi);
      var sumK = 0;
      for (var g = a; g <= b; g++) sumK += ctx.diffK[g * ctx.N + p];
      return { from: a, to: b, count: b - a + 1, sumK: sumK, mean: sumK / (DEN * (b - a + 1)) };
    }
    var ws = win(params.short), wl = win(params.long);
    var out = finalize(ctx.data[idx], ws.sumK, ws.count, wl.sumK, wl.count,
                       params.gain, params.cap);
    var incRaw = params.gain * (ws.mean - wl.mean);
    var inc = Math.max(-params.cap, Math.min(params.cap, incRaw));
    return {
      missing: false, x: x, y: y, frame: f,
      original: ctx.data[idx], bgCount: c, background: bg, diff: ctx.data[idx] - bg,
      runFrom: lo, runTo: hi,
      shortWin: ws, longWin: wl,
      incRaw: incRaw, incClamped: inc,
      out: out
    };
  }

  /** Serialize a compute result back into the package schema (nulls preserved). */
  function toJSON(ctx, params, out) {
    var frames = [];
    for (var f = 0; f < ctx.F; f++) {
      var px = new Array(ctx.N);
      var base = f * ctx.N;
      for (var i = 0; i < ctx.N; i++) {
        px[i] = ctx.valid[base + i] ? out[base + i] : null;
      }
      frames.push({ cut: !!ctx.cut[f], pixels: px });
    }
    return {
      w: ctx.w, h: ctx.h,
      short: params.short, long: params.long, gain: params.gain, cap: params.cap,
      frames: frames
    };
  }

  return {
    MAX_TOTAL_PIXELS: MAX_TOTAL_PIXELS,
    DEN: DEN,
    load: load,
    checkParams: checkParams,
    compute: compute,
    inspect: inspect,
    toJSON: toJSON
  };
});
