/*
 * solver.js — 牵引绳探勘路线校验 · 核心求解与校验（无依赖，浏览器 / Node 共用）
 *
 * 数据约定（见 samples/tether-gates.json）：
 *   nodes: string[]                         路点名称，至多 96，唯一
 *   edges: [from, to, cost, gate][]         数组下标即路段编号（0 起），至多 1600
 *     - from/to 为 nodes 中的名称
 *     - cost 为正整数（内部用 BigInt 精确累加）
 *     - gate = 0 不穿扣；+k / -k 表示第 k 种扣的正 / 反面，k ∈ 1..6
 *   start/goal: 路点名；word: 已约简目标绳序，至多 12 项
 *
 * 绳序约简语义（自由群 F6 的正规形）：
 *   在当前（已约简）绳序末尾追加符号 s：若栈尾恰为 -s（同扣反号）则弹栈消去，
 *   否则压入 s；s = 0 不变。反复进行即得唯一约简绳序。
 *
 * 求解思路（精确，且状态规模仅 O(V^2)）：
 *   任意一条约简结果等于目标 W = w1..wk（W 本身已约简）的路线，都可按
 *   “最终留在绳栈里的 k 个扣边”切分为：
 *
 *       E0 · w1 · E1 · w2 · ... · wk · Ek
 *
 *   其中每个 Ei 都是“约简为单位元 ε”的身份路段（标签字经消去后为空）。
 *   身份字在任意栈上下文中都不改变栈（自由群同态），所以：
 *     1) 先用加权 CFL 饱和（Dijkstra 定稿 + 不动点兜底扫描）求出所有点对
 *        E[u][v] = 字典序 (总代价, 路段数) 最优的身份路段及其边序列；
 *     2) 再对 k ≤ 12 个目标符号做 DP：
 *          P0[v] = E[start][v]
 *          P_{i+1}[v] = min_{边 e: label(e)=w_{i+1}} P_i[e.u] + e + E[e.v][v]
 *        答案为 Pk[goal]。
 *   字典序目标对加法平移保持序关系，故每步只保留最优状态是安全的。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.TetherSolver = api;
  if (typeof globalThis !== 'undefined') globalThis.TetherSolver = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const LIMITS = Object.freeze({ NODES: 96, EDGES: 1600, WORD: 12, GATES: 6 });

  // -------------------------------------------------------------------------
  // 基础工具
  // -------------------------------------------------------------------------

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  /** 把 JSON 解析出的整数（可能是 Number）转为精确 BigInt */
  function toBigInt(n) {
    if (typeof n === 'bigint') return n;
    return BigInt(Math.trunc(Number(n)));
  }

  /** 绳符的人类可读形式，如 +1 / -3 / 0 */
  function formatToken(t) {
    if (t === 0) return '0';
    return t > 0 ? `+${t}` : `${t}`;
  }

  function isValidToken(t) {
    return typeof t === 'number' && Number.isInteger(t) && t !== 0 && Math.abs(t) <= LIMITS.GATES;
  }

  /** 计算文本位置对应的行、列（均从 1 开始） */
  function lineColAt(text, pos) {
    let line = 1;
    let col = 1;
    for (let i = 0; i < pos && i < text.length; i++) {
      if (text[i] === '\n') { line++; col = 1; }
      else col++;
    }
    return { line, col };
  }

  // -------------------------------------------------------------------------
  // 输入校验与模型构建
  // -------------------------------------------------------------------------

  /**
   * 校验目标绳序。
   * @returns {{ok:boolean, errors:Array<{index:number,message:string}>, pairs:Array<{i:number,j:number}>}}
   */
  function validateWord(tokens, maxLen) {
    const cap = maxLen || LIMITS.WORD;
    const errors = [];
    const pairs = [];
    if (!Array.isArray(tokens)) {
      return {
        ok: false,
        errors: [{ index: -1, message: '目标绳序必须是数组，例如 [2, -1, 3]；空绳序填 []' }],
        pairs
      };
    }
    if (tokens.length > cap) {
      errors.push({
        index: tokens.length - 1,
        message: `目标绳序至多 ${cap} 项，当前 ${tokens.length} 项，请删减到 ${cap} 项以内`
      });
    }
    tokens.forEach((t, i) => {
      if (!isValidToken(t)) {
        errors.push({
          index: i,
          message: `第 ${i + 1} 项绳符必须是 ±1..±${LIMITS.GATES} 的整数（0 表示不穿扣，不能出现在目标绳序里），收到 ${JSON.stringify(t)}`
        });
      }
    });
    for (let i = 1; i < tokens.length; i++) {
      const a = tokens[i - 1];
      const b = tokens[i];
      if (isValidToken(a) && isValidToken(b) && a === -b) {
        pairs.push({ i: i - 1, j: i });
        errors.push({
          index: i,
          message: `第 ${i} 项 ${formatToken(a)} 与第 ${i + 1} 项 ${formatToken(b)} 是同扣正反对、相邻即可消去；目标必须是“已约简”绳序，请删去这一对或调整顺序`
        });
      }
    }
    return { ok: errors.length === 0, errors, pairs };
  }

  /**
   * 对已解析的数据集做结构 / 取值校验。所有错误都带 JSON 路径，便于定位。
   * @returns {Array<{path:string,message:string,index?:number,line?:number,col?:number}>}
   */
  function validateDataset(obj) {
    const errors = [];
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      return [{ path: '$', message: '顶层必须是 JSON 对象，包含 nodes / edges 等字段' }];
    }

    const nodes = obj.nodes;
    const nodeNames = [];
    if (!Array.isArray(nodes)) {
      errors.push({ path: 'nodes', message: 'nodes 必须是路点名称数组' });
    } else {
      if (nodes.length < 1) errors.push({ path: 'nodes', message: 'nodes 至少需要 1 个路点' });
      if (nodes.length > LIMITS.NODES) {
        errors.push({ path: 'nodes', message: `路点至多 ${LIMITS.NODES} 个，当前 ${nodes.length} 个` });
      }
      const seen = new Map();
      nodes.forEach((name, i) => {
        if (typeof name !== 'string' || name.trim() === '') {
          errors.push({ path: `nodes[${i}]`, message: `第 ${i + 1} 个路点名称必须是非空字符串，收到 ${JSON.stringify(name)}` });
        } else if (seen.has(name)) {
          errors.push({
            path: `nodes[${i}]`,
            message: `路点名称重复："${name}"，与 nodes[${seen.get(name)}] 相同（名称必须唯一，路段靠名称引用路点）`
          });
        } else {
          seen.set(name, i);
          nodeNames.push(name);
        }
      });
    }
    const nameSet = new Set(nodeNames);

    const edges = obj.edges;
    if (!Array.isArray(edges)) {
      errors.push({ path: 'edges', message: 'edges 必须是路段数组' });
    } else {
      if (edges.length > LIMITS.EDGES) {
        errors.push({ path: 'edges', message: `路段至多 ${LIMITS.EDGES} 条，当前 ${edges.length} 条` });
      }
      edges.forEach((e, i) => {
        const p = `edges[${i}]`;
        if (!Array.isArray(e)) {
          errors.push({ path: p, message: `第 ${i + 1} 条路段必须是 [起点, 终点, 代价, 扣编号] 四元数组` });
          return;
        }
        if (e.length !== 4) {
          errors.push({ path: p, message: `第 ${i + 1} 条路段应有 4 个字段（起点、终点、代价、扣编号），实际有 ${e.length} 个` });
        }
        const [a, b, c, g] = e;
        if (typeof a !== 'string' || a.trim() === '') {
          errors.push({ path: `${p}[0]`, message: `路段 #${i} 的起点必须是路点名称字符串，收到 ${JSON.stringify(a)}` });
        } else if (!nameSet.has(a)) {
          errors.push({ path: `${p}[0]`, message: `路段 #${i} 的起点 "${a}" 不在 nodes 列表中` });
        }
        if (typeof b !== 'string' || b.trim() === '') {
          errors.push({ path: `${p}[1]`, message: `路段 #${i} 的终点必须是路点名称字符串，收到 ${JSON.stringify(b)}` });
        } else if (!nameSet.has(b)) {
          errors.push({ path: `${p}[1]`, message: `路段 #${i} 的终点 "${b}" 不在 nodes 列表中` });
        }
        if (typeof c !== 'number' || !Number.isFinite(c) || !Number.isInteger(c) || c <= 0) {
          errors.push({ path: `${p}[2]`, message: `路段 #${i} 的代价必须是正整数，收到 ${JSON.stringify(c)}` });
        }
        if (typeof g !== 'number' || !Number.isFinite(g) || !Number.isInteger(g) ||
          (g !== 0 && Math.abs(g) > LIMITS.GATES)) {
          errors.push({
            path: `${p}[3]`,
            message: `路段 #${i} 的扣编号必须是 0 或 ±1..±${LIMITS.GATES} 的整数（0=不穿扣），收到 ${JSON.stringify(g)}`
          });
        }
      });
    }

    for (const key of ['start', 'goal']) {
      if (obj[key] !== undefined && obj[key] !== null) {
        if (typeof obj[key] !== 'string' || obj[key].trim() === '') {
          errors.push({ path: key, message: `${key} 必须是路点名称字符串，收到 ${JSON.stringify(obj[key])}` });
        } else if (Array.isArray(nodes) && !nodes.includes(obj[key])) {
          errors.push({ path: key, message: `${key}="${obj[key]}" 不在 nodes 列表中` });
        }
      }
    }

    if (obj.word !== undefined && obj.word !== null) {
      const wres = validateWord(obj.word, LIMITS.WORD);
      wres.errors.forEach((er) => {
        errors.push({
          path: er.index >= 0 ? `word[${er.index}]` : 'word',
          message: er.message,
          index: er.index
        });
      });
    }
    return errors;
  }

  /**
   * 带精确位置的严格 JSON 解析（不依赖各引擎错误消息格式）。
   * 成功返回 { value }；失败返回 { error:{ message, pos, line, col } }。
   * 数值仍按 Number 解析（输入代价经校验为整数，再转 BigInt 累加）。
   */
  function parseJsonStrict(text) {
    let i = 0;
    const n = text.length;
    const ws = () => { while (i < n && /[ \t\r\n]/.test(text[i])) i++; };
    function fail(message) {
      const lc = lineColAt(text, i);
      const err = new Error(message);
      err.pos = i;
      err.line = lc.line;
      err.col = lc.col;
      return { error: { message, pos: i, line: lc.line, col: lc.col } };
    }
    function parseValue() {
      ws();
      if (i >= n) return fail('JSON 意外结束，缺少值');
      const ch = text[i];
      if (ch === '{') return parseObject();
      if (ch === '[') return parseArray();
      if (ch === '"') return parseString();
      if (ch === 't') return parseLiteral('true', true);
      if (ch === 'f') return parseLiteral('false', false);
      if (ch === 'n') return parseLiteral('null', null);
      if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
      return fail(`无法识别的字符 ${JSON.stringify(ch)}（JSON 值只能是对象、数组、字符串、数字、true/false/null）`);
    }
    function parseLiteral(word, value) {
      if (text.substr(i, word.length) !== word) return fail(`应为字面量 ${word}`);
      i += word.length;
      return { value };
    }
    function parseNumber() {
      const start = i;
      if (text[i] === '-') i++;
      if (i >= n) return fail('数字不完整');
      if (text[i] === '0') i++;
      else if (text[i] >= '1' && text[i] <= '9') { while (i < n && text[i] >= '0' && text[i] <= '9') i++; }
      else return fail('数字的整数部分非法');
      if (text[i] === '.') {
        i++;
        if (!(text[i] >= '0' && text[i] <= '9')) return fail('小数点后应有数字');
        while (i < n && text[i] >= '0' && text[i] <= '9') i++;
      }
      if (text[i] === 'e' || text[i] === 'E') {
        i++;
        if (text[i] === '+' || text[i] === '-') i++;
        if (!(text[i] >= '0' && text[i] <= '9')) return fail('指数部分应有数字');
        while (i < n && text[i] >= '0' && text[i] <= '9') i++;
      }
      const raw = text.slice(start, i);
      const value = Number(raw);
      if (!Number.isFinite(value)) return fail(`数字 ${raw} 超出可解析范围`);
      return { value };
    }
    function parseString() {
      // 调用时 text[i] === '"'
      i++;
      let out = '';
      while (i < n) {
        const c = text[i++];
        if (c === '"') return { value: out };
        if (c === '\\') {
          if (i >= n) return fail('字符串转义未结束');
          const e = text[i++];
          switch (e) {
            case '"': out += '"'; break;
            case '\\': out += '\\'; break;
            case '/': out += '/'; break;
            case 'b': out += '\b'; break;
            case 'f': out += '\f'; break;
            case 'n': out += '\n'; break;
            case 'r': out += '\r'; break;
            case 't': out += '\t'; break;
            case 'u': {
              const hex = text.substr(i, 4);
              if (!/^[0-9a-fA-F]{4}$/.test(hex)) return fail('\\u 后应有 4 位十六进制数');
              out += String.fromCharCode(parseInt(hex, 16));
              i += 4;
              break;
            }
            default: return fail(`非法转义 \\${e}`);
          }
        } else if (c.charCodeAt(0) < 0x20) {
          return fail('字符串中含有未转义的控制字符');
        } else {
          out += c;
        }
      }
      return fail('字符串缺少结束引号');
    }
    function parseObject() {
      i++; // {
      const obj = {};
      ws();
      if (text[i] === '}') { i++; return { value: obj }; }
      for (;;) {
        ws();
        if (text[i] !== '"') return fail('对象的键必须是双引号字符串');
        const keyRes = parseString();
        if (keyRes.error) return keyRes;
        const key = keyRes.value;
        ws();
        if (text[i] !== ':') return fail('对象键后应有冒号 :');
        i++;
        const valRes = parseValue();
        if (valRes.error) return valRes;
        obj[key] = valRes.value;
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return { value: obj }; }
        return fail('对象成员之间应有逗号 , 或结束括号 }');
      }
    }
    function parseArray() {
      i++; // [
      const arr = [];
      ws();
      if (text[i] === ']') { i++; return { value: arr }; }
      for (;;) {
        const valRes = parseValue();
        if (valRes.error) return valRes;
        arr.push(valRes.value);
        ws();
        if (text[i] === ',') { i++; ws(); if (text[i] === ']') return fail('数组不允许尾随逗号'); continue; }
        if (text[i] === ']') { i++; return { value: arr }; }
        return fail('数组元素之间应有逗号 , 或结束括号 ]');
      }
    }
    const res = parseValue();
    if (res.error) return res;
    ws();
    if (i !== n) return fail(`JSON 根值之后还有多余字符 ${JSON.stringify(text.slice(i, i + 20))}`);
    return { value: res.value };
  }

  /** 解析 JSON 文本并完整校验；失败时返回带位置的错误 */
  function parseDatasetText(text) {
    const parsed = parseJsonStrict(text);
    if (parsed.error) {
      return {
        ok: false,
        data: null,
        errors: [{
          path: '$',
          message: `JSON 语法错误：${parsed.error.message}`,
          line: parsed.error.line,
          col: parsed.error.col
        }]
      };
    }
    const errors = validateDataset(parsed.value);
    if (errors.length) return { ok: false, data: null, errors };
    return { ok: true, data: parsed.value, errors: [] };
  }

  /** 把校验通过的数据集转成求解模型（代价转 BigInt，路段 id 即数组下标） */
  function buildModel(data) {
    const names = data.nodes.slice();
    const index = new Map();
    names.forEach((n, i) => index.set(n, i));
    const edges = data.edges.map((e, id) => ({
      id,
      u: index.get(e[0]),
      v: index.get(e[1]),
      cost: toBigInt(e[2]),
      tok: e[3],
      enabled: true,
      fromName: e[0],
      toName: e[1]
    }));
    const word = Array.isArray(data.word) ? data.word.slice() : [];
    const start = (typeof data.start === 'string' && index.has(data.start)) ? index.get(data.start) : 0;
    const goal = (typeof data.goal === 'string' && index.has(data.goal)) ? index.get(data.goal) : names.length - 1;
    return { names, index, edges, word, start, goal };
  }

  // -------------------------------------------------------------------------
  // 绳序约简与逐段过程 trace
  // -------------------------------------------------------------------------

  /**
   * 对一串原始绳符做栈式约简。
   * @returns {{reduced:number[], stack:Array<{tok:number,pos:number}>}}
   */
  function reduceTokens(tokens) {
    const stack = [];
    tokens.forEach((tok, pos) => {
      if (tok === 0) return;
      const top = stack[stack.length - 1];
      if (top && top.tok === -tok) stack.pop();
      else stack.push({ tok, pos });
    });
    return { reduced: stack.map((s) => s.tok), stack };
  }

  /**
   * 沿实际路线（路段 id 序列）生成逐段穿扣 / 消去过程。
   * @param {number[]} edgeIds 路线经过的路段编号（可重复）
   * @param {Array} edgeById 以路段编号为下标的边记录数组
   */
  function buildTrace(edgeIds, edgeById) {
    const stack = []; // {tok, pos(路线位置,1起), edgeId}
    const steps = [];
    const cancellations = [];
    edgeIds.forEach((eid, idx) => {
      const e = edgeById[eid];
      const pos = idx + 1;
      const stackBefore = stack.map((s) => ({ tok: s.tok, pos: s.pos, edgeId: s.edgeId }));
      let action = 'zero'; // push | cancel | zero
      let canceled = null;

      if (e.tok !== 0) {
        const top = stack[stack.length - 1];
        if (top && top.tok === -e.tok) {
          canceled = { tok: top.tok, pos: top.pos, edgeId: top.edgeId };
          stack.pop();
          action = 'cancel';
          cancellations.push({
            atStep: pos,
            edgeId: eid,
            token: e.tok,
            gate: Math.abs(e.tok),
            pairedStep: top.pos,
            pairedEdgeId: top.edgeId
          });
        } else {
          stack.push({ tok: e.tok, pos, edgeId: eid });
          action = 'push';
        }
      }

      const stackAfter = stack.map((s) => ({ tok: s.tok, pos: s.pos, edgeId: s.edgeId }));
      steps.push({
        pos,
        edgeId: eid,
        u: e.u,
        v: e.v,
        fromName: e.fromName,
        toName: e.toName,
        cost: e.cost,
        tok: e.tok,
        gate: Math.abs(e.tok),
        action,
        stackBefore,
        stackAfter,
        canceled
      });
    });
    return {
      steps,
      cancellations,
      rawWord: edgeIds.map((id) => edgeById[id].tok),
      reducedWord: stack.map((s) => s.tok)
    };
  }

  // -------------------------------------------------------------------------
  // 最小堆（字典序 (BigInt 代价, 边数)）
  // -------------------------------------------------------------------------

  class MinHeap {
    constructor() { this.arr = []; }
    get size() { return this.arr.length; }
    push(entry) {
      const a = this.arr;
      let i = a.length;
      a.push(entry);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!this._less(a[i], a[p])) break;
        this._swap(i, p);
        i = p;
      }
    }
    pop() {
      const a = this.arr;
      const top = a[0];
      const last = a.pop();
      if (a.length) {
        a[0] = last;
        let i = 0;
        for (;;) {
          const l = i * 2 + 1;
          const r = l + 1;
          let best = i;
          if (l < a.length && this._less(a[l], a[best])) best = l;
          if (r < a.length && this._less(a[r], a[best])) best = r;
          if (best === i) break;
          this._swap(i, best);
          i = best;
        }
      }
      return top;
    }
    _less(x, y) {
      return x.cost < y.cost || (x.cost === y.cost && x.edges < y.edges);
    }
    _swap(i, j) {
      const t = this.arr[i];
      this.arr[i] = this.arr[j];
      this.arr[j] = t;
    }
  }

  function lexBetter(cost, edges, cur) {
    return !cur || cost < cur.cost || (cost === cur.cost && edges < cur.edges);
  }

  // -------------------------------------------------------------------------
  // 身份路段最短距离 E[u][v]（加权 CFL 饱和）
  //
  // 身份语言 E 的文法（6 种扣、正反互为逆元，两个方向都可配对）：
  //   E -> ε | 0号边 | E E | a E ā        （a 遍历 12 个有符号绳符，ā=-a）
  // 每个事实 E[u][v] 只保留字典序最优推导；Dijkstra 式定稿保证每个事实
  // 定稿时即为最优，规则只在前提定稿后增量触发；末尾再跑一轮不动点扫描兜底。
  // -------------------------------------------------------------------------

  function computeIdentityDistances(n, edges, stats) {
    stats = stats || { relaxCalls: 0, improvements: 0, finalized: 0, sweeps: 0 };

    const incoming = Array.from({ length: n }, () => []); // 边记录（按终点）
    const outgoing = Array.from({ length: n }, () => []); // 边记录（按起点）
    const outByToken = Array.from({ length: n }, () => new Map()); // node -> tok -> edge[]
    for (const e of edges) {
      incoming[e.v].push(e);
      outgoing[e.u].push(e);
      let m = outByToken[e.u];
      if (!m.has(e.tok)) m.set(e.tok, []);
      m.get(e.tok).push(e);
    }

    const best = Array.from({ length: n }, () => new Array(n).fill(null));
    const done = Array.from({ length: n }, () => new Array(n).fill(false));
    const heap = new MinHeap();

    function relax(u, v, cost, edgeCount, path) {
      stats.relaxCalls++;
      if (lexBetter(cost, edgeCount, best[u][v])) {
        best[u][v] = { cost, edges: edgeCount, path };
        heap.push({ cost, edges: edgeCount, u, v });
        stats.improvements++;
      }
    }

    // R0 空路径：E[u][u] = (0,0,[])
    for (let u = 0; u < n; u++) relax(u, u, 0n, 0, []);
    // R1 不穿扣边本身就是身份字
    for (const e of edges) {
      if (e.tok === 0) relax(e.u, e.v, e.cost, 1, [e.id]);
    }

    // Dijkstra 定稿饱和
    while (heap.size) {
      const ent = heap.pop();
      const b = best[ent.u][ent.v];
      if (!b) continue;
      if (b.cost !== ent.cost || b.edges !== ent.edges) continue; // 过期堆项
      if (done[ent.u][ent.v]) continue;
      done[ent.u][ent.v] = true;
      stats.finalized++;

      const a = ent.u;
      const y = ent.v; // 事实 M = E[a][y]

      // R2 拼接（M 作右前提）：E[p][a] · E[a][y] -> E[p][y]
      for (let p = 0; p < n; p++) {
        const L = best[p][a];
        if (done[p][a] && L) {
          relax(p, y, L.cost + b.cost, L.edges + b.edges, L.path.concat(b.path));
        }
      }
      // R2 拼接（M 作左前提）：E[a][y] · E[y][q] -> E[a][q]
      for (let q = 0; q < n; q++) {
        const R = best[y][q];
        if (done[y][q] && R) {
          relax(a, q, b.cost + R.cost, b.edges + R.edges, b.path.concat(R.path));
        }
      }
      // R3 配对：e1: x->a 标签 t；内段 E[a][y]；e2: y->z 标签 -t => E[x][z]
      for (const e1 of incoming[a]) {
        const outs = outByToken[y].get(-e1.tok);
        if (!outs) continue;
        for (const e2 of outs) {
          relax(e1.u, e2.v,
            e1.cost + b.cost + e2.cost,
            2 + b.edges,
            [e1.id].concat(b.path, [e2.id]));
        }
      }
    }

    // 兜底不动点扫描：用当前 best 重放全部规则直到无改进。
    // 若上面的定稿 Dijkstra 正确（随机对拍覆盖），首轮即无变化。
    let guard = 0;
    for (;;) {
      let changed = false;
      const consider = (u, v, cost, edgeCount, buildPath) => {
        if (lexBetter(cost, edgeCount, best[u][v])) {
          best[u][v] = { cost, edges: edgeCount, path: buildPath() };
          changed = true;
        }
      };
      for (let x = 0; x < n; x++) {
        for (let y = 0; y < n; y++) {
          const M = best[x][y];
          if (!M) continue;
          for (let u = 0; u < n; u++) {
            const L = best[u][x];
            if (L) {
              consider(u, y, L.cost + M.cost, L.edges + M.edges,
                () => L.path.concat(M.path));
            }
          }
          for (let v = 0; v < n; v++) {
            const R = best[y][v];
            if (R) {
              consider(x, v, M.cost + R.cost, M.edges + R.edges,
                () => M.path.concat(R.path));
            }
          }
          for (const e1 of incoming[x]) {
            const outs = outByToken[y].get(-e1.tok);
            if (!outs) continue;
            for (const e2 of outs) {
              consider(e1.u, e2.v,
                e1.cost + M.cost + e2.cost, 2 + M.edges,
                () => [e1.id].concat(M.path, [e2.id]));
            }
          }
        }
      }
      stats.sweeps++;
      if (!changed) break;
      if (++guard > 500) throw new Error('身份路段不动点饱和未收敛');
    }

    return best;
  }

  // -------------------------------------------------------------------------
  // 主求解：目标绳序 DP
  // -------------------------------------------------------------------------

  /**
   * @param {object} model buildModel 的产物（edges 含全部路段与 enabled 标记）
   * @param {object} query {startIdx?, goalIdx?, word?, disabledIds?:number[]|Set}
   * @returns {object} result
   */
  function solveGraph(model, query) {
    query = query || {};
    const n = model.names.length;
    const start = query.startIdx != null ? query.startIdx : model.start;
    const goal = query.goalIdx != null ? query.goalIdx : model.goal;
    const word = Array.isArray(query.word) ? query.word.slice() : model.word.slice();
    const disabled = query.disabledIds instanceof Set ? query.disabledIds : new Set(query.disabledIds || []);

    const stats = { relaxCalls: 0, improvements: 0, finalized: 0, sweeps: 0, dpStates: 0 };
    const t0 = nowMs();

    const activeEdges = model.edges.filter((e) => e.enabled !== false && !disabled.has(e.id));
    const E = computeIdentityDistances(n, activeEdges, stats);

    // P[v]：已消费目标前缀（含其后随的身份段）到达 v 的最优 (cost,edges,path)
    let P = new Array(n).fill(null);
    for (let v = 0; v < n; v++) {
      const r = E[start][v];
      if (r) P[v] = { cost: r.cost, edges: r.edges, path: r.path.slice() };
    }
    stats.dpStates += P.filter(Boolean).length;

    for (let i = 0; i < word.length; i++) {
      const w = word[i];
      // Q[b]：穿过标签恰为 w 的存活扣边后到达 b
      const Q = new Array(n).fill(null);
      for (const e of activeEdges) {
        if (e.tok !== w) continue;
        const p = P[e.u];
        if (!p) continue;
        const cost = p.cost + e.cost;
        const edgeCount = p.edges + 1;
        const cur = Q[e.v];
        if (lexBetter(cost, edgeCount, cur)) {
          Q[e.v] = { cost, edges: edgeCount, path: p.path.concat([e.id]) };
        }
      }
      // 追加第 i+1 个目标符号之后的身份段 E[b][v]
      const P2 = new Array(n).fill(null);
      for (let b = 0; b < n; b++) {
        const q = Q[b];
        if (!q) continue;
        for (let v = 0; v < n; v++) {
          const er = E[b][v];
          if (!er) continue;
          const cost = q.cost + er.cost;
          const edgeCount = q.edges + er.edges;
          const cur = P2[v];
          if (lexBetter(cost, edgeCount, cur)) {
            P2[v] = { cost, edges: edgeCount, path: q.path.concat(er.path) };
          }
        }
      }
      P = P2;
      stats.dpStates += P.filter(Boolean).length;
      if (P.every((x) => !x)) break;
    }

    const ms = nowMs() - t0;
    const ans = P[goal];
    if (!ans) {
      return {
        status: 'unsat',
        cost: null,
        edgeCount: null,
        edgeIds: [],
        steps: [],
        cancellations: [],
        rawWord: [],
        reducedWord: [],
        ms,
        stats
      };
    }

    const trace = buildTrace(ans.path, model.edges);
    return {
      status: 'ok',
      cost: ans.cost,
      edgeCount: ans.edges,
      edgeIds: ans.path.slice(),
      ...trace,
      ms,
      stats
    };
  }

  // -------------------------------------------------------------------------
  // 导出
  // -------------------------------------------------------------------------

  /** 构造可还原路线的导出对象（cost 为 BigInt，序列化时写成裸整数） */
  function buildExportPayload(result, ctx) {
    ctx = ctx || {};
    const disabled = Array.isArray(ctx.disabledIds) ? ctx.disabledIds.slice() : [];
    return {
      format: 'tether-gate-route-result/v1',
      exportedAt: ctx.exportedAt || new Date().toISOString(),
      source: {
        name: ctx.sourceName || 'tether-gates.json',
        nodeCount: ctx.nodeCount != null ? ctx.nodeCount : 0,
        edgeCount: ctx.edgeCount != null ? ctx.edgeCount : 0,
        enabledEdgeCount: ctx.enabledEdgeCount != null ? ctx.enabledEdgeCount : 0
      },
      query: {
        start: ctx.startName || null,
        goal: ctx.goalName || null,
        targetWord: Array.isArray(ctx.word) ? ctx.word.slice() : [],
        disabledEdgeIndices: disabled.sort((a, b) => a - b)
      },
      status: result.status,
      cost: result.cost == null ? null : result.cost,
      edgeCount: result.edgeCount == null ? 0 : result.edgeCount,
      routeEdgeIndices: result.edgeIds.slice(),
      route: result.steps.map((s) => ({
        step: s.pos,
        edgeIndex: s.edgeId,
        from: s.fromName,
        to: s.toName,
        cost: s.cost,
        gate: s.gate,
        face: s.tok === 0 ? 'none' : (s.tok > 0 ? 'positive' : 'negative'),
        token: s.tok
      })),
      rawWord: result.rawWord.slice(),
      reducedWord: result.reducedWord.slice(),
      cancellations: result.cancellations.map((c) => ({ ...c })),
      solveMs: Math.round(result.ms * 1000) / 1000
    };
  }

  /** JSON.stringify 的 BigInt 安全版本：BigInt 输出为精确整数字面量 */
  function stringifyExact(obj, indent) {
    const marked = JSON.stringify(obj, (key, value) =>
      typeof value === 'bigint' ? `@@BIGINT_${value.toString()}@@` : value, indent);
    return marked.replace(/"@@BIGINT_(-?\d+)@@"/g, '$1');
  }

  return {
    LIMITS,
    formatToken,
    isValidToken,
    lineColAt,
    parseDatasetText,
    validateDataset,
    validateWord,
    buildModel,
    reduceTokens,
    buildTrace,
    computeIdentityDistances,
    solveGraph,
    buildExportPayload,
    stringifyExact
  };
});
