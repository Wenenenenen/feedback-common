"use strict";
/*
 * 六键节奏关指法分配 —— 纯求解逻辑（无任何第三方依赖）
 *
 * 规则（与样例 chart-fingering.json 的 rules 字段一致）：
 *  - 键 0..5，指 0..3；指 0、1 为一手，指 2、3 为一手。
 *  - 同一手两指同时占键时，指号小者必须落在较小键上；不占键的指不参与排序。
 *  - tail 为 null 是点音，只占起拍；否则为长音，占指占键直到尾拍。
 *  - 每个事件拍先释放尾拍等于本拍的长音，再联合分配本拍全部起音。
 *  - 同一时刻每指每键至多使用一次；空闲指保留上次落键，移动分 = |新键-旧键|。
 *
 * 优化目标（字典序，前者优先）：
 *  1) 全谱最大单指单次移动最小；2) 移动总和最小；
 *  3) 按音符输入顺序的 (指号, 键号) 序列字典序最小。
 *
 * 解法：按起拍分层的动态规划。状态 = 各指末次落键 + 各指当前长音占位，
 * 同状态按 (最大移动, 总移动, 前缀字典序) 支配合并，只保留一个最优条目。
 * 层为空 => 严格证明无解；预算耗尽 => 超时（与无解分开上报）。
 */
