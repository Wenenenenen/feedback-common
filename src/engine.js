// 演练引擎：把调度步骤展开为四类独立持久动作，并在任意两步间支持停机续跑。
//
// 持久动作（每个物理动作与其进度记录严格分离，中间可停机）：
//   1. 写备用区 writeSpare  -> 记 SPILL
//   2. 写目标   writeBlock  -> 记 WROTE
//   3. 记进度（每条日志的追加本身就是一次持久化）
//   4. 释放备用区 releaseSpare -> 记 RELEASED
// 全部步骤完成后追加 EOF 记录，标记干净结束。
//
// 日志只含元数据：序号、类型、块号、源块号、内容哈希、链哈希；绝不含块内容。

import { base64Decode, bytesEqual, canonicalStringify, sha256Hex, sha256Text } from "./crypto.js";
import { Machine, MachineError } from "./machine.js";
import { verifyPlan } from "./plan.js";
import { buildSchedule } from "./scheduler.js";

export class EngineError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
}

// 模拟“掉电”：物理动作已完成、进度尚未记录时抛出，调用方随后只能重新 open。
export class CrashSimulated extends Error {
  constructor() {
    super("模拟掉电：物理写入已完成，进度未记录");
    this.name = "CrashSimulated";
    this.code = "CRASH_SIMULATED";
  }
}

const RECORD_KEYS = {
  SPILL: ["seq", "type", "stepIndex", "target", "sha256", "prev", "digest"],
  WROTE: [
    "seq",
    "type",
    "stepIndex",
    "target",
    "kind",
    "source",
    "fromSpare",
    "sha256",
    "prev",
    "digest",
  ],
  RELEASED: ["seq", "type", "stepIndex", "prev", "digest"],
  EOF: ["seq", "type", "prev", "digest"],
};

function recordDigestText(rec) {
  const { digest, ...rest } = rec;
  return canonicalStringify(rest);
}

async function digestOf(rec) {
  return sha256Text(recordDigestText(rec));
}

// 把调度步骤展开为期望的持久动作序列（物理动作 + 对应日志记录配对）。
function expandPrimitives(steps) {
  const out = [];
  let logIndex = 0;
  const tag = (p) => {
    if (p.phase === "log") p.logIndex = logIndex++;
    return p;
  };
  steps.forEach((step, stepIndex) => {
    if (step.type === "spill") {
      const phys = tag({ stepIndex, phase: "physical", kind: "spill", step });
      const logP = tag({ stepIndex, phase: "log", recordType: "SPILL", step });
      phys.logPrim = logP;
      out.push(phys, logP);
    } else if (step.type === "write") {
      const phys = tag({ stepIndex, phase: "physical", kind: "write", step });
      const logP = tag({ stepIndex, phase: "log", recordType: "WROTE", step });
      phys.logPrim = logP;
      out.push(phys, logP);
    } else if (step.type === "release") {
      const phys = tag({ stepIndex, phase: "physical", kind: "release", step });
      const logP = tag({ stepIndex, phase: "log", recordType: "RELEASED", step });
      phys.logPrim = logP;
      out.push(phys, logP);
    } else {
      throw new EngineError("INTERNAL", `未知步骤类型: ${step.type}`);
    }
  });
  out.push(tag({ stepIndex: -1, phase: "log", recordType: "EOF", step: null }));
  return out;
}

// 给定已持久化的日志条数，返回下一个待执行 primitive（物理或 EOF 日志）。
function primitiveAtLogCursor(primitives, logCount) {
  const logPrims = primitives.filter((p) => p.phase === "log");
  const nextLog = logPrims[logCount];
  if (!nextLog) return null;
  if (nextLog.recordType === "EOF") return nextLog;
  // 物理 primitive 紧邻其配对日志之前。
  const idx = primitives.indexOf(nextLog);
  return primitives[idx - 1];
}

export class Engine {
  constructor(machine, plan, schedule, primitives) {
    this.machine = machine;
    this.plan = plan;
    this.schedule = schedule;
    this.primitives = primitives;
    // blocks 是按 target 排列的条目数组，但统一用 target 索引表更稳妥。
    this.blockByTarget = new Map(plan.blocks.map((b) => [b.target, b]));
    this.literalBytes = new Map();
    for (const b of plan.blocks) {
      if (b.op === "literal") {
        this.literalBytes.set(b.target, base64Decode(b.dataBase64));
      }
    }
  }

