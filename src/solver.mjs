// 弯音分轨精确求解器（无第三方规划库）
//
// 模型：3 条通道，每条同时至多一个音；同刻先释放再起音；
// 同通道前音 end 恰等于后音 start 时产生衔接费用 |末码-首码|，否则该刻回中（费用 0）。
// 目标字典序：①保留总分最大 ②总衔接费用最小 ③通道向量字典序最小（丢弃记为 4，排在 1/2/3 后）。
//
// 算法：
//   前向可达：逐刻度维护“存活音 → 槽位”的可达状态集（槽位与物理通道无关，键规范化）。
//   后向 DP：从末尾空状态回推每个状态到曲终的最优 (score, cost) 元组，元组按 (分高, 费低) 比较。
//   字典序重建：按文件顺序为每个起音组枚举 (通道/丢弃) 组合，取第一个延续全局最优的方案。
// 重叠 ≤ 6、通道 3，单刻度状态数上界 Σ C(6,k)·P(3,k) = 229，状态键可精确压入一个 double。

const BASE = 6001; // 音 id + 1，0 保留给空槽；6000 音最大 id 5999 → 6000 < BASE
const POW = [1, BASE, BASE * BASE];
const FREE = 0;
const DROP = 4; // 输出向量中的丢弃标记

// 槽位键：槽内为 (noteId+1)，0 表示空槽
function decodeKey(key) {
  const a = key % BASE;
  const b = ((key - a) / BASE) % BASE;
  const c = ((key - a - b * BASE) / (BASE * BASE)) | 0;
  const ids = [a - 1, b - 1, c - 1]; // -1 表示空
  const occ = [];
  if (a !== FREE) occ.push(0);
  if (b !== FREE) occ.push(1);
  if (c !== FREE) occ.push(2);
  return { ids, occ };
}

// 释放指定存活音后的键（必然存在于某槽）
function releaseKey(key, nid) {
  const dec = decodeKey(key);
  for (const s of dec.occ) {
    if (dec.ids[s] === nid) return key - (nid + 1) * POW[s];
  }
  return key;
}

// 构建事件序列：每刻度先释放（end==tick）后起音（start==tick）
function buildEvents(notes) {
  const startGroups = new Map();
  const endGroups = new Map();
  notes.forEach((nt, id) => {
    if (!startGroups.has(nt.start)) startGroups.set(nt.start, []);
    startGroups.get(nt.start).push(id);
    if (!endGroups.has(nt.end)) endGroups.set(nt.end, []);
    endGroups.get(nt.end).push(id);
  });
  const startTicks = [...startGroups.keys()].sort((a, b) => a - b);
  const endTicks = [...endGroups.keys()].sort((a, b) => a - b);
  const events = [];
  let si = 0;
  let ei = 0;
  while (si < startTicks.length || ei < endTicks.length) {
    const ts = si < startTicks.length ? startTicks[si] : Infinity;
    const te = ei < endTicks.length ? endTicks[ei] : Infinity;
    if (te < ts) {
      events.push({ tick: te, kind: 'end-only', endingIds: endGroups.get(te) });
      ei++;
    } else if (ts < te) {
      events.push({ tick: ts, kind: 'start', ids: startGroups.get(ts), endingIds: [] });
      si++;
    } else {
      // 同刻：先释放再起音，释放逻辑在 start 事件内部先做
      events.push({ tick: ts, kind: 'start', ids: startGroups.get(ts), endingIds: endGroups.get(ts) });
      si++;
      ei++;
    }
  }
  return events;
}

