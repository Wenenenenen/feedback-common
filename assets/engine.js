/*
 * checkpoint-trap-auditor / engine.js
 * 软锁审计核心：数据校验、对抗性可达性求解（回程券资源 0..7）、
 * 保证策略、反例见证、导出序列化。
 *
 * 语义（与 samples/checkpoint-traps.json 的中文说明一致）：
 *  - 位置 = (状态, 持券数 t)，t ∈ 0..7。
 *  - 一步先选操作（action），再由对抗方任选一个“启用”的结果（result）。
 *  - 结果元组为 [目标状态编号, 耗券量, 是否启用]；结果按操作内数组下标定位。
 *  - 耗券量 > 当前券数 => 该结果直接导致失败（永久坏结局，不能从图里删掉）。
 *  - 进入 failure 列表中的状态 => 终止失败。
 *  - 抵达 goals 中任一状态 => 立即胜利，目标位置零步，不执行其出边。
 *  - 某操作的启用结果数为 0 => “撤空操作”，不可选，不参与求解。
 *  - 无概率：所有启用结果都可能发生，因此保证 = 对所有结果成立（AND 节点）。
 *  - 最小保证步数 = 最坏结果下的最少操作数；同值按操作编号(id)取最小。
 *  - 环路不属于吸引子：最小不动点（逆推分层）保证环上位置判为无保证，
 *    不会把“访问过/在环里”误判成通关。
 *
 * 该文件不依赖 DOM，可同时被浏览器 <script> 与 Node require 使用。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.CheckpointEngine = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TICKET_LEVELS = 8; // 券数 0..7
  const MAX_TICKETS = TICKET_LEVELS - 1;
  const INF = 0x3fffffff;

  const CODE = {
    JSON_PARSE: 'json-parse',
    ROOT_NOT_OBJECT: 'root-not-object',
    STATES_MISSING: 'states-missing',
    STATE_BAD_ID: 'state-bad-id',
    STATE_DUP_ID: 'state-dup-id',
    ACTIONS_MISSING: 'actions-missing',
    ACTION_BAD_ID: 'action-bad-id',
    ACTION_DUP_ID: 'action-dup-id',
    ACTION_BAD_STATE: 'action-bad-state',
    RESULTS_MISSING: 'results-missing',
    RESULT_BAD_TUPLE: 'result-bad-tuple',
    RESULT_BAD_TARGET: 'result-bad-target',
    RESULT_BAD_COST: 'result-bad-cost',
    RESULT_BAD_ENABLED: 'result-bad-enabled',
    GOALS_MISSING: 'goals-missing',
    GOAL_BAD_REF: 'goal-bad-ref',
    GOAL_EMPTY: 'goal-empty',
    FAILURE_BAD_REF: 'failure-bad-ref',
    GOAL_FAILURE_OVERLAP: 'goal-failure-overlap',
    QUERY_BAD: 'query-bad',
    SCALE_WARNING: 'scale-warning',
  };

  function makeIssue(level, code, message, loc) {
    return { level, code, message, loc: loc || null };
  }

  function isNonNegInt(v) {
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
  }

  /**
   * 校验并规范化原始 JSON 对象。
   * 返回 { model, issues }；issues 中含 error 时 model 为 null（调用方应保留上次结果）。
   * 尽可能收集全部错误，便于一次性定位所有坏引用。
   */
  function normalize(raw) {
    const issues = [];
    const add = (level, code, message, loc) => issues.push(makeIssue(level, code, message, loc));

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      add('error', CODE.ROOT_NOT_OBJECT, '顶层必须是 JSON 对象（含 states / actions / goals 等字段）。',
        { path: '$' });
      return { model: null, issues };
    }

    // ---- states ----
    const rawStates = raw.states;
    if (!Array.isArray(rawStates)) {
      add('error', CODE.STATES_MISSING, '缺少 states 数组。', { path: 'states' });
      return { model: null, issues };
    }
    const states = [];
    const stateById = new Map();
    rawStates.forEach((st, i) => {
      if (st === null || typeof st !== 'object' || Array.isArray(st)) {
        add('error', CODE.STATE_BAD_ID, `states[${i}] 不是对象。`, { path: `states[${i}]`, index: i });
        return;
      }
      if (!isNonNegInt(st.id)) {
        add('error', CODE.STATE_BAD_ID,
          `states[${i}].id 必须是非负整数，实际为 ${JSON.stringify(st.id)}。`,
          { path: `states[${i}].id`, index: i, field: 'id' });
        return;
      }
      if (stateById.has(st.id)) {
        add('error', CODE.STATE_DUP_ID, `状态编号 ${st.id} 重复（states[${stateById.get(st.id)}].id 与 states[${i}].id）。`,
          { path: `states[${i}].id`, index: i, stateId: st.id, field: 'id' });
        return;
      }
      const name = (typeof st.name === 'string' && st.name.trim() !== '') ? st.name : `状态#${st.id}`;
      const si = states.length;
      states.push({ id: st.id, name });
      stateById.set(st.id, si);
    });

    // ---- goals / failure 先解析，供结果引用与交集校验 ----
    const goalIds = [];
    const goalSet = new Set();
    const rawGoals = raw.goals;
    if (!Array.isArray(rawGoals)) {
      add('error', CODE.GOALS_MISSING, '缺少 goals 数组（至少需要一个目标状态编号）。', { path: 'goals' });
    } else {
      rawGoals.forEach((g, i) => {
        if (!isNonNegInt(g) || !stateById.has(g)) {
          add('error', CODE.GOAL_BAD_REF,
            `goals[${i}] = ${JSON.stringify(g)} 不是已定义的状态编号。`,
            { path: `goals[${i}]`, index: i, ref: g, field: 'goals' });
        } else if (!goalSet.has(stateById.get(g))) {
          goalSet.add(stateById.get(g));
          goalIds.push(g);
        }
      });
      if (rawGoals.length === 0) {
        add('error', CODE.GOAL_EMPTY, 'goals 为空：没有抵达目标就永远不会胜利。', { path: 'goals' });
      }
    }

    const failureIds = [];
    const failureSet = new Set();
    const rawFailure = raw.failure;
    if (rawFailure !== undefined) {
      if (!Array.isArray(rawFailure)) {
        add('error', CODE.FAILURE_BAD_REF, 'failure 必须是状态编号数组。', { path: 'failure' });
      } else {
        rawFailure.forEach((f, i) => {
          if (!isNonNegInt(f) || !stateById.has(f)) {
            add('error', CODE.FAILURE_BAD_REF,
              `failure[${i}] = ${JSON.stringify(f)} 不是已定义的状态编号。`,
              { path: `failure[${i}]`, index: i, ref: f, field: 'failure' });
          } else {
            const fsi = stateById.get(f);
            if (!failureSet.has(fsi)) {
              failureSet.add(fsi);
              failureIds.push(f);
            }
          }
        });
      }
    }

    goalIds.forEach((gid) => {
      const gsi = stateById.get(gid);
      if (failureSet.has(gsi)) {
        add('error', CODE.GOAL_FAILURE_OVERLAP,
          `状态 #${gid}（${states[gsi].name}）同时出现在 goals 与 failure 中；终止失败状态不可兼作目标。`,
          { path: 'goals/failure', stateId: gid, stateIndex: gsi });
      }
    });

    // ---- actions ----
    const rawActions = raw.actions;
    if (!Array.isArray(rawActions)) {
      add('error', CODE.ACTIONS_MISSING, '缺少 actions 数组。', { path: 'actions' });
      return { model: null, issues };
    }
    const actions = [];
    const actionById = new Map();
    let totalResults = 0;
    let enabledResults = 0;

    rawActions.forEach((act, ai) => {
      const baseLoc = { path: `actions[${ai}]`, actionIndex: ai };
      if (act === null || typeof act !== 'object' || Array.isArray(act)) {
        add('error', CODE.ACTION_BAD_ID, `actions[${ai}] 不是对象。`, baseLoc);
        return;
      }
      if (!isNonNegInt(act.id)) {
        add('error', CODE.ACTION_BAD_ID,
          `actions[${ai}].id 必须是非负整数，实际为 ${JSON.stringify(act.id)}。`,
          Object.assign({}, baseLoc, { path: `actions[${ai}].id`, field: 'id' }));
        return;
      }
      if (actionById.has(act.id)) {
        add('error', CODE.ACTION_DUP_ID,
          `操作编号 ${act.id} 重复（actions[${actionById.get(act.id)}] 与 actions[${ai}]）。`,
          Object.assign({}, baseLoc, { path: `actions[${ai}].id`, actionId: act.id, field: 'id' }));
        return;
      }
      let srcSi = -1;
      if (!isNonNegInt(act.state) || !stateById.has(act.state)) {
        add('error', CODE.ACTION_BAD_STATE,
          `操作 #${act.id}（actions[${ai}]）的 state = ${JSON.stringify(act.state)} 引用了不存在的状态。`,
          Object.assign({}, baseLoc, { path: `actions[${ai}].state`, actionId: act.id, field: 'state', ref: act.state }));
      } else {
        srcSi = stateById.get(act.state);
      }

      const results = [];
      if (!Array.isArray(act.results)) {
        add('error', CODE.RESULTS_MISSING, `操作 #${act.id} 缺少 results 数组。`,
          Object.assign({}, baseLoc, { path: `actions[${ai}].results`, actionId: act.id, field: 'results' }));
      } else {
        act.results.forEach((r, ri) => {
          totalResults += 1;
          const rloc = { path: `actions[${ai}].results[${ri}]`, actionIndex: ai, actionId: act.id, resultIndex: ri };
          if (!Array.isArray(r) || r.length < 3) {
            add('error', CODE.RESULT_BAD_TUPLE,
              `操作 #${act.id} 的结果[${ri}] 必须是三元组 [目标状态编号, 耗券量, 是否启用]，实际为 ${JSON.stringify(r)}。`,
              Object.assign({ field: 'result' }, rloc));
            return;
          }
          const [toId, cost, enabledRaw] = r;
          let toSi = -1;
          if (!isNonNegInt(toId) || !stateById.has(toId)) {
            add('error', CODE.RESULT_BAD_TARGET,
              `操作 #${act.id} 的结果[${ri}] 目标状态引用坏了：${JSON.stringify(toId)} 不在 states 中。`,
              Object.assign({}, rloc, { path: `actions[${ai}].results[${ri}][0]`, field: 'target', ref: toId }));
          } else {
            toSi = stateById.get(toId);
          }
          let costOk = isNonNegInt(cost);
          if (!costOk) {
            add('error', CODE.RESULT_BAD_COST,
              `操作 #${act.id} 的结果[${ri}] 耗券量必须是非负整数，实际为 ${JSON.stringify(cost)}。`,
              Object.assign({}, rloc, { path: `actions[${ai}].results[${ri}][1]`, field: 'cost', ref: cost }));
          } else if (cost > MAX_TICKETS) {
            add('warning', CODE.RESULT_BAD_COST,
              `操作 #${act.id} 的结果[${ri}] 耗券量为 ${cost}，超过券数上限 ${MAX_TICKETS}：在 0..7 券下该结果永远券不足，会直接失败。`,
              Object.assign({}, rloc, { path: `actions[${ai}].results[${ri}][1]`, field: 'cost', ref: cost }));
          }
          let enabled = enabledRaw === true;
          if (typeof enabledRaw !== 'boolean') {
            add('warning', CODE.RESULT_BAD_ENABLED,
              `操作 #${act.id} 的结果[${ri}] 启用标志应为布尔值，实际为 ${JSON.stringify(enabledRaw)}；已按 ${enabled} 处理。`,
              Object.assign({}, rloc, { path: `actions[${ai}].results[${ri}][2]`, field: 'enabled', ref: enabledRaw }));
          }
          if (enabled) enabledResults += 1;
          // 即使引用坏了也保留一条占位，方便 UI 定位；求解时跳过 toSi<0 的结果。
          results.push({ index: ri, toId: isNonNegInt(toId) ? toId : null, toSi, cost: costOk ? cost : 0, enabled });
        });
      }

      const actionAi = actions.length;
      actions.push({ id: act.id, stateId: isNonNegInt(act.state) ? act.state : null, stateSi: srcSi, results });
      actionById.set(act.id, actionAi);
    });

    // ---- query ----
    let query = null;
    if (raw.query !== undefined) {
      const q = raw.query;
      if (!Array.isArray(q) || q.length < 2) {
        add('error', CODE.QUERY_BAD, 'query 必须是 [状态编号, 券数] 二元组。', { path: 'query' });
      } else {
        const [qState, qTickets] = q;
        if (!isNonNegInt(qState) || !stateById.has(qState)) {
          add('error', CODE.QUERY_BAD, `query[0] = ${JSON.stringify(qState)} 不是已定义的状态编号。`, { path: 'query[0]', ref: qState });
        }
        if (!Number.isInteger(qTickets) || qTickets < 0 || qTickets > MAX_TICKETS) {
          add('error', CODE.QUERY_BAD, `query[1] 券数必须是 0..${MAX_TICKETS} 的整数，实际为 ${JSON.stringify(qTickets)}。`,
            { path: 'query[1]', ref: qTickets });
        }
        if (isNonNegInt(qState) && stateById.has(qState) && Number.isInteger(qTickets) && qTickets >= 0 && qTickets <= MAX_TICKETS) {
          query = { stateId: qState, tickets: qTickets };
        }
      }
    }

    // ---- 规模提示（不拒绝；这是需要扛住的上限） ----
    const LIMITS = { states: 30000, actions: 80000, results: 240000 };
    if (states.length > LIMITS.states) {
      add('warning', CODE.SCALE_WARNING, `状态数 ${states.length} 超过约定上限 ${LIMITS.states}，仍会尝试求解。`, { path: 'states' });
    }
    if (actions.length > LIMITS.actions) {
      add('warning', CODE.SCALE_WARNING, `操作数 ${actions.length} 超过约定上限 ${LIMITS.actions}，仍会尝试求解。`, { path: 'actions' });
    }
    if (totalResults > LIMITS.results) {
      add('warning', CODE.SCALE_WARNING, `结果数 ${totalResults} 超过约定上限 ${LIMITS.results}，仍会尝试求解。`, { path: 'actions' });
    }

    const hasError = issues.some((i) => i.level === 'error');
    if (hasError) return { model: null, issues };

    const model = {
      raw,
      ticketLevels: TICKET_LEVELS,
      states,
      stateById,
      actions,
      actionById,
      goalIds: goalIds.slice(),
      goalSet,
      failureIds: failureIds.slice(),
      failureSet,
      query,
      counts: {
        states: states.length,
        actions: actions.length,
        results: totalResults,
        enabledResults,
        disabledResults: totalResults - enabledResults,
        emptyActions: actions.filter((a) => a.results.every((r) => !r.enabled)).length,
      },
    };
    return { model, issues };
  }

  /** 解析 JSON 文本；语法错误返回 { error: {message,line,col,offset} }。 */
  function parseJsonText(text) {
    try {
      return { raw: JSON.parse(text) };
    } catch (e) {
      const msg = String(e && e.message || e);
      // V8 风格："... at position 123" 或行号信息；尽量换算 line/col。
      let offset = -1;
      const m = msg.match(/position\s+(\d+)/i);
      if (m) offset = parseInt(m[1], 10);
      let line = 1, col = 1;
      if (offset >= 0 && offset <= text.length) {
        const before = text.slice(0, offset);
        const lines = before.split('\n');
        line = lines.length;
        col = lines[lines.length - 1].length + 1;
      } else {
        const lm = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
        if (lm) { line = parseInt(lm[1], 10); col = parseInt(lm[2], 10); }
      }
      return { error: { message: msg, line, col, offset } };
    }
  }

  /**
   * 在 JSON 文本中按校验路径（如 actions[3].results[1][0]）定位字符区间。
   * 用一个轻量递归扫描记录每个路径节点的起止；找不到返回 null。
   */
  function locateJsonPath(text, path) {
    if (!text || !path) return null;
    // 把路径拆成 key/index 段
    const tokens = [];
    const re = /([^.[\]]+)|\[(\d+)\]/g;
    let m;
    while ((m = re.exec(path)) !== null) {
      tokens.push(m[2] !== undefined ? { type: 'index', value: parseInt(m[2], 10) } : { type: 'key', value: m[1] });
    }
    if (tokens.length === 0) return null;

    // 扫描并返回某个值节点的 [start,end)（值本身的起止，不含周围空白）
    function skipWs(i) { while (i < text.length && /\s/.test(text[i])) i++; return i; }
    function scanValue(i) {
      i = skipWs(i);
      if (text[i] === '{') return scanObject(i);
      if (text[i] === '[') return scanArray(i);
      // 标量：读到 , } ] 或空白为止（字符串需处理转义）
      if (text[i] === '"') {
        let j = i + 1;
        while (j < text.length) {
          if (text[j] === '\\') { j += 2; continue; }
          if (text[j] === '"') { j++; break; }
          j++;
        }
        return { start: i, end: j, next: j };
      }
      let j = i;
      while (j < text.length && !/[,\}\]\s]/.test(text[j])) j++;
      return { start: i, end: j, next: j };
    }
    function scanObject(i) {
      const node = { start: i, kind: 'object', entries: new Map(), end: -1 };
      let j = i + 1;
      j = skipWs(j);
      if (text[j] === '}') { node.end = j + 1; node.next = j + 1; return node; }
      while (j < text.length) {
        j = skipWs(j);
        const keyStart = j;
        if (text[j] !== '"') break;
        let k = j + 1;
        while (k < text.length) { if (text[k] === '\\') { k += 2; continue; } if (text[k] === '"') { k++; break; } k++; }
        const key = JSON.parse(text.slice(keyStart, k));
        j = skipWs(k);
        if (text[j] === ':') j++;
        const val = scanValue(j);
        node.entries.set(key, val);
        j = skipWs(val.next);
        if (text[j] === ',') { j++; continue; }
        if (text[j] === '}') { j++; break; }
        break;
      }
      node.end = j; node.next = j;
      return node;
    }
    function scanArray(i) {
      const node = { start: i, kind: 'array', items: [], end: -1 };
      let j = i + 1;
      j = skipWs(j);
      if (text[j] === ']') { node.end = j + 1; node.next = j + 1; return node; }
      while (j < text.length) {
        const val = scanValue(j);
        node.items.push(val);
        j = skipWs(val.next);
        if (text[j] === ',') { j++; continue; }
        if (text[j] === ']') { j++; break; }
        break;
      }
      node.end = j; node.next = j;
      return node;
    }

    try {
      const root = scanValue(0);
      let cur = root;
      for (const tok of tokens) {
        if (tok.type === 'key') {
          if (!cur || cur.kind !== 'object') return null;
          cur = cur.entries.get(tok.value);
        } else {
          if (!cur || cur.kind !== 'array') return null;
          cur = cur.items[tok.value];
        }
        if (!cur) return null;
      }
      return { start: cur.start, end: cur.end, line: text.slice(0, cur.start).split('\n').length };
    } catch (e) {
      return null;
    }
  }

  /**
   * 求解最小保证步数（对抗可达性 + 距离秩）。
   *
   * 位置 p = si*8 + t。反向依赖用“按目标状态归组的结果引用”紧凑存储：
   * 每条启用结果只存一次引用；传播时由子位置券数 kt 反推操作节点券数
   * top = kt + cost（必须 <=7）。
   *
   * 用最小堆按距离定稿位置；每个操作节点 (ai,t) 维护未定稿结果数，
   * 全部结果子位置定稿时该操作节点就绪，以 max(子距离)+1 松弛源位置。
   * 这是 AND-OR 可达游戏的最小吸引子逆推，天然排除纯环路。
   */
  function solve(model) {
    const T = model.ticketLevels || TICKET_LEVELS;
    const N = model.states.length;
    const A = model.actions.length;
    const P = N * T;
    const dist = new Int32Array(P);
    for (let i = 0; i < P; i++) dist[i] = INF;
    const policy = new Int32Array(P).fill(-1);
    const remain = new Int32Array(A * T);
    const maxChildDist = new Int32Array(A * T);

    const incoming = Array.from({ length: N }, () => []);
    const actionsByState = Array.from({ length: N }, () => []);

    let enabledResultEdges = 0;
    for (let ai = 0; ai < A; ai++) {
      const act = model.actions[ai];
      if (act.stateSi >= 0) actionsByState[act.stateSi].push(ai);
      let enabledCount = 0;
      for (const r of act.results) {
        if (!r.enabled) continue;
        enabledCount++;
        enabledResultEdges++;
        if (r.toSi >= 0) incoming[r.toSi].push({ ai, ri: r.index, cost: r.cost });
      }
      for (let t = 0; t < T; t++) remain[ai * T + t] = enabledCount;
    }

    // 二叉最小堆，元素编码为 key = cand * P + p（p < P，故先按距离再按位置排序）。
    const heap = [];
    const heapPush = (key) => {
      heap.push(key);
      let i = heap.length - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (heap[parent] <= heap[i]) break;
        const tmp = heap[parent]; heap[parent] = heap[i]; heap[i] = tmp;
        i = parent;
      }
    };
    const heapPop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = i * 2 + 1, r = l + 1;
          let smallest = i;
          if (l < heap.length && heap[l] < heap[smallest]) smallest = l;
          if (r < heap.length && heap[r] < heap[smallest]) smallest = r;
          if (smallest === i) break;
          const tmp = heap[i]; heap[i] = heap[smallest]; heap[smallest] = tmp;
          i = smallest;
        }
      }
      return top;
    };

    // 目标位置零步定稿（所有券数）。
    for (const gsi of model.goalSet) {
      for (let t = 0; t < T; t++) {
        const p = gsi * T + t;
        dist[p] = 0;
        heapPush(p); // cand=0 -> key = 0*P + p
      }
    }

    let finalized = 0;
    let resolvedOpNodes = 0;
    let relaxations = 0;
    let incidenceVisits = 0;
    const startedAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    while (heap.length > 0) {
      const key = heapPop();
      const d = Math.floor(key / P);
      const p = key - d * P;
      if (d !== dist[p]) continue; // 过期松弛
      finalized++;

      const si = (p / T) | 0;
      const childTickets = p - si * T; // kt
      const refs = incoming[si];
      for (let k = 0; k < refs.length; k++) {
        const ref = refs[k];
        const opTickets = childTickets + ref.cost; // 源操作节点券数 top = kt + cost
        if (opTickets >= T) continue; // 该结果在 0..7 券源位置下不存在这条边
        const on = ref.ai * T + opTickets;
        if (remain[on] === 0) continue;
        remain[on]--;
        incidenceVisits++;
        if (d > maxChildDist[on]) maxChildDist[on] = d;
        if (remain[on] === 0) {
          resolvedOpNodes++;
          const h = maxChildDist[on];
          const srcSi = model.actions[ref.ai].stateSi;
          if (srcSi < 0) continue;
          // failure 列表中的状态是“终止失败”：进入即结束，不执行其出边，
          // 因此这些位置永远不是获胜位置，也不参与松弛/传播。
          if (model.failureSet.has(srcSi)) continue;
          const srcP = srcSi * T + opTickets;
          const cand = h + 1;
          if (cand < dist[srcP]) {
            dist[srcP] = cand;
            relaxations++;
            heapPush(cand * P + srcP);
          }
        }
      }
    }

    // 策略选择：对每个已定距离位置扫描其全部可选操作，
    // cand = 1 + max(所有启用结果子位置距离)；任何坏结局（券不足/失败状态/
    // 子位置无保证）使该操作不可行。同 cand 取操作 id 最小。
    let winningPositions = 0;
    let losingPositions = 0;
    let policyMismatch = 0;
    for (let si = 0; si < N; si++) {
      const isGoal = model.goalSet.has(si);
      const acts = actionsByState[si];
      for (let t = 0; t < T; t++) {
        const p = si * T + t;
        if (isGoal) { policy[p] = -1; winningPositions++; continue; }
        if (dist[p] === INF) { losingPositions++; policy[p] = -1; continue; }
        winningPositions++;
        let bestCand = INF;
        let bestAi = -1;
        let bestActionId = Infinity;
        for (const ai of acts) {
          const act = model.actions[ai];
          const enabledResults = act.results.filter((r) => r.enabled);
          if (enabledResults.length === 0) continue; // 撤空操作不可选
          let h = -1;
          let ok = true;
          for (const r of enabledResults) {
            if (r.cost > t) { ok = false; break; }
            if (r.toSi < 0 || model.failureSet.has(r.toSi)) { ok = false; break; }
            const cd = dist[r.toSi * T + (t - r.cost)];
            if (cd === INF) { ok = false; break; }
            if (cd > h) h = cd;
          }
          if (!ok) continue;
          const cand = h + 1;
          const aid = act.id;
          if (cand < bestCand || (cand === bestCand && aid < bestActionId)) {
            bestCand = cand; bestAi = ai; bestActionId = aid;
          }
        }
        if (bestAi >= 0) {
          policy[p] = bestAi;
          if (bestCand !== dist[p]) policyMismatch++; // 仅用于自检/诊断
        }
      }
    }

    const nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const elapsedMs = nowMs - startedAt; // 含逆推 + 全量策略扫描

    return {
      dist,
      policy,
      actionsByState,
      incoming,
      ticketLevels: T,
      inf: INF,
      stats: {
        positions: P,
        winningPositions,
        losingPositions,
        actionNodes: A * T,
        enabledResultEdges,
        finalizedPositions: finalized,
        resolvedOpNodes,
        relaxations,
        incidenceVisits,
        policyMismatch,
        elapsedMs: Math.round(elapsedMs * 100) / 100,
      },
    };
  }

  /** 判定单个结果在某位置下的结局分类。 */
  function classifyResult(model, sol, si, t, ai, ri) {
    const act = model.actions[ai];
    const r = act.results.find((x) => x.index === ri) || act.results[ri];
    if (!r || !r.enabled) return { kind: 'disabled', resultIndex: ri };
    if (r.cost > t) {
      return {
        kind: 'fail-tickets',
        resultIndex: ri,
        toStateId: r.toId,
        cost: r.cost,
        tickets: t,
        needed: r.cost,
        message: `券不足：需要 ${r.cost} 张回程券，当前只有 ${t} 张，该结果直接失败。`,
      };
    }
    const nt = t - r.cost;
    if (r.toSi < 0) {
      return { kind: 'bad-reference', resultIndex: ri, message: '结果目标状态引用无效。' };
    }
    if (model.failureSet.has(r.toSi)) {
      return {
        kind: 'fail-state', resultIndex: ri, toSi: r.toSi, toStateId: model.states[r.toSi].id,
        toName: model.states[r.toSi].name, cost: r.cost, tickets: nt,
        message: `进入终止失败状态「${model.states[r.toSi].name} #${model.states[r.toSi].id}」。`,
      };
    }
    const childP = r.toSi * sol.ticketLevels + nt;
    const childDist = sol.dist[childP];
    const isGoal = model.goalSet.has(r.toSi);
    if (isGoal) {
      return {
        kind: 'goal', resultIndex: ri, toSi: r.toSi, toStateId: model.states[r.toSi].id,
        toName: model.states[r.toSi].name, cost: r.cost, tickets: nt, childDist: 0,
        message: `抵达目标「${model.states[r.toSi].name}」，胜利。`,
      };
    }
    return {
      kind: childDist === sol.inf ? 'stall' : 'move',
      resultIndex: ri, toSi: r.toSi, toStateId: model.states[r.toSi].id,
      toName: model.states[r.toSi].name, cost: r.cost, tickets: nt, childDist: childDist === sol.inf ? null : childDist,
      message: childDist === sol.inf
        ? `进入「${model.states[r.toSi].name} #${model.states[r.toSi].id}」（余券 ${nt}），该位置无法保证抵达。`
        : `进入「${model.states[r.toSi].name} #${model.states[r.toSi].id}」（余券 ${nt}），其后最坏还需 ${childDist} 步。`,
    };
  }

  /**
   * 为“无保证位置上的某个可选操作”挑选一个反例结果：
   * 优先能立即失败的结果（券不足 / failure 状态），否则取第一个把局面
   * 拖入另一个无保证位置的结果（可继续拖住/成环）。
   * 返回 { resultIndex, outcome } 或 null（理论上无保证位置的每个可选操作都必有）。
   */
  function witnessForOp(model, sol, si, t, ai) {
    const act = model.actions[ai];
    let firstTerminal = null;
    let firstStall = null;
    for (const r of act.results) {
      if (!r.enabled) continue;
      const c = classifyResult(model, sol, si, t, ai, r.index);
      if ((c.kind === 'fail-tickets' || c.kind === 'fail-state') && !firstTerminal) {
        firstTerminal = { resultIndex: r.index, outcome: c };
      } else if (c.kind === 'stall' && !firstStall) {
        firstStall = { resultIndex: r.index, outcome: c };
      }
    }
    return firstTerminal || firstStall;
  }

  /** 汇总一个查询位置的判定报告（供 UI 与导出共用）。 */
  function queryReport(model, sol, stateId, tickets) {
    const si = model.stateById.get(stateId);
    if (si === undefined) return null;
    const t = tickets;
    const p = si * sol.ticketLevels + t;
    const state = model.states[si];
    const isGoal = model.goalSet.has(si);
    const isFailure = model.failureSet.has(si);
    const dist = sol.dist[p];
    const ai = sol.policy[p];
    const verdict = isGoal ? 'goal' : (isFailure ? 'fail-terminal' : (dist === sol.inf ? 'lose' : 'win'));
    const base = {
      stateId: state.id, stateName: state.name, tickets: t, positionIndex: p,
      isGoal, isFailure, steps: isGoal ? 0 : (verdict === 'win' ? dist : null),
      verdict,
      actionAi: (verdict === 'win' && ai >= 0) ? ai : null,
      actionId: (verdict === 'win' && ai >= 0) ? model.actions[ai].id : null,
      actionStateId: (verdict === 'win' && ai >= 0) ? model.actions[ai].stateId : null,
    };
    if (base.verdict === 'win' && ai >= 0) {
      base.worstPath = worstPath(model, sol, si, t);
      base.strategyReach = strategyReach(model, sol, si, t);
    }
    if (base.verdict === 'lose') {
      base.counterexamples = counterexamplesForPosition(model, sol, si, t);
    }
    return base;
  }

  /** 沿策略取最坏分支（每步选子距离最大的结果），得到长度恰为 steps 的最坏路线。 */
  function worstPath(model, sol, si, t) {
    const path = [];
    let curSi = si, curT = t;
    let guard = 0;
    while (!model.goalSet.has(curSi) && guard++ < model.states.length * 8 + 16) {
      const p = curSi * sol.ticketLevels + curT;
      const ai = sol.policy[p];
      if (ai < 0) break;
      const act = model.actions[ai];
      let best = null;
      for (const r of act.results) {
        if (!r.enabled) continue;
        const c = classifyResult(model, sol, curSi, curT, ai, r.index);
        const rank = c.kind === 'goal' ? 0 : (c.childDist === null || c.childDist === undefined ? sol.inf : c.childDist);
        if (!best || rank > best.rank) best = { r, c, rank };
      }
      if (!best) break;
      path.push({
        step: path.length + 1,
        actionId: act.id, actionIndex: ai,
        resultIndex: best.r.index,
        fromStateId: model.states[curSi].id, fromStateName: model.states[curSi].name, fromTickets: curT,
        outcomeKind: best.c.kind,
        toStateId: best.c.toStateId ?? null, toStateName: best.c.toName ?? null,
        toTickets: best.c.tickets ?? null,
        childSteps: best.c.childDist === undefined ? null : best.c.childDist,
      });
      if (best.c.kind === 'goal' || best.c.kind === 'move') {
        curSi = best.c.toSi; curT = best.c.tickets;
      } else {
        break; // 策略操作不应出现坏结局
      }
    }
    return path;
  }

  /** 策略可达闭包（按距离严格递减，天然无环），供策略树/表展示。 */
  function strategyReach(model, sol, si0, t0, cap) {
    const limit = cap || 4000;
    const nodes = [];
    const branches = [];
    const seen = new Set([si0 * sol.ticketLevels + t0]);
    const queue = [{ si: si0, t: t0 }];
    let truncated = false;
    while (queue.length) {
      const { si, t } = queue.shift();
      const p = si * sol.ticketLevels + t;
      if (model.goalSet.has(si)) {
        nodes.push({ si, t, stateId: model.states[si].id, stateName: model.states[si].name, steps: 0, actionId: null, goal: true });
        continue;
      }
      const ai = sol.policy[p];
      if (ai < 0) continue;
      const act = model.actions[ai];
      const node = {
        si, t, stateId: model.states[si].id, stateName: model.states[si].name,
        steps: sol.dist[p], actionId: act.id, actionIndex: ai, goal: false,
        resultCount: act.results.filter((r) => r.enabled).length,
      };
      nodes.push(node);
      for (const r of act.results) {
        if (!r.enabled) continue;
        const c = classifyResult(model, sol, si, t, ai, r.index);
        const bp = c.toSi !== undefined && c.toSi >= 0 ? c.toSi * sol.ticketLevels + (c.tickets ?? t - r.cost) : -1;
        branches.push({
          fromStateId: node.stateId, fromTickets: t, actionId: act.id, resultIndex: r.index,
          kind: c.kind, toStateId: c.toStateId ?? null, toStateName: c.toName ?? null,
          toTickets: c.tickets ?? null, childSteps: c.childDist === undefined ? null : c.childDist,
          childPosition: bp,
        });
        if ((c.kind === 'move' || c.kind === 'goal') && c.toSi !== undefined) {
          const cp = c.toSi * sol.ticketLevels + c.tickets;
          if (!seen.has(cp)) {
            seen.add(cp);
            if (nodes.length + queue.length < limit) queue.push({ si: c.toSi, t: c.tickets });
            else truncated = true;
          }
        }
      }
      if (nodes.length >= limit) { truncated = true; break; }
    }
    return { nodes, branches, truncated };
  }

  /** 单个无保证位置上每个可选操作的反例见证（证书）。 */
  function counterexamplesForPosition(model, sol, si, t) {
    const out = [];
    for (const ai of sol.actionsByState[si]) {
      const act = model.actions[ai];
      const enabled = act.results.filter((r) => r.enabled);
      if (enabled.length === 0) continue; // 撤空操作不可选
      const w = witnessForOp(model, sol, si, t, ai);
      const all = enabled.map((r) => classifyResult(model, sol, si, t, ai, r.index));
      out.push({
        actionId: act.id, actionIndex: ai,
        sourceStateId: act.stateId,
        enabledResultCount: enabled.length,
        witness: w ? { resultIndex: w.resultIndex, kind: w.outcome.kind, outcome: w.outcome } : null,
        results: all,
      });
    }
    return out;
  }

  /** 全量反例紧凑表（导出用）：每个无保证位置 × 每个可选操作一条见证。 */
  function counterexamplesAll(model, sol) {
    const rows = [];
    for (let si = 0; si < model.states.length; si++) {
      if (model.goalSet.has(si) || model.failureSet.has(si)) continue;
      for (let t = 0; t < sol.ticketLevels; t++) {
        const p = si * sol.ticketLevels + t;
        if (sol.dist[p] !== sol.inf) continue;
        for (const ai of sol.actionsByState[si]) {
          const act = model.actions[ai];
          if (!act.results.some((r) => r.enabled)) continue;
          const w = witnessForOp(model, sol, si, t, ai);
          if (!w) continue;
          const o = w.outcome;
          rows.push([
            model.states[si].id, t, act.id, w.resultIndex, w.outcome.kind,
            o.toStateId === undefined || o.toStateId === null ? null : o.toStateId,
            o.tickets === undefined || o.tickets === null ? null : o.tickets,
          ]);
        }
      }
    }
    return rows;
  }

  /** 全量策略/步数表（长表）。 */
  function strategyRows(model, sol) {
    const rows = [];
    for (let si = 0; si < model.states.length; si++) {
      for (let t = 0; t < sol.ticketLevels; t++) {
        const p = si * sol.ticketLevels + t;
        const d = sol.dist[p];
        const ai = sol.policy[p];
        rows.push({
          stateId: model.states[si].id,
          stateName: model.states[si].name,
          tickets: t,
          steps: d === sol.inf ? null : d,
          verdict: model.goalSet.has(si) ? 'goal'
            : model.failureSet.has(si) ? 'failure'
              : (d === sol.inf ? 'lose' : 'win'),
          actionId: ai >= 0 ? model.actions[ai].id : null,
        });
      }
    }
    return rows;
  }

  function csvEscape(v) {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function strategyCsv(model, sol) {
    const lines = ['state_id,state_name,tickets,verdict,steps,policy_action_id'];
    for (const r of strategyRows(model, sol)) {
      lines.push([r.stateId, csvEscape(r.stateName), r.tickets, r.verdict,
        r.steps === null ? '' : r.steps, r.actionId === null ? '' : r.actionId].join(','));
    }
    return lines.join('\r\n');
  }

  /** 步数矩阵 CSV：每行一个状态，列为券数 0..7；无保证记 LOSE。 */
  function stepsMatrixCsv(model, sol) {
    const header = ['state_id', 'state_name', ...Array.from({ length: sol.ticketLevels }, (_, t) => `tickets_${t}`)];
    const lines = [header.join(',')];
    for (let si = 0; si < model.states.length; si++) {
      const row = [model.states[si].id, csvEscape(model.states[si].name)];
      for (let t = 0; t < sol.ticketLevels; t++) {
        const d = sol.dist[si * sol.ticketLevels + t];
        row.push(model.goalSet.has(si) ? '0'
          : model.failureSet.has(si) ? 'FAIL'
            : (d === sol.inf ? 'LOSE' : String(d)));
      }
      lines.push(row.join(','));
    }
    return lines.join('\r\n');
  }

  function buildReport(model, sol, stateId, tickets, opts) {
    const o = opts || {};
    const q = queryReport(model, sol, stateId, tickets);
    const report = {
      format: 'checkpoint-trap-audit/report-v1',
      generatedAt: new Date().toISOString(),
      engine: { ticketLevels: sol.ticketLevels, stats: sol.stats },
      input: {
        states: model.states.map((s) => ({ id: s.id, name: s.name })),
        actions: model.actions.map((a) => ({
          id: a.id,
          state: a.stateId,
          results: a.results.map((r) => [r.toId, r.cost, r.enabled]),
        })),
        goals: model.goalIds,
        failure: model.failureIds,
      },
      query: q,
      strategy: strategyRows(model, sol),
      counterexamplesQuery: q && q.verdict === 'lose' ? q.counterexamples : null,
    };
    if (o.includeAllCounterexamples) {
      report.counterexamplesAll = counterexamplesAll(model, sol);
      report.counterexamplesAllSchema = ['stateId', 'tickets', 'actionId', 'resultIndex', 'kind', 'toStateId', 'toTickets'];
    }
    return report;
  }

  /** 反例行走：从某位置按指定操作的见证结果走一步，返回新轨迹项或终止信息。 */
  function walkWitnessStep(model, sol, si, t, ai) {
    const w = witnessForOp(model, sol, si, t, ai);
    if (!w) return { status: 'no-witness' };
    const o = w.outcome;
    if (o.kind === 'fail-tickets') {
      return { status: 'failed', kind: o.kind, witness: w, terminal: { reason: o.message } };
    }
    if (o.kind === 'fail-state') {
      return { status: 'failed', kind: o.kind, witness: w, terminal: { reason: o.message, stateId: o.toStateId, stateName: o.toName } };
    }
    // stall 或 move（理论上见证只选 stall；防御 move 也可继续）
    return {
      status: 'moving',
      kind: o.kind,
      witness: w,
      next: { si: o.toSi, t: o.tickets, stateId: o.toStateId, stateName: o.toName },
    };
  }

  return {
    TICKET_LEVELS,
    MAX_TICKETS,
    INF,
    CODE,
    isNonNegInt,
    normalize,
    parseJsonText,
    locateJsonPath,
    solve,
    classifyResult,
    witnessForOp,
    queryReport,
    worstPath,
    strategyReach,
    counterexamplesForPosition,
    counterexamplesAll,
    strategyRows,
    strategyCsv,
    stepsMatrixCsv,
    buildReport,
    walkWitnessStep,
  };
});
