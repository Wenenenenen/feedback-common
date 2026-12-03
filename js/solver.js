/*!
 * 分区背光校片 —— 全局最优求解器（纯函数，无 DOM 依赖）
 *
 * 规则（与 samples/backlight-slew.json 的 guide 一致）：
 *   - 4 个分区，档位 0..5；序列开始前四区均为 0（首帧相对 0 最多动 1 档）。
 *   - 相邻帧同一区档位差 <= 1（slew）。
 *   - 每帧四区档位和 <= frame.power；frame.locks 指定区号 -> 固定档位。
 *   - 像素 p 属于权重组 g（profile）：B = Σ_z profile[g][z] * level[z]。
 *   - 最低显示码 lo = ceil(B/8) = (B+7) >> 3。
 *   - 实际显示码 c = [lo, B] 内最接近目标码 y 的整数，即 clamp(y, lo, B)。
 *   - 全片误差 = Σ_f Σ_p weight[p] * |c - y|。
 *
 * 优化目标按字典序依次最小化：
 *   1) 累计加权绝对码差 C
 *   2) 累计档位和 S = Σ_f Σ_z level
 *   3) 逐帧逐区档位扁平序列 (f0z0..z3, f1z0..) 的字典序
 *
 * 状态空间：6^4 = 1296 个档位向量；slew 关系每帧仅 65536 条有向边，
 * 与像素数无关（像素代价按 权重组 × 目标码直方图 聚合到 B∈0..80）。
 */
