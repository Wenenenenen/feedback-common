// 应用状态与撤销/重做。快照保存完整场景（columns 深拷贝 + agent 参数），
// 任何编辑动作先压栈再烘焙；栈有上限，避免长会话内存膨胀。

import { parseScene, bakeScene } from './bake.js';

const UNDO_LIMIT = 100;

export class EditorStore {
  constructor(sceneInput) {
    this.base = parseScene(sceneInput);
    this.undoStack = [];
    this.redoStack = [];
    this.listeners = new Set();
    this.result = bakeScene(this.base);
    this.lastError = null;
  }

  /** 订阅场景变化，返回取消订阅函数。 */
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn(this);
  }

  currentSnapshot() {
    return {
      agent: { ...this.base.agent },
      columns: this.base.columns.map((col) => col.map((s) => [s[0], s[1]])),
    };
  }

  /** 以快照形式压栈并应用一个产生新场景的变更函数；失败回滚并抛错。 */
  mutate(label, fn) {
    const snap = this.currentSnapshot();
    let next;
    try {
      next = fn({
        agent: { ...this.base.agent },
        columns: this.base.columns.map((col) => col.map((s) => [s[0], s[1]])),
      });
      // 先试烘焙验证合法性
      const trial = parseScene({
        width: this.base.width,
        height: this.base.height,
        ceiling: this.base.ceiling,
        agent: next.agent,
        columns: next.columns,
      });
      bakeScene(trial);
      this.undoStack.push({ label, snapshot: snap });
      if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
      this.redoStack.length = 0;
      this.base = trial;
      this.result = bakeScene(trial);
      this.lastError = null;
      this.emit();
      return true;
    } catch (err) {
      this.lastError = err;
      this.emit();
      return false;
    }
  }

  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }

  undo() {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.redoStack.push({ label: entry.label, snapshot: this.currentSnapshot() });
    this.applySnapshot(entry.snapshot);
    return true;
  }

  redo() {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.undoStack.push({ label: entry.label, snapshot: this.currentSnapshot() });
    this.applySnapshot(entry.snapshot);
    return true;
  }

  applySnapshot(snap) {
    const scene = parseScene({
      width: this.base.width,
      height: this.base.height,
      ceiling: this.base.ceiling,
      agent: snap.agent,
      columns: snap.columns,
    });
    this.base = scene;
    this.result = bakeScene(scene);
    this.lastError = null;
    this.emit();
  }

  // ---- 编辑动作 ---------------------------------------------------------

  /** 替换某柱的全部区间（调用方给原始区间，内部会走 parse 合并校验）。 */
  setColumn(cell, segments, label = '编辑柱') {
    return this.mutate(label, (draft) => {
      draft.columns[cell] = segments.map((s) => [s[0], s[1]]);
      return draft;
    });
  }

  /** 在某柱追加一个实心段。 */
  addSegment(cell, lo, hi) {
    return this.mutate(`添加实心段 [${lo},${hi})`, (draft) => {
      draft.columns[cell].push([lo, hi]);
      return draft;
    });
  }

  /** 删除某柱的第 index 个（合并后）区间。 */
  removeSegment(cell, index) {
    return this.mutate('删除实心段', (draft) => {
      draft.columns[cell].splice(index, 1);
      return draft;
    });
  }

  /** 调整 agent 参数（height/climb/radius 任一）。 */
  setAgent(patch, label) {
    const key = Object.keys(patch)[0];
    return this.mutate(label || `调整${key}`, (draft) => {
      Object.assign(draft.agent, patch);
      return draft;
    });
  }

  /** 整块加载新场景（清空历史）。 */
  loadScene(sceneInput) {
    const scene = parseScene(sceneInput);
    const result = bakeScene(scene);
    this.base = scene;
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.result = result;
    this.lastError = null;
    this.emit();
  }
}
