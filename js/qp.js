/* Impulse Islands — projection QP core.
 *
 * Solves
 *     minimize   1/2 * || x - z ||^2
 *     subject to a_i . x  = 0     (equality rows)
 *                a_i . x >= 0     (inequality rows)
 *
 * for a target z, returning the closest feasible x and multipliers lambda
 * with x = z + sum_i lambda_i a_i, lambda_i >= 0 on inequalities and
 * lambda_i (a_i . x) = 0 (complementarity).
 *
 * The Lagrangian of this projection gives x = z + A^T lambda, so the
 * multipliers solve the non-negative least-squares problem
 *
 *     minimize || A^T lambda + z ||    subject to lambda_i >= 0,
 *
 * which the Lawson–Hanson NNLS algorithm solves by an active-set iteration.
 * Each inner iteration solves the least-squares problem on the passive set
 * exactly and then moves along the segment from the current multiplier
 * vector to that solution, stopping at the first component that would turn
 * negative. Every such move is non-expansive towards the exact solution, so
 * the residual norm never increases and the loop terminates even on
 * rank-deficient (duplicated) data.
 *
 * The least-squares subproblem is solved with a thin-QR factor of the passive
 * rows maintained incrementally: a reorthogonalised Gram–Schmidt step appends
 * a column and a chain of Givens rotations removes one. No normal equations
 * are formed, so nearly parallel and badly scaled rows stay accurate.
 * Rows are sorted into a canonical lexicographic order first, which makes the
 * result independent of the order rows are listed in the project; dependent
 * rows never join the basis and receive a zero multiplier.
 *
 * Everything is plain floating-point arithmetic on typed arrays; no QP solver
 * and no physics engine is called.
 */
