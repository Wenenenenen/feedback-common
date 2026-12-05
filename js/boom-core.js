/*!
 * Camera Boom Replay —— 伸缩臂档位规划与 AABB 碰撞核心
 *
 * 规则（与 samples/camera-boom.json 的 guide 对应）：
 *  - 臂上均分为 0..1024 档；第 t 档候选机位 P(t) = look + t/1024 * (ideal - look)。
 *  - 挡盒先按镜头半宽 radius 在三个轴上各扩 radius（闭盒，擦边算碰撞）。
 *  - kind="arm" ：扩盒与「原点 look → 第 t 档候选机位」的闭线段相交，则禁该档。
 *  - kind="point"：仅当第 t 档候选点落在扩盒内，则禁该档。
 *  - 挡盒按半开帧窗 [from, to) 启用：from <= frame < to。
 *  - 切镜帧（第 0 帧恒为切镜，或 frame.cut === true）：在全部 0..1024 档中取最大可用档。
 *  - 其余帧：只在 0 .. min(1024, 上拍实际档 + extend) 中取最大可用档。
 *  - 候选全禁：记 tier=0 且 blocked=true。
 *
 * 碰撞判定全部使用 BigInt 精确有理数 / 整数比较，避免擦边时浮点误差。
 * 本文件不依赖任何第三方碰撞库，浏览器 <script> 与 Node require 均可使用（UMD）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BoomCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TIERS = 1024; // 档数上限（档位为 0..1024，共 1025 个候选点）
  var TIERS_BIG = 1024n;
  var MAX_FRAMES = 5000;
  var MAX_BOXES = 256;
  var COORD_LIMIT = 1000000;

  /* ---------------- 精确有理数（分母恒正） ---------------- */

  function rat(n, d) {
    if (d === undefined || d === null) d = 1n;
    n = BigInt(n);
    d = BigInt(d);
    if (d === 0n) throw new Error('有理数分母不能为 0');
    if (d < 0n) { n = -n; d = -d; }
    return { n: n, d: d };
  }

  function cmpRat(a, b) {
    var lhs = a.n * b.d;
    var rhs = b.n * a.d;
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
  }
  function maxRat(a, b) { return cmpRat(a, b) >= 0 ? a : b; }
  function minRat(a, b) { return cmpRat(a, b) <= 0 ? a : b; }

  // ceil(a.n / a.d)，a.d > 0
  function ceilRat(a) {
    var n = a.n, d = a.d;
    if (n >= 0n) return Number((n + d - 1n) / d);
    return Number(-((-n) / d));
  }
  // floor(a.n / a.d)，a.d > 0
  function floorRat(a) {
    var n = a.n, d = a.d;
    if (n >= 0n) return Number(n / d);
    return Number(-((-n + d - 1n) / d));
  }
  function scaleRat(a, k) { return { n: a.n * BigInt(k), d: a.d }; }
  function ratToNumber(a) { return Number(a.n) / Number(a.d); }

  /* ---------------- 导入校验与归一化 ---------------- */

  function checkVec(v, label, errors) {
    if (!Array.isArray(v) || v.length !== 3) {
      errors.push(label + ' 必须是长度为 3 的坐标数组 [x,y,z]');
      return null;
    }
    var out = [];
    for (var i = 0; i < 3; i++) {
      var x = v[i];
      if (!Number.isInteger(x)) {
        errors.push(label + '[' + i + ']=' + JSON.stringify(x) + ' 不是整数');
        return null;
      }
      if (Math.abs(x) > COORD_LIMIT) {
        errors.push(label + '[' + i + ']=' + x + ' 超出坐标绝对值上限 ' + COORD_LIMIT);
        return null;
      }
      out.push(x);
    }
    return out;
  }

  function validateDocument(raw) {
    var errors = [];
    var warnings = [];

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errors: ['JSON 根节点必须是对象'], warnings: warnings, data: null };
    }

    if (!Number.isInteger(raw.radius) || raw.radius < 0) {
      errors.push('radius 必须是 ≥ 0 的整数（镜头半宽，按轴扩盒）');
    }
    if (!Number.isInteger(raw.extend) || raw.extend < 0) {
      errors.push('extend 必须是 ≥ 0 的整数（每帧伸长上限，单位：档）');
    }

    if (!Array.isArray(raw.frames)) {
      errors.push('frames 必须是数组');
    } else if (raw.frames.length === 0) {
      errors.push('frames 至少需要 1 帧');
    } else if (raw.frames.length > MAX_FRAMES) {
      errors.push('frames 最多 ' + MAX_FRAMES + ' 帧，当前 ' + raw.frames.length + ' 帧');
    }

    if (!Array.isArray(raw.boxes)) {
      errors.push('boxes 必须是数组');
    } else if (raw.boxes.length > MAX_BOXES) {
      errors.push('boxes 最多 ' + MAX_BOXES + ' 个，当前 ' + raw.boxes.length + ' 个');
    }

    var frames = [];
    if (Array.isArray(raw.frames)) {
      raw.frames.forEach(function (fr, i) {
        if (!fr || typeof fr !== 'object' || Array.isArray(fr)) {
          errors.push('第 ' + i + ' 帧不是对象');
          frames.push(null);
          return;
        }
        var look = checkVec(fr.look, '第 ' + i + ' 帧 look', errors);
        var ideal = checkVec(fr.ideal, '第 ' + i + ' 帧 ideal', errors);
        var cut = false;
        if (fr.cut !== undefined && fr.cut !== null) {
          if (typeof fr.cut !== 'boolean') {
            warnings.push('第 ' + i + ' 帧 cut 不是布尔值，按 false 处理');
          } else {
            cut = fr.cut;
          }
        }
        frames.push({ look: look || [0, 0, 0], ideal: ideal || [0, 0, 0], cut: cut });
      });
    }

    var boxes = [];
    if (Array.isArray(raw.boxes)) {
      raw.boxes.forEach(function (b, i) {
        if (!b || typeof b !== 'object' || Array.isArray(b)) {
          errors.push('第 ' + i + ' 个 box 不是对象');
          return;
        }
        var tag = 'box[' + i + ']' + (b.id !== undefined && b.id !== null ? '#' + b.id : '');
        var min = checkVec(b.min, tag + ' min', errors);
        var max = checkVec(b.max, tag + ' max', errors);
        var from = Number.isInteger(b.from) ? b.from : null;
        var to = Number.isInteger(b.to) ? b.to : null;
        if (from === null) errors.push(tag + ' from 必须是整数帧号');
        if (to === null) errors.push(tag + ' to 必须是整数帧号');
        if (b.kind !== 'arm' && b.kind !== 'point') {
          errors.push(tag + ' kind 必须是 "arm"（挡整段臂）或 "point"（只挡机位），当前为 ' + JSON.stringify(b.kind));
        }
        if (from !== null && to !== null && from > to) {
          warnings.push(tag + ' 帧窗 from=' + from + ' > to=' + to + '，半开窗 [from,to) 为空，该盒不会启用');
        }

        var mn = min ? min.slice() : [0, 0, 0];
        var mx = max ? max.slice() : [0, 0, 0];
        if (min && max) {
          var swapped = false;
          for (var k = 0; k < 3; k++) {
            if (mn[k] > mx[k]) { var tmp = mn[k]; mn[k] = mx[k]; mx[k] = tmp; swapped = true; }
          }
          if (swapped) warnings.push(tag + ' min/max 存在逆序轴，已自动交换为闭盒');
        }
        var id = (b.id === undefined || b.id === null) ? 'box-' + (i + 1) : String(b.id);
        boxes.push({
          idx: i,
          id: id,
          min: mn,
          max: mx,
          from: from === null ? 0 : from,
          to: to === null ? 0 : to,
          kind: b.kind === 'point' ? 'point' : 'arm'
        });
      });
    }

    if (errors.length) return { ok: false, errors: errors, warnings: warnings, data: null };
    return {
      ok: true,
      errors: [],
      warnings: warnings,
      data: { radius: raw.radius, extend: raw.extend, frames: frames, boxes: boxes }
    };
  }

  /* ---------------- 几何基础 ---------------- */

  // 按镜头半宽在各轴扩盒：闭盒 [min-r, max+r]
  function expandBox(box, radius) {
    return {
      min: [box.min[0] - radius, box.min[1] - radius, box.min[2] - radius],
      max: [box.max[0] + radius, box.max[1] + radius, box.max[2] + radius]
    };
  }

  function isActiveAt(box, frame) {
    return box.from <= frame && frame < box.to; // 半开帧窗
  }

  // 第 t 档候选机位（Number 坐标；t/1024 分母为 2 的幂，二进制可精确表示）
  function cameraAtTier(frame, t) {
    var O = frame.look, I = frame.ideal;
    var k = t / TIERS;
    return [
      O[0] + (I[0] - O[0]) * k,
      O[1] + (I[1] - O[1]) * k,
      O[2] + (I[2] - O[2]) * k
    ];
  }

  function direction(frame) {
    var O = frame.look, I = frame.ideal;
    return [I[0] - O[0], I[1] - O[1], I[2] - O[2]];
  }

  /**
   * 射线 O + s*D（s ∈ [0,1]，即原点到理想机位的整段）与闭扩盒的 slab 交区间。
   * 返回有理数闭区间 {lo,hi}（已与 [0,1] 求交）；不相交返回 null。
   * 全部包含边界，擦边（相切/端点）算相交。
   */
  function chordInterval(frame, eb) {
    var O = frame.look, D = direction(frame);
    var lo = rat(0n, 1n);
    var hi = rat(1n, 1n);
    for (var i = 0; i < 3; i++) {
      var oi = O[i], di = D[i], li = eb.min[i], hii = eb.max[i];
      if (di === 0) {
        if (oi < li || oi > hii) return null; // 该轴上射线退化为点且在盒外
        continue;
      }
      var sA = rat(BigInt(li - oi), BigInt(di));
      var sB = rat(BigInt(hii - oi), BigInt(di));
      var a = cmpRat(sA, sB) <= 0 ? sA : sB;
      var b = cmpRat(sA, sB) <= 0 ? sB : sA;
      lo = maxRat(lo, a);
      hi = minRat(hi, b);
      if (cmpRat(lo, hi) > 0) return null;
    }
    return { lo: lo, hi: hi };
  }

  /**
   * 一个启用挡盒在 0..1024 档上的「禁档整数区间」。
   * arm ：臂段随档位单调增长（S_t 为前缀且嵌套），故禁档为后缀 [start,1024]。
   * point：候选点沿直线移动，落在凸闭盒内的档位构成连续区间 [lo,hi]；可能为空。
   */
  function boxTierRange(frame, box, radius) {
    var eb = expandBox(box, radius);
    var iv = chordInterval(frame, eb);
    if (!iv) return null;
    if (box.kind === 'arm') {
      var start = ceilRat(scaleRat(iv.lo, TIERS));
      if (start < 0) start = 0;
      if (start > TIERS) start = TIERS;
      return { lo: start, hi: TIERS, kind: 'arm' };
    }
    var tLo = ceilRat(scaleRat(iv.lo, TIERS));
    var tHi = floorRat(scaleRat(iv.hi, TIERS));
    if (tLo < 0) tLo = 0;
    if (tHi > TIERS) tHi = TIERS;
    if (tLo > tHi) return null; // 盒宽小于档距且候选点均未落入
    return { lo: tLo, hi: tHi, kind: 'point' };
  }

  // 精确判定：第 t 档候选点是否在闭扩盒内（point 盒）
  function pointTierHits(frame, t, eb) {
    var O = frame.look, D = direction(frame);
    var T = BigInt(t), K = TIERS_BIG;
    for (var i = 0; i < 3; i++) {
      // P_i = O_i + t*D_i/1024；乘 1024 后整数比较
      var lhs = BigInt(O[i]) * K + T * BigInt(D[i]);
      if (lhs < BigInt(eb.min[i]) * K || lhs > BigInt(eb.max[i]) * K) return false;
    }
    return true;
  }

  /**
   * 精确判定 + 接触信息：原点到第 t 档机位的闭线段是否与闭扩盒相交（arm 盒）。
   * 返回相交参数区间对应的世界坐标接触段 {a,b,sLo,sHi}；不相交返回 null。
   */
  function armSegmentContact(frame, t, eb) {
    var O = frame.look, D = direction(frame);
    var lo = rat(0n, 1n);
    var hi = rat(BigInt(t), TIERS_BIG); // 该档臂段参数上界 t/1024
    for (var i = 0; i < 3; i++) {
      var oi = O[i], di = D[i], li = eb.min[i], hii = eb.max[i];
      if (di === 0) {
        if (oi < li || oi > hii) return null;
        continue;
      }
      var sA = rat(BigInt(li - oi), BigInt(di));
      var sB = rat(BigInt(hii - oi), BigInt(di));
      var a = cmpRat(sA, sB) <= 0 ? sA : sB;
      var b = cmpRat(sA, sB) <= 0 ? sB : sA;
      lo = maxRat(lo, a);
      hi = minRat(hi, b);
      if (cmpRat(lo, hi) > 0) return null;
    }
    var sLo = ratToNumber(lo);
    var sHi = ratToNumber(hi);
    return {
      type: 'arm',
      sLo: sLo,
      sHi: sHi,
      a: [O[0] + D[0] * sLo, O[1] + D[1] * sLo, O[2] + D[2] * sLo],
      b: [O[0] + D[0] * sHi, O[1] + D[1] * sHi, O[2] + D[2] * sHi]
    };
  }

  /**
   * UI / 校验共用：查某帧某指定档下单个挡盒的状态。
   * 返回 {active, expanded, range, hit, contact}
   */
  function inspectBox(doc, frameIndex, box, t) {
    var frame = doc.frames[frameIndex];
    var active = isActiveAt(box, frameIndex);
    var expanded = expandBox(box, doc.radius);
    var range = active ? boxTierRange(frame, box, doc.radius) : null;
    var hit = false;
    var contact = null;
    if (active) {
      if (box.kind === 'arm') {
        contact = armSegmentContact(frame, t, expanded);
        hit = !!contact;
      } else if (pointTierHits(frame, t, expanded)) {
        hit = true;
        contact = { type: 'point', point: cameraAtTier(frame, t) };
      }
    }
    return { active: active, expanded: expanded, range: range, hit: hit, contact: contact };
  }

  /* ---------------- 档位选择 ---------------- */

  // 合并整数禁档区间；相邻（含相接）区间合并为连续禁块，便于直接求最大可用档
  function mergeRanges(ranges) {
    var rs = ranges
      .filter(function (r) { return r && Number.isInteger(r.lo) && Number.isInteger(r.hi) && r.lo <= r.hi; })
      .map(function (r) { return { lo: r.lo, hi: r.hi }; })
      .sort(function (a, b) { return a.lo - b.lo || a.hi - b.hi; });
    var out = [];
    rs.forEach(function (r) {
      var last = out[out.length - 1];
      if (!last || r.lo > last.hi + 1) out.push({ lo: r.lo, hi: r.hi });
      else if (r.hi > last.hi) last.hi = r.hi;
    });
    return out;
  }

  /**
   * 在已合并的禁块中，求 ≤ ceiling 的最大可用档。
   * 返回档位（0..ceiling）；若 [0,ceiling] 全禁返回 -1。
   */
  function chooseMaxTier(merged, ceiling) {
    var c = ceiling;
    for (var i = 0; i < merged.length; i++) {
      var r = merged[i];
      if (r.hi < c) continue;       // 该禁块完全在候选位下方
      if (r.lo > c) break;           // 后续禁块更高，c 不在任何禁块中
      return r.lo - 1;               // c 落在禁块内：禁块左沿前一档即最大可用（合并后必空闲）
    }
    return c;
  }

  function computeFrame(d, f, prevTier) {
    var fr = d.frames[f];
    var cut = f === 0 || fr.cut === true; // 首帧恒为切镜
    var ceiling = cut ? TIERS : Math.min(TIERS, prevTier + d.extend);

    var ranges = [];
    var activeBoxIds = [];
    var boxRanges = [];
    for (var bi = 0; bi < d.boxes.length; bi++) {
      var b = d.boxes[bi];
      var active = isActiveAt(b, f);
      var range = active ? boxTierRange(fr, b, d.radius) : null;
      boxRanges.push({ id: b.id, kind: b.kind, active: active, range: range });
      if (active) {
        activeBoxIds.push(b.id);
        if (range) ranges.push(range);
      }
    }

    var merged = mergeRanges(ranges);
    var chosen = chooseMaxTier(merged, ceiling);
    var blocked = chosen < 0;
    var tier = blocked ? 0 : chosen; // 全禁记零档并标阻塞

    var cam = cameraAtTier(fr, tier);
    var blockerIds = [];
    boxRanges.forEach(function (st) {
      if (st.active && st.range && tier >= st.range.lo && tier <= st.range.hi) {
        blockerIds.push(st.id);
      }
    });

    return {
      frame: f,
      cut: cut,
      cutFlag: fr.cut === true,
      firstFrame: f === 0,
      prevTier: cut ? null : prevTier,
      ceiling: ceiling,
      tier: tier,
      blocked: blocked,
      camera: { x: cam[0], y: cam[1], z: cam[2] },
      activeBoxIds: activeBoxIds,
      blockerIds: blockerIds,
      forbiddenRanges: merged
    };
  }

  function buildStats(records, d) {
    var blocked = 0, cuts = 0, sum = 0, maxTier = -1, minTier = TIERS + 1;
    records.forEach(function (r) {
      if (r.blocked) blocked++;
      if (r.cut) cuts++;
      sum += r.tier;
      if (r.tier > maxTier) maxTier = r.tier;
      if (r.tier < minTier) minTier = r.tier;
    });
    return {
      frameCount: d.frames.length,
      boxCount: d.boxes.length,
      activeFrameBoxPairs: records.reduce(function (s, r) { return s + r.activeBoxIds.length; }, 0),
      cutFrames: cuts,
      blockedFrames: blocked,
      avgTier: records.length ? sum / records.length : 0,
      maxTier: maxTier < 0 ? null : maxTier,
      minTier: records.length ? minTier : null
    };
  }

  // 同步规划（Node 测试 / 小数据使用）
  function plan(raw) {
    var v = validateDocument(raw);
    if (!v.ok) return { ok: false, errors: v.errors, warnings: v.warnings, data: null, records: [], stats: null };
    var d = v.data;
    var records = [];
    var prevTier = null;
    for (var f = 0; f < d.frames.length; f++) {
      var rec = computeFrame(d, f, prevTier);
      records.push(rec);
      prevTier = rec.tier;
    }
    return { ok: true, errors: [], warnings: v.warnings, data: d, records: records, stats: buildStats(records, d) };
  }

  // 分块异步规划（最大 5000×256 时避免长时间阻塞主线程，带进度回调）
  function planAsync(raw, onProgress) {
    var v = validateDocument(raw);
    if (!v.ok) {
      return Promise.resolve({ ok: false, errors: v.errors, warnings: v.warnings, data: null, records: [], stats: null });
    }
    var d = v.data;
    return new Promise(function (resolve) {
      var records = [];
      var prevTier = null;
      var f = 0;
      var CHUNK = 200;
      function yieldToLoop() { return new Promise(function (res) { setTimeout(res, 0); }); }
      function chunk() {
        var end = Math.min(d.frames.length, f + CHUNK);
        for (; f < end; f++) {
          var rec = computeFrame(d, f, prevTier);
          records.push(rec);
          prevTier = rec.tier;
        }
        if (typeof onProgress === 'function') onProgress(f / d.frames.length, f, d.frames.length);
        if (f < d.frames.length) {
          setTimeout(chunk, 0);
        } else {
          resolve({ ok: true, errors: [], warnings: v.warnings, data: d, records: records, stats: buildStats(records, d) });
        }
      }
      setTimeout(chunk, 0);
    });
  }

  /* ---------------- 导出 ---------------- */

  function csvCell(v) {
    if (v === null || v === undefined) return '';
    var s = Array.isArray(v) ? v.join('|') : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function recordsToCSV(result) {
    var header = ['frame', 'cut', 'first_frame', 'blocked', 'tier', 'ceiling', 'prev_tier',
      'camera_x', 'camera_y', 'camera_z', 'active_box_ids', 'blocker_ids'];
    var lines = [header.join(',')];
    result.records.forEach(function (r) {
      lines.push([
        r.frame, r.cut ? 1 : 0, r.firstFrame ? 1 : 0, r.blocked ? 1 : 0,
        r.tier, r.ceiling, r.prevTier === null ? '' : r.prevTier,
        r.camera.x, r.camera.y, r.camera.z,
        r.activeBoxIds.join('|'), r.blockerIds.join('|')
      ].map(csvCell).join(','));
    });
    return '\uFEFF' + lines.join('\r\n'); // 开头为 U+FEFF BOM，便于 Excel 正确识别中文
  }

  function recordsToJSON(result, sourceName) {
    return JSON.stringify({
      format: 'camera-boom-replay/frame-records',
      version: 1,
      source: sourceName || null,
      exportedAt: new Date().toISOString(),
      tierMax: TIERS,
      radius: result.data.radius,
      extend: result.data.extend,
      frameCount: result.data.frames.length,
      boxCount: result.data.boxes.length,
      stats: result.stats,
      records: result.records
    }, null, 2);
  }

  return {
    TIERS: TIERS,
    MAX_FRAMES: MAX_FRAMES,
    MAX_BOXES: MAX_BOXES,
    validateDocument: validateDocument,
    plan: plan,
    planAsync: planAsync,
    cameraAtTier: cameraAtTier,
    direction: direction,
    expandBox: expandBox,
    isActiveAt: isActiveAt,
    boxTierRange: boxTierRange,
    inspectBox: inspectBox,
    mergeRanges: mergeRanges,
    chooseMaxTier: chooseMaxTier,
    armSegmentContact: armSegmentContact,
    pointTierHits: pointTierHits,
    recordsToCSV: recordsToCSV,
    recordsToJSON: recordsToJSON
  };
});
