/**
 * 工坊循环审计 —— 纯逻辑核心（无 DOM 依赖，浏览器 / Node 通用）
 *
 * 自行核算，不调用任何规划或图求解引擎/第三方库：
 *   1. 可达库存：从初始库存出发 BFS 枚举（上限 12000 种状态、72000 条转移）
 *   2. 无限判定：手写 SPFA 最长币差松弛，父链步数达到 V 即检出可达正币循环
 *   3. 有限结论：收敛后取可随时停手的最大净得币，同分先比步数、再比配方编号序列
 *
 * 配方语义（每条配方 r、旧库存 s）：
 *   催化门槛 need：s[i] >= need[i] 才允许执行，need 不消耗
 *   消耗 take：  s[i] >= take[i]，执行后扣减
 *   产出 give：  新库存 s[i] - take[i] + give[i]，必须落在 [0, cap[i]]
 *   coins：有符号币差，只计分，永远不挡执行
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WorkshopCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LIMITS = { MAX_STATES: 12000, MAX_TRANSITIONS: 72000, MAX_RELAX: 5000000 };

  function err(code, message, extra) {
    const e = new Error(message);
    e.code = code;
    if (extra) Object.assign(e, extra);
    return e;
  }

  function isInt(x) {
    return typeof x === 'number' && Number.isInteger(x);
  }

  function deepEqualArr(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /* ---------------- 输入校验与规范化 ---------------- */

  function validateModel(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw err('BAD_FORMAT', '数据必须是 JSON 对象');
    }
    const materials = data.materials;
    const caps = data.caps;
    const start = data.start;
    const recipes = data.recipes;

    if (!Array.isArray(materials)) throw err('BAD_FORMAT', '缺少 materials 数组');
    const M = materials.length;
    if (!(M >= 1 && M <= 6)) throw err('BAD_FORMAT', '材料种类必须在 1 到 6 种之间');

    const names = new Set();
    for (const m of materials) {
      if (typeof m !== 'string' || !m.trim()) throw err('BAD_FORMAT', '材料名称必须是非空字符串');
      if (names.has(m)) throw err('BAD_FORMAT', '材料名称重复：' + m);
      names.add(m);
    }
    if (!Array.isArray(caps) || caps.length !== M) throw err('BAD_FORMAT', 'caps 长度必须与 materials 一致');
    if (!Array.isArray(start) || start.length !== M) throw err('BAD_FORMAT', 'start 长度必须与 materials 一致');
    if (!Array.isArray(recipes)) throw err('BAD_FORMAT', '缺少 recipes 数组');
    if (recipes.length > 24) throw err('BAD_FORMAT', '配方最多 24 条');

    const cap = caps.slice();
    const st = start.slice();
    for (let i = 0; i < M; i++) {
      if (!isInt(cap[i]) || cap[i] < 1) throw err('BAD_FORMAT', '仓容必须是正整数（' + materials[i] + '）');
      if (!isInt(st[i]) || st[i] < 0 || st[i] > cap[i]) {
        throw err('BAD_FORMAT', '初始库存必须是 0 到仓容之间的整数（' + materials[i] + '）');
      }
    }

    const ids = new Set();
    const list = [];
    const warnings = [];
    recipes.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') throw err('BAD_FORMAT', '第 ' + (idx + 1) + ' 条配方不是对象');
      let id = raw.id;
      if (id === undefined || id === null) id = idx + 1;
      if (!isInt(id)) throw err('BAD_FORMAT', '配方编号必须是整数（第 ' + (idx + 1) + ' 条）');
      if (ids.has(id)) throw err('BAD_FORMAT', '配方编号重复：' + id);
      ids.add(id);

      const vec = (name) => {
        const v = raw[name];
        if (!Array.isArray(v) || v.length !== M) {
          throw err('BAD_FORMAT', '配方 ' + id + ' 的 ' + name + ' 长度必须等于材料数');
        }
        return v.map((x) => {
          if (!isInt(x) || x < 0) throw err('BAD_FORMAT', '配方 ' + id + ' 的 ' + name + ' 含非负整数以外的值');
          return x;
        });
      };
      const need = vec('need');
      const take = vec('take');
      const give = vec('give');
      if (!isInt(raw.coins)) throw err('BAD_FORMAT', '配方 ' + id + ' 的 coins 必须是整数');

      for (let k = 0; k < M; k++) {
        if (need[k] > cap[k]) {
          warnings.push({ recipeId: id, material: materials[k], reason: 'catalyst' });
          break;
        }
        if (take[k] > cap[k]) {
          warnings.push({ recipeId: id, material: materials[k], reason: 'material' });
          break;
        }
      }
      list.push({ id, need, take, give, coins: raw.coins });
    });
    list.sort((a, b) => a.id - b.id);

    return {
      model: { materials: materials.slice(), caps: cap.slice(), start: st.slice(), recipes: list },
      warnings,
    };
  }

  /* ---------------- 单步执行（手工核对复用同一套规则） ---------------- */

  function tryRecipe(model, inv, recipeId) {
    const r = model.recipes.find((x) => x.id === recipeId);
    if (!r) return { ok: false, reason: 'unknown', detail: '配方不存在：' + recipeId };
    const M = model.materials.length;

    for (let i = 0; i < M; i++) {
      if (inv[i] < r.need[i]) {
        return { ok: false, reason: 'catalyst', material: i, recipe: r.id,
          detail: '催化门槛不足：' + model.materials[i] + ' 需 ≥ ' + r.need[i] + '，现有 ' + inv[i] };
      }
    }
    for (let i = 0; i < M; i++) {
      if (inv[i] < r.take[i]) {
        return { ok: false, reason: 'material', material: i, recipe: r.id,
          detail: '材料不足：' + model.materials[i] + ' 需消耗 ' + r.take[i] + '，现有 ' + inv[i] };
      }
    }
    const next = new Array(M);
    for (let i = 0; i < M; i++) {
      const v = inv[i] - r.take[i] + r.give[i];
      if (v < 0 || v > model.caps[i]) {
        return { ok: false, reason: 'capacity', material: i, recipe: r.id,
          detail: '执行后超仓：' + model.materials[i] + ' 将变为 ' + v + '，仓容 ' + model.caps[i] };
      }
      next[i] = v;
    }
    // coins 为负也照常执行：币差只计分，不挡执行
    return { ok: true, next, coins: r.coins, recipe: r.id };
  }

  /* ---------------- 可达库存图（BFS） ---------------- */

  function buildReachable(model, disabled) {
    const M = model.materials.length;
    const recipes = model.recipes.filter((r) => !disabled.has(r.id));
    const keyOf = (inv) => inv.join(',');

    const invs = [model.start.slice()];
    const adj = [[]];
    const bfsParent = [-1];   // BFS 最短到达父节点（首次发现后不再更新，天然无环）
    const bfsRecipe = [-1];   // 对应的配方编号
    const index = new Map([[keyOf(model.start), 0]]);
    let transitions = 0;
    let head = 0;

    while (head < invs.length) {
      const u = head++;
      const inv = invs[u];
      for (const r of recipes) {
        let ok = true;
        for (let i = 0; i < M; i++) {
          if (inv[i] < r.need[i] || inv[i] < r.take[i]) { ok = false; break; }
        }
        if (!ok) continue;

        const nxt = new Array(M);
        for (let i = 0; i < M; i++) {
          const v = inv[i] - r.take[i] + r.give[i];
          if (v < 0 || v > model.caps[i]) { ok = false; break; }
          nxt[i] = v;
        }
        if (!ok) continue;

        transitions++;
        if (transitions > LIMITS.MAX_TRANSITIONS) {
          throw err('TRANSITION_LIMIT', '可达转移超过 ' + LIMITS.MAX_TRANSITIONS + ' 条上限，已中止（未生成结论）',
            { transitions, states: invs.length });
        }
        const key = keyOf(nxt);
        let v = index.get(key);
        if (v === undefined) {
          if (invs.length >= LIMITS.MAX_STATES) {
            throw err('STATE_LIMIT', '可达库存超过 ' + LIMITS.MAX_STATES + ' 种上限，已中止（未生成结论）',
              { transitions, states: invs.length + 1 });
          }
          v = invs.length;
          index.set(key, v);
          invs.push(nxt);
          adj.push([]);
          bfsParent.push(u);
          bfsRecipe.push(r.id);
        }
        adj[u].push({ to: v, r: r.id, c: r.coins });
      }
    }

    return { invs, adj, bfsParent, bfsRecipe, index, startIndex: 0, transitions, states: invs.length };
  }

  /* ---------------- 模拟一条配方序列，产出逐步快照 ---------------- */

  function simulate(model, startInv, idSeq) {
    let inv = startInv.slice();
    let cum = 0;
    const snaps = [{ step: 0, recipe: null, fromInv: null, inv: inv.slice(), coinDelta: 0, cum: 0 }];
    for (let k = 0; k < idSeq.length; k++) {
      const res = tryRecipe(model, inv, idSeq[k]);
      if (!res.ok) return null;
      const fromInv = inv.slice();
      inv = res.next;
      cum += res.coins;
      snaps.push({ step: k + 1, recipe: idSeq[k], fromInv, inv: inv.slice(), coinDelta: res.coins, cum });
    }
    return { inv, coins: cum, snaps };
  }

  /* ---------------- 主分析 ---------------- */

  function analyze(model, disabled) {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const g = buildReachable(model, disabled);
    const V = g.invs.length;

    // 阶段一：双缓冲逐轮 Bellman-Ford 最长路（手写实现，非外部引擎）。
    // 每轮基于上一轮快照 prev 更新 cur：第 k 轮结束时父链恰好是「k 条边」的最优走法，
    // 结构干净可直接抽取。无正币循环时 V-1 轮内收敛；第 V 轮仍能增币 => 可达正币循环。
    // 同分最少步数、字典序最小不参与松弛，交给收敛后的第二阶段。
    const edgeList = [];
    for (let u = 0; u < V; u++) {
      for (const e of g.adj[u]) edgeList.push({ u, v: e.to, r: e.r, c: e.c });
    }
    let prev = new Array(V).fill(null);
    prev[0] = 0;
    let prevParent = new Array(V).fill(-1);
    let prevPre = new Array(V).fill(-1);
    let relaxations = 0;
    let found = null;
    let dist = prev;
    let parent = prevParent;
    let preRecipe = prevPre;
    const steps = new Array(V).fill(0);

    const seqOf = (v) => {
      const out = [];
      let c = v;
      while (parent[c] !== -1) { out.push(preRecipe[c]); c = parent[c]; }
      return out.reverse();
    };

    // 在当前父链森林中找环，返回环上的一个节点及其所在环的全部节点；无环返回 null。
    const findCycleInfo = () => {
      const color = new Uint8Array(V); // 0 未访问，1 在当前栈，2 已完成
      let cycleNode = -1;
      for (let start = 0; start < V; start++) {
        if (color[start]) continue;
        const stack = [start];
        while (stack.length) {
          const x = stack[stack.length - 1];
          if (color[x] === 0) {
            color[x] = 1;
            const p = parent[x];
            if (p !== -1) {
              if (color[p] === 1) { cycleNode = p; break; }
              if (color[p] === 0) { stack.push(p); continue; }
            }
          }
          color[x] = 2;
          stack.pop();
        }
        if (cycleNode !== -1) break;
      }
      if (cycleNode === -1) return null;

      const onCycle = new Set([cycleNode]);
      let c = parent[cycleNode];
      while (c !== cycleNode) { onCycle.add(c); c = parent[c]; }
      return { cycleNode, onCycle };
    };

    // 循环沿 BF 父指针走一圈（反转得执行序）；进场改用 BFS 最短父链，
    // 它在首次发现节点时记录、之后永不更新，因此无环且一定能从初始库存实际执行。
    const extractCycle = (info) => {
      const { cycleNode } = info;

      const cycRev = [];
      let c = cycleNode;
      do {
        cycRev.push(preRecipe[c]);
        c = parent[c];
      } while (c !== cycleNode);
      const cyc = cycRev.reverse();

      const entryRev = [];
      let b = cycleNode;
      while (g.bfsParent[b] !== -1) {
        entryRev.push(g.bfsRecipe[b]);
        b = g.bfsParent[b];
      }
      const entry = entryRev.reverse();
      return { cycleNode, entryRecipes: entry, cycleRecipes: cyc };
    };

    outer:
    for (let round = 0; round < V; round++) {
      const cur = prev.slice();
      const curParent = prevParent.slice();
      const curPre = prevPre.slice();
      let changed = false;

      for (const e of edgeList) {
        if (prev[e.u] === null) continue;
        const cand = prev[e.u] + e.c;
        if (cur[e.v] !== null && cand <= cur[e.v]) continue;

        if (++relaxations > LIMITS.MAX_RELAX) {
          throw err('RELAX_CAP', '松弛次数超出安全上限，已中止（未生成结论）');
        }
        cur[e.v] = cand;
        curParent[e.v] = e.u;
        curPre[e.v] = e.r;
        changed = true;
      }

      dist = cur;
      parent = curParent;
      preRecipe = curPre;
      prev = cur;
      prevParent = curParent;
      prevPre = curPre;

      // 父链含环 => 环上每步都是严格增币松弛，闭圈净币差为正，即从初始库存可达的正币循环
      const foundCycle = findCycleInfo();
      if (foundCycle) {
        const cyc = extractCycle(foundCycle);
        if (cyc) {
          const entryRun = simulate(model, model.start, cyc.entryRecipes);
          const cycleRun = entryRun && simulate(model, entryRun.inv, cyc.cycleRecipes);
          if (cycleRun && deepEqualArr(cycleRun.inv, entryRun.inv) && cycleRun.coins > 0) {
            found = { entryRun, cycleRun, recipes: cyc.cycleRecipes, entryRecipes: cyc.entryRecipes };
            break outer;
          }
        }
      }
      if (!changed) break; // 父链无环且本轮无更新 => 已收敛，不存在正币循环
    }

    if (!found) {
      // 有限结论：父链无环，步数即父链长度
      for (let v = 0; v < V; v++) steps[v] = seqOf(v).length;
    }

    const stats = {
      states: g.states,
      transitions: g.transitions,
      relaxations,
      elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
    };

    if (found) {
      return {
        kind: 'infinite',
        stats,
        entry: {
          recipes: found.entryRecipes,
          endInv: found.entryRun.inv.slice(),
          coins: found.entryRun.coins,
          snaps: found.entryRun.snaps,
        },
        cycle: {
          recipes: found.recipes,
          length: found.recipes.length,
          startInv: found.entryRun.inv.slice(),
          endInv: found.cycleRun.inv.slice(),
          coinSum: found.cycleRun.coins,
          snaps: found.cycleRun.snaps,
        },
      };
    }

    // 阶段二：币差最优值已固定，父链无环。在保持最优币差的边构成的子图上，
    // 按步数分层重连父链，同时完成「同分最少步数 → 配方编号序列字典序最小」。
    const layer = [[]];
    const reached = new Uint8Array(V);
    reached[0] = 1;
    layer[0].push(0);
    parent.fill(-1);
    preRecipe.fill(-1);
    steps.fill(0);

    const lexLess = (a, b) => {
      for (let k = 0; k < a.length; k++) {
        if (a[k] !== b[k]) return a[k] < b[k];
      }
      return false;
    };

    for (let s = 0; ; s++) {
      if (!layer[s] || layer[s].length === 0) break;
      const nextLayer = [];
      for (const u of layer[s]) {
        for (const e of g.adj[u]) {
          const v = e.to;
          if (dist[u] + e.c !== dist[v]) continue; // 只走保持最优币差的边
          if (reached[v]) {
            // 同层（步数相同）才比字典序；更短层已先到达，不可覆盖
            if (steps[v] === s + 1) {
              const cand = seqOf(u);
              cand.push(e.r);
              if (lexLess(cand, seqOf(v))) {
                parent[v] = u;
                preRecipe[v] = e.r;
              }
            }
            continue;
          }
          reached[v] = 1;
          steps[v] = s + 1;
          parent[v] = u;
          preRecipe[v] = e.r;
          nextLayer.push(v);
        }
      }
      layer[s + 1] = nextLayer;
    }

    // 无正币循环：在所有可达库存里挑可随时停手的最优解（含原地不动的空方案）
    let best = 0;
    for (let v = 1; v < V; v++) {
      if (dist[v] === null) continue;
      if (dist[v] > dist[best]) { best = v; continue; }
      if (dist[v] < dist[best]) continue;
      if (steps[v] < steps[best]) { best = v; continue; }
      if (steps[v] === steps[best] && lexLess(seqOf(v), seqOf(best))) best = v;
    }

    const seq = seqOf(best);
    const run = simulate(model, model.start, seq);
    return {
      kind: 'finite',
      stats,
      coins: dist[best],
      steps: steps[best],
      recipes: seq,
      endInv: run.inv.slice(),
      snaps: run.snaps,
      dist, // 供测试/调试
    };
  }

  return { LIMITS, validateModel, tryRecipe, buildReachable, simulate, analyze, _deepEqualArr: deepEqualArr };
});
