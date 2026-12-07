// 合奏分段调律 —— 纯函数核心（浏览器与 Node 共用）
// 严格按 samples/ensemble-tuning.json 的「约定」实现：
//   1. 每槽从 candidates 中选一个整数整体偏移 c_i；实际音分 = c_i + 该音相对音分 r。
//   2. 同一音编号跨相邻槽延续时，实际偏移必须完全一致（按音编号认，不按键号）。
//   3. 逐级最小化：J1 = Σ 权重·实际偏移²（包内加权平方误差）
//                 J2 = Σ |c_i - c_{i-1}|（整体偏移跳变量）
//                 J3 = 整个 c 序列的字典序。
//   4. lock 固定某些槽的整体偏移。
// 求解方法：分层可达性扫描 + 前/后向动态规划（手写，不使用任何现成优化库）。

export const MAX_SLOTS = 2400;
export const MAX_TOTAL_MS = 120_000; // 120 秒
export const DOC_MIN_OFFSET = -24;
export const DOC_MAX_OFFSET = 24;

// 浮点数据下的相等容差（整数数据走精确比较，不受容差影响）。
const CENT_EPS = 1e-7;
const COST_REL_EPS = 1e-9;

const isInt = (x) => typeof x === 'number' && Number.isFinite(x) && Number.isInteger(x);
const fmtNum = (x) => (Number.isInteger(x) ? String(x) : String(+x.toFixed(6)));

function numClose(a, b, eps = CENT_EPS) {
  return Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
}

// 收集 lock 声明，兼容多种可选写法：
//   "lock": {"0": 3, "2": -1}            槽号 -> 偏移
//   "lock": [null, 0, null, 2]           与 slots 对齐
//   "lock": [[0, 3], [2, -1]]            [槽号, 偏移] 对
//   "lock": 0                            （无槽号上下文时忽略）
//   每槽对象上的 "lock": 3 / "lockedOffset": 3 / "lockOffset": 3
function collectLocks(value, where, locks, errors, slotCount) {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    if (value.length === 2 && typeof value[0] === 'number' && isInt(value[0]) && isInt(value[1]) && slotCount === undefined) {
      // 单个 [slot, offset] 对（顶层 lock 不太可能是这种形态，兜底）
      locks[value[0]] = value[1];
      return;
    }
    value.forEach((entry, i) => {
      if (entry === null || entry === undefined) return;
      if (Array.isArray(entry) && entry.length === 2 && isInt(entry[0]) && isInt(entry[1])) {
        if (entry[0] < 0) errors.push({ code: 'BAD_LOCK', message: `${where} 中槽号为负：${entry[0]}` });
        else locks[entry[0]] = entry[1];
        return;
      }
      if (isInt(entry)) {
        if (slotCount !== undefined && i >= slotCount) {
          errors.push({ code: 'BAD_LOCK', message: `${where} 数组下标 ${i} 超出槽数 ${slotCount}` });
        } else {
          locks[i] = entry;
        }
        return;
      }
      errors.push({ code: 'BAD_LOCK', message: `${where}[${i}] 不是整数偏移：${String(entry)}` });
    });
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (v === null || v === undefined) continue;
      const i = Number(k);
      if (!Number.isInteger(i) || i < 0) {
        errors.push({ code: 'BAD_LOCK', message: `${where} 的键「${k}」不是非负槽号` });
        continue;
      }
      if (!isInt(v)) {
        errors.push({ code: 'BAD_LOCK', message: `${where}[${k}] 锁定偏移不是整数：${String(v)}` });
        continue;
      }
      locks[i] = v;
    }
    return;
  }
  if (isInt(value)) {
    // 顶层裸整数无法对应槽号；单槽 lock 由槽级字段处理。
    errors.push({ code: 'BAD_LOCK', message: `${where} 为裸整数 ${value}，请使用 {槽号: 偏移} 或与 slots 对齐的数组` });
  } else {
    errors.push({ code: 'BAD_LOCK', message: `${where} 格式无法识别：${String(value)}` });
  }
}

