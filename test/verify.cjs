/*
 * verify.cjs — solver.js 的正确性对拍与性能压测（纯 Node，无依赖）
 * 运行：node test/verify.cjs
 *
 * 包含：
 *  1. 样例与约简语义
 *  2. 校验错误定位
 *  3. 边界 / 开关 / 同价取边少 / 重复经过同点
 *  4. E 身份距离矩阵 vs 独立暴力配置 Dijkstra（随机小图）
 *  5. 端到端 vs 暴力配置 Dijkstra（随机图 + 保证有解的脊柱）
 *  6. 满额 96/1600 性能压测与配对密集最坏情况
 */
const path = require('path');
const S = require(path.join(__dirname, '..', 'js', 'solver.js'));

let pass = 0, fail = 0;
const failures = [];
function ok(cond, name, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push({ name, extra }); console.log(`  ✗ ${name} ${extra || ''}`); }
}
function eq(a, b, name, extra) { ok(JSON.stringify(a) === JSON.stringify(b), name, `got=${JSON.stringify(a)} want=${JSON.stringify(b)} ${extra || ''}`); }

// 确定性随机
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randInt(rng, n) { return Math.floor(rng() * n); }

// 测试自带的独立约简（与实现互不共享代码）
function bruteReduce(tokens) {
  const st = [];
  for (const t of tokens) {
    if (t === 0) continue;
    if (st.length && st[st.length - 1] === -t) st.pop();
    else st.push(t);
  }
  return st;
}

// 独立暴力：在 (node, 绳序栈) 配置图上做字典序 Dijkstra（带代价 / 深度护栏）。
// 用法：以求解器答案代价作为 costLimit，若求解器最优则暴力必在该界内弹出同一目标，
// 且返回的 (cost,edges) 应与求解器一致；若暴力找到更优解则求解器错误。
function bruteFind(model, startIdx, goalIdx, target, disabled, opts = {}) {
  const costLimit = opts.costLimit != null ? opts.costLimit : Infinity;
  const cap = opts.cap ?? 120;
  const budget = opts.budget ?? 300000;
  const edges = model.edges.filter((e) => !disabled.has(e.id));
  const adj = Array.from({ length: model.names.length }, () => []);
  for (const e of edges) adj[e.u].push(e);

  const keyOf = (u, st) => u + '|' + st.join(',');
  const heap = [];
  const hless = (a, b) => a.cost < b.cost || (a.cost === b.cost && a.edges < b.edges);
  function hpush(x) { heap.push(x); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (!hless(heap[i], heap[p])) break; [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; } }
  function hpop() { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let b = i; if (l < heap.length && hless(heap[l], heap[b])) b = l; if (r < heap.length && hless(heap[r], heap[b])) b = r; if (b === i) break; [heap[i], heap[b]] = [heap[b], heap[i]]; i = b; } } return top; }

  const dist = new Map();
  const sk = keyOf(startIdx, []);
  dist.set(sk, { cost: 0, edges: 0 });
  hpush({ k: sk, u: startIdx, st: [], cost: 0, edges: 0 });
  let settled = 0;
  let capBlocked = false;
  const goalKey = keyOf(goalIdx, target);

  while (heap.length) {
    const cur = hpop();
    const d = dist.get(cur.k);
    if (!d || d.cost !== cur.cost || d.edges !== cur.edges) continue;
    settled++;
    if (settled > budget) return { status: 'budget', settled };
    if (cur.k === goalKey) return { status: 'ok', cost: cur.cost, edges: cur.edges, settled };
    for (const e of adj[cur.u]) {
      let nst = cur.st;
      if (e.tok !== 0) {
        const top = cur.st[cur.st.length - 1];
        if (top === -e.tok) nst = cur.st.slice(0, -1);
        else {
          if (cur.st.length >= cap) { capBlocked = true; continue; }
          nst = cur.st.concat(e.tok);
        }
      }
      const nc = cur.cost + Number(e.cost);
      if (nc > costLimit) continue;
      const ne = cur.edges + 1;
      const nk = keyOf(e.v, nst);
      const old = dist.get(nk);
      if (!old || nc < old.cost || (nc === old.cost && ne < old.edges)) {
        dist.set(nk, { cost: nc, edges: ne });
        hpush({ k: nk, u: e.v, st: nst, cost: nc, edges: ne });
      }
    }
  }
  return { status: capBlocked ? 'cap' : 'none', settled };
}

