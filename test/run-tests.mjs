// 核心引擎测试（Node 22，全局 Web Crypto）。运行：node test/run-tests.mjs
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  buildPlan,
  verifyPlan,
  planToJson,
  planFromJson,
  BLOCK_SIZE,
  MAX_BLOCKS,
} from "../src/plan.js";
import { Engine, EngineError, CrashSimulated } from "../src/engine.js";
import { buildSchedule } from "../src/scheduler.js";
import {
  encodeBundle,
  decodeBundle,
  serializeLog,
  deserializeLog,
} from "../src/bundle.js";
import { base64Decode, bytesEqual, sha256Hex } from "../src/crypto.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, e });
    console.log(`  ✗ ${name}\n      ${e.stack.split("\n").slice(0, 3).join("\n      ")}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败: ${msg}`);
}

async function expectError(codePrefix, fn) {
  try {
    await fn();
  } catch (e) {
    if (e.code && e.code.startsWith(codePrefix)) return e;
    throw new Error(`期望 ${codePrefix}* 错误，实际 ${e.code}: ${e.message}`);
  }
  throw new Error(`期望 ${codePrefix}* 错误，但正常返回`);
}

function snapshot(engine) {
  const m = engine.machine;
  return {
    disk: m.disk.slice(),
    spare: m.spare ? m.spare.slice() : null,
    spareSha256: m.spareSha256,
    log: JSON.parse(JSON.stringify(m.log)),
  };
}

async function resume(plan, snap) {
  return Engine.open({
    disk: snap.disk.slice(),
    plan,
    spare: snap.spare ? snap.spare.slice() : null,
    spareSha256: snap.spareSha256,
    log: JSON.parse(JSON.stringify(snap.log)),
  });
}

async function runToEnd(engine) {
  let guard = 0;
  while (!engine.done) {
    await engine.step();
    if (++guard > 100000) throw new Error("执行步数超限");
  }
}

// 审计：任何块在首次被改写之后，绝不允许再被 readBlock 读取（不读已改写旧源）。
// 只检查执行期审计段；reconcile 的校验读取在独立段，不代表执行时读了旧源。
function assertNoReadAfterWrite(engine) {
  const audit = engine.machine.executionAudit;
  // 逐事件扫描：一旦某块出现过 write，后续再出现该块的 read 即违规。
  const written = new Set();
  for (const a of audit) {
    if (a.op === "write") {
      written.add(a.block);
    } else if (a.op === "read") {
      assert(
        !written.has(a.block),
        `块 ${a.block} 在写入后仍被读取（读到了已改写的旧源）`
      );
    }
  }
  // 备用区：spill 写入后，在 release 之前允许 readSpare（环收尾），release 后不得再读。
  let spilled = false;
  for (const a of audit) {
    if (a.op === "writeSpare") {
      assert(!spilled, "备用区未释放就二次写入");
      spilled = true;
    }
    if (a.op === "release") {
      assert(spilled, "释放动作与占用状态不符");
      spilled = false;
    }
    if (a.op === "readSpare") {
      assert(spilled, "备用区未占用时被读取");
    }
  }
}

function assertLogHasNoContent(engine) {
  const text = serializeLog(engine.machine.log);
  // 日志里不得出现 base64 字面块内容特征（WROTE 只有 64 位十六进制哈希）。
  for (const rec of engine.machine.log) {
    for (const v of Object.values(rec)) {
      if (typeof v === "string" && v.length > 128) {
        throw new Error("日志疑似包含块内容（字段过长）");
      }
    }
  }
  assert(!/"dataBase64"/.test(text), "日志中不得包含 dataBase64 块内容");
}

// ---------- 构造工具 ----------
function makePackage(blocks) {
  const out = new Uint8Array(blocks.length * BLOCK_SIZE);
  blocks.forEach((b, i) => out.set(b, i * BLOCK_SIZE));
  return out;
}
function fill(v) {
  return new Uint8Array(BLOCK_SIZE).fill(v);
}
function pseudoBlock(seed) {
  const b = new Uint8Array(BLOCK_SIZE);
  let x = seed * 2654435761 + 12345;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    x = (Math.imul(x, 1103515245) + 12345) | 0;
    b[i] = x >>> 24;
  }
  return b;
}

