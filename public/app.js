'use strict';

/*
 * 轴承振动复核客户端
 * - SampleCache：每卷一份，记录已覆盖采样区间，窗口读取只请求缺口
 * - Reader：按卷串行，请求序号 + AbortController 双重防止迟到响应覆盖新显示
 * - App：输入校验、确认窗口状态、参照快照、波形渲染
 */

const TOTAL_SAMPLES = 4096;
const MIN_SIZE = 1;
const MAX_SIZE = 512;

class RangeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RangeError';
  }
}
class StaleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StaleError';
    this.stale = true;
  }
}
class AbortError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AbortError';
    this.aborted = true;
  }
}

/** 单卷采样缓存：Int16 采样值 + 已覆盖区间列表（按起点升序、互不重叠）。 */
class SampleCache {
  constructor(totalSamples = TOTAL_SAMPLES) {
    this.totalSamples = totalSamples;
    this.samples = new Int16Array(totalSamples);
    this.covered = [];
  }

  /** 计算 [start, end) 内尚未缓存的连续缺口（按顺序返回）。 */
  missingGaps(start, end) {
    const gaps = [];
    let cursor = start;
    for (const [cs, ce] of this.covered) {
      if (ce <= cursor) continue;
      if (cs >= end) break;
      if (cs > cursor) gaps.push([cursor, Math.min(cs, end)]);
      cursor = Math.max(cursor, Math.min(ce, end));
      if (cursor >= end) break;
    }
    if (cursor < end) gaps.push([cursor, end]);
    return gaps;
  }

  /** 合入一段已到达的采样，区间与已有覆盖自动并合。 */
  fill(start, values) {
    this.samples.set(values, start);
    const incoming = [start, start + values.length];
    const next = [];
    let inserted = false;
    for (const interval of this.covered) {
      if (!inserted && interval[0] > incoming[0]) {
        next.push(incoming);
        inserted = true;
      }
      next.push(interval);
    }
    if (!inserted) next.push(incoming);

    const merged = [];
    for (const [cs, ce] of next) {
      const last = merged[merged.length - 1];
      if (last && cs <= last[1]) {
        last[1] = Math.max(last[1], ce);
      } else {
        merged.push([cs, ce]);
      }
    }
    this.covered = merged;
  }

  /** 读取已完整缓存的窗口；窗口未缓存完整时返回 null。 */
  getWindow(start, size) {
    const end = start + size;
    for (const [cs, ce] of this.covered) {
      if (cs <= start && ce >= end) {
        return this.samples.slice(start, end);
      }
    }
    return null;
  }

  get coveredCount() {
    return this.covered.reduce((sum, [s, e]) => sum + (e - s), 0);
  }
}

/**
 * 按卷读取波形。同一卷的新请求会作废旧请求：
 * 序号检查兜底 + AbortController 尽快中断在途请求，迟到响应绝不回调上层。
 */
class Reader {
  constructor(fetchImpl) {
    this.fetchImpl = fetchImpl;
    this.caches = new Map();
    this.seq = 0;
    // 在途请求代际：{ seq, controller }，新请求中止并替换它
    this.inFlight = null;
    // diagnostics 仅记录中止/失败，供测试与排障观测，不参与业务逻辑
    this.diagnostics = { aborted: [], failed: [] };
  }

  cacheFor(roll) {
    let cache = this.caches.get(roll);
    if (!cache) {
      cache = new SampleCache();
      this.caches.set(roll, cache);
    }
    return cache;
  }

  abort() {
    this.seq++;
    if (this.inFlight) this.inFlight.controller.abort();
  }

