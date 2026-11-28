// 坡度矩合成引擎（纯逻辑，无 DOM 依赖，可在浏览器与 Node 中运行）
//
// 数据约定（samples/slope-moments.json）：
//   每格 value: { w, mean:[x,y], cov:[xx,xy,yy], turn, mirror }
//   变换顺序：先 mirror 反转 x，再按 turn 重复 (x,y)->(-y,x) 零至三次
//   矩形 [x0,y0,x1,y1) 整数半开，以 width/height 为周期，每轴跨度 <= 2^24
//
// 精确性：权重、矩、分数全程 BigInt。二维 Fenwick 树按 6 个独立字段数组
// 存储（W, SX, SY, SXX, SXY, SYY），点更新与矩形求和均为 O(log^2)。
// Fenwick 中存的是原始二阶矩 mxx=cov_xx+mx^2 等，查询时再还原中心协方差，
// 因此不同均值格之间的散布自动计入。

export const MAX_GRID = 1024;
export const MAX_EVENTS = 100000;
export const MAX_SPAN = 1 << 24;

const IDX_W = 0, IDX_SX = 1, IDX_SY = 2, IDX_SXX = 3, IDX_SXY = 4, IDX_SYY = 5;
const NFIELDS = 6;

function absBI(a) { return a < 0n ? -a : a; }

function gcd(a, b) {
  a = absBI(a); b = absBI(b);
  while (b) { const t = a % b; a = b; b = t; }
  return a || 1n;
}

