/* 应用状态、参数化管线编排、撤销/重做（快照式）、错误隔离（失败保留原状态） */
(function (global) {
  'use strict';
  const MC = global.MC || (global.MC = {});

  const PARAM_LIMITS = {
    maxVerts: { min: 16, max: 64, step: 1 },
    maxPrims: { min: 16, max: 126, step: 1 },
    coneWeight: { min: 0, max: 1, step: 0.05 },
  };

  /** 严格校验参数；越界抛 MeshError（带位置），不做静默钳制 */
  function validateParams(p) {
    if (!Number.isInteger(p.maxVerts) || p.maxVerts < 16 || p.maxVerts > 64)
      throw new MC.MeshError(`maxVerts 必须是 [16,64] 整数，实际 ${p.maxVerts}`, '$.maxVerts');
    if (!Number.isInteger(p.maxPrims) || p.maxPrims < 16 || p.maxPrims > 126)
      throw new MC.MeshError(`maxPrims 必须是 [16,126] 整数，实际 ${p.maxPrims}`, '$.maxPrims');
    if (typeof p.coneWeight !== 'number' || !Number.isFinite(p.coneWeight) ||
        p.coneWeight < 0 || p.coneWeight > 1)
      throw new MC.MeshError(`coneWeight 必须在 [0,1]，实际 ${p.coneWeight}`, '$.coneWeight');
    return { maxVerts: p.maxVerts, maxPrims: p.maxPrims, coneWeight: p.coneWeight };
  }

  function clampParams(p) {
    return {
      maxVerts: Math.min(64, Math.max(16, Math.round(p.maxVerts))),
      maxPrims: Math.min(126, Math.max(16, Math.round(p.maxPrims))),
      coneWeight: Math.min(1, Math.max(0, Number(p.coneWeight))),
    };
  }

  /** 完整管线：载入(已校验) -> 分簇 -> 几何富集 -> 剔除核对。返回新状态对象 */
  function buildPipeline(mesh, paramsOverride) {
    const params = validateParams({ ...mesh.params, ...(paramsOverride || {}) });
    const t0 = performance.now();
    const clusters = MC.clusterMesh(mesh, params);
    const t1 = performance.now();
    MC.enrichClusters(mesh, clusters);
    const t2 = performance.now();
    const cull = MC.runCulling(mesh, clusters, mesh.instances, mesh.cameras);
    const t3 = performance.now();
    const mshlBytes = MC.buildMSHL(mesh, clusters, params);
    const t4 = performance.now();
    return {
      mesh,
      params,
      clusters,
      cull,
      mshlBytes,
      timings: {
        clusterMs: t1 - t0,
        geometryMs: t2 - t1,
        cullMs: t3 - t2,
        mshlMs: t4 - t3,
        totalMs: t4 - t0,
      },
    };
  }

  /** 历史管理：参数/数据源变化产生快照；撤销重做保留完整管线结果 */
  class History {
    constructor(limit = 50) {
      this.stack = [];
      this.index = -1;
      this.limit = limit;
    }
    get current() { return this.index >= 0 ? this.stack[this.index] : null; }
    get canUndo() { return this.index > 0; }
    get canRedo() { return this.index < this.stack.length - 1; }
    push(snapshot) {
      // 丢弃 redo 分支
      this.stack = this.stack.slice(0, this.index + 1);
      this.stack.push(snapshot);
      if (this.stack.length > this.limit) this.stack.shift();
      this.index = this.stack.length - 1;
    }
    undo() {
      if (!this.canUndo) return null;
      this.index--;
      return this.current;
    }
    redo() {
      if (!this.canRedo) return null;
      this.index++;
      return this.current;
    }
  }

  /**
   * 尝试应用新数据源/参数；任何抛出都返回错误且不改变当前状态。
   * @param {History} history
   * @param {{mesh?, params?}} change
   */
  function commitChange(history, change, currentMesh) {
    try {
      const baseMesh = change.mesh || currentMesh;
      if (!baseMesh) throw new MC.MeshError('尚未载入网格', '$');
      const snapshot = buildPipeline(baseMesh, change.params || baseMesh.params);
      history.push(snapshot);
      return { ok: true, snapshot: history.current };
    } catch (err) {
      return { ok: false, error: err };
    }
  }

  MC.PARAM_LIMITS = PARAM_LIMITS;
  MC.clampParams = clampParams;
  MC.validateParams = validateParams;
  MC.buildPipeline = buildPipeline;
  MC.History = History;
  MC.commitChange = commitChange;

  if (typeof module !== 'undefined' && module.exports) module.exports = MC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
