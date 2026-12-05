/*
 * verify.cjs — 核心引擎正确性对拍 + 验收场景 + 满额性能（纯 Node，零依赖）
 * 运行：node test/verify.cjs
 *
 * 内容：
 *  1. 样例 tutorial-route.json 的初始 / 开 5 号通道 / 再关闭
 *  2. 验收点 1：同一对节点多条独立平行通道，逐条开关
 *  3. 验收点 2：多出生点、互通区、隔绝节点、后加边变可绕过
 *  4. 验收点 3：出生点 / 目标点计入经过；零边路线证据
 *  5. 验收点 4：字典序通道序列 tie-break（期望 [3, 11]）与导出一致
 *  6. 随机小图与独立暴力 oracle 对拍（状态 + 最短绕路序列）
 *  7. 验收点 5：40k 节点 / 120k 通道 / 20k 规则满额，切换捷径 < 8s
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const E = require(path.join(__dirname, '..', 'js', 'engine.js'));
const { buildStressData } = require(path.join(__dirname, '..', 'tools', 'stress-gen.cjs'));

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; failures.push({ name, extra }); console.log('  ✗ ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}
function eq(a, b, name, extra) {
  const same = JSON.stringify(a) === JSON.stringify(b);
  ok(same, name, same ? undefined : { got: a, want: b, extra: extra });
}

/* ---------- 独立暴力 oracle（不共享引擎代码） ---------- */

function enabledEdges(model) {
  return model.edges.filter((e) => e.on !== false);
}

/** 从出生点集合出发的可达性（返回到达集合）；blockNode 存在时删除该点，sources 也排除它。 */
function bruteReach(model, targetId, blockId) {
  const idx = model.nodeIndex;
  const n = model.nodeIds.length;
  const adj = Array.from({ length: n }, () => []);
  for (const e of enabledEdges(model)) {
    if (blockId !== undefined && (e.from === blockId || e.to === blockId)) continue;
    adj[idx.get(e.from)].push(e);
  }
  const blockedIdx = blockId !== undefined ? idx.get(blockId) : -1;
  const seen = new Uint8Array(n);
  const q = [];
  for (const s of model.spawnIds) {
    const si = idx.get(s);
    if (si === blockedIdx) continue; // 出生点即教学点：出生即经过，不能作绕路起点
    if (!seen[si]) { seen[si] = 1; q.push(si); }
  }
  let head = 0;
  while (head < q.length) {
    const u = q[head++];
    for (const e of adj[u]) {
      const v = idx.get(e.to);
      if (v === blockedIdx || seen[v]) continue;
      seen[v] = 1; q.push(v);
    }
  }
  return seen[idx.get(targetId)] === 1;
}

function bruteStatus(model, check) {
  if (!bruteReach(model, check.target)) return E.STATUS.UNREACHABLE;
  if (bruteReach(model, check.target, check.need)) return E.STATUS.BYPASS;
  return E.STATUS.MANDATORY;
}

/** 枚举所有“最短且避开 need”的路线，返回字典序最小通道 id 序列（独立实现）。 */
function bruteBestRoute(model, check) {
  const idx = model.nodeIndex;
  const n = model.nodeIds.length;
  const needIdx = idx.get(check.need);
  const tIdx = idx.get(check.target);
  if (check.need === check.target) return null;
  const adj = Array.from({ length: n }, () => []);
  for (const e of enabledEdges(model)) {
    if (e.from === check.need || e.to === check.need) continue;
    adj[idx.get(e.from)].push(e);
  }
  // 最短跳数（多源，排除 need 作为起点）
  const dist = new Int32Array(n).fill(-1);
  const q = [];
  for (const s of model.spawnIds) {
    const si = idx.get(s);
    if (si === needIdx || dist[si] !== -1) continue;
    dist[si] = 0; q.push(si);
  }
  let head = 0;
  while (head < q.length) {
    const u = q[head++];
    for (const e of adj[u]) {
      const v = idx.get(e.to);
      if (v === needIdx || dist[v] !== -1) continue;
      dist[v] = dist[u] + 1; q.push(v);
    }
  }
  if (dist[tIdx] === -1) return null;
  const k = dist[tIdx];
  let best = null;
  const pathEdges = [];
  const pathNodes = [];
  function dfs(u, d) {
    if (d === k) {
      if (u !== tIdx) return;
      const seq = pathEdges.map((e) => e.id);
      if (!best || seqCompare(seq, best) < 0) best = seq.slice();
      return;
    }
    for (const e of adj[u]) {
      const v = idx.get(e.to);
      if (v === needIdx) continue;
      if (dist[v] !== d + 1) continue; // 只走最短路分层
      pathEdges.push(e); pathNodes.push(v);
      dfs(v, d + 1);
      pathEdges.pop(); pathNodes.pop();
    }
  }
  for (const s of model.spawnIds) {
    const si = idx.get(s);
    if (si === needIdx || dist[si] !== 0) continue;
    pathNodes.length = 0; pathNodes.push(si);
    dfs(si, 0);
  }
  return best ? { edgeIds: best, length: best.length } : null;
}

