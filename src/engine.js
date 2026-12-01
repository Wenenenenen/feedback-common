/*!
 * Affix Ticket Foundry —— 词缀票号精确账本引擎
 * ---------------------------------------------------------------
 * 零依赖、纯确定性、全程 BigInt。
 *
 * 领域规则（与 samples/affix-tickets.json 的「说明」一致）：
 *   - 至多 12 个家族、48 条词缀；词缀行 = [家族编号, 全局词缀编号, 名称, 点数, 权重, 标签]
 *   - 点数 0..128；点数筛选为闭区间，上限 <= 128；权重 1..1048575；标签字典至多 6 项
 *   - 每个家族至多选择 1 条词缀（也可以整条家族「不选」）
 *   - 整件选取条数落在 [pickMin, pickMax]（业务域 1..8）
 *   - 合计点数落在闭区间 [pointsMin, pointsMax]
 *   - 所选词缀的标签并集必须包含全部必备标签（导入的必备标签原样保留，
 *     即使没有任何词缀携带它——此时合法整件为 0，而不是悄悄删掉条件）
 *   - locked（锁定）词缀强制入选；disabled（禁用）词缀不得入选
 *
 * 计数模型：
 *   合法整件按「家族编号升序；每家族不选在前、选词按全局词缀编号升序」排列，
 *   每件占一个连续半开票号段 [start, end)，段长 = 所选词缀权重之积（BigInt）。
 *   总票数 T = Σ 合法整件权重积；每条词缀的入选票数 N_a = Σ 含 a 的合法整件权重积。
 *
 * 求解方法（自研，不使用抽样或任何现成组合计数库）：
 *   在家族序列上做状态 DP，状态 = (已选条数 k, 已合计点数 p, 必备标签覆盖位掩码 m)。
 *   反向后缀表 B[f][s] = 从家族 f 开始、在状态 s 下所有合法后缀的票权和；
 *   正向前缀表 F[f][s] = 到达家族 f 之前状态 s 的前缀票权和。
 *   N_a = Σ_s F[f][s] · w_a · B[f+1][s⊕a]。
 *   票号反查沿字典序决策树用各级票块大小逐位下钻，O(家族数 × 每家族选项数)。
 *
 * UMD：浏览器挂 window.AffixEngine；Node 下 module.exports。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AffixEngine = factory();
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var LIMITS = {
    maxFamilies: 12,
    maxAffixes: 48,
    maxTagDictionary: 6,
    minPick: 1,
    maxPick: 8,
    minPoint: 0,
    maxPoint: 128,
    minWeight: 1,
    maxWeight: 1048575
  };

  var ORDER_RULE =
    '家族按编号整数升序比较；每个家族内「不选」排在最前，选择项按全局词缀编号整数升序；' +
    '合法整件保持该字典序，每件分配连续半开票号段 [start,end)，段长为所选词缀权重乘积。';

  /* ---------------------------------------------------------------
   * 基础工具
   * --------------------------------------------------------------- */

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function cmpInt(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /** 把票号输入解析为非负十进制 BigInt；允许逗号/下划线/空白分组。 */
  function parseTicket(raw) {
    if (typeof raw !== 'string') return { ok: false, code: 'bad-ticket', message: '票号必须是十进制整数文本' };
    var cleaned = raw.replace(/[,\s_]/g, '');
    if (cleaned === '') {
      return { ok: false, code: 'bad-ticket', message: '请输入从 0 开始的十进制票号' };
    }
    if (!/^\d+$/.test(cleaned)) {
      return { ok: false, code: 'bad-ticket', message: '票号只能是非负十进制整数（数字 0–9），不要带负号、小数点或指数' };
    }
    if (cleaned.length > 2000) {
      return { ok: false, code: 'bad-ticket', message: '票号位数过多，请检查输入' };
    }
    try {
      return { ok: true, value: BigInt(cleaned), text: cleaned };
    } catch (e) {
      return { ok: false, code: 'bad-ticket', message: '票号无法解析为精确整数：' + e.message };
    }
  }

  /**
   * 解析条件里的整数输入。
   * 接受 number 或字符串；字符串按 JS 数值语法解析，因此 "1e2" 会正确得到 100
   * （而不是被 parseInt 截断成 1），但 "1.5"、""、"abc" 判为非法。
   */
  function parseIntegerField(raw) {
    if (raw === null || raw === undefined) return { ok: false, value: null };
    if (typeof raw === 'number') {
      return Number.isInteger(raw) && Number.isSafeInteger(raw)
        ? { ok: true, value: raw }
        : { ok: false, value: null };
    }
    if (typeof raw === 'bigint') {
      return raw >= BigInt(Number.MIN_SAFE_INTEGER) && raw <= BigInt(Number.MAX_SAFE_INTEGER)
        ? { ok: true, value: Number(raw) }
        : { ok: false, value: null };
    }
    var s = String(raw).trim();
    if (s === '') return { ok: false, value: null, empty: true };
    var n = Number(s);
    if (!Number.isFinite(n) || !Number.isInteger(n) || !Number.isSafeInteger(n)) {
      return { ok: false, value: null };
    }
    return { ok: true, value: n };
  }

  function groupDecimal(digits) {
    return String(digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /** 以万分之一（basis point）为单位的占比，向下取整；T=0 返回 null。 */
  function shareBasisPoints(numerator, total) {
    if (total === 0n) return null;
    return (numerator * 10000n) / total;
  }

  function formatBasisPoints(bp) {
    if (bp === null || bp === undefined) return '—';
    var s = bp.toString().padStart(5, '0'); // 例如 7142 -> "07142" => 71.42%
    return s.slice(0, -2) + '.' + s.slice(-2) + '%';
  }

  /* ---------------------------------------------------------------
   * 数据导入与规范化
   * --------------------------------------------------------------- */

  /**
   * 解析 samples/affix-tickets.json 同款结构（也接受已解析对象或 JSON 字符串）。
   * 结构级错误返回 { ok:false, errors:[{code,message,targets}] }；
   * 成功返回 { ok:true, data }，data 为规范化数据集。
   */
  function parseDataset(rawInput, sourceName) {
    var raw = rawInput;
    if (typeof rawInput === 'string') {
      try {
        raw = JSON.parse(rawInput);
      } catch (e) {
        return {
          ok: false,
          errors: [{ code: 'bad-json', message: 'JSON 解析失败：' + e.message, targets: [{ kind: 'import' }] }]
        };
      }
    }
    if (!isPlainObject(raw)) {
      return {
        ok: false,
        errors: [{ code: 'bad-root', message: '数据顶层必须是 JSON 对象（含 tags 与 affixes 数组）', targets: [{ kind: 'import' }] }]
      };
    }

    var errors = [];
    var warnings = [];
    var source = sourceName || '未命名数据';

    var rawTags = Array.isArray(raw.tags) ? raw.tags : [];
    if (!Array.isArray(raw.tags)) {
      warnings.push('未提供 tags 标签字典，已按词缀行内出现的标签建立字典。');
    }
    var tagNames = [];
    var tagSeen = new Map();
    function rememberTag(t) {
      var name = typeof t === 'string' ? t : String(t);
      if (!tagSeen.has(name)) { tagSeen.set(name, tagNames.length); tagNames.push(name); }
      return name;
    }
    rawTags.forEach(rememberTag);

    var rows = raw.affixes;
    if (!Array.isArray(rows)) {
      return {
        ok: false,
        errors: [{ code: 'no-affixes', message: '缺少 affixes 数组：词缀行必须放在 affixes 中', targets: [{ kind: 'import' }] }]
      };
    }
    if (rows.length === 0) {
      warnings.push('affixes 为空：当前没有任何词缀，将产生空票簿。');
    }

    var families = new Map(); // familyId(number) -> { id, affixes: [] }
    var affixById = new Map();
    var parsedAffixes = [];

    rows.forEach(function (row, idx) {
      var rowNo = idx + 1;
      var rowTarget = { kind: 'row', index: idx };
      if (!Array.isArray(row) || row.length < 6) {
        errors.push({
          code: 'bad-row',
          message: '第 ' + rowNo + ' 行词缀格式错误：应为 [家族编号, 全局词缀编号, 名称, 点数, 权重, 标签列表] 六个字段',
          targets: [rowTarget]
        });
        return;
      }
      var famIdRaw = row[0], affIdRaw = row[1], nameRaw = row[2];
      var pointsRaw = row[3], weightRaw = row[4], tagsRaw = row[5];

      var famId = typeof famIdRaw === 'number' ? famIdRaw : Number(famIdRaw);
      var affId = typeof affIdRaw === 'number' ? affIdRaw : Number(affIdRaw);
      if (!Number.isSafeInteger(famId) || famId < 0) {
        errors.push({ code: 'bad-family-id', message: '第 ' + rowNo + ' 行家族编号必须是非负安全整数（当前：' + JSON.stringify(famIdRaw) + '）', targets: [rowTarget] });
      }
      if (!Number.isSafeInteger(affId) || affId < 0) {
        errors.push({ code: 'bad-affix-id', message: '第 ' + rowNo + ' 行全局词缀编号必须是非负安全整数（当前：' + JSON.stringify(affIdRaw) + '）', targets: [rowTarget] });
      }
      if (affixById.has(affId)) {
        errors.push({ code: 'dup-affix-id', message: '全局词缀编号 #' + affId + ' 重复（第 ' + rowNo + ' 行）；全局编号必须唯一', targets: [rowTarget, { kind: 'affix', id: affId }] });
      }
      var name = typeof nameRaw === 'string' && nameRaw.trim() !== '' ? nameRaw : '词缀 #' + affId;
      var p = parseIntegerField(pointsRaw);
      if (!p.ok || p.value < LIMITS.minPoint || p.value > LIMITS.maxPoint) {
        errors.push({ code: 'bad-points', message: '第 ' + rowNo + ' 行（#' + affId + ' ' + name + '）点数必须是 0–128 的整数（当前：' + JSON.stringify(pointsRaw) + '）', targets: [rowTarget, { kind: 'affix', id: affId }] });
      }
      var w = parseIntegerField(weightRaw);
      if (!w.ok || w.value < LIMITS.minWeight || w.value > LIMITS.maxWeight) {
        errors.push({ code: 'bad-weight', message: '第 ' + rowNo + ' 行（#' + affId + ' ' + name + '）权重必须是 1–1048575 的整数（当前：' + JSON.stringify(weightRaw) + '）', targets: [rowTarget, { kind: 'affix', id: affId }] });
      }
      if (!Array.isArray(tagsRaw)) {
        errors.push({ code: 'bad-tags', message: '第 ' + rowNo + ' 行（#' + affId + ' ' + name + '）标签必须是字符串数组', targets: [rowTarget, { kind: 'affix', id: affId }] });
      }
      var tags = [];
      if (Array.isArray(tagsRaw)) {
        tagsRaw.forEach(function (t) {
          var tn = rememberTag(t);
          if (tags.indexOf(tn) === -1) tags.push(tn);
        });
      }

      if (errors.some(function (e) { return e.targets.indexOf(rowTarget) !== -1 && e.code.indexOf('bad-') === 0; }) &&
          (!Number.isSafeInteger(famId) || !Number.isSafeInteger(affId) || !p.ok || !w.ok || !Array.isArray(tagsRaw))) {
        // 该行有关键字段错误时不进入模型（错误已记录）
        return;
      }

      var affix = {
        familyId: famId,
        id: affId,
        name: name,
        points: p.ok ? p.value : 0,
        weightNumber: w.ok ? w.value : 1,
        weight: BigInt(w.ok ? w.value : 1),
        tags: tags
      };
      parsedAffixes.push(affix);
      if (!families.has(famId)) families.set(famId, { id: famId, affixes: [] });
      families.get(famId).affixes.push(affix);
      affixById.set(affId, affix);
    });

    if (tagNames.length > LIMITS.maxTagDictionary && rawTags.length === tagNames.length) {
      errors.push({
        code: 'too-many-tags',
        message: '标签字典最多 ' + LIMITS.maxTagDictionary + ' 项（当前 ' + tagNames.length + ' 项）',
        targets: [{ kind: 'field', field: 'require' }]
      });
    }

    var familyList = Array.from(families.values()).sort(function (a, b) { return cmpInt(a.id, b.id); });
    familyList.forEach(function (fam) {
      fam.affixes.sort(function (a, b) { return cmpInt(a.id, b.id); });
    });

    if (familyList.length > LIMITS.maxFamilies) {
      errors.push({
        code: 'too-many-families',
        message: '家族最多 ' + LIMITS.maxFamilies + ' 个（当前 ' + familyList.length + ' 个），请删减家族编号',
        targets: familyList.map(function (f) { return { kind: 'family', id: f.id }; })
      });
    }
    if (parsedAffixes.length > LIMITS.maxAffixes) {
      errors.push({
        code: 'too-many-affixes',
        message: '词缀最多 ' + LIMITS.maxAffixes + ' 条（当前 ' + parsedAffixes.length + ' 条），请删减词缀行',
        targets: parsedAffixes.slice(LIMITS.maxAffixes).map(function (a) { return { kind: 'affix', id: a.id }; })
      });
    }

    if (errors.length) return { ok: false, errors: errors, warnings: warnings };

    var data = {
      sourceName: source,
      tagNames: tagNames,
      tagIndex: tagSeen,
      families: familyList,
      familyById: new Map(familyList.map(function (f) { return [f.id, f]; })),
      affixById: affixById,
      affixCount: parsedAffixes.length,
      familyCount: familyList.length,
      raw: raw,
      conditionsFromRaw: conditionsFromRaw(raw)
    };
    return { ok: true, data: data, warnings: warnings };
  }

  /** 从导入 JSON 的条件字段构造表单输入（标量 pick 展开为 min=max）。 */
  function conditionsFromRaw(raw) {
    raw = isPlainObject(raw) ? raw : {};
    var pts = Array.isArray(raw.points) ? raw.points : [];
    function idList(v) {
      if (!Array.isArray(v)) return [];
      return v.map(function (x) { return parseIntegerField(x); })
        .filter(function (r) { return r.ok; })
        .map(function (r) { return r.value; });
    }
    var pick = raw.pick;
    var pickMin = pick === undefined ? LIMITS.minPick : pick;
    var pickMax = pick === undefined ? LIMITS.maxPick : pick;
    return {
      pickMin: pickMin,
      pickMax: pickMax,
      pointsMin: pts.length > 0 ? pts[0] : LIMITS.minPoint,
      pointsMax: pts.length > 1 ? pts[1] : LIMITS.maxPoint,
      require: Array.isArray(raw.require) ? raw.require.map(String) : [],
      locked: idList(raw.locked),
      disabled: idList(raw.disabled)
    };
  }

  /* ---------------------------------------------------------------
   * 条件校验（错误都带 targets，UI 据此指到具体输入框/词缀行）
   * --------------------------------------------------------------- */

  function validateConditions(ds, input) {
    var errors = [];
    var c = input || {};

    var pmn = parseIntegerField(c.pickMin);
    var pmx = parseIntegerField(c.pickMax);
    var plo = parseIntegerField(c.pointsMin);
    var phi = parseIntegerField(c.pointsMax);

    if (!pmn.ok || pmn.value < LIMITS.minPick || pmn.value > LIMITS.maxPick) {
      errors.push({
        code: 'pick-min-range',
        message: '选取条数下限必须是 ' + LIMITS.minPick + '–' + LIMITS.maxPick + ' 的整数（当前：' + displayRaw(c.pickMin) + '）',
        targets: [{ kind: 'field', field: 'pickMin' }]
      });
    }
    if (!pmx.ok || pmx.value < LIMITS.minPick || pmx.value > LIMITS.maxPick) {
      errors.push({
        code: 'pick-max-range',
        message: '选取条数上限必须是 ' + LIMITS.minPick + '–' + LIMITS.maxPick + ' 的整数（当前：' + displayRaw(c.pickMax) + '）',
        targets: [{ kind: 'field', field: 'pickMax' }]
      });
    }
    if (pmn.ok && pmx.ok && pmn.value > pmx.value) {
      errors.push({
        code: 'pick-reversed',
        message: '选取条数区间颠倒：下限 ' + pmn.value + ' 大于上限 ' + pmx.value + '',
        targets: [{ kind: 'field', field: 'pickMin' }, { kind: 'field', field: 'pickMax' }]
      });
    }
    if (!plo.ok || plo.value < LIMITS.minPoint || plo.value > LIMITS.maxPoint) {
      errors.push({
        code: 'points-min-range',
        message: '点数区间下限必须是 ' + LIMITS.minPoint + '–' + LIMITS.maxPoint + ' 的整数（当前：' + displayRaw(c.pointsMin) + '）',
        targets: [{ kind: 'field', field: 'pointsMin' }]
      });
    }
    if (!phi.ok || phi.value < LIMITS.minPoint || phi.value > LIMITS.maxPoint) {
      errors.push({
        code: 'points-max-range',
        message: '点数区间上限必须是 ' + LIMITS.minPoint + '–' + LIMITS.maxPoint + ' 的整数（当前：' + displayRaw(c.pointsMax) + '）',
        targets: [{ kind: 'field', field: 'pointsMax' }]
      });
    }
    if (plo.ok && phi.ok && plo.value > phi.value) {
      errors.push({
        code: 'points-reversed',
        message: '点数闭区间颠倒：下限 ' + plo.value + ' 大于上限 ' + phi.value + '',
        targets: [{ kind: 'field', field: 'pointsMin' }, { kind: 'field', field: 'pointsMax' }]
      });
    }

    var requireTags = [];
    if (Array.isArray(c.require)) {
      c.require.forEach(function (t) {
        var name = typeof t === 'string' ? t : String(t);
        if (requireTags.indexOf(name) === -1) requireTags.push(name);
      });
    }

    function idSet(v) {
      var out = [];
      if (Array.isArray(v)) {
        v.forEach(function (x) {
          var r = parseIntegerField(x);
          var id = r.ok ? r.value : (typeof x === 'number' ? x : Number(x));
          if (Number.isSafeInteger(id) && out.indexOf(id) === -1) out.push(id);
        });
      }
      return out;
    }
    var lockedIds = idSet(c.locked);
    var disabledIds = idSet(c.disabled);

    lockedIds.forEach(function (id) {
      if (!ds.affixById.has(id)) {
        errors.push({
          code: 'unknown-locked',
          message: '锁定编号 #' + id + ' 不存在于当前词缀数据中',
          targets: [{ kind: 'affix-id', id: id }]
        });
      }
    });
    disabledIds.forEach(function (id) {
      if (!ds.affixById.has(id)) {
        errors.push({
          code: 'unknown-disabled',
          message: '禁用编号 #' + id + ' 不存在于当前词缀数据中',
          targets: [{ kind: 'affix-id', id: id }]
        });
      }
    });

    var lockedSet = new Set(lockedIds);
    var disabledSet = new Set(disabledIds);

    // 锁定 + 禁用同一词缀
    lockedIds.forEach(function (id) {
      if (disabledSet.has(id) && ds.affixById.has(id)) {
        var a = ds.affixById.get(id);
        errors.push({
          code: 'lock-and-disable',
          message: '词缀 #' + id + ' ' + a.name + ' 同时被锁定和禁用，两个操作互斥，请取消其中一个',
          targets: [{ kind: 'affix', id: id }]
        });
      }
    });

    // 同一家族锁定两条 => 家族内「至多一条」的互斥冲突
    var locksByFamily = new Map();
    lockedIds.forEach(function (id) {
      var a = ds.affixById.get(id);
      if (!a) return;
      if (!locksByFamily.has(a.familyId)) locksByFamily.set(a.familyId, []);
      locksByFamily.get(a.familyId).push(a);
    });
    var lockMutexFamilies = [];
    locksByFamily.forEach(function (list, famId) {
      if (list.length >= 2) {
        lockMutexFamilies.push(famId);
        var ids = list.map(function (a) { return '#' + a.id; }).join('、');
        var names = list.map(function (a) { return a.name; }).join('、');
        var pair = '#' + list[0].id + ' 与 #' + list[1].id +
          (list[0].name || list[1].name ? '（' + list[0].name + '、' + list[1].name + '）' : '');
        errors.push({
          code: 'lock-mutex',
          message: '家族 ' + famId + ' 存在互斥锁定：' + pair + ' 同属一个家族，而每个家族至多选择一条词缀' +
            '（锁定编号 ' + ids + '，名称 ' + names + '）；请只保留一个锁定，或取消其中一条的锁定。',
          targets: list.map(function (a) { return { kind: 'affix', id: a.id }; })
        });
      }
    });

    // 锁定条数超过选取上限 => 不可能满足
    if (pmx.ok && lockedIds.length > pmx.value && lockMutexFamilies.length === 0) {
      errors.push({
        code: 'locks-exceed-pick',
        message: '已锁定 ' + lockedIds.length + ' 条词缀，超过选取条数上限 ' + pmx.value + '；锁定项也计入选取数',
        targets: lockedIds.map(function (id) { return { kind: 'affix', id: id }; }).concat([{ kind: 'field', field: 'pickMax' }])
      });
    }

    var cond = {
      pickMin: pmn.ok ? pmn.value : null,
      pickMax: pmx.ok ? pmx.value : null,
      pointsMin: plo.ok ? plo.value : null,
      pointsMax: phi.ok ? phi.value : null,
      requireTags: requireTags,
      lockedIds: lockedIds,
      disabledIds: disabledIds,
      lockedSet: lockedSet,
      disabledSet: disabledSet,
      locksByFamily: locksByFamily
    };
    return { ok: errors.length === 0, errors: errors, cond: cond };
  }

  function displayRaw(v) {
    if (v === undefined || v === null || v === '') return '空';
    return String(v);
  }

  /* ---------------------------------------------------------------
   * 核心求解：家族序列 DP + BigInt 票权
   * --------------------------------------------------------------- */

  function affixOption(a) {
    return { kind: 'affix', affix: a, factor: a.weight, dk: 1, dp: a.points, tm: a._reqMask || 0 };
  }
  var NONE_OPTION = { kind: 'none', affix: null, factor: 1n, dk: 0, dp: 0, tm: 0 };

  /**
   * 主入口：校验条件并计算账本。
   * @returns {{ok:false,errors:Array}|{ok:true,result:Object}}
   */
  function evaluate(ds, input) {
    var t0 = nowMs();
    var v = validateConditions(ds, input);
    if (!v.ok) return { ok: false, errors: v.errors };
    var c = v.cond;
    return { ok: true, result: solveValidated(ds, c, t0) };
  }

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
    return Date.now();
  }

  function solveValidated(ds, c, t0) {
    var Kmin = c.pickMin;
    var Kmax = c.pickMax;
    var pLo = c.pointsMin;
    var pHi = c.pointsMax;

    // 必备标签 -> 位；掩码只跟踪必备标签（字典里的其他标签不影响合法性）
    var reqIndex = new Map();
    c.requireTags.forEach(function (t, i) { if (!reqIndex.has(t)) reqIndex.set(t, i); });
    var R = reqIndex.size;
    var M = 1 << R;                 // R<=6（标签字典上限）；自定义标签过多时 Array 会很大，
    var P = pHi + 1;                // 但缺失标签会让所有掩码都无法满足，DP 结果自然为 0
    var Kdim = Kmax + 1;
    var S = Kdim * P * M;
    var reqAll = R === 0 ? 0 : M - 1;

    function enc(k, p, m) { return ((k * P + p) * M + m); }

    // 预计算每条词缀相对必备标签的覆盖掩码
    ds.families.forEach(function (fam) {
      fam.affixes.forEach(function (a) {
        var m = 0;
        a.tags.forEach(function (t) {
          var bit = reqIndex.get(t);
          if (bit !== undefined) m |= (1 << bit);
        });
        a._reqMask = m;
      });
    });

    // 每个家族的有效选项（顺序即票号字典序）
    var optionLists = ds.families.map(function (fam) {
      var lockedHere = c.locksByFamily.get(fam.id);
      if (lockedHere && lockedHere.length === 1) {
        // 锁定：该家族被强制为这条词缀（互斥/锁禁冲突已在校验阶段拦截）
        return [affixOption(lockedHere[0])];
      }
      var opts = [NONE_OPTION];
      fam.affixes.forEach(function (a) {
        if (!c.disabledSet.has(a.id)) opts.push(affixOption(a));
      });
      return opts;
    });

    var F = ds.families.length;
    var ZERO = 0n, ONE = 1n;

    // ---- 反向后缀表 B[f]：B[f][state] = 家族 f..F-1 的合法后缀票权和 ----
    // countLayers[f] 是同构的「合法整件件数」表（每个选项分支计 1，不乘权重），
    // 供票号反查时计算命中整件的 0 起序号。
    var backs = new Array(F + 1);
    var countLayers = new Array(F + 1);
    var bBase = new Array(S).fill(ZERO);
    var cBase = new Array(S).fill(ZERO);
    for (var k = 0; k <= Kmax; k++) {
      for (var p = 0; p <= pHi; p++) {
        for (var m = 0; m < M; m++) {
          var legal = k >= Kmin && k <= Kmax && p >= pLo && ((m & reqAll) === reqAll);
          if (legal) {
            var si = enc(k, p, m);
            bBase[si] = ONE;
            cBase[si] = ONE;
          }
        }
      }
    }
    backs[F] = bBase;
    countLayers[F] = cBase;
    var bNext = bBase;
    var cNext = cBase;
    for (var fi = F - 1; fi >= 0; fi--) {
      var opts = optionLists[fi];
      var bCur = new Array(S).fill(ZERO);
      var cCur = new Array(S).fill(ZERO);
      for (k = 0; k <= Kmax; k++) {
        for (p = 0; p <= pHi; p++) {
          var baseKP = k * P + p;
          for (m = 0; m < M; m++) {
            var curIdx = (baseKP * M + m);
            var sumW = ZERO, sumC = ZERO;
            for (var oi = 0; oi < opts.length; oi++) {
              var o = opts[oi];
              var nk = k + o.dk;
              if (nk > Kmax) continue; // 条数只增不减，超上限不可能回到区间
              var np = p + o.dp;
              if (np > pHi) continue;   // 点数非负，超上限不可能回到闭区间
              var nm = m | o.tm;
              var nextIdx = ((nk * P + np) * M + nm);
              sumW += o.factor * bNext[nextIdx];
              sumC += cNext[nextIdx]; // 每个选项分支都是一件，权重不参与件数
            }
            bCur[curIdx] = sumW;
            cCur[curIdx] = sumC;
          }
        }
      }
      backs[fi] = bCur;
      countLayers[fi] = cCur;
      bNext = bCur;
      cNext = cCur;
    }

    var initIdx = enc(0, 0, 0);
    var total = backs[0][initIdx];
    var itemCountBig = cNext[initIdx];
    var itemCount = Number(itemCountBig); // 上限 5^12=244,140,625 < 2^53，安全

    // ---- 正向前缀 DP，同时累计每条词缀的入选票数 N_a ----
    var numeratorMap = new Map();
    ds.affixById.forEach(function (a, id) { numeratorMap.set(id, ZERO); });

    var fwd = new Array(S).fill(ZERO);
    fwd[initIdx] = ONE;
    for (fi = 0; fi < F; fi++) {
      opts = optionLists[fi];
      var bAfter = backs[fi + 1];
      var fwdNext = new Array(S).fill(ZERO);
      for (k = 0; k <= Kmax; k++) {
        for (p = 0; p <= pHi; p++) {
          baseKP = k * P + p;
          for (m = 0; m < M; m++) {
            var fIdx = baseKP * M + m;
            var fv = fwd[fIdx];
            if (fv === ZERO) continue;
            for (oi = 0; oi < opts.length; oi++) {
              o = opts[oi];
              nk = k + o.dk;
              if (nk > Kmax) continue;
              np = p + o.dp;
              if (np > pHi) continue;
              nm = m | o.tm;
              nextIdx = ((nk * P + np) * M + nm);
              fwdNext[nextIdx] += fv * o.factor;
              if (o.kind === 'affix') {
                var suffix = bAfter[nextIdx];
                if (suffix !== ZERO) {
                  numeratorMap.set(o.affix.id,
                    numeratorMap.get(o.affix.id) + fv * o.factor * suffix);
                }
              }
            }
          }
        }
      }
      fwd = fwdNext;
    }

    var numerators = [];
    ds.families.forEach(function (fam) {
      fam.affixes.forEach(function (a) {
        numerators.push({
          familyId: fam.id,
          affixId: a.id,
          name: a.name,
          points: a.points,
          weight: a.weight,
          inclusion: numeratorMap.get(a.id) || ZERO
        });
      });
    });

    var result = {
      ds: ds,
      cond: c,
      optionLists: optionLists,
      familyIds: ds.families.map(function (f) { return f.id; }),
      F: F,
      Kmin: Kmin, Kmax: Kmax, pLo: pLo, pHi: pHi,
      P: P, M: M, R: R, enc: enc,
      backs: backs,
      countLayers: countLayers,
      total: total,
      itemCount: itemCount,
      itemCountText: itemCountBig.toString(),
      numerators: numerators,
      computeMs: Math.round((nowMs() - t0) * 100) / 100,
      orderRule: ORDER_RULE
    };

    result.resolveTicket = function (rawTicket) { return resolveTicket(result, rawTicket); };
    result.buildWitnessText = function (rawTicket) { return buildWitnessText(result, rawTicket); };
    result.buildWitnessJSON = function (rawTicket, query) { return buildWitnessJSON(result, rawTicket, query); };
    return result;
  }

  /* ---------------------------------------------------------------
   * 票号反查：沿字典序票块树精确下钻
   * --------------------------------------------------------------- */

  function resolveTicket(res, rawTicket) {
    var parsed = parseTicket(rawTicket);
    if (!parsed.ok) {
      return { ok: false, code: parsed.code, message: parsed.message, field: 'ticket' };
    }
    var q = parsed.value;
    if (res.total === 0n) {
      return {
        ok: false, code: 'no-ledger', ticket: q, total: 0n,
        message: '当前条件下没有合法整件，票簿未生成，无法查验票号。'
      };
    }
    if (q >= res.total) {
      var last = res.total - 1n;
      return {
        ok: false,
        code: 'out-of-range',
        ticket: q,
        total: res.total,
        maxValid: last,
        message: '票号 ' + q.toString() + ' 越界：票号从 0 起，合法票号为闭区间 [0, ' + last.toString() +
          ']（总票数 ' + res.total.toString() + '，半开账 [0, ' + res.total.toString() + ')）。请核对票号输入。',
        field: 'ticket'
      };
    }

    var Kmax = res.Kmax, pHi = res.pHi, enc = res.enc;
    var backs = res.backs;
    var k = 0, p = 0, m = 0;
    var prefixW = 1n;
    var cursor = q;       // 当前子树内的局部票号
    var start = 0n;       // 已跳过票块累加 => 最终整件的全局起点
    var ordinal = 0;      // 已跳过的合法整件数（0 起序号）
    var path = [];

    for (var fi = 0; fi < res.F; fi++) {
      var opts = res.optionLists[fi];
      var bNext = backs[fi + 1];
      var chosen = null;
      for (var oi = 0; oi < opts.length; oi++) {
        var o = opts[oi];
        var nk = k + o.dk;
        var np = p + o.dp;
        var nm = m | o.tm;
        var block = 0n, leafCount = 0n;
        if (nk <= Kmax && np <= pHi) {
          var nextIdx = enc(nk, np, nm);
          block = prefixW * o.factor * bNext[nextIdx];
          // 跳过的兄弟票块所含整件数，用于累计命中整件的 0 起序号
          leafCount = countLeaves(res, fi + 1, nk, np, nm);
        }
        if (cursor < block) { chosen = o; break; }
        cursor -= block;
        start += block;
        ordinal += Number(leafCount);
      }
      if (!chosen) {
        return { ok: false, code: 'internal', message: '票号下钻失败：票块划分与总票数不一致（引擎缺陷）', field: 'ticket' };
      }
      path.push({ familyId: res.familyIds[fi], option: chosen });
      k += chosen.dk;
      p += chosen.dp;
      m |= chosen.tm;
      prefixW *= chosen.factor;
    }

    var W = prefixW;
    var leafStart = start;
    var local = cursor;
    var leafEnd = leafStart + W;

    var choices = path.map(function (entry) {
      var o = entry.option;
      if (o.kind === 'none') return { familyId: entry.familyId, affix: null };
      var a = o.affix;
      return {
        familyId: entry.familyId,
        affix: {
          familyId: a.familyId, affixId: a.id, name: a.name,
          points: a.points, weight: a.weight.toString(), tags: a.tags.slice()
        }
      };
    });
    var selected = choices.filter(function (ch) { return ch.affix; }).map(function (ch) { return ch.affix; });
    var tagUnion = [];
    selected.forEach(function (a) { a.tags.forEach(function (t) { if (tagUnion.indexOf(t) === -1) tagUnion.push(t); }); });

    return {
      ok: true,
      ticket: q,
      ticketText: parsed.text,
      localIndex: local,
      ordinal: ordinal,
      range: { start: leafStart, end: leafEnd, size: W },
      item: {
        ordinal: ordinal,
        choices: choices,
        affixes: selected,
        pickCount: selected.length,
        pointsTotal: p,
        tagUnion: tagUnion,
        weight: W
      }
    };
  }

  /** 读取计数 DP 层：从 familyIndex 层、状态 (k,p,m) 出发的合法整件数（BigInt）。 */
  function countLeaves(res, familyIndex, k, p, m) {
    var layers = res.countLayers;
    if (!layers) return 0n;
    if (k > res.Kmax || p > res.pHi) return 0n;
    return layers[familyIndex][res.enc(k, p, m)];
  }

  /* ---------------------------------------------------------------
   * 见证导出（文本 + 结构化 JSON；所有 BigInt 均转十进制字符串）
   * --------------------------------------------------------------- */

  function condSummaryLines(res) {
    var c = res.cond;
    var locked = c.lockedIds.length
      ? c.lockedIds.map(function (id) { var a = res.ds.affixById.get(id); return '#' + id + (a ? ' ' + a.name : ''); }).join('、')
      : '无';
    var disabled = c.disabledIds.length
      ? c.disabledIds.map(function (id) { var a = res.ds.affixById.get(id); return '#' + id + (a ? ' ' + a.name : ''); }).join('、')
      : '无';
    return {
      pick: res.Kmin + '–' + res.Kmax,
      points: '[' + res.pLo + ', ' + res.pHi + ']',
      require: c.requireTags.length ? c.requireTags.join('、') : '无',
      locked: locked,
      disabled: disabled
    };
  }

  function buildWitnessText(res, rawTicket) {
    var s = condSummaryLines(res);
    var lines = [];
    lines.push('【词缀票号铸造所 · 出货校验见证】');
    lines.push('生成时间: ' + new Date().toISOString());
    lines.push('数据来源: ' + res.ds.sourceName + '（' + res.ds.familyCount + ' 个家族 / ' + res.ds.affixCount + ' 条词缀）');
    lines.push('条件: 选取条数=' + s.pick + '（业务域 1–8，每家族至多 1 条）');
    lines.push('合计点数区间: ' + s.points + '（闭区间）');
    lines.push('必备标签: ' + s.require + '（标签并集必须全部包含）');
    lines.push('锁定词缀: ' + s.locked);
    lines.push('禁用词缀: ' + s.disabled);
    lines.push('排序约定: ' + ORDER_RULE);
    lines.push('计算方式: 家族序列动态规划（状态=已选条数/合计点数/必备标签位掩码），全程 BigInt 精确整数；' +
      '整件票数=所选词缀权重乘积；总票数=全部合法整件票数之和；每条词缀入选票数=包含该词缀的合法整件票数之和；无抽样、无组合计数库。');
    lines.push('合法整件数 = ' + res.itemCountText);
    lines.push('合法整件总票数 = ' + res.total.toString());
    lines.push('分子（每条词缀的入选票数，按家族编号、词缀编号排列）:');
    res.numerators.forEach(function (n) {
      lines.push('  #' + n.affixId + ' ' + n.name + '（家族 ' + n.familyId + '，权重 ' + n.weight.toString() +
        '）入选票数=' + n.inclusion.toString());
    });

    if (rawTicket !== undefined && rawTicket !== null && String(rawTicket).trim() !== '') {
      var q = res.resolveTicket(rawTicket);
      var shown = parseTicket(rawTicket);
      lines.push('输入票号: ' + (shown.ok ? shown.text : String(rawTicket).trim()));
      if (q.ok) {
        var pieceText = q.item.affixes.map(function (a) { return '#' + a.affixId + ' ' + a.name; }).join(' + ') || '（家族均不选）';
        lines.push('查验结果: 命中第 ' + (q.ordinal + 1) + ' 件合法整件（0 起序号 ' + q.ordinal + '）');
        lines.push('整件构成: ' + pieceText);
        lines.push('合计点数: ' + q.item.pointsTotal + '；标签并集: ' + (q.item.tagUnion.join('、') || '无') +
          '；整件票数（权重乘积）=' + q.item.weight.toString());
        lines.push('半开区间: [' + q.range.start.toString() + ', ' + q.range.end.toString() +
          ')（件内票号 ' + q.localIndex.toString() + '）');
      } else {
        lines.push('查验结果: ' + q.message);
      }
    }
    return lines.join('\n');
  }

  function buildWitnessJSON(res, rawTicket, query) {
    var q = query || (rawTicket != null && String(rawTicket).trim() !== '' ? res.resolveTicket(rawTicket) : null);
    var payload = {
      witness: 'affix-ticket-foundry',
      version: 1,
      generatedAt: new Date().toISOString(),
      source: {
        name: res.ds.sourceName,
        familyCount: res.ds.familyCount,
        affixCount: res.ds.affixCount,
        tagDictionary: res.ds.tagNames.slice()
      },
      conditions: {
        pickMin: res.Kmin,
        pickMax: res.Kmax,
        pointsMin: res.pLo,
        pointsMax: res.pHi,
        pointsClosedInterval: true,
        requireTags: res.cond.requireTags.slice(),
        lockedAffixIds: res.cond.lockedIds.slice(),
        disabledAffixIds: res.cond.disabledIds.slice(),
        familyMaxOne: true,
        pickDomain: [LIMITS.minPick, LIMITS.maxPick],
        pointsDomain: [LIMITS.minPoint, LIMITS.maxPoint],
        weightDomain: [LIMITS.minWeight, LIMITS.maxWeight]
      },
      ordering: ORDER_RULE,
      arithmetic: {
        engine: 'family-sequence-dp-bigint-v1',
        itemTickets: 'product of selected affix weights',
        range: 'half-open [start,end)',
        sampling: false,
        combinationLibrary: false,
        computeMs: res.computeMs
      },
      totals: {
        legalItemCount: res.itemCount,
        legalItemCountText: res.itemCountText,
        totalTickets: res.total.toString()
      },
      numerators: res.numerators.map(function (n) {
        var bp = shareBasisPoints(n.inclusion, res.total);
        return {
          familyId: n.familyId,
          affixId: n.affixId,
          name: n.name,
          points: n.points,
          weight: n.weight.toString(),
          inclusionTickets: n.inclusion.toString(),
          shareBasisPointsFloor: bp === null ? null : bp.toString(),
          sharePercent: formatBasisPoints(bp)
        };
      }),
      ticketQuery: null
    };
    if (q) {
      if (q.ok) {
        payload.ticketQuery = {
          input: rawTicket == null ? '' : String(rawTicket),
          ticket: q.ticket.toString(),
          found: true,
          itemOrdinalZeroBased: q.ordinal,
          localIndexWithinItem: q.localIndex.toString(),
          range: { start: q.range.start.toString(), end: q.range.end.toString(), size: q.range.size.toString() },
          item: {
            familyChoices: q.item.choices.map(function (ch) {
              return { familyId: ch.familyId, affix: ch.affix ? {
                affixId: ch.affix.affixId, name: ch.affix.name, points: ch.affix.points,
                weight: ch.affix.weight, tags: ch.affix.tags
              } : null };
            }),
            affixIds: q.item.affixes.map(function (a) { return a.affixId; }),
            pointsTotal: q.item.pointsTotal,
            tagUnion: q.item.tagUnion,
            itemTickets: q.item.weight.toString()
          }
        };
      } else {
        payload.ticketQuery = {
          input: rawTicket == null ? '' : String(rawTicket),
          found: false,
          code: q.code,
          message: q.message,
          totalTickets: res.total.toString()
        };
      }
    }
    return payload;
  }

  return {
    LIMITS: LIMITS,
    ORDER_RULE: ORDER_RULE,
    parseDataset: parseDataset,
    conditionsFromRaw: conditionsFromRaw,
    validateConditions: validateConditions,
    evaluate: evaluate,
    solveValidated: solveValidated,
    parseTicket: parseTicket,
    parseIntegerField: parseIntegerField,
    groupDecimal: groupDecimal,
    shareBasisPoints: shareBasisPoints,
    formatBasisPoints: formatBasisPoints,
    buildWitnessText: buildWitnessText,
    buildWitnessJSON: buildWitnessJSON,
    // 供测试/自检使用的独立暴力枚举（简单笛卡尔积，逐件 BigInt 累加）
    bruteEnumerate: bruteEnumerate
  };

  /* ---------------------------------------------------------------
   * 独立暴力预言机（测试与页面「暴力复核」用；引擎主路径不调用它）
   * --------------------------------------------------------------- */
  function bruteEnumerate(ds, input) {
    var v = validateConditions(ds, input);
    if (!v.ok) return { ok: false, errors: v.errors };
    var c = v.cond;
    var orderedFamilies = ds.families; // 已按编号升序
    var items = [];
    var total = 0n;
    var num = new Map();
    ds.affixById.forEach(function (a, id) { num.set(id, 0n); });

    function familyOptions(fam) {
      var lockedHere = c.locksByFamily.get(fam.id);
      if (lockedHere && lockedHere.length === 1) return [lockedHere[0]];
      var opts = [null]; // 不选在前
      fam.affixes.forEach(function (a) { if (!c.disabledSet.has(a.id)) opts.push(a); });
      return opts;
    }

    function rec(fi, chosen, k, p, mask, w) {
      if (fi === orderedFamilies.length) {
        if (k < c.pickMin || k > c.pickMax) return;
        if (p < c.pointsMin || p > c.pointsMax) return;
        for (var i = 0; i < c.requireTags.length; i++) {
          var t = c.requireTags[i];
          var hit = chosen.some(function (a) { return a && a.tags.indexOf(t) !== -1; });
          if (!hit) return;
        }
        items.push({ affixes: chosen.filter(Boolean).slice(), weight: w });
        total += w;
        chosen.filter(Boolean).forEach(function (a) { num.set(a.id, num.get(a.id) + w); });
        return;
      }
      var opts = familyOptions(orderedFamilies[fi]);
      for (var oi = 0; oi < opts.length; oi++) {
        var a = opts[oi];
        if (a === null) {
          rec(fi + 1, chosen.concat([null]), k, p, mask, w);
        } else {
          if (k + 1 > c.pickMax) continue;
          if (p + a.points > c.pointsMax) continue;
          rec(fi + 1, chosen.concat([a]), k + 1, p + a.points, mask, w * a.weight);
        }
      }
    }
    rec(0, [], 0, 0, 0, 1n);

    // 按字典序生成的 items 即票号顺序；计算每件区间
    var cursor = 0n;
    items.forEach(function (it) {
      it.start = cursor;
      it.end = cursor + it.weight;
      cursor = it.end;
    });
    return {
      ok: true,
      total: total,
      itemCount: items.length,
      numerators: num,
      items: items
    };
  }
});
