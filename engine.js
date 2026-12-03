/* 耦合板共振校音引擎
 * 纯整数规则(全部中间和均为 float64 精确整数,远低于 2^53):
 *   每帧:先按文件顺序应用该帧全部事件,再更新振型,最后混双耳。
 *   振型新值 = round_half_away((a*m1 + b*m2 + Σ g*srcM1 + 1024*exc) / 1024),夹到有符号31位。
 *   耦合全部读同一份历史(更新前的 m1)。
 *   每耳 = round_half_away(Σ newValue*out / 1024),夹到 PCM16。
 * 浏览器与 Node 通用。
 */
(function (global) {
  'use strict';

  const SAMPLE_RATE = 48000;
  const MAX_SECONDS = 30;
  const MAX_FRAMES = SAMPLE_RATE * MAX_SECONDS; //  1,440,000
  const MAX_MODES = 32;
  const MAX_EDGES = 64;
  const MAX_EVENTS = 80000;
  const PARAM_ABS = 2048;      // a、b、g、out 绝对值上限
  const EXC_ABS = 1 << 20;     // 单次激励绝对值上限 2^20
  const CLAMP31_MIN = -(1 << 30);
  const CLAMP31_MAX = (1 << 30) - 1;
  const PCM16_MIN = -32768;
  const PCM16_MAX = 32767;
  const CHECKPOINT_INTERVAL = 4096; // 检查点间隔(帧),用于任意样本快速定位

  // v 为 float64 精确整数;返回 round(v/1024),中点远离零
  function roundDiv1024(v) {
    return v >= 0 ? Math.floor((v + 512) / 1024) : Math.ceil((v - 512) / 1024);
  }

  function isInt(v) { return Number.isInteger(v); }
  function absLe(v, lim) { return isInt(v) && Math.abs(v) <= lim; }

  /* ---------- 导入校验与规范化 ---------- */
  // 事件规范化为对象:{frame, op, ...};按帧稳定排序(同帧保持文件顺序)
  function normalize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('文件不是 JSON 对象');
    }
    const frames = raw.frames;
    if (!isInt(frames) || frames < 1 || frames > MAX_FRAMES) {
      throw new Error('frames 必须是 1..' + MAX_FRAMES + ' 的整数(最多30秒)');
    }
    const rawModes = raw.modes;
    if (!Array.isArray(rawModes) || rawModes.length > MAX_MODES) {
      throw new Error('modes 必须是长度不超过 ' + MAX_MODES + ' 的数组');
    }
    const modes = rawModes.map((m, i) => {
      if (!m || typeof m !== 'object') throw new Error('modes[' + i + '] 不是对象');
      if (!absLe(m.a, PARAM_ABS) || !absLe(m.b, PARAM_ABS)) {
        throw new Error('modes[' + i + '] 的 a、b 必须是绝对值不超过 ' + PARAM_ABS + ' 的整数');
      }
      if (!Array.isArray(m.out) || m.out.length !== 2 ||
          !absLe(m.out[0], PARAM_ABS) || !absLe(m.out[1], PARAM_ABS)) {
        throw new Error('modes[' + i + '] 的 out 必须是两个绝对值不超过 ' + PARAM_ABS + ' 的整数');
      }
      return { a: m.a, b: m.b, out: [m.out[0], m.out[1]] };
    });
    const M = modes.length;

    const rawEdges = raw.edges;
    if (!Array.isArray(rawEdges) || rawEdges.length > MAX_EDGES) {
      throw new Error('edges 必须是长度不超过 ' + MAX_EDGES + ' 的数组');
    }
    const edgeSet = new Set();
    const edges = rawEdges.map((e, i) => {
      if (!Array.isArray(e) || e.length !== 3) throw new Error('edges[' + i + '] 必须是 [源,目标,g]');
      const [src, dst, g] = e;
      if (!isInt(src) || !isInt(dst) || src < 0 || src >= M || dst < 0 || dst >= M) {
        throw new Error('edges[' + i + '] 的源、目标必须是有效振型编号');
      }
      if (!absLe(g, PARAM_ABS)) throw new Error('edges[' + i + '] 的 g 越界');
      const key = src * MAX_MODES + dst;
      if (edgeSet.has(key)) throw new Error('edges[' + i + '] 与已有边重复(' + src + '→' + dst + ')');
      edgeSet.add(key);
      return { src, dst, g };
    });

    const rawEvents = raw.events;
    if (!Array.isArray(rawEvents) || rawEvents.length > MAX_EVENTS) {
      throw new Error('events 必须是长度不超过 ' + MAX_EVENTS + ' 的数组');
    }
    const events = rawEvents.map((e, i) => {
      if (!Array.isArray(e) || e.length < 2) throw new Error('events[' + i + '] 不是事件数组');
      const frame = e[0], op = e[1];
      if (!isInt(frame) || frame < 0 || frame >= frames) {
        throw new Error('events[' + i + '] 的帧号必须在 [0,' + frames + ') 内');
      }
      switch (op) {
        case 'hit': {
          if (e.length !== 4) throw new Error('events[' + i + '] hit 格式为 [帧,hit,模式,激励]');
          if (!isInt(e[2]) || e[2] < 0 || e[2] >= M) throw new Error('events[' + i + '] 的模式编号无效');
          if (!absLe(e[3], EXC_ABS)) throw new Error('events[' + i + '] 的激励绝对值超过 2^20');
          return { frame, op, mode: e[2], value: e[3] };
        }
        case 'clear': {
          if (e.length !== 3) throw new Error('events[' + i + '] clear 格式为 [帧,clear,模式]');
          if (!isInt(e[2]) || e[2] < 0 || e[2] >= M) throw new Error('events[' + i + '] 的模式编号无效');
          return { frame, op, mode: e[2] };
        }
        case 'set': {
          if (e.length !== 5) throw new Error('events[' + i + '] set 格式为 [帧,set,模式,a,b]');
          if (!isInt(e[2]) || e[2] < 0 || e[2] >= M) throw new Error('events[' + i + '] 的模式编号无效');
          if (!absLe(e[3], PARAM_ABS) || !absLe(e[4], PARAM_ABS)) throw new Error('events[' + i + '] 的 a、b 越界');
          return { frame, op, mode: e[2], a: e[3], b: e[4] };
        }
        case 'edge': {
          if (e.length !== 5) throw new Error('events[' + i + '] edge 格式为 [帧,edge,源,目标,g]');
          const [ , , src, dst, g] = e;
          if (!isInt(src) || !isInt(dst) || src < 0 || src >= M || dst < 0 || dst >= M) {
            throw new Error('events[' + i + '] 的源、目标必须是有效振型编号');
          }
          if (!absLe(g, PARAM_ABS)) throw new Error('events[' + i + '] 的 g 越界');
          if (!edgeSet.has(src * MAX_MODES + dst)) {
            throw new Error('events[' + i + '] 引用的边 (' + src + '→' + dst + ') 不存在,edge 只能改已有边');
          }
          return { frame, op, src, dst, g };
        }
        default:
          throw new Error('events[' + i + '] 未知类型 "' + op + '"');
      }
    });
    // 稳定排序:同帧事件保持文件顺序
    events.sort((x, y) => x.frame - y.frame);
    const doc = { frames, modes, edges, events };
    if (typeof raw.guide === 'string') doc.guide = raw.guide;
    return doc;
  }

  /* ---------- 单次运行状态(渲染与定位共用,保证路径一致) ---------- */
  function createRun(doc) {
    const M = doc.modes.length;
    const a = new Float64Array(M), b = new Float64Array(M);
    const outL = new Float64Array(M), outR = new Float64Array(M);
    for (let i = 0; i < M; i++) {
      const m = doc.modes[i];
      a[i] = m.a; b[i] = m.b; outL[i] = m.out[0]; outR[i] = m.out[1];
    }
    const E = doc.edges.length;
    const eSrc = new Int32Array(E);
    const eG = new Float64Array(E);
    const inEdges = [];
    for (let i = 0; i < M; i++) inEdges.push([]);
    const edgeKey = new Map();
    doc.edges.forEach((e, i) => {
      eSrc[i] = e.src; eG[i] = e.g;
      inEdges[e.dst].push(i);
      edgeKey.set(e.src * MAX_MODES + e.dst, i);
    });
    const m1 = new Float64Array(M); // 一拍前
    const m2 = new Float64Array(M); // 两拍前
    const nxt = new Float64Array(M);
    const exc = new Float64Array(M); // 本帧累积激励,每拍默认 0

    const run = {
      M, a, b, eG, m1, m2, exc, L: 0, R: 0,
      applyEvent(ev) {
        switch (ev.op) {
          case 'hit': exc[ev.mode] += ev.value; break;
          case 'clear': m1[ev.mode] = 0; m2[ev.mode] = 0; exc[ev.mode] = 0; break;
          case 'set': a[ev.mode] = ev.a; b[ev.mode] = ev.b; break;
          case 'edge': {
            const idx = edgeKey.get(ev.src * MAX_MODES + ev.dst);
            if (idx !== undefined) eG[idx] = ev.g;
            break;
          }
        }
      },
      // 事件应用完之后调用:更新全部振型(耦合读同一份历史),再混两耳
      step() {
        for (let m = 0; m < M; m++) {
          let s = a[m] * m1[m] + b[m] * m2[m] + 1024 * exc[m];
          const ins = inEdges[m];
          for (let k = 0; k < ins.length; k++) {
            const ei = ins[k];
            s += eG[ei] * m1[eSrc[ei]];
          }
          let v = roundDiv1024(s);
          if (v < CLAMP31_MIN) v = CLAMP31_MIN; else if (v > CLAMP31_MAX) v = CLAMP31_MAX;
          nxt[m] = v;
          exc[m] = 0;
        }
        m2.set(m1); m1.set(nxt);
        let sl = 0, sr = 0;
        for (let m = 0; m < M; m++) {
          const v = m1[m];
          sl += v * outL[m];
          sr += v * outR[m];
        }
        let L = roundDiv1024(sl), R = roundDiv1024(sr);
        if (L < PCM16_MIN) L = PCM16_MIN; else if (L > PCM16_MAX) L = PCM16_MAX;
        if (R < PCM16_MIN) R = PCM16_MIN; else if (R > PCM16_MAX) R = PCM16_MAX;
        run.L = L; run.R = R;
      },
      getState() { return { m1: Float64Array.from(m1), m2: Float64Array.from(m2) }; },
      setState(s1, s2) { m1.set(s1); m2.set(s2); },
    };
    return run;
  }

  /* ---------- 整轨渲染 ---------- */
  // 返回 { pcm(交错Int16), frames, checkpoints, checkpointInterval, byFrame }
  function render(doc) {
    const run = createRun(doc);
    const frames = doc.frames;
    const pcm = new Int16Array(frames * 2);
    const byFrame = new Map();
    for (const ev of doc.events) {
      const l = byFrame.get(ev.frame);
      if (l) l.push(ev); else byFrame.set(ev.frame, [ev]);
    }
    const nCheck = Math.ceil(frames / CHECKPOINT_INTERVAL);
    const checkpoints = new Array(nCheck);
    for (let f = 0; f < frames; f++) {
      if (f % CHECKPOINT_INTERVAL === 0) checkpoints[f / CHECKPOINT_INTERVAL] = run.getState();
      const l = byFrame.get(f);
      if (l) for (let k = 0; k < l.length; k++) run.applyEvent(l[k]);
      run.step();
      pcm[2 * f] = run.L;
      pcm[2 * f + 1] = run.R;
    }
    return { pcm, frames, checkpoints, checkpointInterval: CHECKPOINT_INTERVAL, byFrame };
  }

  /* ---------- 任意样本定位(≤ checkpointInterval 帧重算,远低于200ms) ---------- */
  function inspect(doc, track, frame) {
    if (!isInt(frame) || frame < 0 || frame >= doc.frames) {
      throw new Error('样本号必须在 [0,' + doc.frames + ') 内');
    }
    const run = createRun(doc);
    const cpIdx = Math.floor(frame / track.checkpointInterval);
    const cp = track.checkpoints[cpIdx];
    const start = cpIdx * track.checkpointInterval;
    if (cp) run.setState(cp.m1, cp.m2);
    let excSnap = null;
    for (let f = start; f <= frame; f++) {
      const l = track.byFrame.get(f);
      if (l) for (let k = 0; k < l.length; k++) run.applyEvent(l[k]);
      if (f === frame) excSnap = Float64Array.from(run.exc); // 事件应用完、更新前的累积激励
      run.step();
    }
    return {
      frame,
      exc: Array.from(excSnap),          // 该帧实际进入更新的累积激励
      values: Array.from(run.m1),       // 该帧更新后的振型新值
      a: Array.from(run.a),             // 该帧生效的 a、b
      b: Array.from(run.b),
      L: track.pcm[2 * frame],
      R: track.pcm[2 * frame + 1],
      events: track.byFrame.get(frame) || [],
    };
  }

  /* ---------- WAV(PCM16 立体声 48kHz) ---------- */
  function encodeWav(pcm, start, end) {
    const n = end - start;
    const buf = new ArrayBuffer(44 + n * 4);
    const dv = new DataView(buf);
    const wStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
    wStr(0, 'RIFF'); dv.setUint32(4, 36 + n * 4, true); wStr(8, 'WAVE');
    wStr(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, 2, true); dv.setUint32(24, SAMPLE_RATE, true);
    dv.setUint32(28, SAMPLE_RATE * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true);
    wStr(36, 'data'); dv.setUint32(40, n * 4, true);
    for (let i = 0; i < n * 2; i++) dv.setInt16(44 + i * 2, pcm[start * 2 + i], true);
    return buf;
  }

  const Engine = {
    SAMPLE_RATE, MAX_FRAMES, MAX_MODES, MAX_EDGES, MAX_EVENTS,
    PARAM_ABS, EXC_ABS, CLAMP31_MIN, CLAMP31_MAX, PCM16_MIN, PCM16_MAX,
    CHECKPOINT_INTERVAL,
    roundDiv1024, normalize, createRun, render, inspect, encodeWav,
  };
  global.Engine = Engine;
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine;
})(typeof window !== 'undefined' ? window : globalThis);
