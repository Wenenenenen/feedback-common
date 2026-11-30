// 引擎测试与性能基准：从 index.html 抽取页面真实加载的同一份 VM 源码
// 运行：node test/engine.test.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "index.html"), "utf8");
const m = html.match(/<script id="vm-source" type="text\/plain">([\s\S]*?)<\/script>/);
if (!m) throw new Error("找不到 vm-source 脚本块");
const VM = new Function(m[1] + "\nreturn { compile, run, compareResults, exhaust };")();

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; }
  else { failed++; console.error("FAIL:", name, extra !== undefined ? JSON.stringify(extra) : ""); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
}
function compileOrThrow(spec) {
  const p = VM.compile(spec);
  if (p.errors.length) throw new Error("意外编译错误: " + JSON.stringify(p.errors));
  return p;
}
const flags = (n) => Array.from({ length: n }, (_, i) => "f" + i);
const noopYield = async () => {};

/* ---------- 1. 仓库自带样本：手算结果 ---------- */
{
  const spec = JSON.parse(readFileSync(join(root, "samples/cutscene-skip.json"), "utf8"));
  const p = compileOrThrow(spec);
  eq("样本编译零错误", p.errors, []);

  const r0n = VM.run(p, p.entryNormal, [0, 0]);
  const r0s = VM.run(p, p.entrySkip, [0, 0]);
  eq("bonus=0 normal 终值 seen=1", r0n.observed, [1, 1]);
  eq("bonus=0 skip 终值一致", r0s.observed, [1, 1]);
  eq("bonus=0 两边都无奖励", [r0n.rewards, r0s.rewards], [[], []]);
  ok("bonus=0 无分歧", VM.compareResults(p, r0n, r0s) === null);

  const r1n = VM.run(p, p.entryNormal, [0, 1]);
  const r1s = VM.run(p, p.entrySkip, [0, 1]);
  eq("bonus=1 normal 拿到 shell", r1n.rewards, ["shell"]);
  eq("bonus=1 skip 丢了 shell", r1s.rewards, []);
  const d = VM.compareResults(p, r1n, r1s);
  ok("bonus=1 判定分歧且为单侧结尾", d && d.rewardDiff && d.rewardDiff.oneEnded, d);
  eq("奖励差异在第 1 条", d.rewardDiff.ordinal, 1);

  const ex = await VM.exhaust(p, {}, noopYield, () => false);
  eq("穷举在第 2 组（最小初值 seen=0,bonus=1）分歧", ex.combo, 1);
  eq("最小初值向量", ex.flags, [0, 1]);
  ok("穷举共 4 组", ex.total === 4, ex.total);

  // 锁定 bonus=0 后必须全过
  const exLock = await VM.exhaust(p, { 0: null, 1: 0 }, noopYield, () => false);
  eq("锁定 bonus=0 后全过，组合数 2", [exLock.status, exLock.total], ["pass", 2]);
}

/* ---------- 2. 饱和增减钳在 0..255 ---------- */
{
  const spec = { flags: [], counters: { c: 250 }, entries: { normal: 0, skip: 0 }, observe: ["c"],
    program: [
      { op: "add", var: "c", value: 100 },  // 250+100 -> 255
      { op: "add", var: "c", value: -300 }, // 255-300 -> 0
      { op: "add", var: "c", value: 7 },    // 7
      { op: "end" }
    ] };
  const p = compileOrThrow(spec);
  const r = VM.run(p, 0, []);
  eq("上钳 255 / 下钳 0 / 正常加", r.observed, [7]);
  eq("计数器初值固定为 250", p.counterInit, [250]);
}