function seqCompare(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

function loadSample() {
  const text = fs.readFileSync(path.join(__dirname, '..', 'samples', 'tutorial-route.json'), 'utf8');
  const parsed = E.parseJSONText(text);
  assert.ok(!parsed.error, 'sample JSON 解析失败: ' + parsed.error);
  const r = E.parseModel(parsed.raw);
  assert.strictEqual(r.errors.length, 0, 'sample 规范化错误: ' + JSON.stringify(r.errors));
  return r.model;
}

/* ================= 1. 样例 ================= */
console.log('\n[1] samples/tutorial-route.json');
{
  const model = loadSample();
  eq(model.nodeIds, [0, 1, 2, 3, 4, 5], '样例节点');
  eq(model.spawnIds, [0], '样例出生点');
  let a = E.analyze(model);
  eq(a.rows.map((r) => r.status), ['mandatory', 'unreachable'], '初始判定：规则1必经、规则2不可达');
  eq(a.counts, { unreachable: 1, bypass: 0, mandatory: 1 }, '初始计数');

  const e5 = model.edgeById.get(5);
  ok(e5.on === false, '5 号通道初始关闭');
  e5.on = true;
  a = E.analyze(model);
  eq(a.rows.map((r) => r.status), ['bypass', 'unreachable'], '打开 5 号后：规则1可绕过、规则2仍不可达');
  const route = E.findBypassRoute(model, a.rows[0]);
  ok(route.found, '绕路存在');
  eq(route.edgeIds, [4, 5], '绕路通道序列 [4,5]');
  eq(route.nodeIds, [0, 4, 3], '绕路节点序列 0->4->3');
  eq(route.length, 2, '绕路长度 2');

  e5.on = false;
  a = E.analyze(model);
  eq(a.rows[0].status, 'mandatory', '关闭 5 号后恢复必经');
  const routeNone = E.findBypassRoute(model, a.rows[0]);
  ok(!routeNone.found, '必经规则查不到绕路');
}

/* ================= 2. 验收点 1：平行通道逐条开关 ================= */
console.log('\n[2] 平行通道独立开关（验收点1）');
{
  const data = {
    nodes: [0, 1, 2, 3],
    spawns: [0],
    edges: [
      { id: 1, from: 0, to: 1, on: true },   // 教学路 0->1
      { id: 2, from: 1, to: 3, on: true },   // 教学路 1->3
      { id: 10, from: 0, to: 3, on: true },  // 平行直连第一条
      { id: 11, from: 0, to: 3, on: true }   // 平行直连第二条
    ],
    checks: [{ need: 1, target: 3 }]
  };
  const model = E.parseModel(data).model;
  const row = () => E.analyze(model).rows[0];

  eq(row().status, 'bypass', '两条平行边都在：可绕过');
  eq(E.findBypassRoute(model, row()).edgeIds, [10], '最短绕路取编号较小平行边 [10]');

  model.edgeById.get(10).on = false; // 只关第一条
  eq(row().status, 'bypass', '只关第一条平行边：仍可绕过');
  eq(E.findBypassRoute(model, row()).edgeIds, [11], '绕路改走 [11]');

  model.edgeById.get(11).on = false; // 再关第二条
  eq(row().status, 'mandatory', '两条平行边都关：变必经');
  const r = E.findBypassRoute(model, row());
  ok(!r.found, '必经时无绕路');

  model.edgeById.get(10).on = true; // 打开任一条即恢复
  eq(row().status, 'bypass', '重新打开第一条：恢复可绕过');
  eq(E.findBypassRoute(model, row()).edgeIds, [10], '绕路恢复 [10]');

  model.edgeById.get(10).on = false;
  model.edgeById.get(11).on = true;
  eq(row().status, 'bypass', '只开第二条：同样恢复可绕过');
  eq(E.findBypassRoute(model, row()).edgeIds, [11], '绕路为 [11]');
}

/* ================= 3. 验收点 2：多出生点 / 隔绝节点 / 加边 ================= */
console.log('\n[3] 多出生点与隔绝区（验收点2）');
{
  const base = {
    nodes: [0, 1, 2, 3, 4, 5, 6],
    spawns: [0, 4],
    edges: [
      { id: 1, from: 0, to: 1, on: true },
      { id: 2, from: 1, to: 2, on: true },
      { id: 3, from: 2, to: 1, on: true },   // 1 与 2 互通
      { id: 4, from: 2, to: 3, on: true },   // 2 -> 目标 3
      { id: 5, from: 5, to: 6, on: true },   // 与所有出生点隔绝的两个节点
      { id: 6, from: 6, to: 5, on: true }
    ],
    checks: [
      { need: 1, target: 3 },   // 教学点 1，目标 3 -> 必经
      { need: 5, target: 5 },   // 隔绝节点作为目标 -> 不可达
      { need: 6, target: 6 }    // 隔绝目标 -> 不可达
    ]
  };
  let model = E.parseModel(base).model;
  let a = E.analyze(model);
  eq(a.rows.map((r) => r.status), ['mandatory', 'unreachable', 'unreachable'], '初始：1->3 必经，隔绝目标不可达');

  // 从 4 加一条通往 2 的边（重新导入新数据）
  const added = JSON.parse(JSON.stringify(base));
  added.edges.push({ id: 7, from: 4, to: 2, on: true });
  model = E.parseModel(added).model;
  a = E.analyze(model);
  eq(a.rows[0].status, 'bypass', '新增 4->2 后：规则 1->3 变可绕过');
  const route = E.findBypassRoute(model, a.rows[0]);
  ok(route.found, '存在绕路');
  eq(route.edgeIds, [7, 4], '绕路序列 [7,4]（4->2->3，避开 1）');
  eq(route.nodeIds, [4, 2, 3], '绕路节点 [4,2,3]');
  eq(a.rows[1].status, 'unreachable', '隔绝目标仍不可达');
}

/* ================= 4. 验收点 3：首尾计入 + 零边路线 ================= */
console.log('\n[4] 出生点/目标点计入经过与零边路线（验收点3）');
{
  const data = {
    nodes: [0, 2],
    spawns: [0],
    edges: [{ id: 1, from: 0, to: 2, on: true }],
    checks: [
      { need: 0, target: 2 },  // 教学点是出生点
      { need: 2, target: 2 }   // 教学点是目标点
    ]
  };
  let model = E.parseModel(data).model;
  let a = E.analyze(model);
  eq(a.rows.map((r) => r.status), ['mandatory', 'mandatory'], '教学点为出生点/目标点均必经');

  // 把 2 也设为出生点：规则 need=0,target=2 可绕过，证据是只含节点 2 的零边路线
  const data2 = JSON.parse(JSON.stringify(data));
  data2.spawns = [0, 2];
  model = E.parseModel(data2).model;
  a = E.analyze(model);
  eq(a.rows[0].status, 'bypass', '2 成为出生点后 need=0 规则可绕过');
  const route = E.findBypassRoute(model, a.rows[0]);
  ok(route.found, '绕路存在');
  eq(route.length, 0, '最短路线为 0 条通道');
  eq(route.edgeIds, [], '通道编号序列为空 []');
  eq(route.nodeIds, [2], '路线只含节点 2');
  eq(a.rows[1].status, 'mandatory', 'need=target=2 仍必经');
}

/* ================= 5. 验收点 4：字典序 tie-break + 导出一致 ================= */
console.log('\n[5] 同长通道编号序列字典序最小（验收点4）');
{
  const data = {
    nodes: [1, 2, 6, 7, 8, 9],
    spawns: [1, 2],
    edges: [
      { id: 1, from: 1, to: 9, on: true },    // 教学路 1->9
      { id: 2, from: 9, to: 8, on: true },    // 教学路 9->8
      { id: 3, from: 2, to: 6, on: true },    // 绕路 B
      { id: 11, from: 6, to: 8, on: true },   // 绕路 B
      { id: 4, from: 1, to: 7, on: true },    // 绕路 C
      { id: 5, from: 7, to: 8, on: true }    // 绕路 C
    ],
    checks: [{ need: 9, target: 8 }]
  };
  const model = E.parseModel(data).model;
  const a = E.analyze(model);
  eq(a.rows[0].status, 'bypass', '规则可绕过');
  const route = E.findBypassRoute(model, a.rows[0]);
  eq(route.edgeIds, [3, 11], '字典序最小绕路证据为 [3,11]（而非 [4,5]）');
  eq(route.nodeIds, [2, 6, 8], '对应节点 2->6->8');

  // 导出一致性：CSV 与 JSON 中的状态、序列与页面判定（analysis）一致
  const cache = new Map([[0, route]]);
  const csv = E.buildCSV(model, a, cache);
  ok(csv.includes('可绕过'), 'CSV 含状态「可绕过」');
  ok(csv.split('\r\n')[1].includes('3 11'), 'CSV 含绕行序列 3 11');
  const json = JSON.parse(E.buildJSON(model, a, cache));
  eq(json.rules[0].statusLabel, '可绕过', 'JSON 导出状态一致');
  eq(json.rules[0].bypass.edgeIds, [3, 11], 'JSON 导出绕路序列一致');
  eq(json.counts, { unreachable: 0, bypass: 1, mandatory: 0 }, 'JSON 计数一致');

  // 无缓存时导出不包含路线但状态仍一致
  const csv2 = E.buildCSV(model, a, null);
  ok(csv2.split('\r\n')[1].split(',').slice(3, 5).join(',').includes('可绕过'), '无缓存 CSV 状态仍正确');
}

/* ================= 6. 随机对拍 ================= */
console.log('\n[6] 随机小图 vs 独立暴力 oracle（2000 组）');
{
  let seed = 20261206;
  function rnd() { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  function ri(n) { return Math.floor(rnd() * n); }

  let checked = 0;
  let routeChecked = 0;
  for (let iter = 0; iter < 2000; iter++) {
    const V = 1 + ri(10);
    const nodeIds = [];
    for (let i = 0; i < V; i++) nodeIds.push(100 + i); // 用大号编号，避免与 id 混淆
    const spawnCount = 1 + ri(3);
    const spawns = [];
    for (let i = 0; i < spawnCount; i++) { const s = nodeIds[ri(V)]; if (!spawns.includes(s)) spawns.push(s); }
    const edgeCount = ri(22);
    const edges = [];
    let eid = 1;
    for (let i = 0; i < edgeCount; i++) {
      // 30% 概率制造平行通道 / 自环
      const u = nodeIds[ri(V)];
      const v = nodeIds[ri(V)];
      const on = rnd() > 0.2;
      edges.push({ id: eid++, from: u, to: v, on });
    }
    const checkCount = 1 + ri(5);
    const checks = [];
    for (let i = 0; i < checkCount; i++) {
      checks.push({ need: nodeIds[ri(V)], target: nodeIds[ri(V)] });
    }
    const model = E.parseModel({ nodes: nodeIds, spawns, edges, checks }).model;
    if (!model || E.parseModel({ nodes: nodeIds, spawns, edges, checks }).errors.length) continue;

    const a = E.analyze(model);
    for (let ci = 0; ci < checks.length; ci++) {
      const c = checks[ci];
      const got = a.rows[ci].status;
      const want = bruteStatus(model, c);
      checked++;
      if (got !== want) {
        ok(false, '随机状态一致 iter=' + iter + ' check=' + ci, { got, want, data: { nodeIds, spawns, edges, checks }, c });
        if (failures.length > 3) process.exit(1);
        continue;
      }
      if (got === E.STATUS.BYPASS) {
        const gotRoute = E.findBypassRoute(model, a.rows[ci]);
        const wantRoute = bruteBestRoute(model, c);
        routeChecked++;
        if (!gotRoute.found || !wantRoute || JSON.stringify(gotRoute.edgeIds) !== JSON.stringify(wantRoute.edgeIds)) {
          ok(false, '随机绕路序列一致 iter=' + iter + ' check=' + ci, {
            got: gotRoute && gotRoute.edgeIds, want: wantRoute && wantRoute.edgeIds,
            data: { nodeIds, spawns, edges, checks }, c
          });
          if (failures.length > 3) process.exit(1);
        }
      }
    }
  }
  ok(checked > 0, '共对拍 ' + checked + ' 条规则状态');
  ok(routeChecked > 0, '共对拍 ' + routeChecked + ' 条绕路序列');
  ok(fail === 0, '随机对拍全部通过（失败 ' + fail + '）');
}

/* ================= 7. 满额性能（验收点 5） ================= */
console.log('\n[7] 满额 180000 条性能（验收点5）');
{
  const data = buildStressData();
  eq(data.meta.totalItems, 180000, '规模恰为 18 万（40000+120000+20000）');
  const tParse0 = process.hrtime.bigint();
  const parsed = E.parseModel(data);
  const tParse1 = process.hrtime.bigint();
  ok(parsed.errors.length === 0, '满额数据规范化无错误' + (parsed.errors.length ? JSON.stringify(parsed.errors.slice(0, 3)) : ''));
  const model = parsed.model;
  console.log('  规范化耗时 ' + (Number(tParse1 - tParse0) / 1e6).toFixed(1) + ' ms');

  // 初始：捷径关闭 -> 全部必经
  let a = E.analyze(model);
  eq(a.counts.mandatory, 20000, '捷径关：20000 条全部必经（实际 ' + a.counts.mandatory + '）');
  eq(a.counts.bypass, 0, '捷径关：无可绕过');
  ok(a.engineMs < 8000, '单次 analyze < 8s（引擎 ' + a.engineMs + ' ms）');
  ok(a.dominators.converged, '支配点不动点已收敛（' + a.dominators.passes + ' 轮）');

  // 打开捷径（模拟点击切换后整表重算）
  const shortcut = model.edgeById.get(data.meta.shortcutId);
  ok(shortcut.on === false, '捷径初始默认关闭，id=' + data.meta.shortcutId);
  let bestMs = Infinity;
  for (let rep = 0; rep < 3; rep++) {
    shortcut.on = true;
    const t0 = process.hrtime.bigint();
    a = E.analyze(model);
    const t1 = process.hrtime.bigint();
    const ms = Number(t1 - t0) / 1e6;
    bestMs = Math.min(bestMs, ms);
    eq(a.counts.bypass, 20000, '打开捷径：20000 条全部可绕过（rep' + rep + '，' + ms.toFixed(1) + 'ms）');
    // 抽查第一条规则的绕路就是捷径本身
    const route = E.findBypassRoute(model, a.rows[0]);
    eq(route.edgeIds, [data.meta.shortcutId], '首条规则绕路即捷径 [' + data.meta.shortcutId + ']');
    shortcut.on = false;
    a = E.analyze(model);
    eq(a.counts.mandatory, 20000, '关闭捷径：全部恢复必经（rep' + rep + '）');
  }
  console.log('  满额重算最快 ' + bestMs.toFixed(1) + ' ms，预算 8000 ms');
  ok(bestMs < 8000, '满额改通道后整表更新 < 8 秒（最快 ' + bestMs.toFixed(1) + 'ms）');
}

/* ================= 汇总 ================= */
console.log('\n========================================');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail) {
  console.error('失败明细：');
  for (const f of failures.slice(0, 10)) console.error(' - ' + f.name + ' ' + JSON.stringify(f.extra || {}));
  process.exit(1);
}
console.log('全部验证通过 ✅');