// 解析并校验原始 JSON。opts.locks 为界面交互产生的锁定（覆盖文件内 lock）。
export function normalizeSpec(raw, opts = {}) {
  const errors = [];
  const warnings = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: [{ code: 'BAD_ROOT', message: 'JSON 顶层必须是包含 slots 的对象' }], warnings, model: null };
  }
  const rawSlots = raw.slots;
  if (!Array.isArray(rawSlots)) {
    return { ok: false, errors: [{ code: 'NO_SLOTS', message: '缺少 slots 数组' }], warnings, model: null };
  }
  if (rawSlots.length === 0) errors.push({ code: 'EMPTY_SLOTS', message: 'slots 为空，至少需要 1 个和弦槽' });
  if (rawSlots.length > MAX_SLOTS) {
    errors.push({ code: 'TOO_MANY_SLOTS', message: `共 ${rawSlots.length} 槽，超过上限 ${MAX_SLOTS}` });
  }

  const specLocks = {};
  collectLocks(raw.lock, 'lock', specLocks, errors, rawSlots.length);
  collectLocks(raw.locks, 'locks', specLocks, errors, rawSlots.length);

  const slots = [];
  let totalMs = 0;

  rawSlots.forEach((s, i) => {
    const loc = `第 ${i + 1} 槽`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      errors.push({ code: 'BAD_SLOT', slot: i, message: `${loc} 不是对象` });
      slots.push({ index: i, ms: 0, startMs: totalMs, endMs: totalMs, candidates: [], notes: [] });
      return;
    }

    if (!isInt(s.ms) || s.ms <= 0) {
      errors.push({ code: 'BAD_MS', slot: i, message: `${loc} 的 ms 必须是正整数（收到 ${String(s.ms)}）` });
    }
    const ms = isInt(s.ms) && s.ms > 0 ? s.ms : 0;
    const startMs = totalMs;
    totalMs += ms;

    const candidates = [];
    const candSeen = new Set();
    const rawCands = Array.isArray(s.candidates) ? s.candidates : null;
    if (!rawCands || rawCands.length === 0) {
      errors.push({ code: 'NO_CANDIDATES', slot: i, message: `${loc} 缺少非空 candidates 列表` });
    }
    for (const v of rawCands || []) {
      if (!isInt(v)) {
        errors.push({ code: 'BAD_CANDIDATE', slot: i, message: `${loc} 候选整体偏移必须是整数（收到 ${String(v)}）` });
      } else if (!candSeen.has(v)) {
        candSeen.add(v);
        candidates.push(v);
        if (v < DOC_MIN_OFFSET || v > DOC_MAX_OFFSET) {
          warnings.push({ code: 'CANDIDATE_RANGE', slot: i, message: `${loc} 候选 ${v} 超出约定的 −24..24 范围，仍按列出值求解` });
        }
      }
    }

    const slotLock = s.lock ?? s.lockedOffset ?? s.lockOffset ?? null;
    if (slotLock !== null && slotLock !== undefined) {
      if (isInt(slotLock)) specLocks[i] = slotLock;
      else errors.push({ code: 'BAD_LOCK', slot: i, message: `${loc} 的 lock 必须是整数偏移（收到 ${String(slotLock)}）` });
    }

    const notes = [];
    const rawNotes = Array.isArray(s.notes) ? s.notes : [];
    if (rawNotes.length === 0) warnings.push({ code: 'EMPTY_NOTES', slot: i, message: `${loc} 没有音符` });
    rawNotes.forEach((n, j) => {
      const nloc = `${loc} 第 ${j + 1} 个音`;
      if (!Array.isArray(n) || n.length < 4) {
        errors.push({ code: 'BAD_NOTE', slot: i, note: j, message: `${nloc} 必须是 [音编号, MIDI键号, 相对音分, 权重]` });
        return;
      }
      const [idRaw, key, rel, weight] = n;
      if (idRaw === null || idRaw === undefined || String(idRaw) === '') {
        errors.push({ code: 'BAD_NOTE_ID', slot: i, note: j, message: `${nloc} 缺少音编号` });
      }
      if (!isInt(key)) errors.push({ code: 'BAD_KEY', slot: i, note: j, message: `${nloc} 的 MIDI 键号必须是整数（收到 ${String(key)}）` });
      if (typeof rel !== 'number' || !Number.isFinite(rel)) errors.push({ code: 'BAD_REL', slot: i, note: j, message: `${nloc} 的相对音分必须是数值（收到 ${String(rel)}）` });
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
        errors.push({ code: 'BAD_WEIGHT', slot: i, note: j, message: `${nloc} 的权重必须是非负数值（收到 ${String(weight)}）` });
      }
      notes.push({
        id: String(idRaw),
        idRaw,
        key: isInt(key) ? key : key,
        rel: typeof rel === 'number' && Number.isFinite(rel) ? rel : 0,
        weight: typeof weight === 'number' && Number.isFinite(weight) && weight >= 0 ? weight : 0,
        ord: j,
      });
    });

    slots.push({ index: i, ms, startMs, endMs: startMs + ms, candidates, notes });
  });

  if (totalMs > MAX_TOTAL_MS) {
    errors.push({ code: 'TOO_LONG', message: `所有槽时长之和为 ${totalMs}ms（${(totalMs / 1000).toFixed(2)}s），超过总长 120 秒上限` });
  }

  // 音编号连续性与键号固定校验（约定保证；违反则无法按语义延续）。
  const idOcc = new Map();
  for (const s of slots) {
    for (const n of s.notes) {
      if (!idOcc.has(n.id)) idOcc.set(n.id, []);
      idOcc.get(n.id).push({ slot: s.index, key: n.key });
    }
  }
  for (const [id, occ] of idOcc) {
    for (let k = 1; k < occ.length; k++) {
      if (occ[k].slot !== occ[k - 1].slot + 1) {
        errors.push({
          code: 'NON_CONTIGUOUS_ID', id,
          message: `音编号「${id}」出现在不连续的槽：第 ${occ[k - 1].slot + 1} 槽与第 ${occ[k].slot + 1} 槽之间有缺口`,
        });
      }
    }
    const keys = new Set(occ.map((o) => o.key));
    if (keys.size > 1) {
      errors.push({ code: 'CHANGED_KEY', id, message: `音编号「${id}」的 MIDI 键号不固定：${[...keys].join(', ')}` });
    }
  }

  const locks = { ...specLocks, ...(opts.locks || {}) };
  // 清掉越界槽号的锁
  for (const k of Object.keys(locks)) {
    const i = Number(k);
    if (!Number.isInteger(i) || i < 0 || i >= rawSlots.length) delete locks[k];
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    model: { slots, totalMs, locks, specLocks: { ...specLocks }, idCount: idOcc.size },
  };
}