/* ---------- 3. 守卫读当时值：eq/lt/ge 对旗标与计数器 ---------- */
{
  const spec = { flags: ["a"], counters: { c: 5 }, entries: { normal: 0, skip: 0 }, observe: ["a", "c"],
    program: [
      { op: "if", var: "c", cmp: "lt", value: 10, to: 2 },  // 5<10 成立，跳过 set a=1
      { op: "set", var: "a", value: 1 },
      { op: "if", var: "c", cmp: "ge", value: 5, to: 4 },   // 5>=5 成立，跳过 +9
      { op: "add", var: "c", value: 9 },
      { op: "if", var: "a", cmp: "eq", value: 0, to: 6 },   // a 仍为 0，成立
      { op: "set", var: "a", value: 1 },
      { op: "end" }
    ] };
  const p = compileOrThrow(spec);
  const r = VM.run(p, 0, [0]);
  eq("守卫链结果 a=0,c=5", r.observed, [0, 5]);
  // 反向：初值 c=20（通过另一规格）让 lt 不成立
  const spec2 = JSON.parse(JSON.stringify(spec)); spec2.counters = { c: 20 };
  const p2 = compileOrThrow(spec2);
  const r2 = VM.run(p2, 0, [0]);
  eq("lt 不成立则顺序执行 a=1，ge 成立 c 保持 20", r2.observed, [1, 20]);
}

/* ---------- 4. flip / goto / 重复奖励不合并 ---------- */
{
  const spec = { flags: ["a"], counters: {}, entries: { normal: 0, skip: 4 }, observe: ["a"],
    program: [
      { op: "flip", var: "a" },
      { op: "reward", id: "x" },
      { op: "reward", id: "x" },
      { op: "goto", to: 6 },
      { op: "flip", var: "a" },
      { op: "end" },
      { op: "end" }
    ] };
  const p = compileOrThrow(spec);
  const rn = VM.run(p, 0, [0]);
  eq("翻转后 a=1", rn.observed, [1]);
  eq("重复奖励保留两条", rn.rewards, ["x", "x"]);
  const rs = VM.run(p, p.entrySkip, [0]);
  const d = VM.compareResults(p, rn, rs);
  ok("奖励差异：skip 单侧先结尾，ordinal=1", d.rewardDiff.oneEnded && d.rewardDiff.ordinal === 1, d);
}

/* ---------- 5. observe 顺序决定首个差异；未列字段不比 ---------- */
{
  // normal: a=1,b=1；skip: a=1,b=0 —— a 相同，首个终值差异是清单第 2 项 b
  const spec = { flags: ["a", "b"], counters: {}, entries: { normal: 0, skip: 3 }, observe: ["a", "b"],
    program: [
      { op: "set", var: "a", value: 1 }, { op: "set", var: "b", value: 1 }, { op: "end" },
      { op: "set", var: "a", value: 1 }, { op: "set", var: "b", value: 0 }, { op: "end" }
    ] };
  const p = compileOrThrow(spec);
  const d = VM.compareResults(p, VM.run(p, p.entryNormal, [0, 0]), VM.run(p, p.entrySkip, [0, 0]));
  eq("首个终值差异是 observe 第 2 项 b", [d.fieldDiff.ordinal, d.fieldDiff.field], [2, "b"]);

  const spec2 = JSON.parse(JSON.stringify(spec)); spec2.observe = ["a"];
  const p2 = compileOrThrow(spec2);
  ok("b 不在 observe 时无分歧", VM.compareResults(p2, VM.run(p2, p2.entryNormal, [0, 0]), VM.run(p2, p2.entrySkip, [0, 0])) === null);
}

/* ---------- 6. show 纯演出跳过、轨迹压缩、共享链 O(1) ---------- */
{
  const prog = [
    { op: "show", name: "演出1" }, { op: "show", name: "演出2" },
    { op: "set", var: "a", value: 1 }, { op: "show" }, { op: "end" }
  ];
  const spec = { flags: ["a"], counters: {}, entries: { normal: 0, skip: 0 }, observe: ["a"], program: prog };
  const p = compileOrThrow(spec);
  eq("nextReal 跳过表", Array.from(p.nextReal), [2, 2, 2, 4, 4, 5]);
  const r = VM.run(p, 0, [0], { trace: true });
  eq("入口处 show 链压缩成一条", [r.trace[0].t, r.trace[0].count, r.trace[0].names.map(x => x.name)],
    ["show", 2, ["演出1", "演出2"]]);
  eq("show 不产生奖励/状态", [r.observed, r.rewards], [[1], []]);
}