// ================= 测试 1：样本计划 =================
const oldSample = await readFile(join(ROOT, "samples", "depot-old.bin"));
const newSample = await readFile(join(ROOT, "samples", "depot-new.bin"));

await test("样本：计划分类正确（keep/copy 最小源/literal）", async () => {
  const plan = await buildPlan(oldSample, newSample);
  assert(plan.blockCount === 4, "块数应为 4");
  assert(plan.stats.keep === 1 && plan.stats.copy === 2 && plan.stats.literal === 1, "分类计数");
  assert(plan.blocks[0].op === "copy" && plan.blocks[0].source === 1, "块0 复制源应为 1");
  assert(plan.blocks[1].op === "copy" && plan.blocks[1].source === 0, "块1 复制源应为 0（最小）");
  assert(plan.blocks[2].op === "keep", "块2 应保留");
  assert(plan.blocks[3].op === "literal", "块3 应为字面块");
  // 新块1 需要 A，旧包中 A 出现在块0和块3，最小块号必须是 0
  assert(plan.blocks[1].source === 0, "最小同内容块号规则");
  await verifyPlan(plan);
});

await test("样本：调度产生一个 2 元环并使用备用区", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const sched = buildSchedule(plan);
  assert(sched.cycles.length === 1, "应有一个环");
  assert(sched.cycles[0].spilled === 0, "环上最小块号 0 入备用区");
  // 无依赖的字面块先写，随后是 spill → 环上两写 → release。
  const types = sched.steps.map((s) => s.type).join(",");
  assert(types === "write,spill,write,write,release", `步骤类型: ${types}`);
});

// ================= 测试 2：干净跑通 + 逐字节相等 =================
await test("样本：完整执行后逐字节等于新包，整包 SHA-256 一致", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const engine = await Engine.start(oldSample, plan);
  await runToEnd(engine);
  const v = await engine.verifyFinal();
  assert(v.ok, "最终校验通过");
  const out = engine.exportPackage();
  assert(bytesEqual(out, newSample), "导出包必须逐字节等于新版");
  assertNoReadAfterWrite(engine);
  assertLogHasNoContent(engine);
});

// ================= 测试 3：每个持久动作后掉电都能续跑 =================
await test("样本：在每个物理动作边界掉电，恢复后均正确完成", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const probe = await Engine.start(oldSample, plan);
  // 每次 step() 完成一个“物理动作 + 记进度”对；掉电点按 step 调用次序枚举。
  const physicalStepCount = probe.primitives.filter((p) => p.phase === "physical").length;
  for (let k = 0; k < physicalStepCount; k++) {
    const engine = await Engine.start(oldSample, plan);
    let crashed = false;
    for (let i = 0; i < physicalStepCount; i++) {
      try {
        await engine.step({ fault: i === k ? "after-physical" : null });
      } catch (e) {
        if (e instanceof CrashSimulated) {
          crashed = true;
          break;
        }
        throw e;
      }
    }
    assert(crashed, `第 ${k} 个物理动作应触发模拟掉电`);
    const snap = snapshot(engine);
    const reopened = await resume(plan, snap);
    await runToEnd(reopened);
    await reopened.verifyFinal();
    assert(bytesEqual(reopened.exportPackage(), newSample), `掉电点 ${k} 恢复后逐字节不符`);
  }
});

// ================= 测试 4：已写未记（WROTE 物理完成、日志未追加） =================
await test("样本：目标已写但未记进度，恢复时自动补记不出错", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const engine = await Engine.start(oldSample, plan);
  // 第一步是字面块 3 的物理写入，在其完成、日志未追加处掉电。
  try {
    await engine.step({ fault: "after-physical" });
    throw new Error("应当模拟掉电");
  } catch (e) {
    assert(e instanceof CrashSimulated, "应为模拟掉电");
  }
  const snap = snapshot(engine);
  assert(snap.log.length === 0, "掉电时尚无日志");
  const reopened = await resume(plan, snap);
  assert(reopened.machine.log.length === 1, "恢复后应自动补记 WROTE");
  assert(reopened.machine.log[0].type === "WROTE", "补记类型为 WROTE");
  await runToEnd(reopened);
  assert(bytesEqual(reopened.exportPackage(), newSample), "补记后结果正确");
});

