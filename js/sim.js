/* Impulse Islands — per-step solve pipeline.
 *
 * One step is:
 *
 *   1. free velocity   z = v_prev + delta, locked components held at 0
 *   2. solve           the feasible v closest to z in the mass/inertia metric
 *   3. impulses        J = W (v - z), componentwise, per body
 *
 * The metric. Every free component has a positive weight w: mass for vx, vy
 * and rotational inertia for omega. Distance is
 *
 *     || x - z ||^2_W = sum_i w_i (x_i - z_i)^2 ,
 *
 * so with y = W^{1/2} x the problem is the plain Euclidean projection that
 * qp.js solves, using row coefficients scaled by W^{-1/2}. The multiplier of
 * a row is then the impulse magnitude along that row's normal, and
 * J = W (v - z) is the linear/angular impulse the body actually receives:
 * the row coefficient times the multiplier, summed over rows.
 *
 * Locked components are not part of the free vector: they hold at zero for
 * every step, receive no impulse, and coefficients on them drop out of rows
 * (that body cannot move, so the row is stationary there). Validation reports
 * such coefficients so the author sees them.
 */
(function (root) {
  'use strict';

  function buildIndex(project) {
    const bodies = project.bodies;
    const n = bodies.length;
    const index = new Map();
    for (let i = 0; i < n; i++) index.set(bodies[i].id, i);
    const free = [];
    const slotOf = [];
    for (let i = 0; i < n; i++) {
      const b = bodies[i];
      slotOf.push([-1, -1, -1]);
      for (let c = 0; c < 3; c++) {
        if (b.locked.includes(c)) continue;
        const w = c === 2 ? b.inertia : b.mass;
        slotOf[i][c] = free.length;
        free.push({ body: i, comp: c, weight: w, slot: free.length });
      }
    }
    return { bodies, index, free, slotOf, dim: free.length };
  }

  function initialVelocity(project, idx) {
    const n = idx.bodies.length;
    const v = [];
    for (let i = 0; i < n; i++) {
      const b = idx.bodies[i];
      const vv = [b.initial[0], b.initial[1], b.initial[2]];
      for (const c of b.locked) vv[c] = 0;
      v.push(vv);
    }
    return v;
  }

  function zeroVel(n) {
    const v = [];
    for (let i = 0; i < n; i++) v.push([0, 0, 0]);
    return v;
  }

  /**
   * Solve one step.
   * @param {object} step            normalized step {delta, rows}
   * @param {Array<number[]>} vPrev  velocity after the previous step
   * @param {object} idx             from buildIndex
   */
  function solveStep(step, vPrev, idx) {
    const D = idx.dim;
    const N = idx.bodies.length;

    // ---- free velocity ---------------------------------------------------
    const z = new Float64Array(D);
    const zAll = [];
    for (let i = 0; i < N; i++) {
      const b = idx.bodies[i];
      const vv = [vPrev[i][0], vPrev[i][1], vPrev[i][2]];
      const d = step.delta[b.id];
      if (d) for (let c = 0; c < 3; c++) vv[c] += d[c];
      for (const c of b.locked) vv[c] = 0;
      zAll.push(vv);
      for (let c = 0; c < 3; c++) {
        const s = idx.slotOf[i][c];
        if (s >= 0) z[s] = vv[c];
      }
    }

    // ---- rows in weighted coordinates ------------------------------------
    const rows = [];       // Float64Array of scaled coefficients
    const eq = [];         // 1 for equality
    const physical = [];   // Float64Array of physical coefficients (for diagnostics)
    const rowMap = [];     // source row -> solver row index, -1 for no-op rows
    const skipped = [];    // source rows that are identically zero over free coords
    for (let r = 0; r < step.rows.length; r++) {
      const row = step.rows[r];
      const a = new Float64Array(D);
      const phys = new Float64Array(D);
      let anyFree = false;
      for (const t of row.terms) {
        const bi = idx.index.get(t.body);
        for (let c = 0; c < 3; c++) {
          const coef = t.coef[c];
          if (coef === 0) continue;
          const s = idx.slotOf[bi][c];
          if (s < 0) continue; // locked component: constant zero, drops out
          a[s] += coef / Math.sqrt(idx.free[s].weight);
          phys[s] += coef;
          anyFree = true;
        }
      }
      if (!anyFree) {
        skipped.push(r);
        rowMap.push(-1);
        continue;
      }
      rowMap.push(rows.length);
      rows.push(a);
      eq.push(row.op === 'eq' ? 1 : 0);
      physical.push(phys);
    }

    // ---- solve -----------------------------------------------------------
    const zs = new Float64Array(D);
    for (let s = 0; s < D; s++) zs[s] = z[s] * Math.sqrt(idx.free[s].weight);
    let sol;
    if (rows.length === 0) {
      sol = { x: zs, lambda: new Float64Array(0), status: 'ok', iterations: 0 };
    } else {
      sol = root.QP.projectQP(rows, Uint8Array.from(eq), zs);
    }

    // ---- velocity and impulses ------------------------------------------
    const v = [];
    const impulse = [];
    for (let i = 0; i < N; i++) { v.push([0, 0, 0]); impulse.push([0, 0, 0]); }
    for (let s = 0; s < D; s++) {
      const f = idx.free[s];
      const val = sol.x[s] / Math.sqrt(f.weight);
      v[f.body][f.comp] = val;
      impulse[f.body][f.comp] = f.weight * (val - z[s]);
    }
    for (let i = 0; i < N; i++) {
      for (const c of idx.bodies[i].locked) { v[i][c] = 0; impulse[i][c] = 0; }
    }

    // ---- per-row diagnostics --------------------------------------------
    // Value of the row under the free velocity and under the solved velocity.
    // Both use the physical coefficients, so they are in velocity units.
    const rowsOut = [];
    for (let r = 0; r < step.rows.length; r++) {
      const row = step.rows[r];
      let lhsFree = 0, lhsSolved = 0;
      for (const t of row.terms) {
        const bi = idx.index.get(t.body);
        for (let c = 0; c < 3; c++) {
          if (t.coef[c] === 0) continue;
          lhsFree += t.coef[c] * zAll[bi][c];
          lhsSolved += t.coef[c] * v[bi][c];
        }
      }
      const solverIdx = rowMap[r];
      const zero = solverIdx < 0;
      const multiplier = zero || solverIdx >= sol.lambda.length ? 0 : sol.lambda[solverIdx];
      const residual = row.op === 'eq' ? lhsSolved : Math.max(0, -lhsSolved);
      rowsOut.push({
        rowIndex: r,
        op: row.op,
        zero,
        lhsFree,
        lhsSolved,
        rhs: 0,
        residual,
        multiplier,
        active: multiplier > 1e-12,
      });
    }

    // ---- solver verification --------------------------------------------
    // Stationarity: v - z - W^{-1} A^T lambda, in velocity units.
    // Constraint residual: worst |lhs| (eq) or max(0, -lhs) (ge) in velocity units.
    let stationarity = 0;
    {
      const recon = new Float64Array(D); // lambda-weighted impulse per free component
      for (let k = 0; k < rows.length; k++) {
        const lam = sol.lambda[k];
        if (!lam) continue;
        const phys = physical[k];
        for (let s = 0; s < D; s++) recon[s] += phys[s] * lam;
      }
      for (let s = 0; s < D; s++) {
        const delta = (impulse[idx.free[s].body][idx.free[s].comp]) - recon[s];
        if (Math.abs(delta) > stationarity) stationarity = Math.abs(delta);
      }
    }
    let constraintResidual = 0;
    for (const r of rowsOut) {
      if (r.residual > constraintResidual) constraintResidual = r.residual;
    }
    // ---- complementarity -------------------------------------------------
    // |lambda * lhs| on inequality rows, relative to |lambda| times the
    // velocity scale. The scale is taken over both the free and the solved
    // velocities (and the row's own norm): when the constraint set pins a
    // body to rest, |lhs| is machine noise around zero and dividing by the
    // solved velocity alone would amplify that noise into a meaningless
    // number.
    let complementarity = 0;
    {
      let vmax = 0;
      for (let s = 0; s < D; s++) {
        const f = idx.free[s];
        const solved = Math.abs(sol.x[s] / Math.sqrt(f.weight));
        if (solved > vmax) vmax = solved;
        const free = Math.abs(z[s]);
        if (free > vmax) vmax = free;
      }
      vmax = Math.max(vmax, 1);
      for (const r of rowsOut) {
        if (r.zero || r.op === 'eq') continue;
        if (r.multiplier === 0) continue;
        let an = 0;
        const def = step.rows[r.rowIndex];
        for (const t of def.terms) {
          const bi = idx.index.get(t.body);
          for (let c = 0; c < 3; c++) an += t.coef[c] * t.coef[c];
        }
        an = Math.sqrt(an);
        const c = Math.abs(r.multiplier * r.lhsSolved) / (Math.abs(r.multiplier) * Math.max(an, 1e-9) * vmax);
        if (c > complementarity) complementarity = c;
      }
    }

    return {
      freeAll: zAll,
      z,
      v,
      impulse,
      rows: rowsOut,
      status: sol.status,
      iterations: sol.iterations,
      residuals: { stationarity, constraint: constraintResidual, complementarity },
      skippedRows: skipped,
    };
  }

  const api = { buildIndex, initialVelocity, solveStep, zeroVel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof root !== 'undefined') root.Sim = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
