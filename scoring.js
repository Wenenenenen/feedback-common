/*
 * 接力赛占区判分核心引擎（浏览器 / Node 通用，无依赖）
 *
 * 题面语义（samples/relay-hold-zones.json）：
 * - zones[].bounds = [左 x0, 下 y0, 右 x1, 上 y1]，轴对齐、半开矩形 [x0,x1) × [y0,y1)。
 * - segments[] 为选手轨迹：在整数起止时刻 [start,end] 之间位置匀速线性插值；
 *   两段可在同一时刻跳位（各自独立，绝不插值补段）；段外选手缺席。
 * - 所有入区/出区时刻用精确有理数（BigInt 分数）计算，不做整数拍取整。
 * - 仅持续单个时刻的孤立接触（切点 / 零长度交集）忽略。
 * - 状态按事件右侧区间解读：事件时刻 t 之后的区间 [t, next) 采用事件后的状态，
 *   因此每条在场拼写统一表示为半开区间 [a, b)。
 * - 每个区独立维护：仅当某一时刻区内只有唯一一支队伍在场时，才为该队累计
 *   「连续独占时长」；同队不同选手的无缝交接在队伍层面接续（不按选手/段重置）；
 *   换队、空区、多队争夺都把所有队伍的连续计时清零。
 * - 连续独占达到本区 hold 门槛后，按 rate（分/单位时间）对门槛之后的时长连续给分；
 *   得分区间到状态变化（含争夺/换队/离场）为止。重叠区各自独立计时、独立给分。
 *
 * 导出：
 *   computeScenario(input) -> 完整结果（含精确 Rat 与文本/数值便捷字段）
 *   queryAt(result, t)     -> 任意时刻 t 的各区状态、连续进度与截至该刻分数
 *   serializeResult(result) -> JSON 安全的导出对象
 *   Rat 工具：R / rat / cmpRat / ratNum / ratFrac / ratDec
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.RelayHoldZones = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 精确有理数（规范化 BigInt 分数）
  // ---------------------------------------------------------------------------

  function bigAbs(a) { return a < 0n ? -a : a; }

  function gcdBig(a, b) {
    a = bigAbs(a); b = bigAbs(b);
    while (b) { var t = a % b; a = b; b = t; }
    return a || 1n;
  }

  // 构造规范化分数 n/d（d 必须为正）
  function rat(n, d) {
    if (typeof n === 'number') n = BigInt(Math.trunc(n));
    if (typeof d === 'number') d = BigInt(Math.trunc(d));
    if (d === 0n) throw new Error('rat: denominator is zero');
    if (d < 0n) { n = -n; d = -d; }
    if (n === 0n) return { n: 0n, d: 1n };
    var g = gcdBig(n, d);
    return { n: n / g, d: d / g };
  }

  var ZERO = { n: 0n, d: 1n };
  var ONE = { n: 1n, d: 1n };

  function isRat(v) { return !!v && typeof v === 'object' && typeof v.n === 'bigint' && typeof v.d === 'bigint'; }

  // 把 JSON 数字 / 数字字符串 / "7/3" 分数串 / Rat 统一成 Rat。
  // JSON.parse 得到的 number 用其最短十进制字面量反推精确小数，
  // 因此整数坐标/时刻与常见小数都能无损表示；"a/b" 直接按分数解析。
  function R(v) {
    if (isRat(v)) return v;
    if (typeof v === 'bigint') return rat(v, 1n);
    if (typeof v === 'number') return numberToRat(v);
    if (typeof v === 'string') return stringToRat(v.trim());
    throw new Error('R: 无法解析时间/数值 ' + String(v));
  }

  function numberToRat(x) {
    if (!Number.isFinite(x)) throw new Error('R: 非有限数值 ' + x);
    if (Number.isInteger(x)) return rat(BigInt(x), 1n);
    return stringToRat(String(x));
  }

  function stringToRat(s) {
    if (s.indexOf('/') >= 0) {
      var parts = s.split('/');
      if (parts.length !== 2) throw new Error('R: 坏分数 ' + s);
      return rat(BigInt(parts[0].trim()), BigInt(parts[1].trim()));
    }
    // 十进制 / 科学计数法 -> 精确分数
    var m = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
    if (!m) throw new Error('R: 坏数值 ' + s);
    var sign = m[1] === '-' ? -1n : 1n;
    var intDigits = m[2] || '0';
    var fracDigits = m[3] || '';
    var exp = m[4] ? parseInt(m[4], 10) : 0;
    var digits = intDigits + fracDigits;
    var num = BigInt(digits) * sign;
    var decimals = fracDigits.length - exp; // 小数点需要左移的位数
    if (decimals > 0) return rat(num, 10n ** BigInt(decimals));
    if (decimals < 0) return rat(num * (10n ** BigInt(-decimals)), 1n);
    return rat(num, 1n);
  }

  function add(a, b) { return rat(a.n * b.d + b.n * a.d, a.d * b.d); }
  function sub(a, b) { return rat(a.n * b.d - b.n * a.d, a.d * b.d); }
  function mul(a, b) { return rat(a.n * b.n, a.d * b.d); }
  function div(a, b) { return rat(a.n * b.d, a.d * b.n); }
  function neg(a) { return rat(-a.n, a.d); }

  // -1 / 0 / 1
  function cmp(a, b) {
    var lhs = a.n * b.d, rhs = b.n * a.d;
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
  }
  function eq(a, b) { return cmp(a, b) === 0; }
  function maxRat(a, b) { return cmp(a, b) >= 0 ? a : b; }
  function minRat(a, b) { return cmp(a, b) <= 0 ? a : b; }

  // 精确分数字面量：整数 -> "3"；否则 -> "7/3"
  function ratFrac(r) {
    if (r.d === 1n) return r.n.toString();
    return r.n.toString() + '/' + r.d.toString();
  }

  // 转 Number（仅用于画布坐标与近似显示；引擎判定不走浮点）
  function ratNum(r) { return Number(r.n) / Number(r.d); }

  // 近似十进制文本（默认 6 位小数，去掉尾随 0）
  function ratDec(r, digits) {
    if (digits == null) digits = 6;
    var neg = r.n < 0n;
    var n = bigAbs(r.n), d = r.d;
    var scale = 10n ** BigInt(digits);
    var q = (n * scale) / d;           // 四舍五入到 digits 位
    var rem = (n * scale) % d;
    if (rem * 2n >= d) q += 1n;
    var intPart = q / scale;
    var fracPart = (q % scale).toString().padStart(digits, '0').replace(/0+$/, '');
    var out = (neg ? '-' : '') + intPart.toString() + (fracPart ? '.' + fracPart : '');
    return out;
  }

  // 表格/提示用：精确分数 + 近似小数
  function fmtTime(r) {
    var f = ratFrac(r);
    if (r.d === 1n) return f;
    return f + '（≈' + ratDec(r, 6) + '）';
  }
  function fmtPoints(r) {
    var f = ratFrac(r);
    if (r.d === 1n) return f;
    return f + '（≈' + ratDec(r, 4) + '）';
  }

  // ---------------------------------------------------------------------------
  // 输入规范化与校验
  // ---------------------------------------------------------------------------

  function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }

  function normalize(input) {
    var errors = [];
    var warnings = [];
    if (!input || typeof input !== 'object') {
      return { errors: ['输入不是 JSON 对象'], warnings: [], zones: [], segments: [] };
    }
    var rawZones = Array.isArray(input.zones) ? input.zones : [];
    var rawSegs = Array.isArray(input.segments) ? input.segments : [];
    if (!rawZones.length) errors.push('zones 为空：至少需要一个判分区');

    if (rawZones.length > 32) warnings.push('分区数 ' + rawZones.length + ' 超过上限 32，仍全部参与计算');
    if (rawSegs.length > 60000) warnings.push('轨迹段数 ' + rawSegs.length + ' 超过上限 60000，仍全部参与计算');

    var zones = [];
    rawZones.forEach(function (z, i) {
      var label = z && (z.id != null ? String(z.id) : '#' + (i + 1));
      if (!z || typeof z !== 'object') { errors.push('第 ' + (i + 1) + ' 个 zone 不是对象'); return; }
      var b = z.bounds;
      if (!Array.isArray(b) || b.length !== 4 || !b.every(isNum)) {
        errors.push('分区「' + label + '」bounds 必须是 4 个有限数 [左,下,右,上]');
        return;
      }
      var x0 = R(b[0]), y0 = R(b[1]), x1 = R(b[2]), y1 = R(b[3]);
      if (cmp(x1, x0) <= 0 || cmp(y1, y0) <= 0) {
        errors.push('分区「' + label + '」bounds 不是正向矩形（要求 右>左、上>下）');
        return;
      }
      var hold = z.hold == null ? 0 : R(z.hold);
      var rate = z.rate == null ? 0 : R(z.rate);
      if (cmp(hold, ZERO) < 0 || cmp(rate, ZERO) < 0) {
        errors.push('分区「' + label + '」hold/rate 不能为负');
        return;
      }
      zones.push({
        index: zones.length,
        id: z.id != null ? String(z.id) : '区' + (zones.length + 1),
        raw: z,
        x0: x0, y0: y0, x1: x1, y1: y1,
        // 浮点原始值仅用于宽相快速跳过与画布
        x0n: b[0], y0n: b[1], x1n: b[2], y1n: b[3],
        hold: hold, rate: rate
      });
    });

    var segments = [];
    var seenTeams = [];
    rawSegs.forEach(function (s, i) {
      var label = s && s.runner != null ? String(s.runner) : '#' + (i + 1);
      if (!s || typeof s !== 'object') { warnings.push('第 ' + (i + 1) + ' 个 segment 不是对象，已跳过'); return; }
      if (!isNum(s.start) || !isNum(s.end)) { warnings.push('段「' + label + '」start/end 必须是有限数，已跳过'); return; }
      if (s.end <= s.start) { warnings.push('段「' + label + '」end<=start（零/倒序段），不产生时长，已跳过'); return; }
      if (!Array.isArray(s.from) || s.from.length !== 2 || !s.from.every(isNum) ||
          !Array.isArray(s.to) || s.to.length !== 2 || !s.to.every(isNum)) {
        warnings.push('段「' + label + '」from/to 必须是 [x,y] 两个有限数，已跳过');
        return;
      }
      var team = s.team != null ? String(s.team) : '未命名队';
      var runner = s.runner != null ? String(s.runner) : ('选手' + (i + 1));
      if (seenTeams.indexOf(team) < 0) seenTeams.push(team);
      var fx = s.from[0], fy = s.from[1], tx = s.to[0], ty = s.to[1];
      segments.push({
        seg: segments.length,          // 有效段序号（与输入下标可能不同）
        inputIndex: i,
        runner: runner, team: team,
        s: R(s.start), e: R(s.end),
        p0x: R(fx), p0y: R(fy), p1x: R(tx), p1y: R(ty),
        sN: s.start, eN: s.end,
        fx: fx, fy: fy, tx: tx, ty: ty,
        minX: Math.min(fx, tx), maxX: Math.max(fx, tx),
        minY: Math.min(fy, ty), maxY: Math.max(fy, ty)
      });
    });

    return { errors: errors, warnings: warnings, zones: zones, segments: segments, teams: seenTeams };
  }

  // ---------------------------------------------------------------------------
  // 几何：一段匀速轨迹 × 一个半开矩形 -> 唯一的正时长在场拼写 [a,b)
  // ---------------------------------------------------------------------------

  // 单轴约束：c(u)=c0+dc*u，要求 L <= c(u) < H（u∈[0,1]）。
  // 返回允许的 u 下/上界（只取边界值；端点开闭不影响时长与事件时刻）。
  // 返回 null 表示该轴上完全不可能满足。
  function axisUBounds(c0, dc, L, H) {
    var lo = ZERO, hi = ONE;

    // c0 + dc*u >= L （下界含等号：半开矩形的左/下边属于区内）
    var dL = sub(L, c0);
    var c = cmp(dc, ZERO);
    if (c === 0) {
      if (cmp(c0, L) < 0) return null;
    } else if (c > 0) {
      var qLo = div(dL, dc);
      if (cmp(qLo, lo) > 0) lo = qLo;
    } else {
      var qHi = div(dL, dc); // 负系数，不等式翻转为 u <= q
      if (cmp(qHi, hi) < 0) hi = qHi;
    }

    // c0 + dc*u < H （上界严格：右/上边为排除边）
    var dH = sub(H, c0);
    c = cmp(dc, ZERO);
    if (c === 0) {
      if (cmp(c0, H) >= 0) return null; // 恒在排除边（贴边）或外侧
    } else if (c > 0) {
      var qHi2 = div(dH, dc);
      if (cmp(qHi2, hi) < 0) hi = qHi2;
    } else {
      var qLo2 = div(dH, dc); // 负系数，u > q
      if (cmp(qLo2, lo) > 0) lo = qLo2;
    }
    return { lo: lo, hi: hi };
  }

  function spellFor(seg, z) {
    // 浮点宽相：线段包围盒与矩形不接触即跳过（边界接触留给精确阶段判定）
    if (seg.maxX < z.x0n || seg.minX > z.x1n || seg.maxY < z.y0n || seg.minY > z.y1n) return null;

    var dt = sub(seg.e, seg.s);
    if (cmp(dt, ZERO) <= 0) return null;

    var dx = sub(seg.p1x, seg.p0x);
    var dy = sub(seg.p1y, seg.p0y);
    var ux = axisUBounds(seg.p0x, dx, z.x0, z.x1);
    if (!ux) return null;
    var uy = axisUBounds(seg.p0y, dy, z.y0, z.y1);
    if (!uy) return null;

    var uLo = maxRat(maxRat(ux.lo, uy.lo), ZERO);
    var uHi = minRat(minRat(ux.hi, uy.hi), ONE);
    // uHi <= uLo：空集或退化为孤立接触点 -> 忽略
    if (cmp(uHi, uLo) <= 0) return null;

    var a = add(seg.s, mul(dt, uLo));
    var b = add(seg.s, mul(dt, uHi));
    if (cmp(b, a) <= 0) return null;
    return { a: a, b: b, team: seg.team, runner: seg.runner, seg: seg.seg };
  }

  // ---------------------------------------------------------------------------
  // 单区事件扫描 + 连续独占状态机
  // ---------------------------------------------------------------------------

  function makeState(t0, t1, activeIds, spells) {
    var ids = Array.from(activeIds).sort(function (p, q) { return p - q; });
    var byTeam = new Map();
    for (var i = 0; i < ids.length; i++) {
      var sp = spells[ids[i]];
      var e = byTeam.get(sp.team);
      if (!e) {
        e = { team: sp.team, count: 0, runners: [], spellIds: [] };
        byTeam.set(sp.team, e);
      }
      e.count += 1;
      e.spellIds.push(ids[i]);
      if (e.runners.indexOf(sp.runner) < 0) e.runners.push(sp.runner);
    }
    var teams = [];
    byTeam.forEach(function (v) { teams.push(v); }); // 按 spell id 顺序首次出现
    var kind = teams.length === 0 ? 'empty' : (teams.length === 1 ? 'unique' : 'contested');
    return {
      t0: t0, t1: t1,
      kind: kind,
      uniqueTeam: kind === 'unique' ? teams[0].team : null,
      teams: teams,
      spellIds: ids
    };
  }

  function buildZone(z, allSegments) {
    var spells = [];
    for (var si = 0; si < allSegments.length; si++) {
      var sp = spellFor(allSegments[si], z);
      if (sp) { sp.id = spells.length; spells.push(sp); }
    }

    // 事件分组：a 加入、b 离开；同一时刻的事件（交接跳位等）整组处理，
    // 组处理完后得到的状态适用于 [t, 下一事件时刻) —— 事件右侧语义。
    var events = [];
    for (var k = 0; k < spells.length; k++) {
      events.push({ t: spells[k].a, type: 0, id: k });
      events.push({ t: spells[k].b, type: 1, id: k });
    }
    events.sort(function (p, q) {
      var c = cmp(p.t, q.t);
      if (c !== 0) return c;
      return p.type - q.type; // 同刻先加后删不影响最终集合
    });

    var groups = [];
    for (var ei = 0; ei < events.length; ei++) {
      var ev = events[ei];
      var g = groups[groups.length - 1];
      if (g && eq(g.t, ev.t)) g.evs.push(ev);
      else groups.push({ t: ev.t, evs: [ev] });
    }

    var active = new Set();
    var states = [];
    for (var gi = 0; gi < groups.length; gi++) {
      var group = groups[gi];
      for (var gj = 0; gj < group.evs.length; gj++) {
        var e2 = group.evs[gj];
        if (e2.type === 0) active.add(e2.id);
        else active.delete(e2.id);
      }
      if (gi + 1 < groups.length) {
        var t1 = groups[gi + 1].t;
        if (cmp(t1, group.t) > 0) states.push(makeState(group.t, t1, active, spells));
      }
    }

    // ---- 连续独占计时 / 门槛后连续给分 ----
    var hold = z.hold, rate = z.rate;
    var streakRuns = [];
    var pieces = [];
    var cur = null; // {team, start, acc(累计到当前区间左界)}

    function closeStreak(endT) {
      if (!cur) return;
      streakRuns.push({ team: cur.team, start: cur.start, end: endT, duration: cur.acc });
      cur = null;
    }

    for (var sti = 0; sti < states.length; sti++) {
      var st = states[sti];
      var d = sub(st.t1, st.t0);
      if (st.kind === 'unique') {
        var T = st.uniqueTeam;
        if (!cur || cur.team !== T) {
          closeStreak(st.t0); // 直接换队（无争夺间隔）也要从零
          cur = { team: T, start: st.t0, acc: ZERO };
        }
        var acc0 = cur.acc;
        var acc1 = add(acc0, d);
        if (cmp(acc1, hold) >= 0) {
          // 门槛在本区间内达到的时刻
          var ss = cmp(acc0, hold) >= 0 ? st.t0 : add(st.t0, sub(hold, acc0));
          if (cmp(ss, st.t1) < 0) { // 正时长得分段（恰在区间末端达门槛 => 0 分，丢弃）
            var dur = sub(st.t1, ss);
            pieces.push({
              zoneIndex: z.index, zoneId: z.id,
              team: T,
              start: ss, end: st.t1, duration: dur,
              rate: rate, points: mul(rate, dur),
              stateT0: st.t0, stateT1: st.t1,
              streakStart: cur.start
            });
          }
        }
        cur.acc = acc1;
      } else {
        // empty / contested：所有连续计时清零
        closeStreak(st.t0);
      }
    }
    if (cur && states.length) closeStreak(states[states.length - 1].t1);

    // 相邻同队得分片合并为连续得分区间（跨同队无缝交接的状态边界）
    pieces.sort(function (p, q) { return cmp(p.start, q.start); });
    var scoreIntervals = [];
    for (var pi = 0; pi < pieces.length; pi++) {
      var p = pieces[pi];
      var lastRun = scoreIntervals[scoreIntervals.length - 1];
      if (lastRun && lastRun.team === p.team && eq(lastRun.end, p.start)) {
        lastRun.end = p.end;
        lastRun.duration = add(lastRun.duration, p.duration);
        lastRun.points = add(lastRun.points, p.points);
        lastRun.pieces.push(p);
      } else {
        scoreIntervals.push({
          zoneIndex: z.index, zoneId: z.id, team: p.team,
          start: p.start, end: p.end, duration: p.duration, points: p.points,
          pieces: [p]
        });
      }
    }

    var totals = {};
    var totalPoints = ZERO;
    pieces.forEach(function (p) {
      totals[p.team] = add(totals[p.team] || ZERO, p.points);
      totalPoints = add(totalPoints, p.points);
    });

    return {
      index: z.index, id: z.id,
      bounds: { x0: z.x0, y0: z.y0, x1: z.x1, y1: z.y1, x0n: z.x0n, y0n: z.y0n, x1n: z.x1n, y1n: z.y1n },
      hold: hold, rate: rate,
      spells: spells,
      states: states,
      streakRuns: streakRuns,
      pieces: pieces,
      scoreIntervals: scoreIntervals,
      totals: totals,
      totalPoints: totalPoints
    };
  }

  // ---------------------------------------------------------------------------
  // 汇总：每段轨迹的得分归属 + 全局标记时刻
  // ---------------------------------------------------------------------------

  function buildSegmentRows(result, normalized) {
    var rows = [];
    var segById = new Map();
    normalized.segments.forEach(function (s) { segById.set(s.seg, s); });

    result.zones.forEach(function (z) {
      z.pieces.forEach(function (p) {
        // 得分片所属状态内，该得分队的全部在场拼写（覆盖整个状态区间）
        var state = null;
        for (var i = 0; i < z.states.length; i++) {
          if (eq(z.states[i].t0, p.stateT0) && eq(z.states[i].t1, p.stateT1)) { state = z.states[i]; break; }
        }
        var teamSpellIds = [];
        if (state) {
          state.spellIds.forEach(function (id) {
            if (z.spells[id].team === p.team) teamSpellIds.push(id);
          });
        }
        if (!teamSpellIds.length) {
          // 理论不会发生；保守地挂到片上第一个同队拼写
          for (var k = 0; k < z.spells.length; k++) {
            if (eq(z.spells[k].a, p.start) || (cmp(z.spells[k].a, p.start) <= 0 && cmp(p.end, z.spells[k].b) <= 0)) {
              if (z.spells[k].team === p.team) { teamSpellIds.push(k); break; }
            }
          }
        }
        var kCount = teamSpellIds.length || 1;
        teamSpellIds.forEach(function (sid, idx) {
          var sp = z.spells[sid];
          var seg = segById.get(sp.seg);
          // 同一状态内若有多名同队选手同时在场，分数按在场拼写均分（保证归属合计=区得分）
          var shareDur = div(p.duration, rat(kCount, 1));
          var sharePts = mul(p.rate, shareDur);
          rows.push({
            seg: sp.seg,
            inputIndex: seg ? seg.inputIndex : sp.seg,
            runner: sp.runner,
            team: p.team,
            zoneIndex: z.index,
            zoneId: z.id,
            segStart: seg ? seg.s : p.stateT0,
            segEnd: seg ? seg.e : p.stateT1,
            start: p.start, end: p.end,
            duration: shareDur,
            points: sharePts,
            shared: kCount > 1
          });
        });
      });
    });

    rows.sort(function (a, b) {
      var c = cmp(a.start, b.start);
      if (c !== 0) return c;
      if (a.zoneIndex !== b.zoneIndex) return a.zoneIndex - b.zoneIndex;
      return a.seg - b.seg;
    });
    return rows;
  }

  function buildMarkers(normalized, zones) {
    var keySet = new Map();
    function add(t) { keySet.set(ratFrac(t), t); }
    normalized.segments.forEach(function (s) { add(s.s); add(s.e); });
    zones.forEach(function (z) {
      z.spells.forEach(function (sp) { add(sp.a); add(sp.b); });
      z.pieces.forEach(function (p) { add(p.start); add(p.end); });
    });
    return Array.from(keySet.values()).sort(cmp);
  }

  // ---------------------------------------------------------------------------
  // 主入口
  // ---------------------------------------------------------------------------

  function computeScenario(input) {
    var t0ms = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var norm = normalize(input);
    var result = {
      ok: norm.errors.length === 0,
      errors: norm.errors,
      warnings: norm.warnings,
      input: input,
      teams: norm.teams,
      zones: [],
      segmentRows: [],
      segmentTotals: [],
      teamTotals: {},
      teamTotalsView: [],
      markers: [],
      source: { zoneCount: norm.zones.length, segmentCount: norm.segments.length, teamCount: norm.teams.length, computeMs: 0 }
    };
    if (!result.ok) {
      result.source.computeMs = elapsed(t0ms);
      return result;
    }

    var tMin = null, tMax = null;
    norm.segments.forEach(function (s) {
      if (!tMin || cmp(s.s, tMin) < 0) tMin = s.s;
      if (!tMax || cmp(s.e, tMax) > 0) tMax = s.e;
    });
    result.tMinRat = tMin; result.tMaxRat = tMax;
    result.tMin = tMin ? ratNum(tMin) : 0;
    result.tMax = tMax ? ratNum(tMax) : 0;

    for (var zi = 0; zi < norm.zones.length; zi++) {
      result.zones.push(buildZone(norm.zones[zi], norm.segments));
    }

    result.segmentRows = buildSegmentRows(result, norm);

    // 每段汇总
    var segMap = new Map();
    result.segmentRows.forEach(function (row) {
      var key = row.seg + '|' + row.zoneIndex;
      var acc = segMap.get(key);
      if (!acc) {
        acc = {
          seg: row.seg, inputIndex: row.inputIndex, runner: row.runner, team: row.team,
          zoneIndex: row.zoneIndex, zoneId: row.zoneId,
          segStart: row.segStart, segEnd: row.segEnd,
          points: ZERO, intervals: []
        };
        segMap.set(key, acc);
      }
      acc.points = add(acc.points, row.points);
      acc.intervals.push({ start: row.start, end: row.end, duration: row.duration, points: row.points, shared: row.shared });
    });
    result.segmentTotals = Array.from(segMap.values()).sort(function (a, b) {
      if (a.zoneIndex !== b.zoneIndex) return a.zoneIndex - b.zoneIndex;
      return a.seg - b.seg;
    });

    // 全队总分（跨区相加；重叠区独立，自然累加）
    var teamTotals = {};
    result.zones.forEach(function (z) {
      Object.keys(z.totals).forEach(function (team) {
        teamTotals[team] = add(teamTotals[team] || ZERO, z.totals[team]);
      });
    });
    result.teamTotals = teamTotals;
    result.teamTotalsView = norm.teams.map(function (team) {
      var p = teamTotals[team] || ZERO;
      return { team: team, points: p, text: ratFrac(p), num: ratNum(p) };
    });
    // 数据里出现但 seenTeams 顺序之外的队（理论上不会）兜底
    Object.keys(teamTotals).forEach(function (team) {
      if (norm.teams.indexOf(team) < 0) {
        result.teamTotalsView.push({ team: team, points: teamTotals[team], text: ratFrac(teamTotals[team]), num: ratNum(teamTotals[team]) });
      }
    });

    result.markers = buildMarkers(norm, result.zones);
    result.source.computeMs = elapsed(t0ms);
    return result;
  }

  function elapsed(t0) {
    if (typeof performance !== 'undefined' && performance.now) return Math.round((performance.now() - t0) * 100) / 100;
    return Date.now() - t0;
  }

  // ---------------------------------------------------------------------------
  // 任意时刻查询（拖动 / 精确输入）
  // ---------------------------------------------------------------------------

  function asRat(t) {
    if (isRat(t)) return t;
    if (typeof t === 'string') return stringToRat(t.trim());
    return numberToRat(typeof t === 'number' ? t : Number(t));
  }

  function findLastLE(arr, keyFn, T) {
    var lo = 0, hi = arr.length - 1, idx = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (cmp(keyFn(arr[mid]), T) <= 0) { idx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return idx;
  }

  function queryZoneAt(z, T) {
    // 当前状态（右侧区间）
    var si = findLastLE(z.states, function (st) { return st.t0; }, T);
    var state = null;
    if (si >= 0 && cmp(T, z.states[si].t1) < 0) state = z.states[si];

    var presentTeams = state ? state.teams.map(function (t) {
      return { team: t.team, count: t.count, runners: t.runners.slice() };
    }) : [];
    var kind = state ? state.kind : 'empty';
    var uniqueTeam = state ? state.uniqueTeam : null;

    // 当前连续独占进度
    var streak = null;
    var ri = findLastLE(z.streakRuns, function (r) { return r.start; }, T);
    if (ri >= 0) {
      var run = z.streakRuns[ri];
      if (cmp(run.start, T) <= 0 && cmp(T, run.end) < 0) {
        var acc = sub(T, run.start);
        var reached = cmp(acc, z.hold) >= 0;
        streak = {
          team: run.team,
          start: run.start, end: run.end,
          acc: acc,
          progress: cmp(z.hold, ZERO) === 0 ? ONE : div(acc, z.hold),
          reached: reached,
          remaining: reached ? ZERO : sub(z.hold, acc)
        };
      }
    }

    // 截至 T 的分区分数（逐片积分；片互不相交且按时间有序）
    var scoresByTeam = {};
    var zoneTotalAtT = ZERO;
    var currentPiece = null;
    for (var i = 0; i < z.pieces.length; i++) {
      var p = z.pieces[i];
      if (cmp(T, p.start) <= 0) {
        if (eq(T, p.start)) { /* 起点时刻新增积分为 0 */ }
        break;
      }
      var endT = cmp(T, p.end) < 0 ? T : p.end;
      var pts = mul(p.rate, sub(endT, p.start));
      scoresByTeam[p.team] = add(scoresByTeam[p.team] || ZERO, pts);
      zoneTotalAtT = add(zoneTotalAtT, pts);
      if (cmp(T, p.end) < 0) {
        currentPiece = {
          zoneIndex: z.index, zoneId: z.id, team: p.team,
          start: p.start, end: p.end, rate: p.rate,
          accrued: pts,
          remaining: sub(p.end, T)
        };
        break;
      }
    }

    return {
      zoneIndex: z.index, zoneId: z.id,
      kind: kind, uniqueTeam: uniqueTeam, presentTeams: presentTeams,
      stateT0: state ? state.t0 : null, stateT1: state ? state.t1 : null,
      streak: streak,
      scoresByTeam: scoresByTeam,
      zoneTotalAtT: zoneTotalAtT,
      currentPiece: currentPiece,
      finalTotals: z.totals,
      finalTotal: z.totalPoints
    };
  }

  function queryAt(result, t) {
    var T = asRat(t);
    var zones = result.zones.map(function (z) { return queryZoneAt(z, T); });
    var teamMap = new Map();
    zones.forEach(function (qz) {
      Object.keys(qz.scoresByTeam).forEach(function (team) {
        teamMap.set(team, add(teamMap.get(team) || ZERO, qz.scoresByTeam[team]));
      });
    });
    var teams = result.teams.map(function (name) {
      var p = teamMap.get(name) || ZERO;
      return { team: name, points: p, text: ratFrac(p), num: ratNum(p) };
    });
    result.teamTotalsView.forEach(function (tv) {
      if (result.teams.indexOf(tv.team) < 0) {
        var p = teamMap.get(tv.team) || ZERO;
        teams.push({ team: tv.team, points: p, text: ratFrac(p), num: ratNum(p) });
      }
    });
    return { t: T, tText: ratFrac(T), tNum: ratNum(T), zones: zones, teams: teams };
  }

  // ---------------------------------------------------------------------------
  // JSON 安全导出（BigInt Rat -> 分数字符串 + 小数）
  // ---------------------------------------------------------------------------

  function ratPair(r) { return { frac: ratFrac(r), decimal: ratNum(r) }; }

  function serializeResult(result) {
    if (!result.ok) return { ok: false, errors: result.errors, warnings: result.warnings };
    return {
      ok: true,
      errors: result.errors,
      warnings: result.warnings,
      source: result.source,
      timeRange: { min: result.tMin, max: result.tMax, minFrac: ratFrac(result.tMinRat), maxFrac: ratFrac(result.tMaxRat) },
      teams: result.teams,
      teamTotals: result.teamTotalsView.map(function (v) {
        return { team: v.team, points: ratPair(v.points) };
      }),
      zones: result.zones.map(function (z) {
        return {
          index: z.index, id: z.id,
          bounds: { left: ratFrac(z.bounds.x0), bottom: ratFrac(z.bounds.y0), right: ratFrac(z.bounds.x1), top: ratFrac(z.bounds.y1) },
          hold: ratPair(z.hold), rate: ratPair(z.rate),
          finalTotals: Object.keys(z.totals).map(function (team) {
            return { team: team, points: ratPair(z.totals[team]) };
          }),
          scoreIntervals: z.scoreIntervals.map(function (run) {
            var runners = [];
            run.pieces.forEach(function (p) {
              // 经状态取选手
              for (var i = 0; i < z.states.length; i++) {
                var st = z.states[i];
                if (eq(st.t0, p.stateT0)) {
                  st.teams.forEach(function (tm) {
                    if (tm.team === run.team) tm.runners.forEach(function (rn) {
                      if (runners.indexOf(rn) < 0) runners.push(rn);
                    });
                  });
                }
              }
            });
            return {
              zone: run.zoneId, team: run.team, runners: runners,
              start: ratPair(run.start), end: ratPair(run.end),
              duration: ratPair(run.duration), points: ratPair(run.points)
            };
          }),
          streakRuns: z.streakRuns.map(function (r) {
            return { team: r.team, start: ratPair(r.start), end: ratPair(r.end), duration: ratPair(r.duration) };
          })
        };
      }),
      segmentScores: result.segmentRows.map(function (row) {
        return {
          runner: row.runner, team: row.team, zone: row.zoneId,
          segmentRange: { start: ratPair(row.segStart), end: ratPair(row.segEnd) },
          scoreRange: { start: ratPair(row.start), end: ratPair(row.end) },
          duration: ratPair(row.duration), points: ratPair(row.points), shared: row.shared
        };
      }),
      markers: result.markers.map(ratFrac)
    };
  }

  return {
    // 主 API
    computeScenario: computeScenario,
    queryAt: queryAt,
    serializeResult: serializeResult,
    // 精确有理数工具
    R: R, rat: rat,
    add: add, sub: sub, mul: mul, div: div,
    cmpRat: cmp, eqRat: eq,
    ratNum: ratNum, ratFrac: ratFrac, ratDec: ratDec,
    fmtTime: fmtTime, fmtPoints: fmtPoints,
    // 供测试/高级用法
    spellFor: spellFor,
    normalize: normalize
  };
});