// ================= 测试 5：拒绝类 =================
await test("拒绝：旧版 SHA-256 不符时拒绝且不改动", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const tampered = new Uint8Array(oldSample);
  tampered[0] ^= 0xff;
  await expectError("OLD_MISMATCH", () => Engine.start(tampered, plan));
});

await test("拒绝：计划被截断/篡改（planSha256 不匹配）", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const bad = JSON.parse(JSON.stringify(plan));
  bad.blocks[3].sha256 = bad.blocks[3].sha256.replace("a", "b");
  await expectError("PLAN_TAMPERED", () => verifyPlan(bad));
  await expectError("PLAN_TAMPERED", () => Engine.start(oldSample, bad));
});

await test("拒绝：计划 JSON 截断", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const text = planToJson(plan);
  await expectError("PLAN_TRUNCATED", async () => {
    const p = planFromJson(text.slice(0, text.length - 50));
    await verifyPlan(p);
  });
});

await test("拒绝：日志哈希链断裂", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const engine = await Engine.start(oldSample, plan);
  await engine.step();
  await engine.step();
  const snap = snapshot(engine);
  // 改 WROTE 的内容哈希：字段形状仍合法，但与计划不符 -> 链/内容校验失败。
  snap.log[1].sha256 = "a".repeat(64);
  await expectError("LOG_CHAIN_BROKEN", () => resume(plan, snap));
});

await test("拒绝：日志最后一行截断", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const engine = await Engine.start(oldSample, plan);
  await engine.step();
  await engine.step();
  const text = serializeLog(engine.machine.log);
  const broken = text.slice(0, text.length - 12);
  await expectError("LOG_TRUNCATED", async () => {
    const log = deserializeLog(broken);
    await Engine.open({ disk: engine.machine.disk.slice(), plan, spare: null, log });
  });
});

await test("拒绝：磁盘被外部改坏（无记录的块内容偏离）", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const engine = await Engine.start(oldSample, plan);
  await engine.step(); // write 块3
  const snap = snapshot(engine);
  snap.disk[BLOCK_SIZE * 2 + 7] ^= 0x01; // 改坏一个未写块
  await expectError("STATE_MISMATCH", () => resume(plan, snap));
});

await test("拒绝：已写入并记录的块被外部篡改", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const engine = await Engine.start(oldSample, plan);
  await engine.step(); // write 块3 并记日志
  const snap = snapshot(engine);
  snap.disk[BLOCK_SIZE * 3 + 10] ^= 0x7f;
  await expectError("STATE_MISMATCH", () => resume(plan, snap));
});

await test("拒绝：备用区内容被外部篡改", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const engine = await Engine.start(oldSample, plan);
  await engine.step(); // write 3
  await engine.step(); // spill 0
  const snap = snapshot(engine);
  assert(snap.spare !== null, "备用区应占用");
  snap.spare[5] ^= 0x01;
  await expectError("STATE_MISMATCH", () => resume(plan, snap));
});

await test("拒绝：旧版整体哈希不符时不发生任何写入", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const tampered = new Uint8Array(oldSample);
  tampered[2] ^= 0x01;
  const before = tampered.slice();
  await expectError("OLD_MISMATCH", () => Engine.start(tampered, plan));
  assert(bytesEqual(tampered, before), "拒绝后磁盘必须原样保留");
});

