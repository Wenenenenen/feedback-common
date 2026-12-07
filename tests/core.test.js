/* Node 测试（与页面代码分离的目录）：node -I tests/core.test.js
   覆盖：解析校验 / 半开命中 / 闭包方向 / 多源字典序 BFS / 性能 */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const corePath = path.join(__dirname, "..", "core.js");
const code = fs.readFileSync(corePath, "utf8");
const sandbox = { globalThis: {}, console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: "core.js" });
const { parseData, createEngine } = sandbox.TRCore;

let pass = 0, fail = 0;
function ok(cond, msg){
  if(cond){ pass++; }
  else { fail++; console.error("  ✗ " + msg); }
}
function eqSet(set, arr, msg){
  const got = [...set].sort((a,b)=>a-b);
  const want = [...arr].sort((a,b)=>a-b);
  ok(JSON.stringify(got) === JSON.stringify(want),
     `${msg} — 得到 [${got}] 期望 [${want}]`);
}
/* 集合里存的是引擎下标，按下标取 id 后再与 id 列表比较 */
function eqIds(E, set, idArr, msg){
  const got = [...set].map(i=>E.tiles[i].id).sort((a,b)=>a-b);
  const want = [...idArr].sort((a,b)=>a-b);
  ok(JSON.stringify(got) === JSON.stringify(want),
     `${msg} — 得到 [${got}] 期望 [${want}]`);
}
function ids(chain, E){ return chain.map(i=>E.tiles[i].id); }
function expectError(raw, frag, msg){
  try{ parseData(raw, "t"); fail++; console.error("  ✗ 应报错却通过：" + msg); }
  catch(e){ ok(e.message.includes(frag), `${msg}（报错：${e.message}）`); }
}

/* ---------- T1 内置样本（直接读仓库样本文件） ---------- */
{
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "tile-reencode.json"), "utf8");
  const E = createEngine(parseData(raw, "sample")).recompute();
  // mark [0,1)x[0,1)x[0,1) 只命中帧0的 #0
  eqIds(E, E.hit, [0], "T1 命中仅 #0");
  // #0 --ref--> #1(A) --group--> #2(A) --ref--> #3，全部入选
  eqIds(E, E.reenc, [0,1,2,3], "T1 闭包沿引用与同组传至 #3");
  ok(E.conflict.size === 0 && E.chains.size === 0, "T1 无锁即无冲突");
}

