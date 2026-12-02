/*
 * 节庆关卡同拍校验核心引擎
 * 浏览器（window.FestEngine）与 Node（module.exports）通用。
 *
 * 约定：
 *  - 拍号、相位、区间端点一律 BigInt，外部以十进制字符串输入，范围 ±10^50。
 *  - 机关在拍 t 可用 ⟺ (t - phase) mod period（非负余数）∈ open。
 *  - 同拍 = 所有机关可用 且 不在任何停用区间（左闭右开，先取并集）。
 *  - 合并按文件顺序做 CRT 合并，第 k 步余数集合是前 k 个机关周期
 *    最小公倍数 L_k 下的已去重余数；任一步超过 CAP 即报错并指名机关。
 *  - 计数用整周期前缀公式 O(log|R|)，定位用计数二分，绝不逐拍扫描。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FestEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CAP = 20000;            // 任一步不同共用余数上限
  const MAX_DEVICES = 20;
  const MAX_OPEN = 64;
  const MAX_BLACKOUTS = 4000;
  const MIN_PERIOD = 2n;
  const MAX_PERIOD = 4096n;
  const ABS_LIMIT = 10n ** 50n; // 拍号/相位/端点绝对值上限

  // ---------- 基础运算 ----------

  // 解析十进制整数（字符串或整数 number），其它形式一律拒绝
  function parseDec(v, name) {
    if (typeof v === 'number') {
      if (!Number.isInteger(v)) throw new Error(name + ' 必须是整数，得到：' + v);
      v = String(v);
    }
    if (typeof v !== 'string') throw new Error(name + ' 必须是十进制字符串');
    const s = v.trim();
    if (!/^-?\d+$/.test(s)) throw new Error(name + ' 不是合法十进制整数：' + JSON.stringify(v));
    return BigInt(s);
  }

  function parseDecBounded(v, name) {
    const b = parseDec(v, name);
    if (b > ABS_LIMIT || b < -ABS_LIMIT) throw new Error(name + ' 超出 ±10^50 范围：' + b);
    return b;
  }

  // 数学向下取整除法（b > 0）
  function floorDiv(a, b) {
    const q = a / b;
    return (a % b !== 0n && a < 0n) ? q - 1n : q;
  }

  // 非负余数
  function modPos(a, m) {
    const r = a % m;
    return r < 0n ? r + m : r;
  }

  function gcd(a, b) {
    if (a < 0n) a = -a;
    if (b < 0n) b = -b;
    while (b !== 0n) { const t = a % b; a = b; b = t; }
    return a;
  }

  // 模逆，要求 gcd(a, m) = 1 且 m > 1
  function modInv(a, m) {
    let r0 = modPos(a, m), r1 = m;
    let s0 = 1n, s1 = 0n;
    while (r1 !== 0n) {
      const q = r0 / r1;
      const r2 = r0 - q * r1; r0 = r1; r1 = r2;
      const s2 = s0 - q * s1; s0 = s1; s1 = s2;
    }
    return modPos(s0, m);
  }

  // 有序 BigInt 数组中第一个 >= v 的下标
  function lowerBound(arr, v) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] < v) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function cmpBig(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

  // ---------- 配置校验 ----------

  function parseInterval(iv, name) {
    if (!Array.isArray(iv) || iv.length !== 2) {
      throw new Error(name + ' 必须是 [起点, 终点] 二元数组');
    }
    const s = parseDecBounded(iv[0], name + ' 起点');
    const e = parseDecBounded(iv[1], name + ' 终点');
    if (s >= e) throw new Error(name + ' 需满足 起点 < 终点（左闭右开），当前 [' + s + ', ' + e + ')');
    return [s, e];
  }

  /*
   * 校验并规范化配置，非法时抛 Error（中文描述）。
   * 输入格式（与 samples/festival-phases.json 一致）：
   *   { devices: [{id, period, phase, open:[...], blackouts?:[[s,e],...]}],
   *     blackouts: [[s,e],...], window: [a,b], rank: "0" }
   */
  function validateConfig(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('配置必须是对象');
    const devsRaw = raw.devices == null ? [] : raw.devices;
    if (!Array.isArray(devsRaw)) throw new Error('devices 必须是数组');
    if (devsRaw.length > MAX_DEVICES) {
      throw new Error('机关数量 ' + devsRaw.length + ' 超过上限 ' + MAX_DEVICES);
    }
    const devices = devsRaw.map(function (d, i) {
      const label = '机关#' + (i + 1) + '「' + (d && d.id != null ? d.id : '未命名') + '」';
      if (!d || typeof d !== 'object') throw new Error(label + ' 必须是对象');
      const period = parseDec(d.period, label + ' 的 period');
      if (period < MIN_PERIOD || period > MAX_PERIOD) {
        throw new Error(label + ' 的周期须在 ' + MIN_PERIOD + '~' + MAX_PERIOD + ' 之间，得到 ' + period);
      }
      const phase = parseDecBounded(d.phase == null ? '0' : d.phase, label + ' 的 phase');
      if (!Array.isArray(d.open)) throw new Error(label + ' 的 open 必须是数组');
      const seen = new Set();
      const open = [];
      d.open.forEach(function (u, j) {
        const r = parseDec(u, label + ' 的第 ' + (j + 1) + ' 个可用余数');
        if (r < 0n || r >= period) {
          throw new Error(label + ' 的可用余数 ' + r + ' 不在 [0, ' + period + ') 内');
        }
        const key = r.toString();
        if (!seen.has(key)) { seen.add(key); open.push(r); } // 重复余数按集合去重
      });
      if (open.length > MAX_OPEN) {
        throw new Error(label + ' 的可用余数去重后 ' + open.length + ' 个，超过上限 ' + MAX_OPEN);
      }
      open.sort(cmpBig);
      const bl = (d.blackouts == null ? [] : d.blackouts).map(function (iv, j) {
        return parseInterval(iv, label + ' 的第 ' + (j + 1) + ' 段停用区间');
      });
      return { id: String(d.id == null ? '#' + (i + 1) : d.id), period: period, phase: phase, open: open, blackouts: bl };
    });

    const blackouts = (raw.blackouts == null ? [] : raw.blackouts).map(function (iv, i) {
      return parseInterval(iv, '全局停用区间#' + (i + 1));
    });
    let totalBL = blackouts.length;
    devices.forEach(function (d) { totalBL += d.blackouts.length; });
    if (totalBL > MAX_BLACKOUTS) {
      throw new Error('停用区间总数 ' + totalBL + ' 超过上限 ' + MAX_BLACKOUTS);
    }

    let window = null;
    if (raw.window != null) {
      window = parseInterval(raw.window, '查询窗口');
    }
    const rank = raw.rank == null ? null : parseDecBounded(raw.rank, 'rank');
    return { devices: devices, blackouts: blackouts, window: window, rank: rank };
  }

  // ---------- 建模（合并 + 停用并集） ----------

  /*
   * 按文件顺序 CRT 合并。任一步去重余数超过 CAP 时抛出 err，
   * err.overflow = {index, id, count} 指名机关，err.steps 为已完成的步骤。
   * 调用方应保留上次有效模型，不用本次的非法方案。
   */
  function buildModel(config) {
    const steps = [];
    let L = 1n;       // 已合并机关周期的最小公倍数
    let R = [0n];     // mod L 下的已去重共用余数（升序）

    for (let i = 0; i < config.devices.length; i++) {
      const d = config.devices[i];
      // 绝对余数：t ≡ phase + u (mod period)
      const absMap = new Set();
      const abs = [];
      for (const u of d.open) {
        const a = modPos(d.phase + u, d.period);
        const k = a.toString();
        if (!absMap.has(k)) { absMap.add(k); abs.push(a); }
      }
      const m = d.period;
      const g = gcd(L, m);
      // 按 mod g 分组，兼容的 (r, a) 才有一解
      const groups = new Map();
      for (const a of abs) {
        const key = (a % g).toString();
        let arr = groups.get(key);
        if (!arr) groups.set(key, arr = []);
        arr.push(a);
      }
      // 先计数：不同 (r,a) 给出的解 mod lcm 两两不同，计数即去重后数量
      let total = 0;
      for (const r of R) {
        const arr = groups.get((r % g).toString());
        if (arr) total += arr.length;
      }
      if (total > CAP) {
        const err = new Error(
          '合并第 ' + (i + 1) + ' 步（机关「' + d.id + '」）后不同共用余数达 ' + total +
          '，超过上限 ' + CAP + '；本次方案被拒绝，保留上次有效结果'
        );
        err.overflow = { index: i, id: d.id, count: total };
        err.steps = steps;
        throw err;
      }
      const m1 = m / g;
      const L1 = L / g;
      const newL = L * m1; // = lcm(L, m)
      let out;
      if (total === 0) {
        out = [];
      } else {
        const inv = m1 === 1n ? 0n : modInv(L1 % m1, m1);
        out = new Array(total);
        let p = 0;
        for (const r of R) {
          const arr = groups.get((r % g).toString());
          if (!arr) continue;
          for (const a of arr) {
            // t = r + L*k，要求 t ≡ a (mod m) ⟺ L1*k ≡ (a-r)/g (mod m1)
            const k = m1 === 1n ? 0n : modPos(((a - r) / g) * inv, m1);
            out[p++] = r + L * k;
          }
        }
        out.sort(cmpBig);
      }
      L = newL;
      R = out;
      steps.push({ index: i, id: d.id, period: m, L: L, count: R.length });
    }

    // 停用区间：全局 + 各机关，先取并集（左闭右开）
    const all = [];
    for (const iv of config.blackouts) all.push([iv[0], iv[1]]);
    for (const d of config.devices) for (const iv of d.blackouts) all.push([iv[0], iv[1]]);
    all.sort(function (x, y) { return cmpBig(x[0], y[0]) || cmpBig(x[1], y[1]); });
    const intervals = [];
    for (const iv of all) {
      const last = intervals[intervals.length - 1];
      if (last && iv[0] <= last[1]) {
        if (iv[1] > last[1]) last[1] = iv[1];
      } else {
        intervals.push([iv[0], iv[1]]);
      }
    }

    const nR = BigInt(R.length);

    // [0, n) 内周期命中数的代数前缀（n<0 时为负），O(log|R|)
    function G(n) {
      const q = floorDiv(n, L);
      const s = n - q * L; // 0 <= s < L
      return q * nR + BigInt(lowerBound(R, s));
    }

    // [x, y) 内周期命中数（未扣停用）
    function countPeriodic(x, y) {
      if (x >= y) return 0n;
      return G(y) - G(x);
    }

    // 停用并集的起点/终点数组，以及每段内周期命中数的前缀和，
    // 使任意窗口计数只涉及 O(log) 次运算（端点处两段部分重叠单独算）
    const ivS = intervals.map(function (iv) { return iv[0]; });
    const ivE = intervals.map(function (iv) { return iv[1]; });
    const ivPS = new Array(intervals.length + 1);
    ivPS[0] = 0n;
    for (let i = 0; i < intervals.length; i++) {
      ivPS[i + 1] = ivPS[i] + countPeriodic(ivS[i], ivE[i]);
    }

    // t 是否落在停用并集内
    function blackedOut(t) {
      let lo = 0, hi = intervals.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (intervals[mid][0] <= t) lo = mid + 1; else hi = mid;
      }
      if (lo === 0) return false;
      return t < intervals[lo - 1][1];
    }

    // [x, y) 内同拍数 = 周期命中 − 停用并集落在窗内的周期命中
    function countSync(x, y) {
      if (x >= y) return 0n;
      let total = countPeriodic(x, y);
      if (total === 0n || intervals.length === 0) return total;
      // 完全落在 [x,y) 内的停用段：jA..jB，用前缀和一次扣除
      const jA = lowerBound(ivS, x);          // 第一段 s >= x
      let hi = 0, lo = 0;
      // jB = 最后一段 e <= y → 第一个 e > y 的下标减 1
      lo = 0; hi = intervals.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ivE[mid] <= y) lo = mid + 1; else hi = mid;
      }
      const jB = lo - 1;
      if (jA <= jB) total -= ivPS[jB + 1] - ivPS[jA];
      // 左边缘部分重叠段（s < x < e）
      const li = jA - 1;
      // 右边缘部分重叠段（s < y < e）
      const ri = jB + 1;
      if (li >= 0 && ivE[li] > x) {
        if (li === ri) {
          total -= countPeriodic(x, y); // 同一段覆盖整个窗口，只扣一次
          return total;
        }
        total -= countPeriodic(x, ivE[li] < y ? ivE[li] : y);
      }
      if (ri < intervals.length && ivS[ri] < y) {
        total -= countPeriodic(ivS[ri] > x ? ivS[ri] : x, y);
      }
      return total;
    }

    // t 是否为同拍
    function isSync(t) {
      if (R.length === 0) return false;
      const idx = lowerBound(R, modPos(t, L));
      if (idx >= R.length || R[idx] !== modPos(t, L)) return false;
      return !blackedOut(t);
    }

    /*
     * 从 0 起定位第 rank 次同拍：
     *  rank >= 0：>=0 的第 rank 个（0 起计）同拍；
     *  rank < 0 ：<0 方向倒数第 -rank 个同拍。
     * 用 countSync 二分，不逐拍扫描；无同拍（可用集为空）返回 null。
     */
    function kth(rank) {
      if (R.length === 0) return null;
      if (rank >= 0n) {
        const need = rank + 1n;
        let hi = 1n;
        while (countSync(0n, hi + 1n) < need) hi *= 2n;
        let lo = 0n;
        while (lo < hi) {
          const mid = (lo + hi) >> 1n;
          if (countSync(0n, mid + 1n) >= need) hi = mid; else lo = mid + 1n;
        }
        return lo;
      }
      const k = -rank;
      let lo = -1n;
      while (countSync(lo, 0n) < k) lo *= 2n;
      let hi = 0n; // countSync(hi, 0) < k 恒成立
      while (hi - lo > 1n) {
        const mid = (lo + hi) >> 1n;
        if (countSync(mid, 0n) >= k) lo = mid; else hi = mid;
      }
      return lo;
    }

    // >= x 的第一个同拍
    function firstHitGE(x) {
      if (R.length === 0) return null;
      let d = 1n;
      while (countSync(x, x + d) < 1n) d *= 2n;
      let lo = x, hi = x + d - 1n;
      while (lo < hi) {
        const mid = (lo + hi) >> 1n;
        if (countSync(x, mid + 1n) >= 1n) hi = mid; else lo = mid + 1n;
      }
      return lo;
    }

    // 枚举 [x, y) 内同拍，按周期块平移余数表，最多 cap 条
    function enumHits(x, y, cap) {
      const hits = [];
      if (x >= y || R.length === 0) return { hits: hits, truncated: false };
      let q = floorDiv(x, L);
      for (;;) {
        const base = q * L;
        if (base >= y) break;
        for (const r of R) {
          const t = base + r;
          if (t < x) continue;
          if (t >= y) break;
          if (!blackedOut(t)) {
            hits.push(t);
            if (hits.length >= cap) return { hits: hits, truncated: true };
          }
        }
        q += 1n;
      }
      return { hits: hits, truncated: false };
    }

    // 拍 t 各机关的局部余数 (t - phase) mod period
    function localResidues(t) {
      return config.devices.map(function (d) {
        return { id: d.id, residue: modPos(t - d.phase, d.period) };
      });
    }

    return {
      devices: config.devices,
      L: L,
      R: R,
      intervals: intervals,
      steps: steps,
      countPeriodic: countPeriodic,
      countSync: countSync,
      isSync: isSync,
      blackedOut: blackedOut,
      kth: kth,
      firstHitGE: firstHitGE,
      enumHits: enumHits,
      localResidues: localResidues
    };
  }

  return {
    CAP: CAP,
    MAX_DEVICES: MAX_DEVICES,
    MAX_OPEN: MAX_OPEN,
    MAX_BLACKOUTS: MAX_BLACKOUTS,
    MIN_PERIOD: MIN_PERIOD,
    MAX_PERIOD: MAX_PERIOD,
    ABS_LIMIT: ABS_LIMIT,
    parseDec: parseDec,
    parseDecBounded: parseDecBounded,
    floorDiv: floorDiv,
    modPos: modPos,
    gcd: gcd,
    validateConfig: validateConfig,
    buildModel: buildModel
  };
});