const slotCost1 = (slot, c) => {
  let sum = 0;
  for (const n of slot.notes) sum += n.weight * (c + n.rel) * (c + n.rel);
  return sum;
};

// 边界关系：返回 {type:'free'} / {type:'fixed', delta} / {type:'contradiction', ...}
function buildBoundaries(slots) {
  const bounds = [];
  for (let i = 0; i < slots.length - 1; i++) {
    const prev = slots[i];
    const next = slots[i + 1];
    const prevById = new Map();
    for (const n of prev.notes) prevById.set(n.id, n);
    const shared = [];
    const deltas = [];
    for (const n of next.notes) {
      const p = prevById.get(n.id);
      if (p) {
        shared.push({ id: n.id, key: n.key, prevRel: p.rel, nextRel: n.rel });
        deltas.push(p.rel - n.rel); // c_{i+1} - c_i 必须等于该值
      }
    }
    if (shared.length === 0) {
      bounds.push({ type: 'free' });
      continue;
    }
    let consistent = true;
    for (let k = 1; k < deltas.length; k++) {
      if (!numClose(deltas[0], deltas[k])) { consistent = false; break; }
    }
    if (!consistent) {
      bounds.push({ type: 'contradiction', shared, deltas });
    } else {
      bounds.push({ type: 'fixed', delta: deltas[0], shared });
    }
  }
  return bounds;
}

// 整数整体偏移 a -> b 是否满足边界延续约束。
function edgeAllows(bound, a, b, costIntegral) {
  if (bound.type === 'free') return true;
  if (bound.type === 'contradiction') return false;
  const need = b - a;
  const d = bound.delta;
  if (costIntegral) return need === d; // rel 全为整数时 d 为整数，精确比较
  return numClose(need, d);
}

function pairLess(p, q, exact) {
  // 非有限标签（不可达/无后缀）走精确序，防止容差比较把 Infinity 误判为同分。
  if (!Number.isFinite(p[0]) || !Number.isFinite(q[0]) || !Number.isFinite(p[1]) || !Number.isFinite(q[1])) {
    if (p[0] !== q[0]) return p[0] < q[0];
    return p[1] < q[1];
  }
  if (exact) {
    if (p[0] !== q[0]) return p[0] < q[0];
    return p[1] < q[1];
  }
  const eps1 = COST_REL_EPS * Math.max(1, Math.abs(p[0]), Math.abs(q[0]));
  if (Math.abs(p[0] - q[0]) > eps1) return p[0] < q[0];
  const eps2 = COST_REL_EPS * Math.max(1, Math.abs(p[1]), Math.abs(q[1]));
  if (Math.abs(p[1] - q[1]) > eps2) return p[1] < q[1];
  return false; // 视为同分
}

