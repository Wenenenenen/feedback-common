'use strict';

/*
 * 端到端测试：岩芯照片解码队列。
 * 运行：NODE_PATH=$(npm root -g) node --test tests/
 * 依赖全局 playwright（本环境已装）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {chromium} = require('playwright');

const PORT = Number(process.env.TEST_PORT || 4217);
const BASE = 'http://127.0.0.1:' + PORT;
const CORE_RE = /\/core\/(\d+)$/;

let server;
let browser;

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'site.cjs')], {
      cwd: path.join(__dirname, '..'),
      env: {...process.env, PORT: String(PORT)},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.on('error', reject);
    child.stderr.on('data', d => reject(new Error('server stderr: ' + d)));
    const timer = setInterval(async () => {
      try {
        const res = await fetch(BASE + '/', {signal: AbortSignal.timeout(500)});
        if (res.ok) {
          clearInterval(timer);
          resolve(child);
        }
      } catch { /* 还没起来，继续等 */ }
    }, 50);
  });
}

test.before(async () => {
  server = await startServer();
  browser = await chromium.launch();
});

test.after(async () => {
  await browser?.close();
  server?.kill();
});

async function newContext() {
  const page = await browser.newPage();
  const events = [];
  const gates = new Map(); // id -> {held, version, pendingFail, verdict, waiters, immediateFail}

  page.on('request', r => {
    const m = CORE_RE.exec(r.url());
    if (m) events.push({type: 'start', id: Number(m[1])});
  });
  page.on('requestfinished', r => {
    const m = CORE_RE.exec(r.url());
    if (m) events.push({type: 'finish', id: Number(m[1])});
  });
  page.on('requestfailed', r => {
    const m = CORE_RE.exec(r.url());
    if (m) events.push({type: 'fail', id: Number(m[1])});
  });

  // 门控是可重复 hold/release 的状态机：version 每次 hold 递增，请求到达时
  // 记录当前版本并等待该版本被 release；release 时把该版本的结果（fail/ok）
  // 固化到 verdict，因此收起重开后的新请求能被新一轮门控接管，结果也不会串轮。
  await page.route('**/core/**', async route => {
    const id = Number(CORE_RE.exec(route.request().url())[1]);
    const gate = gates.get(id);
    if (gate?.immediateFail) {
      gate.immediateFail = false; // 一次性：首次请求立即失败，重试放行
      try { await route.abort('failed'); } catch { /* 页面可能已收起 */ }
      return;
    }
    if (gate?.held) {
      const waitVersion = gate.version;
      const waiter = gate.waiters[waitVersion];
      await waiter.promise.catch(() => {});
      if (gate.verdict[waitVersion] === 'fail') {
        try { await route.abort('failed'); } catch { /* 已被 abort 的旧请求 */ }
        return;
      }
    }
    try { await route.continue(); } catch { /* 已被 abort 的旧请求 */ }
  });

  await page.goto(BASE + '/');

  // reattach：请求已在旧版本门控上等待时改用本选项——不释放旧等待者，
  // 只把“本次 release 判失败”的决定挂到当前版本上（用于请求发出后再决定让它失败）
  function hold(id, {immediateFail = false, failOnRelease = false, reattach = false} = {}) {
    const existing = gates.get(id);
    if (reattach && existing?.held) {
      existing.pendingFail = failOnRelease || existing.pendingFail;
      existing.immediateFail = immediateFail || existing.immediateFail;
      return;
    }
    const version = (existing?.version ?? 0) + 1;
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    gates.set(id, {
      held: true, version, immediateFail,
      pendingFail: failOnRelease, // 本次 release 是否要判失败（一次性）
      verdict: existing?.verdict ?? {},
      waiters: {...(existing?.waiters ?? {}), [version]: {promise, resolve}},
    });
  }
  function failOnRelease(id) {
    const gate = gates.get(id);
    if (gate?.held) gate.pendingFail = true;
  }
  function release(id) {
    const gate = gates.get(id);
    if (gate?.held) {
      gate.verdict[gate.version] = gate.pendingFail ? 'fail' : 'ok';
      gate.pendingFail = false;
      gate.held = false;
      gate.waiters[gate.version].resolve();
    }
  }
  function holdAll() { for (let id = 1; id <= 12; id++) hold(id); }
  function releaseAll() { for (let id = 1; id <= 12; id++) release(id); }

  const state = () => page.evaluate(() => window.__coreState());
  // 注意：回调必须是 async 并 await 出实际值；同步回调里 locator.count() 等返回的
  // Promise 直接与数字比较会恒为 false
  const waitUntil = async (fn, timeout = 5000, label = 'condition') => {
    const deadline = Date.now() + timeout;
    let lastErr;
    while (Date.now() < deadline) {
      try {
        if (await fn()) return;
      } catch (e) { lastErr = e; }
      await page.waitForTimeout(40);
    }
    throw new Error('timeout waiting for ' + label + (lastErr ? '; last error: ' + lastErr.message : ''));
  };
  const waitActive = n => waitUntil(async () => (await state()).active === n, 5000, 'active=' + n);
  const waitAllSlots = s => waitUntil(
    async () => Object.values((await state()).slots).every(v => v === s), 5000, 'all slots ' + s);
  const startEvents = () => events.filter(e => e.type === 'start');
  const maxConcurrent = () => {
    let cur = 0, max = 0;
    for (const e of events) {
      if (e.type === 'start') { cur++; max = Math.max(max, cur); }
      else cur--;
    }
    return {max, cur};
  };
  const countRequests = id => startEvents().filter(e => e.id === id).length;
  const articleCount = () => page.locator('article').count();
  const canvasCount = () => page.locator('article canvas').count();

  return {
    page, events, hold, release, holdAll, releaseAll, failOnRelease, state, waitUntil,
    waitActive, waitAllSlots, startEvents, maxConcurrent, countRequests, articleCount,
    canvasCount,
    expand: () => page.click('#load'),
    collapse: () => page.click('#reset'),
    select: id => page.selectOption('#which', String(id)),
    retry: id => page.click(`article[data-id="${id}"] .retry`),
  };
}