  async fetchGap(roll, gapStart, gapEnd, signal) {
    const byteStart = gapStart * 2;
    const byteEnd = gapEnd * 2 - 1;
    let response;
    try {
      response = await this.fetchImpl(`/wave/${roll}`, {
        headers: { Range: `bytes=${byteStart}-${byteEnd}` },
        signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        this.diagnostics.aborted.push({ roll, gapStart, gapEnd, at: Date.now() });
        throw new AbortError('该请求已被中止');
      }
      this.diagnostics.failed.push({ roll, message: String(err && err.message) });
      throw err;
    }
    if (!response.ok) {
      throw new RangeError(`服务端拒绝该窗口（HTTP ${response.status}）：窗口越过卷尾，请调整起点或点数`);
    }
    let buffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (err) {
      if (err && err.name === 'AbortError') {
        this.diagnostics.aborted.push({ roll, gapStart, gapEnd, at: Date.now() });
        throw new AbortError('该请求已被中止');
      }
      throw err;
    }
    const expected = (gapEnd - gapStart) * 2;
    if (buffer.byteLength !== expected) {
      throw new Error(`响应字节数异常：期望 ${expected} B，实际 ${buffer.byteLength} B`);
    }
    const values = new Int16Array(expected / 2);
    const view = new DataView(buffer);
    for (let i = 0; i < values.length; i++) {
      values[i] = view.getInt16(i * 2, true);
    }
    return values;
  }

  /**
   * 读取一个窗口，只传输缓存缺口；窗口完整命中缓存时不产生任何请求。
   * 返回 { values, bytesFetched, gaps }；被更新请求取代时拒绝 StaleError/AbortError。
   */
  async read(roll, start, size, onProgress) {
    const seq = ++this.seq;
    // 中止并替换上一任在途请求；在途登记只在这里更替，旧请求的 finally 不碰它
    if (this.inFlight) this.inFlight.controller.abort();
    const controller = new AbortController();
    this.inFlight = { seq, controller };
    const cache = this.cacheFor(roll);
    const end = start + size;
    const gaps = cache.missingGaps(start, end);
    let bytesFetched = 0;

    for (const [gapStart, gapEnd] of gaps) {
      if (seq !== this.seq) throw new StaleError('该请求已被更新的读取取代');
      if (controller.signal.aborted) throw new AbortError('该请求已被中止');
      let values;
      try {
        values = await this.fetchGap(roll, gapStart, gapEnd, controller.signal);
      } catch (err) {
        if (err && err.name === 'AbortError') {
          throw new AbortError('该请求已被中止');
        }
        throw err;
      }
      if (seq !== this.seq) throw new StaleError('该请求已被更新的读取取代');
      cache.fill(gapStart, values);
      bytesFetched += values.length * 2;
      if (onProgress) onProgress({ fetched: bytesFetched });
    }
    if (seq !== this.seq) throw new StaleError('该请求已被更新的读取取代');
    const values = cache.getWindow(start, size);
    if (!values) throw new Error('窗口缓存不完整，读取失败');
    // 成功走完才清理；await 挂起期间到不了这里，在途登记对下一次 read 始终可见
    if (this.inFlight && this.inFlight.seq === seq) this.inFlight = null;
    return { values, bytesFetched, gaps };
  }
}

function validateWindow(start, size) {
  if (!Number.isInteger(size) || size < MIN_SIZE || size > MAX_SIZE) {
    throw new RangeError(`点数须为 ${MIN_SIZE}–${MAX_SIZE} 之间的整数，当前为 ${String(size)}`);
  }
  if (!Number.isInteger(start) || start < 0) {
    throw new RangeError(`起点须为不小于 0 的整数，当前为 ${String(start)}`);
  }
  if (start + size > TOTAL_SAMPLES) {
    throw new RangeError(
      `窗口越过卷尾：起点 ${start} + 点数 ${size} = ${start + size}，每卷仅 ${TOTAL_SAMPLES} 点`
    );
  }
}

function drawWave(canvas, values, color) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min || 1;
  const pad = 8;
  for (let i = 0; i < values.length; i++) {
    const x = values.length === 1 ? width / 2 : pad + (i / (values.length - 1)) * (width - pad * 2);
    const y = pad + (1 - (values[i] - min) / span) * (height - pad * 2);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function createApp(doc, fetchImpl) {
  const reader = new Reader(fetchImpl || doc.defaultView.fetch.bind(doc.defaultView));
  const els = {
    roll: doc.getElementById('roll'),
    start: doc.getElementById('start'),
    size: doc.getElementById('size'),
    read: doc.getElementById('read'),
    pin: doc.getElementById('pin'),
    unpin: doc.getElementById('unpin'),
    ref: doc.getElementById('ref'),
    view: doc.getElementById('view'),
    error: doc.getElementById('error'),
    stats: doc.getElementById('stats'),
    canvas: doc.getElementById('wave'),
    refCanvas: doc.getElementById('refWave'),
  };

  const state = {
    confirmed: null,   // 最后一次“确认”的窗口
    reference: null,   // 已显示窗口的不可变快照
    loading: false,
    lastBytes: 0,
    uiSeq: 0,          // 点击代际：只有最新一次点击负责收尾 loading 状态
  };

  function showError(message) {
    els.error.textContent = message;
    els.error.hidden = false;
  }
  function clearError() {
    els.error.textContent = '';
    els.error.hidden = true;
  }

  function renderConfirmed() {
    const c = state.confirmed;
    if (!c) {
      els.view.textContent = '尚无确认读数';
      els.stats.textContent = '';
      els.canvas.getContext('2d').clearRect(0, 0, els.canvas.width, els.canvas.height);
      return;
    }
    const first = c.values[0];
    const last = c.values[c.values.length - 1];
    els.view.textContent =
      `记录号 ${c.roll}｜起点 ${c.start}｜点数 ${c.size}｜首读数 ${first}｜尾读数 ${last}`;
    const cache = reader.cacheFor(c.roll);
    els.stats.textContent =
      `本次采样响应正文 ${state.lastBytes} B｜本卷已缓存 ${cache.coveredCount}/${TOTAL_SAMPLES} 点`;
    drawWave(els.canvas, c.values, '#1d4ed8');
  }

  function renderReference() {
    const r = state.reference;
    if (!r) {
      els.ref.textContent = '无参照';
      els.refCanvas.getContext('2d').clearRect(
        0, 0, els.refCanvas.width, els.refCanvas.height
      );
      return;
    }
    els.ref.textContent =
      `参照（设下时的窗口）：记录号 ${r.roll}｜起点 ${r.start}｜点数 ${r.size}｜` +
      `首读数 ${r.values[0]}｜尾读数 ${r.values[r.values.length - 1]}`;
    drawWave(els.refCanvas, r.values, '#b45309');
  }

  function setLoading(loading) {
    state.loading = loading;
    els.read.disabled = loading;
    els.read.textContent = loading ? '读取中…' : '读取';
    els.pin.disabled = loading || !state.confirmed;
  }

  async function read() {
    clearError();
    const roll = els.roll.value;
    const start = Number(els.start.value);
    const size = Number(els.size.value);

    try {
      validateWindow(start, size);
    } catch (err) {
      showError(err.message);
      return; // 校验失败：保留上次读数，显示不变
    }

    setLoading(true);
    const uiSeq = ++state.uiSeq;
    try {
      const result = await reader.read(roll, start, size);
      // 只有成功完成且仍是最新请求的窗口才会“确认”并覆盖显示
      state.confirmed = {
        roll,
        start,
        size,
        values: result.values.slice(),
      };
      state.lastBytes = result.bytesFetched;
      renderConfirmed();
      els.pin.disabled = false;
    } catch (err) {
      if (err && (err.stale || err.aborted)) return; // 被新请求取代：显示与 loading 由新请求接管
      showError(err.message || String(err));
    } finally {
      if (uiSeq === state.uiSeq) setLoading(false);
    }
  }

  function pin() {
    if (!state.confirmed || state.loading) return;
    const c = state.confirmed;
    // 深拷贝快照：之后继续移动窗口或切换卷，参照始终保持设下时的内容
    state.reference = {
      roll: c.roll,
      start: c.start,
      size: c.size,
      values: c.values.slice(),
    };
    renderReference();
  }

  function unpin() {
    state.reference = null;
    renderReference();
  }

  els.read.addEventListener('click', read);
  els.pin.addEventListener('click', pin);
  els.unpin.addEventListener('click', unpin);
  els.pin.disabled = true;

  renderConfirmed();
  renderReference();

  return { reader, state, read, pin, unpin, validateWindow, els,
    get fetchDiagnostics() { return reader.diagnostics; } };
}

const api = {
  TOTAL_SAMPLES,
  MIN_SIZE,
  MAX_SIZE,
  SampleCache,
  Reader,
  RangeError,
  StaleError,
  AbortError,
  validateWindow,
  createApp,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
if (typeof window !== 'undefined') {
  window.BearingApp = api;
}
if (typeof globalThis !== 'undefined') {
  globalThis.BearingApp = api;
}