function pairEq(p, q, exact) {
  if (!Number.isFinite(p[0]) || !Number.isFinite(q[0]) || !Number.isFinite(p[1]) || !Number.isFinite(q[1])) return false;
  if (exact) return p[0] === q[0] && p[1] === q[1];
  return numClose(p[0], q[0], COST_REL_EPS) && numClose(p[1], q[1], COST_REL_EPS);
}

function diagnoseFirstUnreachable(idx, slots, states, choices, locks, bounds) {
  const s = slots[idx];
  const lock = locks[idx] ?? null;
  const reasons = [];

  if (lock !== null && !s.candidates.includes(lock)) {
    reasons.push(`锁定整体偏移 ${lock} 不在本槽候选列表 [${s.candidates.join(', ') || '空'}] 中`);
  }
  if (s.candidates.length === 0) reasons.push('本槽 candidates 为空');

  if (idx === 0) {
    if (reasons.length === 0) reasons.push('首槽没有任何可用候选偏移');
  } else {
    const bnd = bounds[idx - 1];
    const prevReach = states[idx - 1] || [];
    // 面向用户的槽号一律 1 基；公式下标用「第 N 槽」表述以免 0/1 基混淆。
    const curNo = idx + 1;
    const prevNo = idx;
    if (bnd.type === 'contradiction') {
      const detail = bnd.shared
        .map((sh, k) => `音编号「${sh.id}」要求第 ${curNo} 槽相对第 ${prevNo} 槽的整体偏移增量为 ${fmtNum(bnd.deltas[k])}`)
        .join('；');
      reasons.push(`第 ${curNo} 槽与第 ${prevNo} 槽之间的延续约束互相矛盾：${detail}`);
    } else if (bnd.type === 'fixed') {
      reasons.push(
        `延续音要求第 ${curNo} 槽整体偏移 − 第 ${prevNo} 槽整体偏移 = ${fmtNum(bnd.delta)}，但第 ${prevNo} 槽可达偏移 [${prevReach.join(', ') || '空'}] 经此关系无法落到第 ${curNo} 槽候选 [${s.candidates.join(', ') || '空'}]`
      );
    } else if (states[idx].length === 0) {
      reasons.push(`第 ${prevNo} 槽可达，但第 ${curNo} 槽在候选/锁定过滤后没有可达取值`);
    }
  }

  return {
    index: idx,
    slotNumber: idx + 1,
    startMs: s.startMs,
    endMs: s.endMs,
    ms: s.ms,
    reasons,
    candidates: s.candidates.slice(),
    lock,
    reachableBefore: (states[idx - 1] || []).slice(),
  };
}

