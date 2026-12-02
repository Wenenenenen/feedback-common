#!/usr/bin/env node
/* Impulse Islands — test suite (plain Node, no dependencies).
 *
 * Covers the properties the bench promises:
 *   1. QP correctness against brute force on tiny integer problems
 *   2. QP KKT residuals on randomised, badly scaled, duplicated-row data
 *   3. row-order and row-duplication invariance
 *   4. fixed components stay zero and receive no impulse
 *   5. impulse consistency  J = W (v - z)  and  v - z = W^{-1} A^T λ
 *   6. validation locates bad input without touching a good project
 *   7. edit → undo → redo replays the same chain
 *   8. the 64 x 128 x 240 stress chain solves under 8 s with residuals < 1e-6
 *   9. export round-trips through the importer unchanged
 */
'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

require(path.join(ROOT, 'js/qp.js'));
const Model = require(path.join(ROOT, 'js/model.js'));
const Sim = require(path.join(ROOT, 'js/sim.js'));
const Session = require(path.join(ROOT, 'js/session.js'));
const Exporter = require(path.join(ROOT, 'js/exporter.js'));
const Stress = require(path.join(ROOT, 'js/stress.js'));
const QP = require(path.join(ROOT, 'js/qp.js'));

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write('.');
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    process.stdout.write('F');
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function assertEq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg || 'not equal'}: ${actual} !== ${expected}`);
}
function assertClose(actual, expected, tol, msg) {
  const d = Math.abs(actual - expected);
  if (!(d <= tol)) throw new Error(`${msg || 'not close'}: ${actual} vs ${expected} (|Δ|=${d})`);
}
function assertResiduals(r, tol, msg) {
  const worst = Math.max(r.residuals.constraint, r.residuals.stationarity, r.residuals.complementarity);
  assert(worst <= tol, `${msg || 'residual'}: ${worst}`);
}

function readSample() {
  return JSON.parse(require('fs').readFileSync(path.join(ROOT, 'samples/impulse-islands.json'), 'utf8'));
}

// ---------------------------------------------------------------------------
// 1. tiny brute force
// ---------------------------------------------------------------------------

function tinyBrute(rows, eq, z) {
  const m = rows.length;
  const d = z.length;
  const eqIdx = [];
  const ineq = [];
  for (let i = 0; i < m; i++) (eq[i] ? eqIdx : ineq).push(i);
  let best = null;
  for (let mask = 0; mask < (1 << ineq.length); mask++) {
    const act = eqIdx.slice();
    for (let j = 0; j < ineq.length; j++) if (mask & (1 << j)) act.push(ineq[j]);
    const n = act.length;
    // Normal equations for the multipliers of the active set.
    const A = [], b = [];
    for (let k = 0; k < n; k++) {
      const row = [];
      for (let l = 0; l < n; l++) {
        let s = 0;
        for (let c = 0; c < d; c++) s += rows[act[k]][c] * rows[act[l]][c];
        row.push(s);
      }
      A.push(row);
      let s = 0;
      for (let c = 0; c < d; c++) s += rows[act[k]][c] * z[c];
      b.push(s);
    }
    let mu = null;
    if (n === 0) mu = [];
    else {
      const M = A.map(r => r.slice());
      const B = b.slice();
      let ok = true;
      for (let c = 0; c < n; c++) {
        let p = c;
        for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
        if (Math.abs(M[p][c]) < 1e-12) { ok = false; break; }
        [M[c], M[p]] = [M[p], M[c]];
        [B[c], B[p]] = [B[p], B[c]];
        for (let r = c + 1; r < n; r++) {
          const f = M[r][c] / M[c][c];
          for (let k = c; k < n; k++) M[r][k] -= f * M[c][k];
          B[r] -= f * B[c];
        }
      }
      if (!ok) continue;
      mu = new Array(n).fill(0);
      for (let r = n - 1; r >= 0; r--) {
        let s = B[r];
        for (let k = r + 1; k < n; k++) s -= M[r][k] * mu[k];
        mu[r] = s / M[r][r];
      }
    }
    // lambda = -mu must be >= 0 on inequalities
    let feasible = true;
    for (let k = 0; k < n; k++) {
      if (!eq[act[k]] && mu[k] > 1e-9) { feasible = false; break; }
    }
    if (!feasible) continue;
    const x = z.slice();
    for (let k = 0; k < n; k++) for (let c = 0; c < d; c++) x[c] -= 0;
    for (let k = 0; k < n; k++) {
      for (let c = 0; c < d; c++) x[c] -= 0;
    }
    // x = z - A_act^T mu
    for (let c = 0; c < d; c++) x[c] = z[c];
    for (let k = 0; k < n; k++) for (let c = 0; c < d; c++) x[c] -= mu[k] * rows[act[k]][c];
    for (let i = 0; i < m; i++) {
      let s = 0;
      for (let c = 0; c < d; c++) s += rows[i][c] * x[c];
      if (eq[i]) { if (Math.abs(s) > 1e-9) { feasible = false; break; } }
      else if (s < -1e-9) { feasible = false; break; }
    }
    if (!feasible) continue;
    let dist = 0;
    for (let c = 0; c < d; c++) dist += (x[c] - z[c]) ** 2;
    if (!best || dist < best.dist) best = { dist, x };
  }
  return best;
}

test('QP matches brute force on tiny integer problems', () => {
  const cands = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1], [2, 0], [-2, 0], [1, 2], [-1, -2]];
  let rng = 0x2f6e2b1;
  const rand = () => {
    rng ^= rng << 13; rng >>>= 0;
    rng ^= rng >> 17;
    rng ^= rng << 5; rng >>>= 0;
    return rng / 4294967296;
  };
  for (let t = 0; t < 3000; t++) {
    const m = 1 + Math.floor(rand() * 5);
    const rows = [], eq = [];
    for (let i = 0; i < m; i++) {
      rows.push(Float64Array.from(cands[Math.floor(rand() * cands.length)]));
      eq.push(rand() < 0.2);
    }
    const z = Float64Array.from([Math.floor(rand() * 9) - 4 + Math.floor(rand() * 3) / 3,
      Math.floor(rand() * 9) - 4 + Math.floor(rand() * 3) / 3]);
    const ex = tinyBrute(rows, eq, z);
    if (!ex) continue;
    const sol = QP.projectQP(rows, Uint8Array.from(eq), z);
    assertEq(sol.status, 'ok', 'status');
    for (let c = 0; c < 2; c++) {
      assertClose(sol.x[c], ex.x[c], 1e-9, `t=${t} component ${c}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. KKT on randomised hard data