  // 全新开始：先验计划，再核对旧包整体哈希；不符则拒绝，不触碰任何数据。
  static async start(oldBytes, plan) {
    await verifyPlan(plan);
    const oldHash = await sha256Hex(oldBytes);
    if (oldHash !== plan.oldSha256) {
      throw new EngineError(
        "OLD_MISMATCH",
        "旧包 SHA-256 与计划记录不符，拒绝执行（现场保持不变）"
      );
    }
    if (oldBytes.length !== plan.blockCount * plan.blockSize) {
      throw new EngineError("BAD_SIZE", "旧包长度与计划块数不匹配");
    }
    const schedule = buildSchedule(plan);
    const machine = Machine.fromOld(oldBytes, plan.blockSize);
    const engine = new Engine(machine, plan, schedule, expandPrimitives(schedule.steps));
    engine.assertLiterals();
    return engine;
  }

  // 从现场恢复：计划、磁盘、备用区、日志全部重新对账。
  // 任何截断/篡改/状态不一致都抛 EngineError，调用方必须保留当前项目原样。
  static async open({ disk, plan, spare, spareSha256, log }) {
    await verifyPlan(plan);
    const schedule = buildSchedule(plan);
    const primitives = expandPrimitives(schedule.steps);
    const blockByTarget = new Map(plan.blocks.map((b) => [b.target, b]));
    // 先做纯结构校验（不触碰物理状态），通过后才把日志装进机器。
    const safeLog = Engine.validateLogShape(log, primitives, plan, blockByTarget);
    const machine = new Machine({
      disk: new Uint8Array(disk),
      blockSize: plan.blockSize,
      spare: spare === null || spare === undefined ? null : new Uint8Array(spare),
      spareSha256: spareSha256 ?? null,
      log: safeLog,
    });
    // 对账读取与执行期审计隔离：审计约束只约束真实执行动作。
    machine.beginAuditSegment();

    await Engine.reconcile(machine, plan, primitives, safeLog, schedule, blockByTarget);
    const engine = new Engine(machine, plan, schedule, primitives);
    engine.assertLiterals();
    return engine;
  }

  assertLiterals() {
    // 计划自摘要已保证字面内容未被篡改；这里再逐块核对哈希，双保险。
    for (const b of this.plan.blocks) {
      if (b.op === "literal") {
        const bytes = this.literalBytes.get(b.target);
        // 异步哈希在 step() 内完成，此处只做长度防护。
        if (bytes.length !== this.plan.blockSize) {
          throw new EngineError("PLAN_INVALID", `字面块 ${b.target} 长度不符`);
        }
      }
    }
  }

  get done() {
    return this.machine.log.some((r) => r.type === "EOF");
  }

  // 下一个待完成动作（物理动作或 EOF 日志），用于网页单步按钮与状态展示。
  get nextPrimitive() {
    if (this.done) return null;
    return primitiveAtLogCursor(this.primitives, this.machine.log.length);
  }

  get progress() {
    const total = this.primitives.length;
    return { done: this.machine.log.length, total };
  }

