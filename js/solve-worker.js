/*
 * solve-worker.js — dedicated worker for the QP solve.
 * Loads the UMD numerical core via importScripts (same directory over HTTP).
 * Protocol:
 *   in:  { id, payload }  (payload = Solver.solveCase options)
 *   out: { id, type:'progress', frac, phase }
 *        { id, ok:true, M, N, p, missing, repairedFull, stats }
 *        { id, ok:false, error:{ name, message, errors } }
 * The repairedFull Float64Array is transferred back (zero-copy).
 */
/* global self, importScripts */
importScripts("./solver.js");

self.onmessage = function (e) {
  var msg = e.data || {};
  var id = msg.id;
  try {
    var payload = msg.payload || {};
    payload.onProgress = function (frac, phase) {
      self.postMessage({ id: id, type: "progress", frac: frac, phase: phase });
    };
    var r = self.DropoutSolver.solveCase(payload);
    self.postMessage(
      {
        id: id,
        ok: true,
        M: r.M, N: r.N, p: r.p,
        missing: r.missing,
        repairedFull: r.repairedFull,
        regions: r.regions,
        stats: r.stats
      },
      [r.repairedFull.buffer]
    );
  } catch (err) {
    self.postMessage({
      id: id,
      ok: false,
      error: {
        name: err && err.name ? err.name : "Error",
        message: err && err.message ? err.message : String(err),
        errors: err && err.errors ? err.errors : null
      }
    });
  }
};
