/*!
 * pose-corrective-field / src/field.js
 *
 * 自研角色表情修形场核心（无任何第三方库、无散点插值器）：
 *   - 包内规定的有限范围核：D 为四维平方距离，K(a,b) = max(0, 1 - D/R^2)^2
 *   - 对每个顶点的每个分量，以全部标定姿势为样本联立 K(pi,pj) · c = d
 *     （位移漏填按 0 参与；K 对所有分量共用，一次消元、多右端回代）
 *   - 秩揭示高斯消元（部分主元）：不可逆时给出一组线性相关样本
 *   - 标定残差核对、当前姿态求值
 *   - BigInt + Bareiss 精确求解，导出坐标一律为约分分数
 *
 * 同时支持浏览器经典脚本（window.PoseField）与 Node CJS（module.exports）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PoseField = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LIMITS = Object.freeze({
    CONTROL_MIN: -32,
    CONTROL_MAX: 32,
    RADIUS_MIN: 1,
    RADIUS_MAX: 64,
    MAX_POSES: 48,
    MAX_VERTICES: 4096,
  });

  /** 主元阈值。K 对角恒为 1、所有元素落在 [0,1]，用绝对阈值即可识别精确/近精确相关。 */
  const PIVOT_EPS = 1e-11;
  /** 相关向量支撑判定阈值（相对最大系数）。 */
  const DEP_SUPPORT_REL = 1e-7;
  /** 标定还原残差的通过线（双精度下正常解通常在 1e-12 量级）。 */
  const CALIB_PASS_EPS = 1e-8;

  function isIntNumber(x) {
    return typeof x === 'number' && Number.isFinite(x) && Math.trunc(x) === x;
  }

  function clampInt(v, lo, hi) {
    if (!isIntNumber(v)) v = Math.round(Number(v));
    if (!Number.isFinite(v)) v = lo;
    return Math.max(lo, Math.min(hi, v));
  }

  class FieldError extends Error {
    constructor(code, message, extra) {
      super(message);
      this.name = 'FieldError';
      this.code = code;
      if (extra) Object.assign(this, extra);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 输入规范化与校验                                                      */
  /* ------------------------------------------------------------------ */

  function fail(path, message) {
    throw new FieldError('INVALID_DATA', `${path}：${message}`);
  }

  function asInt4(v, path, lo, hi) {
    if (!Array.isArray(v) || v.length !== 4) fail(path, '必须是含 4 个整数的数组');
    return v.map((x, k) => {
      if (!isIntNumber(x)) fail(`${path}[${k}]`, `必须是整数，收到 ${JSON.stringify(x)}`);
      if (x < lo || x > hi) fail(`${path}[${k}]`, `整数必须在 [${lo}, ${hi}] 内，收到 ${x}`);
      return x;
    });
  }

  /**
   * 把导入的原始 JSON 规范化为内部文档。
   * 重复的同一顶点位移项按分量求和合并；所有错误都带文件内对象与索引。
   */
  function normalizeDocument(raw, sourceName) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new FieldError('INVALID_DATA', '文件根节点必须是 JSON 对象');
    }
    const { vertices, faces, radius, controls, poses } = raw;

    if (!Array.isArray(vertices) || vertices.length === 0) fail('vertices', '必须是非空顶点数组');
    if (vertices.length > LIMITS.MAX_VERTICES) {
      fail('vertices', `最多 ${LIMITS.MAX_VERTICES} 个顶点，收到 ${vertices.length}`);
    }
    const V = vertices.length;
    const verts = vertices.map((p, i) => {
      if (!Array.isArray(p) || p.length !== 3) fail(`vertices[${i}]`, '必须是 3 个整数坐标 [x,y,z]');
      return p.map((x, c) => {
        if (!isIntNumber(x)) fail(`vertices[${i}][${c}]`, `基础坐标必须是整数，收到 ${JSON.stringify(x)}`);
        return x;
      });
    });

    if (!Array.isArray(faces) || faces.length === 0) fail('faces', '必须是非空三角面数组');
    const faceList = faces.map((f, i) => {
      if (!Array.isArray(f) || f.length !== 3) fail(`faces[${i}]`, '必须是含 3 个顶点编号的三角形');
      return f.map((idx, k) => {
        if (!isIntNumber(idx)) fail(`faces[${i}][${k}]`, `顶点编号必须是整数，收到 ${JSON.stringify(idx)}`);
        if (idx < 0 || idx >= V) fail(`faces[${i}][${k}]`, `顶点编号 ${idx} 越界（合法范围 0..${V - 1}）`);
        return idx;
      });
    });

    if (!isIntNumber(radius)) fail('radius', `必须是整数半径 R（[${LIMITS.RADIUS_MIN},${LIMITS.RADIUS_MAX}]）`);
    if (radius < LIMITS.RADIUS_MIN || radius > LIMITS.RADIUS_MAX) {
      fail('radius', `半径必须在 [${LIMITS.RADIUS_MIN},${LIMITS.RADIUS_MAX}] 内，收到 ${radius}`);
    }

    const curControls = asInt4(controls, 'controls', LIMITS.CONTROL_MIN, LIMITS.CONTROL_MAX);

    if (!Array.isArray(poses)) fail('poses', '必须是标定姿势数组');
    if (poses.length > LIMITS.MAX_POSES) fail('poses', `最多 ${LIMITS.MAX_POSES} 个标定姿势，收到 ${poses.length}`);

    const poseList = poses.map((p, i) => {
      if (!p || typeof p !== 'object') fail(`poses[${i}]`, '必须是对象');
      const id = p.id;
      if (id === undefined || id === null || (typeof id !== 'number' && typeof id !== 'string')) {
        fail(`poses[${i}].id`, '必须有编号 id（数字或字符串）');
      }
      const ctrls = asInt4(p.controls, `poses[${i}].controls`, LIMITS.CONTROL_MIN, LIMITS.CONTROL_MAX);
      if (!Array.isArray(p.delta)) fail(`poses[${i}].delta`, '必须是 [顶点编号, dx, dy, dz] 数组（可为空）');

      // 按顶点合并（同一顶点出现多项时求和），保持稀疏、按顶点编号排序。
      const merged = new Map();
      p.delta.forEach((e, j) => {
        if (!Array.isArray(e) || e.length !== 4) {
          fail(`poses[${i}].delta[${j}]`, '每项必须是 [顶点编号, dx, dy, dz]');
        }
        const [v, dx, dy, dz] = e;
        if (!isIntNumber(v)) fail(`poses[${i}].delta[${j}][0]`, '顶点编号必须是整数');
        if (v < 0 || v >= V) fail(`poses[${i}].delta[${j}][0]`, `顶点编号 ${v} 越界（合法范围 0..${V - 1}）`);
        [dx, dy, dz].forEach((d, c) => {
          if (!isIntNumber(d)) fail(`poses[${i}].delta[${j}][${c + 1}]`, `位移分量必须是整数，收到 ${JSON.stringify(d)}`);
        });
        const prev = merged.get(v);
        if (prev) {
          prev[1] += dx; prev[2] += dy; prev[3] += dz;
        } else {
          merged.set(v, [v, dx, dy, dz]);
        }
      });
      const delta = Array.from(merged.values()).sort((a, b) => a[0] - b[0]);
      return { id, controls: ctrls, delta };
    });

    return {
      sourceName: sourceName || 'imported.json',
      vertices: verts,
      faces: faceList,
      radius,
      controls: curControls,
      poses: poseList,
    };
  }

  function cloneDocument(doc) {
    return JSON.parse(JSON.stringify(doc));
  }

  /* ------------------------------------------------------------------ */
  /* 有限范围核                                                            */
  /* ------------------------------------------------------------------ */

  /** 四维平方距离 D = Σ (a_k - b_k)^2（控制量均为整数，结果为精确整数）。 */
  function sqDist4(a, b) {
    let d = 0;
    for (let k = 0; k < 4; k++) {
      const t = a[k] - b[k];
      d += t * t;
    }
    return d;
  }

  /**
   * 规定核 K(a,b) = max(0, 1 - D/R^2)^2。
   * 用整数比较处理支撑边界：D >= R^2 时严格为 0（含 D == R^2）。
   */
  function kernelValue(a, b, R) {
    const D = sqDist4(a, b);
    const R2 = R * R;
    if (D >= R2) return 0;
    const q = 1 - D / R2;
    return q * q;
  }

  /** n×n 核矩阵（Float64 行主序，对称）。 */
  function kernelMatrix(poseControlsList, R) {
    const n = poseControlsList.length;
    const K = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      K[i * n + i] = 1; // D=0 ⇒ K=1
      for (let j = i + 1; j < n; j++) {
        const k = kernelValue(poseControlsList[i], poseControlsList[j], R);
        K[i * n + j] = k;
        K[j * n + i] = k;
      }
    }
    return K;
  }

  /** 当前控制量对各标定样本的核权重 k(cur, p_j)。 */
  function kernelWeights(cur, poseControlsList, R) {
    const n = poseControlsList.length;
    const w = new Float64Array(n);
    for (let j = 0; j < n; j++) w[j] = kernelValue(cur, poseControlsList[j], R);
    return w;
  }

  /** 当前姿态是否落在至少一个样本的有限范围内（权重非零）。 */
  function countInRange(cur, poseControlsList, R) {
    let count = 0;
    for (const pc of poseControlsList) if (kernelValue(cur, pc, R) > 0) count++;
    return count;
  }

  /* ------------------------------------------------------------------ */
  /* 秩揭示联立求解                                                         */
  /* ------------------------------------------------------------------ */

  /**
   * 在第 k 列主元缺失时，从已消元的上三角工作矩阵中提取一组依赖关系。
   * 不做列交换，因此 x 的下标直接对应原始标定姿势序号。
   * 取 x[k]=1，回代求出 x[0..k-1]；x[k+1..] 置 0。
   */
  function extractCorrelation(A, n, k) {
    const x = new Float64Array(n);
    x[k] = 1;
    for (let i = k - 1; i >= 0; i--) {
      let s = A[i * n + k];
      for (let j = i + 1; j < k; j++) s += A[i * n + j] * x[j];
      const diag = A[i * n + i];
      if (Math.abs(diag) < PIVOT_EPS) {
        // 理论上不会发生（前面的主元都通过了阈值）；保守返回 k 自身。
        return { indices: [k], coefficients: [1], vector: Array.from(x) };
      }
      x[i] = -s / diag;
    }
    let mx = 0;
    for (let i = 0; i <= k; i++) mx = Math.max(mx, Math.abs(x[i]));
    if (mx === 0) mx = 1;
    const indices = [];
    const coefficients = [];
    for (let i = 0; i <= k; i++) {
      if (Math.abs(x[i]) > DEP_SUPPORT_REL * mx) {
        indices.push(i);
        coefficients.push(x[i] / mx);
      }
    }
    return { indices, coefficients, vector: Array.from(x) };
  }

  /**
   * 同时求解 K · C = B 的全部 m 个右端列。
   * @param {Float64Array} K n×n 核矩阵（行主序）
   * @param {Float64Array} B n×m 标定位移矩阵（行主序：B[i*m+q] 为姿势 i 第 q 个输出分量）
   * @returns {{ok:true,C:Float64Array(n*m),minPivot:number} | {ok:false,correlated:object}}
   */
  function solveSystem(K, B, n, m) {
    const A = Float64Array.from(K);
    const W = Float64Array.from(B); // 增广右端工作区（随行交换/消元同步变换）
    let minPivot = Infinity;

    for (let k = 0; k < n; k++) {
      let p = k;
      let best = Math.abs(A[k * n + k]);
      for (let i = k + 1; i < n; i++) {
        const v = Math.abs(A[i * n + k]);
        if (v > best) { best = v; p = i; }
      }
      if (best < PIVOT_EPS) {
        return { ok: false, correlated: extractCorrelation(A, n, k) };
      }
      if (best < minPivot) minPivot = best;

      if (p !== k) {
        for (let j = 0; j < n; j++) {
          const t = A[k * n + j]; A[k * n + j] = A[p * n + j]; A[p * n + j] = t;
        }
        for (let q = 0; q < m; q++) {
          const t = W[k * m + q]; W[k * m + q] = W[p * m + q]; W[p * m + q] = t;
        }
      }

      const piv = A[k * n + k];
      for (let i = k + 1; i < n; i++) {
        const f = A[i * n + k] / piv;
        A[i * n + k] = f; // 记录乘子（此处无需再用 L，右端已前消）
        if (f !== 0) {
          for (let j = k + 1; j < n; j++) A[i * n + j] -= f * A[k * n + j];
          for (let q = 0; q < m; q++) W[i * m + q] -= f * W[k * m + q];
        }
      }
    }

    // 回代：C[i*m+q] 为姿势 i 对输出 q 的系数
    const C = new Float64Array(n * m);
    for (let q = 0; q < m; q++) {
      for (let i = n - 1; i >= 0; i--) {
        let s = W[i * m + q];
        for (let j = i + 1; j < n; j++) s -= A[i * n + j] * C[j * m + q];
        C[i * m + q] = s / A[i * n + i];
      }
    }
    return { ok: true, C, minPivot };
  }

  /** 由规范化文档构造 n×(3V) 右端矩阵；漏填位移天然为 0。 */
  function buildRHS(doc) {
    const n = doc.poses.length;
    const V = doc.vertices.length;
    const m = 3 * V;
    const B = new Float64Array(n * m);
    doc.poses.forEach((pose, i) => {
      for (const e of pose.delta) {
        const v = e[0];
        B[i * m + v * 3] = e[1];
        B[i * m + v * 3 + 1] = e[2];
        B[i * m + v * 3 + 2] = e[3];
      }
    });
    return B;
  }

  /**
   * 完整求解一个文档的修形场。
   * 成功时返回系数 C 与每个标定姿势的最大还原残差；失败时返回相关样本。
   */
  function computeField(doc) {
    const n = doc.poses.length;
    const V = doc.vertices.length;
    const m = 3 * V;
    if (n === 0) {
      return {
        ok: true, empty: true, n: 0, V, m,
        K: new Float64Array(0), B: new Float64Array(0),
        C: new Float64Array(0), residuals: new Float64Array(0), maxResidual: 0, minPivot: Infinity,
      };
    }
    const controlsList = doc.poses.map((p) => p.controls);
    const K = kernelMatrix(controlsList, doc.radius);
    const B = buildRHS(doc);
    const sys = solveSystem(K, B, n, m);
    if (!sys.ok) return { ok: false, n, V, m, K, correlated: sys.correlated };

    const residuals = calibrationResiduals(K, sys.C, B, n, m);
    let maxResidual = 0;
    for (let i = 0; i < n; i++) if (residuals[i] > maxResidual) maxResidual = residuals[i];
    return {
      ok: true, empty: false, n, V, m, K, B, C: sys.C,
      residuals, maxResidual, minPivot: sys.minPivot,
    };
  }

  /** 逐标定姿势核对：在该姿势控制量处重算位移，与（零填充的）标定位移比较。 */
  function calibrationResiduals(K, C, B, n, m) {
    const res = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let mx = 0;
      for (let q = 0; q < m; q++) {
        let hat = 0;
        for (let j = 0; j < n; j++) hat += K[i * n + j] * C[j * m + q];
        const e = Math.abs(hat - B[i * m + q]);
        if (e > mx) mx = e;
      }
      res[i] = mx;
    }
    return res;
  }

  /** 用已解出的系数在当前控制量处求值，返回 V*3 的当前坐标（基础整数坐标 + 位移）。 */
  function evaluatePositions(doc, C, cur) {
    const n = doc.poses.length;
    const V = doc.vertices.length;
    const m = 3 * V;
    const w = kernelWeights(cur, doc.poses.map((p) => p.controls), doc.radius);
    const pos = new Float64Array(V * 3);
    for (let v = 0; v < V; v++) {
      for (let c = 0; c < 3; c++) {
        const q = v * 3 + c;
        let s = doc.vertices[v][c];
        for (let j = 0; j < n; j++) s += w[j] * C[j * m + q];
        pos[q] = s;
      }
    }
    return pos;
  }

  /** 只取某个顶点的数值位移/坐标（供顶点核对面板）。 */
  function vertexNumeric(doc, C, cur, v) {
    const pos = evaluatePositions(doc, C, cur);
    return {
      position: [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]],
      displacement: [
        pos[v * 3] - doc.vertices[v][0],
        pos[v * 3 + 1] - doc.vertices[v][1],
        pos[v * 3 + 2] - doc.vertices[v][2],
      ],
    };
  }

  /* ------------------------------------------------------------------ */
  /* 精确约分分数（BigInt + Bareiss 分数消元）                              */
  /* ------------------------------------------------------------------ */

  function bigGcd(a, b) {
    if (a < 0n) a = -a;
    if (b < 0n) b = -b;
    while (b !== 0n) { const t = a % b; a = b; b = t; }
    return a === 0n ? 1n : a;
  }

  /** 构造规范化分数 {n:BigInt, d:BigInt>0}，自动约分。 */
  function frac(n, d) {
    if (d === 0n) throw new FieldError('FRACTION', '分数分母为零');
    if (d < 0n) { n = -n; d = -d; }
    const g = bigGcd(n, d);
    return { n: n / g, d: d / g };
  }

  const Frac = {
    ofInt(x) { return frac(BigInt(x), 1n); },
    add(a, b) { return frac(a.n * b.d + b.n * a.d, a.d * b.d); },
    sub(a, b) { return frac(a.n * b.d - b.n * a.d, a.d * b.d); },
    mul(a, b) { return frac(a.n * b.n, a.d * b.d); },
    scale(a, k) { return frac(a.n * BigInt(k), a.d); },
    text(a) { return a.d === 1n ? a.n.toString() : `${a.n.toString()}/${a.d.toString()}`; },
    number(a) { return Number(a.n) / Number(a.d); },
  };

  /**
   * 核的整数缩放形式：K(a,b) = Aint(a,b) / R^4，
   * 其中 Aint = (R^2 - D)^2（D < R^2），否则 0。
   * 方程 K·w = kcur 两边同乘 R^4 后变为整数方程 Aint·w = bint。
   */
  function scaledKernelInt(a, b, R) {
    const D = sqDist4(a, b);
    const R2 = R * R;
    if (D >= R2) return 0n;
    const s = BigInt(R2 - D);
    return s * s;
  }

  /**
   * Bareiss 分数自由高斯消元（带行选主元、精确除法），返回分数解 w。
   * 矩阵精确奇异时返回 null。
   */
  function bareissSolve(A0, b0) {
    const n = A0.length;
    if (n === 0) return [];
    const M = A0.map((row, i) => row.slice().concat([b0[i]]));
    let prev = 1n;
    for (let k = 0; k < n - 1; k++) {
      let p = k;
      while (p < n && M[p][k] === 0n) p++;
      if (p === n) return null;
      if (p !== k) { const t = M[k]; M[k] = M[p]; M[p] = t; }
      const piv = M[k][k];
      for (let i = k + 1; i < n; i++) {
        const aik = M[i][k];
        for (let j = k + 1; j <= n; j++) {
          const num = M[i][j] * piv - aik * M[k][j];
          if (num % prev !== 0n) {
            // 理论上 Bareiss 递推保证整除；若触发说明选主元变体下需要回退到分数消元。
            throw new FieldError('EXACT_SOLVE', 'Bareiss 精确除法失败');
          }
          M[i][j] = num / prev;
        }
        M[i][k] = 0n;
      }
      prev = piv;
    }
    const w = new Array(n);
    for (let i = n - 1; i >= 0; i--) {
      let f = { n: M[i][n], d: 1n };
      for (let j = i + 1; j < n; j++) {
        const term = Frac.mul({ n: M[i][j], d: 1n }, w[j]);
        f = Frac.sub(f, term);
      }
      w[i] = Frac.mul(f, { n: 1n, d: M[i][i] });
    }
    return w;
  }

  /** 精确求当前姿态下的对偶权重 w = K^{-1}·kcur（K 对称，位移 = Σ_i d_i·w_i）。 */
  function exactWeights(doc, cur) {
    const n = doc.poses.length;
    if (n === 0) return [];
    const R = doc.radius;
    const controlsList = doc.poses.map((p) => p.controls);
    const A = controlsList.map((a) => controlsList.map((b) => scaledKernelInt(a, b, R)));
    const b = controlsList.map((a) => scaledKernelInt(a, cur, R));
    const w = bareissSolve(A, b);
    if (w === null) throw new FieldError('SINGULAR', '核矩阵精确奇异，无法计算分数坐标');
    return w;
  }

  /** 某顶点在当前姿态下的精确位移分数与绝对坐标分数。 */
  function exactVertex(doc, cur, v, w) {
    const weights = w || exactWeights(doc, cur);
    const disp = [Frac.ofInt(0), Frac.ofInt(0), Frac.ofInt(0)];
    doc.poses.forEach((pose, i) => {
      for (const e of pose.delta) {
        if (e[0] === v) {
          disp[0] = Frac.add(disp[0], Frac.scale(weights[i], e[1]));
          disp[1] = Frac.add(disp[1], Frac.scale(weights[i], e[2]));
          disp[2] = Frac.add(disp[2], Frac.scale(weights[i], e[3]));
        }
      }
    });
    const base = doc.vertices[v];
    const coord = [
      Frac.add(Frac.ofInt(base[0]), disp[0]),
      Frac.add(Frac.ofInt(base[1]), disp[1]),
      Frac.add(Frac.ofInt(base[2]), disp[2]),
    ];
    return { disp, coord };
  }

  /** 全部顶点的精确分数位移/坐标（导出用）。 */
  function exactAllVertices(doc, cur) {
    const w = exactWeights(doc, cur);
    const V = doc.vertices.length;
    const coord = new Array(V);
    const disp = new Array(V);
    for (let v = 0; v < V; v++) {
      const r = exactVertex(doc, cur, v, w);
      coord[v] = r.coord;
      disp[v] = r.disp;
    }
    return { w, coord, disp };
  }

  /** 前 count 个顶点的分数坐标预览行（文本）。 */
  function fractionPreviewLines(doc, cur, count) {
    const w = exactWeights(doc, cur);
    const lines = [];
    const n = Math.min(count, doc.vertices.length);
    for (let v = 0; v < n; v++) {
      const r = exactVertex(doc, cur, v, w);
      lines.push(`v${v}  (${r.coord.map(Frac.text).join(', ')})`);
    }
    return lines;
  }

  /** 生成 OBJ 文本：坐标为约分分数，面保持原绕序（OBJ 编号从 1 开始）。 */
  function buildOBJ(doc, cur) {
    const { coord } = exactAllVertices(doc, cur);
    const out = [];
    out.push('# Pose Corrective Field 校样导出');
    out.push('# 坐标 = 基础整数网格 + 最新有效位移；每个坐标均为约分分数（p/q，分母为 1 时写整数）');
    out.push(`# source=${doc.sourceName || 'imported'}  R=${doc.radius}  controls=[${cur.join(',')}]`);
    out.push('o pose_corrective');
    for (let v = 0; v < doc.vertices.length; v++) {
      out.push(`v ${coord[v].map(Frac.text).join(' ')}`);
    }
    for (const f of doc.faces) out.push(`f ${f[0] + 1} ${f[1] + 1} ${f[2] + 1}`);
    return out.join('\n') + '\n';
  }

  /** 生成分数 JSON：绝对坐标 + 逐分量位移，全部为约分分数字符串。 */
  function buildFractionJSON(doc, cur) {
    const { coord, disp } = exactAllVertices(doc, cur);
    return JSON.stringify({
      format: 'pose-corrective-fraction-export/v1',
      source: doc.sourceName || null,
      radius: doc.radius,
      controls: cur.slice(),
      note: 'vertices 为基础网格加最新有效位移后的绝对坐标（约分分数 p/q 字符串）；displacements 为对应逐分量位移分数。',
      vertices: coord.map((row) => row.map(Frac.text)),
      displacements: disp.map((row) => row.map(Frac.text)),
      faces: doc.faces.map((f) => f.slice()),
    }, null, 2) + '\n';
  }

  function formatSci(x) {
    if (!Number.isFinite(x)) return '—';
    if (x === 0) return '0';
    if (Math.abs(x) >= 1e-4 && Math.abs(x) < 1e4) return x.toPrecision(4);
    return x.toExponential(2);
  }

  return {
    LIMITS, PIVOT_EPS, CALIB_PASS_EPS, FieldError,
    isIntNumber, clampInt,
    normalizeDocument, cloneDocument,
    sqDist4, kernelValue, kernelMatrix, kernelWeights, countInRange,
    solveSystem, buildRHS, computeField, calibrationResiduals,
    evaluatePositions, vertexNumeric,
    bigGcd, frac, Frac, scaledKernelInt, bareissSolve,
    exactWeights, exactVertex, exactAllVertices, fractionPreviewLines,
    buildOBJ, buildFractionJSON, formatSci,
  };
});