// 起音组转移枚举。
// mode: 'forward' 只收可达键；'backward' 每条边产出 [toKey, addScore, addCost]；
//       'lex' 严格字典序逐条调用 askEdge，首个返回 true 的组合即答案
function enumerateStart(notes, endingIds, startIds, fromKey, mode, askEdge) {
  // 释放：先把本刻结束的音全部移出，记录每个槽释放音的末码供衔接费用使用
  let relKey = fromKey;
  const relLast = [null, null, null];
  for (const nid of endingIds) {
    const dec = decodeKey(relKey);
    for (const s of dec.occ) {
      if (dec.ids[s] === nid) {
        relLast[s] = notes[nid].lastCode;
        relKey -= (nid + 1) * POW[s];
        break;
      }
    }
  }
  const relDec = decodeKey(relKey);
  const freeSlots = [];
  for (let s = 0; s < 3; s++) if (relDec.ids[s] === -1) freeSlots.push(s);

  if (mode === 'forward') {
    const reach = new Set();
    const rec = (gi, curKey, freeMask) => {
      if (gi === startIds.length) { reach.add(curKey); return; }
      const nid = startIds[gi];
      const nt = notes[nid];
      for (const s of freeSlots) {
        if (!(freeMask & (1 << s)) || !nt.channels.includes(s + 1)) continue;
        rec(gi + 1, curKey + (nid + 1) * POW[s], freeMask & ~(1 << s));
      }
      if (!nt.required) rec(gi + 1, curKey, freeMask); // 丢弃排最后（字典序）
    };
    rec(0, relKey, 7);
    return reach;
  }

  if (mode === 'backward') {
    const edges = [];
    const rec = (gi, curKey, freeMask, addScore, addCost) => {
      if (gi === startIds.length) {
        edges.push([curKey, addScore, addCost]);
        return;
      }
      const nid = startIds[gi];
      const nt = notes[nid];
      for (const s of freeSlots) {
        if (!(freeMask & (1 << s)) || !nt.channels.includes(s + 1)) continue;
        const handoff = relLast[s] !== null ? Math.abs(relLast[s] - nt.firstCode) : 0;
        rec(gi + 1, curKey + (nid + 1) * POW[s], freeMask & ~(1 << s),
          addScore + nt.score, addCost + handoff);
      }
      if (!nt.required) rec(gi + 1, curKey, freeMask, addScore, addCost);
    };
    rec(0, relKey, 7, 0, 0);
    return edges;
  }

  // lex：逐条生成完整组合，通道升序在前、丢弃在最后 → 全局字典序
  let chosen = null;
  const rec = (gi, curKey, freeMask, addScore, addCost, choiceVec) => {
    if (chosen) return;
    if (gi === startIds.length) {
      if (askEdge(curKey, addScore, addCost)) {
        chosen = { key: curKey, choice: choiceVec.slice() };
      }
      return;
    }
    const nid = startIds[gi];
    const nt = notes[nid];
    for (const s of freeSlots) {
      if (!(freeMask & (1 << s)) || !nt.channels.includes(s + 1)) continue;
      const handoff = relLast[s] !== null ? Math.abs(relLast[s] - nt.firstCode) : 0;
      choiceVec[gi] = s + 1;
      rec(gi + 1, curKey + (nid + 1) * POW[s], freeMask & ~(1 << s),
        addScore + nt.score, addCost + handoff, choiceVec);
    }
    if (!nt.required) {
      choiceVec[gi] = DROP;
      rec(gi + 1, curKey, freeMask, addScore, addCost, choiceVec);
    }
  };
  rec(0, relKey, 7, 0, 0, new Array(startIds.length));
  return chosen;
}

async function yieldCheck(cancelToken, counter) {
  if ((counter & 4095) === 0) {
    await new Promise((r) => setTimeout(r, 0));
    if (cancelToken && cancelToken.cancelled) throw new Error('__CANCELLED__');
  }
}

// 元组择优：分高优先，同分费低
function better(s1, c1, s2, c2) {
  return s1 > s2 || (s1 === s2 && c1 < c2);
}

