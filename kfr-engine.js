/*
 * kfr-engine.js — KFR1 关键帧压包：自研编解码 + 全局最优分段
 *
 * 规范（来自 samples/pose-key-budget.json 的「说明」字段，逐字落实）：
 *  - 帧、骨编号从 0 起；父骨编号小于子骨，根为 -1。
 *  - 每帧每骨 = [横移 x, 纵移 y, 局部逆时针四分之一转数 r]；平移为 |v| <= 1_000_000 的整数。
 *  - 世界骨点 p[b] = p[parent] + R(父骨世界旋转) * 本骨局部平移；
 *    世界旋转 = 沿链局部旋转之和（四分之一转，模 4）。
 *  - 段 [a,b)：保持模式解码为原始 a 平移；线性模式从原始 a 向原始 b 插值，
 *    分数作用在「最终局部坐标」上，半数远离零取整；b 取原始值（段尾端点精确）。
 *  - 锁帧只要求世界骨点两轴完全相等（旋转原样保留时等价于该帧全部局部平移精确）。
 *  - KFR1 字节布局：
 *      ASCII "KFR1" | u16LE 帧数 N | u8 骨数 B | i8[B] 父编号
 *      | u8[N*B] 逐帧逐骨旋转（帧主序）
 *      | 首帧逐骨 x,y（规范无符号 LEB128，zigzag：v>=0 -> 2v；v<0 -> -2v-1）
 *      | 连续段记录...
 *    段记录：u8 模式（0=保持，1=线性）| ULEB128 段长 L=b-a |
 *            逐骨 段尾原始平移 - 段首原始平移 的 x,y（同样 zigzag+ULEB128）
 *  - 到最后一帧即结束，不许尾字节；解码严格检查长度、范围、规范编码。
 *  - 优化目标：包内 KFR1 字节数最小；同大小按段尾帧编号、模式编号逐段字典序破平。
 *
 * 无任何动画压缩库；本文件同时供浏览器 <script> 与 Node require 使用。
 */