test('展开 12 张：并发上限 2，改选把排队作业提前，全部完成且每岩芯仅一块画布', async () => {
  const ctx = await newContext();
  ctx.holdAll();
  await ctx.expand();
  await ctx.waitActive(2);

  assert.deepEqual(ctx.startEvents().map(e => e.id), [1, 2]);
  assert.equal(await ctx.articleCount(), 12);
  assert.equal((await ctx.state()).queued.length, 10);

  // 排队中改选岩芯 5：作业提到队首，但不产生新请求
  await ctx.select(5);
  await ctx.waitUntil(async () => (await ctx.state()).queued[0] === 5);
  assert.deepEqual(ctx.startEvents().map(e => e.id), [1, 2]);

  // 空位出现后，岩芯 5 先于其他排队照片处理
  ctx.release(1);
  await ctx.waitUntil(() => ctx.startEvents().length === 3);
  assert.equal(ctx.startEvents()[2].id, 5);

  ctx.release(2);
  await ctx.waitUntil(() => ctx.startEvents().length === 4);
  assert.equal(ctx.startEvents()[3].id, 3);

  ctx.releaseAll();
  await ctx.waitAllSlots('done');

  const {max, cur} = ctx.maxConcurrent();
  assert.ok(max <= 2, '实际峰值并发 ' + max + ' 超过 2');
  assert.equal(cur, 0);
  assert.equal(await ctx.articleCount(), 12);
  assert.equal(await ctx.canvasCount(), 12); // 同编号不会多出图
  for (let id = 1; id <= 12; id++) assert.equal(ctx.countRequests(id), 1);
});

test('连续换选只调优先级：不新增作业、不新增槽位，最后选中的排最前', async () => {
  const ctx = await newContext();
  ctx.holdAll();
  await ctx.expand();
  await ctx.waitActive(2);

  for (const id of [3, 7, 3, 9]) await ctx.select(id);
  await ctx.waitUntil(async () => (await ctx.state()).queued[0] === 9);

  assert.equal(await ctx.articleCount(), 12);
  assert.deepEqual(ctx.startEvents().map(e => e.id), [1, 2]); // 没有新请求被发出

  ctx.releaseAll();
  await ctx.waitAllSlots('done');

  for (let id = 1; id <= 12; id++) assert.equal(ctx.countRequests(id), 1);
  assert.equal(await ctx.canvasCount(), 12);
  assert.ok(ctx.maxConcurrent().max <= 2);
});

