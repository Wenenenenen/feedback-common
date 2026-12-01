// 单备用区调度器。
//
// 依赖关系：每个 copy 目标 t 需要源块 s 的“当前内容”；一旦 t 被改写，
// 所有仍以 t 为源的复制都将失败。因此 refs[i] = 待处理 copy 中以 i 为源的数量，
// 只有 refs[target] === 0 的目标才允许改写（贪心阶段可直接写）。
//
// 当没有任何可写目标却还有待处理块时，剩余 copy 必然全部落在有向环上
// （每个节点出度 1 的图，无入度 0 节点则每个节点都在环上）。
// 拆环：取环上块号最小者 L，先把 L 的原始内容写入备用区，随后沿环
// 逐个“用后继的当前内容覆盖前驱”，最后一个节点从备用区取回 L 的内容，再释放备用区。

export class SchedulerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SchedulerError";
    this.code = code;
  }
}

export function buildSchedule(plan) {
  const n = plan.blockCount;
  const byTarget = new Map();
  for (const b of plan.blocks) {
    if (b.op !== "keep") byTarget.set(b.target, b);
  }

  // 依赖边（供网页“依赖视图”展示）。
  const edges = plan.blocks
    .filter((b) => b.op === "copy")
    .map((b) => ({ source: b.source, target: b.target }));

  const refs = new Array(n).fill(0);
  for (const b of byTarget.values()) {
    if (b.op === "copy") refs[b.source]++;
  }

  const pending = new Set(byTarget.keys());
  const eligible = [];
  for (const t of pending) {
    if (refs[t] === 0) eligible.push(t);
  }
  eligible.sort((a, b) => a - b);

  const steps = [];
  const cycles = [];
  let spillActive = false;

  function removeTarget(t) {
    pending.delete(t);
    const b = byTarget.get(t);
    if (b.op === "copy") {
      refs[b.source]--;
      if (refs[b.source] < 0) {
        throw new SchedulerError("INTERNAL", "引用计数变为负数，调度器内部错误");
      }
      // 只有待处理块才需要重新评估资格。
      if (pending.has(b.source) && refs[b.source] === 0) {
        insertSorted(eligible, b.source);
      }
    }
  }

  while (pending.size > 0) {
    // ---- 阶段 1：所有可安全改写的目标，按块号顺序处理 ----
    while (eligible.length > 0) {
      const t = eligible.shift();
      if (!pending.has(t)) continue;
      const b = byTarget.get(t);
      if (b.op === "literal") {
        steps.push({ type: "write", target: t, kind: "literal" });
      } else {
        // 安全不变量：源内容必须仍然完好。源若也是待处理块，它必然还没被写
        // （否则它的 refs 已归零才会被写，而本块还在引用它，矛盾）。
        steps.push({ type: "write", target: t, kind: "copy", source: b.source });
      }
      removeTarget(t);
    }

    if (pending.size === 0) break;

    // ---- 阶段 2：剩余节点全部在环上，拆一个环 ----
    if (spillActive) {
      throw new SchedulerError("INTERNAL", "备用区尚未释放就尝试第二次拆环");
    }
    const start = minOfSet(pending);
    const ring = [start];
    let cur = byTarget.get(start);
    if (cur.op !== "copy") {
      throw new SchedulerError("INTERNAL", "无资格可写的非 copy 节点不应存在");
    }
    let nxt = cur.source;
    while (nxt !== start) {
      if (!pending.has(nxt)) {
        throw new SchedulerError("INTERNAL", "环追踪离开待处理集合，调度器内部错误");
      }
      ring.push(nxt);
      const nb = byTarget.get(nxt);
      if (nb.op !== "copy") {
        throw new SchedulerError("INTERNAL", "环上出现非 copy 节点");
      }
      nxt = nb.source;
    }

    cycles.push({ nodes: ring.slice(), spilled: start });
    spillActive = true;
    // 单备用区旋转（保证“不读已改写旧源”）：
    //   spill(start) 把 start 原内容放进备用区。随后从 start 开始沿 source 链反向写：
    //   每一步的源 ring[i+1] 此刻都还没被改写（它要等下一步才成为目标），
    //   因此读到的必然是旧源。最后一个节点的源 start 已被改写，改从备用区取回。
    steps.push({ type: "spill", target: start });
    for (let i = 0; i < ring.length - 1; i++) {
      steps.push({
        type: "write",
        target: ring[i],
        kind: "copy",
        source: ring[i + 1],
        inCycle: true,
      });
      removeTarget(ring[i]);
    }
    const last = ring[ring.length - 1];
    steps.push({
      type: "write",
      target: last,
      kind: "copy",
      source: start,
      fromSpare: true,
      inCycle: true,
    });
    removeTarget(last);
    steps.push({ type: "release" });
    spillActive = false;
  }

  if (pending.size !== 0 || refs.some((r) => r !== 0)) {
    throw new SchedulerError("INTERNAL", "调度结束后仍有未处理引用");
  }

  return { steps, edges, cycles };
}

function insertSorted(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, v);
}

function minOfSet(set) {
  let m = Infinity;
  for (const v of set) if (v < m) m = v;
  return m;
}
