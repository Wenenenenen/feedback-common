'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  SampleCache,
  Reader,
  StaleError,
  AbortError,
  validateWindow,
  RangeError: AppRangeError,
} = require('../public/app.js');

function makeInt16(start, length) {
  const values = new Int16Array(length);
  for (let i = 0; i < length; i++) values[i] = start + i;
  return values;
}

const ROLL_BYTES = 8192;

/** 记录每次请求的字节范围与“正文大小”，模拟 206 小端 Int16 响应。 */
function mockFetch(calls, { delay = 0, failOn } = {}) {
  return async function fetchMock(url, options = {}) {
    const m = /bytes=(\d+)-(\d+)/.exec(options.headers.Range || '');
    const byteStart = Number(m[1]);
    const byteEnd = Number(m[2]);
    const bodySize = byteEnd - byteStart + 1;
    calls.push({ url, byteStart, byteEnd, bodySize, signal: options.signal });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, delay);
      if (options.signal) {
        options.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }
    });
    if (failOn && failOn({ url, byteStart, byteEnd })) {
      return { ok: false, status: 416, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const sampleStart = byteStart / 2;
    const length = bodySize / 2;
    const buf = new ArrayBuffer(bodySize);
    const view = new DataView(buf);
    for (let i = 0; i < length; i++) view.setInt16(i * 2, sampleStart + i, true);
    return { ok: true, status: 206, arrayBuffer: async () => buf };
  };
}

test('SampleCache.missingGaps：重叠窗口只返回新增的一半区间', () => {
  const cache = new SampleCache();
  cache.fill(0, makeInt16(0, 256));
  assert.deepEqual(cache.missingGaps(0, 256), []);
  // 窗口 [128,384) 与已缓存 [0,256) 重叠 128 点，缺口只有 [256,384)
  assert.deepEqual(cache.missingGaps(128, 384), [[256, 384]]);
  // 完全在缓存内的窗口没有缺口
  assert.deepEqual(cache.missingGaps(64, 200), []);
});

test('SampleCache.fill：相邻与重叠区间自动并合', () => {
  const cache = new SampleCache();
  cache.fill(0, makeInt16(0, 100));
  cache.fill(200, makeInt16(200, 50));
  cache.fill(100, makeInt16(100, 100)); // 桥接两段
  assert.deepEqual(cache.covered, [[0, 250]]);
  cache.fill(50, makeInt16(50, 30));   // 完全落在区间内
  assert.deepEqual(cache.covered, [[0, 250]]);
  assert.equal(cache.coveredCount, 250);
  assert.deepEqual(Array.from(cache.getWindow(10, 3)), [10, 11, 12]);
  assert.equal(cache.getWindow(240, 20), null); // 超出已覆盖范围
});

test('Reader.read：空缓存连读两个 256 点窗口、重叠 128 点，正文合计 768 B', async () => {
  const calls = [];
  const reader = new Reader(mockFetch(calls));

  const first = await reader.read('A', 0, 256);
  assert.equal(first.bytesFetched, 512);
  assert.deepEqual(first.gaps, [[0, 256]]);

  const second = await reader.read('A', 128, 256);
  assert.equal(second.bytesFetched, 256);
  assert.deepEqual(second.gaps, [[256, 384]]);

  const total = calls.reduce((sum, c) => sum + c.bodySize, 0);
  assert.equal(total, 768);
  assert.equal(calls.length, 2);
  // 窗口值正确，重叠部分来自缓存
  assert.deepEqual(Array.from(second.values.slice(0, 4)), [128, 129, 130, 131]);
  assert.deepEqual(Array.from(second.values.slice(-4)), [380, 381, 382, 383]);
});

test('Reader.read：窗口完整命中缓存时零请求', async () => {
  const calls = [];
  const reader = new Reader(mockFetch(calls));
  await reader.read('A', 0, 256);
  calls.length = 0;
  const hit = await reader.read('A', 100, 50);
  assert.equal(hit.bytesFetched, 0);
  assert.deepEqual(hit.gaps, []);
  assert.equal(calls.length, 0);
});

test('Reader.read：跨已缓存区间的窗口拆成多个缺口请求', async () => {
  const calls = [];
  const reader = new Reader(mockFetch(calls));
  await reader.read('A', 100, 100); // 覆盖 [100,200)
  calls.length = 0;
  const result = await reader.read('A', 0, 300);
  assert.deepEqual(result.gaps, [[0, 100], [200, 300]]);
  assert.equal(result.bytesFetched, 400);
  assert.equal(calls.length, 2);
});

test('Reader 防迟到：新请求取代在途请求，旧 Promise 拒绝且不回调数据', async () => {
  const calls = [];
  const reader = new Reader(mockFetch(calls, { delay: 50 }));
  const stale = reader.read('A', 0, 256);
  await new Promise((r) => setTimeout(r, 5));
  const fresh = reader.read('B', 0, 128);

  await assert.rejects(stale, (err) => err instanceof StaleError || err instanceof AbortError);
  const result = await fresh;
  assert.equal(result.values.length, 128);
  // 旧请求确实被 abort，而不是白白跑完
  assert.ok(calls[0].signal.aborted);
});

test('Reader 服务端 416：抛出 RangeError 且缓存不被污染', async () => {
  const calls = [];
  const reader = new Reader(mockFetch(calls, {
    failOn: ({ byteEnd }) => byteEnd >= ROLL_BYTES,
  }));
  await assert.rejects(reader.read('A', 4000, 200), AppRangeError);
  assert.equal(reader.cacheFor('A').coveredCount, 0);
});

test('validateWindow：窗口规格与越界规则', () => {
  assert.doesNotThrow(() => validateWindow(0, 1));
  assert.doesNotThrow(() => validateWindow(4095, 1));
  assert.doesNotThrow(() => validateWindow(3584, 512));
  assert.throws(() => validateWindow(0, 0), AppRangeError);
  assert.throws(() => validateWindow(0, 513), AppRangeError);
  assert.throws(() => validateWindow(-1, 10), AppRangeError);
  assert.throws(() => validateWindow(3585, 512), AppRangeError); // 越过卷尾
  assert.throws(() => validateWindow(1.5, 10), AppRangeError);
});