/* ---------- T2 半开边界：x1 不含、帧 f1 不含 ---------- */
{
  const data = {
    tiles:[[10,0,0,0,""],[11,0,1,0,""],[12,1,0,0,""],[13,0,2,0,""]],
    refs:[], marks:[[0,1,0,0,2,1]], locks:[],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t2")).recompute();
  eqIds(E, E.hit, [10,11], "T2 x∈[0,2) 命中 #10,#11，不含 x=2 的 #13；帧[0,1) 不含帧1的 #12");
}
{
  const data = {
    tiles:[[0,0,0,0,""],[1,0,0,1,""],[2,0,0,2,""]],
    refs:[], marks:[[0,1,0,0,1,2]], locks:[],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t2b")).recompute();
  eqIds(E, E.hit, [0,1], "T2b y∈[0,2) 不含 y=2");
}

/* ---------- T3 闭包方向：只正向传播，不反向 ---------- */
{
  // #1 引用 #0（0->1）；命中 #1 时不应反向拉进 #0
  const data = {
    tiles:[[0,0,0,0,""],[1,1,0,0,""]],
    refs:[[0,1]], marks:[[1,2,0,0,1,1]], locks:[],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t3")).recompute();
  eqIds(E, E.hit, [1], "T3 命中引用方 #1");
  eqIds(E, E.reenc, [1], "T3 不沿反向引用拉入被引用方 #0");

  // 反向场景：命中被引用方 #0，应正向拉进引用它的 #1
  const d2 = {
    tiles:[[0,0,0,0,""],[1,1,0,0,""]],
    refs:[[0,1]], marks:[[0,1,0,0,1,1]], locks:[],
  };
  const E2 = createEngine(parseData(JSON.stringify(d2), "t3b")).recompute();
  eqIds(E2, E2.reenc, [0,1], "T3b 命中被引用方 #0，正向引用拉进 #1");
}

/* ---------- T4 同组双向 + 跨帧组传播 ---------- */
{
  const data = {
    tiles:[[0,0,0,0,"G"],[1,1,0,0,"G"],[2,2,0,0,"G"]],
    refs:[], marks:[[0,1,0,0,1,1]], locks:[],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t4")).recompute();
  eqIds(E, E.reenc, [0,1,2], "T4 同组无向，命中一个全组入选");
}

/* ---------- T5 锁冲突 + 最短链字典序（同层第一跳并列） ---------- */
{
  // 命中 #0；#0 与 #1、#2 同组 G；#1->#5 引用；#2->#5 引用；锁 #5
  // 到 #5 两条等长路：[0,1,5] 与 [0,2,5]，应取字典序 [0,1,5]
  const data = {
    tiles:[[0,0,0,0,"G"],[1,0,1,0,"G"],[2,0,2,0,"G"],[5,1,0,0,""]],
    refs:[[1,5],[2,5]], marks:[[0,1,0,0,1,1]], locks:[5],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t5")).recompute();
  ok(E.conflict.has(5), "T5 锁 #5 可达即冲突");
  ok(JSON.stringify(ids(E.chains.get(5), E)) === JSON.stringify([0,1,5]),
     "T5 等长链取字典序最小 [0,1,5]，实际 " + JSON.stringify(ids(E.chains.get(5), E)));
}

/* ---------- T6 深度链上的字典序（前驱选择） ---------- */
{
  // 命中 #1；组 G={1,2}；引用 1->3, 2->3, 3->8, 4->8, 2->4, 1->9
  // 到 #8：经 1-3-8 = [1,3,8]；经 1-2-4-8 更长；锁 #8
  const data = {
    tiles:[[1,0,0,0,"G"],[2,0,1,0,"G"],[3,1,0,0,""],[4,1,1,0,""],[8,2,0,0,""],[9,2,1,0,""]],
    refs:[[1,3],[2,3],[3,8],[4,8],[2,4],[1,9]],
    marks:[[0,1,0,0,1,1]], locks:[8],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t6")).recompute();
  ok(JSON.stringify(ids(E.chains.get(8), E)) === JSON.stringify([1,3,8]),
     "T6 最短路 [1,3,8]，实际 " + JSON.stringify(ids(E.chains.get(8), E)));
  // #9 未锁，仅入选不冲突
  ok(!E.conflict.has(9) && E.reenc.has(E.idIndex.get(9)), "T6 #9 入选但非冲突");
}

/* ---------- T7 多命中源：取最近源且字典序 ---------- */
{
  // 组 G={1,2,3}；命中 #2 与 #3；锁 #1。源按 id 入队 2,3。
  // #1 到源距离都为 1（同组）；先由 #2 发现 → 链 [2,1]
  const data = {
    tiles:[[1,0,0,0,"G"],[2,0,1,0,"G"],[3,0,2,0,"G"]],
    refs:[], marks:[[0,1,1,0,3,1]], locks:[1],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t7")).recompute();
  ok(JSON.stringify(ids(E.chains.get(1), E)) === JSON.stringify([2,1]),
     "T7 多源等距取编号最小源链 [2,1]，实际 " + JSON.stringify(ids(E.chains.get(1), E)));
}

/* ---------- T8 不可达的锁不冲突、可导出 ---------- */
{
  const data = {
    tiles:[[0,0,0,0,""],[1,1,0,0,""],[9,3,0,0,""]],
    refs:[[0,1]], marks:[[0,1,0,0,1,1]], locks:[9],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t8")).recompute();
  eqIds(E, E.reenc, [0,1], "T8 闭包不含孤立的 #9");
  ok(E.conflict.size === 0, "T8 不可达锁 #9 不构成冲突");
}

/* ---------- T9 校验：各类非法输入 ---------- */
expectError(JSON.stringify({ tiles:[] }), "为空", "空 tiles");
expectError(JSON.stringify({
  tiles:[[0,0,0,0,""],[0,1,0,0,""]], refs:[], marks:[], locks:[]
}), "重复", "重复 id");
expectError(JSON.stringify({
  tiles:[[0,0,0,0,""],[1,0,0,0,""]], refs:[], marks:[], locks:[]
}), "位置不唯一", "同帧同位");
expectError(JSON.stringify({
  tiles:[[0,0,0,0,""],[1,1,0,0,""]], refs:[[1,0]], marks:[], locks:[]
}), "方向错误", "逆向引用");
expectError(JSON.stringify({
  tiles:[[0,0,0,0,""],[1,1,0,0,""]], refs:[[0,9]], marks:[], locks:[]
}), "不存在", "引用不存在图块");
expectError(JSON.stringify({
  tiles:[[0,0,0,0,""]], refs:[], marks:[[0,0,0,0,1,1]], locks:[]
}), "左闭右开", "退化补画框");
expectError(JSON.stringify({
  tiles:[[0,0,0,0,""]], refs:[], marks:[], locks:[7]
}), "不存在", "锁定不存在图块");
expectError("{bad json", "JSON 解析失败", "坏 JSON");
{
  const big = { tiles:[], refs:[], marks:[], locks:[] };
  for(let i=0;i<300001;i++) big.tiles.push([i, i%5, 0, 0, ""]); // 位置唯一：放不同帧
  expectError(JSON.stringify(big), "超过上限", "超 30 万项");
}

/* ---------- T10 性能：10 万图块 + 5 万引用，闭包与冲突应在毫秒级完成 ---------- */
{
  const N = 100000;
  const tiles = new Array(N);
  for(let i=0;i<N;i++) tiles[i] = [i, Math.floor(i/100), i%100, 0, (i%3===0 ? "G"+(i%97) : "")];
  const refs = [];
  for(let i=0;i+1<N && refs.length<50000;i+=2) refs.push([i, i+1]);
  const data = { tiles, refs, marks:[[0,2,0,0,100,1]], locks:[N-1, 12345] };
  const t0 = Date.now();
  const E = createEngine(parseData(JSON.stringify(data), "perf")).recompute();
  const ms = Date.now() - t0;
  ok(ms < 1500, `T10 10万图块全链路耗时 ${ms}ms < 1500ms`);
  ok(E.reenc.size > 1, "T10 闭包非空（size=" + E.reenc.size + "）");
  ok(E.conflict.has(12345) === E.reenc.has(E.idIndex.get(12345)), "T10 冲突判定与闭包一致");
}

/* ---------- T11 稀疏大图：命中走逐图块兜底，结果与格点法一致 ---------- */
{
  // 10000x10000 网格上只放少量图块，制造巨大虚格
  const data = {
    tiles:[[0,0,0,0,""],[1,0,9999,9999,""],[2,0,5000,5000,""]],
    refs:[], marks:[[0,1,0,0,10000,10000]], locks:[],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t11")).recompute();
  eqIds(E, E.hit, [0,1,2], "T11 稀疏帧大补画框命中全部图块");
}

/* ---------- T12 叠框删除一个后按余框重算 ---------- */
{
  // 帧0：#0 在 (0,0)，#1 在 (1,0)；两个重叠补画框
  const data = {
    tiles:[[0,0,0,0,""],[1,0,1,0,""]], refs:[],
    marks:[[0,1,0,0,1,1],[0,1,0,0,2,1]], locks:[],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t12"));
  E.recompute();
  eqIds(E, E.hit, [0,1], "T12 两框叠加命中 #0,#1");
  // 删除只覆盖 #0 的第一个框，余下第二框仍覆盖两者 → 不变
  E.marks.shift();
  E.recompute();
  eqIds(E, E.hit, [0,1], "T12 删框后余框仍覆盖 #0,#1");
  // 再造一个仅 #0 被专属框命中的场景：删专属框后 #0 应脱离
  E.marks.length = 0;
  E.marks.push({f0:0,f1:1,x0:0,y0:0,x1:2,y1:1,imported:false}); // 覆盖 #0,#1
  E.marks.push({f0:0,f1:1,x0:1,y0:0,x1:2,y1:1,imported:false}); // 仅 #1
  E.recompute();
  eqIds(E, E.hit, [0,1], "T12 重新叠加仍命中两者");
  E.marks.shift(); // 删掉覆盖两者的框，只剩仅 #1 的框
  E.recompute();
  eqIds(E, E.hit, [1], "T12 删框后按余框重算，仅剩 #1 命中");
  eqIds(E, E.reenc, [1], "T12 必重编集合随之收缩为 #1");
}

/* ---------- T13 解冲突后可导出（冲突集合清空） ---------- */
{
  // 锁通过引擎的手动锁集合添加（导入锁不可由用户解除）
  const data = {
    tiles:[[0,0,0,0,"G"],[1,1,0,0,"G"]], refs:[],
    marks:[[0,1,0,0,1,1]], locks:[],
  };
  const E = createEngine(parseData(JSON.stringify(data), "t13"));
  E.locks.add(1);
  E.recompute();
  ok(E.conflict.has(1), "T13 初始锁 #1 冲突，不可导出");
  E.locks.delete(1);
  E.recompute();
  ok(E.conflict.size === 0, "T13 解锁后冲突清空，可导出");
  eqIds(E, E.reenc, [0,1], "T13 重编集合不受解锁影响（同组仍需重编）");
}

console.log(`\n${fail === 0 ? "全部通过" : "存在失败"}：${pass} 通过，${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
