/*
 * 格斗连段取消核对 · 模拟核心
 *
 * 浏览器（window.ComboEngine）与 Node（module.exports）通用，零依赖。
 * 全部按整数离散拍推进，不含任何浮点或时间换算，结果可逐拍重放。
 *
 * 场景格式（与 samples/combo-cancel.json 一致）：
 *   keys       : 键值数组，最多 6 个；每拍输入取其中一项或 null（无键）
 *   bufferLife : 缓存寿命（全局拍数），达到即失效
 *   idle/start : 待机招式 id / 初始招式 id
 *   moves[]    : { id, length(1..64 局部帧), hitFrame, freeze,
 *                  windows[]: { key, from, to, hitOnly, target } }
 *   inputs[]   : 每拍输入，第一项为第 1 拍；长度为 n 时第 n+1 拍起视为无键
 *   goal       : { move, minHits } —— 指定招式 + 累计命中下限
 *
 * 逐拍语义（README 同文，也是 search() 的唯一依据）：
 *   1. 先读键：有键则替换唯一缓存（年龄归 0）；无键则缓存年龄 +1，
 *      年龄达到 bufferLife 即失效。年龄按全局拍计，冻结拍也计。
 *   2. 冻结拍：本拍不结算帧、不查窗；招式帧与命中标志原样保留，仅消耗一层停顿。
 *   3. 非冻结拍：先结算当前局部帧的命中（命中帧 → 累计命中 +1、本招命中标志置位、
 *      按 freeze 启动停顿，停顿从下一拍开始），再按缓存查取消窗。
 *   4. 取消窗含两端 [from, to]；同键多窗按表中首个符合项。成功换招才消耗缓存，
 *      新招从下个非冻结拍的第 0 帧开始（换招清本招命中标志、不清累计命中）。
 *   5. 未取消：局部帧 +1；到达 length 即结束，回待机（帧 0）。
 *   6. 目标判定以「拍末状态」为准，初态算第 0 拍。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ComboEngine = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LIMITS = {
    maxMoves: 96,
    maxKeys: 6,
    maxBeats: 240,
    maxFrames: 64,
  };

  // ---------------- 校验 ----------------

  function isInt(v) {
    return typeof v === 'number' && Number.isInteger(v);
  }

  function validate(cfg) {
    const errors = [];
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return { ok: false, errors: ['场景必须是 JSON 对象'] };
    }
    const err = (m) => errors.push(m);

    // keys
    if (!Array.isArray(cfg.keys)) err('keys 必须是数组');
    else if (cfg.keys.length < 1 || cfg.keys.length > LIMITS.maxKeys) {
      err('keys 数量须在 1..' + LIMITS.maxKeys + ' 之间');
    } else {
      const seen = new Set();
      cfg.keys.forEach((k, i) => {
        if (!isInt(k)) err('keys[' + i + '] 必须是整数');
        else if (seen.has(k)) err('keys 含重复键值 ' + k);
        else seen.add(k);
      });
    }
    const keySet = new Set(Array.isArray(cfg.keys) ? cfg.keys.filter(isInt) : []);

    // bufferLife
    if (!isInt(cfg.bufferLife) || cfg.bufferLife < 1 || cfg.bufferLife > LIMITS.maxBeats) {
      err('bufferLife 须是 1..' + LIMITS.maxBeats + ' 的整数');
    }

    // moves
    if (!Array.isArray(cfg.moves)) err('moves 必须是数组');
    else if (cfg.moves.length < 1 || cfg.moves.length > LIMITS.maxMoves) {
      err('moves 数量须在 1..' + LIMITS.maxMoves + ' 之间');
    }
    const idSet = new Set();
    if (Array.isArray(cfg.moves)) {
      cfg.moves.forEach((m, i) => {
        const at = 'moves[' + i + ']';
        if (!m || typeof m !== 'object') { err(at + ' 必须是对象'); return; }
        if (!isInt(m.id)) err(at + '.id 必须是整数');
        else if (idSet.has(m.id)) err(at + '.id 重复：' + m.id);
        else idSet.add(m.id);
        if (!isInt(m.length) || m.length < 1 || m.length > LIMITS.maxFrames) {
          err(at + '.length 须是 1..' + LIMITS.maxFrames + ' 的整数');
        }
        if (m.hitFrame !== null && m.hitFrame !== undefined) {
          if (!isInt(m.hitFrame) || !isInt(m.length) || m.hitFrame < 0 || m.hitFrame >= m.length) {
            err(at + '.hitFrame 须为 null 或 0..length-1 的整数');
          }
        }
        if (!isInt(m.freeze) || m.freeze < 0 || m.freeze > LIMITS.maxBeats) {
          err(at + '.freeze 须是 0..' + LIMITS.maxBeats + ' 的整数');
        }
        if (m.windows !== undefined && !Array.isArray(m.windows)) {
          err(at + '.windows 必须是数组');
          return;
        }
        (m.windows || []).forEach((w, j) => {
          const wa = at + '.windows[' + j + ']';
          if (!w || typeof w !== 'object') { err(wa + ' 必须是对象'); return; }
          if (!isInt(w.key) || !keySet.has(w.key)) err(wa + '.key 必须是 keys 中的键值');
          if (!isInt(w.from) || !isInt(w.to)) err(wa + '.from/to 须是整数');
          else if (w.from > w.to) err(wa + ' 区间反了：from > to');
          else if (w.from < 0 || w.to >= m.length) err(wa + ' 区间须落在 0..length-1');
          if (typeof w.hitOnly !== 'boolean') err(wa + '.hitOnly 须是布尔值');
          if (!isInt(w.target)) err(wa + '.target 须是整数');
        });
      });
    }

    // idle / start
    if (!isInt(cfg.idle) || !idSet.has(cfg.idle)) err('idle 必须是已存在的招式 id');
    if (!isInt(cfg.start) || !idSet.has(cfg.start)) err('start 必须是已存在的招式 id');

    // inputs
    if (!Array.isArray(cfg.inputs)) err('inputs 必须是数组');
    else {
      if (cfg.inputs.length > LIMITS.maxBeats) {
        err('inputs 最多 ' + LIMITS.maxBeats + ' 拍，当前 ' + cfg.inputs.length);
      }
      cfg.inputs.forEach((k, i) => {
        if (k === null) return;
        if (!isInt(k)) err('inputs[' + i + '] 必须是 null 或整数键值');
        else if (!keySet.has(k)) err('inputs[' + i + '] 的键值 ' + k + ' 不在 keys 中');
      });
    }

    // goal
    if (!cfg.goal || typeof cfg.goal !== 'object') err('goal 必须是对象');
    else {
      if (!isInt(cfg.goal.move) || !idSet.has(cfg.goal.move)) err('goal.move 必须是已存在的招式 id');
      if (!isInt(cfg.goal.minHits) || cfg.goal.minHits < 1) err('goal.minHits 须是 ≥1 的整数');
    }

    // windows 目标须指向存在的招式
    if (Array.isArray(cfg.moves)) {
      cfg.moves.forEach((m, i) => {
        (m && Array.isArray(m.windows) ? m.windows : []).forEach((w, j) => {
          if (w && isInt(w.target) && !idSet.has(w.target)) {
            err('moves[' + i + '].windows[' + j + '].target 指向不存在的招式 ' + w.target);
          }
        });
      });
    }

    return { ok: errors.length === 0, errors };
  }

  // ---------------- 编译 ----------------

  function compile(cfg) {
    const v = validate(cfg);
    if (!v.ok) {
      const e = new Error('场景校验失败：' + v.errors[0]);
      e.errors = v.errors;
      throw e;
    }
    const movesById = new Map();
    cfg.moves.forEach((m) => {
      movesById.set(m.id, {
        id: m.id,
        length: m.length,
        hitFrame: m.hitFrame === undefined ? null : m.hitFrame,
        freeze: m.freeze || 0,
        windows: (m.windows || []).map((w) => ({
          key: w.key, from: w.from, to: w.to, hitOnly: !!w.hitOnly, target: w.target,
        })),
      });
    });
    return {
      keys: cfg.keys.slice(),
      keyIndex: new Map(cfg.keys.map((k, i) => [k, i])),
      bufferLife: cfg.bufferLife,
      idle: cfg.idle,
      start: cfg.start,
      movesById,
      goal: { move: cfg.goal.move, minHits: cfg.goal.minHits },
      raw: cfg,
    };
  }

  // ---------------- 状态 ----------------

  // 与拍无关的初态：招式 start / 帧 0 / 无缓存 / 未命中 / 无停顿。
  function initialState(model) {
    return {
      move: model.start,
      frame: 0,
      bufKey: null,   // null = 无缓存
      bufAge: 0,     // 缓存已存在拍数（全局计数）
      freeze: 0,     // 剩余冻结拍
      hasHit: false, // 本招（自入招起）是否已命中
      hits: 0,       // 累计命中数（跨换招保留）
    };
  }

  function cloneState(s) {
    return {
      move: s.move, frame: s.frame,
      bufKey: s.bufKey, bufAge: s.bufAge,
      freeze: s.freeze, hasHit: s.hasHit, hits: s.hits,
    };
  }

  function goalMet(model, state) {
    return state.move === model.goal.move && state.hits >= model.goal.minHits;
  }

  /*
   * 推进一步。
   *   input: 本拍输入的键值，null 表示无键
   * 返回 { state（新状态）, info（本拍发生了什么，供 UI 与未取消原因使用） }
   */
  function step(model, prev, input) {
    const s = cloneState(prev);
    const inputKey = input === undefined ? null : input;
    const info = {
      input: inputKey,
      frozen: false,
      bufferBefore: { key: prev.bufKey, age: prev.bufAge },
      bufferAfter: { key: prev.bufKey, age: prev.bufAge },
      keyExpired: false,
      hit: false,
      hitFrame: null,
      freezeStarted: 0,
      window: null,        // 命中的窗口（取消成功时）
      windowChecks: [],    // 每个窗口的逐项判定，供解释未取消原因
      cancelled: false,
      cancelTo: null,
      ended: false,
      frameBefore: prev.frame,
      moveBefore: prev.move,
      reason: null,        // 'frozen' | 'no-buffer' | 'expired' | 'window-miss' | 'ended'
    };

    // 1. 读键：有键则替换唯一缓存（年龄归 0）；无键则老化。
    if (inputKey !== null) {
      s.bufKey = inputKey;
      s.bufAge = 0;
    } else if (s.bufKey !== null) {
      s.bufAge += 1;
      if (s.bufAge >= model.bufferLife) {
        s.bufKey = null;
        s.bufAge = 0;
        info.keyExpired = true;
      }
    }
    info.bufferAfter = { key: s.bufKey, age: s.bufAge };

    // 2. 冻结拍：不结算、不查窗，仅消耗一层停顿。
    if (s.freeze > 0) {
      s.freeze -= 1;
      info.frozen = true;
      info.reason = 'frozen';
      return { state: s, info };
    }

    const mv = model.movesById.get(s.move);

    // 3. 先结算当前局部帧的命中。
    if (mv.hitFrame !== null && s.frame === mv.hitFrame) {
      s.hasHit = true;
      s.hits += 1;
      info.hit = true;
      info.hitFrame = s.frame;
      if (mv.freeze > 0) {
        s.freeze = mv.freeze;
        info.freezeStarted = mv.freeze;
      }
    }

    // 4. 再按缓存查取消窗（含两端；同键取表中首个符合项）。
    if (s.bufKey !== null) {
      for (let i = 0; i < mv.windows.length; i++) {
        const w = mv.windows[i];
        const c = {
          index: i, key: w.key, from: w.from, to: w.to,
          hitOnly: w.hitOnly, target: w.target,
          keyMatch: w.key === s.bufKey,
          inRange: s.frame >= w.from && s.frame <= w.to,
          hitOk: !w.hitOnly || s.hasHit,
        };
        c.matched = c.keyMatch && c.inRange && c.hitOk;
        info.windowChecks.push(c);
        if (c.matched && !info.window) info.window = w;
      }
    }

    if (info.window) {
      const w = info.window;
      s.bufKey = null;   // 取消成功才消耗缓存
      s.bufAge = 0;
      s.move = w.target;
      s.frame = 0;
      s.hasHit = false;  // 换招清本招命中标志，累计命中保留
      info.cancelled = true;
      info.cancelTo = w.target;
      info.bufferAfter = { key: null, age: 0 };
      return { state: s, info };
    }

    // 5. 未取消：局部帧前进，到尾回待机。
    s.frame += 1;
    if (s.frame >= mv.length) {
      info.ended = true;
      s.move = model.idle;
      s.frame = 0;
      s.hasHit = false;
    }
    // 未取消原因，按「最能解释为什么没换招」的顺序归类：
    if (mv.windows.length === 0) info.reason = 'no-window';
    else if (s.bufKey === null) info.reason = info.keyExpired ? 'expired' : 'no-buffer';
    else info.reason = 'window-miss';
    return { state: s, info };
  }

  // ---------------- 模拟一整条输入 ----------------

  /*
   * inputs: 键值数组（可短于 maxBeat，越界视为无键）
   * 返回 trace[]：第 0 项为初态（第 0 拍，info=null），第 i 项为第 i 拍拍末。
   * 每项 { beat, state, info, goalMet }
   */
  function simulate(model, inputs, maxBeat) {
    const beats = maxBeat == null ? inputs.length : maxBeat;
    const s0 = initialState(model);
    const trace = [{ beat: 0, state: s0, info: null, goalMet: goalMet(model, s0) }];
    let s = s0;
    for (let b = 1; b <= beats; b++) {
      const input = b - 1 < inputs.length ? inputs[b - 1] : null;
      const r = step(model, s, input);
      s = r.state;
      trace.push({ beat: b, state: s, info: r.info, goalMet: goalMet(model, s) });
    }
    return trace;
  }

  // 首次在拍末达标的拍号（初态算第 0 拍），无则 -1。
  function firstGoalBeat(model, inputs, maxBeat) {
    if (goalMet(model, initialState(model))) return 0;
    const beats = maxBeat == null ? inputs.length : maxBeat;
    let s = initialState(model);
    for (let b = 1; b <= beats; b++) {
      const input = b - 1 < inputs.length ? inputs[b - 1] : null;
      s = step(model, s, input).state;
      if (goalMet(model, s)) return b;
    }
    return -1;
  }

  // ---------------- 搜索 ----------------

  /*
   * 每条候选输入用「数字序列」表示：0 = 无键，1..K = keys[0..K-1]。
   * 目标：拍末最早达标；并列按键次数少者优先，再取逐拍键序（数字序列）最小者，
   *       无键（0）排最前。
   *
   * 正确性要点：
   *  - 状态转移只依赖 (状态, 输入)，与拍号无关，故可逐拍做状态 DP。
   *  - 同一拍、同一状态只保留 (按键次数, 键序) 最小的一条路径：后续从该状态出发的
   *    收益与历史无关，按键次数更少恒优；次数相同则键序更小者恒优 —— 支配关系是精确的。
   *  - 第 b 拍的达标状态给出候选；第一个存在达标状态的拍即最短拍（拍数为主关键字），
   *    该拍内按 (次数, 键序) 取最优。找到即停。
   *  - 键序用逐拍稠密 rank 比较：按 (上一拍 rank, 本拍 digit) 排序后赋新 rank。
   *    每节点只存 (父节点下标, digit)，需要时回溯还原整串。
   */

  /*
   * 搜索预算。超出即抛 SearchLimitError —— 这类结果表示「没算完」，绝不冒充「无解」。
   * 浏览器端在 Worker 里跑，默认给 800 万次转移 / 15 秒。
   */
  const DEFAULT_BUDGET = { maxExpansions: 8000000, maxMs: 15000 };

  function stateKey(model, s) {
    // hits 超过目标下限后对目标不再有区分度，按 minHits 截断以合并状态。
    const hitsCap = Math.min(s.hits, model.goal.minHits);
    return s.move + '|' + s.frame + '|' + (s.bufKey === null ? '-' : s.bufKey) + '|' +
      s.bufAge + '|' + s.freeze + '|' + (s.hasHit ? 1 : 0) + '|' + hitsCap;
  }

  /*
   * searchGen(model, maxBeat=240, budget) —— 生成器版搜索。
   * 每算完一拍 yield 一次进度 { type:'progress', beat, states, explored, ms }，
   * 找到时 yield { type:'found', ... }，确认无解时 yield { type:'none', ... }。
   * 预算耗尽直接 throw SearchLimitError。
   * 这样浏览器可以逐拍让出主线程、显示进度，也能在拍间取消。
   *
   * 返回对象（found 分支）：
   *   { found:true, beat, presses, digits, inputs, goalState, statesExplored, searchMs }
   *   digits 为 0..K 的数字序列（长度 = beat）；inputs 为对应键值（null/键值）。
   */
  function* searchGen(model, maxBeat, budget) {
    const maxB = maxBeat == null ? LIMITS.maxBeats : maxBeat;
    const bud = Object.assign({}, DEFAULT_BUDGET, budget || {});
    const K = model.keys.length;
    const A = K + 1; // 0 = 无键
    const s0 = initialState(model);
    const t0 = Date.now();

    if (goalMet(model, s0)) {
      yield {
        type: 'found', found: true, beat: 0, presses: 0, digits: [], inputs: [],
        goalState: s0, statesExplored: 1, searchMs: 0,
      };
      return;
    }

    // frontier：有序数组，元素 { state, presses, rank, parent, digit }。
    // parent 是在「上一层数组」中的下标，-1 表示根。数组顺序固定，回溯稳定。
    let frontier = [{ state: s0, presses: 0, rank: 0, parent: -1, digit: 0 }];
    let explored = 1;
    const layers = [frontier]; // layers[b] = 第 b 拍结束时的 frontier 数组；layers[0] 为初态

    // 由 parent 下标逐层回溯出完整数字序列
    function digitsFrom(parent, digit, beat) {
      const out = new Array(beat);
      out[beat - 1] = digit;
      let p = parent;
      for (let b = beat - 1; b >= 1; b--) {
        const node = layers[b][p];
        out[b - 1] = node.digit;
        p = node.parent;
      }
      return out;
    }

    for (let beat = 1; beat <= maxB; beat++) {
      // 1) 展开所有子节点（带父下标与 digit；rank 稍后统一计算）
      const children = [];
      for (let pi = 0; pi < frontier.length; pi++) {
        const node = frontier[pi];
        for (let d = 0; d < A; d++) {
          const input = d === 0 ? null : model.keys[d - 1];
          const r = step(model, node.state, input);
          explored++;
          children.push({
            state: r.state,
            presses: node.presses + (d === 0 ? 0 : 1),
            parent: pi,
            digit: d,
            isGoal: goalMet(model, r.state),
          });
        }
      }

      // 2) 按 (父 rank, digit) 排序后赋稠密 rank —— 即字典序名次
      children.sort((a, b) => {
        const ra = frontier[a.parent].rank, rb = frontier[b.parent].rank;
        if (ra !== rb) return ra - rb;
        return a.digit - b.digit;
      });
      let rank = 0;
      for (let i = 0; i < children.length; i++) {
        if (i > 0) {
          const a = children[i - 1], b = children[i];
          if (frontier[a.parent].rank !== frontier[b.parent].rank || a.digit !== b.digit) rank++;
        }
        children[i].rank = rank;
      }

      // 3) 本拍若有达标子节点，按 (presses, rank) 取最优并立即回溯
      let bestGoal = null;
      for (const c of children) {
        if (!c.isGoal) continue;
        if (!bestGoal || c.presses < bestGoal.presses ||
            (c.presses === bestGoal.presses && c.rank < bestGoal.rank)) bestGoal = c;
      }
      if (bestGoal) {
        const digits = digitsFrom(bestGoal.parent, bestGoal.digit, beat);
        const inputs = digits.map((d) => (d === 0 ? null : model.keys[d - 1]));
        // 防御性复核：导出前必须能被模拟重放成同一拍。
        const replayed = firstGoalBeat(model, inputs, maxB);
        if (replayed !== beat) {
          throw new Error('内部错误：搜索结果复核失败（预期 ' + beat + ' 拍，得到 ' + replayed + '）');
        }
        yield {
          type: 'found', found: true, beat,
          presses: bestGoal.presses, digits, inputs,
          goalState: bestGoal.state, statesExplored: explored, searchMs: Date.now() - t0,
        };
        return;
      }

      // 4) 合并进下一层：同状态保留 (presses, rank) 更优者
      const next = [];
      const index = new Map(); // stateKey -> next 中的下标
      for (const c of children) {
        const key = stateKey(model, c.state);
        const at = index.get(key);
        if (at !== undefined) {
          const cur = next[at];
          if (c.presses < cur.presses ||
              (c.presses === cur.presses && c.rank < cur.rank)) {
            cur.presses = c.presses; cur.rank = c.rank;
            cur.parent = c.parent; cur.digit = c.digit;
          }
          continue;
        }
        index.set(key, next.length);
        next.push({ state: c.state, presses: c.presses, rank: c.rank, parent: c.parent, digit: c.digit });
      }

      layers.push(next);
      frontier = next;

      if (explored > bud.maxExpansions || Date.now() - t0 > bud.maxMs) {
        throw new SearchLimitError(
          '搜索在 ' + (Date.now() - t0) + 'ms / ' + explored + ' 次转移后仍未完成' +
          '（第 ' + beat + ' 拍，可达状态 ' + frontier.length + ' 个）；' +
          '请缩小目标或招式/窗口规模');
      }

      if (frontier.length === 0) {
        yield { type: 'none', found: false, beat: -1, presses: 0, digits: [], inputs: [], statesExplored: explored, searchMs: Date.now() - t0 };
        return;
      }

      yield { type: 'progress', beat, states: frontier.length, explored, ms: Date.now() - t0 };
    }

    yield { type: 'none', found: false, beat: -1, presses: 0, digits: [], inputs: [], statesExplored: explored, searchMs: Date.now() - t0 };
  }

  // 同步包装：跑完生成器返回最终结果（Node 测试与导出用）
  function search(model, maxBeat, budget) {
    const it = searchGen(model, maxBeat, budget);
    let r = it.next();
    while (!r.done) {
      if (r.value.type === 'found' || r.value.type === 'none') return r.value;
      r = it.next();
    }
    return r.value; // 理论上不会到这里
  }

  function SearchLimitError(msg) {
    this.name = 'SearchLimitError';
    this.message = msg;
  }
  SearchLimitError.prototype = Object.create(Error.prototype);

  // ---------------- 导出 ----------------

  /*
   * 生成可导出的结果对象。
   * 输入：场景原文（含 moves/keys 等）、搜索结果。
   * 无解时也导出，带上 goal 与搜索范围，便于复核。
   */
  function buildExport(cfg, result, maxBeat) {
    const maxB = maxBeat == null ? LIMITS.maxBeats : maxBeat;
    const out = {
      schema: 'combo-cancel-atlas/1',
      goal: cfg.goal,
      search: { maxBeat: maxB, statesExplored: result.statesExplored },
    };
    if (result.found) {
      out.found = true;
      out.firstGoalBeat = result.beat;
      out.presses = result.presses;
      // 前 beat 拍即最小输入；补足到 maxBeat，尾部无键，便于直接重放。
      const padded = result.inputs.slice();
      while (padded.length < maxB) padded.push(null);
      out.inputs = padded;
      out.firstGoal = {
        move: result.goalState ? result.goalState.move : cfg.goal.move,
        hits: result.goalState ? result.goalState.hits : cfg.goal.minHits,
      };
    } else {
      out.found = false;
      out.reason = '在 ' + maxB + ' 拍内没有输入能在拍末达到目标。';
    }
    out.scenario = cfg;
    return out;
  }

  return {
    LIMITS,
    validate,
    compile,
    initialState,
    step,
    simulate,
    firstGoalBeat,
    goalMet,
    search,
    searchGen,
    buildExport,
    SearchLimitError,
  };
});
