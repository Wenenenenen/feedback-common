/* Stick gate calibration and replay model.
 *
 * Pure, dependency-free. The page loads it with a relative <script src>; the
 * tests require it directly. All statistics and output rounding use exact
 * rational arithmetic (BigInt n/d), so "item ceil(n/4)", the perimeter fill,
 * the 32767 scaling and round-half-to-even are exact rather than float
 * approximations. Floats exist only for display and drawing.
 *
 * Rules, as stated in samples/stick-gate.json:
 *   axes        signed 16-bit integers
 *   centre      per-axis lower median of the resting samples
 *   dead zone   ascending max-axis offset after de-centring, item ceil(0.95n)
 *   rim radius  per direction, dot(v, dir) / |dir|^2; non-positive projections
 *               dropped; ascending item ceil(n/4) from 1 is the measured radius
 *   gaps        filled along the unit-square perimeter between the measured
 *               directions that bracket the gap
 *   errors      fewer than two measured directions, or a measured radius not
 *               greater than the dead zone
 *   output      resting -> zero; active -> direction * clamp((m-D)/(R-D),0,1)
 *               * 32767, per axis round-half-to-even, inside the packet
 *   gate        activate from rest at m >= D + hysteresis, release at m <= D
 *   initial     resting; hysteresis a positive integer
 *
 * Every read of the trace is a fold from packet 0, so stepping, playback and
 * seeking to any packet agree.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StickModel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_PACKETS = 200000;
  var TRACE_INLINE_LIMIT = 50000;
  var EXPORT_FORMAT = 'stick-gate-calibration';
  var EXPORT_VERSION = 1;

  /* ---------------------------------------------------------------- errors */

  function StickError(code, message, detail) {
    this.name = 'StickError';
    this.code = code;
    this.message = message;
    this.detail = detail || null;
  }
  StickError.prototype = Object.create(Error.prototype);
  StickError.prototype.constructor = StickError;

  /* ------------------------------------------------------ rational helpers */

  function babs(v) { return v < 0n ? -v : v; }

  function bgcd(a, b) {
    a = babs(a); b = babs(b);
    while (b) { var t = a % b; a = b; b = t; }
    return a || 1n;
  }

  function frac(n, d) {
    if (d === undefined) d = 1n;
    if (d === 0n) throw new StickError('math', '分母为零');
    if (d < 0n) { n = -n; d = -d; }
    var g = bgcd(n, d);
    return { n: n / g, d: d / g };
  }

  var ZERO = frac(0n);
  var ONE = frac(1n);

  function fAdd(a, b) { return frac(a.n * b.d + b.n * a.d, a.d * b.d); }
  function fSub(a, b) { return frac(a.n * b.d - b.n * a.d, a.d * b.d); }
  function fMul(a, b) { return frac(a.n * b.n, a.d * b.d); }
  function fDiv(a, b) {
    if (b.n === 0n) throw new StickError('math', '除以零');
    return frac(a.n * b.d, a.d * b.n);
  }
  function fCmp(a, b) {
    var l = a.n * b.d, r = b.n * a.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }
  function fAbs(a) { return a.n < 0n ? { n: -a.n, d: a.d } : a; }
  function fMax(a, b) { return fCmp(a, b) >= 0 ? a : b; }
  function fToNumber(a) { return Number(a.n) / Number(a.d); }
  function fFromInt(v) { return frac(BigInt(v)); }
  function fToString(a) { return a.d === 1n ? String(a.n) : a.n + '/' + a.d; }
  function fFromString(s) {
    var m = /^(-?\d+)(?:\/(\d+))?$/.exec(String(s).trim());
    if (!m) throw new StickError('calibration', '无法解析数值 "' + s + '"');
    return frac(BigInt(m[1]), m[2] === undefined ? 1n : BigInt(m[2]));
  }

  /* num/den to the nearest integer; exact halves go to even. */
  function roundHalfEven(num, den) {
    if (den < 0n) { num = -num; den = -den; }
    var neg = num < 0n;
    var a = babs(num);
    var q = a / den;
    var r = a - q * den;
    var twice = r * 2n;
    if (twice > den) q += 1n;
    else if (twice === den && (q & 1n) === 1n) q += 1n;
    return neg ? -q : q;
  }

  function orderStatistic(values, k) {
    var s = values.slice().sort(fCmp);
    if (!Number.isInteger(k) || k < 1 || k > s.length) return null;
    return s[k - 1];
  }

  function lowerMedian(values) {
    if (!values.length) return null;
    return orderStatistic(values, Math.floor((values.length - 1) / 2) + 1);
  }

  function isInteger(v) { return Number.isInteger(v); }

  /* -------------------------------------------------------------- geometry */

  /* Perimeter position in [0,8) of a point on the unit-square boundary, in the
   * order east, NE, north, NW, west, SW, south, SE. dx and dy are BigInts
   * scaled by a common positive factor, so exactness does not depend on 1. */
  function perimeterPosition(dx, dy) {
    if (dx === 0n && dy === 0n) return null;
    var ax = babs(dx), ay = babs(dy);
    if (ax >= ay) {
      if (dx > 0n) return dy >= 0n ? frac(dy, ax) : frac(8n * ax + dy, ax);
      return frac(4n * ax - dy, ax);
    }
    if (dy > 0n) return frac(2n * ay - dx, ay);
    return frac(6n * ay + dx, ay);
  }

  /* ------------------------------------------------------------ directions */

  function normaliseDirections(directions) {
    if (!Array.isArray(directions) || directions.length < 2) {
      throw new StickError('directions', '方向表至少需要两个方向');
    }
    return directions.map(function (d, i) {
      if (!Array.isArray(d) || d.length !== 2 ||
          !isInteger(d[0]) || !isInteger(d[1])) {
        throw new StickError('directions', '方向 ' + i + ' 必须是两个整数');
      }
      if (d[0] === 0 && d[1] === 0) {
        throw new StickError('directions', '方向 ' + i + ' 不能是零向量');
      }
      return [d[0], d[1]];
    });
  }

  function buildKnots(directions) {
    var knots = directions.map(function (dir, i) {
      var p = perimeterPosition(BigInt(dir[0]), BigInt(dir[1]));
      return { index: i, vec: dir, pos: p, posNum: fToNumber(p) };
    });
    for (var a = 0; a < knots.length; a++) {
      for (var b = a + 1; b < knots.length; b++) {
        if (fCmp(knots[a].pos, knots[b].pos) === 0) {
          throw new StickError('directions',
            '方向 ' + a + ' 与方向 ' + b + ' 落在周长的同一位置，无法插值');
        }
      }
    }
    return knots.slice().sort(function (u, v) { return fCmp(u.pos, v.pos); });
  }

  /* For every direction without a measured radius, interpolate between the
   * measured directions that bracket it along the perimeter: linear in
   * perimeter distance, so uneven direction spacing is respected. */
  function fillMissing(order, directions, measured) {
    var n = directions.length;
    var radii = measured.slice();
    var filled = [];
    for (var k = 0; k < n; k++) {
      if (radii[k] !== null) continue;
      var where = -1;
      for (var w = 0; w < order.length; w++) if (order[w].index === k) where = w;
      var back = 1, fwd = 1;
      while (measured[order[(where - back + n) % n].index] === null) back++;
      while (measured[order[(where + fwd) % n].index] === null) fwd++;
      var prevKnot = order[(where - back + n) % n];
      var nextKnot = order[(where + fwd) % n];
      var prevR = measured[prevKnot.index];
      var nextR = measured[nextKnot.index];
      var span = fSub(nextKnot.pos, prevKnot.pos);
      if (span.n <= 0n) span = fAdd(span, frac(8n));
      var knotPos = order[where].pos;
      var dist = fSub(knotPos, prevKnot.pos);
      if (dist.n < 0n) dist = fAdd(dist, frac(8n));
      var t = fDiv(dist, span);
      radii[k] = fAdd(prevR, fMul(fSub(nextR, prevR), t));
      filled.push({
        direction: k,
        between: [prevKnot.index, nextKnot.index],
        t: t,
        radius: radii[k]
      });
    }
    return { radii: radii, filled: filled };
  }

  /* ----------------------------------------------------------- calibration */

  function checkCommon(directions, measured, deadZone, hysteresis) {
    var measuredIdx = [];
    measured.forEach(function (r, i) { if (r !== null) measuredIdx.push(i); });
    if (measuredIdx.length < 2) {
      throw new StickError('calibration',
        '实测方向少于两个（当前 ' + measuredIdx.length + ' 个）。每个实测方向至少需要一个投影为正的外圈点。');
    }
    measuredIdx.forEach(function (i) {
      if (fCmp(measured[i], deadZone) <= 0) {
        throw new StickError('calibration',
          '方向 ' + i + ' ' + JSON.stringify(directions[i]) + ' 的实测半径 ' +
          numText(measured[i]) + ' 不大于静区半径 ' + numText(deadZone) + '。');
      }
    });
    if (!isInteger(hysteresis) || hysteresis < 1) {
      throw new StickError('hysteresis', '回差必须是正整数');
    }
    return measuredIdx;
  }

  function fromRim(input, directions) {
    var neutral = input.neutral;
    if (!Array.isArray(neutral) || neutral.length === 0) {
      throw new StickError('neutral', '静区采样为空');
    }
    neutral.forEach(function (p, i) {
      if (!Array.isArray(p) || p.length !== 2 || !isInteger(p[0]) || !isInteger(p[1])) {
        throw new StickError('neutral', '静区采样 ' + i + ' 必须是两个整数');
      }
    });
    if (!Array.isArray(input.rim)) {
      throw new StickError('rim', '外圈采样必须是数组');
    }
    var hysteresis = input.hysteresis;
    if (hysteresis === undefined || hysteresis === null) hysteresis = 1;

    var cx = lowerMedian(neutral.map(function (p) { return fFromInt(p[0]); }));
    var cy = lowerMedian(neutral.map(function (p) { return fFromInt(p[1]); }));
    var offsets = neutral.map(function (p) {
      return fMax(fAbs(fSub(fFromInt(p[0]), cx)), fAbs(fSub(fFromInt(p[1]), cy)));
    });
    // ceil(0.95n) in exact integer arithmetic: floor((19n + 19) / 20).
    var deadZone = orderStatistic(offsets, Math.floor((19 * offsets.length + 19) / 20));

    var groups = directions.map(function () { return []; });
    var dropped = directions.map(function () { return 0; });
    input.rim.forEach(function (r, i) {
      if (!r || !Array.isArray(r.xy) || r.xy.length !== 2 ||
          !isInteger(r.xy[0]) || !isInteger(r.xy[1])) {
        throw new StickError('rim', '外圈点 ' + i + ' 坐标必须是两个整数');
      }
      if (!isInteger(r.direction) || r.direction < 0 || r.direction >= directions.length) {
        throw new StickError('rim', '外圈点 ' + i + ' 的方向编号越界');
      }
      var dir = directions[r.direction];
      var vx = fSub(fFromInt(r.xy[0]), cx);
      var vy = fSub(fFromInt(r.xy[1]), cy);
      var dot = fAdd(fMul(vx, fFromInt(dir[0])), fMul(vy, fFromInt(dir[1])));
      var proj = fDiv(dot, fFromInt(dir[0] * dir[0] + dir[1] * dir[1]));
      if (proj.n > 0n) groups[r.direction].push(proj);
      else dropped[r.direction] += 1;
    });
    // ceil(n/4) exactly: floor((n + 3) / 4).
    var measured = groups.map(function (g) {
      return g.length ? orderStatistic(g, Math.floor((g.length + 3) / 4)) : null;
    });
    var measuredIdx = checkCommon(directions, measured, deadZone, hysteresis);
    var knots = buildKnots(directions);
    var fill = fillMissing(knots, directions, measured);
    var counts = groups.map(function (g) { return g.length; });
    var projections = groups.map(function (g) {
      return g.map(fToNumber).sort(function (a, b) { return a - b; });
    });

    return finish({
      directions: directions,
      knots: knots,
      center: [cx, cy],
      deadZone: deadZone,
      measured: measured,
      measuredIdx: measuredIdx,
      radii: fill.radii,
      filled: fill.filled,
      projections: projections,
      projectionCounts: counts,
      droppedCounts: dropped,
      hysteresis: hysteresis,
      neutral: neutral.map(function (p) { return [p[0], p[1]]; }),
      rim: input.rim.map(function (r) { return { direction: r.direction, xy: [r.xy[0], r.xy[1]] }; }),
      rules: typeof input.rules === 'string' ? input.rules : null
    });
  }

  function fromDerived(input, directions) {
    var d = input.derived;
    var center = [fFromString(d.center[0]), fFromString(d.center[1])];
    var deadZone = fFromString(d.deadZone);
    var radii = d.radii.map(fFromString);
    if (radii.length !== directions.length) {
      throw new StickError('calibration', '半径个数与方向个数不一致');
    }
    var measured = (Array.isArray(d.measured) ? d.measured : directions.map(function () { return null; }))
      .map(function (v) { return v === null || v === undefined ? null : fFromString(v); });
    if (measured.length !== directions.length) {
      throw new StickError('calibration', '实测半径个数与方向个数不一致');
    }
    // A live override (the page's hysteresis control) wins over the stored
    // value, so changing hysteresis re-derives without invalidating the file.
    var hysteresis = input.hysteresis !== undefined && input.hysteresis !== null
      ? input.hysteresis
      : d.hysteresis;
    var measuredIdx = checkCommon(directions, measured, deadZone, hysteresis);
    radii.forEach(function (r, i) {
      if (fCmp(r, deadZone) <= 0) {
        throw new StickError('calibration', '方向 ' + i + ' 的半径不大于静区半径');
      }
    });
    var knots = buildKnots(directions);
    var fill = fillMissing(knots, directions, measured);

    return finish({
      directions: directions,
      knots: knots,
      center: center,
      deadZone: deadZone,
      measured: measured,
      measuredIdx: measuredIdx,
      radii: radii,
      filled: fill.filled,
      projections: null,
      projectionCounts: null,
      droppedCounts: null,
      hysteresis: hysteresis,
      neutral: Array.isArray(input.neutral)
        ? input.neutral.map(function (p) { return [p[0], p[1]]; }) : [],
      rim: Array.isArray(input.rim)
        ? input.rim.map(function (r) { return { direction: r.direction, xy: [r.xy[0], r.xy[1]] }; })
        : [],
      rules: typeof input.rules === 'string' ? input.rules : null
    });
  }

  function finish(cal) {
    cal.centerNum = [fToNumber(cal.center[0]), fToNumber(cal.center[1])];
    cal.deadZoneNum = fToNumber(cal.deadZone);
    cal.measuredNum = cal.measured.map(function (r) { return r === null ? null : fToNumber(r); });
    cal.radiiNum = cal.radii.map(fToNumber);
    cal.activation = fAdd(cal.deadZone, fFromInt(cal.hysteresis));
    cal.activationNum = cal.deadZoneNum + cal.hysteresis;
    cal.fillByDirection = {};
    cal.filled.forEach(function (f) {
      cal.fillByDirection[f.direction] = {
        direction: f.direction,
        between: f.between,
        t: fToNumber(f.t),
        radius: fToNumber(f.radius)
      };
    });
    return cal;
  }

  function sameCalibration(a, b) {
    if (fCmp(a.center[0], b.center[0]) !== 0 || fCmp(a.center[1], b.center[1]) !== 0) return false;
    if (fCmp(a.deadZone, b.deadZone) !== 0) return false;
    if (a.radii.length !== b.radii.length) return false;
    for (var i = 0; i < a.radii.length; i++) {
      if (fCmp(a.radii[i], b.radii[i]) !== 0) return false;
    }
    return true;
  }

  /* Calibration from a document. Raw samples are authoritative; a derived
   * block lets a reimported calibration reproduce exactly even from rounded
   * display data, and is verified against the raw samples when both exist. */
  function calibrate(input) {
    if (!input || typeof input !== 'object') {
      throw new StickError('input', '校准数据必须是对象');
    }
    var directions = normaliseDirections(input.directions);
    if (input.derived && typeof input.derived === 'object') {
      var derivedCal = fromDerived(input, directions);
      if (Array.isArray(input.neutral) && input.neutral.length && Array.isArray(input.rim)) {
        var fresh = fromRim(input, directions);
        if (!sameCalibration(fresh, derivedCal)) {
          throw new StickError('calibration',
            '校准结果与原始采样不一致。若手工改过采样数据，请删掉 derived 块后重新计算。');
        }
      }
      return derivedCal;
    }
    return fromRim(input, directions);
  }

  /* Exact export document. derived holds rationals as "n" or "n/d", so the
   * file reimports to identical numbers. */
  function exportCalibration(cal, extra) {
    extra = extra || {};
    var doc = {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt: (extra && extra.exportedAt) || new Date().toISOString(),
      rules: cal.rules,
      directions: cal.directions.map(function (d) { return [d[0], d[1]]; }),
      hysteresis: cal.hysteresis,
      neutral: cal.neutral.map(function (p) { return [p[0], p[1]]; }),
      rim: cal.rim.map(function (r) { return { direction: r.direction, xy: [r.xy[0], r.xy[1]] }; }),
      derived: {
        hysteresis: cal.hysteresis,
        center: cal.center.map(fToString),
        deadZone: fToString(cal.deadZone),
        activation: fToString(cal.activation),
        measured: cal.measured.map(function (r) { return r === null ? null : fToString(r); }),
        radii: cal.radii.map(fToString),
        filled: cal.filled.map(function (f) {
          return {
            direction: f.direction,
            between: f.between.slice(),
            t: fToString(f.t),
            radius: fToString(f.radius)
          };
        })
      }
    };
    if (extra.name) doc.name = String(extra.name);
    // Carry the trace so the file replays on its own, but keep the file
    // reasonable: a huge trace is exported through the CSV path instead.
    if (Array.isArray(extra.trace) && extra.trace.length <= TRACE_INLINE_LIMIT) {
      doc.trace = extra.trace.map(function (p) { return [p[0], p[1]]; });
      doc.traceIncluded = true;
    } else {
      doc.traceIncluded = false;
    }
    return doc;
  }

  /* Radius at perimeter position p (rational in [0,8)), linearly interpolated
   * between the adjacent direction knots, wrapping through 8 -> 0. */
  function radiusAt(cal, p) {
    var knots = cal.knots;
    var n = knots.length;
    var lo = -1, hi = -1;
    for (var i = 0; i < n; i++) {
      if (fCmp(knots[i].pos, p) <= 0) lo = i;
      else if (hi === -1) hi = i;
    }
    var a, b, pAdj, posA, posB;
    if (lo === -1) {
      a = knots[n - 1]; b = knots[0];
      posA = a.pos; posB = fAdd(b.pos, frac(8n)); pAdj = fAdd(p, frac(8n));
    } else if (hi === -1) {
      a = knots[n - 1]; b = knots[0];
      posA = a.pos; posB = fAdd(b.pos, frac(8n)); pAdj = p;
    } else {
      a = knots[lo]; b = knots[hi];
      posA = a.pos; posB = b.pos; pAdj = p;
    }
    var ra = cal.radii[a.index], rb = cal.radii[b.index];
    if (fCmp(pAdj, posA) === 0) {
      return { radius: ra, a: a.index, b: b.index, t: 0 };
    }
    var t = fDiv(fSub(pAdj, posA), fSub(posB, posA));
    return {
      radius: fAdd(ra, fMul(fSub(rb, ra), t)),
      a: a.index, b: b.index, t: fToNumber(t)
    };
  }

  /* ------------------------------------------------------------ one packet */

  /* Geometry of one packet, independent of the gate state. */
  function evaluate(cal, packet) {
    if (!Array.isArray(packet) || packet.length !== 2 ||
        !isInteger(packet[0]) || !isInteger(packet[1])) {
      throw new StickError('trace', '每拍必须是两个整数坐标');
    }
    var dxr = fSub(fFromInt(packet[0]), cal.center[0]);
    var dyr = fSub(fFromInt(packet[1]), cal.center[1]);
    // Scale both offsets to a common integer denominator so the square
    // geometry below is exact even with a fractional centre.
    var g = dxr.d / bgcd(dxr.d, dyr.d) * dyr.d;
    var X = dxr.n * (g / dxr.d);
    var Y = dyr.n * (g / dyr.d);
    var ax = babs(X), ay = babs(Y);
    var M = ax >= ay ? ax : ay;
    var m = frac(M, g);

    var res = {
      packet: [packet[0], packet[1]],
      dx: fToNumber(dxr), dy: fToNumber(dyr), m: fToNumber(m),
      mRat: m,
      perimeter: null, radius: null, bracket: null,
      amplitude: 0, amplitudeRaw: 0,
      clamped: false,
      outExact: [0, 0],
      outFull: [0, 0],
      activePow: 0
    };
    if (M === 0n) return res;

    var p = perimeterPosition(X, Y);
    var hit = radiusAt(cal, p);
    var r = hit.radius;
    var amp = fDiv(fSub(m, cal.deadZone), fSub(r, cal.deadZone));

    res.perimeter = fToNumber(p);
    res.radius = fToNumber(r);
    res.bracket = { a: hit.a, b: hit.b, t: hit.t };
    res.amplitudeRaw = fToNumber(amp);

    var clamped = amp;
    if (fCmp(clamped, ZERO) < 0) { clamped = ZERO; res.clamped = true; }
    else if (fCmp(clamped, ONE) > 0) { clamped = ONE; res.clamped = true; }
    res.amplitude = fToNumber(clamped);

    if (clamped.n !== 0n) {
      // component = (X/M) * amp * 32767
      var den = M * clamped.d;
      var num = clamped.n * 32767n;
      res.outExact = [
        Number(X * num) / Number(den),
        Number(Y * num) / Number(den)
      ];
      res.outFull = [
        Number(roundHalfEven(X * num, den)),
        Number(roundHalfEven(Y * num, den))
      ];
    }
    return res;
  }

  /* Fold the whole trace from packet 0. */
  function replay(trace, cal) {
    if (!Array.isArray(trace)) throw new StickError('trace', '轨迹必须是数组');
    if (trace.length > MAX_PACKETS) {
      throw new StickError('trace', '轨迹超过 20 万拍上限（' + trace.length + ' 拍）');
    }
    var n = trace.length;
    var state = new Uint8Array(n);
    var activated = new Uint8Array(n);
    var released = new Uint8Array(n);
    var outX = new Int16Array(n);
    var outY = new Int16Array(n);
    var mArr = new Float64Array(n);
    var perimeter = new Float64Array(n);
    var radius = new Float64Array(n);
    var amplitude = new Float64Array(n);
    var stateStart = new Int32Array(n);
    var start = -1;
    var active = false;
    for (var i = 0; i < n; i++) {
      var ev = evaluate(cal, trace[i]);
      var nowActive = active;
      var act = false, rel = false;
      if (!active) {
        if (fCmp(ev.mRat, cal.activation) >= 0) {
          active = true; nowActive = true; act = true; start = i;
        }
      } else if (fCmp(ev.mRat, cal.deadZone) <= 0) {
        active = false; nowActive = false; rel = true; start = i;
      }
      if (act) activated[i] = 1;
      if (rel) released[i] = 1;
      state[i] = nowActive ? 1 : 0;
      stateStart[i] = start;
      mArr[i] = ev.m;
      perimeter[i] = ev.perimeter === null ? NaN : ev.perimeter;
      radius[i] = ev.radius === null ? NaN : ev.radius;
      amplitude[i] = ev.amplitude;
      if (nowActive) {
        outX[i] = ev.outFull[0];
        outY[i] = ev.outFull[1];
      }
    }
    return {
      length: n,
      state: state,
      activated: activated,
      released: released,
      outX: outX,
      outY: outY,
      m: mArr,
      perimeter: perimeter,
      radius: radius,
      amplitude: amplitude,
      stateStart: stateStart
    };
  }

  /* Everything the current-packet panel needs, for any index. Seek is this. */
  function packetView(trace, cal, replayData, index) {
    if (!Number.isInteger(index) || index < 0 || index >= trace.length) return null;
    var ev = evaluate(cal, trace[index]);
    return {
      index: index,
      packet: [trace[index][0], trace[index][1]],
      evaluation: ev,
      active: replayData.state[index] === 1,
      activated: replayData.activated[index] === 1,
      released: replayData.released[index] === 1,
      stateStart: replayData.stateStart[index],
      out: [replayData.outX[index], replayData.outY[index]]
    };
  }

  /* ------------------------------------------------------------- documents */

  function validateDataset(doc) {
    if (!doc || typeof doc !== 'object') {
      throw new StickError('doc', '文件内容不是 JSON 对象');
    }
    var directions = normaliseDirections(doc.directions);
    if (!Array.isArray(doc.neutral) || !doc.neutral.length) {
      throw new StickError('neutral', '缺少静区采样 neutral');
    }
    doc.neutral.forEach(function (p, i) {
      if (!Array.isArray(p) || p.length !== 2 || !isInteger(p[0]) || !isInteger(p[1])) {
        throw new StickError('neutral', '静区采样 ' + i + ' 必须是两个整数');
      }
    });
    if (!Array.isArray(doc.rim)) {
      throw new StickError('rim', '缺少外圈采样 rim');
    }
    if (!Array.isArray(doc.trace)) {
      throw new StickError('trace', '缺少轨迹 trace');
    }
    if (doc.trace.length > MAX_PACKETS) {
      throw new StickError('trace', '轨迹超过 20 万拍上限（' + doc.trace.length + ' 拍）');
    }
    doc.trace.forEach(function (p, i) {
      if (!Array.isArray(p) || p.length !== 2 ||
          !isInteger(p[0]) || !isInteger(p[1]) ||
          p[0] < -32768 || p[0] > 32767 || p[1] < -32768 || p[1] > 32767) {
        throw new StickError('trace', '第 ' + i + ' 拍不是两个有符号 16 位整数');
      }
    });
    return {
      directions: directions,
      neutral: doc.neutral.map(function (p) { return [p[0], p[1]]; }),
      rim: doc.rim.map(function (r) {
        return { direction: r.direction, xy: [r.xy[0], r.xy[1]] };
      }),
      hysteresis: doc.hysteresis,
      derived: doc.derived && typeof doc.derived === 'object' ? doc.derived : null,
      trace: doc.trace.map(function (p) { return [p[0], p[1]]; }),
      rules: typeof doc.rules === 'string' ? doc.rules : null,
      name: typeof doc.name === 'string' ? doc.name : null
    };
  }

  /* ------------------------------------------------------------- code dump */

  /* Per-packet output rows for export: index, input axes, gate state, output. */
  function codeRows(trace, replayData) {
    var rows = new Array(trace.length);
    for (var i = 0; i < trace.length; i++) {
      rows[i] = [
        i,
        trace[i][0],
        trace[i][1],
        replayData.state[i],
        replayData.outX[i],
        replayData.outY[i]
      ];
    }
    return rows;
  }

  /* ------------------------------------------------------------- formatting */

  function numText(f, maxDp) {
    if (f === null || f === undefined) return '—';
    return numberText(fToNumber(f), maxDp);
  }

  function numberText(v, maxDp) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    if (Number.isInteger(v)) return String(v);
    var dp = maxDp === undefined ? 4 : maxDp;
    var s = v.toFixed(dp);
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }

  return {
    StickError: StickError,
    MAX_PACKETS: MAX_PACKETS,
    TRACE_INLINE_LIMIT: TRACE_INLINE_LIMIT,
    EXPORT_FORMAT: EXPORT_FORMAT,
    EXPORT_VERSION: EXPORT_VERSION,
    frac: frac,
    fToNumber: fToNumber,
    fToString: fToString,
    fFromString: fFromString,
    roundHalfEven: roundHalfEven,
    lowerMedian: lowerMedian,
    orderStatistic: orderStatistic,
    perimeterPosition: perimeterPosition,
    calibrate: calibrate,
    radiusAt: radiusAt,
    evaluate: evaluate,
    replay: replay,
    packetView: packetView,
    validateDataset: validateDataset,
    exportCalibration: exportCalibration,
    codeRows: codeRows,
    numText: numText,
    numberText: numberText
  };
});
