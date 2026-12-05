// 头像图集驻留回放 —— 排布引擎（不依赖 DOM，浏览器/Node 均可直接 import）
//
// 画布为整数格，原点在左上，y 向下增长，块不允许旋转。
// 每个 load 的决策顺序固定为：
//   1) 直放：原布局不动，找 min-y 再 min-x 的空位；
//   2) 重排：在副本上重排（锁块钉在原位），成功才整体提交；
//   3) 淘汰：按 LRU（lastUsed 升序，平局按 id 升序）逐个临时删除未锁块，
//      每删一个都重走 直放->重排；全部失败则所有临时删除回滚，整次 load 失败。
// 任何试排都在副本上完成，失败不会留下任何挪位。

export class AtlasError extends Error {}

function compareId(a, b) {
  const na = typeof a === 'number' && Number.isFinite(a);
  const nb = typeof b === 'number' && Number.isFinite(b);
  if (na && nb) return a < b ? -1 : a > b ? 1 : 0;
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

// 重排顺序键：面积降序，同面积按编号升序
function repackBefore(b1, b2) {
  const a1 = b1.w * b1.h, a2 = b2.w * b2.h;
  if (a1 !== a2) return a2 - a1;
  return compareId(b1.id, b2.id);
}

export class AtlasEngine {
  constructor(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new AtlasError('画布宽高必须是正整数');
    }
    if (width > 64 || height > 64) {
      throw new AtlasError('画布边长最多 64 格');
    }
    this.W = width;
    this.H = height;
    this.blocks = new Map(); // id -> {id, w, h, x, y, locked, lastUsed}
    this.grid = new Uint16Array(width * height); // 0 = 空，>0 = 块的临时槽号
    this.nextSlot = 1;
    this.usedArea = 0;
  }

  // ---- 快照 / 回滚 ----
  clone() {
    const e = new AtlasEngine(this.W, this.H);
    e.blocks = new Map();
    for (const [id, b] of this.blocks) e.blocks.set(id, { ...b });
    e.grid = new Uint16Array(this.grid);
    e.nextSlot = this.nextSlot;
    e.usedArea = this.usedArea;
    return e;
  }

  // ---- 格子工具 ----
  fitsAt(x, y, w, h) {
    if (x < 0 || y < 0 || x + w > this.W || y + h > this.H) return false;
    for (let yy = y; yy < y + h; yy++) {
      const row = yy * this.W;
      for (let xx = x; xx < x + w; xx++) {
        if (this.grid[row + xx] !== 0) return false;
      }
    }
    return true;
  }

  stamp(b) {
    const slot = this.nextSlot++;
    b.slot = slot;
    for (let yy = b.y; yy < b.y + b.h; yy++) {
      const row = yy * this.W;
      for (let xx = b.x; xx < b.x + b.w; xx++) this.grid[row + xx] = slot;
    }
    this.usedArea += b.w * b.h;
  }

  erase(b) {
    for (let yy = b.y; yy < b.y + b.h; yy++) {
      const row = yy * this.W;
      for (let xx = b.x; xx < b.x + b.w; xx++) this.grid[row + xx] = 0;
    }
    this.usedArea -= b.w * b.h;
  }

  // 取最小纵坐标、再取最小横坐标的可行位置；放不下返回 null。
  // 最优左上角可通过“先上滑、再左滑”到达：上滑撞顶 y=0 或某块下边缘 (b.y+b.h)，
  // 左滑撞左墙 x=0 或某块右边缘 (b.x+b.w)。故候选集为两组边缘的交点。
  findPosition(w, h) {
    if (w > this.W || h > this.H || this.usedArea + w * h > this.W * this.H) return null;
    const xs = new Set([0]);
    const ys = new Set([0]);
    for (const b of this.blocks.values()) {
      if (b.x + b.w < this.W) xs.add(b.x + b.w);
      if (b.y + b.h < this.H) ys.add(b.y + b.h);
    }
    let best = null;
    for (const y of ys) {
      if (y + h > this.H) continue;
      for (const x of xs) {
        if (x + w > this.W) continue;
        if (!this.fitsAt(x, y, w, h)) continue;
        if (best === null || y < best.y || (y === best.y && x < best.x)) best = { x, y };
      }
    }
    return best;
  }

  tryPlace(w, h) {
    const pos = this.findPosition(w, h);
    if (pos === null) return null;
    return { x: pos.x, y: pos.y };
  }

  // 整页重排（在当前实例上执行；调用方负责先 clone）。
  // 锁块钉在原位；newBlock（若有）与其余未锁块合成一个序列，
  // 按面积降序、同面积按编号升序依次放置，每个块都取 min-y 再 min-x。
  // 返回被移动的块 id -> {from:{x,y}, to:{x,y}}；newBlock 不在 moved 里。
  // 失败返回 null，调用方必须丢弃当前实例（仅在副本上调用）。
  repackWith(newBlock) {
    const all = [...this.blocks.values()];
    const locked = all.filter((b) => b.locked);
    const movable = all.filter((b) => !b.locked).map((b) => ({ ...b }));
    if (newBlock) movable.push({ ...newBlock, locked: false, lastUsed: newBlock.lastUsed ?? 0 });

    const before = new Map();
    for (const b of all) before.set(b.id, { x: b.x, y: b.y });

    const fresh = new AtlasEngine(this.W, this.H);
    for (const b of locked) {
      if (!fresh.fitsAt(b.x, b.y, b.w, b.h)) return null;
      const nb = { ...b };
      fresh.blocks.set(nb.id, nb);
      fresh.stamp(nb);
    }

    movable.sort(repackBefore);
    for (const b of movable) {
      const pos = fresh.findPosition(b.w, b.h);
      if (pos === null) return null;
      const nb = { ...b, x: pos.x, y: pos.y };
      fresh.blocks.set(nb.id, nb);
      fresh.stamp(nb);
    }

    const moved = {};
    for (const [id, from] of before) {
      const nb = fresh.blocks.get(id);
      if (nb && (nb.x !== from.x || nb.y !== from.y)) {
        moved[id] = { from, to: { x: nb.x, y: nb.y } };
      }
    }

    this.blocks = fresh.blocks;
    this.grid = fresh.grid;
    this.nextSlot = fresh.nextSlot;
    this.usedArea = fresh.usedArea;
    return moved;
  }

  addBlock(id, w, h, x, y, lastUsed) {
    const b = { id, w, h, x, y, locked: false, lastUsed, slot: 0 };
    this.blocks.set(id, b);
    this.stamp(b);
    return b;
  }

  removeBlock(id) {
    const b = this.blocks.get(id);
    if (!b) return null;
    this.erase(b);
    this.blocks.delete(id);
    return b;
  }

  lruOrder() {
    return [...this.blocks.values()]
      .filter((b) => !b.locked)
      .sort((a, b) => (a.lastUsed !== b.lastUsed ? a.lastUsed - b.lastUsed : compareId(a.id, b.id)));
  }

  // 执行一条指令。index 为指令序号（从 0 开始），用于 LRU 时间戳。
  // 返回结构化记录；失败时引擎状态与调用前完全一致。
  applyOp(op, index) {
    const base = { op: op.op, id: op.id, index, ok: false };
    if (!op || typeof op !== 'object' || typeof op.op !== 'string') {
      return { ...base, reason: '指令格式无效' };
    }
    try {
      switch (op.op) {
        case 'load': return this.doLoad(op, index);
        case 'touch': return this.doTouch(op, index);
        case 'lock': return this.doLock(op, index);
        case 'remove': return this.doRemove(op, index);
        default:
          return { ...base, reason: `未知指令类型 ${op.op}` };
      }
    } catch (err) {
      return { ...base, reason: err.message || String(err) };
    }
  }

  doLoad(op, index) {
    const id = op.id;
    const w = op.w, h = op.h;
    const rec = { op: 'load', id, index, ok: false, w, h };
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
      return { ...rec, reason: 'load 的 w/h 必须是正整数' };
    }
    if (w > this.W || h > this.H) {
      return { ...rec, reason: '块尺寸超过画布，空图也放不下' };
    }
    if (this.blocks.has(id)) {
      return { ...rec, reason: 'id 已在图中' };
    }

    // 1) 直放
    const direct = this.tryPlace(w, h);
    if (direct !== null) {
      this.addBlock(id, w, h, direct.x, direct.y, index);
      return {
        ...rec, ok: true, mode: 'direct',
        placed: { x: direct.x, y: direct.y }, moved: {}, evicted: [],
      };
    }

    // 2) 重排（副本试排，新块参与面积降序，失败零副作用）
    //    总面积都不够时重排必然失败，直接跳过昂贵的克隆与试排
    const capacity = this.W * this.H;
    if (this.usedArea + w * h <= capacity) {
      const repackClone = this.clone();
      const repackMoved = repackClone.repackWith({ id, w, h, lastUsed: index });
      if (repackMoved !== null && repackClone.blocks.has(id)) {
        const placed = { x: repackClone.blocks.get(id).x, y: repackClone.blocks.get(id).y };
        this.adopt(repackClone);
        return {
          ...rec, ok: true, mode: 'repack',
          placed, moved: repackMoved, evicted: [],
        };
      }
    }

    // 3) LRU 淘汰，逐个临时删除并在工作副本上重试（临时删除累积保留）
    const work = this.clone();
    const evicted = [];
    const candidates = work.lruOrder();
    if (candidates.length === 0) {
      return {
        ...rec, ok: false,
        reason: '画布已满且无可淘汰的未锁块',
        attemptedEvictions: [],
      };
    }
    const unlockableArea = candidates.reduce((s, b) => s + b.w * b.h, 0);
    if (this.usedArea - unlockableArea + w * h > capacity) {
      return {
        ...rec, ok: false,
        reason: '即使淘汰全部未锁块，面积仍放不下',
        attemptedEvictions: [],
      };
    }
    for (const victim of candidates) {
      const victimInfo = { ...victim };
      work.removeBlock(victim.id);
      evicted.push(victimInfo);

      // 3a) 当前工作副本上直放
      const p = work.tryPlace(w, h);
      if (p !== null) {
        work.addBlock(id, w, h, p.x, p.y, index);
        const moved = this.diffMoves(work);
        this.adopt(work);
        return {
          ...rec, ok: true, mode: 'evict-direct',
          placed: p, moved, evicted: evicted.map((b) => ({ ...b })),
        };
      }

      // 3b) 再试重排（新块参与排序，在临时副本上试，失败丢弃）
      //     面积不足时重排无解，跳过克隆
      if (work.usedArea + w * h <= capacity) {
        const trial = work.clone();
        const moved = trial.repackWith({ id, w, h, lastUsed: index });
        if (moved !== null && trial.blocks.has(id)) {
          const p2 = { x: trial.blocks.get(id).x, y: trial.blocks.get(id).y };
          const finalMoved = this.diffMoves(trial);
          this.adopt(trial);
          return {
            ...rec, ok: true, mode: 'evict-repack',
            placed: p2, moved: finalMoved, evicted: evicted.map((b) => ({ ...b })),
          };
        }
      }
      // 该淘汰对象无解：临时删除继续保留，试下一个 LRU 块
    }

    return {
      ...rec, ok: false,
      reason: candidates.length === 0 ? '画布已满且无可淘汰的未锁块' : '全部未锁块淘汰后仍放不下',
      attemptedEvictions: evicted.map((b) => b.id),
    };
  }

  doTouch(op, index) {
    const b = this.blocks.get(op.id);
    if (!b) return { op: 'touch', id: op.id, index, ok: false, reason: 'id 不在图中' };
    b.lastUsed = index;
    return { op: 'touch', id: op.id, index, ok: true, lastUsed: index };
  }

  doLock(op, index) {
    const b = this.blocks.get(op.id);
    if (!b) return { op: 'lock', id: op.id, index, ok: false, reason: 'id 不在图中' };
    const on = op.on !== false; // 缺省视为加锁
    const changed = b.locked !== on;
    b.locked = on;
    return { op: 'lock', id: op.id, index, ok: true, locked: on, changed };
  }

  doRemove(op, index) {
    const b = this.blocks.get(op.id);
    if (!b) return { op: 'remove', id: op.id, index, ok: false, reason: 'id 不在图中' };
    const wasLocked = b.locked;
    const info = { ...b };
    this.removeBlock(op.id);
    return {
      op: 'remove', id: op.id, index, ok: true,
      locked: wasLocked, freed: { x: info.x, y: info.y, w: info.w, h: info.h },
    };
  }

  adopt(other) {
    this.blocks = other.blocks;
    this.grid = other.grid;
    this.nextSlot = other.nextSlot;
    this.usedArea = other.usedArea;
  }

  diffMoves(candidate) {
    const moved = {};
    for (const [id, b] of candidate.blocks) {
      const old = this.blocks.get(id);
      if (old && (old.x !== b.x || old.y !== b.y)) {
        moved[id] = { from: { x: old.x, y: old.y }, to: { x: b.x, y: b.y } };
      }
    }
    return moved;
  }

  // 自检：占格与块表一致、无重叠、边界合法
  verify() {
    const errors = [];
    let area = 0;
    for (const b of this.blocks.values()) {
      area += b.w * b.h;
      if (b.x < 0 || b.y < 0 || b.x + b.w > this.W || b.y + b.h > this.H) {
        errors.push(`块 ${b.id} 越界`);
      }
      for (let yy = b.y; yy < b.y + b.h; yy++) {
        for (let xx = b.x; xx < b.x + b.w; xx++) {
          const v = this.grid[yy * this.W + xx];
          if (v === 0) errors.push(`块 ${b.id} 占格未标记`);
        }
      }
    }
    if (area !== this.usedArea) errors.push(`usedArea=${this.usedArea} 与实际 ${area} 不符`);
    let nonZero = 0;
    for (const v of this.grid) if (v !== 0) nonZero++;
    if (nonZero !== area) errors.push(`占格数 ${nonZero} 与块面积 ${area} 不符`);
    return errors;
  }

  snapshot() {
    return {
      width: this.W,
      height: this.H,
      usedArea: this.usedArea,
      blocks: [...this.blocks.values()].map((b) => ({
        id: b.id, x: b.x, y: b.y, w: b.w, h: b.h,
        locked: b.locked, lastUsed: b.lastUsed,
      })),
    };
  }
}