await test("多环：构造两个独立环，各自拆环且结果正确", async () => {
  // 6 块。旧: [P0,P1,P2,P3,P0,P2]  新: [P1,P0,P3,P2, L4, L5]
  // 环 0<->1（P0/P1 互换），环 2<->3（P2/P3 互换），4、5 为字面块。
  const P = [0xa0, 0xa1, 0xa2, 0xa3].map((v) => fill(v));
  const oldPkg = makePackage([P[0], P[1], P[2], P[3], P[0], P[2]]);
  const L4 = fill(0x44);
  const L5 = fill(0x55);
  const newPkg = makePackage([P[1], P[0], P[3], P[2], L4, L5]);
  const plan = await buildPlan(oldPkg, newPkg);
  const sched = buildSchedule(plan);
  assert(sched.cycles.length === 2, "应拆出两个环");
  const engine = await Engine.start(oldPkg, plan);
  await runToEnd(engine);
  assert(bytesEqual(engine.exportPackage(), newPkg), "双环结果逐字节正确");
  assertNoReadAfterWrite(engine);
  // 每个物理边界掉电都可恢复
  const physicalCount = engine.primitives.filter((p) => p.phase === "physical").length;
  for (let k = 0; k < physicalCount; k++) {
    const e2 = await Engine.start(oldPkg, plan);
    for (let i = 0; i < physicalCount; i++) {
      try {
        await e2.step({ fault: i === k ? "after-physical" : null });
      } catch (e) {
        if (!(e instanceof CrashSimulated)) throw e; else break;
      }
    }
    const r = await resume(plan, snapshot(e2));
    await runToEnd(r);
    assert(bytesEqual(r.exportPackage(), newPkg), `双环掉电点 ${k} 恢复错误`);
  }
});

await test("全 keep 包：零动作，直接 EOF 且字节不变", async () => {
  const plan = await buildPlan(oldSample, oldSample);
  assert(plan.stats.keep === plan.blockCount, "全部 keep");
  const engine = await Engine.start(oldSample, plan);
  assert(engine.primitives.length === 1 && engine.primitives[0].recordType === "EOF", "只有 EOF");
  await runToEnd(engine);
  assert(bytesEqual(engine.exportPackage(), oldSample), "字节不变");
});

// ================= 测试 6：现场包往返 =================
await test("IAP1：导出现场并在新实例中续跑，逐字节一致", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const engine = await Engine.start(oldSample, plan);
  await engine.step();
  await engine.step();
  const snap = snapshot(engine);
  const bundle = await encodeBundle({
    planText: planToJson(plan),
    disk: snap.disk,
    spare: snap.spare,
    logText: serializeLog(snap.log),
  });
  const parsed = await decodeBundle(bundle);
  assert(parsed.planText === planToJson(plan), "计划文本往返一致");
  const restoredPlan = planFromJson(parsed.planText);
  const reopened = await Engine.open({
    disk: parsed.disk,
    plan: restoredPlan,
    spare: parsed.spare,
    spareSha256: snap.spareSha256,
    log: deserializeLog(parsed.logText),
  });
  await runToEnd(reopened);
  assert(bytesEqual(reopened.exportPackage(), newSample), "现场续跑结果正确");
});

await test("IAP1：截断的现场包被拒绝", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const bundle = await encodeBundle({
    planText: planToJson(plan),
    disk: oldSample,
    spare: null,
    logText: "",
  });
  await expectError("BUNDLE_TRUNCATED", () => decodeBundle(bundle.slice(0, bundle.length - 7)));
  await expectError("BUNDLE_TRUNCATED", () => decodeBundle(bundle.slice(0, 40)));
});

await test("IAP1：篡改的现场包被拒绝", async () => {
  const plan = await buildPlan(oldSample, newSample);
  const bundle = new Uint8Array(
    await encodeBundle({ planText: planToJson(plan), disk: oldSample, spare: null, logText: "" })
  );
  bundle[60] ^= 0xff;
  await expectError("BUNDLE_TAMPERED", () => decodeBundle(bundle));
});

// ================= 测试 7：随机化性质测试 =================
async function randomCase(seed) {
  const rng = mulberry(seed);
  const n = 3 + Math.floor(rng() * 12);
  // 旧包：从一个小块字母表里取，制造重复块（扇入）与潜在环。
  const alphabet = Array.from({ length: 2 + Math.floor(rng() * 4) }, (_, i) =>
    pseudoBlock(seed * 100 + i)
  );
  const oldBlocks = Array.from({ length: n }, () => alphabet[Math.floor(rng() * alphabet.length)]);
  const oldPkg = makePackage(oldBlocks);
  // 新包：一部分位置保留，一部分重排，一部分全新字面块。
  const fresh = Array.from({ length: n }, (_, i) => pseudoBlock(seed * 777 + i));
  const newBlocks = oldBlocks.map((b, i) => {
    const r = rng();
    if (r < 0.35) return b; // keep
    if (r < 0.75) return oldBlocks[Math.floor(rng() * n)]; // 复制/换序
    return fresh[i]; // 字面
  });
  const newPkg = makePackage(newBlocks);
  return { oldPkg, newPkg };
}

