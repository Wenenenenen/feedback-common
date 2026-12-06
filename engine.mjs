'use strict';

// 仇恨曲线回放引擎 —— 纯逻辑、无 DOM、全部整数使用 BigInt 精确演算。
// 规则（按需求）：
//  - 分数按斜率逐拍线性变化；set 在拍 t 生效时先把旧斜率累计到 t（当拍旧分），再赋新值。
//  - 同拍事件按文件顺序应用 set，随后在“可选且生效”的半开嘲讽 [at,end) 中选目标：
//    最近开始优先，同起拍取文件靠后。
//  - 无强制目标：旧目标仍可选时，仅当最高分领先旧目标至少 threshold（正整数）才换人，
//    同分取小编号；旧目标不可选直接取最高分；全不可选则目标留空(null)。
//  - 嘲讽到期后，被强制的角色继续作为旧目标进入常规判定。

// ---------- BigInt JSON：整数字面量解析为 BigInt，小数/指数退化为 Number ----------
const NUM_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

function parseBigJSON(text) {
  let i = 0;
  const n = text.length;
  function ws() {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  }
  function fail(msg) {
    const line = text.slice(0, i).split('\n').length;
    throw new Error(`JSON 解析失败（第 ${line} 行附近）：${msg}`);
  }
  function value() {
    ws();
    if (i >= n) fail('内容意外结束');
    const c = text[i];
    if (c === '{') return object();
    if (c === '[') return array();
    if (c === '"') return string();
    if (c === 't' || c === 'f') return bool();
    if (c === 'n') return nul();
    return number();
  }
  function object() {
    const o = {};
    i++;
    ws();
    if (text[i] === '}') { i++; return o; }
    for (;;) {
      ws();
      if (text[i] !== '"') fail('对象键必须是字符串');
      const k = string();
      ws();
      if (text[i] !== ':') fail('缺少冒号');
      i++;
      o[k] = value();
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; return o; }
      fail('对象中缺少逗号或右花括号');
    }
  }
  function array() {
    const a = [];
    i++;
    ws();
    if (text[i] === ']') { i++; return a; }
    for (;;) {
      a.push(value());
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') { i++; return a; }
      fail('数组中缺少逗号或右方括号');
    }
  }
  function string() {
    let out = '';
    i++; // 开引号
    while (i < n) {
      const c = text[i++];
      if (c === '"') return out;
      if (c === '\\') {
        const e = text[i++];
        if (e === 'u') {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('非法 \\u 转义');
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else if (e === 'b') out += '\b';
        else if (e === 'f') out += '\f';
        else if (e === 'n') out += '\n';
        else if (e === 'r') out += '\r';
        else if (e === 't') out += '\t';
        else out += e;
      } else {
        out += c;
      }
    }
    fail('字符串未闭合');
  }
  function bool() {
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    fail('非法字面量');
  }
  function nul() {
    if (text.startsWith('null', i)) { i += 4; return null; }
    fail('非法字面量');
  }
  function number() {
    NUM_RE.lastIndex = i;
    const m = NUM_RE.exec(text);
    if (!m) fail('非法数字');
    i += m[0].length;
    if (m[0].includes('.') || m[0].includes('e') || m[0].includes('E')) return Number(m[0]);
    return BigInt(m[0]);
  }
  const r = value();
  ws();
  if (i < n) fail('根值之后还有多余字符');
  return r;
}

const isBig = (x) => typeof x === 'bigint';
const isInt = (x) => typeof x === 'bigint' || (typeof x === 'number' && Number.isSafeInteger(x));
const toBig = (x) => (typeof x === 'bigint' ? x : BigInt(x));

// b > 0 时的整除工具
function floorDiv(a, b) {
  const q = a / b;
  const r = a % b;
  return r !== 0n && a < 0n ? q - 1n : q;
}
function ceilDiv(a, b) {
  return -floorDiv(-a, b);
}