// 约分分数，分母恒正
export function frac(num, den) {
  if (den === 0n) throw new Error('零分母分数');
  if (den < 0n) { num = -num; den = -den; }
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

function isInt(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

// ---------- 单格校验 ----------
export function validateValue(v) {
  const errors = [];
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return { ok: false, errors: ['value 必须是对象'] };
  }
  let w = null, mean = null, cov = null;
  if (!isInt(v.w) || v.w < 0 || v.w > 255) errors.push('w 必须是 0..255 的整数');
  else w = BigInt(v.w);

  if (!Array.isArray(v.mean) || v.mean.length !== 2 ||
      !isInt(v.mean[0]) || !isInt(v.mean[1])) {
    errors.push('mean 必须是两个整数');
  } else if (Math.abs(v.mean[0]) > 2 ** 20 || Math.abs(v.mean[1]) > 2 ** 20) {
    errors.push('mean 各项绝对值不得超过 2^20');
  } else {
    mean = [BigInt(v.mean[0]), BigInt(v.mean[1])];
  }

  if (!Array.isArray(v.cov) || v.cov.length !== 3 ||
      !isInt(v.cov[0]) || !isInt(v.cov[1]) || !isInt(v.cov[2])) {
    errors.push('cov 必须是三个整数 [xx,xy,yy]');
  } else if (Math.abs(v.cov[0]) > 2 ** 40 || Math.abs(v.cov[1]) > 2 ** 40 ||
             Math.abs(v.cov[2]) > 2 ** 40) {
    errors.push('cov 各项绝对值不得超过 2^40');
  } else {
    cov = [BigInt(v.cov[0]), BigInt(v.cov[1]), BigInt(v.cov[2])];
  }

  if (!isInt(v.turn) || v.turn < 0 || v.turn > 3) errors.push('turn 必须是 0..3 的整数');
  if (typeof v.mirror !== 'boolean') errors.push('mirror 必须是布尔值');

  // 半正定：xx>=0、yy>=0、xx*yy >= xy^2
  if (cov) {
    const [a, b, d] = cov;
    if (a < 0n || d < 0n || a * d < b * b) {
      errors.push(`协方差非半正定: xx=${v.cov[0]}, xy=${v.cov[1]}, yy=${v.cov[2]}`);
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, w, mean, cov, turn: v.turn, mirror: v.mirror };
}

// ---------- 坐标变换：先 mirror，再 turn 次 90° 逆时针旋转 ----------
export function transformValue(valid) {
  // 输入可能来自校验结果（BigInt）或归一化 raw（Number），统一为 BigInt
  let x = BigInt(valid.mean[0]), y = BigInt(valid.mean[1]);
  let a = BigInt(valid.cov[0]), b = BigInt(valid.cov[1]), d = BigInt(valid.cov[2]);
  const w = BigInt(valid.w);
  if (valid.mirror) { x = -x; b = -b; } // (x,y)->(-x,y)，交叉项变号
  const t = valid.turn;
  let mx, my;
  switch (t) {
    case 0: mx = x; my = y; break;
    case 1: mx = -y; my = x; break;       // (-y, x)
    case 2: mx = -x; my = -y; break;
    default: mx = y; my = -x; break;      // t=3
  }
  // 协方差：旋转 180° 不变；±90° 均为 (d,-b,a)
  let ca = a, cb = b, cd = d;
  if (t === 1 || t === 3) { ca = d; cb = -b; cd = a; }
  // Fenwick 累加原始二阶矩（含均值平方）：
  //   mxx = ca + mx^2, mxy = cb + mx*my, myy = cd + my^2
  return {
    w, mx, my,
    mxx: ca + mx * mx,
    mxy: cb + mx * my,
    myy: cd + my * my,
    turn: valid.turn, mirror: valid.mirror,
  };
}

function euclidMod(a, n) { const r = a % n; return r < 0 ? r + n : r; }

// ---------- 会话 ----------
export class Session {
  constructor(spec) {
    this.width = spec.width;   // Number
    this.height = spec.height;
    this.defaultRaw = spec.defaultRaw; // 已校验的原始 value
    this.events = spec.events;         // 原始事件（形状已校验）
    this.cells = new Map();            // key=y*W+x -> 原始 value（已校验）
    this.loadErrors = spec.loadErrors || [];
    this.truncated = !!spec.truncated;
    this.stride = this.height + 1;
    const n = (this.width + 1) * this.stride;
    // 6 个独立字段数组，每个 Fenwick 节点一组，BigInt 自带符号，无借位问题
    this.trees = Array.from({ length: NFIELDS }, () => new Array(n).fill(0n));
    for (const [key, raw] of spec.cells) this.cells.set(key, raw);
    this._build();
  }

  key(x, y) { return y * this.width + x; }

  _leafAt(x, y) {
    const raw = this.cells.has(this.key(x, y))
      ? this.cells.get(this.key(x, y)) : this.defaultRaw;
    return transformValue(raw);
  }

  _build() {
    const { width: W, height: H, stride, trees } = this;
    // 叶节点：cell(x,y) -> 树坐标 (x+1,y+1)
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) {
        const tv = this._leafAt(x, y);
        const p = (x + 1) * stride + (y + 1);
        trees[IDX_W][p] = tv.w;
        trees[IDX_SX][p] = tv.mx * tv.w;
        trees[IDX_SY][p] = tv.my * tv.w;
        trees[IDX_SXX][p] = tv.mxx * tv.w;
        trees[IDX_SXY][p] = tv.mxy * tv.w;
        trees[IDX_SYY][p] = tv.myy * tv.w;
      }
    }
    // 两阶段就地 Fenwick 构建
    for (let i = 1; i <= W; i++) {
      const base = i * stride;
      for (let j = 1; j <= H; j++) {
        const nj = j + (j & -j);
        if (nj <= H) {
          for (let f = 0; f < NFIELDS; f++) trees[f][base + nj] += trees[f][base + j];
        }
      }
    }
    for (let i = 1; i <= W; i++) {
      const ni = i + (i & -i);
      if (ni > W) continue;
      const from = i * stride, to = ni * stride;
      for (let j = 1; j <= H; j++) {
        for (let f = 0; f < NFIELDS; f++) trees[f][to + j] += trees[f][from + j];
      }
    }
  }

  // 单叶六个加权字段
  static _weightedFields(tv) {
    return [
      tv.w,
      tv.mx * tv.w,
      tv.my * tv.w,
      tv.mxx * tv.w,
      tv.mxy * tv.w,
      tv.myy * tv.w,
    ];
  }

  _pointAdd(x, y, deltas) {
    const { width: W, height: H, stride, trees } = this;
    for (let i = x + 1; i <= W; i += i & -i) {
      const base = i * stride;
      for (let j = y + 1; j <= H; j += j & -j) {
        const p = base + j;
        for (let f = 0; f < NFIELDS; f++) trees[f][p] += deltas[f];
      }
    }
  }

  // 树坐标前缀 [0,i) x [0,j)，返回 6 个分量
  _prefix(i, j, memo) {
    const key = i * (this.height + 1) + j;
    const cached = memo.get(key);
    if (cached) return cached;
    const { stride, trees } = this;
    const out = new Array(NFIELDS).fill(0n);
    for (let ii = i; ii > 0; ii -= ii & -ii) {
      const base = ii * stride;
      for (let jj = j; jj > 0; jj -= jj & -jj) {
        const p = base + jj;
        for (let f = 0; f < NFIELDS; f++) out[f] += trees[f][p];
      }
    }
    memo.set(key, out);
    return out;
  }

  // 单元格坐标矩形 [l,r) x [b,t) 的分量和
  _rectSum(l, b, r, t, memo) {
    const P = (i, j) => {
      if (i === 0 || j === 0) return new Array(NFIELDS).fill(0n);
      return this._prefix(i, j, memo);
    };
    const pLT = P(l, b), pRT = P(r, b), pLB = P(l, t), pRB = P(r, t);
    const out = new Array(NFIELDS);
    for (let f = 0; f < NFIELDS; f++) out[f] = pRB[f] - pLB[f] - pRT[f] + pLT[f];
    return out;
  }

  // 编辑：校验失败时状态不变，返回 {ok:false,errors}
  edit(x, y, value) {
    if (!isInt(x) || !isInt(y) || x < 0 || x >= this.width || y < 0 || y >= this.height) {
      return { ok: false, errors: [`格坐标越界: [${x},${y}]`] };
    }
    const check = validateValue(value);
    if (!check.ok) return { ok: false, errors: check.errors };
    const key = this.key(x, y);
    const oldRaw = this.cells.has(key) ? this.cells.get(key) : this.defaultRaw;
    const oldFields = Session._weightedFields(transformValue(oldRaw));
    const newRaw = normalizeRaw(check);
    const newFields = Session._weightedFields(transformValue(newRaw));
    const deltas = newFields.map((v, f) => v - oldFields[f]);
    this._pointAdd(x, y, deltas);
    this.cells.set(key, newRaw);
    return { ok: true, value: newRaw };
  }

  getCell(x, y) {
    const key = this.key(x, y);
    return this.cells.has(key) ? this.cells.get(key) : this.defaultRaw;
  }

  // 周期矩形查询
  query(rect) {
    const [x0, y0, x1, y1] = rect;
    for (const c of rect) {
      if (!isInt(c)) return { ok: false, errors: ['矩形坐标必须是整数'] };
    }
    const dx = x1 - x0, dy = y1 - y0;
    if (dx < 0 || dy < 0 || dx > MAX_SPAN || dy > MAX_SPAN) {
      return { ok: false, errors: [`矩形跨度非法: ${dx} x ${dy}`] };
    }
    const W = this.width, H = this.height;
    const qx = Math.floor(dx / W), rx = dx - qx * W;
    const qy = Math.floor(dy / H), ry = dy - qy * H;
    const sx = euclidMod(x0, W), sy = euclidMod(y0, H);

    const xParts = [];
    if (rx) {
      if (sx + rx <= W) xParts.push([sx, sx + rx]);
      else { xParts.push([sx, W]); xParts.push([0, sx + rx - W]); }
    }
    const yParts = [];
    if (ry) {
      if (sy + ry <= H) yParts.push([sy, sy + ry]);
      else { yParts.push([sy, H]); yParts.push([0, sy + ry - H]); }
    }

    const memo = new Map();
    const sum = new Array(NFIELDS).fill(0n);
    const addScaled = (s, mult) => {
      if (mult === 0) return;
      const m = BigInt(mult);
      for (let f = 0; f < NFIELDS; f++) sum[f] += s[f] * m;
    };

    addScaled(this._rectSum(0, 0, W, H, memo), qx * qy);
    for (const [lo, hi] of yParts) addScaled(this._rectSum(0, lo, W, hi, memo), qx);
    for (const [lo, hi] of xParts) addScaled(this._rectSum(lo, 0, hi, H, memo), qy);
    for (const [xl, xr] of xParts) {
      for (const [yl, yr] of yParts) addScaled(this._rectSum(xl, yl, xr, yr, memo), 1);
    }

    const [w, sX, sY, sXX, sXY, sYY] = sum;
    if (w === 0n) {
      return { ok: true, samples: false, rect: [x0, y0, x1, y1] };
    }
    const w2 = w * w;
    return {
      ok: true,
      samples: true,
      rect: [x0, y0, x1, y1],
      weight: w,
      mean: [frac(sX, w), frac(sY, w)],
      // 中心协方差 = 原始二阶矩/W - 均值外积，自动包含均值间散布
      cov: [
        frac(sXX * w - sX * sX, w2),
        frac(sXY * w - sX * sY, w2),
        frac(sYY * w - sY * sY, w2),
      ],
      moments: { W: w, SX: sX, SY: sY, SXX: sXX, SXY: sXY, SYY: sYY },
    };
  }

  // 按导入顺序回放事件；失败编辑不改变状态，后续查询照常
  replay(limit = MAX_EVENTS) {
    const fresh = Session._fromState(this);
    const queries = [];
    const errors = [];
    let edits = 0, failedEdits = 0, queryCount = 0;
    const n = Math.min(limit, fresh.events.length);
    for (let seq = 0; seq < n; seq++) {
      const ev = fresh.events[seq];
      if (ev.type === 'query') {
        const r = fresh.query(ev.rect);
        queryCount++;
        if (!r.ok) errors.push({ seq, type: 'query', errors: r.errors });
        else queries.push({ seq, ...r });
      } else if (ev.type === 'edit') {
        edits++;
        const r = fresh.edit(ev.at[0], ev.at[1], ev.value);
        if (!r.ok) {
          failedEdits++;
          errors.push({ seq, type: 'edit', at: ev.at, errors: r.errors });
        }
      }
    }
    return {
      session: fresh, queries, errors,
      stats: { replayed: n, edits, failedEdits, queries: queryCount },
    };
  }

  // 建一个与当前状态一致的独立副本（回放不污染交互态）
  fork() {
    return Session._fromState(this);
  }

  static _fromState(other) {
    return new Session({
      width: other.width, height: other.height,
      defaultRaw: other.defaultRaw,
      cells: other.cells, events: other.events,
      loadErrors: other.loadErrors, truncated: other.truncated,
    });
  }
}

