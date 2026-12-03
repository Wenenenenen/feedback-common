/*!
 * Collision Channel Compiler — exact solver, no constraint-solver libraries.
 *
 * 问题模型（与 samples/collision-channels.json 对应）：
 *   - allowed: 许可表（有序 发起类型 -> 接收类型）。模板启用后其 from×to
 *     笛卡尔积中的每一对通知都必须落在许可表内，方向不可互换。
 *   - required: 至多 16 对必报关系，每对至少被一个启用模板覆盖。
 *   - templates: 至多 96 份模板，每份绑定一个槽位 slot；每个槽位至多启用一份。
 *   - locked: 用户锁定的模板编号，锁定即强制启用。
 *
 * 优化目标（严格字典序）：
 *   1) 启用通道数（选中模板数）最少；
 *   2) 总代价最小；
 *   3) 升序模板编号序列字典序最小。
 *
 * 算法：把 16 对必报关系编码成 16 位掩码。按槽位逐槽做动态规划，
 * 状态为“已覆盖必报掩码 -> 该掩码下最优前缀”。同一掩码只保留按
 * (数量, 代价, 升序编号序列) 比较出的最优前缀——该三元组对剩余槽位
 * 满足组合支配性（剩余槽位的选择与已处理槽位不共享模板，编号集合
 * 不交），因此剪枝不损失全局最优。
 *
 * UMD：浏览器挂到 globalThis.CollisionSolver；Node 下 module.exports。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CollisionSolver = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  var MAX_TEMPLATES = 96;
  var MAX_REQUIRED = 16;
  var MAX_SLOTS = 16;

  function pairKey(a, b) { return a + '\u0001' + b; }

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function uniqStrings(arr) {
    var seen = new Set();
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var s = String(arr[i]);
      if (!seen.has(s)) { seen.add(s); out.push(s); }
    }
    return out;
  }

  function parsePair(p, where, errors) {
    if (!Array.isArray(p) || p.length !== 2) {
      errors.push(where + ' 必须是恰好两个字符串组成的有序对 [发起类型, 接收类型]');
      return null;
    }
    if (typeof p[0] !== 'string' || typeof p[1] !== 'string' ||
        p[0].length === 0 || p[1].length === 0) {
      errors.push(where + ' 的类型名必须是非空字符串');
      return null;
    }
    return [p[0], p[1]];
  }

  /**
   * 校验并规范化原始 JSON。
   * 返回 { ok:true, config } 或 { ok:false, errors:[...] }。
   * warnings 是不致命的容量/编号提示。
   */
  function normalize(raw) {
    var errors = [];
    var warnings = [];
    if (!isPlainObject(raw)) {
      return { ok: false, errors: ['根数据必须是 JSON 对象，包含 allowed / required / templates 字段'] };
    }

    var allowedRaw = raw.allowed;
    var requiredRaw = raw.required;
    var templatesRaw = raw.templates;

    if (!Array.isArray(allowedRaw)) errors.push('allowed（许可表）必须是数组');
    if (!Array.isArray(requiredRaw)) errors.push('required（必报关系）必须是数组');
    if (!Array.isArray(templatesRaw)) errors.push('templates（模板）必须是数组');
    if (errors.length) return { ok: false, errors: errors };

    if (allowedRaw.length > 2000) warnings.push('许可表有 ' + allowedRaw.length + ' 对，规模较大但仍可处理');
    if (requiredRaw.length > MAX_REQUIRED) {
      errors.push('必报关系最多 ' + MAX_REQUIRED + ' 对，当前有 ' + requiredRaw.length + ' 对');
    }
    if (templatesRaw.length > MAX_TEMPLATES) {
      errors.push('模板最多 ' + MAX_TEMPLATES + ' 份，当前有 ' + templatesRaw.length + ' 份');
    }
    if (errors.length) return { ok: false, errors: errors };

    var allowedPairs = [];
    var allowedSet = new Set();
    var allowedSeen = new Set();
    for (var i = 0; i < allowedRaw.length; i++) {
      var ap = parsePair(allowedRaw[i], 'allowed[' + i + ']', errors);
      if (!ap) continue;
      var ak = pairKey(ap[0], ap[1]);
      allowedSet.add(ak);
      if (!allowedSeen.has(ak)) { allowedSeen.add(ak); allowedPairs.push(ap); }
    }

    var required = [];
    var requiredKeys = [];
    for (var r = 0; r < requiredRaw.length; r++) {
      var rp = parsePair(requiredRaw[r], 'required[' + r + ']', errors);
      if (!rp) continue;
      required.push(rp);
      requiredKeys.push(pairKey(rp[0], rp[1]));
    }
    if (errors.length) return { ok: false, errors: errors };

    var templates = [];
    var tplById = new Map();
    var idSeen = new Set();
    var slotSet = new Set();

    for (var t = 0; t < templatesRaw.length; t++) {
      var rawT = templatesRaw[t];
      var where = 'templates[' + t + ']';
      if (!isPlainObject(rawT)) { errors.push(where + ' 必须是对象'); continue; }

      var id = rawT.id;
      if (!Number.isInteger(id)) { errors.push(where + '.id 必须是整数编号'); continue; }
      if (id < 0) { errors.push(where + '.id（' + id + '）不能为负'); continue; }
      if (idSeen.has(id)) { errors.push('模板编号 #' + id + ' 重复'); continue; }
      idSeen.add(id);

      var slot = rawT.slot;
      if (!Number.isInteger(slot)) { errors.push('模板 #' + id + ' 的 slot 必须是整数槽位号'); continue; }
      if (slot < 0) { errors.push('模板 #' + id + ' 的 slot（' + slot + '）不能为负'); continue; }
      if (slot >= MAX_SLOTS) {
        warnings.push('模板 #' + id + ' 使用槽位 ' + slot + '，超出引擎 ' + MAX_SLOTS +
          ' 个槽（编号 0–' + (MAX_SLOTS - 1) + '）的范围；求解仍按独立槽位处理');
      }
      slotSet.add(slot);

      if (!Array.isArray(rawT.from) || rawT.from.length === 0) {
        errors.push('模板 #' + id + ' 的 from（发起类型组）必须是非空数组'); continue;
      }
      if (!Array.isArray(rawT.to) || rawT.to.length === 0) {
        errors.push('模板 #' + id + ' 的 to（接收类型组）必须是非空数组'); continue;
      }
      var from = uniqStrings(rawT.from);
      var to = uniqStrings(rawT.to);
      var badFrom = rawT.from.filter(function (x) { return typeof x !== 'string' || x.length === 0; });
      var badTo = rawT.to.filter(function (x) { return typeof x !== 'string' || x.length === 0; });
      if (badFrom.length || badTo.length) {
        errors.push('模板 #' + id + ' 的类型组中存在空或非字符串类型名'); continue;
      }

      var cost = (rawT.cost === undefined || rawT.cost === null) ? 0 : rawT.cost;
      if (typeof cost !== 'number' || !Number.isFinite(cost)) {
        errors.push('模板 #' + id + ' 的 cost 必须是有限数字'); continue;
      }
      if (cost < 0) warnings.push('模板 #' + id + ' 的 cost 为负数（' + cost + '），请确认数据');

      // 笛卡尔积（方向固定：from 为发起方，to 为接收方，不互换）。
      var pairMap = new Map();
      for (var fi = 0; fi < from.length; fi++) {
        for (var ti = 0; ti < to.length; ti++) {
          var pk = pairKey(from[fi], to[ti]);
          if (!pairMap.has(pk)) pairMap.set(pk, [from[fi], to[ti]]);
        }
      }
      var pairs = [];
      var illegal = [];
      pairMap.forEach(function (p, k) {
        pairs.push(p);
        if (!allowedSet.has(k)) illegal.push(p);
      });

      var mask = 0;
      for (var ri = 0; ri < requiredKeys.length; ri++) {
        if (pairMap.has(requiredKeys[ri])) mask |= (1 << ri);
      }

      var tpl = {
        id: id,
        slot: slot,
        from: from,
        to: to,
        cost: cost,
        pairs: pairs,
        pairKeys: new Set(pairMap.keys()),
        illegal: illegal,
        legal: illegal.length === 0,
        mask: mask
      };
      templates.push(tpl);
      tplById.set(id, tpl);
    }

    if (errors.length) return { ok: false, errors: errors };

    var slotIds = Array.from(slotSet).sort(function (a, b) { return a - b; });
    var maxSlot = slotIds.length ? slotIds[slotIds.length - 1] : -1;

    // 初始锁定列表来自文件中的 locked 字段（UI 之后的切换直接传入新列表）。
    var fileLocks = [];
    if (Array.isArray(raw.locked)) {
      for (var li = 0; li < raw.locked.length; li++) {
        var lv = raw.locked[li];
        if (Number.isInteger(lv)) fileLocks.push(lv);
        else warnings.push('locked 中存在非整数编号 ' + JSON.stringify(lv) + '，已忽略');
      }
    }

    return {
      ok: true,
      config: {
        allowedPairs: allowedPairs,
        allowedSet: allowedSet,
        required: required,
        requiredKeys: requiredKeys,
        templates: templates,
        tplById: tplById,
        slotIds: slotIds,
        maxSlot: maxSlot,
        warnings: warnings,
        fileLocks: fileLocks
      }
    };
  }

  /**
   * 两个等长或不等长的升序编号序列按字典序比较：
   * 返回 -1 表示 a 更优（更小），1 表示 b 更优，0 表示相同。
   */
  function compareIdSeq(a, b) {
    var n = Math.min(a.length, b.length);
    for (var i = 0; i < n; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    if (a.length !== b.length) return a.length < b.length ? -1 : 1;
    return 0;
  }

  /**
   * 方案目标比较：先通道数，再总代价，再升序编号序列。
   * 返回 -1 表示 a 优于 b。
   */
  function comparePlan(a, b) {
    if (a.ids.length !== b.ids.length) return a.ids.length < b.ids.length ? -1 : 1;
    if (a.cost !== b.cost) return a.cost < b.cost ? -1 : 1;
    return compareIdSeq(a.ids, b.ids);
  }

  function insertSorted(ids, id) {
    var out = ids.slice();
    var pos = 0;
    while (pos < out.length && out[pos] < id) pos++;
    out.splice(pos, 0, id);
    return out;
  }

  /** 锁定冲突检查。冲突一律收集全量原因，而不是遇到第一个就停。 */
  function detectLockConflicts(config, lockedIds) {
    var conflicts = [];
    var seenLock = new Set();
    var validLocked = [];

    for (var i = 0; i < lockedIds.length; i++) {
      var id = lockedIds[i];
      if (!Number.isInteger(id)) continue;
      if (seenLock.has(id)) continue;
      seenLock.add(id);
      var t = config.tplById.get(id);
      if (!t) {
        conflicts.push({
          kind: 'unknown-lock',
          ids: [id],
          title: '锁定了不存在的模板 #' + id,
          message: '锁定列表中的模板编号 #' + id + ' 在本次导入的模板里找不到，无法作为强制启用项。请解除该锁定，或重新导入包含该模板的数据。'
        });
        continue;
      }
      validLocked.push(t);
    }

    // 同槽多锁。
    var bySlot = new Map();
    validLocked.forEach(function (t) {
      if (!bySlot.has(t.slot)) bySlot.set(t.slot, []);
      bySlot.get(t.slot).push(t);
    });
    var slotKeys = Array.from(bySlot.keys()).sort(function (a, b) { return a - b; });
    slotKeys.forEach(function (slot) {
      var list = bySlot.get(slot);
      if (list.length >= 2) {
        var ids = list.map(function (t) { return t.id; }).sort(function (a, b) { return a - b; });
        var desc = list.map(function (t) {
          return '#' + t.id + '（发起 ' + t.from.join('/') + ' → 接收 ' + t.to.join('/') + '）';
        }).join('、');
        conflicts.push({
          kind: 'slot-double-lock',
          ids: ids,
          slot: slot,
          title: '槽位 ' + slot + ' 被多份锁定模板同时占用',
          message: '每个槽位最多启用一份模板，但槽位 ' + slot + ' 同时锁定了 ' + desc +
            '。槽位是旧引擎留给通知监听的有限槽，两份模板不能在同一槽并存。请解除其中至少一份的锁定。',
          unlockIds: ids
        });
      }
    });

    // 锁定了越权模板（笛卡尔积里有许可表外的通知对）。
    validLocked.forEach(function (t) {
      if (!t.legal) {
        var shown = t.illegal.slice(0, 8).map(function (p) {
          return p[0] + ' → ' + p[1];
        });
        var more = t.illegal.length > 8 ? ' 等 ' + t.illegal.length + ' 对' : '';
        conflicts.push({
          kind: 'locked-illegal',
          ids: [t.id],
          slot: t.slot,
          title: '锁定模板 #' + t.id + ' 含许可表外通知',
          message: '模板 #' + t.id + '（槽位 ' + t.slot + '）启用后会上报其 from×to 笛卡尔积的全部接触，其中 ' +
            t.illegal.length + ' 对不在许可表 allowed 内：' + shown.join('；') + more +
            '。通知必须全部在许可表中，锁定它会强制产生越权通知。请解除该模板的锁定（或改用合法模板）。',
          illegalPairs: t.illegal.map(function (p) { return { from: p[0], to: p[1] }; }),
          unlockIds: [t.id]
        });
      }
    });

    return conflicts;
  }

  /**
   * 主入口：给定规范化 config 与当前锁定编号列表，求精确最优配置。
   * 返回结果对象；status:
   *   'lock-conflict'  锁定本身冲突（用户需先解除锁定）
   *   'optimal'        找到全局最优
   *   'unsat'          无可行配置（附逐对诊断与最大覆盖努力方案）
   */
  function compile(config, lockedIds) {
    var locks = Array.isArray(lockedIds) ? lockedIds : [];
    var conflicts = detectLockConflicts(config, locks);
    if (conflicts.length) {
      return { status: 'lock-conflict', conflicts: conflicts, config: config };
    }

    var lockedSet = new Set();
    locks.forEach(function (id) { if (Number.isInteger(id)) lockedSet.add(id); });

    var requiredCount = config.required.length;
    var fullMask = requiredCount === 0 ? 0 : (1 << requiredCount) - 1;

    // 每个槽位的可选模板（保持编号顺序，便于确定性）。
    var slotOptions = new Map();
    config.slotIds.forEach(function (slot) {
      var list = config.templates.filter(function (t) { return t.slot === slot; });
      var lockedHere = list.filter(function (t) { return lockedSet.has(t.id); });
      if (lockedHere.length === 1) {
        // 锁定槽：只能是这份锁定模板（冲突已在前面排除）。
        slotOptions.set(slot, { forced: lockedHere[0], choices: null });
      } else {
        // 未锁定槽：可不选，或选一份合法且未锁定的模板。
        var choices = list.filter(function (t) { return t.legal && !lockedSet.has(t.id); });
        choices.sort(function (a, b) { return a.id - b.id; });
        slotOptions.set(slot, { forced: null, choices: choices });
      }
    });

    // DP：mask -> 最优前缀 { ids(升序), cost }
    var dp = new Map();
    dp.set(0, { ids: [], cost: 0 });
    var transitions = 0;
    var maxStates = 1;

    for (var si = 0; si < config.slotIds.length; si++) {
      var slot = config.slotIds[si];
      var opt = slotOptions.get(slot);
      var ndp = new Map();

      var optionList;
      if (opt.forced) {
        optionList = [{ tpl: opt.forced }]; // 没有“不选”
      } else {
        optionList = [{ tpl: null }].concat(opt.choices.map(function (t) { return { tpl: t }; }));
      }

      dp.forEach(function (cand, mask) {
        for (var oi = 0; oi < optionList.length; oi++) {
          var tpl = optionList[oi].tpl;
          transitions++;
          var nm = mask;
          var nids = cand.ids;
          var ncost = cand.cost;
          if (tpl) {
            nm = mask | tpl.mask;
            nids = insertSorted(cand.ids, tpl.id);
            ncost = cand.cost + tpl.cost;
          }
          var ncand = { ids: nids, cost: ncost };
          var prev = ndp.get(nm);
          if (!prev || comparePlan(ncand, prev) < 0) ndp.set(nm, ncand);
        }
      });

      dp = ndp;
      if (dp.size > maxStates) maxStates = dp.size;
    }

    var stats = {
      templateCount: config.templates.length,
      slotCount: config.slotIds.length,
      requiredCount: requiredCount,
      maskBits: requiredCount,
      dpStatesPeak: maxStates,
      transitions: transitions
    };

    var best = dp.get(fullMask);

    if (!best) {
      return buildUnsat(config, dp, stats, lockedSet);
    }

    return {
      status: 'optimal',
      config: config,
      stats: stats,
      lockedIds: Array.from(lockedSet).sort(function (a, b) { return a - b; }),
      solution: buildSolution(config, best, lockedSet)
    };
  }

  function buildSolution(config, best, lockedSet) {
    var selected = best.ids.map(function (id) { return config.tplById.get(id); });
    var selectedSet = new Set(best.ids);

    // 每对必报关系的覆盖者（仅当前最优方案内的选中模板）。
    var coverage = config.required.map(function (pair, i) {
      var bit = 1 << i;
      var coveredBy = selected.filter(function (t) { return (t.mask & bit) !== 0; })
        .map(function (t) { return t.id; })
        .sort(function (a, b) { return a - b; });
      var candidates = config.templates
        .filter(function (t) { return t.legal && (t.mask & bit) !== 0; })
        .sort(function (a, b) { return a.id - b.id; })
        .map(function (t) {
          return { id: t.id, slot: t.slot, cost: t.cost, locked: lockedSet.has(t.id), selected: selectedSet.has(t.id) };
        });
      return {
        index: i,
        pair: pair,
        key: config.requiredKeys[i],
        inAllowed: config.allowedSet.has(config.requiredKeys[i]),
        covered: coveredBy.length > 0,
        coveredBy: coveredBy,
        candidates: candidates
      };
    });

    // 已选通道实际发出的全部通知对，按“对”聚合发出者。
    var emittedMap = new Map();
    selected.forEach(function (t) {
      t.pairs.forEach(function (p) {
        var k = pairKey(p[0], p[1]);
        if (!emittedMap.has(k)) {
          emittedMap.set(k, {
            from: p[0], to: p[1], key: k,
            allowed: config.allowedSet.has(k),
            requiredIndexes: [],
            emitters: []
          });
        }
        var rec = emittedMap.get(k);
        rec.emitters.push({ id: t.id, slot: t.slot });
        for (var ri = 0; ri < config.requiredKeys.length; ri++) {
          if (config.requiredKeys[ri] === k && rec.requiredIndexes.indexOf(ri) < 0) {
            rec.requiredIndexes.push(ri);
          }
        }
      });
    });
    var emitted = Array.from(emittedMap.values()).sort(function (a, b) {
      if (a.from !== b.from) return a.from < b.from ? -1 : 1;
      return a.to < b.to ? -1 : (a.to > b.to ? 1 : 0);
    });
    emitted.forEach(function (rec) {
      rec.emitters.sort(function (a, b) { return a.id - b.id; });
      rec.requiredIndexes.sort(function (a, b) { return a - b; });
    });

    // 槽位 -> 选中模板（用于机架渲染）。
    var slotAssignment = new Map();
    selected.forEach(function (t) { slotAssignment.set(t.slot, t.id); });

    return {
      ids: best.ids.slice(),
      sequence: best.ids.slice(),
      channelCount: best.ids.length,
      totalCost: best.cost,
      templates: selected,
      coverage: coverage,
      emitted: emitted,
      slotAssignment: slotAssignment,
      lockedInSolution: best.ids.filter(function (id) { return lockedSet.has(id); }).sort(function (a, b) { return a - b; })
    };
  }

  /** 无解诊断：逐对说明 + 最大覆盖努力方案 + 槽位互斥归因。 */
  function buildUnsat(config, dp, stats, lockedSet) {
    var requiredCount = config.required.length;

    // 找可达掩码中覆盖必报数最多的一个（同数取选中通道更少的前缀）。
    var bestMask = 0;
    var bestCand = null;
    dp.forEach(function (cand, mask) {
      var pop = popcount(mask);
      var bestPop = popcount(bestMask);
      if (pop > bestPop ||
          (pop === bestPop && (!bestCand || cand.ids.length < bestCand.ids.length ||
            (cand.ids.length === bestCand.ids.length && comparePlan(cand, bestCand) < 0)))) {
        bestMask = mask;
        bestCand = cand;
      }
    });

    var effortIds = bestCand ? bestCand.ids.slice() : [];
    var effortSet = new Set(effortIds);
    var effortSlot = new Map();
    effortIds.forEach(function (id) {
      var t = config.tplById.get(id);
      if (t) effortSlot.set(t.slot, id);
    });

    var pairDiagnosis = config.required.map(function (pair, i) {
      var bit = 1 << i;
      var key = config.requiredKeys[i];
      var inAllowed = config.allowedSet.has(key);
      var candidates = config.templates
        .filter(function (t) { return t.legal && (t.mask & bit) !== 0; })
        .sort(function (a, b) { return a.id - b.id; });

      var reasons = [];
      var status;
      if (candidates.length === 0) {
        status = 'no-channel';
        if (!inAllowed) {
          reasons.push('该必报关系本身不在许可表 allowed 中，而合法模板只允许发出许可表内的通知，因此没有任何可启用通道能覆盖它。');
        } else {
          reasons.push('许可表包含这对关系，但没有任何模板的 from×to 笛卡尔积覆盖它（方向固定，不能用反向模板顶替）。');
        }
      } else if ((bestMask & bit) !== 0) {
        status = 'covered-in-effort';
        reasons.push('在最大覆盖努力方案中该关系已被覆盖。');
      } else {
        status = 'slot-contention';
        reasons.push('存在可覆盖它的合法模板，但这些模板所在槽位与其他必报关系的必需通道冲突（每槽最多一份）。');
        candidates.forEach(function (t) {
          var occupantId = effortSlot.get(t.slot);
          if (occupantId !== undefined && occupantId !== t.id) {
            var occ = config.tplById.get(occupantId);
            var occPairs = occ ? maskPairLabels(config, occ.mask) : [];
            reasons.push('模板 #' + t.id + ' 位于槽位 ' + t.slot + '，而最大覆盖方案中该槽位已选 #' +
              occupantId + (occPairs.length ? '（它覆盖必报：' + occPairs.join('、') + '）' : '') +
              '；同一槽位最多一份模板，二者不能并存。');
          } else if (occupantId === t.id) {
            reasons.push('模板 #' + t.id + ' 已在努力方案中，却未计入该位（数据异常）。');
          } else {
            reasons.push('模板 #' + t.id + '（槽位 ' + t.slot + '）在努力方案中槽位空闲，但受全局最优覆盖组合限制未能同时选取。');
          }
        });
      }

      return {
        index: i,
        pair: pair,
        key: key,
        inAllowed: inAllowed,
        status: status,
        reasons: reasons,
        candidates: candidates.map(function (t) {
          return { id: t.id, slot: t.slot, cost: t.cost, locked: lockedSet.has(t.id), inEffort: effortSet.has(t.id) };
        })
      };
    });

    var uncoveredIndexes = [];
    for (var i = 0; i < requiredCount; i++) {
      if ((bestMask & (1 << i)) === 0) uncoveredIndexes.push(i);
    }

    var effortSolution = bestCand ? buildSolution(config, bestCand, lockedSet) : null;

    return {
      status: 'unsat',
      config: config,
      stats: stats,
      lockedIds: Array.from(lockedSet).sort(function (a, b) { return a - b; }),
      diagnosis: {
        pairDiagnosis: pairDiagnosis,
        bestMask: bestMask,
        coveredCount: popcount(bestMask),
        requiredCount: requiredCount,
        uncoveredIndexes: uncoveredIndexes,
        effort: effortSolution
      }
    };
  }

  function popcount(x) {
    var n = 0;
    while (x) { x &= x - 1; n++; }
    return n;
  }

  /** 把掩码中的必报位转成可读的 “发起→接收” 标签列表。 */
  function maskPairLabels(config, mask) {
    var labels = [];
    for (var i = 0; i < config.required.length; i++) {
      if (mask & (1 << i)) {
        var p = config.required[i];
        labels.push('第' + (i + 1) + '对 ' + p[0] + '→' + p[1]);
      }
    }
    return labels;
  }

  /** 把求解结果导出为可落盘的配置 JSON（页面“导出”按钮使用）。 */
  function exportConfig(result) {
    if (!result || result.status !== 'optimal') return null;
    var sol = result.solution;
    var slotMap = {};
    sol.templates.forEach(function (t) { slotMap[String(t.slot)] = t.id; });
    return {
      format: 'collision-channel-config/v1',
      generatedBy: 'collision-channel-compiler (exact DP)',
      objective: {
        channelCount: sol.channelCount,
        totalCost: sol.totalCost,
        templateIdSequence: sol.sequence
      },
      slots: slotMap,
      selectedTemplates: sol.templates.map(function (t) {
        return { id: t.id, slot: t.slot, from: t.from, to: t.to, cost: t.cost };
      }),
      requiredCoverage: sol.coverage.map(function (c) {
        return { from: c.pair[0], to: c.pair[1], coveredBy: c.coveredBy };
      }),
      locks: result.lockedIds
    };
  }

  return {
    MAX_TEMPLATES: MAX_TEMPLATES,
    MAX_REQUIRED: MAX_REQUIRED,
    MAX_SLOTS: MAX_SLOTS,
    normalize: normalize,
    compile: compile,
    comparePlan: comparePlan,
    compareIdSeq: compareIdSeq,
    pairKey: pairKey,
    exportConfig: exportConfig
  };
});