function mulberry(seed) {
  let a = seed;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

await test("性质：30 组随机包，干净执行全部逐字节正确", async () => {
  for (let seed = 1; seed <= 30; seed++) {
    const { oldPkg, newPkg } = await randomCase(seed);
    const plan = await buildPlan(oldPkg, newPkg);
    const engine = await Engine.start(oldPkg, plan);
    await runToEnd(engine);
    await engine.verifyFinal();
    assert(bytesEqual(engine.exportPackage(), newPkg), `随机用例 ${seed} 结果不符`);
    assertNoReadAfterWrite(engine);
    assertLogHasNoContent(engine);
    // 最小块号规则：每个 copy 源必须是旧包中内容相同的最小块号
    for (const b of plan.blocks) {
      if (b.op !== "copy") continue;
      for (let j = 0; j < b.source; j++) {
        assert(
          plan.oldBlockSha256[j] !== b.sha256,
          `用例 ${seed} 块 ${b.target} 存在更小的同内容源 ${j}`
        );
      }
    }
  }
});

await test("性质：30 组随机包，在随机动作边界掉电后恢复正确", async () => {
  for (let seed = 1; seed <= 30; seed++) {
    const { oldPkg, newPkg } = await randomCase(seed);
    const plan = await buildPlan(oldPkg, newPkg);
    const probe = await Engine.start(oldPkg, plan);
    const physicalStepCount = probe.primitives.filter((p) => p.phase === "physical").length;
    const crashAt = Math.floor(mulberry(seed * 31 + 5)() * physicalStepCount);
    const engine = await Engine.start(oldPkg, plan);
    for (let i = 0; i < physicalStepCount; i++) {
      if (engine.done) break; // 恢复补记可能使游标直接抵达 EOF
      try {
        await engine.step({ fault: i === crashAt ? "after-physical" : null });
      } catch (e) {
        if (!(e instanceof CrashSimulated)) throw e;
      }
    }
    const snap = snapshot(engine);
    const reopened = await resume(plan, snap);
    await runToEnd(reopened);
    assert(bytesEqual(reopened.exportPackage(), newPkg), `随机掉电用例 ${seed} 结果不符`);
  }
});

// ================= 测试 8：边界与输入校验 =================
await test("边界：16384 块的包可建计划，超限被拒", async () => {
  const big = makePackage(Array.from({ length: MAX_BLOCKS }, (_, i) => pseudoBlock(i)));
  const plan = await buildPlan(big, big);
  assert(plan.blockCount === MAX_BLOCKS, "达到上限合法");
  const tooBig = makePackage(Array.from({ length: MAX_BLOCKS + 1 }, (_, i) => fill(i & 0xff)));
  await expectError("TOO_MANY_BLOCKS", () => buildPlan(tooBig, tooBig));
});

await test("边界：长度不等、非 4KiB 整数倍被拒", async () => {
  const a = new Uint8Array(BLOCK_SIZE * 2);
  const b = new Uint8Array(BLOCK_SIZE * 2 + 1);
  await expectError("LENGTH_MISMATCH", () => buildPlan(a, b));
  const c = new Uint8Array(BLOCK_SIZE + 1);
  await expectError("BAD_SIZE", () => buildPlan(c, c));
});

await test("字面块内容只存在于计划，执行阶段不读取新包", async () => {
  const plan = await buildPlan(oldSample, newSample);
  // 即使传入的“新包”不可用，引擎仅靠计划字面块也能完成（start 只收旧包）。
  const engine = await Engine.start(oldSample, plan);
  await runToEnd(engine);
  const lit = plan.blocks.filter((b) => b.op === "literal");
  assert(lit.length === 1, "样本一个字面块");
  const bytes = base64Decode(lit[0].dataBase64);
  assert(
    bytesEqual(
      engine.machine.disk.subarray(3 * BLOCK_SIZE, 4 * BLOCK_SIZE),
      bytes
    ),
    "字面块来自计划内容"
  );
});

// ================= 汇总 =================
console.log(`\n${passed} 通过, ${failed} 失败`);
if (failed) {
  process.exit(1);
}
