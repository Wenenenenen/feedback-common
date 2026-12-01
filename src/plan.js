// 计划生成与校验。计划是执行前生成的静态文件，执行阶段只读取、不修改。
// 块分类规则（逐块）：
//   1. 新旧同位置内容完全一致 -> keep
//   2. 否则在旧包中找内容完全相同的块，取块号最小者 -> copy
//   3. 旧包中没有任何同内容块 -> literal（字面块内容随计划携带）
// 计划同时给出旧包与新包整体 SHA-256，旧版不符时演练器拒绝执行。

import {
  base64Decode,
  base64Encode,
  bytesEqual,
  canonicalStringify,
  sha256Bytes,
  sha256Hex,
  sha256Text,
  toHex,
} from "./crypto.js";

export const BLOCK_SIZE = 4096;
export const MAX_BLOCKS = 16384;

export class PlanError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PlanError";
    this.code = code;
  }
}

export function validateInputs(oldBytes, newBytes) {
  if (oldBytes.length !== newBytes.length) {
    throw new PlanError(
      "LENGTH_MISMATCH",
      `包长度不等：旧 ${oldBytes.length} 字节，新 ${newBytes.length} 字节`
    );
  }
  if (oldBytes.length === 0 || oldBytes.length % BLOCK_SIZE !== 0) {
    throw new PlanError("BAD_SIZE", `包长度必须是 ${BLOCK_SIZE} 字节的整数倍`);
  }
  const count = oldBytes.length / BLOCK_SIZE;
  if (count > MAX_BLOCKS) {
    throw new PlanError("TOO_MANY_BLOCKS", `块数 ${count} 超过上限 ${MAX_BLOCKS}`);
  }
  return count;
}

// 计算每个块的 SHA-256。
export async function blockHashes(data, blockCount) {
  const hashes = [];
  const hexes = [];
  for (let i = 0; i < blockCount; i++) {
    const blk = data.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE);
    const h = await sha256Bytes(blk);
    hashes.push(h);
    hexes.push(toHex(h));
  }
  return { hashes, hexes };
}

// 旧包哈希 -> 块号最小的块（同时保存该块字节，做最终的内容比对，哈希只做索引）。
function buildOldIndex(oldBytes, oldHexes, blockCount) {
  const byHash = new Map();
  for (let i = 0; i < blockCount; i++) {
    const key = oldHexes[i];
    if (!byHash.has(key)) byHash.set(key, i);
  }
  return {
    smallestOf(hashHex) {
      return byHash.has(hashHex) ? byHash.get(hashHex) : -1;
    },
  };
}

export async function buildPlan(oldBytes, newBytes) {
  const blockCount = validateInputs(oldBytes, newBytes);
  const [{ hexes: oldHex }, { hexes: newHex }] = await Promise.all([
    blockHashes(oldBytes, blockCount),
    blockHashes(newBytes, blockCount),
  ]);
  const [oldSha256, newSha256] = await Promise.all([
    sha256Hex(oldBytes),
    sha256Hex(newBytes),
  ]);

  const oldIndex = buildOldIndex(oldBytes, oldHex, blockCount);
  const blocks = [];
  let keepCount = 0;
  let copyCount = 0;
  let literalCount = 0;

  for (let target = 0; target < blockCount; target++) {
    if (oldHex[target] === newHex[target]) {
      // 哈希相同仍逐字节确认（哈希只是索引，内容一致才允许 keep）。
      const same = bytesEqual(
        oldBytes.subarray(target * BLOCK_SIZE, (target + 1) * BLOCK_SIZE),
        newBytes.subarray(target * BLOCK_SIZE, (target + 1) * BLOCK_SIZE)
      );
      if (same) {
        blocks.push({ target, op: "keep", sha256: newHex[target] });
        keepCount++;
        continue;
      }
    }
    const source = oldIndex.smallestOf(newHex[target]);
    if (source >= 0) {
      // 再次逐字节确认，避免哈希碰撞把不同内容当成可复制。
      const same = bytesEqual(
        oldBytes.subarray(source * BLOCK_SIZE, (source + 1) * BLOCK_SIZE),
        newBytes.subarray(target * BLOCK_SIZE, (target + 1) * BLOCK_SIZE)
      );
      if (same) {
        blocks.push({ target, op: "copy", source, sha256: newHex[target] });
        copyCount++;
        continue;
      }
    }
    const literal = newBytes.subarray(
      target * BLOCK_SIZE,
      (target + 1) * BLOCK_SIZE
    );
    blocks.push({
      target,
      op: "literal",
      sha256: newHex[target],
      // 字面内容存计划（计划是独立文件，不是进度日志）；日志永不存内容。
      dataBase64: base64Encode(literal),
    });
    literalCount++;
  }

  const plan = {
    magic: "INPLACE-ASSET-PATCH/PLAN",
    version: 1,
    blockSize: BLOCK_SIZE,
    blockCount,
    oldSha256,
    newSha256,
    // 旧包逐块哈希：恢复时用于核对“未写块仍是原内容”和备用区内容。
    oldBlockSha256: oldHex,
    stats: {
      keep: keepCount,
      copy: copyCount,
      literal: literalCount,
    },
    blocks,
  };
  plan.planSha256 = await sha256Text(planDigestText(plan));
  return plan;
}