// ---------- 校验与规整 ----------
function validate(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('顶层必须是 JSON 对象');
  }
  if (!isInt(raw.until)) throw new Error('until 必须是整数（观测截止拍）');
  if (!isInt(raw.threshold)) throw new Error('threshold 必须是整数（换目标所需的最小领先差值）');
  const until = toBig(raw.until);
  const threshold = toBig(raw.threshold);
  if (until < 0n) throw new Error('until 不能为负');
  if (threshold <= 0n) throw new Error('threshold 必须是正整数');
  if (!Array.isArray(raw.actors) || raw.actors.length === 0) throw new Error('actors 必须是非空数组');
  if (raw.actors.length > 64) throw new Error('actors 最多支持 64 名角色');

  const actorIds = [];
  const idSet = new Set();
  for (const id of raw.actors) {
    if (!isInt(id)) throw new Error('actors 中的编号必须是整数');
    const b = toBig(id);
    if (b < 0n) throw new Error('角色编号不能为负');
    const key = b.toString();
    if (idSet.has(key)) throw new Error(`角色编号 ${key} 重复`);
    idSet.add(key);
    actorIds.push(b);
  }
  actorIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // 同分取小编号的基础顺序
  const idIndex = new Map(actorIds.map((id, idx) => [id.toString(), idx]));

  if (!Array.isArray(raw.events)) throw new Error('events 必须是数组');
  const events = [];
  let lastAt = null;
  raw.events.forEach((e, order) => {
    const ctx = `第 ${order + 1} 条事件`;
    if (e === null || typeof e !== 'object' || Array.isArray(e)) throw new Error(`${ctx} 不是对象`);
    if (e.op !== 'set' && e.op !== 'taunt') throw new Error(`${ctx} 的 op 只能是 set 或 taunt`);
    if (!isInt(e.at)) throw new Error(`${ctx} 缺少整数 at`);
    const at = toBig(e.at);
    if (at < 0n || at > until) throw new Error(`${ctx} 的 at 超出 [0, until]`);
    if (lastAt !== null && at < lastAt) {
      throw new Error(`${ctx} 的 at 早于前一条事件：事件需按 at 非递减排列，同拍顺序即文件顺序`);
    }
    lastAt = at;
    if (!isInt(e.id)) throw new Error(`${ctx} 缺少整数 id`);
    const idx = idIndex.get(toBig(e.id).toString());
    if (idx === undefined) throw new Error(`${ctx} 的 id ${toBig(e.id)} 不在 actors 中`);
    if (e.op === 'set') {
      if (!isInt(e.score)) throw new Error(`${ctx}（set）缺少整数 score`);
      if (!isInt(e.rate)) throw new Error(`${ctx}（set）缺少整数 rate`);
      if (typeof e.enabled !== 'boolean') throw new Error(`${ctx}（set）缺少布尔 enabled`);
      events.push({ kind: 'set', at, idx, score: toBig(e.score), rate: toBig(e.rate), enabled: e.enabled, order });
    } else {
      if (!isInt(e.end)) throw new Error(`${ctx}（taunt）缺少整数 end`);
      const end = toBig(e.end);
      if (end <= at) throw new Error(`${ctx}（taunt）必须满足 end > at`);
      if (end > until) throw new Error(`${ctx}（taunt）的 end 超出 until，请让嘲讽区间落在观测范围内`);
      events.push({ kind: 'taunt', at, end, idx, order });
    }
  });

  return { until, threshold, actorIds, idIndex, events };
}

// ---------- 仿真 ----------
class Engine {
  constructor(raw) {
    const m = validate(raw);
    Object.assign(this, m);
    this.n = this.actorIds.length;
    // 每个角色的 set 序列（按时间非递减、同拍按文件顺序）
    this.setsByActor = this.actorIds.map(() => []);
    this.tickSets = new Map(); // at -> 同拍 set（文件顺序）
    this.taunts = [];
    this.tauntStarts = new Map();
    this.tauntEnds = new Map();
    for (const e of this.events) {
      if (e.kind === 'set') {
        this.setsByActor[e.idx].push(e);
        if (!this.tickSets.has(e.at)) this.tickSets.set(e.at, []);
        this.tickSets.get(e.at).push(e);
      } else {
        this.taunts.push(e);
        if (!this.tauntStarts.has(e.at)) this.tauntStarts.set(e.at, []);
        this.tauntStarts.get(e.at).push(e);
        if (!this.tauntEnds.has(e.end)) this.tauntEnds.set(e.end, []);
        this.tauntEnds.get(e.end).push(e);
      }
    }
    this._run();
  }

  // 任意拍 q 的角色状态（纯查询，二分 set 序列）
  stateAt(idx, qIn) {
    const q = toBig(qIn);
    const sets = this.setsByActor[idx];
    let lo = 0, hi = sets.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sets[mid].at <= q) { found = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (found < 0) return { score: 0n, rate: 0n, enabled: true };
    const s = sets[found];
    return { score: s.score + s.rate * (q - s.at), rate: s.rate, enabled: s.enabled };
  }

