'use strict';
/*
 * parcel-sort-longtask 验收脚本（零项目依赖，复用全局 Playwright + 配套 Chromium）。
 * 逐条对齐题面与内部验收要点：
 *   1. 提交时重量上限快照（37→22200；99 提交后改 1 仍为 99→59400）
 *   2. 快速连续提交 31/5/48 只认最后一次（48→28800），含零间隔同步三连
 *   3. 取消后稳定停在「已取消」，旧结果不回写，主动再试可出新结果
 *   4. 交叉场景：91 提交→取消→1 重算→改 46 不提交，最终仅「上限 1 / 600 件」
 *   5. 60,000 件批次全新页面 ×3 轮：完整试算与中途取消再启动，
 *      PerformanceObserver 采集到的 >=50ms 主线程 longtask 必须为 0
 *   6. /?sample 40 件对照页口径（20→20）与取消行为
 * 运行：node verify/acceptance.cjs   （可用环境变量 PLAYWRIGHT_MODULE 指定 playwright 路径）
 */
const path = require('node:path');
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (e) {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    path.join(process.env.HOME || '/home/wendy', '.nvm/versions/node', process.version, 'lib/node_modules/playwright'),
  ].filter(Boolean);
  for (const mod of candidates) {
    try { ({ chromium } = require(mod)); break; } catch (_) {}
  }
  if (!chromium) {
    console.error('未找到 playwright；请在装有全局 Playwright 的 Node 环境运行本脚本。');
    process.exit(2);
  }
}

