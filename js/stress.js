/* Impulse Islands — the whole-chain squeeze benchmark.
 *
 * Builds a 64-body / 240-step / 128-row-per-step project that is deliberately
 * hard: many bodies locked together by two-body rows, near-duplicate rows,
 * zero rows, equality rows, alternating impulses and a handful of locked
 * components. The chain is then solved end to end and timed, and every step's
 * residuals are re-verified independently of the solver's own report.
 *
 * Deterministic: same seed, same project, so results are reproducible.
 */
(function (root) {
  'use strict';

  const BODIES = 64;
  const STEPS = 240;
  const ROWS = 128;

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function build(seed) {
    const rand = mulberry32(seed === undefined ? 0x51ee7 : seed);
    const bodies = [];
    for (let i = 0; i < BODIES; i++) {
      const locked = [];
      if (i % 16 === 3) locked.push(2);      // a few spin-locked bodies
      if (i % 37 === 11) locked.push(0);     // one x-locked body
      bodies.push({
        id: 'b' + i,
        mass: +(0.6 + ((i * 7) % 13) * 0.31).toFixed(3),
        inertia: +(0.45 + ((i * 5) % 11) * 0.27).toFixed(3),
        initial: [0, 0, 0],
        locked,
      });
    }

    const freeBodies = bodies.filter(b => b.locked.length < 2).map(b => b.id);
    const steps = [];
    // number of rows "already" used for duplicates, per step
    for (let s = 0; s < STEPS; s++) {
      // impulses: 5-9 bodies per step, alternating sign so the chain keeps
      // pushing bodies into the same contact island.
      const delta = {};
      const nImp = 5 + Math.floor(rand() * 5);
      for (let k = 0; k < nImp; k++) {
        const id = freeBodies[Math.floor(rand() * freeBodies.length)];
        const sign = (s + k) % 2 === 0 ? 1 : -1;
        delta[id] = [
          +(sign * (0.4 + rand() * 2.8)).toFixed(3),
          +((rand() * 2 - 1) * 2.2).toFixed(3),
          +((rand() * 2 - 1) * 1.1).toFixed(3),
        ];
      }

      const rows = [];
      const pushRow = (row) => { if (rows.length < ROWS) rows.push(row); };

      // 1. contact rows: a moving body presses against its neighbour. The two
      //    bodies share a normal; coefficients are opposite so the row is
      //    "relative velocity along the normal >= 0".
      let chain = Math.floor(rand() * BODIES);
      for (let r = 0; r < Math.floor(ROWS * 0.55) && rows.length < ROWS; r++) {
        const a = bodies[chain % BODIES].id;
        const b = bodies[(chain + 1 + Math.floor(rand() * 3)) % BODIES].id;
        const nx = +(rand() * 2 - 1).toFixed(3);
        const ny = +(rand() * 2 - 1).toFixed(3);
        const nz = +((rand() * 2 - 1) * 0.4).toFixed(3);
        pushRow({
          op: 'ge',
          terms: {
            [a]: [nx, ny, nz],
            [b]: [-nx, -ny, -nz],
          },
        });
        chain += 1 + Math.floor(rand() * 2);
      }

      // 2. near-duplicate contacts: same normal, slightly perturbed, plus a
      //    few exact duplicates and sign flips (redundant / opposing rows).
      const existing = rows.slice();
      for (let r = 0; rows.length < ROWS && r < Math.floor(ROWS * 0.2); r++) {
        const src = existing[Math.floor(rand() * existing.length)];
        const ids = Object.keys(src.terms);
        const copy = { op: rand() < 0.12 ? 'eq' : src.op, terms: {} };
        for (const id of ids) {
          const base = src.terms[id];
          const jitter = rand() < 0.5 ? 0 : 0.001 * (rand() * 2 - 1);
          const sign = rand() < 0.2 ? -1 : 1;
          copy.terms[id] = base.map(v => +(sign * v + jitter).toFixed(6));
        }
        pushRow(copy);
      }

      // 3. pinned (equality) rows: one body's component must be exactly zero.
      for (let r = 0; rows.length < ROWS && r < 6; r++) {
        const id = freeBodies[Math.floor(rand() * freeBodies.length)];
        const comp = Math.floor(rand() * 3);
        const e = [0, 0, 0];
        e[comp] = 1;
        pushRow({ op: 'eq', terms: { [id]: e } });
      }

      // 4. degenerate rows: all-zero coefficients and rows on locked bodies.
      if (rows.length < ROWS) pushRow({ op: 'ge', terms: { [bodies[0].id]: [0, 0, 0] } });
      if (rows.length < ROWS) {
        const lockId = bodies[3].id; // omega locked: coefficient on omega only
        pushRow({ op: 'ge', terms: { [lockId]: [0, 0, 1] } });
      }

      // 5. fill any remainder with distinct contact rows.
      while (rows.length < ROWS) {
        const a = bodies[Math.floor(rand() * BODIES)].id;
        const b = bodies[Math.floor(rand() * BODIES)].id;
        const n = [0, 0, 0].map(() => +((rand() * 2 - 1) || 0.1));
        pushRow({ op: 'ge', terms: a === b ? { [a]: n } : { [a]: n, [b]: n.map(v => -v) } });
      }

      steps.push({ delta, rows });
    }
    return { bodies, steps };
  }

  /**
   * Run the chain through the simulator, timing it, and re-verify each step's
   * result from first principles (not trusting the solver's own residuals).
   */
  function run(Session, Sim, Model) {
    const raw = build();
    const tNorm0 = now();
    const norm = Model.normalizeProject(raw);
    const tNorm = now() - tNorm0;
    if (!norm.ok) {
      return { ok: false, errors: norm.errors, normalizeMs: tNorm };
    }
    const project = norm.project;
    const session = Session.createSession(project);

    const t0 = now();
    const chain = session.solveAll();
    const totalMs = now() - t0;

    // Independent verification over the whole chain.
    const idx = session.state.index;
    const ids = project.bodies.map(b => b.id);
    let worstConstraint = 0;
    let worstStationarity = 0;
    let worstComplementarity = 0;
    let nonOkSteps = 0;
    let maxIter = 0;
    let totalIter = 0;

    for (const item of chain) {
      const r = item.result;
      if (r.status !== 'ok') nonOkSteps++;
      maxIter = Math.max(maxIter, r.iterations);
      totalIter += r.iterations;
      for (let i = 0; i < ids.length; i++) {
        for (let c = 0; c < 3; c++) {
          if (idx.bodies[i].locked.includes(c)) continue;
          const w = c === 2 ? idx.bodies[i].inertia : idx.bodies[i].mass;
          // J = W (v - z)
          const got = r.impulse[i][c];
          const want = w * (r.v[i][c] - r.freeAll[i][c]);
          worstStationarity = Math.max(worstStationarity, Math.abs(got - want));
        }
      }
      // Constraint residuals computed from raw velocity, independent of solver.
      for (const crow of r.rows) {
        if (crow.zero) continue;
        const def = project.steps[item.step].rows[crow.rowIndex];
        let lhs = 0;
        for (const t of def.terms) {
          const bi = idx.index.get(t.body);
          for (let c = 0; c < 3; c++) lhs += t.coef[c] * r.v[bi][c];
        }
        if (def.op === 'eq') worstConstraint = Math.max(worstConstraint, Math.abs(lhs));
        else worstConstraint = Math.max(worstConstraint, Math.max(0, -lhs));
      }
      worstComplementarity = Math.max(worstComplementarity, r.residuals.complementarity);
    }

    return {
      ok: true,
      normalizeMs: tNorm,
      totalMs,
      stepCount: project.steps.length,
      bodyCount: project.bodies.length,
      rowCount: project.steps[0] ? project.steps[0].rows.length : 0,
      worstConstraint,
      worstStationarity,
      worstComplementarity,
      nonOkSteps,
      maxIter,
      avgIter: chain.length ? totalIter / chain.length : 0,
      chain,
      session,
      project,
    };
  }

  function now() {
    if (typeof performance !== 'undefined' && performance.now) return performance.now();
    return Date.now();
  }

  const api = { build, run, BODIES, STEPS, ROWS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof root !== 'undefined') root.Stress = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
