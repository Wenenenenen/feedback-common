// 暗抽复核 —— 纯推理核心，无 DOM 依赖，可被页面与 Node 测试共同引用。
// 模型：
//   counts: [{type, count}] 牌堆构成（同名牌的实物副本等概率）
//   rounds: [{size: 1|2, slots: [{slot, type}], counts: [{types: [type...], count}]}]
//   query : {round, slot}
// 抽牌不放回；所有观测同时满足。完整槽位记录的物理权重 = ∏ c_t!/(c_t-u_t)!。

export function gcdBig(a, b) {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) { [a, b] = [b, a % b]; }
  return a;
}

// 约分，返回 {num, den}（BigInt）；分子为 0 时统一 den=1。
export function reduceFrac(num, den) {
  if (den === 0n) throw new Error("分母为零");
  if (num < 0n || den < 0n) throw new Error("概率分数出现负值");
  if (num === 0n) return { num: 0n, den: 1n };
  const g = gcdBig(num, den);
  return { num: num / g, den: den / g };
}

export function validateModel(model) {
  const errors = [];
  if (!model || typeof model !== "object") return ["根节点必须是对象"];
  const counts = model.counts;
  if (!Array.isArray(counts) || counts.length === 0) {
    errors.push("牌堆构成必须是非空数组");
  }
  const names = new Set();
  let total = 0;
  if (Array.isArray(counts)) {
    if (counts.length > 8) errors.push("牌种最多 8 种");
    for (const item of counts) {
      if (!item || typeof item.type !== "string" || item.type.trim() === "") {
        errors.push("存在空牌种名"); continue;
      }
      const name = item.type.trim();
      if (names.has(name)) errors.push(`牌种名重复：${name}`);
      names.add(name);
      if (!Number.isInteger(item.count) || item.count < 1 || item.count > 30) {
        errors.push(`牌种 ${name} 的张数必须是 1..30 的整数`);
      } else {
        total += item.count;
      }
    }
    if (total > 30) errors.push(`牌堆总张数 ${total} 超过 30`);
  }
  if (!Array.isArray(model.rounds) || model.rounds.length === 0) {
    errors.push("至少需要一个批次");
  } else if (names.size) {
    model.rounds.forEach((r, i) => {
      if (!r || (r.size !== 1 && r.size !== 2)) {
        errors.push(`第 ${i + 1} 批的抽牌张数必须是 1 或 2`); return;
      }
      (r.slots || []).forEach((o) => {
        if (!Number.isInteger(o.slot) || o.slot < 0 || o.slot >= r.size) {
          errors.push(`第 ${i + 1} 批的槽位观测超出范围`);
        }
        if (!names.has(o.type)) errors.push(`第 ${i + 1} 批锁定了不存在的牌种：${o.type}`);
      });
      (r.counts || []).forEach((o) => {
        if (!Array.isArray(o.types) || o.types.length === 0) {
          errors.push(`第 ${i + 1} 批存在空集合观测`); return;
        }
        for (const t of o.types) if (!names.has(t)) errors.push(`第 ${i + 1} 批集合观测含不存在的牌种：${t}`);
        if (!Number.isInteger(o.count) || o.count < 0 || o.count > r.size) {
          errors.push(`第 ${i + 1} 批集合张数必须在 0..${r.size} 之间`);
        }
      });
    });
    const q = model.query;
    if (!q || !Number.isInteger(q.round) || q.round < 0 || q.round >= model.rounds.length) {
      errors.push("查询批次超出范围");
    } else {
      const r = model.rounds[q.round];
      if (!Number.isInteger(q.slot) || q.slot < 0 || q.slot >= (r?.size ?? 1)) {
        errors.push("查询槽位超出该批范围");
      }
    }
    const drawn = model.rounds.reduce((a, r) => a + (r.size === 1 || r.size === 2 ? r.size : 0), 0);
    if (total > 0 && drawn > total) errors.push(`累计抽牌 ${drawn} 张，超过牌堆总张数 ${total}`);
  }
  return errors;
}

