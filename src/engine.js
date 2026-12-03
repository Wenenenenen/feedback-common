'use strict';
/*
 * RelicCacheOdds —— 遗物藏点精确核算引擎（零依赖、无计数/匹配库）
 *
 * 问题模型：
 *   n 个藏点（按输入顺序编号 0..n-1，也是摆法字典序的逐位比较顺序），
 *   n 件遗物（编号为整数，可能与列顺序不一致；票号排序一律按编号数值升序）。
 *   weights[i][j] = 藏点 i 放遗物列 j（relics 数组第 j 个编号）的权重，非负整数。
 *   每个藏点恰放一件、每件遗物至多使用一次（排列）；权重 0 的配对使整摆法权重为 0，
 *   这类摆法无效；lockByCache[i] = j 表示藏点 i 被锁定到遗物列 j（-1 为未锁），
 *   违背锁定的摆法无效。整张摆法权重 = 各点权重之积。
 *
 * 精确计算：
 *   - 反向后缀 DP  dp[i][mask]：藏点 i..n-1 在「mask 中遗物已被占用」时，
 *     所有合法后缀摆法的权重和（BigInt）；cnt[i][mask] 为对应摆法件数。
 *   - 正向前缀 DP fwd[i][mask]：藏点 0..i-1 恰占用 mask 时的前缀权重和；
 *     边缘分子 numer[i][j] = Σ_mask fwd[i][mask]·w[i][j]·dp[i+1][mask|bit]。
 *   - 概率 = numer[i][j] / total，用欧几里得 gcd 约分。
 *   - 票号反查：有效摆法按「藏点输入顺序逐位比较遗物编号数值」排序，
 *     第 k 个摆法占据半开区间 [start, start + W)，W 为其权重；
 *     沿字典序票块树用 dp/cnt 分层下钻，O(n^2) 得到摆法、区间与序号。
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RelicEngine = factory();
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var MAX_CACHES = 16;

  /* ---------------- 基础工具 ---------------- */

  function bigIntId(v) {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || !Number.isInteger(v)) {
        throw new EngineError('遗物编号必须是整数，收到：' + String(v));
      }
      return BigInt(v);
    }
    if (typeof v === 'string') {
      var s = v.trim().replace(/[,\s_]/g, '');
      if (!/^[+-]?[0-9]+$/.test(s)) {
        throw new EngineError('遗物编号必须是整数，收到：' + String(v));
      }
      return BigInt(s);
    }
    throw new EngineError('遗物编号必须是整数，收到：' + String(v));
  }

  function parseWeight(v, label) {
    if (typeof v === 'bigint') {
      if (v < 0n) throw new EngineError(label + ' 权重不能为负数');
      return v;
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || !Number.isInteger(v) || v < 0) {
        throw new EngineError(label + ' 权重必须是非负整数，收到：' + String(v));
      }
      return BigInt(v);
    }
    if (typeof v === 'string') {
      var s = v.trim().replace(/[,，\s_]/g, '');
      if (s === '') throw new EngineError(label + ' 权重不能为空');
      if (!/^\+?[0-9]+$/.test(s)) {
        throw new EngineError(label + ' 权重必须是非负整数，收到：' + String(v));
      }
      return BigInt(s);
    }
    throw new EngineError(label + ' 权重必须是非负整数');
  }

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

  function popcount(x) {
    var c = 0;
    while (x) { x &= x - 1; c++; }
    return c;
  }

  function EngineError(message, details) {
    this.name = 'EngineError';
    this.message = message;
    this.details = details || null;
    if (Error.captureStackTrace) Error.captureStackTrace(this, EngineError);
  }
  EngineError.prototype = Object.create(Error.prototype);
  EngineError.prototype.constructor = EngineError;

  function decimalString(t) {
    return typeof t === 'bigint' ? t.toString() : String(t);
  }

  /**
   * 解析并校验导入的原始 JSON（samples/relic-cache-odds.json 同构）。
   * 返回规范化 Problem；任何结构问题抛 EngineError（message 可直接展示）。
   */
  function normalizeRaw(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new EngineError('JSON 顶层必须是对象，包含 caches / relics / weights 字段');
    }
    var cacheNames = raw.caches;
    var relicsRaw = raw.relics;
    var weightsRaw = raw.weights;
    var locksRaw = raw.locks || [];

    if (!Array.isArray(cacheNames) || cacheNames.length === 0) {
      throw new EngineError('caches 必须是非空数组（藏点名称，按输入顺序排列）');
    }
    if (cacheNames.length > MAX_CACHES) {
      throw new EngineError('最多支持 ' + MAX_CACHES + ' 个藏点，当前 ' + cacheNames.length + ' 个');
    }
    var n = cacheNames.length;
    cacheNames = cacheNames.map(function (c, i) {
      if (typeof c !== 'string' || c.trim() === '') {
        throw new EngineError('caches[' + i + '] 必须是非空字符串（藏点名称）');
      }
      return c;
    });
    var nameSeen = new Map();
    cacheNames.forEach(function (name, i) {
      if (nameSeen.has(name)) {
        throw new EngineError('藏点名称重复：「' + name + '」（第 ' + (nameSeen.get(name) + 1) + ' 个与第 ' + (i + 1) + ' 个），锁定引用会歧义');
      }
      nameSeen.set(name, i);
    });

    if (!Array.isArray(relicsRaw) || relicsRaw.length !== n) {
      throw new EngineError('relics 必须是与 caches 等量（' + n + ' 件）的遗物编号数组');
    }
    var relicIds = relicsRaw.map(function (r, j) {
      try { return bigIntId(r); } catch (e) {
        throw new EngineError('relics[' + j + ']：' + e.message);
      }
    });
    var idSeen = new Map();
    relicIds.forEach(function (id, j) {
      var key = id.toString();
      if (idSeen.has(key)) {
        throw new EngineError('遗物编号重复：#' + key + '（列 ' + (idSeen.get(key) + 1) + ' 与列 ' + (j + 1) + '）；同一件遗物只能出现一次');
      }
      idSeen.set(key, j);
    });

    if (!Array.isArray(weightsRaw) || weightsRaw.length !== n) {
      throw new EngineError('weights 必须是 ' + n + '×' + n + ' 矩阵：行数等于藏点数');
    }
    var w = new Array(n);
    for (var i = 0; i < n; i++) {
      var row = weightsRaw[i];
      if (!Array.isArray(row) || row.length !== n) {
        throw new EngineError('weights[' + i + ']（藏点「' + cacheNames[i] + '」）必须是长度 ' + n + ' 的权重行');
      }
      w[i] = new Array(n);
      for (var j = 0; j < n; j++) {
        w[i][j] = parseWeight(row[j], 'weights[' + i + '][' + j + ']（藏点「' + cacheNames[i] + '」× 遗物 #' + relicIds[j].toString() + '）');
      }
    }

    if (!Array.isArray(locksRaw)) {
      throw new EngineError('locks 必须是数组（没有锁定时为 [] 或省略）');
    }
    var lockByCache = new Array(n).fill(-1);
    locksRaw.forEach(function (lk, k) {
      if (lk === null || typeof lk !== 'object') {
        throw new EngineError('locks[' + k + '] 必须是 {"cache": 藏点名, "relic": 遗物编号} 对象');
      }
      var ci = nameSeen.get(lk.cache);
      if (ci === undefined) {
        throw new EngineError('locks[' + k + '] 引用了不存在的藏点：' + String(lk.cache));
      }
      var lid;
      try { lid = bigIntId(lk.relic); } catch (e) {
        throw new EngineError('locks[' + k + '] 的 relic：' + e.message);
      }
      var rj = idSeen.get(lid.toString());
      if (rj === undefined) {
        throw new EngineError('locks[' + k + ']（藏点「' + cacheNames[ci] + '」）引用了不存在的遗物编号：#' + lid.toString());
      }
      if (lockByCache[ci] !== -1 && lockByCache[ci] !== rj) {
        throw new EngineError('藏点「' + cacheNames[ci] + '」存在两条互相冲突的锁定：#' + relicIds[lockByCache[ci]].toString() + ' 与 #' + lid.toString());
      }
      lockByCache[ci] = rj;
    });

    return {
      n: n,
      cacheNames: cacheNames,
      relicIds: relicIds,           // BigInt，顺序 = relics 数组（矩阵列序）
      relicIdRaw: relicsRaw.slice(),
      w: w,
      lockByCache: lockByCache
    };
  }

  /* ---------------- 求解 ---------------- */

  /**
   * 对规范化 Problem 做精确核算。返回 Ledger。
   * ledger.ok === false 时 total 为 0n 且 reason 给出中文无解原因；
   * 此时 margins 仍按全 0 给出结构，但 UI 应清空概率与票号结果。
   */
  function solve(problem) {
    var n = problem.n;
    var cacheNames = problem.cacheNames;
    var relicIds = problem.relicIds;
    var w = problem.w;
    var lockByCache = problem.lockByCache.slice();
    var S = 1 << n;

    // 每个藏点在「锁定 + 正权重」下的候选遗物列（未考虑占用）。
    var allowed = new Array(n);
    var allowedMask = new Array(n);
    for (var i = 0; i < n; i++) {
      var js = [];
      var mask = 0;
      if (lockByCache[i] !== -1) {
        var fj = lockByCache[i];
        if (w[i][fj] > 0n) { js.push(fj); mask |= 1 << fj; }
      } else {
        for (var j = 0; j < n; j++) {
          if (w[i][j] > 0n) { js.push(j); mask |= 1 << j; }
        }
      }
      allowed[i] = js;
      allowedMask[i] = mask;
    }

    // 反向后缀 DP：dpLayers[i][mask] / cntLayers[i][mask]。
    var dpLayers = new Array(n + 1);
    var cntLayers = new Array(n + 1);
    var dpBase = new Array(S);
    var cntBase = new Array(S);
    for (var m0 = 0; m0 < S; m0++) { dpBase[m0] = 1n; cntBase[m0] = 1n; }
    dpLayers[n] = dpBase;
    cntLayers[n] = cntBase;

    var dpNext = dpBase;
    var cntNext = cntBase;
    for (var ii = n - 1; ii >= 0; ii--) {
      var dpCur = new Array(S).fill(0n);
      var cntCur = new Array(S).fill(0n);
      var fixedJ = lockByCache[ii];
      for (var mask = 0; mask < S; mask++) {
        var sumW = 0n;
        var sumC = 0n;
        if (fixedJ !== -1) {
          if (!(mask & (1 << fixedJ)) && w[ii][fixedJ] > 0n) {
            var nm1 = mask | (1 << fixedJ);
            sumW += w[ii][fixedJ] * dpNext[nm1];
            sumC += cntNext[nm1];
          }
        } else {
          var cand = allowed[ii];
          for (var k = 0; k < cand.length; k++) {
            var jj = cand[k];
            if (mask & (1 << jj)) continue;
            var nm = mask | (1 << jj);
            sumW += w[ii][jj] * dpNext[nm];
            sumC += cntNext[nm];
          }
        }
        dpCur[mask] = sumW;
        cntCur[mask] = sumC;
      }
      dpLayers[ii] = dpCur;
      cntLayers[ii] = cntCur;
      dpNext = dpCur;
      cntNext = cntCur;
    }

    var total = dpLayers[0][0];
    var placementCount = cntLayers[0][0];

    // 遗物按编号数值升序的列序（票号字典序）。
    var idOrder = [];
    for (var t = 0; t < n; t++) idOrder.push(t);
    idOrder.sort(function ( a, b) {
      if (relicIds[a] < relicIds[b]) return -1;
      if (relicIds[a] > relicIds[b]) return 1;
      return 0;
    });

    var ledger = {
      ok: total > 0n,
      n: n,
      cacheNames: cacheNames,
      relicIds: relicIds,
      idOrder: idOrder,
      w: w,
      lockByCache: lockByCache,
      total: total,
      placementCount: placementCount,
      numerator: null,
      margins: [],
      reason: null,
      _dp: dpLayers,
      _cnt: cntLayers,
      _allowed: allowed
    };

    if (total === 0n) {
      ledger.reason = diagnoseReason(ledger, allowed, allowedMask);
      ledger.margins = buildZeroMargins(ledger);
      ledger.lookup = function () { return noSolutionLookup(ledger); };
      return ledger;
    }

    // 正向前缀 DP + 边缘分子。
    var numer = new Array(n);
    for (var a = 0; a < n; a++) numer[a] = new Array(n).fill(0n);
    var fwd = new Array(S).fill(0n);
    fwd[0] = 1n;
    for (var i = 0; i < n; i++) {
      var fwdNext = new Array(S).fill(0n);
      var candI = allowed[i];
      for (var mask2 = 0; mask2 < S; mask2++) {
        var F = fwd[mask2];
        if (F === 0n) continue;
        for (var k2 = 0; k2 < candI.length; k2++) {
          var j2 = candI[k2];
          var bit2 = 1 << j2;
          if (mask2 & bit2) continue;
          var nm2 = mask2 | bit2;
          var wj = w[i][j2];
          fwdNext[nm2] += F * wj;
          numer[i][j2] += F * wj * dpLayers[i + 1][nm2];
        }
      }
      fwd = fwdNext;
    }
    ledger.numerator = numer;
    ledger.margins = buildMargins(ledger, numer);
    ledger.lookup = function (ticket) { return lookupTicket(ledger, ticket); };
    return ledger;
  }

  function buildZeroMargins(ledger) {
    var rows = [];
    for (var i = 0; i < ledger.n; i++) {
      var row = [];
      for (var j = 0; j < ledger.n; j++) {
        row.push({ cacheIndex: i, relicIndex: j, relicId: ledger.relicIds[j].toString(), numerator: '0', num: '0', den: '1', text: '0' });
      }
      rows.push(row);
    }
    return rows;
  }

  function buildMargins(ledger, numer) {
    var rows = [];
    var T = ledger.total;
    for (var i = 0; i < ledger.n; i++) {
      var row = [];
      for (var j = 0; j < ledger.n; j++) {
        var num = numer[i][j];
        var g = gcdBig(num, T);
        var rn = num / g;
        var rd = T / g;
        var text;
        if (num === 0n) text = '0';
        else if (rn === rd) text = '1';
        else text = rn.toString() + '/' + rd.toString();
        row.push({
          cacheIndex: i,
          relicIndex: j,
          relicId: ledger.relicIds[j].toString(),
          numerator: num.toString(),
          num: rn.toString(),
          den: rd.toString(),
          text: text
        });
      }
      rows.push(row);
    }
    return rows;
  }

  /** 无解原因诊断：候选为空 / 锁定冲突 / Hall 子集短缺（n≤16 直接枚举藏点子集）。 */
  function diagnoseReason(ledger, allowed, allowedMask) {
    var n = ledger.n;
    // 1) 某藏点没有任何正权重且符合锁定的候选。
    for (var i = 0; i < n; i++) {
      if (allowed[i].length === 0) {
        var lk = ledger.lockByCache[i];
        if (lk !== -1) {
          return '藏点「' + ledger.cacheNames[i] + '」被锁定到遗物 #' + ledger.relicIds[lk].toString() +
            '，但该配对权重为 0（或该行无正权重）；零权重摆法无效，因此全局无解。';
        }
        return '藏点「' + ledger.cacheNames[i] + '」这一行没有任何正权重遗物（权重全为 0），每个藏点都必须放一件，因此无解。';
      }
    }
    // 2) 同一遗物被两个藏点锁定。
    var users = new Map();
    for (var i2 = 0; i2 < n; i2++) {
      var l = ledger.lockByCache[i2];
      if (l === -1) continue;
      var key = l.toString();
      if (users.has(key)) {
        return '遗物 #' + ledger.relicIds[l].toString() + ' 被同时锁定给藏点「' +
          ledger.cacheNames[users.get(key)] + '」和「' + ledger.cacheNames[i2] +
          '」；同一件遗物只能出现一次，锁定摆法互相冲突，无解。';
      }
      users.set(key, i2);
    }
    // 3) Hall：枚举藏点子集，找可选遗物并集小于藏点数的子集（AP5 型冲突）。
    var best = null;
    var S = 1 << n;
    for (var cm = 1; cm < S; cm++) {
      var union = 0;
      var names = [];
      var cnt = 0;
      for (var ci = 0; ci < n; ci++) {
        if (cm & (1 << ci)) {
          cnt++;
          union |= allowedMask[ci];
          names.push(ledger.cacheNames[ci]);
        }
      }
      if (popcount(union) < cnt) {
        var ids = [];
        for (var rj = 0; rj < n; rj++) {
          if (union & (1 << rj)) ids.push('#' + ledger.relicIds[rj].toString());
        }
        var msg = '藏点「' + names.join('、') + '」共 ' + cnt + ' 个，但它们各自有正权重且符合锁定的遗物合计只有 ' +
          popcount(union) + ' 件（' + ids.join('、') + '）；' + cnt +
          ' 个藏点要各放一件且遗物不得重复，必然冲突，当前配置全局无解。';
        if (!best || cnt > best.cnt) best = { cnt: cnt, msg: msg };
      }
    }
    if (best) return best.msg;
    return '当前权重与锁定约束下不存在合法摆法（总权重为 0）。请检查零权重格子与锁定设置。';
  }

  function noSolutionLookup(ledger) {
    return {
      found: false,
      state: 'no-solution',
      message: '当前配置无解，票号簿不存在，票号与摆法结果已清空。调整权重或解锁后可再次查验。',
      reason: ledger.reason
    };
  }

  /**
   * 十进制票号反查。ticket 可为 bigint 或十进制字符串（允许逗号/空格分组）。
   * 成功返回 {found:true, ticket, ordinal, start, end, weight, offset,
   *          intervalText, assignments:[{cacheIndex,cacheName,relicIndex,relicId,weight}]}
   * 越界返回 {found:false, state:'out-of-range', ...合法范围文本}。
   */
  function lookupTicket(ledger, ticket) {
    if (!ledger.ok) return noSolutionLookup(ledger);
    var t;
    if (typeof ticket === 'bigint') {
      t = ticket;
    } else {
      var s = String(ticket).trim().replace(/[,，\s_]/g, '');
      if (s === '') {
        return { found: false, state: 'empty', message: '请输入十进制票号（非负整数）。' };
      }
      if (!/^[0-9]+$/.test(s)) {
        return { found: false, state: 'invalid', message: '票号必须是十进制非负整数，收到：' + String(ticket) };
      }
      t = BigInt(s);
    }
    var T = ledger.total;
    if (t < 0n || t >= T) {
      return {
        found: false,
        state: 'out-of-range',
        ticket: t.toString(),
        total: T.toString(),
        minTicket: '0',
        maxTicket: (T - 1n).toString(),
        halfOpen: '[0, ' + T.toString() + ')',
        closedRange: '[0, ' + (T - 1n).toString() + ']',
        message: '票号 ' + t.toString() + ' 越界：票号簿总长度（总权重）为 ' + T.toString() +
          '，合法十进制票号为 0 ≤ t < ' + T.toString() + '（整数闭区间 [0, ' + (T - 1n).toString() + ']，半开区间 [0, ' + T.toString() + ')）。未返回任何摆法。'
      };
    }

    var n = ledger.n;
    var dp = ledger._dp;
    var cnt = ledger._cnt;
    var idOrder = ledger.idOrder;
    var lockByCache = ledger.lockByCache;

    var usedMask = 0;
    var prefixW = 1n;
    var start = 0n;          // 当前前缀块在全局票号轴上的起点（累加跳过块长度）
    var ordinal = 0n;        // 累加跳过块中的摆法件数
    var local = t;           // 当前前缀块内的相对票号
    var assignments = new Array(n);

    for (var i = 0; i < n; i++) {
      var chosen = -1;
      for (var oi = 0; oi < idOrder.length; oi++) {
        var j = idOrder[oi];
        if (usedMask & (1 << j)) continue;
        if (lockByCache[i] !== -1 && lockByCache[i] !== j) continue;
        var wj = ledger.w[i][j];
        if (wj === 0n) continue;
        var nm = usedMask | (1 << j);
        var blockW = prefixW * wj * dp[i + 1][nm];
        var blockC = cnt[i + 1][nm];
        if (local < blockW) {
          chosen = j;
          break;
        }
        local -= blockW;
        start += blockW;
        ordinal += blockC;
      }
      if (chosen === -1) {
        // 理论上不会发生（t<T 且 total 由同一 DP 给出），保守报错。
        return { found: false, state: 'internal', message: '票号下钻失败：请重新核算后再试。' };
      }
      assignments[i] = {
        cacheIndex: i,
        cacheName: ledger.cacheNames[i],
        relicIndex: chosen,
        relicId: ledger.relicIds[chosen].toString(),
        weight: ledger.w[i][chosen].toString()
      };
      prefixW *= ledger.w[i][chosen];
      usedMask |= 1 << chosen;
    }

    var W = prefixW; // 叶子处即该摆法权重 = 区间长度
    var end = start + W;
    return {
      found: true,
      state: 'ok',
      ticket: t.toString(),
      ordinal: ordinal.toString(),
      start: start.toString(),
      end: end.toString(),
      weight: W.toString(),
      offset: (t - start).toString(),
      intervalText: '[' + start.toString() + ', ' + end.toString() + ')',
      integerTickets: start === end - 1n ? start.toString() : start.toString() + '–' + (end - 1n).toString(),
      assignments: assignments
    };
  }

  /** 把规范化 Problem 序列化为 samples 同构的严格 JSON 文本（BigInt 权重输出为裸十进制整数）。 */
  function serializeProblem(problem) {
    var locks = [];
    for (var i = 0; i < problem.n; i++) {
      if (problem.lockByCache[i] !== -1) {
        locks.push({ cache: problem.cacheNames[i], relic: Number(problem.relicIds[problem.lockByCache[i]].toString()) });
      }
    }
    var relicsOut = problem.relicIdRaw
      ? problem.relicIdRaw.map(function (r) { return typeof r === 'bigint' ? Number(r.toString()) : r; })
      : problem.relicIds.map(function (x) { return Number(x.toString()); });
    var lines = [];
    lines.push('{');
    lines.push('  "caches": ' + JSON.stringify(problem.cacheNames) + ',');
    lines.push('  "relics": ' + JSON.stringify(relicsOut) + ',');
    var rows = problem.w.map(function (row) {
      return '[' + row.map(function (x) { return x.toString(); }).join(',') + ']';
    });
    lines.push('  "weights": [' + rows.map(function (r, idx) { return (idx === 0 ? '' : '\n    ') + r; }).join(',') + '],');
    lines.push('  "locks": ' + JSON.stringify(locks));
    lines.push('}');
    return lines.join('\n') + '\n';
  }

  return {
    MAX_CACHES: MAX_CACHES,
    EngineError: EngineError,
    normalizeRaw: normalizeRaw,
    solve: solve,
    lookupTicket: lookupTicket,
    gcdBig: gcdBig,
    parseWeight: parseWeight,
    bigIntId: bigIntId,
    serializeProblem: serializeProblem,
    decimalString: decimalString
  };
});