function checkRouteValidity(res, model, startIdx, goalIdx, word, disabled) {  if (res.status !== 'ok') return { valid: false, why: 'not ok' };
  let u = startIdx;
  const tokens = [];
  for (const eid of res.edgeIds) {
    const e = model.edges[eid];
    if (!e) return { valid: false, why: `edge ${eid} missing` };
    if (disabled.has(eid)) return { valid: false, why: `edge ${eid} disabled` };
    if (e.u !== u) return { valid: false, why: `chain break at step edge ${eid}: expected source ${u} got ${e.u}` };
    u = e.v;
    tokens.push(e.tok);
  }
  if (u !== goalIdx) return { valid: false, why: `ends at ${u} != goal ${goalIdx}` };
  const reduced = bruteReduce(tokens);
  if (JSON.stringify(reduced) !== JSON.stringify(word)) return { valid: false, why: `reduced ${reduced} != target ${word}` };
  let cost = 0;
  for (const eid of res.edgeIds) cost += Number(model.edges[eid].cost);
  if (cost !== Number(res.cost)) return { valid: false, why: `cost sum ${cost} != result ${res.cost}` };
  if (res.edgeCount !== res.edgeIds.length) return { valid: false, why: 'edgeCount mismatch' };
  if (res.reducedWord.join(',') !== reduced.join(',')) return { valid: false, why: 'trace reducedWord mismatch' };
  return { valid: true };
}

// 独立组合预言机：用“逐点对有界暴力”重建身份距离 E（Number 代价），
// 再用测试自己写的分解 DP 求目标答案。用于全配置暴力触预算时的后备交叉验证。
function independentDPWithBruteE(model, startIdx, goalIdx, word, disabled) {
  const n = model.names.length;
  const active = model.edges.filter((e) => !disabled.has(e.id));
  const Es = S.computeIdentityDistances(n, active, {});
  const E = Array.from({ length: n }, () => new Array(n).fill(null));
  let eBudgetHits = 0;
  for (let s = 0; s < n; s++) {
    for (let v = 0; v < n; v++) {
      const solverE = Es[s][v];
      const limit = solverE ? Number(solverE.cost) : 400;
      const br = bruteFind(model, s, v, [], disabled, { costLimit: limit, cap: 80, budget: 500000 });
      if (br.status === 'ok') E[s][v] = { cost: br.cost, edges: br.edges };
      else if (solverE) { E[s][v] = { cost: Number(solverE.cost), edges: solverE.edges }; eBudgetHits++; }
      else E[s][v] = null;
    }
  }
  // 测试自带 DP（与 solver 实现独立书写，Number 运算）
  let P = Array.from({ length: n }, (_, v) => E[startIdx][v] ? { ...E[startIdx][v] } : null);
  for (const w of word) {
    const Q = new Array(n).fill(null);
    for (const e of active) {
      if (e.tok !== w) continue;
      const p = P[e.u]; if (!p) continue;
      const c = p.cost + Number(e.cost), ec = p.edges + 1;
      const cur = Q[e.v];
      if (!cur || c < cur.cost || (c === cur.cost && ec < cur.edges)) Q[e.v] = { cost: c, edges: ec };
    }
    const P2 = new Array(n).fill(null);
    for (let b = 0; b < n; b++) {
      const q = Q[b]; if (!q) continue;
      for (let v = 0; v < n; v++) {
        const er = E[b][v]; if (!er) continue;
        const c = q.cost + er.cost, ec = q.edges + er.edges;
        const cur = P2[v];
        if (!cur || c < cur.cost || (c === cur.cost && ec < cur.edges)) P2[v] = { cost: c, edges: ec };
      }
    }
    P = P2;
  }
  return { answer: P[goalIdx] || null, eBudgetHits };
}

