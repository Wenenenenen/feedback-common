/*
 * geometry.js — 净画幅 / SAR / 直角旋转 / contain·cover 监看 / 角标回写核心
 *
 * 坐标约定（见 samples 附带 约定.txt）：
 *   - 源母版坐标为像素边坐标，左上 (0,0)，x 右 y 下；矩形 = [左,上,右,下]，左闭右开。
 *   - 净画幅 clean 是源图内的分数矩形；以其左上为局部原点。
 *   - 先在源横轴乘 sar（A 空间），再按顺时针 theta∈{0,90,180,270} 旋转，
 *     转后外接框左上归零（P 空间）。
 *   - 监看框 M = [0,0,Mw,Mh]；contain 取两轴倍率较小者、cover 取较大者，
 *     两轴居中（偏移可为负），缩放/偏移全程 Rat 分数。
 *   - 实际显示内容 D = 变换并落位后的净画幅 ∩ 监看框。
 *   - 监看角标框 B（M 坐标）先与 D 求交 I，再经逆仿射回算到源图，
 *     四边各自向内收至偶数整数；收完无面积 → 空框（导出 null）。
 *
 * 纯逻辑、无 DOM 依赖，浏览器与 Node 共用。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./rat.js'));
  } else {
    global.Geometry = factory(global.Rat);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Rat) {
  'use strict';

  const R = Rat.Rat;

  // -------------------------------------------------------------------------
  // 矩形（元素为 Rat，顺序 [l,t,r,b]）
  // -------------------------------------------------------------------------

  /** 把 [v0,v1,v2,v3]（字符串/数字/Rat 混合）解析成 Rat 矩形。 */
  function parseRect(v) {
    if (!Array.isArray(v) || v.length !== 4) throw new Error('矩形必须是 4 元组');
    return v.map((x) => (x instanceof Object && x.n !== undefined && x.d !== undefined ? x : R(x)));
  }

  /** 按边排序，保证 l≤r、t≤b（防御输入反向）。 */
  function orderRect(rect) {
    const [a, b, c, d] = rect;
    return [Rat.min(a, c), Rat.min(b, d), Rat.max(a, c), Rat.max(b, d)];
  }

  function rectArea(rect) {
    return Rat.mul(Rat.sub(rect[2], rect[0]), Rat.sub(rect[3], rect[1]));
  }

  /** 两矩形求交；无正面积返回 null。 */
  function intersectRect(a, b) {
    const l = Rat.max(a[0], b[0]);
    const t = Rat.max(a[1], b[1]);
    const r = Rat.min(a[2], b[2]);
    const bb = Rat.min(a[3], b[3]);
    if (Rat.lte(r, l) || Rat.lte(bb, t)) return null;
    return [l, t, r, bb];
  }

  function asRat(x) { return x && typeof x === 'object' && 'n' in x && 'd' in x ? x : R(x); }

  function mapPoint(m, x, y) {
    x = asRat(x); y = asRat(y);
    return [
      Rat.add(Rat.add(Rat.mul(m.A, x), Rat.mul(m.B, y)), m.E),
      Rat.add(Rat.add(Rat.mul(m.C, x), Rat.mul(m.D, y)), m.F),
    ];
  }

  /** 仿射映射矩形：映射四角后取外接（90° 旋转会交换轴，故必须取四角极值）。 */
  function mapRect(m, rect) {
    const [l, t, r, b] = rect;
    const corners = [[l, t], [r, t], [r, b], [l, b]];
    const pts = corners.map(([x, y]) => mapPoint(m, x, y));
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const minAll = (arr) => arr.reduce((acc, v) => Rat.min(acc, v), arr[0]);
    const maxAll = (arr) => arr.reduce((acc, v) => Rat.max(acc, v), arr[0]);
    return [minAll(xs), minAll(ys), maxAll(xs), maxAll(ys)];
  }

  // 仿射 m: (X,Y) = (A*x + B*y + E, C*x + D*y + F)
  function affine(A, B, E, C, D, F) {
    return { A: R(A), B: R(B), E: R(E), C: R(C), D: R(D), F: R(F) };
  }

  /** compose(g, f) = g ∘ f（先 f 后 g）。 */
  function compose(g, f) {
    return {
      A: Rat.add(Rat.mul(g.A, f.A), Rat.mul(g.B, f.C)),
      B: Rat.add(Rat.mul(g.A, f.B), Rat.mul(g.B, f.D)),
      E: Rat.add(Rat.add(Rat.mul(g.A, f.E), Rat.mul(g.B, f.F)), g.E),
      C: Rat.add(Rat.mul(g.C, f.A), Rat.mul(g.D, f.C)),
      D: Rat.add(Rat.mul(g.C, f.B), Rat.mul(g.D, f.D)),
      F: Rat.add(Rat.add(Rat.mul(g.C, f.E), Rat.mul(g.D, f.F)), g.F),
    };
  }

  /** 二维仿射求逆（精确分数）。 */
  function invertAffine(m) {
    const det = Rat.sub(Rat.mul(m.A, m.D), Rat.mul(m.B, m.C));
    if (Rat.eq(det, R(0))) throw new Error('仿射不可逆');
    return {
      A: Rat.div(m.D, det),
      B: Rat.neg(Rat.div(m.B, det)),
      E: Rat.div(Rat.sub(Rat.mul(m.B, m.F), Rat.mul(m.D, m.E)), det),
      C: Rat.neg(Rat.div(m.C, det)),
      D: Rat.div(m.A, det),
      F: Rat.div(Rat.sub(Rat.mul(m.C, m.E), Rat.mul(m.A, m.F)), det),
    };
  }

  // -------------------------------------------------------------------------
  // 管线构建
  // -------------------------------------------------------------------------

  /**
   * @param {object} cfg delivery.json 同构：
   *   clean:[l,t,r,b] p/q 字符串|数, sar:p/q, rotation:0|90|180|270,
   *   monitor:[w,h], fit:'contain'|'cover'
   */
  function buildPipeline(cfg) {
    if (!cfg || typeof cfg !== 'object') throw new Error('配置缺失');
    const clean = orderRect(parseRect(cfg.clean));
    const sar = R(cfg.sar);
    const theta = Number(cfg.rotation);
    if (![0, 90, 180, 270].includes(theta)) throw new Error('rotation 必须是 0/90/180/270');
    const Mw = R(cfg.monitor[0]);
    const Mh = R(cfg.monitor[1]);
    if (Rat.lte(Mw, R(0)) || Rat.lte(Mh, R(0))) throw new Error('monitor 尺寸必须为正');
    const fit = cfg.fit === 'cover' ? 'cover' : 'contain';

    const [Lc, Tc, Rc, Bc] = clean;
    const Wc = Rat.sub(Rc, Lc); // 净画幅源宽（分数）
    const Hc = Rat.sub(Bc, Tc); // 净画幅源高

    // 阶段 1：源母版坐标 → 净画幅局部坐标（原点移到 clean 左上）
    const s2l = affine(1, 0, Rat.neg(Lc), 0, 1, Rat.neg(Tc));

    // 阶段 2：源横轴乘 SAR（宽像素校正）
    const l2a = affine(sar, 0, 0, 0, 1, 0);
    const Wa = Rat.mul(Wc, sar); // A 空间宽
    const Ha = Hc;                // A 空间高

    // 阶段 3：顺时针直角旋转 + 外接框左上归零
    let a2p, Wp, Hp;
    if (theta === 0) {
      a2p = affine(1, 0, 0, 0, 1, 0);
      Wp = Wa; Hp = Ha;
    } else if (theta === 90) {
      // (p,q) = (Ha - b, a)
      a2p = affine(0, -1, Ha, 1, 0, 0);
      Wp = Ha; Hp = Wa;
    } else if (theta === 180) {
      // (p,q) = (Wa - a, Ha - b)
      a2p = affine(-1, 0, Wa, 0, -1, Ha);
      Wp = Wa; Hp = Ha;
    } else { // 270
      // (p,q) = (b, Wa - a)
      a2p = affine(0, 1, 0, -1, 0, Wa);
      Wp = Ha; Hp = Wa;
    }

    // 阶段 4：contain/cover 等比缩放 + 两轴居中
    const ratioW = Rat.div(Mw, Wp);
    const ratioH = Rat.div(Mh, Hp);
    const k = fit === 'contain' ? Rat.min(ratioW, ratioH) : Rat.max(ratioW, ratioH);
    const sw = Rat.mul(Wp, k);
    const sh = Rat.mul(Hp, k);
    const ox = Rat.div(Rat.sub(Mw, sw), R(2));
    const oy = Rat.div(Rat.sub(Mh, sh), R(2));
    const p2m = affine(k, 0, ox, 0, k, oy);

    const s2m = compose(p2m, compose(a2p, compose(l2a, s2l)));
    const m2s = invertAffine(s2m);

    const monitorRect = [R(0), R(0), Mw, Mh];
    const fittedCleanM = mapRect(s2m, clean);          // 落位后的净画幅（M 坐标）
    const displayedM = intersectRect(fittedCleanM, monitorRect); // 实际显示内容

    return {
      cfg, fit, theta, sar,
      clean, Lc, Tc, Rc, Bc, Wc, Hc,
      Mw, Mh, Wa, Ha, Wp, Hp,
      k, sw, sh, ox, oy,
      s2l, l2a, a2p, p2m, s2m, m2s,
      monitorRect, fittedCleanM, displayedM,
    };
  }

  // -------------------------------------------------------------------------
  // 偶数内收
  // -------------------------------------------------------------------------

  /** 四边各向内收至偶数整数边界；返回 BigInt 边界与是否仍有正面积。 */
  function evenInset(src) {
    const l = Rat.evenCeilBig(src[0]); // 左边向内（+x）→ ≥l 的最小偶数
    const t = Rat.evenCeilBig(src[1]); // 上边向内（+y）
    const r = Rat.evenFloorBig(src[2]); // 右边向内（−x）→ ≤r 的最大偶数
    const b = Rat.evenFloorBig(src[3]); // 下边向内（−y）
    return { l, t, r, b, valid: l < r && t < b };
  }

  // -------------------------------------------------------------------------
  // 单个角标 / 全部角标
  // -------------------------------------------------------------------------

  /**
   * @param pipe buildPipeline 结果
   * @param mark { id, box:[左,上,右,下]（监看 M 坐标，分数可解析） }
   */
  function computeMark(pipe, mark) {
    const id = mark.id;
    const boxM = orderRect(parseRect(mark.box));
    const base = {
      id, boxM,
      intersectionM: null,
      sourceRaw: null,   // 回算得到的分数源矩形
      snappedBig: null,  // 偶数内收后的 BigInt 四边
      exportRect: null,  // 最终导出的数字偶数半开矩形 [l,t,r,b]
      empty: false,
      reason: null,      // 'no-intersection' | 'even-collapse'
    };

    const I = intersectRect(boxM, pipe.displayedM);
    if (!I) {
      base.empty = true;
      base.reason = 'no-intersection';
      return base;
    }
    base.intersectionM = I;

    const raw = mapRect(pipe.m2s, I);
    base.sourceRaw = raw;

    const sn = evenInset(raw);
    base.snappedBig = sn;
    if (!sn.valid) {
      base.empty = true;
      base.reason = 'even-collapse';
      return base;
    }
    base.exportRect = [Number(sn.l), Number(sn.t), Number(sn.r), Number(sn.b)];
    return base;
  }

  function computeAll(pipe, marks) {
    return (marks || []).map((m) => computeMark(pipe, m));
  }

  /** 导出映射：{ 角标编号: 源半开偶数矩形 | null }，按编号升序。 */
  function exportMap(results) {
    const sorted = results.slice().sort((a, b) => {
      const na = Number(a.id), nb = Number(b.id);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
    const out = {};
    for (const r of sorted) {
      out[String(r.id)] = r.exportRect ? r.exportRect.slice() : null;
    }
    return out;
  }

  /** 给 Canvas setTransform 用的 Number 系数（顺序已换算为 (a,b,c,d,e,f)）。 */
  function canvasTransform(pipe, which) {
    const m = which === 'm2s' ? pipe.m2s : pipe.s2m;
    return [Rat.toNumber(m.A), Rat.toNumber(m.C), Rat.toNumber(m.B),
            Rat.toNumber(m.D), Rat.toNumber(m.E), Rat.toNumber(m.F)];
  }

  const Geometry = {
    Rat,
    parseRect, orderRect, rectArea, intersectRect, mapPoint, mapRect,
    affine, compose, invertAffine,
    buildPipeline, evenInset, computeMark, computeAll, exportMap,
    canvasTransform,
  };

  return Geometry;
});