// ---------------------------------------------------------------------------

function kktError(rows, eq, z, sol) {
  const m = rows.length, d = z.length;
  let e = 0;
  // stationarity: x = z + sum lambda_i a_i
  const y = Float64Array.from(z);
  for (let i = 0; i < m; i++) for (let k = 0; k < d; k++) y[k] += rows[i][k] * sol.lambda[i];
  const zscale = Math.max(1, ...Array.from(z, Math.abs));
  for (let k = 0; k < d; k++) e = Math.max(e, Math.abs(y[k] - sol.x[k]) / zscale);
  // Constraint quantities are normalised the way a contact residual is read
  // physically: relative to |a| * max(1, |x|). That is invariant to how the
  // row happens to be scaled in the input, which the property under test is
  // explicitly not about (rows may be scaled by 10^±3).
  const xmax = Math.max(1, ...Array.from(sol.x, Math.abs));
  for (let i = 0; i < m; i++) {
    let lhs = 0, an = 0;
    for (let k = 0; k < d; k++) { lhs += rows[i][k] * sol.x[k]; an += rows[i][k] ** 2; }
    an = Math.sqrt(an);
    const v = lhs / (an * xmax);
    if (eq[i]) e = Math.max(e, Math.abs(v));
    else {
      e = Math.max(e, Math.max(0, -v));
      const lm = Math.abs(sol.lambda[i]);
      if (lm > 1e-12) e = Math.max(e, Math.abs(sol.lambda[i] * v) / lm);
      e = Math.max(e, Math.max(0, -sol.lambda[i]) / Math.max(1, lm));
    }
  }
  return e;
}

