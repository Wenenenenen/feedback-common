/*
 * draw-state-reorder 核心求解器（纯逻辑，无 DOM 依赖）
 *
 * 问题模型：
 *  - n 次绘制（n <= 18），每次绘制用不透明颜色覆盖自己的遮罩矩形并集；
 *  - 两次绘制若存在正面积相交，则必须保持输入先后（半开矩形，贴边不算相交）；
 *  - 空遮罩绘制不产生任何几何约束，但仍执行并按材质切换计费；
 *  - 从给定初始材质出发，按有方向费用表对每次绘制收费，结束不换回；
 *  - 求总费用最小的合法次序；同费时取绘制编号序列字典序最小者。
 *
 * 方法：自实现位掩码动态规划（无任何排程求解器）。
 *  约束先构成 DAG：predMask[j] 为绘制 j 的全部正面积前驱。
 *  h(mask, last) = 已执行集合为 mask、最后执行的是 last 时，完成剩余绘制的最小后缀费用。
 *  回溯构造时在每一位选择“仍可保持全局最优”的最小编号绘制，即得到同费下字典序最小方案。
 *  复杂度 O(2^n · n^2)，n=18 约 470 万状态、千万级转移。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DrawReorder = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const REL_NONE = 0;    // 并集不接触
  const REL_TOUCH = 1;   // 仅贴边（零面积接触，可换序）
  const REL_OVERLAP = 2; // 正面积相交（必须保持输入先后）

  /* 位值 => 位下标：bit = 1<<k 时 clz32(bit) = 31-k，故 k = 31 - clz32(bit) */
  function bitIndex(bit) {
    return 31 - Math.clz32(bit);
  }

  /* 费用可能是网页里编辑出的小数，浮点累加后严格相等会失配，按相对+绝对容差判等 */
  const COST_EPS = 1e-9;
  function sameCost(a, b) {
    return Math.abs(a - b) <= COST_EPS * (1 + Math.max(Math.abs(a), Math.abs(b)));
  }

  function isInt(v) {
    return typeof v === 'number' && Number.isInteger(v);
  }

  /* 两个半开整数矩形 [x0,y0,x1,y1] 的关系 */
  function rectPairRelation(a, b) {
    const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
    const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    if (ox > 0 && oy > 0) return REL_OVERLAP;
    // 闭区间相交但面积为零 => 贴边（含退化矩形）
    if (Math.max(a[0], b[0]) <= Math.min(a[2], b[2]) &&
        Math.max(a[1], b[1]) <= Math.min(a[3], b[3])) return REL_TOUCH;
    return REL_NONE;
  }

  /* 两个矩形并集之间的关系：任一对正面积 => OVERLAP；否则任一对贴边 => TOUCH */
  function drawPairRelation(rectsA, rectsB) {
    let worst = REL_NONE;
    for (const a of rectsA) {
      for (const b of rectsB) {
        const r = rectPairRelation(a, b);
        if (r === REL_OVERLAP) return REL_OVERLAP;
        if (r === REL_TOUCH) worst = REL_TOUCH;
      }
    }
    return worst;
  }

  /* 构造前驱位掩码与两两关系矩阵（矩阵取值 REL_*） */
  function buildPrecedence(draws) {
    const n = draws.length;
    const predMask = new Int32Array(n);
    const relations = new Uint8Array(n * n);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let rel = REL_NONE;
        if (draws[i].rects.length && draws[j].rects.length) {
          rel = drawPairRelation(draws[i].rects, draws[j].rects);
        }
        relations[i * n + j] = rel;
        relations[j * n + i] = rel;
        if (rel === REL_OVERLAP) predMask[j] |= 1 << i; // i 在输入顺序中早于 j
      }
    }
    return { predMask, relations };
  }

  /* 校验并规范化输入实例。成功返回 { ok:true, instance }，否则 { ok:false, error } */
  function normalizeInstance(raw) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'JSON 顶层必须是对象' };
    if (!Array.isArray(raw.canvas) || raw.canvas.length !== 2 ||
        !isInt(raw.canvas[0]) || !isInt(raw.canvas[1]) ||
        raw.canvas[0] <= 0 || raw.canvas[1] <= 0) {
      return { ok: false, error: 'canvas 必须为两个正整数，如 [12,6]' };
    }
    const [width, height] = raw.canvas;

    if (!Array.isArray(raw.materials) || raw.materials.length === 0) {
      return { ok: false, error: 'materials 必须是非空数组' };
    }
    const materials = raw.materials.map(String);
    if (new Set(materials).size !== materials.length) {
      return { ok: false, error: 'materials 中存在重复材质名' };
    }
    const m = materials.length;
    const matIndex = new Map(materials.map((name, i) => [name, i]));

    if (!Array.isArray(raw.cost) || raw.cost.length !== m ||
        raw.cost.some(row => !Array.isArray(row) || row.length !== m)) {
      return { ok: false, error: `cost 必须是 ${m}×${m} 的方阵（行材质 → 列材质）` };
    }
    const cost = new Float64Array(m * m);
    for (let i = 0; i < m; i++) {
      for (let j = 0; j < m; j++) {
        const v = raw.cost[i][j];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
          return { ok: false, error: `费用 cost[${i}][${j}] 必须是非负有限数` };
        }
        cost[i * m + j] = v;
      }
    }

    if (!matIndex.has(String(raw.initial))) {
      return { ok: false, error: `初始材质 "${raw.initial}" 不在 materials 中` };
    }
    const initial = matIndex.get(String(raw.initial));

    if (!Array.isArray(raw.draws)) return { ok: false, error: 'draws 必须是数组' };
    const n = raw.draws.length;
    if (n > 18) return { ok: false, error: '绘制次数上限为 18' };
    const palette = ['#8aaf9d', '#b6a468', '#ae786a', '#6d90b8', '#c98a6b',
      '#7fa67a', '#a47fb0', '#6fb0b0', '#b5696d', '#8f9a5e'];
    const draws = [];
    const ids = new Set();
    let rectTotal = 0;
    for (let i = 0; i < n; i++) {
      const d = raw.draws[i];
      if (!d || typeof d !== 'object') return { ok: false, error: `第 ${i + 1} 条 draw 不是对象` };
      if (!isInt(d.id)) return { ok: false, error: `第 ${i + 1} 条 draw 的 id 必须是整数` };
      if (ids.has(d.id)) return { ok: false, error: `draw id ${d.id} 重复` };
      ids.add(d.id);
      if (!matIndex.has(String(d.material))) {
        return { ok: false, error: `draw ${d.id} 的材质 "${d.material}" 不在 materials 中` };
      }
      if (!Array.isArray(d.rects)) return { ok: false, error: `draw ${d.id} 的 rects 必须是数组（可为空）` };
      const rects = [];
      for (const r of d.rects) {
        if (!Array.isArray(r) || r.length !== 4 || !r.every(isInt)) {
          return { ok: false, error: `draw ${d.id} 中存在非 [x0,y0,x1,y1] 整数矩形` };
        }
        const [x0, y0, x1, y1] = r;
        if (x0 < 0 || y0 < 0 || x1 > width || y1 > height || x0 > x1 || y0 > y1) {
          return { ok: false, error: `draw ${d.id} 的矩形 [${r}] 超出画布 ${width}×${height} 或方向非法` };
        }
        rects.push([x0, y0, x1, y1]);
      }
      rectTotal += rects.length;
      if (rectTotal > 256) return { ok: false, error: '遮罩矩形总数上限为 256' };
      draws.push({
        id: d.id,
        matIdx: matIndex.get(String(d.material)),
        color: typeof d.color === 'string' && d.color ? d.color : palette[i % palette.length],
        rects,
      });
    }

    return {
      ok: true,
      instance: { width, height, materials, cost, initial, draws },
    };
  }

  /* 按给定次序模拟逐步计费 */
  function simulate(order, inst) {
    const m = inst.materials.length;
    const steps = [];
    let prev = inst.initial;
    let cum = 0;
    for (const idx of order) {
      const to = inst.draws[idx].matIdx;
      const stepCost = inst.cost[prev * m + to];
      cum += stepCost;
      steps.push({
        index: idx,
        id: inst.draws[idx].id,
        fromMatIdx: prev,
        toMatIdx: to,
        from: inst.materials[prev],
        to: inst.materials[to],
        stepCost,
        cumCost: cum,
        empty: inst.draws[idx].rects.length === 0,
      });
      prev = to;
    }
    return { steps, total: cum };
  }

  /*
   * 主求解：位掩码 DP + 字典序回溯。
   * 返回 { order(输入下标), orderIds, total, steps, predMask, relations,
   *        hardConstraints:[{fromId,toId}], touchPairs:[[idA,idB]], elapsedMs, stateCount }
   */
  function solve(inst) {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const n = inst.draws.length;
    const m = inst.materials.length;
    const { predMask, relations } = buildPrecedence(inst.draws);

    const hardConstraints = [];
    const touchPairs = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const rel = relations[i * n + j];
        if (rel === REL_OVERLAP) {
          hardConstraints.push({ from: i, to: j, fromId: inst.draws[i].id, toId: inst.draws[j].id });
        } else if (rel === REL_TOUCH) {
          touchPairs.push([i, j]);
        }
      }
    }

    if (n === 0) {
      return {
        order: [], orderIds: [], total: 0, steps: [], predMask, relations,
        hardConstraints, touchPairs, elapsedMs: 0, stateCount: 0,
      };
    }

    const size = 1 << n;
    const full = size - 1;
    const h = new Float64Array(size * n); // h[mask*n + last]
    const mats = new Int8Array(n);
    for (let i = 0; i < n; i++) mats[i] = inst.draws[i].matIdx;
    const cost = inst.cost;

    // 后缀 DP：h(mask,last) 依赖 h(mask|bit,·)（mask 的真超集），
    // 因此按集合大小 popcount 从大到小分层填充（数值递减不等于超集先算）。
    const byPopcount = Array.from({ length: n + 1 }, () => []);
    for (let mask = 0; mask < full; mask++) {
      let bits = 0;
      for (let x = mask; x; x &= x - 1) bits++;
      byPopcount[bits].push(mask);
    }
    for (let c = n - 1; c >= 0; c--) {
      for (const mask of byPopcount[c]) {
        const base = mask * n;
        const rem = full ^ mask;
        for (let l = 0; l < n; l++) {
          if (!(mask & (1 << l))) { h[base + l] = Infinity; continue; }
          let best = Infinity;
          let avail = rem;
          while (avail) {
            const bit = avail & -avail;
            avail ^= bit;
            const j = bitIndex(bit);
            if ((predMask[j] & ~mask) === 0) {
              const v = cost[mats[l] * m + mats[j]] + h[(mask | bit) * n + j];
              if (v < best) best = v;
            }
          }
          h[base + l] = best;
        }
      }
    }

    // 选第一步：无前驱的绘制中取费用最小；同费取编号最小
    let first = -1;
    let bestStart = Infinity;
    for (let j = 0; j < n; j++) {
      if (predMask[j] !== 0) continue;
      const v = cost[inst.initial * m + mats[j]] + h[(1 << j) * n + j];
      if (v < bestStart - COST_EPS ||
        (sameCost(v, bestStart) && (first === -1 || inst.draws[j].id < inst.draws[first].id))) {
        bestStart = v;
        first = j;
      }
    }

    // 贪心回溯：每步在仍可达成最优的候选中取编号最小 => 全局编号序列字典序最小
    const order = [first];
    let mask = 1 << first;
    let last = first;
    while (mask !== full) {
      const target = h[mask * n + last];
      let chosen = -1;
      let avail = full ^ mask;
      while (avail) {
        const bit = avail & -avail;
        avail ^= bit;
        const j = bitIndex(bit);
        if ((predMask[j] & ~mask) !== 0) continue;
        const v = cost[mats[last] * m + mats[j]] + h[(mask | bit) * n + j];
        if (sameCost(v, target) && (chosen === -1 || inst.draws[j].id < inst.draws[chosen].id)) {
          chosen = j;
        }
      }
      order.push(chosen);
      mask |= 1 << chosen;
      last = chosen;
    }

    const sim = simulate(order, inst);
    return {
      order,
      orderIds: order.map(i => inst.draws[i].id),
      total: sim.total,
      steps: sim.steps,
      predMask,
      relations,
      hardConstraints,
      touchPairs,
      elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
      stateCount: size * n,
    };
  }

  return {
    REL_NONE, REL_TOUCH, REL_OVERLAP,
    rectPairRelation,
    drawPairRelation,
    buildPrecedence,
    normalizeInstance,
    simulate,
    solve,
  };
});