  // 执行下一个持久动作。fault="after-physical" 时在物理写入完成、日志未追加处
  // 抛 CrashSimulated，用于演练任意两步间停机。
  async step({ fault = null } = {}) {
    if (this.done) throw new EngineError("ALREADY_DONE", "计划已执行完毕");
    const prim = this.nextPrimitive;
    if (!prim) throw new EngineError("INTERNAL", "缺少 EOF 却找不到下一动作");
    const m = this.machine;

    if (prim.phase === "log") {
      // 纯日志动作（EOF）：追加本身就是持久化，没有“物理先于日志”的窗口。
      await this.appendRecordFor(prim);
      return { kind: "log", recordType: prim.recordType };
    }

    if (prim.kind === "spill") {
      const { target } = prim.step;
      const data = m.readBlock(target);
      const h = await sha256Hex(data);
      if (h !== this.plan.oldBlockSha256[target]) {
        throw new EngineError(
          "SOURCE_OVERWRITTEN",
          `拆环源块 ${target} 内容与旧包哈希不符，拒绝写入备用区`
        );
      }
      m.writeSpare(data);
      m.spareSha256 = h;
      if (fault === "after-physical") throw new CrashSimulated();
      await this.appendRecordFor(prim.logPrim);
      return { kind: "spill", target };
    }

    if (prim.kind === "release") {
      m.releaseSpare();
      if (fault === "after-physical") throw new CrashSimulated();
      await this.appendRecordFor(prim.logPrim);
      return { kind: "release" };
    }

    // kind === "write"
    const step = prim.step;
    const { target } = step;
    let data;
    let writtenHash;
    if (step.kind === "literal") {
      data = this.literalBytes.get(target);
      writtenHash = await sha256Hex(data);
      if (writtenHash !== this.blockByTarget.get(target).sha256) {
        throw new EngineError("PLAN_TAMPERED", `字面块 ${target} 哈希不符`);
      }
    } else if (step.fromSpare) {
      data = m.readSpare();
      writtenHash = await sha256Hex(data);
      const expect = this.plan.oldBlockSha256[step.source];
      if (writtenHash !== expect) {
        throw new EngineError(
          "STATE_MISMATCH",
          `备用区内容哈希不符，无法完成块 ${target} 的环收尾`
        );
      }
    } else {
      // 关键保护：复制前先哈希源块，绝不读取已被改写的旧源。
      const candidate = m.readBlock(step.source);
      const h = await sha256Hex(candidate);
      if (h !== this.blockByTarget.get(target).sha256) {
        throw new EngineError(
          "SOURCE_OVERWRITTEN",
          `块 ${target} 的复制源 ${step.source} 已被改写或损坏，拒绝复制`
        );
      }
      data = candidate;
      writtenHash = h;
    }
    m.writeBlock(target, data);
    if (fault === "after-physical") throw new CrashSimulated();
    await this.appendRecordFor(prim.logPrim, writtenHash);
    return { kind: "write", target };
  }

  async appendRecordFor(prim, writtenHash) {
    const m = this.machine;
    const seq = m.log.length + 1;
    const prev = m.log.length === 0 ? null : m.log[m.log.length - 1].digest;
    const step = prim.step;
    let rec;
    if (prim.recordType === "SPILL") {
      rec = {
        seq,
        type: "SPILL",
        stepIndex: prim.stepIndex,
        target: step.target,
        sha256: m.spareSha256,
        prev,
      };
    } else if (prim.recordType === "WROTE") {
      const hash = writtenHash ?? this.blockByTarget.get(step.target).sha256;
      rec = {
        seq,
        type: "WROTE",
        stepIndex: prim.stepIndex,
        target: step.target,
        kind: step.kind,
        source: step.kind === "copy" ? step.source : null,
        fromSpare: step.kind === "copy" && !!step.fromSpare,
        sha256: hash,
        prev,
      };
    } else if (prim.recordType === "RELEASED") {
      rec = { seq, type: "RELEASED", stepIndex: prim.stepIndex, prev };
    } else if (prim.recordType === "EOF") {
      rec = { seq, type: "EOF", prev };
    } else {
      throw new EngineError("INTERNAL", "未知记录类型");
    }
    rec.digest = await digestOf(rec);
    this.assertRecordShape(rec);
    m.appendLog(rec);
  }

  assertRecordShape(rec) {
    const allowed = RECORD_KEYS[rec.type];
    if (!allowed) throw new EngineError("LOG_TRUNCATED", `未知日志记录类型: ${rec.type}`);
    const keys = Object.keys(rec).sort();
    const expect = allowed.slice().sort();
    if (keys.length !== expect.length || keys.some((k, i) => k !== expect[i])) {
      throw new EngineError("LOG_TRUNCATED", `日志记录 ${rec.seq} 字段非法`);
    }
  }

