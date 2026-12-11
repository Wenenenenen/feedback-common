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
const { chromium } = require('playwright');

const ROLL_BYTES = 8192;
let baseUrl;
let browser;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

async function freshPage() {
  const context = await browser.newContext();
  const page = await context.newPage();
  const requests = [];
  page.on('request', (req) => {
    if (req.url().includes('/wave/')) {
      const range = req.headers().range || '';
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      requests.push({
        url: req.url(),
        range,
        bytes: m ? Number(m[2]) - Number(m[1]) + 1 : ROLL_BYTES,
      });
    }
  });
  await page.goto(baseUrl + '/');
  return { page, context, requests };
}

async function setWindow(page, start, size) {
  await page.fill('#start', String(start));
  await page.fill('#size', String(size));
}

async function readAndWait(page) {
  await page.click('#read');
  await page.waitForFunction(
    () => !document.getElementById('read').disabled,
    null,
    { timeout: 5000 }
  );
}

test('空缓存连读两个 256 点窗口、重叠 128 点：采样响应正文合计 ≤ 768 B', async () => {
  const { page, context, requests } = await freshPage();

  await setWindow(page, 0, 256);
  await readAndWait(page);
  await setWindow(page, 128, 256);
  await readAndWait(page);

  const total = requests.reduce((sum, r) => sum + r.bytes, 0);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].bytes, 512);
  assert.equal(requests[1].bytes, 256);
  assert.ok(total <= 768, `实际正文合计 ${total} B，超出 768 B 上限`);
  assert.equal(total, 768);

  const stats = await page.textContent('#stats');
  assert.match(stats, /本次采样响应正文 256 B/);
  await context.close();
});

test('页面显示最后一次确认的记录号、起点、点数、首尾读数', async () => {
  const { page, context } = await freshPage();
  await setWindow(page, 100, 64);
  await readAndWait(page);
  const view = await page.textContent('#view');
  assert.match(view, /记录号 A/);
  assert.match(view, /起点 100/);
  assert.match(view, /点数 64/);
  assert.match(view, /首读数 100/);
  assert.match(view, /尾读数 163/);
  await context.close();
});

test('越出卷尾：提示错误并保留上次读数', async () => {
  const { page, context } = await freshPage();
  await setWindow(page, 0, 256);
  await readAndWait(page);
  const before = await page.textContent('#view');

  await setWindow(page, 4000, 256); // 4000 + 256 > 4096
  await readAndWait(page);

  const error = await page.textContent('#error');
  assert.match(error, /越过卷尾/);
  assert.equal(await page.textContent('#view'), before);

  // 非法点数同样不破坏上次读数
  await setWindow(page, 0, 513);
  await readAndWait(page);
  assert.match(await page.textContent('#error'), /点数/);
  assert.equal(await page.textContent('#view'), before);
  await context.close();
});

test('切换卷后上一卷迟到响应不得盖回显示', async () => {
  const { page, context, requests } = await freshPage();

  // A 卷首段请求有 260ms 延迟。在页面内制造真实并发：
  // A 的 read() 尚在 await 挂起时，B 的 read() 已发起并取代它。
  const outcome = await page.evaluate(async () => {
    const a = window.app.reader.read('A', 0, 256).then(
      () => ({ kind: 'resolved' }),
      (err) => ({ kind: 'rejected', name: err.name })
    );
    await new Promise((r) => setTimeout(r, 40));
    const b = window.app.reader.read('B', 0, 256).then(
      (res) => ({ kind: 'resolved', first: res.values[0], last: res.values[res.values.length - 1] }),
      (err) => ({ kind: 'rejected', name: err.name })
    );
    const [ar, br] = await Promise.all([a, b]);
    return { ar, br, diag: window.app.reader.diagnostics };
  });

  // 旧请求被拒绝（中止或序号过期），新请求正常拿到 B 卷数据
  assert.ok(['AbortError', 'StaleError'].includes(outcome.ar.name),
    `A 卷旧请求应被拒绝，实际：${JSON.stringify(outcome.ar)}`);
  assert.equal(outcome.br.kind, 'resolved');
  assert.equal(outcome.br.first, 10000);

  // A 卷在途 fetch 被 AbortController 中止，迟到数据无法写回
  assert.ok(
    outcome.diag.aborted.some((r) => r.roll === 'A'),
    'A 卷在途 fetch 应被 AbortController 中止'
  );
  assert.ok(requests.some((r) => r.url.endsWith('/wave/A')));

  // 走一遍真实按钮路径：A 读取后立即切 B，界面最终只能显示 B
  await setWindow(page, 0, 256);
  await page.selectOption('#roll', 'A');
  await page.click('#read');
  await page.waitForTimeout(30);
  await page.selectOption('#roll', 'B');
  await page.click('#read');
  await page.waitForFunction(
    () => !document.getElementById('read').disabled,
    null,
    { timeout: 5000 }
  );
  await page.waitForTimeout(400); // 等过 A 卷迟到响应
  const view = await page.textContent('#view');
  assert.match(view, /记录号 B/);
  assert.doesNotMatch(view, /记录号 A/);
  await context.close();
});

test('参照保持设下时的窗口，且只能取自已显示窗口', async () => {
  const { page, context } = await freshPage();

  // 尚无确认读数时不可留参照
  assert.equal(await page.isEnabled('#pin'), false);

  await setWindow(page, 0, 128);
  await readAndWait(page);
  assert.equal(await page.isEnabled('#pin'), true);
  await page.click('#pin');
  const refBefore = await page.textContent('#ref');
  assert.match(refBefore, /记录号 A/);
  assert.match(refBefore, /起点 0/);
  assert.match(refBefore, /尾读数 127/);

  // 移动并读取新窗口：参照内容不变，当前读数已变
  await setWindow(page, 512, 128);
  await readAndWait(page);
  assert.match(await page.textContent('#view'), /起点 512/);
  assert.equal(await page.textContent('#ref'), refBefore);

  // 清除参照
  await page.click('#unpin');
  assert.equal(await page.textContent('#ref'), '无参照');
  await context.close();
});

test('完整命中缓存的窗口不产生网络请求', async () => {
  const { page, context, requests } = await freshPage();
  await setWindow(page, 0, 256);
  await readAndWait(page);
  requests.length = 0;
  await setWindow(page, 10, 100); // 完全位于 [0,256) 内
  await readAndWait(page);
  assert.equal(requests.length, 0);
  assert.match(await page.textContent('#stats'), /本次采样响应正文 0 B/);
  await context.close();
});

test('B 卷读数带 10000 偏移，两卷缓存互不串扰', async () => {
  const { page, context } = await freshPage();
  await page.selectOption('#roll', 'B');
  await setWindow(page, 0, 16);
  await readAndWait(page);
  assert.match(await page.textContent('#view'), /首读数 10000/);
  assert.match(await page.textContent('#view'), /尾读数 10015/);

  await page.selectOption('#roll', 'A');
  await setWindow(page, 0, 16);
  await readAndWait(page);
  assert.match(await page.textContent('#view'), /首读数 0/);
  await context.close();
});
