/*
 * break-splice-ledger / engine.js
 * 节目插播窗口编排核对 —— 纯逻辑核心（无 DOM 依赖，浏览器与 Node 共用）。
 *
 * 约定（见 samples/break-splice-plan.json 的 guide 与任务验收点）：
 *  - 统一 90kHz 整数刻度，时间均为整数 tick，范围 [0, 1e12]。
 *  - main / assets[].cuts 是可独立切进/切出的边界（含片尾）。
 *  - 选项区间 [start, end) 左闭右开：必须满足 start <= break.cue < end，
 *    且 start/end 都在 main 切点集合中。
 *  - clips 每项 = [素材编号, 源入点, 源出点, 活动编号]；每选项 1..3 段，
 *    段内半开；每段源入/源出必须落在所属素材的 cuts 上；
 *    各段源时长之和必须等于选项区间长度（广告替换等长节目）。
 *  - 活动编号 0..11（共 12 个）；同一选项内活动不得重复；
 *    所有中选选项消耗的活动集合两两不交（全局活动最多出现一次）。
 *  - 中选选项的节目区间两两不可重叠（半开，端点相接允许）。
 *  - 每个插播点至多选择一个选项；required / 用户必播 / 锁定选项为硬约束。
 *  - 目标：硬约束全部满足下总分最大；同分取「按播出先后排列的选项编号序列」
 *    字典序最小者，序列逐元素按编号数值比较，前缀较短者小。
 */
