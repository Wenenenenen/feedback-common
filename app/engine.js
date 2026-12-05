/*
 * Light-reuse two-stage weighted sampling engine.
 *
 * Faithful implementation of samples/light-reuse-cases/format.md:
 *  - LCG random words, one fixed slot per consumed word (missing / skipped /
 *    zero-weight slots all consume exactly one word).
 *  - Phase 1 (temporal): two ordered local lights + previous frame's matching
 *    pixel phase-2 record; 3 slots per pixel, all pixels in input order.
 *  - Phase 2 (spatial): starts from the pixel's whole phase-1 record and
 *    merges the four orthogonal neighbours' phase-1 snapshots in fixed
 *    left/right/up/down order; 4 slots per pixel.
 *  - Same-surface only borrowing; reuse capped by source candidate count
 *    n = min(8, source.count); zero-weight valid candidates still add n.
 *  - Reservoir replacement uses exact integer comparison
 *        r * weight(after add) < w * 2^32
 *    strict, so an equality keeps the original sample.
 *  - Occlusion only zeroes brightness256; stage records stay reusable.
 *
 * No reservoir-sampling library is used; the weighted update is hand-rolled.
 *
 * Works as a classic browser script (window.LightReuseEngine) and as a Node
 * CommonJS module for differential testing.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.LightReuseEngine = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  var MOD32 = 4294967296; // 2^32
  var MASK32 = 0xffffffff;
  var LCG_A = 1664525;
  var LCG_C = 1013904223;
  var CAP_GAIN = 4096;
  var MAX_REUSE_N = 8;

  /** Advance the LCG and return the NEW unsigned 32-bit state. */
  function lcgStep(r) {
    // Math.imul keeps the low 32 bits of the product exact.
    return (Math.imul(LCG_A, r | 0) + LCG_C) >>> 0;
  }

  /**
   * Exact reservoir test: r * weight < w * 2^32.
   * Products can exceed Number.MAX_SAFE_INTEGER, so compare via BigInt.
   */
  function exactLess(r, weightAfter, w) {
    return BigInt(r >>> 0) * BigInt(weightAfter) < BigInt(w) * BigInt(MOD32);
  }

  /**
   * Apply one candidate slot to a mutable record state {light, weight, count}.
   * Weight/count are accumulated BEFORE the replacement test, which uses the
   * post-add weight. Returns {won, less} for tracing.
   */
  function applySlot(st, light, n, w, r) {
    st.weight += w;
    st.count += n;
    var less = false;
    var won = false;
    if (w !== 0) {
      less = exactLess(r, st.weight, w);
      if (less) {
        st.light = light;
        won = true;
      }
    }
    // For w === 0 the strict inequality is also false (r*W >= 0 = w*2^32);
    // the caller's trace still evaluates the exact comparison for display.
    return { won: won, less: less, light: light };
  }

  /** Finish a stage record: gain = min(4096, floor(weight / (count*p))). */
  function finalizeGain(light, weight, count, score) {
    if (light < 0) return 0;
    var p = score[light];
    var denom = count * p;
    if (denom <= 0) return 0; // unreachable for well-formed input (see spec)
    var g = Math.floor(weight / denom);
    return g > CAP_GAIN ? CAP_GAIN : g;
  }

  function emptyState() {
    return { light: -1, weight: 0, count: 0 };
  }

  /**
   * Compute every frame of a scene.
   *
   * Returns { width, height, seed, frames: [ {
   *   frame, width, height,
   *   temporal: { light: Int8Array(-1=null), weight: Uint32Array,
   *               count: Uint8Array, gain: Uint16Array, r: Uint32Array(N*3) },
   *   spatial:  { ...same..., r: Uint32Array(N*4) },
   *   bright: Uint32Array(N) brightness256
   * } ] }.
   *
   * All random words consumed per pixel are stored for exact click traces.
   */
  function computeScene(scene) {
    var W = scene.width | 0;
    var H = scene.height | 0;
    var N = W * H;
    if (!(W > 0 && H > 0 && N > 0)) throw new Error('invalid width/height');
    var frameList = scene.frames;
    if (!Array.isArray(frameList) || frameList.length === 0) throw new Error('frames must be a non-empty array');

    var rng = (scene.seed >>> 0);
    var outFrames = [];
    var prevSpatial = null; // previous frame's spatial typed records
    var prevPixels = null;   // previous frame input pixels (surface lookup)

    for (var f = 0; f < frameList.length; f++) {
      var fp = frameList[f];
      if (!Array.isArray(fp) || fp.length !== N) {
        throw new Error('frame ' + f + ' must contain exactly ' + N + ' pixels');
      }

      // ---------------- Phase 1: temporal merge, 3 slots / pixel --------
      var tL = new Int8Array(N); tL.fill(-1);
      var tW = new Uint32Array(N);
      var tC = new Uint8Array(N);
      var tG = new Uint16Array(N);
      var r1 = new Uint32Array(N * 3);

      for (var i = 0; i < N; i++) {
        var px = fp[i];
        var st = emptyState();

        // slot 0: first ordered local light, n=1, w = score*256
        rng = lcgStep(rng);
        r1[i * 3] = rng;
        var l0 = px.local[0];
        applySlot(st, l0, 1, px.score[l0] * 256, rng);

        // slot 1: second local light (order matters; repeats allowed)
        rng = lcgStep(rng);
        r1[i * 3 + 1] = rng;
        var l1 = px.local[1];
        applySlot(st, l1, 1, px.score[l1] * 256, rng);

        // slot 2: previous frame's matching pixel final (phase-2) record
        rng = lcgStep(rng);
        r1[i * 3 + 2] = rng;
        if (f > 0 && px.prev >= 0) {
          var si = px.prev;
          var srcLight = prevSpatial.light[si];
          // No source / surface differs / source light null -> zero contrib.
          if (srcLight >= 0 && prevPixels[si].surface === px.surface) {
            var n = Math.min(MAX_REUSE_N, prevSpatial.count[si]);
            var gain = prevSpatial.gain[si];
            var w = n * gain * px.score[srcLight]; // may be 0; n still counts
            applySlot(st, srcLight, n, w, rng);
          }
        }

        tL[i] = st.light;
        tW[i] = st.weight;
        tC[i] = st.count;
        tG[i] = finalizeGain(st.light, st.weight, st.count, px.score);
      }

      var temporal = { light: tL, weight: tW, count: tC, gain: tG, r: r1 };

      // ---------------- Phase 2: spatial neighbours, 4 slots / pixel ---
      var sL = new Int8Array(N); sL.fill(-1);
      var sW = new Uint32Array(N);
      var sC = new Uint8Array(N);
      var sG = new Uint16Array(N);
      var r2 = new Uint32Array(N * 4);

      for (var j = 0; j < N; j++) {
        var pj = fp[j];
        var x = j % W;
        var y = (j / W) | 0;
        // Fixed slot order left, right, up, down; -1 = out of bounds (the
        // slot still consumes its random word below).
        var dirs = [
          x > 0 ? j - 1 : -1,
          x < W - 1 ? j + 1 : -1,
          y > 0 ? j - W : -1,
          y < H - 1 ? j + W : -1
        ];

        // Starts from the whole phase-1 record; phase 2 itself has no slot
        // for the inherited record.
        var st2 = { light: tL[j], weight: tW[j], count: tC[j] };

        for (var k = 0; k < 4; k++) {
          rng = lcgStep(rng);
          r2[j * 4 + k] = rng;
          var ni = dirs[k];
          if (ni < 0) continue; // skipped border slot: word already consumed
          var nLight = tL[ni];
          if (nLight < 0) continue; // neighbour phase-1 has no selected light
          if (fp[ni].surface !== pj.surface) continue; // same-surface rule
          var nn = Math.min(MAX_REUSE_N, tC[ni]);
          var ng = tG[ni];
          var nw = nn * ng * pj.score[nLight];
          applySlot(st2, nLight, nn, nw, rng);
        }

        sL[j] = st2.light;
        sW[j] = st2.weight;
        sC[j] = st2.count;
        sG[j] = finalizeGain(st2.light, st2.weight, st2.count, pj.score);
      }

      var spatial = { light: sL, weight: sW, count: sC, gain: sG, r: r2 };

      // ---------------- Brightness from phase-2 result ------------------
      var bright = new Uint32Array(N);
      for (var b = 0; b < N; b++) {
        var pb = fp[b];
        var bl = sL[b];
        if (bl >= 0 && ((pb.visible >>> bl) & 1) === 1) {
          bright[b] = 8 * sG[b] * pb.score[bl];
        }
        // Occlusion (or no light): brightness stays 0. The spatial record is
        // untouched and remains available to the next frame.
      }

      var frameResult = {
        frame: f,
        width: W,
        height: H,
        temporal: temporal,
        spatial: spatial,
        bright: bright
      };
      outFrames.push(frameResult);

      prevSpatial = spatial;
      prevPixels = fp;
    }

    return { width: W, height: H, seed: scene.seed >>> 0, frames: outFrames };
  }

  /**
   * Build the export-shaped object for one frame:
   * { frame, width, height, pixels: [ { temporal, spatial, brightness256 } ] }.
   * light is JSON null when no light was selected.
   */
  function exportFrame(scene, result, frameIndex) {
    var f = result.frames[frameIndex];
    var fp = scene.frames[frameIndex];
    var N = result.width * result.height;
    var pixels = new Array(N);
    for (var i = 0; i < N; i++) {
      pixels[i] = {
        temporal: {
          light: f.temporal.light[i] < 0 ? null : f.temporal.light[i],
          weight: f.temporal.weight[i],
          count: f.temporal.count[i],
          gain: f.temporal.gain[i]
        },
        spatial: {
          light: f.spatial.light[i] < 0 ? null : f.spatial.light[i],
          weight: f.spatial.weight[i],
          count: f.spatial.count[i],
          gain: f.spatial.gain[i]
        },
        brightness256: f.bright[i]
      };
    }
    return { frame: frameIndex, width: result.width, height: result.height, pixels: pixels };
  }

  function recView(ta, i) {
    return {
      light: ta.light[i] < 0 ? null : ta.light[i],
      weight: ta.weight[i],
      count: ta.count[i],
      gain: ta.gain[i]
    };
  }

  /**
   * Replay the exact 7 slots of one clicked pixel using the stored random
   * words and source records, producing a human/automation-readable trace.
   * The final records returned must equal the stored frame records.
   */
  function replayPixel(scene, result, frameIndex, pixelIndex) {
    var W = result.width;
    var H = result.height;
    var f = result.frames[frameIndex];
    var fp = scene.frames[frameIndex];
    var px = fp[pixelIndex];
    var i = pixelIndex;
    var rows = [];

    function traceRow(state, stage, slot, label, source, r, before, n, w, res, note) {
      // Always evaluate the exact integer comparison against THIS slot's
      // post-add state (phase-1 `st` or phase-2 `st2`), including w === 0 and
      // zero-contribution slots, so the audit trail shows the strict rule.
      var lhs = BigInt(r >>> 0) * BigInt(state.weight);
      var rhs = BigInt(w) * BigInt(MOD32);
      var cmp = { lhs: lhs.toString(), rhs: rhs.toString(), less: lhs < rhs };
      rows.push({
        stage: stage,
        slot: slot,
        label: label,
        source: source || null,
        r: r >>> 0,
        rHex: '0x' + (r >>> 0).toString(16).padStart(8, '0'),
        n: n,
        w: w,
        weightBefore: before.weight,
        countBefore: before.count,
        weightAfter: state.weight,
        countAfter: state.count,
        candidateLight: res.light,
        won: res.won,
        compared: w !== 0,
        cmp: cmp,
        lightAfter: state.light < 0 ? null : state.light,
        note: note || ''
      });
    }

    // ---- Phase 1 replay ----
    var st = emptyState();
    var r1 = f.temporal.r;
    var before;

    before = { weight: st.weight, count: st.count };
    var l0 = px.local[0];
    var w0 = px.score[l0] * 256;
    var res0 = applySlot(st, l0, 1, w0, r1[i * 3]);
    traceRow(st, 'temporal', 0, '本地候选 1 · local[0]', { kind: 'local', light: l0, score: px.score[l0], surface: px.surface }, r1[i * 3], before, 1, w0, res0,
      w0 === 0 ? '合法零权候选：仍消耗随机字、count+1，但不更换灯号' : 'n=1，w=score×256');

    before = { weight: st.weight, count: st.count };
    var l1 = px.local[1];
    var w1 = px.score[l1] * 256;
    var res1 = applySlot(st, l1, 1, w1, r1[i * 3 + 1]);
    traceRow(st, 'temporal', 1, '本地候选 2 · local[1]', { kind: 'local', light: l1, score: px.score[l1], surface: px.surface }, r1[i * 3 + 1], before, 1, w1, res1,
      'n=1，w=score×256（灯号有序、可重复）');

    before = { weight: st.weight, count: st.count };
    var rPrev = r1[i * 3 + 2];
    var prevInfo = { kind: 'prev', prevIndex: px.prev };
    var notePrev = '';
    var nPrev = 0, wPrev = 0, candPrev = null, resPrev = { won: false, less: false };
    if (frameIndex === 0 || px.prev < 0) {
      notePrev = '首帧或 prev=-1：无对应像素，槽位仍消耗一个随机字，贡献为 0';
    } else {
      var si = px.prev;
      var prevFr = scene.frames[frameIndex - 1];
      var srcRec = result.frames[frameIndex - 1].spatial;
      prevInfo.sourcePixel = si;
      prevInfo.sourceSurface = prevFr[si].surface;
      prevInfo.currentSurface = px.surface;
      prevInfo.sourceLight = srcRec.light[si] < 0 ? null : srcRec.light[si];
      prevInfo.sourceCount = srcRec.count[si];
      prevInfo.sourceGain = srcRec.gain[si];
      if (srcRec.light[si] < 0) {
        notePrev = '来源（上一帧第二阶段）灯号为 null：贡献为 0，随机字照常消耗';
      } else if (prevFr[si].surface !== px.surface) {
        notePrev = '表面号不同（' + prevFr[si].surface + ' ≠ ' + px.surface + '）：拒绝借样，防止旧表面串光';
      } else {
        candPrev = srcRec.light[si];
        nPrev = Math.min(MAX_REUSE_N, srcRec.count[si]);
        wPrev = nPrev * srcRec.gain[si] * px.score[candPrev];
        resPrev = applySlot(st, candPrev, nPrev, wPrev, rPrev);
        notePrev = wPrev === 0
          ? '同表面合法零权借用：n=' + nPrev + ' 仍计入 count，w=0 不换灯'
          : '同表面借用：n=min(8, 来源count)=' + nPrev + '，w=n×来源gain×当前灯分=' + wPrev;
      }
    }
    traceRow(st, 'temporal', 2, '时序复用 · prev 对应像素的上一帧最终样本', prevInfo, rPrev, before, nPrev, wPrev, resPrev, notePrev);

    var tReplay = { light: st.light < 0 ? null : st.light, weight: st.weight, count: st.count, gain: f.temporal.gain[i] };

    // ---- Phase 2 replay ----
    var x = i % W;
    var y = (i / W) | 0;
    var dirMeta = [
      { key: 'left', name: '左邻居', dx: -1, dy: 0, ni: x > 0 ? i - 1 : -1 },
      { key: 'right', name: '右邻居', dx: 1, dy: 0, ni: x < W - 1 ? i + 1 : -1 },
      { key: 'up', name: '上邻居', dx: 0, dy: -1, ni: y > 0 ? i - W : -1 },
      { key: 'down', name: '下邻居', dx: 0, dy: 1, ni: y < H - 1 ? i + W : -1 }
    ];
    var st2 = { light: f.temporal.light[i], weight: f.temporal.weight[i], count: f.temporal.count[i] };
    var r2 = f.spatial.r;
    for (var k = 0; k < 4; k++) {
      var dm = dirMeta[k];
      var rk = r2[i * 4 + k];
      var before2 = { weight: st2.weight, count: st2.count };
      var info = { kind: 'neighbor', dir: dm.key, name: dm.name, neighborIndex: dm.ni };
      var nk = 0, wk = 0, candK = null, resK = { won: false, less: false };
      var noteK = '';
      if (dm.ni < 0) {
        noteK = dm.name + '越界：跳过候选，但该槽仍消耗一个随机字，贡献为 0';
      } else {
        var ni = dm.ni;
        info.neighborX = ni % W;
        info.neighborY = (ni / W) | 0;
        info.sourceSurface = fp[ni].surface;
        info.currentSurface = px.surface;
        info.sourceLight = f.temporal.light[ni] < 0 ? null : f.temporal.light[ni];
        info.sourceCount = f.temporal.count[ni];
        info.sourceGain = f.temporal.gain[ni];
        if (f.temporal.light[ni] < 0) {
          noteK = dm.name + '第一阶段快照灯号为 null：贡献为 0，随机字照常消耗';
        } else if (fp[ni].surface !== px.surface) {
          noteK = dm.name + '表面号不同（' + fp[ni].surface + ' ≠ ' + px.surface + '）：拒绝借样';
        } else {
          candK = f.temporal.light[ni];
          nk = Math.min(MAX_REUSE_N, f.temporal.count[ni]);
          wk = nk * f.temporal.gain[ni] * px.score[candK];
          resK = applySlot(st2, candK, nk, wk, rk);
          noteK = wk === 0
            ? '同表面合法零权借用：n=' + nk + ' 仍计入 count，w=0 不换灯'
            : '同表面借用：n=' + nk + '，w=n×来源gain×当前灯分=' + wk;
        }
      }
      traceRow(st2, 'spatial', k, '空间复用 · ' + dm.name + '第一阶段快照', info, rk, before2, nk, wk, resK, noteK);
    }
    var sReplay = { light: st2.light < 0 ? null : st2.light, weight: st2.weight, count: st2.count, gain: f.spatial.gain[i] };

    return {
      temporal: recView(f.temporal, i),
      spatial: recView(f.spatial, i),
      temporalReplay: tReplay,
      spatialReplay: sReplay,
      brightness256: f.bright[i],
      rows: rows
    };
  }

  /** Total consumed random words across the whole scene (7 per pixel). */
  function totalSlots(scene) {
    var npx = scene.width * scene.height;
    return scene.frames.length * npx * 7;
  }

  return {
    MOD32: MOD32,
    lcgStep: lcgStep,
    exactLess: exactLess,
    applySlot: applySlot,
    finalizeGain: finalizeGain,
    computeScene: computeScene,
    exportFrame: exportFrame,
    replayPixel: replayPixel,
    totalSlots: totalSlots
  };
});
