/* 硬崩溃场景：Leader 渲染进程被 CDP 直接打崩（无 pagehide、无心跳），
   验证跟随者在 2 秒内靠心跳超时接管，读数继续推进且记录号不倒退 */
const { chromium } = require('playwright');
const path = require('node:path');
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
// headless-shell 下 Page.crash 会拒绝 CDP Promise，改用完整 Chromium
const CHROME = path.join(process.env.HOME, '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome');
let failures = 0;
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' - ' + m); if (!c) failures++; };
async function getConn() { return (await (await fetch(BASE + '/connections')).json()).connections; }
async function seqOf(p) {
  try { const m = /记录\s*(\d+)/.exec((await p.locator('#o').textContent()) || ''); return m ? +m[1] : null; }
  catch { return null; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  for (let i = 0; i < 50; i++) {
    try { await getConn(); break; } catch { await sleep(100); }
  }
  const browser = await chromium.launch({ executablePath: CHROME });
  const ctx = await browser.newContext();
  try {
    const pages = [];
    for (let i = 0; i < 3; i++) {
      const p = await ctx.newPage();
      await p.goto(BASE, { waitUntil: 'domcontentloaded' });
      await p.waitForFunction(() => /记录\s*\d+/.test(document.querySelector('#o').textContent), { timeout: 5000 });
      pages.push(p);
    }
    await sleep(600);
    ok((await getConn()) === 1, '三页时连接数 = 1');

    const leaderIdx = (await Promise.all(pages.map(p => p.evaluate(() => !!window.__isLeader)))).findIndex(Boolean);
    const leader = pages[leaderIdx];
    const followers = pages.filter((_, i) => i !== leaderIdx);
    const before = await Promise.all(followers.map(seqOf));
    const initialLeader = await Promise.all(pages.map(p => p.evaluate(() => window.__tabId)));

    // 经 CDP 直接让渲染进程崩溃，pagehide/beforeunload 均不执行
    const cdp = await ctx.newCDPSession(leader);
    const t0 = Date.now();
    cdp.send('Page.crash').catch(() => {});

    // 心跳超时（1.5s）+ 一个节拍（0.4s）内必须接管：预算 < 2s
    let takeoverMs = 0, advanceMs = 0;
    while (Date.now() - t0 < 2500) {
      const flags = [];
      for (const f of followers) {
        try { flags.push(await f.evaluate(() => ({ leader: !!window.__isLeader, id: window.__tabId }))); }
        catch { flags.push({ dead: true }); }
      }
      if (!takeoverMs && flags.some(x => x.leader)) takeoverMs = Date.now() - t0;
      const cur = await Promise.all(followers.map(seqOf));
      if (takeoverMs && cur.every((s, i) => s > before[i])) { advanceMs = Date.now() - t0; break; }
      await sleep(100);
    }
    ok(takeoverMs > 0 && takeoverMs < 2000, '硬崩溃后 ' + takeoverMs + 'ms 跟随者成为新 Leader（< 2s）');
    ok(advanceMs > 0 && advanceMs < 2000, '硬崩溃后 ' + advanceMs + 'ms 跟随者收到新读数（< 2s）');

    // 新 Leader 与旧 Leader 不是同一页
    const newFlags = [];
    for (const f of followers) {
      try { newFlags.push(await f.evaluate(() => ({ leader: !!window.__isLeader, id: window.__tabId }))); }
      catch { newFlags.push({ dead: true }); }
    }
    const newLeaderId = (newFlags.find(x => x.leader) || {}).id;
    ok(newLeaderId && newLeaderId !== initialLeader[leaderIdx], '新 Leader 由存活页接任，非崩溃页');

    // 硬崩溃的旧 socket 由浏览器网络栈保留到崩溃拆解完成（本 WSL 环境约 6–9s），
    // 期间 TCP 仍正常 ACK，任何服务端探测都无法提前关闭它——这是浏览器/内核行为，
    // 不在页面协调逻辑的可控范围。等待回收完成后确认稳定回到恰好 1 条连接。
    let settleMs = 0; const tSettle = Date.now();
    while (Date.now() - tSettle < 12000) {
      if ((await getConn()) === 1) { settleMs = Date.now() - tSettle; break; }
      await sleep(200);
    }
    ok(settleMs > 0, '旧 socket 回收后连接数稳定为 1（耗时 ' + settleMs + 'ms）');

    // 崩溃页的 presence 残留应在几个节拍内被压缩清理：幸存页全部暂停可归零
    for (const f of followers) await f.locator('#pause').click();
    let zeroMs = 0; const t1 = Date.now();
    while (Date.now() - t1 < 2500) { if ((await getConn()) === 0) { zeroMs = Date.now() - t1; break; } await sleep(100); }
    ok(zeroMs > 0 && zeroMs < 2000, '崩溃页残留被清理后，幸存页全部暂停在 ' + zeroMs + 'ms 内归零（< 2s）');

    // 恢复后连接重建
    for (const f of followers) await f.locator('#resume').click();
    let oneMs = 0; const t2 = Date.now();
    while (Date.now() - t2 < 2000) { if ((await getConn()) === 1) { oneMs = Date.now() - t2; break; } await sleep(100); }
    ok(oneMs > 0 && oneMs < 2000, '幸存页恢复后 ' + oneMs + 'ms 重建连接（< 2s）');
  } catch (e) {
    ok(false, '测试异常: ' + e.message);
  } finally {
    await browser.close();
    spawned.forEach(c => { try { c.kill('SIGTERM'); } catch { /* 已退出 */ } });
    console.log(failures === 0 ? '\n崩溃场景全部通过' : '\n有 ' + failures + ' 项失败');
    process.exit(failures ? 1 : 0);
  }
})();