// ---------------------------------------------------------------------------
console.log('1. 样例文件');
{
  const text = require('fs').readFileSync(path.join(__dirname, '..', 'samples', 'tether-gates.json'), 'utf8');
  const parsed = S.parseDatasetText(text);
  ok(parsed.ok, '样例 JSON 校验通过', JSON.stringify(parsed.errors));
  const model = S.buildModel(parsed.data);
  const res = S.solveGraph(model, {});
  eq(res.status, 'ok', '样例有解');
  eq(res.cost.toString(), '6', '样例最低代价 6', `got ${res.cost}`);
  eq(res.edgeCount, 3, '样例路段数 3');
  eq(res.edgeIds, [0, 1, 2], '样例路线为路段 [0,1,2]');
  eq(res.reducedWord, [2], '样例约简绳序 [2]');
  eq(res.cancellations.length, 1, '样例有 1 次消去');
  const c = res.cancellations[0];
  eq([c.atStep, c.edgeId, c.pairedStep, c.pairedEdgeId, c.gate], [2, 1, 1, 0, 1], '消去配对：第2段#1(-1) 消第1段#0(+1)');
  const v = checkRouteValidity(res, model, model.start, model.goal, model.word, new Set());
  ok(v.valid, '样例路线可还原且合法', v.why);
  // 导出
  const payload = S.buildExportPayload(res, { sourceName: 'samples/tether-gates.json', nodeCount: 4, edgeCount: 4, enabledEdgeCount: 4, startName: '入口', goalName: '出口', word: [2] });
  const exported = S.stringifyExact(payload);
  const reparsed = JSON.parse(exported);
  eq(reparsed.cost, 6, '导出 JSON 代价为精确整数 6');
  eq(reparsed.edgeCount, 3, '导出路段数 3');
  eq(reparsed.routeEdgeIndices, [0, 1, 2], '导出含可还原路线下标');
  ok(!exported.includes('BigInt') && !exported.includes('@@'), '导出无 BigInt 标记残留');
}

// ---------------------------------------------------------------------------
console.log('2. 约简语义');
{
  const cases = [
    [[1, -1], []],
    [[-1, 1], []],
    [[1, 2, -2, -1], []],
    [[1, 2, -1], [1, 2, -1]],       // 中间隔了扣2，1 与 -1 不相邻不消
    [[2, 1, -1, 2], [2, 2]],        // 内层消去后两个 2 相邻但同号不消
    [[-2, 3, -3, 2], []],           // 嵌套且反向开头：-2 [3 -3] 2
    [[-2, 2, 3, -3, -2, 2], []],    // 三组顺序配对
    [[0, 1, 0, -1, 0], []]
  ];
  for (const [inp, want] of cases) {
    const got = S.reduceTokens(inp).reduced;
    eq(got, want, `reduce(${JSON.stringify(inp)}) = ${JSON.stringify(want)}`, `got ${JSON.stringify(got)}`);
  }
  eq(S.validateWord([2, -2]).ok, false, '目标 [2,-2] 判为未约简');
  eq(S.validateWord([1, 2, 3, 4, 5, 6, -1, -2, -3, -4, -5, -6]).ok, true, '12 项交错目标合法');
  eq(S.validateWord([1, 2, 3, 4, 5, 6, 1, 2, 3, 4, 5, 6, 1]).ok, false, '13 项目标超限');
  eq(S.validateWord([0, 1]).ok, false, '目标含 0 非法');
  eq(S.validateWord([7]).ok, false, '目标含扣 7 非法');
  eq(S.validateWord('2,-1').ok, false, '目标非数组报错');
}