test('坏图可单独重试：失败槽位出现重试按钮，重试成功且不影响其他照片', async () => {
  const ctx = await newContext();
  ctx.holdAll();
  ctx.failOnRelease(4); // 岩芯 4 首次请求在放行时失败
  await ctx.expand();
  await ctx.waitActive(2);

  // 把岩芯 4 提到队首并腾出空位，使其真正发出并进入加载
  await ctx.select(4);
  ctx.release(1);
  await ctx.waitUntil(() => ctx.countRequests(4) === 1, 5000, '岩芯 4 发出请求');
  await ctx.waitUntil(async () => (await ctx.state()).slots[4] === 'loading');

  // 放行 4：首次请求按 failOnRelease 失败
  ctx.release(4);
  await ctx.waitUntil(async () => (await ctx.state()).slots[4] === 'failed');

  // 其余照片不受影响，全部放行为正常成功（4 的失败标记已一次性消费）
  ctx.releaseAll();
  await ctx.waitUntil(
    async () => Object.entries((await ctx.state()).slots)
      .every(([id, s]) => Number(id) === 4 || s === 'done'),
    5000, '其余 11 张完成');
  const s1 = await ctx.state();
  assert.equal(s1.slots[4], 'failed');
  for (let id = 1; id <= 12; id++) {
    if (id !== 4) assert.equal(s1.slots[id], 'done', '岩芯 ' + id + ' 应正常显示');
  }
  assert.equal(await ctx.page.locator('article[data-id="4"] .retry').isVisible(), true);
  assert.equal(await ctx.page.locator('article[data-id="4"] canvas').isVisible(), false);

  // 重试岩芯 4（failOnRelease 已消费，这次应成功）
  await ctx.retry(4);
  await ctx.waitUntil(async () => (await ctx.state()).slots[4] === 'done');

  assert.equal(ctx.countRequests(4), 2); // 只重发了这一张
  assert.equal(await ctx.page.locator('article[data-id="4"] canvas').count(), 1);
  const s2 = await ctx.state();
  for (let id = 1; id <= 12; id++) assert.equal(s2.slots[id], 'done');
  assert.ok(ctx.maxConcurrent().max <= 2);
});

test('收起后重开：在途请求中止、旧轮排队作业不发出，晚到结果不混入新一轮', async () => {
  const ctx = await newContext();
  ctx.holdAll();
  await ctx.expand();
  await ctx.waitActive(2);
  const gen1Starts = ctx.startEvents().map(e => e.id).slice();
  assert.deepEqual(gen1Starts.sort(), [1, 2]); // 旧轮只有 2 项真正发出

  const genBefore = (await ctx.state()).generation;
  await ctx.collapse();
  await ctx.waitUntil(async () => (await ctx.articleCount()) === 0, 5000, '收起后 DOM 清空');
  // 门控中挂起的 handler 必须释放后，abort 才会落成 requestfailed 事件
  ctx.release(1);
  ctx.release(2);
  await ctx.waitActive(0);
  assert.ok((await ctx.state()).generation > genBefore);

  // 旧轮在途的 2 个请求应被中止（释放门控后 abort 才落成 requestfailed 事件）
  await ctx.waitUntil(
    () => ctx.events.filter(e => e.type === 'fail').length === 2,
    5000, '两个在途请求被中止');
  // 旧轮排队中的 3..12 从未发出
  for (const id of Array.from({length: 10}, (_, i) => i + 3)) {
    assert.equal(ctx.countRequests(id), 0);
  }

  await ctx.expand();
  await ctx.waitActive(2);
  await ctx.waitUntil(() => ctx.startEvents().length === 4, 5000, '新一轮两个请求发出');
  const reopenStarts = ctx.startEvents().map(e => e.id).slice(2);
  assert.deepEqual(reopenStarts.sort(), [1, 2]); // 新一轮重新发起

  ctx.releaseAll(); // 同时放掉旧轮残留的门控
  await ctx.waitAllSlots('done');

  assert.equal(await ctx.articleCount(), 12);
  assert.equal(await ctx.canvasCount(), 12);
  const {max, cur} = ctx.maxConcurrent();
  assert.ok(max <= 2, '跨轮峰值并发 ' + max + ' 超过 2');
  assert.equal(cur, 0);
});

