'use strict';
/*
 * FamiliarLineage —— 幻兽谱系花纹概率精确核对引擎（零运行时依赖、无概率推断库）
 *
 * 模型（与 samples/familiar-lineage.json 同构）：
 *   - 每只幻兽持「父、母有序」的两条三位二进制花纹串，记有序双串状态 p = a*8+b，
 *     a,b ∈ 0..7（三位串按左到右对应二进制高位到低位），共 64 态。
 *   - 创始个体（无 father/mother）的先验为若干 {pair:[s0,s1], weight:整数}，
 *     未列出的有序双串权重为 0；各创始个体先验相互独立。
 *   - 传递一条串：首位以 1/2 等概率从亲本的两条串中选一条；之后两个间隙
 *     （第 1→2 位、第 2→3 位）分别以 switchK[g]/16 的概率换串，两次换串独立。
 *   - 同一亲本对不同后代的各次传递，共用该亲本唯一的隐藏有序双串，传递之间条件独立。
 *   - 幼兽的有序双串 = ( 从父亲双串传递出的串, 从母亲双串传递出的串 )。
 *   - count[j] = null 或 0..2：锁定该幻兽两条串在第 j 位上 1 的总数。
 *   - bags/bagEdges 给出分袋树（袋为个体集合，边为袋树边）；每个亲子组
 *     {幼兽,父,母} 的联合因子作用域必须完整落在某个袋中，同一幻兽所在袋须在树上连通。
 *
 * 精确性：
 *   传递概率 T 乘 512 = 2·16·16 后成为整数通道 C[t][p]（枚举 8 条源路径，
 *   每条路径的整数权重为各间隙「换则 k、不换则 16-k」之积）。
 *   任一完整谱系指派的联合权重全部是 BigInt 整数之积；分袋树上做
 *   sum-product 消息传递（叶→根收集、根→叶分发），所有加减乘均为 BigInt。
 *   个体后验分子 / 总账 Z，用欧几里得 gcd 约分为最简分数。Z=0 即无相容谱系。
 *
 * UMD：浏览器挂 window.FamiliarLineage；Node 中 require('../src/engine.js')。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.FamiliarLineage = factory();
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var MAX_INDIVIDUALS = 32;
  var BITS = 3;
  var STRING_COUNT = 8;
  var PAIR_STATES = 64;
  // 单袋稠密表状态数上限：64^5 ≈ 1.07e9 不可行；4 人袋 64^4 允许（常规分袋为 3 人亲子组）。
  var MAX_BAG_STATES = 64 * 64 * 64 * 64; // 16,777,216

  function EngineError(message) {
    this.name = 'EngineError';
    this.message = message;
  }
  EngineError.prototype = Object.create(Error.prototype);
  EngineError.prototype.constructor = EngineError;

  function gcdBig(a, b) {
    if (a < 0n) a = -a;
    if (b < 0n) b = -b;
    while (b) { var t = a % b; a = b; b = t; }
    return a;
  }

  function sumBig(arr) {
    var s = 0n;
    for (var i = 0; i < arr.length; i++) s += arr[i];
    return s;
  }

  function parseIntegerWeight(v, label) {
    if (typeof v === 'bigint') {
      if (v < 0n) throw new EngineError(label + ' 不能为负数');
      return v;
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || !Number.isInteger(v)) {
        throw new EngineError(label + ' 必须是整数，收到：' + String(v));
      }
      return BigInt(v);
    }
    if (typeof v === 'string') {
      var s = v.trim().replace(/[,\s_]/g, '');
      if (!/^[0-9]+$/.test(s)) throw new EngineError(label + ' 必须是非负整数，收到：' + String(v));
      return BigInt(s);
    }
    throw new EngineError(label + ' 必须是非负整数，收到：' + String(v));
  }

  /* 三位串工具：sid 0..7 <-> '000'..'111'；BIT[s][j] 为第 j 个字符（左起）的位值。 */
  var BIT = [];
  (function buildBitTable() {
    for (var s = 0; s < STRING_COUNT; s++) {
      var row = [];
      for (var j = 0; j < BITS; j++) row.push((s >> (BITS - 1 - j)) & 1);
      BIT.push(row);
    }
  })();

  function bitsText(sid) {
    return sid.toString(2).padStart(BITS, '0');
  }

  function parseBits(text, label) {
    if (typeof text !== 'string' || !/^[01]{3}$/.test(text)) {
      throw new EngineError(label + ' 必须是恰好三位的 0/1 串，收到：' + JSON.stringify(text));
    }
    return parseInt(text, 2);
  }

  /*
   * 整数传递通道 C[targetString][parentPairState] = 512 * T(target | parentPair)。
   * 枚举源串选择路径 (c0,c1,c2) 与两个间隙的换串开关；路径整数权重
   * w(sw0,sw1) = Π_g (sw_g ? k_g : 16-k_g)，首位等概率因子 1/2 已由 512=2*16^2 吸收。
   * 对任意亲本双串，Σ_t C[t][p] = 512（守恒，测试中对拍）。
   */
  function buildChannel(switchK) {
    var k0 = switchK[0], k1 = switchK[1];
    var C = [];
    for (var t = 0; t < STRING_COUNT; t++) {
      var ts = bitsText(t);
      var column = new Array(PAIR_STATES).fill(0n);
      for (var p = 0; p < PAIR_STATES; p++) {
        var a = p >> 3, b = p & 7;
        var x = bitsText(a), y = bitsText(b);
        var total = 0n;
        for (var c0 = 0; c0 < 2; c0++) {
          for (var sw0 = 0; sw0 < 2; sw0++) {
            for (var sw1 = 0; sw1 < 2; sw1++) {
              var c1 = c0 ^ sw0;
              var c2 = c1 ^ sw1;
              var srcChoice = [c0, c1, c2];
              var compatible = true;
              for (var j = 0; j < BITS; j++) {
                var src = srcChoice[j] === 0 ? x : y;
                if (src[j] !== ts[j]) { compatible = false; break; }
              }
              if (!compatible) continue;
              var w0 = sw0 ? BigInt(k0) : BigInt(16 - k0);
              var w1 = sw1 ? BigInt(k1) : BigInt(16 - k1);
              total += w0 * w1;
            }
          }
        }
        column[p] = total;
      }
      C.push(column);
    }
    return { C: C, scale: 512n, switchK: [k0, k1] };
  }

  /* ---------------- 输入归一化与分袋树校验 ---------------- */

  function makeError(code, message, targets) {
    return { code: code, message: message, targets: targets || {} };
  }

  function detectPedigreeCycle(model, errors) {
    var color = new Map(); // id -> 0/1/2
    var stack = [];
    model.individuals.forEach(function (ind) { color.set(ind.id, 0); });
    function neighbors(ind) {
      var out = [];
      if (!ind.founder) {
        if (model.byId.has(ind.father)) out.push(ind.father);
        if (model.byId.has(ind.mother)) out.push(ind.mother);
      }
      return out;
    }
    function dfs(id) {
      color.set(id, 1);
      stack.push(id);
      var ind = model.byId.get(id);
      var ns = neighbors(ind);
      for (var i = 0; i < ns.length; i++) {
        var v = ns[i], c = color.get(v);
        if (c === 1) {
          var start = stack.indexOf(v);
          var cycle = stack.slice(start).concat(v);
          errors.push(makeError('pedigree-cycle',
            '亲子关系存在环：' + cycle.join(' → ') + '（亲本不能是自己的祖先）',
            { ids: cycle }));
          return true;
        }
        if (c === 0 && dfs(v)) return true;
      }
      stack.pop();
      color.set(id, 2);
      return false;
    }
    model.individuals.forEach(function (ind) {
      if (color.get(ind.id) === 0) dfs(ind.id);
    });
  }

  function parseBags(model, raw, errors) {
    var rawBags = raw.bags;
    if (!Array.isArray(rawBags)) {
      errors.push(makeError('bags-shape', 'bags 必须是数组：分袋树的袋列表（每袋含整数 id 与 members 个体 id 数组）'));
      return;
    }
    var seenBagId = new Set();
    rawBags.forEach(function (b, bi) {
      if (!b || typeof b !== 'object' || Array.isArray(b)) {
        errors.push(makeError('bag-shape', 'bags[' + bi + '] 不是对象', { bagIndex: bi }));
        return;
      }
      var rid = b.id;
      if (typeof rid !== 'number' || !Number.isInteger(rid)) {
        errors.push(makeError('bag-id', 'bags[' + bi + '] 的 id 必须是整数，收到：' + JSON.stringify(rid), { bagIndex: bi }));
        return;
      }
      if (seenBagId.has(rid)) {
        errors.push(makeError('bag-id-dup', '袋 id ' + rid + ' 重复（袋 id 必须唯一）', { bagIds: [rid] }));
      }
      seenBagId.add(rid);
      if (!Array.isArray(b.members)) {
        errors.push(makeError('bag-members', '袋 ' + rid + ' 的 members 必须是个体 id 数组', { bagIds: [rid] }));
        return;
      }
      var bag = {
        id: rid,
        bid: model.bags.length,
        members: [],
        memberIndex: new Map(),
        memberSet: new Set()
      };
      var seenMem = new Set();
      b.members.forEach(function (m, mi) {
        if (typeof m !== 'string' || m.trim() === '') {
          errors.push(makeError('bag-member-type', '袋 ' + rid + ' 的第 ' + (mi + 1) + ' 个成员不是非空字符串 id：' + JSON.stringify(m), { bagIds: [rid] }));
          return;
        }
        if (seenMem.has(m)) {
          errors.push(makeError('bag-member-dup', '袋 ' + rid + ' 中个体「' + m + '」重复出现', { bagIds: [rid], ids: [m] }));
        }
        seenMem.add(m);
        if (!model.byId.has(m)) {
          errors.push(makeError('bag-member-unknown', '袋 ' + rid + ' 收录了 individuals 中不存在的个体「' + m + '」', { bagIds: [rid], ids: [m] }));
          return;
        }
        bag.members.push(m);
        bag.memberIndex.set(m, bag.members.length - 1);
        bag.memberSet.add(m);
      });
      model.bags.push(bag);
      model.bagByRawId.set(rid, bag);
    });

    var rawEdges = raw.bagEdges;
    if (rawEdges === undefined || rawEdges === null) return;
    if (!Array.isArray(rawEdges)) {
      errors.push(makeError('edges-shape', 'bagEdges 必须是 [袋id, 袋id] 二元组数组'));
      return;
    }
    var seenEdge = new Set();
    rawEdges.forEach(function (e, ei) {
      if (!Array.isArray(e) || e.length !== 2) {
        errors.push(makeError('edge-shape', 'bagEdges[' + ei + '] 必须是 [a, b] 二元组，收到：' + JSON.stringify(e), { edgeIndex: ei }));
        return;
      }
      var ra = e[0], rb = e[1];
      var ba = model.bagByRawId.get(ra);
      var bb = model.bagByRawId.get(rb);
      if (!ba) errors.push(makeError('edge-bag-missing', 'bagEdges[' + ei + '] 引用了不存在的袋 id ' + JSON.stringify(ra), { bagIds: [ra] }));
      if (!bb) errors.push(makeError('edge-bag-missing', 'bagEdges[' + ei + '] 引用了不存在的袋 id ' + JSON.stringify(rb), { bagIds: [rb] }));
      if (!ba || !bb) return;
      if (ba.bid === bb.bid) {
        errors.push(makeError('edge-self', 'bagEdges[' + ei + '] 是袋 ' + ra + ' 到自身的自环，分袋树不允许', { bagIds: [ra] }));
        return;
      }
      var key = ba.bid < bb.bid ? ba.bid + '-' + bb.bid : bb.bid + '-' + ba.bid;
      if (seenEdge.has(key)) {
        errors.push(makeError('edge-dup', '袋边 [' + ra + ', ' + rb + '] 重复（无向边只能出现一次）', { bagIds: [ra, rb] }));
        return;
      }
      seenEdge.add(key);
      model.edges.push({ a: ba.bid, b: bb.bid, raw: [ra, rb] });
    });
  }

  function validateBagTree(model, errors, warnings) {
    var bags = model.bags;
    var nb = bags.length;
    if (nb === 0) return;

    var adj = bags.map(function () { return []; });
    model.edges.forEach(function (e) {
      adj[e.a].push(e.b);
      adj[e.b].push(e.a);
    });

    var treeStructuralOK = true;
    if (model.edges.length !== nb - 1) {
      errors.push(makeError('tree-edge-count',
        '分袋树有 ' + nb + ' 个袋，树应当恰有 ' + (nb - 1) + ' 条边，实际 bagEdges 给出 ' + model.edges.length + ' 条',
        { bagCount: nb, edgeCount: model.edges.length }));
      treeStructuralOK = false;
    }

    var visited = new Array(nb).fill(false);
    var queue = [0];
    visited[0] = true;
    while (queue.length) {
      var u = queue.shift();
      adj[u].forEach(function (v) {
        if (!visited[v]) { visited[v] = true; queue.push(v); }
      });
    }
    var unreachable = [];
    for (var i = 0; i < nb; i++) if (!visited[i]) unreachable.push(bags[i].id);
    if (unreachable.length) {
      errors.push(makeError('tree-disconnected', '分袋树不连通：袋 ' + unreachable.join('、') + ' 无法从 0 号袋沿 bagEdges 到达', { bagIds: unreachable }));
      treeStructuralOK = false;
    }

    if (treeStructuralOK) {
      var parent = new Array(nb).fill(-1);
      var children = bags.map(function () { return []; });
      var order = [];
      var q = [0];
      visited = new Array(nb).fill(false);
      visited[0] = true;
      while (q.length) {
        var b = q.shift();
        order.push(b);
        adj[b].forEach(function (v) {
          if (!visited[v]) { visited[v] = true; parent[v] = b; children[b].push(v); q.push(v); }
        });
      }
      var post = order.slice().reverse();
      model.tree = { adj: adj, parent: parent, children: children, order: order, post: post, root: 0 };
    }

    // 覆盖：每个个体至少出现在一个袋中
    var bagsOfIndividual = new Map();
    model.individuals.forEach(function (ind) { bagsOfIndividual.set(ind.id, []); });
    bags.forEach(function (bag, bi) {
      bag.members.forEach(function (id) {
        if (bagsOfIndividual.has(id)) bagsOfIndividual.get(id).push(bi);
      });
    });
    model.bagsOfIndividual = bagsOfIndividual;

    model.individuals.forEach(function (ind) {
      var list = bagsOfIndividual.get(ind.id) || [];
      if (list.length === 0) {
        errors.push(makeError('individual-unbagged',
          '违规个体「' + ind.id + '」未出现在任何袋的 members 中：分袋没有覆盖它，无法沿袋树推断其花纹概率',
          { ids: [ind.id] }));
      }
    });

    // 亲子组覆盖：每个幼兽的 {幼兽,父,母} 必须完整落在某个袋中
    model.individuals.forEach(function (ind) {
      if (ind.founder || !model.byId.has(ind.father) || !model.byId.has(ind.mother)) return;
      var covered = bags.some(function (bag) {
        return bag.memberSet.has(ind.id) && bag.memberSet.has(ind.father) && bag.memberSet.has(ind.mother);
      });
      if (!covered) {
        errors.push(makeError('family-uncovered',
          '违规亲子组「' + ind.id + '」（父「' + ind.father + '」、母「' + ind.mother + '」）没有被任何一个袋完整包含：' +
          '需要某个袋的 members 同时列出这三只幻兽（传递因子的作用域必须在袋内）',
          { ids: [ind.id, ind.father, ind.mother], family: { child: ind.id, father: ind.father, mother: ind.mother } }));
      }
    });

    // Running intersection：同一个体所在袋在树中构成连通子树
    if (model.tree) {
      bagsOfIndividual.forEach(function (list, id) {
        if (list.length <= 1) return;
        var inSet = new Array(nb).fill(false);
        list.forEach(function (bi) { inSet[bi] = true; });
        var internal = 0;
        model.edges.forEach(function (e) { if (inSet[e.a] && inSet[e.b]) internal++; });
        if (internal !== list.length - 1) {
          errors.push(makeError('running-intersection',
            '违规个体「' + id + '」出现在袋 [' + list.map(function (bi) { return bags[bi].id; }).join(', ') +
            '] 中，但这些袋在分袋树上不连通：同一幻兽的变量必须被树上连通的袋序列共享（running intersection）',
            { ids: [id], bagIds: list.map(function (bi) { return bags[bi].id; }) }));
        }
      });
    }

    // 规模守卫
    bags.forEach(function (bag) {
      var states = Math.pow(PAIR_STATES, bag.members.length);
      if (states > MAX_BAG_STATES) {
        errors.push(makeError('bag-too-large',
          '袋 ' + bag.id + ' 含 ' + bag.members.length + ' 只幻兽，袋内有序双串联合状态为 64^' + bag.members.length +
          ' = ' + states.toLocaleString('en-US') + '，超出本页精确核算上限 64^4 = ' + MAX_BAG_STATES.toLocaleString('en-US') +
          '；按样例约定每个袋应是一个三人亲子组（或少量合并），请拆分该袋',
          { bagIds: [bag.id], ids: bag.members.slice() }));
      }
    });

    // 警告：袋中没有任何完整亲子组
    bags.forEach(function (bag) {
      var hasFamily = model.individuals.some(function (ind) {
        if (ind.founder || !model.byId.has(ind.father) || !model.byId.has(ind.mother)) return false;
        return bag.memberSet.has(ind.id) && bag.memberSet.has(ind.father) && bag.memberSet.has(ind.mother);
      });
      if (!hasFamily) {
        warnings.push(makeError('bag-no-family',
          '袋 ' + bag.id + '（成员：' + bag.members.join('、') + '）中没有完整亲子组；若它只是袋树连接用的共享袋可忽略，否则请核对分袋',
          { bagIds: [bag.id], ids: bag.members.slice() }));
      }
    });
  }

  /* 解析 + 归一化 + 校验入口；语法级致命错误抛 EngineError，语义问题进 model.errors。 */
  function prepare(input) {
    var raw;
    if (typeof input === 'string') {
      try {
        raw = JSON.parse(input);
      } catch (e) {
        throw new EngineError('JSON 解析失败：' + e.message);
      }
    } else {
      raw = input;
    }
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new EngineError('配置顶层必须是 JSON 对象（含 switchK / individuals / bags / bagEdges）');
    }

    var errors = [];
    var warnings = [];
    var model = {
      raw: raw,
      switchK: [2, 6],
      individuals: [],
      byId: new Map(),
      bags: [],
      bagByRawId: new Map(),
      edges: [],
      tree: null,
      bagsOfIndividual: new Map(),
      errors: errors,
      warnings: warnings
    };

    // switchK
    var sk = raw.switchK;
    var skOK = Array.isArray(sk) && sk.length === 2 && sk.every(function (k) {
      return typeof k === 'number' && Number.isInteger(k) && k >= 0 && k <= 16;
    });
    if (!skOK) {
      errors.push(makeError('switchK',
        'switchK 必须是恰好两个 0..16 的整数，依次对应两个间隙的换串参数 k（换串概率 k/16），收到：' + JSON.stringify(sk)));
    } else {
      model.switchK = [sk[0], sk[1]];
    }

    // individuals
    var rawInds = raw.individuals;
    if (!Array.isArray(rawInds)) {
      errors.push(makeError('individuals-shape', 'individuals 必须是数组（最多 ' + MAX_INDIVIDUALS + ' 只幻兽）'));
    } else {
      if (rawInds.length === 0) {
        errors.push(makeError('individuals-empty', 'individuals 为空：至少需要 1 只幻兽'));
      }
      if (rawInds.length > MAX_INDIVIDUALS) {
        errors.push(makeError('too-many-individuals',
          '幻兽数量为 ' + rawInds.length + '，超过每本谱系最多 ' + MAX_INDIVIDUALS + ' 只的上限，请拆分或精简后再导入',
          { count: rawInds.length }));
      }
      var seenIds = new Set();
      rawInds.forEach(function (it, i) {
        if (!it || typeof it !== 'object' || Array.isArray(it)) {
          errors.push(makeError('individual-shape', 'individuals[' + i + '] 不是对象', { index: i }));
          return;
        }
        var id = it.id;
        if (typeof id !== 'string' || id.trim() === '') {
          errors.push(makeError('individual-id', 'individuals[' + i + '] 缺少非空字符串 id', { index: i }));
          return;
        }
        if (seenIds.has(id)) {
          errors.push(makeError('duplicate-id', '个体 id「' + id + '」在 individuals 中重复', { ids: [id] }));
        }
        seenIds.add(id);

        var ind = {
          id: id,
          index: model.individuals.length,
          founder: true,
          father: null,
          mother: null,
          prior: new Map(),
          priorTotal: 0n,
          count: [null, null, null]
        };

        if (it.count !== undefined && it.count !== null) {
          if (!Array.isArray(it.count) || it.count.length !== BITS) {
            errors.push(makeError('count-shape', '个体「' + id + '」的 count 必须是长度 3 的数组，每项为 null 或 0/1/2', { ids: [id] }));
          } else {
            it.count.forEach(function (v, j) {
              if (v === null || v === undefined) return;
              if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 2) {
                errors.push(makeError('count-value',
                  '个体「' + id + '」第 ' + (j + 1) + ' 位的观察计数必须是 null 或 0/1/2（两条有序串在该位上 1 的总数），收到：' + JSON.stringify(v),
                  { ids: [id], pos: j }));
                return;
              }
              ind.count[j] = v;
            });
          }
        }

        if (it.father !== undefined && it.father !== null || it.mother !== undefined && it.mother !== null) {
          ind.founder = false;
          if (typeof it.father !== 'string' || typeof it.mother !== 'string' || !it.father || !it.mother) {
            errors.push(makeError('parents-shape', '幼兽「' + id + '」必须同时给出字符串字段 father 与 mother', { ids: [id] }));
          } else {
            ind.father = it.father;
            ind.mother = it.mother;
          }
        } else {
          if (!Array.isArray(it.prior) || it.prior.length === 0) {
            errors.push(makeError('prior-missing', '创始个体「' + id + '」必须给出非空 prior 权重列表（每项含 pair 与整数 weight）', { ids: [id] }));
          } else {
            it.prior.forEach(function (pr, pi) {
              try {
                if (!pr || typeof pr !== 'object' || !Array.isArray(pr.pair) || pr.pair.length !== 2) {
                  throw new EngineError('prior[' + pi + '] 必须是 {"pair":[串,串],"weight":整数}');
                }
                var a = parseBits(pr.pair[0], '个体「' + id + '」prior[' + pi + '].pair[0]');
                var b = parseBits(pr.pair[1], '个体「' + id + '」prior[' + pi + '].pair[1]');
                var w = parseIntegerWeight(pr.weight, '个体「' + id + '」prior[' + pi + '].weight');
                var st = a * 8 + b;
                ind.prior.set(st, (ind.prior.get(st) || 0n) + w);
                ind.priorTotal += w;
              } catch (e) {
                errors.push(makeError('prior-entry', '个体「' + id + '」的先验条目#' + pi + ' 非法：' + e.message, { ids: [id] }));
              }
            });
          }
        }

        model.individuals.push(ind);
        model.byId.set(id, ind);
      });
    }

    // 亲本引用与自指
    model.individuals.forEach(function (ind) {
      if (ind.founder || !ind.father || !ind.mother) return;
      if (!model.byId.has(ind.father)) {
        errors.push(makeError('parent-ref', '幼兽「' + ind.id + '」的父亲「' + ind.father + '」不在 individuals 中', { ids: [ind.id, ind.father] }));
      }
      if (!model.byId.has(ind.mother)) {
        errors.push(makeError('parent-ref', '幼兽「' + ind.id + '」的母亲「' + ind.mother + '」不在 individuals 中', { ids: [ind.id, ind.mother] }));
      }
      if (ind.father && ind.mother && ind.father === ind.mother) {
        errors.push(makeError('parent-same', '幼兽「' + ind.id + '」的父亲与母亲不能是同一个体「' + ind.father + '」', { ids: [ind.id, ind.father] }));
      }
      if (ind.father === ind.id || ind.mother === ind.id) {
        errors.push(makeError('parent-self', '个体「' + ind.id + '」不能把自己列为亲本', { ids: [ind.id] }));
      }
    });

    detectPedigreeCycle(model, errors);
    parseBags(model, raw, errors);
    validateBagTree(model, errors, warnings);

    return model;
  }

  /* ---------------- 分袋树上的精确和积推断 ---------------- */

  function projectionIndex(fullVars, subVars) {
    var n = fullVars.length, m = subVars.length;
    var fullStride = fullVars.map(function (_, k) { return Math.pow(PAIR_STATES, n - 1 - k); });
    var info = subVars.map(function (v, k) {
      return { fs: fullStride[fullVars.indexOf(v)], ss: Math.pow(PAIR_STATES, m - 1 - k) };
    });
    return function (idx) {
      var out = 0;
      for (var i = 0; i < m; i++) out += (Math.floor(idx / info[i].fs) % PAIR_STATES) * info[i].ss;
      return out;
    };
  }

  function multiplyInto(data, vars, msg) {
    var proj = projectionIndex(vars, msg.vars);
    for (var i = 0; i < data.length; i++) data[i] *= msg.data[proj(i)];
  }

  function marginalize(data, vars, keepVars) {
    var out = new Array(Math.pow(PAIR_STATES, keepVars.length)).fill(0n);
    if (keepVars.length === 0) return { vars: keepVars, data: [sumBig(data)] };
    var proj = projectionIndex(vars, keepVars);
    for (var i = 0; i < data.length; i++) out[proj(i)] += data[i];
    return { vars: keepVars, data: out };
  }

  function createAnalyzer(model) {
    if (!model || !Array.isArray(model.errors) || model.errors.length) {
      throw new EngineError('模型存在分袋/数据校验错误，不能开始精确推断');
    }
    var channel = buildChannel(model.switchK);
    var bags = model.bags;
    var nb = bags.length;
    var tree = model.tree;
    if (!tree) throw new EngineError('分袋树结构未通过校验，不能推断');

    // 每个个体首次出现的袋（一元因子归属）；亲子因子归属到完整包含三人的第一个袋。
    var firstBagOf = new Map();
    bags.forEach(function (bag, bi) {
      bag.members.forEach(function (id) {
        if (!firstBagOf.has(id)) firstBagOf.set(id, bi);
      });
    });

    var staticFactorsByBag = bags.map(function () { return []; });

    model.individuals.forEach(function (ind) {
      if (ind.founder) {
        var bi = firstBagOf.get(ind.id);
        var pos = bags[bi].memberIndex.get(ind.id);
        staticFactorsByBag[bi].push(function (st) { return ind.prior.get(st[pos]) || 0n; });
      } else {
        var fb = -1;
        for (var bi2 = 0; bi2 < nb; bi2++) {
          var bg = bags[bi2];
          if (bg.memberSet.has(ind.id) && bg.memberSet.has(ind.father) && bg.memberSet.has(ind.mother)) { fb = bi2; break; }
        }
        if (fb < 0) throw new EngineError('亲子组「' + ind.id + '」无覆盖袋（校验应已拦截）');
        var idx = bags[fb].memberIndex;
        var pc = idx.get(ind.id), pf = idx.get(ind.father), pm = idx.get(ind.mother);
        staticFactorsByBag[fb].push(function (st) {
          var qc = st[pc], qf = st[pf], qm = st[pm];
          // 幼兽第一串来自父亲双串 qf，第二串来自母亲双串 qm
          return channel.C[qc >> 3][qf] * channel.C[qc & 7][qm];
        });
      }
    });

    function resolveObs(obsInput) {
      var obs = {};
      model.individuals.forEach(function (ind) { obs[ind.id] = ind.count.slice(); });
      if (obsInput && typeof obsInput === 'object') {
        Object.keys(obsInput).forEach(function (id) {
          if (!model.byId.has(id)) return;
          var arr = obsInput[id];
          if (!Array.isArray(arr) || arr.length !== BITS) return;
          var out = [null, null, null];
          arr.forEach(function (v, j) {
            if (v === null || v === undefined) out[j] = null;
            else if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 2) out[j] = v;
          });
          obs[id] = out;
        });
      }
      return obs;
    }

    function buildPotential(bi, obs) {
      var bag = bags[bi];
      var vars = bag.members;
      var data = new Array(Math.pow(PAIR_STATES, vars.length)).fill(0n);
      var fns = staticFactorsByBag[bi].slice();

      // 观察（证据）因子只挂到该个体首次出现的袋，保证每个因子恰好分配一次。
      model.individuals.forEach(function (ind) {
        if (firstBagOf.get(ind.id) !== bi) return;
        var locks = [];
        obs[ind.id].forEach(function (v, j) { if (v !== null) locks.push([j, v]); });
        if (!locks.length) return;
        var pos = bag.memberIndex.get(ind.id);
        fns.push(function (st) {
          var q = st[pos], a = q >> 3, b = q & 7;
          for (var i = 0; i < locks.length; i++) {
            var j = locks[i][0], want = locks[i][1];
            if (BIT[a][j] + BIT[b][j] !== want) return 0n;
          }
          return 1n;
        });
      });

      var states = new Array(vars.length);
      (function rec(k, idx) {
        if (k === vars.length) {
          var w = 1n;
          for (var f = 0; f < fns.length; f++) {
            var fv = fns[f](states);
            if (fv === 0n) { w = 0n; break; }
            w *= fv;
          }
          data[idx] = w;
          return;
        }
        for (var s = 0; s < PAIR_STATES; s++) {
          states[k] = s;
          rec(k + 1, idx * PAIR_STATES + s);
        }
      })(0, 0);
      return { vars: vars, data: data };
    }

    function separatorVars(b, p) {
      return bags[b].members.filter(function (id) { return bags[p].memberSet.has(id); });
    }

    /* 核心和积传播；返回每个个体的 64 态边际分子与总账 Z。不做矛盾诊断。 */
    function runJT(obs) {
      var pots = bags.map(function (_, bi) { return buildPotential(bi, obs); });
      var up = new Array(nb).fill(null);
      var rootData = null;

      // 收集（后序：孩子先于父亲）
      tree.post.forEach(function (b) {
        var work = pots[b].data.slice();
        tree.children[b].forEach(function (c) { multiplyInto(work, pots[b].vars, up[c]); });
        var p = tree.parent[b];
        if (p === -1) {
          rootData = work;
        } else {
          up[b] = marginalize(work, pots[b].vars, separatorVars(b, p));
        }
      });

      var Z = sumBig(rootData);
      if (Z === 0n) return { ok: false, Z: 0n, margins: null };

      // 分发（前序：父亲先于孩子），并从每个袋的校准信念提取成员边际
      var down = new Array(nb).fill(null);
      var margins = new Map();
      tree.order.forEach(function (b) {
        var belief = pots[b].data.slice();
        tree.children[b].forEach(function (c) { multiplyInto(belief, pots[b].vars, up[c]); });
        if (down[b]) multiplyInto(belief, pots[b].vars, down[b]);

        bags[b].members.forEach(function (id) {
          var m = marginalize(belief, pots[b].vars, [id]).data;
          if (!margins.has(id)) margins.set(id, m);
          // 同一变量在多个袋中时，校准后的边际必须逐态一致（数学恒等；测试中对拍）。
        });

        tree.children[b].forEach(function (c) {
          var excl = pots[b].data.slice();
          if (down[b]) multiplyInto(excl, pots[b].vars, down[b]);
          tree.children[b].forEach(function (d) {
            if (d !== c) multiplyInto(excl, pots[b].vars, up[d]);
          });
          down[c] = marginalize(excl, pots[b].vars, separatorVars(b, c));
        });
      });

      return { ok: true, Z: Z, margins: margins };
    }

    function diagnoseZero(obs) {
      var priorIssue = null;
      model.individuals.forEach(function (ind) {
        if (ind.founder && ind.priorTotal === 0n) priorIssue = ind.id;
      });
      var active = [];
      model.individuals.forEach(function (ind) {
        obs[ind.id].forEach(function (v, j) { if (v !== null) active.push({ id: ind.id, pos: j, value: v }); });
      });
      var conflicts = [];
      var limited = active.length > 24;
      if (!limited) {
        active.forEach(function (a) {
          var obs2 = {};
          model.individuals.forEach(function (ind) { obs2[ind.id] = obs[ind.id].slice(); });
          obs2[a.id][a.pos] = null;
          if (runJT(obs2).ok) conflicts.push(a);
        });
      }
      return { priorIssue: priorIssue, activeCount: active.length, conflicts: conflicts, diagnosisLimited: limited };
    }

    function solve(obsInput) {
      var obs = resolveObs(obsInput);
      var r = runJT(obs);
      if (!r.ok) {
        return { ok: false, Z: 0n, margins: null, obs: obs, diagnosis: diagnoseZero(obs) };
      }
      return { ok: true, Z: r.Z, margins: r.margins, obs: obs };
    }

    return { solve: solve, runJT: runJT, channel: channel, model: model };
  }

  /* ---------------- 分数与展示辅助 ---------------- */

  function reducedFraction(num, den) {
    if (typeof num === 'number') num = BigInt(num);
    if (typeof den === 'number') den = BigInt(den);
    if (den === 0n) return null;
    if (num === 0n) return { num: 0n, den: 1n, text: '0', bps: 0n };
    var g = gcdBig(num, den);
    var n = num / g, d = den / g;
    return { num: n, den: d, text: n === d ? '1' : n.toString() + '/' + d.toString(), bps: (num * 10000n) / den };
  }

  function percentText(fr) {
    if (!fr) return '';
    var bps = fr.bps; // 百分数的 1/100 单位（即 1e-4 比例）
    var whole = bps / 100n;
    var frac = bps % 100n;
    return whole.toString() + '.' + (frac < 10n ? '0' + frac.toString() : frac.toString()) + '%';
  }

  function pairStrings(state) {
    return { a: bitsText(state >> 3), b: bitsText(state & 7) };
  }

  function marginRows(margin, Z) {
    var rows = [];
    for (var p = 0; p < PAIR_STATES; p++) {
      var w = margin[p];
      if (w === 0n) continue;
      var ps = pairStrings(p);
      rows.push({ state: p, a: ps.a, b: ps.b, weight: w, frac: reducedFraction(w, Z) });
    }
    rows.sort(function (x, y) {
      if (y.weight !== x.weight) return y.weight < x.weight ? -1 : 1;
      return x.state - y.state;
    });
    return rows;
  }

  function positionCountMargins(margin, Z, j) {
    var acc = [0n, 0n, 0n];
    for (var p = 0; p < PAIR_STATES; p++) {
      var c = BIT[p >> 3][j] + BIT[p & 7][j];
      acc[c] += margin[p];
    }
    return acc.map(function (n) { return reducedFraction(n, Z); });
  }

  return {
    MAX_INDIVIDUALS: MAX_INDIVIDUALS,
    BITS: BITS,
    STRING_COUNT: STRING_COUNT,
    PAIR_STATES: PAIR_STATES,
    BIT: BIT,
    EngineError: EngineError,
    gcdBig: gcdBig,
    bitsText: bitsText,
    parseBits: parseBits,
    buildChannel: buildChannel,
    prepare: prepare,
    createAnalyzer: createAnalyzer,
    reducedFraction: reducedFraction,
    percentText: percentText,
    pairStrings: pairStrings,
    marginRows: marginRows,
    positionCountMargins: positionCountMargins
  };
});
