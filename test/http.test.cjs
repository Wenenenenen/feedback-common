'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const distDir = path.join(__dirname, '..', 'dist');
if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  execFileSync(process.execPath, [path.join(__dirname, '..', 'main.cjs'), 'build'], {
    stdio: 'inherit',
  });
}
const server = require('../main.cjs');
const ROLL_BYTES = 8192;
let baseUrl;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function request(pathname, range) {
  const headers = range ? { Range: range } : {};
  const t0 = Date.now();
  const res = await fetch(baseUrl + pathname, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf, elapsed: Date.now() - t0 };
}

test('GET /wave/A 无 Range：200 返回整卷 8192 字节', async () => {
  const r = await request('/wave/A');
  assert.equal(r.status, 200);
  assert.equal(r.buf.length, ROLL_BYTES);
  assert.equal(r.buf.readInt16LE(0), 0);
  assert.equal(r.buf.readInt16LE(ROLL_BYTES - 2), 4095);
});

test('GET /wave/B 带 Range：206 且 B 卷带 10000 偏移', async () => {
  const r = await request('/wave/B', 'bytes=0-3');
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), `bytes 0-3/${ROLL_BYTES}`);
  assert.equal(r.buf.length, 4);
  assert.equal(r.buf.readInt16LE(0), 10000);
  assert.equal(r.buf.readInt16LE(2), 10001);
});

test('越界 Range 返回 416 与 Content-Range: bytes */8192', async () => {
  const r = await request('/wave/A', 'bytes=8190-8192');
  assert.equal(r.status, 416);
  assert.equal(r.headers.get('content-range'), `bytes */${ROLL_BYTES}`);
});

test('首字节段延迟约 260ms、后续段约 20ms（迟到响应夹具）', async () => {
  const first = await request('/wave/A', 'bytes=0-1');
  const second = await request('/wave/A', 'bytes=10-11');
  assert.ok(first.elapsed >= 200, `首段实际 ${first.elapsed}ms，应体现 260ms 延迟`);
  assert.ok(second.elapsed < 120, `后续段实际 ${second.elapsed}ms，应接近 20ms`);
});

test('静态页与 app.js 可访问，且不会被目录穿越', async () => {
  const page = await request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const js = await request('/app.js');
  assert.equal(js.status, 200);
  const evil = await request('/../main.cjs');
  assert.equal(evil.status, 404);
});