  // ---------- 日志结构与哈希链校验（不触碰物理状态） ----------
  static validateLogShape(log, primitives, plan, blockByTarget) {
    if (!Array.isArray(log)) {
      throw new EngineError("LOG_TRUNCATED", "进度日志不是数组（可能截断）");
    }
    // 日志记录与 log 类 primitive 一一对应（物理 primitive 不在日志里占号）。
    const logPrims = primitives.filter((p) => p.phase === "log");
    let prev = null;
    let sawEof = false;
    for (let i = 0; i < log.length; i++) {
      const rec = log[i];
      if (!rec || typeof rec !== "object") {
        throw new EngineError("LOG_TRUNCATED", `第 ${i + 1} 条日志损坏`);
      }
      const allowed = RECORD_KEYS[rec.type];
      if (!allowed) {
        throw new EngineError("LOG_TRUNCATED", `未知日志记录类型: ${rec.type}`);
      }
      const keys = Object.keys(rec).sort();
      const expect = allowed.slice().sort();
      if (keys.length !== expect.length || keys.some((k, j) => k !== expect[j])) {
        throw new EngineError("LOG_TRUNCATED", `日志记录 ${i + 1} 字段非法`);
      }
      if (rec.seq !== i + 1) {
        throw new EngineError("LOG_TRUNCATED", `日志序号不连续（期望 ${i + 1}）`);
      }
      if (rec.prev !== prev) {
        throw new EngineError("LOG_CHAIN_BROKEN", `日志记录 ${rec.seq} 前驱哈希不匹配`);
      }
      const prim = logPrims[i];
      if (!prim || prim.recordType !== rec.type) {
        throw new EngineError("LOG_TRUNCATED", `日志记录 ${rec.seq} 与计划步骤不匹配`);
      }
      if (rec.type !== "EOF" && rec.stepIndex !== prim.stepIndex) {
        throw new EngineError("LOG_TRUNCATED", `日志记录 ${rec.seq} 步骤索引不匹配`);
      }
      if (rec.type === "SPILL" && rec.target !== prim.step.target) {
        throw new EngineError("LOG_TRUNCATED", "SPILL 目标与计划不符");
      }
      if (rec.type === "WROTE") {
        if (rec.target !== prim.step.target) {
          throw new EngineError("LOG_TRUNCATED", "WROTE 目标与计划不符");
        }
        if (rec.kind !== prim.step.kind) {
          throw new EngineError("LOG_TRUNCATED", "WROTE 类型与计划不符");
        }
        if (rec.sha256 !== blockByTarget.get(rec.target).sha256) {
          throw new EngineError("LOG_CHAIN_BROKEN", `WROTE 记录 ${rec.seq} 内容哈希与计划不符`);
        }
      }
      if (rec.type === "SPILL" && rec.sha256 !== plan.oldBlockSha256[rec.target]) {
        throw new EngineError("LOG_CHAIN_BROKEN", "SPILL 记录的备用块哈希与旧包不符");
      }
      prev = rec.digest;
      if (rec.type === "EOF") {
        sawEof = true;
        if (i !== log.length - 1) {
          throw new EngineError("LOG_TRUNCATED", "EOF 之后仍有日志记录");
        }
      }
    }
    if (sawEof && log.length !== logPrims.length) {
      throw new EngineError("LOG_TRUNCATED", "EOF 位置与计划动作数不符");
    }
    return log;
  }

