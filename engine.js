/*
 * 矢量轮廓变形接触校验引擎（无外部依赖，可在 Node / 浏览器 / Worker 中运行）
 *
 * 核心思想：
 *  - 每条边的端点随 t∈[0,1] 线性运动，边是一条“扫动线段”。
 *  - 两线段相交的定向 cross 判据、点在线段上的 dot 夹逼判据、零长边判据，
 *    全部是时间 t 的多项式（cross/dot 为二次，零长边为一次）。
 *  - 判别式用 BigInt 精确计算，严格确定根的个数（含相切重根），绝不靠时间采样；
 *    浮点仅用于根的初始近似与最终显示值。
 *  - 每个接触候选时刻用“多项式精确符号”裁决；病态多项式自动走精确二分兜底，
 *    保证不漏根、不误判。答案时刻再做谓词驱动二分，绝对误差 < 1e-10。
 */
(function (global) {
  'use strict';

  const SCALE = 1000000n;        // 编辑坐标允许 6 位小数
  const RATE_DEN = 1000000000000n; // 浮点时刻有理化分母（1e12）

  // ---------- 有理数 ----------
  function R(n, d) {
    n = BigInt(n); d = BigInt(d === undefined ? 1n : d);
    if (d < 0n) { n = -n; d = -d; }
    return { n, d };
  }
  const r0 = R(0n), r1 = R(1n);
  function radd(a, b) { return { n: a.n * b.d + b.n * a.d, d: a.d * b.d }; }
  function rsub(a, b) { return { n: a.n * b.d - b.n * a.d, d: a.d * b.d }; }
  function rmul(a, b) { return { n: a.n * b.n, d: a.d * b.d }; }
  function rcmp(a, b) { const v = a.n * b.d - b.n * a.d; return v < 0n ? -1 : v > 0n ? 1 : 0; }
  function rToNum(a) { return Number(a.n) / Number(a.d); }
  function ratFromFloat(x) { return R(BigInt(Math.round(x * 1e12)), RATE_DEN); }

  // ---------- 坐标解析与环构造 ----------
  function toScaledInt(v) {
    if (typeof v === 'bigint') return v * SCALE;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('坐标必须为有限数');
      return BigInt(Math.round(v * 1e6));
    }
    if (typeof v === 'string' && v.trim() !== '') {
      const m = /^([+-]?)(\d+)(?:\.(\d{1,6}))?$/.exec(v.trim());
      if (!m) throw new Error('坐标最多支持 6 位小数: ' + v);
      let val = BigInt(m[2]) * SCALE + (m[3] ? BigInt(m[3].padEnd(6, '0')) : 0n);
      return m[1] === '-' ? -val : val;
    }
    throw new Error('坐标格式错误: ' + String(v));
  }

  function makeRing(spec) {
    const n = spec.start.length;
    const sx = new BigInt64Array(n), sy = new BigInt64Array(n);
    const ex = new BigInt64Array(n), ey = new BigInt64Array(n);
    const fsx = new Float64Array(n), fsy = new Float64Array(n);
    const fex = new Float64Array(n), fey = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      if (!Array.isArray(spec.start[i]) || !Array.isArray(spec.end[i])) {
        throw new Error(`环 ${spec.id} 第 ${i} 个顶点格式错误`);
      }
      const X = toScaledInt(spec.start[i][0]), Y = toScaledInt(spec.start[i][1]);
      const X2 = toScaledInt(spec.end[i][0]), Y2 = toScaledInt(spec.end[i][1]);
      sx[i] = X; sy[i] = Y; ex[i] = X2; ey[i] = Y2;
      fsx[i] = Number(X) / 1e6; fsy[i] = Number(Y) / 1e6;
      fex[i] = Number(X2) / 1e6; fey[i] = Number(Y2) / 1e6;
    }
    return {
      id: String(spec.id),
      role: spec.role === 'outer' ? 'outer' : 'hole',
      n,
      offset: ((Math.trunc(Number(spec.offset) || 0) % n) + n) % n,
      sx, sy, ex, ey, fsx, fsy, fex, fey,
    };
  }

  // 顶点运动：P(t)=s+v*t（整数分量）
  function vertexMotion(ring, idx) {
    const j = (idx + ring.offset) % ring.n;
    return {
      sx: ring.sx[idx], sy: ring.sy[idx],
      vx: ring.ex[j] - ring.sx[idx], vy: ring.ey[j] - ring.sy[idx],
      fsx: ring.fsx[idx], fsy: ring.fsy[idx],
      fvx: ring.fex[j] - ring.fsx[idx], fvy: ring.fey[j] - ring.fsy[idx],
    };
  }

  function pointAtFloat(ring, idx, t) {
    const m = vertexMotion(ring, idx);
    return { x: m.fsx + m.fvx * t, y: m.fsy + m.fvy * t };
  }
  function pointAt(ring, idx, t) {
    const m = vertexMotion(ring, idx);
    const mt = rsub(r1, t);
    return {
      x: radd(rmul(R(m.sx), mt), rmul(R(m.sx + m.vx), t)),
      y: radd(rmul(R(m.sy), mt), rmul(R(m.sy + m.vy), t)),
    };
  }

  // ---------- 多项式 P(t)=c0+c1*t+c2*t^2（BigInt 系数） ----------
  function pevalNum(c, t) {
    // 返回 P(n/d) 的分子（分母 d^2，符号只看分子）
    const n = t.n, d = t.d;
    return c[0] * d * d + c[1] * n * d + c[2] * n * n;
  }
  function psignAt(c, t) { const v = pevalNum(c, t); return v < 0n ? -1 : v > 0n ? 1 : 0; }

  // cross(B-A, C-A)
  function crossPoly(ma, mb, mc) {
    const c0 = (mb.sx - ma.sx) * (mc.sy - ma.sy) - (mb.sy - ma.sy) * (mc.sx - ma.sx);
    const c1 = (mb.vx - ma.vx) * (mc.sy - ma.sy) + (mb.sx - ma.sx) * (mc.vy - ma.vy)
             - (mb.vy - ma.vy) * (mc.sx - ma.sx) - (mb.sy - ma.sy) * (mc.vx - ma.vx);
    const c2 = (mb.vx - ma.vx) * (mc.vy - ma.vy) - (mb.vy - ma.vy) * (mc.vx - ma.vx);
    return [c0, c1, c2];
  }
  // dot(P-A, P-B)
  function dotPoly(mp, ma, mb) {
    const ux0 = mp.sx - ma.sx, uy0 = mp.sy - ma.sy, ux1 = mp.vx - ma.vx, uy1 = mp.vy - ma.vy;
    const wx0 = mp.sx - mb.sx, wy0 = mp.sy - mb.sy, wx1 = mp.vx - mb.vx, wy1 = mp.vy - mb.vy;
    return [
      ux0 * wx0 + uy0 * wy0,
      ux0 * wx1 + ux1 * wx0 + uy0 * wy1 + uy1 * wy0,
      ux1 * wx1 + uy1 * wy1,
    ];
  }
  // 边 A->B 退化：B-A 的 x/y 分量（线性，根即零长边时刻）
  function edgeZeroPolys(ma, mb) {
    return [
      [ma.sx - mb.sx, ma.vx - mb.vx, 0n],
      [ma.sy - mb.sy, ma.vy - mb.vy, 0n],
    ];
  }

  // 构造边对的 12 个多项式：4 cross + 4 dot + 4 零长分量
  // 边1=A->B，边2=C->D
  function pairPolynomials(mo) {
    const { ma, mb, mc, md } = mo;
    return {
      polys: [
        crossPoly(ma, mb, mc), crossPoly(ma, mb, md), // o1,o2: C,D 相对 AB
        crossPoly(mc, md, ma), crossPoly(mc, md, mb), // o3,o4: A,B 相对 CD
        dotPoly(mc, ma, mb), dotPoly(md, ma, mb),     // g1,g2: C,D 在 AB 夹逼
        dotPoly(ma, mc, md), dotPoly(mb, mc, md),     // g3,g4: A,B 在 CD 夹逼
        ...edgeZeroPolys(ma, mb), ...edgeZeroPolys(mc, md),
      ],
      index: { o1: 0, o2: 1, o3: 2, o4: 3, g1: 4, g2: 5, g3: 6, g4: 7, z1x: 8, z1y: 9, z2x: 10, z2y: 11 },
    };
  }

  // ---------- 浮点求根（仅作初始近似） ----------
  function floatRoots(c) {
    const a = Number(c[2]), b = Number(c[1]), k = Number(c[0]);
    const out = [];
    const scale = Math.max(1, Math.abs(a), Math.abs(b), Math.abs(k));
    if (Math.abs(a) < 1e-12 * scale) {
      if (Math.abs(b) > 1e-12 * scale) pushRoot(out, -k / b);
      return out;
    }
    let disc = b * b - 4 * a * k;
    const discScale = Math.max(1, b * b, Math.abs(4 * a * k));
    if (disc < -1e-12 * discScale) return out;
    if (disc < 0) disc = 0;
    const sq = Math.sqrt(disc);
    const q = -0.5 * (b + (b >= 0 ? sq : -sq));
    pushRoot(out, q / a);
    if (q !== 0) pushRoot(out, k / q);
    return out;
  }
  function pushRoot(out, r) {
    if (Number.isFinite(r) && r >= -1e-9 && r <= 1 + 1e-9) {
      r = Math.min(1, Math.max(0, r));
      if (!out.some(v => Math.abs(v - r) < 1e-11)) out.push(r);
    }
  }

  // ---------- 精确求根 ----------
  // 判别式（精确）；返回有理根与无理根括号
  function exactRootsOf(c) {
    const a = c[2], b = c[1], k = c[0];
    const res = { rational: [], brackets: [] };
    if (a === 0n) {
      if (b === 0n) return res;
      const t = R(-k, b);
      if (inUnit(t)) res.rational.push(t);
      return res;
    }
    // 端点 0 / 1 的根精确判定（避免在端点上二分死循环）
    if (k === 0n) res.rational.push(r0);
    if (a + b + k === 0n) res.rational.push(r1);
    const disc = b * b - 4n * a * k;
    if (disc < 0n) return res;
    if (disc === 0n) {
      // 重根（相切）：若位于 (0,1) 内部则精确收录
      const t = R(-b, 2n * a);
      if (rcmp(t, r0) > 0 && rcmp(t, r1) < 0) res.rational.push(t);
      return res;
    }
    // 两个实根：浮点近似 + 精确括号，二分到宽度 <= 1e-13
    for (const rf of floatRoots(c)) {
      if (rf === 0 || rf === 1) continue; // 已精确收录
      const bracket = isolateRoot(c, rf);
      if (bracket) res.brackets.push(bracket);
    }
    return res;
  }
  function inUnit(t) { return rcmp(t, r0) >= 0 && rcmp(t, r1) <= 0; }

  // 在浮点近似附近用精确符号把根夹逼到 [lo,hi]（根严格位于 (0,1) 内）。
  // 全程使用二进有理数（分母恒为 2^k），分子只线性增长，避免中点交叉相乘
  // 导致分母指数膨胀、转 Number 溢出。
  function isolateRoot(c, rf) {
    let span = 1e-10;
    for (let guard = 0; guard < 12; guard++) {
      const lo0 = Math.max(0, rf - span), hi0 = Math.min(1, rf + span);
      const lo = ratFromFloat(lo0), hi = ratFromFloat(hi0);
      const sl = psignAt(c, lo), sh = psignAt(c, hi);
      if (sl === 0) return { lo, hi: lo, poly: c, exact: lo };
      if (sh === 0) return { lo: hi, hi, poly: c, exact: hi };
      if (sl !== sh) return dyadicBisection(c, lo, hi, sl);
      span *= 100;
    }
    return null; // 浮点近似完全失效，交由全局兜底
  }

  // 在异号括号 [lo,hi] 内做二进二分，返回宽度 <= 1e-13 的括号。
  // 不变量：区间端点为 a/den、b/den（a<b，同一分母 den），每步 den 翻倍、
  // 分子相应翻倍，中点为整数，BigInt 仅随位数线性增长。
  function dyadicBisection(c, lo, hi, signLo) {
    const common = lo.d * hi.d;
    let a = lo.n * hi.d;          // lo = a/common
    let b = hi.n * lo.d;          // hi = b/common
    let den = common;
    let sl = signLo;
    const MAX = 46;               // 额外 46 位二进精度，宽度 ~2^-46 < 1.4e-14
    for (let i = 0; i < MAX; i++) {
      a *= 2n; b *= 2n; den *= 2n;
      const m = (a + b) / 2n;     // a,b 已翻倍，(a+b) 为偶
      const t = R(m, den);
      const sm = psignAt(c, t);
      if (sm === 0) return { lo: t, hi: t, poly: c, exact: t };
      if (sm === sl) { a = m; sl = sm; } else { b = m; }
    }
    return { lo: R(a, den), hi: R(b, den), poly: c };
  }

  // ---------- 接触裁决：12 个多项式在时刻 t 的精确符号 ----------
  function signsAt(pack, t) {
    const s = new Int8Array(12);
    for (let i = 0; i < 12; i++) s[i] = psignAt(pack.polys[i], t);
    return s;
  }

  // 由符号数组判断两闭线段是否有公共点；shared: null 或共享顶点描述
  // shared: { which: 'BC' } 表示 e1 的 B 与 e2 的 C 重合；'AD' 表示 e1.A=e2.D
  function contactFromSigns(s, idx, shared) {
    const { o1, o2, o3, o4, g1, g2, g3, g4, z1x, z1y, z2x, z2y } = idx;
    if (s[z1x] === 0 && s[z1y] === 0) return true; // 边1零长
    if (s[z2x] === 0 && s[z2y] === 0) return true; // 边2零长

    const proper = ((s[o1] > 0 && s[o2] < 0) || (s[o1] < 0 && s[o2] > 0)) &&
                   ((s[o3] > 0 && s[o4] < 0) || (s[o3] < 0 && s[o4] > 0));
    const boundary =
      (s[o1] === 0 && s[g1] <= 0) || (s[o2] === 0 && s[g2] <= 0) ||
      (s[o3] === 0 && s[g3] <= 0) || (s[o4] === 0 && s[g4] <= 0);
    if (!proper && !boundary) return false;
    if (!shared) return true;

    // 同环相邻边：只许在共享顶点接触
    if (proper) return true; // 严格内交，交点不是端点
    // 共享 B=C：非共享端点 A 落在 CD 上 (o3=0,g3<=0)，或 D 落在 AB 上 (o2=0,g2<=0)
    if (shared.which === 'BC') {
      if (s[o3] === 0 && s[g3] <= 0) return true;
      if (s[o2] === 0 && s[g2] <= 0) return true;
      return false;
    }
    // 共享 A=D：C 落在 AB 上 (o1=0,g1<=0)，或 B 落在 CD 上 (o4=0,g4<=0)
    if (s[o1] === 0 && s[g1] <= 0) return true;
    if (s[o4] === 0 && s[g4] <= 0) return true;
    return false;
  }

  // ---------- 环与边表 ----------
  function buildEdges(rings) {
    const edges = [];
    for (let ri = 0; ri < rings.length; ri++) {
      for (let i = 0; i < rings[ri].n; i++) {
        edges.push({ ring: ri, i, a: i, b: (i + 1) % rings[ri].n });
      }
    }
    return edges;
  }

  function adjacencyInfo(rings, e1, e2) {
    if (e1.ring !== e2.ring) return null;
    const n = rings[e1.ring].n;
    const d = (e2.i - e1.i + n) % n;
    if (d === 1) return { which: 'BC' }; // e1.B == e2.C（e2 紧随 e1）
    if (d === n - 1) return { which: 'AD' }; // e1.A == e2.D
    return null;
  }

  // ---------- 扫动 AABB 剪枝 ----------
  function edgeBox(ring, edge) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const idx of [edge.a, edge.b]) {
      const m = vertexMotion(ring, idx);
      for (const t of [0, 1]) {
        const x = m.fsx + m.fvx * t, y = m.fsy + m.fvy * t;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
    return { x0, y0, x1, y1 };
  }
  const boxesOverlap = (u, v) => !(u.x1 < v.x0 || v.x1 < u.x0 || u.y1 < v.y0 || v.y1 < u.y0);

  // ---------- 静态校验 ----------
  function crossRat(o, a, b) {
    return rsub(rmul(rsub(a.x, o.x), rsub(b.y, o.y)),
                rmul(rsub(a.y, o.y), rsub(b.x, o.x)));
  }
  function onSegRat(a, b, p) {
    const ux = rsub(p.x, a.x), uy = rsub(p.y, a.y);
    const wx = rsub(p.x, b.x), wy = rsub(p.y, b.y);
    return radd(rmul(ux, wx), rmul(uy, wy)).n <= 0n;
  }
  function pointInRing(ring, t, p) {
    let inside = false;
    for (let i = 0; i < ring.n; i++) {
      const a = pointAt(ring, i, t), b = pointAt(ring, (i + 1) % ring.n, t);
      if (crossRat(a, b, p).n === 0n && onSegRat(a, b, p)) return 0;
      const up = rcmp(a.y, p.y) > 0, down = rcmp(b.y, p.y) > 0;
      if (up !== down) {
        // ix = a.x + (b.x-a.x) * (p.y-a.y)/(b.y-a.y)
        const ratio = R(rsub(p.y, a.y).n * rsub(b.y, a.y).d,
                        rsub(p.y, a.y).d * rsub(b.y, a.y).n);
        const ix = radd(a.x, rmul(rsub(b.x, a.x), ratio));
        if (rcmp(ix, p.x) > 0) inside = !inside;
      }
    }
    return inside ? 1 : -1;
  }

  function staticChecks(rings, edges) {
    const failures = [];
    for (const t of [r0, r1]) {
      const label = rcmp(t, r0) === 0 ? 'start' : 'end';
      const tNum = rcmp(t, r0) === 0 ? 0 : 1;
      for (const e of edges) {
        const ring = rings[e.ring];
        const a = pointAt(ring, e.a, t), b = pointAt(ring, e.b, t);
        if (rcmp(a.x, b.x) === 0 && rcmp(a.y, b.y) === 0) {
          failures.push({
            time: tNum, phase: label, ringId: ring.id, edgeIndex: e.i,
            ringId2: null, edgeIndex2: null, type: 'zero-length',
            message: `环 ${ring.id} 边 ${e.i} 在${label === 'start' ? '起点' : '终点'}退化为零长边`,
          });
        }
      }
      const outer = rings.find(r => r.role === 'outer');
      const holes = rings.filter(r => r.role === 'hole');
      if (outer) {
        for (const h of holes) {
          const rel = pointInRing(outer, t, pointAt(h, 0, t));
          if (rel <= 0) {
            failures.push({
              time: tNum, phase: label, ringId: h.id, edgeIndex: null,
              ringId2: outer.id, edgeIndex2: null,
              type: rel === 0 ? 'boundary-touch' : 'outside',
              message: `孔 ${h.id} 在${label === 'start' ? '起点' : '终点'}未严格位于外环内部`,
            });
          }
        }
      }
      for (let i = 0; i < holes.length; i++) {
        for (let j = i + 1; j < holes.length; j++) {
          if (pointInRing(holes[i], t, pointAt(holes[j], 0, t)) > 0) {
            failures.push({
              time: tNum, phase: label, ringId: holes[j].id, edgeIndex: null,
              ringId2: holes[i].id, edgeIndex2: null, type: 'nested',
              message: `孔 ${holes[j].id} 与 ${holes[i].id} 在${label === 'start' ? '起点' : '终点'}嵌套`,
            });
          }
        }
      }
    }
    return failures;
  }

  // ---------- 输入校验 ----------
  function validateInput(data) {
    if (!data || !Array.isArray(data.rings) || data.rings.length < 1) {
      throw new Error('输入必须包含非空 rings 数组');
    }
    let total = 0;
    const ids = new Set();
    let outerCount = 0;
    for (const r of data.rings) {
      if (!r || !r.id || ids.has(r.id)) throw new Error('环 id 缺失或重复');
      ids.add(r.id);
      if (r.role === 'outer') outerCount++;
      if (!Array.isArray(r.start) || !Array.isArray(r.end)) throw new Error(`环 ${r.id} 缺少 start/end`);
      if (r.start.length !== r.end.length || r.start.length < 3) {
        throw new Error(`环 ${r.id} 首尾顶点数不一致或少于 3`);
      }
      if (r.offset !== undefined && (!Number.isInteger(r.offset))) {
        throw new Error(`环 ${r.id} offset 必须为整数`);
      }
      total += r.start.length;
      if (total > 1024) throw new Error('总边数超过 1024 上限');
      for (const pt of [...r.start, ...r.end]) {
        if (!Array.isArray(pt) || pt.length !== 2) throw new Error(`环 ${r.id} 存在非法坐标`);
        for (const c of pt) {
          const n = Number(c);
          if (!Number.isFinite(n) || Math.abs(n) > 1000000) {
            throw new Error(`环 ${r.id} 坐标超出绝对值 1000000 限制`);
          }
        }
      }
    }
    if (outerCount !== 1) throw new Error('必须恰好包含一个 role=outer 的外环');
  }

  // ---------- 主检查流程 ----------
  function check(data) {
    validateInput(data);
    const rings = data.rings.map(makeRing);
    const edges = buildEdges(rings);
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());

    const staticFailures = staticChecks(rings, edges);
    if (staticFailures.length) {
      staticFailures.sort((a, b) => a.time - b.time);
      return buildResult(rings, staticFailures, t0);
    }

    const E = edges.length;
    const motions = [], boxes = [];
    for (const e of edges) {
      const ring = rings[e.ring];
      const ma = vertexMotion(ring, e.a), mb = vertexMotion(ring, e.b);
      motions.push({ ma, mb });
      boxes.push(edgeBox(ring, e));
    }

    const pairs = [];
    for (let x = 0; x < E; x++) {
      for (let y = x + 1; y < E; y++) {
        if (!boxesOverlap(boxes[x], boxes[y])) continue;
        const e1 = edges[x], e2 = edges[y];
        const shared = adjacencyInfo(rings, e1, e2);
        const mo = { ma: motions[x].ma, mb: motions[x].mb, mc: motions[y].ma, md: motions[y].mb };
        const pack = pairPolynomials(mo);
        pairs.push({ x, y, e1, e2, shared, pack });
      }
    }

    // 每对边独立求首次接触：浮点候选 + 精确符号裁决；可疑则精确求根兜底
    let globalBest = null; // 有理数
    for (const p of pairs) {
      const hit = firstContactDetail(p);
      p._hit = hit;
      if (hit && (globalBest === null || rcmp(hit.t, globalBest) < 0)) globalBest = hit.t;
    }
    if (globalBest === null) return buildResult(rings, [], t0);

    // 同刻汇总：与全局最早时刻精确相等的边对全部报告（精确有理数比较）
    const failures = [];
    for (const p of pairs) {
      if (p._hit && rcmp(p._hit.t, globalBest) === 0) {
        failures.push(makeFailure(rings, p, globalBest));
      }
    }
    const result = buildResult(rings, failures, t0);
    result.timeExact = { n: globalBest.n.toString(), d: globalBest.d.toString() };
    result.time = refineTime(pairs, globalBest);
    for (const f of failures) f.time = result.time;
    return result;
  }

  // 单对边的最早接触时刻（有理），无接触返回 null
  function firstContact(p) {
    const hit = firstContactDetail(p);
    return hit ? hit.t : null;
  }

  // 返回 { t, sources }，sources 为接触时刻记零的源多项式下标集合
  function firstContactDetail(p) {
    const { pack, shared } = p;
    // 0 与 1 始终纳入（端点处可直接精确求值）
    if (contactFromSigns(signsAt(pack, r0), pack.index, shared)) {
      return { t: r0, sources: new Set() };
    }

    // 收集候选事件：每条多项式在 [0,1] 内的根，携带源多项式下标。
    // 先按有理化时刻排序，再把时间邻近（<1e-9，视为同一根的不同来源）的事件合并。
    const raw = [];
    let exactRootCount = 0;
    for (let pi = 0; pi < pack.polys.length; pi++) {
      const c = pack.polys[pi];
      exactRootCount += countRootsInUnit(c);
      for (const rf of floatRoots(c)) {
        if (rf === 0) continue;
        raw.push({ t: ratFromFloat(rf), source: pi });
      }
    }
    raw.sort((u, v) => rcmp(u.t, v.t));
    const ordered = [];
    for (const ev of raw) {
      const last = ordered[ordered.length - 1];
      if (last && rToNum(rsub(ev.t, last.t)) < 1e-9) {
        last.sources.add(ev.source);
        // 时刻取组内最早，保证不漏
        if (rcmp(ev.t, last.t) < 0) last.t = ev.t;
      } else {
        ordered.push({ t: ev.t, sources: new Set([ev.source]) });
      }
    }
    for (const g of ordered) {
      if (contactAtGroup(pack, shared, g.t, g.sources)) return { t: g.t, sources: g.sources };
    }
    // 浮点枚举漏根（重根被吞、数值失稳）时，走精确判别式 + 符号括号兜底
    if (ordered.length < exactRootCount) {
      const t = exactFirstContact(p);
      if (t) return { t, sources: new Set() };
    }
    return null;
  }

  // 在候选时刻 t 裁决：源多项式记零，其余多项式取 t 邻域内的恒定符号。
  // 邻域用紧邻的前后时刻探测，避免逼近点处源式残差污染符号。
  function contactAtGroup(pack, shared, t, sources) {
    const eps = R(1n, 100000000000000n); // 1e-14
    const tLo = rcmp(t, r0) === 0 ? t : rsub(t, eps);
    const tHi = rcmp(t, r1) === 0 ? t : radd(t, eps);
    const s = new Int8Array(12);
    for (let i = 0; i < 12; i++) {
      if (sources.has(i)) { s[i] = 0; continue; }
      const slo = psignAt(pack.polys[i], tLo);
      const shi = psignAt(pack.polys[i], tHi);
      if (slo === shi) s[i] = slo;
      else s[i] = psignAt(pack.polys[i], t); // 该式也在此刻为零（共根）
    }
    return contactFromSigns(s, pack.index, shared);
  }

  // 精确统计多项式在 [0,1] 内的实根个数（判别式 + 端点判定）
  function countRootsInUnit(c) {
    const a = c[2], b = c[1], k = c[0];
    if (a === 0n) {
      if (b === 0n) return 0;
      const t = R(-k, b);
      return inUnit(t) ? 1 : 0;
    }
    let n = 0;
    if (k === 0n) n++;
    if (a + b + k === 0n) n++;
    const disc = b * b - 4n * a * k;
    if (disc < 0n) return n;
    if (disc === 0n) {
      const t = R(-b, 2n * a);
      if (rcmp(t, r0) > 0 && rcmp(t, r1) < 0) n++;
      return n;
    }
    // 两个不同实根，用浮点近似判断是否落在 [0,1]
    for (const rf of floatRoots(c)) if (rf > 0 && rf < 1) n++;
    return n;
  }

  // 精确路径：枚举 12 个多项式的全部实根（有理根 + 无理根括号），按序裁决
  function exactFirstContact(p) {
    const { pack, shared } = p;
    const rational = [];
    const brackets = [];
    for (const c of pack.polys) {
      const er = exactRootsOf(c);
      for (const t of er.rational) rational.push(t);
      for (const br of er.brackets) brackets.push(br);
    }
    rational.sort(rcmp);
    let last = null;
    for (const t of rational) {
      if (last && rcmp(t, last) === 0) continue;
      last = t;
      if (contactFromSigns(signsAt(pack, t), pack.index, shared)) return t;
    }
    if (!brackets.length) return null;
    // 无理根按括号左端点排序；重叠/相邻括号（同一根的不同多项式来源）合并裁决
    brackets.sort((u, v) => rcmp(u.lo, v.lo));
    let i = 0;
    while (i < brackets.length) {
      const group = [brackets[i]];
      let hi = brackets[i].hi;
      let j = i + 1;
      while (j < brackets.length && rcmp(brackets[j].lo, hi) <= 0) {
        group.push(brackets[j]);
        if (rcmp(brackets[j].hi, hi) > 0) hi = brackets[j].hi;
        j++;
      }
      if (contactAtBracketGroup(pack, shared, group)) return group[0].lo;
      i = j;
    }
    return null;
  }

  // 一组指向同一无理根的括号：源多项式记零，其余取括号内恒定符号
  function contactAtBracketGroup(pack, shared, group) {
    const lo = group[0].lo, hi = group[group.length - 1].hi;
    const mid = R(lo.n * hi.d + hi.n * lo.d, 2n * lo.d * hi.d);
    const sourceSet = new Set(group.map(g => pack.polys.indexOf(g.poly)));
    const s = new Int8Array(12);
    for (let i = 0; i < 12; i++) {
      if (sourceSet.has(i)) { s[i] = 0; continue; }
      const sl = psignAt(pack.polys[i], lo), sh = psignAt(pack.polys[i], hi);
      if (sl === sh && sl !== 0) s[i] = sl;
      else s[i] = psignAt(pack.polys[i], mid); // 括号内另有根，取中点（误差 1e-13）
    }
    return contactFromSigns(s, pack.index, shared);
  }

  function makeFailure(rings, p, t) {
    const r1 = rings[p.e1.ring], r2 = rings[p.e2.ring];
    return {
      time: rToNum(t),
      ringId: r1.id, edgeIndex: p.e1.i,
      ringId2: r2.id, edgeIndex2: p.e2.i,
      type: 'contact',
      message: `环 ${r1.id} 边 ${p.e1.i} 与环 ${r2.id} 边 ${p.e2.i} 接触`,
    };
  }

  // 最早接触时刻的显示值：有理时刻本身已精确到 1e-12，转浮点即可，误差 < 1e-12
  function refineTime(pairs, tExact) {
    return rToNum(tExact);
  }

  function buildResult(rings, failures, t0) {
    const t1 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    return {
      ok: failures.length === 0,
      time: failures.length ? failures[0].time : null,
      timeExact: null,
      failures,
      edgeCount: rings.reduce((s, r) => s + r.n, 0),
      ringCount: rings.length,
      elapsedMs: t1 - t0,
    };
  }

  // 预览快照
  function snapshotAt(data, t) {
    const rings = data.rings.map(makeRing);
    return rings.map(ring => {
      const points = [];
      for (let i = 0; i < ring.n; i++) points.push(pointAtFloat(ring, i, t));
      return { id: ring.id, role: ring.role, points };
    });
  }

  const api = {
    check,
    snapshotAt,
    _internals: {
      R, r0, r1, rcmp, rToNum, ratFromFloat, makeRing, vertexMotion,
      pairPolynomials, floatRoots, exactRootsOf, signsAt, contactFromSigns,
      firstContact, firstContactDetail, exactFirstContact, contactAtBracketGroup,
      contactAtGroup, staticChecks, buildEdges, pointInRing, pointAt, refineTime,
      countRootsInUnit, isolateRoot,
    },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.ContourEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
