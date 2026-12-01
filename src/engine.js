/*!
 * barrier-hazard-verifier engine
 * 多队列 GPU 同步与管线屏障风险校验核心（无任何 Vulkan 校验层依赖）。
 * Node 与浏览器共用：UMD 导出 module.exports / globalThis.BarrierEngine。
 * 规则来源：samples/barrier-hazard-cases.zip 内 convention.md（第 1-5 节）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BarrierEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var VERSION = '1.0.0';

  /* ============================ 常量与偏序 ============================ */

  var QUEUES = ['graphics', 'compute', 'transfer'];
  var QUEUE_LABEL = {
    graphics: '图形队列',
    compute: '计算队列',
    transfer: '传输队列'
  };
  var QUEUE_COLOR = {
    graphics: '#4f8cff',
    compute: '#22b07d',
    transfer: '#e8912d'
  };

  // 三条链的阶段偏序（TOP / BOTTOM 为共享端点）
  var CHAINS = {
    graphics: ['TOP_OF_PIPE', 'DRAW_INDIRECT', 'VERTEX_INPUT', 'VERTEX_SHADER',
      'FRAGMENT_SHADER', 'EARLY_FRAGMENT_TESTS', 'LATE_FRAGMENT_TESTS',
      'COLOR_ATTACHMENT_OUTPUT', 'BOTTOM_OF_PIPE'],
    compute: ['TOP_OF_PIPE', 'COMPUTE_SHADER', 'BOTTOM_OF_PIPE'],
    transfer: ['TOP_OF_PIPE', 'TRANSFER', 'BOTTOM_OF_PIPE']
  };

  // 全部具体阶段（TOP/BOTTOM 同名共享，去重）
  var CONCRETE_STAGES = ['TOP_OF_PIPE', 'DRAW_INDIRECT', 'VERTEX_INPUT', 'VERTEX_SHADER',
    'FRAGMENT_SHADER', 'EARLY_FRAGMENT_TESTS', 'LATE_FRAGMENT_TESTS',
    'COLOR_ATTACHMENT_OUTPUT', 'BOTTOM_OF_PIPE', 'COMPUTE_SHADER', 'TRANSFER'];
  var STAGE_INDEX = {};
  var STAGE_BIT = {};
  CONCRETE_STAGES.forEach(function (s, i) { STAGE_INDEX[s] = i; STAGE_BIT[s] = 1 << i; });

  var COMPOSITE_STAGES = ['ALL_GRAPHICS', 'ALL_COMMANDS'];

  // leMask[i]：所有满足 stage[i] <= t 的具体阶段 t 的位集（含自身）
  var leMask = CONCRETE_STAGES.map(function () { return 0; });
  Object.keys(CHAINS).forEach(function (q) {
    var chain = CHAINS[q];
    for (var i = 0; i < chain.length; i++) {
      for (var j = i; j < chain.length; j++) {
        leMask[STAGE_INDEX[chain[i]]] |= STAGE_BIT[chain[j]];
      }
    }
  });
  // geMask[i]：所有满足 m <= stage[i] 的阶段 m 的位集
  var geMask = CONCRETE_STAGES.map(function () { return 0; });
  for (var i = 0; i < CONCRETE_STAGES.length; i++) {
    for (var j = 0; j < CONCRETE_STAGES.length; j++) {
      if (leMask[i] & STAGE_BIT[CONCRETE_STAGES[j]]) geMask[j] |= STAGE_BIT[CONCRETE_STAGES[i]];
    }
  }

  var ACCESS_TYPES = ['INDIRECT_COMMAND_READ', 'INDEX_READ', 'VERTEX_ATTRIBUTE_READ',
    'UNIFORM_READ', 'SHADER_READ', 'SHADER_WRITE', 'COLOR_ATTACHMENT_READ',
    'COLOR_ATTACHMENT_WRITE', 'DEPTH_STENCIL_READ', 'DEPTH_STENCIL_WRITE',
    'TRANSFER_READ', 'TRANSFER_WRITE'];
  var ACCESS_SET = {};
  ACCESS_TYPES.forEach(function (a) { ACCESS_SET[a] = true; });
  var READ_ACCESS = {
    INDIRECT_COMMAND_READ: 1, INDEX_READ: 1, VERTEX_ATTRIBUTE_READ: 1,
    UNIFORM_READ: 1, SHADER_READ: 1, COLOR_ATTACHMENT_READ: 1,
    DEPTH_STENCIL_READ: 1, TRANSFER_READ: 1
  };
  var WRITE_ACCESS = {
    SHADER_WRITE: 1, COLOR_ATTACHMENT_WRITE: 1, DEPTH_STENCIL_WRITE: 1, TRANSFER_WRITE: 1
  };

  // 阶段 -> 合法访存类型（约定第 2 节）
  var LEGAL_STAGE_ACCESS = {
    DRAW_INDIRECT: ['INDIRECT_COMMAND_READ'],
    VERTEX_INPUT: ['INDEX_READ', 'VERTEX_ATTRIBUTE_READ'],
    VERTEX_SHADER: ['UNIFORM_READ', 'SHADER_READ', 'SHADER_WRITE'],
    FRAGMENT_SHADER: ['UNIFORM_READ', 'SHADER_READ', 'SHADER_WRITE'],
    COMPUTE_SHADER: ['UNIFORM_READ', 'SHADER_READ', 'SHADER_WRITE'],
    EARLY_FRAGMENT_TESTS: ['DEPTH_STENCIL_READ', 'DEPTH_STENCIL_WRITE'],
    LATE_FRAGMENT_TESTS: ['DEPTH_STENCIL_READ', 'DEPTH_STENCIL_WRITE'],
    COLOR_ATTACHMENT_OUTPUT: ['COLOR_ATTACHMENT_READ', 'COLOR_ATTACHMENT_WRITE'],
    TRANSFER: ['TRANSFER_READ', 'TRANSFER_WRITE']
  };

  var LAYOUTS = ['UNDEFINED', 'GENERAL', 'COLOR_ATTACHMENT', 'DEPTH_STENCIL_ATTACHMENT',
    'SHADER_READ_ONLY', 'TRANSFER_SRC', 'TRANSFER_DST', 'PRESENT'];
  var LAYOUT_SET = {};
  LAYOUTS.forEach(function (l) { LAYOUT_SET[l] = true; });

  // 问题码元数据：tone 用于界面配色；queueFixable 表示能否仅靠队内屏障修补
  var FINDING_META = {
    RAW_HAZARD: { label: 'RAW 先写后读', tone: 'critical', queueFixable: true },
    WAW_HAZARD: { label: 'WAW 先写后写', tone: 'critical', queueFixable: true },
    WAR_HAZARD: { label: 'WAR 先读后写', tone: 'warning', queueFixable: true },
    ALIAS_OVERLAP: { label: '堆内存别名重叠', tone: 'critical', queueFixable: true },
    LAYOUT_MISMATCH: { label: '子资源布局不匹配', tone: 'critical', queueFixable: true },
    UNINITIALIZED_READ: { label: 'UNDEFINED 未初始化读', tone: 'critical', queueFixable: false },
    CROSS_QUEUE_UNSYNCED: { label: '跨队列冲突无同步', tone: 'critical', queueFixable: false },
    SEMAPHORE_UNSATISFIED: { label: '信号量等待无满足发信', tone: 'critical', queueFixable: false },
    SEMAPHORE_DEADLOCK: { label: '时间线信号量死锁环', tone: 'critical', queueFixable: false },
    INVALID_STAGE_ACCESS: { label: '非法阶段-访存组合', tone: 'input', queueFixable: false },
    BAD_ENUM: { label: '未知枚举值', tone: 'input', queueFixable: false },
    SUBRESOURCE_OUT_OF_BOUNDS: { label: '子资源越界', tone: 'input', queueFixable: false },
    BUFFER_RANGE_OUT_OF_BOUNDS: { label: '缓冲字节区间越界', tone: 'input', queueFixable: false },
    RESOURCE_SPEC_VIOLATION: { label: '资源规格违反约定', tone: 'input', queueFixable: false },
    UNKNOWN_RESOURCE: { label: '引用了不存在的资源', tone: 'input', queueFixable: false },
    UNKNOWN_SEMAPHORE: { label: '引用了不存在的信号量', tone: 'input', queueFixable: false },
    UNKNOWN_HEAP: { label: '引用了未声明的堆', tone: 'input', queueFixable: false },
    UNKNOWN_QUEUE: { label: '未知队列', tone: 'input', queueFixable: false },
    SIGNAL_BAD_VALUE: { label: '信号值非法', tone: 'input', queueFixable: false },
    SIGNAL_DUPLICATE: { label: '重复降序发信（重复值）', tone: 'input', queueFixable: false },
    SIGNAL_DESCENDING: { label: '重复降序发信（降序）', tone: 'input', queueFixable: false },
    DUPLICATE_COMMAND_ID: { label: '命令号重复', tone: 'warning', queueFixable: false }
  };

  var REPAIR_CODES = { RAW_HAZARD: 1, WAW_HAZARD: 1, WAR_HAZARD: 1, ALIAS_OVERLAP: 1, LAYOUT_MISMATCH: 1 };

  /* ============================ 工具函数 ============================ */

  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  function isInt(n) { return typeof n === 'number' && Number.isInteger(n); }
  function num(v, dflt) { return typeof v === 'number' && isFinite(v) ? v : dflt; }
  function nowMs() {
    if (typeof performance !== 'undefined' && performance.now) return performance.now();
    return Date.now();
  }
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function uniq(arr) {
    var seen = {}; var out = [];
    arr.forEach(function (x) { if (x !== undefined && x !== null && !seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }
  function bitNames(bits) {
    var out = [];
    CONCRETE_STAGES.forEach(function (s, i) { if (bits & (1 << i)) out.push(s); });
    return out;
  }

  // 把阶段 token 列表展开为具体阶段位集；未知 token 收集到 unknown
  function expandStageTokens(tokens, queue) {
    var bits = 0; var unknown = [];
    (tokens || []).forEach(function (tok) {
      if (typeof tok !== 'string') { unknown.push(String(tok)); return; }
      if (STAGE_BIT[tok] !== undefined) bits |= STAGE_BIT[tok];
      else if (tok === 'ALL_GRAPHICS') CHAINS.graphics.slice(1, -1).forEach(function (s) { bits |= STAGE_BIT[s]; });
      else if (tok === 'ALL_COMMANDS') (CHAINS[queue] || CHAINS.graphics).forEach(function (s) { bits |= STAGE_BIT[s]; });
      else unknown.push(tok);
    });
    return { bits: bits, unknown: unknown };
  }

  // srcStageMask 是否覆盖事件阶段集（规则：eventStage <= mask 中某阶段）
  function srcMaskCovers(maskBits, eventStageBits) {
    var b = eventStageBits;
    while (b) {
      var low = b & -b;
      var idx = Math.log2(low);
      if (leMask[idx] & maskBits) return true;
      b -= low;
    }
    return false;
  }
  // dstStageMask 是否覆盖事件阶段集（规则：mask 中某阶段 <= eventStage）
  function dstMaskCovers(maskBits, eventStageBits) {
    var b = eventStageBits;
    while (b) {
      var low = b & -b;
      var idx = Math.log2(low);
      if (geMask[idx] & maskBits) return true;
      b -= low;
    }
    return false;
  }
  // 屏障链接衔接：B1.dst 与 B2.src 存在 s1 <= s2
  function chainMasksLink(dstBits1, srcBits2) {
    var fwd = 0;
    var b = dstBits1;
    while (b) { var low = b & -b; fwd |= leMask[Math.log2(low)]; b -= low; }
    return (fwd & srcBits2) !== 0;
  }

  function stageAccessLegal(stageToken, access, queue) {
    if (LEGAL_STAGE_ACCESS[stageToken]) return LEGAL_STAGE_ACCESS[stageToken].indexOf(access) >= 0;
    if (stageToken === 'ALL_GRAPHICS') {
      return CHAINS.graphics.slice(1, -1).some(function (s) {
        return LEGAL_STAGE_ACCESS[s] && LEGAL_STAGE_ACCESS[s].indexOf(access) >= 0;
      });
    }
    if (stageToken === 'ALL_COMMANDS') {
      return (CHAINS[queue] || CHAINS.graphics).some(function (s) {
        return LEGAL_STAGE_ACCESS[s] && LEGAL_STAGE_ACCESS[s].indexOf(access) >= 0;
      });
    }
    return false; // TOP_OF_PIPE / BOTTOM_OF_PIPE / 未知阶段均不允许携带访存
  }

  function parseJSON(text) {
    try {
      var doc = JSON.parse(text);
      if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
        return { doc: null, error: 'JSON 顶层必须是对象（case 文档）' };
      }
      return { doc: doc, error: null };
    } catch (e) {
      return { doc: null, error: 'JSON 解析失败：' + (e && e.message ? e.message : String(e)) };
    }
  }
  function toJSON(doc) { return JSON.stringify(doc, null, 2) + '\n'; }

  /* ============================ 主分析 ============================ */

  function analyze(input) {
    var tStart = nowMs();
    var doc = input || {};

    var findings = [];
    var links = [];
    var coveredChains = [];
    var fSeq = 0, lSeq = 0, chainSeq = 0;
    var sortSeq = 0;

    function addFinding(code, p) {
      var meta = FINDING_META[code] || { label: code, tone: 'critical', queueFixable: false };
      var f = {
        id: 'F' + String(++fSeq).padStart(3, '0'),
        code: code,
        kind: p.kind || code,
        label: meta.label,
        tone: p.tone || meta.tone || 'critical',
        severity: p.severity || 'error',
        message: p.message,
        reason: p.reason || p.message,
        fixableInQueue: p.fixableInQueue !== undefined ? p.fixableInQueue : !!meta.queueFixable,
        queue: p.queue || null,
        submissionId: p.submissionId || null,
        commandId: p.commandId || null,
        si: p.si !== undefined ? p.si : null,
        ci: p.ci !== undefined ? p.ci : null,
        ai: p.ai !== undefined ? p.ai : null,
        resource: p.resource || null,
        subresource: p.subresource || null,
        endpoints: p.endpoints || null,
        chain: p.chain || null,
        cycle: p.cycle || null,
        repair: p.repair || null,
        sort: p.sort !== undefined ? p.sort : 1e9 + (++sortSeq)
      };
      findings.push(f);
      return f;
    }

    function addLink(p) {
      var l = {
        id: 'L' + String(++lSeq).padStart(3, '0'),
        findingId: p.findingId || null,
        kind: p.kind, code: p.code || p.kind,
        status: p.status || 'risk',
        fromEp: p.fromEp || null, toEp: p.toEp || null,
        fromUid: p.fromUid || null, toUid: p.toUid || null,
        fromSubKey: p.fromSubKey || null, toSubKey: p.toSubKey || null,
        crossQueue: !!p.crossQueue,
        label: p.label || ''
      };
      links.push(l);
      return l;
    }

    /* ---------- 资源 / 堆 / 信号量索引与校验 ---------- */
    var heaps = {};
    (doc.heaps || []).forEach(function (h, hi) {
      if (!h || typeof h.id !== 'string') {
        addFinding('BAD_ENUM', { message: 'heaps[' + hi + '] 缺少字符串 id', sort: 1000 + hi });
        return;
      }
      heaps[h.id] = { raw: h, id: h.id, sizeBytes: num(h.sizeBytes, 0) };
    });

    var resources = {};
    var resourceList = [];
    (doc.resources || []).forEach(function (r, ri) {
      if (!r || typeof r.id !== 'string') {
        addFinding('BAD_ENUM', { message: 'resources[' + ri + '] 缺少字符串 id', sort: 2000 + ri });
        return;
      }
      var idx = { raw: r, id: r.id, type: r.type };
      if (r.type !== 'image' && r.type !== 'buffer') {
        addFinding('BAD_ENUM', {
          code: 'BAD_ENUM', commandId: r.id, resource: r.id,
          message: '资源 ' + r.id + ' 的 type="' + r.type + '" 非法（仅支持 image/buffer）',
          sort: 2000 + ri
        });
      }
      if (r.heapId !== undefined && r.heapId !== null) {
        if (!heaps[r.heapId]) {
          addFinding('UNKNOWN_HEAP', {
            commandId: r.id, resource: r.id,
            message: '资源 ' + r.id + ' 绑定了未在 heaps 中声明的 heapId="' + r.heapId + '"',
            sort: 2000 + ri
          });
        } else {
          idx.heapId = r.heapId;
          idx.heapOffset = num(r.heapOffset, 0);
          idx.physSize = num(r.byteSize != null ? r.byteSize : r.byteSizeHeap, 0);
        }
      }
      if (r.type === 'image') {
        idx.mipLevels = isInt(r.mipLevels) && r.mipLevels > 0 ? r.mipLevels : 0;
        idx.arrayLayers = isInt(r.arrayLayers) && r.arrayLayers > 0 ? r.arrayLayers : 0;
        if (!idx.mipLevels || !idx.arrayLayers) {
          addFinding('RESOURCE_SPEC_VIOLATION', {
            commandId: r.id, resource: r.id,
            message: '贴图 ' + r.id + ' 的 mipLevels/arrayLayers 必须为正整数（得到 ' +
              r.mipLevels + ' / ' + r.arrayLayers + '）', sort: 2000 + ri
          });
        } else if (idx.mipLevels * idx.arrayLayers > 64) {
          addFinding('RESOURCE_SPEC_VIOLATION', {
            commandId: r.id, resource: r.id,
            subresource: idx.mipLevels + '×' + idx.arrayLayers,
            message: '贴图 ' + r.id + ' 的 (mipLevels×arrayLayers)=' +
              (idx.mipLevels * idx.arrayLayers) + ' 超过约定上限 64', sort: 2000 + ri
          });
        }
        idx.layoutState = {};
        var init = Array.isArray(r.initialLayouts) ? r.initialLayouts : [];
        for (var m = 0; m < idx.mipLevels; m++) {
          for (var ly = 0; ly < idx.arrayLayers; ly++) {
            var lay = init[m] && init[m][ly] ? init[m][ly] : 'UNDEFINED';
            if (LAYOUT_SET[lay] === undefined) {
              addFinding('BAD_ENUM', {
                commandId: r.id, resource: r.id,
                subresource: 'mip' + m + '/layer' + ly,
                message: '贴图 ' + r.id + ' 的初始布局 "' + lay + '" 不在合法布局枚举内',
                sort: 2000 + ri
              });
              lay = 'UNDEFINED';
            }
            idx.layoutState[m + ':' + ly] = { layout: lay, initialized: lay !== 'UNDEFINED' };
          }
        }
      } else if (r.type === 'buffer') {
        idx.byteSize = isInt(r.byteSize) && r.byteSize >= 0 ? r.byteSize : -1;
        if (idx.byteSize < 0) {
          addFinding('RESOURCE_SPEC_VIOLATION', {
            commandId: r.id, resource: r.id,
            message: '缓冲 ' + r.id + ' 的 byteSize 非法：' + r.byteSize, sort: 2000 + ri
          });
        }
      }
      resources[r.id] = idx;
      resourceList.push(idx);
    });

    var semaphores = {};
    var semList = [];
    (doc.semaphores || []).forEach(function (s, si) {
      if (!s || typeof s.id !== 'string') {
        addFinding('BAD_ENUM', { message: 'semaphores[' + si + '] 缺少字符串 id', sort: 3000 + si });
        return;
      }
      var rec = { id: s.id, initialValue: isInt(s.initialValue) ? s.initialValue : 0, raw: s };
      semaphores[s.id] = rec;
      semList.push(rec);
    });

    /* ---------- 提交、信号单调校验、等待记录 ---------- */
    var subs = [];
    var signalRecs = [];
    var waitRecs = [];
    var lastSignalValue = {}; // semId -> {value, si, gi, subId}
    var commandIdsSeen = {};

    (doc.submissions || []).forEach(function (sub, si) {
      if (!sub || typeof sub !== 'object') {
        addFinding('BAD_ENUM', { message: 'submissions[' + si + '] 不是对象', sort: 4000 + si });
        subs.push({ si: si, id: 'sub_' + si, queue: null, raw: sub || {} });
        return;
      }
      var q = QUEUES.indexOf(sub.queue) >= 0 ? sub.queue : null;
      if (!q) {
        addFinding('UNKNOWN_QUEUE', {
          submissionId: sub.id, si: si, commandId: sub.id,
          message: '提交 ' + (sub.id || ('#' + si)) + ' 的 queue="' + sub.queue +
            '" 非法（仅支持 graphics/compute/transfer），该提交不参与泳道分析',
          sort: 4000 + si
        });
      }
      var subRec = { si: si, id: typeof sub.id === 'string' ? sub.id : ('sub_' + si), queue: q, raw: sub };
      subs.push(subRec);

      (sub.signals || []).forEach(function (sig, gi) {
        var semId = sig && sig.sem;
        var sem = semaphores[semId];
        if (!sem) {
          addFinding('UNKNOWN_SEMAPHORE', {
            queue: q, submissionId: subRec.id, si: si, commandId: subRec.id,
            message: '提交 ' + subRec.id + ' 的第 ' + (gi + 1) + ' 个 signal 引用了未声明信号量 "' + semId + '"',
            sort: 4100 + si * 100 + gi
          });
        }
        var stageTok = sig && sig.stage;
        if (typeof stageTok !== 'string' || (STAGE_BIT[stageTok] === undefined &&
          COMPOSITE_STAGES.indexOf(stageTok) < 0)) {
          addFinding('BAD_ENUM', {
            queue: q, submissionId: subRec.id, si: si, commandId: subRec.id,
            message: '提交 ' + subRec.id + ' 的 signal(' + semId + ') stage="' + stageTok + '" 不是合法阶段',
            sort: 4100 + si * 100 + gi
          });
        }
        var val = sig ? sig.value : undefined;
        var srec = { sem: semId, value: val, stage: stageTok, si: si, gi: gi, subId: subRec.id, queue: q };
        signalRecs.push(srec);
        if (!isInt(val)) {
          addFinding('SIGNAL_BAD_VALUE', {
            queue: q, submissionId: subRec.id, si: si, commandId: subRec.id,
            message: '提交 ' + subRec.id + ' 对信号量 ' + semId + ' 的 signal.value="' + val +
              '" 不是整数（命令/提交号 ' + subRec.id + '）', sort: 4100 + si * 100 + gi
          });
        } else if (sem && val <= sem.initialValue) {
          addFinding('SIGNAL_BAD_VALUE', {
            queue: q, submissionId: subRec.id, si: si, commandId: subRec.id,
            message: '提交 ' + subRec.id + ' 对信号量 ' + semId + ' 的发信值 ' + val +
              ' 必须严格大于 initialValue=' + sem.initialValue, sort: 4100 + si * 100 + gi
          });
        }
        if (sem) {
          var prev = lastSignalValue[semId];
          if (prev && isInt(val)) {
            if (val === prev.value) {
              addFinding('SIGNAL_DUPLICATE', {
                queue: q, submissionId: subRec.id, si: si, commandId: subRec.id,
                message: '信号量 ' + semId + ' 出现重复发信值 ' + val +
              '（前一次在提交 ' + prev.subId + '，本次在提交 ' + subRec.id +
              '）；时间线信号量发信值必须严格递增', sort: 4100 + si * 100 + gi,
                repair: null
              });
            } else if (val < prev.value) {
              addFinding('SIGNAL_DESCENDING', {
                queue: q, submissionId: subRec.id, si: si, commandId: subRec.id,
                message: '信号量 ' + semId + ' 的发信值降序：提交 ' + prev.subId + ' 发 ' + prev.value +
                  '，提交 ' + subRec.id + ' 发 ' + val + '；重复/降序发信按非法输入拒收',
                sort: 4100 + si * 100 + gi
              });
            }
          }
          if (isInt(val)) lastSignalValue[semId] = { value: val, si: si, gi: gi, subId: subRec.id };
        }
      });

      (sub.waits || []).forEach(function (w, wi) {
        var semId = w && w.sem;
        if (!semaphores[semId]) {
          addFinding('UNKNOWN_SEMAPHORE', {
            queue: q, submissionId: subRec.id, si: si, commandId: subRec.id,
            message: '提交 ' + subRec.id + ' 的第 ' + (wi + 1) + ' 个 wait 引用了未声明信号量 "' + semId + '"',
            sort: 4200 + si * 100 + wi
          });
        }
        var stageTok = w && w.stage;
        if (typeof stageTok !== 'string' || (STAGE_BIT[stageTok] === undefined &&
          COMPOSITE_STAGES.indexOf(stageTok) < 0)) {
          addFinding('BAD_ENUM', {
            queue: q, submissionId: subRec.id, si: si, commandId: subRec.id,
            message: '提交 ' + subRec.id + ' 的 wait(' + semId + ') stage="' + stageTok + '" 不是合法阶段',
            sort: 4200 + si * 100 + wi
          });
        }
        waitRecs.push({
          sem: semId, value: w ? w.value : undefined, stage: stageTok,
          si: si, wi: wi, subId: subRec.id, queue: q
        });
      });
    });

    /* ---------- 按队列展平命令、校验并构建事件/屏障节点 ---------- */
    var qCtx = {};
    QUEUES.forEach(function (q) { qCtx[q] = { records: [], barriers: [], events: [], byKey: {} }; });
    var totalCommands = 0, totalBarriers = 0, totalAccesses = 0;

    subs.forEach(function (sub) {
      var q = sub.queue;
      if (!q) return;
      var ctx = qCtx[q];
      (sub.raw.commands || []).forEach(function (cmd, ci) {
        totalCommands++;
        var id = (cmd && typeof cmd.id === 'string' && cmd.id) ? cmd.id : (sub.id + '#' + ci);
        if (commandIdsSeen[id]) {
          addFinding('DUPLICATE_COMMAND_ID', {
            queue: q, submissionId: sub.id, si: sub.si, ci: ci, commandId: id,
            message: '命令号 "' + id + '" 在文档中重复（位置：提交 ' + sub.id + ' 第 ' + (ci + 1) + ' 条）',
            sort: 5000 + sub.si * 100 + ci
          });
        }
        commandIdsSeen[id] = (commandIdsSeen[id] || 0) + 1;

        var rec = {
          q: q, si: sub.si, subId: sub.id, ci: ci, cmd: cmd || {},
          id: id, ord: ctx.records.length, isBarrier: !!(cmd && cmd.type === 'barrier')
        };
        ctx.records.push(rec);

        if (rec.isBarrier) {
          totalBarriers++;
          buildBarrierNode(rec);
        } else if (cmd && Array.isArray(cmd.accesses)) {
          cmd.accesses.forEach(function (acc, ai) {
            totalAccesses++;
            var ev = buildAccessEvent(rec, acc, ai);
            if (ev) ctx.events.push(ev);
          });
        }
      });
    });

    function locOf(rec) {
      return { queue: rec.q, submissionId: rec.subId, si: rec.si, ci: rec.ci, commandId: rec.id };
    }

    function checkMaskTokens(tokens, rec, side) {
      var ex = expandStageTokens(tokens, rec.q);
      ex.unknown.forEach(function (tok) {
        addFinding('BAD_ENUM', Object.assign({
          message: '屏障 ' + rec.id + ' 的 ' + side + 'StageMask 含未知阶段 "' + tok + '"'
        }, locOf(rec), { sort: 6000 + rec.ord }));
      });
      return ex.bits;
    }

    function checkAccessMaskTokens(mask, rec, where) {
      (mask || []).forEach(function (a) {
        if (!ACCESS_SET[a]) {
          addFinding('BAD_ENUM', Object.assign({
            message: '屏障 ' + rec.id + ' 的 ' + where + ' 含未知访存类型 "' + a + '"'
          }, locOf(rec), { sort: 6000 + rec.ord }));
        }
      });
    }

    // 屏障阶段掩码 × 访存掩码的合法组合核对（约定第 2 节）
    function checkBarrierSideLegality(rec, stageBits, entries, side) {
      var onlyEnds = (stageBits & ~(STAGE_BIT.TOP_OF_PIPE | STAGE_BIT.BOTTOM_OF_PIPE)) === 0;
      entries.forEach(function (e) {
        var mask = side === 'src' ? e.srcAccessMask : e.dstAccessMask;
        if (!Array.isArray(mask)) return;
        checkAccessMaskTokens(mask, rec, side + 'AccessMask');
        if (mask.length === 0) return;
        if (onlyEnds) {
          addFinding('INVALID_STAGE_ACCESS', Object.assign({
            resource: e.resource || null,
            message: '屏障 ' + rec.id + ' 的 ' + side + 'StageMask 仅含 TOP/BOTTOM_OF_PIPE，' +
              '不允许携带非空 ' + side + 'AccessMask=' + JSON.stringify(mask)
          }, locOf(rec), { sort: 6000 + rec.ord }));
          return;
        }
        mask.forEach(function (acc) {
          if (!ACCESS_SET[acc]) return;
          var ok = bitNames(stageBits).some(function (st) { return stageAccessLegal(st, acc, rec.q); });
          if (!ok) {
            addFinding('INVALID_STAGE_ACCESS', Object.assign({
              resource: e.resource || null,
              message: '屏障 ' + rec.id + ' 的 ' + side +
                ' 侧阶段掩码 ' + JSON.stringify(bitNames(stageBits)) +
                ' 与访存类型 ' + acc + ' 不是合法组合（约定第 2 节掩码表）'
            }, locOf(rec), { sort: 6000 + rec.ord }));
          }
        });
      });
    }

    function buildBarrierNode(rec) {
      var cmd = rec.cmd;
      var srcBits = checkMaskTokens(cmd.srcStageMask || [], rec, 'src');
      var dstBits = checkMaskTokens(cmd.dstStageMask || [], rec, 'dst');

      var mem = (cmd.memoryBarriers || []).map(function (m, mi) {
        var src = Array.isArray(m && m.srcAccessMask) ? m.srcAccessMask.slice() : [];
        var dst = Array.isArray(m && m.dstAccessMask) ? m.dstAccessMask.slice() : [];
        checkBarrierSideLegality(rec, srcBits, [{ srcAccessMask: src }], 'src');
        checkBarrierSideLegality(rec, dstBits, [{ dstAccessMask: dst }], 'dst');
        return { src: src, dst: dst, index: mi };
      });

      var img = (cmd.imageBarriers || []).map(function (ib, ii) {
        var entry = {
          resource: ib && ib.resource,
          baseMip: isInt(ib && ib.baseMip) ? ib.baseMip : 0,
          mipCount: isInt(ib && ib.mipCount) ? ib.mipCount : 1,
          baseLayer: isInt(ib && ib.baseLayer) ? ib.baseLayer : 0,
          layerCount: isInt(ib && ib.layerCount) ? ib.layerCount : 1,
          oldLayout: ib && ib.oldLayout, newLayout: ib && ib.newLayout,
          src: Array.isArray(ib && ib.srcAccessMask) ? ib.srcAccessMask.slice() : [],
          dst: Array.isArray(ib && ib.dstAccessMask) ? ib.dstAccessMask.slice() : [],
          index: ii
        };
        checkAccessMaskTokens(entry.src, rec, 'imageBarriers[' + ii + '].srcAccessMask');
        checkAccessMaskTokens(entry.dst, rec, 'imageBarriers[' + ii + '].dstAccessMask');
        checkBarrierSideLegality(rec, srcBits, [entry], 'src');
        checkBarrierSideLegality(rec, dstBits, [entry], 'dst');
        var res = resources[entry.resource];
        if (!res) {
          addFinding('UNKNOWN_RESOURCE', Object.assign({
            resource: entry.resource,
            message: '屏障 ' + rec.id + ' 的 imageBarriers[' + ii + '] 引用了不存在的资源 "' +
              entry.resource + '"'
          }, locOf(rec), { sort: 6100 + rec.ord }));
        } else if (res.type !== 'image') {
          addFinding('BAD_ENUM', Object.assign({
            resource: entry.resource,
            message: '屏障 ' + rec.id + ' 的 imageBarriers[' + ii + '] 指向缓冲资源 ' + entry.resource
          }, locOf(rec), { sort: 6100 + rec.ord }));
        } else {
          [['oldLayout', entry.oldLayout], ['newLayout', entry.newLayout]].forEach(function (pair) {
            if (LAYOUT_SET[pair[1]] === undefined) {
              addFinding('BAD_ENUM', Object.assign({
                resource: entry.resource,
                message: '屏障 ' + rec.id + ' imageBarriers[' + ii + '] 的 ' + pair[0] +
                  '="' + pair[1] + '" 不是合法布局'
              }, locOf(rec), { sort: 6100 + rec.ord }));
            }
          });
          if (entry.baseMip < 0 || entry.baseLayer < 0 || entry.mipCount <= 0 || entry.layerCount <= 0 ||
            entry.baseMip + entry.mipCount > res.mipLevels ||
            entry.baseLayer + entry.layerCount > res.arrayLayers) {
            addFinding('SUBRESOURCE_OUT_OF_BOUNDS', Object.assign({
              resource: entry.resource,
              subresource: 'mip[' + entry.baseMip + ',' + (entry.baseMip + entry.mipCount - 1) +
                '] layer[' + entry.baseLayer + ',' + (entry.baseLayer + entry.layerCount - 1) + ']',
              message: '屏障 ' + rec.id + ' 的 imageBarriers[' + ii + '] 子资源范围越界：' +
                entry.resource + ' 为 ' + res.mipLevels + ' mip × ' + res.arrayLayers +
                ' layer，声明 mip[' + entry.baseMip + '+' + entry.mipCount + '] layer[' +
                entry.baseLayer + '+' + entry.layerCount + ']'
            }, locOf(rec), { sort: 6100 + rec.ord }));
            entry.oob = true;
          }
        }
        return entry;
      });

      var buf = (cmd.bufferBarriers || []).map(function (bb, bi) {
        var entry = {
          resource: bb && bb.resource,
          offset: isInt(bb && bb.offset) ? bb.offset : 0,
          size: isInt(bb && bb.size) ? bb.size : null, // null => 整缓冲
          src: Array.isArray(bb && bb.srcAccessMask) ? bb.srcAccessMask.slice() : [],
          dst: Array.isArray(bb && bb.dstAccessMask) ? bb.dstAccessMask.slice() : [],
          index: bi
        };
        checkAccessMaskTokens(entry.src, rec, 'bufferBarriers[' + bi + '].srcAccessMask');
        checkAccessMaskTokens(entry.dst, rec, 'bufferBarriers[' + bi + '].dstAccessMask');
        checkBarrierSideLegality(rec, srcBits, [entry], 'src');
        checkBarrierSideLegality(rec, dstBits, [entry], 'dst');
        var res = resources[entry.resource];
        if (!res) {
          addFinding('UNKNOWN_RESOURCE', Object.assign({
            resource: entry.resource,
            message: '屏障 ' + rec.id + ' 的 bufferBarriers[' + bi + '] 引用了不存在的资源 "' +
              entry.resource + '"'
          }, locOf(rec), { sort: 6200 + rec.ord }));
        } else if (res.type !== 'buffer') {
          addFinding('BAD_ENUM', Object.assign({
            resource: entry.resource,
            message: '屏障 ' + rec.id + ' 的 bufferBarriers[' + bi + '] 指向贴图资源 ' + entry.resource
          }, locOf(rec), { sort: 6200 + rec.ord }));
        } else {
          if (entry.size === null) entry.size = res.byteSize >= 0 ? res.byteSize : 0;
          if (entry.offset < 0 || entry.size < 0 || entry.offset + entry.size > res.byteSize) {
            addFinding('BUFFER_RANGE_OUT_OF_BOUNDS', Object.assign({
              resource: entry.resource,
              subresource: '[' + entry.offset + ',' + (entry.offset + entry.size) + ')',
              message: '屏障 ' + rec.id + ' 的 bufferBarriers[' + bi + '] 区间 [' + entry.offset +
                ', ' + (entry.offset + entry.size) + ') 超出 ' + entry.resource +
                ' 的 byteSize=' + res.byteSize
            }, locOf(rec), { sort: 6200 + rec.ord }));
            entry.oob = true;
          }
        }
        return entry;
      });

      var node = {
        rec: rec, id: rec.id, q: rec.q, si: rec.si, cmdIndex: rec.ci, cmdId: rec.id, ord: rec.ord,
        srcBits: srcBits, dstBits: dstBits,
        dstFwd: (function () { var f = 0, b = dstBits; while (b) { var low = b & -b; f |= leMask[Math.log2(low)]; b -= low; } return f; })(),
        mem: mem, img: img, buf: buf
      };
      qCtx[rec.q].barriers.push(node);
      rec._node = node;
      return node;
    }

    function buildAccessEvent(rec, acc, ai) {
      var base = {
        q: rec.q, si: rec.si, subId: rec.subId, cmdIndex: rec.ci, cmdId: rec.id,
        cmdOrd: rec.ord, ai: ai, acc: acc || {},
        epKey: rec.q + '#' + rec.si + '#' + rec.ci + '#' + ai
      };
      if (!acc || typeof acc !== 'object') {
        addFinding('BAD_ENUM', Object.assign({
          message: '命令 ' + rec.id + ' 的第 ' + (ai + 1) + ' 条 access 不是对象'
        }, locOf(rec), { ai: ai, sort: 7000 + rec.ord }));
        return null;
      }
      var resId = acc.resource;
      var res = resources[resId];
      if (!res) {
        addFinding('UNKNOWN_RESOURCE', Object.assign({
          resource: resId, ai: ai,
          message: '命令 ' + rec.id + '（' + rec.q + '）的访存记录引用了不存在的资源 "' + resId + '"'
        }, locOf(rec), { ai: ai, sort: 7000 + rec.ord }));
        return null;
      }
      var stageTok = acc.stage;
      var ex = expandStageTokens([stageTok], rec.q);
      if (typeof stageTok !== 'string' || (STAGE_BIT[stageTok] === undefined &&
        COMPOSITE_STAGES.indexOf(stageTok) < 0)) {
        addFinding('BAD_ENUM', Object.assign({
          resource: resId, ai: ai,
          message: '命令 ' + rec.id + ' 访问 ' + resId + ' 的 stage="' + stageTok + '" 不是合法阶段'
        }, locOf(rec), { ai: ai, sort: 7000 + rec.ord }));
        return null;
      }
      var access = acc.access;
      if (!ACCESS_SET[access]) {
        addFinding('BAD_ENUM', Object.assign({
          resource: resId, ai: ai,
          message: '命令 ' + rec.id + ' 访问 ' + resId + ' 的 access="' + access + '" 不是合法访存类型'
        }, locOf(rec), { ai: ai, sort: 7000 + rec.ord }));
        return null;
      }
      // 阶段-访存合法组合
      if (!stageAccessLegal(stageTok, access, rec.q)) {
        addFinding('INVALID_STAGE_ACCESS', Object.assign({
          resource: resId, ai: ai,
          subresource: res.type === 'image' ? ('mip' + acc.mip + '/layer' + acc.layer) :
            ('[' + acc.offset + ',' + ((acc.offset || 0) + (acc.size || 0)) + ')'),
          message: '命令 ' + rec.id + '（提交 ' + rec.subId + '，队列 ' + rec.q +
            '）对资源 ' + resId + ' 的组合 stage=' + stageTok + ' / access=' + access +
            ' 不在约定合法掩码表内，拒收该访存记录'
        }, locOf(rec), { ai: ai, sort: 7000 + rec.ord }));
        return null;
      }

      var ev = Object.assign(base, {
        resId: resId, resType: res.type, stageToken: stageTok, stageBits: ex.bits,
        access: access, isRead: !!READ_ACCESS[access], isWrite: !!WRITE_ACCESS[access],
        declaredLayout: typeof acc.layout === 'string' ? acc.layout : null,
        seq: 0
      });

      if (res.type === 'image') {
        var mip = isInt(acc.mip) ? acc.mip : 0;
        var layer = isInt(acc.layer) ? acc.layer : 0;
        ev.mip = mip; ev.layer = layer;
        ev.key = 'img:' + resId + ':' + mip + ':' + layer;
        ev.subLabel = 'mip' + mip + '/layer' + layer;
        if (mip < 0 || layer < 0 || mip >= res.mipLevels || layer >= res.arrayLayers) {
          addFinding('SUBRESOURCE_OUT_OF_BOUNDS', Object.assign({
            resource: resId, ai: ai,
            subresource: 'mip' + mip + '/layer' + layer,
            message: '命令 ' + rec.id + ' 访问贴图 ' + resId + ' 的子资源 (mip=' + mip +
              ', layer=' + layer + ') 越界（该资源为 ' + res.mipLevels + ' mip × ' +
              res.arrayLayers + ' layer）'
          }, locOf(rec), { ai: ai, sort: 7000 + rec.ord }));
          ev.invalid = true;
        }
        if (ev.declaredLayout && LAYOUT_SET[ev.declaredLayout] === undefined) {
          addFinding('BAD_ENUM', Object.assign({
            resource: resId, ai: ai,
            message: '命令 ' + rec.id + ' 声明的 layout="' + ev.declaredLayout + '" 不是合法布局'
          }, locOf(rec), { ai: ai, sort: 7000 + rec.ord }));
        }
      } else {
        var off = isInt(acc.offset) ? acc.offset : 0;
        var sz = isInt(acc.size) ? acc.size : (res.byteSize >= 0 ? res.byteSize : 0);
        ev.off = off; ev.size = sz; ev.end = off + sz;
        ev.key = 'buf:' + resId;
        ev.subLabel = '[' + off + ',' + ev.end + ')';
        if (off < 0 || sz < 0 || ev.end > res.byteSize) {
          addFinding('BUFFER_RANGE_OUT_OF_BOUNDS', Object.assign({
            resource: resId, ai: ai,
            subresource: ev.subLabel,
            message: '命令 ' + rec.id + ' 访问缓冲 ' + resId + ' 的字节区间 [' + off + ',' +
              ev.end + ') 越界（byteSize=' + res.byteSize + '）'
          }, locOf(rec), { ai: ai, sort: 7000 + rec.ord }));
          ev.invalid = true;
        }
      }
      return ev;
    }

    /* ---------- 布局状态扫描（每队列独立视图，逐子资源） ---------- */
    var layoutSnapshots = {}; // q -> key -> {layout, initialized}
    QUEUES.forEach(function (q) {
      var ctxQ = qCtx[q];
      ctxQ.byCmd = {};
      ctxQ.events.forEach(function (e) {
        var ck = e.si + ':' + e.cmdIndex;
        (ctxQ.byCmd[ck] = ctxQ.byCmd[ck] || []).push(e);
      });
      var state = {};
      resourceList.forEach(function (r) {
        if (r.type !== 'image') return;
        Object.keys(r.layoutState).forEach(function (k) {
          state[r.id + '|' + k] = { layout: r.layoutState[k].layout, initialized: r.layoutState[k].initialized };
        });
      });
      layoutSnapshots[q] = state;

      qCtx[q].records.forEach(function (rec) {
        if (rec.isBarrier) {
          var node = rec._node;
          if (!node) return;
          node.img.forEach(function (ie) {
            var res = resources[ie.resource];
            if (!res || res.type !== 'image' || ie.oob) return;
            for (var m = ie.baseMip; m < ie.baseMip + ie.mipCount; m++) {
              for (var ly = ie.baseLayer; ly < ie.baseLayer + ie.layerCount; ly++) {
                var k = ie.resource + '|' + m + ':' + ly;
                var st = state[k] || (state[k] = { layout: 'UNDEFINED', initialized: false });
                if (ie.oldLayout !== 'UNDEFINED' && ie.oldLayout !== st.layout) {
                  addFinding('LAYOUT_MISMATCH', Object.assign({
                    resource: ie.resource, queue: q, submissionId: rec.subId, si: rec.si, ci: rec.ci,
                    commandId: rec.id, subresource: 'mip' + m + '/layer' + ly,
                    message: '屏障 ' + rec.id + ' 对 ' + ie.resource + ' (mip' + m + '/layer' + ly +
                      ') 声明 oldLayout=' + ie.oldLayout + '，但当前布局为 ' + st.layout +
                      '（逐子资源核对失败）',
                    sort: 8000 + rec.ord,
                    repair: {
                      kind: 'layout', queue: q,
                      target: { si: rec.si, cmdIndex: rec.ci, commandId: rec.id },
                      transition: { resource: ie.resource, mip: m, layer: ly,
                        oldLayout: st.layout, newLayout: ie.oldLayout }
                    }
                  }));
                }
                if (ie.oldLayout === 'UNDEFINED') st.initialized = false;
                if (LAYOUT_SET[ie.newLayout]) st.layout = ie.newLayout;
              }
            }
          });
        } else {
          (ctxQ.byCmd[rec.si + ':' + rec.ci] || []).forEach(function (e) {
              if (e.resType !== 'image' || e.invalid) return;
              var k = e.resId + '|' + e.mip + ':' + e.layer;
              var st = state[k] || (state[k] = { layout: 'UNDEFINED', initialized: false });
              if (e.isRead && !st.initialized) {
                addFinding('UNINITIALIZED_READ', Object.assign({
                  resource: e.resId, queue: q, submissionId: rec.subId, si: rec.si, ci: rec.ci,
                  commandId: rec.id, ai: e.ai, subresource: e.subLabel,
                  message: '命令 ' + rec.id + ' 在 ' + e.resId + ' (mip' + e.mip + '/layer' + e.layer +
                    ') 从 UNDEFINED 切出后、下次写操作之前发生读访问 ' + e.access +
                    '，构成未初始化读（花屏风险）；屏障不能初始化数据，需补写/清屏命令',
                  endpoints: [epRef(e, 'read')],
                  sort: 8100 + rec.ord + e.ai * 0.01
                }));
              }
              if (e.declaredLayout && e.declaredLayout !== st.layout) {
                addFinding('LAYOUT_MISMATCH', Object.assign({
                  resource: e.resId, queue: q, submissionId: rec.subId, si: rec.si, ci: rec.ci,
                  commandId: rec.id, ai: e.ai, subresource: e.subLabel,
                  message: '命令 ' + rec.id + ' 访问 ' + e.resId + ' (mip' + e.mip + '/layer' + e.layer +
                    ') 时声明 layout=' + e.declaredLayout + '，当前实际布局为 ' + st.layout,
                  endpoints: [epRef(e, e.isWrite ? 'write' : 'read')],
                  sort: 8200 + rec.ord + e.ai * 0.01,
                  repair: {
                    kind: 'layout', queue: q,
                    target: { si: rec.si, cmdIndex: rec.ci, commandId: rec.id },
                    transition: { resource: e.resId, mip: e.mip, layer: e.layer,
                      oldLayout: st.layout, newLayout: e.declaredLayout }
                  }
                }));
              }
              if (e.isWrite) st.initialized = true;
            });
        }
      });
    });

    function epRef(e, role) {
      return {
        epKey: e.epKey, uid: e.uid || null, queue: e.q, si: e.si, ci: e.cmdIndex, ai: e.ai,
        submissionId: e.subId, commandId: e.cmdId, resource: e.resId,
        subresource: e.subLabel, stage: e.stageToken, access: e.access, role: role
      };
    }

    /* ---------- 时间线信号量图、跨队列边与死锁环 ---------- */
    var N = subs.length;
    var semEdges = [];
    var adj = [];
    for (var ni = 0; ni < N; ni++) adj.push([]);

    function addGraphEdge(fromSi, toSi, edge) {
      if (fromSi === null || toSi === null || fromSi === undefined || toSi === undefined) return;
      edge.from = fromSi; edge.to = toSi;
      adj[fromSi].push({ to: toSi, edge: edge });
    }

    waitRecs.forEach(function (w) {
      if (!semaphores[w.sem] || !isInt(w.value)) return;
      var cands = signalRecs.filter(function (s) { return s.sem === w.sem && isInt(s.value) && s.value >= w.value; });
      if (cands.length === 0) {
        addFinding('SEMAPHORE_UNSATISFIED', {
          queue: w.queue, submissionId: w.subId, si: w.si, commandId: w.subId,
          message: '提交 ' + w.subId + ' 在队列 ' + w.queue + ' 等待信号量 ' + w.sem +
            ' 的值 ' + w.value + '（stage=' + w.stage + '），但全部发信中没有 s >= ' + w.value +
            ' 的值，等待将永久阻塞',
          sort: 9000 + w.si * 100 + w.wi
        });
        return;
      }
      cands.sort(function (a, b) { return a.value - b.value || a.si - b.si || a.gi - b.gi; });
      var sig = cands[0];
      var edge = {
        kind: 'sem', sem: w.sem, waitValue: w.value, signalValue: sig.value,
        waitStage: w.stage, signalStage: sig.stage,
        fromSubId: subs[sig.si].id, toSubId: subs[w.si].id,
        fromKey: 'sub#' + sig.si, toKey: 'sub#' + w.si
      };
      semEdges.push(edge);
      addGraphEdge(sig.si, w.si, edge);
    });

    // 同队列提交顺序边（提交与队列顺序共同构成依赖图）
    QUEUES.forEach(function (q) {
      var sis = subs.map(function (s, i) { return s.queue === q ? i : -1; }).filter(function (i) { return i >= 0; });
      for (var k = 1; k < sis.length; k++) {
        addGraphEdge(sis[k - 1], sis[k], { kind: 'queue', queue: q, fromKey: 'sub#' + sis[k - 1], toKey: 'sub#' + sis[k] });
      }
    });

    // 提交依赖图传递闭包（BigInt 位集，Warshall）
    var BITN = function (i) { return 1n << BigInt(i); };
    var subReach = new Array(N);
    for (var si0 = 0; si0 < N; si0++) {
      var bits0 = BITN(si0);
      adj[si0].forEach(function (e) { bits0 |= BITN(e.to); });
      subReach[si0] = bits0;
    }
    for (var kk = 0; kk < N; kk++) {
      var rk = subReach[kk]; var bk = BITN(kk);
      for (var ii = 0; ii < N; ii++) {
        if (subReach[ii] & bk) subReach[ii] |= rk;
      }
    }
    function reachable(a, b) { return a >= 0 && b >= 0 && a < N && b < N && (subReach[a] & BITN(b)) !== 0n; }

    // DFS 找环（输出完整环路提交编号，去重，限 12 条）
    var color = new Array(N).fill(0);
    var stack = [];
    var cycles = [];
    var cycleKeys = {};
    var cycleNodes = {};
    function canonicalRing(ring) {
      var ids = ring.slice(0, -1).map(function (x) { return subs[x].id; });
      var best = ids.slice();
      for (var rot = 1; rot < ids.length; rot++) {
        var cand = ids.slice(rot).concat(ids.slice(0, rot));
        if (cand.join('>') < best.join('>')) best = cand;
      }
      return best;
    }
    function dfsCycle(u) {
      color[u] = 1; stack.push(u);
      adj[u].forEach(function (ae) {
        var v = ae.to;
        if (color[v] === 0) dfsCycle(v);
        else if (color[v] === 1) {
          var idx = stack.indexOf(v);
          var ring = stack.slice(idx).concat(v);
          var canon = canonicalRing(ring);
          var key = canon.join('>');
          ring.slice(0, -1).forEach(function (x) { cycleNodes[x] = 1; });
          if (!cycleKeys[key] && cycles.length < 12) {
            cycleKeys[key] = 1;
            cycles.push({ nodes: ring.slice(0, -1), ids: canon, edges: ring.slice(0, -1).map(function (x, i) {
              return adj[x].filter(function (ae2) { return ae2.to === ring[i + 1 === ring.length - 1 ? ring[0] : ring[i + 1]]; })[0] &&
                adj[x].filter(function (ae2) { return ae2.to === (i === ring.length - 2 ? ring[0] : ring[i + 1]); })[0].edge;
            }) });
          }
        }
      });
      stack.pop(); color[u] = 2;
    }
    for (var u0 = 0; u0 < N; u0++) if (color[u0] === 0) dfsCycle(u0);

    cycles.forEach(function (cy, ci) {
      addFinding('SEMAPHORE_DEADLOCK', {
        queue: null, submissionId: cy.ids[0], si: cy.nodes[0], commandId: cy.ids.join(' → '),
        cycle: cy.ids,
        message: '时间线信号量依赖图存在有向环，环路提交编号：' + cy.ids.join(' → ') +
          ' → ' + cy.ids[0] + '；环上的等待/发信互相等待，GPU 提交将死锁。该风险无法仅靠队内屏障修补，需调整信号量等待/发信顺序或打破环',
        sort: 9500 + ci
      });
      // 环边作为风险连线（提交级锚点）
      cy.edges.forEach(function (e, ei) {
        if (!e || e.kind !== 'sem') return;
        addLink({
          findingId: findings[findings.length - 1].id, kind: 'DEADLOCK', code: 'SEMAPHORE_DEADLOCK',
          status: 'risk', fromSubKey: e.fromKey, toSubKey: e.toKey, crossQueue: true,
          label: e.sem + '@' + e.waitValue
        });
      });
    });

    // 队列顺序位置（用于跨队列信号量作用域）
    var queuePos = {};
    QUEUES.forEach(function (q) {
      var p = 0;
      subs.forEach(function (s) { if (s.queue === q) { queuePos[s.si] = p++; } });
    });

    /* ---------- 队列内屏障链闭包与事件同步位 ---------- */
    QUEUES.forEach(function (q) {
      var ctx = qCtx[q];
      var nodes = ctx.barriers;
      var B = nodes.length;
      ctx.B = B;
      ctx.BIT = nodes.map(function (_, k) { return 1n << BigInt(k); });
      ctx.reach = new Array(B);
      var direct = nodes.map(function () { return []; });
      ctx.direct = direct;
      for (var k = 0; k < B; k++) {
        for (var l = k + 1; l < B; l++) {
          if (chainMasksLink(nodes[k].dstBits, nodes[l].srcBits)) direct[k].push(l);
        }
      }
      for (var kb = B - 1; kb >= 0; kb--) {
        var r = ctx.BIT[kb];
        direct[kb].forEach(function (l) { r |= ctx.reach[l]; });
        ctx.reach[kb] = r;
      }
      // 事件序号（队列内访存顺序）
      var seqc = 0;
      ctx.events.sort(function (a, b) { return a.cmdOrd - b.cmdOrd || a.ai - b.ai; });
      ctx.events.forEach(function (e) { e.seq = seqc++; });
    });

    function eventHops(e) {
      var ctx = qCtx[e.q];
      if (e._hops) return e._hops;
      var srcHops = []; var dstHops = [];
      var srcBits = 0n, dstBits = 0n;
      ctx.barriers.forEach(function (b, k) {
        if (b.ord > e.cmdOrd && srcMaskCovers(b.srcBits, e.stageBits)) { srcHops.push(k); srcBits |= ctx.BIT[k]; }
        if (b.ord < e.cmdOrd && dstMaskCovers(b.dstBits, e.stageBits)) { dstHops.push(k); dstBits |= ctx.BIT[k]; }
      });
      var fwd = 0n;
      srcHops.forEach(function (k) { fwd |= ctx.reach[k]; });
      e._hops = { srcHops: srcHops, dstHops: dstHops, srcBits: srcBits, dstBits: dstBits, fwd: fwd };
      return e._hops;
    }

    // 屏障条目是否在 src/dst 侧覆盖某事件的资源/区间与访存类型
    function barrierCoversEvent(b, side, e) {
      var masksKey = side === 'src' ? 'src' : 'dst';
      // 全局内存屏障对所有资源生效
      for (var i = 0; i < b.mem.length; i++) {
        if (b.mem[i][masksKey].indexOf(e.access) >= 0) return true;
      }
      if (e.resType === 'image') {
        for (var j = 0; j < b.img.length; j++) {
          var ie = b.img[j];
          if (ie.resource !== e.resId || ie.oob) continue;
          if (e.mip >= ie.baseMip && e.mip < ie.baseMip + ie.mipCount &&
            e.layer >= ie.baseLayer && e.layer < ie.baseLayer + ie.layerCount &&
            ie[masksKey].indexOf(e.access) >= 0) return true;
        }
      } else {
        for (var k2 = 0; k2 < b.buf.length; k2++) {
          var be = b.buf[k2];
          if (be.resource !== e.resId || be.oob) continue;
          if (e.off >= be.offset && e.end <= be.offset + be.size &&
            be[masksKey].indexOf(e.access) >= 0) return true;
        }
      }
      return false;
    }

    function availBarrierBits(e) {
      if (e._avail !== undefined) return e._avail;
      var ctx = qCtx[e.q];
      var hops = eventHops(e);
      var bits = 0n; var list = [];
      ctx.barriers.forEach(function (b, k) {
        if ((hops.fwd & ctx.BIT[k]) !== 0n &&
          srcMaskCovers(b.srcBits, e.stageBits) &&
          barrierCoversEvent(b, 'src', e)) { bits |= ctx.BIT[k]; list.push(k); }
      });
      e._avail = { bits: bits, list: list };
      return e._avail;
    }
    function visBarrierBits(e) {
      if (e._vis !== undefined) return e._vis;
      var ctx = qCtx[e.q];
      var bits = 0n; var list = [];
      ctx.barriers.forEach(function (b, k) {
        if ((eventHops(e).dstBits & ctx.BIT[k]) !== 0n && barrierCoversEvent(b, 'dst', e)) {
          bits |= ctx.BIT[k]; list.push(k);
        }
      });
      e._vis = { bits: bits, list: list };
      return e._vis;
    }

    function stageTokensOfEvent(e) { return bitNames(e.stageBits); }

    // 为未覆盖对生成修补片段（按目标命令合并）
    function buildRepairFragment(kind, a, b) {
      var memNeeded = kind !== 'WAR';
      return {
        kind: 'pair', hazard: kind, queue: b.q,
        target: { si: b.si, cmdIndex: b.cmdIndex, commandId: b.cmdId },
        srcStages: stageTokensOfEvent(a),
        dstStages: stageTokensOfEvent(b),
        srcAccess: (a.isWrite && memNeeded) ? [a.access] : [],
        dstAccess: memNeeded ? [b.access] : [],
        sourceCommandId: a.cmdId, targetCommandId: b.cmdId
      };
    }

    function bitIndicesBig(bits) {
      var out = [];
      while (bits) {
        var low = bits & -bits;
        out.push(low.toString(2).length - 1);
        bits -= low;
      }
      return out;
    }

    function chainWitness(a, b) {
      // 利用预计算的屏障传递闭包重建一条代表链（仅在生成未覆盖风险时调用，用于解释）
      var ctx = qCtx[b.q];
      var hopsA = eventHops(a);
      var hopsB = eventHops(b);
      var inter = hopsA.fwd & hopsB.dstBits;
      if (inter === 0n || hopsA.srcHops.length === 0) return [];
      var endK = bitIndicesBig(inter)[0];
      var startK = hopsA.srcHops.filter(function (k) {
        return (ctx.reach[k] & ctx.BIT[endK]) !== 0n;
      })[0];
      if (startK === undefined) startK = hopsA.srcHops[0];
      var path = [startK];
      var cur = startK;
      var guard = 0;
      while (cur !== endK && guard++ < ctx.B + 2) {
        var next = -1;
        var nbrs = ctx.direct[cur] || [];
        for (var i = 0; i < nbrs.length; i++) {
          var n = nbrs[i];
          if ((ctx.reach[n] & ctx.BIT[endK]) !== 0n) { next = n; break; }
        }
        if (next < 0) { if (path[path.length - 1] !== endK) path.push(endK); break; }
        path.push(next);
        cur = next;
      }
      return path.map(function (k) { return ctx.barriers[k].id; });
    }

    /* ---------- 冲突对枚举与判定 ---------- */
    var allEvents = [];
    QUEUES.forEach(function (q) { qCtx[q].events.forEach(function (e) { if (!e.invalid) allEvents.push(e); }); });

    var pairSeen = {};
    function emitPair(a, b, opts) {
      if (!a || !b || a === b) return;
      var key = a.epKey < b.epKey ? a.epKey + '|' + b.epKey : b.epKey + '|' + a.epKey;
      if (pairSeen[key]) return;
      pairSeen[key] = 1;
      evaluatePair(a, b, opts || {});
    }

    function classify(a, b) {
      if (a.isRead && b.isWrite) return 'WAR';
      if (a.isWrite && b.isRead) return 'RAW';
      if (a.isWrite && b.isWrite) return 'WAW';
      return 'RR';
    }

    function evaluatePair(e1, e2, opts) {
      var alias = !!opts.alias;
      var sameQueue = e1.q === e2.q;
      var a, b, cross = false;

      if (sameQueue) {
        if (e1.seq <= e2.seq) { a = e1; b = e2; } else { a = e2; b = e1; }
      } else {
        cross = true;
        var r12 = reachable(e1.si, e2.si);
        var r21 = reachable(e2.si, e1.si);
        var inCycle = cycleNodes[e1.si] || cycleNodes[e2.si];
        if (inCycle) return; // 环上的跨队列关系由 SEMAPHORE_DEADLOCK 统一报告
        if (r12 && !r21) { a = e1; b = e2; }
        else if (r21 && !r12) { a = e2; b = e1; }
        else if (r12 && r21) { a = e1; b = e2; } // 理论上仅环内（已过滤），兜底
        else {
          // 无任何先后关系：跨队列未同步冲突
          var kind0 = classify(e1, e2);
          if (kind0 === 'RR') return;
          addFinding('CROSS_QUEUE_UNSYNCED', {
            queue: null,
            message: '跨队列冲突：' + queueDesc(e1) + ' 与 ' + queueDesc(e2) +
              ' 对 ' + e1.resId + ' ' + (alias ? '的重叠物理字节（堆别名）' : e1.subLabel) +
              ' 存在 ' + kind0 + ' 冲突，但提交依赖图中没有任何信号量/队列顺序建立先后，属未同步竞态',
            endpoints: [epRef(e1, e1.isWrite ? 'write' : 'read'), epRef(e2, e2.isWrite ? 'write' : 'read')],
            sort: 10000 + fSeq,
            repair: null
          });
          var fUnsync = findings[findings.length - 1];
          addLink({ findingId: fUnsync.id, kind: alias ? 'ALIAS_OVERLAP' : kind0 + '_HAZARD',
            code: 'CROSS_QUEUE_UNSYNCED', fromEp: e1.epKey, toEp: e2.epKey, crossQueue: true });
          fUnsync.linkId = links[links.length - 1].id;
          return;
        }
      }

      var kind = classify(a, b);
      if (kind === 'RR') return;

      var code = alias ? 'ALIAS_OVERLAP' : (kind + '_HAZARD');
      var coverage = null;

      if (!cross) {
        coverage = resolveIntra(a, b, kind);
      } else {
        coverage = resolveCross(a, b, kind);
      }

      if (coverage.covered) {
        if (coveredChains.length < 600) {
          coveredChains.push({
            id: 'C' + (++chainSeq), kind: kind, alias: alias, cross: cross,
            fromEp: a.epKey, toEp: b.epKey,
            fromCmd: a.cmdId, toCmd: b.cmdId,
            via: coverage.via || [],
            resource: a.resId
          });
        }
        return;
      }

      // ---- 未覆盖：生成风险 finding + 连线 ----
      var why = coverage.reason || '同步链未覆盖';
      var chainIds = cross ? [] : chainWitness(a, b);
      var msg = buildHazardMessage(kind, code, alias, a, b, why, chainIds, coverage, cross);
      var f = addFinding(code, {
        kind: kind,
        queue: b.q, submissionId: b.subId, si: b.si, ci: b.cmdIndex, commandId: b.cmdId,
        resource: a.resId, subresource: alias ? ('heap-alias ' + a.subLabel + ' / ' + b.subLabel) : b.subLabel,
        message: msg, reason: why,
        endpoints: [epRef(a, a.isWrite ? 'write' : 'read'), epRef(b, b.isWrite ? 'write' : 'read')],
        chain: chainIds,
        crossQueue: cross,
        fixableInQueue: !cross,
        sort: (cross ? 10000 : 8500) + b.q.charCodeAt(0) * 1000 + b.cmdOrd,
        repair: cross ? null : buildRepairFragment(kind, a, b)
      });
      var link = addLink({
        findingId: f.id, kind: code, code: code, status: 'risk',
        fromEp: a.epKey, toEp: b.epKey, crossQueue: cross,
        label: kind
      });
      f.linkId = link.id;
    }

    function queueDesc(e) {
      return '命令 ' + e.cmdId + '（' + QUEUE_LABEL[e.q] + '/' + e.subId + '）';
    }

    function buildHazardMessage(kind, code, alias, a, b, why, chainIds, coverage, cross) {
      var pairDesc = alias
        ? '资源 ' + a.resId + '(' + a.subLabel + ') 与别名资源 ' + b.resId + '(' + b.subLabel + ') 在同一堆上物理区间相交'
        : '资源 ' + a.resId + ' ' + a.subLabel;
      var head = code === 'ALIAS_OVERLAP'
        ? 'ALIAS_OVERLAP[' + kind + ']：' + pairDesc + '；'
        : kind + ' 冒险：' + pairDesc + '；';
      var order = cross
        ? '跨队列先后由时间线信号量图确定：' + queueDesc(a) + ' 的 ' + a.access + ' → ' + queueDesc(b) + ' 的 ' + b.access + '。'
        : '同队列顺序：命令 ' + a.cmdId + '（' + a.stageToken + '/' + a.access + '）→ 命令 ' + b.cmdId +
          '（' + b.stageToken + '/' + b.access + '）。';
      var chainTxt;
      if (chainIds.length) chainTxt = '已有屏障链：' + chainIds.join(' → ') + '，但同步覆盖未闭合；';
      else if (coverage && coverage.exec) chainTxt = '存在阶段掩码衔接的执行依赖，但缺少覆盖该资源/访存的内存可用/可见屏障条目；';
      else chainTxt = '之间没有可衔接的屏障执行链；';
      return head + order + chainTxt + why;
    }

    function resolveIntra(a, b, kind) {
      var ctxB = qCtx[b.q];
      var hopsA = eventHops(a);
      var hopsB = eventHops(b);
      var execOK = (hopsA.fwd & hopsB.dstBits) !== 0n;
      if (kind === 'WAR') {
        if (execOK) {
          var interIds = bitIndicesBig(hopsA.fwd & hopsB.dstBits)
            .map(function (k) { return ctxB.barriers[k].id; });
          return { covered: true, via: uniq(interIds) };
        }
        return { covered: false, exec: false,
          reason: 'WAR 只需执行依赖，但命令 ' + a.cmdId + ' 与 ' + b.cmdId +
            ' 之间不存在由屏障 src/dst 阶段掩码衔接的执行依赖链。' };
      }
      var av = availBarrierBits(a);
      var vv = visBarrierBits(b);
      var avReach = 0n;
      av.list.forEach(function (k) { avReach |= qCtx[a.q].reach[k]; });
      var memOK = (avReach & vv.bits) !== 0n;
      if (execOK && memOK) {
        var via = uniq(av.list.concat(vv.list).map(function (k) { return ctxB.barriers[k].id; }));
        return { covered: true, via: via.length ? via : ['chain-covered'] };
      }
      var reason;
      if (!execOK) {
        reason = '存在数据冲突但缺少执行依赖链：没有屏障的 srcStageMask 覆盖 ' + a.stageToken +
          '（写/读阶段）并经偏序衔接到覆盖 ' + b.stageToken + ' 的 dstStageMask。';
      } else if (av.list.length === 0) {
        reason = '执行依赖已建立，但写操作 ' + a.cmdId + ' 的 ' + a.access +
          ' 未变为 Available：依赖链上没有屏障覆盖该资源/区间且其 srcStageMask 覆盖 ' +
          a.stageToken + '、srcAccessMask 覆盖 ' + a.access + '。';
      } else if (vv.list.length === 0) {
        reason = '写已可用，但对命令 ' + b.cmdId + ' 的 ' + b.access +
          ' 未建立 Visible：没有（或链上衔接的）屏障覆盖该资源/区间且 dstStageMask 覆盖 ' +
          b.stageToken + '、dstAccessMask 覆盖 ' + b.access + '。';
      } else {
        reason = '可用→可见传递断链：提供 Available 的屏障与提供 Visible 的屏障之间不满足 ' +
          'B1.dstStageMask 与 B2.srcStageMask 的偏序衔接（s1 <= s2），跨屏障链式传递未闭合。';
      }
      return { covered: false, exec: execOK, mem: memOK,
        avail: av.list.map(function (k) { return qCtx[a.q].barriers[k].id; }),
        vis: vv.list.map(function (k) { return ctxB.barriers[k].id; }), reason: reason };
    }

    function resolveCross(a, b, kind) {
      // 在信号量边上寻找“信号侧作用域覆盖 a、等待侧作用域+阶段覆盖 b”的边
      var best = null;
      for (var i = 0; i < semEdges.length; i++) {
        var e = semEdges[i];
        var sigSub = subs[e.from]; var waitSub = subs[e.to];
        // a 位于信号提交本身，或同队列更早的提交（队列顺序前缀）
        var sigScope = a.si === e.from ||
          (sigSub.queue === a.q && queuePos[a.si] !== undefined && queuePos[e.from] !== undefined &&
            queuePos[a.si] <= queuePos[e.from]);
        // b 位于等待提交本身，或同队列更晚的提交
        var waitScope = b.si === e.to ||
          (waitSub.queue === b.q && queuePos[e.to] !== undefined && queuePos[b.si] !== undefined &&
            queuePos[e.to] <= queuePos[b.si]);
        if (!sigScope || !waitScope) continue;
        var waitEx = expandStageTokens([e.waitStage], waitSub.queue);
        var stageOK = srcMaskCovers(waitEx.bits, b.stageBits); // waitStage <= b.stage
        if (!stageOK) continue;
        best = e;
        break;
      }
      if (kind === 'WAR') {
        // 跨队列有图路径（必然经过信号量边）即满足执行依赖
        return { covered: true, via: best ? ['sem:' + best.sem + '@' + best.waitValue] : ['submission-graph'] };
      }
      if (best) {
        return { covered: true, via: ['sem:' + best.sem + ' signal=' + best.signalValue +
          ' wait=' + best.waitValue] };
      }
      // 区分缺信号量还是阶段不覆盖
      var hasEdge = semEdges.some(function (e) {
        var sigSub = subs[e.from], waitSub = subs[e.to];
        var sigScope = a.si === e.from ||
          (sigSub.queue === a.q && queuePos[a.si] <= queuePos[e.from]);
        var waitScope = b.si === e.to ||
          (waitSub.queue === b.q && queuePos[e.to] <= queuePos[b.si]);
        return sigScope && waitScope;
      });
      return {
        covered: false,
        reason: hasEdge
          ? '跨队列信号量边存在，但 wait.stage=' + (semEdges.filter(function (e) {
              return (a.si === e.from || (subs[e.from].queue === a.q && queuePos[a.si] <= queuePos[e.from])) &&
                (b.si === e.to || (subs[e.to].queue === b.q && queuePos[e.to] <= queuePos[b.si]));
            })[0] || {}).waitStage + ' 不覆盖后续阶段 ' + b.stageToken +
            '（约定 wait 仅对 >= wait.stage 的操作自动建立可见性）。'
          : '跨队列共享缺少匹配的时间线信号量：signal 自动令信号前写入可用、wait 对 >= wait.stage 自动可见；' +
            '当前没有连接这两个提交的 (sem,value) 边，队内屏障无法跨队列传递可见性。'
      };
    }

    /* ---------- 同资源冲突对（贴图按子资源键，缓冲按区间重叠） ---------- */
    var imageGroups = {};
    var bufferGroups = {};
    allEvents.forEach(function (e) {
      if (e.resType === 'image') {
        (imageGroups[e.key] = imageGroups[e.key] || []).push(e);
      } else {
        (bufferGroups[e.resId] = bufferGroups[e.resId] || []).push(e);
      }
    });
    Object.keys(imageGroups).forEach(function (key) {
      var evs = imageGroups[key];
      for (var i = 0; i < evs.length; i++) for (var j = i + 1; j < evs.length; j++) emitPair(evs[i], evs[j], {});
    });
    Object.keys(bufferGroups).forEach(function (rid) {
      var evs = bufferGroups[rid].slice().sort(function (x, y) { return x.off - y.off; });
      for (var i = 0; i < evs.length; i++) {
        for (var j = i + 1; j < evs.length; j++) {
          if (evs[j].off >= evs[i].end) break; // 排序后后续起点更大；但注意 i 的 end 固定，用当前 i 判断
          if (evs[i].off < evs[j].end && evs[j].off < evs[i].end) emitPair(evs[i], evs[j], {});
        }
      }
    });

    /* ---------- 堆内存别名冲突对 ---------- */
    var heapGroups = {};
    allEvents.forEach(function (e) {
      var res = resources[e.resId];
      if (!res || !res.heapId) return;
      var lo, hi;
      var base = res.heapOffset || 0;
      if (e.resType === 'buffer') { lo = base + e.off; hi = base + e.end; }
      else { lo = base; hi = base + (res.physSize != null ? res.physSize : (res.raw.byteSize || 0)); }
      e._physLo = lo; e._physHi = hi;
      (heapGroups[res.heapId] = heapGroups[res.heapId] || []).push(e);
    });
    Object.keys(heapGroups).forEach(function (hid) {
      var evs = heapGroups[hid];
      for (var i = 0; i < evs.length; i++) {
        for (var j = i + 1; j < evs.length; j++) {
          if (evs[i].resId === evs[j].resId) continue; // 同资源已在资源组处理
          if (evs[i]._physLo < evs[j]._physHi && evs[j]._physLo < evs[i]._physHi) {
            emitPair(evs[i], evs[j], { alias: true });
          }
        }
      }
    });

    /* ---------- 汇总 ---------- */
    findings.sort(function (a, b) { return a.sort - b.sort || (a.id < b.id ? -1 : 1); });
    var findingById = {};
    findings.forEach(function (f) { findingById[f.id] = f; });
    links.forEach(function (l) {
      var f = l.findingId ? findingById[l.findingId] : null;
      l.sort = f ? f.sort : 1e9;
    });
    links.sort(function (a, b) { return a.sort - b.sort || (a.id < b.id ? -1 : 1); });

    var byCode = {};
    findings.forEach(function (f) { byCode[f.code] = (byCode[f.code] || 0) + 1; });

    var report = {
      engine: 'barrier-hazard-verifier',
      version: VERSION,
      name: typeof doc.name === 'string' ? doc.name : '',
      ok: findings.every(function (f) { return f.severity !== 'error'; }),
      durationMs: Math.round((nowMs() - tStart) * 100) / 100,
      counts: {
        queues: QUEUES.length,
        submissions: subs.length,
        commands: totalCommands,
        barriers: totalBarriers,
        resources: resourceList.length,
        semaphores: semList.length,
        heaps: (doc.heaps || []).length,
        accesses: totalAccesses,
        findings: findings.length,
        risks: findings.filter(function (f) { return REPAIR_CODES[f.code] || f.code === 'UNINITIALIZED_READ' ||
          f.code === 'CROSS_QUEUE_UNSYNCED' || f.code.indexOf('SEMAPHORE') === 0; }).length,
        links: links.length,
        coveredChains: coveredChains.length
      },
      byCode: byCode,
      findings: findings,
      links: links,
      coveredChains: coveredChains,
      semaphoreGraph: {
        nodes: subs.map(function (s) { return { si: s.si, id: s.id, queue: s.queue }; }),
        edges: adj.reduce(function (acc, list, si) {
          list.forEach(function (ae) { acc.push({ from: si, to: ae.to, kind: ae.edge.kind,
            sem: ae.edge.sem || null, waitValue: ae.edge.waitValue || null,
            signalValue: ae.edge.signalValue || null }); });
          return acc;
        }, []),
        semEdges: semEdges,
        cycles: cycles.map(function (c) { return { nodes: c.nodes, ids: c.ids }; }),
        cycleNodes: Object.keys(cycleNodes).map(Number)
      },
      semaphores: semList.map(function (s) {
        return {
          id: s.id, initialValue: s.initialValue,
          signals: signalRecs.filter(function (r) { return r.sem === s.id; })
            .map(function (r) { return { submissionId: r.subId, si: r.si, value: r.value, stage: r.stage }; }),
          waits: waitRecs.filter(function (r) { return r.sem === s.id; })
            .map(function (r) { return { submissionId: r.subId, si: r.si, value: r.value, stage: r.stage }; })
        };
      }),
      layoutSnapshots: layoutSnapshots,
      resources: resourceList.map(function (r) {
        return {
          id: r.id, type: r.type,
          mipLevels: r.mipLevels || null, arrayLayers: r.arrayLayers || null,
          byteSize: r.byteSize != null ? r.byteSize : (r.raw.byteSize || null),
          heapId: r.heapId || null, heapOffset: r.heapOffset || 0, physSize: r.physSize || null,
          subresources: r.type === 'image' ? r.mipLevels * r.arrayLayers : null,
          layouts: r.type === 'image' ? Object.keys(r.layoutState).map(function (k) {
            return { key: k, layout: r.layoutState[k].layout, initialized: r.layoutState[k].initialized };
          }) : null
        };
      })
    };
    return report;
  }

  /* ============================ 最少插入修补 ============================ */

  function repair(input, opts) {
    opts = opts || {};
    var work = clone(input);
    var inserted = [];
    var idCounter = 0;
    var maxRounds = opts.maxRounds || 4;

    function uniqueInsertId(q) {
      var existing = {};
      (work.submissions || []).forEach(function (s) {
        (s.commands || []).forEach(function (c) { if (c && c.id) existing[c.id] = 1; });
      });
      var id;
      do { idCounter++; id = 'ins_' + q + '_' + idCounter + (opts.tag ? '_' + opts.tag : ''); }
      while (existing[id]);
      return id;
    }

    function applyRound() {
      var rep = analyze(work);
      var groups = {};
      var groupOrder = [];
      rep.findings.forEach(function (f) {
        if (!f.fixableInQueue || !REPAIR_CODES[f.code] || !f.repair) return;
        var rp = f.repair;
        var key = rp.queue + '|' + rp.target.si + '|' + rp.target.cmdIndex;
        if (!groups[key]) {
          groups[key] = {
            key: key, queue: rp.queue, target: rp.target,
            srcStages: {}, dstStages: {}, srcAccess: {}, dstAccess: {},
            transitions: [], transKeys: {}, fragments: []
          };
          groupOrder.push(key);
        }
        var g = groups[key];
        g.fragments.push(rp);
        if (rp.kind === 'pair') {
          rp.srcStages.forEach(function (s) { g.srcStages[s] = 1; });
          rp.dstStages.forEach(function (s) { g.dstStages[s] = 1; });
          rp.srcAccess.forEach(function (a) { g.srcAccess[a] = 1; });
          rp.dstAccess.forEach(function (a) { g.dstAccess[a] = 1; });
        } else if (rp.kind === 'layout') {
          var tr = rp.transition;
          var tk = tr.resource + '|' + tr.mip + ':' + tr.layer + '|' + tr.newLayout;
          if (!g.transKeys[tk]) {
            g.transKeys[tk] = 1;
            g.transitions.push({ resource: tr.resource, baseMip: tr.mip, mipCount: 1,
              baseLayer: tr.layer, layerCount: 1, oldLayout: tr.oldLayout, newLayout: tr.newLayout,
              srcAccessMask: [], dstAccessMask: [] });
          }
        }
      });

      var insertsThisRound = [];
      groupOrder.forEach(function (key) {
        var g = groups[key];
        var srcStageList = Object.keys(g.srcStages);
        var dstStageList = Object.keys(g.dstStages);
        var srcAccList = Object.keys(g.srcAccess);
        var dstAccList = Object.keys(g.dstAccess);
        // 布局转换条目顺带带上该子资源相关的访存掩码（若组内有数据冲突）
        g.transitions.forEach(function (te) {
          te.srcAccessMask = srcAccList.filter(function (a) { return true; });
          te.dstAccessMask = dstAccList.slice();
        });
        var barrier = {
          id: uniqueInsertId(g.queue),
          type: 'barrier',
          srcStageMask: srcStageList.length ? srcStageList : ['TOP_OF_PIPE'],
          dstStageMask: dstStageList.length ? dstStageList : ['BOTTOM_OF_PIPE'],
          memoryBarriers: (srcAccList.length || dstAccList.length)
            ? [{ srcAccessMask: srcAccList, dstAccessMask: dstAccList }]
            : [],
          imageBarriers: g.transitions,
          bufferBarriers: []
        };
        // 若只有布局转换、没有数据掩码，阶段掩码至少要覆盖转换相关阶段：
        // layout finding 的 repair 不含 stage；用目标命令自身阶段兜底由下一轮校验保证。
        var sub = work.submissions[g.target.si];
        if (!sub) return;
        var at = Math.max(0, Math.min(g.target.cmdIndex, (sub.commands || []).length));
        insertsThisRound.push({ si: g.target.si, index: at, barrier: barrier, group: g });
      });

      // 同一提交内按插入位置降序 splice，保证索引有效
      var bySub = {};
      insertsThisRound.forEach(function (ins) {
        (bySub[ins.si] = bySub[ins.si] || []).push(ins);
      });
      Object.keys(bySub).forEach(function (si) {
        var list = bySub[si].sort(function (x, y) { return y.index - x.index; });
        var sub = work.submissions[si];
        if (!Array.isArray(sub.commands)) sub.commands = [];
        list.forEach(function (ins) {
          sub.commands.splice(ins.index, 0, ins.barrier);
          inserted.push({ id: ins.barrier.id, queue: ins.group.queue, si: ins.si,
            index: ins.index, targetCommandId: ins.group.target.commandId,
            targetCmdKey: ins.group.queue + '#' + ins.group.target.si + '#' + ins.group.target.cmdIndex,
            barrier: clone(ins.barrier) });
        });
      });
      return insertsThisRound.length;
    }

    var rounds = 0;
    while (rounds < maxRounds) {
      rounds++;
      var n = applyRound();
      if (n === 0) break;
      var repAfter = analyze(work);
      var residual = repAfter.findings.filter(function (f) { return f.fixableInQueue && REPAIR_CODES[f.code]; });
      if (residual.length === 0) break;
    }

    // 冗余插入消除（仅在插入数可控时逐条试删，保证“最少”）
    var removed = [];
    if (opts.minimize !== false && inserted.length <= 48) {
      var changed = true;
      while (changed) {
        changed = false;
        for (var i = inserted.length - 1; i >= 0; i--) {
          var ins = inserted[i];
          if (ins._removed) continue;
          var cand = clone(work);
          removeBarrierById(cand, ins.id);
          var repCand = analyze(cand);
          var stillFixable = repCand.findings.some(function (f) {
            return f.fixableInQueue && REPAIR_CODES[f.code];
          });
          if (!stillFixable) {
            work = cand;
            ins._removed = true;
            removed.push(ins.id);
            changed = true;
          }
        }
      }
    }
    var finalInsertions = inserted.filter(function (x) { return !x._removed; });

    var report = analyze(work);
    var intraResidual = report.findings.filter(function (f) {
      return f.fixableInQueue && REPAIR_CODES[f.code];
    });
    var unfixable = report.findings.filter(function (f) { return !f.fixableInQueue || !REPAIR_CODES[f.code]; });

    return {
      doc: work,
      repairedDoc: work,
      insertions: finalInsertions.map(function (x) {
        return { id: x.id, queue: x.queue, si: x.si, targetCommandId: x.targetCommandId,
          targetCmdKey: x.targetCmdKey, barrier: x.barrier };
      }),
      insertedBarriers: finalInsertions.map(function (x) { return x.barrier; }),
      count: finalInsertions.length,
      removedRedundant: removed,
      rounds: rounds,
      report: report,
      ok: report.ok,
      intraClean: intraResidual.length === 0,
      residual: intraResidual,
      unfixable: unfixable
    };
  }

  function removeBarrierById(doc, id) {
    (doc.submissions || []).forEach(function (s) {
      if (!Array.isArray(s.commands)) return;
      for (var i = s.commands.length - 1; i >= 0; i--) {
        if (s.commands[i] && s.commands[i].id === id) s.commands.splice(i, 1);
      }
    });
  }

  /* ============================ 内置生成器 ============================ */

  // 确定性满额压力用例：4000 命令 / 256 资源 / 10000 访存
  function generateStress(opts) {
    opts = opts || {};
    var seed = opts.seed != null ? opts.seed : 20261202;
    var rnd = mulberry32(seed);
    var NCMD = opts.commands || 4000;
    var NRES = opts.resources || 256;
    var NACC = opts.accesses || 10000;

    var doc = { name: 'stress_' + NCMD + 'cmd_' + NRES + 'res_' + NACC + 'acc',
      heaps: [], resources: [], semaphores: [], submissions: [] };

    var HEAPS = 16;
    for (var h = 0; h < HEAPS; h++) doc.heaps.push({ id: 'heap' + h, sizeBytes: 64 * 1024 * 1024 });
    var heapCursor = new Array(HEAPS).fill(0);

    function bindHeap(size) {
      var h = Math.floor(rnd() * HEAPS);
      var off = heapCursor[h];
      heapCursor[h] = off + size + 4096;
      return { heapId: 'heap' + h, heapOffset: off };
    }

    var resIds = [];
    for (var r = 0; r < NRES; r++) {
      var id = 'res' + r;
      resIds.push(id);
      if (rnd() < 0.62) {
        var bsize = 1024 * (1 + Math.floor(rnd() * 64));
        var rb = Object.assign({ id: id, type: 'buffer', byteSize: bsize }, bindHeap(bsize));
        doc.resources.push(rb);
      } else {
        var mip = 1 + Math.floor(rnd() * 3);
        var layer = 1 + Math.floor(rnd() * 3);
        var isize = 4096 * mip * layer;
        var initial = [];
        var layoutsPool = ['GENERAL', 'SHADER_READ_ONLY', 'COLOR_ATTACHMENT', 'TRANSFER_DST', 'GENERAL'];
        for (var m = 0; m < mip; m++) {
          var row = [];
          for (var l = 0; l < layer; l++) row.push(rnd() < 0.18 ? 'UNDEFINED' : layoutsPool[Math.floor(rnd() * layoutsPool.length)]);
          initial.push(row);
        }
        var ri = Object.assign({ id: id, type: 'image', mipLevels: mip, arrayLayers: layer,
          initialLayouts: initial, byteSize: isize }, bindHeap(isize));
        doc.resources.push(ri);
      }
    }
    for (var s = 0; s < 8; s++) doc.semaphores.push({ id: 'sem' + s, initialValue: 0 });

    // 规划访存块：把 NACC 条访存切成 k=2..5 的命令块
    var chunks = [];
    var rem = NACC;
    while (rem > 0) { var k = Math.min(rem, 2 + Math.floor(rnd() * 4)); chunks.push(k); rem -= k; }
    // 若操作命令数已超过 NCMD，合并相邻块
    while (chunks.length > NCMD) {
      var i = Math.floor(rnd() * (chunks.length - 1));
      chunks[i] += chunks[i + 1]; chunks.splice(i + 1, 1);
    }
    var nBarriers = Math.max(0, NCMD - chunks.length);

    var pool = {
      graphics: [
        { stage: 'VERTEX_SHADER', access: 'SHADER_READ', kind: 'buf' },
        { stage: 'VERTEX_SHADER', access: 'UNIFORM_READ', kind: 'buf' },
        { stage: 'FRAGMENT_SHADER', access: 'SHADER_READ', kind: 'any' },
        { stage: 'FRAGMENT_SHADER', access: 'SHADER_WRITE', kind: 'any' },
        { stage: 'COLOR_ATTACHMENT_OUTPUT', access: 'COLOR_ATTACHMENT_WRITE', kind: 'img' },
        { stage: 'COLOR_ATTACHMENT_OUTPUT', access: 'COLOR_ATTACHMENT_READ', kind: 'img' }
      ],
      compute: [
        { stage: 'COMPUTE_SHADER', access: 'SHADER_READ', kind: 'any' },
        { stage: 'COMPUTE_SHADER', access: 'SHADER_WRITE', kind: 'any' },
        { stage: 'COMPUTE_SHADER', access: 'UNIFORM_READ', kind: 'buf' }
      ],
      transfer: [
        { stage: 'TRANSFER', access: 'TRANSFER_READ', kind: 'any' },
        { stage: 'TRANSFER', access: 'TRANSFER_WRITE', kind: 'any' }
      ]
    };
    var queues = QUEUES;
    var qCommands = { graphics: [], compute: [], transfer: [] };
    var cmdSeq = 0;

    function pickResource(q, wantKind, exclude) {
      for (var tries = 0; tries < 10; tries++) {
        var rid = resIds[Math.floor(rnd() * resIds.length)];
        if (exclude && exclude[rid]) continue;
        var res = doc.resources.filter(function (x) { return x.id === rid; })[0];
        if (wantKind === 'img' && res.type !== 'image') continue;
        if (wantKind === 'buf' && res.type !== 'buffer') continue;
        return res;
      }
      return doc.resources[Math.floor(rnd() * doc.resources.length)];
    }

    chunks.forEach(function (k) {
      var q = queues[Math.floor(rnd() * 3)];
      var accesses = [];
      var usedInCmd = {};
      for (var a = 0; a < k; a++) {
        var cand = pool[q][Math.floor(rnd() * pool[q].length)];
        var res = pickResource(q, cand.kind, usedInCmd);
        usedInCmd[res.id] = 1;
        var acc = { resource: res.id, stage: cand.stage, access: cand.access };
        if (res.type === 'image') {
          acc.mip = Math.floor(rnd() * res.mipLevels);
          acc.layer = Math.floor(rnd() * res.arrayLayers);
          if (rnd() < 0.5) acc.layout = res.initialLayouts[acc.mip][acc.layer];
        } else {
          var maxSz = Math.min(4096, res.byteSize);
          var sz = 1 + Math.floor(rnd() * maxSz);
          var off = Math.floor(rnd() * Math.max(1, res.byteSize - sz));
          acc.offset = off; acc.size = sz;
        }
        accesses.push(acc);
      }
      var type = q === 'transfer' ? 'copy' : (q === 'compute' ? 'dispatch' : (rnd() < 0.5 ? 'draw' : 'draw'));
      qCommands[q].push({ id: 'c' + (cmdSeq++), type: type, accesses: accesses });
    });

    var stageChoices = {
      graphics: ['TOP_OF_PIPE', 'VERTEX_SHADER', 'FRAGMENT_SHADER', 'EARLY_FRAGMENT_TESTS',
        'COLOR_ATTACHMENT_OUTPUT', 'BOTTOM_OF_PIPE', 'ALL_GRAPHICS'],
      compute: ['TOP_OF_PIPE', 'COMPUTE_SHADER', 'BOTTOM_OF_PIPE'],
      transfer: ['TOP_OF_PIPE', 'TRANSFER', 'BOTTOM_OF_PIPE']
    };
    for (var bn = 0; bn < nBarriers; bn++) {
      var qb = queues[Math.floor(rnd() * 3)];
      var srcN = 1 + Math.floor(rnd() * 2), dstN = 1 + Math.floor(rnd() * 2);
      var srcMask = [], dstMask = [];
      for (var s1 = 0; s1 < srcN; s1++) srcMask.push(stageChoices[qb][Math.floor(rnd() * stageChoices[qb].length)]);
      for (var s2 = 0; s2 < dstN; s2++) dstMask.push(stageChoices[qb][Math.floor(rnd() * stageChoices[qb].length)]);
      var barrier = { id: 'b' + (cmdSeq++), type: 'barrier', srcStageMask: uniq(srcMask), dstStageMask: uniq(dstMask),
        memoryBarriers: [], imageBarriers: [], bufferBarriers: [] };
      if (rnd() < 0.5) {
        barrier.memoryBarriers.push({
          srcAccessMask: rnd() < 0.5 ? ['SHADER_WRITE', 'COLOR_ATTACHMENT_WRITE'] : [],
          dstAccessMask: rnd() < 0.6 ? ['SHADER_READ', 'TRANSFER_READ'] : []
        });
      }
      if (rnd() < 0.35) {
        var imgs = doc.resources.filter(function (x) { return x.type === 'image'; });
        var ir = imgs[Math.floor(rnd() * imgs.length)];
        var mip = Math.floor(rnd() * ir.mipLevels), layer = Math.floor(rnd() * ir.arrayLayers);
        var oldL = LAYOUTS[Math.floor(rnd() * LAYOUTS.length)];
        var newL = LAYOUTS[Math.floor(rnd() * LAYOUTS.length)];
        barrier.imageBarriers.push({ resource: ir.id, baseMip: mip, mipCount: 1, baseLayer: layer, layerCount: 1,
          oldLayout: oldL, newLayout: newL,
          srcAccessMask: rnd() < 0.5 ? ['COLOR_ATTACHMENT_WRITE'] : [],
          dstAccessMask: rnd() < 0.5 ? ['SHADER_READ'] : [] });
      }
      qCommands[qb].push(barrier);
    }

    // 每队列按块切分提交（保持命令顺序）；单向跨队列交接：compute/transfer 发信 -> graphics 等待（不成环）
    var semVal = new Array(8).fill(0);
    var handoffs = [];
    QUEUES.forEach(function (q) {
      var cmds = qCommands[q];
      var pos = 0, g = 0;
      while (pos < cmds.length) {
        var chunkSize = 14 + Math.floor(rnd() * 18);
        var part = cmds.slice(pos, pos + chunkSize);
        pos += chunkSize;
        var sub = { id: 'sub_' + q + '_' + g++, queue: q, waits: [], signals: [], commands: part };
        if (q !== 'graphics' && rnd() < 0.5 && doc.semaphores.length) {
          var semIdx = Math.floor(rnd() * doc.semaphores.length);
          semVal[semIdx]++;
          var sv = semVal[semIdx];
          sub.signals.push({ sem: 'sem' + semIdx, value: sv,
            stage: q === 'compute' ? 'COMPUTE_SHADER' : 'TRANSFER' });
          handoffs.push({ sem: 'sem' + semIdx, value: sv });
        }
        doc.submissions.push(sub);
      }
    });
    var gsubs = doc.submissions.filter(function (s) { return s.queue === 'graphics'; });
    handoffs.forEach(function (hf, i) {
      if (gsubs.length) {
        var target = gsubs[i % gsubs.length];
        target.waits.push({ sem: hf.sem, value: hf.value, stage: 'VERTEX_SHADER' });
      }
    });

    return doc;
  }

  // 风险大全：覆盖各类输入错误与队内风险（界面演示/QA 用）
  function makeViolationsDoc() {
    return {
      name: 'violations_showcase',
      heaps: [{ id: 'heap0', sizeBytes: 65536 }],
      resources: [
        { id: 'img_undef', type: 'image', mipLevels: 2, arrayLayers: 2,
          initialLayouts: [['UNDEFINED', 'UNDEFINED'], ['UNDEFINED', 'UNDEFINED']] },
        { id: 'buf_a', type: 'buffer', byteSize: 1024, heapId: 'heap0', heapOffset: 0 },
        { id: 'buf_b', type: 'buffer', byteSize: 1024, heapId: 'heap0', heapOffset: 512 }
      ],
      semaphores: [{ id: 'sem_x', initialValue: 0 }],
      submissions: [
        { id: 'sub_errors', queue: 'graphics', waits: [], signals: [], commands: [
          { id: 'bad_stage', type: 'draw', accesses: [
            { resource: 'buf_a', offset: 0, size: 64, stage: 'VERTEX_SHADER', access: 'TRANSFER_WRITE' } ] },
          { id: 'bad_mip', type: 'draw', accesses: [
            { resource: 'img_undef', mip: 5, layer: 0, stage: 'FRAGMENT_SHADER', access: 'SHADER_READ', layout: 'GENERAL' } ] },
          { id: 'bad_range', type: 'copy', accesses: [
            { resource: 'buf_a', offset: 900, size: 200, stage: 'TRANSFER', access: 'TRANSFER_WRITE' } ] },
          { id: 'uninit_read', type: 'draw', accesses: [
            { resource: 'img_undef', mip: 0, layer: 0, stage: 'FRAGMENT_SHADER', access: 'SHADER_READ', layout: 'GENERAL' } ] },
          { id: 'alias_w1', type: 'copy', accesses: [
            { resource: 'buf_a', offset: 0, size: 1024, stage: 'TRANSFER', access: 'TRANSFER_WRITE' } ] },
          { id: 'alias_r1', type: 'copy', accesses: [
            { resource: 'buf_b', offset: 0, size: 1024, stage: 'TRANSFER', access: 'TRANSFER_READ' } ] }
        ] },
        { id: 'sub_sig_desc1', queue: 'transfer', waits: [], signals: [
          { sem: 'sem_x', value: 2, stage: 'TRANSFER' } ], commands: [
          { id: 'sd1', type: 'copy', accesses: [
            { resource: 'buf_a', offset: 0, size: 256, stage: 'TRANSFER', access: 'TRANSFER_WRITE' } ] } ] },
        { id: 'sub_sig_desc2', queue: 'transfer', waits: [], signals: [
          { sem: 'sem_x', value: 1, stage: 'TRANSFER' } ], commands: [
          { id: 'sd2', type: 'copy', accesses: [
            { resource: 'buf_a', offset: 256, size: 256, stage: 'TRANSFER', access: 'TRANSFER_WRITE' } ] } ] },
        { id: 'sub_wait_missing', queue: 'graphics',
          waits: [ { sem: 'sem_x', value: 9, stage: 'VERTEX_SHADER' } ], signals: [], commands: [
          { id: 'wm1', type: 'draw', accesses: [
            { resource: 'buf_a', offset: 0, size: 64, stage: 'VERTEX_SHADER', access: 'VERTEX_ATTRIBUTE_READ' } ] } ] }
      ]
    };
  }

  // 三环死锁演示：A(gfx) -> B(compute) -> C(transfer) -> A
  function makeDeadlockDoc() {
    return {
      name: 'timeline_deadlock_3ring',
      heaps: [],
      resources: [{ id: 'buf_cycle', type: 'buffer', byteSize: 256 }],
      semaphores: [
        { id: 's1', initialValue: 0 }, { id: 's2', initialValue: 0 }, { id: 's3', initialValue: 0 }
      ],
      submissions: [
        { id: 'sub_A_gfx', queue: 'graphics',
          waits: [ { sem: 's3', value: 1, stage: 'FRAGMENT_SHADER' } ],
          signals: [ { sem: 's1', value: 1, stage: 'COLOR_ATTACHMENT_OUTPUT' } ],
          commands: [ { id: 'A1', type: 'draw', accesses: [
            { resource: 'buf_cycle', offset: 0, size: 256, stage: 'FRAGMENT_SHADER', access: 'SHADER_WRITE' } ] } ] },
        { id: 'sub_B_compute', queue: 'compute',
          waits: [ { sem: 's1', value: 1, stage: 'COMPUTE_SHADER' } ],
          signals: [ { sem: 's2', value: 1, stage: 'COMPUTE_SHADER' } ],
          commands: [ { id: 'B1', type: 'dispatch', accesses: [
            { resource: 'buf_cycle', offset: 0, size: 256, stage: 'COMPUTE_SHADER', access: 'SHADER_WRITE' } ] } ] },
        { id: 'sub_C_transfer', queue: 'transfer',
          waits: [ { sem: 's2', value: 1, stage: 'TRANSFER' } ],
          signals: [ { sem: 's3', value: 1, stage: 'TRANSFER' } ],
          commands: [ { id: 'C1', type: 'copy', accesses: [
            { resource: 'buf_cycle', offset: 0, size: 256, stage: 'TRANSFER', access: 'TRANSFER_WRITE' } ] } ] }
      ]
    };
  }

  // 空白文档（界面“空白画布”）
  function makeBlankDoc() {
    return { name: '未命名案例', heaps: [], resources: [], semaphores: [], submissions: [] };
  }

  /* ============================ 导出 API ============================ */

  return {
    VERSION: VERSION,
    CONST: {
      QUEUES: QUEUES, QUEUE_LABEL: QUEUE_LABEL, QUEUE_COLOR: QUEUE_COLOR,
      CHAINS: CHAINS, CONCRETE_STAGES: CONCRETE_STAGES, COMPOSITE_STAGES: COMPOSITE_STAGES,
      ACCESS_TYPES: ACCESS_TYPES, READ_ACCESS: Object.keys(READ_ACCESS), WRITE_ACCESS: Object.keys(WRITE_ACCESS),
      LEGAL_STAGE_ACCESS: LEGAL_STAGE_ACCESS, LAYOUTS: LAYOUTS, FINDING_META: FINDING_META,
      REPAIR_CODES: Object.keys(REPAIR_CODES)
    },
    analyze: analyze,
    verify: analyze,
    repair: repair,
    parseJSON: parseJSON,
    toJSON: toJSON,
    clone: clone,
    mulberry32: mulberry32,
    generateStress: generateStress,
    makeViolationsDoc: makeViolationsDoc,
    makeDeadlockDoc: makeDeadlockDoc,
    makeBlankDoc: makeBlankDoc
  };
});
