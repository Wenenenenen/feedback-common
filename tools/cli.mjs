#!/usr/bin/env node
// 命令行演练器：生成计划、执行（可在指定物理动作掉电）、从现场恢复、导出成品并逐字节核对。
// 用法：
//   node tools/cli.mjs plan   <old> <new> <plan.json>
//   node tools/cli.mjs run    <old> <plan.json> <out.bin> [--crash-at N]
//   node tools/cli.mjs resume <bundle.iap1> <plan.json> <out.bin>
//   node tools/cli.mjs demo   <old> <new> <workdir>      （端到端：每个边界掉电+恢复）
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { bytesEqual, sha256Hex } from "../src/crypto.js";
import { buildPlan, planFromJson, planToJson, verifyPlan } from "../src/plan.js";
import { Engine, CrashSimulated } from "../src/engine.js";
import { encodeBundle, decodeBundle, serializeLog, deserializeLog } from "../src/bundle.js";

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "plan") return cmdPlan(args);
  if (cmd === "run") return cmdRun(args);
  if (cmd === "resume") return cmdResume(args);
  if (cmd === "demo") return cmdDemo(args);
  usage();
}

function usage() {
  console.error(`用法:
  plan   <old> <new> <plan.json>
  run    <old> <plan.json> <out.bin> [--crash-at N]
  resume <bundle.iap1> <plan.json> <out.bin>
  demo   <old> <new> <workdir>`);
  process.exit(2);
}

async function cmdPlan([oldPath, newPath, planPath]) {
  const [oldBytes, newBytes] = await Promise.all([read(oldPath), read(newPath)]);
  const plan = await buildPlan(oldBytes, newBytes);
  await ensureDir(planPath);
  await writeFile(planPath, planToJson(plan));
  console.log(JSON.stringify({
    blockCount: plan.blockCount,
    oldSha256: plan.oldSha256,
    newSha256: plan.newSha256,
    stats: plan.stats,
    planSha256: plan.planSha256,
  }, null, 2));
}

async function cmdRun([oldPath, planPath, outPath, ...rest]) {
  const crashAt = parseCrashAt(rest);
  const [oldBytes, planText] = await Promise.all([read(oldPath), read(planPath, "utf8")]);
  const plan = planFromJson(planText);
  const engine = await Engine.start(oldBytes, plan);
  const physicalCount = engine.primitives.filter((p) => p.phase === "physical").length;
  let crashed = false;
  // 每次 step 完成一个物理动作（EOF 是最后的纯日志 step），总步数 = 物理动作数 + 1。
  for (let i = 0; i < physicalCount + 1 && !engine.done; i++) {
    try {
      await engine.step({ fault: i === crashAt ? "after-physical" : null });
    } catch (e) {
      if (e instanceof CrashSimulated) {
        crashed = true;
        break;
      }
      throw e;
    }
  }
  if (crashed) {
    const bundle = await encodeBundle({
      planText,
      disk: engine.machine.disk,
      spare: engine.machine.spare,
      logText: serializeLog(engine.machine.log),
    });
    const bundlePath = outPath.replace(/\.bin$/, "") + ".crash.iap1";
    await ensureDir(bundlePath);
    await writeFile(bundlePath, bundle);
    console.log(`掉电于物理动作 #${crashAt}，现场已导出: ${bundlePath}`);
    console.log(`用 resume 子命令在新进程续跑。`);
    return;
  }
  await engine.verifyFinal();
  const out = engine.exportPackage();
  await ensureDir(outPath);
  await writeFile(outPath, out);
  console.log(`完成：${outPath}  SHA-256=${await sha256Hex(out)}`);
}

async function cmdResume([bundlePath, planPath, outPath]) {
  const [bundleBytes, planText] = await Promise.all([
    read(bundlePath),
    read(planPath, "utf8"),
  ]);
  const parsed = await decodeBundle(bundleBytes);
  const plan = planFromJson(parsed.planText);
  const engine = await Engine.open({
    disk: parsed.disk,
    plan,
    spare: parsed.spare,
    spareSha256: parsed.spare ? await sha256Hex(parsed.spare) : null,
    log: deserializeLog(parsed.logText),
  });
  let guard = 0;
  while (!engine.done) {
    await engine.step();
    if (++guard > 100000) throw new Error("步数超限");
  }
  await engine.verifyFinal();
  const out = engine.exportPackage();
  await ensureDir(outPath);
  await writeFile(outPath, out);
  console.log(`续跑完成：${outPath}  SHA-256=${await sha256Hex(out)}`);
}

// 端到端演示：对每个物理动作边界制造掉电，用独立 Engine 实例恢复，逐字节核对。
async function cmdDemo([oldPath, newPath, workdir]) {
  await mkdir(workdir, { recursive: true });
  const [oldBytes, newBytes] = await Promise.all([read(oldPath), read(newPath)]);
  const plan = await buildPlan(oldBytes, newBytes);
  const planText = planToJson(plan);
  const planPath = `${workdir}/plan.json`;
  await writeFile(planPath, planText);
  const probe = await Engine.start(oldBytes, plan);
  const physicalCount = probe.primitives.filter((p) => p.phase === "physical").length;
  console.log(`物理动作数=${physicalCount}，逐边界演练掉电/恢复...`);
  for (let k = 0; k < physicalCount; k++) {
    const engine = await Engine.start(oldBytes, plan);
    for (let i = 0; i < physicalCount; i++) {
      try {
        await engine.step({ fault: i === k ? "after-physical" : null });
      } catch (e) {
        if (!(e instanceof CrashSimulated)) throw e; else break;
      }
    }
    const bundle = await encodeBundle({
      planText,
      disk: engine.machine.disk,
      spare: engine.machine.spare,
      logText: serializeLog(engine.machine.log),
    });
    // 模拟“新页面/新进程”：只凭现场包重建，不共享任何内存状态。
    const parsed = await decodeBundle(bundle);
    const restored = await Engine.open({
      disk: parsed.disk,
      plan: planFromJson(parsed.planText),
      spare: parsed.spare,
      spareSha256: parsed.spare ? await sha256Hex(parsed.spare) : null,
      log: deserializeLog(parsed.logText),
    });
    let guard = 0;
    while (!restored.done) {
      await restored.step();
      if (++guard > 100000) throw new Error("步数超限");
    }
    const out = restored.exportPackage();
    if (!bytesEqual(out, newBytes)) {
      throw new Error(`边界 ${k} 恢复后逐字节不符`);
    }
    console.log(`  边界 #${k}: 恢复并完成，逐字节核对通过`);
  }
  console.log("全部边界演练通过。");
}

function parseCrashAt(rest) {
  const idx = rest.indexOf("--crash-at");
  if (idx === -1) return -1;
  const v = Number(rest[idx + 1]);
  if (!Number.isInteger(v) || v < 0) throw new Error("--crash-at 需要非负整数");
  return v;
}

async function read(p, enc) {
  const b = await readFile(p);
  return enc ? b.toString(enc) : new Uint8Array(b);
}
async function ensureDir(p) {
  await mkdir(dirname(p), { recursive: true });
}

main().catch((e) => {
  console.error(`${e.code ? "[" + e.code + "] " : ""}${e.message}`);
  process.exit(1);
});
