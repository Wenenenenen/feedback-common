/*
 * threat-curve-observer 引擎
 * 纯整数（BigInt）仇恨演算，事件驱动，支持时标到 10^12 拍、20 万事件、64 名角色。
 * 浏览器下挂到 globalThis.Engine；Node 下走 module.exports。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.Engine = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const ZERO = 0n;
  const ONE = 1n;

  function toBig(v, dflt) {
    if (v === undefined || v === null) return dflt;
    if (typeof v === 'bigint') return v;
    return BigInt(Math.trunc(v));
  }

  function cmpBig(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  const REASON_LABEL = {
    init: '初始',
    set: '设置事件',
    taunt: '嘲讽强制',
    'taunt-end': '嘲讽到期',
    drift: '分数漂移',
  };

  /* ---------------- 解析 ---------------- */

  function parseInput(text) {
    const raw = JSON.parse(text);
    const until = toBig(raw.until, ZERO);
    const threshold = toBig(raw.threshold, ONE);
    const idSet = new Set();
    const actorIds = [];
    const reg = (id) => {
      if (!idSet.has(id)) {
        idSet.add(id);
        actorIds.push(id);
      }
    };
    (raw.actors || []).forEach((a) => reg(toBig(a, ZERO)));

    const events = [];
    const rawEvents = Array.isArray(raw.events) ? raw.events : [];
    for (let i = 0; i < rawEvents.length; i++) {
      const e = rawEvents[i];
      const at = toBig(e.at, ZERO);
      const id = toBig(e.id, ZERO);
      reg(id);
      if (e.op === 'taunt') {
        events.push({ idx: i, op: 'taunt', at, id, end: toBig(e.end, at) });
      } else {
        events.push({
          idx: i,
          op: 'set',
          at,
          id,
          // 字段级合并：缺省字段在应用时保留当前值（只改斜率 → 当拍沿用旧分）
          hasScore: e.score !== undefined,
          score: toBig(e.score, ZERO),
          hasRate: e.rate !== undefined,
          rate: toBig(e.rate, ZERO),
          hasEnabled: e.enabled !== undefined,
          enabled: e.enabled !== false,
        });
      }
    }
    actorIds.sort(cmpBig);
    const slotOf = new Map(actorIds.map((id, s) => [id, s]));
    // 截止拍之后的事件不参与演算
    const valid = events.filter((e) => e.at >= ZERO && e.at <= until);
    return {
      until,
      threshold,
      actorIds,
      slotOf,
      events: valid,
      rawCount: rawEvents.length,
      droppedCount: rawEvents.length - valid.length,
    };
  }

  /* ---------------- 模拟 ---------------- */

  function simulate(model) {
    const { until, threshold, actorIds, slotOf, events } = model;
    const n = actorIds.length;
    const cutoff = until + ONE;

    const score = new Array(n).fill(ZERO);
    const rate = new Array(n).fill(ZERO);
    const enabled = new Array(n).fill(true);

    const sets = events
      .filter((e) => e.op === 'set')
      .map((e) => Object.assign({}, e, { slot: slotOf.get(e.id) }))
      .sort((a, b) => cmpBig(a.at, b.at) || a.idx - b.idx);

    const taunts = events
      .filter((e) => e.op === 'taunt')
      .map((e) => {
        const endC = e.end < cutoff ? e.end : cutoff;
        return { idx: e.idx, at: e.at, slot: slotOf.get(e.id), endC };
      })
      .filter((t) => t.endC > t.at)
      .map((t, k) => Object.assign({ tIdx: k }, t));

    // 每名角色的设置历史，供按拍查询；物化每条应用后的累计状态
    const hist = Array.from({ length: n }, () => []);
    for (const e of sets) hist[e.slot].push(e);
    for (let s = 0; s < n; s++) {
      let sc = ZERO;
      let rt = ZERO;
      let en = true;
      let prevAt = null;
      for (const e of hist[s]) {
        if (prevAt !== null && e.at > prevAt) sc += rt * (e.at - prevAt);
        if (e.hasScore) sc = e.score;
        if (e.hasRate) rt = e.rate;
        if (e.hasEnabled) en = e.enabled;
        e._score = sc;
        e._rate = rt;
        e._enabled = en;
        prevAt = e.at;
      }
    }

    // 嘲讽按起拍/止拍排序，游标驱动生命周期（避免 BigInt 键 Map）
    const byStart = taunts.slice().sort((a, b) => cmpBig(a.at, b.at) || a.idx - b.idx);
    const byEnd = taunts.slice().sort((a, b) => cmpBig(a.endC, b.endC) || a.idx - b.idx);

    // 决策拍：0、until、所有 set.at、嘲讽 at 与生效内的 end —— 排序后去重
    const beats = [];
    {
      const keys = [ZERO, until];
      for (const e of sets) keys.push(e.at);
      for (const t of byStart) keys.push(t.at);
      for (const t of byEnd) if (t.endC <= until) keys.push(t.endC);
      keys.sort(cmpBig);
      for (const k of keys) {
        if (k < ZERO || k > until) continue;
        if (!beats.length || beats[beats.length - 1] !== k) beats.push(k);
      }
    }

    const boundaries = [];
    function pushBoundary(t, target, reason, detail) {
      const last = boundaries[boundaries.length - 1];
      if (last && last.start === t) {
        last.target = target;
        last.reason = reason;
        last.detail = detail;
        return;
      }
      // 同目标相邻段直接合并
      if (last && last.target === target) return;
      boundaries.push({ start: t, target, reason, detail: detail || '' });
    }

    function pickMax(scores) {
      let m = -1;
      for (let i = 0; i < n; i++) {
        if (!enabled[i]) continue;
        if (m === -1 || scores[i] > scores[m] ||
            (scores[i] === scores[m] && actorIds[i] < actorIds[m])) m = i;
      }
      return m;
    }

    let setCur = 0;
    let startCur = 0;
    let endCur = 0;
    const activeCount = new Uint16Array(taunts.length); // 1=生效
    let activeList = [];
    let oldTarget = -1;
    let prev = null;

    for (let bi = 0; bi < beats.length; bi++) {
      const b = beats[bi];

      // 1) 沿旧斜率漂移到本拍
      if (prev !== null) {
        const d = b - prev;
        for (let i = 0; i < n; i++) score[i] += rate[i] * d;
      }

      // 2) 嘲讽生命周期：半开 [at, endC)，endC 拍先移除、at 拍加入
      let expired = false;
      while (endCur < byEnd.length && byEnd[endCur].endC <= b) {
        const t = byEnd[endCur++];
        if (activeCount[t.tIdx]) {
          activeCount[t.tIdx] = 0;
          expired = true;
        }
      }
      let addedTaunt = false;
      while (startCur < byStart.length && byStart[startCur].at <= b) {
        const t = byStart[startCur++];
        if (!activeCount[t.tIdx]) {
          activeCount[t.tIdx] = 1;
          activeList.push(t);
          addedTaunt = true;
        }
      }
      if (expired) activeList = activeList.filter((t) => activeCount[t.tIdx]);

      // 3) 同拍设置按文件顺序应用；缺省字段保留当前值
      let hadSet = false;
      while (setCur < sets.length && sets[setCur].at === b) {
        const e = sets[setCur++];
        const s = e.slot;
        if (e.hasScore) score[s] = e.score;
        if (e.hasRate) rate[s] = e.rate;
        if (e.hasEnabled) enabled[s] = e.enabled;
        hadSet = true;
      }

      // 4) 选目标
      let chosen = null;
      for (const t of activeList) {
        if (!enabled[t.slot]) continue; // 可选且生效才参与
        if (!chosen || t.at > chosen.at ||
            (t.at === chosen.at && t.idx > chosen.idx)) {
          chosen = t;
        }
      }

      let target = -1;
      let reason = 'hold';
      let detail = '';

      if (chosen) {
        target = chosen.slot;
        reason = 'taunt';
        detail = `嘲讽 [${chosen.at}, ${chosen.endC}) 强制 → 角色${actorIds[target]}`;
      } else {
        const m = pickMax(score);
        if (oldTarget === -1 || !enabled[oldTarget]) {
          target = m;
          reason = prev === null ? 'init' : expired ? 'taunt-end' : 'set';
          detail = m === -1
            ? '全部角色不可选，目标留空'
            : prev === null
              ? `初始取最高分 → 角色${actorIds[m]}（${score[m]}）`
              : `旧目标不可选，直接取最高分 → 角色${actorIds[m]}（${score[m]}）`;
        } else if (m === -1) {
          target = -1;
          reason = expired ? 'taunt-end' : 'set';
          detail = '全部角色不可选，目标留空';
        } else if (m === oldTarget || score[m] - score[oldTarget] < threshold) {
          target = oldTarget; // 领先不足，保持
        } else {
          target = m;
          reason = expired ? 'taunt-end' : 'set';
          detail = `角色${actorIds[m]}（${score[m]}）领先旧目标角色${actorIds[oldTarget]}` +
            `（${score[oldTarget]}）差值 ${score[m] - score[oldTarget]} ≥ 阈值 ${threshold} → 切换`;
        }
      }
      if (reason !== 'hold') pushBoundary(b, target, reason, detail);
      oldTarget = target;

      // 5) 间隙 (b, next)：状态冻结，求分数漂移导致的换目标拍
      const next = bi + 1 < beats.length ? beats[bi + 1] : null;
      if (next && next > b + ONE && !chosen) {
        const elig = [];
        for (let i = 0; i < n; i++) if (enabled[i]) elig.push(i);
        if (elig.length && oldTarget >= 0 && enabled[oldTarget]) {
          const base = score.slice();
          const f = (i, t) => base[i] + rate[i] * (t - b);
          let L = b;
          let guard = 0;
          while (guard++ < n * n + 4) {
            let bestS = null;
            const g = oldTarget;
            for (const i of elig) {
              if (i === g) continue;
              const dL = f(i, L) - f(g, L); // 决策保证 < threshold
              const dr = rate[i] - rate[g];
              if (dr <= ZERO) continue;
              const num = threshold - dL; // 恒正
              const s = (num + dr - ONE) / dr; // ceil(num/dr)
              if (s <= ZERO) continue;
              if (bestS === null || s < bestS) bestS = s;
            }
            if (bestS === null) break;
            const tstar = L + bestS;
            if (tstar >= next) break;
            let m = -1;
            for (const i of elig) {
              const v = f(i, tstar);
              if (m === -1 || v > f(m, tstar) ||
                  (v === f(m, tstar) && actorIds[i] < actorIds[m])) m = i;
            }
            const diff = f(m, tstar) - f(g, tstar);
            pushBoundary(
              tstar, m, 'drift',
              `分数漂移：角色${actorIds[m]}（${f(m, tstar)}）领先旧目标角色${actorIds[g]}` +
              `（${f(g, tstar)}）差值 ${diff} ≥ 阈值 ${threshold} → 切换`
            );
            oldTarget = m;
            L = tstar;
          }
        }
      }
      prev = b;
    }

    // 边界 → 半开区间，末段截止到 until+1（包含截止拍 until）
    const segments = [];
    for (let k = 0; k < boundaries.length; k++) {
      const start = boundaries[k].start;
      const end = k + 1 < boundaries.length ? boundaries[k + 1].start : cutoff;
      if (end <= start) continue;
      segments.push({
        start,
        end,
        target: boundaries[k].target,
        reason: boundaries[k].reason,
        detail: boundaries[k].detail,
      });
    }

    return {
      segments,
      hist,
      taunts,
      tauntStarts: byStart,
      tauntEnds: byEnd,
      cutoff,
    };
  }

  /* ---------------- 查询 ---------------- */

  function stateAt(result, slot, t) {
    const h = result.hist[slot];
    // 二分定位最后一个 at <= t 的事件
    let lo = 0;
    let hi = h.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (h[mid].at <= t) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return { score: ZERO, rate: ZERO, enabled: true, initialized: false };
    // 回退到同拍组的起点，重放该组（同拍多条 set 按文件顺序合并）
    let g = lo - 1;
    while (g > 0 && h[g - 1].at === h[g].at) g--;
    let score = ZERO;
    let rate = ZERO;
    let enabled = true;
    if (g > 0) {
      const prev = h[g - 1];
      score = prev._score;
      rate = prev._rate;
      enabled = prev._enabled;
      score += rate * (h[g].at - prev.at);
    }
    let lastAt = h[g].at;
    for (let k = g; k < lo; k++) {
      const e = h[k];
      if (e.hasScore) score = e.score;
      if (e.hasRate) rate = e.rate;
      if (e.hasEnabled) enabled = e.enabled;
      lastAt = e.at;
    }
    if (t > lastAt) score += rate * (t - lastAt);
    return { score, rate, enabled, initialized: true };
  }

  function targetAt(result, t) {
    const segs = result.segments;
    let lo = 0;
    let hi = segs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid].start <= t) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return { index: -1, segment: null };
    const seg = segs[lo - 1];
    if (t >= seg.end) return { index: -1, segment: null };
    return { index: lo - 1, segment: seg };
  }

  // 嘲讽查询的复用标记表，按 taunts 原始下标记录是否到期
  let _expiredMark = null;
  function activeTauntsAt(model, result, t) {
    // 生效 = 已起拍(at<=t) 且 未到期(endC>t)；两个有序数组上二分定位，标记表求差集
    const starts = result.tauntStarts;
    const ends = result.tauntEnds;
    let hiS = starts.length;
    let lo = 0;
    while (lo < hiS) {
      const mid = (lo + hiS) >> 1;
      if (starts[mid].at <= t) lo = mid + 1;
      else hiS = mid;
    }
    let hiE = ends.length;
    lo = 0;
    while (lo < hiE) {
      const mid = (lo + hiE) >> 1;
      if (ends[mid].endC <= t) lo = mid + 1;
      else hiE = mid;
    }
    if (_expiredMark === null || _expiredMark.length < result.taunts.length) {
      _expiredMark = new Uint8Array(result.taunts.length + 1);
    }
    const mark = _expiredMark;
    for (let k = 0; k < hiE; k++) mark[ends[k].tIdx] = 1;
    const out = [];
    for (let k = 0; k < hiS; k++) {
      const ta = starts[k];
      if (!mark[ta.tIdx]) {
        out.push({
          id: model.actorIds[ta.slot],
          slot: ta.slot,
          at: ta.at,
          end: ta.endC,
          idx: ta.idx,
        });
      }
    }
    for (let k = 0; k < hiE; k++) mark[ends[k].tIdx] = 0; // 复位，保证下次干净
    // 选择规则：最近起拍，同起拍文件靠后
    out.sort((a, b) => cmpBig(b.at, a.at) || b.idx - a.idx);
    return out;
  }

  function snapshot(model, result, t) {
    const rows = model.actorIds.map((id, slot) => {
      const s = stateAt(result, slot, t);
      return { id, slot, score: s.score, rate: s.rate, enabled: s.enabled };
    });
    const { index, segment } = targetAt(result, t);
    return {
      beat: t,
      rows,
      target: segment ? segment.target : -1,
      segmentIndex: index,
      segment,
      taunts: activeTauntsAt(model, result, t),
    };
  }

  /* ---------------- 导出 ---------------- */

  function buildExport(model, result, includeNull) {
    const intervals = result.segments
      .filter((s) => includeNull || s.target >= 0)
      .map((s) => ({
        start: Number(s.start),
        end: Number(s.end),
        endBeat: Number(s.end - ONE),
        target: s.target >= 0 ? Number(model.actorIds[s.target]) : null,
        reason: REASON_LABEL[s.reason] || s.reason,
        detail: s.detail,
      }));
    return JSON.stringify(
      {
        until: Number(model.until),
        threshold: Number(model.threshold),
        actors: model.actorIds.map(Number),
        intervalCount: intervals.length,
        note: '区间为半开 [start, end)，endBeat 为含截止拍的闭区间右端；末段 end = until + 1',
        intervals,
      },
      null,
      2
    );
  }

  return {
    parseInput,
    simulate,
    stateAt,
    targetAt,
    activeTauntsAt,
    snapshot,
    buildExport,
    REASON_LABEL,
  };
});
