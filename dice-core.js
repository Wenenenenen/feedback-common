/*
 * 骰池结算核心：精确联合分布（BigInt 分数，无第三方依赖）
 *
 * 结算规则：
 *  - 按骰序结算；首掷见重投标且公用券有剩余 → 扣一张券，采用唯一一次重投结果（不再重投）；
 *  - 最终面带加掷标 → 从本骰再抽一面，只加点数，忽略其标记（不触发重投/加掷/徽记）；
 *  - 每颗骰先合计点数，再取点数最高的 keep 颗，同分优先编号靠前的骰；
 *  - 徽记只计入选骰最终面的标记。
 *
 * 重投券为全场共用，按骰序消耗（不是平均分摊到各骰）。
 *
 * 浏览器：window.DiceCore；Node：module.exports。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DiceCore = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // ---------- 精确分数（[分子, 分母]，BigInt，约分且分母为正） ----------
  function gcd(a, b) {
    a = a < 0n ? -a : a;
    b = b < 0n ? -b : b;
    while (b > 0n) { const t = a % b; a = b; b = t; }
    return a;
  }

  function frac(n, d) {
    n = BigInt(n); d = BigInt(d);
    if (d === 0n) throw new Error('分母为 0');
    if (d < 0n) { n = -n; d = -d; }
    if (n === 0n) return [0n, 1n];
    const g = gcd(n, d);
    return [n / g, d / g];
  }

  const fmul = (a, b) => frac(a[0] * b[0], a[1] * b[1]);
  const fadd = (a, b) => {
    if (a[0] === 0n) return b;
    if (b[0] === 0n) return a;
    return frac(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
  };

  function fracToString(f) {
    return f[1] === 1n ? f[0].toString() : f[0].toString() + '/' + f[1].toString();
  }

  // 任意大分数的十进制展开（长除法，避免 Number 溢出）
  function fracToDecimal(f, digits) {
    if (digits === undefined) digits = 6;
    let n = f[0]; const d = f[1];
    const neg = n < 0n;
    if (neg) n = -n;
    let out = (n / d).toString();
    let r = n % d;
    if (r !== 0n && digits > 0) {
      out += '.';
      for (let i = 0; i < digits; i++) {
        r *= 10n;
        out += (r / d).toString();
        r %= d;
        if (r === 0n) break;
      }
    }
    return (neg ? '-' : '') + out;
  }

  function fracToPercent(f, digits) {
    if (digits === undefined) digits = 2;
    return fracToDecimal(frac(f[0] * 100n, f[1]), digits) + '%';
  }

  // ---------- 配置校验 ----------
  function validateConfig(cfg) {
    const errs = [];
    if (!cfg || typeof cfg !== 'object') return ['配置不是 JSON 对象'];
    const dice = cfg.dice;
    if (!Array.isArray(dice) || dice.length < 1) {
      errs.push('dice 至少需要 1 颗骰子');
    } else if (dice.length > 16) {
      errs.push('骰子数量不能超过 16 颗（当前 ' + dice.length + '）');
    } else {
      dice.forEach((die, i) => {
        if (!Array.isArray(die) || die.length < 1 || die.length > 6) {
          errs.push('第 ' + (i + 1) + ' 颗骰子的面数须为 1~6');
          return;
        }
        die.forEach((f, j) => {
          const where = '第 ' + (i + 1) + ' 骰第 ' + (j + 1) + ' 面';
          if (!f || typeof f !== 'object') { errs.push(where + '不是对象'); return; }
          if (!Number.isInteger(f.p) || f.p < 0 || f.p > 5) errs.push(where + '：p 须为 0~5 整数');
          if (!Number.isInteger(f.w) || f.w < 1 || f.w > 1000000000) errs.push(where + '：w 须为 1~1000000000 整数');
        });
      });
    }
    if (!Number.isInteger(cfg.credits) || cfg.credits < 0 || cfg.credits > 3) {
      errs.push('credits（公用重投券）须为 0~3 整数');
    }
    if (!Number.isInteger(cfg.keep) || cfg.keep < 1 || cfg.keep > 3) {
      errs.push('keep（保留颗数）须为 1~3 整数');
    } else if (Array.isArray(dice) && dice.length >= 1 && cfg.keep > dice.length) {
      errs.push('keep 不能大于骰子数量');
    }
    const th = cfg.threshold || {};
    if (!Number.isInteger(th.points) || th.points < 0) errs.push('threshold.points 须为非负整数');
    if (!Number.isInteger(th.badges) || th.badges < 0) errs.push('threshold.badges 须为非负整数');
    return errs;
  }

  // ---------- 单骰结算分布 ----------
  // 返回 { withTicket, noTicket }，元素 { points, badge, used, prob }
  // used=1 表示该分支消耗了一张重投券（仅当有券且首掷见重投标时发生）
  function dieOutcomes(faces) {
    const W = faces.reduce((s, f) => s + BigInt(f.w), 0n);
    const withTicket = new Map();
    const noTicket = new Map();

    const push = (map, points, badge, used, prob) => {
      const key = points + '|' + (badge ? 1 : 0) + '|' + used;
      const cur = map.get(key);
      if (cur) cur.prob = fadd(cur.prob, prob);
      else map.set(key, { points, badge, used, prob });
    };

    // 最终面确定后：若带加掷标，从本骰再抽一面，只加点数、忽略其标记
    const expand = (map, face, prob, used) => {
      if (face.bonus) {
        for (const h of faces) {
          push(map, face.p + h.p, !!face.badge, used, fmul(prob, frac(h.w, W)));
        }
      } else {
        push(map, face.p, !!face.badge, used, prob);
      }
    };

    for (const f of faces) {
      const pf = frac(f.w, W);
      if (f.reroll) {
        expand(noTicket, f, pf, 0); // 无券：保留首掷结果
        for (const g of faces) {    // 有券：扣一张，采用唯一一次重投结果
          expand(withTicket, g, fmul(pf, frac(g.w, W)), 1);
        }
      } else {
        expand(noTicket, f, pf, 0);
        expand(withTicket, f, pf, 0);
      }
    }
    return { withTicket: [...withTicket.values()], noTicket: [...noTicket.values()] };
  }

  // ---------- 全池精确枚举 ----------
  const MAX_STATES = 2000000; // 状态数保险丝，防止失控输入耗尽内存

  function computeJoint(cfg) {
    const errs = validateConfig(cfg);
    if (errs.length) throw new Error(errs.join('；'));

    const dice = cfg.dice;
    const keep = cfg.keep;
    const dieOpts = dice.map(dieOutcomes);

    // 状态：{ tickets, vec: [[points, badge]...], prob }，按 (剩余券, 已结算向量) 合并
    let states = new Map();
    states.set(cfg.credits + '|', { tickets: cfg.credits, vec: [], prob: [1n, 1n] });

    for (let i = 0; i < dice.length; i++) {
      const opts = dieOpts[i];
      const next = new Map();
      for (const st of states.values()) {
        const outcomes = st.tickets > 0 ? opts.withTicket : opts.noTicket;
        for (const o of outcomes) {
          const nt = st.tickets - o.used;
          const vec = st.vec.concat([[o.points, o.badge]]);
          const key = nt + '|' + vec.map(v => v[0] + (v[1] ? 'b' : '')).join(',');
          const prob = fmul(st.prob, o.prob);
          const cur = next.get(key);
          if (cur) cur.prob = fadd(cur.prob, prob);
          else next.set(key, { tickets: nt, vec, prob });
        }
      }
      if (next.size > MAX_STATES) {
        throw new Error('精确枚举状态数超过上限 ' + MAX_STATES + '（结算到第 ' + (i + 1) + ' 颗骰时已达 ' + next.size + '），请减少骰数或面数');
      }
      states = next;
    }

    // 末态：按 (-点数, 编号) 取前 keep 颗，汇总 (总点数, 徽记数)
    const jointMap = new Map();
    const marginals = dice.map(() => new Map()); // 每骰边缘分布，便于核对
    for (const st of states.values()) {
      const order = st.vec.map((_, i) => i)
        .sort((a, b) => (st.vec[b][0] - st.vec[a][0]) || (a - b));
      let P = 0, Bd = 0;
      for (let k = 0; k < keep; k++) {
        const v = st.vec[order[k]];
        P += v[0];
        if (v[1]) Bd++;
      }
      const jk = P + '|' + Bd;
      jointMap.set(jk, jointMap.has(jk) ? fadd(jointMap.get(jk), st.prob) : st.prob);
      st.vec.forEach((v, i) => {
        const mk = v[0] + '|' + (v[1] ? 1 : 0);
        const m = marginals[i];
        m.set(mk, m.has(mk) ? fadd(m.get(mk), st.prob) : st.prob);
      });
    }

    const joint = [...jointMap.entries()]
      .map(([k, prob]) => {
        const [p, b] = k.split('|');
        return { points: +p, badges: +b, prob };
      })
      .sort((x, y) => (x.points - y.points) || (x.badges - y.badges));

    const pm = new Map(), bm = new Map();
    for (const r of joint) {
      pm.set(r.points, pm.has(r.points) ? fadd(pm.get(r.points), r.prob) : r.prob);
      bm.set(r.badges, bm.has(r.badges) ? fadd(bm.get(r.badges), r.prob) : r.prob);
    }
    const pointsMarginal = [...pm.entries()].map(([points, prob]) => ({ points, prob }))
      .sort((a, b) => a.points - b.points);
    const badgesMarginal = [...bm.entries()].map(([badges, prob]) => ({ badges, prob }))
      .sort((a, b) => a.badges - b.badges);

    const tp = cfg.threshold.points, tb = cfg.threshold.badges;
    let both = [0n, 1n], pointsOnly = [0n, 1n], badgesOnly = [0n, 1n];
    for (const r of joint) {
      const okP = r.points >= tp, okB = r.badges >= tb;
      if (okP && okB) both = fadd(both, r.prob);
      if (okP) pointsOnly = fadd(pointsOnly, r.prob);
      if (okB) badgesOnly = fadd(badgesOnly, r.prob);
    }

    return {
      joint,
      marginals: marginals.map(m => [...m.entries()]
        .map(([k, prob]) => {
          const [p, b] = k.split('|');
          return { points: +p, badge: b === '1', prob };
        })
        .sort((x, y) => (x.points - y.points) || (x.badge - y.badge))),
      pointsMarginal,
      badgesMarginal,
      thresholds: { points: tp, badges: tb, both, pointsOnly, badgesOnly },
      stateCount: states.size
    };
  }

  return {
    frac, fadd, fmul,
    fracToString, fracToDecimal, fracToPercent,
    validateConfig, dieOutcomes, computeJoint,
    MAX_STATES
  };
});
