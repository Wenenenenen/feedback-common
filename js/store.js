/* Project-level state: streams, clips, undo/redo, persisted case subset. */
(function (root) {
  'use strict';
  const AVC = root.AVC || (root.AVC = {});
  const App = (AVC.App = AVC.App || {});

  App.MAX_STREAMS = 4;
  App.MAX_BYTES = 64 * 1024 * 1024;
  App.MAX_NALS = 200000;

  App.createStore = function () {
    const listeners = new Set();
    const state = {
      streams: [], // { id, name, bytes, format, bytesCount, status, error, model }
      clips: [], // { id, streamId, startAu, endAu }
      autoPrune: false,
      format: 'annexb',
      lastExport: null,
      lastError: null,
      history: [],
      future: [],
      auditOpen: false,
      activeStreamId: null,
      selection: null, // { streamId, auIndex }
    };

    function cloneForHistory(s) {
      // Stream records are immutable after loading, so history keeps references
      // (bulk bytes are never copied). Clips and options are copied.
      return {
        streams: s.streams.slice(),
        clips: s.clips.map((c) => ({ ...c })),
        autoPrune: s.autoPrune,
        format: s.format,
        activeStreamId: s.activeStreamId,
      };
    }

    function snapshot() {
      const snap = cloneForHistory(state);
      state.history.push(snap);
      if (state.history.length > 60) state.history.shift();
      state.future.length = 0;
    }

    function applySnapshot(snap) {
      state.streams = snap.streams.slice();
      state.clips = snap.clips.map((c) => ({ ...c }));
      state.autoPrune = snap.autoPrune;
      state.format = snap.format;
      state.activeStreamId = snap.activeStreamId;
      if (!state.streams.some((s) => s.id === state.activeStreamId)) {
        state.activeStreamId = state.streams.length ? state.streams[0].id : null;
      }
      state.lastExport = null;
    }

    const store = {
      state,
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      emit() {
        for (const fn of listeners) fn(state);
      },
      snapshot,
      canUndo() {
        return state.history.length > 0;
      },
      canRedo() {
        return state.future.length > 0;
      },
      undo() {
        if (!state.history.length) return false;
        const cur = cloneForHistory(state);
        state.future.push(cur);
        const snap = state.history.pop();
        applySnapshot(snap);
        store.emit();
        return true;
      },
      redo() {
        if (!state.future.length) return false;
        state.history.push(cloneForHistory(state));
        const snap = state.future.pop();
        applySnapshot(snap);
        store.emit();
        return true;
      },
      totalBytes() {
        return state.streams.reduce((s, x) => s + (x.bytesCount || 0), 0);
      },
      totalNals() {
        return state.streams.reduce((s, x) => s + (x.model ? x.model.nals.length : 0), 0);
      },
    };
    return store;
  };
})(typeof window !== 'undefined' ? window : globalThis);
