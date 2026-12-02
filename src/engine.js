/* ScoreSwitch — sample-frame-exact score section switching. Pure logic.
 *
 * Time model
 *   A segment is anchored at (enableFrame, entryBeat): the frame it became the
 *   logical segment and the beat position it holds there. The initial segment
 *   is anchored at (0, 0). Bars count from beat 0 of the segment, so bar lines
 *   fall on beats that are multiples of the segment's beatsPerBar; entryBeat
 *   may sit anywhere including mid-bar.
 *
 *   The frame of an integer beat g (g >= entryBeat) is
 *       enableFrame + ceil((g - entryBeat) * 60 * sr / bpm)
 *   evaluated as one exact integer division per query. Rounded beat steps are
 *   never accumulated; every beat is measured from the anchor.
 *
 * Trigger
 *   The edge's grid picks the first grid point at or after the request frame
 *   (and at or after any open fade's end frame, since a fade may not overlap):
 *     beat — every integer beat
 *     bar  — every beat that is a multiple of the source's beatsPerBar
 *   The fade starts at that frame. The edge's entryBeat is the target's beat
 *   at that frame. The fade length is measured in source beats and rounded up
 *   to frames: ceil(fadeBeats * 60 * sr / sourceBpm).
 *
 * Frame protocol, in order
 *   1. close any fade whose end frame has been reached;
 *   2. collect every request stamped at this frame, keep the highest priority,
 *      ties going to the one that arrived last (file order);
 *   3. apply it, then open a pending fade whose start frame has been reached.
 *   Opening a fade switches the logical segment immediately. A new fade may
 *   open on the end frame of the previous one (and not before).
 *
 * Request dispositions
 *   accepted  — replaces the pending switch; the fade is scheduled.
 *   cancelled — points at the current logical segment; the pending is dropped
 *               (or nothing was pending).
 *   rejected  — no edge from the current segment; the pending is untouched.
 *   skipped   — same-frame loser of the priority/tie-break selection.
 */