// 摘要文本不包含 planSha256 自身，避免自指。
export function planDigestText(plan) {
  const { planSha256, ...rest } = plan;
  return canonicalStringify(rest);
}

// 严格校验计划结构与自摘要。不检查物理磁盘（那是引擎恢复时的职责）。
export async function verifyPlan(plan) {
  if (!plan || typeof plan !== "object") {
    throw new PlanError("PLAN_INVALID", "计划不是对象");
  }
  if (plan.magic !== "INPLACE-ASSET-PATCH/PLAN" || plan.version !== 1) {
    throw new PlanError("PLAN_INVALID", "计划 magic/version 不符");
  }
  if (plan.blockSize !== BLOCK_SIZE) {
    throw new PlanError("BAD_SIZE", `计划块大小不是 ${BLOCK_SIZE}`);
  }
  if (
    !Number.isInteger(plan.blockCount) ||
    plan.blockCount <= 0 ||
    plan.blockCount > MAX_BLOCKS
  ) {
    throw new PlanError("TOO_MANY_BLOCKS", "计划块数非法");
  }
  if (!isHex64(plan.oldSha256) || !isHex64(plan.newSha256) || !isHex64(plan.planSha256)) {
    throw new PlanError("PLAN_INVALID", "计划哈希字段非法");
  }
  if (
    !Array.isArray(plan.oldBlockSha256) ||
    plan.oldBlockSha256.length !== plan.blockCount ||
    plan.oldBlockSha256.some((h) => !isHex64(h))
  ) {
    throw new PlanError("PLAN_INVALID", "旧包逐块哈希非法");
  }
  if (!Array.isArray(plan.blocks) || plan.blocks.length !== plan.blockCount) {
    throw new PlanError("PLAN_INVALID", "计划块条目数量不符");
  }
  const seen = new Set();
  for (const b of plan.blocks) {
    if (!b || typeof b !== "object") throw new PlanError("PLAN_INVALID", "块条目非法");
    const { target, op, sha256 } = b;
    if (!Number.isInteger(target) || target < 0 || target >= plan.blockCount) {
      throw new PlanError("PLAN_INVALID", "目标块号非法");
    }
    if (seen.has(target)) throw new PlanError("PLAN_INVALID", "目标块号重复");
    seen.add(target);
    if (!isHex64(sha256)) throw new PlanError("PLAN_INVALID", "块哈希非法");
    if (op === "keep") {
      if ("source" in b || "dataBase64" in b)
        throw new PlanError("PLAN_INVALID", "keep 块携带了多余字段");
    } else if (op === "copy") {
      if (
        !Number.isInteger(b.source) ||
        b.source < 0 ||
        b.source >= plan.blockCount
      ) {
        throw new PlanError("PLAN_INVALID", "copy 源块号非法");
      }
      if ("dataBase64" in b)
        throw new PlanError("PLAN_INVALID", "copy 块携带了字面值");
    } else if (op === "literal") {
      if (typeof b.dataBase64 !== "string")
        throw new PlanError("PLAN_INVALID", "literal 块缺少内容");
      const decoded = base64Decode(b.dataBase64);
      if (decoded.length !== BLOCK_SIZE)
        throw new PlanError("PLAN_INVALID", "字面块长度不符");
    } else {
      throw new PlanError("PLAN_INVALID", `未知块操作: ${op}`);
    }
  }
  const expect = await sha256Text(planDigestText(plan));
  if (expect !== plan.planSha256) {
    throw new PlanError("PLAN_TAMPERED", "计划自摘要不符，计划被截断或篡改");
  }
}

function isHex64(s) {
  return typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
}

export function planToJson(plan) {
  return JSON.stringify(plan, null, 2);
}

export function planFromJson(text) {
  let plan;
  try {
    plan = JSON.parse(text);
  } catch (e) {
    // JSON 截断/损坏
    throw new PlanError("PLAN_TRUNCATED", "计划 JSON 无法解析（截断或损坏）");
  }
  return plan;
}
