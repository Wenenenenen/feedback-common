/*
 * 联赛积分勘误引擎（无任何第三方依赖，浏览器 / Node 通用）
 *
 * 精确性：均分与预期插值全程使用 bigint 分数，仅 (actual - expected) * factor
 * 做一次「半数舍入到偶数」，评分始终为整数。
 * 增量性：勘误按版本链组织，每次只重算被修改场与轮首分发生变化选手参与的场次；
 * 不与改动场共用选手的支线不会被传播。同轮所有比赛读轮首分，轮内冻结、轮末一次提交。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RREngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- 精确分数（bigint 分子/分母，分母恒正） ---------------- */

  function gcd(a, b) {
    if (a < 0n) a = -a;
    if (b < 0n) b = -b;
    while (b) { const t = a % b; a = b; b = t; }
    return a;
  }

  function fr(n, d) {
    n = BigInt(n);
    d = d === undefined ? 1n : BigInt(d);
    if (d === 0n) throw new Error('分数分母为 0');
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d);
    return { n: n / g, d: d / g };
  }
  function frSub(a, b) { return fr(a.n * b.d - b.n * a.d, a.d * b.d); }
  function frCmp(a, b) {
    const l = a.n * b.d, r = b.n * a.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }

  /** 半数舍入到偶数（银行家舍入），返回 number 整数 */
  function roundHalfEven(f) {
    let { n, d } = f;
    let q = n / d;           // JS  BigInt 截断除法
    let r = n - q * d;
    if (r < 0n) { q -= 1n; r += d; }   // 0 <= r < d
    const twice = r * 2n;
    if (twice > d) q += 1n;
    else if (twice === d && (q & 1n) === 1n) q += 1n;
    return Number(q);
  }

  /** 分数转展示小数（默认 6 位，去尾零） */
  function frToDecimal(f, digits) {
    if (f === null) return '—';
    digits = digits || 6;
    const scale = 10n ** BigInt(digits);
    let q = f.n * scale / f.d;
    const neg = q < 0n;
    if (neg) q = -q;
    const s = q.toString().padStart(digits + 1, '0');
    let out = s.slice(0, s.length - digits) + '.' + s.slice(s.length - digits);
    out = out.replace(/0+$/, '').replace(/\.$/, '');
    return neg && out !== '0' ? '-' + out : out;
  }

  /* ---------------- 预期表线性插值（两端钳位，精确分数） ---------------- */

  function buildExpectation(table) {
    if (!Array.isArray(table) || table.length === 0)
      throw new Error('预期表至少需要一项');
    return table.map((row, i) => {
      if (!Array.isArray(row) || row.length !== 2 ||
        !Number.isInteger(row[0]) || !Number.isInteger(row[1]))
        throw new Error('预期表第 ' + (i + 1) + ' 项格式应为 [整数, 整数万分值]');
      return { x: BigInt(row[0]), e: BigInt(row[1]) };
    });
  }

  /** x 为甲均分减乙均分（分数），返回甲胜期望（0..1 的精确分数） */
  function expectedFrac(pts, x) {
    const last = pts.length - 1;
    if (pts.length === 1) return fr(pts[0].e, 10000n);
    if (frCmp(x, fr(pts[0].x)) <= 0) return fr(pts[0].e, 10000n);
    if (frCmp(x, fr(pts[last].x)) >= 0) return fr(pts[last].e, 10000n);
    let lo = 0, hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (frCmp(x, fr(pts[mid].x)) >= 0) lo = mid; else hi = mid;
    }
    const p0 = pts[lo], p1 = pts[hi];
    const xFrac = frSub(x, fr(p0.x));
    const dx = p1.x - p0.x;
    // e = e0 + (e1-e0)*(x-x0)/(x1-x0)，统一以 10000 为万分基准
    const num = p0.e * xFrac.d * dx + (p1.e - p0.e) * xFrac.n;
    return fr(num, 10000n * xFrac.d * dx);
  }

  /* ---------------- 导入校验与预处理 ---------------- */

  const RESULTS = ['W', 'D', 'L'];
  const TOMB = { __tomb: true }; // 覆盖项：该场在当前版本回到基线状态

  function validate(data) {
    if (!data || typeof data !== 'object') throw new Error('导入数据不是对象');
    if (!Array.isArray(data.players) || data.players.length === 0)
      throw new Error('players 必须为非空数组');
    if (!Array.isArray(data.matches)) throw new Error('matches 必须为数组');
    if (data.expectation !== undefined &&
      (!Array.isArray(data.expectation) || data.expectation.length === 0))
      throw new Error('expectation 必须为非空数组');

    const playerIds = [];
    const startRating = new Map();
    data.players.forEach((p, i) => {
      if (!Array.isArray(p) || p.length !== 2 ||
        !Number.isInteger(p[0]) || !Number.isInteger(p[1]))
        throw new Error('players 第 ' + (i + 1) + ' 项应为 [整数编号, 整数起始分]');
      if (startRating.has(p[0])) throw new Error('选手编号重复: ' + p[0]);
      playerIds.push(p[0]);
      startRating.set(p[0], p[1]);
    });

    let expPts = null;
    if (data.expectation) {
      expPts = buildExpectation(data.expectation);
      for (let i = 1; i < expPts.length; i++) {
        if (expPts[i].x <= expPts[i - 1].x)
          throw new Error('预期表横坐标必须严格递增');
      }
    }

    const seenMatch = new Set();
    const raw = data.matches.map((m, i) => {
      const where = 'matches 第 ' + (i + 1) + ' 项';
      if (!m || typeof m !== 'object') throw new Error(where + ' 不是对象');
      if (!Number.isInteger(m.id)) throw new Error(where + ' 缺少整数 id');
      if (seenMatch.has(m.id)) throw new Error('比赛 id 重复: ' + m.id);
      seenMatch.add(m.id);
      if (!Number.isInteger(m.round)) throw new Error(where + ' 缺少整数 round');
      if (!Array.isArray(m.a) || !Array.isArray(m.b))
        throw new Error(where + ' 双方名单必须为数组');
      if (m.a.length < 1 || m.a.length > 4 || m.a.length !== m.b.length)
        throw new Error(where + ' 双方人数须相同且在 1..4 之间');
      const dup = new Set();
      for (const pid of m.a.concat(m.b)) {
        if (!Number.isInteger(pid)) throw new Error(where + ' 选手编号须为整数');
        if (!startRating.has(pid)) throw new Error(where + ' 引用了不存在的选手 ' + pid);
        if (dup.has(pid)) throw new Error(where + ' 名单内外不得重复编号 ' + pid);
        dup.add(pid);
      }
      if (!RESULTS.includes(m.result)) throw new Error(where + ' result 须为 W/D/L');
      if (!Number.isInteger(m.factor) || m.factor < 0)
        throw new Error(where + ' factor 须为非负整数');
      return {
        id: m.id, round: m.round,
        a: m.a.slice().sort((x, y) => x - y),
        b: m.b.slice().sort((x, y) => x - y),
        result: m.result, factor: m.factor, active: true,
      };
    });
    raw.sort((x, y) => x.round - y.round || x.id - y.id);

    const edits = [];
    (data.edits || []).forEach((e, i) => {
      const where = 'edits 第 ' + (i + 1) + ' 条';
      if (!e || typeof e !== 'object' || !Number.isInteger(e.id))
        throw new Error(where + ' 缺少整数比赛 id');
      if (!seenMatch.has(e.id)) throw new Error(where + ' 引用了不存在的比赛 ' + e.id);
      const out = { id: e.id };
      if (e.result !== undefined) {
        if (!RESULTS.includes(e.result)) throw new Error(where + ' result 须为 W/D/L');
        out.result = e.result;
      }
      if (e.active !== undefined) {
        if (typeof e.active !== 'boolean') throw new Error(where + ' active 须为布尔');
        out.active = e.active;
      }
      if (out.result === undefined && out.active === undefined)
        throw new Error(where + ' 至少需要 result 或 active 之一');
      edits.push(out);
    });

    return { playerIds, startRating, expPts, raw, edits };
  }

  /* ---------------- 单场结算 ---------------- */

  /**
   * @param ratingOf (pid) => number 整数评分（轮首）
   * @returns {exp: 分数|null, delta: 带符号整数（甲队总转移）, parts: Map<pid, 整数>}
   */
  function computeMatch(m, ratingOf, eff, expPts) {
    const n = m.a.length;
    const parts = new Map();
    if (!eff.active) {
      for (const pid of m.a.concat(m.b)) parts.set(pid, 0);
      return { exp: null, delta: 0, parts };
    }
    let sa = 0n, sb = 0n;
    for (const pid of m.a) sa += BigInt(ratingOf(pid));
    for (const pid of m.b) sb += BigInt(ratingOf(pid));
    const diff = frSub(fr(sa, BigInt(n)), fr(sb, BigInt(n)));
    const exp = expPts ? expectedFrac(expPts, diff) : fr(1n, 2n);
    const actual = eff.result === 'W' ? fr(1n)
      : eff.result === 'L' ? fr(0n) : fr(1n, 2n);
    // (actual - expected) * factor，精确分数后一次银行家舍入
    const delta = roundHalfEven(fr(
      (actual.n * exp.d - exp.n * actual.d) * BigInt(m.factor),
      actual.d * exp.d));

    const abs = Math.abs(delta), base = Math.floor(abs / n), rem = abs % n;
    const sign = Math.sign(delta);
    m.a.forEach((pid, idx) =>
      parts.set(pid, (idx < rem ? base + 1 : base) * sign));
    // 乙队方向与甲队相反：甲取 +base*sign，乙取 -base*sign（即 base*(-sign)）
    m.b.forEach((pid, idx) =>
      parts.set(pid, (idx < rem ? base + 1 : base) * -sign));
    return { exp, delta, parts };
  }

  function entryOf(eng, mi, eff) {
    const base = eng.matches[mi];
    return (eff.result === base.result && eff.active === true)
      ? TOMB : { result: eff.result, active: eff.active };
  }

  function stateOf(eng, ov, mi) {
    const entry = ov.get(mi);
    if (!entry || entry === TOMB) {
      const b = eng.matches[mi];
      return { result: b.result, active: true };
    }
    return { result: entry.result, active: entry.active };
  }

  /* ---------------- 增量传播（applyEdit 与版本重放共用） ---------------- */

  /**
   * 在父版本物化结构 (parentMat, parentOv, parentDetail) 之上，
   * 对目标场 ti 应用新状态 newEff，只重算受影响场次。
   * 同轮冻结：一轮内所有比赛读同一轮首分，轮末统一提交。
   */
  function propagate(eng, parentOv, parentDetail, ti, newEff) {
    const ov = new Map(parentOv);
    const detail = new Map(parentDetail);
    ov.set(ti, entryOf(eng, ti, newEff));

    const dirtySet = new Set([ti]);
    const recomputed = new Map();  // 本版本实际重算场 -> 新结算结果
    const roundDiffs = [];
    const carry = new Map();  // 已提交轮次累积的（新-父）评分差
    const total = new Map();  // 全季累计差
    const targetRound = eng.matches[ti].round;
    const r0 = eng.rounds.indexOf(targetRound);

    // 父版本某选手在某轮轮首的评分：起始分 + 此前各场（父版本）delta
    const parentRoundStart = (pid, round) => {
      let v = eng.baseStart[eng.pIndex.get(pid)];
      for (const mi of eng.appearances.get(pid)) {
        if (eng.matches[mi].round >= round) break;
        // ov 含该场 => 父版本重算过，取 detail 缓存；否则取基线
        const res = parentOv.has(mi)
          ? parentDetail.get(mi)
          : eng.baseDetail[mi];
        v += res.parts.get(pid) || 0;
      }
      return v;
    };

    for (let r = r0; r < eng.rounds.length; r++) {
      const round = eng.rounds[r];
      const [rs, re] = eng.roundRange.get(round);
      // carry 仅含「此前各轮已提交」的差，本轮内不变化（同轮冻结，轮末才提交）
      const startSnap = new Map(carry);
      const roundDeltas = new Map();

      for (let mi = rs; mi < re; mi++) {
        const m = eng.matches[mi];
        const involved = m.a.concat(m.b);
        const isTarget = mi === ti;
        // 同轮比赛只看此前轮次 carry，目标场自身的轮内变化不触发同轮其他场
        const touched = isTarget ||
          involved.some(pid => (carry.get(pid) || 0) !== 0);
        if (!touched) continue;

        // 旧状态取父版本有效状态；仅目标场换成新状态
        const oldEff = stateOf(eng, parentOv, mi);
        const eff = isTarget ? newEff : oldEff;
        // 旧转移按「父版本轮首分 + 父版本状态」重算（不能直接用基线 detail，
        // 因为该场轮首分可能已被前序勘误改变）。
        const oldRatingOf = pid => parentRoundStart(pid, round);
        const oldRes = computeMatch(m, oldRatingOf, oldEff, eng.expPts);
        // 新轮首分 = 父版本轮首分 + 此前轮次 carry（不含本轮）
        const ratingOf = pid => parentRoundStart(pid, round) + (carry.get(pid) || 0);
        const newRes = computeMatch(m, ratingOf, eff, eng.expPts);

        for (const pid of involved) {
          const d = (newRes.parts.get(pid) || 0) - (oldRes.parts.get(pid) || 0);
          if (d !== 0) roundDeltas.set(pid, (roundDeltas.get(pid) || 0) + d);
        }
        dirtySet.add(mi);
        recomputed.set(mi, newRes);
        ov.set(mi, entryOf(eng, mi, eff));
        // 凡重算场都缓存新结算：覆盖场取新状态结果，TOMB 场取按新轮首分重算的结果，
        // 查询路径据此区分基线值。
        detail.set(mi, newRes);
      }

      // 轮末一次提交：本轮差并入 carry，供下一轮使用
      const endSnap = new Map(carry);
      for (const [pid, d] of roundDeltas) {
        carry.set(pid, (carry.get(pid) || 0) + d);
        total.set(pid, (total.get(pid) || 0) + d);
        endSnap.set(pid, (endSnap.get(pid) || 0) + d);
      }
      roundDiffs.push({
        round,
        start: [...startSnap].filter(([, d]) => d !== 0),
        end: [...endSnap].filter(([, d]) => d !== 0),
      });
      let alive = false;
      for (const v of carry.values()) if (v !== 0) { alive = true; break; }
      if (!alive) break;
    }

    return {
      ov, detail, recomputed,
      dirty: [...dirtySet].sort((x, y) =>
        eng.matches[x].round - eng.matches[y].round ||
        eng.matches[x].id - eng.matches[y].id),
      roundDiffs, total,
    };
  }

  /* ---------------- 引擎构建 ---------------- */

  const CHECKPOINT_EVERY = 50;

  async function createEngine(data, onProgress) {
    const tick = onProgress || (() => {});
    const { playerIds, startRating, expPts, raw, edits } = validate(data);

    const pIndex = new Map();
    playerIds.forEach((pid, i) => pIndex.set(pid, i));
    const baseStart = Float64Array.from(playerIds.map(pid => startRating.get(pid)));

    const matches = raw;
    const idToIndex = new Map();
    matches.forEach((m, i) => idToIndex.set(m.id, i));
    const rounds = [];
    const roundRange = new Map();
    matches.forEach((m, i) => {
      let range = roundRange.get(m.round);
      if (!range) { range = [i, i + 1]; roundRange.set(m.round, range); rounds.push(m.round); }
      else range[1] = i + 1;
    });

    const appearances = new Map();
    playerIds.forEach(pid => appearances.set(pid, []));
    matches.forEach((m, mi) => {
      for (const pid of m.a.concat(m.b)) appearances.get(pid).push(mi);
    });

    const eng = {
      playerIds, matches, rounds, roundRange, idToIndex, appearances,
      expPts, pIndex, baseStart,
      versions: [],
      current: 0,
      headMat: null, headOv: new Map(), headDetail: new Map(),
      baseDetail: [], baseLedger: new Map(),
      checkpoints: new Map(),
      stats: {
        players: playerIds.length, matches: matches.length,
        rounds: rounds.length, edits: edits.length,
      },
    };

    /* -------- 基线全量结算 -------- */
    await tick('正在结算基线赛季…', 0);
    const mat = Float64Array.from(baseStart);
    const baseDetail = new Array(matches.length);
    const baseLedger = new Map();
    playerIds.forEach(pid => baseLedger.set(pid, []));

    for (let r = 0; r < rounds.length; r++) {
      const round = rounds[r];
      const [rs, re] = roundRange.get(round);
      const pending = new Map();
      for (let mi = rs; mi < re; mi++) {
        const m = matches[mi];
        const res = computeMatch(m, pid => mat[pIndex.get(pid)],
          { result: m.result, active: true }, expPts);
        baseDetail[mi] = res;
        for (const [pid, d] of res.parts) {
          baseLedger.get(pid).push({ round, mid: m.id, mi, delta: d, exp: res.exp });
          pending.set(pid, (pending.get(pid) || 0) + d);
        }
      }
      for (const [pid, d] of pending) mat[pIndex.get(pid)] += d;
      if (r % 8 === 0) {
        await tick('正在结算基线赛季…', Math.round((r / rounds.length) * 60));
        if (rounds.length > 2000) await new Promise(res => setTimeout(res, 0));
      }
    }
    eng.baseDetail = baseDetail;
    eng.baseLedger = baseLedger;
    eng.headMat = mat;
    eng.checkpoints.set(0, {
      mat: Float64Array.from(mat), ov: new Map(), detail: new Map(),
    });
    eng.versions.push({
      label: 'v0 基线', edit: null, parent: -1,
      ovDelta: new Map(), dirty: [], roundDiffs: [], ratingDiff: new Map(),
      ms: 0,
    });

    /* -------- 导入勘误逐条增量应用 -------- */
    for (let i = 0; i < edits.length; i++) {
      await tick('正在应用勘误 ' + (i + 1) + '/' + edits.length + '…',
        60 + Math.round((i / Math.max(edits.length, 1)) * 38));
      if (i % 100 === 0) await new Promise(res => setTimeout(res, 0));
      applyEditInternal(eng, edits[i]);
    }
    eng.current = eng.versions.length - 1;
    await tick('完成', 100);
    return eng;
  }

  function applyEditInternal(eng, edit, label) {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const ti = eng.idToIndex.get(edit.id);
    if (ti === undefined) throw new Error('比赛 id 不存在: ' + edit.id);
    const parentIdx = eng.versions.length - 1;
    const parentEff = stateOf(eng, eng.headOv, ti);
    const newEff = {
      result: edit.result !== undefined ? edit.result : parentEff.result,
      active: edit.active !== undefined ? edit.active : parentEff.active,
    };

    const out = propagate(eng, eng.headOv, eng.headDetail, ti, newEff);

    // 物化季末评分：父季末 + 全季累计差
    const mat = Float64Array.from(eng.headMat);
    for (const [pid, d] of out.total) mat[eng.pIndex.get(pid)] += d;

    const ovDelta = new Map();
    for (const mi of out.dirty) ovDelta.set(mi, out.ov.get(mi));

    const ratingDiff = new Map();
    for (const [pid, d] of out.total) if (d !== 0) ratingDiff.set(pid, d);

    const version = {
      label: label || ('v' + eng.versions.length),
      edit, parent: parentIdx, ovDelta,
      dirty: out.dirty, roundDiffs: out.roundDiffs, ratingDiff,
      ms: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
    };
    eng.versions.push(version);
    eng.headMat = mat;
    eng.headOv = out.ov;
    eng.headDetail = out.detail;

    const vIdx = eng.versions.length - 1;
    if (vIdx % CHECKPOINT_EVERY === 0) {
      eng.checkpoints.set(vIdx, {
        mat: Float64Array.from(mat),
        ov: new Map(out.ov),
        detail: new Map(out.detail),
      });
    }
    eng.current = vIdx;
    return version;
  }

  /** 交互式新增勘误（旧版本视图下自动先回到 HEAD 再追加） */
  async function addEdit(eng, edit, _onProgress) {
    if (eng.viewMat) await checkoutHead(eng);
    return applyEditInternal(eng, edit);
  }

  /* ---------------- 旧版本切回（检查点 + 限量重放） ---------------- */

  function replayOne(eng, cp, v) {
    const version = eng.versions[v];
    const edit = version.edit;
    const ti = eng.idToIndex.get(edit.id);
    const parentEff = stateOf(eng, cp.ov, ti);
    const newEff = {
      result: edit.result !== undefined ? edit.result : parentEff.result,
      active: edit.active !== undefined ? edit.active : parentEff.active,
    };
    const out = propagate(eng, cp.ov, cp.detail, ti, newEff);
    for (const [pid, d] of out.total) cp.mat[eng.pIndex.get(pid)] += d;
    cp.ov = out.ov;
    cp.detail = out.detail;
  }

  async function checkout(eng, targetIdx, onProgress) {
    if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= eng.versions.length)
      throw new Error('版本号越界');
    const tick = onProgress || (() => {});
    let cpIdx = 0;
    for (const k of eng.checkpoints.keys()) if (k <= targetIdx) cpIdx = Math.max(cpIdx, k);
    const src = eng.checkpoints.get(cpIdx);
    const cp = {
      mat: Float64Array.from(src.mat), ov: new Map(src.ov), detail: new Map(src.detail),
    };
    for (let v = cpIdx + 1; v <= targetIdx; v++) {
      replayOne(eng, cp, v);
      if (v % 25 === 0) {
        await tick('正在切换到 v' + v + '…',
          Math.round(((v - cpIdx) / (targetIdx - cpIdx || 1)) * 100));
        await new Promise(res => setTimeout(res, 0));
      }
    }
    eng.viewMat = cp.mat;
    eng.viewOv = cp.ov;
    eng.viewDetail = cp.detail;
    eng.current = targetIdx;
  }

  async function checkoutHead(eng) {
    eng.viewMat = null;
    eng.viewOv = null;
    eng.viewDetail = null;
    eng.current = eng.versions.length - 1;
  }

  /** 为对照/测试建立任意版本的临时物化视图 */
  async function buildVersionView(eng, versionIdx) {
    let cpIdx = 0;
    for (const k of eng.checkpoints.keys()) if (k <= versionIdx) cpIdx = Math.max(cpIdx, k);
    const src = eng.checkpoints.get(cpIdx);
    const cp = {
      mat: Float64Array.from(src.mat), ov: new Map(src.ov), detail: new Map(src.detail),
    };
    for (let v = cpIdx + 1; v <= versionIdx; v++) replayOne(eng, cp, v);
    return cp;
  }

  /* ---------------- 查询 ---------------- */

  function activeView(eng) {
    if (eng.viewMat) return { mat: eng.viewMat, ov: eng.viewOv, detail: eng.viewDetail };
    return { mat: eng.headMat, ov: eng.headOv, detail: eng.headDetail };
  }

  /** 当前版本下某场的有效状态与结算细节 */
  function getMatchView(eng, mi) {
    const { ov, detail } = activeView(eng);
    const m = eng.matches[mi];
    if (!ov.has(mi)) {
      // 本版本未触及：基线状态 + 基线结算
      return {
        match: m, eff: { result: m.result, active: true },
        res: eng.baseDetail[mi], overridden: false, recomputed: false,
      };
    }
    const entry = ov.get(mi);
    const overridden = entry !== TOMB;
    return {
      match: m, eff: stateOf(eng, ov, mi),
      res: detail.get(mi), overridden, recomputed: true,
    };
  }

  /**
   * 选手台账：逐场列轮首/轮末分与自身转移。
   * 个人评分 = 起始分 + 自身各场 delta 之和，只需合并基线与覆盖场 delta。
   */
  function getPlayerLedger(eng, pid) {
    if (!eng.pIndex.has(pid)) throw new Error('选手不存在: ' + pid);
    const { ov, detail } = activeView(eng);
    const startRating = eng.baseStart[eng.pIndex.get(pid)];
    const rows = [];
    let running = startRating;
    let roundStart = startRating;   // 本轮轮首分，同轮各场共享
    let lastRound = null;
    for (const mi of eng.appearances.get(pid)) {
      const m = eng.matches[mi];
      if (m.round !== lastRound) { roundStart = running; lastRound = m.round; }
      let delta, exp, eff;
      if (!ov.has(mi)) {
        // 本版本未触及：取基线结算
        const base = eng.baseDetail[mi];
        delta = base.parts.get(pid) || 0;
        exp = base.exp;
        eff = { result: m.result, active: true };
      } else {
        // 重算场（覆盖或 TOMB）：detail 缓存了按本版本轮首分算出的结果
        const r = detail.get(mi);
        delta = r.parts.get(pid) || 0;
        exp = r.exp;
        eff = stateOf(eng, ov, mi);
      }
      running += delta;
      rows.push({
        round: m.round, mid: m.id, mi,
        a: m.a, b: m.b, eff, exp,
        delta, roundStart, roundEnd: running,
      });
    }
    return { pid, startRating, endRating: running, rows };
  }

  /** 轮首评分（当前视图版本） */
  function getRatingAtRound(eng, pid, round) {
    const ledger = getPlayerLedger(eng, pid);
    let v = ledger.startRating;
    for (const row of ledger.rows) {
      if (row.round >= round) break;
      v = row.roundEnd;
    }
    return v;
  }

  /** 当前视图版本全部选手季末评分 */
  function getRatings(eng) {
    const { mat } = activeView(eng);
    return eng.playerIds.map((pid, i) => ({ pid, rating: mat[i] }));
  }

  /* ---------------- 版本对照 ---------------- */

  async function compareVersions(eng, ia, ib, onProgress) {
    const tick = onProgress || (() => {});
    const materialize = async (idx) => {
      if (eng.viewMat && eng.current === idx)
        return { ov: eng.viewOv, detail: eng.viewDetail };
      if (!eng.viewMat && idx === eng.versions.length - 1)
        return { ov: eng.headOv, detail: eng.headDetail };
      await tick('正在构建 v' + idx + ' 对照视图…', 0);
      const view = await buildVersionView(eng, idx);
      return { ov: view.ov, detail: view.detail };
    };
    const A = await materialize(ia);
    const B = await materialize(ib);

    const keys = new Set([...A.ov.keys(), ...B.ov.keys()]);
    const changed = [];
    for (const mi of keys) {
      const sA = stateOf(eng, A.ov, mi);
      const sB = stateOf(eng, B.ov, mi);
      if (sA.result === sB.result && sA.active === sB.active) continue;
      const m = eng.matches[mi];
      changed.push({
        mi, mid: m.id, round: m.round, a: m.a, b: m.b, from: sA, to: sB,
      });
    }
    changed.sort((x, y) => x.round - y.round || x.mid - y.mid);

    const partsAt = (view, mi) => {
      // ov 含该场即本版本重算过，detail 缓存其结果；否则取基线
      if (!view.ov.has(mi)) return eng.baseDetail[mi].parts;
      return view.detail.get(mi).parts;
    };
    const cum = new Map();
    const byRound = new Map();
    for (const c of changed) {
      if (!byRound.has(c.round)) byRound.set(c.round, []);
      byRound.get(c.round).push(c);
    }
    const rounds = [];
    for (const round of [...byRound.keys()].sort((x, y) => x - y)) {
      const start = new Map(cum);
      for (const c of byRound.get(round)) {
        const pA = partsAt(A, c.mi), pB = partsAt(B, c.mi);
        for (const pid of c.a.concat(c.b)) {
          const d = (pB.get(pid) || 0) - (pA.get(pid) || 0);
          cum.set(pid, (cum.get(pid) || 0) + d);
        }
      }
      rounds.push({
        round,
        start: [...start].filter(([, d]) => d !== 0),
        end: [...cum].filter(([, d]) => d !== 0),
      });
    }
    return {
      a: ia, b: ib, changedMatches: changed, rounds,
      ratingChanges: [...cum.entries()]
        .map(([pid, diff]) => ({ pid, diff }))
        .sort((x, y) => x.pid - y.pid),
    };
  }

  /* ---------------- 测试辅助：全量重算 ---------------- */

  /** 按给定完整覆盖映射从零全量重算（模糊测试对照用） */
  function fullRecompute(eng, ov) {
    const mat = Float64Array.from(eng.baseStart);
    const detail = new Array(eng.matches.length);
    for (let r = 0; r < eng.rounds.length; r++) {
      const [rs, re] = eng.roundRange.get(eng.rounds[r]);
      const pending = new Map();
      for (let mi = rs; mi < re; mi++) {
        const m = eng.matches[mi];
        const eff = stateOf(eng, ov, mi);
        const res = computeMatch(m, pid => mat[eng.pIndex.get(pid)], eff, eng.expPts);
        detail[mi] = res;
        for (const [pid, d] of res.parts)
          pending.set(pid, (pending.get(pid) || 0) + d);
      }
      for (const [pid, d] of pending) mat[eng.pIndex.get(pid)] += d;
    }
    return { mat, detail };
  }

  return {
    createEngine, applyEdit: addEdit, checkout, checkoutHead,
    getMatchView, getPlayerLedger, getRatingAtRound, getRatings,
    compareVersions, buildVersionView,
    fullRecompute, stateOf, computeMatch, expectedFrac,
    roundHalfEven, fr, frToDecimal, TOMB,
  };
});