(function (root) {
  'use strict';

  const EPS_VIOL = 1e-13;   // relative tolerance for "row satisfied" (outer loop)
  const EPS_MULT = 1e-13;   // relative tolerance for "multiplier non-negative"
  const EPS_DEP = 1e-9;     // Gram–Schmidt residual below this = dependent row
  const EPS_DROP = 1e-15;   // multiplier at or below this leaves the passive set

  /**
   * @param {Float64Array[]} rows   constraint normals
   * @param {Uint8Array}     eq     eq[i] = 1 marks an equality row
   * @param {Float64Array}   z      target vector
   * @returns {{x: Float64Array, lambda: Float64Array, status: string, iterations: number}}
   */
  function projectQP(rows, eq, z) {
    const m = rows.length;
    const d = z.length;
    const out = { x: new Float64Array(d), lambda: new Float64Array(m), status: 'ok', iterations: 0 };
    if (m === 0) { out.x.set(z); return out; }

    let zmax = 0;
    for (let k = 0; k < d; k++) { const a = Math.abs(z[k]); if (a > zmax) zmax = a; }
    const invZ = zmax > 0 ? 1 / zmax : 1;

    // ---- normalize rows, drop all-zero rows ------------------------------
    const unit = new Array(m);
    const norm = new Float64Array(m);
    const live = new Uint8Array(m);
    for (let i = 0; i < m; i++) {
      const row = rows[i];
      let s = 0;
      for (let k = 0; k < d; k++) s += row[k] * row[k];
      s = Math.sqrt(s);
      norm[i] = s;
      if (!(s > 0)) continue;
      const u = new Float64Array(d);
      for (let k = 0; k < d; k++) u[k] = row[k] / s;
      unit[i] = u;
      live[i] = 1;
    }

    // ---- canonical row order (lexicographic on the unit normals) ---------
    const order = [];
    for (let i = 0; i < m; i++) if (live[i]) order.push(i);
    order.sort((i, j) => {
      const a = unit[i], b = unit[j];
      for (let k = 0; k < d; k++) {
        if (a[k] < b[k]) return -1;
        if (a[k] > b[k]) return 1;
      }
      return i - j;
    });

    // ---- passive-set storage --------------------------------------------
    // q holds orthonormal columns (column-major); r[i*cap+j] = <row_i, q_j>.
    const cap = order.length;
    const q = new Float64Array(d * Math.max(cap, 1));
    const r = new Float64Array(cap * Math.max(cap, 1));
    const t = new Float64Array(cap);        // t = Q^T z (scaled target)
    const passive = new Int32Array(cap);    // row ids in basis order
    const isPassive = new Uint8Array(m);
    const blocked = new Uint8Array(m);      // numerically dependent rows
    const lambdaB = new Float64Array(cap);  // multipliers of the passive rows
    const gs = new Float64Array(cap);
    let n = 0;

    const zs = new Float64Array(d);
    for (let k = 0; k < d; k++) zs[k] = z[k] * invZ;
    const resid = new Float64Array(d); // zs + A^T lambda

    // Append row `id` as an orthonormal basis column. False if dependent.
    function append(id) {
      const res = Float64Array.from(unit[id]);
      for (let pass = 0; pass < 2; pass++) {
        for (let j = 0; j < n; j++) {
          const off = j * d;
          let s = 0;
          for (let k = 0; k < d; k++) s += res[k] * q[off + k];
          if (pass === 0) gs[j] = s; else gs[j] += s;
          if (s !== 0) for (let k = 0; k < d; k++) res[k] -= s * q[off + k];
        }
      }
      let nn = 0;
      for (let k = 0; k < d; k++) nn += res[k] * res[k];
      nn = Math.sqrt(nn);
      if (!(nn > EPS_DEP)) return false;
      const off = n * d;
      for (let k = 0; k < d; k++) q[off + k] = res[k] / nn;
      for (let j = 0; j < n; j++) r[j * cap + n] = gs[j];
      r[n * cap + n] = nn;
      passive[n] = id;
      isPassive[id] = 1;
      lambdaB[n] = 0;
      n++;
      return true;
    }

    // Remove the passive column at position `k` (Givens downdate).
    function remove(k) {
      isPassive[passive[k]] = 0;
      const cols = n;
      for (let i = 0; i < cols; i++) {
        for (let j = k; j < cols - 1; j++) r[i * cap + j] = r[i * cap + j + 1];
      }
      for (let i = k; i < cols - 1; i++) {
        const a = r[(i + 1) * cap + i];
        const b = r[i * cap + i];
        if (a === 0) continue;
        const h = Math.hypot(a, b);
        const c = b / h, s = a / h;
        for (let j = i; j < cols - 1; j++) {
          const x0 = r[i * cap + j], x1 = r[(i + 1) * cap + j];
          r[i * cap + j] = c * x0 + s * x1;
          r[(i + 1) * cap + j] = -s * x0 + c * x1;
        }
        const o1 = i * d, o2 = (i + 1) * d;
        for (let kk = 0; kk < d; kk++) {
          const x0 = q[o1 + kk], x1 = q[o2 + kk];
          q[o1 + kk] = c * x0 + s * x1;
          q[o2 + kk] = -s * x0 + c * x1;
        }
        const t0 = t[i], t1 = t[i + 1];
        t[i] = c * t0 + s * t1;
        t[i + 1] = -s * t0 + c * t1;
      }
      for (let j = k; j < cols - 1; j++) {
        passive[j] = passive[j + 1];
        lambdaB[j] = lambdaB[j + 1];
      }
      lambdaB[cols - 1] = 0;
      n = cols - 1;
    }

    function computeT() {
      for (let j = 0; j < n; j++) {
        const off = j * d;
        let s = 0;
        for (let k = 0; k < d; k++) s += q[off + k] * zs[k];
        t[j] = s;
      }
    }

    // Exact least-squares multipliers on the passive set.
    // With A_basis = R^T Q, stationarity is Q^T (zs + A^T lambda) = 0, i.e.
    // t + R lambda = 0. R is upper triangular: back substitution.
    function lsMultipliers(nu) {
      for (let i = n - 1; i >= 0; i--) {
        let s = -t[i];
        for (let j = i + 1; j < n; j++) s -= r[i * cap + j] * nu[j];
        nu[i] = s / r[i * cap + i];
      }
    }

    // Residual w = zs + A^T lambda. Since A_i = sum_j R[j][i] q_j
    // (row i of the passive block), A^T lambda = Q (R lambda): the multipliers
    // act through the triangular factor, not directly on the basis vectors.
    function computeResidual() {
      resid.set(zs);
      if (n === 0) return;
      for (let j = 0; j < n; j++) {
        let u = 0;
        for (let i = 0; i < n; i++) u += r[j * cap + i] * lambdaB[i];
        if (u === 0) continue;
        const off = j * d;
        for (let k = 0; k < d; k++) resid[k] += u * q[off + k];
      }
    }

    // ---- seed the passive set with the equality rows ---------------------
    for (const id of order) {
      if (!eq[id]) continue;
      if (!append(id)) blocked[id] = 1; // redundant equality row: implied
    }
    computeT();
    const nu = new Float64Array(cap);
    if (n > 0) {
      lsMultipliers(nu);
      for (let j = 0; j < n; j++) lambdaB[j] = nu[j];
    }
    computeResidual();

    // ---- Lawson–Hanson NNLS ---------------------------------------------
    let iter = 0;
    const maxIter = 40 * m + 400;
    let status = 'ok';

    outer:
    for (;;) {
      if (iter++ > maxIter) { status = 'maxiter'; break; }

      // 1. Most violated inactive row (a_i . resid < 0 breaks a_i >= 0).
      let worst = -EPS_VIOL;
      let worstId = -1;
      for (const id of order) {
        if (isPassive[id] || blocked[id]) continue;
        const a = unit[id];
        let s = 0;
        for (let k = 0; k < d; k++) s += a[k] * resid[k];
        if (s < worst) { worst = s; worstId = id; }
      }
      if (worstId < 0) break; // KKT satisfied

      // 2. Admit it (a dependent row cannot be violated, so this succeeds).
      if (!append(worstId)) { blocked[worstId] = 1; continue; }
      computeT();

      // 3. Inner loop: exact LS on the passive set, trimmed by the ratio test.
      for (;;) {
        if (iter++ > maxIter) { status = 'maxiter'; break outer; }
        lsMultipliers(nu);
        let neg = -1, worstNeg = -EPS_MULT;
        for (let j = 0; j < n; j++) {
          if (eq[passive[j]]) continue; // equality multipliers are unrestricted
          if (nu[j] < worstNeg) { worstNeg = nu[j]; neg = j; }
        }
        if (neg < 0) {
          for (let j = 0; j < n; j++) lambdaB[j] = nu[j];
          computeResidual();
          continue outer;
        }
        // Move from lambdaB toward nu until the first component hits zero.
        let alpha = 1;
        for (let j = 0; j < n; j++) {
          if (eq[passive[j]]) continue;
          const den = lambdaB[j] - nu[j];
          if (den > 0) {
            const ratio = lambdaB[j] / den;
            if (ratio < alpha) alpha = ratio;
          }
        }
        if (!(alpha > 0)) alpha = 0;
        for (let j = 0; j < n; j++) lambdaB[j] += alpha * (nu[j] - lambdaB[j]);
        // Drop every component that reached zero, walking upward so the
        // shifted positions stay valid.
        for (let j = n - 1; j >= 0; j--) {
          if (eq[passive[j]]) continue;
          if (lambdaB[j] <= EPS_DROP) remove(j);
        }
        if (n === 0) {
          // Every passive row left: the residual falls back to the target and
          // must be recomputed before it is used again.
          lambdaB.fill(0);
          computeResidual();
          break;
        }
      }
    }

    // ---- outputs ---------------------------------------------------------
    for (let k = 0; k < d; k++) out.x[k] = resid[k] * zmax;
    for (let j = 0; j < n; j++) {
      const id = passive[j];
      out.lambda[id] = lambdaB[j] * zmax / norm[id];
    }
    out.status = status;
    out.iterations = iter;
    return out;
  }

  const api = { projectQP };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof root !== 'undefined') root.QP = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