  scoreAt(q, idx) {
    return this.stateAt(idx, q).score;
  }

  // 目标切换点：{t, target: idx|-1, reason}
  _run() {
    const { until, threshold, n } = this;
    const tickSet = new Set([0n, until]);
    for (const e of this.events) {
      tickSet.add(e.at);
      if (e.kind === 'taunt') tickSet.add(e.end);
    }
    const ticks = [...tickSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    // 流式分数状态
    const st = this.actorIds.map(() => ({ score: 0n, rate: 0n, enabled: true, appliedT: 0n, cursor: 0 }));
    // 决策拍判定前：把所有角色按各自当前斜率推进到当拍（无 set 的空挡也要累计）
    const advanceAll = (t) => {
      for (const s of st) {
        s.score += s.rate * (t - s.appliedT);
        s.appliedT = t;
      }
    };
    const applySetsAt = (t) => {
      const list = this.tickSets.get(t);
      if (!list) return;
      for (const e of list) {
        const s = st[e.idx];
        s.score += s.rate * (t - s.appliedT); // 旧斜率累计到当拍（advanceAll 后差值通常为 0）
        s.appliedT = t;
        s.score = e.score;                    // 同拍文件顺序后者覆盖
        s.rate = e.rate;
        s.enabled = e.enabled;
      }
    };

    // 生效嘲讽的最大堆，键 = (at, order)；结束的嘲讽惰性删除
    const heap = [];
    const better = (a, b) => a.at > b.at || (a.at === b.at && a.order > b.order);
    const heapPush = (x) => {
      heap.push(x);
      let k = heap.length - 1;
      while (k > 0) {
        const p = (k - 1) >> 1;
        if (better(heap[k], heap[p])) { [heap[k], heap[p]] = [heap[p], heap[k]]; k = p; }
        else break;
      }
    };
    const heapPop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let k = 0;
        for (;;) {
          const l = 2 * k + 1, r = l + 1;
          let best = k;
          if (l < heap.length && better(heap[l], heap[best])) best = l;
          if (r < heap.length && better(heap[r], heap[best])) best = r;
          if (best === k) break;
          [heap[k], heap[best]] = [heap[best], heap[k]];
          k = best;
        }
      }
      return top;
    };
    // 从“可选（角色启用）且生效”的嘲讽里取优先级最高的一条；暂时不可选的不淘汰
    const selectTaunt = () => {
      const aside = [];
      let win = null;
      while (heap.length) {
        const top = heap[0];
        if (top.dead) { heapPop(); continue; }
        if (!st[top.idx].enabled) { aside.push(heapPop()); continue; }
        win = top;
        break;
      }
      for (const x of aside) heapPush(x);
      return win;
    };

    const changes = [];
    const emit = (t, target, reason) => {
      const last = changes[changes.length - 1];
      if (last && last.target === target) return; // 目标未变不开新区间
      changes.push({ t, target, reason });
    };

    let oldTarget = -1;

    const decide = (t, first) => {
      const win = selectTaunt();
      if (win) {
        oldTarget = win.idx;
        emit(t, win.idx, 'taunt');
        return win;
      }
      let maxIdx = -1;
      for (let i = 0; i < n; i++) {
        if (!st[i].enabled) continue;
        if (maxIdx < 0 || st[i].score > st[maxIdx].score) maxIdx = i; // 数组按编号升序，平局保留小编号
      }
      if (maxIdx < 0) {
        oldTarget = -1;
        emit(t, -1, 'empty');
        return null;
      }
      if (first) {
        oldTarget = maxIdx;
        emit(t, maxIdx, 'init');
        return null;
      }
      if (oldTarget < 0 || !st[oldTarget].enabled) {
        oldTarget = maxIdx;
        emit(t, maxIdx, 'max');
        return null;
      }
      const gap = st[maxIdx].score - st[oldTarget].score;
      if (gap >= threshold) {
        oldTarget = maxIdx;
        emit(t, maxIdx, 'threshold');
      }
      return null;
    };