  // ---------- 物理对账 + “已写未记”自动补记 ----------
  static async reconcile(machine, plan, primitives, log, schedule, blockByTarget) {
    // 先重算每条 digest（validateLogShape 已验结构与链）。
    let prev = null;
    for (const rec of log) {
      const expectDigest = await digestOf(rec);
      if (expectDigest !== rec.digest) {
        throw new EngineError("LOG_CHAIN_BROKEN", `日志记录 ${rec.seq} 摘要不符（截断或篡改）`);
      }
      if (rec.prev !== prev) {
        throw new EngineError("LOG_CHAIN_BROKEN", `日志记录 ${rec.seq} 链断裂`);
      }
      prev = rec.digest;
    }

    const written = new Set();
    let spareState = "empty"; // empty | occupied
    for (const rec of log) {
      if (rec.type === "SPILL") {
        spareState = "occupied";
      } else if (rec.type === "RELEASED") {
        spareState = "empty";
      } else if (rec.type === "WROTE") {
        written.add(rec.target);
      }
    }

    const logPrims = primitives.filter((p) => p.phase === "log");
    const nextLogRecord = () => logPrims[machine.log.length] ?? null;

    // ---- 阶段 A：先识别并补记“物理已完成、日志未追加”的掉电点 ----
    // A1) 备用区：物理占用与日志记录不一致的两种掉电。
    const nextLog = nextLogRecord();
    if (machine.spareOccupied && spareState === "empty") {
      // 备用区有内容但无记录：只可能是 SPILL 物理完成后掉电。
      if (!nextLog || nextLog.recordType !== "SPILL") {
        throw new EngineError("SPARE_STATE", "备用区出现无法解释的占用块，拒绝续跑");
      }
      const h = await sha256Hex(machine.peekSpare());
      if (h !== plan.oldBlockSha256[nextLog.step.target]) {
        throw new EngineError("SPARE_STATE", "备用区内容与待完成 SPILL 不符，拒绝续跑");
      }
      machine.spareSha256 = h;
      await Engine.rollForward(machine, nextLog, plan, blockByTarget);
    } else if (!machine.spareOccupied && spareState === "occupied") {
      // 日志说占用但物理为空：只可能是 RELEASE 物理完成后掉电。
      if (!nextLog || nextLog.recordType !== "RELEASED") {
        throw new EngineError("SPARE_STATE", "备用区为空但日志显示占用，状态无法解释");
      }
      await Engine.rollForward(machine, nextLog, plan, blockByTarget);
    }

    // A2) 目标“已写未记”：物理块恰好是计划的新内容时补记；既非旧也非新则拒绝。
    // 补记可能连续发生（spill 补记后游标推进到 WROTE），循环处理直到稳定。
    for (;;) {
      const afterLog = nextLogRecord();
      if (!afterLog || afterLog.recordType !== "WROTE") break;
      const t = afterLog.step.target;
      const h = await sha256Hex(machine.peekBlock(t));
      if (h === blockByTarget.get(t).sha256) {
        await Engine.rollForward(machine, afterLog, plan, blockByTarget);
      } else if (h !== plan.oldBlockSha256[t]) {
        throw new EngineError(
          "STATE_MISMATCH",
          `块 ${t} 既非旧内容也非目标内容，写入中途损坏，拒绝续跑`
        );
      } else {
        // 仍是旧内容：物理写入根本没开始，正常从物理动作重做即可。
        break;
      }
    }

    // ---- 阶段 B：补记稳定后，严格核对所有“已记录”的物理结果真实存在且内容正确 ----
    // 备用区的当前物理状态只由“最后一条 SPILL/RELEASED 记录”决定（多环时历史记录已失效）。
    let lastSpillEvent = null; // { index, record }
    for (let i = 0; i < machine.log.length; i++) {
      const t = machine.log[i].type;
      if (t === "SPILL" || t === "RELEASED") lastSpillEvent = { index: i, record: machine.log[i] };
    }
    for (let idx = 0; idx < machine.log.length; idx++) {
      const rec = machine.log[idx];
      if (rec.type === "WROTE") {
        const h = await sha256Hex(machine.peekBlock(rec.target));
        if (h !== rec.sha256) {
          throw new EngineError(
            "STATE_MISMATCH",
            `块 ${rec.target} 已记录写入但物理内容不符（损坏或被外部改动）`
          );
        }
      } else if (rec.type === "SPILL" && lastSpillEvent && idx === lastSpillEvent.index) {
        // 最后一条备用区事件是 SPILL：当前备用区必须占用且内容匹配。
        if (!machine.spareOccupied) {
          throw new EngineError("STATE_MISMATCH", `备用区已记录块 ${rec.target} 却为空`);
        }
        const h = await sha256Hex(machine.peekSpare());
        if (h !== rec.sha256) {
          throw new EngineError("STATE_MISMATCH", "备用区物理内容与 SPILL 记录不符");
        }
      } else if (rec.type === "RELEASED" && lastSpillEvent && idx === lastSpillEvent.index) {
        // 最后一条备用区事件是 RELEASED：当前备用区必须为空。
        if (machine.spareOccupied) {
          throw new EngineError("STATE_MISMATCH", "已记录释放但备用区仍占用");
        }
      }
    }

    // ---- 阶段 C：所有无写入记录、且未被 spill 进备用区的块必须保持旧包原内容 ----
    // 已 spill 未 release 的块，其权威副本在备用区，磁盘原内容不作为判定依据。
    const finalWritten = new Set(
      machine.log.filter((r) => r.type === "WROTE").map((r) => r.target)
    );
    const spilledSet = new Set();
    for (const r of machine.log) {
      if (r.type === "SPILL") spilledSet.add(r.target);
      if (r.type === "RELEASED") spilledSet.clear();
    }
    for (let t = 0; t < plan.blockCount; t++) {
      if (finalWritten.has(t) || spilledSet.has(t)) continue;
      const h = await sha256Hex(machine.peekBlock(t));
      if (h !== plan.oldBlockSha256[t]) {
        throw new EngineError(
          "STATE_MISMATCH",
          `块 ${t} 无写入记录但内容已偏离旧包（写后未记且无法识别，拒绝猜测）`
        );
      }
    }

    // 5) 续跑后若已到 EOF，做最终整包校验。
    if (machine.log.some((r) => r.type === "EOF")) {
      const full = await sha256Hex(machine.disk);
      if (full !== plan.newSha256) {
        throw new EngineError("FINAL_MISMATCH", "EOF 已记录但整包哈希与新版不符");
      }
      if (machine.spareOccupied) {
        throw new EngineError("STATE_MISMATCH", "计划完成但备用区未释放");
      }
    }
  }

