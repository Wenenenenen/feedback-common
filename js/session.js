/* Impulse Islands — session state, per-step cache, history and replay.
 *
 * A session owns a normalized project and memoises solved steps. Each step's
 * result depends only on the bodies (fixed), that step's delta and rows, and
 * the velocity entering the step. Editing step k replaces its delta/rows
 * object and nulls the cache from k on, so everything after recomputes from
 * the new state.
 *
 * Undo/redo stacks hold deep copies of the whole pulse script (deltas and
 * rows for every step). Restoring one is O(steps) and replay is lazy: only
 * the steps up to the displayed one are solved.
 */
(function (root) {
  'use strict';

  const Model = root.Model || (typeof require !== 'undefined' ? require('./model.js') : null);
  const Sim = root.Sim || (typeof require !== 'undefined' ? require('./sim.js') : null);
  if (!root.QP && typeof require !== 'undefined') require('./qp.js');
  if (!root.QP) throw new Error('qp.js must load before session.js');

  const UNDO_LIMIT = 300;

  function cloneDeep(x) {
    if (Array.isArray(x)) return x.map(cloneDeep);
    if (x && typeof x === 'object') {
      const o = {};
      for (const k of Object.keys(x)) o[k] = cloneDeep(x[k]);
      return o;
    }
    return x;
  }

  function createSession(project) {
    const state = {
      project: cloneDeep(project),
      index: Sim.buildIndex(project),
      initialVelocity: Sim.initialVelocity(project, Sim.buildIndex(project)),
      cache: new Array(project.steps.length).fill(null),
      undoStack: [],
      redoStack: [],
      cursor: -1,
      label: '未命名工程',
      sourceName: null,
    };
    state.cache = new Array(state.project.steps.length).fill(null);

    function invalidateFrom(step) {
      for (let s = Math.max(step, 0); s < state.cache.length; s++) state.cache[s] = null;
    }

    function pushUndo(tag) {
      state.undoStack.push({ tag, steps: cloneDeep(state.project.steps), cursor: state.cursor });
      if (state.undoStack.length > UNDO_LIMIT) state.undoStack.shift();
      state.redoStack.length = 0;
    }

    // Memo entries are reusable only when the entering velocity is the same
    // object as when they were solved: cached results carry their velocity
    // arrays forward, and any invalidation nulls the entry instead of
    // mutating it, so the identity test is exact.
    function solveAt(s, prevVelocity) {
      if (s < 0 || s >= state.project.steps.length) return null;
      const cached = state.cache[s];
      if (cached && cached.prevVelocity === prevVelocity) return cached;
      const result = Sim.solveStep(state.project.steps[s], prevVelocity, state.index);
      const entry = { result, prevVelocity };
      state.cache[s] = entry;
      return entry;
    }

    /**
     * Solve steps 0..upTo. Each item is
     * {step, freeVelocity, velocity, impulse, result}.
     */
    function solveThrough(upTo) {
      finish(upTo);
      const out = [];
      let v = state.initialVelocity;
      const last = Math.min(upTo, state.project.steps.length - 1);
      for (let s = 0; s <= last; s++) {
        const entry = solveAt(s, v);
        out.push({
          step: s,
          freeVelocity: entry.result.freeAll,
          velocity: entry.result.v,
          impulse: entry.result.impulse,
          result: entry.result,
        });
        v = entry.result.v;
      }
      return out;
    }

    function solveAll() {
      return state.project.steps.length === 0 ? [] : solveThrough(state.project.steps.length - 1);
    }

    function stepResult(s) {
      const chain = solveThrough(s);
      return chain.length ? chain[chain.length - 1] : null;
    }

    function velocityBefore(s) {
      const chain = solveThrough(s - 1);
      return chain.length ? chain[chain.length - 1].velocity : state.initialVelocity;
    }

    /** Clamp a requested cursor to the valid range. */
    function finish(upTo) {
      const n = state.project.steps.length;
      if (n === 0) return -1;
      const c = Math.max(0, Math.min(upTo, n - 1));
      if (state.cursor !== c) state.cursor = c;
      return c;
    }

    // ---- editing ---------------------------------------------------------

    function setImpulse(stepIndex, bodyId, comp, value) {
      if (!(stepIndex >= 0 && stepIndex < state.project.steps.length)) {
        return { ok: false, message: `第 ${stepIndex} 拍不存在` };
      }
      const bi = state.index.index.get(bodyId);
      if (bi === undefined) return { ok: false, message: `刚体 "${bodyId}" 不存在` };
      const body = state.index.bodies[bi];
      if (body.locked.includes(comp)) {
        return { ok: false, message: `刚体 "${bodyId}" 的 ${Model.COMP_NAMES[comp]} 已锁定，不能施加冲击` };
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, message: '冲击必须是有限数值' };
      }
      pushUndo(`edit:${stepIndex}:${bodyId}:${comp}`);
      // Replace the delta object rather than mutating it: older undo
      // snapshots hold deep copies, but explicit replacement keeps every
      // reference held elsewhere in the UI from seeing a torn update.
      const step = state.project.steps[stepIndex];
      const nextDelta = {};
      for (const id of Object.keys(step.delta)) nextDelta[id] = step.delta[id].slice();
      if (!nextDelta[bodyId]) nextDelta[bodyId] = [0, 0, 0];
      nextDelta[bodyId][comp] = value;
      step.delta = nextDelta;
      invalidateFrom(stepIndex);
      return { ok: true };
    }

    function getImpulse(stepIndex, bodyId, comp) {
      const step = state.project.steps[stepIndex];
      if (!step || !step.delta[bodyId]) return 0;
      return step.delta[bodyId][comp] || 0;
    }

    /** Replace a row's arithmetic (op / coefficients) in place. */
    function setRow(stepIndex, rowIndex, row) {
      const step = state.project.steps[stepIndex];
      if (!step || !step.rows[rowIndex]) return { ok: false, message: '约束不存在' };
      pushUndo(`row:${stepIndex}:${rowIndex}`);
      step.rows[rowIndex] = cloneDeep(row);
      invalidateFrom(stepIndex);
      return { ok: true };
    }

    function undo() {
      const snap = state.undoStack.pop();
      if (!snap) return { ok: false, message: '没有可撤销的操作' };
      state.redoStack.push({ tag: snap.tag, steps: cloneDeep(state.project.steps), cursor: state.cursor });
      state.project.steps = snap.steps;
      state.cursor = Math.min(snap.cursor, state.project.steps.length - 1);
      invalidateFrom(0);
      return { ok: true, tag: snap.tag };
    }

    function redo() {
      const snap = state.redoStack.pop();
      if (!snap) return { ok: false, message: '没有可重做的操作' };
      state.undoStack.push({ tag: snap.tag, steps: cloneDeep(state.project.steps), cursor: state.cursor });
      state.project.steps = snap.steps;
      state.cursor = Math.min(snap.cursor, state.project.steps.length - 1);
      invalidateFrom(0);
      return { ok: true, tag: snap.tag };
    }

    /** Swap in a new project (import / reset). Returns the normalization result. */
    function replaceProject(raw) {
      const norm = Model.normalizeProject(raw);
      if (!norm.ok) return norm;
      state.project = cloneDeep(norm.project);
      state.index = Sim.buildIndex(state.project);
      state.initialVelocity = Sim.initialVelocity(state.project, state.index);
      state.cache = new Array(state.project.steps.length).fill(null);
      state.undoStack.length = 0;
      state.redoStack.length = 0;
      state.cursor = -1;
      return norm;
    }

    return {
      state,
      solveAt,
      solveThrough,
      solveAll,
      stepResult,
      velocityBefore,
      setImpulse,
      getImpulse,
      setRow,
      undo,
      redo,
      replaceProject,
      setCursor(s) { return finish(s); },
      canUndo: () => state.undoStack.length > 0,
      canRedo: () => state.redoStack.length > 0,
    };
  }

  const api = { createSession, cloneDeep };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof root !== 'undefined') root.Session = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
