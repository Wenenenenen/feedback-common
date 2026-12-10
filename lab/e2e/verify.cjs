/* 三标签页端到端验证：单连接、暂停/恢复、故障转移、记录号单调 */
const { chromium } = require('playwright');
const path = require('node:path');

// 未指定 BASE 时，本脚本自行在独立端口拉起 preview 服务，结束后关闭
const spawned = [];
if (!process.env.BASE) {
  const { spawn } = require('node:child_process');
  const port = 43000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'preview.cjs')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  });
  spawned.push(child);
  process.env.BASE = 'http://127.0.0.1:' + port;
}
const BASE = process.env.BASE;
let failures = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS' : 'FAIL') + ' - ' + msg); if (!cond) failures++; };

async function getConn() {
  const r = await fetch(BASE + '/connections');
  return (await r.json()).connections;
}
async function seqOf(page) {
  const t = await page.locator('#o').textContent();
  const m = /记录\s*(\d+)/.exec(t || '');
  return m ? Number(m[1]) : null;
}
async function waitFor(fn, timeout, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await fn();
    if (last) return { value: last, elapsed: Date.now() - start };
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('超时: ' + label + ' (last=' + JSON.stringify(last) + ')');
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // 等待自启服务就绪
  for (let i = 0; i < 50; i++) {
    try { await getConn(); break; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  const browser = await chromium.launch();
  const ctx = await browser.newContext();
  const pages = [];
  const samples = new Map(); // page -> [seq,...]
  let sampler;

  async function openTab(name) {
    const p = await ctx.newPage();
    await p.goto(BASE, { waitUntil: 'domcontentloaded' });
    await waitFor(async () => (await seqOf(p)) !== null, 5000, name + ' 首条读数');
    pages.push(p);
    samples.set(p, []);
    return p;
  }
  const click = (p, id) => p.locator('#' + id).click();

  try {
    // 1. 单页：恰好 1 条连接
    const p1 = await openTab('页1');
    ok((await getConn()) === 1, '打开 1 页后连接数 = 1（实际 ' + (await getConn()) + '）');

    // 2. 三页：始终只有 1 条连接，每页都收到读数
    const p2 = await openTab('页2');
    const p3 = await openTab('页3');
    await new Promise(r => setTimeout(r, 600));
    let maxConn = 0;
    for (let i = 0; i < 5; i++) { maxConn = Math.max(maxConn, await getConn()); await new Promise(r => setTimeout(r, 150)); }
    ok(maxConn === 1, '三页并排时峰值连接数 = 1（实际峰值 ' + maxConn + '）');
    ok((await seqOf(p1)) !== null && (await seqOf(p2)) !== null && (await seqOf(p3)) !== null, '三页均显示读数');

    // 采样器：全程记录各页显示的记录号，结束后校验单调
    sampler = setInterval(async () => {
      for (const p of pages) {
        if (p.isClosed()) continue;
        const s = await seqOf(p);
        if (s !== null) samples.get(p).push(s);
      }
    }, 150);

    // 3. 单页暂停：画面冻结，连接保持（仍有其他查看者）
    await click(p3, 'pause');
    const frozen = await p3.locator('#o').textContent();
    await new Promise(r => setTimeout(r, 1200));
    ok((await p3.locator('#o').textContent()) === frozen, '暂停页保留当时读数，画面不变');
    ok((await getConn()) === 1, '其余页查看中，连接数仍为 1');

    // 4. 该页恢复：直接跟上最新值，记录号不倒退
    const frozenSeq = Number(/记录\s*(\d+)/.exec(frozen)[1]);
    await click(p3, 'resume');
    const resumed = await waitFor(async () => { const s = await seqOf(p3); return s > frozenSeq ? s : null; }, 3000, '恢复后追上最新记录号');
    ok(resumed.value >= frozenSeq, '恢复后记录号 ' + resumed.value + ' 不早于暂停时 ' + frozenSeq);
    ok((await getConn()) === 1, '恢复后连接数仍为 1');

    // 5. 反复暂停/继续：不得新增连接
    let peak = 0;
    for (let i = 0; i < 3; i++) {
      await click(p1, 'pause'); await new Promise(r => setTimeout(r, 250));
      peak = Math.max(peak, await getConn());
      await click(p1, 'resume'); await new Promise(r => setTimeout(r, 250));
      peak = Math.max(peak, await getConn());
    }
    ok(peak === 1, '多轮暂停/继续过程中连接数峰值 = 1（实际 ' + peak + '）');

    // 6. 全部暂停：连接降为 0
    for (const p of pages) await click(p, 'pause');
    await waitFor(async () => (await getConn()) === 0 ? true : null, 2000, '全部暂停后连接归零');
    ok((await getConn()) === 0, '三页全部暂停后连接数 = 0');
    const pausedAt = [];
    for (const p of pages) pausedAt.push(await seqOf(p));

    // 7. 全部恢复：2 秒内重开 1 条连接并跟上最新值
    const t0 = Date.now();
    for (const p of pages) await click(p, 'resume');
    await waitFor(async () => (await getConn()) === 1 ? true : null, 2000, '恢复后连接重建');
    const reconnectMs = Date.now() - t0;
    ok(reconnectMs < 2000, '恢复后 ' + reconnectMs + 'ms 内重建连接（< 2s）');
    await new Promise(r => setTimeout(r, 800));
    let allCaughtUp = true;
    for (let i = 0; i < pages.length; i++) {
      const s = await seqOf(pages[i]);
      if (s < pausedAt[i]) allCaughtUp = false;
    }
    ok(allCaughtUp, '各页恢复后的记录号均不倒退');

    // 8. 关掉 Leader 页：其余页 2 秒内继续收到读数，连接仍为 1
    const leader = pages.find(p => p.evaluate(() => window.__isLeader === true))
      || (await Promise.all(pages.map(async p => ((await p.evaluate(() => window.__isLeader === true)) ? p : null)))).find(Boolean);
    const followers = pages.filter(p => p !== leader);
    const before = await Promise.all(followers.map(p => seqOf(p)));
    const failStart = Date.now();
    await leader.close();
    await waitFor(async () => (await getConn()) === 1 ? true : null, 2000, 'Leader 关闭后连接恢复为 1');
    const connBackMs = Date.now() - failStart;
    let advanceMs = 0;
    await waitFor(async () => {
      const cur = await Promise.all(followers.map(p => seqOf(p)));
      if (cur.every((s, i) => s > before[i])) { advanceMs = Date.now() - failStart; return true; }
      return null;
    }, 2000, '其余页记录号继续推进');
    ok(connBackMs < 2000, 'Leader 关闭后 ' + connBackMs + 'ms 连接恢复为 1（< 2s）');
    ok(advanceMs < 2000, 'Leader 关闭后 ' + advanceMs + 'ms 其余页收到新读数（< 2s）');
    // 正常关页：浏览器立即发 FIN，旧 socket 即时回收，2 秒内全程不得超过 1 条连接
    let everOverOne = false;
    for (let i = 0; i < 20; i++) { if ((await getConn()) > 1) everOverOne = true; await sleep(100); }
    ok(!everOverOne && (await getConn()) === 1, '正常关页后 2 秒窗口内连接数始终 ≤ 1，窗口末 = 1');

    // 9. 再关一张普通页：最后一张照常推进
    const victim = followers[0], survivor = followers[1];
    const sBefore = await seqOf(survivor);
    await victim.close();
    await new Promise(r => setTimeout(r, 300));
    ok((await getConn()) === 1, '关闭普通页后连接数保持 1');
    await waitFor(async () => (await seqOf(survivor)) > sBefore ? true : null, 3000, '幸存页记录号继续推进');

    // 10. 最后一页暂停 → 0；再恢复 → 1
    await click(survivor, 'pause');
    await waitFor(async () => (await getConn()) === 0 ? true : null, 2000, '末页暂停后归零');
    ok((await getConn()) === 0, '最后一页暂停后连接数 = 0');
    await click(survivor, 'resume');
    await waitFor(async () => (await getConn()) === 1 ? true : null, 2000, '末页恢复后重建');
    ok((await getConn()) === 1, '最后一页恢复后连接数 = 1');

    // 11. 全程记录号单调性
    clearInterval(sampler); sampler = null;
    let mono = true;
    for (const [p, arr] of samples) {
      for (let i = 1; i < arr.length; i++) if (arr[i] < arr[i - 1]) mono = false;
    }
    ok(mono, '全程各页记录号单调不倒退');

  } catch (e) {
    ok(false, '测试异常: ' + e.message);
  } finally {
    if (sampler) clearInterval(sampler);
    await browser.close();
    spawned.forEach(c => { try { c.kill('SIGTERM'); } catch { /* 已退出 */ } });
    console.log(failures === 0 ? '\n全部通过' : '\n有 ' + failures + ' 项失败');
    process.exit(failures === 0 ? 0 : 1);
  }
})();