(function (global) {
  'use strict';

  const MAX_FRAMES = 1200;
  const MAX_BONES = 48;
  const MAX_SEG_LEN = 36;
  const MAX_TRANS = 1_000_000;
  const MAX_DELTA = 2 * MAX_TRANS;

  const MAGIC = [0x4b, 0x46, 0x52, 0x31]; // "KFR1"

  // ---------------------------------------------------------------------------
  // 基础整数工具
  // ---------------------------------------------------------------------------

  /** 半数远离零的整数除法取整：round(num / den)，den > 0，num 为整数（可用精确整数运算）。 */
  function roundHalfAway(num, den) {
    const absNum = num < 0 ? -num : num;
    const q = Math.floor(absNum / den);
    const rem = absNum - q * den;
    const roundedAbs = rem * 2 >= den ? q + 1 : q; // 恰好 .5 时远离零
    return num < 0 ? -roundedAbs : roundedAbs;
  }

  /**
   * 热路径版半数远离零取整（与 roundHalfAway 逐值等价，已用穷举对拍验证）：
   * 非负 a=q*d+r 时 round(a/d)=floor((a + floor(d/2))/d)；d 奇/偶在半数判定上都成立。
   * 调用前保证 |num| 量级 < 2^31（本格式 ≤ ~1.1e8）。
   */
  function roundCoordFast(num, den) {
    const a = num < 0 ? -num : num;
    const r = ((a + (den >> 1)) / den) | 0;
    return num < 0 ? -r : r;
  }

  /** zigzag 映射（规范给定）：非负 x -> 2x；负 x -> -2x-1。 */
  function zigzagEncode(v) {
    return v >= 0 ? 2 * v : -2 * v - 1;
  }

  /** zigzag 逆映射。 */
  function zigzagDecode(u) {
    return (u & 1) === 0 ? u >> 1 : -((u + 1) >> 1);
  }

  /** 规范无符号 LEB128 的字节长度（最短编码）。 */
  function ulebLen(value) {
    if (value < 0) throw new Error('ULEB128 不能编码负数');
    let n = 1;
    while (value > 0x7f) {
      value >>>= 7; // 逻辑右移，value 始终为非负安全整数
      n++;
    }
    return n;
  }

  /** 四分之一转索引 k(0..3) 作用于二维向量 (x,y)，逆时针数学约定（y 向上）。 */
  function rotApply(k, x, y) {
    switch (k & 3) {
      case 1: return [-y, x];   // 90° CCW
      case 2: return [-x, -y];  // 180°
      case 3: return [y, -x];   // 270° CCW
      default: return [x, y];
    }
  }

  // ---------------------------------------------------------------------------
  // 小字节写入器
  // ---------------------------------------------------------------------------

  class ByteWriter {
    constructor(initialCapacity) {
      this.buf = new Uint8Array(initialCapacity || 1024);
      this.len = 0;
    }
    _ensure(n) {
      if (this.len + n <= this.buf.length) return;
      let cap = this.buf.length;
      while (cap < this.len + n) cap *= 2;
      const next = new Uint8Array(cap);
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    u8(v) { this._ensure(1); this.buf[this.len++] = v & 0xff; }
    i8(v) { this.u8(v); } // 父编号范围 -1..47，补码低 8 位即正确 i8
    u16le(v) { this._ensure(2); this.buf[this.len++] = v & 0xff; this.buf[this.len++] = (v >> 8) & 0xff; }
    ascii(s) { this._ensure(s.length); for (let i = 0; i < s.length; i++) this.buf[this.len++] = s.charCodeAt(i) & 0xff; }
    uleb(value) {
      // 规范最短 ULEB128；value 为非负安全整数
      let v = value;
      do {
        this._ensure(1);
        let b = v & 0x7f;
        v = Math.floor(v / 128);
        if (v > 0) b |= 0x80;
        this.buf[this.len++] = b;
      } while (v > 0);
    }
    bytes() { return this.buf.slice(0, this.len); }
    get length() { return this.len; }
  }

  // ---------------------------------------------------------------------------
  // 严格 ULEB128 读取（带规范编码检查与错误位置）
  // ---------------------------------------------------------------------------

  /**
   * 读取一个 ULEB128。
   * 成功：{ value, next, start }；失败：{ error: { offset, message } }（offset 为字段首字节）。
   */
  function readULEB(bytes, pos) {
    const start = pos;
    let value = 0;
    let shift = 0;
    let b = 0;
    for (let count = 0; count < 6; count++) {
      if (pos >= bytes.length) {
        return { error: { offset: start, message: 'ULEB128 截断：读到文件尾仍未遇到终止字节' } };
      }
      b = bytes[pos++];
      value += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) {
        const encodedLen = pos - start;
        // 规范（最短）编码：多字节时最高组的 7 个载荷位不能全为 0
        if (encodedLen > 1 && (b & 0x7f) === 0) {
          return { error: { offset: start, message: '非规范 ULEB128：存在多余的零高位组（非最短编码）' } };
        }
        if (value > 0xffffffff) {
          return { error: { offset: start, message: 'ULEB128 数值超出 32 位范围' } };
        }
        return { value, next: pos, start };
      }
      shift += 7;
    }
    return { error: { offset: start, message: 'ULEB128 过长：超过 6 个字节仍未终止' } };
  }

  // ---------------------------------------------------------------------------
  // 输入解析与层级世界坐标预计算
  // ---------------------------------------------------------------------------

  function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }

  /**
   * 解析并校验姿势 JSON（对象或文本）。返回数据集 ds：
   *   N, B, parents(Array), loc(Int32Array N*B*3, [t*B*3 + b*3 + k]),
   *   appR(Uint8Array N*B, 作用于本骨平移的父世界旋转索引),
   *   W(Int32Array N*B*2, 原始世界骨点),
   *   toleranceDefault, lockedDefault, sourceName
   * 校验失败抛出 Error（message 为中文说明）。
   */
  function parsePoseInput(input, sourceName) {
    let obj = input;
    if (typeof input === 'string') {
      try { obj = JSON.parse(input); }
      catch (e) { throw new Error('JSON 解析失败：' + e.message); }
    }
    if (!obj || typeof obj !== 'object') throw new Error('输入不是 JSON 对象');

    const parents = obj.parents;
    const frames = obj.frames;
    if (!Array.isArray(parents)) throw new Error('缺少 parents 数组（每骨父编号）');
    if (!Array.isArray(frames)) throw new Error('缺少 frames 数组（逐帧姿势）');

    const B = parents.length;
    const N = frames.length;
    if (B < 1 || B > MAX_BONES) throw new Error(`骨数必须在 1..${MAX_BONES} 之间，当前为 ${B}`);
    if (N < 1 || N > MAX_FRAMES) throw new Error(`帧数必须在 1..${MAX_FRAMES} 之间，当前为 ${N}`);

    for (let b = 0; b < B; b++) {
      const pa = parents[b];
      if (!isInt(pa) || pa < -1 || pa >= b) {
        throw new Error(`parents[${b}] = ${pa} 非法：父编号必须是 -1（根）或小于子骨 ${b} 的整数`);
      }
    }

    const loc = new Int32Array(N * B * 3);
    for (let t = 0; t < N; t++) {
      const fr = frames[t];
      if (!Array.isArray(fr) || fr.length !== B) {
        throw new Error(`第 ${t} 帧应有 ${B} 根骨的数据，实际为 ${Array.isArray(fr) ? fr.length : typeof fr}`);
      }
      for (let b = 0; b < B; b++) {
        const tri = fr[b];
        if (!Array.isArray(tri) || tri.length < 3) {
          throw new Error(`第 ${t} 帧第 ${b} 骨应为 [横移, 纵移, 转数] 三元组`);
        }
        const [x, y, r] = tri;
        if (!isInt(x) || Math.abs(x) > MAX_TRANS) throw new Error(`帧 ${t} 骨 ${b} 横移 ${x} 超出整数范围 ±${MAX_TRANS}`);
        if (!isInt(y) || Math.abs(y) > MAX_TRANS) throw new Error(`帧 ${t} 骨 ${b} 纵移 ${y} 超出整数范围 ±${MAX_TRANS}`);
        if (!isInt(r) || r < 0 || r > 255) throw new Error(`帧 ${t} 骨 ${b} 局部转数 ${r} 必须是 0..255 的整数（写入 u8）`);
        const o = (t * B + b) * 3;
        loc[o] = x; loc[o + 1] = y; loc[o + 2] = r;
      }
    }

    let toleranceDefault = 0;
    if (obj.tolerance !== undefined) {
      if (!isInt(obj.tolerance) || obj.tolerance < 0) {
        throw new Error(`tolerance 必须是非负整数，当前为 ${obj.tolerance}`);
      }
      toleranceDefault = obj.tolerance;
    }
    const lockedDefault = [];
    if (obj.locked !== undefined) {
      if (!Array.isArray(obj.locked)) throw new Error('locked 必须是帧编号数组');
      const seen = new Set();
      for (const f of obj.locked) {
        if (!isInt(f) || f < 0 || f >= N) throw new Error(`locked 中的帧编号 ${f} 超出 0..${N - 1}`);
        if (!seen.has(f)) { seen.add(f); lockedDefault.push(f); }
      }
      lockedDefault.sort((a, b) => a - b);
    }

    const ds = {
      N, B, parents: parents.slice(), loc,
      toleranceDefault, lockedDefault,
      sourceName: sourceName || 'pose.json',
      appR: new Uint8Array(N * B),
      W: new Int32Array(N * B * 2),
    };
    computeOriginalWorld(ds);
    return ds;
  }

  /** 预计算每帧每骨的「父世界旋转索引」appR 与原始世界骨点 W。 */
  function computeOriginalWorld(ds) {
    const { N, B, parents, loc, appR, W } = ds;
    const cum = new Int32Array(B);
    const wx = new Int32Array(B);
    const wy = new Int32Array(B);
    for (let t = 0; t < N; t++) {
      for (let b = 0; b < B; b++) {
        const r = loc[(t * B + b) * 3 + 2] & 3;
        const pa = parents[b];
        if (pa === -1) {
          appR[t * B + b] = 0;
          cum[b] = r;
        } else {
          appR[t * B + b] = cum[pa] & 3;
          cum[b] = (cum[pa] + r) & 3;
        }
        const lx = loc[(t * B + b) * 3];
        const ly = loc[(t * B + b) * 3 + 1];
        const k = appR[t * B + b];
        const [rx, ry] = rotApply(k, lx, ly);
        if (pa === -1) { wx[b] = lx; wy[b] = ly; }
        else { wx[b] = wx[pa] + rx; wy[b] = wy[pa] + ry; }
        W[(t * B + b) * 2] = wx[b];
        W[(t * B + b) * 2 + 1] = wy[b];
      }
    }
  }

  /**
   * 由解码出的局部平移 dec（N*B*2，每骨 x,y）计算世界点与逐点误差。
   * 返回 Wdec / wer(世界误差 Ex,Ey) / frameMax[t] / boneMax[b] / boneMaxFrame[b]。
   */
  function computeWorldErrors(ds, dec) {
    const { N, B, parents, loc, appR, W } = ds;
    const Wdec = new Int32Array(N * B * 2);
    const wer = new Int32Array(N * B * 2);
    const frameMax = new Int32Array(N);
    const boneMax = new Int32Array(B);
    const boneMaxFrame = new Int32Array(B);
    const wx = new Int32Array(B);
    const wy = new Int32Array(B);
    for (let t = 0; t < N; t++) {
      for (let b = 0; b < B; b++) {
        const dx = dec[(t * B + b) * 2];
        const dy = dec[(t * B + b) * 2 + 1];
        const pa = parents[b];
        const [rx, ry] = rotApply(appR[t * B + b], dx, dy);
        if (pa === -1) { wx[b] = dx; wy[b] = dy; }
        else { wx[b] = wx[pa] + rx; wy[b] = wy[pa] + ry; }
        const oi = (t * B + b) * 2;
        Wdec[oi] = wx[b]; Wdec[oi + 1] = wy[b];
        const ex = wx[b] - W[oi];
        const ey = wy[b] - W[oi + 1];
        wer[oi] = ex; wer[oi + 1] = ey;
        const m = Math.max(ex < 0 ? -ex : ex, ey < 0 ? -ey : ey);
        if (m > frameMax[t]) frameMax[t] = m;
        if (m > boneMax[b]) { boneMax[b] = m; boneMaxFrame[b] = t; }
      }
    }
    return { Wdec, wer, frameMax, boneMax, boneMaxFrame };
  }

  // ---------------------------------------------------------------------------
  // 分段可行性与字节代价
  // ---------------------------------------------------------------------------

  /** 一条段记录写入后的字节数：模式 1 + 段长 LEB（L<=36 恒 1 字节）+ 每骨两差。 */
  function segmentByteCost(ds, a, b) {
    const { B, loc } = ds;
    let c = 2;
    for (let bn = 0; bn < B; bn++) {
      const ia = (a * B + bn) * 3;
      const ib = (b * B + bn) * 3;
      const dx = loc[ib] - loc[ia];
      const dy = loc[ib + 1] - loc[ia + 1];
      c += ulebLen(zigzagEncode(dx)) + ulebLen(zigzagEncode(dy));
    }
    return c;
  }

  /** 首帧位移的字节数。 */
  function firstFrameBytes(ds) {
    const { B, loc } = ds;
    let c = 0;
    for (let b = 0; b < B; b++) {
      const o = b * 3;
      c += ulebLen(zigzagEncode(loc[o])) + ulebLen(zigzagEncode(loc[o + 1]));
    }
    return c;
  }

  /** KFR1 固定头 + 父编号 + 旋转区 + 首帧 的字节数（与分段无关的常量部分）。 */
  function constantSize(ds) {
    return 4 + 2 + 1 + ds.B + ds.N * ds.B + firstFrameBytes(ds);
  }

  /**
   * 判断段 [a,b)（L=b-a）在指定模式下是否满足：
   *  - 每个被覆盖原始帧的所有骨世界点横纵误差 <= tol；
   *  - 落在段内的锁帧（lock[t]=1）世界误差必须全为 0。
   * 严格按解码器同一套舍入与 FK 计算。
   */
  function segmentFeasible(ds, a, b, mode, tol, lock) {
    const { N, B, parents, loc, appR } = ds;
    const L = b - a;
    const ex = new Int32Array(B);
    const ey = new Int32Array(B);
    for (let j = 0; j < L; j++) {
      const t = a + j;
      for (let bn = 0; bn < B; bn++) {
        const ia = (a * B + bn) * 3;
        const it = (t * B + bn) * 3;
        const ib = (b * B + bn) * 3;
        const sx = loc[ia];
        const sy = loc[ia + 1];
        const ox = loc[it];
        const oy = loc[it + 1];
        let dxLoc, dyLoc;
        if (mode === 0) {
          dxLoc = sx;
          dyLoc = sy;
        } else {
          const dxEnd = loc[ib] - sx;
          const dyEnd = loc[ib + 1] - sy;
          dxLoc = roundHalfAway(sx * L + dxEnd * j, L);
          dyLoc = roundHalfAway(sy * L + dyEnd * j, L);
        }
        const ddx = dxLoc - ox;
        const ddy = dyLoc - oy;
        const [rx, ry] = rotApply(appR[t * B + bn], ddx, ddy);
        const pa = parents[bn];
        if (pa === -1) { ex[bn] = rx; ey[bn] = ry; }
        else { ex[bn] = ex[pa] + rx; ey[bn] = ey[pa] + ry; }

        const ax = ex[bn] < 0 ? -ex[bn] : ex[bn];
        const ay = ey[bn] < 0 ? -ey[bn] : ey[bn];
        if (ax > tol || ay > tol) return false;
        if (lock[t] && (ex[bn] !== 0 || ey[bn] !== 0)) return false;
      }
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // 分段误差画像（与 tol/锁帧无关，导入数据后只算一次并缓存）
  // ---------------------------------------------------------------------------

  /**
   * 计算候选段 [a,b) 在指定模式下的误差画像，写入扁平数组：
   *   fmArr[off + j] = 第 j 个覆盖帧（绝对帧 t=a+j）所有骨世界误差的最大值；
   * 返回整段最大世界误差。计算口径与 segmentFeasible / 解码器完全一致。
   * ex/ey 为调用方复用的 B 长度 scratch（避免热循环分配）。
   */
  function fillCandidateProfile(ds, a, b, mode, fmArr, off, ex, ey) {
    const B = ds.B;
    const L = b - a;
    const { parents, loc, appR } = ds;
    let segMax = 0;
    for (let j = 0; j < L; j++) {
      const t = a + j;
      let frameMax = 0;
      const frameBase = t * B;
      const aBase = a * B;
      const bBase = b * B;
      for (let bn = 0; bn < B; bn++) {
        const ia = (aBase + bn) * 3;
        const it = (frameBase + bn) * 3;
        const ib = (bBase + bn) * 3;
        const sx = loc[ia];
        const sy = loc[ia + 1];
        const ox = loc[it];
        const oy = loc[it + 1];
        let dxLoc, dyLoc;
        if (mode === 0) {
          dxLoc = sx; dyLoc = sy;
        } else {
          const dxEnd = loc[ib] - sx;
          const dyEnd = loc[ib + 1] - sy;
          dxLoc = roundCoordFast(sx * L + dxEnd * j, L);
          dyLoc = roundCoordFast(sy * L + dyEnd * j, L);
        }
        const ddx = dxLoc - ox;
        const ddy = dyLoc - oy;
        // 内联 R(k)·(ddx,ddy)，避免热循环里分配数组
        const k = appR[frameBase + bn] & 3;
        let rx, ry;
        if (k === 1) { rx = -ddy; ry = ddx; }
        else if (k === 2) { rx = -ddx; ry = -ddy; }
        else if (k === 3) { rx = ddy; ry = -ddx; }
        else { rx = ddx; ry = ddy; }
        const pa = parents[bn];
        if (pa === -1) { ex[bn] = rx; ey[bn] = ry; }
        else { ex[bn] = ex[pa] + rx; ey[bn] = ey[pa] + ry; }
        const ax = ex[bn] < 0 ? -ex[bn] : ex[bn];
        const ay = ey[bn] < 0 ? -ey[bn] : ey[bn];
        const m = ax > ay ? ax : ay;
        if (m > frameMax) frameMax = m;
      }
      fmArr[off + j] = frameMax;
      if (frameMax > segMax) segMax = frameMax;
    }
    return segMax;
  }

  function profileLayout(ds) {
    const N = ds.N;
    const stride = MAX_SEG_LEN + 1;
    let slots = 0;
    for (let a = 0; a < N - 1; a++) {
      const Lmax = Math.min(MAX_SEG_LEN, N - 1 - a);
      for (let L = 1; L <= Lmax; L++) slots += L;
    }
    return { stride, slots };
  }

  /** 同步构建画像（Node/测试用）。onProgress(fraction) 可选。 */
  function buildProfile(ds, onProgress) {
    const N = ds.N;
    const { stride, slots } = profileLayout(ds);
    const cost = new Int32Array(N * stride);
    const maxErr = [new Int32Array(N * stride), new Int32Array(N * stride)];
    const fmOff = new Int32Array(N * stride);
    const fm = [new Int32Array(slots), new Int32Array(slots)];
    const scratchEx = new Int32Array(ds.B);
    const scratchEy = new Int32Array(ds.B);
    let cursor = 0;
    const rows = Math.max(1, N - 1);
    for (let a = 0; a < N - 1; a++) {
      const Lmax = Math.min(MAX_SEG_LEN, N - 1 - a);
      for (let L = 1; L <= Lmax; L++) {
        const b = a + L;
        const idx = a * stride + L;
        cost[idx] = segmentByteCost(ds, a, b);
        fmOff[idx] = cursor;
        maxErr[0][idx] = fillCandidateProfile(ds, a, b, 0, fm[0], cursor, scratchEx, scratchEy);
        maxErr[1][idx] = fillCandidateProfile(ds, a, b, 1, fm[1], cursor, scratchEx, scratchEy);
        cursor += L;
      }
      if (onProgress && (a & 31) === 31) onProgress(Math.min(1, (a + 1) / rows));
    }
    if (onProgress) onProgress(1);
    return { N, stride, cost, maxErr, fmOff, fm, slots };
  }

  /** 异步分块构建画像（浏览器用）：每 24 个起始帧让出一次主线程并回报进度。 */
  async function buildProfileAsync(ds, onProgress) {
    const N = ds.N;
    const { stride, slots } = profileLayout(ds);
    const cost = new Int32Array(N * stride);
    const maxErr = [new Int32Array(N * stride), new Int32Array(N * stride)];
    const fmOff = new Int32Array(N * stride);
    const fm = [new Int32Array(slots), new Int32Array(slots)];
    const scratchEx = new Int32Array(ds.B);
    const scratchEy = new Int32Array(ds.B);
    let cursor = 0;
    const rows = Math.max(1, N - 1);
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    for (let a = 0; a < N - 1; a++) {
      const Lmax = Math.min(MAX_SEG_LEN, N - 1 - a);
      for (let L = 1; L <= Lmax; L++) {
        const b = a + L;
        const idx = a * stride + L;
        cost[idx] = segmentByteCost(ds, a, b);
        fmOff[idx] = cursor;
        maxErr[0][idx] = fillCandidateProfile(ds, a, b, 0, fm[0], cursor, scratchEx, scratchEy);
        maxErr[1][idx] = fillCandidateProfile(ds, a, b, 1, fm[1], cursor, scratchEx, scratchEy);
        cursor += L;
      }
      if ((a & 23) === 23) {
        if (onProgress) onProgress(Math.min(1, (a + 1) / rows));
        await tick();
      }
    }
    if (onProgress) onProgress(1);
    return { N, stride, cost, maxErr, fmOff, fm, slots };
  }

  /** 由画像 + 当前 tol/锁帧生成可行性掩码（O(N*36)）。 */
  function masksFromProfile(ds, prof, tol, locked) {
    const N = ds.N;
    const stride = prof.stride;
    const lock = new Uint8Array(N);
    for (const f of locked || []) if (isInt(f) && f >= 0 && f < N) lock[f] = 1;
    const mask = new Uint8Array(N * stride);
    const lockCount = (locked || []).length;
    for (let a = 0; a < N - 1; a++) {
      const Lmax = Math.min(MAX_SEG_LEN, N - 1 - a);
      for (let L = 1; L <= Lmax; L++) {
        const idx = a * stride + L;
        let m = 0;
        for (let mode = 0; mode < 2; mode++) {
          if (prof.maxErr[mode][idx] > tol) continue;
          if (lockCount > 0) {
            const off = prof.fmOff[idx];
            let lockOk = true;
            for (let j = 0; j < L; j++) {
              if (lock[a + j] && prof.fm[mode][off + j] !== 0) { lockOk = false; break; }
            }
            if (!lockOk) continue;
          }
          m |= 1 << mode;
        }
        mask[idx] = m;
      }
    }
    return mask;
  }

  // ---------------------------------------------------------------------------
  // 全局最优分段 DP + 字典序破平
  // ---------------------------------------------------------------------------

  /**
   * 基于已构建画像求最优方案（改 tol/锁帧后调用，毫秒级）。
   * @returns 方案对象（含 segments / bytes / 误差数组 / 计时）
   */
  function solveWithProfile(ds, prof, tol, locked) {
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const N = ds.N;
    tol = isInt(tol) && tol >= 0 ? tol : 0;
    locked = (locked || []).filter(f => isInt(f) && f >= 0 && f < N).sort((x, y) => x - y);
    const stride = prof.stride;
    const cost = prof.cost;
    const mask = masksFromProfile(ds, prof, tol, locked);

    // 前向最小代价 fwd[b]：到达尾端点 b 的最小累计段字节（不含常量头）。
    const INF = 0x3fffffff;
    const fwd = new Int32Array(N).fill(INF);
    fwd[0] = 0;
    for (let b = 1; b < N; b++) {
      const amin = Math.max(0, b - MAX_SEG_LEN);
      let best = INF;
      for (let a = amin; a < b; a++) {
        const L = b - a;
        if (L > MAX_SEG_LEN) continue;
        const idx = a * stride + L;
        if (mask[idx] === 0) continue;
        const v = fwd[a] + cost[idx];
        if (v < best) best = v;
      }
      fwd[b] = best;
    }
    if (fwd[N - 1] === INF) throw new Error('内部错误：不存在可行分段（所有帧逐帧成段也应可行）');
    const optimalVarCost = fwd[N - 1];

    // 后缀最小代价 suff[b]：从边界 b 到最后帧 N-1 的最小段字节。
    const suff = new Int32Array(N).fill(INF);
    suff[N - 1] = 0;
    for (let b = N - 2; b >= 0; b--) {
      const Lmax = Math.min(MAX_SEG_LEN, N - 1 - b);
      let best = INF;
      for (let L = 1; L <= Lmax; L++) {
        const idx = b * stride + L;
        if (mask[idx] === 0) continue;
        const v = cost[idx] + suff[b + L];
        if (v < best) best = v;
      }
      suff[b] = best;
    }

    // 贪心重建字典序最小的 (段尾帧, 模式) 序列：
    // 每一步按 b 升序、模式编号 0(保持)->1(线性) 枚举，取仍落在某条最优路径上的第一个键。
    const segments = [];
    let a = 0;
    let spent = 0;
    while (a < N - 1) {
      const Lmax = Math.min(MAX_SEG_LEN, N - 1 - a);
      let chosen = null; // {a,b,L,mode,cost}
      outer:
      for (let L = 1; L <= Lmax; L++) {
        const b = a + L;
        const idx = a * stride + L;
        const m = mask[idx];
        if (m === 0) continue;
        const c = cost[idx];
        for (const mode of [0, 1]) {
          if (!(m & (1 << mode))) continue;
          if (spent + c + suff[b] === optimalVarCost) {
            chosen = { a, b, L, mode, cost: c };
            break outer;
          }
        }
      }
      if (!chosen) throw new Error('内部错误：最优路径重建失败');
      segments.push(chosen);
      spent += chosen.cost;
      a = chosen.b;
    }

    // 用选定方案解码全部帧局部平移（与 KFR1 解码器同一公式），并算世界误差。
    const dec = new Int32Array(N * ds.B * 2);
    for (const seg of segments) {
      const { a: sa, b: sb, L, mode } = seg;
      for (let j = 0; j < L; j++) {
        const t = sa + j;
        for (let bn = 0; bn < ds.B; bn++) {
          const ia = (sa * ds.B + bn) * 3;
          const ib = (sb * ds.B + bn) * 3;
          const sx = ds.loc[ia];
          const sy = ds.loc[ia + 1];
          let dxLoc, dyLoc;
          if (mode === 0) {
            dxLoc = sx; dyLoc = sy;
          } else {
            const dxEnd = ds.loc[ib] - sx;
            const dyEnd = ds.loc[ib + 1] - sy;
            dxLoc = roundHalfAway(sx * L + dxEnd * j, L);
            dyLoc = roundHalfAway(sy * L + dyEnd * j, L);
          }
          const o = (t * ds.B + bn) * 2;
          dec[o] = dxLoc; dec[o + 1] = dyLoc;
        }
      }
    }
    // 最后一帧是末段尾端点，按规范取原始值（精确关键帧）。
    for (let bn = 0; bn < ds.B; bn++) {
      const oi = ((N - 1) * ds.B + bn) * 2;
      const li = ((N - 1) * ds.B + bn) * 3;
      dec[oi] = ds.loc[li];
      dec[oi + 1] = ds.loc[li + 1];
    }

    const errors = computeWorldErrors(ds, dec);
    const bytes = encodeKFR1(ds, segments);
    const constSize = constantSize(ds);
    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    // 自检：编码字节数必须等于代价模型之和（防止记账与写入不一致）。
    const modeled = constSize + segments.reduce((s, g) => s + g.cost, 0);
    if (bytes.length !== modeled) {
      throw new Error(`内部错误：KFR1 字节数 ${bytes.length} 与代价模型 ${modeled} 不一致`);
    }

    return {
      ok: true,
      N, B: ds.B,
      tolerance: tol,
      locked,
      segments: segments.map(g => ({
        a: g.a, b: g.b, L: g.L, mode: g.mode,
        modeName: g.mode === 0 ? '保持' : '线性',
        cost: g.cost,
      })),
      keyframes: [0].concat(segments.map(g => g.b)),
      constSize,
      varCost: optimalVarCost,
      size: bytes.length,
      dec,
      ...errors,
      bytes,
      solveMs: t1 - t0,
    };
  }

  /** 一站式求解（同步构建画像 + 求解）；Node 测试与脚本使用。 */
  function solvePlan(ds, tol, locked) {
    const prof = buildProfile(ds);
    return solveWithProfile(ds, prof, tol, locked);
  }

  // ---------------------------------------------------------------------------
  // KFR1 编码
  // ---------------------------------------------------------------------------

  /** 按规范把方案编码为 KFR1 字节（Uint8Array）。 */
  function encodeKFR1(ds, segments) {
    const { N, B, parents, loc } = ds;
    const w = new ByteWriter(4096);
    w.ascii('KFR1');
    w.u16le(N);
    w.u8(B);
    for (let b = 0; b < B; b++) w.i8(parents[b]);
    // 旋转区：帧主序、骨次序，原样写 u8
    for (let t = 0; t < N; t++) {
      for (let b = 0; b < B; b++) w.u8(loc[(t * B + b) * 3 + 2]);
    }
    // 首帧逐骨横纵位移
    for (let b = 0; b < B; b++) {
      const o = b * 3;
      w.uleb(zigzagEncode(loc[o]));
      w.uleb(zigzagEncode(loc[o + 1]));
    }
    // 连续段记录
    for (const seg of segments) {
      w.u8(seg.mode);
      w.uleb(seg.L);
      for (let b = 0; b < B; b++) {
        const ia = (seg.a * B + b) * 3;
        const ib = (seg.b * B + b) * 3;
        w.uleb(zigzagEncode(loc[ib] - loc[ia]));
        w.uleb(zigzagEncode(loc[ib + 1] - loc[ia + 1]));
      }
    }
    return w.bytes();
  }

  // ---------------------------------------------------------------------------
  // KFR1 严格解码（坏包给出字节偏移，不抛异常）
  // ---------------------------------------------------------------------------

  function hexSlice(bytes, off, n) {
    const out = [];
    for (let i = 0; i < n && off + i < bytes.length; i++) out.push(bytes[off + i].toString(16).padStart(2, '0'));
    return out.join(' ');
  }

  /**
   * 解码 KFR1。
   * 成功：{ ok:true, N,B,parents,rot,firstX,firstY,segments,dec,bytesConsumed }
   * 失败：{ ok:false, error:{ offset, byteNumber, message, hex? } }
   */
  function decodeKFR1(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const len = bytes.length;
    const fail = (offset, message) => ({
      ok: false,
      error: { offset, byteNumber: offset + 1, message, hex: hexSlice(bytes, Math.max(0, offset - 2), 8) },
    });

    if (len < 4) return fail(0, `文件只有 ${len} 字节，不足 KFR1 魔数 4 字节`);
    if (bytes[0] !== MAGIC[0] || bytes[1] !== MAGIC[1] || bytes[2] !== MAGIC[2] || bytes[3] !== MAGIC[3]) {
      return fail(0, `魔数错误：期望 ASCII "KFR1"（4B 46 52 31），实际为 ${hexSlice(bytes, 0, 4)}`);
    }
    if (len < 7) return fail(4, `文件截断：魔数后还需 2 字节帧数 + 1 字节骨数，文件仅 ${len} 字节`);

    const N = bytes[4] | (bytes[5] << 8);
    const B = bytes[6];
    if (N < 1) return fail(4, `帧数非法：u16LE = ${N}（至少为 1）`);
    if (N > MAX_FRAMES) return fail(4, `帧数 ${N} 超过本工具支持上限 ${MAX_FRAMES}`);
    if (B < 1 || B > MAX_BONES) return fail(6, `骨数非法：u8 = ${B}（允许 1..${MAX_BONES}）`);

    let p = 7;
    const parents = new Array(B);
    for (let b = 0; b < B; b++) {
      if (p >= len) return fail(p, `文件截断：读取第 ${b} 根骨的有符号父编号 i8 时越界（偏移 ${p}）`);
      const raw = bytes[p];
      const pa = raw >= 0x80 ? raw - 256 : raw;
      if (pa < -1 || pa >= b) {
        return fail(p, `第 ${b} 根骨父编号 ${pa} 非法：必须为 -1（根）或小于 ${b} 的编号`);
      }
      parents[b] = pa;
      p++;
    }

    const rotCount = N * B;
    if (p + rotCount > len) {
      return fail(p, `文件截断：旋转区需 ${rotCount} 字节（N×B），从偏移 ${p} 起仅剩 ${len - p} 字节`);
    }
    const rot = bytes.slice(p, p + rotCount);
    p += rotCount;

    const firstX = new Int32Array(B);
    const firstY = new Int32Array(B);
    for (let b = 0; b < B; b++) {
      const rx = readULEB(bytes, p);
      if (rx.error) return fail(rx.error.offset, `首帧第 ${b} 骨横移：${rx.error.message}`);
      const vx = zigzagDecode(rx.value);
      if (Math.abs(vx) > MAX_TRANS) return fail(rx.start, `首帧第 ${b} 骨横移 ${vx} 超出范围 ±${MAX_TRANS}`);
      firstX[b] = vx;
      p = rx.next;

      const ry = readULEB(bytes, p);
      if (ry.error) return fail(ry.error.offset, `首帧第 ${b} 骨纵移：${ry.error.message}`);
      const vy = zigzagDecode(ry.value);
      if (Math.abs(vy) > MAX_TRANS) return fail(ry.start, `首帧第 ${b} 骨纵移 ${vy} 超出范围 ±${MAX_TRANS}`);
      firstY[b] = vy;
      p = ry.next;
    }

    const dec = new Int32Array(N * B * 2);
    const curX = Int32Array.from(firstX);
    const curY = Int32Array.from(firstY);
    const segments = [];
    let f = 0; // 已覆盖到的帧边界（= 已写帧数区间的右端）

    while (f < N - 1) {
      const segIndex = segments.length;
      if (p >= len) {
        return fail(p, `文件截断：第 ${segIndex + 1} 条段记录缺少模式字节（段前已到帧边界 ${f}，还应到 ${N - 1}）`);
      }
      const modeOff = p;
      const mode = bytes[p++];
      if (mode !== 0 && mode !== 1) {
        return fail(modeOff, `第 ${segIndex + 1} 段模式字节非法：${mode}（只允许 0=保持、1=线性）`);
      }

      const lr = readULEB(bytes, p);
      if (lr.error) return fail(lr.error.offset, `第 ${segIndex + 1} 段段长：${lr.error.message}`);
      const L = lr.value;
      p = lr.next;
      if (!Number.isInteger(L) || L < 1) return fail(lr.start, `第 ${segIndex + 1} 段段长非法：${L}（必须 ≥1）`);
      if (L > MAX_SEG_LEN) return fail(lr.start, `第 ${segIndex + 1} 段段长 ${L} 超过上限 ${MAX_SEG_LEN} 帧`);
      if (f + L > N - 1) {
        return fail(lr.start, `第 ${segIndex + 1} 段长度越界：从边界 ${f} 起长 ${L}，右端 ${f + L} 超过最后帧 ${N - 1}`);
      }

      const dX = new Int32Array(B);
      const dY = new Int32Array(B);
      for (let b = 0; b < B; b++) {
        const dxr = readULEB(bytes, p);
        if (dxr.error) return fail(dxr.error.offset, `第 ${segIndex + 1} 段第 ${b} 骨段尾横差：${dxr.error.message}`);
        const dx = zigzagDecode(dxr.value);
        if (Math.abs(dx) > MAX_DELTA) return fail(dxr.start, `第 ${segIndex + 1} 段第 ${b} 骨段尾横差 ${dx} 超出范围 ±${MAX_DELTA}`);
        dX[b] = dx;
        p = dxr.next;

        const dyr = readULEB(bytes, p);
        if (dyr.error) return fail(dyr.error.offset, `第 ${segIndex + 1} 段第 ${b} 骨段尾纵差：${dyr.error.message}`);
        const dy = zigzagDecode(dyr.value);
        if (Math.abs(dy) > MAX_DELTA) return fail(dyr.start, `第 ${segIndex + 1} 段第 ${b} 骨段尾纵差 ${dy} 超出范围 ±${MAX_DELTA}`);
        dY[b] = dy;
        p = dyr.next;
      }

      // 按规范解码该段覆盖的 [f, f+L) 帧
      for (let j = 0; j < L; j++) {
        const t = f + j;
        for (let b = 0; b < B; b++) {
          let vx, vy;
          if (mode === 0) {
            vx = curX[b]; vy = curY[b];
          } else {
            vx = roundHalfAway(curX[b] * L + dX[b] * j, L);
            vy = roundHalfAway(curY[b] * L + dY[b] * j, L);
          }
          const o = (t * B + b) * 2;
          dec[o] = vx; dec[o + 1] = vy;
        }
      }
      for (let b = 0; b < B; b++) { curX[b] += dX[b]; curY[b] += dY[b]; }
      segments.push({ a: f, b: f + L, L, mode, dX: Array.from(dX), dY: Array.from(dY) });
      f += L;
    }

    // 末帧 = 最后一段尾端点（累加后的精确原始值）
    for (let b = 0; b < B; b++) {
      const o = ((N - 1) * B + b) * 2;
      dec[o] = curX[b]; dec[o + 1] = curY[b];
    }

    if (p !== len) {
      return fail(p, `存在 ${len - p} 个尾字节（从偏移 ${p} 开始）：KFR1 到最后一帧即结束，不允许尾字节`);
    }

    return {
      ok: true, N, B, parents, rot,
      firstX: Array.from(firstX), firstY: Array.from(firstY),
      segments, dec, bytesConsumed: p,
    };
  }

  /** 把解码结果包装成与 parsePoseInput 兼容的 ds（缺原始旋转以外的原始平移；用于单独预览压包）。 */
  function dsFromDecoded(pkg, sourceName) {
    const { N, B, parents, rot, dec } = pkg;
    const loc = new Int32Array(N * B * 3);
    // 解码包只含解码后的局部平移；旋转原样来自包内旋转区。
    for (let t = 0; t < N; t++) {
      for (let b = 0; b < B; b++) {
        loc[(t * B + b) * 3] = dec[(t * B + b) * 2];
        loc[(t * B + b) * 3 + 1] = dec[(t * B + b) * 2 + 1];
        loc[(t * B + b) * 3 + 2] = rot[t * B + b];
      }
    }
    const ds = {
      N, B, parents: parents.slice(), loc,
      toleranceDefault: 0, lockedDefault: [],
      sourceName: sourceName || 'reopened.kfr1',
      appR: new Uint8Array(N * B), W: new Int32Array(N * B * 2),
      fromPackage: true,
    };
    computeOriginalWorld(ds);
    return ds;
  }

  const API = {
    MAX_FRAMES, MAX_BONES, MAX_SEG_LEN, MAX_TRANS, MAX_DELTA, MAGIC,
    roundHalfAway, roundCoordFast, zigzagEncode, zigzagDecode, ulebLen, readULEB, rotApply,
    parsePoseInput, computeOriginalWorld, computeWorldErrors,
    segmentByteCost, firstFrameBytes, constantSize, segmentFeasible,
    buildProfile, buildProfileAsync, masksFromProfile, solveWithProfile,
    solvePlan, encodeKFR1, decodeKFR1, dsFromDecoded, ByteWriter,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  global.KFREngine = API;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
