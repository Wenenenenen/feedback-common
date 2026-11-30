/*
 * 编辑状态：勾选轨道、时间区间、音频重打包参数。
 * 支持撤销/重做；解析失败的输入不会写入状态（界面层负责原子替换）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EditState = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function cloneValue(v) {
    if (Array.isArray(v)) return v.map(cloneValue);
    if (v && typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) o[k] = cloneValue(v[k]);
      return o;
    }
    return v;
  }

  function defaults() {
    return {
      selectedTracks: [],
      t0Ns: 0,
      t1Ns: 0,
      repackMode: 'none',
      framesPerBlock: 1,
    };
  }

  function validate(state) {
    const errors = [];
    if (!Array.isArray(state.selectedTracks) || state.selectedTracks.length === 0) {
      errors.push({ code: 'NO_TRACK', field: 'selectedTracks', message: '至少勾选一条轨道' });
    }
    if (!Number.isFinite(state.t0Ns) || state.t0Ns < 0) {
      errors.push({ code: 'INVALID_RANGE', field: 't0Ns', message: 't0 必须为 >= 0 的纳秒整数' });
    }
    if (!Number.isFinite(state.t1Ns) || state.t1Ns <= state.t0Ns) {
      errors.push({ code: 'INVALID_RANGE', field: 't1Ns', message: 't1 必须大于 t0' });
    }
    if (!['none', 'xiph', 'fixed', 'ebml'].includes(state.repackMode)) {
      errors.push({ code: 'INVALID_REPACK', field: 'repackMode', message: '未知重打包模式' });
    }
    if (!Number.isInteger(state.framesPerBlock) || state.framesPerBlock < 1 || state.framesPerBlock > 8) {
      errors.push({ code: 'INVALID_REPACK', field: 'framesPerBlock', message: '每块帧数须为 1..8 的整数' });
    }
    return errors;
  }

  class History {
    constructor(initial) {
      this.initial = cloneValue(initial || defaults());
      this.present = cloneValue(this.initial);
      this.undoStack = [];
      this.redoStack = [];
      this.listeners = [];
    }
    get() { return cloneValue(this.present); }
    canUndo() { return this.undoStack.length > 0; }
    canRedo() { return this.redoStack.length > 0; }
    subscribe(fn) { this.listeners.push(fn); return () => { this.listeners = this.listeners.filter((f) => f !== fn); }; }
    emit(kind) {
      for (const fn of this.listeners) fn(this.get(), { kind, canUndo: this.canUndo(), canRedo: this.canRedo() });
    }
    /** 应用一组修改（浅合并），记录一步撤销。 */
    apply(patch) {
      const next = Object.assign(cloneValue(this.present), cloneValue(patch));
      if (JSON.stringify(next) === JSON.stringify(this.present)) return { changed: false, errors: [] };
      const errors = validate(next);
      if (errors.length) return { changed: false, errors };
      this.undoStack.push(cloneValue(this.present));
      if (this.undoStack.length > 200) this.undoStack.shift();
      this.redoStack = [];
      this.present = next;
      this.emit('apply');
      return { changed: true, errors: [] };
    }
    undo() {
      if (!this.undoStack.length) return false;
      this.redoStack.push(cloneValue(this.present));
      this.present = this.undoStack.pop();
      this.emit('undo');
      return true;
    }
    redo() {
      if (!this.redoStack.length) return false;
      this.undoStack.push(cloneValue(this.present));
      this.present = this.redoStack.pop();
      this.emit('redo');
      return true;
    }
    reset(initial) {
      this.initial = cloneValue(initial || defaults());
      this.present = cloneValue(this.initial);
      this.undoStack = [];
      this.redoStack = [];
      this.emit('reset');
    }
  }

  return { History, defaults, validate, cloneValue };
});