// 主求解入口。model 来自 normalizeSpec。
export function solve(model) {
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const { slots, locks } = model;
  const N = slots.length;

  const relIntegral = slots.every((s) => s.notes.every((n) => isInt(n.rel)));
  const costIntegral = relIntegral && slots.every((s) => s.notes.every((n) => isInt(n.weight)));

  // 每槽经锁定过滤后的候选（排序，便于字典序贪心）。
  const choices = slots.map((s, i) => {
    let ch = [...new Set(s.candidates)];
    ch.sort((a, b) => a - b);
    const lk = locks[i];
    if (lk !== undefined && lk !== null) ch = ch.filter((v) => v === lk);
    return ch;
  });

  const bounds = buildBoundaries(slots);

  // —— 第一遍：前向可达性扫描，定位首个不可达和弦 ——
  const states = [];
  states.push(choices[0] ? choices[0].slice() : []);
  let firstBad = choices[0] && choices[0].length === 0 ? 0 : -1;
  for (let i = 1; i < N && firstBad === -1; i++) {
    const reach = new Set();
    const bnd = bounds[i - 1];
    for (const b of choices[i]) {
      let ok = false;
      if (bnd.type === 'free') {
        ok = states[i - 1].length > 0;
      } else if (bnd.type === 'contradiction') {
        ok = false;
      } else {
        for (const a of states[i - 1]) {
          if (edgeAllows(bnd, a, b, costIntegral)) { ok = true; break; }
        }
      }
      if (ok) reach.add(b);
    }
    const list = [...reach].sort((a, b) => a - b);
    states.push(list);
    if (list.length === 0) firstBad = i;
  }

  if (firstBad !== -1) {
    const diagnosis = diagnoseFirstUnreachable(firstBad, slots, states, choices, locks, bounds);
    return {
      ok: false,
      infeasible: true,
      firstUnreachable: diagnosis,
      reachableStates: states.map((st) => st.slice()),
      bounds,
      stats: { slots: N, elapsedMs: elapsed(t0) },
    };
  }

  // DP 域直接使用前向可达状态 dom[i]（已升序、已含锁定过滤）。
  // 可行解中每个 dom[i] 非空且每个状态都有前缀路径，因此前向标签全部有限；
  // 后向 DP 中个别无后继状态仍可能为 Infinity，贪心时跳过。
  const dom = states;
  // 每槽每状态的槽内 J1 费用。
  const cost1 = slots.map((s, i) => dom[i].map((b) => slotCost1(s, b)));

  // —— 第二遍：前向 DP，每状态保留 (J1前缀, J2前缀) 字典序最优标签 ——
  // 同一结束状态下，更优的费用标签对任意后续都支配更差标签（后续费用只取决于状态）。
  const F = new Array(N);
  const parent = new Array(N);
  F[0] = cost1[0].map((c) => [c, 0]);
  parent[0] = dom[0].map(() => -1);
  let edgeChecks = 0;

  for (let i = 1; i < N; i++) {
    F[i] = new Array(dom[i].length);
    parent[i] = new Array(dom[i].length).fill(-1);
    const bnd = bounds[i - 1];
    for (let k = 0; k < dom[i].length; k++) {
      const b = dom[i][k];
      let bestPair = null;
      let bestJ = -1;
      for (let j = 0; j < dom[i - 1].length; j++) {
        const a = dom[i - 1][j];
        edgeChecks++;
        if (!edgeAllows(bnd, a, b, costIntegral)) continue;
        const cand = [F[i - 1][j][0] + cost1[i][k], F[i - 1][j][1] + Math.abs(b - a)];
        if (bestPair === null || pairLess(cand, bestPair, costIntegral)) {
          bestPair = cand;
          bestJ = j;
        }
      }
      F[i][k] = bestPair || [Infinity, Infinity];
      parent[i][k] = bestJ;
    }
  }

  // 全局最优费用对（末槽可达状态均有限）。
  let finalK = 0;
  for (let k = 1; k < dom[N - 1].length; k++) {
    if (pairLess(F[N - 1][k], F[N - 1][finalK], costIntegral)) finalK = k;
  }
  const J1 = F[N - 1][finalK][0];
  const J2 = F[N - 1][finalK][1];

  // —— 第三遍：后向 DP，S[i][k] = 从状态 (i, dom[i][k]) 到末尾的最优 (J1后缀,J2后缀) ——
  const S = new Array(N);
  S[N - 1] = cost1[N - 1].map((c) => [c, 0]);
  for (let i = N - 2; i >= 0; i--) {
    S[i] = new Array(dom[i].length);
    const bnd = bounds[i];
    for (let k = 0; k < dom[i].length; k++) {
      const a = dom[i][k];
      let bestPair = null;
      for (let l = 0; l < dom[i + 1].length; l++) {
        const b = dom[i + 1][l];
        edgeChecks++;
        if (!edgeAllows(bnd, a, b, costIntegral)) continue;
        if (!isFinite(S[i + 1][l][0])) continue;
        const cand = [cost1[i][k] + S[i + 1][l][0], Math.abs(b - a) + S[i + 1][l][1]];
        if (bestPair === null || pairLess(cand, bestPair, costIntegral)) bestPair = cand;
      }
      S[i][k] = bestPair || [Infinity, Infinity];
    }
  }

  // —— 第四遍：在 (J1*,J2*) 最优路径集合上，从前向后贪心取最小 c ——
  // 每一步选仍能拼成全局最优解的最小候选值，即得到完整序列的字典序最小解。
  const seq = new Array(N).fill(null);
  let acc1 = 0;
  let acc2 = 0;
  let lexGreedyOk = true;
  for (let i = 0; i < N; i++) {
    let picked = null;
    let pickedK = -1;
    for (let k = 0; k < dom[i].length; k++) {
      const b = dom[i][k];
      if (i > 0) {
        const a = seq[i - 1];
        if (a === null || !edgeAllows(bounds[i - 1], a, b, costIntegral)) continue;
      }
      const nextAcc1 = acc1 + cost1[i][k];
      const nextAcc2 = acc2 + (i === 0 ? 0 : Math.abs(b - seq[i - 1]));
      const s = S[i][k];
      if (!isFinite(s[0])) continue;
      const total1 = nextAcc1 + s[0] - cost1[i][k]; // S 含本槽费用，扣掉重复一次
      const total2 = nextAcc2 + s[1];
      if (pairEq([total1, total2], [J1, J2], costIntegral)) {
        picked = b;
        pickedK = k;
        break; // dom 已升序，第一个可行即字典序最小
      }
    }
    if (picked === null) { lexGreedyOk = false; break; }
    seq[i] = picked;
    acc1 += cost1[i][pickedK];
    acc2 += i === 0 ? 0 : Math.abs(seq[i] - seq[i - 1]);
  }

  let lexFallback = false;
  if (!lexGreedyOk) {
    // 浮点极端情形下的兜底：用前向父指针还原一条费用最优路径。
    lexFallback = true;
    const ks = new Array(N);
    ks[N - 1] = finalK;
    for (let i = N - 1; i > 0; i--) ks[i - 1] = parent[i][ks[i]];
    for (let i = 0; i < N; i++) seq[i] = dom[i][ks[i]];
  }

  // 组装逐槽结果。
  const resultSlots = slots.map((s, i) => {
    const c = seq[i];
    const notesOut = s.notes.map((n) => ({ ...n, actual: c + n.rel }));
    return {
      index: i,
      startMs: s.startMs,
      endMs: s.endMs,
      ms: s.ms,
      candidates: s.candidates.slice(),
      globalOffset: c,
      locked: locks[i] !== undefined && locks[i] !== null,
      lockValue: locks[i] ?? null,
      cost1: slotCost1(s, c),
      jump: i === 0 ? 0 : Math.abs(c - seq[i - 1]),
      notes: notesOut,
    };
  });

  // 延续标记与 run 分组。
  const idInSlot = slots.map((s) => new Set(s.notes.map((n) => n.id)));
  for (const rs of resultSlots) {
    for (const n of rs.notes) {
      n.continues =
        (rs.index > 0 && idInSlot[rs.index - 1].has(n.id)) ||
        (rs.index < N - 1 && idInSlot[rs.index + 1].has(n.id));
      n.runId = n.id;
    }
  }

  const cost2 = resultSlots.reduce((a, s) => a + s.jump, 0);
  const cost1Check = resultSlots.reduce((a, s) => a + s.cost1, 0);

  return {
    ok: true,
    feasible: true,
    N,
    totalMs: model.totalMs,
    sequence: seq.slice(),
    slots: resultSlots,
    totals: { cost1: cost1Check, cost2, J1FromDP: J1, J2FromDP: J2, lexSequence: seq.slice() },
    lexTiebreak: lexFallback ? '费用最优路径（浮点兜底，字典序贪心未命中）' : '费用同分下完整偏移序列字典序最小',
    costIntegral,
    stats: {
      slots: N,
      stateCount: choices.reduce((a, c) => a + c.length, 0),
      edgeChecks,
      elapsedMs: elapsed(t0),
    },
  };
}