// 主求解入口。返回
// { ok:true, assignments:[1..3|4], totalScore, totalCost }
// 或 { ok:false, infeasibleTick, infeasibleNoteIndex }
// 取消时 throw '__CANCELLED__'
export async function solve(notes, cancelToken = null) {
  const events = buildEvents(notes);
  const K = POW[2] * BASE; // > 任何状态键，复合键 = tag*K + stateKey 仍 < 2^53
  const frontierKeys = [[0]];
  const reachMap = new Map();
  let counter = 0;

  // ---------- 前向可达 ----------
  for (let j = 0; j < events.length; j++) {
    const ev = events[j];
    const prev = frontierKeys[j];
    const nextSet = new Set();

    if (ev.kind === 'end-only') {
      for (const key of prev) {
        let nk = key;
        for (const nid of ev.endingIds) nk = releaseKey(nk, nid);
        nextSet.add(nk);
        counter++;
        await yieldCheck(cancelToken, counter);
      }
    } else {
      for (const key of prev) {
        const reach = enumerateStart(notes, ev.endingIds, ev.ids, key, 'forward');
        for (const nk of reach) nextSet.add(nk);
        counter++;
        await yieldCheck(cancelToken, counter);
      }
      if (nextSet.size === 0) {
        // 必留音首次排不进去（必留无法丢弃才会清空；全可丢弃时至少有全丢解）
        const firstRequired = ev.ids.find((id) => notes[id].required);
        return {
          ok: false,
          infeasibleTick: ev.tick,
          infeasibleNoteIndex: firstRequired !== undefined ? firstRequired : ev.ids[0],
        };
      }
    }
    const arr = [...nextSet];
    frontierKeys.push(arr);
    const tag = j + 1;
    for (const k of arr) reachMap.set(tag * K + k, 1);
  }

  // ---------- 后向 DP（score/cost 双表，元组择优） ----------
  const scoreMap = new Map();
  const costMap = new Map();
  const lastTag = events.length;
  scoreMap.set(lastTag * K + 0, 0);
  costMap.set(lastTag * K + 0, 0);

  for (let j = events.length - 1; j >= 0; j--) {
    const ev = events[j];
    const tagNext = j + 1;
    const tagCur = j;
    if (ev.kind === 'end-only') {
      for (const key of frontierKeys[j]) {
        let nk = key;
        for (const nid of ev.endingIds) nk = releaseKey(nk, nid);
        const ck = tagNext * K + nk;
        if (scoreMap.has(ck)) {
          scoreMap.set(tagCur * K + key, scoreMap.get(ck));
          costMap.set(tagCur * K + key, costMap.get(ck));
        }
        counter++;
        await yieldCheck(cancelToken, counter);
      }
    } else {
      for (const key of frontierKeys[j]) {
        const edges = enumerateStart(notes, ev.endingIds, ev.ids, key, 'backward');
        let bestS = -1;
        let bestC = 0;
        for (const [toKey, addS, addC] of edges) {
          const vk = tagNext * K + toKey;
          const s2 = scoreMap.get(vk);
          if (s2 === undefined) continue;
          const candS = addS + s2;
          const candC = addC + costMap.get(vk);
          if (bestS === -1 || better(candS, candC, bestS, bestC)) {
            bestS = candS;
            bestC = candC;
          }
        }
        if (bestS !== -1) {
          scoreMap.set(tagCur * K + key, bestS);
          costMap.set(tagCur * K + key, bestC);
        }
        counter++;
        await yieldCheck(cancelToken, counter);
      }
    }
  }

  const gk = 0; // tag 0, key 0
  if (!scoreMap.has(gk)) {
    return { ok: false, infeasibleTick: null, infeasibleNoteIndex: null };
  }
  const totalScore = scoreMap.get(gk);
  const totalCost = costMap.get(gk);

  // ---------- 字典序重建 ----------
  const assignments = new Array(notes.length).fill(DROP);
  let curKey = 0;
  for (let j = 0; j < events.length; j++) {
    const ev = events[j];
    if (ev.kind === 'end-only') {
      let nk = curKey;
      for (const nid of ev.endingIds) nk = releaseKey(nk, nid);
      curKey = nk;
      continue;
    }
    const tagNext = j + 1;
    const needS = scoreMap.get(j * K + curKey);
    const needC = costMap.get(j * K + curKey);
    const chosen = enumerateStart(notes, ev.endingIds, ev.ids, curKey, 'lex',
      (toKey, addS, addC) => {
        const ck = tagNext * K + toKey;
        if (!reachMap.has(ck)) return false;
        const s2 = scoreMap.get(ck);
        if (s2 === undefined) return false;
        return addS + s2 === needS && addC + costMap.get(ck) === needC;
      });
    if (!chosen) throw new Error('solver: reconstruction failed');
    ev.ids.forEach((nid, gi) => {
      assignments[nid] = chosen.choice[gi];
    });
    curKey = chosen.key;
  }

  return { ok: true, assignments, totalScore, totalCost };
}

export const _internals = { BASE, POW, buildEvents, decodeKey, releaseKey };