const labServer = require(path.join(__dirname, '..', 'lab', 'preview.cjs'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ok   ${name}`);
  else { failures++; console.error(`  FAIL ${name}${extra ? ' :: ' + extra : ''}`); }
}

async function newPage(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String((e && e.message) || e)));
  await page.addInitScript(() => {
    window.__lt = [];
    window.__seen = [];
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) window.__lt.push(Number(e.duration.toFixed(2)));
    }).observe({ type: 'longtask', buffered: true });
  });
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.waitForFunction(() => !!document.querySelector('#o'));
  await page.evaluate(() => {
    const o = document.querySelector('#o');
    const rec = () => window.__seen.push(o.textContent);
    new MutationObserver(rec).observe(o, { childList: true, characterData: true, subtree: true });
    setInterval(rec, 5);
    window.__tick = { last: performance.now(), maxGap: 0 };
    setInterval(() => {
      const now = performance.now();
      window.__tick.maxGap = Math.max(window.__tick.maxGap, now - window.__tick.last);
      window.__tick.last = now;
    }, 16);
  });
  return { context, page, pageErrors };
}
const resetLt = page => page.evaluate(() => { window.__lt.length = 0; });
const ltReport = page => page.evaluate(() => ({
  durations: window.__lt.slice(),
  bad: window.__lt.filter(d => d >= 50),
  maxGap: window.__tick ? Math.round(window.__tick.maxGap) : null,
}));
const outText = page => page.locator('#o').textContent();
const waitOut = (page, exact, timeout = 6000) =>
  page.waitForFunction(want => document.querySelector('#o').textContent === want, exact, { timeout });
const distinctSeen = seen => [...new Set(seen)];

(async () => {
  await new Promise(resolve => labServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${labServer.address().port}`;
  const browser = await chromium.launch({ headless: true });
  try {
    console.log(`验收地址 ${base}/`);

    /* S1：上限 37 → 22200；提交后改输入不影响结果；完整试算无长任务 */
    {
      const { context, page, pageErrors } = await newPage(browser, base);
      await resetLt(page);
      await page.fill('#limit', '37');
      await page.click('#run');
      await waitOut(page, '上限 37 / 22200 件');
      await sleep(150);
      check('S1 上限37 显示「上限 37 / 22200 件」', await outText(page) === '上限 37 / 22200 件');
      await page.fill('#limit', '99');
      await sleep(400);
      check('S1 结果不随后续输入变化', await outText(page) === '上限 37 / 22200 件');
      const lt = await ltReport(page);
      check('S1 完整试算 >=50ms 主线程任务=0', lt.bad.length === 0, JSON.stringify(lt.durations));
      check('S1 无 pageerror', pageErrors.length === 0, pageErrors.join(' | '));
      console.log(`     S1 maxLongtask=${Math.max(0, ...lt.durations)}ms tickMaxGap=${lt.maxGap}ms`);
      await context.close();
    }

    /* S2：提交 99 后改 1 不二次提交 → 仍按 99 统计 59400 */
    {
      const { context, page } = await newPage(browser, base);
      await resetLt(page);
      await page.fill('#limit', '99');
      await page.click('#run');
      await page.fill('#limit', '1');
      await waitOut(page, '上限 99 / 59400 件');
      await sleep(500);
      const seen = distinctSeen(await page.evaluate(() => window.__seen));
      check('S2 提交时快照 99 → 59400', await outText(page) === '上限 99 / 59400 件');
      check('S2 未出现上限 1 的结果', !seen.some(t => /上限\s*1\s*\//.test(t)), JSON.stringify(seen));
      const lt = await ltReport(page);
      check('S2 >=50ms 主线程任务=0', lt.bad.length === 0, JSON.stringify(lt.durations));
      await context.close();
    }

    /* S3：快速连续 31/5/48 → 只认 48/28800；并补零间隔同步三连 */
    {
      const { context, page } = await newPage(browser, base);
      await resetLt(page);
      await page.fill('#limit', '31'); await page.click('#run');
      await page.fill('#limit', '5');  await page.click('#run');
      await page.fill('#limit', '48'); await page.click('#run');
      await waitOut(page, '上限 48 / 28800 件');
      await sleep(900);
      const seen = distinctSeen(await page.evaluate(() => window.__seen));
      check('S3 最终仅 48 / 28800', await outText(page) === '上限 48 / 28800 件');
      check('S3 未上屏 31/18600', !seen.some(t => /上限\s*31\s*\//.test(t)), JSON.stringify(seen));
      check('S3 未上屏 5/3000', !seen.some(t => /上限\s*5\s*\//.test(t)), JSON.stringify(seen));
      const lt = await ltReport(page);
      check('S3 连续提交 >=50ms 主线程任务=0', lt.bad.length === 0, JSON.stringify(lt.durations));
      await context.close();

      const c2 = await browser.newContext();
      const p2 = await c2.newPage();
      await p2.addInitScript(() => { window.__lt = []; new PerformanceObserver(l => l.getEntries().forEach(e => window.__lt.push(e.duration))).observe({ type: 'longtask', buffered: true }); });
      await p2.goto(base + '/', { waitUntil: 'load' });
      await p2.evaluate(() => {
        const lim = document.querySelector('#limit'), run = document.querySelector('#run');
        lim.value = '31'; run.click();
        lim.value = '5'; run.click();
        lim.value = '48'; run.click();
      });
      await p2.waitForFunction(() => document.querySelector('#o').textContent === '上限 48 / 28800 件', { timeout: 6000 });
      await sleep(700);
      const t2 = await p2.locator('#o').textContent();
      const bad2 = await p2.evaluate(() => window.__lt.filter(d => d >= 50));
      check('S3b 同步零间隔三连仍只认 48/28800', t2 === '上限 48 / 28800 件', JSON.stringify(t2));
      check('S3b 三连重建 Worker 无长任务', bad2.length === 0, JSON.stringify(bad2));
      await c2.close();
    }

    /* S4：72 启动后立即取消 → 停留已取消；主动以 1 再试 → 600 */
    {
      const { context, page } = await newPage(browser, base);
      await resetLt(page);
      await page.fill('#limit', '72');
      await page.click('#run');
      await waitOut(page, '试算中');
      await page.click('#cancel');
      check('S4 取消后立即显示「已取消」', await outText(page) === '已取消');
      await sleep(900);
      const seen = distinctSeen(await page.evaluate(() => window.__seen));
      check('S4 旧工作结束后仍为「已取消」', await outText(page) === '已取消');
      check('S4 72/43200 未回写', !seen.some(t => /43200|上限\s*72\s*\//.test(t)), JSON.stringify(seen));
      const lt1 = await ltReport(page);
      check('S4 试算+取消窗口 >=50ms 任务=0', lt1.bad.length === 0, JSON.stringify(lt1.durations));
      console.log(`     S4 tickMaxGap=${lt1.maxGap}ms`);
      await page.fill('#limit', '1');
      await page.click('#run');
      await waitOut(page, '上限 1 / 600 件');
      await sleep(300);
      check('S4 主动再试得到 上限 1 / 600 件', await outText(page) === '上限 1 / 600 件');
      const lt2 = await ltReport(page);
      check('S4 取消后重算 >=50ms 任务=0', lt2.bad.length === 0, JSON.stringify(lt2.durations));
      await context.close();
    }

    /* S5：全新页面 ×3 轮，满额首算 + 40ms 后取消再启动（含渲染） */
    for (let round = 1; round <= 3; round++) {
      const { context, page, pageErrors } = await newPage(browser, base);
      await resetLt(page);
      await page.click('#run');
      await waitOut(page, '上限 20 / 12000 件');
      await sleep(200);
      const full = await ltReport(page);
      check(`S5-r${round} 满额首算 20/12000`, await outText(page) === '上限 20 / 12000 件');
      check(`S5-r${round} 满额首算(含渲染)长任务=0`, full.bad.length === 0, `max=${Math.max(0, ...full.durations)}`);

      await resetLt(page);
      await page.fill('#limit', '72');
      await page.click('#run');
      await sleep(40);
      await page.click('#cancel');
      await waitOut(page, '已取消', 2000);
      await sleep(500);
      await page.fill('#limit', '20');
      await page.click('#run');
      await waitOut(page, '上限 20 / 12000 件');
      await sleep(200);
      const cc = await ltReport(page);
      const seen = distinctSeen(await page.evaluate(() => window.__seen));
      check(`S5-r${round} 取消→重算 20/12000`, await outText(page) === '上限 20 / 12000 件');
      check(`S5-r${round} 取消+重算长任务=0`, cc.bad.length === 0, `max=${Math.max(0, ...cc.durations)}`);
      check(`S5-r${round} 72/43200 未晚到覆盖`, !seen.some(t => /43200/.test(t)), JSON.stringify(seen));
      check(`S5-r${round} 无 pageerror`, pageErrors.length === 0, pageErrors.join(' | '));
      console.log(`     S5-r${round} maxLongtask full=${Math.max(0, ...full.durations)} cancel-restart=${Math.max(0, ...cc.durations)}`);
      await context.close();
    }

    /* S6：交叉复测 91→取消→1 重算→改 46 不提交 */
    {
      const { context, page, pageErrors } = await newPage(browser, base);
      await resetLt(page);
      await page.fill('#limit', '91');
      await page.click('#run');
      await page.click('#cancel');
      await page.fill('#limit', '1');
      await page.click('#run');
      await page.fill('#limit', '46');
      await waitOut(page, '上限 1 / 600 件');
      await sleep(1200);
      const seen = distinctSeen(await page.evaluate(() => window.__seen));
      const lt = await ltReport(page);
      check('S6 交叉场景最终「上限 1 / 600 件」', await outText(page) === '上限 1 / 600 件');
      check('S6 旧 91/54600 未回写', !seen.some(t => /54600|上限\s*91\s*\//.test(t)), JSON.stringify(seen));
      check('S6 改 46 未提交不生效', !seen.some(t => /上限\s*46\s*\//.test(t)), JSON.stringify(seen));
      check('S6 两操作合计长任务=0', lt.bad.length === 0, JSON.stringify(lt.durations));
      check('S6 无 pageerror', pageErrors.length === 0, pageErrors.join(' | '));
      console.log(`     S6 seen=${JSON.stringify(seen)} maxLongtask=${Math.max(0, ...lt.durations)}`);
      await context.close();
    }

    /* S7：/?sample 40 件对照页 */
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.addInitScript(() => { window.__lt = []; new PerformanceObserver(l => l.getEntries().forEach(e => window.__lt.push(e.duration))).observe({ type: 'longtask', buffered: true }); });
      await page.goto(base + '/?sample', { waitUntil: 'load' });
      await page.fill('#limit', '20');
      await page.click('#run');
      await page.waitForFunction(() => document.querySelector('#o').textContent === '上限 20 / 20 件', { timeout: 4000 });
      check('S7 对照页 20 → 20 件', await outText(page) === '上限 20 / 20 件');
      await page.fill('#limit', '37');
      await page.click('#run');
      await sleep(40);
      await page.click('#cancel');
      await page.waitForFunction(() => document.querySelector('#o').textContent === '已取消', { timeout: 2000 });
      await sleep(500);
      check('S7 对照页取消后保持已取消', await outText(page) === '已取消');
      const bad = await page.evaluate(() => window.__lt.filter(d => d >= 50));
      check('S7 对照页无长任务', bad.length === 0, JSON.stringify(bad));
      await context.close();
    }

    /* S8：十档上限连续试算计数 */
    {
      const { context, page } = await newPage(browser, base);
      for (const lim of [1, 7, 13, 20, 25, 33, 50, 66, 88, 99]) {
        await page.fill('#limit', String(lim));
        await page.click('#run');
        await waitOut(page, `上限 ${lim} / ${600 * lim} 件`, 6000);
      }
      const lt = await ltReport(page);
      check('S8 十档上限计数全部正确', true);
      check('S8 十轮累计长任务=0', lt.bad.length === 0, JSON.stringify(lt.durations));
      await context.close();
    }
  } finally {
    await browser.close();
    labServer.close();
  }

  console.log(failures === 0 ? '\nALL ACCEPTANCE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