function elapsed(t0) {
  const now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  return Math.round((now - t0) * 1000) / 1000;
}

// 逐槽各自取费用最小（无视跨槽延续）——用于展示“逐个调最纯”的跳变代价。
// 同样尊重锁定。返回每条延续音的实际偏移跳变。
export function solveNaive(model) {
  const { slots, locks } = model;
  const sequence = slots.map((s, i) => {
    const lk = locks[i];
    const pool = lk !== undefined && lk !== null ? s.candidates.filter((v) => v === lk) : s.candidates;
    const uniq = [...new Set(pool)].sort((a, b) => a - b);
    let bestC = null;
    let bestCost = Infinity;
    for (const b of uniq) {
      const c = slotCost1(s, b);
      if (c < bestCost) { bestCost = c; bestC = b; }
    }
    return bestC;
  });

  const heldJumps = [];
  for (let i = 0; i < slots.length - 1; i++) {
    const prevById = new Map(slots[i].notes.map((n) => [n.id, n]));
    for (const n of slots[i + 1].notes) {
      const p = prevById.get(n.id);
      if (!p) continue;
      const aActual = sequence[i] + p.rel;
      const bActual = sequence[i + 1] + n.rel;
      if (!numClose(aActual, bActual)) {
        heldJumps.push({
          boundary: i,
          slotFrom: i,
          slotTo: i + 1,
          id: n.id,
          key: n.key,
          actualFrom: aActual,
          actualTo: bActual,
          jumpCents: Math.abs(bActual - aActual),
        });
      }
    }
  }

  const cost1 = slots.reduce((a, s, i) => a + slotCost1(s, sequence[i] ?? 0), 0);
  let cost2 = 0;
  for (let i = 1; i < sequence.length; i++) cost2 += Math.abs((sequence[i] ?? 0) - (sequence[i - 1] ?? 0));

  return {
    sequence,
    cost1,
    cost2,
    heldJumps,
    heldJumpCount: heldJumps.length,
    maxHeldJump: heldJumps.reduce((m, j) => Math.max(m, j.jumpCents), 0),
  };
}