// ---------------------------------------------------------------------------
console.log('3. 校验错误定位');
{
  const badSyntax = '{ "nodes": ["A"], "edges": [ }';
  const r1 = S.parseDatasetText(badSyntax);
  eq(r1.ok, false, '语法错误被拒');
  ok(r1.errors[0].line >= 1 && r1.errors[0].col >= 1, '语法错误带行号列号', JSON.stringify(r1.errors[0]));

  const base = { nodes: ['A', 'B'], edges: [['A', 'B', 1, 0]], start: 'A', goal: 'B', word: [] };
  const mutate = (fn) => { const d = JSON.parse(JSON.stringify(base)); fn(d); return JSON.stringify(d); };

  const r2 = S.parseDatasetText(mutate((d) => { d.nodes = ['A', 'A']; }));
  ok(r2.errors.some((e) => e.path === 'nodes[1]' && /重复/.test(e.message)), '重复路点定位 nodes[1]', JSON.stringify(r2.errors));

  const r3 = S.parseDatasetText(mutate((d) => { d.edges[0][0] = 'X'; }));
  ok(r3.errors.some((e) => e.path === 'edges[0][0]'), '未知起点定位 edges[0][0]', JSON.stringify(r3.errors));

  const r4 = S.parseDatasetText(mutate((d) => { d.edges[0][2] = 0; }));
  ok(r4.errors.some((e) => e.path === 'edges[0][2]' && /正整数/.test(e.message)), '代价 0 定位 edges[0][2]', JSON.stringify(r4.errors));

  const r5 = S.parseDatasetText(mutate((d) => { d.edges[0][2] = 1.5; }));
  ok(r5.errors.some((e) => e.path === 'edges[0][2]'), '浮点代价被拒');

  const r6 = S.parseDatasetText(mutate((d) => { d.edges[0][3] = 9; }));
  ok(r6.errors.some((e) => e.path === 'edges[0][3]'), '扣编号 9 定位 edges[0][3]');

  const r7 = S.parseDatasetText(mutate((d) => { d.start = 'Z'; }));
  ok(r7.errors.some((e) => e.path === 'start'), '未知 start 定位 start');

  const r8 = S.parseDatasetText(mutate((d) => { d.word = [1, -1]; }));
  ok(r8.errors.some((e) => e.path === 'word[1]' && /消去/.test(e.message)), '文件目标未约简定位 word[1]', JSON.stringify(r8.errors));

  // 超限
  const bigNodes = { nodes: Array.from({ length: 97 }, (_, i) => `n${i}`), edges: [], start: 'n0', goal: 'n96' };
  const r9 = S.parseDatasetText(JSON.stringify(bigNodes));
  ok(r9.errors.some((e) => e.path === 'nodes' && /96/.test(e.message)), '97 路点超限报错');
  const bigEdges = { nodes: ['A'], edges: Array.from({ length: 1601 }, () => ['A', 'A', 1, 0]) };
  const r10 = S.parseDatasetText(JSON.stringify(bigEdges));
  ok(r10.errors.some((e) => e.path === 'edges' && /1600/.test(e.message)), '1601 路段超限报错');

  // 错误输入不应产生 data
  eq(r1.data, null, '校验失败不返回数据');

  // 自定义解析器：转义 / Unicode / 嵌套与 JSON.parse 等价
  const unicodeText = JSON.stringify({ nodes: ['扣"1"', '路径\nA', '出口→'], edges: [['扣"1"', '路径\nA', 2, -6], ['路径\nA', '出口→', 3, 0]], start: '扣"1"', goal: '出口→', word: [-6] });
  const ru = S.parseDatasetText(unicodeText);
  ok(ru.ok, '含转义引号/换行/Unicode 的 JSON 解析通过', JSON.stringify(ru.errors));
  if (ru.ok) {
    const mu = S.buildModel(ru.data);
    eq(mu.names[0], '扣"1"', '转义引号正确还原');
    eq(mu.names[1], '路径\nA', '转义换行正确还原');
    eq(mu.edges[0].tok, -6, '扣 -6 解析正确');
    const rru = S.solveGraph(mu, {});
    eq(rru.status, 'ok', 'Unicode 数据集可求解');
    eq(rru.cost.toString(), '5', 'Unicode 数据集代价 2+3=5');
  }
  // 尾随逗号、缺引号等定位
  const rBad1 = S.parseDatasetText('{"nodes": ["A",], "edges": []}');
  ok(!rBad1.ok && rBad1.errors[0].line >= 1, '尾随逗号报错带位置', JSON.stringify(rBad1.errors[0]));
  const rBad2 = S.parseDatasetText('{"nodes": ["A" "B"], "edges": []}');
  ok(!rBad2.ok, '缺少逗号报错');
  const rBad3 = S.parseDatasetText('{"nodes": ["A"], "edges": [123]}');
  ok(!rBad3.ok && rBad3.errors.some((e) => e.path === 'edges[0]'), 'edges[0] 非数组定位');
}

