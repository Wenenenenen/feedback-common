/* 副本贡献核算引擎
 *
 * 设计要点：
 *  - 玩家不超过 18 名，因此可以用 2^n 的位集穷举所有玩家子集。
 *  - 每个目标的“可完成集合”由一个位集表示：只要子集里能凑齐每槽一人（互异），
 *    再与全部前置目标的可完成集合求交，就是该目标的可完成集合。
 *  - 总价值 v(S) = 所有可完成目标的分数之和，每个目标只计一次。
 *  - 贡献 = 对当前名单全部 k! 种加入顺序的边际 v 取精确平均（Shapley），
 *    用 BigInt 计算分子并约分。
 *  - 槽位匹配完全手写（DFS 枚举 / Hall 违例诊断），不依赖任何匹配或贡献分析库。
 */
(function (root) {
  'use strict';

  var MAX_PLAYERS = 18;
  var MAX_GOALS = 96;
  var MAX_SLOTS = 4;

  var FACT = [1n];
  for (var fi = 1; fi <= MAX_PLAYERS; fi++) FACT[fi] = FACT[fi - 1] * BigInt(fi);

  function bitIndex(b) { return 31 - Math.clz32(b); }

  function gcd(a, b) {
    if (a < 0n) a = -a;
    if (b < 0n) b = -b;
    while (b) { var t = a % b; a = b; b = t; }
    return a;
  }

  function fraction(num, den) {
    var g = gcd(num, den);
    return { num: num / g, den: den / g };
  }

  function fracStr(f) {
    return f.den === 1n ? String(f.num) : f.num + '/' + f.den;
  }

  function fmtSigned(n) {
    return n > 0 ? '+' + n : String(n);
  }

  function bitSet(bits, mask) {
    return (bits[mask >>> 5] >>> (mask & 31)) & 1;
  }

  /* ---------------- 解析与校验 ---------------- */

  function parseGame(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('数据不是 JSON 对象');
    }
    if (!Array.isArray(data.players)) throw new Error('缺少 players 数组');
    if (!Array.isArray(data.goals)) throw new Error('缺少 goals 数组');

    var players = data.players.map(function (p) { return String(p); });
    if (players.length < 1) throw new Error('至少需要 1 名玩家');
    if (players.length > MAX_PLAYERS) {
      throw new Error('玩家最多 ' + MAX_PLAYERS + ' 名，当前 ' + players.length + ' 名');
    }
    var seenPlayer = new Set();
    players.forEach(function (p) {
      if (seenPlayer.has(p)) throw new Error('玩家重名：' + p);
      seenPlayer.add(p);
    });
    if (data.goals.length > MAX_GOALS) {
      throw new Error('子目标最多 ' + MAX_GOALS + ' 个，当前 ' + data.goals.length + ' 个');
    }

    var pIndex = new Map(players.map(function (p, i) { return [p, i]; }));

    var goals = data.goals.map(function (g, gi) {
      if (!g || typeof g !== 'object') throw new Error('第 ' + (gi + 1) + ' 个目标不是对象');
      if (typeof g.id !== 'string' || !g.id) throw new Error('第 ' + (gi + 1) + ' 个目标缺少 id');
      var slotsIn = Array.isArray(g.slots) ? g.slots : [];
      if (slotsIn.length > MAX_SLOTS) {
        throw new Error('目标「' + g.id + '」最多 ' + MAX_SLOTS + ' 个槽，当前 ' + slotsIn.length + ' 个');
      }
      if (!Number.isInteger(g.score)) {
        throw new Error('目标「' + g.id + '」的 score 必须是整数');
      }
      var requiresIn = Array.isArray(g.requires) ? g.requires : [];
      if (requiresIn.some(function (r) { return typeof r !== 'string'; })) {
        throw new Error('目标「' + g.id + '」的 requires 必须是目标 id 数组');
      }
      var slots = slotsIn.map(function (s, si) {
        if (!Array.isArray(s)) throw new Error('目标「' + g.id + '」第 ' + (si + 1) + ' 个槽不是数组');
        var list = [];
        s.forEach(function (p) {
          if (!pIndex.has(String(p))) {
            throw new Error('目标「' + g.id + '」引用了未列出的玩家：' + p);
          }
          var idx = pIndex.get(String(p));
          if (list.indexOf(idx) < 0) list.push(idx); // 同一槽内去重
        });
        return list;
      });
      return {
        id: g.id,
        score: g.score,
        requires: requiresIn.slice(),
        slots: slots,
      };
    });

    var goalIds = new Set();
    goals.forEach(function (g) {
      if (goalIds.has(g.id)) throw new Error('目标 id 重复：' + g.id);
      goalIds.add(g.id);
    });
    var goalIndex = new Map(goals.map(function (g, i) { return [g.id, i]; }));
    goals.forEach(function (g) {
      g.requires = g.requires.map(function (r) {
        if (!goalIndex.has(r)) throw new Error('目标「' + g.id + '」的前置目标不存在：' + r);
        return goalIndex.get(r);
      });
    });

    var sumAbs = 0;
    goals.forEach(function (g) { sumAbs += Math.abs(g.score); });
    if (sumAbs > Number.MAX_SAFE_INTEGER) {
      throw new Error('所有目标分数绝对值之和超过 2^53，无法保证精确整数运算');
    }

    return { players: players, n: players.length, goals: goals };
  }

  /* ---------------- 前置拓扑 / 环检测 ---------------- */

  function topoOrder(game) {
    var goals = game.goals;
    var m = goals.length;
    var state = new Uint8Array(m); // 0 未访问，1 在栈上，2 完成
    var stack = [];
    var order = [];
    var cycle = null;

    function dfs(v) {
      state[v] = 1;
      stack.push(v);
      var reqs = goals[v].requires;
      for (var i = 0; i < reqs.length; i++) {
        var r = reqs[i];
        if (state[r] === 0) {
          dfs(r);
          if (cycle) { stack.pop(); state[v] = 2; return; }
        } else if (state[r] === 1 && !cycle) {
          var pos = stack.lastIndexOf(r);
          cycle = stack.slice(pos).concat([r]);
        }
      }
      stack.pop();
      state[v] = 2;
      order.push(v);
    }

    for (var v = 0; v < m; v++) {
      if (state[v] === 0) {
        dfs(v);
        if (cycle) break;
      }
    }
    if (cycle) {
      return { cycle: cycle.map(function (i) { return goals[i].id; }) };
    }
    return { order: order };
  }

  /* ---------------- 位集工具 ---------------- */

  /* SOS（超集）闭包：对每个 i，把所有含位 i 的目标子集从去掉该位的子集传播。
     等价于 bits[S] |= bits[S ^ (1<<i)]，按位并行实现。 */
  function supersetClosure(bits, n) {
    var N = 1 << n;
    var W = bits.length;
    for (var i = 0; i < n; i++) {
      var h = 1 << i;
      if (h >= 32) {
        var msh = h >>> 5;
        var block = msh << 1;
        for (var base = 0; base < W; base += block) {
          for (var w = 0; w < msh; w++) {
            bits[base + msh + w] |= bits[base + w];
          }
        }
      } else {
        var pattern;
        if (h === 1) pattern = 0xAAAAAAAA;
        else if (h === 2) pattern = 0xCCCCCCCC;
        else if (h === 4) pattern = 0xF0F0F0F0;
        else if (h === 8) pattern = 0xFF00FF00;
        else pattern = 0xFFFF0000; // h === 16
        var rsh = 32 - h;
        for (var j = W - 1; j >= 0; j--) {
          var cur = bits[j];
          var hi = j > 0 ? (bits[j - 1] >>> rsh) : 0;
          var shifted = ((cur << h) | hi) >>> 0;
          bits[j] = (cur | (shifted & pattern)) >>> 0;
        }
      }
    }
    // n < 5 时最后一个字可能含越界位，清掉，避免无意义的数据
    var rem = N & 31;
    if (rem) bits[W - 1] &= (1 << rem) - 1;
    return bits;
  }

  /* ---------------- 槽位可完成集合 ---------------- */

  function buildSlotFeas(game, goal) {
    var n = game.n;
    var N = 1 << n;
    var W = (N + 31) >>> 5;
    var bits = new Uint32Array(W);
    var slots = goal.slots;
    var m = slots.length;

    if (m === 0) {
      for (var w = 0; w < W; w++) bits[w] = 0xFFFFFFFF;
      var rem = N & 31;
      if (rem) bits[W - 1] = (1 << rem) - 1;
      return bits;
    }

    var ordered = slots.slice().sort(function (a, b) { return a.length - b.length; });
    if (ordered[0].length === 0) return bits; // 有槽无候选，任何子集都不可完成

    var chosen = new Array(m);
    var placements = [];
    function dfs(j, used) {
      if (j === m) { placements.push(used); return; }
      var cand = ordered[j];
      for (var k = 0; k < cand.length; k++) {
        var b = 1 << cand[k];
        if (!(used & b)) {
          chosen[j] = cand[k];
          dfs(j + 1, used | b);
        }
      }
    }
    dfs(0, 0);

    for (var p = 0; p < placements.length; p++) {
      var mask = placements[p];
      bits[mask >>> 5] |= 1 << (mask & 31);
    }
    // 只要某个子集能凑齐，它的所有超集也能凑齐
    supersetClosure(bits, n);
    return bits;
  }

  function buildCompletion(game, order, slotBits) {
    var n = game.n;
    var N = 1 << n;
    var W = (N + 31) >>> 5;
    var slots = slotBits || game.goals.map(function (g) { return buildSlotFeas(game, g); });
    var comp = new Array(game.goals.length);
    for (var gi = 0; gi < game.goals.length; gi++) comp[gi] = new Uint32Array(W);

    for (var oi = 0; oi < order.length; oi++) {
      var g = order[oi];
      var c = comp[g];
      var s = slots[g];
      for (var w = 0; w < W; w++) c[w] = s[w];
      var reqs = game.goals[g].requires;
      for (var ri = 0; ri < reqs.length; ri++) {
        var cr = comp[reqs[ri]];
        for (var w2 = 0; w2 < W; w2++) c[w2] &= cr[w2];
      }
    }
    return { slotBits: slots, comp: comp };
  }

  /* ---------------- 价值表 ---------------- */

  function valueTable(game, comp) {
    var N = 1 << game.n;
    var W = (N + 31) >>> 5;
    var v = new Float64Array(N);
    for (var gi = 0; gi < game.goals.length; gi++) {
      var score = game.goals[gi].score;
      if (!score) continue;
      var c = comp[gi];
      for (var w = 0; w < W; w++) {
        var x = c[w];
        while (x) {
          var b = x & -x;
          x ^= b;
          v[(w << 5) + bitIndex(b)] += score;
        }
      }
    }
    return v;
  }

  /* ---------------- Shapley（对给定 k 名玩家的价值表） ---------------- */

  function shapley(v, k) {
    if (k === 0) return [];
    var N = 1 << k;
    var full = N - 1;
    var weights = new Array(k);
    for (var s = 0; s < k; s++) weights[s] = FACT[s] * FACT[k - s - 1];
    var pc = new Uint8Array(N);
    for (var S = 1; S < N; S++) pc[S] = pc[S >> 1] + (S & 1);

    var num = new Array(k);
    for (var i = 0; i < k; i++) num[i] = 0n;

    for (var T = 0; T < N; T++) {
      var base = v[T];
      var wgt = weights[pc[T]];
      var rest = full ^ T;
      while (rest) {
        var bit = rest & -rest;
        rest ^= bit;
        var d = v[T | bit] - base;
        if (d !== 0) num[bitIndex(bit)] += wgt * BigInt(d);
      }
    }

    var den = FACT[k];
    var out = new Array(k);
    for (var q = 0; q < k; q++) out[q] = fraction(num[q], den);
    return out;
  }

  /* 把全局玩家下标映射成当前名单内的 0..k-1 */
  function fullMasksForSubset(selected) {
    var k = selected.length;
    var N = 1 << k;
    var map = new Int32Array(N);
    for (var S = 1; S < N; S++) {
      var bit = S & -S;
      var j = bitIndex(bit);
      map[S] = map[S ^ bit] | (1 << selected[j]);
    }
    return map;
  }

  function shapleyForSubset(vFull, selected) {
    var map = fullMasksForSubset(selected);
    var k = selected.length;
    var N = 1 << k;
    var v = new Float64Array(N);
    for (var S = 0; S < N; S++) v[S] = vFull[map[S]];
    return shapley(v, k);
  }

  /* 单目标：只把该目标的有符号分记为价值 */
  function shapleyForGoal(compGoal, score, selected) {
    var map = fullMasksForSubset(selected);
    var k = selected.length;
    var N = 1 << k;
    var v = new Float64Array(N);
    if (score !== 0) {
      for (var S = 0; S < N; S++) {
        if (bitSet(compGoal, map[S])) v[S] = score;
      }
    }
    return shapley(v, k);
  }

  /* ---------------- 子集状态 / 槽位冲突诊断 ---------------- */

  function subsetScore(vFull, subsetMask) {
    return vFull[subsetMask];
  }

  function completedGoals(game, comp, subsetMask) {
    var list = [];
    for (var gi = 0; gi < game.goals.length; gi++) {
      if (bitSet(comp[gi], subsetMask)) list.push(gi);
    }
    return list;
  }

  /* 返回槽位为何无法给当前子集分配：
     {kind:'empty', slots:[槽下标...]} 或
     {kind:'hall', slots:[槽下标...], players:[玩家下标...], deficit} */
  function slotConflict(goal, subsetMask) {
    var m = goal.slots.length;
    var avail = goal.slots.map(function (cand) {
      return cand.filter(function (p) { return (subsetMask >>> p) & 1; });
    });
    var empty = [];
    for (var j = 0; j < m; j++) if (avail[j].length === 0) empty.push(j);
    if (empty.length) return { kind: 'empty', slots: empty };

    var best = null;
    for (var t = 1; t < (1 << m); t++) {
      var count = 0;
      var unionSet = new Set();
      var slotList = [];
      for (var q = 0; q < m; q++) {
        if ((t >>> q) & 1) {
          count++;
          slotList.push(q);
          avail[q].forEach(function (p) { unionSet.add(p); });
        }
      }
      var union = Array.from(unionSet);
      if (union.length < count) {
        var deficit = count - union.length;
        if (!best || deficit > best.deficit) {
          best = { kind: 'hall', slots: slotList, players: union, deficit: deficit };
        }
      }
    }
    return best;
  }

  /* 某个目标在当前子集下的状态 */
  function goalState(game, comp, goalIndex, subsetMask) {
    if (bitSet(comp[goalIndex], subsetMask)) return { state: 'done' };
    var g = game.goals[goalIndex];
    var missing = [];
    for (var i = 0; i < g.requires.length; i++) {
      var r = g.requires[i];
      if (!bitSet(comp[r], subsetMask)) missing.push(r);
    }
    if (missing.length) return { state: 'prereq', missing: missing };
    return { state: 'slot', conflict: slotConflict(g, subsetMask) };
  }

  var Engine = {
    MAX_PLAYERS: MAX_PLAYERS,
    MAX_GOALS: MAX_GOALS,
    MAX_SLOTS: MAX_SLOTS,
    parseGame: parseGame,
    topoOrder: topoOrder,
    buildSlotFeas: buildSlotFeas,
    buildCompletion: buildCompletion,
    valueTable: valueTable,
    shapley: shapley,
    fullMasksForSubset: fullMasksForSubset,
    shapleyForSubset: shapleyForSubset,
    shapleyForGoal: shapleyForGoal,
    subsetScore: subsetScore,
    completedGoals: completedGoals,
    slotConflict: slotConflict,
    goalState: goalState,
    fraction: fraction,
    fracStr: fracStr,
    fmtSigned: fmtSigned,
    gcd: gcd,
    bitSet: bitSet,
    FACT: FACT,
  };

  root.Engine = Engine;
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine;
})(typeof globalThis !== 'undefined' ? globalThis : this);
