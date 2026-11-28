/*
 * 游戏地名词库：NFA + 禁串(Aho-Corasick) 计数 / 排名 / 取名引擎
 * 不使用正则转自动机，也不逐名枚举；全部计数基于子集构造上的动态规划。
 * 浏览器挂到 self.PlaceNameEngine；Node 下走 module.exports。
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.PlaceNameEngine = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LIMITS = Object.freeze({
    MAX_ALPHABET: 12,
    MAX_STATES: 24,
    MAX_BANNED: 16,
    MAX_BANNED_LEN: 8,
    MAX_LENGTH: 120,
    MAX_COMBOS: 8000,
    MAX_EXPORT: 1000,
  });

  const CAP_ALPHABET = 1 << 0;
  const CAP_STATES = 1 << 1;
  const CAP_BANNED = 1 << 2;
  const CAP_LENGTH = 1 << 3;
  const CAP_COMBOS = 1 << 4;

  function codePoints(s) {
    return Array.from(String(s));
  }

  // 码点升序（同长按码点序排名的依据）
  function codepointSorted(chars) {
    return chars.slice().sort((a, b) => {
    const ca = a.codePointAt(0);
    const cb = b.codePointAt(0);
    return ca < cb ? -1 : ca > cb ? 1 : 0;
  });
  }

  function stateKey(s) {
    return typeof s === 'number' ? s : String(s);
  }

  function cmpStateId(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    const sa = String(a), sb = String(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  function bigPow2(i) {
    return 1n << BigInt(i);
  }

  /* ---------------- 文法校验 ---------------- */

  function validateGrammar(input) {
    const errors = [];
    const warnings = [];
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, errors: ['文法必须是 JSON 对象'], warnings, caps: [] };
    }

    const alphabetRaw = input.alphabet;
    const statesRaw = input.states;
    const edgesRaw = input.edges;
    const bannedRaw = input.banned || [];
    const caps = [];

    if (!Array.isArray(alphabetRaw)) {
      errors.push('缺少 alphabet 数组');
    }
    if (!Array.isArray(statesRaw)) {
      errors.push('缺少 states 数组');
    }
    if (!Array.isArray(edgesRaw)) {
      errors.push('缺少 edges 数组');
    }
    if (errors.length) return { ok: false, errors, warnings, caps };

    // 字母表：单码点、互不相同、至多 12
    const alphabet = [];
    const alphaSet = new Set();
    for (const item of alphabetRaw) {
      const ch = String(item);
      if (codePoints(ch).length !== 1) {
        errors.push(`字母表项 ${JSON.stringify(ch)} 不是单个 Unicode 码点`);
        continue;
      }
      if (alphaSet.has(ch)) {
        errors.push(`字母表字符 ${JSON.stringify(ch)} 重复`);
      } else {
        alphaSet.add(ch);
        alphabet.push(ch);
      }
    }
    if (alphabet.length > LIMITS.MAX_ALPHABET) {
      caps.push(CAP_ALPHABET);
      errors.push(`字母表有 ${alphabet.length} 个不同字符，超过上限 ${LIMITS.MAX_ALPHABET}`);
    }

    // 状态：互不相同、至多 24
    const states = [];
    const stateSet = new Set();
    for (const item of statesRaw) {
      const k = stateKey(item);
      if (stateSet.has(k)) {
        errors.push(`状态 ${JSON.stringify(item)} 重复`);
      } else {
        stateSet.add(k);
        states.push(item);
      }
    }
    if (states.length > LIMITS.MAX_STATES) {
      caps.push(CAP_STATES);
      errors.push(`状态有 ${states.length} 个，超过上限 ${LIMITS.MAX_STATES}`);
    }

    const stateIndex = new Map();
    states.forEach((s, i) => stateIndex.set(stateKey(s), i));

    if (!stateSet.has(stateKey(input.start))) {
      errors.push(`初态 ${JSON.stringify(input.start)} 不在 states 中`);
    }
    const accept = [];
    const acceptList = Array.isArray(input.accept) ? input.accept : [];
    for (const a of acceptList) {
      if (!stateSet.has(stateKey(a))) {
        errors.push(`接受态 ${JSON.stringify(a)} 不在 states 中`);
      } else if (!accept.some((x) => stateKey(x) === stateKey(a))) {
        accept.push(a);
      }
    }

    // 禁串：至多 16 条，每条非空且至多 8 字，字符须在字母表内
    const banned = [];
    const bannedSet = new Set();
    if (!Array.isArray(bannedRaw)) {
      errors.push('banned 必须是数组');
    } else {
      for (const item of bannedRaw) {
        const w = String(item);
        const cps = codePoints(w);
        if (cps.length === 0) {
          errors.push('存在空禁串（禁串必须非空）');
          continue;
        }
        if (cps.length > LIMITS.MAX_BANNED_LEN) {
          errors.push(`禁串 ${JSON.stringify(w)} 长 ${cps.length} 字，超过单条上限 ${LIMITS.MAX_BANNED_LEN} 字`);
        }
        for (const ch of cps) {
          if (!alphaSet.has(ch)) errors.push(`禁串 ${JSON.stringify(w)} 含字母表外字符 ${JSON.stringify(ch)}`);
        }
        if (bannedSet.has(w)) {
          warnings.push(`禁串 ${JSON.stringify(w)} 重复，已去重`);
        } else {
          bannedSet.add(w);
          banned.push(w);
        }
      }
      if (banned.length > LIMITS.MAX_BANNED) {
        caps.push(CAP_BANNED);
        errors.push(`禁串有 ${banned.length} 条，超过上限 ${LIMITS.MAX_BANNED} 条`);
      }
    }

    // 长度
    let minLength = Number.isInteger(input.minLength) ? input.minLength : 0;
    let maxLength = Number.isInteger(input.maxLength) ? input.maxLength : 0;
    if (minLength < 0) errors.push(`minLength=${minLength} 不能为负`);
    if (maxLength < 0) errors.push(`maxLength=${maxLength} 不能为负`);
    if (minLength > maxLength) errors.push(`minLength=${minLength} 大于 maxLength=${maxLength}`);
    if (maxLength > LIMITS.MAX_LENGTH) {
      caps.push(CAP_LENGTH);
      errors.push(`maxLength=${maxLength} 超过上限 ${LIMITS.MAX_LENGTH}`);
    }

    // 边：[起点, 字符, 终点]，重复边去重（同状态同字走多条边由位集自然合并）
    const edges = [];
    const edgeSeen = new Set();
    for (const e of edgesRaw) {
      if (!Array.isArray(e) || e.length !== 3) {
        errors.push(`边 ${JSON.stringify(e)} 格式应为 [起点,字符,终点]`);
        continue;
      }
      const [from, chRaw, to] = e;
      const ch = String(chRaw);
      if (!stateSet.has(stateKey(from))) {
        errors.push(`边 ${JSON.stringify(e)} 的起点 ${JSON.stringify(from)} 不在 states 中`);
        continue;
      }
      if (!stateSet.has(stateKey(to))) {
        errors.push(`边 ${JSON.stringify(e)} 的终点 ${JSON.stringify(to)} 不在 states 中`);
        continue;
      }
      if (!alphaSet.has(ch)) {
        errors.push(`边 ${JSON.stringify(e)} 的字符 ${JSON.stringify(ch)} 不在字母表中`);
        continue;
      }
      const sig = `${stateIndex.get(stateKey(from))}\u0000${ch}\u0000${stateIndex.get(stateKey(to))}`;
      if (edgeSeen.has(sig)) {
        warnings.push(`边 ${JSON.stringify(e)} 重复，已去重`);
      } else {
        edgeSeen.add(sig);
        edges.push([from, ch, to]);
      }
    }

    // 前缀
    const prefix = input.prefix === undefined || input.prefix === null ? '' : String(input.prefix);
    for (const ch of codePoints(prefix)) {
      if (!alphaSet.has(ch)) errors.push(`前缀含字母表外字符 ${JSON.stringify(ch)}`);
    }
    if (codePoints(prefix).length > maxLength && maxLength >= 0) {
      errors.push(`前缀长度 ${codePoints(prefix).length} 超过 maxLength=${maxLength}`);
    }

    if (errors.length) return { ok: false, errors, warnings, caps };
    return {
      ok: true,
      errors,
      warnings,
      caps,
      grammar: { alphabet, states, stateIndex, start: input.start, accept, edges, banned, minLength, maxLength, prefix },
    };
  }

  /* ---------------- Aho-Corasick（禁串真前缀跟踪） ---------------- */

  function buildAhoCorasick(banned, alphabet, alphaIndex) {
    const nodes = [{ go: new Int32Array(alphabet.length), fail: 0, bad: false, first: new Int32Array(alphabet.length).fill(-1) }];
    for (const w of banned) {
      let cur = 0;
      for (const ch of codePoints(w)) {
        const ci = alphaIndex.get(ch);
        let nxt = nodes[cur].first[ci];
        if (nxt < 0) {
          nxt = nodes.length;
          nodes.push({ go: new Int32Array(alphabet.length), fail: 0, bad: false, first: new Int32Array(alphabet.length).fill(-1) });
          nodes[cur].first[ci] = nxt;
        }
        cur = nxt;
      }
      nodes[cur].bad = true;
    }
    // 根的完整转移表
    for (let ci = 0; ci < alphabet.length; ci++) {
      nodes[0].go[ci] = Math.max(0, nodes[0].first[ci]);
    }
    const queue = [];
    for (let ci = 0; ci < alphabet.length; ci++) {
      const v = nodes[0].first[ci];
      if (v >= 0) queue.push(v);
    }
    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      for (let ci = 0; ci < alphabet.length; ci++) {
        const v = nodes[u].first[ci];
        if (v >= 0) {
          const f = nodes[nodes[u].fail].go[ci];
          nodes[v].fail = f;
          nodes[v].bad = nodes[v].bad || nodes[f].bad;
          queue.push(v);
        }
        nodes[u].go[ci] = v >= 0 ? v : nodes[nodes[u].fail].go[ci];
      }
    }
    return nodes;
  }

  /* ---------------- 引擎构造 ---------------- */

  function analyze(input) {
    const v = validateGrammar(input);
    if (!v.ok) return v;
    const g = v.grammar;
    const warnings = v.warnings.slice();

    const n = g.states.length;
    const startIdx = g.stateIndex.get(stateKey(g.start));
    let acceptMask = 0;
    for (const a of g.accept) acceptMask |= 1 << g.stateIndex.get(stateKey(a));

    // 码点序
    const sortedChars = codepointSorted(g.alphabet);
    const alphaIndex = new Map();
    g.alphabet.forEach((ch, i) => alphaIndex.set(ch, i));
    const sortedIdx = sortedChars.map((ch) => alphaIndex.get(ch));

    // NFA 邻接：nfa[state][charIndex] = 目标位集
    const nfa = [];
    for (let i = 0; i < n; i++) nfa.push(new Int32Array(g.alphabet.length));
    for (const [from, ch, to] of g.edges) {
      nfa[g.stateIndex.get(stateKey(from))][alphaIndex.get(ch)] |= 1 << g.stateIndex.get(stateKey(to));
    }

    const ac = buildAhoCorasick(g.banned, g.alphabet, alphaIndex);

    // 组合注册表：key = mask:acNode
    const combos = [];
    const comboById = new Map();
    function getCombo(mask, acNode) {
      const key = mask + ':' + acNode;
      let id = comboById.get(key);
      if (id === undefined) {
        id = combos.length;
        combos.push({ mask, ac: acNode });
        comboById.set(key, id);
      }
      return id;
    }

    // 单步：返回 {id} 或 {banned:true} / {dead:true}
    function step(id, ci) {
      const c = combos[id];
      let nm = 0;
      let bits = c.mask;
      while (bits) {
        const i = 31 - Math.clz32(bits & -bits);
        nm |= nfa[i][ci];
        bits &= bits - 1;
      }
      if (nm === 0) return { dead: true };
      const acNext = ac[c.ac].go[ci];
      if (ac[acNext].bad) return { banned: true };
      return { id: getCombo(nm, acNext) };
    }

    /* 消费前缀 */
    const prefixChars = codePoints(g.prefix);
    const prefixLen = prefixChars.length;
    const startCombo = getCombo(1 << startIdx, 0);
    let cur = startCombo;
    const prefixComboIds = new Set([startCombo]);
    let prefixError = null;
    for (let i = 0; i < prefixChars.length; i++) {
      const ci = alphaIndex.get(prefixChars[i]);
      const r = step(cur, ci);
      if (r.banned) {
        prefixError = `前缀在第 ${i + 1} 字「${prefixChars[i]}」之后命中禁串，前缀本身非法`;
        break;
      }
      if (r.dead) {
        prefixError = `前缀在第 ${i + 1} 字「${prefixChars[i]}」之后无后继状态，前缀本身非法`;
        break;
      }
      cur = r.id;
      prefixComboIds.add(cur);
    }
    if (prefixError) {
      return {
        ok: false,
        errors: [prefixError],
        warnings,
        caps: [],
        prefixIllegal: true,
      };
    }

    /* 剩余最大长度内可达组合 BFS（不计深度，含起点，已违规/无后继不计） */
    const remMax = g.maxLength - prefixLen;
    const seen = new Set([cur]);
    let frontier = [cur];
    let capExceeded = false;
    for (let d = 0; d < remMax && frontier.length; d++) {
      const nextFrontier = [];
      for (const id of frontier) {
        for (let ci = 0; ci < g.alphabet.length; ci++) {
          const r = step(id, ci);
          if (r.id === undefined) continue;
          if (!seen.has(r.id)) {
            seen.add(r.id);
            if (seen.size > LIMITS.MAX_COMBOS) { capExceeded = true; break; }
            nextFrontier.push(r.id);
          }
        }
        if (capExceeded) break;
      }
      frontier = nextFrontier;
      if (capExceeded) break;
    }

    // 无后继（所有字符都走不到合法组合）的组合不计
    let reachableComboCount = 0;
    const deadCombo = new Set();
    for (const id of seen) {
      let hasSucc = false;
      for (let ci = 0; ci < g.alphabet.length; ci++) {
        const r = step(id, ci);
        if (r.id !== undefined) { hasSucc = true; break; }
      }
      if (hasSucc) reachableComboCount++;
      else deadCombo.add(id);
    }

    if (capExceeded || reachableComboCount > LIMITS.MAX_COMBOS) {
      return {
        ok: false,
        caps: [CAP_COMBOS],
        warnings,
        errors: [
          `状态组合数超限：消费前缀（长 ${prefixLen}）后，在剩余最大长度 ${remMax} 内已出现 ${seen.size} 个不同组合` +
          `（其中有效（有后继）组合 ${reachableComboCount} 个），超过样例定义的状态组合上限 ${LIMITS.MAX_COMBOS}。` +
          `前缀消费阶段经过 ${prefixComboIds.size} 个组合。该项为状态组合上限，不是零结果——请收紧 maxLength、字母表或禁串后重试。`,
        ],
      };
    }

    /* DP：count(id, k) = 从该组合出发、长度 k 且终态含接受态的不同合法串数 */
    const memo = new Map();
    function count(id, k) {
      if (k === 0) return (combos[id].mask & acceptMask) !== 0 ? 1n : 0n;
      const key = id * (LIMITS.MAX_LENGTH + 8) + k;
      const hit = memo.get(key);
      if (hit !== undefined) return hit;
      let sum = 0n;
      for (const ci of sortedIdx) {
        const r = step(id, ci);
        if (r.id !== undefined) sum += count(r.id, k - 1);
      }
      memo.set(key, sum);
      return sum;
    }

    const kMin = Math.max(0, g.minLength - prefixLen);
    const kMax = remMax;

    function layerCount(k) {
      if (k < kMin || k > kMax) return 0n;
      return count(cur, k);
    }
    function totalCount() {
      let sum = 0n;
      for (let k = kMin; k <= kMax; k++) sum += count(cur, k);
      return sum;
    }

    /* 取名（unrank）：rank 为过滤后全集内从 0 开始的全局名次 */
    function unrank(rank) {
      if (typeof rank !== 'bigint') rank = BigInt(rank);
      if (rank < 0n) throw new RangeError('名次不能为负');
      let r = rank;
      let chosenK = -1;
      for (let k = kMin; k <= kMax; k++) {
        const layer = count(cur, k);
        if (r < layer) { chosenK = k; break; }
        r -= layer;
      }
      if (chosenK < 0) throw new RangeError('名次超出总名数');
      let id = cur;
      const suffix = [];
      let k = chosenK;
      while (k > 0) {
        let picked = false;
        for (const ci of sortedIdx) {
          const nxt = step(id, ci);
          if (nxt.id === undefined) continue;
          const block = count(nxt.id, k - 1);
          if (r < block) {
            suffix.push(g.alphabet[ci]);
            id = nxt.id;
            k--;
            picked = true;
            break;
          }
          r -= block;
        }
        if (!picked) throw new Error('unrank 内部错误：未找到候选字符');
      }
      const name = g.prefix + suffix.join('');
      return { rank, name, length: prefixLen + chosenK, suffixLen: chosenK, path: acceptPath(name) };
    }

    /* 名字反查名次；非法时给出全部原因 */
    function rankOf(name) {
      const s = String(name);
      const reasons = [];
      if (!s.startsWith(g.prefix)) {
        reasons.push(`与设定前缀 ${JSON.stringify(g.prefix)} 不匹配`);
      }
      const full = codePoints(s);
      const suffix = codePoints(s.slice(g.prefix.length));
      if (full.length < g.minLength || full.length > g.maxLength) {
        reasons.push(`长度 ${full.length} 不在允许范围 [${g.minLength}, ${g.maxLength}] 内`);
      }
      // 字符校验
      let badChar = null;
      for (const ch of full) {
        if (!alphaIndex.has(ch)) { badChar = ch; break; }
      }
      if (badChar !== null) reasons.push(`含字母表外字符 ${JSON.stringify(badChar)}`);

      // 禁串命中（指出具体禁串）
      const hitBanned = [];
      for (const w of g.banned) {
        if (s.includes(w)) hitBanned.push(w);
      }
      for (const w of hitBanned) reasons.push(`含禁串 ${JSON.stringify(w)}`);

      // NFA 模拟
      let mask = 1 << startIdx;
      let deadAt = -1;
      const masks = [mask];
      if (badChar === null) {
        for (let i = 0; i < full.length; i++) {
          const ci = alphaIndex.get(full[i]);
          let nm = 0;
          let bits = mask;
          while (bits) {
            const j = 31 - Math.clz32(bits & -bits);
            nm |= nfa[j][ci];
            bits &= bits - 1;
          }
          if (nm === 0) { deadAt = i; break; }
          mask = nm;
          masks.push(mask);
        }
      }
      if (deadAt >= 0) {
        reasons.push(`第 ${deadAt + 1} 字「${full[deadAt]}」之后无任何后继状态（NFA 无法继续消费）`);
      }
      const endsAccept = deadAt < 0 && badChar === null && (mask & acceptMask) !== 0;
      if (deadAt < 0 && badChar === null && !endsAccept) {
        reasons.push('消费结束时活动状态均非接受态');
      }
      if (reasons.length) return { legal: false, name: s, reasons, hitBanned };

      // 合法：按层 + 层内码点序求名次
      const k = suffix.length;
      let rank = 0n;
      for (let kk = kMin; kk < k; kk++) rank += count(cur, kk);
      let id = cur;
      for (let i = 0; i < suffix.length; i++) {
        const ci = alphaIndex.get(suffix[i]);
        for (const cj of sortedIdx) {
          if (cj === ci) break;
          const r2 = step(id, cj);
          if (r2.id !== undefined) rank += count(r2.id, suffix.length - i - 1);
        }
        id = step(id, ci).id;
      }
      return { legal: true, name: s, rank, length: full.length, path: acceptPath(s) };
    }

    /* 接受路径：状态编号序最小的一条（贪心 + 反向可达性） */
    function acceptPath(name) {
      const full = codePoints(name);
      const masks2 = [1 << startIdx];
      let mask = 1 << startIdx;
      for (const ch of full) {
        const ci = alphaIndex.get(ch);
        let nm = 0;
        let bits = mask;
        while (bits) {
          const j = 31 - Math.clz32(bits & -bits);
          nm |= nfa[j][ci];
          bits &= bits - 1;
        }
        if (nm === 0) return null;
        mask = nm;
        masks2.push(mask);
      }
      const L = full.length;
      // good[i]：第 i 层上能沿剩余字符到达接受态的状态位集
      const good = new Array(L + 1);
      good[L] = masks2[L] & acceptMask;
      for (let i = L - 1; i >= 0; i--) {
        const ci = alphaIndex.get(full[i]);
        let gmask = 0;
        let bits = masks2[i];
        while (bits) {
          const j = 31 - Math.clz32(bits & -bits);
          if (nfa[j][ci] & good[i + 1]) gmask |= 1 << j;
          bits &= bits - 1;
        }
        good[i] = gmask;
      }
      if ((good[0] & (1 << startIdx)) === 0) return null;
      const statePath = [startIdx];
      const edgePath = [];
      let q = startIdx;
      for (let i = 0; i < L; i++) {
        const ci = alphaIndex.get(full[i]);
        const candidates = [];
        let bits = nfa[q][ci] & good[i + 1];
        while (bits) {
          const j = 31 - Math.clz32(bits & -bits);
          candidates.push(j);
          bits &= bits - 1;
        }
        candidates.sort(cmpStateIdByName);
        const nxt = candidates[0];
        edgePath.push({ from: g.states[q], char: full[i], to: g.states[nxt] });
        q = nxt;
        statePath.push(q);
      }
      function cmpStateIdByName(a, b) {
        return cmpStateId(g.states[a], g.states[b]);
      }
      return {
        states: statePath.map((i) => g.states[i]),
        edges: edgePath,
      };
    }

    function exportFrom(startRank, maxItems) {
      if (typeof startRank !== 'bigint') startRank = BigInt(startRank);
      const limit = Math.min(Math.max(1, Math.floor(maxItems || LIMITS.MAX_EXPORT)), LIMITS.MAX_EXPORT);
      const total = totalCount();
      const end = startRank + BigInt(limit) < total ? startRank + BigInt(limit) : total;
      const out = [];
      for (let r = startRank; r < end; r++) {
        const u = unrank(r);
        out.push({ rank: r.toString(), name: u.name, length: u.length, path: u.path });
      }
      return out;
    }

    return {
      ok: true,
      warnings,
      caps: v.caps,
      limits: LIMITS,
      grammar: {
        alphabet: g.alphabet,
        states: g.states,
        start: g.start,
        accept: g.accept,
        edges: g.edges,
        banned: g.banned,
        minLength: g.minLength,
        maxLength: g.maxLength,
        prefix: g.prefix,
      },
      stats: {
        prefixLength: prefixLen,
        prefixComboCount: prefixComboIds.size,
        reachableComboCount,
        comboCap: LIMITS.MAX_COMBOS,
        deadComboCount: deadCombo.size,
        acNodeCount: ac.length,
        suffixMin: kMin,
        suffixMax: kMax,
      },
      totalCount,
      layerCount,
      layerRange: [kMin, kMax],
      unrank,
      rankOf,
      acceptPath,
      exportFrom,
    };
  }

  return { analyze, validateGrammar, codepointSorted, codePoints, LIMITS, CAP: { ALPHABET: CAP_ALPHABET, STATES: CAP_STATES, BANNED: CAP_BANNED, LENGTH: CAP_LENGTH, COMBOS: CAP_COMBOS } };
});