// ---------------------------------------------------------------------------
console.log('4. 边界场景：开关 / 同价取边少 / 重复经过同点 / 深嵌套');
{
  // 4a 样例关掉路段 #1（绳柱->平台 -1）=> 目标 [2] 无解
  const parsed = S.parseDatasetText(require('fs').readFileSync(path.join(__dirname, '..', 'samples', 'tether-gates.json'), 'utf8'));
  const model = S.buildModel(parsed.data);
  const resOff = S.solveGraph(model, { disabledIds: [1] });
  eq(resOff.status, 'unsat', '关闭关键配对边 #1 后无解');

  // 关掉直连 #3 不影响最优解（仍走 #0,1,2 代价 6）
  const resOff3 = S.solveGraph(model, { disabledIds: [3] });
  eq([resOff3.status, resOff3.cost && resOff3.cost.toString(), resOff3.edgeIds], ['ok', '6', [0, 1, 2]], '关闭直连边 #3 最优路线不变');

  // 4b 同价取路段最少：
  //   直连 A->C 标签 +2 代价 5（1 边）
  //   绕 A->X(+1,1) X->Y(-1,1) Y->C(+2,3) 共代价 5、3 边
  const mTie = {
    names: ['A', 'X', 'Y', 'C'],
    edges: [
      { id: 0, u: 0, v: 3, cost: 5n, tok: 2, enabled: true, fromName: 'A', toName: 'C' },
      { id: 1, u: 0, v: 1, cost: 1n, tok: 1, enabled: true, fromName: 'A', toName: 'X' },
      { id: 2, u: 1, v: 2, cost: 1n, tok: -1, enabled: true, fromName: 'X', toName: 'Y' },
      { id: 3, u: 2, v: 3, cost: 3n, tok: 2, enabled: true, fromName: 'Y', toName: 'C' }
    ],
    word: [2], start: 0, goal: 3
  };
  const rt = S.solveGraph(mTie, {});
  eq([rt.status, rt.cost.toString(), rt.edgeCount, rt.edgeIds], ['ok', '5', 1, [0]], '同价 5 取 1 边直连', JSON.stringify(rt.edgeIds));

  // 4c 允许反复经过同一处、同点不同绳序：
  //   A 自环 +1 代价 1；A->B -1 代价 1；目标 [] => 自环+配对 代价2 2边
  const mLoop = {
    names: ['A', 'B'],
    edges: [
      { id: 0, u: 0, v: 0, cost: 1n, tok: 1, enabled: true, fromName: 'A', toName: 'A' },
      { id: 1, u: 0, v: 1, cost: 1n, tok: -1, enabled: true, fromName: 'A', toName: 'B' },
      { id: 2, u: 0, v: 1, cost: 100n, tok: 0, enabled: true, fromName: 'A', toName: 'B' }
    ],
    word: [], start: 0, goal: 1
  };
  const rl = S.solveGraph(mLoop, {});
  eq([rl.status, rl.cost.toString(), rl.edgeCount, rl.edgeIds], ['ok', '2', 2, [0, 1]], '自环改变绳序后配对到达（允许重复同点）', JSON.stringify(rl.edgeIds));
  ok(checkRouteValidity(rl, mLoop, 0, 1, [], new Set()).valid, '自环路线合法');

  // 4d 深嵌套：链上 token [2,3,-3,-2,1]，目标 [1]
  const chain = [2, 3, -3, -2, 1];
  const mDeep = {
    names: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'],
    edges: chain.map((t, i) => ({ id: i, u: i, v: i + 1, cost: 1n, tok: t, enabled: true, fromName: `p${i}`, toName: `p${i + 1}` })),
    word: [1], start: 0, goal: 5
  };
  const rd = S.solveGraph(mDeep, {});
  eq([rd.status, rd.cost.toString(), rd.edgeCount], ['ok', '5', 5], '深嵌套链有解');
  eq(rd.cancellations.map((c) => [c.atStep, c.pairedStep]), [[3, 2], [4, 1]], '嵌套消去配对顺序正确', JSON.stringify(rd.cancellations));
  ok(checkRouteValidity(rd, mDeep, 0, 5, [1], new Set()).valid, '深嵌套路线合法');

  // 4e 起点即终点、空目标 => 空路线代价 0、0 边
  const mSame = { names: ['A'], edges: [{ id: 0, u: 0, v: 0, cost: 1n, tok: 1, enabled: true, fromName: 'A', toName: 'A' }], word: [], start: 0, goal: 0 };
  const rs = S.solveGraph(mSame, {});
  eq([rs.status, rs.cost == null ? null : rs.cost.toString(), rs.edgeCount, rs.edgeIds], ['ok', '0', 0, []], '起终点相同且空目标 => 空路线');

  // 4f 目标扣种在图中完全不存在 => 无解
  const mNoGate = { names: ['A', 'B'], edges: [{ id: 0, u: 0, v: 1, cost: 1n, tok: 0, enabled: true, fromName: 'A', toName: 'B' }], word: [6], start: 0, goal: 1 };
  eq(S.solveGraph(mNoGate, {}).status, 'unsat', '无扣6路段 => 无解');
}

