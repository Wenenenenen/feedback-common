/*
 * DC — diffuse-coating inverse engine (zero dependencies).
 *
 * Contract (from samples/diffuse-coating-cases.json `spec`):
 *   - Each layer per band is [Rf, Rb, T] integer codes 0..255; divide by 255.
 *     Rf + T <= 1 and Rb + T <= 1. Substrate code is divided by 255 too.
 *   - A stack is listed from incident side toward the substrate:
 *     [ [layerName, flipped], ... ] (max 16). [] = bare substrate;
 *     null = independent black reference (reflectance 0).
 *   - Compose bottom-up (substrate -> incident). With B the combined
 *     reflectance below the current layer:
 *         F = Rf + T^2 * B / (1 - Rb * B)
 *     A flipped entry swaps the effective Rf/Rb (the raw back face now faces
 *     the incident light). T === 0 returns the incident-facing reflectance Rf.
 *   - Reading q compares stack a minus stack b. With d the REAL reflectance
 *     difference, a grade passes iff q - 1/2 <= 255*d < q + 1/2 (same rule
 *     for negative q). q === null means no observation for that band.
 *     Constraints intersect in reading-file order; every contiguous run of
 *     surviving integer grades is kept as a closed [lo, hi] segment.
 *   - The proof stack's absolute reflectance uses the same quantization:
 *     code c iff c - 1/2 <= 255*F < c + 1/2  ==>  c = floor(255*F + 1/2),
 *     with exact half-open tie handling (ties go to +infinity).
 *
 * Precision strategy: the 256-grade scan runs in Float64 (the recurrence is
 * positive and stable under the package's code constraints). Any grade whose
 * value lands within BOUND_EPS of a half-integer decision boundary is
 * re-adjudicated with exact BigInt rationals, so boundary/tie grades are never
 * misclassified. Exact rational primitives are also used directly by tests and
 * by proof-code tie resolution.
 *
 * Works as a browser global `window.DC` (classic <script>) and as a Node CJS
 * module for tools/check_engine.js.
 */
'use strict';