    // 常规（无强制）区间内的解析求解：线性分数差，找最早触发换人的拍
    const solveGap = (t0, t1) => {
      if (t1 - t0 < 2n) return; // 中间没有拍，下一个决策拍自行判定
      const E = [];
      for (let i = 0; i < n; i++) if (st[i].enabled) E.push(i);
      if (E.length === 0) {
        if (oldTarget !== -1) emit(t0 + 1n, -1, 'empty');
        oldTarget = -1;
        return;
      }
      const a = E.map((i) => st[i].score);
      const r = E.map((i) => st[i].rate);
      let xStart = t0 + 1n;

      const argmaxAt = (x) => {
        const k = x - t0;
        let best = 0;
        for (let p = 1; p < E.length; p++) {
          const sp = a[p] + r[p] * k;
          const sb = a[best] + r[best] * k;
          if (sp > sb) best = p;
        }
        return E[best];
      };

      if (oldTarget < 0 || !st[oldTarget].enabled) {
        const m = argmaxAt(xStart);
        emit(xStart, m, 'max');
        oldTarget = m;
        xStart++;
      }

      while (xStart < t1) {
        const oldPos = E.indexOf(oldTarget);
        const aOld = a[oldPos], rOld = r[oldPos];
        const k0 = xStart - t0;
        let bestK = null;
        for (let p = 0; p < E.length; p++) {
          if (p === oldPos) continue;
          const A = a[p] - aOld;
          const B = r[p] - rOld;
          let k;
          if (B > 0n) {
            k = ceilDiv(threshold - A, B);
            if (k < k0) k = k0;
          } else if (B === 0n) {
            if (A >= threshold) k = k0;
            else continue;
          } else {
            if (A + B * k0 >= threshold) k = k0;
            else continue;
          }
          if (t0 + k < t1 && (bestK === null || k < bestK)) bestK = k;
        }
        if (bestK === null) break;
        const x = t0 + bestK;
        const m = argmaxAt(x);
        emit(x, m, 'threshold');
        oldTarget = m;
        xStart = x + 1n;
      }
    };

    for (let k = 0; k < ticks.length; k++) {
      const t = ticks[k];
      // 0) 先把所有角色的分数按当前斜率推进到当拍
      advanceAll(t);
      // 1) 同拍先按文件顺序应用 set
      applySetsAt(t);
      // 2) 维护嘲讽堆：先移除到期（end 半开，到期拍不再生效），再加入新起拍
      for (const x of this.tauntEnds.get(t) || []) x.dead = true;
      for (const x of this.tauntStarts.get(t) || []) heapPush(x);
      // 3) 当拍目标判定
      const win = decide(t, k === 0);
      // 4) 与下一决策拍之间的空挡
      if (k + 1 < ticks.length) {
        const t1 = ticks[k + 1];
        if (win) {
          // 嘲讽生效区间内目标被强制且角色可选状态不变 → 目标恒定，不跑滞回求解
        } else {
          solveGap(t, t1);
        }
      }
    }
    this.changes = changes;
  }

  // 按拍查目标，返回 {target: idx|-1, reason, segmentStart}
  targetAt(qIn) {
    const q = toBig(qIn);
    if (q < 0n || q > this.until) throw new Error('查询拍超出 [0, until]');
    const c = this.changes;
    let lo = 0, hi = c.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (c[mid].t <= q) { found = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (found < 0) return { target: -1, reason: null, segmentStart: 0n };
    return { target: c[found].target, reason: c[found].reason, segmentStart: c[found].t };
  }

  // 合并后的半开目标区间（相邻同目标合并），end 为排他边界，last 为截止拍（含）
  mergedIntervals() {
    const out = [];
    const horizonEnd = this.until + 1n;
    for (let i = 0; i < this.changes.length; i++) {
      const c = this.changes[i];
      const end = i + 1 < this.changes.length ? this.changes[i + 1].t : horizonEnd;
      const last = out[out.length - 1];
      if (last && last.target === c.target) {
        last.end = end;
        last.last = end - 1n;
        if (!last.reasons.includes(c.reason)) last.reasons.push(c.reason);
      } else {
        out.push({
          target: c.target,
          from: c.t,
          end,
          last: end - 1n,
          reasons: [c.reason],
        });
      }
    }
    return out;
  }
}

// 供导出用的 JSON 序列化：BigInt 在安全整数内输出数字，否则输出字符串
function bigAwareStringify(value, indent = 2) {
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === 'bigint') {
      return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(v)
        : v.toString();
    }
    return v;
  }, indent);
}

const REASON_LABEL = {
  init: '起始判定',
  taunt: '嘲讽强制',
  threshold: '分数领先换人',
  max: '旧目标不可选取最高分',
  empty: '全不可选留空',
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseBigJSON, validate, Engine, ceilDiv, floorDiv, bigAwareStringify, REASON_LABEL };
}
export { parseBigJSON, validate, Engine, ceilDiv, floorDiv, bigAwareStringify, REASON_LABEL };
