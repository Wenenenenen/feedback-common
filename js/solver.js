/*!
 * 节庆巡游错峰排练 · 精确求解内核（parade-slot-stagger）
 *
 * 不依赖任何现成排程 / CSP / 优化求解器：全部搜索、剪枝、校验均为本文件手写。
 *
 * 问题模型（对应 samples/parade-slots.json）：
 *   - teams[].id        队编号，全局唯一；队顺序按 id 数值升序（字典序 tie-break 用）。
 *   - teams[].weight     正整数权重 w_i。
 *   - teams[].offsets[]  每队至多 8 个非负整数候选延迟 d（拍）；每队恰好选 1 个。
 *   - teams[].windows[]  该队“相对时标”的通道窗 {zone, from, to}，半开区间 [from, to)。
 *                        选定延迟 d 后，该队【整条路线】的所有窗一起平移为 [from+d, to+d)。
 *   - closed[]           全局停用窗 {zone, from, to}，同样半开；任何队伍的平移窗都不得与其相交。
 *   - zone 同名即同一通道（单队通行拱门 / 通道）。
 *
 * 约束：
 *   1) 一元约束：候选 (队 i, 延迟 d) 的任一平移窗与同通道停用窗相交 => 该候选不可用。
 *   2) 二元约束：两队 i≠j 在同一 zone 上的占用（同队同通道的重叠窗先并集，只算一队）
 *      不得在时间上相交。半开区间相交判定为 a.from < b.to && b.from < a.to，
 *      因此 [0,1) 与 [1,2) 首尾相接不冲突。
 *   3) 用户可在页面禁用 / 恢复任意候选；被禁用候选不进入域。
 *
 * 目标：min Σ_i w_i · d_i（延迟取 offsets 里的数值，不是候选下标）。
 * 平局：代价相同的方案中，取“按队 id 升序排列的延迟数值序列”字典序最小者。
 *
 * 算法：按队 id 固定顺序、每队候选延迟按数值升序的深度优先分支限界。
 *   - 预处理候选占用（同队同通道重叠窗合并）、停用窗过滤、成对冲突位掩码表；
 *   - 前向检查（赋值后立即从尚未分配的队域中删除冲突候选，出现空域即回退）；
 *   - 下界剪枝：当前前缀代价 + 每个未分配队“当前域内最小 w·d”之和；
 *   - 搜索顺序本身就是延迟序列的字典序：第一个到达的叶子是字典序最小可行解；
 *      incumbent 只在严格更优代价时更新，且用 LB >= incumbent 剪枝不会剪掉
 *     “字典序最小的全局最优解”（该叶子路径上的 LB 恒 ≤ 其代价 = 最优值 < 当时 incumbent）。
 *
 * UMD：浏览器挂 globalThis.ParadeSolver；Node 下 module.exports。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ParadeSolver = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  var MAX_TEAMS = 12;
  var MAX_OFFSETS = 8;
  var FORMAT = 'parade-slot-stagger/v1';

  // ---------------------------------------------------------------- 基础工具

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function isSafeNonNegInt(v) {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  }

  function isPositiveSafeInt(v) {
    return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
  }

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  /** 半开区间 [af,at) 与 [bf,bt) 是否相交；首尾相接（at===bf 等）不算相交。 */
  function intervalsOverlap(af, at, bf, bt) {
    return af < bt && bf < at;
  }

  /**
   * 合并半开区间列表（输入可为 [from,to] 数组，允许乱序 / 重叠 / 相接）。
   * 半开区间 [0,2) 与 [2,4) 的并集就是 [0,4)，所以相接（next.from <= cur.to）即合并。
   * 返回规范、有序、互不相交（含相接合并）的 [from,to] 列表。
   */
  function mergeIntervals(list) {
    var cleaned = [];
    for (var i = 0; i < list.length; i++) {
      var iv = list[i];
      if (Array.isArray(iv) && iv.length === 2 && isSafeNonNegInt(iv[0]) && isSafeNonNegInt(iv[1]) && iv[1] > iv[0]) {
        cleaned.push([iv[0], iv[1]]);
      }
    }
    cleaned.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var out = [];
    for (var k = 0; k < cleaned.length; k++) {
      var cur = cleaned[k];
      if (out.length === 0 || cur[0] > out[out.length - 1][1]) {
        out.push([cur[0], cur[1]]);
      } else if (cur[1] > out[out.length - 1][1]) {
        out[out.length - 1][1] = cur[1];
      }
    }
    return out;
  }

  function compareId(a, b) {
    var na = typeof a === 'number' ? a : (typeof a === 'string' && /^-?\d+$/.test(a.trim()) ? parseInt(a.trim(), 10) : NaN);
    var nb = typeof b === 'number' ? b : (typeof b === 'string' && /^-?\d+$/.test(b.trim()) ? parseInt(b.trim(), 10) : NaN);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return String(a).localeCompare(String(b), 'zh-Hans-CN', { numeric: true });
  }

  function teamCandidateKey(id, offset) {
    return String(id) + '#' + String(offset);
  }

  // ---------------------------------------------------------------- 导入校验 / 规范化

  function parseIntervalList(rawList, where, errors, warnings) {
    var out = [];
    if (rawList === undefined || rawList === null) return out;
    if (!Array.isArray(rawList)) {
      errors.push(where + ' 必须是数组');
      return out;
    }
    rawList.forEach(function (w, i) {
      var wWhere = where + '[' + i + ']';
      if (!isPlainObject(w)) { errors.push(wWhere + ' 必须是对象 {zone,from,to}'); return; }
      var zone = w.zone;
      if (typeof zone !== 'string' || zone.trim() === '') {
        errors.push(wWhere + '.zone 必须是非空字符串（同名即同一通道）');
        return;
      }
      zone = zone.trim();
      if (!isSafeNonNegInt(w.from) || !isSafeNonNegInt(w.to)) {
        errors.push(wWhere + ' 的 from/to 必须是非负安全整数');
        return;
      }
      if (w.from > w.to) {
        errors.push(wWhere + ' 区间起点 from=' + w.from + ' 大于终点 to=' + w.to);
        return;
      }
      if (w.from === w.to) {
        warnings.push(wWhere + ' 是空区间 [' + w.from + ',' + w.to + ')，已忽略');
        return;
      }
      out.push({ zone: zone, from: w.from, to: w.to });
    });
    return out;
  }

  /**
   * 校验并规范化原始 JSON。
   * 返回 { ok:true, config } 或 { ok:false, errors, warnings }；warnings 不致命。
   * config.teams 已按 id 升序，offsets 已去重并按数值升序。
   */
  function normalize(raw) {
    var errors = [];
    var warnings = [];

    if (!isPlainObject(raw)) {
      return { ok: false, errors: ['根数据必须是 JSON 对象，包含 teams 与 closed 字段'], warnings: [] };
    }
    if (!Array.isArray(raw.teams)) {
      return { ok: false, errors: ['缺少 teams 数组（题面：最多 ' + MAX_TEAMS + ' 队）'], warnings: [] };
    }
    if (raw.teams.length === 0) errors.push('teams 不能为空：至少需要 1 支队伍');
    if (raw.teams.length > MAX_TEAMS) {
      errors.push('队伍数为 ' + raw.teams.length + '，超过上限 ' + MAX_TEAMS + '（本页面只支持最多 ' + MAX_TEAMS + ' 队）');
    }

    var zoneOrder = [];
    function registerZone(z) { if (zoneOrder.indexOf(z) === -1) zoneOrder.push(z); }

    var seenId = new Set();
    var teams = [];

    raw.teams.forEach(function (t, idx) {
      var where = 'teams[' + idx + ']';
      if (!isPlainObject(t)) { errors.push(where + ' 必须是对象'); return; }

      var id = t.id;
      var idValid = (typeof id === 'number' && Number.isSafeInteger(id)) ||
        (typeof id === 'string' && id.trim() !== '');
      if (!idValid) {
        errors.push(where + '.id 缺失或非法（队编号须为唯一整数或非空字符串）');
      } else {
        var idKey = String(typeof id === 'string' ? id.trim() : id);
        if (seenId.has(idKey)) errors.push('队编号 id=' + idKey + ' 重复（id 必须唯一）');
        seenId.add(idKey);
      }

      if (!isPositiveSafeInt(t.weight)) {
        errors.push(where + '.weight 必须是正整数');
      }

      var offsetsRaw = Array.isArray(t.offsets) ? t.offsets : null;
      if (!offsetsRaw) {
        errors.push(where + '.offsets 必须是数组（每队最多 ' + MAX_OFFSETS + ' 个可选延迟）');
      } else {
        if (offsetsRaw.length === 0) errors.push(where + '.offsets 不能为空：每队至少有 1 个候选延迟');
        if (offsetsRaw.length > MAX_OFFSETS) {
          var tid = idValid ? String(id) : ('#' + (idx + 1));
          errors.push('队 ' + tid + ' 的候选延迟有 ' + offsetsRaw.length + ' 个，超过每队上限 ' + MAX_OFFSETS);
        }
      }

      var offsets = [];
      var seenOff = new Set();
      if (offsetsRaw) {
        offsetsRaw.forEach(function (o, oi) {
          if (!isSafeNonNegInt(o)) {
            errors.push(where + '.offsets[' + oi + ']=' + JSON.stringify(o) + ' 必须是非负整数（推迟拍数）');
            return;
          }
          if (seenOff.has(o)) {
            warnings.push('队 ' + String(id) + ' 的候选延迟 ' + o + ' 重复，已去重');
            return;
          }
          seenOff.add(o);
          offsets.push(o);
        });
      }
      offsets.sort(function (a, b) { return a - b; });

      var windows = parseIntervalList(t.windows, where + '.windows', errors, warnings);
      windows.forEach(function (w) { registerZone(w.zone); });

      teams.push({
        id: idValid ? (typeof id === 'string' ? id.trim() : id) : ('__invalid_' + idx + '__'),
        idKey: idValid ? String(typeof id === 'string' ? id.trim() : id) : ('__invalid_' + idx + '__'),
        weight: isPositiveSafeInt(t.weight) ? t.weight : 1,
        offsets: offsets,
        windows: windows
      });
    });

    var closedRaw = Array.isArray(raw.closed) ? raw.closed : [];
    if (raw.closed !== undefined && !Array.isArray(raw.closed)) {
      errors.push('closed 必须是数组（全局停用窗）');
    }
    var closedParsed = parseIntervalList(closedRaw, 'closed', errors, warnings);
    var closedByZoneRaw = {};
    closedParsed.forEach(function (c) {
      registerZone(c.zone);
      if (!closedByZoneRaw[c.zone]) closedByZoneRaw[c.zone] = [];
      closedByZoneRaw[c.zone].push([c.from, c.to]);
    });

    var closedByZone = {};
    Object.keys(closedByZoneRaw).forEach(function (z) {
      closedByZone[z] = mergeIntervals(closedByZoneRaw[z]);
    });

    teams.sort(function (a, b) { return compareId(a.id, b.id); });

    var zones = zoneOrder.map(function (name) {
      return { name: name, closed: closedByZone[name] ? closedByZone[name].map(function (iv) { return iv.slice(); }) : [] };
    });

    if (errors.length > 0) {
      return { ok: false, errors: errors, warnings: warnings };
    }

    return {
      ok: true,
      errors: [],
      warnings: warnings,
      config: {
        format: FORMAT,
        teams: teams,
        zones: zones,
        zoneNames: zoneOrder.slice(),
        closedByZone: closedByZone,
        sourceGuide: typeof raw.guide === 'string' ? raw.guide : ''
      }
    };
  }

  // ---------------------------------------------------------------- 几何 / 占用

  /** 队伍在延迟 d 下、按通道合并后的实际占用：Map<zone, [ [from,to], ... ]>。 */
  function shiftedOccupancy(team, delay) {
    var byZoneRaw = new Map();
    team.windows.forEach(function (w) {
      var arr = byZoneRaw.get(w.zone);
      if (!arr) { arr = []; byZoneRaw.set(w.zone, arr); }
      arr.push([w.from + delay, w.to + delay]);
    });
    var occ = new Map();
    byZoneRaw.forEach(function (ivs, z) { occ.set(z, mergeIntervals(ivs)); });
    return occ;
  }

  /** 两份“按通道合并占用”是否在任一同名通道上相交。 */
  function occupancyConflict(occA, occB) {
    var hit = false;
    occA.forEach(function (ivsA, z) {
      if (hit) return;
      var ivsB = occB.get(z);
      if (!ivsB) return;
      for (var i = 0; i < ivsA.length && !hit; i++) {
        for (var j = 0; j < ivsB.length; j++) {
          if (intervalsOverlap(ivsA[i][0], ivsA[i][1], ivsB[j][0], ivsB[j][1])) { hit = true; return; }
        }
      }
    });
    return hit;
  }

  function candidateHitsClosed(occ, closedByZone) {
    var hits = [];
    occ.forEach(function (ivs, z) {
      var closed = closedByZone[z];
      if (!closed) return;
      ivs.forEach(function (iv) {
        closed.forEach(function (c) {
          if (intervalsOverlap(iv[0], iv[1], c[0], c[1])) {
            hits.push({ zone: z, interval: iv.slice(), closed: c.slice() });
          }
        });
      });
    });
    return hits;
  }

  // ---------------------------------------------------------------- 独立校验

  /**
   * 用直接几何重新核算一个方案（不依赖搜索表）。
   * @param values 与 config.teams 同序的“延迟数值”数组（每队恰好一个）。
   * 返回 { valid, cost, violations:[...] }。
   */
  function evaluateSolution(config, values) {
    var teams = config.teams;
    var n = teams.length;
    var violations = [];
    var cost = 0;
    var occs = [];

    for (var i = 0; i < n; i++) {
      var t = teams[i];
      var d = values[i];
      if (!isSafeNonNegInt(d)) {
        violations.push({ type: 'bad-value', teamIndex: i, teamId: t.id, value: d });
        occs.push(new Map());
        continue;
      }
      cost += t.weight * d;
      var occ = shiftedOccupancy(t, d);
      occs.push(occ);
      var closedHits = candidateHitsClosed(occ, config.closedByZone);
      closedHits.forEach(function (h) {
        violations.push({
          type: 'closed',
          teamIndex: i, teamId: t.id, zone: h.zone,
          shiftedInterval: h.interval, closedInterval: h.closed
        });
      });
    }

    for (var a = 0; a < n; a++) {
      for (var b = a + 1; b < n; b++) {
        occs[a].forEach(function (ivsA, z) {
          var ivsB = occs[b].get(z);
          if (!ivsB) return;
          for (var i = 0; i < ivsA.length; i++) {
            for (var j = 0; j < ivsB.length; j++) {
              if (intervalsOverlap(ivsA[i][0], ivsA[i][1], ivsB[j][0], ivsB[j][1])) {
                violations.push({
                  type: 'team-overlap',
                  teamA: { index: a, id: teams[a].id },
                  teamB: { index: b, id: teams[b].id },
                  zone: z,
                  intervalA: ivsA[i].slice(),
                  intervalB: ivsB[j].slice()
                });
              }
            }
          }
        });
      }
    }

    return { valid: violations.length === 0, cost: cost, violations: violations };
  }

  // ---------------------------------------------------------------- 候选体检（页面用）

  /** 逐候选返回停用窗检查结果，供 UI 渲染三种候选状态。 */
  function inspectCandidates(config) {
    return config.teams.map(function (t, ti) {
      return t.offsets.map(function (off) {
        var occ = shiftedOccupancy(t, off);
        var hits = candidateHitsClosed(occ, config.closedByZone);
        return {
          teamIndex: ti,
          id: t.id,
          offset: off,
          key: teamCandidateKey(t.id, off),
          closedOk: hits.length === 0,
          closedHits: hits
        };
      });
    });
  }

  // ---------------------------------------------------------------- 主求解

  /**
   * 求最优错峰方案。
   * @param config normalize() 成功后的 config
   * @param options.disabledKeys  用户禁用候选的 key 列表/集合（key = teamCandidateKey(id,offset)）
   * @returns 结果对象（见文件末文档 / README）。
   */
  function solve(config, options) {
    options = options || {};
    var started = nowMs();
    var teams = config.teams;
    var n = teams.length;
    var disabledSet = new Set();
    var dk = options.disabledKeys || [];
    if (dk instanceof Set) dk.forEach(function (k) { disabledSet.add(String(k)); });
    else Array.prototype.forEach.call(dk, function (k) { disabledSet.add(String(k)); });

    // ---- 预处理每个候选的占用与停用窗合法性 ----
    var occ = [];        // occ[ti][oi] = Map<zone, merged intervals>
    var closedOk = [];   // closedOk[ti][oi] = bool
    var closedHits = [];// 诊断
    var totalCandidates = 0;
    var userDisabledCount = 0;
    var blockedClosedCount = 0;

    teams.forEach(function (t, ti) {
      occ[ti] = [];
      closedOk[ti] = [];
      closedHits[ti] = [];
      t.offsets.forEach(function (off, oi) {
        totalCandidates++;
        var o = shiftedOccupancy(t, off);
        occ[ti][oi] = o;
        var hits = candidateHitsClosed(o, config.closedByZone);
        closedHits[ti][oi] = hits;
        if (hits.length > 0) blockedClosedCount++;
        closedOk[ti][oi] = hits.length === 0;
      });
      t.offsets.forEach(function (off) {
        if (disabledSet.has(teamCandidateKey(t.id, off))) userDisabledCount++;
      });
    });

    // ---- 成对冲突位掩码：bad[ti][oi][tj] = 与 (ti,oi) 冲突的 tj 候选下标掩码 ----
    var bad = teams.map(function (t, ti) {
      return t.offsets.map(function (off, oi) {
        return teams.map(function (u, tj) {
          if (ti === tj) return 0; // 同队不互为“异队”；其重叠窗已在占用并集里只算一队
          var mask = 0;
          u.offsets.forEach(function (offU, oj) {
            if (occupancyConflict(occ[ti][oi], occ[tj][oj])) mask |= (1 << oj);
          });
          return mask;
        });
      });
    });

    // ---- 初始域掩码：未被用户禁用且通过停用窗 ----
    var legal = teams.map(function (t, ti) {
      var mask = 0;
      t.offsets.forEach(function (off, oi) {
        var userOff = disabledSet.has(teamCandidateKey(t.id, off));
        if (!userOff && closedOk[ti][oi]) mask |= (1 << oi);
      });
      return mask;
    });

    var emptyDomainTeams = [];
    teams.forEach(function (t, ti) {
      if (legal[ti] === 0) {
        var blocked = [];
        var disabled = [];
        t.offsets.forEach(function (off, oi) {
          var key = teamCandidateKey(t.id, off);
          if (disabledSet.has(key)) disabled.push(off);
          else if (!closedOk[ti][oi]) blocked.push({ offset: off, hits: closedHits[ti][oi] });
        });
        var reason = disabled.length === t.offsets.length
          ? 'all-candidates-user-disabled'
          : (blocked.length === t.offsets.length ? 'all-candidates-hit-closed' : 'no-live-candidate');
        emptyDomainTeams.push({ teamIndex: ti, id: t.id, reason: reason, disabledOffsets: disabled, blockedByClosed: blocked });
      }
    });

    var candidateStats = {
      teams: n,
      offsetsPerTeamMax: MAX_OFFSETS,
      totalCandidates: totalCandidates,
      userDisabled: userDisabledCount,
      blockedByClosed: blockedClosedCount,
      liveCandidates: legal.reduce(function (s, m) {
        var c = 0; while (m) { c++; m &= m - 1; } return s + c;
      }, 0)
    };

    if (emptyDomainTeams.length > 0) {
      return {
        ok: true, feasible: false, reason: 'empty-domain',
        diagnostics: emptyDomainTeams.map(function (d) {
          return { kind: 'empty-domain', teamIndex: d.teamIndex, teamId: d.id, reason: d.reason,
            disabledOffsets: d.disabledOffsets, blockedByClosed: d.blockedByClosed };
        }),
        candidateStats: candidateStats,
        stats: { nodes: 0, leaves: 0, prunes: 0, fcWipes: 0, ms: nowMs() - started }
      };
    }

    // ---- 字典序分支限界 DFS（队序固定为 id 升序，候选按延迟数值升序）----
    var nodes = 0, leaves = 0, prunes = 0, fcWipes = 0;
    var bestCost = Infinity;
    var bestChoice = null; // 每个队选中的 offsets 下标
    var choice = new Array(n).fill(-1);

    function minCostInMask(ti, mask) {
      var t = teams[ti];
      var m = mask;
      var best = Infinity;
      while (m) {
        var bit = m & -m;
        var oi = 31 - Math.clz32(bit);
        var c = t.weight * t.offsets[oi];
        if (c < best) best = c;
        m ^= bit;
      }
      return best === Infinity ? 0 : best;
    }

    function dfs(depth, masks, prefixCost) {
      nodes++;

      if (depth === n) {
        leaves++;
        if (prefixCost < bestCost) {
          bestCost = prefixCost;
          bestChoice = choice.slice();
        }
        return;
      }

      // 下界剪枝：前缀实际代价 + 未分配队在当前 FC 域内的最小单项代价之和。
      var lb = prefixCost;
      for (var k = depth; k < n; k++) lb += minCostInMask(k, masks[k]);
      if (bestCost !== Infinity && lb >= bestCost) { prunes++; return; }

      var ti = depth;
      var t = teams[ti];
      var ownMask = masks[ti];

      for (var oi = 0; oi < t.offsets.length; oi++) {
        var bit = 1 << oi;
        if (!(ownMask & bit)) continue;

        // 前向检查：本赋值与所有未分配队的冲突候选从其子域删除。
        var childMasks = masks.slice();
        var wiped = false;
        for (var j = depth + 1; j < n; j++) {
          childMasks[j] = masks[j] & ~bad[ti][oi][j];
          if (childMasks[j] === 0) { wiped = true; break; }
        }
        if (wiped) { fcWipes++; continue; }

        choice[ti] = oi;
        dfs(depth + 1, childMasks, prefixCost + t.weight * t.offsets[oi]);
        choice[ti] = -1;
      }
    }

    dfs(0, legal.slice(), 0);

    var ms = nowMs() - started;

    if (bestChoice === null) {
      // 所有候选域非空，但组合层面无解（任意选法都撞队间约束）。
      var diagnostics = teams.map(function (t, ti) {
        var live = [];
        t.offsets.forEach(function (off, oi) { if (legal[ti] & (1 << oi)) live.push(off); });
        return { kind: 'combination', teamIndex: ti, teamId: t.id, liveOffsets: live };
      });
      return {
        ok: true, feasible: false, reason: 'no-assignment',
        diagnostics: diagnostics,
        candidateStats: candidateStats,
        stats: { nodes: nodes, leaves: leaves, prunes: prunes, fcWipes: fcWipes, ms: ms }
      };
    }

    var values = bestChoice.map(function (oi, ti) { return teams[ti].offsets[oi]; });
    var check = evaluateSolution(config, values);
    // 理论上搜索结果必满足约束；若独立校验意外失败，按内部错误报告，绝不输出假解。
    if (!check.valid) {
      return {
        ok: true, feasible: false, reason: 'internal-check-failed',
        diagnostics: check.violations.map(function (v) { return { kind: 'verification', violation: v }; }),
        candidateStats: candidateStats,
        stats: { nodes: nodes, leaves: leaves, prunes: prunes, fcWipes: fcWipes, ms: ms }
      };
    }

    var sequence = teams.map(function (t, ti) {
      var off = values[ti];
      return {
        teamIndex: ti,
        id: t.id,
        idKey: t.idKey,
        weight: t.weight,
        offset: off,
        offsetIndex: bestChoice[ti],
        cost: t.weight * off
      };
    });

    return {
      ok: true,
      feasible: true,
      reason: 'optimal',
      cost: bestCost,
      sequence: sequence,
      choices: values,
      check: check,
      plan: computePlan(config, values),
      candidateStats: candidateStats,
      stats: { nodes: nodes, leaves: leaves, prunes: prunes, fcWipes: fcWipes, ms: ms }
    };
  }

  // ---------------------------------------------------------------- 图表模型

  /** 由选定延迟生成各通道占用行（供 SVG 渲染与导出共用）。 */
  function computePlan(config, values) {
    var rows = config.zones.map(function (z) {
      var bars = [];
      config.teams.forEach(function (t, ti) {
        var d = values[ti];
        var occ = shiftedOccupancy(t, d);
        var segments = occ.get(z.name) || [];
        if (segments.length === 0) return;
        var rawWindows = t.windows.filter(function (w) { return w.zone === z.name; });
        bars.push({
          teamIndex: ti,
          id: t.id,
          idKey: t.idKey,
          colorSlot: ti, // 颜色按 id 升序的固定槽位，不随筛选重排
          weight: t.weight,
          offset: d,
          segments: segments.map(function (iv) { return iv.slice(); }),
          rawWindows: rawWindows.map(function (w) { return { from: w.from, to: w.to }; })
        });
      });
      return { zone: z.name, closed: z.closed.map(function (iv) { return iv.slice(); }), bars: bars };
    });

    var maxEnd = 0;
    var minStart = Infinity;
    rows.forEach(function (r) {
      r.closed.forEach(function (c) { maxEnd = Math.max(maxEnd, c[1]); minStart = Math.min(minStart, c[0]); });
      r.bars.forEach(function (b) {
        b.segments.forEach(function (s) { maxEnd = Math.max(maxEnd, s[1]); minStart = Math.min(minStart, s[0]); });
      });
    });
    if (!Number.isFinite(minStart)) minStart = 0;
    return {
      rows: rows,
      minTime: 0, // 时标从 0 起，延迟右移一目了然
      maxTime: Math.max(1, maxEnd)
    };
  }

  // ---------------------------------------------------------------- 导出

  function exportSolutionJson(config, result, meta) {
    meta = meta || {};
    var payload = {
      format: FORMAT,
      exportedAt: meta.exportedAt || new Date().toISOString(),
      generator: 'parade-slot-stagger (hand-written backtracking branch-and-bound)',
      status: result.feasible ? 'optimal-solution' : 'infeasible',
      semantics: {
        interval: 'half-open [from,to)',
        shiftAllTeamWindowsTogether: true,
        oneOffsetPerTeam: true,
        sameTeamSameZoneOverlapMerged: true,
        crossTeamSameZoneForbidden: true,
        closedWindowsForbidden: true,
        objective: 'minimize sum(weight * chosenOffset)',
        tieBreak: 'lexicographically smallest offset sequence ordered by ascending team id'
      },
      input: {
        teams: config.teams.map(function (t) {
          return { id: t.id, weight: t.weight, offsets: t.offsets.slice(), windows: t.windows.map(function (w) { return { zone: w.zone, from: w.from, to: w.to }; }) };
        }),
        closed: config.zones.reduce(function (acc, z) {
          z.closed.forEach(function (iv) { acc.push({ zone: z.name, from: iv[0], to: iv[1] }); });
          return acc;
        }, []),
        disabledCandidates: meta.disabledKeys ? meta.disabledKeys.slice() : []
      },
      solverStats: result.stats,
      candidateStats: result.candidateStats
    };

    if (result.feasible) {
      payload.objective = { totalCost: result.cost, perTeam: result.sequence.map(function (s) {
        return { teamId: s.id, weight: s.weight, chosenOffset: s.offset, contribution: s.cost };
      }) };
      payload.solution = {
        delaySequenceByTeamId: result.sequence.map(function (s) { return s.offset; }),
        teams: result.sequence.map(function (s) {
          var t = config.teams[s.teamIndex];
          var occ = shiftedOccupancy(t, s.offset);
          return {
            teamId: s.id,
            chosenOffset: s.offset,
            weight: s.weight,
            cost: s.cost,
            channelWindows: t.windows.map(function (w) {
              return { zone: w.zone, from: w.from + s.offset, to: w.to + s.offset, rawFrom: w.from, rawTo: w.to };
            }),
            occupancyByZone: config.zones.map(function (z) {
              return { zone: z.name, intervals: (occ.get(z.name) || []).map(function (iv) { return [iv[0], iv[1]]; }) };
            }).filter(function (r) { return r.intervals.length > 0; })
          };
        }),
        channelOccupancy: result.plan.rows.map(function (r) {
          return {
            zone: r.zone,
            closedWindows: r.closed.map(function (iv) { return { from: iv[0], to: iv[1] }; }),
            occupancy: r.bars.map(function (b) {
              return { teamId: b.id, offset: b.offset, intervals: b.segments.map(function (s) { return { from: s[0], to: s[1] }; }) };
            })
          };
        }),
        verification: result.check
      };
    } else {
      payload.diagnosis = { reason: result.reason, diagnostics: result.diagnostics };
    }
    return payload;
  }

  function mdEscape(s) { return String(s).replace(/\|/g, '\\|'); }

  function buildMarkdownReport(config, result, meta) {
    meta = meta || {};
    var L = [];
    L.push('# 节庆巡游错峰排练 · 求解报告');
    L.push('');
    L.push('- 生成时间：' + (meta.exportedAt || new Date().toISOString()));
    L.push('- 求解器：手写字典序分支限界（无现成排程求解器）');
    L.push('- 时窗约定：左闭右开 `[from, to)`；首尾相接不冲突');
    L.push('- 目标：最小化 Σ 权重 × 选定延迟；同费按队 id 升序的延迟序列字典序最小');
    L.push('');

    if (!result.feasible) {
      L.push('## 结论：无解');
      L.push('');
      L.push('原因分类：`' + result.reason + '`');
      L.push('');
      L.push('### 诊断');
      result.diagnostics.forEach(function (d) {
        if (d.kind === 'empty-domain') {
          L.push('- 队 **#' + d.teamId + '** 没有可用候选（' + d.reason + '）');
          if (d.disabledOffsets && d.disabledOffsets.length) L.push('  - 被用户禁用的延迟：' + d.disabledOffsets.join(', '));
          if (d.blockedByClosed && d.blockedByClosed.length) {
            d.blockedByClosed.forEach(function (b) {
              L.push('  - 延迟 ' + b.offset + ' 撞停用窗：' + b.hits.map(function (h) {
                return h.zone + ' [' + h.interval[0] + ',' + h.interval[1] + ') vs 停用 [' + h.closed[0] + ',' + h.closed[1] + ')';
              }).join('；'));
            });
          }
        } else if (d.kind === 'combination') {
          L.push('- 队 **#' + d.teamId + '** 当前可用延迟：' + (d.liveOffsets.join(', ') || '（无）'));
        } else if (d.kind === 'verification') {
          L.push('- 校验异常：`' + JSON.stringify(d.violation) + '`');
        }
      });
      L.push('');
      L.push('建议：恢复部分候选延迟、调整停用窗或队伍通道窗后重新求解。');
      L.push('');
      return L.join('\n');
    }

    L.push('## 最优方案');
    L.push('');
    L.push('**最小总代价 = ' + result.cost + '**（Σ weight × delay）');
    L.push('');
    L.push('| 队编号 | 权重 | 选定延迟(拍) | 代价 | 平移后通道窗 |');
    L.push('| --- | ---: | ---: | ---: | --- |');
    result.sequence.forEach(function (s) {
      var t = config.teams[s.teamIndex];
      var wins = t.windows.map(function (w) {
        return mdEscape(w.zone) + ' [' + (w.from + s.offset) + ',' + (w.to + s.offset) + ')';
      }).join('；');
      L.push('| #' + mdEscape(s.id) + ' | ' + s.weight + ' | ' + s.offset + ' | ' + s.cost + ' | ' + (wins || '（无通道窗）') + ' |');
    });
    L.push('');
    L.push('延迟序列（按队 id 升序）：`[' + result.sequence.map(function (s) { return s.offset; }).join(', ') + ']`');
    L.push('');

    L.push('## 各通道占用');
    L.push('');
    result.plan.rows.forEach(function (r) {
      L.push('### 通道 `' + mdEscape(r.zone) + '`');
      L.push('');
      if (r.closed.length) {
        L.push('停用窗：' + r.closed.map(function (c) { return '[' + c[0] + ',' + c[1] + ')'; }).join('、'));
      } else {
        L.push('停用窗：无');
      }
      L.push('');
      if (r.bars.length === 0) {
        L.push('本通道无队伍占用。');
      } else {
        L.push('| 队伍 | 延迟 | 占用区间（半开） |');
        L.push('| --- | ---: | --- |');
        r.bars.forEach(function (b) {
          L.push('| #' + mdEscape(b.id) + ' | ' + b.offset + ' | ' + b.segments.map(function (s) { return '[' + s[0] + ',' + s[1] + ')'; }).join('、') + ' |');
        });
      }
      L.push('');
    });

    L.push('## 约束核验');
    L.push('');
    L.push('- 停用窗碰撞：0');
    L.push('- 异队同通道时间重叠：0');
    L.push('- 独立几何复核 `evaluateSolution`：valid = ' + result.check.valid);
    L.push('');
    L.push('## 搜索统计');
    L.push('');
    L.push('```json');
    L.push(JSON.stringify(result.stats, null, 2));
    L.push('```');
    L.push('');
    return L.join('\n');
  }

  return {
    FORMAT: FORMAT,
    LIMITS: { MAX_TEAMS: MAX_TEAMS, MAX_OFFSETS: MAX_OFFSETS },
    normalize: normalize,
    solve: solve,
    inspectCandidates: inspectCandidates,
    evaluateSolution: evaluateSolution,
    computePlan: computePlan,
    exportSolutionJson: exportSolutionJson,
    buildMarkdownReport: buildMarkdownReport,
    teamCandidateKey: teamCandidateKey,
    mergeIntervals: mergeIntervals,
    intervalsOverlap: intervalsOverlap,
    compareId: compareId
  };
});