test('连续收起重开并换选：全程并发不超过 2，最后一轮选中岩芯最先处理', async () => {
  const ctx = await newContext();
  ctx.holdAll();

  await ctx.expand();
  await ctx.waitActive(2);
  await ctx.collapse();
  ctx.releaseAll(); // 让被中止的 handler 退出
  await ctx.waitActive(0);

  ctx.holdAll();
  await ctx.expand();
  await ctx.waitActive(2);
  await ctx.select(8);
  await ctx.collapse();
  ctx.releaseAll();
  await ctx.waitActive(0);

  ctx.holdAll();
  const mark = ctx.startEvents().length;
  await ctx.expand();
  await ctx.waitActive(2);
  await ctx.waitUntil(() => ctx.startEvents().length === mark + 2, 5000, '末轮两个请求发出');

  // 最后一轮选中的 8 排首位，然后是默认顺序的 1
  const lastGenStarts = ctx.startEvents().slice(mark).map(e => e.id);
  assert.deepEqual(lastGenStarts, [8, 1]);

  ctx.releaseAll();
  await ctx.waitAllSlots('done');

  const {max, cur} = ctx.maxConcurrent();
  assert.ok(max <= 2, '压力场景峰值并发 ' + max + ' 超过 2');
  assert.equal(cur, 0);
  assert.equal(await ctx.articleCount(), 12);
  assert.equal(await ctx.canvasCount(), 12);
  assert.deepEqual(Object.values((await ctx.state()).slots).every(s => s === 'done'), true);
});

test('同编号绝不出现第二张图：反复改选、重复展开、失败后多次重试都只保留一个槽位', async () => {
  const ctx = await newContext();
  ctx.holdAll();
  await ctx.expand();
  await ctx.expand(); // 已展开时再点一次，不应另起一轮
  await ctx.waitActive(2);

  // 展开期间反复改选（含同一编号来回选），最后停在 10，使其排到队首
  for (const id of [4, 7, 10, 4, 10]) await ctx.select(id);
  assert.equal(await ctx.articleCount(), 12, '改选不得新增槽位');

  // 腾出空位让 10 真正发出；在其请求已挂起后，把当前门控改为“放行即失败”
  ctx.release(1);
  await ctx.waitUntil(() => ctx.countRequests(10) === 1, 5000, '岩芯 10 发出请求');
  ctx.hold(10, {failOnRelease: true, reattach: true});

  // 放行所有门控：10 的首次请求按 failOnRelease 失败，其余正常完成
  ctx.releaseAll();
  await ctx.waitUntil(async () => (await ctx.state()).slots[10] === 'failed');
  await ctx.waitUntil(
    async () => Object.entries((await ctx.state()).slots)
      .every(([id, s]) => Number(id) === 10 || s === 'done'),
    5000, '其余 11 张完成');

  // 失败槽位只保留一个重试入口；点击一次即重排该编号，状态随即离开 failed
  assert.equal(await ctx.page.locator('article[data-id="10"] .retry').count(), 1);
  await ctx.retry(10);
  await ctx.waitUntil(
    async () => ['queued', 'loading', 'done'].includes((await ctx.state()).slots[10]),
    5000, '重试后岩芯 10 离开 failed');
  // 重试按钮在离开 failed 后隐藏：同一时刻只允许一个重试作业，不重复排产
  assert.equal(await ctx.page.locator('article[data-id="10"] .retry').isVisible(), false);
  await ctx.waitUntil(async () => (await ctx.state()).slots[10] === 'done');

  assert.equal(await ctx.articleCount(), 12);
  assert.equal(await ctx.canvasCount(), 12, '同编号不得多出画布');
  assert.equal(await ctx.page.locator('article[data-id="10"]').count(), 1);
  assert.equal(await ctx.page.locator('article[data-id="10"] canvas').count(), 1);
  // 首次失败 1 次 + 重试 1 次，岩芯 10 总共只发出 2 个请求，没有重复排产
  assert.equal(ctx.countRequests(10), 2, '重试不得发出多个请求');
  assert.ok(ctx.maxConcurrent().max <= 2);
});