(function (global) {
  'use strict';

  const DEFAULT_SR = 48000;
  const MAX_FRAME = 1e9;

  function gcd(a, b) {
    a = Math.abs(a); b = Math.abs(b);
    while (b) { const t = a % b; a = b; b = t; }
    return a || 1;
  }
  function ceilDiv(n, d) { return -Math.floor(-n / d); }
  function floorDiv(n, d) { return Math.floor(n / d); }
  // Exact ceil(n * a / b) for non-negative integers, using BigInt only when the
  // intermediate product leaves the safe integer range (extreme BPMs far into
  // the 1e9-frame timeline).
  function ceilMulDiv(n, a, b) {
    const prod = n * a;
    if (Number.isSafeInteger(prod)) return -Math.floor(-prod / b);
    const big = BigInt(n) * BigInt(a);
    const bb = BigInt(b);
    return Number((big + bb - 1n) / bb);
  }
  // Exact floor((n - 1) * a / b) for the inverse query.
  function floorSubMulDiv(n, a, b) {
    const prod = (n - 1) * a;
    if (Number.isSafeInteger(prod)) return Math.floor(prod / b);
    return Number((BigInt(n - 1) * BigInt(a)) / BigInt(b));
  }

  function validateScore(raw) {
    const errors = [];
    const segments = new Map();
    const edges = new Map();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['根节点需为 JSON 对象'] };
    const segList = Array.isArray(raw.segments) ? raw.segments : null;
    if (!segList) errors.push('缺少 segments 数组');
    else if (!segList.length) errors.push('segments 不能为空');
    else if (segList.length > 32) errors.push(`段数 ${segList.length} 超过上限 32`);
    (segList || []).forEach((s, i) => {
      if (!s || typeof s !== 'object') { errors.push(`段 #${i + 1} 不是对象`); return; }
      const tag = typeof s.id === 'string' && s.id ? `「${s.id}」` : `#${i + 1}`;
      const before = errors.length;
      if (typeof s.id !== 'string' || !s.id) errors.push(`段 ${tag} 缺少字符串 id`);
      else if (segments.has(s.id)) errors.push(`段 id 重复：${s.id}`);
      const bp = s.bpm;
      if (!Array.isArray(bp) || bp.length !== 2
        || !Number.isInteger(bp[0]) || !Number.isInteger(bp[1])
        || bp[0] <= 0 || bp[1] <= 0) {
        errors.push(`段 ${tag} 的 bpm 需为 [正整数, 正整数]`);
      } else if (bp[0] / bp[1] < 1 || bp[0] / bp[1] > 1000 || bp[0] > 1e6 || bp[1] > 1000) {
        errors.push(`段 ${tag} 的 bpm 需在 1–1000 之间（分子 ≤ 1e6，分母 ≤ 1000）`);
      }
      if (!Number.isInteger(s.beatsPerBar) || s.beatsPerBar < 1 || s.beatsPerBar > 64) {
        errors.push(`段 ${tag} 的 beatsPerBar 需为 1–64 的整数`);
      }
      if (s.toneHz != null && (!(Number(s.toneHz) >= 20) || !(Number(s.toneHz) <= 20000))) {
        errors.push(`段 ${tag} 的 toneHz 需在 20–20000 之间`);
      }
      if (errors.length === before) {
        segments.set(s.id, {
          id: s.id, index: segments.size,
          bpmNum: bp[0], bpmDen: bp[1], bpm: bp[0] / bp[1],
          beatsPerBar: s.beatsPerBar,
          toneHz: s.toneHz != null ? Number(s.toneHz) : 440,
        });
      }
    });
    if (segments.size && !segments.has(raw.initial)) {
      errors.push(`initial 段「${raw.initial}」不存在`);
    }
    const edgeList = Array.isArray(raw.edges) ? raw.edges : [];
    const seen = new Set();
    edgeList.forEach((e, i) => {
      const bad = [];
      if (!e || typeof e !== 'object') { errors.push(`转场 #${i + 1} 不是对象`); return; }
      if (!segments.has(e.from)) bad.push(`from「${e.from}」不存在`);
      if (!segments.has(e.to)) bad.push(`to「${e.to}」不存在`);
      if (e.grid !== 'beat' && e.grid !== 'bar') bad.push('grid 只能是 beat 或 bar');
      if (!Number.isInteger(e.entryBeat) || e.entryBeat < 0 || e.entryBeat > 1e6) {
        bad.push('entryBeat 需为非负整数');
      }
      const fb = e.fadeBeats;
      if (!Array.isArray(fb) || fb.length !== 2
        || !Number.isInteger(fb[0]) || !Number.isInteger(fb[1])
        || fb[0] <= 0 || fb[1] <= 0) {
        bad.push('fadeBeats 需为 [正分子, 正分母]');
      } else if (fb[0] / fb[1] > 64) {
        bad.push('fadeBeats 不能超过 64 拍');
      }
      if (bad.length) { errors.push(`转场 #${i + 1}：${bad.join('；')}`); return; }
      const key = e.from + '\u0000' + e.to;
      if (seen.has(key)) { errors.push(`重复转场 ${e.from} → ${e.to}`); return; }
      seen.add(key);
      edges.set(key, {
        from: e.from, to: e.to, grid: e.grid,
        entryBeat: e.entryBeat,
        fadeNum: fb[0], fadeDen: fb[1],
        fadeBeats: fb[0] / fb[1],
      });
    });
    if (errors.length) return { errors };
    return { errors: [], score: { initial: raw.initial, segments, edges } };
  }

  function normalizeRequests(rawList) {
    const errors = [];
    if (!Array.isArray(rawList)) return { errors: ['requests 需为数组'], requests: [] };
    if (rawList.length > 100000) return { errors: [`请求数 ${rawList.length} 超过上限 100000`], requests: [] };
    const requests = new Array(rawList.length);
    for (let i = 0; i < rawList.length; i++) {
      const r = rawList[i];
      if (!r || typeof r !== 'object') { errors.push(`请求 #${i + 1} 不是对象`); continue; }
      const frame = Number(r.frame);
      if (!Number.isInteger(frame) || frame < 0 || frame > MAX_FRAME) {
        errors.push(`请求 #${i + 1} 的 frame 需为 0–10 亿的整数`);
      }
      if (!Number.isFinite(Number(r.priority))) errors.push(`请求 #${i + 1} 的 priority 需为数字`);
      if (typeof r.to !== 'string' || !r.to) errors.push(`请求 #${i + 1} 缺少 to`);
      requests[i] = {
        index: i,
        frame: Number.isInteger(frame) ? frame : 0,
        priority: Number(r.priority) || 0,
        to: String(r.to == null ? '' : r.to),
        raw: r,
      };
    }
    return { errors, requests };
  }

  function makeEngine(score, sr) {
    const sampleRate = Math.round(sr || DEFAULT_SR);
    const segs = score.segments;
    const edges = score.edges;
    const FPB = 60 * sampleRate; // frame-beats numerator: 60 * sr

    let state = null;

    function fadeFrames(edge) {
      const src = segs.get(edge.from);
      return ceilMulDiv(edge.fadeNum * src.bpmDen, FPB, edge.fadeDen * src.bpmNum);
    }

    // Frame of integer beat g for a block anchored at (start, entryBeat).
    function frameOfBeat(block, g) {
      const s = segs.get(block.segId);
      const rel = g - block.entryBeat;
      if (rel <= 0) return block.start;
      return block.start + ceilMulDiv(rel * s.bpmDen, FPB, s.bpmNum);
    }
    // Continuous beat value at a frame for a block.
    function beatAt(block, frame) {
      const s = segs.get(block.segId);
      const rel = frame - block.start;
      if (rel <= 0) return block.entryBeat;
      return block.entryBeat + (rel * s.bpmNum) / (FPB * s.bpmDen);
    }
    // First integer beat offset k >= 0 whose frame is >= threshold.
    function firstBeatOffsetAtOrAfter(block, threshold) {
      const s = segs.get(block.segId);
      const d = Math.max(0, threshold - block.start);
      if (d === 0) return 0;
      // smallest k >= 0 with ceil(k*FPB*den/num) >= d
      const k = floorSubMulDiv(d, s.bpmNum, FPB * s.bpmDen) + 1;
      return Math.max(0, k);
    }

    function gridBeat(block, threshold, grid) {
      const s = segs.get(block.segId);
      const k = firstBeatOffsetAtOrAfter(block, threshold);
      let g = block.entryBeat + k;
      if (grid === 'bar') {
        const bpb = s.beatsPerBar;
        g = ceilDiv(g, bpb) * bpb;
      }
      return g;
    }

    function schedulePending(block, edge, atFrame, threshold) {
      const g = gridBeat(block, threshold, edge.grid);
      const start = frameOfBeat(block, g);
      const length = fadeFrames(edge);
      return {
        edge, from: block.segId, to: edge.to,
        requestFrame: atFrame, start, end: start + length,
        fadeFrames: length, triggerBeat: g, entryBeat: edge.entryBeat,
        anchorFrom: block,
      };
    }

    function reset() {
      const initial = segs.get(score.initial);
      const root = { segId: score.initial, start: 0, entryBeat: 0, from: null, fadeEnd: null, requestFrame: null, priority: null, triggerBeat: 0, fadeFrames: 0 };
      state = {
        frame: 0,
        active: score.initial,
        block: root,
        fade: null,
        pending: null,
        blocks: [root],
        dispositions: null,
        transitions: [],
        requests: [],
        elapsed: 0,
        lastFrame: 0,
        initial,
      };
    }

    function skipReason(reqs, i, winner) {
      const a = reqs[i], b = reqs[winner];
      if (a.priority < b.priority) return { decision: 'skipped', reason: `同帧优先级 ${a.priority} 低于 ${b.priority}（请求 #${b.index + 1}）` };
      return { decision: 'skipped', reason: `同帧同优先级，请求 #${b.index + 1} 更晚到达` };
    }

    function handleRequest(req, pendingBefore) {
      const block = state.block;
      const active = state.active;
      const from = active;
      // During an open fade the logical segment is the fade target; a pending
      // switch may also be waiting for the fade to end.
      const out = {
        index: req.index, frame: req.frame, priority: req.priority, to: req.to,
        from, fadeOpen: !!state.fade,
        before: pendingBefore ? { to: pendingBefore.to, start: pendingBefore.start } : null,
        decision: 'rejected', reason: '',
        start: null, end: null, triggerBeat: null, fadeFrames: null,
      };
      if (req.to === active) {
        const had = !!state.pending;
        if (had) {
          state.pending = null;
          out.reason = '指向当前段，待切已取消';
        } else {
          out.reason = '指向当前段，无待切可取消';
        }
        out.decision = 'cancelled';
        return out;
      }
      const edge = edges.get(active + '\u0000' + req.to);
      if (!edge) {
        out.reason = `无「${active} → ${req.to}」转场边，待切不变`;
        out.decision = 'rejected';
        return out;
      }
      let threshold = req.frame;
      let deferred = false;
      if (state.fade) {
        // A new fade may not open before the current one ends; wait for the
        // first grid point at or after the end frame.
        threshold = Math.max(threshold, state.fade.end);
        deferred = true;
      }
      const p = schedulePending(block, edge, req.frame, threshold);
      // If the pending switch could not start because a fade is open, its start
      // is pushed to the fade end by construction above.
      state.pending = p;
      out.decision = 'accepted';
      out.start = p.start;
      out.end = p.end;
      out.triggerBeat = p.triggerBeat;
      out.fadeFrames = p.fadeFrames;
      out.reason = `${deferred ? '淡化结束后 ' : ''}第 ${p.start} 帧开始淡化 · 拍 ${p.triggerBeat} · ${p.fadeFrames} 帧`;
      return out;
    }

    function openPending() {
      const p = state.pending;
      state.pending = null;
      const block = {
        segId: p.to, start: p.start, entryBeat: p.entryBeat,
        from: p.from, fadeEnd: p.end, requestFrame: p.requestFrame,
        triggerBeat: p.triggerBeat, fadeFrames: p.fadeFrames,
        fadeBeatsNum: p.edge.fadeNum, fadeBeatsDen: p.edge.fadeDen,
        grid: p.edge.grid,
      };
      state.blocks.push(block);
      state.fade = {
        start: p.start, end: p.end, from: p.from, to: p.to,
        anchorFrom: p.anchorFrom,
      };
      state.active = p.to;
      state.block = block;
      state.transitions.push(block);
    }

    function run(requests) {
      const t0 = (typeof performance !== 'undefined' ? performance : Date).now();
      reset();
      state.requests = requests;
      const disp = new Array(requests.length);
      state.dispositions = disp;
      const n = requests.length;
      // stable sort by frame, then index
      const order = requests.map((_, i) => i).sort((a, b) => (requests[a].frame - requests[b].frame) || (requests[a].index - requests[b].index));
      let oi = 0;
      let frame = 0;
      let guard = 0;
      while (true) {
        let next = Infinity;
        if (oi < n) next = Math.min(next, requests[order[oi]].frame);
        if (state.pending) next = Math.min(next, state.pending.start);
        if (state.fade) next = Math.min(next, state.fade.end);
        if (!Number.isFinite(next)) break;
        frame = Math.max(frame, next);
        // A fade ending here stops being open, so this frame may hold a new
        // fade. Requests are collected next, as the frame protocol says; a
        // fade due this frame opens after them.
        if (state.fade && frame >= state.fade.end) state.fade = null;
        if (oi < n && requests[order[oi]].frame === frame) {
          let oj = oi;
          while (oj < n && requests[order[oj]].frame === frame) oj += 1;
          let winner = order[oi];
          for (let k = oi + 1; k < oj; k++) {
            const cand = order[k];
            if (requests[cand].priority >= requests[winner].priority) winner = cand;
          }
          for (let k = oi; k < oj; k++) {
            const idx = order[k];
            if (idx === winner) {
              const res = handleRequest(requests[idx], null);
              disp[idx] = res;
            } else {
              const res = skipReason(requests, idx, winner);
              disp[idx] = {
                index: idx, frame: requests[idx].frame, priority: requests[idx].priority,
                to: requests[idx].to, from: state.active, fadeOpen: !!state.fade,
                before: state.pending ? { to: state.pending.to, start: state.pending.start } : null,
                decision: res.decision, reason: res.reason, pending: state.pending ? state.pending.to : null,
                start: null, end: null, triggerBeat: null, fadeFrames: null,
              };
            }
          }
          oi = oj;
        }
        // A transition scheduled by this frame's request may itself start on
        // this frame (the end frame of a fade may open a new transition).
        if (state.pending && state.pending.start <= frame) {
          if (state.fade && state.pending.start < state.fade.end) state.pending.start = state.fade.end;
          if (!state.fade) openPending();
        }
        guard += 1;
        if (guard > 2000000 + n * 4) break;
      }
      state.frame = frame;
      state.lastFrame = frame;
      state.elapsed = (typeof performance !== 'undefined' ? performance : Date).now() - t0;
      return state;
    }

    // ---- playback queries (work from the computed blocks) ----
    function blockIndexAt(frame) {
      const b = state.blocks;
      let lo = 0, hi = b.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (b[mid].start <= frame) lo = mid; else hi = mid - 1;
      }
      return lo;
    }

    function describeAt(frame) {
      const blocks = state.blocks;
      const i = blockIndexAt(frame);
      const cur = blocks[i];
      const prev = i > 0 ? blocks[i - 1] : null;
      const inFade = cur.fadeEnd != null && frame < cur.fadeEnd && prev != null;
      const out = {
        frame,
        logical: cur.segId,
        logicalStart: cur.start,
        entryBeat: cur.entryBeat,
        beat: beatAt(cur, frame),
        fade: null,
        mix: [],
      };
      if (inFade) {
        const span = cur.fadeEnd - cur.start;
        const p = span > 0 ? Math.min(1, Math.max(0, (frame - cur.start) / span)) : 1;
        out.fade = {
          from: cur.from, to: cur.segId, start: cur.start, end: cur.fadeEnd,
          progress: p, entryBeat: cur.entryBeat, triggerBeat: cur.triggerBeat,
          fadeBeats: cur.fadeBeatsNum + '/' + cur.fadeBeatsDen,
        };
        out.mix = [
          { segId: cur.from, gain: 1 - p, beat: beatAt(prev, frame) },
          { segId: cur.segId, gain: p, beat: beatAt(cur, frame) },
        ];
        out.mixedBeat = (1 - p) * beatAt(prev, frame) + p * beatAt(cur, frame);
      } else {
        out.mix = [{ segId: cur.segId, gain: 1, beat: out.beat }];
        out.mixedBeat = out.beat;
      }
      return out;
    }

    // Gain of block j at a frame: ramp in over its own fade, ramp out over the
    // next block's fade, unity in between.
    function gainOfBlock(j, frame) {
      const blocks = state.blocks;
      let g = 1;
      const b = blocks[j];
      if (b.fadeEnd != null && frame < b.fadeEnd) {
        const span = b.fadeEnd - b.start;
        g = span > 0 ? Math.max(0, Math.min(1, (frame - b.start) / span)) : 1;
      }
      const next = blocks[j + 1];
      if (next && next.fadeEnd != null) {
        const span = next.fadeEnd - next.start;
        const p = span > 0 ? Math.max(0, Math.min(1, (frame - next.start) / span)) : 1;
        g *= 1 - p;
      }
      return g;
    }

    // Click ticks for one block within [f0, f1).
    function ticks(block, f0, f1, out) {
      if (!block) return out;
      const s = segs.get(block.segId);
      const k0 = firstBeatOffsetAtOrAfter(block, f0);
      const A = FPB * s.bpmDen;
      const B = s.bpmNum;
      for (let k = k0; ; k++) {
        const fr = block.start + (k === 0 ? 0 : ceilMulDiv(k, A, B));
        if (fr >= f1) break;
        const beat = block.entryBeat + k;
        out.push({
          frame: fr, beat, segId: block.segId,
          accent: ((beat % s.beatsPerBar) + s.beatsPerBar) % s.beatsPerBar === 0,
        });
      }
      return out;
    }

    // Every audible tick in [f0, f1) from all blocks whose clocks overlap it.
    function ticksBetween(f0, f1) {
      f0 = Math.max(0, Math.floor(f0));
      f1 = Math.max(f0, Math.ceil(f1));
      const out = [];
      const blocks = state.blocks;
      for (let j = Math.max(0, blockIndexAt(f0) - 1); j < blocks.length; j++) {
        const b = blocks[j];
        if (b.start >= f1) break;
        const next = blocks[j + 1];
        const audibleEnd = next && next.fadeEnd != null ? next.fadeEnd : Infinity;
        if (audibleEnd <= f0) continue;
        const from = Math.max(f0, b.start);
        const to = Math.min(f1, audibleEnd);
        if (from >= to) continue;
        const startLen = out.length;
        ticks(b, from, to, out);
        for (let t = startLen; t < out.length; t++) out[t].gain = gainOfBlock(j, out[t].frame);
      }
      for (let i = out.length - 1; i >= 0; i--) if (!(out[i].gain > 0)) out.splice(i, 1);
      out.sort((a, b) => a.frame - b.frame);
      return out;
    }

    function blockAt(frame) {
      const b = state.blocks[blockIndexAt(frame)];
      return b;
    }

    reset();
    return {
      sampleRate,
      segments: segs,
      edges,
      get state() { return state; },
      run,
      describeAt,
      ticksBetween,
      blockAt,
      blockIndexAt,
      frameOfBeat,
      beatAt,
      gridBeat,
      fadeFrames,
      maxFrame: MAX_FRAME,
    };
  }

  const api = {
    validateScore, normalizeRequests, makeEngine, ceilDiv, floorDiv, gcd, ceilMulDiv,
    frameAtBeat(enableFrame, entryBeat, bpmNum, bpmDen, sr, beat) {
      const rel = beat - entryBeat;
      if (rel <= 0) return enableFrame;
      return enableFrame + ceilMulDiv(rel * bpmDen, 60 * sr, bpmNum);
    },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ScoreSwitch = api;
})(typeof window !== 'undefined' ? window : globalThis);
