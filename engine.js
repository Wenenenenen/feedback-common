/*
 * 管节点波导引擎 —— 纯整数演算，无浮点参与波场计算。
 * 规则（与 samples/tube-junction.json 的约定一致）：
 *   每帧先按 events 文件顺序拨阀，再收取本帧到达波；端口初始全开。
 *   p = exc + round_half_away(2 * Σ(g*a) / Σg)，只计开口；空和项为 0。
 *   开口反送 b = p - a，关口原幅折回 b = a；发出波 delay 帧后到另一端。
 *   先夹节点压力，再夹管内波，两次各夹至 ±2^23；测点送 PCM16 时再夹限。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TubeEngine = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const WAVE_LIMIT = 1 << 23; // 8388608
  const MAX_FRAMES = 480000;  // 48kHz * 10s
  const MAX_TUBES = 24;
  const SAMPLE_RATE = 48000;

  function isInt(x) { return Number.isInteger(x); }

  function clampWave(v) {
    if (v > WAVE_LIMIT) return WAVE_LIMIT;
    if (v < -WAVE_LIMIT) return -WAVE_LIMIT;
    return v;
  }

  function clampI16(v) {
    if (v > 32767) return 32767;
    if (v < -32768) return -32768;
    return v;
  }

  /*
   * 半值远离零：round(2S / G)，G 为正整数。
   * 全程整数：|2S/G| 四舍五入 = floor((2*|2S| + G) / (2G)) = floor((4|S| + G) / 2G)，
   * 再挂 S 的符号。不经过浮点。
   */
  function round2SG(S, G) {
    const A = 4 * Math.abs(S);
    const q = Math.floor((A + G) / (2 * G));
    return S < 0 ? -q : q;
  }

  function validateModel(m) {
    const errors = [];
    const warnings = [];
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      return { errors: ['根节点必须是 JSON 对象'], warnings };
    }
    if (!isInt(m.nodes) || m.nodes < 1) {
      errors.push('nodes 必须是 ≥1 的整数');
    }
    const N = m.nodes;
    if (!Array.isArray(m.tubes) || m.tubes.length < 1) {
      errors.push('tubes 必须是非空数组');
    } else if (m.tubes.length > MAX_TUBES) {
      errors.push('管数最多 ' + MAX_TUBES + ' 根，当前 ' + m.tubes.length + ' 根');
    }
    if (Array.isArray(m.tubes)) {
      m.tubes.forEach(function (t, i) {
        const ctx = '第 ' + i + ' 根管：';
        if (!t || typeof t !== 'object' || Array.isArray(t)) {
          errors.push(ctx + '必须是对象');
          return;
        }
        if (!Array.isArray(t.ends) || t.ends.length !== 2 ||
            !isInt(t.ends[0]) || !isInt(t.ends[1])) {
          errors.push(ctx + 'ends 必须是两个整数节点号');
        } else if (t.ends[0] === t.ends[1]) {
          errors.push(ctx + 'ends 必须是两个不同节点');
        } else if (isInt(N) && (t.ends[0] < 0 || t.ends[0] >= N ||
                               t.ends[1] < 0 || t.ends[1] >= N)) {
          errors.push(ctx + 'ends 节点号超出 [0,' + (N - 1) + ']');
        }
        if (!isInt(t.delay) || t.delay < 1) {
          errors.push(ctx + 'delay 必须是 ≥1 的整数（帧）');
        }
        if (!isInt(t.g) || t.g < 1) {
          errors.push(ctx + 'g 必须是正整数导纳');
        }
      });
    }
    if (!isInt(m.frames) || m.frames < 1 || m.frames > MAX_FRAMES) {
      errors.push('frames 必须是 1..' + MAX_FRAMES + ' 的整数');
    }
    const F = m.frames;
    if (!isInt(m.listen) || !isInt(N) || m.listen < 0 || m.listen >= N) {
      errors.push('listen 必须是 [0,' + (isInt(N) ? N - 1 : '?') + '] 内的节点号');
    }
    if (!Array.isArray(m.injections)) {
      errors.push('injections 必须是数组（可为空）');
    } else if (isInt(F) && isInt(N)) {
      m.injections.forEach(function (inj, i) {
        if (!Array.isArray(inj) || inj.length !== 3 ||
            !isInt(inj[0]) || !isInt(inj[1]) || !isInt(inj[2])) {
          errors.push('injections[' + i + '] 必须是 [帧,节点,整数]');
          return;
        }
        if (inj[0] < 0 || inj[0] >= F) errors.push('injections[' + i + '] 帧号超出 [0,' + (F - 1) + ']');
        if (inj[1] < 0 || inj[1] >= N) errors.push('injections[' + i + '] 节点号超出范围');
      });
    }
    if (!Array.isArray(m.events)) {
      errors.push('events 必须是数组（可为空）');
    } else if (isInt(F) && Array.isArray(m.tubes)) {
      m.events.forEach(function (ev, i) {
        if (!Array.isArray(ev) || ev.length !== 4 ||
            !isInt(ev[0]) || !isInt(ev[1]) || !isInt(ev[2]) || !isInt(ev[3])) {
          errors.push('events[' + i + '] 必须是 [帧,管号,端号,开1关0]');
          return;
        }
        if (ev[0] < 0 || ev[0] >= F) errors.push('events[' + i + '] 帧号超出 [0,' + (F - 1) + ']');
        if (ev[1] < 0 || ev[1] >= m.tubes.length) errors.push('events[' + i + '] 管号超出范围');
        if (ev[2] !== 0 && ev[2] !== 1) errors.push('events[' + i + '] 端号只能是 0 或 1');
        if (ev[3] !== 0 && ev[3] !== 1) errors.push('events[' + i + '] 开关值只能是 0 或 1');
      });
    }
    return { errors: errors, warnings: warnings };
  }

  function simulate(m) {
    const check = validateModel(m);
    if (check.errors.length) throw new Error('模型校验未通过：\n' + check.errors.join('\n'));

    const F = m.frames;
    const N = m.nodes;
    const tubes = m.tubes;
    const T = tubes.length;

    // 轨迹：只存到达波与节点压力；反送可由 p、a、阀态精确复算。
    const pressure = [];
    for (let n = 0; n < N; n++) pressure.push(new Int32Array(F));
    const arrivals = tubes.map(function () { return [new Int32Array(F), new Int32Array(F)]; });

    // 每管两条环形延迟线：lineA 端0→端1，lineB 端1→端0；初始全 0。
    const rings = tubes.map(function (t) {
      return {
        lineA: new Int32Array(t.delay),
        lineB: new Int32Array(t.delay),
        pos: 0
      };
    });

    // 每个端口的事件时间线（含初始全开），稳定按帧排序，同帧保留文件顺序。
    const portEvents = [];
    for (let t = 0; t < T; t++) portEvents.push([[{ f: -1, v: 1 }], [{ f: -1, v: 1 }]]);
    const sortedEvents = m.events.slice().sort(function (a, b) { return a[0] - b[0]; });
    sortedEvents.forEach(function (ev) {
      portEvents[ev[1]][ev[2]].push({ f: ev[0], v: ev[3] });
    });

    // 激励：稀疏表 帧 -> (节点 -> 同帧之和)
    const excAtFrame = new Map();
    m.injections.forEach(function (inj) {
      let perNode = excAtFrame.get(inj[0]);
      if (!perNode) { perNode = new Map(); excAtFrame.set(inj[0], perNode); }
      perNode.set(inj[1], (perNode.get(inj[1]) || 0) + inj[2]);
    });

    const open = [];
    for (let t = 0; t < T; t++) open.push([1, 1]);
    let evPtr = 0;

    const sumG = new Float64Array(N);   // 导纳和（整数，浮点仅作精确整数容器）
    const sumGA = new Float64Array(N);  // g*a 和

    for (let f = 0; f < F; f++) {
      // 1) 同帧先拨阀（events 已按帧稳定排序，同帧保持文件顺序）
      while (evPtr < sortedEvents.length && sortedEvents[evPtr][0] === f) {
        const ev = sortedEvents[evPtr];
        open[ev[1]][ev[2]] = ev[3];
        evPtr++;
      }

      for (let n = 0; n < N; n++) { sumG[n] = 0; sumGA[n] = 0; }

      // 2) 收取本帧到达波，只把开口计入节点和
      for (let t = 0; t < T; t++) {
        const tube = tubes[t];
        const r = rings[t];
        const pos = r.pos;
        const a0 = r.lineB[pos]; // 端1发出、到达端0
        const a1 = r.lineA[pos]; // 端0发出、到达端1
        arrivals[t][0][f] = a0;
        arrivals[t][1][f] = a1;
        if (open[t][0]) {
          const n0 = tube.ends[0];
          sumG[n0] += tube.g;
          sumGA[n0] += tube.g * a0;
        }
        if (open[t][1]) {
          const n1 = tube.ends[1];
          sumG[n1] += tube.g;
          sumGA[n1] += tube.g * a1;
        }
      }

      // 3) 节点共同压力，先夹
      const excHere = excAtFrame.get(f);
      for (let n = 0; n < N; n++) {
        const exc = excHere ? (excHere.get(n) || 0) : 0;
        const term = sumG[n] > 0 ? round2SG(sumGA[n], sumG[n]) : 0;
        pressure[n][f] = clampWave(exc + term);
      }

      // 4) 各端口反送，再夹管内波，写入延迟线
      for (let t = 0; t < T; t++) {
        const tube = tubes[t];
        const r = rings[t];
        const pos = r.pos;
        const a0 = arrivals[t][0][f];
        const a1 = arrivals[t][1][f];
        const b0 = open[t][0] ? clampWave(pressure[tube.ends[0]][f] - a0) : a0;
        const b1 = open[t][1] ? clampWave(pressure[tube.ends[1]][f] - a1) : a1;
        r.lineA[pos] = b0; // 端0发出，delay 帧后到端1
        r.lineB[pos] = b1;
        r.pos = (pos + 1) % tube.delay;
      }
    }

    function isOpen(t, e, f) {
      const list = portEvents[t][e];
      let lo = 0, hi = list.length - 1;
      while (lo < hi) { // 最大的 f_i ≤ f
        const mid = (lo + hi + 1) >> 1;
        if (list[mid].f <= f) lo = mid; else hi = mid - 1;
      }
      return list[lo].v === 1;
    }

    function excAt(node, f) {
      const perNode = excAtFrame.get(f);
      return perNode ? (perNode.get(node) || 0) : 0;
    }

    // 反送复算（与引擎内写入延迟线的值逐位一致）
    function reflected(t, e, f) {
      const a = arrivals[t][e][f];
      if (!isOpen(t, e, f)) return a;
      return clampWave(pressure[tubes[t].ends[e]][f] - a);
    }

    // 测点 PCM16：送出口再夹限
    function pcm16(node) {
      const src = pressure[node];
      const out = new Int16Array(F);
      for (let f = 0; f < F; f++) out[f] = clampI16(src[f]);
      return out;
    }

    return {
      model: m,
      frames: F,
      nodes: N,
      tubes: tubes,
      pressure: pressure,
      arrivals: arrivals,
      portEvents: portEvents,
      isOpen: isOpen,
      excAt: excAt,
      reflected: reflected,
      pcm16: pcm16
    };
  }

  // 手写 48kHz 单声道 PCM16 WAV（RIFF 小端）
  function buildWav(pcm) {
    const dataLen = pcm.length * 2;
    const buf = new ArrayBuffer(44 + dataLen);
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    function writeStr(off, s) { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); }
    function u32(off, v) { dv.setUint32(off, v, true); }
    function u16(off, v) { dv.setUint16(off, v, true); }

    writeStr(0, 'RIFF');
    u32(4, 36 + dataLen);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    u32(16, 16);
    u16(20, 1);            // PCM
    u16(22, 1);            // 单声道
    u32(24, SAMPLE_RATE);
    u32(28, SAMPLE_RATE * 2);
    u16(32, 2);            // block align
    u16(34, 16);           // bits
    writeStr(36, 'data');
    u32(40, dataLen);
    for (let i = 0; i < pcm.length; i++) dv.setInt16(44 + i * 2, pcm[i], true);
    return u8;
  }

  return {
    SAMPLE_RATE: SAMPLE_RATE,
    MAX_FRAMES: MAX_FRAMES,
    MAX_TUBES: MAX_TUBES,
    WAVE_LIMIT: WAVE_LIMIT,
    isInt: isInt,
    clampWave: clampWave,
    clampI16: clampI16,
    round2SG: round2SG,
    validateModel: validateModel,
    simulate: simulate,
    buildWav: buildWav
  };
});