// 完整回放：最多读取 maxOps 条，逐条执行，周期性打检查点供快速跳转。
// 返回 { records, checkpoints, evictionLog, engine }，records[i] 即第 i 条后的结果描述。
export function replay(input, { maxOps = 20000, checkpointEvery = 256 } = {}) {
  if (!input || typeof input !== 'object') throw new AtlasError('输入不是有效的 JSON 对象');
  const { width, height, ops } = input;
  const engine = new AtlasEngine(width, height);
  const allOps = Array.isArray(ops) ? ops : [];
  const truncated = allOps.length > maxOps;
  const taken = truncated ? allOps.slice(0, maxOps) : allOps;

  const records = new Array(taken.length);
  const checkpoints = new Map(); // 指令序号 i（执行后）-> 引擎深拷贝
  const evictionLog = [];

  checkpoints.set(-1, engine.clone());
  for (let i = 0; i < taken.length; i++) {
    const rec = engine.applyOp(taken[i], i);
    records[i] = rec;
    if (rec.ok && (rec.mode === 'evict-direct' || rec.mode === 'evict-repack')) {
      evictionLog.push({
        index: i,
        newId: rec.id,
        mode: rec.mode,
        placed: rec.placed,
        evicted: rec.evicted.map((b) => ({
          id: b.id, x: b.x, y: b.y, w: b.w, h: b.h, lastUsed: b.lastUsed,
        })),
      });
    }
    if ((i + 1) % checkpointEvery === 0) checkpoints.set(i, engine.clone());
  }
  checkpoints.set(taken.length - 1, engine.clone());

  return {
    width, height,
    ops: taken,
    totalOps: allOps.length,
    truncated,
    records,
    checkpoints,
    checkpointEvery,
    evictionLog,
    engine,
  };
}

// 从检查点恢复到“第 index 条指令执行后”的引擎状态。
export function stateAt(result, index) {
  const n = result.records.length;
  const target = Math.max(-1, Math.min(index, n - 1));
  let cp = -1;
  for (const key of result.checkpoints.keys()) {
    if (key <= target && key > cp) cp = key;
  }
  const engine = result.checkpoints.get(cp).clone();
  for (let i = cp + 1; i <= target; i++) engine.applyOp(result.ops[i], i);
  return engine;
}
