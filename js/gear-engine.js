/*!
 * gear-engine.js — 齿轮箱离合台账 · 核心演算引擎
 *
 * 纯本地实现，不依赖任何机械仿真 / 图算法库：
 *   - 精确有理数（BigInt 分子 / 分母，每次运算约分，符号归分子）
 *   - 带权并查集（weighted DSU）维护 ω_to = ratio · ω_from 的有理势差
 *   - 环路乘积 ≠ 1、同组马达换算转速不一致 → 整组卡死
 *   - 单时刻快照 analyzePrefix()：重放前 k 条指令，重建活动离合 / 马达
 *   - 全量预设查询 runPresetQueries()：把每条接合 / 马达约束的生效时间
 *     区间挂到线段树，DFS + 回滚并查集，一遍算出所有 query 事件的答案
 *
 * 同时支持浏览器经典脚本（window.GearEngine）与 Node CommonJS（require）。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.GearEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var B = BigInt;

  /* ============================ 精确有理数 ============================ */

  function gcdBig(a, b) {
    if (a < 0n) a = -a;
    if (b < 0n) b = -b;
    while (b !== 0n) { var t = a % b; a = b; b = t; }
    return a;
  }

  function toBigInt(x) {
    if (typeof x === 'bigint') return x;
    if (typeof x === 'number') {
      if (!Number.isFinite(x) || !Number.isInteger(x)) {
        throw new Error('有理分量必须是整数，收到: ' + String(x));
      }
      return B(x);
    }
    if (typeof x === 'string') {
      var s = x.trim();
      if (/^-?\d+$/.test(s)) return B(s);
      throw new Error('有理分量必须是整数字符串，收到: ' + x);
    }
    throw new Error('无法识别的有理分量: ' + String(x));
  }

  /** 构造约分后的有理数 [分子 BigInt, 分母 BigInt]，分母恒正。 */
  function rat(num, den) {
    var n = toBigInt(num);
    var d = den === undefined || den === null ? 1n : toBigInt(den);
    if (d === 0n) throw new Error('有理数分母不能为 0');
    if (n === 0n) return [0n, 1n];
    if (d < 0n) { n = -n; d = -d; }
    var g = gcdBig(n, d);
    return [n / g, d / g];
  }

  var R_ONE = [1n, 1n];

  function rmul(a, b) { return rat(a[0] * b[0], a[1] * b[1]); }
  function rdiv(a, b) { return rat(a[0] * b[1], a[1] * b[0]); } /* a / b */
  function rinv(a) { return rat(a[1], a[0]); }
  function req(a, b) { return a[0] === b[0] && a[1] === b[1]; }
  function rtext(r) { return r[1] === 1n ? String(r[0]) : r[0].toString() + '/' + r[1].toString(); }
  function rdecimal(r) { return Number(r[0]) / Number(r[1]); }

  /* ============================ 样例数据（与 samples/gear-clutches.json 一致） ============================ */

  var SAMPLE_DOC = {
    shafts: [0, 1, 2],
    events: [
      { op: 'join', id: 10, from: 0, to: 1, ratio: [-2, 3] },
      { op: 'motor', shaft: 0, speed: [3, 1] },
      { op: 'query', from: 0, to: 1 },
      { op: 'join', id: 11, from: 1, to: 2, ratio: [3, 2] },
      { op: 'query', from: 1, to: 2 },
      { op: 'open', id: 10 },
      { op: 'motor', shaft: 0, speed: null },
      { op: 'query', from: 0, to: 2 }
    ]
  };

  /* ============================ 输入预处理 ============================ */

  function GearInputError(message) { this.name = 'GearInputError'; this.message = message; }
  GearInputError.prototype = Object.create(Error.prototype);
  GearInputError.prototype.constructor = GearInputError;

  /**
   * 把原始 JSON 文档编译成带内部节点编号的 PreparedDocument。
   * 轴号可以是任意 JSON 值（数字 / 字符串）；事件引用到 shafts 之外的轴号时自动补入。
   */
  function prepareDocument(doc) {
    if (!doc || typeof doc !== 'object') throw new GearInputError('JSON 顶层必须是对象');
    if (!Array.isArray(doc.shafts)) throw new GearInputError('缺少 shafts 数组');
    if (!Array.isArray(doc.events)) throw new GearInputError('缺少 events 数组');

    var shaftIds = [];
    var nodeOf = new Map();
    doc.shafts.forEach(function (s) {
      if (s === null || s === undefined) throw new GearInputError('shafts 中存在空轴号');
      if (!nodeOf.has(s)) { nodeOf.set(s, shaftIds.length); shaftIds.push(s); }
    });

    function ensureNode(id, where) {
      if (id === null || id === undefined) throw new GearInputError(where + ' 引用了空轴号');
      if (!nodeOf.has(id)) { nodeOf.set(id, shaftIds.length); shaftIds.push(id); }
      return nodeOf.get(id);
    }
    function readRatio(pair, where, label) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new GearInputError(where + ' ' + label + ' 必须是 [分子, 分母] 整数对');
      }
      var r = rat(pair[0], pair[1]);
      return r;
    }

    var events = new Array(doc.events.length);
    var warnings = [];
    var queryCount = 0;

    doc.events.forEach(function (ev, i) {
      var where = '第 ' + (i + 1) + ' 条指令';
      if (!ev || typeof ev !== 'object') throw new GearInputError(where + ' 不是对象');

      if (ev.op === 'join') {
        if (ev.id === undefined || ev.id === null) throw new GearInputError(where + ' join 缺少 id');
        var u = ensureNode(ev.from, where);
        var v = ensureNode(ev.to, where);
        var r = readRatio(ev.ratio, where, 'join #' + ev.id + ' 的 ratio');
        if (r[0] === 0n) throw new GearInputError(where + ' join #' + ev.id + ' 的倍率必须非零');
        events[i] = { op: 'join', index: i, id: ev.id, fromId: ev.from, toId: ev.to, u: u, v: v, r: r };
      } else if (ev.op === 'open') {
        if (ev.id === undefined || ev.id === null) throw new GearInputError(where + ' open 缺少 id');
        events[i] = { op: 'open', index: i, id: ev.id };
      } else if (ev.op === 'motor') {
        var s = ensureNode(ev.shaft, where);
        var m = null;
        if (ev.speed !== null && ev.speed !== undefined) {
          m = readRatio(ev.speed, where, 'motor 轴 ' + ev.shaft + ' 的 speed');
        }
        events[i] = { op: 'motor', index: i, shaftId: ev.shaft, s: s, m: m };
      } else if (ev.op === 'query') {
        var a = ensureNode(ev.from, where);
        var b = ensureNode(ev.to, where);
        events[i] = {
          op: 'query', index: i, fromId: ev.from, toId: ev.to,
          a: a, b: b, queryOrder: queryCount++
        };
      } else {
        warnings.push(where + ' 未知 op: ' + String(ev.op));
        events[i] = { op: 'unknown', index: i, raw: ev };
      }
    });

    return {
      shaftIds: shaftIds,
      nodeOf: nodeOf,
      events: events,
      eventCount: events.length,
      queryCount: queryCount,
      warnings: warnings,
      raw: doc
    };
  }

  /* ============================ 带权并查集（支持回滚） ============================ */

  /**
   * 势差约定：w[x] 满足 ω_x = w[x] · ω_parent[x]。
   * find(x) 返回 [根节点, c]，其中 c = ω_x / ω_root（路径上 w 之积，已约分）。
   * 不使用路径压缩（回滚友好），靠按大小合并保证 find 深度 O(log n)。
   *
   * journalEnabled=true 时所有元数据变更记入扁平日志 [arr,index,old,...]，
   * checkpoint()/rollback(cp) 供线段树 DFS 使用。
   */
  function WeightedDSU(n, journalEnabled) {
    this.n = n;
    this.parent = new Int32Array(n);
    this.size = new Int32Array(n);
    this.w = new Array(n);
    this.bad = new Uint8Array(n);       // 根：整组卡死（环路矛盾 / 马达冲突）
    this.anchor = new Array(n).fill(null); // 根：根轴的绝对转速 Rational（来自马达换算）
    for (var i = 0; i < n; i++) { this.parent[i] = i; this.size[i] = 1; this.w[i] = R_ONE; }
    this.journal = journalEnabled ? [] : null;
  }

  WeightedDSU.prototype.checkpoint = function () { return this.journal ? this.journal.length : -1; };

  WeightedDSU.prototype._set = function (arr, i, val) {
    if (this.journal) this.journal.push(arr, i, arr[i]);
    arr[i] = val;
  };

  WeightedDSU.prototype.rollback = function (cp) {
    var j = this.journal;
    if (!j) return;
    while (j.length > cp) {
      var oldVal = j.pop();
      var idx = j.pop();
      var arr = j.pop();
      arr[idx] = oldVal;
    }
  };

  WeightedDSU.prototype.find = function (x) {
    var c = R_ONE;
    var cur = x;
    while (this.parent[cur] !== cur) {
      c = rmul(c, this.w[cur]);
      cur = this.parent[cur];
    }
    return [cur, c];
  };

  WeightedDSU.prototype._setBad = function (r) {
    if (!this.bad[r]) this._set(this.bad, r, 1);
  };

  /**
   * 加入一条接合约束 ω_v = r · ω_u。
   * 返回冲突描述（无冲突返回 null）。
   */
  WeightedDSU.prototype.addEdge = function (u, v, r) {
    var fu = this.find(u);
    var ru = fu[0], cu = fu[1];
    var fv = this.find(v);
    var rv = fv[0], cv = fv[1];

    if (ru === rv) {
      // 已有路径给出 ω_v/ω_u = cv/cu；新边要求 = r。
      var pathRatio = rdiv(cv, cu);
      if (!req(r, pathRatio)) {
        this._setBad(ru);
        return {
          type: 'cycle', u: u, v: v, r: r,
          pathRatio: pathRatio,
          loopProduct: rdiv(r, pathRatio) // 绕环一周倍率积，应为 1
        };
      }
      return null;
    }

    // cv · ω_rv = r · cu · ω_ru  =>  ω_rv = W · ω_ru，W = r·cu/cv
    var W = rdiv(rmul(r, cu), cv);

    if (this.size[ru] < this.size[rv]) {
      // 把 ru 挂到 rv 下：w[ru] = ω_ru/ω_rv = 1/W
      var k = rinv(W);
      this._set(this.parent, ru, rv);
      this._set(this.w, ru, k);
      this._set(this.size, rv, this.size[rv] + this.size[ru]);
      this._mergeAnchor(rv, ru, k);
      if (this.bad[ru]) this._setBad(rv);
    } else {
      // 把 rv 挂到 ru 下：w[rv] = W
      this._set(this.parent, rv, ru);
      this._set(this.w, rv, W);
      this._set(this.size, ru, this.size[ru] + this.size[rv]);
      this._mergeAnchor(ru, rv, W);
      if (this.bad[rv]) this._setBad(ru);
    }
    return null;
  };

  /**
   * 合并两个根的马达锚点。child 根变量满足 ω_child = k · ω_root；
   * child 上马达换算出的 child 绝对转速 ac 意味着 ω_root = ac / k。
   */
  WeightedDSU.prototype._mergeAnchor = function (root, child, k) {
    var ac = this.anchor[child];
    if (ac === null) return;
    var impliedRoot = rdiv(ac, k);
    var ar = this.anchor[root];
    if (ar === null) {
      this._set(this.anchor, root, impliedRoot);
    } else if (!req(ar, impliedRoot)) {
      this._setBad(root); // 同组马达换算转速不一致
    }
  };

  /** 加入一台马达：轴 s 绝对转速 m（可为 0）。返回冲突描述或 null。 */
  WeightedDSU.prototype.addMotor = function (s, m) {
    var fs = this.find(s);
    var r = fs[0], c = fs[1];
    var A = rdiv(m, c); // ω_root = m / c
    var a = this.anchor[r];
    if (a === null) { this._set(this.anchor, r, A); return null; }
    if (!req(a, A)) {
      this._setBad(r);
      return { type: 'motor', shaft: s, speed: m, implied: A, existing: a };
    }
    return null;
  };

  /** 回答两节点关系；Rational 以 BigInt 数组返回。 */
  WeightedDSU.prototype.pairAnswer = function (a, b) {
    var fa = this.find(a);
    var ra = fa[0], ca = fa[1];
    var fb = this.find(b);
    var rb = fb[0], cb = fb[1];
    if (ra !== rb) return { sameGroup: false, locked: false, root: null, ratio: null, anchor: null, speedA: null, speedB: null };
    var anchor = this.anchor[ra];
    return {
      sameGroup: true,
      locked: !!this.bad[ra],
      root: ra,
      ratio: rdiv(cb, ca),           // ω_b / ω_a
      anchor: anchor,
      speedA: anchor ? rmul(ca, anchor) : null,
      speedB: anchor ? rmul(cb, anchor) : null
    };
  };

  /* ============================ 答案格式化 ============================ */

  /** 把 pairAnswer 的原始结果转成可 JSON 化 / 可直接显示的视图。 */
  function formatAnswer(ans, prepared, fromId, toId) {
    if (!ans.sameGroup) {
      return {
        sameGroup: false, locked: false, from: fromId, to: toId, rootId: null,
        ratioText: null, ratioNum: null, ratioDen: null,
        motorized: false, anchorText: null,
        speedFromText: null, speedToText: null,
        speedFromNum: null, speedFromDen: null,
        speedToNum: null, speedToDen: null
      };
    }
    return {
      sameGroup: true,
      locked: ans.locked,
      from: fromId,
      to: toId,
      rootId: prepared.shaftIds[ans.root],
      ratioText: rtext(ans.ratio),
      ratioNum: ans.ratio[0].toString(),
      ratioDen: ans.ratio[1].toString(),
      motorized: ans.anchor !== null,
      anchorText: ans.anchor ? rtext(ans.anchor) : null,
      speedFromText: ans.speedA ? rtext(ans.speedA) : null,
      speedToText: ans.speedB ? rtext(ans.speedB) : null,
      speedFromNum: ans.speedA ? ans.speedA[0].toString() : null,
      speedFromDen: ans.speedA ? ans.speedA[1].toString() : null,
      speedToNum: ans.speedB ? ans.speedB[0].toString() : null,
      speedToDen: ans.speedB ? ans.speedB[1].toString() : null
    };
  }

  /* ============================ 单时刻快照（网页拖动 / 交互查询用） ============================ */

  /**
   * 计算状态前缀 k：已执行 events[0..k-1]。
   * query 事件本身不改状态，所以预设查询位于事件下标 i 时用 k=i 求值，
   * 与“跳到第 i+1 条指令后”（k=i+1）完全等价。
   */
  function analyzePrefix(prepared, k) {
    var evs = prepared.events;
    var K = Math.max(0, Math.min(k | 0, evs.length));
    var n = prepared.shaftIds.length;
    var dsu = new WeightedDSU(n, false);

    var activeEdges = new Map();  // join id -> prepared join event（重复 join 同 id 以新替旧）
    var motorMap = new Map();    // 节点 -> Rational | null（最近一次 motor 指令）

    for (var i = 0; i < K; i++) {
      var ev = evs[i];
      if (ev.op === 'join') activeEdges.set(ev.id, ev);
      else if (ev.op === 'open') activeEdges.delete(ev.id);
      else if (ev.op === 'motor') motorMap.set(ev.s, ev.m);
    }

    var cycleConflicts = [];
    activeEdges.forEach(function (e) {
      var c = dsu.addEdge(e.u, e.v, e.r);
      if (c) {
        c.edgeId = e.id;
        c.fromId = e.fromId;
        c.toId = e.toId;
        cycleConflicts.push(c);
      }
    });

    var motorConflicts = [];
    motorMap.forEach(function (m, s) {
      if (!m) return;
      var c = dsu.addMotor(s, m);
      if (c) { c.shaftId = prepared.shaftIds[s]; motorConflicts.push(c); }
    });

    // 枚举连通组 + 每轴系数 / 精确转速
    var groupMap = new Map();
    var rootOf = new Array(n);
    for (var x = 0; x < n; x++) {
      var f = dsu.find(x);
      var r = f[0], c = f[1];
      rootOf[x] = r;
      var g = groupMap.get(r);
      if (!g) {
        g = {
          rootNode: r,
          rootId: prepared.shaftIds[r],
          members: [],
          locked: !!dsu.bad[r],
          anchor: dsu.anchor[r],
          motorCount: 0,
          motorDetails: [],
          conflicts: []
        };
        groupMap.set(r, g);
      }
      var motor = motorMap.has(x) ? motorMap.get(x) : null;
      if (motor) g.motorCount++;
      g.members.push({
        node: x,
        id: prepared.shaftIds[x],
        coeff: c,
        motor: motor,
        speed: dsu.anchor[r] ? rmul(c, dsu.anchor[r]) : null
      });
    }

    // 逐组核对马达换算值，给出可读的马达冲突明细
    var motorDetailByRoot = new Map();
    motorMap.forEach(function (m, s) {
      if (!m) return;
      var fr = dsu.find(s);
      var r = fr[0], c = fr[1];
      var implied = rdiv(m, c);
      if (!motorDetailByRoot.has(r)) motorDetailByRoot.set(r, []);
      motorDetailByRoot.get(r).push({ shaftId: prepared.shaftIds[s], speed: m, implied: implied });
    });

    var groups = [];
    groupMap.forEach(function (g) {
      var det = motorDetailByRoot.get(g.rootNode) || [];
      g.motorDetails = det;
      var seen = new Map();
      det.forEach(function (d) {
        var key = d.implied[0].toString() + '/' + d.implied[1].toString();
        if (!seen.has(key)) seen.set(key, d.implied);
      });
      if (seen.size > 1) g.locked = true;
      groups.push(g);
    });

    return {
      k: K,
      dsu: dsu,
      groups: groups,
      groupByRoot: groupMap,
      rootOf: rootOf,
      activeEdges: Array.from(activeEdges.values()),
      activeMotorCount: Array.from(motorMap.values()).filter(function (m) { return !!m; }).length,
      cycleConflicts: cycleConflicts,
      motorConflicts: motorConflicts
    };
  }

  /* ============================ 全量预设查询：线段树 + 回滚 DSU ============================ */

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
    return Date.now();
  }

  /**
   * 对日志中所有 op:"query" 事件一次性求值。
   *
   * 时间坐标 k = 前缀长度（stateAt(k) = 执行 events[0..k-1] 后的状态）。
   * 每条接合 / 马达赋值在时间轴上是一个连续生效区间：
   *   join 于下标 j        → 从 k=j+1 生效；
   *   open 于下标 o        → 到 k=o 为止（o 时 open 尚未执行）；
   *   motor 于下标 m       → 赋值从 k=m+1 生效，被同轴下一次 motor 覆盖事件截断。
   * 区间分解到迭代线段树的 O(log E) 个节点，DFS 时用回滚并查集应用路径上的约束，
   * 在查询所在叶子直接回答。复杂度 O((I·log E + Q)·log N) 次有理运算，
   * I 为约束区间数，N ≤ 4096；60k 指令规模下远低于 8 秒预算。
   */
  function runPresetQueries(prepared) {
    var t0 = nowMs();
    var E = prepared.eventCount;
    var leafCount = E + 1;
    var P = 1;
    while (P < leafCount) P <<= 1;
    var tree = new Array(2 * P); // 节点 -> ops 数组（惰性创建）

    function addInterval(l, r, op) {
      if (l > r) return;
      var L = l + P;
      var R = r + 1 + P; // 半开 [l, r+1)
      while (L < R) {
        if (L & 1) { (tree[L] || (tree[L] = [])).push(op); L++; }
        if (R & 1) { R--; (tree[R] || (tree[R] = [])).push(op); }
        L >>= 1; R >>= 1;
      }
    }

    // ---- 接合边生效区间（按 join id 跟踪；同 id 重复 join 以新边接续） ----
    var activeJoin = new Map(); // id -> { start:k, op }
    prepared.events.forEach(function (ev) {
      if (ev.op === 'join') {
        var old = activeJoin.get(ev.id);
        if (old) addInterval(old.start, ev.index, old.op);
        activeJoin.set(ev.id, {
          start: ev.index + 1,
          op: { t: 0, u: ev.u, v: ev.v, r: ev.r, edgeId: ev.id }
        });
      } else if (ev.op === 'open') {
        var cur = activeJoin.get(ev.id);
        if (cur) { addInterval(cur.start, ev.index, cur.op); activeJoin.delete(ev.id); }
      }
    });
    activeJoin.forEach(function (a) { addInterval(a.start, E, a.op); });

    // ---- 马达赋值区间（按轴跟踪；null 表示摘除，不产生约束） ----
    var activeMotor = new Map(); // node -> { start:k, m:Rational|null }
    prepared.events.forEach(function (ev) {
      if (ev.op !== 'motor') return;
      var prev = activeMotor.get(ev.s);
      if (prev && prev.m) addInterval(prev.start, ev.index, { t: 1, s: ev.s, m: prev.m });
      activeMotor.set(ev.s, { start: ev.index + 1, m: ev.m });
    });
    activeMotor.forEach(function (a, s) {
      if (a.m) addInterval(a.start, E, { t: 1, s: s, m: a.m });
    });

    // ---- 查询挂到其事件下标对应的叶子 k=index ----
    var queriesAt = new Array(leafCount);
    var queryEvents = [];
    prepared.events.forEach(function (ev) {
      if (ev.op !== 'query') return;
      if (!queriesAt[ev.index]) queriesAt[ev.index] = [];
      queriesAt[ev.index].push(ev);
      queryEvents.push(ev);
    });

    var dsu = new WeightedDSU(prepared.shaftIds.length, true);
    var results = new Array(prepared.queryCount);

    (function dfs(node, lo, hi) {
      var cp = dsu.checkpoint();
      var ops = tree[node];
      if (ops) {
        for (var i = 0; i < ops.length; i++) {
          var op = ops[i];
          if (op.t === 0) dsu.addEdge(op.u, op.v, op.r);
          else dsu.addMotor(op.s, op.m);
        }
      }
      if (hi - lo === 1) {
        var qs = queriesAt[lo];
        if (qs) {
          for (var j = 0; j < qs.length; j++) {
            var ev = qs[j];
            var ans = dsu.pairAnswer(ev.a, ev.b);
            results[ev.queryOrder] = formatAnswer(ans, prepared, ev.fromId, ev.toId);
          }
        }
      } else {
        var mid = (lo + hi) >> 1;
        dfs(node << 1, lo, mid);
        dfs((node << 1) | 1, mid, hi);
      }
      dsu.rollback(cp);
    })(1, 0, P);

    var t1 = nowMs();

    var queries = queryEvents.map(function (ev) {
      return {
        eventIndex: ev.index,
        eventNumber: ev.index + 1,
        from: ev.fromId,
        to: ev.toId,
        result: results[ev.queryOrder]
      };
    });

    return {
      elapsedMs: t1 - t0,
      queryCount: prepared.queryCount,
      eventCount: E,
      shaftCount: prepared.shaftIds.length,
      queries: queries,
      results: results
    };
  }

  /* ============================ 满额压测日志生成（确定性，供自测 / 页面按钮） ============================ */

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
   * 生成满额压测日志（确定性）。
   * style:
   *   'adversarial'（默认）— 纯随机接合 / 马达，稠密随机环大量矛盾，用于最硬性能与对拍；
   *   'structured'         — 写实齿轮箱：若干条天然一致的传动链（树）、匹配平行边、
   *                           按链乘积精确换算的多马达，外加少量故意矛盾环 / 马达冲突，
   *                           并在时间轴后段 open / 修正，形成“卡死→恢复”窗口。
   * 规模默认 4096 轴、60000 指令、12000 查询。
   */
  function createStressLog(opts) {
    opts = opts || {};
    if (opts.style === 'structured') return createStructuredLog(opts);
    var shaftCount = opts.shaftCount || 4096;
    var eventCount = opts.eventCount || 60000;
    var queryCount = opts.queryCount == null ? 12000 : opts.queryCount;
    var seed = opts.seed == null ? 46793 : opts.seed;
    if (queryCount > eventCount) throw new GearInputError('queryCount 不能超过 eventCount');

    var rnd = mulberry32(seed);
    function ri(n) { return Math.floor(rnd() * n); }
    var ratioPool = [
      [1, 1], [2, 1], [-2, 1], [1, 2], [3, 2], [-3, 2], [2, 3],
      [5, 2], [-1, 1], [4, 3], [3, 4], [5, 3], [-4, 3], [7, 5], [1, 3], [3, 5]
    ];
    function pickRatio() { return ratioPool[ri(ratioPool.length)]; }

    var shafts = [];
    for (var i = 0; i < shaftCount; i++) shafts.push(i);

    var qSlots = new Set();
    while (qSlots.size < queryCount) qSlots.add(ri(eventCount));

    var events = new Array(eventCount);
    var activeIds = [];
    var nextId = 1;

    for (var idx = 0; idx < eventCount; idx++) {
      if (qSlots.has(idx)) {
        events[idx] = { op: 'query', from: ri(shaftCount), to: ri(shaftCount) };
        continue;
      }
      var roll = rnd();
      if (activeIds.length > 0 && roll < 0.16) {
        var p = ri(activeIds.length);
        var id = activeIds[p];
        activeIds[p] = activeIds[activeIds.length - 1];
        activeIds.pop();
        events[idx] = { op: 'open', id: id };
      } else if (roll < 0.42) {
        events[idx] = {
          op: 'motor',
          shaft: ri(shaftCount),
          speed: rnd() < 0.12 ? null : pickRatio()
        };
      } else {
        var jid = nextId++;
        events[idx] = {
          op: 'join', id: jid,
          from: ri(shaftCount), to: ri(shaftCount),
          ratio: pickRatio()
        };
        activeIds.push(jid);
      }
    }
    return { shafts: shafts, events: events };
  }

  /** 结构化写实满额日志（见 createStressLog 的 style 说明）。 */
  function createStructuredLog(opts) {
    var shaftCount = opts.shaftCount || 4096;
    var eventCount = opts.eventCount || 60000;
    var queryCount = opts.queryCount == null ? 12000 : opts.queryCount;
    var seed = opts.seed == null ? 46794 : opts.seed;
    var trainSize = opts.trainSize || 32;
    if (shaftCount % trainSize !== 0) throw new GearInputError('structured 模式 shaftCount 必须是 trainSize 的整数倍');
    var trainCount = shaftCount / trainSize;
    var mutationBudget = eventCount - queryCount;

    var rnd = mulberry32(seed);
    function ri(n) { return Math.floor(rnd() * n); }
    var ratioPool = [[1, 1], [2, 1], [-2, 1], [1, 2], [3, 2], [-3, 2], [2, 3], [3, 4], [4, 3], [5, 3], [3, 5]];
    var motorPool = [[1, 1], [3, 1], [-5, 2], [7, 2], [2, 3], [-3, 4], [5, 4], [1, 2]];
    function pickPair(pool) { return pool[ri(pool.length)]; }
    function pairOf(r) { return [r[0], r[1]]; } // BigInt 分量，prepareDocument 可直接消费

    var shafts = [];
    for (var i = 0; i < shaftCount; i++) shafts.push(i);

    var muts = [];
    var nextId = 1;
    var chainRatios = [];   // chainRatios[t][k] = 第 t 条链第 k 个 link 的有理倍率
    var registry = [];      // {t,k,u,v,r}

    // 1) 每条传动链的树状接合（天然一致）
    for (var t = 0; t < trainCount; t++) {
      var base = t * trainSize;
      var rs = [];
      for (var k = 0; k < trainSize - 1; k++) {
        var pair = pickPair(ratioPool);
        var r = rat(pair[0], pair[1]);
        rs.push(r);
        muts.push({ op: 'join', id: nextId++, from: base + k, to: base + k + 1, ratio: pair });
        registry.push({ t: t, k: k, u: base + k, v: base + k + 1, r: r });
      }
      chainRatios.push(rs);
    }
    function chainProduct(t, links) {
      var p = R_ONE;
      for (var i = 0; i < links; i++) p = rmul(p, chainRatios[t][i]);
      return p;
    }

    // 2) 匹配平行边（同端点同倍率，保持一致）
    for (var m2 = 0; m2 < 1200; m2++) {
      var link = registry[ri(registry.length)];
      muts.push({ op: 'join', id: nextId++, from: link.u, to: link.v, ratio: pairOf(link.r) });
    }

    // 3) 每条链基座一台马达（有符号分数转速），部分链在下游轴接第二台“换算一致”的马达
    var baseSpeed = [];
    for (var t2 = 0; t2 < trainCount; t2++) {
      var mp = pickPair(motorPool);
      var mr = rat(mp[0], mp[1]);
      baseSpeed.push(mr);
      muts.push({ op: 'motor', shaft: t2 * trainSize, speed: mp });
      if (rnd() < 0.75) {
        var k2 = 1 + ri(trainSize - 1);
        var agree = rmul(mr, chainProduct(t2, k2));
        muts.push({ op: 'motor', shaft: t2 * trainSize + k2, speed: pairOf(agree) });
      }
    }

    // 4) 少量故意故障：矛盾闭合环（环积恒为 2）+ 错误马达
    var faultTrains = new Set();
    var badJoins = [];
    var conflictMotors = [];
    var faultCount = Math.min(16, trainCount);
    while (faultTrains.size < faultCount) faultTrains.add(ri(trainCount));
    faultTrains.forEach(function (ft) {
      var fb = ft * trainSize;
      var P = chainProduct(ft, trainSize - 1);
      var closeR = rdiv(rat(2, 1), P); // P * closeR = 2
      var jid = nextId++;
      badJoins.push({ id: jid, t: ft });
      muts.push({ op: 'join', id: jid, from: fb + trainSize - 1, to: fb, ratio: pairOf(closeR) });
      if (rnd() < 0.7) {
        var mk = 1 + ri(trainSize - 1);
        var wrong = pickPair(motorPool);
        conflictMotors.push({ shaft: fb + mk, t: ft, k: mk });
        muts.push({ op: 'motor', shaft: fb + mk, speed: wrong });
      }
    });

    // 5) 填充剩余突变指令：绝大多数是一致的匹配平行边 / 按链换算的马达 / 少量摘除
    var resolutionCount = badJoins.length + conflictMotors.length;
    var fillTarget = Math.max(0, mutationBudget - muts.length - resolutionCount);
    for (var f = 0; f < fillTarget; f++) {
      var roll = rnd();
      if (roll < 0.55) {
        var lk = registry[ri(registry.length)];
        muts.push({ op: 'join', id: nextId++, from: lk.u, to: lk.v, ratio: pairOf(lk.r) });
      } else if (roll < 0.92) {
        var tt = ri(trainCount);
        var kk = ri(trainSize);
        var sp = rmul(baseSpeed[tt], chainProduct(tt, kk));
        muts.push({ op: 'motor', shaft: tt * trainSize + kk, speed: pairOf(sp) });
      } else {
        muts.push({ op: 'motor', shaft: ri(shaftCount), speed: null });
      }
    }

    // 6) 收尾修复：松开全部矛盾闭合边；冲突马达改写为换算一致值
    badJoins.forEach(function (bj) { muts.push({ op: 'open', id: bj.id }); });
    conflictMotors.forEach(function (cm) {
      var correct = rmul(baseSpeed[cm.t], chainProduct(cm.t, cm.k));
      muts.push({ op: 'motor', shaft: cm.shaft, speed: pairOf(correct) });
    });

    // 把突变序列与随机查询槽合并成完整事件流
    var qSlots = new Set();
    while (qSlots.size < queryCount) qSlots.add(ri(eventCount));
    var events = new Array(eventCount);
    var mutPos = 0;
    for (var idx = 0; idx < eventCount; idx++) {
      if (qSlots.has(idx)) {
        if (rnd() < 0.65 && trainCount > 0) {
          var qt = ri(trainCount);
          var qa = qt * trainSize + ri(trainSize);
          var qb = qt * trainSize + ri(trainSize);
          events[idx] = { op: 'query', from: qa, to: qb };
        } else {
          events[idx] = { op: 'query', from: ri(shaftCount), to: ri(shaftCount) };
        }
      } else {
        events[idx] = muts[mutPos++] || { op: 'query', from: 0, to: 0 };
      }
    }
    return { shafts: shafts, events: events };
  }

  return {
    version: '1.0.0',
    SAMPLE_DOC: SAMPLE_DOC,
    GearInputError: GearInputError,
    rat: rat, rmul: rmul, rdiv: rdiv, rinv: rinv, req: req, rtext: rtext, rdecimal: rdecimal,
    prepareDocument: prepareDocument,
    WeightedDSU: WeightedDSU,
    formatAnswer: formatAnswer,
    analyzePrefix: analyzePrefix,
    runPresetQueries: runPresetQueries,
    createStressLog: createStressLog
  };
});