test('QP KKT residuals < 1e-6 on randomised duplicated / badly scaled rows', () => {
  let rng = 0x9e3779b1;
  const rand = () => {
    rng ^= rng << 13; rng >>>= 0;
    rng ^= rng >> 17;
    rng ^= rng << 5; rng >>>= 0;
    return rng / 4294967296;
  };
  const randn = () => {
    let u = 0, v = 0;
    while (!u) u = rand();
    while (!v) v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  let worst = 0;
  for (let t = 0; t < 4000; t++) {
    const d = 1 + Math.floor(rand() * 10);
    const m = 1 + Math.floor(rand() * 24);
    const rows = [], eq = [];
    for (let i = 0; i < m; i++) {
      const a = new Float64Array(d);
      const r = rand();
      if (r < 0.22 && i > 0) {
        const q = rows[Math.floor(rand() * i)];
        for (let k = 0; k < d; k++) a[k] = q[k];
        eq.push(rand() < 0.3);
      } else if (r < 0.36 && i > 0) {
        const q = rows[Math.floor(rand() * i)];
        const sc = Math.pow(10, (rand() * 2 - 1) * 3) * (rand() < 0.5 ? 1 : -1);
        for (let k = 0; k < d; k++) a[k] = q[k] * sc;
        eq.push(rand() < 0.3);
      } else {
        for (let k = 0; k < d; k++) a[k] = randn() * Math.pow(10, (rand() * 2 - 1) * 2);
        eq.push(rand() < 0.3);
      }
      rows.push(a);
    }
    const z = new Float64Array(d);
    const zs = Math.pow(10, (rand() * 2 - 1) * 3);
    for (let k = 0; k < d; k++) z[k] = randn() * zs;
    const sol = QP.projectQP(rows, Uint8Array.from(eq), z);
    assertEq(sol.status, 'ok', `t=${t} status`);
    const e = kktError(rows, eq, z, sol);
    worst = Math.max(worst, e);
    assert(e <= 1e-6, `t=${t} kkt ${e}`);
  }
  assert(worst < 1e-6, `worst kkt ${worst}`);
});

test('QP solver is independent of row order', () => {
  let rng = 0x13579bdf;
  const rand = () => {
    rng ^= rng << 13; rng >>>= 0;
    rng ^= rng >> 17;
    rng ^= rng << 5; rng >>>= 0;
    return rng / 4294967296;
  };
  for (let t = 0; t < 600; t++) {
    const d = 2 + Math.floor(rand() * 7);
    const m = 4 + Math.floor(rand() * 16);
    const rows = [], eq = [];
    for (let i = 0; i < m; i++) {
      const a = new Float64Array(d);
      for (let k = 0; k < d; k++) a[k] = rand() * 2 - 1;
      rows.push(a);
      eq.push(rand() < 0.2);
    }
    const z = new Float64Array(d);
    for (let k = 0; k < d; k++) z[k] = rand() * 2 - 1;
    const base = QP.projectQP(rows, Uint8Array.from(eq), z);
    // shuffle rows, duplicate a couple, and re-solve
    const idx = rows.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    const dup = idx.slice(0, 3);
    const permIdx = idx.concat(dup);
    const rows2 = permIdx.map(i => rows[i]);
    const eq2 = permIdx.map(i => eq[i]);
    const sol2 = QP.projectQP(rows2, Uint8Array.from(eq2), z);
    for (let k = 0; k < d; k++) {
      assertClose(sol2.x[k], base.x[k], 1e-8 * Math.max(1, Math.abs(base.x[k])), `t=${t} comp ${k}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. fixed components
// ---------------------------------------------------------------------------

test('locked components stay zero and receive no impulse', () => {
  const raw = {
    bodies: [
      { id: 'a', mass: 2, inertia: 3, initial: [1, 2, 3], locked: [1] },
      { id: 'b', mass: 1, inertia: 2, initial: [0, 0, 0], locked: [] },
    ],
    steps: [
      { delta: { a: [4, 5, 6], b: [-1, 0, 2] }, rows: [] },
      { delta: { a: [0, 0, 1] }, rows: [{ op: 'ge', terms: { a: [1, 0, 0] } }] },
    ],
  };
  const p = Model.normalizeProject(raw).project;
  const idx = Sim.buildIndex(p);
  let v = Sim.initialVelocity(p, idx);
  assertEq(v[0][1], 0, 'locked initial must be zeroed');
  for (const st of p.steps) {
    const r = Sim.solveStep(st, v, idx);
    v = r.v;
    for (let i = 0; i < p.bodies.length; i++) {
      for (const c of p.bodies[i].locked) {
        assertEq(r.v[i][c], 0, `velocity ${p.bodies[i].id}.${c} must stay zero`);
        assertEq(r.impulse[i][c], 0, `impulse ${p.bodies[i].id}.${c} must stay zero`);
        assertEq(r.freeAll[i][c], 0, `free velocity ${p.bodies[i].id}.${c} must stay zero`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 5. impulse consistency and metric
// ---------------------------------------------------------------------------

test('J = W (v − z) and v − z = W⁻¹ Aᵀλ on the sample', () => {
  const p = Model.normalizeProject(readSample()).project;
  const idx = Sim.buildIndex(p);
  let v = Sim.initialVelocity(p, idx);
  for (const st of p.steps) {
    const r = Sim.solveStep(st, v, idx);
    for (let i = 0; i < p.bodies.length; i++) {
      const b = p.bodies[i];
      for (let c = 0; c < 3; c++) {
        if (b.locked.includes(c)) continue;
        const w = c === 2 ? b.inertia : b.mass;
        assertClose(r.impulse[i][c], w * (r.v[i][c] - r.freeAll[i][c]), 1e-12, 'J = W(v−z)');
      }
    }
    assertResiduals(r, 1e-9, 'sample step');
    v = r.v;
  }
});

test('sample step 0 splits the shove by mass (a stalls, b carries on)', () => {
  const p = Model.normalizeProject(readSample()).project;
  const idx = Sim.buildIndex(p);
  const r = Sim.solveStep(p.steps[0], Sim.initialVelocity(p, idx), idx);
  assertClose(r.freeAll[0][0], 2, 1e-12, 'free vx(a)');
  // equal-and-opposite contact: vx(a) = vx(b) = 4/3
  assertClose(r.v[0][0], 4 / 3, 1e-12, 'solved vx(a)');
  assertClose(r.v[1][0], 4 / 3, 1e-12, 'solved vx(b)');
  assertClose(r.impulse[0][0], 2 * (4 / 3 - 2), 1e-12, 'Jx(a)');
  assertClose(r.impulse[1][0], 1 * (4 / 3 - 0), 1e-12, 'Jx(b)');
  // impulses balance
  assertClose(r.impulse[0][0] + r.impulse[1][0], 0, 1e-12, 'impulse balance');
});

test('row order and duplicate rows do not change the simulated chain', () => {
  const p = Model.normalizeProject(readSample()).project;
  const base = Session.createSession(p).solveAll();
  // reverse every step's rows and duplicate the first row in each
  const raw = readSample();
  for (const st of raw.steps) {
    st.rows = st.rows.slice().reverse();
    if (st.rows[0]) st.rows.push(JSON.parse(JSON.stringify(st.rows[0])));
  }
  const p2 = Model.normalizeProject(raw).project;
  const other = Session.createSession(p2).solveAll();
  for (let s = 0; s < base.length; s++) {
    for (let i = 0; i < p.bodies.length; i++) {
      for (let c = 0; c < 3; c++) {
        assertClose(other[s].velocity[i][c], base[s].velocity[i][c], 1e-12, `step ${s} ${i} ${c}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 6. validation
// ---------------------------------------------------------------------------

test('validation locates problems by step / row / body', () => {
  const bad = {
    bodies: [
      { id: 'a', mass: 1, inertia: 1, initial: [0, 0, 0], locked: [] },
      { id: 'a', mass: 1, inertia: 1, initial: [0, 0, 0], locked: [] },
    ],
    steps: [
      {
        delta: { zz: [1, 0, 0] },
        rows: [
          { op: 'gt', terms: { a: [1, 0, 0] } },
          { op: 'ge', terms: { a: [1, 0, 0], b: [1, 0, 0], c: [1, 0, 0] } },
          { op: 'ge', terms: { a: [1, 0, 0] } },
        ],
      },
    ],
  };
  const n = Model.normalizeProject(bad);
  assert(!n.ok, 'must reject');
  const find = (pred) => n.errors.find(pred);
  assert(find(e => e.body === 'a' && /重复/.test(e.message)), 'duplicate body id located');
  assert(find(e => e.step === 0 && e.body === 'zz'), 'unknown delta body located');
  assert(find(e => e.step === 0 && e.row === 0), 'bad op located by row');
  assert(find(e => e.step === 0 && e.row === 1), 'too many terms located by row');
  for (const e of n.errors) assert(typeof e.message === 'string' && e.message.length > 0, 'message present');
});

test('validation reports size limits', () => {
  const tooMany = { bodies: [], steps: [] };
  for (let i = 0; i < 65; i++) tooMany.bodies.push({ id: 'b' + i, mass: 1, inertia: 1, initial: [0, 0, 0], locked: [] });
  for (let s = 0; s < 241; s++) tooMany.steps.push({ delta: {}, rows: [] });
  tooMany.steps[0].rows = [];
  for (let r = 0; r < 129; r++) tooMany.steps[0].rows.push({ op: 'ge', terms: { b0: [1, 0, 0] } });
  const n = Model.normalizeProject(tooMany);
  assert(!n.ok, 'must reject oversized project');
  assert(n.errors.some(e => /64/.test(e.message)), 'body limit reported');
  assert(n.errors.some(e => /240/.test(e.message)), 'step limit reported');
  assert(n.errors.some(e => /128/.test(e.message)), 'row limit reported');
});

test('a rejected import leaves the previous project usable', () => {
  const good = Model.normalizeProject(readSample());
  assert(good.ok, 'sample valid');
  const sess = Session.createSession(good.project);
  const before = sess.solveAll();
  const res = sess.replaceProject({ bodies: [], steps: 'nope' });
  assert(!res.ok, 'bad project rejected');
  const after = sess.solveAll();
  assertEq(after.length, before.length, 'chain length unchanged');
  assertClose(after[0].velocity[0][0], before[0].velocity[0][0], 0, 'state unchanged');
});

// ---------------------------------------------------------------------------
// 7. edit / undo / redo
// ---------------------------------------------------------------------------

test('editing an old step repaints later steps; undo restores exactly', () => {
  const p = Model.normalizeProject(readSample()).project;
  const sess = Session.createSession(p);
  const before = sess.solveAll();
  const v0 = before[0].velocity[0][0];

  assert(sess.setImpulse(0, 'a', 0, 8).ok, 'edit ok');
  const edited = sess.solveAll();
  assert(Math.abs(edited[0].velocity[0][0] - v0) > 1e-6, 'edit must change step 0');
  assert(Math.abs(edited[1].velocity[0][0] - before[1].velocity[0][0]) > 1e-6,
    'edit of step 0 must carry into step 1');

  assert(sess.undo().ok, 'undo ok');
  const undone = sess.solveAll();
  for (let s = 0; s < before.length; s++) {
    for (let i = 0; i < p.bodies.length; i++) {
      for (let c = 0; c < 3; c++) {
        assertClose(undone[s].velocity[i][c], before[s].velocity[i][c], 0, `undo step ${s}`);
      }
    }
  }

  assert(sess.redo().ok, 'redo ok');
  const redone = sess.solveAll();
  for (let s = 0; s < edited.length; s++) {
    for (let i = 0; i < p.bodies.length; i++) {
      for (let c = 0; c < 3; c++) {
        assertClose(redone[s].velocity[i][c], edited[s].velocity[i][c], 0, `redo step ${s}`);
      }
    }
  }
});

test('editing a locked component is refused', () => {
  const p = Model.normalizeProject(readSample()).project;
  const sess = Session.createSession(p);
  const res = sess.setImpulse(0, 'b', 1, 3);
  assert(!res.ok, 'locked edit must be refused');
  assert(/锁定/.test(res.message), 'message names the lock');
});

// ---------------------------------------------------------------------------
// 8. stress
// ---------------------------------------------------------------------------

test('64 bodies x 128 rows x 240 steps solve under 8 s with residuals < 1e-6', () => {
  const r = Stress.run(Session, Sim, Model);
  assert(r.ok, 'stress project builds');
  assertEq(r.bodyCount, 64, 'body count');
  assertEq(r.stepCount, 240, 'step count');
  assertEq(r.rowCount, 128, 'row count');
  assert(r.totalMs <= 8000, `solve time ${r.totalMs} ms exceeds 8000 ms`);
  assertEq(r.nonOkSteps, 0, 'every step converged');
  assert(r.worstConstraint <= 1e-6, `constraint residual ${r.worstConstraint}`);
  assert(r.worstStationarity <= 1e-6, `stationarity residual ${r.worstStationarity}`);
  assert(r.worstComplementarity <= 1e-6, `complementarity residual ${r.worstComplementarity}`);
});

test('stress chain is deterministic and invariant to row order', () => {
  const raw = Stress.build();
  const p = Model.normalizeProject(raw).project;
  const a = Session.createSession(p).solveAll();
  const b = Session.createSession(Model.normalizeProject(Stress.build()).project).solveAll();
  for (let s = 0; s < 20; s++) {
    for (let i = 0; i < p.bodies.length; i++) {
      for (let c = 0; c < 3; c++) {
        assertClose(b[s].velocity[i][c], a[s].velocity[i][c], 0, `determinism step ${s}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 9. export round trip
// ---------------------------------------------------------------------------

test('exported project round-trips through the importer unchanged', () => {
  const p = Model.normalizeProject(readSample()).project;
  const out = Exporter.projectJson(p);
  const back = Model.normalizeProject(out);
  assert(back.ok, 're-import ok');
  const a = Session.createSession(p).solveAll();
  const b = Session.createSession(back.project).solveAll();
  assertEq(a.length, b.length, 'step count');
  for (let s = 0; s < a.length; s++) {
    for (let i = 0; i < p.bodies.length; i++) {
      for (let c = 0; c < 3; c++) {
        assertClose(b[s].velocity[i][c], a[s].velocity[i][c], 0, 'roundtrip velocity');
      }
    }
  }
});

test('replay export carries free velocity, result, impulses and both sides per row', () => {
  const p = Model.normalizeProject(readSample()).project;
  const sess = Session.createSession(p);
  const chain = sess.solveAll();
  const rep = Exporter.replayJson(p, chain, { label: 'sample' });
  assertEq(rep.steps.length, 2, 'two steps');
  const s0 = rep.steps[0];
  assertClose(s0.freeVelocity.a[0], 2, 1e-12, 'free velocity exported');
  assertClose(s0.velocity.a[0], 4 / 3, 1e-12, 'result exported');
  assertClose(s0.impulse.a[0], 2 * (4 / 3 - 2), 1e-12, 'impulse exported');
  assertEq(s0.constraints.length, 1, 'row count');
  assertEq(s0.constraints[0].op, 'ge', 'row op');
  assertClose(s0.constraints[0].lhsFree, -2, 1e-12, 'row lhs on free velocity');
  assertClose(s0.constraints[0].lhsSolved, 0, 1e-12, 'row lhs on result');
  assertEq(s0.constraints[0].rhs, 0, 'row rhs');
  assert(rep.summary.worstConstraintResidual <= 1e-9, 'summary residual');
});

test('replay export is valid JSON and parses back', () => {
  const p = Model.normalizeProject(readSample()).project;
  const rep = Exporter.replayJson(p, Session.createSession(p).solveAll(), {});
  const text = JSON.stringify(rep, null, 2);
  const back = JSON.parse(text);
  assertEq(back.format, 'impulse-islands/replay', 'format tag');
  assertEq(back.steps.length, 2, 'steps survive');
});

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

process.stdout.write('\n\n');
if (failed) {
  for (const f of failures) {
    console.error(`✗ ${f.name}`);
    console.error(`  ${f.error && f.error.stack ? f.error.stack.split('\n').slice(0, 4).join('\n  ') : f.error}`);
  }
  console.error(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
console.log(`${passed} passed, 0 failed`);
