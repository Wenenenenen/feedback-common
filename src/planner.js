/*!
 * archive-dictionary-planner / src/planner.js
 *
 * 压缩词典合包全局选型核心（无依赖，浏览器 <script> 与 Node require 共用）。
 *
 * 模型：
 *   - 词典 d 入选后，合包必须支付其头字节 header[d]（锁定词典即使没有任何页使用也照付）。
 *   - 每页 p 可以存原始字节 raw[p]，或使用一本「已入选且该页有压测值」的词典 d，
 *     采用字节 sizes[p][d]。
 *   - 页内同码量决胜：原始字节优先；词典之间同价取编号更小者。
 *   - 控制条件：数量上限 cap（入选词典数 <= cap，含锁定项）；locked 必须全部入选；
 *     disabled 不得入选且其压测值不可用。
 *   - 目标：min 总字节 = Σ 页采用字节 + Σ 入选词典 header。
 *   - 全局平手决胜：① 总字节最小；② 入选词典数更少；③ 入选编号按升序逐项字典序更小。
 *
 * 规模：词典 n <= 18 => 子集至多 2^18 = 262144；页数 P <= 50000。
 * 直接对每个子集逐页求 min 需要 O(2^n·P·n)，满额约千亿次，无法满足 8 秒预算。
 * 这里用「每页收益分层差分 + 子集和（zeta）变换」把每个子集的页成本一次性算出：
 *   对页 p，令 w_d = max(0, raw - sizes[p][d])，按 w 降序排列 d1..dm，
 *   权重差 Δ_j = w_j - w_{j+1}（w_{m+1}=0），前缀集合 T_j = {d1..dj}，则
 *     max_{d∈S} w_d = Σ_j Δ_j · [S ∩ T_j ≠ ∅]
 *   聚合 term[T] += Δ 后，令 C = 全集 \\ S，有
 *     gain(S) = Σ_T term[T]·[S∩T≠∅] = Σ_T term[T] - Σ_{T⊆C} term[T]
 *   后者正是 term 数组做子集 zeta 变换后的 zeta[C]。
 * 于是全部子集的成本评估为 O(P·n + n·2^n)，再加 O(2^n) 枚举决胜。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ArchivePlanner = factory();
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var HARD_MAX_DICTS = 18;
  var HARD_MAX_PAGES = 50000;
  var BUDGET_MS = 8000;
  var SCHEMA = 'archive-dictionary-plan/v1';

  /* ---------------- 基础工具 ---------------- */

  function isNonNegInt(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && Math.floor(v) === v;
  }

  function toNumericId(v) {
    if (typeof v === 'number') return Number.isSafeInteger(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '' && /^[+-]?\d+$/.test(v.trim())) {
      var n = Number(v.trim());
      return Number.isSafeInteger(n) ? n : null;
    }
    return null;
  }

  /** 编号排序：纯数字编号按数值；混合/字符串按自然序（数字段按数值）。 */
  function compareId(a, b) {
    var na = toNumericId(a);
    var nb = toNumericId(b);
    if (na !== null && nb !== null) return na < nb ? -1 : (na > nb ? 1 : 0);
    return String(a).localeCompare(String(b), 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  }

  function formatInt(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function formatBytes(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    if (n < 1024) return formatInt(Math.round(n)) + ' B';
    var units = ['KiB', 'MiB', 'GiB', 'TiB'];
    var v = n / 1024;
    var u = 0;
    while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
    return v.toFixed(v >= 100 ? 1 : 2) + ' ' + units[u] + '（' + formatInt(Math.round(n)) + ' B）';
  }

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
    return Date.now();
  }

  function popcount32(x) {
    x = x - ((x >> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >> 2) & 0x33333333);
    return (((x + (x >> 4)) & 0x0f0f0f0f) * 0x01010101) >> 24;
  }

  /** 等基数子集之间，按「升序编号逐项」字典序比较；位 i 对应按 id 升序的第 i 本词典。 */
  function lexMaskLess(a, b, n) {
    for (var i = 0; i < n; i++) {
      var ba = (a >> i) & 1;
      var bb = (b >> i) & 1;
      if (ba !== bb) return ba === 1; // 首个差异位：含该（更小）编号的子集胜
    }
    return false;
  }

  /* ---------------- 数据规范化与校验 ---------------- */

  /**
   * 把 samples/archive-dictionaries.json 的原始对象规范化。
   * 返回 { ok:true, problem } 或 { ok:false, errors }。
   * problem.dictionaries 已按 id 升序排列；pages[].sizes 为 Map<词典key, 字节>。
   */
  function normalizeProblem(input) {
    var errors = [];
    var warnings = [];

    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, errors: ['数据必须是 JSON 对象，顶层包含 limit / dictionaries / pages。'], warnings: warnings };
    }
    var dictsInput = input.dictionaries;
    var pagesInput = input.pages;
    if (!Array.isArray(dictsInput)) errors.push('字段 dictionaries 必须是数组。');
    if (!Array.isArray(pagesInput)) errors.push('字段 pages 必须是数组。');
    if (errors.length) return { ok: false, errors: errors, warnings: warnings };

    if (dictsInput.length > HARD_MAX_DICTS) {
      errors.push('词典共 ' + dictsInput.length + ' 本，超过本规划器硬上限 ' + HARD_MAX_DICTS + ' 本。');
    }
    if (pagesInput.length > HARD_MAX_PAGES) {
      errors.push('页面共 ' + pagesInput.length + ' 页，超过本规划器硬上限 ' + HARD_MAX_PAGES + ' 页。');
    }

    var dictList = [];
    var seenDictKeys = Object.create(null);
    for (var i = 0; i < dictsInput.length; i++) {
      var d = dictsInput[i];
      var label = '第 ' + (i + 1) + ' 本词典';
      if (!d || typeof d !== 'object' || Array.isArray(d)) { errors.push(label + '不是对象。'); continue; }
      if (d.id === undefined || d.id === null || (typeof d.id !== 'number' && typeof d.id !== 'string')) {
        errors.push(label + '缺少有效的 id（数字或字符串）。');
        continue;
      }
      var key = String(d.id);
      if (Object.prototype.hasOwnProperty.call(seenDictKeys, key)) errors.push('词典 id 重复：#' + key);
      seenDictKeys[key] = true;
      if (!isNonNegInt(d.header)) errors.push('词典 #' + key + ' 的 header 必须是非负整数（字节）。');
      dictList.push({ id: d.id, key: key, header: isNonNegInt(d.header) ? d.header : 0 });
    }
    dictList.sort(function (a, b) { return compareId(a.id, b.id); });

    var keyToIndex = new Map();
    for (var di = 0; di < dictList.length; di++) keyToIndex.set(dictList[di].key, di);

    var pageList = [];
    var seenPageKeys = Object.create(null);
    for (var pi = 0; pi < pagesInput.length; pi++) {
      var p = pagesInput[pi];
      var plabel = '第 ' + (pi + 1) + ' 页';
      if (!p || typeof p !== 'object' || Array.isArray(p)) { errors.push(plabel + '不是对象。'); continue; }
      if (p.id === undefined || p.id === null || (typeof p.id !== 'number' && typeof p.id !== 'string')) {
        errors.push(plabel + '缺少有效的 id。');
        continue;
      }
      var pkey = String(p.id);
      if (Object.prototype.hasOwnProperty.call(seenPageKeys, pkey)) errors.push('页面 id 重复：#' + pkey);
      seenPageKeys[pkey] = true;
      if (!isNonNegInt(p.raw)) errors.push('页 #' + pkey + ' 的 raw 必须是非负整数（字节）。');

      var sizes = new Map();
      if (p.sizes !== undefined && p.sizes !== null) {
        if (typeof p.sizes !== 'object' || Array.isArray(p.sizes)) {
          errors.push('页 #' + pkey + ' 的 sizes 必须是 {词典id: 压测字节数} 对象。');
        } else {
          var entries = Object.entries(p.sizes);
          for (var ei = 0; ei < entries.length; ei++) {
            var sk = entries[ei][0];
            var sv = entries[ei][1];
            if (!keyToIndex.has(sk)) {
              warnings.push('页 #' + pkey + ' 的 sizes 引用了不存在的词典 #' + sk + '，该测试值已忽略。');
              continue;
            }
            if (!isNonNegInt(sv)) {
              errors.push('页 #' + pkey + ' 中词典 #' + sk + ' 的压测字节数必须是非负整数。');
              continue;
            }
            sizes.set(sk, sv);
          }
        }
      }
      pageList.push({ id: p.id, key: pkey, raw: isNonNegInt(p.raw) ? p.raw : 0, sizes: sizes });
    }

    var initialCap;
    if (input.limit === undefined || input.limit === null) {
      initialCap = dictList.length;
    } else if (isNonNegInt(input.limit)) {
      initialCap = Math.min(input.limit, HARD_MAX_DICTS);
    } else {
      errors.push('字段 limit 必须是非负整数（词典数量上限）。');
      initialCap = dictList.length;
    }

    if (errors.length) return { ok: false, errors: errors, warnings: warnings };

    return {
      ok: true,
      errors: [],
      warnings: warnings,
      problem: {
        limit: initialCap,
        dictionaries: dictList,
        pages: pageList,
        keyToIndex: keyToIndex,
        sourceLimit: input.limit
      }
    };
  }

  /* ---------------- 控制条件解析 ---------------- */

  /**
   * opts:
   *   cap      数量上限（默认 problem.limit）
   *   locked   必须入选的词典 id 列表（原始 id 或字符串 key）
   *   disabled 禁止入选的词典 id 列表
   *   modes    可选：{ [key]: 'on' | 'locked' | 'disabled' }，与上面两者二选一/叠加
   */
  function resolveControls(problem, opts) {
    opts = opts || {};
    var dicts = problem.dictionaries;
    var keyToIndex = problem.keyToIndex;

    var cap = (opts.cap === undefined || opts.cap === null) ? problem.limit : opts.cap;
    if (!isNonNegInt(cap)) cap = problem.limit;
    cap = Math.max(0, Math.min(cap, HARD_MAX_DICTS));

    var lockedKeys = new Set();
    var disabledKeys = new Set();

    function addIdList(list, bucket) {
      if (list === undefined || list === null) return;
      if (!Array.isArray(list)) return;
      for (var i = 0; i < list.length; i++) {
        if (list[i] === undefined || list[i] === null) continue;
        bucket.add(String(list[i]));
      }
    }
    addIdList(opts.locked, lockedKeys);
    addIdList(opts.disabled, disabledKeys);

    if (opts.modes && typeof opts.modes === 'object') {
      Object.keys(opts.modes).forEach(function (k) {
        var m = opts.modes[k];
        if (m === 'locked') lockedKeys.add(String(k));
        else if (m === 'disabled') disabledKeys.add(String(k));
        else if (m === 'on') { /* 显式可用：不进任何集合 */ }
      });
    }

    var reasons = [];
    var unknownLocked = [], unknownDisabled = [];
    lockedKeys.forEach(function (k) { if (!keyToIndex.has(k)) unknownLocked.push(k); });
    disabledKeys.forEach(function (k) { if (!keyToIndex.has(k)) unknownDisabled.push(k); });
    if (unknownLocked.length) reasons.push('锁定了数据中不存在的词典：#' + unknownLocked.join('、#') + '。');
    if (unknownDisabled.length) reasons.push('禁用了数据中不存在的词典：#' + unknownDisabled.join('、#') + '。');

    var conflict = [];
    lockedKeys.forEach(function (k) { if (disabledKeys.has(k) && keyToIndex.has(k)) conflict.push(k); });
    if (conflict.length) {
      reasons.push('词典 #' + conflict.join('、#') + ' 同时被「锁定」和「禁用」：锁定要求它必须入选，禁用要求它不得入选，条件互相矛盾。');
    }

    var lockedKnown = [];
    lockedKeys.forEach(function (k) { if (keyToIndex.has(k)) lockedKnown.push(k); });
    // 按编号升序给出原因，便于阅读
    lockedKnown.sort(function (a, b) { return compareId(dicts[keyToIndex.get(a)].id, dicts[keyToIndex.get(b)].id); });
    if (lockedKnown.length > cap) {
      reasons.push('已锁定 ' + lockedKnown.length + ' 本词典（#' + lockedKnown.join('、#') +
        '），但词典数量上限为 ' + cap + ' 本；锁定词典必须全部进入合包，至少需要 ' + lockedKnown.length +
        ' 个名额。请调大数量上限，或取消部分词典的锁定。');
    }

    var lockedMask = 0, disabledMask = 0;
    lockedKeys.forEach(function (k) { if (keyToIndex.has(k)) lockedMask |= 1 << keyToIndex.get(k); });
    disabledKeys.forEach(function (k) { if (keyToIndex.has(k)) disabledMask |= 1 << keyToIndex.get(k); });

    return {
      cap: cap,
      lockedKeys: Array.from(lockedKeys),
      disabledKeys: Array.from(disabledKeys),
      lockedKnownKeys: lockedKnown,
      lockedMask: lockedMask,
      disabledMask: disabledMask,
      reasons: reasons
    };
  }

  /* ---------------- 单页归属（含页内决胜） ---------------- */

  /**
   * 轻量选胜：不构造展示数组。selectedDicts 必须按 id 升序。
   * 规则实现：初始胜者为原始字节（同价优先）；词典按编号升序遍历，
   * 仅在「严格更省」时替换 —— 于是同价时 raw 保留、词典保留最先到达（小编号）者。
   */
  function pickWinner(page, selectedDicts) {
    var bestCost = page.raw;
    var bestMode = 'raw';
    var bestKey = null;
    var bestId = null;
    for (var i = 0; i < selectedDicts.length; i++) {
      var d = selectedDicts[i];
      var size = page.sizes.get(d.key);
      if (size === undefined) continue; // 已选但该页未压测 => 不可用
      if (size < bestCost) {
        bestCost = size;
        bestMode = 'dict';
        bestKey = d.key;
        bestId = d.id;
      }
    }
    return { mode: bestMode, dictKey: bestKey, dictId: bestId, cost: bestCost };
  }

  /**
   * 给定一页与「已选词典」（按 id 升序的对象数组，每项含 key/id），
   * 按规则决定归属，并返回含全部候选对比行的详情（供查询面板展示）。
   */
  function assignPage(page, selectedDicts) {
    var winner = pickWinner(page, selectedDicts);

    // 展示用候选行：价格升序，同价 raw 在前、词典按编号升序。
    var rows = [{
      store: 'raw', dictKey: null, dictionaryId: null, bytes: page.raw,
      chosen: winner.mode === 'raw', tieWithWinner: winner.mode === 'raw' && page.raw === winner.cost
    }];
    for (var i = 0; i < selectedDicts.length; i++) {
      var d = selectedDicts[i];
      var size = page.sizes.get(d.key);
      if (size === undefined) continue;
      var isWinner = winner.mode === 'dict' && winner.dictKey === d.key;
      rows.push({
        store: 'dictionary', dictKey: d.key, dictionaryId: d.id, bytes: size,
        chosen: isWinner,
        tieWithWinner: !isWinner && size === winner.cost
      });
    }
    rows.sort(function (a, b) {
      if (a.bytes !== b.bytes) return a.bytes - b.bytes;
      if (a.store !== b.store) return a.store === 'raw' ? -1 : 1;
      return compareId(a.dictionaryId, b.dictionaryId);
    });

    return {
      pageId: page.id,
      pageKey: page.key,
      raw: page.raw,
      mode: winner.mode,
      dictId: winner.dictId,
      dictKey: winner.dictKey,
      cost: winner.cost,
      saved: page.raw - winner.cost,
      candidates: rows
    };
  }

  /* ---------------- 主求解（快速精确枚举） ---------------- */

  function solve(problem, opts) {
    var t0 = nowMs();
    var ctx = resolveControls(problem, opts);
    if (ctx.reasons.length) {
      return {
        ok: false,
        infeasible: true,
        reasons: ctx.reasons,
        elapsedMs: nowMs() - t0
      };
    }

    var dicts = problem.dictionaries;
    var pages = problem.pages;
    var keyToIndex = problem.keyToIndex;
    var n = dicts.length;
    var M = 1 << n; // n <= 18
    var full = M - 1;

    // term[prefixMask] 聚合分层差分 Δ；随后原地做子集 zeta 变换。
    var term = new Float64Array(M);
    var totalTerm = 0;
    var rawSum = 0;

    for (var pi = 0; pi < pages.length; pi++) {
      var p = pages[pi];
      rawSum += p.raw;

      var ranked = [];
      p.sizes.forEach(function (size, key) {
        var di = keyToIndex.get(key);
        if (di === undefined) return;
        var w = p.raw - size;
        if (w < 0) w = 0; // 压测值比原字节还大时，原始方案兜底，收益记 0
        ranked.push({ bit: 1 << di, w: w });
      });
      if (!ranked.length) continue;

      // 收益降序；同收益按位（= 编号升序）稳定排列，保证差分确定性。
      ranked.sort(function (a, b) { return (b.w - a.w) || (a.bit - b.bit); });

      var prefix = 0;
      for (var j = 0; j < ranked.length; j++) {
        prefix |= ranked[j].bit;
        var nextW = (j + 1 < ranked.length) ? ranked[j + 1].w : 0;
        var delta = ranked[j].w - nextW;
        if (delta > 0) {
          term[prefix] += delta;
          totalTerm += delta;
        }
      }
    }

    // 子集 zeta：变换后 term[C] = Σ_{T ⊆ C} 原始 term[T]。
    for (var bit = 1; bit < M; bit <<= 1) {
      var step = bit << 1;
      for (var base = 0; base < M; base += step) {
        for (var k = 0; k < bit; k++) {
          term[base + bit + k] += term[base + k];
        }
      }
    }

    // 每个子集的词典头合计。
    var headSum = new Float64Array(M);
    for (var m = 1; m < M; m++) {
      var lb = m & -m;
      var idx = 31 - Math.clz32(lb);
      headSum[m] = headSum[m ^ lb] + dicts[idx].header;
    }

    var bestMask = -1;
    var bestTotal = 0;
    var bestCount = 0;
    var feasibleCount = 0;

    for (var mask = 0; mask < M; mask++) {
      if ((mask & ctx.lockedMask) !== ctx.lockedMask) continue;
      if (mask & ctx.disabledMask) continue;
      var cnt = popcount32(mask);
      if (cnt > ctx.cap) continue;
      feasibleCount++;

      // gain(S) = totalTerm - zeta[complement(S)]
      var gain = totalTerm - term[full ^ mask];
      var total = Math.round(rawSum + headSum[mask] - gain);

      if (bestMask === -1) {
        bestMask = mask; bestTotal = total; bestCount = cnt;
      } else if (total < bestTotal ||
        (total === bestTotal && (cnt < bestCount ||
          (cnt === bestCount && lexMaskLess(mask, bestMask, n))))) {
        bestMask = mask; bestTotal = total; bestCount = cnt;
      }
    }

    // 还原最优方案的逐页归属（严格按页内决胜规则；轻量选胜，详情行按需再算）。
    var selectedDicts = [];
    for (var i = 0; i < n; i++) {
      if (bestMask & (1 << i)) selectedDicts.push(dicts[i]); // 已按 id 升序
    }

    var assignments = new Array(pages.length);
    var usageByKey = new Map();
    var pageBytes = 0;
    var greedyPageBytes = 0; // 仅排除禁用词典、忽略 cap 与头成本时的逐页最优合计
    var enabledDicts = dicts.filter(function (d) {
      return (ctx.disabledMask & (1 << keyToIndex.get(d.key))) === 0;
    });

    for (var pi2 = 0; pi2 < pages.length; pi2++) {
      var w = pickWinner(pages[pi2], selectedDicts);
      assignments[pi2] = w;
      pageBytes += w.cost;
      if (w.mode === 'dict') usageByKey.set(w.dictKey, (usageByKey.get(w.dictKey) || 0) + 1);
      greedyPageBytes += pickWinner(pages[pi2], enabledDicts).cost;
    }

    var headerTotal = 0;
    var selectedOut = selectedDicts.map(function (d) {
      var di = keyToIndex.get(d.key);
      headerTotal += d.header;
      return {
        id: d.id,
        key: d.key,
        header: d.header,
        locked: (ctx.lockedMask & (1 << di)) !== 0,
        usedPages: usageByKey.get(d.key) || 0
      };
    });

    var directTotal = pageBytes + headerTotal;
    var elapsedMs = nowMs() - t0;

    var pageRecords = pages.map(function (p, idx) {
      var a = assignments[idx];
      return {
        id: p.id,
        raw: p.raw,
        store: a.mode === 'raw' ? 'raw' : 'dictionary',
        dictionaryId: a.dictId,
        bytes: a.cost,
        savedBytes: p.raw - a.cost
      };
    });
    pageRecords.sort(function (x, y) { return compareId(x.id, y.id); });

    var selectedIds = selectedOut.map(function (d) { return d.id; });
    var lockedUnused = selectedOut.filter(function (d) { return d.locked && d.usedPages === 0; })
      .map(function (d) { return d.id; });

    var plan = {
      schema: SCHEMA,
      generatedAt: new Date().toISOString(),
      engine: {
        hardMaxDicts: HARD_MAX_DICTS,
        hardMaxPages: HARD_MAX_PAGES,
        budgetMs: BUDGET_MS,
        dictCount: n,
        pageCount: pages.length,
        subsetCount: M,
        feasibleSubsetCount: feasibleCount,
        elapsedMs: Math.round(elapsedMs * 1000) / 1000
      },
      settings: {
        cap: ctx.cap,
        lockedIds: ctx.lockedKnownKeys.map(function (k) {
          return dicts[keyToIndex.get(k)].id;
        }),
        disabledIds: ctx.disabledKeys
          .filter(function (k) { return keyToIndex.has(k); })
          .sort(function (a, b) { return compareId(dicts[keyToIndex.get(a)].id, dicts[keyToIndex.get(b)].id); })
          .map(function (k) { return dicts[keyToIndex.get(k)].id; })
      },
      tieBreakRule: '总字节最小；平手取入选词典数更少；再平手按入选编号升序逐项字典序更小。页内同价：原始字节优先，其次小编号词典。',
      totals: {
        totalBytes: directTotal,
        formulaTotalBytes: bestTotal,
        rawBytesSum: rawSum,
        pageBytes: pageBytes,
        dictionaryHeaderBytes: headerTotal,
        greedyPageBytesIgnoringHeaders: greedyPageBytes,
        savingsVsAllRaw: rawSum - directTotal,
        pageCostPenaltyVsPerPageGreedy: pageBytes - greedyPageBytes
      },
      selectedDictionaryCount: selectedOut.length,
      selectedIds: selectedIds,
      usedDictionaryCount: usageByKey.size,
      lockedUnusedDictionaryIds: lockedUnused,
      selectedDictionaries: selectedOut,
      pages: pageRecords
    };

    return {
      ok: true,
      plan: plan,
      assignments: assignments,
      selectedDicts: selectedDicts,
      elapsedMs: elapsedMs,
      consistencyOk: directTotal === bestTotal,
      warnings: problem.warnings || []
    };
  }

  /** 便捷入口：直接吃原始 JSON。 */
  function solveRaw(rawInput, opts) {
    var norm = normalizeProblem(rawInput);
    if (!norm.ok) return { ok: false, errors: norm.errors, warnings: norm.warnings || [] };
    var res = solve(norm.problem, opts);
    res.normalized = norm.problem;
    res.warnings = norm.warnings || (res.warnings || []);
    return res;
  }

  /* ---------------- 暴力参考（测试差分用） ---------------- */

  /** 对全部可行子集逐页直接求 min，语义与 solve 完全一致但不做加速。 */
  function bruteForceSolve(problem, opts) {
    var ctx = resolveControls(problem, opts);
    if (ctx.reasons.length) return { ok: false, infeasible: true, reasons: ctx.reasons };

    var dicts = problem.dictionaries;
    var pages = problem.pages;
    var keyToIndex = problem.keyToIndex;
    var n = dicts.length;
    var M = 1 << n;
    var rawSum = 0;
    pages.forEach(function (p) { rawSum += p.raw; });

    var best = null;
    for (var mask = 0; mask < M; mask++) {
      if ((mask & ctx.lockedMask) !== ctx.lockedMask) continue;
      if (mask & ctx.disabledMask) continue;
      var cnt = popcount32(mask);
      if (cnt > ctx.cap) continue;

      var selected = [];
      var header = 0;
      for (var i = 0; i < n; i++) {
        if (mask & (1 << i)) { selected.push(dicts[i]); header += dicts[i].header; }
      }
      var pageCost = 0;
      for (var pi = 0; pi < pages.length; pi++) pageCost += assignPage(pages[pi], selected).cost;
      var total = rawSum - pages.reduce(function (s, p) { return s + p.raw; }, 0) + pageCost + header;
      // 上式等价于 pageCost + header（rawSum 仅用于对齐写法）
      total = pageCost + header;

      var ids = selected.map(function (d) { return d.id; });
      var cand = { mask: mask, total: total, count: cnt, ids: ids };
      if (!best || total < best.total ||
        (total === best.total && (cnt < best.count ||
          (cnt === best.count && lexMaskLess(mask, best.mask, n))))) {
        best = cand;
      }
    }
    return { ok: true, best: best };
  }

  /* ---------------- 满额数据生成器（压测/演示） ---------------- */

  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * 生成满额规模数据集：默认 18 本词典、50000 页，确定性种子。
   * 数值量级贴近真实资源包（词典头 KB 级、页字节 KB~百 KB 级）。
   */
  function generateStressDataset(options) {
    options = options || {};
    var nd = Math.min(options.dictionaries || HARD_MAX_DICTS, HARD_MAX_DICTS);
    var np = Math.min(options.pages || HARD_MAX_PAGES, HARD_MAX_PAGES);
    var seed = options.seed || 20261205;
    var rnd = mulberry32(seed);

    var dictionaries = [];
    for (var d = 1; d <= nd; d++) {
      dictionaries.push({ id: d, header: Math.round(1200 + rnd() * 32000) });
    }

    var pages = [];
    for (var p = 1; p <= np; p++) {
      var raw = Math.round(3000 + rnd() * 180000);
      var sizes = {};
      for (var dk = 1; dk <= nd; dk++) {
        // 约 72% 的页对每本词典有压测值；词典质量有差异，制造真实的选型权衡
        if (rnd() < 0.72) {
          var quality = 0.28 + 0.56 * rnd();
          var size = Math.max(1, Math.round(raw * quality));
          // 少量精确同价，触发页内平局规则
          if (rnd() < 0.004) size = raw;
          sizes[String(dk)] = size;
        }
      }
      if (Object.keys(sizes).length === 0) {
        sizes[String(1 + Math.floor(rnd() * nd))] = Math.max(1, Math.round(raw * (0.4 + rnd() * 0.4)));
      }
      pages.push({ id: p, raw: raw, sizes: sizes });
    }
    return { limit: nd, dictionaries: dictionaries, pages: pages, generated: true, seed: seed };
  }

  return {
    HARD_MAX_DICTS: HARD_MAX_DICTS,
    HARD_MAX_PAGES: HARD_MAX_PAGES,
    BUDGET_MS: BUDGET_MS,
    SCHEMA: SCHEMA,
    normalizeProblem: normalizeProblem,
    resolveControls: resolveControls,
    pickWinner: pickWinner,
    assignPage: assignPage,
    solve: solve,
    solveRaw: solveRaw,
    bruteForceSolve: bruteForceSolve,
    generateStressDataset: generateStressDataset,
    compareId: compareId,
    formatInt: formatInt,
    formatBytes: formatBytes,
    lexMaskLess: lexMaskLess
  };
});
