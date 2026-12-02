/* Impulse Islands — exports.
 *
 * Two artifacts:
 *   projectJson  — the editable pulse script (bodies + per-step delta/rows),
 *                  i.e. exactly what the importer accepts.
 *   replayJson   — per-step solve trace: free velocity, solved velocity,
 *                  linear/angular impulse per body, every constraint's left
 *                  and right side, multiplier, residual, and solver status.
 */
(function (root) {
  'use strict';

  function clone(x) { return JSON.parse(JSON.stringify(x)); }

  function projectJson(project) {
    return clone({
      bodies: project.bodies.map(b => ({
        id: b.id,
        mass: b.mass,
        inertia: b.inertia,
        initial: b.initial.slice(),
        locked: b.locked.slice(),
      })),
      steps: project.steps.map(st => ({
        delta: clone(st.delta),
        rows: st.rows.map(r => ({
          op: r.op,
          terms: r.terms.reduce((acc, t) => {
            acc[t.body] = t.coef.slice();
            return acc;
          }, {}),
        })),
      })),
    });
  }

  function bodyMap(ids, values) {
    const o = {};
    ids.forEach((id, i) => { o[id] = values[i]; });
    return o;
  }

  function replayJson(project, chain, meta) {
    const ids = project.bodies.map(b => b.id);
    const steps = chain.map(item => {
      const r = item.result;
      const out = {
        index: item.step,
        input: {
          delta: clone(project.steps[item.step].delta),
          rows: project.steps[item.step].rows.map(row => ({
            op: row.op,
            terms: row.terms.reduce((acc, t) => { acc[t.body] = t.coef.slice(); return acc; }, {}),
          })),
        },
        freeVelocity: bodyMap(ids, r.freeAll),
        velocity: bodyMap(ids, r.v),
        // linearImpulse is [Jx, Jy]; angularImpulse is the scalar L.
        linearImpulse: bodyMap(ids, r.impulse.map(v => [v[0], v[1]])),
        angularImpulse: bodyMap(ids, r.impulse.map(v => v[2])),
        // The full per-body triple J = [Jx, Jy, L], for consumers that want one array.
        impulse: bodyMap(ids, r.impulse),
        constraints: r.rows.map(c => ({
          index: c.rowIndex,
          op: c.op,
          zero: c.zero,
          lhsFree: c.lhsFree,
          lhsSolved: c.lhsSolved,
          rhs: c.rhs,
          residual: c.residual,
          multiplier: c.multiplier,
          active: c.active,
        })),
        residuals: clone(r.residuals),
        solver: { status: r.status, iterations: r.iterations },
      };
      return out;
    });
    return {
      format: 'impulse-islands/replay',
      version: 1,
      exportedAt: new Date().toISOString(),
      project: meta && meta.label ? { label: meta.label } : {},
      bodies: project.bodies.map(b => ({
        id: b.id, mass: b.mass, inertia: b.inertia, locked: b.locked.slice(),
      })),
      steps,
      summary: {
        stepCount: steps.length,
        bodyCount: project.bodies.length,
        worstConstraintResidual: steps.reduce((m, s) => Math.max(m, s.residuals.constraint), 0),
        worstStationarity: steps.reduce((m, s) => Math.max(m, s.residuals.stationarity), 0),
        worstComplementarity: steps.reduce((m, s) => Math.max(m, s.residuals.complementarity), 0),
      },
    };
  }

  function download(filename, text) {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  const api = { projectJson, replayJson, download };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof root !== 'undefined') root.Exporter = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