(function (global) {
  'use strict';

  var BS = {};

  /* ------------------------------------------------------------------ */
  /* 常量                                                               */
  /* ------------------------------------------------------------------ */

  BS.LIMITS = {
    MAX_BREAKS: 120,
    MAX_OPTIONS: 600,
    CAMPAIGN_COUNT: 12,
    MAX_CLIPS_PER_OPTION: 3,
    TICK_MIN: 0,
    TICK_MAX: 1000000000000, // 10^12
    TICK_RATE_HZ: 90000,
    SCORE_MIN: 0,
    SCORE_MAX: 1000000,
    SOLVE_TIME_BUDGET_MS: 8000
  };

  // 校验问题代码 → 中文说明（UI 直接使用）
  BS.CODE_TEXT = {
    PLAN_NOT_OBJECT: '计划根节点必须是 JSON 对象',
    MAIN_MISSING: '缺少 main 节目切点数组',
    MAIN_EMPTY: 'main 节目切点不能为空',
    MAIN_TIME_INVALID: 'main 切点必须是 [0,10^12] 内的整数',
    MAIN_UNORDERED: 'main 切点未严格递增，已按排序后的切点集合核对',
    ASSETS_MISSING: '缺少 assets 素材数组',
    ASSET_ID_DUPLICATE: '素材编号重复',
    ASSET_SHAPE: '素材必须是含 id 与 cuts 的对象',
    ASSET_CUTS_EMPTY: '素材 cuts 切点数组不能为空',
    ASSET_CUT_INVALID: '素材切点必须是 [0,10^12] 内的整数',
    BREAKS_MISSING: '缺少 breaks 插播点数组',
    TOO_MANY_BREAKS: '插播点数量超过上限 120',
    BREAK_ID_MISSING: '插播点缺少 id',
    BREAK_ID_DUPLICATE: '插播点编号重复',
    CUE_INVALID: '插播点 cue 必须是整数',
    CUE_OUT_OF_PROGRAM: '插播点 cue 落在节目首尾切点之外',
    REQUIRED_TYPE: 'required 必须是布尔值',
    OPTIONS_MISSING: '插播点缺少 options 数组',
    TOO_MANY_OPTIONS: '选项总数超过上限 600',
    OPTION_ID_MISSING: '选项缺少 id',
    OPTION_ID_DUPLICATE: '选项编号全局唯一，存在重复编号',
    TIME_INVALID: '区间端点必须是 [0,10^12] 内的整数',
    INTERVAL_EMPTY: '选项区间必须满足 start < end（左闭右开，长度为正）',
    CUE_NOT_CONTAINED: '区间左闭右开，不含本插播点 cue（右端点不属于区间）',
    ENDPOINT_NOT_MAIN_CUT: '区间两端必须对齐 main 节目切点',
    SCORE_INVALID: 'score 必须是 0..1000000 的整数',
    CLIPS_MISSING: '选项缺少 clips 片段数组',
    CLIPS_COUNT: '每个选项最多 3 段且至少 1 段',
    CLIP_SHAPE: '每个 clip 必须是 [素材编号, 源入点, 源出点, 活动编号] 四元数组',
    ASSET_NOT_FOUND: '片段引用的素材编号不存在',
    CLIP_TIME_INVALID: '片段源入/源出点必须是 [0,10^12] 内的整数',
    CLIP_RANGE: '片段段内左闭右开，源入点必须小于源出点',
    CLIP_BOUNDARY_NOT_CUT: '素材各段端点必须落在该素材的可切边界 cuts 上',
    CAMPAIGN_RANGE: '活动编号必须是 0..11 的整数',
    CAMPAIGN_DUPLICATE_IN_OPTION: '同一选项内活动编号重复（活动全局最多出现一次）',
    LENGTH_MISMATCH: '各素材段合成总时长与选项区间长度不相等（广告须替换等长节目）',
    LOCK_OPTION_MISSING: '锁定的选项编号在计划中不存在',
    LOCK_OPTION_INVALID: '锁定的候选本身不合法，不能作为锁定方案',
    LOCK_SAME_BREAK_MULTIPLE: '同一插播点锁定了多个选项',
    SOLVER_INFEASIBLE: '全部候选均合法，但全片约束下不存在满足必播与锁定的编排'
  };

  /* ------------------------------------------------------------------ */
  /* 小工具                                                             */
  /* ------------------------------------------------------------------ */

  function isIntInRange(v, lo, hi) {
    return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
  }

  function idKey(id) {
    return typeof id === 'number' ? 'n:' + id : 's:' + String(id);
  }

  function cmpId(a, b) {
    // 选项编号按数值比较；无法转数值时按码位比较。
    var na = typeof a === 'number' ? a : Number(a);
    var nb = typeof b === 'number' ? b : Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb) && String(a).trim() !== '' && String(b).trim() !== '') {
      return na < nb ? -1 : na > nb ? 1 : 0;
    }
    var sa = String(a), sb = String(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  /** 序列字典序：逐元素 cmpId；当前缀关系时较短者小。 */
  function lexCompare(seqA, seqB) {
    var n = Math.min(seqA.length, seqB.length);
    for (var i = 0; i < n; i++) {
      var c = cmpId(seqA[i], seqB[i]);
      if (c !== 0) return c;
    }
    if (seqA.length !== seqB.length) return seqA.length < seqB.length ? -1 : 1;
    return 0;
  }

  function nowMs() {
    if (typeof globalThis !== 'undefined' && globalThis.performance && typeof globalThis.performance.now === 'function') {
      return globalThis.performance.now();
    }
    return Date.now();
  }

  /** tick（90kHz 整数刻度）→ 可读时间码，如 90000 -> 00:01.000。 */
  function formatTimecode(tick) {
    if (!Number.isFinite(tick)) return '—';
    var ms = tick / (BS.LIMITS.TICK_RATE_HZ / 1000); // 1 tick = 1/90 ms
    var sign = ms < 0 ? '-' : '';
    ms = Math.abs(ms);
    var totalMs = Math.floor(ms + 1e-9);
    var h = Math.floor(totalMs / 3600000);
    var m = Math.floor((totalMs % 3600000) / 60000);
    var s = Math.floor((totalMs % 60000) / 1000);
    var milli = totalMs % 1000;
    function p2(x) { return (x < 10 ? '0' : '') + x; }
    function p3(x) { return (x < 10 ? '00' : x < 100 ? '0' : '') + x; }
    return sign + (h > 0 ? p2(h) + ':' : '') + p2(m) + ':' + p2(s) + '.' + p3(milli);
  }

  function formatTick(tick) {
    if (!Number.isFinite(tick)) return '—';
    return String(tick) + ' tick（' + formatTimecode(tick) + '）';
  }

  BS.formatTick = formatTick;
  BS.formatTimecode = formatTimecode;
  BS.cmpOptionId = cmpId;
  BS.lexCompare = lexCompare;

  /* ------------------------------------------------------------------ */
  /* 校验 / 规范化                                                       */
  /* ------------------------------------------------------------------ */

  function issue(level, code, extra) {
    var it = { level: level, code: code, text: BS.CODE_TEXT[code] || code };
    if (extra) Object.keys(extra).forEach(function (k) { it[k] = extra[k]; });
    return it;
  }

  /**
   * 校验并规范化导入的计划。永不抛异常（畸形输入转为 plan 级错误）。
   * 返回 Validation 对象：
   *  { ok, errors[], warnings[], mainRaw, mainCuts(sorted), mainSet,
   *    assets:[{id,key,raw,cuts(sorted),cutSet,byKey}], assetByKey:Map,
   *    breaks:[NormalizedBreak], optionById:Map(key->NormalizedOption),
   *    optionCount, breakCount }
   */
  function validatePlan(raw) {
    var errors = [];
    var warnings = [];

    function err(code, extra) { errors.push(issue('error', code, extra)); }
    function warn(code, extra) { warnings.push(issue('warning', code, extra)); }

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      err('PLAN_NOT_OBJECT');
      return {
        ok: false, errors: errors, warnings: warnings,
        mainRaw: [], mainCuts: [], mainSet: new Set(),
        assets: [], assetByKey: new Map(), breaks: [], optionById: new Map(),
        breakCount: 0, optionCount: 0
      };
    }

    /* ---- main ---- */
    var mainRaw = Array.isArray(raw.main) ? raw.main : null;
    if (mainRaw === null) err('MAIN_MISSING');
    else if (mainRaw.length === 0) err('MAIN_EMPTY');

    var mainCuts = [];
    if (mainRaw) {
      for (var i = 0; i < mainRaw.length; i++) {
        var t = mainRaw[i];
        if (!isIntInRange(t, BS.LIMITS.TICK_MIN, BS.LIMITS.TICK_MAX)) {
          err('MAIN_TIME_INVALID', { index: i, value: t });
        } else {
          mainCuts.push(t);
        }
      }
      var sorted = mainCuts.slice().sort(function (a, b) { return a - b; });
      for (var k = 1; k < sorted.length; k++) {
        if (sorted[k] <= sorted[k - 1]) { warn('MAIN_UNORDERED'); break; }
      }
      mainCuts = sorted;
    }
    var mainSet = new Set(mainCuts);
    var programStart = mainCuts.length ? mainCuts[0] : null;
    var programEnd = mainCuts.length ? mainCuts[mainCuts.length - 1] : null;

    /* ---- assets ---- */
    var assetsRaw = Array.isArray(raw.assets) ? raw.assets : null;
    if (assetsRaw === null) err('ASSETS_MISSING');
    var assets = [];
    var assetByKey = new Map();
    var seenAsset = new Set();
    if (assetsRaw) {
      for (var ai = 0; ai < assetsRaw.length; ai++) {
        var ar = assetsRaw[ai];
        if (ar === null || typeof ar !== 'object' || Array.isArray(ar) || ar.id === undefined || ar.id === null) {
          err('ASSET_SHAPE', { assetIndex: ai });
          continue;
        }
        var akey = idKey(ar.id);
        if (seenAsset.has(akey)) err('ASSET_ID_DUPLICATE', { assetId: ar.id });
        seenAsset.add(akey);

        var cutsRaw = Array.isArray(ar.cuts) ? ar.cuts : null;
        if (cutsRaw === null) { err('ASSET_CUTS_EMPTY', { assetId: ar.id }); continue; }
        if (cutsRaw.length === 0) err('ASSET_CUTS_EMPTY', { assetId: ar.id });
        var cuts = [];
        for (var ci = 0; ci < cutsRaw.length; ci++) {
          var ct = cutsRaw[ci];
          if (!isIntInRange(ct, BS.LIMITS.TICK_MIN, BS.LIMITS.TICK_MAX)) {
            err('ASSET_CUT_INVALID', { assetId: ar.id, index: ci, value: ct });
          } else cuts.push(ct);
        }
        cuts.sort(function (a, b) { return a - b; });
        var cutSet = new Set(cuts);
        var asset = { id: ar.id, key: akey, cuts: cuts, cutSet: cutSet, raw: ar };
        assets.push(asset);
        assetByKey.set(akey, asset);
      }
    }

    /* ---- breaks ---- */
    var breaksRaw = Array.isArray(raw.breaks) ? raw.breaks : null;
    if (breaksRaw === null) err('BREAKS_MISSING');
    if (breaksRaw && breaksRaw.length > BS.LIMITS.MAX_BREAKS) {
      err('TOO_MANY_BREAKS', { count: breaksRaw.length, limit: BS.LIMITS.MAX_BREAKS });
    }

    var breaks = [];
    var optionById = new Map();
    var seenBreak = new Set();
    var optionCount = 0;
    var seenOptionId = new Set();

    if (breaksRaw) {
      for (var bi = 0; bi < breaksRaw.length; bi++) {
        var br0 = breaksRaw[bi];
        var bIssues = [];
        if (br0 === null || typeof br0 !== 'object' || Array.isArray(br0)) {
          err('BREAK_ID_MISSING', { breakIndex: bi });
          continue;
        }
        if (br0.id === undefined || br0.id === null) {
          err('BREAK_ID_MISSING', { breakIndex: bi });
          continue;
        }
        var bkey = idKey(br0.id);
        if (seenBreak.has(bkey)) err('BREAK_ID_DUPLICATE', { breakId: br0.id });
        seenBreak.add(bkey);

        var cue = br0.cue;
        var cueOk = isIntInRange(cue, BS.LIMITS.TICK_MIN, BS.LIMITS.TICK_MAX);
        if (!cueOk) err('CUE_INVALID', { breakId: br0.id, value: cue });
        else if (programStart !== null && (cue < programStart || cue > programEnd)) {
          err('CUE_OUT_OF_PROGRAM', { breakId: br0.id, cue: cue, programStart: programStart, programEnd: programEnd });
        }

        var required = false;
        if (br0.required !== undefined) {
          if (typeof br0.required !== 'boolean') {
            err('REQUIRED_TYPE', { breakId: br0.id, value: br0.required });
          } else required = br0.required;
        }

        var optsRaw = Array.isArray(br0.options) ? br0.options : null;
        if (optsRaw === null) err('OPTIONS_MISSING', { breakId: br0.id });
        var options = [];

        if (optsRaw) {
          optionCount += optsRaw.length;
          for (var oi = 0; oi < optsRaw.length; oi++) {
            var op0 = optsRaw[oi];
            var oIssues = [];
            function oerr(code, extra) {
              var it = issue('error', code, Object.assign({ breakId: br0.id, optionIndex: oi }, extra || {}));
              oIssues.push(it); errors.push(it);
            }
            if (op0 === null || typeof op0 !== 'object' || Array.isArray(op0)) {
              oerr('OPTION_ID_MISSING');
              continue;
            }
            if (op0.id === undefined || op0.id === null) {
              oerr('OPTION_ID_MISSING');
              continue;
            }
            var okey = idKey(op0.id);
            var dupOption = seenOptionId.has(okey);
            if (dupOption) oerr('OPTION_ID_DUPLICATE', { optionId: op0.id });
            seenOptionId.add(okey);

            var start = op0.start, end = op0.end;
            var seOk = isIntInRange(start, BS.LIMITS.TICK_MIN, BS.LIMITS.TICK_MAX) &&
                       isIntInRange(end, BS.LIMITS.TICK_MIN, BS.LIMITS.TICK_MAX);
            if (!seOk) {
              oerr('TIME_INVALID', { optionId: op0.id, start: start, end: end });
            } else {
              if (!(start < end)) oerr('INTERVAL_EMPTY', { optionId: op0.id, start: start, end: end });
              if (cueOk && !(start <= cue && cue < end)) {
                oerr('CUE_NOT_CONTAINED', { optionId: op0.id, start: start, end: end, cue: cue });
              }
              var missEnds = [];
              if (!mainSet.has(start)) missEnds.push('start=' + start);
              if (!mainSet.has(end)) missEnds.push('end=' + end);
              if (missEnds.length) {
                oerr('ENDPOINT_NOT_MAIN_CUT', { optionId: op0.id, optionIdText: String(op0.id), missing: missEnds.join(', '), start: start, end: end });
              }
            }

            var score = op0.score;
            if (!isIntInRange(score, BS.LIMITS.SCORE_MIN, BS.LIMITS.SCORE_MAX)) {
              oerr('SCORE_INVALID', { optionId: op0.id, value: score });
            }

            /* clips */
            var clipsRaw = Array.isArray(op0.clips) ? op0.clips : null;
            var clips = [];
            if (clipsRaw === null) {
              oerr('CLIPS_MISSING', { optionId: op0.id });
            } else {
              if (clipsRaw.length < 1 || clipsRaw.length > BS.LIMITS.MAX_CLIPS_PER_OPTION) {
                oerr('CLIPS_COUNT', { optionId: op0.id, count: clipsRaw.length });
              }
              var campSeen = new Map(); // campaign -> clipIndex
              var clipLength = 0;
              var clipLengthOk = true;
              for (var ci2 = 0; ci2 < clipsRaw.length; ci2++) {
                var cl = clipsRaw[ci2];
                if (!Array.isArray(cl) || cl.length !== 4) {
                  oerr('CLIP_SHAPE', { optionId: op0.id, clipIndex: ci2, value: cl });
                  continue;
                }
                var assetRef = cl[0], sIn = cl[1], sOut = cl[2], camp = cl[3];
                var asset = assetByKey.get(idKey(assetRef));
                if (!asset) {
                  oerr('ASSET_NOT_FOUND', { optionId: op0.id, clipIndex: ci2, assetId: assetRef });
                }
                if (!isIntInRange(sIn, BS.LIMITS.TICK_MIN, BS.LIMITS.TICK_MAX) ||
                    !isIntInRange(sOut, BS.LIMITS.TICK_MIN, BS.LIMITS.TICK_MAX)) {
                  oerr('CLIP_TIME_INVALID', { optionId: op0.id, clipIndex: ci2, sourceIn: sIn, sourceOut: sOut });
                  clipLengthOk = false;
                } else {
                  if (!(sIn < sOut)) {
                    oerr('CLIP_RANGE', { optionId: op0.id, clipIndex: ci2, sourceIn: sIn, sourceOut: sOut });
                    clipLengthOk = false;
                  } else {
                    clipLength += sOut - sIn;
                  }
                  if (asset && !(asset.cutSet.has(sIn) && asset.cutSet.has(sOut))) {
                    oerr('CLIP_BOUNDARY_NOT_CUT', {
                      optionId: op0.id, clipIndex: ci2, assetId: assetRef, sourceIn: sIn, sourceOut: sOut,
                      cuts: asset.cuts.slice(0, 20)
                    });
                  }
                }
                if (!isIntInRange(camp, 0, BS.LIMITS.CAMPAIGN_COUNT - 1)) {
                  oerr('CAMPAIGN_RANGE', { optionId: op0.id, clipIndex: ci2, campaign: camp });
                } else {
                  if (campSeen.has(camp)) {
                    oerr('CAMPAIGN_DUPLICATE_IN_OPTION', {
                      optionId: op0.id, campaign: camp,
                      clipIndexes: [campSeen.get(camp), ci2]
                    });
                  } else {
                    campSeen.set(camp, ci2);
                  }
                }
                clips.push({
                  clipIndex: ci2, assetId: assetRef, assetKey: idKey(assetRef),
                  sourceIn: sIn, sourceOut: sOut, campaign: camp,
                  duration: (isIntInRange(sIn, 0, BS.LIMITS.TICK_MAX) && isIntInRange(sOut, 0, BS.LIMITS.TICK_MAX) && sOut > sIn) ? sOut - sIn : null
                });
              }
              if (seOk && start < end && clipLengthOk && clipsRaw.length >= 1 && clipsRaw.length <= BS.LIMITS.MAX_CLIPS_PER_OPTION) {
                var intervalLength = end - start;
                if (clipLength !== intervalLength) {
                  oerr('LENGTH_MISMATCH', {
                    optionId: op0.id, intervalLength: intervalLength, clipLength: clipLength
                  });
                }
              }
            }

            var campaigns = [];
            var campaignMask = 0;
            for (var cI = 0; cI < clips.length; cI++) {
              var c = clips[cI].campaign;
              if (isIntInRange(c, 0, BS.LIMITS.CAMPAIGN_COUNT - 1) && campaigns.indexOf(c) < 0) {
                campaigns.push(c);
                campaignMask |= (1 << c);
              }
            }

            // 重复编号的选项一律视为不合法，避免编号歧义。
            var valid = oIssues.length === 0 && !dupOption;
            var opt = {
              id: op0.id, key: okey, breakId: br0.id, breakKey: bkey,
              start: seOk ? start : null, end: seOk ? end : null,
              score: isIntInRange(score, 0, BS.LIMITS.SCORE_MAX) ? score : null,
              clips: clips, campaigns: campaigns, campaignMask: campaignMask,
              issues: oIssues, valid: valid, raw: op0
            };
            options.push(opt);
            optionById.set(okey, opt);
          }
        }

        if (optionCount > BS.LIMITS.MAX_OPTIONS && bi === breaksRaw.length - 1) {
          err('TOO_MANY_OPTIONS', { count: optionCount, limit: BS.LIMITS.MAX_OPTIONS });
        }

        breaks.push({
          id: br0.id, key: bkey, cue: cueOk ? cue : null,
          required: required, raw: br0, options: options, issues: bIssues
        });
      }
    }

    return {
      ok: errors.length === 0,
      errors: errors, warnings: warnings,
      raw: raw,
      mainRaw: mainRaw || [], mainCuts: mainCuts, mainSet: mainSet,
      programStart: programStart, programEnd: programEnd,
      assets: assets, assetByKey: assetByKey,
      breaks: breaks, optionById: optionById,
      breakCount: breaks.length, optionCount: optionCount
    };
  }

  BS.validatePlan = validatePlan;

  /* ------------------------------------------------------------------ */
  /* 求解：带活动掩码与区间屏障的记忆化 DP（精确 + 字典序平局）           */
  /* ------------------------------------------------------------------ */

  /**
   * state: { required: { [breakKey]: boolean }, locks: [optionId, ...] }
   *  - required 表缺省时回退到计划里的 break.required；UI 会传全量覆盖表。
   *  - locks 为锁定选项编号数组（UI 保证同一插播点至多一个）。
   * 返回 SolveResult：
   *  { status:'optimal'|'infeasible', score, sequence:[id...], selected:[opt...],
   *    segments, solveMs, states, config, diagnosis? }
   */
  function solveValidated(v, state) {
    state = state || {};
    var t0 = nowMs();

    var requiredMap = state.required || {};
    var lockIds = Array.isArray(state.locks) ? state.locks.slice() : [];

    var config = []; // 每个按播出（cue）排序的插播点的有效配置
    var stateErrors = [];

    // 锁定索引：breakKey -> option key（同时检测同点多锁）
    var lockByBreak = new Map();
    var lockList = [];
    for (var li = 0; li < lockIds.length; li++) {
      var lid = lockIds[li];
      var lopt = v.optionById.get(idKey(lid));
      if (!lopt) {
        stateErrors.push(issue('error', 'LOCK_OPTION_MISSING', { optionId: lid }));
        continue;
      }
      lockList.push(lopt);
      var existing = lockByBreak.get(lopt.breakKey);
      if (existing && existing.key !== lopt.key) {
        stateErrors.push(issue('error', 'LOCK_SAME_BREAK_MULTIPLE', {
          breakId: lopt.breakId, optionIds: [existing.id, lopt.id]
        }));
      }
      lockByBreak.set(lopt.breakKey, lopt);
    }

    // 按播出先后排序插播点：cue 升序，cue 相同按编号数值/键。
    var ordered = v.breaks.slice().sort(function (a, b) {
      if (a.cue !== null && b.cue !== null && a.cue !== b.cue) return a.cue - b.cue;
      var c = cmpId(a.id, b.id);
      if (c !== 0) return c;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

    for (var i = 0; i < ordered.length; i++) {
      var br = ordered[i];
      var reqOverride = null;
      if (Object.prototype.hasOwnProperty.call(requiredMap, br.key)) reqOverride = !!requiredMap[br.key];
      else if (Object.prototype.hasOwnProperty.call(requiredMap, br.id)) reqOverride = !!requiredMap[br.id];
      else if (Object.prototype.hasOwnProperty.call(requiredMap, String(br.id))) reqOverride = !!requiredMap[String(br.id)];
      var isRequired = reqOverride !== null ? reqOverride : !!br.required;
      var locked = lockByBreak.get(br.key) || null;

      var eligible;
      var hardReason = null;
      if (locked) {
        eligible = [locked];
        if (!locked.valid) hardReason = 'locked-invalid';
      } else {
        eligible = br.options.filter(function (o) { return o.valid; });
      }
      if ((isRequired || locked) && eligible.length === 0) hardReason = hardReason || 'required-empty';

      config.push({
        break: br,
        isRequired: isRequired || !!locked,
        requiredFlag: isRequired,
        locked: locked,
        eligible: eligible,
        hardReason: hardReason
      });
    }

    // 用户状态本身矛盾（同点多锁）→ 直接不可行，交给 diagnose 分类。
    if (stateErrors.length) {
      var res0 = {
        status: 'infeasible', score: null, sequence: [], selected: [], segments: [],
        solveMs: nowMs() - t0, states: 0, config: config, stateErrors: stateErrors
      };
      res0.diagnosis = diagnose(v, state, res0);
      return res0;
    }

    // 硬约束点（必播或锁定）按播出顺序排列；任意可行解中选中选项 ≤ 12
    // （每个选项至少消耗一个 0..11 活动位，活动全局互斥）。
    var hardCfg = config.filter(function (c) { return c.isRequired; });

    // 硬约束点没有任何合法候选 → 候选本身不合法（diagnose 负责分类与列项）。
    for (var hh = 0; hh < hardCfg.length; hh++) {
      if (hardCfg[hh].eligible.length === 0) {
        var resEmpty = {
          status: 'infeasible', score: null, sequence: [], selected: [], segments: [],
          solveMs: nowMs() - t0, states: 0, config: config, stateErrors: stateErrors
        };
        resEmpty.diagnosis = diagnose(v, state, resEmpty);
        return resEmpty;
      }
    }
    // 硬约束点超过活动容量：每个硬点至少需要一个不同活动的选项 → 全片冲突。
    if (hardCfg.length > BS.LIMITS.CAMPAIGN_COUNT) {
      var resPigeon = {
        status: 'infeasible', score: null, sequence: [], selected: [], segments: [],
        solveMs: nowMs() - t0, states: 0, config: config, stateErrors: stateErrors
      };
      resPigeon.diagnosis = diagnose(v, state, resPigeon);
      return resPigeon;
    }

    // 可选池：属于非硬插播点的全部合法选项。
    var optionalOpts = [];
    config.forEach(function (c) {
      if (!c.isRequired) c.eligible.forEach(function (o) { optionalOpts.push(o); });
    });

    var totalStates = 0;
    var seedCount = 0;
    var best = null; // {score, seq, selected}

    function broadcastSeq(picks) {
      return picks.slice()
        .sort(function (a, b) { return a.start - b.start || cmpId(a.id, b.id); })
        .map(function (o) { return o.id; });
    }

    /**
     * 可选池的区间调度 DP：选项按起点升序；取 k 后用 lowerBound 跳到第一个
     * start >= end_k 的选项（中间选项必与 k 区间重叠）。状态仅 (k, usedMask)，
     * 用数值键与 12 位掩码，规模 ≤ 选项数 * 4096。
     * 返回该条件下总分最高、可选序列字典序最小的结果 {score, seq}（seq 为播出序 id）。
     */
    function solveOptionalDP(q, mask0) {
      if (!q.length) return { score: 0, seq: [], states: 0 };
      var sorted = q.slice().sort(function (a, b) {
        return a.start - b.start || a.end - b.end || cmpId(a.id, b.id);
      });
      var M = sorted.length;
      var starts = new Array(M);
      var masks = new Array(M);
      var scores = new Array(M);
      var nxt = new Array(M);
      for (var mi = 0; mi < M; mi++) {
        starts[mi] = sorted[mi].start;
        masks[mi] = sorted[mi].campaignMask;
        scores[mi] = sorted[mi].score;
      }
      // nxt[k] = 第一个 start >= sorted[k].end 的下标（区间半开，相接可共存）。
      for (var ni = 0; ni < M; ni++) {
        var target = sorted[ni].end;
        var lo = ni + 1, hi = M;
        while (lo < hi) {
          var mid = (lo + hi) >> 1;
          if (starts[mid] >= target) hi = mid; else lo = mid + 1;
        }
        nxt[ni] = lo;
      }
      // 键 = k*4096 + used（used 为 12 位掩码）；值为 {s: 分数, q: 序列}。
      var memo = new Map();
      var st = 0;

      function F(k, used) {
        if (k >= M) return ZERO;
        var key = k * 4096 + used;
        var cached = memo.get(key);
        if (cached !== undefined) return cached;
        st++;

        // 不取 k
        var skip = F(k + 1, used);
        var bestS = skip.s;
        var bestQ = skip.q;

        // 取 k（活动位不冲突；区间冲突由 nxt 跳转排除）
        var cm = masks[k];
        if ((cm & used) === 0) {
          var sub = F(nxt[k], used | cm);
          var candS = scores[k] + sub.s;
          if (candS > bestS) {
            bestS = candS;
            bestQ = [sorted[k].id].concat(sub.q);
          } else if (candS === bestS) {
            var candQ = [sorted[k].id].concat(sub.q);
            if (lexCompare(candQ, bestQ) < 0) bestQ = candQ;
          }
        }
        var out = { s: bestS, q: bestQ };
        memo.set(key, out);
        return out;
      }

      var root = F(0, mask0);
      return { score: root.s, seq: root.q, states: st };
    }

    var ZERO = { s: 0, q: [] };

    // 硬约束分配 DFS（硬点已按 cue 排序）：掩码 + 区间屏障剪枝，叶子接可选 DP。
    function dfsHard(hIdx, mask, lastEnd, picks, score) {
      if (hIdx === hardCfg.length) {
        seedCount++;
        // 可选选项须与全部硬选择活动不交、区间不重叠。
        var q = optionalOpts.filter(function (o) {
          if (o.campaignMask & mask) return false;
          for (var k = 0; k < picks.length; k++) {
            var p = picks[k];
            if (o.start < p.end && p.start < o.end) return false;
          }
          return true;
        });
        var optRes = solveOptionalDP(q, mask);
        totalStates += optRes.states;
        // 合并硬选择与可选 DP 序列，按播出起点统一排序得到完整序列。
        var optPicks = optRes.seq.map(function (id) { return v.optionById.get(idKey(id)); }).filter(Boolean);
        var allPicks = picks.concat(optPicks);
        var totalScore = score + optRes.score;
        var seq = broadcastSeq(allPicks);
        var cand = { score: totalScore, seq: seq, selected: allPicks };
        if (best === null || cand.score > best.score ||
            (cand.score === best.score && lexCompare(cand.seq, best.seq) < 0)) {
          best = cand;
        }
        return;
      }

      var cfg = hardCfg[hIdx];
      var choices = cfg.locked ? [cfg.locked] : cfg.eligible;
      for (var ci = 0; ci < choices.length; ci++) {
        var ho = choices[ci];
        if (ho.campaignMask & mask) continue;
        if (lastEnd !== null && ho.start < lastEnd) continue; // 半开：相接允许
        dfsHard(hIdx + 1, mask | ho.campaignMask, ho.end,
          picks.concat([ho]), score + ho.score);
      }
    }

    dfsHard(0, 0, null, [], 0);
    var solveMs = nowMs() - t0;

    if (!best) {
      var res = {
        status: 'infeasible', score: null, sequence: [], selected: [], segments: [],
        solveMs: solveMs, states: totalStates, config: config, stateErrors: []
      };
      res.diagnosis = diagnose(v, state, res);
      return res;
    }

    // seq 为播出顺序（按区间起点排序）；映射回选项对象并构造覆盖整节目的段。
    var selected = best.seq.map(function (id) {
      return v.optionById.get(idKey(id));
    }).filter(Boolean);

    var segments = buildScheduleSegments(v, selected);

    return {
      status: 'optimal',
      score: best.score,
      sequence: best.seq.slice(),
      selected: selected,
      segments: segments,
      solveMs: solveMs,
      states: totalStates + seedCount,
      seeds: seedCount,
      config: config,
      stateErrors: [],
      diagnosis: null
    };
  }

  BS.solveValidated = solveValidated;

  function solvePlan(raw, state) {
    var v = validatePlan(raw);
    return solveValidated(v, state);
  }
  BS.solvePlan = solvePlan;

  /* ------------------------------------------------------------------ */
  /* 无解诊断：区分「候选本身不合法」与「全片冲突」                       */
  /* ------------------------------------------------------------------ */

  /**
   * 基于求解配置与强制项对做具体冲突取证。
   * classification:
   *   'candidate-invalid'  硬约束点依赖的候选本身不合法（校验阶段已列出）
   *   'global-conflict'    候选均合法，但区间/活动/锁定约束下全片无解
   */
  function diagnose(v, state, result) {
    var items = [];
    var classification = 'global-conflict';

    // 1) 硬约束点没有任何合法可选候选 → 候选本身不合法
    for (var i = 0; i < result.config.length; i++) {
      var cfg = result.config[i];
      if (!cfg.isRequired) continue;
      if (cfg.locked && !cfg.locked.valid) {
        classification = 'candidate-invalid';
        items.push({
          kind: 'locked-invalid', code: 'LOCK_OPTION_INVALID',
          breakId: cfg.break.id, optionId: cfg.locked.id,
          message: '锁定选项 #' + cfg.locked.id + '（插播点 #' + cfg.break.id + '）本身不合法：' +
            cfg.locked.issues.map(function (x) { return x.text; }).join('；'),
          issues: cfg.locked.issues
        });
        continue;
      }
      if (cfg.eligible.length === 0) {
        classification = 'candidate-invalid';
        var reasons = [];
        cfg.break.options.forEach(function (o) {
          o.issues.forEach(function (x) { reasons.push('选项 #' + o.id + '：' + x.text); });
        });
        if (!reasons.length) reasons = ['该插播点没有任何选项'];
        items.push({
          kind: 'required-no-valid-option', code: 'CANDIDATE_INVALID',
          breakId: cfg.break.id,
          message: '必播插播点 #' + cfg.break.id + ' 没有合法候选：' + reasons.join('；'),
          optionIds: cfg.break.options.map(function (o) { return o.id; })
        });
      }
    }

    // 用户状态错误（同点多锁等）
    (result.stateErrors || []).forEach(function (e) {
      items.push({ kind: 'state-error', code: e.code, message: e.text, detail: e });
    });

    // 2) 强制项之间的直接冲突取证（锁定项 + 必播且唯一合法候选的点）
    var forced = [];
    for (var j = 0; j < result.config.length; j++) {
      var c = result.config[j];
      if (!c.isRequired) continue;
      if (c.locked) forced.push({ opt: c.locked, why: '锁定' });
      else if (c.eligible.length === 1) forced.push({ opt: c.eligible[0], why: '必播唯一候选' });
    }
    var foundPair = false;
    for (var a = 0; a < forced.length; a++) {
      for (var b = a + 1; b < forced.length; b++) {
        var oa = forced[a].opt, ob = forced[b].opt;
        if (oa === ob) continue;
        // 区间重叠（半开：严格相交；端点相接不算）
        if (oa.start !== null && ob.start !== null && oa.start < ob.end && ob.start < oa.end) {
          foundPair = true;
          var overlap = Math.min(oa.end, ob.end) - Math.max(oa.start, ob.start);
          items.push({
            kind: 'interval-overlap', code: 'INTERVAL_OVERLAP',
            a: { optionId: oa.id, breakId: oa.breakId, start: oa.start, end: oa.end, why: forced[a].why },
            b: { optionId: ob.id, breakId: ob.breakId, start: ob.start, end: ob.end, why: forced[b].why },
            overlapLength: overlap,
            message: '区间冲突：选项 #' + oa.id + ' [' + oa.start + ',' + oa.end + ') 与选项 #' +
              ob.id + ' [' + ob.start + ',' + ob.end + ') 重叠 ' + overlap + ' tick（全片区间不可重叠）'
          });
        }
        // 活动共用（含一个选项多活动的掩码相交）
        var shared = oa.campaignMask & ob.campaignMask;
        if (shared) {
          foundPair = true;
          var camps = [];
          for (var bit = 0; bit < BS.LIMITS.CAMPAIGN_COUNT; bit++) if (shared & (1 << bit)) camps.push(bit);
          items.push({
            kind: 'campaign-clash', code: 'CAMPAIGN_CLASH',
            a: { optionId: oa.id, breakId: oa.breakId, campaigns: oa.campaigns, why: forced[a].why },
            b: { optionId: ob.id, breakId: ob.breakId, campaigns: ob.campaigns, why: forced[b].why },
            campaigns: camps,
            message: '活动重复：选项 #' + oa.id + ' 与 #' + ob.id + ' 共用活动 ' +
              camps.join('、') + '（活动全片最多出现一次，同一选项内也算重复）'
          });
        }
      }
    }

    if (classification !== 'candidate-invalid' && items.length === 0) {
      // 无强制项直接矛盾，但 DP 证明组合不可行（多候选连锁死锁）。
      items.push({
        kind: 'combination-conflict', code: 'SOLVER_INFEASIBLE',
        message: '所有候选本身合法，但必播/锁定与区间互斥、活动唯一约束组合后无可行编排。'
      });
    }

    return { classification: classification, items: items, forcedCount: forced.length, foundPairConflict: foundPair };
  }

  BS.diagnose = diagnose;

  /* ------------------------------------------------------------------ */
  /* 排期段与时标映射                                                    */
  /* ------------------------------------------------------------------ */

  /**
   * 由中选选项构造覆盖整个节目 [main首点, main末点] 的首尾相接段序列。
   * 段分两类：
   *   kind:'program'  区间外按原节目时标播放（sourceIn/Out 即节目时标）
   *   kind:'asset'    广告段，按 clips 给定次序拼接，映射到素材源时标
   */
  function buildScheduleSegments(v, selected) {
    var p0 = v.programStart, p1 = v.programEnd;
    if (p0 === null || p1 === null) return [];
    var opts = selected.slice().filter(function (o) { return o && o.valid && o.start !== null && o.end !== null; })
      .sort(function (a, b) { return a.start - b.start || cmpId(a.id, b.id); });

    var segs = [];
    var cur = p0;
    var idx = 0;
    function pushProgram(s, e) {
      if (e <= s) return;
      segs.push({
        index: idx++, kind: 'program', start: s, end: e,
        sourceKind: 'program', assetId: null, sourceStart: s, sourceEnd: e,
        breakId: null, optionId: null, clipIndex: null, campaign: null
      });
    }
    for (var i = 0; i < opts.length; i++) {
      var o = opts[i];
      if (o.start > cur) pushProgram(cur, o.start);
      // 防御：若与已有段重叠（求解器保证不会），跳过重叠部分。
      var adStart = Math.max(o.start, cur);
      var pCur = adStart;
      for (var c = 0; c < o.clips.length; c++) {
        var cl = o.clips[c];
        if (cl.duration === null || cl.duration <= 0) continue;
        var d = cl.duration;
        segs.push({
          index: idx++, kind: 'asset',
          start: pCur, end: pCur + d,
          sourceKind: 'asset', assetId: cl.assetId,
          sourceStart: cl.sourceIn, sourceEnd: cl.sourceOut,
          breakId: o.breakId, optionId: o.id, clipIndex: c, campaign: cl.campaign
        });
        pCur += d;
      }
      cur = Math.max(cur, o.end);
    }
    if (cur < p1) pushProgram(cur, p1);

    // 连续性/覆盖自检（结果挂在返回值上不合适，交给 buildHandoff 统计）
    segs._coverage = computeCoverage(segs, p0, p1);
    return segs;
  }

  function computeCoverage(segs, p0, p1) {
    var contiguous = true;
    var expected = p0;
    for (var i = 0; i < segs.length; i++) {
      if (segs[i].start !== expected) { contiguous = false; break; }
      expected = segs[i].end;
    }
    return { start: p0, end: p1, duration: p1 - p0, segmentCount: segs.length, contiguous: contiguous && expected === p1, coveredEnd: expected };
  }

  BS.buildScheduleSegments = buildScheduleSegments;
  BS.computeCoverage = computeCoverage;

  /**
   * 节目时标 t（tick）→ 播出源时标映射。
   * 半开语义：t 落在 [seg.start, seg.end)；边界 t==seg.end 属于下一段。
   * 返回 { ok:true, t, kind, sourceTime, ... } 或 { ok:false, reason }。
   */
  function mapProgramTime(v, resultOrSegments, t) {
    var segs = Array.isArray(resultOrSegments) ? resultOrSegments : (resultOrSegments && resultOrSegments.segments);
    if (!Array.isArray(segs)) return { ok: false, reason: 'no-schedule' };
    var tt = Number(t);
    if (!Number.isFinite(tt)) return { ok: false, reason: 'time-not-number', t: t };
    tt = Math.trunc(tt);
    var p0 = v.programStart, p1 = v.programEnd;
    if (p0 !== null && (tt < p0 || tt > p1)) {
      return { ok: false, reason: 'out-of-program', t: tt, programStart: p0, programEnd: p1 };
    }
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (s.start <= tt && tt < s.end) {
        if (s.kind === 'program') {
          return {
            ok: true, t: tt, kind: 'program',
            label: '节目原片时标',
            sourceTime: tt, sourceStart: s.sourceStart, sourceEnd: s.sourceEnd,
            segment: s
          };
        }
        var offset = tt - s.start;
        var sourceTime = s.sourceStart + offset;
        return {
          ok: true, t: tt, kind: 'asset',
          label: '素材源时标',
          sourceTime: sourceTime,
          offsetInClip: offset,
          assetId: s.assetId, sourceStart: s.sourceStart, sourceEnd: s.sourceEnd,
          campaign: s.campaign, optionId: s.optionId, breakId: s.breakId, clipIndex: s.clipIndex,
          segment: s
        };
      }
    }
    // 恰好落在节目末点 p1：半开区间不含末端；若末点等于 p1，按节目原刻返回。
    if (tt === p1) {
      return { ok: true, t: tt, kind: 'program', label: '节目原片时标（片尾切点）', sourceTime: tt, segment: null };
    }
    return { ok: false, reason: 'no-segment-at-time', t: tt };
  }

  BS.mapProgramTime = mapProgramTime;

  /* ------------------------------------------------------------------ */
  /* 交接单导出                                                          */
  /* ------------------------------------------------------------------ */

  /**
   * 生成覆盖整段节目的 JSON 交接单（纯数据，可 JSON.stringify）。
   * raw：原始导入对象；state：当前必播/锁定覆盖；result：solveValidated 结果。
   */
  function buildHandoff(raw, state, result, v) {
    var validation = v || validatePlan(raw);
    var r = result || { status: 'unknown', sequence: [], selected: [], segments: [], score: null };
    var segs = r.segments || buildScheduleSegments(validation, r.selected || []);
    var coverage = computeCoverage(segs, validation.programStart, validation.programEnd);

    var effectiveRequired = {};
    validation.breaks.forEach(function (br) {
      var m = state && state.required ? state.required : {};
      var val;
      if (Object.prototype.hasOwnProperty.call(m, br.key)) val = !!m[br.key];
      else if (Object.prototype.hasOwnProperty.call(m, br.id)) val = !!m[br.id];
      else if (Object.prototype.hasOwnProperty.call(m, String(br.id))) val = !!m[String(br.id)];
      else val = !!br.required;
      effectiveRequired[br.id] = val;
    });

    return {
      format: 'break-splice-ledger/handoff',
      formatVersion: 1,
      generatedAt: (state && state.nowIso) || new Date().toISOString(),
      tickRateHz: BS.LIMITS.TICK_RATE_HZ,
      tickUnit: '90kHz integer tick, half-open intervals [start,end)',
      tickRange: [BS.LIMITS.TICK_MIN, BS.LIMITS.TICK_MAX],
      program: {
        start: validation.programStart,
        end: validation.programEnd,
        duration: validation.programStart !== null ? validation.programEnd - validation.programStart : null,
        cuts: validation.mainCuts
      },
      assets: validation.assets.map(function (a) {
        return { id: a.id, cuts: a.cuts };
      }),
      breaks: validation.breaks.map(function (br) { return br.raw; }),
      orchestration: {
        status: r.status,
        score: r.score,
        lexTieBreak: 'maximum score; tie -> lexicographically smallest option-id sequence in broadcast order (shorter prefix smaller)',
        sequence: r.sequence || [],
        required: effectiveRequired,
        locks: (state && state.locks) || [],
        solveMs: typeof r.solveMs === 'number' ? Math.round(r.solveMs * 1000) / 1000 : null,
        statesVisited: r.states || 0,
        diagnosis: r.diagnosis ? {
          classification: r.diagnosis.classification,
          items: r.diagnosis.items.map(stripIssue)
        } : null,
        selected: (r.selected || []).map(function (o) {
          return {
            breakId: o.breakId,
            optionId: o.id,
            start: o.start,
            end: o.end,
            score: o.score,
            campaigns: o.campaigns,
            clips: o.clips.map(function (c) {
              return [c.assetId, c.sourceIn, c.sourceOut, c.campaign];
            })
          };
        })
      },
      validation: {
        ok: validation.ok,
        errorCount: validation.errors.length,
        warningCount: validation.warnings.length,
        errors: validation.errors.map(stripIssue),
        warnings: validation.warnings.map(stripIssue),
        invalidOptionIds: collectInvalidOptionIds(validation)
      },
      segments: segs.map(function (s) {
        return {
          index: s.index,
          start: s.start,
          end: s.end,
          kind: s.kind,
          sourceKind: s.sourceKind,
          assetId: s.assetId,
          sourceStart: s.sourceStart,
          sourceEnd: s.sourceEnd,
          breakId: s.breakId,
          optionId: s.optionId,
          clipIndex: s.clipIndex,
          campaign: s.campaign
        };
      }),
      coverage: coverage
    };
  }

  function stripIssue(it) {
    // 去掉内部对象引用，保留可序列化字段。
    var out = {};
    Object.keys(it).forEach(function (k) {
      var val = it[k];
      if (val && typeof val === 'object') {
        try { out[k] = JSON.parse(JSON.stringify(val)); } catch (e) { out[k] = String(val); }
      } else out[k] = val;
    });
    return out;
  }

  function collectInvalidOptionIds(v) {
    var ids = [];
    v.breaks.forEach(function (br) {
      br.options.forEach(function (o) { if (!o.valid) ids.push(o.id); });
    });
    return ids;
  }

  BS.buildHandoff = buildHandoff;
  BS.collectInvalidOptionIds = collectInvalidOptionIds;

  /* ------------------------------------------------------------------ */
  /* 一键评估（UI 与测试共用）                                            */
  /* ------------------------------------------------------------------ */

  /** 校验 + 求解 + 诊断 + 排期，返回 UI 所需的全部结果。 */
  function evaluate(raw, state) {
    var v = validatePlan(raw);
    var result = solveValidated(v, state);
    return { validation: v, result: result, handoff: buildHandoff(raw, state, result, v) };
  }

  BS.evaluate = evaluate;

  /* ------------------------------------------------------------------ */
  /* 导出 / 挂载                                                         */
  /* ------------------------------------------------------------------ */

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = BS;
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.BreakSplice = BS;
  } else if (typeof window !== 'undefined') {
    window.BreakSplice = BS;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