// 枚举一批内所有满足本批观测的槽位分配，按 (增量向量, 查询槽牌种) 聚合计数。
// querySlot 为 null 时不区分查询槽；delta[t] 为本批抽到第 t 种的张数。
function enumerateRound(round, T, typeIndex, querySlot) {
  const s = round.size;
  const locks = new Map();
  for (const o of round.slots || []) locks.set(o.slot, typeIndex.get(o.type));
  const countObs = (round.counts || []).map((o) => ({
    set: new Set(o.types.map((t) => typeIndex.get(t))),
    count: o.count,
  }));

  const assignments = [];
  const cur = new Array(s).fill(0);
  const walk = (pos) => {
    if (pos === s) { assignments.push(cur.slice()); return; }
    if (locks.has(pos)) { cur[pos] = locks.get(pos); walk(pos + 1); return; }
    for (let t = 0; t < T; t++) { cur[pos] = t; walk(pos + 1); }
  };
  walk(0);

  const groups = new Map();
  for (const a of assignments) {
    let ok = true;
    for (const o of countObs) {
      let k = 0;
      for (const t of a) if (o.set.has(t)) k++;
      if (k !== o.count) { ok = false; break; }
    }
    if (!ok) continue;
    const delta = new Array(T).fill(0);
    for (const t of a) delta[t]++;
    const qType = querySlot == null ? -1 : a[querySlot];
    const key = delta.join(",") + "#" + qType;
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  return [...groups.entries()].map(([key, mult]) => {
    const [vec, qRaw] = key.split("#");
    return { delta: vec.split(",").map(Number), mult, qType: Number(qRaw) };
  });
}

// 主推理：带标记的动态规划。
// 查询批次之前只保存无标记总权重；查询批次按查询槽牌种分流；之后逐分量传播。
export function infer(model) {
  const errors = validateModel(model);
  if (errors.length) return { ok: false, errors };

  const T = model.counts.length;
  const typeNames = model.counts.map((d) => d.type.trim());
  const caps = model.counts.map((d) => d.count);
  const N = caps.reduce((a, b) => a + b, 0);
  const rounds = model.rounds;
  const S = rounds.reduce((a, r) => a + r.size, 0);
  const typeIndex = new Map(typeNames.map((n, i) => [n, i]));
  const qRound = model.query.round;
  const qSlot = model.query.slot;

  const strides = new Array(T);
  let acc = 1;
  for (let t = 0; t < T; t++) { strides[t] = acc; acc *= caps[t] + 1; }
  const totalKeys = acc;
  const encode = (u) => {
    let k = 0;
    for (let t = 0; t < T; t++) k += u[t] * strides[t];
    return k;
  };
  const decodeAt = (k) => {
    const u = new Array(T);
    for (let t = 0; t < T; t++) u[t] = Math.floor(k / strides[t]) % (caps[t] + 1);
    return u;
  };

  // 预计算每批选项（delta 预先编码；mult 预算为 BigInt）
  const options = rounds.map((r, i) => {
    const opts = enumerateRound(r, T, typeIndex, i === qRound ? qSlot : null);
    return opts.map((o) => ({ dk: encode(o.delta), delta: o.delta, mult: BigInt(o.mult), qType: o.qType }));
  });

  // 某状态对某批的合法转移，扁平三元组 [nk, mul, qType, ...]
  const expand = (ri, key) => {
    const u = decodeAt(key);
    const out = [];
    for (const opt of options[ri]) {
      let p = opt.mult;
      let valid = true;
      for (let t = 0; t < T; t++) {
        const d = opt.delta[t];
        if (d === 0) continue;
        if (u[t] + d > caps[t]) { valid = false; break; }
        for (let j = 0; j < d; j++) p *= BigInt(caps[t] - u[t] - j);
      }
      if (valid) out.push(key + opt.dk, p, opt.qType);
    }
    return out;
  };

  // —— 阶段 1：查询批次之前，密集数组 + 活跃键列表 ——
  let scalar = new Array(totalKeys).fill(0n);
  let active = [0];
  scalar[0] = 1n;
  for (let i = 0; i < qRound; i++) {
    const next = new Array(totalKeys).fill(0n);
    const nextActive = [];
    for (const key of active) {
      const w = scalar[key];
      const tr = expand(i, key);
      for (let k = 0; k < tr.length; k += 3) {
        const nk = tr[k];
        if (next[nk] === 0n) nextActive.push(nk);
        next[nk] += w * tr[k + 1];
      }
    }
    scalar = next;
    active = nextActive;
  }

  // —— 阶段 2：查询批次，按查询槽牌种分流为分量数组 ——
  let marked = new Array(totalKeys).fill(null);
  let mActive = [];
  for (const key of active) {
    const w = scalar[key];
    const tr = expand(qRound, key);
    for (let k = 0; k < tr.length; k += 3) {
      const nk = tr[k];
      let arr = marked[nk];
      if (!arr) { arr = new Array(T).fill(0n); marked[nk] = arr; mActive.push(nk); }
      arr[tr[k + 2]] += w * tr[k + 1];
    }
  }

  // —— 阶段 3：后续批次，逐分量传播 ——
  for (let i = qRound + 1; i < rounds.length; i++) {
    const next = new Array(totalKeys).fill(null);
    const nextActive = [];
    for (const key of mActive) {
      const arr = marked[key];
      const tr = expand(i, key);
      for (let k = 0; k < tr.length; k += 3) {
        const mul = tr[k + 1];
        const nk = tr[k];
        let target = next[nk];
        if (!target) { target = new Array(T).fill(0n); next[nk] = target; nextActive.push(nk); }
        for (let t = 0; t < T; t++) if (arr[t]) target[t] += arr[t] * mul;
      }
    }
    marked = next;
    mActive = nextActive;
  }

  const Zx = new Array(T).fill(0n);
  const nextNum = new Array(T).fill(0n);
  for (const key of mActive) {
    const arr = marked[key];
    const u = decodeAt(key);
    let w = 0n;
    for (let t = 0; t < T; t++) { Zx[t] += arr[t]; w += arr[t]; }
    if (S < N) {
      for (let t = 0; t < T; t++) nextNum[t] += w * BigInt(caps[t] - u[t]);
    }
  }
  const Z = Zx.reduce((a, b) => a + b, 0n);
  if (Z === 0n) return { ok: true, consistent: false, N, S, typeNames };

  const slotProbs = Zx.map((num) => reduceFrac(num, Z));
  let nextProbs = null;
  if (S < N) {
    const den = BigInt(N - S) * Z;
    nextProbs = nextNum.map((num) => reduceFrac(num, den));
  }
  return { ok: true, consistent: true, N, S, typeNames, slotProbs, nextProbs };
}
