/*!
 * Tonewheel Contact Reel — deterministic frame engine.
 *
 * 约定（来自 samples/wheel-contacts.json 的 "约定" 字段，逐条实现）：
 *  1. 48kHz 单声道；每帧先按文件的同帧顺序处理 events，再处理到时的触点。
 *  2. keys 的触点为 [轮号, 延迟帧, 整数增益]。松键立即断开触点并作废本次
 *     按键的全部预约；按下只在原为松开时有效（重复按住不另约）；重按产生
 *     独立触点安排。
 *  3. 轮值 = table[((phase + 帧号*step) % 65536) // 4096]，轮号从 0 起；
 *     取所有闭合触点乘增益后的和。音轮相位从第 0 帧起连续，从不重置。
 *  4. 仅在帧首无键、处理完本帧有键时启动一次打击；打击从 pulse 首项开始
 *     逐帧叠加，新触发替换还未完的打击；最终混合值夹到 PCM16。
 *
 * 帧 = 48kHz 下的一个采样点。输出最长 30 秒 = 1,440,000 帧。
 *
 * 同时挂到 browser global `TonewheelEngine` 与 CommonJS `module.exports`，
 * 供页面与 Node 校验脚本共用同一份代码。
 */
'use strict';

(function (global, factory) {
  const engine = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = engine;
  }
  if (global) {
    global.TonewheelEngine = engine;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  const SAMPLE_RATE = 48000;
  const MAX_FRAMES = SAMPLE_RATE * 30; // 1,440,000
  const PCM_MIN = -32768;
  const PCM_MAX = 32767;
  const PHASE_MOD = 65536;
  const TABLE_DIV = 4096;
  const BLOCK = 256; // 巡检检查点块长（帧）

  function isInt(v) {
    return typeof v === 'number' && Number.isInteger(v);
  }

  /** 把 JS 的 -0 归一为 +0，保证与 Python/JSON 参考的整数 0 逐值相等。 */
  function nz(v) {
    return Object.is(v, -0) ? 0 : v;
  }

  /**
   * 把外部 JSON 对象（或 JSON 文本）规范化为内部模型。
   * 不做任何事件排序 —— 文件顺序就是同帧处理顺序。
   */
  function normalize(input) {
    if (typeof input === 'string') {
      input = JSON.parse(input);
    }
    if (!input || typeof input !== 'object') {
      throw new Error('轮接触数据必须是 JSON 对象');
    }

    const declaredFrames = isInt(input.frames) && input.frames > 0 ? input.frames : null;
    let N;
    if (declaredFrames !== null) {
      N = Math.min(declaredFrames, MAX_FRAMES);
    } else {
      let maxFrame = -1;
      const evs = Array.isArray(input.events) ? input.events : [];
      for (const e of evs) {
        if (Array.isArray(e) && isInt(e[0]) && e[0] > maxFrame) maxFrame = e[0];
      }
      N = Math.min(MAX_FRAMES, Math.max(1, maxFrame + 1));
    }

    const wheels = (Array.isArray(input.wheels) ? input.wheels : []).map((w, i) => ({
      index: i,
      table: (Array.isArray(w.table) ? w.table : []).map(Number),
      phase: Number(w.phase) || 0,
      step: Number(w.step) || 0,
    }));

    const keys = new Map();
    const rawKeys = input.keys && typeof input.keys === 'object' ? input.keys : {};
    for (const name of Object.keys(rawKeys)) {
      const list = Array.isArray(rawKeys[name]) ? rawKeys[name] : [];
      keys.set(
        String(name),
        list.map((c, specIndex) => ({
          wheel: isInt(c[0]) ? c[0] : Number(c[0]) | 0,
          delay: Math.max(0, isInt(c[1]) ? c[1] : Number(c[1]) | 0),
          gain: isInt(c[2]) ? c[2] : Number(c[2]) | 0,
          specIndex,
        })),
      );
    }

    const pulse = (Array.isArray(input.pulse) ? input.pulse : []).map(Number);

    const events = [];
    const eventsByFrame = new Map();
    let outOfRangeEvents = 0;

    const parseKind = (k) => {
      if (k === 1 || k === '1' || k === true) return 1;
      if (k === 0 || k === '0' || k === false) return 0;
      if (typeof k === 'string') {
        const s = k.toLowerCase();
        if (s === 'press' || s === 'down' || s === 'on' || s === 'p' || s === '按下') return 1;
        if (s === 'release' || s === 'up' || s === 'off' || s === 'r' || s === '松键' || s === '松开') return 0;
      }
      throw new Error('无法识别的事件类型: ' + JSON.stringify(k));
    };

    const rawEvents = Array.isArray(input.events) ? input.events : [];
    rawEvents.forEach((e, order) => {
      if (!Array.isArray(e) || e.length < 3) return;
      const frame = isInt(e[0]) ? e[0] : Number(e[0]) | 0;
      const key = String(e[1]);
      const kind = parseKind(e[2]);
      const ev = { order, frame, key, kind };
      const eventIndex = events.length;
      events.push(ev);
      if (frame >= 0 && frame < N) {
        let bucket = eventsByFrame.get(frame);
        if (!bucket) {
          bucket = [];
          eventsByFrame.set(frame, bucket);
        }
        bucket.push(eventIndex);
      } else {
        outOfRangeEvents += 1;
      }
    });

    const eventFrames = Array.from(eventsByFrame.keys()).sort((a, b) => a - b);

    return {
      source: input,
      declaredFrames,
      N,
      capped: declaredFrames !== null && declaredFrames > MAX_FRAMES,
      sampleRate: SAMPLE_RATE,
      maxFrames: MAX_FRAMES,
      wheels,
      keys,
      pulse,
      events,
      eventsByFrame,
      eventFrames,
      outOfRangeEvents,
    };
  }

  /** 某帧某轮的原始相位 / 表索引 / 表值（与约定公式完全一致）。 */
  function wheelSample(wheel, frame) {
    let phase = (wheel.phase + frame * wheel.step) % PHASE_MOD;
    if (phase < 0) phase += PHASE_MOD;
    const tableIndex = Math.floor(phase / TABLE_DIV);
    const tableValue = wheel.table[tableIndex] === undefined ? 0 : wheel.table[tableIndex];
    return { phase, tableIndex, tableValue };
  }

  /**
   * 执行完整仿真，返回结果模型。
   * 一次仿真同时产出：
   *  - pcm: Int16Array(N)  —— 最终 PCM16（WAV 导出与截听播放的唯一数据源）
   *  - raw: Float64Array(N) —— 夹取前的整数混合值
   *  - 全部触点实例生命周期、事件处理结果、打击记录、巡检检查点。
   */
  function render(input) {
    const m = normalize(input);
    const { N, wheels, keys, pulse, events, eventsByFrame } = m;
    const W = wheels.length;

    const pcm = new Int16Array(N);
    const raw = new Float64Array(N);
    const strikeStartAt = new Int32Array(N);
    strikeStartAt.fill(-1);
    const heldCountAt = new Uint16Array(N);

    // 每个音轮当前所有闭合触点的增益和（音频混合只依赖它，O(W)/帧）。
    const gainByWheel = new Float64Array(Math.max(1, W));

    // 触点实例（一次有效按下的每份 keys 触点安排 = 一个实例）。
    const instances = [];
    // 当前闭合的实例 id 集合。
    const activeIds = new Set();
    // 闭合集合变化日志（按帧分桶），供任意帧状态重建。
    const changesByFrame = new Map();
    // 帧终了事件（松键断开/作废），供巡检面板展示。
    const endingsByFrame = new Map();
    // 每个事件的处理结果（与 events 平行）。
    const outcomes = new Array(events.length);
    // 打击记录。
    const strikes = [];
    const strikeFrames = new Set();

    // 巡检检查点：每 BLOCK 帧在帧首快照“闭合集合 + 按住键 + 当前按压号”。
    const checkpoints = [];

    const heldKeys = new Set();
    const pressByKey = new Map(); // key -> pressId（当前有效按压）
    const pressInstances = new Map(); // pressId -> 该次按压创建的实例 id[]
    let pressSeq = 0;
    let strikeStart = -1;

    const dueByFrame = new Map(); // frame -> instance id[]（按预约创建顺序）

    const pushChange = (f, id, add) => {
      let bucket = changesByFrame.get(f);
      if (!bucket) {
        bucket = [];
        changesByFrame.set(f, bucket);
      }
      bucket.push({ id, add });
    };
    const pushEnding = (f, id, kind) => {
      let bucket = endingsByFrame.get(f);
      if (!bucket) {
        bucket = [];
        endingsByFrame.set(f, bucket);
      }
      bucket.push({ id, kind }); // kind: 'open' 已闭合后断开 | 'void' 未到时作废
    };
    const pushDue = (f, id) => {
      let bucket = dueByFrame.get(f);
      if (!bucket) {
        bucket = [];
        dueByFrame.set(f, bucket);
      }
      bucket.push(id);
    };

    for (let f = 0; f < N; f += 1) {
      if ((f & (BLOCK - 1)) === 0) {
        checkpoints.push({
          frame: f,
          active: Int32Array.from(activeIds),
          held: Array.from(heldKeys).sort(),
          press: Array.from(pressByKey.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
        });
      }

      const heldBefore = heldKeys.size;

      // —— 第一步：同帧事件，严格按文件顺序 ——
      const frameEventIndices = eventsByFrame.get(f);
      if (frameEventIndices) {
        for (const ei of frameEventIndices) {
          const ev = events[ei];
          if (ev.kind === 1) {
            if (heldKeys.has(ev.key)) {
              // 重复按住：不另约、不产生新触点安排。
              outcomes[ei] = { applied: false, reason: 'repeat-held' };
            } else {
              heldKeys.add(ev.key);
              const pressId = (pressSeq += 1);
              pressByKey.set(ev.key, pressId);
              const pressIds = [];
              pressInstances.set(pressId, pressIds);
              const specs = keys.get(ev.key) || [];
              for (const sp of specs) {
                const id = instances.length;
                const due = f + sp.delay;
                instances.push({
                  id,
                  key: ev.key,
                  wheel: sp.wheel,
                  gain: sp.gain,
                  pressId,
                  pressFrame: f,
                  delay: sp.delay,
                  due,
                  status: 'pending', // pending | closed | opened | voided
                  closeFrame: -1,
                  endFrame: -1,
                });
                pressIds.push(id);
                if (due < N) pushDue(due, id);
              }
              outcomes[ei] = { applied: true, reason: 'press', pressId };
            }
          } else {
            if (!heldKeys.has(ev.key)) {
              // 对未按住的键松键：无对象可断开/作废。
              outcomes[ei] = { applied: false, reason: 'release-not-held' };
            } else {
              heldKeys.delete(ev.key);
              const pressId = pressByKey.get(ev.key);
              pressByKey.delete(ev.key);
              // 立即断开并作废“本次按键”的全部预约（只遍历该次按压的实例）。
              const idsOfPress = pressInstances.get(pressId) || [];
              for (const id of idsOfPress) {
                const inst = instances[id];
                if (inst.status === 'pending') {
                  inst.status = 'voided';
                  inst.endFrame = f;
                  pushEnding(f, id, 'void');
                } else if (inst.status === 'closed') {
                  inst.status = 'opened';
                  inst.endFrame = f;
                  gainByWheel[inst.wheel] -= inst.gain;
                  activeIds.delete(id);
                  pushChange(f, id, false);
                  pushEnding(f, id, 'open');
                }
                // status 'opened'/'voided' 不会在同一 press 内重复出现。
              }
              outcomes[ei] = { applied: true, reason: 'release', pressId };
            }
          }
        }
      }

      // —— 第二步：执行到时触点（预约创建顺序；已作废的跳过）——
      const dueIds = dueByFrame.get(f);
      if (dueIds) {
        for (const id of dueIds) {
          const inst = instances[id];
          if (inst.status !== 'pending') continue;
          inst.status = 'closed';
          inst.closeFrame = f;
          gainByWheel[inst.wheel] += inst.gain;
          activeIds.add(id);
          pushChange(f, id, true);
        }
      }

      // —— 打击启动：帧首无键 且 处理完本帧有键 ——
      if (heldBefore === 0 && heldKeys.size > 0) {
        strikeStart = f;
        strikes.push({ frame: f });
        strikeFrames.add(f);
      }

      // —— 第三步：逐样本合成 ——
      let wheelMix = 0;
      for (let w = 0; w < W; w += 1) {
        const ws = wheelSample(wheels[w], f);
        wheelMix += ws.tableValue * gainByWheel[w];
      }

      let pulseAdd = 0;
      if (strikeStart >= 0) {
        const offset = f - strikeStart;
        if (offset >= 0 && offset < pulse.length) {
          pulseAdd = pulse[offset];
        }
      }
      strikeStartAt[f] = strikeStart;
      heldCountAt[f] = heldKeys.size;

      const mixed = wheelMix + pulseAdd;
      raw[f] = mixed;
      let clipped = mixed;
      if (clipped < PCM_MIN) clipped = PCM_MIN;
      else if (clipped > PCM_MAX) clipped = PCM_MAX;
      pcm[f] = clipped;
    }

    // 打击替换关系：若下一打击在上一打击 pulse 未播完时启动，则上一打击被替换。
    for (let i = 0; i < strikes.length; i += 1) {
      const s = strikes[i];
      const next = strikes[i + 1];
      s.pulseLength = pulse.length;
      s.replaced = !!next && next.frame - s.frame < pulse.length;
      s.replacedBy = s.replaced ? next.frame : -1;
      s.replacedPrev = i > 0 && strikes[i - 1].replacedBy === s.frame;
    }

    const model = {
      ...m,
      pcm,
      raw,
      strikeStartAt,
      heldCountAt,
      instances,
      pressInstances,
      changesByFrame,
      endingsByFrame,
      outcomes,
      strikes,
      strikeFrames,
      checkpoints,
      BLOCK,
    };
    return model;
  }

  /**
   * 重建第 f 帧处理完成后的完整巡检状态（纯数据，可 JSON 序列化）。
   * 检查点 + 块内变化重放，O(BLOCK + 块内变更) 。
   */
  function frameState(model, f) {
    const N = model.N;
    f = isInt(f) ? f : Math.floor(Number(f));
    if (f < 0) f = 0;
    if (f >= N) f = N - 1;

    const block = f >> 8; // BLOCK=256
    const cp = model.checkpoints[block] || model.checkpoints[model.checkpoints.length - 1];

    // 闭合触点集合：检查点快照 + 重放 [cp.frame, f] 的集合变化。
    const active = new Set(cp.active);
    const held = new Set(cp.held);
    const pressIdByKey = new Map(cp.press);

    for (let ff = cp.frame; ff <= f; ff += 1) {
      const ch = model.changesByFrame.get(ff);
      if (ch) {
        for (const c of ch) {
          if (c.add) active.add(c.id);
          else active.delete(c.id);
        }
      }
      const eis = model.eventsByFrame.get(ff);
      if (eis) {
        for (const ei of eis) {
          const oc = model.outcomes[ei];
          const ev = model.events[ei];
          if (oc && oc.applied) {
            if (oc.reason === 'press') {
              held.add(ev.key);
              pressIdByKey.set(ev.key, oc.pressId);
            } else if (oc.reason === 'release') {
              held.delete(ev.key);
              pressIdByKey.delete(ev.key);
            }
          }
        }
      }
    }

    // 闭合触点明细（按实例创建顺序稳定排序）。
    const closed = [];
    const gainSumByWheel = new Map();
    for (const id of active) {
      const inst = model.instances[id];
      if (!inst) continue;
      const ws = wheelSample(model.wheels[inst.wheel] || model.wheels[0], f);
      const contribution = nz(ws.tableValue * inst.gain);
      gainSumByWheel.set(inst.wheel, (gainSumByWheel.get(inst.wheel) || 0) + inst.gain);
      closed.push({
        id: inst.id,
        key: inst.key,
        wheel: inst.wheel,
        gain: inst.gain,
        pressFrame: inst.pressFrame,
        delay: inst.delay,
        due: inst.due,
        closeFrame: inst.closeFrame,
        wheelPhase: ws.phase,
        tableIndex: ws.tableIndex,
        tableValue: ws.tableValue,
        wheelValue: ws.tableValue,
        contribution,
      });
    }
    closed.sort((a, b) => a.id - b.id);

    // 待触发预约：当前按住键的当前按压中 due > f 的实例。
    const pending = [];
    for (const key of Array.from(held).sort()) {
      const pid = pressIdByKey.get(key);
      if (pid === undefined) continue;
      const idsOfPress = model.pressInstances.get(pid) || [];
      for (const id of idsOfPress) {
        const inst = model.instances[id];
        if (inst.due > f) {
          pending.push({
            id: inst.id,
            key: inst.key,
            wheel: inst.wheel,
            gain: inst.gain,
            pressFrame: inst.pressFrame,
            delay: inst.delay,
            due: inst.due,
            framesLeft: inst.due - f,
          });
        }
      }
    }
    pending.sort((a, b) => a.due - b.due || a.id - b.id);

    // 本帧事件 + 处理结果。
    const frameEvents = (model.eventsByFrame.get(f) || []).map((ei) => {
      const ev = model.events[ei];
      const oc = model.outcomes[ei] || { applied: false, reason: 'unprocessed' };
      return {
        order: ev.order,
        index: ei,
        frame: ev.frame,
        key: ev.key,
        kind: ev.kind === 1 ? 'press' : 'release',
        applied: !!oc.applied,
        reason: oc.reason,
      };
    }).sort((a, b) => a.order - b.order);

    // 本帧发生的断开 / 作废。
    const endings = (model.endingsByFrame.get(f) || []).map((e) => {
      const inst = model.instances[e.id];
      return {
        id: e.id,
        key: inst.key,
        wheel: inst.wheel,
        gain: inst.gain,
        kind: e.kind, // open=已闭合立即断开；void=未到时预约作废
        pressFrame: inst.pressFrame,
        due: inst.due,
      };
    }).sort((a, b) => a.id - b.id);

    // 音轮行。
    const wheels = model.wheels.map((w) => {
      const ws = wheelSample(w, f);
      const gainSum = gainSumByWheel.get(w.index) || 0;
      return {
        index: w.index,
        phase: w.phase,
        step: w.step,
        rawPhase: ws.phase,
        tableIndex: ws.tableIndex,
        tableValue: ws.tableValue,
        gainSum,
        contribution: nz(ws.tableValue * gainSum),
      };
    });

    const activeStrikeStart = model.strikeStartAt[f];
    const strikeStartedHere = model.strikeFrames.has(f);
    const strikeRecord = model.strikes.find((s) => s.frame === f) || null;
    let pulseAdd = 0;
    let strikeOffset = null;
    if (activeStrikeStart >= 0) {
      strikeOffset = f - activeStrikeStart;
      if (strikeOffset >= 0 && strikeOffset < model.pulse.length) {
        pulseAdd = model.pulse[strikeOffset];
      } else {
        pulseAdd = 0;
      }
    }

    const wheelMix = wheels.reduce((acc, w) => acc + w.contribution, 0);
    const raw = nz(model.raw[f]);
    const pcm = model.pcm[f];

    return {
      frame: f,
      timeSec: f / SAMPLE_RATE,
      framesTotal: N,
      heldCountAfter: held.size,
      heldKeysAfter: Array.from(held).sort(),
      heldCountBefore: (() => {
        // 帧首数量 = 帧后数量减去本帧有效按压数加上本帧有效松键数。
        let before = held.size;
        for (const fe of frameEvents) {
          if (fe.applied) {
            if (fe.kind === 'press') before -= 1;
            else if (fe.kind === 'release') before += 1;
          }
        }
        return before;
      })(),
      events: frameEvents,
      endings,
      closedContacts: closed,
      pendingReservations: pending,
      wheels,
      strike: {
        startedHere: strikeStartedHere,
        record: strikeRecord ? {
          frame: strikeRecord.frame,
          pulseLength: strikeRecord.pulseLength,
          replaced: strikeRecord.replaced,
          replacedBy: strikeRecord.replacedBy,
          replacedPrev: strikeRecord.replacedPrev,
        } : null,
        activeStart: activeStrikeStart >= 0 ? activeStrikeStart : null,
        offset: strikeOffset,
        pulseValue: pulseAdd,
        pulseLength: model.pulse.length,
      },
      mix: {
        wheelMix,
        pulseAdd,
        raw,
        pcm,
        clipped: raw !== pcm,
        pcmMin: PCM_MIN,
        pcmMax: PCM_MAX,
      },
    };
  }

  /** 区间 PCM（Int16 视图，与完整导出同源）。 */
  function pcmRange(model, start, end) {
    const a = Math.max(0, Math.min(model.N, Math.floor(start) || 0));
    const b = Math.max(a, Math.min(model.N, Math.floor(end) ?? model.N));
    return model.pcm.subarray(a, b);
  }

  /** Int16 PCM -> 48kHz 单声道 PCM16 WAV 字节（Uint8Array）。 */
  function encodeWAV(pcm, sampleRate) {
    const sr = sampleRate || SAMPLE_RATE;
    const n = pcm.length;
    const buffer = new ArrayBuffer(44 + n * 2);
    const dv = new DataView(buffer);
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i += 1) dv.setUint8(off + i, s.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + n * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true); // PCM chunk size
    dv.setUint16(20, 1, true); // format = PCM
    dv.setUint16(22, 1, true); // mono
    dv.setUint32(24, sr, true);
    dv.setUint32(28, sr * 2, true); // byte rate
    dv.setUint16(32, 2, true); // block align
    dv.setUint16(34, 16, true); // bits per sample
    writeStr(36, 'data');
    dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i += 1) {
      dv.setInt16(44 + i * 2, pcm[i], true);
    }
    return new Uint8Array(buffer);
  }

  /** 把一段 Int16 PCM 转成 WebAudio Float32（/32768，逐样本精确往返）。 */
  function pcmToFloat32(pcm) {
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i += 1) out[i] = pcm[i] / 32768;
    return out;
  }

  /** FNV-1a 32 位校验（对 PCM 采样值），供一致性核对。 */
  function pcmChecksum(pcm) {
    let h = 0x811c9dc5;
    for (let i = 0; i < pcm.length; i += 1) {
      const v = pcm[i] | 0;
      h ^= v & 0xff;
      h = Math.imul(h, 0x01000193);
      h ^= (v >>> 8) & 0xff;
      h = Math.imul(h, 0x01000193);
      h ^= (v >>> 16) & 0xff;
      h = Math.imul(h, 0x01000193);
      h ^= (v >>> 24) & 0xff;
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  return {
    SAMPLE_RATE,
    MAX_FRAMES,
    PCM_MIN,
    PCM_MAX,
    BLOCK,
    normalize,
    render,
    frameState,
    pcmRange,
    encodeWAV,
    pcmToFloat32,
    pcmChecksum,
    wheelSample,
  };
});
