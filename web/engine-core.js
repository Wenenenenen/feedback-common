/*
 * morph-drive 计算引擎（与 cases-extracted/约定.txt 逐条对应）。
 * 纯函数式模块，可在 Worker 与 Node 中复用；不依赖任何 DOM。
 *
 * 数值口径与 tools/reference.py 完全一致：
 *  - 节点本身取 R，区间内左 R 线性到右 L，外侧首 L / 末 R 常值延伸
 *  - 积分按两曲线节点在 u∈[0,1] 切段，段内被积函数为 u 的二次式，
 *    取三个内部点 (1/4,1/2,3/4) 反推二次系数做解析积分（避开节点取值歧义）
 *  - roundHalfAway: 最近整数、半值远离零，距半整数 <=1e-7 按半值处理
 *  - d 用 Float64 存储（极端信号可达 ~8.6e9，超出 Int32），仅最终输出饱和
 */
'use strict';

const EPS = 1e-7;
const PCM_MAX = 32767;
const PCM_MIN = -32768;
const MAX_FRAMES = 2880000;
const MAX_CURVES = 16;
const MAX_NODES = 128;
const MAX_EVENTS = 20000;
const MAX_NODE_X = 524288;
const MAX_NODE_Y = 65536;
const GAIN_MAX = 1048576;
const GAIN_UNITY = 65536;
const CANCEL_INTERVAL_DEFAULT = 16384;
// 每处理这么多样本让出一次宏任务，使 Worker 队列里的 cancel 消息能被分发；
// 65536 帧约百毫秒级，取消延迟与进度刷新都够及时。
const YIELD_INTERVAL = 65536;
let cancelInterval = CANCEL_INTERVAL_DEFAULT;
/** 仅供测试调整取消检查粒度。 */
function _setCancelInterval(n) { cancelInterval = n; }

const defaultYield = () => new Promise((resolve) => {
  if (typeof setTimeout === 'function') setTimeout(resolve, 0);
  else resolve();
});

class SpecError extends Error {
  constructor(message, where) {
    super(where ? `${where}: ${message}` : message);
    this.name = 'SpecError';
    this.where = where || null;
  }
}

function isInt(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

function roundHalfAway(x) {
  // 最近整数，半值远离零；距半整数 <=1e-7 亦当作半值。
  // 先拆 floor 与小数部分，避免 0.5+EPS 加法在浮点边界上失效。
  const ax = Math.abs(x);
  const q = Math.floor(ax);
  const frac = ax - q;
  const rounded = frac >= 0.5 - EPS ? q + 1 : q;
  return x >= 0 ? rounded : -rounded;
}

function saturatePCM16(v) {
  if (v > PCM_MAX) return PCM_MAX;
  if (v < PCM_MIN) return PCM_MIN;
  return v;
}

// ---------------------------------------------------------------- 配置校验

function validateConfig(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SpecError('根节点必须是对象');
  }
  if (!Array.isArray(raw.curves)) {
    throw new SpecError('缺少 curves 数组');
  }
  if (raw.curves.length < 1 || raw.curves.length > MAX_CURVES) {
    throw new SpecError(`curves 数量须在 1..16 之间，实际 ${raw.curves.length}`);
  }
  const curves = raw.curves.map((c, ci) => {
    const where = `curves[${ci}]`;
    if (!Array.isArray(c) || c.length < 2 || c.length > MAX_NODES) {
      throw new SpecError('须为 2..128 个节点的数组', where);
    }
    let prevX = null;
    const nodes = c.map((node, ni) => {
      const nw = `${where}[${ni}]`;
      if (!Array.isArray(node) || node.length !== 3) {
        throw new SpecError('须为 [x,L,R] 三元素数组', nw);
      }
      const [x, l, r] = node;
      if (!isInt(x) || !isInt(l) || !isInt(r)) {
        throw new SpecError('x/L/R 必须都是整数', nw);
      }
      if (Math.abs(x) > MAX_NODE_X) {
        throw new SpecError(`x=${x} 超出 ±${MAX_NODE_X}`, nw);
      }
      if (Math.abs(l) > MAX_NODE_Y || Math.abs(r) > MAX_NODE_Y) {
        throw new SpecError(`端点值超出 ±${MAX_NODE_Y}`, nw);
      }
      if (prevX !== null && x <= prevX) {
        throw new SpecError(`x=${x} 非严格递增`, nw);
      }
      prevX = x;
      return [x, l, r];
    });
    return {
      nodes,
      xs: Float64Array.from(nodes, (n) => n[0]),
      ls: Float64Array.from(nodes, (n) => n[1]),
      rs: Float64Array.from(nodes, (n) => n[2]),
    };
  });

  const eventsRaw = raw.events === undefined ? [] : raw.events;
  if (!Array.isArray(eventsRaw)) {
    throw new SpecError('events 必须是数组');
  }
  if (eventsRaw.length > MAX_EVENTS) {
    throw new SpecError(`events 最多 ${MAX_EVENTS} 条`);
  }
  const events = eventsRaw.map((ev, ei) => {
    const where = `events[${ei}]`;
    if (typeof ev !== 'object' || ev === null || Array.isArray(ev)) {
      throw new SpecError('必须是对象', where);
    }
    if (!('frame' in ev) || !isInt(ev.frame) || ev.frame < 0 || ev.frame >= MAX_FRAMES) {
      throw new SpecError(`frame 须为 [0,${MAX_FRAMES - 1}) 内的整数`, where);
    }
    let hasAny = false;
    let curve = null;
    let gain = null;
    let reset = false;
    if ('curve' in ev) {
      hasAny = true;
      curve = ev.curve;
      if (!isInt(curve) || curve < 0 || curve > curves.length) {
        throw new SpecError(`curve=${curve} 不存在（0 为恒等曲线）`, where);
      }
    }
    if ('gain' in ev) {
      hasAny = true;
      gain = ev.gain;
      if (!isInt(gain) || gain < 1 || gain > GAIN_MAX) {
        throw new SpecError(`gain 须为 1..${GAIN_MAX} 的整数`, where);
      }
    }
    if ('reset' in ev) {
      hasAny = true;
      if (ev.reset !== true) {
        throw new SpecError('reset 只允许 true', where);
      }
      reset = true;
    }
    if (!hasAny) {
      throw new SpecError('至少含 curve/gain/reset 一项', where);
    }
    for (const k of Object.keys(ev)) {
      if (k !== 'frame' && k !== 'curve' && k !== 'gain' && k !== 'reset') {
        throw new SpecError(`含未知字段 ${JSON.stringify(k)}`, where);
      }
    }
    return { frame: ev.frame, curve, gain, reset, order: ei };
  });
  // 帧号升序；同帧保持文件顺序（稳定排序，Array.prototype.sort 保证稳定）
  events.sort((a, b) => a.frame - b.frame);
  return { curves, events };
}

