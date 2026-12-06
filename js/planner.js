/*!
 * coast-energy-planner / planner.js
 * 电动滑板竞速关 · 分段配速全局最优求解器
 *
 * 纯自研动态规划，不使用任何现成优化求解器 / MILP / 搜索库。
 *
 * 模型（与 samples/coast-energy.json 的 guide 一致）：
 *   - 共 N <= 1200 段；每段只能选 modes 中列出的档位（速度档 1..16）。
 *   - 第 i 段选档 s 相对“入段档” p（第 0 段为 start.speed，其余为上一段所选档）：
 *       s > p 时  s - p <= seg.rise
 *       s < p 时  p - s <= seg.fall
 *   - 入段时电量 c 必须 >= mode.spend；跑完后电量变为
 *       c' = min(capacity, c - spend + regen)   （回收电跑完才加，且不超上限）
 *   - 终点：最后一段档位 ∈ [finish.minSpeed, finish.maxSpeed]，且终点电量 >= finish.minCharge。
 *
 * 目标（严格字典序）：
 *   1) 总时间 T = Σ dist_i / speed_i 最小，按公共分母精确整数比较（不用浮点比大小）；
 *   2) 同时间 -> 终点余电多者；
 *   3) 再同 -> 档位序列按档位数值的字典序最小。
 *
 * 状态 DP：dp[i][g][c] = 走完第 i 段、末档为全局档索引 g、电量为 c 时的
 *          最小精确时间刻度；每个状态只保留“时间最小、同时间序列字典序最小”的前缀。
 *          规模 O(N * G * (C+1) * M)，其中 G <= 16、C <= 128、M <= 16。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  }
  if (global) {
    global.CoastPlanner = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  var MAX_SEGMENTS = 1200;
  var MAX_GEAR = 16;
  var MAX_DIST = 1000000;

  function ValidationError(errors) {
    var msg = Array.isArray(errors) ? errors.join('\n') : String(errors);
    this.name = 'ValidationError';
    this.message = msg;
    this.errors = Array.isArray(errors) ? errors.slice() : [String(errors)];
    if (Error.captureStackTrace) Error.captureStackTrace(this, ValidationError);
  }
  ValidationError.prototype = Object.create(Error.prototype);
  ValidationError.prototype.constructor = ValidationError;

  function isInt(v) {
    return typeof v === 'number' && Number.isInteger(v);
  }

  function gcd(a, b) {
    a = Math.abs(a);
    b = Math.abs(b);
    while (b) {
      var t = a % b;
      a = b;
      b = t;
    }
    return a || 1;
  }

  function lcm(a, b) {
    return (a / gcd(a, b)) * b;
  }

  function csvCell(v) {
    var s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /**
   * 校验并归一化导入的 JSON。
   * @param {object} raw 解析后的 JSON
   * @param {{startCharge?:number}} [options] 网页上可改的起步电量（覆盖 start.charge）
   * @returns {object} scenario
   * @throws {ValidationError} 含全部字段错误
   */
  function normalize(raw, options) {
    options = options || {};
    var errors = [];

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValidationError(['JSON 顶层必须是一个对象']);
    }

    var capacity = raw.capacity;
    if (!isInt(capacity) || capacity < 1 || capacity > 128) {
      errors.push('capacity（电池容量）必须是 1–128 的整数');
    }

    var startSpeed = null;
    var startChargeFile = null;
    var start = raw.start;
    if (!start || typeof start !== 'object' || Array.isArray(start)) {
      errors.push('缺少 start 对象（需要 speed 起步档与 charge 起步电量）');
    } else {
      if (!isInt(start.speed) || start.speed < 0 || start.speed > MAX_GEAR) {
        errors.push('start.speed（起步档）必须是 0–16 的整数（初始档可为 0）');
      } else {
        startSpeed = start.speed;
      }
      if (!isInt(start.charge) || start.charge < 0) {
        errors.push('start.charge（起步电量）必须是非负整数');
      } else {
        startChargeFile = start.charge;
      }
    }

    var finish = null;
    var fin = raw.finish;
    if (!fin || typeof fin !== 'object' || Array.isArray(fin)) {
      errors.push('缺少 finish 对象（需要 minSpeed、maxSpeed、minCharge）');
    } else {
      var minSpeed = fin.minSpeed;
      var maxSpeed = fin.maxSpeed;
      var minCharge = fin.minCharge;
      if (!isInt(minSpeed) || minSpeed < 0 || minSpeed > MAX_GEAR) {
        errors.push('finish.minSpeed 必须是 0–16 的整数');
      }
      if (!isInt(maxSpeed) || maxSpeed < 0 || maxSpeed > MAX_GEAR) {
        errors.push('finish.maxSpeed 必须是 0–16 的整数');
      }
      if (isInt(minSpeed) && isInt(maxSpeed) && minSpeed > maxSpeed) {
        errors.push('finish.minSpeed 不能大于 finish.maxSpeed');
      }
      if (!isInt(minCharge) || minCharge < 0) {
        errors.push('finish.minCharge（终点最低电量）必须是非负整数');
      }
      finish = { minSpeed: minSpeed, maxSpeed: maxSpeed, minCharge: minCharge };
    }

    var rawSegs = raw.segments;
    if (!Array.isArray(rawSegs) || rawSegs.length === 0) {
      errors.push('segments 必须是非空数组');
    } else if (rawSegs.length > MAX_SEGMENTS) {
      errors.push('segments 最多 ' + MAX_SEGMENTS + ' 段，当前为 ' + rawSegs.length + ' 段');
    }

    var segments = [];
    if (Array.isArray(rawSegs)) {
      for (var i = 0; i < rawSegs.length; i++) {
        var seg = rawSegs[i];
        var where = '第 ' + (i + 1) + ' 段';
        if (!seg || typeof seg !== 'object' || Array.isArray(seg)) {
          errors.push(where + ' 必须是对象');
          continue;
        }
        var dist = seg.dist;
        var rise = seg.rise;
        var fall = seg.fall;
        if (!isInt(dist) || dist < 1 || dist > MAX_DIST) {
          errors.push(where + ' dist 必须是 1–1000000 的正整数');
        }
        if (!isInt(rise) || rise < 0) {
          errors.push(where + ' rise（最大升档数）必须是非负整数');
        }
        if (!isInt(fall) || fall < 0) {
          errors.push(where + ' fall（最大降档数）必须是非负整数');
        }
        var modesRaw = seg.modes;
        if (!Array.isArray(modesRaw) || modesRaw.length === 0) {
          errors.push(where + ' modes 必须是非空数组');
          continue;
        }
        var seen = Object.create(null);
        var modes = [];
        for (var j = 0; j < modesRaw.length; j++) {
          var m = modesRaw[j];
          var mw = where + ' modes[' + j + ']';
          if (!m || typeof m !== 'object' || Array.isArray(m)) {
            errors.push(mw + ' 必须是对象');
            continue;
          }
          var okSpeed = isInt(m.speed) && m.speed >= 1 && m.speed <= MAX_GEAR;
          var okSpend = isInt(m.spend) && m.spend >= 0;
          var okRegen = isInt(m.regen) && m.regen >= 0;
          if (!okSpeed) {
            errors.push(mw + '.speed 必须是 1–16 的整数档位');
          } else if (seen[m.speed]) {
            errors.push(where + ' 档位 ' + m.speed + ' 重复（每档最多一项）');
          } else {
            seen[m.speed] = true;
          }
          if (!okSpend) errors.push(mw + '.spend（耗电）必须是非负整数');
          if (!okRegen) errors.push(mw + '.regen（回收电）必须是非负整数');
          if (okSpeed && okSpend && okRegen) {
            modes.push({ speed: m.speed, spend: m.spend, regen: m.regen });
          }
        }
        if (isInt(dist) && dist >= 1 && dist <= MAX_DIST &&
            isInt(rise) && rise >= 0 && isInt(fall) && fall >= 0 && modes.length) {
          modes.sort(function (a, b) { return a.speed - b.speed; });
          segments.push({ index: i, dist: dist, rise: rise, fall: fall, modes: modes });
        }
      }
    }

    if (errors.length) throw new ValidationError(errors);

    var startCharge = startChargeFile;
    var ov = options.startCharge;
    if (ov !== undefined && ov !== null && ov !== '') {
      if (!isInt(ov) || ov < 0 || ov > capacity) {
        throw new ValidationError(['起步电量必须是 0–' + capacity + ' 之间的整数']);
      }
      startCharge = ov;
    }

    // 全部出现过的档位（数值升序），公共分母 L = lcm(所有档速)。
    // 档速均在 1..16，故 L 整除 720720；任何 Σ dist*(L/speed) 都精确落在
    // Number 安全整数范围内（上限约 8.65e14 < 2^53），可用 Float64Array 精确比较。
    var speedSet = Object.create(null);
    var speeds = [];
    for (var si = 0; si < segments.length; si++) {
      var smodes = segments[si].modes;
      for (var sj = 0; sj < smodes.length; sj++) {
        var sp = smodes[sj].speed;
        if (!speedSet[sp]) {
          speedSet[sp] = true;
          speeds.push(sp);
        }
      }
    }
    speeds.sort(function (a, b) { return a - b; });
    var speedToG = Object.create(null);
    var L = 1;
    for (var k = 0; k < speeds.length; k++) {
      speedToG[speeds[k]] = k;
      L = lcm(L, speeds[k]);
    }
    for (var ai = 0; ai < segments.length; ai++) {
      var segA = segments[ai];
      for (var aj = 0; aj < segA.modes.length; aj++) {
        var mm = segA.modes[aj];
        mm.g = speedToG[mm.speed];
        mm.timeUnit = segA.dist * (L / mm.speed); // 该档段时间在 L 刻度下的整数分子
      }
    }

    return {
      n: segments.length,
      capacity: capacity,
      startSpeed: startSpeed,
      startCharge: startCharge,
      finish: finish,
      segments: segments,
      speeds: speeds,
      L: L
    };
  }

  function hasOccupied(table, size) {
    for (var i = 0; i < size; i++) {
      if (table.time[i] !== Infinity) return true;
    }
    return false;
  }

  function deadResult(deadSegment, sc) {
    return {
      ok: false,
      code: 'dead',
      deadSegment: deadSegment,
      message: '第 ' + (deadSegment + 1) + ' 段没有任何可行走法：从所有可达状态出发，' +
        '没有档位能同时满足相对入段档的升降限制与“入段电量 ≥ 耗电”。',
      hint: '可以调高起步电量后重试；若数据允许，也可检查该段 rise/fall 与 modes 的耗电设置。'
    };
  }

  function finishResult(sc, last, stride, size) {
    var f = sc.finish;
    var reachable = 0;
    var gearIntervalReachable = false;
    var maxChargeWithinGear = -1;
    var maxChargeOverall = -1;
    var reachableSpeeds = [];
    for (var cell = 0; cell < size; cell++) {
      if (last.time[cell] === Infinity) continue;
      reachable++;
      var g = (cell / stride) | 0;
      var c = cell % stride;
      var speed = sc.speeds[g];
      if (c > maxChargeOverall) maxChargeOverall = c;
      if (speed >= f.minSpeed && speed <= f.maxSpeed) {
        gearIntervalReachable = true;
        if (c > maxChargeWithinGear) maxChargeWithinGear = c;
      }
      if (reachableSpeeds.indexOf(speed) === -1) reachableSpeeds.push(speed);
    }
    reachableSpeeds.sort(function (a, b) { return a - b; });
    return {
      ok: false,
      code: 'finish',
      deadSegment: null,
      message: '全程各段都能跑完，但终点约束无法同时满足：终档须在 [' +
        f.minSpeed + ', ' + f.maxSpeed + ']，且终点余电 ≥ ' + f.minCharge + '。',
      hint: '可调高起步电量，或检查 finish 区间 / 最低电量要求。',
      diagnostics: {
        reachableTerminalStates: reachable,
        gearIntervalReachable: gearIntervalReachable,
        maxChargeWithinFinishGear: maxChargeWithinGear,
        maxChargeOverall: maxChargeOverall,
        reachableFinalSpeeds: reachableSpeeds
      }
    };
  }

  /**
   * 求解归一化后的 scenario。
   * @returns {object} 成功为 {ok:true, ...plan}，失败为 {ok:false, code, message,...}
   */
  function solve(sc) {
    var N = sc.segments.length;
    var C = sc.capacity;
    var stride = C + 1;
    var G = sc.speeds.length;
    var size = G * stride;

    function makeTable() {
      return {
        time: new Float64Array(size).fill(Infinity), // L 刻度下的最小时间分子
        rank: new Int32Array(size).fill(-1),          // 同层保留路径的字典序名次
        parent: new Int32Array(size).fill(-1)        // 上一层单元格索引
      };
    }

    // 给本层所有保留单元格按“完整档位序列字典序”分配紧凑名次（名次即顺序键）。
    function assignRanks(table, prev, layerIndex) {
      var occ = [];
      for (var cell = 0; cell < size; cell++) {
        if (table.time[cell] !== Infinity) occ.push(cell);
      }
      occ.sort(function (a, b) {
        var ga = (a / stride) | 0;
        var gb = (b / stride) | 0;
        if (layerIndex === 0) {
          if (ga !== gb) return sc.speeds[ga] - sc.speeds[gb];
          return (a % stride) - (b % stride);
        }
        var ra = prev.rank[table.parent[a]];
        var rb = prev.rank[table.parent[b]];
        if (ra !== rb) return ra - rb;          // 前缀序列的字典序
        if (ga !== gb) return sc.speeds[ga] - sc.speeds[gb]; // 末档
        return (a % stride) - (b % stride);
      });
      for (var k = 0; k < occ.length; k++) table.rank[occ[k]] = k;
      return occ;
    }

    var layers = [];

    // 第 0 段：入段档 = start.speed，入段电量 = startCharge。
    var first = makeTable();
    var seg0 = sc.segments[0];
    for (var mi = 0; mi < seg0.modes.length; mi++) {
      var m0 = seg0.modes[mi];
      var delta0 = m0.speed - sc.startSpeed;
      if (delta0 > 0 ? delta0 > seg0.rise : -delta0 > seg0.fall) continue;
      if (sc.startCharge < m0.spend) continue;
      var c10 = sc.startCharge - m0.spend + m0.regen;
      if (c10 > C) c10 = C;
      var cell0 = m0.g * stride + c10;
      first.time[cell0] = m0.timeUnit;
      first.parent[cell0] = -1;
    }
    if (!hasOccupied(first, size)) return deadResult(0, sc);
    assignRanks(first, null, 0);
    layers.push(first);

    for (var i = 1; i < N; i++) {
      var prev = layers[i - 1];
      var cur = makeTable();
      var seg = sc.segments[i];

      for (var pc = 0; pc < size; pc++) {
        var pt = prev.time[pc];
        if (pt === Infinity) continue;
        var pg = (pc / stride) | 0;
        var c0 = pc % stride;
        var prevGear = sc.speeds[pg];
        var prevRank = prev.rank[pc];

        for (var k = 0; k < seg.modes.length; k++) {
          var m = seg.modes[k];
          var delta = m.speed - prevGear;
          if (delta > 0 ? delta > seg.rise : -delta > seg.fall) continue;
          if (c0 < m.spend) continue; // 入段必须付得起耗电

          var c1 = c0 - m.spend + m.regen; // 跑完才加回收
          if (c1 > C) c1 = C;              // 不超过电池上限
          var cell = m.g * stride + c1;
          var t1 = pt + m.timeUnit;

          var bestT = cur.time[cell];
          if (t1 < bestT) {
            cur.time[cell] = t1;
            cur.parent[cell] = pc;
          } else if (t1 === bestT) {
            // 同时间到同一状态：保留前缀字典序更小者
            var oldParent = cur.parent[cell];
            if (prevRank < prev.rank[oldParent]) cur.parent[cell] = pc;
          }
        }
      }

      if (!hasOccupied(cur, size)) return deadResult(i, sc);
      assignRanks(cur, prev, i);
      layers.push(cur);
    }

    // 终点筛选：终档区间 + 最低余电；比较 (时间, -余电, 字典序名次)。
    var last = layers[N - 1];
    var f = sc.finish;
    var bestCell = -1;
    var bestC = -1;
    for (var ec = 0; ec < size; ec++) {
      if (last.time[ec] === Infinity) continue;
      var eg = (ec / stride) | 0;
      var ecCharge = ec % stride;
      var eSpeed = sc.speeds[eg];
      if (eSpeed < f.minSpeed || eSpeed > f.maxSpeed) continue;
      if (ecCharge < f.minCharge) continue;

      if (bestCell === -1) {
        bestCell = ec;
        bestC = ecCharge;
        continue;
      }
      var bt = last.time[bestCell];
      var ct = last.time[ec];
      if (ct < bt ||
          (ct === bt && (ecCharge > bestC ||
            (ecCharge === bestC && last.rank[ec] < last.rank[bestCell])))) {
        bestCell = ec;
        bestC = ecCharge;
      }
    }
    if (bestCell === -1) return finishResult(sc, last, stride, size);

    // 回溯最优序列与沿程电量
    var rows = new Array(N);
    var chargeAfter = new Array(N);
    var walk = bestCell;
    for (var ri = N - 1; ri >= 0; ri--) {
      var table = layers[ri];
      var rg = (walk / stride) | 0;
      var rc = walk % stride;
      var rSpeed = sc.speeds[rg];
      var rSeg = sc.segments[ri];
      var rMode = null;
      for (var rmi = 0; rmi < rSeg.modes.length; rmi++) {
        if (rSeg.modes[rmi].speed === rSpeed) { rMode = rSeg.modes[rmi]; break; }
      }
      chargeAfter[ri] = rc;
      rows[ri] = {
        index: ri,
        dist: rSeg.dist,
        rise: rSeg.rise,
        fall: rSeg.fall,
        speed: rSpeed,
        spend: rMode.spend,
        regen: rMode.regen,
        timeScaled: rMode.timeUnit,
        chargeAfter: rc
      };
      walk = table.parent[walk];
    }
    for (var ci = 0; ci < N; ci++) {
      rows[ci].chargeBefore = ci === 0 ? sc.startCharge : chargeAfter[ci - 1];
    }

    var totalScaled = last.time[bestCell];
    var reduceGcd = gcd(totalScaled, sc.L);
    var finalSpeed = sc.speeds[(bestCell / stride) | 0];

    return {
      ok: true,
      code: 'optimal',
      n: N,
      L: sc.L,
      totalScaled: totalScaled,
      totalExact: {
        numerator: totalScaled / reduceGcd,
        denominator: sc.L / reduceGcd
      },
      totalDecimal: totalScaled / sc.L,
      finalSpeed: finalSpeed,
      finalCharge: chargeAfter[N - 1],
      rows: rows,
      gears: rows.map(function (r) { return r.speed; })
    };
  }

  /**
   * 独立校验一条给定档位序列（测试 / 自检用），返回精确时间与电量轨迹。
   */
  function evaluateSequence(sc, gears) {
    var N = sc.segments.length;
    if (!Array.isArray(gears) || gears.length !== N) {
      return { ok: false, error: '档位序列长度与段数不一致' };
    }
    var charge = sc.startCharge;
    var prevGear = sc.startSpeed;
    var totalScaled = 0;
    var rows = [];
    for (var i = 0; i < N; i++) {
      var seg = sc.segments[i];
      var speed = gears[i];
      var mode = null;
      for (var k = 0; k < seg.modes.length; k++) {
        if (seg.modes[k].speed === speed) { mode = seg.modes[k]; break; }
      }
      if (!mode) return { ok: false, error: '第 ' + (i + 1) + ' 段未列出档位 ' + speed };
      var delta = speed - prevGear;
      if (delta > 0 ? delta > seg.rise : -delta > seg.fall) {
        return { ok: false, error: '第 ' + (i + 1) + ' 段相对入段档 ' + prevGear + ' 的升降幅度超限' };
      }
      if (charge < mode.spend) {
        return { ok: false, error: '第 ' + (i + 1) + ' 段入段电量 ' + charge + ' 不足以支付耗电 ' + mode.spend };
      }
      var before = charge;
      charge = charge - mode.spend + mode.regen;
      if (charge > sc.capacity) charge = sc.capacity;
      totalScaled += seg.dist * (sc.L / speed);
      rows.push({
        index: i, dist: seg.dist, speed: speed,
        spend: mode.spend, regen: mode.regen,
        chargeBefore: before, chargeAfter: charge
      });
      prevGear = speed;
    }
    var f = sc.finish;
    if (gears[N - 1] < f.minSpeed || gears[N - 1] > f.maxSpeed) {
      return { ok: false, error: '终点档位 ' + gears[N - 1] + ' 不在 [' + f.minSpeed + ',' + f.maxSpeed + ']' };
    }
    if (charge < f.minCharge) {
      return { ok: false, error: '终点余电 ' + charge + ' 低于最低要求 ' + f.minCharge };
    }
    var g = gcd(totalScaled, sc.L);
    return {
      ok: true,
      rows: rows,
      totalScaled: totalScaled,
      totalExact: { numerator: totalScaled / g, denominator: sc.L / g },
      totalDecimal: totalScaled / sc.L,
      finalCharge: charge,
      finalSpeed: gears[N - 1]
    };
  }

  /** 构造导出 JSON（各段档位 + 精确总时间 + 沿程电量）。 */
  function buildExport(sc, res, meta) {
    meta = meta || {};
    return {
      schema: 'coast-energy-plan/v1',
      generatedAt: new Date().toISOString(),
      source: {
        name: meta.sourceName || 'coast-energy.json',
        kind: meta.sourceKind || 'unknown'
      },
      parameters: {
        capacity: sc.capacity,
        startSpeed: sc.startSpeed,
        startCharge: sc.startCharge,
        finish: {
          minSpeed: sc.finish.minSpeed,
          maxSpeed: sc.finish.maxSpeed,
          minCharge: sc.finish.minCharge
        },
        segmentCount: sc.segments.length,
        exactCommonDenominator: sc.L
      },
      objective: {
        comparison: 'totalTime = sum(dist / gear), compared as exact rational; tie -> max finalCharge -> lexicographically smallest gear sequence',
        totalTimeExact: res.totalExact.numerator + '/' + res.totalExact.denominator,
        totalTimeNumerator: res.totalExact.numerator,
        totalTimeDenominator: res.totalExact.denominator,
        totalTimeDecimal: Number(res.totalDecimal.toFixed(12)),
        finalSpeed: res.finalSpeed,
        finalCharge: res.finalCharge
      },
      gears: res.gears.slice(),
      segments: res.rows.map(function (r) {
        var sg = gcd(r.dist, r.speed);
        return {
          segment: r.index + 1,
          dist: r.dist,
          gear: r.speed,
          riseLimit: r.rise,
          fallLimit: r.fall,
          spend: r.spend,
          regen: r.regen,
          chargeBefore: r.chargeBefore,
          chargeAfter: r.chargeAfter,
          segmentTimeExact: (r.dist / sg) + '/' + (r.speed / sg),
          segmentTimeDecimal: Number((r.dist / r.speed).toFixed(9))
        };
      })
    };
  }

  /** 构造 CSV 文本（不含 BOM；调用方可自行加 UTF-8 BOM）。 */
  function toCSV(sc, res) {
    var head = [
      '段号', '段长度', '档位', '升档上限', '降档上限', '耗电', '回收电',
      '入段电量', '跑完电量', '段时间(精确)', '段时间(约)'
    ];
    var lines = [head.join(',')];
    res.rows.forEach(function (r) {
      var sg = gcd(r.dist, r.speed);
      var cells = [
        r.index + 1, r.dist, r.speed, r.rise, r.fall,
        r.spend, r.regen, r.chargeBefore, r.chargeAfter,
        (r.dist / sg) + '/' + (r.speed / sg),
        (r.dist / r.speed).toFixed(6)
      ];
      lines.push(cells.map(csvCell).join(','));
    });
    lines.push([
      '精确总时间',
      res.totalExact.numerator + '/' + res.totalExact.denominator,
      '约' + res.totalDecimal.toFixed(9),
      '终点档位', res.finalSpeed,
      '终点余电', res.finalCharge,
      '起步电量', sc.startCharge
    ].map(csvCell).join(','));
    return lines.join('\r\n');
  }

  return {
    MAX_SEGMENTS: MAX_SEGMENTS,
    MAX_GEAR: MAX_GEAR,
    ValidationError: ValidationError,
    gcd: gcd,
    lcm: lcm,
    normalize: normalize,
    solve: solve,
    evaluateSequence: evaluateSequence,
    buildExport: buildExport,
    toCSV: toCSV
  };
});