// 频率：440 × 2^((键号−69 + 实际偏移/100)/12)
export function freqFor(midiKey, offsetCents) {
  return 440 * Math.pow(2, (midiKey - 69 + offsetCents / 100) / 12);
}

// 把解展开为“音编号 run”级别的试听声部：同一音编号的连续槽共用一个声部，
// 因而跨槽长音是同一条连续正弦（起点相位 0，频率恒定），相位天然连续。
// mode:
//   'tuned'  用求解后的实际偏移，同编号跨槽合并为一个声部（相位连续）；
//   'et'     全部按 0 偏移（十二平均律），同样按编号合并；
//   'naive'  逐槽独立最优序列（错误示范）：每个槽的每个音都是独立声部，
//            延续音在边界处按各自朴素偏移重新起振（相位 0），跳变可闻。
// opts.naiveSequence: mode='naive' 时必需的逐槽整体偏移数组。
export function buildVoices(solution, mode = 'tuned', opts = {}) {
  const byId = new Map();
  const voices = [];
  const naiveSeq = opts.naiveSequence || null;
  for (const slot of solution.slots) {
    for (const n of slot.notes) {
      let offset;
      let voiceId = n.id;
      if (mode === 'et') {
        offset = 0;
      } else if (mode === 'naive') {
        const c = naiveSeq ? naiveSeq[slot.index] : slot.globalOffset;
        offset = c + n.rel;
        voiceId = `${n.id}#slot${slot.index}`; // 每槽独立起振，保留跳变
      } else {
        offset = n.actual;
      }
      if (mode === 'naive') {
        const v = { id: voiceId, noteId: n.id, key: n.key, offset, startMs: slot.startMs, endMs: slot.endMs };
        voices.push(v);
        continue;
      }
      let v = byId.get(voiceId);
      if (!v) {
        v = { id: voiceId, key: n.key, offset, startMs: slot.startMs, endMs: slot.endMs };
        byId.set(voiceId, v);
        voices.push(v);
      } else {
        v.endMs = slot.endMs;
        // 调律解保证延续音实际偏移完全一致；这里以首次为准并校验。
        if (mode === 'tuned' && !numClose(v.offset, offset)) {
          v.offset = offset; // 理论不可达；兜底
        }
      }
    }
  }
  for (const v of voices) v.freq = freqFor(v.key, v.offset);
  voices.sort((a, b) => a.startMs - b.startMs || a.key - b.key);
  return voices;
}

// 纯 JS 合成 48kHz 等幅正弦混音（与试听同一频率/相位规则），返回 Int16 PCM。
// 每个声部在其 run 起点相位为 0；同一 run 只写一条连续正弦，保证跨槽相位连续。
export function synthesizePcm(solution, mode = 'tuned', sampleRate = 48000, opts = {}) {
  const voices = buildVoices(solution, mode, opts);
  const totalMs = solution.totalMs || solution.slots[solution.slots.length - 1].endMs;
  const totalSamples = Math.max(1, Math.round((totalMs / 1000) * sampleRate));
  const mix = new Float64Array(totalSamples);

  for (const v of voices) {
    const s0 = Math.max(0, Math.round((v.startMs / 1000) * sampleRate));
    const s1 = Math.min(totalSamples, Math.round((v.endMs / 1000) * sampleRate));
    const omega = (2 * Math.PI * v.freq) / sampleRate;
    for (let n = s0; n < s1; n++) {
      mix[n] += Math.sin(omega * (n - s0));
    }
  }

  let peak = 0;
  for (let n = 0; n < totalSamples; n++) {
    const a = Math.abs(mix[n]);
    if (a > peak) peak = a;
  }
  // 各音等幅（幅度 1）；按混音峰值统一缩放，避免多音叠加削波，两模式缩放规则相同。
  const gain = peak > 1 ? 1 / peak : 1;
  const pcm = new Int16Array(totalSamples);
  for (let n = 0; n < totalSamples; n++) {
    let x = mix[n] * gain;
    if (x > 1) x = 1;
    else if (x < -1) x = -1;
    pcm[n] = Math.round(x * 32767);
  }
  return { sampleRate, pcm, peak, gain, voices };
}