(function (global, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.BacklightSolver = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ZONES = 4;
  const LEVEL_MIN = 0;
  const LEVEL_MAX = 5;
  const LEVEL_STATES = LEVEL_MAX - LEVEL_MIN + 1; // 6
  const STATE_COUNT = LEVEL_STATES ** ZONES;      // 1296
  const DIGIT_W = [LEVEL_STATES ** 3, LEVEL_STATES ** 2, LEVEL_STATES, 1]; // [216,36,6,1]
  const START_STATE = 0; // (0,0,0,0) 的编码

  const CODE_MAX = 80; // 目标码 / B 的上界

  // ---- 预计算：状态 -> 四区档位、档位和、slew 邻接（含自身） ----
  const LEV = new Uint8Array(STATE_COUNT * ZONES);
  const LEVEL_SUM = new Uint8Array(STATE_COUNT);
  for (let s = 0; s < STATE_COUNT; s++) {
    let t = s;
    let sum = 0;
    for (let z = ZONES - 1; z >= 0; z--) {
      const d = t % LEVEL_STATES;
      t = (t - d) / LEVEL_STATES;
      LEV[s * ZONES + z] = d + LEVEL_MIN;
      sum += d + LEVEL_MIN;
    }
    LEVEL_SUM[s] = sum;
  }

  // PRED[s]：在 slew 约束下可转移到状态 s 的全部前驱状态 p（关系对称）。
  const PRED = new Array(STATE_COUNT);
  for (let s = 0; s < STATE_COUNT; s++) {
    const choices = [];
    for (let z = 0; z < ZONES; z++) {
      const d = LEV[s * ZONES + z];
      const lo = Math.max(LEVEL_MIN, d - 1);
      const hi = Math.min(LEVEL_MAX, d + 1);
      const arr = [];
      for (let v = lo; v <= hi; v++) arr.push(v);
      choices.push(arr);
    }
    const list = [];
    const rec = (z, code) => {
      if (z === ZONES) { list.push(code); return; }
      for (const v of choices[z]) rec(z + 1, code + (v - LEVEL_MIN) * DIGIT_W[z]);
    };
    rec(0, 0);
    PRED[s] = Int16Array.from(list);
  }

  // NEIGH_MASK[s]：邻接状态集合的 BigInt 位集，供快速可达性检查。
  const NEIGH_MASK = new Array(STATE_COUNT);
  for (let s = 0; s < STATE_COUNT; s++) {
    let mask = 0n;
    const preds = PRED[s];
    for (let i = 0; i < preds.length; i++) mask |= 1n << BigInt(preds[i]);
    NEIGH_MASK[s] = mask;
  }

  const INF = Number.POSITIVE_INFINITY;

  // ---- 输入规范化与校验 ----
  function normalizeRaw(raw) {
    const errors = [];
    const warnings = [];
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { model: null, errors: ['文件内容不是 JSON 对象。'], warnings };
    }

    const width = raw.width;
    const height = raw.height;
    if (!Number.isInteger(width) || width <= 0) errors.push('width 必须是正整数。');
    if (!Number.isInteger(height) || height <= 0) errors.push('height 必须是正整数。');

    const profilesRaw = raw.profiles;
    if (!Array.isArray(profilesRaw) || profilesRaw.length === 0) {
      errors.push('profiles 必须是非空数组（最多 8 组）。');
    } else if (profilesRaw.length > 8) {
      errors.push(`profiles 最多 8 组，当前 ${profilesRaw.length} 组。`);
    }
    const profiles = [];
    if (Array.isArray(profilesRaw)) {
      profilesRaw.forEach((q, gi) => {
        if (!Array.isArray(q) || q.length !== ZONES) {
          errors.push(`profiles[${gi}] 必须是 4 个非负整数。`);
          return;
        }
        const qq = [];
        let sum = 0;
        for (let z = 0; z < ZONES; z++) {
          const v = q[z];
          if (!Number.isInteger(v) || v < 0) {
            errors.push(`profiles[${gi}][${z}] 必须是非负整数。`);
          } else { qq.push(v); sum += v; }
        }
        if (qq.length === ZONES) {
          if (sum !== 16) warnings.push(`profiles[${gi}] 系数和为 ${sum}（样片约定为 16）；仍按点积规则计算。`);
          profiles.push(qq);
        }
      });
    }

    const n = Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
      ? width * height : 0;

    const mapRaw = raw.profile_map;
    const wRaw = raw.weights;
    if (!Array.isArray(mapRaw) || mapRaw.length !== n) {
      errors.push(`profile_map 长度应为 width*height=${n}，当前 ${Array.isArray(mapRaw) ? mapRaw.length : '缺失'}。`);
    }
    if (!Array.isArray(wRaw) || wRaw.length !== n) {
      errors.push(`weights 长度应为 width*height=${n}，当前 ${Array.isArray(wRaw) ? wRaw.length : '缺失'}。`);
    }

    const profileMap = new Int32Array(Math.max(n, 0));
    const weights = new Uint8Array(Math.max(n, 0));
    if (Array.isArray(mapRaw) && mapRaw.length === n && profiles.length) {
      mapRaw.forEach((g, p) => {
        if (!Number.isInteger(g) || g < 0 || g >= profiles.length) {
          errors.push(`profile_map[${p}]=${g} 超出权重组范围 0..${profiles.length - 1}。`);
          profileMap[p] = 0;
        } else profileMap[p] = g;
      });
    }
    if (Array.isArray(wRaw) && wRaw.length === n) {
      wRaw.forEach((w, p) => {
        if (!Number.isInteger(w) || w < 0 || w > 255) {
          errors.push(`weights[${p}]=${w} 必须是 0..255 的整数。`);
          weights[p] = Math.max(0, Math.min(255, w | 0));
        } else weights[p] = w;
      });
    }

    const framesRaw = raw.frames;
    if (!Array.isArray(framesRaw) || framesRaw.length === 0) {
      errors.push('frames 必须是非空数组。');
    } else if (framesRaw.length > 900) {
      errors.push(`frames 最多 900 帧，当前 ${framesRaw.length} 帧。`);
    }

    const frames = [];
    if (Array.isArray(framesRaw)) {
      framesRaw.forEach((fr, f) => {
        if (fr === null || typeof fr !== 'object') {
          errors.push(`frames[${f}] 必须是对象。`);
          frames.push({ y: new Int16Array(n), power: 0, locks: {} });
          return;
        }
        const yRaw = fr.y;
        if (!Array.isArray(yRaw) || yRaw.length !== n) {
          errors.push(`frames[${f}].y 长度应为 ${n}，当前 ${Array.isArray(yRaw) ? yRaw.length : '缺失'}。`);
        }
        const y = new Int16Array(Math.max(n, 0));
        if (Array.isArray(yRaw)) {
          yRaw.forEach((v, p) => {
            if (!Number.isInteger(v) || v < 0 || v > CODE_MAX) {
              errors.push(`frames[${f}].y[${p}]=${v} 必须是 0..${CODE_MAX} 的整数码。`);
              y[p] = Math.max(0, Math.min(CODE_MAX, v | 0));
            } else y[p] = v;
          });
        }
        let power = fr.power;
        if (!Number.isInteger(power) || power < 0 || power > 20) {
          errors.push(`frames[${f}].power=${power} 必须是 0..20 的整数。`);
          power = Number.isInteger(power) ? Math.max(0, Math.min(20, power)) : 20;
        }
        const locks = {};
        const lk = fr.locks;
        if (lk !== undefined && lk !== null) {
          if (typeof lk !== 'object' || Array.isArray(lk)) {
            errors.push(`frames[${f}].locks 必须是 区号->档位 的对象。`);
          } else {
            for (const key of Object.keys(lk)) {
              const z = Number(key);
              const v = lk[key];
              if (!Number.isInteger(z) || z < 0 || z >= ZONES) {
                errors.push(`frames[${f}].locks 含非法区号 "${key}"（应为 0..3）。`);
                continue;
              }
              if (!Number.isInteger(v) || v < LEVEL_MIN || v > LEVEL_MAX) {
                errors.push(`frames[${f}].locks[${z}]=${v} 必须是 0..5 的整数档位。`);
                continue;
              }
              locks[z] = v;
            }
          }
        }
        frames.push({ y, power, locks });
      });
    }

    if (n > 2_000_000) {
      warnings.push(`像素数 ${n} 超过 200 万的设计上限，渲染与导出可能变慢。`);
    }
    if (frames.length && n * frames.length > 2_000_000) {
      warnings.push(`累计像素帧 ${n * frames.length} 超过 200 万的设计预算，逐像素导出文件会较大。`);
    }

    const model = errors.length === 0 ? { width, height, n, profiles, profileMap, weights, frames } : null;
    return { model, errors, warnings };
  }

  // ---- 单帧允许状态掩码（power 上限 + 手工锁档） ----
  function allowedMask(frame) {
    const mask = new Uint8Array(STATE_COUNT);
    const lockVal = [-1, -1, -1, -1];
    for (const key of Object.keys(frame.locks || {})) {
      const z = Number(key);
      const v = frame.locks[key];
      if (z >= 0 && z < ZONES && Number.isInteger(v)) lockVal[z] = v;
    }
    const power = frame.power | 0;
    for (let s = 0; s < STATE_COUNT; s++) {
      if (LEVEL_SUM[s] > power) continue;
      let ok = 1;
      for (let z = 0; z < ZONES; z++) {
        if (lockVal[z] >= 0 && LEV[s * ZONES + z] !== lockVal[z]) { ok = 0; break; }
      }
      mask[s] = ok;
    }
    return mask;
  }

  // ---- 轻量可达性检查（BigInt 位集），用于编辑约束后的即时冲突提示 ----
  function reachability(model) {
    const F = model.frames.length;
    const reachCounts = [];
    let R = 1n << BigInt(START_STATE); // 帧 -1：四区全 0
    for (let f = 0; f < F; f++) {
      const al = allowedMask(model.frames[f]);
      let succ = 0n;
      for (let p = 0; p < STATE_COUNT; p++) {
        if ((R >> BigInt(p)) & 1n) succ |= NEIGH_MASK[p];
      }
      let next = 0n;
      let cnt = 0;
      for (let s = 0; s < STATE_COUNT; s++) {
        if (al[s] && ((succ >> BigInt(s)) & 1n)) { next |= 1n << BigInt(s); cnt++; }
      }
      reachCounts.push(cnt);
      if (cnt === 0) return { feasible: false, firstFrame: f, reachCounts };
      R = next;
    }
    return { feasible: true, firstFrame: null, reachCounts };
  }

  // ---- 单帧 × 权重组 的代价函数 F_g(B)（B=0..80），O(G*81) ----
  function frameStateCosts(frame, model) {
    const n = model.n;
    const G = model.profiles.length;
    const hist = new Float64Array(G * (CODE_MAX + 1));
    const { y, } = frame;
    const gmap = model.profileMap;
    const wArr = model.weights;
    for (let p = 0; p < n; p++) {
      hist[gmap[p] * (CODE_MAX + 1) + y[p]] += wArr[p];
    }
    const costByB = new Float64Array(G * (CODE_MAX + 1));
    const PW = new Float64Array(CODE_MAX + 2);
    const PY = new Float64Array(CODE_MAX + 2);
    for (let g = 0; g < G; g++) {
      const base = g * (CODE_MAX + 1);
      PW[0] = 0; PY[0] = 0;
      for (let yy = 0; yy <= CODE_MAX; yy++) {
        const h = hist[base + yy];
        PW[yy + 1] = PW[yy] + h;
        PY[yy + 1] = PY[yy] + yy * h;
      }
      const totalW = PW[CODE_MAX + 1];
      const totalYW = PY[CODE_MAX + 1];
      for (let B = 0; B <= CODE_MAX; B++) {
        const lo = (B + 7) >> 3; // ceil(B/8)
        // y < lo：实际码被抬到 lo，误差 lo - y
        const left = lo * PW[lo] - PY[lo];
        // y > B：实际码被压到 B，误差 y - B
        const rw = totalW - PW[B + 1];
        const ry = totalYW - PY[B + 1];
        costByB[base + B] = left + (ry - B * rw);
      }
    }
    // C_f(s) = Σ_g F_g(B_g(s))
    const cf = new Float64Array(STATE_COUNT);
    for (let s = 0; s < STATE_COUNT; s++) {
      let c = 0;
      for (let g = 0; g < G; g++) {
        const q = model.profiles[g];
        let B = 0;
        for (let z = 0; z < ZONES; z++) B += q[z] * LEV[s * ZONES + z];
        c += costByB[g * (CODE_MAX + 1) + B];
      }
      cf[s] = c;
    }
    return cf;
  }

  function yieldToUI() {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  /**
   * 求全片最优档位序列。
   * @param {object} model normalizeRaw 产出的模型
   * @param {object} [opts] { onProgress?:(p:number)=>void, yieldEvery?:number }
   * @returns {Promise<object>} 可行时 {ok:true, levels:Uint8Array(F*4), ...}；
   *                            冲突时 {ok:false, firstFrame, reachCounts,...}
   */
  async function solve(model, opts) {
    opts = opts || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const yieldEvery = opts.yieldEvery || 20;
    if (!model || !Array.isArray(model.frames) || model.frames.length === 0) {
      return { ok: false, firstFrame: 0, reason: '模型为空。' };
    }
    const F = model.frames.length;
    const G = model.profiles.length;

    // B_g(s) 预计算
    const BGS = new Int16Array(G * STATE_COUNT);
    for (let g = 0; g < G; g++) {
      const q = model.profiles[g];
      const base = g * STATE_COUNT;
      for (let s = 0; s < STATE_COUNT; s++) {
        let B = 0;
        for (let z = 0; z < ZONES; z++) B += q[z] * LEV[s * ZONES + z];
        BGS[base + s] = B;
      }
    }

    // 初始层：帧 -1 只有 START_STATE=(0,0,0,0)
    let dpC = new Float64Array(STATE_COUNT).fill(INF);
    let dpS = new Int32Array(STATE_COUNT);
    let rankPrev = new Int32Array(STATE_COUNT).fill(-1);
    let reachPrev = new Uint8Array(STATE_COUNT);
    dpC[START_STATE] = 0;
    dpS[START_STATE] = 0;
    rankPrev[START_STATE] = 0;
    reachPrev[START_STATE] = 1;

    const backPointers = []; // 每帧每个状态选中的前驱
    const reachCounts = [];
    let firstUnreachable = -1;
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    for (let f = 0; f < F; f++) {
      const frame = model.frames[f];
      const al = allowedMask(frame);

      // 本帧状态代价（直方图聚合，O(n + G*81 + G*S)）
      const hist = new Float64Array(G * (CODE_MAX + 1));
      const yArr = frame.y;
      const gMap = model.profileMap;
      const wArr = model.weights;
      const n = model.n;
      for (let p = 0; p < n; p++) hist[gMap[p] * (CODE_MAX + 1) + yArr[p]] += wArr[p];
      const costByB = new Float64Array(G * (CODE_MAX + 1));
      const PW = new Float64Array(CODE_MAX + 2);
      const PY = new Float64Array(CODE_MAX + 2);
      for (let g = 0; g < G; g++) {
        const base = g * (CODE_MAX + 1);
        for (let yy = 0; yy <= CODE_MAX; yy++) {
          const h = hist[base + yy];
          PW[yy + 1] = PW[yy] + h;
          PY[yy + 1] = PY[yy] + yy * h;
        }
        const totalW = PW[CODE_MAX + 1];
        const totalYW = PY[CODE_MAX + 1];
        for (let B = 0; B <= CODE_MAX; B++) {
          const lo = (B + 7) >> 3;
          const left = lo * PW[lo] - PY[lo];
          const rw = totalW - PW[B + 1];
          const ry = totalYW - PY[B + 1];
          costByB[base + B] = left + (ry - B * rw);
        }
      }
      const cf = new Float64Array(STATE_COUNT);
      for (let s = 0; s < STATE_COUNT; s++) {
        let c = 0;
        for (let g = 0; g < G; g++) c += costByB[g * (CODE_MAX + 1) + BGS[g * STATE_COUNT + s]];
        cf[s] = c;
      }

      const curC = new Float64Array(STATE_COUNT).fill(INF);
      const curS = new Int32Array(STATE_COUNT);
      const curBP = new Int16Array(STATE_COUNT).fill(-1);
      const curRank = new Int32Array(STATE_COUNT).fill(-1);
      let reachCount = 0;

      for (let s = 0; s < STATE_COUNT; s++) {
        if (!al[s]) continue;
        const addC = cf[s];
        const addS = LEVEL_SUM[s];
        let bestC = INF;
        let bestS = 0;
        let bestRank = 0x7fffffff;
        let bestP = -1;
        const preds = PRED[s];
        for (let i = 0; i < preds.length; i++) {
          const p = preds[i];
          if (!reachPrev[p]) continue;
          const cc = dpC[p] + addC;
          const ss = dpS[p] + addS;
          const rk = rankPrev[p];
          if (cc < bestC ||
              (cc === bestC && (ss < bestS || (ss === bestS && rk < bestRank)))) {
            bestC = cc; bestS = ss; bestRank = rk; bestP = p;
          }
        }
        if (bestP >= 0) {
          curC[s] = bestC;
          curS[s] = bestS;
          curBP[s] = bestP;
          reachCount++;
        }
      }
      reachCounts.push(reachCount);

      if (reachCount === 0) {
        firstUnreachable = f;
        break;
      }

      backPointers.push(curBP);

      // 字典序秩：路径 (前驱最优路径, 当前状态 s) 的 lex 序 =
      // (rankPrev[bp[s]], s)；状态编码 s 本身就是 (z0,z1,z2,z3) 的字典序。
      const ids = [];
      for (let s = 0; s < STATE_COUNT; s++) if (curBP[s] >= 0) ids.push(s);
      ids.sort((a, b) => {
        const ra = rankPrev[curBP[a]];
        const rb = rankPrev[curBP[b]];
        if (ra !== rb) return ra - rb;
        return a - b;
      });
      for (let i = 0; i < ids.length; i++) curRank[ids[i]] = i;

      dpC = curC;
      dpS = curS;
      rankPrev = curRank;
      reachPrev = new Uint8Array(STATE_COUNT);
      for (let s = 0; s < STATE_COUNT; s++) if (curBP[s] >= 0) reachPrev[s] = 1;

      if (onProgress) onProgress((f + 1) / F);
      if ((f & (yieldEvery - 1)) === yieldEvery - 1) await yieldToUI();
    }

    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const solveMs = t1 - t0;

    if (firstUnreachable >= 0) {
      return {
        ok: false,
        firstFrame: firstUnreachable,
        totalFrames: F,
        reachCounts,
        solveMs,
        reason: `第 ${firstUnreachable + 1} 帧（索引 ${firstUnreachable}）在给定限额与锁档下不可达。`,
      };
    }

    // 全局选择：(C, S, lexRank) 最小的终态
    let star = -1;
    let bestC = INF;
    let bestS = 0;
    let bestRank = 0x7fffffff;
    for (let s = 0; s < STATE_COUNT; s++) {
      if (!isFinite(dpC[s])) continue;
      const c = dpC[s];
      const ss = dpS[s];
      const rk = rankPrev[s];
      if (c < bestC || (c === bestC && (ss < bestS || (ss === bestS && rk < bestRank)))) {
        bestC = c; bestS = ss; bestRank = rk; star = s;
      }
    }
    if (star < 0) return { ok: false, firstFrame: 0, reason: '未找到任何可行路径。', solveMs };

    // 回溯状态序列
    const states = new Int16Array(F);
    let s = star;
    for (let f = F - 1; f >= 0; f--) {
      states[f] = s;
      s = backPointers[f][s];
    }
    // f=0 的前驱必须是 START_STATE
    const levels = new Uint8Array(F * ZONES);
    const frameWeighted = new Float64Array(F);
    const frameLevelSum = new Uint16Array(F);
    for (let f = 0; f < F; f++) {
      const st = states[f];
      frameLevelSum[f] = LEVEL_SUM[st];
      for (let z = 0; z < ZONES; z++) levels[f * ZONES + z] = LEV[st * ZONES + z];
    }

    return {
      ok: true,
      frames: F,
      profiles: G,
      states,
      levels,
      frameLevelSum,
      totalWeightedError: bestC,
      totalLevelSum: bestS,
      lexRank: bestRank,
      reachCounts,
      solveMs,
      tieBreak: ['weightedAbsCodeError', 'levelSum', 'lexicographicFrameZone'],
    };
  }

  // ---- 按最终档位逐像素计算实际显示码与误差 ----
  function simulate(model, levels) {
    const F = model.frames.length;
    const n = model.n;
    const total = F * n;
    const codes = new Int16Array(total);
    const pixelAbs = new Uint8Array(total);
    const pixelWeighted = new Float64Array(total);
    const frameWeighted = new Float64Array(F);
    const frameAbs = new Float64Array(F);
    const frameMaxAbs = new Uint8Array(F);

    for (let f = 0; f < F; f++) {
      const l0 = levels[f * ZONES];
      const l1 = levels[f * ZONES + 1];
      const l2 = levels[f * ZONES + 2];
      const l3 = levels[f * ZONES + 3];
      const yArr = model.frames[f].y;
      const gMap = model.profileMap;
      const wArr = model.weights;
      let fw = 0, fa = 0, fmax = 0;
      const base = f * n;
      for (let p = 0; p < n; p++) {
        const q = model.profiles[gMap[p]];
        const B = q[0] * l0 + q[1] * l1 + q[2] * l2 + q[3] * l3;
        const lo = (B + 7) >> 3;
        const y = yArr[p];
        let c;
        if (y < lo) c = lo;
        else if (y > B) c = B;
        else c = y;
        const d = c > y ? c - y : y - c;
        const w = wArr[p];
        codes[base + p] = c;
        pixelAbs[base + p] = d;
        const wd = w * d;
        pixelWeighted[base + p] = wd;
        fw += wd;
        fa += d;
        if (d > fmax) fmax = d;
      }
      frameWeighted[f] = fw;
      frameAbs[f] = fa;
      frameMaxAbs[f] = fmax;
    }
    return { codes, pixelAbs, pixelWeighted, frameWeighted, frameAbs, frameMaxAbs };
  }

  // ---- 单像素贡献明细（点击像素检查器） ----
  function pixelDetail(model, f, p, levels) {
    const g = model.profileMap[p];
    const q = model.profiles[g];
    const L = [0, 1, 2, 3].map((z) => levels[f * ZONES + z]);
    const terms = q.map((qz, z) => qz * L[z]);
    const B = terms.reduce((a, b) => a + b, 0);
    const lo = (B + 7) >> 3;
    const y = model.frames[f].y[p];
    let c;
    if (y < lo) c = lo;
    else if (y > B) c = B;
    else c = y;
    const abs = Math.abs(c - y);
    const w = model.weights[p];
    const x = p % model.width;
    const yc = (p - x) / model.width;
    return {
      frame: f, pixel: p, x, y: yc, group: g, profile: q.slice(),
      levels: L, terms, B, floor: lo, target: y, code: c,
      signedDiff: c - y, absDiff: abs, weight: w, weightedError: w * abs,
    };
  }

  return {
    ZONES, LEVEL_MIN, LEVEL_MAX, STATE_COUNT,
    LEV, LEVEL_SUM, PRED, NEIGH_MASK,
    normalizeRaw, allowedMask, reachability, solve, simulate, pixelDetail,
  };
});