/** 校验通过后构造每帧 gain/curve/reset 表（nFrames 已知时调用）。 */
function buildFrameTables(events, nFrames, nCurves) {
  const gainTbl = new Int32Array(nFrames);
  const curveTbl = new Uint8Array(nFrames);
  const resetTbl = new Uint8Array(nFrames);
  gainTbl.fill(GAIN_UNITY);
  let curGain = GAIN_UNITY;
  let curCurve = 0;
  let i = 0;
  for (let n = 0; n < nFrames; n++) {
    while (i < events.length && events[i].frame === n) {
      const ev = events[i];
      if (ev.curve !== null) curCurve = ev.curve;
      if (ev.gain !== null) curGain = ev.gain;
      if (ev.reset) resetTbl[n] = 1;
      i++;
    }
    gainTbl[n] = curGain;
    curveTbl[n] = curCurve;
  }
  return { gainTbl, curveTbl, resetTbl };
}

// ---------------------------------------------------------------- WAV 解析

function parseWav(bytes) {
  if (bytes.length < 44) {
    throw new SpecError('文件过短，不足 44 字节', '偏移 0');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rdStr = (o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1),
    dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (rdStr(0) !== 'RIFF' || rdStr(8) !== 'WAVE') {
    throw new SpecError('不是 RIFF/WAVE 文件', '偏移 0');
  }
  let pos = 12;
  let fmt = null;
  let dataOff = -1;
  let dataSize = 0;
  while (pos + 8 <= bytes.length) {
    const cid = rdStr(pos);
    const size = dv.getUint32(pos + 4, true);
    const body = pos + 8;
    if (body + size > bytes.length) {
      throw new SpecError(`块 ${cid} 越界`, `偏移 ${pos}`);
    }
    if (cid === 'fmt ') {
      if (size < 16) throw new SpecError('fmt 块过小', `偏移 ${pos}`);
      fmt = {
        tag: dv.getUint16(body, true),
        channels: dv.getUint16(body + 2, true),
        rate: dv.getUint32(body + 4, true),
        bits: dv.getUint16(body + 14, true),
      };
    } else if (cid === 'data') {
      dataOff = body;
      dataSize = size;
    }
    pos = body + size + (size & 1);
  }
  if (!fmt) throw new SpecError('缺少 fmt 块');
  if (dataOff < 0) throw new SpecError('缺少 data 块');
  if (fmt.tag !== 1) throw new SpecError(`仅支持 PCM(format=1)，实际 ${fmt.tag}`, 'fmt');
  if (fmt.rate !== 48000) throw new SpecError(`采样率须为 48000，实际 ${fmt.rate}`, 'fmt');
  if (fmt.bits !== 16) throw new SpecError(`位深须为 16，实际 ${fmt.bits}`, 'fmt');
  if (fmt.channels !== 1 && fmt.channels !== 2) {
    throw new SpecError(`声道数须为 1 或 2，实际 ${fmt.channels}`, 'fmt');
  }
  const frameBytes = fmt.channels * 2;
  if (dataSize % frameBytes !== 0) {
    throw new SpecError(`data 长度 ${dataSize} 不是帧大小 ${frameBytes} 的整数倍`, 'data');
  }
  const nFrames = dataSize / frameBytes;
  if (nFrames === 0) throw new SpecError('data 块为空', 'data');
  if (nFrames > MAX_FRAMES) {
    throw new SpecError(`帧数 ${nFrames} 超出上限 ${MAX_FRAMES}（60 秒）`, 'data');
  }
  const channels = fmt.channels;
  const pcm = Array.from({ length: channels }, () => new Int16Array(nFrames));
  for (let n = 0; n < nFrames; n++) {
    const base = dataOff + n * frameBytes;
    for (let ch = 0; ch < channels; ch++) {
      pcm[ch][n] = dv.getInt16(base + ch * 2, true);
    }
  }
  return { rate: fmt.rate, channels, frames: nFrames, pcm };
}

function encodeWav(channels, rate, outFrames) {
  const n = outFrames[0].length;
  const dataSize = n * channels * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  const wrStr = (o, s) => {
    for (let i = 0; i < 4; i++) dv.setUint8(o + i, s.charCodeAt(i));
  };
  wrStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataSize, true);
  wrStr(8, 'WAVE');
  wrStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * channels * 2, true);
  dv.setUint16(32, channels * 2, true);
  dv.setUint16(34, 16, true);
  wrStr(36, 'data');
  dv.setUint32(40, dataSize, true);
  for (let n = 0; n < outFrames[0].length; n++) {
    for (let ch = 0; ch < channels; ch++) {
      dv.setInt16(44 + (n * channels + ch) * 2, outFrames[ch][n], true);
    }
  }
  return new Uint8Array(buf);
}