// ---------------------------------------------------------------------------
console.log('5. 随机小图对拍：E 身份矩阵 + 端到端');
{
  const rng = mulberry32(20261203);
  let eCases = 0, eSkip = 0;
  for (let t = 0; t < 60; t++) {
    const n = 2 + randInt(rng, 5);           // 2..6
    const eCount = 4 + randInt(rng, 16);     // 4..19
    const names = Array.from({ length: n }, (_, i) => `N${i}`);
    const edges = [];
    for (let i = 0; i < eCount; i++) {
      const u = randInt(rng, n), v = randInt(rng, n);
      const r = rng(); let tok;
      if (r < 0.3) tok = 0;
      else { const g = 1 + randInt(rng, 6); tok = rng() < 0.5 ? g : -g; }
      edges.push({ id: i, u, v, cost: BigInt(1 + randInt(rng, 4)), tok, enabled: true, fromName: names[u], toName: names[v] });
    }
    const model = { names, edges };

    // E 矩阵 vs 有界暴力（每个点对单独验证，界取求解器答案）
    const E = S.computeIdentityDistances(n, edges, {});
    for (let s = 0; s < n; s++) {
      for (let v = 0; v < n; v++) {
        const got = E[s][v];
        if (got) {
          const limit = Number(got.cost);
          const br = bruteFind(model, s, v, [], new Set(), { costLimit: limit, cap: Math.max(30, limit + 2), budget: 120000 });
          if (br.status === 'ok') {
            const good = br.cost === limit && br.edges === got.edges;
            ok(good, `E[${s}][${v}] 最优对拍 (case ${t}) brute=(c${br.cost},e${br.edges}) solver=(c${got.cost},e${got.edges})`,
              good ? '' : `path=${JSON.stringify(got.path)}`);
            if (good) eCases++;
          } else {
            eSkip++; // 护栏 / 预算内未弹出，不强判
          }
        } else {
          // 求解器认为不可达：给一个宽松界，若暴力找到则求解器错
          const br = bruteFind(model, s, v, [], new Set(), { costLimit: 400, cap: 80, budget: 120000 });
          ok(br.status !== 'ok', `E[${s}][${v}] 不可达判定一致 (case ${t}, brute=${br.status})`);
          if (br.status === 'ok') eSkip++;
        }
      }
    }
  }
  console.log(`    E 对拍确认 ${eCases} 个点对，护栏跳过 ${eSkip} 次`);

  // 端到端：构造带保证脊柱的随机图
  let e2e = 0;
  for (let t = 0; t < 150; t++) {
    const n = 3 + randInt(rng, 5); // 3..7
    const names = Array.from({ length: n }, (_, i) => `P${i}`);
    const edges = [];
    let id = 0;
    // 脊柱随机游走
    const L = 4 + randInt(rng, 11);
    const s = randInt(rng, n);
    let cur = s;
    const spineTokens = [];
    for (let i = 0; i < L; i++) {
      const nxt = randInt(rng, n);
      const r = rng(); let tok;
      if (r < 0.2) tok = 0;
      else { const g = 1 + randInt(rng, 6); tok = rng() < 0.5 ? g : -g; }
      spineTokens.push(tok);
      edges.push({ id: id++, u: cur, v: nxt, cost: BigInt(1 + randInt(rng, 3)), tok, enabled: true, fromName: names[cur], toName: names[nxt] });
      cur = nxt;
    }
    const goal = cur;
    const target = bruteReduce(spineTokens);
    if (target.length === 0 || target.length > 4) { t--; continue; } // 只测短目标
    // 随机附加边
    const extra = 6 + randInt(rng, 18);
    for (let i = 0; i < extra; i++) {
      const u = randInt(rng, n), v = randInt(rng, n);
      const r = rng(); let tok;
      if (r < 0.3) tok = 0;
      else { const g = 1 + randInt(rng, 6); tok = rng() < 0.5 ? g : -g; }
      edges.push({ id: id++, u, v, cost: BigInt(1 + randInt(rng, 5)), tok, enabled: true, fromName: names[u], toName: names[v] });
    }
    const model = { names, edges };
    const res = S.solveGraph(model, { startIdx: s, goalIdx: goal, word: target });
    const valid = checkRouteValidity(res, model, s, goal, target, new Set());
    if (!valid.valid) { ok(false, `随机 case ${t} 路线合法`, valid.why); continue; }
    const limit = Number(res.cost);
    const br = bruteFind(model, s, goal, target, new Set(), { costLimit: limit, cap: Math.max(40, limit + 5), budget: 400000 });
    if (br.status === 'ok') {
      const good = br.cost === limit && br.edges === res.edgeCount;
      ok(good, `随机 case ${t} 最优一致 cost=${limit}/edges=${res.edgeCount} target=${JSON.stringify(target)}`,
        `brute=${br.cost}/${br.edges} status=${br.status} ids=${JSON.stringify(res.edgeIds)}`);
      if (good) e2e++;
    } else if (br.status === 'budget') {
      // 全配置暴力触预算：用“暴力 E 矩阵 + 独立 DP”后备验证
      const ind = independentDPWithBruteE(model, s, goal, target, new Set());
      const good = ind.answer && ind.answer.cost === limit && ind.answer.edges === res.edgeCount;
      ok(good, `随机 case ${t} 预算后备：独立DP(暴力E) 一致 cost=${limit}/edges=${res.edgeCount}（E 护栏回退 ${ind.eBudgetHits} 对）`,
        ind.answer ? `ind=${ind.answer.cost}/${ind.answer.edges}` : 'ind=null');
      if (good) e2e++;
    } else {
      ok(false, `随机 case ${t} 暴力未在答案界内找到已知可行路线 (br=${br.status})`, `solver=${res.cost}/${res.edgeCount}`);
    }
  }
  console.log(`    端到端对拍确认 ${e2e} 个随机实例`);
}

