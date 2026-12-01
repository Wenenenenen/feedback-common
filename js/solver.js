/*
 * 社团联赛轮次排桌 —— 精确求解核心（无第三方配对库）
 *
 * 规则（与 samples/club-round.json 的「说明」一致）：
 *  - 至多 24 名选手；偶数人全配，奇数人恰好一人轮空。
 *  - 已交手(played)、禁配(blocked) 均为无向对，一律不得同桌。
 *  - 每桌有主席(主)/客席(客)方向；选手只能坐其 seats 允许的席位。
 *  - 锁桌 entries 形如 [主席编号, 客席编号]，方向固定、不可拆分；
 *    坏锁桌逐条返回 lockErrors，不影响其余合法锁桌参与求解。
 *  - 完整排法的字典序代价（越小越优）：
 *      c1 轮空者历史轮空数 byes（偶数无轮空记 0）
 *      c2 每桌 |积分差| 之和
 *      c3 同社团桌数
 *      c4 全体选手赛后席差 |balance + delta| 之和
 *         （主席 delta=+1，客席 delta=-1，轮空 delta=0）
 *      c5 编号破平序列 seq：先轮空编号(无轮空记 0)，
 *         再把每桌写成 (较小编号, 较大编号, 主席编号) 三元组，
 *         三元组按首项（=较小编号，两两不同）排序后展平为整数序列比较。
 *  - 无完整排法时：在保留全部合法锁桌的前提下求最大合法桌数匹配，
 *    返回 witness（无解见证，只优化桌数，同桌数任选其一）。
 *
 * 搜索分两阶段，保证 n=24 也能在毫秒级给出可证明的最优解：
 *  A. 代价元组 (c1..c4) 分支限界：每节点用各剩余边独立下界组成松弛向量，
 *     松弛向量字典序 ≥ 现任即剪（求最优值时并列分支无需再枚举）。
 *  B. 在代价精确等于 K* 的约束下，按编号规范顺序递归
 *     （总是处理编号最小的未配选手，对手按编号升序），
 *     第一个可行叶就是编号破平最优；约束不可达分支用上下界剪枝。
 *  无任何完整解时退化为带「跳过该选手」分支的最大匹配 DFS 求见证。
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.ClubRoundSolver = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var HOME = '主';
  var AWAY = '客';
  var MAX_PLAYERS = 24;

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  function isInt(x) {
    return typeof x === 'number' && Number.isFinite(x) && Math.floor(x) === x;
  }

  function pairKey(a, b) {
    return a < b ? a + '|' + b : b + '|' + a;
  }

  function cmpInt(a, b) { return a < b ? -1 : (a > b ? 1 : 0); }

  function popcount(x) {
    x = x - ((x >> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >> 2) & 0x33333333);
    return ((x + (x >> 4)) & 0x0F0F0F0F) * 0x01010101 >> 24;
  }

  function bitIndex(bit) { return 31 - Math.clz32(bit); }

  function cmpTuple4(a, b) {
    for (var i = 0; i < 4; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
  }

  /* ------------------------------------------------------------------ */
  /* 导入包校验：返回 { ok, errors, pkg }                                 */
  /* ------------------------------------------------------------------ */
  function preparePackage(raw) {
    var errors = [];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errors: ['文件内容不是有效的 JSON 对象。'], pkg: null };
    }

    var rawPlayers = raw.players;
    if (!Array.isArray(rawPlayers) || rawPlayers.length === 0) {
      errors.push('缺少 players 数组，或名单为空。');
      return { ok: false, errors: errors, pkg: null };
    }
    if (rawPlayers.length > MAX_PLAYERS) {
      errors.push('选手至多 ' + MAX_PLAYERS + ' 人，当前导入 ' + rawPlayers.length + ' 人。');
    }

    var seenIds = new Map();
    var players = [];
    rawPlayers.forEach(function (p, i) {
      var where = '第 ' + (i + 1) + ' 名选手';
      if (!p || typeof p !== 'object' || Array.isArray(p)) {
        errors.push(where + ' 的记录不是对象。');
        return;
      }
      if (!isInt(p.id)) {
        errors.push(where + '（' + JSON.stringify(p.id) + '）的 id 不是整数编号。');
        return;
      }
      if (seenIds.has(p.id)) {
        errors.push('选手编号 ' + p.id + ' 重复（首次出现在第 ' + (seenIds.get(p.id) + 1) + ' 条）。');
        return;
      }
      if (!isInt(p.score) || p.score < 0 || p.score > 10000) {
        errors.push('选手 ' + p.id + ' 的积分 score 必须是 0~10000 的整数。');
      }
      if (typeof p.club !== 'string' || p.club.trim() === '') {
        errors.push('选手 ' + p.id + ' 缺少社团 club 名称。');
      }
      if (!isInt(p.byes) || p.byes < 0) {
        errors.push('选手 ' + p.id + ' 的历史轮空数 byes 必须是非负整数。');
      }
      if (!isInt(p.balance)) {
        errors.push('选手 ' + p.id + ' 的席差 balance 必须是整数（主席次数减客席次数）。');
      }
      var seats = Array.isArray(p.seats) ? p.seats : null;
      if (!seats || seats.length === 0) {
        errors.push('选手 ' + p.id + ' 缺少可坐席位 seats。');
      } else {
        var badSeat = seats.some(function (s) { return s !== HOME && s !== AWAY; });
        if (badSeat) errors.push('选手 ' + p.id + ' 的 seats 只能包含「主」「客」。');
      }
      seenIds.set(p.id, i);
      players.push({
        id: p.id,
        score: isInt(p.score) ? p.score : 0,
        club: typeof p.club === 'string' ? p.club : '',
        byes: isInt(p.byes) && p.byes >= 0 ? p.byes : 0,
        balance: isInt(p.balance) ? p.balance : 0,
        canHome: seats ? seats.indexOf(HOME) !== -1 : false,
        canAway: seats ? seats.indexOf(AWAY) !== -1 : false,
        seatsText: seats ? seats.join('/') : ''
      });
    });

    function readPairs(field) {
      var set = new Set();
      var list = [];
      var arr = raw[field];
      if (arr === undefined || arr === null) return { set: set, list: list };
      if (!Array.isArray(arr)) {
        errors.push(field + ' 必须是二维数组（如 [[1,2]]）。');
        return { set: set, list: list };
      }
      arr.forEach(function (pair, i) {
        var where = field + ' 第 ' + (i + 1) + ' 条';
        if (!Array.isArray(pair) || pair.length !== 2 ||
            !isInt(pair[0]) || !isInt(pair[1])) {
          errors.push(where + ' 不是两个整数编号组成的对。');
          return;
        }
        var a = pair[0], b = pair[1];
        if (a === b) {
          errors.push(where + '（[' + a + ',' + b + ']）两个编号相同。');
          return;
        }
        if (!seenIds.has(a) || !seenIds.has(b)) {
          errors.push(where + ' 引用了名册中不存在的编号 ' +
            (!seenIds.has(a) ? a : b) + '。');
          return;
        }
        var lo = Math.min(a, b), hi = Math.max(a, b);
        var key = pairKey(lo, hi);
        if (!set.has(key)) {
          set.add(key);
          list.push([lo, hi]);
        }
      });
      return { set: set, list: list };
    }

    var played = readPairs('played');
    var blocked = readPairs('blocked');

    // 按包内编号（id 数值）排序，作为内部下标顺序；DFS 的“最小剩余”即编号最小
    players.sort(function (a, b) { return cmpInt(a.id, b.id); });
    var idToIdx = new Map();
    players.forEach(function (p, i) { idToIdx.set(p.id, i); });

    var rawLocks = Array.isArray(raw.locked) ? raw.locked : [];
    if (raw.locked !== undefined && !Array.isArray(raw.locked)) {
      errors.push('locked 必须是锁桌数组，每项为 [主席编号, 客席编号]。');
    }

    if (errors.length > 0) {
      return { ok: false, errors: errors, pkg: null };
    }

    return {
      ok: true,
      errors: [],
      pkg: {
        players: players,
        idToIdx: idToIdx,
        played: played.set,
        blocked: blocked.set,
        playedList: played.list,
        blockedList: blocked.list,
        rawLocks: rawLocks
      }
    };
  }

  /* ------------------------------------------------------------------ */
  /* 图：每个合法无向对一条边，含全部合规主客方向及其 c4 贡献              */
  /* ------------------------------------------------------------------ */
  function buildGraph(P, playedSet, blockedSet) {
    var n = P.length;
    var edge = [];
    for (var i = 0; i < n; i++) edge.push(new Array(n).fill(null));

    for (var a = 0; a < n; a++) {
      for (var b = a + 1; b < n; b++) {
        var pa = P[a], pb = P[b];
        var key = pairKey(pa.id, pb.id);
        if (playedSet.has(key) || blockedSet.has(key)) continue;

        var orients = [];
        (function addOrient(h, w) {
          if (P[h].canHome && P[w].canAway) {
            var q4 = Math.abs(P[h].balance + 1) + Math.abs(P[w].balance - 1);
            orients.push({ h: h, a: w, q4: q4 });
          }
        })(a, b); // a 主席、b 客席
        (function addOrient(h, w) {
          if (P[h].canHome && P[w].canAway) {
            var q4 = Math.abs(P[h].balance + 1) + Math.abs(P[w].balance - 1);
            orients.push({ h: h, a: w, q4: q4 });
          }
        })(b, a); // b 主席、a 客席
        if (orients.length === 0) continue; // 席位方向无解，不算合法桌

        var qmin = Infinity;
        for (var k = 0; k < orients.length; k++) {
          if (orients[k].q4 < qmin) qmin = orients[k].q4;
        }
        edge[a][b] = edge[b][a] = {
          i: a, j: b,
          w2: Math.abs(pa.score - pb.score),
          same: pa.club === pb.club ? 1 : 0,
          qmin: qmin,
          orients: orients
        };
      }
    }
    return edge;
  }

  /*
   * 为一条边选择最终方向：
   *   先取 c4 最小的方向（c4 优先级高于编号破平）；
   *   若多个方向 c4 并列，取主席编号较小者（使破平三元组第三项最小）。
   */
  function chooseOrientation(e, P) {
    var best = null;
    for (var k = 0; k < e.orients.length; k++) {
      var o = e.orients[k];
      if (!best || o.q4 < best.q4 ||
          (o.q4 === best.q4 && P[o.h].id < P[best.h].id)) {
        best = o;
      }
    }
    return best;
  }

  /* ------------------------------------------------------------------ */
  /* 锁桌校验：坏锁逐条报错；合法锁返回固定桌信息                        */
  /* ------------------------------------------------------------------ */
  function validateLocks(pkg, edge, lockEntries) {
    var P = pkg.players;
    var idToIdx = pkg.idToIdx;
    var lockErrors = [];
    var locks = [];
    var usedPlayers = new Map(); // id -> 锁序号

    (lockEntries || []).forEach(function (entry, idx) {
      var raw = entry;
      if (!Array.isArray(entry) || entry.length !== 2 ||
          !isInt(entry[0]) || !isInt(entry[1])) {
        lockErrors.push({
          index: idx, raw: raw,
          reason: '格式错误：应为 [主席编号, 客席编号] 两个整数。'
        });
        return;
      }
      var hId = entry[0], aId = entry[1];
      if (hId === aId) {
        lockErrors.push({
          index: idx, raw: raw,
          reason: '主席与客席同为编号 ' + hId + '，一桌需要两名不同选手。'
        });
        return;
      }
      var hi = idToIdx.get(hId);
      var ai = idToIdx.get(aId);
      if (hi === undefined || ai === undefined) {
        var miss = hi === undefined ? hId : aId;
        lockErrors.push({
          index: idx, raw: raw,
          reason: '编号 ' + miss + ' 不在选手名册中。'
        });
        return;
      }
      if (usedPlayers.has(hId) || usedPlayers.has(aId)) {
        var occupied = usedPlayers.has(hId) ? hId : aId;
        lockErrors.push({
          index: idx, raw: raw,
          reason: '编号 ' + occupied + ' 已出现在另一张锁桌中；锁桌之间不能共用选手，也不能拆分。'
        });
        return;
      }
      var e = edge[hi][ai];
      if (!e) {
        var key = pairKey(hId, aId);
        if (pkg.played.has(key)) {
          lockErrors.push({ index: idx, raw: raw,
            reason: '编号 ' + hId + ' 与 ' + aId + ' 已有交手记录，禁止重赛。' });
          return;
        }
        if (pkg.blocked.has(key)) {
          lockErrors.push({ index: idx, raw: raw,
            reason: '编号 ' + hId + ' 与 ' + aId + ' 在禁配记录中。' });
          return;
        }
        // 既非交手/禁配却没有边：必有某个方向的席位约束不成立；
        // 锁的是指定方向，直接按方向不合规报错（含两人可坐席位，便于排查）。
        lockErrors.push({
          index: idx, raw: raw,
          reason: '主客方向不合规：编号 ' + hId + ' 的可坐席位为「' + P[hi].seatsText +
            '」，编号 ' + aId + ' 的可坐席位为「' + P[ai].seatsText + '」，无法按 [' +
            hId + ', ' + aId + '] 就座（两人可能都只能坐同一席位）。'
        });
        return;
      }
      var o = null;
      for (var k = 0; k < e.orients.length; k++) {
        if (e.orients[k].h === hi && e.orients[k].a === ai) { o = e.orients[k]; break; }
      }
      if (!o) {
        lockErrors.push({
          index: idx, raw: raw,
          reason: '主客方向不合规：编号 ' + hId + ' 的可坐席位为「' + P[hi].seatsText +
            '」，编号 ' + aId + ' 的可坐席位为「' + P[ai].seatsText + '」，无法按 [' +
            hId + ', ' + aId + '] 就座。'
        });
        return;
      }
      usedPlayers.set(hId, idx);
      usedPlayers.set(aId, idx);
      locks.push({
        homeId: hId, awayId: aId,
        hi: hi, ai: ai,
        w2: e.w2, same: e.same, q4: o.q4,
        homeBefore: P[hi].balance, awayBefore: P[ai].balance,
        homePost: P[hi].balance + 1, awayPost: P[ai].balance - 1
      });
    });

    return { lockErrors: lockErrors, locks: locks };
  }

  /* ------------------------------------------------------------------ */
  /* 编号破平序列                                                        */
  /* ------------------------------------------------------------------ */
  function buildSequence(byeId, tables) {
    var triples = tables.map(function (t) {
      var lo = Math.min(t.homeId, t.awayId);
      var hi = Math.max(t.homeId, t.awayId);
      return [lo, hi, t.homeId];
    });
    triples.sort(function (x, y) {
      return cmpInt(x[0], y[0]) || cmpInt(x[1], y[1]) || cmpInt(x[2], y[2]);
    });
    var seq = [byeId === null || byeId === undefined ? 0 : byeId];
    for (var i = 0; i < triples.length; i++) {
      seq.push(triples[i][0], triples[i][1], triples[i][2]);
    }
    return seq;
  }

  function cmpSeq(a, b) {
    var len = Math.min(a.length, b.length);
    for (var i = 0; i < len; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return cmpInt(a.length, b.length);
  }

  function cmpLexKey(a, b) {
    var c = cmpTuple4([a.c1, a.c2, a.c3, a.c4], [b.c1, b.c2, b.c3, b.c4]);
    if (c !== 0) return c;
    return cmpSeq(a.seq, b.seq);
  }

  /*
   * 共享的剩余集合下界。mask 的位下标对应 free 数组（free 按 id 升序）。
   * 返回 dead=true 表示最小剩余选手在集合内没有任何合法对手。
   */
  function makeLowerBounds(P, free, edge) {
    return function lowerBounds(mask) {
      var count = 0;
      var sumM2 = 0, sumM4 = 0;
      var clubCount = new Map();
      var m = mask;
      while (m) {
        var bit = m & -m;
        var vb = bitIndex(bit);
        m ^= bit;
        count++;
        var vi = free[vb];
        var m2 = Infinity, m4 = Infinity;
        var mm = mask ^ bit;
        while (mm) {
          var b2 = mm & -mm;
          var ub = bitIndex(b2);
          mm ^= b2;
          var e = edge[vi][free[ub]];
          if (!e) continue;
          if (e.w2 < m2) m2 = e.w2;
          if (e.qmin < m4) m4 = e.qmin;
        }
        if (m2 === Infinity) return { dead: true };
        sumM2 += m2;
        sumM4 += m4;
        var club = P[vi].club;
        clubCount.set(club, (clubCount.get(club) || 0) + 1);
      }
      // 每条边被两个端点各计一次最便宜边 → /2 是匹配代价的合法下界
      var lb2 = Math.ceil(sumM2 / 2);
      var lb4 = Math.ceil(sumM4 / 2);
      // c3：某社团 k 人，至多与集外 (count-k) 人配对，
      // 至少 max(0, k-(count-k)) 名社内选手必须成对 → 至少 ceil(inside/2) 张同社团桌
      var lb3 = 0;
      clubCount.forEach(function (k) {
        var inside = k - (count - k);
        if (inside > 0) lb3 += Math.ceil(inside / 2);
      });
      return { lb2: lb2, lb3: lb3, lb4: lb4, count: count };
    };
  }

  function buildFreeList(P, locks) {
    var lockedIdx = new Set();
    locks.forEach(function (lk) { lockedIdx.add(lk.hi); lockedIdx.add(lk.ai); });
    var free = [];
    for (var i = 0; i < P.length; i++) if (!lockedIdx.has(i)) free.push(i);
    return { free: free, lockedIdx: lockedIdx };
  }

  function maskExcept(free, exceptIdx) {
    var mask = 0;
    for (var b = 0; b < free.length; b++) {
      if (exceptIdx !== null && free[b] === exceptIdx) continue;
      mask |= (1 << b);
    }
    return mask;
  }

  function collectPartners(mask, vb, free, edge) {
    var vi = free[vb];
    var partners = [];
    var pm = mask & ~(1 << vb); // 去掉最小位
    // 注意：mask 的最小位即 firstBit，vb 是其位下标；~(1<<vb) 在 JS 为负数，
    // 但与 mask 按位与会正确清除该位（mask 只有低位集合）。
    while (pm) {
      var bit = pm & -pm;
      var ub = bitIndex(bit);
      pm ^= bit;
      var uj = free[ub];
      var e = edge[vi][uj];
      if (e) partners.push({ ub: ub, uj: uj, e: e });
    }
    return { vi: vi, partners: partners };
  }

  /* ------------------------------------------------------------------ */
  /* 阶段 A：子集 DP 求最优代价元组 K* = (c1,c2,c3,c4)（不看编号破平）    */
  /* ------------------------------------------------------------------ */
  function findCostOptimum(pkg, edge, locks) {
    var P = pkg.players;
    var t0 = nowMs();
    var fl = buildFreeList(P, locks);
    var free = fl.free;
    var m = free.length;

    var fixed2 = 0, fixed3 = 0, fixed4 = 0;
    locks.forEach(function (lk) { fixed2 += lk.w2; fixed3 += lk.same; fixed4 += lk.q4; });

    // 本地（自由集下标）边权矩阵与邻接表。
    // W2 受积分域约束可用 Int32；席差 balance 未设上界，Q4/D4 用 Float64 防溢出。
    var W2 = [], S3 = [], Q4 = [], adj = [];
    for (var i = 0; i < m; i++) {
      W2.push(new Int32Array(m));
      S3.push(new Uint8Array(m));
      Q4.push(new Float64Array(m));
      adj.push([]);
    }
    for (var a = 0; a < m; a++) {
      for (var b = a + 1; b < m; b++) {
        var e = edge[free[a]][free[b]];
        if (!e) continue;
        W2[a][b] = W2[b][a] = e.w2;
        S3[a][b] = S3[b][a] = e.same;
        Q4[a][b] = Q4[b][a] = e.qmin;
        adj[a].push(b);
        adj[b].push(a);
      }
    }

    // DP 状态：D2[mask]=最优 c2，D3[mask]=对应 c3，D4[mask]=对应 c4；
    // 不可达 mask 的 D2=INF。按 (c2,c3,c4) 字典序保留唯一最优子解。
    var SIZE = 1 << m;
    var INF = 2000000000;
    var D2 = new Int32Array(SIZE);
    var D3 = new Uint8Array(SIZE);
    var D4 = new Float64Array(SIZE);
    D2.fill(INF);
    D2[0] = 0; D3[0] = 0; D4[0] = 0;

    var transitions = 0;
    for (var mask = 1; mask < SIZE; mask++) {
      if (popcount(mask) & 1) continue;
      var iBit = mask & -mask;
      var i = bitIndex(iBit);
      var rest = mask ^ iBit;
      var b2 = INF, b3 = 0, b4 = 0;
      var al = adj[i];
      for (var k = 0; k < al.length; k++) {
        var j = al[k];
        var jBit = 1 << j;
        if ((rest & jBit) === 0) continue;
        var sub = mask ^ iBit ^ jBit;
        var s2 = D2[sub];
        if (s2 === INF) continue;
        transitions++;
        var c2 = s2 + W2[i][j];
        var c3 = D3[sub] + S3[i][j];
        var c4 = D4[sub] + Q4[i][j];
        if (c2 < b2 || (c2 === b2 &&
            (c3 < b3 || (c3 === b3 && c4 < b4)))) {
          b2 = c2; b3 = c3; b4 = c4;
        }
      }
      D2[mask] = b2;
      D3[mask] = b3;
      D4[mask] = b4;
    }

    var full = SIZE - 1;
    var n = P.length;
    var K = null;

    function considerBye(byeLocal) {
      // byeLocal === -1：偶数全配使用 full；否则该自由选手轮空，取 full 去掉其位
      var subMask = byeLocal < 0 ? full : (full ^ (1 << byeLocal));
      if (D2[subMask] === INF) return;
      var cand = {
        c1: byeLocal < 0 ? 0 : P[free[byeLocal]].byes,
        c2: fixed2 + D2[subMask],
        c3: fixed3 + D3[subMask],
        c4: fixed4 + D4[subMask] +
           (byeLocal < 0 ? 0 : Math.abs(P[free[byeLocal]].balance))
      };
      if (!K || cmpTuple4([cand.c1, cand.c2, cand.c3, cand.c4],
                          [K.c1, K.c2, K.c3, K.c4]) < 0) {
        K = cand;
      }
    }

    if (n % 2 === 0) {
      considerBye(-1);
    } else {
      for (var b = 0; b < m; b++) considerBye(b);
    }

    return {
      best: K,
      dp: { D2: D2, D3: D3, D4: D4, INF: INF, free: free, m: m },
      stats: { m: m, masks: SIZE, transitions: transitions, dpMs: nowMs() - t0 }
    };
  }

  /* ------------------------------------------------------------------ */
  /* 阶段 B：代价精确等于 K* 时，按编号规范顺序找第一个可行叶（=破平最优） */
  /* ------------------------------------------------------------------ */
  function findCanonicalPlan(pkg, edge, locks, K, dp) {
    var P = pkg.players, n = P.length;
    var stats = { nodes: 0 };
    var free = dp && dp.free ? dp.free : buildFreeList(P, locks).free;
    var DP = dp || null;
    var lbOf = makeLowerBounds(P, free, edge);

    var fixed2 = 0, fixed3 = 0, fixed4 = 0;
    locks.forEach(function (lk) { fixed2 += lk.w2; fixed3 += lk.same; fixed4 += lk.q4; });

    var even = (n % 2 === 0);
    // c1 已锁定为 K.c1：轮空候选只能是历史轮空数恰为 K.c1 的自由选手，按编号升序
    var byeCands = even ? [null] : free.filter(function (i) { return P[i].byes === K.c1; });
    byeCands.sort(function (x, y) { return cmpInt(P[x].id, P[y].id); });

    for (var ci = 0; ci < byeCands.length; ci++) {
      var byeIdx = byeCands[ci];
      var byeId = byeIdx === null ? null : P[byeIdx].id;
      var byeC4 = byeIdx === null ? 0 : Math.abs(P[byeIdx].balance);
      var mask = maskExcept(free, byeIdx === null ? null : byeIdx);
      var path = [];
      var foundPath = null;

      function dfs(m, a2, a3, a4) {
        stats.nodes++;
        // 代价必须精确命中目标（所有代价非负且逐项累加）
        if (a2 > K.c2 || a3 > K.c3 || a4 > K.c4) return false;
        if (DP) {
          // 直接复用阶段 A 的子集 DP 表：D2/D3/D4 是剩余集合 m 按
          // (c2,c3,c4) 的字典序最优值，逐层比较即可剪去无法精确命中 K 的分支。
          if (DP.D2[m] === DP.INF) return false;
          var need2 = K.c2 - a2, need3 = K.c3 - a3, need4 = K.c4 - a4;
          if (DP.D2[m] > need2) return false;
          if (DP.D2[m] === need2) {
            if (DP.D3[m] > need3) return false;
            if (DP.D3[m] === need3 && DP.D4[m] > need4) return false;
          }
        } else {
          var lb = lbOf(m);
          if (lb.dead) return false;
          if (a2 + lb.lb2 > K.c2 || a3 + lb.lb3 > K.c3 || a4 + lb.lb4 > K.c4) return false;
        }
        if (m === 0) {
          if (a2 === K.c2 && a3 === K.c3 && a4 === K.c4) {
            foundPath = path.slice();
            return true;
          }
          return false;
        }
        var firstBit = m & -m;
        var vb = bitIndex(firstBit);
        var got = collectPartners(m, vb, free, edge);
        // 编号破平顺序：对手编号升序（三元组第二分量即对手编号）
        got.partners.sort(function (x, y) { return cmpInt(P[x.uj].id, P[y.uj].id); });
        for (var p = 0; p < got.partners.length; p++) {
          var pt = got.partners[p];
          path.push({ i: got.vi, j: pt.uj, e: pt.e });
          var ok = dfs(m ^ firstBit ^ (1 << pt.ub),
                       a2 + pt.e.w2, a3 + pt.e.same, a4 + pt.e.qmin);
          path.pop();
          if (ok) return true;
        }
        return false;
      }

      var ok = dfs(mask, fixed2, fixed3, fixed4 + byeC4);
      if (ok && foundPath) {
        var tables = [];
        locks.forEach(function (lk) {
          tables.push({
            homeId: lk.homeId, awayId: lk.awayId, locked: true,
            w2: lk.w2, same: lk.same, q4: lk.q4,
            homeBefore: lk.homeBefore, awayBefore: lk.awayBefore,
            homePost: lk.homePost, awayPost: lk.awayPost
          });
        });
        var sum2 = fixed2, sum3 = fixed3, sum4 = fixed4 + byeC4;
        foundPath.forEach(function (step) {
          var o = chooseOrientation(step.e, P);
          var ph = P[o.h], pa = P[o.a];
          sum2 += step.e.w2; sum3 += step.e.same; sum4 += o.q4;
          tables.push({
            homeId: ph.id, awayId: pa.id, locked: false,
            w2: step.e.w2, same: step.e.same, q4: o.q4,
            homeBefore: ph.balance, awayBefore: pa.balance,
            homePost: ph.balance + 1, awayPost: pa.balance - 1
          });
        });
        var seq = buildSequence(byeId, tables);
        var tablesSorted = tables.slice().sort(function (x, y) {
          var tx = [Math.min(x.homeId, x.awayId), Math.max(x.homeId, x.awayId), x.homeId];
          var ty = [Math.min(y.homeId, y.awayId), Math.max(y.homeId, y.awayId), y.homeId];
          return cmpInt(tx[0], ty[0]) || cmpInt(tx[1], ty[1]) || cmpInt(tx[2], ty[2]);
        });
        return {
          byeId: byeId,
          tables: tablesSorted,
          costs: { c1: K.c1, c2: sum2, c3: sum3, c4: sum4, seq: seq },
          stats: stats
        };
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* 无解见证：保留锁桌的最大合法桌数匹配（允许剩余选手未配对）            */
  /* ------------------------------------------------------------------ */
  function findWitness(pkg, edge, locks) {
    var P = pkg.players;
    var started = nowMs();
    var stats = { nodes: 0 };
    var fl = buildFreeList(P, locks);
    var free = fl.free;

    var bestK = 0;
    var bestPath = [];
    var path = [];

    function dfs(mask, k) {
      stats.nodes++;
      if (k > bestK) { bestK = k; bestPath = path.map(function (s) { return s; }); }
      if (mask === 0) return;
      if (k + (popcount(mask) >> 1) <= bestK) return; // 上界不可能超过现任

      var firstBit = mask & -mask;
      var vb = bitIndex(firstBit);
      var got = collectPartners(mask, vb, free, edge);

      // 分支一：让编号最小的剩余选手不配对（成为剩余/轮空候选）
      dfs(mask ^ firstBit, k);

      // 分支二：与某个合法对手同桌
      got.partners.sort(function (x, y) {
        return x.e.w2 - y.e.w2 || cmpInt(P[x.uj].id, P[y.uj].id);
      });
      for (var p = 0; p < got.partners.length; p++) {
        var pt = got.partners[p];
        path.push({ i: got.vi, j: pt.uj, e: pt.e });
        dfs(mask ^ firstBit ^ (1 << pt.ub), k + 1);
        path.pop();
      }
    }

    dfs(maskExcept(free, null), 0);

    var tables = [];
    locks.forEach(function (lk) {
      tables.push({
        homeId: lk.homeId, awayId: lk.awayId, locked: true,
        w2: lk.w2, same: lk.same, q4: lk.q4,
        homeBefore: lk.homeBefore, awayBefore: lk.awayBefore,
        homePost: lk.homePost, awayPost: lk.awayPost
      });
    });
    var pairedIdx = new Set();
    bestPath.forEach(function (step) {
      var o = chooseOrientation(step.e, P);
      var ph = P[o.h], pa = P[o.a];
      pairedIdx.add(step.i); pairedIdx.add(step.j);
      tables.push({
        homeId: ph.id, awayId: pa.id, locked: false,
        w2: step.e.w2, same: step.e.same, q4: o.q4,
        homeBefore: ph.balance, awayBefore: pa.balance,
        homePost: ph.balance + 1, awayPost: pa.balance - 1
      });
    });

    var leftoverIds = [];
    free.forEach(function (gi) {
      if (!pairedIdx.has(gi)) leftoverIds.push(P[gi].id);
    });
    leftoverIds.sort(cmpInt);

    var tablesSorted = tables.slice().sort(function (x, y) {
      var tx = [Math.min(x.homeId, x.awayId), Math.max(x.homeId, x.awayId), x.homeId];
      var ty = [Math.min(y.homeId, y.awayId), Math.max(y.homeId, y.awayId), y.homeId];
      return cmpInt(tx[0], ty[0]) || cmpInt(tx[1], ty[1]) || cmpInt(tx[2], ty[2]);
    });

    return {
      tables: tablesSorted,
      leftoverIds: leftoverIds,
      maxLegalTables: locks.length + bestK,
      stats: { nodes: stats.nodes, ms: nowMs() - started }
    };
  }

  /* ------------------------------------------------------------------ */
  /* 主入口：solve(rawPackage, lockEntries?)                             */
  /* lockEntries 缺省用包内 locked；传 [] 表示无锁。                      */
  /* ------------------------------------------------------------------ */
  function solve(input, lockEntries) {
    var t0 = nowMs();
    var prepared;
    if (input && input.players && input.idToIdx && input.played instanceof Set) {
      prepared = { ok: true, errors: [], pkg: input };
    } else {
      prepared = preparePackage(input);
    }
    if (!prepared.ok) {
      return { ok: false, fatalErrors: prepared.errors, lockErrors: [], result: null, ms: nowMs() - t0 };
    }
    var pkg = prepared.pkg;
    var entries = (lockEntries === undefined || lockEntries === null) ? pkg.rawLocks : lockEntries;

    var edge = buildGraph(pkg.players, pkg.played, pkg.blocked);
    var lv = validateLocks(pkg, edge, entries);

    var costOpt = findCostOptimum(pkg, edge, lv.locks);
    var result;
    var searchStats;

    if (costOpt.best) {
      var plan = findCanonicalPlan(pkg, edge, lv.locks, costOpt.best, costOpt.dp);
      if (!plan) {
        // 理论不可达：阶段 A 的现任一定来自某个可行叶；这里保守转见证
        var w0 = findWitness(pkg, edge, lv.locks);
        result = buildWitnessResult(w0);
        searchStats = { stageA: costOpt.stats, witness: w0.stats };
      } else {
        result = {
          status: 'optimal',
          official: true,
          byeId: plan.byeId,
          tables: plan.tables,
          costs: plan.costs,
          maxLegalTables: plan.tables.length,
          leftoverIds: []
        };
        searchStats = { stageA: costOpt.stats, stageB: plan.stats };
      }
    } else {
      var w = findWitness(pkg, edge, lv.locks);
      result = buildWitnessResult(w);
      searchStats = { stageA: costOpt.stats, witness: w.stats };
    }

    result.lockErrors = lv.lockErrors;
    result.validLocks = lv.locks.map(function (lk) {
      return { homeId: lk.homeId, awayId: lk.awayId };
    });
    result.searchStats = searchStats;
    result.ms = nowMs() - t0;
    return { ok: true, fatalErrors: [], lockErrors: lv.lockErrors, result: result, ms: result.ms };
  }

  function buildWitnessResult(w) {
    var c2 = 0, c3 = 0, c4 = 0;
    w.tables.forEach(function (t) { c2 += t.w2; c3 += t.same; c4 += t.q4; });
    return {
      status: 'witness',
      official: false,
      byeId: null,
      tables: w.tables,
      costs: { c1: null, c2: c2, c3: c3, c4: c4, seq: null },
      maxLegalTables: w.maxLegalTables,
      leftoverIds: w.leftoverIds
    };
  }

  return {
    preparePackage: preparePackage,
    solve: solve,
    buildGraph: buildGraph,
    validateLocks: validateLocks,
    buildSequence: buildSequence,
    cmpLexKey: cmpLexKey,
    pairKey: pairKey,
    MAX_PLAYERS: MAX_PLAYERS
  };
});