/* ---------- 7. 坏跳转与坏结构：必须带指令号 ---------- */
{
  const base = { flags: ["a"], counters: { c: 0 }, observe: ["a", "c"],
    entries: { normal: 0, skip: 0 } };
  const cases = [
    ["回跳 if", [{ op: "if", var: "a", cmp: "eq", value: 1, to: 0 }, { op: "end" }], 0],
    ["回跳 goto", [{ op: "goto", to: 0 }, { op: "end" }], 0],
    ["越界目标", [{ op: "goto", to: 9 }, { op: "end" }], 0],
    ["末尾落空", [{ op: "set", var: "a", value: 1 }], 0],
    ["set 值非法", [{ op: "set", var: "a", value: 2 }, { op: "end" }], 0],
    ["add 作用于旗标", [{ op: "add", var: "a", value: 1 }, { op: "end" }], 0],
    ["if 未知变量", [{ op: "if", var: "z", cmp: "eq", value: 1, to: 1 }, { op: "end" }], 0],
    ["未知操作码", [{ op: "frobnicate" }, { op: "end" }], 0],
    ["错误比较符", [{ op: "if", var: "a", cmp: "ne", value: 1, to: 1 }, { op: "end" }], 0]
  ];
  for (const [name, program, wantIdx] of cases) {
    const p = VM.compile(Object.assign({}, base, { program }));
    ok(name + " 被拒", p.errors.length > 0, p.errors);
    ok(name + " 报指令号 0", p.errors.some(e => e.index === wantIdx), p.errors);
  }
  // 结构级错误不带指令号
  const p2 = VM.compile({ flags: ["a"], counters: { c: 300 }, entries: { normal: 0, skip: 0 },
    observe: ["a"], program: [{ op: "end" }] });
  ok("计数器初值超 255 报结构错误", p2.errors.some(e => e.index === null && /300/.test(e.message)), p2.errors);
  const p3 = VM.compile({ flags: ["a", "a"], counters: {}, entries: { normal: 0, skip: 0 },
    observe: ["a"], program: [{ op: "end" }] });
  ok("旗标重名被拒", p3.errors.length > 0, p3.errors);
  const p4 = VM.compile({ flags: ["x"], counters: { x: 0 }, entries: { normal: 0, skip: 0 },
    observe: ["x"], program: [{ op: "end" }] });
  ok("旗标计数器同名被拒", p4.errors.length > 0, p4.errors);
  const p5 = VM.compile({ flags: ["a"], counters: {}, entries: { normal: 9, skip: 0 },
    observe: ["a"], program: [{ op: "end" }] });
  ok("入口越界被拒", p5.errors.length > 0, p5.errors);
}

/* ---------- 8. 规模上限：18/6/2048 接受，19/7/2049 拒绝 ---------- */
{
  const mk = (nf, nc, ni) => {
    const program = [];
    for (let i = 0; i < ni - 1; i++) program.push({ op: "flip", var: "f" + (i % nf) });
    program.push({ op: "end" });
    return { flags: flags(nf), counters: Object.fromEntries(Array.from({ length: nc }, (_, i) => ["c" + i, 0])),
      entries: { normal: 0, skip: 0 }, observe: ["f0"], program };
  };
  ok("满额 18/6/2048 编译通过", VM.compile(mk(18, 6, 2048)).errors.length === 0);
  ok("19 旗标被拒", VM.compile(mk(19, 6, 10)).errors.some(e => /上限 18/.test(e.message)));
  ok("7 计数器被拒", VM.compile(mk(18, 7, 10)).errors.some(e => /上限 6/.test(e.message)));
  ok("2049 指令被拒", VM.compile(mk(18, 6, 2049)).errors.some(e => /上限 2048/.test(e.message)));
}

