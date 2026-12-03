/*!
 * solver.js — dropout-covariance-repair numerical core (UMD).
 *
 * Exact formulation from samples/dropout-repair-cases.zip / guide.txt:
 *
 *   x[n] in R^2 are PCM code values; x[m] = 0 outside [0, N).
 *   mask: half-open [ch, start, end) records, union per channel.
 *   known in-domain samples are fixed; union-mask points are the variables.
 *   A[k], k=1..p : 2x2 coupling matrices (JSON "a" is ordered lag 1..p).
 *   r[n] = x[n] - sum_{k=1..p} A[k] x[n-k],  n = 0 .. N+p-1
 *          (boundary zeros + tail rows n >= N all participate)
 *   J = sum_n sum_c w[c] r[n,c]^2 + lambda * sum_{missing i} x_i^2
 *
 * The normal equations H u = b are assembled as a banded SPD system
 * (frame-major interleaved ordering gives lower bandwidth 2p+1) and solved
 * with an in-place banded Cholesky plus two rounds of iterative refinement.
 * No audio-repair API is used; this is a plain quadratic solver.
 *
 * Works in Node (module.exports), browser classic script (DropoutSolver)
 * and Web Worker (importScripts).
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.DropoutSolver = factory();
})(typeof self !== "undefined" ? self : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  var LIMITS = {
    sampleRate: 48000,
    channels: 2,
    maxSeconds: 60,
    maxFrames: 48000 * 60,          // 2,880,000
    maxOrder: 12,
    maxMissingCodes: 100000,
    aMaxAbs: 4,
    weightMin: 1, weightMax: 8,
    lambdaMin: 0.001, lambdaMax: 4
  };

  function ValidationError(errors) {
    this.name = "ValidationError";
    this.errors = Array.isArray(errors) ? errors : [{ path: "$", message: String(errors) }];
    this.message = this.errors.map(function (e) { return (e.path ? e.path + ": " : "") + e.message; }).join("；");
  }
  ValidationError.prototype = Object.create(Error.prototype);
  ValidationError.prototype.constructor = ValidationError;

  function num(v) { return typeof v === "number" && isFinite(v); }
  function int(v) { return typeof v === "number" && Number.isInteger(v); }

  /* ------------------------------------------------------------------ */
  /* JSON / project validation with precise field paths                 */
  /* ------------------------------------------------------------------ */

  function validateModel(model, errors, prefix) {
    prefix = prefix || "";
    if (!model || typeof model !== "object" || Array.isArray(model)) {
      errors.push({ path: prefix + "model", message: "必须是对象，含 a / w / lambda" });
      return null;
    }
    var a = model.a, w = model.w, lambda = model.lambda;

    if (!Array.isArray(a) || a.length < 1) {
      errors.push({ path: prefix + "a", message: "必须是非空数组，依次为滞后 1..p 的 2×2 矩阵（p≤12）" });
    } else if (a.length > LIMITS.maxOrder) {
      errors.push({ path: prefix + "a", message: "阶数 p=" + a.length + " 超过上限 " + LIMITS.maxOrder });
    } else {
      var p = a.length;
      for (var k = 0; k < p; k++) {
        var M = a[k];
        if (!Array.isArray(M) || M.length !== 2) {
          errors.push({ path: prefix + "a[" + k + "]", message: "必须是 2×2 矩阵" });
          continue;
        }
        for (var r = 0; r < 2; r++) {
          var row = M[r];
          if (!Array.isArray(row) || row.length !== 2) {
            errors.push({ path: prefix + "a[" + k + "][" + r + "]", message: "必须是长度 2 的行" });
            continue;
          }
          for (var c = 0; c < 2; c++) {
            var v = row[c];
            if (!num(v)) {
              errors.push({ path: prefix + "a[" + k + "][" + r + "][" + c + "]", message: "必须是有限数" });
            } else if (Math.abs(v) > LIMITS.aMaxAbs + 1e-12) {
              errors.push({ path: prefix + "a[" + k + "][" + r + "][" + c + "]",
                message: "元素绝对值 " + Math.abs(v) + " 超过上限 " + LIMITS.aMaxAbs });
            }
          }
        }
      }
    }

    if (!Array.isArray(w) || w.length !== 2) {
      errors.push({ path: prefix + "w", message: "必须是恰含两个整数的数组 [w0,w1]" });
    } else {
      for (var c2 = 0; c2 < 2; c2++) {
        var wv = w[c2];
        if (!int(wv) || wv < LIMITS.weightMin || wv > LIMITS.weightMax) {
          errors.push({ path: prefix + "w[" + c2 + "]",
            message: "权重必须是 " + LIMITS.weightMin + ".." + LIMITS.weightMax + " 的整数，当前为 " + JSON.stringify(wv) });
        }
      }
    }

    if (!num(lambda) || lambda < LIMITS.lambdaMin - 1e-12 || lambda > LIMITS.lambdaMax + 1e-12) {
      errors.push({ path: prefix + "lambda",
        message: "正则系数必须是 [" + LIMITS.lambdaMin + ", " + LIMITS.lambdaMax + "] 内的有限数，当前为 " + JSON.stringify(lambda) });
    }

    if (errors.some(function (e) { return e.path.indexOf(prefix + "a") === 0 || e.path.indexOf(prefix + "w") === 0 || e.path === prefix + "lambda"; })) {
      return null;
    }
    return {
      p: a.length,
      a: a.map(function (M) { return M.map(function (row) { return row.slice(); }); }),
      w: [w[0] | 0, w[1] | 0],
      lambda: lambda
    };
  }

  /** Parse the package fit.json schema: {holes, a, w, lambda}. */
  function parseCaseJson(text) {
    var obj;
    try { obj = JSON.parse(text); }
    catch (e) { throw new ValidationError([{ path: "$", message: "JSON 解析失败：" + e.message }]); }
    var errors = [];
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      throw new ValidationError([{ path: "$", message: "顶层必须是对象" }]);
    }
    var holes = validateHoles(obj.holes, errors, "holes");
    var model = validateModel(obj, errors, "");
    if (errors.length) throw new ValidationError(errors);
    return { holes: holes, model: model };
  }

  function validateHoles(holes, errors, path) {
    path = path || "holes";
    if (!Array.isArray(holes)) {
      errors.push({ path: path, message: "掩膜记录必须是数组 [[ch,start,end], ...]" });
      return [];
    }
    var out = [];
    for (var i = 0; i < holes.length; i++) {
      var h = holes[i];
      var hp = path + "[" + i + "]";
      if (!Array.isArray(h) || h.length !== 3) {
        errors.push({ path: hp, message: "必须是 [声道, 起帧, 结束帧] 三元组" });
        continue;
      }
      var ch = h[0], s = h[1], e = h[2];
      if (!int(ch) || ch < 0 || ch > 1)
        errors.push({ path: hp + "[0]", message: "声道必须是 0 或 1，当前为 " + JSON.stringify(ch) });
      if (!int(s) || s < 0)
        errors.push({ path: hp + "[1]", message: "起帧必须是非负整数，当前为 " + JSON.stringify(s) });
      if (!int(e) || e <= (int(s) ? s : -1))
        errors.push({ path: hp + "[2]", message: "结束帧必须是大于起帧的整数（半开区间，不含结束帧），当前为 " + JSON.stringify(e) });
      if (!errors.some(function (er) { return er.path.indexOf(hp) === 0; })) {
        out.push([ch | 0, s | 0, e | 0]);
      }
    }
    return out;
  }

  /** Parse a saved project JSON (our format) or a raw case JSON. */
  function parseProjectJson(text) {
    var obj;
    try { obj = JSON.parse(text); }
    catch (e) { throw new ValidationError([{ path: "$", message: "JSON 解析失败：" + e.message }]); }
    if (!obj || typeof obj !== "object" || Array.isArray(obj))
      throw new ValidationError([{ path: "$", message: "工程顶层必须是对象" }]);

    var errors = [];
    var isProject = obj.kind === "dropout-covariance-repair-project" || obj.version === 1 && obj.regions;
    if (isProject) {
      var model = validateModel(obj.model || obj, errors, "model.");
      var regions = validateRegions(obj.regions, errors, "regions");
      var source = obj.source || {};
      return {
        kind: "project",
        source: {
          name: typeof source.name === "string" ? source.name : "project.wav",
          sampleRate: int(source.sampleRate) ? source.sampleRate : LIMITS.sampleRate,
          channels: int(source.channels) ? source.channels : 2,
          frames: int(source.frames) ? source.frames : null,
          audioBase64: typeof obj.audioBase64 === "string" ? obj.audioBase64 :
                       (source.audioBase64 && typeof source.audioBase64 === "string" ? source.audioBase64 : null)
        },
        model: model,
        regions: regions
      };
    }
    // Raw case JSON: holes + model at top level.
    var holes = validateHoles(obj.holes, errors, "holes");
    var model2 = validateModel(obj, errors, "");
    if (errors.length) throw new ValidationError(errors);
    return {
      kind: "case",
      source: { name: obj.sourceName || "dropout.wav", sampleRate: LIMITS.sampleRate, channels: 2, frames: null, audioBase64: null },
      model: model2,
      regions: holesToRegions(holes)
    };
  }

  /** Validate per-channel interval lists: [[[s,e],...], [...]] (half-open). */
  function validateRegions(regions, errors, path) {
    path = path || "regions";
    if (!Array.isArray(regions) || regions.length !== 2) {
      errors.push({ path: path, message: "必须是两个声道的区间数组 [[[s,e],...],[[s,e],...]]" });
      return null;
    }
    var out = [[], []];
    for (var c = 0; c < 2; c++) {
      var list = regions[c];
      if (!Array.isArray(list)) {
        errors.push({ path: path + "[" + c + "]", message: "必须是区间数组" });
        continue;
      }
      for (var i = 0; i < list.length; i++) {
        var iv = list[i];
        var ip = path + "[" + c + "][" + i + "]";
        if (!Array.isArray(iv) || iv.length !== 2) {
          errors.push({ path: ip, message: "区间必须是 [起帧, 结束帧]" });
          continue;
        }
        var s = iv[0], e = iv[1];
        if (!int(s) || s < 0) errors.push({ path: ip + "[0]", message: "起帧必须是非负整数" });
        if (!int(e) || e <= (int(s) ? s : -1)) errors.push({ path: ip + "[1]", message: "结束帧必须大于起帧（半开）" });
        if (!errors.some(function (er) { return er.path.indexOf(ip) === 0; })) out[c].push([s | 0, e | 0]);
      }
    }
    return out;
  }

  function holesToRegions(holes) {
    var r = [[], []];
    for (var i = 0; i < holes.length; i++) r[holes[i][0]].push([holes[i][1], holes[i][2]]);
    return [unionIntervals(r[0]), unionIntervals(r[1])];
  }

  /** Merge overlapping/adjacent half-open intervals into sorted disjoint list. */
  function unionIntervals(intervals) {
    if (!intervals || !intervals.length) return [];
    var sorted = intervals.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var out = [];
    for (var i = 0; i < sorted.length; i++) {
      var s = sorted[i][0], e = sorted[i][1];
      if (out.length && s <= out[out.length - 1][1]) {
        if (e > out[out.length - 1][1]) out[out.length - 1][1] = e;
      } else {
        out.push([s, e]);
      }
    }
    return out;
  }

  /** Subtract [cutS, cutE) from a normalized interval list; returns new list. */
  function subtractInterval(intervals, cutS, cutE) {
    var out = [];
    for (var i = 0; i < intervals.length; i++) {
      var s = intervals[i][0], e = intervals[i][1];
      if (cutE <= s || cutS >= e) { out.push([s, e]); continue; }
      if (cutS > s) out.push([s, Math.min(cutS, e)]);
      if (cutE < e) out.push([Math.max(cutE, s), e]);
    }
    return unionIntervals(out);
  }

  function clampIntervalToFrames(s, e, N) {
    var errors = [];
    if (!int(s) || s < 0) errors.push({ path: "region.start", message: "起帧必须是非负整数" });
    if (!int(e) || e <= s) errors.push({ path: "region.end", message: "结束帧必须大于起帧" });
    if (int(s) && s >= N) errors.push({ path: "region.start", message: "起帧 " + s + " 超出帧数 N=" + N });
    if (int(e) && e > N) errors.push({ path: "region.end", message: "结束帧 " + e + " 超出帧数 N=" + N });
    return errors;
  }

  /* ------------------------------------------------------------------ */
  /* Banded Cholesky + solves                                           */
  /* ------------------------------------------------------------------ */

  /**
   * In-place banded Cholesky of a symmetric SPD matrix stored in lower-band
   * layout L[i*stride + d] = A[i][i-d], d = 0..bw (diagonal d=0).
   * On return the buffer holds the Cholesky factor L (same layout).
   */
  function cholFactor(L, M, stride, bw) {
    for (var i = 0; i < M; i++) {
      var base = i * stride;
      var jLo = Math.max(0, i - bw);
      for (var j = jLo; j <= i; j++) {
        var dIJ = i - j;
        var s = L[base + dIJ];
        for (var k = jLo; k < j; k++) {
          s -= L[base + (i - k)] * L[j * stride + (j - k)];
        }
        if (i === j) {
          if (!(s > 0)) s = Math.max(s, 1e-300); // lambda >= 1e-3 keeps pivots positive
          L[base] = Math.sqrt(s);
        } else {
          L[base + dIJ] = s / L[j * stride];
        }
      }
    }
  }

  /** Solve L L^T x = rhs with the factor from cholFactor. */
  function cholSolve(L, M, stride, bw, rhs) {
    var y = new Float64Array(M);
    for (var i = 0; i < M; i++) {
      var s = rhs[i];
      var lo = Math.max(0, i - bw);
      var base = i * stride;
      for (var j = lo; j < i; j++) s -= L[base + (i - j)] * y[j];
      y[i] = s / L[base];
    }
    var x = new Float64Array(M);
    for (var ii = M - 1; ii >= 0; ii--) {
      var ss = y[ii];
      var hi = Math.min(M - 1, ii + bw);
      var b2 = ii * stride;
      for (var jj = ii + 1; jj <= hi; jj++) {
        ss -= L[jj * stride + (jj - ii)] * x[jj];
      }
      x[ii] = ss / L[b2];
    }
    return x;
  }

  /** Symmetric band matrix-vector product. */
  function bandMatvec(H, M, stride, bw, x, out) {
    out = out || new Float64Array(M);
    for (var i = 0; i < M; i++) {
      var s = 0;
      var base = i * stride;
      var dLo = Math.min(bw, i);
      for (var d = 0; d <= dLo; d++) s += H[base + d] * x[i - d];
      var dHi = Math.min(bw, M - 1 - i);
      for (var d2 = 1; d2 <= dHi; d2++) s += H[(i + d2) * stride + d2] * x[i + d2];
      out[i] = s;
    }
    return out;
  }

  function nowMs() {
    if (typeof performance !== "undefined" && performance.now) return performance.now();
    return Date.now();
  }

  /* ------------------------------------------------------------------ */
  /* Main solve                                                         */
  /* ------------------------------------------------------------------ */

  /**
   * @param opts {
   *   pcm: Int16Array interleaved stereo PCM codes (length 2*frames),
   *   frames: number of frames N,
   *   regions: [[[s,e],...ch0],[[s,e],...ch1]]  (half-open; union used),
   *   a: array of p 2x2 matrices (lag 1..p),
   *   w: [w0,w1], lambda: number,
   *   onProgress?: (frac:number, phase:string)=>void
   * }
   * @returns result object with missing list, unquantized u, repairedFull...
   */
  function solveCase(opts) {
    var t0 = nowMs();
    var pcm = opts.pcm;
    var N = opts.frames | 0;
    if (!pcm || !(pcm.length >= 2)) throw new ValidationError([{ path: "pcm", message: "缺少 PCM 样本" }]);
    if (!N || N <= 0) throw new ValidationError([{ path: "frames", message: "帧数非法" }]);
    if (pcm.length < N * 2) throw new ValidationError([{ path: "pcm", message: "PCM 样本数与帧数不一致" }]);
    if (N > LIMITS.maxFrames) throw new ValidationError([{ path: "frames", message: "帧数 " + N + " 超过 60 秒上限 " + LIMITS.maxFrames }]);

    var model = validateModel({ a: opts.a, w: opts.w, lambda: opts.lambda }, [], "");
    var A = model.a, w = model.w, lambda = model.lambda, p = model.p;
    var onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;

    // Normalize + bound-check regions against N.
    var regions = opts.regions || [[], []];
    var unions = [unionIntervals(regions[0] || []), unionIntervals(regions[1] || [])];
    var boundErrors = [];
    for (var c = 0; c < 2; c++) {
      for (var i = 0; i < unions[c].length; i++) {
        var iv = unions[c][i];
        if (iv[0] < 0 || iv[1] > N || iv[0] >= iv[1]) {
          boundErrors.push({ path: "regions[" + c + "][" + i + "]",
            message: "坏区 [" + iv[0] + "," + iv[1] + ") 超出录音范围 [0," + N + ")" });
        }
      }
    }
    if (boundErrors.length) throw new ValidationError(boundErrors);

    // Union mask + variable ordering (frame-major interleaved scalar).
    var miss = new Uint8Array(N * 2);
    var missCount = 0;
    for (var c2 = 0; c2 < 2; c2++) {
      for (var j = 0; j < unions[c2].length; j++) {
        var s = unions[c2][j][0], e = unions[c2][j][1];
        for (var f = s; f < e; f++) {
          var idx = 2 * f + c2;
          if (!miss[idx]) { miss[idx] = 1; missCount++; }
        }
      }
    }
    if (missCount > LIMITS.maxMissingCodes) {
      throw new ValidationError([{ path: "mask",
        message: "并集掩膜缺失码合计 " + missCount + " 个，超过上限 " + LIMITS.maxMissingCodes }]);
    }

    var M = missCount;
    var repairedFull = new Float64Array(N * 2);
    for (var k0 = 0; k0 < N * 2; k0++) repairedFull[k0] = pcm[k0];

    if (M === 0) {
      return {
        ok: true, N: N, M: 0, p: p,
        missing: [], u: new Float64Array(0), repairedFull: repairedFull,
        regions: unions,
        stats: { totalMs: nowMs() - t0, assembleMs: 0, factorMs: 0, maxNormalResidual: 0,
                 dataTerm: 0, regTerm: 0, total: 0, dWd: 0, bTu: 0 }
      };
    }

    var vidx = new Int32Array(N * 2).fill(-1);
    var varFrame = new Int32Array(M);
    var varCh = new Uint8Array(M);
    var m = 0;
    for (var f0 = 0; f0 < N; f0++) {
      for (var cc = 0; cc < 2; cc++) {
        var gi0 = 2 * f0 + cc;
        if (miss[gi0]) { vidx[gi0] = m; varFrame[m] = f0; varCh[m] = cc; m++; }
      }
    }

    // Known-only signal: missing positions read as zero (boundary outside -> 0).
    var xk = new Float64Array(N * 2);
    for (var xi = 0; xi < N * 2; xi++) if (!miss[xi]) xk[xi] = pcm[xi];

    var bw = 2 * p + 1;
    var stride = bw + 1; // offsets 0..bw
    var H = new Float64Array(M * stride);
    var b = new Float64Array(M);

    var gIdx = new Int32Array(2 * (p + 1));
    var gFrame = new Int32Array(2 * (p + 1));
    var gCh = new Uint8Array(2 * (p + 1));
    var Lv = new Float64Array(2 * (p + 1));

    var tAsm = nowMs();
    var dWd = 0;
    var nRows = N + p;
    var progressEvery = Math.max(1, Math.floor(nRows / 64));

    for (var n = 0; n < nRows; n++) {
      // r_known[n] = x[n] (0 if n>=N) - sum_k A[k] x[n-k] (0 outside domain)
      var r0 = n < N ? xk[2 * n] : 0.0;
      var r1 = n < N ? xk[2 * n + 1] : 0.0;
      for (var k = 1; k <= p; k++) {
        var fn = n - k;
        if (fn >= 0 && fn < N) {
          var o = 2 * fn;
          var Arow = A[k - 1];
          r0 -= Arow[0][0] * xk[o] + Arow[0][1] * xk[o + 1];
          r1 -= Arow[1][0] * xk[o] + Arow[1][1] * xk[o + 1];
        }
      }
      dWd += w[0] * r0 * r0 + w[1] * r1 * r1;

      // Stencil frames are exactly [max(0,n-p), min(N-1,n)] ascending.
      var fLo = n - p; if (fLo < 0) fLo = 0;
      var fHi = n < N ? n : N - 1;
      var q = 0;
      for (var f = fLo; f <= fHi; f++) {
        for (var cin = 0; cin < 2; cin++) {
          var gpos = 2 * f + cin;
          if (miss[gpos]) {
            gIdx[q] = vidx[gpos];
            gFrame[q] = f;
            gCh[q] = cin;
            q++;
          }
        }
      }

      if (q > 0) {
        for (var cout = 0; cout < 2; cout++) {
          var wc = w[cout];
          var rkC = cout === 0 ? r0 : r1;
          for (var t = 0; t < q; t++) {
            var ff = gFrame[t], ci = gCh[t];
            var L;
            if (ff === n) {
              L = (cout === ci) ? 1.0 : 0.0;
            } else {
              var kk = n - ff; // 1..p
              L = -A[kk - 1][cout][ci];
            }
            Lv[t] = L;
            b[gIdx[t]] += -wc * L * rkC;
          }
          for (var ti = 0; ti < q; ti++) {
            var ai = gIdx[ti], li = Lv[ti];
            for (var u = ti; u < q; u++) {
              var bi = gIdx[u];
              var d = bi - ai;
              // gIdx is ascending (frame-major ordering); d <= 2p+1.
              H[bi * stride + d] += wc * li * Lv[u];
            }
          }
        }
      }

      if (onProgress && (n % progressEvery === 0)) onProgress(n / nRows, "assemble");
    }

    // Regularization on every missing code.
    for (var di = 0; di < M; di++) H[di * stride] += lambda;

    var assembleMs = nowMs() - tAsm;

    /* ---- factor + solve + iterative refinement ---- */
    var tFac = nowMs();
    var Lf = H.slice();
    cholFactor(Lf, M, stride, bw);
    var u = cholSolve(Lf, M, stride, bw, b);

    // Two refinement rounds against the original (unfactored) H.
    var r = new Float64Array(M);
    var corr = new Float64Array(M);
    for (var round = 0; round < 2; round++) {
      bandMatvec(H, M, stride, bw, u, r);
      for (var ri = 0; ri < M; ri++) r[ri] = b[ri] - r[ri];
      corr = cholSolve(Lf, M, stride, bw, r);
      for (var ui = 0; ui < M; ui++) u[ui] += corr[ui];
    }
    bandMatvec(H, M, stride, bw, u, r);
    var maxNR = 0;
    for (var rn = 0; rn < M; rn++) {
      var e = Math.abs(b[rn] - r[rn]);
      if (e > maxNR) maxNR = e;
    }
    var factorMs = nowMs() - tFac;

    /* ---- pack outputs ---- */
    var regTerm = 0, bTu = 0;
    var missing = new Array(M);
    for (var mi = 0; mi < M; mi++) {
      var val = u[mi];
      regTerm += lambda * val * val;
      bTu += b[mi] * val;
      var chM = varCh[mi], fM = varFrame[mi];
      var before = pcm[2 * fM + chM];
      repairedFull[2 * fM + chM] = val;
      missing[mi] = {
        ch: chM,
        frame: fM,
        before: before,
        value: val,
        quantized: quantizeHalfAway_(val)
      };
    }
    var total = dWd - bTu;             // J at the optimum (exact algebra)
    var dataTerm = total - regTerm;

    if (onProgress) onProgress(1, "done");

    return {
      ok: true,
      N: N, M: M, p: p, bw: bw, stride: stride,
      u: u, b: b, H: H, L: Lf,
      missing: missing,
      repairedFull: repairedFull,
      regions: unions,
      stats: {
        totalMs: nowMs() - t0,
        assembleMs: assembleMs,
        factorMs: factorMs,
        maxNormalResidual: maxNR,
        dWd: dWd, bTu: bTu,
        dataTerm: dataTerm,
        regTerm: regTerm,
        total: total
      }
    };
  }

  // Local quantization (avoids a hard dependency on wav.js in workers/tests).
  function quantizeHalfAway_(x) {
    var q = x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
    if (q > 32767) q = 32767;
    if (q < -32768) q = -32768;
    return q | 0;
  }

  /** Build the exported unquantized-results payload (guide sentence). */
  function buildExportPayload(meta, result) {
    var N = meta.frames || result.N;
    return {
      app: "dropout-covariance-repair",
      format: "dropout-repair-result/1",
      exportedAt: new Date().toISOString(),
      source: {
        name: meta.name || "dropout.wav",
        sampleRate: meta.sampleRate || LIMITS.sampleRate,
        channels: meta.channels || 2,
        frames: N,
        pcmBits: meta.bitsPerSample || 16,
        durationSeconds: N / (meta.sampleRate || LIMITS.sampleRate)
      },
      model: {
        order: result.p,
        a: meta.a,
        w: meta.w,
        lambda: meta.lambda
      },
      mask: {
        union: (result.regions || meta.regions || [[], []]).map(function (ivs) {
          return ivs.map(function (iv) { return [iv[0], iv[1]]; });
        })
      },
      objective: {
        dataWeightedResidual: result.stats.dataTerm,
        regularization: result.stats.regTerm,
        total: result.stats.total,
        maxNormalEquationResidual: result.stats.maxNormalResidual,
        solveMs: result.stats.totalMs,
        missingCodes: result.M,
        maxOrder: result.p
      },
      missing: result.missing.map(function (m) {
        return {
          channel: m.ch,
          ch: m.ch,
          frame: m.frame,
          timeSeconds: m.frame / (meta.sampleRate || LIMITS.sampleRate),
          before: m.before,
          target: m.value,
          unquantized: m.value,
          quantized: m.quantized
        };
      })
    };
  }

  return {
    LIMITS: LIMITS,
    ValidationError: ValidationError,
    parseCaseJson: parseCaseJson,
    parseProjectJson: parseProjectJson,
    validateHoles: validateHoles,
    validateRegions: validateRegions,
    validateModel: validateModel,
    holesToRegions: holesToRegions,
    unionIntervals: unionIntervals,
    subtractInterval: subtractInterval,
    clampIntervalToFrames: clampIntervalToFrames,
    cholFactor: cholFactor,
    cholSolve: cholSolve,
    bandMatvec: bandMatvec,
    solveCase: solveCase,
    buildExportPayload: buildExportPayload,
    quantizeHalfAway: quantizeHalfAway_
  };
});