// 16-bit 单声道 WAV 编码。
export function encodeWav16(pcm, sampleRate = 48000) {
  const dataLen = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const dv = new DataView(buf);
  const ws = (off, s) => { for (let k = 0; k < s.length; k++) dv.setUint8(off + k, s.charCodeAt(k)); };
  ws(0, 'RIFF');
  dv.setUint32(4, 36 + dataLen, true);
  ws(8, 'WAVE');
  ws(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // 单声道
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true); // byte rate
  dv.setUint16(32, 2, true); // block align
  dv.setUint16(34, 16, true);
  ws(36, 'data');
  dv.setUint32(40, dataLen, true);
  const bytes = new Uint8Array(buf, 44);
  const view = new DataView(buf, 44);
  for (let i = 0; i < pcm.length; i++) view.setInt16(i * 2, pcm[i], true);
  return buf;
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? String(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// 逐槽·逐音长表（主交付物）。
export function solutionToCsv(solution) {
  const header = [
    'slot_index', 'slot_number', 'start_ms', 'end_ms', 'duration_ms',
    'global_offset_cents', 'locked', 'lock_offset_cents',
    'note_id', 'midi_key', 'relative_cents', 'weight', 'actual_offset_cents',
    'continues_across_slots', 'run_id',
  ];
  const lines = [header.join(',')];
  for (const s of solution.slots) {
    for (const n of s.notes) {
      lines.push([
        s.index, s.index + 1, s.startMs, s.endMs, s.ms,
        s.globalOffset, s.locked ? 1 : 0, s.lockValue ?? '',
        n.id, n.key, n.rel, n.weight, n.actual,
        n.continues ? 1 : 0, n.runId,
      ].map(csvCell).join(','));
    }
  }
  return '﻿' + lines.join('\r\n'); // UTF-8 BOM，Excel 友好
}

// 逐槽摘要表（每槽一行，含候选与全部音明细）。
export function slotSummaryToCsv(solution) {
  const header = [
    'slot_index', 'slot_number', 'start_ms', 'end_ms', 'duration_ms',
    'global_offset_cents', 'locked', 'candidates', 'slot_weighted_sq_error', 'global_jump_cents',
    'notes(id:key:rel:weight:actual)',
  ];
  const lines = [header.join(',')];
  for (const s of solution.slots) {
    lines.push([
      s.index, s.index + 1, s.startMs, s.endMs, s.ms,
      s.globalOffset, s.locked ? 1 : 0,
      s.candidates.join('|'),
      Math.round(s.cost1 * 1e6) / 1e6,
      s.jump,
      s.notes.map((n) => `${n.id}:${n.key}:${n.rel}:${n.weight}:${Math.round(n.actual * 1e6) / 1e6}`).join(';'),
    ].map(csvCell).join(','));
  }
  return '﻿' + lines.join('\r\n');
}

export function solutionToJson(solution, meta = {}) {
  return JSON.stringify({
    format: 'ensemble-tuning-solution/v1',
    generatedAt: new Date().toISOString(),
    ...meta,
    totals: solution.totals,
    lexTiebreak: solution.lexTiebreak,
    sequence: solution.sequence,
    slots: solution.slots.map((s) => ({
      slot: s.index + 1,
      index: s.index,
      startMs: s.startMs,
      endMs: s.endMs,
      ms: s.ms,
      candidates: s.candidates,
      globalOffsetCents: s.globalOffset,
      locked: s.locked,
      lockOffsetCents: s.lockValue,
      slotWeightedSqError: s.cost1,
      globalJumpCents: s.jump,
      notes: s.notes.map((n) => ({
        noteId: n.id,
        midiKey: n.key,
        relativeCents: n.rel,
        weight: n.weight,
        actualOffsetCents: n.actual,
        continuesAcrossSlots: n.continues,
      })),
    })),
  }, null, 2);
}