  // 补记一条物理上已完成的动作（仅在 reconcile 中使用）。
  static async rollForward(machine, prim, plan, blockByTarget) {
    const seq = machine.log.length + 1;
    const prev = machine.log.length === 0 ? null : machine.log[machine.log.length - 1].digest;
    let rec;
    if (prim.recordType === "SPILL") {
      rec = {
        seq,
        type: "SPILL",
        stepIndex: prim.stepIndex,
        target: prim.step.target,
        sha256: machine.spareSha256,
        prev,
      };
    } else if (prim.recordType === "WROTE") {
      const step = prim.step;
      rec = {
        seq,
        type: "WROTE",
        stepIndex: prim.stepIndex,
        target: step.target,
        kind: step.kind,
        source: step.kind === "copy" ? step.source : null,
        fromSpare: step.kind === "copy" && !!step.fromSpare,
        sha256: blockByTarget.get(step.target).sha256,
        prev,
      };
    } else if (prim.recordType === "RELEASED") {
      rec = { seq, type: "RELEASED", stepIndex: prim.stepIndex, prev };
    } else {
      throw new EngineError("INTERNAL", "无法补记该动作");
    }
    rec.digest = await digestOf(rec);
    machine.appendLog(rec);
  }

  // 最终校验：整包哈希 + 逐块哈希 + 备用区已释放 + EOF。
  async verifyFinal() {
    if (!this.done) throw new EngineError("NOT_DONE", "计划尚未执行完毕");
    const full = await sha256Hex(this.machine.disk);
    if (full !== this.plan.newSha256) {
      throw new EngineError("FINAL_MISMATCH", "整包 SHA-256 与新版不符");
    }
    for (let t = 0; t < this.plan.blockCount; t++) {
      const h = await sha256Hex(this.machine.peekBlock(t));
      if (h !== this.blockByTarget.get(t).sha256) {
        throw new EngineError("FINAL_MISMATCH", `块 ${t} 哈希与计划目标不符`);
      }
    }
    if (this.machine.spareOccupied) {
      throw new EngineError("STATE_MISMATCH", "备用区未释放");
    }
    return { ok: true, newSha256: full };
  }

  // 导出成品包：调用方应再与新包逐字节比对（测试与网页都做这一步）。
  exportPackage() {
    if (!this.done) throw new EngineError("NOT_DONE", "未完成，不能导出包");
    return this.machine.disk.slice();
  }
}