(function (global, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.DC = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {

  var BOUND_EPS = 1e-7; // in units of 255*reflectance; float error here is < 1e-9

  // ---------------- exact rational (BigInt) ----------------

  function gcdBig(a, b) {
    if (a < 0n) a = -a;
    if (b < 0n) b = -b;
    while (b !== 0n) {
      var t = a % b;
      a = b;
      b = t;
    }
    return a;
  }

  function rat(n, d) {
    if (typeof n === 'number') n = BigInt(n);
    if (typeof d === 'number') d = BigInt(d);
    if (d === 0n) throw new Error('rational denominator is zero');
    if (d < 0n) { n = -n; d = -d; }
    var g = gcdBig(n, d);
    return { n: n / g, d: d / g };
  }

  var R0 = rat(0, 1);
  var R1 = rat(1, 1);
  var R255 = rat(255, 1);
  var HALF = rat(1, 2);

  function rAdd(a, b) { return rat(a.n * b.d + b.n * a.d, a.d * b.d); }
  function rSub(a, b) { return rat(a.n * b.d - b.n * a.d, a.d * b.d); }
  function rMul(a, b) { return rat(a.n * b.n, a.d * b.d); }
  function rDiv(a, b) {
    if (b.n === 0n) throw new Error('rational division by zero');
    return rat(a.n * b.d, a.d * b.n);
  }
  function rCmp(a, b) {
    var l = a.n * b.d, r = b.n * a.d;
    return l < r ? -1 : (l > r ? 1 : 0);
  }
  function rNum(a) { return Number(a.n) / Number(a.d); }

  /** floor(x + 1/2) for an exact rational x; returns an integer code. */
  function quantizeCode(x) {
    // floor((2n + d) / (2d)) with floor semantics for negatives
    var num = 2n * x.n + x.d;
    var den = 2n * x.d;
    var q = num / den; // BigInt division truncates toward zero
    if (num < 0n && num % den !== 0n) q -= 1n;
    return Number(q);
  }

  // ---------------- validation ----------------

  function validateStackShape(stack, data, label, errors) {
    if (stack === null || stack === undefined) return; // black reference / absent
    if (!Array.isArray(stack)) {
      errors.push(label + ' 必须是叠片数组、空数组或 null（黑参考）');
      return;
    }
    if (stack.length > 16) {
      // Format cap from the package spec; the engine still computes it.
      errors.push(label + ' 有 ' + stack.length + ' 层，包规格约定最多 16 层');
    }
    stack.forEach(function (entry, i) {
      var where = label + ' 第 ' + (i + 1) + ' 层';
      if (!Array.isArray(entry) || entry.length !== 2) {
        errors.push(where + ' 必须是 [层名, 是否翻面] 二元组');
        return;
      }
      var name = entry[0], flipped = entry[1];
      if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(data.layers || {}, name)) {
        errors.push(where + ' 引用了 layers 中不存在的层名 ' + JSON.stringify(name));
      }
      if (typeof flipped !== 'boolean') {
        errors.push(where + ' 的翻面标记必须是 true/false，收到 ' + JSON.stringify(flipped));
      }
    });
  }

  function validateCase(data) {
    var errors = [];
    var warnings = [];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, errors: ['JSON 根节点必须是对象'], warnings: warnings };
    }
    var bandCount = Array.isArray(data.bands) ? data.bands.length : 0;
    if (!Array.isArray(data.bands) || bandCount === 0) {
      errors.push('bands 必须是非空数组（波段名列表）');
    } else {
      if (bandCount > 8) warnings.push('bands 有 ' + bandCount + ' 个波段，包规格写明最多 8 波段；引擎仍可计算');
      data.bands.forEach(function (b, i) {
        if (typeof b !== 'string' || !b.trim()) errors.push('bands[' + i + '] 必须是非空字符串');
      });
    }
    var bandLabel = function (bi) {
      return (Array.isArray(data.bands) && data.bands[bi] != null) ? '波段「' + data.bands[bi] + '」' : '波段 #' + (bi + 1);
    };

    if (!data.layers || typeof data.layers !== 'object' || Array.isArray(data.layers)) {
      errors.push('layers 必须是对象：层名 -> 每波段 [Rf,Rb,T] 整数码数组');
    } else {
      Object.keys(data.layers).forEach(function (name) {
        var perBand = data.layers[name];
        if (!Array.isArray(perBand)) {
          errors.push('层「' + name + '」的波段数据必须是数组');
          return;
        }
        if (bandCount && perBand.length !== bandCount) {
          errors.push('层「' + name + '」有 ' + perBand.length + ' 组波段数据，与 bands 的 ' + bandCount + ' 个波段不一致');
        }
        perBand.forEach(function (tri, bi) {
          if (!Array.isArray(tri) || tri.length !== 3) {
            errors.push('层「' + name + '」' + bandLabel(bi) + ' 的数据必须是 [Rf,Rb,T] 三元组');
            return;
          }
          var rf = tri[0], rb = tri[1], t = tri[2];
          [['Rf', rf], ['Rb', rb], ['T', t]].forEach(function (pair) {
            var cn = pair[0], v = pair[1];
            if (!Number.isInteger(v) || v < 0 || v > 255) {
              errors.push('层「' + name + '」' + bandLabel(bi) + ' 的 ' + cn + '=' + JSON.stringify(v) + ' 不是 0..255 整数码');
            }
          });
          if (Number.isInteger(rf) && Number.isInteger(t) && rf + t > 255) {
            errors.push('层「' + name + '」' + bandLabel(bi) + ' Rf+T=' + (rf + t) + ' > 255（归一化后不得超过 1）');
          }
          if (Number.isInteger(rb) && Number.isInteger(t) && rb + t > 255) {
            errors.push('层「' + name + '」' + bandLabel(bi) + ' Rb+T=' + (rb + t) + ' > 255（归一化后不得超过 1）');
          }
        });
      });
    }

    if (!Array.isArray(data.readings)) {
      errors.push('readings 必须是数组（每组含 a、b 叠片与 q 逐波段差值）');
    } else {
      if (data.readings.length > 96) warnings.push('readings 有 ' + data.readings.length + ' 条，约定最多 96 条；引擎仍可计算');
      data.readings.forEach(function (rd, ri) {
        var where = '第 ' + (ri + 1) + ' 条读数';
        if (!rd || typeof rd !== 'object' || Array.isArray(rd)) {
          errors.push(where + ' 必须是对象');
          return;
        }
        if (!Array.isArray(rd.q)) {
          errors.push(where + ' 缺少 q 逐波段差值数组');
        } else {
          if (bandCount && rd.q.length !== bandCount) {
            errors.push(where + ' 的 q 长度 ' + rd.q.length + ' 与波段数 ' + bandCount + ' 不一致');
          }
          rd.q.forEach(function (qv, bi) {
            if (qv !== null && !Number.isInteger(qv)) {
              errors.push(where + bandLabel(bi) + ' 的 q=' + JSON.stringify(qv) + ' 必须是整数亮度差码或 null');
            }
          });
        }
        validateStackShape(rd.a, data, where + ' 的 a 叠片', errors);
        validateStackShape(rd.b, data, where + ' 的 b 叠片', errors);
      });
    }

    if (Object.prototype.hasOwnProperty.call(data, 'preview')) {
      validateStackShape(data.preview, data, 'preview 校样叠片', errors);
    }
    return { ok: errors.length === 0, errors: errors, warnings: warnings };
  }

  // ---------------- optics ----------------

  /**
   * Exact reflectance of a stack at one band for a given substrate grade s.
   * `stack` is null/undefined (black reference, F=0) or an array of
   * [name, flipped] in incident->substrate order. Returns an exact rational.
   */
  function stackReflectanceExact(data, stack, bandIndex, substrateCode) {
    if (stack === null || stack === undefined) return R0;
    var layers = data.layers;
    var b = rat(substrateCode, 255); // combined reflectance below current layer
    for (var i = stack.length - 1; i >= 0; i--) {
      var entry = stack[i];
      var name = entry[0];
      var flipped = entry[1] === true;
      var tri = layers[name][bandIndex];
      var rfCode = tri[0], rbCode = tri[1], tCode = tri[2];
      if (flipped) { var tmp = rfCode; rfCode = rbCode; rbCode = tmp; }
      if (tCode === 0) {
        // Opaque layer: only the face oriented toward the incident light shows.
        b = rat(rfCode, 255);
        continue;
      }
      var rf = rat(rfCode, 255);
      var rb = rat(rbCode, 255);
      var t = rat(tCode, 255);
      var t2 = rMul(t, t);
      var numerator = rMul(t2, b);
      var denominator = rSub(R1, rMul(rb, b));
      if (rCmp(denominator, R0) === 0) {
        throw new Error('层「' + name + '」在波段 #' + (bandIndex + 1) + ' 的反射分母为 0（码值违反 Rb+T<=255 约束）');
      }
      b = rAdd(rf, rDiv(numerator, denominator));
    }
    return b;
  }

  /** Fast Float64 reflectance; same recurrence and orientation rules. */
  function stackReflectanceFloat(data, stack, bandIndex, substrateCode) {
    if (stack === null || stack === undefined) return 0;
    var layers = data.layers;
    var b = substrateCode / 255;
    for (var i = stack.length - 1; i >= 0; i--) {
      var entry = stack[i];
      var tri = layers[entry[0]][bandIndex];
      var rfCode = tri[0], rbCode = tri[1], tCode = tri[2];
      if (entry[1] === true) { var tmp = rfCode; rfCode = rbCode; rbCode = tmp; }
      if (tCode === 0) { b = rfCode / 255; continue; }
      var rf = rfCode / 255, rb = rbCode / 255, t = tCode / 255;
      var denom = 1 - rb * b;
      b = rf + (t * t * b) / denom;
    }
    return b;
  }

  /** Exact half-open predicate for one reading/band/grade (boundary rescue). */
  function readingPassExact(data, reading, bi, s, q) {
    var fa = stackReflectanceExact(data, reading.a, bi, s);
    var fb = stackReflectanceExact(data, reading.b, bi, s);
    var x = rMul(R255, rSub(fa, fb));
    var qr = rat(q, 1);
    var lo = rSub(qr, HALF);
    var hi = rAdd(qr, HALF);
    return rCmp(x, lo) >= 0 && rCmp(x, hi) < 0;
  }

  /** Exact quantized proof code at one grade (boundary rescue / tests). */
  function proofCodeExact(data, stack, bi, s) {
    var f = stackReflectanceExact(data, stack, bi, s);
    return quantizeCode(rMul(R255, f));
  }

  // ---------------- inverse solve ----------------

  function compressSegments(grades) {
    var sorted = grades.slice().sort(function (a, b) { return a - b; });
    var segs = [];
    if (sorted.length === 0) return segs;
    var lo = sorted[0], hi = sorted[0];
    for (var i = 1; i < sorted.length; i++) {
      var g = sorted[i];
      if (g === hi + 1) { hi = g; }
      else { segs.push([lo, hi]); lo = hi = g; }
    }
    segs.push([lo, hi]);
    return segs;
  }

  function nearHalfInteger(x, eps) {
    // Q boundary in x = 255*F sits at integer - 0.5, i.e. x + 0.5 is integral.
    var y = x + 0.5;
    return Math.abs(y - Math.round(y)) < eps;
  }

  /**
   * Intersect every non-null reading constraint per band.
   * Returns one BandResult per band with the full 256-grade mask, the
   * surviving closed segments, the first emptying reading (1-based), and
   * per-reading curves/masks for the chart and the filter table.
   */
  function solveBand(data, bi) {
    var readings = data.readings || [];
    var feasible = new Array(256).fill(true);
    var firstConflict = null;

    var readingResults = readings.map(function (rd, ri) {
      var q = Array.isArray(rd.q) ? rd.q[bi] : null;
      var observed = q !== null && q !== undefined;
      var edgeLo = observed ? q - 0.5 : 0;
      var edgeHi = observed ? q + 0.5 : 0;

      var curve = new Array(256);
      var mask = new Array(256);
      var alone = [];
      for (var s = 0; s < 256; s++) {
        var fa = stackReflectanceFloat(data, rd.a, bi, s);
        var fb = stackReflectanceFloat(data, rd.b, bi, s);
        var x = 255 * (fa - fb);
        curve[s] = x;
        var pass = true;
        if (observed) {
          if (Math.abs(x - edgeLo) < BOUND_EPS || Math.abs(x - edgeHi) < BOUND_EPS) {
            pass = readingPassExact(data, rd, bi, s, q); // exact boundary adjudication
          } else {
            pass = x >= edgeLo && x < edgeHi;
          }
        }
        mask[s] = pass;
        if (pass) alone.push(s);
      }

      var cumulative = 0;
      for (var t = 0; t < 256; t++) {
        feasible[t] = feasible[t] && mask[t];
        if (feasible[t]) cumulative++;
      }
      if (observed && cumulative === 0 && firstConflict === null) firstConflict = ri + 1;

      return {
        index: ri + 1,
        q: observed ? q : null,
        observed: observed,
        curve: curve,
        mask: mask,
        alone: alone,
        cumulative: cumulative
      };
    });

    var grades = [];
    for (var g = 0; g < 256; g++) if (feasible[g]) grades.push(g);

    return {
      band: data.bands[bi],
      index: bi,
      feasible: feasible,
      grades: grades,
      ranges: compressSegments(grades),
      firstConflict: firstConflict,
      readings: readingResults
    };
  }

  function solveInverse(data) {
    return { bands: data.bands.map(function (_, bi) { return solveBand(data, bi); }) };
  }

  /**
   * Proof brightness codes for one (possibly edited) proof stack over the
   * feasible grades of a band. `min`/`max` are integer code extrema across
   * feasible grades; per-segment code bounds support the segment table.
   * Boundary grades are resolved with exact rationals.
   */
  function proofForStack(data, stack, bandResult) {
    var curve = new Array(256);
    var codeAt = new Array(256);
    for (var s = 0; s < 256; s++) {
      var x = 255 * stackReflectanceFloat(data, stack, bandResult.index, s);
      curve[s] = x;
      if (nearHalfInteger(x, BOUND_EPS)) {
        codeAt[s] = proofCodeExact(data, stack, bandResult.index, s);
      } else {
        codeAt[s] = Math.floor(x + 0.5);
      }
    }
    var min = null, max = null;
    bandResult.grades.forEach(function (g) {
      var c = codeAt[g];
      if (min === null || c < min) min = c;
      if (max === null || c > max) max = c;
    });
    var segments = bandResult.ranges.map(function (rg) {
      var cMin = null, cMax = null;
      for (var g = rg[0]; g <= rg[1]; g++) {
        var c = codeAt[g];
        if (cMin === null || c < cMin) cMin = c;
        if (cMax === null || c > cMax) cMax = c;
      }
      return { range: [rg[0], rg[1]], gradeCount: rg[1] - rg[0] + 1, codeMin: cMin, codeMax: cMax };
    });
    return { stack: stack, curve: curve, codeAt: codeAt, min: min, max: max, segments: segments };
  }

  // ---------------- export ----------------

  /**
   * The package contract export: per band `ranges` (ascending closed integer
   * segments), `firstConflict` (1-based first emptying reading, null when
   * feasible), `min`/`max` (proof code bounds, null when no grade survives).
   */
  function buildExport(data, inverse, proofs) {
    return {
      bands: inverse.bands.map(function (br, bi) {
        var p = proofs[bi] || null;
        return {
          band: br.band,
          ranges: br.ranges.map(function (rg) { return [rg[0], rg[1]]; }),
          firstConflict: br.firstConflict,
          min: p ? p.min : null,
          max: p ? p.max : null
        };
      })
    };
  }

  function exportJSON(data, inverse, proofs) {
    return JSON.stringify(buildExport(data, inverse, proofs), null, 2) + '\n';
  }

  function csvCell(v) {
    var s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /** Long-format CSV: one row per feasible segment, plus empty-band rows. */
  function buildSegmentCSV(inverse, proofs) {
    var rows = [['band', 'firstConflict', 'rangeLo', 'rangeHi', 'gradeCount', 'proofCodeMin', 'proofCodeMax']];
    inverse.bands.forEach(function (br, bi) {
      var p = proofs[bi];
      if (br.ranges.length === 0) {
        rows.push([br.band, br.firstConflict === null ? '' : br.firstConflict, '', '', '', '', '']);
        return;
      }
      p.segments.forEach(function (seg) {
        rows.push([
          br.band,
          br.firstConflict === null ? '' : br.firstConflict,
          seg.range[0], seg.range[1], seg.gradeCount,
          seg.codeMin === null ? '' : seg.codeMin,
          seg.codeMax === null ? '' : seg.codeMax
        ]);
      });
    });
    return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
  }

  return {
    version: '1.1.0',
    BOUND_EPS: BOUND_EPS,
    // exact math (exposed for tests / advanced use)
    rat: rat, rAdd: rAdd, rSub: rSub, rMul: rMul, rDiv: rDiv, rCmp: rCmp, rNum: rNum,
    quantizeCode: quantizeCode,
    // domain
    validateCase: validateCase,
    stackReflectanceExact: stackReflectanceExact,
    stackReflectanceFloat: stackReflectanceFloat,
    compressSegments: compressSegments,
    solveInverse: solveInverse,
    solveBand: solveBand,
    proofForStack: proofForStack,
    proofCodeAt: proofCodeExact,
    buildExport: buildExport,
    exportJSON: exportJSON,
    buildSegmentCSV: buildSegmentCSV
  };
});
