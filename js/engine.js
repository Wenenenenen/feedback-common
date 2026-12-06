/*
 * engine.js — 4×4 帧内预测 / MPM / SATD-RDO / 正交整数变换量化 / 闭环重构核心。
 * 严格实现 samples/intra-mode-cases.zip/spec.md §2–§5。
 * 纯计算、无 DOM、无任何视频编解码库；浏览器与 Node 共用。
 *
 * 关键不变量：
 *  - 全局次序 = 宏块光栅序 × 宏块内 Morton(Z) 序；
 *  - 预测 / MPM 只读 rec（已重构像素）与 modeOfBlock（已定模式），绝不读原图；
 *  - 参考可用性由「画幅内 + 同 Slice + 全局次序严格更早」三条件决定，
 *    spec 点名的 Z=3,7,11,13,15 右上邻块未编码由次序规则自然推出。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.IntraEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  class EngineError extends Error {
    constructor(message, details) {
      super(message);
      this.name = 'EngineError';
      this.details = details || {};
    }
  }

  // ---- 模式与扫描表 -------------------------------------------------------
  const MODE_NAMES = [
    'Vertical',            // 0 垂直
    'Horizontal',          // 1 水平
    'DC',                  // 2 直流
    'Diagonal Down-Left',   // 3 对角左下
    'Diagonal Down-Right', // 4 对角右下
    'Vertical-Right',      // 5 垂直右
    'Horizontal-Down',     // 6 水平下
    'Vertical-Left',       // 7 垂直左
    'Horizontal-Up'       // 8 水平上
  ];
  const MODE_CN = [
    '垂直', '水平', 'DC', '对角左下', '对角右下',
    '垂直右', '水平下', '垂直左', '水平上'
  ];

  // Z 序序号 z -> 宏块内局部坐标 (sx, sy)（spec §2 给定顺序）
  const ZX = [0, 1, 0, 1, 2, 3, 2, 3, 0, 1, 0, 1, 2, 3, 2, 3];
  const ZY = [0, 0, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 2, 2, 3, 3];
  // 局部坐标 (sx,sy)（索引 sy*4+sx）-> Z 序号（ZX/ZY 的逆表，与 spec 顺序逐格核对）
  const ZIDX = [0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15];

  // ---- 变换矩阵（spec §5）-------------------------------------------------
  const H = [
    1, 1, 1, 1,
    1, 1, -1, -1,
    1, -1, -1, 1,
    1, -1, 1, -1
  ];
  const C = [
    1, 1, 1, 1,
    2, 1, -1, -2,
    1, -1, -1, 1,
    1, -2, 2, -1
  ];
  const D = [
    5, 4, 5, 2,
    5, 2, -5, -4,
    5, -2, -5, 4,
    5, -4, 5, -2
  ];

  function nowMs() {
    return (typeof globalThis !== 'undefined' && globalThis.performance && globalThis.performance.now)
      ? globalThis.performance.now()
      : Date.now();
  }

  // ---- 网格 / 次序 / 可用性 ------------------------------------------------
  function buildGrid(W, H, mbSlices) {
    const NW = W >> 2;
    const NH = H >> 2;
    const MBW = W >> 4;
    const MBH = H >> 4;
    const n = NW * NH;
    const sliceOfBlock = new Array(n);
    const seqOfBlock = new Array(n);
    for (let by = 0; by < NH; by++) {
      for (let bx = 0; bx < NW; bx++) {
        const mbx = bx >> 2;
        const mby = by >> 2;
        sliceOfBlock[by * NW + bx] = mbSlices[mby * MBW + mbx];
      }
    }
    // 全局次序严格按运行循环：宏块光栅序 × 宏块内 Z 序（直接由 ZX/ZY 反推，避免逆表转置错误）
    for (let mby = 0; mby < MBH; mby++) {
      for (let mbx = 0; mbx < MBW; mbx++) {
        const mbi = mby * MBW + mbx;
        for (let z = 0; z < 16; z++) {
          const bx = mbx * 4 + ZX[z];
          const by = mby * 4 + ZY[z];
          seqOfBlock[by * NW + bx] = mbi * 16 + z;
        }
      }
    }
    return { W, H, NW, NH, MBW, MBH, sliceOfBlock, seqOfBlock };
  }

  /** 计算块 (bx,by) 的四个参考邻块可用性（三条件）。 */
  function availFlagsAt(grid, bx, by) {
    const { NW, NH, sliceOfBlock, seqOfBlock } = grid;
    const bi = by * NW + bx;
    const S = sliceOfBlock[bi];
    const curSeq = seqOfBlock[bi];
    const at = (nbx, nby) => {
      if (nbx < 0 || nby < 0 || nbx >= NW || nby >= NH) return false; // 1) 画幅内
      const ni = nby * NW + nbx;
      if (sliceOfBlock[ni] !== S) return false;                        // 2) 同 Slice
      return seqOfBlock[ni] < curSeq;                                 // 3) 严格更早
    };
    const L = at(bx - 1, by);
    const T = at(bx, by - 1);
    const TR = at(bx + 1, by - 1);
    const TL = at(bx - 1, by - 1);
    return { L, T, TR, TL, mask: (L ? 1 : 0) | (T ? 2 : 0) | (TR ? 4 : 0) | (TL ? 8 : 0) };
  }

  /** 各模式所需的可用性前提（spec §4 每模式标注）。 */
  function modePrereq(mode) {
    switch (mode) {
      case 0: return ['T'];
      case 1: return ['L'];
      case 2: return [];
      case 3: return ['T'];
      case 4: case 5: case 6: return ['T', 'L', 'TL'];
      case 7: return ['T'];
      case 8: return ['L'];
      default: return null;
    }
  }

  function modeAvailable(mode, a) {
    switch (mode) {
      case 0: return !!a.T;
      case 1: return !!a.L;
      case 2: return true;
      case 3: return !!a.T;
      case 4: case 5: case 6: return !!(a.T && a.L && a.TL);
      case 7: return !!a.T;
      case 8: return !!a.L;
      default: return false;
    }
  }

  function missingPrereqs(mode, a) {
    return (modePrereq(mode) || []).filter((k) => !a[k]);
  }

  /**
   * 从已重构帧 rec 收集 13 个参考像素并按 spec §3 补位。
   * 返回填充后的 L[4], T[4], TR[4], TL（供 9 种预测直接使用）。
   */
  function collectRefs(rec, W, grid, bx, by, avail) {
    const x0 = bx * 4;
    const y0 = by * 4;
    const L = [0, 0, 0, 0];
    const T = [0, 0, 0, 0];
    const TR = [0, 0, 0, 0];
    let TL = 128;

    if (avail.L) for (let y = 0; y < 4; y++) L[y] = rec[(y0 + y) * W + (x0 - 1)];
    if (avail.T) for (let x = 0; x < 4; x++) T[x] = rec[(y0 - 1) * W + (x0 + x)];
    if (avail.TR) for (let x = 0; x < 4; x++) TR[x] = rec[(y0 - 1) * W + (x0 + 4 + x)];
    if (avail.TL) TL = rec[(y0 - 1) * W + (x0 - 1)];

    // 补位规则（严格按 spec 顺序，判定一律用原始 avail 标志）
    if (avail.T && !avail.TR) {
      TR[0] = TR[1] = TR[2] = TR[3] = T[3];
    }
    if (!avail.T) {
      const v = avail.L ? L[0] : 128;
      T[0] = T[1] = T[2] = T[3] = v;
      TR[0] = TR[1] = TR[2] = TR[3] = v;
    }
    if (!avail.L) {
      const v = avail.T ? T[0] : 128;
      L[0] = L[1] = L[2] = L[3] = v;
    }
    if (!avail.TL) {
      TL = avail.T ? T[0] : (avail.L ? L[0] : 128);
    }
    return { L, T, TR, TL };
  }

  function buildContext(refs) {
    const { L, T, TR, TL } = refs;
    return {
      L, T, TR, TL,
      U: [T[0], T[1], T[2], T[3], TR[0], TR[1], TR[2], TR[3]],
      W: [L[3], L[2], L[1], L[0], TL, T[0], T[1], T[2], T[3]]
    };
  }

  // ---- 9 种预测（逐字实现 spec §4 公式，整数运算）-------------------------
  /**
   * @param {number} mode 0..8
   * @param {{L:number[],T:number[],TR:number[],TL:number,U:number[],W:number[]}} ctx
   * @param {{L:boolean,T:boolean}} avail 仅 DC 分情形需要原始 T/L 可用性
   * @param {Int16Array|number[]} out 长度 16，按 y*4+x 写入
   */
  function predictInto(mode, ctx, avail, out) {
    const { L, T, TR, TL, U, W } = ctx;
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = y * 4 + x;
        let v = 0;
        switch (mode) {
          case 0: // Vertical
            v = T[x];
            break;
          case 1: // Horizontal
            v = L[y];
            break;
          case 2: { // DC
            if (avail.T && avail.L) {
              v = (T[0] + T[1] + T[2] + T[3] + L[0] + L[1] + L[2] + L[3] + 4) >> 3;
            } else if (avail.T) {
              v = (T[0] + T[1] + T[2] + T[3] + 2) >> 2;
            } else if (avail.L) {
              v = (L[0] + L[1] + L[2] + L[3] + 2) >> 2;
            } else {
              v = 128;
            }
            break;
          }
          case 3: // Diagonal Down-Left
            if (x === 3 && y === 3) {
              v = (TR[2] + 3 * TR[3] + 2) >> 2;
            } else {
              const s = x + y;
              v = (U[s] + 2 * U[s + 1] + U[s + 2] + 2) >> 2;
            }
            break;
          case 4: { // Diagonal Down-Right
            const k = 4 + x - y;
            v = (W[k - 1] + 2 * W[k] + W[k + 1] + 2) >> 2;
            break;
          }
          case 5: { // Vertical-Right
            const z = 2 * x - y;
            if (z === 0 || z === 2 || z === 4 || z === 6) {
              const i4 = 4 + (z >> 1);
              v = (W[i4 - 1] + W[i4] + 1) >> 1;
            } else if (z === 1 || z === 3 || z === 5) {
              const i4 = 4 + (z >> 1);
              v = (W[i4 - 1] + 2 * W[i4] + W[i4 + 1] + 2) >> 2;
            } else if (z === -1) {
              v = (L[0] + 2 * TL + T[0] + 2) >> 2;
            } else if (z === -2) {
              v = (L[1] + 2 * L[0] + TL + 2) >> 2;
            } else { // z === -3
              v = (L[2] + 2 * L[1] + L[0] + 2) >> 2;
            }
            break;
          }
          case 6: { // Horizontal-Down
            const z = 2 * y - x;
            if (z === 0 || z === 2 || z === 4 || z === 6) {
              const i4 = 4 - (z >> 1);
              v = (W[i4] + W[i4 - 1] + 1) >> 1;
            } else if (z === 1 || z === 3 || z === 5) {
              const i4 = 4 - (z >> 1);
              v = (W[i4 + 1] + 2 * W[i4] + W[i4 - 1] + 2) >> 2;
            } else if (z === -1) {
              v = (L[0] + 2 * TL + T[0] + 2) >> 2;
            } else if (z === -2) {
              v = (TL + 2 * T[0] + T[1] + 2) >> 2;
            } else { // z === -3
              v = (T[0] + 2 * T[1] + T[2] + 2) >> 2;
            }
            break;
          }
          case 7: { // Vertical-Left
            if (y === 0 || y === 2) {
              const i0 = x + (y >> 1);
              v = (U[i0] + U[i0 + 1] + 1) >> 1;
            } else {
              const i0 = x + (y >> 1);
              v = (U[i0] + 2 * U[i0 + 1] + U[i0 + 2] + 2) >> 2;
            }
            break;
          }
          case 8: { // Horizontal-Up
            const z = x + 2 * y;
            if (z === 0 || z === 2 || z === 4) {
              const i0 = z >> 1;
              v = (L[i0] + L[i0 + 1] + 1) >> 1;
            } else if (z === 1 || z === 3) {
              const i0 = z >> 1;
              v = (L[i0] + 2 * L[i0 + 1] + L[i0 + 2] + 2) >> 2;
            } else if (z === 5) {
              v = (L[2] + 3 * L[3] + 2) >> 2;
            } else { // z > 5
              v = L[3];
            }
            break;
          }
          default:
            throw new EngineError(`未知预测模式 ${mode}`);
        }
        out[i] = v;
      }
    }
    return out;
  }

  function predictMode(mode, refs, avail) {
    const out = new Int16Array(16);
    predictInto(mode, buildContext(refs), avail, out);
    return out;
  }

  // ---- SATD / 整数变换 / 量化 / 逆变换重构 ---------------------------------
  /** out = K * M * K^T（4×4 行主序），K 不必对称。 */
  function transformTriple(M, K) {
    const KM = new Int32Array(16);
    for (let i = 0; i < 4; i++) {
      const ib = i * 4;
      for (let j = 0; j < 4; j++) {
        let s = 0;
        for (let k = 0; k < 4; k++) s += K[ib + k] * M[k * 4 + j];
        KM[ib + j] = s;
      }
    }
    const out = new Int32Array(16);
    for (let i = 0; i < 4; i++) {
      const ib = i * 4;
      for (let j = 0; j < 4; j++) {
        const jb = j * 4;
        let s = 0;
        for (let k = 0; k < 4; k++) s += KM[ib + k] * K[jb + k]; // K^T[k][j] = K[j][k]
        out[ib + j] = s;
      }
    }
    return out;
  }

  /** SATD = (sum |H R H^T| + 1) >> 1。 */
  function satdFromPred(orig4, pred) {
    const R = new Int16Array(16);
    for (let i = 0; i < 16; i++) R[i] = orig4[i] - pred[i];
    const T = transformTriple(R, H);
    let sum = 0;
    for (let i = 0; i < 16; i++) sum += Math.abs(T[i]);
    return (sum + 1) >> 1;
  }

  function clamp255(v) {
    return v < 0 ? 0 : (v > 255 ? 255 : v);
  }

  /**
   * 对一个 4×4 块做完整闭环编码重构（spec §5）。
   * @returns {{R:Int16Array,Y:Int32Array,Q:Int32Array,Yq:Int32Array,Z:Int32Array|null,Rhat:Int16Array,rec:Uint8Array,lossless:boolean}}
   */
  function encodeBlock(orig4, pred, qp, qstep) {
    const R = new Int16Array(16);
    for (let i = 0; i < 16; i++) R[i] = orig4[i] - pred[i];

    const Y = transformTriple(R, C);
    const Q = new Int32Array(16);
    const Yq = new Int32Array(16);
    let Z = null;
    let Rhat;
    let lossless = false;

    if (qp === 0) {
      // 严格无损：R_hat == R
      lossless = true;
      for (let i = 0; i < 16; i++) { Q[i] = Y[i]; Yq[i] = Y[i]; }
      Rhat = Int16Array.from(R);
    } else {
      const half = qstep >> 1; // floor(qstep / 2)
      for (let i = 0; i < 16; i++) {
        const y = Y[i];
        const a = y < 0 ? -y : y;
        const q = y === 0 ? 0 : (y < 0 ? -1 : 1) * Math.floor((a + half) / qstep);
        Q[i] = q;
        Yq[i] = q * qstep;
      }
      Z = transformTriple(Yq, D);
      Rhat = new Int16Array(16);
      for (let i = 0; i < 16; i++) {
        const z = Z[i];
        const a = z < 0 ? -z : z;
        Rhat[i] = z === 0 ? 0 : (z < 0 ? -1 : 1) * Math.floor((a + 200) / 400);
      }
    }

    const rec = new Uint8Array(16);
    for (let i = 0; i < 16; i++) rec[i] = clamp255(pred[i] + Rhat[i]);
    return { R, Y, Q, Yq, Z, Rhat, rec, lossless };
  }

  // ---- 整帧 Z 序闭环运行 ---------------------------------------------------
  /**
   * @param {{width:number,height:number,pixels:Uint8Array}} image
   * @param {{qp:number,lambda:number,mbSlices:number[],locked:Map<string,number>}} cfg 已由 config.normalizeConfig 规范化
   */
  function runEncode(image, cfg) {
    const t0 = nowMs();
    const W = image.width;
    const H = image.height;
    const orig = image.pixels;
    const grid = buildGrid(W, H, cfg.mbSlices);
    const { NW, NH, MBW, MBH } = grid;
    const nBlocks = NW * NH;
    const qstep = cfg.qp === 0 ? 1 : Math.max(1, Math.floor(Math.pow(2, (cfg.qp - 4) / 6.0) * 4 + 0.5));

    // 锁定模式前置校验（失败即拒绝，指出坐标与模式号）
    for (const [key, mode] of cfg.locked.entries()) {
      const comma = key.indexOf(',');
      const bx = parseInt(key.slice(0, comma), 10);
      const by = parseInt(key.slice(comma + 1), 10);
      const a = availFlagsAt(grid, bx, by);
      if (!modeAvailable(mode, a)) {
        const missing = missingPrereqs(mode, a);
        throw new EngineError(
          `锁定模式 ${mode}（${MODE_CN[mode]}）在块 (bx=${bx}, by=${by}) 不可用：缺少参考 ${missing.join('、')}`,
          { code: 'LOCKED_MODE_UNAVAILABLE', bx, by, mode, missing, avail: a }
        );
      }
    }

    const rec = new Uint8Array(W * H);       // 闭环重构帧（预测唯一像素来源）
    const predFrame = new Uint8Array(W * H); // 各块采用模式的预测帧（可视化用）
    const modeOfBlock = new Int8Array(nBlocks).fill(-1);
    const blocks = new Array(nBlocks);
    const blocksByBi = new Array(nBlocks);

    const predBuf = new Int16Array(16);
    const orig4 = new Uint8Array(16);
    let totalSatd = 0;
    let totalModeBits = 0;
    let orderIndex = 0;

    for (let mby = 0; mby < MBH; mby++) {
      for (let mbx = 0; mbx < MBW; mbx++) {
        const S = cfg.mbSlices[mby * MBW + mbx];
        for (let z = 0; z < 16; z++) {
          const sx = ZX[z];
          const sy = ZY[z];
          const bx = mbx * 4 + sx;
          const by = mby * 4 + sy;
          const bi = by * NW + bx;
          const x0 = bx * 4;
          const y0 = by * 4;

          const avail = availFlagsAt(grid, bx, by);
          const refs = collectRefs(rec, W, grid, bx, by, avail);
          const ctx = buildContext(refs);

          // MPM：左 / 上已定模式取较小值；不可用侧按 DC=2
          const leftMode = avail.L ? modeOfBlock[by * NW + (bx - 1)] : 2;
          const topMode = avail.T ? modeOfBlock[(by - 1) * NW + bx] : 2;
          const mpm = Math.min(leftMode, topMode);

          for (let i = 0; i < 16; i++) {
            orig4[i] = orig[(y0 + (i >> 2)) * W + (x0 + (i & 3))];
          }

          // 9 模式 SATD + 比特代价 RDO（同价取小号：升序严格小于）
          const candidates = new Array(9);
          let rdoMode = -1;
          let rdoCost = Infinity;
          for (let m = 0; m < 9; m++) {
            if (!modeAvailable(m, avail)) {
              candidates[m] = { mode: m, available: false, satd: null, bits: null, cost: null };
              continue;
            }
            predictInto(m, ctx, avail, predBuf);
            const satd = satdFromPred(orig4, predBuf);
            const bits = m === mpm ? 1 : 4;
            const cost = satd + cfg.lambda * bits;
            candidates[m] = { mode: m, available: true, satd, bits, cost };
            if (cost < rdoCost) { rdoCost = cost; rdoMode = m; }
          }

          // 锁定覆盖（已通过前置校验）
          const lockKey = bx + ',' + by;
          const locked = cfg.locked.has(lockKey);
          const lockMode = locked ? cfg.locked.get(lockKey) : null;
          const mode = locked ? lockMode : rdoMode;
          if (!modeAvailable(mode, avail)) {
            throw new EngineError(`块 (${bx},${by}) 采用模式 ${mode} 但参考不可用`, { bx, by, mode, avail });
          }

          predictInto(mode, ctx, avail, predBuf);
          const enc = encodeBlock(orig4, predBuf, cfg.qp, qstep);

          for (let yy = 0; yy < 4; yy++) {
            const rowRec = (y0 + yy) * W + x0;
            const rowPred = (y0 + yy) * W + x0;
            for (let xx = 0; xx < 4; xx++) {
              const i = yy * 4 + xx;
              rec[rowRec + xx] = enc.rec[i];
              predFrame[rowPred + xx] = predBuf[i] < 0 ? 0 : (predBuf[i] > 255 ? 255 : predBuf[i]);
            }
          }

          modeOfBlock[bi] = mode;
          const chosen = candidates[mode];
          const modeBits = mode === mpm ? 1 : 4;
          totalSatd += chosen.satd;
          totalModeBits += modeBits;

          const block = {
            order_index: orderIndex,
            bi, bx, by, z, sx, sy, mbx, mby,
            slice_id: S,
            avail_flags: { L: avail.L, T: avail.T, TR: avail.TR, TL: avail.TL },
            avail_mask: avail.mask,
            mpm,
            mode,
            mode_bits: modeBits,
            satd: chosen.satd,
            cost: chosen.cost,
            rdo_mode: rdoMode,
            rdo_cost: rdoCost,
            locked,
            lock_mode: lockMode,
            candidates,
            refs: { L: refs.L.slice(), T: refs.T.slice(), TR: refs.TR.slice(), TL: refs.TL },
            change: 0
          };
          blocks[orderIndex] = block;
          blocksByBi[bi] = block;
          orderIndex++;
        }
      }
    }

    // PSNR（整帧，重构 vs 原图）
    let se = 0;
    for (let i = 0; i < W * H; i++) {
      const d = orig[i] - rec[i];
      se += d * d;
    }
    const nPix = W * H;
    const psnr = se === 0 ? null : 10 * Math.log10((255 * 255 * nPix) / se);

    return {
      format: 'intra-mode-lab-report',
      width: W,
      height: H,
      qp: cfg.qp,
      lambda: cfg.lambda,
      qstep,
      psnr,
      mse: se / nPix,
      total_satd: totalSatd,
      total_mode_bits: totalModeBits,
      compute_ms: nowMs() - t0,
      mb_slices: cfg.mbSlices.slice(),
      locked_modes: Object.fromEntries(cfg.locked.entries()),
      blocks,
      blocksByBi,
      rec,
      predFrame,
      orig,
      grid
    };
  }

  /**
   * 对比上一次报告，标注每块的级联变化：
   * bit0(1)=模式变化；bit1(2)=重构像素变化。返回汇总。
   */
  function annotateDiff(prev, next) {
    const stats = { modeChangedBlocks: 0, recChangedBlocks: 0, changedBlocks: 0, changedPixels: 0 };
    if (!prev) {
      for (const b of next.blocks) b.change = 0;
      return stats;
    }
    const prevByBi = prev.blocksByBi;
    const W = next.width;
    for (const b of next.blocks) {
      const p = prevByBi[b.bi];
      let ch = 0;
      if (!p || p.mode !== b.mode) { ch |= 1; stats.modeChangedBlocks++; }
      let pix = 0;
      if (p) {
        for (let yy = 0; yy < 4; yy++) {
          const row = (b.by * 4 + yy) * W + b.bx * 4;
          for (let xx = 0; xx < 4; xx++) {
            if (prev.rec[row + xx] !== next.rec[row + xx]) pix++;
          }
        }
      } else {
        pix = 16;
      }
      if (pix > 0) { ch |= 2; stats.recChangedBlocks++; stats.changedPixels += pix; }
      b.change = ch;
      if (ch) stats.changedBlocks++;
    }
    return stats;
  }

  /** 供检查器重算某块在指定模式下的预测与 SATD（使用报告中已存的补位参考）。 */
  function replayCandidate(report, block, mode) {
    const avail = block.avail_flags;
    const refs = block.refs;
    const ctx = buildContext(refs);
    const pred = predictMode(mode, refs, avail);
    const orig4 = new Uint8Array(16);
    const x0 = block.bx * 4;
    const y0 = block.by * 4;
    for (let i = 0; i < 16; i++) {
      orig4[i] = report.orig[(y0 + (i >> 2)) * report.width + (x0 + (i & 3))];
    }
    const satd = satdFromPred(orig4, pred);
    const enc = encodeBlock(orig4, pred, report.qp, report.qstep);
    return { pred, satd, enc, ctx };
  }

  return {
    EngineError,
    MODE_NAMES,
    MODE_CN,
    ZX, ZY, ZIDX,
    H, C, D,
    qstepForQP: (qp) => (qp === 0 ? 1 : Math.max(1, Math.floor(Math.pow(2, (qp - 4) / 6.0) * 4 + 0.5))),
    buildGrid,
    availFlagsAt,
    modePrereq,
    modeAvailable,
    missingPrereqs,
    collectRefs,
    buildContext,
    predictInto,
    predictMode,
    transformTriple,
    satdFromPred,
    encodeBlock,
    runEncode,
    annotateDiff,
    replayCandidate
  };
});