// ---------- 载入与整体校验 ----------
export function loadSession(obj) {
  const loadErrors = [];
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('载入数据必须是 JSON 对象');
  }
  const width = obj.width, height = obj.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > MAX_GRID || height > MAX_GRID) {
    throw new Error(`width/height 必须是 1..${MAX_GRID} 的整数`);
  }
  const defCheck = validateValue(obj.default);
  if (!defCheck.ok) throw new Error('default 非法: ' + defCheck.errors.join('; '));
  const defaultRaw = normalizeRaw(defCheck);

  if (!Array.isArray(obj.cells)) throw new Error('cells 必须是数组');
  const cellEntries = [];
  const seen = new Set();
  obj.cells.forEach((c, index) => {
    const where = `cells[${index}]`;
    if (!c || !Array.isArray(c.at) || c.at.length !== 2 ||
        !Number.isInteger(c.at[0]) || !Number.isInteger(c.at[1])) {
      loadErrors.push({ index, type: 'cell', errors: [`${where}: at 非法`] });
      return;
    }
    const [x, y] = c.at;
    if (x < 0 || x >= width || y < 0 || y >= height) {
      loadErrors.push({ index, type: 'cell', cell: [x, y], errors: [`${where}: 格坐标越界`] });
      return;
    }
    const key = y * width + x;
    if (seen.has(key)) {
      loadErrors.push({ index, type: 'cell', cell: [x, y],
        errors: [`${where}: 格号 [${x},${y}] 重复定义`] });
      return;
    }
    const check = validateValue(c.value);
    if (!check.ok) {
      loadErrors.push({ index, type: 'cell', cell: [x, y],
        errors: check.errors.map((e) => `${where}: ${e}`) });
      return;
    }
    seen.add(key);
    cellEntries.push([key, normalizeRaw(check)]);
  });

  const rawEvents = Array.isArray(obj.events) ? obj.events : [];
  let truncated = false;
  const events = [];
  rawEvents.forEach((ev, index) => {
    if (index >= MAX_EVENTS) { truncated = true; return; }
    if (!ev || typeof ev !== 'object') {
      loadErrors.push({ index, type: 'event', errors: [`events[${index}]: 非对象`] });
      return;
    }
    if (ev.type === 'query') {
      if (!Array.isArray(ev.rect) || ev.rect.length !== 4 || !ev.rect.every(Number.isInteger)) {
        loadErrors.push({ index, type: 'event',
          errors: [`events[${index}]: query.rect 需要 4 个整数`] });
        return;
      }
      events.push({ type: 'query', rect: ev.rect.slice() });
    } else if (ev.type === 'edit') {
      if (!Array.isArray(ev.at) || ev.at.length !== 2 || !ev.at.every(Number.isInteger)) {
        loadErrors.push({ index, type: 'event',
          errors: [`events[${index}]: edit.at 需要 2 个整数`] });
        return;
      }
      if (!ev.value || typeof ev.value !== 'object') {
        loadErrors.push({ index, type: 'event',
          errors: [`events[${index}]: edit.value 非法`] });
        return;
      }
      events.push({ type: 'edit', at: ev.at.slice(), value: ev.value });
    } else {
      loadErrors.push({ index, type: 'event',
        errors: [`events[${index}]: 未知事件类型 ${String(ev.type)}`] });
    }
  });

  const session = new Session({
    width, height, defaultRaw, cells: cellEntries, events, loadErrors, truncated,
  });
  return { session, loadErrors, truncated, eventsKept: events.length };
}

function normalizeRaw(check) {
  return {
    w: Number(check.w),
    mean: [Number(check.mean[0]), Number(check.mean[1])],
    cov: [Number(check.cov[0]), Number(check.cov[1]), Number(check.cov[2])],
    turn: check.turn, mirror: check.mirror,
  };
}

export function fracToNumber(f) {
  return Number(f.num) / Number(f.den);
}

export function fracToString(f) {
  return f.den === 1n ? `${f.num}` : `${f.num}/${f.den}`;
}