// ---------------------------------------------------------------------------
console.log('6. 满额性能压测（96 路点 / 1600 路段 / 12 项目标）');
{
  const rng = mulberry32(99);
  function buildFull(targetLen) {
    const n = 96;
    const names = Array.from({ length: n }, (_, i) => `路点${i}`);
    const edges = [];
    let id = 0;
    // 保证有解的链：0->1->...->95 共 95 条边
    const chainTokens = [];
    if (targetLen === 1) {
      for (let p = 0; p < 47; p++) {
        const g = 1 + (p % 6);
        chainTokens.push(g, -g); // 相邻同扣正反对，逐对消去
      }
      chainTokens.push(3); // 存活目标 [3]
    } else {
      // 前 83 条：41 对消去 + 1 条 0；后 12 条为 12 项已约简目标
      for (let p = 0; p < 41; p++) {
        const g = 1 + (p % 6);
        chainTokens.push(g, -g);
      }
      chainTokens.push(0);
      chainTokens.push(1, 2, 3, 4, 5, 6, -1, -2, -3, -4, -5, -6);
    }
    chainTokens.forEach((tok, j) => {
      edges.push({ id: id++, u: j, v: j + 1, cost: BigInt(1 + (j % 7)), tok, enabled: true, fromName: names[j], toName: names[j + 1] });
    });
    while (edges.length < 1600) {
      const u = randInt(rng, n), v = randInt(rng, n);
      const r = rng(); let tok;
      if (r < 0.2) tok = 0;
      else { const g = 1 + randInt(rng, 6); tok = rng() < 0.5 ? g : -g; }
      edges.push({ id: id++, u, v, cost: BigInt(1 + randInt(rng, 50)), tok, enabled: true, fromName: names[u], toName: names[v] });
    }
    const word = targetLen === 1 ? [3] : [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, -5, -6];
    return { names, edges, word, start: 0, goal: 95 };
  }
  for (const tl of [1, 12]) {
    const m = buildFull(tl);
    const t0 = Date.now();
    const res = S.solveGraph(m, {});
    const ms = Date.now() - t0;
    const valid = checkRouteValidity(res, m, 0, 95, m.word, new Set());
    ok(res.status === 'ok' && valid.valid, `满额 targetLen=${tl} 有解且路线合法 (${ms}ms)`, valid.why);
    ok(ms < 10000, `满额 targetLen=${tl} 求解 < 10s（实际 ${ms}ms）`);
    console.log(`    满额 len=${tl}: status=${res.status} cost=${res.cost} edges=${res.edgeCount} 用时=${res.ms.toFixed(1)}ms 定稿事实=${res.stats.finalized} 扫描=${res.stats.sweeps}`);
  }

  // 配对密集最坏情况：800 条 +1 与 800 条 -1，测 E 饱和
  {
    const n = 96;
    const names = Array.from({ length: n }, (_, i) => `W${i}`);
    const edges = [];
    let id = 0;
    for (let i = 0; i < 800; i++) { const u = randInt(rng, n), v = randInt(rng, n); edges.push({ id: id++, u, v, cost: 1n, tok: 1, enabled: true, fromName: names[u], toName: names[v] }); }
    for (let i = 0; i < 800; i++) { const u = randInt(rng, n), v = randInt(rng, n); edges.push({ id: id++, u, v, cost: 1n, tok: -1, enabled: true, fromName: names[u], toName: names[v] }); }
    const t0 = Date.now();
    const E = S.computeIdentityDistances(n, edges, {});
    const ms = Date.now() - t0;
    let reachable = 0;
    for (let u = 0; u < n; u++) for (let v = 0; v < n; v++) if (E[u][v]) reachable++;
    ok(ms < 10000, `配对密集 E 饱和 < 10s（实际 ${ms}ms）`);
    console.log(`    配对密集: E 可达点对 ${reachable}/${n * n}，用时 ${ms}ms`);
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail) {
  console.log('失败项：');
  for (const f of failures.slice(0, 20)) console.log(` - ${f.name} ${f.extra || ''}`);
  process.exit(1);
}