// ---------------------------------------------------------------- 曲线求值

/** curve 为 null 表示 0 号恒等曲线。 */
function curveEval(curve, x) {
  if (curve === null) return x;
  const xs = curve.xs;
  if (x < xs[0]) return curve.ls[0];
  const last = xs.length - 1;
  if (x >= xs[last]) return curve.rs[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  if (x === xs[lo]) return curve.rs[lo];
  const t = (x - xs[lo]) / (xs[hi] - xs[lo]);
  return curve.rs[lo] + (curve.ls[hi] - curve.rs[lo]) * t;
}

function gAt(u, x0, denom, c0, c1) {
  const x = x0 + denom * u;
  return (1 - u) * curveEval(c0, x) + u * curveEval(c1, x);
}

/** 单帧积分 z，解析式分段二次精确积分。 */
function integrate(x0, x1, c0, c1) {
  if (x0 === x1) return 0.5 * (curveEval(c0, x0) + curveEval(c1, x0));
  const denom = x1 - x0;
  const us = [0, 1];
  if (c0 !== null) {
    for (let i = 0; i < c0.xs.length; i++) {
      const u = (c0.xs[i] - x0) / denom;
      if (u > 0 && u < 1) us.push(u);
    }
  }
  if (c1 !== null) {
    for (let i = 0; i < c1.xs.length; i++) {
      const u = (c1.xs[i] - x0) / denom;
      if (u > 0 && u < 1) us.push(u);
    }
  }
  us.sort((a, b) => a - b);
  let total = 0;
  for (let k = 0; k < us.length - 1; k++) {
    const a = us[k];
    const b = us[k + 1];
    if (b <= a) continue;
    const w = b - a;
    // 三个内部点，必不落在节点上；二次 Simpson 系数对二次被积函数精确
    const g1 = gAt(a + w * 0.25, x0, denom, c0, c1);
    const g2 = gAt(a + w * 0.5, x0, denom, c0, c1);
    const g3 = gAt(a + w * 0.75, x0, denom, c0, c1);
    total += 0.5 * w * ((4 / 3) * (g1 + g3) - (2 / 3) * g2);
  }
  return total;
}

// ---------------------------------------------------------------- 主引擎

/**
 * 处理整轨（异步：分块让出宏任务，使取消可及时响应）。
 * @param {{pcm: Int16Array[], channels:number, frames:number, rate:number}} wav
 * @param {{curves:object[], events:object[]}} config  已通过 validateConfig
 * @param {{signal?:{cancelled:boolean}, onProgress?:(p:number)=>void,
 *          yield?:()=>Promise<void>}} [ctl]
 * @returns {Promise<object>} 两种模式各自的 out/v/d/z（每声道 typed array）
 */
async function processAll(wav, config, ctl) {
  const signal = (ctl && ctl.signal) || { cancelled: false };
  const onProgress = ctl && ctl.onProgress;
  const yieldToHost = (ctl && ctl.yield) || defaultYield;
  const { pcm, channels, frames } = wav;
  const { gainTbl, curveTbl, resetTbl } =
    buildFrameTables(config.events, frames, config.curves.length);

  const makeSet = () => ({
    out: Array.from({ length: channels }, () => new Int16Array(frames)),
    v: Array.from({ length: channels }, () => new Int32Array(frames)),
    d: Array.from({ length: channels }, () => new Float64Array(frames)),
    z: Array.from({ length: channels }, () => new Float64Array(frames)),
  });
  const result = { integral: makeSet(), direct: makeSet(), frames, channels };

  const modes = ['integral', 'direct'];
  for (let mi = 0; mi < modes.length; mi++) {
    const mode = modes[mi];
    for (let ch = 0; ch < channels; ch++) {
      const src = pcm[ch];
      const out = result[mode].out[ch];
      const vArr = result[mode].v[ch];
      const dArr = result[mode].d[ch];
      const zArr = result[mode].z[ch];
      let prevV = 0;
      let prevD = 0;
      let prevX = 0;
      let prevCurve = null;
      for (let n = 0; n < frames; n++) {
        if ((n & (cancelInterval - 1)) === 0 && signal.cancelled) {
          const e = new Error('已取消');
          e.cancelled = true;
          throw e;
        }
        const rst = resetTbl[n] === 1;
        const gain = gainTbl[n];
        const x = (src[n] * gain) / GAIN_UNITY;
        const ci = curveTbl[n];
        const curve = ci === 0 ? null : config.curves[ci - 1];
        if (rst) {
          prevV = 0;
          prevD = 0;
          prevX = x;
          prevCurve = curve;
        }
        let z;
        if (mode === 'direct') {
          z = curveEval(curve, x);
        } else if (n === 0 || rst) {
          z = curveEval(curve, x);
        } else {
          z = integrate(prevX, x, prevCurve, curve);
        }
        const v = roundHalfAway(256 * z);
        const d = v - prevV + Math.trunc((255 * prevD) / 256);
        const o = saturatePCM16(roundHalfAway(d / 256));
        zArr[n] = z;
        vArr[n] = v;
        dArr[n] = d;
        out[n] = o;
        prevV = v;
        prevD = d;
        prevX = x;
        prevCurve = curve;
        if ((n & (YIELD_INTERVAL - 1)) === YIELD_INTERVAL - 1) {
          if (onProgress) {
            onProgress((mi + n / frames) / modes.length);
          }
          await yieldToHost();
        }
      }
    }
    if (onProgress) onProgress((mi + 1) / modes.length);
  }
  result.gainTbl = gainTbl;
  result.curveTbl = curveTbl;
  result.resetTbl = resetTbl;
  return result;
}

/** 从整轨结果裁半开区间 [start,end)，保证与整轨逐样本一致（直接引用同一缓冲）。 */
function sliceResult(result, mode, start, end) {
  const s = Math.max(0, start);
  const e = Math.min(result.frames, end);
  return {
    out: result[mode].out.map((a) => a.subarray(s, e)),
    v: result[mode].v.map((a) => a.subarray(s, e)),
    d: result[mode].d.map((a) => a.subarray(s, e)),
    z: result[mode].z.map((a) => a.subarray(s, e)),
    frames: e - s,
    channels: result.channels,
  };
}

const ENGINE_API = {
  EPS, GAIN_UNITY, MAX_FRAMES, MAX_CURVES, MAX_NODES, MAX_EVENTS,
  SpecError, roundHalfAway, saturatePCM16, curveEval, integrate,
  validateConfig, buildFrameTables, parseWav, encodeWav, processAll, sliceResult,
  _setCancelInterval,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ENGINE_API;
}
if (typeof self !== 'undefined') {
  self.MorphEngine = ENGINE_API;
}