(function (global) {
  const NF = 4; // 指数
  const NK = 6; // 键数
  const HANDS = [[0, 1], [2, 3]];
  const ALL_MASK = (1 << (NF * NK)) - 1;
  const FORMAT_VERSION = "six-key-fingering/assignment+locks/v1";

  function isInt(v) { return Number.isInteger(v); }

  function pairMask(pairs) {
    let m = 0;
    for (const p of pairs) m |= 1 << (p[0] * NK + p[1]);
    return m;
  }

  function pushMap(map, key, val) {
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); }
    arr.push(val);
  }

  /* ---------------- 校验 ---------------- */

  function validateChart(chart, locks) {
    const errors = [];
    if (!chart || typeof chart !== "object" || Array.isArray(chart)) {
      return { ok: false, errors: ["谱面必须是 JSON 对象"], lockMap: {} };
    }
    const ik = chart.initialKeys;
    if (!Array.isArray(ik) || ik.length !== NF ||
        !ik.every(v => isInt(v) && v >= 0 && v < NK)) {
      errors.push("initialKeys 必须是长度 4、取值 0..5 的整数数组");
    }
    if (!Array.isArray(chart.notes)) {
      errors.push("notes 必须是数组");
      return { ok: false, errors, lockMap: {} };
    }
    if (chart.notes.length > 6000) {
      errors.push("音符数 " + chart.notes.length + " 超过 6000 上限");
    }
    const ids = new Set();
    chart.notes.forEach((n, i) => {
      const ctx = "notes[" + i + "]";
      if (!n || typeof n !== "object") { errors.push(ctx + " 不是对象"); return; }
      if (typeof n.id !== "string" || n.id === "") {
        errors.push(ctx + ".id 必须是非空字符串");
      } else if (ids.has(n.id)) {
        errors.push(ctx + ".id \"" + n.id + "\" 重复");
      } else {
        ids.add(n.id);
      }
      if (!isInt(n.at) || n.at < 0) errors.push(ctx + "(" + n.id + ") 的 at 必须是非负整数");
      if (!(n.tail === null || n.tail === undefined) &&
          !(isInt(n.tail) && isInt(n.at) && n.tail > n.at)) {
        errors.push(ctx + "(" + n.id + ") 的 tail 必须为 null 或严格大于 at 的整数");
      }
      if (n.allowed !== undefined) {
        if (!Array.isArray(n.allowed)) {
          errors.push(ctx + "(" + n.id + ") 的 allowed 必须是数组");
        } else {
          const seen = new Set();
          for (const p of n.allowed) {
            if (!Array.isArray(p) || p.length !== 2 ||
                !isInt(p[0]) || !isInt(p[1]) ||
                p[0] < 0 || p[0] >= NF || p[1] < 0 || p[1] >= NK) {
              errors.push(ctx + "(" + n.id + ") allowed 含非法指键对 " + JSON.stringify(p));
              continue;
            }
            const s = p[0] * NK + p[1];
            if (seen.has(s)) errors.push(ctx + "(" + n.id + ") allowed 中 " + JSON.stringify(p) + " 重复");
            seen.add(s);
          }
        }
      }
    });

    const lockMap = {};
    if (locks !== undefined && locks !== null) {
      if (typeof locks !== "object" || Array.isArray(locks)) {
        errors.push("locks 必须是 id -> [指号,键号] 的对象");
      } else {
        for (const [id, p] of Object.entries(locks)) {
          if (!ids.has(id)) { errors.push("锁引用的音符 id \"" + id + "\" 不存在"); continue; }
          if (!Array.isArray(p) || p.length !== 2 ||
              !isInt(p[0]) || !isInt(p[1]) ||
              p[0] < 0 || p[0] >= NF || p[1] < 0 || p[1] >= NK) {
            errors.push("锁 \"" + id + "\" 的指键对 " + JSON.stringify(p) + " 非法");
            continue;
          }
          const note = chart.notes.find(n => n.id === id);
          const mask = note.allowed === undefined ? ALL_MASK : pairMask(note.allowed);
          if (!(mask & (1 << (p[0] * NK + p[1])))) {
            errors.push("锁 \"" + id + "\" 的 [" + p[0] + "," + p[1] + "] 不在该音符 allowed 内");
          }
          lockMap[id] = [p[0], p[1]];
        }
      }
    }
    return { ok: errors.length === 0, errors, lockMap };
  }

  /* ---------------- 建模 ---------------- */

  function buildModel(chart, lockMap) {
    const notes = chart.notes.map((n, ord) => {
      const mask = n.allowed === undefined ? ALL_MASK : pairMask(n.allowed);
      const cands = [];
      for (let f = 0; f < NF; f++) {
        for (let k = 0; k < NK; k++) {
          if (mask & (1 << (f * NK + k))) cands.push([f, k]);
        }
      }
      const lock = lockMap && lockMap[n.id] ? lockMap[n.id].slice() : null;
      return {
        id: n.id, ord, at: n.at,
        tail: n.tail === null || n.tail === undefined ? null : n.tail,
        mask, cands, lock,
        activeCands: lock ? [lock] : cands
      };
    });
    const startsAt = new Map(); // 拍 -> 起音 ord（按输入顺序）
    const tailsAt = new Map();  // 拍 -> 长音 ord
    const beatSet = new Set();
    for (const n of notes) {
      beatSet.add(n.at);
      pushMap(startsAt, n.at, n.ord);
      if (n.tail !== null) { beatSet.add(n.tail); pushMap(tailsAt, n.tail, n.ord); }
    }
    return {
      notes,
      startsAt,
      tailsAt,
      startBeats: [...startsAt.keys()].sort((a, b) => a - b),
      eventBeats: [...beatSet].sort((a, b) => a - b),
      initialKeys: chart.initialKeys.slice()
    };
  }

  /* ---------------- 状态工具 ---------------- */

  function stateKey(lk, holds) {
    let s = lk[0] + "." + lk[1] + "." + lk[2] + "." + lk[3] + "|";
    for (let f = 0; f < NF; f++) {
      const h = holds[f];
      if (h) s += f + ":" + h.k + ":" + h.t + ";";
    }
    return s;
  }

  // 释放尾拍 <= beat 的长音（先释放同拍到尾的，再分配本拍起音）
  function releaseHolds(holds, beat) {
    const out = new Array(NF).fill(null);
    for (let f = 0; f < NF; f++) {
      const h = holds[f];
      if (h && h.t > beat) out[f] = h;
    }
    return out;
  }

  function occupiedKey(f, holds, picks, picksBase) {
    const h = holds[f];
    if (h) return h.k;
    for (let i = 0; i < picks.length; i++) {
      const p = picks[i];
      if (p && p[picksBase] === f) return p[picksBase + 1];
    }
    return null;
  }

  // 同层条目字典序：父条目的层内排名（= 完整前缀序）优先，再比本拍元组
  function cmpTuple(a, b) {
    for (let i = 0; i < a.length; i++) {
      if (a[i][0] !== b[i][0]) return a[i][0] - b[i][0];
      if (a[i][1] !== b[i][1]) return a[i][1] - b[i][1];
    }
    return 0;
  }

  /* ---------------- 求解（两阶段 DP） ---------------- */

  function solve(model, opts) {
    opts = opts || {};
    const t0 = Date.now();
    const timeLimitMs = opts.timeLimitMs != null ? opts.timeLimitMs : 10000;
    const nodeLimit = opts.nodeLimit != null ? opts.nodeLimit : 500000000;
    let nodes = 0;
    let statesPeak = 0;
    let lastBeat = null;
    const budgetLeft = () =>
      (nodes & 1023) !== 0 || (Date.now() - t0 < timeLimitMs && nodes < nodeLimit);

    /* 共享的转移枚举：给定释放态分组，产出本拍可行的 (指,键) 元组。
     * 按“与拍无关的结构”缓存，跨层/跨阶段复用。 */
    const transCache = new Map();
    const enumerateTuples = (lk, holds, candLists, heldF, heldK) => {
      const usedF = heldF.slice();
      const usedK = heldK.slice();
      const pick = new Array(candLists.length).fill(null);
      const out = [];
      let stepMax = 0, stepSum = 0;
      const handOkNow = () => {
        for (const [lo, hi] of HANDS) {
          const kl = occupiedKey(lo, holds, pick, 0);
          const kh = occupiedKey(hi, holds, pick, 0);
          if (kl !== null && kh !== null && kl >= kh) return false;
        }
        return true;
      };
      const leaf = () => {
        if (!handOkNow()) return;
        nodes++;
        out.push({ tuple: pick.map(p => p), mx: stepMax, sum: stepSum });
      };
      const dfs = (i) => {
        if (i === candLists.length) { leaf(); return; }
        for (const p of candLists[i]) {
          const f = p[0], k = p[1];
          if (usedF[f] || usedK[k]) continue;
          const d = Math.abs(k - lk[f]);
          usedF[f] = true; usedK[k] = true; pick[i] = p;
          const prevMax = stepMax;
          stepMax = Math.max(stepMax, d);
          stepSum += d;
          dfs(i + 1);
          stepSum -= d;
          stepMax = prevMax;
          usedF[f] = false; usedK[k] = false; pick[i] = null;
        }
      };
      dfs(0);
      return out;
    };

    // 为一个释放态准备候选与（缓存的）可行元组；dead=true 表示该态本拍必败
    const prepareGroup = (lk, holds, beatNotes) => {
      const heldF = new Array(NF).fill(false);
      const heldK = new Array(NK).fill(false);
      for (let f = 0; f < NF; f++) {
        const h = holds[f];
        if (h) { heldF[f] = true; heldK[h.k] = true; }
      }
      const candLists = new Array(beatNotes.length);
      for (let i = 0; i < beatNotes.length; i++) {
        const list = beatNotes[i].activeCands.filter(p => !heldF[p[0]] && !heldK[p[1]]);
        if (list.length === 0) return { dead: true };
        candLists[i] = list;
      }
      let csig = "lk" + lk.join(",") + ";hf";
      for (let f = 0; f < NF; f++) {
        const h = holds[f];
        if (h) csig += f + ":" + h.k + ",";
      }
      for (let i = 0; i < candLists.length; i++) {
        let cm = 0;
        for (const p of candLists[i]) cm |= 1 << (p[0] * NK + p[1]);
        csig += "|" + cm + (beatNotes[i].tail !== null ? "L" : "P");
      }
      let tuples = transCache.get(csig);
      if (!tuples) {
        tuples = enumerateTuples(lk, holds, candLists, heldF, heldK);
        transCache.set(csig, tuples);
      }
      return { dead: false, tuples };
    };

    // 由元组构建目标态（lk、holds）与本拍 pairs
    const applyTuple = (lk, holds, tuple, beatNotes) => {
      const nlk = lk.slice();
      const nholds = holds.map(h => h);
      const pairs = new Array(tuple.length);
      for (let i = 0; i < tuple.length; i++) {
        const f = tuple[i][0], k = tuple[i][1];
        const note = beatNotes[i];
        nlk[f] = k;
        pairs[i] = [note.ord, f, k];
        if (note.tail !== null) nholds[f] = { k, t: note.tail, ord: note.ord };
      }
      return { csk: stateKey(nlk, nholds), lk: nlk, holds: nholds, pairs };
    };

    const startBeats = model.startBeats;

    /* ===== 阶段一：可行性 DP（层只存可达状态，不含代价/父链）=====
     * 状态键必须含尾拍（同“占键结构、不同尾拍”的状态释放时机不同，不能合并），
     * 用 stateKey 字符串去重；整数码只服务于转移缓存签名。对移动上限 capM 判可达。 */
    const feasibilityPass = (capM) => {
      let reach = new Map(); // stateKey -> {lk, holds}
      const rootHolds = new Array(NF).fill(null);
      reach.set(stateKey(model.initialKeys, rootHolds), {
        lk: model.initialKeys.slice(), holds: rootHolds
      });
      for (let bi = 0; bi < startBeats.length; bi++) {
        const beat = startBeats[bi];
        const beatNotes = model.startsAt.get(beat).map(o => model.notes[o]);
        const next = new Map();
        for (const st of reach.values()) {
          nodes++;
          // 先释放尾拍 <= 本拍的长音
          const holds = releaseHolds(st.holds, beat);
          const heldF = new Array(NF).fill(false);
          const heldK = new Array(NK).fill(false);
          for (let f = 0; f < NF; f++) {
            const h = holds[f];
            if (h) { heldF[f] = true; heldK[h.k] = true; }
          }
          const candLists = new Array(beatNotes.length);
          let dead = false;
          for (let i = 0; i < beatNotes.length; i++) {
            const list = beatNotes[i].activeCands.filter(p => !heldF[p[0]] && !heldK[p[1]]);
            if (list.length === 0) { dead = true; break; }
            candLists[i] = list;
          }
          if (dead) continue;
          const prep = prepareGroupFromLists(st.lk, holds, candLists, beatNotes);
          if (prep.dead) continue;

          for (const tr of prep.tuples) {
            if (tr.mx > capM) continue;
            const nlk = st.lk.slice();
            const nholds = holds.map(h => h);
            for (let i = 0; i < tr.tuple.length; i++) {
              const f = tr.tuple[i][0], k = tr.tuple[i][1];
              const note = beatNotes[i];
              nlk[f] = k;
              if (note.tail !== null) nholds[f] = { k, t: note.tail, ord: note.ord };
            }
            const sk = stateKey(nlk, nholds);
            if (!next.has(sk)) next.set(sk, { lk: nlk, holds: nholds });
            if ((nodes & 1023) === 0 && !budgetLeft()) return { timeout: true, beat };
          }
        }
        if (next.size === 0) return { empty: true, beat, noteIds: beatNotes.map(n => n.id) };
        statesPeak = Math.max(statesPeak, next.size);
        reach = next;
        lastBeat = beat;
      }
      return { ok: true };
    };

    // prepareGroup 的候选已外部算好时的变体（复用同一套缓存）
    function prepareGroupFromLists(lk, holds, candLists, beatNotes) {
      let csig = "lk" + lk.join(",") + ";hf";
      for (let f = 0; f < NF; f++) {
        const h = holds[f];
        if (h) csig += f + ":" + h.k + ",";
      }
      for (let i = 0; i < candLists.length; i++) {
        let cm = 0;
        for (const p of candLists[i]) cm |= 1 << (p[0] * NK + p[1]);
        csig += "|" + cm + (beatNotes[i].tail !== null ? "L" : "P");
      }
      let tuples = transCache.get(csig);
      if (!tuples) {
        const heldF = new Array(NF).fill(false);
        const heldK = new Array(NK).fill(false);
        for (let f = 0; f < NF; f++) {
          const h = holds[f];
          if (h) { heldF[f] = true; heldK[h.k] = true; }
        }
        tuples = enumerateTuples(lk, holds, candLists, heldF, heldK);
        transCache.set(csig, tuples);
      }
      return { dead: false, tuples };
    }

    // 逐档尝试移动上限：cap=0 最常见且最便宜，可行即停（最多 NK 趟）。
    // 任一 cap 下层空都定位到同一“最早接不下去的起音拍”，取首次失败结果即可。
    let capM = -1, firstFail = null;
    for (let cap = 0; cap < NK; cap++) {
      const r = feasibilityPass(cap);
      if (r.timeout) {
        return { status: "timeout", beat: r.beat, lastProcessedBeat: lastBeat,
          nodes, ms: Date.now() - t0, statesPeak };
      }
      if (r.ok) { capM = cap; break; }
      if (!firstFail) firstFail = r;
    }
    if (capM < 0) {
      return { status: "infeasible", beat: firstFail.beat, noteIds: firstFail.noteIds,
        nodes, ms: Date.now() - t0, statesPeak };
    }

    /* ===== 阶段二：固定 capM 下的最优 DP =====
     * 每个目标态只保留 (总移动, 前缀字典序) 最优的一个条目
     * （capM 已固定，最大移动目标在阶段一保证；同态下 total 小者恒优，
     *   total 相同则字典序小者恒优，支配与后续选择无关，可安全合并）。 */
    const root = {
      lk: model.initialKeys.slice(),
      holds: new Array(NF).fill(null),
      total: 0, rank: 0,
      parent: null, tuple: null, pairs: null, depth: 0
    };
    root.sk = stateKey(root.lk, root.holds);
    let layer = [root];

    for (let bi = 0; bi < startBeats.length; bi++) {
      const beat = startBeats[bi];
      const beatNotes = model.startsAt.get(beat).map(o => model.notes[o]);
      const merged = new Map();

      // 释放态相同的条目共享枚举，按释放态分组
      const groups = new Map();
      for (const ent of layer) {
        const holds = releaseHolds(ent.holds, beat);
        const rk = stateKey(ent.lk, holds);
        let g = groups.get(rk);
        if (!g) { g = { lk: ent.lk, holds, ents: [] }; groups.set(rk, g); }
        g.ents.push(ent);
      }

      for (const g of groups.values()) {
        const prep = prepareGroup(g.lk, g.holds, beatNotes);
        if (prep.dead) continue;
        for (const tr of prep.tuples) {
          if (tr.mx > capM) continue;
          const r = applyTuple(g.lk, g.holds, tr.tuple, beatNotes);
          for (const ent of g.ents) {
            nodes++;
            const child = {
              sk: r.csk, lk: r.lk, holds: r.holds,
              total: ent.total + tr.sum,
              parent: ent, tuple: tr.tuple, pairs: r.pairs,
              depth: ent.depth + 1
            };
            const ex = merged.get(r.csk);
            let take = false;
            if (!ex) take = true;
            else if (child.total < ex.total) take = true;
            else if (child.total === ex.total) {
              // 字典序：父排名（完整前缀序）优先，再比本拍元组
              if (ent.rank !== ex.parent.rank) take = ent.rank < ex.parent.rank;
              else if (cmpTuple(tr.tuple, ex.tuple) < 0) take = true;
            }
            if (take) merged.set(r.csk, child);
          }
        }
        if (!budgetLeft()) {
          return { status: "timeout", beat, lastProcessedBeat: lastBeat,
            nodes, ms: Date.now() - t0, statesPeak };
        }
      }

      if (merged.size === 0) {
        // 阶段一已证明 capM 可行，走到这里属于内部错误，按超时外的失败显式上报
        return { status: "infeasible", beat, noteIds: beatNotes.map(n => n.id),
          nodes, ms: Date.now() - t0, statesPeak, unexpected: true };
      }
      const next = [...merged.values()];
      next.sort((a, b) =>
        a.total - b.total ||
        a.parent.rank - b.parent.rank ||
        cmpTuple(a.tuple, b.tuple));
      for (let i = 0; i < next.length; i++) next[i].rank = i;
      layer = next;
      statesPeak = Math.max(statesPeak, layer.length);
      lastBeat = beat;
    }

    // 终层最优：total 最小，其次字典序排名最小
    let best = layer[0];
    for (const e of layer) {
      if (e.total < best.total || (e.total === best.total && e.rank < best.rank)) best = e;
    }

    // 回溯出每个音符（按输入 ord）的 (指,键)
    const byOrd = new Array(model.notes.length);
    let cur = best, maxMove = 0;
    while (cur.parent) {
      for (let pi = 0; pi < cur.pairs.length; pi++) {
        const [ord, f, k] = cur.pairs[pi];
        byOrd[ord] = { finger: f, key: k };
      }
      // 最大单次移动由复核重算，避免额外存储
      cur = cur.parent;
    }
    const assignments = model.notes.map(n => ({
      id: n.id, finger: byOrd[n.ord].finger, key: byOrd[n.ord].key
    }));
    const check = verifyAssignment(model, byOrd);
    return {
      status: "solved",
      assignments,
      byOrd,
      metrics: { maxMove: check.ok ? check.metrics.maxMove : capM, totalMove: best.total },
      verify: check,
      capM,
      nodes, ms: Date.now() - t0, statesPeak,
      layers: startBeats.length
    };
  }
  /* ---------------- 独立复核（也用于核对导入的配法） ---------------- */

  // byOrd: 长度 = 音符数的数组，每项 {finger,key} 或 null
  function verifyAssignment(model, byOrd) {
    const errors = [];
    const notes = model.notes;
    if (!byOrd || byOrd.length !== notes.length || byOrd.some(a => !a)) {
      errors.push("配法未覆盖全部音符（" +
        (byOrd ? byOrd.filter(a => !a).length : notes.length) + " 个缺失）");
      return { ok: false, errors, metrics: null, timeline: [] };
    }
    const lk = model.initialKeys.slice();
    const holds = new Array(NF).fill(null); // f -> {k,t,ord}
    let totalMove = 0, maxMove = 0;
    const timeline = [];

    for (const beat of model.eventBeats) {
      const releases = [], presses = [];

      // 释放
      const relOrds = model.tailsAt.get(beat);
      if (relOrds) {
        for (const ord of relOrds) {
          const a = byOrd[ord];
          let slot = -1;
          for (let f = 0; f < NF; f++) {
            if (holds[f] && holds[f].ord === ord) { slot = f; break; }
          }
          if (slot < 0) {
            errors.push("拍 " + beat + " 找不到音符 " + notes[ord].id + " 的长音占位");
            continue;
          }
          releases.push({ id: notes[ord].id, ord, finger: slot, key: holds[slot].k });
          holds[slot] = null;
        }
      }

      // 按下
      const startOrds = model.startsAt.get(beat);
      if (startOrds) {
        const pressedF = new Set();
        const pressedK = new Set();
        for (const ord of startOrds) {
          const note = notes[ord];
          const a = byOrd[ord];
          const f = a.finger, k = a.key;
          if (!isInt(f) || f < 0 || f >= NF || !isInt(k) || k < 0 || k >= NK) {
            errors.push("音符 " + note.id + " 的指键对非法: " + JSON.stringify(a));
            continue;
          }
          if (!(note.mask & (1 << (f * NK + k)))) {
            errors.push("音符 " + note.id + " 的 (" + f + "," + k + ") 不在 allowed 内");
          }
          if (note.lock && (note.lock[0] !== f || note.lock[1] !== k)) {
            errors.push("音符 " + note.id + " 违背锁定: 锁 (" +
              note.lock[0] + "," + note.lock[1] + ") 实配 (" + f + "," + k + ")");
          }
          if (holds[f]) errors.push("音符 " + note.id + " 使用了仍被长音占用的指 " + f);
          if (pressedF.has(f)) errors.push("拍 " + beat + " 指 " + f + " 被使用多次");
          for (let g = 0; g < NF; g++) {
            if (holds[g] && holds[g].k === k) {
              errors.push("音符 " + note.id + " 使用了仍被长音占用的键 " + k);
            }
          }
          if (pressedK.has(k)) errors.push("拍 " + beat + " 键 " + k + " 被使用多次");
          pressedF.add(f); pressedK.add(k);

          const move = Math.abs(k - lk[f]);
          totalMove += move;
          if (move > maxMove) maxMove = move;
          presses.push({ id: note.id, ord, finger: f, key: k, move });
          lk[f] = k;
          if (note.tail !== null) holds[f] = { k, t: note.tail, ord };
        }
        // 手序
        for (const [lo, hi] of HANDS) {
          const occ = (f) => {
            if (holds[f]) return holds[f].k;
            const p = presses.find(x => x.finger === f);
            return p ? p.key : null;
          };
          const kl = occ(lo), kh = occ(hi);
          if (kl !== null && kh !== null && kl >= kh) {
            errors.push("拍 " + beat + " 手序违规: 指 " + lo + " 键 " + kl + " >= 指 " + hi + " 键 " + kh);
          }
        }
      }

      timeline.push({
        beat,
        releases,
        presses,
        lastKeys: lk.slice(),
        held: holds.map((h, f) => h ? { finger: f, key: h.k, tail: h.t, ord: h.ord } : null)
          .filter(Boolean),
        totalMove, maxMove
      });
    }

    return {
      ok: errors.length === 0,
      errors,
      metrics: { maxMove, totalMove },
      timeline
    };
  }

  /* ---------------- 便捷入口 ---------------- */

  function solveChart(chart, locks, opts) {
    const v = validateChart(chart, locks);
    if (!v.ok) return { status: "invalid", errors: v.errors };
    const model = buildModel(chart, v.lockMap);
    if (model.notes.length === 0) {
      return {
        status: "solved", assignments: [], byOrd: [],
        metrics: { maxMove: 0, totalMove: 0 },
        verify: verifyAssignment(model, []),
        nodes: 0, ms: 0, statesPeak: 0, layers: 0
      };
    }
    const res = solve(model, opts || {});
    if (res.status === "solved") res.model = model;
    return res;
  }

  // 对外部导入的配法做完整核对（chart + locks + assignments[{id,finger,key}]）
  function checkImported(chart, locks, assignments) {
    const v = validateChart(chart, locks);
    if (!v.ok) return { ok: false, errors: v.errors };
    const model = buildModel(chart, v.lockMap);
    const byOrd = new Array(model.notes.length).fill(null);
    const errors = [];
    if (!Array.isArray(assignments)) {
      return { ok: false, errors: ["assignments 必须是数组"], model };
    }
    const seen = new Set();
    for (const a of assignments) {
      if (!a || typeof a.id !== "string") {
        errors.push("存在缺少 id 的 assignment: " + JSON.stringify(a));
        continue;
      }
      const note = model.notes.find(n => n.id === a.id);
      if (!note) { errors.push("assignment 引用了未知音符 id \"" + a.id + "\""); continue; }
      if (seen.has(note.ord)) { errors.push("音符 " + a.id + " 出现多条 assignment"); continue; }
      seen.add(note.ord);
      byOrd[note.ord] = { finger: a.finger, key: a.key };
    }
    const check = verifyAssignment(model, byOrd);
    return {
      ok: errors.length === 0 && check.ok,
      errors: errors.concat(check.errors),
      metrics: check.metrics,
      timeline: check.timeline,
      model, byOrd
    };
  }

  const api = {
    FORMAT_VERSION,
    NF, NK, HANDS, ALL_MASK,
    validateChart,
    buildModel,
    solve,
    solveChart,
    verifyAssignment,
    checkImported,
    stateKey
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    global.Fingering = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
