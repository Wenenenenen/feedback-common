/*!
 * chroma-legalizer 核心逻辑（无任何外部依赖，不调用现成色域转换器）
 *
 * 约定（逐字来自 samples/chroma-legal.json 的 "约定"）：
 *  1. y 长 w*h，u、v 长 ceil(w/2)*ceil(h/2)，均逐行。
 *     一个色度格 (cx,cy) 覆盖从 (2cx,2cy) 起的有效亮度格（2x2 块，奇数边只计图内像素）。
 *  2. 设 a=U-128、b=V-128：
 *        R = 16Y + 24b
 *        G = 16Y - 6a - 12b
 *        B = 16Y + 28a
 *  3. 范围判断用舍入前的 RGB，合法区间 0..4080（含两端）。
 *     预览把夹取后的值用 floor((值+8)/16) 转 8 位。
 *  4. locks 逐项列色度格 x、y 和 axes（"U" / "V" / "UV"），锁定轴用导入原码。
 *
 * 求解规则：在合法 8 位码对 (U,V)∈[0,255]^2 中，取离原码平方距离
 *           (U-U0)^2+(V-V0)^2 最小者；同距先比小 U，再比小 V。
 */
(function () {
  'use strict';

  var LIMIT_W = 1280;
  var LIMIT_H = 720;
  var RANGE_LO = 0;
  var RANGE_HI = 4080;
  var CODE_LO = 0;
  var CODE_HI = 255;
  // a = U-128 / b = V-128 的整数域
  var AB_LO = -128;
  var AB_HI = 127;

  /* ---------- 整数除法（d 恒为正；n 可负，结果为精确的 floor/ceil） ---------- */
  function floorDiv(n, d) { return Math.floor(n / d); }
  function ceilDiv(n, d) { return Math.floor((n + d - 1) / d); }

  function chromaDims(w, h) {
    return { cw: Math.ceil(w / 2), ch: Math.ceil(h / 2) };
  }

  /* ---------- 约定 #2：自行计算换算（不使用任何色域转换库） ---------- */
  function rawRGB(Y, U, V) {
    var a = U - 128;
    var b = V - 128;
    return [16 * Y + 24 * b, 16 * Y - 6 * a - 12 * b, 16 * Y + 28 * a];
  }

  function clampRange(c) {
    return c < RANGE_LO ? RANGE_LO : (c > RANGE_HI ? RANGE_HI : c);
  }

  /* 约定 #3：夹取后 floor((值+8)/16) 转 8 位 */
  function toPreview8(raw) {
    return Math.floor((clampRange(raw) + 8) / 16);
  }

  function previewRGB8(Y, U, V) {
    var rgb = rawRGB(Y, U, V);
    return [toPreview8(rgb[0]), toPreview8(rgb[1]), toPreview8(rgb[2])];
  }

  /** 单个像素在给定色度码下的全部换算值（供点组查表） */
  function pixelConvert(pixel, U, V) {
    var a = U - 128;
    var b = V - 128;
    var raw = [
      16 * pixel.Y + 24 * b,
      16 * pixel.Y - 6 * a - 12 * b,
      16 * pixel.Y + 28 * a
    ];
    var clamped = raw.map(clampRange);
    var rgb8 = clamped.map(function (c) { return Math.floor((c + 8) / 16); });
    var bad = raw.map(function (c) { return c < RANGE_LO || c > RANGE_HI; });
    return {
      x: pixel.x, y: pixel.y, Y: pixel.Y, U: U, V: V, a: a, b: b,
      raw: raw, clamped: clamped, rgb8: rgb8, bad: bad,
      legal: !bad[0] && !bad[1] && !bad[2]
    };
  }

  /* ---------- 校验与载入 ---------- */
  function isIntIn(v, lo, hi) {
    return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
  }

  function normalizeAxes(axes) {
    var u = false, v = false;
    if (typeof axes === 'string') {
      if (axes === 'U') u = true;
      else if (axes === 'V') v = true;
      else if (axes === 'UV') { u = true; v = true; }
      else return null;
    } else if (Array.isArray(axes)) {
      for (var i = 0; i < axes.length; i++) {
        if (axes[i] === 'U') u = true;
        else if (axes[i] === 'V') v = true;
        else return null;
      }
    } else {
      return null;
    }
    return { u: u, v: v };
  }

  /**
   * 校验并规范化导入的 JSON 对象。
   * 返回 { ok:true, model } 或 { ok:false, errors:[...] }。
   */
  function loadDocument(obj, sourceName) {
    var errors = [];
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, errors: ['JSON 顶层必须是对象（含 w、h、y、u、v）。'] };
    }
    var w = obj.w, h = obj.h;
    if (!Number.isInteger(w) || w < 1 || w > LIMIT_W) {
      errors.push('w 必须是 1..' + LIMIT_W + ' 的整数（当前：' + JSON.stringify(w) + '）。');
    }
    if (!Number.isInteger(h) || h < 1 || h > LIMIT_H) {
      errors.push('h 必须是 1..' + LIMIT_H + ' 的整数（当前：' + JSON.stringify(h) + '）。');
    }
    if (errors.length) return { ok: false, errors: errors };

    var dims = chromaDims(w, h);
    var expectY = w * h;
    var expectC = dims.cw * dims.ch;

    function checkPlane(name, arr, len) {
      if (!Array.isArray(arr)) { errors.push(name + ' 必须是数组。'); return null; }
      if (arr.length !== len) {
        errors.push(name + ' 长度应为 ' + len + '（w*h 或 ceil(w/2)*ceil(h/2)），实际 ' + arr.length + '。');
      }
      var badIdx = -1;
      for (var i = 0; i < arr.length; i++) {
        if (!isIntIn(arr[i], 0, 255)) { badIdx = i; break; }
      }
      if (badIdx >= 0) {
        errors.push(name + '[' + badIdx + ']=' + JSON.stringify(arr[badIdx]) + ' 不是 0..255 的八位整数。');
      }
      return arr;
    }

    var y = checkPlane('y', obj.y, expectY);
    var u = checkPlane('u', obj.u, expectC);
    var v = checkPlane('v', obj.v, expectC);

    var lockMap = new Map();
    if (obj.locks !== undefined) {
      if (!Array.isArray(obj.locks)) {
        errors.push('locks 必须是数组（每项含 x、y、axes）。');
      } else {
        for (var li = 0; li < obj.locks.length; li++) {
          var lk = obj.locks[li];
          var where = 'locks[' + li + ']';
          if (lk === null || typeof lk !== 'object') { errors.push(where + ' 必须是对象。'); continue; }
          if (!Number.isInteger(lk.x) || lk.x < 0 || lk.x >= dims.cw) {
            errors.push(where + '.x=' + JSON.stringify(lk.x) + ' 超出色度格 x 范围 0..' + (dims.cw - 1) + '。');
          }
          if (!Number.isInteger(lk.y) || lk.y < 0 || lk.y >= dims.ch) {
            errors.push(where + '.y=' + JSON.stringify(lk.y) + ' 超出色度格 y 范围 0..' + (dims.ch - 1) + '。');
          }
          var ax = normalizeAxes(lk.axes);
          if (!ax) { errors.push(where + '.axes=' + JSON.stringify(lk.axes) + ' 非法，应为 "U"、"V" 或 "UV"。'); }
          if (Number.isInteger(lk.x) && Number.isInteger(lk.y) &&
              lk.x >= 0 && lk.x < dims.cw && lk.y >= 0 && lk.y < dims.ch && ax) {
            var key = lk.y + ',' + lk.x;
            var prev = lockMap.get(key) || { u: false, v: false };
            lockMap.set(key, { u: prev.u || ax.u, v: prev.v || ax.v });
          }
        }
      }
    }

    if (errors.length) return { ok: false, errors: errors };

    return {
      ok: true,
      model: {
        sourceName: sourceName || '未命名 JSON',
        w: w, h: h,
        cw: dims.cw, ch: dims.ch,
        y: y, u0: u, v0: v,
        locks: lockMap,
        raw: obj
      }
    };
  }

  /* ---------- 分组：每个色度格一组，收集图内有效亮度像素 ---------- */
  function buildGroups(model) {
    var groups = [];
    for (var cy = 0; cy < model.ch; cy++) {
      for (var cx = 0; cx < model.cw; cx++) {
        var index = cy * model.cw + cx;
        var pixels = [];
        var ys = [];
        for (var dy = 0; dy < 2; dy++) {
          for (var dx = 0; dx < 2; dx++) {
            var x = 2 * cx + dx;
            var yy = 2 * cy + dy;
            if (x < model.w && yy < model.h) {
              var Y = model.y[yy * model.w + x];
              pixels.push({ x: x, y: yy, Y: Y });
              ys.push(Y);
            }
          }
        }
        groups.push({
          cx: cx, cy: cy, index: index,
          u0: model.u0[index], v0: model.v0[index],
          pixels: pixels, ys: ys
        });
      }
    }
    return groups;
  }

  function groupKey(cx, cy) { return cy + ',' + cx; }

  /* ---------- 合法性（舍入前 RGB 判范围，含两端） ---------- */
  function isLegalPair(ys, U, V) {
    for (var i = 0; i < ys.length; i++) {
      var rgb = rawRGB(ys[i], U, V);
      for (var c = 0; c < 3; c++) {
        if (rgb[c] < RANGE_LO || rgb[c] > RANGE_HI) return false;
      }
    }
    return true;
  }

  /**
   * 把组内所有像素的六条线性不等式聚合成 (a,b) 整数可行界：
   *   R 只含 b : b ∈ [bLo,bHi]
   *   B 只含 a : a ∈ [aLo,aHi]
   *   G 含 t=a+2b : t ∈ [tLo,tHi]
   * 各界均为精确整数（ceil/floor 除法），并与 8 位码域 [-128,127] 取交。
   */
  function groupBounds(ys) {
    var aLo = AB_LO, aHi = AB_HI;
    var bLo = AB_LO, bHi = AB_HI;
    var tLo = -Infinity, tHi = Infinity;
    for (var i = 0; i < ys.length; i++) {
      var Y = ys[i];
      bLo = Math.max(bLo, ceilDiv(-16 * Y, 24));
      bHi = Math.min(bHi, floorDiv(RANGE_HI - 16 * Y, 24));
      aLo = Math.max(aLo, ceilDiv(-16 * Y, 28));
      aHi = Math.min(aHi, floorDiv(RANGE_HI - 16 * Y, 28));
      tLo = Math.max(tLo, ceilDiv(16 * Y - RANGE_HI, 6));
      tHi = Math.min(tHi, floorDiv(16 * Y, 6));
    }
    return { aLo: aLo, aHi: aHi, bLo: bLo, bHi: bHi, tLo: tLo, tHi: tHi };
  }

  function pointInBounds(B, a, b) {
    var t = a + 2 * b;
    return a >= B.aLo && a <= B.aHi &&
           b >= B.bLo && b <= B.bHi &&
           t >= B.tLo && t <= B.tHi;
  }

  function nearestInt(target, lo, hi) {
    if (target < lo) return lo;
    if (target > hi) return hi;
    return target;
  }

  function betterCandidate(best, a, b, a0, b0) {
    var d2 = (a - a0) * (a - a0) + (b - b0) * (b - b0);
    if (!best || d2 < best.d2 ||
        (d2 === best.d2 && (a < best.a || (a === best.a && b < best.b)))) {
      return { a: a, b: b, d2: d2 };
    }
    return best;
  }

  /* 双轴自由：枚举 b（至多 256 个整数），每个 b 取区间内离 a0 最近的 a */
  function solveFree(ys, a0, b0) {
    var B = groupBounds(ys);
    var best = null;
    for (var b = B.bLo; b <= B.bHi; b++) {
      var lo = Math.max(B.aLo, B.tLo - 2 * b);
      var hi = Math.min(B.aHi, B.tHi - 2 * b);
      if (lo > hi) continue;
      var a = nearestInt(a0, lo, hi);
      best = betterCandidate(best, a, b, a0, b0);
    }
    return best;
  }

  /* 锁 U（a 固定为原 a0），只优化 b。
     条带 t=a+2b ∈ [tLo,tHi] 解出 b ∈ [ceil((tLo-a)/2), floor((tHi-a)/2)] */
  function solveLockedU(ys, a0, b0) {
    var B = groupBounds(ys);
    var a = a0;
    var lo = Math.max(B.bLo, ceilDiv(B.tLo - a, 2));
    var hi = Math.min(B.bHi, floorDiv(B.tHi - a, 2));
    if (lo > hi) return null;
    var b = nearestInt(b0, lo, hi);
    return { a: a, b: b, d2: (b - b0) * (b - b0) };
  }

  /* 锁 V（b 固定为原 b0），只优化 a */
  function solveLockedV(ys, a0, b0) {
    var B = groupBounds(ys);
    var b = b0;
    var lo = Math.max(B.aLo, B.tLo - 2 * b);
    var hi = Math.min(B.aHi, B.tHi - 2 * b);
    if (lo > hi) return null;
    var a = nearestInt(a0, lo, hi);
    return { a: a, b: b, d2: (a - a0) * (a - a0) };
  }

  /* 双锁：原码即唯一候选 */
  function solveLockedUV(ys, a0, b0) {
    var B = groupBounds(ys);
    return pointInBounds(B, a0, b0) ? { a: a0, b: b0, d2: 0 } : null;
  }

  /** 兜底：65536 全枚举（同样遵守锁与字典序），保证任何情况下结果可证 */
  function exhaustiveBest(ys, U0, V0, lock) {
    var best = null;
    for (var U = CODE_LO; U <= CODE_HI; U++) {
      if (lock.u && U !== U0) continue;
      for (var V = CODE_LO; V <= CODE_HI; V++) {
        if (lock.v && V !== V0) continue;
        if (!isLegalPair(ys, U, V)) continue;
        var d2 = (U - U0) * (U - U0) + (V - V0) * (V - V0);
        if (!best || d2 < best.d2 ||
            (d2 === best.d2 && (U < best.U || (U === best.U && V < best.V)))) {
          best = { U: U, V: V, d2: d2 };
        }
      }
    }
    return best;
  }

  var CHANNEL_NAMES = ['R', 'G', 'B'];

  function explainUnsolvable(group, lock) {
    var U0 = group.u0, V0 = group.v0;
    var parts = [];
    if (lock.u && lock.v) {
      var violations = [];
      for (var i = 0; i < group.pixels.length; i++) {
        var p = group.pixels[i];
        var conv = pixelConvert(p, U0, V0);
        for (var c = 0; c < 3; c++) {
          if (conv.bad[c]) {
            violations.push('像素(' + p.x + ',' + p.y + ') Y=' + p.Y + ' 的 ' +
              CHANNEL_NAMES[c] + '=' + conv.raw[c] + ' 超出 [0,4080]');
          }
        }
      }
      parts.push('U、V 均锁定为导入原码 (' + U0 + ',' + V0 + ')，该码对不合法');
      if (violations.length) parts.push('；' + violations.slice(0, 3).join('；') +
        (violations.length > 3 ? ' 等 ' + violations.length + ' 处越界' : ''));
      parts.push('。请解锁至少一个轴后重新求解。');
      return parts.join('');
    }
    if (lock.u) {
      parts.push('U 锁定为原码 ' + U0 + '（a=' + (U0 - 128) + '）后，没有任何 V∈[0,255] 能让组内全部像素的舍入前 RGB 落在 [0,4080]');
    } else {
      parts.push('V 锁定为原码 ' + V0 + '（b=' + (V0 - 128) + '）后，没有任何 U∈[0,255] 能让组内全部像素的舍入前 RGB 落在 [0,4080]');
    }
    var origBad = 0;
    for (var j = 0; j < group.pixels.length; j++) {
      if (!pixelConvert(group.pixels[j], U0, V0).legal) origBad++;
    }
    if (origBad > 0) parts.push('（原码下已有 ' + origBad + ' 个像素越界）');
    parts.push('。请解锁该轴或调整上游数据。');
    return parts.join('');
  }

  /** 求解单个组；lock = {u:boolean,v:boolean}（true=锁用导入原码） */
  function solveGroup(group, lock) {
    lock = lock || { u: false, v: false };
    var a0 = group.u0 - 128;
    var b0 = group.v0 - 128;
    var cand = null;

    if (lock.u && lock.v) cand = solveLockedUV(group.ys, a0, b0);
    else if (lock.u) cand = solveLockedU(group.ys, a0, b0);
    else if (lock.v) cand = solveLockedV(group.ys, a0, b0);
    else cand = solveFree(group.ys, a0, b0);

    if (cand) {
      var U = cand.a + 128;
      var V = cand.b + 128;
      // 直接按逐像素原公式复核；不一致则全枚举兜底（理论上不会发生）
      if (isLegalPair(group.ys, U, V)) {
        return { status: 'ok', U: U, V: V, a: cand.a, b: cand.b, d2: cand.d2 };
      }
      var fb = exhaustiveBest(group.ys, group.u0, group.v0, lock);
      if (fb) return { status: 'ok', U: fb.U, V: fb.V, a: fb.U - 128, b: fb.V - 128, d2: fb.d2 };
    } else if (!(lock.u && lock.v)) {
      // 区间法无解时，用全枚举做最终确认（锁轴限制同样生效）
      var fb2 = exhaustiveBest(group.ys, group.u0, group.v0, lock);
      if (fb2) return { status: 'ok', U: fb2.U, V: fb2.V, a: fb2.U - 128, b: fb2.V - 128, d2: fb2.d2 };
    }
    return { status: 'unsolvable', reason: explainUnsolvable(group, lock) };
  }

  /**
   * 求解全部组。
   * @param model loadDocument 得到的模型
   * @param lockState Map<"cy,cx", {u,v}>，缺省轴视为未锁
   */
  function solveAll(model, lockState) {
    var groups = buildGroups(model);
    var n = groups.length;
    var uOut = new Array(n);
    var vOut = new Array(n);
    var unsolved = [];
    var changed = 0, lockedU = 0, lockedV = 0, lockedBoth = 0, lockedGroups = 0;

    for (var i = 0; i < n; i++) {
      var g = groups[i];
      var lk = (lockState && lockState.get(groupKey(g.cx, g.cy))) || { u: false, v: false };
      if (lk.u) lockedU++;
      if (lk.v) lockedV++;
      if (lk.u && lk.v) lockedBoth++;
      if (lk.u || lk.v) lockedGroups++;

      var sol = solveGroup(g, lk);
      g.lock = lk;
      g.solution = sol;

      if (sol.status === 'unsolvable') {
        uOut[g.index] = g.u0;
        vOut[g.index] = g.v0;
        unsolved.push({ cx: g.cx, cy: g.cy, index: g.index, reason: sol.reason });
      } else {
        uOut[g.index] = sol.U;
        vOut[g.index] = sol.V;
        if (sol.U !== g.u0 || sol.V !== g.v0) changed++;
      }
    }

    return {
      groups: groups, uOut: uOut, vOut: vOut,
      unsolved: unsolved, changed: changed,
      lockedU: lockedU, lockedV: lockedV, lockedBoth: lockedBoth, lockedGroups: lockedGroups,
      total: n
    };
  }

  /* ---------- 渲染：按约定生成 8 位 RGBA（修前/修后各一份） ---------- */
  function renderRGBA(model, uArr, vArr) {
    var w = model.w, h = model.h, cw = model.cw;
    var data = new Uint8ClampedArray(w * h * 4);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var ci = Math.floor(y / 2) * cw + Math.floor(x / 2);
        var rgb = previewRGB8(model.y[y * w + x], uArr[ci], vArr[ci]);
        var o = (y * w + x) * 4;
        data[o] = rgb[0];
        data[o + 1] = rgb[1];
        data[o + 2] = rgb[2];
        data[o + 3] = 255;
      }
    }
    return data;
  }

  /* ---------- locks 序列化（导出同格式） ---------- */
  function serializeLocks(lockState) {
    var out = [];
    if (!lockState) return out;
    lockState.forEach(function (lk, key) {
      if (!lk || (!lk.u && !lk.v)) return;
      var parts = key.split(',');
      var cy = parseInt(parts[0], 10), cx = parseInt(parts[1], 10);
      out.push({ x: cx, y: cy, axes: lk.u && lk.v ? 'UV' : (lk.u ? 'U' : 'V') });
    });
    out.sort(function (a, b) { return a.y - b.y || a.x - b.x; });
    return out;
  }

  /** 生成导出 JSON 字符串：保留 y 全部原码，u/v 为求解结果，locks 为当前锁状态。
   *  平面数组按样例风格紧凑序列化（不逐码换行），indent 参数仅为兼容保留。 */
  function buildExportJSON(model, result, lockState /*, indent */) {
    var out = {};
    if (model.raw && Object.prototype.hasOwnProperty.call(model.raw, '约定')) {
      out['约定'] = model.raw['约定'];
    }
    out.w = model.w;
    out.h = model.h;
    out.y = model.y.slice();
    out.u = result.uOut.slice();
    out.v = result.vOut.slice();
    out.locks = serializeLocks(lockState);
    return JSON.stringify(out) + '\n';
  }

  /** 构造一个含越界组的演示文档（亮暗紧邻的 2x2 共享色度场景） */
  function buildDemoDocument() {
    // 10x6：前 8 列做两组强对比 + 极端色度；右侧留常规区。
    var w = 10, h = 6;
    var cw = Math.ceil(w / 2), ch = Math.ceil(h / 2);
    var y = [];
    // 每行 10 个 Y：左侧制造相邻亮暗跳变
    var rows = [
      [16, 16, 235, 235, 40, 40, 210, 210, 128, 128],
      [16, 16, 235, 235, 40, 40, 210, 210, 128, 128],
      [200, 200, 30, 30, 245, 245, 55, 55, 140, 140],
      [200, 200, 30, 30, 245, 245, 55, 55, 140, 140],
      [60, 60, 190, 190, 20, 20, 250, 250, 110, 110],
      [60, 60, 190, 190, 20, 20, 250, 250, 110, 110]
    ];
    for (var r = 0; r < h; r++) for (var c = 0; c < w; c++) y.push(rows[r][c]);

    // 每个色度格给一个"原值"，其中若干极端值会越界
    var u = [], v = [];
    var patternU = [250, 30, 255, 128, 200];
    var patternV = [250, 255, 20, 128, 60];
    for (var cy = 0; cy < ch; cy++) {
      for (var cx = 0; cx < cw; cx++) {
        u.push(patternU[(cx + cy * 2) % patternU.length]);
        v.push(patternV[(cx * 2 + cy) % patternV.length]);
      }
    }
    return {
      '约定': [
        'y长w*h，u、v长ceil(w/2)*ceil(h/2)，均逐行。一个色度格覆盖从(2x,2y)起的有效亮度格。',
        '设a=U-128、b=V-128，R=16Y+24b、G=16Y-6a-12b、B=16Y+28a。',
        '判断范围为0至4080，含两端，预览把夹后的值用floor((值+8)/16)转8位。',
        'locks逐项列色度格x、y和axes，可为U、V或UV，锁用导入原码。'
      ],
      w: w, h: h, y: y, u: u, v: v, locks: []
    };
  }

  var api = {
    LIMIT_W: LIMIT_W, LIMIT_H: LIMIT_H,
    RANGE_LO: RANGE_LO, RANGE_HI: RANGE_HI,
    floorDiv: floorDiv, ceilDiv: ceilDiv,
    chromaDims: chromaDims,
    rawRGB: rawRGB, previewRGB8: previewRGB8, toPreview8: toPreview8,
    pixelConvert: pixelConvert,
    isIntIn: isIntIn, normalizeAxes: normalizeAxes,
    loadDocument: loadDocument,
    buildGroups: buildGroups, groupKey: groupKey,
    isLegalPair: isLegalPair, groupBounds: groupBounds,
    solveGroup: solveGroup, solveAll: solveAll,
    exhaustiveBest: exhaustiveBest,
    renderRGBA: renderRGBA,
    serializeLocks: serializeLocks, buildExportJSON: buildExportJSON,
    buildDemoDocument: buildDemoDocument
  };

  if (typeof globalThis !== 'undefined') globalThis.ChromaLegal = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