/* ---------- 9. 全旗标穷举：锁部分旗标，全过并导出组合数 ---------- */
{
  // 两个入口完全等价：各自做 set=1 再 flip（两次写后回到初值），指令位置不同效果相同
  const nf = 18;
  const program = [];
  const split = nf * 2 + 1; // skip 入口：第一块后
  for (let i = 0; i < nf; i++) { program.push({ op: "set", var: "f" + i, value: 1 }); program.push({ op: "flip", var: "f" + i }); }
  program.push({ op: "end" });
  for (let i = 0; i < nf; i++) { program.push({ op: "set", var: "f" + i, value: 1 }); program.push({ op: "flip", var: "f" + i }); }
  program.push({ op: "end" });
  const spec = { flags: flags(nf), counters: {}, entries: { normal: 0, skip: split },
    observe: flags(nf), program };
  const p = compileOrThrow(spec);
  const t0 = Date.now();
  const ex = await VM.exhaust(p, {}, noopYield, () => false);
  const ms = Date.now() - t0;
  eq("18 旗标全穷举通过", ex.status, "pass");
  eq("核对组合数 262144", ex.checked, 262144);
  console.log(`  [基准] 18 旗标等价程序穷举 ${ms} ms`);

  // 锁 10 个旗标 -> 2^8
  const locks = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i, i % 2]));
  const ex2 = await VM.exhaust(p, locks, noopYield, () => false);
  eq("锁 10 个后核对 256 组", ex2.total, 256);
}

/* ---------- 10. 性能：满额共享演出链（2048 条几乎全 show）8 秒预算 ---------- */
{
  const nf = 18;
  const program = [];
  for (let i = 0; i < 2047; i++) program.push({ op: "show", name: "链-" + i });
  program.push({ op: "end" });
  const spec = { flags: flags(nf), counters: { c0: 0, c1: 1, c2: 2, c3: 3, c4: 4, c5: 5 },
    entries: { normal: 0, skip: 0 }, observe: flags(nf).concat(["c0"]), program };
  const p = compileOrThrow(spec);
  const t0 = Date.now();
  const ex = await VM.exhaust(p, {}, noopYield, () => false);
  const ms = Date.now() - t0;
  eq("满额共享演出链全过", ex.status, "pass");
  console.log(`  [基准] 2048 条共享 show 链 × 262144 组：${ms} ms（预算 8000 ms）`);
  ok("8 秒内完成", ms < 8000, ms);
}

/* ---------- 11. 性能：重负载真实指令（每轮约 500 步），供参考 ---------- */
{
  const nf = 18, nc = 6;
  const program = [];
  let i = 0;
  while (i < 500) {
    program.push({ op: "add", var: "c" + (i % nc), value: 1 }); i++;
    if (i >= 500) break;
    program.push({ op: "flip", var: "f" + (i % nf) }); i++;
    if (i >= 500) break;
    // 目标必须前向且在数组内（长度 500）：只在前 495 条发射跳转
    if (i < 495) { program.push({ op: "if", var: "c" + (i % nc), cmp: "ge", value: 200, to: Math.min(i + 3, 499) }); i++; }
    if (i >= 500) break;
    program.push({ op: "reward", id: "r" + (i % 5) }); i++;
  }
  program[program.length - 1] = { op: "end" };
  const spec = { flags: flags(nf), counters: Object.fromEntries(Array.from({ length: nc }, (_, k) => ["c" + k, 0])),
    entries: { normal: 0, skip: 0 }, observe: ["f0"], program };
  const p = compileOrThrow(spec);
  const t0 = Date.now();
  const ex = await VM.exhaust(p, {}, noopYield, () => false);
  const ms = Date.now() - t0;
  eq("重负载全过", ex.status, "pass");
  console.log(`  [基准] 重负载 ~500 指令/轮 × 262144 组：${ms} ms（参考值，非硬性预算）`);
}

/* ---------- 12. 取消信号 ---------- */
{
  const spec = { flags: flags(10), counters: {}, entries: { normal: 0, skip: 0 }, observe: ["f0"],
    program: [{ op: "flip", var: "f0" }, { op: "end" }] };
  const p = compileOrThrow(spec);
  const ex = await VM.exhaust(p, {}, noopYield, () => true);
  eq("取消返回 canceled", ex.status, "canceled");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
